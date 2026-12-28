import assert from "node:assert/strict";
import test from "node:test";
import {
  baseRequest,
  makeEngine,
  makeRunner,
  settle,
  waitFor,
  withTempDir,
} from "./fake-runner.mjs";

// lead 显式要集成 + 独立验收：planner 不再按单元数自动补这两个节点。
const DEFAULT_PLAN = () => ({ ...baseRequest().plan, integrate: { prompt: "汇总两份结论，核对交叉一致性" }, verify: true });

async function start(engine, request = baseRequest({ plan: DEFAULT_PLAN() })) {
  const result = await engine.startCampaign(request);
  assert.equal(result.ok, true, JSON.stringify(result.errors));
  return result.campaign;
}

/** 包装假执行器：按节点改写结构化结论（只用于负向用例）。 */
function mutateStructured(base, mutate) {
  return {
    calls: base.calls,
    steerCalls: base.steerCalls,
    release: () => base.release(),
    steerNode: (sessionId, text) => base.steerNode(sessionId, text),
    async execute(args) {
      const outcome = await base.execute(args);
      const next = mutate(outcome, args);
      return next === undefined ? outcome : next;
    },
  };
}

/** 手工 campaign 夹具：只测 retryCampaign 的选择逻辑，不启动驱动。 */
function manualCampaign(overrides = {}) {
  return {
    id: `c-manual-${Math.random().toString(36).slice(2, 10)}`,
    objective: "手工夹具",
    status: "paused",
    stage: "S1",
    topology: "single",
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    policy: { retryLimit: 1 },
    taskSpec: { risk: "r1" },
    workspace: { path: "/tmp" },
    nodes: [
      { id: "u1", kind: "unit", title: "u1", status: "completed", deps: [], attempts: 1 },
      { id: "u2", kind: "unit", title: "u2", status: "completed", deps: ["u1"], attempts: 1 },
      { id: "integrate", kind: "integrate", status: "completed", deps: ["u1", "u2"], attempts: 1 },
      { id: "verify", kind: "verify", status: "completed", deps: ["u1", "u2", "integrate"], attempts: 1, verification: { acceptedUnitIds: ["u1", "u2"], checksOk: true, reasons: [] } },
    ],
    units: [
      { id: "u1", nodeId: "u1", status: "accepted" },
      { id: "u2", nodeId: "u2", status: "accepted" },
    ],
    ...overrides,
  };
}

test("engine: 运行中补充软约束——写进 campaign/账本，并 steer 到带 sessionId 的运行节点", async () => {
  const { dir, cleanup } = withTempDir("agent-cluster-constraint-");
  const runner = makeRunner({ hold: true, withSessionEarly: true });
  const { engine } = makeEngine(dir, runner);
  try {
    await engine.init();
    const campaign = await start(engine);
    await waitFor(() => {
      const current = engine.get(campaign.id);
      return current?.nodes.some((n) => n.status === "running" && n.sessionId);
    }, { label: "unit running with session" });

    const result = await engine.addConstraints(campaign.id, ["统一用中文口径", "禁止修改 lib/"], { note: "监工补充" });
    assert.equal(result.ok, true);
    assert.deepEqual(result.added, ["统一用中文口径", "禁止修改 lib/"]);
    assert.deepEqual(result.delivered.map((d) => d.nodeId), ["u1"]);
    assert.equal(result.delivered[0].delivery, "inline");
    assert.equal(runner.steerCalls.length, 1);
    assert.match(runner.steerCalls[0].text, /软约束补充/);
    assert.match(runner.steerCalls[0].text, /禁止修改 lib\//);

    const current = engine.get(campaign.id);
    assert.deepEqual(current.constraints.map((c) => c.text), ["统一用中文口径", "禁止修改 lib/"]);
    const constraintEntries = engine.ledger(campaign.id).filter((e) => e.kind === "campaign.constraint");
    assert.equal(constraintEntries.length, 1);
    assert.equal(constraintEntries[0].payload.note, "监工补充");
    assert.equal(constraintEntries[0].payload.delivered.length, 1);

    runner.release();
    const final = await settle(engine, campaign.id);
    assert.equal(final.status, "completed");
    // 约束进入后续节点提示词（u2/integrate/verify 至少有一个带上）
    const later = runner.calls.filter((call) => call.nodeId !== "u1");
    assert.ok(later.length > 0);
    assert.equal(later.some((call) => call.prompt.includes("统一用中文口径")), true);
  } finally {
    runner.release();
    cleanup();
  }
});

test("engine: 追加约束的拒绝路径——空文本、终态、不存在的 campaign", async () => {
  const { dir, cleanup } = withTempDir("agent-cluster-constraint-reject-");
  const runner = makeRunner();
  const { engine } = makeEngine(dir, runner);
  try {
    await engine.init();
    const campaign = await start(engine);
    const final = await settle(engine, campaign.id);
    assert.equal(final.status, "completed");

    const unknown = await engine.addConstraints("no-such-campaign", ["x"]);
    assert.deepEqual(unknown, { ok: false, error: "campaign not found" });

    const terminal = await engine.addConstraints(campaign.id, ["补一条"]);
    assert.deepEqual(terminal, { ok: false, error: "campaign is completed" });

    // 终态拒绝优先于空文本校验
    assert.equal((await engine.addConstraints(campaign.id, [])).ok, false);
  } finally {
    cleanup();
  }
});

test("engine: 空约束去重后为空则拒绝，且不写账本", async () => {
  const { dir, cleanup } = withTempDir("agent-cluster-constraint-dedupe-");
  const runner = makeRunner({ hold: true });
  const { engine } = makeEngine(dir, runner);
  try {
    await engine.init();
    const campaign = await start(engine);
    await waitFor(() => engine.get(campaign.id)?.status === "running", { label: "running" });
    // 等账本稳定（连续两次采样长度不变）再取基线：排队/启动事件是异步落的，
    // 否则会落进「空约束不得写账本」的断言窗口里（W46 队列态引入的时序）。
    let before = engine.ledger(campaign.id).length;
    for (let i = 0; i < 20; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 50));
      const current = engine.ledger(campaign.id).length;
      if (current === before) break;
      before = current;
    }

    const empty = await engine.addConstraints(campaign.id, ["  ", ""]);
    assert.deepEqual(empty, { ok: false, error: "constraints required" });
    assert.equal(engine.ledger(campaign.id).length, before);

    const once = await engine.addConstraints(campaign.id, ["只用中文"]);
    assert.equal(once.ok, true);
    assert.deepEqual(once.added, ["只用中文"]);
    // 重复文本不应让约束列表出现重复项（账本仍会记一次 campaign.constraint）
    await engine.addConstraints(campaign.id, ["只用中文"]);
    const constraints = engine.get(campaign.id).constraints.map((c) => c.text);
    assert.deepEqual(constraints, ["只用中文"]);
    engine.cancel(campaign.id);
  } finally {
    runner.release();
    cleanup();
  }
});

test("engine: steerNode 只对运行中且有会话的节点生效，终态/未知节点拒绝", async () => {
  const { dir, cleanup } = withTempDir("agent-cluster-steer-");
  const runner = makeRunner({ hold: true, withSessionEarly: true });
  const { engine } = makeEngine(dir, runner);
  try {
    await engine.init();
    const campaign = await start(engine);
    await waitFor(() => {
      const current = engine.get(campaign.id);
      return current?.nodes.some((n) => n.id === "u1" && n.status === "running" && n.sessionId);
    }, { label: "u1 running" });

    const ok = await engine.steerNode(campaign.id, "u1", "先读 README 再动手");
    assert.equal(ok.ok, true);
    assert.equal(ok.nodeId, "u1");
    assert.equal(ok.delivery, "inline");
    assert.equal(runner.steerCalls.at(-1).text, "先读 README 再动手");
    assert.equal(engine.ledger(campaign.id).some((e) => e.kind === "node.steered"), true);

    const unknownCampaign = await engine.steerNode("no-such-campaign", "u1", "x");
    assert.deepEqual(unknownCampaign, { ok: false, error: "campaign not found" });
    const unknownNode = await engine.steerNode(campaign.id, "u9", "x");
    assert.deepEqual(unknownNode, { ok: false, error: "node u9 not found" });
    // u2 尚未运行：明确拒绝
    const notRunning = await engine.steerNode(campaign.id, "u2", "x");
    assert.equal(notRunning.ok, false);
    assert.match(notRunning.error, /not running/);

    runner.release();
    const final = await settle(engine, campaign.id);
    assert.equal(final.status, "completed");
    // 运行结束后不能再插话
    const after = await engine.steerNode(campaign.id, "u1", "补一句");
    assert.equal(after.ok, false);
    assert.match(after.error, /node u1 is completed, not running/);
  } finally {
    runner.release();
    cleanup();
  }
});

test("engine: 验收不通过——单元全部 rejected、campaign 受阻、账本记录原因", async () => {
  const { dir, cleanup } = withTempDir("agent-cluster-verify-fail-");
  const runner = makeRunner({ verifyPass: false, accept: () => [] });
  const { engine } = makeEngine(dir, runner);
  try {
    await engine.init();
    const campaign = await start(engine);
    const final = await settle(engine, campaign.id);
    assert.equal(final.status, "blocked");
    assert.match(final.blockedReason, /^验收未通过：/);
    assert.deepEqual(final.units.map((u) => u.status), ["rejected", "rejected"]);
    assert.equal(final.mission?.complete, false);
    assert.equal(final.scorecard, null);
    const verifyNode = final.nodes.find((n) => n.kind === "verify");
    assert.equal(verifyNode.verification.checksOk, true);
    assert.ok(verifyNode.verification.reasons.length > 0);
    const kinds = engine.ledger(campaign.id).map((e) => e.kind);
    assert.ok(kinds.includes("verification.applied"));
    assert.ok(kinds.includes("campaign.blocked"));
    assert.equal(kinds.includes("campaign.completed"), false);
    assert.equal(engine.verifyLedger().ok, true);
  } finally {
    cleanup();
  }
});

test("engine: verifier 自称 pass=false 时即使列出 acceptedUnitIds 也必须 blocked（fail-closed）", async () => {
  const { dir, cleanup } = withTempDir("agent-cluster-verify-contradict-");
  const runner = makeRunner({ verifyPass: false }); // 默认列出所有单元 id
  const { engine } = makeEngine(dir, runner);
  try {
    await engine.init();
    const campaign = await start(engine);
    const final = await settle(engine, campaign.id);
    assert.equal(final.status, "blocked");
    assert.match(final.blockedReason, /verifier 判定未通过/);
    assert.equal(final.mission?.complete, false);
    // 账本以 blocked 收尾，不会出现 completed
    const kinds = engine.ledger(campaign.id).map((e) => e.kind);
    assert.equal(kinds.includes("campaign.completed"), false);
  } finally {
    cleanup();
  }
});

test("engine: retryCampaign 优先重跑 deferred unit（委托 retryNode）", async () => {
  const { dir, cleanup } = withTempDir("agent-cluster-retry-deferred-");
  const { engine } = makeEngine(dir, makeRunner());
  try {
    await engine.init();
    const campaign = manualCampaign();
    campaign.nodes.find((node) => node.id === "u2").status = "deferred";
    engine.store.saveCampaign(campaign);

    const result = engine.retryCampaign(campaign.id);
    assert.equal(result.ok, true);
    assert.equal(result.nodeId, "u2");
    const current = engine.get(campaign.id);
    const u2 = current.nodes.find((node) => node.id === "u2");
    assert.equal(u2.status, "pending");
    assert.equal(u2.attempts, 0);
    assert.equal(u2.retryHistory[0].status, "deferred");
    assert.equal(current.units.find((unit) => unit.id === "u2").status, "pending");
    assert.equal(current.status, "paused", "paused campaign 重试不应自行恢复调度");
    const retried = engine.ledger(campaign.id).find((entry) => entry.kind === "node.retried");
    assert.ok(retried, "应记 node.retried 账本");
    assert.equal(retried.payload.nodeId, "u2");
    assert.equal(engine.verifyLedger().ok, true);
  } finally {
    cleanup();
  }
});

test("engine: retryCampaign 拒绝终态 campaign（completed）", async () => {
  const { dir, cleanup } = withTempDir("agent-cluster-retry-terminal-");
  const { engine } = makeEngine(dir, makeRunner());
  try {
    await engine.init();
    const campaign = await start(engine);
    const final = await settle(engine, campaign.id);
    assert.equal(final.status, "completed");

    const result = engine.retryCampaign(campaign.id);
    assert.equal(result.ok, false);
    assert.equal(result.code, "campaign_terminal");
    assert.equal(result.status, 409);
  } finally {
    cleanup();
  }
});

test("engine: retryCampaign 无候选节点时返回 409 no_retryable_node", async () => {
  const { dir, cleanup } = withTempDir("agent-cluster-retry-none-");
  const { engine } = makeEngine(dir, makeRunner());
  try {
    await engine.init();
    const campaign = manualCampaign();
    engine.store.saveCampaign(campaign);

    const result = engine.retryCampaign(campaign.id);
    assert.equal(result.ok, false);
    assert.equal(result.code, "no_retryable_node");
    assert.equal(result.status, 409);
    assert.match(result.error, /没有可重试的失败\/延后节点/);
    assert.equal(engine.ledger(campaign.id).some((entry) => entry.kind === "campaign.retry"), false);
    assert.equal(engine.get(campaign.id).nodes.every((node) => node.status === "completed"), true);
  } finally {
    cleanup();
  }
});

test("engine: retryCampaign 重开验收未通过的 verify，且不顺手改 units 状态", async () => {
  const { dir, cleanup } = withTempDir("agent-cluster-retry-verify-");
  const runner = makeRunner({ verifyPass: false, accept: () => [] });
  const { engine } = makeEngine(dir, runner);
  try {
    await engine.init();
    const campaign = await start(engine);
    const blocked = await settle(engine, campaign.id);
    assert.equal(blocked.status, "blocked");
    const verify = blocked.nodes.find((node) => node.kind === "verify");
    assert.equal(verify.status, "completed");
    assert.ok(verify.verification.reasons.length > 0);
    const beforeUnits = blocked.units.map((unit) => unit.status);

    const result = engine.retryCampaign(campaign.id);
    assert.equal(result.ok, true);
    assert.equal(result.retried, "verify");
    assert.equal(result.nodeId, verify.id);
    const immediate = engine.get(campaign.id);
    const reopened = immediate.nodes.find((node) => node.id === verify.id);
    assert.ok(["pending", "queued", "running"].includes(reopened.status), `verify 应重开，实际 ${reopened.status}`);
    assert.equal(reopened.result, null);
    assert.equal(reopened.envelope, null);
    assert.equal(reopened.error, null);
    assert.equal(reopened.endedAt, null);
    assert.equal(reopened.sessionId, null);
    assert.ok(["planned", "running"].includes(immediate.status), `重试后应恢复推进，实际 ${immediate.status}`);
    assert.equal(immediate.blockedReason, null);
    assert.deepEqual(immediate.units.map((unit) => unit.status), beforeUnits, "重试验收不能顺手接受/重置 units");
    assert.equal(immediate.units.some((unit) => unit.status === "accepted"), false);
    const retryEvent = engine.ledger(campaign.id).find((entry) => entry.kind === "campaign.retry");
    assert.ok(retryEvent, "应记 campaign.retry 账本");
    assert.equal(retryEvent.payload.kind, "verify");
    assert.equal(retryEvent.payload.previousStatus, "completed");

    const final = await settle(engine, campaign.id);
    assert.equal(final.status, "blocked", "验收仍不通过时应重新 blocked");
    assert.equal(engine.verifyLedger().ok, true);
  } finally {
    cleanup();
  }
});

test("engine: retryCampaign 在 paused campaign 重开 verify 时保持暂停且不调度", async () => {
  const { dir, cleanup } = withTempDir("agent-cluster-retry-paused-");
  const { engine } = makeEngine(dir, makeRunner());
  try {
    await engine.init();
    const campaign = manualCampaign();
    const verify = campaign.nodes.find((node) => node.kind === "verify");
    verify.verification = {
      acceptedUnitIds: ["u1", "u2"],
      checksOk: false,
      reasons: ["机器检查未通过"],
    };
    campaign.blockedReason = "验收未过：机器检查未通过";
    engine.store.saveCampaign(campaign);

    let scheduled = 0;
    const originalSchedule = engine.schedule.bind(engine);
    engine.schedule = (current) => {
      scheduled += 1;
      return originalSchedule(current);
    };

    const result = engine.retryCampaign(campaign.id);
    assert.equal(result.ok, true);
    assert.equal(result.retried, "verify");
    assert.equal(result.campaignStatus, "paused", "paused campaign 不应被静默恢复");
    const current = engine.get(campaign.id);
    assert.equal(current.status, "paused");
    // W70-1：paused 不是故障，当前 blocked 已清入 history（legacy 残留读时归一），暂停期间 retry 不重开阻断。
    assert.equal(current.blocked, null, "paused 不应保留当前 block");
    assert.equal(current.blockedReason, null, "当前阻断字段已归一清空");
    const hist = current.blockedHistory;
    assert.equal(hist.length >= 1, true);
    assert.equal(hist[hist.length - 1].clearedCause, "legacy_residual");
    assert.equal(current.nodes.find((node) => node.id === verify.id).status, "pending");
    assert.equal(scheduled, 0, "paused campaign 不应自动 schedule");
    const retryEvent = engine.ledger(campaign.id).find((entry) => entry.kind === "campaign.retry");
    assert.ok(retryEvent, "重开节点仍应记 campaign.retry 账本");
    assert.equal(engine.verifyLedger().ok, true);
  } finally {
    cleanup();
  }
});

test("engine: verifier pass:true 且仅含 informational false check 时不算机器检查失败", async () => {
  const { dir, cleanup } = withTempDir("agent-cluster-informational-check-");
  const runner = makeRunner({
    structured: (ctx) => (ctx.kind === "verify"
      ? { checks: [{ name: "说明项", ok: false, detail: "仅提示，不作为不通过依据" }] }
      : undefined),
  });
  const { engine } = makeEngine(dir, runner);
  try {
    await engine.init();
    const campaign = await start(engine);
    const final = await settle(engine, campaign.id);
    assert.equal(final.status, "completed");
    const verify = final.nodes.find((node) => node.kind === "verify");
    assert.equal(verify.verification.checksOk, true, "显式 pass:true 应覆盖 informational false check");
    assert.deepEqual(verify.verification.reasons, []);
    assert.deepEqual(final.units.map((unit) => unit.status), ["accepted", "accepted"]);
    const kinds = engine.ledger(campaign.id).map((entry) => entry.kind);
    assert.ok(kinds.includes("verification.applied"));
    assert.ok(kinds.includes("campaign.completed"));
    assert.equal(kinds.includes("campaign.blocked"), false);
    assert.equal(engine.verifyLedger().ok, true);
  } finally {
    cleanup();
  }
});

/** 统一 smallCell 请求：共享写 + 两个组员，由引擎生成 cell 节点。 */
function smallCellRequest(over = {}) {
  const base = baseRequest();
  return {
    ...base,
    stage: "S3",
    plan: {
      units: [
        { title: "组员一", prompt: "左", writeScope: "shared/left/" },
        { title: "组员二", prompt: "右", writeScope: "shared/right/" },
      ],
    },
    taskSpec: { ...base.taskSpec, writeMode: "shared", risk: "r1", units: 2, independentUnits: 2, shape: "heterogeneous" },
    ...over,
  };
}

test("engine: 显式 blocking/required 的失败 check 不能被 pass:true 覆盖（fail-closed）", async () => {
  for (const flag of ["blocking", "required"]) {
    const { dir, cleanup } = withTempDir(`agent-cluster-strict-check-${flag}-`);
    const runner = makeRunner({
      structured: (ctx) => (ctx.kind === "verify"
        ? { checks: [{ name: "硬检查", ok: false, [flag]: true, detail: "必须通过" }] }
        : undefined),
    });
    const { engine } = makeEngine(dir, runner);
    try {
      await engine.init();
      const campaign = await start(engine);
      const final = await settle(engine, campaign.id);
      assert.equal(final.status, "blocked", `${flag}:true 的失败 check 必须阻断`);
      const verify = final.nodes.find((node) => node.kind === "verify");
      assert.equal(verify.verification.checksOk, false);
      assert.ok(verify.verification.reasons.includes("机器检查未通过"), verify.verification.reasons.join("；"));
      assert.equal(final.units.some((unit) => unit.status === "accepted"), false, "不得因 pass:true 接受单元");
      const kinds = engine.ledger(campaign.id).map((entry) => entry.kind);
      assert.equal(kinds.includes("campaign.completed"), false);
      assert.ok(kinds.includes("campaign.blocked"));
      assert.equal(engine.verifyLedger().ok, true);
    } finally {
      cleanup();
    }
  }
});

test("engine: blocking:false 的 informational 失败 check 仍可被 pass:true 覆盖（保留 W12 语义）", async () => {
  const { dir, cleanup } = withTempDir("agent-cluster-informational-blocking-false-");
  const runner = makeRunner({
    structured: (ctx) => (ctx.kind === "verify"
      ? { checks: [{ name: "说明项", ok: false, blocking: false, detail: "仅提示" }] }
      : undefined),
  });
  const { engine } = makeEngine(dir, runner);
  try {
    await engine.init();
    const campaign = await start(engine);
    const final = await settle(engine, campaign.id);
    assert.equal(final.status, "completed");
    const verify = final.nodes.find((node) => node.kind === "verify");
    assert.equal(verify.verification.checksOk, true);
    assert.deepEqual(verify.verification.reasons, []);
    assert.deepEqual(final.units.map((unit) => unit.status), ["accepted", "accepted"]);
  } finally {
    cleanup();
  }
});

test("engine: canary 首单元结果缺 pass 字段时 blocked 且不放开其余单元（显式 true 才通过）", async () => {
  const { dir, cleanup } = withTempDir("agent-cluster-canary-missing-pass-");
  const base = makeRunner();
  const runner = mutateStructured(base, (outcome, args) => {
    if (args.node.kind !== "unit" || args.node.id !== "u1" || !outcome.structured) return undefined;
    const rest = { ...outcome.structured };
    delete rest.pass;
    return { ...outcome, structured: rest };
  });
  const { engine } = makeEngine(dir, runner);
  try {
    await engine.init();
    const campaign = await start(engine);
    const final = await settle(engine, campaign.id);
    assert.equal(final.status, "blocked");
    assert.match(final.blockedReason, /canary 轻量验收未通过/);
    assert.match(final.blockedReason, /structured\.pass 未显式为 true/);
    const u1 = final.nodes.find((node) => node.id === "u1");
    assert.equal(u1.canary.ok, false);
    assert.equal(u1.canary.reasons.some((reason) => reason.includes("structured.pass 未显式为 true")), true);
    const u2 = final.nodes.find((node) => node.id === "u2");
    assert.equal(u2.status, "pending", "canary 未通过不得放开其余单元");
    assert.deepEqual(base.calls.map((call) => call.nodeId), ["u1"], "只有首单元真正执行");
    const kinds = engine.ledger(campaign.id).map((entry) => entry.kind);
    assert.ok(kinds.includes("canary.blocked"));
    assert.equal(kinds.includes("canary.passed"), false);
    assert.equal(engine.verifyLedger().ok, true);
  } finally {
    cleanup();
  }
});

test("engine: canary 首单元显式 pass:true 时放行其余单元并完成", async () => {
  const { dir, cleanup } = withTempDir("agent-cluster-canary-pass-true-");
  const runner = makeRunner();
  const { engine } = makeEngine(dir, runner);
  try {
    await engine.init();
    const campaign = await start(engine);
    const final = await settle(engine, campaign.id);
    assert.equal(final.status, "completed");
    assert.equal(final.canaryDone, true);
    const u1 = final.nodes.find((node) => node.id === "u1");
    assert.equal(u1.canary.ok, true);
    assert.equal(runner.calls.some((call) => call.nodeId === "u2"), true, "canary 通过后 u2 必须执行");
    assert.ok(engine.ledger(campaign.id).some((entry) => entry.kind === "canary.passed"));
  } finally {
    cleanup();
  }
});

test("engine: canary 首单元 running 时 readyNodes 不放开其他单元", async () => {
  const { dir, cleanup } = withTempDir("agent-cluster-canary-ready-");
  const { engine } = makeEngine(dir, makeRunner());
  try {
    await engine.init();
    const campaign = {
      id: "c-canary-ready",
      status: "running",
      policy: { canary: true },
      profile: { concurrency: 4 },
      nodes: [
        { id: "u1", kind: "unit", status: "running", deps: [] },
        { id: "u2", kind: "unit", status: "pending", deps: [] },
        { id: "u3", kind: "unit", status: "pending", deps: [] },
      ],
      units: [],
    };
    assert.deepEqual(engine.readyNodes(campaign), [], "首单元 running 时 canary 未 done，不得排队其他单元");
    campaign.nodes[0].status = "completed";
    assert.deepEqual(engine.readyNodes(campaign).map((node) => node.id), ["u2", "u3"], "首单元结束后才放开");
  } finally {
    cleanup();
  }
});

test("engine: cell 结果无结构化结论时拒绝聚合（groupAccepted 必须显式）", async () => {
  const { dir, cleanup } = withTempDir("agent-cluster-cell-no-structured-");
  const runner = makeRunner({ structured: (ctx) => (ctx.kind === "cell" ? null : undefined) });
  const { engine } = makeEngine(dir, runner);
  try {
    await engine.init();
    const campaign = await start(engine, smallCellRequest());
    const final = await settle(engine, campaign.id);
    assert.equal(final.status, "blocked");
    assert.match(final.blockedReason, /smallCell 聚合未通过/);
    const cell = final.nodes.find((node) => node.kind === "cell");
    assert.equal(cell.cell.accepted, false);
    assert.equal(cell.cell.groupAccepted, false);
    assert.ok(cell.cell.reasons.includes("缺少结构化结论（groupAccepted 必须显式）"), cell.cell.reasons.join("；"));
    assert.ok(final.units.every((unit) => unit.status === "submitted"), "拒绝聚合不得把成员标 accepted");
    assert.ok(engine.ledger(campaign.id).some((entry) => entry.kind === "cell.blocked"));
    assert.equal(engine.ledger(campaign.id).some((entry) => entry.kind === "cell.accepted"), false);
  } finally {
    cleanup();
  }
});

test("engine: cell 显式 groupAccepted:true 且有结构化结论时接受整组", async () => {
  const { dir, cleanup } = withTempDir("agent-cluster-cell-group-accepted-");
  const runner = makeRunner({ structured: (ctx) => (ctx.kind === "cell" ? { groupAccepted: true } : undefined) });
  const { engine } = makeEngine(dir, runner);
  try {
    await engine.init();
    const campaign = await start(engine, smallCellRequest());
    const final = await settle(engine, campaign.id);
    assert.equal(final.status, "completed", final.blockedReason);
    const cell = final.nodes.find((node) => node.kind === "cell");
    assert.equal(cell.cell.groupAccepted, true);
    assert.equal(cell.cell.accepted, true);
    assert.deepEqual(cell.cell.reasons, []);
    assert.equal(final.units.every((unit) => unit.status === "accepted"), true, "接受的组成员必须标 accepted");
    assert.ok(engine.ledger(campaign.id).some((entry) => entry.kind === "cell.accepted"));
  } finally {
    cleanup();
  }
});

test("engine: 审计不通过——blocked 并记录缺失分母/结构化结论", async () => {
  const { dir, cleanup } = withTempDir("agent-cluster-audit-");
  const runner = makeRunner({ auditPass: false });
  const { engine } = makeEngine(dir, runner);
  try {
    await engine.init();
    const campaign = await start(engine, baseRequest({
      plan: DEFAULT_PLAN(),
      risk: "r1",
      policy: { attention: "decision" },
    }));
    const final = await settle(engine, campaign.id);
    assert.equal(final.status, "blocked");
    assert.match(final.blockedReason, /^审计未过：/);
    const auditNode = final.nodes.find((n) => n.kind === "audit");
    assert.equal(auditNode.audit.pass, false);
    assert.equal(auditNode.audit.structuredPass, false);
    assert.equal(final.audit.pass, false, "campaign 投影同步 audit 结论");
    const kinds = engine.ledger(campaign.id).map((e) => e.kind);
    assert.ok(kinds.includes("campaign.blocked"));
    assert.equal(kinds.includes("audit.passed"), false);
    assert.equal(kinds.includes("campaign.completed"), false);
  } finally {
    cleanup();
  }
});

test("engine: pause/resume 状态迁移与账本；再 pause 幂等、resume 后重新启动节点", async () => {
  const { dir, cleanup } = withTempDir("agent-cluster-pause-");
  const runner = makeRunner({ hold: true, withSessionEarly: true });
  const { engine } = makeEngine(dir, runner);
  try {
    await engine.init();
    const campaign = await start(engine);
    await waitFor(() => engine.get(campaign.id)?.nodes.some((n) => n.status === "running"), { label: "running" });

    const paused = engine.pause(campaign.id);
    assert.equal(paused.ok, true);
    assert.equal(paused.campaign.status, "paused");
    assert.equal(engine.get(campaign.id).status, "paused");
    assert.equal(engine.ledger(campaign.id).some((e) => e.kind === "campaign.paused"), true);
    // 先让中断在执行器里落定（节点回到 pending），再 resume；避免 resume 与 abort 竞争
    await waitFor(() => {
      const node = engine.get(campaign.id)?.nodes.find((n) => n.id === "u1");
      return node?.status !== "running";
    }, { label: "aborted node settled" });

    const resumed = engine.resume(campaign.id);
    assert.equal(resumed.ok, true);
    assert.ok(["planned", "running"].includes(resumed.campaign.status));
    // 被暂停时正在跑的节点回到 pending，重新调度后再次启动（attempts 增加）
    await waitFor(() => {
      const node = engine.get(campaign.id)?.nodes.find((n) => n.id === "u1");
      return node?.attempts >= 2;
    }, { label: "u1 restarted" });
    const restarted = engine.get(campaign.id).nodes.find((n) => n.id === "u1");
    assert.ok(restarted.attempts >= 2);
    assert.equal(engine.ledger(campaign.id).some((e) => e.kind === "campaign.resumed"), true);

    const cancelled = engine.cancel(campaign.id);
    assert.equal(cancelled.ok, true);
    assert.equal(engine.get(campaign.id).status, "cancelled");
    runner.release();
    const final = await settle(engine, campaign.id);
    assert.equal(final.status, "cancelled");
    assert.equal(engine.verifyLedger().ok, true);
  } finally {
    runner.release();
    cleanup();
  }
});

test("engine: cancel 停止运行中 campaign，并关闭后续 pause/resume/constrain", async () => {
  const { dir, cleanup } = withTempDir("agent-cluster-cancel-");
  const runner = makeRunner({ hold: true, withSessionEarly: true });
  const { engine } = makeEngine(dir, runner);
  try {
    await engine.init();
    const campaign = await start(engine);
    await waitFor(() => engine.get(campaign.id)?.nodes.some((n) => n.status === "running"), { label: "running" });

    const cancelled = engine.cancel(campaign.id);
    assert.equal(cancelled.ok, true);
    assert.equal(cancelled.campaign.status, "cancelled");
    assert.equal(cancelled.campaign.cancelledAt != null, true);
    assert.equal(cancelled.campaign.nodes.find((n) => n.id === "u1").status, "failed");
    assert.equal(engine.ledger(campaign.id).some((e) => e.kind === "campaign.cancelled"), true);

    assert.equal(engine.pause(campaign.id).ok, false);
    assert.equal(engine.resume(campaign.id).ok, false);
    assert.deepEqual(await engine.addConstraints(campaign.id, ["x"]), { ok: false, error: "campaign is cancelled" });
    assert.deepEqual(await engine.cancel("no-such-campaign"), { ok: false, error: "campaign not found" });

    runner.release();
    const final = await settle(engine, campaign.id);
    assert.equal(final.status, "cancelled");
    const kinds = engine.ledger(campaign.id).map((e) => e.kind);
    assert.equal(kinds.includes("campaign.completed"), false);
  } finally {
    runner.release();
    cleanup();
  }
});

test("engine: 连续任务 listening → addEvent 追加单元并被验收 → 回到 listening", async () => {
  const { dir, cleanup } = withTempDir("agent-cluster-event-");
  const runner = makeRunner();
  const { engine } = makeEngine(dir, runner);
  try {
    await engine.init();
    const campaign = await start(engine, baseRequest({
      plan: DEFAULT_PLAN(),
      taskSpec: { ...baseRequest().taskSpec, duration: "continuous" },
    }));
    const listening = await settle(engine, campaign.id);
    assert.equal(listening.status, "listening");
    assert.equal(listening.eventsAccepted, 0);

    const added = engine.addEvent(campaign.id, "人类补充：再核对一份 2025 年账");
    assert.equal(added.ok, true);
    assert.equal(added.campaign.status, "running");
    const newNode = added.campaign.nodes.find((n) => n.id === "u3");
    assert.ok(newNode);
    assert.deepEqual(newNode.deps, ["u2"]);
    const verifyNode = added.campaign.nodes.find((n) => n.kind === "verify");
    assert.equal(verifyNode.verifies.includes("u3"), true);
    assert.equal(engine.ledger(campaign.id).some((e) => e.kind === "campaign.event"), true);

    const final = await settle(engine, campaign.id);
    assert.equal(final.status, "listening");
    assert.equal(final.eventsAccepted, 1);
    assert.deepEqual(final.units.map((u) => u.status), ["accepted", "accepted", "accepted"]);
    assert.equal(final.mission?.complete, false); // listening 阶段 mission 尚未完成
    assert.equal(final.nodes.filter((n) => n.kind === "unit").length, 3);

    // 非 listening/running 的 campaign 不再接收事件
    const oneShot = await start(engine, baseRequest({ plan: { units: [{ title: "单", prompt: "做" }], verify: true } }));
    const done = await settle(engine, oneShot.id);
    assert.equal(done.status, "completed");
    assert.equal(engine.addEvent(oneShot.id, "迟到的消息").ok, false);
    assert.equal(engine.addEvent("no-such-campaign", "x").ok, false);
  } finally {
    cleanup();
  }
});

test("engine: r2 待审批时 resume 被拒，approve 发放受限 grant 后放行完成", async () => {
  const { dir, cleanup } = withTempDir("agent-cluster-approval-");
  const runner = makeRunner();
  const { engine } = makeEngine(dir, runner);
  try {
    await engine.init();
    const campaign = await start(engine, baseRequest({ plan: DEFAULT_PLAN(), policy: { autonomy: "strict" }, taskSpec: { ...baseRequest().taskSpec, risk: "r2" } }));
    const awaiting = await settle(engine, campaign.id);
    assert.equal(awaiting.status, "awaiting-human");
    assert.equal(awaiting.approvals.length, 1);
    const request = awaiting.approvals[0];
    assert.equal(request.state, "pending");
    assert.equal(request.action, "campaign.launch");
    assert.equal(request.risk, "r2");
    assert.ok(request.expiresAt > Date.now());
    assert.equal(engine.ledger(campaign.id).some((e) => e.kind === "approval.requested"), true);

    const resumeRejected = engine.resume(campaign.id);
    assert.deepEqual(resumeRejected, { ok: false, error: "awaiting human approval; approve first" });
    assert.equal(engine.pause(campaign.id).ok, true);
    // 从 paused 恢复会重新走 launch 门，但没有 granted grant 时仍回到 awaiting-human
    assert.equal(engine.resume(campaign.id).ok, true);
    await waitFor(() => engine.get(campaign.id)?.status === "awaiting-human", { label: "awaiting-human again" });
    assert.equal(engine.get(campaign.id).approvals.length, 1); // 不重复发放审批请求

    const approved = engine.approve(campaign.id, { approver: "human" });
    assert.equal(approved.ok, true);
    assert.equal(approved.grant.action, "campaign.launch");
    assert.equal(approved.grant.policyVersion, campaign.policyVersion);
    assert.equal(approved.grant.approver, "human");
    assert.equal(engine.ledger(campaign.id).some((e) => e.kind === "approval.granted"), true);
    assert.equal(engine.get(campaign.id).humanApproved, true);
    assert.equal(engine.get(campaign.id).approvals.some((a) => a.state === "grant"), true);

    const final = await settle(engine, campaign.id);
    assert.equal(final.status, "completed");
    // 没有重复发放
    assert.equal(engine.approve(campaign.id).ok, false);
  } finally {
    cleanup();
  }
});

test("engine: 计划超出分母上限时拒绝启动并落 blocked 事件", async () => {
  const { dir, cleanup } = withTempDir("agent-cluster-denominator-");
  const runner = makeRunner();
  const { engine } = makeEngine(dir, runner);
  try {
    await engine.init();
    const result = await engine.startCampaign(baseRequest({
      taskSpec: { ...baseRequest().taskSpec, units: 1, independentUnits: 1 },
    }));
    assert.equal(result.ok, false);
    assert.ok(result.errors.some((message) => /exceed|units/.test(message)));
    assert.equal(result.campaign.status, "blocked");
    assert.equal(engine.get(result.campaign.id).status, "blocked");
    assert.equal(engine.ledger(result.campaign.id).some((e) => e.kind === "campaign.blocked"), true);
    assert.equal(engine.verifyLedger().ok, true);
  } finally {
    cleanup();
  }
});

test("engine: list/summary 返回索引摘要而不是完整节点树", async () => {
  const { dir, cleanup } = withTempDir("agent-cluster-index-");
  const runner = makeRunner();
  const { engine } = makeEngine(dir, runner);
  try {
    await engine.init();
    const campaign = await start(engine);
    const final = await settle(engine, campaign.id);
    assert.equal(final.status, "completed");
    const summary = engine.summary(campaign.id);
    assert.equal(summary.id, campaign.id);
    assert.equal(summary.units, "2/2");
    assert.equal(summary.acceptedUnits, 2);
    assert.equal(summary.nodes, 4);
    assert.equal(Array.isArray(summary.nodes), false);
    assert.deepEqual(summary.tokens, { input: 40, output: 20 });
    assert.equal(engine.summary("no-such-campaign"), null);
    const listed = engine.list();
    assert.equal(listed.length >= 1, true);
    assert.equal(listed.every((item) => !Array.isArray(item.nodes)), true);
    assert.equal(engine.get("no-such-campaign"), null);
  } finally {
    cleanup();
  }
});
