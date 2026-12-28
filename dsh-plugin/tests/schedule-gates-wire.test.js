/**
 * schedule/gates wiring: strict timing, host schedule bind/delete, human gates.
 * Covers pure task-entry, card projection, tools rollback/order, and real-engine hooks.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { createClusterTools } from "../lib/tools.js";
import { normalizeTaskSchedule, normalizeTaskStart, translateTaskStart, projectTaskCard } from "../lib/task-entry.js";
import { makeEngine, makeRunner, baseRequest, settle, waitFor, withTempDir, MODEL_CATALOG } from "./fake-runner.mjs";
import { panelActor, toolActor } from "./helpers/actor.mjs";

const activeProjectOwner = { role: "primary", sessionId: "new-lead", name: "new lead", state: "active", source: "registry" };
const EVERY = { kind: "every", every_seconds: 60 };

test("schedule: only exact host {timing} shapes pass; old rrule shorthand and bad fields fail", () => {
  const valid = [
    { kind: "after", after_seconds: 30 },
    EVERY,
    { kind: "at", at: "2026-12-23T10:00:00Z" },
    { kind: "at", at: { date: "2026-12-23", time: "10:00", time_zone: "Asia/Shanghai" } },
    { kind: "daily", daily: { time: "09:00", time_zone: "Asia/Shanghai" } },
    { kind: "weekly", weekly: { time: "09:00", time_zone: "UTC", weekdays: [1, 5] } },
    { kind: "cron", cron: { expression: "0 9 * * *", time_zone: "UTC" } },
    { kind: "rrule", rrule: "DTSTART:20261224T090000Z\nRRULE:FREQ=DAILY" },
  ];
  for (const timing of valid) {
    const checked = normalizeTaskSchedule({ timing });
    assert.equal(checked.ok, true, JSON.stringify(timing));
    assert.deepEqual(checked.value, { timing });
  }
  const invalid = [
    undefined, null, "every 1h", [EVERY], { rrule: "FREQ=HOURLY" }, { timing: "every 1h" },
    { timing: EVERY, extra: true }, { timing: { kind: "every", every_seconds: 0 } },
    { timing: { kind: "every", every_seconds: -1 } }, { timing: { kind: "every", every_seconds: "60" } },
    { timing: { kind: "after", every_seconds: 60 } }, { timing: { kind: "after", after_seconds: 60, extra: 1 } },
    { timing: { kind: "at", at: "" } }, { timing: { kind: "at", at: { date: "d", time: "t" } } },
    { timing: { kind: "daily", daily: { time: "09:00" } } },
    { timing: { kind: "daily", daily: { time: "09:00", time_zone: "UTC", extra: 1 } } },
    { timing: { kind: "weekly", weekly: { time: "09:00", time_zone: "UTC", weekdays: [] } } },
    { timing: { kind: "weekly", weekly: { time: "09:00", time_zone: "UTC", weekdays: [1, 1] } } },
    { timing: { kind: "weekly", weekly: { time: "09:00", time_zone: "UTC", weekdays: [0] } } },
    { timing: { kind: "weekly", weekly: { time: "09:00", time_zone: "UTC", weekdays: [1.5] } } },
    { timing: { kind: "cron", cron: { expression: "0 9 * * *" } } },
    { timing: { kind: "rrule", rrule: "   " } }, { timing: { kind: "unknown" } },
  ];
  for (const raw of invalid) assert.equal(normalizeTaskSchedule(raw).ok, false, JSON.stringify(raw));
});

test("gates: only high_risk/project_final, structured stage_final reject, conflicts and carriers", () => {
  const both = normalizeTaskStart({ goal: "g", doneWhen: "d", gates: ["project_final", "high_risk", "project_final"] });
  assert.equal(both.ok, true, JSON.stringify(both));
  assert.equal(both.value.config, "single");
  assert.equal(both.value.mode, "gated");
  assert.deepEqual(both.value.gates, ["project_final", "high_risk"]);
  assert.deepEqual(translateTaskStart(both.value).taskEntry, {
    config: "single", mode: "gated", gates: ["project_final", "high_risk"], doneWhen: "d", boundary: both.value.boundary,
  });
  const stage = normalizeTaskStart({ goal: "g", doneWhen: "d", gates: ["stage_final"] });
  assert.equal(stage.code, "TASK_GATES_UNSUPPORTED");
  assert.equal(stage.status, 422);
  assert.equal(normalizeTaskStart({ goal: "g", doneWhen: "d", gates: [] }).code, "TASK_GATES_INVALID");
  assert.equal(normalizeTaskStart({ goal: "g", doneWhen: "d", gates: ["human"] }).code, "TASK_GATES_INVALID");
  assert.equal(normalizeTaskStart({ goal: "g", doneWhen: "d", schedule: { timing: EVERY }, gates: ["project_final"] }).code, "TASK_GATES_CONFIG_CONFLICT");
  assert.equal(normalizeTaskStart({ goal: "g", doneWhen: "d", teamId: "team-1", gates: ["high_risk"] }).code, "TASK_GATES_CONFIG_CONFLICT");
  assert.equal(normalizeTaskStart({ goal: "g", doneWhen: "d", items: ["a"], schedule: { timing: EVERY } }).code, "TASK_CONFIG_CONFLICT");
  const batch = normalizeTaskStart({ goal: "g", doneWhen: "d", items: ["a", "b"], gates: ["project_final"] });
  assert.equal(batch.ok, true, JSON.stringify(batch));
  assert.equal(batch.value.config, "batch");
  assert.equal(batch.value.mode, "gated");
  assert.equal(translateTaskStart(batch.value).taskEntry.mode, "gated");
  assert.equal(translateTaskStart(batch.value).taskEntry.config, "batch");
  const watch = normalizeTaskStart({ goal: "g", doneWhen: "d", schedule: { timing: EVERY } });
  assert.equal(watch.ok, true, JSON.stringify(watch));
  assert.equal(watch.value.config, "watch");
  assert.equal(watch.value.mode, "auto");
  assert.deepEqual(translateTaskStart(watch.value).taskEntry.schedule, { timing: EVERY });
});

test("task card reports host watch binding, missing binding, removal and periodic model wake", () => {
  const base = {
    id: "watch-card", objective: "watch card", status: "planned", topology: "single", taskSpec: { risk: "r1" },
    plan: { verify: true, units: [{ id: "u1" }] }, units: [{ id: "u1" }], nodes: [],
    supervisor: { sessionId: "sess-root", name: "owner" },
    taskEntry: { version: 1, config: "watch", mode: "auto", schedule: { timing: EVERY }, doneWhen: "d", boundary: {} },
  };
  const unbound = projectTaskCard(base);
  assert.equal(unbound.config, "watch");
  assert.equal(unbound.watch, undefined);
  assert.ok(unbound.gaps.some((gap) => gap.includes("尚未绑定宿主定时任务")));
  const bound = projectTaskCard({
    ...base, taskEntry: { ...base.taskEntry, watch: { hostScheduleId: "schedule-1", status: "active", timing: EVERY, scheduledAt: "2026-12-23T10:00:00.000Z", removedAt: null } },
  });
  assert.equal(bound.watch.scheduleId, "schedule-1");
  assert.equal(bound.watch.status, "active");
  assert.equal(bound.watch.scheduledAt, "2026-12-23T10:00:00.000Z");
  assert.ok(!bound.gaps.some((gap) => gap.includes("尚未绑定宿主定时任务")));
  assert.match(bound.text, /宿主周期唤醒/);
  const removed = projectTaskCard({
    ...base, taskEntry: { ...base.taskEntry, watch: { hostScheduleId: "schedule-1", status: "removed", timing: EVERY, removedAt: "2026-12-23T10:01:00.000Z" } },
  });
  assert.equal(removed.watch.status, "removed");
  assert.ok(removed.gaps.some((gap) => gap.includes("宿主定时任务已删除")));
  const done = projectTaskCard({
    ...base, status: "completed",
    taskEntry: { ...base.taskEntry, watch: { hostScheduleId: "schedule-1", status: "active", timing: EVERY, removedAt: null } },
  });
  assert.equal(done.nextAction.owner, "agent");
  assert.equal(done.nextAction.verb, "monitor");
  assert.match(done.nextAction.text, /会跑模型/);
  assert.match(done.nextAction.text, /stop 删除宿主值守/);
});

function makeToolHarness(initial = []) {
  const campaigns = initial;
  const outcomes = { attach: null, detach: null };
  const events = { starts: [], cancels: [], attach: [], detach: [], sequence: [] };
  const projectOwnerMap = new Map();
  for (const campaign of campaigns) {
    if (campaign.supervisor) projectOwnerMap.set(campaign.id, { ...activeProjectOwner, role: "primary", sessionId: campaign.supervisor.sessionId, name: campaign.supervisor.name, state: "unregistered", source: "campaign.supervisor" });
  }
  const engine = {
    async resolveSessionWorkspace(sessionId) { return String(sessionId).includes("other") ? "/other" : "/ws"; },
    projectOwnerOf(campaign) { return projectOwnerMap.get(campaign?.id) || null; },
    list() {
      return campaigns.map((campaign) => ({ ...campaign, projectOwner: projectOwnerMap.get(campaign.id) || null, units: "0/1" }));
    },
    get(id) { return campaigns.find((campaign) => campaign.id === id) || null; },
    async startCampaign(request) {
      events.starts.push(request);
      const id = `new-${campaigns.length + 1}`;
      const campaign = makeCampaign(id, {
        objective: request.objective, status: "running", topology: request.plan?.topology || "single",
        taskSpec: { ...request.taskSpec }, plan: request.plan, units: request.plan?.units || [],
        supervisor: request.supervisor || { sessionId: "new-lead", name: "new lead" },
        taskEntry: request.taskEntry ? JSON.parse(JSON.stringify(request.taskEntry)) : undefined,
      });
      campaigns.push(campaign);
      projectOwnerMap.set(id, { ...activeProjectOwner });
      return { ok: true, campaign };
    },
    cancel(id, options = {}) {
      events.cancels.push({ id, options });
      events.sequence.push("cancel");
      const campaign = campaigns.find((item) => item.id === id);
      if (!campaign) return { ok: false, code: "campaign_not_found", status: 404, error: "not found" };
      if (!String(options.reason || "").trim()) return { ok: false, code: "cancel_reason_required", status: 422, error: "reason required" };
      campaign.status = "cancelled";
      return { ok: true, campaign };
    },
    async attachWatchSchedule(id, { timing } = {}) {
      events.attach.push({ id, timing });
      events.sequence.push("attach");
      if (outcomes.attach) return outcomes.attach;
      const campaign = campaigns.find((item) => item.id === id);
      if (!campaign) return { ok: false, code: "TASK_NOT_FOUND", status: 404, error: "not found" };
      campaign.taskEntry.watch = {
        hostScheduleId: "schedule-7", status: "active", timing,
        scheduledAt: "2026-12-23T10:00:00.000Z", removedAt: null,
      };
      return { ok: true, scheduleId: "schedule-7", status: "active", scheduledAt: "2026-12-23T10:00:00.000Z", timing };
    },
    async detachWatchSchedule(id, { reason } = {}) {
      events.detach.push({ id, reason });
      events.sequence.push("detach");
      if (outcomes.detach) return outcomes.detach;
      const campaign = campaigns.find((item) => item.id === id);
      const watch = campaign?.taskEntry?.watch;
      if (watch) { watch.status = "removed"; watch.removedAt = "2026-12-23T10:01:00.000Z"; }
      return { ok: true, scheduleId: watch?.hostScheduleId || "schedule-7", status: "removed", deleted: true };
    },
  };
  const tools = createClusterTools({ engine, version: "test" });
  const tool = tools.find((item) => item.name === "cluster_task");
  const exec = (sessionId = "new-lead", cwd = "/ws") => ({ agent: { id: sessionId, name: sessionId, cwd } });
  return { campaigns, projectOwnerMap, events, outcomes, engine, tool, exec };
}

function makeCampaign(id, overrides = {}) {
  return {
    id,
    objective: `objective ${id}`,
    status: "running",
    topology: "single",
    workspace: { path: "/ws", id: "ws-1" },
    workspaceId: "ws-1",
    taskSpec: { risk: "r1" },
    plan: { verify: true, units: [{ id: "u1" }] },
    units: [{ id: "u1" }],
    nodes: [],
    verification: { mode: "independent" },
    supervisor: { sessionId: "old-lead", name: "old lead" },
    ...overrides,
  };
}

test("cluster_task start watch: successful host attach is reported; create failure cancels the carrier", async () => {
  {
    const h = makeToolHarness([]);
    const started = await h.tool.execute({ goal: "watch things", doneWhen: "new event is handled", schedule: { timing: EVERY } }, h.exec());
    assert.equal(started.ok, true, JSON.stringify(started));
    assert.equal(started.config, "watch");
    assert.equal(started.mode, "auto");
    assert.equal(started.watch.scheduleId, "schedule-7");
    assert.equal(started.watch.status, "active");
    assert.deepEqual(started.watch.timing, EVERY);
    assert.deepEqual(started.watchBoundary, { hostPeriodicWake: true, eachWakeRunsModel: true, zeroModelWaiting: false });
    assert.match(started.text, /宿主到点会周期唤醒 owner/);
    assert.match(started.text, /不是无事件零模型等待/);
    assert.equal(h.events.attach.length, 1);
    assert.equal(h.events.cancels.length, 0);
    assert.equal(h.events.starts[0].taskEntry.config, "watch");
    assert.deepEqual(h.events.starts[0].taskEntry.schedule, { timing: EVERY });
    assert.equal(h.engine.get(started.taskId).taskEntry.watch.hostScheduleId, "schedule-7");
  }
  {
    const h = makeToolHarness([]);
    h.outcomes.attach = { ok: false, code: "SCHEDULE_CREATE_FAILED", status: 503, error: "宿主定时任务创建失败：offline" };
    const failed = await h.tool.execute({ goal: "watch things", doneWhen: "new event is handled", schedule: { timing: EVERY } }, h.exec());
    assert.equal(failed.ok, false);
    assert.equal(failed.code, "SCHEDULE_CREATE_FAILED");
    assert.equal(failed.cancelled, true);
    assert.match(failed.text, /交办未成功：宿主值守未创建/);
    assert.match(failed.text, /回滚取消/);
    assert.equal(h.events.starts.length, 1);
    assert.equal(h.events.attach.length, 1);
    assert.equal(h.events.cancels.length, 1);
    assert.equal(h.events.cancels[0].id, failed.taskId);
    assert.ok(String(h.events.cancels[0].options.reason || "").length > 0);
    assert.equal(h.engine.get(failed.taskId).status, "cancelled");
    assert.equal(h.engine.get(failed.taskId).taskEntry.watch, undefined);
    assert.equal(failed.residual, undefined);
  }
  {
    const h = makeToolHarness([]);
    h.outcomes.attach = { ok: false, code: "SCHEDULE_CREATE_FAILED", status: 503, error: "host down" };
    h.engine.cancel = (id, options = {}) => {
      h.events.cancels.push({ id, options });
      return { ok: false, code: "cancel_failed", status: 500, error: "rollback failed" };
    };
    const stranded = await h.tool.execute({ goal: "watch things", doneWhen: "new event is handled", schedule: { timing: EVERY } }, h.exec());
    assert.equal(stranded.ok, false);
    assert.equal(stranded.cancelled, false);
    assert.equal(stranded.residual.taskId, stranded.taskId);
    assert.match(stranded.text, /任务载体回滚失败/);
    assert.match(stranded.text, /不要重复交办/);
  }
});

test("cluster_task watch stop: host schedule is deleted before cancel; delete failure blocks cancel", async () => {
  const initial = [makeCampaign("watch-run", {
    taskEntry: {
      version: 1, config: "watch", mode: "auto", schedule: { timing: EVERY }, doneWhen: "d", boundary: {},
      watch: { hostScheduleId: "schedule-7", ownerSessionId: "old-lead", status: "active", timing: EVERY, scheduledAt: "2026-12-23T10:00:00.000Z", removedAt: null },
    },
  })];
  const h = makeToolHarness(initial);
  const noReason = await h.tool.execute({ action: "stop", taskId: "watch-run" }, h.exec("old-lead"));
  assert.equal(noReason.ok, false);
  assert.equal(noReason.code, "cancel_reason_required");
  assert.equal(h.events.detach.length, 0);
  assert.equal(h.events.cancels.length, 0);
  h.outcomes.detach = { ok: false, code: "SCHEDULE_DELETE_FAILED", status: 503, error: "宿主定时任务删除失败：offline" };
  const blocked = await h.tool.execute({ action: "stop", taskId: "watch-run", reason: "scope retired; nothing else remains" }, h.exec("old-lead"));
  assert.equal(blocked.ok, false);
  assert.equal(blocked.code, "SCHEDULE_DELETE_FAILED");
  assert.equal(h.events.detach.length, 1);
  assert.equal(h.events.cancels.length, 0);
  assert.equal(h.engine.get("watch-run").status, "running");
  assert.match(blocked.text, /尚未确认删除/);
  h.outcomes.detach = null;
  const stopped = await h.tool.execute({ action: "stop", taskId: "watch-run", reason: "scope retired; nothing else remains" }, h.exec("old-lead"));
  assert.equal(stopped.ok, true, JSON.stringify(stopped));
  assert.equal(stopped.state, "cancelled");
  assert.equal(stopped.watchStopped, true);
  assert.equal(stopped.scheduleId, "schedule-7");
  assert.deepEqual(h.events.sequence.slice(-2), ["detach", "cancel"]);
  assert.equal(h.events.cancels.length, 1);
  assert.equal(h.events.cancels[0].options.reason, "scope retired; nothing else remains");
  assert.equal(h.engine.get("watch-run").taskEntry.watch.status, "removed");
  assert.match(stopped.text, /宿主值守定时任务 schedule-7 已删除，不再周期唤醒/);
});

test("engine gates: high_risk waits before any runner call; panel approve resumes; project_final waits after verified work", async () => {
  const { dir, cleanup } = withTempDir("ac-schedule-gates-");
  try {
    const runner = makeRunner();
    const { engine } = makeEngine(dir, runner, { modelCatalog: MODEL_CATALOG });
    const started = await engine.startCampaign(baseRequest({
      plan: { units: [{ title: "一", prompt: "读 a" }], verify: true },
      taskEntry: { config: "single", mode: "gated", gates: ["high_risk", "project_final"], doneWhen: "d", boundary: {} },
    }));
    assert.equal(started.ok, true, JSON.stringify(started.errors));
    const id = started.campaign.id;
    let campaign = engine.get(id);
    assert.equal(campaign.status, "awaiting-human");
    assert.equal(campaign.taskEntry.mode, "gated");
    assert.deepEqual(campaign.taskEntry.gates, ["high_risk", "project_final"]);
    assert.equal(runner.calls.length, 0, "high_risk must block before any unit/verifier execution");
    const highRequest = campaign.approvals.find((item) => item.state === "pending");
    assert.equal(highRequest.gate, "high_risk");
    assert.equal(highRequest.action, "gate.high_risk");
    assert.match(campaign.awaitingReason, /high_risk/);
    assert.ok(campaign.reports.some((report) => report.kind === "decision" && report.requestId === highRequest.requestId));
    const notHuman = await engine.approve(id, { actor: toolActor() });
    assert.equal(notHuman.ok, false);
    assert.equal(notHuman.status, 403);
    assert.equal(engine.get(id).status, "awaiting-human");
    assert.equal(runner.calls.length, 0);
    const approved = await engine.approve(id, { actor: panelActor() });
    assert.equal(approved.ok, true, approved.error || approved.code);
    campaign = await settle(engine, id);
    assert.equal(campaign.status, "awaiting-human", JSON.stringify({ status: campaign.status, block: campaign.blockedReason }));
    assert.equal(runner.calls.length > 0, true);
    const finalRequest = campaign.approvals.find((item) => item.state === "pending");
    assert.equal(finalRequest.gate, "project_final");
    assert.equal(finalRequest.action, "gate.project_final");
    assert.match(campaign.awaitingReason, /project_final/);
    assert.equal(campaign.completedAt ?? null, null);
    const againNotHuman = await engine.approve(id, { actor: toolActor() });
    assert.equal(againNotHuman.ok, false);
    assert.equal(againNotHuman.status, 403);
    const finalApproved = await engine.approve(id, { actor: panelActor() });
    assert.equal(finalApproved.ok, true, finalApproved.error || finalApproved.code);
    await waitFor(() => engine.get(id)?.status === "completed", { label: "gated campaign completed after project_final approval" });
    assert.equal(engine.get(id).status, "completed");
  } finally {
    cleanup();
  }
});

test("engine project_final only gates completed outcomes (not blocked verification) and no runner executes early", async () => {
  for (const verifyPass of [true, false]) {
    const { dir, cleanup } = withTempDir("ac-project-final-");
    try {
      const runner = makeRunner({ verifyPass });
      const { engine } = makeEngine(dir, runner, { modelCatalog: MODEL_CATALOG });
      const started = await engine.startCampaign(baseRequest({
        plan: { units: [{ title: "一", prompt: "读 a" }], verify: true },
        taskEntry: { config: "single", mode: "gated", gates: ["project_final"], doneWhen: "d", boundary: {} },
      }));
      assert.equal(started.ok, true, JSON.stringify(started.errors));
      const id = started.campaign.id;
      const campaign = await settle(engine, id);
      if (verifyPass) {
        assert.equal(campaign.status, "awaiting-human");
        assert.ok(campaign.approvals.some((item) => item.state === "pending" && item.gate === "project_final"));
        assert.equal(campaign.completedAt ?? null, null);
      } else {
        assert.equal(campaign.status === "blocked" || campaign.status === "completed", true);
        assert.equal(campaign.approvals.some((item) => item.gate === "project_final"), false, "no final human gate when verification did not complete");
      }
    } finally {
      cleanup();
    }
  }
});

test("engine watch helpers: create arguments, persisted host id, idempotent attach/detach, failures explicit", async () => {
  const { dir, cleanup } = withTempDir("ac-watch-engine-");
  try {
    const { engine } = makeEngine(dir, makeRunner(), { modelCatalog: MODEL_CATALOG });
    const calls = [];
    const entries = new Map();
    let createFailure = false;
    let editResult = null;
    const schedule = {
      async create(request, actor) {
        calls.push({ op: "create", request, actor });
        if (createFailure) throw new Error("schedule service down");
        const entry = { id: "schedule-abc", status: "active", scheduledAt: "2026-12-23T10:00:00.000Z", createdAt: "2026-12-22T10:00:00.000Z" };
        entries.set(entry.id, entry);
        return entry;
      },
      async edit(request, actor) {
        calls.push({ op: "edit", request, actor });
        if (editResult) return editResult;
        if (!entries.has(request.id)) return { id: request.id, code: "schedule_not_found" };
        entries.delete(request.id);
        return { id: request.id, deleted: true };
      },
    };
    engine.ctx = { get: (name) => (name === "schedule" ? schedule : null) };
    const started = await engine.startCampaign(baseRequest({
      plan: { units: [{ title: "一", prompt: "读 a" }], verify: true },
      taskEntry: { config: "watch", mode: "auto", schedule: { timing: EVERY }, doneWhen: "d", boundary: {} },
    }));
    assert.equal(started.ok, true, JSON.stringify(started.errors));
    const id = started.campaign.id;
    assert.equal(engine.get(id).taskEntry.config, "watch");
    assert.equal(engine.get(id).taskEntry.watch, undefined);
    const attached = await engine.attachWatchSchedule(id, { timing: EVERY });
    assert.equal(attached.ok, true, JSON.stringify(attached));
    assert.equal(attached.scheduleId, "schedule-abc");
    const createCall = calls.find((call) => call.op === "create");
    assert.ok(createCall);
    assert.equal(createCall.actor, "sess-root");
    assert.equal(createCall.request.target.kind, "session");
    assert.equal(createCall.request.target.sessionId, "sess-root");
    assert.deepEqual(createCall.request.timing, EVERY);
    assert.ok(createCall.request.title.length > 0 && Array.from(createCall.request.title).length <= 120);
    assert.match(createCall.request.prompt, /cluster_task action=view/);
    assert.match(createCall.request.prompt, /只有确有新事件时/);
    assert.match(createCall.request.prompt, /不要重复创建值守/);
    const campaign = engine.get(id);
    assert.equal(campaign.taskEntry.watch.hostScheduleId, "schedule-abc");
    assert.equal(campaign.taskEntry.watch.status, "active");
    assert.equal(campaign.taskEntry.watch.ownerSessionId, "sess-root");
    assert.ok(engine.ledger(id).some((entry) => entry.kind === "task.watch.scheduled"));
    const replay = await engine.attachWatchSchedule(id, { timing: EVERY });
    assert.equal(replay.ok, true);
    assert.equal(replay.replayed, true);
    assert.equal(calls.filter((call) => call.op === "create").length, 1);
    const detached = await engine.detachWatchSchedule(id, { reason: "scope finished" });
    assert.equal(detached.ok, true);
    assert.equal(detached.deleted, true);
    const editCall = calls.find((call) => call.op === "edit");
    assert.deepEqual(editCall.request, { id: "schedule-abc", action: "delete" });
    assert.equal(editCall.actor, "sess-root");
    assert.equal(engine.get(id).taskEntry.watch.status, "removed");
    assert.ok(engine.get(id).taskEntry.watch.removedAt);
    const replayDetach = await engine.detachWatchSchedule(id, { reason: "again" });
    assert.equal(replayDetach.ok, true);
    assert.equal(replayDetach.alreadyRemoved, true);
    assert.equal(calls.filter((call) => call.op === "edit").length, 1);
    // Host already gone (schedule_not_found) is a successful idempotent detach.
    const second = await engine.startCampaign(baseRequest({
      plan: { units: [{ title: "一", prompt: "读 a" }], verify: true },
      taskEntry: { config: "watch", mode: "auto", schedule: { timing: EVERY }, doneWhen: "d", boundary: {} },
    }));
    assert.equal(second.ok, true);
    const secondId = second.campaign.id;
    const attached2 = await engine.attachWatchSchedule(secondId, { timing: EVERY });
    assert.equal(attached2.ok, true);
    editResult = { id: "schedule-abc", code: "schedule_not_found" };
    const gone = await engine.detachWatchSchedule(secondId, { reason: "already gone" });
    assert.equal(gone.ok, true);
    assert.equal(gone.alreadyGone, true);
    assert.equal(engine.get(secondId).taskEntry.watch.status, "removed");
    editResult = null;
    // Service errors are explicit failures, never claim created/removed.
    createFailure = true;
    const third = await engine.startCampaign(baseRequest({
      plan: { units: [{ title: "一", prompt: "读 a" }], verify: true },
      taskEntry: { config: "watch", mode: "auto", schedule: { timing: EVERY }, doneWhen: "d", boundary: {} },
    }));
    const thirdId = third.campaign.id;
    const createFailed = await engine.attachWatchSchedule(thirdId, { timing: EVERY });
    assert.equal(createFailed.ok, false);
    assert.equal(createFailed.code, "SCHEDULE_CREATE_FAILED");
    assert.equal(engine.get(thirdId).taskEntry.watch, undefined);
    createFailure = false;
    const originalCtx = engine.ctx;
    engine.ctx = { get: () => null };
    const unavailable = await engine.attachWatchSchedule(thirdId);
    assert.equal(unavailable.ok, false);
    assert.equal(unavailable.code, "SCHEDULE_UNAVAILABLE");
    engine.ctx = originalCtx;
    const attached3 = await engine.attachWatchSchedule(thirdId, { timing: EVERY });
    assert.equal(attached3.ok, true);
    engine.ctx = { get: (name) => (name === "schedule" ? { ...schedule, edit: async () => { throw new Error("edit down"); } } : null) };
    const editFailed = await engine.detachWatchSchedule(thirdId, { reason: "stop attempt" });
    assert.equal(editFailed.ok, false);
    assert.equal(editFailed.code, "SCHEDULE_DELETE_FAILED");
    assert.equal(engine.get(thirdId).taskEntry.watch.status, "active", "failed delete must not mark watch removed");
    engine.ctx = { get: (name) => (name === "schedule" ? schedule : null) };
    const retried = await engine.detachWatchSchedule(thirdId, { reason: "stop attempt" });
    assert.equal(retried.ok, true);
  } finally {
    cleanup();
  }
});
