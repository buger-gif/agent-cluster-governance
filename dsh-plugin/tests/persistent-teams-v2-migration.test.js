import assert from "node:assert/strict";
import test from "node:test";
import {
  PERSISTENT_TEAMS_VERSION,
  PERSISTENT_TEAMS_SUPPORTED_VERSIONS,
  PERSISTENT_TEAM_ASSIGNMENT_LIMIT,
  PERSISTENT_TEAM_ASSIGNMENT_HARD_LIMIT,
  PersistentTeamError,
  PersistentTeamRegistry,
} from "../lib/persistent-teams.js";

const T0 = Date.parse("2026-02-01T00:00:00.000Z");
const iso = (ms) => new Date(ms).toISOString();
const HASH = "a".repeat(64);
const TEAM_ID = "team_v2_test";

function emptyTeamSnapshot() {
  const registry = new PersistentTeamRegistry({ now: () => T0, makeId: () => TEAM_ID });
  registry.hire({
    workspaceId: "ws-v2",
    workspacePath: "/work/ws-v2",
    name: "Version Two Team",
    charter: "Exercise roster migration and evidence retention.",
    maxWorkers: 3,
    leaderSessionId: "sess-lead-v2",
    at: T0,
  });
  const raw = registry.toJSON();
  raw.teams[0].assignments = [];
  return raw;
}

function withAssignments(assignments) {
  const raw = emptyTeamSnapshot();
  raw.teams[0].assignments = assignments;
  return raw;
}

function completedAssignment(id, extra = {}) {
  return {
    id,
    state: "completed",
    startedAt: iso(T0),
    endedAt: iso(T0 + 1000),
    stopReason: null,
    summary: "legacy summary only",
    usage: { input: 0, output: 0, cached: 0, known: false },
    goal: "old goal",
    doneWhen: "old done",
    ...extra,
  };
}

function runningAssignment(id, extra = {}) {
  return {
    id,
    state: "running",
    startedAt: iso(T0),
    endedAt: null,
    stopReason: null,
    summary: null,
    usage: { input: 0, output: 0, cached: 0, known: false },
    goal: "current goal",
    doneWhen: "current done",
    ...extra,
  };
}

function assertStateInvalid(raw, fieldSuffix) {
  assert.throws(() => PersistentTeamRegistry.fromJSON(raw), (error) => {
    assert.ok(error instanceof PersistentTeamError);
    assert.equal(error.code, "team_state_invalid");
    assert.equal(error.status, 422);
    if (fieldSuffix !== undefined) {
      assert.ok(String(error.details.field).endsWith(fieldSuffix), `unexpected field: ${error.details.field}`);
    }
    return true;
  });
}

test("v2 writes current version, reads v1 without dropping data, and rejects unknown versions", () => {
  assert.equal(PERSISTENT_TEAMS_VERSION, 2);
  assert.deepEqual(PERSISTENT_TEAMS_SUPPORTED_VERSIONS, [1, 2]);

  const raw = withAssignments([
    runningAssignment("asg_v1", { boundary: { writeScope: ["src/"], workerLimit: 0 } }),
  ]);
  raw.version = 1;
  const frozenV1 = JSON.stringify(raw);

  const migrated = PersistentTeamRegistry.fromJSON(raw);
  assert.equal(migrated.toJSON().version, 2);
  assert.deepEqual(migrated.toJSON().teams, raw.teams);
  assert.equal(JSON.stringify(raw), frozenV1, "reading v1 must not mutate the caller's snapshot");

  migrated.finishAssignment({ teamId: TEAM_ID, assignmentId: "asg_v1", state: "completed", at: T0 + 1000 });
  assert.equal(migrated.toJSON().version, 2, "the next write after a v1 read is v2");

  for (const version of [0, 3, 4, "1", "2", null, undefined]) {
    assertStateInvalid({ version, teams: [] }, undefined);
  }
});

test("v1 snapshots reject v2-only assignment fields instead of silently downgrading them", () => {
  const raw = withAssignments([
    completedAssignment("asg_v1_with_claim", { claimId: "claim_1", evidence: [{ kind: "file", ref: "out/one.json" }] }),
  ]);
  raw.version = 1;
  assertStateInvalid(raw, ".claimId");
});

test("v2 round-trips continuity and evidence fields and keeps them across finishAssignment", () => {
  const rich = runningAssignment("asg_rich", {
    taskId: "task_v2",
    itemId: "item_v2",
    claimId: "claim_v2",
    leaseUntil: iso(T0 + 2000),
    inputHash: HASH,
    outputDir: "/work/ws-v2/out/asg_rich",
    attempt: 2,
    attemptKey: "attempt_v2_key",
    attempts: [
      { number: 1, sessionId: "sess-old", evidence: ["out/attempt-1.log"], fencingToken: 1 },
      { number: 2, sessionId: "sess-current", fencingToken: 2 },
    ],
    fencingToken: 2,
    evidence: [
      { kind: "file", ref: "out/result.json", asOf: iso(T0 + 500), sha256: "b".repeat(64) },
      "report:team-report-17",
    ],
    result: { outcome: "delivered", summary: "ready for independent verification" },
    delivery: { deliveredAt: iso(T0 + 500), bySessionId: "sess-current", evidenceHash: "c".repeat(64) },
    verification: { verdict: "pending", verifierSessionId: "sess-verifier" },
    acceptance: null,
  });
  const raw = withAssignments([rich]);
  const registry = PersistentTeamRegistry.fromJSON(raw);
  assert.deepEqual(registry.get(TEAM_ID).assignments[0], rich);
  assert.deepEqual(registry.toJSON(), raw);

  const finished = registry.finishAssignment({
    teamId: TEAM_ID,
    assignmentId: rich.id,
    state: "completed",
    summary: "Leader finished",
    at: T0 + 3000,
  });
  for (const field of Object.keys(rich)) {
    if (["state", "endedAt", "summary"].includes(field)) continue;
    assert.deepEqual(finished.assignment[field], rich[field], `${field} must survive finishAssignment`);
  }
  assert.equal(finished.assignment.state, "completed");
  assert.equal(finished.assignment.evidence.length, 2);
  assert.deepEqual(PersistentTeamRegistry.fromJSON(registry.toJSON()).get(TEAM_ID).assignments[0], finished.assignment);
});

test("v2 malformed continuity/evidence fields fail closed", () => {
  const cases = [
    ["inputHash malformed", (assignment) => { assignment.inputHash = "not-a-sha256"; }, ".inputHash"],
    ["attempt negative", (assignment) => { assignment.attempt = -1; }, ".attempt"],
    ["attempt fractional", (assignment) => { assignment.attempt = 1.5; }, ".attempt"],
    ["fencingToken fractional", (assignment) => { assignment.fencingToken = 1.5; }, ".fencingToken"],
    ["leaseUntil malformed", (assignment) => { assignment.leaseUntil = "not-a-time"; }, ".leaseUntil"],
    ["evidence not array", (assignment) => { assignment.evidence = { ref: "one" }; }, ".evidence"],
    ["evidence entry not object/string", (assignment) => { assignment.evidence = [42]; }, ".evidence[0]"],
    ["evidence over count", (assignment) => {
      assignment.evidence = Array.from({ length: 101 }, (_, i) => ({ kind: "file", ref: `out/${i}.json` }));
    }, ".evidence"],
    ["attempts not objects", (assignment) => { assignment.attempts = ["attempt_1"]; }, ".attempts[0]"],
    ["verification not object", (assignment) => { assignment.verification = "passed"; }, ".verification"],
    ["delivery array", (assignment) => { assignment.delivery = []; }, ".delivery"],
    ["outputDir empty", (assignment) => { assignment.outputDir = ""; }, ".outputDir"],
    ["taskId empty", (assignment) => { assignment.taskId = ""; }, ".taskId"],
  ];
  for (const [label, mutate, field] of cases) {
    const raw = withAssignments([runningAssignment("asg_bad")]);
    mutate(raw.teams[0].assignments[0]);
    assert.throws(() => PersistentTeamRegistry.fromJSON(raw), (error) => {
      assert.ok(error instanceof PersistentTeamError, label);
      assert.equal(error.code, "team_state_invalid", label);
      assert.ok(String(error.details.field).endsWith(field), `${label}: ${error.details.field}`);
      return true;
    }, label);
  }
});

test("v2 evidence-retention cap skips protected records while evicting old plain history", () => {
  const ids = Array.from({ length: PERSISTENT_TEAM_ASSIGNMENT_LIMIT }, (_, i) => `asg_${i}`);
  const assignments = ids.map((id, i) => completedAssignment(id, i === 0
    ? { evidence: [{ kind: "file", ref: "out/evidence.json", asOf: iso(T0) }] }
    : {}));
  const registry = PersistentTeamRegistry.fromJSON(withAssignments(assignments));
  const begun = registry.beginAssignment({
    teamId: TEAM_ID,
    goal: "next item after evidence",
    doneWhen: "next item is done",
    at: T0 + 5000,
  });
  const after = registry.get(TEAM_ID).assignments;
  assert.equal(after.length, PERSISTENT_TEAM_ASSIGNMENT_LIMIT);
  assert.equal(after[0].id, "asg_0", "the evidence-bearing oldest record must remain");
  assert.equal(after[0].evidence[0].ref, "out/evidence.json");
  assert.equal(after.some((assignment) => assignment.id === "asg_1"), false);
  assert.equal(after.at(-1).id, begun.assignment.id);
  assert.equal(after.filter((assignment) => assignment.state === "running").length, 1);
});

test("v2 lets evidence records exceed the soft cap but the hard cap refuses new assignments without deletion", () => {
  const softCap = Array.from({ length: PERSISTENT_TEAM_ASSIGNMENT_LIMIT }, (_, i) => completedAssignment(`asg_keep_${i}`, {
    claimId: `claim_keep_${i}`,
    evidence: [{ kind: "file", ref: `out/${i}.json` }],
  }));
  const softRegistry = PersistentTeamRegistry.fromJSON(withAssignments(softCap));
  softRegistry.beginAssignment({ teamId: TEAM_ID, goal: "over soft cap", doneWhen: "done", at: T0 + 1000 });
  assert.equal(softRegistry.get(TEAM_ID).assignments.length, PERSISTENT_TEAM_ASSIGNMENT_LIMIT + 1);
  assert.equal(softRegistry.get(TEAM_ID).assignments.filter((assignment) => assignment.claimId).length, PERSISTENT_TEAM_ASSIGNMENT_LIMIT);
  assert.doesNotThrow(() => PersistentTeamRegistry.fromJSON(softRegistry.toJSON()));

  const hardCap = Array.from({ length: PERSISTENT_TEAM_ASSIGNMENT_HARD_LIMIT }, (_, i) => completedAssignment(`asg_full_${i}`, {
    claimId: `claim_full_${i}`,
  }));
  const full = PersistentTeamRegistry.fromJSON(withAssignments(hardCap));
  const before = full.get(TEAM_ID);
  assert.throws(() => full.beginAssignment({
    teamId: TEAM_ID,
    goal: "must not evict evidence",
    doneWhen: "no new assignment is accepted",
    at: T0 + 2000,
  }), (error) => {
    assert.ok(error instanceof PersistentTeamError);
    assert.equal(error.code, "team_history_full");
    assert.equal(error.status, 409);
    assert.equal(error.details.limit, PERSISTENT_TEAM_ASSIGNMENT_HARD_LIMIT);
    return true;
  });
  assert.deepEqual(full.get(TEAM_ID), before, "refusal must not mutate or evict evidence");

  assertStateInvalid(withAssignments([
    ...hardCap,
    completedAssignment("asg_one_too_many", { claimId: "claim_over_hard" }),
  ]), ".assignments");
  assertStateInvalid(withAssignments(Array.from({ length: 51 }, (_, i) => completedAssignment(`asg_evictable_${i}`))), ".assignments");
});

test("v2 violations are optional, safe-only, deduped, and v1 rejects the field", () => {
  const raw = withAssignments([]);
  assert.equal("violations" in raw.teams[0], false, "无违规的团队不输出该字段");
  raw.version = 1;
  raw.teams[0].violations = [{
    code: "member_forbidden_tool", at: iso(T0), subagentId: "sub-1", tool: "shell", callId: "call-1",
  }];
  assertStateInvalid(raw, ".violations");

  const v2 = raw;
  v2.version = 2;
  const registry = PersistentTeamRegistry.fromJSON(v2);
  const initial = registry.get(TEAM_ID);
  assert.equal(initial.revision, 1);
  assert.deepEqual(initial.violations, [{
    code: "member_forbidden_tool", at: iso(T0), subagentId: "sub-1", tool: "shell", callId: "call-1",
  }]);
  assert.equal("message" in initial.violations[0], false);

  const duplicate = registry.recordViolations({
    teamId: TEAM_ID,
    violations: [{
      code: "member_forbidden_tool", at: iso(T0 + 1000), subagentId: "sub-1", tool: "shell", callId: "call-1",
    }],
  });
  assert.equal(duplicate.revision, initial.revision, "重复违规不递增 revision");
  assert.deepEqual(duplicate.violations, initial.violations);

  const added = registry.recordViolations({
    teamId: TEAM_ID,
    violations: [
      { code: "member_forbidden_tool", at: iso(T0 + 2000), subagentId: "sub-1", tool: "write", callId: "call-2" },
      { code: "member_event_missing", at: iso(T0 + 2000), subagentId: "sub-2" },
    ],
  });
  assert.equal(added.revision, initial.revision + 1);
  assert.equal(added.violations.length, 3);
  assert.deepEqual(added.violations[2], { code: "member_event_missing", at: iso(T0 + 2000), subagentId: "sub-2" });
  const roundTrip = PersistentTeamRegistry.fromJSON(registry.toJSON()).get(TEAM_ID);
  assert.deepEqual(roundTrip.violations, added.violations, "重启后违规历史仍保留");
  assert.equal(JSON.stringify(roundTrip.violations).includes("message"), false);
});

test("v2 violations 超过 200 条上限时环形保留最新 200 条，不抛错，revision 递增且 fromJSON 往返一致", () => {
  const registry = PersistentTeamRegistry.fromJSON(withAssignments([]));
  const initial = registry.get(TEAM_ID);
  const batch = Array.from({ length: 205 }, (_, i) => ({
    code: "member_forbidden_tool",
    at: iso(T0 + i * 1000),
    subagentId: "sub-1",
    tool: "shell",
    callId: `call-overflow-${i}`,
  }));
  const recorded = registry.recordViolations({ teamId: TEAM_ID, violations: batch });
  assert.equal(recorded.violations.length, 200, "超限时保留 200 条而非拒绝写入");
  assert.equal(recorded.revision, initial.revision + 1);
  assert.equal(recorded.violations[0].callId, "call-overflow-5", "最旧 5 条被淘汰");
  assert.equal(recorded.violations[199].callId, "call-overflow-204");
  const roundTrip = PersistentTeamRegistry.fromJSON(registry.toJSON()).get(TEAM_ID);
  assert.deepEqual(roundTrip.violations, recorded.violations, "fromJSON 往返一致");
  assert.equal(roundTrip.revision, recorded.revision);

  const appended = registry.recordViolations({
    teamId: TEAM_ID,
    violations: [{
      code: "member_forbidden_tool",
      at: iso(T0 + 205 * 1000),
      subagentId: "sub-1",
      tool: "write",
      callId: "call-overflow-205",
    }],
  });
  assert.equal(appended.violations.length, 200);
  assert.equal(appended.violations[0].callId, "call-overflow-6", "继续写入时淘汰最旧一条");
  assert.equal(appended.violations[199].callId, "call-overflow-205");
  assert.equal(appended.revision, recorded.revision + 1);
});

test("v2 violations reject message/raw unknown fields and invalid input without mutating state", () => {
  const raw = withAssignments([]);
  raw.teams[0].violations = [{
    code: "member_forbidden_tool", at: iso(T0), subagentId: "sub-1", message: "不得持久化",
  }];
  assertStateInvalid(raw, ".message");

  const registry = PersistentTeamRegistry.fromJSON(withAssignments([]));
  const before = registry.get(TEAM_ID);
  assert.throws(() => registry.recordViolations({
    teamId: TEAM_ID,
    violations: [{ code: "x", at: iso(T0), subagentId: "s", message: "不得写入" }],
  }), (error) => {
    assert.ok(error instanceof PersistentTeamError);
    assert.equal(error.status, 422);
    assert.equal(error.code, "team_invalid");
    return true;
  });
  assert.deepEqual(registry.get(TEAM_ID), before, "非法输入不得新增违规或改 revision");
  assert.equal("violations" in registry.toJSON().teams[0], false);
});
