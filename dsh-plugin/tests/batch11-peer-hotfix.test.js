// 两位在跑负责人 03:18 实测反馈热修回归：stop/view assignment 输出 schema、team list 紧凑、
// stop 顺带叫停成员、终局 progress 补催后收口、信封失败自动重试不进真人关口。
import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, appendFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { homedir } from "node:os";
import { createClusterTools } from "../lib/tools.js";
import { teamReportJournalPath } from "../lib/team-report.js";
import { makeEngine, makeRunner, withTempDir } from "./fake-runner.mjs";

const AT = "2026-12-25T03:30:00.000Z";

async function loadOfficialValidator() {
  const p = join(homedir(), ".dsh/runtime/node_modules/@deepseek-ai/dsh-tools/lib/types/json-schema.js");
  try { return (await import(pathToFileURL(p).href)).validateJsonSchemaValue; } catch { return null; }
}

test("cluster_task view/stop 传 assignmentId 的返回严格通过宿主官方 output.schema 校验（修 config/mode/owner matched 0）", async (t) => {
  const validate = await loadOfficialValidator();
  if (!validate) {
    t.skip("本机未安装 DSH runtime，跳过宿主官方 output.schema 校验");
    return;
  }
  const tmp = withTempDir("b11-schema-");
  t.after(() => tmp.cleanup());
  const wsPath = join(tmp.dir, "ws"); mkdirSync(wsPath, { recursive: true });
  const { engine, store } = makeEngine(tmp.dir, makeRunner());
  engine.disposed = false; engine.quarantined = false; engine.readOnly = false;
  store.saveCampaign({
    id: "c-b11-s", title: "s", objective: "s", status: "running", stage: "S2", workspaceId: "ws-b11", workspace: { id: "ws-b11", path: wsPath },
    createdAt: AT, updatedAt: AT, nodes: [], units: [], reports: [], events: [], policy: {}, supervisor: null,
  });
  assert.equal(engine.claimProjectOwner({ workspaceId: "ws-b11", sessionId: "owner-b11", agentName: "负责人" }).ok, true);
  const team = engine.teamRoster.hire({ workspaceId: "ws-b11", workspacePath: wsPath, name: "Schema 测试组", charter: "测试", maxWorkers: 2, leaderSessionId: "lead-b11", sponsorSessionId: "owner-b11", at: AT });
  const a1 = engine.teamRoster.beginAssignment({ teamId: team.id, goal: "g", doneWhen: "d", at: AT }).assignment;
  assert.equal(engine.persistTeamState(), true);

  const tools = createClusterTools({ engine, version: "test", withPublicTeam: true });
  const taskTool = tools.find((x) => x.name === "cluster_task");
  const teamTool = tools.find((x) => x.name === "cluster_team");
  assert.ok(taskTool && teamTool);
  const exec = { agent: { id: "owner-b11", cwd: wsPath } };

  const v = await taskTool.execute({ action: "view", taskId: a1.id }, exec);
  assert.equal(v.ok, true);
  assert.deepEqual(validate(taskTool.output.schema, v), [], "view assignment 输出通过官方 schema");

  const st = await taskTool.execute({ action: "stop", taskId: a1.id, reason: "测试提前止损释放团队" }, exec);
  assert.equal(st.ok, true);
  assert.deepEqual(validate(taskTool.output.schema, st), [], "stop assignment 成功输出通过官方 schema");
  assert.equal(engine.teamRoster.get(team.id).assignments.find((x) => x.id === a1.id).state, "failed");

  const badStop = await taskTool.execute({ action: "stop", taskId: a1.id, reason: "" }, exec);
  assert.equal(badStop.ok, false);
  assert.deepEqual(validate(taskTool.output.schema, badStop), [], "stop 失败输出也通过官方 schema");
});

test("cluster_team list 在 8 队 × 10 长报告场景下不输出历史报告原文，结构化 teams 也不带 assignments 数组", async (t) => {
  const tmp = withTempDir("b11-compact-");
  t.after(() => tmp.cleanup());
  const wsPath = join(tmp.dir, "ws"); mkdirSync(wsPath, { recursive: true });
  const { engine, store } = makeEngine(tmp.dir, makeRunner());
  store.saveCampaign({
    id: "c-tc", title: "tc", objective: "tc", status: "running", stage: "S2", workspaceId: "ws-tc", workspace: { id: "ws-tc", path: wsPath },
    createdAt: AT, updatedAt: AT, nodes: [], units: [], reports: [], events: [], policy: {}, supervisor: null,
  });
  assert.equal(engine.claimProjectOwner({ workspaceId: "ws-tc", sessionId: "owner-tc", agentName: "负责人" }).ok, true);
  const SECRET_TAIL = `MARKER_AFTER_CHAR_250_${"Z".repeat(300)}`;
  let firstTeamId = null;
  for (let i = 0; i < 8; i += 1) {
    const tm = engine.teamRoster.hire({ workspaceId: "ws-tc", workspacePath: wsPath, name: `团队${i}`, charter: "执行", maxWorkers: 2, leaderSessionId: `lead-tc-${i}`, sponsorSessionId: "owner-tc", at: AT });
    if (!firstTeamId) firstTeamId = tm.id;
    for (let k = 0; k < 9; k += 1) {
      const a = engine.teamRoster.beginAssignment({ teamId: tm.id, goal: `g${k}`, doneWhen: "d", at: AT }).assignment;
      engine.teamRoster.finishAssignment({ teamId: tm.id, assignmentId: a.id, state: "completed", summary: `${"前".repeat(260)}${SECRET_TAIL}`, at: AT });
    }
    const running = engine.teamRoster.beginAssignment({ teamId: tm.id, goal: "在跑", doneWhen: "d", at: AT }).assignment;
    assert.ok(running?.id);
  }
  assert.equal(engine.persistTeamState(), true);
  const tools = createClusterTools({ engine, version: "test", withPublicTeam: true });
  const teamTool = tools.find((x) => x.name === "cluster_team");
  const exec = { agent: { id: "owner-tc", cwd: wsPath } };

  for (const args of [{ action: "list" }, { action: "list", status: "all" }]) {
    const r = await teamTool.execute(args, exec);
    assert.equal(r.ok, true);
    assert.equal(r.text.includes(SECRET_TAIL), false, `text 不含长报告尾段原文（args=${JSON.stringify(args)}）`);
    assert.equal(JSON.stringify(r.teams || []).includes(SECRET_TAIL), false, "默认 teams 字段不含长报告原文");
    if (!args.teamId) {
      for (const tm of r.teams || []) {
        assert.equal(tm.assignments, undefined, "默认 list 的 teams 元素不内嵌 assignments 历史数组");
      }
    }
    assert.ok(r.text.length < 5000, `8 队 text 总长度 ${r.text.length} < 5000`);
    assert.ok(JSON.stringify(r.teams || []).length < 6000, `teams JSON 长度 ${JSON.stringify(r.teams || []).length} < 6000`);
  }
});

test("手动 stopTeamAssignment 用 Leader 祖先权限尽力叫停该队在跑成员，interrupt 报错不影响 stop 成功", async (t) => {
  const tmp = withTempDir("b11-stop-int-");
  t.after(() => tmp.cleanup());
  const wsPath = join(tmp.dir, "ws"); mkdirSync(wsPath, { recursive: true });
  const { engine } = makeEngine(tmp.dir, makeRunner());
  engine.disposed = false; engine.quarantined = false; engine.readOnly = false;
  const team = engine.teamRoster.hire({ workspaceId: "ws-si", workspacePath: wsPath, name: "停止组", charter: "执行", maxWorkers: 3, leaderSessionId: "lead-si", at: AT });
  engine.teamRoster.beginAssignment({ teamId: team.id, goal: "g", doneWhen: "d", at: AT });
  assert.equal(engine.persistTeamState(), true);
  const interrupts = [];
  const leaderAgent = { id: "lead-si", session: { id: "lead-si" } };
  engine.runner.teams = { ...(engine.runner.teams || {}), peek: () => ({ members: [{ subagentId: "m-1", activity: "running" }, { subagentId: "m-2", activity: "running" }, { subagentId: "m-3", activity: "inactive" }] }) };
  const origGet = engine.ctx.get.bind(engine.ctx);
  engine.ctx.get = (name) => {
    if (name === "subagents") return { interrupt: (target, opts) => { interrupts.push({ target, opts }); } };
    if (name === "agents") return { get: (id) => (id === "lead-si" ? leaderAgent : null) };
    return origGet(name);
  };
  const id = engine.teamRoster.get(team.id).assignments[0].id;
  const res = engine.stopTeamAssignment({ assignmentId: id, reason: "提前止损" });
  const res2 = res;
  assert.ok(res2.ok);
  assert.equal(interrupts.length, 2, "只对 running 成员发 interrupt（inactive 成员不发）");
  assert.deepEqual(interrupts.map((x) => x.target), ["m-1", "m-2"]);
  for (const call of interrupts) {
    assert.equal(call.opts.kind, "ancestor");
    assert.equal(call.opts.agent, leaderAgent, "借 Leader 祖先身份权限调用");
  }
  assert.equal(res2.interruptedMembers, 2);
  assert.match(res2.text, /停止请求/);

  // interrupt 服务抛错时，assignment stop 仍然成功落盘
  engine.ctx.get = ((orig) => (name) => {
    if (name === "subagents") return { interrupt: () => { throw new Error("interrupt service down"); } };
    return orig(name);
  })(engine.ctx.get.bind(engine.ctx));
  const id2 = engine.teamRoster.beginAssignment({ teamId: team.id, goal: "g2", doneWhen: "d", at: AT }).assignment.id;
  const res3 = engine.stopTeamAssignment({ assignmentId: id2, reason: "第二次停止遇中断服务故障" });
  assert.equal(res3.ok, true);
  assert.equal(engine.teamRoster.get(team.id).assignments.find((x) => x.id === id2).state, "failed");
});

test("补催前 progress 不算终局报告；补催后再次交 progress 直接视为终局确认报告", async (t) => {
  const tmp = withTempDir("b11-progress-");
  t.after(() => tmp.cleanup());
  const { engine } = makeEngine(tmp.dir, makeRunner());
  const team = engine.teamRoster.hire({ workspaceId: "ws-pg", workspacePath: tmp.dir, name: "零包组", charter: "审计", maxWorkers: 1, leaderSessionId: "lead-pg", at: AT });
  const a1 = engine.teamRoster.beginAssignment({ teamId: team.id, goal: "找漏洞，允许 0 包", doneWhen: "有报告或 0 包结论", at: AT }).assignment;
  const dir = engine.teamJournalDirectory();
  mkdirSync(dir, { recursive: true });
  const file = teamReportJournalPath(dir);
  writeFileSync(file, "");
  appendFileSync(file, JSON.stringify({ id: "tr-early", seq: 1, at: new Date(Date.now() - 60_000).toISOString(), teamId: team.id, assignmentId: a1.id, kind: "progress", text: "中间进度/0 包", evidence: ["work/r.md"] }) + "\n");
  assert.equal(engine.teamAssignmentFinalReport(team.id, a1.id), null, "普通进度 progress 不当终局");

  const tRem = Date.now();
  engine._teamLastReminderAt = new Map([[a1.id, tRem]]);
  assert.equal(engine.teamAssignmentFinalReport(team.id, a1.id), null, "补催前那条 progress 不因时间倒退被追溯升格");
  appendFileSync(file, JSON.stringify({ id: "tr-final-p", seq: 2, at: new Date(tRem + 5000).toISOString(), teamId: team.id, assignmentId: a1.id, kind: "progress", text: "终局结论：0 包（packets=[]，无漏洞产出）", evidence: ["work/r.md"] }) + "\n");
  const fin = engine.teamAssignmentFinalReport(team.id, a1.id);
  assert.ok(fin);
  assert.equal(fin.reportId, "tr-final-p");
  assert.match(fin.reportSummary, /终局结论：0 包/);
});

test("信封校验失败（unit 与 verify）经 finalizeEvaluated 自动原地重试 ≤2 次，不进 awaiting-human、不发 P0；耗尽后 blocked 终态释放", (t) => {
  const tmp = withTempDir("b11-env-");
  t.after(() => tmp.cleanup());
  const { engine, store } = makeEngine(tmp.dir, makeRunner());
  engine.disposed = false; engine.quarantined = false; engine.readOnly = false;
  for (const kind of ["unit", "verify"]) {
    const cid = `c-env-${kind}`;
    const node = { id: kind === "unit" ? "u1" : "verify", kind, status: "failed", failureCode: "envelope_invalid", envelopeErrors: ["summary: 必须为非空字符串"], deps: [], retryHistory: [] };
    const campaign = {
      id: cid, title: cid, objective: "test", status: "running", stage: "S2", workspaceId: "ws-e", workspace: { id: "ws-e", path: tmp.dir },
      createdAt: AT, updatedAt: AT, nodes: [node], units: kind === "unit" ? [{ id: "u1", status: "failed" }] : [], reports: [], events: [], policy: {}, supervisor: null,
    };
    store.saveCampaign(campaign);
    engine.campaignLifecycleEnabled = () => false;
    engine.schedule = () => {};
    let p0Count = 0;
    engine.blockedReport = () => { p0Count += 1; };
    engine.refreshRevisions = () => {};
    engine.resetUnitForRerun = () => {};
    engine.invalidateDownstreamNodes = () => [];

    const live = engine.store.getCampaign(cid);
    const evalAwait = { outcome: "awaiting-human", status: "awaiting-human", awaiting: [live.nodes[0]], envelopeInvalid: [node.id], awaitingReason: `信封校验未通过的节点待重交：${node.id}` };

    const r1 = engine.finalizeEvaluated(live, evalAwait);
    assert.equal(r1.autoRetryEnvelope, true, `${kind} 第 1 次信封失败自动重试`);
    assert.equal(live.status !== "awaiting-human", true);
    assert.equal(live.nodes[0].status, "pending");
    assert.equal(live.nodes[0].envelopeAutoRetries, 1);
    assert.equal(p0Count, 0);

    // 第 2 次失败
    Object.assign(live.nodes[0], { status: "failed", failureCode: "envelope_invalid", envelopeErrors: ["summary: 必须为非空字符串"] });
    const r2 = engine.finalizeEvaluated(live, evalAwait);
    assert.equal(r2.autoRetryEnvelope, true);
    assert.equal(live.nodes[0].envelopeAutoRetries, 2);

    // 第 3 次仍失败 → 终态停批、不进真人关口、不新发 P0
    Object.assign(live.nodes[0], { status: "failed", failureCode: "envelope_invalid", envelopeErrors: ["summary: 仍不合法"] });
    const r3 = engine.finalizeEvaluated(live, evalAwait);
    assert.equal(r3.envelopeAutoRetryExhausted, true, `${kind} 重试耗尽走终态停批`);
    assert.equal(live.status, "blocked");
    assert.equal(live.awaitingReason || null, null);
    assert.equal(p0Count, 0, "耗尽停批 notify:false，不发新 P0 报告");
    assert.equal(live.nodes[0].status, "failed", "节点保留 failed 终态与原始错误");
  }

  // 并发过期 evaluation 防护：节点已被第一次调用重开为 pending，第二次携带旧 evaluation 调用不得误判耗尽去 blockCampaign。
  const cid2 = "c-env-race";
  const node2 = { id: "u1", kind: "unit", status: "failed", failureCode: "envelope_invalid", envelopeErrors: ["x"], deps: [] };
  store.saveCampaign({
    id: cid2, title: cid2, objective: "race", status: "running", stage: "S2", workspaceId: "ws-e", workspace: { id: "ws-e", path: tmp.dir },
    createdAt: AT, updatedAt: AT, nodes: [node2], units: [{ id: "u1", status: "failed" }], reports: [], events: [], policy: {}, supervisor: null,
  });
  const live2 = engine.store.getCampaign(cid2);
  const staleEval = { outcome: "awaiting-human", status: "awaiting-human", awaiting: [live2.nodes[0]], envelopeInvalid: ["u1"], awaitingReason: "x" };
  const ra = engine.finalizeEvaluated(live2, staleEval);
  const rb = engine.finalizeEvaluated(live2, staleEval);
  assert.equal(ra.autoRetryEnvelope, true);
  assert.equal(rb.alreadyInFlight, true, "第二次并发过期评估识别为已在重试");
  assert.equal(live2.status !== "blocked", true, "并发过期评估不得把正在重试的任务误停为 blocked");
  assert.equal(live2.nodes[0].envelopeAutoRetries, 1, "同一节点只自动重试计数一次");
});
