import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, existsSync, writeFileSync, mkdirSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  normalizeWorkBoundary, applyWorkQueue, workQueueNext, workQueueComplete, summarizeWorkQueue, checkChangedFiles,
} from "../lib/work-queue.js";
import { normalizeTaskStart, translateTaskStart } from "../lib/task-entry.js";
import { ClusterEngine } from "../lib/engine.js";
import { PersistentTeamRegistry } from "../lib/persistent-teams.js";
import { TeamRegistry } from "../lib/team.js";
import { createClusterTools } from "../lib/tools.js";

function campaignWithUnits(n = 3, dir = "/tmp/work-queue-test-ws") {
  const now = "2026-01-01T00:00:00.000Z";
  const c = {
    id: "camp_queue", status: "planned", workspace: { path: dir, id: "ws" }, workspacePath: dir,
    nodes: Array.from({ length: n }, (_, i) => ({ id: `u${i + 1}`, kind: "unit", status: "pending", title: `item ${i + 1}` })),
    units: Array.from({ length: n }, (_, i) => ({ id: `u${i + 1}`, status: "pending" })),
  };
  const applied = applyWorkQueue(c, { items: Array.from({ length: n }, (_, i) => `do work ${i + 1}`), doneWhen: "all evidence checked", boundary: { writeScope: ["src/"], maxTokens: 1000, deadlineAt: "2099-01-01T00:00:00.000Z", workerLimit: 2 }, now });
  assert.equal(applied.ok, true, JSON.stringify(applied));
  return c;
}

test("task-entry: shape derived from items/schedule/gates, selectors rejected, watch/gated fail-closed", () => {
  const batch = normalizeTaskStart({ goal: "g", doneWhen: "d", items: [" a ", "b"], boundary: { writeScope: "src/", workerLimit: 0 } });
  assert.equal(batch.ok, true, JSON.stringify(batch));
  assert.equal(batch.value.config, "batch");
  assert.deepEqual(batch.value.items, ["a", "b"]);
  assert.equal(batch.value.boundary.workerLimit, 0);
  const req = translateTaskStart(batch.value);
  assert.equal(req.topology, "mapReduce");
  assert.equal(req.units.length, 2);
  assert.equal(req.taskEntry.queue, true);
  assert.equal(req.taskEntry.items.length, 2);
  // 新的选择字段契约：config/mode 不再是入参，传了必须拒绝，构型只由字段推导。
  for (const legacy of [{ config: "batch" }, { mode: "gated" }, { topology: "mapReduce" }]) {
    const rejected = normalizeTaskStart({ goal: "g", doneWhen: "d", ...legacy });
    assert.equal(rejected.ok, false, JSON.stringify(legacy));
    assert.equal(rejected.code, "TASK_INVALID_ARGUMENT", JSON.stringify(legacy));
  }
  assert.equal(normalizeTaskStart({ goal: "g", doneWhen: "d", schedule: "every 1h" }).code, "TASK_SCHEDULE_INVALID");
  assert.equal(normalizeTaskStart({ goal: "g", doneWhen: "d", gates: ["human approval"] }).code, "TASK_GATES_INVALID");
  assert.equal(normalizeTaskStart({ goal: "g", doneWhen: "d", items: [] }).code, "TASK_ITEMS_REQUIRED");
  assert.equal(normalizeTaskStart({ goal: "g", doneWhen: "d", boundary: { workerLimit: 1 } }).code, "TASK_BOUNDARY_INVALID");
  assert.equal(normalizeTaskStart({ goal: "g", doneWhen: "d", items: ["a"], boundary: { workerLimit: 65 } }).code, "TASK_BOUNDARY_INVALID");
  assert.equal(normalizeWorkBoundary({ writeScope: [""] }).ok, false);
  assert.equal(normalizeWorkBoundary({ maxTokens: 0 }).ok, false);
});

test("work pool: single claim, lease expiry, idempotent complete, release/block, inputHash", () => {
  const c = campaignWithUnits(3);
  let now = Date.parse(c.workQueue.createdAt);
  const iso = () => new Date(now).toISOString();
  const a = workQueueNext(c, { owner: { kind: "team", id: "t1" }, ownerKey: "team:t1", limit: 1, sessionId: "s1", actionKey: "a-claim-1", leaseMs: 30000, nowMs: now, nowIso: iso() });
  assert.equal(a.ok, true, JSON.stringify(a));
  assert.equal(a.owner.kind, "team");
  assert.equal(a.attempt, 1);
  assert.equal(a.outputDir, join(c.workspace.path, ".cluster-work", c.id, "u1", a.claimId));
  const again = workQueueNext(c, { owner: { kind: "team", id: "t1" }, ownerKey: "team:t1", limit: 1, sessionId: "s1", actionKey: "a-claim-1", nowMs: now, nowIso: iso() });
  assert.equal(again.claimId, a.claimId);
  assert.equal(again.replayed, true);
  const other = workQueueNext(c, { owner: { kind: "team", id: "t2" }, ownerKey: "team:t2", limit: 1, sessionId: "s2", actionKey: "b-claim-1", nowMs: now, nowIso: iso() });
  assert.equal(other.ok, true);
  assert.equal(other.itemId, "u2");
  // A's lease expires; B can reclaim u1, attempt increments.
  now += 30001;
  const b2 = workQueueNext(c, { owner: { kind: "team", id: "t2" }, ownerKey: "team:t2", limit: 2, sessionId: "s2", actionKey: "b2-reclaim", nowMs: now, nowIso: iso() });
  assert.equal(b2.ok, true, JSON.stringify(b2));
  assert.equal(b2.itemId, "u1");
  assert.equal(b2.attempt, 2);
  assert.ok(b2.expiredClaims.includes(a.claimId));
  // A's old claim cannot complete.
  const stale = workQueueComplete(c, { claimId: a.claimId, outcome: "delivered", summary: "x", evidence: ["e"], ownerKey: "team:t1", sessionId: "s1", actionKey: "stale-done", nowMs: now, nowIso: iso() });
  assert.equal(stale.code, "LEASE_EXPIRED");
  // Wrong owner, missing evidence, wrong scope all fail-closed and do not mutate.
  assert.equal(workQueueComplete(c, { claimId: b2.claimId, outcome: "delivered", summary: "x", evidence: ["e"], ownerKey: "team:t1", sessionId: "s1", actionKey: "wrong-owner", nowMs: now, nowIso: iso() }).code, "CLAIM_OWNER_MISMATCH");
  assert.equal(workQueueComplete(c, { claimId: b2.claimId, outcome: "delivered", summary: "x", evidence: [], ownerKey: "team:t2", sessionId: "s2", actionKey: "no-evidence", nowMs: now, nowIso: iso() }).code, "QUEUE_EVIDENCE_REQUIRED");
  assert.equal(workQueueComplete(c, { claimId: b2.claimId, outcome: "delivered", summary: "x", evidence: ["e"], changedFiles: ["other/x.js"], ownerKey: "team:t2", sessionId: "s2", actionKey: "bad-scope", nowMs: now, nowIso: iso() }).code, "WRITE_SCOPE_VIOLATION");
  // delivered must carry evidence and an in-scope changed file; repeats are idempotent.
  const done = workQueueComplete(c, { claimId: b2.claimId, outcome: "delivered", summary: "done", evidence: ["file:result.js"], changedFiles: [`${a.writeScope[0]}result.js`], actionKey: "done-1", ownerKey: "team:t2", sessionId: "s2", nowMs: now, nowIso: iso() });
  assert.equal(done.ok, true, JSON.stringify(done));
  assert.equal(done.result, "delivered");
  assert.equal(done.state, "delivered");
  assert.equal(c.nodes[0].status, "submitted");
  assert.equal(c.units[0].status, "submitted");
  assert.notEqual(c.status, "accepted");
  const replay = workQueueComplete(c, { claimId: b2.claimId, outcome: "delivered", summary: "done", evidence: ["file:result.js"], changedFiles: [`${a.writeScope[0]}result.js`], actionKey: "done-1", ownerKey: "team:t2", sessionId: "s2", nowMs: now, nowIso: iso() });
  assert.equal(replay.replayed, true);
  assert.equal(replay.state, "delivered");
  const conflict = workQueueComplete(c, { claimId: b2.claimId, outcome: "blocked", summary: "changed", ownerKey: "team:t2", sessionId: "s2", actionKey: "changed-after-done", nowMs: now, nowIso: iso() });
  assert.equal(conflict.code, "CLAIM_ALREADY_FINISHED");
  // Active B's other claim u2 -> released returns to pool.
  const rel = workQueueComplete(c, { claimId: other.claimId, outcome: "released", summary: "", actionKey: "release-b", ownerKey: "team:t2", sessionId: "s2", nowMs: now, nowIso: iso() });
  assert.equal(rel.ok, true, JSON.stringify(rel));
  assert.equal(c.workQueue.items.u2.state, "open");
  assert.equal(c.nodes[1].status, "pending");
  const next = workQueueNext(c, { owner: { kind: "team", id: "t1" }, ownerKey: "team:t1", limit: 2, sessionId: "s1", actionKey: "a-claim-2", nowMs: now, nowIso: iso() });
  assert.equal(next.ok, true, JSON.stringify(next));
  assert.equal(next.itemId, "u2");
  const blocked = workQueueComplete(c, { claimId: next.claimId, outcome: "blocked", summary: "environment missing", actionKey: "block-u2", ownerKey: "team:t1", sessionId: "s1", nowMs: now, nowIso: iso() });
  assert.equal(blocked.ok, true, JSON.stringify(blocked));
  assert.equal(c.nodes[1].status, "failed");
  // No open items: u1 delivered, u2 blocked, u3 open -> u3 claim then release leads to exhaustion.
  const last = workQueueNext(c, { owner: { kind: "team", id: "t1" }, ownerKey: "team:t1", limit: 2, sessionId: "s1", actionKey: "a-claim-3", nowMs: now, nowIso: iso() });
  assert.equal(last.ok, true);
  assert.equal(last.itemId, "u3");
  workQueueComplete(c, { claimId: last.claimId, outcome: "released", actionKey: "release-u3", ownerKey: "team:t1", sessionId: "s1", nowMs: now, nowIso: iso() });
  // limit is enforced for an owner already at cap.
  const x = workQueueNext(c, { owner: { kind: "team", id: "t3" }, ownerKey: "team:t3", limit: 1, sessionId: "s3", actionKey: "t3-claim-1", nowMs: now, nowIso: iso() });
  assert.equal(x.ok, true);
  const y = workQueueNext(c, { owner: { kind: "team", id: "t3" }, ownerKey: "team:t3", limit: 1, sessionId: "s3", actionKey: "k2", nowMs: now, nowIso: iso() });
  assert.equal(y.ok, false);
  // actionKey replay with same owner after claim expired still returns same claim (expired state receipt).
  const sum = summarizeWorkQueue(c);
  assert.equal(sum.counts.total, 3);
  assert.equal(sum.counts.delivered, 1);
  assert.equal(sum.counts.blocked, 1);
  assert.equal(sum.deliveredIsAccepted, false);
  // inputHash tamper blocks next for tampered item.
  const tampered = campaignWithUnits(1);
  tampered.taskEntry.doneWhen = "changed acceptance";
  const t = workQueueNext(tampered, { owner: { kind: "session", id: "x" }, ownerKey: "session:x", sessionId: "x", actionKey: "tamper" });
  assert.equal(t.code, "INPUT_HASH_MISMATCH");
  // writeScope lexical checks
  assert.equal(checkChangedFiles(c, ["src/a/b.js", "/tmp/work-queue-test-ws/src/c.js"]).ok, true);
  assert.equal(checkChangedFiles(c, ["../escape"]).ok, false);
  assert.equal(checkChangedFiles(c, ["/etc/passwd"]).ok, false);
  const ro = campaignWithUnits(1);
  ro.taskEntry.boundary = {};
  assert.equal(checkChangedFiles(ro, ["src/a.js"]).ok, false);
  assert.equal(checkChangedFiles(ro, []).ok, true);
});

test("persistent teams: assignment boundary is optional and validated; runtime workerLimit admits/rejects", () => {
  const reg = new PersistentTeamRegistry({ now: () => Date.parse("2026-01-01T00:00:00.000Z") });
  const hired = reg.hire({ workspaceId: "/tmp/ws", name: "证据组", charter: "验证实现", maxWorkers: 3, leaderSessionId: "lead-1", leaderName: "Leader" });
  const id = hired.id;
  const old = reg.beginAssignment({ teamId: id, goal: "g", doneWhen: "d" });
  assert.equal("boundary" in old.assignment, false);
  reg.finishAssignment({ teamId: id, assignmentId: old.assignment.id, state: "completed", summary: "ok" });
  const bounded = reg.beginAssignment({ teamId: id, goal: "g2", doneWhen: "d2", boundary: { writeScope: ["src/"], maxTokens: 100, workerLimit: 0 } });
  assert.equal(bounded.assignment.boundary.workerLimit, 0);
  const cloned = reg.toJSON(); assert.equal(cloned.teams[0].assignments.at(-1).boundary.workerLimit, 0);
  reg.finishAssignment({ teamId: id, assignmentId: bounded.assignment.id, state: "completed", summary: "ok" });
  assert.throws(() => reg.beginAssignment({ teamId: id, goal: "x", doneWhen: "y", boundary: { workerLimit: 4 } }), /maxWorkers/);
  const runtime = new TeamRegistry({ maxTeamSize: 8 });
  runtime.registerLead({ leadSessionId: "lead-x", campaignId: "camp", nodeId: "u1", unitId: "u1", teamSize: 3 });
  const round = runtime.beginTeamAssignment("lead-x", { teamSize: 3, workerLimit: 0 });
  assert.equal(round.capacityWeight, 1);
  assert.throws(() => runtime.beginTeamAssignment("lead-x", { workerLimit: 4 }), /workerLimit/);
  runtime.beginTeamAssignment("lead-x", { teamSize: 3, workerLimit: 0 });
  const rejected = runtime.onHostEvent({
    info: { id: "child-1", parentSessionId: "lead-x" }, phase: "start", parent: { id: "lead-x" }, at: new Date(),
    restrict: () => ({ ok: true, denied: [], verifiedAbsent: [], ignored: [], missing: [] }),
  });
  assert.equal(rejected.accepted, false);
  assert.equal(rejected.violation.code, "leader_only_round");
});

function fakeStore(campaign, dir) {
  const store = {
    dir, campaigns: new Map([[campaign.id, campaign]]), saves: [], appends: [],
    getCampaign(id) { return this.campaigns.get(id) || null; },
    saveCampaign(c, kind, payload) { this.saves.push({ kind, payload }); this.campaigns.set(c.id, c); },
    listCampaigns() { return [...this.campaigns.values()].map((c) => ({ id: c.id })); },
    append(kind, entityId, payload) { this.appends.push({ kind, entityId, payload }); },
    listCampaignEvents() { return []; },
  };
  return store;
}

test("engine queueNext/queueComplete vertical loop with real ClusterEngine and fake store", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "work-queue-native-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  let now = Date.parse("2026-04-01T00:00:00.000Z");
  const c = campaignWithUnits(1, dir);
  c.workQueue.createdAt = new Date(now).toISOString();
  c.supervisor = { sessionId: "project-owner-1" };
  const store = fakeStore(c, dir);
  const runner = {
    teams: new TeamRegistry({ maxTeamSize: 8 }),
    tracker: { snapshot: () => ({ usage: { known: true, input: 0, output: 0, cached: 0 } }) },
    // delivered 后插件会真正调用 runner.execute 派独立 verifier；异步返回 pass 供本测试显式复核先落账。
    execute: async () => {
      await new Promise((resolve) => setTimeout(resolve, 5));
      return { status: "completed", sessionId: "auto-verifier-1", structured: { status: "completed", pass: true, summary: "自动复核通过", evidence: [{ type: "file", ref: "verify.md", note: "自动核对" }], checks: [{ name: "证据", ok: true, blocking: true }] } };
    },
  };
  const engine = new ClusterEngine({}, { store, runner, config: { now: () => new Date(now) }, logger: () => {} });
  try {
    const next = engine.queueNext({ taskId: c.id, sessionId: "project-owner-1", workspacePath: dir });
    assert.equal(next.ok, true, JSON.stringify(next));
    assert.equal(existsSync(next.outputDir), true);
    assert.equal(store.saves.at(-1).kind, "queue.item_claimed");
    assert.equal(c.status, "running");
    const nextKey = c.workQueue.claims[next.claimId].actionKey;
    assert.match(nextKey, /^auto:next:/);
    assert.equal(c.workQueue.actionKeys[nextKey].kind, "next");
    assert.equal(Object.hasOwn(next, "actionKey"), false, "内部 key 不出现在公开回执");
    const replayNext = engine.queueNext({ taskId: c.id, sessionId: "project-owner-1", workspacePath: dir });
    assert.equal(replayNext.replayed, true);
    assert.equal(replayNext.claimId, next.claimId);
    assert.equal(Object.values(c.workQueue.actionKeys).filter((entry) => entry.kind === "next").length, 1, "重复 next 不新增幂等账本");
    // Different session cannot complete or use the claim.
    const wrong = engine.queueComplete({ taskId: c.id, sessionId: "other", claimId: next.claimId, outcome: "released" });
    assert.equal(wrong.code, "CLAIM_OWNER_MISMATCH");
    // Cross-workspace next is rejected before mutation.
    const crossed = engine.queueNext({ taskId: c.id, sessionId: "project-owner-2", workspacePath: "/tmp/elsewhere" });
    assert.equal(crossed.code, "QUEUE_WORKSPACE_MISMATCH");
    writeFileSync(join(next.outputDir, "a.js"), "export const a = 1;\n");
    const done = engine.queueComplete({ taskId: c.id, sessionId: "project-owner-1", claimId: next.claimId, outcome: "delivered", summary: "made one", evidence: ["file:a.js"], changedFiles: ["a.js"] });
    assert.equal(done.ok, true, JSON.stringify(done));
    assert.equal(done.result, "delivered");
    assert.equal(done.nextAction.owner, "agent");
    assert.equal(done.nextAction.verb, "auto_verify");
    assert.match(done.nextAction.text, /无需等待真人 accepted/);
    const completeKey = Object.keys(c.workQueue.actionKeys).find((key) => key.startsWith(`auto:complete:${next.claimId}:`));
    assert.ok(completeKey, "complete 由引擎内部生成并记入幂等账本");
    assert.equal(c.workQueue.actionKeys[completeKey].kind, "complete");
    assert.equal(Object.hasOwn(done, "actionKey"), false, "complete 回执不泄漏内部 key");
    assert.equal(c.workQueue.claims[next.claimId].result.actionKey, undefined);
    assert.equal(store.saves.at(-1).kind, "queue.verifier_dispatched", "complete 返回前已自动派发独立 verifier");
    assert.ok(store.saves.some((save) => save.kind === "queue.item_delivered"));
    assert.equal(c.status, "running", "delivered is not final acceptance");
    assert.equal(c.workQueue.items.u1.state, "delivered");
    const replay = engine.queueComplete({ taskId: c.id, sessionId: "project-owner-1", claimId: next.claimId, outcome: "delivered", summary: "made one", evidence: ["file:a.js"], changedFiles: ["a.js"] });
    assert.equal(replay.replayed, true);
    // 不同执行实体提交独立复核证据：工作项记 verified，不冒充真人 accepted。
    const selfVerify = engine.queueVerify({ taskId: c.id, sessionId: "project-owner-1", itemId: "u1", evidence: ["review:self"] });
    assert.equal(selfVerify.code, "VERIFIER_NOT_INDEPENDENT");
    const verified = engine.queueVerify({ taskId: c.id, sessionId: "verifier-1", verifierSessionId: "verifier-1", itemId: "u1", evidence: ["review:a.js-ok"], summary: "独立核对通过" });
    assert.equal(verified.ok, true, JSON.stringify(verified));
    assert.equal(verified.state, "verified");
    assert.equal(verified.accepted, undefined);
    assert.equal(verified.nextAction.owner, "agent");
    assert.match(verified.nextAction.text, /无需等待真人 accepted/);
    assert.equal(store.saves.at(-1).kind, "queue.item_verified");
    assert.equal(c.workQueue.items.u1.state, "verified");
    assert.equal(c.workQueue.items.u1.acceptance, undefined);
    assert.equal(c.workQueue.items.u1.verification.state, "verified");
    assert.equal(c.nodes.find((node) => node.id === "u1").status, "verified");
    assert.equal(c.units.find((unit) => unit.id === "u1").status, "verified");
    assert.equal(c.humanDecision, undefined, "工作项 verified 不生成 humanDecision");
    assert.equal(c.reports, undefined, "工作项 verified 不触发报告/通知");
    assert.equal(store.saves.some((save) => /report|human_decision|p0|notify|push/i.test(String(save.kind))), false);
    // all terminal: next returns QUEUE_EMPTY and does not claim again.
    const empty = engine.queueNext({ taskId: c.id, sessionId: "project-owner-1", workspacePath: dir });
    assert.equal(empty.code, "QUEUE_EMPTY");
    assert.equal(empty.reason, "all_terminal");
    // workspace match by team: set up a lightweight team roster directly via teamForLeaderSession stub is covered in tools tests.
    assert.equal(engine.teamForLeaderSession("project-owner-1"), null);
    await engine.waitForQueueVerifications(c.id);
  } finally {
    engine.disposed = true;
  }
});

test("engine queueStop keeps a stopped breakpoint, is idempotent, cannot be reclaimed, and enforces claim ownership", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "work-queue-stop-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const now = Date.parse("2026-04-01T00:00:00.000Z");
  const c = campaignWithUnits(1, dir);
  c.workQueue.createdAt = new Date(now).toISOString();
  c.supervisor = { sessionId: "project-owner-1" };
  const store = fakeStore(c, dir);
  const runner = {
    teams: new TeamRegistry({ maxTeamSize: 8 }),
    tracker: { snapshot: () => ({ usage: { known: true, input: 0, output: 0, cached: 0 } }) },
    execute: async () => ({ status: "completed", sessionId: "unused-verifier" }),
  };
  const engine = new ClusterEngine({}, { store, runner, config: { now: () => new Date(now) }, logger: () => {} });
  try {
    const next = engine.queueNext({ taskId: c.id, sessionId: "project-owner-1", workspacePath: dir });
    assert.equal(next.ok, true, JSON.stringify(next));
    const denied = engine.queueStop({ taskId: c.id, sessionId: "other-session", workspacePath: dir, claimId: next.claimId, reason: "越权" });
    assert.equal(denied.code, "QUEUE_ROLE_FORBIDDEN");
    const savesBeforeStop = store.saves.length;
    const stopped = engine.queueStop({ taskId: c.id, sessionId: "project-owner-1", workspacePath: dir, claimId: next.claimId, reason: "外部依赖未就绪，保留到下一次交办" });
    assert.equal(stopped.ok, true, JSON.stringify(stopped));
    assert.equal(stopped.state, "stopped");
    assert.equal(stopped.itemState, "stopped");
    assert.equal(stopped.result, "stopped");
    assert.equal(stopped.reason, "外部依赖未就绪，保留到下一次交办");
    assert.equal(stopped.replayed, false);
    assert.equal(stopped.actionKey, undefined);
    assert.equal(c.workQueue.items.u1.state, "stopped");
    assert.equal(c.workQueue.items.u1.currentClaimId, next.claimId);
    assert.equal(c.workQueue.items.u1.stopReason, "外部依赖未就绪，保留到下一次交办");
    assert.equal(c.workQueue.claims[next.claimId].state, "stopped");
    assert.equal(c.workQueue.claims[next.claimId].result.reason, "外部依赖未就绪，保留到下一次交办");
    assert.equal(c.nodes.find((node) => node.id === "u1").status, "cancelled");
    assert.equal(store.saves.at(-1).kind, "queue.item_stopped");
    assert.equal(store.saves.at(-1).payload.reason, "外部依赖未就绪，保留到下一次交办");
    const revisionAfterStop = c.workQueue.revision;
    const savesAfterStop = store.saves.length;
    const replay = engine.queueStop({ taskId: c.id, sessionId: "project-owner-1", workspacePath: dir, claimId: next.claimId, reason: "外部依赖未就绪，保留到下一次交办" });
    assert.equal(replay.ok, true, JSON.stringify(replay));
    assert.equal(replay.replayed, true);
    assert.equal(c.workQueue.revision, revisionAfterStop);
    assert.equal(store.saves.length, savesAfterStop, "重复 stop 不重复记账");
    const changedReason = engine.queueStop({ taskId: c.id, sessionId: "project-owner-1", workspacePath: dir, claimId: next.claimId, reason: "换一个原因" });
    assert.equal(changedReason.code, "CLAIM_ALREADY_STOPPED");
    const afterStop = engine.queueNext({ taskId: c.id, sessionId: "project-owner-1", workspacePath: dir });
    assert.equal(afterStop.ok, false);
    assert.equal(afterStop.code, "QUEUE_EMPTY");
    const summary = summarizeWorkQueue(c);
    assert.equal(summary.state, "stopped");
    assert.equal(summary.counts.stopped, 1);
    const closed = engine.queueComplete({ taskId: c.id, sessionId: "project-owner-1", claimId: next.claimId, outcome: "delivered", summary: "late", evidence: ["file:a"], changedFiles: [] });
    assert.equal(closed.code, "CLAIM_ALREADY_FINISHED");
    // Leader 只能停本人 claim；同一个真实引擎路径也覆盖团队 owner。
    const c2 = campaignWithUnits(1, dir);
    c2.id = "camp_queue_leader";
    c2.workQueue.createdAt = new Date(now).toISOString();
    c2.supervisor = { sessionId: "project-owner-1" };
    store.campaigns.set(c2.id, c2);
    const leaderTeam = { id: "team_a", name: "队列组", status: "active", workspaceId: c2.workspace.id, workspacePath: dir, maxWorkers: 1, leader: { sessionId: "leader-1" }, assignments: [] };
    engine.teamForLeaderSession = (sessionId) => (sessionId === "leader-1" || sessionId === "leader-2" ? leaderTeam : null);
    const leaderNext = engine.queueNext({ taskId: c2.id, sessionId: "leader-1", workspacePath: dir });
    assert.equal(leaderNext.ok, true, JSON.stringify(leaderNext));
    const foreign = engine.queueStop({ taskId: c2.id, sessionId: "leader-2", workspacePath: dir, claimId: leaderNext.claimId, reason: "不应停别人" });
    assert.equal(foreign.code, "CLAIM_OWNER_MISMATCH");
    const own = engine.queueStop({ taskId: c2.id, sessionId: "leader-1", workspacePath: dir, claimId: leaderNext.claimId, reason: "本人停止并留断点" });
    assert.equal(own.ok, true, JSON.stringify(own));
    assert.equal(own.state, "stopped");
  } finally {
    engine.disposed = true;
  }
});


function queueToolHarness(campaign, { stateDir = null } = {}) {
  const calls = [];
  const teamObj = {
    id: "team_a", workspaceId: campaign.workspace.id, workspacePath: campaign.workspace.path, name: "队列组",
    status: "active", maxWorkers: 2, leader: { sessionId: "leader-1", name: "队长" },
    sponsorSessionId: "project-owner-1", assignments: [], totalAssignments: 0,
  };
  const engine = {
    teamForLeaderSession: (sessionId) => (sessionId === "leader-1" ? teamObj : null),
    teamList: () => [teamObj],
    async teamHire() { return { ok: false, code: "TEST_STUB", error: "not used" }; },
    async teamAssign(args) {
      calls.push({ method: "teamAssign", args });
      return { ok: true, team: teamObj, assignment: { id: "asg_1", state: "running" }, text: "已交办" };
    },
    get: (id) => (id === campaign.id ? campaign : null),
    list: () => [{ id: campaign.id, status: campaign.status, workspace: campaign.workspace, supervisor: { sessionId: "project-owner-1" } }],
    resolveSessionWorkspace: async () => campaign.workspace.path,
    projectOwnerOf: () => null,
    ...(stateDir ? { stateDir } : {}),
    async steerSession() { return { delivered: true }; },
    queueNext(args) {
      calls.push({ method: "queueNext", args });
      return {
        ok: true, taskId: args.taskId, itemId: "u1", claimId: "claim_fake", attempt: 1, leaseUntil: "2026-04-01T00:15:00.000Z",
        outputDir: join(campaign.workspace.path, "out"), writeScope: [], state: "leased", itemState: "leased", boundary: {},
        owner: { kind: "team", id: "team_a", sessionId: args.sessionId }, nextAction: { owner: "agent", verb: "complete", text: "用 complete 收口" },
      };
    },
    queueComplete(args) {
      calls.push({ method: "queueComplete", args });
      return {
        ok: true, taskId: args.taskId, itemId: "u1", claimId: args.claimId, result: args.outcome, state: args.outcome, itemState: args.outcome,
        summary: args.summary || "", evidence: args.evidence || [], changedFiles: args.changedFiles || [], nextAction: { owner: "agent", verb: "next", text: "继续 next" },
      };
    },
    queueStop(args) {
      calls.push({ method: "queueStop", args });
      return {
        ok: true, taskId: args.taskId, itemId: "u1", claimId: args.claimId, result: "stopped", state: "stopped", itemState: "stopped",
        reason: args.reason, stoppedAt: "2026-04-01T00:15:00.000Z", replayed: false,
        nextAction: { owner: "agent", verb: "inspect", text: "断点已保留，不再可领。" },
      };
    },
  };
  const tool = createClusterTools({ engine, version: "test" }).find((item) => item.name === "cluster_task");
  const execFor = (id) => ({ agent: { id, name: id, cwd: campaign.workspace.path } });
  return { tool, engine, calls, leaderExec: execFor("leader-1"), projectOwnerExec: execFor("project-owner-1"), teamObj };
}

test("cluster_task leader whitelist: allows list/view/next/complete/report/stop(own claim); management actions fail-closed", async (t) => {
  const c = campaignWithUnits(1);
  const stateDir = mkdtempSync(join(tmpdir(), "work-queue-tools-"));
  t.after(() => rmSync(stateDir, { recursive: true, force: true }));
  const h = queueToolHarness(c, { stateDir });
  // Unknown action is rejected as invalid before any leader gate.
  const unknown = await h.tool.execute({ action: "bogus" }, h.leaderExec);
  assert.equal(unknown.ok, false);
  assert.equal(unknown.code, "TASK_INVALID_ACTION");
  // Management actions remain forbidden to the persistent leader.
  for (const action of ["start", "plan"]) {
    const result = await h.tool.execute({ action }, h.leaderExec);
    assert.equal(result.ok, false, action);
    assert.equal(result.code, "TEAM_LEADER_ACTION_FORBIDDEN", action);
    assert.equal(result.status, 403, action);
  }
  // 旧 team_* 动作已并入 cluster_team / start(teamId)，不是 Leader 白名单的一部分；传入即非法且不触达 engine。
  for (const action of ["team_list", "team_hire", "team_resize", "team_fire", "team_assign"]) {
    const result = await h.tool.execute({ action }, h.leaderExec);
    assert.equal(result.ok, false, action);
    assert.equal(result.code, "TASK_INVALID_ACTION", action);
    assert.equal(result.status, 422, action);
  }
  assert.equal(h.calls.length, 0, "forbidden leader actions must not reach the engine");
  // list/report are now explicitly admitted for Leader; list is scoped to the team's workspace queue tasks.
  const listed = await h.tool.execute({ action: "list" }, h.leaderExec);
  assert.equal(listed.ok, true, JSON.stringify(listed));
  assert.equal(listed.count, 1);
  assert.equal(listed.tasks[0].taskId, c.id);
  const reported = await h.tool.execute({
    action: "report", kind: "progress", text: "进展汇报", evidence: ["work/progress.md"],
  }, h.leaderExec);
  assert.equal(reported.ok, true, JSON.stringify(reported));
  assert.equal(reported.delivered, true);
  assert.equal(reported.evidenceCount, 1, "cluster_task report 必须把 evidence 透传到 team-report");
  assert.equal(h.calls.length, 0, "list/report must not claim or complete queue work");
  // 新契约：Leader 可直接 view 本工作区的队列任务（可领/已领均可），不存在/他区任务仍不得查看。
  const preClaimView = await h.tool.execute({ action: "view", taskId: c.id }, h.leaderExec);
  assert.equal(preClaimView.ok, true, JSON.stringify(preClaimView));
  assert.equal(preClaimView.queueItems.length, 1);
  const missingTask = await h.tool.execute({ action: "view", taskId: "not-mine" }, h.leaderExec);
  assert.equal(missingTask.ok, false);
  assert.equal(missingTask.code, "TASK_NOT_FOUND");
  assert.equal(missingTask.status, 404);
  // 内部生成字段不再出现在公开 schema，传旧字段 fail-closed 且不触达引擎。
  const schema = h.tool.parameters.properties;
  for (const field of ["actionKey", "leaseMs", "claimableUntil"]) assert.equal(Object.hasOwn(schema, field), false, field);
  const callsBeforeRetired = h.calls.length;
  for (const field of ["actionKey", "leaseMs", "claimableUntil"]) {
    const retired = await h.tool.execute({ action: "next", taskId: c.id, [field]: field === "leaseMs" ? 60000 : "retired" }, h.leaderExec);
    assert.equal(retired.ok, false, field);
    assert.equal(retired.code, "TASK_INVALID_ARGUMENT", field);
    assert.equal(retired.status, 422, field);
  }
  assert.equal(h.calls.length, callsBeforeRetired, "retired internal fields must never reach the engine");
  // next/complete are admitted and pass the real leader session + workspace, with no public idempotency/lease args.
  const next = await h.tool.execute({ action: "next", taskId: c.id }, h.leaderExec);
  assert.equal(next.ok, true, JSON.stringify(next));
  assert.equal(next.claimId, "claim_fake");
  assert.equal(h.calls.at(-1).method, "queueNext");
  assert.equal(h.calls.at(-1).args.sessionId, "leader-1");
  assert.equal(h.calls.at(-1).args.workspacePath, c.workspace.path);
  assert.equal(Object.hasOwn(h.calls.at(-1).args, "actionKey"), false);
  assert.equal(Object.hasOwn(h.calls.at(-1).args, "leaseMs"), false);
  const complete = await h.tool.execute({ action: "complete", taskId: c.id, claimId: "claim_fake", result: "delivered", summary: "done", evidence: ["file:src/a.js"], changedFiles: ["src/a.js"] }, h.leaderExec);
  assert.equal(complete.ok, true, JSON.stringify(complete));
  assert.equal(h.calls.at(-1).method, "queueComplete");
  assert.equal(h.calls.at(-1).args.sessionId, "leader-1");
  assert.equal(h.calls.at(-1).args.outcome, "delivered");
  // After a real claim exists for this leader, view is allowed and returns queue details.
  const claim = workQueueNext(c, { owner: { kind: "team", id: "team_a", sessionId: "leader-1" }, ownerKey: "team:team_a", limit: 2, sessionId: "leader-1", actionKey: "leader-real-claim" });
  assert.equal(claim.ok, true, JSON.stringify(claim));
  const viewed = await h.tool.execute({ action: "view", taskId: c.id }, h.leaderExec);
  assert.equal(viewed.ok, true, JSON.stringify(viewed));
  assert.equal(viewed.queueItems.length, 1);
  // stop is admitted for Leader only on their own claim; another session's claim stays forbidden.
  c.workQueue.claims.claim_other = { id: "claim_other", itemId: "u1", sessionId: "other-session", owner: { kind: "team", id: "team_a" }, state: "active" };
  const foreignStop = await h.tool.execute({ action: "stop", taskId: c.id, claimId: "claim_other", reason: "不应停止他人" }, h.leaderExec);
  assert.equal(foreignStop.ok, false);
  assert.equal(foreignStop.code, "TASK_CLAIM_FORBIDDEN");
  assert.equal(foreignStop.status, 403);
  const callsBeforeStop = h.calls.length;
  const ownStop = await h.tool.execute({ action: "stop", taskId: c.id, claimId: claim.claimId, reason: "保留断点" }, h.leaderExec);
  assert.equal(ownStop.ok, true, JSON.stringify(ownStop));
  assert.equal(h.calls.length, callsBeforeStop + 1);
  assert.equal(h.calls.at(-1).method, "queueStop");
  assert.equal(h.calls.at(-1).args.reason, "保留断点");
  assert.equal(h.calls.at(-1).args.workspacePath, c.workspace.path);
  assert.equal(h.calls.at(-1).args.sessionId, "leader-1");
  assert.equal(ownStop.state, "stopped");
  // 项目负责人 的新契约：start 传 teamId 即向现有团队交办（原 team_assign 合并到 start）。
  const unsupportedTeamBoundary = await h.tool.execute({ action: "start", teamId: "team_a", goal: "做队列", doneWhen: "有证据", boundary: { writeScope: ["src/"], workerLimit: 1, maxTokens: 100 } }, h.projectOwnerExec);
  assert.equal(unsupportedTeamBoundary.ok, false, JSON.stringify(unsupportedTeamBoundary));
  assert.equal(unsupportedTeamBoundary.code, "TEAM_BOUNDARY_UNENFORCEABLE");
  assert.equal(unsupportedTeamBoundary.status, 422);
  assert.equal(unsupportedTeamBoundary.field, "boundary.writeScope");
  const callsBeforeTeamAssign = h.calls.length;
  const assigned = await h.tool.execute({ action: "start", teamId: "team_a", goal: "做队列", doneWhen: "有证据", boundary: { workerLimit: 1 } }, h.projectOwnerExec);
  assert.equal(assigned.ok, true, JSON.stringify(assigned));
  assert.equal(h.calls.length, callsBeforeTeamAssign + 1, "不支持的边界不得下发到 teamAssign");
  const assignCall = h.calls.at(-1);
  assert.equal(assignCall.method, "teamAssign");
  assert.deepEqual(assignCall.args.boundary, { workerLimit: 1 });
  const assignedNoBoundary = await h.tool.execute({ action: "start", teamId: "team_a", goal: "只读队列", doneWhen: "有证据" }, h.projectOwnerExec);
  assert.equal(assignedNoBoundary.ok, true);
  assert.equal("boundary" in h.calls.at(-1).args, false, "未传 boundary 时不向 teamAssign 注入空边界对象");
  const props = h.tool.parameters.properties;
  const boundarySchema = props.boundary.properties;
  assert.equal(boundarySchema.workerLimit.type, "integer");
  assert.equal(boundarySchema.deadlineAt.type, "string");
  assert.equal("maxWallMs" in boundarySchema, false, "公开输入使用 deadlineAt，不接受内部 maxWallMs 字段");
  assert.equal(Object.hasOwn(boundarySchema.workerLimit, "minimum"), false, "DSH schema 子集不支持 minimum；范围由 handler 校验");
  assert.equal(Object.hasOwn(boundarySchema.workerLimit, "maximum"), false, "DSH schema 子集不支持 maximum；范围由 handler 校验");
  for (const action of ["list", "view", "next", "complete", "report", "stop", "plan", "start"]) {
    assert.equal(props.action.enum.includes(action), true, action);
  }
  assert.equal("config" in props, false);
  assert.equal("mode" in props, false);
  assert.equal("topology" in props, false);
  assert.equal("preset" in props, false);
});

test("queue P1: 无需 ActionKey/请求 revision；单写者锁、角色门、真实 FS 对账（未报/越界/symlink）", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "work-queue-p1-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const now = Date.parse("2026-04-01T00:00:00.000Z");
  const c = campaignWithUnits(2, dir);
  c.workQueue.createdAt = new Date(now).toISOString();
  c.supervisor = { sessionId: "project-owner-1" };
  const store = fakeStore(c, dir);
  const runner = {
    teams: new TeamRegistry({ maxTeamSize: 8 }),
    tracker: { snapshot: () => ({ usage: { known: true, input: 0, output: 0, cached: 0 } }) },
    // delivered 后插件会真正调用 runner.execute 派独立 verifier；异步返回 pass 供本测试显式复核先落账。
    execute: async () => {
      await new Promise((resolve) => setTimeout(resolve, 5));
      return { status: "completed", sessionId: "auto-verifier-1", structured: { status: "completed", pass: true, summary: "自动复核通过", evidence: [{ type: "file", ref: "verify.md", note: "自动核对" }], checks: [{ name: "证据", ok: true, blocking: true }] } };
    },
  };
  const engine = new ClusterEngine({}, { store, runner, config: { now: () => new Date(now) }, logger: () => {} });
  try {
    assert.equal(engine.queueNext({ taskId: c.id, sessionId: "random-session", workspacePath: dir }).code, "QUEUE_ROLE_FORBIDDEN");
    const n1 = engine.queueNext({ taskId: c.id, sessionId: "project-owner-1", workspacePath: dir });
    assert.equal(n1.ok, true, JSON.stringify(n1));
    assert.ok(n1.fencingToken >= 1);
    assert.equal(n1.revision, c.workQueue.revision);
    assert.equal(n1.state, "running");
    const replayNext = engine.queueNext({ taskId: c.id, sessionId: "project-owner-1", workspacePath: dir });
    assert.equal(replayNext.replayed, true);
    assert.equal(replayNext.claimId, n1.claimId);
    // Real FS audit: an unreported file inside outputDir fails, not trusted self-report.
    writeFileSync(join(n1.outputDir, "a.txt"), "a\n");
    const unreported = engine.queueComplete({ taskId: c.id, sessionId: "project-owner-1", claimId: n1.claimId, outcome: "delivered", summary: "a", evidence: ["file:a.txt"], changedFiles: [] });
    assert.equal(unreported.code, "QUEUE_CHANGED_FILES_MISMATCH", JSON.stringify(unreported));
    // Out-of-scope real write also fails even if reported files are correct.
    writeFileSync(join(dir, "outside.txt"), "escape\n");
    const outside = engine.queueComplete({ taskId: c.id, sessionId: "project-owner-1", claimId: n1.claimId, outcome: "delivered", summary: "a", evidence: ["file:a.txt"], changedFiles: ["a.txt"] });
    assert.equal(outside.code, "WRITE_SCOPE_VIOLATION", JSON.stringify(outside));
    rmSync(join(dir, "outside.txt"));
    const done1 = engine.queueComplete({ taskId: c.id, sessionId: "project-owner-1", claimId: n1.claimId, outcome: "delivered", summary: "a", evidence: ["file:a.txt"], changedFiles: ["a.txt"] });
    assert.equal(done1.ok, true, JSON.stringify(done1));
    // A held lock makes a second writer fail closed instead of racing.
    mkdirSync(join(dir, ".cluster-work", c.id, ".queue.lock"));
    const busy = engine.queueNext({ taskId: c.id, sessionId: "project-owner-1", workspacePath: dir });
    assert.equal(busy.code, "QUEUE_BUSY");
    rmSync(join(dir, ".cluster-work", c.id, ".queue.lock"), { recursive: true, force: true });
    const n2 = engine.queueNext({ taskId: c.id, sessionId: "project-owner-1", workspacePath: dir });
    assert.equal(n2.ok, true, JSON.stringify(n2));
    // Symlink output is rejected as an escape attempt.
    writeFileSync(join(dir, "secret.txt"), "secret\n");
    symlinkSync(join(dir, "secret.txt"), join(n2.outputDir, "link.txt"));
    const symlink = engine.queueComplete({ taskId: c.id, sessionId: "project-owner-1", claimId: n2.claimId, outcome: "delivered", summary: "link", evidence: ["file:link.txt"], changedFiles: ["link.txt"] });
    assert.equal(symlink.code, "QUEUE_SYMLINK_FORBIDDEN", JSON.stringify(symlink));
  } finally { engine.disposed = true; }
});
