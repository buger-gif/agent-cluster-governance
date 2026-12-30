/**
 * index-wiring.test.js — 装配层（lib/index.js）的假 ctx 单测。
 *
 * 这些测试不启动真实插件、不装插件、不监听端口、不操作 git：
 * 用假 ctx 记录 effect/on/inject/tools/commands/webServer/subagents 的注册，
 * 用假 engine/runner/server/manuals 验证生命周期、就绪闸门与配置解析。
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import {
  DEFAULT_CONFIG,
  GUARDED_ENGINE_METHODS,
  PluginNotReadyError,
  RUNTIME_CONFIG_KEYS,
  apply,
  cleanupInstalledSkill,
  createRuntime,
  disposeRuntime,
  installSkill,
  installSkills,
  resolveConfig,
  resolveStateDir,
  runtimeReadiness,
  skillPaths,
  withReadinessGuard,
} from "../lib/index.js";

const INTERNAL = new URL("../lib/index.js", import.meta.url);

function tempDir(prefix = "ac-index-") {
  return mkdtempSync(path.join(tmpdir(), prefix));
}

function makeCtx() {
  const state = {
    log: [],
    disposers: [],
    effectRuns: 0,
    injections: [],
    tools: [],
    commands: [],
    providers: [],
    routes: [],
    injectionHandlers: [],
    eventHandlers: {},
    toolDisposers: 0,
    commandDisposers: 0,
    providerDisposers: 0,
    routeDisposers: 0,
    injectionOff: 0,
  };
  const ctx = {
    logger: { info: (message) => state.log.push(message) },
    effect(fn) {
      state.effectRuns += 1;
      const cleanup = fn();
      state.disposers.push(typeof cleanup === "function" ? cleanup : () => {});
      return cleanup;
    },
    inject(names, callback) {
      state.injections.push(names.slice());
      // 模拟真实 DSH：inject 回调拿到的是子上下文，不能在子上下文监听根事件。
      const child = Object.create(ctx);
      child.on = () => {
        throw new Error("scoped ctx cannot listen to root events");
      };
      callback(child);
    },
    on(event, handler) {
      if (event === "webserver/index-inject") state.injectionHandlers.push(handler);
      (state.eventHandlers[event] = state.eventHandlers[event] || []).push(handler);
      return () => {
        state.injectionHandlers = state.injectionHandlers.filter((item) => item !== handler);
        if (state.eventHandlers[event]) {
          state.eventHandlers[event] = state.eventHandlers[event].filter((item) => item !== handler);
        }
        state.injectionOff += 1;
      };
    },
    get() {
      return undefined;
    },
    tools: {
      register(definition) {
        state.tools.push(definition);
        return () => {
          state.toolDisposers += 1;
        };
      },
    },
    commands: {
      register(command) {
        state.commands.push(command);
        return () => {
          state.commandDisposers += 1;
        };
      },
    },
    webServer: {
      register(route) {
        state.routes.push(route);
        return () => {
          state.routeDisposers += 1;
        };
      },
    },
    subagents: {
      registerProvider(provider) {
        state.providers.push(provider);
        return () => {
          state.providerDisposers += 1;
        };
      },
    },
  };
  return { ctx, state };
}

function makeEngine(overrides = {}) {
  return {
    catalog: [],
    quarantined: false,
    readOnly: false,
    quarantine: null,
    initCalls: 0,
    refreshCalls: 0,
    async init() {
      this.initCalls += 1;
    },
    async refreshCatalog() {
      this.refreshCalls += 1;
      this.catalog = [{ id: "model-a" }];
    },
    list() {
      return [{ id: "c1", status: "running" }];
    },
    get(id) {
      return { id, status: "running" };
    },
    startCampaign() {
      return { ok: true, campaign: { id: "c1" } };
    },
    addConstraints() {
      return { ok: true };
    },
    addEvent() {
      return { ok: true };
    },
    approve() {
      return { ok: true };
    },
    ...overrides,
  };
}

function makeRunner() {
  return {
    started: 0,
    disposed: 0,
    start() {
      this.started += 1;
    },
    dispose() {
      this.disposed += 1;
    },
  };
}

function makeManuals() {
  return {
    disposed: 0,
    init() {},
    dispose() {
      this.disposed += 1;
    },
  };
}

function makeServer() {
  return {
    path: "/plugins/agent-cluster",
    disposed: 0,
    handled: 0,
    injectionRows() {
      return [{ id: "row-1" }];
    },
    async handle() {
      this.handled += 1;
      return "handled";
    },
    dispose() {
      this.disposed += 1;
    },
  };
}

function runtimeDeps(overrides = {}) {
  const dir = overrides.dir || tempDir();
  const home = overrides.home || dir;
  return {
    dir,
    home,
    deps: {
      engine: makeEngine(),
      runner: makeRunner(),
      manuals: makeManuals(),
      server: makeServer(),
      skipSkill: true,
      home,
      ...overrides.deps,
    },
  };
}

// ---------------------------------------------------------------------------
// 配置解析
// ---------------------------------------------------------------------------

test("config: 默认值（strictEnvelope 开启、instanceId=default、容量/监管/重试默认）", () => {
  const config = resolveConfig({}, {});
  assert.equal(config.instanceId, "default");
  assert.equal(config.strictEnvelope, true);
  assert.equal(config.nodeTimeoutMs, DEFAULT_CONFIG.nodeTimeoutMs);
  assert.equal(config.capacity.effectiveK, 10);
  assert.equal(config.queueTimeoutMs, 10 * 60 * 1000);
  assert.equal(config.supervisorIntervalMs, 60_000);
  assert.equal(config.supervisorBusyNudgeMs, 300_000, "在岗提醒默认 5 分钟");
  assert.equal(resolveConfig({ supervisorBusyNudgeMs: 15000 }, {}).supervisorBusyNudgeMs, 15000, "可调小做压缩时间长跑");
  assert.throws(() => resolveConfig({ supervisorBusyNudgeMs: 500 }, {}), /supervisorBusyNudgeMs/);
  assert.equal(config.supervisorAutoStart, true);
  assert.equal(config.reportMaxAttempts, 3);
  assert.equal(config.teamWatchTimeoutMs, 60 * 60 * 1000, "常驻交办初始等待默认 60 分钟");
  assert.equal(config.teamFollowUpTimeoutMs, 10 * 60 * 1000, "常驻交办追等默认 10 分钟");
  assert.equal(resolveConfig({ teamWatchTimeoutMs: 900000, teamFollowUpTimeoutMs: 120000 }, {}).teamFollowUpTimeoutMs, 120000,
    "常驻交办等待可通过 config 有界调参");
  assert.equal(config.subagentProvider, "agent-cluster");
  assert.equal(config.routePath, "/plugins/agent-cluster");
  assert.ok(Object.isFrozen(config));
  assert.ok(Object.isFrozen(config.capacity));
  assert.ok(Object.isFrozen(config.policy));
  assert.ok(RUNTIME_CONFIG_KEYS.includes("strictEnvelope"));
  assert.ok(RUNTIME_CONFIG_KEYS.includes("capacity"));
  assert.ok(RUNTIME_CONFIG_KEYS.includes("teamWatchTimeoutMs"));
  assert.ok(RUNTIME_CONFIG_KEYS.includes("teamFollowUpTimeoutMs"));
  assert.ok(RUNTIME_CONFIG_KEYS.length >= 15);
});

test("config: instanceId 优先级 config > env > default，非法值 fail-closed", () => {
  assert.equal(resolveConfig({ instanceId: "cfg-inst" }, { DSH_AGENT_CLUSTER_INSTANCE: "env-inst" }).instanceId, "cfg-inst");
  assert.equal(resolveConfig({}, { DSH_AGENT_CLUSTER_INSTANCE: "env-inst" }).instanceId, "env-inst");
  assert.equal(resolveConfig({ instanceId: "   " }, { DSH_AGENT_CLUSTER_INSTANCE: "env-inst" }).instanceId, "env-inst");
  assert.equal(resolveConfig({}, {}).instanceId, "default");
  assert.throws(() => resolveConfig({ instanceId: "../escape" }, {}), (error) => error.code === "invalid_config");
  assert.throws(() => resolveConfig({}, { DSH_AGENT_CLUSTER_INSTANCE: "bad/name" }), (error) => error.code === "invalid_config");
});

test("config: 超范围/未知键/非法 routePath 一律拒绝，不静默降级", () => {
  assert.throws(() => resolveConfig({ strictEnvelope: "yes" }, {}), /strictEnvelope/);
  assert.throws(() => resolveConfig({ routePath: "relative" }, {}), /routePath/);
  assert.throws(() => resolveConfig({ routePath: "/a/../b" }, {}), /routePath/);
  assert.throws(() => resolveConfig({ capacity: { effectiveK: 0 } }, {}), /effectiveK/);
  assert.throws(() => resolveConfig({ capacity: { effectiveK: 2.5 } }, {}), /effectiveK/);
  assert.throws(() => resolveConfig({ supervisorIntervalMs: 1000 }, {}), /supervisorIntervalMs/);
  assert.throws(() => resolveConfig({ reportMaxAttempts: 0 }, {}), /reportMaxAttempts/);
  assert.throws(() => resolveConfig({ teamWatchTimeoutMs: 0 }, {}), /teamWatchTimeoutMs/);
  assert.throws(() => resolveConfig({ teamFollowUpTimeoutMs: 1.5 }, {}), /teamFollowUpTimeoutMs/);
  assert.throws(() => resolveConfig({ teamWatchTimeoutMs: 24 * 60 * 60 * 1000 + 1 }, {}), /teamWatchTimeoutMs/);
  assert.throws(() => resolveConfig({ nodeTimeoutMs: 1 }, {}), /nodeTimeoutMs/);
  assert.throws(() => resolveConfig({ policy: { maxParallel: 0 } }, {}), /policy.maxParallel/);
  assert.throws(() => resolveConfig({ unknownKey: true }, {}), /未知配置项/);
  assert.throws(() => resolveConfig("nope", {}), /config/);
});

test("config: 旧版别名与嵌套 supervisor 透传，stateDir 解析优先显式值", () => {
  const config = resolveConfig({
    maxActiveSessions: 6,
    effectiveK: 5,
    supervisor: { intervalMs: 120_000, autoStart: false, maxAttempts: 9 },
  }, {});
  assert.equal(config.maxActiveSessions, 6);
  assert.equal(config.effectiveK, 5);
  assert.deepEqual(config.supervisor, { intervalMs: 120_000, autoStart: false, maxAttempts: 9 });
  assert.equal(resolveStateDir({ stateDir: "/tmp/explicit" }, {}), "/tmp/explicit");
  assert.equal(resolveStateDir({}, { DSH_HOME: "/tmp/home" }), path.join("/tmp/home", "storages", "agent-cluster"));
});

// ---------------------------------------------------------------------------
// 注册面
// ---------------------------------------------------------------------------

test("apply: 只注册 5 个公开工具（无旧 cluster_*、无 /cluster 命令）、webServer 路由与 subagents，且不建监听端口", async () => {
  const { ctx, state } = makeCtx();
  const { dir, deps } = runtimeDeps();
  const ready = apply(ctx, { stateDir: dir }, deps);
  const runtime = ready.runtime;
  assert.equal(runtime.config.stateDir, dir);
  await ready;

  assert.deepEqual(state.tools.map((tool) => tool.name).sort(), ["cluster_peer_send", "cluster_peers", "cluster_task", "cluster_team", "cluster_user_action"]);
  assert.equal(state.commands.length, 0, "旧 /cluster 命令不再注册");
  assert.equal(state.routes.length, 1);
  assert.equal(state.routes[0].kind, "prefix");
  assert.equal(state.routes[0].path, "/plugins/agent-cluster");
  assert.equal(typeof state.routes[0].handler, "function");
  assert.equal(state.providers.length, 1);
  assert.deepEqual(state.injections.map((names) => names[0]).sort(), ["llm", "subagents", "tools", "webServer"]);

  const source = readFileSync(INTERNAL, "utf8");
  assert.doesNotMatch(source, /\.listen\s*\(/);
  assert.doesNotMatch(source, /createServer\s*\(/);
  assert.doesNotMatch(source, /from "node:http"/);
  assert.doesNotMatch(source, /from "node:https"/);
  assert.doesNotMatch(source, /from "node:net"/);

  await state.disposers[0]();
});

test("apply: 面板 index 注入与路由 handler 都等 ready", async () => {
  const { ctx, state } = makeCtx();
  let releaseInit;
  let initPromise;
  const engine = makeEngine({
    init() {
      this.initCalls += 1;
      initPromise = new Promise((resolve) => {
        releaseInit = resolve;
      });
      return initPromise;
    },
  });
  const server = makeServer();
  const ready = apply(ctx, {}, { engine, runner: makeRunner(), manuals: makeManuals(), server, skipSkill: true, home: tempDir() });
  assert.equal(state.injectionHandlers.length, 1);
  const table = [];
  state.injectionHandlers[0](table);
  assert.deepEqual(table, [{ id: "row-1" }]);

  let settled = false;
  const handlerPromise = Promise.resolve(state.routes[0].handler({}, {})).then((value) => {
    settled = true;
    return value;
  });
  await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal(settled, false, "ready 前 handler 必须挂起");
  releaseInit();
  await ready;
  await handlerPromise;
  assert.equal(settled, true);
  assert.equal(server.handled, 1);
  await state.disposers[0]();
});

test("provider: DSH 0.4 SubagentProvider 契约（无 outputSchema 与 prepareContinuable 旧字段）", async () => {
  const { ctx, state } = makeCtx();
  const { dir, deps } = runtimeDeps();
  const ready = apply(ctx, { stateDir: dir }, deps);
  await ready;
  const provider = state.providers[0];
  assert.equal(provider.name, "agent-cluster");
  assert.equal(provider.inheritsParentContext, false);
  assert.equal(provider.continuable, true);
  assert.deepEqual(provider.capabilities, {
    agentOptions: true,
    agentPreset: false,
    depthLimit: true,
  });
  assert.equal(provider.prepareContinuable, undefined);
  assert.equal(typeof provider.start, "undefined");
  await state.disposers[0]();
});

// ---------------------------------------------------------------------------
// 就绪闸门 / init 失败 / quarantine
// ---------------------------------------------------------------------------

test("readiness: init 失败仍注册读路由，写工具/命令返回 503 且不静默空态", async () => {
  const { ctx, state } = makeCtx();
  const engine = makeEngine({
    async init() {
      this.initCalls += 1;
      const error = new Error("legacy ledger 链断裂");
      error.code = "ledger_corrupt";
      throw error;
    },
  });
  const { dir, deps } = runtimeDeps();
  const ready = apply(ctx, { stateDir: dir }, { ...deps, engine });
  const runtime = ready.runtime;
  await ready;
  assert.equal(runtime.initError?.code, "ledger_corrupt");
  assert.equal(engine.initCalls, 1);
  assert.equal(state.routes.length, 1, "init 失败仍注册面板路由（读接口）");
  assert.equal(state.commands.length, 0);
  assert.equal(state.tools.length, 5);

  const tool = state.tools.find((item) => item.name === "cluster_task");
  // 0007：写工具不再把宿主错误直接抛给 agent，而是返回结构化失败（code/status/fixHints）。
  const denied = await tool.execute({ action: "start", goal: "做点事", doneWhen: "有证据" }, { agent: { id: "s1", cwd: dir } });
  assert.equal(denied.ok, false, "未就绪时必须返回失败结构，而不是抛错");
  assert.equal(denied.code, "instance_not_ready");
  assert.equal(denied.status, 503);
  assert.equal(typeof denied.fixHints, "object");
  // 读方法不过闸门。
  assert.deepEqual(runtime.guardedEngine.list(), [{ id: "c1", status: "running" }]);
  assert.equal(runtime.guardedEngine.get("c1").id, "c1");
  await state.disposers[0]();
});

test("readiness: quarantine 时写操作 423，读方法可用，面板路由存在", async () => {
  const engine = makeEngine({
    quarantined: true,
    readOnly: true,
    quarantine: { code: "ledger_corrupt", detail: "hash mismatch" },
  });
  const { dir, deps } = runtimeDeps({ deps: { engine } });
  const { ctx, state } = makeCtx();
  const ready = apply(ctx, { stateDir: dir }, deps);
  await ready;
  const runtime = ready.runtime;
  const status = runtimeReadiness(runtime);
  assert.equal(status.ok, false);
  assert.equal(status.code, "ledger_corrupt");
  assert.equal(status.status, 423);
  assert.throws(
    () => runtime.guardedEngine.startCampaign({}),
    (error) => error instanceof PluginNotReadyError && error.code === "ledger_corrupt" && error.status === 423,
  );
  assert.deepEqual(runtime.guardedEngine.list(), [{ id: "c1", status: "running" }]);
  assert.equal(state.routes.length, 1);
  await state.disposers[0]();
});

test("readiness: 初始化中写操作 503 instance_initializing，init 完成后放行", async () => {
  const { ctx } = makeCtx();
  let releaseInit;
  const engine = makeEngine({
    init() {
      this.initCalls += 1;
      return new Promise((resolve) => {
        releaseInit = resolve;
      });
    },
  });
  const { dir, deps } = runtimeDeps();
  const runtime = createRuntime({ ctx, config: { stateDir: dir }, deps: { ...deps, engine } });
  assert.throws(
    () => runtime.guardedEngine.startCampaign({}),
    (error) => error.code === "instance_initializing" && error.status === 503,
  );
  releaseInit();
  await runtime.ready;
  assert.deepEqual(runtime.guardedEngine.startCampaign({}), { ok: true, campaign: { id: "c1" } });
  await disposeRuntime(runtime);
});

test("readiness: 卸载后写操作 503 plugin_disposed，dispose 幂等", async () => {
  const { ctx } = makeCtx();
  const engine = makeEngine();
  const { dir, deps } = runtimeDeps({ deps: { engine } });
  const runtime = createRuntime({ ctx, config: { stateDir: dir }, deps });
  await runtime.ready;
  await disposeRuntime(runtime);
  assert.throws(
    () => runtime.guardedEngine.startCampaign({}),
    (error) => error.code === "plugin_disposed" && error.status === 503,
  );
  await disposeRuntime(runtime);
  assert.equal(runtime.disposeResult.order.filter((step) => step === "engine").length, 1);
});

test("guarded proxy: 未列入写名单的方法（exportCampaign/refreshCatalog 等）不被误拦", () => {
  const engine = makeEngine({ exportCampaign: () => ({ ok: true }) });
  const guarded = withReadinessGuard(engine, () => ({ ok: false, code: "read_only", status: 423 }));
  assert.deepEqual(guarded.exportCampaign(), { ok: true });
  assert.equal(GUARDED_ENGINE_METHODS.includes("exportCampaign"), false);
  assert.equal(GUARDED_ENGINE_METHODS.includes("startCampaign"), true);
});

test("W41 影子观测：根 ctx 的 subagent/start|end 交给 engine.observeSubagent，异常被吞并记日志", async () => {
  const calls = [];
  const engine = makeEngine({
    observeSubagent(info, phase, parent) {
      calls.push({ phase, subagentId: info?.subagentId, parentSessionId: parent?.sessionId ?? null });
      if (calls.length === 1) throw new Error("boom");
    },
  });
  const { dir, deps } = runtimeDeps({ deps: { engine } });
  const { ctx, state } = makeCtx();
  const ready = apply(ctx, { stateDir: dir }, deps);
  await ready;
  const start = state.eventHandlers["subagent/start"] || [];
  const end = state.eventHandlers["subagent/end"] || [];
  assert.equal(start.length, 1, "根 ctx 必须监听 subagent/start");
  assert.equal(end.length, 1, "根 ctx 必须监听 subagent/end");
  assert.doesNotThrow(() => start[0]({ subagentId: "sub-1" }, { sessionId: "sess-parent" }));
  assert.doesNotThrow(() => end[0]({ subagentId: "sub-1" }, { sessionId: "sess-parent" }));
  assert.deepEqual(calls, [
    { phase: "start", subagentId: "sub-1", parentSessionId: "sess-parent" },
    { phase: "end", subagentId: "sub-1", parentSessionId: "sess-parent" },
  ]);
  assert.ok(
    state.log.some((line) => String(line).includes("影子子代理观测失败（start）")),
    "observeSubagent 抛错只能记日志，不能回灌宿主",
  );
  await disposeRuntime(ready.runtime);
});

// ---------------------------------------------------------------------------
// 卸载
// ---------------------------------------------------------------------------

test("dispose: 顺序 projectOwnerGoalPolicy → engine → runner → nativeSubagents → server → manuals → skill，且全部只调用一次", async () => {
  const calls = [];
  const engine = makeEngine({
    dispose() {
      calls.push("engine");
    },
  });
  const runner = makeRunner();
  runner.dispose = () => {
    calls.push("runner");
  };
  const server = makeServer();
  server.dispose = () => {
    calls.push("server");
  };
  const manuals = makeManuals();
  manuals.dispose = () => {
    calls.push("manuals");
  };
  const { ctx, state } = makeCtx();
  const ready = apply(ctx, { stateDir: tempDir() }, { engine, runner, server, manuals, skipSkill: true, home: tempDir() });
  const runtime = ready.runtime;
  await ready;
  // 0044 起不再挂载跨工作区旧工具与 /cluster 命令，对应两个 effect 已删除。
  assert.equal(state.effectRuns, 9);
  const policy = runtime.projectOwnerGoalPolicy;
  assert.equal(typeof policy?.dispose, "function");
  const originalPolicyDispose = policy.dispose.bind(policy);
  const policyDisposeCalls = [];
  policy.dispose = () => {
    policyDisposeCalls.push("projectOwnerGoalPolicy");
    return originalPolicyDispose();
  };
  const first = await state.disposers[0]();
  assert.deepEqual(policyDisposeCalls, ["projectOwnerGoalPolicy"], "policy must be disposed before the rest of the runtime");
  assert.deepEqual(calls, ["engine", "runner", "server", "manuals"]);
  assert.deepEqual(first.order, ["projectOwnerGoalPolicy", "engine", "runner", "nativeSubagents", "server", "manuals", "skill"]);
  assert.equal(first.ok, true);
  const second = await state.disposers[0]();
  assert.equal(second, first, "重复 dispose 必须返回同一结果");
  assert.deepEqual(policyDisposeCalls, ["projectOwnerGoalPolicy"]);
  assert.deepEqual(calls, ["engine", "runner", "server", "manuals"]);
  // _清理 skill/手册/模型 inject_：skill step 已执行，手动 disposer 仍可重复调用。
  assert.equal(state.injectionOff >= 0, true);
  assert.equal(runtime.disposed, true);
});

test("dispose: engine.dispose 抛错不阻断后续 disposer；无 dispose 时回退 close()", async () => {
  const calls = [];
  const engine = makeEngine({
    dispose() {
      calls.push("engine");
      const error = new Error("corrupt");
      error.code = "ledger_corrupt";
      throw error;
    },
  });
  const runner = makeRunner();
  runner.dispose = () => calls.push("runner");
  const server = makeServer();
  server.dispose = () => calls.push("server");
  const manuals = makeManuals();
  manuals.dispose = () => calls.push("manuals");
  const { ctx, state } = makeCtx();
  const runtime = createRuntime({
    ctx,
    config: { stateDir: tempDir() },
    deps: { engine, runner, server, manuals, skipSkill: true, home: tempDir() },
  });
  await runtime.ready;
  const result = await disposeRuntime(runtime);
  assert.deepEqual(calls, ["engine", "runner", "server", "manuals"]);
  assert.equal(result.ok, false);
  assert.equal(result.errors[0].step, "engine");
  assert.equal(result.errors[0].code, "ledger_corrupt");

  const closed = [];
  const closeEngine = makeEngine({ close() { closed.push("close"); } });
  const runtime2 = createRuntime({
    ctx,
    config: { stateDir: tempDir() },
    deps: { engine: closeEngine, runner: makeRunner(), manuals: makeManuals(), server: makeServer(), skipSkill: true, home: tempDir() },
  });
  await runtime2.ready;
  const result2 = await disposeRuntime(runtime2);
  assert.deepEqual(closed, ["close"]);
  assert.deepEqual(result2.order, ["projectOwnerGoalPolicy", "engine", "runner", "nativeSubagents", "server", "manuals", "skill"]);
  assert.equal(state.effectRuns, 0, "createRuntime 本身不注册 ctx.effect");
});

test("dispose: init 与卸载竞态不产生未处理拒绝，最终仍释放 engine", async () => {
  let releaseInit;
  const calls = [];
  const engine = makeEngine({
    init() {
      this.initCalls += 1;
      return new Promise((resolve) => {
        releaseInit = resolve;
      });
    },
    dispose() {
      calls.push("dispose");
    },
  });
  const { ctx } = makeCtx();
  const runtime = createRuntime({
    ctx,
    config: { stateDir: tempDir() },
    deps: { engine, runner: makeRunner(), manuals: makeManuals(), server: makeServer(), skipSkill: true, home: tempDir() },
  });
  const disposing = disposeRuntime(runtime);
  releaseInit();
  await runtime.ready;
  await disposing;
  assert.deepEqual(calls, ["dispose"]);
  assert.equal(runtime.initError, null);
});

// ---------------------------------------------------------------------------
// 技能安装/清理
// ---------------------------------------------------------------------------

test("skill: 无归属标记的旧副本先备份再接管（2026-12-15 部署事故）", () => {
  const home = tempDir();
  const stateDir = path.join(home, "state");
  const paths = skillPaths({ home, stateDir });
  mkdirSync(paths.dir, { recursive: true });
  writeFileSync(paths.file, "旧版技能内容", "utf8");
  const result = installSkill({ home, stateDir, instanceId: "ac-w46", applyId: "a1" });
  assert.equal(result.ok, true, result.reason);
  assert.notEqual(readFileSync(paths.file, "utf8"), "旧版技能内容");
  const backups = readdirSync(paths.dir).filter((name) => name.includes(".bak-"));
  assert.equal(backups.length, 1, "接管前必须留备份");
  assert.equal(readFileSync(path.join(paths.dir, backups[0]), "utf8"), "旧版技能内容");
});

test("skill: 安装幂等、可清理；文件被本地修改时卸载保留", async () => {
  const home = tempDir();
  const stateDir = path.join(home, "state");
  const first = installSkill({ home, stateDir, instanceId: "default", applyId: "a1" });
  assert.equal(first.ok, true);
  assert.equal(existsSync(first.path), true);
  const paths = skillPaths({ home, stateDir });
  assert.equal(first.path, paths.file);
  const marker = JSON.parse(readFileSync(paths.marker, "utf8"));
  assert.equal(marker.instanceId, "default");
  assert.equal(marker.applyId, "a1");

  const second = installSkill({ home, stateDir, instanceId: "default", applyId: "a1" });
  assert.equal(second.ok, true);
  assert.equal(second.installed, false);

  // 本地修改后不覆盖、不删除。
  writeFileSync(first.path, "用户自己的修改", "utf8");
  const third = installSkill({ home, stateDir, instanceId: "default", applyId: "a2" });
  assert.equal(third.ok, false);
  assert.match(third.reason, /本地修改/);
  const cleanupModified = cleanupInstalledSkill({ skill: first, stateDir, instanceId: "default", applyId: "a1" });
  assert.equal(cleanupModified.removed, false);
  assert.equal(existsSync(first.path), true);
});

test("skill: HMR 双实例按 applyId 让渡所有权，旧实例卸载不删新实例的技能", async () => {
  const home = tempDir();
  const stateDir = path.join(home, "state");
  const first = installSkill({ home, stateDir, instanceId: "default", applyId: "old" });
  const second = installSkill({ home, stateDir, instanceId: "default", applyId: "new" });
  assert.equal(second.ok, true);
  const oldCleanup = cleanupInstalledSkill({ skill: first, stateDir, instanceId: "default", applyId: "old" });
  assert.equal(oldCleanup.removed, false);
  assert.equal(oldCleanup.reason, "superseded_by_newer_apply");
  assert.equal(existsSync(second.path), true);
  const newCleanup = cleanupInstalledSkill({ skill: second, stateDir, instanceId: "default", applyId: "new" });
  assert.equal(newCleanup.removed, true);
  assert.equal(existsSync(second.path), false);
  assert.equal(existsSync(second.markerPath), false);
});

test("skill: 同源同内容多实例共享 claim，清理顺序任意都只删最后一个", () => {
  for (const installOrder of ["primary-first", "isolated-first"]) {
    for (const cleanupOrder of ["isolated-first", "primary-first"]) {
      const home = tempDir();
      const stateDir = path.join(home, "state");
      const paths = skillPaths({ home, stateDir });
      let primary;
      let isolated;
      if (installOrder === "primary-first") {
        primary = installSkill({ home, stateDir, instanceId: "default", applyId: "primary-apply" });
        isolated = installSkill({ home, stateDir, instanceId: "ac-isolated", applyId: "isolated-apply" });
      } else {
        isolated = installSkill({ home, stateDir, instanceId: "ac-isolated", applyId: "isolated-apply" });
        primary = installSkill({ home, stateDir, instanceId: "default", applyId: "primary-apply" });
      }
      assert.equal(primary.ok, true);
      assert.equal(isolated.ok, true);
      const secondInstalled = installOrder === "primary-first" ? isolated : primary;
      assert.equal(secondInstalled.installed, false, "同源内容无需重写文件");
      const marker = JSON.parse(readFileSync(paths.marker, "utf8"));
      assert.equal(marker.instanceId, installOrder === "primary-first" ? "default" : "ac-isolated",
        "先装的实例保持主归属，后装者登记自己的 claim");
      assert.equal(marker.claims.length, 2);

      const contexts = {
        "default": { skill: primary, instanceId: "default", applyId: "primary-apply" },
        "ac-isolated": { skill: isolated, instanceId: "ac-isolated", applyId: "isolated-apply" },
      };
      const firstId = cleanupOrder === "isolated-first" ? "ac-isolated" : "default";
      const secondId = firstId === "ac-isolated" ? "default" : "ac-isolated";
      const firstCleanup = cleanupInstalledSkill({ ...contexts[firstId], stateDir });
      assert.equal(firstCleanup.removed, false, `${installOrder}/${cleanupOrder}: 还有人用不删`);
      assert.equal(firstCleanup.reason, "shared_by_other_instance");
      assert.equal(existsSync(paths.file), true);
      const afterFirst = JSON.parse(readFileSync(paths.marker, "utf8"));
      assert.equal(afterFirst.claims.length, 1);
      assert.equal(afterFirst.instanceId, secondId, "剩余 claim 接管主归属供只读诊断");
      const secondCleanup = cleanupInstalledSkill({ ...contexts[secondId], stateDir });
      assert.equal(secondCleanup.removed, true, `${installOrder}/${cleanupOrder}: 最后一个才清理`);
      assert.equal(existsSync(paths.file), false);
      assert.equal(existsSync(paths.marker), false);
    }
  }
});

test("skill: 损坏 marker 可自愈；不同旧内容的损坏 marker 先备份再接管", () => {
  const home = tempDir();
  const stateDir = path.join(home, "state");
  const paths = skillPaths({ home, stateDir });
  const first = installSkill({ home, stateDir, instanceId: "default", applyId: "a1" });
  assert.equal(first.ok, true);
  writeFileSync(paths.marker, "{not json", "utf8");
  const repaired = installSkill({ home, stateDir, instanceId: "default", applyId: "a2" });
  assert.equal(repaired.ok, true, "同内容文件可安全重建损坏的归属记录");
  const marker = JSON.parse(readFileSync(paths.marker, "utf8"));
  assert.equal(marker.instanceId, "default");
  assert.equal(marker.applyId, "a2");
  assert.deepEqual(marker.claims.map((claim) => claim.instanceId), ["default"]);
  assert.equal(cleanupInstalledSkill({ skill: repaired, stateDir, instanceId: "default", applyId: "a2" }).removed, true);

  const home2 = tempDir();
  const stateDir2 = path.join(home2, "state");
  const paths2 = skillPaths({ home: home2, stateDir: stateDir2 });
  mkdirSync(paths2.dir, { recursive: true });
  mkdirSync(path.dirname(paths2.marker), { recursive: true });
  writeFileSync(paths2.file, "本地旧副本", "utf8");
  writeFileSync(paths2.marker, "{not json", "utf8");
  const takeover = installSkill({ home: home2, stateDir: stateDir2, instanceId: "default", applyId: "b1" });
  assert.equal(takeover.ok, true);
  const backups = readdirSync(paths2.dir).filter((name) => name.includes(".bak-"));
  assert.equal(backups.length, 1, "损坏 marker 的不同旧内容必须先备份再接管（1 份）");
  assert.equal(readFileSync(path.join(paths2.dir, backups[0]), "utf8"), "本地旧副本");
});

test("skill: 文件缺失重建保留其他 claim；次级 claimant 安全升级且不抹掉共用 claim", () => {
  const sha = (text) => createHash("sha256").update(text).digest("hex");
  const home = tempDir();
  const stateDir = path.join(home, "state");
  const paths = skillPaths({ home, stateDir });
  const primary = installSkill({ home, stateDir, instanceId: "default", applyId: "a1" });
  const isolated = installSkill({ home, stateDir, instanceId: "ac-isolated", applyId: "i1" });
  assert.equal(primary.ok, true);
  assert.equal(isolated.ok, true);
  rmSync(paths.file, { force: true });
  const repaired = installSkill({ home, stateDir, instanceId: "default", applyId: "a2" });
  assert.equal(repaired.ok, true);
  let marker = JSON.parse(readFileSync(paths.marker, "utf8"));
  assert.deepEqual(new Set(marker.claims.map((claim) => claim.instanceId)), new Set(["default", "ac-isolated"]),
    "文件缺失重装不得忘记仍在运行的隔离实例 claim");
  assert.equal(marker.claims.find((claim) => claim.instanceId === "ac-isolated").applyId, "i1");

  // 人为构造“旧版同源文件”：内容与 marker.digest 一致，但当前不是出厂源文件。
  const older = "旧版技能正文";
  writeFileSync(paths.file, older, "utf8");
  marker.digest = sha(older);
  writeFileSync(paths.marker, JSON.stringify(marker), "utf8");
  const upgraded = installSkill({ home, stateDir, instanceId: "ac-isolated", applyId: "i2" });
  assert.equal(upgraded.ok, true, "非首装实例只要持有 claim 且文件未改，也可升级");
  marker = JSON.parse(readFileSync(paths.marker, "utf8"));
  assert.deepEqual(new Set(marker.claims.map((claim) => claim.instanceId)), new Set(["default", "ac-isolated"]));
  assert.equal(marker.claims.find((claim) => claim.instanceId === "ac-isolated").applyId, "i2");
  const dropIsolated = cleanupInstalledSkill({ skill: upgraded, stateDir, instanceId: "ac-isolated", applyId: "i2" });
  assert.equal(dropIsolated.removed, false);
  assert.equal(dropIsolated.reason, "shared_by_other_instance");
  assert.equal(existsSync(paths.file), true);
  const dropDefault = cleanupInstalledSkill({ skill: repaired, stateDir, instanceId: "default", applyId: "a2" });
  assert.equal(dropDefault.removed, true, "升级后仍要等全部 claim 离开才删除");
});

test("skills: 安装 agent-cluster 与 prompt-craft 各自目录/reference/marker，清理两个且不留空目录", () => {
  const home = tempDir();
  const stateDir = path.join(home, "state");
  const installed = installSkills({ home, stateDir, instanceId: "multi", applyId: "a1" });
  assert.equal(installed.ok, true, JSON.stringify(installed.skills));
  assert.deepEqual(installed.skills.map((item) => item.skill), ["agent-cluster", "prompt-craft"]);

  const agent = skillPaths({ home, stateDir });
  const craft = skillPaths({ home, stateDir, skill: "prompt-craft" });
  assert.equal(agent.marker, path.join(stateDir, "skill-owner.json"));
  assert.equal(craft.marker, path.join(stateDir, "skill-owner-prompt-craft.json"));
  for (const paths of [agent, craft]) {
    assert.equal(existsSync(paths.file), true, paths.file);
    assert.equal(existsSync(paths.marker), true, paths.marker);
    assert.equal(existsSync(path.join(paths.dir, "reference")), true, paths.dir);
  }
  assert.equal(existsSync(path.join(agent.dir, "reference", "mapreduce.md")), true);
  for (const moved of ["project-skill-authoring.md", "prompt-hygiene-and-bench.md", "skill-steward.md"]) {
    assert.equal(existsSync(path.join(agent.dir, "reference", moved)), false, `agent-cluster 不应再安装 ${moved}`);
    assert.equal(existsSync(path.join(craft.dir, "reference", moved)), true, `prompt-craft 缺 ${moved}`);
  }
  const craftMarker = JSON.parse(readFileSync(craft.marker, "utf8"));
  assert.equal(craftMarker.skill, "prompt-craft");
  assert.equal(craftMarker.digest, readMarkerDigest(craft.file));
  assert.equal(craftMarker.files["SKILL.md"], craftMarker.digest);
  assert.ok(craftMarker.files["reference/skill-steward.md"]);

  for (const item of installed.skills) {
    const cleaned = cleanupInstalledSkill({ skill: item, stateDir, instanceId: "multi", applyId: "a1" });
    assert.equal(cleaned.removed, true, `${item.skill}: ${JSON.stringify(cleaned)}`);
  }
  for (const paths of [agent, craft]) {
    assert.equal(existsSync(paths.file), false);
    assert.equal(existsSync(paths.dir), false);
    assert.equal(existsSync(paths.marker), false);
  }
});

test("prompt-craft: HMR 共享 claim、本地修改的 SKILL/reference 不覆盖且卸载保留未改外副本", () => {
  const sha = (text) => createHash("sha256").update(text, "utf8").digest("hex");
  const home = tempDir();
  const stateDir = path.join(home, "state");
  const primary = installSkill({ home, stateDir, skill: "prompt-craft", instanceId: "default", applyId: "p1" });
  const isolated = installSkill({ home, stateDir, skill: "prompt-craft", instanceId: "ac-isolated", applyId: "i1" });
  assert.equal(primary.ok, true);
  assert.equal(isolated.ok, true);
  const paths = skillPaths({ home, stateDir, skill: "prompt-craft" });
  let marker = JSON.parse(readFileSync(paths.marker, "utf8"));
  assert.equal(marker.claims.length, 2);
  assert.equal(cleanupInstalledSkill({ skill: isolated, instanceId: "ac-isolated", applyId: "i1", stateDir }).reason, "shared_by_other_instance");
  assert.equal(existsSync(paths.file), true);
  assert.equal(cleanupInstalledSkill({ skill: primary, instanceId: "default", applyId: "p1", stateDir }).removed, true);
  assert.equal(existsSync(paths.file), false);
  assert.equal(existsSync(paths.marker), false);

  const home2 = tempDir();
  const stateDir2 = path.join(home2, "state");
  const installed = installSkill({ home: home2, stateDir: stateDir2, skill: "prompt-craft", instanceId: "default", applyId: "a1" });
  assert.equal(installed.ok, true);
  const paths2 = skillPaths({ home: home2, stateDir: stateDir2, skill: "prompt-craft" });
  const modifiedRef = path.join(paths2.dir, "reference", "skill-steward.md");
  writeFileSync(modifiedRef, `${readFileSync(modifiedRef, "utf8")}\n本地修改\n`, "utf8");
  const modifiedDigest = sha(readFileSync(modifiedRef, "utf8"));
  const upgraded = installSkill({ home: home2, stateDir: stateDir2, skill: "prompt-craft", instanceId: "default", applyId: "a2" });
  assert.equal(upgraded.ok, true);
  assert.equal(sha(readFileSync(modifiedRef, "utf8")), modifiedDigest, "本地修改的 reference 不得被覆盖");
  assert.ok(upgraded.skippedReferences.includes("reference/skill-steward.md"));
  const cleaned = cleanupInstalledSkill({ skill: upgraded, stateDir: stateDir2, instanceId: "default", applyId: "a2" });
  assert.equal(cleaned.removed, false);
  assert.equal(cleaned.reason, "locally_modified");
  assert.equal(existsSync(paths2.file), false, "未改的 SKILL 应清理");
  assert.equal(existsSync(path.join(paths2.dir, "reference", "project-skill-authoring.md")), false, "未改 reference 应清理");
  assert.equal(existsSync(modifiedRef), true, "本地修改的 reference 应保留");

  const home3 = tempDir();
  const stateDir3 = path.join(home3, "state");
  const installed3 = installSkill({ home: home3, stateDir: stateDir3, skill: "prompt-craft", instanceId: "default", applyId: "b1" });
  assert.equal(installed3.ok, true);
  writeFileSync(installed3.path, `${readFileSync(installed3.path, "utf8")}\n本地修改\n`, "utf8");
  const refused = installSkill({ home: home3, stateDir: stateDir3, skill: "prompt-craft", instanceId: "default", applyId: "b2" });
  assert.equal(refused.ok, false);
  assert.match(refused.reason, /本地修改/);
  assert.equal(cleanupInstalledSkill({ skill: installed3, stateDir: stateDir3, instanceId: "default", applyId: "b1" }).removed, false);
  assert.equal(existsSync(installed3.path), true);
  marker = JSON.parse(readFileSync(skillPaths({ home: home3, stateDir: stateDir3, skill: "prompt-craft" }).marker, "utf8"));
  assert.equal(marker.skill, "prompt-craft");
});

test("skills: 旧 marker（无 files）升级 agent-cluster 时保留 claim 并备份旧 reference", () => {
  const home = tempDir();
  const stateDir = path.join(home, "state");
  const paths = skillPaths({ home, stateDir });
  const first = installSkill({ home, stateDir, instanceId: "default", applyId: "a1" });
  const shared = installSkill({ home, stateDir, instanceId: "ac-isolated", applyId: "i1" });
  assert.equal(first.ok, true);
  assert.equal(shared.ok, true);
  const marker = JSON.parse(readFileSync(paths.marker, "utf8"));
  delete marker.files;
  writeFileSync(paths.marker, JSON.stringify(marker), "utf8");
  const oldRef = path.join(paths.dir, "reference", "mapreduce.md");
  writeFileSync(oldRef, "旧版 reference 内容", "utf8");
  const upgraded = installSkill({ home, stateDir, instanceId: "default", applyId: "a2" });
  assert.equal(upgraded.ok, true, upgraded.reason);
  assert.notEqual(readFileSync(oldRef, "utf8"), "旧版 reference 内容");
  const backups = readdirSync(path.join(paths.dir, "reference")).filter((name) => name.includes(".bak-"));
  assert.equal(backups.length, 1, "旧版无 digest reference 升级前必须留备份");
  const nextMarker = JSON.parse(readFileSync(paths.marker, "utf8"));
  assert.deepEqual(new Set(nextMarker.claims.map((claim) => claim.instanceId)), new Set(["default", "ac-isolated"]));
  assert.equal(nextMarker.instanceId, "default");
});

function readMarkerDigest(file) {
  return createHash("sha256").update(readFileSync(file, "utf8"), "utf8").digest("hex");
}

test("apply: 技能随 apply 安装、随统一 disposer 清理", async () => {
  const home = tempDir();
  const { ctx, state } = makeCtx();
  const { dir, deps } = runtimeDeps({ home, deps: { skipSkill: false, home } });
  const ready = apply(ctx, { stateDir: dir }, deps);
  const runtime = ready.runtime;
  await ready;
  assert.equal(runtime.skill.ok, true);
  assert.equal(existsSync(runtime.skill.path), true);
  const marker = JSON.parse(readFileSync(runtime.skill.markerPath, "utf8"));
  assert.equal(marker.instanceId, "default");
  assert.equal(marker.applyId, runtime.applyId);
  assert.equal(marker.path, runtime.skill.path);
  const promptCraft = runtime.skills.find((item) => item.skill === "prompt-craft");
  assert.equal(promptCraft?.ok, true);
  assert.equal(existsSync(promptCraft.path), true);
  assert.equal(existsSync(promptCraft.markerPath), true);
  await state.disposers[0]();
  assert.equal(existsSync(runtime.skill.path), false);
  assert.equal(existsSync(runtime.skill.markerPath), false);
  assert.equal(existsSync(promptCraft.path), false);
  assert.equal(existsSync(promptCraft.markerPath), false);
});

test("manuals: v3 默认共享 shared/manuals，旧 store 注入沿用根 manuals", () => {
  const { ctx } = makeCtx();
  const { dir, deps } = runtimeDeps();
  const runtime = createRuntime({
    ctx,
    config: { stateDir: dir },
    deps: { engine: deps.engine, runner: deps.runner, skipSkill: true, home: dir },
  });
  assert.equal(runtime.manuals.dirs[1].path, path.join(dir, "shared", "manuals"));
  const legacy = createRuntime({
    ctx,
    config: { stateDir: dir },
    deps: { engine: deps.engine, runner: deps.runner, store: {}, skipSkill: true, home: dir },
  });
  assert.equal(legacy.manuals.dirs[1].path, path.join(dir, "manuals"));
});

test("index: 原生 inbox inserted 只登记消息，claimed 才交给 engine 执行真人指令", async () => {
  const { ctx, state } = makeCtx();
  const calls = [];
  const recorded = [];
  const engine = makeEngine({
    recordInboxMessage(message) { recorded.push(message); },
    handleProjectOwnerInbound(payload) {
      calls.push(payload);
      return Promise.resolve({ handled: true });
    },
  });
  const { dir, deps } = runtimeDeps({ deps: { engine } });
  const ready = apply(ctx, { stateDir: dir }, deps);
  await ready;
  const message = { id: "m-native-1", content: [{ type: "text", text: "批准" }], source: { kind: "user", rpcId: "rpc-1" } };
  const payload = { agent: { session: { id: "s-owner" } }, message };

  for (const handler of state.eventHandlers["agent/inbox/inserted"] || []) handler(payload);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].phase, "inserted");
  assert.equal(calls[0].message, message);

  for (const handler of state.eventHandlers["agent/inbox/claimed"] || []) handler(payload);
  assert.equal(calls.length, 2);
  assert.equal(calls[1].phase, "claimed");
  assert.equal(calls[1].sessionId, "s-owner");
  assert.equal(recorded.length >= 2, true, "inserted/claimed 都把消息登记到 inbox 索引");
  await state.disposers[0]();
});
