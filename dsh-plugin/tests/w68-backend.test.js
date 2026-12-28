// W68 受管 lead 团队后端接线：planner 校验/容量门/提示词、engine 团队用量与投影、
// 治理违规不可自动重试、受管成员不落入非受管影子、工具 schema、投影截断/旧快照兼容。
import assert from "node:assert/strict";
import test from "node:test";
import { makeEngine, withTempDir, baseRequest, makeRunner, settle, waitFor, MODEL_CATALOG } from "./fake-runner.mjs";
import { profileModel } from "../lib/catalog.js";
import { buildPlan, nodePrompt } from "../lib/planner.js";
import { campaignSummary, projectTeam } from "../lib/ledger.js";
import { teamView } from "../web/panel-model.js";

function model(provider, id, tier) {
  return profileModel({
    provider,
    model: id,
    name: id,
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
    workspace: { path: "/tmp/agent-cluster-w68-ws", title: "w68", sessionId: "sess-root" },
    owner: { sessionId: "sess-root", name: "lead" },
    singleInterface: { sessionId: "sess-root" },
    stage: "S1",
    taskSpec: { uncertainty: "low", coupling: "independent", writeMode: "readOnly", risk: "r1", oracle: "machine", duration: "oneShot", shape: "homogeneous" },
    capacity: BIG_CAPACITY,
    policy: { nodeMode: "subagent", maxParallel: 2 },
    ...over,
  };
}

const LEAD_UNITS = [
  { title: "受管团队结论一", prompt: "读 a.md 并整合成员结论", role: "lead", teamSize: 2 },
  { title: "结论二", prompt: "读 b.md 给结论" },
];

test("W68 planner：role=lead+teamSize 合法、容量权重 1+teamSize、节点/单元投影与 lead 提示词", () => {
  const req = planRequest({ policy: { nodeMode: "session", maxParallel: 2 }, plan: { units: LEAD_UNITS, verify: false } });
  const built = buildPlan(req, LEAD_UNITS, CATALOG);
  assert.equal(built.ok, true, JSON.stringify(built.errors));
  assert.equal(built.campaign.verification.mode, "lead-self");
  assert.equal(built.campaign.maxFixRounds, 0, "未要求 verify 的计划默认不自动修复");
  const u1 = built.campaign.nodes.find((n) => n.id === "u1");
  const u2 = built.campaign.nodes.find((n) => n.id === "u2");
  assert.equal(u1.teamRole, "lead");
  assert.equal(u1.teamSize, 2);
  assert.equal(u2.teamRole, null);
  assert.equal(u2.teamSize, null);
  const cu1 = built.campaign.units.find((u) => u.id === "u1");
  const cu2 = built.campaign.units.find((u) => u.id === "u2");
  assert.equal(cu1.role, "lead");
  assert.equal(cu1.teamSize, 2);
  assert.equal(cu2.role, null);
  assert.equal(cu2.teamSize, null);
  assert.equal(built.campaign.units.length, 2, "成员不计入真实分母");
  assert.equal(built.campaign.taskSpec.units, 2);
  const leadPrompt = nodePrompt({ campaign: built.campaign, node: u1, deps: [] });
  assert.match(leadPrompt, /受管 lead/);
  assert.match(leadPrompt, /最多直接委派 2 名一阶成员/);
  assert.match(leadPrompt, /成员不能再派/);
  assert.match(leadPrompt, /尽量一次并行派完/);
  const leafPrompt = nodePrompt({ campaign: built.campaign, node: u2, deps: [] });
  assert.doesNotMatch(leafPrompt, /受管 lead/);
  assert.doesNotMatch(leafPrompt, /最多直接委派/);
});

test("W68 planner：role/teamSize 非法与容量不足 fail-closed；非 lead 单元不设 teamSize", () => {
  const bad = [
    [{ title: "A", prompt: "a", role: "lead" }, /必须显式给整数 teamSize/],
    [{ title: "A", prompt: "a", role: "lead", teamSize: 0 }, /teamSize/],
    [{ title: "A", prompt: "a", role: "lead", teamSize: 9 }, /teamSize/],
    [{ title: "A", prompt: "a", role: "lead", teamSize: 1.5 }, /teamSize/],
    [{ title: "A", prompt: "a", role: "lead", teamSize: "2" }, /teamSize/],
    [{ title: "A", prompt: "a", role: "manager", teamSize: 2 }, /role 只允许字符串 "lead"/],
    [{ title: "A", prompt: "a", role: null, teamSize: 2 }, /role 只允许字符串 "lead"/],
    [{ title: "A", prompt: "a", teamSize: 2 }, /普通叶子单元不能带 teamSize/],
    [{ title: "A", prompt: "a", role: "lead", teamSize: 2 }, /受管 lead 容量不足/, { execute: 4, integrate: 2, verify: 2, tool: 4 }],
  ];
  for (const [unit, pattern, capacity] of bad) {
    const units = [unit, { title: "B", prompt: "b" }];
    const built = buildPlan(planRequest({ policy: { nodeMode: "session", maxParallel: 2 }, capacity: capacity || BIG_CAPACITY, plan: { units, verify: false } }), units, CATALOG);
    assert.equal(built.ok, false, `应拒绝：${JSON.stringify(unit)} capacity=${JSON.stringify(capacity || BIG_CAPACITY)}`);
    assert.ok(built.errors.some((e) => pattern.test(e)), `错误应匹配 ${pattern}：${built.errors.join(" | ")}`);
  }
  const capErr = buildPlan(planRequest({ policy: { nodeMode: "session", maxParallel: 2 }, capacity: { execute: 4, integrate: 2, verify: 2, tool: 4 }, plan: { units: LEAD_UNITS, verify: false } }), LEAD_UNITS, CATALOG);
  assert.ok(capErr.errors.some((e) => /effectiveK=2/.test(e) && /1\+teamSize=3/.test(e)));
  // teamSize=1 只需 2 槽位，默认 effectiveK=2 可过
  const one = [{ title: "A", prompt: "a", role: "lead", teamSize: 1 }, { title: "B", prompt: "b" }];
  const okOne = buildPlan(planRequest({ policy: { nodeMode: "session", maxParallel: 2 }, capacity: { execute: 4, integrate: 2, verify: 2, tool: 4 }, plan: { units: one, verify: false } }), one, CATALOG);
  assert.equal(okOne.ok, true, JSON.stringify(okOne.errors));
  assert.equal(okOne.campaign.nodes.find((n) => n.id === "u1").teamSize, 1);
  // 普通叶子照旧，低容量不因团队门误伤
  const plain = [{ title: "A", prompt: "a" }, { title: "B", prompt: "b" }];
  const okPlain = buildPlan(planRequest({ capacity: { execute: 4, integrate: 2, verify: 2, tool: 4 }, plan: { units: plain, verify: false } }), plain, CATALOG);
  assert.equal(okPlain.ok, true, JSON.stringify(okPlain.errors));
});

test("W68 engine：受管 lead 团队 e2e——成员用量只计一次、node.team/campaignSummary.teams 投影、分母不变", async () => {
  const { dir, cleanup } = withTempDir("agent-cluster-w68-team-");
  const rawTeam = {
    id: "team-u1",
    campaignId: "placeholder",
    nodeId: "u1",
    unitId: "u1",
    leadSessionId: "sess-u1-lead",
    teamSize: 2,
    status: "completed",
    closeReason: "completed",
    members: [
      { subagentId: "member-1", label: "成员一", order: 1, activity: "completed", governance: "managed", tokens: { input: 4, output: 2 }, actualModel: { provider: "moonshot", model: "kimi-k3" } },
      { subagentId: "member-2", label: "成员二", order: 2, activity: "completed", governance: "managed", tokens: { input: 0, output: 1 } },
    ],
    rejected: [{ subagentId: "member-3", code: "team_size_exceeded", reason: "超过 teamSize=2 上限，拒绝派生", at: "2026-12-18T00:00:00.000Z" }],
    violations: [],
    tokens: { input: 14, output: 8 },
    leadTokens: { input: 10, output: 5 },
    memberTokens: { input: 4, output: 3 },
  };
  const runner = makeRunner({
    uniqueSessions: true,
    teamOutcome: ({ campaign, node, outcome }) => {
      if (node.id !== "u1" || outcome.status !== "completed") return {};
      return {
        team: { ...rawTeam, campaignId: campaign.id, leadSessionId: outcome.sessionId },
        tokens: { ...rawTeam.tokens },
        leadTokens: { ...rawTeam.leadTokens },
        memberTokens: { ...rawTeam.memberTokens },
      };
    },
  });
  const { engine } = makeEngine(dir, runner);
  try {
    await engine.init();
    const base = baseRequest();
    const started = await engine.startCampaign({
      ...base,
      capacity: BIG_CAPACITY,
      plan: { ...base.plan, units: LEAD_UNITS, verify: true },
    });
    assert.equal(started.ok, true, JSON.stringify(started.errors));
    const final = await settle(engine, started.campaign.id);
    assert.equal(final.status, "completed", final.blockedReason || "");
    assert.equal(final.verification.mode, "independent");
    assert.equal(final.maxFixRounds, 1);
    assert.equal(final.fixRounds.length, 0);
    assert.ok(final.nodes.some((n) => n.kind === "verify" && n.status === "completed"), "独立验收节点完成");
    assert.deepEqual(final.units.map((u) => u.status), ["accepted", "accepted"], "独立验收通过后的单元 accepted");
    assert.equal(final.units.length, 2, "团队成员不进入真实分母");
    assert.equal(final.taskSpec.units, 2);
    assert.equal(final.taskSpec.independentUnits, 2, "两单元并行层宽仍为 2；成员不进入分母");
    const u1 = final.nodes.find((n) => n.id === "u1");
    const u2 = final.nodes.find((n) => n.id === "u2");
    assert.equal(u1.status, "completed");
    assert.equal(u1.teamRole, "lead");
    assert.equal(u1.teamSize, 2);
    assert.equal(u2.teamRole, null);
    assert.equal(u2.team, undefined);
    assert.equal(u1.team.id, "team-u1");
    assert.equal(u1.team.members.length, 2);
    assert.equal(u1.team.rejected[0].code, "team_size_exceeded");
    assert.equal(u1.team.tokens.input, 14, "团队总用量=lead+成员，只保留一份 tokens");
    assert.equal(u1.team.leadTokens.input, 10);
    assert.equal(u1.team.memberTokens.input, 4);
    // node.tokens 累加的是 team.tokens（总用量），不再额外加 lead/member；campaign 汇总按 node.tokens 相加。
    assert.equal(u1.tokens.input, 14);
    assert.equal(u1.tokens.output, 8);
    assert.equal(u2.tokens.input, 10);
    assert.equal(u2.tokens.output, 5);
    const summary = campaignSummary(final);
    assert.deepEqual(summary.tokens, { input: 34, output: 18 }, "成员用量只计一次（独立 verify 另计一次）");
    assert.equal(final.usage.entries.length, 3, "两个执行单元 + 独立验收各一次 usage 入账，不重复计成员");
    const usageSum = final.usage.entries.reduce((acc, e) => ({ input: acc.input + e.input, output: acc.output + e.output }), { input: 0, output: 0 });
    assert.deepEqual(usageSum, { input: 34, output: 18 });
    // 容量预约：lead 团队一次占 1+teamSize=3 槽，普通单元占 1 槽
    const reservations = final.runtime.capacity.reservations;
    assert.equal(reservations.find((r) => r.nodeId === "u1").weight, 3);
    assert.equal(reservations.find((r) => r.nodeId === "u2").weight, 1);
    assert.equal(summary.teams.length, 1);
    assert.equal(summary.teams[0].id, "team-u1");
    assert.equal(summary.teams[0].nodeId, "u1");
    assert.equal(summary.teams[0].members.length, 2);
    assert.match(summary.teams[0].members[0].subagentId, /^ref-[0-9a-f]{12}$/, "P2-7：后端投影只给脱敏短引用");
    assert.equal(JSON.stringify(summary).includes("member-1"), false, "P2-7：原始 subagentId 不得出现在投影中");
    assert.equal(summary.teams[0].members[0].tokens.input, 4);
    assert.equal(summary.teams[0].rejected[0].code, "team_size_exceeded");
    assert.deepEqual(summary.teams[0].tokens, { input: 14, output: 8, cached: 0 });
    const completedEvent = engine.ledger(final.id).find((e) => e.kind === "node.completed" && e.payload.nodeId === "u1");
    assert.ok(completedEvent, "node.completed 账本事件存在");
    assert.equal(completedEvent.payload.team.id, "team-u1");
    assert.equal(engine.verifyLedger().ok, true);
  } finally {
    cleanup();
  }
});

test("W68 engine 接线：runner 返回 team_governance_failed → 不可自动重试，node.failed 仅一次、attempts 不增长、blocked 带违规摘要、无修复轮", async () => {
  const { dir, cleanup } = withTempDir("agent-cluster-w68-govfail-");
  const runner = makeRunner({
    teamOutcome: ({ node, outcome }) => {
      if (node.id !== "u1" || outcome.status !== "completed") return {};
      return {
        status: "failed",
        failureCode: "team_governance_failed",
        error: "成员超员且裁剪失败; team_governance_failed",
        teamViolationCodes: ["team_size_exceeded", "member_spawn_failed"],
        tokens: { input: 7, output: 3 },
        team: {
          id: "team-bad",
          leadSessionId: outcome.sessionId,
          teamSize: 1,
          status: "failed",
          closeReason: "team_governance_failed",
          members: [{ subagentId: "member-1", activity: "completed", governance: "managed", tokens: { input: 2, output: 1 } }],
          rejected: [{ subagentId: "member-2", code: "team_size_exceeded", reason: "超过 teamSize=1 上限" }],
          violations: [
            { code: "team_size_exceeded", message: "派生成员数超过 teamSize=1 上限", subagentId: "member-2" },
            { code: "member_spawn_failed", message: "成员裁剪失败" },
          ],
          tokens: { input: 7, output: 3 },
          leadTokens: { input: 5, output: 2 },
          memberTokens: { input: 2, output: 1 },
        },
      };
    },
  });
  const { engine } = makeEngine(dir, runner);
  try {
    await engine.init();
    const base = baseRequest();
    const started = await engine.startCampaign({
      ...base,
      capacity: BIG_CAPACITY,
      plan: {
        ...base.plan,
        verify: true,
        units: [{ title: "受管团队", prompt: "读 a 并派活", role: "lead", teamSize: 1 }, { title: "结论二", prompt: "读 b" }],
      },
    });
    assert.equal(started.ok, true, JSON.stringify(started.errors));
    const final = await settle(engine, started.campaign.id);
    assert.equal(final.status, "blocked");
    assert.equal(final.blocked.code, "node_failed");
    assert.equal(final.blocked.nodeId, "u1");
    assert.match(final.blockedReason, /team_governance_failed/);
    const u1 = final.nodes.find((n) => n.id === "u1");
    assert.equal(u1.status, "failed");
    assert.equal(u1.attempts, 1, "治理违规不得自动重试增长 attempts");
    assert.equal(u1.failureCode, "team_governance_failed");
    assert.match(u1.error, /team_governance_failed/);
    assert.equal(u1.team.id, "team-bad");
    // 只有一次 u1 执行；普通 retryLimit=1 的第二次 attempt 不得出现，u2 也未被启动。
    assert.equal(runner.calls.filter((c) => c.nodeId === "u1").length, 1);
    assert.equal(runner.calls.some((c) => c.nodeId === "u2"), false);
    const events = engine.ledger(final.id);
    const kinds = events.map((e) => e.kind);
    assert.equal(kinds.filter((k) => k === "node.failed").length, 1);
    assert.equal(kinds.filter((k) => k === "node.retry").length, 0, "治理违规不走 node.retry");
    assert.equal(kinds.filter((k) => k === "node.started").length, 1, "无新 attempt");
    assert.equal(kinds.filter((k) => k === "campaign.blocked").length, 1);
    assert.equal(kinds.some((k) => k.startsWith("fix.round.")), false);
    assert.equal(final.fixRounds.length, 0, "非质量失败不消耗修复轮");
    const failedEvent = events.find((e) => e.kind === "node.failed");
    assert.equal(failedEvent.payload.failureCode, "team_governance_failed");
    assert.equal(failedEvent.payload.noAutoRetry, true);
    assert.equal(failedEvent.payload.retryable, false);
    assert.deepEqual(failedEvent.payload.teamViolationCodes, ["team_size_exceeded", "member_spawn_failed"]);
    assert.equal(failedEvent.payload.team.id, "team-bad");
    assert.equal(failedEvent.payload.team.violations.length, 2);
    assert.equal(failedEvent.payload.team.violations[0].code, "team_size_exceeded");
    const summary = campaignSummary(final);
    assert.deepEqual(summary.tokens, { input: 7, output: 3 }, "失败尝试的团队真实用量仍入账一次");
    assert.equal(summary.teams.length, 1);
    assert.equal(summary.teams[0].closeReason, "team_governance_failed");
    assert.equal(engine.verifyLedger().ok, true);
    // 人工出口仍在：retryNode 可重新派发该节点（不是自动重试）
    const manual = await engine.retryCampaign(final.id);
    assert.equal(manual.ok, true, JSON.stringify(manual));
    await waitFor(() => engine.store.getCampaign(final.id).nodes.find((n) => n.id === "u1").attempts === 1
      && engine.store.getCampaign(final.id).status !== "planned", { label: "manual retry re-dispatch" });
  } finally {
    cleanup();
  }
});

test("W68 D2：strictEnvelope 开启时 team_governance_failed 仍走团队治理出口（NODE_FAILED + 违规证据 + 不重试，不误报 envelope_gate）", async () => {
  const { dir, cleanup } = withTempDir("agent-cluster-w68-govfail-strict-");
  const runner = makeRunner({
    teamOutcome: ({ node, outcome }) => {
      if (node.id !== "u1" || outcome.status !== "completed") return {};
      return {
        status: "failed",
        failureCode: "team_governance_failed",
        error: "成员裁剪失败; team_governance_failed",
        teamViolationCodes: ["member_surface_failed"],
        tokens: { input: 6, output: 2 },
        team: {
          id: "team-strict",
          leadSessionId: outcome.sessionId,
          teamSize: 1,
          status: "failed",
          closeReason: "team_governance_failed",
          members: [{ subagentId: "member-1", activity: "completed", governance: "managed", tokens: { input: 1, output: 1 } }],
          rejected: [],
          violations: [{ code: "member_surface_failed", message: "成员裁剪失败" }],
          tokens: { input: 6, output: 2 },
          leadTokens: { input: 5, output: 1 },
          memberTokens: { input: 1, output: 1 },
        },
      };
    },
  });
  const { engine } = makeEngine(dir, runner, { modelCatalog: MODEL_CATALOG, strictEnvelope: true });
  try {
    await engine.init();
    const base = baseRequest();
    const started = await engine.startCampaign({
      ...base,
      capacity: BIG_CAPACITY,
      plan: {
        ...base.plan,
        verify: true,
        units: [{ title: "受管团队", prompt: "读 a 并派活", role: "lead", teamSize: 1 }],
      },
    });
    assert.equal(started.ok, true, JSON.stringify(started.errors));
    const final = await settle(engine, started.campaign.id);
    assert.equal(final.status, "blocked");
    assert.equal(final.blocked.code, "node_failed", "不得被信封闸门改写成 envelope_gate");
    assert.equal(final.blocked.nodeId, "u1");
    assert.equal(final.blocked.evidence.failureCode, "team_governance_failed");
    assert.deepEqual(final.blocked.evidence.teamViolationCodes, ["member_surface_failed"]);
    assert.equal(final.blocked.evidence.retryable, false);
    assert.equal(final.blocked.evidence.noAutoRetry, true);
    assert.equal(final.blocked.evidence.attempts, 1);
    assert.equal(final.blocked.evidence.team.id, "team-strict");
    assert.equal("errors" in final.blocked.evidence, false, "不应带 envelope 闸门的 errors");
    const u1 = final.nodes.find((n) => n.id === "u1");
    assert.equal(u1.status, "failed");
    assert.equal(u1.failureCode, "team_governance_failed");
    assert.equal(u1.attempts, 1, "治理违规不得自动重试");
    assert.equal(u1.team.id, "team-strict");
    assert.equal(runner.calls.filter((c) => c.nodeId === "u1").length, 1);
    const events = engine.ledger(final.id);
    assert.equal(events.filter((e) => e.kind === "node.retry").length, 0);
    assert.equal(events.filter((e) => e.kind === "node.failed").length, 1);
    assert.equal(events.some((e) => e.kind === "campaign.blocked" && e.payload?.code === "envelope_gate"), false);
    const failedEvent = events.find((e) => e.kind === "node.failed");
    assert.equal(failedEvent.payload.failureCode, "team_governance_failed");
    assert.equal(failedEvent.payload.noAutoRetry, true);
    assert.deepEqual(failedEvent.payload.teamViolationCodes, ["member_surface_failed"]);
    assert.equal(engine.verifyLedger().ok, true);
  } finally {
    cleanup();
  }
});

test("W68 影子观测：受管成员不写入 observedSubagents/账本；普通非受管子代理照旧记录；listDescendants 过滤受管名册", async () => {
  const { dir, cleanup } = withTempDir("agent-cluster-w68-shadow-");
  const runner = makeRunner({ hold: true, uniqueSessions: true, withSessionEarly: true });
  const { engine } = makeEngine(dir, runner);
  try {
    await engine.init();
    const base = baseRequest();
    const started = await engine.startCampaign({
      ...base,
      capacity: BIG_CAPACITY,
      plan: { ...base.plan, verify: true, units: LEAD_UNITS },
    });
    assert.equal(started.ok, true, JSON.stringify(started.errors));
    const id = started.campaign.id;
    await waitFor(() => engine.store.getCampaign(id).nodes.some((n) => n.kind === "unit" && n.status === "running"), { label: "unit running" });
    const running = engine.store.getCampaign(id);
    const u1 = running.nodes.find((n) => n.id === "u1");
    // 1) 受管成员：带 managed 标记直接跳过，不落账
    const skipped = engine.observeSubagent({ subagentId: "member-1", parentSessionId: u1.sessionId, label: "受管成员" }, "start", null, { managed: true });
    assert.equal(skipped.ok, true);
    assert.equal(skipped.skipped, true);
    assert.equal(skipped.managed, true);
    assert.equal((running.observedSubagents || []).length, 0);
    assert.equal(engine.ledger(id).some((e) => e.kind === "campaign.subagent.observed"), false);
    // 2) 普通节点自建的非受管子代理：照旧进入 observedSubagents（governance=unmanaged）
    const shadow = engine.observeSubagent({ subagentId: "shadow-ordinary", parentSessionId: u1.sessionId, label: "影子" }, "start");
    assert.equal(shadow.ok, true);
    assert.equal(shadow.changed, 1);
    assert.deepEqual((running.observedSubagents || []).map((x) => [x.subagentId, x.governance]), [["shadow-ordinary", "unmanaged"]]);
    assert.equal(engine.ledger(id).filter((e) => e.kind === "campaign.subagent.observed").length, 1);
    // 3) listDescendants 扫描：通过 runner.teams.isManagedSession 过滤受管成员，只保留非受管影子
    engine.runner.teams = { isManagedSession: (sid) => sid === "member-1" || sid === "member-rejected" };
    const service = { listDescendants: async () => [{ id: "member-1" }, { id: "member-rejected" }, { id: "shadow-a" }, { id: "shadow-b" }] };
    const originalCtx = engine.ctx;
    engine.ctx = { get: (name) => (name === "subagents" ? service : null) };
    try {
      const observed = await engine.observeSubagents(running, { sessionIds: [u1.sessionId] });
      assert.deepEqual(observed.map((x) => x.id), ["shadow-a", "shadow-b"]);
      assert.equal(observed.every((x) => x.governance === "unmanaged"), true);
      assert.equal(JSON.stringify(running.observedSubagents).includes("member-1"), false, "受管成员不得出现在非受管影子列表");
    } finally {
      engine.ctx = originalCtx;
    }
    runner.release();
    const final = await settle(engine, id);
    assert.equal(final.status, "completed");
  } finally {
    runner.release();
    cleanup();
  }
});

test("W68 投影与旧快照：projectTeam 白名单/截断、campaignSummary.teams 缺省 []，旧 campaign 不报错", () => {
  const manyMembers = Array.from({ length: 40 }, (_, i) => ({
    subagentId: `member-${i}`, label: "x".repeat(500), activity: "completed", tokens: { input: i, output: 1 }, secret: "不应投影",
  }));
  const manyViolations = Array.from({ length: 40 }, (_, i) => ({ code: `v${i}`, message: "m".repeat(1000), secret: "不应投影" }));
  const projected = projectTeam({
    id: "t1", leadSessionId: "sess", campaignId: "c", nodeId: "u1", unitId: "u1", teamSize: 8,
    members: manyMembers, rejected: manyMembers.slice(0, 30).map((m) => ({ subagentId: m.subagentId, code: "rejected", reason: "r".repeat(900) })),
    violations: manyViolations, tokens: { input: 100, output: 20 }, rawPrompt: "不应投影",
  });
  assert.equal(projected.members.length, 16);
  assert.equal(projected.memberCount, 40);
  assert.equal(projected.truncated.members, 24);
  assert.ok(projected.members[0].label.length <= 200);
  assert.equal(projected.violations.length, 20);
  assert.ok(projected.violations[0].message.length <= 300);
  assert.equal(projected.rejected.length, 16);
  assert.ok(projected.rejected[0].reason.length <= 300);
  assert.equal("secret" in projected.members[0], false);
  assert.equal("rawPrompt" in projected, false);
  assert.equal(projected.members[0].surface, null, "旧成员无 surface → null");
  // W68：成员 surface 最小安全投影（ok 布尔 + error≤120；不投影 denied/verifiedAbsent/ignored/missing 明细/堆栈路径）
  const withSurface = projectTeam({ id: "t2", members: [
    { subagentId: "m-ok", surface: { ok: true, denied: ["secret-denied"], verifiedAbsent: ["secret-absent"], ignored: ["x"], missing: ["y"] } },
    { subagentId: "m-bad", surface: { ok: false, denied: ["secret-denied"], verifiedAbsent: ["secret-absent"], ignored: ["secret-ignored"], missing: ["secret-missing"], error: "restrict_failed: /Users/alice/secret/project/file.js\n    at boom (/Users/alice/secret/runner.js:1:1) " + "x".repeat(300) } },
    { subagentId: "m-empty", surface: { ok: false, error: "" } },
  ] });
  assert.deepEqual(withSurface.members[0].surface, { ok: true });
  assert.equal(withSurface.members[1].surface.ok, false);
  assert.ok(Array.from(withSurface.members[1].surface.error).length <= 120);
  for (const secret of ["secret-denied", "secret-absent", "secret-ignored", "secret-missing", "/Users/alice", "at boom"]) {
    assert.equal(JSON.stringify(withSurface).includes(secret), false, `surface 投影不得泄漏 ${secret}`);
  }
  assert.equal(JSON.stringify(withSurface).includes("verifiedAbsent"), false);
  assert.equal(withSurface.members[2].surface.error, "surface 回执失败");
  assert.equal(JSON.stringify(campaignSummary({ nodes: [{ id: "u1", team: { id: "t", members: [{ subagentId: "m", surface: { ok: false, denied: ["d"], error: "/private/tmp/secret/path" } }] } }] })).includes("/private/tmp"), false);
  assert.equal(projectTeam(null), null);
  assert.equal(projectTeam("bad"), null);
  // 旧 campaign 无 teams/role/teamSize 字段
  const legacy = { id: "legacy", status: "completed", nodes: [{ id: "u1", kind: "unit", status: "completed", tokens: { input: 1, output: 2 } }], units: [{ id: "u1", status: "accepted" }] };
  const summary = campaignSummary(legacy);
  assert.deepEqual(summary.teams, []);
  assert.equal(summary.maxFixRounds, 0);
  assert.deepEqual(summary.fixRounds, []);
  assert.equal(summary.tokens.input, 1);
  // 超长成员列表 campaign 投影也限 32 个团队、仅白名单字段
  const campaign = { nodes: Array.from({ length: 40 }, (_, i) => ({ id: `u${i}`, team: { id: `t${i}`, members: [{ subagentId: `m${i}`, tokens: { input: 1, output: 1 } }], tokens: { input: 1, output: 1 } } })) };
  const teams = campaignSummary(campaign).teams;
  assert.equal(teams.length, 32);
  assert.equal(teams[0].nodeId, "u0");
});

test("W69 P2-7：projectTeam 只给脱敏短引用，label/reason/message/error 深度净化且 teamView 消费不回退", () => {
  const leadId = "session-lead-SECRET123456";
  const memberId = "session-member-SECRET987654";
  const rejectedId = "session-rejected-SECRET111111";
  const raw = {
    id: "team-1", leadSessionId: leadId, campaignId: "camp-1", nodeId: "u1", unitId: "u1", teamSize: 2,
    status: "closed", resultStatus: "failed", closeReason: "team_governance_failed",
    members: [
      {
        subagentId: memberId, label: `成员 ${memberId} /Users/alice/private/token.txt\nsecond-line-secret`,
        order: 1, activity: "completed", governance: "managed", tokens: { input: 1, output: 2 },
        actualModel: { provider: "p", model: "m" },
        surface: { ok: false, error: `restrict_failed: token=supersecret123 at /Users/alice/private/runner.js\n    at boom (${memberId})` },
      },
      { subagentId: "member-2", label: "成员二", order: 2, activity: "completed", governance: "managed", tokens: { input: 0, output: 0 } },
    ],
    rejected: [{ subagentId: rejectedId, code: "team_size_exceeded", reason: `拒绝 ${rejectedId} at /private/tmp/secret/reason.js api_key=abc123secret`, at: "2026-12-18T00:00:00.000Z" }],
    violations: [
      { code: "member_forbidden_tool", subagentId: memberId, message: `违规 ${memberId} Authorization: Bearer abcdefghijklmnop at /Users/bob/.ssh/id_rsa\nstack`, at: "2026-12-18T00:00:00.000Z" },
      `字符串违规 ${memberId} password=hunter2`,
    ],
    recoveries: [{ subagentId: "session-recovery-SECRET333333", reason: "x" }],
    tokens: { input: 1, output: 2 },
  };
  const projected = projectTeam(raw);
  const json = JSON.stringify(projected);
  for (const secret of [leadId, memberId, rejectedId, "session-recovery-SECRET333333", "/Users/alice", "/private/tmp", "/Users/bob", "second-line-secret", "at boom", "stack", "supersecret123", "abc123secret", "abcdefghijklmnop", "hunter2"]) {
    assert.equal(json.includes(secret), false, `projectTeam 不得泄漏 ${secret}`);
  }
  assert.match(projected.leadSessionId, /^ref-[0-9a-f]{12}$/);
  assert.match(projected.members[0].subagentId, /^ref-[0-9a-f]{12}$/);
  assert.equal(projected.members[0].subagentId, projected.violations[0].subagentId, "同一原始 ID 的短引用一致，可关联");
  assert.notEqual(projected.members[0].subagentId, projected.members[1].subagentId);
  assert.equal(projected.members[0].label.includes("\n"), false);
  assert.ok(Array.from(projected.members[0].label).length <= 200);
  assert.ok(projected.members[0].label.includes("成员"));
  assert.equal(projected.members[0].surface.error.includes("/Users/alice"), false);
  assert.ok(Array.from(projected.members[0].surface.error).length <= 120);
  assert.deepEqual(
    Object.keys(projected.members[0]).sort(),
    ["activity", "actualModel", "endedAt", "governance", "label", "order", "startedAt", "subagentId", "surface", "tokens"],
    "白名单字段形状不变",
  );
  // panel teamView 消费净化后的投影仍正常（第二层脱敏保留）。
  const view = teamView(projected, { teamRole: "lead", sessionId: "node-session-1" });
  assert.equal(JSON.stringify(view).includes(leadId), false);
  assert.equal(view.members.length, 2);
  assert.ok(view.members[0].label.includes("成员"));
  assert.equal(view.members[0].surfaceFailed, true);
  // projectTeams/campaignSummary 走同一净化逻辑。
  const summary = campaignSummary({ nodes: [{ id: "u1", team: raw }] });
  assert.equal(JSON.stringify(summary).includes(memberId), false);
  assert.match(summary.teams[0].leadSessionId, /^ref-[0-9a-f]{12}$/);
});
