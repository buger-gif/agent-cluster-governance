/**
 * engine-decompose.test.js — 拆解 fail-closed（docs/specs/proposed/0005-session-as-supervisor.md §2 G4）。
 *
 * 覆盖：
 * 1. planner 抛错 → campaign blocked、0 节点、errors 说明拆解失败（不降级成「默认单单元」）；
 * 2. planner 返回空计划（无可用 units）→ 同样 blocked；
 * 3. planner 返回合法 DAG → 仍按 agent 拆解正常 planned（fail-closed 没误伤成功路径）；
 * 4. 请求显式 plan.auto === false → 人类显式单单元，仍生成 1 个单元且不跑 planner。
 */
import assert from "node:assert/strict";
import test from "node:test";
import {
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

test("engine: planner 抛错时 fail-closed——campaign blocked、0 节点、不降级单单元", async () => {
  const { dir, cleanup } = withTempDir("agent-cluster-decompose-throw-");
  try {
    const runner = plannerRunner(() => { throw new Error("planner 会话崩了"); });
    const { engine } = makeEngine(dir, runner);
    await engine.init();
    const result = await engine.startCampaign(decomposeRequest());

    assert.equal(result.ok, false);
    const campaign = result.campaign;
    assert.ok(campaign, "拆解失败也要落 blocked campaign，便于监工/面板追踪");
    assert.equal(campaign.status, "blocked");
    assert.equal(campaign.nodes.length, 0, "不能合成任何执行节点");
    assert.equal(campaign.units.length, 0);
    assert.deepEqual(result.errors, ["拆解未产出可执行单元：planner 会话崩了"]);
    assert.equal(campaign.blockedReason, "拆解未产出可执行单元：planner 会话崩了");
    assert.ok(
      campaign.notes.some((note) => note.includes("拆解失败")),
      `notes 要能看出是拆解失败而非 preflight：${JSON.stringify(campaign.notes)}`,
    );
    assert.equal(
      campaign.notes.some((note) => note.includes("preflight")),
      false,
      "不能复用 preflight 的拒绝口径",
    );
    // 计划来源与拆解来源都留证据，不伪装成「单单元计划」。
    assert.equal(campaign.plan.source, "decompose");
    assert.equal(campaign.decomposition.source, "failed");
    assert.equal(campaign.decomposition.error, "planner 会话崩了");

    // 持久化 + 账本：状态投影是 blocked，事件带 decompose 标记，且没有派发任何执行节点。
    assert.equal(engine.get(campaign.id).status, "blocked");
    const blocked = engine.ledger(campaign.id).find((entry) => entry.kind === "campaign.blocked");
    assert.ok(blocked, "要写 campaign.blocked 账本事件");
    assert.equal(blocked.payload.decompose, true);
    assert.equal(blocked.payload.decompositionSource, "failed");
    assert.deepEqual(runner.calls, ["planner"], "只跑过 planner，不能调度执行节点");
  } finally {
    cleanup();
  }
});

test("engine: planner 返回空计划时 fail-closed——不当作「单单元」继续派发", async () => {
  const { dir, cleanup } = withTempDir("agent-cluster-decompose-empty-");
  try {
    const runner = plannerRunner(() => ({
      status: "completed",
      sessionId: "sess-planner",
      // 结构合法但没有任何可用单元：parsePlanOutput 判为 no usable units。
      text: `计划如下：\n${jsonBlock({ summary: "空计划", topology: "single", units: [] })}`,
      tokens: { input: 3, output: 1 },
    }));
    const { engine } = makeEngine(dir, runner);
    await engine.init();
    const result = await engine.startCampaign(decomposeRequest());

    assert.equal(result.ok, false);
    assert.equal(result.campaign.status, "blocked");
    assert.equal(result.campaign.nodes.length, 0);
    assert.match(result.errors[0], /^拆解未产出可执行单元：/);
    assert.match(result.errors[0], /no usable units/);
    assert.equal(runner.calls.filter((id) => id !== "planner").length, 0, "不能派发任何执行节点");
  } finally {
    cleanup();
  }
});

test("engine: planner 返回合法 DAG 时仍正常 planned（成功路径未被误伤）", async () => {
  const { dir, cleanup } = withTempDir("agent-cluster-decompose-ok-");
  try {
    const plan = {
      summary: "拆成两个独立单元",
      topology: "mapReduce",
      units: [
        { title: "结论一", prompt: "读 a 给结论" },
        { title: "结论二", prompt: "读 b 给结论" },
      ],
    };
    const runner = plannerRunner(() => ({
      status: "completed",
      sessionId: "sess-planner",
      text: `计划：\n${jsonBlock(plan)}`,
      tokens: { input: 3, output: 2 },
    }));
    const { engine } = makeEngine(dir, runner);
    await engine.init();
    const result = await engine.startCampaign(decomposeRequest({ plan: { verify: true } }));

    assert.equal(result.ok, true, JSON.stringify(result.errors));
    assert.ok(["planned", "running"].includes(result.campaign.status), `实际 ${result.campaign.status}`);
    // W43（0011 §3.3）：run 入口从创建起即受治理，adoption.mode=run、preAttachUngoverned=false。
    assert.equal(result.campaign.adoption.mode, "run");
    assert.equal(result.campaign.adoption.preAttachUngoverned, false);
    assert.equal(result.campaign.adoption.evidenceGrade, "governed");
    assert.equal(result.campaign.adoption.governedFrom, result.campaign.createdAt);
    assert.equal(result.campaign.decomposition.source, "agent");
    assert.equal(result.campaign.plan.source, "agent");
    assert.equal(result.campaign.nodes.filter((node) => node.kind === "unit").length, 2);
    const final = await settle(engine, result.campaign.id);
    assert.equal(final.status, "completed");
  } finally {
    cleanup();
  }
});

test("engine: plan.auto === false 是人类显式单单元——仍生成 1 个单元且不跑 planner", async () => {
  const { dir, cleanup } = withTempDir("agent-cluster-decompose-human-single-");
  try {
    const runner = plannerRunner(() => { throw new Error("显式单单元不应该起 planner 会话"); });
    const { engine } = makeEngine(dir, runner);
    await engine.init();
    const result = await engine.startCampaign(baseRequest({ plan: { auto: false, verify: true } }));

    assert.equal(result.ok, true, JSON.stringify(result.errors));
    assert.equal(result.campaign.decomposition.source, "single");
    assert.equal(result.campaign.plan.source, "single");
    assert.equal(result.campaign.nodes.filter((node) => node.kind === "unit").length, 1);
    assert.deepEqual(runner.calls, [], "显式单单元不调用 planner");
    const final = await settle(engine, result.campaign.id);
    assert.equal(final.status, "completed");
  } finally {
    cleanup();
  }
});

test("engine: 请求缺 taskSpec/writeMode 时 planner 只读步骤不被 fail-closed 误杀", async () => {
  // 真实故障（session-e86f87c1）：`/cluster 目标` 不带 taskSpec，拆解会话被断言
  // 「缺失 writeMode，无法判定只读要求」，整场 campaign 误报拆解失败。
  const { dir, cleanup } = withTempDir("agent-cluster-decompose-readonly-gate-");
  try {
    const plan = {
      summary: "拆成两个独立单元",
      topology: "mapReduce",
      units: [
        { title: "结论一", prompt: "读 a 给结论" },
        { title: "结论二", prompt: "读 b 给结论" },
      ],
    };
    const seen = [];
    const runner = plannerRunner((args) => {
      seen.push({ writeMode: args.node?.writeMode, permission: args.node?.permission });
      return {
        status: "completed",
        sessionId: "sess-planner",
        text: `计划：\n${jsonBlock(plan)}`,
        tokens: { input: 3, output: 2 },
      };
    });
    const { engine } = makeEngine(dir, runner);
    await engine.init();
    const result = await engine.startCampaign(decomposeRequest({ taskSpec: undefined, plan: {} }));

    assert.equal(result.ok, true, JSON.stringify(result.errors));
    assert.equal(seen[0]?.writeMode, "readOnly", "规划会话必须显式只读");
    assert.equal(seen[0]?.permission, "readonly", "规划会话必须只读权限");
    assert.equal(result.campaign.decomposition.source, "agent");
    assert.ok(result.campaign.units.length >= 1, "拆解应产出可执行单元");
  } finally {
    cleanup();
  }
});

test("engine: 拆解失败时保留监工归属，不落回未绑定", async () => {
  const { dir, cleanup } = withTempDir("agent-cluster-decompose-supervisor-");
  try {
    const runner = plannerRunner(() => { throw new Error("planner 会话崩了"); });
    const { engine } = makeEngine(dir, runner);
    await engine.init();
    const supervisor = { sessionId: "sess-supervisor", name: "监工会话" };
    const result = await engine.startCampaign(decomposeRequest({ supervisor }));
    assert.equal(result.ok, false);
    assert.equal(result.campaign.status, "blocked");
    assert.deepEqual(
      result.campaign.supervisor,
      supervisor,
      "blocked campaign 必须保留 supervisor，否则面板把它归到未绑定监工",
    );
  } finally {
    cleanup();
  }
});
