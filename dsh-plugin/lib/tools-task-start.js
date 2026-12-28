/**
 * tools-task-start.js — cluster_task action=start 的完整处理（含 planId 启用、teamId 交办、
 * 跨区特殊临时会话、watch 宿主定时绑定、batch 工作池唤醒与失败回执）。
 *
 * 从 tools.js 巨型 execute 中拆出；所有分支继续拆成小函数，保持原有顺序/文案/错误码。
 */
import { TASK_CONFIGS, TASK_MODES, normalizeTaskStart, translateTaskStart } from "./task-entry.js";
import { constructTaskHints, hostModelForExec } from "./tools-common.js";
import {
  taskFailure, taskListRows, resolveTaskWorkspace, teamMatchesWorkspace, taskCardFrom,
} from "./tools-task-helpers.js";
import { executeTeamAction } from "./tools-team.js";

async function handleTempSessionStart(runtime, input, exec) {
  // 0045 §6：显式 workspaceId 不走普通交办（normalizeTaskStart 也不接受这些字段）：
  // 只有当前项目负责人能发起，目标区有项目负责人时必须改用 cluster_peer_send。
  const service = runtime.tempSessionServiceFor();
  if (!service) {
    return taskFailure("跨区特殊临时会话创建失败", {
      code: "TEMP_SESSION_UNAVAILABLE", status: 503,
      error: "当前实例未接通跨区特殊临时会话服务（缺状态目录或服务初始化失败），未创建任何会话。",
    });
  }
  let result;
  try {
    result = await service.create(input, exec);
  } catch (error) {
    result = {
      ok: false, code: error?.code || "TEMP_SESSION_FAILED", status: error?.status || 500,
      error: String(error?.message || error),
    };
  }
  if (!result || result.ok !== true) {
    const failed = taskFailure("跨区特殊临时会话创建失败", result || {});
    return {
      ...failed,
      ...(result?.peerPath ? { peerPath: result.peerPath } : {}),
      ...(result?.target ? { target: result.target } : {}),
      ...(result?.field ? { field: result.field } : {}),
    };
  }
  return result;
}

async function handlePlanIdStart(runtime, normalized, exec) {
  const engine = runtime.engine;
  if (typeof engine?.startWorkPlan !== "function") {
    return taskFailure("交办未完成", {
      code: "TASK_PLAN_UNAVAILABLE", status: 501,
      error: `已收到 planId=${normalized.planId}，但当前环境无法启用已登记规划：本次未创建任务。`,
      nextAction: { owner: "agent", verb: "inspect", text: "当前不可用，不要反复调用 start(planId)；保留 planId 与规划团队回执，改用当前可用的 action=start 普通交办（goal/doneWhen/boundary）或 items 工作池。" },
    });
  }
  let planStartContext = null;
  try { planStartContext = await resolveTaskWorkspace(engine, exec, taskListRows(engine)); } catch { planStartContext = null; }
  const planStartPath = planStartContext?.path || null;
  const planHostModel = await hostModelForExec(exec?.agent, engine);
  let planStarted;
  try {
    planStarted = await engine.startWorkPlan({ planId: normalized.planId, ...(planStartPath ? { workspacePath: planStartPath } : {}) , ...(planHostModel ? { hostModel: planHostModel } : {}) });
  } catch (error) {
    planStarted = { ok: false, code: error?.code || "PLAN_START_FAILED", status: error?.status || 500, error: String(error?.message || error) };
  }
  if (!planStarted?.ok) {
    const failed = taskFailure("交办未完成", planStarted || {}, { config: "single", mode: "auto" });
    return {
      ...failed,
      ...(planStarted?.taskId ? { taskId: planStarted.taskId } : {}),
      ...(planStarted?.details !== undefined ? { details: planStarted.details } : {}),
      planId: normalized.planId,
    };
  }
  const planTaskId = planStarted.taskId || planStarted.campaign?.id || planStarted.campaignId || null;
  let full = null;
  if (planTaskId && typeof engine?.get === "function") {
    try { full = engine.get(planTaskId) || null; } catch { full = null; }
  }
  if (!full) {
    return {
      ok: true, taskId: planTaskId, planId: normalized.planId, state: String(planStarted.status || "planned"),
      config: "single", mode: "auto", owner: null, evidence: [], gaps: [], humanDecision: null,
      nextAction: { owner: "agent", verb: "view", text: "WorkPlan 已启用；稍后用 action=view 回读任务。", entry: { tool: "cluster_task", args: { action: "view", taskId: planTaskId } } },
      text: `已启用 WorkPlan ${normalized.planId}，taskId=${planTaskId || "（未返回）"}；稍后用 action=view 回读。`,
    };
  }
  const card = taskCardFrom(engine, full);
  return {
    ...card, ok: true, taskId: card.taskId, planId: normalized.planId, config: "single", mode: "auto",
    warnings: Array.isArray(planStarted.warnings) ? planStarted.warnings : [],
    nextAction: card.nextAction,
    text: `已按 WorkPlan ${normalized.planId} 启用任务 ${card.taskId}（${card.state}）。\n${card.text}`,
  };
}

async function handleTeamAssignmentStart(runtime, normalized, exec) {
  // 0044 §5.3：teamId 即向现有常驻团队交办，原 cluster_task team_assign 合并到 start。
  const assigned = await executeTeamAction(runtime, "team_assign", {
    teamId: normalized.teamId, goal: normalized.goal, doneWhen: normalized.doneWhen,
    ...(normalized.boundary && Object.keys(normalized.boundary).length ? { boundary: normalized.boundary } : {}),
    ...(normalized.model ? { model: normalized.model } : {}),
  }, exec);
  if (!assigned?.ok) {
    return taskFailure("交办失败", assigned || {}, {
      config: "single", mode: "auto", teamId: normalized.teamId,
      nextAction: assigned?.nextAction || { owner: "agent", verb: "inspect", text: "先看错误，不要重复交办；用 cluster_team action=list 确认团队 id 与状态。" },
    });
  }
  const assignmentId = assigned.assignment?.id || null;
  const taskId = assigned.taskId ?? assigned.assignment?.taskId ?? assigned.assignment?.campaignId ?? null;
  const nextAction = assigned.nextAction || (taskId
    ? { owner: "agent", verb: "view", text: "已向现有团队交办；用 cluster_task action=view 回读。", entry: { tool: "cluster_task", args: { action: "view", taskId } } }
    : { owner: "agent", verb: "inspect", text: "已向现有团队交办；用 cluster_task action=list 查看本队可领/已领工作。", entry: { tool: "cluster_task", args: { action: "list" } } });
  return {
    ...assigned,
    ok: true,
    taskId,
    config: "single",
    mode: "auto",
    teamId: normalized.teamId,
    ...(assignmentId ? { assignmentId } : {}),
    nextAction,
    text: `${assigned.text || `已向团队 ${normalized.teamId} 交办`}${assignmentId ? `（assignmentId=${assignmentId}）` : ""}`,
  };
}

async function resolvePoolActiveTeams(runtime, normalized, exec) {
  const engine = runtime.engine;
  if (!(normalized.config === "batch" && !normalized.teamId && typeof engine?.teamList === "function")) {
    return { poolActiveTeams: null };
  }
  let batchContext = null;
  try { batchContext = await resolveTaskWorkspace(engine, exec, taskListRows(engine)); } catch { batchContext = null; }
  let allTeams = [];
  try { allTeams = engine.teamList() || []; } catch { allTeams = []; }
  const runningCount = (team) => (Array.isArray(team.assignments) ? team.assignments.filter((item) => item?.state === "running").length : 0);
  const poolActiveTeams = (Array.isArray(allTeams) ? allTeams : [])
    .filter((team) => team?.status === "active" && team?.leader?.sessionId && (!batchContext || teamMatchesWorkspace(team, batchContext)))
    .sort((a, b) => (runningCount(a) - runningCount(b)) || String(a.id).localeCompare(String(b.id)));
  if (poolActiveTeams.length === 0) {
    return {
      failure: taskFailure("批次工作池没有可领取的团队", {
        code: "TASK_POOL_NO_CLAIMANT", status: 422, field: "items",
        error: "items 工作池只能由常驻团队 Leader 用 next 领取（负责人不能 next）；当前工作区没有 active 常驻团队。本次未创建任务。",
        nextAction: {
          owner: "agent", verb: "fix_fields",
          text: "先用 cluster_team action=hire 建一个常驻团队，或不带 items 改用单件 action=start 交办。",
        },
      }),
    };
  }
  return { poolActiveTeams };
}

function watchAttachFailure(engine, attached, taskId) {
  let cancelled = null;
  try {
    cancelled = engine.cancel(taskId, {
      reason: `值守宿主定时任务创建失败，回滚任务载体：${String(attached?.error || attached?.code || "schedule create failed").slice(0, 350)}`,
    });
  } catch (error) {
    cancelled = { ok: false, error: String(error?.message || error).slice(0, 300) };
  }
  const cancelledOk = cancelled?.ok === true;
  const failed = taskFailure("交办未成功：宿主值守未创建", {
    code: attached?.code || "SCHEDULE_CREATE_FAILED",
    status: Number.isInteger(attached?.status) ? attached.status : 503,
    error: attached?.error || "宿主定时任务创建失败。",
    nextAction: {
      owner: "agent", verb: "inspect",
      text: cancelledOk
        ? "宿主值守未创建，任务载体已回滚取消；可修正后重新交办，不要复用旧 taskId 宣称值守成功。"
        : "宿主值守未创建但任务载体回滚失败：先 view 回读并用 stop 停止残留任务，再重新交办。",
    },
  }, { taskId, config: "watch", mode: "auto" });
  return {
    ...failed,
    taskId,
    config: "watch",
    mode: "auto",
    cancelled: cancelledOk,
    ...(attached?.scheduleId ? { scheduleId: attached.scheduleId, cleanup: attached.cleanup === true } : {}),
    ...(cancelledOk ? {} : {
      residual: {
        taskId,
        status: typeof cancelled?.campaign?.status === "string" ? cancelled.campaign.status : (typeof cancelled?.status === "string" ? cancelled.status : "unknown"),
        error: String(cancelled?.error || cancelled?.code || "cancel failed").slice(0, 240),
      },
    }),
    text: `${failed.text}\n${cancelledOk
      ? "宿主值守未创建成功；任务载体已回滚取消。"
      : `任务载体回滚失败：${taskId} 仍可能有残留载体（status=${cancelled?.campaign?.status || cancelled?.status || "unknown"}）；不要重复交办，先 view/stop。`}${attached?.scheduleId
      ? `\n宿主定时任务 id=${attached.scheduleId} 可能已创建但未绑定${attached.cleanup === true ? "（已尝试删除）" : ""}，请核对/清理该宿主任务。`
      : ""}`,
  };
}

async function attachWatchBinding(runtime, normalized, taskId) {
  if (normalized.config !== "watch") return { watchBinding: null };
  const engine = runtime.engine;
  let attached;
  try {
    attached = await engine.attachWatchSchedule(taskId, { timing: normalized.schedule.timing });
  } catch (error) {
    attached = { ok: false, code: "SCHEDULE_CREATE_FAILED", status: 503, error: `宿主定时任务创建失败：${String(error?.message || error).slice(0, 300)}` };
  }
  if (!attached?.ok) return { failure: watchAttachFailure(engine, attached, taskId) };
  return { watchBinding: attached };
}

function buildTaskStartFailure(engine, normalized, started, taskId) {
  let card = null;
  let blockedCode = null;
  if (taskId && typeof engine?.get === "function") {
    try {
      const created = engine.get(taskId);
      if (created) {
        card = taskCardFrom(engine, created);
        blockedCode = created?.blocked?.code || null;
      }
    } catch {
      card = null;
    }
  }
  const why = (Array.isArray(started?.errors) ? started.errors.filter(Boolean).join("；") : "") || started?.error || started?.summary || "启动被拒";
  if (card) {
    return {
      ...card,
      ok: false,
      config: normalized.config,
      mode: normalized.mode,
      code: String(started?.code || "TASK_START_BLOCKED"),
      status: Number.isInteger(started?.status) ? started.status : 409,
      error: String(why),
      text: `交办未成功：任务已留档为 ${card.state}（taskId=${card.taskId}，不要重复创建）。\n${why}\n${card.text}`,
      ...(blockedCode === "plan_invalid" ? {
        nextAction: {
          owner: "agent", verb: "fix_fields",
          text: "按 errors/fixHints 修正请求字段后重新 start；先 view 原 taskId 看可用阻断证据，不要重复创建，也不要再发 P0/重复升级。",
          entry: { tool: "cluster_task", args: { action: "view", taskId: card.taskId } },
        },
      } : {}),
      fixHints: Array.isArray(started?.fixHints) && started.fixHints.length ? started.fixHints : [card.nextAction.text],
      ...(Array.isArray(started?.errors) && started.errors.length ? { errors: started.errors } : {}),
    };
  }
  return taskFailure("交办失败", started, {
    config: normalized.config,
    mode: normalized.mode,
    nextAction: {
      owner: "agent",
      verb: "fix_fields",
      text: taskId ? "启动未成功，先查看已创建的任务卡；不要重复交办。" : "按 code 修正 goal、doneWhen、boundary 后再交办；当前没有创建任务。",
      entry: taskId ? { tool: "cluster_task", args: { action: "view", taskId } } : { tool: "cluster_task", args: { action: "start", goal: normalized.goal, doneWhen: normalized.doneWhen } },
    },
  });
}

async function notifyPoolLeader(runtime, normalized, taskId, full, poolActiveTeams) {
  const engine = runtime.engine;
  if (!(normalized.config === "batch" && Array.isArray(poolActiveTeams) && poolActiveTeams.length > 0
    && typeof engine?.notifyPoolLeaderForBatch === "function")) return null;
  const targetCampaign = full || { id: taskId };
  try { return await engine.notifyPoolLeaderForBatch(targetCampaign, poolActiveTeams[0]); }
  catch (error) { return { delivered: false, error: String(error?.message || error).slice(0, 200) }; }
}

function poolBatchNextAction(poolDispatch, taskId) {
  if (!poolDispatch) return null;
  return {
    owner: "agent", verb: "view",
    text: poolDispatch.delivered
      ? `已通知团队 ${poolDispatch.notifiedTeamId} 的 Leader 用 next 领取；用 action=view 或 list 观察领取与独立复核进度。`
      : "工作池已创建但自动唤醒 Leader 未确认送达；请用团队交办或消息提醒常驻 Leader 用 action=next 领取本池，并用 action=view 观察进度。",
    entry: { tool: "cluster_task", args: { action: "view", taskId } },
  };
}

function buildStartedFallbackValue(normalized, started, taskId, poolDispatch, poolNextAction, watchBinding) {
  return {
    ok: true,
    taskId,
    state: String(started?.status || "planned"),
    config: normalized.config,
    mode: normalized.mode,
    owner: null,
    evidence: [],
    gaps: ["未能回读任务卡：任务已受理，稍后用 action=view 查看"],
    humanDecision: null,
    nextAction: poolNextAction || {
      owner: "agent", verb: "inspect", text: "任务已受理；稍后用 action=view 回读。",
      entry: { tool: "cluster_task", args: { action: "view", taskId } },
    },
    ...(poolDispatch ? { poolDispatch } : {}),
    ...(watchBinding ? {
      watch: {
        scheduleId: watchBinding.scheduleId || null, status: watchBinding.status || "unknown",
        timing: normalized.schedule.timing, scheduledAt: watchBinding.scheduledAt || null, removedAt: null,
      },
    } : {}),
    text: `已交办 ${taskId || "（未返回 id）"}：任务已受理（${started?.status || "planned"}）；稍后用 action=view 回读。`,
  };
}

function buildStartedCardValue(engine, normalized, started, poolDispatch, poolNextAction, watchBinding, full) {
  const card = taskCardFrom(engine, full);
  const constructionHints = constructTaskHints(normalized);
  const watchCard = normalized.config === "watch"
    ? (card.watch || {
        scheduleId: watchBinding?.scheduleId || null,
        status: watchBinding?.status || "unknown",
        timing: normalized.schedule.timing,
        scheduledAt: watchBinding?.scheduledAt || null,
        removedAt: null,
      })
    : null;
  const warnings = Array.isArray(started?.warnings) ? started.warnings.filter((item) => typeof item === "string" && item) : [];
  return {
    ok: true,
    taskId: card.taskId,
    state: card.state,
    config: card.config,
    mode: card.mode,
    owner: card.owner,
    evidence: card.evidence,
    gaps: card.gaps,
    humanDecision: card.humanDecision,
    nextAction: poolNextAction || card.nextAction,
    ...(poolDispatch ? { poolDispatch } : {}),
    ...(watchCard ? {
      watch: watchCard,
      watchBoundary: { hostPeriodicWake: true, eachWakeRunsModel: true, zeroModelWaiting: false },
    } : {}),
    text: `已交办 ${card.taskId}（${card.config}/${card.mode}）\n${card.text}${watchCard
      ? `\n值守已绑定宿主定时任务 ${watchCard.scheduleId || "（id 未回读）"}（${watchCard.status}）：宿主到点会周期唤醒 owner 并跑模型检查新事件，不是无事件零模型等待；stop 会先删除该宿主定时任务。`
      : ""}${warnings.length ? `\n注意：${warnings.join("；")}` : ""}${constructionHints.length ? `\n构型建议：${constructionHints.map((h) => h.text).join(" ")}` : ""}`,
    ...(warnings.length ? { warnings } : {}),
    ...(constructionHints.length ? { constructionHints, constructionHint: constructionHints.map((h) => h.text).join(" ") } : {}),
    ...(card.queue ? { queue: card.queue } : {}),
  };
}

async function buildTaskStartSuccess(runtime, normalized, started, taskId, poolActiveTeams, watchBinding) {
  const engine = runtime.engine;
  let full = null;
  if (taskId && typeof engine?.get === "function") {
    try { full = engine.get(taskId) || null; } catch { full = null; }
  }
  const poolDispatch = await notifyPoolLeader(runtime, normalized, taskId, full, poolActiveTeams);
  const nextAction = poolBatchNextAction(poolDispatch, taskId);
  if (!full) return buildStartedFallbackValue(normalized, started, taskId, poolDispatch, nextAction, watchBinding);
  return buildStartedCardValue(engine, normalized, started, poolDispatch, nextAction, watchBinding, full);
}

async function startTaskCampaign(runtime, normalized, exec) {
  const engine = runtime.engine;
  if (normalized.config === "watch" && typeof engine?.attachWatchSchedule !== "function") {
    return taskFailure("交办未成功：宿主值守接线不可用", {
      code: "SCHEDULE_UNAVAILABLE", status: 503,
      error: "引擎未提供 attachWatchSchedule：本次未创建 watch 任务。",
      nextAction: { owner: "agent", verb: "fix_fields", text: "删掉 schedule 后只交办 single/batch；不要在没有宿主定时任务时宣称已接管值守。" },
    }, { config: "watch", mode: "auto" });
  }
  const pool = await resolvePoolActiveTeams(runtime, normalized, exec);
  if (pool.failure) return pool.failure;
  let started;
  try {
    started = await runtime.runStartWork(translateTaskStart(normalized), exec);
  } catch (error) {
    return taskFailure("交办失败", { code: error?.code || "TASK_START_FAILED", status: error?.status || 500, error: String(error?.message || error), nextAction: { owner: "agent", verb: "inspect", text: "启动异常：先看 error 与现有状态，不要重复交办。" } });
  }
  const taskId = typeof started?.campaignId === "string" && started.campaignId ? started.campaignId : null;
  if (!started?.ok) return buildTaskStartFailure(engine, normalized, started, taskId);
  const watch = await attachWatchBinding(runtime, normalized, taskId);
  if (watch.failure) return watch.failure;
  return buildTaskStartSuccess(runtime, normalized, started, taskId, pool.poolActiveTeams, watch.watchBinding);
}

export async function handleTaskStart(runtime, input, exec) {
  if (input.workspaceId !== undefined) return handleTempSessionStart(runtime, input, exec);
  const checked = normalizeTaskStart(input);
  if (!checked.ok) {
    return taskFailure("交办失败", checked, {
      config: TASK_CONFIGS.includes(input.config) ? input.config : null,
      mode: TASK_MODES.includes(input.mode) ? input.mode : null,
    });
  }
  const normalized = checked.value;
  if (normalized.planId) return handlePlanIdStart(runtime, normalized, exec);
  if (normalized.teamId) return handleTeamAssignmentStart(runtime, normalized, exec);
  return startTaskCampaign(runtime, normalized, exec);
}
