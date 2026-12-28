// W68 第二轮红队后端回归（按 Spec 0046 更新口径）：治理工具裁剪、lead 禁 subagent、
// 异常路径团队收口；团队违规仅审计（不改写原异常、不伪造 team_governance_failed/noAutoRetry），
// 团队 token 与违规证据随收口摘要保留并随 node.failed 落账。
import test from "node:test";
import assert from "node:assert/strict";
import { createHost, makeCampaign, makeNode, until } from "./helpers/host.mjs";
import { NodeRunner } from "../lib/runner.js";
import { buildPlan } from "../lib/planner.js";
import { profileModel } from "../lib/catalog.js";
import { campaignSummary } from "../lib/ledger.js";
import { baseRequest, makeEngine, makeRunner, withTempDir } from "./fake-runner.mjs";

function model(provider, id, tier) {
  return profileModel({
    provider, model: id, name: id,
    info: { context: { contextWindow: 256000 }, inputModalities: ["text"] },
    override: { tier, costTier: 4 - tier, latencyTier: tier },
  });
}
const CATALOG = [
  model("moonshot", "kimi-k3", 3),
  model("deepseek-official", "deepseek-v4.1-flash", 2),
  model("minimax", "minimax-m4", 2),
];
const BIG_CAPACITY = { execute: 4, integrate: 4, verify: 4, tool: 4 };

function planRequest(over = {}) {
  return {
    objective: "整理两份审计结论并给出统一建议",
    workspace: { path: "/tmp/agent-cluster-redteam2-ws", title: "rt2", sessionId: "sess-root" },
    owner: { sessionId: "sess-root", name: "lead" },
    singleInterface: { sessionId: "sess-root" },
    stage: "S1",
    taskSpec: { uncertainty: "low", coupling: "independent", writeMode: "readOnly", risk: "r1", oracle: "machine", duration: "oneShot", shape: "homogeneous" },
    capacity: BIG_CAPACITY,
    ...over,
  };
}

test("W68 P1-3 回归 planner：受管 lead 强制 session——policy/plan/nodeMode=subagent 或单元 nodeMode 非 session 一律 plan_invalid；普通节点 subagent 不误伤", () => {
  const leadUnits = [{ title: "受管团队", prompt: "整合成员结论", role: "lead", teamSize: 1 }, { title: "普通节点", prompt: "读 b" }];
  const cases = [
    { policy: { nodeMode: "subagent", maxParallel: 2 }, plan: { units: leadUnits, verify: false } },
    { plan: { units: leadUnits, verify: false, nodeMode: "subagent" } },
    { nodeMode: "subagent", plan: { units: leadUnits, verify: false } },
    { plan: { units: [{ title: "受管团队", prompt: "整合", role: "lead", teamSize: 1, nodeMode: "subagent" }, { title: "普通节点", prompt: "读 b" }], verify: false } },
    { plan: { units: [{ title: "受管团队", prompt: "整合", role: "lead", teamSize: 1, nodeMode: "auto" }, { title: "普通节点", prompt: "读 b" }], verify: false } },
  ];
  for (const [i, over] of cases.entries()) {
    const built = buildPlan(planRequest(over), over.plan.units, CATALOG);
    assert.equal(built.ok, false, `案例 ${i} 应拒绝 lead+subagent`);
    assert.ok(built.errors.some((e) => /受管 lead 不支持 subagent 执行体/.test(e) && /独立会话/.test(e)), `案例 ${i} 错误应明确：${built.errors.join(" | ")}`);
  }
  // lead+teamSize=1 且 policy.nodeMode=session 正常通过。
  const okLead = buildPlan(planRequest({ policy: { nodeMode: "session", maxParallel: 2 }, plan: { units: leadUnits, verify: false } }), leadUnits, CATALOG);
  assert.equal(okLead.ok, true, okLead.errors?.join(" | "));
  // 普通节点 nodeMode=subagent 仍受支持，不因 lead 门误伤。
  const plain = [{ title: "普通一", prompt: "读 a" }, { title: "普通二", prompt: "读 b" }];
  const okPlain = buildPlan(planRequest({ policy: { nodeMode: "subagent", maxParallel: 2 }, plan: { units: plain, verify: false } }), plain, CATALOG);
  assert.equal(okPlain.ok, true, okPlain.errors?.join(" | "));
  assert.ok(okPlain.campaign.nodes.filter((n) => n.kind === "unit").every((n) => n.sessionMode === "subagent" && !n.teamRole));
});

/** 与 tests/team-runner.test.js 同款的假宿主（session lead 团队路径）。 */
function makeRealRunnerHost(options = {}) {
  const host = createHost({ subagents: true, holdTurn: true, ...options });
  host.services.delete("sandbox");
  const controller = host.services.get("sessionController");
  const presets = host.services.get("permissionPresets");
  delete presets.setPreset;
  presets.set = async (session, preset) => {
    host.calls.set.push({ session, preset });
    if (!session || typeof session !== "object") throw new Error("permissionPresets.set 需要 session 对象");
    session.preset = preset;
    return { accepted: true };
  };
  presets.current = async (session) => host.calls.current.push(session) && (session?.preset ?? null);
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

function setupTeam(t, { nodeTimeoutMs = 60_000 } = {}) {
  const host = makeRealRunnerHost();
  host.settings.parentAgent = { id: "s1" };
  const agents = host.services.get("agents");
  const originalGet = agents.get.bind(agents);
  const live = new Map();
  const leadAgent = { ...originalGet("s1"), id: "s1", sessionId: "s1" };
  live.set("s1", leadAgent);
  agents.get = (id) => live.get(id) || (id === "s1" ? leadAgent : originalGet(id));
  const runner = new NodeRunner(host.ctx, { config: { nodeTimeoutMs } });
  runner.start();
  t.after(async () => { await runner.dispose(); });
  function installMember(id) {
    const rec = { allowed: new Set(), own: new Map(), guards: [], promptContexts: new Map() };
    const tools = {
      restrict(filter) {
        if (filter?.allow) for (const name of filter.allow) rec.allowed.add(name);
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
        return () => {};
      },
      get(name) {
        if (rec.own.has(name)) return rec.own.get(name);
        return rec.allowed.has(name) ? { name } : undefined;
      },
    };
    const systemPrompt = {
      getContextOrder: () => 120,
      context(spec) {
        if (rec.promptContexts.has(spec.name)) throw new Error(`duplicate prompt context ${spec.name}`);
        rec.promptContexts.set(spec.name, spec);
        return () => { if (rec.promptContexts.get(spec.name) === spec) rec.promptContexts.delete(spec.name); };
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
    return rec;
  }
  function emitUsage(sessionId, { seq = 1, input = 100, output = 20, cached = 3 } = {}) {
    host.emit(sessionId, {
      type: "assistant/message", seq,
      data: { message: { content: [{ type: "text", text: `${sessionId}:private` }], source: { kind: "model", provider: "p", model: "m" } }, usage: { inputTokens: input, outputTokens: output, cached_tokens: cached } },
    });
  }
  return { host, runner, installMember, emitUsage };
}
const memberStart = (runner, id, parent = "s1") => runner.handleHostSubagentEvent({ id, parentSessionId: parent, provider: "agent-cluster" }, "start", null);

test("W68 P1-3 回归 runner：受管 lead 被分到 subagent 路径时 fail-closed（不启动激活/不发 prompt）；runAttempt 直接调用也拒绝", async (t) => {
  const { host, runner, installMember } = setupTeam(t);
  installMember("member-a");
  const node = makeNode({ id: "node-lead", teamRole: "lead", teamSize: 1 });
  const outcome = await runner.execute({ campaign: makeCampaign({ policy: { nodeMode: "subagent", maxParallel: 2 } }), node });
  assert.equal(outcome.status, "failed");
  assert.equal(outcome.failureCode || outcome.code, "lead_requires_session");
  assert.match(String(outcome.error || ""), /受管 lead 不支持 subagent/);
  assert.equal(host.calls.activate.length, 0, "不得启动子代理激活");
  assert.equal(host.calls.prompt.length, 0, "不得进入 prompt");
  assert.equal(host.calls.create.length, 0, "不得为 lead 子代理路径创建/复用执行会话");
  // 直接调用 runAttempt（绕过 executeUnlocked）同样抛错，不落入 subagent 分支。
  const fakeAttempt = { controller: new AbortController(), node, attempts: 1 };
  await assert.rejects(
    () => runner.runAttempt(fakeAttempt, { campaign: makeCampaign({ policy: { nodeMode: "subagent" } }), node, prompt: "x", gate: {} }),
    (error) => error?.code === "lead_requires_session" && /受管 lead 不支持 subagent/.test(String(error.message)),
  );
  assert.equal(host.calls.activate.length, 0);
  assert.equal(host.calls.prompt.length, 0);
});

test("W68 P1-4 回归：治理违规后 prompt 抛异常仍 finalize 团队（不丢违规/usage），异常保留原信息、违规仅审计；不配置重试时 lead failed 一次归账不进修复轮", async (t) => {
  const { host, runner, installMember, emitUsage } = setupTeam(t);
  installMember("member-a");
  installMember("member-over");
  let overResult = null;
  host.settings.holdTurn = false; // 让宿主在 prompt 内同步发 turn 事件；outputText 抛错模拟“违规后宿主异常”。
  // 在宿主发送 prompt 后的同步 turn 事件里制造违规，再让宿主异常上抛（模拟违规后 runAttempt 抛错）。
  host.settings.outputText = () => {
    host.emit("s1", {
      type: "assistant/message", seq: 1,
      data: { message: { content: [{ type: "text", text: "lead-partial" }], source: { kind: "model", provider: "p", model: "m" } }, usage: { inputTokens: 11, outputTokens: 7, cached_tokens: 2 } },
    });
    assert.equal(memberStart(runner, "member-a").accepted, true);
    emitUsage("member-a", { input: 100, output: 20, cached: 3 });
    overResult = memberStart(runner, "member-over");
    throw new Error("host crashed after governance violation");
  };
  const node = makeNode({ id: "node-lead", teamRole: "lead", teamSize: 1 });
  let captured = null;
  await assert.rejects(
    () => runner.execute({ campaign: makeCampaign(), node }),
    (error) => { captured = error; return true; },
  );
  assert.ok(captured, "异常应保留并从 runner.execute 抛出");
  assert.deepEqual([overResult?.managed, overResult?.accepted, overResult?.violation?.code], [true, false, "team_size_exceeded"]);
  assert.match(String(captured.message || ""), /host crashed after governance violation/, "原始异常信息不得丢失");
  assert.equal(captured.failureCode, undefined, "违规不再改写原异常为 team_governance_failed");
  assert.equal(captured.noAutoRetry, undefined);
  assert.ok(captured.team, "异常对象必须带已收口 team 摘要");
  assert.equal(captured.team.status, "closed");
  assert.equal(captured.team.closeReason, "error", "保留首次关闭原因 error");
  assert.equal(captured.team.resultStatus, "failed");
  assert.equal(captured.teamViolationCodes, undefined, "异常对象不再挂治理失败码");
  assert.deepEqual(captured.team.violations.map((v) => [v.code, v.subagentId]), [["team_size_exceeded", "member-over"]]);
  assert.deepEqual(captured.tokens, { input: 111, output: 27, cached: 5 }, "lead + 已接纳成员 usage 均保留、被拒 child 不计");
  assert.equal(runner.teams.isManagedSession("member-over"), false);

  // 交给真实 engine：runner 抛出同一异常对象（带团队收口）→ 走普通失败分支；显式 retryLimit=0
  // 以单次尝试核对账本不重复入账，且不把治理违规伪造成 team_governance_failed/noAutoRetry。
  const { dir, cleanup } = withTempDir("agent-cluster-redteam2-p14-");
  let calls = 0;
  const throwingRunner = { execute: async () => { calls += 1; throw captured; } };
  const { engine } = makeEngine(dir, throwingRunner);
  try {
    await engine.init();
    const unitsPlan = [{ title: "受管团队", prompt: "整合成员结论", role: "lead", teamSize: 1 }, { title: "普通节点", prompt: "读 b" }];
    const started = await engine.startCampaign(baseRequest({
      capacity: BIG_CAPACITY,
      policy: { nodeMode: "session", maxParallel: 2, retryLimit: 0 },
      verify: true,
      maxFixRounds: 2,
      plan: { units: unitsPlan, verify: true, verifyPrompt: "验收两份结论", maxFixRounds: 2 },
    }));
    assert.equal(started.ok, true, started.error || JSON.stringify(started.errors));
    const id = started.campaign.id;
    await until(() => engine.get(id)?.status === "blocked", "campaign blocked");
    const final = engine.get(id);
    assert.equal(final.status, "blocked");
    assert.equal(final.blocked.code, "node_failed");
    const leadNode = final.nodes.find((n) => n.id === "node-lead" || n.kind === "unit" && n.teamRole === "lead");
    assert.ok(leadNode, "lead 节点存在");
    assert.equal(leadNode.status, "failed");
    assert.equal(leadNode.failureCode, null);
    assert.notEqual(leadNode.failureCode, "team_governance_failed");
    assert.equal(leadNode.attempts, 1);
    assert.equal(calls, 1, "runner 只被调用一次");
    assert.equal(final.units.find((u) => u.role === "lead").status, "failed");
    assert.deepEqual(final.fixRounds, [], "非验收质量失败不触发/不消耗修复轮");
    assert.equal(final.currentFixRound, 0);
    assert.equal(final.maxFixRounds, 2);
    const ledger = engine.ledger(id);
    assert.equal(ledger.filter((e) => e.kind === "fix.round.opened").length, 0);
    const failed = ledger.find((e) => e.kind === "node.failed");
    assert.ok(failed);
    assert.equal(failed.payload.failureCode, undefined);
    assert.equal(failed.payload.noAutoRetry, undefined);
    assert.equal(failed.payload.retryable, undefined);
    assert.deepEqual(
      failed.payload.team?.violations?.map((v) => v.code),
      ["team_size_exceeded"],
      "治理违规作为团队审计证据随 node.failed 落账",
    );
    assert.equal(ledger.filter((e) => e.kind === "node.completed").length, 0, "lead failed 不得伪造 node.completed");
    assert.equal(ledger.filter((e) => e.kind === "verification.applied").length, 0, "从未进入验收，不得有 verification.applied");
    // tokens：lead 11/7，成员 100/20，合计 input111/output27，只记一次（cached 仅保留在原始 outcome/team 摘要，不重复入 node/campaign 账）。
    assert.deepEqual({ input: leadNode.tokens?.input, output: leadNode.tokens?.output }, { input: 111, output: 27 });
    const summaryTokens = campaignSummary(final).tokens || {};
    assert.deepEqual({ input: summaryTokens.input, output: summaryTokens.output }, { input: 111, output: 27 });
    assert.equal(summaryTokens.input, 111, "campaignSummary tokens.input 含成员 tokens 且仅一次");
    assert.equal(summaryTokens.output, 27);
    const usageEntries = final.usage?.entries || [];
    const leadUsage = usageEntries.filter((e) => e.nodeId === leadNode.id);
    assert.equal(leadUsage.reduce((sum, e) => sum + (e.input || 0), 0), 111, "usage 账本只入账一次（无重复累计）");
    assert.ok(engine.verifyLedger().ok, "hash 链保持连续");
  } finally {
    cleanup();
  }
});
