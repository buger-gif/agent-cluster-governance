// 夜间隔离开发（未写入主仓库）：Leader 向残留成员发消息父链兜底 + 有终局报告的超时不误判 failed。
import test from "node:test";
import assert from "node:assert/strict";
import { makeEngine, makeRunner, withTempDir } from "./fake-runner.mjs";
import { createTeamReportTools } from "../lib/team-report.js";

const AT = "2026-12-25T15:00:00.000Z";

test("isLeaderTeamMemberTarget：sessionId 可匹配；批次轮转后内存名册没有的成员可按宿主父链确认为本人后代放行；他人子代理与自身仍拒绝", (t) => {
  const tmp = withTempDir("n1-send-target-");
  t.after(() => tmp.cleanup());
  const { engine } = makeEngine(tmp.dir, makeRunner());
  const team = engine.teamRoster.hire({
    workspaceId: "ws-x", workspacePath: tmp.dir, name: "团队", charter: "测试", maxWorkers: 2,
    leaderSessionId: "lead-s1", sponsorSessionId: "sponsor-s1", at: AT,
  });
  assert.ok(team);

  const liveAgents = {
    "w-old-sid": { id: "w-old-sid", status: "running", session: { id: "w-old-sid", header: { parentSession: "lead-s1", label: "old-worker" } } },
    "w-grand-sid": { id: "w-grand-sid", status: "running", session: { id: "w-grand-sid", header: { parentSession: "w-old-sid", label: "grand-child" } } },
    "w-other-sid": { id: "w-other-sid", status: "running", session: { id: "w-other-sid", header: { parentSession: "other-lead-sid", label: "other-worker" } } },
  };
  const agentsSvc = { list: () => Object.values(liveAgents), get: (id) => liveAgents[id] || null };
  // 内存 team.members 为空（模拟批次已轮转或子代理不在当前 runtime.members）
  engine.runner.teams = { peek: () => ({ status: "open", members: [] }) };
  const origGet = engine.ctx.get.bind(engine.ctx);
  engine.ctx.get = (name) => (name === "agents" ? agentsSvc : origGet(name));

  assert.equal(engine.isLeaderTeamMemberTarget("lead-s1", "w-old-sid"), true, "直接父会话为本 Leader 的残留 worker 放行（按 sessionId）");
  assert.equal(engine.isLeaderTeamMemberTarget("lead-s1", "w-grand-sid"), true, "孙代理父链回查到本 Leader 放行");
  assert.equal(engine.isLeaderTeamMemberTarget("lead-s1", "old-worker"), true, "按 label 匹配同样过父链核验");
  assert.equal(engine.isLeaderTeamMemberTarget("lead-s1", "w-other-sid"), false, "别人的子代理禁止发消息");
  assert.equal(engine.isLeaderTeamMemberTarget("lead-s1", "lead-s1"), false, "Leader 给自己发禁止");
  assert.equal(engine.isLeaderTeamMemberTarget("lead-s1", "lead"), false, "保留名 lead 禁止");

  // 当前内存名册里有 sessionId 字段也能直接匹配
  engine.runner.teams.peek = () => ({ status: "open", members: [{ sessionId: "m-sess-9", activity: "running" }] });
  assert.equal(engine.isLeaderTeamMemberTarget("lead-s1", "m-sess-9"), true, "runtime member.sessionId 字段直接匹配");
});

test("watcher 结算：follow_up_wait_timeout 但已有合格 completed 报告时按 completed 收口（不记 failed）并叫停残留成员；无报告的超时仍按 failed", async (t) => {
  const tmp = withTempDir("n1-fut-completed-");
  t.after(() => tmp.cleanup());
  const { engine } = makeEngine(tmp.dir, makeRunner(), { teamWatchTimeoutMs: 60_000, teamFollowUpTimeoutMs: 50 });
  engine.disposed = false; engine.quarantined = false; engine.readOnly = false;
  const team = engine.teamRoster.hire({ workspaceId: "ws-fut", workspacePath: tmp.dir, name: "补扫", charter: "补扫", maxWorkers: 2, leaderSessionId: "lead-fut", sponsorSessionId: "sponsor-fut", at: AT });
  const a1 = engine.teamRoster.beginAssignment({ teamId: team.id, goal: "g", doneWhen: "d", at: AT }).assignment;
  assert.equal(engine.persistTeamState(), true);

  // Leader 通过真实 team_report 工具提交合格终局报告（写 journal + closeout）
  engine.steerSession = async () => ({ delivered: true });
  const reportTool = createTeamReportTools({ engine, stateDir: tmp.dir }).find((x) => x.name === "cluster_team_report");
  const rep = await reportTool.execute({
    kind: "completed", text: "已完成有效分片合并，放弃超时未回分片", evidence: ["work/ledger.json"],
  }, { agent: { sessionId: "lead-fut", id: "lead-fut" } });
  assert.equal(rep.ok, true, JSON.stringify(rep).slice(0, 200));
  const rptId = rep.reportId;

  const interrupted = [];
  let calls = 0;
  engine.waitTeamTurnBounded = async () => { calls += 1; return calls === 1 ? { timedOut: false, waited: { end: { seq: 5, reason: { kind: "completed" } } } } : { timedOut: true }; };
  engine.runner.leadFollowUpPending = async () => ({ hold: true, reason: "members_running" });
  engine.runner.reconcileTeamRoster = async () => {};
  engine.runner.tracker = { clearTurnIfIdle: () => {}, mark: () => ({ seq: 9 }), snapshot: () => ({ text: "终局文本" }) };
  engine.runner.teams = {
    peek: () => ({ status: "open", members: [{ subagentId: "w-stuck-1", activity: "running" }] }),
    snapshotTeamUsage: () => null,
    beginTeamAssignment: () => {},
  };
  engine.ctx.get = ((orig) => (n) => n === "subagents"
    ? { interrupt: (mid) => { interrupted.push(mid); return { ok: true }; } }
    : n === "agents" ? { get: (id) => (id === "lead-fut" ? { id, status: "idle" } : null) } : orig(n))(engine.ctx.get.bind(engine.ctx));
  await engine.watchTeamAssignment({ teamId: team.id, assignmentId: a1.id, sessionId: "lead-fut", baseline: { seq: 0 }, beforeTokens: { known: true } });
  const settled = engine.teamRoster.get(team.id).assignments.find((x) => x.id === a1.id);
  assert.equal(settled.state, "completed", "有合格 completed 报告时 follow_up_wait_timeout 不得判 failed");
  assert.equal(settled.stopReason || null, null);
  assert.equal(settled.closeout.reportId, rptId);
  assert.equal(settled.closeout.followUpSkippedReason, "follow_up_wait_timeout_with_final_report");
  assert.deepEqual(interrupted, ["w-stuck-1"], "收口时顺便叫停了卡死的残留 worker");
});
