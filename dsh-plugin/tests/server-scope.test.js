/**
 * server-scope.test.js — /api/state 的 scope/supervisor/ledger 读路径（U1）。
 *
 * 契约（docs/specs/contracts/state-files.md §4.2）：
 * - `scope=recent|history`（缺省 recent）：只过滤 `campaigns`；终态=completed|cancelled，
 *   blocked 属非终态；recent = 非终态且（活状态 或 updatedAt 在 24h 内）。
 * - `supervisor=<sessionId|unbound>`：按 campaign 顶层 supervisor 过滤，与 scope 取交集。
 * - `supervisors[]`：key/agent/短 session/recent+history 计数，未绑定单独一组。
 * - `ledger[]`：最近 limit（缺省/上限 100）条完整 payload；`verified` 来自 store.verify().ok。
 * - `count` 为过滤后数量，`counts/usage/queue/attention/seat` 保持全量口径（兼容旧面板）。
 *
 * 主 fixture 精确镜像 default 实例的 47 个存量 campaign 分布：
 * recent=6（1 awaiting-human + 5 个 24h 内 blocked）、history=41；
 * 绑定监工 7（两个会话 4+3）、未绑定 40。
 */
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import {
  campaignScopeOf, LEDGER_TAIL_LIMIT, PanelServer, scopeCountsOf,
  supervisorKeyOf, supervisorsView, UNBOUND_SUPERVISOR_KEY,
} from "../lib/server.js";

const TOKEN_HEADER = "x-agent-cluster-token";
/** 固定「现在」：2026-12-15T12:09:43+08:00，与验收语料同一时刻。 */
const NOW_MS = Date.parse("2026-12-15T12:09:43.000+08:00");
const NOW = () => NOW_MS;
const SESSION_A = "session-7b1d21e1-09d7-4665-8a2d-ac84b7778981";
const SESSION_B = "session-aa1dcc46-6e6c-4b56-8244-b391be91757a";
const SHORT_A = "b7778981";
const SHORT_B = "be91757a";

function campaign(id, status, updatedAt, supervisor = null, overrides = {}) {
  return {
    id,
    objective: `目标 ${id}`,
    status,
    stage: "S2",
    topology: "mapReduce",
    createdAt: "2026-12-13T00:00:00.000Z",
    updatedAt,
    supervisor,
    units: [],
    nodes: [],
    tokens: { input: 1, output: 1 },
    pendingApprovals: 0,
    openQuestions: 0,
    deferred: [],
    ...overrides,
  };
}

/** 47 个存量 campaign：分布与 default 实例一致（见文件头）。 */
function fixture47() {
  const recentBound = [
    campaign("c-b1", "blocked", "2026-12-14T07:46:43.998Z", { sessionId: SESSION_A, agent: null }),
    campaign("c-b2", "blocked", "2026-12-14T07:49:09.027Z", { sessionId: SESSION_A, agent: null }),
    campaign("c-b3", "blocked", "2026-12-14T07:52:48.767Z", { sessionId: SESSION_A, agent: null }),
    campaign("c-b4", "blocked", "2026-12-14T07:54:05.921Z", { sessionId: SESSION_A, agent: null }),
  ];
  const recentUnbound = [
    campaign("c-defer", "blocked", "2026-12-14T10:25:27.016Z"),
    campaign("c-reconcile", "awaiting-human", "2026-12-15T03:58:48.198Z"),
  ];
  const historyBound = [
    campaign("c-h1", "completed", "2026-12-13T15:15:17.000Z", { sessionId: SESSION_B, agent: null }),
    campaign("c-h2", "completed", "2026-12-13T15:15:24.000Z", { sessionId: SESSION_B, agent: null }),
    campaign("c-h3", "completed", "2026-12-13T15:20:12.000Z", { sessionId: SESSION_B, agent: null }),
  ];
  const historyUnbound = [
    // 21 个超过 24h 的 blocked（blocked 非终态，但不在 24h 内 → history）
    ...Array.from({ length: 21 }, (_, i) => campaign(`c-oldblock-${i}`, "blocked", "2026-12-13T12:20:35.502Z")),
    ...Array.from({ length: 11 }, (_, i) => campaign(`c-done-${i}`, "completed", "2026-12-13T13:10:10.597Z")),
    ...Array.from({ length: 6 }, (_, i) => campaign(`c-cancel-${i}`, "cancelled", "2026-12-13T14:31:59.264Z")),
  ];
  return [...recentBound, ...recentUnbound, ...historyBound, ...historyUnbound];
}

function ledgerEntries(count = 130) {
  return Array.from({ length: count }, (_, i) => ({
    seq: i + 1,
    at: `2026-12-15T00:00:${String(i % 60).padStart(2, "0")}.000Z`,
    kind: i % 3 === 0 ? "node.completed" : (i % 3 === 1 ? "campaign.report" : "node.started"),
    campaignId: "c-reconcile",
    hash: `hash-${String(i + 1).padStart(4, "0")}`,
    prevHash: i === 0 ? null : `hash-${String(i).padStart(4, "0")}`,
    payload: {
      note: `note-${i + 1}`,
      objects: [{ kind: "blob", hash: `obj-${i + 1}`, bytes: 12 }],
      nested: { deep: { value: i + 1 } },
    },
  }));
}

function makeEngine(campaigns = fixture47(), options = {}) {
  return {
    catalog: [],
    manuals: { list: () => [] },
    campaigns,
    runner: { stats: null },
    get(id) {
      return this.campaigns.find((item) => item.id === id) || null;
    },
    list() {
      return this.campaigns;
    },
    ledger() {
      if (options.ledgerThrows) throw new Error("ledger boom");
      return options.ledger === undefined ? ledgerEntries(options.ledgerCount || 130) : options.ledger;
    },
    verifyLedger() {
      if (options.verifyThrows) throw new Error("verify boom");
      if (options.verifyLedger === false) return undefined;
      return options.verified === undefined ? { ok: true, length: 130 } : options.verified;
    },
    subscribe() {
      return () => {};
    },
  };
}

function makeServer({ engine = makeEngine(), config = {} } = {}) {
  return new PanelServer({
    ctx: { get: () => null },
    engine,
    config: { routePath: "/plugins/agent-cluster", now: NOW, ...config },
    logger: () => {},
  });
}

function request({ token, url = "/plugins/agent-cluster/api/state" } = {}) {
  return {
    method: "GET",
    url,
    headers: { host: "127.0.0.1:58103", ...(token ? { [TOKEN_HEADER]: token } : {}) },
    socket: { remoteAddress: "127.0.0.1" },
    on: () => {},
  };
}

function response() {
  const res = {
    statusCode: null,
    headers: null,
    body: "",
    writeHead(code, headers) { res.statusCode = code; res.headers = headers; },
    end(body) { res.body += body || ""; },
  };
  return res;
}

const params = (query = "") => new URLSearchParams(query);

// ---------------------------------------------------------------------------
// scope 口径
// ---------------------------------------------------------------------------

test("scope 口径：blocked 属非终态（24h 内 recent、超 24h history），活状态永在 recent", () => {
  const now = NOW_MS;
  const at = (hours) => new Date(now - hours * 3600_000).toISOString();

  assert.equal(campaignScopeOf(campaign("a", "blocked", at(1)), { now }), "recent");
  assert.equal(campaignScopeOf(campaign("a", "blocked", at(23.9)), { now }), "recent");
  assert.equal(campaignScopeOf(campaign("a", "blocked", at(24)), { now, windowMs: 24 * 3600_000 }), "recent", "恰好 24h 仍算近期");
  assert.equal(campaignScopeOf(campaign("a", "blocked", at(24.01)), { now }), "history");
  assert.equal(campaignScopeOf(campaign("a", "blocked", at(24 * 30)), { now }), "history");

  for (const status of ["running", "listening", "awaiting-human", "planned", "planning"]) {
    assert.equal(campaignScopeOf(campaign("a", status, at(24 * 30)), { now }), "recent", `${status} 不看 24h`);
  }
  for (const status of ["paused", "deferred"]) {
    assert.equal(campaignScopeOf(campaign("a", status, at(24 * 30)), { now }), "history", `${status} 超过 24h 归历史`);
    assert.equal(campaignScopeOf(campaign("a", status, at(1)), { now }), "recent");
  }
  assert.equal(campaignScopeOf(campaign("a", "completed", at(0)), { now }), "history", "终态即使刚更新也是历史");
  assert.equal(campaignScopeOf(campaign("a", "cancelled", at(0)), { now }), "history");
  assert.equal(campaignScopeOf({ id: "a", status: "blocked" }, { now }), "history", "无时间字段 fail-closed 到历史");
  assert.equal(campaignScopeOf({ id: "a", status: "blocked", updatedAt: "not-a-date" }, { now }), "history");
  assert.equal(campaignScopeOf({ id: "a", status: "blocked", updatedAt: "2026-12-15T00:00:00.000Z", createdAt: "2026-12-14T00:00:00.000Z" }, { now }), "recent", "updatedAt 非法时回退 createdAt");
});

test("supervisorKeyOf 与 panel 同口径：sessionId 优先、agent 次之、否则 __unbound__", () => {
  assert.equal(supervisorKeyOf({ supervisor: { sessionId: SESSION_A } }), `s:${SESSION_A}`);
  assert.equal(supervisorKeyOf({ supervisor: { sessionId: "  " + SESSION_A + "  " } }), `s:${SESSION_A}`);
  assert.equal(supervisorKeyOf({ supervisor: { agent: "监工 B" } }), "a:监工 B");
  assert.equal(supervisorKeyOf({ supervisor: { name: "监工 C" } }), "a:监工 C");
  assert.equal(supervisorKeyOf({ supervisor: { sessionId: SESSION_A, agent: "监工 A" } }), `s:${SESSION_A}`, "sessionId 优先");
  assert.equal(supervisorKeyOf({ supervisor: null }), UNBOUND_SUPERVISOR_KEY);
  assert.equal(supervisorKeyOf({}), UNBOUND_SUPERVISOR_KEY);
});

// ---------------------------------------------------------------------------
// 47 语料的 recent/history/supervisors
// ---------------------------------------------------------------------------

test("47 语料：默认 scope=recent 返回 6 条，history=41，counts 保持全量", async () => {
  const server = makeServer();
  const state = await server.state(params());
  assert.equal(state.scope, "recent", "缺省 scope=recent");
  assert.equal(state.supervisor, null);
  assert.equal(state.count, 6);
  assert.equal(state.total, 47);
  assert.deepEqual(state.scopeCounts, { recent: 6, history: 41 });
  assert.deepEqual(
    state.campaigns.map((item) => item.id).sort(),
    ["c-b1", "c-b2", "c-b3", "c-b4", "c-defer", "c-reconcile"],
    "1 个 awaiting-human + 5 个 24h 内 blocked",
  );
  // 兼容字段：counts/usage/queue/attention/seat 仍是全量口径。
  assert.equal(state.counts.blocked, 26);
  assert.equal(state.counts.completed, 14);
  assert.equal(state.counts.cancelled, 6);
  assert.equal(state.counts["awaiting-human"], 1);
  assert.deepEqual(state.usage, { input: 47, output: 47 });
  assert.equal(state.attention.awaitingHuman, 1);
  assert.equal(state.attention.blocked, 26);
  assert.equal(state.seat.campaigns, 47, "seat 徽标看全量");
  assert.equal(state.queue.length, 1, "只有 awaiting-human 进决策队列");

  const history = await server.state(params("scope=history"));
  assert.equal(history.scope, "history");
  assert.equal(history.count, 41);
  assert.equal(history.campaigns.length, 41);
  assert.ok(history.campaigns.every((item) => item.status === "completed" || item.status === "cancelled"
    || Date.parse(item.updatedAt) <= NOW_MS - 24 * 3600_000));
});

test("47 语料：supervisor 过滤（6/41）与 scope 取交集", async () => {
  const server = makeServer();
  const boundRecent = await server.state(params(`supervisor=${SESSION_A}`));
  assert.equal(boundRecent.supervisor, `s:${SESSION_A}`);
  assert.equal(boundRecent.count, 4);
  assert.ok(boundRecent.campaigns.every((item) => item.supervisor?.sessionId === SESSION_A));

  const boundHistory = await server.state(params(`supervisor=${SESSION_A}&scope=history`));
  assert.equal(boundHistory.count, 0, "该会话只有近期任务");

  const otherHistory = await server.state(params(`scope=history&supervisor=${SESSION_B}`));
  assert.equal(otherHistory.count, 3);

  const unboundRecent = await server.state(params("supervisor=unbound"));
  assert.equal(unboundRecent.supervisor, UNBOUND_SUPERVISOR_KEY);
  assert.equal(unboundRecent.count, 2);
  const unboundHistory = await server.state(params("supervisor=unbound&scope=history"));
  assert.equal(unboundHistory.count, 38);

  const all = await server.state(params("supervisor=all"));
  assert.equal(all.supervisor, null, "all 等价不过滤");
  assert.equal(all.count, 6);
});

test("47 语料：supervisors 列表 2 个会话 + 未绑定组（7/40），短 session 取末 8 位", async () => {
  const server = makeServer();
  const state = await server.state(params());
  assert.equal(state.supervisors.length, 3);
  const unbound = state.supervisors.find((group) => group.unbound);
  assert.ok(unbound, "必须有未绑定分组");
  assert.equal(state.supervisors[state.supervisors.length - 1].key, UNBOUND_SUPERVISOR_KEY, "未绑定排最后");
  assert.equal(unbound.total, 40);
  assert.equal(unbound.recent, 2);
  assert.equal(unbound.history, 38);
  assert.equal(unbound.supervisor, null);
  assert.equal(unbound.shortSession, null);

  const a = state.supervisors.find((group) => group.key === `s:${SESSION_A}`);
  assert.equal(a.total, 4);
  assert.equal(a.recent, 4);
  assert.equal(a.history, 0);
  assert.equal(a.shortSession, SHORT_A);
  assert.equal(a.sessionId, SESSION_A);
  assert.equal(a.agent, null);

  const b = state.supervisors.find((group) => group.key === `s:${SESSION_B}`);
  assert.equal(b.total, 3);
  assert.equal(b.recent, 0);
  assert.equal(b.history, 3);
  assert.equal(b.shortSession, SHORT_B);

  const bound = state.supervisors.filter((group) => !group.unbound);
  assert.equal(bound.reduce((sum, group) => sum + group.total, 0), 7, "7 个有 supervisor");
  assert.equal(unbound.total, 40, "40 个未绑定");
  assert.equal(bound.reduce((sum, group) => sum + group.recent + group.history, 0), 7);
});

test("supervisorsView：只有 agent 的监工也单独成组，且按数量降序", () => {
  const campaigns = [
    campaign("x1", "running", new Date(NOW_MS).toISOString(), { agent: "监工 B" }),
    campaign("x2", "running", new Date(NOW_MS).toISOString(), { agent: "监工 B" }),
    campaign("x3", "blocked", new Date(NOW_MS).toISOString(), { sessionId: SESSION_A }),
    campaign("x4", "blocked", "2026-12-13T12:20:35.502Z", null),
  ];
  const groups = supervisorsView(campaigns, { now: NOW_MS });
  assert.deepEqual(groups.map((group) => group.key), ["a:监工 B", `s:${SESSION_A}`, UNBOUND_SUPERVISOR_KEY]);
  assert.equal(groups[0].total, 2);
  assert.equal(groups[0].shortSession, "监工 B", "没有 sessionId 时短标识回落 agent");
  assert.equal(groups[1].shortSession, SHORT_A);
  assert.deepEqual(scopeCountsOf(campaigns, { now: NOW_MS }), { recent: 3, history: 1 });
});

// ---------------------------------------------------------------------------
// ledger
// ---------------------------------------------------------------------------

test("ledger：默认最近 100 条、limit=16 得 16 条样本，payload 原样可读，verified=true", async () => {
  const server = makeServer();
  const state = await server.state(params());
  assert.equal(LEDGER_TAIL_LIMIT, 100);
  assert.equal(state.ledgerLimit, 100);
  assert.equal(state.ledgerTotal, 130);
  assert.equal(state.ledger.length, 100);
  assert.equal(state.ledger[0].seq, 31, "取的是尾部 100 条");
  assert.equal(state.ledger[99].seq, 130);
  assert.equal(state.verified, true);

  const sample = await server.state(params("limit=16"));
  assert.equal(sample.ledger.length, 16);
  assert.deepEqual(sample.ledger.map((row) => row.seq), Array.from({ length: 16 }, (_, i) => 115 + i));
  const row = sample.ledger[sample.ledger.length - 1];
  assert.deepEqual(Object.keys(row).sort(), ["at", "campaignId", "hash", "kind", "payload", "seq"]);
  assert.equal(row.kind, "node.completed");
  assert.equal(row.hash, "hash-0130");
  assert.equal(row.campaignId, "c-reconcile");
  assert.deepEqual(row.payload, {
    note: "note-130",
    objects: [{ kind: "blob", hash: "obj-130", bytes: 12 }],
    nested: { deep: { value: 130 } },
  }, "payload 必须完整可读，不能只剩 kind");

  const clampedLow = await server.state(params("limit=0"));
  assert.equal(clampedLow.ledger.length, 100, "limit<1 回落默认");
  const clampedHigh = await server.state(params("limit=999"));
  assert.equal(clampedHigh.ledger.length, 100, "limit 上限 100");
  const junk = await server.state(params("limit=abc"));
  assert.equal(junk.ledger.length, 100);
});

test("ledger：verified 跟随 store.verify().ok；verify 抛错/缺失一律 false", async () => {
  const failed = makeServer({ engine: makeEngine(fixture47(), { verified: { ok: false, chain: { ok: false } } }) });
  assert.equal((await failed.state(params())).verified, false);

  const throwing = makeServer({ engine: makeEngine(fixture47(), { verifyThrows: true }) });
  assert.equal((await throwing.state(params())).verified, false);

  const missing = makeServer({ engine: makeEngine(fixture47(), { verifyLedger: false }) });
  assert.equal((await missing.state(params())).verified, false);

  const noLedger = makeServer({ engine: makeEngine(fixture47(), { ledger: null }) });
  const state = await noLedger.state(params());
  assert.deepEqual(state.ledger, []);
  assert.equal(state.ledgerTotal, 0);
});

// ---------------------------------------------------------------------------
// HTTP 路由
// ---------------------------------------------------------------------------

test("GET /api/state：默认 recent，scope=history 生效，非法 scope 400 invalid_scope", async () => {
  const server = makeServer();
  const token = server.token;

  const recent = response();
  await server.handle(request({ token }), recent);
  assert.equal(recent.statusCode, 200);
  const recentBody = JSON.parse(recent.body);
  assert.equal(recentBody.ok, true);
  assert.equal(recentBody.scope, "recent");
  assert.equal(recentBody.count, 6);
  assert.equal(recentBody.campaigns.length, 6);
  assert.equal(recentBody.supervisors.length, 3);
  assert.equal(recentBody.ledger.length, 100);

  const history = response();
  await server.handle(request({ token, url: "/plugins/agent-cluster/api/state?scope=history&supervisor=unbound&limit=16" }), history);
  assert.equal(history.statusCode, 200);
  const historyBody = JSON.parse(history.body);
  assert.equal(historyBody.scope, "history");
  assert.equal(historyBody.supervisor, UNBOUND_SUPERVISOR_KEY);
  assert.equal(historyBody.count, 38);
  assert.equal(historyBody.ledger.length, 16);

  const all = response();
  await server.handle(request({ token, url: "/plugins/agent-cluster/api/state?scope=all" }), all);
  assert.equal(all.statusCode, 200);
  const allBody = JSON.parse(all.body);
  assert.equal(allBody.scope, "all");
  assert.equal(allBody.count, 47, "监工组织视图需要全量");
  assert.equal(allBody.campaigns.length, 47);

  const invalid = response();
  await server.handle(request({ token, url: "/plugins/agent-cluster/api/state?scope=bogus" }), invalid);
  assert.equal(invalid.statusCode, 400);
  const invalidBody = JSON.parse(invalid.body);
  assert.equal(invalidBody.ok, false);
  assert.equal(invalidBody.code, "invalid_scope", "未知 scope fail-closed，不静默当 recent");

  const rootRoute = response();
  await server.handle(request({ token, url: "/plugins/agent-cluster/" }), rootRoute);
  assert.equal(rootRoute.statusCode, 200);
  assert.equal(JSON.parse(rootRoute.body).count, 6, "面板根路由同一读路径");
});

test("state：campaigns 只受 scope/supervisor 过滤，count 与数组长度一致", async () => {
  const server = makeServer();
  for (const query of ["", "?scope=history", "?supervisor=unbound", `?scope=history&supervisor=${SESSION_B}`]) {
    const state = await server.state(new URLSearchParams(query));
    assert.equal(state.count, state.campaigns.length, `count 与 campaigns 自洽（${query || "缺省"}）`);
    assert.equal(state.total, 47);
    assert.equal(state.scopeCounts.recent + state.scopeCounts.history, 47, "recent+history 必须等于全量");
  }
});


test("panel token 落 stateDir/panel-token（0600）且跨实例稳定", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "ac-token-"));
  try {
    const a = new PanelServer({ ctx: { get: () => null }, engine: makeEngine(), config: { stateDir: dir }, logger: () => {} });
    const b = new PanelServer({ ctx: { get: () => null }, engine: makeEngine(), config: { stateDir: dir }, logger: () => {} });
    assert.equal(a.token, b.token, "同一 stateDir 重启必须复用同一 token");
    assert.ok(a.token.length >= 32);
    assert.equal(readFileSync(path.join(dir, "panel-token"), "utf8").trim(), a.token);
    assert.equal(statSync(path.join(dir, "panel-token")).mode & 0o777, 0o600);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
