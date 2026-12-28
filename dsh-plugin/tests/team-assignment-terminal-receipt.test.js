import test from "node:test";
import assert from "node:assert/strict";
import { appendFileSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ClusterEngine } from "../lib/engine.js";
import { TeamRegistry } from "../lib/team.js";
import { buildTeamReportMessage, createTeamReportTools } from "../lib/team-report.js";
import {
  buildTeamAssignmentReceiptMessage, formatTeamReportEvidencePointer,
  readTeamAssignmentReceiptJournal, teamAssignmentReceiptId,
} from "../lib/team-assignment-receipts.js";

let reportSeq = 0;
function appendFinalReport(dir, teamId, assignmentId, text, evidence = ["src/evidence.txt:1"]) {
  reportSeq += 1;
  const at = new Date().toISOString();
  appendFileSync(join(dir, "team-reports.jsonl"), `${JSON.stringify({
    id: `team-report-receipt-test-${reportSeq}`, seq: reportSeq, at, teamId, assignmentId,
    kind: "completed", text, evidence, deliveryState: "delivered",
  })}\n`, { mode: 0o600 });
}

function snap(sessionId, tokens, text) {
  return {
    text, allText: text,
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
  snapshot(sessionId) {
    const current = snap(sessionId, this.usage, this.text);
    current.end = { ...current.end, seq: this.seq };
    return current;
  }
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

async function waitFor(fn, timeout = 2000) {
  const start = Date.now();
  for (;;) {
    if (await fn()) return;
    if (Date.now() - start > timeout) throw new Error("waitFor timeout");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

function harness({
  dir = mkdtempSync(join(tmpdir(), "ac-team-terminal-receipt-")),
  sponsorSessionId = "owner-1",
  withAgent = true,
  leadFollowUp = async () => ({ hold: false }),
  sessionPrompt = async () => ({ ok: true }),
  config = {},
} = {}) {
  const tracker = new FakeTracker();
  const teams = new TeamRegistry({ maxTeamSize: 8, cancelMember: async () => ({ canceled: true }) });
  const events = [];
  const receipts = [];
  const agents = new Map();
  const addAgent = (sessionId) => {
    agents.set(sessionId, {
      status: "active",
      steer: async (payload) => { receipts.push({ sessionId, payload }); return { ok: true }; },
    });
  };
  if (withAgent && sponsorSessionId) addAgent(sponsorSessionId);
  const ctx = {
    get(name) {
      if (name === "agents") return { get: (sessionId) => agents.get(sessionId) };
      if (name === "sessionController") return { prompt: sessionPrompt };
      return null;
    },
  };
  const engine = new ClusterEngine(ctx, {
    store: { dir, listCampaigns: () => [], append: (...args) => events.push(args) },
    runner: {
      teams, tracker, leadFollowUpPending: leadFollowUp,
      seedTeamDescendants: async () => ({ seeded: false, count: 0 }),
      reconcileTeamRoster: async () => ({ checked: false }),
    },
    config, logger: () => {},
  });
  const team = engine.teamRoster.hire({
    workspaceId: "/ws", workspacePath: "/ws", name: "终态回执组", charter: "核查终态报告",
    maxWorkers: 2, leaderSessionId: "leader-1", sponsorSessionId, at: engine.isoNow(),
  });
  engine.ensureTeamRuntime(team);
  engine.persistTeamState();
  return { dir, tracker, teams, events, receipts, agents, addAgent, engine, team };
}

test("缺合格终局报告：completed 回合记 failed/final_report_missing，并自动向 sponsor 投递终态回执", async (t) => {
  const h = harness();
  t.after(() => rmSync(h.dir, { recursive: true, force: true }));
  const started = await h.engine.teamAssign({ teamId: h.team.id, goal: "核查终态", doneWhen: "有证据" });
  assert.equal(started.ok, true);
  h.tracker.complete("Leader 只在文字里说交办已关闭，但没有走 completed 报告。", 130);
  await waitFor(() => h.engine.teamRoster.get(h.team.id).assignments[0].state !== "running");
  const assignment = h.engine.teamRoster.get(h.team.id).assignments[0];
  assert.equal(assignment.state, "failed");
  assert.equal(assignment.stopReason, "final_report_missing");
  assert.ok(assignment.summary.trim().length > 0);
  assert.equal(assignment.closeout.phase, "settled");
  assert.equal(assignment.closeout.settledState, "failed");
  assert.equal(assignment.closeout.reportId, null);
  assert.ok(["pending", "delivered"].includes(assignment.closeout.receipt.deliveryState));

  await waitFor(() => h.engine.teamRoster.get(h.team.id).assignments[0].closeout.receipt.deliveryState === "delivered");
  await waitFor(() => h.receipts.length === 1);
  const message = h.receipts[0];
  assert.equal(message.sessionId, "owner-1");
  assert.equal(message.payload.id, teamAssignmentReceiptId(h.team.id, assignment.id));
  assert.equal(message.payload.source.kind, "plugin-team-assignment-receipt");
  const text = message.payload.content.map((part) => part.text || "").join("\n");
  assert.match(text, /非验收\/非人类授权/);
  assert.match(text, new RegExp(`assignmentId: ${assignment.id}`));
  assert.match(text, /state: failed/);
  assert.match(text, /stopReason: final_report_missing/);
  assert.match(text, /reportId: \(none/);
  assert.match(text, /evidence: 0/);
  assert.match(text, new RegExp(`endedAt: ${assignment.endedAt}`));
  assert.ok(!h.events.some(([kind]) => kind === "team.assignment_completed"), "缺终局报告不得记 completed 事件");

  const journal = readTeamAssignmentReceiptJournal(join(h.dir, "team-assignment-receipts.jsonl"));
  assert.equal(journal.length, 1);
  assert.equal(journal[0].deliveryState, "delivered");
  assert.equal(journal[0].reportId, null);
  const deliveredCount = h.receipts.length;
  await h.engine.retryTeamAssignmentReceipts();
  assert.equal(h.receipts.length, deliveredCount, "已 delivered 的回执不得重复 steer");
});

test("缺报告补催：回合正常结束但缺合格报告时向 Leader 补催；补交后正常收口并带 reportReminders", async (t) => {
  const h = harness();
  t.after(() => rmSync(h.dir, { recursive: true, force: true }));
  h.addAgent("leader-1");
  const started = await h.engine.teamAssign({ teamId: h.team.id, goal: "缺报告后补交", doneWhen: "有证据" });
  assert.equal(started.ok, true);
  const assignmentId = h.engine.teamRoster.get(h.team.id).assignments[0].id;
  h.tracker.complete("第一回合正常结束，但只写了普通文字。", 130);
  await waitFor(() => h.receipts.some((item) => item.payload.source?.kind === "plugin-team-report-reminder"));
  const reminders = h.receipts.filter((item) => item.payload.source?.kind === "plugin-team-report-reminder");
  assert.equal(reminders.length, 1);
  assert.equal(reminders[0].sessionId, "leader-1");
  assert.equal(reminders[0].payload.id, `team-report-reminder:${h.team.id}:${assignmentId}:1`);
  assert.equal(reminders[0].payload.source.reminder, 1);
  assert.match(reminders[0].payload.content.map((part) => part.text || "").join("\n"), /action=report.*kind=completed/);
  assert.equal(h.engine.teamRoster.get(h.team.id).assignments[0].state, "running", "补催不关闭交办");
  assert.equal(h.engine.teamRoster.get(h.team.id).assignments[0].closeout.reportReminders, 1);
  assert.equal(h.engine.teamRoster.get(h.team.id).assignments[0].closeout.phase, "waiting_final_report");

  appendFinalReport(h.dir, h.team.id, assignmentId, "补交合格终局报告。", ["out/evidence.json:1"]);
  h.tracker.complete("已补交合格终局报告。", 140);
  await waitFor(() => h.engine.teamRoster.get(h.team.id).assignments[0].state === "completed");
  const assignment = h.engine.teamRoster.get(h.team.id).assignments[0];
  assert.equal(assignment.closeout.reportReminders, 1);
  assert.equal(assignment.closeout.receipt.reportReminders, 1);
  await waitFor(() => assignment.closeout.receipt.deliveryState === "delivered");
  assert.equal(h.receipts.filter((item) => item.payload.source?.kind === "plugin-team-report-reminder").length, 1,
    "补交报告后不得再补催");
  const terminal = h.receipts.find((item) => item.payload.source?.kind === "plugin-team-assignment-receipt");
  assert.ok(terminal);
  assert.match(terminal.payload.content.map((part) => part.text || "").join("\n"), /reportReminders: 1/);
  assert.equal(readTeamAssignmentReceiptJournal(join(h.dir, "team-assignment-receipts.jsonl"))[0].reportReminders, 1);
});

test("缺报告补催最多 2 次：仍无合格报告按 failed/final_report_missing 收口", async (t) => {
  const h = harness();
  t.after(() => rmSync(h.dir, { recursive: true, force: true }));
  h.addAgent("leader-1");
  const started = await h.engine.teamAssign({ teamId: h.team.id, goal: "两次补催仍缺报告", doneWhen: "有证据" });
  assert.equal(started.ok, true);
  h.tracker.complete("第一回合无报告。", 130);
  await waitFor(() => h.receipts.filter((item) => item.payload.source?.kind === "plugin-team-report-reminder").length === 1);
  h.tracker.complete("第二回合仍无报告。", 140);
  await waitFor(() => h.receipts.filter((item) => item.payload.source?.kind === "plugin-team-report-reminder").length === 2);
  h.tracker.complete("第三回合仍无报告。", 150);
  await waitFor(() => h.engine.teamRoster.get(h.team.id).assignments[0].state !== "running");
  const assignment = h.engine.teamRoster.get(h.team.id).assignments[0];
  assert.equal(assignment.state, "failed");
  assert.equal(assignment.stopReason, "final_report_missing");
  assert.equal(assignment.closeout.reportReminders, 2);
  await waitFor(() => assignment.closeout.receipt.deliveryState === "delivered");
  assert.equal(h.receipts.filter((item) => item.payload.source?.kind === "plugin-team-report-reminder").length, 2);
  const terminal = h.receipts.find((item) => item.payload.source?.kind === "plugin-team-assignment-receipt");
  assert.ok(terminal);
  assert.match(terminal.payload.content.map((part) => part.text || "").join("\n"), /reportReminders: 2/);
});

test("团队治理违规仅作审计：不补催、结算时持久化安全字段，后续交办照常推进并正常终态", async (t) => {
  const h = harness({ leadFollowUp: async () => ({ hold: true, reason: "lead_pending_input" }) });
  t.after(() => rmSync(h.dir, { recursive: true, force: true }));
  h.addAgent("leader-1");
  const started = await h.engine.teamAssign({ teamId: h.team.id, goal: "违规团队", doneWhen: "有证据" });
  assert.equal(started.ok, true);
  const firstId = h.engine.teamRoster.get(h.team.id).assignments[0].id;
  const runtime = h.teams.peek("leader-1");
  assert.ok(runtime);
  runtime.violations.push({
    code: "member_forbidden_tool", subagentId: "sub-1", tool: "shell", callId: "call-1",
    at: "2026-01-01T00:00:00.000Z", message: "不可持久化的原始正文",
  });
  appendFinalReport(h.dir, h.team.id, firstId, "已交付并通过核对。", ["out/evidence.json:1"]);
  h.tracker.complete("已交付并通过核对。", 130);
  await waitFor(() => h.engine.teamRoster.get(h.team.id).assignments[0].state !== "running");
  const assignment = h.engine.teamRoster.get(h.team.id).assignments[0];
  assert.equal(assignment.state, "completed", "运行态违规不改变交付结算成败");
  assert.equal(assignment.stopReason, null);
  assert.equal(assignment.closeout.reportReminders, 0);
  assert.equal(h.receipts.filter((item) => item.payload.source?.kind === "plugin-team-report-reminder").length, 0,
    "已提交合格终局报告，不存在补催");
  const stored = h.engine.teamRoster.get(h.team.id).violations;
  assert.equal(stored.length, 1);
  assert.deepEqual(stored[0], {
    code: "member_forbidden_tool", at: "2026-01-01T00:00:00.000Z",
    subagentId: "sub-1", tool: "shell", callId: "call-1",
  });
  assert.equal("message" in stored[0], false, "持久违规不得保存 message 或正文");

  const assignedNext = await h.engine.teamAssign({ teamId: h.team.id, goal: "继续交办", doneWhen: "有证据" });
  assert.equal(assignedNext.ok, true, JSON.stringify(assignedNext));
  assert.equal(h.engine.teamRoster.get(h.team.id).assignments.length, 2, "历史审计不阻断新交办");
  assert.deepEqual(h.teams.peek("leader-1").violations, [], "新交办清空运行态违规，历史仍留在持久审计");
  const secondId = h.engine.teamRoster.get(h.team.id).assignments[1].id;
  appendFinalReport(h.dir, h.team.id, secondId, "第二单也已交付。", ["out/evidence-2.json:1"]);
  h.tracker.complete("第二单也已交付。", 140);
  await waitFor(() => h.engine.teamRoster.get(h.team.id).assignments[1].state === "completed");
  assert.equal(h.engine.teamRoster.get(h.team.id).assignments[1].stopReason, null);
  assert.equal(h.engine.teamRoster.get(h.team.id).violations.length, 1, "持久审计历史跨交办保留");

  const fired = h.engine.teamFire({ teamId: h.team.id, reason: "退役重设" });
  assert.equal(fired.ok, true);
  assert.equal(fired.team.status, "retired");
  assert.equal(h.engine.teamRoster.get(h.team.id).violations.length, 1, "退役不得清空违规历史");

  const replacement = h.engine.teamRoster.hire({
    workspaceId: "/ws", workspacePath: "/ws", name: "终态回执组新队", charter: "重新核查终态报告",
    maxWorkers: 2, leaderSessionId: "leader-2", sponsorSessionId: "owner-1", at: h.engine.isoNow(),
  });
  h.engine.ensureTeamRuntime(replacement);
  assert.equal(h.engine.persistTeamState(), true);
  assert.equal(h.engine.teamRoster.get(replacement.id).violations, undefined, "新团队不继承旧队违规历史");
});

test("只有旧 team_governance_violation 交办、无 violations 的团队：runtime 为空和重载后仍可正常交办且不伪造审计", async (t) => {
  const h = harness();
  t.after(() => rmSync(h.dir, { recursive: true, force: true }));
  const begun = h.engine.teamRoster.beginAssignment({
    teamId: h.team.id, goal: "旧治理失败交办", doneWhen: "有证据", at: "2026-01-01T00:00:00.000Z",
  });
  h.engine.teamRoster.finishAssignment({
    teamId: h.team.id, assignmentId: begun.assignment.id, state: "failed",
    stopReason: "team_governance_violation", summary: "旧历史缺细分字段",
    usage: null, at: "2026-01-01T00:05:00.000Z",
  });
  assert.equal(h.engine.persistTeamState(), true);
  const rawBefore = JSON.parse(readFileSync(join(h.dir, "teams.json"), "utf8"));
  assert.equal(rawBefore.teams[0].violations, undefined);
  assert.equal(rawBefore.teams[0].assignments.length, 1);
  assert.equal(rawBefore.teams[0].assignments[0].stopReason, "team_governance_violation");

  const makeEngine = () => {
    const runnerTeams = new TeamRegistry({ maxTeamSize: 8, cancelMember: async () => ({ canceled: true }) });
    const ctx = {
      get(name) {
        if (name === "agents") return { get: () => undefined };
        if (name === "sessionController") return { prompt: async () => ({ ok: true }) };
        return null;
      },
    };
    const engine = new ClusterEngine(ctx, {
      store: { dir: h.dir, listCampaigns: () => [], append: () => {} },
      runner: {
        teams: runnerTeams, tracker: new FakeTracker(), leadFollowUpPending: async () => ({ hold: false }),
        seedTeamDescendants: async () => ({ seeded: false, count: 0 }),
        reconcileTeamRoster: async () => ({ checked: false }),
      },
      config: {}, logger: () => {},
    });
    return engine;
  };

  const reloaded = makeEngine();
  assert.equal(reloaded.loadTeamState().loaded, true);
  // 模拟运行态表为空：插件重载后 runtime 里没有任何违规记录，只剩磁盘旧交办。
  reloaded.runner.teams = new TeamRegistry({ maxTeamSize: 8, cancelMember: async () => ({ canceled: true }) });
  assert.equal(reloaded.runner.teams.peek("leader-1") || null, null);
  const assigned = await reloaded.teamAssign({ teamId: h.team.id, goal: "继续交办", doneWhen: "有证据" });
  assert.equal(assigned.ok, true, JSON.stringify(assigned));
  assert.equal(reloaded.teamRoster.get(h.team.id).assignments.length, 2, "历史审计不阻断新交办");
  const nextAssignment = reloaded.teamRoster.get(h.team.id).assignments[1];
  appendFinalReport(h.dir, h.team.id, nextAssignment.id, "新交办正常收口。", ["out/evidence.json:1"]);
  reloaded.runner.tracker.complete("新交办正常收口。", 140);
  await waitFor(() => reloaded.teamRoster.get(h.team.id).assignments[1].state === "completed");
  assert.equal(reloaded.teamRoster.get(h.team.id).assignments[1].stopReason, null);

  // 同一团队重复读取与再次重读不重复计入旧历史，也不伪造 violations 落盘。
  assert.equal(reloaded.teamList()[0].violations.length, 1);
  assert.equal(reloaded.teamList()[0].violations[0].legacy, true);
  assert.equal("code" in reloaded.teamList()[0].violations[0], false);
  assert.equal("subagentId" in reloaded.teamList()[0].violations[0], false);
  const listedAgain = reloaded.teamList()[0];
  assert.equal(listedAgain.violations.length, 1);
  const rawAfter = JSON.parse(readFileSync(join(h.dir, "teams.json"), "utf8"));
  assert.equal(rawAfter.teams[0].violations, undefined);
  assert.equal(rawAfter.teams[0].assignments.length, 2);

  // fire 后历史仍保留；新 hire 团队不继承旧队旧历史。
  const fired = reloaded.teamFire({ teamId: h.team.id, reason: "旧治理违规，退役重设" });
  assert.equal(fired.ok, true);
  assert.equal(fired.team.violations.length, 1);
  assert.equal(fired.team.violations[0].legacy, true);
  const replacement = reloaded.teamRoster.hire({
    workspaceId: "/ws", workspacePath: "/ws", name: "旧治理组新队", charter: "重新核查",
    maxWorkers: 2, leaderSessionId: "leader-2", sponsorSessionId: "owner-1", at: reloaded.isoNow(),
  });
  assert.equal(reloaded.teamList().find((item) => item.id === replacement.id).violations.length, 0);
});

test("合格终局报告：报告先落 journal/closeout 可回读，收口后自动回执且幂等", async (t) => {
  const h = harness();
  t.after(() => rmSync(h.dir, { recursive: true, force: true }));
  const started = await h.engine.teamAssign({ teamId: h.team.id, goal: "核查报告", doneWhen: "附证据" });
  assert.equal(started.ok, true);
  const assignmentId = h.engine.teamRoster.get(h.team.id).assignments[0].id;
  const reportTool = createTeamReportTools({ engine: h.engine, stateDir: h.dir })[0];
  const exec = { agent: { sessionId: "leader-1" } };

  const missingEvidence = await reportTool.execute({ kind: "completed", text: "完成，但未附证据。" }, exec);
  assert.equal(missingEvidence.ok, false);
  assert.equal(missingEvidence.code, "team_report_evidence_required");

  const reported = await reportTool.execute({
    kind: "completed", text: "已完成核查并附回读证据。",
    evidence: [{ kind: "ref", ref: "src/evidence.txt:1", asOf: "2026-12-22T15:00:00Z" }],
  }, exec);
  assert.equal(reported.ok, true, JSON.stringify(reported));
  assert.equal(reported.evidenceCount, 1);
  assert.equal(reported.assignmentState, "running");
  assert.equal(reported.closeout.updated, true);
  assert.equal(h.engine.teamRoster.get(h.team.id).assignments[0].state, "running", "报告不等于关闭交办");
  const pending = h.engine.teamRoster.get(h.team.id).assignments[0].closeout;
  assert.equal(pending.phase, "reported_waiting_closeout");
  assert.equal(pending.reason, "final_report_received");
  assert.equal(pending.reportId, reported.reportId);
  assert.equal(pending.reportEvidenceCount, 1);

  h.tracker.complete("已完成核查并附回读证据。", 140);
  await waitFor(() => h.engine.teamRoster.get(h.team.id).assignments[0].state === "completed");
  const assignment = h.engine.teamRoster.get(h.team.id).assignments[0];
  assert.equal(assignment.stopReason, null);
  assert.match(assignment.summary, /已完成核查/);
  assert.equal(assignment.closeout.phase, "settled");
  assert.equal(assignment.closeout.reportId, reported.reportId);
  assert.equal(assignment.closeout.reportEvidenceCount, 1);
  await waitFor(() => h.engine.teamRoster.get(h.team.id).assignments[0].closeout.receipt.deliveryState === "delivered");
  const terminalMessages = h.receipts.filter((item) => item.payload.source?.kind === "plugin-team-assignment-receipt");
  assert.equal(terminalMessages.length, 1);
  const terminalText = terminalMessages[0].payload.content.map((part) => part.text || "").join("\n");
  assert.match(terminalText, new RegExp(`reportId: ${reported.reportId}`));
  assert.match(terminalText, /evidence: 1/);
  assert.match(terminalText, /state: completed/);
  assert.match(terminalText, /src\/evidence\.txt:1/);
  assert.equal(terminalMessages[0].payload.source.teamId, h.team.id);
  assert.equal(terminalMessages[0].payload.source.assignmentId, assignmentId);

  await h.engine.retryTeamAssignmentReceipts();
  await h.engine.retryTeamAssignmentReceipts();
  assert.equal(h.receipts.filter((item) => item.payload.source?.kind === "plugin-team-assignment-receipt").length, 1,
    "终态回执重试/重启入口必须幂等");
});

test("已收终局报告但仍有纯 Leader 追问 hold：不延迟收口；members_running 才有界追等", async (t) => {
  let releaseHold;
  const holdGate = new Promise((resolve) => { releaseHold = resolve; });
  let holds = 0;
  const h = harness({
    leadFollowUp: async () => {
      holds += 1;
      await holdGate;
      return { hold: true, reason: "lead_pending_input" };
    },
  });
  t.after(() => rmSync(h.dir, { recursive: true, force: true }));
  const started = await h.engine.teamAssign({ teamId: h.team.id, goal: "报告后仍有追问", doneWhen: "收口" });
  assert.equal(started.ok, true);
  appendFinalReport(h.dir, h.team.id, h.engine.teamRoster.get(h.team.id).assignments[0].id, "终局报告已提交，后续追问不应拖延收口。");
  h.tracker.complete("终局报告已提交，后续追问不应拖延收口。", 150);
  releaseHold();
  await waitFor(() => h.engine.teamRoster.get(h.team.id).assignments[0].state !== "running");
  const assignment = h.engine.teamRoster.get(h.team.id).assignments[0];
  assert.equal(assignment.state, "completed");
  assert.equal(assignment.stopReason, null);
  assert.equal(assignment.closeout.followUpSkippedReason, "lead_pending_input");
  assert.equal(holds, 1, "已收合格终局报告后不得再等待 lead_pending_input 追等");
  assert.ok(["pending", "delivered"].includes(h.engine.teamRoster.get(h.team.id).assignments[0].closeout.receipt.deliveryState));
});

test("报告已到但 members_running：追等有界超时按已交终局报告 completed 收口（不误判 failed）且回执带 reportId", async (t) => {
  let holds = 0;
  const h = harness({
    config: { teamFollowUpTimeoutMs: 30 },
    leadFollowUp: async () => {
      holds += 1;
      return { hold: true, reason: "members_running" };
    },
  });
  t.after(() => rmSync(h.dir, { recursive: true, force: true }));
  const started = await h.engine.teamAssign({ teamId: h.team.id, goal: "成员仍在跑", doneWhen: "等待成员" });
  assert.equal(started.ok, true);
  appendFinalReport(h.dir, h.team.id, h.engine.teamRoster.get(h.team.id).assignments[0].id, "Leader 已报告，但 worker 仍在运行。");
  h.tracker.complete("Leader 已报告，但 worker 仍在运行。", 160);
  const began = Date.now();
  await waitFor(() => h.engine.teamRoster.get(h.team.id).assignments[0].state !== "running", 1500);
  assert.ok(Date.now() - began < 1000, "追等必须有界，不能挂住数分钟");
  const assignment = h.engine.teamRoster.get(h.team.id).assignments[0];
  assert.equal(assignment.state, "completed", "Leader 已交合格 completed 报告时追等超时不得把报告记成 failed");
  assert.equal(assignment.stopReason || null, null);
  assert.equal(assignment.closeout.followUpSkippedReason, "follow_up_wait_timeout_with_final_report");
  assert.equal(assignment.closeout.reportId.startsWith("team-report-"), true);
  assert.equal(holds, 1);
  await waitFor(() => h.engine.teamRoster.get(h.team.id).assignments[0].closeout.receipt.deliveryState === "delivered");
  const receiptText = h.receipts.find((item) => item.payload.source?.kind === "plugin-team-assignment-receipt")
    ?.payload.content.map((part) => part.text || "").join("\n") || "";
  assert.doesNotMatch(receiptText, /stopReason: follow_up_wait_timeout/);
  assert.match(receiptText, new RegExp(`reportId: ${assignment.closeout.reportId}`));
});

test("追等总预算只设一次：第二轮不刷新截止", async (t) => {
  const clock = { now: Date.parse("2026-12-22T06:00:00.000Z") };
  let holds = 0;
  const h = harness({
    config: { now: () => clock.now, teamWatchTimeoutMs: 3_600_000, teamFollowUpTimeoutMs: 600_000 },
    leadFollowUp: async () => {
      holds += 1;
      return { hold: holds <= 2, reason: "members_running" };
    },
  });
  t.after(() => rmSync(h.dir, { recursive: true, force: true }));
  const started = await h.engine.teamAssign({ teamId: h.team.id, goal: "追等预算只设一次", doneWhen: "截止不刷新" });
  assert.equal(started.ok, true);
  const assignment = () => h.engine.teamRoster.get(h.team.id).assignments[0];
  const assignmentId = assignment().id;
  await waitFor(() => assignment()?.closeout?.phase === "waiting_final_report");
  appendFinalReport(h.dir, h.team.id, assignmentId, "终局报告已提交，仅用于预算测试。");
  await waitFor(() => h.tracker.waiters.length === 1);
  h.tracker.complete("首回合", 120);
  await waitFor(() => assignment()?.closeout?.rounds === 1);
  const first = assignment().closeout;
  assert.equal(first.waitDeadlineAt, new Date(clock.now + 600_000).toISOString());
  await waitFor(() => h.tracker.waiters.length === 1);
  clock.now += 5 * 60_000;
  h.tracker.complete("第二轮", 130);
  await waitFor(() => assignment()?.closeout?.rounds === 2);
  const second = assignment().closeout;
  assert.equal(second.waitStartedAt, first.waitStartedAt, "追等起点只在第一轮记录");
  assert.equal(second.waitDeadlineAt, first.waitDeadlineAt, "第二轮不得延长追等总预算");
  h.tracker.complete("停止追等", 140);
  await waitFor(() => assignment()?.state !== "running");
  await waitFor(() => assignment()?.closeout?.receipt?.deliveryState === "delivered");
  assert.equal(assignment().state, "completed");
  assert.equal(holds, 3);
});

test("初始等待消耗总预算后追等期限被截短，剩余总等待先到时记 watch_timeout", async (t) => {
  const clock = { now: Date.parse("2026-12-22T06:00:00.000Z") };
  let holds = 0;
  const h = harness({
    config: { now: () => clock.now, teamWatchTimeoutMs: 2000, teamFollowUpTimeoutMs: 5000 },
    leadFollowUp: async () => {
      holds += 1;
      return { hold: true, reason: "members_running" };
    },
  });
  t.after(() => rmSync(h.dir, { recursive: true, force: true }));
  const started = await h.engine.teamAssign({ teamId: h.team.id, goal: "初始等待消耗余量", doneWhen: "追等不另加总预算" });
  assert.equal(started.ok, true);
  const assignment = () => h.engine.teamRoster.get(h.team.id).assignments[0];
  const assignmentId = assignment().id;
  await waitFor(() => assignment()?.closeout?.phase === "waiting_final_report");
  appendFinalReport(h.dir, h.team.id, assignmentId, "报告已到，但初始回合迟迟不结束。");
  await waitFor(() => h.tracker.waiters.length === 1);
  clock.now += 1900;
  h.tracker.complete("首回合迟到结束", 120);
  await waitFor(() => assignment()?.closeout?.rounds === 1);
  const waiting = assignment().closeout;
  assert.equal(waiting.waitStartedAt, new Date(clock.now).toISOString());
  assert.equal(waiting.waitDeadlineAt, new Date(clock.now + 100).toISOString(),
    "追等只获得总等待的剩余余量，不得再追加 5 秒");
  await waitFor(() => assignment()?.state !== "running", 1500);
  await waitFor(() => assignment()?.closeout?.receipt?.deliveryState === "delivered");
  const finished = assignment();
  assert.equal(finished.state, "failed");
  assert.equal(finished.stopReason, "watch_timeout", "被总等待余量截短的追等在总超时归因");
  assert.equal(finished.closeout.phase, "settled");
  assert.equal(finished.closeout.reason, "watch_timeout");
  assert.match(finished.closeout.reportId, /^team-report-/);
  assert.equal(holds, 1);
});

test("连续快轮可到 8 轮上限，但 8 轮共享同一追等总预算", async (t) => {
  const clock = { now: Date.parse("2026-12-22T06:00:00.000Z") };
  let holds = 0;
  const h = harness({
    config: { now: () => clock.now, teamWatchTimeoutMs: 3_600_000, teamFollowUpTimeoutMs: 600_000 },
    leadFollowUp: async () => {
      holds += 1;
      return { hold: true, reason: "members_running" };
    },
  });
  t.after(() => rmSync(h.dir, { recursive: true, force: true }));
  const started = await h.engine.teamAssign({ teamId: h.team.id, goal: "连续快轮", doneWhen: "到达 8 轮上限" });
  assert.equal(started.ok, true);
  const assignment = () => h.engine.teamRoster.get(h.team.id).assignments[0];
  const assignmentId = assignment().id;
  await waitFor(() => assignment()?.closeout?.phase === "waiting_final_report");
  appendFinalReport(h.dir, h.team.id, assignmentId, "快轮测试报告。");
  await waitFor(() => h.tracker.waiters.length === 1);
  h.tracker.complete("首回合", 120);
  let first = null;
  for (let round = 1; round <= 8; round += 1) {
    await waitFor(() => assignment()?.closeout?.rounds === round);
    const current = assignment().closeout;
    if (round === 1) {
      first = current;
      assert.equal(current.waitDeadlineAt, new Date(clock.now + 600_000).toISOString());
    } else {
      assert.equal(current.waitStartedAt, first.waitStartedAt);
      assert.equal(current.waitDeadlineAt, first.waitDeadlineAt, `第 ${round} 轮不得刷新总预算`);
    }
    await waitFor(() => h.tracker.waiters.length === 1);
    clock.now += 10;
    h.tracker.complete(`回合 ${round}`, 120 + round);
  }
  await waitFor(() => assignment()?.state !== "running", 1500);
  await waitFor(() => assignment()?.closeout?.receipt?.deliveryState === "delivered");
  const finished = assignment();
  assert.equal(finished.state, "failed");
  assert.equal(finished.stopReason, "turn_follow_up_limit");
  assert.equal(finished.closeout.phase, "settled");
  assert.equal(finished.closeout.rounds, 8);
  assert.equal(finished.closeout.maxRounds, 8);
  assert.equal(finished.closeout.waitDeadlineAt, first.waitDeadlineAt);
  assert.equal(new Date(finished.closeout.waitDeadlineAt).getTime() - new Date(finished.closeout.waitStartedAt).getTime(), 600_000,
    "8 轮共享同一 10 分钟总预算，不是每轮延长");
  assert.equal(holds, 9);
});

test("已收终局报告后 lead_turn_running 纯 Leader hold 记 skip，不延迟收口", async (t) => {
  let holds = 0;
  const h = harness({
    leadFollowUp: async () => {
      holds += 1;
      return { hold: true, reason: "lead_turn_running" };
    },
  });
  t.after(() => rmSync(h.dir, { recursive: true, force: true }));
  const started = await h.engine.teamAssign({ teamId: h.team.id, goal: "报告后 Leader 又起回合", doneWhen: "不拖延收口" });
  assert.equal(started.ok, true);
  const assignment = () => h.engine.teamRoster.get(h.team.id).assignments[0];
  await waitFor(() => assignment()?.closeout?.phase === "waiting_final_report");
  appendFinalReport(h.dir, h.team.id, assignment().id, "终局报告已提交。");
  h.tracker.complete("终局报告已提交。", 150);
  await waitFor(() => assignment()?.state !== "running");
  await waitFor(() => assignment()?.closeout?.receipt?.deliveryState === "delivered");
  assert.equal(assignment().state, "completed");
  assert.equal(assignment().closeout.followUpSkippedReason, "lead_turn_running");
  assert.equal(holds, 1, "已收合格终局报告后 lead_turn_running 不再追等");
});

test("终局报告已落但初始回合未正常结束：仍按 watch_timeout failed，不凭报告 completed", async (t) => {
  const h = harness({ config: { teamWatchTimeoutMs: 200 } });
  t.after(() => rmSync(h.dir, { recursive: true, force: true }));
  const started = await h.engine.teamAssign({ teamId: h.team.id, goal: "报告已到但回合未结束", doneWhen: "必须有界" });
  assert.equal(started.ok, true);
  const assignment = () => h.engine.teamRoster.get(h.team.id).assignments[0];
  await waitFor(() => assignment()?.closeout?.phase === "waiting_final_report");
  appendFinalReport(h.dir, h.team.id, assignment().id, "报告已提前提交。");
  await waitFor(() => assignment()?.state !== "running", 1500);
  await waitFor(() => assignment()?.closeout?.receipt?.deliveryState === "delivered");
  assert.equal(assignment().state, "failed");
  assert.equal(assignment().stopReason, "watch_timeout");
  assert.equal(assignment().closeout.phase, "settled");
  assert.equal(assignment().closeout.reason, "watch_timeout");
  assert.match(assignment().closeout.reportId, /^team-report-/);
});

test("重启恢复：running 交办按 runtime_restarted 失败并 seed 回执，重启后补投且旧终态不群发", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "ac-team-terminal-restart-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const first = new ClusterEngine({ get: () => null }, {
    store: { dir, listCampaigns: () => [], append: () => {} },
    runner: { teams: new TeamRegistry({ maxTeamSize: 8, cancelMember: async () => ({ canceled: true }) }) },
    config: {}, logger: () => {},
  });
  const team = first.teamRoster.hire({
    workspaceId: "/ws", workspacePath: "/ws", name: "重启组", charter: "重启恢复", maxWorkers: 2,
    leaderSessionId: "leader-1", sponsorSessionId: "owner-1", at: first.isoNow(),
  });
  first.teamRoster.beginAssignment({ teamId: team.id, goal: "半途", doneWhen: "证据" });
  const assignmentId = first.teamRoster.get(team.id).assignments[0].id;
  appendFinalReport(dir, team.id, assignmentId, "重启前已经收到终局报告，但尚未收口。", ["src/restart.txt:2"]);
  const legacy = first.teamRoster.hire({
    workspaceId: "/ws", workspacePath: "/ws", name: "旧终态组", charter: "历史终态", maxWorkers: 1,
    leaderSessionId: "leader-legacy", sponsorSessionId: "owner-1", at: first.isoNow(),
  });
  first.teamRoster.beginAssignment({ teamId: legacy.id, goal: "历史单", doneWhen: "已结束" });
  first.teamRoster.finishAssignment({
    teamId: legacy.id, assignmentId: first.teamRoster.get(legacy.id).assignments[0].id,
    state: "failed", stopReason: "legacy_terminal", summary: "旧版本终态，无 closeout 回执。",
    usage: null, at: first.isoNow(),
  });
  first.persistTeamState();

  const secondReceipts = [];
  const secondAgents = new Map([["owner-1", {
    status: "active",
    steer: async (payload) => { secondReceipts.push({ sessionId: "owner-1", payload }); return { ok: true }; },
  }]]);
  const second = new ClusterEngine({
    get(name) {
      if (name === "agents") return { get: (sessionId) => secondAgents.get(sessionId) };
      return null;
    },
  }, {
    store: { dir, listCampaigns: () => [], append: () => {} },
    runner: {
      teams: new TeamRegistry({ maxTeamSize: 8, cancelMember: async () => ({ canceled: true }) }),
      tracker: new FakeTracker(),
      seedTeamDescendants: async () => ({ seeded: false, count: 0 }),
      reconcileTeamRoster: async () => ({ checked: false }),
    },
    config: {}, logger: () => {},
  });
  const loaded = second.loadTeamState();
  assert.equal(loaded.loaded, true);
  assert.equal(loaded.interrupted, 1);
  const restored = second.teamRoster.get(team.id).assignments[0];
  assert.equal(restored.state, "failed");
  assert.equal(restored.stopReason, "runtime_restarted");
  assert.equal(restored.closeout.phase, "settled");
  assert.equal(restored.closeout.receipt.deliveryState, "pending");
  assert.equal(restored.closeout.reportId.startsWith("team-report-"), true);
  assert.equal(restored.closeout.reportEvidenceCount, 1);
  assert.match(restored.summary, /不宣称完成/);

  const results = await second.retryTeamAssignmentReceipts();
  assert.equal(results.length, 1, "只有带 seeded receipt 的新终态补投，旧终态无 closeout 不群发");
  await waitFor(() => second.teamRoster.get(team.id).assignments[0].closeout.receipt.deliveryState === "delivered");
  const terminal = secondReceipts.filter((item) => item.payload.source?.kind === "plugin-team-assignment-receipt");
  assert.equal(terminal.length, 1);
  const text = terminal[0].payload.content.map((part) => part.text || "").join("\n");
  assert.match(text, /state: failed/);
  assert.match(text, /stopReason: runtime_restarted/);
  assert.match(text, /src\/restart\.txt:2/);
  const count = secondReceipts.length;
  await second.retryTeamAssignmentReceipts();
  assert.equal(secondReceipts.length, count, "重启后已 delivered 的终态不得重投");
});

test("回执投递失败：不冒充 delivered，补 agent 后重试成功；停机项目负责人记 suppressed 且不重试", async (t) => {
  const h = harness({ withAgent: false, config: { reportRetryBackoffMs: 0 } });
  t.after(() => rmSync(h.dir, { recursive: true, force: true }));
  const started = await h.engine.teamAssign({ teamId: h.team.id, goal: "投递失败", doneWhen: "有报告" });
  assert.equal(started.ok, true);
  h.tracker.complete("没有合格报告。", 130);
  await waitFor(() => h.engine.teamRoster.get(h.team.id).assignments[0].state !== "running");
  await waitFor(() => h.engine.teamRoster.get(h.team.id).assignments[0].closeout.receipt.deliveryState === "failed");
  let assignment = h.engine.teamRoster.get(h.team.id).assignments[0];
  assert.equal(assignment.closeout.receipt.error, "no_agent");
  assert.equal(assignment.closeout.receipt.retryable, true);
  assert.equal(h.receipts.length, 0);
  h.addAgent("owner-1");
  await h.engine.retryTeamAssignmentReceipts();
  assignment = h.engine.teamRoster.get(h.team.id).assignments[0];
  assert.equal(assignment.closeout.receipt.deliveryState, "delivered");
  assert.equal(assignment.closeout.receipt.attempts, 2);
  assert.equal(h.receipts.length, 1);
  const journal = readTeamAssignmentReceiptJournal(join(h.dir, "team-assignment-receipts.jsonl"));
  assert.equal(journal.length, 1);
  assert.equal(journal[0].deliveryState, "delivered");
  const before = h.receipts.length;
  await h.engine.retryTeamAssignmentReceipts();
  assert.equal(h.receipts.length, before);

  const stopped = harness();
  t.after(() => rmSync(stopped.dir, { recursive: true, force: true }));
  stopped.engine.isProjectOwnerStoodDown = () => true;
  const stoppedStart = await stopped.engine.teamAssign({ teamId: stopped.team.id, goal: "停机不重试", doneWhen: "无" });
  assert.equal(stoppedStart.ok, true);
  stopped.tracker.complete("未报告。", 130);
  await waitFor(() => stopped.engine.teamRoster.get(stopped.team.id).assignments[0].state !== "running");
  await waitFor(() => stopped.engine.teamRoster.get(stopped.team.id).assignments[0].closeout.receipt.deliveryState === "suppressed");
  const suppressed = stopped.engine.teamRoster.get(stopped.team.id).assignments[0].closeout.receipt;
  assert.equal(suppressed.retryable, false);
  assert.match(suppressed.error, /projectOwner_stood_down/);
  assert.equal(stopped.receipts.length, 0);
  await stopped.engine.retryTeamAssignmentReceipts();
  assert.equal(stopped.receipts.length, 0, "suppressed 是停机闸门终态，不重试");
  assert.ok(readFileSync(join(stopped.dir, "teams.json"), "utf8").includes("suppressed"));
});

test("整体回合等待有界：无回合结束不无限 running，超时 failed/watch_timeout 并发回执", async (t) => {
  const h = harness({ config: { teamWatchTimeoutMs: 30 } });
  t.after(() => rmSync(h.dir, { recursive: true, force: true }));
  const started = await h.engine.teamAssign({ teamId: h.team.id, goal: "永不结束的回合", doneWhen: "必须有界" });
  assert.equal(started.ok, true);
  const began = Date.now();
  await waitFor(() => h.engine.teamRoster.get(h.team.id).assignments[0].state !== "running", 1500);
  assert.ok(Date.now() - began < 1000, "初始回合等待也必须真实超时，不靠测试挂起");
  const assignment = h.engine.teamRoster.get(h.team.id).assignments[0];
  assert.equal(assignment.state, "failed");
  assert.equal(assignment.stopReason, "watch_timeout");
  assert.match(assignment.summary, /未正常完成/);
  assert.equal(assignment.closeout.phase, "settled");
  assert.ok(["pending", "delivered"].includes(assignment.closeout.receipt.deliveryState));
  await waitFor(() => h.engine.teamRoster.get(h.team.id).assignments[0].closeout.receipt.deliveryState === "delivered");
  assert.ok(!h.events.some(([kind]) => kind === "team.assignment_completed"));
});

test("prompt_failed + draining：落盘终态后 finalize runtime、记 team.retired 并投递回执", async (t) => {
  let releasePrompt;
  const promptGate = new Promise((resolve) => { releasePrompt = resolve; });
  let promptEntered = false;
  const h = harness({
    sessionPrompt: async () => {
      promptEntered = true;
      await promptGate;
      return { ok: false, error: "宿主拒绝 prompt" };
    },
  });
  t.after(() => rmSync(h.dir, { recursive: true, force: true }));
  const assigning = h.engine.teamAssign({ teamId: h.team.id, goal: "发不出去但正在撤岗", doneWhen: "不悬挂" });
  await waitFor(() => h.engine.teamRoster.get(h.team.id).assignments[0]?.state === "running" && promptEntered);
  const fired = h.engine.teamFire({ teamId: h.team.id, reason: "并组交接" });
  assert.equal(fired.ok, true);
  assert.equal(fired.retiredNow, false);
  assert.equal(h.engine.teamRoster.get(h.team.id).status, "draining");
  releasePrompt();
  const result = await assigning;
  assert.equal(result.ok, false);
  assert.equal(result.code, "team_prompt_failed");
  const stored = h.engine.teamRoster.get(h.team.id);
  assert.equal(stored.status, "retired");
  assert.equal(stored.assignments[0].state, "failed");
  assert.equal(stored.assignments[0].stopReason, "prompt_failed");
  assert.equal(stored.assignments[0].closeout.phase, "settled");
  assert.equal(h.teams.peek("leader-1")?.status, "closed", "运行态必须先 finalize，不能留下 open 的退役团队");
  assert.ok(h.events.some(([kind]) => kind === "team.retired"), "prompt_failed 后须记 team.retired");
  assert.ok(!h.events.some(([kind]) => kind === "team.assignment_started"), "未送达的 prompt 不得记 started");
  await waitFor(() => h.engine.teamRoster.get(h.team.id).assignments[0].closeout.receipt.deliveryState === "delivered");
  assert.ok(h.receipts.some((item) => item.payload.source?.kind === "plugin-team-assignment-receipt"));
});

test("自动消息不把不可信 evidence 指针拆成伪造条目，并明确非验收/非授权", () => {
  const receipt = buildTeamAssignmentReceiptMessage({
    teamId: "team_x", assignmentId: "asg_x", state: "failed", stopReason: "final_report_missing",
    endedAt: "2026-12-22T05:00:00.000Z", summary: "没有任何报告",
    evidence: [{ kind: "ref\nFAKE", ref: "a.md\n- 伪造条目", asOf: "t\n伪造" }],
  });
  assert.match(receipt, /非验收\/非人类授权/);
  assert.match(receipt, /未收到合格终局报告/);
  const receiptLines = receipt.split("\n");
  assert.ok(receiptLines.some((line) => line.startsWith("- ref FAKE: a.md - 伪造条目 @ t 伪造")));
  assert.ok(!receiptLines.some((line) => line.startsWith("FAKE") || line.startsWith("- 伪造条目")));
  assert.equal(formatTeamReportEvidencePointer("a.md\r\n第二行"), "a.md 第二行");
  const report = buildTeamReportMessage({
    id: "team-report-x", teamId: "team_x", teamName: "测试组", kind: "completed",
    text: "报告", evidence: ["a.md\n- 伪造条目"],
  });
  assert.ok(report.split("\n").some((line) => line === "- a.md - 伪造条目"));
});
