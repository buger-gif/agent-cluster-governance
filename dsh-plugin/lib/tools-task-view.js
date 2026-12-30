/**
 * tools-task-view.js — cluster_task action=view / list。
 *
 * view 同时承载 assignment 查看、团队紧凑摘要、团队汇报分页、治理/指标/项目卡对齐信息；
 * list 承载状态过滤、任务卡紧凑列表与可选在跑团队 assignment 一屏摘要。
 */
import { summarizeWorkQueue } from "./work-queue.js";
import { TASK_TERMINAL_STATUSES } from "./task-entry.js";
import { teamGovernanceViolations } from "./team-governance-history.js";
import {
  isArchivedCampaign, TASK_LIST_STATUS_VALUES, TASK_LIST_STATUS_ALIASES, teamViolationHistoryLines,
} from "./tools-common.js";
import {
  taskFailure, taskListRows, resolveTaskWorkspace, taskMatchesWorkspace, teamMatchesWorkspace,
  compactSummaryText, compactTaskCardText, taskCardFrom, teamCompactLine,
} from "./tools-task-helpers.js";
import { readProjectMetrics } from "./tools-task-reports.js";

function assignmentCloseoutEvidence(closeout) {
  const rawEvidence = Array.isArray(closeout.evidence) ? closeout.evidence : (Array.isArray(closeout.reportEvidence) ? closeout.reportEvidence : []);
  return rawEvidence.slice(0, 8).map((item) => (typeof item === "string" ? item : (item?.ref || item?.url || JSON.stringify(item)?.slice(0, 200)))).filter(Boolean);
}

async function loadAssignmentForView(runtime, exec, ctx, taskId) {
  const engine = runtime.engine;
  // 支持 view(taskId=asg_...) 直接看团队 assignment 状态/closeout（与「409 先 view 看 closeout」SOP 对齐）。
  const entry = typeof engine?.findTeamAssignment === "function" ? engine.findTeamAssignment(taskId) : null;
  if (!entry) {
    return {
      failure: taskFailure("查看团队 assignment 失败", {
        code: "ASSIGNMENT_NOT_FOUND", status: 404, error: `未找到团队 assignment ${taskId}。`,
        nextAction: { owner: "agent", verb: "view", text: "用 cluster_team action=list 查团队，再 view(teamId=团队 id) 看最近 assignment 与汇报。" },
      }),
    };
  }
  const viewRows = taskListRows(engine) || [];
  const viewContext = await resolveTaskWorkspace(engine, exec, viewRows);
  if (!viewContext || !teamMatchesWorkspace(entry.team, viewContext)) {
    return {
      failure: taskFailure("查看团队 assignment 失败", {
        code: "TEAM_OUT_OF_WORKSPACE", status: 403, error: `assignment ${taskId} 不属于当前会话工作区或无法确认工作区。`,
      }),
    };
  }
  if (ctx.leaderTeam && ctx.leaderTeam.id !== entry.team.id) {
    return {
      failure: taskFailure("查看团队 assignment 失败", {
        code: "TEAM_LEADER_SCOPE_FORBIDDEN", status: 403, error: "常驻 Leader 只能查看本队的 assignment。",
      }),
    };
  }
  return { entry };
}

function buildAssignmentViewValue(entry) {
  const a = entry.assignment;
  const c = a.closeout && typeof a.closeout === "object" ? a.closeout : {};
  const evidence = assignmentCloseoutEvidence(c);
  const closeoutSummary = {
    phase: c.phase || null, reason: c.reason || null, settledState: c.settledState || null,
    settledAt: c.settledAt || null, reportReminders: Number.isInteger(c.reportReminders) ? c.reportReminders : null,
  };
  const text = [
    `assignment ${a.id}｜团队 ${entry.team.name || entry.team.id}（${entry.team.id}）｜state=${a.state}${a.stopReason ? ` stopReason=${a.stopReason}` : ""}`,
    `goal：${compactSummaryText(a.goal || "", 120)}`,
    a.summary ? `summary：${compactSummaryText(a.summary, 200)}` : null,
    `closeout：phase=${closeoutSummary.phase || "无"} reason=${closeoutSummary.reason || "无"}${evidence.length ? ` 证据=${evidence.length} 条` : " 证据=无"}`,
    a.state === "running" ? "提示：running 包含已交 report 仍待收口的窗口；确需释放团队占用用 action=stop 传本 assignmentId 与 reason。" : "该 assignment 已终态。",
  ].filter(Boolean).join("\n");
  return {
    ok: true, kind: "teamAssignment", assignmentId: a.id, teamId: entry.team.id, teamName: entry.team.name || null,
    taskId: a.taskId || null, state: a.state, status: a.state, stopReason: a.stopReason || null,
    startedAt: a.startedAt || null, endedAt: a.endedAt || null, model: a.model || null,
    goal: compactSummaryText(a.goal || "", 240), summary: a.summary || null, evidence, closeout: closeoutSummary,
    nextAction: a.state === "running"
      ? { owner: "agent", verb: "inspect", text: "若 Leader 已报 completed 可先稍等终态回执；若长期卡住或确认废弃，用 cluster_task action=stop、taskId=本 assignmentId 与非空 reason 停止并释放 team_busy。" }
      : { owner: "agent", verb: "inspect", text: "终态 assignment 不占团队名额；可直接 start(teamId=...) 派新单或用 view(teamId=...) 查历史汇报。" },
    text,
  };
}

async function handleAssignmentView(runtime, exec, ctx, taskId) {
  const loaded = await loadAssignmentForView(runtime, exec, ctx, taskId);
  if (loaded.failure) return loaded.failure;
  return buildAssignmentViewValue(loaded.entry);
}

async function loadViewedTeam(engine, exec, leaderTeam, viewTeamId) {
  let teamRows = [];
  try { teamRows = taskListRows(engine) || []; } catch { teamRows = []; }
  const teamContext = await resolveTaskWorkspace(engine, exec, teamRows);
  if (!teamContext) {
    return {
      failure: taskFailure("查看团队失败", {
        code: "TASK_WORKSPACE_UNRESOLVED", status: 409, error: "无法确定当前会话工作区：不能安全查看团队。",
        nextAction: { owner: "agent", verb: "fix_fields", text: "回到有工作区的会话后重试；不要猜工作区。" },
      }),
    };
  }
  let allTeams = [];
  try { allTeams = typeof engine.teamList === "function" ? engine.teamList() : []; } catch { allTeams = []; }
  allTeams = Array.isArray(allTeams) ? allTeams : [];
  const selectedTeam = allTeams.find((team) => team?.id === viewTeamId && teamMatchesWorkspace(team, teamContext)) || null;
  if (!selectedTeam) {
    const exists = allTeams.some((team) => team?.id === viewTeamId);
    return {
      failure: taskFailure("查看团队失败", exists
        ? { code: "TEAM_OUT_OF_WORKSPACE", status: 403, error: `团队 ${viewTeamId} 不属于当前会话工作区，不能查看。` }
        : { code: "TEAM_NOT_FOUND", status: 404, error: `本工作区没有常驻团队 ${viewTeamId}；先用 cluster_team action=list 查看。` },
      ),
    };
  }
  if (leaderTeam && selectedTeam.id !== leaderTeam.id) {
    return {
      failure: taskFailure("常驻 Leader 只能查看本队团队", {
        code: "TEAM_LEADER_SCOPE_FORBIDDEN", status: 403, error: `常驻 Leader 不能查看其他团队 ${viewTeamId} 的详情；只查看本队 ${leaderTeam.id}。`,
      }),
    };
  }
  if (leaderTeam && !teamMatchesWorkspace(leaderTeam, teamContext)) {
    return {
      failure: taskFailure("常驻 Leader 只能查看本工作区团队", {
        code: "TEAM_LEADER_SCOPE_FORBIDDEN", status: 403,
        error: `常驻 Leader 不能查看团队 ${viewTeamId}：其真实工作区与本队登记工作区不一致。`,
        nextAction: { owner: "agent", verb: "inspect", text: "只在本队真实工作区查看团队；工作区错配交项目负责人收敛。" },
      }),
    };
  }
  return { selectedTeam };
}

async function loadTeamViewReports(runtime, input, exec, viewTeamId) {
  const extras = { teamReports: [], teamReportPage: null };
  const reportArgs = { teamId: viewTeamId };
  if (input.sinceSeq !== undefined) reportArgs.sinceSeq = input.sinceSeq;
  if (input.limit !== undefined) reportArgs.limit = input.limit;
  try {
    const reports = await runtime.teamReportToolsFor()[1].execute(reportArgs, exec);
    if (reports?.ok) {
      extras.teamReports = Array.isArray(reports.entries) ? reports.entries : [];
      extras.teamReportPage = {
        count: reports.count, sinceSeq: reports.sinceSeq, nextSeq: reports.nextSeq, hasMore: reports.hasMore, limit: reports.limit,
      };
    } else {
      extras.teamReports = [];
      extras.teamReportsError = {
        code: reports?.code || "team_report_unavailable", status: reports?.status ?? null,
        error: reports?.error || "团队汇报暂不可读。",
      };
    }
  } catch (error) {
    extras.teamReports = [];
    extras.teamReportsError = { code: "team_report_unavailable", status: null, error: String(error?.message || error).slice(0, 240) };
  }
  return extras;
}

function teamViewPageNextAction(page, viewTeamId) {
  if (page && page.hasMore === true) {
    return { owner: "agent", verb: "view", text: `还有团队汇报未读；用 action=view teamId=${viewTeamId} sinceSeq=${page.nextSeq} 继续拉取。`, entry: { tool: "cluster_task", args: { action: "view", teamId: viewTeamId, sinceSeq: page.nextSeq } } };
  }
  return { owner: "agent", verb: "inspect", text: "团队摘要与汇报已返回；要交办用 cluster_task start(teamId=...)，要查单队完整详情用 cluster_team list(teamId=...)。" };
}

function buildTeamViewValue(selectedTeam, extras, viewTeamId) {
  const assignments = Array.isArray(selectedTeam.assignments) ? selectedTeam.assignments : [];
  const latest = assignments.length > 0 ? assignments[assignments.length - 1] : null;
  const teamSummary = {
    id: selectedTeam.id, name: selectedTeam.name, status: selectedTeam.status,
    revision: selectedTeam.revision ?? null, maxWorkers: selectedTeam.maxWorkers ?? null,
    leader: { name: selectedTeam.leader?.name || null, sessionId: selectedTeam.leader?.sessionId || null },
    running: assignments.filter((item) => item && item.state === "running").length,
    latestAssignment: latest ? {
      id: latest.id, state: latest.state || null,
      stopReason: latest.stopReason || null,
      summary: compactSummaryText(latest.summary || latest.goal || "", 160),
    } : null,
  };
  const reportLines = extras.teamReports.length
    ? extras.teamReports.map((entry) => `- seq=${entry.seq} ${entry.kind} ${entry.teamId}: ${compactSummaryText(entry.text, 200)}`)
    : [];
  const reportText = reportLines.length
    ? `\n团队汇报 ${extras.teamReports.length} 条（hasMore=${extras.teamReportPage?.hasMore === true}）：\n${reportLines.join("\n")}`
    : (extras.teamReportsError
      ? `\n团队汇报不可读：${extras.teamReportsError.error}`
      : "\n团队汇报：无（仅招聘该团队的 sponsor 项目负责人会话可读）。");
  return {
    ok: true,
    teamId: selectedTeam.id,
    team: teamSummary,
    ...extras,
    nextAction: teamViewPageNextAction(extras.teamReportPage, viewTeamId),
    text: `查看团队 ${selectedTeam.id}（紧凑摘要）：\n${teamCompactLine(selectedTeam)}${reportText}`,
  };
}

async function handleTeamView(runtime, input, exec, ctx, viewTeamId) {
  const loaded = await loadViewedTeam(runtime.engine, exec, ctx.leaderTeam, viewTeamId);
  if (loaded.failure) return loaded.failure;
  const extras = await loadTeamViewReports(runtime, input, exec, viewTeamId);
  return buildTeamViewValue(loaded.selectedTeam, extras, viewTeamId);
}

async function applyTeamReports(runtime, input, exec, extras) {
  const reportArgs = {};
  if (typeof input.teamId === "string" && input.teamId.trim()) reportArgs.teamId = input.teamId.trim();
  if (input.sinceSeq !== undefined) reportArgs.sinceSeq = input.sinceSeq;
  if (input.limit !== undefined) reportArgs.limit = input.limit;
  try {
    const reportsTool = runtime.teamReportToolsFor()[1];
    const reports = await reportsTool.execute(reportArgs, exec);
    if (reports?.ok) {
      extras.teamReports = Array.isArray(reports.entries) ? reports.entries : [];
      extras.teamReportPage = {
        count: reports.count, sinceSeq: reports.sinceSeq, nextSeq: reports.nextSeq, hasMore: reports.hasMore, limit: reports.limit,
      };
    } else {
      extras.teamReports = [];
      extras.teamReportsError = {
        code: reports?.code || "team_report_unavailable", status: reports?.status ?? null,
        error: reports?.error || "团队汇报暂不可读。",
      };
    }
  } catch (error) {
    extras.teamReports = [];
    extras.teamReportsError = { code: "team_report_unavailable", status: null, error: String(error?.message || error).slice(0, 240) };
  }
}

function applyTeamGovernance(engine, input, context, extras) {
  let governanceText = "";
  const requestedTeamId = typeof input.teamId === "string" ? input.teamId.trim() : "";
  if (!requestedTeamId) return governanceText;
  try {
    const allTeams = typeof engine.teamList === "function" ? engine.teamList() : [];
    const selected = (Array.isArray(allTeams) ? allTeams : [])
      .find((team) => team?.id === requestedTeamId && teamMatchesWorkspace(team, context)) || null;
    if (!selected) return governanceText;
    const violations = teamGovernanceViolations(selected);
    const violationLines = teamViolationHistoryLines(selected);
    extras.teamGovernance = {
      teamId: selected.id,
      name: selected.name,
      status: selected.status,
      violations,
      runtime: selected.runtime || null,
      nextAction: {
        owner: "agent", verb: "inspect",
        text: "历史治理记录仅作审计参考，可继续正常交办新任务；新交办按交付与报告结果结算。",
      },
    };
    if (violationLines.length > 0) {
      governanceText = `团队治理 ${selected.id}（${selected.name || "-"} · ${selected.status || "-"}）：\n${violationLines.join("\n")}`;
    }
  } catch { /* 团队治理详情不可读时不影响任务 view */ }
  return governanceText;
}

function readProjectCardForView(engine, context) {
  try {
    const wm = typeof engine.workMetrics === "function" ? engine.workMetrics() : null;
    const ps = Array.isArray(wm?.projects) ? wm.projects : [];
    const wsIds = new Set([...(context?.ids || [])].filter((v) => typeof v === "string"));
    return ps.find((item) => item && (wsIds.has(item.workspaceId) || (context?.path && item.workspacePath === context.path))) || null;
  } catch { return null; }
}

function projectGoalOfView(projCard) {
  return {
    goal: typeof projCard?.goal === "string" && projCard.goal.trim() ? projCard.goal.trim() : "",
    doneWhen: typeof projCard?.doneWhen === "string" && projCard.doneWhen.trim() ? projCard.doneWhen.trim() : "",
  };
}

function viewAlignmentLines(card, projCard) {
  const { goal: pGoal, doneWhen: pDone } = projectGoalOfView(projCard);
  return [
    card.goal ? `任务卡自身 goal（本卡交办时写入，每次 view 自动带回）：${card.goal}` : null,
    card.doneWhen ? `任务卡完成标准 doneWhen：${card.doneWhen}` : null,
    `项目卡主目标 goal（定时唤醒自检以此为准；与上方任务卡自身 goal 不同则以项目卡主目标为准）：${pGoal || "（尚未设置持久项目卡 goal；在岗 primary 可用 cluster_task action=report 传 projectGoal={goal,doneWhen} 更新）"}`,
    pDone ? `项目卡主目标 doneWhen：${pDone}` : null,
    "目标对齐提示：northStars（1..5 项）应填主目标总分母完成度（如已闭环 X/总分母 N），漏洞数/检出数等过程指标请用 metric；派单前核对当前派单服务的是项目卡主目标而非旧任务卡文案。",
  ].filter(Boolean).join("\n");
}

async function buildTaskViewValue(runtime, input, exec, ctx, data) {
  const engine = runtime.engine;
  const { campaign, row, context } = data;
  const card = taskCardFrom(engine, campaign, { summary: row, projectOwner: row?.projectOwner || null });
  const queueDetail = summarizeWorkQueue(campaign);
  const extras = {};
  let governanceText = "";
  if (!ctx.leaderTeam) {
    await applyTeamReports(runtime, input, exec, extras);
    governanceText = applyTeamGovernance(engine, input, context, extras);
  }
  const metricInfo = await readProjectMetrics(engine, context, data.rows);
  extras.metrics = metricInfo.metrics;
  extras.metricsUnavailable = !metricInfo.available;
  if (metricInfo.error) extras.metricsError = metricInfo.error;
  const projCard = readProjectCardForView(engine, context);
  const { goal: pGoal, doneWhen: pDone } = projectGoalOfView(projCard);
  const viewText = [card.text, ...(governanceText ? [governanceText] : []), viewAlignmentLines(card, projCard)].join("\n");
  return {
    ok: true,
    ...card,
    projectGoal: pGoal || null,
    projectDoneWhen: pDone || null,
    text: viewText,
    ...(queueDetail ? { queueItems: queueDetail.items } : {}),
    ...extras,
  };
}

function leaderViewScopeFailure(campaign, context, leaderTeam, taskId) {
  if (!leaderTeam) return null;
  const teamInWorkspace = teamMatchesWorkspace(leaderTeam, context);
  const hasQueue = Boolean(campaign.workQueue && typeof campaign.workQueue === "object");
  if (teamInWorkspace && hasQueue) return null;
  return taskFailure("常驻 Leader 只能查看本队可领/已领工作", {
    code: "TEAM_LEADER_SCOPE_FORBIDDEN", status: 403,
    error: `常驻 Leader 不能查看任务 ${taskId}：只允许查看本工作区、本队可领或本队已领取的工作池任务。`,
    nextAction: { owner: "agent", verb: "next", text: "用 action=list 看本队可领/已领工作，再用 action=next 领取合格的一项。" },
  });
}

export async function handleTaskView(runtime, input, exec, ctx) {
  const engine = runtime.engine;
  const taskId = typeof input.taskId === "string" ? input.taskId.trim() : "";
  const viewTeamId = typeof input.teamId === "string" ? input.teamId.trim() : "";
  if (taskId && taskId.startsWith("asg_")) return handleAssignmentView(runtime, exec, ctx, taskId);
  if (!taskId && viewTeamId) return handleTeamView(runtime, input, exec, ctx, viewTeamId);
  if (!taskId) {
    return taskFailure("查看任务失败", {
      code: "TASK_ID_REQUIRED", status: 422, error: "view 需要 taskId（或只传 teamId 查看该团队紧凑摘要与分页汇报）。",
      nextAction: { owner: "agent", verb: "fix_fields", text: "补上要查看的 taskId，或只传 teamId 查看团队摘要。" },
    });
  }
  let campaign = null;
  try { campaign = typeof engine?.get === "function" ? engine.get(taskId) : null; } catch {
    return taskFailure("查看任务失败", { code: "TASK_READ_FAILED", status: 500, error: "读取任务失败。" });
  }
  if (!campaign) {
    return taskFailure("查看任务失败", {
      code: "TASK_NOT_FOUND", status: 404, error: `未找到任务 ${taskId}。`,
      nextAction: { owner: "agent", verb: "fix_fields", text: "先用 action=list 看本工作区有哪些任务 id，再查看。" },
    });
  }
  if (isArchivedCampaign(campaign)) {
    return taskFailure("查看任务失败", { code: "TASK_ARCHIVED", status: 409, error: `任务 ${taskId} 已归档，不在当前未终态列表。` });
  }
  let rows = [];
  try { rows = taskListRows(engine) || []; } catch { rows = []; }
  const context = await resolveTaskWorkspace(engine, exec, rows);
  if (!context) {
    return taskFailure("查看任务失败", {
      code: "TASK_WORKSPACE_UNRESOLVED", status: 409, error: "无法确定当前会话工作区：不能安全查看任务。",
      nextAction: { owner: "agent", verb: "fix_fields", text: "回到有工作区的项目负责人会话后重试；不要猜工作区。" },
    });
  }
  const row = rows.find((item) => item && item.id === taskId) || null;
  if (!taskMatchesWorkspace([campaign, row], context)) {
    return taskFailure("查看任务失败", {
      code: "TASK_OUT_OF_WORKSPACE", status: 403, error: `任务 ${taskId} 不属于当前会话工作区，不能查看。`,
      nextAction: { owner: "agent", verb: "fix_fields", text: "只查看本工作区的任务；跨区请回到任务所在工作区。" },
    });
  }
  const scopeFailure = leaderViewScopeFailure(campaign, context, ctx.leaderTeam, taskId);
  if (scopeFailure) return scopeFailure;
  return buildTaskViewValue(runtime, input, exec, ctx, { campaign, row, context, rows, taskId });
}

function parseTaskListStatus(input) {
  const rawStatus = input.status === undefined || input.status === null ? "" : String(input.status).trim().toLowerCase();
  const statusTokens = [];
  let activeAlias = false;
  if (rawStatus) {
    const parts = rawStatus.split(",").map((item) => item.trim()).filter(Boolean);
    if (parts.length === 0) {
      return {
        failure: taskFailure("任务列表失败", {
          code: "TASK_STATUS_INVALID", status: 422, field: "status",
          error: "status 不能为空：传合法任务状态（可逗号分隔）或 active（非 completed/cancelled）。",
          nextAction: { owner: "agent", verb: "fix_fields", text: "status 传 completed、cancelled、blocked、paused、planned、running、delivered、accepted 等状态，或 active 表示非终态；不传则列出未终态任务。" },
        }),
      };
    }
    for (const part of parts) {
      if (TASK_LIST_STATUS_ALIASES.includes(part)) {
        activeAlias = true;
        continue;
      }
      if (!TASK_LIST_STATUS_VALUES.includes(part)) {
        return {
          failure: taskFailure("任务列表失败", {
            code: "TASK_STATUS_INVALID", status: 422, field: "status",
            error: `未知 status ${JSON.stringify(part)}；只接受 ${[...TASK_LIST_STATUS_VALUES, ...TASK_LIST_STATUS_ALIASES].join("、")}（可逗号分隔）。`,
            nextAction: { owner: "agent", verb: "fix_fields", text: "status 传合法任务状态或 active（非 completed/cancelled）；不传则列出未终态任务。" },
          }),
        };
      }
      if (!statusTokens.includes(part)) statusTokens.push(part);
    }
  }
  return { rawStatus, statusTokens, activeAlias, statusFiltered: Boolean(rawStatus) };
}

function taskStatusMatches(state, filter) {
  if (!filter.statusFiltered) return !TASK_TERMINAL_STATUSES.includes(state);
  if (filter.activeAlias && !TASK_TERMINAL_STATUSES.includes(state)) return true;
  return filter.statusTokens.includes(state);
}

function collectTaskListCards(engine, rows, context, leaderTeam, filter) {
  const cards = [];
  for (const row of rows) {
    if (!row || typeof row !== "object" || row.archived === true) continue;
    const id = typeof row.id === "string" ? row.id : "";
    let full = null;
    if (id && typeof engine?.get === "function") {
      try { full = engine.get(id) || null; } catch { full = null; }
    }
    const carrier = full || row;
    if (isArchivedCampaign(carrier)) continue;
    const state = String(carrier.status || row.status || "unknown");
    if (!taskStatusMatches(state, filter)) continue;
    if (!taskMatchesWorkspace([carrier, row], context)) continue;
    if (leaderTeam && !(carrier.workQueue && typeof carrier.workQueue === "object")) continue;
    cards.push(taskCardFrom(engine, carrier, { summary: row, projectOwner: row.projectOwner || null }));
  }
  return cards;
}

function collectRunningTeamAssignments(engine, context, leaderTeam) {
  const teamAssignments = [];
  try {
    for (const team of engine?.teamRoster?.list?.() || []) {
      if (!team || !teamMatchesWorkspace(team, context)) continue;
      if (leaderTeam && team.id !== leaderTeam.id) continue;
      for (const a of Array.isArray(team.assignments) ? team.assignments : []) {
        if (!a || a.state !== "running") continue;
        teamAssignments.push({
          assignmentId: a.id, teamId: team.id, teamName: team.name || null, state: "running",
          goal: compactSummaryText(a.goal || "", 60), startedAt: a.startedAt || null, leaderSessionId: team.leader?.sessionId || null,
        });
      }
    }
  } catch { return []; }
  return teamAssignments;
}

function taskListNextAction(cards, leaderTeam) {
  if (leaderTeam) {
    if (!cards.length) return { owner: "agent", verb: "report", text: "本队当前没有可领或已领的工作；无需 start，可结束本轮等待新交办或用 action=report 汇报进度。" };
    if (cards[0]?.queue) {
      return { owner: "agent", verb: "next", text: "用 action=next 领取本队可领工作项，或用 action=view 回读详情。", entry: { tool: "cluster_task", args: { action: "next", taskId: cards[0].taskId } } };
    }
    return { owner: "agent", verb: "inspect", text: "用 action=view 回读任务详情；有工作池任务时用 action=next 领取。", entry: { tool: "cluster_task", args: { action: "view", taskId: cards[0].taskId } } };
  }
  if (!cards.length) return { owner: "agent", verb: "start", text: "当前没有未终态任务；用 action=start 交办 goal、doneWhen、boundary。" };
  return { owner: "agent", verb: "inspect", text: "从 tasks 选 taskId，用 action=view 回读详情。", entry: { tool: "cluster_task", args: { action: "view", taskId: cards[0].taskId } } };
}

function taskListText(cards, parsed, leaderTeam) {
  const listLabel = leaderTeam
    ? "本队可领/已领工作"
    : parsed.statusFiltered ? `本工作区任务（status=${parsed.rawStatus}）` : "本工作区未终态任务";
  if (cards.length) {
    return `${listLabel}（${cards.length}）：\n${cards.map((card) => `- ${compactTaskCardText(card)}`).join("\n")}`;
  }
  if (leaderTeam) return "本队当前没有可领或已领的工作池任务。";
  if (parsed.statusFiltered) return `本工作区没有 status=${parsed.rawStatus} 的任务。`;
  return "本工作区没有未终态任务。";
}

function teamAssignmentsBlockOf(teamAssignments) {
  if (teamAssignments.length) {
    return `\n在跑团队 assignment（${teamAssignments.length}）：\n${teamAssignments.map((x) => `- ${x.assignmentId}｜团队 ${x.teamName || x.teamId}｜startedAt=${x.startedAt || "-"}｜${x.goal}（view/stop 传 taskId=${x.assignmentId}）`).join("\n")}`;
  }
  return "\n在跑团队 assignment：当前没有 running 的团队 assignment。";
}

export async function handleTaskList(runtime, input, exec, ctx) {
  const engine = runtime.engine;
  let rows;
  try {
    rows = taskListRows(engine);
  } catch (error) {
    return taskFailure("任务列表失败", { code: "TASK_LIST_FAILED", status: 500, error: String(error?.message || error) });
  }
  if (rows === null) {
    return taskFailure("任务列表失败", { code: "TASK_LIST_UNAVAILABLE", status: 501, error: "engine 未提供 list，不能列出任务。" });
  }
  const context = await resolveTaskWorkspace(engine, exec, rows);
  if (!context) {
    return taskFailure("任务列表失败", {
      code: "TASK_WORKSPACE_UNRESOLVED", status: 409, error: "无法确定当前会话工作区：不能安全列出任务。",
      nextAction: { owner: "agent", verb: "fix_fields", text: "回到有工作区的项目负责人会话后重试；不要猜工作区。" },
    });
  }
  if (ctx.leaderTeam && !teamMatchesWorkspace(ctx.leaderTeam, context)) {
    return taskFailure("常驻 Leader 只能列出本队可领/已领工作", {
      code: "TEAM_LEADER_SCOPE_FORBIDDEN", status: 403,
      error: "常驻 Leader 的真实工作区与本队登记工作区不一致：不能列出或领取该工作区任务。",
      nextAction: { owner: "agent", verb: "inspect", text: "只在本队真实工作区调用 list/next；工作区错配交项目负责人收敛。" },
    });
  }
  const parsed = parseTaskListStatus(input);
  if (parsed.failure) return parsed.failure;
  const cards = collectTaskListCards(engine, rows, context, ctx.leaderTeam, parsed);
  const text = taskListText(cards, parsed, ctx.leaderTeam);
  // 可选一屏看全：列出本工作区仍在 running 的团队 assignment 摘要（默认 false 不改变旧 list 输出）
  let teamAssignments = null;
  let teamAssignmentsBlock = "";
  if (input.include_team_assignments === true) {
    teamAssignments = collectRunningTeamAssignments(engine, context, ctx.leaderTeam);
    teamAssignmentsBlock = teamAssignmentsBlockOf(teamAssignments);
  }
  return {
    ok: true,
    count: cards.length,
    tasks: cards,
    ...(teamAssignments ? { teamAssignments, teamAssignmentCount: teamAssignments.length } : {}),
    ...(parsed.statusFiltered ? { status: parsed.rawStatus } : {}),
    nextAction: taskListNextAction(cards, ctx.leaderTeam),
    text: text + teamAssignmentsBlock,
  };
}
