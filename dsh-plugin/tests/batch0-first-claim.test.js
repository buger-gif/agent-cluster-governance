// Spec 0047 G7：首认领先参数预检、认领后不在当前 step 换装、pre-step 幂等防抖与 unknown allow 稳定。
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { ClusterEngine } from "../lib/engine.js";
import { LedgerStore } from "../lib/ledger.js";
import { TeamRegistry } from "../lib/team.js";
import { createClusterTools } from "../lib/tools.js";
import { createRoleSurfaceCoordinator, applyManagedWhitelistSync, releaseManagedWhitelistForAgent } from "../lib/role-surface.js";
import { MANAGED_ROLE_ALLOW_CANDIDATES } from "../lib/role-tool-profile.js";
import { MODEL_CATALOG, makeRunner, withTempDir } from "./fake-runner.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));

function makeRealHarness({ activated = null } = {}) {
  const tmp = withTempDir("ac-b0-first-claim-");
  const ws = join(tmp.dir, "ws");
  mkdirSync(ws, { recursive: true });
  const agents = new Map();
  const headers = new Map();
  for (const id of ["root-a"]) {
    const header = { id, cwd: ws };
    headers.set(id, header);
    agents.set(id, { id, sessionId: id, name: id, status: "idle", session: { id, header }, steer: async () => {}, followup: async () => {} });
  }
  const runner = makeRunner({});
  runner.teams = new TeamRegistry({ maxTeamSize: 8, cancelMember: async () => ({ canceled: true }) });
  const services = {
    agents: { get: (id) => agents.get(id) || null },
    sessions: { get: (id) => (headers.has(id) ? { id, header: headers.get(id) } : null) },
    sessionController: { resolveAgent: async (id) => (agents.get(id) ? { agent: agents.get(id) } : null) },
    workspaceRegistry: { list: async () => [] },
  };
  const ctx = { get: (name) => services[name] || null };
  const engine = new ClusterEngine(ctx, {
    store: new LedgerStore(tmp.dir), runner, config: { modelCatalog: MODEL_CATALOG }, logger: () => {},
  });
  const started = engine.init();
  return started.then(() => {
    const calls = [];
    const taskTool = createClusterTools({
      engine, version: "test",
      onProjectOwnerSessionActivated: (sessionId) => { calls.push(sessionId); if (typeof activated === "function") activated(sessionId); },
    }).find((tool) => tool.name === "cluster_task");
    const call = (args) => taskTool.execute(args, { agent: { id: "root-a", name: "root-a", sessionId: "root-a" } });
    return {
      engine, taskTool, call, calls, ws, tmpDir: tmp.dir,
      close: async () => { try { await engine.dispose?.(); } finally { tmp.cleanup(); } },
    };
  });
}

test("G7 预检：缺 goal 的 plan/start 与缺 doneWhen 的 start 在认领前返回参数错误，不建 primary/campaign", async () => {
  const h = await makeRealHarness();
  try {
    const plan = await h.call({ action: "plan", teamId: "team-missing" });
    assert.equal(plan.ok, false);
    assert.equal(plan.code, "TASK_GOAL_REQUIRED");
    assert.equal(plan.status, 422);
    assert.equal(plan.field, "goal");
    assert.match(plan.text, /field=goal/);
    assert.equal(h.engine.projectOwners.livePrimary(h.ws), null, "缺 goal 的 plan 不认领");
    assert.equal(h.engine.list().length, 0);

    const start = await h.call({ action: "start", goal: "只有目标" });
    assert.equal(start.ok, false);
    assert.equal(start.code, "TASK_DONEWHEN_REQUIRED");
    assert.equal(start.field, "doneWhen");
    assert.equal(h.engine.projectOwners.livePrimary(h.ws), null, "缺 doneWhen 的 start 不认领");
    assert.equal(h.engine.list().length, 0);

    const planNoTeam = await h.call({ action: "plan", goal: "规划目标", doneWhen: "规划回执" });
    assert.equal(planNoTeam.ok, false);
    assert.equal(planNoTeam.code, "TASK_PLAN_TEAM_REQUIRED");
    assert.equal(h.engine.projectOwners.livePrimary(h.ws), null, "缺 teamId 的 plan 不认领");
    assert.equal(h.calls.length, 0, "预检失败不触发任何 activation 回调");
  } finally {
    await h.close();
  }
});

test("G7 无 step 内换装：认领成功只登记待切换，同一步后续 cluster_task 仍命中可用工具", async () => {
  const h = await makeRealHarness();
  try {
    const first = await h.call({ action: "start", goal: "首会话交办一件", doneWhen: "有任务 id 与回执" });
    assert.equal(first.ok, true, JSON.stringify(first));
    assert.equal(first.claimed, true);
    assert.equal(h.calls.length, 1, "认领成功回调一次（index 注入的是 scheduleAfterStep）");
    // 模拟同一 step 内模型再次调用 cluster_task：工具仍可用，不报 UNKNOWN_TOOL
    const second = await h.call({ action: "list" });
    assert.equal(second.ok, true, JSON.stringify(second));
    assert.ok(second.tasks.some((task) => task.taskId === first.taskId));
  } finally {
    await h.close();
  }
});

function makeFakeTools({ unknownWebSearchInitially = false } = {}) {
  const allow = [...new Set([...MANAGED_ROLE_ALLOW_CANDIDATES.projectOwner])];
  const inherited = new Map();
  for (const name of allow) inherited.set(name, { name, description: name });
  for (const name of ["plugin_manager", "cordis_inspect", "workflow", "get_goal", "create_goal", "update_goal", "schedule_create", "schedule_edit", "schedule_list", "schedule_view", "ask_user_question", "workspace_open", "subagent_fork", "run_code"]) {
    inherited.set(name, { name, description: name });
  }
  inherited.set("cluster_task", {
    name: "cluster_task", description: "base",
    parameters: {
      type: "object", additionalProperties: false,
      properties: {
        action: { type: "string", enum: ["plan", "start", "next", "complete", "report", "view", "list", "stop"], description: "all" },
        goal: { type: "string" }, doneWhen: { type: "string" }, model: { type: "string" }, boundary: { type: "object" },
        teamId: { type: "string" }, planId: { type: "string" }, items: { type: "array" }, schedule: { type: "object" },
        gates: { type: "array" }, workspaceId: { type: "string" }, objective: { type: "string" }, reason: { type: "string" },
        writeScope: {}, expiresAt: { type: "string" }, sponsor: { type: "string" }, taskId: { type: "string", description: "all task" },
        claimId: { type: "string" }, itemId: { type: "string" }, result: { type: "string" }, summary: { type: "string" },
        evidence: { type: "string", description: "all evidence" }, changedFiles: { type: "array" }, kind: { type: "string", description: "all kind" },
        text: { type: "string", description: "all text" }, metric: { type: "object" }, key: { type: "string" }, label: { type: "string" },
        value: {}, unit: { type: "string" }, asOf: { type: "string" }, northStar: {}, funnel: {}, limit: { type: "integer" },
        sinceSeq: { type: "integer" }, status: { type: "string" },
      },
    },
  });
  const known = new Set(inherited.keys());
  if (unknownWebSearchInitially) known.delete("web_search");
  const own = new Map();
  const layers = [];
  const guards = [];
  let restrictCalls = 0;
  let registerCalls = 0;
  const tools = {
    restrict(filter) {
      restrictCalls += 1;
      const unknown = [...(filter?.allow || []), ...(filter?.deny || [])].filter((name) => !known.has(name));
      if (unknown.length) {
        throw new Error(`tools.restrict() names unknown global tool${unknown.length > 1 ? "s" : ""} ${unknown.map((n) => `"${n}"`).join(", ")}; known global tools: ${[...known].sort().join(", ") || "(none)"}`);
      }
      const layer = { allow: filter?.allow ? new Set(filter.allow) : null, deny: new Set(filter?.deny || []) };
      layers.push(layer);
      let active = true;
      return () => { if (!active) return; active = false; const i = layers.indexOf(layer); if (i >= 0) layers.splice(i, 1); };
    },
    register(definition) {
      registerCalls += 1;
      if (own.has(definition.name)) throw new Error(`duplicate own tool: ${definition.name}`);
      own.set(definition.name, definition);
      return () => { if (own.get(definition.name) === definition) own.delete(definition.name); };
    },
    guard(fn) {
      guards.push(fn);
      return () => { const i = guards.indexOf(fn); if (i >= 0) guards.splice(i, 1); };
    },
    get(name) {
      if (own.has(name)) return own.get(name);
      if (!inherited.has(name)) return undefined;
      for (const layer of layers) {
        if (layer.deny.has(name)) return undefined;
        if (layer.allow && !layer.allow.has(name)) return undefined;
      }
      return inherited.get(name);
    },
    getAll() {
      return [...new Set([...inherited.keys(), ...own.keys()])].filter((name) => this.get(name) !== undefined).map((name) => ({ name }));
    },
    _state: { known },
    _stats: () => ({ restrictCalls, registerCalls, guards: guards.length, layers: layers.length, own: own.size }),
    _layers: layers,
  };
  const sp = {
    contexts: new Map(),
    context(spec) {
      if (sp.contexts.has(spec.name)) throw new Error(`duplicate context: ${spec.name}`);
      sp.contexts.set(spec.name, spec);
      return () => { if (sp.contexts.get(spec.name) === spec) sp.contexts.delete(spec.name); };
    },
    suppressRuntimeContext() { return () => {}; },
  };
  return { tools, sp };
}

function makeFakeCoordinator({ unknownWebSearchInitially = false } = {}) {
  const { tools, sp } = makeFakeTools({ unknownWebSearchInitially });
  const sessionId = "root-owner-1";
  const state = { snapshot: { workspaces: {} } };
  const agent = {
    id: sessionId,
    session: { id: sessionId, header: { id: sessionId, cwd: "/tmp/ws-b0-claim" } },
    ctx: { tools, systemPrompt: sp, get(name) { return name === "tools" ? tools : name === "systemPrompt" ? sp : null; } },
  };
  const agents = { get: (id) => (id === sessionId ? agent : null), list: () => [agent] };
  const engine = {
    tempWorkspaceSessions: { list: () => [] },
    projectOwners: {
      snapshot: () => state.snapshot,
      livePrimary: () => null,
      toJSON: () => state.snapshot,
    },
    isActiveProjectOwnerSession: () => false,
    teamForLeaderSession: () => null,
    teamList: () => [],
    runner: { sessionRole: () => null, teams: { isManagedSession: () => false } },
  };
  const ctx = { get: (name) => (name === "agents" ? agents : null) };
  const coordinator = createRoleSurfaceCoordinator({ ctx, engine, logger: () => {}, now: () => new Date("2026-12-24T00:00:00.000Z") });
  return { coordinator, agent, tools, engine, state, sessionId };
}

test("G7 防抖：同画像连续 30 次 beforeStep 不释放重装；unknown allow 过滤结果稳定复用", () => {
  const { coordinator, agent, tools, state, sessionId } = makeFakeCoordinator({ unknownWebSearchInitially: true });
  // 认领主：名册出现 active primary，首步由协调器安装 Owner 面
  state.snapshot = { workspaces: { "/tmp/ws-b0-claim": { primary: { sessionId, state: "active" } } } };
  const firstStep = coordinator.beforeStep(agent);
  assert.equal(firstStep.ok, true);
  assert.equal(firstStep.active, true);
  const first = coordinator.syncAgent(agent);
  assert.equal(first.ok, true, JSON.stringify(first));
  assert.ok(Array.isArray(first.appliedAllow));
  assert.equal(first.appliedAllow.includes("web_search"), false, "宿主明确报 unknown 的 web_search 被过滤");
  assert.equal(first.ignored.includes("web_search"), true);
  const stats = tools._stats();
  assert.equal(stats.layers >= 1, true);

  // 宿主后来认识 web_search：已稳定过滤结果不再来回加回，也不重装
  tools._state.known.add("web_search");
  for (let i = 0; i < 30; i += 1) {
    const step = coordinator.beforeStep(agent);
    assert.equal(step.ok, true);
    assert.equal(step.reject, false);
    assert.equal(step.degraded, undefined);
  }
  const after = tools._stats();
  assert.equal(after.restrictCalls, stats.restrictCalls, "30 次 pre-step 不重调 restrict");
  assert.equal(after.registerCalls, stats.registerCalls, "30 次 pre-step 不重注册 own cluster_task");
  assert.equal(after.guards, stats.guards, "30 次 pre-step 不叠 guard");
  const stable = coordinator.syncAgent(agent);
  assert.equal(stable.changed, false);
  assert.equal(stable.appliedAllow.includes("web_search"), false, "稳定记录保留实际过滤集合");
  const latestLayer = tools._layers[tools._layers.length - 1];
  assert.equal(latestLayer.allow.has("web_search"), false, "applied allow 不因工具变 known 回来回缩");
  assert.equal(latestLayer.allow.has("bash"), true);

  // 释放后重装同一画像仍复用稳定过滤集合（不会尝试把 web_search 加回）
  releaseManagedWhitelistForAgent(agent);
  const reinstallStats = tools._stats();
  const reinstalledStep = coordinator.beforeStep(agent);
  assert.equal(reinstalledStep.ok, true);
  const again = coordinator.syncAgent(agent);
  assert.equal(again.ok, true);
  assert.equal(again.appliedAllow.includes("web_search"), false);
  assert.equal(again.ignored.includes("web_search"), true);
  assert.equal(tools._stats().restrictCalls, reinstallStats.restrictCalls + 1, "重装只用缓存过滤集合 restrict 一次");
  releaseManagedWhitelistForAgent(agent);
  coordinator.dispose();
});

test("G7 无步内换装：scheduleAfterStep 只记待切换，当前 step 可见 own cluster_task 不被摘掉；下一 pre-step 自然切 Owner", () => {
  const { coordinator, agent, tools, state, sessionId } = makeFakeCoordinator();
  // 初始空工作区 → preOwner 画像（仅 plan/start 窄 cluster_task）
  const pre = coordinator.beforeStep(agent);
  assert.equal(pre.ok, true);
  assert.deepEqual(tools.get("cluster_task").parameters.properties.action.enum, ["plan", "start"]);
  const statsBefore = tools._stats();

  // 模拟认领完成：名册出现 active primary；工具层只登记 scheduleAfterStep，不释放/重装
  state.snapshot = { workspaces: { "/tmp/ws-b0-claim": { primary: { sessionId, state: "active" } } } };
  const scheduled = coordinator.scheduleAfterStep(sessionId);
  assert.equal(scheduled.scheduled, true);
  assert.equal(tools.get("cluster_task") !== undefined, true, "当前 step 工具仍可见");
  assert.deepEqual(tools.get("cluster_task").parameters.properties.action.enum, ["plan", "start"], "当前 step 不被步内换装");
  assert.equal(tools._stats().restrictCalls, statsBefore.restrictCalls, "scheduleAfterStep 不触发 restrict");
  assert.equal(tools._stats().registerCalls, statsBefore.registerCalls, "scheduleAfterStep 不触发 register");
  // 同一 step 第二次查询/调用仍命中工具
  assert.equal(tools.get("cluster_task") !== undefined, true);

  // 下一 pre-step 才切换到 Owner 完整 6 动作
  const next = coordinator.beforeStep(agent);
  assert.equal(next.ok, true);
  assert.equal(next.active, true);
  assert.deepEqual(tools.get("cluster_task").parameters.properties.action.enum, ["plan", "start", "list", "view", "report", "stop", "resume"]);
  assert.equal(tools._stats().own, 1, "切换后 own 层不重复残留");
  coordinator.dispose();
});


test("G7 换画像失败回退：owner 新层安装失败时恢复健康旧层，不卸掉旧层后裸奔", () => {
  const { coordinator, agent, tools, state, sessionId } = makeFakeCoordinator();
  // 初始空工作区 → preOwner 旧层（deny 治理工具 + own plan/start 窄 cluster_task）
  const pre = coordinator.beforeStep(agent);
  assert.equal(pre.ok, true);
  assert.deepEqual(tools.get("cluster_task").parameters.properties.action.enum, ["plan", "start"]);
  const before = tools._stats();
  assert.equal(before.layers, 1);

  // 换成 Owner 后新层 restrict({allow}) 模拟失败
  const rawRestrict = tools.restrict.bind(tools);
  tools.restrict = (filter) => {
    if (filter && Array.isArray(filter.allow)) throw new Error("simulated allow restrict failure");
    return rawRestrict(filter);
  };
  state.snapshot = { workspaces: { "/tmp/ws-b0-claim": { primary: { sessionId, state: "active" } } } };
  const failed = coordinator.beforeStep(agent);
  assert.equal(failed.ok, true, "surface 安装失败不 reject 回合");
  assert.equal(failed.degraded, true);
  // 旧 preOwner 层被恢复：仍能看到 own 窄 cluster_task，restrict 层仍只剩 1 层（不叠 emergency deny）
  assert.equal(tools.get("cluster_task") !== undefined, true);
  assert.deepEqual(tools.get("cluster_task").parameters.properties.action.enum, ["plan", "start"]);
  assert.equal(tools._stats().layers, 1, "旧层恢复后不裸奔也不叠兜底 deny");
  assert.equal(tools._stats().own, 1);
  const syncReceipt = coordinator.syncAgent(agent);
  // 下一次仍尝试切 Owner（画像已变），失败回执带恢复标记
  assert.equal(syncReceipt.ok, false);
  assert.equal(syncReceipt.restoredPreviousProfile, "preOwner");
  coordinator.dispose();
});

test("index 接线：首认领回调是 scheduleAfterStep；agent/created 与 subagent/start 都装 Owner 原生只读面", () => {
  const source = readFileSync(path.join(HERE, "../lib/index.js"), "utf8");
  assert.match(source, /onProjectOwnerSessionActivated: \(sessionId\) => projectOwnerGoalPolicy\.scheduleAfterStep\(sessionId\)/);
  assert.doesNotMatch(source, /onProjectOwnerSessionActivated: \(sessionId\) => projectOwnerGoalPolicy\.installBySession\(sessionId\)/);
  assert.match(source, /projectOwnerGoalPolicy\.installOwnerSubagentSession\(childId, \{ provider:/);
  assert.match(source, /projectOwnerGoalPolicy\.onAgentCreated\(agent\)/);
  assert.match(source, /prepareReservedNodeSurface\?\.\(agent\)/, "runner 预留节点应在 agent/created 阶段先裁剪");
});
