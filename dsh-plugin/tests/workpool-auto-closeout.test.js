import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { missionComplete } from "../lib/contracts.js";
import { summarizeWorkQueue } from "../lib/work-queue.js";
import { maybeCloseQueueCampaign, prepareWorkQueueCloseout } from "../lib/queue-closeout.js";
import { makeEngine, makeRunner, withTempDir, baseRequest, waitFor } from "./fake-runner.mjs";
import { panelActor } from "./helpers/actor.mjs";

const AT = "2026-01-01T00:00:00.000Z";

function itemOf(id, state, extra = {}) {
  return {
    id, kind: "map", goal: `${id} goal`, doneWhen: "证据可回读", state, attempt: 1,
    result: state === "verified" || state === "delivered" ? { summary: "完成", evidence: ["file:a.txt"] } : null,
    verification: state === "verified" ? { state: "verified", verifierSessionId: "verifier-1", evidence: ["review:ok"] } : undefined,
    verifiedBy: state === "verified" ? "verifier-1" : undefined,
    verifiedAt: state === "verified" ? AT : undefined,
    ...extra,
  };
}

function queueCampaign(items, { verifyDeps = null } = {}) {
  const nodes = items.map((item) => ({
    id: item.nodeId || item.id, kind: "unit",
    status: item.kind === "supervise" ? (item.state === "delivered" ? "submitted" : "pending") : item.state,
  }));
  const deps = verifyDeps || items.map((item) => item.nodeId || item.id);
  nodes.push({ id: "verify", kind: "verify", status: "pending", deps, verifies: deps });
  const units = items.map((item) => ({
    id: item.nodeId || item.id, status: item.kind === "supervise" ? "submitted" : item.state,
    ...(item.kind === "supervise" ? { supervision: true, production: false } : {}),
  }));
  return {
    id: "c-closeout", status: "running", verification: { mode: "independent" },
    nodes, units,
    workQueue: {
      order: items.map((item) => item.id),
      items: Object.fromEntries(items.map((item) => [item.id, item])),
    },
  };
}

test("收口前置：仅全部 verified 才 ready；blocked/released/未全 verified 不误收口", () => {
  const readyCampaign = queueCampaign([itemOf("u1", "verified"), itemOf("u2", "verified")]);
  const ready = prepareWorkQueueCloseout(readyCampaign, { now: AT });
  assert.equal(ready.ready, true);
  assert.equal(readyCampaign.nodes.find((n) => n.id === "verify").status, "completed");
  assert.equal(readyCampaign.nodes.find((n) => n.id === "verify").verification.independent, true);
  assert.equal(readyCampaign.nodes.find((n) => n.id === "verify").verification.source, "queue_item_verifications");
  assert.ok(readyCampaign.units.every((u) => u.status === "accepted" && u.verified === true && u.validated === true && u.evidenceComplete === true));
  assert.equal(missionComplete(readyCampaign).ok, true);

  for (const [label, items] of [
    ["open", [itemOf("u1", "verified"), itemOf("u2", "open")]],
    ["delivered", [itemOf("u1", "verified"), itemOf("u2", "delivered")]],
    ["blocked", [itemOf("u1", "verified"), itemOf("u2", "blocked")]],
    ["stopped", [itemOf("u1", "verified"), itemOf("u2", "stopped")]],
  ]) {
    const campaign = queueCampaign(items);
    const prepared = prepareWorkQueueCloseout(campaign, { now: AT });
    assert.equal(prepared.ready, false, label);
    assert.equal(campaign.nodes.find((n) => n.id === "verify").status, "pending", `${label} 的 verify 保持 pending`);
    assert.equal(campaign.units.some((unit) => unit.status === "accepted"), false, `${label} 不把 unit 记 accepted`);
  }

  const uncovered = queueCampaign([itemOf("u1", "verified")], { verifyDeps: ["u1", "integrate"] });
  assert.equal(prepareWorkQueueCloseout(uncovered, { now: AT }).ready, false);
  assert.equal(prepareWorkQueueCloseout(uncovered, { now: AT }).reason, "verify_dependency_uncovered");
  assert.equal(uncovered.nodes.find((n) => n.id === "verify").status, "pending");

  // supervise 只读监督不参与生产/验收分母；生产项 verified + 监督项 delivered 可以收口。
  const withSupervise = queueCampaign([
    itemOf("u1", "verified"),
    itemOf("s", "delivered", { kind: "supervise", nodeId: "u2", readOnly: true, production: false, supervision: true }),
  ]);
  const preparedSup = prepareWorkQueueCloseout(withSupervise, { now: AT });
  assert.equal(preparedSup.ready, true);
  assert.equal(withSupervise.units.find((u) => u.id === "u1").status, "accepted");
  assert.equal(withSupervise.units.find((u) => u.id === "u2").status, "submitted", "监督单元不被铸造 accepted");
  assert.equal(missionComplete(withSupervise).ok, true);
});

async function startBatch(t, { items, goal = "批量核对证据", mode = "auto", gates = null } = {}) {
  const ws = withTempDir("agent-cluster-p1-close-ws-");
  const state = withTempDir("agent-cluster-p1-close-state-");
  const runner = makeRunner();
  runner.tracker = { snapshot: () => ({ usage: { known: true, input: 0, output: 0, cached: 0 } }) };
  const { engine } = makeEngine(state.dir, runner);
  t.after(() => { engine.disposed = true; ws.cleanup(); state.cleanup(); });
  await engine.init();
  const request = baseRequest({
    objective: goal, workspacePath: ws.dir,
    plan: {
      units: items.map((item) => ({ title: item.slice(0, 20), prompt: item })),
      verify: true, maxFixRounds: 0, topology: "mapReduce", verifyPrompt: "逐项核对证据",
    },
    taskEntry: { config: "batch", mode, ...(gates ? { gates: [...gates] } : {}), queue: true, items: [...items], doneWhen: "每项证据可回读", boundary: {} },
  });
  const started = await engine.startCampaign(request);
  assert.equal(started.ok, true, JSON.stringify(started.errors));
  return { engine, taskId: started.campaign.id, workspacePath: ws.dir };
}

function deliverWithFile(engine, taskId, workspacePath, sessionId = "sess-root") {
  const claim = engine.queueNext({ taskId, sessionId, workspacePath });
  assert.equal(claim.ok, true, JSON.stringify(claim));
  mkdirSync(claim.outputDir, { recursive: true });
  const file = join(claim.outputDir, "result.txt");
  writeFileSync(file, "result\n");
  const done = engine.queueComplete({
    taskId, sessionId, claimId: claim.claimId, outcome: "delivered",
    summary: "完成", evidence: ["file:result.txt"], changedFiles: [file],
  });
  assert.equal(done.ok, true, JSON.stringify(done));
  return { claim, done };
}

test("真实引擎：items + project_final 在真人批准后自动收口，批准前停在 awaiting-human", async (t) => {
  const { engine, taskId, workspacePath } = await startBatch(t, { items: ["读取 a"], mode: "gated", gates: ["project_final"] });
  deliverWithFile(engine, taskId, workspacePath);
  await engine.waitForQueueVerifications(taskId);
  await waitFor(() => {
    const c = engine.store.getCampaign(taskId);
    return c.status === "awaiting-human" && c.approvals.some((a) => a.state === "pending" && a.gate === "project_final");
  }, { label: "等待 project_final 真人关口" });
  const pending = engine.store.getCampaign(taskId);
  assert.equal(pending.status, "awaiting-human", "未批准 project_final 不得收口");
  assert.equal(pending.mission?.ok, undefined, "未批准时不写完成结论");
  assert.equal(engine.humanGateGranted(pending, "project_final"), false);
  const approved = await engine.approve(taskId, { actor: panelActor() });
  assert.equal(approved.ok, true, approved.error || approved.code);
  await waitFor(() => engine.store.getCampaign(taskId).status === "completed", { label: "project_final 批准后自动收口" });
  const final = engine.store.getCampaign(taskId);
  assert.deepEqual(final.mission, { ok: true, missing: [] });
  assert.equal(final.nodes.find((node) => node.kind === "verify").status, "completed");
  assert.ok(final.approvals.some((a) => a.state === "grant" && (a.gate === "project_final" || a.action === "gate.project_final")));
  assert.equal(final.humanApproved, true);
});

test("真实引擎：high_risk 工作池未获批前 next 被拒，批准后才可领取", async (t) => {
  const { engine, taskId, workspacePath } = await startBatch(t, { items: ["读取 a"], mode: "gated", gates: ["high_risk"] });
  let campaign = engine.store.getCampaign(taskId);
  assert.equal(campaign.status, "awaiting-human");
  assert.ok(campaign.approvals.some((item) => item.state === "pending" && item.gate === "high_risk"));
  const denied = engine.queueNext({ taskId, sessionId: "sess-root", workspacePath });
  assert.equal(denied.ok, false);
  assert.equal(denied.code, "QUEUE_HUMAN_GATE_PENDING");
  assert.equal(denied.status, 409);
  assert.equal(Object.keys(engine.store.getCampaign(taskId).workQueue.claims || {}).length, 0, "未获批前不得产生 claim");
  const approved = await engine.approve(taskId, { actor: panelActor() });
  assert.equal(approved.ok, true, approved.error || approved.code);
  await waitFor(() => ["planned", "running"].includes(engine.store.getCampaign(taskId).status), { label: "high_risk 批准后工作池离开 awaiting-human" });
  const claim = engine.queueNext({ taskId, sessionId: "sess-root", workspacePath });
  assert.equal(claim.ok, true, JSON.stringify(claim));
});

test("真实引擎：2 项 items 全部独立 verified 后自动收口 completed，不留 pending verify/running", async (t) => {
  const { engine, taskId, workspacePath } = await startBatch(t, { items: ["读取 a", "读取 b"] });
  for (let i = 0; i < 2; i += 1) {
    deliverWithFile(engine, taskId, workspacePath);
    await engine.waitForQueueVerifications(taskId);
  }
  await waitFor(() => engine.store.getCampaign(taskId).status === "completed", { label: "工作池自动收口 completed" });
  const final = engine.store.getCampaign(taskId);
  assert.deepEqual(final.mission, { ok: true, missing: [] });
  assert.deepEqual(summarizeWorkQueue(final).counts.verified, 2);
  assert.equal(final.nodes.some((node) => ["pending", "running", "queued"].includes(node.status)), false);
  const verifyNode = final.nodes.find((node) => node.kind === "verify");
  assert.equal(verifyNode.status, "completed");
  assert.equal(verifyNode.verification.independent, true);
  assert.ok(final.units.every((unit) => unit.status === "accepted"));
  assert.equal(final.humanApproved, false, "verified 收口不冒充真人 accepted");
  assert.deepEqual(final.approvals || [], []);
});

test("真实引擎：blocked/released/未全 verified 不自动收口，释放后重新交付并 verified 才收口", async (t) => {
  const { engine, taskId, workspacePath } = await startBatch(t, { items: ["读取 a", "读取 b"] });
  deliverWithFile(engine, taskId, workspacePath);
  await engine.waitForQueueVerifications(taskId);
  await new Promise((resolve) => setTimeout(resolve, 20));
  let current = engine.store.getCampaign(taskId);
  assert.notEqual(current.status, "completed", "还有 open 项时不收口");
  assert.equal(current.nodes.find((node) => node.kind === "verify").status, "pending");

  const claim2 = engine.queueNext({ taskId, sessionId: "sess-root", workspacePath });
  assert.equal(claim2.ok, true, JSON.stringify(claim2));
  const released = engine.queueComplete({ taskId, sessionId: "sess-root", claimId: claim2.claimId, outcome: "released" });
  assert.equal(released.ok, true, JSON.stringify(released));
  await new Promise((resolve) => setTimeout(resolve, 20));
  current = engine.store.getCampaign(taskId);
  assert.notEqual(current.status, "completed", "released 回 open 时不收口");
  assert.equal(current.nodes.find((node) => node.kind === "verify").status, "pending");

  const claim3 = engine.queueNext({ taskId, sessionId: "sess-root", workspacePath });
  assert.equal(claim3.ok, true, JSON.stringify(claim3));
  const blocked = engine.queueComplete({
    taskId, sessionId: "sess-root", claimId: claim3.claimId, outcome: "blocked", summary: "环境缺件",
  });
  assert.equal(blocked.ok, true, JSON.stringify(blocked));
  await new Promise((resolve) => setTimeout(resolve, 20));
  current = engine.store.getCampaign(taskId);
  assert.notEqual(current.status, "completed", "blocked 项存在时不收口");
  assert.equal(current.nodes.find((node) => node.kind === "verify").status, "pending");
  assert.equal(maybeCloseQueueCampaign(engine, taskId), null, "blocked 场景即使再次触发收口也保持未收口");
});

test("重启恢复：旧快照停在“全部 verified 但 verify pending/running”时 init 幂等补收口", async (t) => {
  const ws = withTempDir("agent-cluster-p1-restart-ws-");
  const state = withTempDir("agent-cluster-p1-restart-state-");
  const runner = makeRunner();
  runner.tracker = { snapshot: () => ({ usage: { known: true, input: 0, output: 0, cached: 0 } }) };
  const first = makeEngine(state.dir, runner);
  let second = null;
  t.after(() => {
    first.engine.disposed = true;
    if (second) second.engine.disposed = true;
    ws.cleanup(); state.cleanup();
  });
  await first.engine.init();
  const started = await first.engine.startCampaign(baseRequest({
    objective: "重启前已全部 verified 的工作池", workspacePath: ws.dir,
    plan: { units: [{ title: "读取 a", prompt: "读取 a" }], verify: true, maxFixRounds: 0, topology: "mapReduce", verifyPrompt: "核对证据" },
    taskEntry: { config: "batch", mode: "auto", queue: true, items: ["读取 a"], doneWhen: "证据可回读", boundary: {} },
  }));
  assert.equal(started.ok, true, JSON.stringify(started.errors));
  const taskId = started.campaign.id;
  deliverWithFile(first.engine, taskId, ws.dir);
  await first.engine.waitForQueueVerifications(taskId);
  await waitFor(() => first.engine.store.getCampaign(taskId).status === "completed", { label: "首次收口" });
  const stale = first.engine.store.getCampaign(taskId);
  stale.status = "running";
  stale.mission = { complete: false };
  delete stale.completedAt; delete stale.finalizedAt; delete stale.finalized; delete stale.scorecard;
  delete stale.lifecycleRetirement; delete stale.finalizedResiduals;
  const verifyNode = stale.nodes.find((node) => node.kind === "verify");
  verifyNode.status = "pending";
  delete verifyNode.verification; delete verifyNode.result; delete verifyNode.endedAt; delete verifyNode.startedAt;
  for (const unit of stale.units) { unit.status = "verified"; delete unit.verified; delete unit.validated; delete unit.acceptedAt; }
  first.engine.store.saveCampaign(stale);
  first.engine.disposed = true;

  second = makeEngine(state.dir, makeRunner());
  await second.engine.init();
  await waitFor(() => second.engine.store.getCampaign(taskId).status === "completed", { label: "重启后自动补收口" });
  const recovered = second.engine.store.getCampaign(taskId);
  assert.deepEqual(recovered.mission, { ok: true, missing: [] });
  assert.equal(recovered.nodes.find((node) => node.kind === "verify").status, "completed");
  assert.equal(recovered.nodes.some((node) => ["pending", "running", "queued"].includes(node.status)), false);
});
