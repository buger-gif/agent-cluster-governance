/**
 * engine-reconcile-wait.js — 重启对账时节点级等待不阻塞独立分支。
 *
 * running 的不安全活跃节点转 deferred 后，只有等待闭包外没有 pending/running/queued 分支才整单等待；
 * 旧 awaiting-human/deferred 若闭包外仍有可推进分支且无待批审批/未批 high_risk 关口，恢复 running。
 * 所有状态仍只写既有 campaign/账本，不新增定时器、开关或持久字段。
 */
import { humanWaitClosure, independentActiveNodes } from "./human-wait.js";

export function clearAwaitingRedelivery(campaign) {
  if (campaign && campaign.status !== "awaiting-human") {
    campaign.awaitingRedeliveries = 0;
    campaign.awaitingReportAt = null;
  }
}

/** 是否仍有会挡住自动恢复的待批审批/未批 high_risk 关口。 */
export function campaignHasPendingHumanGate(engine, campaign) {
  const approvals = Array.isArray(campaign?.approvals) ? campaign.approvals : [];
  if (approvals.some((item) => item && item.state === "pending")) return true;
  const gates = Array.isArray(campaign?.taskEntry?.gates) ? campaign.taskEntry.gates : [];
  return gates.includes("high_risk") && !engine.humanGateGranted(campaign, "high_risk");
}

function hasIndependentActiveWaitBranch(campaign) {
  return independentActiveNodes(campaign).length > 0;
}

/**
 * running 的重启中断节点：安全节点已自动重排；不安全节点转 deferred 并创建/合并 deferral 问题。
 * 等待闭包外仍有可推进节点时保持 running 并 schedule；只有全部可推进分支都落入等待闭包才整单等待。
 */
export function deferRestartNodesAndWait(engine, campaign, from, needHuman) {
  const attempts = [];
  const deferredIds = [];
  for (const node of needHuman) {
    if (!engine.canTransition("node", node.status, "deferred")) continue;
    node.status = "deferred";
    node.deferred = true;
    node.deferredReason = `插件重启：节点 ${node.id} 执行中断（第 ${node.attempts || 1} 次尝试），需人工确认重试或放弃`;
    node.restartedFrom = "running";
    node.retryable = (node.attempts || 0) <= (campaign.policy?.retryLimit ?? 1);
    deferredIds.push(node.id);
    attempts.push({ nodeId: node.id, attempts: node.attempts || 0, retryable: node.retryable });
  }
  if (!deferredIds.length) return null;
  const independent = independentActiveNodes(campaign);
  const partial = independent.length > 0;
  if (partial) {
    campaign.status = "running";
    clearAwaitingRedelivery(campaign);
    campaign.awaitingReason = null;
  } else {
    clearAwaitingRedelivery(campaign);
    campaign.status = "awaiting-human";
    campaign.awaitingReason = `插件重启：节点 ${deferredIds.join(",")} 执行中断，需人工确认（attempts 已保留）`;
  }
  const existing = engine.openQuestions(campaign).find((question) => question.deferral === true);
  let questionId = null;
  if (existing) {
    // 已有未决 deferral：只合并新挂起节点，不重复问。
    const merged = new Set([...(existing.deferredTargets || []), ...deferredIds]);
    existing.deferredTargets = [...merged];
    existing.mergedAt = engine.isoNow();
    questionId = existing.id;
  } else {
    const asked = engine.ask(campaign.id, {
      text: `【需要你决定】插件重启：节点 ${deferredIds.join(",")} 执行中断（${attempts.map((item) => `${item.nodeId} 已尝试 ${item.attempts + 1} 次`).join("，")}），需人工确认重试或放弃。可在本会话说明重试（retry）或放弃（abandon），由项目负责人模型调用 cluster_user_action 提交。`,
      kind: "decision",
      options: [
        { id: "retry", label: "重试", effect: "approve" },
        { id: "abandon", label: "放弃", effect: "abandon" },
      ],
      defaultAnswer: null,
      reversible: false,
      deferral: true,
      deferredTargets: deferredIds,
    });
    if (asked?.ok) questionId = asked.question.id;
  }
  const action = partial ? "partial-waiting" : "awaiting-human";
  const reason = partial
    ? `插件重启：节点 ${deferredIds.join(",")} 转 deferred 等待人工；闭包外独立分支继续推进`
    : campaign.awaitingReason;
  engine.persist(campaign, "campaign.reconciled", {
    action,
    reason,
    from,
    to: campaign.status,
    attempts,
    deferred: deferredIds,
    questionId,
    reusedQuestion: Boolean(existing),
    ...(partial ? { independent: independent.map((node) => node.id) } : {}),
  });
  if (partial) engine.schedule(campaign);
  else engine.redeliverPending(campaign);
  return { id: campaign.id, action, from, to: campaign.status };
}

/**
 * 旧 awaiting-human/deferred：有待批审批/未批 high_risk 关口时优先保留等待并补投，绝不先恢复
 * restart deferral；无关口时才尝试安全自动恢复，或恢复闭包外仍有可推进分支的 running。
 */
export function reconcileWaitingCampaign(engine, campaign, from) {
  if (campaignHasPendingHumanGate(engine, campaign)) {
    const reason = `${from}：仍有待批审批/未批 high_risk 关口，保留问题与挂起节点并补投 ReportDelivery`;
    engine.persist(campaign, "campaign.reconciled", { action: "redeliver", reason, from, to: from });
    engine.redeliverPending(campaign);
    return { id: campaign.id, action: "redeliver", from, to: from };
  }
  const recovered = engine.recoverRestartDeferred(campaign);
  if (recovered.length) {
    engine.schedule(campaign);
    return { id: campaign.id, action: "restart-auto-retry", from, to: campaign.status };
  }
  if (hasIndependentActiveWaitBranch(campaign)) {
    const independent = independentActiveNodes(campaign);
    campaign.status = "running";
    campaign.awaitingReason = null;
    clearAwaitingRedelivery(campaign);
    engine.persist(campaign, "campaign.reconciled", {
      action: "partial-waiting",
      reason: `${from}：等待闭包外仍有可推进分支，恢复 running（保留未决问题与挂起节点）`,
      from,
      to: "running",
      independent: independent.map((node) => node.id),
    });
    engine.schedule(campaign);
    return { id: campaign.id, action: "partial-waiting", from, to: "running" };
  }
  const reason = `${from}：保留待办/问题并补投 ReportDelivery`;
  engine.persist(campaign, "campaign.reconciled", { action: "redeliver", reason, from, to: from });
  engine.redeliverPending(campaign);
  return { id: campaign.id, action: "redeliver", from, to: from };
}
