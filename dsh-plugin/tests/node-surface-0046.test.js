/**
 * node-surface-0046.test.js — 角色窄 schema 切换、Leader send_message 目标 guard、
 * 成员中文身份 + 价值观 context + 宿主 subagent:delegation 遮蔽。
 */
import test from "node:test";
import assert from "node:assert/strict";

import {
  narrowClusterTaskSchema,
  createLeaderSendMessageGuard,
  applyNodeSurface,
  applyNodeSurfaceSync,
  nodeSurfaceDenyFor,
  installMemberGuidanceSync,
  memberIdentityGuidanceText,
  MEMBER_IDENTITY_CONTEXT,
  MEMBER_DELEGATION_CONTEXT,
} from "../lib/node-surface.js";
import { valuesRoleBlock } from "../lib/values-core.js";

const ALL_ACTIONS = ["plan", "start", "list", "view", "next", "complete", "report", "stop"];
const ALL_PARAM_NAMES = [
  "goal", "doneWhen", "model", "boundary", "teamId", "planId", "items", "schedule", "gates",
  "workspaceId", "objective", "sponsor", "expiresAt", "writeScope", "claimId", "result", "summary",
  "evidence", "northStar", "northStars", "funnel", "changedFiles", "itemId", "taskId", "reason", "kind", "text",
  "metric", "key", "label", "value", "unit", "asOf", "sinceSeq", "limit",
];

function baseClusterTaskDefinition() {
  const properties = { action: { type: "string", enum: [...ALL_ACTIONS], description: "all actions" } };
  for (const name of ALL_PARAM_NAMES) properties[name] = { type: "string" };
  return {
    name: "cluster_task",
    description: "全量 cluster_task",
    parameters: { type: "object", properties, required: ["action"] },
    execute: () => "ok",
  };
}

/** fake tools：own 层同名已存在时 register 抛 duplicate；disposer 记录调用并删除 own。 */
function schemaTools() {
  const globalDef = baseClusterTaskDefinition();
  const own = new Map();
  const registered = [];
  const disposed = [];
  const tools = {
    get(name) {
      if (own.has(name)) return own.get(name);
      return name === "cluster_task" ? globalDef : undefined;
    },
    register(definition) {
      if (own.has(definition.name)) throw new Error(`duplicate tool ${definition.name}`);
      own.set(definition.name, definition);
      registered.push(definition);
      return () => {
        disposed.push(definition.name);
        if (own.get(definition.name) === definition) own.delete(definition.name);
      };
    },
  };
  return { tools, own, registered, disposed, globalDef };
}

test("narrowClusterTaskSchema：参数 properties 按角色 action 白名单裁剪，verifier task=[] 返回 null", () => {
  const { tools, registered } = schemaTools();
  const agent = {};
  const owner = narrowClusterTaskSchema({ tools, agent, role: "projectOwner" });
  assert.equal(owner.ok, true);
  assert.equal(owner.applied, true);
  assert.deepEqual(owner.actions, ["plan", "start", "list", "view", "report", "stop", "resume"]);
  const ownerProps = Object.keys(tools.get("cluster_task", agent).parameters.properties);
  // complete/next 专属参数被裁掉；stop 仍保留 claimId（设计上 projectOwner 可用 stop）。
  for (const removed of ["changedFiles", "result", "summary", "itemId"]) {
    assert.equal(ownerProps.includes(removed), false, `Owner 不应看到 ${removed}`);
  }
  assert.ok(ownerProps.includes("northStars"), "Owner report 应暴露 northStars 参数");
  assert.ok(ownerProps.includes("taskId"));

  const second = schemaTools();
  const leader = narrowClusterTaskSchema({ tools: second.tools, agent: {}, role: "leader" });
  assert.equal(leader.ok, true);
  assert.deepEqual(leader.actions, ["list", "view", "next", "complete", "report", "stop"]);
  const leaderProps = Object.keys(second.tools.get("cluster_task", {}).parameters.properties);
  for (const removed of ["goal", "planId", "gates", "schedule"]) {
    assert.equal(leaderProps.includes(removed), false, `Leader 不应看到 ${removed}`);
  }
  for (const removed of ["metric", "northStar", "northStars", "funnel"]) {
    assert.equal(leaderProps.includes(removed), false, `Leader 不应看到项目种子 ${removed}`);
  }
  assert.ok(leaderProps.includes("taskId"));

  const third = schemaTools();
  const verifier = narrowClusterTaskSchema({ tools: third.tools, agent: {}, role: "verifier" });
  assert.equal(verifier, null, "verifier.task=[] 不注册 cluster_task 窄 schema");
  assert.equal(third.registered.length, 0);
});

test("narrowClusterTaskSchema：preOwner 用认领入口（仅 plan/start），同 agent 切 leader 重注册释放旧定义且 properties 切换", () => {
  const { tools, registered, disposed } = schemaTools();
  const agent = {};
  const preOwner = narrowClusterTaskSchema({ tools, agent, role: "preOwner" });
  assert.equal(preOwner.ok, true);
  assert.equal(preOwner.applied, true);
  assert.deepEqual(preOwner.actions, ["plan", "start"]);
  const preOwnerDef = tools.get("cluster_task", agent);
  assert.deepEqual(preOwnerDef.parameters.properties.action.enum, ["plan", "start"]);
  assert.deepEqual(preOwnerDef.description, "工作区尚无在岗项目负责人时的认领入口（仅可用 plan/start）");
  const preOwnerProps = Object.keys(preOwnerDef.parameters.properties).sort();
  assert.deepEqual(preOwnerProps, ["action", "boundary", "doneWhen", "goal", "items", "model", "teamId"]);

  // 同 agent 同角色重复调用：不重复注册。
  const again = narrowClusterTaskSchema({ tools, agent, role: "preOwner" });
  assert.equal(again.ok, true);
  assert.equal(again.applied, false);
  assert.equal(again.reason, "role_schema_already_narrowed");
  assert.equal(registered.length, 1);
  assert.deepEqual(disposed, []);

  // 切到 Leader：先释放旧 own 定义再注册新定义，回读 properties 已切到 Leader。
  const leader = narrowClusterTaskSchema({ tools, agent, role: "leader" });
  assert.equal(leader.ok, true, leader.reason || leader.error || "");
  assert.equal(leader.applied, true);
  assert.deepEqual(disposed, ["cluster_task"], "旧定义被释放后再注册（未抛 duplicate）");
  assert.equal(registered.length, 2);
  const leaderDef = tools.get("cluster_task", agent);
  assert.deepEqual(leaderDef.parameters.properties.action.enum, ["list", "view", "next", "complete", "report", "stop"]);
  const leaderProps = Object.keys(leaderDef.parameters.properties);
  assert.equal(leaderProps.includes("goal"), false);
  assert.equal(leaderProps.includes("planId"), false);
  assert.equal(leaderProps.includes("gates"), false);
  assert.equal(leaderProps.includes("schedule"), false);
  for (const kept of ["taskId", "claimId", "kind", "text", "evidence"]) {
    assert.ok(leaderProps.includes(kept), `Leader 应保留 ${kept}`);
  }
  // 回读仍能拿到 same-as-expected schema（未触发 role_schema_unverified）。
  assert.equal(leader.mechanism, "agent.ctx.tools.register");
});

test("narrowClusterTaskSchema：外部已占同名 own 定义 → register duplicate 时 fail-closed role_schema_register_failed", () => {
  const { tools } = schemaTools();
  tools.register({ name: "cluster_task", description: "外部定义", parameters: baseClusterTaskDefinition().parameters });
  const failed = narrowClusterTaskSchema({ tools, agent: {}, role: "preOwner" });
  // 外部定义是完整 enum：readback 不等于 preOwner 窄 schema → 尝试 register → duplicate → 失败。
  assert.equal(failed.ok, false);
  assert.equal(failed.reason, "role_schema_register_failed");
  assert.match(failed.error, /duplicate/);
});

test("createLeaderSendMessageGuard：只拦 send_message，目标未授权/缺失/回调非函数都拒绝", () => {
  const allowed = new Set(["member-a", "member-b"]);
  const guard = createLeaderSendMessageGuard((target) => allowed.has(target));
  assert.equal(guard({ name: "read", arguments: {} }), undefined);
  assert.equal(guard({ name: "send_message", arguments: { agent: " member-a " } }), undefined);
  const denied = guard({ name: "send_message", arguments: { agent: "outsider" } });
  assert.equal(denied.reason, "send_message 仅限发给本团队当前成员（可用 list_agents 查看；若属刚超盒但仍 running 的残留成员，传其 sessionId 可经父链核验放行）");
  assert.deepEqual(denied.info, { code: "LEADER_SEND_TARGET_DENIED" });
  const missing = guard({ name: "send_message", arguments: { agent: "  " } });
  assert.equal(missing.reason, "send_message 缺少目标 agent 参数");
  assert.deepEqual(missing.info, { code: "LEADER_SEND_TARGET_DENIED" });
  // 回调缺失/非函数：fail-closed，一律拒绝。
  assert.equal(createLeaderSendMessageGuard(undefined)({ name: "send_message", arguments: { agent: "member-a" } }).info.code, "LEADER_SEND_TARGET_DENIED");
  assert.equal(createLeaderSendMessageGuard("not-a-function")({ name: "send_message", arguments: { agent: "member-a" } }).reason, "send_message 仅限发给本团队当前成员（可用 list_agents 查看；若属刚超盒但仍 running 的残留成员，传其 sessionId 可经父链核验放行）");
});

function leaderSurfaceFixture({ withGuard = true } = {}) {
  const visible = ["subagent", "send_message", "list_agents", "cluster_task", "cluster_peers", "cluster_peer_send", "read"];
  const defs = new Map();
  defs.set("cluster_task", baseClusterTaskDefinition());
  for (const name of visible) if (!defs.has(name)) defs.set(name, { name, parameters: { type: "object", properties: {} } });
  const hidden = new Set();
  const own = new Map();
  const guards = [];
  let guardCalls = 0;
  const tools = {
    restrict({ deny }) {
      for (const name of deny) hidden.add(name);
      return () => {};
    },
    get(name) {
      if (own.has(name)) return own.get(name);
      if (hidden.has(name)) return undefined;
      return defs.get(name);
    },
    register(definition) {
      if (own.has(definition.name)) throw new Error(`duplicate tool ${definition.name}`);
      own.set(definition.name, definition);
      return () => {
        if (own.get(definition.name) === definition) own.delete(definition.name);
      };
    },
  };
  if (withGuard) {
    tools.guard = (fn) => {
      guardCalls += 1;
      guards.push(fn);
      return () => {};
    };
    tools.checkGuards = (exec) => {
      for (const guard of guards) {
        const verdict = guard(exec);
        if (verdict) return verdict;
      }
      return undefined;
    };
  }
  const agent = { id: "leader-1", ctx: { tools } };
  const ctx = { agents: { get: (id) => (id === "leader-1" ? agent : null) } };
  return { ctx, agent, tools, defs, guards, guardCalls: () => guardCalls };
}

test("applyNodeSurfaceSync：Leader 保留 send_message 时装目标 guard（同一 tools 只装一次并更新闭包）；guard 缺失不判失败", () => {
  const f = leaderSurfaceFixture();
  const deny = nodeSurfaceDenyFor({ teamRole: "lead" });
  assert.equal(deny.includes("send_message"), false);
  const allowA = (target) => target === "member-a";
  const first = applyNodeSurfaceSync({ ctx: f.ctx, sessionId: "leader-1", deny, role: "leader", isLeaderSendTargetAllowed: allowA });
  assert.equal(first.ok, true, first.error || first.reason || "");
  assert.equal(first.sendTargetGuard, true);
  assert.equal(f.guards.length, 1);
  assert.equal(f.tools.checkGuards({ name: "send_message", arguments: { agent: "member-a" } }), undefined);
  assert.equal(f.tools.checkGuards({ name: "send_message", arguments: { agent: "outsider" } }).info.code, "LEADER_SEND_TARGET_DENIED");

  // 重复调用：不叠加 guard 层，只把 holder.fn 换成新闭包。
  const allowB = (target) => target === "member-b";
  const second = applyNodeSurfaceSync({ ctx: f.ctx, sessionId: "leader-1", deny, role: "leader", isLeaderSendTargetAllowed: allowB });
  assert.equal(second.ok, true);
  assert.equal(second.sendTargetGuard, true);
  assert.equal(f.guards.length, 1, "同一 tools 只安装一次 guard");
  assert.equal(f.guardCalls(), 1);
  assert.equal(f.tools.checkGuards({ name: "send_message", arguments: { agent: "member-b" } }), undefined);
  assert.equal(f.tools.checkGuards({ name: "send_message", arguments: { agent: "member-a" } }).info.code, "LEADER_SEND_TARGET_DENIED");

  const noGuard = leaderSurfaceFixture({ withGuard: false });
  const skipped = applyNodeSurfaceSync({ ctx: noGuard.ctx, sessionId: "leader-1", deny, role: "leader", isLeaderSendTargetAllowed: allowA });
  assert.equal(skipped.ok, true, "guard 缺失不据此判 node surface 失败");
  assert.equal(skipped.sendTargetGuard, undefined);
  assert.equal(skipped.roleSchema.applied, true);
});

test("installMemberGuidanceSync：中文身份 + worker 价值观（可传自定义 cards）+ 抑制宿主 optional delegation + 可选 suppressor 一并释放", () => {
  const contexts = new Map();
  const disposed = [];
  let suppressCalls = 0;
  let suppressDisposed = 0;
  let runtimeSuppressed = false;
  // 模拟宿主已在同一 agent scope 注册的英文 subagent:delegation（optional context）。
  contexts.set(MEMBER_DELEGATION_CONTEXT, {
    name: MEMBER_DELEGATION_CONTEXT,
    order: 87,
    required: false,
    text: () => "You can still message other agents with send_message.",
  });
  const systemPrompt = {
    getContextOrder(name) {
      assert.equal(name, "SUBAGENT_DELEGATION");
      return 88;
    },
    context(spec) {
      if (contexts.has(spec.name)) throw new Error(`duplicate context ${spec.name}`);
      contexts.set(spec.name, spec);
      return () => {
        if (contexts.get(spec.name) === spec) {
          contexts.delete(spec.name);
          disposed.push(spec.name);
        }
      };
    },
    suppressRuntimeContext() {
      suppressCalls += 1;
      runtimeSuppressed = true;
      return () => { runtimeSuppressed = false; suppressDisposed += 1; };
    },
    refreshContext() {
      return [...contexts.values()]
        .filter((spec) => spec.required === true || !runtimeSuppressed)
        .map((spec) => spec.name);
    },
  };
  const agent = { id: "member-1", ctx: { systemPrompt } };
  const ctx = {
    agents: { get: (id) => (id === "member-1" ? agent : null) },
    subagents: { namesOf: () => ({ self: "auditor", parent: "lead" }) },
  };
  const cards = [
    { id: "facts", name: "实事求是", core: "有据才说，错了就改。", behaviors: [], counter: "" },
    { id: "integrity", name: "诚信守界", core: "红线不交易，签字不代劳。", behaviors: [], counter: "" },
  ];
  const receipt = installMemberGuidanceSync({ ctx, sessionId: "member-1", cards });
  assert.equal(receipt.ok, true);
  assert.equal(receipt.context, MEMBER_IDENTITY_CONTEXT);
  assert.equal(receipt.order, 88);
  // 同 scope 已有宿主 delegation：只能新增 identity，不能再次注册同名段（否则 duplicate）。
  assert.deepEqual([...contexts.keys()].sort(), [MEMBER_DELEGATION_CONTEXT, MEMBER_IDENTITY_CONTEXT].sort());
  assert.equal(contexts.get(MEMBER_DELEGATION_CONTEXT).text(), "You can still message other agents with send_message.");
  assert.equal(receipt.required, true);
  assert.equal(receipt.interpolate, false);
  const identity = contexts.get(MEMBER_IDENTITY_CONTEXT);
  assert.equal(identity.required, true);
  assert.equal(identity.interpolate, false);
  const text = identity.text({});
  assert.equal(
    text,
    `${memberIdentityGuidanceText({ self: "auditor" })}\n\n${valuesRoleBlock("worker", { cards })}`,
  );
  assert.match(text, /^- 实事求是：/m);
  assert.match(text, /^- 诚信守界：/m);
  assert.doesNotMatch(text, /Do not call|You can still message/);
  assert.equal(suppressCalls, 1);
  // required 的 identity 留在装配结果里，optional 的宿主 delegation 被抑制掉。
  assert.deepEqual(systemPrompt.refreshContext(), [MEMBER_IDENTITY_CONTEXT]);

  receipt.release();
  receipt.release();
  assert.deepEqual(disposed, [MEMBER_IDENTITY_CONTEXT]);
  assert.equal(contexts.has(MEMBER_DELEGATION_CONTEXT), true, "不删除宿主原有 delegation 段");
  assert.equal(suppressDisposed, 1, "suppressor 只释放一次");
  assert.equal(runtimeSuppressed, false);
});

/**
 * allow 白名单模式 fixture：DSH 新宿主对 allow 中的未知继承工具抛
 * `names unknown inherited tool ...; known inherited tools: ...`；成功后只保留 allow 集合可见。
 */
function allowSurfaceFixture() {
  const known = ["subagent", "send_message", "list_agents", "cluster_task", "cluster_peers", "cluster_peer_send", "read", "workflow"];
  const defs = new Map();
  defs.set("cluster_task", baseClusterTaskDefinition());
  for (const name of known) if (!defs.has(name)) defs.set(name, { name, parameters: { type: "object", properties: {} } });
  let visible = new Set(known);
  const restrictCalls = [];
  const tools = {
    restrict(filter) {
      restrictCalls.push(filter);
      if (Array.isArray(filter?.allow)) {
        const unknown = filter.allow.filter((name) => !known.includes(name));
        if (unknown.length) {
          throw new Error(`tools.restrict() names unknown inherited tool ${unknown.join(", ")}; known inherited tools: ${known.join(", ")}`);
        }
        visible = new Set(filter.allow);
        return () => {};
      }
      if (Array.isArray(filter?.deny)) {
        for (const name of filter.deny) visible.delete(name);
        return () => {};
      }
      throw new Error("restrict filter must carry allow or deny");
    },
    get(name) {
      if (!visible.has(name)) return undefined;
      return defs.get(name);
    },
    register(definition) {
      defs.set(definition.name, definition);
      visible.add(definition.name);
      return () => {
        if (defs.get(definition.name) === definition) defs.delete(definition.name);
        visible.delete(definition.name);
      };
    },
  };
  const agent = { id: "node-1", ctx: { tools } };
  const ctx = { agents: { get: (id) => (id === "node-1" ? agent : null) } };
  return { ctx, agent, tools, restrictCalls, visible: () => visible };
}

test("applyNodeSurfaceSync：allow 白名单模式解析 known inherited tools 报错并取交集重试，receipt 记 allow + 有效 deny", () => {
  const f = allowSurfaceFixture();
  const receipt = applyNodeSurfaceSync({
    ctx: f.ctx,
    sessionId: "node-1",
    allow: ["send_message", "subagent", "ghost.tool", "list_agents"],
    deny: ["workflow", "send_message", "subagent"],
  });
  assert.equal(receipt.ok, true, receipt.error || "");
  assert.deepEqual(receipt.allow, ["send_message", "subagent", "list_agents"]);
  assert.deepEqual(receipt.ignored, ["ghost.tool"]);
  // 显式 deny 中与 allow 冲突的项以 allow 优先，只剩 workflow 需要确认已消失。
  assert.deepEqual(receipt.denied, ["workflow"]);
  assert.deepEqual(receipt.verifiedAbsent, ["workflow"]);
  assert.equal(f.visible().has("workflow"), false);
  assert.equal(f.visible().has("send_message"), true);
  assert.equal(f.restrictCalls.length, 2, "unknown allow 报错后取交集重试一次");
  assert.deepEqual(f.restrictCalls[0], { allow: ["send_message", "subagent", "ghost.tool", "list_agents"] });
  assert.deepEqual(f.restrictCalls[1], { allow: ["send_message", "subagent", "list_agents"] });
});

test("applyNodeSurface：async allow 白名单模式同样识别 known inherited tools 并收录 allow", async () => {
  const f = allowSurfaceFixture();
  const receipt = await applyNodeSurface({
    ctx: f.ctx,
    sessionId: "node-1",
    allow: ["send_message", "subagent", "ghost.tool", "list_agents"],
    deny: ["workflow", "send_message", "subagent"],
    now: () => new Date("2026-01-01T00:00:00.000Z"),
  });
  assert.equal(receipt.mechanism, "tools.restrict");
  assert.deepEqual(receipt.allow, ["send_message", "subagent", "list_agents"]);
  assert.deepEqual(receipt.denied, ["workflow"]);
  assert.deepEqual(receipt.ignored, ["ghost.tool"]);
  assert.equal(f.restrictCalls.length, 2);
  assert.deepEqual(f.restrictCalls[1], { allow: ["send_message", "subagent", "list_agents"] });
});

test("applyNodeSurfaceSync：deny 模式回执不新增 allow 字段（旧断言兼容）", () => {
  const f = allowSurfaceFixture();
  const receipt = applyNodeSurfaceSync({
    ctx: f.ctx,
    sessionId: "node-1",
    deny: ["workflow"],
  });
  assert.equal(receipt.ok, true);
  assert.equal(Object.hasOwn(receipt, "allow"), false);
  assert.deepEqual(receipt.denied, ["workflow"]);
});
