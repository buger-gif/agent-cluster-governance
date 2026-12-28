/**
 * engine-attempt.js — runOneAttempt 的启动、执行与用量结算阶段。
 * 所有宿主/引擎能力通过首参 engine 显式调用，保持与原实现相同的执行顺序与副作用。
 */
import { randomUUID } from "node:crypto";
import { BLOCK_CODES } from "./contracts.js";
import {
  ATTEMPT_RECORD_LIMIT, findAttemptRecord, normalizeRunnerErrorOutcome,
} from "./engine-attempt-helpers.js";

/** 准备 attempt 上下文：prompt、依赖快照、预算与硬截止检查。预算已耗尽返回 null。 */
export function prepareAttemptContext(engine, campaign, node) {
  const previousAttemptId = node.attemptId;
  // W13：attempts/attemptId 只在真正拿到容量槽位后落账；reserveSlot 排队期被
  // pause abort（或容量非法 fail-closed）不算一次尝试，不能消耗重试额度。
  const nextAttempt = (node.attempts || 0) + 1;
  // H：本次尝试所属的 pause 世代。pause/resume 会推进 pauseEpoch；abort 分支按
  // epoch 判定「这次 abort 是否已过期」，不再读实时 campaign.status 覆盖新 attempt。
  const pauseEpochAtStart = campaign.pauseEpoch || 0;
  const deps = node.deps.map((id) => campaign.nodes.find((n) => n.id === id)).filter(Boolean).map((dep) => ({
    id: dep.id,
    title: dep.title,
    result: dep.result,
    sessionId: dep.sessionId,
  }));
  const frozenManualText = node.manualText != null ? node.manualText : engine.manualText(campaign, node);
  // W70-1：attemptId 在 prompt 构建前分配并注入模板（模板里的 attemptId/attempt 根与落账一致；
  // 槽位未拿到前不写 node.attemptId，避免排队/暂停 abort 消耗 attempt 计数）。
  const plannedAttemptId = `a${String(nextAttempt).padStart(4, "0")}`;
  const prompt = engine.promptFor(campaign, { ...node, attemptId: plannedAttemptId }, deps, frozenManualText);
  node.prompt = prompt;
  // B7 运行态：attempt/revision 契约 + 硬截止预算 + 全局容量槽位（任何闸门失败都 fail-closed）。
  node.executionRevision = campaign.executionRevision || node.executionRevision || null;
  const budget = engine.nodeBudget(campaign, node);
  if (budget.exhausted) {
    node.status = "failed";
    node.error = `hardDeadline 已过：${new Date(budget.deadlineAt).toISOString()}`;
    campaign.runtime = campaign.runtime || {};
    campaign.runtime.deadline = campaign.runtime.deadline || engine.resolveDeadline(campaign);
    if (campaign.runtime.deadline) campaign.runtime.deadline.exceededAt = engine.isoNow();
    engine.blockCampaign(campaign, {
      code: BLOCK_CODES.HARD_DEADLINE,
      reason: `节点 ${node.id} 未启动：${node.error}`,
      nodeId: node.id,
      evidence: { budget, deadlineAt: budget.deadlineAt },
      kind: "node.failed",
      payload: { nodeId: node.id, error: node.error, budget },
    });
    return null;
  }
  node.timeoutMs = budget.timeoutMs;
  node.deadlineAt = budget.deadlineAt;
  return { previousAttemptId, nextAttempt, pauseEpochAtStart, plannedAttemptId, prompt, budget };
}

/** 排队期 budget latch：释放等待、退回 pending，不算尝试、不写 failed。 */
function handleBudgetLatchReserveError(engine, campaign, node, gate, error, previousAttemptId) {
  if (!(error?.name === "BudgetLatch" || error?.code === "budget_exceeded" || gate.budgetTripped
    || (error?.code === "capacity_aborted" && campaign.budget?.trippedAt))) return false;
  if (!gate.staleObject && !gate.frozen && !gate.cancelled) {
    if (node.attemptId === previousAttemptId && (node.status === "queued" || node.status === "pending")) {
      node.status = "pending";
      node.error = null;
      node.queueSince = null;
      if (node.sessionId == null && node.result == null) engine.persist(campaign, "node.requeued", { nodeId: node.id, reason: "budget_exceeded", started: false });
    }
    engine.drainBudgetLatch(campaign);
  }
  return true;
}

/** 排队期 abort/取消：取消优先于暂停；陈旧对象或旧世代不得改写权威节点。 */
function handleReserveAbortError(engine, campaign, node, gate, error, signal, previousAttemptId) {
  if (!(error?.name === "AbortError" || signal.aborted)) return false;
  if (gate.staleObject || gate.frozen || gate.cancelled) return true;
  if (gate.paused) {
    if (node.attemptId !== previousAttemptId) return true;
    node.status = "pending";
    node.error = null;
    engine.persist(campaign, "node.paused", { nodeId: node.id });
    return true;
  }
  if (gate.epochChanged || gate.status !== "running") return true;
  node.status = "failed";
  node.error = "campaign cancelled";
  node.endedAt = engine.isoNow();
  return true;
}

/** reserveSlot 抛错的统一处理：latch → abort → 栅栏失效 → 排队超时 → 容量非法。 */
function handleReserveSlotError(engine, campaign, node, signal, error, ctx) {
  const { previousAttemptId } = ctx;
  const gate = engine.driveGate(campaign, signal);
  if (handleBudgetLatchReserveError(engine, campaign, node, gate, error, previousAttemptId)) return;
  if (handleReserveAbortError(engine, campaign, node, gate, error, signal, previousAttemptId)) return;
  if (gate.staleObject || gate.frozen || gate.cancelled || gate.epochChanged || gate.paused) return;
  if (error?.name === "QueueTimeout") {
    node.status = "failed";
    node.queueSince = null;
    node.error = error.message;
    node.endedAt = engine.isoNow();
    engine.persist(campaign, "node.failed", { nodeId: node.id, error: node.error, queueTimeout: true });
    engine.report(campaign, "digest", `【排队超时】${node.id} ${node.error}；全局容量可能不足或存在泄漏，请检查 capacity 与在跑节点。`, { route: "inbox" });
    return;
  }
  node.status = "failed";
  node.error = `容量配置非法：${String(error?.message || error).slice(0, 300)}`;
  engine.blockCampaign(campaign, {
    code: BLOCK_CODES.CAPACITY_INVALID,
    reason: node.error,
    nodeId: node.id,
    evidence: { message: node.error, capacity: campaign.capacity || null },
    kind: "node.failed",
    payload: { nodeId: node.id, error: node.error, capacity: true },
  });
}

/** 槽位刚拿到又被 cancel/pause/新世代作废：先归还槽位，不落 node.started。 */
function handleReservedSlotGate(engine, campaign, node, signal, reservation, ctx) {
  const { previousAttemptId, pauseEpochAtStart } = ctx;
  const reservedGate = engine.driveGate(campaign, signal, { pauseEpochAtStart });
  if (reservedGate.running) return true;
  engine.releaseSlot(campaign, node, reservation);
  node.queueSince = null;
  if (reservedGate.budgetTripped && !reservedGate.staleObject && !reservedGate.frozen && !reservedGate.cancelled) {
    // post-grant 查获 latch：槽位已归还，尚未开始且无收据的节点退回 pending（不算尝试）。
    if (node.attemptId === previousAttemptId) {
      node.status = "pending";
      node.error = null;
      engine.persist(campaign, "node.requeued", { nodeId: node.id, reason: "budget_exceeded", started: false, postGrant: true });
    }
    engine.drainBudgetLatch(campaign);
    return false;
  }
  if (!reservedGate.staleObject && !reservedGate.frozen && !reservedGate.cancelled) {
    if (reservedGate.paused && node.attemptId === previousAttemptId) {
      node.status = "pending";
      node.error = null;
      engine.persist(campaign, "node.paused", { nodeId: node.id });
    } else if (reservedGate.aborted && !reservedGate.epochChanged && reservedGate.status === "running") {
      node.status = "pending";
      node.error = null;
    }
  }
  return false;
}

/**
 * 取得全局容量槽位（排队/取消/预算 latch/容量非法的全部分支）。
 * 返回 reservation；任何提前退出返回 null（调用方直接 return）。
 */
export async function reserveAttemptSlot(engine, campaign, node, signal, ctx) {
  let reservation = null;
  // 先排队、后 running：只有真正拿到全局容量槽位的节点才算执行中。
  // 旧实现先写 running 再排队，槽位空出后 schedule() 因「没有 pending」不再派活 → 死锁。
  node.status = "queued";
  node.queueSince = engine.isoNow();
  try {
    reservation = await engine.reserveSlot(campaign, node, signal);
  } catch (error) {
    handleReserveSlotError(engine, campaign, node, signal, error, ctx);
    return null;
  }
  return handleReservedSlotGate(engine, campaign, node, signal, reservation, ctx) ? reservation : null;
}

/** 真正拿到槽位后登记 attempt 记录、在飞预算令牌与 node.started 账本。 */
export function startAttemptRecord(engine, campaign, node, ctx) {
  const attemptIdAtStart = ctx.plannedAttemptId;
  const attemptKeyAtStart = randomUUID();
  const startedAt = engine.isoNow();
  const attemptRecord = {
    version: 1,
    attemptKey: attemptKeyAtStart,
    attemptId: attemptIdAtStart,
    attempt: ctx.nextAttempt,
    executionRevision: node.executionRevision || null,
    pauseEpoch: Number.isInteger(ctx.pauseEpochAtStart) ? ctx.pauseEpochAtStart : null,
    sessionId: null,
    sessionSource: null,
    startedAt,
    endedAt: null,
    status: "running",
    outcomeStatus: null,
    resultHash: null,
    failureCode: null,
  };
  node.attemptKey = attemptKeyAtStart;
  node.attemptRecords = [
    ...(Array.isArray(node.attemptRecords) ? node.attemptRecords : []),
    attemptRecord,
  ].slice(-ATTEMPT_RECORD_LIMIT);
  // node.sessionId 只是当前 attempt 的别名：新 attempt 不继承旧会话；旧值永存于 attempts 台账。
  node.sessionId = null;
  node.sessionConflict = null;
  node.failureCode = null;
  node.nativeSessionTitle = null;
  node.envelopeAccepted = null;
  node.envelopeRepair = null;
  node.status = "running";
  node.startedAt = startedAt;
  node.queueSince = null;
  node.attempts = ctx.nextAttempt;
  node.attemptId = attemptIdAtStart;
  // W67 B1：修复轮内真正开始的 attempt 计入本轮（producerAttempts / verifying 状态）。
  engine.noteFixRoundAttemptStarted(campaign, node);
  // W70-3：登记本次派发的收据预期 + 在飞令牌（真实开始执行才算在飞；latch 要等这些结算）。
  const usagePath = engine.budgetPathForNode(campaign, node);
  const budgetToken = engine.beginBudgetAttempt(campaign, node, usagePath);
  engine.persist(campaign, "node.started", {
    nodeId: node.id,
    attempt: node.attempts,
    attemptId: node.attemptId,
    revision: node.executionRevision,
    model: node.model?.label || null,
    capacity: node.capacity || null,
    deadlineAt: ctx.budget.deadlineAt,
  });
  return { attemptIdAtStart, attemptKeyAtStart, startedAt, attemptRecord, usagePath, budgetToken };
}

/** onSession 回调：只按 attempt 记录归属，迟到回调不覆盖当前节点。 */
function onAttemptSession(engine, campaign, node, sessionId, started, signal) {
  if (!sessionId) return;
  const record = findAttemptRecord(node, started.attemptKeyAtStart);
  if (!record) return;
  const cbGate = engine.driveGate(campaign, signal);
  if (cbGate.staleObject || cbGate.aborted || cbGate.frozen || cbGate.cancelled
    || !cbGate.settleable) return;
  const currentAttempt = node.attemptKey === started.attemptKeyAtStart && node.attemptId === started.attemptIdAtStart;
  if (record.sessionId && record.sessionId !== sessionId) {
    const conflict = {
      at: engine.isoNow(),
      existingSessionId: record.sessionId,
      reportedSessionId: sessionId,
      source: "onSession",
      attemptKey: started.attemptKeyAtStart,
      attemptId: started.attemptIdAtStart,
    };
    record.sessionConflict = conflict;
    if (currentAttempt) {
      node.sessionConflict = conflict;
      engine.persist(campaign, "node.session_conflict", { nodeId: node.id, ...conflict });
    }
    return;
  }
  if (!record.sessionId) {
    record.sessionId = sessionId;
    record.sessionSource = "onSession";
  }
  // 旧 attempt 的迟到回调只能归属旧记录，绝不能改写当前 node.sessionId。
  if (!currentAttempt) return;
  node.sessionId = sessionId;
  engine.persist(campaign, "node.session", { nodeId: node.id, sessionId });
}

/** onWorkspace 回调：当前 attempt 才能把工作区 provenance 写回节点与 campaign。 */
function onAttemptWorkspace(engine, campaign, node, workspace, started, signal) {
  if (!workspace || !workspace.workspaceId) return;
  const cbGate = engine.driveGate(campaign, signal);
  if (cbGate.staleObject || cbGate.aborted || cbGate.frozen || cbGate.cancelled
    || !cbGate.settleable) return;
  if (node.attemptKey !== started.attemptKeyAtStart || node.attemptId !== started.attemptIdAtStart) return;
  node.workspace = { ...workspace, at: engine.isoNow() };
  // 任务契约：工作区 provenance 落在 campaign 上（已有 path 只补 workspaceId/createdByPlugin）。
  const current = campaign.workspace && typeof campaign.workspace === "object" ? campaign.workspace : {};
  campaign.workspace = {
    ...current,
    path: current.path || workspace.path || null,
    workspaceId: workspace.workspaceId,
    createdByPlugin: workspace.created === true,
    createdAt: current.createdAt || engine.isoNow(),
  };
  engine.persist(campaign, "node.workspace", { nodeId: node.id, ...workspace });
}

/** 调 runner.execute；异常归一成 outcome，不向外抛。 */
export async function executeAttempt(engine, campaign, node, ctx, started, signal) {
  try {
    node.sessionMode = engine.defaultCampaignNodeSessionMode(campaign, node);
    // 叶节点闲时阈值只用于催办；全局 hardDeadline 的剩余毫秒单独传给 runner 做硬墙。
    const boundCampaign = {
      ...campaign,
      policy: {
        ...campaign.policy,
        timeoutMs: ctx.budget.idleTimeoutMs ?? 0,
        ...(ctx.budget.remainingMs != null ? { hardDeadlineMs: Math.max(0, ctx.budget.remainingMs) } : {}),
      },
    };
    return await engine.runner.execute({
      campaign: boundCampaign,
      node,
      prompt: ctx.prompt,
      signal,
      checkArtifactPath: engine.runtimeConfig.checkArtifactPath || null,
      onSession: (sessionId) => onAttemptSession(engine, campaign, node, sessionId, started, signal),
      onWorkspace: (workspace) => onAttemptWorkspace(engine, campaign, node, workspace, started, signal),
    });
  } catch (error) {
    return normalizeRunnerErrorOutcome(error);
  }
}

/** W70-3：runner 返回后先按逐次收据记账，再关闭剩余预算预期；失败/取消后的迟到收据同样入账。 */
export function settleAttemptUsage(engine, campaign, node, outcome, started) {
  const { attemptIdAtStart, usagePath, budgetToken } = started;
  const usageStage = node.kind === "verify" || node.kind === "audit" ? "verify" : node.kind === "report" ? "report" : "unit";
  const outcomeReceipts = [
    ...(Array.isArray(outcome?.receipts) ? outcome.receipts : []),
    ...(Array.isArray(outcome?.usageReceipts) ? outcome.usageReceipts : []),
  ];
  const seenIds = new Set();
  let hadReceipt = false;
  for (const rc of outcomeReceipts) {
    if (!rc || typeof rc !== "object") continue;
    const rid = typeof rc.receiptId === "string" ? rc.receiptId : null;
    if (rid && seenIds.has(rid)) continue;
    if (rid) seenIds.add(rid);
    hadReceipt = true;
    // O1：有收据时每条 entry 都按该次收据规范化（含未知收据 null/null/false），
    // 不再用 legacy outcome.tokens 给后续收据占位或把 unknown 洗成 known。
    engine.recordUsage(campaign, usageStage, {
      nodeId: node.id,
      attemptId: attemptIdAtStart,
      source: outcome.modeUsed || "runner",
      path: usagePath,
      receipt: rc,
      receiptId: rid,
    });
  }
  if (!hadReceipt) {
    // 没有逐次收据：旧式 input/output（若有）记 unknown；两者都无则只靠预期关闭记 missing。
    const input = outcome?.tokens?.input;
    const output = outcome?.tokens?.output;
    if (typeof input === "number" || typeof output === "number") {
      engine.recordUsage(campaign, usageStage, {
        input: input ?? null,
        output: output ?? null,
        nodeId: node.id,
        attemptId: attemptIdAtStart,
        source: outcome.modeUsed || "runner",
        path: usagePath,
      });
    }
  }
  // 有收据也关闭仍未结算的预期（例如部分收据缺身份/一笔预期多次调用只回来部分）。
  engine.closeBudgetExpectations(campaign, node, usagePath, attemptIdAtStart);
  engine.endBudgetAttempt(campaign, budgetToken, { drain: false });
}

/** 收尾：全部在飞结算后若预算已 latch 则停批，否则在安全点尝试收口。 */
export async function finishAttempt(engine, campaign) {
  try { engine.drainBudgetLatch(campaign); } catch (error) { engine.logger(`budget drain: ${String(error?.message || error).slice(0, 200)}`); }
  if (campaign.status === "running"
    && campaign.pendingSafetyPause?.state !== "pending"
    && !campaign.nodes.some((n) => n.status === "running" || n.status === "pending")) {
    await engine.finalize(campaign);
  }
}
