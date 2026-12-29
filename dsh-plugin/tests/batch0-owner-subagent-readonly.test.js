// Spec 0047 G3：Owner 原生 subagent 只读核查硬约束（工具面 + 沙箱 read-only/approval=never + 身份 context）。
import test from "node:test";
import assert from "node:assert/strict";
import { createRoleSurfaceCoordinator, specForRoleProfile } from "../lib/role-surface.js";
import { MANAGED_ROLE_ALLOW_CANDIDATES } from "../lib/role-tool-profile.js";

function makeTools() {
  const inherited = new Map([
    "bash", "read", "glob", "grep", "write", "edit", "apply_patch", "read_image",
    "subagent", "subagent_fork", "send_message", "list_agents", "workflow", "plugin_manager",
    "cluster_task", "cluster_team", "cluster_user_action", "cluster_peers", "cluster_peer_send", "session_send", "list_agents",
    "get_goal", "create_goal", "update_goal", "schedule_create", "schedule_edit", "schedule_list",
    "schedule_view", "ask_user_question", "present", "workspace_open", "workspace_list", "skill",
    "im_watch", "todo_write", "job_output", "job_kill", "job_list", "cordis_inspect", "wait_agent",
    "list_subagent_models", "session_list", "im_memory", "web_fetch", "web_search",
  ].map((name) => [name, { name, description: name }]));
  const own = new Map();
  const layers = [];
  const guards = [];
  let restrictCalls = 0;
  let registerCalls = 0;
  const tools = {
    restrict(filter) {
      restrictCalls += 1;
      const layer = { allow: filter?.allow ? new Set(filter.allow) : null, deny: new Set(filter?.deny || []) };
      layers.push(layer);
      let active = true;
      return () => { if (!active) return; active = false; const i = layers.indexOf(layer); if (i >= 0) layers.splice(i, 1); };
    },
    register(definition) {
      registerCalls += 1;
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
    checkGuard(exec) {
      for (const fn of guards) {
        const verdict = fn(exec);
        if (verdict) return verdict;
      }
      return undefined;
    },
    _stats: () => ({ layers: layers.length, own: own.size, guards: guards.length, restrictCalls, registerCalls }),
  };
  const sp = {
    sections: new Map(), contexts: new Map(), suppressed: false,
    section(spec) {
      if (sp.sections.has(spec.name)) throw new Error(`duplicate section: ${spec.name}`);
      sp.sections.set(spec.name, spec);
      return () => { if (sp.sections.get(spec.name) === spec) sp.sections.delete(spec.name); };
    },
    context(spec) {
      if (sp.contexts.has(spec.name)) throw new Error(`duplicate context: ${spec.name}`);
      sp.contexts.set(spec.name, spec);
      return () => { if (sp.contexts.get(spec.name) === spec) sp.contexts.delete(spec.name); };
    },
    getSectionOrder(token) { return { TOOL_GOAL: 2400, TOOL_WORKFLOW: 2600 }[token]; },
    suppressRuntimeContext() { sp.suppressed = true; return () => { sp.suppressed = false; }; },
    refresh() {
      return [...sp.contexts.values()]
        .filter((ctx) => !sp.suppressed || ctx.required === true)
        .sort((a, b) => a.order - b.order)
        .map((ctx) => ({ name: ctx.name, text: typeof ctx.text === "function" ? ctx.text({}) : ctx.text }));
    },
  };
  return { tools, sp };
}

function makeWorld() {
  const child = makeTools();
  const ownerSessionId = "owner-1";
  const setCalls = [];
  const session = {
    id: "child-1",
    header: { id: "child-1", origin: "subagent", parentSession: ownerSessionId, cwd: "/tmp/ws-b0-readonly" },
    sandboxMode: "danger-full-access",
    approval: "ask",
    events: [],
    append(type, data) {
      session.events.push({ type, data });
      if (type === "sandbox/mode") session.sandboxMode = data.mode;
      if (type === "approval/policy") session.approval = data.policy;
    },
  };
  const permissionPresets = {
    set(sessionArg, name) {
      setCalls.push(name);
      if (name === "workspace-write") {
        sessionArg.sandboxMode = "workspace-write";
        sessionArg.events.push({ type: "sandbox/mode", data: { mode: "workspace-write" } });
      }
      return undefined;
    },
    current(sessionArg) {
      if (sessionArg.sandboxMode === "workspace-write") return "workspace-write";
      return "custom";
    },
  };
  const approval = {
    effectivePolicy(sessionArg) { return sessionArg.approval || "ask"; },
    setPolicy(agentArg, policy) { agentArg.session.approval = policy; },
  };
  const sandboxPolicy = {
    resolve({ session: sessionArg }) { return { mode: sessionArg.sandboxMode }; },
  };
  const services = { permissionPresets, approval, sandboxPolicy };
  const childAgent = {
    id: "child-1",
    session,
    ctx: {
      tools: child.tools, systemPrompt: child.sp,
      get(name) { return services[name] || null; },
    },
  };
  const ownerAgent = {
    id: ownerSessionId, session: { id: ownerSessionId, header: { id: ownerSessionId, cwd: "/tmp/ws-b0-owner" } },
    ctx: { get: () => null },
  };
  const otherChildAgent = {
    id: "other-child", session: { id: "other-child", header: { id: "other-child", origin: "subagent", parentSession: "other-session", cwd: "/tmp/ws-b0-owner" } },
    ctx: { get: () => null },
  };
  const agents = {
    list: () => [ownerAgent, childAgent, otherChildAgent],
    get: (id) => [ownerAgent, childAgent, otherChildAgent].find((agent) => agent.id === id) || null,
  };
  const subagents = {
    listDescendants: async () => [{ kind: "child", id: "child-idle-1", parentId: ownerSessionId, depth: 1 }],
  };
  const rootCtx = { get: (name) => (name === "agents" ? agents : name === "subagents" ? subagents : null) };
  const engine = {
    tempWorkspaceSessions: { list: () => [] },
    projectOwners: {
      snapshot: () => ({ workspaces: { "/tmp/ws-b0-owner": { primary: { sessionId: ownerSessionId, state: "active" } } } }),
      livePrimary: () => null,
      toJSON: () => ({ workspaces: {} }),
    },
    isActiveProjectOwnerSession: (id) => id === ownerSessionId,
    teamForLeaderSession: () => null,
    teamList: () => [],
    runner: { sessionRole: () => null, teams: { isManagedSession: () => false } },
  };
  return {
    child, childAgent, ownerAgent, otherChildAgent, session, setCalls, permissionPresets, approval, sandboxPolicy,
    rootCtx, engine, agents, subagents,
  };
}

test("Owner 原生工作子代理画像：workspace-write 沙箱、干活工具可写、排除治理与宿主管理工具、无只读 guard 拦截", async () => {
  const allow = MANAGED_ROLE_ALLOW_CANDIDATES.ownerSubagentWork;
  for (const must of ["bash", "read", "write", "edit", "apply_patch", "send_message", "list_agents", "todo_write"]) {
    assert.ok(allow.includes(must), `allow 必须包含 ${must}`);
  }
  for (const forbidden of ["cluster_task", "cluster_team", "cluster_user_action", "plugin_manager", "workflow", "subagent", "subagent_fork", "session_send", "create_goal", "schedule_create"]) {
    assert.equal(allow.includes(forbidden), false, `allow 不得含治理/管理工具 ${forbidden}`);
  }

  const w = makeWorld();
  const coordinator = createRoleSurfaceCoordinator({
    ctx: w.rootCtx, engine: w.engine, logger: () => {}, now: () => new Date("2026-12-24T00:00:00.000Z"),
  });
  assert.equal(coordinator.computeProfile("child-1"), "ownerSubagentWork");
  assert.equal(coordinator.computeProfile("other-child"), "ordinary", "非 Owner 父会话的 subagent 不套此画像");

  const installed = coordinator.onAgentCreated(w.childAgent);
  assert.equal(installed.ok, true, JSON.stringify(installed));
  assert.equal(installed.profileKey, "ownerSubagentWork");
  assert.equal(installed.installed, true);
  assert.equal(installed.reject, false);

  // 工作工具面：write/edit/apply_patch 可见，治理工具不可见
  const visible = w.child.tools.getAll().map((item) => item.name).sort();
  assert.deepEqual(visible, [...allow].sort());
  for (const denied of ["subagent", "subagent_fork", "plugin_manager", "workflow", "cluster_task", "cluster_team", "cluster_user_action", "cluster_peers", "cluster_peer_send", "session_send", "create_goal", "schedule_create"]) {
    assert.equal(w.child.tools.get(denied), undefined, `${denied} 不应可见`);
  }

  // 沙箱 workspace-write，且不改写 approval 为 never
  assert.equal(w.session.sandboxMode, "workspace-write");
  assert.equal(w.session.approval, "ask", "不再强制 approval=never");
  assert.ok(w.setCalls.length >= 1);
  assert.equal(w.setCalls.every((name) => name === "workspace-write"), true, "permissionPresets.set 以 workspace-write 调用");
  assert.equal(installed.workSandbox.ok, true, JSON.stringify(installed.workSandbox));
  assert.equal(installed.workSandbox.sandbox, "workspace-write");

  // 身份 context required 且 suppressRuntimeContext 后仍在
  const identity = [...w.child.sp.contexts.values()].find((ctx) => ctx.name === "subagent:identity");
  assert.ok(identity, "工作子代理身份 context 已注册");
  assert.equal(identity.required, true);
  assert.equal(identity.interpolate, false);
  const text = typeof identity.text === "function" ? identity.text({}) : identity.text;
  assert.match(text, /工作子代理/);
  assert.match(text, /读写文件/);
  assert.ok(text.length <= 80, `身份提示应简短（实际 ${text.length} 字）`);
  assert.equal(w.child.sp.suppressed, true);
  const refreshed = w.child.sp.refresh();
  assert.equal(refreshed.some((ctx) => ctx.name === "subagent:identity"), true, "suppress 后身份仍在");
  assert.equal(/To message other agents|use send_message/.test(text), false, "不残留宿主英文身份提示");
  assert.equal(w.child.sp.sections.has("tool:goal"), false, "子代理不装 Owner 提示遮蔽");

  // 写入工具与 bash 均不被只读 guard 拦截
  assert.equal(w.child.tools.checkGuard({ name: "write", arguments: { path: "work/a.md" } }), undefined);
  assert.equal(w.child.tools.checkGuard({ name: "edit", arguments: { path: "work/a.md" } }), undefined);
  assert.equal(w.child.tools.checkGuard({ name: "apply_patch" }), undefined);
  assert.equal(w.child.tools.checkGuard({ name: "bash", arguments: { command: "echo ok" } }), undefined);

  // 连续 30 次 beforeStep：沙箱已收敛时不重复 preset.set、不重装白名单、不叠 guard
  const before = w.child.tools._stats();
  const setCountBefore = w.setCalls.length;
  for (let i = 0; i < 30; i += 1) {
    const step = coordinator.beforeStep(w.childAgent);
    assert.equal(step.ok, true);
    assert.equal(step.reject, false);
    assert.equal(step.degraded, undefined);
  }
  const after = w.child.tools._stats();
  assert.equal(after.restrictCalls, before.restrictCalls, "画像不变不重装 restrict");
  assert.equal(after.registerCalls, before.registerCalls, "画像不变不重注册");
  assert.equal(after.guards, before.guards, "画像不变不叠 guard");
  assert.equal(w.setCalls.length, setCountBefore, "已收敛 workspace-write 时不重复 preset.set");

  // 沙箱被外部改成 read-only 或 danger-full-access：下一拍 beforeStep 拉回 workspace-write
  w.session.sandboxMode = "read-only";
  coordinator.beforeStep(w.childAgent);
  assert.equal(w.session.sandboxMode, "workspace-write", "read-only 残留漂移立即纠正为 workspace-write");
  w.session.sandboxMode = "danger-full-access";
  coordinator.beforeStep(w.childAgent);
  assert.equal(w.session.sandboxMode, "workspace-write", "超宽沙箱漂移拉回 workspace-write");

  // 权限服务抛错：不 reject 会话回合，下一拍恢复后沙箱仍收敛 workspace-write
  const rawSet = w.permissionPresets.set;
  w.permissionPresets.set = () => { throw new Error("permission service down"); };
  const stepOk = coordinator.beforeStep(w.childAgent);
  assert.equal(stepOk.ok, true);
  assert.equal(stepOk.reject, false);
  w.permissionPresets.set = rawSet;

  const other = coordinator.installOwnerSubagentSession("other-child");
  assert.equal(other.ok, true);
  assert.equal(other.installed, false);
  assert.equal(other.reason, "not_owner_subagent");
  assert.equal(coordinator.installOwnerSubagentSession("child-1").profileKey, "ownerSubagentWork");

  coordinator.dispose();
});
