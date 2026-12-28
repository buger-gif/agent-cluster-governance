/**
 * tools-task-helpers.js — cluster_task 的共享纯/半纯 helper：工作区识别、任务卡、失败值、角色判定等。
 *
 * 从 tools.js 下沉；函数显式接收 engine/exec/rows 等依赖，不反向 import tools.js。
 */
import { resolve as resolvePath } from "node:path";
import { deriveCampaignState, canonicalPath } from "./state-view.js";
import { projectTaskCard } from "./task-entry.js";
import { projectOwnerToolCallerSessionId } from "./tools-common.js";

export function addTaskWorkspaceValue(list, value) {
  if (typeof value !== "string") return;
  const trimmed = value.trim();
  if (trimmed && !list.includes(trimmed)) list.push(trimmed);
}

export function taskWorkspaceInfo(sources) {
  const paths = [];
  const ids = [];
  for (const source of sources) {
    if (!source || typeof source !== "object") continue;
    for (const value of [
      source.workspace?.path,
      source.workspacePath,
      typeof source.workspace === "string" ? source.workspace : null,
      source.requestSnapshot?.workspace?.path,
      source.requestSnapshot?.workspacePath,
    ]) addTaskWorkspaceValue(paths, value);
    for (const value of [
      source.workspaceId,
      source.workspace?.id,
      source.requestSnapshot?.workspace?.id,
      source.requestSnapshot?.workspaceId,
    ]) addTaskWorkspaceValue(ids, value);
  }
  const normalizedPaths = paths.map((value) => {
    try { return resolvePath(value); } catch { return value; }
  });
  return { paths: normalizedPaths, ids };
}

export function taskPathMatches(left, right) {
  if (!left || !right) return false;
  try { return (canonicalPath(left) || resolvePath(left)) === (canonicalPath(right) || resolvePath(right)); } catch { return left === right; }
}

export function taskMatchesWorkspace(sources, context) {
  if (!context) return false;
  const info = taskWorkspaceInfo(sources);
  if (context.path && info.paths.some((value) => taskPathMatches(value, context.path))) return true;
  return info.ids.some((id) => context.ids.has(id));
}

export function teamMatchesWorkspace(team, context) {
  if (!team || !context) return false;
  if (context.ids && context.ids.has(team.workspaceId)) return true;
  if (team.workspaceId && context.path && taskPathMatches(team.workspaceId, context.path)) return true;
  return Boolean(team.workspacePath && context.path && taskPathMatches(team.workspacePath, context.path));
}

export function compactSummaryText(value, max = 160) {
  const text = String(value || "").replace(/\s+/g, " ").trim();
  if (!text) return "";
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

/** list 渲染文本用：同一条 task 的 gaps 单行去重并截断到 ≤max 字符。 */
export function compactGapsText(gaps, max = 160) {
  const unique = [];
  for (const item of Array.isArray(gaps) ? gaps : []) {
    const text = String(item || "").replace(/\s+/g, " ").trim();
    if (text && !unique.includes(text)) unique.push(text);
  }
  const joined = unique.join("；");
  if (!joined) return "无";
  return joined.length > max ? `${joined.slice(0, max - 1)}…` : joined;
}

/** 紧凑团队摘要（默认列表每队 ≤6 行）：状态/编制/running 数/最近 1 条交办。 */
export function teamCompactLine(team) {
  const assignments = Array.isArray(team?.assignments) ? team.assignments : [];
  const leader = team?.leader || {};
  const running = assignments.filter((item) => item && item.state === "running").length;
  const lines = [
    `${team.id}｜${team.name}｜${team.status}｜编制 ${team.maxWorkers}（不含 Leader）｜running ${running}`,
    `  leader ${leader.name || "-"} · 会话 ${leader.sessionId || "-"}`,
  ];
  if (assignments.length === 0) {
    lines.push("  最近交办：尚未交办");
  } else {
    const latest = assignments[assignments.length - 1];
    const summary = compactSummaryText(latest.summary || latest.goal || "", 60);
    const cOut = latest?.closeout && typeof latest.closeout === "object" ? latest.closeout : null;
    const closeoutHint = latest.state === "running" && cOut
      ? `｜closeout=${cOut.phase || "-"}${cOut.reason ? `(${cOut.reason})` : ""}`
      : "";
    lines.push(
      `  最近交办 ${latest.id}｜${latest.state || "-"}`
      + `${latest.stopReason ? `｜stop ${latest.stopReason}` : ""}`
      + closeoutHint
      + `${summary ? `｜${summary}` : ""}`,
    );
    const stuckCloseout = latest.state === "running" && cOut
      && (cOut.phase === "reported_waiting_closeout" || (cOut.phase === "waiting_follow_up" && cOut.reason === "members_running") || cOut.reason === "final_report_received");
    if (stuckCloseout) {
      lines.push("  卡点提示：成员未全回导致收口挂起；可由 Leader 发 cluster_task action=report kind=completed 带 abandonPendingMembers=true 立即按终局报告收口为 completed（勿用 stop，stop 会记 failed）。");
    }
    const runningIds = assignments.filter((item) => item?.state === "running").map((item) => item.id).slice(0, 4);
    if (runningIds.length) lines.push(`  在跑 assignmentId：${runningIds.join("、")}`);
  }
  return lines.join("\n");
}

/** list 渲染文本用的紧凑任务卡：保留既有前缀/字段，只把 gaps 去重截断为单行 ≤160 字符。 */
export function compactTaskCardText(card) {
  const ownerText = card.owner ? `${card.owner.role || "owner"}:${card.owner.name || card.owner.sessionId || "?"}（${card.owner.state || "?"}）` : "未知";
  const evidenceText = card.evidence.length ? card.evidence.slice(0, 2).join("；") : "无";
  const gapsText = compactGapsText(card.gaps, 160);
  const humanText = card.humanDecision?.length ? card.humanDecision.map((item) => item.text).join("；") : "无";
  const queueText = card.queue
    ? ` · 队列 open=${card.queue.counts?.open ?? 0} running=${card.queue.counts?.running ?? 0} delivered=${card.queue.counts?.delivered ?? 0} verified=${card.queue.counts?.verified ?? 0} blocked=${card.queue.counts?.blocked ?? 0}`
    : "";
  const watchText = card.watch?.scheduleId
    ? ` · 值守=${card.watch.scheduleId}（${card.watch.status}${card.watch.scheduledAt ? `，下次=${card.watch.scheduledAt}` : ""}；宿主周期唤醒）`
    : "";
  const next = card.nextAction || { owner: "-", text: "" };
  return `[${card.state}] ${card.taskId} · ${card.config}/${card.mode} · owner=${ownerText} · 证据=${evidenceText} · 缺口=${gapsText} · 待真人=${humanText}${queueText}${watchText} · 下一步（${next.owner}）：${next.text}`;
}

async function callerWorkspaceRawPath(engine, exec, sessionId) {
  const agent = exec?.agent;
  let rawPath = null;
  if (sessionId && typeof engine?.resolveSessionWorkspace === "function") {
    try {
      const resolved = await engine.resolveSessionWorkspace(sessionId);
      if (typeof resolved === "string" && resolved.trim()) rawPath = resolved;
    } catch {
      rawPath = null;
    }
  }
  if (!rawPath && typeof agent?.cwd === "string" && agent.cwd.trim()) rawPath = agent.cwd;
  if (!rawPath && typeof process.env.DSH_WORKSPACE === "string" && process.env.DSH_WORKSPACE.trim()) rawPath = process.env.DSH_WORKSPACE;
  return rawPath;
}

export async function resolveTaskWorkspace(engine, exec, rows) {
  const agent = exec?.agent;
  const sessionId = projectOwnerToolCallerSessionId(agent);
  const rawPath = await callerWorkspaceRawPath(engine, exec, sessionId);
  let path = null;
  if (typeof rawPath === "string" && rawPath.trim()) {
    try { path = resolvePath(rawPath.trim()); } catch { path = rawPath.trim(); }
  }
  const ids = new Set();
  const list = Array.isArray(rows) ? rows : [];
  if (!path && sessionId) {
    // 会话 header 解析不到时，只承认现任职项目负责人名册给出的工作区绑定。
    for (const row of list) {
      if (row && row.projectOwner && row.projectOwner.sessionId === sessionId) {
        for (const id of taskWorkspaceInfo([row]).ids) ids.add(id);
      }
    }
  }
  if (path) {
    for (const row of list) {
      const info = taskWorkspaceInfo([row]);
      if (info.paths.some((value) => taskPathMatches(value, path))) {
        for (const id of info.ids) ids.add(id);
      }
    }
  }
  if (!path && ids.size === 0) return null;
  return { path, ids, sessionId };
}

export function taskProjectOwnerFor(engine, campaignOrRow) {
  if (!campaignOrRow) return null;
  if (campaignOrRow.projectOwner && typeof campaignOrRow.projectOwner === "object") return campaignOrRow.projectOwner;
  if (typeof engine?.projectOwnerOf === "function") {
    try { return engine.projectOwnerOf(campaignOrRow) || null; } catch { return null; }
  }
  return null;
}

export function taskCardFrom(engine, carrier, options = {}) {
  let view = null;
  try { view = carrier ? deriveCampaignState(carrier) : null; } catch { view = null; }
  const projectOwner = options.projectOwner || taskProjectOwnerFor(engine, carrier);
  return projectTaskCard(carrier, { summary: options.summary || null, view, projectOwner });
}

function taskFailureRetryNextAction() {
  return {
    owner: "agent",
    verb: "retry",
    text: "插件热载/重启瞬时窗口：等待 5–10 秒后用相同参数原样重试本次调用。若是 report，务必带相同 text/evidence 重发终局报告（不要重做业务、不要放弃报告）。",
  };
}

function taskFailureNextAction(result, extra, code) {
  if (["plugin_disposed", "instance_not_ready", "instance_initializing"].includes(code)) return taskFailureRetryNextAction();
  return result?.nextAction || extra.nextAction || {
    owner: "agent",
    verb: "inspect",
    text: "先看 code 与 error，修正后再调用；未确认成功前不要重复创建。",
  };
}

function taskFailureDetails(result, extra) {
  const status = Number.isInteger(result?.status) ? result.status : (Number.isInteger(extra.status) ? extra.status : 422);
  const error = String(result?.error || (Array.isArray(result?.errors) ? result.errors.filter(Boolean).join("；") : "") || extra.error || "未知错误");
  const field = typeof result?.field === "string" && result.field
    ? result.field
    : (typeof extra?.field === "string" && extra.field ? extra.field : null);
  return { status, error, field };
}

function buildTaskFailureValue(prefix, result, extra, base) {
  const { code, status, error, field, nextAction } = base;
  const value = {
    ok: false,
    taskId: extra.taskId ?? result?.taskId ?? result?.campaignId ?? null,
    state: extra.state ?? null,
    config: extra.config ?? null,
    mode: extra.mode ?? null,
    owner: extra.owner ?? null,
    evidence: Array.isArray(extra.evidence) ? extra.evidence : [],
    gaps: [...(Array.isArray(extra.gaps) ? extra.gaps : []), error].filter(Boolean).slice(-8),
    humanDecision: extra.humanDecision ?? null,
    nextAction,
    code,
    status,
    error,
    text: `${prefix}：${error}（code=${code}, status=${status}${field ? `, field=${field}` : ""}）下一步：${nextAction.text}`,
    fixHints: Array.isArray(result?.fixHints) && result.fixHints.length ? result.fixHints : [nextAction.text],
  };
  if (result?.details !== undefined) value.details = result.details;
  if (Array.isArray(result?.errors) && result.errors.length) value.errors = result.errors;
  if (field) value.field = field;
  if (typeof result?.createdSessionId === "string" && result.createdSessionId) value.createdSessionId = result.createdSessionId;
  return value;
}

export function taskFailure(prefix, result = {}, extra = {}) {
  const code = String(result?.code || extra.code || "TASK_FAILED");
  const { status, error, field } = taskFailureDetails(result, extra);
  const nextAction = taskFailureNextAction(result, extra, code);
  return buildTaskFailureValue(prefix, result, extra, { code, status, error, field, nextAction });
}

export function taskListRows(engine) {
  if (typeof engine?.list !== "function") return null;
  const rows = engine.list();
  return Array.isArray(rows) ? rows : [];
}

function leaderTeamForCaller(engine, sessionId) {
  let leaderTeam = null;
  try {
    leaderTeam = typeof engine?.teamForLeaderSession === "function" ? engine.teamForLeaderSession(sessionId) : null;
    if (leaderTeam && leaderTeam.status === "retired") leaderTeam = null;
  } catch { leaderTeam = null; }
  if (!leaderTeam && typeof engine?.teamList === "function") {
    try {
      leaderTeam = (engine.teamList() || []).find((team) => team?.leader?.sessionId === sessionId) || null;
    } catch { leaderTeam = null; }
  }
  return leaderTeam;
}

export function callerAttemptRole(engine, sessionId) {
  try { return engine?.runner?.sessionRole?.(sessionId) || null; } catch { return null; }
}

export function roleFromCallerAttempt(attemptRole) {
  if (attemptRole?.role === "worker") return { role: "member" };
  // 常驻团队 Leader 已由 leaderTeamForCaller 优先判定；走到 attempt 的 lead 是一次性受管 lead 节点。
  if (attemptRole?.role === "campaignLead" || attemptRole?.role === "leader") {
    return {
      role: "campaignLead",
      ...(typeof attemptRole.nodeId === "string" ? { nodeId: attemptRole.nodeId } : {}),
      ...(typeof attemptRole.attemptId === "string" ? { attemptId: attemptRole.attemptId } : {}),
      ...(typeof attemptRole.campaignId === "string" ? { campaignId: attemptRole.campaignId } : {}),
    };
  }
  if (attemptRole?.role && ["verifier", "reduce", "supervisor", "auditor"].includes(attemptRole.role)) {
    return {
      role: attemptRole.role,
      ...(typeof attemptRole.nodeId === "string" ? { nodeId: attemptRole.nodeId } : {}),
      ...(typeof attemptRole.attemptId === "string" ? { attemptId: attemptRole.attemptId } : {}),
      ...(typeof attemptRole.campaignId === "string" ? { campaignId: attemptRole.campaignId } : {}),
    };
  }
  return null;
}

export function callerIsManagedSession(engine, sessionId) {
  try { return engine?.runner?.teams?.isManagedSession?.(sessionId) === true; } catch { return false; }
}

function callerIsActiveProjectOwner(engine, sessionId) {
  let active = false;
  try {
    if (typeof engine.isActiveProjectOwnerSession === "function") {
      active = engine.isActiveProjectOwnerSession(sessionId) === true;
    } else if (typeof engine.projectOwners.listWorkspaces === "function") {
      for (const workspaceId of engine.projectOwners.listWorkspaces()) {
        if (engine.projectOwners.livePrimary(workspaceId)?.sessionId === sessionId) { active = true; break; }
      }
    }
  } catch { active = false; }
  return active;
}

/**
 * 0044 §5.3：按 exec.agent 的真实会话身份判定角色，不信参数自述。
 * - 常驻团队固定 Leader（engine.teamForLeaderSession）；
 * - 受管团队成员/子代理（runner.teams.isManagedSession）；
 * - 项目负责人（engine.isActiveProjectOwnerSession 或 projectOwners 名册里的在岗 primary/temp）。
 * 兼容只有引擎桩（没有 projectOwners 名册）的旧测试宿主：无从判定时按非受管调用者放行，
 * 只要检测到 Leader/成员身份就一定收紧；有 projectOwners 名册但不在岗则按非项目负责人拒绝。
 */
export function taskCallerRole(engine, sessionId) {
  if (typeof sessionId !== "string" || !sessionId.trim()) return { role: "anonymous" };
  const leaderTeam = leaderTeamForCaller(engine, sessionId);
  if (leaderTeam) return { role: "leader", team: leaderTeam };
  const attemptInfo = roleFromCallerAttempt(callerAttemptRole(engine, sessionId));
  if (attemptInfo) return attemptInfo;
  if (callerIsManagedSession(engine, sessionId)) return { role: "member" };
  if (engine?.projectOwners && typeof engine.projectOwners.livePrimary === "function") {
    return callerIsActiveProjectOwner(engine, sessionId) ? { role: "projectOwner" } : { role: "other" };
  }
  return { role: "caller" };
}

export function reportNowIso(now) {
  let value;
  try { value = typeof now === "function" ? now() : Date.now(); } catch { value = Date.now(); }
  if (value instanceof Date) value = value.getTime();
  if (typeof value === "number" && Number.isFinite(value)) return new Date(value).toISOString();
  return new Date().toISOString();
}
