// 真实 plan/start 链路到 50 分钟允许提醒指纹：assignment.taskId 与 claim 关联必须来自生产路径，不手填。
import assert from "node:assert/strict";
import test from "node:test";
import { TeamRegistry } from "../lib/team.js";
import { createTeamReportTools } from "../lib/team-report.js";
import { progressFingerprint } from "../lib/owner-progress.js";
import { makeEngine, makeRunner, baseRequest, withTempDir } from "./fake-runner.mjs";

const MIN = 60 * 1000;
const T0 = Date.parse("2026-06-01T00:00:00.000Z");

function makeTracker() {
  return {
    mark: () => ({ seq: 0, end: null }),
    snapshot: () => ({
      text: "", allText: "",
      usage: { input: 0, output: 0, cached: 0 },
      usageRaw: {
        known: true, buckets: { uncachedInput: 0, cacheRead: 0, cacheWrite: 0, output: 0 },
        receiptCount: 0, knownCount: 0, unknownCount: 0,
      },
      usageReceipts: [], actualModel: null, end: { seq: 0, reason: { kind: "completed" } },
    }),
    waitTurn: () => new Promise(() => {}),
    clearTurnIfIdle: () => {},
  };
}

async function setupLinkedTeam(prefix, { planner = false } = {}) {
  const { dir, cleanup } = withTempDir(prefix);
  const runner = makeRunner();
  runner.teams = new TeamRegistry({ maxTeamSize: 8, cancelMember: async () => ({ canceled: true }) });
  runner.tracker = makeTracker();
  const { engine } = makeEngine(dir, runner);
  const prompts = [];
  const steers = [];
  engine.ctx = {
    get(name) {
      if (name === "sessionController") {
        return { prompt: async (payload) => { prompts.push(payload); return { ok: true }; } };
      }
      if (name === "agents") return { get: () => null };
      return null;
    },
  };
  if (planner) {
    engine.manuals = {
      get: () => undefined,
      list: () => [{ id: "planner", role: "planner", version: "1", body: "planner manual" }],
      resolve: () => ({ manuals: [{ id: "planner", role: "planner", version: "1", body: "planner manual" }], errors: [] }),
    };
  }
  await engine.init();
  engine.watchTeamAssignment = async () => ({ ok: true });
  engine.steerSession = async (sessionId, opts) => {
    steers.push({ sessionId, opts });
    return { delivered: true };
  };
  return { engine, dir, prompts, steers, cleanup };
}

function progressNudges(steers) {
  return steers.filter((call) => call.opts?.source?.kind === "plugin-owner-progress-nudge");
}

test("50 分钟团队链：真实 plan/teamAssign 写入 taskId；Leader 汇报与交办终态刷新指纹、不误催", async () => {
  const { engine, dir, steers, cleanup } = await setupLinkedTeam("ac-team-link-plan-", { planner: true });
  try {
    const team = engine.teamRoster.hire({
      workspaceId: "ws-plan-link", workspacePath: dir, name: "规划链路组", charter: "拆解并汇报",
      maxWorkers: 2, leaderSessionId: "leader-plan-link", leaderName: "Leader",
      sponsorSessionId: "owner-plan-link", at: new Date(T0).toISOString(),
    });
    assert.equal(engine.ensureTeamRuntime(team)?.leadSessionId, "leader-plan-link");
    engine.persistTeamState();
    const planHost = engine.createPlanHost({
      objective: "真实规划链路", doneWhen: "输出 WorkPlan", teamId: team.id,
      workspace: { path: dir, id: "ws-plan-link" }, supervisor: { sessionId: "owner-plan-link" },
    });
    assert.equal(planHost.ok, true, JSON.stringify(planHost));
    const assigned = await engine.teamAssign({
      teamId: team.id, goal: "拆解规划链路", doneWhen: "交付可复核 WorkPlan",
      planningHostTaskId: planHost.taskId,
    });
    assert.equal(assigned.ok, true, JSON.stringify(assigned));
    const storedAssignment = engine.teamRoster.get(team.id).assignments.find((item) => item.id === assigned.assignment.id);
    assert.equal(storedAssignment.taskId, planHost.taskId, "真实 teamAssign(planningHostTaskId) 必须写入并持久化 taskId");
    const hostCampaign = engine.store.getCampaign(planHost.taskId);
    // 规划宿主只承载规划；补一个独立执行分支作为 50 分钟提醒的真实活动节点。
    hostCampaign.status = "running";
    hostCampaign.nodes = [{ id: "u-plan-host", kind: "unit", status: "running", deps: [], attempts: 1, risk: "r1", permission: "workspace" }];
    hostCampaign.units = [{ id: "u-plan-host", nodeId: "u-plan-host", status: "submitted" }];
    engine.store.saveCampaign(hostCampaign, "campaign.saved", {});
    const withoutLink = progressFingerprint(hostCampaign);
    const withLink = progressFingerprint(hostCampaign, { teamAssignments: [{ ...storedAssignment, teamId: team.id }] });
    assert.notEqual(withLink, withoutLink, "真实交办 taskId 必须进入独立分支指纹");
    assert.deepEqual(await engine.nudgeStaleProjectOwner(T0), []);
    assert.deepEqual(await engine.nudgeStaleProjectOwner(T0 + 49 * MIN), []);
    const reportTool = createTeamReportTools({ engine, stateDir: dir, now: () => T0 + 30 * MIN })[0];
    const report = await reportTool.execute({ kind: "progress", text: "Leader 主动汇报：已完成部分核对并回传证据。" }, {
      agent: { sessionId: "leader-plan-link" },
    });
    assert.equal(report.ok, true, JSON.stringify(report));
    assert.deepEqual(await engine.nudgeStaleProjectOwner(T0 + 50 * MIN), [], "Leader 汇报刷新指纹，不得按旧 50 分钟计时误催");
    engine.teamRoster.finishAssignment({
      teamId: team.id, assignmentId: storedAssignment.id, state: "completed", summary: "交付完成", usage: null,
      at: new Date(T0 + 85 * MIN).toISOString(),
    });
    assert.equal(engine.persistTeamState(), true);
    assert.deepEqual(await engine.nudgeStaleProjectOwner(T0 + 100 * MIN), [], "交办状态变化同样刷新指纹，不得误催");
    assert.equal(progressNudges(steers).length, 0);
  } finally {
    cleanup();
  }
});

test("50 分钟团队链：真实 start 工作池 + Leader claim 关联交办，团队汇报与交办变化刷新指纹", async () => {
  const { engine, dir, steers, cleanup } = await setupLinkedTeam("ac-team-link-queue-");
  const ws = withTempDir("ac-team-link-queue-ws-");
  try {
    const started = await engine.startCampaign(baseRequest({
      objective: "工作池团队链路", workspacePath: ws.dir,
      owner: { sessionId: "owner-link-queue", name: "Owner" },
      singleInterface: { sessionId: "owner-link-queue" },
      plan: { units: [{ title: "项一", prompt: "执行项一" }], verify: true, maxFixRounds: 0, topology: "mapReduce" },
      taskEntry: { config: "batch", mode: "auto", queue: true, items: ["项一"], doneWhen: "有可回读交付", boundary: {} },
    }));
    assert.equal(started.ok, true, JSON.stringify(started.errors));
    const campaign = engine.store.getCampaign(started.campaign.id);
    const team = engine.teamRoster.hire({
      workspaceId: campaign.workspace?.id || ws.dir, workspacePath: ws.dir, name: "池链路组", charter: "领取池任务",
      maxWorkers: 2, leaderSessionId: "leader-link-queue", leaderName: "Leader",
      sponsorSessionId: "owner-link-queue", at: new Date(T0).toISOString(),
    });
    assert.equal(engine.ensureTeamRuntime(team)?.leadSessionId, "leader-link-queue");
    engine.persistTeamState();
    const assigned = await engine.teamAssign({ teamId: team.id, goal: "领取池任务", doneWhen: "有交付" });
    assert.equal(assigned.ok, true, JSON.stringify(assigned));
    const claim = engine.queueNext({ taskId: campaign.id, sessionId: "leader-link-queue", workspacePath: ws.dir });
    assert.equal(claim.ok, true, JSON.stringify(claim));
    const linked = engine.store.getCampaign(campaign.id);
    assert.equal(linked.status, "running");
    assert.ok(linked.teamIds.includes(team.id), "真实 claim 必须把团队写入 campaign 关联字段");
    assert.ok(linked.teamAssignmentIds.includes(assigned.assignment.id), "真实 claim 必须把在跑 assignment 写入 campaign 关联字段");
    assert.deepEqual(await engine.nudgeStaleProjectOwner(T0), []);
    assert.deepEqual(await engine.nudgeStaleProjectOwner(T0 + 49 * MIN), []);
    const reportTool = createTeamReportTools({ engine, stateDir: dir, now: () => T0 + 30 * MIN })[0];
    const report = await reportTool.execute({ kind: "progress", text: "池 Leader 汇报：领取项正在推进。" }, {
      agent: { sessionId: "leader-link-queue" },
    });
    assert.equal(report.ok, true, JSON.stringify(report));
    assert.deepEqual(await engine.nudgeStaleProjectOwner(T0 + 50 * MIN), [], "池 Leader 汇报后不得误催");
    engine.teamRoster.finishAssignment({
      teamId: team.id, assignmentId: assigned.assignment.id, state: "completed", summary: "池内阶段完成", usage: null,
      at: new Date(T0 + 85 * MIN).toISOString(),
    });
    assert.equal(engine.persistTeamState(), true);
    assert.deepEqual(await engine.nudgeStaleProjectOwner(T0 + 100 * MIN), [], "池关联交办状态变化后不得误催");
    assert.equal(progressNudges(steers).length, 0);
  } finally {
    ws.cleanup();
    cleanup();
  }
});
