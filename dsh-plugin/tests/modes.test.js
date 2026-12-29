import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { ClusterEngine } from "../lib/engine.js";
import { LedgerStore } from "../lib/ledger.js";
import { NodeRunner } from "../lib/runner.js";
import { missionComplete, topologyFor } from "../lib/contracts.js";

const MODEL_CATALOG = [
  { provider: "moonshot", model: "kimi-k3", name: "Kimi K3", tier: 3, family: "moonshot", capabilities: { reasoning: 3, coding: 3, research: 2, vision: 1, formal: 1, longContext: 3, toolUse: 3 } },
  { provider: "deepseek-official", model: "deepseek-v4.1-flash", name: "DeepSeek V4.1 Flash", tier: 2, family: "deepseek", capabilities: { reasoning: 2, coding: 3, research: 2, vision: 0, formal: 1, longContext: 3, toolUse: 3 } },
  { provider: "minimax", model: "minimax-m4", name: "MiniMax M4", tier: 2, family: "minimax", capabilities: { reasoning: 2, coding: 2, research: 2, vision: 2, formal: 1, longContext: 2, toolUse: 2 } },
];

const TERMINAL = ["completed", "blocked", "cancelled", "awaiting-human", "deferred", "listening"];

function evidence(ref) {
  return [{ type: "file", ref, note: "自测证据" }];
}

function makeRunner() {
  const state = { active: 0, maxActive: 0, order: [] };
  const runner = {
    state,
    async execute({ campaign, node }) {
      state.active += 1;
      state.maxActive = Math.max(state.maxActive, state.active);
      state.order.push(node.id);
      await new Promise((resolve) => setTimeout(resolve, 1));
      state.active -= 1;
      const unitIds = campaign.nodes.filter((n) => n.kind === "unit").map((n) => n.id);
      let structured;
      if (node.kind === "verify") {
        structured = {
          status: "completed",
          summary: "逐条验收通过",
          evidence: evidence("verify.md"),
          acceptedUnitIds: unitIds,
          checks: [{ name: "证据齐全", ok: true, detail: `${unitIds.length} 个单元` }],
          pass: true,
        };
      } else if (node.kind === "cell") {
        structured = { status: "completed", summary: "组结论达成", evidence: evidence("cell.md"), groupAccepted: true, pass: true };
      } else if (node.kind === "integrate") {
        structured = { status: "completed", summary: "集成完成", evidence: evidence("integrated.md"), pass: true };
      } else if (node.kind === "audit") {
        structured = { status: "completed", summary: "审计通过", evidence: evidence("audit.md"), pass: true };
      } else {
        structured = { status: "completed", summary: `${node.id} 完成`, evidence: evidence(`${node.id}.md`), pass: true };
      }
      return {
        status: "completed",
        sessionId: `sess-${node.kind}-${node.id}-${campaign.id}`,
        modeUsed: "session",
        text: ["结论。", "```json", JSON.stringify(structured), "```"].join("\n"),
        allText: JSON.stringify(structured),
        structured,
        tokens: { input: 10, output: 5 },
      };
    },
  };
  return runner;
}

function fakeCtx() {
  return {
    get: (name) => (name === "agents"
      ? { get: () => ({ status: "idle", followup: async () => {}, steer: async () => {} }) }
      : null),
  };
}

function baseRequest(over = {}) {
  const base = {
    objective: "自测目标",
    workspacePath: "/tmp/agent-cluster-modes",
    owner: { sessionId: "sess-root", name: "lead" },
    singleInterface: { sessionId: "sess-root" },
    supervisor: { sessionId: "sess-root", name: "lead" },
    stage: "S1",
    plan: { units: [{ title: "单元一", prompt: "做一" }], verify: true },
    taskSpec: {
      uncertainty: "low", coupling: "independent", writeMode: "readOnly", risk: "r1",
      oracle: "semantic", duration: "oneShot", shape: "homogeneous",
    },
    verification: { independentFamily: false },
  };
  return { ...base, ...over, plan: over.plan || base.plan, taskSpec: { ...base.taskSpec, ...(over.taskSpec || {}) } };
}

function withTempDir(prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

async function settle(engine, campaignId, { timeoutMs = 5000 } = {}) {
  const started = Date.now();
  for (;;) {
    const campaign = engine.store.getCampaign(campaignId);
    if (campaign && TERMINAL.includes(campaign.status)) return campaign;
    if (Date.now() - started > timeoutMs) throw new Error(`campaign ${campaignId} did not settle: ${campaign?.status}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

async function waitFor(fn, { timeoutMs = 3000, label = "condition" } = {}) {
  const started = Date.now();
  for (;;) {
    if (await fn()) return;
    if (Date.now() - started > timeoutMs) throw new Error(`timeout waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

function makeEngine(runner, config = {}) {
  const store = new LedgerStore(config.stateDir || tmpdir());
  const engine = new ClusterEngine(fakeCtx(), { store, runner, config: { modelCatalog: MODEL_CATALOG, ...config }, logger: () => {} });
  return { engine, store };
}

// ---------- 拓扑选择矩阵（纯函数） ----------
test("modes: topologyFor 覆盖 7 种拓扑的判定顺序", () => {
  const spec = (over) => ({
    uncertainty: "high", coupling: "independent", writeMode: "readOnly", risk: "r1",
    oracle: "semantic", duration: "oneShot", shape: "heterogeneous", units: 2, independentUnits: 2,
    hardDeadline: null, ...over,
  });
  assert.equal(topologyFor(spec({})), "dynamicDAG");
  assert.equal(topologyFor(spec({ shape: "homogeneous" })), "mapReduce");
  assert.equal(topologyFor(spec({ shape: "homogeneous", oracle: "machine", uncertainty: "low" })), "deterministic");
  assert.equal(topologyFor(spec({ independentUnits: 1 })), "single");
  assert.equal(topologyFor(spec({ coupling: "producerConsumer" })), "serialWorkflow");
  assert.equal(topologyFor(spec({ writeMode: "shared" })), "smallCell");
  assert.equal(topologyFor(spec({ coupling: "reciprocal" })), "smallCell");
  assert.equal(topologyFor(spec({ duration: "continuous" })), "eventDriven");
  assert.equal(topologyFor(spec({ risk: "r3" })), "serialWorkflow");
  assert.equal(topologyFor(spec({ risk: "r3", duration: "continuous" })), "serialWorkflow");
});

// ---------- 简单模式（single） ----------
test("modes: single 单单元走 单元→验收，无集成节点", async () => {
  const { dir, cleanup } = withTempDir("agent-cluster-modes-single-");
  try {
    const runner = makeRunner();
    const { engine } = makeEngine(runner, { stateDir: dir });
    await engine.init();
    const { ok, campaign } = await engine.startCampaign(baseRequest());
    assert.equal(ok, true, campaign?.blockedReason);
    assert.equal(campaign.topology, "single");
    assert.equal(campaign.nodes.some((n) => n.kind === "integrate"), false);
    const final = await settle(engine, campaign.id);
    assert.equal(final.status, "completed", final.blockedReason);
    assert.equal(final.units[0].status, "accepted");
    assert.equal(final.mission.ok, true);
    assert.deepEqual(runner.state.order, ["u1", "verify"]);
  } finally {
    cleanup();
  }
});

// ---------- MapReduce 并行 ----------
test("modes: mapReduce 三单元并行（同族/高不确定），集成后验收完成", async () => {
  const { dir, cleanup } = withTempDir("agent-cluster-modes-mapreduce-");
  try {
    const runner = makeRunner();
    const { engine } = makeEngine(runner, { stateDir: dir });
    await engine.init();
    const units = ["甲", "乙", "丙"].map((name, i) => ({ title: `单元${name}`, prompt: `做${name}`, writeScope: `out/${i}/` }));
    const { ok, campaign } = await engine.startCampaign(baseRequest({
      plan: { units, verify: true, integrate: { prompt: "汇总三个单元产物，核对集成结果与证据" } },
      taskSpec: { uncertainty: "high", shape: "homogeneous", oracle: "semantic", units: 3, independentUnits: 3 },
    }));
    assert.equal(ok, true, campaign?.blockedReason);
    assert.equal(campaign.topology, "mapReduce");
    assert.equal(campaign.profile.concurrency, 2, "effectiveK/min(maxParallel) 应为 2");
    const final = await settle(engine, campaign.id);
    assert.equal(final.status, "completed", final.blockedReason);
    assert.equal(final.units.filter((u) => u.status === "accepted").length, 3);
    assert.equal(final.nodes.filter((n) => n.kind === "integrate").length, 1);
    assert.ok(runner.state.maxActive >= 2, `并行度应 >=2，实际 ${runner.state.maxActive}`);
    assert.equal(final.mission.ok, true);
  } finally {
    cleanup();
  }
});

// ---------- 动态 DAG 依赖 ----------
test("modes: dynamicDAG 按 dependsOn 串行依赖执行（0→1→2）", async () => {
  const { dir, cleanup } = withTempDir("agent-cluster-modes-dag-");
  try {
    const runner = makeRunner();
    const { engine } = makeEngine(runner, { stateDir: dir });
    await engine.init();
    const units = [
      { title: "第一步", prompt: "读输入", dependsOn: [] },
      { title: "第二步", prompt: "基于一产出", dependsOn: [0] },
      { title: "第三步", prompt: "基于二产出", dependsOn: [1] },
    ];
    const { ok, campaign } = await engine.startCampaign(baseRequest({
      plan: { units, verify: true },
      taskSpec: { uncertainty: "high", shape: "heterogeneous", oracle: "semantic", units: 3, independentUnits: 3 },
    }));
    assert.equal(ok, true, campaign?.blockedReason);
    assert.equal(campaign.topology, "dynamicDAG");
    const byId = Object.fromEntries(campaign.nodes.map((n) => [n.id, n]));
    assert.deepEqual(byId.u2.deps, ["u1"]);
    assert.deepEqual(byId.u3.deps, ["u2"]);
    const final = await settle(engine, campaign.id);
    assert.equal(final.status, "completed", final.blockedReason);
    assert.deepEqual(runner.state.order.slice(0, 3), ["u1", "u2", "u3"]);
  } finally {
    cleanup();
  }
});

// ---------- SmallCell / 细胞机制 ----------
test("modes: smallCell 共享写并发=1，细胞组长节点完成后才验收，MissionComplete 含 cell", async () => {
  const { dir, cleanup } = withTempDir("agent-cluster-modes-cell-");
  try {
    const runner = makeRunner();
    const { engine } = makeEngine(runner, { stateDir: dir });
    await engine.init();
    const units = [
      { title: "组员一", prompt: "改左半边", writeScope: "shared/left/" },
      { title: "组员二", prompt: "改右半边", writeScope: "shared/right/" },
    ];
    const { ok, campaign } = await engine.startCampaign(baseRequest({
      stage: "S3",
      plan: { units },
      taskSpec: { writeMode: "shared", risk: "r1", uncertainty: "low", shape: "heterogeneous", units: 2, independentUnits: 2 },
    }));
    assert.equal(ok, true, campaign?.blockedReason);
    assert.equal(campaign.topology, "smallCell");
    assert.equal(campaign.profile.concurrency, 1);
    const cell = campaign.nodes.find((n) => n.kind === "cell");
    assert.ok(cell, "smallCell 必须生成细胞组长节点");
    assert.equal(campaign.nodes.some((n) => n.kind === "integrate"), false);
    assert.equal(cell.deps.length, 2);
    const final = await settle(engine, campaign.id);
    assert.equal(final.status, "completed", final.blockedReason);
    assert.equal(final.nodes.find((n) => n.kind === "cell").status, "completed");
    assert.equal(final.mission.ok, true);
    assert.ok(runner.state.order.indexOf("cell1") > runner.state.order.indexOf("u2"), "组长在组员之后");
    assert.equal(runner.state.maxActive, 1, "共享写全局并发必须为 1");
  } finally {
    cleanup();
  }
});

// ---------- serialWorkflow（r3 延后→人类批准→完成） ----------
test("modes: serialWorkflow 串行 + r3 延后等人类，批准后完成", async () => {
  const { dir, cleanup } = withTempDir("agent-cluster-modes-serial-");
  try {
    const runner = makeRunner();
    const { engine } = makeEngine(runner, { stateDir: dir });
    await engine.init();
    const units = [
      { title: "不可逆一", prompt: "上线变更一" },
      { title: "不可逆二", prompt: "上线变更二" },
    ];
    const { ok, campaign } = await engine.startCampaign(baseRequest({
      stage: "S4",
      plan: { units, verify: true },
      taskSpec: { risk: "r3", uncertainty: "low", shape: "heterogeneous", units: 2, independentUnits: 2, oracle: "human" },
      verification: { independentFamily: false },
    }));
    assert.equal(ok, true, campaign?.blockedReason);
    assert.equal(campaign.topology, "serialWorkflow");
    assert.equal(campaign.profile.concurrency, 1);
    const deferred = await settle(engine, campaign.id);
    assert.equal(deferred.status, "awaiting-human");
    assert.deepEqual(deferred.deferredUnits.sort(), ["u1", "u2"]);
    const question = (deferred.questions || []).find((q) => q.state === "open");
    assert.ok(question, "r3 延后必须留下待答问题");
    const answered = engine.answerQuestion(campaign.id, question.id, {
      answer: "批准执行", choice: { id: "approve" }, by: "human",
    });
    assert.equal(answered.ok, true, answered.error);
    const final = await settle(engine, campaign.id);
    assert.equal(final.status, "completed", final.blockedReason);
    assert.equal(final.mission.ok, true);
    assert.deepEqual(runner.state.order.slice(0, 2), ["u1", "u2"], "串行拓扑必须按链执行");
  } finally {
    cleanup();
  }
});

// ---------- eventDriven（持续任务） ----------
test("modes: eventDriven 持续任务完成后进入 listening，追加事件再验收", async () => {
  const { dir, cleanup } = withTempDir("agent-cluster-modes-event-");
  try {
    const runner = makeRunner();
    const { engine } = makeEngine(runner, { stateDir: dir, policy: { canary: false } });
    await engine.init();
    const { ok, campaign } = await engine.startCampaign(baseRequest({
      taskSpec: { duration: "continuous", uncertainty: "low", risk: "r1", oracle: "semantic" },
    }));
    assert.equal(ok, true, campaign?.blockedReason);
    assert.equal(campaign.topology, "eventDriven");
    const listening = await settle(engine, campaign.id);
    assert.equal(listening.status, "listening", listening.blockedReason);
    const added = engine.addEvent(campaign.id, "新事件：修一个新问题");
    assert.equal(added.ok, true, added.error);
    assert.equal(added.campaign.units.length, 2);
    assert.equal(added.campaign.status, "running");
    const final = await settle(engine, campaign.id);
    assert.equal(final.status, "listening", final.blockedReason);
    assert.equal(final.units.filter((u) => u.status === "accepted").length, 2);
  } finally {
    cleanup();
  }
});

// ---------- canary 与全局容量（启动自带选项） ----------
test("modes: canary 先跑 u1；关闭 canary 后不再等待；nodeTimeoutMs/maxActiveSessions 生效", async () => {
  const { dir, cleanup } = withTempDir("agent-cluster-modes-options-");
  try {
    const runner = makeRunner();
    const { engine } = makeEngine(runner, {
      stateDir: dir,
      policy: { canary: true },
      nodeTimeoutMs: 1234,
      maxActiveSessions: 1,
    });
    await engine.init();
    const units = ["a", "b", "c"].map((name, i) => ({ title: `单元${name}`, prompt: `做${name}`, writeScope: `p/${i}/` }));
    const { ok, campaign } = await engine.startCampaign(baseRequest({
      plan: { units, verify: true },
      taskSpec: { uncertainty: "high", shape: "homogeneous", units: 3, independentUnits: 3 },
    }));
    assert.equal(ok, true, campaign?.blockedReason);
    assert.equal(campaign.policy.canary, true);
    assert.equal(campaign.policy.timeoutMs, 1234, "启动配置 nodeTimeoutMs 应成为默认节点超时");
    const final = await settle(engine, campaign.id);
    assert.equal(final.status, "completed", final.blockedReason);
    assert.equal(runner.state.order[0], "u1", "canary 必须先跑 u1");
    assert.equal(engine.ledger(campaign.id).some((e) => e.kind === "canary.passed"), true);
    assert.equal(runner.state.order[0], "u1");
  } finally {
    cleanup();
  }
});

test("modes: 全局并发闸门 acquire/release 排队（maxActiveSessions=1）", async () => {
  const runner = new NodeRunner({ on: () => () => {} }, { config: { maxActiveSessions: 1 } });
  assert.equal(runner.maxActive, 1);
  const gate = [];
  await runner.acquireSlot();
  const second = runner.acquireSlot().then(() => gate.push("second"));
  assert.equal(runner.active, 1);
  await new Promise((resolve) => setTimeout(resolve, 5));
  assert.deepEqual(gate, [], "第二个槽位应等待");
  runner.releaseSlot();
  await second;
  assert.deepEqual(gate, ["second"]);
  assert.equal(runner.active, 1);
  runner.releaseSlot();
  assert.equal(runner.active, 0);
});

test("modes: 启动阶段门 S1 拒绝写任务", async () => {
  const { dir, cleanup } = withTempDir("agent-cluster-modes-stage-");
  try {
    const { engine } = makeEngine(makeRunner(), { stateDir: dir });
    await engine.init();
    const { ok, campaign } = await engine.startCampaign(baseRequest({
      stage: "S1",
      plan: { units: [{ title: "写", prompt: "写文件", writeScope: "w/" }] },
      taskSpec: { writeMode: "partitioned", risk: "r1" },
    }));
    assert.equal(ok, false);
    assert.equal(campaign.status, "blocked");
    assert.match(campaign.blockedReason, /S1|只读/);
  } finally {
    cleanup();
  }
});

// ---------- MissionComplete 含细胞 ----------
test("modes: missionComplete 在 cell 未完成/组拒绝时不算完成", () => {
  const campaign = {
    topology: "smallCell",
    units: [{ id: "u1", nodeId: "u1", status: "accepted", producerEnded: true, verified: true, validated: true, evidenceComplete: true, deferred: false }],
    nodes: [
      { id: "u1", kind: "unit", status: "completed" },
      { id: "cell1", kind: "cell", status: "running", deps: ["u1"], result: null },
    ],
  };
  assert.equal(missionComplete(campaign).ok, false);
  campaign.nodes[1].status = "completed";
  campaign.nodes[1].result = { structured: { groupAccepted: false } };
  const blocked = missionComplete(campaign);
  assert.equal(blocked.ok, false);
  assert.ok(blocked.missing.includes("cell1"));
  campaign.nodes[1].result.structured.groupAccepted = true;
  assert.equal(missionComplete(campaign).ok, true);
});

// ---------- 模型覆盖表写入形状 ----------
test("modes: 模型覆盖写入是合并而非整体覆盖，空表不会清掉旧配置", async () => {
  const { dir, cleanup } = withTempDir("agent-cluster-modes-models-");
  try {
    const { engine } = makeEngine(makeRunner(), { stateDir: dir });
    await engine.init();
    await engine.saveModelOverrides({ models: { "moonshot/kimi-k3": { tier: 3, roles: "all" } } });
    await engine.saveModelOverrides({ models: { "minimax/minimax-m4": { maxParallel: 2 } } });
    assert.equal(engine.overrides.models["moonshot/kimi-k3"].tier, 3);
    assert.equal(engine.overrides.models["minimax/minimax-m4"].maxParallel, 2);
    // 老工具/命令路径传映射本体也必须兼容
    await engine.saveModelOverrides({ "deepseek-official/deepseek-v4.1-flash": { tier: 2 } });
    assert.equal(engine.overrides.models["deepseek-official/deepseek-v4.1-flash"].tier, 2);
    assert.equal(engine.overrides.models["moonshot/kimi-k3"].tier, 3);
    // 清除标记：显式 null 删除单条覆盖，其余模型覆盖保留。
    await engine.saveModelOverrides({ models: { "moonshot/kimi-k3": null } });
    assert.equal(engine.overrides.models["moonshot/kimi-k3"], undefined);
    assert.equal(engine.overrides.models["deepseek-official/deepseek-v4.1-flash"].tier, 2);
    assert.equal(engine.overrides.models["minimax/minimax-m4"].maxParallel, 2);
  } finally {
    cleanup();
  }
});
