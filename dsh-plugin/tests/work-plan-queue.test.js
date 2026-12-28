import test from "node:test";
import assert from "node:assert/strict";
import { writeFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import {
  normalizeWorkPlan, workQueueIngestPlan, applyWorkPlan,
  workQueueNext, workQueueComplete, workQueueVerify, summarizeWorkQueue, workQueueList,
} from "../lib/work-queue.js";
import { projectTaskCard } from "../lib/task-entry.js";
import { makeEngine, makeRunner, withTempDir, baseRequest, waitFor } from "./fake-runner.mjs";

const T0 = "2026-01-01T00:00:00.000Z";
const T1 = Date.parse("2026-01-01T00:00:01.000Z");

function basePlan() {
  return {
    planId: "plan_release", goal: "发布 v2 并留下证据", doneWhen: "交付可回读证据",
    items: [
      { id: "a", goal: "实现模块 A", doneWhen: "src/a 有实现与证据", owner: "teamA", kind: "map", boundary: { writeScope: ["src/a/"], maxTokens: 1000, deadlineAt: "2030-01-01T00:00:00.000Z", workerLimit: 1 } },
      { id: "b", goal: "汇总模块 A", doneWhen: "汇总证据可回读", owner: "teamA", kind: "reduce", dependsOn: ["a"], boundary: { writeScope: ["dist/"] } },
    ],
  };
}

function campaignWithPlan(plan, now = T0) {
  const value = normalizeWorkPlan(plan, { now });
  assert.equal(value.ok, true, JSON.stringify(value));
  const c = {
    id: "camp_plan", objective: "发布 v2", status: "planned", workspace: { path: "/tmp/work-plan-test-ws", id: "ws" },
    nodes: value.value.items.map((item) => ({ id: item.id, kind: "unit", status: "pending", title: item.title })),
    units: value.value.items.map((item) => ({ id: item.id, status: "pending" })),
  };
  const applied = applyWorkPlan(c, { plan, now });
  assert.equal(applied.ok, true, JSON.stringify(applied));
  return { c, value: value.value };
}

test("WorkPlan：最终精简 schema，只收 planId/goal/doneWhen/items 与 item 的 7 个公开字段", () => {
  const raw = basePlan();
  const normalized = normalizeWorkPlan(raw, { now: T0 });
  assert.equal(normalized.ok, true, JSON.stringify(normalized));
  const plan = normalized.value;
  assert.equal("revision" in plan, false);
  assert.equal("boundary" in plan, false);
  assert.equal(plan.items[0].owner, "teamA");
  assert.equal(plan.items[0].kind, "map");
  assert.ok(plan.items[0].inputHash, "inputHash 由插件生成，不是调用者输入");
  assert.equal("priority" in plan.items[0], false);
  assert.equal("readyWhen" in plan.items[0], false);
  assert.equal("eligibleTeamIds" in plan.items[0], false);
  assert.equal("claimableUntil" in plan.items[0], false);
  assert.equal("outputDir" in plan.items[0], false);
  assert.equal(plan.items[1].kind, "reduce");
  const generated = normalizeWorkPlan({ goal: "g", items: [{ id: "x", goal: "x", doneWhen: "d" }] });
  assert.equal(generated.ok, true, JSON.stringify(generated));
  assert.match(generated.value.planId, /^plan_/);
  for (const [label, mutator, code] of [
    ["plan revision", (p) => { p.revision = 2; }, "PLAN_INVALID"],
    ["plan boundary", (p) => { p.boundary = {}; }, "PLAN_INVALID"],
    ["item priority", (p) => { p.items[0].priority = 1; }, "PLAN_ITEM_INVALID"],
    ["item readyWhen", (p) => { p.items[0].readyWhen = "delivered"; }, "PLAN_ITEM_INVALID"],
    ["item eligibleTeamIds", (p) => { p.items[0].eligibleTeamIds = ["teamA"]; }, "PLAN_ITEM_INVALID"],
    ["item leaseMs", (p) => { p.items[0].leaseMs = 60000; }, "PLAN_ITEM_INVALID"],
    ["item claimableUntil", (p) => { p.items[0].claimableUntil = "2027-01-01T00:00:00.000Z"; }, "PLAN_ITEM_INVALID"],
    ["item inputHash", (p) => { p.items[0].inputHash = "self-provided"; }, "PLAN_ITEM_INVALID"],
    ["item outputDir", (p) => { p.items[0].outputDir = "somewhere"; }, "PLAN_ITEM_INVALID"],
    ["item gates", (p) => { p.items[0].gates = ["human"]; }, "PLAN_ITEM_INVALID"],
    ["kind verify", (p) => { p.items[0].kind = "verify"; }, "PLAN_ITEM_INVALID"],
    ["owner object", (p) => { p.items[0].owner = { kind: "team", id: "teamA" }; }, "PLAN_ITEM_INVALID"],
    ["bad deadline", (p) => { p.items[0].boundary.deadlineAt = "not-a-date"; }, "TASK_BOUNDARY_INVALID"],
    ["wall boundary", (p) => { p.items[0].boundary.maxWallMs = 5000; }, "TASK_BOUNDARY_INVALID"],
  ]) {
    const bad = basePlan();
    mutator(bad);
    assert.equal(normalizeWorkPlan(bad, { now: T0 }).code, code, label);
  }
});

test("WorkPlan：数组顺序 next、依赖默认 verified 解锁、owner、deadlineAt WINDOW_CLOSED", () => {
  const { c } = campaignWithPlan({
    planId: "plan_order", goal: "g", doneWhen: "d",
    items: [
      { id: "first", goal: "顺序第一", doneWhen: "d1", owner: "teamA", boundary: { writeScope: ["src/first/"] } },
      { id: "other", goal: "同队第二", doneWhen: "d2", owner: "teamA", dependsOn: ["first"], boundary: { writeScope: ["src/other/"] } },
      { id: "reduce", goal: "reduce 只等 verified", doneWhen: "d3", owner: "teamA", kind: "reduce", dependsOn: ["first"], boundary: { writeScope: ["dist/"] } },
      { id: "supervise", goal: "只读监督", doneWhen: "d4", kind: "supervise", owner: "any" },
      { id: "expired", goal: "窗口外", doneWhen: "never", owner: "teamA", boundary: { writeScope: ["late/"], deadlineAt: "2025-12-31T23:59:59.000Z" } },
    ],
  }, T0);
  const ownerA = { owner: { kind: "team", id: "teamA", sessionId: "sA" }, ownerKey: "team:teamA", teamId: "teamA", sessionId: "sA", limit: 1 };
  const ownerB = { ...ownerA, owner: { kind: "team", id: "teamB", sessionId: "sB" }, ownerKey: "team:teamB", teamId: "teamB", sessionId: "sB" };
  const wrongOwner = workQueueNext(c, { ...ownerB, itemId: "first", nowMs: T1 });
  assert.equal(wrongOwner.code, "ITEM_NOT_CLAIMABLE");
  assert.ok(wrongOwner.reasons.some((r) => r.code === "OWNER_MISMATCH"));
  const expired = workQueueNext(c, { ...ownerA, itemId: "expired", nowMs: T1 });
  assert.equal(expired.code, "WINDOW_CLOSED");
  assert.equal(expired.deadlineAt, "2025-12-31T23:59:59.000Z");
  const one = workQueueNext(c, { ...ownerA, nowMs: T1 });
  assert.equal(one.ok, true, JSON.stringify(one));
  assert.equal(one.itemId, "first", "没有 priority，数组首个合格项先领");
  assert.equal(one.state, "running");
  assert.equal("priority" in one, false);
  const again = workQueueNext(c, { ...ownerA, nowMs: T1 + 1 });
  assert.equal(again.replayed, true);
  assert.equal(again.claimId, one.claimId);
  assert.equal(workQueueComplete(c, { claimId: one.claimId, outcome: "delivered", summary: "implemented", evidence: ["file:src/first/out.txt"], changedFiles: [join(one.outputDir, "src/first/out.txt")], ownerKey: ownerA.ownerKey, sessionId: "sA", nowMs: T1 + 2 }).ok, true);
  let after = workQueueList(c, ownerA);
  assert.ok(after.items.find((i) => i.itemId === "other").reasons.some((r) => r.code === "DEPENDENCY_NOT_READY" && r.required === "verified"));
  assert.equal(workQueueNext(c, { ...ownerA, nowMs: T1 + 3 }).itemId, "supervise", "没有依赖的 supervise 仍可领取；first 下游未 verified 不可领");
  const sup = workQueueNext(c, { ...ownerA, itemId: "supervise", nowMs: T1 + 4 });
  assert.equal(sup.kind, "supervise");
  assert.equal(workQueueComplete(c, { claimId: sup.claimId, outcome: "delivered", evidence: ["observation:ok"], ownerKey: ownerA.ownerKey, sessionId: "sA", nowMs: T1 + 5 }).ok, true);
  assert.equal(c.workQueue.items.supervise.verification, undefined, "supervise 不进入独立验收");
  const verified = workQueueVerify(c, { itemId: "first", verifierSessionId: "independent-verifier", evidence: ["review:first-ok"], summary: "独立核对通过", now: new Date(T1 + 6).toISOString() });
  assert.equal(verified.ok, true, JSON.stringify(verified));
  after = workQueueList(c, ownerA);
  assert.equal(after.items.find((i) => i.itemId === "other").reasons.length, 0);
  assert.equal(after.items.find((i) => i.itemId === "reduce").reasons.length, 0);
  const two = workQueueNext(c, { ...ownerA, nowMs: T1 + 7 });
  assert.equal(two.itemId, "other", "数组顺序先于 reduce");
  assert.equal(workQueueComplete(c, { claimId: two.claimId, outcome: "released", ownerKey: ownerA.ownerKey, sessionId: "sA", nowMs: T1 + 8 }).ok, true);
  const three = workQueueNext(c, { ...ownerA, nowMs: T1 + 9 });
  assert.equal(three.itemId, "other", "released 后仍按原数组顺序重领");
  assert.equal(workQueueComplete(c, { claimId: three.claimId, outcome: "delivered", evidence: ["file:src/other/out.txt"], changedFiles: [join(three.outputDir, "src/other/out.txt")], ownerKey: ownerA.ownerKey, sessionId: "sA", nowMs: T1 + 10 }).ok, true);
  assert.equal(workQueueNext(c, { ...ownerA, nowMs: T1 + 11 }).itemId, "reduce", "other 仍 delivered 未 verified；reduce 只依赖已 verified 的 first，可按序领取");
});

test("WorkPlan：100 项 delivered→独立 verify→verified，零工作项人类验收与通知，任务卡下一步仍为 agent", () => {
  const items = Array.from({ length: 100 }, (_, i) => ({ id: `w${i + 1}`, goal: `工作 ${i + 1}`, doneWhen: "证据可回读", owner: "any", boundary: { writeScope: [`src/w${i + 1}/`] } }));
  const { c } = campaignWithPlan({ planId: "plan_100", goal: "批量", doneWhen: "100 项 verified", items }, "2026-01-01T00:00:00.000Z");
  const owner = { owner: { kind: "team", id: "teamA", sessionId: "sA" }, ownerKey: "team:teamA", teamId: "teamA", sessionId: "sA", limit: 1 };
  for (let i = 0; i < 100; i += 1) {
    const claim = workQueueNext(c, { ...owner, nowMs: T1 + i * 3 });
    assert.equal(claim.ok, true, JSON.stringify(claim));
    assert.equal(claim.itemId, `w${i + 1}`);
    const done = workQueueComplete(c, { claimId: claim.claimId, outcome: "delivered", evidence: [`file:${claim.itemId}.txt`], changedFiles: [join(claim.outputDir, `src/w${i + 1}/out.txt`)], ownerKey: owner.ownerKey, sessionId: "sA", nowMs: T1 + i * 3 + 1 });
    assert.equal(done.ok, true, JSON.stringify(done));
    assert.equal(done.nextAction.verb, "auto_verify");
    const verified = workQueueVerify(c, { itemId: claim.itemId, verifierSessionId: "different-verifier", evidence: ["review:ok"], now: new Date(T1 + i * 3 + 2).toISOString() });
    assert.equal(verified.ok, true, JSON.stringify(verified));
    assert.equal(verified.nextAction.owner, "agent");
  }
  const summary = summarizeWorkQueue(c);
  assert.equal(summary.counts.total, 100);
  assert.equal(summary.counts.verified, 100);
  assert.equal(summary.counts.accepted, 0);
  assert.equal(summary.deliveredIsAccepted, false);
  const card = projectTaskCard(c);
  assert.equal(card.humanDecision ?? null, null);
  assert.equal(card.nextAction?.owner, "agent");
  assert.equal(card.queue?.counts?.verified, 100);
  assert.equal(c.humanDecision, undefined);
  assert.equal(c.reports, undefined);
});

test("WorkPlan：ingest 直接登记（无复核/修订），start(planId) 直接激活并跑通 next→complete→verify→reduce", async () => {
  const { dir, cleanup } = withTempDir("agent-cluster-work-plan-ws-");
  const storeTemp = withTempDir("agent-cluster-work-plan-store-");
  const runner = makeRunner();
  runner.tracker = { snapshot: () => ({ usage: { known: true, input: 0, output: 0, cached: 0 } }) };
  const { engine } = makeEngine(storeTemp.dir, runner);
  try {
    await engine.init();
    const host = await engine.startCampaign(baseRequest({ objective: "承载 WorkPlan 的规划任务", workspacePath: dir, plan: { units: [{ title: "规划册宿主", prompt: "只读" }] } }));
    assert.equal(host.ok, true, JSON.stringify(host.errors));
    for (let i = 0; i < 100 && engine.store.getCampaign(host.campaign.id).status !== "completed"; i += 1) await new Promise((resolve) => setTimeout(resolve, 10));
    const raw = {
      planId: "plan_engine", goal: "发布并汇总", doneWhen: "map 与 reduce 均独立 verified",
      items: [
        { id: "m", goal: "产出模块文件", doneWhen: "文件与证据存在", owner: "any", kind: "map", boundary: { writeScope: ["src/"], maxTokens: 1000 } },
        { id: "r", goal: "汇总模块结果", doneWhen: "汇总证据可回读", owner: "any", kind: "reduce", dependsOn: ["m"], boundary: { writeScope: ["dist/"] } },
      ],
    };
    const ingested = engine.ingestWorkPlan({ taskId: host.campaign.id, plan: raw });
    assert.equal(ingested.ok, true, JSON.stringify(ingested));
    assert.equal(ingested.planId, "plan_engine");
    assert.equal(ingested.plan.revision, undefined);
    assert.equal(ingested.plan.reviewed, undefined);
    assert.equal(engine.reviewWorkPlan, undefined);
    assert.equal(engine.reviseWorkPlan, undefined);
    const started = await engine.startWorkPlan({ planId: "plan_engine", workspacePath: dir });
    assert.equal(started.ok, true, JSON.stringify(started));
    const run = engine.store.getCampaign(started.taskId);
    assert.notEqual(run.id, host.campaign.id);
    assert.equal(run.workQueue.planId, "plan_engine");
    assert.equal(run.workQueue.planRevision, undefined);
    assert.deepEqual(run.workQueue.order, ["m", "r"]);
    assert.deepEqual(run.workQueue.items.m.plannedWriteScope, ["src/"]);
    assert.match(run.workQueue.items.m.writeScope[0], /^\.cluster-work\//);
    assert.equal(run.workQueue.items.r.dependsOn[0], "m");
    assert.equal("priority" in run.workQueue.items.m, false);
    assert.equal("readyWhen" in run.workQueue.items.r, false);
    const again = await engine.startWorkPlan({ planId: "plan_engine", workspacePath: dir });
    assert.equal(again.code, "PLAN_ALREADY_STARTED");
    assert.equal(again.taskId, run.id);
    const first = engine.queueNext({ taskId: run.id, sessionId: "sess-root", workspacePath: dir });
    assert.equal(first.ok, true, JSON.stringify(first));
    assert.equal(first.itemId, "m");
    assert.equal(first.state, "running");
    mkdirSync(join(first.outputDir, "src"), { recursive: true });
    writeFileSync(join(first.outputDir, "src/result.txt"), "module done\n");
    const delivered = engine.queueComplete({ taskId: run.id, sessionId: "sess-root", claimId: first.claimId, outcome: "delivered", summary: "module done", evidence: ["file:src/result.txt"], changedFiles: [join(first.outputDir, "src/result.txt")] });
    assert.equal(delivered.ok, true, JSON.stringify(delivered));
    assert.equal(delivered.verification?.state, "running", "complete(delivered) 必须自动派出独立 verifier");
    assert.equal(run.workQueue.items.m.verification.state, "dispatching");
    assert.ok(runner.calls.some((call) => call.nodeId === delivered.verification.nodeId && call.kind === "verify"), "插件必须真正执行 verifier 会话，不能只写状态");
    const held = engine.queueNext({ taskId: run.id, sessionId: "sess-root", workspacePath: dir });
    assert.equal(held.code, "QUEUE_HELD", "reduce 不能被 delivered 解锁");
    assert.ok(held.held.some((entry) => entry.reasons.some((reason) => reason.code === "DEPENDENCY_NOT_READY" && reason.required === "verified")));
    await engine.waitForQueueVerifications(run.id);
    assert.equal(run.workQueue.items.m.state, "verified", "独立 verifier pass 后应自动 verified");
    assert.notEqual(run.workQueue.items.m.verification.verifierSessionId, run.workQueue.items.m.verification.producerSessionId);
    assert.equal(run.workQueue.items.m.verifiedBy, run.workQueue.items.m.verification.verifierSessionId);
    const second = engine.queueNext({ taskId: run.id, sessionId: "sess-root", workspacePath: dir });
    assert.equal(second.ok, true, JSON.stringify(second));
    assert.equal(second.itemId, "r");
    mkdirSync(join(second.outputDir, "dist"), { recursive: true });
    writeFileSync(join(second.outputDir, "dist/summary.txt"), "all modules summarized\n");
    const deliveredR = engine.queueComplete({ taskId: run.id, sessionId: "sess-root", claimId: second.claimId, outcome: "delivered", summary: "summary", evidence: ["file:dist/summary.txt"], changedFiles: [join(second.outputDir, "dist/summary.txt")] });
    assert.equal(deliveredR.ok, true, JSON.stringify(deliveredR));
    await engine.waitForQueueVerifications(run.id);
    assert.equal(run.workQueue.items.r.state, "verified", "reduce 也必须由自动独立 verifier 收口");
    assert.equal(runner.calls.filter((call) => call.kind === "verify").length, 2);
    const final = summarizeWorkQueue(run);
    assert.equal(final.counts.verified, 2);
    assert.equal(final.counts.accepted, 0);
    await waitFor(() => engine.store.getCampaign(run.id).status === "completed", { label: "WorkPlan 池全部 verified 后自动收口" });
    const closed = engine.store.getCampaign(run.id);
    assert.equal(closed.mission.ok, true);
    assert.equal(closed.verification.mode, "independent");
    assert.ok(closed.nodes.filter((node) => node.kind === "verify").every((node) => node.status === "completed"));
    assert.equal(closed.nodes.some((node) => ["pending", "running", "queued"].includes(node.status)), false);
  } finally {
    engine.disposed = true;
    cleanup();
    storeTemp.cleanup();
  }
});
