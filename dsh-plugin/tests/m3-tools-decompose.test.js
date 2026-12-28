/**
 * M3 tools 拆分回归：验证拆出的 hint、失败值、report 校验、renderCampaign 与
 * cluster_task/cluster_team 关键分支保持原行为（纯模块单测，不依赖 engine/runner）。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { createClusterTools, renderCampaign, constructTaskHints } from "../lib/tools.js";
import { taskFailure } from "../lib/tools-task-helpers.js";
import {
  metricFromReportInput, textReportFromInput, projectCardPatchFromReportInput,
} from "../lib/tools-task-reports.js";

test("constructTaskHints：提示文案不再引导加载 skill，但结构与条件保持不变", () => {
  const longGoal = "这是一条足够长的任务说明，用来验证派单任务书不需要再显式提及要加载的技能名称，只说明数据与完成标准即可。";
  const hints = constructTaskHints({ config: "single", goal: longGoal });
  const skillHint = hints.find((h) => h.code === "skill_refs_should_be_named");
  assert.ok(skillHint);
  assert.doesNotMatch(skillHint.text, /加载 skill/);
  assert.match(skillHint.text, /无需调用 skill 工具/);
  assert.match(skillHint.text, /规则文件/);

  const withSkill = constructTaskHints({ config: "single", goal: `加载 skill：kb-x。${longGoal}` });
  assert.equal(withSkill.some((h) => h.code === "skill_refs_should_be_named"), false);

  const dup = constructTaskHints({ config: "batch", items: ["app-a", "app-a"], goal: "加载 skill：kb-x" });
  assert.ok(dup.some((h) => h.code === "items_duplicate"));
  assert.equal(dup.some((h) => h.code === "skill_refs_should_be_named"), false);

  const workerLimit = constructTaskHints({ config: "single", teamId: "t1", goal: "做某件事", boundary: { workerLimit: 4 } });
  assert.ok(workerLimit.some((h) => h.code === "worker_limit_high" && /并发上限 10/.test(h.text)));
  assert.deepEqual(constructTaskHints(null), []);
});

test("拆出的 taskFailure：保留 code/status/field/errors/details 与插件重启瞬时重试指引", () => {
  const failure = taskFailure("执行失败", {
    code: "plugin_disposed", status: 503, error: "插件热载中", field: "goal",
    errors: ["e1", "e2"], details: { why: "x" }, fixHints: ["稍后重试"],
  }, { taskId: "t9", config: "single" });
  assert.equal(failure.ok, false);
  assert.equal(failure.code, "plugin_disposed");
  assert.equal(failure.status, 503);
  assert.equal(failure.field, "goal");
  assert.equal(failure.taskId, "t9");
  assert.deepEqual(failure.errors, ["e1", "e2"]);
  assert.deepEqual(failure.details, { why: "x" });
  assert.deepEqual(failure.fixHints, ["稍后重试"]);
  assert.equal(failure.nextAction.owner, "agent");
  assert.equal(failure.nextAction.verb, "retry");
  assert.match(failure.text, /code=plugin_disposed, status=503, field=goal/);
  assert.ok(failure.gaps.includes("插件热载中"));
  assert.equal(failure.state, null);
  assert.equal(failure.evidence.length, 0);
});

test("拆出的 report 校验：metric/text/项目卡片分支与边界", () => {
  const now = "2026-01-02T03:04:05.000Z";
  const metric = metricFromReportInput({ metric: { key: "k", label: "L", value: 3, evidence: "e" } }, now);
  assert.equal(metric.ok, true);
  assert.equal(metric.value.asOf, now);
  assert.equal(metric.value.unit, "");
  assert.equal(metricFromReportInput({ key: "k", label: "L", value: "v", evidence: "e" }, now).value.key, "k");
  assert.equal(metricFromReportInput({ metric: { key: "k", label: "L", value: 1, evidence: "e" }, key: "x" }, now).code, "TASK_METRIC_CONFLICT");
  assert.equal(metricFromReportInput({}, now).code, "TASK_REPORT_PAYLOAD_REQUIRED");
  assert.equal(metricFromReportInput({ metric: "bad" }, now).code, "TASK_METRIC_INVALID");
  assert.equal(metricFromReportInput({ metric: { key: "k", label: "L", value: NaN, evidence: "e" } }, now).field, "metric.value");
  assert.equal(metricFromReportInput({ metric: { key: "k", label: "L", value: 1, unit: "x".repeat(31), evidence: "e" } }, now).field, "metric.unit");
  assert.equal(metricFromReportInput({ metric: { key: "k", label: "L", value: 1, evidence: "" } }, now).field, "metric.evidence");

  const text = textReportFromInput({ kind: "completed", text: "  done  ", evidence: ["ref-1", { kind: "url", ref: "https://x", asOf: "2026-01-01" }] });
  assert.equal(text.ok, true);
  assert.equal(text.value.text, "done");
  assert.equal(text.value.evidence.length, 2);
  assert.equal(text.value.evidence[1].kind, "url");
  assert.equal(textReportFromInput({ kind: "nope", text: "x" }).field, "kind");
  assert.equal(textReportFromInput({ text: "" }).field, "text");
  assert.equal(textReportFromInput({ text: "x", evidence: [""] }).field, "evidence[0]");
  assert.equal(textReportFromInput({ text: "x", evidence: [{ ref: "" }] }).field, "evidence[0]");

  const patch = projectCardPatchFromReportInput({
    projectGoal: { goal: " 主目标 ", doneWhen: " 完成 " },
    northStar: { label: "闭环", value: 3, unit: "个" },
    funnel: [{ label: "层1", value: 2 }],
  }, now);
  assert.equal(patch.ok, true);
  assert.deepEqual(patch.fields, ["northStar", "funnel", "projectGoal"]);
  assert.equal(patch.value.goal, "主目标");
  assert.equal(patch.value.doneWhen, "完成");
  assert.equal(projectCardPatchFromReportInput({ projectGoal: { goal: "" } }, now).field, "projectGoal");
  assert.equal(projectCardPatchFromReportInput({ projectGoal: { goal: "ok", extra: 1 } }, now).field, "projectGoal");
  assert.equal(projectCardPatchFromReportInput({ northStar: { label: "x", value: true } }, now).field, "northStar");
  assert.equal(projectCardPatchFromReportInput({ funnel: [] }, now).field, "funnel");
});

test("renderCampaign：拆分后段落顺序、文案与报表详情保持原样", () => {
  const campaign = {
    id: "c9", objective: "目标", status: "running", topology: "single", stage: "S1",
    workspace: { path: "/ws" }, policy: { nodeMode: "subagent", canary: true, maxParallel: 2 },
    taskSpec: { risk: "r1", writeMode: "readOnly" },
    capacity: { execute: 4, integrate: 2, verify: 2, tool: 4 },
    units: [{ id: "u1", status: "accepted" }],
    nodes: [{ id: "u1", kind: "unit", status: "completed", model: { model: "m1", tier: 2, family: "f" }, deps: [] }],
    plan: {
      defaultsVersion: "2026-12-16", verify: true, maxFixRounds: 1, maxFixRoundsSource: "default:2026-12-16",
      canary: { requested: true, effective: false, reason: "single_unit" }, topologyDecidedBy: "rule",
    },
    fixRounds: [],
    reports: [{ id: "r1", kind: "completed", text: "done", deliveryState: "delivered", at: "2026-01-01T00:00:00.000Z" }],
    scorecard: { acceptedUnits: 1, totalUnits: 1, tokens: { input: 10, output: 5 }, tokensPerAcceptedUnit: 15, retries: 0 },
  };
  const text = renderCampaign(campaign);
  const expectedOrder = [
    "campaign c9", "目标：目标", "状态：running", "验收（派生）：1/1 accepted", "拓扑：single",
    "预设：未使用（显式/默认参数）", "默认值：defaultsVersion 2026-12-16", "首单元探针：不适用",
    "自动修复轮次上限：1", "独立验收：是", "单元：1/1 accepted", "- [unit] u1 completed",
    "scorecard：1/1 单元 · token 15", "汇报：1 条 · 已送达 1", "最近汇报",
  ];
  let cursor = -1;
  for (const line of expectedOrder) {
    const at = text.indexOf(line);
    assert.ok(at > cursor, `渲染顺序/文案缺失：${line}`);
    cursor = at;
  }
  assert.doesNotMatch(text, /最近汇报详情（倒序/);

  const detailed = renderCampaign(campaign, { reports: 5 });
  assert.match(detailed, /最近汇报详情（倒序，最新在前，最多 5 条）/);
  assert.match(detailed, /#1 id=r1 · at=2026-01-01T00:00:00.000Z · kind=completed · deliveryState=delivered/);
  assert.equal(renderCampaign(null), "（campaign 详情不可用）");
});

function makeEngine(overrides = {}) {
  const campaign = overrides.campaign || {
    id: "c9", status: "planned", topology: "single", objective: "做一件事",
    workspace: { path: "/ws" }, taskSpec: { risk: "r1", writeMode: "readOnly" },
    units: [], nodes: [], plan: { topologyDecidedBy: "rule" },
    policy: { nodeMode: "session", canary: true }, capacity: { execute: 4, integrate: 4, verify: 4, tool: 4 }, errors: [],
  };
  return {
    list: () => [{ id: "c9", workspacePath: "/ws" }],
    get: (id) => (id === "c9" ? campaign : null),
    resolveSessionWorkspace: async () => "/ws",
    workMetrics: () => ({ projects: [] }),
    teamList: () => [],
    teamHire: async () => ({ ok: true, team: { id: "t1" }, text: "hired" }),
    ...overrides.engine,
  };
}

const EXEC = { agent: { sessionId: "s1", name: "lead" } };

test("cluster_task 入口校验/角色门与拆分后的 handler 分发", async () => {
  const task = createClusterTools({ engine: makeEngine() })[0];
  const invalidAction = await task.execute({ action: "nope" }, EXEC);
  assert.equal(invalidAction.code, "TASK_INVALID_ACTION");
  assert.equal(invalidAction.status, 422);

  const retired = await task.execute({ action: "list", actionKey: "x" }, EXEC);
  assert.equal(retired.code, "TASK_INVALID_ARGUMENT");

  const anonymous = await task.execute({ action: "list" }, {});
  assert.equal(anonymous.code, "TASK_ROLE_REQUIRED");

  const list = await task.execute({ action: "list" }, EXEC);
  assert.equal(list.ok, true);
  assert.equal(list.count, 1);

  const badStatus = await task.execute({ action: "list", status: "weird" }, EXEC);
  assert.equal(badStatus.code, "TASK_STATUS_INVALID");

  const viewMissing = await task.execute({ action: "view" }, EXEC);
  assert.equal(viewMissing.code, "TASK_ID_REQUIRED");

  const view = await task.execute({ action: "view", taskId: "c9", teamId: undefined }, EXEC);
  assert.equal(view.ok, true);
  assert.equal(view.taskId, "c9");

  const nextNoId = await task.execute({ action: "next" }, EXEC);
  assert.equal(nextNoId.code, "TASK_ID_REQUIRED");
  const next = await task.execute({ action: "next", taskId: "c9" }, EXEC);
  assert.equal(next.code, "QUEUE_UNAVAILABLE");
  const complete = await task.execute({ action: "complete", taskId: "c9" }, EXEC);
  assert.equal(complete.code, "QUEUE_UNAVAILABLE");

  const planNoTeam = await task.execute({ action: "plan", goal: "做个规划", doneWhen: "产出计划" }, EXEC);
  assert.equal(planNoTeam.code, "TASK_PLAN_TEAM_REQUIRED");

  const startMissingGoal = await task.execute({ action: "start", goal: "x" }, EXEC);
  assert.equal(startMissingGoal.ok, false);
  assert.match(startMissingGoal.code, /^TASK_/);
});

test("cluster_task start：request 构造与回执组装（fake engine，不触网不落盘）", async () => {
  let captured = null;
  const campaign = {
    id: "c9", status: "planned", topology: "single", objective: "做一件事", workspace: { path: "/ws" },
    taskSpec: { risk: "r1", writeMode: "readOnly" }, units: [], nodes: [], plan: { topologyDecidedBy: "rule" },
    policy: { nodeMode: "session", canary: true }, capacity: { execute: 4, integrate: 4, verify: 4, tool: 4 }, errors: [],
  };
  const engine = makeEngine({
    campaign,
    engine: { startCampaign: async (request, opts) => { captured = { request, opts }; return { ok: true, campaign, errors: [] }; } },
  });
  const task = createClusterTools({ engine })[0];
  const result = await task.execute({ action: "start", goal: "做一件事", doneWhen: "完成" }, EXEC);
  assert.equal(result.ok, true);
  assert.equal(result.taskId, "c9");
  assert.match(result.text, /已交办 c9（single\/auto）/);
  assert.ok(captured);
  assert.equal(captured.request.objective, "做一件事");
  assert.equal(captured.request.stage, "S1");
  assert.equal(captured.request.permission, "readonly");
  assert.equal(captured.request.owner.sessionId, "s1");
  assert.equal(captured.request.supervisor.sessionId, "s1");
  assert.equal(captured.request.policyVersion, "v2");
  assert.ok(captured.request.plan.defaultsVersion);
  assert.equal(captured.request.plan.verify, true);
  assert.equal(captured.request.plan.maxFixRounds, 1);
  assert.equal(captured.request.plan.topology, "single");
  assert.deepEqual(captured.opts, { source: "tool", actor: { principalId: "agent:s1", kind: "agent", origin: "tool", trust: "host" } });
});

test("cluster_task report：项目卡片/指标分支的角色与载荷限制", async () => {
  const task = createClusterTools({ engine: makeEngine() })[0];
  const northStar = await task.execute({ action: "report", northStar: "50%" }, EXEC);
  assert.equal(northStar.code, "TASK_REPORT_PROJECT_OWNER_ONLY");
  const bypass = await task.execute({ action: "report", goal: "偷改种子" }, EXEC);
  assert.equal(bypass.code, "TASK_REPORT_PAYLOAD_CONFLICT");
  const nothing = await task.execute({ action: "report" }, EXEC);
  assert.equal(nothing.code, "TASK_REPORT_PAYLOAD_REQUIRED");
  const mixed = await task.execute({ action: "report", text: "x", metric: { key: "k", label: "L", value: 1, evidence: "e" } }, EXEC);
  assert.equal(mixed.code, "TASK_REPORT_PAYLOAD_CONFLICT");
  const badText = await task.execute({ action: "report", kind: "completed", text: "" }, EXEC);
  assert.equal(badText.field, "text");
  const textNoTask = await task.execute({ action: "report", text: "完成" }, EXEC);
  assert.equal(textNoTask.code, "TASK_ID_REQUIRED");

  let reported = null;
  const engine = makeEngine({
    engine: {
      reportWorkMetric: async (payload) => { reported = payload; return { ok: true, metric: payload.metric, text: "已记" }; },
    },
  });
  const metricTask = createClusterTools({ engine })[0];
  const metricRes = await metricTask.execute({ action: "report", metric: { key: "k", label: "L", value: 2, unit: "个", evidence: "e" } }, EXEC);
  assert.equal(metricRes.ok, true);
  assert.equal(metricRes.metric.key, "k");
  assert.equal(metricRes.text, "已记");
  assert.equal(reported.workspaceId, "/ws");
  assert.equal(reported.metric.source, "cluster_task.report");
  assert.equal(reported.sessionId, "s1");
});

test("cluster_task stop/resume 边界与 cluster_team 校验", async () => {
  const task = createClusterTools({ engine: makeEngine() })[0];
  const stopMissing = await task.execute({ action: "stop" }, EXEC);
  assert.equal(stopMissing.code, "TASK_ID_REQUIRED");
  const stopUnknown = await task.execute({ action: "stop", taskId: "missing", reason: "清理" }, EXEC);
  assert.equal(stopUnknown.code, "TASK_NOT_FOUND");
  const resumeMissing = await task.execute({ action: "resume" }, EXEC);
  assert.equal(resumeMissing.code, "TASK_ID_REQUIRED");
  const resumeUnknown = await task.execute({ action: "resume", taskId: "missing" }, EXEC);
  assert.equal(resumeUnknown.code, "TASK_NOT_FOUND");

  const tools = createClusterTools({ engine: makeEngine(), withPublicTeam: true });
  const team = tools.find((tool) => tool.name === "cluster_team");
  const badAction = await team.execute({ action: "explode" }, EXEC);
  assert.equal(badAction.code, "TEAM_INVALID_ACTION");
  const unknownField = await team.execute({ action: "list", workspaceId: "ws" }, EXEC);
  assert.equal(unknownField.code, "TEAM_INVALID_ARGUMENT");
  const list = await team.execute({ action: "list" }, EXEC);
  assert.equal(list.ok, true);
  assert.equal(list.count, 0);
  const anonymous = await team.execute({ action: "list" }, {});
  assert.equal(anonymous.code, "TEAM_ROLE_REQUIRED");
});
