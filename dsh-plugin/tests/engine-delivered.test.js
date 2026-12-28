/**
 * engine-delivered.test.js — 0012 §5/§6：非终态 delivered 状态机、目标双条件收口、宿主角。
 *
 * 覆盖：
 * - deliver 把 campaign 推到非终态 delivered（仍被 tick 看见，但不占执行位）；
 * - 状态不符一律 fail-closed（blocked 不能交付；未交付不能验收）；
 * - accept 幂等；reject 回到 planned 并让 planRevision+1；
 * - 目标完成双条件：全部 accepted 且无 open duty；违反记 goal.premature_complete 并重开；
 * - /api/state 投影带 projectOwner / duty / delivery 字段。
 */
import assert from "node:assert/strict";
import test from "node:test";
import { ClusterEngine } from "../lib/engine.js";
import { LedgerStore } from "../lib/ledger.js";
import { PanelServer } from "../lib/server.js";
import { withTempDir } from "./fake-runner.mjs";

const MODEL_CATALOG = [
  { provider: "moonshot", model: "kimi-k3", name: "Kimi K3", tier: 3 },
];

function makeEngine(dir, { config = {}, ctx = { get: () => null }, logger = () => {}, runner = {} } = {}) {
  return new ClusterEngine(ctx, {
    store: new LedgerStore(dir),
    runner,
    config: { modelCatalog: MODEL_CATALOG, ...config },
    logger,
  });
}

function campaignOf(id, over = {}) {
  const at = new Date().toISOString();
  return {
    id,
    objective: `目标 ${id}`,
    status: "running",
    createdAt: at,
    updatedAt: at,
    nodes: [],
    units: [],
    reports: [],
    approvals: [],
    events: [],
    plan: { revision: 1 },
    policy: {},
    ...over,
  };
}

function save(engine, campaign) {
  engine.store.saveCampaign(campaign, "campaign.created", {});
  return campaign;
}

/** 正常自动收口后、尚未经过人类验收的快照（completed + finalized.status=completed + delivery=working）。 */
function autoCompletedCampaign(id, over = {}) {
  const at = "2026-12-20T00:00:00.000Z";
  return campaignOf(id, {
    status: "completed",
    completedAt: at,
    finalizedAt: at,
    finalized: { at, status: "completed", executionRevision: null, residuals: [] },
    ...over,
  });
}

function kindsFor(engine, campaignId) {
  return engine.store.listEntries(campaignId).map((entry) => entry.kind);
}

/**
 * 等交付触发的异步汇报投递先把结果写回（默认没有监工 → retrying），
 * 避免旧实例迟到的回写盖过随后重载出来的新投影。
 */
async function settleReportDelivery(engine, campaignId) {
  for (let i = 0; i < 100; i += 1) {
    const report = engine.store.getCampaign(campaignId)?.reports?.at(-1);
    if (Number(report?.deliveryAttempts) >= 1) return;
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
  throw new Error(`report delivery did not settle for ${campaignId}`);
}

test("delivered: 交付后停在非终态，tick 仍看得到但不再驱动执行", async () => {
  const { dir, cleanup } = withTempDir("agent-cluster-delivered-");
  try {
    const engine = makeEngine(dir);
    await engine.init();
    save(engine, campaignOf("c1"));
    const out = engine.deliver("c1");
    assert.equal(out.ok, true);
    assert.equal(out.status, "delivered");
    assert.equal(out.delivery.state, "delivered");
    const campaign = engine.store.getCampaign("c1");
    assert.equal(campaign.status, "delivered", "delivered 不是终态");
    assert.equal(campaign.delivery.state, "delivered");
    assert.equal(campaign.plan.revision, 1);

    const tick = await engine.supervisorTick();
    assert.equal(tick.ticked, true);
    assert.deepEqual(tick.driven, [], "delivered 不占执行位");
    assert.deepEqual(tick.blocked, [], "delivered 也不算 blocked");

    // 状态不符 fail-closed：blocked 不能交付。
    save(engine, campaignOf("c2", { status: "blocked", blocked: { code: "x", reason: "停批" } }));
    const bad = engine.deliver("c2");
    assert.equal(bad.ok, false);
    assert.equal(bad.code, "deliver_invalid_status");
  } finally {
    cleanup();
  }
});

test("delivered: accept 幂等且收口；accept 只认 delivered", async () => {
  const { dir, cleanup } = withTempDir("agent-cluster-delivered-accept-");
  try {
    const engine = makeEngine(dir);
    await engine.init();
    save(engine, campaignOf("c1"));
    // 未交付不能验收。
    const pre = engine.accept("c1");
    assert.equal(pre.ok, false);
    assert.equal(pre.code, "not_delivered");

    engine.deliver("c1");
    const first = engine.accept("c1");
    assert.equal(first.ok, true);
    assert.equal(first.goal.ok, true);
    assert.equal(first.goal.goalId, null);
    const accepted = engine.store.getCampaign("c1");
    assert.equal(accepted.status, "completed");
    assert.equal(accepted.finalizedAt != null, true);

    const second = engine.accept("c1");
    assert.equal(second.ok, true);
    assert.equal(second.duplicate, true, "重复回执幂等，不重复写账本");
    assert.equal(kindsFor(engine, "c1").filter((kind) => kind === "campaign.accepted").length, 1);
  } finally {
    cleanup();
  }
});

test("delivered: reject 让 revision+1 并回到 planned，留可审计记录", async () => {
  const { dir, cleanup } = withTempDir("agent-cluster-delivered-reject-");
  const quoteHash = "r".repeat(64);
  try {
    const engine = makeEngine(dir);
    await engine.init();
    save(engine, campaignOf("c1"));
    engine.deliver("c1");
    // reject 会触发重排调度；单测只验状态机，因此把调度摘掉（调度由 engine-runtime 覆盖）。
    const schedule = engine.schedule;
    engine.schedule = () => {};
    const out = engine.reject("c1", { reason: "证据不足", quoteHash });
    assert.equal(out.ok, true);
    assert.equal(out.revision, 2);
    const campaign = engine.store.getCampaign("c1");
    assert.equal(campaign.status, "planned");
    assert.equal(campaign.plan.revision, 2);
    assert.equal(campaign.delivery.state, "rejected");
    assert.equal(campaign.delivery.rejectionReason, "证据不足");
    assert.equal(campaign.delivery.rejectedQuoteHash, quoteHash);
    assert.equal(engine.deliveryOf(campaign).rejectedQuoteHash, quoteHash);
    assert.equal(campaign.correction.reason, "证据不足");
    assert.equal(kindsFor(engine, "c1").includes("campaign.rejected"), true);
    const rejectedEntry = engine.store.listEntries("c1")
      .filter((entry) => entry.kind === "campaign.rejected").at(-1);
    assert.equal(rejectedEntry.payload.quoteHash, quoteHash, "campaign.rejected 账本 payload 要带 quoteHash");
    // 重复打回幂等，不重复涨 revision。
    const again = engine.reject("c1", { reason: "再拒一次" });
    assert.equal(again.ok, true);
    assert.equal(again.duplicate, true);
    assert.equal(engine.store.getCampaign("c1").plan.revision, 2);
    engine.schedule = schedule;

    // 重载后 rejectedQuoteHash 与账本 payload 仍在；重载的 planned 单子会触发重排，
    // 因此先摘掉 schedule，避免后台执行。
    const reloaded = makeEngine(dir);
    reloaded.schedule = () => {};
    await reloaded.init();
    const persisted = reloaded.store.getCampaign("c1");
    assert.equal(persisted.delivery.state, "rejected");
    assert.equal(persisted.delivery.rejectedQuoteHash, quoteHash);
    assert.equal(reloaded.deliveryOf(persisted).rejectedQuoteHash, quoteHash);
    assert.equal(
      reloaded.store.listEntries("c1").filter((entry) => entry.kind === "campaign.rejected").at(-1).payload.quoteHash,
      quoteHash,
    );
  } finally {
    cleanup();
  }
});

test("goal: 全部 accepted + 无 open duty 才收口；违反记 goal.premature_complete 并重开", async () => {
  const { dir, cleanup } = withTempDir("agent-cluster-delivered-goal-");
  try {
    const engine = makeEngine(dir);
    await engine.init();
    save(engine, campaignOf("c1", { goalId: "g-1" }));
    save(engine, campaignOf("c2", { goalId: "g-1" }));

    engine.deliver("c1");
    const partial = engine.accept("c1");
    assert.equal(partial.ok, true);
    assert.equal(partial.goal.ok, false);
    assert.equal(partial.goal.reopened, true);
    assert.equal(engine.store.getCampaign("c1").goal.premature != null, true);
    assert.equal(kindsFor(engine, "c1").includes("goal.premature_complete"), true);
    assert.equal(
      engine.duty.list({ kind: "goal.premature_complete", state: "open" }).length,
      1,
      "目标未完成落 duty，而不是只写个字段",
    );

    engine.deliver("c2");
    const done = engine.accept("c2");
    assert.equal(done.ok, true);
    assert.equal(done.goal.ok, true);
    assert.equal(engine.store.getCampaign("c1").goal.premature, null, "目标收口后清掉 premature 标记");
    assert.equal(engine.duty.list({ kind: "goal.premature_complete", state: "open" }).length, 0);
    // 目标收口的账本落在「另一个 campaign」上；当前 campaign 记的是 campaign.accepted。
    assert.equal(kindsFor(engine, "c1").includes("goal.completed"), true);
  } finally {
    cleanup();
  }
});

test("goal: 同目标还有 open duty 时不能收口", async () => {
  const { dir, cleanup } = withTempDir("agent-cluster-delivered-goal-duty-");
  try {
    const engine = makeEngine(dir);
    await engine.init();
    save(engine, campaignOf("c1", { goalId: "g-2", workspaceId: "ws-1" }));
    save(engine, campaignOf("c2", { goalId: "g-2", workspaceId: "ws-1" }));
    engine.deliver("c1");
    assert.equal(engine.accept("c1").goal.ok, false);

    // 被验收 campaign 自己的 duty 会随验收结案；真正能卡住目标的是「同目标另一个 campaign」
    // 还没解决的待办。用 node.failed（真实故障类）来构造。
    engine.duty.enqueue({
      workspaceId: "ws-1",
      campaignId: "c1",
      kind: "node.failed",
      revision: 1,
      payload: { nodeId: "n1" },
    });
    const blocker = engine.duty.list({ campaignId: "c1", kind: "node.failed" })[0];
    engine.deliver("c2");
    const out = engine.accept("c2");
    assert.equal(out.goal.ok, false);
    assert.equal(
      out.goal.missing.some((item) => (item.duties || []).includes(blocker.id)),
      true,
      "未结案的 node.failed 必须出现在 missing 里",
    );
    // 阻断办法写明：把目标级待办结案后才能再收口（双条件里的「无 open duty」）。
    engine.duty.ack(blocker.id, { resolvedBy: "human" });
    const status = engine.goalStatus("g-2");
    assert.equal(status.allAccepted, true);
    assert.deepEqual(status.openDuties, []);
  } finally {
    cleanup();
  }
});

test("server: /api/state 与 /api/projectOwners 投影带 projectOwner / duty / delivery 字段", async () => {
  const { dir, cleanup } = withTempDir("agent-cluster-delivered-state-");
  try {
    const engine = makeEngine(dir);
    await engine.init();
    engine.claimProjectOwner({ workspaceId: "ws-1", sessionId: "sess-project-owner-1", agentName: "项目负责人一号" });
    save(engine, campaignOf("c1", { workspaceId: "ws-1", goalId: "g-1" }));
    engine.deliver("c1");

    const server = new PanelServer({
      ctx: { get: () => null },
      engine,
      config: { stateDir: dir, modelCatalog: MODEL_CATALOG },
      logger: () => {},
    });
    const state = await server.state(new URLSearchParams("scope=all"));
    assert.equal(state.ok, true);
    assert.equal(typeof state.duty.counts, "object");
    assert.equal(typeof state.duty.tickSeq, "number");

    const workspace = state.projectOwners.workspaces.find((item) => item.workspaceId === "ws-1");
    assert.equal(workspace.primary.sessionId, "sess-project-owner-1");
    assert.equal(workspace.primary.name, "项目负责人一号");

    const campaign = state.campaigns.find((item) => item.id === "c1");
    assert.equal(campaign.projectOwnerId, workspace.primary.projectOwnerId);
    assert.equal(campaign.projectOwnerName, "项目负责人一号");
    assert.equal(campaign.deliveryState, "delivered");
    assert.equal(campaign.goalId, "g-1");
    assert.equal(typeof campaign.heartbeatAt === "string" || campaign.heartbeatAt === null, true);

    const projectOwners = server.projectOwnersView();
    assert.equal(projectOwners.workspaces.length >= 1, true);
    assert.equal(typeof projectOwners.epoch, "number");
  } finally {
    cleanup();
  }
});
test("delivered/冻结态: pause/resume/cancel 409 拒绝，状态/未确认报告/账本不变；人类 accept 仍正常", async () => {
  const { dir, cleanup } = withTempDir("agent-cluster-delivered-control-");
  const at = new Date().toISOString();
  try {
    const engine = makeEngine(dir);
    await engine.init();
    const report = { id: "rep-1", kind: "p0", ackState: "unacked", text: "【已交付待验收】" };
    save(engine, campaignOf("c-delivered", {
      status: "delivered",
      deliveredAt: at,
      delivery: { state: "delivered", deliveredAt: at, acceptanceOwner: "human" },
      reports: [report],
    }));
    const snapshot = JSON.stringify(engine.store.getCampaign("c-delivered"));
    const ledgerBefore = JSON.stringify(engine.store.listEntries("c-delivered"));
    for (const action of ["pause", "resume", "cancel"]) {
      const out = engine[action]("c-delivered", { actor: "agent:test" });
      assert.equal(out.ok, false, `${action} 不得改写 delivered`);
      assert.equal(out.status, 409, `${action} 拒绝须带 409`);
      assert.equal(out.code, "campaign_terminal");
    }
    assert.equal(JSON.stringify(engine.store.getCampaign("c-delivered")), snapshot, "delivered 快照必须原样");
    assert.equal(JSON.stringify(engine.store.listEntries("c-delivered")), ledgerBefore, "被拒控制动作不得写账本");
    const stored = engine.store.getCampaign("c-delivered");
    assert.equal(stored.status, "delivered");
    assert.equal(stored.delivery.state, "delivered");
    assert.equal(stored.deliveredAt, at);
    assert.equal(stored.completedAt, undefined);
    assert.equal(stored.reports[0].ackState, "unacked", "resume 不得撤未确认 P0");
    assert.equal(stored.reports[0].ackReason, undefined);

    // 人类验收路径不受守卫影响（delivered → completed）。
    const accepted = engine.accept("c-delivered", { by: "human" });
    assert.equal(accepted.ok, true);
    assert.equal(engine.store.getCampaign("c-delivered").status, "completed");
    assert.equal(engine.store.getCampaign("c-delivered").reports[0].ackState, "unacked");
    // 收成 completed 后仍拒绝控制动作。
    for (const action of ["pause", "resume", "cancel"]) {
      const out = engine[action]("c-delivered", { actor: "agent:test" });
      assert.equal(out.ok, false);
      assert.equal(out.status, 409);
      assert.equal(out.code, "campaign_terminal");
    }

    // 旧快照的 accepted/rejected 交付回执态同样冻结。
    for (const status of ["accepted", "rejected"]) {
      save(engine, campaignOf(`c-${status}`, {
        status,
        delivery: { state: status, acceptanceOwner: "human" },
        reports: [{ ...report, id: `rep-${status}` }],
      }));
      const before = JSON.stringify(engine.store.getCampaign(`c-${status}`));
      for (const action of ["pause", "resume", "cancel"]) {
        const out = engine[action](`c-${status}`, { actor: "agent:test" });
        assert.equal(out.ok, false, `${status} 不得被 ${action} 改写`);
        assert.equal(out.status, 409);
        assert.equal(out.code, "campaign_terminal");
      }
      assert.equal(JSON.stringify(engine.store.getCampaign(`c-${status}`)), before);
    }
  } finally { cleanup(); }
});

test("paused → resume 仍正常（控制守卫不误伤）", async () => {
  const { dir, cleanup } = withTempDir("agent-cluster-paused-resume-");
  const at = new Date().toISOString();
  try {
    const engine = makeEngine(dir);
    await engine.init();
    save(engine, campaignOf("c-paused", { status: "paused", pausedAt: at }));
    const schedule = engine.schedule;
    engine.schedule = () => {};
    try {
      const out = engine.resume("c-paused", { actor: "agent:test" });
      assert.equal(out.ok, true);
      const stored = engine.store.getCampaign("c-paused");
      assert.equal(stored.pausedAt, at);
      assert.notEqual(stored.status, "paused");
      assert.equal(kindsFor(engine, "c-paused").includes("campaign.resumed"), true);
    } finally {
      engine.schedule = schedule;
    }
  } finally { cleanup(); }
});

test("delivered: 自动 completed 未验收可补交付；pendingItems 在投影/报告/账本/重载后仍在，accept 记 quoteHash 且不可再交付", async () => {
  const { dir, cleanup } = withTempDir("agent-cluster-delivered-auto-completed-");
  const pending = ["确认验收口径", "补一份证据"];
  const evidenceHash = "e".repeat(64);
  const quoteHash = "q".repeat(64);
  try {
    const engine = makeEngine(dir);
    await engine.init();
    save(engine, autoCompletedCampaign("c-auto"));
    assert.equal(engine.deliveryOf(engine.store.getCampaign("c-auto")).state, "working", "起点是未验收的 working");

    const out = engine.deliver("c-auto", { pendingItems: pending, evidenceHash, by: "projectOwner:test" });
    assert.equal(out.ok, true, JSON.stringify(out));
    assert.equal(out.status, "delivered");
    assert.deepEqual(out.delivery.pendingItems, pending);

    const campaign = engine.store.getCampaign("c-auto");
    assert.equal(campaign.status, "delivered");
    assert.equal(campaign.delivery.state, "delivered");
    assert.deepEqual(campaign.delivery.pendingItems, pending);
    assert.deepEqual(engine.deliveryOf(campaign).pendingItems, pending);

    const deliveredEntry = engine.store.listEntries("c-auto")
      .filter((entry) => entry.kind === "campaign.delivered").at(-1);
    assert.ok(deliveredEntry, "deliver 必须落 campaign.delivered 账本");
    assert.deepEqual(deliveredEntry.payload.pendingItems, pending, "账本 payload 要带 pendingItems");

    const p0 = campaign.reports.filter((report) => report.kind === "p0").at(-1);
    assert.ok(p0, "deliver 必须发 P0 待验收报告");
    assert.deepEqual(p0.pendingItems, pending, "P0 report entry 要带 pendingItems");
    assert.match(p0.text, /待确认：确认验收口径；补一份证据/);
    await settleReportDelivery(engine, "c-auto");

    // 重启/重载：新 store + 新 engine 从同一目录恢复，投影、账本、报告都还在。
    const reloaded = makeEngine(dir);
    await reloaded.init();
    const afterReload = reloaded.store.getCampaign("c-auto");
    assert.equal(afterReload.status, "delivered");
    assert.deepEqual(afterReload.delivery.pendingItems, pending);
    assert.deepEqual(reloaded.deliveryOf(afterReload).pendingItems, pending);
    assert.deepEqual(
      reloaded.store.listEntries("c-auto").filter((entry) => entry.kind === "campaign.delivered").at(-1).payload.pendingItems,
      pending,
    );
    const reloadedP0 = afterReload.reports.filter((report) => report.kind === "p0").at(-1);
    assert.deepEqual(reloadedP0.pendingItems, pending, "重载后 P0 报告仍带 pendingItems");
    assert.equal(reloaded.verifyLedger().ok, true);

    // accept 收口并把人类委托人原话 hash 写进 delivery 投影与 campaign.accepted 账本。
    const accepted = reloaded.accept("c-auto", { by: "human", quoteHash });
    assert.equal(accepted.ok, true, JSON.stringify(accepted));
    const acceptedCampaign = reloaded.store.getCampaign("c-auto");
    assert.equal(acceptedCampaign.status, "completed");
    assert.equal(acceptedCampaign.delivery.state, "accepted");
    assert.equal(acceptedCampaign.delivery.acceptedQuoteHash, quoteHash);
    assert.equal(reloaded.deliveryOf(acceptedCampaign).acceptedQuoteHash, quoteHash);
    assert.deepEqual(acceptedCampaign.delivery.pendingItems, pending, "accept 不得丢掉交付时挂的 pendingItems");
    const acceptedEntry = reloaded.store.listEntries("c-auto")
      .filter((entry) => entry.kind === "campaign.accepted").at(-1);
    assert.ok(acceptedEntry, "accept 必须落 campaign.accepted 账本");
    assert.equal(acceptedEntry.payload.quoteHash, quoteHash, "campaign.accepted 账本 payload 要带 quoteHash");

    // 再次重启：acceptedQuoteHash 与账本 payload 都已持久化。
    const again = makeEngine(dir);
    await again.init();
    const persisted = again.store.getCampaign("c-auto");
    assert.equal(persisted.status, "completed");
    assert.equal(persisted.delivery.acceptedQuoteHash, quoteHash);
    assert.equal(again.deliveryOf(persisted).acceptedQuoteHash, quoteHash);
    assert.equal(
      again.store.listEntries("c-auto").filter((entry) => entry.kind === "campaign.accepted").at(-1).payload.quoteHash,
      quoteHash,
    );
    assert.equal(again.verifyLedger().ok, true);

    // 已验收的 completed 不可再交付，也不得被拒后改写快照/多写账本。
    const before = JSON.stringify(again.store.getCampaign("c-auto"));
    const denied = again.deliver("c-auto", { pendingItems: ["不应落盘"] });
    assert.equal(denied.ok, false);
    assert.equal(denied.code, "campaign_terminal");
    assert.equal(JSON.stringify(again.store.getCampaign("c-auto")), before, "被拒交付不得改写快照");
    assert.equal(
      again.store.listEntries("c-auto").filter((entry) => entry.kind === "campaign.delivered").length,
      1,
      "被拒交付不得再写 campaign.delivered",
    );
  } finally { cleanup(); }
});

test("delivered: 非 finalized.status=completed 的 completed（含 evidence-only）与 cancelled 不可补交付", async () => {
  const { dir, cleanup } = withTempDir("agent-cluster-delivered-not-auto-");
  const at = "2026-12-20T00:00:00.000Z";
  const human = { principalId: "owner:local", kind: "human", origin: "panel", trust: "verified" };
  try {
    const engine = makeEngine(dir);
    await engine.init();
    const fixtures = [
      campaignOf("c-bare", { status: "completed", completedAt: at }),
      campaignOf("c-other-final", { status: "completed", completedAt: at, finalized: { at, status: "cancelled" } }),
      campaignOf("c-cancelled", { status: "cancelled", cancelledAt: at, finalized: { at, status: "cancelled" } }),
      campaignOf("c-accepted-legacy", {
        status: "completed",
        completedAt: at,
        finalized: { at, status: "completed" },
        delivery: { state: "accepted", acceptanceOwner: "human" },
      }),
    ];
    for (const fixture of fixtures) save(engine, fixture);
    for (const fixture of fixtures) {
      const before = JSON.stringify(engine.store.getCampaign(fixture.id));
      const denied = engine.deliver(fixture.id, { pendingItems: ["不该落盘"] });
      assert.equal(denied.ok, false, `${fixture.id} 不得补交付`);
      assert.equal(denied.code, "campaign_terminal");
      assert.equal(JSON.stringify(engine.store.getCampaign(fixture.id)), before, `${fixture.id} 被拒后快照不变`);
      assert.equal(kindsFor(engine, fixture.id).includes("campaign.delivered"), false);
    }

    // evidence-only：追认出来的 completed 没有 finalized.status=completed，不是自动收口，不能补交付。
    const attached = await engine.attachSession({
      sessionId: "sess-evidence-only",
      objective: "追认已结束的会话",
      risk: "r1",
      writeMode: "readOnly",
      stage: "S1",
      mode: "evidence",
    }, human);
    assert.equal(attached.ok, true, JSON.stringify(attached));
    const evidenceCampaign = engine.store.getCampaign(attached.campaignId);
    assert.equal(evidenceCampaign.status, "completed");
    assert.equal(evidenceCampaign.adoption?.evidenceGrade, "evidence-only");
    assert.equal(evidenceCampaign.finalized?.status, undefined, "evidence-only 没有 finalized.status=completed");
    const evidenceDenied = engine.deliver(attached.campaignId, { pendingItems: ["不该落盘"] });
    assert.equal(evidenceDenied.ok, false);
    assert.equal(evidenceDenied.code, "campaign_terminal");
    assert.equal(engine.store.getCampaign(attached.campaignId).status, "completed");
    assert.equal(kindsFor(engine, attached.campaignId).includes("campaign.delivered"), false);
  } finally { cleanup(); }
});

test("delivered: deliverCampaigns 持久化 pendingItems，不再写非持久的 pendingAcceptance", async () => {
  const { dir, cleanup } = withTempDir("agent-cluster-deliver-batch-");
  const pending = ["分批确认 A", "分批确认 B"];
  try {
    const engine = makeEngine(dir);
    await engine.init();
    save(engine, autoCompletedCampaign("c-auto"));
    save(engine, campaignOf("c-run"));
    const out = await engine.deliverCampaigns({
      campaignIds: ["c-auto", "c-run"],
      evidenceHash: "f".repeat(64),
      pendingItems: pending,
      summary: "阶段交付",
      actor: { principalId: "projectOwner:sess-test", kind: "agent", origin: "tool", trust: "host" },
    });
    assert.equal(out.ok, true, JSON.stringify(out));
    assert.deepEqual(out.delivered, ["c-auto", "c-run"]);
    for (const id of ["c-auto", "c-run"]) await settleReportDelivery(engine, id);
    for (const item of out.campaigns) {
      assert.equal(item.status, "delivered");
      assert.deepEqual(item.delivery.pendingItems, pending);
    }
    for (const id of ["c-auto", "c-run"]) {
      const campaign = engine.store.getCampaign(id);
      assert.equal(campaign.status, "delivered");
      assert.equal(Object.hasOwn(campaign, "pendingAcceptance"), false, "不得再写非持久 post-assignment 字段");
      assert.deepEqual(campaign.delivery.pendingItems, pending);
      assert.deepEqual(engine.deliveryOf(campaign).pendingItems, pending);
      const deliveredEntry = engine.store.listEntries(id)
        .filter((entry) => entry.kind === "campaign.delivered").at(-1);
      assert.deepEqual(deliveredEntry.payload.pendingItems, pending);
      const p0 = campaign.reports.filter((report) => report.kind === "p0").at(-1);
      assert.deepEqual(p0.pendingItems, pending);
    }

    const reloaded = makeEngine(dir);
    await reloaded.init();
    for (const id of ["c-auto", "c-run"]) {
      const campaign = reloaded.store.getCampaign(id);
      assert.equal(campaign.status, "delivered");
      assert.equal(Object.hasOwn(campaign, "pendingAcceptance"), false);
      assert.deepEqual(campaign.delivery.pendingItems, pending);
      assert.deepEqual(reloaded.deliveryOf(campaign).pendingItems, pending);
    }
  } finally { cleanup(); }
});

test("delivered: acceptDelivery/rejectDelivery 透传 quoteHash 到 delivery 投影与账本 payload", async () => {
  const { dir, cleanup } = withTempDir("agent-cluster-delivered-quote-");
  const acceptQuote = "a".repeat(64);
  const rejectQuote = "b".repeat(64);
  try {
    const engine = makeEngine(dir);
    await engine.init();
    engine.recordInboxMessage({ id: "msg-accept", source: { kind: "user", id: "owner" }, text: "验收通过" });
    engine.recordInboxMessage({ id: "msg-reject", source: { kind: "user", id: "owner" }, text: "验收不通过" });
    save(engine, autoCompletedCampaign("c-a"));
    save(engine, campaignOf("c-r"));
    engine.deliver("c-a", { by: "projectOwner" });
    engine.deliver("c-r", { by: "projectOwner" });
    await settleReportDelivery(engine, "c-a");
    await settleReportDelivery(engine, "c-r");

    const accepted = await engine.acceptDelivery({
      campaignId: "c-a", messageId: "msg-accept", quoteHash: acceptQuote,
    });
    assert.equal(accepted.ok, true, JSON.stringify(accepted));
    const acceptedCampaign = engine.store.getCampaign("c-a");
    assert.equal(acceptedCampaign.delivery.acceptedQuoteHash, acceptQuote);
    assert.equal(engine.deliveryOf(acceptedCampaign).acceptedQuoteHash, acceptQuote);
    assert.equal(
      engine.store.listEntries("c-a").filter((entry) => entry.kind === "campaign.accepted").at(-1).payload.quoteHash,
      acceptQuote,
    );

    // reject 会触发重排调度；这里只验 quoteHash 透传，先摘掉 schedule 防后台执行。
    const schedule = engine.schedule;
    engine.schedule = () => {};
    try {
      const rejected = await engine.rejectDelivery({
        campaignId: "c-r", messageId: "msg-reject", reason: "证据不足", quoteHash: rejectQuote,
      });
      assert.equal(rejected.ok, true, JSON.stringify(rejected));
      const rejectedCampaign = engine.store.getCampaign("c-r");
      assert.equal(rejectedCampaign.delivery.rejectedQuoteHash, rejectQuote);
      assert.equal(engine.deliveryOf(rejectedCampaign).rejectedQuoteHash, rejectQuote);
      assert.equal(
        engine.store.listEntries("c-r").filter((entry) => entry.kind === "campaign.rejected").at(-1).payload.quoteHash,
        rejectQuote,
      );
    } finally {
      engine.schedule = schedule;
    }
  } finally { cleanup(); }
});
