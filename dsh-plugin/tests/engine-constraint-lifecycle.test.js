/**
 * engine-constraint-lifecycle.test.js — task-29 约束生命周期与 strict 按节点判据。
 *
 * 覆盖：
 * - running 投递矩阵：scope 命中才投递、nextNode 不打断、nextTurn 走 steer、
 *   immediate+blocking 落安全点、无法投递记 deliveryFailed、legacy 兼容；
 * - completed 节点失效矩阵：none 只登记、retry 重跑、reverify 重开验收、reapprove 挂审批；
 * - campaign.invalidations / 账本持久化；
 * - strictEnvelope 下不得再用 campaign.executionRevision 全局相等判 producer stale，
 *   必需检查集/addenda 按每个 unit 的 producer scope 逐节点判定。
 */
import assert from "node:assert/strict";
import test from "node:test";
import {
  MODEL_CATALOG,
  baseRequest,
  makeEngine,
  makeRunner,
  settle,
  waitFor,
  withTempDir,
} from "./fake-runner.mjs";

let craftedSeq = 0;

function constraintOperation(over = {}) {
  return {
    operationId: `co_${String(++craftedSeq).padStart(12, "0")}`,
    action: "add",
    constraint: {
      text: "task-29 约束",
      enforcement: ["prompt", "checklist"],
      validation: "semantic",
      rule: null,
      blocking: true,
      scope: { type: "campaign", ids: [] },
      timing: { from: "nextTurn", onChange: "none" },
      ...(over.constraint || {}),
    },
    ...Object.fromEntries(Object.entries(over).filter(([key]) => key !== "constraint")),
  };
}

function craftedCampaign(over = {}) {
  const id = `c_crafted_${++craftedSeq}`;
  return {
    id,
    version: 1,
    objective: "约束生命周期手工 campaign",
    status: "running",
    stage: "S1",
    createdAt: "2026-12-14T00:00:00.000Z",
    updatedAt: "2026-12-14T00:00:00.000Z",
    workspace: { path: "/tmp/agent-cluster-crafted" },
    policy: {},
    nodes: [
      {
        id: "u1", kind: "unit", title: "一", taskText: "a", deps: [], status: "running", sessionId: "sess-u1", writeScope: null,
      },
      {
        id: "u2", kind: "unit", title: "二", taskText: "b", deps: [], status: "running", sessionId: "sess-u2", writeScope: null,
      },
    ],
    constraints: [],
    constraintState: {
      revision: "cr_0000000000000000", hash: "h", active: [], history: [],
    },
    approvals: [],
    events: [],
    units: [],
    questions: [],
    reports: [],
    gates: {},
    ...over,
  };
}

function completedCrafted(over = {}) {
  return craftedCampaign({
    status: "completed",
    nodes: [
      {
        id: "u1", kind: "unit", title: "一", taskText: "a", deps: [], status: "completed", sessionId: "sess-u1", attempts: 1, result: { hash: "a".repeat(64) },
      },
      {
        id: "u2", kind: "unit", title: "二", taskText: "b", deps: [], status: "completed", sessionId: "sess-u2", attempts: 1, result: { hash: "b".repeat(64) },
      },
    ],
    ...over,
  });
}

/** 与 engine 同口径：active 且 blocking、且未显式声明 onChange=none 的约束。 */
function activeBlocking(campaign) {
  return (campaign.constraintState?.active || []).filter((constraint) => constraint.status === "active"
    && constraint.blocking === true
    && constraint.timing?.onChange !== "none");
}

function deliveryAddenda(campaign) {
  const list = [];
  for (const node of campaign.nodes || []) {
    for (const addendum of node.deliveryState?.addenda || []) list.push(addendum);
  }
  return list;
}

/**
 * 严格模式 envelope：executionRevision 必须固定为 attempt 启动时的快照
 * （addConstraints 会推高 campaign.executionRevision，不能用当前值）。
 * verify 可按 opts.checks 只提交部分 constraintId；单位/验收可回执 addenda。
 */
function buildEnvelope(ctx, options = {}) {
  const { node, campaign } = ctx;
  const envelope = {
    executionRevision: node.executionRevision || campaign.executionRevision,
  };
  if (node.kind === "verify") {
    let ids;
    if (typeof options.checks === "function") ids = options.checks(campaign, ctx);
    else if (options.checks === "none") ids = [];
    else ids = activeBlocking(campaign).map((constraint) => constraint.id);
    envelope.constraintChecks = ids.map((id) => ({ constraintId: id, ok: true, evidenceIds: [] }));
    if (options.ackVerifyAddenda) {
      envelope.addenda = deliveryAddenda(campaign).map((addendum) => ({
        deliveryId: addendum.deliveryId,
        constraintRevision: addendum.constraintRevision,
        operationIds: addendum.operationIds || addendum.constraintIds,
        acknowledged: true,
      }));
    }
  } else if (node.kind === "unit" && options.ackProducerAddenda) {
    envelope.addenda = (node.deliveryState?.addenda || []).map((addendum) => ({
      deliveryId: addendum.deliveryId,
      constraintRevision: addendum.constraintRevision,
      operationIds: addendum.operationIds || addendum.constraintIds,
      acknowledged: true,
    }));
  }
  return envelope;
}

/**
 * 可控假执行器：按 node.id/kind 挂 gate；unit 在 execute 前注入 sessionId，让
 * addConstraints 能在节点“运行中”投递（fake-runner 的 withSessionEarly 在 inner.execute 内才生效）。
 */
function gatedRunner(options = {}) {
  const { hold = [], envelope = {}, ...rest } = options;
  const inner = makeRunner({
    ...rest,
    envelope: (ctx) => buildEnvelope(ctx, envelope),
  });
  const gates = new Map();
  for (const key of hold) gates.set(key, { opened: false, waiters: [] });
  return {
    calls: inner.calls,
    steerCalls: inner.steerCalls,
    release(key) {
      const gate = gates.get(key);
      if (!gate || gate.opened) return;
      gate.opened = true;
      for (const resolve of gate.waiters.splice(0)) resolve();
    },
    async execute(args) {
      const node = args.node;
      if (node.kind === "unit" && !node.sessionId) node.sessionId = `sess-${node.id}`;
      const gate = gates.get(node.id) || gates.get(node.kind);
      if (gate && !gate.opened) {
        await new Promise((resolve) => gate.waiters.push(resolve));
      }
      return inner.execute(args);
    },
    steerNode(sessionId, text) {
      return inner.steerNode(sessionId, text);
    },
  };
}

async function bootPlain(options = {}) {
  const { dir, cleanup } = withTempDir("agent-cluster-constraint-");
  const runner = options.runner || makeRunner();
  const { engine } = makeEngine(dir, runner);
  await engine.init();
  return {
    dir, cleanup, runner, engine,
  };
}

async function bootStrict(options = {}) {
  const { dir, cleanup } = withTempDir("agent-cluster-constraint-strict-");
  const runner = gatedRunner(options.runner || {});
  const { engine } = makeEngine(dir, runner, {
    modelCatalog: MODEL_CATALOG,
    strictEnvelope: true,
  });
  await engine.init();
  const started = await engine.startCampaign(baseRequest({
    plan: { ...baseRequest().plan, integrate: { prompt: "汇总两份结论并核对严格模式下的证据链" }, verify: true },
  }));
  assert.equal(started.ok, true, started.campaign?.blockedReason || JSON.stringify(started.errors));
  return {
    dir, cleanup, runner, engine, id: started.campaign.id,
  };
}

function saveCrafted(engine, campaign) {
  engine.store.saveCampaign(campaign, "test.crafted", {});
  return campaign;
}

// ---------------------------------------------------------------------------
// running 投递矩阵
// ---------------------------------------------------------------------------

test("constraint-lifecycle: scope 外的 running 节点不投递、不 steer", async () => {
  const { dir, cleanup, runner, engine } = await bootPlain();
  try {
    const campaign = saveCrafted(engine, craftedCampaign());
    const result = await engine.addConstraints(campaign.id, {
      operations: [constraintOperation({
        constraint: {
          text: "只补 u1", blocking: false, scope: { type: "node", ids: ["u1"] }, timing: { from: "nextTurn", onChange: "none" },
        },
      })],
    });
    assert.equal(result.ok, true, result.error);
    assert.deepEqual(result.delivered.map((item) => item.nodeId), ["u1"]);
    assert.equal(result.delivered[0].delivery, "inline");
    assert.equal(runner.steerCalls.length, 1);
    assert.equal(runner.steerCalls[0].sessionId, "sess-u1");
    const current = engine.get(campaign.id);
    assert.equal(current.nodes.find((node) => node.id === "u1").deliveryState.delivery, "inline");
    assert.equal(current.nodes.find((node) => node.id === "u2").deliveryState, undefined);
  } finally {
    engine.close();
    cleanup();
  }
});

test("constraint-lifecycle: nextNode 不打断当前回合、不 steer，只记 deliveryState", async () => {
  const { dir, cleanup, runner, engine } = await bootPlain();
  try {
    const campaign = saveCrafted(engine, craftedCampaign());
    const result = await engine.addConstraints(campaign.id, {
      operations: [constraintOperation({
        constraint: {
          text: "下个节点再读", blocking: true, scope: { type: "node", ids: ["u1"] }, timing: { from: "nextNode", onChange: "none" },
        },
      })],
    });
    assert.equal(result.ok, true, result.error);
    assert.equal(runner.steerCalls.length, 0);
    assert.equal(result.delivered[0].delivery, "nextNode");
    const node = engine.get(campaign.id).nodes.find((item) => item.id === "u1");
    assert.equal(node.deliveryState.delivery, "nextNode");
    assert.equal(node.deliveryState.deliveryFailed, false);
    assert.deepEqual(node.deliveryState.operationIds, [result.effective[0].id]);
    assert.equal(node.deliveryState.addenda[0].acknowledged, false);
  } finally {
    engine.close();
    cleanup();
  }
});

test("constraint-lifecycle: nextTurn 走 steer 并在账本记录投递", async () => {
  const { dir, cleanup, runner, engine } = await bootPlain();
  try {
    const campaign = saveCrafted(engine, craftedCampaign());
    const result = await engine.addConstraints(campaign.id, {
      operations: [constraintOperation({
        constraint: {
          text: "下一回合读", blocking: true, scope: { type: "node", ids: ["u1"] }, timing: { from: "nextTurn", onChange: "reverify" },
        },
      })],
    });
    assert.equal(result.ok, true, result.error);
    assert.equal(runner.steerCalls.length, 1);
    assert.equal(result.delivered[0].delivery, "inline");
    assert.match(result.delivered[0].deliveryId, /^dlv_/);
    const entry = engine.ledger(campaign.id).filter((item) => item.kind === "campaign.constraint").at(-1);
    assert.equal(entry.payload.delivered.length, 1);
    assert.equal(entry.payload.delivered[0].nodeId, "u1");
  } finally {
    engine.close();
    cleanup();
  }
});

test("constraint-lifecycle: 无 session 的 running 节点记 deliveryFailed", async () => {
  const { dir, cleanup, runner, engine } = await bootPlain();
  try {
    const campaign = saveCrafted(engine, craftedCampaign({
      nodes: [{
        id: "u1", kind: "unit", title: "一", taskText: "a", deps: [], status: "running", sessionId: null,
      }],
    }));
    const result = await engine.addConstraints(campaign.id, {
      operations: [constraintOperation({
        constraint: {
          text: "无法投递", blocking: true, scope: { type: "node", ids: ["u1"] }, timing: { from: "nextTurn", onChange: "reverify" },
        },
      })],
    });
    assert.equal(result.ok, true, result.error);
    assert.equal(result.delivered[0].delivery, "failed");
    assert.equal(result.delivered[0].deliveryFailed, true);
    assert.equal(runner.steerCalls.length, 0);
    const node = engine.get(campaign.id).nodes[0];
    assert.equal(node.deliveryState.deliveryFailed, true);
    assert.match(node.deliveryState.error, /session missing/);
  } finally {
    engine.close();
    cleanup();
  }
});

test("constraint-lifecycle: immediate+blocking 不 steer，落 pendingSafetyPause", async () => {
  const { dir, cleanup, runner, engine } = await bootPlain();
  try {
    const campaign = saveCrafted(engine, craftedCampaign({
      nodes: [{
        id: "u1", kind: "unit", title: "一", taskText: "a", deps: [], status: "running", sessionId: "sess-u1",
      }],
    }));
    const result = await engine.addConstraints(campaign.id, {
      operations: [constraintOperation({
        constraint: {
          text: "立即生效但需安全点", blocking: true, scope: { type: "campaign", ids: [] }, timing: { from: "immediate", onChange: "reverify" },
        },
      })],
    });
    assert.equal(result.ok, true, result.error);
    assert.equal(runner.steerCalls.length, 0);
    assert.equal(result.delivered[0].delivery, "safety-pause");
    const current = engine.get(campaign.id);
    assert.equal(current.pendingSafetyPause.state, "pending");
    assert.deepEqual(current.pendingSafetyPause.nodeIds, ["u1"]);
    assert.deepEqual(current.pendingSafetyPause.constraintIds, [result.effective[0].id]);
  } finally {
    engine.close();
    cleanup();
  }
});

test("constraint-lifecycle: 安全点在 running 全部结束后暂停并 persist", async () => {
  const { dir, cleanup, engine } = await bootPlain();
  try {
    const campaign = saveCrafted(engine, craftedCampaign({
      nodes: [{
        id: "u1", kind: "unit", title: "一", taskText: "a", deps: [], status: "running", sessionId: "sess-u1",
      }],
    }));
    const added = await engine.addConstraints(campaign.id, {
      operations: [constraintOperation({
        constraint: {
          text: "安全点约束", blocking: true, scope: { type: "campaign", ids: [] }, timing: { from: "immediate", onChange: "retry" },
        },
      })],
    });
    assert.equal(added.ok, true, added.error);
    const current = engine.get(campaign.id);
    current.nodes[0].status = "completed";
    const progressed = await engine.step(current, new AbortController().signal);
    assert.equal(progressed, false);
    const paused = engine.get(campaign.id);
    assert.equal(paused.status, "paused");
    assert.equal(paused.pendingSafetyPause.state, "applied");
    assert.ok(paused.pendingSafetyPause.appliedAt);
    const safety = engine.ledger(campaign.id).filter((item) => item.kind === "campaign.safety-pause");
    assert.equal(safety.length, 1);
    assert.deepEqual(safety[0].payload.nodeIds, ["u1"]);
  } finally {
    engine.close();
    cleanup();
  }
});

test("constraint-lifecycle: immediate+non-blocking 直接 steer，不落安全点", async () => {
  const { dir, cleanup, runner, engine } = await bootPlain();
  try {
    const campaign = saveCrafted(engine, craftedCampaign({
      nodes: [{
        id: "u1", kind: "unit", title: "一", taskText: "a", deps: [], status: "running", sessionId: "sess-u1",
      }],
    }));
    const result = await engine.addConstraints(campaign.id, {
      operations: [constraintOperation({
        constraint: {
          text: "立即生效非阻断", blocking: false, scope: { type: "campaign", ids: [] }, timing: { from: "immediate", onChange: "none" },
        },
      })],
    });
    assert.equal(result.ok, true, result.error);
    assert.equal(runner.steerCalls.length, 1);
    assert.equal(result.delivered[0].delivery, "inline");
    assert.equal(engine.get(campaign.id).pendingSafetyPause, undefined);
  } finally {
    engine.close();
    cleanup();
  }
});

test("constraint-lifecycle: none 的 invalidation 同样按 scope 隔离", async () => {
  const { dir, cleanup, engine } = await bootPlain();
  try {
    const campaign = saveCrafted(engine, completedCrafted());
    const result = await engine.addConstraints(campaign.id, {
      operations: [constraintOperation({
        constraint: {
          text: "只登记 u1", blocking: true, scope: { type: "node", ids: ["u1"] }, timing: { from: "nextNode", onChange: "none" },
        },
      })],
    });
    assert.equal(result.ok, true, result.error);
    const current = engine.get(campaign.id);
    assert.deepEqual(current.invalidations.map((item) => [item.nodeId, item.invalidation]), [["u1", "none"]]);
    assert.equal(current.nodes.find((node) => node.id === "u2").status, "completed");
  } finally {
    engine.close();
    cleanup();
  }
});

test("constraint-lifecycle: 真实执行环安全点在 running 结束前不提前收口", async () => {
  const { dir, cleanup, runner, engine } = await bootPlain({ runner: gatedRunner({ hold: ["u1"] }) });
  try {
    const started = await engine.startCampaign(baseRequest());
    assert.equal(started.ok, true, started.campaign?.blockedReason || JSON.stringify(started.errors));
    const id = started.campaign.id;
    await waitFor(() => engine.get(id)?.nodes.some(
      (node) => node.id === "u1" && node.status === "running" && node.sessionId,
    ), { label: "u1 在跑" });
    const added = await engine.addConstraints(id, {
      operations: [constraintOperation({
        constraint: {
          text: "安全点集成", blocking: true, scope: { type: "campaign", ids: [] }, timing: { from: "immediate", onChange: "none" },
        },
      })],
    });
    assert.equal(added.ok, true, added.error);
    assert.equal(added.delivered[0].delivery, "safety-pause");
    runner.release("u1");
    const final = await settle(engine, id);
    assert.equal(final.status, "paused");
    assert.equal(final.pendingSafetyPause.state, "applied");
    assert.equal(final.nodes.find((node) => node.id === "u2").status, "pending");
    assert.equal(engine.ledger(id).filter((entry) => entry.kind === "campaign.safety-pause").length, 1);
  } finally {
    engine.close();
    cleanup();
  }
});

test("constraint-lifecycle: legacy 字符串入参保持旧投递契约（直接 steer）", async () => {
  const { dir, cleanup, runner, engine } = await bootPlain();
  try {
    const campaign = saveCrafted(engine, craftedCampaign({
      nodes: [{
        id: "u1", kind: "unit", title: "一", taskText: "a", deps: [], status: "running", sessionId: "sess-u1",
      }],
    }));
    const result = await engine.addConstraints(campaign.id, ["统一用中文口径"]);
    assert.equal(result.ok, true, result.error);
    assert.deepEqual(result.delivered.map((item) => item.nodeId), ["u1"]);
    assert.equal(result.delivered[0].delivery, "inline");
    assert.equal(runner.steerCalls.length, 1);
  } finally {
    engine.close();
    cleanup();
  }
});

// ---------------------------------------------------------------------------
// completed 节点失效矩阵
// ---------------------------------------------------------------------------

test("constraint-lifecycle: completed campaign 的 legacy 入参仍按旧契约拒绝", async () => {
  const { dir, cleanup, engine } = await bootPlain();
  try {
    const campaign = saveCrafted(engine, completedCrafted());
    const result = await engine.addConstraints(campaign.id, ["补一条"]);
    assert.deepEqual(result, { ok: false, error: "campaign is completed" });
  } finally {
    engine.close();
    cleanup();
  }
});

test("constraint-lifecycle: completed campaign 拒绝未声明 onChange 的结构化 operation", async () => {
  const { dir, cleanup, engine } = await bootPlain();
  try {
    const campaign = saveCrafted(engine, completedCrafted());
    const result = await engine.addConstraints(campaign.id, {
      operations: [constraintOperation({
        constraint: {
          text: "没有失效语义", scope: { type: "node", ids: ["u1"] }, timing: { from: "nextNode" },
        },
      })],
    });
    assert.deepEqual(result, { ok: false, error: "campaign is completed" });
  } finally {
    engine.close();
    cleanup();
  }
});

test("constraint-lifecycle: none 只登记 invalidation，不改已 completed 节点", async () => {
  const { dir, cleanup, engine } = await bootPlain();
  try {
    const campaign = saveCrafted(engine, completedCrafted());
    const result = await engine.addConstraints(campaign.id, {
      operations: [constraintOperation({
        constraint: {
          text: "只登记不重跑", blocking: true, scope: { type: "node", ids: ["u1"] }, timing: { from: "nextNode", onChange: "none" },
        },
      })],
    });
    assert.equal(result.ok, true, result.error);
    const current = engine.get(campaign.id);
    const u1 = current.nodes.find((node) => node.id === "u1");
    assert.equal(u1.status, "completed");
    assert.equal(u1.attempts, 1);
    assert.equal(campaign.status, "completed");
    assert.equal(current.invalidations.length, 1);
    assert.deepEqual(current.invalidations[0], {
      constraintId: result.effective[0].id,
      nodeId: "u1",
      invalidation: "none",
      revision: current.constraintRevision,
      at: current.invalidations[0].at,
    });
    assert.match(current.invalidations[0].at, /^\d{4}-\d{2}-\d{2}T/);
    assert.deepEqual(result.invalidations, [{
      constraintId: result.effective[0].id, nodeId: "u1", invalidation: "none",
    }]);
    const entry = engine.ledger(campaign.id).filter((item) => item.kind === "campaign.constraint").at(-1);
    assert.equal(entry.payload.invalidations[0].nodeId, "u1");
    assert.equal(entry.payload.invalidations[0].invalidation, "none");
  } finally {
    engine.close();
    cleanup();
  }
});

test("constraint-lifecycle: retry 把 completed 节点回 pending 并重跑到 completed", async () => {
  const ctx = await bootStrict();
  const { runner, engine, id } = ctx;
  try {
    const finished = await settle(engine, id);
    assert.equal(finished.status, "completed", finished.blockedReason);
    const before = engine.get(id);
    const oldU1 = before.nodes.find((node) => node.id === "u1");
    const oldHash = oldU1.result.hash;
    const oldSummary = oldU1.result.summary;
    const oldU2Attempts = before.nodes.find((node) => node.id === "u2").attempts;

    const added = await engine.addConstraints(id, {
      operations: [constraintOperation({
        constraint: {
          text: "u1 重新产出", blocking: true, scope: { type: "node", ids: ["u1"] }, timing: { from: "nextTurn", onChange: "retry" },
        },
      })],
    });
    assert.equal(added.ok, true, added.error);
    const final = await settle(engine, id);
    assert.equal(final.status, "completed", final.blockedReason);
    const u1 = final.nodes.find((node) => node.id === "u1");
    assert.equal(u1.status, "completed");
    assert.equal(u1.attempts, 2);
    assert.equal(u1.retryHistory.length, 1);
    assert.equal(u1.retryHistory[0].attempts, 1);
    assert.equal(u1.retryHistory[0].resultHash, oldHash);
    assert.equal(u1.retryHistory[0].result.summary, oldSummary);
    assert.equal(u1.previousAttempt.result.summary, oldSummary);
    assert.equal(final.nodes.find((node) => node.id === "u2").attempts, oldU2Attempts);
    assert.equal(final.units.every((unit) => unit.status === "accepted"), true);
    assert.equal(final.invalidations[0].invalidation, "retry");
    assert.equal(runner.steerCalls.length, 0);
  } finally {
    engine.close();
    ctx.cleanup();
  }
});

test("constraint-lifecycle: reverify 重开 verify、保留旧 attempt/结果", async () => {
  const ctx = await bootStrict();
  const { engine, id } = ctx;
  try {
    const finished = await settle(engine, id);
    assert.equal(finished.status, "completed", finished.blockedReason);
    const before = engine.get(id);
    const oldVerify = before.nodes.find((node) => node.kind === "verify");
    const oldHash = oldVerify.result.hash;
    const oldSummary = oldVerify.result.summary;
    const oldAttempts = oldVerify.attempts;

    const added = await engine.addConstraints(id, {
      operations: [constraintOperation({
        constraint: {
          text: "u1 需要重新验收", blocking: true, scope: { type: "node", ids: ["u1"] }, timing: { from: "nextTurn", onChange: "reverify" },
        },
      })],
    });
    assert.equal(added.ok, true, added.error);
    const final = await settle(engine, id);
    assert.equal(final.status, "completed", final.blockedReason);
    const verify = final.nodes.find((node) => node.kind === "verify");
    assert.equal(verify.attempts, oldAttempts + 1);
    assert.equal(verify.retryHistory.length, 1);
    assert.equal(verify.retryHistory[0].resultHash, oldHash);
    assert.equal(verify.previousAttempt.resultHash, oldHash);
    assert.equal(verify.previousAttempt.result.summary, oldSummary);
    assert.equal(verify.previousAttempt.attempts, oldAttempts);
    assert.equal(final.units.every((unit) => unit.status === "accepted"), true);
    assert.equal(final.invalidations[0].invalidation, "stale");
  } finally {
    engine.close();
    ctx.cleanup();
  }
});

test("constraint-lifecycle: reapprove 进入 awaiting-human 且不执行节点", async () => {
  const ctx = await bootStrict();
  const { engine, id } = ctx;
  try {
    const finished = await settle(engine, id);
    assert.equal(finished.status, "completed", finished.blockedReason);
    const before = engine.get(id);

    const added = await engine.addConstraints(id, {
      operations: [constraintOperation({
        constraint: {
          text: "需要重新审批", blocking: true, scope: { type: "node", ids: ["u1"] }, timing: { from: "nextTurn", onChange: "reapprove" },
        },
      })],
    });
    assert.equal(added.ok, true, added.error);
    const current = engine.get(id);
    assert.equal(current.status, "awaiting-human");
    assert.match(current.awaitingReason, /constraint_reapprove:/);
    assert.equal(current.approvals.some((approval) => approval.state === "pending"
      && approval.action === "campaign.launch"), true);
    assert.equal(current.nodes.find((node) => node.kind === "verify").attempts,
      before.nodes.find((node) => node.kind === "verify").attempts);
    assert.equal(current.invalidations[0].invalidation, "reapprove");
    assert.equal(current.units.every((unit) => unit.status === "accepted"), true);
  } finally {
    engine.close();
    ctx.cleanup();
  }
});

test("constraint-lifecycle: reapprove 未获 grant 时 schedule 不执行任何节点", async () => {
  const ctx = await bootStrict();
  const { engine, id } = ctx;
  try {
    await settle(engine, id);
    await engine.addConstraints(id, {
      operations: [constraintOperation({
        constraint: {
          text: "等审批", blocking: true, scope: { type: "node", ids: ["u1"] }, timing: { from: "nextTurn", onChange: "reapprove" },
        },
      })],
    });
    const verifyAttempts = engine.get(id).nodes.find((node) => node.kind === "verify").attempts;
    engine.schedule(engine.get(id));
    await new Promise((resolve) => setTimeout(resolve, 60));
    const current = engine.get(id);
    assert.equal(current.status, "awaiting-human");
    assert.equal(current.nodes.find((node) => node.kind === "verify").attempts, verifyAttempts);
  } finally {
    engine.close();
    ctx.cleanup();
  }
});

test("constraint-lifecycle: campaign.invalidations 含 revision/at 且账本有事件", async () => {
  const ctx = await bootStrict();
  const { engine, id } = ctx;
  try {
    await settle(engine, id);
    const result = await engine.addConstraints(id, {
      operations: [constraintOperation({
        constraint: {
          text: "只登记 u2", blocking: false, scope: { type: "node", ids: ["u2"] }, timing: { from: "nextNode", onChange: "none" },
        },
      })],
    });
    const current = engine.get(id);
    assert.equal(result.ok, true, result.error);
    assert.equal(current.invalidations.length, 1);
    const record = current.invalidations[0];
    assert.deepEqual(Object.keys(record).sort(), ["at", "constraintId", "invalidation", "nodeId", "revision"]);
    assert.equal(record.nodeId, "u2");
    assert.equal(record.revision, current.constraintRevision);
    assert.match(record.revision, /^cr_[0-9a-f]{16}$/);
    const entry = engine.ledger(id).filter((item) => item.kind === "campaign.constraint").at(-1);
    assert.equal(entry.payload.invalidations.length, 1);
    assert.equal(entry.payload.invalidations[0].at, record.at);
    assert.equal(entry.payload.revision, current.constraintRevision);
  } finally {
    engine.close();
    ctx.cleanup();
  }
});

// ---------------------------------------------------------------------------
// strict：按节点判定，不做全局 revision 失效
// ---------------------------------------------------------------------------

test("constraint-lifecycle: verify 运行中新增 scope 外 none 约束不把 u1 判版本过期", async () => {
  const ctx = await bootStrict({ runner: { hold: ["verify"] } });
  const { runner, engine, id } = ctx;
  try {
    await waitFor(() => {
      const current = engine.get(id);
      return current?.nodes.some((node) => node.kind === "verify" && node.status === "running");
    }, { label: "verify 在跑" });
    const added = await engine.addConstraints(id, {
      operations: [constraintOperation({
        constraint: {
          text: "只对 u2 的说明", blocking: false, scope: { type: "node", ids: ["u2"] }, timing: { from: "nextNode", onChange: "none" },
        },
      })],
    });
    assert.equal(added.ok, true, added.error);
    runner.release("verify");
    const final = await settle(engine, id);
    assert.equal(final.status, "completed", final.blockedReason);
    assert.equal(final.units.every((unit) => unit.status === "accepted"), true);
    const verify = final.nodes.find((node) => node.kind === "verify");
    assert.deepEqual(verify.envelopeErrors, []);
    assert.equal(verify.verification.reasons.some((reason) => reason.includes("产物版本过期")), false);
    assert.deepEqual(final.invalidations.map((item) => [item.nodeId, item.invalidation]), [["u2", "none"]]);
  } finally {
    engine.close();
    ctx.cleanup();
  }
});

test("constraint-lifecycle: scope 只命中 u1 时 u2 不被 rejected（strict）", async () => {
  const ctx = await bootStrict();
  const { engine, id } = ctx;
  try {
    await settle(engine, id);
    await engine.addConstraints(id, {
      operations: [constraintOperation({
        constraint: {
          text: "只重验 u1", blocking: true, scope: { type: "node", ids: ["u1"] }, timing: { from: "nextTurn", onChange: "reverify" },
        },
      })],
    });
    const final = await settle(engine, id);
    assert.equal(final.status, "completed", final.blockedReason);
    assert.equal(final.units.every((unit) => unit.status === "accepted"), true);
    assert.equal(final.nodes.find((node) => node.kind === "verify").verification.reasons.length, 0);
  } finally {
    engine.close();
    ctx.cleanup();
  }
});

test("constraint-lifecycle: scope 只命中 u2 时 u1 不被 rejected（strict）", async () => {
  const ctx = await bootStrict();
  const { engine, id } = ctx;
  try {
    await settle(engine, id);
    await engine.addConstraints(id, {
      operations: [constraintOperation({
        constraint: {
          text: "只重验 u2", blocking: true, scope: { type: "node", ids: ["u2"] }, timing: { from: "nextTurn", onChange: "reverify" },
        },
      })],
    });
    const final = await settle(engine, id);
    assert.equal(final.status, "completed", final.blockedReason);
    assert.equal(final.units.every((unit) => unit.status === "accepted"), true);
  } finally {
    engine.close();
    ctx.cleanup();
  }
});

test("constraint-lifecycle: 缺 blocking constraintCheck 时仅命中的 unit 被拒（strict）", async () => {
  const ctx = await bootStrict({
    runner: {
      envelope: {
        checks: (campaign) => activeBlocking(campaign)
          .filter((constraint) => constraint.scope?.type === "node" && (constraint.scope.ids || []).includes("u1"))
          .map((constraint) => constraint.id),
      },
    },
  });
  const { engine, id } = ctx;
  try {
    await settle(engine, id);
    const added = await engine.addConstraints(id, {
      operations: [
        constraintOperation({
          constraint: {
            text: "u1 校验", blocking: true, scope: { type: "node", ids: ["u1"] }, timing: { from: "nextTurn", onChange: "reverify" },
          },
        }),
        constraintOperation({
          constraint: {
            text: "u2 校验", blocking: true, scope: { type: "node", ids: ["u2"] }, timing: { from: "nextTurn", onChange: "reverify" },
          },
        }),
      ],
    });
    assert.equal(added.ok, true, added.error);
    const final = await settle(engine, id);
    assert.equal(final.status, "blocked");
    assert.match(final.blockedReason, /u2: 缺少约束检查：/);
    assert.equal(final.blockedReason.includes("u1: 缺少约束检查"), false);
    const units = new Map(final.units.map((unit) => [unit.id, unit.status]));
    assert.equal(units.get("u1"), "accepted");
    assert.equal(units.get("u2"), "rejected");
  } finally {
    engine.close();
    ctx.cleanup();
  }
});

test("constraint-lifecycle: non-blocking 与显式 onChange=none 约束不导致 rejected（strict）", async () => {
  const ctx = await bootStrict({ runner: { envelope: { checks: "none" } } });
  const { engine, id } = ctx;
  try {
    await settle(engine, id);
    await engine.addConstraints(id, {
      operations: [
        constraintOperation({
          constraint: {
            text: "非阻断说明", blocking: false, scope: { type: "node", ids: ["u1"] }, timing: { from: "nextTurn", onChange: "reverify" },
          },
        }),
        constraintOperation({
          constraint: {
            text: "只登记不检查", blocking: true, scope: { type: "node", ids: ["u1"] }, timing: { from: "nextTurn", onChange: "none" },
          },
        }),
      ],
    });
    const final = await settle(engine, id);
    assert.equal(final.status, "completed", final.blockedReason);
    assert.equal(final.units.every((unit) => unit.status === "accepted"), true);
    assert.equal(final.nodes.find((node) => node.kind === "verify").verification.reasons.length, 0);
  } finally {
    engine.close();
    ctx.cleanup();
  }
});

async function runAddendaCase(engineOptions) {
  const ctx = await bootStrict({ runner: { hold: ["u1"], ...engineOptions } });
  const { runner, engine, id } = ctx;
  try {
    await waitFor(() => {
      const current = engine.get(id);
      return current?.nodes.some((node) => node.id === "u1" && node.status === "running" && node.sessionId);
    }, { label: "u1 在跑" });
    const added = await engine.addConstraints(id, {
      operations: [constraintOperation({
        constraint: {
          text: "u1 补充要求", blocking: true, scope: { type: "node", ids: ["u1"] }, timing: { from: "nextTurn", onChange: "reverify" },
        },
      })],
    });
    assert.equal(added.ok, true, added.error);
    assert.equal(added.delivered[0].delivery, "inline");
    runner.release("u1");
    const final = await settle(engine, id);
    return { final, ctx };
  } catch (error) {
    engine.close();
    ctx.cleanup();
    throw error;
  }
}

test("constraint-lifecycle: 未确认 addenda 只拒命中 unit（strict）", async () => {
  const { final, ctx } = await runAddendaCase({ envelope: { checks: (campaign) => activeBlocking(campaign).map((constraint) => constraint.id) } });
  try {
    assert.equal(final.status, "blocked");
    assert.match(final.blockedReason, /u1: 补充约束未确认：dlv_/);
    const units = new Map(final.units.map((unit) => [unit.id, unit.status]));
    assert.equal(units.get("u1"), "rejected");
    assert.equal(units.get("u2"), "accepted");
    const u1 = final.nodes.find((node) => node.id === "u1");
    assert.equal(u1.deliveryState.addenda[0].acknowledged, false);
  } finally {
    ctx.engine.close();
    ctx.cleanup();
  }
});

test("constraint-lifecycle: producer envelope 确认 addenda 后命中 unit 通过（strict）", async () => {
  const { final, ctx } = await runAddendaCase({
    envelope: {
      checks: (campaign) => activeBlocking(campaign).map((constraint) => constraint.id),
      ackProducerAddenda: true,
    },
  });
  try {
    assert.equal(final.status, "completed", final.blockedReason);
    assert.equal(final.units.every((unit) => unit.status === "accepted"), true);
    const u1 = final.nodes.find((node) => node.id === "u1");
    assert.equal(u1.deliveryState.addenda[0].acknowledged, true);
  } finally {
    ctx.engine.close();
    ctx.cleanup();
  }
});

test("constraint-lifecycle: verify envelope.addenda 也可证明 addenda（strict）", async () => {
  const { final, ctx } = await runAddendaCase({
    envelope: {
      checks: (campaign) => activeBlocking(campaign).map((constraint) => constraint.id),
      ackProducerAddenda: false,
      ackVerifyAddenda: true,
    },
  });
  try {
    assert.equal(final.status, "completed", final.blockedReason);
    assert.equal(final.units.every((unit) => unit.status === "accepted"), true);
  } finally {
    ctx.engine.close();
    ctx.cleanup();
  }
});
