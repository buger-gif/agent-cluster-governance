import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import test from "node:test";
import {
  freezeBudget, computeBudgetScale, defaultBudgetLimits, normalizeReceipt, createReceiptProjection,
  applyReceipt, replayReceipts, budgetEnabled, budgetSummary, evaluateBudget, observeBudgetState, expectReceipt,
  closeExpectation, markUnidentifiedReceipt, planBudgetAdjustment, enterActivePhase, leaveActivePhase,
  observeTick, restartSettle, activeWallMs, suggestionTiers,
} from "../lib/budget.js";
import { TurnTracker, extractUsageReceipt, selectTeamUsageReceipts } from "../lib/runner.js";
import { createClock } from "./helpers/clock.mjs";
import {
  MODEL_CATALOG, baseRequest, fakeCtx, jsonBlock, makeEngine, makeRunner, settle, waitFor, withTempDir,
} from "./fake-runner.mjs";
import { ClusterEngine } from "../lib/engine.js";
import { LedgerStore } from "../lib/ledger.js";

const B = (o) => ({ uncachedInput: 0, cacheRead: 0, cacheWrite: 0, output: 0, ...o });
const T0 = Date.parse("2026-12-18T00:00:00.000Z");
const simpleCampaign = (over = {}) => {
  const { budget } = freezeBudget([{ role: "lead", teamSize: 8 }]);
  return { id: "c-budget", status: "running", budget: { ...budget, frozenAt: "2026-12-18T00:00:00.000Z" }, ...over };
};

test("W70-3 budgetN 公式与默认上限：raw4 / serial2 / solo lead8≈9 / lead8+1≈10", () => {
  assert.deepEqual(computeBudgetScale([{}, {}, {}, {}]), { unitsAtFreeze: 4, teamMembersAtFreeze: 0, budgetN: 4 });
  // raw 普通 4 单元：max(5M, 750k*4=3M) = 5M
  const raw4 = freezeBudget([{}, {}, {}, {}]);
  assert.equal(raw4.ok, true);
  assert.equal(raw4.budget.budgetN, 4);
  assert.equal(raw4.budget.maxTotalTokens, 5_000_000);
  assert.equal(raw4.budget.maxWallMs, 259_200_000);
  assert.equal(raw4.budget.source, "default");
  assert.equal(raw4.budget.formulaVersion, "w70-3.budgetN.v1");
  assert.equal(raw4.budget.defaultsVersion, "w70-3.defaults.v1");
  // serial 2 单元
  const serial2 = freezeBudget([{}, {}]);
  assert.equal(serial2.budget.budgetN, 2);
  assert.equal(serial2.budget.maxTotalTokens, 5_000_000);
  assert.equal(serial2.budget.maxWallMs, 259_200_000);
  // solo lead teamSize=8：N=1+8=9 → 6.75M
  const solo = freezeBudget([{ role: "lead", teamSize: 8 }]);
  assert.equal(solo.budget.budgetN, 9);
  assert.equal(solo.budget.teamMembersAtFreeze, 8);
  assert.equal(solo.budget.maxTotalTokens, 6_750_000);
  assert.equal(solo.budget.maxWallMs, 259_200_000);
  // lead8 + 1 普通：N=2+8=10 → max(5M, 7.5M)=7.5M
  const mixed = freezeBudget([{ role: "lead", teamSize: 8 }, {}]);
  assert.equal(mixed.budget.budgetN, 10);
  assert.equal(mixed.budget.maxTotalTokens, 7_500_000);
  assert.equal(mixed.budget.maxWallMs, 259_200_000);
  // 普通 unit 上的 teamSize 不计
  const plainTeam = freezeBudget([{ teamSize: 8 }, {}]);
  assert.equal(plainTeam.budget.budgetN, 2);
  // N=1 与 N<=1 档
  const solo1 = freezeBudget([{}]);
  assert.equal(solo1.budget.budgetN, 1);
  assert.equal(solo1.budget.maxTotalTokens, 2_000_000);
  assert.equal(solo1.budget.maxWallMs, 86_400_000);
  assert.deepEqual(defaultBudgetLimits(1), { maxTotalTokens: 2_000_000, maxWallMs: 86_400_000 });
  assert.equal(defaultBudgetLimits(2).maxWallMs, 259_200_000);
  assert.equal(freezeBudget([]).budget.maxTotalTokens, 2_000_000);
});

test("W70-3 显式覆盖 source=explicit 保留未给维度默认值；非法显式 fail-closed", () => {
  const one = freezeBudget([{ role: "lead", teamSize: 8 }], { maxTotalTokens: 12_345_678 });
  assert.equal(one.ok, true);
  assert.equal(one.budget.source, "explicit");
  assert.equal(one.budget.maxTotalTokens, 12_345_678);
  assert.equal(one.budget.maxWallMs, 259_200_000);
  assert.equal(one.budget.budgetN, 9);
  const both = freezeBudget([{}], { maxTotalTokens: 10_000_000, maxWallMs: 1234 });
  assert.equal(both.ok, true);
  assert.equal(both.budget.maxTotalTokens, 10_000_000);
  assert.equal(both.budget.maxWallMs, 1234);
  for (const bad of [
    { maxTotalTokens: 0 }, { maxTotalTokens: null }, { maxTotalTokens: -1 }, { maxTotalTokens: 1.5 },
    { maxWallMs: 0 }, { maxWallMs: "100" }, { maxTotalTokens: Infinity }, { maxTotalTokens: NaN },
    { maxTotalTokens: 100, foo: 1 }, { budgetN: 99 }, { source: "explicit" }, "100", 100, [], true,
  ]) {
    const r = freezeBudget([{}], bad);
    assert.equal(r.ok, false, `应拒绝 ${JSON.stringify(bad)}`);
    assert.ok(r.errors.length > 0);
    assert.equal(r.budget, null);
  }
  // 只给未知键/ na uštrb 默认值也不放行
  assert.equal(freezeBudget([{}], {}).ok, true);
  assert.equal(freezeBudget([{}], {}).budget.source, "default");
});

test("W70-3 buildPlan 冻结 budget：只新增 plan.budget，旧快照无 budget 不追溯", async () => {
  const { buildPlan } = await import("../lib/planner.js");
  const basics = baseRequest();
  const built = buildPlan({
    ...basics, policy: { verify: false }, plan: { ...basics.plan, verify: false, units: [{ title: "a", prompt: "a" }, { title: "b", prompt: "b" }] },
  }, [{ title: "a", prompt: "a" }, { title: "b", prompt: "b" }], MODEL_CATALOG, { policyVersion: "v1" });
  assert.ok(built.campaign.budget, "新计划应有 budget");
  assert.equal(built.campaign.budget.budgetN, 2);
  assert.equal(built.campaign.budget.maxTotalTokens, 5_000_000);
  assert.equal(built.campaign.budget.source, "default");
  // 非法 budget → G1 错误
  const bad = buildPlan({
    ...basics, policy: { verify: false }, plan: { ...basics.plan, verify: false, budget: { maxTotalTokens: 0 }, units: [{ title: "a", prompt: "a" }] },
  }, [{ title: "a", prompt: "a" }], MODEL_CATALOG, { policyVersion: "v1" });
  assert.ok(bad.errors.some((e) => /budget/i.test(String(e))), JSON.stringify(bad.errors));
  // 旧快照（无 budget 字段）不启用，读投影 budget_not_enabled
  const old = { id: "legacy", status: "completed", usage: { version: 1, entries: [] } };
  assert.equal(budgetEnabled(old), false);
  const view = budgetSummary(old, T0);
  assert.equal(view.enabled, false);
  assert.equal(view.status, "not_enabled");
  assert.equal(view.hardLimitEnforced.tokens, false);
});

test("W70-3 四桶毛耗：reasoning 已含 output、totalTokens 不重复加；缺桶 unknown 不记 0", () => {
  const r = normalizeReceipt({
    receiptId: "r1", path: "unit", stage: "unit",
    buckets: { ...B({ uncachedInput: 100, cacheRead: 300, cacheWrite: 50, output: 40 }), reasoning: 999, reasoningTokens: 999, totalTokens: 9_999_999, total: 9_999_999 },
  }, { campaignId: "c1", nodeId: "u1", attemptId: "a1" });
  assert.equal(r.ok, true);
  assert.equal(r.receipt.known, true);
  assert.equal(r.receipt.grossTokens, 490);
  assert.deepEqual(r.receipt.buckets, B({ uncachedInput: 100, cacheRead: 300, cacheWrite: 50, output: 40 }));
  // 缺 cacheWrite 桶：known=false，原始已到分桶保留但不计总
  const partial = normalizeReceipt({ receiptId: "r2", usage: { uncachedInput: 10, output: 2 } }, { campaignId: "c1" });
  assert.equal(partial.receipt.known, false);
  assert.equal(partial.receipt.grossTokens, null);
  assert.equal(partial.receipt.buckets, null);
  assert.equal(partial.receipt.reason, "missing_bucket");
  assert.equal(partial.receipt.rawBuckets.uncachedInput, 10);
  // 全部为 0 是 known 0（合法零耗收据）
  const zero = normalizeReceipt({ receiptId: "r0", buckets: B({}) }, { campaignId: "c1" });
  assert.equal(zero.receipt.known, true);
  assert.equal(zero.receipt.grossTokens, 0);
  // 无稳定身份 fail-closed
  const noId = normalizeReceipt({ buckets: B({ output: 1 }) }, { campaignId: "c1" });
  assert.equal(noId.ok, false);
  assert.equal(noId.receipt.receiptId, null);
});

test("W70-3 收据投影：幂等、迟到 unknown、缺收据 low-level coverage 与 unknown 不记 0", () => {
  const proj = createReceiptProjection();
  const p = simpleCampaign();
  p.receipts = proj;
  // 登记两次预期；只回一笔 → missingExpectations=1 → lower_bound_only
  expectReceipt(proj, { key: "unit:u1:a1:0", path: "unit", nodeId: "u1", attemptId: "a1" });
  expectReceipt(proj, { key: "unit:u1:a1:1", path: "unit", nodeId: "u1", attemptId: "a1" });
  const r = normalizeReceipt({ receiptId: "A", path: "unit", stage: "unit", nodeId: "u1", attemptId: "a1", buckets: B({ uncachedInput: 5, output: 1 }) }, { campaignId: "c-budget" });
  assert.equal(applyReceipt(proj, r.receipt).applied, true);
  assert.equal(applyReceipt(proj, r.receipt).duplicate, true);
  assert.equal(proj.totals.calls, 1);
  assert.equal(proj.totals.grossTokens, 6);
  closeExpectation(proj, "unit:u1:a1:1");
  assert.equal(proj.coverage.reliable, false);
  let view = budgetSummary(p, T0);
  assert.equal(view.spent.tokens, 6);
  assert.equal(view.coverage.status, "lower_bound_only");
  assert.equal(view.hardLimitEnforced.tokens, false);
  assert.equal(view.coverage.unknownReceipts, 0);
  assert.equal(view.coverage.missingExpectations, 1);
  // 迟到收据（期望已判 missing）仍入账，并恢复 reliable
  const late = normalizeReceipt({ receiptId: "A2", path: "unit", stage: "unit", nodeId: "u1", attemptId: "a1", buckets: B({ output: 4 }) }, { campaignId: "c-budget" });
  assert.equal(applyReceipt(proj, late.receipt).applied, true);
  assert.equal(proj.totals.grossTokens, 10);
  assert.equal(proj.coverage.reliable, true);
  view = budgetSummary(p, T0);
  assert.equal(view.coverage.status, "reliable");
  assert.equal(view.hardLimitEnforced.tokens, false, "W87：token 上限是软预算，永不硬强制");
  // 未知身份收据：unknown=1 且不污染真实 unknown 重复计数
  const p2 = simpleCampaign({ receipts: createReceiptProjection() });
  markUnidentifiedReceipt(p2.receipts, "verify");
  const v2 = budgetSummary(p2, T0);
  assert.equal(v2.spent.unknownReceipts, 1);
  assert.equal(v2.coverage.unknownReceipts, 1);
  assert.equal(v2.coverage.reliable, false);
  assert.equal(v2.hardLimitEnforced.tokens, false);
  // 缺桶收据：unknown 计数但不记 0 为 known
  expectReceipt(p2.receipts, { key: "unit:u2:a1:0", path: "unit", nodeId: "u2", attemptId: "a1" });
  const partial = normalizeReceipt({ receiptId: "P1", path: "unit", stage: "unit", nodeId: "u2", attemptId: "a1", usage: { uncachedInput: 50, output: 3 } }, { campaignId: "c-budget" });
  assert.equal(applyReceipt(p2.receipts, partial.receipt).applied, true);
  const v3 = budgetSummary(p2, T0);
  assert.equal(v3.spent.tokens, 0);
  assert.equal(v3.spent.knownReceipts, 0);
  assert.equal(v3.spent.unknownReceipts, 2);
  assert.equal(v3.coverage.status, "unknown");
});

test("W70-3 无收据路径默认 unknown、不称全覆盖硬上限、不进预设推荐", () => {
  const p = simpleCampaign({ receipts: createReceiptProjection() });
  expectReceipt(p.receipts, { key: "verify:v1:a1:0", path: "verify", nodeId: "v1", attemptId: "a1" });
  closeExpectation(p.receipts, "verify:v1:a1:0");
  const proj = p.receipts;
  // 全部路径都没有 receipt：unknown，不是 reliable
  proj.paths.verify = { ...proj.paths.verify, status: "unknown" };
  const s = budgetSummary(p, T0);
  assert.equal(s.coverage.reliable, false);
  assert.equal(s.hardLimitEnforced.tokens, false);
  assert.equal(s.hardLimitEnforced.wall, true);
  // 仅未知收据时不凭 unknown 触发 token latch
  const obs = observeBudgetState({ ...p, budget: { ...p.budget, maxTotalTokens: 1 } }, T0 + 1000, { inFlight: 0 });
  assert.equal(obs.tripped, false);
  // 建议档位只给 token +50%/×2/+5,000,000 与 wall +24h/+72h/×2
  const tiers = suggestionTiers({ maxTotalTokens: 5_000_000, maxWallMs: 86_400_000 });
  assert.deepEqual(tiers.tokens.map((x) => x.maxTotalTokens), [7_500_000, 10_000_000, 10_000_000]);
  assert.deepEqual(tiers.wall.map((x) => x.maxWallMs), [172_800_000, 345_600_000, 172_800_000]);
});

test("W70-3 active 单相位时钟：观察推进只更新 lastObservedAt；paused/blocked 冻结；重启空窗不计 active", () => {
  const b = { ...freezeBudget([{}]).budget };
  enterActivePhase(b, T0, T0);
  assert.equal(b.activeSince, T0);
  observeTick(b, T0 + 10_000);
  assert.equal(b.activeMs, 0, "tick 不独立累加");
  assert.equal(b.lastObservedAt, T0 + 10_000);
  // 下一次提交在 T0+30s 结算：从 activeSince 到 now，一次性累计 30s（中间 tick 不重复计）
  leaveActivePhase(b, T0 + 30_000);
  assert.equal(b.activeMs, 30_000);
  assert.equal(b.activeSince, null);
  // 冻结期间经过 1h：不累计
  observeTick(b, T0 + 3_630_000);
  assert.equal(b.activeMs, 30_000);
  // 恢复：续额/恢复不重置累计计数，从新相位起点继续
  enterActivePhase(b, T0 + 3_640_000, T0 + 3_640_000);
  assert.equal(b.activeMs, 30_000);
  assert.equal(activeWallMs(b, T0 + 3_650_000), 40_000);
  // 心跳把 active 推进观测到 T0+3,650,000（只更新 lastObservedAt），随后进程崩溃；重启时钟约 1h 后
  observeTick(b, T0 + 3_650_000);
  assert.equal(b.activeMs, 30_000, "心跳只更新 lastObservedAt");
  const before = b.activeMs;
  restartSettle(b, T0 + 3_640_000 + 3_600_000);
  // 只结算到最后持久 lastObservedAt(=T0+3,650,000)：active 增加 10s；之后 1h 空窗不计 active
  assert.equal(b.activeMs, before + 10_000);
  assert.ok(b.unobservedGapMs >= 3_590_000);
  assert.equal(b.activeSince, T0 + 3_640_000 + 3_600_000);
  // 重启后新观测段继续计
  assert.equal(activeWallMs(b, b.activeSince + 5_000), b.activeMs + 5_000);
});

test("W70-3 warning 80% 默认开启：每个维度首次越过只写一次；只提醒不阻断；tick 也判 active", () => {
  const p = simpleCampaign({ budget: { ...freezeBudget([{}], { maxTotalTokens: 1000, maxWallMs: 10_000 }).budget, maxTotalTokens: 1000, maxWallMs: 10_000 } });
  p.receipts = createReceiptProjection();
  expectReceipt(p.receipts, { key: "w1", path: "unit" });
  applyReceipt(p.receipts, normalizeReceipt({ receiptId: "w1", path: "unit", stage: "unit", buckets: B({ uncachedInput: 799 }) }, { campaignId: "c-budget" }).receipt);
  enterActivePhase(p.budget, T0, T0);
  let obs = observeBudgetState(p, T0 + 100, { inFlight: 0 });
  assert.equal(obs.tripped, false);
  assert.equal(obs.events.length, 0);
  // 800/1000 = 80% → warning tokens
  const p2 = simpleCampaign({ receipts: createReceiptProjection() });
  p2.budget = { ...p.budget };
  expectReceipt(p2.receipts, { key: "w2", path: "unit" });
  applyReceipt(p2.receipts, normalizeReceipt({ receiptId: "w2", path: "unit", stage: "unit", buckets: B({ uncachedInput: 800 }) }, { campaignId: "c-budget" }).receipt);
  enterActivePhase(p2.budget, T0, T0);
  obs = observeBudgetState(p2, T0 + 100, { inFlight: 0 });
  assert.equal(obs.tripped, false);
  assert.equal(obs.events.length, 1);
  assert.equal(obs.events[0].kind, "campaign.budget.warning");
  assert.equal(obs.events[0].payload.dimension, "tokens");
  assert.ok(p2.budget.warnings.tokens);
  // 再次评估不重复写
  obs = observeBudgetState(p2, T0 + 200, { inFlight: 0 });
  assert.equal(obs.events.length, 0);
  // wall 80%：8000/10000
  obs = observeBudgetState(p2, T0 + 8000, { inFlight: 0 });
  assert.equal(obs.tripped, false);
  assert.equal(obs.events.length, 1);
  assert.equal(obs.events[0].payload.dimension, "wall");
  // warning 状态下仍 active，不阻断
  const s = budgetSummary(p2, T0 + 8000);
  assert.equal(s.status, "warning");
  assert.equal(s.warning80, true);
  // 到 100% → latch tripped
  obs = observeBudgetState(p2, T0 + 10_000, { inFlight: 3 });
  assert.equal(obs.tripped, true);
  assert.equal(p2.budget.trippedAt, new Date(T0 + 10_000).toISOString());
  assert.deepEqual(p2.budget.trigger.dims.sort(), ["wall"]);
  assert.equal(p2.budget.inFlightAtTrip, 3);
});

test("W70-3 收据账本重放：>200 笔仍计全、重复 receiptId 不双计、崩溃恢复靠账本", () => {
  const proj = createReceiptProjection();
  const entries = [];
  for (let i = 0; i < 260; i += 1) {
    const receipt = normalizeReceipt({ receiptId: `r-${i}`, path: i % 2 ? "unit" : "verify", stage: i % 2 ? "unit" : "verify", buckets: B({ uncachedInput: 10, output: 5 }) }, { campaignId: "c1", recordedAt: new Date(T0 + i).toISOString() }).receipt;
    entries.push({ seq: i + 1, kind: "usage.receipt", campaignId: "c1", payload: { receipt } });
  }
  // 重复入账（同 receiptId 第二条）
  entries.push({ seq: 261, kind: "usage.receipt", campaignId: "c1", payload: { receipt: entries[0].payload.receipt } });
  entries.push({ seq: 262, kind: "usage.receipt", campaignId: "other", payload: { receipt: normalizeReceipt({ receiptId: "other", buckets: B({ output: 9 }) }, { campaignId: "other" }).receipt } });
  const out = replayReceipts(proj, entries, { campaignId: "c1" });
  assert.equal(out.applied, 260);
  assert.equal(out.duplicates, 1);
  assert.equal(out.projection.totals.calls, 260);
  assert.equal(out.projection.totals.grossTokens, 260 * 15);
  assert.equal(out.projection.paths.unit.receipts, 130);
  assert.equal(out.projection.paths.verify.receipts, 130);
  // 幂等重放第二遍：仍 260，不翻倍
  const again = replayReceipts(out.projection, entries, { campaignId: "c1" });
  assert.equal(again.projection.totals.grossTokens, 260 * 15);
  assert.equal(again.projection.totals.calls, 260);
  // 超过 200 笔仍全量投影（不从 usage.entries.slice(200) 重建）
  const p = simpleCampaign({ receipts: out.projection });
  const s = budgetSummary(p, T0);
  assert.equal(s.spent.calls, 260);
  assert.equal(s.spent.tokens, 3900);
});

/** 手工引擎夹具：真实 LedgerStore + 可注入时钟，不启动驱动。 */
async function makeBudgetEngine(prefix = "agent-cluster-w70-budget-") {
  const { dir, cleanup } = withTempDir(prefix);
  const clock = createClock({ start: T0 });
  const runner = makeRunner();
  const { engine, store } = makeEngine(dir, runner, {
    modelCatalog: MODEL_CATALOG, now: () => new Date(clock.now()), deferSupervisorStart: true,
    supervisorIntervalMs: 86_400_000,
  });
  await engine.init();
  return { dir, cleanup, clock, engine, store, runner };
}

test("W70-3 engine.recordUsage：账本追加 usage.receipt 幂等、不依赖内存 seen set、重放恢复", async () => {
  const { dir, cleanup, clock, engine, store } = await makeBudgetEngine();
  try {
    const p = simpleCampaign({ id: "c-ledger", createdAt: new Date(T0).toISOString() });
    p.resources = {};
    engine.persist(p, "campaign.created", {});
    const r1 = { receiptId: "host:s1:call:1", path: "unit", stage: "unit", nodeId: "u1", attemptId: "a1", buckets: B({ uncachedInput: 100, cacheRead: 20, cacheWrite: 5, output: 10 }) };
    engine.recordUsage(p, "unit", { receipt: r1, nodeId: "u1", attemptId: "a1" });
    assert.equal(p.receipts.totals.grossTokens, 135);
    assert.equal(p.receipts.totals.calls, 1);
    engine.recordUsage(p, "unit", { receipt: r1, nodeId: "u1", attemptId: "a1" });
    assert.equal(p.receipts.totals.calls, 1, "重复 receiptId 幂等");
    assert.equal(p.receipts.totals.grossTokens, 135);
    assert.equal(store.listEntries("c-ledger").filter((e) => e.kind === "usage.receipt").length, 1);
    // 模拟崩溃：快照停在只有 1 笔；再记 250 笔（仅账本），然后新引擎实例重放恢复
    engine.persist(p, "campaign.saved", {});
    const snapFile = store.campaignPath("c-ledger");
    const oldSnapshot = readFileSync(snapFile, "utf8");
    assert.equal(JSON.parse(oldSnapshot).receipts.totals.calls, 1);
    for (let i = 0; i < 250; i += 1) {
      engine.recordUsage(p, "unit", { receipt: { receiptId: `r-bulk-${i}`, path: i % 3 ? "unit" : "fix", buckets: B({ output: 2 }) } });
    }
    // 模拟崩溃：磁盘快照停在 1 笔，账本已有 251 笔 usage.receipt
    writeFileSync(snapFile, oldSnapshot, "utf8");
    const staleStore = new LedgerStore(dir);
    assert.equal(staleStore.getCampaign("c-ledger").receipts.totals.calls, 1, "磁盘快照刻意落后于账本，验证靠账本重放");
    const engine2 = new ClusterEngine(fakeCtx(), { store: staleStore, runner: makeRunner(), config: { modelCatalog: MODEL_CATALOG, now: () => new Date(clock.now()) }, logger: () => {} });
    staleStore.init();
    const got = engine2.get("c-ledger");
    assert.equal(got.receipts.totals.calls, 251);
    assert.equal(got.receipts.totals.grossTokens, 135 + 250 * 2);
    const s = engine2.budgetView(got, clock.now());
    assert.equal(s.spent.calls, 251);
    assert.equal(s.spent.unknownReceipts, 0);
    // 再次 recordUsage 同 receiptId 经账本幂等，不双计
    engine2.recordUsage(got, "unit", { receipt: { receiptId: "r-bulk-0", buckets: B({ output: 2 }) } });
    assert.equal(got.receipts.totals.calls, 251);
    // 未知身份收据计 unknown 不记 0
    engine2.recordUsage(got, "verify", { receipt: { buckets: B({ output: 999 }) } });
    assert.equal(engine2.budgetView(got, clock.now()).spent.unknownReceipts, 1);
    // 取消后迟到收据：只记账不复活
    const cancelled = { ...got, id: "c-late", status: "cancelled", receipts: createReceiptProjection() };
    engine2.persist(cancelled, "campaign.cancelled", {});
    engine2.recordUsage(cancelled, "verify", { receipt: { receiptId: "late-1", path: "verify", buckets: B({ uncachedInput: 50, output: 1 }) } });
    assert.equal(cancelled.status, "cancelled");
    assert.equal(cancelled.receipts.totals.grossTokens, 51);
  } finally { cleanup(); }
});

test("W87 token 软超限：只置 softExceeded 等 inFlight 结算；不阻断/不 block；人类仍可调 token，降额不需 confirmLower", async () => {
  const { cleanup, clock, engine, store } = await makeBudgetEngine();
  try {
    const p = simpleCampaign({ id: "c-latch", receipts: createReceiptProjection(), createdAt: new Date(T0).toISOString() });
    p.budget = { ...freezeBudget([{}], { maxTotalTokens: 1000, maxWallMs: 86_400_000 }).budget, source: "explicit" };
    p.nodes = [];
    engine.persist(p, "campaign.created", {});
    enterActivePhase(p.budget, T0, T0);
    engine.clockStarted = true;
    engine.persist(p, "campaign.running", {});
    const token = engine.beginBudgetAttempt(p, { id: "u1", attemptId: "a1", kind: "unit" }, "unit");
    assert.equal(engine.budgetInFlightCount("c-latch"), 1);
    engine.recordUsage(p, "unit", { receipt: { receiptId: "t1", path: "unit", nodeId: "u1", attemptId: "a1", buckets: B({ uncachedInput: 700 }) } });
    assert.ok(!p.budget.softExceededAt);
    engine.recordUsage(p, "unit", { receipt: { receiptId: "t2", path: "unit", nodeId: "u1", attemptId: "a1", buckets: B({ uncachedInput: 500 }) } });
    assert.equal(p.budget.trippedAt, null, "token 越线不置硬 latch");
    assert.ok(p.budget.softExceededAt, "累计后立即写软超限基线");
    assert.equal(p.budget.softOverrunTokens, 200);
    assert.equal(p.status, "running");
    engine.endBudgetAttempt(p, token, { drain: true });
    assert.equal(p.status, "running", "token 软超限后继续运行");
    assert.equal(p.blocked, undefined);
    assert.equal(p.receipts.totals.grossTokens, 1200);
    assert.equal(store.listEntries("c-latch").filter((e) => e.kind === "campaign.budget.exceeded").length, 0);
    assert.equal(store.listEntries("c-latch").filter((e) => e.kind === "campaign.budget.soft_exceeded").length, 1);
    const human = { kind: "human", trust: "verified", id: "owner" };
    // 无关 agent 被拒；缺 reason 被拒
    const denied = engine.adjustBudget("c-latch", { maxTotalTokens: 5000, reason: "x" }, { actor: { kind: "agent" } });
    assert.equal(denied.ok, false);
    assert.equal(denied.code, "projectOwner_only");
    assert.equal(denied.status, 403);
    const noReason = engine.adjustBudget("c-latch", { maxTotalTokens: 5000, reason: "  " }, { actor: human });
    assert.equal(noReason.ok, false);
    const activeBefore = activeWallMs(p.budget, clock.now());
    // 设置到等于已耗仍越线（>=）→ 软超限，不阻断
    const equal = engine.adjustBudget("c-latch", { maxTotalTokens: 1200, reason: "调到等于已耗" }, { actor: human });
    assert.equal(equal.ok, true, JSON.stringify(equal));
    assert.equal(equal.budget.status, "soft_exceeded");
    const r = engine.adjustBudget("c-latch", { maxTotalTokens: 5000, reason: "人类确认调整到5000" }, { actor: human });
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.equal(r.kind, "campaign.budget.extended");
    assert.equal(r.unblocked, false, "没有 blocked 就不需要 unblock");
    assert.equal(store.getCampaign("c-latch").budget.maxTotalTokens, 5000);
    assert.equal(store.getCampaign("c-latch").budget.maxWallMs, 86_400_000, "省略维度保原值");
    assert.equal(store.getCampaign("c-latch").budget.trippedAt, null);
    assert.equal(store.getCampaign("c-latch").receipts.totals.grossTokens, 1200, "不清计数");
    assert.ok(store.getCampaign("c-latch").budget.activeMs >= activeBefore, "不移起点/不清 activeMs");
    assert.ok(store.listEntries("c-latch").some((e) => e.kind === "campaign.budget.extended" && e.payload.reason === "人类确认调整到5000"));
    assert.equal(store.getCampaign("c-latch").budget.softExceededAt, null, "提高上限后软超限基线清除；等于新上限的重设再越线曾各提醒一次");
    assert.equal(store.listEntries("c-latch").filter((e) => e.kind === "campaign.budget.soft_exceeded").length, 2);
    // 降低到低于已耗不需 confirmLower，立刻重新软超限但继续 running
    const lowNo = engine.adjustBudget("c-latch", { maxTotalTokens: 1000, reason: "降到低于已耗" }, { actor: human });
    assert.equal(lowNo.ok, true, JSON.stringify(lowNo));
    assert.equal(lowNo.kind, "campaign.budget.lowered");
    assert.equal(lowNo.budget.status, "soft_exceeded");
    assert.equal(store.getCampaign("c-latch").status, "running");
    const lowOk = engine.adjustBudget("c-latch", { maxTotalTokens: 2000, reason: "降额但未低于已耗" }, { actor: human });
    assert.equal(lowOk.ok, true, JSON.stringify(lowOk));
    assert.equal(lowOk.kind, "campaign.budget.extended", "从降额后的 1000 提高到 2000 属 extended");
    assert.equal(lowOk.budget.status, "ok");
  } finally { cleanup(); }
});

test("W70-3 paused/其他 block 不被预算 drain 覆盖；旧 campaign budget_not_enabled；terminal 拒", async () => {
  const { cleanup, engine, store } = await makeBudgetEngine();
  try {
    const human = { kind: "human", trust: "verified" };
    const p = simpleCampaign({ id: "c-paused", receipts: createReceiptProjection(), createdAt: new Date(T0).toISOString() });
    p.budget = { ...freezeBudget([{}], { maxTotalTokens: 10, maxWallMs: 1000 }).budget, source: "explicit" };
    p.budget.activeMs = 5000; p.budget.activeSince = null;
    engine.persist(p, "campaign.created", {});
    p.status = "paused";
    p.pause = { by: "human" };
    store.saveCampaign(p);
    expectReceipt(p.receipts, { key: "unit:u1:a1", path: "unit", nodeId: "u1", attemptId: "a1" });
    engine.recordUsage(p, "unit", { receipt: { receiptId: "big", path: "unit", nodeId: "u1", attemptId: "a1", buckets: B({ output: 100 }) } });
    assert.ok(p.budget.trippedAt, "activeMs 已越 maxWallMs 硬墙");
    assert.ok(p.budget.softExceededAt, "token 同时超软上限只写软信号");
    engine.drainBudgetLatch(p);
    assert.equal(p.status, "paused");
    assert.equal(p.blocked, undefined);
    // 其他 block 不被覆盖
    const q = simpleCampaign({ id: "c-otherblock", receipts: createReceiptProjection(), createdAt: new Date(T0).toISOString() });
    q.budget = { ...freezeBudget([{}], { maxTotalTokens: 10, maxWallMs: 1000 }).budget, source: "explicit" };
    q.budget.activeMs = 5000; q.budget.activeSince = null;
    engine.persist(q, "campaign.created", {});
    q.status = "blocked"; q.blocked = { code: "node_failed", category: "awaiting_human", nextAction: "human" };
    store.saveCampaign(q);
    expectReceipt(q.receipts, { key: "unit:u2:a2", path: "unit", nodeId: "u2", attemptId: "a2" });
    engine.recordUsage(q, "unit", { receipt: { receiptId: "big2", path: "unit", nodeId: "u2", attemptId: "a2", buckets: B({ output: 99 }) } });
    assert.ok(q.budget.trippedAt);
    engine.drainBudgetLatch(q);
    assert.equal(q.blocked.code, "node_failed");
    // 旧无预算 campaign
    const legacy = { id: "c-old", status: "blocked", blocked: { code: "x" } };
    store.saveCampaign(legacy);
    const adj = engine.adjustBudget("c-old", { maxTotalTokens: 5000, reason: "x" }, { actor: human });
    assert.equal(adj.ok, false);
    assert.equal(adj.code, "budget_not_enabled");
    // terminal 拒
    p.status = "completed"; p.budget.trippedAt = null; store.saveCampaign(p);
    const t = engine.adjustBudget("c-paused", { maxTotalTokens: 5000, reason: "x" }, { actor: human });
    assert.equal(t.ok, false);
    assert.equal(t.code, "campaign_terminal");
    // archived 先解档
    p.status = "blocked"; p.blocked = { code: "budget_exceeded" }; p.archivedAt = new Date(T0).toISOString(); store.saveCampaign(p);
    const a = engine.adjustBudget("c-paused", { maxTotalTokens: 5000, reason: "x" }, { actor: human });
    assert.equal(a.ok, false);
    assert.equal(a.code, "campaign_archived");
  } finally { cleanup(); }
});

test("W70-3 自动修复/重试不重算 budgetN；全部节点消耗累计；trip 文案含已耗/上限/unknown/active/触发维度/建议档位", async () => {
  const { cleanup, clock, engine, store } = await makeBudgetEngine();
  try {
    const p = simpleCampaign({ id: "c-report", receipts: createReceiptProjection(), createdAt: new Date(T0).toISOString() });
    p.budget = { ...freezeBudget([{}], { maxTotalTokens: 1000, maxWallMs: 100_000 }).budget, source: "explicit" };
    engine.persist(p, "campaign.created", {});
    expectReceipt(p.receipts, { key: "unit:u1:a1", path: "unit", nodeId: "u1", attemptId: "a1" });
    expectReceipt(p.receipts, { key: "verify:v1:a1", path: "verify", nodeId: "v1", attemptId: "a1" });
    expectReceipt(p.receipts, { key: "retry:r1:a1", path: "retry", nodeId: "r1", attemptId: "a1" });
    engine.recordUsage(p, "unit", { receipt: { receiptId: "a", path: "unit", nodeId: "u1", attemptId: "a1", buckets: B({ uncachedInput: 900 }) } });
    engine.recordUsage(p, "verify", { receipt: { receiptId: "b", path: "verify", nodeId: "v1", attemptId: "a1", buckets: B({ output: 200 }) } });
    engine.recordUsage(p, "unit", { receipt: { receiptId: "c", path: "retry", nodeId: "r1", attemptId: "a1", buckets: B({ output: 0 }) } });
    assert.equal(p.budget.budgetN, 1, "重试不重算");
    assert.equal(p.budget.maxTotalTokens, 1000);
    const s = budgetSummary(p, clock.now());
    assert.equal(s.spent.tokens, 1100);
    assert.equal(s.status, "soft_exceeded");
    assert.deepEqual(s.triggerDims.sort(), ["tokens"]);
    const { budgetTripReport } = await import("../lib/budget.js");
    const text = budgetTripReport(p, clock.now());
    assert.match(text, /1100/);
    assert.match(text, /1000/);
    assert.match(text, /unknown/);
    assert.match(text, /active/i);
    assert.match(text, /token/);
    assert.ok(s.suggestions.tokens.length === 3 && s.suggestions.wall.length === 3);
    // 账本 warning 不会重复：900 越 80% 写一次 tokens warning；verify 后越线只写一次软超限；再记 c 不再重复
    const evs = store.listEntries("c-report").filter((e) => e.kind === "campaign.budget.warning" || e.kind === "campaign.budget.soft_exceeded");
    assert.equal(evs.filter((e) => e.kind === "campaign.budget.warning").length, 1);
    assert.equal(evs.filter((e) => e.kind === "campaign.budget.soft_exceeded").length, 1);
    assert.equal(store.listEntries("c-report").filter((e) => e.kind === "campaign.budget.exceeded").length, 0);
  } finally { cleanup(); }
});

test("W70-3 TurnTracker 收据收集：流式 chunk 与聚合 assistant/message 同 callId 只留一份；失败/取消事件也收；无稳定身份仅作 unknown 来源", () => {
  const t = new TurnTracker();
  const sid = { id: "sess-1" };
  // 流式两条 chunk（同 callId）+ 同 callId 的聚合消息 → 只一条收据，流式优先
  t.observe(sid, { type: "llm/stream/usage", seq: 1, data: { callId: "call-1", usage: B({ uncachedInput: 10, cacheRead: 20, cacheWrite: 5, output: 3 }) } });
  t.observe(sid, { type: "llm/stream/usage", seq: 2, data: { callId: "call-1", usage: B({ uncachedInput: 10, cacheRead: 20, cacheWrite: 5, output: 6 }) } });
  t.observe(sid, { type: "assistant/message", seq: 3, data: { callId: "call-1", usage: B({ uncachedInput: 99, output: 99 }) } });
  const list = t.getReceipts("sess-1");
  assert.equal(list.length, 1);
  assert.equal(list[0].receiptId, "host:sess-1:call:call-1");
  assert.equal(list[0].buckets.output, 6);
  // assistant/attempt 失败/取消也保留
  t.observe(sid, { type: "assistant/attempt", seq: 4, data: { callId: "call-2", status: "failed", usage: B({ output: 1 }) } });
  t.observe(sid, { type: "assistant/message", seq: 5, data: { id: "msg-9", usage: B({ uncachedInput: 4, output: 2 }) } });
  const all = t.getReceipts("sess-1");
  assert.equal(all.length, 3);
  const ids = all.map((r) => r.receiptId).sort();
  assert.ok(ids.includes("host:sess-1:call:call-2"));
  assert.ok(ids.some((id) => id.startsWith("host:sess-1:")));
  // 规范化后四桶可入账
  for (const r of all) {
    const n = normalizeReceipt(r, { campaignId: "c", stage: "unit", nodeId: "u1", attemptId: "a1" });
    assert.equal(n.ok, true);
  }
});

const REAL_HOST_USAGE = Object.freeze({ inputTokens: 22371, outputTokens: 188, cacheReadTokens: 18048, totalTokens: 40607 });
const REAL_HOST_USAGE_2 = Object.freeze({ inputTokens: 22374, outputTokens: 207, cacheReadTokens: 16384, totalTokens: 38965 });
const REAL_HOST_BUCKETS = Object.freeze({ uncachedInput: 22371, cacheRead: 18048, cacheWrite: 0, output: 188 });
const REAL_HOST_BUCKETS_2 = Object.freeze({ uncachedInput: 22374, cacheRead: 16384, cacheWrite: 0, output: 207 });

test("W70-3 D1 回归：真实宿主 usage 形状经 extract/normalize/TurnTracker 统一为四桶，gross=40607 且 inputTokens 不双计", () => {
  const ctx = { campaignId: "c", stage: "unit", nodeId: "u1", attemptId: "a1" };
  const extracted = extractUsageReceipt("sess-real", { type: "assistant/message", seq: 18, data: { usage: REAL_HOST_USAGE } });
  assert.equal(extracted.known, true);
  assert.deepEqual(extracted.buckets, REAL_HOST_BUCKETS);
  const fromExtract = normalizeReceipt(extracted, ctx);
  assert.equal(fromExtract.ok, true);
  assert.equal(fromExtract.receipt.known, true);
  assert.deepEqual(fromExtract.receipt.buckets, REAL_HOST_BUCKETS);
  assert.equal(fromExtract.receipt.grossTokens, 40607, "uncachedInput+cacheRead+cacheWrite+output=40607");

  const t = new TurnTracker();
  const sid = { id: "sess-real" };
  // 真实宿主 assistant/message（无稳定 callId 时用 seq 身份）。
  t.observe(sid, { type: "assistant/message", seq: 18, data: { usage: REAL_HOST_USAGE } });
  // 另两轮真实宿主形状分别从流式与 attempt 路径进入，必须同一口径。
  t.observe(sid, { type: "llm/stream/usage", seq: 19, data: { callId: "call-stream-real", usage: REAL_HOST_USAGE_2 } });
  t.observe(sid, { type: "assistant/attempt", seq: 20, data: { callId: "call-attempt-real", usage: REAL_HOST_USAGE } });
  // 已是规范四桶的收据原样保留；同 callId 后到的 assistant/message 不覆盖流式来源。
  t.observe(sid, { type: "llm/stream/usage", seq: 21, data: { callId: "call-canonical", usage: B({ uncachedInput: 10, cacheRead: 20, cacheWrite: 5, output: 3 }) } });
  t.observe(sid, { type: "assistant/message", seq: 22, data: { callId: "call-canonical", usage: REAL_HOST_USAGE } });

  const receipts = t.getReceipts("sess-real");
  assert.equal(receipts.length, 4, "同 callId 的 stream/message 去重；其余 4 次调用各一条");
  const byId = new Map(receipts.map((r) => [r.receiptId, r]));
  const message = byId.get("host:sess-real:message:seq:18");
  assert.equal(message.known, true);
  assert.deepEqual(message.buckets, REAL_HOST_BUCKETS);
  assert.equal(message.rawBuckets.inputTokens, 22371, "rawBuckets 保留宿主原始字段供诊断");
  assert.equal(message.rawBuckets.totalTokens, 40607);
  const fromMessage = normalizeReceipt(message, ctx);
  assert.equal(fromMessage.receipt.known, true);
  assert.deepEqual(fromMessage.receipt.buckets, REAL_HOST_BUCKETS);
  assert.equal(fromMessage.receipt.grossTokens, 40607);
  assert.equal(fromMessage.receipt.grossTokens, message.buckets.uncachedInput + message.buckets.cacheRead + message.buckets.cacheWrite + message.buckets.output, "不把 inputTokens 再当总额加一遍");

  const stream = byId.get("host:sess-real:call:call-stream-real");
  assert.equal(stream.known, true);
  assert.deepEqual(stream.buckets, REAL_HOST_BUCKETS_2);
  assert.equal(normalizeReceipt(stream, ctx).receipt.grossTokens, 38965);

  const attempt = byId.get("host:sess-real:call:call-attempt-real");
  assert.equal(attempt.known, true);
  assert.deepEqual(attempt.buckets, REAL_HOST_BUCKETS);
  assert.equal(normalizeReceipt(attempt, ctx).receipt.grossTokens, 40607);

  const canonical = byId.get("host:sess-real:call:call-canonical");
  assert.equal(canonical.known, true);
  assert.deepEqual(canonical.buckets, B({ uncachedInput: 10, cacheRead: 20, cacheWrite: 5, output: 3 }), "规范四桶不被宿主字段映射破坏");
  assert.equal(normalizeReceipt(canonical, ctx).receipt.grossTokens, 38);

  // 真缺桶/非法字段仍 unknown：不补零、不伪造 known。
  const partial = new TurnTracker();
  partial.observe({ id: "sess-partial" }, { type: "assistant/attempt", seq: 1, data: { callId: "partial-canonical", usage: { uncachedInput: 10, output: 2 } } });
  partial.observe({ id: "sess-partial" }, { type: "assistant/message", seq: 2, data: { usage: { inputTokens: 10, cacheReadTokens: 3 } } });
  partial.observe({ id: "sess-partial" }, { type: "llm/stream/usage", seq: 3, data: { callId: "bad-cache", usage: { inputTokens: 10, outputTokens: 2, cacheReadTokens: -1 } } });
  const partialReceipts = partial.getReceipts("sess-partial");
  assert.equal(partialReceipts.length, 3);
  for (const receipt of partialReceipts) {
    assert.equal(receipt.known, false, `缺桶/非法字段不得 known：${receipt.receiptId}`);
    const normalized = normalizeReceipt(receipt, ctx);
    assert.equal(normalized.ok, true);
    assert.equal(normalized.receipt.known, false);
    assert.equal(normalized.receipt.grossTokens, null);
    assert.equal(normalized.receipt.reason, "missing_bucket");
  }
  // canonical 适配层对真正未知的 usage 用“全零占位四桶 + known:false”表达；四桶齐全也不得洗成 known 0。
  const unknownExtract = extractUsageReceipt("sess-unknown", { type: "assistant/message", seq: 1, data: { usage: { inputTokens: 10 } } });
  assert.equal(unknownExtract.known, false);
  assert.deepEqual(unknownExtract.buckets, { uncachedInput: 0, cacheRead: 0, cacheWrite: 0, output: 0 });
  const unknownNormalized = normalizeReceipt(unknownExtract, ctx);
  assert.equal(unknownNormalized.ok, true);
  assert.equal(unknownNormalized.receipt.known, false);
  assert.equal(unknownNormalized.receipt.grossTokens, null);
  assert.equal(unknownNormalized.receipt.buckets, null);
  assert.equal(unknownNormalized.receipt.reason, "usage_invalid");
  const explicitUnknown = normalizeReceipt({ receiptId: "host:x:call:y", known: false, buckets: B({ uncachedInput: 10, output: 2 }), reason: "partial_lineage" }, ctx);
  assert.equal(explicitUnknown.receipt.known, false, "显式 known:false 优先于四桶齐全");
  assert.equal(explicitUnknown.receipt.grossTokens, null);
  assert.equal(explicitUnknown.receipt.reason, "partial_lineage");
});

test("W87 D1 端到端：真实宿主形状收据越 token 软上限 → warning/soft_exceeded，继续完成、无 blocked/P0，只提醒本项目负责人", async () => {
  const { cleanup, clock, store } = await makeBudgetEngine();
  try {
    const tracker = new TurnTracker();
    const observed = [];
    const runner = makeRunner({
      teamOutcome: ({ node, outcome }) => {
        if (node.kind !== "unit") return {};
        const sid = outcome.sessionId;
        // 与真实 Runner 的 TurnTracker 监听同一入口：llm/stream/usage 与 assistant/message 都进 collectReceipt。
        tracker.observe({ id: sid }, { type: "llm/stream/usage", seq: 17, data: { callId: "call-real-1", usage: REAL_HOST_USAGE } });
        tracker.observe({ id: sid }, { type: "assistant/message", seq: 18, data: { callId: "call-real-1", message: { id: "msg-real-1" }, usage: REAL_HOST_USAGE } });
        const receipts = tracker.getReceipts(sid);
        observed.push(...receipts);
        return { receipts };
      },
    });
    const engine2 = new ClusterEngine(fakeCtx(), {
      store, runner,
      config: { modelCatalog: MODEL_CATALOG, now: () => new Date(T0 + 1000), deferSupervisorStart: true, supervisorIntervalMs: 86_400_000 },
      logger: () => {},
    });
    await engine2.init();
    const req = baseRequest({ plan: { units: [{ title: "唯一单元", prompt: "读 a 给结论" }], verify: true, budget: { maxTotalTokens: 1, maxWallMs: 86_400_000 } } });
    const started = await engine2.startCampaign(req);
    assert.equal(started.ok, true, JSON.stringify(started.errors));
    const id = started.campaign.id;
    await settle(engine2, id, { timeoutMs: 5000 });
    const full = store.getCampaign(id);
    assert.equal(full.status, "completed", JSON.stringify(full.blocked));
    assert.equal(full.blocked, null, "token 软超限不得置 blocked");

    assert.equal(observed.length, 1, "同 callId 的流式与聚合消息只留一条收据");
    assert.equal(observed[0].known, true);
    assert.deepEqual(observed[0].buckets, REAL_HOST_BUCKETS);
    assert.equal(full.receipts.totals.calls, 2, "执行单元 + 独立 verify 各一条收据");
    assert.equal(full.receipts.totals.known, 1);
    assert.equal(full.receipts.totals.unknown, 1, "fake-runner 的 verify 只有 legacy usage（无 host receiptId），不得虚构 known 桶");
    assert.equal(full.receipts.totals.grossTokens, 40607, "真实收据毛耗=40607（不双计为 58655/81214）");
    assert.deepEqual(full.receipts.totals.buckets, REAL_HOST_BUCKETS);

    const summary = budgetSummary(full, clock.now());
    assert.equal(summary.status, "soft_exceeded");
    assert.equal(summary.spent.tokens, 40607);
    assert.deepEqual(summary.spent.buckets, REAL_HOST_BUCKETS);
    assert.equal(summary.spent.knownReceipts, 1);
    assert.equal(summary.spent.unknownReceipts, 1);
    assert.equal(summary.limits.maxTotalTokens, 1);
    assert.deepEqual(summary.triggerDims, ["tokens"]);

    const entries = store.listEntries(id);
    const warnings = entries.filter((e) => e.kind === "campaign.budget.warning");
    const exceeded = entries.filter((e) => e.kind === "campaign.budget.exceeded");
    const soft = entries.filter((e) => e.kind === "campaign.budget.soft_exceeded");
    assert.equal(warnings.length, 1, "越 80% 阈值写一次 token warning");
    assert.equal(exceeded.length, 0, "token 软超限不得写硬 exceeded");
    assert.equal(soft.length, 1, "越线写一次 soft_exceeded");
    assert.equal(soft[0].payload.overrunTokens, 40606);
    assert.equal(soft[0].payload.spentAtTrip.tokens, 40607);
    assert.equal(soft[0].payload.limit, 1);
    const usageReceipts = entries.filter((e) => e.kind === "usage.receipt");
    assert.equal(usageReceipts.length, 2, "执行单元 host 收据 + verify legacy 收据");
    const ledgerReceipt = usageReceipts[0].payload.receipt;
    assert.equal(ledgerReceipt.known, true);
    assert.equal(ledgerReceipt.grossTokens, 40607);
    assert.deepEqual(ledgerReceipt.buckets, REAL_HOST_BUCKETS);
    assert.equal(ledgerReceipt.receiptId, `host:${observed[0].receiptId.split(":")[1]}:call:call-real-1`);

    const p0 = (full.reports || []).filter((r) => r.kind === "p0" && r.blockedCode === "budget_exceeded");
    assert.equal(p0.length, 0, "token 软超限不得产生 P0");
    const softReports = (full.reports || []).filter((r) => r.kind === "digest" && r.budgetSoftExceeded);
    assert.equal(softReports.length, 1, "只给本项目负责人的 inbox digest 一次");
    assert.equal(softReports[0].deliveryState, "inbox");
    assert.match(softReports[0].text, /软超预算·继续中/);
    assert.match(softReports[0].text, /40607/);
  } finally { cleanup(); }
});

/**
 * W70-3 D1b：模拟真实 NodeRunner.finalizeTeamAttempt 的预算输出形状（lead host 收据 + 成员 team 收据），
 * 并用生产选择函数 selectTeamUsageReceipts 生成 outcome.usageReceipts，确保 e2e 覆盖“lead 不双计、成员不丢”。
 */
function fakeTeamBudgetOutcome({ campaign, node, outcome, memberReceipts }) {
  const leadSid = outcome.sessionId;
  const leadTracker = new TurnTracker();
  leadTracker.observe({ id: leadSid }, {
    type: "assistant/message",
    seq: 1,
    data: { callId: "call-team-lead", message: { id: "msg-team-lead" }, usage: REAL_HOST_USAGE },
  });
  const hostReceipts = leadTracker.getReceipts(leadSid);
  const leadUsageReceipt = extractUsageReceipt(leadSid, {
    type: "assistant/message",
    seq: 1,
    data: { callId: "call-team-lead", message: { id: "msg-team-lead" }, usage: REAL_HOST_USAGE },
  });
  assert.equal(leadUsageReceipt.known, true);
  const teamReceipts = [leadUsageReceipt, ...memberReceipts];
  const sum = (key) => teamReceipts.reduce((n, r) => n + (r.known === true ? r.buckets[key] : 0), 0);
  const buckets = {
    uncachedInput: sum("uncachedInput"), cacheRead: sum("cacheRead"), cacheWrite: sum("cacheWrite"), output: sum("output"),
  };
  const knownCount = teamReceipts.filter((r) => r.known === true).length;
  const teamUsage = {
    known: knownCount === teamReceipts.length,
    buckets,
    receiptCount: teamReceipts.length,
    knownCount,
    unknownCount: teamReceipts.length - knownCount,
    receipts: teamReceipts,
  };
  const team = {
    id: `team-${node.id}`, campaignId: campaign.id, nodeId: node.id, unitId: node.unitId, leadSessionId: leadSid,
    teamSize: memberReceipts.length + 1, status: "completed", closeReason: "completed", violations: [], rejected: [],
    members: memberReceipts.map((r, i) => ({
      subagentId: r.sessionId, label: r.sessionId, order: i + 1, activity: "inactive",
      tokens: { input: 0, output: 0, cached: 0 },
    })),
    tokens: { input: 0, output: 0, cached: 0 }, leadTokens: { input: 0, output: 0, cached: 0 },
    memberTokens: { input: 0, output: 0, cached: 0 }, usage: teamUsage,
  };
  // 生产同一选择函数：lead 的 usage:<leadSid>:1 收据被排除（由 host 收据覆盖），成员收据保留。
  const usageReceipts = selectTeamUsageReceipts(team, { leadSessionId: leadSid, hostReceipts });
  return { receipts: hostReceipts, usageReceipts, team, usage: teamUsage };
}

test("W70-3 D1b selectTeamUsageReceipts：成员收据全保留（含未知）、按 receiptId 去重、lead 仅无 host 收据时回退", () => {
  const lead = { receiptId: "usage:s1:1", sessionId: "s1", known: true, buckets: B({ uncachedInput: 10, output: 2 }) };
  const member = { receiptId: "usage:m1:1", sessionId: "m1", known: true, buckets: B({ uncachedInput: 20, output: 3 }) };
  const unknown = { receiptId: "usage:m2:1", sessionId: "m2", known: false, buckets: B({}), reason: "usage_invalid" };
  const team = {
    members: [{ subagentId: "m1" }, { subagentId: "m2" }],
    usage: { receipts: [lead, member, unknown, { ...member }] },
  };
  // 有 host 收据：lead 的 usage: 收据被排除（host 收据覆盖），成员保留且重复 receiptId 只取一次。
  const withHost = selectTeamUsageReceipts(team, { leadSessionId: "s1", hostReceipts: [{ receiptId: "host:s1:call:c1" }] });
  assert.deepEqual(withHost.map((r) => r.receiptId), ["usage:m1:1", "usage:m2:1"]);
  assert.equal(withHost[1].known, false, "未知成员收据保留，不伪造 known");
  // 无 host 收据（例如 lead 没有可观察事件）：回退交 lead 的 team usage 收据，避免漏计。
  const noHost = selectTeamUsageReceipts(team, { leadSessionId: "s1", hostReceipts: [] });
  assert.deepEqual(noHost.map((r) => r.receiptId), ["usage:s1:1", "usage:m1:1", "usage:m2:1"]);
  // 只选成员会话；不相关 session 的收据不混入。
  assert.equal(withHost.some((r) => r.sessionId === "s1"), false);
});

test("W87 D1b 端到端：团队模式成员收据经 outcome.usageReceipts 入预算账本，maxTotalTokens=1 只软超限不阻断且 lead 不双计", async () => {
  const { cleanup, clock, store } = await makeBudgetEngine();
  try {
    const memberReceipt = extractUsageReceipt("member-1", {
      type: "assistant/message",
      seq: 1,
      data: { callId: "call-team-member-1", message: { id: "msg-team-member-1" }, usage: REAL_HOST_USAGE_2 },
    });
    assert.equal(memberReceipt.known, true);
    const runner = makeRunner({
      teamOutcome: (args) => (args.node.kind === "unit" && args.node.teamRole === "lead"
        ? fakeTeamBudgetOutcome({ ...args, memberReceipts: [memberReceipt] })
        : {}),
    });
    const engine2 = new ClusterEngine(fakeCtx(), {
      store, runner,
      config: { modelCatalog: MODEL_CATALOG, now: () => new Date(T0 + 1000), deferSupervisorStart: true, supervisorIntervalMs: 86_400_000 },
      logger: () => {},
    });
    await engine2.init();
    const req = baseRequest({
      plan: {
        units: [{ title: "团队唯一单元", prompt: "受管团队读 a 给结论", role: "lead", teamSize: 1 }],
        verify: true,
        budget: { maxTotalTokens: 1, maxWallMs: 86_400_000 },
      },
    });
    const started = await engine2.startCampaign(req);
    assert.equal(started.ok, true, JSON.stringify(started.errors));
    const id = started.campaign.id;
    await settle(engine2, id, { timeoutMs: 5000 });
    const full = store.getCampaign(id);
    assert.equal(full.status, "completed", JSON.stringify(full.blocked));
    assert.equal(full.blocked, null);

    // 三条收据：lead host 收据 + 成员 usage 收据 + fake-runner verify 的 legacy 收据（无 host receiptId → unknown，不计 gross）。
    assert.equal(full.receipts.totals.calls, 3);
    assert.equal(full.receipts.totals.known, 2);
    assert.equal(full.receipts.totals.unknown, 1, "verify legacy receipt 不得伪造成 known/桶");
    assert.equal(full.receipts.totals.grossTokens, 40607 + 38965, "团队毛耗=lead 40607+成员 38965，不因 lead usage 收据双计");
    assert.deepEqual(full.receipts.totals.buckets, {
      uncachedInput: 22371 + 22374, cacheRead: 18048 + 16384, cacheWrite: 0, output: 188 + 207,
    });
    const summary = budgetSummary(full, clock.now());
    assert.equal(summary.status, "soft_exceeded");
    assert.equal(summary.spent.tokens, 40607 + 38965);
    assert.equal(summary.spent.knownReceipts, 2);
    assert.equal(summary.spent.unknownReceipts, 1);
    assert.deepEqual(summary.triggerDims, ["tokens"]);

    const entries = store.listEntries(id);
    assert.equal(entries.filter((e) => e.kind === "campaign.budget.warning").length, 1);
    assert.equal(entries.filter((e) => e.kind === "campaign.budget.exceeded").length, 0);
    assert.equal(entries.filter((e) => e.kind === "campaign.budget.soft_exceeded").length, 1);
    const usageEntries = entries.filter((e) => e.kind === "usage.receipt");
    assert.equal(usageEntries.length, 3);
    const ids = usageEntries.map((e) => e.payload.receipt.receiptId).sort();
    const leadSid = full.nodes.find((n) => n.id === "u1").sessionId;
    assert.equal(ids[0], `host:${leadSid}:call:call-team-lead`);
    assert.ok(ids.includes("usage:member-1:1"), "成员收据保留");
    assert.equal(ids.filter((rid) => rid.startsWith("legacy:")).length, 1, "独立 verify 的 legacy 收据");
    assert.equal(ids.some((rid) => rid.startsWith(`usage:${leadSid}:`)), false, "lead usage: 收据不得入账（与 host 收据双计）");
    const p0 = (full.reports || []).filter((r) => r.kind === "p0" && r.blockedCode === "budget_exceeded");
    assert.equal(p0.length, 0, "token 软超限不得产生 P0");
    const softReports = (full.reports || []).filter((r) => r.kind === "digest" && r.budgetSoftExceeded);
    assert.equal(softReports.length, 1, "团队超 token 软限只提醒本项目负责人一次");
    assert.match(softReports[0].text, /40607/, "软超限报告记录首次触发的时点快照（lead 收据先到），后续实时累计另见 summary");
    assert.equal(summary.softExceeded.spentAtTrip.tokens, 40607);
    assert.equal(summary.softExceeded.liveSpentTokens, 40607 + 38965, "实时累计与触限快照分字段且值不同");
  } finally { cleanup(); }
});

test("W70-3 D1b 端到端：团队部分成员收据未知 → 仍入账为 unknown（不伪造 known/不虚增 gross），已知成员与 lead 正常计入", async () => {
  const { cleanup, clock, store } = await makeBudgetEngine();
  try {
    const memberKnown = extractUsageReceipt("member-1", {
      type: "assistant/message",
      seq: 1,
      data: { callId: "call-team-member-1", message: { id: "msg-team-member-1" }, usage: REAL_HOST_USAGE_2 },
    });
    const memberUnknown = extractUsageReceipt("member-2", {
      type: "assistant/message",
      seq: 1,
      data: { message: { id: "msg-team-member-2" }, usage: { inputTokens: 10 } },
    });
    assert.equal(memberKnown.known, true);
    assert.equal(memberUnknown.known, false);
    assert.equal(memberUnknown.receiptId, "usage:member-2:1");
    const runner = makeRunner({
      teamOutcome: (args) => (args.node.kind === "unit" && args.node.teamRole === "lead"
        ? fakeTeamBudgetOutcome({ ...args, memberReceipts: [memberKnown, memberUnknown] })
        : {}),
    });
    const engine2 = new ClusterEngine(fakeCtx(), {
      store, runner,
      config: { modelCatalog: MODEL_CATALOG, now: () => new Date(T0 + 1000), deferSupervisorStart: true, supervisorIntervalMs: 86_400_000 },
      logger: () => {},
    });
    await engine2.init();
    const req = baseRequest({
      capacity: { execute: 4, integrate: 4, verify: 4, tool: 4 },
      plan: {
        units: [{ title: "团队唯一单元", prompt: "受管团队读 a 给结论", role: "lead", teamSize: 2 }],
        verify: true,
        budget: { maxTotalTokens: 1, maxWallMs: 86_400_000 },
      },
    });
    const started = await engine2.startCampaign(req);
    assert.equal(started.ok, true, JSON.stringify(started.errors));
    const id = started.campaign.id;
    await settle(engine2, id, { timeoutMs: 5000 });
    const full = store.getCampaign(id);
    assert.equal(full.status, "completed", JSON.stringify(full.blocked));
    assert.equal(full.blocked, null);
    // lead host + 成员 known + 成员 unknown + verify legacy = 4 条；unknown 不计 gross。
    assert.equal(full.receipts.totals.calls, 4);
    assert.equal(full.receipts.totals.known, 2);
    assert.equal(full.receipts.totals.unknown, 2, "成员 unknown + verify legacy 各一条 unknown");
    assert.equal(full.receipts.totals.grossTokens, 40607 + 38965, "unknown 成员/verify 收据不得虚增 gross");
    const summary = budgetSummary(full, clock.now());
    assert.equal(summary.spent.tokens, 40607 + 38965);
    assert.equal(summary.spent.knownReceipts, 2);
    assert.equal(summary.spent.unknownReceipts, 2);
    assert.equal(summary.coverage.reliable, false);
    assert.equal(store.listEntries(id).filter((e) => e.kind === "campaign.budget.exceeded").length, 0);
    const usageEntries = store.listEntries(id).filter((e) => e.kind === "usage.receipt");
    assert.equal(usageEntries.length, 4);
    const unknownLedger = usageEntries.map((e) => e.payload.receipt).find((r) => r.receiptId === "usage:member-2:1");
    assert.ok(unknownLedger, "unknown 成员收据也必须进入账本（不可丢弃）");
    assert.equal(unknownLedger.known, false);
    assert.equal(unknownLedger.grossTokens, null, "unknown ≠ 0：不得被洗成 known 0");
    assert.equal(unknownLedger.buckets, null);
  } finally { cleanup(); }
});

test("W70-3 P2 回归：DSH 0.4 data.usage 形状在 extractUsageReceipt 与 TurnTracker 中均为 known", () => {
  const ctx = { campaignId: "c", stage: "unit", nodeId: "u1", attemptId: "a1" };
  const usageEvent = (seq, usage) => ({ type: "assistant/message", seq, data: { usage } });
  const extracted = extractUsageReceipt("sess-nested", usageEvent(7, { inputTokens: 11, outputTokens: 3 }));
  assert.equal(extracted.known, true);
  assert.equal(extracted.reason, undefined);
  assert.equal(extracted.receiptId, "usage:sess-nested:7");
  assert.deepEqual(extracted.buckets, B({ uncachedInput: 11, output: 3 }));
  const normalized = normalizeReceipt(extracted, ctx);
  assert.equal(normalized.ok, true);
  assert.equal(normalized.receipt.known, true);
  assert.equal(normalized.receipt.grossTokens, 14);
  assert.deepEqual(normalized.receipt.buckets, B({ uncachedInput: 11, output: 3 }));

  const t = new TurnTracker();
  t.observe({ id: "sess-nested" }, usageEvent(7, { inputTokens: 11, outputTokens: 3 }));
  // 同一 0.4 形状的后续调用。
  t.observe({ id: "sess-nested" }, { type: "assistant/message", seq: 8, data: { usage: REAL_HOST_USAGE } });
  const receipts = t.getReceipts("sess-nested");
  assert.equal(receipts.length, 2);
  const message = receipts.find((r) => r.receiptId === "host:sess-nested:message:seq:7");
  assert.ok(message);
  assert.equal(message.known, true, "collectReceipt 与 extractUsageReceipt 同一读取口径");
  assert.deepEqual(message.buckets, B({ uncachedInput: 11, output: 3 }));
  const legacy = receipts.find((r) => r.receiptId === "host:sess-nested:message:seq:8");
  assert.ok(legacy);
  assert.equal(legacy.known, true);
  assert.deepEqual(legacy.buckets, REAL_HOST_BUCKETS);
  const snap = t.snapshot("sess-nested");
  assert.equal(snap.usageRaw.known, true);
  assert.equal(snap.usageRaw.receiptCount, 2);
  assert.equal(snap.usageRaw.knownCount, 2);
  assert.equal(snap.usageRaw.unknownCount, 0);
  assert.deepEqual(snap.usageRaw.buckets, B({ uncachedInput: 22382, cacheRead: 18048, cacheWrite: 0, output: 191 }));
  assert.equal(snap.usageReceipts.length, 2);
  for (const r of snap.usageReceipts) assert.equal(r.known, true);
});

test("W70-3 P1 回归：usageRaw 明细 64 条有界；溢出追加稳定 known:false marker，raw 桶与真实计数不变且重复事件不双计", () => {
  const ctx = { campaignId: "c", stage: "unit", nodeId: "u1", attemptId: "a1" };
  const t = new TurnTracker();
  const sid = { id: "sess-overflow" };
  for (let seq = 1; seq <= 65; seq += 1) t.observe(sid, { type: "assistant/message", seq, data: { usage: { inputTokens: 10, outputTokens: 1 } } });
  // 已淘汰区（seq65）、窗口内（seq10）与低 seq 重复事件都不得再次累计。
  for (const seq of [65, 10, 1, 65]) t.observe(sid, { type: "assistant/message", seq, data: { usage: { inputTokens: 10, outputTokens: 1 } } });
  const snap = t.snapshot("sess-overflow");
  assert.equal(snap.usageRaw.receiptCount, 65);
  assert.equal(snap.usageRaw.knownCount, 65);
  assert.equal(snap.usageRaw.unknownCount, 0);
  assert.equal(snap.usageRaw.dropped, 1);
  assert.equal(snap.usageRaw.known, false, "明细截断即 fail-closed");
  assert.deepEqual(snap.usageRaw.buckets, B({ uncachedInput: 650, output: 65 }), "raw 桶保留全部 65 次真实调用");
  assert.equal(snap.usageReceipts.length, 65, "64 明细 + 1 marker，marker 不占 64 明细上限");
  assert.deepEqual(snap.usageReceipts.slice(0, 64).map((r) => r.seq), Array.from({ length: 64 }, (_, i) => i + 1));
  const marker = snap.usageReceipts[64];
  assert.equal(marker.receiptId, "usage:sess-overflow:overflow");
  assert.equal(marker.sessionId, "sess-overflow");
  assert.equal(marker.seq, null);
  assert.equal(marker.source, "usage:overflow");
  assert.equal(marker.known, false);
  assert.equal(marker.reason, "receipt_window_truncated");
  assert.equal(marker.dropped, 1);
  assert.deepEqual(marker.buckets, B({}));
  const normalized = normalizeReceipt(marker, ctx);
  assert.equal(normalized.ok, true, "marker 可通过 normalizeReceipt（id ≤200）");
  assert.equal(normalized.receipt.known, false, "零桶占位不得被洗成 known 0");
  assert.equal(normalized.receipt.grossTokens, null);
  assert.equal(normalized.receipt.buckets, null);
  assert.equal(normalized.receipt.reason, "receipt_window_truncated");
  // 同状态重放（重复 snapshot）稳定：同一 receiptId、同一条、不重复 push。
  const again = t.snapshot("sess-overflow");
  assert.deepEqual(again.usageRaw, snap.usageRaw);
  assert.deepEqual(again.usageReceipts, snap.usageReceipts);
  assert.equal(again.usageReceipts.filter((r) => r.receiptId === "usage:sess-overflow:overflow").length, 1);

  // 长 sessionId：marker receiptId 仍 ≤200 且确定。
  const longId = `sess-${"x".repeat(300)}`;
  const longTracker = new TurnTracker();
  for (let seq = 1; seq <= 65; seq += 1) longTracker.observe({ id: longId }, { type: "assistant/message", seq, data: { usage: { inputTokens: 1, outputTokens: 1 } } });
  const longMarker = longTracker.snapshot(longId).usageReceipts.find((r) => r.source === "usage:overflow");
  assert.ok(longMarker);
  assert.ok(longMarker.receiptId.length <= 200);
  assert.equal(longMarker.receiptId, longTracker.snapshot(longId).usageReceipts.find((r) => r.source === "usage:overflow").receiptId);
  assert.equal(longMarker.sessionId, longId);

  // 无 seq 身份的事件不受 seq 水位影响（不得被误判为重复而静默跳过）。
  const noSeq = new TurnTracker();
  noSeq.observe({ id: "sess-noseq" }, { type: "assistant/message", seq: 5, data: { usage: { inputTokens: 10, outputTokens: 1 } } });
  noSeq.observe({ id: "sess-noseq" }, { type: "assistant/message", data: { usage: { inputTokens: 10, outputTokens: 1 } } });
  const noSeqSnap = noSeq.snapshot("sess-noseq");
  assert.equal(noSeqSnap.usageRaw.receiptCount, 2);
  assert.equal(noSeqSnap.usageRaw.knownCount, 1);
  assert.equal(noSeqSnap.usageRaw.unknownCount, 1, "无 seq 的收据按 receipt_identity_unavailable 记 unknown");
  assert.deepEqual(noSeqSnap.usageRaw.buckets, B({ uncachedInput: 10, output: 1 }));
});

/**
 * W70-3 P1：模拟 NodeRunner.finalizeTeamAttempt 的输出——raw 桶/计数取真实 snapshot，
 * 收据列表为 snapshot.usageReceipts（含溢出 marker），再走生产 selectTeamUsageReceipts。
 */
function fakeTeamOutcomeFromSnapshot({ campaign, node, outcome, memberSid, memberSnap }) {
  const leadSid = outcome.sessionId;
  const leadEvent = {
    type: "assistant/message",
    seq: 1,
    data: { callId: "call-team-lead", message: { id: "msg-team-lead" }, usage: REAL_HOST_USAGE },
  };
  const leadTracker = new TurnTracker();
  leadTracker.observe({ id: leadSid }, leadEvent);
  const hostReceipts = leadTracker.getReceipts(leadSid);
  const leadUsageReceipt = extractUsageReceipt(leadSid, leadEvent);
  assert.equal(leadUsageReceipt.known, true);
  const raw = memberSnap.usageRaw;
  assert.equal(memberSnap.usageReceipts.length, (raw.receiptCount - raw.dropped) + (raw.dropped > 0 ? 1 : 0), "snapshot 收据 = 明细（64 上限）+ 最多一条溢出 marker");
  const teamReceipts = [leadUsageReceipt, ...memberSnap.usageReceipts];
  const buckets = { ...raw.buckets };
  for (const key of Object.keys(buckets)) buckets[key] += REAL_HOST_BUCKETS[key];
  const teamUsage = {
    known: raw.known === true && raw.unknownCount === 0 && leadUsageReceipt.known === true,
    buckets,
    receiptCount: raw.receiptCount + 1,
    knownCount: raw.knownCount + 1,
    unknownCount: raw.unknownCount,
    receipts: teamReceipts,
  };
  const team = {
    id: `team-${node.id}`, campaignId: campaign.id, nodeId: node.id, unitId: node.unitId, leadSessionId: leadSid,
    teamSize: 2, status: "completed", closeReason: "completed", violations: [], rejected: [],
    members: [{
      subagentId: memberSid, label: memberSid, order: 1, activity: "inactive",
      tokens: { input: 0, output: 0, cached: 0 },
    }],
    tokens: { input: 0, output: 0, cached: 0 }, leadTokens: { input: 0, output: 0, cached: 0 },
    memberTokens: { input: 0, output: 0, cached: 0 }, usage: teamUsage,
  };
  const usageReceipts = selectTeamUsageReceipts(team, { leadSessionId: leadSid, hostReceipts });
  return { receipts: hostReceipts, usageReceipts, team, usage: teamUsage };
}

/** W70-3 P1：用给定成员 snapshot 走完整 fake runner → engine 预算投影，返回账本与 campaign。 */
async function runOverflowTeamBudget(memberSid, memberSnap) {
  const { cleanup, clock, store } = await makeBudgetEngine();
  try {
    const runner = makeRunner({
      teamOutcome: (args) => (args.node.kind === "unit" && args.node.teamRole === "lead"
        ? fakeTeamOutcomeFromSnapshot({ ...args, memberSid, memberSnap })
        : {}),
    });
    const engine2 = new ClusterEngine(fakeCtx(), {
      store, runner,
      config: { modelCatalog: MODEL_CATALOG, now: () => new Date(T0 + 1000), deferSupervisorStart: true, supervisorIntervalMs: 86_400_000 },
      logger: () => {},
    });
    await engine2.init();
    const req = baseRequest({
      plan: {
        units: [{ title: "团队唯一单元", prompt: "受管团队读 a 给结论", role: "lead", teamSize: 1 }],
        verify: true,
        budget: { maxTotalTokens: 10_000_000, maxWallMs: 86_400_000 },
      },
    });
    const started = await engine2.startCampaign(req);
    assert.equal(started.ok, true, JSON.stringify(started.errors));
    const id = started.campaign.id;
    await settle(engine2, id, { timeoutMs: 5000 });
    return { cleanup, clock, store, id, full: store.getCampaign(id), entries: store.listEntries(id) };
  } catch (error) {
    cleanup();
    throw error;
  }
}

test("W70-3 P1 端到端：成员 65 条 known 收据溢出 → 预算只计已知下界 704、unknown≥1、coverage 非 reliable 且重放幂等", async () => {
  const memberTracker = new TurnTracker();
  for (let seq = 1; seq <= 65; seq += 1) {
    memberTracker.observe({ id: "member-1" }, { type: "assistant/message", seq, data: { usage: { inputTokens: 10, outputTokens: 1 } } });
  }
  const memberSnap = memberTracker.snapshot("member-1");
  assert.equal(memberSnap.usageRaw.buckets.uncachedInput + memberSnap.usageRaw.buckets.output, 715, "真实调用合计 715 tokens 保留在 raw 桶");
  const a = await runOverflowTeamBudget("member-1", memberSnap);
  try {
    assert.equal(a.full.status, "completed", JSON.stringify(a.full.blocked));
    assert.equal(a.full.receipts.totals.calls, 67, "lead 1 + 成员明细 64 + 溢出 marker 1 + verify legacy 1");
    assert.equal(a.full.receipts.totals.known, 65);
    assert.equal(a.full.receipts.totals.unknown, 2, "溢出 marker + verify legacy 各一条 unknown");
    assert.equal(a.full.receipts.totals.grossTokens, 40607 + 704, "只计 lead + 64 条成员明细，不宣称 715 可靠");
    assert.deepEqual(a.full.receipts.totals.buckets, B({ uncachedInput: 22371 + 640, cacheRead: 18048, cacheWrite: 0, output: 188 + 64 }));
    assert.equal(a.full.receipts.coverage.reliable, false, "成员明细被截断，coverage 不得 reliable");
    assert.equal(a.full.receipts.coverage.status, "lower_bound_only");
    assert.equal(a.full.receipts.coverage.unknownReceipts, 2);
    const path = a.full.receipts.coverage.paths.unit;
    assert.equal(path.status, "lower_bound_only");
    assert.equal(path.receipts, 66);
    assert.equal(path.known, 65);
    assert.equal(path.unknown, 1);
    assert.equal(path.grossTokens, 41311);
    assert.equal(path.expected, 1);
    assert.equal(path.missing, 0);
    const summary = budgetSummary(a.full, a.clock.now());
    assert.equal(summary.coverage.reliable, false);
    assert.equal(summary.coverage.status, "lower_bound_only");
    assert.equal(summary.spent.tokens, 41311, "预算展示已知下界，不把 715 当可靠总量");
    assert.equal(summary.spent.calls, 67);
    assert.equal(summary.spent.knownReceipts, 65);
    assert.equal(summary.spent.unknownReceipts, 2);
    assert.equal(summary.hardLimitEnforced.tokens, false, "coverage 不完整时 token 上限不作硬门禁");

    const usageEntries = a.entries.filter((e) => e.kind === "usage.receipt");
    assert.equal(usageEntries.length, 67);
    const ledger = usageEntries.map((e) => e.payload.receipt);
    const markers = ledger.filter((r) => r.receiptId === "usage:member-1:overflow");
    assert.equal(markers.length, 1, "marker 只入账一次");
    assert.equal(markers[0].known, false);
    assert.equal(markers[0].reason, "receipt_window_truncated");
    assert.equal(markers[0].source, "usage:overflow");
    assert.equal(markers[0].grossTokens, null, "marker 不得洗成 known 0");
    assert.equal(markers[0].buckets, null);
    assert.equal(ledger.filter((r) => r.known === true).length, 65);
    const memberKnown = ledger.filter((r) => r.receiptId.startsWith("usage:member-1:") && r.receiptId !== "usage:member-1:overflow" && r.known === true);
    assert.equal(memberKnown.length, 64, "只有 64 条成员明细按原桶入账，溢出部分不虚增");
    assert.equal(memberKnown.reduce((n, r) => n + r.grossTokens, 0), 704);
    assert.equal(new Set(ledger.map((r) => r.receiptId)).size, 67, "无重复 receiptId");

    // 账本重放：全部收据再播放一遍不改变 totals；同一账本重复重放全部按 duplicate 跳过。
    const replay = replayReceipts(null, a.entries, { campaignId: a.id });
    assert.equal(replay.applied, 67);
    assert.equal(replay.duplicates, 0);
    assert.equal(replay.projection.totals.calls, 67);
    assert.equal(replay.projection.totals.known, 65);
    assert.equal(replay.projection.totals.unknown, 2);
    assert.equal(replay.projection.totals.grossTokens, 41311);
    const replayTwice = replayReceipts(replay.projection, a.entries, { campaignId: a.id });
    assert.equal(replayTwice.applied, 0);
    assert.equal(replayTwice.duplicates, 67);
    assert.deepEqual(replayTwice.projection.totals, replay.projection.totals);
  } finally { a.cleanup(); }
});

test("W70-3 P1 端到端：窗口内真实 unknown + 已知溢出（混合）与 unknown 落入溢出区，coverage 均非 reliable", async () => {
  // 场景 B（混合）：67 次调用；seq63 是真实 unknown（usage_invalid），seq65..67 三条 known 被挤出明细窗口。
  const mixedTracker = new TurnTracker();
  for (let seq = 1; seq <= 67; seq += 1) {
    const usage = seq === 63 ? { inputTokens: 10 } : { inputTokens: 10, outputTokens: 1 };
    mixedTracker.observe({ id: "member-1" }, { type: "assistant/message", seq, data: { usage } });
  }
  const snapB = mixedTracker.snapshot("member-1");
  assert.equal(snapB.usageRaw.receiptCount, 67);
  assert.equal(snapB.usageRaw.knownCount, 66);
  assert.equal(snapB.usageRaw.unknownCount, 1);
  assert.equal(snapB.usageRaw.dropped, 3);
  assert.equal(snapB.usageRaw.known, false);
  assert.deepEqual(snapB.usageRaw.buckets, B({ uncachedInput: 660, output: 66 }));
  assert.equal(snapB.usageReceipts.length, 65, "64 条明细 + 1 条 marker");
  assert.equal(snapB.usageReceipts.filter((r) => r.known === false).length, 2, "1 条真实 unknown 明细 + 1 条溢出 marker");
  const markerB = snapB.usageReceipts.find((r) => r.receiptId === "usage:member-1:overflow");
  assert.equal(markerB.dropped, 3);
  const b = await runOverflowTeamBudget("member-1", snapB);
  try {
    assert.equal(b.full.status, "completed", JSON.stringify(b.full.blocked));
    assert.equal(b.full.receipts.totals.calls, 67, "lead 1 + 明细 64（63 known + 1 unknown）+ marker 1 + verify legacy 1");
    assert.equal(b.full.receipts.totals.known, 64);
    assert.equal(b.full.receipts.totals.unknown, 3, "真实 unknown 明细、溢出 marker、verify legacy 各一条 unknown");
    assert.equal(b.full.receipts.totals.grossTokens, 40607 + 63 * 11);
    assert.equal(b.full.receipts.coverage.reliable, false);
    assert.equal(b.full.receipts.coverage.status, "lower_bound_only");
    assert.equal(b.full.receipts.coverage.unknownReceipts, 3);
    const summaryB = budgetSummary(b.full, b.clock.now());
    assert.equal(summaryB.spent.tokens, 41300);
    assert.equal(summaryB.spent.unknownReceipts, 3);
    assert.equal(summaryB.coverage.reliable, false);
    const ledgerB = b.entries.filter((e) => e.kind === "usage.receipt").map((e) => e.payload.receipt);
    assert.equal(ledgerB.filter((r) => r.known === false).length, 3);
    assert.equal(ledgerB.filter((r) => r.receiptId === "usage:member-1:overflow").length, 1);
  } finally { b.cleanup(); }

  // 场景 C（未知溢出）：66 次调用；seq1..64 known，seq65..66 为真实 unknown 且被挤出明细窗口。
  const unknownOverflowTracker = new TurnTracker();
  for (let seq = 1; seq <= 66; seq += 1) {
    const usage = seq <= 64 ? { inputTokens: 10, outputTokens: 1 } : { inputTokens: 10 };
    unknownOverflowTracker.observe({ id: "member-1" }, { type: "assistant/message", seq, data: { usage } });
  }
  const snapC = unknownOverflowTracker.snapshot("member-1");
  assert.equal(snapC.usageRaw.receiptCount, 66);
  assert.equal(snapC.usageRaw.knownCount, 64);
  assert.equal(snapC.usageRaw.unknownCount, 2, "被挤出窗口的 unknown 仍计入 raw 真实计数");
  assert.equal(snapC.usageRaw.dropped, 2);
  assert.equal(snapC.usageRaw.known, false);
  assert.deepEqual(snapC.usageRaw.buckets, B({ uncachedInput: 640, output: 64 }));
  assert.equal(snapC.usageReceipts.length, 65);
  const markerC = snapC.usageReceipts.find((r) => r.receiptId === "usage:member-1:overflow");
  assert.equal(markerC.dropped, 2, "marker 声明有 2 条被截断，不能静默丢弃");
  assert.equal(snapC.usageReceipts.filter((r) => r.known === false).length, 1, "未知溢出不伪造每条明细，只由 marker 声明");
  const c = await runOverflowTeamBudget("member-1", snapC);
  try {
    assert.equal(c.full.status, "completed", JSON.stringify(c.full.blocked));
    assert.equal(c.full.receipts.totals.calls, 67, "原 66 条 + verify legacy 1");
    assert.equal(c.full.receipts.totals.known, 65);
    assert.equal(c.full.receipts.totals.unknown, 2, "溢出区内 unknown marker + verify legacy 各一条");
    assert.equal(c.full.receipts.totals.grossTokens, 40607 + 640 + 64);
    assert.equal(c.full.receipts.coverage.reliable, false);
    assert.equal(c.full.receipts.coverage.status, "lower_bound_only");
    assert.equal(c.full.receipts.coverage.unknownReceipts, 2);
    const summaryC = budgetSummary(c.full, c.clock.now());
    assert.equal(summaryC.spent.tokens, 41311);
    assert.equal(summaryC.hardLimitEnforced.tokens, false);
    const markerLedgerC = c.entries.filter((e) => e.kind === "usage.receipt").map((e) => e.payload.receipt)
      .find((r) => r.receiptId === "usage:member-1:overflow");
    assert.ok(markerLedgerC);
    assert.equal(markerLedgerC.known, false);
    assert.equal(markerLedgerC.grossTokens, null);
  } finally { c.cleanup(); }
});

test("W87 端到端：fake runner 逐节点带回收据越 token 软上限 → 记账只软提醒并继续完成，不产生 blocked/P0", async () => {
  const { cleanup, engine, store } = await makeBudgetEngine();
  try {
    const receiptFor = (kind, gross) => {
      const b = gross === 0 ? B({}) : B({ uncachedInput: Math.floor(gross * 0.5), cacheRead: Math.floor(gross * 0.2), cacheWrite: Math.floor(gross * 0.1), output: gross - Math.floor(gross * 0.5) - Math.floor(gross * 0.2) - Math.floor(gross * 0.1) });
      return b;
    };
    const runner = makeRunner({
      teamOutcome: ({ campaign, node }) => {
        if (node.kind === "planner") return {};
        const gross = node.kind === "verify" ? 50 : node.kind === "integrate" ? 60 : 600;
        return { receipts: [{ receiptId: `host:${campaign.id}:${node.id}:${node.attemptId || node.attempts}:${node.kind}`, path: node.kind === "cell" ? "cell" : null, stage: node.kind, buckets: receiptFor(node.kind, gross) }] };
      },
    });
    // 用同一 store 的新 engine（带自定义 runner）
    const engine2 = new ClusterEngine(fakeCtx(), { store, runner, config: { modelCatalog: MODEL_CATALOG, now: () => new Date(T0 + 1000), deferSupervisorStart: true, supervisorIntervalMs: 86_400_000 }, logger: () => {} });
    await engine2.init();
    const req = baseRequest({ plan: { units: [{ title: "a", prompt: "a" }, { title: "b", prompt: "b" }], budget: { maxTotalTokens: 1000, maxWallMs: 86_400_000 }, verify: true, integrate: { prompt: "merge" } } });
    const started = await engine2.startCampaign(req);
    assert.equal(started.ok, true, JSON.stringify(started.errors));
    const id = started.campaign.id;
    const done = await settle(engine2, id, { timeoutMs: 5000 });
    const full = store.getCampaign(id);
    assert.equal(full.status, "completed", JSON.stringify(full.blocked));
    assert.equal(full.blocked, null);
    assert.equal(full.budget.source, "explicit");
    assert.equal(full.budget.budgetN, 2, "单预算按冻结 N 固定，派生节点不计");
    assert.ok(full.receipts.totals.grossTokens >= 1200, `实际超支 ${full.receipts.totals.grossTokens}`);
    const exceeded = store.listEntries(id).filter((e) => e.kind === "campaign.budget.exceeded");
    const soft = store.listEntries(id).filter((e) => e.kind === "campaign.budget.soft_exceeded");
    assert.equal(exceeded.length, 0);
    assert.equal(soft.length, 1);
    assert.ok(soft[0].payload.overrunTokens > 0, "记录随后实际超支");
    // 收据账本 usage.receipt 每笔唯一 receiptId
    const receipts = store.listEntries(id).filter((e) => e.kind === "usage.receipt");
    const ids = receipts.map((e) => e.payload.receipt.receiptId);
    assert.equal(new Set(ids).size, ids.length, "账本 receiptId 唯一");
    const after = store.getCampaign(id);
    assert.equal(after.budget.trippedAt, null);
    assert.equal(after.status, "completed", "token 软超限不阻断收尾");
    assert.equal(after.blocked, null);
    assert.equal(after.receipts.totals.grossTokens, full.receipts.totals.grossTokens);
    assert.equal(after.reports.filter((r) => r.kind === "p0" && r.blockedCode === "budget_exceeded").length, 0);
  } finally { cleanup(); }
});
test("W70-3 coverage 非 reliable：token 下界只展示，不触发 warning/exhausted/latch；wall 仍强制；unknown 不触发 token", () => {
  const proj = createReceiptProjection();
  expectReceipt(proj, { key: "unit:u1:a1", path: "unit", nodeId: "u1", attemptId: "a1", expectedAt: new Date(T0).toISOString() });
  expectReceipt(proj, { key: "unit:u2:a2", path: "unit", nodeId: "u2", attemptId: "a2", expectedAt: new Date(T0).toISOString() });
  closeExpectation(proj, "unit:u2:a2");
  const n = normalizeReceipt({ receiptId: "r-1", path: "unit", nodeId: "u1", attemptId: "a1", buckets: B({ uncachedInput: 1500 }) }, { campaignId: "c1" });
  applyReceipt(proj, n.receipt);
  assert.equal(proj.coverage.reliable, false);
  assert.equal(proj.coverage.status, "lower_bound_only");
  const budget = { ...freezeBudget([{}], { maxTotalTokens: 1000, maxWallMs: 10_000 }).budget, maxTotalTokens: 1000, maxWallMs: 10_000 };
  const campaign = { id: "c1", status: "running", budget, receipts: proj };
  enterActivePhase(budget, T0, T0);
  const ev = evaluateBudget(campaign, T0 + 100);
  assert.equal(ev.coverageReliable, false);
  assert.equal(ev.exhausted, false, "下界超过 token 上限不得判定 exhausted");
  assert.deepEqual(ev.dims, []);
  let obs = observeBudgetState(campaign, T0 + 100, { reason: "usage", inFlight: 0 });
  assert.equal(obs.tripped, false);
  assert.equal(obs.events.length, 0, "lower_bound_only 不得产生 token warning/exceeded 事件");
  assert.equal(campaign.budget.trippedAt, null);
  assert.equal(campaign.budget.warnings.tokens, null);
  let s = budgetSummary(campaign, T0 + 100);
  assert.equal(s.hardLimitEnforced.tokens, false);
  assert.equal(s.status, "ok");
  assert.equal(s.warning80, false);
  assert.deepEqual(s.triggerDims, []);
  assert.equal(s.spent.tokens, 1500, "下界仍展示/观察，但不作为硬上限触发");
  assert.equal(s.coverage.status, "lower_bound_only");
  // wall 始终强制：80% warning，100% latch 且 dims 只含 wall
  obs = observeBudgetState(campaign, T0 + 8000, { inFlight: 0 });
  assert.equal(obs.tripped, false);
  assert.equal(obs.events.length, 1);
  assert.equal(obs.events[0].payload.dimension, "wall");
  obs = observeBudgetState(campaign, T0 + 10_000, { inFlight: 0 });
  assert.equal(obs.tripped, true);
  assert.deepEqual(campaign.budget.trigger.dims, ["wall"]);
  const exceeded = obs.events.filter((e) => e.kind === "campaign.budget.exceeded");
  assert.equal(exceeded.length, 1);
  assert.deepEqual(exceeded[0].payload.dims, ["wall"]);
  assert.equal(exceeded[0].payload.coverage.reliable, false);
  assert.equal(obs.events.some((e) => e.payload?.dimension === "tokens"), false);
  assert.deepEqual(budgetSummary(campaign, T0 + 10_000).triggerDims, ["wall"]);
  // 只有 unknown 收据（无 known）也不得触发 token
  const proj2 = createReceiptProjection();
  applyReceipt(proj2, normalizeReceipt({ receiptId: "u-unknown", path: "unit", buckets: { uncachedInput: 5000 } }, { campaignId: "c2" }).receipt);
  assert.equal(proj2.coverage.reliable, false);
  const b2 = { ...freezeBudget([{}], { maxTotalTokens: 1000, maxWallMs: 10_000 }).budget, maxTotalTokens: 1000, maxWallMs: 10_000 };
  enterActivePhase(b2, T0, T0);
  const c2 = { id: "c2", status: "running", budget: b2, receipts: proj2 };
  const ev2 = evaluateBudget(c2, T0 + 100);
  assert.equal(ev2.exhausted, false);
  assert.deepEqual(ev2.dims, []);
  const obs2 = observeBudgetState(c2, T0 + 100, { reason: "usage" });
  assert.equal(obs2.tripped, false);
  assert.equal(obs2.events.length, 0);
  assert.equal(b2.trippedAt, null);
});

test("W87 重启重放：token 软超限只写软信号，人类调 token 后旧 warning/软基线不复活；新上限下软超限按 seq 重建", async () => {
  const { dir, cleanup, clock, engine, store } = await makeBudgetEngine();
  try {
    const p = simpleCampaign({ id: "c-restart-extend", receipts: createReceiptProjection(), createdAt: new Date(T0).toISOString() });
    p.budget = { ...freezeBudget([{}], { maxTotalTokens: 1000, maxWallMs: 86_400_000 }).budget, source: "explicit" };
    engine.persist(p, "campaign.created", {});
    expectReceipt(p.receipts, { key: "unit:u1:a1", path: "unit", nodeId: "u1", attemptId: "a1" });
    engine.recordUsage(p, "unit", { receipt: { receiptId: "r1", path: "unit", nodeId: "u1", attemptId: "a1", buckets: B({ uncachedInput: 1200 }) } });
    assert.equal(p.budget.trippedAt, null);
    assert.ok(p.budget.softExceededAt);
    assert.ok(p.budget.warnings.tokens);
    assert.equal(engine.drainBudgetLatch(p).blocked, false);
    assert.equal(p.status, "running");
    assert.equal(p.blocked, undefined);
    p.nodes = [];
    let kinds = store.listEntries(p.id).map((e) => e.kind);
    assert.equal(kinds.filter((k) => k === "campaign.budget.exceeded").length, 0);
    assert.equal(kinds.filter((k) => k === "campaign.budget.soft_exceeded").length, 1);
    assert.equal(kinds.filter((k) => k === "campaign.budget.warning").length, 1);

    const human = { kind: "human", trust: "verified", id: "owner" };
    // 调 token 软上限后引擎会立即调度；本用例只验证重启重放，先暂停固定观察窗口（不派发节点）。
    const realSchedule = engine.schedule;
    engine.schedule = () => {};
    const adj = engine.adjustBudget(p.id, { maxTotalTokens: 10_000_000, reason: "人类确认续额" }, { actor: human });
    engine.schedule = realSchedule;
    assert.equal(adj.ok, true, JSON.stringify(adj));
    assert.equal(adj.unblocked, false);
    assert.equal(store.getCampaign(p.id).budget.trippedAt, null);
    const paused = engine.pause(p.id);
    assert.equal(paused.ok, true, JSON.stringify(paused));
    assert.equal(store.getCampaign(p.id).status, "paused");

    // 新 store + 新 engine（新的内存 budgetReplayCursor）：重放不得复活旧上限的 latch/warning
    const cfg = { modelCatalog: MODEL_CATALOG, now: () => new Date(clock.now()), deferSupervisorStart: true, supervisorIntervalMs: 86_400_000 };
    const store2 = new LedgerStore(dir);
    const engine2 = new ClusterEngine(fakeCtx(), { store: store2, runner: makeRunner(), config: cfg, logger: () => {} });
    await engine2.init();
    let c = engine2.get(p.id);
    assert.notEqual(c.status, "blocked");
    assert.ok(!c.blocked);
    assert.equal(c.budget.trippedAt, null);
    assert.equal(c.budget.warnings.tokens, null);
    assert.equal(c.budget.maxTotalTokens, 10_000_000);
    assert.equal(c.receipts.totals.grossTokens, 1200);
    let view = engine2.budgetView(c, clock.now());
    assert.equal(view.status, "ok");
    assert.equal(view.trippedAt, null);
    assert.equal(view.warning80, false);
    assert.equal(view.hardLimitEnforced.tokens, false, "W87：token 上限是软预算，永不硬强制");
    assert.equal(view.limits.maxTotalTokens, 10_000_000);
    assert.equal(view.spent.tokens, 1200);
    // 旧上限事件仍留在账本里：是按 seq 折叠，不是删除
    const entries = store2.listEntries(p.id);
    assert.equal(entries.filter((e) => e.kind === "campaign.budget.exceeded").length, 0);
    assert.equal(entries.filter((e) => e.kind === "campaign.budget.warning").length, 1);
    assert.equal(entries.filter((e) => e.kind === "campaign.budget.soft_exceeded").length, 1);

    // 调整之后的新事件：按新上限正常重建 warning（80%）与后续 exceeded
    expectReceipt(c.receipts, { key: "unit:u3:a3", path: "unit", nodeId: "u3", attemptId: "a3" });
    engine2.recordUsage(c, "unit", { receipt: { receiptId: "r2", path: "unit", nodeId: "u3", attemptId: "a3", buckets: B({ output: 8_000_000 }) } });
    assert.ok(c.budget.warnings.tokens);
    assert.equal(c.budget.warnings.tokens.limit, 10_000_000);
    assert.equal(c.budget.trippedAt, null);
    let warnings = store2.listEntries(p.id).filter((e) => e.kind === "campaign.budget.warning");
    assert.equal(warnings.length, 2);
    assert.equal(warnings[1].payload.limit, 10_000_000);
    expectReceipt(c.receipts, { key: "unit:u4:a4", path: "unit", nodeId: "u4", attemptId: "a4" });
    engine2.recordUsage(c, "unit", { receipt: { receiptId: "r3", path: "unit", nodeId: "u4", attemptId: "a4", buckets: B({ output: 2_000_000 }) } });
    assert.equal(c.budget.trippedAt, null);
    assert.ok(c.budget.softExceededAt);
    assert.equal(c.budget.softTrigger.tokens.limit, 10_000_000);

    // 第二次重启：新上限下的事件保留（不会被旧 adjust 清掉）
    const store3 = new LedgerStore(dir);
    const engine3 = new ClusterEngine(fakeCtx(), { store: store3, runner: makeRunner(), config: cfg, logger: () => {} });
    await engine3.init();
    c = engine3.get(p.id);
    assert.equal(c.budget.trippedAt, null);
    assert.ok(c.budget.softExceededAt);
    assert.equal(c.budget.softTrigger.tokens.limit, 10_000_000);
    assert.ok(c.budget.warnings.tokens);
    assert.equal(c.budget.warnings.tokens.limit, 10_000_000);
    assert.equal(c.receipts.totals.grossTokens, 10_001_200);
    assert.equal(store3.listEntries(p.id).filter((e) => e.kind === "campaign.budget.exceeded").length, 0);
  } finally { cleanup(); }
});

test("W87 重启重放：调 token 清旧 warning；降额后按新上限重建 warning/软超限基线并在重启后保留", async () => {
  const { dir, cleanup, clock, engine, store } = await makeBudgetEngine();
  try {
    const human = { kind: "human", trust: "verified", id: "owner" };
    const cfg = { modelCatalog: MODEL_CATALOG, now: () => new Date(clock.now()), deferSupervisorStart: true, supervisorIntervalMs: 86_400_000 };

    // 旧上限 1000、已耗 800：只有 warning，没有 latch
    const w = simpleCampaign({ id: "c-restart-warning", receipts: createReceiptProjection(), createdAt: new Date(T0).toISOString() });
    w.budget = { ...freezeBudget([{}], { maxTotalTokens: 1000, maxWallMs: 100_000 }).budget, source: "explicit" };
    engine.persist(w, "campaign.created", {});
    expectReceipt(w.receipts, { key: "unit:u1:a1", path: "unit", nodeId: "u1", attemptId: "a1" });
    engine.recordUsage(w, "unit", { receipt: { receiptId: "w1", path: "unit", nodeId: "u1", attemptId: "a1", buckets: B({ output: 800 }) } });
    assert.ok(w.budget.warnings.tokens);
    assert.equal(w.budget.warnings.tokens.limit, 1000);
    assert.equal(w.budget.trippedAt, null);
    const ext = engine.adjustBudget(w.id, { maxTotalTokens: 50_000, reason: "续额" }, { actor: human });
    assert.equal(ext.ok, true, JSON.stringify(ext));
    assert.equal(store.listEntries(w.id).filter((e) => e.kind === "campaign.budget.warning").length, 1, "旧 warning 仍在账本");
    // 无节点的观察夹具：暂停后再重启，避免 init 对 running campaign 重新调度。
    w.nodes = [];
    const paused = engine.pause(w.id);
    assert.equal(paused.ok, true, JSON.stringify(paused));
    const store2 = new LedgerStore(dir);
    const engine2 = new ClusterEngine(fakeCtx(), { store: store2, runner: makeRunner(), config: cfg, logger: () => {} });
    await engine2.init();
    let c = engine2.get(w.id);
    assert.equal(c.budget.warnings.tokens, null, "续额后重启不得复活旧上限 warning");
    assert.equal(c.budget.trippedAt, null);
    assert.equal(c.budget.maxTotalTokens, 50_000);
    assert.equal(engine2.budgetView(c, clock.now()).warning80, false);
    assert.equal(engine2.budgetView(c, clock.now()).status, "ok");

    // 降额：旧上限 1000 软超限（已耗 1200）→ 不需 confirmLower 降到 900 → 新上限下重新软超限但仍不阻断
    const l = simpleCampaign({ id: "c-restart-lowered", receipts: createReceiptProjection(), createdAt: new Date(T0).toISOString() });
    l.budget = { ...freezeBudget([{}], { maxTotalTokens: 1000, maxWallMs: 100_000 }).budget, source: "explicit" };
    l.nodes = [];
    engine.persist(l, "campaign.created", {});
    expectReceipt(l.receipts, { key: "unit:u9:a9", path: "unit", nodeId: "u9", attemptId: "a9" });
    engine.recordUsage(l, "unit", { receipt: { receiptId: "l1", path: "unit", nodeId: "u9", attemptId: "a9", buckets: B({ output: 1200 }) } });
    assert.equal(l.budget.trippedAt, null);
    assert.ok(l.budget.softExceededAt);
    assert.equal(l.budget.softTrigger.tokens.limit, 1000);
    clock.advance(5000);
    const low = engine.adjustBudget(l.id, { maxTotalTokens: 900, reason: "降额" }, { actor: human });
    assert.equal(low.ok, true, JSON.stringify(low));
    assert.equal(low.kind, "campaign.budget.lowered");
    const after = store.getCampaign(l.id);
    assert.equal(after.budget.trippedAt, null);
    assert.ok(after.budget.softExceededAt, "降额后已耗仍高于新上限，应重新软超限");
    assert.equal(after.budget.softTrigger.tokens.limit, 900);
    const oldAt = new Date(T0).toISOString();
    assert.notEqual(after.budget.softExceededAt, oldAt, "新软基线来自降额后的新事件时间");
    const store3 = new LedgerStore(dir);
    const engine3 = new ClusterEngine(fakeCtx(), { store: store3, runner: makeRunner(), config: cfg, logger: () => {} });
    await engine3.init();
    c = engine3.get(l.id);
    assert.equal(c.budget.trippedAt, null);
    assert.equal(c.budget.softExceededAt, after.budget.softExceededAt, "重启后保留的是新上限的软基线，不是旧上限的");
    assert.equal(c.budget.softTrigger.tokens.limit, 900);
    assert.equal(c.budget.maxTotalTokens, 900);
    assert.ok(c.budget.warnings.tokens);
    assert.equal(c.budget.warnings.tokens.limit, 900);
    assert.equal(store3.listEntries(l.id).filter((e) => e.kind === "campaign.budget.exceeded").length, 0, "token 软超限从未写硬 exceeded");
    assert.equal(store3.listEntries(l.id).filter((e) => e.kind === "campaign.budget.soft_exceeded").length, 2, "旧上限与新上限的软超限事件都在账本");
  } finally { cleanup(); }
});

test("O1 recordUsage：多收据逐条按四桶写 usage.entries，unknown 不写成 0，重复 receiptId 不追加", async () => {
  const { cleanup, engine, store } = await makeBudgetEngine();
  try {
    const p = simpleCampaign({ id: "c-o1-entries", receipts: createReceiptProjection(), createdAt: new Date(T0).toISOString() });
    p.resources = {};
    engine.persist(p, "campaign.created", {});
    const r1 = { receiptId: "host:s1:call:1", path: "unit", stage: "unit", nodeId: "u1", attemptId: "a1", buckets: B({ uncachedInput: 100, cacheRead: 20, cacheWrite: 5, output: 10 }) };
    const r2 = { receiptId: "host:s1:call:2", path: "unit", stage: "unit", nodeId: "u1", attemptId: "a1", buckets: B({ uncachedInput: 40, cacheRead: 4, cacheWrite: 0, output: 7 }) };
    const rUnknown = { receiptId: "host:s1:call:3", known: false, reason: "partial_lineage", path: "unit", stage: "unit", nodeId: "u1", attemptId: "a1", buckets: B({ uncachedInput: 999, output: 888 }) };
    const rMissing = { receiptId: "host:s1:call:4", path: "unit", stage: "unit", nodeId: "u1", attemptId: "a1", buckets: { uncachedInput: 12 } };
    for (const receipt of [r1, r2, rUnknown, rMissing]) {
      engine.recordUsage(p, "unit", { nodeId: "u1", attemptId: "a1", receipt, receiptId: receipt.receiptId });
    }
    const entries = p.usage.entries;
    assert.equal(entries.length, 4);
    assert.deepEqual(entries.map((e) => e.receiptId), [r1.receiptId, r2.receiptId, rUnknown.receiptId, rMissing.receiptId]);
    assert.equal(entries[0].known, true);
    assert.equal(entries[0].input, 100);
    assert.equal(entries[0].output, 10);
    assert.deepEqual(entries[0].buckets, B({ uncachedInput: 100, cacheRead: 20, cacheWrite: 5, output: 10 }));
    assert.equal(entries[0].grossTokens, 135);
    assert.equal(entries[1].known, true);
    assert.equal(entries[1].input, 40);
    assert.equal(entries[1].output, 7);
    assert.equal(entries[1].grossTokens, 51);
    for (const e of [entries[2], entries[3]]) {
      assert.equal(e.known, false);
      assert.equal(e.input, null, "unknown 不得写 0 或 legacy 值");
      assert.equal(e.output, null);
      assert.equal(e.buckets, null);
      assert.equal(e.grossTokens, null);
    }
    assert.equal(p.receipts.totals.calls, 4);
    assert.equal(p.receipts.totals.known, 2);
    assert.equal(p.receipts.totals.unknown, 2);
    assert.equal(p.receipts.totals.grossTokens, 135 + 51);
    assert.deepEqual(p.receipts.totals.buckets, B({ uncachedInput: 140, cacheRead: 24, cacheWrite: 5, output: 17 }));
    const known = entries.filter((e) => e.known === true);
    assert.equal(known.reduce((n, e) => n + e.grossTokens, 0), p.receipts.totals.grossTokens);
    for (const key of ["uncachedInput", "cacheRead", "cacheWrite", "output"]) {
      assert.equal(known.reduce((n, e) => n + e.buckets[key], 0), p.receipts.totals.buckets[key]);
    }
    // 既有 campaignUsage()/scorecard() 聚合语义保持不变：有已知即 known=true，另有 unknown 标志。
    const cu = engine.campaignUsage(p);
    assert.equal(cu.totals.entries, 4);
    assert.equal(cu.totals.input, 140);
    assert.equal(cu.totals.output, 17);
    assert.equal(cu.totals.known, true);
    assert.equal(cu.totals.unknown, true);
    // 同一 receiptId 重复入账（预算幂等重复）：不追加 entry，账本/投影/calls 都不重复。
    const ledgerBefore = store.listEntries("c-o1-entries").filter((e) => e.kind === "usage.receipt").length;
    engine.recordUsage(p, "unit", { nodeId: "u1", attemptId: "a1", receipt: r1, receiptId: r1.receiptId });
    assert.equal(p.usage.entries.length, 4);
    assert.equal(p.receipts.totals.calls, 4);
    assert.equal(p.receipts.totals.grossTokens, 186);
    assert.equal(store.listEntries("c-o1-entries").filter((e) => e.kind === "usage.receipt").length, ledgerBefore);
  } finally { cleanup(); }
});

test("O1 recordUsage：预算未启用的旧计划有收据仍按 normalizeReceipt 写 entry；legacy 无收据维持旧口径", async () => {
  const { cleanup, engine } = await makeBudgetEngine();
  try {
    const old = { id: "c-o1-nobudget", status: "running" };
    const r = { receiptId: "host:s2:call:1", path: "unit", stage: "unit", buckets: B({ uncachedInput: 11, cacheRead: 3, cacheWrite: 2, output: 4 }) };
    engine.recordUsage(old, "unit", { receipt: r, receiptId: r.receiptId });
    assert.equal(old.receipts, undefined, "旧计划不启用预算投影");
    assert.equal(old.usage.entries.length, 1);
    const e = old.usage.entries[0];
    assert.equal(e.known, true);
    assert.equal(e.input, 11);
    assert.equal(e.output, 4);
    assert.equal(e.grossTokens, 20);
    assert.equal(e.receiptId, r.receiptId);
    assert.deepEqual(e.buckets, r.buckets);
    const un = { receiptId: "host:s2:call:2", known: false, path: "unit", stage: "unit", buckets: B({ uncachedInput: 10, output: 2 }) };
    engine.recordUsage(old, "unit", { receipt: un, receiptId: un.receiptId });
    assert.equal(old.usage.entries[1].known, false);
    assert.equal(old.usage.entries[1].input, null);
    assert.equal(old.usage.entries[1].output, null);
    assert.equal(old.usage.entries[1].grossTokens, null);

    const legacy = { id: "c-o1-legacy", status: "running" };
    engine.recordUsage(legacy, "unit", { input: 12, output: 3 });
    assert.equal(legacy.usage.entries[0].known, true);
    assert.equal(legacy.usage.entries[0].input, 12);
    assert.equal(legacy.usage.entries[0].output, 3);
    engine.recordUsage(legacy, "unit", { input: 5, output: null });
    assert.equal(legacy.usage.entries[1].known, false);
    assert.equal(legacy.usage.entries[1].input, 5);
    assert.equal(legacy.usage.entries[1].output, null);
    engine.recordUsage(legacy, "unit", { input: null, output: null });
    assert.equal(legacy.usage.entries[2].known, false);
    assert.equal(legacy.usage.entries[2].input, null);
    assert.equal(legacy.usage.entries[2].output, null);
  } finally { cleanup(); }
});

test("O1 端到端：团队 outcome 的 lead+成员收据逐条进入 usage.entries，四桶/毛耗合计等于 receipts totals 不双计", async () => {
  const { cleanup, clock, store } = await makeBudgetEngine();
  try {
    const memberKnown = extractUsageReceipt("member-1", {
      type: "assistant/message",
      seq: 1,
      data: { callId: "call-team-member-1", message: { id: "msg-team-member-1" }, usage: REAL_HOST_USAGE_2 },
    });
    const memberUnknown = extractUsageReceipt("member-2", {
      type: "assistant/message",
      seq: 1,
      data: { message: { id: "msg-team-member-2" }, usage: { inputTokens: 10 } },
    });
    const runner = makeRunner({
      teamOutcome: (args) => (args.node.kind === "unit" && args.node.teamRole === "lead"
        ? fakeTeamBudgetOutcome({ ...args, memberReceipts: [memberKnown, memberUnknown] })
        : {}),
    });
    const engine2 = new ClusterEngine(fakeCtx(), {
      store, runner,
      config: { modelCatalog: MODEL_CATALOG, now: () => new Date(T0 + 1000), deferSupervisorStart: true, supervisorIntervalMs: 86_400_000 },
      logger: () => {},
    });
    await engine2.init();
    const req = baseRequest({
      capacity: { execute: 4, integrate: 4, verify: 4, tool: 4 },
      plan: {
        units: [{ title: "团队唯一单元", prompt: "受管团队读 a 给结论", role: "lead", teamSize: 2 }],
        verify: true,
        budget: { maxTotalTokens: 1, maxWallMs: 86_400_000 },
      },
    });
    const started = await engine2.startCampaign(req);
    assert.equal(started.ok, true, JSON.stringify(started.errors));
    const id = started.campaign.id;
    await settle(engine2, id, { timeoutMs: 5000 });
    const full = store.getCampaign(id);
    assert.equal(full.status, "completed", JSON.stringify(full.blocked));
    assert.equal(full.blocked, null);
    assert.equal(full.receipts.totals.calls, 4, "lead host + 成员 known + 成员 unknown + verify legacy");
    assert.equal(full.receipts.totals.known, 2);
    assert.equal(full.receipts.totals.unknown, 2, "成员 unknown 与 verify legacy 各一条 unknown");
    assert.equal(full.receipts.totals.grossTokens, 40607 + 38965);
    const entries = full.usage.entries;
    assert.equal(entries.length, 4, "lead host + 成员 known + 成员 unknown + verify legacy 各一条");
    const leadSid = full.nodes.find((n) => n.id === "u1").sessionId;
    const byId = new Map(entries.map((e) => [e.receiptId, e]));
    const leadEntry = byId.get(`host:${leadSid}:call:call-team-lead`);
    assert.ok(leadEntry, "lead host 收据一条 entry");
    assert.equal(leadEntry.known, true);
    assert.equal(leadEntry.input, REAL_HOST_BUCKETS.uncachedInput);
    assert.equal(leadEntry.output, REAL_HOST_BUCKETS.output);
    assert.deepEqual(leadEntry.buckets, REAL_HOST_BUCKETS);
    assert.equal(leadEntry.grossTokens, 40607);
    const memberEntry = byId.get("usage:member-1:1");
    assert.ok(memberEntry, "成员 known 收据一条 entry");
    assert.equal(memberEntry.known, true);
    assert.equal(memberEntry.input, REAL_HOST_BUCKETS_2.uncachedInput);
    assert.equal(memberEntry.output, REAL_HOST_BUCKETS_2.output);
    assert.deepEqual(memberEntry.buckets, REAL_HOST_BUCKETS_2);
    assert.equal(memberEntry.grossTokens, 38965);
    const unknownEntry = byId.get("usage:member-2:1");
    assert.ok(unknownEntry, "成员 unknown 收据也要一条 entry（不丢）");
    assert.equal(unknownEntry.known, false);
    assert.equal(unknownEntry.input, null);
    assert.equal(unknownEntry.output, null);
    assert.equal(unknownEntry.buckets, null);
    assert.equal(unknownEntry.grossTokens, null);
    assert.equal(entries.some((e) => String(e.receiptId).startsWith(`usage:${leadSid}:`)), false, "lead usage 收据不入 entries（与 host 收据双计）");
    const verifyEntry = entries.find((e) => e.stage === "verify");
    assert.ok(verifyEntry, "独立 verify 的 legacy usage 也有一条 entry");
    assert.equal(verifyEntry.known, true);
    assert.equal(verifyEntry.input, 10);
    assert.equal(verifyEntry.output, 5);
    assert.equal(verifyEntry.buckets, undefined, "legacy verify usage 无结构化桶，不进 receipts 的 known 桶/毛耗合计");
    assert.equal(verifyEntry.grossTokens, undefined);
    const known = entries.filter((e) => e.known === true && e.buckets);
    assert.equal(known.reduce((n, e) => n + e.grossTokens, 0), full.receipts.totals.grossTokens);
    for (const key of ["uncachedInput", "cacheRead", "cacheWrite", "output"]) {
      assert.equal(known.reduce((n, e) => n + e.buckets[key], 0), full.receipts.totals.buckets[key]);
    }
  } finally { cleanup(); }
});

test("O1 planner 多收据：逐条进入 usage.entries，预算 totals 等于各收据之和且不重复应用第一张", async () => {
  const { dir, cleanup } = withTempDir("agent-cluster-o1-planner-");
  const clock = createClock({ start: T0 });
  try {
    const base = makeRunner({ hold: true });
    const p1 = { receiptId: "host:planner:call:1", path: "planner", stage: "planner", buckets: B({ uncachedInput: 100, cacheRead: 10, cacheWrite: 2, output: 20 }) };
    const p2 = { receiptId: "host:planner:call:2", path: "planner", stage: "planner", buckets: B({ uncachedInput: 30, output: 7 }) };
    const p3 = { receiptId: "host:planner:call:3", known: false, reason: "partial_lineage", path: "planner", stage: "planner", buckets: B({ uncachedInput: 77, output: 3 }) };
    const runner = {
      ...base,
      async execute(args) {
        if (args.node?.id === "planner") {
          return {
            status: "completed",
            sessionId: "sess-planner-o1",
            text: `计划：\n${jsonBlock({ summary: "单单元", topology: "single", units: [{ title: "唯一单元", prompt: "给结论" }] })}`,
            tokens: { input: 9, output: 9 },
            receipts: [p1, p2, p3],
          };
        }
        return base.execute(args);
      },
    };
    const { engine, store } = makeEngine(dir, runner, {
      modelCatalog: MODEL_CATALOG, now: () => new Date(clock.now()), deferSupervisorStart: true, supervisorIntervalMs: 86_400_000,
    });
    await engine.init();
    const req = baseRequest({ plan: { budget: { maxTotalTokens: 1_000_000, maxWallMs: 86_400_000 } } });
    const started = await engine.startCampaign(req);
    assert.equal(started.ok, true, JSON.stringify(started.errors));
    const id = started.campaign.id;
    await waitFor(() => store.getCampaign(id)?.usage?.entries?.some((e) => e.stage === "planner"), { timeoutMs: 3000, label: "planner usage entries" });
    const planned = store.getCampaign(id);
    const plannerEntries = planned.usage.entries.filter((e) => e.stage === "planner");
    assert.equal(plannerEntries.length, 3, "planner 的 3 张收据逐条进入 entries（不是只进第一张）");
    assert.deepEqual(plannerEntries.map((e) => e.receiptId), [p1.receiptId, p2.receiptId, p3.receiptId]);
    assert.equal(plannerEntries[0].known, true);
    assert.equal(plannerEntries[0].input, 100);
    assert.equal(plannerEntries[0].output, 20);
    assert.equal(plannerEntries[0].grossTokens, 132);
    assert.deepEqual(plannerEntries[0].buckets, B({ uncachedInput: 100, cacheRead: 10, cacheWrite: 2, output: 20 }));
    assert.equal(plannerEntries[1].known, true);
    assert.equal(plannerEntries[1].input, 30);
    assert.equal(plannerEntries[1].output, 7);
    assert.equal(plannerEntries[1].grossTokens, 37);
    assert.equal(plannerEntries[2].known, false);
    assert.equal(plannerEntries[2].input, null);
    assert.equal(plannerEntries[2].output, null);
    assert.equal(plannerEntries[2].buckets, null);
    assert.equal(planned.receipts.totals.calls, 3);
    assert.equal(planned.receipts.totals.known, 2);
    assert.equal(planned.receipts.totals.unknown, 1);
    assert.equal(planned.receipts.totals.grossTokens, 132 + 37);
    assert.deepEqual(planned.receipts.totals.buckets, B({ uncachedInput: 130, cacheRead: 10, cacheWrite: 2, output: 27 }));
    runner.release();
    await settle(engine, id, { timeoutMs: 5000 });
    const full = store.getCampaign(id);
    const finalPlanner = full.usage.entries.filter((e) => e.stage === "planner");
    assert.equal(finalPlanner.length, 3, "后续执行不重复追加 planner entries");
    assert.equal(full.receipts.totals.grossTokens, 169, "planner 收据毛耗不被重复计入");
  } finally { cleanup(); }
});

test("O1 错误路径：error.receipts/error.usageReceipts 经 outcomeReceipts 同样逐条写 usage.entries", async () => {
  const { dir, cleanup } = withTempDir("agent-cluster-o1-error-");
  const clock = createClock({ start: T0 });
  try {
    const base = makeRunner();
    const e1 = { receiptId: "host:err:call:1", path: "unit", stage: "unit", buckets: B({ uncachedInput: 60, cacheRead: 6, cacheWrite: 1, output: 9 }) };
    const e2 = { receiptId: "host:err:call:2", path: "unit", stage: "unit", buckets: B({ uncachedInput: 20, cacheRead: 0, cacheWrite: 0, output: 3 }) };
    const e3 = { receiptId: "host:err:call:3", known: false, reason: "partial_lineage", path: "unit", stage: "unit", buckets: B({ uncachedInput: 50, output: 5 }) };
    const runner = {
      ...base,
      async execute(args) {
        if (args.node?.id === "u1") {
          const err = new Error("runner 崩了");
          err.receipts = [e1];
          err.usageReceipts = [e2, e3];
          throw err;
        }
        return base.execute(args);
      },
    };
    const { engine, store } = makeEngine(dir, runner, {
      modelCatalog: MODEL_CATALOG, now: () => new Date(clock.now()), deferSupervisorStart: true, supervisorIntervalMs: 86_400_000,
    });
    await engine.init();
    const req = baseRequest({
      policy: { retryLimit: 0 },
      plan: {
        units: [{ title: "会失败的单元", prompt: "执行" }],
        verify: false,
        budget: { maxTotalTokens: 10_000_000, maxWallMs: 86_400_000 },
      },
    });
    const started = await engine.startCampaign(req);
    assert.equal(started.ok, true, JSON.stringify(started.errors));
    const id = started.campaign.id;
    await settle(engine, id, { timeoutMs: 5000 });
    const full = store.getCampaign(id);
    assert.equal(full.status, "blocked", JSON.stringify(full.blocked));
    const entries = full.usage.entries;
    assert.equal(entries.length, 3, "error.receipts + error.usageReceipts 每张收据一条 entry");
    const byId = new Map(entries.map((e) => [e.receiptId, e]));
    assert.equal(byId.get(e1.receiptId).known, true);
    assert.equal(byId.get(e1.receiptId).input, 60);
    assert.equal(byId.get(e1.receiptId).output, 9);
    assert.equal(byId.get(e1.receiptId).grossTokens, 76);
    assert.equal(byId.get(e2.receiptId).known, true);
    assert.equal(byId.get(e2.receiptId).input, 20);
    assert.equal(byId.get(e2.receiptId).output, 3);
    assert.equal(byId.get(e2.receiptId).grossTokens, 23);
    assert.equal(byId.get(e3.receiptId).known, false);
    assert.equal(byId.get(e3.receiptId).input, null);
    assert.equal(byId.get(e3.receiptId).output, null);
    assert.equal(full.receipts.totals.calls, 3);
    assert.equal(full.receipts.totals.known, 2);
    assert.equal(full.receipts.totals.unknown, 1);
    assert.equal(full.receipts.totals.grossTokens, 76 + 23);
  } finally { cleanup(); }
});
