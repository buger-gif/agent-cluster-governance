// 0047 G3 回归：runner 派生的 campaign subagent（parent 也是 Owner，provider="agent-cluster"）
// 绝不能被协调器当成 Owner 原生核查 subagent 强制只读；Owner 用原生 subagent 工具派生的才强制只读。
import test from "node:test";
import assert from "node:assert/strict";
import { createRoleSurfaceCoordinator } from "../lib/role-surface.js";

function makeTools() {
  const catalog = [
    "bash", "read", "glob", "grep", "write", "edit", "apply_patch", "read_image",
    "subagent", "subagent_fork", "send_message", "list_agents", "interrupt_agent", "workflow", "plugin_manager",
    "cluster_task", "cluster_team", "cluster_user_action", "cluster_peers", "cluster_peer_send", "session_send", "session_list",
    "get_goal", "create_goal", "update_goal", "schedule_create", "schedule_edit", "schedule_list",
    "schedule_view", "ask_user_question", "present", "workspace_open", "workspace_list", "skill",
    "todo_write", "job_output", "job_kill", "job_list", "web_fetch", "web_search", "publish_dummy",
  ];
  const inherited = new Map([...new Set(catalog)].map((name) => [name, {
    name, description: name,
    ...(name === "cluster_task" ? { parameters: { type: "object", properties: { action: { type: "string", enum: ["plan", "start", "list", "view", "report", "stop", "next", "complete"] } } } } : {}),
  }]));
  const own = new Map();
  const layers = [];
  const guards = [];
  const tools = {
    restrict(filter) {
      const layer = { allow: filter?.allow ? new Set(filter.allow) : null, deny: new Set(filter?.deny || []) };
      layers.push(layer);
      let active = true;
      return () => { if (!active) return; active = false; const i = layers.indexOf(layer); if (i >= 0) layers.splice(i, 1); };
    },
    register(def) { own.set(def.name, def); return () => { if (own.get(def.name) === def) own.delete(def.name); }; },
    guard(fn) { guards.push(fn); return () => { const i = guards.indexOf(fn); if (i >= 0) guards.splice(i, 1); }; },
    get(name) {
      if (own.has(name)) return own.get(name);
      if (!inherited.has(name)) return undefined;
      for (const layer of layers) {
        if (layer.deny.has(name)) return undefined;
        if (layer.allow && !layer.allow.has(name)) return undefined;
      }
      return inherited.get(name);
    },
    getAll() { return [...new Set([...inherited.keys(), ...own.keys()])].filter((n) => this.get(n) !== undefined).map((n) => ({ name: n })); },
  };
  const sp = {
    sections: new Map(), contexts: new Map(), suppressed: false,
    section(s) { if (sp.sections.has(s.name)) return () => {}; sp.sections.set(s.name, s); return () => sp.sections.delete(s.name); },
    context(s) { sp.contexts.set(s.name, s); return () => { if (sp.contexts.get(s.name) === s) sp.contexts.delete(s.name); }; },
    suppressRuntimeContext() { sp.suppressed = true; return () => { sp.suppressed = false; }; },
  };
  return { tools, sp };
}

function makeEnv() {
  const ownerId = "session-owner-p";
  const owner = { id: ownerId, session: { id: ownerId, header: { id: ownerId, cwd: "/tmp/ws" } }, ctx: { get: () => null } };

  function makeChild(sid, parentSid) {
    const t = makeTools();
    const session = {
      id: sid, header: { id: sid, origin: "subagent", parentSession: parentSid, cwd: "/tmp/ws" },
      sandboxMode: "danger-full-access", approval: "ask", events: [],
      append(type, data) { session.events.push({ type, data }); if (type === "sandbox/mode") session.sandboxMode = data.mode; if (type === "approval/policy") session.approval = data.policy; },
    };
    const services = {
      permissionPresets: {
        set(s, name) { if (name === "read-only") { s.sandboxMode = "read-only"; s.append("sandbox/mode", { mode: name }); } else if (name === "workspace-write" || name === "workspace") { s.sandboxMode = "workspace-write"; s.append("sandbox/mode", { mode: "workspace-write" }); } },
        current(s) { return s.sandboxMode === "read-only" ? "read-only" : "workspace-write"; },
      },
      approval: { effectivePolicy(s) { return s.approval || "ask"; }, setPolicy(a, p) { a.session.approval = p; } },
      sandboxPolicy: { resolve({ session: s }) { return { mode: s.sandboxMode }; } },
    };
    const agent = { id: sid, session, ctx: { tools: t.tools, systemPrompt: t.sp, get(n) { return services[n] || null; } } };
    return { agent, t, session };
  }

  const runnerChildren = makeChild("child-runner-w", ownerId);
  const nativeChild = makeChild("child-native-ro", ownerId);
  const allAgents = [owner, runnerChildren.agent, nativeChild.agent];
  const agents = { get: (id) => allAgents.find((a) => a.id === id) || null, list: () => allAgents };
  const engine = {
    tempWorkspaceSessions: { list: () => [] },
    projectOwners: {
      snapshot: () => ({ workspaces: { "/tmp/ws": { primary: { sessionId: ownerId, state: "active" } } } }),
      livePrimary: () => null, toJSON: () => ({ workspaces: {} }),
    },
    isActiveProjectOwnerSession: (id) => id === ownerId,
    teamForLeaderSession: () => null, teamList: () => [],
    runner: {
      config: { subagentProvider: "agent-cluster" },
      sessionRole: (sid) => (sid === "child-runner-w" && engine.__roleActive ? { role: "unit", nodeId: "u1" } : null),
      teams: { isManagedSession: () => false },
    },
    __roleActive: false,
  };
  const ctx = { get: (n) => (n === "agents" ? agents : null) };
  const coord = createRoleSurfaceCoordinator({ ctx, engine, logger: () => {} });
  return { coord, engine, runnerChildren, nativeChild };
}

test("runner campaign subagent（parent=Owner, provider=agent-cluster）不被套 Owner 原生工作子代理面，交还 runner 自管", () => {
  const { coord, runnerChildren } = makeEnv();
  // 模拟 agent/created 比 subagent/start 先到：协调器先装工作子代理面（workspace-write）
  const early = coord.installOwnerSubagentSession("child-runner-w");
  assert.equal(early.profileKey, "ownerSubagentWork");
  assert.equal(runnerChildren.session.sandboxMode, "workspace-write", "临时未知阶段先为 workspace-write");

  // subagent/start 到达且 info.provider === "agent-cluster"（runner 子代理）：应立即释放协调器层并转 external
  const classified = coord.installOwnerSubagentSession("child-runner-w", { provider: "agent-cluster" });
  assert.equal(classified.ownerSubagentWork, false);
  assert.equal(classified.profileKey, "external", "runner 子代理归 external，不装协调器 Owner 子代理画像");

  // 模拟 runner 随后按写任务装 workspace 沙箱和 worker 写工具
  runnerChildren.session.sandboxMode = "workspace-write";
  runnerChildren.session.approval = "never";
  // runner 自己装的白名单不受协调器限制
  runnerChildren.t.tools.restrict({ allow: ["bash", "read", "write", "edit", "glob", "grep"] });

  for (let i = 0; i < 5; i += 1) coord.beforeStep(runnerChildren.agent);
  assert.equal(runnerChildren.session.sandboxMode, "workspace-write", "beforeStep 不得把 runner 写沙箱刷回 read-only");
  assert.equal(runnerChildren.t.tools.get("write") !== undefined, true, "runner worker 写工具保持可用");
  coord.dispose();
});

test("Owner 原生 subagent 工具子代（provider=spawn 或宿主默认非 runner provider）装工作子代理面", () => {
  const { coord, nativeChild } = makeEnv();
  const r = coord.installOwnerSubagentSession("child-native-ro", { provider: "spawn" });
  assert.equal(r.ownerSubagentWork, true, "原生工具子代识别为 Owner 工作子代理");
  assert.equal(nativeChild.session.sandboxMode, "workspace-write");
  assert.equal(nativeChild.t.tools.get("write") !== undefined, true, "write 可用");
  assert.equal(nativeChild.t.tools.get("bash") !== undefined, true);
  assert.equal(nativeChild.t.tools.get("cluster_task"), undefined, "不给集群治理治理工具");
  coord.dispose();
});

test("runner.sessionRole 已登记但未收到 provider 时同样不误判为 ownerSubagentWork", () => {
  const { coord, engine, runnerChildren } = makeEnv();
  engine.__roleActive = true;
  // 清空 provider map 影响：换一个新协调器，不经过 installOwnerSubagentSession
  coord.dispose();
  const c2 = createRoleSurfaceCoordinator({
    ctx: { get: (n) => (n === "agents" ? { get: (id) => (id === "child-runner-w" ? runnerChildren.agent : null), list: () => [runnerChildren.agent] } : null) },
    engine,
  });
  const profile = c2.computeProfile("child-runner-w", runnerChildren.agent);
  assert.equal(profile, "external");
  assert.equal(runnerChildren.session.sandboxMode, "danger-full-access");
  c2.dispose();
});
