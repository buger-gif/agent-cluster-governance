/**
 * ready-queue 修复回归：
 * step 只派发 ready 节点并立即返回，由唯一 drive 循环在任一在飞任务结算时被唤醒；
 * 一个长驻节点不再以整批 allSettled 为屏障挡住 retry / 依赖解锁 / 最终收口。
 */
import assert from "node:assert/strict";
import test from "node:test";
import {
  baseRequest, makeEngine, makeRunner, settle, waitFor, withTempDir,
} from "./fake-runner.mjs";

test("ready-queue：长节点未结束时 retry 的新 attempt 立即派发，不等整批结算", async () => {
  const { dir, cleanup } = withTempDir("agent-cluster-ready-queue-retry-");
  // canary u1 正常放量；u2 首次交非法 envelope（只隔离该节点），u3 被挂起仍在飞。
  // retry u2 后 gate 住第二次执行，以证明「在 u3 仍未 release 时」新 attempt 已真正起跑。
  let u2Runs = 0;
  let releaseU2Second;
  const u2SecondGate = new Promise((resolve) => { releaseU2Second = resolve; });
  const runner = makeRunner({
    envelope: ({ node }) => (node.id === "u2" && u2Runs === 1 ? { status: "not-a-result" } : true),
    holdWhen: ({ node, attempt }) => node.id === "u3" && attempt === 1,
  });
  const execute = runner.execute.bind(runner);
  const started = [];
  runner.execute = async (args) => {
    started.push({ nodeId: args.node.id, attempt: args.node.attempts });
    if (args.node.id === "u2") u2Runs += 1;
    const pending = execute(args); // 先进入 runner：calls / node.started 都记录第二次执行
    if (args.node.id === "u2" && u2Runs === 2) await u2SecondGate;
    return pending;
  };
  const { store, engine } = makeEngine(dir, runner);
  await engine.init();
  try {
    const startedCampaign = await engine.startCampaign(baseRequest({
      plan: {
        units: [{ title: "一", prompt: "做一" }, { title: "二", prompt: "做二" }, { title: "三", prompt: "做三" }],
        verify: true, maxFixRounds: 0,
        topology: "mapReduce",
      },
      capacity: { execute: 2, integrate: 2, verify: 2, tool: 2 },
      policy: { maxParallel: 2 },
    }));
    assert.equal(startedCampaign.ok, true, startedCampaign.errors?.join("；"));
    const id = startedCampaign.campaign.id;
    await waitFor(() => {
      const c = store.getCampaign(id);
      const u2 = c.nodes.find((n) => n.id === "u2");
      return u2.status === "failed" && u2.failureCode === "envelope_invalid"
        && c.nodes.find((n) => n.id === "u3").status === "running";
    }, { label: "u2 信封失败、u3 在飞" });
    const before = store.getCampaign(id);
    const u2Before = before.nodes.find((n) => n.id === "u2");
    const u3Before = before.nodes.find((n) => n.id === "u3");
    // store 返回的是被引擎原地修改的活动对象：必须先把要对比的值存成快照。
    const u2AttemptKeyBefore = u2Before.attemptKey;
    const u2RecordsBefore = u2Before.attemptRecords.length;
    const u3AttemptIdBefore = u3Before.attemptId;
    const u3AttemptKeyBefore = u3Before.attemptKey;
    assert.equal(u2RecordsBefore, 1);
    assert.equal(before.status, "running");

    const retried = engine.retryNode(id, "u2");
    assert.equal(retried.ok, true, retried.error);
    // 不 release u3：u2 的新 attempt 必须在很短的等待窗内已起跑（不是等整批结束后才补）。
    await waitFor(() => {
      const c = store.getCampaign(id);
      const u2 = c.nodes.find((n) => n.id === "u2");
      return u2.status === "running"
        && runner.calls.filter((call) => call.nodeId === "u2").length === 2
        && started.filter((call) => call.nodeId === "u2").length === 2;
    }, { timeoutMs: 400, label: "u3 仍在飞时 u2 的新 attempt 已派发" });

    const during = store.getCampaign(id);
    const u2 = during.nodes.find((n) => n.id === "u2");
    const u3 = during.nodes.find((n) => n.id === "u3");
    assert.equal(during.status, "running");
    assert.equal(u3.status, "running");
    assert.equal(u3.attemptId, u3AttemptIdBefore, "retry 不得重置在飞兄弟的 attempt");
    assert.equal(u3.attemptKey, u3AttemptKeyBefore);
    assert.equal(runner.calls.filter((call) => call.nodeId === "u3").length, 1, "长节点不得被连带重跑");
    assert.equal(u2.attemptRecords.length, u2RecordsBefore + 1, "新执行必须留下第二条 attempt 记录");
    assert.notEqual(u2.attemptKey, u2AttemptKeyBefore, "retry 后的新 attemptKey 必须与旧 attempt 不同");
    assert.equal(u2.attemptId, "a0001", "retry 清零 attempts 是既有契约，新执行重新从 a0001 起算");

    releaseU2Second();
    await waitFor(() => store.getCampaign(id).nodes.find((n) => n.id === "u2").status === "completed", {
      label: "u2 新 attempt 完成",
    });
    assert.equal(store.getCampaign(id).nodes.find((n) => n.id === "u3").status, "running",
      "u2 新 attempt 完成后 u3 仍须保持 running");

    runner.release();
    const final = await settle(engine, id);
    assert.equal(final.status, "completed", final.blockedReason);
    assert.deepEqual(final.nodes.filter((n) => n.kind === "unit").map((n) => n.status), ["completed", "completed", "completed"]);
    assert.equal(final.nodes.find((n) => n.kind === "verify").status, "completed", "独立验收节点完成");
    assert.equal(runner.calls.filter((call) => call.nodeId === "u2").length, 2);
    assert.equal(runner.calls.filter((call) => call.nodeId === "u3").length, 1);
    assert.equal(final.nodes.find((n) => n.id === "u3").attemptRecords.length, 1);
  } finally {
    engine.dispose();
    cleanup();
  }
});

test("ready-queue：短节点完成后依赖它的节点在长兄弟仍 running 时启动并收口", async () => {
  const { dir, cleanup } = withTempDir("agent-cluster-ready-queue-dep-");
  // u1 是 canary（快）；u2 短；u3 长驻被挂起；u4 依赖 u2。
  // 旧实现：u2 完成而 u3 仍 hold 时，u4 要等 u3 一起结束才派发。
  const runner = makeRunner({
    holdWhen: ({ node, attempt }) => node.id === "u3" && attempt === 1,
  });
  let releaseDependent;
  const dependentGate = new Promise((resolve) => { releaseDependent = resolve; });
  const execute = runner.execute.bind(runner);
  const started = [];
  runner.execute = async (args) => {
    started.push(args.node.id);
    const pending = execute(args); // 结果已算出但先卡在这里：节点保持 running，便于观察派发
    if (args.node.id === "u4") await dependentGate;
    return pending;
  };
  const { store, engine } = makeEngine(dir, runner);
  await engine.init();
  try {
    const units = [
      { title: "首单元", prompt: "做首", dependsOn: [] },
      { title: "短节点", prompt: "做短", dependsOn: [] },
      { title: "长节点", prompt: "做长", dependsOn: [] },
      { title: "依赖节点", prompt: "做依赖", dependsOn: [1] },
    ];
    const startedCampaign = await engine.startCampaign(baseRequest({
      plan: { units, verify: true, maxFixRounds: 0, topology: "dynamicDAG" },
      taskSpec: {
        ...baseRequest().taskSpec,
        uncertainty: "high", shape: "heterogeneous", oracle: "semantic", units: 4, independentUnits: 4,
      },
      capacity: { execute: 4, integrate: 4, verify: 4, tool: 4 },
      policy: { maxParallel: 4 },
    }));
    assert.equal(startedCampaign.ok, true, startedCampaign.errors?.join("；"));
    const id = startedCampaign.campaign.id;
    const campaign = store.getCampaign(id);
    assert.deepEqual(campaign.nodes.find((n) => n.id === "u4").deps, ["u2"]);

    await waitFor(() => {
      const c = store.getCampaign(id);
      return c.nodes.find((n) => n.id === "u1").status === "completed"
        && c.nodes.find((n) => n.id === "u2").status === "completed"
        && c.nodes.find((n) => n.id === "u3").status === "running"
        && c.nodes.find((n) => n.id === "u4").status === "running";
    }, { timeoutMs: 400, label: "长 u3 仍 running 时，依赖 u2 的 u4 已启动" });
    const during = store.getCampaign(id);
    assert.equal(started.filter((nodeId) => nodeId === "u4").length, 1, "u4 只应派发一次");
    assert.equal(runner.calls.filter((call) => call.nodeId === "u3").length, 1);
    assert.equal(during.nodes.find((n) => n.id === "u4").attemptRecords.length, 1);
    const longAttemptKey = during.nodes.find((n) => n.id === "u3").attemptKey;

    // 无新 ready 时不空转：两个在飞节点都停着时 step 不应被反复重入。
    await new Promise((resolve) => setTimeout(resolve, 50));
    const step = engine.step.bind(engine);
    let stepCalls = 0;
    engine.step = async (...args) => {
      stepCalls += 1;
      return step(...args);
    };
    await new Promise((resolve) => setTimeout(resolve, 150));
    assert.equal(stepCalls, 0, "长节点等待期间 drive 应停在 waitForDriveWake，不得自旋重入 step");

    releaseDependent();
    await waitFor(() => store.getCampaign(id).nodes.find((n) => n.id === "u4").status === "completed", {
      label: "u4 完成但 u3 仍 hold",
    });
    const afterU4 = store.getCampaign(id);
    assert.equal(afterU4.nodes.find((n) => n.id === "u3").status, "running");
    assert.equal(afterU4.status, "running");

    runner.release();
    const final = await settle(engine, id);
    assert.equal(final.status, "completed", final.blockedReason);
    assert.deepEqual(final.nodes.filter((n) => n.kind === "unit").map((n) => n.status), ["completed", "completed", "completed", "completed"]);
    assert.equal(final.nodes.find((n) => n.kind === "verify").status, "completed", "独立验收节点完成");
    assert.equal(final.nodes.find((n) => n.id === "u3").attemptKey, longAttemptKey, "释放长节点不得重开新 attempt");
    for (const nodeId of ["u1", "u2", "u3", "u4"]) {
      const node = final.nodes.find((n) => n.id === nodeId);
      assert.equal(node.attemptRecords.length, 1, `${nodeId} 不应重复 attempt`);
      assert.equal(runner.calls.filter((call) => call.nodeId === nodeId).length, 1, `${nodeId} 只执行一次`);
    }
  } finally {
    engine.dispose();
    cleanup();
  }
});

test("ready-queue：step 派发的 runOne rejected 同样归因节点 failed 并停批", async () => {
  const { dir, cleanup } = withTempDir("agent-cluster-ready-queue-rejected-");
  const { store, engine } = makeEngine(dir, makeRunner());
  await engine.init();
  try {
    engine.runOne = async () => { throw new Error("ready-queue step runOne rejected"); };
    const startedCampaign = await engine.startCampaign(baseRequest({
      plan: { units: [{ title: "一", prompt: "做一" }], verify: false, maxFixRounds: 0 },
    }));
    assert.equal(startedCampaign.ok, true, startedCampaign.errors?.join("；"));
    const id = startedCampaign.campaign.id;
    await waitFor(() => {
      const c = store.getCampaign(id);
      const node = c.nodes.find((n) => n.id === "u1");
      return c.status === "blocked" && c.blocked?.code === "node_task_error"
        && node?.status === "failed" && /ready-queue step runOne rejected/.test(node.error || "");
    }, { timeoutMs: 500, label: "step 路径 runOne rejected 应归因节点 failed 并停批" });
    const blocked = store.getCampaign(id);
    assert.match(blocked.blockedReason, /ready-queue step runOne rejected/);
    assert.equal(blocked.blocked.nodeId, "u1");
    assert.equal(blocked.blocked.evidence.rejected, 1);
    assert.ok(blocked.reports.some((report) => report.kind === "p0"), "停批应生成 p0 汇报");
  } finally {
    engine.dispose();
    cleanup();
  }
});
