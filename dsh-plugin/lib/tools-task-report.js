/**
 * tools-task-report.js — cluster_task action=report 的完整处理：
 * 项目卡片字段、常驻 Leader 团队汇报、kind/text 文本结论、项目指标四类载荷分流。
 */
import { isArchivedCampaign } from "./tools-common.js";
import {
  taskFailure, taskListRows, resolveTaskWorkspace, taskMatchesWorkspace,
} from "./tools-task-helpers.js";
import {
  metricFromReportInput, textReportFromInput, reportProjectCardFields,
} from "./tools-task-reports.js";

const METRIC_KEYS = ["metric", "key", "label", "value", "unit", "asOf"];

function hasMetricShape(input) {
  return METRIC_KEYS.some((key) => input[key] !== undefined);
}

function seedBypassFieldsOf(input) {
  return [
    "workspacePath", "path", "name", "title", "goal", "objective", "doneWhen", "owner", "stage",
    "outcomeMetrics", "outcome_metrics", "finalResult", "final_result", "humanDecision", "humanDecisions",
    "reports", "seed", "projectSeed", "project", "north_star",
  ].filter((key) => input[key] !== undefined);
}

async function handleProjectCardReport(runtime, input, exec, ctx) {
  const allowedReportKeys = new Set(["action", "taskId", "northStar", "northStars", "funnel", "projectGoal"]);
  const extra = Object.keys(input).filter((key) => !allowedReportKeys.has(key) && input[key] !== undefined);
  if (extra.length) {
    return taskFailure("提交报告失败", {
      code: "TASK_REPORT_PAYLOAD_CONFLICT", status: 422,
      error: `northStars/northStar/funnel/projectGoal 与 ${extra.join("、")} 互斥，不能同一次 report 提交（本次未保存）。项目卡只接受 action、taskId、northStars、northStar、funnel、projectGoal 六个键（northStar 是旧单值别名，不能与 northStars 同传）；kind/asOf/evidence/doneWhen/text/metric 一律互斥。`,
      nextAction: { owner: "agent", verb: "fix_fields", text: "本次只保留 northStars（或旧 northStar）、funnel、projectGoal 中的目标项（可加 taskId），删掉其余所有键；若还要报过程指标 metric 或文字汇报 text/evidence，请另发一次不带项目卡字段的独立 report（分两次调用）。" },
    });
  }
  if (ctx.roleInfo.role !== "projectOwner") {
    return taskFailure("提交项目卡片失败", {
      code: "TASK_REPORT_PROJECT_OWNER_ONLY", status: 403,
      error: `项目 northStars/funnel 只由本项目在岗 primary 项目负责人通过 report 更新；当前角色 ${ctx.roleInfo.role} 不可写，本次未保存。`,
      nextAction: { owner: "agent", verb: "inspect", text: "只有本项目在岗 primary 项目负责人可在本人工作区更新 northStars/funnel；其他角色与常驻团队 Leader 用 kind/text/evidence 汇报。" },
    });
  }
  return reportProjectCardFields(runtime.engine, exec, input, ctx.callerSessionId, runtime.now);
}

async function handleLeaderReport(runtime, input, exec) {
  if (hasMetricShape(input)) {
    return taskFailure("团队汇报失败", {
      code: "TASK_REPORT_METRIC_FORBIDDEN", status: 403,
      error: "项目指标只由项目负责人用 metric 提交；常驻 Leader 只用 kind/text/evidence 向 sponsor 单向汇报。",
      nextAction: { owner: "agent", verb: "fix_fields", text: "删掉 metric/key/label/value/unit/asOf 等字段，改用 kind=progress|blocked|completed、text 与（completed 必填的）evidence 汇报。" },
    });
  }
  if (input.teamId !== undefined || input.sinceSeq !== undefined || input.limit !== undefined) {
    return taskFailure("团队汇报失败", {
      code: "TASK_INVALID_ARGUMENT", status: 422,
      error: "report 的 kind/text 不需要 teamId/sinceSeq/limit（那些只在 view 拉取汇报时用）。",
      nextAction: { owner: "agent", verb: "fix_fields", text: "只传 kind 与 text；读取汇报用 cluster_task action=view。" },
    });
  }
  try {
    const reportTool = runtime.teamReportToolsFor()[0];
    const report = await reportTool.execute({
      ...(input.kind !== undefined ? { kind: input.kind } : {}),
      ...(input.text !== undefined ? { text: input.text } : {}),
      ...(input.evidence !== undefined ? { evidence: input.evidence } : {}),
      ...(input.abandonPendingMembers !== undefined ? { abandonPendingMembers: input.abandonPendingMembers } : {}),
    }, exec);
    if (!report?.ok) return taskFailure("团队汇报失败", report);
    return report;
  } catch (error) {
    return taskFailure("团队汇报失败", {
      code: error?.code || "TEAM_REPORT_FAILED", status: error?.status || 500, error: String(error?.message || error).slice(0, 400),
    });
  }
}

async function resolveReportTaskId(engine, input, roleInfo) {
  let reportTaskId = typeof input.taskId === "string" ? input.taskId.trim() : "";
  if (!reportTaskId && typeof roleInfo.campaignId === "string" && roleInfo.campaignId.trim()) reportTaskId = roleInfo.campaignId.trim();
  if (!reportTaskId && typeof roleInfo.nodeId === "string" && roleInfo.nodeId) {
    // 兼容没有把 campaignId 暴露给工具层的旧 runner：只按活跃 attempt 的 nodeId 找归属，不猜。
    try {
      for (const candidate of taskListRows(engine) || []) {
        const loaded = engine?.get?.(candidate?.id);
        if (loaded && Array.isArray(loaded.nodes) && loaded.nodes.some((node) => node?.id === roleInfo.nodeId)) {
          if (reportTaskId) { reportTaskId = ""; break; }
          reportTaskId = loaded.id;
        }
      }
    } catch { reportTaskId = ""; }
  }
  return reportTaskId;
}

async function loadReportCampaign(engine, reportTaskId) {
  let reportCampaign = null;
  try { reportCampaign = typeof engine?.get === "function" ? engine.get(reportTaskId) : null; } catch { reportCampaign = null; }
  if (!reportCampaign) {
    return { ok: false, failure: taskFailure("提交报告失败", { code: "TASK_NOT_FOUND", status: 404, error: `未找到任务 ${reportTaskId}。` }) };
  }
  if (isArchivedCampaign(reportCampaign)) {
    return { ok: false, failure: taskFailure("提交报告失败", { code: "TASK_ARCHIVED", status: 409, error: `任务 ${reportTaskId} 已归档，不能继续提交报告。` }) };
  }
  return { ok: true, campaign: reportCampaign };
}

async function resolveTextReportContext(engine, exec, reportCampaign, reportTaskId) {
  let reportRows = [];
  try { reportRows = taskListRows(engine) || []; } catch { reportRows = []; }
  const reportContext = await resolveTaskWorkspace(engine, exec, reportRows);
  if (!reportContext) {
    return {
      ok: false,
      failure: taskFailure("提交报告失败", {
        code: "TASK_WORKSPACE_UNRESOLVED", status: 409, error: "无法确定当前会话工作区：不能安全提交报告。",
        nextAction: { owner: "agent", verb: "fix_fields", text: "回到有工作区的会话后重试；不要猜工作区。" },
      }),
    };
  }
  const reportRow = reportRows.find((item) => item && item.id === reportTaskId) || null;
  if (!taskMatchesWorkspace([reportCampaign, reportRow], reportContext)) {
    return {
      ok: false,
      failure: taskFailure("提交报告失败", {
        code: "TASK_OUT_OF_WORKSPACE", status: 403, error: `任务 ${reportTaskId} 不属于当前会话工作区，不能提交报告。`,
      }),
    };
  }
  return { ok: true };
}

async function submitTextReport(engine, reportCampaign, checkedText, ctx) {
  if (typeof engine?.report !== "function") {
    return taskFailure("提交报告失败", {
      code: "TASK_REPORT_UNAVAILABLE", status: 501, error: "引擎未提供 report 写入接口；本次报告未保存。",
    });
  }
  let reportResult;
  try {
    reportResult = await engine.report(reportCampaign, checkedText.value.kind, checkedText.value.text, {
      source: "cluster_task.report",
      reporterRole: ctx.roleInfo.role,
      reporterSessionId: ctx.callerSessionId,
      evidence: checkedText.value.evidence,
      ...(typeof ctx.roleInfo.nodeId === "string" ? { nodeId: ctx.roleInfo.nodeId } : {}),
      ...(typeof ctx.roleInfo.attemptId === "string" ? { attemptId: ctx.roleInfo.attemptId } : {}),
    });
  } catch (error) {
    return taskFailure("提交报告失败", {
      code: error?.code || "TASK_REPORT_FAILED", status: error?.status || 500, error: String(error?.message || error).slice(0, 400),
    });
  }
  if (!reportResult?.ok) return taskFailure("提交报告失败", reportResult || {});
  return {
    ...reportResult,
    ok: true,
    taskId: reportCampaign.id,
    kind: checkedText.value.kind,
    text: checkedText.value.text,
    evidence: checkedText.value.evidence,
    reporterRole: ctx.roleInfo.role,
    reportText: `已提交 ${ctx.roleInfo.role} 报告（${checkedText.value.kind}）到任务 ${reportCampaign.id}；evidence ${checkedText.value.evidence.length} 条，reportId=${reportResult.reportId || "未返回"}。`,
    nextAction: { owner: "agent", verb: "inspect", text: "报告已写入该任务；用 action=view 回读，不把提交等同验收。" },
  };
}

async function handleTextReport(runtime, input, exec, ctx) {
  const engine = runtime.engine;
  const textRoles = ["projectOwner", "caller", "verifier", "reduce", "supervisor", "auditor", "campaignLead"];
  if (!textRoles.includes(ctx.roleInfo.role)) {
    return taskFailure("提交报告失败", {
      code: "TASK_REPORT_ROLE_FORBIDDEN", status: 403,
      error: `当前角色 ${ctx.roleInfo.role} 不能提交 kind/text 报告。`,
    });
  }
  const checkedText = textReportFromInput(input);
  if (!checkedText.ok) return taskFailure("提交报告失败", checkedText);
  const reportTaskId = await resolveReportTaskId(engine, input, ctx.roleInfo);
  if (!reportTaskId) {
    return taskFailure("提交报告失败", {
      code: "TASK_ID_REQUIRED", status: 422,
      error: "report 提交文字结论需要 taskId（当前角色不是已绑定任务的活跃节点时无法自动归属）。",
      nextAction: { owner: "agent", verb: "fix_fields", text: "带上要汇报的 taskId 再调用 report；不要猜归属。" },
    });
  }
  const loaded = await loadReportCampaign(engine, reportTaskId);
  if (!loaded.ok) return loaded.failure;
  const context = await resolveTextReportContext(engine, exec, loaded.campaign, reportTaskId);
  if (!context.ok) return context.failure;
  return submitTextReport(engine, loaded.campaign, checkedText, ctx);
}

function buildMetricReportValue(result, metric, workspaceId) {
  const returnedMetric = result && typeof result === "object" && !Array.isArray(result)
    ? (result.metric || result.projectMetric || metric) : metric;
  return {
    ...(result && typeof result === "object" && !Array.isArray(result) ? result : {}),
    ok: true,
    metric: returnedMetric,
    workspaceId,
    text: (result && typeof result === "object" && typeof result.text === "string" && result.text)
      || `已提交项目指标 ${metric.key}=${metric.value}${metric.unit ? ` ${metric.unit}` : ""}（asOf=${metric.asOf}；来源 evidence=${metric.evidence}）；仅存取与展示，不做领域推断。`,
    nextAction: {
      owner: "agent", verb: "inspect",
      text: "指标已提交；当前指标见本次成功回执（metric/workspaceId）。需要复核本区指标时对当前工作区任务调用 action=view（最多展示三项 outcomeMetrics）；list 不返回指标。",
    },
  };
}

async function handleMetricReport(runtime, input, exec, ctx) {
  const engine = runtime.engine;
  if (!(ctx.roleInfo.role === "projectOwner" || ctx.roleInfo.role === "caller")) {
    return taskFailure("提交项目指标失败", {
      code: "TASK_REPORT_METRIC_OWNER_ONLY", status: 403,
      error: "项目指标只由项目负责人提交；当前角色可提交 kind/text/evidence 的复核结论或异常。",
      nextAction: { owner: "agent", verb: "fix_fields", text: "去掉 metric/key/label/value/unit/asOf，改用 kind/text/evidence 汇报。" },
    });
  }
  if (input.teamId !== undefined || input.sinceSeq !== undefined || input.limit !== undefined) {
    return taskFailure("提交项目指标失败", {
      code: "TASK_INVALID_ARGUMENT", status: 422,
      error: "report 的项目指标不接受 teamId/sinceSeq/limit；这些字段只用于 view 拉取团队汇报。",
      nextAction: { owner: "agent", verb: "fix_fields", text: "只传 metric；要过滤团队汇报请在 cluster_task action=view 里传 teamId/sinceSeq/limit。" },
    });
  }
  const checkedMetric = metricFromReportInput(input, runtime.now);
  if (!checkedMetric.ok) return taskFailure("提交项目指标失败", checkedMetric);
  let rows = [];
  try { rows = taskListRows(engine) || []; } catch { rows = []; }
  const context = await resolveTaskWorkspace(engine, exec, rows);
  if (!context) {
    return taskFailure("提交项目指标失败", {
      code: "TASK_WORKSPACE_UNRESOLVED", status: 409, error: "无法确定当前会话工作区：不能安全提交项目指标。",
      nextAction: { owner: "agent", verb: "fix_fields", text: "回到有工作区的项目负责人会话后重试；不要猜工作区。" },
    });
  }
  const workspaceId = context.ids.size > 0 ? [...context.ids][0] : context.path;
  const metric = { ...checkedMetric.value, workspaceId, source: "cluster_task.report" };
  if (typeof engine?.reportWorkMetric !== "function") {
    return taskFailure("提交项目指标失败", {
      code: "METRICS_UNAVAILABLE", status: 501,
      error: "当前环境无法保存项目指标，本次未落盘；不要写本地指标文件或另建真相源。",
      nextAction: { owner: "agent", verb: "inspect", text: "当前环境无法保存，本次未落盘；不要写本地指标文件或另建真相源。" },
    });
  }
  const actor = (() => { try { return runtime.auth.actor(exec); } catch { return null; } })();
  let result;
  try {
    result = await engine.reportWorkMetric({ workspaceId, workspacePath: context.path || null, sessionId: ctx.callerSessionId, metric, actor });
  } catch (error) {
    return taskFailure("提交项目指标失败", {
      code: error?.code || "TASK_REPORT_FAILED", status: error?.status || 500, error: String(error?.message || error).slice(0, 400),
    });
  }
  if (result?.ok === false) return taskFailure("提交项目指标失败", result || {});
  return buildMetricReportValue(result, metric, workspaceId);
}

export async function handleTaskReport(runtime, input, exec, ctx) {
  const northStarPresent = input.northStar !== undefined;
  const northStarsPresent = input.northStars !== undefined;
  const funnelPresent = input.funnel !== undefined;
  const projectGoalPresent = input.projectGoal !== undefined;
  const projectCardShape = northStarPresent || northStarsPresent || funnelPresent || projectGoalPresent;
  if (projectCardShape) return handleProjectCardReport(runtime, input, exec, ctx);
  const seedBypassFields = seedBypassFieldsOf(input);
  if (seedBypassFields.length) {
    return taskFailure("提交报告失败", {
      code: "TASK_REPORT_PAYLOAD_CONFLICT", status: 422,
      error: `report 未传 northStars/funnel 时也不能改写项目种子字段 ${seedBypassFields.join("、")}（本次未保存）：goal/doneWhen/name 等只能在 start 时写入，后续项目卡只能更新 northStars 与 funnel。`,
      nextAction: { owner: "agent", verb: "fix_fields", text: "若要更新主目标进度/漏斗，只传 northStars 和/或 funnel（旧 northStar 单值仅兼容；不带 kind/asOf/evidence/doneWhen/text/metric）；若要交任务进展/完成汇报，请去掉 doneWhen/goal 等种子键只传 kind/text/evidence。" },
    });
  }
  if (ctx.leaderTeam) return handleLeaderReport(runtime, input, exec, ctx);
  const metricShape = hasMetricShape(input);
  const textShape = input.kind !== undefined || input.text !== undefined || (input.evidence !== undefined && !metricShape);
  if (metricShape && (input.kind !== undefined || input.text !== undefined)) {
    return taskFailure("提交报告失败", {
      code: "TASK_REPORT_PAYLOAD_CONFLICT", status: 422, field: "metric",
      error: "report 的 kind/text/evidence 与 metric 载荷不能混传；文字结论用 kind/text/evidence，项目指标用 metric 或平铺 key/label/value。",
      nextAction: { owner: "agent", verb: "fix_fields", text: "二选一：提交文字报告，或提交项目指标。" },
    });
  }
  if (textShape) return handleTextReport(runtime, input, exec, ctx);
  if (!metricShape) {
    return taskFailure("提交报告失败", {
      code: "TASK_REPORT_PAYLOAD_REQUIRED", status: 422,
      error: "report 需要 kind/text/evidence（文字结论）或 metric{key,label,value,unit?,asOf,evidence}（项目负责人提交的项目指标）。",
    });
  }
  return handleMetricReport(runtime, input, exec, ctx);
}
