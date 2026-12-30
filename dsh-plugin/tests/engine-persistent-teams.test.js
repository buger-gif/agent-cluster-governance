import test from "node:test";
import assert from "node:assert/strict";
import { appendFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ClusterEngine, persistentTeamAssignmentPrompt } from "../lib/engine.js";
import { TeamRegistry } from "../lib/team.js";
import { defaultValuesCards, valuesCoreBlock } from "../lib/values-core.js";

let testReportSeq = 0;
function appendFinalReport(dir, teamId, assignmentId, text) {
  testReportSeq += 1;
  const at = new Date().toISOString();
  const record = {
    id: `team-report-test-${testReportSeq}`, seq: testReportSeq, at, teamId, assignmentId,
    kind: "completed", text, evidence: [{ kind: "ref", ref: "teams.json", asOf: at }],
    deliveryState: "delivered",
  };
  appendFileSync(join(dir, "team-reports.jsonl"), `${JSON.stringify(record)}\n`, { mode: 0o600 });
}

function snap(sessionId, tokens, text) {
  return {
    text,
    allText: text,
    usage: { input: tokens, output: tokens, cached: 1 },
    usageRaw: {
      known: true, buckets: { uncachedInput: tokens, cacheRead: 1, cacheWrite: 0, output: tokens },
      receiptCount: 1, knownCount: 1, unknownCount: 0,
    },
    usageReceipts: [],
    actualModel: { provider: "test", model: "m" },
    end: { seq: 1, reason: { kind: "completed" } },
  };
}

class FakeTracker {
  constructor() {
    this.usage = 100;
    this.text = "";
    this.seq = 0;
    this.waiters = [];
  }
  mark() { return { seq: this.seq, end: null }; }
  snapshot(sessionId) { return snap(sessionId, this.usage, this.text); }
  waitTurn(sessionId, baseline) {
    if (this.seq > (baseline?.seq || 0)) return Promise.resolve(this.snapshot(sessionId));
    return new Promise((resolve) => this.waiters.push(resolve));
  }
  clearTurnIfIdle() {}
  complete(text, usage) {
    this.seq += 1;
    this.text = text;
    if (usage !== undefined) this.usage = usage;
    const out = this.snapshot("leader-1");
    for (const waiter of this.waiters.splice(0)) waiter(out);
  }
}

test("persistent team: hire roster -> assign -> real usage delta -> resize -> fire recurs on persisted state", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "agent-cluster-persistent-team-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const tracker = new FakeTracker();
  const teams = new TeamRegistry({ maxTeamSize: 8, cancelMember: async () => ({ canceled: true }) });
  const seeded = [];
  const runner = {
    teams,
    tracker,
    leadFollowUpPending: async () => ({ hold: false }),
    seedTeamDescendants: async (sessionId) => { seeded.push(sessionId); return { seeded: true, count: 0 }; },
    reconcileTeamRoster: async () => ({ checked: false }),
  };
  const prompts = [];
  const promptSignals = [];
  const ctx = { get: (name) => name === "sessionController" ? { prompt: async (payload, signal) => { prompts.push(payload); promptSignals.push(signal); return { ok: true }; } } : null };
  const events = [];
  const store = { dir, listCampaigns: () => [], append: (...args) => events.push(args) };
  const engine = new ClusterEngine(ctx, { store, runner, config: {}, logger: () => {} });
  const team = engine.teamRoster.hire({
    workspaceId: "/ws", workspacePath: "/ws", name: "证据组", charter: "核查代码证据", maxWorkers: 2,
    leaderSessionId: "leader-1", leaderName: "证据组长", sponsorSessionId: "project-owner-1", at: engine.isoNow(),
  });
  assert.equal(engine.ensureTeamRuntime(team)?.leadSessionId, "leader-1");
  engine.persistTeamState();

  const assigned = await engine.teamAssign({ teamId: team.id, goal: "核查 diff", doneWhen: "逐条给证据" });
  assert.equal(assigned.ok, true);
  assert.equal(prompts.length, 1);
  assert.deepEqual(seeded, ["leader-1"], "每次常驻团队派活前先收宿主旧后代为对账基线");
  assert.equal(promptSignals[0]?.constructor?.name, "AbortSignal");
  assert.equal(typeof promptSignals[0]?.throwIfAborted, "function", "real host prompt requires an AbortSignal as second argument");
  assert.equal(typeof prompts[0].requestId, "string", "real host prompt requires a client-minted requestId");
  assert.ok(prompts[0].requestId.length > 0);
  assert.equal(prompts[0].mode, "queue", "team assignment enters the leader inbox as a queued prompt");
  assert.match(prompts[0].content[0].text, /核查 diff/);
  assert.match(prompts[0].content[0].text, /cluster_peer_send/);
  assert.match(prompts[0].content[0].text, /report 向招聘你的项目负责人汇报进度/);
  assert.match(prompts[0].content[0].text, /用 subagent 派一次性成员/);
  assert.match(prompts[0].content[0].text, /成员不得再派/);
  assert.ok(!prompts[0].content[0].text.includes(valuesCoreBlock()), "Leader 交办不再拼全员价值观长基线");
  assert.ok(!prompts[0].content[0].text.includes("【共同行为准则 · 全员基线】"), "Leader 交办不再塞价值观基线块");
  assert.ok(!prompts[0].content[0].text.includes("原样转达"), "Leader 交办不再要求手抄/原样转达价值观");
  assert.ok(!prompts[0].content[0].text.includes("每个原生成员 prompt"), "Leader 交办不再写成员 prompt 转达令");
  assert.equal(prompts[0].sessionId, "leader-1", "same persistent leader session gets the next assignment");
  assert.equal(engine.teamRoster.get(team.id).assignments[0].state, "running");

  appendFinalReport(dir, team.id, engine.teamRoster.get(team.id).assignments[0].id, "结论：有一处缺口，附文件行号证据。");
  tracker.complete("结论：有一处缺口，附文件行号证据。", 130);
  await waitFor(() => engine.teamRoster.get(team.id).assignments[0].state === "completed");
  let after = engine.teamRoster.get(team.id);
  assert.equal(after.assignments[0].state, "completed");
  assert.deepEqual(after.assignments[0].usage, { input: 30, output: 30, cached: 0, known: true });
  assert.equal(after.usage.input, 30);
  assert.equal(after.usage.known, true);
  assert.match(after.assignments[0].summary, /有一处缺口/);

  const custom = defaultValuesCards();
  custom[0].name = "实事求证";
  custom[0].core = "证据完备再下结论";
  custom[0].behaviors = ["先列回读证据，再给结论"];
  custom[0].counter = "先下结论再补依据";
  const valuesSaved = engine.saveValues({ items: custom });
  assert.equal(valuesSaved.ok, true);
  const second = await engine.teamAssign({ teamId: team.id, goal: "复核修复", doneWhen: "复验通过" });
  assert.equal(second.ok, true);
  assert.equal(prompts.length, 2);
  assert.equal(prompts[1].sessionId, "leader-1");
  assert.notEqual(prompts[1].requestId, prompts[0].requestId, "each team assignment prompt has its own request identity");
  assert.ok(!prompts[1].content[0].text.includes(valuesCoreBlock(custom)), "新交办不再拼自定义六卡长基线");
  assert.ok(!prompts[1].content[0].text.includes("实事求证"), "自定义价值观改走 prompt.context，不进入交办正文");
  assert.match(prompts[1].content[0].text, /复核修复/);
  assert.equal(prompts[0].content[0].text.includes("实事求证"), false, "已发出的旧交办不回溯改写");
  appendFinalReport(dir, team.id, engine.teamRoster.get(team.id).assignments[1].id, "复验通过。");
  tracker.complete("复验通过。", 150);
  await waitFor(() => engine.teamRoster.get(team.id).assignments[1].state === "completed");
  after = engine.teamRoster.get(team.id);
  assert.equal(after.assignments[0].state, "completed", "old assignment preserved through next cycle");
  assert.equal(after.usage.input, 50);

  const resized = engine.teamResize({ teamId: team.id, maxWorkers: 4 });
  assert.equal(resized.ok, true);
  assert.equal(resized.team.maxWorkers, 4);
  assert.equal(teams.peek("leader-1").teamSize, 4);
  assert.equal(teams.peek("leader-1").status, "open");

  const fired = engine.teamFire({ teamId: team.id, reason: "工作结束，转交其它组" });
  assert.equal(fired.ok, true);
  assert.equal(fired.retiredNow, true);
  assert.equal(engine.teamRoster.get(team.id).status, "retired");
  assert.equal(engine.teamRoster.list().length, 1, "retired team kept as history");

  const saved = JSON.parse((await import("node:fs")).readFileSync(join(dir, "teams.json"), "utf8"));
  assert.equal(saved.teams[0].status, "retired");
  assert.ok(events.some(([kind]) => kind === "team.hired" || kind === "team.assignment_started" || kind === "team.assignment_completed" || kind === "team.retired"));
});

async function waitFor(fn, timeout = 2000) {
  const start = Date.now();
  for (;;) {
    if (await fn()) return;
    if (Date.now() - start > timeout) throw new Error("waitFor timeout");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

test("firing a busy team enters draining; assignment settles first, then runtime retires without killing workers", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "agent-cluster-persistent-team-drain-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const tracker = new FakeTracker();
  const teams = new TeamRegistry({ maxTeamSize: 8, cancelMember: async () => ({ canceled: true }) });
  const runner = { teams, tracker, leadFollowUpPending: async () => ({ hold: false }), reconcileTeamRoster: async () => ({ checked: false }) };
  const ctx = { get: () => ({ prompt: async () => ({ ok: true }) }) };
  const engine = new ClusterEngine(ctx, { store: { dir, listCampaigns: () => [], append: () => {} }, runner, config: {}, logger: () => {} });
  const team = engine.teamRoster.hire({ workspaceId: "/ws", name: "在飞组", charter: "正在核查", maxWorkers: 2, leaderSessionId: "leader-drain" });
  engine.ensureTeamRuntime(team);
  engine.persistTeamState();

  const assigned = await engine.teamAssign({ teamId: team.id, goal: "核查长测试", doneWhen: "给全证据" });
  assert.equal(assigned.ok, true);
  const firing = engine.teamFire({ teamId: team.id, reason: "并组交接" });
  assert.equal(firing.ok, true);
  assert.equal(firing.retiredNow, false);
  assert.equal(engine.teamRoster.get(team.id).status, "draining");
  assert.equal(engine.teamRoster.get(team.id).assignments[0].state, "running", "fire must not mark in-flight work done");
  assert.equal(teams.peek("leader-drain").status, "open", "leader keeps team status until its worker settles");

  appendFinalReport(dir, team.id, engine.teamRoster.get(team.id).assignments[0].id, "本单证据已齐。");
  tracker.complete("本单证据已齐。", 180);
  await waitFor(() => engine.teamRoster.get(team.id).status === "retired");
  const after = engine.teamRoster.get(team.id);
  assert.equal(after.assignments[0].state, "completed");
  assert.equal(after.retireReason, "并组交接");
  assert.equal(after.assignments[0].usage.input, 80);
  assert.equal(teams.peek("leader-drain").status, "closed");
  const rejected = await engine.teamAssign({ teamId: team.id, goal: "不应再派", doneWhen: "never" });
  assert.equal(rejected.ok, false);
  assert.equal(rejected.code, "team_not_active");
});

test("reload fails an in-flight assignment as runtime_restarted, never completed, then rehydrates active team runtime", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "agent-cluster-persistent-team-reload-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const teams = new TeamRegistry({ maxTeamSize: 8, cancelMember: async () => ({ canceled: true }) });
  const engine = new ClusterEngine({ get: () => null }, { store: { dir, listCampaigns: () => [], append: () => {} }, runner: { teams }, config: {}, logger: () => {} });
  const team = engine.teamRoster.hire({ workspaceId: "/ws", name: "恢复组", charter: "重启验证", maxWorkers: 2, leaderSessionId: "leader-reload" });
  engine.teamRoster.beginAssignment({ teamId: team.id, goal: "半途", doneWhen: "证据" });
  engine.persistTeamState();

  const secondTeams = new TeamRegistry({ maxTeamSize: 8, cancelMember: async () => ({ canceled: true }) });
  const second = new ClusterEngine({ get: () => null }, { store: { dir, listCampaigns: () => [], append: () => {} }, runner: { teams: secondTeams }, config: {}, logger: () => {} });
  const loaded = second.loadTeamState();
  assert.equal(loaded.loaded, true);
  assert.equal(loaded.interrupted, 1);
  const restored = second.teamRoster.get(team.id);
  assert.equal(restored.assignments[0].state, "failed");
  assert.equal(restored.assignments[0].stopReason, "runtime_restarted");
  assert.match(restored.assignments[0].summary, /不宣称完成/);
  assert.equal(restored.status, "active");
  assert.equal(restored.usage.known, false, "restart recovery marks accumulated usage unknown, not clean zero");
  assert.ok(secondTeams.peek("leader-reload"), "active team leader re-registered for next assignment");
  assert.equal(secondTeams.peek("leader-reload").teamSize, 2);
});

test("hot reload dispose：旧 watcher 的迟到回执不得把已记 runtime_restarted 的交办改回 completed", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "agent-cluster-persistent-team-hot-reload-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const tracker = new FakeTracker();
  const teams = new TeamRegistry({ maxTeamSize: 8, cancelMember: async () => ({ canceled: true }) });
  const firstEvents = [];
  const first = new ClusterEngine({ get: () => ({ prompt: async () => ({ ok: true }) }) }, {
    store: { dir, listCampaigns: () => [], append: (...args) => firstEvents.push(args) },
    runner: { teams, tracker, leadFollowUpPending: async () => ({ hold: false }), reconcileTeamRoster: async () => ({ checked: false }) },
    config: {}, logger: () => {},
  });
  const team = first.teamRoster.hire({ workspaceId: "/ws", name: "热重载组", charter: "重启验证", maxWorkers: 1, leaderSessionId: "leader-hot-reload" });
  first.ensureTeamRuntime(team);
  const started = await first.teamAssign({ teamId: team.id, goal: "半途热重载", doneWhen: "旧 watcher 不得复活" });
  assert.equal(started.ok, true);
  assert.equal(first.teamRoster.get(team.id).assignments[0].state, "running");

  first.dispose();
  const secondEvents = [];
  const second = new ClusterEngine({ get: () => null }, {
    store: { dir, listCampaigns: () => [], append: (...args) => secondEvents.push(args) },
    runner: { teams: new TeamRegistry({ maxTeamSize: 8, cancelMember: async () => ({ canceled: true }) }), tracker: new FakeTracker() },
    config: {}, logger: () => {},
  });
  const loaded = second.loadTeamState();
  assert.equal(loaded.interrupted, 1);
  assert.equal(second.teamRoster.get(team.id).assignments[0].stopReason, "runtime_restarted");

  // 旧 tracker 在 dispose 之后终于给出迟到 completed 回执；旧 watcher 不得再落盘。
  tracker.complete("迟到回执：这本应不能覆盖 runtime_restarted", 999);
  await new Promise((resolve) => setTimeout(resolve, 30));
  const after = second.teamRoster.get(team.id);
  assert.equal(after.assignments[0].state, "failed");
  assert.equal(after.assignments[0].stopReason, "runtime_restarted");
  assert.ok(!secondEvents.some(([kind]) => kind === "team.assignment_completed"), "新实例账本不得出现被旧 watcher 写的 completed");
  const onDisk = JSON.parse(readFileSync(join(dir, "teams.json"), "utf8"));
  assert.equal(onDisk.teams[0].assignments[0].state, "failed");
  assert.equal(onDisk.teams[0].assignments[0].stopReason, "runtime_restarted");
  second.dispose();
});

test("hot reload hydrate：给未退役团队登记宿主历史后代基线，已退役团队不读", async () => {
  const dir = mkdtempSync(join(tmpdir(), "agent-cluster-persistent-team-hydrate-"));
  const seeded = [];
  const teams = new TeamRegistry({ maxTeamSize: 8, cancelMember: async () => ({ canceled: true }) });
  const engine = new ClusterEngine({ get: () => null }, {
    store: { dir, listCampaigns: () => [], append: () => {} },
    runner: {
      teams, tracker: new FakeTracker(),
      seedTeamDescendants: async (sessionId) => { seeded.push(sessionId); return { seeded: true, count: 2 }; },
    },
    config: {}, logger: () => {},
  });
  try {
    const active = engine.teamRoster.hire({ workspaceId: "/ws", name: "待派活组", charter: "核查", maxWorkers: 1, leaderSessionId: "leader-active" });
    const retired = engine.teamRoster.hire({ workspaceId: "/ws", name: "已撤组", charter: "核查", maxWorkers: 1, leaderSessionId: "leader-retired" });
    engine.teamRoster.fire({ teamId: retired.id, reason: "历史组撤岗", at: engine.isoNow() });
    assert.deepEqual(await engine.seedHydratedTeamDescendants(), { seeded: 1, failed: 0 });
    assert.deepEqual(seeded, [active.leader.sessionId], "只对未退役团队重建宿主后代基线");
    assert.deepEqual(engine.teamRoster.get(retired.id).status, "retired");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("follow-up cap fails honestly instead of completing while workers are still pending", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "agent-cluster-team-followup-limit-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const teams = new TeamRegistry({ maxTeamSize: 8, cancelMember: async () => ({ canceled: true }) });
  let holds = 0;
  let seq = 0;
  const tracker = {
    mark: () => ({ seq: 0, end: null }),
    waitTurn: async () => ({ end: { seq: ++seq, reason: { kind: "completed" } } }),
    clearTurnIfIdle: () => {},
    snapshot: () => snap("leader-followup", 100, "Leader 先行回复，但 worker 尚未回来。"),
  };
  const runner = {
    teams, tracker,
    leadFollowUpPending: async () => { holds += 1; return { hold: true }; },
    reconcileTeamRoster: async () => ({ checked: false }),
  };
  const engine = new ClusterEngine({ get: () => ({ prompt: async () => ({ ok: true }) }) }, {
    store: { dir, listCampaigns: () => [], append: () => {} }, runner, config: {}, logger: () => {},
  });
  const team = engine.teamRoster.hire({ workspaceId: "/ws", name: "未完组", charter: "核查", maxWorkers: 2, leaderSessionId: "leader-followup" });
  engine.ensureTeamRuntime(team);
  const started = await engine.teamAssign({ teamId: team.id, goal: "追等成员", doneWhen: "worker 证据回来" });
  assert.equal(started.ok, true);
  await waitFor(() => engine.teamRoster.get(team.id).assignments[0].state !== "running");
  const finished = engine.teamRoster.get(team.id).assignments[0];
  assert.equal(finished.state, "failed");
  assert.equal(finished.stopReason, "turn_follow_up_limit");
  assert.equal(holds, 9, "eight bounded waits plus the final no-wait hold check");
});

test("a follow-up that clears after one held round still completes normally", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "agent-cluster-team-followup-clear-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const teams = new TeamRegistry({ maxTeamSize: 8, cancelMember: async () => ({ canceled: true }) });
  let holds = 0;
  let seq = 0;
  let waits = 0;
  let releaseSecondTurn;
  const secondTurnGate = new Promise((resolve) => { releaseSecondTurn = resolve; });
  const tracker = {
    mark: () => ({ seq: 0, end: null }),
    waitTurn: async () => {
      waits += 1;
      if (waits >= 2) await secondTurnGate;
      return { end: { seq: ++seq, reason: { kind: "completed" } } };
    },
    clearTurnIfIdle: () => {},
    snapshot: () => snap("leader-followup-clear", 100, "成员已回来，正常收口。"),
  };
  const runner = {
    teams, tracker,
    leadFollowUpPending: async () => { holds += 1; return { hold: holds === 1 }; },
    reconcileTeamRoster: async () => ({ checked: false }),
  };
  const engine = new ClusterEngine({ get: () => ({ prompt: async () => ({ ok: true }) }) }, {
    store: { dir, listCampaigns: () => [], append: () => {} }, runner, config: {}, logger: () => {},
  });
  const team = engine.teamRoster.hire({ workspaceId: "/ws", name: "已收口组", charter: "核查", maxWorkers: 2, leaderSessionId: "leader-followup-clear" });
  engine.ensureTeamRuntime(team);
  const started = await engine.teamAssign({ teamId: team.id, goal: "追等一次后回来", doneWhen: "成员证据回来" });
  assert.equal(started.ok, true);
  await waitFor(() => holds === 1);
  appendFinalReport(dir, team.id, engine.teamRoster.get(team.id).assignments[0].id, "成员已回来，正常收口。");
  releaseSecondTurn();
  await waitFor(() => engine.teamRoster.get(team.id).assignments[0].state !== "running");
  const finished = engine.teamRoster.get(team.id).assignments[0];
  assert.equal(finished.state, "completed");
  assert.equal(finished.stopReason, null);
  assert.equal(holds, 2);
});

test("prompt failure records unknown usage and failed assignment without claiming completed", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "agent-cluster-team-prompt-fail-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const tracker = new FakeTracker();
  const teams = new TeamRegistry({ maxTeamSize: 8, cancelMember: async () => ({ canceled: true }) });
  const events = [];
  const engine = new ClusterEngine({ get: () => ({ prompt: async () => { throw new Error("host prompt unavailable"); } }) }, {
    store: { dir, listCampaigns: () => [], append: (...args) => events.push(args) },
    runner: { teams, tracker, leadFollowUpPending: async () => ({ hold: false }), reconcileTeamRoster: async () => ({}) },
    config: {}, logger: () => {},
  });
  const team = engine.teamRoster.hire({ workspaceId: "/ws", name: "发不出去组", charter: "核查", maxWorkers: 2, leaderSessionId: "leader-fail" });
  engine.ensureTeamRuntime(team);
  const result = await engine.teamAssign({ teamId: team.id, goal: "应失败", doneWhen: "无" });
  assert.equal(result.ok, false);
  assert.equal(result.code, "team_prompt_failed");
  const stored = engine.teamRoster.get(team.id);
  assert.equal(stored.assignments[0].state, "failed");
  assert.equal(stored.assignments[0].usage.known, false);
  assert.equal(stored.usage.known, false);
  assert.ok(events.some(([kind, , payload]) => kind === "team.assignment_failed" && payload.stopReason === "prompt_failed"));
  assert.ok(!events.some(([kind]) => kind === "team.assignment_completed" || kind === "team.assignment_started"));
});

test("corrupt teams.json freezes all team mutations and is not overwritten as an empty roster", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "agent-cluster-team-corrupt-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const corrupt = '{"version":1,"teams":[';
  writeFileSync(join(dir, "teams.json"), corrupt, "utf8");
  let created = 0;
  const engine = new ClusterEngine({ get: (name) => name === "sessionController" ? { create: async () => { created += 1; return { sessionId: "x" }; } } : null }, {
    store: { dir, listCampaigns: () => [], append: () => {} },
    runner: { teams: new TeamRegistry({ maxTeamSize: 8, cancelMember: async () => ({}) }), tracker: new FakeTracker() },
    config: {}, logger: () => {},
  });
  const loaded = engine.loadTeamState();
  assert.equal(loaded.loaded, false);
  assert.equal(engine.persistTeamState(), false);
  assert.equal(readFileSync(join(dir, "teams.json"), "utf8"), corrupt);
  const hired = await engine.teamHire({ workspaceId: "/ws", name: "不该建", charter: "冻结", maxWorkers: 1 });
  assert.equal(hired.code, "team_state_invalid");
  assert.equal(created, 0, "no host session is created while state is corrupt");
  for (const result of [
    engine.teamResize({ teamId: "team_x", maxWorkers: 2 }),
    engine.teamFire({ teamId: "team_x", reason: "x" }),
    await engine.teamAssign({ teamId: "team_x", goal: "x", doneWhen: "x" }),
  ]) assert.equal(result.code, "team_state_invalid");
  assert.equal(readFileSync(join(dir, "teams.json"), "utf8"), corrupt);
});

test("settlement write failure leaves assignment running and appends no completed event", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "agent-cluster-team-settle-write-fail-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const tracker = new FakeTracker();
  const teams = new TeamRegistry({ maxTeamSize: 8, cancelMember: async () => ({ canceled: true }) });
  const events = [];
  const logs = [];
  const engine = new ClusterEngine({ get: () => ({ prompt: async () => ({ ok: true }) }) }, {
    store: { dir, listCampaigns: () => [], append: (...args) => events.push(args) },
    runner: { teams, tracker, leadFollowUpPending: async () => ({ hold: false }), reconcileTeamRoster: async () => ({}) },
    config: {}, logger: (line) => logs.push(line),
  });
  const team = engine.teamRoster.hire({ workspaceId: "/ws", name: "落盘失败组", charter: "核查", maxWorkers: 2, leaderSessionId: "leader-writefail" });
  engine.ensureTeamRuntime(team);
  const originalPersist = engine.persistTeamState.bind(engine);
  let failNext = false;
  engine.persistTeamState = () => failNext ? false : originalPersist();
  const started = await engine.teamAssign({ teamId: team.id, goal: "结算", doneWhen: "证据" });
  assert.equal(started.ok, true);
  failNext = true;
  tracker.complete("结果回来但未能落盘", 150);
  await waitFor(() => logs.some((line) => line.includes("settlement persistence failed")));
  assert.equal(engine.teamRoster.get(team.id).assignments[0].state, "running");
  assert.ok(!events.some(([kind]) => kind === "team.assignment_completed"));
  const onDisk = JSON.parse(readFileSync(join(dir, "teams.json"), "utf8"));
  assert.equal(onDisk.teams[0].assignments[0].state, "running");
});

test("teamAssign enforces workerLimit; unenforceable writeScope/maxTokens/deadlineAt fail closed; over-max is rejected", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "agent-cluster-team-boundary-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const tracker = new FakeTracker();
  const teams = new TeamRegistry({ maxTeamSize: 8, cancelMember: async () => ({ canceled: true }) });
  const runner = { teams, tracker, leadFollowUpPending: async () => ({ hold: false }), reconcileTeamRoster: async () => ({ checked: false }) };
  const prompts = [];
  const ctx = { get: (name) => name === "sessionController" ? { prompt: async (payload) => { prompts.push(payload); return { ok: true }; } } : null };
  const store = { dir, listCampaigns: () => [], append: () => {} };
  const engine = new ClusterEngine(ctx, { store, runner, config: {}, logger: () => {} });
  try {
    const team = engine.teamRoster.hire({
      workspaceId: "/ws", workspacePath: "/ws", name: "受限组", charter: "小范围实证", maxWorkers: 2,
      leaderSessionId: "leader-1", leaderName: "组长", sponsorSessionId: "project-owner-1", at: engine.isoNow(),
    });
    assert.equal(engine.ensureTeamRuntime(team)?.leadSessionId, "leader-1");
    engine.persistTeamState();
    const unsupported = await engine.teamAssign({
      teamId: team.id, goal: "只由组长自证", doneWhen: "附证据", actor: null,
      boundary: { writeScope: ["src/"], maxTokens: 500, workerLimit: 0 },
    });
    assert.equal(unsupported.ok, false, JSON.stringify(unsupported));
    assert.equal(unsupported.code, "TEAM_BOUNDARY_UNENFORCEABLE");
    assert.equal(unsupported.status, 422);
    assert.equal(unsupported.field, "boundary.writeScope");
    assert.match(unsupported.nextAction.text, /只保留 workerLimit/);
    assert.equal(prompts.length, 0, "不能被真实强制的边界不得先发出提示词再假装已执行");
    assert.equal(engine.teamRoster.get(team.id).assignments.length, 0);
    const assigned = await engine.teamAssign({
      teamId: team.id, goal: "只由组长自证", doneWhen: "附证据", actor: null,
      boundary: { workerLimit: 0 },
    });
    assert.equal(assigned.ok, true, JSON.stringify(assigned));
    const stored = engine.teamRoster.get(team.id).assignments.at(-1);
    assert.deepEqual(stored.boundary, { workerLimit: 0 });
    assert.equal(teams.peek("leader-1")?.workerLimit, 0);
    assert.equal(teams.peek("leader-1")?.capacityWeight, 1);
    assert.match(prompts[0].content[0].text, /workerLimit=0/);
    // A later round may not exceed the team's long-term maxWorkers; rejected before touching runtime.
    const tooWide = await engine.teamAssign({
      teamId: team.id, goal: "超额", doneWhen: "不应被派", boundary: { workerLimit: 3 }, actor: null,
    });
    assert.equal(tooWide.ok, false);
    assert.equal(tooWide.code, "team_invalid");
    assert.equal(tooWide.status, 422);
    assert.equal(tooWide.field, "boundary.workerLimit");
    assert.equal(prompts.length, 1);
    engine.dispose?.();
  } finally {
    try { engine.dispose?.(); } catch {}
  }
});

test("persistentTeamAssignmentPrompt carries current goal/doneWhen/boundary rules only; values baseline and onward-transmission orders are gone", () => {
  const team = { name: "证据组", charter: "核查代码证据", maxWorkers: 2 };
  const assignment = { goal: "核查 diff", doneWhen: "逐条给证据", boundary: { workerLimit: 1 } };
  const defaultPrompt = persistentTeamAssignmentPrompt(team, assignment);
  assert.ok(!defaultPrompt.includes(valuesCoreBlock()), "未传自定义值也不再拼内置全员基线");
  assert.ok(!defaultPrompt.includes("【共同行为准则 · 全员基线】"), "不再塞价值观基线块");
  assert.ok(!defaultPrompt.includes("原样转达"), "不再要求原样转达价值观");
  assert.ok(!defaultPrompt.includes("每个原生成员 prompt"), "不再要求成员 prompt 转达令");
  for (const phrase of [
    "你是常驻团队「证据组」的 Leader", "团队职责：核查代码证据",
    "本次交办：", "目标：核查 diff", "验收标准（doneWhen）：逐条给证据",
    "本轮最多 1 名在飞成员", "用 subagent 派一次性成员",
    "cluster_task action=next", "action=complete",
    "report 向招聘你的项目负责人汇报进度",
    "汇报不等于关闭或验收，终局以插件终态回执为准",
    "缺合格 completed 报告最多补催 2 次，仍缺按 failed/final_report_missing 收口",
    "成员产出由你逐项核验",
    "成员交付不等于独立验收",
    "最终接受只归真人或明确关口",
  ]) assert.ok(defaultPrompt.includes(phrase), "Leader 交办缺少当前执行规则：" + phrase);
  assert.doesNotMatch(defaultPrompt, /(?<!\d)20\d{2}-\d{2}-\d{2}(?!\d)/, "交办正文不写日期流水");
  assert.doesNotMatch(defaultPrompt, /\bW\d+\b/, "交办正文不写工单号");
  assert.doesNotMatch(defaultPrompt, /(?:^|[\s（(])(?:lib|web|tests)\/[A-Za-z0-9_./-]+/, "交办正文不写内部代码路径");
  assert.doesNotMatch(defaultPrompt, /热载|hotload|hot reload|热重载/i, "交办正文不写热加载/发布流水");

  const custom = defaultValuesCards();
  custom[2].name = "主动补位";
  custom[2].core = "授权内到可验证结果";
  custom[2].behaviors = ["带方案推进到下一断点"];
  custom[2].counter = "等指令才动";
  const customPrompt = persistentTeamAssignmentPrompt(team, assignment, custom);
  assert.ok(!customPrompt.includes(valuesCoreBlock(custom)), "传入自定义价值观也不拼进交办正文");
  assert.ok(!customPrompt.includes("主动补位"), "自定义价值观走 prompt.context 角色短句，不进入交办");
  assert.equal(customPrompt, defaultPrompt, "交办正文不再随价值观卡片变化，价值观只由角色上下文注入");
});
