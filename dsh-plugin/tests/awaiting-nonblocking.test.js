// 节点级等待不阻塞独立分支：A 等人工时 B 继续；仅 A 等待才整单等待；
// A→C 依赖不被误判死锁；批准后 C 启动；canary 首单元等待不挡其他单元。
import assert from "node:assert/strict";
import test from "node:test";
import { makeEngine, makeRunner, waitFor, withTempDir } from "./fake-runner.mjs";

const FIXED = "2026-01-01T00:00:00.000Z";

function craftedCampaign(id, dir, nodes, over = {}) {
  return {
    id,
    objective: `节点等待夹具-${id}`,
    status: "running",
    stage: "S1",
    topology: "single",
    createdAt: FIXED,
    updatedAt: FIXED,
    policy: { retryLimit: 1 },
    taskSpec: { risk: "r1" },
    workspace: { path: dir },
    nodes: nodes.map((node) => ({ deps: [], attempts: 0, prompt: "做", status: "pending", ...node })),
    units: nodes.filter((node) => node.kind === "unit").map((node) => ({
      id: node.id, nodeId: node.id, status: "submitted",
    })),
    questions: [],
    reports: [],
    approvals: [],
    ...over,
  };
}

function saveAndStart(engine, campaign) {
  engine.store.saveCampaign(campaign, "campaign.saved", {});
  engine.schedule(engine.get(campaign.id));
}

test("节点级等待：A 等人工时独立 B 继续完成，仅剩等待分支才整单 awaiting-human", async () => {
  const { dir, cleanup } = withTempDir("ac-wait-branch-");
  const runner = makeRunner({ awaitHuman: (node) => node.id === "uA" && node.attempts === 1 });
  const { engine } = makeEngine(dir, runner);
  try {
    await engine.init();
    const campaign = craftedCampaign("c-wait-b", dir, [
      { id: "uA", kind: "unit" },
      { id: "uB", kind: "unit" },
    ]);
    saveAndStart(engine, campaign);
    await waitFor(() => engine.store.getCampaign(campaign.id)?.status === "awaiting-human", {
      label: "campaign awaits human after B completes", timeoutMs: 4000,
    });
    const settled = engine.store.getCampaign(campaign.id);
    const a = settled.nodes.find((node) => node.id === "uA");
    const b = settled.nodes.find((node) => node.id === "uB");
    assert.equal(a.status, "awaiting-human");
    assert.equal(b.status, "completed", "独立分支 B 不应被 A 的等待阻塞");
    assert.ok(runner.calls.some((call) => call.nodeId === "uB"), "B 应被真实调度");
    assert.ok(settled.questions.some((q) => q.state === "open" && q.deferral === true
      && (q.deferredTargets || []).includes("uA")));
  } finally {
    cleanup();
  }
});

test("节点级等待：只有 A 等人工时整单进入 awaiting-human", async () => {
  const { dir, cleanup } = withTempDir("ac-wait-only-");
  const runner = makeRunner({ awaitHuman: (node) => node.id === "uA" && node.attempts === 1 });
  const { engine } = makeEngine(dir, runner);
  try {
    await engine.init();
    const campaign = craftedCampaign("c-wait-only", dir, [{ id: "uA", kind: "unit" }]);
    saveAndStart(engine, campaign);
    await waitFor(() => engine.store.getCampaign(campaign.id)?.status === "awaiting-human", {
      label: "single branch awaits human", timeoutMs: 4000,
    });
    const settled = engine.store.getCampaign(campaign.id);
    assert.equal(settled.nodes[0].status, "awaiting-human");
    assert.ok(settled.questions.some((q) => q.state === "open" && q.deferral === true));
  } finally {
    cleanup();
  }
});

test("节点级等待：A→C 依赖不被误判死锁；独立 B 完成；批准 A 后 C 启动", async () => {
  const { dir, cleanup } = withTempDir("ac-wait-deps-");
  const runner = makeRunner({ awaitHuman: (node) => node.id === "uA" && node.attempts === 1 });
  const { engine } = makeEngine(dir, runner);
  try {
    await engine.init();
    const campaign = craftedCampaign("c-wait-deps", dir, [
      { id: "uA", kind: "unit" },
      { id: "uB", kind: "unit" },
      { id: "uC", kind: "unit", deps: ["uA"] },
    ]);
    saveAndStart(engine, campaign);
    await waitFor(() => engine.store.getCampaign(campaign.id)?.status === "awaiting-human", {
      label: "campaign waits with dependency closure", timeoutMs: 4000,
    });
    const waiting = engine.store.getCampaign(campaign.id);
    assert.equal(waiting.blocked?.code === "dependency_unsatisfiable", false, "下游 C 不得被 dependency_unsatisfiable 误停批");
    assert.equal(waiting.nodes.find((node) => node.id === "uA").status, "awaiting-human");
    assert.equal(waiting.nodes.find((node) => node.id === "uB").status, "completed");
    assert.equal(waiting.nodes.find((node) => node.id === "uC").status, "pending");
    assert.ok(!runner.calls.some((call) => call.nodeId === "uC"), "C 必须等 A 完成");

    const approved = engine.approve(campaign.id, { approver: "human" });
    assert.equal(approved.ok, true, approved.error);
    await waitFor(() => engine.store.getCampaign(campaign.id)?.nodes?.find((node) => node.id === "uC")?.status === "completed", {
      label: "C starts and completes after A approved", timeoutMs: 4000,
    });
    const after = engine.store.getCampaign(campaign.id);
    assert.equal(after.nodes.find((node) => node.id === "uA").status, "completed");
    assert.equal(after.nodes.find((node) => node.id === "uC").status, "completed");
    assert.equal(after.blocked?.code === "dependency_unsatisfiable", false);
  } finally {
    cleanup();
  }
});

test("节点级等待：运行中批准 A 时保持 running，不把独立运行分支降回 planned/awaiting", async () => {
  const { dir, cleanup } = withTempDir("ac-wait-running-approve-");
  const runner = makeRunner({
    awaitHuman: (node) => node.id === "uA" && node.attempts === 1,
    holdWhen: ({ node }) => node.id === "uB",
  });
  const { engine } = makeEngine(dir, runner);
  try {
    await engine.init();
    const campaign = craftedCampaign("c-wait-running", dir, [
      { id: "uA", kind: "unit" },
      { id: "uB", kind: "unit" },
    ]);
    saveAndStart(engine, campaign);
    await waitFor(() => engine.store.getCampaign(campaign.id)?.nodes?.find((node) => node.id === "uA")?.status === "awaiting-human"
      && runner.calls.some((call) => call.nodeId === "uB"), { label: "A awaits while B running", timeoutMs: 4000 });
    let current = engine.store.getCampaign(campaign.id);
    assert.equal(current.status, "running", "有独立在跑分支时不得整单转 awaiting-human");
    assert.equal(current.nodes.find((node) => node.id === "uB").status, "running");
    const approved = engine.approve(campaign.id, { approver: "human" });
    assert.equal(approved.ok, true, approved.error);
    current = engine.store.getCampaign(campaign.id);
    assert.equal(current.status, "running", "批准 A 不得把独立在跑的 B 降级");
    runner.release?.();
    await waitFor(() => {
      const c = engine.store.getCampaign(campaign.id);
      return c?.nodes?.find((node) => node.id === "uA")?.status === "completed"
        && c?.nodes?.find((node) => node.id === "uB")?.status === "completed";
    }, { label: "both branches complete after B released", timeoutMs: 4000 });
  } finally {
    runner.release?.();
    cleanup();
  }
});

test("金丝雀 canary：首单元等人工时其他单元继续；批准后首单元不被已完成的兄弟单元卡死", async () => {
  const { dir, cleanup } = withTempDir("ac-wait-canary-");
  const runner = makeRunner({ awaitHuman: (node) => node.id === "u1" && node.attempts === 1 });
  const { engine } = makeEngine(dir, runner);
  try {
    await engine.init();
    const campaign = craftedCampaign("c-wait-canary", dir, [
      { id: "u1", kind: "unit" },
      { id: "u2", kind: "unit" },
    ], { policy: { retryLimit: 1, canary: true } });
    saveAndStart(engine, campaign);
    await waitFor(() => engine.store.getCampaign(campaign.id)?.status === "awaiting-human", {
      label: "canary first unit waits, other unit proceeds", timeoutMs: 4000,
    });
    const waiting = engine.store.getCampaign(campaign.id);
    assert.equal(waiting.nodes.find((node) => node.id === "u1").status, "awaiting-human");
    assert.equal(waiting.nodes.find((node) => node.id === "u2").status, "completed", "canary 等待首单元不得挡住其他单元");
    assert.ok(runner.calls.some((call) => call.nodeId === "u2"));
    const approved = engine.approve(campaign.id, { approver: "human" });
    assert.equal(approved.ok, true, approved.error);
    await waitFor(() => engine.store.getCampaign(campaign.id)?.nodes?.find((node) => node.id === "u1")?.status === "completed",
      { label: "canary first unit completes after approval", timeoutMs: 4000 });
  } finally {
    cleanup();
  }
});

test("reconcile：running 的不安全节点转 deferred 时保留独立 pending 分支，保持 running 并调度", async () => {
  const { dir, cleanup } = withTempDir("ac-reconcile-partial-");
  const runner = makeRunner({ hold: true });
  const { engine } = makeEngine(dir, runner);
  try {
    await engine.init();
    const originalSchedule = engine.schedule.bind(engine);
    let scheduleCalls = 0;
    engine.schedule = (campaign) => { scheduleCalls += 1; return originalSchedule(campaign); };
    const campaign = craftedCampaign("c-reconcile-partial", dir, [
      { id: "uBad", kind: "unit", status: "running", attempts: 1, permission: "workspace", risk: "r2", sessionId: "sess-bad" },
      { id: "uFree", kind: "unit", status: "pending", permission: "readonly", risk: "r1", prompt: "独立分支继续" },
    ]);
    engine.store.saveCampaign(campaign, "campaign.saved", {});
    const actions = engine.reconcile();
    assert.ok(actions.some((item) => item.id === campaign.id && item.action === "partial-waiting"), JSON.stringify(actions));
    const reconciled = engine.store.getCampaign(campaign.id);
    assert.equal(reconciled.status, "running", "闭包外仍有 pending 时不得整单 awaiting-human");
    assert.equal(reconciled.nodes.find((node) => node.id === "uBad").status, "deferred");
    assert.match(reconciled.nodes.find((node) => node.id === "uBad").deferredReason, /插件重启/);
    assert.equal(reconciled.awaitingReason, null);
    assert.ok(reconciled.questions.some((question) => question.state === "open" && question.deferral === true
      && (question.deferredTargets || []).includes("uBad")), "仍须创建可回答的 deferral 问题");
    assert.equal(scheduleCalls, 1);
    await waitFor(() => engine.store.getCampaign(campaign.id)?.nodes?.find((node) => node.id === "uFree")?.status === "running", {
      label: "independent pending branch starts after reconcile", timeoutMs: 4000,
    });
    assert.equal(engine.store.getCampaign(campaign.id).status, "running");
    assert.deepEqual(runner.calls.map((call) => call.nodeId), ["uFree"]);
    const entry = engine.ledger(campaign.id).filter((item) => item.kind === "campaign.reconciled").pop();
    assert.equal(entry.payload.action, "partial-waiting");
    assert.deepEqual(entry.payload.independent, ["uFree"]);
  } finally {
    runner.release?.();
    cleanup();
  }
});

test("reconcile：旧 awaiting-human 闭包外仍有 pending 时恢复 running；有待批审批则不误恢复", async () => {
  const { dir, cleanup } = withTempDir("ac-reconcile-legacy-");
  const runner = makeRunner({ hold: true });
  const { engine } = makeEngine(dir, runner);
  try {
    await engine.init();
    const scheduled = [];
    const originalSchedule = engine.schedule.bind(engine);
    engine.schedule = (campaign) => { scheduled.push(campaign.id); return originalSchedule(campaign); };
    const waiting = craftedCampaign("c-reconcile-legacy", dir, [
      { id: "uWait", kind: "unit", status: "deferred", deferred: true, deferredReason: "等待用户选择实现方案", attempts: 1 },
      { id: "uFree", kind: "unit", status: "pending", permission: "readonly", prompt: "独立分支继续" },
    ], {
      status: "awaiting-human",
      awaitingReason: "节点 uWait 等待人工",
      questions: [{
        id: "q-legacy", kind: "decision", text: "选哪个实现方案", state: "open", deferral: true,
        deferredTargets: ["uWait"], reversible: false, defaultAnswer: null, askedAt: FIXED,
        options: [{ id: "retry", label: "重试", effect: "approve" }, { id: "abandon", label: "放弃", effect: "abandon" }],
      }],
    });
    const blockedResume = craftedCampaign("c-reconcile-approval-pending", dir, [
      { id: "uWait2", kind: "unit", status: "deferred", deferred: true, deferredReason: "等待用户选择实现方案", attempts: 1 },
      { id: "uFree2", kind: "unit", status: "pending", permission: "readonly", prompt: "不应启动" },
    ], {
      status: "awaiting-human",
      awaitingReason: "节点 uWait2 等待人工",
      approvals: [{ requestId: "req-pending", state: "pending", action: "campaign.launch", scope: "启动", risk: "r2",
        expiresAt: Date.parse("2027-01-01T00:00:00.000Z") }],
      questions: [{
        id: "q-legacy-2", kind: "decision", text: "选哪个实现方案", state: "open", deferral: true,
        deferredTargets: ["uWait2"], reversible: false, defaultAnswer: null, askedAt: FIXED,
        options: [{ id: "retry", label: "重试", effect: "approve" }],
      }],
    });
    engine.store.saveCampaign(waiting, "campaign.saved", {});
    engine.store.saveCampaign(blockedResume, "campaign.saved", {});
    const actions = engine.reconcile();
    assert.ok(actions.some((item) => item.id === waiting.id && item.action === "partial-waiting"), JSON.stringify(actions));
    assert.ok(actions.some((item) => item.id === blockedResume.id && item.action === "redeliver"), JSON.stringify(actions));
    const resumed = engine.store.getCampaign(waiting.id);
    assert.equal(resumed.status, "running");
    assert.equal(resumed.awaitingReason, null);
    assert.equal(resumed.nodes.find((node) => node.id === "uWait").status, "deferred");
    assert.equal(resumed.questions.find((question) => question.id === "q-legacy").state, "open", "恢复 running 不得丢掉未决问题");
    assert.equal(scheduled.filter((id) => id === waiting.id).length, 1);
    const blocked = engine.store.getCampaign(blockedResume.id);
    assert.equal(blocked.status, "awaiting-human", "有待批审批时不得自动恢复");
    assert.equal(scheduled.includes(blockedResume.id), false);
    await waitFor(() => engine.store.getCampaign(waiting.id)?.nodes?.find((node) => node.id === "uFree")?.status === "running", {
      label: "independent branch starts after legacy wait resume", timeoutMs: 4000,
    });
    assert.deepEqual(runner.calls.map((call) => call.nodeId), ["uFree"]);
    assert.equal(engine.store.getCampaign(blockedResume.id).nodes.find((node) => node.id === "uFree2").status, "pending");
  } finally {
    runner.release?.();
    cleanup();
  }
});

test("answerQuestion：running 中恢复等待节点时保持 running，不阻塞独立运行分支", async () => {
  const { dir, cleanup } = withTempDir("ac-wait-running-answer-");
  const runner = makeRunner({
    awaitHuman: (node) => node.id === "uA" && node.attempts === 1,
    holdWhen: ({ node }) => node.id === "uB",
  });
  const { engine } = makeEngine(dir, runner);
  try {
    await engine.init();
    const campaign = craftedCampaign("c-wait-answer", dir, [
      { id: "uA", kind: "unit" },
      { id: "uB", kind: "unit" },
    ]);
    engine.store.saveCampaign(campaign, "campaign.saved", {});
    engine.schedule(engine.get(campaign.id));
    await waitFor(() => engine.store.getCampaign(campaign.id)?.nodes?.find((node) => node.id === "uA")?.status === "awaiting-human"
      && engine.store.getCampaign(campaign.id)?.nodes?.find((node) => node.id === "uB")?.status === "running", {
      label: "A awaits while B runs", timeoutMs: 4000,
    });
    const waiting = engine.store.getCampaign(campaign.id);
    assert.equal(waiting.status, "running");
    const question = waiting.questions.find((item) => item.state === "open" && item.deferral === true
      && (item.deferredTargets || []).includes("uA"));
    assert.ok(question, "等待节点必须带可回答问题");
    const answered = engine.answerQuestion(campaign.id, question.id, { answer: "approve" });
    assert.equal(answered.ok, true, answered.error);
    const afterAnswer = engine.store.getCampaign(campaign.id);
    assert.equal(afterAnswer.status, "running", "回答 A 不得把独立运行的 B 降回 planned/awaiting");
    assert.equal(afterAnswer.nodes.find((node) => node.id === "uB").status, "running");
    assert.notEqual(afterAnswer.nodes.find((node) => node.id === "uA").status, "deferred");
    runner.release?.();
    await waitFor(() => {
      const c = engine.store.getCampaign(campaign.id);
      return c?.nodes?.find((node) => node.id === "uA")?.status === "completed"
        && c?.nodes?.find((node) => node.id === "uB")?.status === "completed";
    }, { label: "both branches complete after answer", timeoutMs: 4000 });
  } finally {
    runner.release?.();
    cleanup();
  }
});

test("init：旧 restart-deferral + 待批 high_risk/审批不自动恢复、不吞问题、不调度", async () => {
  const { dir, cleanup } = withTempDir("ac-init-restart-gate-");
  const runner = makeRunner({ hold: true });
  const { engine, store } = makeEngine(dir, runner);
  try {
    await store.init();
    const restartQuestion = () => ({
      id: "q-restart-gate", kind: "decision", text: "插件重启：需人工确认重试或放弃",
      state: "open", deferral: true, deferredTargets: ["uWait"], reversible: false, defaultAnswer: null,
      askedAt: FIXED, options: [
        { id: "retry", label: "重试", effect: "approve" },
        { id: "abandon", label: "放弃", effect: "abandon" },
      ],
    });
    const waitingCampaign = (id, over = {}) => craftedCampaign(id, dir, [
      { id: "uWait", kind: "unit", status: "deferred", deferred: true,
        deferredReason: "插件重启：节点 uWait 执行中断（第 1 次尝试），需人工确认重试或放弃",
        attempts: 1, retryable: true, permission: "readonly", risk: "r1" },
      { id: "uFree", kind: "unit", status: "pending", permission: "readonly", risk: "r1", prompt: "独立分支" },
    ], {
      status: "awaiting-human",
      awaitingReason: "插件重启：节点 uWait 执行中断，需人工确认（attempts 已保留）",
      questions: [restartQuestion()],
      policy: { retryLimit: 1 },
      ...over,
    });
    store.saveCampaign(waitingCampaign("c-init-high-risk", {
      taskEntry: { mode: "gated", gates: ["high_risk"] },
    }), "campaign.saved", {});
    store.saveCampaign(waitingCampaign("c-init-approval-pending", {
      approvals: [{
        requestId: "req-init-pending", state: "pending", action: "campaign.launch",
        scope: "启动", risk: "r2", expiresAt: engine.nowMs() + 24 * 60 * 60 * 1000,
      }],
    }), "campaign.saved", {});
    const scheduled = [];
    const originalSchedule = engine.schedule.bind(engine);
    engine.schedule = (campaign) => { scheduled.push(campaign.id); return originalSchedule(campaign); };
    await engine.init();
    for (const id of ["c-init-high-risk", "c-init-approval-pending"]) {
      const after = store.getCampaign(id);
      assert.equal(after.status, "awaiting-human", `${id} 不得自动恢复`);
      assert.equal(after.nodes.find((node) => node.id === "uWait").status, "deferred");
      assert.equal(after.nodes.find((node) => node.id === "uFree").status, "pending");
      const question = after.questions.find((item) => item.id === "q-restart-gate");
      assert.equal(question.state, "open", `${id} 不得吞掉 restart 问题`);
      assert.equal(question.answeredBy, undefined);
      assert.equal(engine.ledger(id).some((entry) => entry.kind === "question.answered"
        || entry.kind === "campaign.resumed"), false, `${id} 不得自动回答问题或恢复`);
      assert.equal(engine.ledger(id).filter((entry) => entry.kind === "campaign.reconciled")
        .map((entry) => entry.payload.action).includes("restart-auto-retry"), false);
    }
    assert.deepEqual(scheduled, [], "待批关口存在时不得调度独立分支");
    assert.equal(runner.calls.length, 0);
  } finally {
    cleanup();
  }
});
