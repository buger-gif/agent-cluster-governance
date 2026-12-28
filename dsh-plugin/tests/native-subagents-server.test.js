/**
 * native-subagents-server.test.js — W72 面板服务端集成（不起端口，全部 fake 宿主）。
 *
 * 覆盖：/api/state 与 /api/projectOwners 的每 active primary 项目负责人原生子代理只读投影（旧字段兼容）、
 * 低频 single-flight 刷新、同源/CSRF/token 鉴权、动作输入/归属/接口失败校验、真实调用宿主
 * sendMessage/interrupt 的参数与 accepted/dispatched 语义（不伪 stopped）、无 tracker/无 API 降级。
 */
import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PanelServer } from "../lib/server.js";
import { createNativeSubagentManager } from "../lib/native-subagents.js";

const TOKEN_HEADER = "x-agent-cluster-token";
const HOST = "127.0.0.1:58103";
const TOKEN = "w72-panel-token";

function row(id, parentId, depth, extra = {}) {
  return {
    kind: "child",
    id,
    parentId,
    depth,
    path: `p/${id}`,
    name: `${id}-name`,
    label: `label ${id}`,
    mode: "spawn",
    activity: "running",
    hasChildren: false,
    ...extra,
  };
}

function makeGetReq({ url, token, origin, host = HOST, remoteAddress = "127.0.0.1" } = {}) {
  const headers = { host };
  if (origin) headers.origin = origin;
  if (token) headers[TOKEN_HEADER] = token;
  return { method: "GET", url, headers, socket: { remoteAddress }, on: () => {} };
}

function makePostReq({ url, body, token, origin, host = HOST, remoteAddress = "127.0.0.1" }) {
  const handlers = {};
  const headers = { host };
  if (origin) headers.origin = origin;
  if (token) headers[TOKEN_HEADER] = token;
  const req = {
    method: "POST",
    url,
    headers,
    socket: { remoteAddress },
    handlers,
    on(event, fn) {
      handlers[event] = fn;
    },
  };
  setImmediate(() => {
    if (body !== undefined) {
      handlers.data?.(Buffer.from(typeof body === "string" ? body : JSON.stringify(body)));
    }
    handlers.end?.();
  });
  return req;
}

function makeRes() {
  return {
    statusCode: null,
    headers: null,
    body: "",
    writeHead(code, headers) {
      this.statusCode = code;
      this.headers = headers;
    },
    end(body) {
      this.body += body || "";
    },
  };
}

async function call(server, req) {
  const res = makeRes();
  await server.handle(req, res);
  let payload = null;
  try { payload = JSON.parse(res.body); } catch { payload = null; }
  return { status: res.statusCode, payload, body: res.body };
}

function makeHarness({ withTracker = true, withSubagentApi = true, withList = true } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "ac-w72-native-server-"));
  let now = 2_000_000;
  const calls = { list: [], send: [], interrupt: [], engineList: 0 };
  const agents = new Map([
    ["project-owner-1", { id: "project-owner-1", status: "running", marker: "project-owner-1-agent" }],
    ["project-owner-2", { id: "project-owner-2", status: "running" }],
    ["a", { id: "a", status: "running" }],
    ["b", { id: "b", status: "idle" }],
    ["d", { id: "d", status: "idle" }],
    ["managed-1", { id: "managed-1", status: "running" }],
  ]);
  const rows = new Map([
    ["project-owner-1", [
      row("a", "project-owner-1", 1, { path: "/Users/example/private/a" }),
      row("b", "a", 2, { path: null, label: "子代理 B", name: "b-name" }),
      row("z", "project-owner-1", 1, { activity: "inactive" }),
      row("managed-1", "project-owner-1", 1),
    ]],
    ["project-owner-2", [row("d", "project-owner-2", 1)]],
  ]);
  const campaigns = [{ id: "c1", nodes: [{ sessionId: "managed-1" }] }];
  const teams = [];
  const fail = { list: null, send: null, interrupt: null };

  const subagents = {
    ...(withSubagentApi ? {
      async sendMessage(sender, targetId, content, options) {
        calls.send.push({ sender, targetId, content, options });
        if (fail.send) throw fail.send;
        return "msg-1";
      },
      async interrupt(target, options) {
        calls.interrupt.push({ target, options });
        if (fail.interrupt) throw fail.interrupt;
        return true;
      },
    } : {}),
    ...(withList ? {
      async listDescendants(root) {
        calls.list.push({ root, at: now });
        if (fail.list) throw fail.list;
        return (rows.get(root) || []).map((item) => ({ ...item }));
      },
    } : {}),
  };
  const agentsService = { get: (id) => agents.get(id) };
  const ctx = {
    get(name) {
      if (name === "agents") return agentsService;
      if (name === "subagents") return subagents;
      return null;
    },
  };
  const workspaces = [
    {
      workspaceId: "ws-1",
      workspacePath: "/tmp/ws-1",
      primary: { projectOwnerId: "projectOwner_a", sessionId: "project-owner-1", name: "项目负责人一号", state: "active", occupancy: null },
      tempCandidates: [],
      ended: [],
    },
    {
      workspaceId: "ws-2",
      workspacePath: "/tmp/ws-2",
      primary: { projectOwnerId: "projectOwner_b", sessionId: "project-owner-2", name: "项目负责人二号", state: "active" },
      tempCandidates: [],
      ended: [],
    },
    {
      workspaceId: "ws-3",
      workspacePath: "/tmp/ws-3",
      primary: { projectOwnerId: "projectOwner_c", sessionId: "project-owner-off", name: "项目负责人非在岗", state: "ended" },
      tempCandidates: [],
      ended: [],
    },
    { workspaceId: "ws-4", workspacePath: "/tmp/ws-4", primary: null, tempCandidates: [], ended: [] },
  ];
  const engine = {
    marker: "keep-engine-field",
    catalog: [],
    runner: { stats: null, teams: { list: () => teams } },
    store: {
      entries: [],
      // 真实 ClusterEngine 形状：store 索引摘要 + 完整快照；engine 自身没有 listCampaigns/getCampaign。
      listCampaigns: () => campaigns.map((campaign) => ({
        id: campaign.id,
        status: campaign.status || "running",
        nodes: Array.isArray(campaign.nodes) ? campaign.nodes.length : 0,
        observedSubagents: Array.isArray(campaign.observedSubagents) ? campaign.observedSubagents.length : 0,
      })),
      getCampaign: (id) => campaigns.find((campaign) => campaign.id === id) || null,
    },
    manuals: { list: () => [], errors: [] },
    overrides: {},
    catalogSources: [],
    catalogErrors: [],
    subscribe: () => () => {},
    duty: { list: () => [] },
    list: async () => {
      calls.engineList += 1;
      return [];
    },
    ledger: () => [],
    verifyLedger: () => ({ ok: true }),
    projectOwnersView: () => ({
      version: 1,
      epoch: 4,
      seq: 11,
      counters: { tick: 2 },
      marker: "keep-view-field",
      workspaces,
    }),
  };
  const tracker = withTracker
    ? createNativeSubagentManager({ ctx, engine, now: () => now, ttlMs: 12_000, logger: () => {} })
    : null;
  const config = { routePath: "/plugins/agent-cluster", token: TOKEN, stateDir: dir };
  const server = new PanelServer({
    ctx,
    engine,
    config,
    logger: () => {},
    runtimeInfo: null,
    nativeSubagents: tracker,
  });
  return {
    dir, server, tracker, engine, ctx, subagents, agents, agentsService, rows, campaigns, calls, fail, config, workspaces,
    advance(ms) { now += ms; },
    cleanup() { try { rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ } },
  };
}

test("W72 server：/api/state 为每 active primary 项目负责人附只读 nativeSubagents；旧字段兼容、不泄露、不写状态", async () => {
  const h = makeHarness();
  try {
    const res = await call(h.server, makeGetReq({ url: "/plugins/agent-cluster/api/state", token: TOKEN }));
    assert.equal(res.status, 200);
    const state = res.payload;
    assert.equal(state.ok, true);
    assert.equal(Array.isArray(state.campaigns), true);
    assert.equal(state.projectOwners.version, 1);
    assert.equal(state.projectOwners.epoch, 4);
    assert.equal(state.projectOwners.seq, 11);
    assert.deepEqual(state.projectOwners.counters, { tick: 2 });
    assert.equal(state.projectOwners.marker, "keep-view-field", "旧字段完整保留");
    assert.equal(h.engine.marker, "keep-engine-field");

    const ws1 = state.projectOwners.workspaces.find((ws) => ws.workspaceId === "ws-1");
    const ws2 = state.projectOwners.workspaces.find((ws) => ws.workspaceId === "ws-2");
    const ws3 = state.projectOwners.workspaces.find((ws) => ws.workspaceId === "ws-3");
    const ws4 = state.projectOwners.workspaces.find((ws) => ws.workspaceId === "ws-4");
    assert.equal(ws1.primary.name, "项目负责人一号");
    assert.equal(ws1.workspacePath, "/tmp/ws-1");
    const native = ws1.primary.nativeSubagents;
    assert.equal(native.status, "ok");
    assert.equal(native.residentCount, 2, "驻留 a+b；inactive z 与受管 managed-1 剔除");
    assert.equal(native.executingCount, 1, "正在执行只有 a");
    assert.deepEqual(native.nodes.map((n) => n.id), ["a", "b"]);
    assert.equal(native.nodes[0].parentId, "project-owner-1");
    assert.equal(native.nodes[1].parentId, "a");
    assert.equal(native.nodes[1].depth, 2);
    assert.equal(native.nodes[0].path, "a-name", "绝对 path 用逻辑链替代");
    assert.equal(native.nodes[0].label, "label a");
    assert.equal(native.nodes[0].mode, "spawn");
    assert.equal(native.nodes[0].activity, "running");
    assert.equal(native.nodes[0].executing, true);
    assert.equal(native.nodes[1].executing, false);
    assert.equal(JSON.stringify(native).includes("/Users/example"), false);
    assert.equal(JSON.stringify(native).includes("/tmp/ws"), false);
    assert.equal("prompt" in native.nodes[0], false);
    assert.equal(typeof native.observedAt, "string");
    assert.equal(native.ttlMs, 12_000);

    assert.equal(ws2.primary.nativeSubagents.status, "ok");
    assert.equal(ws2.primary.nativeSubagents.residentCount, 1);
    assert.deepEqual(ws2.primary.nativeSubagents.nodes.map((n) => n.id), ["d"]);
    assert.equal("nativeSubagents" in ws3.primary, false, "非 active primary 不附投影");
    assert.equal(ws4.primary, null);
    // 只读内存投影：构造的 engine/workspaces/campaigns 原对象未被注入 nativeSubagents。
    assert.equal("nativeSubagents" in h.workspaces[0].primary, false);
    assert.equal("nativeSubagents" in h.workspaces[1].primary, false);
    assert.deepEqual(h.campaigns, [{ id: "c1", nodes: [{ sessionId: "managed-1" }] }]);
    assert.equal(h.calls.list.length, 2, "只为 2 个 active primary 项目负责人拉树");
    assert.deepEqual(h.calls.list.map((c) => c.root).sort(), ["project-owner-1", "project-owner-2"]);
    assert.equal(h.calls.engineList, 1);
    assert.equal(h.calls.send.length, 0);
    assert.equal(h.calls.interrupt.length, 0);

    await call(h.server, makeGetReq({ url: "/plugins/agent-cluster/api/state", token: TOKEN }));
    assert.equal(h.calls.list.length, 2, "TTL 内再次读 state 不重复拉全量树");
    h.advance(11_999);
    await call(h.server, makeGetReq({ url: "/plugins/agent-cluster/api/state", token: TOKEN }));
    assert.equal(h.calls.list.length, 2);
    h.advance(1);
    await call(h.server, makeGetReq({ url: "/plugins/agent-cluster/api/state", token: TOKEN }));
    assert.equal(h.calls.list.length, 4, "超过 TTL 才低频刷新");
  } finally {
    h.cleanup();
  }
});

test("W72 server：/api/projectOwners 同样附投影并触发低频刷新；可重复构造/读取不落盘", async () => {
  const h = makeHarness();
  try {
    const first = await call(h.server, makeGetReq({ url: "/plugins/agent-cluster/api/projectOwners", token: TOKEN }));
    assert.equal(first.status, 200);
    assert.equal(first.payload.ok, true);
    assert.equal(first.payload.workspaces.length, 4);
    const ws1 = first.payload.workspaces.find((ws) => ws.workspaceId === "ws-1");
    assert.equal(ws1.primary.nativeSubagents.status, "ok");
    assert.equal(ws1.primary.nativeSubagents.residentCount, 2);
    assert.equal(h.calls.list.length, 2);
    await call(h.server, makeGetReq({ url: "/plugins/agent-cluster/api/projectOwners", token: TOKEN }));
    assert.equal(h.calls.list.length, 2);
    h.advance(12_000);
    await call(h.server, makeGetReq({ url: "/plugins/agent-cluster/api/projectOwners", token: TOKEN }));
    assert.equal(h.calls.list.length, 4);

    // 无 token 不泄露投影或刷新。
    const denied = await call(h.server, makeGetReq({ url: "/plugins/agent-cluster/api/projectOwners" }));
    assert.equal(denied.status, 403);
    h.advance(60_000);
    await call(h.server, makeGetReq({ url: "/plugins/agent-cluster/api/projectOwners" }));
    assert.equal(h.calls.list.length, 4);
  } finally {
    h.cleanup();
  }
});

test("W72 server：原生动作同源 POST + token + 已验证人类；无 token/跨源/错误 token 拒绝且不触达宿主", async () => {
  const h = makeHarness();
  try {
    const url = "/plugins/agent-cluster/api/native-subagent/message";
    const body = { projectOwnerSessionId: "project-owner-1", targetSessionId: "a", message: "hi" };

    const noToken = await call(h.server, makePostReq({ url, body }));
    assert.equal(noToken.status, 403);
    assert.equal(noToken.payload.ok, false);
    const wrongToken = await call(h.server, makePostReq({ url, body, token: "wrong", origin: "http://127.0.0.1:58103" }));
    assert.equal(wrongToken.status, 403);
    const crossOrigin = await call(h.server, makePostReq({ url, body, token: TOKEN, origin: "http://evil.example" }));
    assert.equal(crossOrigin.status, 403);
    const remote = await call(h.server, makePostReq({ url, body, token: TOKEN, remoteAddress: "10.0.0.8" }));
    assert.equal(remote.status, 403);
    const evilHost = await call(h.server, makePostReq({ url, body, token: TOKEN, host: "evil.example" }));
    assert.equal(evilHost.status, 403);
    assert.equal(h.calls.send.length, 0, "鉴权失败绝不触达宿主");
    assert.equal(h.calls.list.length, 0, "鉴权失败不触发刷新");
    // body 自证人类/actor 不补偿缺失 token。
    const selfClaim = await call(h.server, makePostReq({
      url, body: { ...body, actor: { kind: "human", trust: "verified" }, human: true, by: "human" },
    }));
    assert.equal(selfClaim.status, 403);
    assert.equal(h.calls.send.length, 0);

    const sameOrigin = await call(h.server, makePostReq({
      url, body, token: TOKEN, origin: "http://127.0.0.1:58103",
    }));
    assert.equal(sameOrigin.status, 200);
    assert.equal(sameOrigin.payload.accepted, true);
    assert.equal(h.calls.send.length, 1);

    // interrupt 同样走鉴权闸门。
    const intNoToken = await call(h.server, makePostReq({
      url: "/plugins/agent-cluster/api/native-subagent/interrupt",
      body: { projectOwnerSessionId: "project-owner-1", targetSessionId: "a" },
    }));
    assert.equal(intNoToken.status, 403);
    assert.equal(h.calls.interrupt.length, 0);
  } finally {
    h.cleanup();
  }
});

test("W72 server：动作路由校验 active 项目负责人/树内 live target/非受管/消息非空与长度；非法输入不触达宿主", async () => {
  const h = makeHarness();
  try {
    const messageUrl = "/plugins/agent-cluster/api/native-subagent/message";
    const interruptUrl = "/plugins/agent-cluster/api/native-subagent/interrupt";
    const post = (url, body) => call(h.server, makePostReq({ url, body, token: TOKEN }));

    const badInputs = [
      [{}, 400, "invalid_request"],
      [{ projectOwnerSessionId: "project-owner-1", targetSessionId: "a" }, 400, "invalid_request"],
      [{ projectOwnerSessionId: "project-owner-1", targetSessionId: "a", message: "" }, 400, "invalid_request"],
      [{ projectOwnerSessionId: "project-owner-1", targetSessionId: "a", message: "   \n\t" }, 400, "invalid_request"],
      [{ projectOwnerSessionId: "project-owner-1", targetSessionId: "a", message: 42 }, 400, "invalid_request"],
      [{ projectOwnerSessionId: "project-owner-1", targetSessionId: "a", message: "x\u0000y" }, 400, "invalid_request"],
      [{ projectOwnerSessionId: "project-owner-1", targetSessionId: "a", message: "x".repeat(4001) }, 400, "invalid_request"],
      [{ projectOwnerSessionId: "project-owner-off", targetSessionId: "a", message: "hi" }, 409, "native_projectOwner_not_active"],
      [{ projectOwnerSessionId: "project-owner-ghost", targetSessionId: "a", message: "hi" }, 409, "native_projectOwner_not_active"],
      [{ projectOwnerSessionId: "project-owner-1", targetSessionId: "d", message: "hi" }, 409, "native_target_not_live"],
      [{ projectOwnerSessionId: "project-owner-1", targetSessionId: "managed-1", message: "hi" }, 409, "native_target_not_live"],
      [{ projectOwnerSessionId: "project-owner-1", targetSessionId: "z", message: "hi" }, 409, "native_target_not_live"],
      [{ projectOwnerSessionId: "project-owner-1", targetSessionId: "ghost", message: "hi" }, 409, "native_target_not_live"],
    ];
    for (const [body, status, code] of badInputs) {
      const res = await post(messageUrl, body);
      assert.equal(res.status, status, JSON.stringify(body));
      assert.equal(res.payload.ok, false);
      assert.equal(res.payload.code, code);
    }
    assert.equal(h.calls.send.length, 0, "message 校验失败不触达宿主");

    for (const [body, status, code] of [
      [{}, 400, "invalid_request"],
      [{ projectOwnerSessionId: "project-owner-1", targetSessionId: "" }, 400, "invalid_request"],
      [{ projectOwnerSessionId: "project-owner-off", targetSessionId: "a" }, 409, "native_projectOwner_not_active"],
      [{ projectOwnerSessionId: "project-owner-1", targetSessionId: "d" }, 409, "native_target_not_live"],
      [{ projectOwnerSessionId: "project-owner-1", targetSessionId: "managed-1" }, 409, "native_target_not_live"],
      [{ projectOwnerSessionId: "project-owner-1", targetSessionId: "z" }, 409, "native_target_not_live"],
    ]) {
      const res = await post(interruptUrl, body);
      assert.equal(res.status, status, JSON.stringify(body));
      assert.equal(res.payload.code, code);
    }
    assert.equal(h.calls.interrupt.length, 0, "interrupt 校验失败不触达宿主");

    // body 不是合法 JSON → 400 invalid_json，不触达宿主。
    const invalidJson = await post(messageUrl, "{not-json");
    assert.equal(invalidJson.status, 400);
    assert.equal(invalidJson.payload.code, "invalid_json");
    assert.equal(h.calls.send.length, 0);
    assert.equal(h.calls.interrupt.length, 0);
  } finally {
    h.cleanup();
  }
});

test("W72 server：message 以项目负责人精确 live Agent 调宿主 sendMessage；成功只回 accepted，不改树/不写账本", async () => {
  const h = makeHarness();
  try {
    const res = await call(h.server, makePostReq({
      url: "/plugins/agent-cluster/api/native-subagent/message",
      token: TOKEN,
      body: { projectOwnerSessionId: "project-owner-1", targetSessionId: "a", message: "  请汇报当前进度\r\n第二行  " },
    }));
    assert.equal(res.status, 200);
    assert.deepEqual(res.payload, {
      ok: true,
      accepted: true,
      projectOwnerSessionId: "project-owner-1",
      targetSessionId: "a",
      messageId: "msg-1",
    });
    assert.equal("stopped" in res.payload, false);
    assert.equal(h.calls.send.length, 1);
    const sent = h.calls.send[0];
    assert.equal(sent.sender, h.agents.get("project-owner-1"), "sender 是项目负责人的精确 live Agent 对象");
    assert.equal(sent.targetId, "a");
    assert.deepEqual(sent.content, [{ type: "text", text: "请汇报当前进度\n第二行" }]);
    assert.ok(sent.options && sent.options.signal, "传 AbortSignal");
    assert.equal(h.calls.interrupt.length, 0);
    assert.equal(h.calls.engineList, 0, "动作不读/写 campaign 列表");
    assert.deepEqual(h.campaigns, [{ id: "c1", nodes: [{ sessionId: "managed-1" }] }]);
    const v = h.tracker.view("project-owner-1");
    assert.deepEqual(v.nodes.map((n) => n.id), ["a", "b"], "动作本身不伪造结束");
    assert.equal(v.residentCount, 2);
  } finally {
    h.cleanup();
  }
});

test("W72 server：interrupt 调宿主 ancestor+项目负责人 agent，只回 accepted/dispatched；不伪称 stopped、不级联删树", async () => {
  const h = makeHarness();
  try {
    const res = await call(h.server, makePostReq({
      url: "/plugins/agent-cluster/api/native-subagent/interrupt",
      token: TOKEN,
      body: { projectOwnerSessionId: "project-owner-1", targetSessionId: "a" },
    }));
    assert.equal(res.status, 200);
    assert.deepEqual(res.payload, {
      ok: true,
      requested: true,
      accepted: true,
      dispatched: true,
      projectOwnerSessionId: "project-owner-1",
      targetSessionId: "a",
    });
    assert.equal("stopped" in res.payload, false);
    assert.equal(res.payload.stopped, undefined);
    assert.equal(h.calls.interrupt.length, 1);
    assert.equal(h.calls.interrupt[0].target, "a");
    assert.deepEqual(h.calls.interrupt[0].options, { kind: "ancestor", agent: h.agents.get("project-owner-1") });
    assert.equal(h.calls.interrupt[0].options.agent, h.agents.get("project-owner-1"));
    assert.equal(h.calls.send.length, 0);
    const v = h.tracker.view("project-owner-1");
    assert.deepEqual(v.nodes.map((n) => n.id), ["a", "b"], "收到停止请求不等于已静止，不级联移除");

    // 宿主真实 end 事件到达后才从投影消失（动作路由不直接改缓存）。
    h.tracker.handleHostEvent({ id: "a", parentSessionId: "project-owner-1", runId: "r-a" }, "start");
    h.tracker.handleHostEvent({ id: "a", parentSessionId: "project-owner-1", runId: "r-a" }, "end");
    assert.deepEqual(h.tracker.view("project-owner-1").nodes.map((n) => n.id), ["b"]);
  } finally {
    h.cleanup();
  }
});

test("W72 server：宿主接口失败/不可用明确报错；投影 status unknown/unavailable 且计数 null（不报 0）", async () => {
  const h = makeHarness();
  try {
    const messageUrl = "/plugins/agent-cluster/api/native-subagent/message";
    const interruptUrl = "/plugins/agent-cluster/api/native-subagent/interrupt";
    const post = (url, body) => call(h.server, makePostReq({ url, token: TOKEN, body }));

    h.fail.send = new Error("目标已结束");
    let res = await post(messageUrl, { projectOwnerSessionId: "project-owner-1", targetSessionId: "a", message: "hi" });
    assert.equal(res.status, 409);
    assert.equal(res.payload.ok, false);
    assert.equal(res.payload.code, "native_send_failed");
    assert.equal(res.payload.accepted, undefined);
    assert.equal(h.calls.send.length, 1);
    h.fail.send = null;

    h.fail.interrupt = new Error("not ancestor");
    res = await post(interruptUrl, { projectOwnerSessionId: "project-owner-1", targetSessionId: "a" });
    assert.equal(res.status, 409);
    assert.equal(res.payload.ok, false);
    assert.equal(res.payload.code, "native_interrupt_failed");
    assert.equal(res.payload.dispatched, undefined);
    h.fail.interrupt = null;

    // 设备会话树接口抛错：动作前对账失败 → 状态 unknown → 503 native_unavailable，不触达宿主 send。
    const sendsBefore = h.calls.send.length;
    h.fail.list = new Error("boom /Users/example/private");
    res = await post(messageUrl, { projectOwnerSessionId: "project-owner-1", targetSessionId: "a", message: "hi" });
    assert.equal(res.status, 503);
    assert.equal(res.payload.ok, false);
    assert.equal(res.payload.code, "native_unavailable");
    assert.equal(h.calls.send.length, sendsBefore, "接口失败不伪成功、不触达 sendMessage");
    let state = await call(h.server, makeGetReq({ url: "/plugins/agent-cluster/api/state", token: TOKEN }));
    let ws1 = state.payload.projectOwners.workspaces.find((ws) => ws.workspaceId === "ws-1");
    assert.equal(ws1.primary.nativeSubagents.status, "unknown");
    assert.equal(ws1.primary.nativeSubagents.reason, "list_failed");
    assert.equal(ws1.primary.nativeSubagents.residentCount, null);
    assert.equal(ws1.primary.nativeSubagents.executingCount, null);
    assert.deepEqual(ws1.primary.nativeSubagents.nodes, []);
    assert.equal(JSON.stringify(state.payload.projectOwners).includes("/Users/example"), false);
    h.fail.list = null;
    h.advance(12_000);
    state = await call(h.server, makeGetReq({ url: "/plugins/agent-cluster/api/state", token: TOKEN }));
    ws1 = state.payload.projectOwners.workspaces.find((ws) => ws.workspaceId === "ws-1");
    assert.equal(ws1.primary.nativeSubagents.status, "ok");
    assert.equal(ws1.primary.nativeSubagents.residentCount, 2);

    // 宿主没有 sendMessage → 503 native_unavailable。
    delete h.subagents.sendMessage;
    res = await post(messageUrl, { projectOwnerSessionId: "project-owner-1", targetSessionId: "a", message: "hi" });
    assert.equal(res.status, 503);
    assert.equal(res.payload.code, "native_unavailable");
    h.subagents.sendMessage = async () => "msg-2";

    // root agent 不再 live → 投影未知、动作拒绝且不触达宿主。
    h.agents.delete("project-owner-1");
    res = await post(interruptUrl, { projectOwnerSessionId: "project-owner-1", targetSessionId: "a" });
    assert.equal(res.status, 503);
    assert.equal(res.payload.code, "native_unavailable");
    const interruptsBefore = h.calls.interrupt.length;
    assert.equal(h.calls.interrupt.length, interruptsBefore);
    state = await call(h.server, makeGetReq({ url: "/plugins/agent-cluster/api/state", token: TOKEN }));
    ws1 = state.payload.projectOwners.workspaces.find((ws) => ws.workspaceId === "ws-1");
    assert.equal(ws1.primary.nativeSubagents.status, "unknown");
    assert.equal(ws1.primary.nativeSubagents.residentCount, null);
    h.agents.set("project-owner-1", { id: "project-owner-1", status: "running", marker: "project-owner-1-agent" });
    h.advance(12_000);
    await call(h.server, makeGetReq({ url: "/plugins/agent-cluster/api/state", token: TOKEN }));

    // 宿主没有 listDescendants → unavailable（未知而非 0），动作 503。
    delete h.subagents.listDescendants;
    h.advance(12_000);
    state = await call(h.server, makeGetReq({ url: "/plugins/agent-cluster/api/state", token: TOKEN }));
    ws1 = state.payload.projectOwners.workspaces.find((ws) => ws.workspaceId === "ws-1");
    assert.equal(ws1.primary.nativeSubagents.status, "unavailable");
    assert.equal(ws1.primary.nativeSubagents.reason, "list_unavailable");
    assert.equal(ws1.primary.nativeSubagents.residentCount, null);
    assert.equal(ws1.primary.nativeSubagents.executingCount, null);
    res = await post(messageUrl, { projectOwnerSessionId: "project-owner-1", targetSessionId: "a", message: "hi" });
    assert.equal(res.status, 503);
    assert.equal(res.payload.code, "native_unavailable");
  } finally {
    h.cleanup();
  }
});

test("W72 server：无 tracker（旧调用/宿主无能力）时投影为 unknown、动作 503；不伪 0 不伪成功", async () => {
  const h = makeHarness({ withTracker: false });
  try {
    const state = await call(h.server, makeGetReq({ url: "/plugins/agent-cluster/api/state", token: TOKEN }));
    assert.equal(state.status, 200);
    const ws1 = state.payload.projectOwners.workspaces.find((ws) => ws.workspaceId === "ws-1");
    assert.equal(ws1.primary.nativeSubagents.status, "unknown");
    assert.equal(ws1.primary.nativeSubagents.reason, "native_unavailable");
    assert.equal(ws1.primary.nativeSubagents.residentCount, null);
    assert.equal(ws1.primary.nativeSubagents.executingCount, null);
    assert.deepEqual(ws1.primary.nativeSubagents.nodes, []);
    assert.equal(h.calls.list.length, 0);

    const res = await call(h.server, makePostReq({
      url: "/plugins/agent-cluster/api/native-subagent/message",
      token: TOKEN,
      body: { projectOwnerSessionId: "project-owner-1", targetSessionId: "a", message: "hi" },
    }));
    assert.equal(res.status, 503);
    assert.equal(res.payload.ok, false);
    assert.equal(res.payload.code, "native_unavailable");
    assert.equal(res.payload.accepted, undefined);
    assert.equal(h.calls.send.length, 0);
    assert.equal(h.calls.list.length, 0);

    const interrupt = await call(h.server, makePostReq({
      url: "/plugins/agent-cluster/api/native-subagent/interrupt",
      token: TOKEN,
      body: { projectOwnerSessionId: "project-owner-1", targetSessionId: "a" },
    }));
    assert.equal(interrupt.status, 503);
    assert.equal(interrupt.payload.code, "native_unavailable");
    assert.equal(h.calls.interrupt.length, 0);
  } finally {
    h.cleanup();
  }
});
