/**
 * queue-closeout.js — 原生工作池全部 verified 后的 campaign 收口映射。
 *
 * 只做纯状态映射与对 engine.finalize() 的编排；状态机、账本、生命周期与真人 gate
 * 仍由 engine 原有路径完成，不新增公开工具动作。
 */
import { sha256 } from "./ledger.js";
import { isWorkQueueCampaign } from "./work-queue.js";

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function collectCloseoutState(items) {
  const verifiedIds = [];
  const satisfiedNodeIds = new Set();
  const blocking = [];
  for (const item of items) {
    const state = String(item.state || "");
    const nodeId = item.nodeId || item.id;
    if (item.kind === "supervise") {
      if (["delivered", "verified", "accepted"].includes(state)) satisfiedNodeIds.add(nodeId);
      else blocking.push({ itemId: item.id, state });
      continue;
    }
    if (state === "verified" || state === "accepted") {
      verifiedIds.push(item.id);
      satisfiedNodeIds.add(nodeId);
      continue;
    }
    blocking.push({ itemId: item.id, state });
  }
  return { verifiedIds, satisfiedNodeIds, blocking };
}

function pendingVerifyNodes(campaign, satisfiedNodeIds) {
  const nodes = (campaign.nodes || []).filter((node) => node && node.kind === "verify"
    && !["completed", "cancelled", "skipped"].includes(node.status));
  const unsupported = nodes.filter((node) => {
    const deps = [...(Array.isArray(node.deps) ? node.deps : []), ...(Array.isArray(node.verifies) ? node.verifies : [])];
    return !deps.length || deps.some((dep) => !satisfiedNodeIds.has(dep));
  });
  return { nodes, unsupported };
}

function markProductionUnitsAccepted(campaign, items, now) {
  for (const item of items) {
    if (item.kind === "supervise") continue;
    const targetId = item.nodeId || item.id;
    const unit = (campaign.units || []).find((entry) => entry && (entry.id === targetId || entry.nodeId === targetId));
    if (!unit) continue;
    const verification = isPlainObject(item.verification) ? item.verification : {};
    unit.status = "accepted";
    unit.verified = true;
    unit.validated = true;
    unit.evidenceComplete = true;
    unit.producerEnded = true;
    unit.acceptedAt = unit.acceptedAt || item.verifiedAt || now;
    const verifier = item.verifiedBy || verification.verifierSessionId;
    if (verifier) unit.verifierSessionId = verifier;
  }
}

function acceptedItemIds(node, items) {
  const ids = [];
  for (const id of [...(Array.isArray(node.verifies) ? node.verifies : []), ...(Array.isArray(node.deps) ? node.deps : [])]) {
    const item = items.find((entry) => (entry.nodeId || entry.id) === id || entry.id === id);
    if (item && item.kind !== "supervise" && !ids.includes(item.id)) ids.push(item.id);
  }
  return ids;
}

function completeDerivedVerifyNodes(items, nodes, productionCount, now) {
  for (const node of nodes) {
    const acceptedIds = acceptedItemIds(node, items);
    const summary = `工作池逐项独立复核通过：${acceptedIds.length}/${productionCount} 项 verified`;
    node.status = "completed";
    node.error = null;
    node.startedAt = node.startedAt || now;
    node.endedAt = node.endedAt || now;
    node.result = {
      status: "completed", summary, hash: sha256(summary),
      structured: { status: "completed", pass: true, summary, acceptedUnitIds: acceptedIds, checks: [] },
    };
    node.verification = {
      acceptedUnitIds: acceptedIds, checksOk: true, reasons: [], independent: true,
      source: "queue_item_verifications",
    };
  }
}

/**
 * 工作池收口前置映射（纯状态、无 I/O）：所有生产项已 verified/accepted、监督项 delivered
 * 且没有 open/running/delivered/blocked/stopped 残留时，把 campaign 映射到经典收口前置面：
 * unit 记 accepted（机器独立复核，不是真人 accepted）、派生 verify 节点完成并写入逐项复核汇总。
 */
export function prepareWorkQueueCloseout(campaign, { now = new Date().toISOString() } = {}) {
  if (!isWorkQueueCampaign(campaign)) return { ready: false, reason: "not_work_queue", blocking: [] };
  const items = (campaign.workQueue.order || []).map((id) => campaign.workQueue.items?.[id]).filter(Boolean);
  if (!items.length) return { ready: false, reason: "no_items", blocking: [] };
  const { verifiedIds, satisfiedNodeIds, blocking } = collectCloseoutState(items);
  if (blocking.length) return { ready: false, reason: "items_not_terminal", blocking };
  const productionCount = items.filter((item) => item.kind !== "supervise").length;
  if (productionCount === 0) return { ready: false, reason: "no_production_items", blocking: [] };
  const { nodes, unsupported } = pendingVerifyNodes(campaign, satisfiedNodeIds);
  if (unsupported.length) {
    return {
      ready: false, reason: "verify_dependency_uncovered",
      blocking: unsupported.map((node) => ({ itemId: node.id, state: node.status })),
    };
  }
  markProductionUnitsAccepted(campaign, items, now);
  completeDerivedVerifyNodes(items, nodes, productionCount, now);
  return {
    ready: true, reason: null, blocking: [],
    verifiedItemIds: verifiedIds, derivedVerifyNodeIds: nodes.map((node) => node.id),
  };
}

/** 触发一次收口：只有确实能按既有评估收口才走 finalize，避免把旧快照误写成 blocked。 */
export function maybeCloseQueueCampaign(engine, taskId) {
  const id = typeof taskId === "string" ? taskId.trim() : "";
  if (!id || engine.disposed || engine.quarantined || engine.readOnly) return null;
  let campaign = null;
  try { campaign = engine.store?.getCampaign?.(id); } catch { campaign = null; }
  if (!campaign || !isWorkQueueCampaign(campaign)) return null;
  if (!["running", "planned"].includes(campaign.status)) return null;
  const snapshot = JSON.stringify(campaign);
  try {
    const prepared = prepareWorkQueueCloseout(campaign, { now: engine.isoNow() });
    if (!prepared.ready) return null;
    const evaluation = engine.evaluateFinalize(campaign);
    if (!["completed", "listening"].includes(evaluation.outcome)) {
      engine._restoreCampaignSnapshot?.(campaign, snapshot);
      return null;
    }
    return engine.finalize(campaign);
  } catch (error) {
    engine._restoreCampaignSnapshot?.(campaign, snapshot);
    engine.logger?.(`queue closeout failed (${id}): ${String(error?.message || error).slice(0, 200)}`);
    return null;
  }
}

/** 异步触发（排在当前写调用栈之后，避免抢在调用返回与断言之前改状态）。 */
export function scheduleQueueCloseout(engine, taskId) {
  if (typeof taskId !== "string" || !taskId) return;
  Promise.resolve().then(() => maybeCloseQueueCampaign(engine, taskId))
    .catch((error) => engine.logger?.(`queue closeout failed (${taskId}): ${String(error?.message || error).slice(0, 200)}`));
}

/** 重启恢复：旧快照可能停在“全部 verified 但尚未收口”，补走一次幂等收口。 */
export function recoverQueueCloseouts(engine) {
  const closed = [];
  if (engine.disposed || engine.quarantined || engine.readOnly) return closed;
  let summaries = [];
  try { summaries = engine.store?.listCampaigns?.() || []; } catch { summaries = []; }
  for (const summary of summaries) {
    let campaign = null;
    try { campaign = engine.store?.getCampaign?.(summary?.id); } catch { campaign = null; }
    if (!campaign || !isWorkQueueCampaign(campaign) || !["running", "planned"].includes(campaign.status)) continue;
    const result = maybeCloseQueueCampaign(engine, campaign.id);
    if (!result) continue;
    if (typeof result.then === "function") {
      result.catch((error) => engine.logger?.(`queue closeout failed (${campaign.id}): ${String(error?.message || error).slice(0, 200)}`));
      closed.push({ taskId: campaign.id, status: "finalizing" });
    } else {
      closed.push({ taskId: campaign.id, status: result.status || campaign.status });
    }
  }
  return closed;
}
