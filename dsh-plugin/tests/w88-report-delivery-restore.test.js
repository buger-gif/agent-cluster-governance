/**
 * w88-report-delivery-restore.test.js — W88 收尾提醒在重启后的投递恢复（W88-P2）。
 *
 * 覆盖：ReportDelivery.restore 只恢复 pending/retrying 且保留失败预算；
 * 生产 CommitStore 与注入 LedgerStore 两条路径都由 Engine.init 重建队列；
 * 重启后恢复的收尾提醒在下一 tick 恰好送达一次，验收终态无需重跑。
 */
import assert from "node:assert/strict";
import test from "node:test";
import { ClusterEngine, CommitStore } from "../lib/engine.js";
import { LedgerStore } from "../lib/ledger.js";
import { ReportDelivery } from "../lib/supervisor.js";
import { waitFor, withTempDir } from "./fake-runner.mjs";

const LEAD = "sess-w88-restart-lead";
const CAMPAIGN_ID = "c-w88-restart";

function campaignOf(id, over = {}) {
  const at = "2026-12-21T00:00:00.000Z";
  return {
    id,
    objective: "重启后仍把项目收尾提醒送达",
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
    supervisor: { sessionId: LEAD, name: "项目负责人" },
    ...over,
  };
}

function makeLead(sink, failRef) {
  return {
    status: "idle",
    async steer(payload) {
      if (failRef.value) throw new Error("steer down");
      sink.push(payload);
      return { ok: true };
    },
  };
}

function ctxFor(lead) {
  return {
    get(name) {
      if (name === "agents") return { get: (sessionId) => (sessionId === LEAD ? lead : null) };
      return null;
    },
  };
}

function makeCommitEngine(dir, lead) {
  return new ClusterEngine(ctxFor(lead), {
    runner: {},
    config: {
      stateDir: dir,
      instanceId: "w88-restart",
      modelCatalog: [],
      reportRetryBackoffMs: 0,
      supervisor: { autoStart: false },
    },
    logger: () => {},
  });
}

function makeLedgerEngine(dir, lead) {
  return new ClusterEngine(ctxFor(lead), {
    store: new LedgerStore(dir),
    runner: {},
    config: {
      modelCatalog: [],
      reportRetryBackoffMs: 0,
      supervisor: { autoStart: false },
    },
    logger: () => {},
  });
}

async function settleReports(engine, campaignId) {
  await waitFor(() => {
    const queue = engine.reportDelivery.pending();
    const reports = engine.store.getCampaign(campaignId)?.reports || [];
    return queue.length === 0 && reports.every((report) => !["pending", "retrying"].includes(report.deliveryState));
  }, { label: "existing reports settled" });
}

function reminderOf(store, campaignId) {
  return (store.getCampaign(campaignId)?.reports || [])
    .find((report) => report.maintenanceReview === "post-acceptance");
}

function reportTexts(sink) {
  return sink.map((payload) => payload?.content?.map((part) => part?.text || "").join("") || "").join("\n");
}

/**
 * 同一流程跑两种 store：先让验收收尾提醒投递失败并持久化 retrying，关闭实例后
 * 用同一状态目录重开，断言只凭持久化的 campaign.reports 重建队列并送达一次。
 */
async function exerciseRestart(makeEngine, { expectCommitStore = false } = {}) {
  const { dir, cleanup } = withTempDir("ac-w88-restart-");
  let engine1 = null;
  let engine2 = null;
  try {
    const sink1 = [];
    const failRef = { value: false };
    engine1 = makeEngine(dir, makeLead(sink1, failRef));
    await engine1.init();
    if (expectCommitStore) assert.ok(engine1.store instanceof CommitStore);
    engine1.store.saveCampaign(campaignOf(CAMPAIGN_ID), "campaign.created", {});
    assert.equal(engine1.deliver(CAMPAIGN_ID).ok, true);
    await settleReports(engine1, CAMPAIGN_ID);

    failRef.value = true;
    const accepted = engine1.accept(CAMPAIGN_ID);
    assert.equal(accepted.ok, true);
    assert.equal(accepted.status, "completed");
    await waitFor(() => {
      const reminder = reminderOf(engine1.store, CAMPAIGN_ID);
      return reminder?.deliveryState === "retrying" && reminder?.deliveryAttempts === 1;
    }, { label: "stewardship reminder persisted as retrying" });
    const before = reminderOf(engine1.store, CAMPAIGN_ID);
    assert.match(before.deliveryError, /steer down/);
    assert.equal(engine1.reportDelivery.get(before.id).attempts, 1);
    const closed = engine1.close();
    assert.equal(closed.released, expectCommitStore, "重启前释放单写者锁");
    engine1 = null;

    const sink2 = [];
    const failRef2 = { value: false };
    engine2 = makeEngine(dir, makeLead(sink2, failRef2));
    await engine2.init();
    if (expectCommitStore) assert.ok(engine2.store instanceof CommitStore);
    const pending = engine2.reportDelivery.pending();
    assert.equal(pending.length, 1, "init 只从 campaign.reports 恢复未终态提醒");
    const restored = pending[0];
    assert.equal(restored.id, before.id);
    assert.equal(restored.campaignId, CAMPAIGN_ID);
    assert.equal(restored.deliveryState, "retrying");
    assert.equal(restored.attempts, 1, "重启不重置失败次数");
    assert.equal(restored.error, before.deliveryError);
    assert.equal(sink2.length, 0, "init 只补队列，不抢跑投递");
    assert.equal(engine2.store.getCampaign(CAMPAIGN_ID).status, "completed");

    await engine2.supervisorTick(engine2.nowMs());
    await waitFor(() => reminderOf(engine2.store, CAMPAIGN_ID)?.deliveryState === "delivered",
      { label: "restored stewardship reminder delivered" });
    const after = engine2.store.getCampaign(CAMPAIGN_ID);
    const reminders = after.reports.filter((report) => report.maintenanceReview === "post-acceptance");
    assert.equal(reminders.length, 1, "恢复不新增第二条提醒");
    assert.equal(reminders[0].deliveryAttempts, 1);
    assert.equal(reminders[0].hostNotified, true);
    assert.equal(sink2.length, 1);
    assert.match(reportTexts(sink2), /【验收通过 · 项目收尾】/);
    assert.equal(engine2.reportDelivery.pending().length, 0);

    await engine2.supervisorTick(engine2.nowMs());
    assert.equal(sink2.length, 1, "送达后后续 tick 不重投");
    const closed2 = engine2.close();
    assert.equal(closed2.released, expectCommitStore);
    engine2 = null;
  } finally {
    if (engine1) engine1.close();
    if (engine2) engine2.close();
    cleanup();
  }
}

test("W88-P2 ReportDelivery.restore：只恢复 pending/retrying，保留失败次数且同 id 不覆盖", () => {
  const delivery = new ReportDelivery({
    maxAttempts: 3,
    now: () => 1_000_000,
    send: async () => ({ delivered: true }),
  });
  const pending = delivery.restore({
    id: "rep-restore-pending", kind: "digest", text: "待投递", campaignId: "c1",
    deliveryState: "pending", deliveryAttempts: 0, deliveryError: null,
  });
  const retrying = delivery.restore({
    id: "rep-restore-retrying", kind: "digest", text: "重试中", campaignId: "c1",
    deliveryState: "retrying", deliveryAttempts: 2, deliveryError: "steer unavailable",
  });
  assert.equal(pending.deliveryState, "pending");
  assert.equal(pending.attempts, 0);
  assert.equal(retrying.deliveryState, "retrying");
  assert.equal(retrying.attempts, 2);
  assert.equal(retrying.error, "steer unavailable");
  assert.equal(retrying.deliveryReason, "steer unavailable");
  assert.strictEqual(delivery.restore({
    id: "rep-restore-retrying", kind: "digest", text: "不同正文", campaignId: "c1",
    deliveryState: "pending", deliveryAttempts: 0, deliveryError: null,
  }), retrying, "同 id 已登记时幂等返回原记录，不覆盖投递状态");
  assert.deepEqual(delivery.pending().map((report) => report.id),
    ["rep-restore-pending", "rep-restore-retrying"]);

  for (const deliveryState of ["delivered", "failed", "suppressed", "inbox", undefined]) {
    assert.equal(delivery.restore({
      id: `rep-skip-${String(deliveryState)}`, kind: "digest", text: "终态不恢复",
      campaignId: "c1", deliveryState, attempts: 3,
    }), null);
  }
  assert.equal(delivery.list().length, 2);
});

test("W88-P2 CommitStore 重启：待投递的验收收尾提醒从持久快照重建，并在下一 tick 只送达一次", async () => {
  await exerciseRestart(makeCommitEngine, { expectCommitStore: true });
});

test("W88-P2 LedgerStore 重启：同一恢复接线覆盖注入 store，保留失败次数并送达", async () => {
  await exerciseRestart(makeLedgerEngine);
});
