/**
 * ui-pruner.test.js — W59 面板减负：事业群软隐藏（ui-hidden.json）与已结束项目负责人名册删除
 * 的引擎 + PanelServer 行为测试。全部走真实 LedgerStore/ClusterEngine（假执行器不启动即可）。
 */
import assert from "node:assert/strict";
import test from "node:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { PanelServer } from "../lib/server.js";
import { makeEngine, withTempDir } from "./fake-runner.mjs";

const TOKEN_HEADER = "x-agent-cluster-token";
const BASE = "/plugins/agent-cluster";

function makePost({ url, body, token }) {
  const handlers = {};
  const headers = { host: "127.0.0.1:58103" };
  if (token) headers[TOKEN_HEADER] = token;
  const req = {
    method: "POST",
    url: BASE + url,
    headers,
    socket: { remoteAddress: "127.0.0.1" },
    on(event, fn) { handlers[event] = fn; },
  };
  setImmediate(() => {
    if (body !== undefined) handlers.data?.(Buffer.from(typeof body === "string" ? body : JSON.stringify(body)));
    handlers.end?.();
  });
  return req;
}

function makeGet({ url, token }) {
  const headers = { host: "127.0.0.1:58103" };
  if (token) headers[TOKEN_HEADER] = token;
  return { method: "GET", url: BASE + url, headers, socket: { remoteAddress: "127.0.0.1" }, on() {} };
}

function makeRes() {
  const res = {
    statusCode: null, headers: null, body: "",
    writeHead(code, headers) { res.statusCode = code; res.headers = headers; },
    end(body) { res.body += body || ""; },
  };
  return res;
}

function makePanel(engine, stateDir) {
  return new PanelServer({ ctx: { get: () => null }, engine, config: { routePath: BASE, stateDir }, logger: () => {} });
}

async function post(server, url, body, { token = server.token } = {}) {
  const res = makeRes();
  await server.handle(makePost({ url, body, token }), res);
  let json = null;
  try { json = JSON.parse(res.body); } catch { /* 非 JSON 响应保持 null */ }
  return { status: res.statusCode, json, raw: res.body };
}

function readJson(path) {
  return JSON.parse(readFileSync(path, "utf8"));
}

/** 造一个「已结束但仍留在名册里」的现场：先把 primary 写进 project-owners.json，再把 state 改成 revoked，重开引擎加载。 */
function seedLegacyRevokedPrimary(dir, workspaceId, sessionId) {
  const first = makeEngine(dir);
  const claimed = first.engine.claimProjectOwner({ workspaceId, sessionId, agentName: "project-owner-old" });
  assert.equal(claimed.ok, true, JSON.stringify(claimed));
  first.engine.persistProjectOwnerState();
  const projectOwnerPath = join(dir, "project-owners.json");
  const raw = readJson(projectOwnerPath);
  raw.workspaces[workspaceId].primary.state = "revoked";
  raw.workspaces[workspaceId].primary.agentName = "project-owner-old";
  writeFileSync(projectOwnerPath, JSON.stringify(raw));
  const reopened = makeEngine(dir);
  reopened.engine.loadProjectOwnerState(); // ClusterEngine 构造器不自动加载已有 project-owners.json，需显式加载（启动流程同款）
  return { dir, projectOwnerPath, first, engine: reopened.engine, store: reopened.store };
}

// ---------------------------------------------------------------------------
// 引擎：setWorkspaceHidden（软隐藏，只写 ui-hidden.json + 账本；不碰 campaign / 工作区）
// ---------------------------------------------------------------------------

test("engine.setWorkspaceHidden：写 ui-hidden.json（0600）+ 账本 workspace.hidden，幂等不重复记账，恢复写 workspace.unhidden", () => {
  const tmp = withTempDir("ac-hide-");
  try {
    const { engine, store } = makeEngine(tmp.dir);
    store.saveCampaign({ id: "c-keep", status: "completed", objective: "保留", workspace: { id: "ws-a", path: "/tmp/proj-a" } });
    const beforeCampaign = JSON.stringify(store.getCampaign("c-keep"));

    const hidden = engine.setWorkspaceHidden({ key: "/tmp/proj-a", hidden: true, note: "冒烟残留", actor: { principalId: "human:owner" } });
    assert.equal(hidden.ok, true, JSON.stringify(hidden));
    assert.equal(hidden.changed, true);
    assert.equal(hidden.hidden, true);
    assert.equal(hidden.key, "/tmp/proj-a");
    assert.equal(hidden.ledgerRecorded, true);
    assert.deepEqual(Object.keys(hidden.hiddenWorkspaces), ["/tmp/proj-a"]);
    const file = join(tmp.dir, "ui-hidden.json");
    assert.equal(existsSync(file), true);
    const raw = readJson(file);
    assert.equal(raw.version, 1);
    assert.match(raw.hidden["/tmp/proj-a"].hiddenAt, /^\d{4}-\d{2}-\d{2}T/);
    assert.equal(raw.hidden["/tmp/proj-a"].by, "human:owner");
    assert.equal(raw.hidden["/tmp/proj-a"].note, "冒烟残留");
    let entries = store.listEntries(null);
    let hiddenEvents = entries.filter((e) => e.kind === "workspace.hidden");
    assert.equal(hiddenEvents.length, 1);
    assert.equal(hiddenEvents[0].campaignId, null);
    assert.equal(hiddenEvents[0].payload.workspace, "/tmp/proj-a");
    assert.equal(hiddenEvents[0].payload.by, "human:owner");
    assert.equal(hiddenEvents[0].payload.note, "冒烟残留");
    assert.equal(store.verify().ok !== false, true, "账本链仍可验证");

    // 幂等：再次隐藏 changed:false、不写盘、不追加账本。
    const again = engine.setWorkspaceHidden({ key: "/tmp/proj-a", hidden: true });
    assert.equal(again.ok, true);
    assert.equal(again.changed, false);
    assert.equal(store.listEntries(null).filter((e) => e.kind === "workspace.hidden").length, 1);
    // 第二条：hidden:false 未隐藏过 → changed:false 不记账。
    const noopUnhide = engine.setWorkspaceHidden({ key: "/tmp/never-hidden", hidden: false });
    assert.equal(noopUnhide.ok, true);
    assert.equal(noopUnhide.changed, false);
    assert.equal(store.listEntries(null).filter((e) => e.kind === "workspace.unhidden").length, 0);

    // 恢复：hidden:false 从隐藏表移除并记 workspace.unhidden。
    const restored = engine.setWorkspaceHidden({ key: "/tmp/proj-a", hidden: false, actor: { principalId: "human:owner" } });
    assert.equal(restored.ok, true);
    assert.equal(restored.changed, true);
    assert.deepEqual(restored.hiddenWorkspaces, {});
    assert.deepEqual(readJson(file).hidden, {});
    entries = store.listEntries(null);
    const unhidden = entries.filter((e) => e.kind === "workspace.unhidden");
    assert.equal(unhidden.length, 1);
    assert.equal(unhidden[0].payload.workspace, "/tmp/proj-a");
    assert.equal(unhidden[0].payload.by, "human:owner");

    // campaign 与账本历史原样保留：隐藏只动面板显示层。
    assert.equal(JSON.stringify(store.getCampaign("c-keep")), beforeCampaign);
    assert.equal(store.listCampaigns().some((c) => c.id === "c-keep"), true);
    assert.equal(store.listEntries("c-keep").length, 0);
  } finally {
    tmp.cleanup();
  }
});

test("engine.setWorkspaceHidden：非法 key 422、只读 503、损坏的 ui-hidden.json 按空表重建不抛", () => {
  const tmp = withTempDir("ac-hide-bad-");
  try {
    const { engine, store } = makeEngine(tmp.dir);
    for (const key of ["", "   ", "a\nb", "__proto__", 42, null]) {
      const bad = engine.setWorkspaceHidden({ key, hidden: true });
      assert.equal(bad.ok, false, "应拒绝：" + JSON.stringify(key));
      assert.equal(bad.status, 422);
      assert.equal(bad.code, "workspace_key_invalid");
    }
    assert.equal(existsSync(join(tmp.dir, "ui-hidden.json")), false, "非法 key 不落盘");
    assert.equal(store.listEntries(null).length, 0);
    const missing = engine.setWorkspaceHidden({});
    assert.equal(missing.ok, false);
    assert.equal(missing.status, 422);

    writeFileSync(join(tmp.dir, "ui-hidden.json"), "{broken");
    const healed = engine.setWorkspaceHidden({ key: "__unassigned__", hidden: true });
    assert.equal(healed.ok, true, "损坏文件不阻断写入");
    assert.equal(healed.changed, true);
    assert.deepEqual(Object.keys(readJson(join(tmp.dir, "ui-hidden.json")).hidden), ["__unassigned__"]);

    engine.readOnly = true;
    const denied = engine.setWorkspaceHidden({ key: "/tmp/x", hidden: true });
    assert.equal(denied.ok, false);
    assert.equal(denied.status, 503);
    assert.equal(denied.code, "state_read_only");
    assert.deepEqual(Object.keys(readJson(join(tmp.dir, "ui-hidden.json")).hidden), ["__unassigned__"], "只读时不得写盘");
  } finally {
    tmp.cleanup();
  }
});

// ---------------------------------------------------------------------------
// 引擎：removeEndedProjectOwner（真删 project-owners.json 条目 + 落账本 project_owner.removed；不碰会话/campaign/工作区）
// ---------------------------------------------------------------------------

test("engine.projectOwnersView + removeEndedProjectOwner：活体 primary 不可删（409 projectOwner_live）；已结束 primary 可删并真从 project-owners.json 移除、账本记 project_owner.removed", () => {
  const tmp = withTempDir("ac-project-owner-rm-");
  try {
    const { engine, store } = makeEngine(tmp.dir);
    store.saveCampaign({ id: "c-1", status: "completed", objective: "历史任务", workspace: { id: "ws-1", path: "/tmp/ws-one" } });
    const claimed = engine.claimProjectOwner({ workspaceId: "ws-1", sessionId: "sess-primary", agentName: "project-owner-live" });
    assert.equal(claimed.ok, true, JSON.stringify(claimed));
    engine.persistProjectOwnerState();

    // 活在岗：projectOwnersView 里 primary 存在、ended 不含它；removeEndedProjectOwner 409 projectOwner_live 且不改名册。
    let view = engine.projectOwnersView();
    let ws = view.workspaces.find((item) => item.workspaceId === "ws-1");
    assert.ok(ws);
    assert.equal(ws.primary.state, "active");
    assert.equal(ws.primary.sessionId, "sess-primary");
    assert.deepEqual(ws.ended, []);
    const projectOwnerPath = join(tmp.dir, "project-owners.json");
    const beforeDisk = readFileSync(projectOwnerPath, "utf8");
    const liveRemove = engine.removeEndedProjectOwner({ workspaceId: "ws-1", role: "primary", projectOwnerId: ws.primary.projectOwnerId });
    assert.equal(liveRemove.ok, false);
    assert.equal(liveRemove.status, 409);
    assert.equal(liveRemove.code, "projectOwner_live");
    assert.equal(readFileSync(projectOwnerPath, "utf8"), beforeDisk, "活体拒绝不得写 project-owners.json");
    assert.equal(store.listEntries(null).filter((e) => e.kind === "project_owner.removed").length, 0);

    // 参数校验在引擎层 fail-closed。
    for (const bad of [
      { workspaceId: "", role: "primary", projectOwnerId: "x" },
      { workspaceId: "ws-1", role: "boss", projectOwnerId: "x" },
      { workspaceId: "ws-1", role: "primary" },
    ]) {
      const rejected = engine.removeEndedProjectOwner(bad);
      assert.equal(rejected.ok, false);
      assert.equal(rejected.status, 422);
      assert.equal(rejected.code, "projectOwner_invalid");
    }

    // 把磁盘上的 primary 改成已结束（模拟旧名册遗留），重开引擎加载。
    const raw = readJson(projectOwnerPath);
    raw.workspaces["ws-1"].primary.state = "revoked";
    writeFileSync(projectOwnerPath, JSON.stringify(raw));
    const reopened = makeEngine(tmp.dir);
    const engine2 = reopened.engine;
    engine2.loadProjectOwnerState();
    view = engine2.projectOwnersView();
    ws = view.workspaces.find((item) => item.workspaceId === "ws-1");
    assert.equal(ws.primary, null, "非 active primary 不算在岗");
    assert.equal(ws.ended.length, 1);
    assert.equal(ws.ended[0].role, "primary");
    assert.equal(ws.ended[0].projectOwnerId, raw.workspaces["ws-1"].primary.projectOwnerId);
    assert.equal(ws.ended[0].sessionId, "sess-primary");
    assert.equal(ws.ended[0].state, "revoked");

    const removed = engine2.removeEndedProjectOwner({
      workspaceId: "ws-1", role: "primary", projectOwnerId: ws.ended[0].projectOwnerId, sessionId: "sess-primary",
      reason: "面板清理", actor: { principalId: "human:owner" },
    });
    assert.equal(removed.ok, true, JSON.stringify(removed));
    assert.equal(removed.ledgerRecorded, true);
    assert.equal(removed.workspaceId, "ws-1");
    assert.equal(removed.workspaceRemoved, true);
    assert.equal(removed.removed.role, "primary");
    assert.equal(removed.removed.sessionId, "sess-primary");
    assert.equal(removed.projectOwners.workspaces.some((item) => item.workspaceId === "ws-1"), false);
    const diskAfter = readJson(projectOwnerPath);
    assert.equal(diskAfter.workspaces["ws-1"], undefined, "必须真的从 project-owners.json 移除");
    const entries = reopened.store.listEntries(null);
    const ev = entries.filter((e) => e.kind === "project_owner.removed");
    assert.equal(ev.length, 1);
    assert.equal(ev[0].campaignId, null);
    assert.equal(ev[0].payload.workspaceId, "ws-1");
    assert.equal(ev[0].payload.role, "primary");
    assert.equal(ev[0].payload.projectOwnerId, ws.ended[0].projectOwnerId);
    assert.equal(ev[0].payload.sessionId, "sess-primary");
    assert.equal(ev[0].payload.by, "human:owner");
    assert.equal(ev[0].payload.reason, "面板清理");

    // 不碰 campaign / 历史：任务仍在 store，且未被本次删除改写。
    assert.equal(reopened.store.listCampaigns().some((c) => c.id === "c-1"), true);
    assert.equal(reopened.store.getCampaign("c-1").status, "completed");
    // 再删同一条 → 404 projectOwner_not_found。
    const twice = engine2.removeEndedProjectOwner({ workspaceId: "ws-1", role: "primary", sessionId: "sess-primary" });
    assert.equal(twice.ok, false);
    assert.equal(twice.status, 404);
    assert.equal(twice.code, "projectOwner_not_found");
  } finally {
    tmp.cleanup();
  }
});

test("engine.removeEndedProjectOwner：已结束 temp（到期未 tick）可删，活着的 primary 照常；磁盘名册被别的实例推进 → 409 projectOwner_state_stale 不覆盖", () => {
  const tmp = withTempDir("ac-project-owner-rm2-");
  try {
    const { engine, store } = makeEngine(tmp.dir);
    const claimed = engine.claimProjectOwner({ workspaceId: "ws-2", sessionId: "sess-p", agentName: "primary" });
    assert.equal(claimed.ok, true);
    const temp = engine.createTempProjectOwner
      ? engine.createTempProjectOwner({ workspaceId: "ws-2", sessionId: "sess-t", ttlMs: 60000 })
      : null;
    // 引擎未必包装 createTemp；直接走 registry 并落盘，测的是 remove 与投影。
    if (!temp) {
      engine.projectOwners.createTemp({ workspaceId: "ws-2", sessionId: "sess-t", ttlMs: 60000 });
      engine.persistProjectOwnerState();
    }
    const raw = readJson(join(tmp.dir, "project-owners.json"));
    const tempEntry = raw.workspaces["ws-2"].temps[0];
    assert.ok(tempEntry);
    // 把 temp 改成已到期（expiresAt 过去），但留在名册里（tick 之前）。
    tempEntry.expiresAt = "2020-01-01T00:00:00.000Z";
    raw.workspaces["ws-2"].primary.agentName = "project-owner-live";
    writeFileSync(join(tmp.dir, "project-owners.json"), JSON.stringify(raw));
    const reopened = makeEngine(tmp.dir);
    const engine2 = reopened.engine;
    engine2.loadProjectOwnerState();
    const ws = engine2.projectOwnersView().workspaces.find((item) => item.workspaceId === "ws-2");
    assert.ok(ws);
    assert.equal(ws.ended.length, 1);
    assert.equal(ws.ended[0].role, "temp");
    assert.equal(ws.ended[0].sessionId, "sess-t");
    assert.equal(ws.ended[0].expiresAt, "2020-01-01T00:00:00.000Z");
    assert.equal(ws.primary.sessionId, "sess-p", "活着的 primary 不在 ended 里");

    // 磁盘被另一个实例推进（seq 更大）→ 拒绝删除，不覆盖别人的写入。
    const ahead = readJson(join(tmp.dir, "project-owners.json"));
    ahead.seq = (ahead.seq || 0) + 10;
    writeFileSync(join(tmp.dir, "project-owners.json"), JSON.stringify(ahead));
    const stale = engine2.removeEndedProjectOwner({ workspaceId: "ws-2", role: "temp", projectOwnerId: ws.ended[0].projectOwnerId });
    assert.equal(stale.ok, false);
    assert.equal(stale.status, 409);
    assert.equal(stale.code, "projectOwner_state_stale");
    assert.equal(readJson(join(tmp.dir, "project-owners.json")).workspaces["ws-2"].temps.length, 1, "stale 拒绝不得改磁盘");

    // 重开（内存对齐磁盘 seq）后删 temp 成功：只删 temp，primary 保留，工作区不删空。
    const third = makeEngine(tmp.dir);
    const engine3 = third.engine;
    engine3.loadProjectOwnerState();
    const removed = engine3.removeEndedProjectOwner({ workspaceId: "ws-2", role: "temp", projectOwnerId: ws.ended[0].projectOwnerId, sessionId: "sess-t" });
    assert.equal(removed.ok, true, JSON.stringify(removed));
    assert.equal(removed.workspaceRemoved, false);
    assert.equal(removed.removed.role, "temp");
    assert.equal(removed.removed.projectOwnerId, ws.ended[0].projectOwnerId);
    const after = readJson(join(tmp.dir, "project-owners.json"));
    assert.equal(after.workspaces["ws-2"].temps.length, 0);
    assert.equal(after.workspaces["ws-2"].primary.sessionId, "sess-p");
    const viewAfter = engine3.projectOwnersView().workspaces.find((item) => item.workspaceId === "ws-2");
    assert.equal(viewAfter.primary.sessionId, "sess-p");
    assert.equal(viewAfter.ended.length, 0);
    const ev = third.store.listEntries(null).filter((e) => e.kind === "project_owner.removed");
    assert.equal(ev.length, 1);
    assert.equal(ev[0].payload.role, "temp");
    // 活 primary 仍不能删。
    const live = engine3.removeEndedProjectOwner({ workspaceId: "ws-2", role: "primary", sessionId: "sess-p" });
    assert.equal(live.ok, false);
    assert.equal(live.status, 409);
    assert.equal(live.code, "projectOwner_live");
    assert.equal(third.store.listCampaigns().length, 0);
    assert.equal(store.listEntries(null).filter((e) => e.kind === "project_owner.removed").length, 0);
  } finally {
    tmp.cleanup();
  }
});

test("engine.projectOwnersView：workspacePath 把名册工作区接到 campaign 的 workspace.path；旧式从 campaign 派生的视图带 workspacePath:null/ended:[]", () => {
  const tmp = withTempDir("ac-project-owner-view-");
  try {
    const { engine, store } = makeEngine(tmp.dir);
    // campaignSummary 的 workspaceId/workspace 来自 campaign 字段：显式给 workspaceId 对齐。
    store.saveCampaign({ id: "c-wspath", status: "completed", objective: "定位", workspaceId: "ws-path", workspace: { id: "ws-path", path: "/Users/demo/proj-x" } });
    const claimed = engine.claimProjectOwner({ workspaceId: "ws-path", sessionId: "sess-path", agentName: "project-owner-x" });
    assert.equal(claimed.ok, true, JSON.stringify(claimed));
    const ws = engine.projectOwnersView().workspaces.find((item) => item.workspaceId === "ws-path");
    assert.ok(ws, "名册里应有 ws-path");
    assert.equal(ws.workspacePath, "/Users/demo/proj-x");
    assert.equal(ws.primary.sessionId, "sess-path");
    assert.deepEqual(ws.ended, []);
    assert.equal(typeof ws.mode, "string");
  } finally {
    tmp.cleanup();
  }
});

// ---------------------------------------------------------------------------
// 路由：POST /api/workspaces/hide 与 POST /api/projectOwners/remove（同源 + token + 人类校验）
// ---------------------------------------------------------------------------

test("server: POST /api/workspaces/hide 未授权 403；缺能力 503；非法体 400/422；人类成功隐藏/恢复并回读 state.hiddenWorkspaces", async () => {
  const tmp = withTempDir("ac-hide-route-");
  try {
    const { engine } = makeEngine(tmp.dir);
    const server = makePanel(engine, tmp.dir);
    const unauth = await post(server, "/api/workspaces/hide", { key: "/tmp/a" }, { token: null });
    assert.equal(unauth.status, 403);

    const noEngineMethod = makePanel({}, tmp.dir);
    const noCap = await post(noEngineMethod, "/api/workspaces/hide", { key: "/tmp/a" });
    assert.equal(noCap.status, 503);
    assert.equal(noCap.json.code, "state_dir_unavailable");

    const badJson = await post(server, "/api/workspaces/hide", "not-an-object");
    assert.equal(badJson.status, 400);
    assert.equal(badJson.json.code, "invalid_json");
    for (const key of ["", "   ", "a\nb", "__proto__"]) {
      const bad = await post(server, "/api/workspaces/hide", { key });
      assert.equal(bad.status, 422, JSON.stringify(key));
      assert.equal(bad.json.code, "workspace_key_invalid");
    }
    assert.equal(existsSync(join(tmp.dir, "ui-hidden.json")), false);

    const hidden = await post(server, "/api/workspaces/hide", { key: "/tmp/残留 ", hidden: true, note: "冒烟" });
    assert.equal(hidden.status, 200, JSON.stringify(hidden.json));
    assert.equal(hidden.json.ok, true);
    assert.equal(hidden.json.key, "/tmp/残留");
    assert.equal(hidden.json.changed, true);
    assert.equal(hidden.json.hidden, true);
    assert.deepEqual(Object.keys(hidden.json.hiddenWorkspaces), ["/tmp/残留"]);
    assert.deepEqual(Object.keys(readJson(join(tmp.dir, "ui-hidden.json")).hidden), ["/tmp/残留"]);
    assert.equal(readJson(join(tmp.dir, "ui-hidden.json")).hidden["/tmp/残留"].by, "owner:local");

    // GET /api/state 下发 hiddenWorkspaces 给面板（面板据此折叠）。
    const stateRes = makeRes();
    await server.handle(makeGet({ url: "/api/state", token: server.token }), stateRes);
    const state = JSON.parse(stateRes.body);
    assert.equal(state.hiddenWorkspaces["/tmp/残留"].note, "冒烟");
    assert.equal(state.uiHiddenCorrupt, false);

    // 幂等：再次隐藏 changed:false。
    const again = await post(server, "/api/workspaces/hide", { key: "/tmp/残留" });
    assert.equal(again.status, 200);
    assert.equal(again.json.changed, false);
    // 恢复。
    const restored = await post(server, "/api/workspaces/hide", { key: "/tmp/残留", hidden: false });
    assert.equal(restored.status, 200);
    assert.equal(restored.json.changed, true);
    assert.deepEqual(restored.json.hiddenWorkspaces, {});

    // engine 侧失败（只读）原样传回状态码，不吞。
    engine.readOnly = true;
    const readOnly = await post(server, "/api/workspaces/hide", { key: "/tmp/other" });
    assert.equal(readOnly.status, 503);
    assert.equal(readOnly.json.code, "state_read_only");
  } finally {
    tmp.cleanup();
  }
});

test("server: POST /api/projectOwners/remove 未授权 403；缺能力 503；参数 422；活体 409 projectOwner_live；已结束删除 200 并从 state.projectOwners 消失", async () => {
  const tmp = withTempDir("ac-project-owner-rm-route-");
  try {
    const seeded = seedLegacyRevokedPrimary(tmp.dir, "ws-1", "sess-primary");
    const engine = seeded.engine;
    const server = makePanel(engine, tmp.dir);

    const unauth = await post(server, "/api/projectOwners/remove", { workspaceId: "ws-1", role: "primary", sessionId: "sess-primary" }, { token: null });
    assert.equal(unauth.status, 403);

    const noCap = await post(makePanel({}, tmp.dir), "/api/projectOwners/remove", { workspaceId: "ws-1", role: "primary", sessionId: "sess-primary" });
    assert.equal(noCap.status, 503);
    assert.equal(noCap.json.code, "projectOwner_remove_unavailable");

    const badJson = await post(server, "/api/projectOwners/remove", "nope");
    assert.equal(badJson.status, 400);
    assert.equal(badJson.json.code, "invalid_json");
    for (const bad of [
      {},
      { workspaceId: "ws-1", role: "boss", sessionId: "sess-primary" },
      { workspaceId: "ws-1", role: "primary" },
      { workspaceId: "", role: "primary", projectOwnerId: "projectOwner_x" },
    ]) {
      const res = await post(server, "/api/projectOwners/remove", bad);
      assert.equal(res.status, 422, JSON.stringify(bad));
      assert.equal(res.json.code, "projectOwner_invalid");
    }
    assert.deepEqual(Object.keys(readJson(seeded.projectOwnerPath).workspaces), ["ws-1"], "参数拒绝不得改名册");

    // 不存在的条目 → 404 projectOwner_not_found。
    const missing = await post(server, "/api/projectOwners/remove", { workspaceId: "ws-1", role: "primary", sessionId: "sess-nope" });
    assert.equal(missing.status, 404);
    assert.equal(missing.json.code, "projectOwner_not_found");

    // 已结束（legacy revoked）→ 成功删除；响应带新 projectOwners 投影；磁盘与账本都已变。
    const removed = await post(server, "/api/projectOwners/remove", { workspaceId: "ws-1", role: "primary", sessionId: "sess-primary", reason: "面板清理" });
    assert.equal(removed.status, 200, removed.raw);
    assert.equal(removed.json.ok, true);
    assert.equal(removed.json.workspaceRemoved, true);
    assert.equal(removed.json.removed.sessionId, "sess-primary");
    assert.equal(removed.json.removed.role, "primary");
    assert.equal(removed.json.ledgerRecorded, true);
    assert.deepEqual(removed.json.projectOwners.workspaces, []);
    assert.equal(readJson(seeded.projectOwnerPath).workspaces["ws-1"], undefined);
    const ev = seeded.store.listEntries(null).filter((e) => e.kind === "project_owner.removed");
    assert.equal(ev.length, 1);
    assert.equal(ev[0].payload.by, "owner:local");
    assert.equal(ev[0].payload.reason, "面板清理");
    const stateRes = makeRes();
    await server.handle(makeGet({ url: "/api/state", token: server.token }), stateRes);
    const state = JSON.parse(stateRes.body);
    assert.deepEqual(state.projectOwners.workspaces, []);

    // 活体 primary 一律 409 projectOwner_live（对照：直接写入一个 active 名册再经路由删）。
    seeded.first.engine.projectOwners.ensurePrimary({ workspaceId: "ws-live", sessionId: "sess-live", charterId: "charter_0123456789ab" });
    seeded.first.engine.persistProjectOwnerState();
    const live = await post(makePanel(seeded.first.engine, tmp.dir), "/api/projectOwners/remove", { workspaceId: "ws-live", role: "primary", sessionId: "sess-live" });
    assert.equal(live.status, 409);
    assert.equal(live.json.code, "projectOwner_live");
    assert.ok(readJson(seeded.projectOwnerPath).workspaces["ws-live"], "活体拒绝后名册必须仍在");
  } finally {
    tmp.cleanup();
  }
});

test("server: POST /api/projects/hide 鉴权/422/409/404；隐藏后 state 卡片消失计数同步，恢复重现且幂等不重复记账", async () => {
  const tmp = withTempDir("ac-project-card-hide-");
  try {
    const { engine, store } = makeEngine(tmp.dir);
    store.saveCampaign({ id: "c-hide", status: "running", objective: "可隐藏项目", workspaceId: "ws-hide", workspace: { id: "ws-hide", path: "/tmp/proj-hide" } });
    const server = makePanel(engine, tmp.dir);
    const stateNow = async () => {
      const res = makeRes();
      await server.handle(makeGet({ url: "/api/state?scope=all", token: server.token }), res);
      return JSON.parse(res.body);
    };
    const initial = await stateNow();
    const project = initial.workbench.projects.find((item) => item.id === "project:ws-hide");
    assert.ok(project, JSON.stringify(initial.workbench.projects));
    assert.equal(project.name, "ws-hide");
    const beforeTotal = initial.workbench.counts.total;
    assert.equal(beforeTotal, 1);

    const unauth = await post(server, "/api/projects/hide", { id: "project:ws-hide", expectedName: "ws-hide", confirm: true }, { token: null });
    assert.equal(unauth.status, 403);
    assert.equal(unauth.json.ok, false);

    const noCap = await post(makePanel({}, tmp.dir), "/api/projects/hide", { id: "project:ws-hide", expectedName: "ws-hide", confirm: true });
    assert.equal(noCap.status, 503);
    assert.equal(noCap.json.code, "state_dir_unavailable");

    const badJson = await post(server, "/api/projects/hide", "not-an-object");
    assert.equal(badJson.status, 400);
    assert.equal(badJson.json.code, "invalid_json");

    for (const id of ["", "   ", "ws-hide", "project:", "project:   ", "project:bad\nid", "__proto__"]) {
      const bad = await post(server, "/api/projects/hide", { id, hidden: true, confirm: true });
      assert.equal(bad.status, 422, JSON.stringify(id));
      assert.equal(bad.json.code, "project_id_invalid");
    }
    const noConfirm = await post(server, "/api/projects/hide", { id: "project:ws-hide", expectedName: "ws-hide" });
    assert.equal(noConfirm.status, 422);
    assert.equal(noConfirm.json.code, "project_hide_not_confirmed");
    assert.equal(existsSync(join(tmp.dir, "ui-hidden.json")), false, "所有拒绝都不得写隐藏表");

    const wrongName = await post(server, "/api/projects/hide", { id: "project:ws-hide", expectedName: "错误的项目名", confirm: true });
    assert.equal(wrongName.status, 409);
    assert.equal(wrongName.json.code, "project_name_mismatch");
    const missing = await post(server, "/api/projects/hide", { id: "project:ws-missing", expectedName: "x", confirm: true });
    assert.equal(missing.status, 404);
    assert.equal(missing.json.code, "project_not_found");

    const hidden = await post(server, "/api/projects/hide", { id: "project:ws-hide", expectedName: "ws-hide", hidden: true, confirm: true });
    assert.equal(hidden.status, 200, JSON.stringify(hidden.json));
    assert.equal(hidden.json.ok, true);
    assert.equal(hidden.json.changed, true);
    assert.equal(hidden.json.hidden, true);
    assert.equal(hidden.json.id, "project:ws-hide");
    assert.equal(hidden.json.ledgerRecorded, true);
    assert.equal(hidden.json.hiddenProjects["project:ws-hide"].name, "ws-hide");
    const disk = readJson(join(tmp.dir, "ui-hidden.json"));
    assert.equal(disk.hiddenProjects["project:ws-hide"].name, "ws-hide");
    assert.equal(disk.hiddenProjects["project:ws-hide"].by, "owner:local");

    const afterHide = await stateNow();
    assert.equal(afterHide.workbench.projects.some((item) => item.id === "project:ws-hide"), false);
    assert.equal(afterHide.workbench.counts.projects, 0);
    assert.equal(afterHide.workbench.counts.total, 0);
    assert.equal(afterHide.hiddenProjects["project:ws-hide"].name, "ws-hide");
    assert.equal(store.getCampaign("c-hide").status, "running", "只隐藏卡片，不改业务载体");
    assert.equal(store.listEntries(null).filter((e) => e.kind === "project_card.hidden").length, 1);

    const again = await post(server, "/api/projects/hide", { id: "project:ws-hide", expectedName: "ws-hide", hidden: true, confirm: true });
    assert.equal(again.status, 200, JSON.stringify(again.json));
    assert.equal(again.json.changed, false);
    assert.equal(store.listEntries(null).filter((e) => e.kind === "project_card.hidden").length, 1, "幂等不得重复记账");

    const restored = await post(server, "/api/projects/hide", { id: "project:ws-hide", hidden: false });
    assert.equal(restored.status, 200, JSON.stringify(restored.json));
    assert.equal(restored.json.changed, true);
    assert.equal(restored.json.hidden, false);
    assert.deepEqual(restored.json.hiddenProjects, {});
    assert.equal(store.listEntries(null).filter((e) => e.kind === "project_card.restored").length, 1);
    const back = await stateNow();
    assert.ok(back.workbench.projects.some((item) => item.id === "project:ws-hide"), "恢复后卡片必须重新出现");
    assert.equal(back.workbench.counts.total, 1);
    assert.deepEqual(back.hiddenProjects, {});
    assert.equal(store.listEntries(null).filter((e) => e.kind === "project_card.restored").length, 1, "幂等不得重复记账");

    const restoreAgain = await post(server, "/api/projects/hide", { id: "project:ws-hide", hidden: false });
    assert.equal(restoreAgain.status, 200);
    assert.equal(restoreAgain.json.changed, false);
    const restoreMissing = await post(server, "/api/projects/hide", { id: "project:ws-missing", hidden: false });
    assert.equal(restoreMissing.status, 404);
    assert.equal(restoreMissing.json.code, "project_not_found");
  } finally {
    tmp.cleanup();
  }
});
