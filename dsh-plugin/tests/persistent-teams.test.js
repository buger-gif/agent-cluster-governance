import assert from "node:assert/strict";
import test from "node:test";
import {
  PERSISTENT_TEAMS_VERSION,
  PERSISTENT_TEAM_STATUSES,
  PersistentTeamError,
  PersistentTeamRegistry,
  TEAM_MAX_WORKERS_LIMIT,
} from "../lib/persistent-teams.js";

const T0 = Date.parse("2026-02-01T00:00:00.000Z");
const iso = (ms) => new Date(ms).toISOString();

function makeRegistry(teams = []) {
  const clock = {
    ms: T0,
    advance(amount) {
      this.ms += amount;
    },
    set(ms) {
      this.ms = ms;
    },
  };
  let seq = 0;
  const registry = new PersistentTeamRegistry({
    teams,
    now: () => clock.ms,
    makeId: () => `team_test_${++seq}`,
  });
  return { registry, clock };
}

function hireTeam(registry, overrides = {}) {
  return registry.hire({
    workspaceId: "ws-1",
    workspacePath: "/work/ws-1",
    name: "Copper Team",
    charter: "Deliver the copper milestone.",
    maxWorkers: 3,
    leaderSessionId: "sess-lead-1",
    at: T0,
    ...overrides,
  });
}

function throwsCode(fn, code, status, { field } = {}) {
  assert.throws(fn, (error) => {
    assert.ok(error instanceof PersistentTeamError, `expected PersistentTeamError, got ${error?.name}`);
    assert.equal(error.code, code);
    assert.equal(error.status, status);
    if (field !== undefined) assert.equal(error.details.field, field);
    return true;
  });
}

function deepFreeze(value) {
  if (value === null || typeof value !== "object") return value;
  Object.freeze(value);
  for (const child of Object.values(value)) deepFreeze(child);
  return value;
}

function stateWithOneHire() {
  const { registry } = makeRegistry();
  const team = hireTeam(registry);
  return { raw: registry.toJSON(), team };
}

function stateWithRunningAssignment() {
  const { registry } = makeRegistry();
  const team = hireTeam(registry);
  const begun = registry.beginAssignment({
    teamId: team.id,
    goal: "Run the thing",
    doneWhen: "The thing ran",
    at: T0 + 1000,
  });
  return { raw: registry.toJSON(), team, assignment: begun.assignment };
}

function stateWithTerminalAssignment() {
  const { registry } = makeRegistry();
  const team = hireTeam(registry);
  const begun = registry.beginAssignment({
    teamId: team.id,
    goal: "Run the thing",
    doneWhen: "The thing ran",
    at: T0 + 1000,
  });
  registry.finishAssignment({
    teamId: team.id,
    assignmentId: begun.assignment.id,
    state: "completed",
    summary: "done",
    at: T0 + 2000,
  });
  return { raw: registry.toJSON(), team, assignment: registry.get(team.id).assignments[0] };
}

function clone(value) {
  return structuredClone(value);
}

test("exports constants and constructs a typed PersistentTeamError", () => {
  assert.equal(PERSISTENT_TEAMS_VERSION, 2);
  assert.deepEqual(PERSISTENT_TEAM_STATUSES, ["active", "draining", "retired"]);
  assert.equal(Object.isFrozen(PERSISTENT_TEAM_STATUSES), true);
  assert.equal(TEAM_MAX_WORKERS_LIMIT, 64);

  const error = new PersistentTeamError("team_not_found", "missing", { teamId: "team_x" });
  assert.ok(error instanceof Error);
  assert.equal(error.name, "PersistentTeamError");
  assert.equal(error.code, "team_not_found");
  assert.equal(error.status, 404);
  assert.deepEqual(error.details, { teamId: "team_x" });
  assert.equal(new PersistentTeamError("team_busy", "busy").status, 409);
  assert.equal(new PersistentTeamError("team_invalid", "bad").status, 422);
});

test("hire validates fields, trims text, returns the exact initial team, and does not mutate input", () => {
  const { registry, clock } = makeRegistry();
  const input = deepFreeze({
    workspaceId: "  ws-1  ",
    workspacePath: "/work/ws-1",
    name: "  Copper Team  ",
    charter: "  Deliver the copper milestone.  ",
    maxWorkers: 3,
    leaderSessionId: "  sess-lead-1  ",
    leaderName: "  Ada  ",
    sponsorSessionId: "  sess-sponsor  ",
  });

  const team = registry.hire({ ...input, at: new Date(T0) });
  assert.deepEqual(team, {
    id: "team_test_1",
    workspaceId: "ws-1",
    workspacePath: "/work/ws-1",
    name: "Copper Team",
    charter: "Deliver the copper milestone.",
    status: "active",
    maxWorkers: 3,
    leader: { sessionId: "sess-lead-1", name: "Ada" },
    sponsorSessionId: "sess-sponsor",
    revision: 1,
    createdAt: iso(T0),
    updatedAt: iso(T0),
    retiredAt: null,
    retireReason: null,
    firingRequestedAt: null,
    usage: { input: 0, output: 0, cached: 0, known: true, updatedAt: null },
    assignments: [],
  });
  assert.deepEqual(input, {
    workspaceId: "  ws-1  ",
    workspacePath: "/work/ws-1",
    name: "  Copper Team  ",
    charter: "  Deliver the copper milestone.  ",
    maxWorkers: 3,
    leaderSessionId: "  sess-lead-1  ",
    leaderName: "  Ada  ",
    sponsorSessionId: "  sess-sponsor  ",
  });
  assert.equal(registry.list().length, 1);

  const base = {
    workspaceId: "ws-valid",
    name: "Valid Team",
    charter: "Do useful work",
    maxWorkers: 2,
    leaderSessionId: "sess-valid",
  };
  const invalidCases = [
    [{ name: "   " }, "name"],
    [{ name: "x".repeat(81) }, "name"],
    [{ name: 7 }, "name"],
    [{ charter: "   " }, "charter"],
    [{ charter: "x".repeat(2001) }, "charter"],
    [{ workspaceId: " " }, "workspaceId"],
    [{ leaderSessionId: "" }, "leaderSessionId"],
    [{ maxWorkers: 0 }, "maxWorkers"],
    [{ maxWorkers: TEAM_MAX_WORKERS_LIMIT + 1 }, "maxWorkers"],
    [{ maxWorkers: 2.5 }, "maxWorkers"],
    [{ maxWorkers: "2" }, "maxWorkers"],
    [{ at: "not-a-date" }, "at"],
    [{ at: Infinity }, "at"],
  ];
  for (const [patch, field] of invalidCases) {
    throwsCode(() => registry.hire({ ...base, ...patch }), "team_invalid", 422, { field });
  }
  assert.equal(registry.list().length, 1);

  // name/charter may be exactly at the documented boundaries
  const boundary = registry.hire({
    ...base,
    name: "n".repeat(80),
    charter: "c".repeat(2000),
    maxWorkers: TEAM_MAX_WORKERS_LIMIT,
  });
  assert.equal(boundary.name.length, 80);
  assert.equal(boundary.charter.length, 2000);
  assert.equal(boundary.maxWorkers, 64);

  clock.advance(5000);
  const defaultAt = registry.hire({ ...base, workspaceId: "ws-default-at", name: "Default At" });
  assert.equal(defaultAt.createdAt, iso(T0 + 5000));
  assert.equal(defaultAt.updatedAt, iso(T0 + 5000));
});

test("hire enforces case-insensitive trimmed name uniqueness only among active/draining teams in the same workspace", () => {
  const { registry } = makeRegistry();
  const original = hireTeam(registry, { at: T0 });

  throwsCode(() => registry.hire({
    workspaceId: "ws-1",
    name: "  copper TEAM  ",
    charter: "Another charter",
    maxWorkers: 2,
    leaderSessionId: "sess-lead-2",
    at: T0,
  }), "team_name_conflict", 409);
  assert.equal(registry.list().length, 1);

  const otherWorkspace = registry.hire({
    workspaceId: "ws-2",
    name: "Copper Team",
    charter: "Different workspace",
    maxWorkers: 2,
    leaderSessionId: "sess-lead-2",
    at: T0,
  });
  assert.equal(otherWorkspace.workspaceId, "ws-2");

  const begun = registry.beginAssignment({
    teamId: original.id,
    goal: "Finish current work",
    doneWhen: "Work is done",
    at: T0 + 1000,
  });
  registry.fire({ teamId: original.id, reason: "Done after current work", at: T0 + 2000 });
  assert.equal(registry.get(original.id).status, "draining");
  throwsCode(() => registry.hire({
    workspaceId: "ws-1",
    name: "COPPER team",
    charter: "Still blocked while draining",
    maxWorkers: 2,
    leaderSessionId: "sess-lead-3",
    at: T0 + 2001,
  }), "team_name_conflict", 409);

  registry.finishAssignment({
    teamId: original.id,
    assignmentId: begun.assignment.id,
    state: "completed",
    at: T0 + 3000,
  });
  assert.equal(registry.get(original.id).status, "retired");
  const reused = registry.hire({
    workspaceId: "ws-1",
    name: "  COPPER TEAM ",
    charter: "A new team may reuse a retired name",
    maxWorkers: 4,
    leaderSessionId: "sess-lead-4",
    at: T0 + 4000,
  });
  assert.equal(reused.name, "COPPER TEAM");
  assert.notEqual(reused.id, original.id);
});

test("toJSON/fromJSON round-trips all fields and resumed mutations continue from restored state", () => {
  const { registry } = makeRegistry();
  const team = hireTeam(registry, { at: T0 });
  registry.resize({ teamId: team.id, maxWorkers: 6, at: T0 + 1000 });
  registry.recordUsage({
    teamId: team.id,
    usage: { input: 120, output: 40, cached: 10, known: true },
    at: T0 + 2000,
  });
  const begun = registry.beginAssignment({
    teamId: team.id,
    goal: "Build the release",
    doneWhen: "Release tests pass",
    at: T0 + 3000,
  });
  registry.finishAssignment({
    teamId: team.id,
    assignmentId: begun.assignment.id,
    state: "completed",
    summary: "Built",
    stopReason: "Tests green",
    usage: { input: 20, output: 5, cached: 3, known: true },
    at: T0 + 4000,
  });

  const raw = registry.toJSON();
  assert.equal(raw.version, PERSISTENT_TEAMS_VERSION);
  assert.equal(raw.teams.length, 1);
  assert.deepEqual(raw.teams[0], registry.get(team.id));
  const frozenRaw = JSON.stringify(raw);

  const reloaded = PersistentTeamRegistry.fromJSON(raw, {
    now: () => T0 + 100000,
    makeId: () => "team_reloaded",
  });
  assert.deepEqual(reloaded.toJSON(), raw);
  assert.equal(JSON.stringify(raw), frozenRaw);
  assert.deepEqual(reloaded.get(team.id), registry.get(team.id));

  const next = reloaded.beginAssignment({
    teamId: team.id,
    goal: "Second assignment",
    doneWhen: "Second assignment is done",
    at: T0 + 5000,
  });
  assert.equal(next.team.revision, registry.get(team.id).revision + 1);
  assert.equal(next.team.assignments.length, 2);
  assert.equal(next.team.usage.input, 120);

  const nextHire = reloaded.hire({
    workspaceId: "ws-2",
    name: "Reload Team",
    charter: "Continue after reload",
    maxWorkers: 2,
    leaderSessionId: "sess-reload",
    at: T0 + 6000,
  });
  assert.equal(nextHire.id, "team_reloaded");
  assert.equal(nextHire.createdAt, iso(T0 + 6000));

  // The original registry is independent of the reloaded snapshot.
  assert.equal(registry.get(team.id).assignments.length, 1);
  assert.equal(registry.get(team.id).revision, 5);
});

test("fromJSON fails closed with team_state_invalid on malformed or invariant-breaking state", () => {
  const clean = stateWithOneHire().raw;
  const running = stateWithRunningAssignment().raw;
  const terminal = stateWithTerminalAssignment().raw;

  const mutate = (base, fn) => {
    const value = clone(base);
    fn(value);
    return value;
  };

  const badStates = [
    ["null", null],
    ["array", []],
    ["empty object", {}],
    ["wrong version", { version: 3, teams: [] }],
    ["string version", { version: "2", teams: [] }],
    ["teams not array", { version: 1, teams: {} }],
    ["missing teams", { version: 1 }],
    ["unexpected top-level field", { version: 1, teams: [], extra: true }],
    ["team not object", { version: 1, teams: [null] }],
    ["missing team field", mutate(clean, (raw) => { delete raw.teams[0].updatedAt; })],
    ["unexpected team field", mutate(clean, (raw) => { raw.teams[0].extra = true; })],
    ["bad status", mutate(clean, (raw) => { raw.teams[0].status = "paused"; })],
    ["maxWorkers too large", mutate(clean, (raw) => { raw.teams[0].maxWorkers = 65; })],
    ["revision zero", mutate(clean, (raw) => { raw.teams[0].revision = 0; })],
    ["empty name", mutate(clean, (raw) => { raw.teams[0].name = "   "; })],
    ["name too long", mutate(clean, (raw) => { raw.teams[0].name = "x".repeat(81); })],
    ["bad createdAt", mutate(clean, (raw) => { raw.teams[0].createdAt = "yesterday"; })],
    ["bad leader", mutate(clean, (raw) => { delete raw.teams[0].leader.sessionId; })],
    ["negative team usage", mutate(clean, (raw) => { raw.teams[0].usage.input = -1; })],
    ["non-boolean usage known", mutate(clean, (raw) => { raw.teams[0].usage.known = "yes"; })],
    ["fractional usage", mutate(clean, (raw) => { raw.teams[0].usage.output = 1.5; })],
    ["missing assignment usage known", mutate(running, (raw) => {
      delete raw.teams[0].assignments[0].usage.known;
    })],
    ["bad assignment state", mutate(running, (raw) => { raw.teams[0].assignments[0].state = "paused"; })],
    ["running assignment with endedAt", mutate(running, (raw) => {
      raw.teams[0].assignments[0].endedAt = iso(T0 + 2000);
    })],
    ["running assignment with summary", mutate(running, (raw) => {
      raw.teams[0].assignments[0].summary = "premature";
    })],
    ["terminal assignment missing endedAt", mutate(terminal, (raw) => {
      raw.teams[0].assignments[0].endedAt = null;
    })],
    ["two running assignments", mutate(running, (raw) => {
      raw.teams[0].assignments.push({ ...clone(raw.teams[0].assignments[0]), id: "asg_second_running" });
    })],
    ["duplicate assignment ids", mutate(terminal, (raw) => {
      raw.teams[0].assignments.push(clone(raw.teams[0].assignments[0]));
    })],
    ["more than 50 assignments", mutate(terminal, (raw) => {
      const sample = raw.teams[0].assignments[0];
      raw.teams[0].assignments = Array.from({ length: 51 }, (_, i) => ({ ...clone(sample), id: `asg_${i}` }));
    })],
    ["duplicate team ids", mutate(clean, (raw) => {
      raw.teams.push({ ...clone(raw.teams[0]), workspaceId: "ws-other", name: "Other Team" });
    })],
    ["duplicate live names in one workspace", mutate(clean, (raw) => {
      raw.teams.push({ ...clone(raw.teams[0]), id: "team_other" });
    })],
    ["retired with running assignment", mutate(running, (raw) => {
      Object.assign(raw.teams[0], {
        status: "retired",
        retiredAt: iso(T0 + 2000),
        retireReason: "stopped",
        firingRequestedAt: iso(T0 + 1000),
      });
    })],
    ["draining without firingRequestedAt", mutate(running, (raw) => {
      Object.assign(raw.teams[0], { status: "draining", retireReason: "stopped", firingRequestedAt: null });
    })],
    ["retired without retiredAt", mutate(terminal, (raw) => {
      Object.assign(raw.teams[0], { status: "retired", retireReason: "stopped", retiredAt: null });
    })],
  ];

  for (const [label, bad] of badStates) {
    assert.throws(() => PersistentTeamRegistry.fromJSON(bad), (error) => {
      assert.ok(error instanceof PersistentTeamError, label);
      assert.equal(error.code, "team_state_invalid", label);
      assert.equal(error.status, 422, label);
      return true;
    }, label);
  }

  // A non-running retired team is valid, and a valid snapshot still loads.
  const validRetired = mutate(terminal, (raw) => {
    Object.assign(raw.teams[0], {
      status: "retired",
      retiredAt: iso(T0 + 3000),
      retireReason: "stopped",
    });
  });
  assert.equal(PersistentTeamRegistry.fromJSON(validRetired).get(clean.teams[0].id).status, "retired");
});

test("resize validates bounds/status, bumps revision even when unchanged, and returns clones", () => {
  const { registry } = makeRegistry();
  const team = hireTeam(registry);

  throwsCode(() => registry.resize({ teamId: "team_missing", maxWorkers: 2, at: T0 }), "team_not_found", 404);
  for (const maxWorkers of [0, 65, 1.5, "4", NaN, undefined, null]) {
    throwsCode(() => registry.resize({ teamId: team.id, maxWorkers, at: T0 + 1000 }), "team_invalid", 422, {
      field: "maxWorkers",
    });
  }
  throwsCode(() => registry.resize({ teamId: team.id, maxWorkers: 2, at: "bad-time" }), "team_invalid", 422, {
    field: "at",
  });
  assert.equal(registry.get(team.id).revision, 1, "rejected resizes do not mutate");

  const resized = registry.resize({ teamId: team.id, maxWorkers: 8, at: new Date(T0 + 1000) });
  assert.equal(resized.maxWorkers, 8);
  assert.equal(resized.revision, 2);
  assert.equal(resized.updatedAt, iso(T0 + 1000));
  assert.equal(registry.get(team.id).updatedAt, iso(T0 + 1000));

  resized.maxWorkers = 1;
  resized.leader.sessionId = "tampered";
  assert.equal(registry.get(team.id).maxWorkers, 8);
  assert.equal(registry.get(team.id).leader.sessionId, "sess-lead-1");

  const unchanged = registry.resize({ teamId: team.id, maxWorkers: 8, at: iso(T0 + 2000) });
  assert.equal(unchanged.revision, 3);

  registry.fire({ teamId: team.id, reason: "done", at: T0 + 3000 });
  throwsCode(() => registry.resize({ teamId: team.id, maxWorkers: 2, at: T0 + 4000 }), "team_not_active", 409);
});

test("beginAssignment validates input, rejects busy/unknown/non-active teams, and returns clones", () => {
  const { registry } = makeRegistry();
  const team = hireTeam(registry);

  throwsCode(() => registry.beginAssignment({ teamId: "team_missing", goal: "g", doneWhen: "d", at: T0 }),
    "team_not_found", 404);
  const invalidCases = [
    [{ goal: "" }, "goal"],
    [{ goal: "   " }, "goal"],
    [{ goal: "x".repeat(8001) }, "goal"],
    [{ goal: 42 }, "goal"],
    [{ doneWhen: "" }, "doneWhen"],
    [{ doneWhen: "x".repeat(8001) }, "doneWhen"],
    [{ doneWhen: null }, "doneWhen"],
    [{ at: "bad-time" }, "at"],
  ];
  for (const [patch, field] of invalidCases) {
    throwsCode(() => registry.beginAssignment({
      teamId: team.id,
      goal: "Valid goal",
      doneWhen: "Valid doneWhen",
      at: T0 + 1000,
      ...patch,
    }), "team_invalid", 422, { field });
  }
  assert.equal(registry.get(team.id).assignments.length, 0);
  assert.equal(registry.get(team.id).revision, 1);

  const begun = registry.beginAssignment({
    teamId: team.id,
    goal: "  Ship the feature  ",
    doneWhen: "  Feature tests pass  ",
    at: new Date(T0 + 1000),
  });
  assert.match(begun.assignment.id, /^asg_[0-9a-f-]{36}$/);
  assert.deepEqual(begun.assignment, {
    id: begun.assignment.id,
    state: "running",
    startedAt: iso(T0 + 1000),
    endedAt: null,
    stopReason: null,
    summary: null,
    usage: { input: 0, output: 0, cached: 0, known: false },
    goal: "Ship the feature",
    doneWhen: "Feature tests pass",
  });
  assert.equal(begun.team.revision, 2);
  assert.equal(begun.team.updatedAt, iso(T0 + 1000));
  assert.equal(begun.team.assignments.length, 1);
  assert.deepEqual(begun.team.assignments[0], begun.assignment);

  throwsCode(() => registry.beginAssignment({
    teamId: team.id,
    goal: "Concurrent goal",
    doneWhen: "Concurrent doneWhen",
    at: T0 + 1500,
  }), "team_busy", 409);
  assert.equal(registry.get(team.id).assignments.length, 1);
  assert.equal(registry.get(team.id).revision, 2);

  // Mutating any returned object must not corrupt internal state.
  begun.assignment.goal = "tampered";
  begun.team.assignments[0].goal = "tampered";
  assert.equal(registry.get(team.id).assignments[0].goal, "Ship the feature");

  const drained = makeRegistry();
  const drainedTeam = hireTeam(drained.registry);
  const first = drained.registry.beginAssignment({
    teamId: drainedTeam.id, goal: "g", doneWhen: "d", at: T0 + 1000,
  });
  drained.registry.fire({ teamId: drainedTeam.id, reason: "wind down", at: T0 + 2000 });
  throwsCode(() => drained.registry.beginAssignment({
    teamId: drainedTeam.id, goal: "g2", doneWhen: "d2", at: T0 + 3000,
  }), "team_not_active", 409);
  assert.equal(drained.registry.get(drainedTeam.id).assignments.length, 1);
  assert.equal(drained.registry.get(drainedTeam.id).assignments[0].id, first.assignment.id);

  drained.registry.finishAssignment({
    teamId: drainedTeam.id, assignmentId: first.assignment.id, state: "completed", at: T0 + 4000,
  });
  throwsCode(() => drained.registry.beginAssignment({
    teamId: drainedTeam.id, goal: "g3", doneWhen: "d3", at: T0 + 5000,
  }), "team_not_active", 409);
});

test("beginAssignment keeps the last 50 assignments, dropping only the oldest non-running one", () => {
  const { registry } = makeRegistry();
  const team = hireTeam(registry);
  const ids = [];
  for (let i = 0; i < 50; i += 1) {
    const begun = registry.beginAssignment({
      teamId: team.id,
      goal: `Goal ${i}`,
      doneWhen: `Done ${i}`,
      at: T0 + 1000 + i * 20,
    });
    ids.push(begun.assignment.id);
    registry.finishAssignment({
      teamId: team.id,
      assignmentId: begun.assignment.id,
      state: "completed",
      at: T0 + 1001 + i * 20,
    });
  }
  assert.equal(registry.get(team.id).assignments.length, 50);
  assert.equal(registry.get(team.id).assignments[0].id, ids[0]);

  const last = registry.beginAssignment({
    teamId: team.id,
    goal: "Newest",
    doneWhen: "Newest done",
    at: T0 + 50000,
  });
  const assignments = registry.get(team.id).assignments;
  assert.equal(assignments.length, 50);
  assert.equal(assignments.at(-1).id, last.assignment.id);
  assert.equal(assignments[0].id, ids[1]);
  assert.equal(assignments.some((assignment) => assignment.id === ids[0]), false);
  assert.equal(assignments.filter((assignment) => assignment.state === "running").length, 1);
  assert.equal(last.assignment.id, assignments.at(-1).id);
});

test("finishAssignment enforces terminal states, is idempotent, validates usage/summary, and stays active when not draining", () => {
  const { registry } = makeRegistry();
  const team = hireTeam(registry);
  const begun = registry.beginAssignment({
    teamId: team.id,
    goal: "Ship",
    doneWhen: "Shipped",
    at: T0 + 1000,
  });
  const assignmentId = begun.assignment.id;

  throwsCode(() => registry.finishAssignment({
    teamId: "team_missing", assignmentId, state: "completed", at: T0 + 2000,
  }), "team_not_found", 404);
  throwsCode(() => registry.finishAssignment({
    teamId: team.id, assignmentId, state: "running", at: T0 + 2000,
  }), "team_invalid", 422, { field: "state" });
  throwsCode(() => registry.finishAssignment({
    teamId: team.id, assignmentId: "asg_missing", state: "completed", at: T0 + 2000,
  }), "team_assignment_not_found", 404);
  throwsCode(() => registry.finishAssignment({
    teamId: team.id, assignmentId, state: "completed", summary: "x".repeat(1201), at: T0 + 2000,
  }), "team_invalid", 422, { field: "summary" });
  for (const usage of [
    { input: -1, output: 0, cached: 0, known: true },
    { input: 1.5, output: 0, cached: 0, known: true },
    { input: 1, output: 0, cached: 0, known: "true" },
    "not-an-object",
  ]) {
    throwsCode(() => registry.finishAssignment({
      teamId: team.id, assignmentId, state: "completed", usage, at: T0 + 2000,
    }), "team_invalid", 422);
  }
  throwsCode(() => registry.finishAssignment({
    teamId: team.id, assignmentId, state: "completed", at: "bad-time",
  }), "team_invalid", 422, { field: "at" });
  assert.equal(registry.get(team.id).assignments[0].state, "running");
  assert.equal(registry.get(team.id).revision, 2);

  const finished = registry.finishAssignment({
    teamId: team.id,
    assignmentId,
    state: "completed",
    summary: "  All good  ",
    stopReason: "  tests pass  ",
    usage: { input: 30, output: 10, cached: 5, known: true },
    at: iso(T0 + 2000),
  });
  assert.equal(finished.retiredNow, false);
  assert.equal(finished.team.status, "active");
  assert.equal(finished.team.revision, 3);
  assert.equal(finished.team.updatedAt, iso(T0 + 2000));
  assert.equal(finished.team.retiredAt, null);
  assert.equal(finished.assignment.state, "completed");
  assert.equal(finished.assignment.endedAt, iso(T0 + 2000));
  assert.equal(finished.assignment.summary, "All good");
  assert.equal(finished.assignment.stopReason, "tests pass");
  assert.deepEqual(finished.assignment.usage, { input: 30, output: 10, cached: 5, known: true });

  const beforeRepeat = JSON.stringify(registry.toJSON());
  const repeated = registry.finishAssignment({
    teamId: team.id,
    assignmentId,
    state: "completed",
    summary: "A different summary that must be ignored",
    stopReason: "different",
    usage: { input: 999, output: 999, cached: 999, known: false },
    at: T0 + 99999,
  });
  assert.equal(repeated.retiredNow, false);
  assert.deepEqual(repeated.team, finished.team);
  assert.deepEqual(repeated.assignment, finished.assignment);
  assert.equal(JSON.stringify(registry.toJSON()), beforeRepeat, "same-state finish is fully idempotent");

  throwsCode(() => registry.finishAssignment({
    teamId: team.id, assignmentId, state: "failed", at: T0 + 3000,
  }), "team_assignment_finished", 409);
  assert.equal(JSON.stringify(registry.toJSON()), beforeRepeat, "conflicting terminal state does not mutate");

  const second = registry.beginAssignment({
    teamId: team.id,
    goal: "Second",
    doneWhen: "Second done",
    at: T0 + 4000,
  });
  const failed = registry.finishAssignment({
    teamId: team.id,
    assignmentId: second.assignment.id,
    state: "failed",
    usage: { input: 1, output: 2, cached: 3 },
    at: T0 + 5000,
  });
  assert.equal(failed.assignment.state, "failed");
  assert.equal(failed.assignment.endedAt, iso(T0 + 5000));
  assert.equal(failed.assignment.summary, null);
  assert.deepEqual(failed.assignment.usage, { input: 1, output: 2, cached: 3, known: false });
  assert.equal(failed.team.status, "active");
  assert.equal(failed.retiredNow, false);
});

test("closeout 只作可读投影：running 可写但不改状态，终态写入需显式 allowTerminal 且不改 state/summary", () => {
  const { registry } = makeRegistry();
  const team = hireTeam(registry);
  const begun = registry.beginAssignment({
    teamId: team.id, goal: "Report then settle", doneWhen: "Settled", at: T0 + 1000,
  });
  const assignmentId = begun.assignment.id;
  const waiting = {
    phase: "reported_waiting_closeout", reason: "final_report_received",
    reportId: "tr-1", reportEvidence: ["work/a.md"],
  };
  const noted = registry.setAssignmentCloseout({
    teamId: team.id, assignmentId, closeout: waiting, at: T0 + 2000,
  });
  assert.equal(noted.assignment.state, "running");
  assert.equal(noted.assignment.summary, null);
  assert.equal(noted.assignment.endedAt, null);
  assert.deepEqual(noted.assignment.closeout, waiting);
  assert.equal(noted.team.revision, 3);
  assert.equal(registry.finishAssignment({
    teamId: team.id, assignmentId, state: "completed", summary: "leader report",
    closeout: { ...waiting, phase: "settled", settledState: "completed", receipt: { deliveryState: "pending", attempts: 0 } },
    at: T0 + 3000,
  }).assignment.state, "completed");
  const before = JSON.stringify(registry.toJSON());
  throwsCode(() => registry.setAssignmentCloseout({
    teamId: team.id, assignmentId, closeout: { phase: "settled" }, at: T0 + 4000,
  }), "team_assignment_finished", 409);
  assert.equal(JSON.stringify(registry.toJSON()), before, "未显式 allowTerminal 不得改终态 closeout");
  const retried = registry.setAssignmentCloseout({
    teamId: team.id, assignmentId, allowTerminal: true, at: T0 + 4000,
    closeout: {
      ...registry.get(team.id).assignments[0].closeout,
      receipt: { deliveryState: "failed", attempts: 1, retryable: true },
    },
  });
  assert.equal(retried.assignment.state, "completed");
  assert.equal(retried.assignment.summary, "leader report");
  assert.equal(retried.assignment.closeout.receipt.attempts, 1);
  assert.equal(retried.assignment.closeout.phase, "settled");
  assert.equal(retried.team.revision, 5);
});

test("recordUsage accumulates counts, lowers known monotonically, bumps revision/updatedAt, and validates input", () => {
  const { registry } = makeRegistry();
  const team = hireTeam(registry);

  throwsCode(() => registry.recordUsage({
    teamId: "team_missing", usage: { input: 1, output: 0, cached: 0, known: true }, at: T0,
  }), "team_not_found", 404);

  const first = registry.recordUsage({
    teamId: team.id,
    usage: { input: 100, output: 50, cached: 20, known: true },
    at: new Date(T0 + 1000),
  });
  assert.equal(first.revision, 2);
  assert.equal(first.updatedAt, iso(T0 + 1000));
  assert.deepEqual(first.usage, {
    input: 100,
    output: 50,
    cached: 20,
    known: true,
    updatedAt: iso(T0 + 1000),
  });
  assert.equal(team.usage.input, 0, "returned initial team snapshot is not mutated");

  const second = registry.recordUsage({
    teamId: team.id,
    usage: { input: 5, output: 2, cached: 1, known: false },
    at: iso(T0 + 2000),
  });
  assert.equal(second.revision, 3);
  assert.deepEqual(second.usage, {
    input: 105,
    output: 52,
    cached: 21,
    known: false,
    updatedAt: iso(T0 + 2000),
  });

  const third = registry.recordUsage({
    teamId: team.id,
    usage: { input: 1, output: 1, cached: 1, known: true },
    at: T0 + 3000,
  });
  assert.equal(third.revision, 4);
  assert.equal(third.usage.input, 106);
  assert.equal(third.usage.output, 53);
  assert.equal(third.usage.cached, 22);
  assert.equal(third.usage.known, false, "known never recovers after unknown usage");
  assert.equal(third.usage.updatedAt, iso(T0 + 3000));

  const before = JSON.stringify(registry.toJSON());
  const invalidUsages = [
    undefined,
    null,
    {},
    { input: -1, output: 0, cached: 0, known: true },
    { input: 1.5, output: 0, cached: 0, known: true },
    { input: NaN, output: 0, cached: 0, known: true },
    { input: 1, output: Infinity, cached: 0, known: true },
    { input: 1, output: 0, cached: "1", known: true },
    { input: 1, output: 0, cached: 0, known: "true" },
    { input: 1, output: 0, cached: 0 },
    { input: 1, output: 0, cached: 0, known: undefined },
  ];
  for (const usage of invalidUsages) {
    throwsCode(() => registry.recordUsage({ teamId: team.id, usage, at: T0 + 4000 }), "team_invalid", 422);
  }
  throwsCode(() => registry.recordUsage({
    teamId: team.id,
    usage: { input: 1, output: 0, cached: 0, known: true },
    at: "bad-time",
  }), "team_invalid", 422, { field: "at" });
  assert.equal(JSON.stringify(registry.toJSON()), before, "invalid usage calls do not mutate");
});

test("fire retires an idle active team immediately, validates reasons, and is idempotent once retired", () => {
  const { registry } = makeRegistry();
  const team = hireTeam(registry);

  throwsCode(() => registry.fire({ teamId: "team_missing", reason: "done", at: T0 }), "team_not_found", 404);
  for (const reason of ["", "   ", "x".repeat(301), 42, null, undefined]) {
    throwsCode(() => registry.fire({ teamId: team.id, reason, at: T0 + 1000 }), "team_invalid", 422, {
      field: "reason",
    });
  }
  throwsCode(() => registry.fire({ teamId: team.id, reason: "done", at: "bad-time" }), "team_invalid", 422, {
    field: "at",
  });
  assert.equal(registry.get(team.id).status, "active");
  assert.equal(registry.get(team.id).revision, 1);

  const fired = registry.fire({ teamId: team.id, reason: "  No more work  ", at: new Date(T0 + 1000) });
  assert.equal(fired.retiredNow, true);
  assert.equal("alreadyRetired" in fired, false);
  assert.equal(fired.team.status, "retired");
  assert.equal(fired.team.retiredAt, iso(T0 + 1000));
  assert.equal(fired.team.retireReason, "No more work");
  assert.equal(fired.team.firingRequestedAt, null);
  assert.equal(fired.team.updatedAt, iso(T0 + 1000));
  assert.equal(fired.team.revision, 2);

  const again = registry.fire({ teamId: team.id, reason: "another reason", at: iso(T0 + 2000) });
  assert.equal(again.retiredNow, true);
  assert.equal(again.alreadyRetired, true);
  assert.equal(again.team.revision, 2, "retired fire does not bump revision");
  assert.equal(again.team.retiredAt, iso(T0 + 1000), "retiredAt is not overwritten");
  assert.equal(again.team.retireReason, "No more work", "retireReason is not overwritten");
  assert.deepEqual(again.team, registry.get(team.id));

  throwsCode(() => registry.resize({ teamId: team.id, maxWorkers: 2, at: T0 + 3000 }), "team_not_active", 409);
  throwsCode(() => registry.beginAssignment({
    teamId: team.id, goal: "late", doneWhen: "late", at: T0 + 3000,
  }), "team_not_active", 409);
});

test("firing with a running assignment enters draining, repeated fires update reason, and finishing auto-retires", () => {
  const { registry } = makeRegistry();
  const team = hireTeam(registry);
  const begun = registry.beginAssignment({
    teamId: team.id,
    goal: "Finish in-flight work",
    doneWhen: "In-flight work ends",
    at: T0 + 1000,
  });
  const assignmentId = begun.assignment.id;

  const draining = registry.fire({ teamId: team.id, reason: "  First request  ", at: T0 + 2000 });
  assert.equal(draining.retiredNow, false);
  assert.equal("alreadyRetired" in draining, false);
  assert.equal(draining.team.status, "draining");
  assert.equal(draining.team.firingRequestedAt, iso(T0 + 2000));
  assert.equal(draining.team.retiredAt, null);
  assert.equal(draining.team.retireReason, "First request");
  assert.equal(draining.team.revision, 3);
  assert.equal(draining.team.updatedAt, iso(T0 + 2000));

  throwsCode(() => registry.resize({ teamId: team.id, maxWorkers: 2, at: T0 + 2500 }), "team_not_active", 409);
  throwsCode(() => registry.beginAssignment({
    teamId: team.id, goal: "blocked", doneWhen: "blocked", at: T0 + 2500,
  }), "team_not_active", 409);

  const stillDraining = registry.fire({ teamId: team.id, reason: "Second request", at: T0 + 2600 });
  assert.equal(stillDraining.retiredNow, false);
  assert.equal(stillDraining.team.status, "draining");
  assert.equal(stillDraining.team.firingRequestedAt, iso(T0 + 2000), "firingRequestedAt keeps first time");
  assert.equal(stillDraining.team.retireReason, "Second request");
  assert.equal(stillDraining.team.revision, 4);
  assert.equal(stillDraining.team.updatedAt, iso(T0 + 2600));

  const finished = registry.finishAssignment({
    teamId: team.id,
    assignmentId,
    state: "completed",
    summary: "Wrapped up",
    at: iso(T0 + 3000),
  });
  assert.equal(finished.retiredNow, true);
  assert.equal(finished.team.status, "retired");
  assert.equal(finished.team.retiredAt, iso(T0 + 3000));
  assert.equal(finished.team.updatedAt, iso(T0 + 3000));
  assert.equal(finished.team.retireReason, "Second request");
  assert.equal(finished.team.revision, 6, "finish + auto-retire both bump revision");
  assert.equal(finished.assignment.endedAt, iso(T0 + 3000));
  assert.equal(finished.assignment.state, "completed");
  assert.deepEqual(finished.assignment.usage, { input: 0, output: 0, cached: 0, known: false });

  const retiredAgain = registry.fire({ teamId: team.id, reason: "Third request", at: T0 + 4000 });
  assert.equal(retiredAgain.retiredNow, true);
  assert.equal(retiredAgain.alreadyRetired, true);
  assert.equal(retiredAgain.team.revision, 6);
  assert.equal(retiredAgain.team.retiredAt, iso(T0 + 3000));
  assert.equal(retiredAgain.team.retireReason, "Second request");

  const idempotentFinish = registry.finishAssignment({
    teamId: team.id, assignmentId, state: "completed", at: T0 + 5000,
  });
  assert.equal(idempotentFinish.retiredNow, false);
  assert.equal(idempotentFinish.team.revision, 6);
  assert.equal(idempotentFinish.team.retiredAt, iso(T0 + 3000));
  assert.equal(idempotentFinish.assignment.endedAt, iso(T0 + 3000));

  throwsCode(() => registry.finishAssignment({
    teamId: team.id, assignmentId, state: "failed", at: T0 + 6000,
  }), "team_assignment_finished", 409);
});

test("returned snapshots, list(), toJSON(), and fromJSON input are all isolated from internal state", () => {
  const { registry } = makeRegistry();
  const team = hireTeam(registry);

  const listed = registry.list();
  listed[0].name = "tampered";
  listed[0].usage.input = 999;
  listed[0].assignments.push({ id: "fake" });
  assert.equal(registry.get(team.id).name, "Copper Team");
  assert.equal(registry.get(team.id).usage.input, 0);
  assert.equal(registry.get(team.id).assignments.length, 0);

  const got = registry.get(team.id);
  got.leader.sessionId = "tampered";
  got.usage.known = false;
  assert.equal(registry.get(team.id).leader.sessionId, "sess-lead-1");
  assert.equal(registry.get(team.id).usage.known, true);

  const snapshot = registry.toJSON();
  snapshot.teams[0].name = "tampered";
  snapshot.teams.push({ id: "fake" });
  assert.equal(registry.toJSON().teams.length, 1);
  assert.equal(registry.get(team.id).name, "Copper Team");
  assert.equal(registry.list()[0].name, "Copper Team");

  const begun = registry.beginAssignment({
    teamId: team.id,
    goal: "Frozen input test",
    doneWhen: "Still valid",
    at: T0 + 1000,
  });
  const usageInput = deepFreeze({ input: 9, output: 4, cached: 2, known: true });
  const recorded = registry.recordUsage({ teamId: team.id, usage: usageInput, at: T0 + 2000 });
  assert.equal(recorded.usage.input, 9);
  assert.deepEqual(usageInput, { input: 9, output: 4, cached: 2, known: true });

  const finishUsage = deepFreeze({ input: 3, output: 1, cached: 1, known: true });
  const finished = registry.finishAssignment({
    teamId: team.id,
    assignmentId: begun.assignment.id,
    state: "completed",
    usage: finishUsage,
    at: T0 + 3000,
  });
  assert.deepEqual(finishUsage, { input: 3, output: 1, cached: 1, known: true });
  assert.deepEqual(finished.assignment.usage, { input: 3, output: 1, cached: 1, known: true });

  const raw = deepFreeze(registry.toJSON());
  const rawBefore = JSON.stringify(raw);
  const reloaded = PersistentTeamRegistry.fromJSON(raw);
  assert.equal(JSON.stringify(raw), rawBefore);
  const mutatedReload = reloaded.get(team.id);
  mutatedReload.assignments[0].summary = "tampered";
  mutatedReload.usage.input = 999;
  assert.equal(raw.teams[0].assignments[0].summary, null);
  assert.equal(raw.teams[0].usage.input, 9);
  assert.equal(reloaded.get(team.id).assignments[0].summary, null);
  assert.equal(reloaded.get(team.id).usage.input, 9);

  const firedSnapshot = registry.fire({ teamId: team.id, reason: "done", at: T0 + 4000 });
  firedSnapshot.team.retireReason = "tampered";
  assert.equal(registry.get(team.id).retireReason, "done");
  assert.equal(registry.get(team.id).status, "retired");

  assert.equal(registry.get("missing"), null);
  assert.equal(registry.get(null), null);
});
