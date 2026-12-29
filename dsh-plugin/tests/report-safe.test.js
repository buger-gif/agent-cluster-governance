/**
 * report-safe.test.js — W28 汇报送达与 P0 确认闸门。
 *
 * 覆盖：
 * 1) ReportDelivery 只认显式 { delivered:true }；{skipped}/{delivered:false}/{} 都算失败；
 * 2) 无监工会话的 P0 汇报不再“没抛错=送达”，立即停批；
 * 3) 监工 followup reject 走 retrying→failed，P0 仍然停批；
 * 4) 送达成功置 hostNotified=true，且只由显式回执驱动；
 * 5) ackReport 只认 verified human、重复确认幂等、未知/非法 fail-closed；
 * 6) 确认窗口按注入时钟推进：未超时不停批，超时停批且同 tick 不重复落事件；
 * 7) 非法 reportAckTtlMs 回落 30min，campaign.policy 可覆盖；
 * 8) 升级前无 ack 字段的旧 report 不追溯停批，但仍可补确认；
 * 9) 面板 POST /api/reports/ack 只把入口事实当身份（token + 回环 + 同源）。
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { ClusterEngine } from "../lib/engine.js";
import { LedgerStore } from "../lib/ledger.js";
import { PanelServer } from "../lib/server.js";
import { ReportDelivery } from "../lib/supervisor.js";

const TOKEN_HEADER = "x-agent-cluster-token";
const START = 1_000_000;
const DEFAULT_ACK_TTL_MS = 30 * 60 * 1000;

function tick() {
  return new Promise((resolve) => setImmediate(resolve));
}

async function flush(times = 8) {
  for (let i = 0; i < times; i += 1) await tick();
}

function makeEnv({ now = () => START, config = {}, agents = null } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "agent-cluster-w28-"));
  const store = new LedgerStore(dir);
  store.init();
  const ctx = { get: (name) => (name === "agents" ? agents : null) };
  const engine = new ClusterEngine(ctx, {
    store,
    runner: null,
    config: { now, reportRetryBackoffMs: 0, ...config },
    logger: () => {},
  });
  return {
    dir,
    store,
    engine,
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}

function makeCampaign(over = {}) {
  const at = new Date(START).toISOString();
  return {
    id: "c-w28",
    objective: "W28 汇报安全",
    status: "running",
    stage: "s1",
    createdAt: at,
    updatedAt: at,
    lastProgressAt: START,
    workspace: { path: "/tmp/agent-cluster-w28" },
    owner: { sessionId: "sess-owner" },
    singleInterface: { sessionId: "sess-owner" },
    supervisor: null,
    nodes: [],
    units: [],
    questions: [],
    approvals: [],
    reports: [],
    events: [],
    policy: {},
    policyVersion: "v1",
    ...over,
  };
}

function makeAgents(calls = [], { fail = null } = {}) {
  const agent = {
    status: "active",
    async followup(payload) {
      calls.push(payload);
      if (fail) throw new Error(fail);
    },
    async steer(payload) {
      return this.followup(payload);
    },
  };
  return { get: (id) => (id === "sess-sup" ? agent : null) };
}

function reportOwnerMessage(text, id) {
  return { id, role: "user", content: [{ type: "text", text }], source: { kind: "user", rpcId: `rpc-${id}` } };
}

function reportOwnerTurnAgent(message, { sessionId = "sess-owner", turn = 1 } = {}) {
  return {
    id: sessionId,
    sessionId,
    session: {
      id: sessionId,
      snapshotEvents: () => [
        { type: "turn/start", data: { turn } },
        { type: "user/message", data: message },
        { type: "step/start", data: { turn, step: 1 } },
      ],
    },
  };
}

const HUMAN_ACTOR = Object.freeze({
  principalId: "human:alice",
  kind: "human",
  origin: "panel",
  trust: "verified",
  verified: true,
});

function countEvents(campaign, kind) {
  return (campaign.events || []).filter((event) => event.kind === kind).length;
}

// ---------------------------------------------------------------------------
// 1. ReportDelivery 回执契约
// ---------------------------------------------------------------------------
test("ReportDelivery: 只有显式 delivered:true 才算送达，skipped/false/空对象都失败", async () => {
  const skipped = new ReportDelivery({ maxAttempts: 1, send: async () => ({ skipped: "no_supervisor" }) });
  const skippedReport = skipped.enqueue({ id: "rep-skip", kind: "p0", text: "x" });
  const skippedOut = await skipped.attempt(skippedReport);
  assert.equal(skippedOut.ok, false);
  assert.equal(skippedOut.delivered, false);
  assert.equal(skippedOut.state, "failed");
  assert.equal(skippedOut.reason, "no_supervisor");
  assert.equal(skippedReport.error, "no_supervisor");

  const denied = new ReportDelivery({ maxAttempts: 1, send: async () => ({ delivered: false, reason: "denied" }) });
  const deniedReport = denied.enqueue({ id: "rep-denied", kind: "p0", text: "x" });
  assert.equal((await denied.attempt(deniedReport)).state, "failed");

  const empty = new ReportDelivery({ maxAttempts: 1, send: async () => ({}) });
  const emptyReport = empty.enqueue({ id: "rep-empty", kind: "p0", text: "x" });
  const emptyOut = await empty.attempt(emptyReport);
  assert.equal(emptyOut.state, "failed");
  assert.equal(emptyOut.reason, "not_delivered");

  const delivered = new ReportDelivery({ maxAttempts: 1, send: async () => ({ delivered: true }) });
  const deliveredReport = delivered.enqueue({ id: "rep-ok", kind: "p0", text: "x" });
  const deliveredOut = await delivered.attempt(deliveredReport);
  assert.equal(deliveredOut.ok, true);
  assert.equal(deliveredOut.delivered, true);
  assert.equal(deliveredOut.state, "delivered");
});

// ---------------------------------------------------------------------------
// 2. 无监工会话：p0 未送达立即停批
// ---------------------------------------------------------------------------
test("report-safe: 无监工会话时 p0 不算送达，但简单汇报不阻塞", async () => {
  const env = makeEnv();
  const { engine, store } = env;
  try {
    const campaign = makeCampaign();
    store.saveCampaign(campaign);
    assert.equal(engine.report(campaign, "p0", "会话失联，请人类确认").ok, true);
    await flush();

    const current = store.getCampaign(campaign.id);
    const entry = current.reports.at(-1);
    assert.equal(entry.kind, "p0");
    assert.equal(entry.deliveryState, "retrying");
    assert.equal(entry.deliveryError, "no_supervisor");
    assert.equal(entry.hostNotified, false, "没有送达回执不得置 hostNotified");
    assert.equal(entry.ackState, "unacked");
    assert.equal(current.status, "running", "重试窗口内不停批（a3 P1-3）");
    assert.equal(countEvents(current, "campaign.report.unacked"), 0);
    for (let i = 0; i < 4; i += 1) await engine.retryPendingReports();
    const failed = store.getCampaign(campaign.id);
    const failedEntry = failed.reports.at(-1);
    assert.equal(failedEntry.deliveryState, "failed");
    assert.equal(failed.status, "running", "简单汇报未送达也不停批");
    assert.equal(failed.blocked ?? null, null);
    assert.equal(countEvents(failed, "campaign.report.unacked"), 0);
  } finally {
    env.cleanup();
  }
});

// ---------------------------------------------------------------------------
// 3. followup reject：retrying → failed，p0 仍停批
// ---------------------------------------------------------------------------
test("report-safe: 监工 followup reject 按 ReportDelivery 重试到 failed，不阻塞 campaign", async () => {
  const env = makeEnv({ config: { reportMaxAttempts: 2 } });
  const { engine, store } = env;
  try {
    const calls = [];
    const campaign = makeCampaign({ supervisor: { sessionId: "sess-sup" } });
    store.saveCampaign(campaign);
    // 让 agents 在 report() 之前就可用：重建 engine 不必要，env.ctx 是引用对象。
    engine.ctx = { get: (name) => (name === "agents" ? makeAgents(calls, { fail: "supervisor offline" }) : null) };
    engine.report(campaign, "p0", "需要人决策");

    for (let i = 0; i < 4; i += 1) {
      await engine.retryPendingReports();
      await flush(2);
    }

    const current = store.getCampaign(campaign.id);
    const entry = current.reports.at(-1);
    assert.equal(calls.length, 2, "reportMaxAttempts=2 后不得再投递");
    assert.equal(entry.deliveryState, "failed");
    assert.equal(entry.deliveryAttempts, 2);
    assert.match(entry.deliveryError, /supervisor offline/);
    assert.equal(entry.hostNotified, false);
    assert.equal(current.status, "running", "简单汇报投递失败不阻塞");
    assert.equal(current.blocked ?? null, null);
  } finally {
    env.cleanup();
  }
});

// ---------------------------------------------------------------------------
// 4. 送达成功：hostNotified=true，不误停批
// ---------------------------------------------------------------------------
test("report-safe: 监工 followup 成功才置 hostNotified=true，p0 不因投递停批", async () => {
  const env = makeEnv();
  const { engine, store } = env;
  try {
    const calls = [];
    const campaign = makeCampaign({ supervisor: { sessionId: "sess-sup" } });
    store.saveCampaign(campaign);
    engine.ctx = { get: (name) => (name === "agents" ? makeAgents(calls) : null) };
    engine.report(campaign, "p0", "任务停批需要人类决定");

    await flush();
    const current = store.getCampaign(campaign.id);
    const entry = current.reports.at(-1);
    assert.equal(calls.length, 1);
    assert.equal(entry.deliveryState, "delivered");
    assert.equal(entry.deliveryAttempts, 0, "首次成功不计失败次数");
    assert.equal(entry.hostNotified, true);
    assert.equal(entry.ackState, "unacked");
    assert.equal(current.status, "running", "送达成功不应停批");
  } finally {
    env.cleanup();
  }
});

// ---------------------------------------------------------------------------
// 5. ackReport：人类确认、幂等
// ---------------------------------------------------------------------------
test("report-safe: ackReport 只允许 verified human，重复确认幂等且只落一次账", async () => {
  const env = makeEnv();
  const { engine, store } = env;
  try {
    const campaign = makeCampaign();
    store.saveCampaign(campaign);
    const { ok } = engine.report(campaign, "p0", "请确认后继续");
    assert.equal(ok, true);
    await flush();
    const reportId = store.getCampaign(campaign.id).reports.at(-1).id;

    const first = engine.ackReport(campaign.id, reportId, HUMAN_ACTOR);
    assert.equal(first.ok, true);
    assert.equal(first.alreadyAcked, false);
    assert.equal(first.report.ackState, "acked");
    assert.equal(first.report.ackBy, "human:alice");
    assert.equal(first.report.ackAt, new Date(START).toISOString());
    assert.equal(countEvents(first.campaign, "campaign.report.acked"), 1);

    const second = engine.ackReport(campaign.id, reportId, HUMAN_ACTOR);
    assert.equal(second.ok, true);
    assert.equal(second.alreadyAcked, true);
    assert.equal(countEvents(second.campaign, "campaign.report.acked"), 1, "重复确认不得重复落账");
  } finally {
    env.cleanup();
  }
});

// ---------------------------------------------------------------------------
// 5.1 cluster_user_action ack_report：只认当前回合真实用户消息，不按文本找 reportId
// ---------------------------------------------------------------------------
test("report-safe: ack_report 走 cluster_user_action；只认当前回合真实用户消息，重复确认幂等", async () => {
  const env = makeEnv();
  const { engine, store } = env;
  try {
    const campaign = makeCampaign({ workspaceId: "ws-report-safe", supervisor: { sessionId: "sess-owner" } });
    store.saveCampaign(campaign);
    const claimed = engine.claimProjectOwner({ workspaceId: "ws-report-safe", sessionId: "sess-owner", agentName: "report owner" });
    assert.equal(claimed.ok, true, JSON.stringify(claimed));
    assert.equal(engine.report(campaign, "p0", "请确认后继续").ok, true);
    await flush();
    const report = store.getCampaign(campaign.id).reports.at(-1);
    const reportId = report.id;

    const agentOnly = await engine.executeProjectOwnerUserAction({
      agent: reportOwnerTurnAgent({ ...reportOwnerMessage("确认", "msg-agent-1"), source: { kind: "agent", rpcId: "rpc-agent" } }),
      args: { action: "ack_report", reportId, intent: "用户确认了汇报" },
    });
    assert.equal(agentOnly.ok, false, "agent 来源消息不算人类确认");
    assert.equal(agentOnly.code, "human_turn_required");
    assert.equal(store.getCampaign(campaign.id).reports.find((item) => item.id === reportId).ackState, "unacked");

    // 用户消息正文不含 reportId；动作与目标由模型理解后提交。
    const signed = await engine.executeProjectOwnerUserAction({
      agent: reportOwnerTurnAgent(reportOwnerMessage("好的，确认继续", "msg-user-1")),
      args: { action: "ack_report", reportId, intent: "用户确认收到该汇报，可以继续" },
    });
    assert.equal(signed.ok, true, JSON.stringify(signed));
    assert.equal(signed.alreadyAcked, false);
    const acked = store.getCampaign(campaign.id).reports.find((item) => item.id === reportId);
    assert.equal(acked.ackState, "acked");
    assert.equal(acked.ackMessageId, "msg-user-1");
    assert.equal(acked.ackBy, "human:message:msg-user-1");
    const event = store.getCampaign(campaign.id).events.filter((item) => item.kind === "campaign.report.acked").at(-1);
    assert.equal(event.kind, "campaign.report.acked");
    assert.equal(event.payload.messageId, "msg-user-1");
    assert.equal(event.payload.via, "conversation");

    const duplicate = await engine.executeProjectOwnerUserAction({
      agent: reportOwnerTurnAgent(reportOwnerMessage("好的，确认继续", "msg-user-1")),
      args: { action: "ack_report", reportId, intent: "用户确认收到该汇报，可以继续" },
    });
    assert.equal(duplicate.ok, true);
    assert.equal(duplicate.alreadyAcked, true);
    assert.equal(countEvents(store.getCampaign(campaign.id), "campaign.report.acked"), 1);
  } finally {
    env.cleanup();
  }
});

// ---------------------------------------------------------------------------
// 5.2 gate-blocked 的 P0 也能签：确认即解除停批并续跑（W51 实测回归）
// ---------------------------------------------------------------------------
test("report-safe: 停批后的 P0 仍可由会话动作确认，确认即解除 report_gate 并续跑", async () => {
  const env = makeEnv();
  const { engine, store } = env;
  try {
    const campaign = makeCampaign({
      workspaceId: "ws-report-safe",
      supervisor: { sessionId: "sess-owner" },
      nodes: [{ id: "u1", status: "pending" }],
      units: [{ id: "u1", status: "pending" }],
    });
    store.saveCampaign(campaign);
    assert.equal(engine.claimProjectOwner({ workspaceId: "ws-report-safe", sessionId: "sess-owner", agentName: "report owner" }).ok, true);
    assert.equal(engine.report(campaign, "p0", "停批前的确认").ok, true);
    await flush();
    const report = store.getCampaign(campaign.id).reports.at(-1);
    engine.blockForReportGate(campaign, report, {
      reason: "ack-timeout",
      blockedReason: `P0 汇报未确认：${report.id}`,
      deadline: Date.now() - 1000,
    });
    const blocked = store.getCampaign(campaign.id);
    assert.equal(blocked.status, "blocked");
    assert.equal(blocked.reports.find((item) => item.id === report.id).ackState, "gate-blocked");
    engine.schedule = () => {};

    const signed = await engine.executeProjectOwnerUserAction({
      agent: reportOwnerTurnAgent(reportOwnerMessage("我确认收到，继续", "msg-user-gate-1")),
      args: { action: "ack_report", reportId: report.id, intent: "用户确认收到 P0 汇报，可以继续" },
    });
    assert.equal(signed.ok, true, JSON.stringify(signed));
    assert.equal(signed.report.ackState, "acked");
    assert.equal(signed.report.ackMessageId, "msg-user-gate-1");
    const after = store.getCampaign(campaign.id);
    assert.equal(["planned", "running"].includes(after.status), true, `确认后应解除停批并续跑（actual=${after.status}）`);
    assert.equal(after.blocked, null);
    assert.equal(after.blockedReason, null);
    const events = after.events.map((event) => event.kind);
    assert.equal(events.includes("campaign.report.acked"), true);
    assert.equal(events.includes("campaign.resumed"), true);
    const resumed = after.events.filter((event) => event.kind === "campaign.resumed").at(-1);
    assert.equal(resumed.payload.reason, "report-acked");
    assert.equal(resumed.payload.reportId, report.id);
  } finally {
    env.cleanup();
  }
});

// ---------------------------------------------------------------------------
// 6. ackReport：身份/未知/非法 fail-closed
// ---------------------------------------------------------------------------
test("report-safe: ackReport 拒绝非人类，未知 campaign/report 404，非法 id 422", async () => {
  const env = makeEnv();
  const { engine, store } = env;
  try {
    const campaign = makeCampaign();
    store.saveCampaign(campaign);
    engine.report(campaign, "p0", "x");
    await flush();
    const reportId = store.getCampaign(campaign.id).reports.at(-1).id;

    for (const actor of [
      null,
      { principalId: "agent:a", kind: "agent", origin: "tool", trust: "host" },
      { principalId: "human:fake", kind: "human", origin: "panel", trust: "unverified" },
    ]) {
      const rejected = engine.ackReport(campaign.id, reportId, actor);
      assert.equal(rejected.ok, false);
      assert.equal(rejected.status, 403);
      assert.equal(rejected.code, "human_grant_required");
    }

    assert.equal(engine.ackReport("ghost", reportId, HUMAN_ACTOR).status, 404);
    assert.equal(engine.ackReport(campaign.id, "rep-missing", HUMAN_ACTOR).status, 404);
    assert.equal(engine.ackReport(campaign.id, " bad", HUMAN_ACTOR).status, 422);
  } finally {
    env.cleanup();
  }
});

// ---------------------------------------------------------------------------
// 7. 确认窗口：未超时不停批，超时停批，重复 tick 不重复落事件
// ---------------------------------------------------------------------------
test("report-safe: 决策类汇报确认窗口未超时不停批，超时停批且重复检查不重复触发", async () => {
  let clock = START;
  const env = makeEnv({ now: () => clock, config: { reportAckTtlMs: 60_000 }, agents: makeAgents([]) });
  const { engine, store } = env;
  try {
    const campaign = makeCampaign({ supervisor: { sessionId: "sess-sup" } });
    store.saveCampaign(campaign);
    engine.report(campaign, "decision", "等待确认", { requiresAck: true });
    await flush();
    assert.equal(store.getCampaign(campaign.id).status, "running");

    clock = START + 59_999;
    engine.guardProgress(store.getCampaign(campaign.id));
    assert.equal(store.getCampaign(campaign.id).status, "running", "窗口内不得停批");

    clock = START + 60_001;
    const current = store.getCampaign(campaign.id);
    engine.guardProgress(current);
    assert.equal(current.status, "blocked");
    assert.match(current.blockedReason, /P0 汇报未确认/);
    assert.equal(countEvents(current, "campaign.report.unacked"), 1);

    engine.guardProgress(current);
    engine.guardReportAcks(current);
    assert.equal(countEvents(current, "campaign.report.unacked"), 1, "同一 campaign 不重复落 unacked 事件");
  } finally {
    env.cleanup();
  }
});

// ---------------------------------------------------------------------------
// 8. TTL 归一：非法回落默认，campaign.policy 可覆盖
// ---------------------------------------------------------------------------
test("report-safe: reportAckTtlMs 非法值回落 30min，campaign.policy 可逐任务覆盖", async () => {
  const env = makeEnv({ config: { reportAckTtlMs: 5_000 } });
  const { engine, store } = env;
  try {
    const campaign = makeCampaign();
    store.saveCampaign(campaign);
    engine.report(campaign, "p0", "x");
    const entry = store.getCampaign(campaign.id).reports.at(-1);
    assert.equal(entry.ackTtlMs, DEFAULT_ACK_TTL_MS);
    assert.equal(entry.ackDeadline, new Date(START + DEFAULT_ACK_TTL_MS).toISOString());

    const overridden = makeCampaign({ id: "c-override", policy: { reportAckTtlMs: 60_000 } });
    store.saveCampaign(overridden);
    engine.report(overridden, "p0", "y");
    const overrideEntry = store.getCampaign("c-override").reports.at(-1);
    assert.equal(overrideEntry.ackTtlMs, 60_000);
  } finally {
    env.cleanup();
  }
});

// ---------------------------------------------------------------------------
// 9. 旧数据兼容：无 ack 字段不追溯停批，仍可补确认
// ---------------------------------------------------------------------------
test("report-safe: 旧 report 无 ack 字段不追溯停批，ackReport 兼容补确认", async () => {
  const env = makeEnv();
  const { engine, store } = env;
  try {
    const legacy = {
      id: "rep-legacy",
      kind: "p0",
      text: "升级前的 P0",
      at: new Date(START - 2 * 60 * 60 * 1000).toISOString(),
      deliveryState: "delivered",
      deliveryAttempts: 0,
      deliveryError: null,
    };
    const campaign = makeCampaign({ reports: [legacy] });
    store.saveCampaign(campaign);

    engine.guardProgress(store.getCampaign(campaign.id));
    assert.equal(store.getCampaign(campaign.id).status, "running", "旧数据不得在升级后立刻停批");

    const acked = engine.ackReport(campaign.id, legacy.id, HUMAN_ACTOR);
    assert.equal(acked.ok, true);
    assert.equal(acked.report.ackState, "acked");
    assert.equal(acked.report.ackBy, "human:alice");
  } finally {
    env.cleanup();
  }
});

// ---------------------------------------------------------------------------
// 10. 面板路由：/api/reports/ack 走入口事实 + engine.ackReport
// ---------------------------------------------------------------------------
function makePost({ token, url, body }) {
  const handlers = {};
  const req = {
    method: "POST",
    url,
    headers: { host: "127.0.0.1:58103", [TOKEN_HEADER]: token },
    socket: { remoteAddress: "127.0.0.1" },
    handlers,
    on(event, fn) {
      handlers[event] = fn;
    },
  };
  setImmediate(() => {
    if (body !== undefined) handlers.data?.(Buffer.from(JSON.stringify(body)));
    handlers.end?.();
  });
  return req;
}

function makeRes() {
  const res = {
    statusCode: null,
    body: "",
    writeHead(code) {
      res.statusCode = code;
    },
    end(body) {
      res.body += body || "";
    },
  };
  return res;
}

test("server: POST /api/reports/ack 用入口事实归一人类，缺参 422、未知 404 透传", async () => {
  const calls = [];
  const engine = {
    ackReport(campaignId, reportId, actor) {
      calls.push({ campaignId, reportId, actor });
      if (reportId === "ghost") {
        return { ok: false, code: "report_not_found", status: 404, error: "未登记的汇报: ghost" };
      }
      return { ok: true, report: { id: reportId, ackState: "acked" } };
    },
  };
  const server = new PanelServer({
    ctx: { get: () => null },
    engine,
    config: { routePath: "/plugins/agent-cluster" },
    logger: () => {},
  });
  const url = "/plugins/agent-cluster/api/reports/ack";

  const missing = makeRes();
  await server.handle(makePost({ token: server.token, url, body: { campaignId: "c1" } }), missing);
  assert.equal(missing.statusCode, 422);
  assert.equal(JSON.parse(missing.body).code, "invalid_request");

  const ok = makeRes();
  await server.handle(makePost({ token: server.token, url, body: { campaignId: "c1", reportId: "rep-1" } }), ok);
  assert.equal(ok.statusCode, 200);
  assert.equal(JSON.parse(ok.body).ok, true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].campaignId, "c1");
  assert.equal(calls[0].reportId, "rep-1");
  assert.equal(calls[0].actor.kind, "human");
  assert.equal(calls[0].actor.trust, "verified");

  const ghost = makeRes();
  await server.handle(makePost({ token: server.token, url, body: { id: "c1", reportId: "ghost" } }), ghost);
  assert.equal(ghost.statusCode, 404);
  assert.equal(JSON.parse(ghost.body).code, "report_not_found");
});
