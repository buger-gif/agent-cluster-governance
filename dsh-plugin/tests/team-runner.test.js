// W68 A1b：受管一阶团队的 runner 集成测试（假宿主；不做真实 DSH 隔离验证）。
import test from "node:test";
import assert from "node:assert/strict";
import { createHost, makeCampaign, makeNode, until } from "./helpers/host.mjs";
import { NodeRunner } from "../lib/runner.js";
import { MANAGED_ROLE_ALLOW_CANDIDATES } from "../lib/role-tool-profile.js";

const WORKER_ALLOW = [...MANAGED_ROLE_ALLOW_CANDIDATES.worker];
const WORKER_READONLY_ALLOW = [...MANAGED_ROLE_ALLOW_CANDIDATES.workerReadonly];
const LEADER_ALLOW = [...MANAGED_ROLE_ALLOW_CANDIDATES.leader];
const WORKER_HIDE_PROBES = [
  "plugin_manager", "cordis_inspect", "get_goal", "create_goal", "update_goal",
  "subagent", "subagent_fork", "send_message",
];

function makeRealHost(options = {}) {
  const host = createHost({ subagents: true, holdTurn: true, ...options });
  // node-surface 测试同款：假宿主里补齐会话控制器的 resolveAgent/presets。
  host.services.delete("sandbox");
  const controller = host.services.get("sessionController");
  const presets = host.services.get("permissionPresets");
  delete presets.setPreset;
  presets.set = async (session, preset) => {
    host.calls.set.push({ session, preset });
    if (!session || typeof session !== "object") throw new Error("permissionPresets.set 需要 session 对象");
    if (host.settings.setPresetApplies !== false) session.preset = preset;
    return { accepted: true };
  };
  presets.current = async (session) => {
    host.calls.current.push(session);
    return session?.preset ?? null;
  };
  const originalResolve = controller.resolveAgent.bind(controller);
  controller.resolveAgent = async (sessionId) => {
    const resolved = await originalResolve(sessionId);
    const meta = host.sessions.get(sessionId);
    if (!meta) return resolved;
    if (!meta.session) meta.session = { id: sessionId, preset: null };
    return { ...resolved, agent: { ...(resolved?.agent || {}), session: meta.session } };
  };
  return host;
}

function setup(t, options = {}) {
  const host = makeRealHost(options);
  // 受管 Lead 走白名单 surface：假 agent 必须带可裁剪的工具面（allow/register/guard/get）。
  host.settings.parentAgent = { id: "s1" };
  const agents = host.services.get("agents");
  const originalGet = agents.get.bind(agents);
  const live = new Map();
  const leadAgent = { ...originalGet("s1"), id: "s1", sessionId: "s1" };
  live.set("s1", leadAgent);
  agents.get = (id) => live.get(id) || (id === "s1" ? leadAgent : originalGet(id));
  const runner = new NodeRunner(host.ctx, { config: { nodeTimeoutMs: options.nodeTimeoutMs ?? 60_000 } });
  runner.start();
  t.after(async () => { await runner.dispose(); });
  const subagents = host.services.get("subagents");
  if (subagents && typeof subagents.namesOf !== "function") {
    subagents.namesOf = (agent) => ({ self: agent?.id || null, parent: "lead" });
  }
  const members = new Map();
  function installMember(id, mode = "ok") {
    const rec = {
      restrictCalls: [], getCalls: [], denied: new Set(), allowed: null, own: new Map(), guards: [],
      promptContexts: new Map(), promptRegistrations: [],
    };
    const tools = {
      restrict(filter) {
        rec.restrictCalls.push(filter ? { ...filter } : {});
        if (mode === "throw") throw new Error("member restrict down");
        if (mode === "noop") return undefined;
        const names = [...(filter?.deny || [])];
        const allow = filter?.allow ? [...filter.allow] : null;
        if (allow) rec.allowed = new Set(allow);
        for (const name of names) if (!(mode === "partial" && name === "workflow")) rec.denied.add(name);
        if (mode === "cordis") {
          // 真实 DSH：restrict 返回函数 disposer 且带 .then（清理可异步），限制已同步生效。
          const disposer = () => {};
          disposer.then = (onFulfilled, onRejected) => Promise.resolve(undefined).then(onFulfilled, onRejected);
          return disposer;
        }
        return () => {};
      },
      register(definition) {
        if (rec.own.has(definition.name)) throw new Error(`duplicate tool ${definition.name}`);
        rec.own.set(definition.name, definition);
        return () => {
          if (rec.own.get(definition.name) === definition) rec.own.delete(definition.name);
        };
      },
      guard(fn) {
        rec.guards.push(fn);
        return () => {
          const index = rec.guards.indexOf(fn);
          if (index >= 0) rec.guards.splice(index, 1);
        };
      },
      get(name) {
        rec.getCalls.push(name);
        if (rec.own.has(name)) return rec.own.get(name);
        if (mode === "noop") return { name };
        if (rec.allowed && !rec.allowed.has(name)) return undefined;
        if (rec.denied.has(name)) return undefined;
        return { name };
      },
      getAll() {
        return [...rec.own.values()];
      },
    };
    rec.tools = tools;
    // 真实 DSH 的 agent.ctx.systemPrompt：同 agent scope 按 context name 注册/释放；
    // 成员身份提示替换必须在 restrict 的同一个同步接纳步骤里注册成功。
    const systemPrompt = {
      getContextOrder(name) {
        return name === "SUBAGENT_DELEGATION" ? 120 : undefined;
      },
      context(spec) {
        if (rec.promptContexts.has(spec.name)) throw new Error(`duplicate prompt context: ${spec.name}`);
        rec.promptContexts.set(spec.name, spec);
        rec.promptRegistrations.push(spec);
        return () => {
          if (rec.promptContexts.get(spec.name) === spec) rec.promptContexts.delete(spec.name);
        };
      },
    };
    live.set(id, {
      id,
      sessionId: id,
      ctx: {
        tools,
        systemPrompt,
        get: (name) => (name === "tools" ? tools : (name === "systemPrompt" ? systemPrompt : undefined)),
      },
    });
    members.set(id, rec);
    return rec;
  }
  function emitUsage(sessionId, { seq = 1, input = 100, output = 20, cached = 3, provider = "member-p", model = "member-model" } = {}) {
    host.emit(sessionId, {
      type: "assistant/message",
      seq,
      data: {
        message: { content: [{ type: "text", text: `${sessionId}:private-output` }], source: { kind: "model", provider, model } },
        usage: { inputTokens: input, outputTokens: output, cached_tokens: cached },
      },
    });
  }
  return { host, runner, live, members, installMember, emitUsage };
}

function memberStart(runner, id, parentSessionId = "s1") {
  return runner.handleHostSubagentEvent({ id, parentSessionId, provider: "agent-cluster" }, "start", null);
}
function memberEnd(runner, id, parentSessionId = "s1") {
  return runner.handleHostSubagentEvent({ id, parentSessionId }, "end", null);
}

// W68-hardening：手工驱动 lead 的多个回合（假宿主 holdTurn 的 emitTurn 只能发一个回合）。
function leadAssistant(host, sessionId, { seq, text, input = 10, output = 5, cached = 0, cacheWrite = 0 } = {}) {
  const usage = { inputTokens: input, outputTokens: output };
  if (cached) usage.cached_tokens = cached;
  if (cacheWrite) usage.cacheWriteTokens = cacheWrite;
  host.emit(sessionId, {
    type: "assistant/message",
    seq,
    data: {
      message: {
        content: [{ type: "text", text: String(text ?? "") }],
        source: { kind: "model", provider: "lead-p", model: "lead-m" },
      },
      usage,
    },
  });
}

function leadTurnEnd(host, sessionId, seq, kind = "completed", extra = {}) {
  host.emit(sessionId, {
    type: "turn/end",
    seq,
    data: {
      reason: kind === "error" ? { kind: "error", error: { message: "lead model crashed" } } : { kind },
      ...extra,
    },
  });
}

function wait(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

test("session lead：prompt 前注册；成员 start 同步全量 restrict；end 转 inactive；finalize 早于 forget，usage 含成员且父文本不混入", async (t) => {
  const { host, runner, installMember, emitUsage } = setup(t);
  const memberA = installMember("member-a");
  const memberB = installMember("member-b");
  const controller = host.services.get("sessionController");
  const rawPrompt = controller.prompt.bind(controller);
  let teamAtPrompt = null;
  controller.prompt = async (request, signal) => {
    teamAtPrompt = runner.teams.peek("s1");
    return rawPrompt(request, signal);
  };
  const campaign = makeCampaign({ id: "campaign-team", taskSpec: { units: 1, independentUnits: 1 } });
  const node = makeNode({ id: "node-lead", unitId: "unit-lead", teamRole: "lead", teamSize: 2 });
  const pending = runner.execute({ campaign, node });
  await until(() => host.calls.prompt.length === 1, "lead prompt");
  assert.ok(teamAtPrompt, "registerLead 必须早于 prompt");
  assert.equal(teamAtPrompt.leadSessionId, "s1");
  assert.equal(teamAtPrompt.campaignId, "campaign-team");
  assert.equal(teamAtPrompt.nodeId, "node-lead");
  assert.equal(teamAtPrompt.unitId, "unit-lead");
  assert.equal(teamAtPrompt.teamSize, 2);
  assert.deepEqual(teamAtPrompt.members, []);
  assert.equal(runner.teams.isManagedSession("s1"), true);
  // 受管 Lead 走白名单 restrict({allow})：放行 subagent/send_message/list_agents/cluster_task 与 peer 工具。
  const leadSurface = host.calls.toolRestrict.find((r) => r.agentId === "s1");
  assert.ok(leadSurface);
  assert.deepEqual(leadSurface.deny, []);
  assert.deepEqual([...leadSurface.filter.allow], LEADER_ALLOW);
  for (const name of ["subagent", "send_message", "list_agents", "cluster_task", "cluster_peers", "cluster_peer_send"]) {
    assert.ok(leadSurface.filter.allow.includes(name), `Leader 白名单应含 ${name}`);
  }
  for (const name of ["subagent_fork", "workflow", "cluster_team", "ask_user_question"]) {
    assert.equal(leadSurface.filter.allow.includes(name), false, `Leader 白名单不应含 ${name}`);
  }
  assert.deepEqual(host.calls.toolRestrict.map((r) => r.agentId), ["s1"], "prepare 时还没有成员 restrict");

  const a = memberStart(runner, "member-a");
  assert.deepEqual([a.managed, a.accepted, a.cancel, a.surface.ok], [true, true, false, true]);
  assert.equal(memberA.restrictCalls.length, 1, "必须在 handleHostSubagentEvent 返回前同步 restrict");
  assert.deepEqual(memberA.restrictCalls[0], { allow: WORKER_ALLOW });
  for (const forbidden of ["send_message", "list_agents", "subagent", "cluster_task", "workflow"]) {
    assert.equal(memberA.allowed.has(forbidden), false, `成员白名单不应含 ${forbidden}`);
    assert.equal(memberA.tools.get(forbidden), undefined, `成员读不到 ${forbidden}`);
  }
  for (const kept of ["bash", "read", "edit", "write", "glob", "grep", "apply_patch"]) {
    assert.equal(memberA.allowed.has(kept), true, `成员保留工作工具 ${kept}`);
  }
  assert.equal(runner.teams.isManagedSession("member-a"), true);
  const b = memberStart(runner, "member-b");
  assert.equal(b.accepted, true);
  assert.equal(memberB.restrictCalls.length, 1);
  const team = runner.teams.peek("s1");
  assert.deepEqual(team.members.map((m) => [m.subagentId, m.order, m.activity, m.governance]), [
    ["member-a", 1, "running", "managed"], ["member-b", 2, "running", "managed"],
  ]);
  assert.equal(memberStart(runner, "member-a").accepted, true, "重复 start 幂等，不再 restrict");
  assert.equal(memberA.restrictCalls.length, 1);

  emitUsage("member-a", { seq: 1, input: 100, output: 20, cached: 3, provider: "pa", model: "ma" });
  emitUsage("member-b", { seq: 1, input: 50, output: 10, cached: 1, provider: "pb", model: "mb" });
  assert.equal(memberEnd(runner, "member-a").matched, true);
  assert.equal(memberEnd(runner, "member-b").matched, true);
  assert.deepEqual(team.members.map((m) => [m.activity, typeof m.endedAt]), [["inactive", "string"], ["inactive", "string"]]);
  assert.equal(team.tokens.input, 0, "未 finalize 前不落账 tokens");

  const originalForget = runner.tracker.forget.bind(runner.tracker);
  let atForget = null;
  runner.tracker.forget = (sessionId) => {
    if (sessionId === "s1") {
      atForget = {
        lid: runner.tracker.snapshot("s1", { seq: 0, end: null }),
        a: runner.tracker.snapshot("member-a", { seq: 0, end: null }),
        b: runner.tracker.snapshot("member-b", { seq: 0, end: null }),
      };
    }
    return originalForget(sessionId);
  };
  host.emitTurn("s1");
  const outcome = await pending;
  assert.ok(atForget, "forget 钩子应被调用");
  assert.equal(atForget.lid.usage.input, 11);
  assert.equal(atForget.a.usage.input, 100);
  assert.equal(atForget.b.usage.input, 50);
  assert.equal(outcome.status, "completed");
  assert.equal(outcome.sessionId, "s1");
  assert.match(outcome.text, /completed/, "父节点 text 仍是 lead 自己的完成内容");
  assert.equal(JSON.stringify(outcome).includes("member-a:private-output"), false, "成员正文不能混入父节点文本");
  assert.deepEqual(outcome.leadTokens, { input: 11, output: 7, cached: 2 });
  assert.deepEqual(outcome.memberTokens, { input: 150, output: 30, cached: 4 });
  assert.deepEqual(outcome.tokens, { input: 161, output: 37, cached: 6 }, "outcome 只保留一份合计，不重复加 lead");
  assert.deepEqual(outcome.team.tokens, outcome.tokens);
  assert.deepEqual(outcome.team.leadTokens, outcome.leadTokens);
  assert.equal(outcome.team.memberCount, 2);
  assert.equal(outcome.team.capacityWeight, 3);
  assert.equal(outcome.team.members[0].actualModel.model, "ma");
  assert.equal(outcome.team.members[1].actualModel.provider, "pb");
  assert.equal(outcome.team.members[0].tokens.input, 100);
  assert.equal(outcome.team.status, "closed");
  assert.equal(outcome.team.resultStatus, "completed");
  assert.equal(outcome.team.closeReason, "completed");
  assert.ok(outcome.team.closedAt);
  assert.deepEqual(outcome.team.violations, []);
  assert.equal(host.calls.toolRestrict.length, 1, "member restrict 走同步注入工具，不经 fake async tools");
  assert.equal(runner.tracker.snapshot("s1", { seq: 0, end: null }).usage.input, 0, "finalize 后 tracker 已 forget");
  assert.doesNotThrow(() => JSON.parse(JSON.stringify(outcome.team)));
});

test("无受管 lead 的宿主 start 不碰成员；普通节点只保留只读工作工具白名单且不注册 team", async (t) => {
  const { host, runner, installMember } = setup(t);
  const rec = installMember("stranger-child");
  assert.deepEqual(runner.handleHostSubagentEvent({ id: "stranger-child", parentSessionId: "no-such-lead" }, "start", {}), { managed: false });
  assert.equal(rec.restrictCalls.length, 0);
  assert.equal(rec.getCalls.length, 0);
  const node = makeNode({ id: "node-plain", unitId: "unit-plain" });
  const pending = runner.execute({ campaign: makeCampaign(), node });
  await until(() => host.calls.prompt.length === 1, "plain prompt");
  assert.equal(runner.teams.peek("s1"), null);
  assert.equal(runner.teams.isManagedSession("s1"), false);
  const plainSurface = host.calls.toolRestrict.find((r) => r.agentId === "s1");
  assert.ok(plainSurface);
  assert.deepEqual(plainSurface.deny, []);
  assert.deepEqual([...plainSurface.filter.allow], WORKER_READONLY_ALLOW);
  assert.equal(plainSurface.filter.allow.includes("subagent"), false);
  host.emitTurn("s1");
  const outcome = await pending;
  assert.equal(outcome.status, "completed");
  assert.equal("team" in outcome, false);
  assert.equal(runner.teams.list().length, 0);
});

test("溢出：超 teamSize 的 child 被拒绝并异步 interrupt，违规只记审计、lead 正常交付", async (t) => {
  const { host, runner, installMember, emitUsage } = setup(t);
  installMember("member-a");
  installMember("member-over");
  const node = makeNode({ id: "node-lead", teamRole: "lead", teamSize: 1 });
  const pending = runner.execute({ campaign: makeCampaign(), node });
  await until(() => host.calls.prompt.length === 1, "lead prompt");
  assert.equal(memberStart(runner, "member-a").accepted, true);
  emitUsage("member-a", { input: 100, output: 20, cached: 3 });
  const over = memberStart(runner, "member-over");
  assert.deepEqual([over.managed, over.accepted, over.cancel, over.violation.code], [true, false, true, "team_size_exceeded"]);
  await until(() => host.calls.interrupt.includes("member-over"), "overflow interrupt");
  assert.equal(runner.teams.isManagedSession("member-over"), false);
  assert.equal(memberEnd(runner, "member-a").matched, true);
  host.emitTurn("s1");
  const outcome = await pending;
  assert.equal(outcome.status, "completed");
  assert.equal(outcome.failureCode, undefined);
  assert.equal(outcome.team.status, "closed");
  assert.equal(outcome.team.resultStatus, "completed");
  assert.equal(outcome.team.closeReason, "completed");
  assert.deepEqual(outcome.teamViolationCodes, ["team_size_exceeded"]);
  assert.equal(outcome.team.members.length, 1);
  assert.deepEqual(outcome.team.violations.map((v) => [v.code, v.subagentId]), [["team_size_exceeded", "member-over"]]);
  assert.deepEqual(outcome.team.rejected.map((r) => [r.subagentId, r.reason, r.parentSessionId]), [["member-over", "team_size_exceeded", "s1"]]);
  assert.deepEqual(outcome.tokens, { input: 111, output: 27, cached: 5 }, "被拒 child 不计 tokens");
});

test("成员同步裁剪失败：违规可审计、立即取消，不外溢为 managed；违规不改 lead 交付状态", async (t) => {
  const { host, runner, installMember } = setup(t);
  const bad = installMember("member-bad", "noop");
  const node = makeNode({ id: "node-lead", teamRole: "lead", teamSize: 2 });
  const pending = runner.execute({ campaign: makeCampaign(), node });
  await until(() => host.calls.prompt.length === 1, "lead prompt");
  const res = memberStart(runner, "member-bad");
  assert.deepEqual([res.managed, res.accepted, res.cancel, res.violation.code], [true, false, true, "member_surface_failed"]);
  assert.equal(bad.restrictCalls.length, 1);
  assert.deepEqual(bad.restrictCalls[0], { allow: WORKER_ALLOW });
  const team = runner.teams.peek("s1");
  assert.equal(team.members.length, 1);
  assert.equal(team.members[0].surface.ok, false);
  assert.ok(team.members[0].surface.missing.length > 0);
  assert.match(team.members[0].surface.error, /still visible|仍有工具可见|裁剪/i);
  assert.equal(runner.teams.isManagedSession("member-bad"), false);
  await until(() => host.calls.interrupt.includes("member-bad"), "failed-surface interrupt");
  assert.deepEqual(memberEnd(runner, "member-bad"), { managed: true, matched: true, subagentId: "member-bad", activity: "inactive" });
  host.emitTurn("s1");
  const outcome = await pending;
  assert.equal(outcome.status, "completed");
  assert.equal(outcome.failureCode, undefined);
  assert.equal(outcome.team.resultStatus, "completed");
  assert.equal(outcome.team.closeReason, "completed");
  assert.deepEqual(outcome.team.violations.map((v) => [v.code, v.subagentId]), [["member_surface_failed", "member-bad"]]);
  assert.deepEqual(outcome.tokens, { input: 11, output: 7, cached: 2 });
});

test("父取消/abort：正常 outcome 路径先 closeForLead 回收 running 成员，再 finalize 保留成员 usage", async (t) => {
  const { host, runner, installMember, emitUsage } = setup(t);
  installMember("member-a");
  installMember("member-b");
  const ac = new AbortController();
  const node = makeNode({ id: "node-lead", teamRole: "lead", teamSize: 3 });
  const pending = runner.execute({ campaign: makeCampaign(), node, signal: ac.signal });
  await until(() => host.calls.prompt.length === 1, "lead prompt");
  assert.equal(memberStart(runner, "member-a").accepted, true);
  assert.equal(memberStart(runner, "member-b").accepted, true);
  emitUsage("member-a", { input: 30, output: 6, cached: 1 });
  emitUsage("member-b", { input: 40, output: 8, cached: 2 });
  emitUsage("s1", { seq: 1, input: 5, output: 2, cached: 0, provider: "lead-p", model: "lead-m" });
  assert.equal(memberEnd(runner, "member-a").matched, true);
  ac.abort();
  const outcome = await pending;
  assert.equal(outcome.status, "cancelled");
  await until(() => host.calls.interrupt.includes("member-b"), "running member interrupt on abort");
  assert.equal(host.calls.interrupt.includes("member-a"), false, "已 end inactive 的成员不重复回收");
  assert.equal(outcome.team.status, "closed");
  assert.equal(outcome.team.closeReason, "aborted");
  assert.equal(outcome.team.resultStatus, "cancelled");
  assert.ok(outcome.team.recoveries.some((r) => r.subagentId === "member-b" && r.reason === "aborted"));
  assert.equal(outcome.team.members.find((m) => m.subagentId === "member-b").activity, "running", "end 未到不伪标 inactive");
  assert.deepEqual(outcome.memberTokens, { input: 70, output: 14, cached: 3 });
  assert.deepEqual(outcome.leadTokens, { input: 5, output: 2, cached: 0 });
  assert.deepEqual(outcome.tokens, { input: 75, output: 16, cached: 3 });
  assert.equal(runner.tracker.snapshot("s1", { seq: 0, end: null }).usage.input, 0);
  assert.equal(runner.teams.peek("s1").status, "closed");
});

test("W68 P1-3 回归 runSubagentNode：受管 lead 严禁 subagent 执行体（不启动激活/不注册团队）；普通节点 subagent 的失败错误映射仍保留 stopReason", async (t) => {
  const { host, runner, installMember } = setup(t);
  const subagents = host.services.get("subagents");
  const originalStart = subagents.startActivation.bind(subagents);
  let activationCalls = 0;
  subagents.startActivation = async (spec) => {
    activationCalls += 1;
    return originalStart(spec);
  };
  const leadNode = makeNode({ id: "node-sub-lead", unitId: "unit-sub", teamRole: "lead", teamSize: 2 });
  const leadOutcome = await runner.execute({
    campaign: makeCampaign({ policy: { nodeMode: "subagent", timeoutMs: 60_000 } }),
    node: leadNode,
  });
  assert.equal(leadOutcome.status, "failed");
  assert.equal(leadOutcome.failureCode || leadOutcome.code, "lead_requires_session");
  assert.match(String(leadOutcome.error || ""), /受管 lead 不支持 subagent/);
  assert.equal(activationCalls, 0, "lead 不得启动 subagent 激活");
  assert.equal(host.calls.prompt.length, 0);
  assert.equal(runner.teams.peek("child-1"), null, "不得为 lead 注册任何受管团队");

  // 普通节点 nodeMode=subagent 行为不变：provider_crashed 结果映射为 failed 并保留 stopReason/部分输出。
  const host2 = setup(t);
  const sub2 = host2.host.services.get("subagents");
  const init2 = sub2.startActivation.bind(sub2);
  sub2.startActivation = async (spec) => {
    const activation = await init2(spec);
    return { ...activation, result: Promise.resolve({ output: [{ type: "text", text: "partial output" }], stopReason: "provider_crashed", diagnostic: "provider crashed" }) };
  };
  const outcome2 = await host2.runner.execute({
    campaign: makeCampaign({ policy: { nodeMode: "subagent", timeoutMs: 60_000 } }),
    node: makeNode({ id: "node-sub-fail" }),
  });
  assert.equal(outcome2.status, "failed");
  assert.equal(outcome2.stopReason, "provider_crashed");
  assert.match(outcome2.error, /provider crashed/);
  assert.ok(outcome2.allText.includes("partial output"));
  assert.equal("team" in outcome2, false);
});

test("W68-hardening：lead 首个 turn/end 成员仍在跑不得提前结算；成员完成后的后续回合才收口并归集四桶用量", async (t) => {
  const { host, runner, installMember, emitUsage } = setup(t);
  const memberA = installMember("member-a");
  const node = makeNode({ id: "node-lead", teamRole: "lead", teamSize: 2 });
  const pending = runner.execute({
    campaign: makeCampaign({ id: "campaign-team-wait", taskSpec: { units: 1, independentUnits: 1 } }),
    node,
  });
  let settled = false;
  pending.then(() => { settled = true; });
  const originalWaitTurn = runner.tracker.waitTurn.bind(runner.tracker);
  let waitTurnCalls = 0;
  runner.tracker.waitTurn = (...args) => {
    waitTurnCalls += 1;
    return originalWaitTurn(...args);
  };
  await until(() => host.calls.prompt.length === 1, "lead prompt");
  assert.equal(memberStart(runner, "member-a").accepted, true);
  emitUsage("member-a", { seq: 1, input: 100, output: 20, cached: 3 });

  // lead 第一回合：原生 subagent 工具立即返回，lead 先说“已派发，等通知”后 turn/end；此时成员仍在跑。
  host.sessions.get("s1").running = false;
  leadAssistant(host, "s1", { seq: 1, text: "已调用 subagent（立即返回），等待成员完成通知…", input: 10, output: 5, cached: 2, cacheWrite: 2 });
  leadTurnEnd(host, "s1", 2, "completed");
  await wait(60);
  assert.equal(settled, false, "成员 running 时 lead 首个 turn/end 不得结算节点");
  assert.equal(runner.teams.peek("s1").status, "open", "等待期间团队保持 open");
  assert.equal(waitTurnCalls, 2, "首回合结束后应再次等待后续 lead 回合，而不是返回完成");
  assert.equal(host.calls.dispose.length, 0, "不得提前 dispose/中断仍在运行的成员");
  assert.equal(host.calls.cancel.includes("member-a"), false, "不得取消仍在正常运行的成员");
  assert.equal(runner.teams.isManagedSession("member-a"), true);
  assert.deepEqual(memberA.allowed, new Set(WORKER_ALLOW));
  assert.equal(memberA.tools.get("send_message"), undefined);

  // 成员完成：再有真实 usage 收据 + subagent/end；宿主随后为 lead 起后续回合。
  emitUsage("member-a", { seq: 3, input: 40, output: 7, cached: 1 });
  assert.equal(memberEnd(runner, "member-a").matched, true);
  host.sessions.get("s1").running = true;
  leadAssistant(host, "s1", { seq: 3, text: "FINAL: 成员结果已回收，交付完成", input: 12, output: 9, cached: 1 });
  leadTurnEnd(host, "s1", 4, "completed");
  host.sessions.get("s1").running = false;

  const outcome = await pending;
  assert.equal(outcome.status, "completed");
  assert.match(outcome.text, /FINAL: 成员结果已回收/);
  assert.equal(outcome.allText.includes("等待成员完成通知"), false, "首轮临时文本不得混入最终交付文本");
  assert.equal(outcome.allText.includes("member-a:private-output"), false, "成员正文不得混入 lead 文本");
  assert.equal(outcome.sessionId, "s1");
  assert.equal(outcome.team.status, "closed");
  assert.equal(outcome.team.resultStatus, "completed");
  assert.equal(outcome.team.closeReason, "completed");
  assert.deepEqual(outcome.team.violations, []);
  assert.equal(outcome.team.members[0].activity, "inactive");
  assert.equal(typeof outcome.team.members[0].endedAt, "string");

  // W70-3.0 兼容的四桶原始用量归集：lead + 成员全部 assistant/message 收据，不把成员正文/私有文本混入。
  const usage = outcome.usage;
  assert.ok(usage, "outcome 应带原始用量汇总");
  assert.equal(usage.known, true);
  assert.deepEqual(usage.buckets, { uncachedInput: 162, cacheRead: 7, cacheWrite: 2, output: 41 });
  assert.equal(usage.receiptCount, 4);
  assert.equal(usage.knownCount, 4);
  assert.equal(usage.unknownCount, 0);
  assert.deepEqual(usage.receipts.map((r) => r.receiptId).sort(), [
    "usage:member-a:1", "usage:member-a:3", "usage:s1:1", "usage:s1:3",
  ]);
  assert.equal(new Set(usage.receipts.map((r) => r.receiptId)).size, 4, "receiptId 唯一，不允许双计");
  assert.deepEqual(usage.legs.members.buckets, { uncachedInput: 140, cacheRead: 4, cacheWrite: 0, output: 27 });
  assert.equal(usage.legs.members.receiptCount, 2);
  assert.deepEqual(usage.legs.lead.buckets, { uncachedInput: 22, cacheRead: 3, cacheWrite: 2, output: 14 });
  assert.equal(usage.legs.lead.receiptCount, 2);
  assert.deepEqual(outcome.team.usage, usage, "team.usage 与 outcome.usage 同源一致");
  // W70-3 D1b：engine 预算入口 outcome.usageReceipts 只带成员收据；lead 走 host outcome.receipts。
  assert.deepEqual(outcome.usageReceipts.map((r) => r.receiptId).sort(), ["usage:member-a:1", "usage:member-a:3"]);
  assert.ok(outcome.receipts.some((r) => r.receiptId.startsWith("host:s1:")), "lead host 收据仍由 outcome.receipts 提供");
  assert.equal(outcome.usageReceipts.some((r) => r.sessionId === "s1"), false, "lead 的 usage: 收据不得再进 usageReceipts（否则与 host 收据双计）");
  assert.ok(outcome.receipts.length >= 1);
  assert.ok(outcome.receipts.every((r) => r.receiptId.startsWith("host:s1:")), "outcome.receipts 只含 lead host 收据");
  assert.equal(
    new Set([...outcome.receipts.map((r) => r.receiptId), ...outcome.usageReceipts.map((r) => r.receiptId)]).size,
    outcome.receipts.length + outcome.usageReceipts.length,
    "host 与成员 usage 收据合并后 receiptId 无重复",
  );
  assert.deepEqual(outcome.tokens, { input: 162, output: 41, cached: 7 }, "legacy tokens 与四桶合计一致");
  assert.deepEqual(outcome.leadTokens, { input: 22, output: 14, cached: 3 });
  assert.deepEqual(outcome.memberTokens, { input: 140, output: 27, cached: 4 });
  assert.deepEqual(outcome.team.members[0].tokens, { input: 140, output: 27, cached: 4 });
  assert.equal(outcome.team.members[0].usage.receiptCount, 2);
  assert.equal(outcome.team.members[0].actualModel.provider, "member-p");
  assert.equal(outcome.team.members[0].actualModel.model, "member-model");
  assert.equal(outcome.actualModel.model, "lead-m");
  assert.deepEqual(outcome.memberTokens, outcome.team.memberTokens);
});

test("W70-3 D1b：部分成员收据未知仍保留在 outcome.usageReceipts，known 口径与 team.usage 一致且不伪造四桶", async (t) => {
  const { host, runner, installMember, emitUsage } = setup(t);
  installMember("member-a");
  installMember("member-b");
  const node = makeNode({ id: "node-lead-partial", teamRole: "lead", teamSize: 3 });
  const pending = runner.execute({
    campaign: makeCampaign({ id: "campaign-team-partial", taskSpec: { units: 1, independentUnits: 1 } }),
    node,
  });
  await until(() => host.calls.prompt.length === 1, "lead prompt");
  assert.equal(memberStart(runner, "member-a").accepted, true);
  assert.equal(memberStart(runner, "member-b").accepted, true);
  emitUsage("member-a", { seq: 1, input: 50, output: 5, cached: 2 });
  // 成员 b 的 assistant/message 只有 inputTokens：缺 output 桶 → 真实适配层判 unknown，但仍带稳定 receiptId。
  host.emit("member-b", {
    type: "assistant/message",
    seq: 1,
    data: {
      message: {
        content: [{ type: "text", text: "partial" }],
        source: { kind: "model", provider: "member-p", model: "member-model" },
      },
      usage: { inputTokens: 10 },
    },
  });
  leadAssistant(host, "s1", { seq: 1, input: 7, output: 3 });
  leadTurnEnd(host, "s1", 2, "completed");
  assert.equal(memberEnd(runner, "member-a").matched, true);
  assert.equal(memberEnd(runner, "member-b").matched, true);
  host.sessions.get("s1").running = false;
  const outcome = await pending;

  assert.equal(outcome.team.usage.known, false);
  assert.equal(outcome.team.usage.receiptCount, 3);
  assert.equal(outcome.team.usage.knownCount, 2);
  assert.equal(outcome.team.usage.unknownCount, 1);
  assert.deepEqual(outcome.usageReceipts.map((r) => r.receiptId).sort(), ["usage:member-a:1", "usage:member-b:1"]);
  const unknown = outcome.usageReceipts.find((r) => r.receiptId === "usage:member-b:1");
  assert.equal(unknown.known, false);
  assert.equal(unknown.reason, "usage_invalid");
  assert.deepEqual(unknown.buckets, { uncachedInput: 0, cacheRead: 0, cacheWrite: 0, output: 0 });
  assert.equal(unknown.sessionId, "member-b");
  assert.equal(outcome.usageReceipts.some((r) => r.receiptId.startsWith("usage:s1:")), false, "lead usage 收据仍不交 engine");
  assert.equal(outcome.usageReceipts.some((r) => r.receiptId.startsWith("host:")), false, "outcome.receipts 才是 host 收据通道");
  assert.ok(outcome.receipts.filter((r) => r.receiptId.startsWith("host:s1:")).length >= 1);
  assert.equal(outcome.tokens.input, 67, "legacy tokens 仍按既有口径汇总（含未知成员零桶）");
});

test("W70-3 P2：DSH 0.4 data.usage 的成员收据与 team.usage 均 known", async (t) => {
  const { host, runner, installMember, emitUsage } = setup(t);
  installMember("member-a");
  const node = makeNode({ id: "node-lead-nested-usage", teamRole: "lead", teamSize: 2 });
  const pending = runner.execute({
    campaign: makeCampaign({ id: "campaign-team-nested-usage", taskSpec: { units: 1, independentUnits: 1 } }),
    node,
  });
  await until(() => host.calls.prompt.length === 1, "lead prompt");
  assert.equal(memberStart(runner, "member-a").accepted, true);
  // DSH 0.4 形状：usage 在 event.data.usage。
  host.emit("member-a", {
    type: "assistant/message",
    seq: 1,
    data: {
      message: {
        content: [{ type: "text", text: "member-a:nested-output" }],
        source: { kind: "model", provider: "member-p", model: "member-model" },
      },
      usage: { inputTokens: 11, outputTokens: 3 },
    },
  });
  // 后续一次已知用量观测（同为 data.usage）。
  emitUsage("member-a", { seq: 2, input: 5, output: 2, cached: 0 });
  leadAssistant(host, "s1", { seq: 1, input: 7, output: 3 });
  leadTurnEnd(host, "s1", 2, "completed");
  assert.equal(memberEnd(runner, "member-a").matched, true);
  host.sessions.get("s1").running = false;
  const outcome = await pending;

  assert.equal(outcome.status, "completed");
  const member = outcome.team.members[0];
  assert.equal(member.usage.known, true, "data.usage 成员不能因 usage_missing 变成未知");
  assert.deepEqual(member.usage.buckets, { uncachedInput: 16, cacheRead: 0, cacheWrite: 0, output: 5 });
  assert.equal(member.usage.receiptCount, 2);
  assert.equal(member.usage.knownCount, 2);
  assert.equal(member.usage.unknownCount, 0);
  const selected = outcome.usageReceipts.filter((r) => r.sessionId === "member-a");
  assert.deepEqual(selected.map((r) => r.receiptId), ["usage:member-a:1", "usage:member-a:2"]);
  for (const r of selected) assert.equal(r.known, true);
  assert.deepEqual(selected[0].buckets, { uncachedInput: 11, cacheRead: 0, cacheWrite: 0, output: 3 });
  assert.deepEqual(selected[1].buckets, { uncachedInput: 5, cacheRead: 0, cacheWrite: 0, output: 2 });
  assert.equal(outcome.team.usage.known, true);
  assert.equal(outcome.team.usage.knownCount, 3, "lead 1 条 + 成员 2 条");
  assert.equal(outcome.team.usage.unknownCount, 0);
  assert.equal(outcome.usageReceipts.some((r) => r.reason === "usage_missing"), false);
  assert.equal(outcome.usageReceipts.some((r) => r.receiptId.startsWith("usage:s1:")), false);
});

test("W70-3 P1：成员 65 条 known 收据溢出 → raw 桶全量、团队收据多一条 known:false marker，重复事件不双计", async (t) => {
  const { host, runner, installMember, emitUsage } = setup(t);
  installMember("member-a");
  const node = makeNode({ id: "node-lead-overflow", teamRole: "lead", teamSize: 2 });
  const pending = runner.execute({
    campaign: makeCampaign({ id: "campaign-team-overflow", taskSpec: { units: 1, independentUnits: 1 } }),
    node,
  });
  await until(() => host.calls.prompt.length === 1, "lead prompt");
  assert.equal(memberStart(runner, "member-a").accepted, true);
  // 65 次真实调用，每次 10 input + 1 output（11 tokens）；真实合计 715 tokens。
  for (let seq = 1; seq <= 65; seq += 1) emitUsage("member-a", { seq, input: 10, output: 1, cached: 0 });
  // 重复事件（明细窗口内 seq1/30 与已淘汰 seq65）都不能再次累计 raw buckets 或溢出计数。
  emitUsage("member-a", { seq: 1, input: 10, output: 1, cached: 0 });
  emitUsage("member-a", { seq: 30, input: 10, output: 1, cached: 0 });
  emitUsage("member-a", { seq: 65, input: 10, output: 1, cached: 0 });
  const pre = runner.tracker.snapshot("member-a", { seq: 0, end: null });
  assert.equal(pre.usageRaw.receiptCount, 65);
  assert.equal(pre.usageRaw.knownCount, 65);
  assert.equal(pre.usageRaw.unknownCount, 0);
  assert.equal(pre.usageRaw.dropped, 1);
  assert.equal(pre.usageRaw.known, false, "明细截断后 fail-closed，不宣称全部 known");
  assert.deepEqual(pre.usageRaw.buckets, { uncachedInput: 650, cacheRead: 0, cacheWrite: 0, output: 65 });
  assert.equal(pre.usageReceipts.length, 65, "64 条明细 + 1 条溢出 marker");
  const preMarkers = pre.usageReceipts.filter((r) => r.receiptId === "usage:member-a:overflow");
  assert.equal(preMarkers.length, 1);
  assert.equal(preMarkers[0].known, false);
  assert.equal(preMarkers[0].source, "usage:overflow");
  assert.equal(preMarkers[0].reason, "receipt_window_truncated");
  assert.equal(preMarkers[0].dropped, 1);
  assert.equal(preMarkers[0].sessionId, "member-a");
  assert.deepEqual(preMarkers[0].buckets, { uncachedInput: 0, cacheRead: 0, cacheWrite: 0, output: 0 });
  const again = runner.tracker.snapshot("member-a", { seq: 0, end: null });
  assert.equal(again.usageReceipts.filter((r) => r.receiptId === "usage:member-a:overflow").length, 1, "重复 snapshot 不重复 push marker");
  assert.equal(again.usageRaw.receiptCount, 65);
  assert.equal(again.usageRaw.dropped, 1);

  leadAssistant(host, "s1", { seq: 1, input: 7, output: 3 });
  leadTurnEnd(host, "s1", 2, "completed");
  assert.equal(memberEnd(runner, "member-a").matched, true);
  host.sessions.get("s1").running = false;
  const outcome = await pending;

  assert.equal(outcome.status, "completed");
  const team = outcome.team;
  assert.equal(team.usage.known, false, "成员明细截断时 team.usage 不得 reliable");
  assert.equal(team.usage.legs.members.known, false);
  assert.deepEqual(team.usage.legs.members.buckets, { uncachedInput: 650, cacheRead: 0, cacheWrite: 0, output: 65 }, "raw 桶仍含全部 65 次调用");
  assert.equal(team.usage.legs.members.receiptCount, 65);
  assert.equal(team.usage.legs.members.knownCount, 65);
  assert.equal(team.usage.legs.members.unknownCount, 0, "raw unknownCount 只数真实未知调用，不把 marker 算进去");
  const memberReceipts = team.usage.receipts.filter((r) => r.sessionId === "member-a");
  assert.equal(memberReceipts.length, 65);
  const marker = memberReceipts.find((r) => r.receiptId === "usage:member-a:overflow");
  assert.ok(marker, "team.usage.receipts 必须带溢出 marker");
  assert.equal(marker.known, false);
  assert.equal(marker.source, "usage:overflow");
  assert.equal(marker.reason, "receipt_window_truncated");
  assert.equal(marker.dropped, 1);
  assert.deepEqual(marker.buckets, { uncachedInput: 0, cacheRead: 0, cacheWrite: 0, output: 0 });
  assert.equal(outcome.usageReceipts.length, 65, "64 条成员明细 + 1 条 marker；lead 的 usage: 不交 engine");
  assert.equal(outcome.usageReceipts.filter((r) => r.known === true).length, 64);
  assert.equal(outcome.usageReceipts.reduce((n, r) => n + (r.known === true ? r.buckets.uncachedInput + r.buckets.output : 0), 0), 704, "只有 64 条明细可计，溢出部分不虚报具体数值");
  assert.equal(outcome.usageReceipts.some((r) => r.sessionId === "s1"), false);
  assert.equal(new Set(outcome.usageReceipts.map((r) => r.receiptId)).size, outcome.usageReceipts.length);
  assert.equal(outcome.usageReceipts.filter((r) => r.receiptId === "usage:member-a:overflow").length, 1);
});

test("W68-hardening：无运行成员但宿主仍有后续回合在跑/有待处理输入时不结算，后续 turn/end 到达才收口", async (t) => {
  const { host, runner } = setup(t);
  const node = makeNode({ id: "node-lead", teamRole: "lead", teamSize: 1 });
  const pending = runner.execute({ campaign: makeCampaign(), node });
  let settled = false;
  pending.then(() => { settled = true; });
  await until(() => host.calls.prompt.length === 1, "lead prompt");
  const session = host.sessions.get("s1");
  // 宿主已收到成员完成通知并起后续回合：turn/end(首轮) 到达的同时 running=true、pendingInput=1。
  session.running = true;
  session.pendingInput = 1;
  leadAssistant(host, "s1", { seq: 1, text: "首轮临时文本", input: 5, output: 2 });
  leadTurnEnd(host, "s1", 2, "completed");
  await wait(60);
  assert.equal(settled, false, "宿主仍有后续回合/待处理输入时 lead 不得提前结算");
  assert.equal(runner.teams.peek("s1").status, "open");

  // 宿主消费通知并跑完后续回合。
  session.pendingInput = 0;
  session.running = true;
  leadAssistant(host, "s1", { seq: 3, text: "FOLLOW_UP_FINAL: 收到成员完成通知后的最终答复", input: 6, output: 3 });
  leadTurnEnd(host, "s1", 4, "completed");
  session.running = false;
  const outcome = await pending;
  assert.equal(outcome.status, "completed");
  assert.match(outcome.text, /FOLLOW_UP_FINAL: 收到成员完成通知后的最终答复/);
  assert.equal(outcome.allText.includes("首轮临时文本"), false, "最终文本只取后续回合，不拼接首轮临时文本");
  assert.equal(outcome.team.usage.known, true);
  assert.deepEqual(outcome.usage.buckets, { uncachedInput: 11, cacheRead: 0, cacheWrite: 0, output: 5 });
  assert.deepEqual(outcome.usage.receipts.map((r) => r.receiptId), ["usage:s1:1", "usage:s1:3"]);
  assert.deepEqual(outcome.tokens, { input: 11, output: 5, cached: 0 });
});

test("W68-hardening：lead 跨过旧超时阈值仍 running 且不催办不回收；显式 abort 才取消", async (t) => {
  const { host, runner, installMember, emitUsage } = setup(t, { nodeTimeoutMs: 120 });
  installMember("member-a");
  const node = makeNode({ id: "node-lead", teamRole: "lead", teamSize: 2 });
  const controller = new AbortController();
  const pending = runner.execute({ campaign: makeCampaign({ policy: { timeoutMs: 120 } }), node, signal: controller.signal });
  await until(() => host.calls.prompt.length === 1, "lead prompt");
  assert.equal(memberStart(runner, "member-a").accepted, true);
  emitUsage("member-a", { seq: 1, input: 30, output: 6, cached: 1 });
  let settled = false;
  pending.then(() => { settled = true; });
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.equal(settled, false, "lead 跨过旧阈值仍不得 failed/blocked");
  assert.equal(host.calls.steer.length, 0, "lead 不吃叶节点催办");
  assert.equal(host.calls.cancel.length, 0);
  assert.deepEqual(host.calls.interrupt, [], "lead 不因闲时被回收成员");
  assert.equal(runner.teams.peek("s1").status, "open");
  controller.abort();
  const outcome = await pending;
  assert.equal(outcome.status, "cancelled");
  assert.equal(outcome.stopReason, "aborted");
  assert.equal(outcome.timedOut, false);
});

test("W68-hardening：lead 回合 error 结束立即失败并回收仍在运行的成员（不等后续回合），之后新成员不复活", async (t) => {
  const { host, runner, installMember } = setup(t);
  installMember("member-a");
  const node = makeNode({ id: "node-lead", teamRole: "lead", teamSize: 2 });
  const pending = runner.execute({ campaign: makeCampaign(), node });
  await until(() => host.calls.prompt.length === 1, "lead prompt");
  assert.equal(memberStart(runner, "member-a").accepted, true);
  host.sessions.get("s1").running = false;
  leadAssistant(host, "s1", { seq: 1, text: "lead 内部失败前" });
  leadTurnEnd(host, "s1", 2, "error");
  const outcome = await pending;
  assert.equal(outcome.status, "failed");
  assert.match(outcome.error, /lead model crashed|model call failed/);
  assert.equal(outcome.team.status, "closed");
  assert.equal(outcome.team.resultStatus, "failed");
  assert.equal(outcome.team.closeReason, "failed");
  assert.ok(outcome.team.recoveries.some((r) => r.subagentId === "member-a" && r.reason === "finalize:failed"));
  await until(() => host.calls.interrupt.includes("member-a"), "member-a reclaimed after lead turn error");
  const late = memberStart(runner, "member-late");
  assert.equal(late.accepted, false);
  assert.equal(late.violation.code, "lead_closed");
  assert.equal(runner.teams.peek("s1").status, "closed");
});

test("W68-hardening：宿主树存在未收到 start 事件的子会话 → member_event_missing 审计留痕并回收，不宣称受管", async (t) => {
  const { host, runner, installMember, emitUsage } = setup(t, {
    subagentsDescendants: [{ kind: "child", id: "ghost-child", parentId: "s1", depth: 1, activity: "running", hasChildren: false }],
  });
  installMember("member-a");
  installMember("ghost-child");
  const node = makeNode({ id: "node-lead", teamRole: "lead", teamSize: 2 });
  const pending = runner.execute({ campaign: makeCampaign(), node });
  await until(() => host.calls.prompt.length === 1, "lead prompt");
  assert.equal(memberStart(runner, "member-a").accepted, true);
  emitUsage("member-a", { seq: 1, input: 20, output: 4, cached: 1 });
  assert.equal(memberEnd(runner, "member-a").matched, true);
  host.settings.outputText = "DONE with tracked member-a";
  host.emitTurn("s1");
  const outcome = await pending;
  assert.equal(outcome.status, "completed", "治理违规不再改写 lead 交付状态");
  assert.equal(outcome.failureCode, undefined);
  assert.equal(outcome.team.status, "closed");
  assert.equal(outcome.team.resultStatus, "completed");
  assert.equal(outcome.team.closeReason, "completed");
  assert.deepEqual(outcome.teamViolationCodes, ["member_event_missing"]);
  const violation = outcome.team.violations.find((v) => v.code === "member_event_missing" && v.subagentId === "ghost-child");
  assert.ok(violation, "缺事件必须以 member_event_missing 违规显式留痕");
  assert.match(violation.message, /ghost-child/);
  assert.deepEqual(outcome.team.members.map((m) => m.subagentId), ["member-a"], "缺 start 事件的子会话不列为受管成员");
  assert.equal(runner.teams.isManagedSession("ghost-child"), false, "不得把缺事件子会话宣称为受管");
  assert.equal(outcome.team.rejected.some((r) => r.subagentId === "ghost-child"), false, "缺事件不进受管接纳/拒绝表");
  await until(() => host.calls.interrupt.includes("ghost-child"), "ghost child reclaimed");
  assert.deepEqual(outcome.memberTokens, { input: 20, output: 4, cached: 1 }, "缺失事件子会话的用量不计入受管合计");
});

test("常驻团队续单：宿主 listDescendants 仍列上轮已收成员，不因轮间清名册误报 member_event_missing", async (t) => {
  const children = [{ kind: "child", id: "old-a", parentId: "s1", depth: 1, activity: "inactive", hasChildren: false }];
  const { host, runner, installMember } = setup(t, { subagentsDescendants: children });
  installMember("old-a");
  installMember("new-a");
  runner.teams.registerLead({
    leadSessionId: "s1", campaignId: "team-persistent", nodeId: "team-persistent", unitId: "team-persistent", teamSize: 2, at: 100,
  });
  assert.equal(memberStart(runner, "old-a").accepted, true);
  assert.equal(memberEnd(runner, "old-a").matched, true);
  runner.teams.beginTeamAssignment("s1", { teamSize: 2 });
  assert.equal(memberStart(runner, "new-a").accepted, true);
  children.push({ kind: "child", id: "new-a", parentId: "s1", depth: 1, activity: "running", hasChildren: false });

  const reconciled = await runner.reconcileTeamRoster({ sessionId: "s1" });
  assert.equal(reconciled.checked, true);
  assert.deepEqual(reconciled.missing, [], "上轮已收成员留在宿主后代树里，但不应被当成本轮缺 start 的幽灵");
  assert.deepEqual(runner.teams.peek("s1").violations, []);
  assert.deepEqual(runner.teams.peek("s1").members.map((member) => member.subagentId), ["new-a"]);

  children.push({ kind: "child", id: "ghost-new", parentId: "s1", depth: 1, activity: "running", hasChildren: false });
  const ghost = await runner.reconcileTeamRoster({ sessionId: "s1" });
  assert.deepEqual(ghost.missing, ["ghost-new"], "真正未见过 start 的新增子会话仍必须显式违规");
  assert.deepEqual(runner.teams.peek("s1").violations.map((v) => [v.code, v.subagentId]), [
    ["member_event_missing", "ghost-new"],
  ]);
});

test("常驻团队跨热重载：派活前把 listDescendants 的旧孩子收为基线，新幽灵仍违规", async (t) => {
  const children = [
    { kind: "child", id: "old-before-reload-a", parentId: "s1", depth: 1, activity: "inactive", hasChildren: false },
    { kind: "child", id: "old-before-reload-b", parentId: "s1", depth: 1, activity: "inactive", hasChildren: false },
  ];
  const { host, runner, installMember } = setup(t, { subagentsDescendants: children });
  installMember("new-after-reload");
  runner.teams.registerLead({
    leadSessionId: "s1", campaignId: "team-persistent", nodeId: "team-persistent", unitId: "team-persistent", teamSize: 2, at: 100,
  });
  const seeded = await runner.seedTeamDescendants("s1");
  assert.deepEqual(seeded, { seeded: true, count: 2 });
  assert.equal(memberStart(runner, "new-after-reload").accepted, true);
  children.push({ kind: "child", id: "new-after-reload", parentId: "s1", depth: 1, activity: "running", hasChildren: false });

  const clean = await runner.reconcileTeamRoster({ sessionId: "s1" });
  assert.deepEqual(clean.missing, [], "重载前旧孩子已在派活前收为基线，不能误判为新一轮缺 start");
  assert.deepEqual(runner.teams.peek("s1").violations, []);
  children.push({ kind: "child", id: "ghost-after-baseline", parentId: "s1", depth: 1, activity: "running", hasChildren: false });
  const ghost = await runner.reconcileTeamRoster({ sessionId: "s1" });
  assert.deepEqual(ghost.missing, ["ghost-after-baseline"], "基线之后新出现且无 start 的孩子仍 fail-closed");
  assert.equal(runner.teams.peek("s1").violations.some((v) => v.code === "member_event_missing" && v.subagentId === "ghost-after-baseline"), true);
});

test("常驻团队跨热重载：基线内旧 child 的迟到 subagent/end 不误报，基线外无 start 的 end 仍违规", async (t) => {
  const children = [
    { kind: "child", id: "old-end-after-reload", parentId: "s1", depth: 1, activity: "inactive", hasChildren: false },
  ];
  const { runner } = setup(t, { subagentsDescendants: children });
  runner.teams.registerLead({
    leadSessionId: "s1", campaignId: "team-persistent", nodeId: "team-persistent", unitId: "team-persistent", teamSize: 1, at: 100,
  });
  assert.deepEqual(await runner.seedTeamDescendants("s1"), { seeded: true, count: 1 });
  const late = memberEnd(runner, "old-end-after-reload");
  assert.equal(late.managed, true);
  assert.equal(late.ignored, true);
  assert.equal(late.historical, true);
  assert.equal(late.matched, false);
  assert.deepEqual(runner.teams.peek("s1").violations, [], "重载前就存在、已在基线的 child 收尾只能忽略");

  const unknown = memberEnd(runner, "ghost-end-without-start");
  assert.equal(unknown.managed, true);
  assert.equal(unknown.violation?.code, "member_event_missing");
  assert.deepEqual(runner.teams.peek("s1").violations.map((v) => [v.code, v.subagentId]), [
    ["member_event_missing", "ghost-end-without-start"],
  ]);
});

test("W68-hardening：listDescendants 失败/非数组 → member_roster_unavailable 审计留痕，不改写 lead 交付状态", async (t) => {
  const { host, runner } = setup(t, { subagentsDescendants: [] });
  const subagents = host.services.get("subagents");
  subagents.listDescendants = async () => { throw new Error("roster backend down"); };
  const node = makeNode({ id: "node-lead", teamRole: "lead", teamSize: 1 });
  const pending = runner.execute({ campaign: makeCampaign(), node });
  await until(() => host.calls.prompt.length === 1, "lead prompt");
  host.emitTurn("s1");
  const outcome = await pending;
  assert.equal(outcome.status, "completed");
  assert.equal(outcome.failureCode, undefined);
  const violation = outcome.team.violations.find((v) => v.code === "member_roster_unavailable");
  assert.ok(violation);
  assert.match(violation.message, /roster backend down/);
  assert.equal(outcome.team.resultStatus, "completed");
  assert.equal(outcome.team.closeReason, "completed");

  // 非数组同样不可验证（fail-closed），且不影响无该 API 的旧宿主路径。
  const { host: host2, runner: runner2 } = setup(t, { subagentsDescendants: [] });
  host2.services.get("subagents").listDescendants = async () => ({ items: [] });
  const pending2 = runner2.execute({ campaign: makeCampaign(), node: makeNode({ id: "node-lead2", teamRole: "lead", teamSize: 1 }) });
  await until(() => host2.calls.prompt.length === 1, "lead2 prompt");
  host2.emitTurn("s1");
  const outcome2 = await pending2;
  assert.equal(outcome2.status, "completed");
  assert.equal(outcome2.failureCode, undefined);
  assert.ok(outcome2.team.violations.some((v) => v.code === "member_roster_unavailable"));
});

test("W68-hardening：subagent/end 无对应 start → member_event_missing 审计留痕；被拒成员 end 不重复记账", async (t) => {
  const { host, runner, installMember } = setup(t);
  installMember("child-end-only");
  const node = makeNode({ id: "node-lead", teamRole: "lead", teamSize: 1 });
  const pending = runner.execute({ campaign: makeCampaign(), node });
  await until(() => host.calls.prompt.length === 1, "lead prompt");
  const stray = memberEnd(runner, "child-end-only");
  assert.equal(stray.managed, true);
  assert.equal(stray.matched, false);
  assert.equal(stray.ignored, true);
  assert.equal(stray.violation.code, "member_event_missing");
  assert.equal(runner.teams.isManagedSession("child-end-only"), false, "无 start 不宣称受管");
  host.settings.outputText = "lead claims done";
  host.emitTurn("s1");
  const outcome = await pending;
  assert.equal(outcome.status, "completed");
  assert.equal(outcome.failureCode, undefined);
  assert.equal(outcome.team.resultStatus, "completed");
  assert.equal(outcome.team.closeReason, "completed");
  assert.deepEqual(outcome.team.violations.map((v) => [v.code, v.subagentId]), [["member_event_missing", "child-end-only"]]);
  assert.equal(outcome.team.members.length, 0);
});

test("W68-hardening：受管成员被禁 tool/call 只待配对；tool/result 确认执行 → member_forbidden_tool 只记审计，不自动回收、不改 lead 交付", async (t) => {
  const { host, runner, installMember, emitUsage } = setup(t);
  installMember("member-a");
  installMember("member-b");
  const node = makeNode({ id: "node-lead", teamRole: "lead", teamSize: 2 });
  const pending = runner.execute({ campaign: makeCampaign(), node });
  await until(() => host.calls.prompt.length === 1, "lead prompt");
  assert.equal(memberStart(runner, "member-a").accepted, true);
  assert.equal(memberStart(runner, "member-b").accepted, true);
  emitUsage("member-a", { seq: 1, input: 15, output: 3, cached: 0 });
  emitUsage("member-b", { seq: 1, input: 25, output: 5, cached: 1 });
  // 已裁剪工具名（SURFACE 全量 deny 中的治理工具）出现在 tool/call：只入 pending，不定罪/不回收。
  host.emit("member-a", { type: "tool/call", seq: 2, data: { name: "cluster_task", callId: "call-1" } });
  assert.equal(runner.pendingMemberToolCalls?.size, 1);
  await wait(15);
  assert.equal(host.calls.interrupt.includes("member-a"), false, "tool/call 本身不能提前 cancel 成员");
  // 同一 callId 重复事件幂等，不重复记账。
  host.emit("member-a", { type: "tool/call", seq: 3, data: { name: "cluster_task", callId: "call-1" } });
  // 真实 DSH 的 tool/result：isError:false 证明实际执行过 → 才记违规并回收。
  const executedResult = {
    type: "tool/result",
    data: {
      message: {
        role: "tool",
        toolCallId: "call-1",
        isError: false,
        content: [{ type: "text", text: "ok" }],
      },
    },
  };
  host.emit("member-a", { ...executedResult, seq: 4 });
  await wait(15);
  assert.equal(host.calls.interrupt.includes("member-a"), false, "违规只审计，不自动取消成员");
  // 同一 callId 重复 result 不再重复记账（pending 已消费）。
  host.emit("member-a", { ...executedResult, seq: 5 });
  // 非受管工具调用不构成违规。
  host.emit("member-b", { type: "tool/call", seq: 2, data: { name: "read", callId: "call-read" } });
  assert.equal(memberEnd(runner, "member-a").matched, true);
  assert.equal(memberEnd(runner, "member-b").matched, true);
  host.emitTurn("s1");
  const outcome = await pending;
  assert.equal(outcome.status, "completed");
  assert.equal(outcome.failureCode, undefined);
  const violations = outcome.team.violations.filter((v) => v.code === "member_forbidden_tool");
  assert.equal(violations.length, 1, "同一 callId 只记一次；read 非治理工具不记");
  assert.equal(violations[0].subagentId, "member-a");
  assert.equal(violations[0].tool, "cluster_task");
  assert.equal(violations[0].callId, "call-1");
  assert.deepEqual(outcome.team.violations.map((v) => v.code), ["member_forbidden_tool"]);
  assert.equal(outcome.team.status, "closed");
  assert.equal(outcome.team.resultStatus, "completed");
  assert.equal(outcome.team.closeReason, "completed");
  assert.deepEqual(outcome.memberTokens, { input: 40, output: 8, cached: 1 }, "违规成员的已产生 usage 仍如实计入");
});

// W68 真机回归：DSH runtime 的 subagent/start|end 只回调 info，且 info 只有
// {runId,provider,id,local}（没有 parentSessionId）。归属必须来自插件对真实 session/event
// （子会话 header.parentSession / 父会话 subagent/catalog）的观测缓存，而不是假事件字段。
const runtimeInfo = (id, extra = {}) => ({ runId: `run-${id}`, provider: "agent-cluster", id, local: true, ...extra });

test("W68 runtime-shaped：无 parentSessionId，经子会话 header 映射归属；两成员 usage 汇总进 team 视图", async (t) => {
  const { host, runner, installMember, emitUsage } = setup(t);
  const recA = installMember("member-a");
  const recB = installMember("member-b");
  const node = makeNode({ id: "node-lead", teamRole: "lead", teamSize: 2 });
  const pending = runner.execute({ campaign: makeCampaign(), node });
  await until(() => host.calls.prompt.length === 1, "lead prompt");
  // runtime materialize：子会话 descriptor 先于 subagent/start 发出，session.header 带直接父。
  host.emitSession({ id: "member-a", header: { parentSession: "s1", delegationDepth: 1 } }, {
    type: "subagent/descriptor", seq: 1, data: { version: 1, mode: "one-shot" },
  });
  host.emitSession({ id: "member-b", header: { parentSession: "s1", delegationDepth: 1 } }, {
    type: "subagent/descriptor", seq: 1, data: { version: 1, mode: "one-shot" },
  });
  const a = runner.handleHostSubagentEvent(runtimeInfo("member-a"), "start");
  assert.deepEqual([a.managed, a.accepted, a.cancel, a.surface.ok], [true, true, false, true]);
  assert.equal(recA.restrictCalls.length, 1, "start 返回前已同步白名单 restrict");
  assert.deepEqual(recA.restrictCalls[0], { allow: WORKER_ALLOW });
  const b = runner.handleHostSubagentEvent(runtimeInfo("member-b"), "start");
  assert.deepEqual([b.managed, b.accepted, b.cancel, b.surface.ok], [true, true, false, true]);
  assert.equal(recB.restrictCalls.length, 1);
  // 父会话 catalog 在 start 之后到达，作为补充映射来源，不破坏已接纳成员。
  host.emitSession({ id: "s1", header: {} }, {
    type: "subagent/catalog", seq: 2, data: { version: 0, childId: "member-a", mode: "one-shot", label: "member-a" },
  });
  emitUsage("member-a", { seq: 1, input: 100, output: 20, cached: 3, provider: "pa", model: "ma" });
  emitUsage("member-b", { seq: 1, input: 50, output: 10, cached: 1, provider: "pb", model: "mb" });
  const endA = runner.handleHostSubagentEvent(runtimeInfo("member-a", { stopReason: "completed" }), "end");
  assert.deepEqual(endA, { managed: true, matched: true, subagentId: "member-a", activity: "inactive" });
  const endB = runner.handleHostSubagentEvent(runtimeInfo("member-b", { stopReason: "completed" }), "end");
  assert.deepEqual(endB, { managed: true, matched: true, subagentId: "member-b", activity: "inactive" });
  host.emitTurn("s1");
  const outcome = await pending;
  assert.equal(outcome.status, "completed");
  assert.equal(outcome.team.status, "closed");
  assert.equal(outcome.team.resultStatus, "completed");
  assert.deepEqual(outcome.team.violations, []);
  assert.deepEqual(outcome.team.members.map((m) => [m.subagentId, m.activity]), [
    ["member-a", "inactive"], ["member-b", "inactive"],
  ]);
  assert.deepEqual(outcome.team.memberTokens, { input: 150, output: 30, cached: 4 });
  assert.deepEqual(outcome.team.leadTokens, { input: 11, output: 7, cached: 2 });
  assert.deepEqual(outcome.team.tokens, { input: 161, output: 37, cached: 6 });
  assert.deepEqual(outcome.memberTokens, outcome.team.memberTokens);
  assert.equal(outcome.team.usage.known, true);
  assert.deepEqual(outcome.team.usage.legs.members.buckets, { uncachedInput: 150, cacheRead: 4, cacheWrite: 0, output: 30 });
  assert.equal(outcome.team.usage.legs.members.receiptCount, 2);
  assert.deepEqual(outcome.team.usage.receipts.map((r) => r.receiptId).sort(), [
    "usage:member-a:1", "usage:member-b:1", "usage:s1:1",
  ]);
  assert.equal(JSON.stringify(outcome).includes("member-a:private-output"), false);
});

test("W68 runtime-shaped 晚到 catalog：start 先到暂存，父会话 catalog 到达后同步补接纳/restrict，end 正常归属", async (t) => {
  const { host, runner, installMember } = setup(t);
  const rec = installMember("member-late");
  const node = makeNode({ id: "node-lead", teamRole: "lead", teamSize: 1 });
  const pending = runner.execute({ campaign: makeCampaign(), node });
  await until(() => host.calls.prompt.length === 1, "lead prompt");
  const first = runner.handleHostSubagentEvent(runtimeInfo("member-late"), "start");
  assert.deepEqual(first, { managed: false, pending: true }, "无映射且无回调 parent 时不猜测归属");
  assert.equal(rec.restrictCalls.length, 0);
  assert.equal(runner.pendingTeamStarts.has("member-late"), true);
  // runtime 的父会话 catalog 在 subagent/start emit 之后落盘。
  host.emitSession({ id: "s1", header: {} }, {
    type: "subagent/catalog", seq: 1, data: { version: 0, childId: "member-late", mode: "one-shot", label: "late" },
  });
  assert.equal(runner.pendingTeamStarts.has("member-late"), false, "映射到达后重放并清空暂存");
  assert.equal(rec.restrictCalls.length, 1, "重放必须补做同步 restrict");
  assert.deepEqual(rec.restrictCalls[0], { allow: WORKER_ALLOW });
  const team = runner.teams.peek("s1");
  assert.equal(team.members.length, 1);
  assert.equal(team.members[0].subagentId, "member-late");
  assert.equal(team.members[0].surface.ok, true);
  assert.equal(runner.teams.isManagedSession("member-late"), true);
  const ended = runner.handleHostSubagentEvent(runtimeInfo("member-late", { stopReason: "completed" }), "end");
  assert.deepEqual(ended, { managed: true, matched: true, subagentId: "member-late", activity: "inactive" });
  host.emitTurn("s1");
  const outcome = await pending;
  assert.equal(outcome.status, "completed");
  assert.deepEqual(outcome.team.violations, []);
  assert.equal(outcome.team.members[0].activity, "inactive");
});

test("W68 双订阅去重：ctx/root 同收同一 session/event 只处理一次，legacy usage 不双计", async (t) => {
  const { host, runner, installMember, emitUsage } = setup(t, { rootDistinct: true });
  installMember("member-a");
  const node = makeNode({ id: "node-lead", teamRole: "lead", teamSize: 1 });
  const pending = runner.execute({ campaign: makeCampaign(), node });
  await until(() => host.calls.prompt.length === 1, "lead prompt");
  host.emitSession({ id: "member-a", header: { parentSession: "s1", delegationDepth: 1 } }, {
    type: "subagent/descriptor", seq: 1, data: { version: 1, mode: "one-shot" },
  });
  const started = runner.handleHostSubagentEvent(runtimeInfo("member-a"), "start");
  assert.deepEqual([started.managed, started.accepted, started.surface.ok], [true, true, true]);
  emitUsage("member-a", { seq: 1, input: 100, output: 20, cached: 3 });
  assert.equal(runner.handleHostSubagentEvent(runtimeInfo("member-a", { stopReason: "completed" }), "end").matched, true);
  host.emitTurn("s1");
  const outcome = await pending;
  // 唯一事件：子 descriptor 1 + 成员 assistant 1 + lead assistant 1 + lead turn/end 1。
  // 未去重时每个事件会被 ctx/root 两个监听各计一次（8）。
  assert.equal(runner.stats.events, 4);
  assert.equal(runner.stats.threw, 0);
  assert.deepEqual(outcome.leadTokens, { input: 11, output: 7, cached: 2 });
  assert.deepEqual(outcome.memberTokens, { input: 100, output: 20, cached: 3 });
  assert.deepEqual(outcome.tokens, { input: 111, output: 27, cached: 5 });
  assert.deepEqual(outcome.team.usage.buckets, { uncachedInput: 111, cacheRead: 5, cacheWrite: 0, output: 27 });
  assert.equal(outcome.team.usage.receiptCount, 2);
  assert.equal(outcome.team.usage.known, true);
});

test("W68 runtime-shaped Cordis thenable restrict：真实成员裁剪回读通过，团队不因误判 Promise 失败", async (t) => {
  const { host, runner, installMember, emitUsage } = setup(t);
  const rec = installMember("member-cordis", "cordis");
  const node = makeNode({ id: "node-lead", teamRole: "lead", teamSize: 1 });
  const pending = runner.execute({ campaign: makeCampaign(), node });
  await until(() => host.calls.prompt.length === 1, "lead prompt");
  host.emitSession({ id: "member-cordis", header: { parentSession: "s1", delegationDepth: 1 } }, {
    type: "subagent/descriptor", seq: 1, data: { version: 1, mode: "one-shot" },
  });
  const started = runner.handleHostSubagentEvent(runtimeInfo("member-cordis"), "start");
  assert.deepEqual([started.managed, started.accepted, started.cancel, started.surface.ok], [true, true, false, true]);
  assert.deepEqual(rec.restrictCalls, [{ allow: WORKER_ALLOW }]);
  const team = runner.teams.peek("s1");
  assert.equal(team.members[0].surface.ok, true);
  for (const name of WORKER_HIDE_PROBES) assert.ok(team.members[0].surface.verifiedAbsent.includes(name), `${name} should be absent`);
  assert.deepEqual(team.violations, []);
  emitUsage("member-cordis", { seq: 1, input: 40, output: 8, cached: 1 });
  assert.equal(runner.handleHostSubagentEvent(runtimeInfo("member-cordis", { stopReason: "completed" }), "end").matched, true);
  host.emitTurn("s1");
  const outcome = await pending;
  assert.equal(outcome.status, "completed");
  assert.equal(outcome.team.resultStatus, "completed");
  assert.deepEqual(outcome.team.violations, []);
  assert.deepEqual(outcome.memberTokens, { input: 40, output: 8, cached: 1 });
  assert.equal(outcome.team.usage.known, true);
  assert.equal(outcome.team.usage.receiptCount, 2);
});
