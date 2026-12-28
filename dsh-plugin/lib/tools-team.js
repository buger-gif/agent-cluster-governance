/**
 * tools-team.js — cluster_team 工具与 team_* 管理动作。
 *
 * executeTeamAction 同时被 cluster_team 与 cluster_task start(teamId=...) 复用，
 * 因此抽成独立模块并由调用方传入 runtime（engine/auth）。行为与原实现逐字一致。
 */
import { WORK_QUEUE_MAX_WORKER_LIMIT } from "./work-queue.js";
import { normalizeExplicitModel, TEAM_ACTIONS } from "./task-entry.js";
import { projectOwnerToolCallerSessionId, TEAM_LIST_STATUS_VALUES, teamViolationHistoryLines } from "./tools-common.js";
import {
  taskFailure, taskListRows, resolveTaskWorkspace, teamMatchesWorkspace,
  compactSummaryText, teamCompactLine, taskCallerRole,
} from "./tools-task-helpers.js";

function teamUsageText(u = {}) {
  const known = u.known === true ? "true" : u.known === false ? "false" : "unknown";
  return `in=${u.input || 0} out=${u.output || 0} cached=${u.cached || 0} known=${known}${u.known === false ? "（含未知，不当 0）" : ""}`;
}

function compactTeamSummary(team) {
  const assignments = Array.isArray(team?.assignments) ? team.assignments : [];
  const runningItems = assignments.filter((item) => item?.state === "running");
  const latest = assignments.length ? assignments[assignments.length - 1] : null;
  return {
    id: team.id, name: team.name, status: team.status, maxWorkers: team.maxWorkers ?? null,
    model: team.model || null,
    running: runningItems.length, runningAssignmentIds: runningItems.map((x) => x.id).slice(0, 4),
    assignmentCount: assignments.length,
    latestAssignment: latest ? {
      id: latest.id, state: latest.state || null, stopReason: latest.stopReason || null,
      goal: compactSummaryText(latest.goal || "", 60),
      summary: compactSummaryText(latest.summary || "", 60),
    } : null,
  };
}

function teamLineHead(team) {
  const assignments = Array.isArray(team?.assignments) ? team.assignments : [];
  const leader = team?.leader || {};
  return [
    `${team.id}｜${team.name}｜${team.status}｜revision ${team.revision ?? "-"}｜编制 ${team.maxWorkers}（不含 Leader）`,
    `  leader ${leader.name || "-"} · 会话 ${leader.sessionId || "-"}`,
    `  累计用量 ${teamUsageText(team?.usage)}`,
    team?.runtime
      ? `  runtime：成员 ${team.runtime.memberCount ?? 0}（running ${team.runtime.runningMembers ?? 0}）· 治理违规 ${team.runtime.violations ?? 0}`
      : "  runtime：未登记",
    `  最近交办 ${assignments.length} 条（保留总数 ${team.totalAssignments ?? assignments.length}）：${assignments.length ? "" : "尚未交办"}`,
  ];
}

function teamAssignmentCloseout(item) {
  const closeout = item?.closeout && typeof item.closeout === "object" ? item.closeout : null;
  if (!closeout) return "";
  if (item.state === "running") {
    const phase = closeout.phase === "reported_waiting_closeout"
      ? "已报待收口"
      : closeout.phase === "waiting_follow_up" ? "等待追等" : "等待终局报告";
    const bits = [phase];
    if (closeout.reason) bits.push(`原因 ${closeout.reason}`);
    if (closeout.rounds !== undefined) bits.push(`轮 ${closeout.rounds}/${closeout.maxRounds ?? "-"}`);
    if (closeout.waitDeadlineAt) bits.push(`截止 ${closeout.waitDeadlineAt}`);
    if (closeout.reportId) bits.push(`report ${closeout.reportId}`);
    if (Number.isInteger(closeout.reportReminders) && closeout.reportReminders > 0) bits.push(`补催 ${closeout.reportReminders} 次`);
    return `｜${bits.join("；")}`;
  }
  if (closeout.receipt && typeof closeout.receipt === "object") {
    const receipt = closeout.receipt;
    return `｜终态回执 ${receipt.deliveryState || "unknown"}`
      + `${receipt.attempts ? ` attempts=${receipt.attempts}` : ""}`
      + `${Number.isInteger(receipt.reportReminders) && receipt.reportReminders > 0 ? ` 补催=${receipt.reportReminders}` : ""}`
      + `${receipt.error ? ` error=${String(receipt.error).slice(0, 120)}` : ""}`;
  }
  return "";
}

function teamAssignmentLine(item) {
  const summary = String(item.summary || item.goal || "").replace(/\s+/g, " ").trim();
  return `    - ${item.id}｜${item.state}｜用量 ${teamUsageText(item.usage)}` +
    `${item.stopReason ? `｜stop ${item.stopReason}` : ""}` +
    teamAssignmentCloseout(item) +
    `${summary ? `｜${summary}` : ""}`;
}

function teamLine(team) {
  const lines = teamLineHead(team);
  const violationLines = teamViolationHistoryLines(team);
  if (violationLines.length > 0) {
    lines.push(`  ${violationLines[0]}`);
    for (const line of violationLines.slice(1)) lines.push(`    ${line}`);
  }
  const assignments = Array.isArray(team?.assignments) ? team.assignments : [];
  for (const item of assignments.slice().reverse()) lines.push(teamAssignmentLine(item));
  return lines.join("\n");
}

function requireVisibleTeam(allTeams, visible, teamId, action) {
  if (!teamId) {
    return { failure: taskFailure("团队管理失败", { code: "TEAM_ID_REQUIRED", status: 422, error: `${String(action).replace("team_", "")} 需要 teamId。` }) };
  }
  const team = visible.find((item) => item?.id === teamId);
  if (team) return { team };
  const exists = allTeams.some((item) => item?.id === teamId);
  return exists
    ? { failure: taskFailure("团队管理失败", { code: "TEAM_OUT_OF_WORKSPACE", status: 403, error: `团队 ${teamId} 不属于当前会话工作区，不能管理。` }) }
    : { failure: taskFailure("团队管理失败", { code: "TEAM_NOT_FOUND", status: 404, error: `本工作区没有常驻团队 ${teamId}；先用 cluster_team action=list 查看。` }) };
}

async function resolveTeamActionContext(runtime, action, input, exec) {
  const engine = runtime.engine;
  let rows = [];
  try { rows = taskListRows(engine) || []; } catch { rows = []; }
  const context = await resolveTaskWorkspace(engine, exec, rows);
  if (!context) {
    return {
      ok: false,
      failure: taskFailure("团队管理失败", {
        code: "TEAM_WORKSPACE_UNRESOLVED", status: 409, error: "无法确定当前会话工作区：不能安全管理团队。",
        nextAction: { owner: "agent", verb: "fix_fields", text: "回到有工作区的项目负责人会话后重试；不要猜工作区。" },
      }),
    };
  }
  if (typeof engine?.teamList !== "function" || typeof engine?.teamHire !== "function") {
    return { ok: false, failure: taskFailure("团队管理失败", { code: "TEAM_UNAVAILABLE", status: 501, error: "引擎未提供常驻团队管理。" }) };
  }
  const actor = (() => { try { return runtime.auth.actor(exec); } catch { return null; } })();
  const sponsorSessionId = projectOwnerToolCallerSessionId(exec?.agent);
  const workspaceId = context.ids.size > 0 ? [...context.ids][0] : context.path;
  const teamId = typeof input.teamId === "string" ? input.teamId.trim() : "";
  let allTeams;
  try { allTeams = engine.teamList(); } catch (error) {
    return { ok: false, failure: taskFailure("团队管理失败", { code: "TEAM_LIST_FAILED", status: 500, error: String(error?.message || error) }) };
  }
  if (!Array.isArray(allTeams)) {
    return { ok: false, failure: taskFailure("团队管理失败", { code: "TEAM_LIST_FAILED", status: 500, error: "teamList 返回值不是数组。" }) };
  }
  const visible = allTeams.filter((team) => teamMatchesWorkspace(team, context));
  return { ok: true, engine, action, teamId, allTeams, visible, actor, sponsorSessionId, workspaceId, context };
}

function filterTeamsByStatus(visible, rawStatus) {
  if (rawStatus === "all") return visible;
  if (rawStatus) return visible.filter((item) => item?.status === rawStatus);
  return visible.filter((item) => item?.status === "active" || item?.status === "draining");
}

function handleTeamList(ctx, input) {
  const engine = ctx.engine;
  if (engine.teamStateFault) {
    return taskFailure("读取常驻团队失败", engine.teamStateFaultResult?.() || { code: "TEAM_STATE_INVALID", status: 409, error: "teams.json 状态无效，不能当作空名册。" });
  }
  const rawStatus = input.status === undefined || input.status === null ? "" : String(input.status).trim().toLowerCase();
  if (rawStatus && !TEAM_LIST_STATUS_VALUES.includes(rawStatus)) {
    return taskFailure("读取常驻团队失败", {
      code: "TEAM_STATUS_INVALID", status: 422, field: "status",
      error: `status 只接受 active|draining|retired|all，收到 ${JSON.stringify(input.status)}。`,
      nextAction: { owner: "agent", verb: "fix_fields", text: "status 只传 active、draining、retired 或 all；不传时默认只列 active 与 draining。" },
    });
  }
  if (ctx.teamId) {
    const checked = requireVisibleTeam(ctx.allTeams, ctx.visible, ctx.teamId, ctx.action);
    if (checked.failure) return checked.failure;
    return {
      ok: true, count: 1, teams: [checked.team], text: teamLine(checked.team),
      nextAction: { owner: "agent", verb: "inspect", text: "看 teams 里的 status、编制、最近交办、usage 与持久治理违规历史（历史仅审计展示，不阻断后续交办，违规状态自下一次交办起清空）；报告不等于关闭。再用 cluster_task start(teamId=...) 交办，或 cluster_team resize/fire 管理。" },
    };
  }
  const filteredTeams = filterTeamsByStatus(ctx.visible, rawStatus);
  const counts = { active: 0, draining: 0, retired: 0 };
  for (const item of filteredTeams) if (item?.status in counts) counts[item.status] += 1;
  // 紧凑 teams 字段：只给摘要，不回传内嵌全部 assignment 报告原文的大对象（单队详情用 teamId 或 view(teamId=...)）。
  const compactTeams = filteredTeams.map((team) => compactTeamSummary(team));
  return {
    ok: true, count: filteredTeams.length, teams: compactTeams,
    activeCount: counts.active, drainingCount: counts.draining, retiredCount: counts.retired,
    ...(rawStatus ? { status: rawStatus } : {}),
    text: filteredTeams.length
      ? `本工作区常驻团队 ${filteredTeams.length} 个（active ${counts.active} · draining ${counts.draining} · retired ${counts.retired}${rawStatus ? ` · status=${rawStatus}` : " · 默认仅 active/draining"}）：\n${filteredTeams.map(teamCompactLine).join("\n")}`
      : rawStatus
        ? `本工作区没有 status=${rawStatus} 的常驻团队；用 cluster_team action=list 查看默认 active/draining 团队，或 action=hire 设常驻 Leader。`
        : "本工作区没有 active/draining 常驻团队；用 cluster_team action=hire 设常驻 Leader，或 status=retired/all 查历史。",
    nextAction: filteredTeams.length
      ? { owner: "agent", verb: "inspect", text: "默认列表只给每队状态/编制/running 数/最近交办摘要；需要完整详情（leader、usage、历史治理违规与最近交办）传 teamId，查历史传 status=retired 或 all。再用 cluster_task start(teamId=...) 交办，或 cluster_team resize/fire 管理。" }
      : { owner: "agent", verb: "fix_fields", text: "需要跨任务保留的团队时用 cluster_team action=hire；一次性单件任务仍可用 cluster_task action=start。" },
  };
}

async function handleTeamHire(ctx, input) {
  const maxWorkers = input.maxWorkers === undefined ? 1 : input.maxWorkers;
  if (!Number.isInteger(maxWorkers) || maxWorkers < 1 || maxWorkers > WORK_QUEUE_MAX_WORKER_LIMIT) {
    return taskFailure("设常驻 Leader 失败", {
      code: "TEAM_WORKER_LIMIT", status: 422,
      error: `团队 maxWorkers 必须是 1..${WORK_QUEUE_MAX_WORKER_LIMIT} 的整数（Leader 不占 worker 名额）。`,
    });
  }
  let modelText = null;
  if (input.model !== undefined && input.model !== null) {
    const checkedModel = normalizeExplicitModel(input.model);
    if (!checkedModel.ok) {
      return taskFailure("设常驻 Leader 失败", {
        code: "TASK_MODEL_INVALID", status: 422, field: "model",
        error: checkedModel.error,
        nextAction: { owner: "agent", verb: "fix_fields", text: "model 只接受 \"provider/model\" 字符串（或 {provider, model} 对象）；不需要显式模型时省略该字段。" },
      });
    }
    modelText = checkedModel.value.text;
  }
  let result;
  try {
    result = await ctx.engine.teamHire({
      workspaceId: ctx.workspaceId, workspacePath: ctx.context.path || null, name: input.name, charter: input.charter,
      maxWorkers,
      leaderName: input.leaderName ?? null, sponsorSessionId: ctx.sponsorSessionId, actor: ctx.actor,
      ...(modelText ? { model: modelText } : {}),
    });
  } catch (error) {
    return taskFailure("设常驻 Leader 失败", { code: error?.code || "TEAM_HIRE_FAILED", status: error?.status || 500, error: String(error?.message || error) });
  }
  if (!result?.ok) return taskFailure("设常驻 Leader 失败", result || { error: "teamHire 未返回结果" });
  return { ...result, ok: true, team: result.team, text: result.text };
}

async function handleTeamMutation(ctx, input) {
  const checked = requireVisibleTeam(ctx.allTeams, ctx.visible, ctx.teamId, ctx.action);
  if (checked.failure) return checked.failure;
  let result;
  try {
    if (ctx.action === "team_resize") {
      if (!Number.isInteger(input.maxWorkers) || input.maxWorkers < 1 || input.maxWorkers > WORK_QUEUE_MAX_WORKER_LIMIT) {
        return taskFailure("调整团队编制失败", {
          code: "TEAM_WORKER_LIMIT", status: 422, error: `团队 maxWorkers 必须是 1..${WORK_QUEUE_MAX_WORKER_LIMIT} 的整数。`,
        });
      }
      result = ctx.engine.teamResize({ teamId: ctx.teamId, maxWorkers: input.maxWorkers, actor: ctx.actor });
    } else if (ctx.action === "team_fire") {
      result = ctx.engine.teamFire({ teamId: ctx.teamId, reason: input.reason, actor: ctx.actor });
    } else if (ctx.action === "team_assign") {
      result = await ctx.engine.teamAssign({
        teamId: ctx.teamId, goal: input.goal, doneWhen: input.doneWhen,
        ...(input.boundary !== undefined ? { boundary: input.boundary } : {}),
        ...(typeof input.model === "string" && input.model.trim() ? { model: input.model.trim() } : {}),
        actor: ctx.actor,
      });
    } else {
      return taskFailure("团队管理失败", { code: "TASK_INVALID_ACTION", status: 422, error: `未知团队 action ${ctx.action}` });
    }
  } catch (error) {
    return taskFailure("团队管理失败", { code: error?.code || "TEAM_ACTION_FAILED", status: error?.status || 500, error: String(error?.message || error) });
  }
  if (!result?.ok) {
    const failed = taskFailure("团队管理失败", result || { error: "团队操作未返回结果" });
    return result?.team ? { ...failed, team: result.team } : failed;
  }
  return { ...result, ok: true, ...(result.team ? { team: result.team } : {}) };
}

export async function executeTeamAction(runtime, action, input, exec) {
  const ctx = await resolveTeamActionContext(runtime, action, input, exec);
  if (!ctx.ok) return ctx.failure;
  if (action === "team_list") return handleTeamList(ctx, input);
  if (action === "team_hire") return handleTeamHire(ctx, input);
  return handleTeamMutation(ctx, input);
}

/** cluster_team 工具入口：参数/角色校验后交给 executeTeamAction。 */
export async function executeTeamTool(runtime, args = {}, exec) {
  const input = args && typeof args === "object" && !Array.isArray(args) ? args : {};
  const action = input.action === undefined || input.action === null ? "list" : String(input.action).trim().toLowerCase();
  if (!TEAM_ACTIONS.includes(action)) {
    return taskFailure("团队管理失败", {
      code: "TEAM_INVALID_ACTION", status: 422,
      error: `未知 action：${JSON.stringify(input.action)}；cluster_team 只接受 ${TEAM_ACTIONS.join("、")}（缺省 list）。`,
      nextAction: { owner: "agent", verb: "fix_fields", text: "把 action 改成 hire/list/resize/fire。" },
    });
  }
  const allowed = new Set(["action", "teamId", "name", "charter", "maxWorkers", "leaderName", "reason", "status", "model"]);
  const unknown = Object.keys(input).filter((key) => !allowed.has(key) && input[key] !== undefined);
  if (unknown.length) {
    return taskFailure("团队管理失败", {
      code: "TEAM_INVALID_ARGUMENT", status: 422,
      error: `cluster_team 不接受字段：${unknown.join("、")}；归属从调用者真实工作区派生，不能传 cwd/workspaceId。`,
      nextAction: { owner: "agent", verb: "fix_fields", text: "删掉不支持的字段；hire 只传 name/charter/maxWorkers/leaderName，resize 传 teamId/maxWorkers，fire 传 teamId/reason。" },
    });
  }
  if (input.model !== undefined && action !== "hire") {
    return taskFailure("团队管理失败", {
      code: "TEAM_INVALID_ARGUMENT", status: 422, field: "model",
      error: `model 只用于 cluster_team action=hire（指定常驻 Leader 模型）；action=${action} 不接受 model。`,
      nextAction: { owner: "agent", verb: "fix_fields", text: "去掉 model；hire 才可传 model，list/resize/fire 不传 model。" },
    });
  }
  if (input.status !== undefined && action !== "list") {
    return taskFailure("团队管理失败", {
      code: "TEAM_INVALID_ARGUMENT", status: 422, field: "status",
      error: `status 只用于 cluster_team action=list；action=${action} 不接受 status。`,
      nextAction: { owner: "agent", verb: "fix_fields", text: "去掉 status；list 才可传 status。" },
    });
  }
  const sid = projectOwnerToolCallerSessionId(exec?.agent);
  const roleInfo = taskCallerRole(runtime.engine, sid);
  if (roleInfo.role === "anonymous") {
    return taskFailure("团队管理失败", {
      code: "TEAM_ROLE_REQUIRED", status: 401, error: "缺少宿主注入的调用者会话身份（exec.agent.sessionId/id），不能管理团队。",
      nextAction: { owner: "agent", verb: "inspect", text: "只能从带真实会话身份的 Agent 通道调用；不要用参数自述身份。" },
    });
  }
  if (roleInfo.role !== "projectOwner" && roleInfo.role !== "caller") {
    return taskFailure("团队管理失败", {
      code: "TEAM_PROJECT_OWNER_ONLY", status: 403,
      error: "cluster_team hire/list/resize/fire 只供项目负责人；常驻 Leader、受管成员与其他会话不能设撤/扩缩团队或查看跨队名册。",
      nextAction: { owner: "agent", verb: "inspect", text: roleInfo.role === "leader" ? "常驻 Leader 用 cluster_task next/complete/list/view/report/stop 管理本人 claim 与汇报。" : "执行成员按本队 Leader 的工作分派执行；管理动作由项目负责人发起。" },
    });
  }
  return executeTeamAction(runtime, `team_${action}`, input, exec);
}
