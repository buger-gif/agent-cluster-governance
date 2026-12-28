import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { makeEngine, makeRunner, withTempDir, baseRequest, waitFor } from "./fake-runner.mjs";

const isQueueVerifier = (call) => call?.kind === "verify" && String(call?.nodeId || "").startsWith("queue_verify_");
const passedOutcome = (sessionId) => ({
  status: "completed", sessionId, tokens: { input: 7, output: 3 }, text: "独立复核通过",
  structured: {
    status: "completed", pass: true, summary: "独立复核通过",
    evidence: [{ type: "file", ref: "verify.md", note: "逐条核对交付证据" }],
    checks: [{ name: "完成标准", ok: true, detail: "已核对", blocking: true }],
  },
});

test("自动 verifier 重启恢复：新 engine init 幂等重派，不重领生产项、旧 watcher 迟到结果被代次栅栏忽略，只 verified 一次并解锁下游", async (t) => {
  const ws = withTempDir("agent-cluster-verifier-recovery-ws-");
  const state = withTempDir("agent-cluster-verifier-recovery-state-");
  let engine1 = null; let engine2 = null;
  t.after(() => {
    try { engine1?.dispose?.(); } catch { /* ignore */ }
    try { engine2?.dispose?.(); } catch { /* ignore */ }
    ws.cleanup(); state.cleanup();
  });
  const dir = ws.dir;
  const base1 = makeRunner();
  let oldStartedResolve; let oldGateResolve;
  const oldStarted = new Promise((resolve) => { oldStartedResolve = resolve; });
  const oldGate = new Promise((resolve) => { oldGateResolve = resolve; });
  const runner1 = {
    ...base1,
    async execute(args) {
      if (args.node?.kind === "verify" && String(args.node.id).startsWith("queue_verify_")) {
        // 模拟进程停机/重载后旧 verifier 仍迟到返回（忽略 abort），不得覆盖新代次状态。
        base1.calls.push({ campaignId: args.campaign?.id, nodeId: args.node.id, kind: "verify", attempt: args.node.attempts, prompt: args.prompt });
        oldStartedResolve();
        await oldGate;
        return passedOutcome("old-verifier-session");
      }
      return base1.execute(args);
    },
  };
  const opened = makeEngine(state.dir, runner1);
  engine1 = opened.engine;
  await engine1.init();
  const host = await engine1.startCampaign(baseRequest({
    objective: "承载重启恢复 WorkPlan 的规划任务", workspacePath: dir,
    plan: { units: [{ title: "规划册宿主", prompt: "只读" }] },
  }));
  assert.equal(host.ok, true, JSON.stringify(host.errors));
  // 宿主只作规划册载体；它的单元完成/待验收不是本测试主题，只要已终态可登记 WorkPlan 即可。
  await waitFor(() => ["completed", "blocked"].includes(engine1.store.getCampaign(host.campaign.id).status), { label: "规划宿主终态" });
  const ingested = engine1.ingestWorkPlan({ taskId: host.campaign.id, plan: {
    planId: "plan_restart_verify", goal: "重启恢复自动独立复核",
    doneWhen: "map 与 reduce 均独立 verified",
    items: [
      { id: "m1", goal: "产出模块", doneWhen: "模块文件可回读", owner: "any", kind: "map", boundary: { writeScope: ["src/"] } },
      { id: "r1", goal: "汇总模块", doneWhen: "汇总证据可回读", owner: "any", kind: "reduce", dependsOn: ["m1"], boundary: { writeScope: ["dist/"] } },
    ],
  } });
  assert.equal(ingested.ok, true, JSON.stringify(ingested));
  const started = await engine1.startWorkPlan({ planId: "plan_restart_verify", workspacePath: dir });
  assert.equal(started.ok, true, JSON.stringify(started));
  const taskId = started.taskId;
  const first = engine1.queueNext({ taskId, sessionId: "sess-root", workspacePath: dir });
  assert.equal(first.ok, true, JSON.stringify(first));
  assert.equal(first.itemId, "m1");
  mkdirSync(join(first.outputDir, "src"), { recursive: true });
  const producedFile = join(first.outputDir, "src/result.txt");
  writeFileSync(producedFile, "restart-safe module\n");
  const delivered = engine1.queueComplete({
    taskId, sessionId: "sess-root", claimId: first.claimId, outcome: "delivered",
    summary: "模块完成", evidence: ["file:src/result.txt"], changedFiles: [producedFile],
  });
  assert.equal(delivered.ok, true, JSON.stringify(delivered));
  assert.equal(delivered.verification?.state, "running");
  await oldStarted;
  const beforeRestart = engine1.store.getCampaign(taskId);
  const originalClaim = structuredClone(beforeRestart.workQueue.claims[first.claimId]);
  const originalResult = structuredClone(beforeRestart.workQueue.items.m1.result);
  const originalDispatchId = beforeRestart.workQueue.items.m1.verification.dispatchId;
  assert.ok(originalDispatchId, "首次派发记录 dispatchId");
  assert.equal(beforeRestart.workQueue.items.m1.verification.attempt, 1);
  assert.equal(beforeRestart.workQueue.items.m1.verification.state, "dispatching");
  const oldDone = engine1.waitForQueueVerifications(taskId);
  engine1.dispose();
  engine1 = null;

  const runner2 = makeRunner({ holdWhen: ({ node }) => isQueueVerifier({ kind: node?.kind, nodeId: node?.id }) });
  const reopened = makeEngine(state.dir, runner2);
  engine2 = reopened.engine;
  await engine2.init();
  await waitFor(() => runner2.calls.filter(isQueueVerifier).length === 1, { label: "重启 init 自动重派 verifier" });
  assert.equal(runner2.calls.filter((call) => call.kind === "unit").length, 0, "恢复只派 verifier，不重新执行生产单元");
  const afterRestart = reopened.store.getCampaign(taskId);
  const restartedItem = afterRestart.workQueue.items.m1;
  assert.equal(restartedItem.state, "delivered");
  assert.equal(restartedItem.result.summary, originalResult.summary, "原生产结果不被恢复覆盖");
  assert.deepEqual(afterRestart.workQueue.claims[first.claimId], originalClaim, "原生产 claim/attempt/usage 记录不变");
  assert.deepEqual(Object.keys(afterRestart.workQueue.claims), [first.claimId], "恢复不重复领取生产项");
  assert.equal(restartedItem.verification.state, "dispatching");
  assert.equal(restartedItem.verification.attempt, 2);
  assert.notEqual(restartedItem.verification.dispatchId, originalDispatchId, "重派进入新代次，不复用旧 dispatchId");
  // 同进程重复恢复调用幂等：已有活 watcher 时不再派第二个 verifier。
  assert.deepEqual(engine2.recoverQueueVerifications(), []);
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(runner2.calls.filter(isQueueVerifier).length, 1);

  // 让旧 watcher 在新 watcher 完成前迟到返回 pass=true：代次栅栏必须忽略。
  oldGateResolve();
  await oldDone;
  await new Promise((resolve) => setTimeout(resolve, 20));
  const afterOldLate = reopened.store.getCampaign(taskId);
  assert.equal(afterOldLate.workQueue.items.m1.state, "delivered", "旧 watcher 不得判 verified");
  assert.equal(afterOldLate.workQueue.items.m1.verification.state, "dispatching", "旧 watcher 不得写 failed/rejected 覆盖新派发");
  assert.equal(afterOldLate.workQueue.items.m1.verification.dispatchId, restartedItem.verification.dispatchId);
  assert.equal(afterOldLate.workQueue.items.m1.verifiedBy, undefined);
  assert.equal(afterOldLate.workQueue.items.m1.verification.verifierSessionId, undefined);
  const ledgerBeforeNew = reopened.store.listEntries();
  assert.equal(ledgerBeforeNew.filter((entry) => entry.kind === "queue.item_verified" && entry.campaignId === taskId).length, 0);
  assert.equal(ledgerBeforeNew.filter((entry) => entry.kind === "queue.verifier_settled" && entry.campaignId === taskId).length, 0);

  runner2.release();
  await engine2.waitForQueueVerifications(taskId);
  await waitFor(() => reopened.store.getCampaign(taskId).workQueue.items.m1.state === "verified", { label: "新 watcher 自动 verified" });
  const final = reopened.store.getCampaign(taskId);
  const verifiedItem = final.workQueue.items.m1;
  assert.equal(verifiedItem.state, "verified");
  assert.ok(verifiedItem.verification.verifierSessionId);
  assert.notEqual(verifiedItem.verification.verifierSessionId, "old-verifier-session");
  assert.notEqual(verifiedItem.verification.verifierSessionId, originalClaim.sessionId);
  assert.equal(verifiedItem.verifiedBy, verifiedItem.verification.verifierSessionId);
  assert.equal(verifiedItem.verification.attempt, 2);
  assert.equal(verifiedItem.verification.dispatchId, restartedItem.verification.dispatchId);
  assert.deepEqual(final.workQueue.claims[first.claimId], originalClaim);
  assert.deepEqual(Object.keys(final.workQueue.claims), [first.claimId], "自动复核全程没有二次领取生产项");
  assert.equal(runner2.calls.filter((call) => call.kind === "unit").length, 0);
  assert.equal(runner2.calls.filter(isQueueVerifier).length, 1, "新进程只派一次 verifier");
  const verifyUsage = (final.usage?.entries || []).filter((entry) => entry.stage === "verify" && entry.nodeId === verifiedItem.verification.nodeId);
  assert.equal(verifyUsage.length, 1, "自动 verifier 用量只记一次（旧 watcher 不计）");
  assert.equal(verifyUsage[0].input, 10);
  assert.equal(verifyUsage[0].output, 5);
  assert.equal(verifyUsage[0].attemptId, restartedItem.verification.dispatchId);
  const ledger = reopened.store.listEntries();
  assert.equal(ledger.filter((entry) => entry.kind === "queue.item_verified" && entry.campaignId === taskId).length, 1, "verified 只落账一次");
  assert.equal(ledger.filter((entry) => entry.kind === "queue.verifier_dispatched" && entry.campaignId === taskId).length, 2);
  assert.equal(ledger.filter((entry) => entry.kind === "queue.verifier_settled" && entry.campaignId === taskId).length, 0);

  // verified 自动解锁下游 reduce；这一步仍由原来生产入口领取，不是恢复逻辑做的。
  const second = engine2.queueNext({ taskId, sessionId: "sess-root", workspacePath: dir });
  assert.equal(second.ok, true, JSON.stringify(second));
  assert.equal(second.itemId, "r1");
});
