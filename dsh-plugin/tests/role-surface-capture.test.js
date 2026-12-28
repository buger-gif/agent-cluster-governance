/**
 * 0045 ROLE_RULES 的集成捕获：用真实公开工具定义、真实手册存储/渲染与
 * cluster_task handler，逐角色断言裁面、schema、prompt 和实际 guard 一致。
 */
import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { createPublicTools } from "../lib/public-surface.js";
import { ManualStore, renderManual } from "../lib/manuals.js";
import { ClusterEngine } from "../lib/engine.js";
import { nodePrompt } from "../lib/planner.js";
import { ROLE_RULES, roleForNode, nodeVisibleTools } from "../lib/role-rules.js";
import { nodeSurfaceDenyFor, applyNodeSurfaceSync } from "../lib/node-surface.js";
import {
  PROJECT_OWNER_MANAGEMENT_BASELINE_TEXT,
  installProjectOwnerGoalSurface,
} from "../lib/project-owner-goal-surface.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SKILL_DIR = path.resolve(HERE, "../skill");
const SKILL_TEXT = readFileSync(path.join(SKILL_DIR, "agent-cluster/SKILL.md"), "utf8");

const MANUAL_CASES = [
  ["worker", { id: "n-worker", kind: "unit" }, "executor"],
  ["leader", { id: "n-leader", kind: "unit", teamRole: "lead", teamSize: 4 }, "lead"],
  ["verifier", { id: "n-verifier", kind: "verify", deps: [] }, "verifier"],
  ["reduce", { id: "n-reduce", kind: "integrate", deps: [] }, "integrator"],
  ["supervisor", { id: "n-supervisor", kind: "supervisor" }, "supervisor"],
  ["auditor", { id: "n-auditor", kind: "audit", deps: [] }, "auditor"],
  ["cell-reduce", { id: "n-cell", kind: "cell", deps: [] }, "cell-leader"],
];

function publicDefinitions() {
  return createPublicTools({ engine: {}, version: "test" }).map((definition) => ({
    ...definition,
    parameters: structuredClone(definition.parameters),
  }));
}

function makeHost() {
  const defs = new Map(publicDefinitions().map((definition) => [definition.name, definition]));
  defs.set("subagent", { name: "subagent", description: "native", parameters: { type: "object", properties: {} } });
  defs.set("send_message", { name: "send_message", description: "native", parameters: { type: "object", properties: {} } });
  defs.set("list_agents", { name: "list_agents", description: "native", parameters: { type: "object", properties: {} } });
  defs.set("read", { name: "read", description: "native", parameters: { type: "object", properties: {} } });
  defs.set("write", { name: "write", description: "native", parameters: { type: "object", properties: {} } });
  const hidden = new Map();
  const own = new Map();
  const guards = new Map();
  const releases = [];
  let nextGuardId = 1;
  let agent = null;
  const tools = {
    restrict({ deny }) {
      const added = [];
      for (const name of deny || []) {
        const count = hidden.get(name) || 0;
        if (count === 0) added.push(name);
        hidden.set(name, count + 1);
      }
      return () => {
        for (const name of added) hidden.delete(name);
        releases.push("restrict");
      };
    },
    get(name, viewer) {
      if (viewer && agent && viewer !== agent) throw new Error("wrong viewer");
      if (own.has(name)) return own.get(name);
      if ((hidden.get(name) || 0) > 0) return undefined;
      return defs.get(name);
    },
    register(definition) {
      assert.equal(typeof definition?.name, "string");
      own.set(definition.name, definition);
      return () => {
        if (own.get(definition.name) === definition) own.delete(definition.name);
        releases.push("register");
      };
    },
    guard(fn) {
      const id = nextGuardId++;
      guards.set(id, fn);
      return () => { guards.delete(id); releases.push("guard"); };
    },
    checkGuards({ name }) {
      for (const fn of guards.values()) {
        const verdict = fn({ name });
        if (verdict) return verdict;
      }
      return undefined;
    },
  };
  agent = { id: "s-role", session: { id: "s-role" }, ctx: { tools } };
  const ctx = { agents: { get: (id) => (id === "s-role" ? agent : null) } };
  const visible = () => [...defs.keys()].filter((name) => tools.get(name) !== undefined);
  return { ctx, agent, tools, defs, visible, releases };
}

test("真实公开工具定义 + 逐角色 node surface：只留 ROLE_RULES 的工具，schema enum 与规则一致", () => {
  for (const [role, node] of MANUAL_CASES) {
    const expectedRole = roleForNode(node);
    const hasTaskActions = ROLE_RULES[expectedRole].task.length > 0;
    const { ctx, agent, tools, defs, visible } = makeHost();
    const receipt = applyNodeSurfaceSync({ ctx, sessionId: agent.id, deny: nodeSurfaceDenyFor(node), role: expectedRole });
    assert.equal(receipt.ok, true, `${role}: ${receipt.error || receipt.reason || ""}`);
    if (!hasTaskActions) {
      assert.equal(receipt.roleSchema, undefined);
    } else {
      assert.equal(receipt.roleSchema.role, expectedRole);
      assert.equal(receipt.roleSchema.applied, true);
      assert.deepEqual(receipt.roleSchema.actions, ROLE_RULES[expectedRole].task);
    }

    const visibleCluster = visible()
      .filter((name) => name.startsWith("cluster_") || name === "subagent" || name === "send_message" || name === "list_agents")
      .sort();
    assert.deepEqual(visibleCluster, [...nodeVisibleTools(expectedRole)].sort(), role);

    if (!hasTaskActions) {
      assert.equal(tools.get("cluster_task"), undefined);
      assert.equal(tools.get("cluster_team"), undefined);
      assert.equal(tools.get("cluster_peer_send"), undefined);
      assert.equal(tools.get("subagent"), undefined);
    } else {
      const narrowed = tools.get("cluster_task");
      assert.equal(narrowed.name, "cluster_task");
      assert.deepEqual(narrowed.parameters.properties.action.enum, ROLE_RULES[expectedRole].task, role);
      for (const action of ["plan", "start", "list", "view", "next", "complete", "report", "stop"]) {
        if (!ROLE_RULES[expectedRole].task.includes(action)) {
          assert.equal(narrowed.parameters.properties.action.enum.includes(action), false, `${role} cannot see ${action}`);
        }
      }
      // 全局定义必须是原样（收窄只发生在注册的 agent 作用域同名遮蔽）。
      assert.deepEqual(defs.get("cluster_task").parameters.properties.action.enum,
        ["plan", "start", "list", "view", "next", "complete", "report", "stop", "resume"]);
    }
  }
});

test("逐角色真实 prompt：engine.manualText 下发对应手册，新的工具面在，旧越权/未开放话术不再注入", () => {
  const store = new ManualStore({ dirs: [{ path: path.join(SKILL_DIR, "manuals"), origin: "builtin" }] }).init();
  assert.deepEqual(store.errors, []);
  const engine = Object.create(ClusterEngine.prototype);
  engine.manuals = store;
  const campaign = { id: "role-capture", objective: "capture", constraints: [], nodes: [] };
  const stale = [
    "尚未向 verifier 开放",
    "当前 reduce 不直接调用",
    "当前 auditor 不能直接调用",
    "同样未向 supervisor 开通",
    "当前公开 `cluster_task` 尚无 verify 动作",
    "交付后不会自动触发",
    "不要调用 cluster_*",
    "不能直接调用 `cluster_task`",
    "尚未接通",
  ];
  for (const [role, node, expectedManual] of MANUAL_CASES) {
    assert.equal(engine.manualRoleFor(node), expectedManual, role);
    const manualText = engine.manualText({ manuals: store.list() }, node);
    const rendered = renderManual(store.get(expectedManual));
    assert.ok(manualText.includes(rendered.trim()), `${role}: selected manual ${expectedManual} is rendered`);
    const prompt = nodePrompt({ campaign, node, deps: [], manualText });
    assert.ok(prompt.includes(node.id), `${role}: node prompt is generated`);
    // 手册正文不再拼进节点 prompt（改由角色上下文注入），这里校验两侧都不残留旧话术。
    for (const phrase of stale) {
      assert.equal(prompt.includes(phrase), false, `${role} prompt still contains: ${phrase}`);
      assert.equal(manualText.includes(phrase), false, `${role} manual still contains: ${phrase}`);
    }
    const expectedRole = roleForNode(node);
    const rule = ROLE_RULES[expectedRole];
    if (rule.task.length === 0) {
      // worker 手册不写管理动作；verifier 的 manuals 文本更新由主线负责，这里不锁定其措辞。
      if (expectedRole === "worker") {
        assert.equal(manualText.includes("cluster_task"), false, "worker manual has no management action");
      }
    } else if (role !== "cell-reduce") {
      // 手册里每个角色必须写出本次实际可用的 action 名单；cell-leader 用 reduce 的名称说明。
      const roleLabel = role === "leader" || role === "verifier" ? "可用"
        : expectedRole === "reduce" ? "reduce 可用" : `${expectedRole} 可用`;
      const line = `${roleLabel} \`cluster_task\` 的 ${rule.task.map((action) => `\`${action}\``).join("、")}`;
      assert.ok(manualText.includes(line), `${role}: manual missing current allowed list -> ${line}`);
    }
  }
  // 项目负责人主 prompt 是 SKILL + 常驻基线；两者都须给当前 0045 口径。
  const ownerText = `${SKILL_TEXT}\n\n${PROJECT_OWNER_MANAGEMENT_BASELINE_TEXT}`;
  assert.ok(ownerText.includes("report(metric)"));
  assert.ok(ownerText.includes("plan → start(planId)"));
  assert.ok(ownerText.includes("northStar"));
  assert.ok(ownerText.includes("仅当前工作区在岗 primary 项目负责人可写"));
  for (const phrase of stale) assert.equal(ownerText.includes(phrase), false, `owner prompt still contains: ${phrase}`);
});

test("真实 cluster_task handler：8 个角色的禁止 action 均在进入本体前被 ROLE_RULES guard 拒掉", async () => {
  const cases = [
    ["projectOwner", "s-owner", ["next", "complete"], "TASK_ROLE_ACTION_FORBIDDEN"],
    ["leader", "s-leader", ["plan", "start"], "TEAM_LEADER_ACTION_FORBIDDEN"],
    ["campaignLead", "s-campaign-lead", ["plan", "start", "next", "complete", "stop"], "TASK_ROLE_ACTION_FORBIDDEN"],
    ["verifier", "s-verifier", ["plan", "start", "list", "view", "next", "complete", "report", "stop"], "TASK_ROLE_ACTION_FORBIDDEN"],
    ["reduce", "s-reduce", ["plan", "start", "next", "complete", "stop"], "TASK_ROLE_ACTION_FORBIDDEN"],
    ["supervisor", "s-supervisor", ["plan", "start", "next", "complete", "stop"], "TASK_ROLE_ACTION_FORBIDDEN"],
    ["auditor", "s-auditor", ["plan", "start", "next", "complete", "stop"], "TASK_ROLE_ACTION_FORBIDDEN"],
  ];
  for (const [role, sessionId, denied, expectedCode] of cases) {
    let observed = [];
    const runner = {
      sessionRole(id) {
        observed.push(id);
        if (id === sessionId && role !== "projectOwner") return { role, nodeId: `n-${role}`, attemptId: `a-${role}` };
        return null;
      },
      teams: { isManagedSession: () => false },
    };
    const engine = { runner };
    if (role === "projectOwner") {
      engine.projectOwners = { livePrimary: () => null };
      engine.isActiveProjectOwnerSession = (id) => id === sessionId;
    }
    if (role === "leader") {
      engine.teamForLeaderSession = (id) => (id === sessionId
        ? { id: "team-leader", status: "active", leader: { sessionId } }
        : null);
    }
    const task = createPublicTools({ engine, version: "test" }).find((definition) => definition.name === "cluster_task");
    const exec = { agent: { id: sessionId, name: sessionId, cwd: "/ws" } };
    for (const action of denied) {
      const result = await task.execute({ action }, exec);
      assert.equal(result?.ok, false, `${role} ${action} should fail`);
      assert.equal(result.code, expectedCode, `${role} ${action} -> ${result.code}`);
      assert.equal(result.status, 403, `${role} ${action} status`);
    }
    if (role === "leader") {
      assert.equal(observed.length, 0, "常驻 Leader 由 teamForLeaderSession 判定，不落到 attempt 角色");
    } else {
      assert.ok(observed.length >= denied.length, `${role}: runner.sessionRole was consulted`);
    }
  }

  // worker 是一律无管理动作（TASK_ACTIONS 全量），不是只挡某一个。
  const everyAction = ["plan", "start", "list", "view", "next", "complete", "report", "stop"];
  const engine = { runner: { sessionRole: (id) => id === "s-worker" ? { role: "worker", attemptId: "a1", nodeId: "n1" } : null, teams: { isManagedSession: () => false } } };
  const task = createPublicTools({ engine, version: "test" }).find((definition) => definition.name === "cluster_task");
  const exec = { agent: { id: "s-worker" } };
  for (const action of everyAction) {
    const result = await task.execute({ action }, exec);
    // plan/start 在认领前先做无副作用参数预检：缺 goal 直接 422 参数失败，不进入 plan/start 本体、不认领。
    if (action === "plan" || action === "start") {
      assert.equal(result.code, "TASK_GOAL_REQUIRED", action);
      assert.equal(result.status, 422, action);
      assert.equal(result.claimed, undefined, action);
    } else {
      assert.equal(result.code, "TASK_ROLE_FORBIDDEN", action);
    }
    if (action !== "plan" && action !== "start") assert.equal(result.status, 403, action);
  }
});

test("项目负责人真实 cluster_task schema 经 installProjectOwnerGoalSurface 只剩 6 个自己 action，释放后还原", () => {
  const { ctx, agent, tools, defs, visible, releases } = makeHost();
  // 项目负责人基线安装前，goal/session 阻断工具在注入面里真实存在；其 get 可回读。
  const originalGet = tools.get;
  tools.get = (name, viewer) => {
    const found = originalGet(name, viewer);
    if (found !== undefined) return found;
    if (["get_goal", "create_goal", "update_goal", "ask_user_question"].includes(name)) return { name };
    return undefined;
  };
  const seenSections = [];
  const seenContexts = [];
  agent.ctx.systemPrompt = {
    getSectionOrder(token) { assert.equal(token, "TOOL_GOAL"); return 2400; },
    section(definition) { seenSections.push(definition); return () => releases.push("prompt"); },
    context(definition) { seenContexts.push(definition); return () => releases.push("context"); },
  };
  const remembered = [];
  const receipt = installProjectOwnerGoalSurface(agent, { remember: (disposer) => remembered.push(disposer) });
  assert.equal(receipt.ok, true, receipt.reason || "owner surface should install");
  assert.equal(receipt.roleSchema.role, "projectOwner");
  assert.equal(receipt.roleSchema.applied, true);
  assert.deepEqual(receipt.roleSchema.actions, ROLE_RULES.projectOwner.task);
  const narrowed = tools.get("cluster_task", agent);
  assert.deepEqual(narrowed.parameters.properties.action.enum, ["plan", "start", "list", "view", "report", "stop", "resume"]);
  assert.equal(narrowed.parameters.properties.action.enum.includes("next"), false);
  assert.equal(narrowed.parameters.properties.action.enum.includes("complete"), false);
  assert.ok(seenContexts.some((item) => item.text === PROJECT_OWNER_MANAGEMENT_BASELINE_TEXT));
  assert.ok(seenSections.length >= 1, "owner goal prompt shadow is installed");
  assert.ok(visible().includes("cluster_team"), "owner still has team management tool");
  assert.ok(visible().includes("cluster_peer_send"), "owner still has peer send tool");
  // global definition itself must remain the full seven-role schema.
  assert.deepEqual(defs.get("cluster_task").parameters.properties.action.enum,
    ["plan", "start", "list", "view", "next", "complete", "report", "stop", "resume"]);

  for (const dispose of remembered.reverse()) {
    try { if (typeof dispose === "function") dispose(); } catch { /* cleanup best-effort */ }
  }
  const restored = tools.get("cluster_task", agent);
  assert.deepEqual(restored.parameters.properties.action.enum,
    ["plan", "start", "list", "view", "next", "complete", "report", "stop", "resume"]);
  assert.ok(releases.includes("register"));
});
