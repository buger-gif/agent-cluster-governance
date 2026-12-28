/**
 * dsh-040-engine.test.js — engine.js 的 DSH 0.4.0-rc.1 适配契约：
 * - Workspace 实体只带 id/defaultEnvironmentId，主目录走 registry.environments.mainDirectory；
 * - 不再读取 workspaceRegistry 实体的旧 path/rootPath/cwd 字段；
 * - Agent 显式模型取 agent.model.current()；
 * - schedule.catalog 按 target.kind=session 判定归属；
 * - 会话探测不再依赖已删除的 sessionController.inspect。
 */
import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { ClusterEngine } from "../lib/engine.js";

function engineWith(ctx) {
  const engine = Object.create(ClusterEngine.prototype);
  engine.ctx = ctx;
  return engine;
}

function tempWorkspace(t) {
  const dir = realpathSync(mkdtempSync(path.join(tmpdir(), "ac-040-ws-")));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("0.4: resolveSessionModel 读取 agent.model.current()，不调用旧 selectionFor", async () => {
  let selectionForCalls = 0;
  const engine = engineWith({
    get(name) {
      if (name !== "sessionController") return null;
      return {
        async resolveAgent() {
          return {
            agent: {
              model: {
                current: () => ({ provider: "deepseek", model: "deepseek-chat", reasoningEffort: "high" }),
              },
            },
          };
        },
        selectionFor() {
          selectionForCalls += 1;
          throw new Error("selectionFor 已从 0.4 删除，不应调用");
        },
      };
    },
  });
  assert.deepEqual(await engine.resolveSessionModel("s-1"), {
    provider: "deepseek",
    model: "deepseek-chat",
    reasoningEffort: "high",
  });
  assert.equal(selectionForCalls, 0);
});

test("0.4: resolveSessionModel 在 {error}、缺 model.current 或 current 为空时返回 null", async () => {
  const variants = [
    { error: { code: "session/not-found", message: "missing" } },
    { agent: { model: {} } },
    { agent: { model: { current: () => null } } },
    { agent: { model: { current: () => ({ provider: "", model: "x" }) } } },
  ];
  for (const resolved of variants) {
    const engine = engineWith({
      get: (name) => (name === "sessionController" ? { resolveAgent: async () => resolved } : null),
    });
    assert.equal(await engine.resolveSessionModel("s-1"), null);
  }
});

test("0.4: resolveWorkspacePath 从 environments.mainDirectory(defaultEnvironmentId) 取主目录", async (t) => {
  const dir = tempWorkspace(t);
  const seen = [];
  const registry = {
    list: () => [{ id: "ws-1", defaultEnvironmentId: "env-1", title: "项目", sessionIds: [] }],
    environments: {
      mainDirectory(environmentId) {
        seen.push(environmentId);
        return dir;
      },
    },
  };
  const engine = engineWith({ get: (name) => (name === "workspaceRegistry" ? registry : null) });
  assert.equal(await engine.resolveWorkspacePath("ws-1"), dir);
  assert.deepEqual(seen, ["env-1"]);
  assert.equal(await engine.resolveWorkspacePath("ws-missing"), null);
});

test("0.4: resolveWorkspacePath 不把只有旧 path/rootPath/cwd 的实体当有效工作区", async () => {
  const registry = {
    list: () => [
      { id: "ws-legacy-path", path: "/tmp/legacy" },
      { id: "ws-legacy-root", rootPath: "/tmp/legacy-root", cwd: "/tmp/legacy-cwd" },
    ],
    environments: { mainDirectory: () => { throw new Error("不应被调用"); } },
  };
  const engine = engineWith({ get: (name) => (name === "workspaceRegistry" ? registry : null) });
  assert.equal(await engine.resolveWorkspacePath("ws-legacy-path"), null);
  assert.equal(await engine.resolveWorkspacePath("ws-legacy-root"), null);
});

test("0.4: resolveTeamHireWorkspace 按实体主目录核对路径并保留原生 id", async (t) => {
  const dir = tempWorkspace(t);
  const entities = new Map([["ws-1", {
    id: "ws-1", defaultEnvironmentId: "env-1", title: "项目", sessionIds: [],
  }]]);
  const registry = {
    get: (id) => entities.get(id),
    list: () => [...entities.values()],
    environments: { mainDirectory: (id) => (id === "env-1" ? dir : null) },
  };
  const engine = engineWith({ get: (name) => (name === "workspaceRegistry" ? registry : null) });

  const byId = await engine.resolveTeamHireWorkspace({ workspaceId: "ws-1" });
  assert.equal(byId.ok, true);
  assert.equal(byId.workspace.id, "ws-1");
  assert.equal(byId.workspace.path, dir);

  const byPath = await engine.resolveTeamHireWorkspace({ workspaceId: dir });
  assert.equal(byPath.ok, true);
  assert.equal(byPath.workspace.id, "ws-1");

  const mismatched = await engine.resolveTeamHireWorkspace({ workspaceId: "ws-1", workspacePath: "/tmp/ac-other" });
  assert.equal(mismatched.ok, false);
  assert.equal(mismatched.code, "team_workspace_path_mismatch");

  const legacy = await engine.resolveTeamHireWorkspace({ workspaceId: "ws-legacy" });
  assert.equal(legacy.ok, false);
  assert.equal(legacy.code, "team_workspace_not_registered");
});

test("0.4: verifyWorkspaceProvenance 用 mainDirectory 核对实体路径", async (t) => {
  const dir = tempWorkspace(t);
  const engine = Object.create(ClusterEngine.prototype);
  engine.store = { listCampaigns: () => [] };
  const campaign = {
    id: "c-1",
    workspace: { path: dir },
    nodes: [{ id: "n-1", sessionId: "s-own" }],
  };
  const registry = {
    get: () => ({
      id: "ws-1",
      defaultEnvironmentId: "env-1",
      title: `cluster:${path.basename(dir)}`,
      sessionIds: ["s-own"],
    }),
    environments: { mainDirectory: () => dir },
  };
  const ok = await engine.verifyWorkspaceProvenance(campaign, campaign.nodes[0], "ws-1", dir, registry);
  assert.equal(ok.ok, true);

  const wrongRegistry = {
    get: () => ({
      id: "ws-1",
      defaultEnvironmentId: "env-1",
      title: `cluster:${path.basename(dir)}`,
      sessionIds: ["s-own"],
    }),
    environments: { mainDirectory: () => `${dir}-other` },
  };
  const mismatch = await engine.verifyWorkspaceProvenance(campaign, campaign.nodes[0], "ws-1", dir, wrongRegistry);
  assert.equal(mismatch.ok, false);
  assert.equal(mismatch.reason, "workspace_provenance_mismatch");
});

test("0.4: observeProjectOwnerSchedules 只把 target.kind=session 且指向该会话的 active 任务计入", async () => {
  const schedule = {
    async catalog() {
      return [
        { id: "s-1", status: "active", target: { kind: "session", sessionId: "owner-1" } },
        { id: "s-2", status: "active", target: { kind: "new_once", sessionId: "owner-1" } },
        { id: "s-3", status: "paused", target: { kind: "session", sessionId: "owner-1" } },
        { id: "s-4", status: "active", sessionId: "owner-1" },
        { id: "s-5", status: "active", target: { kind: "session", sessionId: "other" } },
      ];
    },
  };
  const engine = engineWith({ get: (name) => (name === "schedule" ? schedule : null) });
  const out = await engine.observeProjectOwnerSchedules("owner-1");
  assert.deepEqual(out.activeHostScheduleIds, ["s-1"]);
  assert.deepEqual(out.scheduleErrors, []);
});

test("0.4: probeAttachSession 不再探测也已删除的 sessionController.inspect", async () => {
  let inspectCalls = 0;
  const engine = engineWith({
    get(name) {
      if (name === "agents") return null;
      if (name === "sessionController") {
        return {
          inspect() {
            inspectCalls += 1;
            return { agentAvailable: true };
          },
          async resolveAgent() {
            return {
              agent: {
                name: "leader",
                session: { header: { cwd: "/tmp/ac-ws", parentSession: "caller-1", origin: "user" } },
              },
            };
          },
        };
      }
      return null;
    },
  });
  const info = await engine.probeAttachSession("s-1", "caller-1");
  assert.equal(inspectCalls, 0);
  assert.equal(info.exists, true);
  assert.equal(info.cwd, "/tmp/ac-ws");
  assert.equal(info.parentSessionId, "caller-1");
  assert.equal(info.ownedByHost, true);
  assert.ok(info.sources.includes("sessionController.resolveAgent"));
  assert.equal(info.sources.includes("sessionController.inspect"), false);
});
