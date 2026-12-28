/**
 * engine-topology.test.js — 决策归属：判断归 Agent，机制归代码
 * （docs/specs/proposed/0005-session-as-supervisor.md §9）。
 *
 * 覆盖：
 * 1. planner 返回合法 topology（mapReduce + 2 独立单元）→ 采用 Agent 决策，campaign.plan.topologyDecidedBy="agent"，
 *    账本 campaign.planned 带 topologyDecidedBy；模型未指定时 node.modelSource="catalog"；
 * 2. planner 返回 topology=single 但 2 个单元 → blocked，errors 指明 topology 不一致，不静默换规则拓扑；
 * 3. planner 返回非法枚举 topology → blocked，errors 指明 topology 非法；
 * 4. 未表态（显式 plan 无 topology / planner 不给 topology / auto=false）→ 规则兜底，topologyDecidedBy="rule"；
 * 5. 单元指定不可用 model（不在目录 / 角色不允许）→ blocked，errors 指明模型不可用，不静默换模型；
 * 6. 单元/plan 显式指定可用 model → 采用 Agent 选择，node.modelSource="agent"（不走 catalog 打分）；
 * 7. attachRuntime 对 Agent 指定模型做二道校验，不可用即抛错（fail-closed）；
 * 8. Agent 显式拓扑与 r3/continuous 风险门冲突 → validateProfile 报错而不静默改判，未表态时规则兜底仍强制。
 */
import assert from "node:assert/strict";
import test from "node:test";
import { buildProfile, topologyFor } from "../lib/contracts.js";
import {
  MODEL_CATALOG,
  baseRequest,
  jsonBlock,
  makeEngine,
  makeRunner,
  settle,
  withTempDir,
} from "./fake-runner.mjs";

/** 没有显式 units 的请求：真正走 planner 会话拆解。 */
function decomposeRequest(over = {}) {
  return baseRequest({ plan: {}, ...over });
}

/** 包装共享假执行器：planner 节点由回调决定，其余节点仍走默认行为。 */
function plannerRunner(planner) {
  const base = makeRunner();
  const calls = [];
  return {
    calls,
    steerCalls: base.steerCalls,
    release: () => base.release(),
    steerNode: (sessionId, text) => base.steerNode(sessionId, text),
    async execute(args) {
      calls.push(args.node?.id ?? null);
      if (args.node?.id === "planner") return planner(args);
      return base.execute(args);
    },
  };
}

/** planner 会话回一段带 JSON 代码块的答复。 */
function plannerReply(plan) {
  return () => ({
    status: "completed",
    sessionId: "sess-planner",
    text: `计划：\n${jsonBlock(plan)}`,
    tokens: { input: 3, output: 2 },
  });
}

const TWO_UNITS = [
  { title: "结论一", prompt: "读 a 给结论" },
  { title: "结论二", prompt: "读 b 给结论" },
];

test("engine-topology: planner 给 topology=mapReduce + 2 独立单元 → 采用 Agent 决策并记 decidedBy=agent", async () => {
  const { dir, cleanup } = withTempDir("agent-cluster-topology-agent-");
  try {
    const runner = plannerRunner(plannerReply({
      summary: "两个独立结论并行",
      topology: "mapReduce",
      units: TWO_UNITS,
    }));
    const { engine } = makeEngine(dir, runner);
    await engine.init();
    // lead 显式要集成 + 独立验收：多单元 mapReduce 的集成/验收节点不再由 planner 自动补。
    const result = await engine.startCampaign(decomposeRequest({
      plan: { verify: true, integrate: { prompt: "汇总两个独立结论，核对交叉一致性" } },
    }));

    assert.equal(result.ok, true, JSON.stringify(result.errors));
    const campaign = result.campaign;
    // baseRequest 的规则表会给出 deterministic；Agent 的 mapReduce 必须优先。
    assert.equal(campaign.topology, "mapReduce");
    assert.equal(campaign.profile.topology, "mapReduce");
    assert.equal(campaign.plan.topologyDecidedBy, "agent");
    assert.equal(campaign.plan.topologySource, "agent");
    assert.ok(campaign.nodes.some((node) => node.kind === "integrate"), "mapReduce 多单元应铺集成节点");
    assert.equal(
      campaign.notes.some((note) => note.includes("按规则取")),
      false,
      "不能再出现「规划者建议 X，按规则取 Y」的覆盖记录",
    );
    for (const node of campaign.nodes.filter((n) => n.kind === "unit")) {
      assert.equal(node.modelSource, "catalog", "Agent 未指定模型时保留 catalog 打分兜底并记来源");
      assert.ok(node.model && node.model.provider, "catalog 兜底仍要选出模型");
    }

    const planned = engine.ledger(campaign.id).find((entry) => entry.kind === "campaign.planned");
    assert.ok(planned, "要写 campaign.planned 账本事件");
    assert.equal(planned.payload.topology, "mapReduce");
    assert.equal(planned.payload.topologyDecidedBy, "agent");

    const final = await settle(engine, campaign.id);
    assert.equal(final.status, "completed");
    assert.equal(final.plan.topologyDecidedBy, "agent", "运行结束后记账字段仍在");
    assert.equal(runner.calls.filter((id) => id === "planner").length, 1);
  } finally {
    cleanup();
  }
});

test("engine-topology: planner 返回 topology=single 但 2 个单元 → blocked，errors 含 topology 不一致", async () => {
  const { dir, cleanup } = withTempDir("agent-cluster-topology-inconsistent-");
  try {
    const runner = plannerRunner(plannerReply({
      summary: "自相矛盾的计划",
      topology: "single",
      units: TWO_UNITS,
    }));
    const { engine } = makeEngine(dir, runner);
    await engine.init();
    const result = await engine.startCampaign(decomposeRequest());

    assert.equal(result.ok, false);
    const campaign = result.campaign;
    assert.equal(campaign.status, "blocked");
    assert.equal(campaign.topology, "single", "不得静默换成规则拓扑");
    assert.equal(campaign.plan.topologyDecidedBy, "agent", "Agent 表态被拒也记 agent，代码不改判");
    assert.ok(
      result.errors.some((e) => e.includes("topology") && e.includes("不一致")),
      `errors 要指明 topology 与单元不一致：${JSON.stringify(result.errors)}`,
    );
    const blocked = engine.ledger(campaign.id).find((entry) => entry.kind === "campaign.blocked");
    assert.ok(blocked, "被拒的计划要写 campaign.blocked 账本事件");
    assert.equal(blocked.payload.topology, "single");
    assert.equal(blocked.payload.topologyDecidedBy, "agent");
    assert.deepEqual(runner.calls, ["planner"], "blocked 后不得派发任何执行节点");
  } finally {
    cleanup();
  }
});

test("engine-topology: planner 返回非法枚举 topology → blocked，errors 含 topology 非法", async () => {
  const { dir, cleanup } = withTempDir("agent-cluster-topology-invalid-");
  try {
    const runner = plannerRunner(plannerReply({
      summary: "非法构型",
      topology: "quantumMaze",
      units: TWO_UNITS,
    }));
    const { engine } = makeEngine(dir, runner);
    await engine.init();
    const result = await engine.startCampaign(decomposeRequest());

    assert.equal(result.ok, false);
    assert.equal(result.campaign.status, "blocked");
    assert.equal(result.campaign.plan.topologyDecidedBy, "agent");
    assert.ok(
      result.errors.some((e) => e.includes("topology") && e.includes("非法")),
      `errors 要指明 topology 非法：${JSON.stringify(result.errors)}`,
    );
    assert.deepEqual(runner.calls, ["planner"], "blocked 后不得派发任何执行节点");
  } finally {
    cleanup();
  }
});

test("engine-topology: 显式 plan 不给 topology → 规则兜底并记 decidedBy=rule", async () => {
  const { dir, cleanup } = withTempDir("agent-cluster-topology-rule-explicit-");
  try {
    const runner = plannerRunner(() => { throw new Error("显式 plan 不应起 planner 会话"); });
    const { engine } = makeEngine(dir, runner);
    await engine.init();
    const request = baseRequest();
    request.plan.verify = true; // lead 显式要独立验收，收口才可能 completed
    const result = await engine.startCampaign(request);

    assert.equal(result.ok, true, JSON.stringify(result.errors));
    const campaign = result.campaign;
    assert.equal(campaign.topology, "deterministic", "规则表对 r1 低不确定任务给 deterministic");
    assert.equal(campaign.plan.topologyDecidedBy, "rule");
    assert.equal(campaign.plan.topologySource, "rule");
    assert.equal(campaign.profile.topology, "deterministic");
    for (const node of campaign.nodes.filter((n) => n.kind === "unit")) {
      assert.equal(node.modelSource, "catalog");
    }
    const planned = engine.ledger(campaign.id).find((entry) => entry.kind === "campaign.planned");
    assert.ok(planned);
    assert.equal(planned.payload.topologyDecidedBy, "rule");
    assert.deepEqual(runner.calls, [], "显式 plan 不调用 planner");
    const final = await settle(engine, campaign.id);
    assert.equal(final.status, "completed");
  } finally {
    cleanup();
  }
});

test("engine-topology: planner 不给 topology → 规则兜底，不因缺字段失败", async () => {
  const { dir, cleanup } = withTempDir("agent-cluster-topology-rule-planner-");
  try {
    const runner = plannerRunner(plannerReply({
      summary: "没表态构型",
      units: TWO_UNITS,
    }));
    const { engine } = makeEngine(dir, runner);
    await engine.init();
    const result = await engine.startCampaign(decomposeRequest({ plan: { verify: true } }));

    assert.equal(result.ok, true, JSON.stringify(result.errors));
    assert.equal(result.campaign.decomposition.source, "agent");
    assert.equal(result.campaign.topology, "deterministic");
    assert.equal(result.campaign.plan.topologyDecidedBy, "rule");
    assert.equal(result.campaign.plan.topologySource, "rule");
    const planned = engine.ledger(result.campaign.id).find((entry) => entry.kind === "campaign.planned");
    assert.equal(planned.payload.topologyDecidedBy, "rule");
    const final = await settle(engine, result.campaign.id);
    assert.equal(final.status, "completed");
  } finally {
    cleanup();
  }
});

test("engine-topology: auto=false 不跑 planner → 规则兜底并记 decidedBy=rule", async () => {
  const { dir, cleanup } = withTempDir("agent-cluster-topology-rule-single-");
  try {
    const runner = plannerRunner(() => { throw new Error("auto=false 不应起 planner 会话"); });
    const { engine } = makeEngine(dir, runner);
    await engine.init();
    const request = baseRequest({ plan: { auto: false, verify: true } });
    const result = await engine.startCampaign(request);

    assert.equal(result.ok, true, JSON.stringify(result.errors));
    assert.equal(result.campaign.decomposition.source, "single");
    // auto=false 时引擎走单单元路径，Agent 没有表态 topology：仍由规则表兜底（不改规则表既有输出）。
    assert.equal(result.campaign.topology, topologyFor(request.taskSpec));
    assert.equal(result.campaign.plan.topologyDecidedBy, "rule");
    assert.deepEqual(runner.calls, []);
    const final = await settle(engine, result.campaign.id);
    assert.equal(final.status, "completed");
  } finally {
    cleanup();
  }
});

test("engine-topology: 单元指定不在目录的 model → blocked，errors 含模型不可用，不静默换模型", async () => {
  const { dir, cleanup } = withTempDir("agent-cluster-topology-model-missing-");
  try {
    const runner = plannerRunner(plannerReply({
      summary: "指定了不存在的模型",
      topology: "mapReduce",
      units: [
        { ...TWO_UNITS[0], model: "ghost/no-such-model" },
        TWO_UNITS[1],
      ],
    }));
    const { engine } = makeEngine(dir, runner);
    await engine.init();
    const result = await engine.startCampaign(decomposeRequest());

    assert.equal(result.ok, false);
    const campaign = result.campaign;
    assert.equal(campaign.status, "blocked");
    assert.equal(campaign.topology, "mapReduce", "拓扑决策仍按 Agent 的合法输入");
    assert.equal(campaign.plan.topologyDecidedBy, "agent");
    const unit1 = campaign.nodes.find((node) => node.id === "u1");
    assert.equal(unit1.model, null, "不可用就是不可用：不能静默换 catalog 选出的模型");
    assert.ok(
      result.errors.some((e) => e.includes("模型不可用") && e.includes("ghost/no-such-model")),
      `errors 要指明模型不可用：${JSON.stringify(result.errors)}`,
    );
    const unit2 = campaign.nodes.find((node) => node.id === "u2");
    assert.equal(unit2.modelSource, "catalog", "未指定模型的单元仍走 catalog 兜底");
    assert.ok(unit2.model && unit2.model.provider, "兄弟单元的 catalog 兜底不受影响");
    const blocked = engine.ledger(campaign.id).find((entry) => entry.kind === "campaign.blocked");
    assert.ok(blocked);
    assert.equal(blocked.payload.topologyDecidedBy, "agent");
    assert.deepEqual(runner.calls, ["planner"], "blocked 后不得派发任何执行节点");
  } finally {
    cleanup();
  }
});

test("engine-topology: 单元指定 model 角色不被允许 → blocked，errors 含模型不可用", async () => {
  const { dir, cleanup } = withTempDir("agent-cluster-topology-model-role-");
  try {
    const runner = plannerRunner(plannerReply({
      summary: "把 verify 专用模型写给 unit",
      topology: "mapReduce",
      units: [
        { ...TWO_UNITS[0], model: "minimax/minimax-m4" },
        TWO_UNITS[1],
      ],
    }));
    const roleCatalog = MODEL_CATALOG.map((item) => (
      item.model === "minimax-m4" ? { ...item, roles: ["verify"] } : item
    ));
    const { engine } = makeEngine(dir, runner, { modelCatalog: roleCatalog });
    await engine.init();
    const result = await engine.startCampaign(decomposeRequest());

    assert.equal(result.ok, false);
    assert.equal(result.campaign.status, "blocked");
    assert.equal(result.campaign.nodes.find((node) => node.id === "u1").model, null);
    assert.ok(
      result.errors.some((e) => e.includes("模型不可用") && e.includes("角色")),
      `errors 要指明模型角色不被允许：${JSON.stringify(result.errors)}`,
    );
    assert.deepEqual(runner.calls, ["planner"]);
  } finally {
    cleanup();
  }
});

test("engine-topology: 单元显式指定可用 model → 采用 Agent 选择，modelSource=agent", async () => {
  const { dir, cleanup } = withTempDir("agent-cluster-topology-model-agent-");
  try {
    const runner = plannerRunner(plannerReply({
      summary: "优先用便宜快速的模型",
      topology: "mapReduce",
      units: [
        { ...TWO_UNITS[0], model: { provider: "minimax", model: "minimax-m4" } },
        { ...TWO_UNITS[1], model: "deepseek-official/deepseek-v4.1-flash" },
      ],
    }));
    const { engine } = makeEngine(dir, runner);
    await engine.init();
    const result = await engine.startCampaign(decomposeRequest({ plan: { verify: true } }));

    assert.equal(result.ok, true, JSON.stringify(result.errors));
    const campaign = result.campaign;
    const unit1 = campaign.nodes.find((node) => node.id === "u1");
    const unit2 = campaign.nodes.find((node) => node.id === "u2");
    // 默认 catalog 打分会偏向高 tier 的 kimi-k3；这里必须是 Agent 指定的模型。
    assert.equal(unit1.model.provider, "minimax");
    assert.equal(unit1.model.model, "minimax-m4");
    assert.equal(unit1.modelSource, "agent");
    assert.match(unit1.modelReason, /Agent 显式指定/);
    assert.equal(unit2.model.provider, "deepseek-official");
    assert.equal(unit2.model.model, "deepseek-v4.1-flash");
    assert.equal(unit2.modelSource, "agent");
    const verifier = campaign.nodes.find((node) => node.kind === "verify");
    assert.equal(verifier.modelSource, "catalog", "验收节点仍由机制选型（保证独立性）");
    const final = await settle(engine, campaign.id);
    assert.equal(final.status, "completed");
    assert.equal(final.nodes.find((node) => node.id === "u1").model.model, "minimax-m4", "运行后仍用 Agent 指定的模型");
  } finally {
    cleanup();
  }
});

test("engine-topology: plan.model 作为单元默认模型（unit.model 优先），来源记 agent", async () => {
  const { dir, cleanup } = withTempDir("agent-cluster-topology-plan-model-");
  try {
    const runner = plannerRunner(() => { throw new Error("显式 plan 不应起 planner 会话"); });
    const { engine } = makeEngine(dir, runner);
    await engine.init();
    const result = await engine.startCampaign(baseRequest({
      plan: {
        model: "minimax/minimax-m4",
        verify: true,
        units: [
          { title: "结论一", prompt: "读 a 给结论" },
          { title: "结论二", prompt: "读 b 给结论", model: "deepseek-official/deepseek-v4.1-flash" },
        ],
      },
    }));

    assert.equal(result.ok, true, JSON.stringify(result.errors));
    const campaign = result.campaign;
    assert.equal(campaign.plan.topologyDecidedBy, "rule", "只表态 model 不代表表态 topology");
    const unit1 = campaign.nodes.find((node) => node.id === "u1");
    const unit2 = campaign.nodes.find((node) => node.id === "u2");
    assert.equal(unit1.model.provider, "minimax");
    assert.equal(unit1.model.model, "minimax-m4", "plan.model 是单元默认");
    assert.equal(unit1.modelSource, "agent");
    assert.equal(unit2.model.provider, "deepseek-official");
    assert.equal(unit2.model.model, "deepseek-v4.1-flash", "unit.model 优先于 plan.model");
    assert.equal(unit2.modelSource, "agent");
    const final = await settle(engine, campaign.id);
    assert.equal(final.status, "completed");
  } finally {
    cleanup();
  }
});

test("engine-topology: plan.model 不可用 → blocked，errors 含模型不可用", async () => {
  const { dir, cleanup } = withTempDir("agent-cluster-topology-plan-model-bad-");
  try {
    const runner = plannerRunner(() => { throw new Error("显式 plan 不应起 planner 会话"); });
    const { engine } = makeEngine(dir, runner);
    await engine.init();
    const result = await engine.startCampaign(baseRequest({
      plan: { model: "ghost/plan-default", units: TWO_UNITS },
    }));

    assert.equal(result.ok, false);
    assert.equal(result.campaign.status, "blocked");
    assert.equal(result.campaign.plan.topologyDecidedBy, "rule");
    assert.ok(
      result.errors.some((e) => e.includes("模型不可用") && e.includes("ghost/plan-default")),
      `errors 要指明模型不可用：${JSON.stringify(result.errors)}`,
    );
    for (const node of result.campaign.nodes.filter((n) => n.kind === "unit")) {
      assert.equal(node.model, null, "不可用的 plan.model 不得被 catalog 静默替换");
    }
    assert.deepEqual(runner.calls, []);
  } finally {
    cleanup();
  }
});

test("engine-topology: Agent 显式拓扑与 r3/continuous 风险门冲突 → 报错而不静默改判；未表态时规则仍兜底", () => {
  const r3spec = { ...baseRequest().taskSpec, risk: "r3", reversible: false };
  const r3Result = buildProfile(r3spec, { maxParallel: 1 }, { topology: "mapReduce" });
  assert.equal(r3Result.profile.topology, "mapReduce", "Agent 显式给的拓扑原样保留，供报错与记账");
  assert.equal(r3Result.ok, false);
  assert.ok(
    r3Result.errors.some((e) => e.includes("r3 requires serialWorkflow")),
    "r3 风险门拒绝非串行拓扑",
  );
  assert.equal(r3Result.profile.approval, "human", "风险门的审批要求仍由代码强制");
  assert.equal(r3Result.profile.concurrency, 1, "r3 并发仍由代码强制为 1");
  const continuousSpec = { ...baseRequest().taskSpec, duration: "continuous" };
  const continuousResult = buildProfile(continuousSpec, { maxParallel: 2 }, { topology: "mapReduce" });
  assert.equal(continuousResult.profile.topology, "mapReduce");
  assert.equal(continuousResult.ok, false);
  assert.ok(
    continuousResult.errors.some((e) => e.includes("continuous normal risk should use eventDriven")),
    "continuous 风险门拒绝非 eventDriven 拓扑",
  );
  // 未表态（plan 无 topology）→ 规则兜底仍按既有风险门强制，兼容旧行为。
  assert.equal(buildProfile(r3spec, { maxParallel: 1 }, {}).profile.topology, "serialWorkflow");
  assert.equal(buildProfile(continuousSpec, { maxParallel: 2 }, {}).profile.topology, "eventDriven");
  assert.equal(buildProfile(r3spec, { maxParallel: 1 }, { topology: "" }).profile.topology, "serialWorkflow", "空串视为未表态");
});

test("engine-topology: attachRuntime 对 Agent 指定模型做二道校验——不可用即抛错（fail-closed）", () => {
  const { dir, cleanup } = withTempDir("agent-cluster-topology-runtime-");
  try {
    const { engine } = makeEngine(dir, makeRunner());
    engine.catalog = [
      { provider: "moonshot", model: "kimi-k3", available: false, roles: null, family: "moonshot" },
      { provider: "minimax", model: "minimax-m4", available: true, roles: ["verify"], family: "minimax" },
    ];
    assert.throws(
      () => engine.attachRuntime({ nodes: [{ id: "u1", kind: "unit", modelSource: "agent", model: { provider: "moonshot", model: "kimi-k3" } }] }),
      /模型不可用/,
    );
    assert.throws(
      () => engine.attachRuntime({ nodes: [{ id: "u2", kind: "unit", modelSource: "agent", model: { provider: "minimax", model: "minimax-m4" } }] }),
      /模型不可用/,
    );
  } finally {
    cleanup();
  }
});
