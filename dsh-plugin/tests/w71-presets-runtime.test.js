// W71：四预设（batch/dag/serial/continuous）、dated 默认值、单单元 canary、maxFixRounds 可见性、
// runtime-info 单源与 /api/state.runtime / cluster_capacity get.runtime 只读自检。
import assert from "node:assert/strict";
import test from "node:test";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { profileModel } from "../lib/catalog.js";
import { buildPlan } from "../lib/planner.js";
import { planRevisionOf } from "../lib/revisions.js";
import { renderCampaign, createClusterTools } from "../lib/tools.js";
import { PanelServer } from "../lib/server.js";
import { skillPaths } from "../lib/index.js";
import {
  RUNTIME_VERSION,
  DEFAULTS_VERSION,
  SKILL_VERSION,
  PLAN_SCHEMA_VERSION,
  RUNTIME_CAPABILITIES,
  CLUSTER_RUN_FIELDS,
  POLICY_FIELDS,
  SKILL_STATUSES,
  inspectSkill,
  buildRuntimeInfo,
  parseSkillVersion,
  readBundledSkill,
  bundledSkillPath,
} from "../lib/runtime-info.js";
import { PRESET_IDS, PRESET_VERSION, expandPreset } from "../lib/presets.js";
import { TOPOLOGIES } from "../lib/contracts.js";
import { makeEngine as makeRealEngine, makeRunner, settle, withTempDir } from "./fake-runner.mjs";

const EXEC = { agent: { id: "sess-agent", name: "lead", cwd: "/tmp/agent-ws" } };

function model(provider, id, tier, extra = {}) {
  return profileModel({
    provider,
    model: id,
    name: id,
    info: { context: { contextWindow: 256000 }, inputModalities: ["text"] },
    override: { tier, costTier: 4 - tier, latencyTier: tier, ...extra },
  });
}

const CATALOG = [
  model("moonshot", "kimi-k3", 3),
  model("deepseek-official", "deepseek-v4.1-flash", 2),
  model("minimax", "minimax-m4", 2),
];

/** 干净请求：不带 capacity/policy（避免显式覆盖预设默认）。 */
function req(over = {}) {
  return {
    objective: "批量整理审计结论并给出统一建议",
    workspace: { path: "/tmp/agent-cluster-test-ws", title: "test-ws", sessionId: "sess-root" },
    owner: { sessionId: "sess-root", name: "lead" },
    singleInterface: { sessionId: "sess-root" },
    stage: "S1",
    // 不预填 coupling/duration：让预设（或契约默认）决定它们；冲突测试再显式传。
    taskSpec: { uncertainty: "low", writeMode: "readOnly", risk: "r1", oracle: "machine", shape: "homogeneous" },
    ...over,
  };
}

function units(n, extra = {}) {
  return Array.from({ length: n }, (_, i) => ({ title: `单元${i + 1}`, prompt: `读 ${String.fromCharCode(97 + i)}.md 给结论`, ...extra }));
}

function planFor(preset, n, over = {}, planExtra = {}, options = {}) {
  const plan = { preset, defaultsVersion: DEFAULTS_VERSION, ...planExtra };
  const r = req(over);
  r.plan = plan;
  return buildPlan(r, units(n), CATALOG, options);
}

function toolsFor(engine, runtimeInfo = null) {
  return createClusterTools({ engine, version: RUNTIME_VERSION, runtimeInfo });
}

function byName(tools, name) {
  const tool = tools.find((item) => item.name === name);
  assert.ok(tool, `tool ${name} missing`);
  return tool;
}

// ---------------------------------------------------------------------------
// 预设：确定性参数宏
// ---------------------------------------------------------------------------

test("W71 preset batch：mapReduce/independent、capacity 四项=N、maxParallel=N、canary/verify/maxFixRounds 与审计字段", () => {
  const { campaign, ok, errors } = planFor("batch", 3);
  assert.equal(ok, true, JSON.stringify(errors));
  assert.equal(campaign.topology, "mapReduce");
  assert.equal(campaign.plan.topology, "mapReduce");
  assert.equal(campaign.taskSpec.coupling, "independent");
  assert.deepEqual(campaign.capacity, { execute: 3, integrate: 3, verify: 3, tool: 3 });
  assert.deepEqual(campaign.plan.capacity, { execute: 3, integrate: 3, verify: 3, tool: 3 });
  assert.equal(campaign.policy.maxParallel, 3);
  assert.equal(campaign.policy.canary, true);
  assert.equal(campaign.plan.policy.maxParallel, 3);
  assert.equal(campaign.plan.verify, true);
  assert.equal(campaign.verify, true);
  assert.equal(campaign.maxFixRounds, 1);
  assert.equal(campaign.plan.maxFixRounds, 1);
  assert.equal(campaign.plan.maxFixRoundsSource, "preset:batch@1");
  assert.equal(campaign.plan.preset.id, "batch");
  assert.equal(campaign.plan.preset.version, 1);
  assert.equal(campaign.plan.preset.applied.topology, "mapReduce");
  assert.equal(campaign.plan.preset.applied.coupling, "independent");
  assert.equal(campaign.plan.preset.applied.verify, true);
  assert.equal(campaign.plan.preset.applied.maxFixRounds, 1);
  assert.equal(campaign.plan.defaultsVersion, DEFAULTS_VERSION);
  assert.equal(campaign.plan.defaultsApplied.topology, "preset:batch@1");
  assert.equal(campaign.plan.defaultsApplied.coupling, "preset:batch@1");
  assert.equal(campaign.plan.defaultsApplied.capacity.execute, "preset:batch@1");
  assert.equal(campaign.plan.defaultsApplied.maxParallel, "preset:batch@1");
  assert.equal(campaign.plan.defaultsApplied.verify, "preset:batch@1");
  assert.equal(campaign.plan.defaultsApplied.maxFixRounds, "preset:batch@1");
  assert.deepEqual(campaign.plan.canary, { requested: true, effective: true, reason: "multi_unit" });
  assert.equal(campaign.plan.schemaVersion, PLAN_SCHEMA_VERSION);
  assert.equal(campaign.plan.schemaVersion, 4);
  // 审计物化字段纳入 plan revision（planner 直接产出的 revision 即随预算/探针等审计字段变化）。
  assert.match(campaign.plan.revision, /^pr_[0-9a-f]{16}$/);
  const budgetA = planFor("batch", 3, {}, { budget: { maxTotalTokens: 1 } }).campaign.plan;
  const budgetB = planFor("batch", 3, {}, { budget: { maxTotalTokens: 2 } }).campaign.plan;
  assert.notEqual(budgetA.revision, budgetB.revision);
  // 审计字段（preset/defaultsVersion/canary/defaultsApplied/maxFixRoundsSource/budget/capacity/policy/…）
  // 任一出现都进 planRevisionOf 的 payload；旧计划不带这些键 → hash 不变。
  const basePlan = { units: [] };
  const baseHash = planRevisionOf(basePlan);
  for (const extra of [
    { preset: { id: "batch", version: 1, applied: {} } },
    { defaultsVersion: DEFAULTS_VERSION },
    { canary: { requested: true, effective: false, reason: "single_unit" } },
    { defaultsApplied: { topology: "preset:batch@1" } },
    { maxFixRoundsSource: "explicit" },
    { schemaVersion: 4 },
    { budget: { maxTotalTokens: 1 } },
    { capacity: { execute: 2, integrate: 2, verify: 2, tool: 2 } },
    { policy: { maxParallel: 2 } },
    { verify: true },
    { maxFixRounds: 1 },
  ]) {
    assert.notEqual(planRevisionOf({ ...basePlan, ...extra }), baseHash, `revision 应包含 ${Object.keys(extra)[0]}`);
  }
  assert.equal(planRevisionOf({ ...basePlan, ignored: true }), baseHash, "未知字段仍不入 revision");
  // 预设不新建验收/审计之外的多余节点：u1..u3 + verify（+ audit）。
  assert.equal(campaign.nodes.filter((n) => n.kind === "unit").length, 3);
  assert.ok(campaign.nodes.some((n) => n.kind === "verify"), "预设 verify:true 应建独立验收节点");
});

test("W71 preset dag：dynamicDAG、同容量 N、不重写显式 dependsOn", () => {
  const u = [
    { title: "甲", prompt: "读 a" },
    { title: "乙", prompt: "读 b", dependsOn: ["u1"] },
    { title: "丙", prompt: "读 c", dependsOn: ["u1", "u2"] },
  ];
  const { campaign, ok, errors } = buildPlan(req({ plan: { preset: "dag", defaultsVersion: DEFAULTS_VERSION } }), u, CATALOG);
  assert.equal(ok, true, JSON.stringify(errors));
  assert.equal(campaign.topology, "dynamicDAG");
  assert.equal(campaign.plan.topology, "dynamicDAG");
  assert.deepEqual(campaign.capacity, { execute: 3, integrate: 3, verify: 3, tool: 3 });
  assert.equal(campaign.policy.maxParallel, 3);
  assert.equal(campaign.plan.verify, true);
  assert.equal(campaign.plan.maxFixRoundsSource, "preset:dag@1");
  assert.equal(campaign.plan.preset.id, "dag");
  assert.deepEqual(campaign.nodes.find((n) => n.id === "u2").deps, ["u1"]);
  assert.deepEqual(campaign.nodes.find((n) => n.id === "u3").deps, ["u1", "u2"]);
  assert.deepEqual(campaign.plan.canary, { requested: true, effective: true, reason: "multi_unit" });
});

test("W71 preset serial：serialWorkflow、四项 1、maxParallel 1、canary true、verify true", () => {
  const { campaign, ok, errors } = planFor("serial", 3);
  assert.equal(ok, true, JSON.stringify(errors));
  assert.equal(campaign.topology, "serialWorkflow");
  assert.deepEqual(campaign.capacity, { execute: 1, integrate: 1, verify: 1, tool: 1 });
  assert.equal(campaign.policy.maxParallel, 1);
  assert.equal(campaign.policy.canary, true);
  assert.equal(campaign.plan.verify, true);
  assert.equal(campaign.maxFixRounds, 1);
  assert.equal(campaign.plan.maxFixRoundsSource, "preset:serial@1");
  assert.equal(campaign.plan.preset.id, "serial");
  assert.equal(campaign.plan.canary.effective, true);
  assert.ok(campaign.nodes.some((n) => n.kind === "verify"));
});

test("W71 preset continuous：eventDriven + duration continuous、四项 1、maxParallel 1、canary true、verify true", () => {
  const { campaign, ok, errors } = planFor("continuous", 2);
  assert.equal(ok, true, JSON.stringify(errors));
  assert.equal(campaign.topology, "eventDriven");
  assert.equal(campaign.taskSpec.duration, "continuous");
  assert.deepEqual(campaign.capacity, { execute: 1, integrate: 1, verify: 1, tool: 1 });
  assert.equal(campaign.policy.maxParallel, 1);
  assert.equal(campaign.policy.canary, true);
  assert.equal(campaign.plan.verify, true);
  assert.equal(campaign.maxFixRounds, 1);
  assert.equal(campaign.plan.maxFixRoundsSource, "preset:continuous@1");
  assert.equal(campaign.plan.preset.id, "continuous");
  assert.equal(campaign.plan.preset.applied.duration, "continuous");
  assert.equal(campaign.plan.canary.effective, true);
});

test("W71 preset N=min(units.length,64) 且受全局 effectiveK 钳制（不改写显式值）", () => {
  const clamped = planFor("batch", 10, {}, {}, { globalEffectiveK: 3 });
  assert.equal(clamped.ok, true, JSON.stringify(clamped.errors));
  assert.deepEqual(clamped.campaign.capacity, { execute: 3, integrate: 3, verify: 3, tool: 3 });
  assert.equal(clamped.campaign.policy.maxParallel, 3);
  assert.equal(clamped.campaign.plan.preset.requestedN, 10);
  assert.ok(clamped.campaign.plan.warnings.some((w) => /钳制为 3/.test(w)));
  // 64 封顶：超过 64 个单元时预设 N 封顶 64（不因单元数膨胀）。
  const many = planFor("batch", 66, {}, {}, { globalEffectiveK: 4096 });
  assert.equal(many.ok, true, JSON.stringify(many.errors));
  assert.equal(many.campaign.plan.preset.requestedN, 64);
  assert.equal(many.campaign.capacity.execute, 64);
  assert.equal(many.campaign.policy.maxParallel, 64);
});

test("W71 显式 capacity/policy 逐字段覆盖预设；冲突不静默改写", () => {
  const { campaign, ok, errors } = planFor("batch", 4, { capacity: { execute: 5 }, policy: { maxParallel: 2 } });
  assert.equal(ok, true, JSON.stringify(errors));
  assert.deepEqual(campaign.capacity, { execute: 5, integrate: 4, verify: 4, tool: 4 });
  assert.equal(campaign.policy.maxParallel, 2);
  assert.equal(campaign.plan.defaultsApplied.capacity.execute, "explicit");
  assert.equal(campaign.plan.defaultsApplied.capacity.integrate, "preset:batch@1");
  assert.equal(campaign.plan.defaultsApplied.maxParallel, "explicit");
  // 冲突 1：batch 单单元 → plan_invalid preset_conflict。
  const one = planFor("batch", 1);
  assert.equal(one.ok, false);
  assert.match(one.errors.join("\n"), /preset_conflict/);
  // 冲突 2：显式 topology 与预设不符 → preset_conflict，不静默降级。
  const topo = planFor("batch", 3, {}, { topology: "serialWorkflow" });
  assert.equal(topo.ok, false);
  assert.match(topo.errors.join("\n"), /preset_conflict/);
  // 冲突 3：batch + coupling producerConsumer。
  const coupling = planFor("batch", 3, { taskSpec: { uncertainty: "low", coupling: "producerConsumer", writeMode: "readOnly", risk: "r1", oracle: "machine", duration: "oneShot", shape: "homogeneous" } });
  assert.equal(coupling.ok, false);
  assert.match(coupling.errors.join("\n"), /preset_conflict/);
  // 冲突 4：continuous + 显式 duration oneShot。
  const dur = planFor("continuous", 2, { taskSpec: { uncertainty: "low", coupling: "independent", writeMode: "readOnly", risk: "r1", oracle: "machine", duration: "oneShot", shape: "homogeneous" } });
  assert.equal(dur.ok, false);
  assert.match(dur.errors.join("\n"), /preset_conflict/);
  // 冲突 5：并行预设 + r3 / shared。
  const r3 = planFor("batch", 3, { taskSpec: { uncertainty: "low", coupling: "independent", writeMode: "readOnly", risk: "r3", oracle: "machine", duration: "oneShot", shape: "homogeneous" } });
  assert.equal(r3.ok, false);
  assert.match(r3.errors.join("\n"), /preset_conflict/);
  const shared = planFor("dag", 3, { taskSpec: { uncertainty: "low", coupling: "independent", writeMode: "shared", risk: "r1", oracle: "machine", duration: "oneShot", shape: "homogeneous" } });
  assert.equal(shared.ok, false);
  assert.match(shared.errors.join("\n"), /preset_conflict/);
});

test("W71 未知 preset：plan_invalid 可读，列可用值与迁移提示", () => {
  const { campaign, ok, errors } = planFor("parallel", 2);
  assert.equal(ok, false);
  const text = errors.join("\n");
  assert.match(text, /preset_invalid/);
  assert.match(text, /未知 preset/);
  assert.match(text, /可用值：.*batch.*dag.*serial.*continuous/);
  assert.match(text, /迁移提示/);
  assert.match(text, /mapReduce→batch/);
  // 失败请求的审计如实记录被拒的请求值并标 valid:false，不伪装成已应用。
  assert.equal(campaign.plan.preset.id, "parallel");
  assert.equal(campaign.plan.preset.valid, false);
  assert.deepEqual(campaign.plan.preset.applied, {});
  // 纯函数直接调用同样 fail-closed。
  const direct = expandPreset({ preset: "nope", units: units(2) });
  assert.equal(direct.ok, false);
  assert.match(direct.errors.join("\n"), /preset_invalid/);
});

test("W71 预设不改写显式 units/role/teamSize/writeScope；权限/审批字段不设预设默认", () => {
  const u = [
    { title: "组长", prompt: "统筹", role: "lead", teamSize: 2, writeScope: ["src/a"] },
    { title: "成员", prompt: "实现", writeScope: ["src/b"], permission: "workspace" },
    { title: "复核", prompt: "复核", writeScope: "docs/x.md" },
  ];
  const { campaign, ok, errors } = buildPlan(req({
    stage: "S2",
    taskSpec: { uncertainty: "low", coupling: "independent", writeMode: "partitioned", risk: "r1", oracle: "machine", shape: "homogeneous" },
    plan: { preset: "dag", defaultsVersion: DEFAULTS_VERSION },
  }), u, CATALOG);
  assert.equal(ok, true, JSON.stringify(errors));
  const lead = campaign.units.find((x) => x.role === "lead");
  assert.ok(lead, "显式 role:lead 必须保留");
  assert.equal(lead.teamSize, 2);
  // writeScope 落在 unit 节点上（campaign.units 是验收分母投影，不复制写域）。
  const unitNode = (id) => campaign.nodes.find((n) => n.id === id && n.kind === "unit");
  assert.deepEqual(unitNode("u1").writeScope, ["src/a"]);
  assert.deepEqual(unitNode("u2").writeScope, ["src/b"]);
  assert.equal(campaign.units.find((x) => x.id === "u2").permission, "workspace");
  assert.equal(unitNode("u3").writeScope, "docs/x.md");
  // 预设不注入 permission/stage/risk/writeMode/redlines/autonomy/nodeMode 默认。
  const plain = planFor("batch", 2).campaign;
  assert.equal(plain.stage, "S1");
  assert.equal(plain.taskSpec.risk, "r1");
  assert.equal(plain.taskSpec.writeMode, "readOnly");
  // 预设不注入这些字段：其取值与「不传 preset 的新默认 raw 计划」逐项一致（来自契约既有默认）。
  const rawNew = buildPlan(req({ plan: { defaultsVersion: DEFAULTS_VERSION } }), units(2), CATALOG).campaign;
  assert.equal(plain.permission, rawNew.permission, "permission 不是预设注入");
  assert.equal(plain.redlines, rawNew.redlines, "redlines 不是预设注入");
  assert.equal(plain.policy.nodeMode, rawNew.policy.nodeMode, "nodeMode 不是预设注入");
  assert.deepEqual(plain.policy.autonomy, rawNew.policy.autonomy, "autonomy 不是预设注入");
  assert.equal(plain.requestSnapshot.policy.nodeMode, rawNew.requestSnapshot.policy.nodeMode);
});

// ---------------------------------------------------------------------------
// 默认值：raw 新计划对称 4 / legacy 旧默认 / dated defaultsVersion
// ---------------------------------------------------------------------------

test("W71 raw 新计划默认 capacity 四项 4 + maxParallel 4 + canary true；legacy 旧默认 4/2/2/4 + 2", () => {
  const fresh = buildPlan(req({ plan: { defaultsVersion: DEFAULTS_VERSION } }), units(3), CATALOG);
  assert.equal(fresh.ok, true, JSON.stringify(fresh.errors));
  assert.deepEqual(fresh.campaign.capacity, { execute: 4, integrate: 4, verify: 4, tool: 4 });
  assert.equal(fresh.campaign.policy.maxParallel, 4);
  assert.equal(fresh.campaign.policy.canary, true);
  assert.equal(fresh.campaign.plan.defaultsVersion, DEFAULTS_VERSION);
  assert.equal(fresh.campaign.plan.defaultsApplied.capacity.execute, `default:${DEFAULTS_VERSION}`);
  assert.equal(fresh.campaign.plan.defaultsApplied.maxParallel, `default:${DEFAULTS_VERSION}`);
  assert.equal(fresh.campaign.plan.preset, undefined);
  assert.equal(fresh.campaign.plan.verify, undefined, "未要求 verify 时不偷偷开独立验收");
  assert.equal(fresh.campaign.maxFixRounds, 0);
  assert.equal(fresh.campaign.plan.maxFixRoundsSource, `default:${DEFAULTS_VERSION}`);
  assert.deepEqual(fresh.campaign.plan.canary, { requested: true, effective: true, reason: "multi_unit" });

  const legacy = buildPlan(req(), units(3), CATALOG);
  assert.equal(legacy.ok, true, JSON.stringify(legacy.errors));
  assert.deepEqual(legacy.campaign.capacity, { execute: 4, integrate: 2, verify: 2, tool: 4 });
  assert.equal(legacy.campaign.policy.maxParallel, 2);
  assert.equal(legacy.campaign.plan.defaultsVersion, undefined);
  assert.equal(legacy.campaign.plan.canary, undefined);
  assert.equal(legacy.campaign.plan.preset, undefined);
  assert.equal(legacy.campaign.plan.maxFixRoundsSource, undefined);
  assert.equal(legacy.campaign.plan.schemaVersion, undefined);
  // 未知 defaultsVersion fail-closed（不静默降级成 legacy 或新默认）。
  const unknown = buildPlan(req({ plan: { defaultsVersion: "1999-01-01.1" } }), units(2), CATALOG);
  assert.equal(unknown.ok, false);
  assert.match(unknown.errors.join("\n"), /defaults_version_unknown/);
  assert.match(unknown.errors.join("\n"), /2026-12-18\.1/);
});

test("W71 单单元新计划 canary={requested:true,effective:false,reason:'single_unit'}；多单元显式 canary:false 仍拒", () => {
  const single = buildPlan(req({ plan: { defaultsVersion: DEFAULTS_VERSION } }), units(1), CATALOG);
  assert.equal(single.ok, true, JSON.stringify(single.errors));
  assert.deepEqual(single.campaign.plan.canary, { requested: true, effective: false, reason: "single_unit" });
  // 预设 serial + 单单元同样 effective:false。
  const serialSingle = planFor("serial", 1);
  assert.equal(serialSingle.ok, true, JSON.stringify(serialSingle.errors));
  assert.deepEqual(serialSingle.campaign.plan.canary, { requested: true, effective: false, reason: "single_unit" });
  // 多单元显式 canary:false 仍 plan_invalid（G2 canary）。
  const refused = buildPlan(req({ plan: { defaultsVersion: DEFAULTS_VERSION }, policy: { canary: false } }), units(3), CATALOG);
  assert.equal(refused.ok, false);
  assert.match(refused.errors.join("\n"), /canary/);
  // 单单元显式 canary:false 允许（无探针可关），reason=disabled_by_policy。
  const singleOff = buildPlan(req({ plan: { defaultsVersion: DEFAULTS_VERSION }, policy: { canary: false } }), units(1), CATALOG);
  assert.equal(singleOff.ok, true, JSON.stringify(singleOff.errors));
  assert.deepEqual(singleOff.campaign.plan.canary, { requested: false, effective: false, reason: "disabled_by_policy" });
});

// ---------------------------------------------------------------------------
// policy.concurrency deprecated no-op / plan.budget 严格冻结并进 revision
// ---------------------------------------------------------------------------

test("W71 policy.concurrency 保留接受但 deprecated no-op；真正调度=capacity 四项+maxParallel", () => {
  const { campaign, ok, errors } = buildPlan(req({
    plan: { defaultsVersion: DEFAULTS_VERSION },
    capacity: { execute: 2, integrate: 2, verify: 2, tool: 2 },
    policy: { concurrency: 9 },
  }), units(5), CATALOG);
  assert.equal(ok, true, JSON.stringify(errors));
  assert.equal(campaign.policy.concurrency, 9, "保留接受并记录");
  assert.equal(campaign.profile.effectiveK, 2);
  assert.equal(campaign.profile.concurrency, 2, "concurrency 不参与调度：profile.concurrency 由 effectiveK 决定");
  assert.equal(campaign.policy.maxParallel, 4, "新默认 maxParallel=4（未被 concurrency 影响）");
  // maxParallel 是真正上限：capacity 4 但 maxParallel 1 → profile.concurrency=1。
  const limited = buildPlan(req({ plan: { defaultsVersion: DEFAULTS_VERSION }, policy: { maxParallel: 1 } }), units(3), CATALOG);
  assert.equal(limited.ok, true, JSON.stringify(limited.errors));
  assert.equal(limited.campaign.profile.effectiveK, 4);
  assert.equal(limited.campaign.profile.concurrency, 1);
});

test("W71×W70-3 plan.budget 由 freezeBudget 严格校验并冻结进 revision（不透传非法/未知字段）", () => {
  const budget = { maxTotalTokens: 123456, maxWallMs: 7200000 };
  const { campaign, ok, errors } = buildPlan(req({ plan: { defaultsVersion: DEFAULTS_VERSION, budget } }), units(2), CATALOG);
  assert.equal(ok, true, JSON.stringify(errors));
  // 冻结语义：只接受 maxTotalTokens/maxWallMs 正整数，结果落 campaign.budget 与 plan.budget 审计快照。
  assert.deepEqual(campaign.plan.budget, campaign.budget);
  assert.equal(campaign.budget.source, "explicit");
  assert.equal(campaign.plan.budget.maxTotalTokens, 123456);
  assert.equal(campaign.plan.budget.maxWallMs, 7200000);
  const budgetPlan = (value) => ({ ...campaign.plan, units: [], budget: value });
  assert.notEqual(planRevisionOf(budgetPlan(budget)), planRevisionOf(budgetPlan({ ...budget, maxTotalTokens: 123457 })), "budget 纳入 revision");
  const changed = buildPlan(req({ plan: { defaultsVersion: DEFAULTS_VERSION, budget: { ...budget, maxTotalTokens: 123457 } } }), units(2), CATALOG);
  assert.equal(changed.ok, true, JSON.stringify(changed.errors));
  assert.notEqual(changed.campaign.plan.revision, campaign.plan.revision, "budget 纳入 revision");
  // 仅给一个维度：缺失维度补 freezeBudget 默认值，source 仍为 explicit。
  const partial = buildPlan(req({ plan: { defaultsVersion: DEFAULTS_VERSION, budget: { maxTotalTokens: 100 } } }), units(2), CATALOG);
  assert.equal(partial.ok, true, JSON.stringify(partial.errors));
  assert.equal(partial.campaign.plan.budget.maxTotalTokens, 100);
  assert.equal(partial.campaign.plan.budget.maxWallMs, partial.campaign.budget.maxWallMs);
  assert.equal(partial.campaign.budget.source, "explicit");
  // 非法输入全部 fail-closed（plan_invalid / G1），不得 raw 透传或落 plan.budget。
  for (const badBudget of [
    5, null, [],
    { maxTokens: 123456, maxCostUsd: 1.5, note: { nested: true } },
    { maxTotalTokens: 0 },
    { maxWallMs: -1 },
    { maxTotalTokens: 1.5 },
    { maxTotalTokens: "100" },
    { maxTotalTokens: 100, foo: 1 },
  ]) {
    const bad = buildPlan(req({ plan: { defaultsVersion: DEFAULTS_VERSION, budget: badBudget } }), units(2), CATALOG);
    assert.equal(bad.ok, false, `应拒绝 ${JSON.stringify(badBudget)}`);
    assert.match(bad.errors.join("\n"), /plan\.budget/);
    assert.equal(bad.campaign.plan.budget, undefined, "非法预算不得写入 plan.budget");
  }
});

// ---------------------------------------------------------------------------
// maxFixRounds 来源可见 + verify:false 醒目标注
// ---------------------------------------------------------------------------

test("W71 maxFixRounds 来源：preset / explicit / default / legacy 均可见，max=0 也显示", () => {
  // preset 默认 → 1，来源 preset:batch@1。
  const preset = planFor("batch", 2).campaign;
  assert.equal(preset.maxFixRounds, 1);
  assert.equal(preset.plan.maxFixRoundsSource, "preset:batch@1");
  assert.match(renderCampaign(preset), /自动修复轮次上限：1（来源：preset:batch@1（预设默认））/);
  // 显式 0 → 0，来源 explicit，回执醒目标注未独立验收/不自动修复。
  const zero = planFor("batch", 2, {}, { maxFixRounds: 0 }).campaign;
  assert.equal(zero.maxFixRounds, 0);
  assert.equal(zero.plan.maxFixRoundsSource, "explicit");
  const zeroText = renderCampaign(zero);
  assert.match(zeroText, /自动修复轮次上限：0（来源：explicit（显式）） · 不自动修复/);
  assert.match(zeroText, /⚠ 未独立验收 \/ 不自动修复/);
  // 显式 verify:false → 0，来源 explicit，回执醒目标注。
  const declined = planFor("batch", 2, {}, { verify: false }).campaign;
  assert.equal(declined.maxFixRounds, 0);
  assert.equal(declined.plan.verify, false);
  assert.equal(declined.plan.maxFixRoundsSource, "explicit");
  assert.ok(!declined.nodes.some((n) => n.kind === "verify"), "verify:false 不建验收节点");
  const declinedText = renderCampaign(declined);
  assert.match(declinedText, /未独立验收 \/ 不自动修复/);
  assert.match(declinedText, /自动修复轮次上限：0（来源：explicit（显式））/);
  // 新默认 raw + verify:true 未给 maxFixRounds → 1，来源 default:<dv>。
  const defaulted = buildPlan(req({ plan: { defaultsVersion: DEFAULTS_VERSION, verify: true } }), units(2), CATALOG).campaign;
  assert.equal(defaulted.maxFixRounds, 1);
  assert.equal(defaulted.plan.maxFixRoundsSource, `default:${DEFAULTS_VERSION}`);
  assert.match(renderCampaign(defaulted), new RegExp(`自动修复轮次上限：1（来源：default:${DEFAULTS_VERSION.replace(/\./g, "\\.")}（默认值））`));
  // 显式 2 → 2，来源 explicit。
  const two = planFor("batch", 2, {}, { maxFixRounds: 2 }).campaign;
  assert.equal(two.maxFixRounds, 2);
  assert.equal(two.plan.maxFixRoundsSource, "explicit");
  // 旧快照（无 plan 审计字段）：标 legacy 按快照/旧默认，max=0 也显示。
  const legacyText = renderCampaign({
    id: "old", objective: "旧单", status: "running", topology: "mapReduce", stage: "S1",
    plan: { units: [], revision: "pr_x" }, policy: { canary: true }, capacity: { execute: 4, integrate: 2, verify: 2, tool: 4 },
    maxFixRounds: 0, nodes: [], units: [],
  });
  assert.match(legacyText, /默认值：legacy（按快照\/旧默认）/);
  assert.match(legacyText, /首单元探针：按旧快照语义/);
  assert.match(legacyText, /自动修复轮次上限：0（来源：legacy（按快照\/旧默认）） · 不自动修复/);
});

test("W71 engine.canaryActive：plan.canary.effective 优先；旧快照无 plan.canary 走 legacy 原语义", () => {
  const engine = { canaryActive: null };
  // 用真实原型方法验证纯判定。
  const proto = Object.getPrototypeOf(makeRealEngine(withTempDir("w71-proto-").dir, makeRunner()).engine);
  const fn = proto.canaryActive;
  assert.equal(typeof fn, "function");
  assert.equal(fn.call(engine, { plan: { canary: { requested: true, effective: false, reason: "single_unit" } }, policy: { canary: true } }), false);
  assert.equal(fn.call(engine, { plan: { canary: { requested: true, effective: true, reason: "multi_unit" } }, policy: { canary: true } }), true);
  assert.equal(fn.call(engine, { plan: {}, policy: { canary: true } }), true, "旧快照无 plan.canary：按 policy.canary 原语义");
  assert.equal(fn.call(engine, { plan: {}, policy: { canary: false } }), false);
  assert.equal(fn.call(engine, { plan: { canary: { effective: "yes" } }, policy: { canary: true } }), true);
});

// ---------------------------------------------------------------------------
// runtime-info 单源 / 同步 / skill 只读状态
// ---------------------------------------------------------------------------

test("W71 runtime-info 单源：版本与捆绑 SKILL 头同步，公开任务工具不暴露旧配置面", () => {
  const root = join(process.cwd());
  const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
  assert.equal(pkg.version, RUNTIME_VERSION);
  assert.equal(RUNTIME_VERSION, "0.3.0");
  assert.equal(DEFAULTS_VERSION, "2026-12-18.1");
  assert.equal(SKILL_VERSION, "45");
  assert.equal(PLAN_SCHEMA_VERSION, 4);
  const skillText = readBundledSkill();
  assert.equal(bundledSkillPath(), join(root, "skill", "agent-cluster", "SKILL.md"));
  assert.equal(bundledSkillPath("prompt-craft"), join(root, "skill", "prompt-craft", "SKILL.md"));
  assert.match(readBundledSkill("prompt-craft"), /^name: prompt-craft$/m);
  assert.equal(parseSkillVersion(skillText), null, "现行 SKILL 不带头部版本");
  assert.match(skillText, /^# 集群治理 · 项目负责人手册$/m);
  assert.equal(/\bW\d+\b|20\d{2}-\d{2}-\d{2}|(?<![A-Za-z0-9_-])v\d+(?:[–-]v?\d+)?(?![A-Za-z0-9_])/.test(skillText), false, "SKILL 不得写工单号/日期/可见版本");
  const tools = toolsFor({ capacitySnapshot: () => ({ effectiveK: 10, inUse: 0, queued: 0 }) });
  assert.deepEqual(tools.map((tool) => tool.name), ["cluster_task"]);
  const task = byName(tools, "cluster_task");
  const params = Object.keys(task.parameters.properties);
  for (const retired of ["preset", "topology", "config", "mode", "units", "capacity", "policy"]) {
    assert.equal(params.includes(retired), false, `cluster_task 不应再暴露旧配置字段 ${retired}`);
  }
  assert.match(task.description, /负责人用 plan\/start 交办/);
  assert.match(task.description, /回执下一步见 nextAction\.text/);
  assert.match(task.description, /delivered 后由插件独立复核为 verified（非 accepted）/);
  for (const re of [/\bW\d+\b|20\d{2}-\d{2}-\d{2}|(?<![A-Za-z0-9_-])v\d+(?:[–-]v?\d+)?(?![A-Za-z0-9_])|热加载|deprecated/i]) {
    assert.equal(re.test(task.description), false, "当前工具 description 不得回灌旧流程噪声");
  }
  assert.equal(RUNTIME_CAPABILITIES.planSchemaVersion, 4);
  assert.equal(RUNTIME_CAPABILITIES.skillVersion, "45");
});

test("W71 inspectSkill 只读状态：missing/current/stale/locally_modified/other_instance；绝不写文件", () => {
  const { dir, cleanup } = withTempDir("w71-skill-");
  const home = join(dir, "home");
  const stateDir = join(dir, "state");
  try {
    const source = "# 集群治理 · 项目负责人手册（agent-cluster v10）\n";
    const paths = skillPaths({ home, stateDir });
    assert.equal(inspectSkill({ home, stateDir, instanceId: "inst-1", sourceText: source }).status, "missing");
    mkdirSync(join(home, "skills", "agent-cluster"), { recursive: true });
    mkdirSync(stateDir, { recursive: true });
    const sha = (t) => createHash("sha256").update(t, "utf8").digest("hex");
    // current：副本内容与源一致 + marker 同实例。
    writeFileSync(paths.file, source);
    writeFileSync(paths.marker, JSON.stringify({ instanceId: "inst-1", digest: sha(source) }));
    assert.equal(inspectSkill({ home, stateDir, instanceId: "inst-1", sourceText: source }).status, "current");
    // stale：同实例 marker 匹配但副本是旧版本。
    const oldText = "# 集群治理 · 项目负责人手册（agent-cluster v9）\n";
    writeFileSync(paths.file, oldText);
    writeFileSync(paths.marker, JSON.stringify({ instanceId: "inst-1", digest: sha(oldText) }));
    const stale = inspectSkill({ home, stateDir, instanceId: "inst-1", sourceText: source });
    assert.equal(stale.status, "stale");
    assert.equal(stale.installedVersion, 9);
    // locally_modified：marker 记录的 digest 与副本当前内容不一致（本地手改）。
    writeFileSync(paths.file, source + "\n本地手改\n");
    const modified = inspectSkill({ home, stateDir, instanceId: "inst-1", sourceText: source });
    assert.equal(modified.status, "locally_modified");
    // other_instance：marker 属于另一个实例。
    writeFileSync(paths.file, source);
    writeFileSync(paths.marker, JSON.stringify({ instanceId: "inst-other", digest: sha(source) }));
    assert.equal(inspectSkill({ home, stateDir, instanceId: "inst-1", sourceText: source }).status, "other_instance");
    // 全程只读：探测不创建/覆盖任何文件。
    assert.equal(readFileSync(paths.file, "utf8"), source);
    assert.equal(JSON.parse(readFileSync(paths.marker, "utf8")).instanceId, "inst-other");
    // buildRuntimeInfo：skillVersion 优先安装副本头部；缺失时回退插件携带版本。
    const info = buildRuntimeInfo({ version: "test", home, stateDir, instanceId: "inst-1", sourceText: source });
    assert.equal(info.version, "test");
    assert.equal(info.defaultsVersion, DEFAULTS_VERSION);
    assert.equal(info.skill.status, "other_instance");
    assert.equal(info.skill.installedVersion, 10);
    assert.equal(info.skills["agent-cluster"].status, "other_instance");
    assert.equal(info.skills["prompt-craft"].status, "missing");
    assert.equal(info.capabilities.planSchemaVersion, 4);
    assert.deepEqual(info.capabilities.topologies, [...TOPOLOGIES]);
    assert.deepEqual(info.capabilities.presets, { batch: 1, dag: 1, serial: 1, continuous: 1 });
    assert.ok(info.capabilities.clusterRunFields.includes("preset"));
    assert.ok(info.capabilities.policyFields.includes("concurrency"));
    const missing = buildRuntimeInfo({ version: "test", home: join(dir, "none"), stateDir: join(dir, "none-state"), instanceId: "inst-1", sourceText: source });
    assert.equal(missing.skill.status, "missing");
    assert.equal(missing.skills["agent-cluster"].status, "missing");
    assert.equal(missing.skills["prompt-craft"].status, "missing");
    assert.equal(missing.skillVersion, Number(SKILL_VERSION));
    assert.deepEqual([...SKILL_STATUSES], ["current", "stale", "locally_modified", "other_instance", "missing"]);
  } finally {
    cleanup();
  }
});

test("W71 /api/state 含只读 runtime；复用同一 runtimeInfo、不写 marker", async () => {
  const { dir, cleanup } = withTempDir("w71-runtime-");
  const home = join(dir, "home");
  const stateDir = join(dir, "state");
  try {
    mkdirSync(join(home, "skills", "agent-cluster"), { recursive: true });
    mkdirSync(stateDir, { recursive: true });
    const skillFile = join(home, "skills", "agent-cluster", "SKILL.md");
    const source = readBundledSkill();
    writeFileSync(skillFile, source);
    const runtimeInfo = () => buildRuntimeInfo({ version: RUNTIME_VERSION, home, stateDir, instanceId: "inst-1", sourceText: source });
    const stateEngine = {
      catalog: [], overrides: { models: {} }, catalogSources: [], catalogErrors: [], runner: { stats: null },
      campaigns: [], summaries: [], ledger: () => [], verifyLedger: () => ({ ok: true }), list: () => [],
      get: () => null, subscribe: () => () => {}, capacitySnapshot: () => ({ effectiveK: 10, inUse: 0, queued: 0 }),
      manuals: { list: () => [] },
    };
    const server = new PanelServer({ ctx: { get: () => null }, engine: stateEngine, config: { routePath: "/plugins/agent-cluster", stateDir: join(dir, "panel-state") }, logger: () => {}, runtimeInfo });
    const state = await server.state();
    assert.equal(state.ok, true);
    assert.equal(state.runtime.version, RUNTIME_VERSION);
    assert.equal(state.runtime.defaultsVersion, DEFAULTS_VERSION);
    assert.equal(state.runtime.skillVersion, 45);
    assert.equal(state.runtime.skill.status, "current");
    assert.equal(state.runtime.skills["agent-cluster"].status, "current");
    assert.equal(state.runtime.skills["prompt-craft"].status, "missing");
    assert.equal(existsSync(join(stateDir, "skill-owner.json")), false, "state 只读探测不得写 marker");
    assert.deepEqual(state.runtime.capabilities.presets, { batch: 1, dag: 1, serial: 1, continuous: 1 });
    // 缺省（不传 runtimeInfo）的旧构造仍能给出 runtime，不崩。
    const fallback = new PanelServer({ ctx: { get: () => null }, engine: stateEngine, config: { routePath: "/plugins/agent-cluster", stateDir: join(dir, "panel-state2") }, logger: () => {} });
    const state2 = await fallback.state();
    assert.equal(state2.runtime.version, RUNTIME_VERSION);
    assert.ok(SKILL_STATUSES.includes(state2.runtime.skill.status));
  } finally {
    cleanup();
  }
});
