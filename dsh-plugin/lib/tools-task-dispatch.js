/**
 * tools-task-dispatch.js — cluster_task 的统一入口：参数校验、角色/action 鉴权与 action 分发。
 */
import { TASK_ACTIONS } from "./task-entry.js";
import { taskAllowed, roleRule } from "./role-rules.js";
import { projectOwnerToolCallerSessionId } from "./tools-common.js";
import { taskCallerRole, taskFailure } from "./tools-task-helpers.js";
import { handleTaskPlan, handleTaskNextComplete, handleTaskResume, handleTaskStop } from "./tools-task-actions.js";
import { handleTaskStart } from "./tools-task-start.js";
import { handleTaskReport } from "./tools-task-report.js";
import { handleTaskView, handleTaskList } from "./tools-task-view.js";

function invalidTaskActionFailure(input, action) {
  if (TASK_ACTIONS.includes(action)) return null;
  return taskFailure("任务操作失败", {
    code: "TASK_INVALID_ACTION",
    status: 422,
    error: `未知 action：${JSON.stringify(input.action)}；只接受 ${TASK_ACTIONS.join("、")}。`,
    nextAction: { owner: "agent", verb: "fix_fields", text: "把 action 改成 plan/start/list/view/next/complete/report/stop 之一（缺省 start），或用 cluster_team action=list 查看团队。" },
  });
}

function retiredTaskFieldsFailure(input) {
  const retired = ["actionKey", "leaseMs", "claimableUntil"].filter((field) => input[field] !== undefined);
  if (!retired.length) return null;
  return taskFailure("不接受插件的内部字段", {
    code: "TASK_INVALID_ARGUMENT", status: 422,
    error: `cluster_task 不接受 ${retired.join("、")}：ActionKey、租约与可领窗口均由插件内部生成，Agent 只传动作所需字段。`,
    nextAction: { owner: "agent", verb: "fix_fields", text: `删掉 ${retired.join("、")} 后重试；幂等回读 next 用 claimId，complete 重放用原 claimId 与原结果。` },
  });
}

function roleActionWhitelistFailure(action, roleInfo, ruleRole) {
  const allowed = roleRule(ruleRole)?.task || [];
  if (roleInfo.role === "leader" && roleInfo.team) {
    return taskFailure("常驻 Leader 只能自助领取和查看本队工作", {
      code: "TEAM_LEADER_ACTION_FORBIDDEN", status: 403,
      error: `常驻 Leader 只允许 cluster_task action=list/view/next/complete/report/stop（本次 ${action}）。交办、团队设撤与扩缩编归项目负责人；cluster_team 同样只供项目负责人使用。`,
      nextAction: { owner: "agent", verb: "next", text: "用 action=next 领取本队工作，action=complete 交割，action=list/view 查看本队可领/已领工作，action=report 汇报；管理动作请找项目负责人。" },
    });
  }
  if (roleInfo.role === "campaignLead" || (roleInfo.role === "leader" && !roleInfo.team)) {
    return taskFailure("受管 lead 节点只能只读查看与汇报", {
      code: "TASK_ROLE_ACTION_FORBIDDEN", status: 403,
      error: `受管 lead 节点只允许 cluster_task action=list/view/report（本次 ${action}）；领取/交割工作池归常驻团队 Leader，节点不能 stop 任务、不能 start/plan/管理团队。`,
      nextAction: { owner: "agent", verb: "inspect", text: "改用 list/view 查看任务或 report 汇报；工作由你组织自己的原生 subagent 成员完成。" },
    });
  }
  return taskFailure("cluster_task action 超出当前角色权限", {
    code: "TASK_ROLE_ACTION_FORBIDDEN", status: 403,
    error: `当前角色 ${ruleRole} 不能执行 cluster_task action=${action}；可用：${allowed.length > 0 ? allowed.join("/") : "无管理动作"}。只按交办输入工作，不要用参数自述越权。`,
    nextAction: { owner: "agent", verb: "inspect", text: "改用本角色可用的只读 action；执行成员按交办输入工作，不调用 cluster_task 管理动作。" },
  });
}

function taskRoleGateFailure(action, roleInfo, input) {
  if (roleInfo.role === "anonymous") {
    return taskFailure("任务操作失败", {
      code: "TASK_ROLE_REQUIRED", status: 401, error: "缺少宿主注入的调用者会话身份（exec.agent.sessionId/id），不能执行 cluster_task。",
      nextAction: { owner: "agent", verb: "inspect", text: "只能从带真实会话身份的 Agent 通道调用；不要用参数自述身份。" },
    });
  }
  if (roleInfo.role === "member" || roleInfo.role === "other") {
    return taskFailure("任务操作失败", {
      code: "TASK_ROLE_FORBIDDEN", status: 403,
      error: "cluster_task 供项目负责人、常驻团队 Leader、受管 lead 节点、reduce、supervisor、auditor 按各自角色权限使用；受管成员/其他会话不能调用管理动作。",
      nextAction: { owner: "agent", verb: "inspect", text: "执行成员按本队 Leader 或 host 指令完成已领取工作；交办、团队设撤与扩缩编仍只由项目负责人发起。" },
    });
  }
  // 0045：action 白名单直接来自同一份 ROLE_RULES。旧 caller 兼容桩不判角色（其
  // 测试宿主没有 projectOwners/runner）；真实 node 一律按 sessionId → 活跃 attempt 判。
  if (roleInfo.role !== "caller") {
    const ruleRole = roleInfo.role === "member"
      ? "worker"
      : (roleInfo.role === "leader" && !roleInfo.team ? "campaignLead" : roleInfo.role);
    if (!taskAllowed(ruleRole, action)) return roleActionWhitelistFailure(action, roleInfo, ruleRole);
  }
  if (action !== "start" && input.workspaceId !== undefined) {
    return taskFailure("跨区参数被拒", {
      code: "TEMP_SESSION_START_ONLY", status: 422,
      error: `workspaceId 只用于 cluster_task action=start 的跨区特殊临时会话；不能与 action=${action} 同传，也未改任何工作区。`,
      nextAction: { owner: "agent", verb: "fix_fields", text: "去掉 workspaceId；查看/停止/领取等工作用 taskId 指定原任务。" },
    });
  }
  return null;
}

export async function executeTaskAction(runtime, args = {}, exec) {
  const input = args && typeof args === "object" && !Array.isArray(args) ? args : {};
  const action = input.action === undefined || input.action === null ? "start" : String(input.action).trim();
  const actionFailure = invalidTaskActionFailure(input, action) || retiredTaskFieldsFailure(input);
  if (actionFailure) return actionFailure;
  const callerSessionId = projectOwnerToolCallerSessionId(exec?.agent);
  const roleInfo = taskCallerRole(runtime.engine, callerSessionId);
  const roleFailure = taskRoleGateFailure(action, roleInfo, input);
  if (roleFailure) return roleFailure;
  const ctx = { action, roleInfo, callerSessionId, leaderTeam: roleInfo.role === "leader" ? roleInfo.team : null };
  if (action === "plan") return handleTaskPlan(runtime, input, exec, ctx);
  if (action === "next" || action === "complete") return handleTaskNextComplete(runtime, input, exec, ctx);
  if (action === "start") return handleTaskStart(runtime, input, exec, ctx);
  if (action === "report") return handleTaskReport(runtime, input, exec, ctx);
  if (action === "view") return handleTaskView(runtime, input, exec, ctx);
  if (action === "list") return handleTaskList(runtime, input, exec, ctx);
  if (action === "resume") return handleTaskResume(runtime, input, exec, ctx);
  return handleTaskStop(runtime, input, exec, ctx);
}
