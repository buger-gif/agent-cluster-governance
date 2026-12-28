/**
 * W70-2 历史出口：archive（可逆、不改 status、不删账本/证据）与 abandon（cancel+自动归档）。
 * 仅验证人类面板可写；agent/工具/请求体自证 403；默认列表/observe/tick/常规 duty 排除归档；
 * 未签 P0 仍留待签；blocked/paused/terminal 可归档，推进中/活跃节点 fail-closed；解档恢复原状态。
 */
import assert from "node:assert/strict";
import test from "node:test";
import { PanelServer } from "../lib/server.js";
import { normalizeActor, actorFromPanel } from "../lib/actor.js";
import { makeEngine, makeRunner, withTempDir } from "./fake-runner.mjs";

const TOKEN = "archive-test-token";
const PATH = "/plugins/agent-cluster";
const human = () => actorFromPanel({ authorized: true, tokenOk: true, sameOrigin: true, remoteAddress: "127.0.0.1" });
const agent = () => normalizeActor({ principalId: "agent:project-owner-1", kind: "agent", origin: "tool", trust: "host" });
const forgedHuman = () => normalizeActor({ principalId: "human:spoof", kind: "human", origin: "tool", trust: "unverified" });

function manualCampaign(over = {}) {
  const at = new Date().toISOString();
  return {
    id: `c-w70-2-${Math.random().toString(36).slice(2, 8)}`,
    objective: "W70-2 归档夹具",
    status: "blocked",
    workspaceId: "ws-archive",
    createdAt: at,
    updatedAt: at,
    schemaVersion: 2,
    nodes: [],
    units: [],
    reports: [],
    approvals: [],
    events: [],
    plan: { revision: 1 },
    policy: {},
    blocked: { code: "node_failed", reason: "等待人工处理", blockSeq: 1, at },
    blockedHistory: [{ code: "node_failed", reason: "等待人工处理", blockSeq: 1, at }],
    ...over,
  };
}

function makeReq({ method = "POST", route, body, token, remoteAddress = "127.0.0.1", headers: extra = {} }) {
  const handlers = {};
  const headers = { host: "127.0.0.1:58103", ...(token ? { "x-agent-cluster-token": token } : {}), ...extra };
  const req = {
    method,
    url: `${PATH}${route}`,
    headers,
    socket: { remoteAddress },
    on(event, fn) { handlers[event] = fn; },
  };
  setImmediate(() => {
    if (body !== undefined) handlers.data?.(Buffer.from(typeof body === "string" ? body : JSON.stringify(body)));
    handlers.end?.();
  });
  return req;
}

async function http(server, options) {
  const req = makeReq(options);
  const res = {
    statusCode: null,
    headers: null,
    body: "",
    writeHead(code, headers) { res.statusCode = code; res.headers = headers; },
    end(body) { res.body += body || ""; },
  };
  await server.handle(req, res);
  let json = null;
  try { json = JSON.parse(res.body); } catch { /* keep null */ }
  return { status: res.statusCode, json, body: res.body };
}

function openDuties(engine, campaignId) {
  return engine.duty.list({ campaignId }).filter((item) => ["open", "sent", "escalated"].includes(item.state));
}

test("W70-2 权限闸：agent/伪造身份/未带面板凭据 403 不落账；/api/control 不暴露", async () => {
  const { dir, cleanup } = withTempDir("agent-cluster-w70-2-auth-");
  const { engine } = makeEngine(dir, makeRunner());
  try {
    await engine.init();
    const campaign = manualCampaign({ id: "c-auth" });
    engine.store.saveCampaign(campaign, "campaign.created", {});
    const before = engine.ledger("c-auth").length;

    for (const actor of [agent(), forgedHuman(), null]) {
      const archived = engine.archiveCampaign("c-auth", { actor, reason: "x" });
      assert.equal(archived.ok, false);
      assert.equal(archived.status, 403);
      assert.equal(archived.code, "human_only");
      const abandoned = engine.abandonCampaign("c-auth", { actor, confirmed: true });
      assert.equal(abandoned.ok, false);
      assert.equal(abandoned.status, 403);
    }
    let stored = engine.store.getCampaign("c-auth");
    assert.equal(stored.archived, undefined);
    assert.equal(stored.status, "blocked");
    assert.equal(engine.ledger("c-auth").length, before, "被拒调用不得落账");

    const server = new PanelServer({
      ctx: { get: () => null }, engine,
      config: { routePath: PATH, token: TOKEN, stateDir: dir, now: () => Date.now() },
      logger: () => {},
    });
    // 无 token + body 自证 verified human：仍是 403，不落账。
    const forged = await http(server, {
      route: "/api/campaign/archive",
      body: { campaignId: "c-auth", actor: { principalId: "human:owner", kind: "human", origin: "panel", trust: "verified" } },
    });
    assert.equal(forged.status, 403);
    // 有 token 但非回环连接：authorized 失败，403。
    const remote = await http(server, {
      route: "/api/campaign/abandon", token: TOKEN, remoteAddress: "10.8.8.8",
      body: { campaignId: "c-auth", confirmed: true },
    });
    assert.equal(remote.status, 403);
    // 未授权请求伪造 Origin / 跨源，同样拒绝。
    const noToken = await http(server, { route: "/api/campaign/archive", body: { campaignId: "c-auth" } });
    assert.equal(noToken.status, 403);
    assert.equal(engine.ledger("c-auth").length, before, "伪造/缺失面板凭据的请求不得落账");

    // 即使是已验证人类，/api/control 也不暴露 archive/abandon/unarchive。
    for (const action of ["archive", "abandon", "unarchive"]) {
      const viaControl = await http(server, { route: "/api/control", token: TOKEN, body: { id: "c-auth", action } });
      assert.equal(viaControl.status, 403, action);
      assert.equal(viaControl.json.code, "human_only", action);
    }
    stored = engine.store.getCampaign("c-auth");
    assert.equal(stored.archived, undefined);
    assert.equal(stored.status, "blocked");
    assert.equal(engine.ledger("c-auth").length, before, "/api/control 被拒调用不得落账");

  } finally {
    cleanup();
  }
});

test("W70-2 archive：验证人类可归档（可逆、status 不变、账本+1）；默认隐藏/无 duty/tick 排除；解档恢复", async () => {
  const { dir, cleanup } = withTempDir("agent-cluster-w70-2-archive-");
  const { engine } = makeEngine(dir, makeRunner());
  try {
    await engine.init();
    const campaign = manualCampaign({
      id: "c-blocked",
      objective: "陈旧阻塞任务",
      status: "blocked",
      tokens: { input: 11, output: 7 },
      nodes: [{ id: "u1", kind: "unit", status: "pending", attempts: 0, tokens: { input: 11, output: 7 } }],
      units: [{ id: "u1", status: "pending" }],
    });
    engine.store.saveCampaign(campaign, "campaign.created", {});
    // 另一条更老的可建议归档阻塞单 + 一条活跃单
    const oldAt = new Date(Date.now() - 48 * 3600_000).toISOString();
    engine.store.saveCampaign(manualCampaign({
      id: "c-old", objective: "陈年阻塞待归档", status: "blocked", createdAt: oldAt, updatedAt: oldAt,
    }), "campaign.created", {});
    // store.saveCampaign 会把 updatedAt 刷成 now；模拟从磁盘读回的陈账，把缓存对象活动时间改回 48h 前。
    const oldStored = engine.store.getCampaign("c-old");
    oldStored.createdAt = oldAt;
    oldStored.updatedAt = oldAt;
    engine.store.saveCampaign(manualCampaign({
      id: "c-active", objective: "活跃任务", status: "blocked",
      nodes: [{ id: "u1", kind: "unit", status: "pending", attempts: 0, tokens: { input: 5, output: 3 } }],
    }), "campaign.created", {});
    engine.rebuildDuty();
    assert.ok(openDuties(engine, "c-blocked").some((d) => d.kind === "campaign.blocked"), "归档前应有常规 blocked duty");

    const ledgerBefore = engine.ledger("c-blocked").length;
    const server = new PanelServer({
      ctx: { get: () => null }, engine,
      config: { routePath: PATH, token: TOKEN, stateDir: dir, now: () => Date.now() },
      logger: () => {},
    });
    const archivedAtBefore = Date.now();
    const res = await http(server, {
      route: "/api/campaign/archive", token: TOKEN,
      body: { campaignId: "c-blocked", reason: "  连续 3 天无进展，归档保留证据  " },
    });
    assert.equal(res.status, 200, res.body);
    assert.equal(res.json.ok, true);
    assert.equal(res.json.archived, true);
    assert.equal(res.json.status, "blocked", "归档不改 status");
    const stored = engine.store.getCampaign("c-blocked");
    assert.equal(stored.status, "blocked");
    assert.equal(stored.archived.by, "owner:local");
    assert.equal(stored.archived.reason, "连续 3 天无进展，归档保留证据");
    assert.ok(Date.parse(stored.archived.at) >= archivedAtBefore - 1000);
    assert.equal(stored.nodes.length, 1, "节点/证据不删除");
    assert.equal(stored.blocked.code, "node_failed", "阻断事实不删除");
    const entries = engine.ledger("c-blocked");
    assert.equal(entries.length, ledgerBefore + 1, "archive 账本 +1");
    assert.equal(entries.at(-1).kind, "campaign.archived");
    assert.equal(entries.at(-1).payload.status, "blocked");
    assert.equal(entries.at(-1).payload.by, "owner:local");
    assert.equal(entries.at(-1).payload.reason, "连续 3 天无进展，归档保留证据");
    assert.equal(engine.verifyLedger().ok, true);

    // 默认列表 / 工具快照 / state 均隐藏归档；includeArchived 才投影 archived/archivedAt。
    assert.equal(engine.list().some((item) => item.id === "c-blocked"), false);
    const listedArchived = engine.list({ includeArchived: true }).find((item) => item.id === "c-blocked");
    assert.equal(listedArchived.archived, true);
    assert.equal(listedArchived.archivedAt, stored.archived.at);
    assert.equal(listedArchived.archivedBy, "owner:local");

    const stateDefault = await server.state(new URLSearchParams("scope=all"));
    assert.equal(stateDefault.campaigns.some((c) => c.id === "c-blocked"), false, "state 默认不含归档");
    assert.equal(stateDefault.counts.blocked, 2, "counts 只计未归档");
    assert.equal(stateDefault.attention.blocked, 2, "attention 不计归档");
    assert.equal(stateDefault.archivedCount, 1);
    assert.equal(stateDefault.usage.input, 5, "usage 只计未归档活动集合");
    assert.equal(stateDefault.usage.output, 3);
    const stateWithArchived = await server.state(new URLSearchParams("scope=all&includeArchived=1"));
    const projected = stateWithArchived.campaigns.find((c) => c.id === "c-blocked");
    assert.ok(projected, "includeArchived=1 时投影归档行");
    assert.equal(projected.archived, true);
    assert.equal(projected.archivedAt, stored.archived.at);
    assert.equal(projected.status, "blocked");
    assert.equal(projected.archivedBy, "owner:local");
    assert.equal(projected.archivedReason, "连续 3 天无进展，归档保留证据");
    assert.equal(stateWithArchived.usage.input, 5, "includeArchived 时 usage 仍不计归档");
    assert.equal(stateWithArchived.attention.blocked, 2);

    // 常规 duty 排除归档（归档 + 全量 rebuild + tick 都不再派生/不复活）；解档前不会自动恢复。
    const tick1 = await engine.supervisorTick();
    assert.equal(tick1.blocked.includes("c-blocked"), false, "tick 不处理归档单");
    assert.equal(tick1.driven.includes("c-blocked"), false);
    engine.rebuildDuty();
    assert.equal(openDuties(engine, "c-blocked").length, 0, "归档后常规 duty 不派生/已撤回");
    assert.equal(engine.deriveDuty({ campaigns: [engine.store.getCampaign("c-blocked")] }).length, 0);
    const archivedAt = stored.archived.at;
    assert.equal(engine.store.getCampaign("c-blocked").archived.at, archivedAt, "tick/rebuild 不自动解档");
    assert.equal(engine.ledger("c-blocked").length, ledgerBefore + 1, "tick/rebuild 不新增解档事件");
    assert.equal(engine.schedule(engine.store.getCampaign("c-blocked")), undefined, "archived 不启动驱动");
    assert.equal(engine.driving.has("c-blocked"), false);

    // 解档：恢复原状态与上限约束（不变更 policy/capacity），常规 duty 重新可见；不自动 resume/running。
    const resU = await http(server, { route: "/api/campaign/unarchive", token: TOKEN, body: { campaignId: "c-blocked", reason: "需要重新处理" } });
    assert.equal(resU.status, 200, resU.body);
    assert.equal(resU.json.ok, true);
    assert.equal(resU.json.unarchived, true);
    assert.equal(resU.json.status, "blocked");
    const restored = engine.store.getCampaign("c-blocked");
    assert.equal(restored.status, "blocked", "解档恢复原状态");
    assert.equal(restored.archived, undefined);
    assert.deepEqual(restored.policy, {}, "解档不改上限约束");
    assert.deepEqual(restored.nodes, campaign.nodes);
    const entries2 = engine.ledger("c-blocked");
    assert.equal(entries2.length, ledgerBefore + 2);
    assert.equal(entries2.at(-1).kind, "campaign.unarchived");
    assert.equal(entries2.at(-1).payload.previousArchived.at, archivedAt);
    assert.equal(engine.verifyLedger().ok, true);
    assert.equal(engine.list().some((item) => item.id === "c-blocked"), true, "解档后回到默认列表");
    engine.rebuildDuty();
    assert.ok(openDuties(engine, "c-blocked").some((d) => d.kind === "campaign.blocked"), "解档后常规 duty 重新派生");
    const stateAfter = await server.state(new URLSearchParams("scope=all"));
    const back = stateAfter.campaigns.find((c) => c.id === "c-blocked");
    assert.ok(back);
    assert.equal(back.archived, false);
    assert.equal(back.archivedAt, null);
    assert.equal(stateAfter.archivedCount, 0);
  } finally {
    cleanup();
  }
});

test("W70-2 abandon：cancel(reason=abandoned_by_human)+自动 archive，三事件落账；解档回到 cancelled；新引擎重放完整", async () => {
  const { dir, cleanup } = withTempDir("agent-cluster-w70-2-abandon-");
  const { engine } = makeEngine(dir, makeRunner());
  try {
    await engine.init();
    const campaign = manualCampaign({
      id: "c-abandon", objective: "确认不再要结果的阻塞任务", status: "paused", pausedAt: new Date().toISOString(), pauseEpoch: 1,
      nodes: [{ id: "u1", kind: "unit", status: "pending", attempts: 0 }], units: [{ id: "u1", status: "pending" }],
    });
    engine.store.saveCampaign(campaign, "campaign.created", {});
    engine.rebuildDuty();
    const before = engine.ledger("c-abandon").length;
    const server = new PanelServer({
      ctx: { get: () => null }, engine,
      config: { routePath: PATH, token: TOKEN, stateDir: dir, now: () => Date.now() },
      logger: () => {},
    });
    const res = await http(server, {
      route: "/api/campaign/abandon", token: TOKEN,
      body: { campaignId: "c-abandon", confirmed: true, reason: "客户已取消需求" },
    });
    assert.equal(res.status, 200, res.body);
    assert.equal(res.json.ok, true);
    assert.equal(res.json.abandoned, true);
    assert.equal(res.json.archived, true);
    assert.equal(res.json.status, "cancelled");
    assert.equal(res.json.confirmed, true);
    const stored = engine.store.getCampaign("c-abandon");
    assert.equal(stored.status, "cancelled");
    assert.equal(typeof stored.cancelledAt, "string");
    assert.equal(stored.cancelReason, "abandoned_by_human");
    assert.equal(stored.archived.by, "owner:local");
    assert.equal(stored.archived.reason, "客户已取消需求");
    assert.equal(typeof stored.archived.at, "string");
    assert.equal(stored.nodes[0].status, "pending", "cancel 只收口 running/queued；未运行的 pending 节点保留但不再调度");
    assert.equal(stored.nodes.length, 1, "不删节点/结果/证据");
    const entries = engine.ledger("c-abandon");
    assert.equal(entries.length, before + 3, "abandon 写 cancelled+abandoned+archived 三条");
    assert.deepEqual(entries.slice(-3).map((e) => e.kind), ["campaign.cancelled", "campaign.abandoned", "campaign.archived"]);
    const cancelledEntry = entries.at(-3);
    assert.equal(cancelledEntry.payload.reason, "abandoned_by_human");
    assert.equal(cancelledEntry.payload.confirmed, true);
    const abandonedEntry = entries.at(-2);
    assert.equal(abandonedEntry.payload.reason, "abandoned_by_human");
    assert.equal(abandonedEntry.payload.confirmed, true);
    assert.equal(abandonedEntry.payload.by, "owner:local");
    assert.equal(entries.at(-1).payload.status, "cancelled");
    assert.equal(engine.verifyLedger().ok, true);
    const events = engine.store.getCampaign("c-abandon").events.map((e) => e.kind);
    for (const kind of ["campaign.cancelled", "campaign.abandoned", "campaign.archived"]) assert.ok(events.includes(kind), kind);

    // 归档语义同样生效：默认列表/state/observe 隐藏，duty 无常规待办，tick 不处理。
    assert.equal(engine.list().some((i) => i.id === "c-abandon"), false);
    assert.equal(openDuties(engine, "c-abandon").length, 0);
    const tick = await engine.supervisorTick();
    assert.equal(tick.driven.includes("c-abandon"), false);
    assert.equal(tick.blocked.includes("c-abandon"), false);
    const state = await server.state(new URLSearchParams("scope=all"));
    assert.equal(state.campaigns.some((c) => c.id === "c-abandon"), false);
    const stateAll = await server.state(new URLSearchParams("scope=all&includeArchived=1"));
    const row = stateAll.campaigns.find((c) => c.id === "c-abandon");
    assert.ok(row);
    assert.equal(row.archived, true);
    assert.equal(row.status, "cancelled");

    // 解档：仍是 cancelled（不被自动恢复或复活），归档标记清除，账本 +1。
    const un = await http(server, { route: "/api/campaign/unarchive", token: TOKEN, body: { campaignId: "c-abandon" } });
    assert.equal(un.status, 200, un.body);
    assert.equal(un.json.status, "cancelled");
    const restored = engine.store.getCampaign("c-abandon");
    assert.equal(restored.status, "cancelled");
    assert.equal(restored.archived, undefined);
    assert.equal(engine.ledger("c-abandon").at(-1).kind, "campaign.unarchived");
    assert.equal(engine.verifyLedger().ok, true);

    // 重新归档以便验证重放：再归档 cancelled 单（terminal 允许）。
    const again = engine.archiveCampaign("c-abandon", { actor: human(), reason: "重放夹具" });
    assert.equal(again.ok, true, JSON.stringify(again));
    assert.equal(engine.verifyLedger().ok, true);

    // 账本 hash/重放完整：同目录新建 engine，归档态/状态/历史/hash 链全部还在。
    const { engine: replay } = makeEngine(dir, makeRunner());
    await replay.init();
    const replayed = replay.store.getCampaign("c-abandon");
    assert.equal(replayed.status, "cancelled");
    assert.equal(replayed.archived.reason, "重放夹具");
    assert.equal(replayed.cancelReason, "abandoned_by_human");
    const kinds = replay.ledger("c-abandon").map((e) => e.kind);
    for (const kind of ["campaign.cancelled", "campaign.abandoned", "campaign.archived", "campaign.unarchived"]) {
      assert.ok(kinds.includes(kind), kind);
    }
    assert.equal(replay.verifyLedger().ok, true);
    assert.equal(replay.list().some((i) => i.id === "c-abandon"), false, "重放后默认列表仍隐藏归档");
    assert.equal(replay.list({ includeArchived: true }).some((i) => i.id === "c-abandon" && i.archived === true), true);
  } finally {
    cleanup();
  }
});

test("W70-2 归档后未签 P0 仍留待签（非终态 P0 通道不变）", async () => {
  const { dir, cleanup } = withTempDir("agent-cluster-w70-2-p0-");
  const { engine } = makeEngine(dir, makeRunner());
  try {
    await engine.init();
    const campaign = manualCampaign({
      id: "c-p0", objective: "带未签 P0 的阻塞任务", status: "blocked",
      reports: [{ id: "rep-p0", kind: "p0", ackState: "unacked", ackDeadline: new Date(Date.now() + 3600_000).toISOString(), ackNonce: "nonce-1" }],
    });
    engine.store.saveCampaign(campaign, "campaign.created", {});
    engine.rebuildDuty();
    assert.ok(openDuties(engine, "c-p0").some((d) => d.kind === "campaign.blocked"));
    assert.ok(openDuties(engine, "c-p0").some((d) => d.kind === "p0.unacked"), "归档前应有 p0.unacked");
    const res = engine.archiveCampaign("c-p0", { actor: human(), reason: "归档但仍需用户签 P0" });
    assert.equal(res.ok, true, JSON.stringify(res));
    const stored = engine.store.getCampaign("c-p0");
    assert.equal(stored.reports[0].ackState, "unacked", "归档不改 P0 签收态");
    engine.rebuildDuty();
    await engine.supervisorTick();
    engine.rebuildDuty();
    const duties = openDuties(engine, "c-p0");
    assert.equal(duties.some((d) => d.kind === "campaign.blocked"), false, "常规 duty 仍排除");
    assert.equal(duties.filter((d) => d.kind === "p0.unacked").length, 0, "p0.unacked 不再向 AI 会话派生/投递");
    const closedP0 = engine.duty.list({ campaignId: "c-p0" }).filter((d) => d.kind === "p0.unacked");
    assert.ok(closedP0.length >= 1 && closedP0.every((d) => d.state === "acked" && d.resolvedBy === "policy:no_agent_p0_delivery"), "p0 duty 以策略原因幂等关闭");
    // 再推进一拍也不复活、不把策略关闭冒充人类签收：报告 ackState 保持 unacked 供面板人类确认。
    await engine.supervisorTick();
    engine.rebuildDuty();
    assert.equal(openDuties(engine, "c-p0").filter((d) => d.kind === "p0.unacked").length, 0, "同 occurrence 不重复派生");
    assert.equal(engine.store.getCampaign("c-p0").reports[0].ackState, "unacked", "策略关闭投递不等于人类已签 P0");
    // 默认列表隐藏且归档未撤销账本/报告证据。
    assert.equal(engine.list().some((i) => i.id === "c-p0"), false);
    assert.equal(engine.ledger("c-p0").some((e) => e.kind === "campaign.archived"), true);
  } finally {
    cleanup();
  }
});

test("W70-2 资格闸：blocked/paused/terminal 允许且 status 不变；推进中/活跃节点/活跃驱动 fail-closed", async () => {
  const { dir, cleanup } = withTempDir("agent-cluster-w70-2-gate-");
  const { engine } = makeEngine(dir, makeRunner());
  try {
    await engine.init();
    const allowed = ["blocked", "paused", "completed", "cancelled", "delivered"];
    for (const status of allowed) {
      const id = `c-allow-${status}`;
      engine.store.saveCampaign(manualCampaign({
        id, status, objective: `允许归档 ${status}`,
        ...(status === "cancelled" ? { cancelledAt: new Date().toISOString(), cancelEpoch: 1 } : {}),
      }), "campaign.created", {});
      const res = engine.archiveCampaign(id, { actor: human(), reason: `状态 ${status}` });
      assert.equal(res.ok, true, `${status}: ${JSON.stringify(res)}`);
      assert.equal(res.status, status, "归档保持原 status");
      const stored = engine.store.getCampaign(id);
      assert.equal(stored.status, status);
      assert.equal(stored.archived.reason, `状态 ${status}`);
      assert.equal(engine.verifyLedger().ok, true);
    }
    const deniedStatuses = ["running", "planned", "listening", "awaiting-human", "planning"];
    for (const status of deniedStatuses) {
      const id = `c-deny-${status}`;
      engine.store.saveCampaign(manualCampaign({ id, status, objective: `拒绝 ${status}`, blocked: null, blockedHistory: [] }), "campaign.created", {});
      const before = engine.ledger(id).length;
      const res = engine.archiveCampaign(id, { actor: human() });
      assert.equal(res.ok, false, `${status} 不应允许归档`);
      assert.equal(res.status, 409);
      assert.equal(res.code, "campaign_in_progress");
      assert.equal(engine.ledger(id).length, before, "被拒归档不落账");
      assert.equal(engine.store.getCampaign(id).archived, undefined);
    }
    for (const nodeStatus of ["running", "queued"]) {
      const id = `c-node-${nodeStatus}`;
      engine.store.saveCampaign(manualCampaign({
        id, status: "paused", objective: `活跃节点 ${nodeStatus}`,
        nodes: [{ id: "u1", kind: "unit", status: nodeStatus, attempts: 0 }],
      }), "campaign.created", {});
      const before = engine.ledger(id).length;
      const res = engine.archiveCampaign(id, { actor: human() });
      assert.equal(res.ok, false, `${nodeStatus} 节点应 fail-closed`);
      assert.equal(res.status, 409);
      assert.equal(res.code, "campaign_has_active_nodes");
      assert.equal(engine.ledger(id).length, before);
    }
    // 活跃驱动句柄/驱动集合：即便 status 被标成 paused，也 fail-closed。
    const idDriving = "c-driving";
    engine.store.saveCampaign(manualCampaign({ id: idDriving, status: "paused", objective: "仍在驱动" }), "campaign.created", {});
    engine.driving.add(idDriving);
    try {
      const res = engine.archiveCampaign(idDriving, { actor: human() });
      assert.equal(res.ok, false);
      assert.equal(res.status, 409);
      assert.equal(res.code, "campaign_driving");
      assert.equal(engine.store.getCampaign(idDriving).archived, undefined);
    } finally {
      engine.driving.delete(idDriving);
    }
    // abandon 同样受权限与终态闸约束；重复归档/未归档解档 fail-closed。
    const dup = engine.archiveCampaign("c-allow-blocked", { actor: human() });
    assert.equal(dup.ok, false);
    assert.equal(dup.code, "already_archived");
    const notArchived = engine.unarchiveCampaign("c-deny-running", { actor: human() });
    assert.equal(notArchived.ok, false);
    assert.equal(notArchived.code, "not_archived");
    const humanAgentAbandon = engine.abandonCampaign("c-deny-running", { actor: agent(), confirmed: true });
    assert.equal(humanAgentAbandon.status, 403);
    const terminalAbandon = engine.abandonCampaign("c-allow-completed", { actor: human(), confirmed: true });
    assert.equal(terminalAbandon.ok, false);
    assert.equal(terminalAbandon.code, "campaign_terminal");
    assert.equal(engine.store.getCampaign("c-allow-completed").status, "completed");
    assert.equal(engine.verifyLedger().ok, true);
  } finally {
    cleanup();
  }
});
