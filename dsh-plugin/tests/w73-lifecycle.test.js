/**
 * W73 lifecycle：取消可问责（reason 必填 + cancelImpact 落账/回执）、
 * 取消影响渲染与 SKILL_VERSION 同步。
 */
import assert from "node:assert/strict";
import test from "node:test";
import { ClusterEngine, buildCancelImpact } from "../lib/engine.js";
import { LedgerStore } from "../lib/ledger.js";
import { SKILL_VERSION, RUNTIME_CAPABILITIES, buildRuntimeInfo } from "../lib/runtime-info.js";
import { renderCancelImpact } from "../lib/tools.js";
import { MODEL_CATALOG, makeEngine, makeRunner, withTempDir } from "./fake-runner.mjs";

const at = "2026-12-19T01:00:00.000Z";
function manualCampaign(id, over = {}) {
  return {
    id, objective: `目标 ${id}`, status: "running", stage: "S1", topology: "single",
    createdAt: at, updatedAt: at, verification: { mode: "independent" },
    units: [
      { id: "u1", nodeId: "u1", status: "accepted" },
      { id: "u2", nodeId: "u2", status: "submitted" },
      { id: "u3", nodeId: "u3", status: "pending" },
    ],
    nodes: [
      { id: "u1", kind: "unit", status: "completed", tokens: { input: 100, output: 20 } },
      { id: "u2", kind: "unit", status: "running", attempts: 1 },
      { id: "u3", kind: "unit", status: "queued", attempts: 1 },
    ],
    reports: [], approvals: [], events: [], questions: [], plan: { revision: 1 }, policy: {},
    ...over,
  };
}

test("W73 engine: cancel(reason) 落 ledger reason+impact、返回 cancelImpact；旧调用无 reason 仍兼容", async () => {
  const { dir, cleanup } = withTempDir("ac-w73-cancel-");
  const runner = makeRunner();
  const { engine, store } = makeEngine(dir, runner, { modelCatalog: MODEL_CATALOG, deferSupervisorStart: true, supervisorIntervalMs: 86_400_000 });
  try {
    await engine.init();
    store.saveCampaign(manualCampaign("c-w73"), "campaign.created", {});
    const result = engine.cancel("c-w73", { actor: { kind: "agent", sessionId: "s" }, reason: "  预算耗尽；残留 u2/u3 另开，不再自动恢复  " });
    assert.equal(result.ok, true);
    assert.deepEqual(result.cancelImpact.units, { accepted: 1, total: 3 });
    assert.equal(result.cancelImpact.nodes.running, 1);
    assert.equal(result.cancelImpact.nodes.queued, 1);
    assert.equal(result.cancelImpact.nodes.inFlight, 2);
    assert.equal(result.cancelImpact.tokens.total, 120, "沿用 totalTokens/scorecard 口径");
    assert.equal(result.cancelImpact.tokens.unknown, false);
    const entry = store.listEntries("c-w73").filter((e) => e.kind === "campaign.cancelled").at(-1);
    assert.ok(entry, "campaign.cancelled 落账");
    assert.equal(entry.payload.reason, "预算耗尽；残留 u2/u3 另开，不再自动恢复");
    assert.deepEqual(entry.payload.impact, result.cancelImpact);
    const stored = store.getCampaign("c-w73");
    assert.equal(stored.cancelReason, "预算耗尽；残留 u2/u3 另开，不再自动恢复");
    assert.equal(stored.status, "cancelled");
    assert.equal(stored.nodes.find((n) => n.id === "u2").status, "failed");
    assert.equal(engine.verifyLedger().ok, true);

    // 旧调用（无 reason）仍可取消：reason=null、impact 仍记录。
    store.saveCampaign(manualCampaign("c-w73-legacy"), "campaign.created", {});
    const legacy = engine.cancel("c-w73-legacy");
    assert.equal(legacy.ok, true);
    assert.equal(legacy.campaign.status, "cancelled");
    const legacyEntry = store.listEntries("c-w73-legacy").filter((e) => e.kind === "campaign.cancelled").at(-1);
    assert.equal(legacyEntry.payload.reason, null);
    assert.equal(legacyEntry.payload.impact.units.total, 3);

    // reason 按 Unicode 码点保留：300 个 emoji 不被 UTF-16 slice 截成 250 个/半个代理对。
    const emojiReason = "🚦".repeat(300);
    store.saveCampaign(manualCampaign("c-w73-emoji"), "campaign.created", {});
    const emojiResult = engine.cancel("c-w73-emoji", { reason: emojiReason });
    assert.equal(emojiResult.ok, true);
    assert.equal(store.getCampaign("c-w73-emoji").cancelReason, emojiReason);
    assert.equal(Array.from(store.getCampaign("c-w73-emoji").cancelReason).length, 300);
    const longEmoji = "🚦".repeat(501);
    store.saveCampaign(manualCampaign("c-w73-emoji-long"), "campaign.created", {});
    engine.cancel("c-w73-emoji-long", { reason: longEmoji });
    assert.equal(store.getCampaign("c-w73-emoji-long").cancelReason, "🚦".repeat(500));
  } finally { cleanup(); }
});

test("W73 buildCancelImpact: unknown/未计量不当 0；纯函数边界", () => {
  const unknownUsage = { totals: { entries: 2, unknown: true, known: true, input: 10, output: 2 } };
  const unknown = buildCancelImpact(
    manualCampaign("c-unknown", { receipts: { totals: { calls: 2, known: 1, unknown: 1, grossTokens: 12 } } }),
    { input: 10, output: 2 }, unknownUsage,
  );
  assert.equal(unknown.tokens.total, 12);
  assert.equal(unknown.tokens.unknown, true, "有 unknown 收据即未知，不能声称 known");
  assert.equal(unknown.tokens.known, false);
  assert.equal(unknown.tokens.unknownReceipts, 1);

  const unmeteredCampaign = manualCampaign("c-unmetered", {
    nodes: [{ id: "u1", kind: "unit", status: "running" }],
    units: [{ id: "u1", nodeId: "u1", status: "pending" }],
  });
  const unmetered = buildCancelImpact(unmeteredCampaign, { input: 0, output: 0 }, { totals: { entries: 0, known: false, unknown: false } });
  assert.equal(unmetered.tokens.total, null, "没有任何计量证据时 total 不得为 0");
  assert.equal(unmetered.tokens.unknown, true);
  assert.equal(unmetered.tokens.unmetered, true);
  assert.equal(unmetered.tokens.known, false);
  assert.deepEqual(unmetered.units, { accepted: 0, total: 1 });
  assert.equal(unmetered.nodes.running, 1);

  // 收据缺口（missing/pending expectations）不增加 unknown 计数，但预算覆盖不可靠：总量只能是已知下界。
  const coverageGap = buildCancelImpact(
    manualCampaign("c-gap", { receipts: { totals: { calls: 1, known: 1, unknown: 0 }, coverage: { reliable: false, status: "lower_bound_only", missingExpectations: 1, pendingExpectations: 0 } } }),
    { input: 100, output: 20 }, { totals: { entries: 1, unknown: false, known: true } },
  );
  assert.equal(coverageGap.tokens.total, 120);
  assert.equal(coverageGap.tokens.known, false, "coverage.reliable=false 不得声称已计量完整");
  assert.equal(coverageGap.tokens.unknown, true);
  assert.equal(coverageGap.tokens.unmetered, false);
  assert.equal(coverageGap.tokens.coverageIncomplete, true);
  assert.match(renderCancelImpact(coverageGap), /已知下界，覆盖不完整（收据缺口\/待结算）未当 0/);
});

test("W73/W77 版本：内部 SKILL_VERSION 与 capabilities 同步（不展示给项目负责人；runtime/package version 不变）", () => {
  assert.equal(SKILL_VERSION, "44");
  assert.equal(RUNTIME_CAPABILITIES.skillVersion, "44");
  // 这里只验证缺失副本时回退当前 SKILL_VERSION。
  const info = buildRuntimeInfo({
    version: "test",
    skill: { status: "missing", installedVersion: null },
    promptCraftSkill: { status: "missing", installedVersion: null },
  });
  assert.equal(info.skillVersion, 44);
  assert.equal(info.capabilities.skillVersion, "44");
});
