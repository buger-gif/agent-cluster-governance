/**
 * owner-progress.js — 项目负责人 50 分钟进展指纹（纯函数、只读）。
 *
 * 只认独立分支上的真实事实：节点/attempt 状态、单元验收、工作池领取/交付/复核、
 * 与任务关联的团队交办状态、团队 Leader 主动汇报、角色主动 `cluster_task.report`。
 * 明确不读 campaign.updatedAt / lastProgressAt / 自动进度报告 / 提醒计数，也不读
 * 等待分支的节点/单元；因此自动汇报或提醒本身不会刷新“有进展”。
 */

import { humanWaitClosure } from "./human-wait.js";

function stableValue(value) {
  if (Array.isArray(value)) return value.map(stableValue);
  if (!value || typeof value !== "object") return value;
  const out = {};
  for (const key of Object.keys(value).sort()) out[key] = stableValue(value[key]);
  return out;
}

function nodeFacts(node) {
  return {
    id: node.id,
    kind: node.kind || null,
    status: node.status || null,
    attempts: Number.isInteger(node.attempts) ? node.attempts : 0,
    attemptId: node.attemptId || null,
    queuedAt: node.queuedAt || null,
    startedAt: node.startedAt || null,
    endedAt: node.endedAt || null,
    deferred: node.deferred === true,
    attempt: node.attempt ? {
      attemptId: node.attempt.attemptId || null,
      status: node.attempt.status || null,
      startedAt: node.attempt.startedAt || null,
      endedAt: node.attempt.endedAt || null,
    } : null,
  };
}

function unitFacts(unit) {
  return {
    id: unit.id,
    nodeId: unit.nodeId || null,
    status: unit.status || null,
    verified: unit.verified === true,
    validated: unit.validated === true,
    acceptedAt: unit.acceptedAt || null,
    verifiedAt: unit.verifiedAt || null,
    producerAttemptId: unit.producerAttemptId || null,
  };
}

function workQueueFacts(item) {
  return {
    id: item.id,
    nodeId: item.nodeId || null,
    state: item.state || null,
    attempt: Number.isInteger(item.attempt) ? item.attempt : 0,
    currentClaimId: item.currentClaimId || null,
    deliveredAt: item.deliveredAt || null,
    blockedAt: item.blockedAt || null,
    verifiedAt: item.verifiedAt || null,
    resultSummary: item.result?.summary || null,
  };
}

function claimedTeamIds(campaign) {
  const ids = new Set();
  for (const claim of Object.values(campaign?.workQueue?.claims || {})) {
    if (!claim || claim.state !== "active") continue;
    const owner = claim.owner || {};
    if (owner.kind === "team" || owner.kind === "team-member") {
      const id = owner.teamId || owner.id;
      if (typeof id === "string" && id) ids.add(id);
    }
  }
  return ids;
}

function linkedTeamIds(campaign) {
  const ids = claimedTeamIds(campaign);
  for (const id of [
    ...(Array.isArray(campaign?.teamIds) ? campaign.teamIds : []),
    campaign?.taskEntry?.teamId || null,
  ]) if (typeof id === "string" && id) ids.add(id);
  return ids;
}

function relevantTeamAssignments(campaign, teamAssignments) {
  const claimed = claimedTeamIds(campaign);
  const linkedIds = new Set(Array.isArray(campaign?.teamAssignmentIds) ? campaign.teamAssignmentIds : []);
  const taskTeamId = campaign?.taskEntry?.teamId || null;
  return teamAssignments.filter((assignment) => {
    if (!assignment || !assignment.id) return false;
    if (assignment.taskId === campaign.id) return true;
    if (linkedIds.has(assignment.id)) return true;
    if (assignment.state !== "running") return false;
    if (claimed.has(assignment.teamId)) return true;
    return Boolean(taskTeamId && assignment.teamId === taskTeamId);
  });
}

function teamAssignmentFacts(assignment) {
  return {
    id: assignment.id,
    teamId: assignment.teamId || null,
    state: assignment.state || null,
    startedAt: assignment.startedAt || null,
    endedAt: assignment.endedAt || null,
    stopReason: assignment.stopReason || null,
    summary: assignment.summary || null,
    evidenceCount: Array.isArray(assignment.evidence) ? assignment.evidence.length : 0,
    attemptCount: Array.isArray(assignment.attempts) ? assignment.attempts.length : 0,
    result: stableValue(assignment.result ?? null),
    delivery: stableValue(assignment.delivery ?? null),
    verification: stableValue(assignment.verification ?? null),
    acceptance: stableValue(assignment.acceptance ?? null),
    reportId: assignment.reportId || null,
    reportAt: assignment.reportAt || null,
  };
}

function roleReportFacts(campaign, closure) {
  const reports = Array.isArray(campaign?.reports) ? campaign.reports : [];
  return reports
    .filter((report) => report
      && (report.source === "cluster_task.report" || typeof report.reporterRole === "string")
      && !(report.nodeId && closure.has(report.nodeId)))
    .map((report) => ({
      id: report.id || report.reportId || null,
      at: report.at || null,
      kind: report.kind || null,
      reporterRole: report.reporterRole || null,
      nodeId: report.nodeId || null,
    }))
    .sort((a, b) => String(a.id || a.at || "").localeCompare(String(b.id || b.at || "")));
}

function relevantTeamReports(teamReports, assignments, linkedTeams) {
  const assignmentIds = new Set(assignments.map((item) => item.id));
  const teamIds = new Set([
    ...assignments.map((item) => item.teamId).filter(Boolean),
    ...(linkedTeams || []),
  ]);
  return (Array.isArray(teamReports) ? teamReports : [])
    .filter((record) => record && (
      (record.assignmentId && assignmentIds.has(record.assignmentId))
      || (record.teamId && teamIds.has(record.teamId))
    ))
    .map((record) => ({
      id: record.id || null,
      seq: Number.isInteger(record.seq) ? record.seq : null,
      at: record.at || null,
      kind: record.kind || null,
      teamId: record.teamId || null,
      assignmentId: record.assignmentId || null,
    }))
    .sort((a, b) => String(a.id || a.seq || "").localeCompare(String(b.id || b.seq || "")));
}

function currentBranchFacts(campaign) {
  const { closure } = humanWaitClosure(campaign, { includeOpenTargets: true });
  const nodes = (Array.isArray(campaign?.nodes) ? campaign.nodes : [])
    .filter((node) => node && typeof node.id === "string" && !closure.has(node.id))
    .map(nodeFacts)
    .sort((a, b) => a.id.localeCompare(b.id));
  const units = (Array.isArray(campaign?.units) ? campaign.units : [])
    .filter((unit) => {
      if (!unit) return false;
      const nodeId = unit.nodeId || unit.id;
      return !nodeId || !closure.has(nodeId);
    })
    .map(unitFacts)
    .sort((a, b) => String(a.id).localeCompare(String(b.id)));
  const items = Object.values(campaign?.workQueue?.items || {})
    .filter((item) => {
      if (!item) return false;
      const nodeId = item.nodeId || item.id;
      return !nodeId || !closure.has(nodeId);
    })
    .map(workQueueFacts)
    .sort((a, b) => String(a.id).localeCompare(String(b.id)));
  return { closure, nodes, units, items };
}

/**
 * 稳定进展指纹（JSON 字符串）。无独立分支时仅反映空集；调用方应先确认存在独立分支
 * 与可执行状态，再据此判断 50 分钟是否变化。
 */
export function progressFingerprint(campaign, {
  teamAssignments = [],
  teamReports = [],
} = {}) {
  if (!campaign || typeof campaign !== "object") return "null";
  const { closure, nodes, units, items } = currentBranchFacts(campaign);
  const linkedTeams = linkedTeamIds(campaign);
  const assignments = relevantTeamAssignments(campaign, Array.isArray(teamAssignments) ? teamAssignments : []);
  const fingerprint = {
    v: 1,
    nodes,
    units,
    workQueue: items,
    teamAssignments: assignments.map(teamAssignmentFacts)
      .sort((a, b) => String(a.id).localeCompare(String(b.id))),
    teamReports: relevantTeamReports(teamReports, assignments, linkedTeams),
    roleReports: roleReportFacts(campaign, closure),
  };
  return JSON.stringify(stableValue(fingerprint));
}

/** 独立分支活跃状态：独立 pending/running/queued 与其中正在执行的数量。 */
export function independentBranchActivity(campaign) {
  const { closure } = humanWaitClosure(campaign, { includeOpenTargets: true });
  const nodes = (Array.isArray(campaign?.nodes) ? campaign.nodes : [])
    .filter((node) => node && typeof node.id === "string" && !closure.has(node.id));
  return {
    active: nodes.filter((node) => ["pending", "running", "queued"].includes(node.status)).length,
    executing: nodes.filter((node) => node.status === "running" || node.status === "queued").length,
  };
}
