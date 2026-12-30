import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { CommitStore } from "../lib/engine.js";
import { CommitWriter } from "../lib/commit-writer.js";
import {
  baseRequest,
  makeEngine,
  makeRunner,
  settle,
  waitFor,
  withTempDir,
} from "./fake-runner.mjs";
import { makeTmpState } from "./helpers/tmp-state.mjs";

const FIXED = "2026-01-01T00:00:00.000Z";

/** 手工 campaign 夹具：只驱动显式调度/审批路径，不依赖 planner。 */
function craftedCampaign(id, nodes, over = {}) {
  return {
    id,
    objective: `收敛夹具-${id}`,
    status: "running",
    stage: "S1",
    topology: "single",
    createdAt: FIXED,
    updatedAt: FIXED,
    policy: { retryLimit: 1 },
    taskSpec: { risk: "r1" },
    workspace: { path: "/tmp" },
    nodes: nodes.map((node) => ({ deps: [], attempts: 0, prompt: "做", ...node })),
    units: nodes
      .filter((node) => node.kind === "unit")
      .map((node) => ({ id: node.id, nodeId: node.id, status: node.status === "completed" ? "accepted" : "submitted" })),
    questions: [],
    reports: [],
    approvals: [],
    ...over,
  };
}

function question(id, over = {}) {
  return {
    id,
    kind: "decision",
    text: `问题-${id}`,
    options: [{ id: "approve", label: "批准", effect: "approve" }, { id: "abandon", label: "放弃", effect: "abandon" }],
    state: "open",
    deferral: true,
    deferredTargets: null,
    askedAt: FIXED,
    expiresAt: Date.now() + 48 * 60 * 60 * 1000,
    ...over,
  };
}

function ledgerEntries(dir) {
  let raw = "";
  try {
    raw = readFileSync(join(dir, "ledger.jsonl"), "utf8");
  } catch {
    return [];
  }
  return raw.trim().split("\n").filter(Boolean).map((line) => JSON.parse(line));
}

test("C：awaiting-human 必须带 deferral question，approve 后节点能继续跑完", async () => {
  const { dir, cleanup } = withTempDir("agent-cluster-awaiting-");
  // 第一次尝试返回 awaiting-human，恢复后的第二次正常完成。
  const runner = makeRunner({ awaitHuman: (node) => node.kind === "unit" && node.attempts === 1 });
  const { engine } = makeEngine(dir, runner);
  try {
    await engine.init();
    const request = baseRequest({
      plan: {
        units: [{ title: "结论一", prompt: "读 a 给结论" }],
        integrate: { prompt: "汇总结论" },
        verify: true,
      },
    });
    const started = await engine.startCampaign(request);
    assert.equal(started.ok, true, JSON.stringify(started.errors));
    const waiting = await settle(engine, started.campaign.id);
    assert.equal(waiting.status, "awaiting-human");

    const unit = waiting.nodes.find((node) => node.kind === "unit");
    assert.equal(unit.status, "awaiting-human");
    const deferral = waiting.questions.find((item) => item.deferral === true && item.state === "open");
    assert.ok(deferral, "awaiting-human 必须产生可回答的 deferral question");
    assert.deepEqual(deferral.deferredTargets, [unit.id]);
    assert.equal(waiting.deferredUnits.includes(unit.id), true, "deferredUnits 要包含等待中的节点");

    const approved = engine.approve(waiting.id, { approver: "human" });
    assert.equal(approved.ok, true, approved.error);
    const recovered = engine.get(waiting.id);
    const recoveredUnit = recovered.nodes.find((node) => node.id === unit.id);
    assert.notEqual(recoveredUnit.status, "awaiting-human", "approve 后节点必须离开 awaiting-human");

    const finished = await settle(engine, waiting.id);
    assert.equal(finished.status, "completed");
    assert.equal(finished.nodes.find((node) => node.id === unit.id).status, "completed");
    assert.equal(finished.nodes.find((node) => node.id === unit.id).attempts, 2);
    assert.equal(finished.questions.find((item) => item.id === deferral.id).state, "cancelled");
  } finally {
    engine.dispose();
    cleanup();
  }
});

test("D：answerQuestion 只关本次问题，其余 open 问题与未覆盖 deferred 节点写进未决汇报", async () => {
  const { dir, cleanup } = withTempDir("agent-cluster-question-scope-");
  const { engine } = makeEngine(dir, makeRunner());
  try {
    const campaign = craftedCampaign("c-questions", [
      { id: "u1", kind: "unit", status: "deferred" },
      { id: "u2", kind: "unit", status: "deferred" },
      // 占住唯一 unit 槽位，避免 approve 后立刻重跑干扰断言。
      { id: "u3", kind: "unit", status: "running", sessionId: "sess-u3" },
    ], {
      questions: [
        question("q1", { deferredTargets: ["u1"], nodeId: "u1" }),
        question("q2", { deferredTargets: ["u2"], nodeId: "u2" }),
      ],
      deferredUnits: ["u1", "u2"],
    });
    engine.store.saveCampaign(campaign, "campaign.saved", {});

    const result = engine.answerQuestion("c-questions", "q1", { answer: "批准" });
    assert.equal(result.ok, true, result.error);
    const current = engine.get("c-questions");
    assert.equal(current.questions.find((item) => item.id === "q1").state, "answered");
    assert.equal(current.questions.find((item) => item.id === "q2").state, "open", "未被覆盖的问题不得被顺手关闭");
    assert.equal(current.nodes.find((node) => node.id === "u1").status, "pending");
    assert.equal(current.nodes.find((node) => node.id === "u2").status, "deferred");
    assert.match(current.awaitingReason || "", /u2|q2/, "未决清单要 append 到 awaitingReason");
    const unresolved = current.reports.filter((item) => item.text.startsWith("【仍有未决】"));
    assert.equal(unresolved.length, 1);
    assert.deepEqual(unresolved[0].questionIds, ["q2"]);
    assert.deepEqual(unresolved[0].deferredNodeIds, ["u2"]);
  } finally {
    cleanup();
  }
});

test("E：canary 首单元停在 cancelled 等非执行/非等待态时不得静默留 running，转 blocked(canary_deferred) 并汇报", async () => {
  const { dir, cleanup } = withTempDir("agent-cluster-canary-");
  const { engine } = makeEngine(dir, makeRunner());
  try {
    const campaign = craftedCampaign("c-canary", [
      { id: "u1", kind: "unit", status: "cancelled" },
      { id: "u2", kind: "unit", status: "pending" },
    ], { policy: { retryLimit: 1, canary: true } });
    engine.store.saveCampaign(campaign, "campaign.saved", {});
    const live = engine.get("c-canary");
    const progressed = await engine.step(live, new AbortController().signal);
    assert.equal(progressed, false);
    const blocked = engine.get("c-canary");
    assert.equal(blocked.status, "blocked");
    assert.equal(blocked.blocked.code, "canary_deferred");
    assert.match(blocked.blockedReason, /canary/i);
    const reports = blocked.reports.filter((item) => item.kind === "p0");
    assert.equal(reports.length, 1);
    const events = ledgerEntries(dir).filter((entry) => entry.kind === "campaign.blocked");
    assert.equal(events.length, 1);
    assert.equal(events[0].payload.code, "canary_deferred");
    assert.equal(blocked.nodes.find((node) => node.id === "u2").status, "pending", "其余单元保持可恢复");
  } finally {
    cleanup();
  }
});

test("F：drive 收尾窗口里到达的 schedule 在 running+pending 时也会重入", async () => {
  const { dir, cleanup } = withTempDir("agent-cluster-pending-drive-");
  const { engine } = makeEngine(dir, makeRunner());
  try {
    let calls = 0;
    engine.drive = async () => {
      calls += 1;
      await new Promise((resolve) => setTimeout(resolve, 30));
    };
    const campaign = craftedCampaign("c-pending", [
      { id: "u1", kind: "unit", status: "pending" },
    ]);
    engine.store.saveCampaign(campaign, "campaign.saved", {});
    const live = engine.get("c-pending");
    engine.schedule(live);
    await new Promise((resolve) => setTimeout(resolve, 5));
    // 旧实现只在 status==="planned" 时重入；running + pending 会丢这一批调度。
    engine.schedule(live);
    await waitFor(() => calls >= 2, { label: "pending schedule re-entered", timeoutMs: 2000 });
    assert.equal(calls, 2);
  } finally {
    cleanup();
  }
});

test("G：节点任务抛错 → 节点 failed、campaign blocked(node_task_error) 并 P0 汇报", async () => {
  const { dir, cleanup } = withTempDir("agent-cluster-task-error-");
  const { engine } = makeEngine(dir, makeRunner());
  try {
    engine.promptFor = () => {
      throw new Error("boom-node-task");
    };
    const campaign = craftedCampaign("c-task", [
      { id: "u1", kind: "unit", status: "pending" },
    ]);
    engine.store.saveCampaign(campaign, "campaign.saved", {});
    const live = engine.get("c-task");
    await engine.runOne(live, live.nodes[0], new AbortController().signal);
    const blocked = engine.get("c-task");
    assert.equal(blocked.status, "blocked");
    assert.equal(blocked.blocked.code, "node_task_error");
    assert.match(blocked.blockedReason, /boom-node-task/);
    assert.equal(blocked.nodes.find((node) => node.id === "u1").status, "failed");
    assert.equal(blocked.nodes.find((node) => node.id === "u1").error.includes("boom-node-task"), true);
    assert.equal(blocked.reports.filter((item) => item.kind === "p0").length >= 1, true);
  } finally {
    cleanup();
  }
});

test("G2：runNodes 的 rejected reason 也要落到节点 failed（不依赖 20 分钟无进度兜底）", async () => {
  const { dir, cleanup } = withTempDir("agent-cluster-rejected-");
  const { engine } = makeEngine(dir, makeRunner());
  try {
    engine.runOne = async () => {
      throw new Error("runOne rejected");
    };
    const campaign = craftedCampaign("c-rejected", [
      { id: "u1", kind: "unit", status: "pending" },
    ]);
    engine.store.saveCampaign(campaign, "campaign.saved", {});
    const live = engine.get("c-rejected");
    await engine.runNodes(live, live.nodes, new AbortController().signal);
    const blocked = engine.get("c-rejected");
    assert.equal(blocked.status, "blocked");
    assert.equal(blocked.blocked.code, "node_task_error");
    const node = blocked.nodes.find((item) => item.id === "u1");
    assert.equal(node.status, "failed");
    assert.match(node.error, /runOne rejected/);
  } finally {
    cleanup();
  }
});

test("H：pause→resume 作废旧 attempt，迟到结果不得把新 attempt 写成 failed(campaign cancelled)", async () => {
  const { dir, cleanup } = withTempDir("agent-cluster-pause-race-");
  const base = makeRunner();
  const held = [];
  let heldOnce = false;
  const runner = {
    ...base,
    async execute(args) {
      if (!heldOnce) {
        heldOnce = true;
        await new Promise((resolve) => held.push(resolve));
      }
      return base.execute(args);
    },
  };
  const { engine } = makeEngine(dir, runner);
  try {
    await engine.init();
    const request = baseRequest({
      plan: {
        units: [{ title: "结论一", prompt: "读 a 给结论" }],
        integrate: { prompt: "汇总结论" },
        verify: true,
      },
    });
    const started = await engine.startCampaign(request);
    assert.equal(started.ok, true, JSON.stringify(started.errors));
    const id = started.campaign.id;
    await waitFor(() => {
      const campaign = engine.get(id);
      return campaign?.nodes.find((node) => node.kind === "unit")?.status === "running" && held.length === 1;
    }, { label: "first attempt held" });

    engine.pause(id);
    engine.resume(id);
    const resumed = engine.get(id);
    const unit = resumed.nodes.find((node) => node.kind === "unit");
    assert.equal(unit.status, "pending", "resume 先把旧 attempt 标 pending/作废");

    // 放行旧 attempt：它的 completed 结果属于已作废的 pause 世代，必须被丢弃。
    held.shift()();
    const finished = await settle(engine, id, { timeoutMs: 5000 });
    assert.equal(finished.status, "completed");
    const finalUnit = finished.nodes.find((node) => node.id === unit.id);
    assert.equal(finalUnit.status, "completed");
    assert.equal(finalUnit.error || null, null, "迟到 abort 不得写成 campaign cancelled");
    assert.equal(finalUnit.attempts, 2);
  } finally {
    engine.dispose();
    cleanup();
  }
});

test("I：approve 只恢复 grant/deferredTargets 覆盖的节点，attempts 不归零并汇报未覆盖清单", async () => {
  const { dir, cleanup } = withTempDir("agent-cluster-approve-scope-");
  const { engine } = makeEngine(dir, makeRunner());
  try {
    const campaign = craftedCampaign("c-approve", [
      { id: "u1", kind: "unit", status: "deferred", attempts: 2 },
      { id: "u2", kind: "unit", status: "deferred", attempts: 3 },
      { id: "u3", kind: "unit", status: "running", sessionId: "sess-u3" },
    ], {
      status: "awaiting-human",
      awaitingReason: "等待人类批准",
      questions: [question("q1", { deferredTargets: ["u1"], nodeId: "u1" })],
      deferredUnits: ["u1", "u2"],
    });
    engine.store.saveCampaign(campaign, "campaign.saved", {});

    const approved = engine.approve("c-approve", { approver: "human" });
    assert.equal(approved.ok, true, approved.error);
    const current = engine.get("c-approve");
    const u1 = current.nodes.find((node) => node.id === "u1");
    const u2 = current.nodes.find((node) => node.id === "u2");
    assert.equal(u1.status, "pending");
    assert.equal(u1.attempts, 2, "approve 不得把 attempts 归零");
    assert.equal(u2.status, "deferred", "未覆盖节点保持 deferred");
    assert.equal(current.questions.find((item) => item.id === "q1").state, "cancelled");
    assert.match(current.awaitingReason || "", /u2/);
    const unresolved = current.reports.filter((item) => item.text.startsWith("【仍有未决】"));
    assert.equal(unresolved.length, 1);
    assert.deepEqual(unresolved[0].deferredNodeIds, ["u2"]);
  } finally {
    cleanup();
  }
});

test("J：abandon 中止在跑节点，迟到的 completed 不得写回已取消 campaign", async () => {
  const { dir, cleanup } = withTempDir("agent-cluster-abandon-");
  const base = makeRunner();
  const held = [];
  const runner = {
    ...base,
    async execute(args) {
      await new Promise((resolve) => held.push(resolve));
      return base.execute(args);
    },
  };
  const { engine } = makeEngine(dir, runner);
  try {
    await engine.init();
    const request = baseRequest({ plan: { units: [{ title: "结论一", prompt: "读 a 给结论" }] } });
    const started = await engine.startCampaign(request);
    assert.equal(started.ok, true, JSON.stringify(started.errors));
    const id = started.campaign.id;
    const controller = new AbortController();
    engine.aborts.set(id, controller);
    await waitFor(() => engine.get(id)?.nodes.find((node) => node.kind === "unit")?.status === "running" && held.length === 1, { label: "node running" });

    const asked = engine.ask(id, {
      text: "是否放弃这一批",
      kind: "decision",
      options: [{ id: "abandon", label: "放弃", effect: "abandon" }],
      reversible: true,
    });
    assert.equal(asked.ok, true, asked.error);
    const abandoned = engine.answerQuestion(id, asked.question.id, { answer: "放弃" });
    assert.equal(abandoned.ok, true, abandoned.error);
    const cancelled = engine.get(id);
    assert.equal(cancelled.status, "cancelled");
    assert.equal(cancelled.nodes.find((node) => node.kind === "unit").status, "cancelled");
    assert.equal(controller.signal.aborted, true, "abandon 必须复用 cancel 的 abort 路径");

    held.shift()();
    await new Promise((resolve) => setTimeout(resolve, 80));
    const late = engine.get(id);
    assert.equal(late.nodes.find((node) => node.kind === "unit").status, "cancelled");
    const completed = ledgerEntries(dir).filter((entry) => entry.kind === "node.completed" && entry.campaignId === id);
    assert.equal(completed.length, 0, "已取消 campaign 的迟到 node.completed 必须被忽略");
  } finally {
    engine.dispose();
    cleanup();
  }
});

test("K：两个活动对象并发保存不丢外部 approve 的审批字段（旧引用覆盖保护）", async () => {
  const tmp = makeTmpState({ prefix: "agent-cluster-commit-cas-" });
  const writer = new CommitWriter({ stateDir: tmp.dir, now: () => new Date(FIXED) });
  writer.init();
  try {
    const storeA = new CommitStore(writer);
    const storeB = new CommitStore(writer);
    storeA.saveCampaign({
      id: "c1",
      objective: "并发夹具",
      status: "running",
      nodes: [],
      units: [],
      createdAt: FIXED,
    }, "campaign.saved", {});
    const driveObject = storeA.getCampaign("c1");
    const approvalObject = storeB.getCampaign("c1");

    approvalObject.approvals = [{ requestId: "req-1", state: "grant", grantId: "g1" }];
    approvalObject.humanApproved = true;
    storeB.saveCampaign(approvalObject, "approval.granted", { requestId: "req-1" });

    // drive 拿旧引用写自己的进展：approval 字段在 drive 对象里没改过，不能被旧值覆盖。
    driveObject.nodes.push({ id: "u1", kind: "unit", status: "running" });
    storeA.saveCampaign(driveObject, "node.started", { nodeId: "u1" });

    const fresh = writer.getCampaign("c1");
    assert.deepEqual(fresh.approvals, [{ requestId: "req-1", state: "grant", grantId: "g1" }]);
    assert.equal(fresh.humanApproved, true);
    assert.deepEqual(fresh.nodes.map((node) => node.id), ["u1"]);
    assert.deepEqual(storeA.getCampaign("c1").approvals, fresh.approvals, "旧活动对象下次保存前也要看到外部审批");
  } finally {
    try {
      writer.close();
    } catch {
      /* 清理失败不影响断言 */
    }
    tmp.cleanup();
  }
});
