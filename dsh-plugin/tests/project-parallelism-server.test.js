/**
 * project-parallelism-server.test.js — POST /api/projects/parallelism 的鉴权/校验/落账
 * 与 GET /api/state 的 workbench 项目容量投影（默认 5、按项目配置、未知项目不附）。
 */
import assert from "node:assert/strict";
import test from "node:test";
import { existsSync, readFileSync } from "node:fs";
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

function fakeRegistry(items) {
  const rows = items.map((item) => ({
    id: item.id,
    defaultEnvironmentId: `env-${item.id}`,
    title: item.title || item.path,
    sessionIds: [...(item.sessionIds || [])],
  }));
  const dirs = new Map(items.map((item) => [`env-${item.id}`, item.path]));
  return {
    get(id) { return rows.find((row) => row.id === id); },
    list() { return rows; },
    resolveByPath(target) {
      return rows.find((row) => dirs.get(row.defaultEnvironmentId) === target);
    },
    environments: { mainDirectory: (environmentId) => dirs.get(environmentId) || "" },
  };
}

function makePanel(engine, stateDir, registry = fakeRegistry([
  { id: "ws-a", path: "/tmp/集群治理-中文项目-a", title: "项目甲" },
  { id: "ws-b", path: "/tmp/project-b", title: "项目乙" },
])) {
  const ctx = { get: (name) => (name === "workspaceRegistry" ? registry : null) };
  // engine 自己的解析也走同一原生注册表（真实宿主由 engine.ctx 持有该服务）。
  if (engine && typeof engine === "object") engine.ctx = ctx;
  return new PanelServer({ ctx, engine, config: { routePath: BASE, stateDir }, logger: () => {} });
}

async function post(server, url, body, { token = server.token } = {}) {
  const res = makeRes();
  await server.handle(makePost({ url, body, token }), res);
  let json = null;
  try { json = JSON.parse(res.body); } catch { /* 非 JSON 保持 null */ }
  return { status: res.statusCode, json, raw: res.body };
}

async function getState(server) {
  const res = makeRes();
  await server.handle(makeGet({ url: "/api/state?scope=all", token: server.token }), res);
  assert.equal(res.statusCode, 200, res.body.slice(0, 300));
  return JSON.parse(res.body);
}

function seedCampaigns(store) {
  store.saveCampaign({
    id: "c-a", status: "running", objective: "中文路径项目甲", workspaceId: "ws-a",
    workspace: { id: "ws-a", path: "/tmp/集群治理-中文项目-a", title: "项目甲" },
  });
  store.saveCampaign({
    id: "c-b", status: "running", objective: "项目乙", workspaceId: "ws-b",
    workspace: { id: "ws-b", path: "/tmp/project-b", title: "项目乙" },
  });
  store.saveCampaign({
    id: "c-ghost", status: "running", objective: "未在原生注册表登记", workspaceId: "ws-ghost",
    workspace: { id: "ws-ghost", path: "/tmp/ghost" },
  });
}

test("state.workbench 项目容量：仅对原生已注册项目附 projectCapacity（默认5），未注册不附；中文路径正常", async () => {
  const tmp = withTempDir("ac-parallelism-state-");
  try {
    const { engine, store } = makeEngine(tmp.dir);
    seedCampaigns(store);
    const server = makePanel(engine, tmp.dir);
    const state = await getState(server);
    const projects = state.workbench.projects;
    const projectA = projects.find((item) => item.id === "project:ws-a");
    assert.ok(projectA, JSON.stringify(projects));
    assert.equal(projectA.name, "项目甲");
    assert.deepEqual(projectA.projectCapacity, {
      limit: 5, defaultLimit: 5, configured: false,
      active: 0, draining: 0, counted: 0, remaining: 5,
      overCapacity: false, status: "within_limit", readOnly: false,
      message: null, updatedAt: null, updatedBy: null,
      workspaceId: "ws-a", editable: true,
    });
    const projectB = projects.find((item) => item.id === "project:ws-b");
    assert.equal(projectB.projectCapacity.limit, 5);
    const ghost = projects.find((item) => item.id === "project:ws-ghost");
    assert.ok(ghost, "未注册项目仍按旧投影显示");
    assert.equal(Object.hasOwn(ghost, "projectCapacity"), false, "未在 workspaceRegistry 登记的项目不得显示可配置限额");
  } finally {
    tmp.cleanup();
  }
});

test("state.workbench 项目容量：超限仍 readOnly:false 且 editable:true；可直接调低/调高配置", async () => {
  const tmp = withTempDir("ac-parallelism-over-");
  try {
    const { engine, store } = makeEngine(tmp.dir);
    seedCampaigns(store);
    for (let index = 0; index < 6; index += 1) {
      engine.teamRoster.hire({
        workspaceId: "ws-a", workspacePath: "/tmp/集群治理-中文项目-a", name: `超限团队${index}`,
        charter: "容量投影验证", maxWorkers: 1, leaderSessionId: `leader-${index}`,
        at: "2026-12-22T00:00:00.000Z",
      });
    }
    const server = makePanel(engine, tmp.dir);
    const state = await getState(server);
    const projectA = state.workbench.projects.find((item) => item.id === "project:ws-a");
    assert.equal(projectA.projectCapacity.overCapacity, true);
    assert.equal(projectA.projectCapacity.status, "over_capacity");
    assert.equal(projectA.projectCapacity.readOnly, false, "只暂停新增准入，不是配置损坏只读");
    assert.equal(projectA.projectCapacity.editable, true);
    assert.equal(projectA.projectCapacity.counted, 6);

    const lowered = await post(server, "/api/projects/parallelism", { workspaceId: "ws-a", limit: 2 });
    assert.equal(lowered.status, 200, JSON.stringify(lowered.json));
    assert.equal(lowered.json.ok, true);
    assert.equal(lowered.json.projectCapacity.overCapacity, true);
    assert.equal(lowered.json.projectCapacity.readOnly, false);
    const readBack = await getState(server);
    const after = readBack.workbench.projects.find((item) => item.id === "project:ws-a");
    assert.equal(after.projectCapacity.limit, 2);
    assert.equal(after.projectCapacity.editable, true, "超限仍可再次调高/调低");
    const raised = await post(server, "/api/projects/parallelism", { workspaceId: "ws-a", limit: 8 });
    assert.equal(raised.status, 200, JSON.stringify(raised.json));
    assert.equal(raised.json.limit, 8);
    assert.equal(raised.json.projectCapacity.overCapacity, false);
  } finally {
    tmp.cleanup();
  }
});

test("POST /api/projects/parallelism：未授权/自证/坏包/未知字段/坏 id/坏 limit 拒绝且不写盘；人类成功落盘落账并回读 state", async () => {
  const tmp = withTempDir("ac-parallelism-route-");
  try {
    const { engine, store } = makeEngine(tmp.dir);
    seedCampaigns(store);
    const server = makePanel(engine, tmp.dir);
    const file = join(tmp.dir, "project-parallelism.json");

    const unauth = await post(server, "/api/projects/parallelism", { workspaceId: "ws-a", limit: 3 }, { token: null });
    assert.equal(unauth.status, 403);
    const selfProved = await post(server, "/api/projects/parallelism", {
      workspaceId: "ws-a", limit: 3, actor: { principalId: "human:self", verified: true },
    }, { token: null });
    assert.equal(selfProved.status, 403, "未鉴权时 body 自证字段无效");
    await assert.rejects(
      () => server.setProjectParallelism({ headers: {}, socket: { remoteAddress: "127.0.0.1" } }, { workspaceId: "ws-a", limit: 3 }),
      (error) => error?.status === 403 && error?.code === "project_parallelism_requires_human",
    );

    const badJson = await post(server, "/api/projects/parallelism", "not-an-object");
    assert.equal(badJson.status, 400);
    assert.equal(badJson.json.code, "invalid_json");
    const arrayBody = await post(server, "/api/projects/parallelism", [1]);
    assert.equal(arrayBody.status, 400);

    const unknownField = await post(server, "/api/projects/parallelism", { workspaceId: "ws-a", limit: 3, extra: 1 });
    assert.equal(unknownField.status, 422);
    assert.equal(unknownField.json.code, "project_parallelism_invalid_argument");
    for (const workspaceId of ["", "   ", "/tmp/集群治理-中文项目-a", "~/x", "a\\b", "__proto__", 7]) {
      const badId = await post(server, "/api/projects/parallelism", { workspaceId, limit: 3 });
      assert.equal(badId.status, 422, JSON.stringify(workspaceId));
      assert.equal(badId.json.code, "project_parallelism_invalid_workspace");
    }
    for (const limit of [0, -1, 1.5, "3", null, undefined, 9007199254740992]) {
      const badLimit = await post(server, "/api/projects/parallelism", { workspaceId: "ws-a", limit });
      assert.equal(badLimit.status, 422, JSON.stringify(limit));
      assert.equal(badLimit.json.code, "project_parallelism_invalid_limit");
    }
    const unknownWs = await post(server, "/api/projects/parallelism", { workspaceId: "ws-missing", limit: 3 });
    assert.equal(unknownWs.status, 422);
    assert.equal(unknownWs.json.code, "project_parallelism_unknown_workspace");
    assert.equal(existsSync(file), false, "所有拒绝均不得写 project-parallelism.json");
    assert.equal(store.listEntries(null).filter((entry) => entry.kind === "project.parallelism.updated").length, 0);

    const saved = await post(server, "/api/projects/parallelism", { workspaceId: "ws-a", limit: 3 });
    assert.equal(saved.status, 200, JSON.stringify(saved.json));
    assert.equal(saved.json.ok, true);
    assert.equal(saved.json.changed, true);
    assert.equal(saved.json.limit, 3);
    assert.equal(saved.json.previousLimit, 5);
    assert.equal(saved.json.ledgerRecorded, true);
    assert.equal(saved.json.projectCapacity.limit, 3);
    assert.equal(saved.json.projectCapacity.configured, true);
    assert.equal(saved.json.projectCapacity.remaining, 3);
    assert.equal(Object.hasOwn(saved.json, "status"), false);
    assert.deepEqual(JSON.parse(readFileSync(file, "utf8")).projects["ws-a"], {
      limit: 3, updatedAt: saved.json.updatedAt, updatedBy: "owner:local",
    });
    const events = store.listEntries(null).filter((entry) => entry.kind === "project.parallelism.updated");
    assert.equal(events.length, 1, "新事件必须真正经账本记录（合法小写 kind）");
    assert.equal(events[0].campaignId, null);
    assert.deepEqual(events[0].payload, {
      workspaceId: "ws-a", from: 5, fromConfigured: false, to: 3, by: "owner:local", at: saved.json.updatedAt,
    });

    // 幂等同值：changed:false、不再记账、不改 updatedAt。
    const same = await post(server, "/api/projects/parallelism", { workspaceId: "ws-a", limit: 3 });
    assert.equal(same.status, 200);
    assert.equal(same.json.changed, false);
    assert.equal(same.json.updatedAt, saved.json.updatedAt);
    assert.equal(store.listEntries(null).filter((entry) => entry.kind === "project.parallelism.updated").length, 1);

    const state = await getState(server);
    const projectA = state.workbench.projects.find((item) => item.id === "project:ws-a");
    assert.equal(projectA.projectCapacity.limit, 3);
    assert.equal(projectA.projectCapacity.configured, true);
    assert.equal(projectA.projectCapacity.workspaceId, "ws-a");
    assert.equal(projectA.projectCapacity.editable, true);
    assert.equal(state.workbench.projects.find((item) => item.id === "project:ws-b").projectCapacity.limit, 5);
  } finally {
    tmp.cleanup();
  }
});

test("POST /api/projects/parallelism：旧 engine 503、只读 503、注册表损坏/不可用 fail-closed 且不伪造 workspaceId", async () => {
  const tmp = withTempDir("ac-parallelism-unavailable-");
  try {
    const noCapServer = makePanel({}, tmp.dir);
    const noCap = await post(noCapServer, "/api/projects/parallelism", { workspaceId: "ws-a", limit: 3 });
    assert.equal(noCap.status, 503);
    assert.equal(noCap.json.code, "project_parallelism_unavailable");

    const { engine, store } = makeEngine(tmp.dir);
    seedCampaigns(store);
    const server = makePanel(engine, tmp.dir);
    engine.readOnly = true;
    const readOnly = await post(server, "/api/projects/parallelism", { workspaceId: "ws-a", limit: 3 });
    assert.equal(readOnly.status, 503);
    assert.equal(readOnly.json.code, "state_read_only");
    assert.equal(existsSync(join(tmp.dir, "project-parallelism.json")), false);
    engine.readOnly = false;

    // registry 不可用：engine 无法核对原生 id → 503，且不写文件。
    engine.ctx = { get: () => null };
    const registryDown = await post(server, "/api/projects/parallelism", { workspaceId: "ws-a", limit: 3 });
    assert.equal(registryDown.status, 503);
    assert.equal(registryDown.json.code, "project_parallelism_workspace_unavailable");
    assert.equal(existsSync(join(tmp.dir, "project-parallelism.json")), false);

    // 有效 workspace 存在，但 get/list 抛错：不能误报 unknown（422），应 503 check_failed 且不写盘。
    const throwingRegistry = fakeRegistry([{ id: "ws-a", path: "/tmp/集群治理-中文项目-a", title: "项目甲" }]);
    throwingRegistry.get = () => { throw new Error("registry get boom"); };
    throwingRegistry.list = () => { throw new Error("registry list boom"); };
    const throwingServer = makePanel(engine, tmp.dir, throwingRegistry);
    const registryThrows = await post(throwingServer, "/api/projects/parallelism", { workspaceId: "ws-a", limit: 3 });
    assert.equal(registryThrows.status, 503);
    assert.equal(registryThrows.json.code, "project_parallelism_workspace_check_failed");
    assert.equal(existsSync(join(tmp.dir, "project-parallelism.json")), false);

    // 配置表损坏：state 显示 state_invalid/editable:false；POST 409 不覆盖/不删除损坏文件。
    const file = join(tmp.dir, "project-parallelism.json");
    const fs = await import("node:fs");
    fs.writeFileSync(file, "{broken");
    const healthy = makePanel(engine, tmp.dir);
    const state = await getState(healthy);
    const projectA = state.workbench.projects.find((item) => item.id === "project:ws-a");
    assert.equal(projectA.projectCapacity.status, "state_invalid");
    assert.equal(projectA.projectCapacity.limit, null);
    assert.equal(projectA.projectCapacity.remaining, null);
    assert.equal(projectA.projectCapacity.readOnly, true);
    assert.equal(projectA.projectCapacity.editable, false, "损坏时面板不可编辑");

    const conflict = await post(healthy, "/api/projects/parallelism", { workspaceId: "ws-a", limit: 4 });
    assert.equal(conflict.status, 409);
    assert.equal(conflict.json.code, "project_parallelism_state_invalid");
    assert.equal(readFileSync(file, "utf8"), "{broken");
  } finally {
    tmp.cleanup();
  }
});
