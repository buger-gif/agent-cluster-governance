/**
 * w81-report-inbox.test.js — W81-B 报告分流（inbox 按需读取 / 即时 push）。
 * 只覆盖约定行为：5 类例行噪音只落 campaign.reports 并标 inbox，不 steer、不入 ReportDelivery；
 * 开工/派活/完成/验收/P0 仍即时送达；P0 的人类 ack 仍可停批。
 */
import assert from "node:assert/strict";
import test from "node:test";
import { ClusterEngine } from "../lib/engine.js";
import { LedgerStore } from "../lib/ledger.js";
import { freezeBudget } from "../lib/budget.js";
import { MODEL_CATALOG, baseRequest, makeRunner, waitFor, withTempDir } from "./fake-runner.mjs";

const LEAD = "sess-w81-lead";
const T0 = Date.parse("2026-12-19T12:00:00.000Z");
const iso = (ms) => new Date(ms).toISOString();

function makeHarness(dir, { runner = makeRunner({ hold: true }), now = () => Date.now() } = {}) {
  const sink = [];
  const leadAgent = {
    status: "idle",
    steer: async (payload) => { sink.push(payload); return { ok: true }; },
    followup: async (payload) => { sink.push(payload); return { ok: true }; },
  };
  const ctx = {
    get(name) {
      if (name === "agents") return { get: (sessionId) => (sessionId === LEAD ? leadAgent : null) };
      if (name === "sessionController") return { list: async () => [] };
      return null;
    },
  };
  const store = new LedgerStore(dir);
  const engine = new ClusterEngine(ctx, {
    store,
    runner,
    config: {
      modelCatalog: MODEL_CATALOG,
      deferSupervisorStart: true,
      supervisorIntervalMs: 86_400_000,
      now: () => new Date(now()),
    },
    logger: () => {},
  });
  return { engine, store, sink, runner };
}

function request(extra = {}) {
  return baseRequest({
    objective: "W81-B inbox 回归",
    workspacePath: "/tmp/agent-cluster-e2e",
    owner: { sessionId: LEAD, name: "lead" },
    singleInterface: { sessionId: LEAD },
    supervisor: { sessionId: LEAD, name: "lead" },
    plan: { units: [{ title: "结论一", prompt: "读 a 给结论" }], verify: false },
    policy: { retryLimit: 0, reportIntervalMs: 600000 },
    ...extra,
  });
}

async function startHeld(engine, runner, req = request()) {
  const started = await engine.startCampaign(req);
  assert.equal(started.ok, true, `startCampaign failed: ${JSON.stringify(started.error || started)}`);
  await waitFor(() => runner.calls.length > 0, { label: "runner called" });
  await waitFor(() => engine.reportDelivery.pending().length === 0, { label: "start reports settled" });
  await new Promise((resolve) => setTimeout(resolve, 20));
  return started.campaign;
}

const texts = (sink) => sink.map((m) => String(m?.content?.[0]?.text || m?.payload?.content?.[0]?.text || "")).join("\n");

test("W81-B inbox：周期进度、无进展提醒、排队超时与预算80%只入 reports，不 steer 不入队", async () => {
  const { dir, cleanup } = withTempDir("ac-w81-inbox-");
  let nowMs = T0;
  const runner = makeRunner({ hold: true });
  const { engine, store, sink } = makeHarness(dir, { runner, now: () => nowMs });
  try {
    await engine.init();
    const campaign = await startHeld(engine, runner);
    const id = campaign.id;
    sink.length = 0;

    // 1) reportProgress：正常返回并落 inbox；节流时回滚 progressSnapshot（现有语义）
    campaign.policy.reportIntervalMs = 1;
    nowMs += 2;
    const progress = engine.reportProgress(campaign);
    assert.equal(progress.ok, true);
    assert.equal(progress.throttled, false);
    assert.equal(progress.deliveryState, "inbox");
    assert.equal(engine.reportDelivery.get(progress.reportId), null);
    assert.equal(engine.reportDelivery.pending().length, 0);
    const snapAfter = campaign.progressSnapshot;
    campaign.policy.reportIntervalMs = 600000;
    nowMs += 100;
    const throttled = engine.reportProgress(campaign);
    assert.equal(throttled.throttled, true);
    assert.deepEqual(campaign.progressSnapshot, snapAfter, "throttled 时回滚 snapshot");

    // 2) nudgeStaleProjectOwner：无进展催办只入 inbox
    const c = store.getCampaign(id);
    c.updatedAt = iso(nowMs - 51 * 60 * 1000);
    c.lastProgressAt = undefined;
    const nudged = await engine.nudgeStaleProjectOwner(nowMs);
    const nudge = nudged.find((x) => x.campaignId === id);
    assert.ok(nudge, "stale 项目负责人应产生催办 reportId");
    const nudgeReport = store.getCampaign(id).reports.find((r) => r.id === nudge.reportId);
    assert.equal(nudgeReport.deliveryState, "inbox");
    assert.match(nudgeReport.text, /^【进度提醒】/);
    assert.doesNotMatch(nudgeReport.text, /确定性提醒|只提醒不拦截/);
    assert.equal(engine.reportDelivery.get(nudge.reportId), null);
    assert.equal(texts(sink).includes("【进度提醒】"), false);
    assert.equal(texts(sink).includes("【进度】"), false);

    // 3) guardProgress 无进度 digest 只入 inbox；连续窗口仍会 block 并以 P0 push（不退化）
    c.policy.noProgressMs = 1000;
    c.policy.reportIntervalMs = 1;
    c.stallReports = 0;
    c.nodes = [];
    nowMs += 2;
    c.lastProgressAt = nowMs - 5000;
    engine.guardProgress(c);
    const noProgress = store.getCampaign(id).reports.filter((r) => r.text.startsWith("【无进度】")).at(-1);
    assert.ok(noProgress);
    assert.equal(noProgress.deliveryState, "inbox");
    assert.equal(engine.reportDelivery.get(noProgress.id), null);
    assert.equal(texts(sink).includes("【无进度】"), false);
    const c2 = store.getCampaign(id);
    c2.nodes = [];
    c2.lastProgressAt = nowMs - 5000;
    engine.guardProgress(c2);
    const blocked = store.getCampaign(id);
    assert.equal(blocked.status, "blocked");
    assert.equal(blocked.blocked.code, "no_progress");
    const blockReport = blocked.reports.filter((r) => r.text.includes("【停批】")).at(-1);
    assert.ok(blockReport);
    await waitFor(() => store.getCampaign(id).reports.find((r) => r.id === blockReport.id)?.deliveryState === "delivered", { label: "no_progress P0 delivered" });
    assert.match(texts(sink), /【停批】/);
  } finally {
    runner.release?.();
    cleanup();
  }
});

test("W81-B inbox：排队超时 digest 不入 ReportDelivery，节点失败停批 P0 仍即时送达", async () => {
  const { dir, cleanup } = withTempDir("ac-w81-queue-");
  const runner = makeRunner();
  let nowMs = T0;
  const { engine, store, sink } = makeHarness(dir, { runner, now: () => nowMs });
  try {
    await engine.init();
    // startCampaign 在节点 queued 时即返回；等排队判定前把假时钟推过 digest 节流窗，
    // 否则「排队超时」digest 会被同毫秒的开工/派活 digest 节流掉，测不到接线。
    engine.reserveSlot = async () => {
      await new Promise((resolve) => setTimeout(resolve, 40));
      const e = new Error("模拟槽位等待超时");
      e.name = "QueueTimeout";
      throw e;
    };
    const started = await engine.startCampaign(request({ plan: { units: [{ title: "结论一", prompt: "读 a 给结论" }], verify: false } }));
    assert.equal(started.ok, true, JSON.stringify(started.error || started));
    const id = started.campaign.id;
    nowMs += 11 * 60 * 1000;
    await waitFor(() => store.getCampaign(id)?.reports?.some((r) => r.text.startsWith("【排队超时】")), { label: "queue timeout digest" });
    const c = store.getCampaign(id);
    const digest = c.reports.find((r) => r.text.startsWith("【排队超时】"));
    assert.equal(digest.deliveryState, "inbox");
    assert.equal(engine.reportDelivery.get(digest.id), null);
    assert.equal(texts(sink).includes("【排队超时】"), false, "排队超时 digest 不应 steer");
    const failedEntry = store.listEntries(id).find((e) => e.kind === "node.failed" && e.payload?.queueTimeout === true);
    assert.ok(failedEntry, "queueTimeout 的 node.failed 审计仍在");
    await waitFor(() => {
      const cur = store.getCampaign(id);
      return cur?.reports?.some((r) => r.kind === "p0" && r.text.includes("【停批") && r.deliveryState === "delivered");
    }, { label: "queue timeout block P0 delivered" });
    assert.match(texts(sink), /【停批/);
  } finally {
    cleanup();
  }
});

test("W81-B inbox × W87：预算 80% 与 token 软超限都只入本项目负责人 inbox，不阻断、不产生 P0；token 不再使 wall 口径误报", async () => {
  const { dir, cleanup } = withTempDir("ac-w81-budget-");
  const { engine, store, sink } = makeHarness(dir, { runner: makeRunner(), now: () => T0 });
  try {
    await engine.init();
    const p = {
      id: "c-w81-budget", objective: "预算提醒回归", status: "running", createdAt: iso(T0), updatedAt: iso(T0),
      nodes: [], units: [], reports: [], approvals: [], events: [], policy: {}, plan: { revision: 1 },
      supervisor: { sessionId: LEAD, name: "lead" },
      budget: { ...freezeBudget([{}], { maxTotalTokens: 1000, maxWallMs: 86_400_000 }).budget, frozenAt: iso(T0), source: "explicit" },
    };
    store.saveCampaign(p, "campaign.created", {});
    engine.clockStarted = true;
    store.saveCampaign(p, "campaign.running", {});
    const token = engine.beginBudgetAttempt(p, { id: "u1", attemptId: "a1", kind: "unit" }, "unit");
    const B = (o) => ({ uncachedInput: 0, cacheRead: 0, cacheWrite: 0, output: 0, ...o });
    engine.recordUsage(p, "unit", { receipt: { receiptId: "w1", path: "unit", nodeId: "u1", attemptId: "a1", buckets: B({ uncachedInput: 800 }) } });
    const c = store.getCampaign(p.id);
    const warn = c.reports.find((r) => r.text.startsWith("【预算提醒】"));
    assert.ok(warn, "80% 应有预算提醒");
    assert.equal(warn.deliveryState, "inbox");
    assert.equal(engine.reportDelivery.get(warn.id), null);
    assert.equal(texts(sink).includes("【预算提醒】"), false);
    assert.equal(c.budget.trippedAt, null);
    engine.recordUsage(p, "unit", { receipt: { receiptId: "w2", path: "unit", nodeId: "u1", attemptId: "a1", buckets: B({ uncachedInput: 300 }) } });
    assert.ok(c.budget.softExceededAt, "token 实际越线只置软超限基线");
    assert.equal(c.budget.trippedAt, null, "token 越线不得置硬 latch");
    assert.equal(c.status, "running", "token 软超限不提前/事后 block");
    engine.endBudgetAttempt(p, token, { drain: true });
    const after = store.getCampaign(p.id);
    assert.equal(after.status, "running");
    assert.ok(!after.blocked);
    const soft = after.reports.filter((r) => r.text.startsWith("【软超预算·继续中】"));
    assert.equal(soft.length, 1, "软超限只提醒本项目负责人一次");
    assert.equal(soft[0].deliveryState, "inbox");
    assert.equal(engine.reportDelivery.get(soft[0].id), null, "软超限不进 P0/steer 投递队列");
    assert.equal(texts(sink).includes("【软超预算·继续中】"), false);
    assert.equal(after.reports.filter((r) => r.kind === "p0").length, 0);
    assert.equal(after.reports.filter((r) => r.text.includes("【停批·budget_exceeded】")).length, 0);
    assert.equal(after.reports.filter((r) => r.text.startsWith("【预算提醒】")).length, 1, "警告不重复");
  } finally {
    cleanup();
  }
});

test("W81-B inbox 终态：无 supervisor、缺 reportDelivery、只读隔离与停机目标均正常入箱", async () => {
  const { dir, cleanup } = withTempDir("ac-w81-inbox-terminal-");
  const { engine, store } = makeHarness(dir, { now: () => T0 });
  try {
    await engine.init();
    const at = iso(T0);
    const base = {
      id: "c-w81-terminal", objective: "inbox 正常终态", status: "paused", createdAt: at, updatedAt: at,
      nodes: [], units: [], reports: [], approvals: [], events: [], policy: {}, plan: { revision: 1 }, supervisor: null,
    };
    store.saveCampaign(base, "campaign.created", {});

    // 1) 无监工、有 reportDelivery：不误标 failed/no_supervisor，也不入队。
    const pendingBefore = engine.reportDelivery.pending().length;
    const noSup = engine.report(base, "digest", "无监工也入箱", { forceThrottle: true, route: "inbox" });
    assert.equal(noSup.deliveryState, "inbox");
    assert.equal(noSup.deliveryError, null);
    assert.equal(engine.reportDelivery.pending().length, pendingBefore, "inbox 不入投递队列");
    assert.equal(engine.reportDelivery.get(noSup.reportId), null);

    // 2) reportDelivery 缺省（未装配）：照样落 campaign.reports，终态不异常。
    const delivery = engine.reportDelivery;
    engine.reportDelivery = null;
    const noQueue = engine.report(store.getCampaign(base.id), "digest", "未装配投递队列也入箱", { forceThrottle: true, route: "inbox" });
    assert.equal(noQueue.deliveryState, "inbox");
    assert.equal(noQueue.deliveryError, null);
    engine.reportDelivery = delivery;

    // 3) 只读/隔离实例：inbox 优先于 readOnly 的 failed 改写，且不写投递队列。
    engine.readOnly = true;
    engine.quarantined = true;
    const readonly = engine.report(store.getCampaign(base.id), "digest", "只读隔离实例入箱", { forceThrottle: true, route: "inbox" });
    assert.equal(readonly.deliveryState, "inbox");
    assert.equal(readonly.deliveryError, null);
    const entry = store.getCampaign(base.id).reports.find((r) => r.id === readonly.reportId);
    assert.equal(entry.deliveryState, "inbox");
    assert.equal(entry.deliveryError, null);
    assert.equal(entry.hostNotified, false);
    assert.equal(entry.requiresAck, false);
    assert.equal(engine.reportDelivery.get(readonly.reportId), null);
    engine.readOnly = false;
    engine.quarantined = false;

    // 4) W80 停机目标：缺省路径仍 suppressed + projectOwner_stood_down；显式 inbox 不被改写为 suppressed。
    assert.equal(engine.claimProjectOwner({ workspaceId: "ws-w81-terminal", sessionId: LEAD, agentName: "W81 lead" }).ok, true);
    const stopped = await engine.handleProjectOwnerInbound({
      sessionId: LEAD,
      message: { id: "msg-w81-stop", role: "user", content: [{ type: "text", text: "停" }], source: { kind: "user", rpcId: "rpc-w81-stop" } },
    });
    assert.equal(stopped.ok, true);
    const stood = store.getCampaign(base.id);
    stood.supervisor = { sessionId: LEAD, name: "W81 lead" };
    store.saveCampaign(stood);
    const suppressed = engine.report(stood, "digest", "停机目标的即时汇报", { forceThrottle: true });
    assert.equal(suppressed.deliveryState, "suppressed");
    assert.equal(suppressed.deliveryError, "projectOwner_stood_down");
    const inboxStood = engine.report(stood, "digest", "停机目标的 inbox 汇报", { forceThrottle: true, route: "inbox" });
    assert.equal(inboxStood.deliveryState, "inbox", "inbox 是正常终态，不因停机变 suppressed");
    assert.equal(inboxStood.deliveryError, null);
    const inboxEntry = store.getCampaign(base.id).reports.find((r) => r.id === inboxStood.reportId);
    assert.equal(inboxEntry.deliveryState, "inbox");
    assert.equal(engine.reportDelivery.get(inboxStood.reportId), null);
  } finally {
    cleanup();
  }
});

test("W81-B 即时路径：开工/派活/完成与验收交付均 push 到 supervisor", async () => {
  const { dir, cleanup } = withTempDir("ac-w81-push-");
  const runner = makeRunner();
  const { engine, store, sink } = makeHarness(dir, { runner });
  try {
    await engine.init();
    const started = await engine.startCampaign(request({
      plan: { units: [{ title: "结论一", prompt: "读 a 给结论" }], verify: true },
    }));
    assert.equal(started.ok, true, JSON.stringify(started.error || started));
    const id = started.campaign.id;
    await waitFor(() => store.getCampaign(id)?.status === "completed", { timeoutMs: 5000, label: "campaign completed" });
    for (const label of ["【开工】", "【派活】", "【完成】"]) {
      assert.ok(sink.some((m) => m.content?.[0]?.text?.includes(label)), `应即时 push ${label}`);
    }
    for (const m of sink) {
      assert.equal(m.source?.kind, "plugin-report");
      assert.equal(m.role, "user");
      assert.match(m.id, /^plugin-report:/);
    }
    // 交付验收：P0 报告也走原 push
    const at = new Date().toISOString();
    const accept = {
      id: "c-w81-accept", objective: "验收推送回归", status: "running", createdAt: at, updatedAt: at,
      nodes: [], units: [], reports: [], approvals: [], events: [], plan: { revision: 1 }, policy: {},
      supervisor: { sessionId: LEAD, name: "lead" },
    };
    store.saveCampaign(accept, "campaign.created", {});
    const delivered = engine.deliver(accept.id);
    assert.equal(delivered.ok, true);
    await waitFor(() => store.getCampaign(accept.id).reports.some((r) => r.kind === "p0" && r.deliveryState === "delivered"), { label: "acceptance report delivered" });
    assert.ok(store.getCampaign(accept.id).reports.find((r) => r.kind === "p0" && r.text.startsWith("【已交付待验收】")));
    assert.match(texts(sink), /【已交付待验收】/);
  } finally {
    cleanup();
  }
});

test("W81-B P0 人工 ack 停批不退化：decision/P0 即时送达，超时未 ack 则 report_gate 停批", async () => {
  const { dir, cleanup } = withTempDir("ac-w81-ack-");
  let nowMs = T0;
  const runner = makeRunner({ hold: true });
  const { engine, store, sink } = makeHarness(dir, { runner, now: () => nowMs });
  try {
    await engine.init();
    const campaign = await startHeld(engine, runner);
    const id = campaign.id;
    sink.length = 0;
    const decision = engine.report(campaign, "decision", "【待审批】是否继续执行", { forceThrottle: true });
    const p0 = engine.report(campaign, "p0", "【P0】必须人工确认", { forceThrottle: true, requiresAck: true, ackTtlMs: 60_000 });
    assert.equal(decision.deliveryState, "pending");
    assert.equal(p0.deliveryState, "pending");
    await waitFor(() => {
      const c = store.getCampaign(id);
      return c.reports.find((r) => r.id === decision.reportId)?.deliveryState === "delivered"
        && c.reports.find((r) => r.id === p0.reportId)?.deliveryState === "delivered";
    }, { label: "decision/P0 delivered" });
    assert.match(texts(sink), /【待审批】是否继续执行/);
    assert.match(texts(sink), /【P0】必须人工确认/);
    const before = store.getCampaign(id);
    assert.equal(before.reports.find((r) => r.id === p0.reportId).requiresAck, true);
    assert.equal(before.reports.find((r) => r.id === p0.reportId).ackState, "unacked");
    nowMs += 61_000;
    const c = store.getCampaign(id);
    const blockedNow = engine.guardReportAcks(c);
    assert.equal(blockedNow, true, "P0 ack 超时应停批");
    const blocked = store.getCampaign(id);
    assert.equal(blocked.status, "blocked");
    assert.equal(blocked.blocked.code, "report_gate");
    assert.equal(blocked.reports.find((r) => r.id === p0.reportId).ackState, "gate-blocked");
    assert.equal(blocked.reports.find((r) => r.id === decision.reportId).ackState, "unacked");
  } finally {
    runner.release?.();
    cleanup();
  }
});

test("W81-B 防御：P0 与 requiresAck 的 digest 误传 route:inbox 仍走原投递，不静默入箱", async () => {
  const { dir, cleanup } = withTempDir("ac-w81-inbox-guard-");
  const runner = makeRunner({ hold: true });
  const { engine, store, sink } = makeHarness(dir, { runner });
  try {
    await engine.init();
    const campaign = await startHeld(engine, runner);
    const id = campaign.id;
    sink.length = 0;
    const p0 = engine.report(campaign, "p0", "【P0】误传 inbox 仍即时送达", { forceThrottle: true, route: "inbox", requiresAck: true });
    const ackDigest = engine.report(campaign, "digest", "【节拍】requiresAck 误传 inbox 仍投递", { forceThrottle: true, route: "inbox", requiresAck: true });
    for (const result of [p0, ackDigest]) {
      assert.notEqual(result.deliveryState, "inbox", "非普通 digest 不得静默入箱");
      assert.ok(engine.reportDelivery.get(result.reportId), "应进入原 ReportDelivery 投递队列");
    }
    await waitFor(() => {
      const c = store.getCampaign(id);
      return [p0.reportId, ackDigest.reportId].every((rid) => c.reports.find((r) => r.id === rid)?.deliveryState === "delivered");
    }, { label: "guarded reports delivered" });
    assert.match(texts(sink), /【P0】误传 inbox 仍即时送达/);
    assert.match(texts(sink), /【节拍】requiresAck 误传 inbox 仍投递/);
    const c = store.getCampaign(id);
    assert.equal(c.reports.find((r) => r.id === p0.reportId).requiresAck, true);
    assert.equal(c.reports.find((r) => r.id === ackDigest.reportId).requiresAck, true);
  } finally {
    runner.release?.();
    cleanup();
  }
});
