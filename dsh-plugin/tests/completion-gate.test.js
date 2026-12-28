/**
 * completion-gate.test.js — 完成闸门回归：required verification 未收口时，
 * campaign 不得被交付/验收为 completed，投影不得把待验证算成 passed；
 * 显式 verify:false（lead-self）只标未验证：不得交付/验收，投影不得为 passed。
 */
import assert from "node:assert/strict";
import test from "node:test";
import { ClusterEngine } from "../lib/engine.js";
import { LedgerStore } from "../lib/ledger.js";
import { PanelServer } from "../lib/server.js";
import { deriveCampaignState } from "../lib/state-view.js";
import { renderCampaign } from "../lib/tools.js";
import { withTempDir } from "./fake-runner.mjs";

const MODEL_CATALOG = [{ provider: "moonshot", model: "kimi-k3", name: "Kimi K3", tier: 3 }];
const at = new Date().toISOString();
const ACCEPTED_UNIT = { id: "u1", nodeId: "u1", status: "accepted", producerEnded: true, verified: true, validated: true, evidenceComplete: true };

function makeEngine(dir) {
  return new ClusterEngine({ get: () => null }, {
    store: new LedgerStore(dir), runner: {}, config: { modelCatalog: MODEL_CATALOG }, logger: () => {},
  });
}
function campaignOf(id, over = {}) {
  return {
    id, objective: `目标 ${id}`, status: "running", createdAt: at, updatedAt: at,
    nodes: [], units: [], reports: [], approvals: [], events: [], plan: { revision: 1 }, policy: {}, ...over,
  };
}
function save(engine, campaign) {
  engine.store.saveCampaign(campaign, "campaign.created", {});
  return campaign;
}
function kindsFor(engine, id) {
  return engine.store.listEntries(id).map((entry) => entry.kind);
}
const pendingVerify = {
  verification: { mode: "independent" },
  units: [{ id: "u1", nodeId: "u1", status: "submitted" }],
  nodes: [
    { id: "u1", kind: "unit", status: "completed" },
    { id: "verify", kind: "verify", status: "pending" },
  ],
};

test("completion-gate: 独立验收 pending 时 deliver/accept 均被拒，投影 verdict 不得 passed", async () => {
  const { dir, cleanup } = withTempDir("ac-completion-gate-pending-");
  try {
    const engine = makeEngine(dir);
    await engine.init();
    save(engine, campaignOf("c-pending", { ...pendingVerify }));
    const out = engine.deliver("c-pending", { by: "projectOwner" });
    assert.equal(out.ok, false);
    assert.equal(out.code, "verification_pending");
    assert.equal(out.status, 409);
    const stored = engine.store.getCampaign("c-pending");
    assert.equal(stored.status, "running", "被拒交付不得改状态");
    assert.notEqual(stored.delivery?.state, "delivered");
    assert.equal(kindsFor(engine, "c-pending").includes("campaign.delivered"), false);
    const view = deriveCampaignState(stored);
    assert.equal(view.acceptance.verdict, "not_run");
    assert.equal(view.acceptance.verifyPending, true);
    assert.equal(view.acceptance.independent, true);
    assert.equal(view.deliveryGate.ok, false);
    assert.equal(view.deliveryGate.code, "verification_pending");
    const text = renderCampaign(stored);
    assert.match(text, /独立验收：待验证/);
    assert.match(text, /不可交付（verification_pending）/);
    assert.doesNotMatch(text, /verdict passed|独立验收：已通过/);
  } finally { cleanup(); }
});

test("completion-gate: 旧快照已 delivered 但独立验收仍 pending/failed 时，人类 accept 也不得收成 completed", async () => {
  const { dir, cleanup } = withTempDir("ac-completion-gate-accept-");
  try {
    const engine = makeEngine(dir);
    await engine.init();
    save(engine, campaignOf("c-legacy-delivered", {
      ...pendingVerify, status: "delivered",
      delivery: { state: "delivered", deliveredAt: at, acceptanceOwner: "human" },
    }));
    const out = engine.accept("c-legacy-delivered", { by: "human" });
    assert.equal(out.ok, false);
    assert.equal(out.code, "verification_pending");
    assert.equal(out.status, 409);
    const stored = engine.store.getCampaign("c-legacy-delivered");
    assert.equal(stored.status, "delivered");
    assert.equal(stored.delivery.state, "delivered", "验收被拒不得写成 accepted");
    assert.equal(stored.completedAt, undefined);
    assert.equal(kindsFor(engine, "c-legacy-delivered").includes("campaign.accepted"), false);
  } finally { cleanup(); }
});

test("completion-gate: verify 被拒/单元 rejected 时 deliver 与 accept 均被拒，投影 verdict=rejected", async () => {
  const { dir, cleanup } = withTempDir("ac-completion-gate-rejected-");
  try {
    const engine = makeEngine(dir);
    await engine.init();
    const rejected = {
      verification: { mode: "independent" },
      units: [{ id: "u1", nodeId: "u1", status: "rejected", verified: false, validated: false }],
      nodes: [
        { id: "u1", kind: "unit", status: "completed" },
        { id: "verify", kind: "verify", status: "completed", verification: { acceptedUnitIds: [], checksOk: false, reasons: ["u1: 验收未接受"] } },
      ],
    };
    save(engine, campaignOf("c-rejected", rejected));
    const delivered = engine.deliver("c-rejected", { by: "projectOwner" });
    assert.equal(delivered.ok, false);
    assert.equal(delivered.code, "verification_rejected");
    save(engine, campaignOf("c-rejected-delivered", {
      ...rejected, status: "delivered", delivery: { state: "delivered", deliveredAt: at, acceptanceOwner: "human" },
    }));
    const accepted = engine.accept("c-rejected-delivered", { by: "human" });
    assert.equal(accepted.ok, false);
    assert.equal(accepted.code, "verification_rejected");
    assert.equal(engine.store.getCampaign("c-rejected-delivered").status, "delivered");
    const view = deriveCampaignState(engine.store.getCampaign("c-rejected"));
    assert.equal(view.acceptance.verdict, "rejected");
    assert.equal(view.acceptance.units.accepted, 0);
    assert.equal(view.deliveryGate.ok, false);
  } finally { cleanup(); }
});

test("completion-gate: 全部 accepted 但还有 verify 节点 pending 时 verdict 仍不得 passed；全部通过才允许交付验收", async () => {
  const { dir, cleanup } = withTempDir("ac-completion-gate-accepted-");
  try {
    const engine = makeEngine(dir);
    await engine.init();
    const goodVerify = { id: "verify-1", kind: "verify", status: "completed", verification: { acceptedUnitIds: ["u1"], checksOk: true, reasons: [] } };
    save(engine, campaignOf("c-reverify-pending", {
      verification: { mode: "independent" }, units: [ACCEPTED_UNIT],
      nodes: [{ id: "u1", kind: "unit", status: "completed" }, goodVerify, { id: "verify-2", kind: "verify", status: "pending" }],
    }));
    const pending = deriveCampaignState(engine.store.getCampaign("c-reverify-pending"));
    assert.equal(pending.acceptance.units.accepted, 1);
    assert.equal(pending.acceptance.verdict, "not_run", "仍有待验证节点不得声称 passed");
    assert.equal(pending.acceptance.verifyPending, true);
    assert.deepEqual(pending.acceptance.verifyPendingIds, ["verify-2"]);
    const blocked = engine.deliver("c-reverify-pending", { by: "projectOwner" });
    assert.equal(blocked.ok, false);
    assert.equal(blocked.code, "verification_pending");

    save(engine, campaignOf("c-passed", {
      verification: { mode: "independent" }, units: [ACCEPTED_UNIT],
      nodes: [{ id: "u1", kind: "unit", status: "completed" }, goodVerify],
    }));
    const passed = deriveCampaignState(engine.store.getCampaign("c-passed"));
    assert.equal(passed.acceptance.verdict, "passed");
    assert.equal(passed.acceptance.verifyPending, false);
    assert.equal(passed.deliveryGate.ok, true);
    assert.equal(engine.deliver("c-passed", { by: "projectOwner" }).ok, true);
    const accepted = engine.accept("c-passed", { by: "human" });
    assert.equal(accepted.ok, true);
    assert.equal(engine.store.getCampaign("c-passed").status, "completed");
  } finally { cleanup(); }
});

test("completion-gate: 未声明验收或未 accepted 的独立单元不得交付；lead-self 仅是未验证，交付/验收都被拒", async () => {
  const { dir, cleanup } = withTempDir("ac-completion-gate-modes-");
  try {
    const engine = makeEngine(dir);
    await engine.init();
    save(engine, campaignOf("c-unspecified", {
      verification: { mode: "unspecified" }, units: [{ id: "u1", nodeId: "u1", status: "submitted" }],
      nodes: [{ id: "u1", kind: "unit", status: "completed" }],
    }));
    const unspec = engine.deliver("c-unspecified", { by: "projectOwner" });
    assert.equal(unspec.ok, false);
    assert.equal(unspec.code, "verification_required");
    save(engine, campaignOf("c-independent-unaccepted", {
      verification: { mode: "independent" }, units: [{ id: "u1", nodeId: "u1", status: "submitted" }],
      nodes: [{ id: "u1", kind: "unit", status: "completed" }],
    }));
    const indep = engine.deliver("c-independent-unaccepted", { by: "projectOwner" });
    assert.equal(indep.ok, false);
    assert.equal(indep.code, "verification_incomplete");
    const indepView = deriveCampaignState(engine.store.getCampaign("c-independent-unaccepted"));
    assert.equal(indepView.acceptance.verdict, "not_run");
    assert.equal(indepView.acceptance.units.accepted, 0);
    assert.equal(indepView.deliveryGate.ok, false);

    const leadSelfOver = {
      verification: { mode: "lead-self" }, plan: { revision: 1, verify: false },
      units: [{ id: "u1", nodeId: "u1", status: "submitted", producerEnded: true, evidenceComplete: true }],
      nodes: [{ id: "u1", kind: "unit", status: "completed" }],
    };
    save(engine, campaignOf("c-lead-self", leadSelfOver));
    const view = deriveCampaignState(engine.store.getCampaign("c-lead-self"));
    assert.equal(view.acceptance.verdict, "not_run", "verify:false 不得把待验证/自验收标成 passed");
    assert.equal(view.acceptance.independent, false);
    assert.equal(view.deliveryGate.ok, false);
    assert.equal(view.deliveryGate.code, "lead_self_unverified");
    assert.equal(view.deliveryGate.independent, false);
    assert.equal(view.deliveryGate.mode, "lead-self");
    assert.match(view.deliveryGate.error, /未验证|不构成独立验收/);
    const text = renderCampaign(engine.store.getCampaign("c-lead-self"));
    assert.match(text, /独立验收：否/);
    assert.match(text, /不可交付（lead_self_unverified）/);
    assert.doesNotMatch(text, /独立验收：已通过|verdict passed/);
    const delivered = engine.deliver("c-lead-self", { by: "projectOwner" });
    assert.equal(delivered.ok, false, "显式 verify:false 不得交付");
    assert.equal(delivered.code, "lead_self_unverified");
    assert.equal(delivered.status, 409);
    const stored = engine.store.getCampaign("c-lead-self");
    assert.equal(stored.status, "running");
    assert.notEqual(stored.delivery?.state, "delivered");
    assert.equal(stored.completedAt, undefined);
    assert.equal(kindsFor(engine, "c-lead-self").includes("campaign.delivered"), false);
    assert.equal(kindsFor(engine, "c-lead-self").includes("campaign.accepted"), false);

    // 旧快照即使已 delivered，人类 accept 也不得把 lead-self 收成 completed。
    save(engine, campaignOf("c-lead-self-delivered", {
      ...leadSelfOver, status: "delivered",
      delivery: { state: "delivered", deliveredAt: at, acceptanceOwner: "human" },
    }));
    const accepted = engine.accept("c-lead-self-delivered", { by: "human" });
    assert.equal(accepted.ok, false);
    assert.equal(accepted.code, "lead_self_unverified");
    assert.equal(accepted.status, 409);
    const legacy = engine.store.getCampaign("c-lead-self-delivered");
    assert.equal(legacy.status, "delivered");
    assert.equal(legacy.delivery.state, "delivered");
    assert.equal(legacy.completedAt, undefined);
    assert.equal(kindsFor(engine, "c-lead-self-delivered").includes("campaign.accepted"), false);
    assert.equal(deriveCampaignState(legacy).acceptance.independent, false);
    assert.equal(deriveCampaignState(legacy).acceptance.verdict, "not_run");
  } finally { cleanup(); }
});

test("completion-gate: /api/campaign 详情顶层带 deliveryGate，与 /api/state 行同源；lead-self 非独立不投影 passed", async () => {
  const { dir, cleanup } = withTempDir("ac-completion-gate-detail-");
  try {
    const engine = makeEngine(dir);
    await engine.init();
    save(engine, campaignOf("c-detail-pending", { workspaceId: "ws-gate", ...pendingVerify }));
    save(engine, campaignOf("c-detail-lead-self", {
      workspaceId: "ws-gate",
      verification: { mode: "lead-self" }, plan: { revision: 1, verify: false },
      units: [{ id: "u1", nodeId: "u1", status: "submitted", producerEnded: true, evidenceComplete: true }],
      nodes: [{ id: "u1", kind: "unit", status: "completed" }],
    }));
    const server = new PanelServer({
      ctx: { get: () => null }, engine, config: { stateDir: dir, modelCatalog: MODEL_CATALOG }, logger: () => {},
    });
    const state = await server.state(new URLSearchParams("scope=all"));
    for (const id of ["c-detail-pending", "c-detail-lead-self"]) {
      const row = state.campaigns.find((item) => item.id === id);
      assert.ok(row, `/api/state 应包含 ${id}`);
      const payload = await server.campaignPayload(new URLSearchParams({ id }));
      assert.equal(payload.ok, true, JSON.stringify(payload).slice(0, 300));
      assert.deepEqual(payload.campaign.deliveryGate, row.deliveryGate, "详情 campaign 顶层 deliveryGate 应与 /api/state 行同源同形");
      assert.deepEqual(payload.summary.deliveryGate, row.deliveryGate);
    }
    const pendingRow = state.campaigns.find((item) => item.id === "c-detail-pending");
    assert.equal(pendingRow.deliveryGate.ok, false);
    assert.equal(pendingRow.deliveryGate.code, "verification_pending");
    const pendingDetail = await server.campaignPayload(new URLSearchParams({ id: "c-detail-pending" }));
    assert.equal(pendingDetail.campaign.deliveryGate.code, "verification_pending");
    assert.equal(pendingDetail.campaign.acceptance.verdict, "not_run");

    const leadRow = state.campaigns.find((item) => item.id === "c-detail-lead-self");
    const leadDetail = await server.campaignPayload(new URLSearchParams({ id: "c-detail-lead-self" }));
    assert.equal(leadDetail.campaign.acceptance.independent, false);
    assert.equal(leadDetail.campaign.acceptance.verificationMode, "lead-self");
    assert.equal(leadDetail.campaign.acceptance.verdict, "not_run", "lead-self 绝不能投影 passed");
    assert.equal(leadDetail.campaign.deliveryGate.ok, false);
    assert.equal(leadDetail.campaign.deliveryGate.code, "lead_self_unverified");
    assert.equal(leadDetail.campaign.deliveryGate.independent, false);
    assert.equal(leadDetail.campaign.deliveryGate.mode, "lead-self");
    assert.equal(leadRow.deliveryGate.ok, false);
    assert.equal(leadRow.deliveryGate.code, "lead_self_unverified");
  } finally { cleanup(); }
});

test("completion-gate: /api/state 投影带 acceptance/deliveryGate，不把 pending 显示为 passed/completed", async () => {
  const { dir, cleanup } = withTempDir("ac-completion-gate-state-");
  try {
    const engine = makeEngine(dir);
    await engine.init();
    save(engine, campaignOf("c-state", { workspaceId: "ws-gate", ...pendingVerify }));
    const server = new PanelServer({
      ctx: { get: () => null }, engine, config: { stateDir: dir, modelCatalog: MODEL_CATALOG }, logger: () => {},
    });
    const state = await server.state(new URLSearchParams("scope=all"));
    const campaign = state.campaigns.find((item) => item.id === "c-state");
    assert.ok(campaign);
    assert.notEqual(campaign.status, "completed");
    assert.notEqual(campaign.status, "delivered");
    assert.equal(campaign.acceptance.verdict, "not_run");
    assert.equal(campaign.acceptance.verifyPending, true);
    assert.equal(campaign.acceptance.units.accepted, 0);
    assert.equal(campaign.acceptance.units.total, 1);
    assert.equal(campaign.deliveryGate.ok, false);
    assert.equal(campaign.deliveryGate.code, "verification_pending");
  } finally { cleanup(); }
});
