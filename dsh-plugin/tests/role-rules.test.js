import test from "node:test";
import assert from "node:assert/strict";
import {
  ROLE_RULES,
  nodeVisibleTools,
  roleForNode,
  roleRule,
  taskAllowed,
  teamAllowed,
} from "../lib/role-rules.js";
import {
  LEAD_ALLOWED_TOOLS,
  NODE_DENIED_TOOLS,
  applyNodeSurface,
  applyNodeSurfaceSync,
  nodeSurfaceDenyFor,
} from "../lib/node-surface.js";
import { NodeRunner } from "../lib/runner.js";

const ALL_ACTIONS = ["plan", "start", "list", "view", "next", "complete", "report", "stop", "resume"];

test("ROLE_RULES 一份简短规则覆盖 8 个角色（含常驻 Leader 与一次性受管 lead 节点），冻结且无持久 manifest/hash", () => {
  assert.deepEqual(Object.keys(ROLE_RULES).sort(), ["auditor", "campaignLead", "leader", "projectOwner", "reduce", "supervisor", "verifier", "worker"]);
  for (const [role, rule] of Object.entries(ROLE_RULES)) {
    assert.ok(Object.isFrozen(rule), role);
    assert.equal(roleRule(role), rule);
    assert.ok(Array.isArray(rule.task));
    for (const action of rule.task) assert.ok(ALL_ACTIONS.includes(action), `${role}:${action}`);
  }
  assert.deepEqual(ROLE_RULES.projectOwner.task, ["plan", "start", "list", "view", "report", "stop", "resume"]);
  assert.deepEqual(ROLE_RULES.projectOwner.team, ["hire", "list", "resize", "fire"]);
  assert.deepEqual(ROLE_RULES.leader.task, ["list", "view", "next", "complete", "report", "stop"]);
  assert.deepEqual(ROLE_RULES.leader.native, ["subagent", "send_message", "list_agents"]);
  assert.deepEqual(ROLE_RULES.campaignLead.task, ["list", "view", "report"]);
  assert.deepEqual(ROLE_RULES.campaignLead.native, ["subagent", "send_message", "list_agents"]);
  assert.deepEqual(ROLE_RULES.worker.task, []);
  assert.deepEqual(ROLE_RULES.verifier.task, []);
  assert.deepEqual(ROLE_RULES.reduce.task, ["list", "view", "report"]);
  assert.deepEqual(ROLE_RULES.supervisor.task, ["list", "view", "report"]);
  assert.equal(ROLE_RULES.supervisor.peerSend, true);
  assert.equal(ROLE_RULES.supervisor.peers, false);
  assert.deepEqual(ROLE_RULES.auditor.task, ["list", "view", "report"]);
  assert.equal(Object.isFrozen(ROLE_RULES), true);
});

test("roleForNode 只按已声明 kind/teamRole 映射；未知节点 fail-closed 为 worker", () => {
  assert.equal(roleForNode({ kind: "unit" }), "worker");
  assert.equal(roleForNode({ kind: "unit", teamRole: "lead" }), "campaignLead");
  assert.equal(roleForNode({ kind: "verify" }), "verifier");
  assert.equal(roleForNode({ kind: "integrate" }), "reduce");
  assert.equal(roleForNode({ kind: "cell" }), "reduce");
  assert.equal(roleForNode({ kind: "audit" }), "auditor");
  assert.equal(roleForNode({ kind: "supervisor" }), "supervisor");
  assert.equal(roleForNode({ kind: "unknown" }), "worker");
  assert.equal(roleForNode({}), "worker");
  assert.equal(roleForNode(null), "worker");
  assert.equal(roleRule("unknown"), null);
  assert.equal(taskAllowed("unknown", "view"), false);
  assert.equal(teamAllowed("leader", "hire"), false);
  assert.equal(teamAllowed("projectOwner", "hire"), true);
  assert.equal(taskAllowed("projectOwner", "next"), false);
  assert.equal(taskAllowed("leader", "start"), false);
  assert.equal(taskAllowed("verifier", "complete"), false);
});

test("nodeVisibleTools 与 nodeSurfaceDenyFor 按 ROLE_RULES 派生可见面（不是全列再拒）", () => {
  assert.deepEqual([...LEAD_ALLOWED_TOOLS], ["subagent", "send_message", "list_agents", "cluster_task", "cluster_peers", "cluster_peer_send"]);
  assert.deepEqual(nodeVisibleTools("projectOwner"), ["cluster_task", "cluster_team", "cluster_user_action", "cluster_peers", "cluster_peer_send"]);
  assert.deepEqual(nodeVisibleTools("leader"), ["subagent", "send_message", "list_agents", "cluster_task", "cluster_peers", "cluster_peer_send"]);
  assert.deepEqual(nodeVisibleTools("campaignLead"), ["subagent", "send_message", "list_agents", "cluster_task", "cluster_peers", "cluster_peer_send"]);
  assert.deepEqual(nodeVisibleTools("worker"), []);
  assert.deepEqual(nodeVisibleTools("verifier"), []);
  assert.deepEqual(nodeVisibleTools("reduce"), ["cluster_task"]);
  assert.deepEqual(nodeVisibleTools("supervisor"), ["cluster_task", "cluster_peer_send"]);
  assert.deepEqual(nodeVisibleTools("auditor"), ["cluster_task"]);
  assert.equal(nodeSurfaceDenyFor({ kind: "unit" }), NODE_DENIED_TOOLS);
  assert.equal(nodeSurfaceDenyFor({ kind: "unit", teamRole: "lead" }).includes("cluster_task"), false);
  for (const name of ["subagent", "send_message", "list_agents", "cluster_peers", "cluster_peer_send", "cluster_task"]) {
    assert.equal(nodeSurfaceDenyFor({ kind: "unit", teamRole: "lead" }).includes(name), false, name);
  }
  assert.equal(nodeSurfaceDenyFor({ kind: "verify" }).includes("cluster_task"), true);
  assert.equal(nodeSurfaceDenyFor({ kind: "verify" }).includes("cluster_peers"), true);
  assert.equal(nodeSurfaceDenyFor({ kind: "verify" }).includes("list_agents"), true);
  assert.equal(nodeSurfaceDenyFor({ kind: "reduce" }).includes("cluster_task"), false);
  assert.equal(nodeSurfaceDenyFor({ kind: "audit" }).includes("cluster_task"), false);
  assert.equal(nodeSurfaceDenyFor({ kind: "supervisor" }).includes("cluster_peer_send"), false);
  assert.equal(nodeSurfaceDenyFor({ kind: "supervisor" }).includes("cluster_peers"), true);
});

function fakeToolHost() {
  const hidden = new Set();
  const own = new Map();
  const guards = [];
  const base = new Set([
    ...NODE_DENIED_TOOLS, "read", "write",
  ]);
  const definition = {
    name: "cluster_task",
    description: "旧全量 action 描述",
    parameters: {
      type: "object",
      properties: {
        action: { type: "string", enum: [...ALL_ACTIONS], description: "all actions" },
        goal: { type: "string" },
      },
    },
    execute: () => "ok",
  };
  const tools = {
    restrict({ deny }) { for (const name of deny) hidden.add(name); return undefined; },
    get(name) {
      if (own.has(name)) return own.get(name);
      if (hidden.has(name)) return undefined;
      if (name === "cluster_task") return definition;
      return base.has(name) ? { name } : undefined;
    },
    register(def) { own.set(def.name, def); return () => own.delete(def.name); },
    guard(fn) { guards.push(fn); return () => {}; },
    checkGuards({ name }) {
      for (const fn of guards) {
        const value = fn({ name });
        if (value) return value;
      }
      return undefined;
    },
    listVisible() {
      const names = new Set([...base, "cluster_task"]);
      for (const name of hidden) names.delete(name);
      for (const name of own.keys()) names.add(name);
      return [...names].filter((name) => this.get(name) !== undefined);
    },
  };
  const agent = { id: "s-role", ctx: { tools } };
  const ctx = { agents: { get: (id) => (id === "s-role" ? agent : null) } };
  return { ctx, tools, agent, hidden, own, guards };
}

test("applyNodeSurfaceSync：按角色 restrict + 只把 cluster_task schema 收窄到允许 action（verifier.task=[] 无 cluster_task）", () => {
  const cases = [
    ["campaignLead", { kind: "unit", teamRole: "lead" }, ["subagent", "send_message", "list_agents", "cluster_task", "cluster_peers", "cluster_peer_send"]],
    ["verifier", { kind: "verify" }, []],
    ["reduce", { kind: "reduce" }, ["cluster_task"]],
    ["supervisor", { kind: "supervisor" }, ["cluster_task", "cluster_peer_send"]],
    ["auditor", { kind: "audit" }, ["cluster_task"]],
  ];
  for (const [role, node, expectedTools] of cases) {
    const { ctx, tools } = fakeToolHost();
    const receipt = applyNodeSurfaceSync({ ctx, sessionId: "s-role", deny: nodeSurfaceDenyFor(node), role });
    assert.equal(receipt.ok, true, `${role}: ${receipt.error || ""}`);
    const visible = tools.listVisible();
    const clusterFacing = (name) => name.startsWith("cluster_")
      || name === "subagent" || name === "send_message" || name === "list_agents";
    assert.deepEqual(visible.filter(clusterFacing).sort(), [...expectedTools].sort(), role);
    assert.equal(visible.includes("send_message"), role === "campaignLead", `${role}: send_message 仅受管 lead 放行`);
    assert.equal(visible.includes("list_agents"), role === "campaignLead", `${role}: list_agents 仅受管 lead 放行`);
    if (ROLE_RULES[role].task.length === 0) {
      assert.equal(receipt.roleSchema, undefined, `${role} 不应注册 cluster_task 窄 schema`);
      assert.equal(tools.get("cluster_task"), undefined, `${role} 不应看到 cluster_task`);
      continue;
    }
    assert.equal(receipt.roleSchema.role, role);
    assert.equal(receipt.roleSchema.applied, true);
    const def = tools.get("cluster_task");
    assert.deepEqual(def.parameters.properties.action.enum, ROLE_RULES[role].task, role);
    assert.ok(!def.description.includes("start") || ROLE_RULES[role].task.includes("start"));
    assert.equal(typeof def.execute, "function");
    assert.deepEqual(definitionActionEnum(tools), ROLE_RULES[role].task);
  }
});

function definitionActionEnum(tools) {
  return tools.get("cluster_task").parameters.properties.action.enum;
}

test("applyNodeSurface：真实 async 路径同样按角色裁面并收窄 schema；缺 register 不伪成功", async () => {
  const { ctx, tools } = fakeToolHost();
  const receipt = await applyNodeSurface({
    ctx, sessionId: "s-role", deny: nodeSurfaceDenyFor({ kind: "reduce" }), role: "reduce",
    now: () => new Date("2026-01-01T00:00:00.000Z"),
  });
  assert.equal(receipt.roleSchema.applied, true);
  assert.deepEqual(tools.get("cluster_task").parameters.properties.action.enum, ["list", "view", "report"]);
  assert.ok(!receipt.denied.includes("cluster_task"));

  const noRegister = fakeToolHost();
  delete noRegister.tools.register;
  const failed = applyNodeSurfaceSync({
    ctx: noRegister.ctx, sessionId: "s-role", deny: nodeSurfaceDenyFor({ kind: "reduce" }), role: "reduce",
  });
  assert.equal(failed.ok, false);
  assert.equal(failed.reason, "role_schema_register_unavailable");
});

test("worker 不注册 cluster_task，动作零可用；未知 role 也不放宽", () => {
  const { ctx, tools } = fakeToolHost();
  const receipt = applyNodeSurfaceSync({
    ctx, sessionId: "s-role", deny: nodeSurfaceDenyFor({ kind: "unit" }), role: "worker",
  });
  assert.equal(receipt.ok, true);
  assert.equal(receipt.roleSchema, undefined);
  assert.equal(tools.get("cluster_task"), undefined);
  assert.equal(nodeVisibleTools("unknown").length, 0);
});

test("runner.sessionRole 只按活跃 attempt 的真实 sessionId 取角色，结束即不可用", () => {
  const attempts = new Map([
    ["a1", { id: "a1", sessionId: "s-verify", node: { id: "n-verify", kind: "verify" } }],
    ["a2", { id: "a2", sessionId: "s-unit", node: { id: "n-unit", kind: "unit" } }],
    ["a3", { id: "a3", sessionId: "s-lead", node: { id: "n-lead", kind: "unit", teamRole: "lead" } }],
    ["a4", { id: "a4", sessionId: "s-audit", node: { id: "n-audit", kind: "audit" } }],
  ]);
  const runner = Object.create(NodeRunner.prototype);
  runner.attempts = attempts;
  assert.deepEqual(runner.sessionRole("s-verify"), { role: "verifier", nodeId: "n-verify", attemptId: "a1" });
  assert.equal(runner.sessionRole("s-unit").role, "worker");
  assert.equal(runner.sessionRole("s-lead").role, "campaignLead");
  assert.equal(runner.sessionRole("s-audit").role, "auditor");
  assert.equal(runner.sessionRole("s-unknown"), null);
  attempts.delete("a1");
  assert.equal(runner.sessionRole("s-verify"), null);
});
