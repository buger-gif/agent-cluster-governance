import test from "node:test";
import assert from "node:assert/strict";
import {
  LEAD_ALLOWED_TOOLS,
  NODE_DENIED_TOOLS,
  NODE_SURFACE_CODE,
  NodeSurfaceError,
  nodeSurfaceDenyFor,
  applyNodeSurfaceSync,
} from "../lib/node-surface.js";

const FULL = [...NODE_DENIED_TOOLS];

function fixture(mode = "ok") {
  const state = { restrictCalls: [], getCalls: [], denied: new Set(), throwOnGet: null };
  const tools = {
    restrict(filter) {
      const names = [...filter.deny];
      state.restrictCalls.push(names);
      if (mode === "throw") throw new Error("restrict transport down");
      if (mode === "promise") return Promise.resolve();
      if ((mode === "unknown" || mode === "ghost-visible") && names.includes("ghost.tool")) {
        const known = names.filter((name) => name !== "ghost.tool");
        const error = new Error(`未知全局工具；known global tools: ${known.join(", ")}`);
        error.code = "unknown_tool";
        throw error;
      }
      if (mode !== "noop") {
        for (const name of names) {
          if (!(mode === "stuck-one" && name === "workflow")) state.denied.add(name);
        }
      }
      if (mode === "cordis-thenable") {
        // 真实 Cordis ctx.effect 返回：函数 disposer，同时带 .then（清理可异步）；限制已同步生效。
        const disposer = () => {};
        disposer.then = (onFulfilled, onRejected) => Promise.resolve(undefined).then(onFulfilled, onRejected);
        return disposer;
      }
      return () => {};
    },
    get(name) {
      state.getCalls.push(name);
      if (mode === "get-throw" && name === "workflow") throw new Error("tools.get failed");
      if (mode === "unknown" && name === "ghost.tool") return undefined;
      if (mode === "ghost-visible" && name === "ghost.tool") return { name };
      return state.denied.has(name) ? undefined : { name };
    },
  };
  const ctx = {
    agents: { get: (id) => (id === "child-1" ? { id, sessionId: id, ctx: { tools } } : null) },
    tools,
  };
  return { ctx, state, tools };
}

test("LEAD_ALLOWED_TOOLS 放行 subagent、cluster_task 与窄 peer 两工具；nodeSurfaceDenyFor 普通/非法角色全量，lead 仅少允许项", () => {
  assert.ok(Object.isFrozen(LEAD_ALLOWED_TOOLS));
  assert.deepEqual(LEAD_ALLOWED_TOOLS, ["subagent", "send_message", "list_agents", "cluster_task", "cluster_peers", "cluster_peer_send"]);
  assert.ok(Object.isFrozen(NODE_DENIED_TOOLS));
  assert.ok(NODE_DENIED_TOOLS.includes("subagent"));
  for (const tool of [
    "subagent_fork", "workflow", "ask_user_question", "send_message", "session_send",
    "list_agents", "cluster_task", "cluster_team", "cluster_user_action", "cluster_peers", "cluster_peer_send",
  ]) {
    assert.ok(NODE_DENIED_TOOLS.includes(tool), `base deny 应含 ${tool}`);
  }
  for (const retired of ["cluster_run", "cluster_control", "cluster_message", "cluster_peer_inbox"]) {
    assert.ok(!NODE_DENIED_TOOLS.includes(retired), `已退出默认工具面的 ${retired} 不应继续占据 deny 清单`);
  }
  assert.equal(nodeSurfaceDenyFor({ id: "n1" }), NODE_DENIED_TOOLS);
  assert.equal(nodeSurfaceDenyFor({ teamRole: null }), NODE_DENIED_TOOLS);
  assert.equal(nodeSurfaceDenyFor(null), NODE_DENIED_TOOLS);
  assert.equal(nodeSurfaceDenyFor({ teamRole: "member" }), NODE_DENIED_TOOLS);
  const leadDeny = nodeSurfaceDenyFor({ teamRole: "lead", teamSize: 3 });
  assert.ok(Object.isFrozen(leadDeny));
  assert.equal(nodeSurfaceDenyFor({ teamRole: "lead" }), leadDeny, "同一定义稳定复用");
  assert.equal(leadDeny.length, FULL.length - LEAD_ALLOWED_TOOLS.length);
  for (const allowed of LEAD_ALLOWED_TOOLS) assert.ok(!leadDeny.includes(allowed), `lead 应放行 ${allowed}`);
  assert.deepEqual(leadDeny, FULL.filter((name) => !LEAD_ALLOWED_TOOLS.includes(name)));
  for (const forbidden of [
    "subagent_fork", "workflow", "ask_user_question", "session_send", "schedule_create",
    "schedule_edit", "im_watch", "cluster_team",
  ]) {
    assert.ok(leadDeny.includes(forbidden), `lead 仍禁 ${forbidden}`);
  }
  for (const allowed of ["send_message", "list_agents"]) {
    assert.equal(leadDeny.includes(allowed), false, `lead 放行 ${allowed}`);
  }
  // 返回值不可被调用方污染。
  assert.ok(Array.isArray(leadDeny));
  for (const allowed of ["subagent", "send_message", "list_agents", "cluster_task", "cluster_peers", "cluster_peer_send"]) {
    assert.equal(nodeSurfaceDenyFor({ teamRole: "lead" }).includes(allowed), false);
  }
});

test("applyNodeSurfaceSync 成功：同步 restrict 全量 deny、逐项 get 回读 confirmed absent，返回 node-surface receipt", () => {
  const { ctx, state } = fixture("ok");
  const receipt = applyNodeSurfaceSync({ ctx, sessionId: "child-1" });
  assert.equal(receipt.ok, true);
  assert.deepEqual(receipt.denied, FULL);
  assert.deepEqual(receipt.verifiedAbsent, FULL);
  assert.deepEqual(receipt.ignored, []);
  assert.deepEqual(receipt.missing, []);
  assert.deepEqual(state.restrictCalls, [FULL]);
  assert.deepEqual(state.getCalls, FULL, "每个 requested 工具都必须回读");
  // 不修改调用方/导出的 deny 常量。
  assert.deepEqual(NODE_DENIED_TOOLS, FULL);
});

test("applyNodeSurfaceSync 兼容真实 Cordis thenable disposer：同步生效后仍逐项 get 回读，不误判为 Promise", async () => {
  const { ctx, state } = fixture("cordis-thenable");
  const receipt = applyNodeSurfaceSync({ ctx, sessionId: "child-1" });
  assert.equal(receipt.ok, true);
  assert.deepEqual(receipt.denied, FULL);
  assert.deepEqual(receipt.verifiedAbsent, FULL);
  assert.deepEqual(receipt.missing, []);
  assert.deepEqual(state.restrictCalls, [FULL]);
  assert.deepEqual(state.getCalls, FULL);
});

test("applyNodeSurfaceSync 支持自定义子集 deny 与去重；无 tools.get 时不能确认成功", () => {
  const { ctx, state } = fixture("ok");
  const receipt = applyNodeSurfaceSync({ ctx, sessionId: "child-1", deny: ["workflow", "workflow", "", null, "cluster_team"] });
  assert.deepEqual(state.restrictCalls, [["workflow", "cluster_team"]]);
  assert.equal(receipt.ok, true);
  assert.deepEqual(receipt.denied, ["workflow", "cluster_team"]);
  assert.deepEqual(receipt.verifiedAbsent, ["workflow", "cluster_team"]);
  // 空 deny：无需裁剪也无需回读，成功空回执。
  const empty = applyNodeSurfaceSync({ ctx, sessionId: "child-1", deny: [] });
  assert.equal(empty.ok, true);
  assert.deepEqual(empty.denied, []);
  assert.deepEqual(empty.verifiedAbsent, []);
  // 宿主无 tools.get：不能把 restrict 未抛错当作已验证。
  const noGet = { id: "child-1", ctx: { tools: { restrict() { return () => {}; } } } };
  const missingGet = applyNodeSurfaceSync({ ctx: { agents: { get: () => noGet } }, sessionId: "child-1", deny: ["workflow", "cluster_team"] });
  assert.equal(missingGet.ok, false);
  assert.equal(missingGet.reason, "tools_get_unavailable");
  assert.deepEqual(missingGet.missing, ["workflow", "cluster_team"]);
  assert.match(missingGet.error, /回读/);
});

test("applyNodeSurfaceSync 忽略未知工具但保留回读证据；未知工具若仍可见仍失败", () => {
  const ignored = fixture("unknown");
  const ok = applyNodeSurfaceSync({ ctx: ignored.ctx, sessionId: "child-1", deny: ["workflow", "ghost.tool"] });
  assert.equal(ok.ok, true);
  assert.deepEqual(ok.denied, ["workflow"]);
  assert.deepEqual(ok.ignored, ["ghost.tool"]);
  assert.deepEqual(ok.verifiedAbsent, ["workflow", "ghost.tool"]);
  assert.deepEqual(ok.missing, []);
  assert.equal(ignored.state.restrictCalls.length, 2, "先全量 restrict，排除未知后重试已知集合");
  assert.deepEqual(ignored.state.restrictCalls[1], ["workflow"]);
  assert.deepEqual(ignored.state.getCalls, ["workflow", "ghost.tool"]);

  const leaked = fixture("ghost-visible");
  const bad = applyNodeSurfaceSync({ ctx: leaked.ctx, sessionId: "child-1", deny: ["workflow", "ghost.tool"] });
  assert.equal(bad.ok, false);
  assert.deepEqual(bad.denied, ["workflow"]);
  assert.deepEqual(bad.ignored, ["ghost.tool"]);
  assert.deepEqual(bad.verifiedAbsent, ["workflow"]);
  assert.deepEqual(bad.missing, ["ghost.tool"], "ignored 的未知工具不能跳过回读");
  assert.equal(bad.reason, "tool_surface_unverified");
  assert.match(bad.error, /ghost\.tool/);
});

test("applyNodeSurfaceSync restrict no-op 或部分工具仍可见：ok:false + missing 精确列表", () => {
  const noop = fixture("noop");
  const failed = applyNodeSurfaceSync({ ctx: noop.ctx, sessionId: "child-1", deny: ["workflow", "cluster_team"] });
  assert.equal(failed.ok, false);
  assert.equal(failed.reason, "tool_surface_unverified");
  assert.deepEqual(failed.denied, ["workflow", "cluster_team"]);
  assert.deepEqual(failed.verifiedAbsent, []);
  assert.deepEqual(failed.missing, ["workflow", "cluster_team"]);
  assert.match(failed.error, /workflow/);

  const partial = fixture("stuck-one");
  const some = applyNodeSurfaceSync({ ctx: partial.ctx, sessionId: "child-1", deny: ["workflow", "cluster_team"] });
  assert.equal(some.ok, false);
  assert.deepEqual(some.denied, ["workflow", "cluster_team"]);
  assert.deepEqual(some.missing, ["workflow"]);
  assert.deepEqual(some.verifiedAbsent, ["cluster_team"]);
  assert.equal(some.reason, "tool_surface_unverified");
});

test("applyNodeSurfaceSync restrict/get 抛错或返回 Promise：绝不伪成功", async () => {
  const thrown = fixture("throw");
  const failed = applyNodeSurfaceSync({ ctx: thrown.ctx, sessionId: "child-1", deny: ["workflow", "cluster_team"] });
  assert.equal(failed.ok, false);
  assert.equal(failed.reason, "restrict_failed");
  assert.deepEqual(failed.denied, ["workflow", "cluster_team"]);
  assert.deepEqual(failed.verifiedAbsent, []);
  assert.deepEqual(failed.missing, ["workflow", "cluster_team"]);
  assert.match(failed.error, /restrict transport down/);
  const original = new NodeSurfaceError("reshaped", failed);
  assert.ok(original instanceof NodeSurfaceError);
  assert.ok(original instanceof Error);
  assert.equal(original.code, NODE_SURFACE_CODE);

  const getThrow = fixture("get-throw");
  const unverified = applyNodeSurfaceSync({ ctx: getThrow.ctx, sessionId: "child-1", deny: ["workflow", "cluster_team"] });
  assert.equal(unverified.ok, false);
  assert.equal(unverified.reason, "tool_surface_unverified");
  assert.deepEqual(unverified.missing, ["workflow"]);
  assert.deepEqual(unverified.verifiedAbsent, ["cluster_team"]);
  assert.match(unverified.error, /无法确认已移除：workflow/);

  const asyncTools = fixture("promise");
  const asyncReceipt = applyNodeSurfaceSync({ ctx: asyncTools.ctx, sessionId: "child-1", deny: ["workflow", "cluster_team"] });
  assert.equal(asyncReceipt.ok, false);
  assert.equal(asyncReceipt.reason, "restrict_failed");
  assert.deepEqual(asyncReceipt.missing, ["workflow", "cluster_team"]);
  assert.match(asyncReceipt.error, /Promise|同步/);
  await Promise.resolve();
});

test("applyNodeSurfaceSync 资源缺失返回失败 receipt：缺 sessionId/agent 不存在/无 agents 服务", () => {
  assert.equal(applyNodeSurfaceSync({ ctx: {}, sessionId: "" }).reason, "missing_session");
  assert.equal(applyNodeSurfaceSync({ ctx: {}, sessionId: "" }).ok, false);
  assert.equal(applyNodeSurfaceSync({ ctx: {}, sessionId: "child-1" }).reason, "agents_unavailable");
  const noGet = { agents: { get: () => ({ id: "child-1", ctx: {} }) } };
  const noTools = applyNodeSurfaceSync({ ctx: noGet, sessionId: "child-1" });
  assert.equal(noTools.ok, false);
  assert.equal(noTools.reason, "agent_tools_unavailable");
  const caught = applyNodeSurfaceSync({ ctx: { agents: { get() { throw new Error("lookup exploded"); } } }, sessionId: "child-1" });
  assert.equal(caught.ok, false);
  assert.equal(caught.reason, "session_resolve_failed");
  assert.match(caught.error, /lookup exploded/);
  const restrictThrow = applyNodeSurfaceSync({ ctx: { agents: { get: () => ({ ctx: { tools: { restrict() { throw new Error("restrict sync boom"); }, get() { return undefined; } } } }) } }, sessionId: "child-1", deny: ["workflow"] });
  assert.equal(restrictThrow.ok, false);
  assert.equal(restrictThrow.reason, "restrict_failed");
  assert.match(restrictThrow.error, /restrict sync boom/);
});

// W68 真机（D1）：subagent 注册在 agent 自有作用域，tools.restrict 只裁 inherited/global 层，
// 会把 subagent 当「未知全局工具」拒绝；回读仍在 → 旧实现必败。真实宿主语义下必须走
// tools.guard 的调用期硬拒绝（pre-execute 后、工具体前；真实 dsh-tools 用 checkGuards 回读，
// 这个旧 fake 仍保留 guardReason 形状以覆盖兼容路径）。
function agentScopedFixture({ withGuard = true, guardWorks = true } = {}) {
  const state = { restrictCalls: [], guardCalls: [], guards: [], getCalls: [], denied: new Set(), executed: [] };
  const tools = {
    restrict(filter) {
      const names = [...filter.deny];
      state.restrictCalls.push(names);
      if (names.includes("subagent")) {
        const known = names.filter((name) => name !== "subagent");
        const error = new Error(`tools.restrict() names unknown global tool(s): subagent; known global tools: ${known.join(", ")}`);
        error.code = "unknown_tool";
        throw error;
      }
      for (const name of names) state.denied.add(name);
      return () => {};
    },
    get(name) {
      state.getCalls.push(name);
      if (name === "subagent") return { name };
      return state.denied.has(name) ? undefined : { name };
    },
  };
  if (withGuard) {
    tools.guard = (fn) => {
      state.guardCalls.push(fn);
      state.guards.push(fn);
      return () => {};
    };
    tools.guardReason = (exec) => {
      if (!guardWorks) return undefined;
      for (const guard of state.guards) {
        const verdict = guard(exec);
        if (typeof verdict === "string" && verdict) return verdict;
        if (verdict && typeof verdict === "object" && verdict.reason) return verdict;
      }
      return undefined;
    };
  }
  const agent = { id: "child-1", sessionId: "child-1", ctx: { tools } };
  const ctx = { agents: { get: (id) => (id === "child-1" ? agent : null) }, tools };
  return { ctx, state, tools, agent };
}

test("applyNodeSurfaceSync：agent 自有作用域的 subagent 裁不掉 → guard 调用期拒绝并回读，sync 成功", () => {
  const { ctx, state, tools, agent } = agentScopedFixture();
  const receipt = applyNodeSurfaceSync({ ctx, sessionId: "child-1" });
  assert.equal(receipt.ok, true);
  assert.deepEqual(receipt.ignored, ["subagent"], "restrict 不认识 subagent，如实记 ignored");
  assert.deepEqual(receipt.guarded, ["subagent"], "subagent 由调用期 guard 遮挡");
  assert.deepEqual(receipt.missing, []);
  const known = FULL.filter((name) => name !== "subagent");
  assert.deepEqual(receipt.denied, known);
  assert.deepEqual(receipt.verifiedAbsent, known);
  assert.equal(state.guardCalls.length, 1, "只为 restrict 之后仍可见的拒绝工具装 guard");

  // 模拟成员会话里的真实工具执行：restrict 只影响全局层；guard 在工具体执行前拒绝。
  const callTool = (name) => {
    if (state.denied.has(name)) throw new Error(`tool not found: ${name}`);
    const verdict = tools.guardReason({ name, agent });
    const reason = typeof verdict === "string" ? verdict : verdict?.reason;
    if (reason) throw new Error(reason);
    state.executed.push(name);
  };
  assert.throws(() => callTool("subagent"), /节点交互面已裁剪：禁止调用 subagent/);
  assert.deepEqual(state.executed, [], "成员执行 subagent 被拒绝，工具体未运行");
  assert.throws(() => callTool("workflow"), /tool not found: workflow/, "restrict 已移除的拒绝工具不因 guard 而放宽");
  assert.doesNotThrow(() => callTool("read_file"));
  assert.deepEqual(state.executed, ["read_file"], "guard 只拦被拒工具，不误伤其它调用");
});

test("applyNodeSurfaceSync：仍可见的被拒工具若无 guard/guardReason 回读确认 → fail-closed", () => {
  for (const variant of [{ withGuard: false }, { guardWorks: false }]) {
    const { ctx, state } = agentScopedFixture(variant);
    const receipt = applyNodeSurfaceSync({ ctx, sessionId: "child-1" });
    assert.equal(receipt.ok, false);
    assert.equal(receipt.reason, "tool_surface_unverified");
    assert.deepEqual(receipt.guarded, []);
    assert.deepEqual(receipt.missing, ["subagent"]);
    assert.deepEqual(receipt.verifiedAbsent, FULL.filter((name) => name !== "subagent"));
    assert.match(receipt.error, /无法确认/);
    void state;
  }
});

test("applyNodeSurfaceSync：真实 dsh-tools 无 guardReason 时用 checkGuards 回读结构化 denial", () => {
  const { ctx, state, tools, agent } = agentScopedFixture();
  delete tools.guardReason;
  tools.checkGuards = (exec) => {
    for (const guard of state.guards) {
      const verdict = guard(exec);
      if (typeof verdict === "string" && verdict) return verdict;
      if (verdict && typeof verdict === "object" && verdict.reason) return verdict;
    }
    return undefined;
  };
  const receipt = applyNodeSurfaceSync({ ctx, sessionId: "child-1" });
  assert.equal(receipt.ok, true);
  assert.deepEqual(receipt.guarded, ["subagent"]);
  const denial = tools.checkGuards({ name: "subagent", agent });
  assert.match(denial.reason, /节点交互面已裁剪：禁止调用 subagent/);
  assert.deepEqual(denial.info, { name: "AbortError", code: "ABORTED_BEFORE_DISPATCH" });
  assert.equal(tools.checkGuards({ name: "read_file", agent }), undefined);
});

test("applyNodeSurfaceSync：guard 存在但 guardReason/checkGuards 都没有 → fail-closed 不伪造 guarded", () => {
  const { ctx, tools } = agentScopedFixture();
  delete tools.guardReason;
  const receipt = applyNodeSurfaceSync({ ctx, sessionId: "child-1" });
  assert.equal(receipt.ok, false);
  assert.equal(receipt.reason, "tool_surface_unverified");
  assert.deepEqual(receipt.guarded, []);
  assert.deepEqual(receipt.missing, ["subagent"]);
});
