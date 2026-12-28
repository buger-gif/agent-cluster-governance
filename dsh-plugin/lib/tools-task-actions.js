/**
 * tools-task-actions.js — cluster_task 的 plan / next / complete / resume / stop 处理。
 *
 * 从 tools.js 的巨型 execute 中拆出的 async 处理函数；每个分支按子步骤拆成小函数，
 * 所有文案、错误码、字段与顺序与原 execute 保持一致。
 */
import { TASK_TERMINAL_STATUSES } from "./task-entry.js";
import { blockCategoryOf } from "./state-view.js";
import { precheckPlanEntryInput } from "./tools-entry.js";
import {
  taskFailure, taskListRows, resolveTaskWorkspace, taskMatchesWorkspace, teamMatchesWorkspace,
  taskCardFrom, taskProjectOwnerFor,
} from "./tools-task-helpers.js";

function findPlanTeam(engine, teamId, planContext) {
  let planTeam = null;
  try {
    const allTeams = typeof engine.teamList === "function" ? engine.teamList() : [];
    planTeam = (Array.isArray(allTeams) ? allTeams : []).find((team) => team?.id === teamId && teamMatchesWorkspace(team, planContext)) || null;
  } catch { planTeam = null; }
  if (planTeam) return { team: planTeam };
  return {
    failure: taskFailure("规划交办失败", {
      code: "TEAM_NOT_FOUND", status: 404,
      error: `本工作区没有常驻规划团队 ${teamId}；先用 cluster_team action=list 查看。`,
      nextAction: { owner: "agent", verb: "fix_fields", text: "用 cluster_team action=list 确认规划团队 id 后重试 plan。" },
    }),
  };
}

function createPlanHostForTask(engine, value, workspacePath, workspaceId, callerSessionId, actor) {
  let planHost = null;
  try {
    planHost = engine.createPlanHost({
      objective: value.goal, doneWhen: value.doneWhen, teamId: value.teamId,
      workspacePath, workspaceId,
      supervisor: { sessionId: callerSessionId }, actor,
    });
  } catch (error) {
    planHost = { ok: false, code: error?.code || "PLAN_HOST_FAILED", status: error?.status || 500, error: String(error?.message || error) };
  }
  if (planHost?.ok) return { host: planHost };
  return { failure: taskFailure("规划交办失败", planHost || {}) };
}

async function assignPlanToTeam(engine, value, planHost, actor) {
  let planAssigned;
  try {
    planAssigned = await engine.teamAssign({
      teamId: value.teamId, goal: value.goal, doneWhen: value.doneWhen,
      ...(value.boundary && Object.keys(value.boundary).length ? { boundary: value.boundary } : {}),
      actor, planningHostTaskId: planHost.taskId,
    });
  } catch (error) {
    planAssigned = { ok: false, code: error?.code || "PLAN_ASSIGN_FAILED", status: error?.status || 500, error: String(error?.message || error) };
  }
  if (planAssigned?.ok) return { planAssigned };
  return {
    failure: taskFailure("规划交办失败", { ...(planAssigned || {}), taskId: planHost.taskId, planHostTaskId: planHost.taskId }, {
      config: "plan", mode: "auto", teamId: value.teamId,
      nextAction: { owner: "agent", verb: "inspect", text: "规划任务宿主已留档但未派发；先查看 taskId 与错误，不要重复创建。" },
    }),
  };
}

export async function handleTaskPlan(runtime, input, exec, ctx) {
  const engine = runtime.engine;
  // 0044 §5.9：把项目规划作为有界交付交给项目内规划团队；
  // 规划 Leader 的最终回复由 engine.settlePlanningAssignment 解析并登记为 WorkPlan。
  const prechecked = precheckPlanEntryInput(input);
  if (!prechecked.ok) return taskFailure(prechecked.prefix, prechecked.result);
  const checked = { ok: true, value: prechecked.value };
  if (typeof engine?.createPlanHost !== "function" || typeof engine?.teamAssign !== "function") {
    return taskFailure("规划交办失败", {
      code: "TASK_PLAN_UNAVAILABLE", status: 501,
      error: "当前环境未提供规划交付能力：本次未创建规划任务，也未发送任何消息。",
      nextAction: { owner: "agent", verb: "inspect", text: "当前不可用，不要反复调用 plan；保留 goal/doneWhen/boundary/teamId，改用当前可用的 action=start（可带 teamId）交办，或 items 工作池。" },
    });
  }
  let planContext = null;
  try { planContext = await resolveTaskWorkspace(engine, exec, taskListRows(engine)); } catch { planContext = null; }
  const planWorkspacePath = planContext?.path || null;
  const planWorkspaceId = planContext?.ids?.size ? [...planContext.ids][0] : null;
  if (!planWorkspacePath && !planWorkspaceId) {
    return taskFailure("规划交办失败", {
      code: "TEAM_WORKSPACE_UNRESOLVED", status: 409,
      error: "无法确定当前会话工作区：不能安全交办规划。",
      nextAction: { owner: "agent", verb: "fix_fields", text: "回到有工作区的项目负责人会话后重试；不要猜工作区。" },
    });
  }
  const planTeamResult = findPlanTeam(engine, checked.value.teamId, planContext);
  if (planTeamResult.failure) return planTeamResult.failure;
  const planActor = (() => { try { return runtime.auth.actor(exec); } catch { return null; } })();
  const hostResult = createPlanHostForTask(engine, checked.value, planWorkspacePath, planWorkspaceId, ctx.callerSessionId, planActor);
  if (hostResult.failure) return hostResult.failure;
  const planHost = hostResult.host;
  const assignResult = await assignPlanToTeam(engine, checked.value, planHost, planActor);
  if (assignResult.failure) return assignResult.failure;
  const planAssigned = assignResult.planAssigned;
  const assignmentId = planAssigned.assignment?.id || null;
  return {
    ...planAssigned,
    ok: true,
    taskId: planHost.taskId,
    planHostTaskId: planHost.taskId,
    teamId: checked.value.teamId,
    config: "plan",
    mode: "auto",
    ...(assignmentId ? { assignmentId } : {}),
    nextAction: {
      owner: "agent", verb: "view",
      text: "已把规划交给常驻规划团队。等 Leader 交付 WorkPlan 后，用 taskId 回读已登记计划，再以 start(planId) 启用；结果未回不代表完成。",
      entry: { tool: "cluster_task", args: { action: "view", taskId: planHost.taskId } },
    },
    text: `已向规划团队 ${checked.value.teamId} 交办规划（taskId=${planHost.taskId}${assignmentId ? `，assignmentId=${assignmentId}` : ""}）。规划团队交付 WorkPlan 后，用 cluster_task action=start 传 planId 启用。`,
  };
}

async function queueCallContext(runtime, exec, callerSessionId) {
  const engine = runtime.engine;
  let rows = [];
  try { rows = taskListRows(engine) || []; } catch { rows = []; }
  let context = null;
  try { context = await resolveTaskWorkspace(engine, exec, rows); } catch { context = null; }
  const sessionId = context?.sessionId || callerSessionId;
  if (!sessionId) return { failure: taskFailure("工作池操作失败", { code: "SESSION_REQUIRED", status: 401, error: "无法确定调用者会话：不能领取或提交工作项。" }) };
  return { context, sessionId };
}

function queueNextValue(result) {
  const boundary = result.boundary && typeof result.boundary === "object" ? result.boundary : null;
  const scope = Array.isArray(result.writeScope) ? result.writeScope : (Array.isArray(boundary?.writeScope) ? boundary.writeScope : []);
  const text = `已领取 ${result.taskId} / ${result.itemId}：claimId=${result.claimId}，attempt=${result.attempt}，leaseUntil=${result.leaseUntil}` +
    `${result.revision !== undefined ? `，revision=${result.revision}` : ""}${result.fencingToken !== undefined ? `，fencingToken=${result.fencingToken}` : ""}` +
    `\ninputHash=${result.inputHash ?? ""}\noutputDir=${result.outputDir}` +
    `${scope.length ? `\nwriteScope=${scope.join("、")}` : "\n未声明 writeScope（只读）"}` +
    `${boundary ? `\nboundary=${JSON.stringify(boundary)}` : ""}` +
    `${result.replayed ? "\n幂等重放：还是同一 claim，不是重复领取。" : ""}\n${result.nextAction?.text || ""}`;
  return { ...result, ok: true, taskId: result.taskId, config: "batch", mode: "auto", text };
}

function queueCompleteValue(result) {
  const resultText = result.result === "delivered" ? "delivered 只是待独立复核，不是 accepted；插件已自动安排不同执行实体的独立 verifier 复核，通过后记 verified 并解锁下游。" : result.result === "blocked" ? "blocked 已保留原因与证据，不会自动被再次领取。" : "released 已放回可领池，可再次 next 领取。";
  const text = `已收口 ${result.taskId} / ${result.itemId}：claimId=${result.claimId}，result=${result.result}，itemState=${result.itemState}` +
    `${result.revision !== undefined ? `，revision=${result.revision}` : ""}${result.fencingToken !== undefined ? `，fencingToken=${result.fencingToken}` : ""}。${resultText}` +
    `${result.replayed ? "\n幂等重放：原结果，不重复记账。" : ""}\n${result.nextAction?.text || ""}`;
  return { ...result, ok: true, taskId: result.taskId, config: "batch", mode: "auto", text };
}

function callQueueNext(engine, input, taskId, context, sessionId) {
  let result;
  try {
    result = engine.queueNext({
      taskId, sessionId, workspacePath: context?.path || null, claimId: input.claimId ?? null,
      ...(typeof input.itemId === "string" && input.itemId.trim() ? { itemId: input.itemId.trim() } : {}),
    });
  } catch (error) {
    return taskFailure("领取失败", { code: error?.code || "QUEUE_ACTION_FAILED", status: error?.status || 500, error: String(error?.message || error) });
  }
  if (!result?.ok) {
    const failed = taskFailure("领取失败", result || {}, { taskId, config: "batch", mode: "auto" });
    return { ...(result || {}), ...failed, ok: false, taskId, config: "batch", mode: "auto" };
  }
  return queueNextValue(result);
}

function callQueueComplete(engine, input, taskId, sessionId) {
  let result;
  try {
    result = engine.queueComplete({ taskId, sessionId, claimId: input.claimId ?? null, outcome: input.result ?? null, summary: input.summary ?? null,
      evidence: input.evidence ?? null, changedFiles: input.changedFiles ?? null });
  } catch (error) {
    return taskFailure("提交失败", { code: error?.code || "QUEUE_ACTION_FAILED", status: error?.status || 500, error: String(error?.message || error) });
  }
  if (!result?.ok) {
    const failed = taskFailure("提交失败", result || {}, { taskId, config: "batch", mode: "auto" });
    return { ...(result || {}), ...failed, ok: false, taskId, config: "batch", mode: "auto" };
  }
  return queueCompleteValue(result);
}

export async function handleTaskNextComplete(runtime, input, exec, ctx) {
  const engine = runtime.engine;
  const action = ctx.action;
  const taskId = typeof input.taskId === "string" ? input.taskId.trim() : "";
  if (!taskId) return taskFailure("工作池操作失败", { code: "TASK_ID_REQUIRED", status: 422, error: `${action} 需要 taskId（工作池任务 id）。` });
  if (action === "next" && typeof engine?.queueNext !== "function") return taskFailure("领取失败", { code: "QUEUE_UNAVAILABLE", status: 501, error: "引擎未提供工作池 next。" });
  if (action === "complete" && typeof engine?.queueComplete !== "function") return taskFailure("提交失败", { code: "QUEUE_UNAVAILABLE", status: 501, error: "引擎未提供工作池 complete。" });
  const call = await queueCallContext(runtime, exec, ctx.callerSessionId);
  if (call.failure) return call.failure;
  if (action === "next") return callQueueNext(engine, input, taskId, call.context, call.sessionId);
  return callQueueComplete(engine, input, taskId, call.sessionId);
}

function resumeHumanGate(campaign) {
  const hasPendingApproval = Array.isArray(campaign.approvals) && campaign.approvals.some((a) => a && a.state === "pending");
  const blockCat = blockCategoryOf(campaign.blocked || campaign.currentBlock || {}, campaign);
  return campaign.status === "awaiting-human" || hasPendingApproval || (campaign.status === "blocked" && blockCat === "awaiting_human");
}

async function loadResumeCampaign(engine, taskId, baseExtra) {
  let campaign = null;
  try { campaign = typeof engine?.get === "function" ? engine.get(taskId) : null; } catch { campaign = null; }
  if (!campaign) {
    return {
      failure: taskFailure("恢复任务失败", {
        code: "TASK_NOT_FOUND", status: 404, error: `未找到任务 ${taskId}。`,
        nextAction: { owner: "agent", verb: "inspect", text: "先用 cluster_task action=list 核对本工作区真实 taskId，不要猜 id。" },
      }, { ...baseExtra, taskId }),
    };
  }
  return { campaign };
}

async function resolveResumeContext(engine, exec, campaign, taskId, baseExtra) {
  let rows = null;
  try { rows = taskListRows(engine); } catch { rows = null; }
  const context = rows ? await resolveTaskWorkspace(engine, exec, rows) : null;
  if (!context || !taskMatchesWorkspace([campaign], context)) {
    return {
      failure: taskFailure("恢复任务失败", {
        code: "TASK_WORKSPACE_FORBIDDEN", status: 403, error: "只能恢复本工作区的任务，不能跨工作区恢复其它项目任务。",
        nextAction: { owner: "agent", verb: "inspect", text: "把需求交给目标工作区的在岗负责人处理。" },
      }, { ...baseExtra, taskId, state: campaign.status || null }),
    };
  }
  return { context };
}

function resumeStateFailure(campaign, taskId, baseExtra) {
  if (resumeHumanGate(campaign)) {
    return taskFailure("恢复任务失败", {
      code: "RESUME_HUMAN_GATE_FORBIDDEN", status: 403, error: "该任务处于真人审批/待人类决策关口，agent 不得自行 resume 绕过审批；请由真人批准或在原生会话明确处理。",
      nextAction: { owner: "human", verb: "approve", text: "交真人审批或在负责人原生会话明确恢复指令；不要重试 resume 绕过。" },
    }, { ...baseExtra, taskId, state: campaign.status });
  }
  if (campaign.status !== "paused" && campaign.status !== "blocked") {
    return taskFailure("恢复任务失败", {
      code: "RESUME_STATE_UNSUPPORTED", status: 409, error: `当前状态 ${campaign.status} 不支持 resume：仅支持 paused 或非审批类 blocked（running 正在执行无需恢复，终态已完成/已取消请新建任务）。`,
      nextAction: { owner: "agent", verb: "inspect", text: "用 action=view 回读当前状态与 nextAction，按指引处理。" },
    }, { ...baseExtra, taskId, state: campaign.status });
  }
  return null;
}

function performResume(engine, taskId, campaign, context, baseExtra) {
  const stateExtra = { ...baseExtra, taskId, state: campaign.status };
  if (typeof engine?.resume !== "function") {
    return {
      failure: taskFailure("恢复任务失败", {
        code: "RESUME_UNAVAILABLE", status: 501, error: "engine 未提供 resume，未恢复。",
      }, stateExtra),
    };
  }
  let result = null;
  try { result = engine.resume(taskId, { actor: context?.sessionId || "projectOwner" }); }
  catch (error) { result = { ok: false, status: error?.status || 500, code: error?.code || "RESUME_FAILED", error: String(error?.message || error) }; }
  if (!result?.ok) {
    return {
      failure: taskFailure("恢复任务失败", result || {}, {
        ...stateExtra,
        nextAction: { owner: "agent", verb: "inspect", text: "恢复未成功：用 view 回读真实阻断原因与账本状态，不要重复盲试。" },
      }),
    };
  }
  return { result };
}

function buildResumedValue(engine, taskId, campaign, result) {
  let updated = null;
  try { updated = engine.get(taskId) || result.campaign || null; } catch { updated = result.campaign || null; }
  const card = updated ? taskCardFrom(engine, updated, { projectOwner: taskProjectOwnerFor(engine, updated) }) : null;
  const state = card?.state || updated?.status || "running";
  return {
    ok: true,
    taskId,
    state,
    config: card?.config ?? "single",
    mode: card?.mode ?? "auto",
    owner: card?.owner ?? null,
    evidence: card?.evidence || [],
    gaps: card?.gaps || [],
    humanDecision: card?.humanDecision ?? null,
    nextAction: card?.nextAction || { owner: "agent", verb: "inspect", text: "任务已恢复调度，用 action=view 跟踪进展。" },
    text: `已恢复任务 ${taskId}（由 ${campaign.status} 恢复为 ${state}）。\n${card?.text || `[${state}] ${taskId}`}`,
  };
}

export async function handleTaskResume(runtime, input, exec) {
  const engine = runtime.engine;
  const taskId = typeof input.taskId === "string" ? input.taskId.trim() : "";
  const baseExtra = { taskId: taskId || null, state: null, config: null, mode: null, owner: null };
  if (!taskId) {
    return taskFailure("恢复任务失败", {
      code: "TASK_ID_REQUIRED", status: 422, error: "resume 需要非空 taskId（要恢复的 paused 或非审批类 blocked 任务 id）。",
      nextAction: { owner: "agent", verb: "fix_fields", text: "补上 taskId 后重试 resume；先用 list 查任务。" },
    }, baseExtra);
  }
  const loaded = await loadResumeCampaign(engine, taskId, baseExtra);
  if (loaded.failure) return loaded.failure;
  const contextResult = await resolveResumeContext(engine, exec, loaded.campaign, taskId, baseExtra);
  if (contextResult.failure) return contextResult.failure;
  const stateFailure = resumeStateFailure(loaded.campaign, taskId, baseExtra);
  if (stateFailure) return stateFailure;
  const resumed = performResume(engine, taskId, loaded.campaign, contextResult.context, baseExtra);
  if (resumed.failure) return resumed.failure;
  return buildResumedValue(engine, taskId, loaded.campaign, resumed.result);
}

async function handleStopAssignment(runtime, input, exec, ctx, taskId, assignmentEntry) {
  const engine = runtime.engine;
  const stopReason = typeof input.reason === "string" ? input.reason.trim() : "";
  if (!stopReason || Array.from(stopReason).length > 500) {
    return taskFailure("停止 assignment 失败", {
      code: "TASK_REASON_REQUIRED", status: 422, error: "stop assignment 必须提供非空 reason（1..500 字，写清为什么停、残留与后续去向）。",
      field: "reason",
    });
  }
  let rowsForStop = [];
  try { rowsForStop = taskListRows(engine) || []; } catch { rowsForStop = []; }
  const contextForStop = await resolveTaskWorkspace(engine, exec, rowsForStop);
  if (!contextForStop || !teamMatchesWorkspace(assignmentEntry.team, contextForStop)) {
    return taskFailure("停止 assignment 失败", {
      code: "TEAM_OUT_OF_WORKSPACE", status: 403, error: `assignment ${taskId} 不属于当前会话工作区，不能停止。`,
    });
  }
  if (ctx.leaderTeam && ctx.leaderTeam.id !== assignmentEntry.team.id) {
    return taskFailure("停止 assignment 失败", {
      code: "TEAM_LEADER_SCOPE_FORBIDDEN", status: 403, error: "常驻 Leader 只能 stop 本队的 assignment。",
    });
  }
  if (typeof engine?.stopTeamAssignment !== "function") {
    return taskFailure("停止 assignment 失败", { code: "QUEUE_UNAVAILABLE", status: 501, error: "引擎未提供 assignment 级停止能力。" });
  }
  const stoppedAssignment = engine.stopTeamAssignment({
    assignmentId: assignmentEntry.assignment.id,
    actorKind: ctx.leaderTeam ? "teamLeader" : "projectOwner",
    reason: stopReason,
  });
  if (!stoppedAssignment?.ok) return taskFailure("停止 assignment 失败", stoppedAssignment || {}, { taskId });
  const stopTeam = engine.teamRoster?.get?.(assignmentEntry.team.id) || assignmentEntry.team;
  return {
    ...stoppedAssignment,
    assignmentId: assignmentEntry.assignment.id, taskId: assignmentEntry.assignment.taskId || null,
    linkedAssignmentId: assignmentEntry.assignment.id,
    owner: { role: "teamLeader", name: stopTeam.name || null, sessionId: stopTeam.leader?.sessionId || null, state: stopTeam.status || null },
    evidence: [], config: null, mode: null,
  };
}

async function handleStopClaim(runtime, data) {
  const engine = runtime.engine;
  const { input, ctx, taskId, campaign, before, context, stopReason, stopClaimId } = data;
  // stop 的 claim 路径：Leader 只能停本人的 claim；项目负责人可停本工作区任意 claim。
  if (!stopReason) {
    return taskFailure("停止 claim 失败", {
      code: "TASK_REASON_REQUIRED", status: 422, error: "stop 需要非空 reason：写清为什么停、断点与后续去向（保留断点）。",
      nextAction: { owner: "agent", verb: "fix_fields", text: "补上 1..500 字的 reason，再调用 action=stop。" },
    });
  }
  const claims = campaign.workQueue && campaign.workQueue.claims && typeof campaign.workQueue.claims === "object"
    ? Object.values(campaign.workQueue.claims).filter(Boolean) : [];
  const claim = claims.find((item) => item.id === stopClaimId);
  if (!claim) {
    return taskFailure("停止 claim 失败", {
      code: "TASK_CLAIM_NOT_FOUND", status: 404, error: `任务 ${taskId} 没有 claim ${stopClaimId}。`,
      nextAction: { owner: "agent", verb: "fix_fields", text: "先用 action=view 回读本任务的 claimId，再 stop。" },
    });
  }
  const claimOwner = claim.sessionId || claim.owner?.sessionId || null;
  if (ctx.leaderTeam && claimOwner !== ctx.callerSessionId) {
    return taskFailure("停止 claim 失败", {
      code: "TASK_CLAIM_FORBIDDEN", status: 403, error: "常驻 Leader 只能停止本人的 claim，不能停止其他会话的 claim。",
      nextAction: { owner: "agent", verb: "next", text: "只 stop 自己正在持有的 claim；其他工作用 next/complete 或交项目负责人处理。" },
    });
  }
  let stopped;
  try {
    if (typeof engine?.queueStop !== "function") {
      return taskFailure("停止 claim 失败", { code: "QUEUE_UNAVAILABLE", status: 501, error: "引擎未提供 queueStop，不能把停止伪造成 released。" });
    }
    stopped = await engine.queueStop({ taskId, sessionId: ctx.callerSessionId, workspacePath: context?.path || null, claimId: stopClaimId, reason: stopReason });
  } catch (error) {
    return taskFailure("停止 claim 失败", {
      code: error?.code || "TASK_STOP_FAILED", status: error?.status || 500, error: String(error?.message || error).slice(0, 400),
    });
  }
  if (!stopped?.ok) return taskFailure("停止 claim 失败", stopped || {}, { taskId });
  const stoppedState = stopped.state || stopped.itemState || "stopped";
  return {
    ...stopped,
    ok: true, taskId, claimId: stopClaimId,
    state: stoppedState,
    config: before.config, mode: before.mode,
    text: `已停止 ${taskId} / ${stopClaimId}（reason=${stopReason}）：item 记为 stopped，保留断点原因与未完成证据，不再可领、不会自动续跑。\n${stopped.nextAction?.text || ""}`,
  };
}

function stopAlreadyTerminalValue(taskId, before, detachedWatch) {
  return {
    ok: true, taskId, state: before.state, config: before.config || "watch", mode: before.mode ?? null,
    owner: before.owner || null, watchStopped: true, scheduleId: detachedWatch.scheduleId || null,
    text: `任务 ${taskId} 已处于 ${before.state} 终态无需再次取消；宿主值守定时任务 ${detachedWatch.scheduleId || "（id 未回读）"} 已删除，不会再周期唤醒。`,
  };
}

async function detachWatchForStop(engine, taskId, campaign, before, stopReason) {
  if (!(before.config === "watch" && campaign.taskEntry?.watch?.hostScheduleId)) return { detachedWatch: null };
  const baseExtra = { taskId, state: before.state, config: before.config, mode: before.mode, owner: before.owner };
  if (!stopReason) {
    return {
      failure: taskFailure("停止任务失败", {
        code: "cancel_reason_required", status: 422,
        error: "stop 必须提供非空 reason（trim 后 1..500 字）：写清为什么停以及残留单元/后续去向。",
        nextAction: { owner: "agent", verb: "fix_fields", text: "补一个 1..500 字的非空 reason，再调用 action=stop；尚未删除宿主定时任务。" },
      }, baseExtra),
    };
  }
  if (Array.from(stopReason).length > 500) {
    return {
      failure: taskFailure("停止任务失败", {
        code: "cancel_reason_too_long", status: 422,
        error: "reason 过长（trim 后超过 500 字）。",
        nextAction: { owner: "agent", verb: "fix_fields", text: "保留为什么停与残留去向，压到 1..500 字后重试；尚未删除宿主定时任务。" },
      }, baseExtra),
    };
  }
  if (typeof engine?.detachWatchSchedule !== "function") {
    return {
      failure: taskFailure("停止任务失败", {
        code: "SCHEDULE_UNAVAILABLE", status: 503,
        error: "引擎未提供 detachWatchSchedule：不能确认宿主定时任务已删除，本次未取消任务。",
        nextAction: { owner: "agent", verb: "inspect", text: "不要宣称已停止；恢复宿主 schedule 服务后重试 stop。" },
      }, baseExtra),
    };
  }
  let detachedWatch;
  try {
    detachedWatch = await engine.detachWatchSchedule(taskId, { reason: stopReason });
  } catch (error) {
    detachedWatch = { ok: false, code: "SCHEDULE_DELETE_FAILED", status: 503, error: String(error?.message || error).slice(0, 300) };
  }
  if (!detachedWatch?.ok) {
    return {
      failure: taskFailure("停止任务失败", {
        ...(detachedWatch || {}),
        code: detachedWatch?.code || "SCHEDULE_DELETE_FAILED",
        status: Number.isInteger(detachedWatch?.status) ? detachedWatch.status : 503,
        error: detachedWatch?.error || "宿主定时任务删除失败：任务尚未停止。",
        nextAction: { owner: "agent", verb: "inspect", text: "宿主定时任务尚未确认删除，任务也未取消；不要宣称已停止，核对宿主 schedule 后重试 stop。" },
      }, { ...baseExtra, evidence: before.evidence }),
    };
  }
  // 载体已是终态（completed/cancelled 等）时：宿主定时器已成功删除即完成停止诉求，不再对冻结终态调 cancel 撞 409。
  if (TASK_TERMINAL_STATUSES.includes(String(before.state || ""))) {
    return { detachedWatch, earlyValue: stopAlreadyTerminalValue(taskId, before, detachedWatch) };
  }
  return { detachedWatch };
}

function stopWatchOutcome(taskId, failed, before, detachedWatch, code) {
  if (!detachedWatch?.ok) return failed;
  const alreadyTerm = code === "campaign_terminal" || TASK_TERMINAL_STATUSES.includes(String(before.state || ""));
  if (alreadyTerm) return stopAlreadyTerminalValue(taskId, before, detachedWatch);
  return {
    ...failed,
    watchStopped: true,
    scheduleId: detachedWatch.scheduleId || null,
    text: `${failed.text}\n宿主定时任务 ${detachedWatch.scheduleId || "（id 未回读）"} 已删除，不会再周期唤醒；任务载体取消未成功，可重试 stop（幂等）。`,
  };
}

function stopControlExceptionOutcome(taskId, error, before, detachedWatch) {
  const failed = taskFailure("停止任务失败", {
    code: error?.code || "TASK_STOP_FAILED", status: error?.status || 500, error: String(error?.message || error),
  });
  return stopWatchOutcome(taskId, failed, before, detachedWatch, error?.code);
}

function stopControlFailureOutcome(taskId, result, before, detachedWatch) {
  const nextAction = result?.code === "cancel_reason_required" || result?.code === "cancel_reason_too_long"
    ? { owner: "agent", verb: "fix_fields", text: "补一个 1..500 字的非空 reason（写清为什么停、残留单元与后续去向），再调用 action=stop。" }
    : { owner: "agent", verb: "inspect", text: "停止未成功：先看错误与权限，不要绕过既有控制语义。" };
  const failed = taskFailure("停止任务失败", result || {}, {
    taskId, state: before.state, config: before.config, mode: before.mode, owner: before.owner,
    evidence: before.evidence, gaps: before.gaps, humanDecision: before.humanDecision, nextAction,
  });
  return stopWatchOutcome(taskId, failed, before, detachedWatch, result?.code);
}

function stopSuccessValue(engine, input, taskId, before, detachedWatch) {
  let updated = null;
  try { updated = typeof engine?.get === "function" ? engine.get(taskId) : null; } catch { updated = null; }
  const card = updated ? taskCardFrom(engine, updated, { projectOwner: taskProjectOwnerFor(engine, updated) }) : null;
  const state = card?.state || (updated?.status) || "cancelled";
  const nextAction = card?.nextAction || { owner: "none", verb: "none", text: "已停止：不再派发，也不自动续跑。" };
  const reason = typeof input.reason === "string" ? input.reason.trim() : "";
  return {
    ok: true,
    taskId,
    state,
    config: card?.config || before.config,
    mode: card?.mode || before.mode,
    owner: card?.owner ?? before.owner,
    evidence: card?.evidence || [],
    gaps: card?.gaps || [],
    humanDecision: card?.humanDecision ?? null,
    nextAction,
    ...(detachedWatch?.ok ? { watchStopped: true, scheduleId: detachedWatch.scheduleId || null } : {}),
    text: `已停止 ${taskId}（reason=${reason}）。\n${card?.text || `[${state}] ${taskId}`}${detachedWatch?.ok
      ? `\n宿主值守定时任务 ${detachedWatch.scheduleId || "（id 未回读）"} 已删除，不再周期唤醒。`
      : ""}`,
  };
}

async function handleStopFinal(runtime, input, exec, data) {
  const engine = runtime.engine;
  const { taskId, campaign, before, stopReason } = data;
  const watch = await detachWatchForStop(engine, taskId, campaign, before, stopReason);
  if (watch.failure) return watch.failure;
  if (watch.earlyValue) return watch.earlyValue;
  const detachedWatch = watch.detachedWatch;
  let result;
  try {
    result = await runtime.runControlCancel({ id: taskId, action: "stop", reason: input.reason }, exec);
  } catch (error) {
    return stopControlExceptionOutcome(taskId, error, before, detachedWatch);
  }
  if (!result?.ok) return stopControlFailureOutcome(taskId, result, before, detachedWatch);
  return stopSuccessValue(engine, input, taskId, before, detachedWatch);
}

export async function handleTaskStop(runtime, input, exec, ctx) {
  const engine = runtime.engine;
  // stop
  const taskId = typeof input.taskId === "string" ? input.taskId.trim() : "";
  if (!taskId) {
    return taskFailure("停止任务失败", {
      code: "TASK_ID_REQUIRED", status: 422, error: "stop 需要 taskId。",
      nextAction: { owner: "agent", verb: "fix_fields", text: "补上要停止的 taskId 与非空 reason，再调用 action=stop。" },
    });
  }
  let campaign = null;
  try { campaign = typeof engine?.get === "function" ? engine.get(taskId) : null; } catch { campaign = null; }
  // assignment 级 stop：taskId 传 asg_...（或本区 assignment id）时结束 running assignment 并释放 team_busy。
  const assignmentEntry = taskId && typeof engine?.findTeamAssignment === "function" ? engine.findTeamAssignment(taskId) : null;
  if (assignmentEntry) return handleStopAssignment(runtime, input, exec, ctx, taskId, assignmentEntry);
  if (!campaign) {
    return taskFailure("停止任务失败", {
      code: "TASK_NOT_FOUND", status: 404, error: `未找到任务 ${taskId}。`,
      nextAction: { owner: "agent", verb: "fix_fields", text: "先用 action=list 找本工作区的任务 id，再停止。" },
    });
  }
  let rows = [];
  try { rows = taskListRows(engine) || []; } catch { rows = []; }
  const context = await resolveTaskWorkspace(engine, exec, rows);
  if (!context) {
    return taskFailure("停止任务失败", {
      code: "TASK_WORKSPACE_UNRESOLVED", status: 409, error: "无法确定当前会话工作区：不能安全停止任务。",
      nextAction: { owner: "agent", verb: "fix_fields", text: "回到有工作区的项目负责人会话后重试；不要猜工作区。" },
    });
  }
  const row = rows.find((item) => item && item.id === taskId) || null;
  if (!taskMatchesWorkspace([campaign, row], context)) {
    return taskFailure("停止任务失败", {
      code: "TASK_OUT_OF_WORKSPACE", status: 403, error: `任务 ${taskId} 不属于当前会话工作区，不能停止。`,
      nextAction: { owner: "agent", verb: "fix_fields", text: "只停止本工作区的任务；跨区请回到任务所在工作区。" },
    });
  }
  const before = taskCardFrom(engine, campaign, { summary: row, projectOwner: row?.projectOwner || null });
  const stopReason = typeof input.reason === "string" ? input.reason.trim() : "";
  const stopClaimId = typeof input.claimId === "string" ? input.claimId.trim() : "";
  if (ctx.leaderTeam && !stopClaimId) {
    return taskFailure("停止任务失败", {
      code: "TASK_CLAIM_REQUIRED", status: 422,
      error: "常驻 Leader 的 stop 只能停止本人当前 claim：需要 taskId/claimId 与非空 reason。",
      nextAction: { owner: "agent", verb: "fix_fields", text: "传 taskId、claimId 与 reason；不要尝试 stop 整个项目任务。" },
    });
  }
  if (stopClaimId) return handleStopClaim(runtime, { input, ctx, taskId, campaign, before, context, stopReason, stopClaimId });
  return handleStopFinal(runtime, input, exec, { taskId, campaign, before, context, stopReason });
}
