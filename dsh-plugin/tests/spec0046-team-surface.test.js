import test from "node:test";
import assert from "node:assert/strict";

import {
  applyManagedWhitelistSync,
  releaseManagedWhitelistForAgent,
} from "../lib/role-surface.js";
import { MANAGED_ROLE_ALLOW_CANDIDATES } from "../lib/role-tool-profile.js";
import {
  createLeaderSendMessageGuard,
  installMemberGuidanceSync,
  MEMBER_IDENTITY_CONTEXT,
} from "../lib/node-surface.js";
import { TeamRegistry } from "../lib/team.js";
import { PersistentTeamRegistry } from "../lib/persistent-teams.js";
import { ClusterEngine } from "../lib/engine.js";
import { valuesRoleBlock } from "../lib/values-core.js";

const WORKER_ALLOW = [...MANAGED_ROLE_ALLOW_CANDIDATES.worker];
const LEADER_ALLOW = [...MANAGED_ROLE_ALLOW_CANDIDATES.leader];
const WORKER_HIDE_PROBES = [
  "plugin_manager", "cordis_inspect", "get_goal", "create_goal", "update_goal",
  "subagent", "subagent_fork", "send_message", "list_agents", "wait_agent", "list_subagent_models",
  "session_send", "session_list", "workspace_open", "workspace_list", "skill", "im_watch", "im_memory",
  "schedule_create", "schedule_edit", "schedule_list", "schedule_view", "present", "ask_user_question", "todo_write",
  "cluster_task", "cluster_team", "cluster_user_action", "cluster_peers", "cluster_peer_send",
  "cua", "cua_run_code",
];
const LEADER_HIDE_PROBES = [
  "plugin_manager", "cordis_inspect", "get_goal", "create_goal", "update_goal",
  "session_send", "session_list", "workspace_open", "skill", "im_watch",
  "schedule_create", "schedule_edit", "schedule_list", "schedule_view", "ask_user_question", "present",
  "cluster_user_action",
  "cua", "cua_run_code",
];

const CLUSTER_TASK_BASE = {
  name: "cluster_task",
  description: "工作任务闭环",
  parameters: {
    type: "object",
    properties: {
      action: { type: "string", enum: ["plan", "start", "list", "view", "next", "complete", "report", "stop"] },
      goal: { type: "string" },
      doneWhen: { type: "string" },
      model: { type: "string" },
      boundary: { type: "object" },
      teamId: { type: "string" },
      planId: { type: "string" },
      items: { type: "array" },
      schedule: { type: "object" },
      gates: { type: "array" },
      workspaceId: { type: "string" },
      objective: { type: "string" },
      reason: { type: "string" },
      writeScope: { type: "array" },
      expiresAt: { type: "string" },
      sponsor: { type: "string" },
      taskId: { type: "string" },
      claimId: { type: "string" },
      result: { type: "string" },
      summary: { type: "string" },
      evidence: { type: "array" },
      changedFiles: { type: "array" },
      kind: { type: "string" },
      text: { type: "string" },
      metric: { type: "object" },
      key: { type: "string" },
      label: { type: "string" },
      value: { type: "string" },
      unit: { type: "string" },
      asOf: { type: "string" },
      northStar: { type: "object" },
      funnel: { type: "object" },
      limit: { type: "number" },
      sinceSeq: { type: "number" },
      itemId: { type: "string" },
    },
    required: ["action"],
  },
};

function baseCatalog() {
  const names = [
    "bash", "read", "edit", "write", "glob", "grep", "apply_patch",
    "web_fetch", "web_search", "subagent", "send_message", "list_agents",
    "cluster_team", "cluster_user_action", "cluster_peers", "cluster_peer_send", "subagent_fork",
    "workflow", "plugin_manager", "cordis_inspect", "get_goal", "create_goal", "update_goal",
    "ask_user_question", "present", "exit_plan_mode", "schedule_create", "schedule_edit",
    "im_watch", "session_send", "session_list",
  ];
  const catalog = { cluster_task: CLUSTER_TASK_BASE };
  for (const name of names) catalog[name] = { name, description: name, parameters: { type: "object", properties: {} } };
  return catalog;
}

/**
 * 真实语义的假 tools：restrict 支持 allow/deny 多层，register 走 own 且重复抛错，
 * get 按 own → 继承目录 + 各层过滤求可见性，guard/checkGuards 求值调用期拒绝。
 */
function makeScopedTools({ catalog = baseCatalog() } = {}) {
  const layers = [];
  const own = new Map();
  const guards = [];
  const events = [];
  const state = {
    layers, own, guards, events, restrictCalls: [], registerCalls: 0, guardCalls: 0,
  };
  let layerSeq = 0;

  const isVisible = (name) => {
    if (own.has(name)) return true;
    if (!Object.prototype.hasOwnProperty.call(catalog, name)) return false;
    for (const layer of layers) {
      if (layer.kind === "allow" && !layer.names.has(name)) return false;
      if (layer.kind === "deny" && layer.names.has(name)) return false;
    }
    return true;
  };

  const tools = {
    restrict(filter) {
      const allow = Array.isArray(filter?.allow) ? [...filter.allow] : null;
      const deny = Array.isArray(filter?.deny) ? [...filter.deny] : null;
      state.restrictCalls.push(allow ? { allow } : { deny: deny || [] });
      const kind = allow ? "allow" : "deny";
      const layer = {
        id: ++layerSeq,
        kind,
        names: new Set(kind === "allow" ? allow : deny || []),
        active: true,
      };
      layers.push(layer);
      events.push(`restrict:${kind}:${layer.id}`);
      let disposed = false;
      return () => {
        if (disposed) return;
        disposed = true;
        layer.active = false;
        const index = layers.indexOf(layer);
        if (index >= 0) layers.splice(index, 1);
        events.push(`dispose:${kind}:${layer.id}`);
      };
    },
    register(definition) {
      state.registerCalls += 1;
      if (own.has(definition.name)) throw new Error(`duplicate tool ${definition.name}`);
      own.set(definition.name, definition);
      events.push(`register:${definition.name}`);
      let disposed = false;
      return () => {
        if (disposed) return;
        disposed = true;
        if (own.get(definition.name) === definition) own.delete(definition.name);
        events.push(`unregister:${definition.name}`);
      };
    },
    guard(fn) {
      state.guardCalls += 1;
      const record = { id: state.guardCalls, fn, active: true };
      guards.push(record);
      events.push(`guard:${record.id}`);
      let disposed = false;
      return () => {
        if (disposed) return;
        disposed = true;
        record.active = false;
        const index = guards.indexOf(record);
        if (index >= 0) guards.splice(index, 1);
        events.push(`dispose-guard:${record.id}`);
      };
    },
    get(name) {
      if (own.has(name)) return own.get(name);
      if (!isVisible(name)) return undefined;
      return catalog[name];
    },
    getAll() {
      const names = [...new Set([...Object.keys(catalog), ...own.keys()])];
      return names
        .map((name) => (own.has(name) ? own.get(name) : (isVisible(name) ? catalog[name] : undefined)))
        .filter(Boolean);
    },
    checkGuards(exec) {
      for (const record of [...guards]) {
        if (!record.active) continue;
        const verdict = record.fn(exec);
        if (typeof verdict === "string" && verdict) return verdict;
        if (verdict && typeof verdict === "object" && verdict.reason) return verdict;
      }
      return undefined;
    },
  };
  return { tools, catalog, state };
}

function makeSystemPrompt({ preRegistered = [] } = {}) {
  const contexts = new Map();
  const disposed = [];
  const suppressed = { calls: 0, active: false, disposed: 0 };
  for (const name of preRegistered) {
    contexts.set(name, {
      name,
      order: 120,
      required: false,
      text: () => "You can still message other agents with send_message.",
    });
  }
  const systemPrompt = {
    getContextOrder(name) {
      return name === "SUBAGENT_DELEGATION" ? 120 : undefined;
    },
    context(spec) {
      if (contexts.has(spec.name)) throw new Error(`duplicate context ${spec.name}`);
      contexts.set(spec.name, spec);
      let released = false;
      return () => {
        if (released) return;
        released = true;
        if (contexts.get(spec.name) === spec) contexts.delete(spec.name);
        disposed.push(spec.name);
      };
    },
    suppressRuntimeContext() {
      suppressed.calls += 1;
      suppressed.active = true;
      let released = false;
      return () => {
        if (released) return;
        released = true;
        suppressed.active = false;
        suppressed.disposed += 1;
      };
    },
    refreshContext() {
      return [...contexts.values()]
        .filter((spec) => spec.required === true || !suppressed.active)
        .map((spec) => spec.name);
    },
  };
  return { systemPrompt, contexts, disposed, suppressed };
}

function makeAgentFixture(id, { catalog = baseCatalog(), preRegistered = [], subagents = null } = {}) {
  const scoped = makeScopedTools({ catalog });
  const sp = makeSystemPrompt({ preRegistered });
  const agent = {
    id,
    sessionId: id,
    ctx: {
      tools: scoped.tools,
      systemPrompt: sp.systemPrompt,
      get(name) {
        if (name === "tools") return scoped.tools;
        if (name === "systemPrompt") return sp.systemPrompt;
        return undefined;
      },
    },
  };
  const agentsService = { get: (sessionId) => (sessionId === id ? agent : null) };
  const ctx = {
    get(name) {
      if (name === "agents") return agentsService;
      if (name === "subagents") return subagents;
      return undefined;
    },
    agents: agentsService,
    ...(subagents ? { subagents } : {}),
  };
  return { agent, ctx, scoped, sp };
}

test("Leader 画像：白名单 restrict({allow}) 放行受管工具，own 窄 cluster_task 精确限定动作与参数，注入 leader 价值观 context", () => {
  const { agent, ctx, scoped, sp } = makeAgentFixture("leader-1");
  const receipt = applyManagedWhitelistSync({
    ctx,
    sessionId: "leader-1",
    profileKey: "leader",
    valuesRole: "leader",
  });
  assert.equal(receipt.ok, true, receipt.error || receipt.reason || "");
  assert.equal(receipt.profileKey, "leader");
  assert.deepEqual(receipt.allow, LEADER_ALLOW);
  assert.equal(receipt.allowCount, LEADER_ALLOW.length);
  assert.deepEqual(receipt.denied, []);
  assert.deepEqual([...receipt.verifiedAbsent].sort(), [...LEADER_HIDE_PROBES].sort());
  assert.deepEqual(scoped.state.restrictCalls, [{ allow: LEADER_ALLOW }]);
  assert.equal(scoped.state.layers.length, 1);
  assert.equal(scoped.state.guards.length, 1, "Leader 必装 send_message 目标 guard");

  const taskDef = scoped.tools.get("cluster_task");
  assert.ok(taskDef, "own 层窄 cluster_task 覆盖继承定义");
  assert.deepEqual(
    taskDef.parameters.properties.action.enum,
    ["list", "view", "next", "complete", "report", "stop"],
    "leader 不能 plan/start 管理团队",
  );
  const propKeys = Object.keys(taskDef.parameters.properties);
  assert.deepEqual(propKeys.sort(), [
    "action", "taskId", "limit", "sinceSeq", "itemId", "claimId",
    "result", "summary", "evidence", "changedFiles", "kind", "text", "reason", "teamId",
  ].sort());
  for (const forbidden of ["goal", "planId", "model", "gates", "schedule", "boundary", "writeScope"]) {
    assert.equal(propKeys.includes(forbidden), false, `leader 窄 schema 不应含 ${forbidden}`);
  }

  for (const visible of ["send_message", "list_agents", "subagent", "cluster_task", "cluster_peers", "cluster_peer_send"]) {
    assert.notEqual(scoped.tools.get(visible), undefined, `Leader 应可见 ${visible}`);
  }
  for (const hidden of ["cluster_team", "ask_user_question", "workflow", "subagent_fork", "session_send"]) {
    assert.equal(scoped.tools.get(hidden), undefined, `Leader 不应可见 ${hidden}`);
  }

  assert.equal(sp.contexts.size, 2);
  assert.ok(sp.contexts.has("agent-cluster:standing-rules"), "Leader 也拿到两行常驻红线 context");
  const standingSpec = sp.contexts.get("agent-cluster:standing-rules");
  assert.equal(standingSpec.required, true);
  assert.equal(standingSpec.text({}).split("\n").length, 2);
  const valuesSpec = sp.contexts.get("agent-cluster:leader-values-baseline");
  assert.ok(valuesSpec, "Leader 价值观 context 已注册");
  assert.equal(valuesSpec.order, 233);
  assert.equal(valuesSpec.required, true);
  assert.equal(valuesSpec.interpolate, false);
  assert.equal(valuesSpec.text({}).startsWith("【行为准则】"), true);
  assert.doesNotMatch(valuesSpec.text({}), /send_message/);
});

test("Leader send_message 目标 guard：经 ClusterEngine.isLeaderTeamMemberTarget 只放行本队当前成员，成员变化实时生效", () => {
  const members = [
    { subagentId: "member-a", label: "researcher" },
    { subagentId: "member-b", label: "复核员" },
  ];
  const engineStub = {
    runner: {
      teams: {
        peek: (leadSessionId) => (leadSessionId === "leader-1" ? { members } : null),
      },
    },
  };
  const allowed = (target) => ClusterEngine.prototype.isLeaderTeamMemberTarget.call(engineStub, "leader-1", target);
  assert.equal(allowed("member-a"), true, "按 subagentId 匹配");
  assert.equal(allowed("researcher"), true, "按 label 匹配");
  assert.equal(allowed("parent/researcher"), true, "接受 parent/name 取末段");
  assert.equal(allowed("复核员"), true);
  assert.equal(allowed("lead"), false);
  assert.equal(allowed("leader-1"), false);
  assert.equal(allowed(""), false);
  assert.equal(allowed("outsider"), false);
  assert.equal(allowed("parent/outsider"), false);
  assert.equal(allowed(null), false);

  const { agent, ctx, scoped } = makeAgentFixture("leader-1");
  const receipt = applyManagedWhitelistSync({
    ctx,
    sessionId: "leader-1",
    profileKey: "leader",
    isTargetAllowed: allowed,
  });
  assert.equal(receipt.ok, true, receipt.error || receipt.reason || "");
  assert.equal(scoped.state.guards.length, 1);
  assert.equal(scoped.tools.checkGuards({ name: "send_message", arguments: { agent: "member-a" } }), undefined);
  assert.equal(scoped.tools.checkGuards({ name: "send_message", arguments: { agent: "researcher" } }), undefined);
  const denied = scoped.tools.checkGuards({ name: "send_message", arguments: { agent: "outsider" } });
  assert.equal(denied.info.code, "LEADER_SEND_TARGET_DENIED");
  assert.match(denied.reason, /仅限发给本团队当前成员/);
  const missing = scoped.tools.checkGuards({ name: "send_message", arguments: {} });
  assert.equal(missing.info.code, "LEADER_SEND_TARGET_DENIED");
  assert.match(missing.reason, /缺少目标 agent 参数/);
  assert.equal(scoped.tools.checkGuards({ name: "list_agents", arguments: { agent: "outsider" } }), undefined);

  // 团队名册变化无需重装 surface：guard 闭包每次求值都走引擎当前成员名单。
  members.push({ subagentId: "member-c", label: "审核者" });
  assert.equal(scoped.tools.checkGuards({ name: "send_message", arguments: { agent: "member-c" } }), undefined);
  assert.equal(scoped.tools.checkGuards({ name: "send_message", arguments: { agent: "审核者" } }), undefined);

  const direct = createLeaderSendMessageGuard(allowed);
  assert.equal(direct({ name: "send_message", arguments: { agent: "member-b" } }), undefined);
  assert.equal(direct({ name: "send_message", arguments: { agent: "outsider" } }).info.code, "LEADER_SEND_TARGET_DENIED");
  assert.equal(direct({ name: "web_fetch", arguments: { agent: "outsider" } }), undefined);
});

test("连续角色切换：同一 agent 先释放旧 layer 再整批装新层，最终只存活 1 层 restrict 且 narrow own 无 duplicate", () => {
  const { agent, ctx, scoped, sp } = makeAgentFixture("agent-switch");
  const first = applyManagedWhitelistSync({
    ctx,
    sessionId: "agent-switch",
    profileKey: "leader",
    valuesRole: "leader",
  });
  assert.equal(first.ok, true, first.error || first.reason || "");
  assert.equal(scoped.state.layers.length, 1);
  assert.equal(scoped.state.layers[0].kind, "allow");
  assert.deepEqual([...scoped.state.layers[0].names].sort(), [...LEADER_ALLOW].sort());
  assert.equal(scoped.state.guards.length, 1);
  assert.equal(sp.contexts.has("agent-cluster:leader-values-baseline"), true);
  assert.equal(scoped.tools.get("cluster_task").parameters.properties.action.enum.includes("start"), false);

  const second = applyManagedWhitelistSync({
    ctx,
    sessionId: "agent-switch",
    profileKey: "worker",
  });
  assert.equal(second.ok, true, second.error || second.reason || "");
  assert.equal(second.installed, true);
  assert.equal(scoped.state.layers.length, 1, "旧层已释放，只存活 1 层 restrict");
  assert.equal(scoped.state.layers[0].kind, "allow");
  assert.deepEqual([...scoped.state.layers[0].names].sort(), [...WORKER_ALLOW].sort());
  assert.equal(scoped.state.layers[0].names.has("send_message"), false);
  assert.equal(scoped.state.guards.length, 0, "Leader 目标 guard 随旧层释放");
  assert.equal(scoped.state.own.size, 0, "Leader 窄 cluster_task 已 unregister");
  assert.equal(scoped.state.restrictCalls.length, 2);
  assert.equal(scoped.state.registerCalls, 1, "切换时释放旧 own 后 worker 不再注册，未发生 duplicate");

  const events = scoped.state.events;
  const leaderRestrictAt = events.indexOf("restrict:allow:1");
  const leaderDisposeAt = events.indexOf("dispose:allow:1");
  const workerRestrictAt = events.indexOf("restrict:allow:2");
  assert.ok(leaderRestrictAt >= 0 && leaderDisposeAt >= 0 && workerRestrictAt >= 0);
  assert.ok(leaderDisposeAt > leaderRestrictAt);
  assert.ok(leaderDisposeAt < workerRestrictAt, "必须先释放旧层再装新层");
  assert.equal(events.includes("unregister:cluster_task"), true);
  assert.equal(events.includes("dispose-guard:1"), true);

  assert.equal(sp.contexts.size, 2);
  assert.deepEqual([...sp.contexts.keys()], ["agent-cluster:standing-rules", "agent-cluster:node-values-baseline"]);
  const valuesSpec = sp.contexts.get("agent-cluster:node-values-baseline");
  assert.equal(valuesSpec.order, 234);
  assert.equal(valuesSpec.required, true);
  assert.equal(valuesSpec.text({}), valuesRoleBlock("worker"));
  assert.equal(scoped.tools.get("cluster_task"), undefined);
  assert.equal(scoped.tools.get("send_message"), undefined);
  assert.equal(scoped.tools.get("bash") !== undefined, true);
  assert.equal(scoped.state.layers[0].names.has("bash"), true);
});

test("成员面 + 身份 guidance：基础工作工具白名单、所有治理/通信工具不可见，identity 注入 3 条 worker 行为准则", () => {
  const subagents = {
    namesOf: () => ({ self: "证据复核员", parent: "lead-1" }),
  };
  const { agent, ctx, scoped, sp } = makeAgentFixture("member-1", {
    preRegistered: ["subagent:delegation"],
    subagents,
  });
  const surface = applyManagedWhitelistSync({
    ctx,
    sessionId: "member-1",
    profileKey: "worker",
    includeValuesContext: false,
  });
  assert.equal(surface.ok, true, surface.error || surface.reason || "");
  assert.equal(surface.profileKey, "worker");
  assert.deepEqual(surface.allow, WORKER_ALLOW);
  assert.deepEqual([...surface.verifiedAbsent].sort(), [...WORKER_HIDE_PROBES].sort());
  assert.equal(sp.suppressed.active, true, "worker surface 抑制运行期 context");

  const visibleNames = scoped.tools.getAll().map((item) => item.name).sort();
  assert.deepEqual(visibleNames, [...WORKER_ALLOW].sort());
  for (const hidden of [
    "send_message", "list_agents", "subagent", "subagent_fork", "cluster_task", "cluster_task",
    "cluster_team", "workflow", "ask_user_question", "present", "schedule_create", "plugin_manager",
  ]) {
    assert.equal(scoped.tools.get(hidden), undefined, `成员读不到 ${hidden}`);
  }
  assert.equal(scoped.tools.get("write") !== undefined, true);
  assert.equal(scoped.tools.get("apply_patch") !== undefined, true);

  const guidance = installMemberGuidanceSync({ ctx, sessionId: "member-1" });
  assert.equal(guidance.ok, true, guidance.error || guidance.reason || "");
  assert.equal(guidance.ok, true);
  assert.equal(guidance.context, MEMBER_IDENTITY_CONTEXT);
  assert.equal(guidance.mechanism, "agent.ctx.systemPrompt.context");
  assert.equal(guidance.order, 120);
  assert.equal(guidance.required, true);
  assert.equal(guidance.interpolate, false);
  assert.equal(typeof guidance.release, "function");

  const identitySpec = sp.contexts.get(MEMBER_IDENTITY_CONTEXT);
  assert.ok(identitySpec);
  assert.equal(identitySpec.required, true);
  assert.equal(identitySpec.interpolate, false);
  const text = identitySpec.text({});
  assert.match(text, /你是受管执行成员（名字：证据复核员）：最终结果直接写在最终回复里，会自动交回给派活的上级。/);
  assert.match(text, /^【行为准则】$/m);
  assert.match(text, /^- 实事求是：/m);
  assert.match(text, /^- 诚信守界：/m);
  const valuesPart = text.slice(text.indexOf("【行为准则】"));
  const bulletLines = valuesPart.split("\n").slice(1).filter(Boolean);
  assert.equal(bulletLines.length, 3, "worker 行为准则 3 条（含勤俭可持续防膨胀纪律）");
  assert.deepEqual(bulletLines.map((line) => line.slice(2, line.indexOf("："))), ["实事求是", "诚信守界", "勤俭可持续"]);
  assert.doesNotMatch(text, /send_message/);
  assert.equal(text.endsWith(valuesRoleBlock("worker")), true);

  // identity 是 required：即使宿主 optional delegation 被抑制，identity 仍留在装配结果里。
  assert.deepEqual(sp.systemPrompt.refreshContext(), ["agent-cluster:standing-rules", MEMBER_IDENTITY_CONTEXT]);
  assert.equal(sp.contexts.has("subagent:delegation"), true, "宿主原有 delegation 段不被删除");

  guidance.release();
  guidance.release();
  assert.equal(sp.contexts.has(MEMBER_IDENTITY_CONTEXT), false);
  assert.equal(sp.contexts.has("subagent:delegation"), true);
  assert.equal(sp.suppressed.disposed, 1, "guidance 释放自己的 suppressor 一次");
  assert.deepEqual(sp.disposed, [MEMBER_IDENTITY_CONTEXT]);

  // 独立验证 guidance 释放后宿主 optional delegation 恢复可见（不受 whitelist 抑制干扰的干净 agent）。
  const clean = makeAgentFixture("member-clean", { preRegistered: ["subagent:delegation"] });
  const cleanGuidance = installMemberGuidanceSync({ ctx: clean.ctx, sessionId: "member-clean" });
  assert.equal(cleanGuidance.ok, true);
  assert.deepEqual(clean.sp.systemPrompt.refreshContext(), [MEMBER_IDENTITY_CONTEXT]);
  cleanGuidance.release();
  assert.deepEqual(clean.sp.systemPrompt.refreshContext(), ["subagent:delegation"]);
  assert.equal(clean.sp.suppressed.active, false);
  assert.equal(clean.sp.suppressed.disposed, 1);
  assert.equal(agent.id, "member-1");
  releaseManagedWhitelistForAgent(agent);
  assert.equal(sp.suppressed.active, false, "释放 whitelist 后抑制也解除");
  assert.equal(sp.contexts.size, 1, "仅剩宿主原有 delegation 段");
});

test("TeamRegistry：beginTeamAssignment 清空上一轮成员/拒绝/违规并保留累计 tokens；违规不改正常交付状态", async () => {
  const registry = new TeamRegistry({
    maxTeamSize: 4,
    cancelMember: async () => ({ canceled: true }),
  });
  registry.registerLead({
    leadSessionId: "lead-1",
    campaignId: "camp-1",
    nodeId: "node-1",
    unitId: "unit-1",
    teamSize: 2,
    at: "2026-01-01T00:00:00.000Z",
  });
  const start = (id, restrict) => registry.onHostEvent({
    info: { id, parentSessionId: "lead-1", provider: "agent-cluster" },
    phase: "start",
    at: "2026-01-01T00:00:01.000Z",
    restrict,
  });
  const failedStart = start("member-bad", () => { throw new Error("restrict down"); });
  assert.equal(failedStart.accepted, false);
  assert.equal(failedStart.violation.code, "member_surface_failed");
  const okStart = start("member-ok", () => ({
    ok: true,
    profileKey: "worker",
    allow: WORKER_ALLOW,
    verifiedAbsent: WORKER_HIDE_PROBES,
  }));
  assert.equal(okStart.accepted, true);
  const overStart = start("member-over", () => ({ ok: true }));
  assert.equal(overStart.accepted, false);
  assert.equal(overStart.violation.code, "team_size_exceeded");
  registry.onHostEvent({
    info: { id: "member-ok", parentSessionId: "lead-1", provider: "agent-cluster" },
    phase: "end",
    at: "2026-01-01T00:00:02.000Z",
  });

  const before = registry.peek("lead-1");
  assert.deepEqual(before.violations.map((item) => item.code), ["member_surface_failed", "team_size_exceeded"]);
  assert.equal(before.members.length, 2);
  assert.equal(before.rejected.length, 1, "裁剪失败成员留在 members，只有超员拒绝进 rejected");
  assert.equal(before.memberCount, 2);
  assert.equal(registry.isManagedSession("member-ok"), true);
  assert.equal(registry.isManagedSession("member-bad"), false, "裁剪失败成员不进 memberToLead");

  const usageBySession = {
    "lead-1": { input: 10, output: 5, cached: 1 },
    "member-ok": { input: 7, output: 3, cached: 0 },
  };
  const tracker = {
    snapshot: (sessionId) => ({
      usage: usageBySession[sessionId] || { input: 0, output: 0, cached: 0 },
      actualModel: { provider: "p", model: "m" },
    }),
  };
  const snap = registry.snapshotTeamUsage("lead-1", { tracker, at: "2026-01-01T00:00:03.000Z" });
  assert.deepEqual(snap.tokens, { input: 17, output: 8, cached: 1 });

  const nextRound = registry.beginTeamAssignment("lead-1", {
    teamSize: 2,
    workerLimit: 1,
    at: "2026-01-01T00:00:04.000Z",
  });
  assert.deepEqual(nextRound.members, []);
  assert.deepEqual(nextRound.rejected, []);
  assert.deepEqual(nextRound.recoveries, []);
  assert.deepEqual(nextRound.violations, []);
  assert.equal(nextRound.memberCount, 0);
  assert.deepEqual(nextRound.tokens, { input: 17, output: 8, cached: 1 }, "清名册不动累计 tokens");
  assert.equal(nextRound.status, "open");
  assert.equal(nextRound.workerLimit, 1);
  assert.equal(registry.isManagedSession("member-ok"), false);
  assert.equal(registry.isManagedSession("member-bad"), false);

  const cleanStart = start("member-new", () => ({
    ok: true,
    profileKey: "worker",
    allow: WORKER_ALLOW,
    verifiedAbsent: WORKER_HIDE_PROBES,
  }));
  assert.equal(cleanStart.accepted, true);
  registry.onHostEvent({
    info: { id: "member-new", parentSessionId: "lead-1", provider: "agent-cluster" },
    phase: "end",
    at: "2026-01-01T00:00:05.000Z",
  });
  const finalized = registry.finalizeLead("lead-1", {
    tracker,
    status: "completed",
    at: "2026-01-01T00:00:06.000Z",
  });
  assert.equal(finalized.status, "closed");
  assert.equal(finalized.resultStatus, "completed");
  assert.equal(finalized.closeReason, "completed");
  assert.deepEqual(finalized.violations, []);

  // 另一支带违规的团队按实际结果 completed 收口：违规仅作审计保留，不改写 resultStatus/closeReason。
  registry.registerLead({
    leadSessionId: "lead-2",
    campaignId: "camp-2",
    nodeId: "node-2",
    unitId: "unit-2",
    teamSize: 1,
    at: "2026-01-01T00:00:07.000Z",
  });
  const violation = registry.onHostEvent({
    info: { id: "ghost-member", parentSessionId: "lead-2", provider: "agent-cluster" },
    phase: "start",
    at: "2026-01-01T00:00:08.000Z",
    restrict: () => { throw new Error("restrict boom"); },
  });
  assert.equal(violation.violation.code, "member_surface_failed");
  const finalizedWithViolation = registry.finalizeLead("lead-2", {
    tracker: null,
    status: "completed",
    at: "2026-01-01T00:00:09.000Z",
  });
  assert.equal(finalizedWithViolation.status, "closed");
  assert.equal(finalizedWithViolation.resultStatus, "completed");
  assert.equal(finalizedWithViolation.closeReason, "completed");
  assert.deepEqual(finalizedWithViolation.violations.map((item) => item.code), ["member_surface_failed"]);
});

test("PersistentTeamRegistry.recordViolations：累计超过 200 条不抛错，按环形保留最新 200 条且序列化往返一致", () => {
  const baseTime = Date.parse("2026-01-01T00:00:00.000Z");
  let tick = 0;
  const registry = new PersistentTeamRegistry({
    now: () => baseTime + (tick += 1000),
    makeId: () => "team-violation-ring",
  });
  const team = registry.hire({
    workspaceId: "ws-ring",
    name: "证据巡检常驻组",
    charter: "持续复核证据与违规记录",
    maxWorkers: 2,
    leaderSessionId: "lead-ring",
    leaderName: "证据组长",
    at: "2026-01-01T00:00:00.000Z",
  });
  assert.equal(team.violations, undefined, "v2 新团队无违规时不写字段");

  for (let batchStart = 0; batchStart < 300; batchStart += 100) {
    const violations = Array.from({ length: 100 }, (_, offset) => ({
      code: "member_forbidden_tool",
      at: new Date(baseTime + (batchStart + offset) * 1000).toISOString(),
      subagentId: `member-${batchStart + offset}`,
      tool: "workflow",
      callId: `call-${batchStart + offset}`,
    }));
    assert.doesNotThrow(() => {
      registry.recordViolations({ teamId: team.id, violations, at: new Date(baseTime + batchStart * 1000).toISOString() });
    });
  }

  const saved = registry.get(team.id);
  assert.equal(saved.violations.length, 200, "硬上限 200");
  assert.equal(saved.violations[0].subagentId, "member-100", "最旧 100 条被淘汰");
  assert.equal(saved.violations[199].subagentId, "member-299", "最新一条在尾部");
  assert.deepEqual(
    saved.violations.map((item) => item.subagentId),
    Array.from({ length: 200 }, (_, index) => `member-${index + 100}`),
    "保留连续的最新 200 条",
  );
  assert.equal(saved.violations[199].callId, "call-299");
  assert.equal(saved.revision >= 4, true);
  assert.equal(JSON.stringify(saved).includes("message"), false, "只存安全字段，不存原始 message/参数");

  const restored = PersistentTeamRegistry.fromJSON(registry.toJSON());
  const roundTrip = restored.get(team.id);
  assert.equal(roundTrip.violations.length, 200);
  assert.deepEqual(roundTrip.violations, saved.violations);

  // 重复键幂等：再写同一条不增加新记录，也不越过上限。
  registry.recordViolations({
    teamId: team.id,
    violations: [{ code: "member_forbidden_tool", at: "2026-01-01T01:00:00.000Z", subagentId: "member-299", tool: "workflow", callId: "call-299" }],
    at: "2026-01-01T01:00:01.000Z",
  });
  assert.equal(registry.get(team.id).violations.length, 200);
});
