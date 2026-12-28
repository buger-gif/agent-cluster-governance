/**
 * w88-project-stewardship.test.js — 项目负责人长期维护基建与项目文档。
 * 职责写在项目负责人手册里；真正验收通过时只复用既有 digest/ReportDelivery
 * 向项目负责人注入一次轻维护提醒。不新增 duty、定时任务、确认卡或验收闸门。
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { ClusterEngine } from "../lib/engine.js";
import { LedgerStore } from "../lib/ledger.js";
import { waitFor, withTempDir } from "./fake-runner.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SKILL_PATH = path.resolve(HERE, "../skill/agent-cluster/SKILL.md");
const LEAD = "sess-w88-lead";

function makeHarness(dir) {
  const sink = [];
  const leadAgent = {
    status: "idle",
    steer: async (payload) => {
      sink.push(payload);
      return { ok: true };
    },
  };
  const ctx = {
    get(name) {
      if (name === "agents") return { get: (sessionId) => (sessionId === LEAD ? leadAgent : null) };
      return null;
    },
  };
  const store = new LedgerStore(dir);
  const engine = new ClusterEngine(ctx, {
    store,
    runner: {},
    config: {
      modelCatalog: [],
      deferSupervisorStart: true,
      supervisorIntervalMs: 86_400_000,
    },
    logger: () => {},
  });
  return { engine, store, sink, leadAgent };
}

function campaignOf(id, over = {}) {
  const at = "2026-12-21T00:00:00.000Z";
  return {
    id,
    objective: "给项目写清接口用法与运维入口",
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

function reportTexts(sink) {
  return sink.map((payload) => payload?.content?.map((part) => part?.text || "").join("") || "").join("\n");
}

async function settleReports(engine, campaignId) {
  await waitFor(() => {
    const queue = engine.reportDelivery.pending();
    const reports = engine.store.getCampaign(campaignId)?.reports || [];
    return queue.length === 0 && reports.every((report) => !["pending", "retrying"].includes(report.deliveryState));
  }, { label: "existing reports settled" });
}

test("W88/0041/0046 职责归属：项目领域规则归项目自己，不灌进手册或工具 description", () => {
  const skill = readFileSync(SKILL_PATH, "utf8");
  assert.match(skill, /项目领域规则归项目自己的 `AGENTS\.md`\/文档，不灌进本手册或工具 description/);
  assert.ok(!skill.includes("协调产出只有两类"), "旧「协调产出只有两类」分类学已退出默认 SKILL");
  // 旧 §0.1b 长职责条款与常驻提醒说明退出默认一页卡，避免重复立法。
  assert.ok(!skill.includes("### §0.1b 长期职责：项目基建与项目文档"));
  assert.ok(!skill.includes("不要为常规收尾空设定时器"));
});

test("W88 自动提醒：验收通过后恰好一次送达项目负责人上下文；重复验收不重复、不新增 duty", async () => {
  const { dir, cleanup } = withTempDir("ac-w88-stewardship-");
  const { engine, store, sink } = makeHarness(dir);
  try {
    await engine.init();
    store.saveCampaign(campaignOf("c-w88"), "campaign.created", {});
    const delivered = engine.deliver("c-w88");
    assert.equal(delivered.ok, true);
    await settleReports(engine, "c-w88");
    assert.equal(store.getCampaign("c-w88").reports.some((report) => report.maintenanceReview), false,
      "交付但待验收阶段不触发维护提醒");
    sink.length = 0;
    const nearDigest = engine.report(store.getCampaign("c-w88"), "digest", "【进度】验收前刚发过一条常规汇报", {});
    assert.equal(nearDigest.throttled, false);
    await settleReports(engine, "c-w88");
    sink.length = 0;

    const accepted = engine.accept("c-w88");
    assert.equal(accepted.ok, true);
    assert.equal(accepted.status, "completed");
    assert.equal(accepted.delivery.state, "accepted");

    await waitFor(() => {
      const report = store.getCampaign("c-w88").reports.find((item) => item.maintenanceReview === "post-acceptance");
      return report?.deliveryState === "delivered";
    }, { label: "stewardship reminder delivered" });
    const after = store.getCampaign("c-w88");
    const reminders = after.reports.filter((report) => report.maintenanceReview === "post-acceptance");
    assert.equal(reminders.length, 1);
    const reminder = reminders[0];
    assert.equal(reminder.kind, "digest");
    assert.equal(reminder.requiresAck, false);
    assert.equal(reminder.hostNotified, true);
    assert.match(reminder.text, /^【验收通过 · 项目收尾】给项目写清接口用法与运维入口｜/);
    assert.match(reminder.text, /项目负责人职责做一次基建与文档轻维护/);
    assert.match(reminder.text, /写回项目权威文档和索引/);
    assert.match(reminder.text, /只改本次触达面，不动账本与已验收证据/);
    assert.match(reminder.text, /核对后无变更即可，不写空文档/);
    assert.match(reportTexts(sink), /\[c-w88 · digest\] 【验收通过 · 项目收尾】/);

    const reportCount = after.reports.length;
    const sentCount = sink.length;
    const duplicate = engine.accept("c-w88");
    assert.equal(duplicate.duplicate, true);
    assert.equal(store.getCampaign("c-w88").reports.length, reportCount);
    assert.equal(sink.length, sentCount);
    assert.equal(engine.reportDelivery.pending().length, 0);
    const openDuties = engine.duty.list().filter((item) => item.campaignId === "c-w88"
      && ["open", "sent", "escalated"].includes(item.state));
    assert.deepEqual(openDuties, [], "维护提醒不是新 duty，也不阻断验收");
    assert.equal(store.getCampaign("c-w88").status, "completed");
  } finally {
    cleanup();
  }
});

test("W88 容错：无 supervisor 不追加维护提醒，验收仍成立", async () => {
  const { dir, cleanup } = withTempDir("ac-w88-no-supervisor-");
  const { engine, store } = makeHarness(dir);
  try {
    await engine.init();
    store.saveCampaign(campaignOf("c-no-supervisor", { supervisor: null }), "campaign.created", {});
    assert.equal(engine.deliver("c-no-supervisor").ok, true);
    await waitFor(() => store.getCampaign("c-no-supervisor").reports.some((report) => report.deliveryState === "retrying"),
      { label: "no-supervisor report left retrying" });
    const before = store.getCampaign("c-no-supervisor").reports.length;
    const accepted = engine.accept("c-no-supervisor");
    assert.equal(accepted.ok, true);
    assert.equal(accepted.status, "completed");
    assert.equal(store.getCampaign("c-no-supervisor").status, "completed");
    assert.equal(store.getCampaign("c-no-supervisor").reports.length, before);
    assert.equal(store.getCampaign("c-no-supervisor").reports.some((report) => report.maintenanceReview), false);
  } finally {
    cleanup();
  }
});

test("W88 容错：report 抛错不回滚验收，steer 抛错后报告留待重试且不回滚验收", async () => {
  const { dir, cleanup } = withTempDir("ac-w88-report-failure-");
  const { engine, store, leadAgent } = makeHarness(dir);
  try {
    await engine.init();
    store.saveCampaign(campaignOf("c-report-fails"), "campaign.created", {});
    engine.deliver("c-report-fails");
    await settleReports(engine, "c-report-fails");
    const originalReport = engine.report.bind(engine);
    engine.report = () => { throw new Error("report unavailable"); };
    const accepted = engine.accept("c-report-fails");
    assert.equal(accepted.ok, true);
    assert.equal(accepted.status, "completed");
    assert.equal(store.getCampaign("c-report-fails").status, "completed");
    assert.equal(store.getCampaign("c-report-fails").delivery.state, "accepted");
    engine.report = originalReport;

    store.saveCampaign(campaignOf("c-steer-fails"), "campaign.created", {});
    engine.deliver("c-steer-fails");
    await settleReports(engine, "c-steer-fails");
    leadAgent.steer = async () => { throw new Error("steer unavailable"); };
    const acceptedSteer = engine.accept("c-steer-fails");
    assert.equal(acceptedSteer.ok, true);
    assert.equal(acceptedSteer.status, "completed");
    await waitFor(() => {
      const reminder = store.getCampaign("c-steer-fails").reports.find((report) => report.maintenanceReview === "post-acceptance");
      return reminder?.deliveryState === "retrying";
    }, { label: "stewardship reminder retrying after steer failure" });
    assert.equal(store.getCampaign("c-steer-fails").delivery.state, "accepted");
  } finally {
    cleanup();
  }
});

test("W88 触发边界：未交付不能验收且无提醒；reject 不触发，验收通过才有一条", async () => {
  const { dir, cleanup } = withTempDir("ac-w88-boundary-");
  const { engine, store } = makeHarness(dir);
  try {
    await engine.init();
    store.saveCampaign(campaignOf("c-boundary"), "campaign.created", {});
    const pre = engine.accept("c-boundary");
    assert.equal(pre.ok, false);
    assert.equal(store.getCampaign("c-boundary").reports.some((report) => report.maintenanceReview), false);

    engine.deliver("c-boundary");
    await settleReports(engine, "c-boundary");
    const rejected = engine.reject("c-boundary", { reason: "证据不够", by: "human" });
    assert.equal(rejected.ok, true);
    await settleReports(engine, "c-boundary");
    assert.equal(store.getCampaign("c-boundary").reports.some((report) => report.maintenanceReview), false,
      "验收不通过不是收尾信号");
  } finally {
    cleanup();
  }
});

test("W88 触发边界：项目负责人已停机时验收仍成立，收尾提醒只记 suppressed、不入队列", async () => {
  const { dir, cleanup } = withTempDir("ac-w88-stood-down-");
  const { engine, store, sink } = makeHarness(dir);
  try {
    await engine.init();
    assert.equal(engine.claimProjectOwner({ workspaceId: "ws-w88", sessionId: LEAD, agentName: "项目负责人" }).ok, true);
    store.saveCampaign(campaignOf("c-stood-down"), "campaign.created", {});
    assert.equal(engine.deliver("c-stood-down").ok, true);
    await settleReports(engine, "c-stood-down");
    sink.length = 0;

    await engine.handleProjectOwnerInbound({
      sessionId: LEAD,
      message: {
        id: "m-w88-stop",
        role: "user",
        content: [{ type: "text", text: "停" }],
        source: { kind: "user", rpcId: "rpc-w88-stop" },
      },
    });
    assert.equal(engine.isProjectOwnerStoodDown(LEAD), true);
    const accepted = engine.accept("c-stood-down");
    assert.equal(accepted.ok, true);
    assert.equal(accepted.status, "completed");
    assert.equal(store.getCampaign("c-stood-down").status, "completed");

    const reminder = store.getCampaign("c-stood-down").reports
      .find((report) => report.maintenanceReview === "post-acceptance");
    assert.ok(reminder, "停机只拦投递，不丢收尾提醒证据");
    assert.equal(reminder.deliveryState, "suppressed");
    assert.equal(reminder.deliveryError, "projectOwner_stood_down");
    assert.equal(reminder.deliveryAttempts, 0);
    assert.equal(reminder.hostNotified, false);
    assert.equal(engine.reportDelivery.get(reminder.id), null);
    assert.equal(engine.reportDelivery.pending().length, 0);
    assert.equal(sink.length, 0, "停机目标不得收到 steer");
  } finally {
    cleanup();
  }
});

test("W88 触发边界：只读实例拒绝验收，不生成收尾提醒也不投递", async () => {
  const { dir, cleanup } = withTempDir("ac-w88-readonly-");
  const { engine, store, sink } = makeHarness(dir);
  try {
    await engine.init();
    store.saveCampaign(campaignOf("c-readonly"), "campaign.created", {});
    assert.equal(engine.deliver("c-readonly").ok, true);
    await settleReports(engine, "c-readonly");
    sink.length = 0;
    const before = store.getCampaign("c-readonly");
    const reportCount = before.reports.length;

    engine.readOnly = true;
    const denied = engine.accept("c-readonly");
    assert.equal(denied.ok, false);
    assert.equal(denied.code, "instance_read_only");
    const after = store.getCampaign("c-readonly");
    assert.equal(after.status, "delivered");
    assert.equal(after.reports.length, reportCount);
    assert.equal(after.reports.some((report) => report.maintenanceReview), false);
    assert.equal(engine.reportDelivery.pending().length, 0);
    assert.equal(sink.length, 0);
  } finally {
    cleanup();
  }
});

test("W88 触发边界：自动收口为 completed 不冒充验收通过，不生成维护提醒", async () => {
  const { dir, cleanup } = withTempDir("ac-w88-auto-complete-");
  const { engine, store } = makeHarness(dir);
  try {
    await engine.init();
    store.saveCampaign(campaignOf("c-auto-complete", {
      units: [{
        id: "u-auto",
        nodeId: "u-auto",
        title: "自动完成单元",
        status: "accepted",
        producerEnded: true,
        verified: true,
        validated: true,
        evidenceComplete: true,
        acceptedAt: "2026-12-21T00:00:00.000Z",
      }],
      nodes: [],
      taskSpec: { duration: "oneShot" },
    }), "campaign.created", {});

    const finalized = engine.finalize(store.getCampaign("c-auto-complete"));
    assert.equal(finalized.ok, true);
    assert.equal(finalized.status, "completed");
    await settleReports(engine, "c-auto-complete");
    const after = store.getCampaign("c-auto-complete");
    assert.equal(after.status, "completed");
    assert.equal(after.reports.some((report) => report.maintenanceReview), false,
      "自然完成没有人类验收回执，不得触发验收后收尾提醒");
    assert.equal(engine.reportDelivery.pending().length, 0);
  } finally {
    cleanup();
  }
});
