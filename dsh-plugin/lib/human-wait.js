/**
 * human-wait.js — 人类等待闭包与独立分支分类（纯函数、只读）。
 *
 * 节点级等待只来自真实等待事实：节点 status=awaiting-human/deferred，或（仅提醒分类时）
 * 开放延期问题 deferredTargets 指向的非终态节点/工作池条目。沿 deps 向下游求闭包；闭包外仍为
 * pending/running/queued 的节点才是可独立推进的分支。普通 blocked/blockedAt 不是人工等待证据。
 */

const ACTIVE_NODE_STATUSES = new Set(["pending", "running", "queued"]);
const TERMINAL_NODE_STATUSES = new Set(["completed", "cancelled"]);

function nodeList(campaign) {
  return Array.isArray(campaign?.nodes) ? campaign.nodes.filter((node) => node && typeof node.id === "string") : [];
}

function openDeferralTargetIds(campaign, nodes) {
  const ids = new Set();
  for (const question of Array.isArray(campaign?.questions) ? campaign.questions : []) {
    if (!question || question.state !== "open" || question.deferral !== true) continue;
    if (!Array.isArray(question.deferredTargets)) continue;
    for (const id of question.deferredTargets) if (typeof id === "string" && id) ids.add(id);
  }
  const targets = new Set();
  for (const node of nodes) {
    if (ids.has(node.id) && !TERMINAL_NODE_STATUSES.has(node.status)) targets.add(node.id);
  }
  // 只有开放延期问题显式 deferredTargets 指向的工作池条目才算等待；技术失败 blocked 不在此列。
  for (const [key, item] of Object.entries(campaign?.workQueue?.items || {})) {
    if (!item || typeof item !== "object") continue;
    const itemId = typeof item.id === "string" && item.id ? item.id : key;
    if (ids.has(itemId) && item.state !== "verified" && item.state !== "accepted" && item.state !== "stopped") {
      targets.add(typeof item.nodeId === "string" && item.nodeId ? item.nodeId : itemId);
    }
  }
  return targets;
}

/**
 * 计算等待闭包。默认只按节点状态（供调度/收口使用）；提醒分类传
 * includeOpenTargets=true 时，开放延期问题显式 deferredTargets 也作为等待种子。
 * 开放问题没有 deferredTargets 时不会自动把所有 deferred 判成整项等待：只有真实
 * deferred/awaiting 节点会进入种子。
 */
export function humanWaitClosure(campaign, { includeOpenTargets = false } = {}) {
  const nodes = nodeList(campaign);
  const seeds = new Set();
  for (const node of nodes) {
    if (node.status === "awaiting-human" || node.status === "deferred") seeds.add(node.id);
  }
  if (includeOpenTargets) {
    for (const id of openDeferralTargetIds(campaign, nodes)) seeds.add(id);
  }
  const closure = new Set(seeds);
  let grew = true;
  while (grew) {
    grew = false;
    for (const node of nodes) {
      if (closure.has(node.id)) continue;
      if ((node.deps || []).some((dep) => closure.has(dep))) {
        closure.add(node.id);
        grew = true;
      }
    }
  }
  return { seeds, closure };
}

/** 闭包外、仍可独立推进的活跃节点（pending/running/queued）。 */
export function independentActiveNodes(campaign, options = {}) {
  const nodes = nodeList(campaign);
  const { closure } = humanWaitClosure(campaign, options);
  return nodes.filter((node) => ACTIVE_NODE_STATUSES.has(node.status) && !closure.has(node.id));
}

function pendingApproval(campaign) {
  return (Array.isArray(campaign?.approvals) ? campaign.approvals : []).some((item) => item && item.state === "pending");
}

function queueHighRiskGatePending(campaign) {
  if (!campaign?.workQueue) return false;
  const approvals = Array.isArray(campaign.approvals) ? campaign.approvals : [];
  if (approvals.some((item) => item && item.state === "pending"
    && (item.gate === "high_risk" || item.action === "gate.high_risk"))) return true;
  const gates = Array.isArray(campaign.taskEntry?.gates) ? campaign.taskEntry.gates : [];
  if (!gates.includes("high_risk")) return false;
  return !approvals.some((item) => item && item.state === "grant"
    && (item.gate === "high_risk" || item.action === "gate.high_risk"));
}

/**
 * 是否整项只剩等待真人：存在真实等待事实（等待闭包种子、待批真人审批、工作池 high_risk
 * 关口）且没有闭包外的活跃节点；工作池 high_risk 未批按整池等待处理。
 */
export function isWholeCampaignWaitingOnHuman(campaign) {
  const { seeds } = humanWaitClosure(campaign, { includeOpenTargets: true });
  const queueWait = queueHighRiskGatePending(campaign);
  if (queueWait) return true;
  if (!seeds.size && !pendingApproval(campaign)) return false;
  return independentActiveNodes(campaign, { includeOpenTargets: true }).length === 0;
}

export function activeNodeStatuses(campaign) {
  return nodeList(campaign).filter((node) => ACTIVE_NODE_STATUSES.has(node.status)).map((node) => node.status);
}
