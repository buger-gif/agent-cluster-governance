// 夜间隔离开发（未写入主仓库）：Leader 显式放弃未回成员分片（abandonPendingMembers=true）立即 completed 收口回归。
import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { homedir } from "node:os";
import { createTeamReportTools } from "../lib/team-report.js";
import { makeEngine, makeRunner, withTempDir } from "./fake-runner.mjs";

const AT = "2026-12-25T21:30:00.000Z";

async function officialValidator() {
  try {
    const p = join(homedir(), ".dsh/runtime/node_modules/@deepseek-ai/dsh-tools/lib/types/json-schema.js");
    return (await import(pathToFileURL(p).href)).validateJsonSchemaValue;
  } catch { return null; }
}

test("abandonPendingMembers 参数校验：非 boolean 422；非 completed 同用 422 不落账；completed 记录 closeout 标记且过官方 schema", async (t) => {
  const validate = await officialValidator();
  const tmp = withTempDir("n1-abandon-args-");
  t.after(() => tmp.cleanup());
  const { engine } = makeEngine(tmp.dir, makeRunner());
  engine.disposed = false; engine.quarantined = false; engine.readOnly = false;
  const team = engine.teamRoster.hire({ workspaceId: "ws-n1", workspacePath: tmp.dir, name: "补扫组", charter: "补扫", maxWorkers: 2, leaderSessionId: "lead-n1a", sponsorSessionId: "sponsor-n1", at: AT });
  engine.teamRoster.beginAssignment({ teamId: team.id, goal: "g", doneWhen: "d", at: AT });
  engine.steerSession = async () => ({ delivered: true });

  const reportTool = createTeamReportTools({ engine, stateDir: tmp.dir }).find((x) => x.name === "cluster_team_report");
  const exec = { agent: { sessionId: "lead-n1a", id: "lead-n1a" } };

  const badType = await reportTool.execute({ kind: "completed", text: "x", evidence: ["work/a.json"], abandonPendingMembers: "yes" }, exec);
  assert.equal(badType.ok, false);
  assert.equal(badType.status, 422);
  if (validate) assert.deepEqual(validate(reportTool.output.schema, badType), []);

  const badKind = await reportTool.execute({ kind: "progress", text: "x", evidence: ["work/a.json"], abandonPendingMembers: true }, exec);
  assert.equal(badKind.ok, false);
  assert.equal(badKind.status, 422);
  if (validate) assert.deepEqual(validate(reportTool.output.schema, badKind), []);

  const okR = await reportTool.execute({ kind: "completed", text: "已完成主报告并合并有效分片，1 个超时 worker 分片放弃", evidence: ["work/MANIFEST.json"], abandonPendingMembers: true }, exec);
  assert.equal(okR.ok, true, JSON.stringify(okR).slice(0, 200));
  if (validate) assert.deepEqual(validate(reportTool.output.schema, okR), []);
  const freshA = engine.teamRoster.get(team.id).assignments[0];
  assert.equal(freshA.state, "running", "工具写入后 assignment 仍等 watcher 正式结算，不由工具直接改 completed");
  assert.equal(freshA.closeout.abandonPendingMembers, true);

  // 不传参数的普通 completed 报告 closeout 不带该标记（默认旧行为不变，另起一队避免 team_busy）
  const team2 = engine.teamRoster.hire({ workspaceId: "ws-n1", workspacePath: tmp.dir, name: "对照组", charter: "对照", maxWorkers: 1, leaderSessionId: "lead-n1b", sponsorSessionId: "sponsor-n1", at: AT });
  const a2 = engine.teamRoster.beginAssignment({ teamId: team2.id, goal: "g2", doneWhen: "d", at: AT }).assignment;
  const normalNote = engine.noteTeamFinalReportReceived({ teamId: team2.id, assignmentId: a2.id, reportId: "r-plain", text: "普通终局报告", evidence: ["work/M.json"], at: new Date().toISOString() });
  assert.equal(normalNote.abandonPendingMembers, undefined);
});

test("端到端：残留成员仍 running 且 Leader 交 abandonPendingMembers=true 的 completed 报告后，watcher 零追等立即叫停成员并 completed 收口", async (t) => {
  const tmp = withTempDir("n1-abandon-e2e-");
  t.after(() => tmp.cleanup());
  const { engine } = makeEngine(tmp.dir, makeRunner(), { teamWatchTimeoutMs: 60_000, teamFollowUpTimeoutMs: 10_000 });
  engine.disposed = false; engine.quarantined = false; engine.readOnly = false;
  const team = engine.teamRoster.hire({ workspaceId: "ws-n1e", workspacePath: tmp.dir, name: "差异归因组", charter: "归因", maxWorkers: 3, leaderSessionId: "lead-n1e", sponsorSessionId: "sponsor-n1e", at: AT });
  const a1 = engine.teamRoster.beginAssignment({ teamId: team.id, goal: "归因任务", doneWhen: "完成报告", at: AT }).assignment;
  assert.equal(engine.persistTeamState(), true);

  const interruptedIds = [];
  let holdChecks = 0;
  let waitCalls = 0;
  const leadAgent = { id: "lead-n1e", status: "idle" };
  engine.ctx.get = ((orig) => (name) => {
    if (name === "subagents") return { interrupt: (mid) => { interruptedIds.push(mid); return { ok: true }; } };
    if (name === "agents") return { get: (id) => (id === "lead-n1e" ? leadAgent : null) };
    return orig(name);
  })(engine.ctx.get.bind(engine.ctx));

  engine.waitTeamTurnBounded = async () => {
    waitCalls += 1;
    // 首次等 Leader 回合结束立即返回；若代码意外进入追等再调用，直接报超时以暴露慢路径
    return waitCalls === 1
      ? { timedOut: false, waited: { end: { seq: 5, reason: { kind: "completed" } } } }
      : { timedOut: true };
  };
  engine.runner.leadFollowUpPending = async () => { holdChecks += 1; return { hold: true, reason: "members_running" }; };
  engine.runner.reconcileTeamRoster = async () => {};
  engine.runner.tracker = { clearTurnIfIdle: () => {}, mark: () => ({ seq: 9 }), snapshot: () => ({ text: "终局摘要" }) };
  engine.runner.teams = {
    peek: () => ({ status: "open", members: [
      { subagentId: "m-run-1", activity: "running" },
      { subagentId: "m-run-2", activity: "running" },
      { subagentId: "m-idle-3", activity: "idle" },
    ] }),
    snapshotTeamUsage: () => null,
    beginTeamAssignment: () => {},
  };
  engine.steerSession = async () => ({ delivered: true });

  // 1) Leader 通过真实 team_report 工具提交带 abandonPendingMembers=true 的 completed 报告
  const reportTool = createTeamReportTools({ engine, stateDir: tmp.dir }).find((x) => x.name === "cluster_team_report");
  const rep = await reportTool.execute({
    kind: "completed",
    text: "q5 差异归因已合并其余分片完成；1 分片 worker 超盒未回明确放弃该分片结果。",
    evidence: ["work/q5/MANIFEST.json"],
    abandonPendingMembers: true,
  }, { agent: { sessionId: "lead-n1e", id: "lead-n1e" } });
  assert.equal(rep.ok, true, JSON.stringify(rep).slice(0, 200));

  // 2) watcher 观察并立即收口
  await engine.watchTeamAssignment({ teamId: team.id, assignmentId: a1.id, sessionId: "lead-n1e", baseline: { seq: 0 }, beforeTokens: { known: true } });

  const finalA = engine.teamRoster.get(team.id).assignments.find((x) => x.id === a1.id);
  assert.equal(finalA.state, "completed", "必须以 completed 正式收口而非 failed/cancelled");
  assert.equal(finalA.stopReason || null, null, "正常 completed 不带失败 stopReason");
  assert.deepEqual(interruptedIds.sort(), ["m-run-1", "m-run-2"], "只叫停本队仍在 running 的 2 个成员，不动 idle 成员");
  assert.equal(holdChecks, 0, "放弃残留成员时不进入 leadFollowUpPending 追等");
  assert.equal(waitCalls, 1, "除首次等 Leader 回合外不再做任何追等 waitTeamTurnBounded");
  assert.equal(finalA.closeout.phase, "settled");
  assert.equal(finalA.closeout.abandonPendingMembers, true);
  assert.equal(finalA.closeout.interruptedMemberCount, 2);
  assert.equal(finalA.closeout.followUpSkippedReason, "abandon_pending_members");
  assert.equal(finalA.closeout.reportId, rep.reportId);
  assert.match(finalA.closeout.reportSummary, /q5 差异归因/);
});
