/**
 * m3-engine-decompose.test.js — runOneAttempt 拆分后的模块级行为单测。
 * 只 import 新建的 engine-attempt*.js 与纯辅助模块，不 import tools.js/runner.js。
 */
import assert from "node:assert/strict";
import test from "node:test";
import { BLOCK_CODES } from "../lib/contracts.js";
import {
  ATTEMPT_RECORD_LIMIT, envelopeRepresentationOnly, findAttemptRecord, lateOutcomeGuardReason,
  normalizeRunnerErrorOutcome,
} from "../lib/engine-attempt-helpers.js";
import {
  executeAttempt, finishAttempt, prepareAttemptContext, reserveAttemptSlot, settleAttemptUsage,
  startAttemptRecord,
} from "../lib/engine-attempt.js";
import { handleAttemptOutcome } from "../lib/engine-attempt-outcome.js";

const T = "2026-01-01T00:00:00.000Z";
const RUNNING_GATE = Object.freeze({
  running: true, settleable: true, status: "running",
  staleObject: false, aborted: false, frozen: false, cancelled: false, paused: false, epochChanged: false,
});

function attemptStarted(over = {}) {
  return {
    attemptIdAtStart: "a0001",
    attemptKeyAtStart: "key-1",
    startedAt: T,
    usagePath: "/tmp/usage.jsonl",
    budgetToken: "token-1",
    attemptRecord: {
      version: 1, attemptKey: "key-1", attemptId: "a0001", attempt: 1,
      sessionId: null, sessionSource: null, endedAt: null, status: "running", outcomeStatus: null,
      resultHash: null, failureCode: null,
    },
    ...over,
  };
}

function outcomeHandlingEngine(overrides = {}) {
  const calls = { persist: [], discarded: [], block: [], usage: [] };
  const engine = {
    calls,
    isoNow: () => T,
    driveGate: () => ({ ...RUNNING_GATE }),
    recordDiscardedOutcome(_campaign, _node, _outcome, _record, detail) { calls.discarded.push(detail); },
    persist(_campaign, kind, payload) { calls.persist.push({ kind, payload }); },
    attributeFixRoundUsage() {},
    isQueueTimeoutOutcome: () => false,
    isNonExecutedOutcome: () => false,
    async envelopeGate() { return { ok: true, envelope: {}, errors: [], digest: "dg" }; },
    addendumProven: () => false,
    nowMs: () => 0,
    resolveDeadline: () => null,
    blockCampaign(_campaign, blocked) { calls.block.push(blocked); },
    cacheResultBlob() {},
    checkVerifyEvidenceProvenance: () => ({ ok: true, problems: [] }),
    canaryActive: () => false,
    canaryLightAcceptance: () => ({ ok: true, reasons: [] }),
    applyCellAcceptance() {},
    applyVerification: async () => {},
    applyAudit() {},
    ownerUnavailableOutcome: () => false,
    canTransition: () => true,
    logger() {},
    ...overrides,
  };
  return engine;
}

test("helpers: lateOutcomeGuardReason 的栅栏映射保持稳定", () => {
  const node = { attemptId: "a1" };
  assert.equal(lateOutcomeGuardReason(null, node, "a1"), "not_settleable");
  assert.equal(lateOutcomeGuardReason({ staleObject: true }, node, "a1"), "stale");
  assert.equal(lateOutcomeGuardReason({ frozen: true }, node, "a1"), "frozen");
  assert.equal(lateOutcomeGuardReason({ cancelled: true }, node, "a1"), "cancelled");
  assert.equal(lateOutcomeGuardReason({ paused: true }, node, "a1"), "paused");
  assert.equal(lateOutcomeGuardReason({ epochChanged: true }, node, "a1"), "epoch_changed");
  assert.equal(lateOutcomeGuardReason({ settleable: false }, node, "a1"), "not_settleable");
  assert.equal(lateOutcomeGuardReason({ settleable: true }, { attemptId: "a2" }, "a1"), "stale");
  assert.equal(lateOutcomeGuardReason({ settleable: true, running: true }, node, "a1"), null);
});

test("helpers: envelopeRepresentationOnly 只放行表示类错误，证据类错误继续 fail-closed", () => {
  assert.equal(envelopeRepresentationOnly([]), false);
  assert.equal(envelopeRepresentationOnly(["summary 必须为非空字符串"]), true);
  assert.equal(envelopeRepresentationOnly(["strictEnvelope：结果缺少 envelope"]), true);
  assert.equal(envelopeRepresentationOnly(["strictEnvelope：结果缺少可解析的 ResultEnvelope"]), true);
  assert.equal(envelopeRepresentationOnly(["strictEnvelope：缺少 actualModel 回执"]), false);
  assert.equal(envelopeRepresentationOnly(["strictEnvelope：缺少 actualModel 回执"], { envelopeAbsent: true }), true);
  assert.equal(envelopeRepresentationOnly(["产物 只读闸门拒绝"]), false);
  assert.equal(envelopeRepresentationOnly(["envelope.textBlob.hash 与 result hash 不一致"]), true);
  assert.equal(envelopeRepresentationOnly(["ResultEnvelope 必须是普通对象"]), true);
});

test("helpers: normalizeRunnerErrorOutcome 保留 runner 抛错的 code/reason/收据/团队证据", () => {
  const receipt = { receiptId: "r-1" };
  const usageReceipt = { receiptId: "u-1" };
  const error = Object.assign(new Error("boom"), {
    code: "dispatch_failed",
    reason: "owner_unavailable",
    fixHints: ["换 owner"],
    retryable: true,
    fatal: false,
    noAutoRetry: true,
    sessionId: "s-err",
    tokens: { input: 3, output: 4 },
    team: { leadSessionId: "s-team", members: [] },
    failureCode: "team_governance_failed",
    receipts: [receipt],
    usageReceipts: [usageReceipt],
    teamViolationCodes: ["over_capacity"],
  });
  const outcome = normalizeRunnerErrorOutcome(error);
  assert.equal(outcome.status, "failed");
  assert.equal(outcome.sessionId, "s-err");
  assert.deepEqual(outcome.tokens, { input: 3, output: 4 });
  assert.equal(outcome.failureCode, "team_governance_failed");
  assert.equal(outcome.error, "dispatch_failed boom");
  assert.equal(outcome.code, "dispatch_failed");
  assert.equal(outcome.reason, "owner_unavailable");
  assert.deepEqual(outcome.fixHints, ["换 owner"]);
  assert.equal(outcome.retryable, true);
  assert.equal(outcome.fatal, false);
  assert.equal(outcome.noAutoRetry, true);
  assert.deepEqual(outcome.receipts, [receipt]);
  assert.deepEqual(outcome.usageReceipts, [usageReceipt]);
  assert.deepEqual(outcome.team, { leadSessionId: "s-team", members: [] });
  assert.deepEqual(outcome.teamViolationCodes, ["over_capacity"]);

  const surface = normalizeRunnerErrorOutcome(Object.assign(new Error("x"), {
    code: "node_surface_unavailable", details: { reason: "no_tools" },
  }));
  assert.equal(surface.nodeSurfaceFailure, "node_surface_unavailable");
  assert.deepEqual(surface.nodeSurfaceFailureDetail, { reason: "no_tools" });
});

test("helpers: findAttemptRecord 按 attemptKey 命中且保留上限常量", () => {
  assert.equal(ATTEMPT_RECORD_LIMIT, 32);
  const node = { attemptRecords: [{ attemptKey: "a" }, { attemptKey: "b" }] };
  assert.deepEqual(findAttemptRecord(node, "b"), { attemptKey: "b" });
  assert.equal(findAttemptRecord(node, "c"), null);
  assert.equal(findAttemptRecord(node, ""), null);
  assert.equal(findAttemptRecord(null, "a"), null);
});

test("prepareAttemptContext: 构建 prompt/deps/预算并注入 attemptId", () => {
  const seen = {};
  const engine = {
    isoNow: () => T,
    manualText: (_campaign, node) => `manual:${node.id}`,
    promptFor(campaign, nodeArg, deps, manualText) {
      seen.promptArgs = { campaign, nodeArg, deps, manualText };
      return "PROMPT-TEXT";
    },
    nodeBudget: () => ({ exhausted: false, timeoutMs: 5000, deadlineAt: 999, idleTimeoutMs: 1200, remainingMs: 4000 }),
    blockCampaign() { throw new Error("不应停批"); },
  };
  const dep = { id: "d1", title: "依赖", result: { status: "completed" }, sessionId: "s-d1" };
  const node = {
    id: "n1", deps: ["d1"], attempts: 1, executionRevision: null, manualText: "frozen-manual",
    status: "pending",
  };
  const campaign = { id: "c1", nodes: [node, dep], executionRevision: "r-2", pauseEpoch: 3 };
  const ctx = prepareAttemptContext(engine, campaign, node);
  assert.equal(ctx.previousAttemptId, undefined);
  assert.equal(ctx.nextAttempt, 2);
  assert.equal(ctx.pauseEpochAtStart, 3);
  assert.equal(ctx.plannedAttemptId, "a0002");
  assert.equal(ctx.prompt, "PROMPT-TEXT");
  assert.equal(node.prompt, "PROMPT-TEXT");
  assert.equal(node.executionRevision, "r-2");
  assert.equal(node.timeoutMs, 5000);
  assert.equal(node.deadlineAt, 999);
  assert.equal(seen.promptArgs.nodeArg.attemptId, "a0002");
  assert.equal(seen.promptArgs.manualText, "frozen-manual");
  assert.deepEqual(seen.promptArgs.deps, [{ id: "d1", title: "依赖", result: dep.result, sessionId: "s-d1" }]);
});

test("prepareAttemptContext: 硬截止预算耗尽时 fail-closed 停批并返回 null", () => {
  const blocked = [];
  const deadline = { exceededAt: null };
  const engine = {
    isoNow: () => T,
    manualText: () => "manual",
    promptFor: () => "p",
    nodeBudget: () => ({ exhausted: true, deadlineAt: Date.parse(T) }),
    resolveDeadline: () => deadline,
    blockCampaign: (_campaign, input) => blocked.push(input),
  };
  const node = { id: "n1", deps: [], attempts: 0, status: "pending" };
  const campaign = { id: "c1", nodes: [node], policy: {} };
  const ctx = prepareAttemptContext(engine, campaign, node);
  assert.equal(ctx, null);
  assert.equal(node.status, "failed");
  assert.match(node.error, /hardDeadline 已过/);
  assert.equal(campaign.runtime.deadline, deadline);
  assert.equal(deadline.exceededAt, T);
  assert.equal(blocked.length, 1);
  assert.equal(blocked[0].code, BLOCK_CODES.HARD_DEADLINE);
  assert.equal(blocked[0].payload.error, node.error);
});

function reserveEngine({ reserve, gates }) {
  const calls = { persist: [], released: [], drained: 0, reported: [], blocked: [] };
  const queue = [...gates];
  const engine = {
    calls,
    isoNow: () => T,
    reserveSlot: reserve,
    driveGate: () => queue.shift() || { ...RUNNING_GATE },
    persist: (_campaign, kind, payload) => calls.persist.push({ kind, payload }),
    releaseSlot: (_campaign, _node, reservation) => calls.released.push(reservation),
    drainBudgetLatch: () => { calls.drained += 1; },
    report: (_campaign, kind, text, opts) => calls.reported.push({ kind, text, opts }),
    blockCampaign: (_campaign, input) => calls.blocked.push(input),
  };
  return engine;
}

test("reserveAttemptSlot: 成功拿到槽位返回 reservation", async () => {
  const engine = reserveEngine({ reserve: async () => "slot-1", gates: [{ ...RUNNING_GATE }] });
  const node = { id: "n1", status: "pending", attemptId: "old" };
  const reservation = await reserveAttemptSlot(engine, { id: "c1" }, node, new AbortController().signal, {
    previousAttemptId: "old", pauseEpochAtStart: 0,
  });
  assert.equal(reservation, "slot-1");
  assert.equal(node.status, "queued");
  assert.equal(node.queueSince, T);
  assert.equal(engine.calls.released.length, 0);
});

test("reserveAttemptSlot: 预算 latch 撤销排队并退回 pending（不算尝试）", async () => {
  const engine = reserveEngine({
    reserve: async () => { throw Object.assign(new Error("latch"), { name: "BudgetLatch" }); },
    gates: [{ ...RUNNING_GATE, budgetTripped: true }],
  });
  const node = { id: "n1", status: "pending", attemptId: "old", sessionId: null, result: null };
  const reservation = await reserveAttemptSlot(engine, { id: "c1" }, node, new AbortController().signal, {
    previousAttemptId: "old", pauseEpochAtStart: 0,
  });
  assert.equal(reservation, null);
  assert.equal(node.status, "pending");
  assert.equal(node.error, null);
  assert.equal(node.queueSince, null);
  assert.equal(engine.calls.drained, 1);
  assert.equal(engine.calls.persist.length, 1);
  assert.equal(engine.calls.persist[0].kind, "node.requeued");
  assert.equal(engine.calls.persist[0].payload.reason, "budget_exceeded");
});

test("reserveAttemptSlot: 排队期 AbortError 在 paused 时退回 pending 并记 node.paused", async () => {
  const engine = reserveEngine({
    reserve: async () => { throw Object.assign(new Error("aborted"), { name: "AbortError" }); },
    gates: [{ ...RUNNING_GATE, paused: true }],
  });
  const node = { id: "n1", status: "pending", attemptId: "old" };
  const reservation = await reserveAttemptSlot(engine, { id: "c1" }, node, new AbortController().signal, {
    previousAttemptId: "old", pauseEpochAtStart: 0,
  });
  assert.equal(reservation, null);
  assert.equal(node.status, "pending");
  assert.equal(engine.calls.persist.length, 1);
  assert.equal(engine.calls.persist[0].kind, "node.paused");
});

test("reserveAttemptSlot: QueueTimeout / 容量非法分别走 failed 与停批", async () => {
  const timeoutEngine = reserveEngine({
    reserve: async () => { throw Object.assign(new Error("queue timeout"), { name: "QueueTimeout" }); },
    gates: [{ ...RUNNING_GATE }],
  });
  const timeoutNode = { id: "n1", status: "pending", attemptId: "old" };
  await reserveAttemptSlot(timeoutEngine, { id: "c1" }, timeoutNode, new AbortController().signal, {
    previousAttemptId: "old", pauseEpochAtStart: 0,
  });
  assert.equal(timeoutNode.status, "failed");
  assert.equal(timeoutNode.error, "queue timeout");
  assert.equal(timeoutNode.queueSince, null);
  assert.equal(timeoutEngine.calls.persist[0].kind, "node.failed");
  assert.equal(timeoutEngine.calls.persist[0].payload.queueTimeout, true);
  assert.equal(timeoutEngine.calls.reported.length, 1);

  const invalidEngine = reserveEngine({
    reserve: async () => { throw new Error("bad capacity"); },
    gates: [{ ...RUNNING_GATE }],
  });
  const invalidNode = { id: "n2", status: "pending", attemptId: "old" };
  await reserveAttemptSlot(invalidEngine, { id: "c1" }, invalidNode, new AbortController().signal, {
    previousAttemptId: "old", pauseEpochAtStart: 0,
  });
  assert.equal(invalidNode.status, "failed");
  assert.match(invalidNode.error, /容量配置非法：bad capacity/);
  assert.equal(invalidEngine.calls.blocked.length, 1);
  assert.equal(invalidEngine.calls.blocked[0].code, BLOCK_CODES.CAPACITY_INVALID);
});

test("reserveAttemptSlot: 拿到槽位后已被 pause 作废时归还槽位并记 node.paused", async () => {
  const engine = reserveEngine({
    reserve: async () => "slot-2",
    gates: [{ ...RUNNING_GATE, running: false, paused: true }],
  });
  const node = { id: "n1", status: "pending", attemptId: "old" };
  const reservation = await reserveAttemptSlot(engine, { id: "c1" }, node, new AbortController().signal, {
    previousAttemptId: "old", pauseEpochAtStart: 0,
  });
  assert.equal(reservation, null);
  assert.deepEqual(engine.calls.released, ["slot-2"]);
  assert.equal(node.status, "pending");
  assert.equal(engine.calls.persist.length, 1);
  assert.equal(engine.calls.persist[0].kind, "node.paused");
});

test("startAttemptRecord: 写 attempt 台账、node 字段与 node.started，并截断历史记录", (t) => {
  const old = Array.from({ length: ATTEMPT_RECORD_LIMIT }, (_, i) => ({ attemptKey: `old-${i}` }));
  const persisted = [];
  const tokens = [];
  const engine = {
    isoNow: () => T,
    noteFixRoundAttemptStarted() { tokens.push("note"); },
    budgetPathForNode: () => "/tmp/usage.jsonl",
    beginBudgetAttempt: () => "budget-token",
    persist(_campaign, kind, payload) { persisted.push({ kind, payload }); },
  };
  const node = {
    id: "n1", kind: "unit", status: "queued", attempts: 1, attemptId: "a0001", attemptKey: "old-key",
    executionRevision: "r1", attemptRecords: old, sessionId: "s-old", sessionConflict: { x: 1 },
    failureCode: "old", nativeSessionTitle: { t: 1 }, envelopeAccepted: true, envelopeRepair: { attempts: 1 },
  };
  const campaign = { id: "c1" };
  const ctx = {
    plannedAttemptId: "a0002", nextAttempt: 2, pauseEpochAtStart: 0,
    budget: { deadlineAt: 777 },
  };
  const started = startAttemptRecord(engine, campaign, node, ctx);
  assert.equal(started.attemptIdAtStart, "a0002");
  assert.equal(started.attemptKeyAtStart, node.attemptKey);
  assert.equal(started.attemptRecord.attempt, 2);
  assert.equal(started.attemptRecord.executionRevision, "r1");
  assert.equal(started.attemptRecord.pauseEpoch, 0);
  assert.equal(started.usagePath, "/tmp/usage.jsonl");
  assert.equal(started.budgetToken, "budget-token");
  assert.equal(node.attempts, 2);
  assert.equal(node.attemptId, "a0002");
  assert.equal(node.status, "running");
  assert.equal(node.startedAt, T);
  assert.equal(node.queueSince, null);
  assert.equal(node.sessionId, null);
  assert.equal(node.sessionConflict, null);
  assert.equal(node.failureCode, null);
  assert.equal(node.nativeSessionTitle, null);
  assert.equal(node.envelopeAccepted, null);
  assert.equal(node.envelopeRepair, null);
  assert.equal(node.attemptRecords.length, ATTEMPT_RECORD_LIMIT);
  assert.equal(node.attemptRecords[0].attemptKey, "old-1");
  assert.equal(node.attemptRecords.at(-1).attemptKey, started.attemptKeyAtStart);
  assert.deepEqual(tokens, ["note"]);
  assert.equal(persisted.length, 1);
  assert.equal(persisted[0].kind, "node.started");
  assert.equal(persisted[0].payload.attemptId, "a0002");
  assert.equal(persisted[0].payload.deadlineAt, 777);
});

test("executeAttempt: runner 抛错归一成 outcome，且异常仍经过 onSession 绑定的同一 attempt", async () => {
  const engine = {
    defaultCampaignNodeSessionMode: () => "session",
    runtimeConfig: {},
    runner: {
      async execute() { throw Object.assign(new Error("runner blew up"), { code: "runner_boom" }); },
    },
  };
  const node = { id: "n1", sessionMode: null };
  const outcome = await executeAttempt(engine, { id: "c1", policy: {} }, node,
    { prompt: "P", budget: { idleTimeoutMs: 10, remainingMs: 90 } }, attemptStarted(), new AbortController().signal);
  assert.equal(node.sessionMode, "session");
  assert.equal(outcome.status, "failed");
  assert.equal(outcome.error, "runner_boom runner blew up");
  assert.equal(outcome.code, "runner_boom");
});

test("settleAttemptUsage: 逐次收据去重入账，无收据时回落 legacy tokens", () => {
  const usageCalls = [];
  const closed = [];
  const ended = [];
  const engine = {
    recordUsage(_campaign, stage, entry) { usageCalls.push({ stage, entry }); },
    closeBudgetExpectations(_campaign, _node, path, attemptId) { closed.push({ path, attemptId }); },
    endBudgetAttempt(_campaign, token, opts) { ended.push({ token, opts }); },
  };
  const node = { id: "n1", kind: "verify" };
  const campaign = { id: "c1" };
  const started = attemptStarted();
  settleAttemptUsage(engine, campaign, node, {
    modeUsed: "session",
    tokens: { input: 99, output: 99 },
    receipts: [{ receiptId: "r1", input: 1 }, { receiptId: "r1", input: 2 }, { receiptId: "r2", input: 3 }],
    usageReceipts: [{ receiptId: "u1", input: 4 }],
  }, started);
  assert.equal(usageCalls.length, 3);
  assert.deepEqual(usageCalls.map((c) => c.entry.receiptId), ["r1", "r2", "u1"]);
  assert.ok(usageCalls.every((c) => c.stage === "verify" && c.entry.attemptId === "a0001"));
  assert.ok(usageCalls.every((c) => c.entry.path === "/tmp/usage.jsonl" && c.entry.source === "session"));
  assert.deepEqual(closed, [{ path: "/tmp/usage.jsonl", attemptId: "a0001" }]);
  assert.deepEqual(ended, [{ token: "token-1", opts: { drain: false } }]);

  const legacyCalls = [];
  const legacyEngine = {
    recordUsage(_campaign, stage, entry) { legacyCalls.push({ stage, entry }); },
    closeBudgetExpectations() {},
    endBudgetAttempt() {},
  };
  settleAttemptUsage(legacyEngine, campaign, { id: "n2", kind: "report" }, {
    tokens: { input: 5, output: 6 },
  }, attemptStarted({ attemptIdAtStart: "a0003" }));
  assert.equal(legacyCalls.length, 1);
  assert.equal(legacyCalls[0].stage, "report");
  assert.equal(legacyCalls[0].entry.input, 5);
  assert.equal(legacyCalls[0].entry.output, 6);
  assert.equal(legacyCalls[0].entry.attemptId, "a0003");
  assert.equal("receipt" in legacyCalls[0].entry, false);

  const noUsage = [];
  settleAttemptUsage({
    recordUsage(...args) { noUsage.push(args); },
    closeBudgetExpectations() {},
    endBudgetAttempt() {},
  }, campaign, { id: "n3", kind: "unit" }, { tokens: {} }, attemptStarted());
  assert.equal(noUsage.length, 0);
});

test("finishAttempt: 预算 drain 异常只记日志，安全点仍尝试收口", async () => {
  const logs = [];
  const finalized = [];
  const engine = {
    drainBudgetLatch() { throw new Error("drain failed"); },
    logger(message) { logs.push(message); },
    async finalize(campaign) { finalized.push(campaign.id); },
  };
  await finishAttempt(engine, { id: "c1", status: "running", nodes: [{ status: "completed" }] });
  assert.equal(finalized.length, 1);
  assert.equal(logs.length, 1);
  assert.match(logs[0], /budget drain: drain failed/);
});

test("finishAttempt: 仍有 running/pending 节点或安全点待暂停时不提前 finalize", async () => {
  const finalized = [];
  const engine = {
    drainBudgetLatch() {},
    logger() {},
    async finalize(campaign) { finalized.push(campaign.id); },
  };
  await finishAttempt(engine, { id: "c1", status: "running", nodes: [{ status: "pending" }] });
  await finishAttempt(engine, {
    id: "c2", status: "running", pendingSafetyPause: { state: "pending" }, nodes: [{ status: "completed" }],
  });
  assert.deepEqual(finalized, []);
});

test("handleAttemptOutcome: 成功 outcome 写 node.completed 并标记 unit submitted", async () => {
  const engine = outcomeHandlingEngine();
  const unit = { id: "n1", status: "running" };
  const node = {
    id: "n1", kind: "unit", status: "running", attempts: 1, attemptId: "a0001", attemptKey: "key-1",
    tokens: {}, deps: [], canary: null,
  };
  const campaign = { id: "c1", status: "running", nodes: [node], units: [unit], policy: {} };
  const started = attemptStarted();
  await handleAttemptOutcome(engine, campaign, node, {
    status: "completed", text: "done", structured: { summary: "ok" }, tokens: { input: 1, output: 2 },
    sessionId: "s-1",
  }, { pauseEpochAtStart: 0, budget: { deadlineAt: null } }, started, new AbortController().signal);
  assert.equal(node.status, "completed");
  assert.equal(node.sessionId, "s-1");
  assert.equal(unit.status, "submitted");
  assert.equal(unit.producerEnded, true);
  assert.equal(unit.evidenceComplete, true);
  assert.equal(node.result.summary, "ok");
  assert.equal(started.attemptRecord.status, "completed");
  assert.ok(started.attemptRecord.resultHash);
  assert.deepEqual(engine.calls.persist.map((p) => p.kind), ["node.completed"]);
  assert.equal(engine.calls.discarded.length, 0);
  assert.equal(engine.calls.block.length, 0);
});

test("handleAttemptOutcome: 可重试失败退回 pending 并写 node.retry", async () => {
  const engine = outcomeHandlingEngine();
  const unit = { id: "n1", status: "running" };
  const node = {
    id: "n1", kind: "unit", status: "running", attempts: 1, attemptId: "a0001", attemptKey: "key-1",
    tokens: {}, deps: [],
  };
  const campaign = { id: "c1", status: "running", nodes: [node], units: [unit], policy: { retryLimit: 2 } };
  const started = attemptStarted();
  await handleAttemptOutcome(engine, campaign, node, {
    status: "failed", error: "boom", text: "", structured: null, tokens: {},
  }, { pauseEpochAtStart: 0, budget: { deadlineAt: null } }, started, new AbortController().signal);
  assert.equal(node.status, "pending");
  assert.equal(node.retryPending, true);
  assert.equal(engine.calls.persist.length, 1);
  assert.equal(engine.calls.persist[0].kind, "node.retry");
  assert.equal(engine.calls.persist[0].payload.error, "boom");
  assert.equal(engine.calls.block.length, 0);
});

test("handleAttemptOutcome: 超过重试上限写 blocked NODE_FAILED 并标记 unit failed", async () => {
  const engine = outcomeHandlingEngine();
  const unit = { id: "n1", status: "running" };
  const node = {
    id: "n1", kind: "unit", status: "running", attempts: 3, attemptId: "a0001", attemptKey: "key-1",
    tokens: {}, deps: [],
  };
  const campaign = { id: "c1", status: "running", nodes: [node], units: [unit], policy: { retryLimit: 1 } };
  const started = attemptStarted();
  await handleAttemptOutcome(engine, campaign, node, {
    status: "failed", error: "boom", text: "", structured: null, tokens: {},
  }, { pauseEpochAtStart: 0, budget: { deadlineAt: null } }, started, new AbortController().signal);
  assert.equal(node.status, "failed");
  assert.equal(unit.status, "failed");
  assert.equal(engine.calls.block.length, 1);
  assert.equal(engine.calls.block[0].code, BLOCK_CODES.NODE_FAILED);
  assert.equal(engine.calls.block[0].kind, "node.failed");
});
