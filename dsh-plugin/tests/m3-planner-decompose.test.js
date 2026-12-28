/**
 * M3 planner 拆分回归：buildPlan 迁到阶段模块后，布局/默认值/门禁/选型结果保持原行为；
 * 同时覆盖 normalizeUnitSpecs / validateDag / preflightRequest / parsePlanOutput 的边界。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { profileModel } from "../lib/catalog.js";
import { DEFAULTS_VERSION } from "../lib/runtime-info.js";
import {
  buildPlan, decomposePrompt, normalizeUnitSpecs, parsePlanOutput, preflightRequest, validateDag,
} from "../lib/planner.js";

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

function taskSpec(over = {}) {
  return {
    uncertainty: "low", coupling: "independent", writeMode: "readOnly", risk: "r1",
    oracle: "machine", duration: "oneShot", shape: "homogeneous",
    ...over,
  };
}

function request(over = {}) {
  return {
    objective: "整理三份审计结论并给出统一建议",
    workspace: { path: "/tmp/agent-cluster-test-ws", title: "test-ws", sessionId: "sess-root" },
    owner: { sessionId: "sess-root", name: "lead" },
    singleInterface: { sessionId: "sess-root" },
    stage: "S1",
    taskSpec: taskSpec(),
    capacity: { execute: 4, integrate: 2, verify: 2, tool: 4 },
    policy: { nodeMode: "subagent", maxParallel: 2 },
    ...over,
  };
}

const UNITS = [
  { title: "结论一", prompt: "读 a.md 给结论" },
  { title: "结论二", prompt: "读 b.md 给结论" },
];

test("buildPlan：验证+集成计划按原顺序铺节点、选型并生成 plan revision", () => {
  const { campaign, ok, errors } = buildPlan(
    request({ plan: { verify: true, integrate: { prompt: "合并三份审计结论并对齐口径" } } }),
    UNITS,
    CATALOG,
  );
  assert.deepEqual(errors, []);
  assert.equal(ok, true);
  assert.equal(campaign.status, "planned");
  assert.equal(campaign.topology, "deterministic");
  assert.deepEqual(campaign.nodes.map((n) => n.id), ["u1", "u2", "integrate", "verify"]);
  const [u1, u2, integrate, verify] = campaign.nodes;
  assert.deepEqual(integrate.deps, ["u1", "u2"]);
  assert.deepEqual(verify.deps, ["integrate"]);
  assert.deepEqual(verify.verifies, ["u1", "u2"]);
  assert.equal(campaign.units.length, 2);
  assert.equal(campaign.units[0].id, "u1");
  assert.equal(campaign.units[0].status, "pending");
  for (const node of campaign.nodes) {
    assert.ok(node.model && node.model.model, `${node.id} 必须固化模型`);
    assert.ok(node.model.family);
    assert.ok(node.modelReason.length > 0);
    assert.ok(node.prompt.includes(campaign.objective));
  }
  assert.notEqual(u1.model.family, u2.model.family);
  assert.equal(campaign.profile.concurrency, 2);
  assert.equal(campaign.gates.G0.ok, true);
  assert.equal(campaign.gates.G1.ok, true);
  assert.equal(campaign.gates.G2.ok, true);
  assert.equal(campaign.verification.mode, "independent");
  assert.equal(campaign.verification.decidedBy, "lead");
  assert.equal(typeof campaign.plan.revision, "string");
  assert.ok(campaign.plan.revision.startsWith("pr_"));
  assert.equal(campaign.planRevision, campaign.plan.revision);
  assert.equal(campaign.plan.order.join(","), "u1,u2");
  assert.equal(campaign.mission.complete, false);
});

test("buildPlan：verify / maxFixRounds 规则与验收归属保持原语义", () => {
  const independent = buildPlan(request({ plan: { verify: true } }), UNITS, CATALOG);
  assert.equal(independent.ok, true);
  assert.equal(independent.campaign.maxFixRounds, 1);
  assert.ok(independent.campaign.nodes.some((n) => n.kind === "verify"));

  const unspecified = buildPlan(request({ plan: {} }), UNITS, CATALOG);
  assert.equal(unspecified.ok, true);
  assert.equal(unspecified.campaign.maxFixRounds, 0);
  assert.equal(unspecified.campaign.verification.mode, "unspecified");
  assert.equal(unspecified.campaign.nodes.some((n) => n.kind === "verify"), false);
  assert.equal(unspecified.campaign.plan.maxFixRoundsSource, undefined);

  const declined = buildPlan(request({ plan: { verify: false } }), UNITS, CATALOG);
  assert.equal(declined.ok, true);
  assert.equal(declined.campaign.verification.mode, "lead-self");
  assert.equal(declined.campaign.maxFixRounds, 0);

  const conflict = buildPlan(request({ plan: { verify: false, maxFixRounds: 2 } }), UNITS, CATALOG);
  assert.equal(conflict.ok, false);
  assert.ok(conflict.errors.some((e) => e.includes("需要独立验收")));

  const outOfRange = buildPlan(request({ plan: { maxFixRounds: 9 } }), UNITS, CATALOG);
  assert.equal(outOfRange.ok, false);
  assert.ok(outOfRange.errors.some((e) => e.includes("0..3 的整数")));

  const zeroFix = buildPlan(request({ plan: { verify: true, maxFixRounds: 0 } }), UNITS, CATALOG);
  assert.equal(zeroFix.ok, true);
  assert.equal(zeroFix.campaign.maxFixRounds, 0);
});

test("buildPlan：写任务风险/写模式/自主模式的 fail-closed 错误仍进入 blocked", () => {
  const missingRisk = buildPlan(
    request({ taskSpec: taskSpec({ writeMode: "partitioned", risk: undefined }) }),
    [{ title: "写代码", prompt: "写 a.js", writeScope: "src/a.js" }],
    CATALOG,
  );
  assert.equal(missingRisk.ok, false);
  assert.equal(missingRisk.campaign.status, "blocked");
  assert.ok(missingRisk.errors.some((e) => e.includes("缺少 risk")));

  const readonlyDefault = buildPlan(
    request({ taskSpec: taskSpec({ writeMode: "readOnly", risk: undefined }) }),
    UNITS,
    CATALOG,
  );
  assert.equal(readonlyDefault.ok, true);
  assert.equal(readonlyDefault.campaign.taskSpec.risk, "r1");
  assert.equal(readonlyDefault.campaign.taskSpec.riskSource, "default-readonly");

  const writeModeMissing = request({ taskSpec: taskSpec({ writeMode: undefined }) });
  const noWriteMode = buildPlan(writeModeMissing, [{ title: "写代码", prompt: "写 a.js", writeScope: "src/a.js" }], CATALOG);
  assert.equal(noWriteMode.ok, false);
  assert.ok(noWriteMode.errors.some((e) => e.includes("write_mode_required")));

  const badAutonomy = buildPlan(request({ autonomy: "totally-auto" }), UNITS, CATALOG);
  assert.equal(badAutonomy.ok, false);
  assert.ok(badAutonomy.errors.some((e) => e.includes("unknown autonomy")));
  assert.equal(badAutonomy.campaign.autonomy, "auto");
});

test("buildPlan：拓扑/耦合冲突、defaultsVersion 校验、新默认 canary 门禁", () => {
  const conflict = buildPlan(
    request({ plan: { topology: "dynamicDAG" }, taskSpec: taskSpec({ coupling: "producerConsumer" }) }),
    UNITS,
    CATALOG,
  );
  assert.equal(conflict.ok, false);
  assert.ok(conflict.errors.some((e) => e.includes("冲突")));

  const unknownVersion = buildPlan(request({ plan: { defaultsVersion: "not-a-version" } }), UNITS, CATALOG);
  assert.equal(unknownVersion.ok, false);
  assert.ok(unknownVersion.errors.some((e) => e.includes("defaults_version_unknown")));

  const newDefaults = buildPlan(
    request({
      capacity: { execute: 4, integrate: 4, verify: 4, tool: 4 },
      policy: { nodeMode: "subagent", maxParallel: 4, canary: true },
      taskSpec: taskSpec({ coupling: "independent" }),
      plan: { defaultsVersion: DEFAULTS_VERSION, verify: true, topology: "deterministic" },
    }),
    UNITS,
    CATALOG,
  );
  assert.equal(newDefaults.ok, true);
  assert.equal(newDefaults.campaign.plan.defaultsVersion, DEFAULTS_VERSION);
  assert.equal(newDefaults.campaign.plan.schemaVersion, 4);
  assert.equal(newDefaults.campaign.plan.canary.requested, true);
  assert.equal(newDefaults.campaign.plan.canary.effective, true);
  assert.equal(newDefaults.campaign.plan.canary.reason, "multi_unit");
  assert.equal(newDefaults.campaign.plan.defaultsApplied.topology, "explicit");
  assert.equal(newDefaults.campaign.plan.defaultsApplied.capacity.execute, "explicit");

  const canaryBlocked = buildPlan(
    request({
      plan: { defaultsVersion: DEFAULTS_VERSION, topology: "deterministic" },
      capacity: { execute: 4, integrate: 4, verify: 4, tool: 4 },
      policy: { nodeMode: "subagent", maxParallel: 4, canary: false },
    }),
    UNITS,
    CATALOG,
  );
  assert.equal(canaryBlocked.ok, false);
  assert.equal(canaryBlocked.campaign.gates.G2.ok, false);
  assert.equal(canaryBlocked.campaign.plan.canary.reason, "disabled_by_policy");
});

test("normalizeUnitSpecs / validateDag：单元归一与 DAG 错误口径保持", () => {
  const normalized = normalizeUnitSpecs([
    { title: "A", prompt: "p", writeScope: "src/a", dependsOn: [1], capabilities: ["coding"], role: "lead", teamSize: 2 },
    { title: "B", prompt: "p2", dependsOn: ["u1"], permission: "readonly", model: "p/m" },
  ]);
  assert.equal(normalized.ok, true);
  assert.deepEqual(normalized.units.map((u) => u.id), ["u1", "u2"]);
  assert.deepEqual(normalized.units[0].writeScope, "src/a");
  assert.deepEqual(normalized.units[0].writeScopePaths, ["src/a"]);
  assert.equal(normalized.units[0].role, "lead");
  assert.equal(normalized.units[0].teamSize, 2);
  assert.deepEqual(normalized.units[0].dependsOn, ["u2"]);
  assert.equal(normalized.units[1].role, null);
  assert.equal(normalized.units[1].permission, "readonly");
  assert.equal(normalized.units[1].model, "p/m");

  const bad = normalizeUnitSpecs([
    { title: "", prompt: "", writeScope: 5, capabilities: ["nope"], risk: "r9", reversible: "yes", permission: "root", dependsOn: [9], role: "boss", teamSize: 2, nodeMode: "subagent" },
  ]);
  assert.equal(bad.ok, false);
  for (const needle of ["title", "writeScope", "未知能力", "未知风险", "reversible", "未知权限", "dependsOn", "role", "teamSize", "nodeMode"]) {
    assert.ok(bad.errors.some((e) => e.includes(needle)), `缺少 ${needle} 校验错误`);
  }
  assert.ok(bad.notes.some((e) => e.includes("prompt 为空")));

  const cycle = validateDag([
    { id: "a", dependsOn: ["b"] },
    { id: "b", dependsOn: ["a"] },
  ]);
  assert.equal(cycle.ok, false);
  assert.ok(cycle.errors.some((e) => e.includes("检测到依赖环")));
  assert.deepEqual(cycle.cycles[0].slice(0, 2), ["a", "b"]);

  const duplicate = validateDag([{ id: "a" }, { id: "a" }]);
  assert.equal(duplicate.ok, false);
  assert.ok(duplicate.errors.some((e) => e.includes("DAG 单元 id 重复")));

  const selfDep = validateDag([{ id: "a", dependsOn: ["a"] }]);
  assert.equal(selfDep.ok, false);
  assert.ok(selfDep.errors.some((e) => e.includes("不能依赖自己")));

  const okDag = validateDag([{ id: "a" }, { id: "b", dependsOn: ["a"] }, { id: "c", dependsOn: ["a"] }]);
  assert.equal(okDag.ok, true);
  assert.equal(okDag.independentUnits, 2);
  assert.deepEqual(okDag.order, ["a", "b", "c"]);
});

test("preflightRequest / parsePlanOutput / decomposePrompt：前置校验与解析边界", () => {
  const preflight = preflightRequest({});
  assert.equal(preflight.ok, false);
  for (const needle of ["objective", "workspace", "singleInterface"]) {
    assert.ok(preflight.errors.some((e) => e.includes(needle)), `preflight 缺少 ${needle}`);
  }
  assert.ok(preflight.notes.includes("未指定 stage：按 S1（只读影子）处理"));

  const badUnits = preflightRequest({
    objective: "o",
    workspace: { path: "/ws" },
    singleInterface: { sessionId: "s" },
    plan: { units: [{ title: "", prompt: "" }] },
  });
  assert.equal(badUnits.ok, false);
  assert.ok(badUnits.errors.some((e) => e.includes("title")));
  assert.ok(badUnits.notes.some((e) => e.includes("prompt")));

  const parsedBad = parsePlanOutput(JSON.stringify({
    topology: "single",
    units: [{ title: "u1", prompt: "p", dependsOn: [9] }, { title: "u2", prompt: "p", dependsOn: ["u1"] }],
  }));
  assert.equal(parsedBad.ok, false);
  assert.ok(parsedBad.errors.some((e) => e.includes("越界")));
  const parsedOk = parsePlanOutput(JSON.stringify({
    topology: "single",
    units: [{ title: " u1 ", prompt: "p", dependsOn: [], capabilities: ["coding", "bogus"] }],
    integrate: "合并",
  }));
  assert.equal(parsedOk.ok, true);
  assert.equal(parsedOk.units[0].title, "u1");
  assert.deepEqual(parsedOk.units[0].capabilities, ["coding"]);
  assert.deepEqual(parsedOk.integrate, { prompt: "合并" });
  assert.equal(parsePlanOutput("not json").ok, false);

  const prompt = decomposePrompt({ objective: "目标X", doneWhen: "完成Y" });
  assert.match(prompt, /目标X/);
  assert.match(prompt, /完成Y/);
  assert.match(prompt, /dynamicDAG/);
});
