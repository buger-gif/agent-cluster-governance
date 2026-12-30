/**
 * owner-reminder.js — 负责人提醒的发送编排（50 分钟独立分支进展提醒、12 分钟空闲未收口提醒）。
 * 复用既有 supervisor tick、目标解析、停机抑制与 steerSession；不新增 timer、不持久化提醒状态。
 * 50 分钟提醒的成功送达才计数并写既有审计；失败不计数、同 id 退避重试。
 */

import { readTeamReportJournal, teamReportJournalPath } from "./team-report.js";
import { isWholeCampaignWaitingOnHuman } from "./human-wait.js";
import { independentBranchActivity, progressFingerprint } from "./owner-progress.js";

const STALE_AFTER_MS = 50 * 60 * 1000;
const DELIVERY_INTERVAL_MS = 60 * 60 * 1000;
const RETRY_AFTER_FAILURE_MS = 30 * 60 * 1000;
const MAX_DELIVERIES = 2;
const IDLE_THRESHOLD_MS = 12 * 60 * 1000;
const IDLE_COOLDOWN_MS = 30 * 60 * 1000;
const IDLE_MAX_NUDGES = 2;

function collectTeamEvidence(engine) {
  const teamAssignments = [];
  const teamReports = [];
  try {
    const teams = engine.teamRoster?.list?.() || [];
    for (const team of teams) {
      for (const assignment of team?.assignments || []) {
        if (assignment) teamAssignments.push({ ...assignment, teamId: team.id });
      }
    }
    if (teams.length) {
      const dir = typeof engine.teamJournalDirectory === "function" ? engine.teamJournalDirectory() : null;
      if (dir) teamReports.push(...(readTeamReportJournal(teamReportJournalPath(dir)) || []));
    }
  } catch {
    // 团队名册/汇报只读失败不影响其他真实进展信号。
  }
  return { teamAssignments, teamReports };
}

function workspaceAndTarget(engine, campaign) {
  let workspaceId = null;
  try { workspaceId = engine.workspaceIdOf?.(campaign) || null; } catch { workspaceId = null; }
  if (!workspaceId) workspaceId = campaign.workspaceId || campaign.workspace?.id || null;
  const explicitSid = campaign.supervisor?.sessionId || campaign.owner?.sessionId || null;
  let route = null;
  try { route = engine.resolveProjectOwnerSession({ workspaceId, projectOwnerSessionId: explicitSid }); } catch { route = null; }
  return { workspaceId, explicitSid, route, sessionId: route?.sessionId || null };
}

function idleReminderText(campaign, minutes) {
  return `【进度提醒】任务 ${campaign.id} 仍是 running，但当前没有正在执行的工作节点（已持续约 ${minutes} 分钟），你的会话处于空闲。请用 cluster_task action=view 传 taskId="${campaign.id}" 查看真实进度与卡点；有授权内可做的下一步就继续派工推进；仅剩等待真人的分支保持挂起，不要因此暂停或停掉其他可推进工作，也不要重复催问；确认确实无可推进再按规则处理 paused/stop。问答与沉默不等于签字；high_risk/project_final/不可逆仍须用户本轮明示。`;
}

function progressReminderText(campaign, minutes) {
  return `【进展提醒】任务 ${campaign.id} 的独立分支已约 ${minutes} 分钟没有真实进展；等待真人决定的分支不算停滞，也不要因此暂停或停掉其他可推进工作。请用 cluster_task action=view 传 taskId="${campaign.id}" 核对独立分支当前下一步：能继续推进的直接派工或执行；只有依赖待决问题的分支保持挂起，不轮询、不重复催问；如确实受阻，按规则写清原因、负责人与恢复条件。问答与沉默不等于签字；high_risk/project_final/不可逆仍须用户本轮明示。`;
}

function idleCampaignEligible(campaign) {
  if (!campaign || !campaign.id || campaign.status !== "running" || campaign.archived === true || campaign.paused === true) return false;
  return !isWholeCampaignWaitingOnHuman(campaign);
}

function idleActivity(engine, campaign) {
  const nodes = Array.isArray(campaign.nodes) ? campaign.nodes : [];
  const hasActiveNode = nodes.some((node) => node && (node.status === "running" || node.status === "queued"));
  const driving = Boolean(engine.driving && typeof engine.driving.has === "function" && engine.driving.has(campaign.id));
  return { hasActiveNode, driving };
}

function idleNudgeDue(entry, now) {
  if (now - entry.sinceMs < IDLE_THRESHOLD_MS || entry.nudges >= IDLE_MAX_NUDGES) return false;
  if (entry.lastAttemptAt && now - entry.lastAttemptAt < IDLE_COOLDOWN_MS) return false;
  return true;
}

function resolveIdleTarget(engine, campaign) {
  const workspaceId = engine.workspaceIdOf(campaign) || campaign.workspaceId || campaign.workspace?.id || null;
  const explicitSid = campaign.supervisor?.sessionId || campaign.owner?.sessionId || null;
  let route = null;
  try { route = engine.resolveProjectOwnerSession({ workspaceId, projectOwnerSessionId: explicitSid }); } catch { route = null; }
  const sid = route?.sessionId || null;
  if (!sid || engine.isProjectOwnerStoodDown(sid)) return null;
  let agent = null;
  try { agent = engine.ctx?.get?.("agents")?.get?.(sid) || null; } catch { agent = null; }
  if (agent && agent.status === "running") return null; // 只跳过 running（不打断）；缺失/disposed/idle 交给 steerSession 并经 wakeIfInactive 叫起
  return sid;
}

function sendIdleNudge(engine, campaign, entry, now, sid) {
  entry.lastAttemptAt = now;
  const mins = Math.max(12, Math.round((now - entry.sinceMs) / 60000));
  Promise.resolve(engine.steerSession(sid, {
    id: `owner-stall-nudge:${campaign.id}:${entry.nudges + 1}`,
    source: { kind: "plugin-owner-stall-nudge", campaignId: campaign.id },
    text: idleReminderText(campaign, mins), wakeIfInactive: true,
  })).then((out) => {
    if (out && out.delivered === true) entry.nudges += 1;
    else engine.logger(`owner stall nudge not delivered: campaign ${campaign.id} session ${sid} reason ${String(out?.reason || "unknown").slice(0, 80)}`);
  }).catch((error) => { engine.logger(`owner stall nudge failed: campaign ${campaign.id} session ${sid} ${String(error?.message || error).slice(0, 160)}`); });
}

/** 12 分钟空闲未收口提醒：只提醒，不打断 running 负责人，不重复送达计数。 */
export function notifyIdleUnfinishedOwnersImpl(engine, { now = engine.nowMs(), campaigns = null } = {}) {
  if (engine.disposed || engine.readOnly || engine.quarantined) return 0;
  if (!engine._ownerStallNudges) engine._ownerStallNudges = new Map();
  const map = engine._ownerStallNudges;
  const list = Array.isArray(campaigns) ? campaigns
    : (engine.store.listCampaigns() || []).map((item) => engine.store.getCampaign(item.id)).filter(Boolean);
  const keepIds = new Set();
  let dispatched = 0;
  for (const c of list) {
    if (!idleCampaignEligible(c)) continue;
    const activity = idleActivity(engine, c);
    if (activity.hasActiveNode || activity.driving) {
      map.delete(c.id);
      continue;
    }
    keepIds.add(c.id);
    let entry = map.get(c.id);
    if (!entry) {
      if (map.size > 1000) map.delete(map.keys().next().value);
      entry = { sinceMs: now, nudges: 0, lastAttemptAt: 0 };
      map.set(c.id, entry);
    }
    if (!idleNudgeDue(entry, now)) continue;
    const sid = resolveIdleTarget(engine, c);
    if (!sid) continue;
    sendIdleNudge(engine, c, entry, now, sid);
    dispatched += 1;
  }
  // 清理不再满足断档条件的旧记录（任务已终态/转 blocked/恢复活动等）。
  for (const id of [...map.keys()]) if (!keepIds.has(id)) map.delete(id);
  return dispatched;
}

function staleNudgeContext(engine, campaign) {
  if (campaign.status !== "running") return null;
  if (engine.reportTargetIsStoodDown(campaign)) return null;
  if (isWholeCampaignWaitingOnHuman(campaign)) return null;
  if (!independentBranchActivity(campaign).active) return null;
  const hasActiveNode = (campaign.nodes || []).some((node) => node && (node.status === "running" || node.status === "queued"));
  const driving = Boolean(engine.driving && typeof engine.driving.has === "function" && engine.driving.has(campaign.id));
  if (!hasActiveNode && !driving) return null; // 12 分钟空闲未收口场景交给 notifyIdleUnfinishedOwners，50 分钟提醒不叠加。
  const target = workspaceAndTarget(engine, campaign);
  if (!target.sessionId || engine.isProjectOwnerStoodDown(target.sessionId)) return null;
  return target;
}

function staleEpisodeDue(episode, now) {
  if (episode.delivered >= MAX_DELIVERIES) return false;
  if (now - episode.changedAt < STALE_AFTER_MS) return false;
  if (episode.lastDeliveredAt && now - episode.lastDeliveredAt < DELIVERY_INTERVAL_MS) return false;
  if (episode.lastAttemptAt && now - episode.lastAttemptAt < RETRY_AFTER_FAILURE_MS) return false;
  return true;
}

function latestStaleEpisode(episodes, campaign, fingerprint, now) {
  const current = episodes.get(campaign.id);
  if (current && current.fingerprint === fingerprint) return { episode: current, changed: false };
  if (episodes.size > 1000 && !episodes.has(campaign.id)) episodes.delete(episodes.keys().next().value);
  const created = { fingerprint, changedAt: now, delivered: 0, lastAttemptAt: 0, lastDeliveredAt: 0 };
  episodes.set(campaign.id, created);
  return { episode: created, changed: true };
}

/**
 * 50 分钟独立分支真实进展提醒：仅当存在独立分支且独立分支进展指纹 50 分钟未变时，
 * 主动 steer 在岗负责人；同 episode 最多 2 次成功送达、间隔≥60 分钟，失败不计数同 id 退避重试。
 */
export async function nudgeStaleProjectOwnerImpl(engine, now = engine.nowMs()) {
  if (engine.disposed || engine.readOnly || engine.quarantined) return [];
  if (!engine._ownerProgressNudges) engine._ownerProgressNudges = new Map();
  const episodes = engine._ownerProgressNudges;
  const reminded = [];
  const seen = new Set();
  const { teamAssignments, teamReports } = collectTeamEvidence(engine);
  for (const item of engine.store.listCampaigns() || []) {
    const campaign = engine.store.getCampaign(item.id);
    if (!campaign || !campaign.id) continue;
    seen.add(campaign.id);
    const context = staleNudgeContext(engine, campaign);
    if (!context) {
      episodes.delete(campaign.id);
      continue;
    }
    const fingerprint = progressFingerprint(campaign, { teamAssignments, teamReports });
    const { episode, changed } = latestStaleEpisode(episodes, campaign, fingerprint, now);
    if (changed) continue;
    if (!staleEpisodeDue(episode, now)) continue;
    const minutes = Math.round((now - episode.changedAt) / 60000);
    const deliveryNumber = episode.delivered + 1;
    episode.lastAttemptAt = now;
    let out = null;
    try {
      out = await engine.steerSession(context.sessionId, {
        id: `owner-progress-nudge:${campaign.id}:${deliveryNumber}`,
        source: { kind: "plugin-owner-progress-nudge", campaignId: campaign.id },
        text: progressReminderText(campaign, minutes),
      });
    } catch (error) {
      engine.logger(`owner progress nudge failed: campaign ${campaign.id} session ${context.sessionId} ${String(error?.message || error).slice(0, 160)}`);
      continue;
    }
    if (!out || out.delivered !== true) {
      engine.logger(`owner progress nudge not delivered: campaign ${campaign.id} session ${context.sessionId} reason ${String(out?.reason || "unknown").slice(0, 80)}`);
      continue;
    }
    episode.delivered = deliveryNumber;
    episode.lastDeliveredAt = now;
    campaign.projectOwnerNudgeAt = new Date(now).toISOString();
    engine.persist(campaign, "campaign.project_owner.nudged", { minutes });
    reminded.push({ campaignId: campaign.id, deliveredCount: episode.delivered, minutes, sessionId: context.sessionId });
  }
  for (const id of [...episodes.keys()]) if (!seen.has(id)) episodes.delete(id);
  return reminded;
}
