/**
 * w87-token-budget-soft.test.js — W87 token 预算软超限 + 本项目负责人自管/恢复。
 * 覆盖：a) token 越线继续派发并完成，不 blocked/P0/不等人类；
 * b) 项目负责人 engine.adjustBudget set/lower/clear/cancel 自决，reason/账本/revision，越权/普通节点 403，禁改墙钟；
 * c) 历史 blocked(budget_exceeded) 重启不自动复活；项目负责人 resume 只解除预算阻断并重新调度 pending，
 *    不重试 failed 节点；墙钟硬阻断拒绝 agent resume；
 * d) maxWallMs 仍硬：越线 blocked(awaiting_human)/P0，须人类在面板/服务调整墙钟；
 * e) 软通知只入本项目负责人 inbox：80% warning 与 soft_exceeded 每冻结上限基线各一次，调额/取消重置；
 * f) 展示口径：实时 spent/tokenBudget 含 cacheRead；softExceeded.spentAtTrip 是触限时点快照；无 trigger；
 * g) 人类面板/引擎路径仍可调墙钟和取消 token 软预算。
 */
import assert from "node:assert/strict";
import test from "node:test";
import { ClusterEngine } from "../lib/engine.js";
import { renderCampaign } from "../lib/tools.js";
import { LedgerStore } from "../lib/ledger.js";
import { TurnTracker } from "../lib/runner.js";
import {
  freezeBudget, createReceiptProjection, budgetSummary, enterActivePhase, leaveActivePhase,
} from "../lib/budget.js";
import {
  MODEL_CATALOG, baseRequest, fakeCtx, makeEngine, makeRunner, settle, waitFor, withTempDir,
} from "./fake-runner.mjs";

const LEAD = "sess-w87-projectOwner";
const T0 = Date.parse("2026-12-20T12:00:00.000Z");
const iso = (ms) => new Date(ms).toISOString();
const B = (o) => ({ uncachedInput: 0, cacheRead: 0, cacheWrite: 0, output: 0, ...o });
const HOST_USAGE = Object.freeze({ inputTokens: 80, outputTokens: 5, cacheReadTokens: 40, totalTokens: 125 });
const HUMAN = Object.freeze({ kind: "human", trust: "verified", principalId: "owner:local" });

async function makeHarness(prefix = "ac-w87-soft-", runner = makeRunner()) {
  const { dir, cleanup } = withTempDir(prefix);
  let nowMs = T0;
  const { engine, store } = makeEngine(dir, runner, {
    modelCatalog: MODEL_CATALOG,
    now: () => new Date(nowMs),
    deferSupervisorStart: true,
    supervisorIntervalMs: 86_400_000,
  });
  await engine.init();
  return {
    dir, cleanup, store, engine, runner,
    now: () => nowMs,
    setNow: (ms) => { nowMs = ms; },
  };
}

const actorFor = (sessionId) => ({ kind: "agent", principalId: `agent:${sessionId}`, trust: "host" });

function makeReceiptRunner(onUnit) {
  const tracker = new TurnTracker();
  let seq = 0;
  return makeRunner({
    teamOutcome: ({ node, outcome }) => {
      if (node.kind !== "unit") return {};
      seq += 1;
      const sessionId = outcome.sessionId;
      if (typeof onUnit === "function") onUnit(node, sessionId);
      tracker.observe({ id: sessionId }, {
        type: "assistant/message", seq,
        data: { callId: `call-${node.id}-${seq}`, usage: HOST_USAGE },
      });
      return { receipts: tracker.getReceipts(sessionId) };
    },
  });
}

/** 运行中 fixture：真实账本 + 可注入时钟；返回内存 campaign 供记录用量。 */
function seedRunning(engine, store, id, over = {}) {
  const budget = {
    ...freezeBudget([{}], { maxTotalTokens: 1000, maxWallMs: 86_400_000 }).budget,
    source: "explicit",
    frozenAt: iso(T0),
  };
  const p = {
    id,
    objective: "W87 预算软上限夹具",
    status: "running",
    createdAt: iso(T0),
    updatedAt: iso(T0),
    nodes: [],
    units: [],
    reports: [],
    approvals: [],
    events: [],
    policy: { retryLimit: 0, maxParallel: 4 },
    plan: { revision: 1, source: "explicit", verify: false },
    taskSpec: { writeMode: "readOnly" },
    supervisor: { sessionId: LEAD, name: "项目负责人" },
    workspace: { id: "ws-w87", path: "/tmp/ac-w87" },
    receipts: createReceiptProjection(),
    budget,
    ...over,
  };
  // 先定相位起点再首次落盘：persist 对 active 单会按当前 now 自行起算 activeSince。
  enterActivePhase(p.budget, T0, T0);
  engine.clockStarted = true;
  engine.persist(p, "campaign.created", {});
  engine.persist(p, "campaign.running", {});
  return p;
}

function recordTokens(engine, p, receiptId, buckets) {
  // 真实执行路径先登记一次调用预期（否则 coverage=lower_bound_only/lower_bound，warnings/soft 不启用）；
  // 每张收据用独立 attemptId/预期，避免多张收据共用一个 key。
  const nodeId = `u-${receiptId}`;
  const attemptId = `a-${receiptId}`;
  const token = engine.beginBudgetAttempt(p, { id: nodeId, kind: "unit", attemptId }, "unit");
  engine.recordUsage(p, "unit", {
    receipt: { receiptId, path: "unit", nodeId, attemptId, buckets: B(buckets) },
  });
  engine.endBudgetAttempt(p, token, { drain: false });
}

// ---------------- a) token 软超限继续派发/完成 ----------------
test("W87-a token 超软上限：两个单元都派发并 completed，不 blocked/P0/不等人类", async () => {
  const seen = [];
  const runner = makeReceiptRunner((node) => seen.push(node.id));
  const h = await makeHarness("ac-w87-a-", runner);
  try {
    const { engine } = h;
    const req = baseRequest({
      owner: { sessionId: LEAD, name: "项目负责人" },
      singleInterface: { sessionId: LEAD },
      supervisor: { sessionId: LEAD, name: "项目负责人" },
      policy: { retryLimit: 0 },
      plan: {
        units: [{ title: "单元一", prompt: "a" }, { title: "单元二", prompt: "b" }],
        verify: true,
        budget: { maxTotalTokens: 1, maxWallMs: 86_400_000 },
      },
    });
    const started = await engine.startCampaign(req);
    assert.equal(started.ok, true, JSON.stringify(started.errors || started.error));
    const id = started.campaign.id;
    const settled = await settle(engine, id, { timeoutMs: 5000 });
    const full = engine.get(id) || settled;
    assert.equal(full.status, "completed", JSON.stringify(full.blocked));
    assert.deepEqual(seen.sort(), ["u1", "u2"], "越过 token 软上限后仍继续派发后续单元");
    assert.ok(full.nodes.filter((n) => n.kind === "unit").every((n) => n.status === "completed"));
    assert.equal(full.blocked || null, null, "token 软超限不得写 blocked");
    assert.equal((full.reports || []).filter((r) => r.kind === "p0").length, 0, "不得产生 P0");
    assert.equal((full.reports || []).filter((r) => r.kind === "p0" && /budget_exceeded|停批/.test(r.text || "")).length, 0);
    const summary = budgetSummary(full, T0);
    assert.equal(summary.status, "soft_exceeded");
    assert.equal(summary.tokenBudget.enabled, true);
    assert.ok(summary.spent.tokens >= 1);
    assert.equal(engine.duty?.list ? engine.duty.list({ campaignId: id, kind: "p0.unacked" }).length : 0, 0);
    const softReports = (full.reports || []).filter((r) => r.kind === "digest" && r.budgetSoftExceeded);
    assert.equal(softReports.length, 1, "只提醒本项目负责人一次（inbox 不阻断）");
    assert.equal(softReports[0].deliveryState, "inbox");
  } finally {
    h.cleanup();
  }
});

// 备注：上面的 mkdtemp 路径不使用 withTempDir，避免额外依赖；下面用例统一用 makeHarness。

// ---------------- b) 项目负责人 adjustBudget + 鉴权/账本 ----------------
test("W87-b 本项目负责人 adjustBudget：无关 agent/普通节点 403，禁改 maxWallMs；set/lower/clear/cancel 自决写账本", async () => {
  const h = await makeHarness("ac-w87-b-");
  try {
    const id = "c-w87-projectOwner";
    const p = seedRunning(h.engine, h.store, id);
    recordTokens(h.engine, p, "r-b1", { uncachedInput: 900, cacheRead: 200, output: 100 }); // 1200 > 1000
    h.store.saveCampaign(p);

    // 无关 agent 与普通执行节点拒绝
    const other = h.engine.adjustBudget(id, { maxTotalTokens: 5000, reason: "越权" }, { actor: actorFor("sess-other") });
    assert.equal(other.ok, false);
    assert.equal(other.code, "projectOwner_only");
    assert.equal(other.status, 403);
    const node = h.engine.adjustBudget(id, { maxTotalTokens: 5000, reason: "节点越权" }, { actor: actorFor("sess-u1") });
    assert.equal(node.ok, false);
    assert.equal(node.code, "projectOwner_only");

    const projectOwner = actorFor(LEAD);
    // 缺 reason 422；项目负责人不能改墙钟
    const noReason = h.engine.adjustBudget(id, { maxTotalTokens: 5000 }, { actor: projectOwner });
    assert.equal(noReason.ok, false);
    assert.equal(noReason.code, "budget_invalid");
    assert.equal(noReason.status, 422);
    const badWall = h.engine.adjustBudget(id, { maxTotalTokens: 5000, maxWallMs: 10_000, reason: "试图改墙钟" }, { actor: projectOwner });
    assert.equal(badWall.ok, false);
    assert.equal(badWall.code, "budget_wall_requires_human");
    assert.equal(badWall.status, 403);

    // 设置/提高：项目负责人自决，无需人类签字；版本/账本/原因/actor 落盘
    const raised = h.engine.adjustBudget(id, { maxTotalTokens: 5000, reason: "项目负责人提高 token 软预算继续验证" }, { actor: projectOwner });
    assert.equal(raised.ok, true, JSON.stringify(raised));
    assert.equal(raised.kind, "campaign.budget.extended");
    assert.equal(raised.actorKind, "agent");
    assert.equal(raised.principalId, `agent:${LEAD}`);
    assert.equal(raised.budget.limits.maxTotalTokens, 5000);
    assert.equal(raised.budget.limits.maxWallMs, 86_400_000, "项目负责人不能改墙钟");
    assert.equal(raised.budget.softExceeded, null);
    assert.equal(raised.budget.status, "ok");

    let stored = h.store.getCampaign(id);
    assert.equal(stored.budget.maxTotalTokens, 5000);
    assert.equal(stored.budget.adjustRevision, 1);
    assert.equal(stored.budget.softExceededAt, null);
    let entries = h.store.listEntries(id).filter((e) => e.kind === "campaign.budget.extended");
    assert.equal(entries.length, 1);
    assert.equal(entries[0].payload.actorKind, "agent");
    assert.equal(entries[0].payload.principalId, `agent:${LEAD}`);
    assert.equal(entries[0].payload.reason, "项目负责人提高 token 软预算继续验证");
    assert.equal(entries[0].payload.revision, 1);
    assert.equal(entries[0].payload.before.maxTotalTokens, 1000);
    assert.equal(entries[0].payload.after.maxTotalTokens, 5000);

    // 降低到仍高于已耗：token 软预算允许，无需 confirmLower；写 lowered 与 revision 2
    const lowered = h.engine.adjustBudget(id, { maxTotalTokens: 1500, reason: "项目负责人降低 token 软预算" }, { actor: projectOwner });
    assert.equal(lowered.ok, true, JSON.stringify(lowered));
    assert.equal(lowered.kind, "campaign.budget.lowered");
    assert.equal(lowered.revision, 2);
    assert.equal(lowered.budget.limits.maxTotalTokens, 1500);
    entries = h.store.listEntries(id).filter((e) => e.kind === "campaign.budget.lowered");
    assert.equal(entries.length, 1);
    assert.equal(entries[0].payload.before.maxTotalTokens, 5000);
    assert.equal(entries[0].payload.after.maxTotalTokens, 1500);

    // clear：取消 token 软预算（保留墙钟）；revision 3，账本 cleared
    const cleared = h.engine.adjustBudget(id, { maxTotalTokens: null, reason: "项目负责人取消 token 软预算" }, { actor: projectOwner });
    assert.equal(cleared.ok, true, JSON.stringify(cleared));
    assert.equal(cleared.kind, "campaign.budget.cleared");
    assert.equal(cleared.revision, 3);
    assert.equal(cleared.budget.limits.maxTotalTokens, null);
    assert.equal(cleared.budget.limits.maxWallMs, 86_400_000);
    stored = h.store.getCampaign(id);
    assert.equal(stored.budget.maxTotalTokens, null);
    assert.equal(stored.budget.maxWallMs, 86_400_000);
    entries = h.store.listEntries(id).filter((e) => e.kind === "campaign.budget.cleared");
    assert.equal(entries.length, 1);
    assert.equal(entries[0].payload.reason, "项目负责人取消 token 软预算");
    assert.equal(entries[0].payload.actorKind, "agent");
    assert.equal(entries[0].payload.revision, 3);

    // set 重新启用并越线仍软；cancel 由项目负责人停止（不重试/不续跑），写 cancelled 影响
    const reSet = h.engine.adjustBudget(id, { maxTotalTokens: 1000, reason: "重新设小上限观察软超限" }, { actor: projectOwner });
    assert.equal(reSet.ok, true, JSON.stringify(reSet));
    assert.equal(reSet.budget.status, "soft_exceeded");
    const cancelled = await h.engine.cancel(id, { actor: projectOwner, reason: "项目负责人自决停止本次验证" });
    assert.equal(cancelled.ok, true, JSON.stringify(cancelled));
    assert.ok(cancelled.cancelImpact, "cancel 回执保留取消影响");
    stored = h.store.getCampaign(id);
    assert.equal(stored.status, "cancelled");
    assert.equal(h.store.listEntries(id).filter((e) => e.kind === "campaign.cancelled").length, 1);
  } finally { h.cleanup(); }
});

// ---------------- c) 历史 blocked(budget_exceeded) 不自动复活；项目负责人 resume ----------------
test("W87-c 历史 token-only blocked 重启保持 blocked；项目负责人 resume 只解锁并调度 pending，不重试 failed；墙钟硬阻断拒 resume", async () => {
  const h = await makeHarness("ac-w87-c-");
  try {
    const id = "c-w87-legacy";
    const p = seedRunning(h.engine, h.store, id, {
      nodes: [
        {
          id: "u1", kind: "unit", phaseId: "p1", title: "旧失败单元", taskText: "a", prompt: "", deps: [],
          status: "failed", sessionId: "sess-old-failed", sessionMode: "session", model: null,
          tokens: { input: 0, output: 0 }, attempts: 1, attemptId: "a0001", result: null, evidence: [],
          writeMode: "readOnly", error: "旧失败，不自动重试", endedAt: iso(T0),
        },
        {
          id: "u2", kind: "unit", phaseId: "p1", title: "待调度单元", taskText: "b", prompt: "", deps: [],
          status: "pending", sessionId: null, sessionMode: "session", model: null,
          tokens: { input: 0, output: 0 }, attempts: 0, attemptId: null, result: null, evidence: [],
          writeMode: "readOnly",
        },
      ],
      units: [
        { id: "u1", title: "旧失败单元", nodeId: "u1", status: "failed", producerEnded: true, verified: false, validated: false, evidenceComplete: false, deferred: false },
        { id: "u2", title: "待调度单元", nodeId: "u2", status: "pending", producerEnded: false, verified: false, validated: false, evidenceComplete: false, deferred: false },
      ],
      approvals: [{ id: "ap-keep", state: "awaiting", gate: "r2" }],
    });
    recordTokens(h.engine, p, "r-legacy", { uncachedInput: 1200 }); // 超过 1000
    // 重写为 W70-3 历史 token-only latch + blocked(budget_exceeded) 快照
    p.status = "blocked";
    p.blocked = { code: "budget_exceeded", category: "awaiting_human", nextAction: "human", reason: "历史 token 硬上限", at: iso(T0 + 500) };
    p.blockedReason = "历史 token 硬上限";
    p.budget.trippedAt = iso(T0 + 500);
    p.budget.trippedReason = "usage";
    p.budget.trigger = {
      dims: ["tokens"],
      tokens: { spentAtTrip: 1200, limit: 1000, overLimit: true },
      spentAtTrip: { tokens: 1200, unknownReceipts: 0, activeWallMs: 0 },
    };
    p.budget.inFlightAtTrip = 0;
    p.budget.overrunAtTrip = { tokens: 200, wallMs: 0 };
    p.budget.softExceededAt = null;
    p.budget.softReason = null;
    p.budget.softTrigger = null;
    p.budget.softOverrunTokens = null;
    p.budget.softRevision = null;
    leaveActivePhase(p.budget, T0 + 500);
    h.store.saveCampaign(p, "campaign.blocked", { code: "budget_exceeded", reason: "历史 token 硬上限" });

    // 重启：旧 token-only latch 只迁为软信号，历史 blocked 绝不自动复活
    const runner = makeRunner({ hold: true });
    const engine2 = new ClusterEngine(fakeCtx(), {
      store: new LedgerStore(h.dir), runner,
      config: { modelCatalog: MODEL_CATALOG, now: () => new Date(T0 + 600), deferSupervisorStart: true, supervisorIntervalMs: 86_400_000 },
      logger: () => {},
    });
    await engine2.init();
    const afterRestart = engine2.get(id);
    assert.equal(afterRestart.status, "blocked", "历史 blocked 不得因迁移自动解除");
    assert.equal(afterRestart.blocked.code, "budget_exceeded");
    assert.equal(afterRestart.budget.trippedAt, null, "旧 token-only latch 迁移为软信号");
    assert.ok(afterRestart.budget.softExceededAt, "迁移保留软超限信号");
    assert.equal(runner.calls.length, 0, "重启不得派发任何节点");
    const legacySummary = budgetSummary(afterRestart, T0 + 600);
    assert.equal(legacySummary.status, "legacy_blocked");
    assert.equal(legacySummary.softExceeded.spentAtTrip.tokens, 1200);

    // 本项目负责人调用引擎恢复入口：只解除预算阻断，重新调度 pending；failed 节点 attempt 保持不动
    const projectOwner = actorFor(LEAD);
    const resumed = engine2.resumeBudgetBlocked(id, { reason: "项目负责人复核后恢复历史预算阻断单" }, { actor: projectOwner });
    assert.equal(resumed.ok, true, JSON.stringify(resumed));
    assert.equal(resumed.kind, "campaign.budget.resumed");
    assert.equal(resumed.unblocked, true);
    assert.equal(resumed.revision, 1);
    assert.equal(resumed.actorKind, "agent");
    await waitFor(() => runner.calls.some((c) => c.nodeId === "u2"), { label: "resume schedules pending u2" });
    assert.deepEqual(runner.calls.map((c) => c.nodeId), ["u2"], "只调度 pending；不重试 failed u1");
    const mid = engine2.get(id);
    assert.notEqual(mid.status, "blocked");
    assert.equal(mid.blocked || null, null);
    const u1 = mid.nodes.find((n) => n.id === "u1");
    assert.equal(u1.status, "failed");
    assert.equal(u1.attempts, 1);
    assert.equal(u1.attemptId, "a0001");
    assert.equal(u1.sessionId, "sess-old-failed");
    assert.deepEqual(mid.approvals, [{ id: "ap-keep", state: "awaiting", gate: "r2" }], "其他审批原样保留");
    const resumedEntries = engine2.store.listEntries(id).filter((e) => e.kind === "campaign.budget.resumed");
    assert.equal(resumedEntries.length, 1);
    assert.equal(resumedEntries[0].payload.actorKind, "agent");
    assert.equal(resumedEntries[0].payload.reason, "项目负责人复核后恢复历史预算阻断单");
    assert.equal(resumedEntries[0].payload.priorBlock.code, "budget_exceeded");
    assert.equal(engine2.store.listEntries(id).filter((e) => e.kind === "node.started" && e.payload?.nodeId === "u1").length, 0);
    runner.release();
    await settle(engine2, id, { timeoutMs: 5000 });
    assert.equal(runner.calls.filter((c) => c.nodeId === "u1").length, 0);

    // 墙钟硬阻断：agent resume 被拒 wall_budget_hard；墙钟越线时人类调整墙钟才可解
    const hardId = "c-w87-wall";
    const wall = seedRunning(engine2, engine2.store, hardId, { id: hardId, budget: { ...freezeBudget([{}], { maxTotalTokens: 1_000_000, maxWallMs: 500 }).budget, source: "explicit", frozenAt: iso(T0) } });
    engine2.clockStarted = true;
    recordTokens(engine2, wall, "r-wall", { uncachedInput: 10 });
    wall.budget.trippedAt = iso(T0 + 10);
    wall.budget.trippedReason = "wall";
    wall.budget.trigger = { dims: ["wall"], wall: { spentMs: 600, limitMs: 500, overLimit: true }, spentAtTrip: { tokens: 10, unknownReceipts: 0, activeWallMs: 600 } };
    wall.budget.inFlightAtTrip = 0;
    wall.budget.overrunAtTrip = { tokens: 0, wallMs: 100 };
    wall.status = "blocked";
    wall.blocked = { code: "budget_exceeded", category: "awaiting_human", nextAction: "human", reason: "墙钟硬上限", at: iso(T0 + 10) };
    engine2.store.saveCampaign(wall, "campaign.blocked", { code: "budget_exceeded", reason: "墙钟硬上限" });
    const hardResume = engine2.resumeBudgetBlocked(hardId, { reason: "试图恢复墙钟硬阻断" }, { actor: projectOwner });
    assert.equal(hardResume.ok, false);
    assert.equal(hardResume.code, "wall_budget_hard");
    assert.equal(hardResume.status, 409);
    assert.equal(engine2.store.getCampaign(hardId).status, "blocked");
    const hardSet = engine2.adjustBudget(hardId, { maxTotalTokens: 2_000_000, reason: "试图用 token 调整绕过墙钟" }, { actor: projectOwner });
    assert.equal(hardSet.ok, false, "墙钟仍越线时项目负责人 token 调整不得解除阻断");
    assert.equal(hardSet.status, 409);

    // 历史 blocked(budget_exceeded) 由本项目负责人 set/clear 显式解除：仅清该预算阻断并写账本，不自动复活
    const seedLegacyBlocked = async (cid) => {
      const cp = seedRunning(engine2, engine2.store, cid, { id: cid, nodes: [], units: [] });
      recordTokens(engine2, cp, `r-${cid}`, { uncachedInput: 1200 });
      cp.status = "blocked";
      cp.blocked = { code: "budget_exceeded", category: "awaiting_human", nextAction: "human", reason: "历史 token 硬上限", at: iso(T0 + 500) };
      cp.blockedReason = "历史 token 硬上限";
      cp.budget.trippedAt = iso(T0 + 500);
      cp.budget.trippedReason = "usage";
      cp.budget.trigger = { dims: ["tokens"], tokens: { spentAtTrip: 1200, limit: 1000, overLimit: true }, spentAtTrip: { tokens: 1200, unknownReceipts: 0, activeWallMs: 0 } };
      cp.budget.inFlightAtTrip = 0;
      cp.budget.overrunAtTrip = { tokens: 200, wallMs: 0 };
      leaveActivePhase(cp.budget, T0 + 500);
      engine2.store.saveCampaign(cp, "campaign.blocked", { code: "budget_exceeded", reason: "历史 token 硬上限" });
      return cid;
    };
    const setLegacyId = await seedLegacyBlocked("c-w87-legacy-set");
    assert.equal(engine2.get(setLegacyId).status, "blocked", "set 之前历史单仍保持 blocked");
    const legacySet = engine2.adjustBudget(setLegacyId, { maxTotalTokens: 2_000_000, reason: "本项目负责人提高 token 软上限并恢复历史预算单" }, { actor: projectOwner });
    assert.equal(legacySet.ok, true, JSON.stringify(legacySet));
    assert.equal(legacySet.kind, "campaign.budget.extended");
    assert.equal(legacySet.unblocked, true);
    assert.equal(engine2.store.listEntries(setLegacyId).filter((e) => e.kind === "campaign.budget.unblocked" && e.payload?.reason === "budget_adjusted_by_projectOwner").length, 1);
    const clearLegacyId = await seedLegacyBlocked("c-w87-legacy-clear");
    const legacyClear = engine2.adjustBudget(clearLegacyId, { maxTotalTokens: null, reason: "本项目负责人取消 token 软预算并恢复历史预算单" }, { actor: projectOwner });
    assert.equal(legacyClear.ok, true, JSON.stringify(legacyClear));
    assert.equal(legacyClear.kind, "campaign.budget.cleared");
    assert.equal(legacyClear.unblocked, true);
    const clearedLegacy = engine2.store.getCampaign(clearLegacyId);
    assert.equal(clearedLegacy.budget.maxTotalTokens, null);
    assert.ok(Number.isInteger(clearedLegacy.budget.maxWallMs) && clearedLegacy.budget.maxWallMs > 0, "取消 token 后墙钟硬上限保留");
    assert.equal(engine2.store.listEntries(clearLegacyId).filter((e) => e.kind === "campaign.budget.unblocked" && e.payload?.reason === "budget_adjusted_by_projectOwner").length, 1);
  } finally { h.cleanup(); }
});

// ---------------- d) maxWallMs 仍是硬上限 + P0/等待人类 ----------------
test("W87-d maxWallMs 仍硬：越线 blocked(budget_exceeded/awaiting_human) + P0；agent 不能解除，人类调墙钟生效", async () => {
  const h = await makeHarness("ac-w87-d-");
  try {
    const id = "c-w87-hardwall";
    const wallLimit = 1000;
    const p = seedRunning(h.engine, h.store, id, {
      budget: { ...freezeBudget([{}], { maxTotalTokens: 1_000_000, maxWallMs: wallLimit }).budget, source: "explicit", frozenAt: iso(T0) },
      nodes: [{
        id: "u1", kind: "unit", phaseId: "p1", title: "墙钟恢复后待调度单元", taskText: "ok", prompt: "", deps: [],
        status: "pending", sessionId: null, sessionMode: "session", model: null,
        tokens: { input: 0, output: 0 }, attempts: 0, attemptId: null, result: null, evidence: [],
        writeMode: "readOnly",
      }],
      units: [{
        id: "u1", title: "墙钟恢复后待调度单元", nodeId: "u1", status: "pending",
        producerEnded: false, verified: false, validated: false, evidenceComplete: false, deferred: false,
      }],
      plan: { revision: 1, source: "explicit", verify: false },
      taskSpec: { writeMode: "readOnly", duration: "once" },
    });
    h.setNow(T0 + 2000);
    recordTokens(h.engine, p, "r-hard", { uncachedInput: 100 });
    const fresh = h.engine.get(id) || p;
    h.engine.drainBudgetLatch(fresh);
    const blocked = h.engine.get(id);
    assert.equal(blocked.status, "blocked");
    assert.equal(blocked.blocked.code, "budget_exceeded");
    assert.equal(blocked.blocked.category, "awaiting_human");
    assert.equal(blocked.blocked.nextAction, "human");
    assert.ok(blocked.budget.trippedAt, "墙钟越线写硬 latch");
    assert.deepEqual(blocked.budget.trigger.dims, ["wall"]);
    const summary = budgetSummary(blocked, h.now());
    assert.equal(summary.status, "exceeded_blocked");
    assert.ok(summary.hardTrip, "硬触顶投影保留 hardTrip 快照");
    assert.equal(summary.hardTrip.spentAtTrip.tokens, 100);
    assert.equal("trigger" in summary, false, "摘要不再投影歧义 trigger");
    assert.deepEqual(summary.hardLimitEnforced, { tokens: false, wall: true });
    const p0 = (blocked.reports || []).filter((r) => r.kind === "p0");
    assert.ok(p0.length >= 1, "墙钟硬停批必须产生 P0");
    assert.ok(p0.some((r) => /预算|墙钟|budget_exceeded|停批/.test(r.text || "")));
    assert.ok(h.engine.duty.list({ campaignId: id, kind: "p0.unacked" }).length >= 1, "P0 进入等待人类 duty");

    const projectOwner = actorFor(LEAD);
    const denied = h.engine.resumeBudgetBlocked(id, { reason: "项目负责人尝试恢复墙钟阻断" }, { actor: projectOwner });
    assert.equal(denied.ok, false);
    assert.equal(denied.code, "wall_budget_hard");
    assert.equal(h.store.getCampaign(id).status, "blocked");
    const toolSet = h.engine.adjustBudget(id, { maxTotalTokens: 2_000_000, reason: "项目负责人提高 token 试图绕过墙钟" }, { actor: projectOwner });
    assert.equal(toolSet.ok, false, "墙钟已越线时 token 调整仍被拒");

    // 人类调整墙钟（绝对新上限）生效：解除硬 latch/该预算阻断
    const humanAdj = h.engine.adjustBudget(id, { maxWallMs: 5000, reason: "人类确认放宽墙钟硬上限" }, { actor: HUMAN });
    assert.equal(humanAdj.ok, true, JSON.stringify(humanAdj));
    assert.equal(humanAdj.unblocked, true);
    const after = h.engine.get(id);
    assert.equal(after.budget.maxWallMs, 5000);
    assert.equal(after.budget.trippedAt, null);
    assert.notEqual(after.blocked?.code, "budget_exceeded", "人类调墙钟后不得仍为预算阻断");
    await waitFor(() => ["completed", "running"].includes(h.store.getCampaign(id).status), { label: "unblocked pending node runs/completes" });
    assert.equal(h.store.listEntries(id).filter((e) => e.kind === "campaign.budget.unblocked").length, 1);
    const wallEntries = h.store.listEntries(id).filter((e) => e.kind === "campaign.budget.extended" && e.payload?.actorKind === "human");
    assert.equal(wallEntries.length, 1);
    assert.equal(wallEntries[0].payload.after.maxWallMs, 5000);
  } finally { h.cleanup(); }
});

// ---------------- e) 软通知只入 inbox，一次/基线，调额重置 ----------------
test("W87-e 80% warning 与 soft_exceeded 只入本项目负责人 inbox；每冻结上限基线各一次，调额/取消复位", async () => {
  const h = await makeHarness("ac-w87-e-");
  try {
    const id = "c-w87-notify";
    const p = seedRunning(h.engine, h.store, id, {
      nodes: [],
      units: [],
      reports: [],
    });
    recordTokens(h.engine, p, "r-e1", { uncachedInput: 800 }); // 80% => warning
    assert.equal(p.reports.filter((r) => r.kind === "digest" && r.text.startsWith("【预算提醒】")).length, 1);
    let warn = p.reports.find((r) => r.text.startsWith("【预算提醒】"));
    assert.equal(warn.deliveryState, "inbox");
    assert.equal(h.engine.reportDelivery.get(warn.id), null, "inbox 不入即时投递队列");
    assert.equal(p.reports.filter((r) => r.kind === "p0").length, 0);
    assert.equal(h.engine.budgetInFlightCount(id), 0);
    recordTokens(h.engine, p, "r-e2", { output: 50 }); // 850 仍 < 1000，重复不新增
    assert.equal(p.reports.filter((r) => r.text.startsWith("【预算提醒】")).length, 1, "80% 警告不重复");
    assert.equal(Boolean(p.budget.softExceededAt), false);
    // 越过 100% => soft_exceeded 一次
    recordTokens(h.engine, p, "r-e3", { output: 200 }); // 1050
    assert.ok(p.budget.softExceededAt);
    assert.equal(p.reports.filter((r) => r.text.startsWith("【软超预算·继续中】")).length, 1);
    const soft = p.reports.find((r) => r.text.startsWith("【软超预算·继续中】"));
    assert.equal(soft.deliveryState, "inbox");
    assert.equal(h.engine.reportDelivery.get(soft.id), null);
    assert.equal(p.status, "running");
    recordTokens(h.engine, p, "r-e4", { output: 500 }); // 1550 再增不重复
    assert.equal(p.reports.filter((r) => r.text.startsWith("【软超预算·继续中】")).length, 1, "同一冻结上限基线只提醒一次");
    assert.equal(p.reports.filter((r) => r.kind === "p0").length, 0);
    const warnEntries = h.store.listEntries(id).filter((e) => e.kind === "campaign.budget.warning");
    const softEntries = h.store.listEntries(id).filter((e) => e.kind === "campaign.budget.soft_exceeded");
    assert.equal(warnEntries.length, 1);
    assert.equal(softEntries.length, 1);
    assert.equal(h.store.listEntries(id).filter((e) => e.kind === "campaign.budget.exceeded").length, 0);
    const projectOwner = actorFor(LEAD);
    // 提高上限 => 复位 soft/warning；新基线达到 80% 再提醒一次
    const raised = h.engine.adjustBudget(id, { maxTotalTokens: 2000, reason: "项目负责人提高软上限" }, { actor: projectOwner });
    assert.equal(raised.ok, true, JSON.stringify(raised));
    assert.equal(h.store.getCampaign(id).budget.softExceededAt, null);
    assert.equal(h.store.getCampaign(id).budget.warnings.tokens, null);
    // 1550/2000=77.5% no warning; add 50 => 1600/2000=80% warning new baseline
    h.engine.recordUsage(h.engine.get(id), "unit", { receipt: { receiptId: "r-e5", path: "unit", nodeId: "u1", attemptId: "a0001", buckets: B({ output: 50 }) } });
    assert.equal(h.store.getCampaign(id).reports.filter((r) => r.text.startsWith("【预算提醒】")).length, 2, "新上限基线再次 80% 提醒一次");
    assert.equal(h.store.getCampaign(id).reports.filter((r) => r.text.startsWith("【软超预算·继续中】")).length, 1);
    // 越过新上限 => 新基线 soft 一次
    const cur = h.engine.get(id);
    h.engine.recordUsage(cur, "unit", { receipt: { receiptId: "r-e6", path: "unit", nodeId: "u1", attemptId: "a0001", buckets: B({ output: 500 }) } }); // 2100 > 2000
    assert.equal(h.store.getCampaign(id).reports.filter((r) => r.text.startsWith("【软超预算·继续中】")).length, 2);
    // clear => 取消 token 软预算：不再产生 token warning/soft
    const cleared = h.engine.adjustBudget(id, { maxTotalTokens: null, reason: "项目负责人取消 token 软预算" }, { actor: projectOwner });
    assert.equal(cleared.ok, true, JSON.stringify(cleared));
    const afterClear = h.engine.get(id);
    assert.equal(afterClear.budget.maxTotalTokens, null);
    assert.equal(afterClear.budget.softExceededAt, null);
    assert.equal(afterClear.budget.warnings.tokens, null);
    h.engine.recordUsage(afterClear, "unit", { receipt: { receiptId: "r-e7", path: "unit", nodeId: "u1", attemptId: "a0001", buckets: B({ output: 5000 }) } });
    const final = h.store.getCampaign(id);
    assert.equal(final.reports.filter((r) => r.text.startsWith("【预算提醒】")).length, 2, "clear 后不再有 token 80% 提醒");
    assert.equal(final.reports.filter((r) => r.text.startsWith("【软超预算·继续中】")).length, 2, "clear 后不再有 token 软超报告");
    assert.equal(budgetSummary(final, h.now()).tokenBudget.enabled, false);
    assert.equal(final.status, "running");
    assert.equal(final.reports.filter((r) => r.kind === "p0").length, 0);
  } finally { h.cleanup(); }
});

// ---------------- f) 展示口径一致 ----------------
test("W87-f 口径：spent/tokenBudget 实时累计含 cacheRead；softExceeded.spentAtTrip 为首次触限快照；无歧义 trigger", async () => {
  const h = await makeHarness("ac-w87-f-");
  try {
    const id = "c-w87-display";
    const p = seedRunning(h.engine, h.store, id, {
      nodes: [], units: [], receipts: createReceiptProjection(),
      budget: { ...freezeBudget([{}], { maxTotalTokens: 120, maxWallMs: 86_400_000 }).budget, source: "explicit", frozenAt: iso(T0) },
    });
    recordTokens(h.engine, p, "r-f1", { uncachedInput: 100, cacheRead: 50, cacheWrite: 10, output: 20 }); // 180 >= 120
    recordTokens(h.engine, p, "r-f2", { uncachedInput: 40, output: 30 }); // 250
    const cur = h.engine.get(id);
    const s = budgetSummary(cur, h.now());
    assert.equal(s.spent.tokens, 250);
    assert.equal(s.spent.buckets.cacheRead, 50, "cacheRead 计入毛耗");
    assert.equal(s.tokenBudget.soft, true);
    assert.equal(s.tokenBudget.basis, "gross_tokens_incl_cache_read");
    assert.equal(s.tokenBudget.formula, "uncachedInput+cacheRead+cacheWrite+output");
    assert.equal(s.tokenBudget.spentTokens, 250, "tokenBudget.spentTokens 与实时 spent.tokens 同口径");
    assert.equal(s.tokenBudget.exceeded, true);
    assert.equal(s.tokenBudget.overrunTokens, 130);
    assert.equal(s.status, "soft_exceeded");
    assert.equal(s.softExceeded.at, p.budget.softExceededAt);
    assert.equal(s.softExceeded.spentAtTrip.tokens, 180, "触限时点快照不随之后累计变化");
    assert.equal(s.softExceeded.overrunTokens, 60);
    assert.equal(s.softExceeded.liveSpentTokens, 250, "实时累计另给字段");
    assert.equal(s.softExceeded.revision, 0);
    assert.deepEqual(s.triggerDims, ["tokens"]);
    assert.equal(Object.prototype.hasOwnProperty.call(s, "trigger"), false, "移除歧义 trigger");
    assert.equal(s.hardTrip, null);
    assert.equal(s.trippedAt, null);
    assert.deepEqual(s.hardLimitEnforced, { tokens: false, wall: true });
    assert.ok(s.suggestions && Array.isArray(s.suggestions.tokens), "仍给出纯建议档位，但不自动续额");
    assert.equal(s.suggestions.tokens[0].maxTotalTokens, 180, "建议档位按当前上限计算，是否采用由本项目负责人自决");
    // engine.budgetView 与纯函数同口径
    assert.deepEqual(h.engine.budgetView(cur, h.now()), s);
  } finally { h.cleanup(); }
});

// ---------------- g) 人类面板路径兼容：调墙钟/取消 token 软预算 ----------------
test("W87-g 人类仍可调墙钟上限与取消 token 软预算：取消后仅保留墙钟硬上限，不改计数/不阻断", async () => {
  const h = await makeHarness("ac-w87-g-");
  try {
    const id = "c-w87-human";
    const p = seedRunning(h.engine, h.store, id, { nodes: [], units: [] });
    recordTokens(h.engine, p, "r-g1", { uncachedInput: 900, cacheRead: 100, output: 100 }); // 1100 > 1000
    h.setNow(T0 + 100);
    const softBefore = h.engine.get(id);
    assert.equal(budgetSummary(softBefore, h.now()).status, "soft_exceeded");
    // 取消 token 软预算（人类面板发送 maxTotalTokens:null + reason）：保留 maxWallMs 硬上限
    const clear = h.engine.adjustBudget(id, { maxTotalTokens: null, reason: "人类面板取消 token 软预算" }, { actor: HUMAN });
    assert.equal(clear.ok, true, JSON.stringify(clear));
    assert.equal(clear.kind, "campaign.budget.cleared");
    assert.equal(clear.unblocked, false);
    const afterClear = h.engine.get(id);
    assert.equal(afterClear.budget.maxTotalTokens, null);
    assert.equal(afterClear.budget.maxWallMs, 86_400_000, "取消 token 不取消墙钟");
    assert.equal(afterClear.budget.softExceededAt, null);
    assert.equal(afterClear.budget.warnings.tokens, null);
    assert.equal(afterClear.receipts.totals.grossTokens, 1100, "不清已耗计数");
    const summary = budgetSummary(afterClear, h.now());
    assert.equal(summary.status, "ok");
    assert.equal(summary.tokenBudget.enabled, false);
    assert.equal(summary.spent.tokens, 1100);
    // 人类面板同时调墙钟（绝对新上限）+ 原因仍兼容
    const wallAdj = h.engine.adjustBudget(id, { maxWallMs: 7200_000, reason: "人类面板放宽墙钟" }, { actor: HUMAN });
    assert.equal(wallAdj.ok, true, JSON.stringify(wallAdj));
    const afterWall = h.engine.get(id);
    assert.equal(afterWall.budget.maxWallMs, 7200_000);
    assert.equal(afterWall.budget.maxTotalTokens, null);
    assert.equal(afterWall.budget.adjustRevision, 2);
    assert.equal(afterWall.status, "running");
    const ledgerKinds = h.store.listEntries(id).map((e) => e.kind);
    assert.ok(ledgerKinds.includes("campaign.budget.cleared"));
    assert.ok(ledgerKinds.includes("campaign.budget.lowered"), "墙钟降低上限也走 lowered 账本事件");
    // 人类可再设置 token 软上限（含低于已耗也允许，但非墙钟；确认规则保留）
    const reset = h.engine.adjustBudget(id, { maxTotalTokens: 500, reason: "人类面板重设小 token 软上限" }, { actor: HUMAN });
    assert.equal(reset.ok, true, JSON.stringify(reset));
    const afterReset = h.engine.get(id);
    assert.equal(afterReset.budget.maxTotalTokens, 500);
    assert.equal(afterReset.budget.maxWallMs, 7200_000);
    assert.equal(budgetSummary(afterReset, h.now()).status, "soft_exceeded");
  } finally { h.cleanup(); }
});

test("W87-h 调额账本重放只复位实际变化维度：仅调墙钟保留 token 软基线，重启/再记收据不重复通知", async () => {
  const h = await makeHarness("ac-w87-h-");
  try {
    const id = "c-w87-replay-soft";
    const p = seedRunning(h.engine, h.store, id, { nodes: [], units: [], reports: [] });
    recordTokens(h.engine, p, "r-h1", { uncachedInput: 900, cacheRead: 100, output: 100 }); // 1100 > 1000
    const initial = h.engine.get(id);
    assert.ok(initial.budget.softExceededAt);
    const softAt = initial.budget.softExceededAt;
    const softSpentAtTrip = initial.budget.softTrigger.tokens.spentAtTrip;
    assert.equal(softSpentAtTrip, 1100);
    assert.equal(initial.budget.warnings.tokens.dimension, "tokens");
    assert.equal(initial.reports.filter((r) => r.text.startsWith("【预算提醒】")).length, 1);
    assert.equal(initial.reports.filter((r) => r.text.startsWith("【软超预算·继续中】")).length, 1);

    // 只调墙钟：extended 账本重放不得复位 token 软超限基线/警告。
    h.setNow(T0 + 100);
    const wallAdj = h.engine.adjustBudget(id, { maxWallMs: 2 * 86_400_000, reason: "仅调整墙钟上限" }, { actor: HUMAN });
    assert.equal(wallAdj.ok, true, JSON.stringify(wallAdj));
    const afterWall = h.engine.get(id);
    assert.equal(afterWall.budget.maxWallMs, 2 * 86_400_000);
    assert.equal(afterWall.budget.softExceededAt, softAt, "get() 重放仅调墙钟事件后软超限仍在");
    assert.deepEqual(afterWall.budget.softTrigger.tokens, initial.budget.softTrigger.tokens);
    assert.equal(afterWall.budget.softOverrunTokens, initial.budget.softOverrunTokens);
    assert.equal(afterWall.budget.warnings.tokens.dimension, "tokens");
    assert.equal(afterWall.budget.warnings.wall, null, "只有变化的墙钟 warning 被复位");
    assert.equal(budgetSummary(afterWall, h.now()).status, "soft_exceeded");
    assert.equal(afterWall.reports.filter((r) => r.text.startsWith("【预算提醒】")).length, 1);
    assert.equal(afterWall.reports.filter((r) => r.text.startsWith("【软超预算·继续中】")).length, 1);

    // 真实重启（新引擎 + 新游标）重放全部预算事件，软超限基线口径不变。
    const restarted = makeEngine(h.dir, h.runner, {
      modelCatalog: MODEL_CATALOG,
      now: () => new Date(T0 + 200),
      deferSupervisorStart: true,
      supervisorIntervalMs: 86_400_000,
    });
    await restarted.engine.init();
    const replayed = restarted.engine.get(id);
    assert.ok(replayed, "重启后应读到 campaign");
    assert.equal(replayed.budget.softExceededAt, softAt);
    assert.deepEqual(replayed.budget.softTrigger.tokens, initial.budget.softTrigger.tokens);
    assert.equal(replayed.budget.softOverrunTokens, initial.budget.softOverrunTokens);
    assert.equal(replayed.budget.warnings.tokens.dimension, "tokens");

    // 同一冻结 token 上限基线继续记收据：不新增 warning/soft_exceeded 账本，也不新增报告。
    recordTokens(restarted.engine, replayed, "r-h2", { output: 10 });
    const final = restarted.engine.get(id);
    assert.equal(final.budget.softExceededAt, softAt);
    assert.equal(final.budget.softTrigger.tokens.spentAtTrip, softSpentAtTrip, "快照仍是首次触限的 1100，不是后续累计 1110");
    assert.equal(final.reports.filter((r) => r.text.startsWith("【预算提醒】")).length, 1);
    assert.equal(final.reports.filter((r) => r.text.startsWith("【软超预算·继续中】")).length, 1);
    assert.equal(h.store.listEntries(id).filter((e) => e.kind === "campaign.budget.warning").length, 1);
    assert.equal(h.store.listEntries(id).filter((e) => e.kind === "campaign.budget.soft_exceeded").length, 1);
  } finally { h.cleanup(); }
});

test("NR-P2-4：renderCampaign 预算展示用「墙钟硬上限」人类口径，不暴露内部 maxWallMs", () => {
  const text = renderCampaign({
    id: "c-budget-text", objective: "预算展示口径", status: "running",
    workspace: { path: "/proj/1" }, createdAt: iso(T0), updatedAt: iso(T0),
    budget: {
      enabled: true, source: "explicit", status: "soft_exceeded",
      limits: { maxTotalTokens: 1000, maxWallMs: 60_000 },
      spent: { activeWallMs: 12_000, tokens: 1200, unknownReceipts: 0 },
      coverage: { status: "complete" },
      hardTrip: { dims: ["wall"], at: iso(T0 + 10), spentAtTrip: { tokens: 1200, unknownReceipts: 0, activeWallMs: 60_000 } },
      softExceeded: { limit: 1000, spentAtTrip: { tokens: 1200 } },
    },
  });
  assert.match(text, /已运行墙钟 12s\/60s（墙钟硬上限）/);
  assert.match(text, /墙钟硬上限仍会停批/);
  assert.doesNotMatch(text, /maxWallMs/, "agent 可见预算文案不得再出现内部字段 maxWallMs");
});
