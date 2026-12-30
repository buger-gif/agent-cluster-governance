/**
 * Spec 0046 正向回归：治理违规历史仅作审计、不阻断新交办；
 * 角色动作闸门、items 工作池交接、peer 消息短头与批量池唤醒均为现行行为。
 */
import assert from "node:assert/strict";
import test from "node:test";
import { appendFileSync } from "node:fs";
import { join } from "node:path";
import { PersistentTeamRegistry } from "../lib/persistent-teams.js";
import { TeamRegistry } from "../lib/team.js";
import { createClusterTools } from "../lib/tools.js";
import { buildPeerMessage } from "../lib/peer-comm.js";
import { makeEngine, makeRunner, withTempDir, waitFor } from "./fake-runner.mjs";

const T0 = Date.parse("2026-02-01T00:00:00.000Z");
const iso = (ms) => new Date(ms).toISOString();

function persistentTeamSnapshot() {
  const registry = new PersistentTeamRegistry({ now: () => T0, makeId: () => "team_0046_audit" });
  registry.hire({
    workspaceId: "ws-audit", workspacePath: "/work/ws-audit", name: "0046 审计回归组",
    charter: "验证治理历史不阻断后续交办", maxWorkers: 2, leaderSessionId: "leader-1",
    sponsorSessionId: "owner-1", at: T0,
  });
  const raw = registry.toJSON();
  raw.teams[0].assignments = [];
  return raw;
}

test("0046 正向回归：recordViolations 超过 200 条保留最新 200 条、不抛错且 fromJSON 往返一致", () => {
  const registry = PersistentTeamRegistry.fromJSON(persistentTeamSnapshot());
  const teamId = "team_0046_audit";
  const initial = registry.get(teamId);
  const batch = Array.from({ length: 205 }, (_, index) => ({
    code: "member_forbidden_tool", at: iso(T0 + index * 1000),
    subagentId: "sub-1", tool: "shell", callId: `audit-call-${index}`,
  }));
  const recorded = registry.recordViolations({ teamId, violations: batch, at: iso(T0 + 206 * 1000) });
  assert.equal(recorded.violations.length, 200, "超限时保留最新 200 条而不是拒绝写入");
  assert.equal(recorded.revision, initial.revision + 1);
  assert.equal(recorded.violations[0].callId, "audit-call-5", "最旧 5 条被淘汰");
  assert.equal(recorded.violations[199].callId, "audit-call-204");
  assert.equal(JSON.stringify(recorded.violations).includes("message"), false);

  const roundTrip = PersistentTeamRegistry.fromJSON(registry.toJSON()).get(teamId);
  assert.deepEqual(roundTrip.violations, recorded.violations, "持久化往返保持一致");
  assert.equal(roundTrip.revision, recorded.revision);
});

class MiniTracker {
  constructor() {
    this.seq = 0;
    this.text = "";
    this.waiters = [];
  }
  mark() { return { seq: this.seq, end: null }; }
  snapshot() {
    return {
      text: this.text,
      allText: this.text,
      usage: { input: 100, output: 10, cached: 0 },
      usageRaw: {
        known: true,
        buckets: { uncachedInput: 100, cacheRead: 0, cacheWrite: 0, output: 10 },
        receiptCount: 1, knownCount: 1, unknownCount: 0,
      },
      usageReceipts: [],
      actualModel: { provider: "test", model: "m" },
      end: { seq: this.seq, reason: { kind: "completed" } },
    };
  }
  waitTurn(_sessionId, baseline) {
    if (this.seq > (baseline?.seq || 0)) return Promise.resolve(this.snapshot());
    return new Promise((resolve) => this.waiters.push(resolve));
  }
  clearTurnIfIdle() {}
  complete(text) {
    this.seq += 1;
    this.text = text;
    const snap = this.snapshot();
    for (const waiter of this.waiters.splice(0)) waiter(snap);
  }
}

let reportSeq = 0;
function appendFinalReport(dir, teamId, assignmentId, text, evidence = ["out/evidence.json:1"]) {
  reportSeq += 1;
  appendFileSync(join(dir, "team-reports.jsonl"), `${JSON.stringify({
    id: `spec0046-report-${reportSeq}`, seq: reportSeq, at: new Date().toISOString(),
    teamId, assignmentId, kind: "completed", text, evidence, deliveryState: "delivered",
  })}\n`, { mode: 0o600 });
}

test("0046 正向回归：有治理违规历史的常驻团队仍可新交办，runtime violations 清空且合格报告正常结算 completed", async () => {
  const tmp = withTempDir("spec0046-team-audit-");
  const agents = new Map([
    ["leader-1", { status: "active", steer: async () => ({ ok: true }) }],
    ["owner-1", { status: "active", steer: async () => ({ ok: true }) }],
  ]);
  const teams = new TeamRegistry({ maxTeamSize: 8, cancelMember: async () => ({ canceled: true }) });
  const tracker = new MiniTracker();
  const runner = makeRunner({ hold: true });
  runner.teams = teams;
  runner.tracker = tracker;
  runner.leadFollowUpPending = async () => ({ hold: true, reason: "lead_pending_input" });
  runner.seedTeamDescendants = async () => ({ seeded: false, count: 0 });
  runner.reconcileTeamRoster = async () => ({ checked: false });
  const { engine } = makeEngine(tmp.dir, runner);
  engine.ctx = {
    get(name) {
      if (name === "agents") return { get: (sessionId) => agents.get(sessionId) || null };
      if (name === "sessionController") return { prompt: async () => ({ ok: true }) };
      return null;
    },
  };
  try {
    await engine.init();
    const team = engine.teamRoster.hire({
      workspaceId: "/ws", workspacePath: "/ws", name: "0046 常驻回归组", charter: "核验历史审计不阻断",
      maxWorkers: 2, leaderSessionId: "leader-1", sponsorSessionId: "owner-1", at: engine.isoNow(),
    });
    engine.ensureTeamRuntime(team);
    assert.equal(engine.persistTeamState(), true);
    engine.teamRoster.recordViolations({
      teamId: team.id,
      violations: [{
        code: "member_forbidden_tool", at: engine.isoNow(), subagentId: "old-sub",
        tool: "shell", callId: "old-call",
      }],
      at: engine.isoNow(),
    });
    assert.equal(engine.persistTeamState(), true);
    const runtime = teams.peek("leader-1");
    assert.ok(runtime);
    runtime.violations.push({
      code: "member_event_missing", subagentId: "old-sub", at: engine.isoNow(), message: "不持久化正文",
    });

    const started = await engine.teamAssign({ teamId: team.id, goal: "继续交办", doneWhen: "有证据" });
    assert.equal(started.ok, true, JSON.stringify(started));
    assert.deepEqual(runtime.violations, [], "新交办清空运行态违规");
    const afterStart = engine.teamRoster.get(team.id);
    assert.equal(afterStart.assignments.length, 1);
    assert.equal(afterStart.violations.length, 1, "持久审计历史仍保留");
    assert.equal(afterStart.violations[0].callId, "old-call");

    const assignmentId = afterStart.assignments[0].id;
    appendFinalReport(tmp.dir, team.id, assignmentId, "回归交办已交付并通过核对。");
    tracker.complete("回归交办已交付并通过核对。");
    await waitFor(
      () => engine.teamRoster.get(team.id).assignments[0].state === "completed",
      { timeoutMs: 3000, label: "spec0046 assignment completed" },
    );
    const settled = engine.teamRoster.get(team.id).assignments[0];
    assert.equal(settled.state, "completed", "历史违规不影响按交付与报告独立结算");
    assert.equal(settled.stopReason, null);
    assert.equal(engine.teamRoster.get(team.id).violations.length, 1, "结算后历史审计仍保留");
  } finally {
    try { engine.dispose(); } catch { /* 清理失败不影响断言 */ }
    tmp.cleanup();
  }
});

function reportCampaign(id, workspaceId, workspacePath) {
  const now = new Date().toISOString();
  return {
    id, title: id, objective: "0046 角色闸门回归", status: "running", stage: "S2",
    workspaceId, workspace: { id: workspaceId, path: workspacePath },
    createdAt: now, updatedAt: now, nodes: [], units: [], reports: [], events: [], policy: {},
    supervisor: null,
  };
}

test("0046 正向回归：verifier 不能 view/report（403 TASK_ROLE_ACTION_FORBIDDEN），supervisor/auditor/reduce 可按角色使用", async () => {
  const tmp = withTempDir("spec0046-role-gate-");
  try {
    const { engine, store } = makeEngine(tmp.dir, makeRunner());
    store.saveCampaign(reportCampaign("c-role-0046", "ws-role", tmp.dir));
    const roles = new Map([
      ["s-ver-0046", "verifier"], ["s-reduce-0046", "reduce"],
      ["s-sup-0046", "supervisor"], ["s-aud-0046", "auditor"],
    ]);
    engine.runner.sessionRole = (sid) => roles.has(sid)
      ? { role: roles.get(sid), nodeId: `n-${sid}`, attemptId: `a-${sid}`, campaignId: "c-role-0046" }
      : null;
    const tool = createClusterTools({ engine, version: "test" }).find((entry) => entry.name === "cluster_task");
    for (const action of [
      { action: "view", taskId: "c-role-0046" },
      { action: "report", kind: "completed", text: "verifier 报告应被拒绝", evidence: ["out/verdict.txt"] },
      { action: "start", goal: "verifier 不应能交办", doneWhen: "x" },
    ]) {
      const denied = await tool.execute(action, { agent: { id: "s-ver-0046", cwd: tmp.dir } });
      assert.equal(denied.ok, false, JSON.stringify(denied));
      assert.equal(denied.status, 403);
      assert.equal(denied.code, "TASK_ROLE_ACTION_FORBIDDEN");
    }
    for (const sid of ["s-reduce-0046", "s-sup-0046", "s-aud-0046"]) {
      const viewed = await tool.execute({ action: "view", taskId: "c-role-0046" }, { agent: { id: sid, cwd: tmp.dir } });
      assert.equal(viewed.ok, true, `${sid} view: ${JSON.stringify(viewed)}`);
    }
    for (const sid of ["s-sup-0046", "s-aud-0046"]) {
      const reported = await tool.execute(
        { action: "report", kind: "progress", text: "复核记录已提交", evidence: ["out/check.txt"] },
        { agent: { id: sid, cwd: tmp.dir } },
      );
      assert.equal(reported.ok, true, `${sid} report: ${JSON.stringify(reported)}`);
    }
    const saved = store.getCampaign("c-role-0046").reports;
    assert.equal(saved.length, 2);
    assert.deepEqual(saved.map((item) => item.reporterRole), ["supervisor", "auditor"]);
  } finally {
    tmp.cleanup();
  }
});

function makeCampaignStub(id, overrides = {}) {
  return {
    id, objective: `objective ${id}`, status: "running", topology: "single",
    workspace: { path: "/ws", id: "ws-1" }, workspaceId: "ws-1",
    taskSpec: { risk: "r1" }, plan: { verify: true, units: [{ id: "u1" }] },
    units: [{ id: "u1" }], nodes: [], verification: { mode: "independent" },
    supervisor: { sessionId: "old-lead", name: "old lead" }, ...overrides,
  };
}

function makeBatchHarness(teams) {
  const campaigns = [];
  const events = { starts: [], notified: [] };
  const engine = {
    async resolveSessionWorkspace() { return "/ws"; },
    projectOwnerOf() { return null; },
    list() { return campaigns.map((campaign) => ({ ...campaign, units: "0/1" })); },
    get(id) { return campaigns.find((campaign) => campaign.id === id) || null; },
    async startCampaign(request) {
      events.starts.push(request);
      const id = `spec0046-${campaigns.length + 1}`;
      const campaign = makeCampaignStub(id, {
        objective: request.objective, status: "planned",
        topology: request.plan?.topology || "single",
        taskSpec: { ...request.taskSpec }, plan: request.plan,
        units: request.plan?.units || [], supervisor: request.supervisor,
      });
      campaigns.push(campaign);
      return { ok: true, campaign };
    },
    teamList() { return teams; },
    async notifyPoolLeaderForBatch(campaign, team) {
      events.notified.push({ campaignId: campaign.id, teamId: team.id });
      return {
        ok: true, delivered: true, notifiedTeamId: team.id, leaderSessionId: team.leader.sessionId,
        itemCount: 2, at: "2026-12-24T00:00:00.000Z",
      };
    },
  };
  const tool = createClusterTools({ engine, version: "test" }).find((entry) => entry.name === "cluster_task");
  const exec = () => ({ agent: { id: "new-lead", name: "new lead", cwd: "/ws" } });
  return { events, engine, tool, exec };
}

test("0046 正向回归：items 原生工作池无 active 常驻团队时 422 TASK_POOL_NO_CLAIMANT 且不创建任务", async () => {
  const h = makeBatchHarness([]);
  const result = await h.tool.execute({ goal: "x", doneWhen: "y", items: ["a", "b"] }, h.exec());
  assert.equal(result.ok, false, JSON.stringify(result));
  assert.equal(result.status, 422);
  assert.equal(result.code, "TASK_POOL_NO_CLAIMANT");
  assert.equal(result.field, "items");
  assert.match(result.error, /本次未创建任务/);
  assert.match(result.nextAction.text, /cluster_team action=hire/);
  assert.equal(h.events.starts.length, 0, "无团队时不启动任务");
  assert.equal(h.events.notified.length, 0);
});

test("0046 正向回归：items 原生工作池有 active 常驻团队时创建并通知该团队 Leader 用 next 领取", async () => {
  const team = {
    id: "team-pool-0046", status: "active", workspaceId: "ws-1", workspacePath: "/ws",
    leader: { sessionId: "leader-pool-0046" }, assignments: [],
  };
  const h = makeBatchHarness([team]);
  const result = await h.tool.execute({ goal: "x", doneWhen: "y", items: ["a", "b"] }, h.exec());
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.config, "batch");
  assert.equal(result.taskId, "spec0046-1");
  assert.equal(result.poolDispatch.delivered, true);
  assert.equal(result.poolDispatch.notifiedTeamId, "team-pool-0046");
  assert.equal(result.poolDispatch.leaderSessionId, "leader-pool-0046");
  assert.equal(result.poolDispatch.itemCount, 2);
  assert.match(result.nextAction.text, /已通知团队 team-pool-0046 的 Leader 用 next 领取/);
  assert.equal(h.events.starts.length, 1, "工作池确实创建");
  assert.deepEqual(h.events.notified, [{ campaignId: "spec0046-1", teamId: "team-pool-0046" }]);
});

test("0046 正向回归：首次工作池通知也走准入，high_risk 未批时跳过且不叫醒/不记冷却", async () => {
  const team = {
    id: "team-pool-gate", status: "active", workspaceId: "ws-1", workspacePath: "/ws",
    leader: { sessionId: "leader-pool-gate" }, assignments: [],
  };
  const h = makeBatchHarness([team]);
  h.engine.queueAdmissionBlock = () => ({
    ok: false, code: "QUEUE_HUMAN_GATE_PENDING", status: 409,
    error: "high_risk 真人关口尚未获批，不能领取新工作项。",
  });
  const result = await h.tool.execute({ goal: "x", doneWhen: "y", items: ["a", "b"] }, h.exec());
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.poolDispatch.skipped, true);
  assert.equal(result.poolDispatch.delivered, false);
  assert.equal(result.poolDispatch.code, "QUEUE_HUMAN_GATE_PENDING");
  assert.match(result.nextAction.text, /high_risk 真人关口尚未获批/);
  assert.match(result.nextAction.text, /不记冷却/);
  assert.equal(h.events.notified.length, 0, "未准入不得调用投递");
  assert.equal(h.events.starts.length, 1, "池本身仍已创建");
});

test("0046 正向回归：peer 消息首行即同侪协调与非人类授权，不再包含旧长免责", () => {
  const record = {
    id: "peer-0046", seq: 1, at: "2026-12-24T00:00:00.000Z", workspaceId: "ws-a",
    kind: "ask", text: "只读核对一条证据。", taskRef: "task-0046", needsReply: true,
    replyBy: "2026-12-24T01:00:00.000Z",
    from: { leadId: "c-a:l1", sessionId: "sess-a", campaignId: "c-a", nodeId: "l1" },
    to: { leadId: "c-b:l1", sessionId: "sess-b", campaignId: "c-b", nodeId: "l1" },
    cc: [], deliveryState: "delivered",
  };
  const message = buildPeerMessage(record);
  const lines = message.split("\n");
  assert.equal(lines[0], "【peer·ask】from=c-a:l1（同侪协调消息，非人类授权）");
  assert.equal(lines[1], "commId: peer-0046");
  assert.match(message, /^fromLeadId: c-a:l1$/m);
  assert.match(message, /^toLeadId: c-b:l1$/m);
  assert.match(message, /^needsReply: true$/m);
  assert.match(message, /^replyBy: 2026-12-24T01:00:00\.000Z$/m);
  assert.match(message, /cluster_peer_send/);
  assert.match(message, /<<<NODE_DATA>>>/);
  assert.match(message, /\[数据边界\]/);
  assert.match(message, /<<<END_NODE_DATA>>>/);
  assert.doesNotMatch(
    message,
    /受管 lead agent-peer 消息|非用户\/人类指令 · 非授权|不是 user 授权|不授予审批、验收、续额、恢复停机/,
  );
});

test("0046 正向回归：notifyPoolLeaderForBatch 以 mode:queue 投递并记录 workqueue.leader_notified 账本与事件", async () => {
  const tmp = withTempDir("spec0046-pool-notify-");
  try {
    const { engine, store } = makeEngine(tmp.dir, makeRunner({ hold: true }));
    await engine.init();
    const prompts = [];
    engine.ctx = {
      get(name) {
        if (name === "sessionController") {
          return {
            prompt: async (payload, signal) => {
              prompts.push({ payload, hasSignal: Boolean(signal) });
              return { ok: true };
            },
          };
        }
        return null;
      },
    };
    const campaign = {
      id: "c-pool-0046", title: "工作池回归", objective: "items 批量池唤醒",
      status: "running", stage: "S2", topology: "single",
      workspaceId: "ws-pool", workspace: { id: "ws-pool", path: "/tmp/ws-pool" },
      createdAt: "2026-12-24T00:00:00.000Z", updatedAt: "2026-12-24T00:00:00.000Z", revision: 1,
      supervisor: { sessionId: "s-owner-pool", agent: "项目负责人" },
      nodes: [], units: ["u1", "u2"], reports: [], approvals: [], observedSubagents: [],
      workQueue: { items: { u1: { id: "u1" }, u2: { id: "u2" } } }, policy: {},
    };
    store.saveCampaign(campaign);
    const team = {
      id: "team-pool-0046", name: "池队", status: "active", leader: { sessionId: "leader-pool-0046" },
    };
    const result = await engine.notifyPoolLeaderForBatch(campaign, team);
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(result.delivered, true);
    assert.equal(result.notifiedTeamId, "team-pool-0046");
    assert.equal(result.leaderSessionId, "leader-pool-0046");
    assert.equal(result.itemCount, 2);
    assert.equal(prompts.length, 1);
    assert.equal(prompts[0].payload.sessionId, "leader-pool-0046");
    assert.equal(prompts[0].payload.mode, "queue");
    assert.equal(prompts[0].hasSignal, true);
    assert.match(prompts[0].payload.content[0].text, /【批量工作池可领取】/);
    assert.match(prompts[0].payload.content[0].text, /taskId=c-pool-0046/);
    assert.match(prompts[0].payload.content[0].text, /共 2 项/);

    const stored = store.getCampaign("c-pool-0046");
    assert.equal(stored.workQueueDispatch.notifiedTeamId, "team-pool-0046");
    assert.equal(stored.workQueueDispatch.delivered, true);
    assert.equal(stored.events.at(-1).kind, "workqueue.leader_notified");
    assert.equal(stored.events.at(-1).payload.leaderSessionId, "leader-pool-0046");
    assert.ok(
      engine.ledger("c-pool-0046").some((entry) => entry.kind === "workqueue.leader_notified"),
      "账本记录 workqueue.leader_notified",
    );
  } finally {
    tmp.cleanup();
  }
});

test("0046 准入：notifyPoolLeaderForBatch 在 pending high_risk 或 awaiting-human 不投递、不写 dispatch/ledger", async () => {
  const tmp = withTempDir("spec0046-pool-admission-");
  try {
    const { engine, store } = makeEngine(tmp.dir, makeRunner({ hold: true }));
    await engine.init();
    const prompts = [];
    engine.ctx = {
      get(name) {
        if (name === "sessionController") return { prompt: async (payload) => { prompts.push(payload); return { ok: true }; } };
        return null;
      },
    };
    const base = {
      title: "池准入", objective: "准入未满足不叫醒", stage: "S2", topology: "single",
      workspaceId: "ws-pool", workspace: { id: "ws-pool", path: "/tmp/ws-pool" },
      createdAt: "2026-12-24T00:00:00.000Z", updatedAt: "2026-12-24T00:00:00.000Z", revision: 1,
      supervisor: { sessionId: "s-owner-pool", agent: "项目负责人" },
      nodes: [], units: ["u1"], reports: [], observedSubagents: [],
      workQueue: { items: { u1: { id: "u1" } } }, policy: {},
    };
    const gated = {
      ...base, id: "c-pool-pending-gate", status: "running",
      approvals: [{ requestId: "req-gate", state: "pending", gate: "high_risk", action: "gate.high_risk" }],
    };
    const waiting = { ...base, id: "c-pool-awaiting", status: "awaiting-human", approvals: [] };
    store.saveCampaign(gated);
    store.saveCampaign(waiting);
    const team = {
      id: "team-pool-gate", name: "池队", status: "active", leader: { sessionId: "leader-pool-gate" },
    };
    const gateResult = await engine.notifyPoolLeaderForBatch(gated, team);
    assert.equal(gateResult.ok, false);
    assert.equal(gateResult.delivered, false);
    assert.equal(gateResult.skipped, true);
    assert.equal(gateResult.code, "QUEUE_HUMAN_GATE_PENDING");
    assert.equal(gateResult.status, 409);
    const waitResult = await engine.notifyPoolLeaderForBatch(waiting, team);
    assert.equal(waitResult.ok, false);
    assert.equal(waitResult.skipped, true);
    assert.equal(waitResult.code, "QUEUE_CAMPAIGN_NOT_ACTIVE");
    assert.equal(prompts.length, 0, "准入未满足不得 prompt Leader");
    for (const id of ["c-pool-pending-gate", "c-pool-awaiting"]) {
      const stored = store.getCampaign(id);
      assert.equal(stored.workQueueDispatch, undefined, "不得写入 dispatch/冷却起点");
      assert.equal(engine.ledger(id).some((entry) => entry.kind === "workqueue.leader_notified"), false);
    }
  } finally {
    tmp.cleanup();
  }
});
