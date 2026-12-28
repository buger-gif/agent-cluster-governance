import test from "node:test";
import assert from "node:assert/strict";
import { createClusterTools } from "../lib/tools.js";
import { normalizeTaskStart, translateTaskStart } from "../lib/task-entry.js";

const activeProjectOwner = { role: "primary", sessionId: "new-lead", name: "new lead", state: "active", source: "registry" };

function makeCampaign(id, overrides = {}) {
  return {
    id,
    objective: `objective ${id}`,
    status: "running",
    topology: "single",
    workspace: { path: "/ws", id: "ws-1" },
    workspaceId: "ws-1",
    taskSpec: { risk: "r1" },
    plan: { verify: true, units: [{ id: "u1" }] },
    units: [{ id: "u1" }],
    nodes: [],
    verification: { mode: "independent" },
    supervisor: { sessionId: "old-lead", name: "old lead" },
    ...overrides,
  };
}

function makeHarness(initial = []) {
  const campaigns = initial;
  const events = { starts: [], cancels: [] };
  const projectOwnerMap = new Map();
  for (const campaign of campaigns) {
    if (campaign.supervisor) projectOwnerMap.set(campaign.id, { ...activeProjectOwner, role: "primary", sessionId: campaign.supervisor.sessionId, name: campaign.supervisor.name, state: "unregistered", source: "campaign.supervisor" });
  }
  const engine = {
    async resolveSessionWorkspace(sessionId) {
      return String(sessionId).includes("other") ? "/other" : "/ws";
    },
    projectOwnerOf(campaign) {
      return projectOwnerMap.get(campaign?.id) || null;
    },
    list() {
      return campaigns.map((campaign) => ({
        ...campaign,
        projectOwner: projectOwnerMap.get(campaign.id) || null,
        units: "0/1",
      }));
    },
    get(id) {
      return campaigns.find((campaign) => campaign.id === id) || null;
    },
    async startCampaign(request) {
      events.starts.push(request);
      const id = `new-${campaigns.length + 1}`;
      const campaign = makeCampaign(id, {
        objective: request.objective,
        status: "planned",
        topology: request.plan?.topology || "single",
        taskSpec: { ...request.taskSpec },
        plan: request.plan,
        units: request.plan?.units || [],
        supervisor: request.supervisor,
      });
      campaigns.push(campaign);
      projectOwnerMap.set(id, { ...activeProjectOwner });
      return { ok: true, campaign };
    },
    cancel(id, options = {}) {
      events.cancels.push({ id, options });
      const campaign = campaigns.find((item) => item.id === id);
      if (!campaign) return { ok: false, code: "campaign_not_found", status: 404, error: "not found" };
      if (!String(options.reason || "").trim()) return { ok: false, code: "cancel_reason_required", status: 422, error: "reason required" };
      campaign.status = "cancelled";
      return { ok: true, campaign };
    },
  };
  const tools = createClusterTools({ engine, version: "test" });
  const tool = tools.find((item) => item.name === "cluster_task");
  const exec = (sessionId = "new-lead", cwd = "/ws") => ({ agent: { id: sessionId, name: sessionId, cwd } });
  return { campaigns, projectOwnerMap, events, engine, tool, exec };
}

test("normalize: start fields, read-only default, boundary translation and independent verification", () => {
  assert.equal(normalizeTaskStart({}).code, "TASK_GOAL_REQUIRED");
  assert.equal(normalizeTaskStart({ goal: "x" }).code, "TASK_DONEWHEN_REQUIRED");
  assert.equal(normalizeTaskStart({ goal: "x", doneWhen: "y", boundary: { maxTokens: 0 } }).code, "TASK_BOUNDARY_INVALID");
  assert.equal(normalizeTaskStart({ goal: "x", doneWhen: "y", risk: "r1" }).code, "TASK_INVALID_ARGUMENT");

  const checked = normalizeTaskStart({ goal: "read one file", doneWhen: "summary has evidence" });
  assert.equal(checked.ok, true);
  const readOnly = translateTaskStart(checked.value);
  assert.equal(readOnly.stage, "S1");
  assert.equal(readOnly.permission, "readonly");
  assert.equal(readOnly.writeMode, "readOnly");
  assert.equal(readOnly.verify, true);
  assert.equal(readOnly.maxFixRounds, 1);
  assert.equal(readOnly.topology, "single");
  assert.match(readOnly.verifyPrompt, /summary has evidence/);
  assert.match(readOnly.units[0].prompt, /summary has evidence/);
  assert.equal(readOnly.budget, undefined);
  assert.equal(readOnly.units[0].writeScope, undefined);

  const write = normalizeTaskStart({ goal: "edit one file", doneWhen: "file is changed", boundary: { writeScope: "src/a.js", maxTokens: 1200, deadlineAt: "2099-01-01T00:00:00.000Z" } });
  assert.equal(write.ok, true);
  const writable = translateTaskStart(write.value);
  assert.equal(writable.stage, "S2");
  assert.equal(writable.permission, "workspace");
  assert.equal(writable.writeMode, "partitioned");
  assert.deepEqual(writable.units[0].writeScope, ["src/a.js"]);
  assert.equal(writable.budget.maxTotalTokens, 1200);
  assert.ok(Number.isInteger(writable.budget.maxWallMs) && writable.budget.maxWallMs > 0, "内部把 deadlineAt 折算为活动墙钟，不是 Agent 输入字段");
  assert.equal(write.value.boundary.deadlineAt, "2099-01-01T00:00:00.000Z");
  assert.match(writable.verifyPrompt, /file is changed/);
});

test("batch is wired with items; watch/gated validate strictly and invalid shapes never create a task", async () => {
  const batch = normalizeTaskStart({ goal: "x", doneWhen: "y", items: ["a", "b"] });
  assert.equal(batch.ok, true, JSON.stringify(batch));
  assert.equal(batch.value.config, "batch");
  assert.deepEqual(batch.value.items, ["a", "b"]);
  assert.equal(batch.value.boundary.maxTotalTokens, undefined);
  const request = translateTaskStart(batch.value);
  assert.equal(request.topology, "mapReduce");
  assert.equal(request.taskEntry.queue, true);
  assert.deepEqual(request.taskEntry.items, ["a", "b"]);

  const noItems = normalizeTaskStart({ goal: "x", doneWhen: "y", items: [] });
  assert.equal(noItems.code, "TASK_ITEMS_REQUIRED");
  const pinned = normalizeTaskStart({ goal: "x", doneWhen: "y", model: "deepseek-official/deepseek-v4.1-flash" });
  assert.equal(pinned.ok, true);
  assert.equal(pinned.value.model, "deepseek-official/deepseek-v4.1-flash");
  assert.equal(translateTaskStart(pinned.value).model, "deepseek-official/deepseek-v4.1-flash");
  assert.equal(normalizeTaskStart({ goal: "x", doneWhen: "y", model: "bad-model" }).code, "TASK_MODEL_INVALID");
  const teamModel = normalizeTaskStart({ goal: "x", doneWhen: "y", model: "deepseek-official/deepseek-v4.1-flash", teamId: "t1" });
  assert.equal(teamModel.ok, true);
  assert.equal(teamModel.value.model, "deepseek-official/deepseek-v4.1-flash");
  assert.equal(teamModel.value.teamId, "t1");
  assert.equal(normalizeTaskStart({ planId: "p1", model: "deepseek-official/deepseek-v4.1-flash" }).code, "TASK_PLAN_CONFLICT");
  assert.equal(normalizeTaskStart({ goal: "x", doneWhen: "y", config: "batch", items: ["a"] }).code, "TASK_INVALID_ARGUMENT");
  assert.equal(normalizeTaskStart({ goal: "x", doneWhen: "y", mode: "gated", gates: ["human"] }).code, "TASK_INVALID_ARGUMENT");
  assert.equal(normalizeTaskStart({ goal: "x", doneWhen: "y", schedule: { rrule: "FREQ=HOURLY" } }).code, "TASK_SCHEDULE_INVALID");
  assert.equal(normalizeTaskStart({ goal: "x", doneWhen: "y", gates: ["human"] }).code, "TASK_GATES_INVALID");
  assert.equal(normalizeTaskStart({ goal: "x", doneWhen: "y", gates: [] }).code, "TASK_GATES_INVALID");
  assert.equal(normalizeTaskStart({ goal: "x", doneWhen: "y", items: ["a"], schedule: "hourly" }).code, "TASK_SCHEDULE_INVALID");
  assert.equal(normalizeTaskStart({ goal: "x", doneWhen: "y", items: ["a"], boundary: { workerLimit: 65 } }).code, "TASK_BOUNDARY_INVALID");
  assert.equal(normalizeTaskStart({ planId: "plan_1" }).ok, true);
  assert.equal(normalizeTaskStart({ planId: "plan_1" }).value.planId, "plan_1");
  assert.equal(normalizeTaskStart({ planId: "plan_1", goal: "x" }).code, "TASK_PLAN_CONFLICT");

  const harness = makeHarness([]);
  const toolBatch = await harness.tool.execute({ goal: "x", doneWhen: "y", items: [] }, harness.exec());
  assert.equal(toolBatch.ok, false);
  assert.equal(toolBatch.code, "TASK_ITEMS_REQUIRED");
  assert.equal(harness.events.starts.length, 0);
  const toolWatch = await harness.tool.execute({ goal: "x", doneWhen: "y", schedule: { rrule: "FREQ=HOURLY" } }, harness.exec());
  assert.equal(toolWatch.ok, false);
  assert.equal(toolWatch.code, "TASK_SCHEDULE_INVALID");
  assert.equal(harness.events.starts.length, 0);
  const toolPlan = await harness.tool.execute({ action: "plan", goal: "x", doneWhen: "y", boundary: {}, teamId: "team-a" }, harness.exec());
  assert.equal(toolPlan.ok, false);
  assert.equal(toolPlan.code, "TASK_PLAN_UNAVAILABLE");
  assert.equal(toolPlan.status, 501);
  const toolPlanStart = await harness.tool.execute({ action: "start", planId: "plan_1" }, harness.exec());
  assert.equal(toolPlanStart.ok, false);
  assert.equal(toolPlanStart.code, "TASK_PLAN_UNAVAILABLE");
  assert.equal(harness.events.starts.length, 0);
});

test("teamId 与 batch/watch 组合当前不受支持：文案只写当前能力与替代，不承诺未来接通", () => {
  for (const [args, label] of [
    [{ goal: "x", doneWhen: "y", teamId: "t1", items: ["a"] }, "batch"],
    [{ goal: "x", doneWhen: "y", teamId: "t1", schedule: { timing: { kind: "every", every_seconds: 3600 } } }, "watch"],
  ]) {
    const checked = normalizeTaskStart(args);
    assert.equal(checked.ok, false, label);
    assert.equal(checked.code, "TASK_TEAM_CONFIG_UNWIRED");
    assert.equal(checked.status, 422);
    assert.match(checked.error, /当前组合不受支持/);
    assert.doesNotMatch(checked.error, /尚未接通|待引擎|等引擎|接通后再用/);
    const hint = checked.nextAction?.text || "";
    assert.doesNotMatch(hint, /待引擎|等引擎|接通后再用|未来/);
    assert.match(checked.error, /向现有团队交办只接受单件任务/);
    assert.match(hint, /单件交办/);
    assert.match(hint, /items 原生工作池/);
  }
});

test("start translates through run.execute: bounded scope, budget and independent verifier", async () => {
  const harness = makeHarness([]);
  assert.equal(harness.tool.name, "cluster_task");
  assert.ok(!("risk" in harness.tool.parameters.properties));
  assert.ok(!("preset" in harness.tool.parameters.properties));
  assert.ok(!("taskSpec" in harness.tool.parameters.properties));
  assert.ok(!("workspace" in harness.tool.parameters.properties));

  const result = await harness.tool.execute({
    goal: "update the parser",
    doneWhen: "focused tests pass and the diff is linked",
    boundary: { writeScope: ["lib/parser.js"], maxTokens: 5000, deadlineAt: "2099-01-01T00:00:00.000Z" },
  }, harness.exec());
  assert.equal(result.ok, true);
  assert.equal(result.taskId, "new-1");
  assert.equal(result.config, "single");
  assert.equal(result.mode, "auto");
  assert.equal(result.state, "planned");
  assert.equal(result.summary, undefined);
  assert.equal(harness.events.starts.length, 1);
  const request = harness.events.starts[0];
  assert.equal(request.stage, "S2");
  assert.equal(request.permission, "workspace");
  assert.equal(request.taskSpec.writeMode, "partitioned");
  assert.equal(request.plan.verify, true);
  assert.equal(request.plan.maxFixRounds, 1);
  assert.deepEqual(request.plan.units[0].writeScope, ["lib/parser.js"]);
  assert.equal(request.plan.budget.maxTotalTokens, 5000);
  assert.ok(Number.isInteger(request.plan.budget.maxWallMs) && request.plan.budget.maxWallMs > 0, "deadlineAt 被折算为内部墙钟");
  assert.match(request.plan.verifyPrompt, /focused tests pass/);
});

test("list/view project every legacy non-terminal carrier in the workspace, including revoked or missing owners", async () => {
  const initial = [
    makeCampaign("legacy-running", { topology: "dynamicDAG" }),
    makeCampaign("legacy-paused", { status: "paused", topology: "serialWorkflow" }),
    makeCampaign("legacy-delivered", { status: "delivered", delivery: { state: "delivered", evidenceHash: "abc" } }),
    makeCampaign("legacy-no-owner", { supervisor: null }),
    makeCampaign("done", { status: "completed", topology: "single" }),
    makeCampaign("stopped", { status: "cancelled", topology: "single" }),
    makeCampaign("other-ws", { workspace: { path: "/other", id: "ws-2" }, workspaceId: "ws-2" }),
    makeCampaign("archived", { archived: true, status: "running" }),
  ];
  const harness = makeHarness(initial);
  const before = JSON.stringify(initial);
  const list = await harness.tool.execute({ action: "list" }, harness.exec());
  assert.equal(list.ok, true);
  assert.equal(list.count, 4);
  assert.deepEqual(list.tasks.map((task) => task.taskId).sort(), ["legacy-delivered", "legacy-no-owner", "legacy-paused", "legacy-running"]);
  const running = list.tasks.find((task) => task.taskId === "legacy-running");
  assert.equal(running.config, "batch");
  assert.equal(running.owner.state, "unregistered");
  assert.ok(running.gaps.some((gap) => /owner/.test(gap)));
  assert.equal(running.nextAction.owner, "human");
  assert.equal(running.nextAction.verb, "reassign_or_stop");
  const delivered = list.tasks.find((task) => task.taskId === "legacy-delivered");
  assert.ok(Array.isArray(delivered.humanDecision) && delivered.humanDecision.length > 0);
  assert.equal(delivered.nextAction.owner, "human");
  const noOwner = list.tasks.find((task) => task.taskId === "legacy-no-owner");
  assert.equal(noOwner.owner, null);
  assert.ok(noOwner.gaps.some((gap) => /owner 未知/.test(gap)));

  const view = await harness.tool.execute({ action: "view", taskId: "legacy-running" }, harness.exec());
  assert.equal(view.ok, true);
  assert.equal(view.taskId, "legacy-running");
  assert.equal(view.owner.sessionId, "old-lead");

  const other = await harness.tool.execute({ action: "view", taskId: "other-ws" }, harness.exec());
  assert.equal(other.ok, false);
  assert.equal(other.code, "TASK_OUT_OF_WORKSPACE");
  assert.equal(JSON.stringify(initial), before, "list/view must not mutate campaign carriers");
});

test("cluster_task view 的文本包含团队治理违规历史与审计不阻断的下一步", async () => {
  const harness = makeHarness([makeCampaign("legacy-running")]);
  harness.engine.teamList = () => [{
    id: "team_a", workspaceId: "ws-1", workspacePath: "/ws", name: "研究组", status: "active",
    violations: [
      { code: "member_forbidden_tool", at: "2026-01-01T00:00:00.000Z", subagentId: "sub-1", tool: "shell", callId: "call-1" },
      { code: "member_event_missing", at: "2026-01-01T00:01:00.000Z", subagentId: "sub-2" },
    ],
    runtime: { memberCount: 1, runningMembers: 0, violations: 2 },
  }];
  const viewed = await harness.tool.execute({ action: "view", taskId: "legacy-running", teamId: "team_a" }, harness.exec());
  assert.equal(viewed.ok, true, JSON.stringify(viewed));
  assert.match(viewed.text, /团队治理 team_a（研究组 · active）/);
  assert.match(viewed.text, /治理违规历史 2 条（持久保留，重启不清空）/);
  assert.match(viewed.text, /member_forbidden_tool｜subagent sub-1｜tool shell｜callId call-1｜at 2026-01-01T00:00:00\.000Z/);
  assert.match(viewed.text, /member_event_missing｜subagent sub-2｜at 2026-01-01T00:01:00\.000Z/);
  assert.match(viewed.text, /提示：以上为历史审计记录，不影响后续交办/);
  assert.equal(viewed.teamGovernance.violations.length, 2);
  assert.match(viewed.teamGovernance.nextAction.text, /历史治理记录仅作审计参考，可继续正常交办新任务/);

  // 无违规团队不出现治理违规文案，避免把正常团队渲染成违规。
  const cleanTeam = { ...harness.engine.teamList()[0], violations: [] };
  harness.engine.teamList = () => [cleanTeam];
  const clean = await harness.tool.execute({ action: "view", taskId: "legacy-running", teamId: "team_a" }, harness.exec());
  assert.equal(clean.ok, true, JSON.stringify(clean));
  assert.doesNotMatch(clean.text, /治理违规历史/);
  assert.deepEqual(clean.teamGovernance.violations, []);
});

test("cluster_task view 对仅有旧治理失败交办、无 violations 字段的团队显示旧历史缺失与审计不阻断的下一步", async () => {
  const harness = makeHarness([makeCampaign("legacy-running")]);
  harness.engine.teamList = () => [{
    id: "team_old", workspaceId: "ws-1", workspacePath: "/ws", name: "旧治理组", status: "active",
    assignments: [
      {
        id: "asg_old_1", state: "failed", stopReason: "team_governance_violation",
        startedAt: "2026-01-01T00:00:00.000Z", endedAt: "2026-01-01T00:05:00.000Z",
      },
      {
        id: "asg_old_2", state: "failed", stopReason: "team_governance_violation",
        endedAt: "2026-01-01T00:06:00.000Z",
      },
    ],
    runtime: { memberCount: 1, runningMembers: 0, violations: 0 },
  }];
  const viewed = await harness.tool.execute({ action: "view", taskId: "legacy-running", teamId: "team_old" }, harness.exec());
  assert.equal(viewed.ok, true, JSON.stringify(viewed));
  assert.match(viewed.text, /团队治理 team_old（旧治理组 · active）/);
  assert.match(viewed.text, /治理违规历史 2 条（持久保留，重启不清空）/);
  assert.match(viewed.text, /旧历史信息缺失（旧交办仅可证 stopReason=team_governance_violation，无细分违规字段）/);
  assert.match(viewed.text, /assignment asg_old_1/);
  assert.match(viewed.text, /assignment asg_old_2/);
  assert.match(viewed.text, /提示：以上为历史审计记录，不影响后续交办/);
  assert.match(viewed.teamGovernance.nextAction.text, /历史治理记录仅作审计参考，可继续正常交办新任务/);
  assert.doesNotMatch(viewed.text, /member_forbidden_tool|subagent sub-/);
  assert.equal(viewed.teamGovernance.violations.length, 2);
  assert.equal(viewed.teamGovernance.violations[0].legacy, true);
  assert.equal("code" in viewed.teamGovernance.violations[0], false);
  assert.equal("subagentId" in viewed.teamGovernance.violations[0], false);

  // 重复读取不重复计入旧历史。
  const again = await harness.tool.execute({ action: "view", taskId: "legacy-running", teamId: "team_old" }, harness.exec());
  assert.equal(again.ok, true, JSON.stringify(again));
  assert.match(again.text, /治理违规历史 2 条（持久保留，重启不清空）/);
  assert.equal(again.teamGovernance.violations.length, 2);
});

test("stop requires a reason, respects workspace and reuses existing cancel semantics", async () => {
  const harness = makeHarness([
    makeCampaign("legacy-running", { supervisor: { sessionId: "old-lead", name: "old lead" } }),
    makeCampaign("other-ws", { workspace: { path: "/other", id: "ws-2" }, workspaceId: "ws-2" }),
  ]);
  const noReason = await harness.tool.execute({ action: "stop", taskId: "legacy-running" }, harness.exec());
  assert.equal(noReason.ok, false);
  assert.equal(noReason.code, "cancel_reason_required");
  assert.equal(harness.events.cancels.length, 0);

  const other = await harness.tool.execute({ action: "stop", taskId: "other-ws", reason: "stop it" }, harness.exec());
  assert.equal(other.ok, false);
  assert.equal(other.code, "TASK_OUT_OF_WORKSPACE");
  assert.equal(harness.events.cancels.length, 0);

  const unknown = await harness.tool.execute({ action: "stop", taskId: "missing", reason: "stop it" }, harness.exec());
  assert.equal(unknown.ok, false);
  assert.equal(unknown.code, "TASK_NOT_FOUND");

  const stopped = await harness.tool.execute({ action: "stop", taskId: "legacy-running", reason: "scope is already satisfied" }, harness.exec());
  assert.equal(stopped.ok, true);
  assert.equal(stopped.state, "cancelled");
  assert.equal(harness.events.cancels.length, 1);
  assert.equal(harness.events.cancels[0].options.reason, "scope is already satisfied");
  assert.ok(harness.events.cancels[0].options.actor);
});
