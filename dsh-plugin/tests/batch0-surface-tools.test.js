// Spec 0047 G10：公开工具契约快赢（view(teamId)、list status、团队默认紧凑列表、taskFailure field、模型/团队参数与窄 schema）。
import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createPublicTools } from "../lib/public-surface.js";
import { narrowTaskParameters, ROLE_ACTION_PARAMS } from "../lib/role-tool-profile.js";
import { normalizeExplicitModel, normalizeTaskStart } from "../lib/task-entry.js";
import { withTempDir } from "./fake-runner.mjs";

function team(over = {}) {
  return {
    id: "team_a", workspaceId: "ws_a", workspacePath: "/ws/a", name: "研究组", charter: "只做调研",
    status: "active", maxWorkers: 2, leader: { sessionId: "team-leader-a", name: "研究组" },
    usage: { input: 10, output: 4, cached: 1, known: true },
    assignments: [], totalAssignments: 0, ...over,
  };
}

function makeCampaign(id, overrides = {}) {
  return {
    id,
    objective: `objective ${id}`,
    status: "running",
    topology: "single",
    workspace: { path: "/ws/a", id: "ws_a" },
    workspaceId: "ws_a",
    taskSpec: { risk: "r1" },
    plan: { verify: true, units: [{ id: "u1" }] },
    units: [{ id: "u1" }],
    nodes: [],
    verification: { mode: "independent" },
    supervisor: { sessionId: "owner-session", name: "owner" },
    ...overrides,
  };
}

function makeHarness({ teams = [], campaigns = [] } = {}) {
  const tmp = withTempDir("ac-b0-surface-");
  const calls = [];
  const engine = {
    stateDir: tmp.dir,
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
    async resolveSessionWorkspace() { return "/ws/a"; },
    list: () => campaigns.map((campaign) => ({ ...campaign, units: "0/1" })),
    get: (id) => campaigns.find((campaign) => campaign.id === id) || null,
    projectOwnerOf: () => null,
    isActiveProjectOwnerSession: (id) => id === "owner-session",
    projectOwners: { livePrimary: () => null },
    async report() { return { ok: true, reportId: "r1" }; },
  };
  const tools = createPublicTools({ engine, version: "test", stateDir: tmp.dir });
  const taskTool = tools.find((item) => item.name === "cluster_task");
  const teamTool = tools.find((item) => item.name === "cluster_team");
  const exec = { agent: { id: "owner-session", name: "owner", cwd: "/ws/a" } };
  return { tmp, calls, engine, taskTool, teamTool, exec };
}

test("cluster_team：默认只列 active/draining 紧凑摘要；status/teamId 查历史与详情；计数与 teams 一致", async () => {
  const assignments = [1, 2, 3, 4].map((index) => ({
    id: `asg_${index}`, state: index === 4 ? "running" : "completed",
    summary: index === 4 ? `长摘要 ${"细节".repeat(120)}` : `第 ${index} 单`, stopReason: null,
    usage: index === 1 ? { input: 1, output: 2, cached: 3, known: false } : { input: index * 10, output: index, cached: 0, known: true },
  }));
  const h = makeHarness({
    teams: [
      team({ revision: 7, assignments, totalAssignments: 4, runtime: { memberCount: 2, runningMembers: 1, violations: 2 }, violations: [{ code: "member_forbidden_tool", at: "2026-01-01T00:00:00.000Z" }] }),
      team({ id: "team_draining", name: "收口组", status: "draining", revision: 3 }),
      team({ id: "team_retired", name: "退役组", status: "retired", revision: 9 }),
    ],
  });
  try {
    const listed = await h.teamTool.execute({ action: "list" }, h.exec);
    assert.equal(listed.ok, true);
    assert.equal(listed.count, 2);
    assert.deepEqual(listed.teams.map((item) => item.id).sort(), ["team_a", "team_draining"]);
    assert.equal(listed.activeCount, 1);
    assert.equal(listed.drainingCount, 1);
    assert.equal(listed.retiredCount, 0);
    assert.match(listed.text, /active 1 · draining 1 · retired 0/);
    // 紧凑摘要：每队 ≤6 行、含 running 数与最近 1 条交办（截断 ≤160），不打 usage cached 与历史违规全文
    const teamBlocks = listed.text.split("\n").filter((line) => line.includes("team_a｜") || line.includes("team_draining｜"));
    assert.ok(teamBlocks.length >= 1);
    const block = listed.text.split("team_draining")[0];
    assert.ok(block.split("\n").length <= 7, "每队紧凑摘要 ≤6 行（含分隔）");
    assert.match(listed.text, /running 1/);
    assert.match(listed.text, /asg_4｜running/);
    assert.ok(listed.text.includes("…"), "长摘要截断");
    assert.doesNotMatch(listed.text, /累计用量 in=10/);
    assert.doesNotMatch(listed.text, /治理违规历史|member_forbidden_tool/);

    const retired = await h.teamTool.execute({ action: "list", status: "retired" }, h.exec);
    assert.equal(retired.ok, true);
    assert.equal(retired.count, 1);
    assert.equal(retired.retiredCount, 1);
    assert.equal(retired.teams[0].id, "team_retired");
    const all = await h.teamTool.execute({ action: "list", status: "all" }, h.exec);
    assert.equal(all.count, 3);
    assert.equal(all.retiredCount, 1);
    const invalid = await h.teamTool.execute({ action: "list", status: "bogus" }, h.exec);
    assert.equal(invalid.ok, false);
    assert.equal(invalid.status, 422);
    assert.equal(invalid.code, "TEAM_STATUS_INVALID");
    assert.equal(invalid.field, "status");
    assert.match(invalid.text, /field=status/);

    const detail = await h.teamTool.execute({ action: "list", teamId: "team_a" }, h.exec);
    assert.equal(detail.ok, true);
    assert.equal(detail.count, 1);
    assert.match(detail.text, /revision 7/);
    assert.match(detail.text, /累计用量 in=10 out=4 cached=1 known=true/);
    assert.match(detail.text, /治理违规历史 1 条/);
    assert.match(detail.text, /asg_1｜completed｜用量 in=1/);
    assert.ok(detail.text.includes(`${"细节".repeat(120)}`), "teamId 详情不截断交办摘要");

    // model 只用于 hire；list/resize/fire 传 model 422
    const noModel = await h.teamTool.execute({ action: "list", model: "a/b" }, h.exec);
    assert.equal(noModel.ok, false);
    assert.equal(noModel.status, 422);
    assert.equal(noModel.field, "model");
    assert.match(noModel.text, /field=model/);

    const badModel = await h.teamTool.execute({ action: "hire", name: "验收组", charter: "核对", model: "bad" }, h.exec);
    assert.equal(badModel.ok, false);
    assert.equal(badModel.status, 422);
    assert.equal(badModel.code, "TASK_MODEL_INVALID");
    const hired = await h.teamTool.execute({ action: "hire", name: "验收组", charter: "核对", maxWorkers: 3, model: "deepseek-official/deepseek-v4.1-flash" }, h.exec);
    assert.equal(hired.ok, true);
    const hireCall = h.calls.find((item) => item.method === "teamHire");
    assert.equal(hireCall.args.model, "deepseek-official/deepseek-v4.1-flash");
  } finally {
    h.tmp.cleanup();
  }
});

test("cluster_task：view 只传 teamId 返回紧凑摘要+分页汇报；无 taskId/teamId 才 TASK_ID_REQUIRED", async () => {
  const h = makeHarness({
    teams: [team(), team({ id: "team_other", workspaceId: "ws_b", workspacePath: "/ws/b", name: "外组" })],
    campaigns: [makeCampaign("c-running")],
  });
  try {
    mkdirSync(h.tmp.dir, { recursive: true });
    const journal = join(h.tmp.dir, "team-reports.jsonl");
    writeFileSync(journal, [
      { id: "rep-1", seq: 1, at: "2026-12-24T10:00:00.000Z", teamId: "team_a", teamName: "研究组", sponsorSessionId: "owner-session", kind: "progress", text: "第一条进展", deliveryState: "delivered" },
      { id: "rep-2", seq: 2, at: "2026-12-24T10:01:00.000Z", teamId: "team_a", teamName: "研究组", sponsorSessionId: "owner-session", kind: "progress", text: "第二条进展", deliveryState: "delivered" },
    ].map((item) => JSON.stringify(item)).join("\n") + "\n");
    const view = await h.taskTool.execute({ action: "view", teamId: "team_a", limit: 1 }, h.exec);
    assert.equal(view.ok, true, JSON.stringify(view));
    assert.equal(view.teamId, "team_a");
    assert.equal(view.team.id, "team_a");
    assert.equal(view.team.status, "active");
    assert.equal(view.teamReports.length, 1);
    assert.equal(view.teamReportPage.count, 1);
    assert.equal(view.teamReportPage.hasMore, true);
    assert.equal(view.teamReportPage.nextSeq, 1);
    assert.match(view.text, /查看团队 team_a（紧凑摘要）/);
    assert.match(view.text, /第一条进展/);
    const nextPage = await h.taskTool.execute({ action: "view", teamId: "team_a", sinceSeq: 1, limit: 1 }, h.exec);
    assert.equal(nextPage.ok, true);
    assert.equal(nextPage.teamReports.length, 1);
    assert.equal(nextPage.teamReportPage.hasMore, false);
    assert.match(nextPage.text, /第二条进展/);

    const outside = await h.taskTool.execute({ action: "view", teamId: "team_other" }, h.exec);
    assert.equal(outside.ok, false);
    assert.equal(outside.code, "TEAM_OUT_OF_WORKSPACE");
    const missing = await h.taskTool.execute({ action: "view" }, h.exec);
    assert.equal(missing.ok, false);
    assert.equal(missing.code, "TASK_ID_REQUIRED");
    assert.equal(missing.status, 422);
  } finally {
    h.tmp.cleanup();
  }
});

test("cluster_task list：status 过滤（单状态/逗号/active）、非法值 422、文本 gaps 去重截断 ≤160", async () => {
  const longReason = `LONGGAP：${"原因说明".repeat(80)}`;
  const h = makeHarness({
    campaigns: [
      makeCampaign("c-running", { status: "running" }),
      makeCampaign("c-paused", { status: "paused" }),
      makeCampaign("c-blocked", { status: "blocked", blocked: { code: "plan_invalid", reason: longReason } }),
      makeCampaign("c-completed", { status: "completed" }),
      makeCampaign("c-cancelled", { status: "cancelled" }),
    ],
  });
  try {
    const defaults = await h.taskTool.execute({ action: "list" }, h.exec);
    assert.equal(defaults.ok, true);
    assert.deepEqual(defaults.tasks.map((task) => task.taskId).sort(), ["c-blocked", "c-paused", "c-running"]);

    const completed = await h.taskTool.execute({ action: "list", status: "completed" }, h.exec);
    assert.equal(completed.ok, true);
    assert.deepEqual(completed.tasks.map((task) => task.taskId), ["c-completed"]);
    assert.equal(completed.status, "completed");

    const cancelled = await h.taskTool.execute({ action: "list", status: "cancelled" }, h.exec);
    assert.deepEqual(cancelled.tasks.map((task) => task.taskId), ["c-cancelled"]);

    const active = await h.taskTool.execute({ action: "list", status: "active" }, h.exec);
    assert.deepEqual(active.tasks.map((task) => task.taskId).sort(), ["c-blocked", "c-paused", "c-running"]);

    const pair = await h.taskTool.execute({ action: "list", status: "blocked,paused" }, h.exec);
    assert.deepEqual(pair.tasks.map((task) => task.taskId).sort(), ["c-blocked", "c-paused"]);

    const invalid = await h.taskTool.execute({ action: "list", status: "bogus,completed" }, h.exec);
    assert.equal(invalid.ok, false);
    assert.equal(invalid.status, 422);
    assert.equal(invalid.code, "TASK_STATUS_INVALID");
    assert.equal(invalid.field, "status");
    assert.match(invalid.text, /field=status/);
    assert.ok(invalid.nextAction?.text);

    // 渲染文本：每条 task 的 gaps 单行去重截断 ≤160；tasks 结构字段不变
    const blockedLine = defaults.text.split("\n").find((line) => line.includes("c-blocked"));
    assert.ok(blockedLine);
    const gapMatch = /缺口=([^·\n]+)/.exec(blockedLine);
    assert.ok(gapMatch);
    const gapsSegment = gapMatch[1].trim();
    assert.ok(gapsSegment.length <= 160, `gaps 渲染文本应 ≤160，实际 ${gapsSegment.length}`);
    assert.ok(gapMatch[1].includes("…") || gapMatch[1].length <= 160);
    assert.equal(defaults.text.includes(longReason), false, "长阻断原因不整段倾倒");
    const blockedTask = defaults.tasks.find((task) => task.taskId === "c-blocked");
    assert.ok(Array.isArray(blockedTask.gaps) && blockedTask.gaps.length > 0, "tasks 结构里 gaps 保留");
  } finally {
    h.tmp.cleanup();
  }
});

test("工具契约：model/teamId/sponsor 描述去内部术语；owner start(teamId+model) 把 model 传给 teamAssign", async () => {
  const h = makeHarness({ teams: [team()] });
  try {
    const modelDesc = h.taskTool.parameters.properties.model.description;
    assert.match(modelDesc, /provider\/model/);
    assert.match(modelDesc, /teamId/);
    assert.doesNotMatch(modelDesc, /plan\.model|selectModel/);
    assert.doesNotMatch(h.taskTool.parameters.properties.teamId.description, /不与[^）]*model[^）]*同用/);
    assert.doesNotMatch(h.taskTool.parameters.properties.sponsor.description, /exec\.agent/);
    assert.match(h.taskTool.parameters.properties.sponsor.description, /调用者本人的真实会话/);
    assert.equal(h.taskTool.parameters.properties.status.type, "string");
    assert.deepEqual(h.teamTool.parameters.properties.status.enum, ["active", "draining", "retired", "all"]);
    assert.equal(typeof h.teamTool.parameters.properties.model.description, "string");

    // 带 teamId + model 的 start 把 model 字符串传给 teamAssign
    const started = await h.taskTool.execute({
      action: "start", goal: "向团队交办", doneWhen: "有回执",
      teamId: "team_a", model: "deepseek-official/deepseek-v4.1-flash",
    }, h.exec);
    assert.equal(started.ok, true, JSON.stringify(started));
    const assigned = h.calls.find((item) => item.method === "teamAssign");
    assert.ok(assigned);
    assert.equal(assigned.args.model, "deepseek-official/deepseek-v4.1-flash");

    // schedule + model 仍拒，nextAction 写明去掉 model 用默认模型
    const scheduleModel = await h.taskTool.execute({
      action: "start", goal: "值守", doneWhen: "定期检查",
      model: "deepseek-official/deepseek-v4.1-flash",
      schedule: { timing: { kind: "after", after_seconds: 3600 } },
    }, h.exec);
    assert.equal(scheduleModel.ok, false);
    assert.equal(scheduleModel.code, "TASK_MODEL_CONFLICT");
    assert.match(scheduleModel.nextAction?.text || "", /去掉 model/);
  } finally {
    h.tmp.cleanup();
  }
});

test("G10 纯函数：reduce/supervisor/auditor report 收窄，Owner 窄 schema 文案无 next/complete", () => {
  for (const role of ["reduce", "supervisor", "auditor"]) {
    assert.deepEqual([...ROLE_ACTION_PARAMS[role].report], ["taskId", "teamId", "kind", "text", "evidence"]);
  }
  const base = {
    type: "object", additionalProperties: false, required: ["action"],
    properties: {
      action: { type: "string", enum: ["list", "view", "report", "next", "complete", "plan", "start", "stop"], description: "all" },
      taskId: { type: "string", description: "all task" }, teamId: { type: "string" }, kind: { type: "string", description: "all kind" },
      text: { type: "string", description: "all text" }, evidence: { type: "string", description: "all evidence" },
      metric: { type: "object" }, key: { type: "string" }, label: { type: "string" }, value: {}, unit: { type: "string" },
      asOf: { type: "string" }, northStar: {}, funnel: {}, status: { type: "string" },
    },
  };
  for (const role of ["reduce", "supervisor", "auditor"]) {
    const narrowed = narrowTaskParameters(base, ["list", "view", "report"], role);
    const props = narrowed.properties;
    for (const removed of ["northStar", "funnel", "metric", "key", "label", "value", "unit", "asOf"]) {
      assert.equal(removed in props, false, `${role} report 不应暴露 ${removed}`);
    }
    for (const kept of ["taskId", "teamId", "kind", "text", "evidence"]) {
      assert.equal(kept in props, true, `${role} report 应保留 ${kept}`);
    }
    assert.equal("status" in props, true, "list 的 status 参数保留");
  }
  const owner = narrowTaskParameters(base, ["plan", "start", "list", "view", "report", "stop"], "projectOwner");
  const ownerProps = owner.properties;
  assert.doesNotMatch(ownerProps.action.description, /next|complete/);
  assert.match(ownerProps.taskId.description, /view\/stop/);
  assert.match(ownerProps.evidence.description, /report/);
  assert.match(ownerProps.kind.description, /report/);
  assert.match(ownerProps.text.description, /report/);
  assert.equal("next" in ownerProps.action.enum, false);
  assert.equal("complete" in ownerProps.action.enum, false);
});

test("G9 接口 §4.1：normalizeExplicitModel 字符串/对象归一与 normalizeTaskStart 的 teamId+model / schedule+model", () => {
  assert.deepEqual(normalizeExplicitModel("deepseek-official/deepseek-v4.1-flash"), {
    ok: true, value: { provider: "deepseek-official", model: "deepseek-v4.1-flash", text: "deepseek-official/deepseek-v4.1-flash" },
  });
  assert.deepEqual(normalizeExplicitModel({ provider: "p", model: "m" }), {
    ok: true, value: { provider: "p", model: "m", text: "p/m" },
  });
  for (const bad of ["", "bad", "a/b/c", " a/b", "a/b ", "a /b", "a/", "/b", 42, null, { provider: "p" }, { provider: "p", model: "m", extra: 1 }, { provider: "p m", model: "x" }]) {
    const got = normalizeExplicitModel(bad);
    assert.equal(got.ok, false, `应拒绝 ${JSON.stringify(bad)}`);
    assert.equal(got.field, "model");
    assert.equal(typeof got.error, "string");
    assert.ok(got.error.length > 0);
    assert.equal("value" in got, false);
  }

  const teamStart = normalizeTaskStart({ goal: "g", doneWhen: "d", teamId: "t1", model: "a/b" });
  assert.equal(teamStart.ok, true);
  assert.equal(teamStart.value.model, "a/b");
  assert.equal(teamStart.value.teamId, "t1");
  const scheduleStart = normalizeTaskStart({ goal: "g", doneWhen: "d", model: "a/b", schedule: { timing: { kind: "after", after_seconds: 60 } } });
  assert.equal(scheduleStart.ok, false);
  assert.equal(scheduleStart.code, "TASK_MODEL_CONFLICT");
  assert.equal(scheduleStart.field, "model");
  assert.match(scheduleStart.nextAction.text, /去掉 model/);
  const teamBoundary = normalizeTaskStart({ goal: "g", doneWhen: "d", teamId: "t1", boundary: { writeScope: "src/a" } });
  assert.equal(teamBoundary.ok, false);
  assert.equal(teamBoundary.code, "TEAM_BOUNDARY_UNENFORCEABLE");
  assert.equal(teamBoundary.field, "boundary.writeScope");
});
