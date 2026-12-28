import test from "node:test";
import assert from "node:assert/strict";
import { createPublicTools } from "../lib/public-surface.js";

function team(over = {}) {
  return {
    id: "team_a", workspaceId: "ws_a", workspacePath: "/ws/a", name: "研究组", charter: "只做调研",
    status: "active", maxWorkers: 2, leader: { sessionId: "team-leader-a", name: "研究组" },
    usage: { input: 10, output: 4, cached: 1, known: true },
    assignments: [], totalAssignments: 0, ...over,
  };
}

function harness({ teams = [], sessionWorkspace = async () => "/ws/a", list = null } = {}) {
  const calls = [];
  const engine = {
    teamList: () => teams,
    async teamHire(args) {
      calls.push({ method: "teamHire", args });
      return { ok: true, created: true, team: team({ id: "team_new", name: args.name, maxWorkers: args.maxWorkers }), text: "已设岗" };
    },
    teamResize(args) {
      calls.push({ method: "teamResize", args });
      return { ok: true, team: team({ maxWorkers: args.maxWorkers }), text: "已调整" };
    },
    teamFire(args) {
      calls.push({ method: "teamFire", args });
      return { ok: true, team: team({ status: "draining" }), retiredNow: false, text: "等待收口" };
    },
    async teamAssign(args) {
      calls.push({ method: "teamAssign", args });
      return { ok: true, team: team(), assignment: { id: "asg_1", state: "running" }, text: "已交办" };
    },
    resolveSessionWorkspace: sessionWorkspace,
    list: () => list || [{ id: "c1", workspace: { id: "ws_a", path: "/ws/a" }, status: "running" }],
  };
  const tools = createPublicTools({ engine, version: "test" });
  const tool = tools.find((item) => item.name === "cluster_task");
  const teamTool = tools.find((item) => item.name === "cluster_team");
  const exec = { agent: { id: "project-owner-session", name: "projectOwner", cwd: "/ws/a", principalId: "human-1" } };
  return { tool, teamTool, exec, calls, engine };
}

test("cluster_task team_list is workspace-scoped and filters by teamId", async () => {
  const h = harness({ teams: [team(), team({ id: "team_b", workspaceId: "ws_b", workspacePath: "/ws/b", name: "外组" })] });
  const listed = await h.teamTool.execute({ action: "list" }, h.exec);
  assert.equal(listed.ok, true);
  assert.equal(listed.count, 1);
  assert.equal(listed.teams[0].id, "team_a");
  assert.match(listed.text, /研究组/);
  assert.doesNotMatch(listed.text, /in=10/, "默认列表紧凑摘要不打累计 usage");
  const detailed = await h.teamTool.execute({ action: "list", teamId: "team_a" }, h.exec);
  assert.equal(detailed.ok, true);
  assert.match(detailed.text, /in=10/);

  const cross = await h.teamTool.execute({ action: "resize", teamId: "team_b", maxWorkers: 3 }, h.exec);
  assert.equal(cross.ok, false);
  assert.equal(cross.code, "TEAM_OUT_OF_WORKSPACE");
  assert.equal(h.calls.length, 0);

  const missing = await h.teamTool.execute({ action: "resize", teamId: "team_nope", maxWorkers: 3 }, h.exec);
  assert.equal(missing.ok, false);
  assert.equal(missing.code, "TEAM_NOT_FOUND");
});

test("cluster_task schema 明示 Leader 的 completed report 必须带 evidence", () => {
  const h = harness();
  assert.match(h.tool.parameters.properties.kind.description, /团队汇报类型/);
  assert.match(h.tool.parameters.properties.evidence.description, /Leader 的 report kind=completed 至少一条/);
});

test("cluster_task team_list text exposes revision, leader session, known usage, runtime and all recent assignments", async () => {
  const assignments = [1, 2, 3, 4, 5].map((index) => ({
    id: `asg_${index}`,
    state: index === 2 ? "failed" : "completed",
    summary: index === 5 ? `worker 说明：${"完整摘要".repeat(300)}` : `第 ${index} 单摘要`,
    stopReason: index === 2 ? "team_governance_violation" : null,
    usage: index === 1
      ? { input: 1, output: 2, cached: 3, known: false }
      : { input: index * 10, output: index, cached: 0, known: true },
  }));
  const h = harness({
    teams: [
      team({
        revision: 7, assignments, totalAssignments: 5,
        usage: { input: 100, output: 20, cached: 30, known: false },
        runtime: { memberCount: 1, runningMembers: 0, violations: 2 },
      }),
      team({ id: "team_draining", name: "收口组", status: "draining", revision: 3 }),
      team({ id: "team_retired", name: "退役组", status: "retired", revision: 9 }),
    ],
  });
  const listed = await h.teamTool.execute({ action: "list" }, h.exec);
  assert.equal(listed.ok, true);
  assert.equal(listed.count, 2, "默认只列 active 与 draining，不列 retired");
  assert.equal(listed.activeCount, 1);
  assert.equal(listed.drainingCount, 1);
  assert.equal(listed.retiredCount, 0, "计数与默认 teams 数组一致");
  assert.match(listed.text, /active 1 · draining 1 · retired 0/);
  assert.match(listed.text, /asg_5｜completed/);
  assert.match(listed.text, /完整摘要.{0,4}…/, "默认紧凑摘要截断到 ≤160 字");
  assert.doesNotMatch(listed.text, /累计用量 in=100/);
  assert.doesNotMatch(listed.text, /治理违规历史/);
  const detailed = await h.teamTool.execute({ action: "list", teamId: "team_a" }, h.exec);
  assert.equal(detailed.ok, true);
  const text = detailed.text;
  assert.match(text, /revision 7/);
  assert.match(text, /team-leader-a/);
  assert.match(text, /累计用量 in=100 out=20 cached=30 known=false（含未知，不当 0）/);
  assert.match(text, /runtime：成员 1（running 0）· 治理违规 2/);
  for (let index = 1; index <= 5; index += 1) {
    assert.match(text, new RegExp(`asg_${index}｜`), `recent assignment asg_${index} must be visible`);
  }
  assert.match(text, /asg_1｜completed｜用量 in=1 out=2 cached=3 known=false（含未知，不当 0）/);
  assert.match(text, /asg_2｜failed｜用量 in=20 out=2 cached=0 known=true｜stop team_governance_violation/);
  assert.ok(text.includes(`worker 说明：${"完整摘要".repeat(300)}`), "teamId 详情不截断 worker 摘要");
});

test("cluster_team list 回读 closeout：已报待收口、等待原因/轮次/截止与终态回执不混淆", async () => {
  const h = harness({
    teams: [team({
      assignments: [
        {
          id: "a-reported", state: "running", summary: "Leader 已报告但 worker 仍 running",
          closeout: {
            phase: "reported_waiting_closeout", reason: "final_report_received",
            rounds: 1, maxRounds: 8, waitDeadlineAt: "2026-12-22T05:10:00.000Z",
            reportId: "team-report-closeout-1",
          },
        },
        {
          id: "a-receipt", state: "failed", summary: "追等超时", stopReason: "follow_up_wait_timeout",
          closeout: {
            phase: "settled", settledState: "failed",
            receipt: { deliveryState: "failed", attempts: 2, retryable: true, error: "no_agent" },
          },
        },
        {
          id: "a-wait", state: "running", summary: "等待追等",
          closeout: { phase: "waiting_follow_up", reason: "members_running", rounds: 3, maxRounds: 8 },
        },
      ],
      totalAssignments: 3,
    })],
  });
  const listed = await h.teamTool.execute({ action: "list", teamId: "team_a" }, h.exec);
  assert.equal(listed.ok, true, JSON.stringify(listed));
  assert.match(listed.text, /已报待收口/);
  assert.match(listed.text, /原因 final_report_received/);
  assert.match(listed.text, /轮 1\/8/);
  assert.match(listed.text, /截止 2026-12-22T05:10:00\.000Z/);
  assert.match(listed.text, /report team-report-closeout-1/);
  assert.match(listed.text, /等待追等/);
  assert.match(listed.text, /轮 3\/8/);
  assert.match(listed.text, /终态回执 failed attempts=2 error=no_agent/);
  assert.match(listed.text, /终态回执/);
  assert.match(listed.nextAction.text, /报告不等于关闭/);
});

test("cluster_team list 回读持久治理违规历史与补催次数，历史仅审计不阻断后续交办", async () => {
  const h = harness({
    teams: [team({
      assignments: [
        {
          id: "a-reminded", state: "running", summary: "缺报告后补催",
          closeout: { phase: "waiting_final_report", reason: "report_reminder_sent", reportReminders: 1 },
        },
        {
          id: "a-settled", state: "failed", summary: "两次补催仍缺报告", stopReason: "final_report_missing",
          closeout: { phase: "settled", receipt: { deliveryState: "delivered", attempts: 1, reportReminders: 2 } },
        },
      ],
      violations: [
        { code: "member_forbidden_tool", at: "2026-01-01T00:00:00.000Z", subagentId: "sub-1", tool: "shell", callId: "call-1" },
        { code: "member_event_missing", at: "2026-01-01T00:01:00.000Z", subagentId: "sub-2" },
      ],
      totalAssignments: 2,
    })],
  });
  const listed = await h.teamTool.execute({ action: "list", teamId: "team_a" }, h.exec);
  assert.equal(listed.ok, true, JSON.stringify(listed));
  assert.match(listed.text, /治理违规历史 2 条（持久保留，重启不清空）/);
  assert.match(listed.text, /member_forbidden_tool｜subagent sub-1｜tool shell｜callId call-1/);
  assert.match(listed.text, /member_event_missing｜subagent sub-2/);
  assert.match(listed.text, /提示：以上为历史审计记录，不影响后续交办/);
  assert.match(listed.text, /补催 1 次/);
  assert.match(listed.text, /终态回执 delivered attempts=1 补催=2/);
  assert.match(listed.nextAction.text, /报告不等于关闭/);
});

test("cluster_team list 对仅有旧 team_governance_violation 交办、无 violations 字段的团队显示旧历史缺失与下一步", async () => {
  const h = harness({
    teams: [team({
      assignments: [
        {
          id: "asg_old_1", state: "failed", stopReason: "team_governance_violation",
          summary: "旧治理失败，无细分字段", startedAt: "2026-01-01T00:00:00.000Z",
          endedAt: "2026-01-01T00:05:00.000Z",
        },
      ],
      totalAssignments: 1,
    })],
  });
  const listed = await h.teamTool.execute({ action: "list", teamId: "team_a" }, h.exec);
  assert.equal(listed.ok, true, JSON.stringify(listed));
  assert.match(listed.text, /治理违规历史 1 条（持久保留，重启不清空）/);
  assert.match(listed.text, /旧历史信息缺失（旧交办仅可证 stopReason=team_governance_violation，无细分违规字段）/);
  assert.match(listed.text, /assignment asg_old_1/);
  assert.match(listed.text, /at 2026-01-01T00:05:00\.000Z/);
  assert.match(listed.text, /提示：以上为历史审计记录，不影响后续交办/);
  assert.doesNotMatch(listed.text, /member_forbidden_tool|subagent sub-/);
});

test("cluster_team list 已有持久 violations 时不把旧治理失败交办重复计入", async () => {
  const h = harness({
    teams: [team({
      assignments: [
        {
          id: "asg_old_1", state: "failed", stopReason: "team_governance_violation",
          endedAt: "2026-01-01T00:05:00.000Z",
        },
      ],
      violations: [
        { code: "member_forbidden_tool", at: "2026-01-01T00:00:00.000Z", subagentId: "sub-1", tool: "shell", callId: "call-1" },
        { code: "member_event_missing", at: "2026-01-01T00:01:00.000Z", subagentId: "sub-2" },
      ],
      totalAssignments: 1,
    })],
  });
  const listed = await h.teamTool.execute({ action: "list", teamId: "team_a" }, h.exec);
  assert.equal(listed.ok, true, JSON.stringify(listed));
  assert.match(listed.text, /治理违规历史 2 条（持久保留，重启不清空）/);
  assert.match(listed.text, /member_forbidden_tool｜subagent sub-1｜tool shell｜callId call-1/);
  assert.doesNotMatch(listed.text, /旧历史信息缺失/);
});

test("cluster_task team management routes through one 项目负责人 entry with explicit workspace and audit actor", async () => {
  const h = harness();
  const hired = await h.teamTool.execute({ action: "hire", name: "验收组", charter: "核对证据", maxWorkers: 3 }, h.exec);
  assert.equal(hired.ok, true);
  assert.equal(hired.team.id, "team_new");
  assert.deepEqual(h.calls[0].args, {
    workspaceId: "ws_a", workspacePath: "/ws/a", name: "验收组", charter: "核对证据",
    maxWorkers: 3, leaderName: null, sponsorSessionId: "project-owner-session", actor: h.calls[0].args.actor,
  });
  assert.match(h.calls[0].args.actor.principalId, /project-owner-session/);
});

test("cluster_task team_resize/fire/assign forward exact controls and surface failures", async () => {
  const h = harness({ teams: [team()] });
  const resized = await h.teamTool.execute({ action: "resize", teamId: "team_a", maxWorkers: 4 }, h.exec);
  assert.equal(resized.ok, true);
  assert.deepEqual(h.calls[0], { method: "teamResize", args: { teamId: "team_a", maxWorkers: 4, actor: h.calls[0].args.actor } });

  const fired = await h.teamTool.execute({ action: "fire", teamId: "team_a", reason: "转交别的组" }, h.exec);
  assert.equal(fired.ok, true);
  assert.equal(fired.retiredNow, false);
  assert.equal(h.calls[1].args.reason, "转交别的组");

  const assigned = await h.tool.execute({ action: "start", teamId: "team_a", goal: "检查 diff", doneWhen: "每项有证据" }, h.exec);
  assert.equal(assigned.ok, true);
  assert.equal(assigned.assignment.id, "asg_1");
  assert.equal(h.calls[2].args.goal, "检查 diff");
  assert.equal(h.calls[2].args.doneWhen, "每项有证据");
});

test("cluster_task team_hire refuses when the caller workspace cannot be resolved", async () => {
  const h = harness({ sessionWorkspace: async () => "" });
  h.exec.agent.cwd = "";
  const result = await h.teamTool.execute({ action: "hire", name: "研究组", charter: "调研" }, h.exec);
  assert.equal(result.ok, false);
  assert.equal(result.code, "TEAM_WORKSPACE_UNRESOLVED");
  assert.equal(h.calls.length, 0);
});

test("cluster_task team_hire failure surfaces the residual createdSessionId", async () => {
  const h = harness();
  h.engine.teamHire = async () => ({
    ok: false,
    code: "team_leader_session_unattached",
    status: 502,
    error: "Leader 会话 s-residual 已创建但未挂到 workspace，未登记团队。",
    createdSessionId: "s-residual",
  });
  const result = await h.teamTool.execute({ action: "hire", name: "未挂载组", charter: "核对证据" }, h.exec);
  assert.equal(result.ok, false);
  assert.equal(result.code, "team_leader_session_unattached");
  assert.equal(result.createdSessionId, "s-residual");
  assert.match(result.error, /s-residual/);
});
