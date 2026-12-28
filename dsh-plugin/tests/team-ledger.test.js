/**
 * team-ledger.test.js — W82-C 只读真实团队底账（纯投影）单测。
 *
 * 覆盖：
 * - 独立会话（项目负责人 / 受管节点）+ 原生 subagent 父子链 + 跨 workspace 不串队 + 全局唯一归属/冲突；
 * - 状态语义：attached-running / attached-idle / cold / running 缺失 / agentAvailable 缺失 / 矛盾态；
 * - 四态缺失值不可混：known / unknown / unavailable / notApplicable；
 * - 旧 campaign 的残留 node.status=running（blocked/paused/awaiting-human/deferred/状态未知）不算在途；
 * - 过期 deadline 是可核事实；无 deadline 为 notApplicable；null/坏值 unknown 传播到 overdue；
 * - 未收回归执：当前未结 vs 历史累计；未知 ackState、未知 deadline、deliveryFailed 独立计；
 * - 停机(stoodDown)/暂停/空会话不判异常；standdown 缺字段为 unknown；
 * - 工作区只认显式 id，绝不回退 workspace.path（隐私）；
 * - 输入深冻结、调用不写任何东西、输出不含 cwd/prompt/text/result/objective/token 等敏感字段；
 * - subagents.listDescendants 只收 kind:"child" 且 parentId 链连回 root 的项；error/empty 显式记录；
 * - 全源缺失时为 unavailable，不伪造 known；计数缺省不是 0；
 * - render 选项钳制、任务省略提示、名字/标题控制字符清洗。
 */
import assert from "node:assert/strict";
import test from "node:test";
import {
  ABSENCE,
  CAMPAIGN_BUCKETS,
  MAX_MEMBERS_PER_TEAM_LIMIT,
  TEAM_LEDGER_KIND,
  buildTeamLedger,
  known,
  knownValue,
  notApplicable,
  renderTeamLedger,
  unavailable,
  unknown,
} from "../lib/team-ledger.js";

const NOW = "2026-12-20T03:00:00.000Z";

function freezeDeep(value) {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const item of Object.values(value)) freezeDeep(item);
  }
  return value;
}

function teamOf(ledger, workspaceId) {
  return ledger.teams.find((team) => team.workspaceId === workspaceId) || null;
}

function memberMap(team) {
  return new Map(team.members.map((member) => [member.sessionId, member]));
}

function baseFixture() {
  return {
    now: NOW,
    readAt: {
      sessions: "2026-12-20T03:00:01.000Z",
      projectOwners: "2026-12-20T03:00:01.000Z",
      campaigns: "2026-12-20T03:00:01.000Z",
      subagents: "2026-12-20T03:00:01.000Z",
    },
    projectOwners: {
      workspaces: {
        "ws-a": {
          primary: {
            sessionId: "sess-project-owner-a", state: "active", agentName: "项目负责人-A",
            lastSeenAt: "2026-12-20T02:59:00.000Z", lastProgressAt: "2026-12-20T02:50:00.000Z",
          },
          temps: [{ sessionId: "sess-temp-a", state: "active", expiresAt: "2026-12-20T05:00:00.000Z" }],
        },
        "ws-b": {
          primary: { sessionId: "sess-project-owner-b", state: "active" },
          temps: [],
        },
      },
    },
    campaigns: [
      {
        id: "c-a1", status: "running", workspace: { id: "ws-a", path: "/Users/secret/ws-a" },
        objective: "SECRET_OBJECTIVE",
        supervisor: { sessionId: "sess-project-owner-a" },
        nodes: [
          {
            id: "u1", status: "running", sessionId: "sess-node-a", title: "任务 A",
            startedAt: "2026-12-20T02:55:00.000Z", deadlineAt: "2026-12-20T03:10:00.000Z",
            prompt: "SECRET_PROMPT", result: "SECRET_RESULT", tokens: 12345,
          },
          { id: "u2", status: "pending", title: "待派" },
        ],
        reports: [
          { id: "r1", kind: "p0", requiresAck: true, ackState: "unacked", at: "2026-12-20T01:00:00.000Z", ackDeadline: "2026-12-20T02:00:00.000Z", text: "SECRET_REPORT_TEXT" },
          { id: "r2", kind: "p0", requiresAck: true, ackState: "unacked", at: "2026-12-20T02:30:00.000Z", ackDeadline: "2026-12-20T04:00:00.000Z" },
          { id: "r3", kind: "digest", requiresAck: true, ackState: "acked", ackAt: "2026-12-20T02:40:00.000Z" },
          { id: "r4", kind: "digest", requiresAck: false, ackState: "unacked", deliveryState: "failed" },
        ],
      },
      {
        id: "c-a2", status: "blocked", workspace: { id: "ws-a" },
        nodes: [{ id: "u1", status: "running", title: "旧单残留" }],
      },
      {
        id: "c-b1", status: "paused", workspace: { id: "ws-b" },
        nodes: [{ id: "u9", status: "running", sessionId: "sess-node-b" }],
      },
    ],
    sessions: [
      { sessionId: "sess-project-owner-a", agentAvailable: true, running: false, blank: false, updatedAt: 1797735540000 },
      { sessionId: "sess-temp-a", agentAvailable: true, running: false, blank: true, updatedAt: 1797735500000 },
      { sessionId: "sess-project-owner-b", agentAvailable: true, running: true, blank: false, updatedAt: 1797735560000 },
      { sessionId: "sess-node-a", agentAvailable: true, running: true, blank: false, updatedAt: 1797735530000 },
      { sessionId: "sess-node-b", agentAvailable: false, running: false, blank: false, updatedAt: 1797735500000 },
      { sessionId: "sub-a1", origin: "subagent", parentSessionId: "sess-node-a", agentAvailable: true, running: false, updatedAt: 1797735510000 },
      { sessionId: "sub-a2", origin: "subagent", parentSessionId: "sub-a1", agentAvailable: false, running: false, updatedAt: 1797735500000 },
      { sessionId: "sub-b1", origin: "subagent", parentSessionId: "sess-project-owner-b", agentAvailable: true, running: true, updatedAt: 1797735550000 },
      { sessionId: "sub-x", origin: "subagent", parentSessionId: "sess-elsewhere", agentAvailable: false, updatedAt: 1797735500000 },
      { sessionId: "stray-ordinary", agentAvailable: true, running: false, updatedAt: 1797735500000 },
    ],
    subagentTrees: {
      "sess-node-a": {
        items: [
          { kind: "child", id: "sub-a1", parentId: "sess-node-a", depth: 1, name: "helper", mode: "continuable", activity: "running" },
          { kind: "child", id: "sub-a2", parentId: "sub-a1", depth: 2 },
          { kind: "child", id: "sub-catalog-only", parentId: "sub-a1", depth: 2, activity: "running" },
        ],
      },
    },
  };
}

test("团队归属：项目负责人/受管节点/原生 subagent 链各归其队，跨 workspace 不串", () => {
  const ledger = buildTeamLedger(baseFixture());
  assert.equal(ledger.kind, TEAM_LEDGER_KIND);
  assert.equal(ledger.readOnly, true);
  assert.equal(ledger.teams.length, 2);
  assert.equal(ledger.ownershipConflictCount, 0);

  const a = teamOf(ledger, "ws-a");
  const b = teamOf(ledger, "ws-b");
  const am = memberMap(a);
  const bm = memberMap(b);

  assert.equal(a.counts.members, 6); // project-owner-a + temp-a + node-a + sub-a1 + sub-a2 + catalog-only
  assert.equal(am.get("sess-project-owner-a").kind, "projectOwner");
  assert.equal(am.get("sess-project-owner-a").role, "primary");
  assert.equal(am.get("sess-temp-a").role, "temp");
  assert.equal(am.get("sess-node-a").kind, "managedNode");
  assert.equal(am.get("sess-node-a").task.campaignId, "c-a1");
  assert.equal(am.get("sub-a1").kind, "nativeSubagent");
  assert.equal(am.get("sub-a1").depth, 1);
  assert.equal(am.get("sub-a1").name, "helper");
  assert.equal(am.get("sub-a2").depth, 2);
  assert.equal(am.has("sub-b1"), false, "B 树子代理不能进入 A 队");
  assert.equal(bm.get("sub-b1").kind, "nativeSubagent");
  assert.equal(bm.has("sub-a1"), false);
  assert.equal(bm.has("sess-project-owner-a"), false);
  assert.equal(bm.has("stray-ordinary"), false);
  assert.equal(am.has("stray-ordinary"), false);
  assert.equal(a.counts.subagents, 3);
  assert.equal(b.counts.subagents, 1);
  // 未归属 subagent 行只计数，不入队
  assert.equal(ledger.unattached.subagentRowsWithoutKnownRoot, 1);
});

test("在途只算执行态 campaign：旧单残留 running 标 stale、不计数；无 sessionId 的 owner=unknown", () => {
  const ledger = buildTeamLedger(baseFixture());
  const a = teamOf(ledger, "ws-a");
  assert.equal(a.tasks.length, 1);
  assert.equal(a.tasks[0].campaignId, "c-a1");
  assert.equal(a.tasks[0].nodeId, "u1");
  assert.deepEqual(a.tasks[0].owner, known("sess-node-a"));
  assert.equal(a.tasks[0].overdue.state, "known");
  assert.equal(a.tasks[0].overdue.value, false);
  assert.equal(a.counts.inFlight, 1);
  assert.equal(a.counts.staleRunningNodes, 1); // c-a2 blocked + u1 running
  assert.equal(a.campaigns.state, "known");
  assert.equal(a.campaigns.running, 1);
  assert.equal(a.campaigns.blocked, 1);

  // blocked 旧单不把 running 节点算在途
  assert.equal(a.tasks.some((task) => task.campaignId === "c-a2"), false);

  // paused 单同理（ws-b）
  const b = teamOf(ledger, "ws-b");
  assert.equal(b.tasks.length, 0);
  assert.equal(b.counts.staleRunningNodes, 1);
  assert.equal(b.counts.inFlight, 0);

  // 执行态 campaign 里 running 但无 sessionId 的节点：owner 为 unknown，不是「无任务」
  const fixture = baseFixture();
  fixture.campaigns.push({
    id: "c-a3", status: "running", workspace: { id: "ws-a" },
    nodes: [{ id: "u5", status: "running", title: "缺会话" }],
  });
  const withMissing = buildTeamLedger(fixture);
  const t = teamOf(withMissing, "ws-a").tasks.find((task) => task.campaignId === "c-a3");
  assert.equal(t.owner.state, "unknown");
  assert.equal(t.owner.reason, "node_session_not_assigned");
});

test("状态语义：attached running/idle、cold、running 缺失、agentAvailable 缺失彼此可分", () => {
  const fixture = baseFixture();
  fixture.sessions.push(
    { sessionId: "sess-no-running", agentAvailable: true, updatedAt: 1797735500000 },
    { sessionId: "sess-no-agent", running: false, updatedAt: 1797735500000 },
  );
  fixture.campaigns.push({
    id: "c-a4", status: "blocked", workspace: { id: "ws-a" },
    nodes: [
      { id: "n1", status: "pending", sessionId: "sess-no-running" },
      { id: "n2", status: "pending", sessionId: "sess-no-agent" },
      { id: "n3", status: "pending", sessionId: "sess-never-listed" },
    ],
  });
  const ledger = buildTeamLedger(fixture);
  const m = memberMap(teamOf(ledger, "ws-a"));

  assert.deepEqual(m.get("sess-project-owner-a").presence, known("attached"));
  assert.deepEqual(m.get("sess-project-owner-a").activity, known("idle"));
  assert.deepEqual(m.get("sess-node-a").activity, known("running"));
  const mb = memberMap(teamOf(ledger, "ws-b"));
  assert.deepEqual(mb.get("sess-node-b").presence, known("cold"));
  assert.deepEqual(mb.get("sess-node-b").activity, notApplicable("not_attached"));
  assert.equal(m.get("sess-temp-a").blank.state, "known");
  assert.equal(m.get("sess-temp-a").blank.value, true);
  assert.equal(m.get("sess-no-running").activity.state, "unknown");
  assert.equal(m.get("sess-no-running").activity.reason, "running_missing");
  assert.equal(m.get("sess-no-agent").presence.state, "unknown");
  assert.equal(m.get("sess-no-agent").presence.reason, "agentAvailable_missing");
  assert.equal(m.get("sess-never-listed").presence.state, "unknown");
  assert.equal(m.get("sess-never-listed").presence.reason, "session_not_listed");
  // cold 不是异常，也不被算成 running/idle
  const counts = teamOf(ledger, "ws-a").counts;
  assert.equal(counts.cold, 1); // sub-a2
  assert.equal(counts.attachedRunning, 1); // 只有 sess-node-a
  assert.equal(ledger.unattached.referencedButNotListedCount, 2); // sub-catalog-only + sess-never-listed
});

test("四态缺失值不可混：known / unknown / unavailable / notApplicable 各有来源", () => {
  const ledger = buildTeamLedger(baseFixture());
  const a = teamOf(ledger, "ws-a");
  // unavailable：能力缺口（claim 注册表）
  assert.equal(ledger.capabilities.claims.state, ABSENCE.UNAVAILABLE);
  assert.equal(ledger.capabilities.unroutedMessages.state, ABSENCE.UNAVAILABLE);
  // notApplicable：无 deadline 字段的节点
  const fixture = baseFixture();
  fixture.campaigns[0].nodes[0].deadlineAt = undefined;
  delete fixture.campaigns[0].nodes[0].deadlineAt;
  const noDeadline = buildTeamLedger(fixture);
  assert.equal(teamOf(noDeadline, "ws-a").tasks[0].deadlineState.state, ABSENCE.NOT_APPLICABLE);
  // unknown：deadline 不可解析
  const badDeadline = baseFixture();
  badDeadline.campaigns[0].nodes[0].deadlineAt = "not-a-date";
  assert.equal(teamOf(buildTeamLedger(badDeadline), "ws-a").tasks[0].deadlineState.state, ABSENCE.UNKNOWN);
  // known：正常值
  assert.equal(a.tasks[0].deadlineState.state, ABSENCE.KNOWN);
  // 四态字符串互不相同
  assert.equal(new Set([known(1).state, unknown("x").state, unavailable("x").state, notApplicable("x").state]).size, 4);
  assert.equal(knownValue(a.tasks[0].deadlineState, "fallback"), "2026-12-20T03:10:00.000Z");
  assert.equal(knownValue(a.capabilities, "fallback"), "fallback");
});

test("过期截止：running 且 deadline 已过 → overdue=true；完成节点不生成在途 task", () => {
  const fixture = baseFixture();
  fixture.campaigns[0].nodes[0].deadlineAt = "2026-12-20T02:59:00.000Z";
  fixture.campaigns.push({
    id: "c-a5", status: "running", workspace: { id: "ws-a" },
    nodes: [{ id: "u6", status: "running", sessionId: "sess-node-a", deadlineAt: "2026-12-20T02:00:00.000Z" }],
  });
  const ledger = buildTeamLedger(fixture);
  const a = teamOf(ledger, "ws-a");
  assert.equal(a.tasks.find((t) => t.campaignId === "c-a1").overdue.value, true);
  assert.equal(a.tasks.find((t) => t.campaignId === "c-a5").overdue.value, true);
  assert.equal(a.counts.inFlight, 2);
});

test("deadline null/bad 为 unknown 并传播到 overdue；显式缺字段才是 notApplicable", () => {
  const fixture = baseFixture();
  fixture.campaigns[0].nodes[0].deadlineAt = null;
  let task = teamOf(buildTeamLedger(fixture), "ws-a").tasks[0];
  assert.deepEqual(task.deadlineState, unknown("deadline_null"));
  assert.deepEqual(task.overdue, unknown("deadline_null"));

  fixture.campaigns[0].nodes[0].deadlineAt = "bad-date";
  task = teamOf(buildTeamLedger(fixture), "ws-a").tasks[0];
  assert.deepEqual(task.deadlineState, unknown("deadline_unparseable"));
  assert.deepEqual(task.overdue, unknown("deadline_unparseable"));

  delete fixture.campaigns[0].nodes[0].deadlineAt;
  task = teamOf(buildTeamLedger(fixture), "ws-a").tasks[0];
  assert.equal(task.deadlineState.state, ABSENCE.NOT_APPLICABLE);
  assert.equal(task.overdue.state, ABSENCE.NOT_APPLICABLE);
});

test("未收回归执：当前未结 vs 历史累计；deliveryFailed 独立于 requiresAck；缺 ackState 计 unknown", () => {
  const ledger = buildTeamLedger(baseFixture());
  const rec = teamOf(ledger, "ws-a").receipts;
  assert.equal(rec.state, "known");
  assert.equal(rec.current.requiredAck, 3);
  assert.equal(rec.current.unacked, 2);
  assert.equal(rec.current.overdue, 1);
  assert.equal(rec.current.deliveryFailed, 1);
  assert.equal(rec.current.unknownAckState, 0);
  assert.equal(rec.current.oldestUnackedAt, "2026-12-20T01:00:00.000Z");
  assert.equal(rec.current.oldestUnackedOverdueAt, "2026-12-20T02:00:00.000Z");
  assert.equal(rec.history.unacked, 2);
  assert.equal(rec.campaignsWithoutReports, 1); // c-a2 有 reports 字段缺失
  // 无回执的样子：字段齐全但为零，不是 unknown
  const fresh = buildTeamLedger({ now: NOW, projectOwners: { workspaces: {} }, campaigns: [], sessions: [] });
  assert.equal(fresh.teams.length, 0);

  // 终态历史 only + 缺 ackState + 缺 deadline + deliveryFailed 不要求 requiresAck
  const fixture = baseFixture();
  fixture.campaigns.push({
    id: "c-old", status: "completed", workspace: { id: "ws-a" },
    reports: [
      { id: "o1", requiresAck: true, ackState: "unacked", at: "2026-12-19T00:00:00.000Z", ackDeadline: "2026-12-19T01:00:00.000Z" },
      { id: "o2", requiresAck: false, deliveryState: "failed" },
    ],
  });
  fixture.campaigns.push({
    id: "c-cur", status: "paused", workspace: { id: "ws-a" },
    reports: [
      { id: "n1", requiresAck: true, at: "2026-12-20T02:00:00.000Z" }, // ackState 缺
      { id: "n2", requiresAck: true, ackState: "unacked", at: "2026-12-20T02:10:00.000Z" }, // ackDeadline 缺
      { id: "n3", requiresAck: true, ackState: "unacked", ackDeadline: "bad-date" },
      { id: "n4", requiresAck: true, ackState: "mystery" }, // 未知 ackState
      { id: "n5", requiresAck: false, deliveryState: "failed" },
    ],
  });
  fixture.campaigns.push({
    id: "c-unknown-status", workspace: { id: "ws-a" },
    reports: [
      { id: "u1", requiresAck: true, ackState: "unacked" },
      { id: "u2", deliveryState: "failed" },
    ],
  });
  const full = buildTeamLedger(fixture);
  const team = teamOf(full, "ws-a");
  const r = team.receipts;
  // 当前未结 = 非终态（c-a1 + c-cur）；终态 c-old 不进 current
  assert.equal(r.current.requiredAck, 7);
  assert.equal(r.current.unacked, 4);
  assert.equal(r.current.overdue, 1);
  assert.equal(r.current.unknownAckState, 2);
  assert.equal(r.current.unackedDeadlineUnknown, 2);
  assert.equal(r.current.deliveryFailed, 2);
  assert.equal(r.history.requiredAck, 9);
  assert.equal(r.history.unacked, 6);
  assert.equal(r.history.overdue, 2);
  assert.equal(r.history.unknownAckState, 2);
  assert.equal(r.history.deliveryFailed, 4);
  assert.equal(r.unscoped.requiredAck, 1);
  assert.equal(r.unscoped.unacked, 1);
  assert.equal(r.unscoped.deliveryFailed, 1);
  assert.equal(team.campaigns.terminal, 1);
  assert.equal(team.campaigns.statusUnknown, 1);
  const rendered = renderTeamLedger(full);
  assert.match(rendered, /当前未结/);
  assert.match(rendered, /历史累计/);
  assert.match(rendered, /unknownAckState 2/);
});

test("campaign 状态分桶：awaiting-human/deferred 与 running 分开；非 running 单的 running 节点按 stale/未知分桶", () => {
  const fixture = baseFixture();
  fixture.campaigns.push(
    { id: "c-ah", status: "awaiting-human", workspace: { id: "ws-a" }, nodes: [{ id: "n", status: "running", sessionId: "sess-ah" }] },
    { id: "c-def", status: "deferred", workspace: { id: "ws-a" }, nodes: [{ id: "n", status: "running", sessionId: "sess-def" }] },
    { id: "c-planned", status: "planned", workspace: { id: "ws-a" }, nodes: [{ id: "n", status: "running" }] },
    { id: "c-listening", status: "listening", workspace: { id: "ws-b" }, nodes: [{ id: "n", status: "running" }] },
    { id: "c-mystery", workspace: { id: "ws-b" }, nodes: [{ id: "n", status: "running" }] },
    { id: "c-weird", status: "weird-status", workspace: { id: "ws-b" }, nodes: [] },
    { id: "c-delivered", status: "delivered", workspace: { id: "ws-b" } },
  );
  const ledger = buildTeamLedger(fixture);
  const a = teamOf(ledger, "ws-a");
  const b = teamOf(ledger, "ws-b");
  assert.deepEqual(Object.keys(a.campaigns).filter((k) => k !== "state").sort(), [...CAMPAIGN_BUCKETS].sort());
  assert.equal(a.campaigns.running, 1);
  assert.equal(a.campaigns.awaitingHuman, 1);
  assert.equal(a.campaigns.deferred, 1);
  assert.equal(a.campaigns.planned, 1);
  assert.equal(a.campaigns.statusUnknown, 0);
  assert.equal(a.counts.staleRunningNodes, 4); // c-a2 + awaiting-human + deferred + planned
  assert.equal(a.counts.runningNodesUnknownStatus, 0);
  assert.equal(a.tasks.length, 1);

  assert.equal(b.campaigns.running, 0);
  assert.equal(b.campaigns.paused, 1);
  assert.equal(b.campaigns.listening, 1);
  assert.equal(b.campaigns.awaitingAcceptance, 1);
  assert.equal(b.campaigns.statusUnknown, 2);
  assert.equal(b.counts.staleRunningNodes, 2); // paused 旧单 + listening
  assert.equal(b.counts.runningNodesUnknownStatus, 1); // c-mystery 的 running 节点
  assert.equal(b.tasks.length, 0);
  assert.equal(b.counts.inFlight, 0);
});

test("停机/空会话只记事实，不当异常；standdown 缺字段为 unknown 并计数", () => {
  const fixture = baseFixture();
  fixture.projectOwners.workspaces["ws-a"].primary.standdown = { by: { kind: "chairman-message" }, at: "2026-12-20T01:00:00.000Z" };
  fixture.campaigns.push({
    id: "c-a6", status: "paused", workspace: { id: "ws-a" },
    nodes: [{ id: "u7", status: "running", sessionId: "sess-node-a" }],
  });
  const ledger = buildTeamLedger(fixture);
  const a = teamOf(ledger, "ws-a");
  const projectOwner = memberMap(a).get("sess-project-owner-a");
  assert.deepEqual(projectOwner.stoodDown, known(true));
  assert.equal(a.counts.stoodDown, 1);
  assert.equal(a.counts.stoodDownUnknown, 1); // temp-a 没有 standdown 字段 -> unknown
  assert.equal(projectOwner.presence.state, "known");
  assert.equal(a.tasks.some((task) => task.campaignId === "c-a6"), false);
  assert.equal(a.counts.staleRunningNodes, 2);
  assert.equal(Object.prototype.hasOwnProperty.call(ledger, "anomalies"), false);
  assert.equal(Object.prototype.hasOwnProperty.call(ledger, "alerts"), false);
  // 空会话(blank=true)仍是合法事实
  assert.equal(memberMap(a).get("sess-temp-a").blank.value, true);

  // 基础 fixture 全部项目负责人都没有 standdown 字段 -> unknown，不是 false
  const missing = buildTeamLedger(baseFixture());
  const miss = teamOf(missing, "ws-a");
  assert.deepEqual(memberMap(miss).get("sess-project-owner-a").stoodDown, unknown("standdown_missing"));
  assert.equal(miss.counts.stoodDown, 0);
  assert.equal(miss.counts.stoodDownUnknown, 2);

  // 显式 false 才是 known(false)
  const explicit = baseFixture();
  explicit.projectOwners.workspaces["ws-a"].primary.standdown = false;
  const exp = memberMap(teamOf(buildTeamLedger(explicit), "ws-a")).get("sess-project-owner-a");
  assert.deepEqual(exp.stoodDown, known(false));
  assert.equal(teamOf(buildTeamLedger(explicit), "ws-a").counts.stoodDownUnknown, 1);
});

test("会话矛盾态：agentAvailable:false+running:true、agentAvailable 缺失+running:true 都记 unknown 并计数", () => {
  const fixture = baseFixture();
  fixture.sessions.push(
    { sessionId: "sess-contradict", agentAvailable: false, running: true, updatedAt: 1797735500000 },
    { sessionId: "sess-running-no-agent", running: true, updatedAt: 1797735500000 },
  );
  fixture.campaigns.push({
    id: "c-x", status: "blocked", workspace: { id: "ws-a" },
    nodes: [
      { id: "n1", status: "pending", sessionId: "sess-contradict" },
      { id: "n2", status: "pending", sessionId: "sess-running-no-agent" },
    ],
  });
  const ledger = buildTeamLedger(fixture);
  const a = teamOf(ledger, "ws-a");
  const m = memberMap(a);
  assert.equal(m.get("sess-contradict").presence.state, "unknown");
  assert.equal(m.get("sess-contradict").presence.reason, "running_contradicts_not_attached");
  assert.equal(m.get("sess-contradict").activity.state, "unknown");
  assert.equal(m.get("sess-running-no-agent").presence.state, "unknown");
  assert.equal(m.get("sess-running-no-agent").presence.reason, "agentAvailable_missing");
  assert.equal(m.get("sess-running-no-agent").activity.state, "unknown");
  assert.equal(m.get("sess-running-no-agent").activity.reason, "running_without_agentAvailable");
  assert.equal(a.counts.contradictoryStates, 2);
  assert.equal(a.counts.attachedRunning, 1); // 矛盾态不算 running
  assert.equal(a.counts.presenceUnknown, 1); // 两个矛盾态单独计 contradictoryStates，不混入 presenceUnknown
});

test("subagents.listDescendants().activity 不当运行态：只认 sessionController.list.running", () => {
  const ledger = buildTeamLedger(baseFixture());
  const m = memberMap(teamOf(ledger, "ws-a"));
  // sub-a1 在 list 里 attached+idle；树里 activity:running 不能把它变 running
  assert.deepEqual(m.get("sub-a1").activity, known("idle"));
  // sub-a2 在 list 里 cold
  assert.deepEqual(m.get("sub-a2").activity, notApplicable("not_attached"));
  // 只在目录里、不在 list 的 child：running 未知，不是 running
  assert.equal(m.get("sub-catalog-only").activity.state, "unknown");
  assert.equal(m.get("sub-catalog-only").presence.state, "unknown");
});

test("只读与隐私：深冻结输入不变、输出不含 cwd/prompt/text/result/objective/token 等敏感字段", () => {
  const fixture = freezeDeep(baseFixture());
  const before = JSON.stringify(fixture);
  const ledger = buildTeamLedger(fixture);
  const after = JSON.stringify(fixture);
  assert.equal(after, before, "输入不得被修改");
  assert.equal(Object.isFrozen(fixture), true);

  const text = JSON.stringify(ledger);
  const rendered = renderTeamLedger(ledger);
  for (const secret of ["SECRET_PROMPT", "SECRET_RESULT", "SECRET_REPORT_TEXT", "SECRET_OBJECTIVE", "/Users/secret/ws-a", "12345"]) {
    assert.equal(text.includes(secret), false, `ledger 不应含 ${secret}`);
    assert.equal(rendered.includes(secret), false, `渲染不应含 ${secret}`);
  }
  for (const key of ['"cwd"', '"prompt"', '"text"', '"result"', '"tokens"', '"objective"', '"path"']) {
    assert.equal(text.includes(key), false, `ledger 不应含字段 ${key}`);
  }
  assert.equal(ledger.readOnly, true);
  assert.match(rendered, /团队只读底账/);
  assert.match(rendered, /未收回执/);
  assert.match(rendered, /unavailable/);
});

test("工作区只认显式 workspace.id：仅路径或路径样式 id 归 unbound，绝不进 workspaceId/JSON/render", () => {
  const fixture = baseFixture();
  fixture.campaigns.push({
    id: "c-path-only", status: "running",
    workspace: { path: "/Users/private-only/team-path" },
    workspaceId: "/Users/private-only/team-path",
    nodes: [{ id: "p1", status: "running", sessionId: "sess-path-node", title: "P\nTITLE\u0007X" }],
    reports: [{ id: "r", requiresAck: true, ackState: "unacked" }],
  });
  fixture.campaigns.push({
    id: "c-path-id", status: "running",
    workspace: { id: "/Users/private-only/team-id" },
    nodes: [{ id: "p2", status: "running", sessionId: "sess-path-node-2" }],
  });
  const ledger = buildTeamLedger(fixture);
  const unbound = ledger.teams.find((team) => team.workspaceId === null);
  assert.ok(unbound, "应产生 unbound 团队");
  assert.equal(unbound.campaigns.running, 2);
  assert.equal(unbound.counts.inFlight, 2);
  assert.ok(unbound.members.some((member) => member.sessionId === "sess-path-node"));
  assert.equal(unbound.members.some((member) => member.sessionId === "sess-node-a"), false);
  assert.equal(unbound.receipts.current.unacked, 1);
  assert.equal(teamOf(ledger, "ws-a").campaigns.running, 1);

  const text = JSON.stringify(ledger);
  const rendered = renderTeamLedger(ledger);
  for (const secret of ["/Users/private-only", "team-path", "team-id"]) {
    assert.equal(text.includes(secret), false, `ledger 不应含路径 ${secret}`);
    assert.equal(rendered.includes(secret), false, `渲染不应含路径 ${secret}`);
  }
  assert.equal(rendered.includes("\u0007"), false);
  assert.equal(rendered.includes("P\nTITLE"), false);
  assert.equal(unbound.tasks.find((task) => task.campaignId === "c-path-only").title, "P TITLE X");
  assert.match(rendered, /未绑定工作区/);
});

test("campaigns 来源 unavailable：campaigns/receipts 不显示 0，计数为 null；显式空数组才是 known 零", () => {
  const fixture = baseFixture();
  delete fixture.campaigns;
  const ledger = buildTeamLedger(fixture);
  const a = teamOf(ledger, "ws-a");
  assert.equal(ledger.sources.campaigns.state, "unavailable");
  assert.equal(a.campaigns.state, "unavailable");
  assert.equal(a.receipts.state, "unavailable");
  assert.equal(a.counts.inFlight, null);
  assert.equal(a.counts.staleRunningNodes, null);
  assert.equal(a.counts.runningNodesUnknownStatus, null);
  const rendered = renderTeamLedger(ledger);
  assert.doesNotMatch(rendered, /requiredAck 0/);
  assert.doesNotMatch(rendered, /unacked 0/);
  assert.doesNotMatch(rendered, /在途节点 0/);
  assert.match(rendered, /campaign：unavailable/);
  assert.match(rendered, /未收回归执：unavailable/);

  const zero = buildTeamLedger({ ...baseFixture(), campaigns: [] });
  const z = teamOf(zero, "ws-a");
  assert.equal(z.campaigns.state, "known");
  assert.equal(z.campaigns.running, 0);
  assert.equal(z.receipts.state, "known");
  assert.equal(z.receipts.current.requiredAck, 0);
  assert.equal(z.counts.inFlight, 0);
});

test("全局归属：同一 sessionId 跨队不双计，记 ownershipConflicts；同队去重不算冲突", () => {
  // 场景 1：project-owner-b 同时是 B 队项目负责人和 A 队 node-a 的 subagent 子行
  const fixture = baseFixture();
  const projectOwnerBRow = fixture.sessions.find((row) => row.sessionId === "sess-project-owner-b");
  projectOwnerBRow.origin = "subagent";
  projectOwnerBRow.parentSessionId = "sess-node-a";
  const ledger = buildTeamLedger(fixture);
  const a = teamOf(ledger, "ws-a");
  const b = teamOf(ledger, "ws-b");
  assert.equal(memberMap(a).has("sess-project-owner-b"), false, "不能进入 A 队成员表");
  assert.equal(memberMap(b).get("sess-project-owner-b").kind, "projectOwner", "B 队名册先占位，降级不覆盖");
  assert.equal(a.counts.members, 6);
  assert.equal(b.counts.members, 3);
  assert.equal(ledger.ownershipConflictCount, 1);
  assert.deepEqual(ledger.ownershipConflicts[0], {
    sessionId: "sess-project-owner-b",
    existingWorkspaceId: "ws-b",
    existingKind: "projectOwner",
    incomingWorkspaceId: "ws-a",
    incomingKind: "nativeSubagent",
    via: "session.parentSessionId",
  });
  const text = renderTeamLedger(ledger);
  assert.match(text, /归属冲突：1 条/);
  const allSessionIds = ledger.teams.flatMap((team) => team.members.map((member) => member.sessionId));
  assert.equal(new Set(allSessionIds).size, allSessionIds.length, "跨队 sessionId 必须全局唯一");

  // 场景 2：同一 session 被两个队的 campaign 节点引用
  const fixture2 = baseFixture();
  fixture2.campaigns.push({
    id: "c-b2", status: "running", workspace: { id: "ws-b" },
    nodes: [{ id: "x", status: "running", sessionId: "sess-node-a" }],
  });
  const ledger2 = buildTeamLedger(fixture2);
  assert.equal(ledger2.ownershipConflictCount, 1);
  assert.equal(ledger2.ownershipConflicts[0].existingWorkspaceId, "ws-a");
  assert.equal(ledger2.ownershipConflicts[0].incomingWorkspaceId, "ws-b");
  assert.equal(ledger2.ownershipConflicts[0].incomingKind, "managedNode");
  assert.equal(ledger2.ownershipConflicts[0].via, "campaign.node");
  assert.equal(memberMap(teamOf(ledger2, "ws-b")).has("sess-node-a"), false);
  // 冲突节点不得进入冲突侧的 tasks/inFlight，只记 conflictingTasks
  const b2 = teamOf(ledger2, "ws-b");
  const a2 = teamOf(ledger2, "ws-a");
  assert.equal(b2.tasks.length, 0);
  assert.equal(b2.counts.inFlight, 0);
  assert.equal(b2.counts.conflictingTasks, 1);
  assert.equal(a2.counts.inFlight, 1);
  assert.equal(a2.tasks.length, 1);
  const ids2 = ledger2.teams.flatMap((team) => team.members.map((member) => member.sessionId));
  assert.equal(new Set(ids2).size, ids2.length);

  // 同队重复引用：合并一行，不记冲突
  const fixture3 = baseFixture();
  fixture3.campaigns.push({
    id: "c-a7", status: "running", workspace: { id: "ws-a" },
    nodes: [{ id: "n", status: "running", sessionId: "sess-node-a" }],
  });
  const ledger3 = buildTeamLedger(fixture3);
  assert.equal(ledger3.ownershipConflictCount, 0);
  assert.equal(teamOf(ledger3, "ws-a").counts.members, 6);
});

test("跨队 running sessionId 冲突：冲突侧不入 tasks/inFlight，合法任务不受影响", () => {
  const fixture = baseFixture();
  fixture.sessions.push(
    { sessionId: "sess-shared-run", agentAvailable: true, running: true, updatedAt: 1797735560000 },
    { sessionId: "sess-b-legit", agentAvailable: true, running: true, updatedAt: 1797735560000 },
  );
  fixture.campaigns.push(
    {
      id: "c-shared-a", status: "running", workspace: { id: "ws-a" },
      nodes: [{ id: "s1", status: "running", sessionId: "sess-shared-run" }],
    },
    {
      id: "c-shared-b", status: "running", workspace: { id: "ws-b" },
      nodes: [
        { id: "s2", status: "running", sessionId: "sess-shared-run" },
        { id: "s3", status: "running", sessionId: "sess-b-legit" },
      ],
    },
  );
  const ledger = buildTeamLedger(fixture);
  const a = teamOf(ledger, "ws-a");
  const b = teamOf(ledger, "ws-b");
  assert.equal(ledger.ownershipConflictCount, 1);
  assert.deepEqual(ledger.ownershipConflicts[0], {
    sessionId: "sess-shared-run",
    existingWorkspaceId: "ws-a",
    existingKind: "managedNode",
    incomingWorkspaceId: "ws-b",
    incomingKind: "managedNode",
    via: "campaign.node",
  });
  // A 侧（先占位）照常在途：c-a1 + c-shared-a；冲突数仍为 1
  assert.equal(a.tasks.filter((task) => task.sessionId === "sess-shared-run").length, 1);
  assert.equal(a.counts.inFlight, 2);
  assert.equal(a.counts.conflictingTasks, 0);
  // B 侧：冲突共享会话不入 tasks/inFlight；合法任务 sess-b-legit 不受影响
  assert.equal(b.tasks.some((task) => task.sessionId === "sess-shared-run"), false);
  assert.equal(b.tasks.some((task) => task.sessionId === "sess-b-legit"), true);
  assert.equal(b.tasks.length, 1);
  assert.equal(b.counts.inFlight, 1);
  assert.equal(b.counts.conflictingTasks, 1);
  assert.equal(ledger.ownershipConflictCount, 1);
  // 全账本同一共享会话只出现 1 条在途
  const sharedTaskRows = ledger.teams.flatMap((team) => team.tasks.filter((task) => task.sessionId === "sess-shared-run"));
  assert.equal(sharedTaskRows.length, 1);
  assert.match(renderTeamLedger(ledger), /归属冲突未计入在途 1/);
});

test("workspaceId 优先级：显式顶层 campaign.workspaceId 优先于 workspace.id，路径样式仍拒", () => {
  const fixture = baseFixture();
  fixture.campaigns.push({
    id: "c-top", status: "running", workspaceId: "ws-top-explicit",
    workspace: { id: "ws-a", path: "/Users/secret/x" },
    nodes: [{ id: "n", status: "pending" }],
  });
  const ledger = buildTeamLedger(fixture);
  const top = teamOf(ledger, "ws-top-explicit");
  assert.ok(top, "顶层 workspaceId 应成队");
  assert.equal(top.campaigns.running, 1);
  assert.equal(teamOf(ledger, "ws-a").campaigns.running, 1);
  assert.equal(teamOf(ledger, "ws-a").campaigns.statusUnknown, 0);

  // 顶层路径样式被拒 → 用合法 workspace.id
  const f2 = baseFixture();
  f2.campaigns.push({ id: "c-top-bad", status: "running", workspaceId: "/Users/secret/nope", workspace: { id: "ws-b" }, nodes: [] });
  const l2 = buildTeamLedger(f2);
  assert.equal(teamOf(l2, "ws-b").campaigns.running, 1);
  assert.equal(JSON.stringify(l2).includes("/Users/secret/nope"), false);

  // 顶层与 workspace.id 都是路径/缺省 → unbound
  const f3 = baseFixture();
  f3.campaigns.push({ id: "c-top-onlypath", status: "running", workspaceId: "/Users/secret/only", workspace: { path: "/Users/secret/only2" }, nodes: [] });
  const l3 = buildTeamLedger(f3);
  assert.ok(l3.teams.some((team) => team.workspaceId === null));
  assert.equal(JSON.stringify(l3).includes("/Users/secret/only"), false);
});

test("subagentTrees 只收 kind:child 且 parentId 链连回 root；error/empty/外部项显式记录", () => {
  const fixture = baseFixture();
  fixture.subagentTrees = {
    "sess-node-a": {
      items: [
        { kind: "child", id: "sub-a1", parentId: "sess-node-a", depth: 1, name: "helper" },
        { kind: "child", id: "sub-a2", parentId: "sub-a1", depth: 2 },
        { kind: "child", id: "sub-catalog-only", parentId: "sub-a1", depth: 2 },
        { kind: "diagnostic", id: "diag-1", reason: "x" },
        { id: "no-kind", parentId: "sess-node-a" },
        { kind: "child", id: "foreign-child", parentId: "some-foreign-parent" },
        { kind: "child", id: "loop-1", parentId: "loop-2" },
        { kind: "child", id: "loop-2", parentId: "loop-1" },
      ],
    },
    "sess-temp-a": { items: [] },
    "sess-project-owner-a": { error: "boom\nSECRET_TREE_ERR" },
    "no-such-root": { items: [{ kind: "child", id: "x", parentId: "no-such-root" }] },
  };
  const ledger = buildTeamLedger(fixture);
  const a = teamOf(ledger, "ws-a");
  const m = memberMap(a);
  for (const bad of ["foreign-child", "loop-1", "loop-2", "diag-1", "no-kind"]) {
    assert.equal(m.has(bad), false, `${bad} 不应入队`);
  }
  assert.equal(a.counts.members, 6);
  const byRoot = new Map(ledger.subagentTrees.map((view) => [view.rootSessionId, view]));
  assert.deepEqual(byRoot.get("sess-node-a"), { rootSessionId: "sess-node-a", state: "known", accepted: 3, rejected: 3, skippedNonChild: 2 });
  assert.equal(byRoot.get("sess-temp-a").state, "empty");
  assert.equal(byRoot.get("sess-project-owner-a").state, "error");
  assert.equal(byRoot.get("sess-project-owner-a").error, "tree_error"); // 稳定错误码，不回显原文
  assert.equal(byRoot.get("no-such-root").state, "unowned_root");
  assert.equal(ledger.sources.subagents.errors, 1);
  assert.equal(ledger.sources.subagents.empty, 1);
  assert.equal(ledger.sources.subagents.providedRootsComplete, false);
  assert.ok(ledger.sources.subagents.unprobedOwnedSessions > 0);
  const renderedTrees = renderTeamLedger(ledger);
  assert.match(renderedTrees, /不视为完整覆盖/);
  // tree.error 原文（可能含路径）不得进入 JSON 或渲染
  for (const leak of ["boom", "SECRET_TREE_ERR", "/Users/"]) {
    assert.equal(JSON.stringify(ledger).includes(leak), false, `ledger 不应含 tree.error 原文 ${leak}`);
    assert.equal(renderedTrees.includes(leak), false, `渲染不应含 tree.error 原文 ${leak}`);
  }
});

test("来源全缺：四类来源为 unavailable，不伪造成 known，也不抛错", () => {
  const ledger = buildTeamLedger({ now: NOW });
  for (const key of ["sessions", "projectOwners", "campaigns", "subagents"]) {
    assert.equal(ledger.sources[key].state, ABSENCE.UNAVAILABLE, key);
  }
  assert.equal(ledger.teams.length, 0);
  assert.equal(ledger.capabilities.claims.state, ABSENCE.UNAVAILABLE);
  const text = renderTeamLedger(ledger);
  assert.match(text, /unavailable/);
  assert.match(text, /无团队/);

  // sessions 列表不可用 → 已登记成员 activity 为 unknown，不是 idle
  const partial = buildTeamLedger({
    now: NOW,
    projectOwners: baseFixture().projectOwners,
    sessions: { reason: "sessionController.list timeout" },
  });
  assert.equal(partial.sources.sessions.state, "unavailable");
  const member = partial.teams[0].members.find((m) => m.kind === "projectOwner");
  assert.equal(member.activity.state, "unknown");
  assert.equal(member.activity.reason, "sessions_list_unavailable");
  const p = partial.teams[0];
  assert.equal(p.campaigns.state, "unavailable");
  assert.equal(p.receipts.state, "unavailable");
  assert.equal(p.counts.inFlight, null);
  const partialText = renderTeamLedger(partial);
  assert.doesNotMatch(partialText, /requiredAck 0/);
  assert.match(partialText, /unavailable/);
});

test("render 截断与选项校验：成员/团队/任务省略提示；越界选项钳制；名字标题控制字符清洗", () => {
  const fixture = baseFixture();
  for (let i = 0; i < 6; i += 1) {
    fixture.campaigns.push({
      id: `c-more-${i}`, status: "running", workspace: { id: "ws-a" },
      nodes: [{ id: "n", status: "running", sessionId: `sess-more-${i}`, title: `T${i}\nBAD\u0007` }],
    });
  }
  fixture.subagentTrees["sess-node-a"].items[0].name = "helper\nEVIL\u0007";
  const ledger = buildTeamLedger(fixture);
  const a = teamOf(ledger, "ws-a");
  assert.equal(a.counts.inFlight, 7);
  const m = memberMap(a);
  assert.equal(m.get("sub-a1").name, "helper EVIL");

  const one = renderTeamLedger(ledger, { maxTeams: 1, maxMembers: 2 });
  assert.match(one, /以及 1 个团队未展开/);
  assert.match(one, /未展开/);

  const tasks5 = renderTeamLedger(ledger, { maxTasks: 5 });
  assert.match(tasks5, /其余 2 个在途任务未展开/);
  assert.equal(tasks5.includes("\u0007"), false);
  assert.equal(tasks5.includes("\nBAD"), false);
  const tasks0 = renderTeamLedger(ledger, { maxTasks: 0 });
  assert.match(tasks0, /其余 7 个在途任务未展开/);

  // 越界选项：钳制不抛错（maxTeams/maxMembers → 0，maxTasks → 上限）
  const clamped = renderTeamLedger(ledger, { maxTeams: -1, maxMembers: -5, maxTasks: 9999 });
  assert.doesNotMatch(clamped, /^\[ws-/m);
  assert.equal(clamped.includes("\u0007"), false);
  const clampedHigh = renderTeamLedger(ledger, { maxTeams: 99999, maxMembers: 99999, maxTasks: 99999 });
  assert.ok(clampedHigh.length < 8000);

  // build 端 maxMembersPerTeam 限幅
  const full = renderTeamLedger(ledger);
  assert.ok(full.length < 8000);
  const zeroMembers = buildTeamLedger({ ...baseFixture(), maxMembersPerTeam: -10 });
  assert.equal(zeroMembers.teams[0].members.length, 0);
  assert.equal(zeroMembers.teams[0].membersTruncated, 6);
  const two = buildTeamLedger({ ...baseFixture(), maxMembersPerTeam: 2 });
  assert.equal(two.teams[0].members.length, 2);
  assert.equal(two.teams[0].membersTruncated, 4);
  const huge = buildTeamLedger({ ...baseFixture(), maxMembersPerTeam: 999999 });
  assert.ok(huge.teams[0].members.length <= MAX_MEMBERS_PER_TEAM_LIMIT);
  const invalid = buildTeamLedger({ ...baseFixture(), maxMembersPerTeam: "nope" });
  assert.equal(invalid.teams[0].members.length, 6);
});
