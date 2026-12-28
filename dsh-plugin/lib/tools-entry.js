/**
 * tools-entry.js — cluster_task 的外层入口包装：首会话项目负责人认领、调用者角色解析（供角色面复用）、
 * 停机闸门/touchProjectOwner 的最终定义包装。
 */
import { TASK_CONFIGS, TASK_MODES, normalizeTaskStart } from "./task-entry.js";
import { claimFirstProjectOwner, inspectFirstProjectOwnerClaim } from "./project-owner-first-entry.js";
import {
  agentSessionId, projectOwnerToolCallerSessionId, withClusterStanddownGate,
} from "./tools-common.js";
import {
  taskFailure, callerAttemptRole, roleFromCallerAttempt, callerIsManagedSession,
} from "./tools-task-helpers.js";

// 0045：真实用户根会话在空工作区调用 cluster_task plan/start 时，角色门会先把它当 other 拒绝。
// 只在这条现有角色门拒绝后做一次原子首会话认领并重试原调用；不改各 action 自身的校验/调度逻辑。
// 其他 action 只读预检并暴露 readyToClaim，不认领；带显式 workspaceId 的跨区入口也不认领。
function firstOwnerNextAction(reason) {
  const text = {
    primary_exists: "该工作区已有 active 项目负责人（含已停机但未撤任者），首会话自动认领不会顶替或复活；不要重复 start，由现有项目负责人或人类处理。",
    managed_member: "受管团队成员按本队 Leader 的交办执行，不调用 cluster_task 管理动作；首会话认领只限同工作区无 active primary 的真实用户根会话。",
    team_leader: "常驻团队 Leader 使用本队工作动作 cluster_task list/view/next/complete/report/stop；首会话认领只限真实用户根会话。",
    not_root_user: "只有宿主确认的真实用户根会话可以首会话认领；子代理、旁支和委托会话不能认领项目负责人。",
    recorded_worker: "该会话已有 worker/节点/核查记录，不能升级为项目负责人；回到原项目负责人或团队通道处理。",
    session_unverified: "宿主未能确认当前真实用户根会话身份；请从带原始会话头的真实用户会话调用，不要用参数自述身份。",
    session_workspace_conflict: "宿主给出的会话工作区不一致，无法确认要认领哪个工作区；先由宿主/人类核对会话后重试。",
    session_workspace_unverified: "宿主未能确认当前会话的工作区路径，首会话不能认领；先确认会话绑定了有效工作区后重试。",
  }[reason];
  return { owner: "agent", verb: "inspect", text: text || "确认工作区没有 active 项目负责人且当前是真实用户根会话后，再调用 cluster_task action=plan/start（不要带 workspaceId）。" };
}

function firstOwnerRefusalResult(result, claim) {
  const reason = String(claim?.reason || "claim_refused");
  const status = Number.isInteger(claim?.status) ? claim.status : (Number.isInteger(result?.status) ? result.status : 403);
  const code = reason === "managed_member" ? String(result?.code || "TASK_ROLE_FORBIDDEN") : "TASK_PROJECT_OWNER_CLAIM_REFUSED";
  const error = String(claim?.error || result?.error || "首会话项目负责人认领被拒。");
  const nextAction = firstOwnerNextAction(reason);
  const projected = claim?.projectOwnerClaim ? { ...claim.projectOwnerClaim } : {};
  const claimResult = {
    ...projected,
    ok: false,
    reason,
    status,
    error,
    ...(claim?.workspaceId ? { workspaceId: claim.workspaceId } : {}),
  };
  if (claim?.audit && claimResult.audit === undefined) claimResult.audit = claim.audit;
  return {
    ...result,
    ok: false,
    code,
    status,
    error,
    readyToClaim: false,
    claimed: false,
    reason,
    projectOwnerClaim: claimResult,
    ...(claim?.workspaceId ? { projectOwnerWorkspaceId: claim.workspaceId } : {}),
    ...(claim?.workspacePath ? { projectOwnerWorkspacePath: claim.workspacePath } : {}),
    ...(claim?.existingPrimary ? { existingPrimary: claim.existingPrimary } : {}),
    nextAction,
    text: `cluster_task 首会话项目负责人认领被拒：${error}（code=${code}, status=${status}, reason=${reason}）下一步：${nextAction.text}`,
    fixHints: [nextAction.text],
  };
}

function firstOwnerClaimResult(result, claim) {
  const projected = claim?.projectOwnerClaim ? { ...claim.projectOwnerClaim } : {
    ok: true, created: claim?.created === true, duplicate: claim?.claimed !== true,
    workspaceId: claim?.workspaceId || null, sessionId: claim?.sessionId || null,
    role: "primary", reason: claim?.reason || (claim?.claimed ? "claimed" : "already_primary"),
  };
  if (claim?.audit && projected.audit === undefined) projected.audit = claim.audit;
  return {
    ...result,
    readyToClaim: claim?.readyToClaim === true,
    claimed: claim?.claimed === true,
    projectOwnerClaim: projected,
    ...(claim?.workspaceId ? { projectOwnerWorkspaceId: claim.workspaceId } : {}),
    ...(claim?.workspacePath ? { projectOwnerWorkspacePath: claim.workspacePath } : {}),
    ...(claim?.existingPrimary ? { existingPrimary: claim.existingPrimary } : {}),
  };
}

/** 首认领前的无副作用参数预检：plan 只接受 goal/doneWhen/boundary/teamId 且 goal/doneWhen/teamId 合法。 */
export function precheckPlanEntryInput(input) {
  const extra = Object.keys(input).filter((key) => !["action", "goal", "doneWhen", "boundary", "teamId"].includes(key) && input[key] !== undefined);
  if (extra.length) {
    return {
      ok: false,
      prefix: "规划交办失败",
      result: {
        code: "TASK_INVALID_ARGUMENT", status: 422,
        error: `plan 只接受 goal/doneWhen/boundary/teamId，不接受 ${extra.join("、")}（WorkPlan 由规划团队产出，项目负责人不手改）。`,
        nextAction: { owner: "agent", verb: "fix_fields", text: "去掉多余字段：plan 只传 goal、doneWhen、boundary、teamId。" },
      },
    };
  }
  const checked = normalizeTaskStart({ ...input, action: "start" });
  if (!checked.ok) return { ok: false, prefix: "规划交办失败", result: checked };
  if (!checked.value.teamId) {
    return {
      ok: false,
      prefix: "规划交办失败",
      result: {
        code: "TASK_PLAN_TEAM_REQUIRED", status: 422,
        error: "plan 需要 teamId：规划要交给项目内现有规划团队，不在本轮新建团队。",
        nextAction: { owner: "agent", verb: "fix_fields", text: "先用 cluster_team action=list 找到规划团队，再传 teamId 调用 action=plan。" },
      },
    };
  }
  return { ok: true, value: checked.value };
}

/** 首认领前的 start 参数预检（沿用 normalizeTaskStart 的 goal/doneWhen/boundary/构型规则）。 */
export function precheckStartEntryInput(input) {
  const checked = normalizeTaskStart(input);
  if (!checked.ok) {
    return {
      ok: false,
      prefix: "交办失败",
      result: checked,
      extra: {
        config: TASK_CONFIGS.includes(input.config) ? input.config : null,
        mode: TASK_MODES.includes(input.mode) ? input.mode : null,
      },
    };
  }
  return { ok: true, value: checked.value };
}

function firstOwnerEntryEarlyResult(result) {
  if (result.code === "TASK_ROLE_REQUIRED") return { ...result, readyToClaim: false, reason: "anonymous" };
  if (result.code === "TEAM_LEADER_ACTION_FORBIDDEN") return { ...result, readyToClaim: false, reason: "team_leader" };
  if (result.code !== "TASK_ROLE_FORBIDDEN") return result;
  return null;
}

async function claimAndRetryFirstOwner(runtime, execute, input, exec, args, result, action, sessionId, agentName, execAgent) {
  // 预检失败绝不认领：避免建立无名无验收标准的 primary 席位。
  const precheck = action === "plan" ? precheckPlanEntryInput(input) : precheckStartEntryInput(input);
  if (!precheck.ok) {
    return taskFailure(precheck.prefix, precheck.result, precheck.extra || {});
  }
  let claim = null;
  try {
    claim = await claimFirstProjectOwner({ engine: runtime.engine, sessionId, agentName, execAgent });
  } catch (error) {
    claim = {
      ok: false, reason: "claim_internal_error", status: 500,
      error: `首会话认领检查异常：${String(error?.message || error).slice(0, 160)}`,
    };
  }
  if (!claim?.ok) return firstOwnerRefusalResult(result, claim || { reason: "claim_refused", status: 503 });
  // 认领成功仅登记待切换（由协调器在下一 pre-step 按新画像安装）；
  // 不在当前工具 execute 里 dispose/re-register 已可见的 own cluster_task，避免同 step 后续调用报 UNKNOWN_TOOL。
  if (typeof runtime.onProjectOwnerSessionActivated === "function") {
    try { runtime.onProjectOwnerSessionActivated(sessionId); } catch { /* surface 切换失败由 pre-step fail-closed 兜底 */ }
  }
  let retried = null;
  try {
    retried = await execute(args, exec);
  } catch (error) {
    retried = {
      ok: false, code: "TASK_FIRST_PROJECT_OWNER_RETRY_FAILED", status: 500,
      error: `已认领项目负责人，但重试原调用异常：${String(error?.message || error).slice(0, 160)}；先 action=list/view 核对，不要重复 start。`,
    };
  }
  return firstOwnerClaimResult(retried || {
    ok: false, code: "TASK_FIRST_PROJECT_OWNER_RETRY_EMPTY", status: 500,
    error: "已认领项目负责人，但重试原调用未返回结果；先 action=list/view 核对，不要重复 start。",
  }, claim);
}

async function inspectFirstOwnerForOtherAction(engine, args, exec, result, action, sessionId, execAgent) {
  let inspected = null;
  try {
    inspected = await inspectFirstProjectOwnerClaim({ engine, sessionId, execAgent });
  } catch (error) {
    return { ...result, readyToClaim: false, reason: "inspect_failed", error: String(result.error || "角色权限不足。") };
  }
  if (!inspected?.ok) {
    return {
      ...result,
      readyToClaim: false,
      reason: String(inspected?.reason || "not_ready"),
      ...(inspected?.workspaceId ? { projectOwnerWorkspaceId: inspected.workspaceId } : {}),
      ...(inspected?.workspacePath ? { projectOwnerWorkspacePath: inspected.workspacePath } : {}),
      ...(inspected?.existingPrimary ? { existingPrimary: inspected.existingPrimary } : {}),
    };
  }
  const nextAction = {
    owner: "agent", verb: "inspect",
    text: `当前工作区尚无 active 项目负责人，首会话可在空工作区用 cluster_task action=plan/start 自动认领；本次 action=${action} 不会自动认领或放行。`,
  };
  return {
    ...result,
    readyToClaim: inspected.readyToClaim === true,
    reason: String(inspected.reason || "ready"),
    projectOwnerWorkspaceId: inspected.workspaceId,
    projectOwnerWorkspacePath: inspected.workspacePath,
    nextAction,
    text: `cluster_task 当前 action=${action} 不属于首会话认领入口：${String(result.error || "当前角色不能执行该动作。")}（code=${result.code}, status=${result.status}）下一步：${nextAction.text}`,
  };
}

export async function continueFirstProjectOwnerEntry(runtime, execute, args, exec, result) {
  if (!result || result.ok !== false) return result;
  const earlyResult = firstOwnerEntryEarlyResult(result);
  if (earlyResult) return earlyResult;
  const input = args && typeof args === "object" && !Array.isArray(args) ? args : {};
  if (input.workspaceId !== undefined) {
    return { ...result, readyToClaim: false, reason: "explicit_workspace_requires_project_owner" };
  }
  const action = input.action === undefined || input.action === null ? "start" : String(input.action).trim();
  const sessionId = projectOwnerToolCallerSessionId(exec?.agent);
  if (!sessionId) return { ...result, readyToClaim: false, reason: "anonymous" };
  const execAgent = exec?.agent || null;
  const agentName = execAgent && typeof execAgent.name === "string" && execAgent.name.trim() ? execAgent.name.trim() : null;
  if (action === "plan" || action === "start") {
    return claimAndRetryFirstOwner(runtime, execute, input, exec, args, result, action, sessionId, agentName, execAgent);
  }
  return inspectFirstOwnerForOtherAction(runtime.engine, args, exec, result, action, sessionId, execAgent);
}

function surfaceLeaderTeam(engine, sessionId) {
  let leaderTeam = null;
  try {
    leaderTeam = typeof engine?.teamForLeaderSession === "function" ? engine.teamForLeaderSession(sessionId) : null;
  } catch { leaderTeam = null; }
  if (leaderTeam && leaderTeam.status === "retired") leaderTeam = null;
  if (!leaderTeam && typeof engine?.teamList === "function") {
    try {
      leaderTeam = (engine.teamList() || []).find((team) => team?.leader?.sessionId === sessionId && team?.status !== "retired") || null;
    } catch { leaderTeam = null; }
  }
  return leaderTeam;
}

function surfaceActiveProjectOwner(engine, sessionId) {
  let active = false;
  try {
    if (typeof engine.isActiveProjectOwnerSession === "function") {
      active = engine.isActiveProjectOwnerSession(sessionId) === true;
    } else if (typeof engine.projectOwners.listWorkspaces === "function") {
      for (const workspaceId of engine.projectOwners.listWorkspaces()) {
        if (engine.projectOwners.livePrimary(workspaceId)?.sessionId === sessionId) { active = true; break; }
      }
    }
  } catch { active = false; }
  if (!active) return false;
  // 跨区临时会话不是 primary 负责人（occupancy 目标里含未过期 temp，必须排除，否则绕过自身 deny 拿到 Owner 治理面）
  try {
    const tempList = engine.tempWorkspaceSessions?.list?.();
    if (Array.isArray(tempList) && tempList.some((item) => item?.sessionId === sessionId)) active = false;
  } catch { /* ignore */ }
  try {
    const snap = engine.projectOwners?.snapshot?.();
    if (snap && snap.workspaces && typeof snap.workspaces === "object") {
      let primary = false;
      for (const ws of Object.values(snap.workspaces)) {
        for (const temp of Array.isArray(ws?.temps) ? ws.temps : []) {
          if (temp?.sessionId === sessionId) { active = false; }
        }
        const p = ws?.primary;
        if (p && p.sessionId === sessionId) {
          primary = (p.state === undefined || p.state === "active") && p.standdown !== true;
        }
      }
      if (!primary) active = false;
    }
  } catch { /* ignore */ }
  return active;
}

/** 与 cluster_task 403 角色门同源的调用者角色解析（导出供角色 surface 协调器复用）。 */
export function resolveTaskCallerRole(engine, sessionId) {
  if (typeof sessionId !== "string" || !sessionId.trim()) return { role: "anonymous" };
  const leaderTeam = surfaceLeaderTeam(engine, sessionId);
  if (leaderTeam) return { role: "leader", team: leaderTeam };
  const attemptInfo = roleFromCallerAttempt(callerAttemptRole(engine, sessionId));
  if (attemptInfo) return attemptInfo;
  if (callerIsManagedSession(engine, sessionId)) return { role: "member" };
  if (engine?.projectOwners && typeof engine.projectOwners.livePrimary === "function") {
    return surfaceActiveProjectOwner(engine, sessionId) ? { role: "projectOwner" } : { role: "other" };
  }
  return { role: "caller" };
}

function wrapClusterDefinition(runtime, definition) {
  // W80 P1：先 deny-by-default 停机闸；正常/非项目负责人直接透传他的 handler。
  const gated = withClusterStanddownGate(definition, runtime.engine);
  if (!gated || typeof gated.execute !== "function") return gated;
  const canTouch = typeof runtime.engine?.touchProjectOwner === "function";
  const isTask = definition.name === "cluster_task";
  return {
    ...gated,
    execute: async (args, exec) => {
      // 0013 §6（2026-12-16 新语义）：主项目负责人没有租约；任何 cluster_* 调用顺带 touchProjectOwner 只刷新
      // 名册里该项目负责人的 lastSeenAt（「最近活动」展示），不续租、不参与在岗判定，不调用也不会过期。
      // 包装在工具入口而不是各工具内部：新增工具自动记录最近活动，不会漏。
      if (canTouch) {
        try {
          runtime.engine.touchProjectOwner(agentSessionId(exec?.agent));
        } catch {
          /* 进度时间戳失败不阻断工具本身：在岗与否只看 state，与任何时间字段无关 */
        }
      }
      const result = await gated.execute(args, exec);
      if (!isTask) return result;
      return continueFirstProjectOwnerEntry(
        runtime,
        (nextArgs, nextExec) => gated.execute(nextArgs, nextExec),
        args,
        exec,
        result,
      );
    },
  };
}

/** 把工具定义包上停机闸、最近活动 touch 与首会话项目负责人认领/重试逻辑。 */
export function wrapClusterDefinitions(runtime, definitions) {
  return definitions.map((definition) => wrapClusterDefinition(runtime, definition));
}
