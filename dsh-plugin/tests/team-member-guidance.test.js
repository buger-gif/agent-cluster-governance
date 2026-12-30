// 2026-12-21 真机事故回归：DSH 的全局 subagent:identity context 明示成员用 send_message，
// 但受管成员的工具面把 send_message 裁掉；模型照提示调通信工具 → 被旧 runner 的 tool/call
// 抢先判违规+cancel → pipeline 补发 ABORTED_BEFORE_DISPATCH，团队被误杀。
// 这里验证两层修复：agent scope 同名身份上下文遮蔽全局诱导；tool/result 配对后才判违规。
import test from "node:test";
import assert from "node:assert/strict";
import { NodeRunner } from "../lib/runner.js";
import {
  installMemberGuidanceSync,
  memberIdentityGuidanceText,
  MEMBER_IDENTITY_CONTEXT,
  SUBAGENT_DELEGATION_ORDER,
} from "../lib/node-surface.js";

function wait(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function promptFixture({
  order = 120, contextResult = "dispose", namesOf, contextThrow = null, throwOn = null, suppress = false,
  preRegistered = [],
} = {}) {
  const registrations = [];
  const disposed = [];
  const existing = new Set(preRegistered);
  const suppressed = { calls: 0, disposed: false };
  const systemPrompt = {
    getContextOrder(name) {
      assert.equal(name, "SUBAGENT_DELEGATION");
      return order;
    },
    context(spec) {
      if (contextThrow && (!throwOn || throwOn === spec.name)) throw contextThrow;
      if (existing.has(spec.name)) throw new Error(`duplicate context ${spec.name}`);
      existing.add(spec.name);
      registrations.push(spec);
      return contextResult === "dispose" ? () => { disposed.push(spec.name); existing.delete(spec.name); } : contextResult;
    },
  };
  if (suppress) {
    systemPrompt.suppressRuntimeContext = () => {
      suppressed.calls += 1;
      return () => { suppressed.disposed = true; };
    };
  }
  const other = { id: "member-b" };
  const agent = { id: "member-a", ctx: { systemPrompt } };
  const namesCalls = [];
  const ctx = {
    agents: { get: (id) => (id === "member-a" ? agent : (id === "member-b" ? other : null)) },
    subagents: {
      namesOf(target) {
        namesCalls.push(target);
        if (namesOf) return namesOf(target);
        return target === other ? { self: "other-name", parent: "parent-b" } : { self: "auditor", parent: "lead" };
      },
    },
  };
  return { ctx, agent, other, registrations, namesCalls, disposed, systemPrompt, suppressed };
}

test("身份提示：agent.ctx 同 scope 只注册中文 subagent:identity + worker 价值观并抑制运行期 context，只引导最终答案自动交付", () => {
  const f = promptFixture({ order: 137, suppress: true });
  const receipt = installMemberGuidanceSync({ ctx: f.ctx, sessionId: "member-a" });
  assert.equal(receipt.ok, true);
  assert.equal(receipt.context, MEMBER_IDENTITY_CONTEXT);
  assert.equal(receipt.mechanism, "agent.ctx.systemPrompt.context");
  assert.equal(receipt.order, 137);
  assert.equal(f.registrations.length, 1, "不再同层注册 delegation（宿主已 own 注册同名），只注册 identity");
  assert.deepEqual(f.registrations.map((item) => item.name), ["subagent:identity"]);
  const spec = f.registrations[0];
  assert.equal(spec.name, "subagent:identity");
  assert.equal(spec.order, 137);
  assert.equal(spec.required, true, "身份 context 不能被装配流程丢弃");
  assert.equal(spec.interpolate, false, "身份文案含模型引用，不能当作模板插值");
  const text = spec.text({});
  assert.match(text, /^你是受管执行成员（名字：auditor）：最终结果直接写在最终回复里，会自动交回给派活的上级。/);
  assert.match(text, /【行为准则】/);
  assert.match(text, /- 实事求是：/);
  assert.match(text, /- 诚信守界：/);
  assert.doesNotMatch(text, /Do not call/i);
  assert.doesNotMatch(text, /You can still message/i);
  assert.doesNotMatch(text, /To message other agents, use send_message/i);
  assert.doesNotMatch(text, /When you finish, use send_message/i);
  assert.doesNotMatch(text, /Use list_agents/i);
  assert.doesNotMatch(text, /"lead"/i, "不硬编码 lead 根名");
  // 装配上下文传进来的实际 agent 才是 namesOf 的权威输入，不是捕获时的闭包对象。
  const dynamic = spec.text({ agent: f.other });
  assert.match(dynamic, /名字：other-name/);
  assert.match(dynamic, /【行为准则】/);
  assert.equal(f.namesCalls.includes(f.other), true);
  assert.equal(f.suppressed.calls, 1);
  assert.equal(f.suppressed.disposed, false);
  // release 幂等，只释放一次，identity/delegation/suppressor 全部释放；释放后重装仍可成功。
  receipt.release();
  receipt.release();
  assert.deepEqual(f.disposed, ["subagent:identity"]);
  assert.equal(f.suppressed.disposed, true);
  assert.equal(f.registrations.length, 1);
  const again = installMemberGuidanceSync({ ctx: f.ctx, sessionId: "member-a" });
  assert.equal(again.ok, true);
});

test("身份提示：getContextOrder 缺失/非有限值回退 120；namesOf 抛错退化为 id 且不阻断受管文案", () => {
  for (const order of [undefined, Number.NaN, Number.POSITIVE_INFINITY]) {
    const f = promptFixture({ order });
    const receipt = installMemberGuidanceSync({ ctx: f.ctx, sessionId: "member-a" });
    assert.equal(receipt.ok, true);
    assert.equal(receipt.order, SUBAGENT_DELEGATION_ORDER);
    assert.equal(receipt.order, 120);
  }
  const f = promptFixture({ namesOf() { throw new Error("namesOf down"); } });
  const receipt = installMemberGuidanceSync({ ctx: f.ctx, sessionId: "member-a" });
  assert.equal(receipt.ok, true);
  const text = f.registrations[0].text({});
  assert.match(text, /名字：member-a/);
  assert.match(text, /【行为准则】/);
  assert.doesNotMatch(text, /Do not call/i);
  assert.doesNotMatch(text, /To message other agents, use send_message/i);
  // 纯文案函数也必须能单独覆盖 fallback。
  assert.equal(memberIdentityGuidanceText({ self: "solo" }), "你是受管执行成员（名字：solo）：最终结果直接写在最终回复里，会自动交回给派活的上级。只做上级交给你的子任务，在任务边界内交付；不派工、不自验、不代签、不对外承诺；最终接受不由你决定。");
  assert.equal(memberIdentityGuidanceText(), "你是受管执行成员（名字：unknown-member）：最终结果直接写在最终回复里，会自动交回给派活的上级。只做上级交给你的子任务，在任务边界内交付；不派工、不自验、不代签、不对外承诺；最终接受不由你决定。");
  assert.doesNotMatch(memberIdentityGuidanceText({ self: "a\nb" }), /\n/, "自名单行清洗，不换行");
});

test("身份提示：拿不到 agent scope systemPrompt/注册失败/无释放函数都 fail-closed，不静默放行", () => {
  const agents = { get: () => ({ id: "m", ctx: {} }) };
  assert.equal(installMemberGuidanceSync({ ctx: { agents }, sessionId: "m" }).reason, "system_prompt_unavailable");
  assert.equal(installMemberGuidanceSync({ ctx: {}, sessionId: "m" }).reason, "agents_unavailable");
  assert.equal(installMemberGuidanceSync({ ctx: { agents: { get: () => null } }, sessionId: "m" }).reason, "agent_unresolved");
  assert.equal(installMemberGuidanceSync({ ctx: { agents }, sessionId: "" }).reason, "missing_session");
  const missingFn = installMemberGuidanceSync({ ctx: { agents: { get: () => ({ id: "m", ctx: { systemPrompt: {} } }) } }, sessionId: "m" });
  assert.equal(missingFn.ok, false);
  assert.equal(missingFn.reason, "system_prompt_unavailable");

  const throwFixture = promptFixture({ contextThrow: new Error("duplicate context subagent:identity") });
  const thrown = installMemberGuidanceSync({ ctx: throwFixture.ctx, sessionId: "member-a" });
  assert.equal(thrown.ok, false);
  assert.equal(thrown.reason, "guidance_register_failed");
  assert.match(thrown.error, /duplicate context/);
  // 宿主已在同 scope 注册 subagent:delegation：不再重复注册同名段，安装不因 duplicate 失败。
  const preExisting = promptFixture({ preRegistered: ["subagent:delegation"] });
  const withDelegation = installMemberGuidanceSync({ ctx: preExisting.ctx, sessionId: "member-a" });
  assert.equal(withDelegation.ok, true, withDelegation.error || withDelegation.reason);
  assert.deepEqual(preExisting.registrations.map((item) => item.name), ["subagent:identity"]);
  // 可选 suppressor 抛错不阻断受管身份安装，identity 仍可正常释放。
  const f2 = promptFixture();
  f2.systemPrompt.suppressRuntimeContext = () => { throw new Error("suppress down"); };
  const brittleSuppress = installMemberGuidanceSync({ ctx: f2.ctx, sessionId: "member-a" });
  assert.equal(brittleSuppress.ok, true);
  brittleSuppress.release();
  assert.deepEqual(f2.disposed, ["subagent:identity"]);

  const noDispose = promptFixture({ contextResult: null });
  const missingDispose = installMemberGuidanceSync({ ctx: noDispose.ctx, sessionId: "member-a" });
  assert.equal(missingDispose.ok, false);
  assert.equal(missingDispose.reason, "guidance_unregister_unavailable");
  assert.equal(typeof missingDispose.release, "undefined", "失败回执不能给可误用的 release");
});

function teamFixture() {
  const agents = new Map();
  const activeContexts = new Map(); // agentId -> Map(name -> spec)
  const disposeCounts = new Map();
  const interrupted = [];
  const leadAgent = { id: "lead-session", sessionId: "lead-session", ctx: {} };
  agents.set("lead-session", leadAgent);

  function addAgent(id, { systemPrompt = true, contextThrow = null, contextThrowName = null } = {}) {
    const allowed = new Set();
    const own = new Map();
    const guards = [];
    const tools = {
      restrict(filter) {
        if (filter?.allow) {
          for (const name of filter.allow) allowed.add(name);
        }
        return () => {};
      },
      register(definition) {
        if (own.has(definition.name)) throw new Error(`duplicate tool ${definition.name}`);
        own.set(definition.name, definition);
        return () => {
          if (own.get(definition.name) === definition) own.delete(definition.name);
        };
      },
      guard(fn) {
        guards.push(fn);
        return () => {
          const index = guards.indexOf(fn);
          if (index >= 0) guards.splice(index, 1);
        };
      },
      get(name) {
        if (own.has(name)) return own.get(name);
        return allowed.has(name) ? { name } : undefined;
      },
    };
    const suppressed = { calls: 0, disposed: 0 };
    const rec = {
      id, contexts: new Map(), disposeCount: 0, contextCalls: 0, contextThrow,
      tools, allowed, own, guards, suppressed,
    };
    const promptService = systemPrompt ? {
      getContextOrder(name) {
        return name === "SUBAGENT_DELEGATION" ? 145 : undefined;
      },
      context(spec) {
        rec.contextCalls += 1;
        if (contextThrow && (!contextThrowName || contextThrowName === spec.name)) throw contextThrow;
        if (rec.contexts.has(spec.name)) throw new Error(`duplicate context ${spec.name}`);
        rec.contexts.set(spec.name, spec);
        return () => {
          if (rec.contexts.get(spec.name) === spec) {
            rec.contexts.delete(spec.name);
            rec.disposeCount += 1;
          }
        };
      },
      suppressRuntimeContext() {
        suppressed.calls += 1;
        return () => { suppressed.disposed += 1; };
      },
    } : undefined;
    const agent = {
      id,
      sessionId: id,
      async interrupt() {},
      ctx: {
        tools,
        ...(promptService ? { systemPrompt: promptService } : {}),
        get(name) {
          if (name === "tools") return tools;
          if (name === "systemPrompt") return promptService;
          return undefined;
        },
      },
    };
    agents.set(id, agent);
    activeContexts.set(id, rec.contexts);
    disposeCounts.set(id, () => rec.disposeCount);
    return rec;
  }

  const ctx = {
    get(name) {
      if (name === "agents") return ctx.agents;
      if (name === "subagents") return ctx.subagents;
      return undefined;
    },
    agents: { get: (id) => agents.get(id) || null },
    subagents: {
      namesOf(agent) { return { self: agent?.id || null, parent: "lead" }; },
      async interrupt(childId, meta) {
        interrupted.push({ childId, meta });
        return { accepted: true };
      },
    },
  };
  const runner = new NodeRunner(ctx, { logger: () => {} });
  const team = runner.teams.registerLead({
    leadSessionId: "lead-session",
    campaignId: "campaign-guidance",
    nodeId: "node-guidance",
    unitId: "unit-guidance",
    teamSize: 3,
    at: Date.now(),
  });
  return { runner, team, addAgent, agents, activeContexts, disposeCounts, interrupted };
}

function startMember(runner, id) {
  return runner.handleHostSubagentEvent({ id, parentSessionId: "lead-session", provider: "agent-cluster" }, "start");
}

function endMember(runner, id) {
  return runner.handleHostSubagentEvent({ id, parentSessionId: "lead-session", provider: "agent-cluster" }, "end");
}

function toolCall(id, name, callId = "call-1") {
  return {
    type: "tool/call",
    sessionId: "member-a",
    seq: 10,
    data: { name, callId, arguments: "{}" },
  };
}

function toolResult(callId, { isError = true, contentText = "Error: denied", error = undefined } = {}) {
  return {
    type: "tool/result",
    sessionId: "member-a",
    seq: 11,
    data: {
      message: {
        role: "tool",
        source: { kind: "tool", callId },
        toolCallId: callId,
        isError,
        content: contentText === undefined ? [] : [{ type: "text", text: contentText }],
      },
      ...(error ? { error } : {}),
    },
  };
}

test("runner：接纳成员同步注册身份提示并留证；end 幂等释放，就绪后的提示不再含 send_message 诱导", async (t) => {
  const f = teamFixture();
  t.after(async () => { await f.runner.dispose(); });
  const rec = f.addAgent("member-a");
  const accepted = startMember(f.runner, "member-a");
  assert.equal(accepted.accepted, true);
  assert.equal(accepted.surface.ok, true);
  assert.deepEqual(accepted.surface.guidance, {
    ok: true,
    context: MEMBER_IDENTITY_CONTEXT,
    mechanism: "agent.ctx.systemPrompt.context",
    order: 145,
  });
  assert.equal(rec.contexts.size, 2, "成员注册身份段与常驻红线两行短块（delegation 由 suppressRuntimeContext 抑制）");
  assert.equal(rec.contexts.has("agent-cluster:standing-rules"), true);
  assert.equal(rec.contexts.has("subagent:identity"), true);
  assert.equal(rec.contexts.has("subagent:delegation"), false);
  assert.ok(rec.suppressed.calls >= 1, "宿主运行期 context 被抑制");
  assert.equal(rec.contexts.get("subagent:identity").required, true);
  assert.equal(rec.contexts.get("subagent:identity").interpolate, false);
  const rendered = rec.contexts.get("subagent:identity").text({});
  assert.match(rendered, /你是受管执行成员/);
  assert.match(rendered, /【行为准则】/);
  assert.doesNotMatch(rendered, /Do not call|You can still message/);
  assert.equal(f.runner.memberGuidance.size, 1);

  assert.equal(endMember(f.runner, "member-a").matched, true);
  assert.equal(rec.contexts.size, 0);
  assert.equal(rec.disposeCount, 2, "身份段与红线段均被释放");
  assert.equal(f.runner.memberGuidance.size, 0);
  // 重复 end 幂等，不会二次调用释放函数。
  endMember(f.runner, "member-a");
  assert.equal(rec.disposeCount, 2);
  assert.deepEqual(f.runner.teams.peek("lead-session").violations, []);
});

test("runner：身份提示注册失败（缺 systemPrompt/注册抛错）→ member_surface_failed，成员不接纳、不装提示", async (t) => {
  for (const variant of [
    { systemPrompt: false },
    { systemPrompt: true, contextThrow: new Error("prompt factory exploded"), contextThrowName: "subagent:identity" },
  ]) {
    const f = teamFixture();
    t.after(async () => { await f.runner.dispose(); });
    const rec = f.addAgent("member-a", variant);
    const result = startMember(f.runner, "member-a");
    assert.equal(result.accepted, false);
    assert.equal(result.cancel, true);
    assert.equal(result.violation.code, "member_surface_failed");
    assert.match(result.violation.message, /member_guidance_unavailable/);
    if (variant.contextThrow) assert.match(result.violation.message, /prompt factory exploded/);
    assert.equal(rec.contexts.size, 0);
    assert.equal(f.runner.memberGuidance.size, 0);
    assert.equal(f.runner.teams.memberToLead.has("member-a"), false);
    const surface = f.runner.teams.peek("lead-session").members[0].surface;
    assert.equal(surface.ok, false);
    assert.equal(surface.guidance.ok, false);
    assert.match(surface.error, /member_guidance_unavailable/);
    if (variant.contextThrow) assert.match(surface.error, /prompt factory exploded/);
    assert.deepEqual(f.runner.teams.peek("lead-session").violations.map((v) => v.code), ["member_surface_failed"]);
    await wait(0);
    assert.deepEqual(f.interrupted.map((item) => item.childId), ["member-a"], "失败成员被立即回收");
  }
});

test("runner：团队关闭时只释放本团队 guidance，关闭幂等；成员 surface 证据保留在 summary", async (t) => {
  const f = teamFixture();
  t.after(async () => { await f.runner.dispose(); });
  const recA = f.addAgent("member-a");
  const recB = f.addAgent("member-b");
  assert.equal(startMember(f.runner, "member-a").accepted, true);
  assert.equal(startMember(f.runner, "member-b").accepted, true);
  assert.equal(recA.contexts.size, 2);
  assert.equal(recB.contexts.size, 2);

  const closed = f.runner.closeTeamForAttempt({ teamId: f.team.id, sessionId: "lead-session" }, "test_closed");
  assert.equal(closed.status, "closed");
  assert.equal(closed.members[0].surface.guidance.ok, true);
  assert.equal(closed.members[0].surface.guidance.context, "subagent:identity");
  assert.equal(recA.disposeCount, 1, "关闭团队只释放身份 guidance，红线 surface 由 end/dispose 释放");
  assert.equal(recB.disposeCount, 1);
  assert.equal(f.runner.memberGuidance.size, 0);
  // 再关一次（closeForLead 返回 finalized summary）不会重复释放。
  f.runner.closeTeamForAttempt({ teamId: f.team.id, sessionId: "lead-session" }, "again");
  assert.equal(recA.disposeCount, 1);
  assert.equal(recB.disposeCount, 1);
});

test("runner：dispose 释放尚未 end 的成员 guidance 并清空待配对 tool/call", async () => {
  const f = teamFixture();
  f.addAgent("member-a");
  assert.equal(startMember(f.runner, "member-a").accepted, true);
  f.runner.observeTeamToolCall({ id: "member-a" }, toolCall("member-a", "cluster_team", "call-pending"));
  assert.equal(f.runner.pendingMemberToolCalls.size, 1);
  await f.runner.dispose();
  assert.equal(f.runner.memberGuidance.size, 0);
  assert.equal(f.runner.pendingMemberToolCalls.size, 0);
  assert.equal(f.runner.teams.peek("lead-session").members[0].surface.guidance.ok, true);
});

async function readyMember(t, options = {}) {
  const f = teamFixture();
  t.after(async () => { await f.runner.dispose(); });
  const rec = f.addAgent("member-a", options);
  assert.equal(startMember(f.runner, "member-a").accepted, true);
  return { ...f, rec };
}

test("tool/result 派发前证据：ABORTED_BEFORE_DISPATCH / UNKNOWN_TOOL / 精确旧 guard 文案都不违规、不 cancel", async (t) => {
  for (const variant of [
    { error: { name: "AbortError", code: "ABORTED_BEFORE_DISPATCH" }, contentText: "Error: tool call aborted before dispatch" },
    { error: { name: "ToolNotFoundError", code: "UNKNOWN_TOOL" }, contentText: "Error: unknown tool \"send_message\"" },
    { error: { name: "AbortError", code: "ABORTED_BEFORE_DISPATCH" }, contentText: "Error: 节点交互面已裁剪：禁止调用 send_message" },
    { contentText: "Error: 节点交互面已裁剪：禁止调用 send_message" },
  ]) {
    const f = await readyMember(t);
    f.runner.observeTeamToolCall({ id: "member-a" }, toolCall("member-a", "send_message", "call-benign"));
    assert.equal(f.runner.pendingMemberToolCalls.size, 1);
    f.runner.observeTeamToolCall({ id: "member-a" }, toolResult("call-benign", { ...variant, isError: true }));
    const team = f.runner.teams.peek("lead-session");
    assert.deepEqual(team.violations, [], "派发前拒绝不是违规");
    assert.equal(f.runner.pendingMemberToolCalls.size, 0, "配对的 result 消费 pending");
    await wait(0);
    assert.deepEqual(f.interrupted, [], "不提前 cancel 成员");
  }
});

test("tool/result 确认执行/未知错误 → member_forbidden_tool 只记一次审计；成功结果即使文本含 guard 文案也不能当良性", async (t) => {
  const cases = [
    { name: "actual-success", result: { isError: false, contentText: "message sent" } },
    { name: "unknown-error", result: { isError: true, error: { name: "Error", code: "TOOL_EXECUTION_FAILED" }, contentText: "Error: something failed" } },
    { name: "unrecognized-error-no-code", result: { isError: true, error: { name: "Error" }, contentText: "Error: denied" } },
    { name: "near-guard-text", result: { isError: true, contentText: "Error: 节点交互面已裁剪：禁止调用 read" } },
    { name: "guard-text-not-error-flag", result: { isError: false, contentText: "Error: 节点交互面已裁剪：禁止调用 send_message" } },
  ];
  for (const variant of cases) {
    const f = await readyMember(t);
    f.runner.observeTeamToolCall({ id: "member-a" }, toolCall("member-a", "send_message", "call-bad"));
    f.runner.observeTeamToolCall({ id: "member-a" }, toolResult("call-bad", variant.result));
    const team = f.runner.teams.peek("lead-session");
    const violations = team.violations.filter((v) => v.code === "member_forbidden_tool");
    assert.equal(violations.length, 1, variant.name);
    assert.equal(violations[0].tool, "send_message", variant.name);
    assert.equal(violations[0].callId, "call-bad", variant.name);
    assert.equal(violations[0].subagentId, "member-a", variant.name);
    assert.equal(f.runner.pendingMemberToolCalls.size, 0, variant.name);
    // 重复 result 不重复记账（pending 已消费）。
    f.runner.observeTeamToolCall({ id: "member-a" }, toolResult("call-bad", variant.result));
    assert.equal(team.violations.filter((v) => v.code === "member_forbidden_tool").length, 1, variant.name);
    await wait(0);
    // 确认执行只落违规审计，不自动回收成员（主防线是工具白名单不可见）。
    assert.deepEqual(f.interrupted, [], `${variant.name}: 不自动回收`);
  }
});

test("tool/call 单事件/无 result/无 callId/无配对非禁具事件都不凭猜测定罪；end 清理 pending", async (t) => {
  const f = await readyMember(t);
  // 只在 tool/call 阶段：pending 1，违规 0，等待后也不 cancel。
  f.runner.observeTeamToolCall({ id: "member-a" }, toolCall("member-a", "cluster_team", "call-only"));
  assert.equal(f.runner.pendingMemberToolCalls.size, 1);
  await wait(15);
  assert.deepEqual(f.runner.teams.peek("lead-session").violations, []);
  assert.deepEqual(f.interrupted, []);
  // 无 callId → 无法配对，不 pending 也不定罪。
  f.runner.observeTeamToolCall({ id: "member-a" }, toolCall("member-a", "cluster_team", null));
  assert.equal(f.runner.pendingMemberToolCalls.size, 1);
  // 非禁具 tool/call（同 callId 覆盖旧 pending，防迟到 result 误配）→ result 也不违规。
  f.runner.observeTeamToolCall({ id: "member-a" }, toolCall("member-a", "read_file", "call-only"));
  assert.equal(f.runner.pendingMemberToolCalls.size, 0);
  f.runner.observeTeamToolCall({ id: "member-a" }, toolResult("call-only", { isError: false, contentText: "content" }));
  assert.deepEqual(f.runner.teams.peek("lead-session").violations, []);
  // 无配对 result（从未登记过）→ 忽略。
  f.runner.observeTeamToolCall({ id: "member-a" }, toolResult("call-unknown", { isError: false, contentText: "ok" }));
  assert.deepEqual(f.runner.teams.peek("lead-session").violations, []);
  // 只有 call 无 result → end 时丢弃 pending，不判违规。
  f.runner.observeTeamToolCall({ id: "member-a" }, toolCall("member-a", "send_message", "call-interrupted"));
  assert.equal(f.runner.pendingMemberToolCalls.size, 1);
  assert.equal(endMember(f.runner, "member-a").matched, true);
  assert.equal(f.runner.pendingMemberToolCalls.size, 0);
  assert.deepEqual(f.runner.teams.peek("lead-session").violations, []);
  // 迟到 result 也不会再定罪（pending 已清理）。
  f.runner.observeTeamToolCall({ id: "member-a" }, toolResult("call-interrupted", { isError: false, contentText: "late" }));
  assert.deepEqual(f.runner.teams.peek("lead-session").violations, []);
});

test("tool/call pending map 有界：超过上限淘汰最旧条目，不增长为无界内存", async (t) => {
  const f = await readyMember(t);
  for (let i = 0; i < 2100; i += 1) {
    f.runner.observeTeamToolCall({ id: "member-a" }, toolCall("member-a", "send_message", `call-${i}`));
  }
  assert.ok(f.runner.pendingMemberToolCalls.size <= 2048);
  assert.ok(f.runner.pendingMemberToolCalls.size > 0);
  f.runner.observeTeamToolCall({ id: "member-a" }, toolResult("call-0", { isError: false, contentText: "x" }));
  assert.equal(f.runner.pendingMemberToolCalls.size, 2048, "被淘汰的最旧 call 不会凭迟到 result 定罪");
  assert.deepEqual(f.runner.teams.peek("lead-session").violations, []);
});
