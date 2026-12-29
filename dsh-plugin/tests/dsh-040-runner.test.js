import test from "node:test";
import assert from "node:assert/strict";

import {
  agentFromResolvedResult,
  buildSubagentActivationSpec,
  startSubagentActivation,
} from "../lib/runner.js";
import { readNativeSessionFacts } from "../lib/native-sessions.js";
import { workspaceMainDirectory, workspaceViewPath } from "../lib/workspace-path.js";
import { createWorkspaceToolDefinitions } from "../lib/workspace-tools.js";

test("workspaceMainDirectory：0.4 实体经 environments.mainDirectory 取主目录，不读实体 .path", () => {
  const calls = [];
  const registry = {
    environments: {
      mainDirectory(id) {
        calls.push(id);
        if (id === "env-missing") throw new Error("environment missing");
        return id === "env-a" ? "/proj/a" : "";
      },
    },
  };
  const entity = { id: "ws-a", title: "项目甲", defaultEnvironmentId: "env-a", sessionIds: [] };
  assert.equal(workspaceMainDirectory(registry, entity), "/proj/a");
  assert.deepEqual(calls, ["env-a"]);

  // 异常实体不抛错；实体即使带旧 .path 也不读（0.4 单一契约）。
  assert.equal(workspaceMainDirectory(registry, { id: "ws-missing", defaultEnvironmentId: "env-missing" }), "");
  assert.equal(workspaceMainDirectory(registry, { id: "ws-nopath", path: "/stale/entity/path" }), "");
  assert.equal(workspaceMainDirectory(registry, null), "");
  assert.equal(workspaceMainDirectory(null, entity), "");
});

test("workspaceViewPath：仅明确视图读 .path，无 rootPath/cwd 多字段回退", () => {
  assert.equal(workspaceViewPath({ workspaceId: "ws-view", path: "/view/path" }), "/view/path");
  assert.equal(workspaceViewPath({ path: "/view/path", rootPath: "/other", cwd: "/other2" }), "/view/path");
  assert.equal(workspaceViewPath({ rootPath: "/other", cwd: "/other2" }), "");
  assert.equal(workspaceViewPath(null), "");
});

test("native-sessions：controller.list({}, signal) 解包 {items} 并按环境主目录匹配工作区", async () => {
  const controllerCalls = [];
  const registryArgs = [];
  const signal = new AbortController().signal;
  const registry = {
    environments: {
      mainDirectory(id) {
        return id === "env-a" ? "/proj/a" : "";
      },
    },
    list(...args) {
      registryArgs.push(args);
      return [{ id: "ws-a", title: "项目甲", defaultEnvironmentId: "env-a", sessionIds: ["s1"] }];
    },
  };
  const controller = {
    async list(request, sig) {
      controllerCalls.push({ request, sig });
      return {
        items: [{
          sessionId: "s1",
          running: true,
          agentAvailable: true,
          blank: false,
          cwd: "/proj/a",
          updatedAt: 1790000000100,
          projections: { values: { title: "项目甲｜worker｜梳理" } },
        }],
      };
    },
  };
  const ctx = {
    get(name) {
      if (name === "sessionController") return controller;
      if (name === "workspaceRegistry") return registry;
      if (name === "sessions") return { get() { return null; } };
      return undefined;
    },
  };
  const facts = await readNativeSessionFacts(ctx, { signal });
  assert.equal(facts.available, true);
  assert.equal(facts.source, "sessionController.list");
  assert.equal(controllerCalls.length, 1);
  assert.deepEqual(controllerCalls[0].request, {}, "第一参必须是空 request 对象");
  assert.equal(controllerCalls[0].sig, signal, "第二参才是 signal");
  assert.deepEqual(registryArgs, [[]], "registry.list() 无参同步调用");
  assert.equal(facts.sessions.length, 1);
  assert.equal(facts.sessions[0].sessionId, "s1");
  assert.equal(facts.sessions[0].title, "项目甲｜worker｜梳理");
  assert.equal(facts.sessions[0].registeredWorkspaceId, "ws-a");
  assert.equal(facts.sessions[0].workspaceRegistryPath, undefined);
  assert.equal(facts.sessions[0].workspaceRegistryMatch, "exact");
  assert.equal(facts.workspaceRegistry.available, true);
});

test("buildSubagentActivationSpec：只产出 0.4 平铺 spec，agentOptions 不含权限字段", () => {
  const parent = { id: "agent-live" };
  const signal = new AbortController().signal;
  const prompt = [{ type: "text", text: "执行节点" }];
  const spec = buildSubagentActivationSpec({
    provider: "agent-cluster",
    label: "ac-label",
    prompt,
    parent,
    signal,
    model: {
      provider: "deepseek",
      model: "deepseek-chat",
      reasoningEffort: "high",
      maxTokens: 2048,
      permissionPreset: "workspace-write",
      approvalPolicy: "never",
    },
  });
  assert.deepEqual(Object.keys(spec).sort(), [
    "agentOptions", "delivery", "label", "parent", "prompt", "provider", "signal",
  ]);
  assert.equal(spec.provider, "agent-cluster");
  assert.equal(spec.label, "ac-label");
  assert.equal(spec.delivery, "caller");
  assert.equal(spec.parent, parent);
  assert.equal(spec.signal, signal);
  assert.deepEqual(spec.prompt, prompt);
  assert.equal("request" in spec, false, "不得再包旧版 request 形状");
  assert.deepEqual(spec.agentOptions, {
    provider: "deepseek",
    model: "deepseek-chat",
    reasoningEffort: "high",
    maxTokens: 2048,
  });
  assert.equal("permissionPreset" in spec.agentOptions, false);
  assert.equal("approvalPolicy" in spec.agentOptions, false);

  const bare = buildSubagentActivationSpec({ provider: "p", label: "l", prompt, parent, signal });
  assert.equal("agentOptions" in bare, false);
  assert.equal(bare.delivery, "caller");
  const reserved = buildSubagentActivationSpec({
    provider: "p", label: "l", prompt, parent, signal, childId: "child-reserved",
  });
  assert.equal(reserved.childId, "child-reserved", "宿主支持预留 childId 时应透传，供 agent/created 前先裁剪");
});

test("startSubagentActivation：单次调用平铺 spec，业务错误原样抛出且不重试", async () => {
  const calls = [];
  const failure = new Error("provider busy");
  const service = {
    async startActivation(spec) {
      calls.push(spec);
      throw failure;
    },
  };
  const spec = buildSubagentActivationSpec({
    provider: "p",
    label: "l",
    prompt: [{ type: "text", text: "x" }],
    parent: { id: "a" },
    signal: new AbortController().signal,
  });
  await assert.rejects(() => startSubagentActivation(service, spec), (error) => error === failure);
  assert.equal(calls.length, 1, "不得重试/换形状重发");
  assert.equal(calls[0], spec);
  assert.equal("request" in calls[0], false);

  const activation = { childId: "child-1", name: "n", result: Promise.resolve({ output: [], stopReason: "completed" }), dispose: async () => {} };
  const calls2 = [];
  const ok = await startSubagentActivation({ async startActivation(s) { calls2.push(s); return activation; } }, spec);
  assert.equal(ok, activation);
  assert.equal(calls2.length, 1);
});

test("resolveAgent：{error} 或缺少 agent 都按失败处理，不当作 Agent", () => {
  const agent = { id: "a1" };
  assert.equal(agentFromResolvedResult({ error: { code: "session/not-found" } }), null);
  assert.equal(agentFromResolvedResult({ error: "not_found" }), null);
  assert.equal(agentFromResolvedResult({}), null);
  assert.equal(agentFromResolvedResult({ agent: null }), null);
  assert.equal(agentFromResolvedResult({ error: "x", agent }), null);
  assert.equal(agentFromResolvedResult(agent), null, "不接受直接返回 Agent 的旧形状");
  assert.equal(agentFromResolvedResult(null), null);
  assert.equal(agentFromResolvedResult({ agent }), agent);
});

test("cluster_message：resolveAgent 返回 {error} 时按 session_not_found 失败，不投递", async () => {
  let steered = 0;
  const ctx = {
    get(name) {
      if (name === "sessionController") {
        return {
          async resolveAgent() {
            return { error: { code: "session/not-found" } };
          },
        };
      }
      return undefined;
    },
  };
  const definitions = createWorkspaceToolDefinitions({ ctx, stateDir: null });
  const messageTool = definitions.find((item) => item.name === "cluster_message");
  assert.ok(messageTool);
  const value = await messageTool.execute(
    { sessionId: "missing-session", text: "hello" },
    { agent: { id: "caller-1", session: { id: "caller-1", header: { cwd: "/proj/a" } } } },
  );
  assert.equal(value.ok, false);
  assert.equal(value.reason, "session_not_found");
  assert.equal(steered, 0);
});
