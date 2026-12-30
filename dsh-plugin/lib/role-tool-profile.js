/**
 * role-tool-profile.js — 角色工具白名单与 cluster_task 参数级窄 schema 纯函数（零宿主依赖）。
 *
 * 只放声明式映射与纯函数，供 node-surface.js、role-surface.js 与测试共同引用；
 * 不在此读取运行期状态、不调用 restrict/register（副作用统一在各自 surface 模块完成）。
 */
import { buildNarrowRoleDescriptions, compactTaskDescriptions } from "./role-tool-descriptions.js";

/** cluster_task 各 action 在 tools.js / task-entry.js 中实际读取的参数键（不含公共 action）。 */
export const ACTION_PARAM_WHITELIST = Object.freeze({
  plan: Object.freeze(["goal", "doneWhen", "boundary", "teamId"]),
  start: Object.freeze([
    "goal", "doneWhen", "model", "boundary", "teamId", "planId", "items", "schedule", "gates",
    "workspaceId", "objective", "reason", "writeScope", "expiresAt", "sponsor",
  ]),
  next: Object.freeze(["taskId", "claimId", "itemId"]),
  complete: Object.freeze(["taskId", "claimId", "result", "summary", "evidence", "changedFiles"]),
  report: Object.freeze([
    "taskId", "teamId", "kind", "text", "evidence", "metric", "key", "label", "value", "unit", "asOf",
    "northStar", "northStars", "funnel", "projectGoal", "limit", "sinceSeq",
  ]),
  view: Object.freeze(["taskId", "teamId", "limit", "sinceSeq"]),
  list: Object.freeze(["status", "include_team_assignments"]),
  stop: Object.freeze(["taskId", "reason", "claimId"]),
  resume: Object.freeze(["taskId", "reason"]),
});

/** 同一 action 在不同角色下的参数收窄（如 Leader report 不需要项目种子 northStars/funnel/metric）。 */
export const ROLE_ACTION_PARAMS = Object.freeze({
  projectOwner: Object.freeze({
    stop: Object.freeze(["taskId", "reason"]),
    report: Object.freeze([
      "teamId", "kind", "text", "evidence", "metric", "key", "label", "value", "unit", "asOf",
      "northStar", "northStars", "funnel", "projectGoal",
    ]),
  }),
  leader: Object.freeze({
    report: Object.freeze(["taskId", "kind", "text", "evidence", "abandonPendingMembers"]),
    view: Object.freeze(["taskId", "teamId", "limit", "sinceSeq"]),
    next: Object.freeze(["taskId", "itemId"]),
    stop: Object.freeze(["taskId", "reason", "claimId"]),
  }),
  campaignLead: Object.freeze({
    report: Object.freeze(["taskId", "kind", "text", "evidence"]),
  }),
  reduce: Object.freeze({
    report: Object.freeze(["taskId", "teamId", "kind", "text", "evidence"]),
  }),
  supervisor: Object.freeze({
    report: Object.freeze(["taskId", "teamId", "kind", "text", "evidence"]),
  }),
  auditor: Object.freeze({
    report: Object.freeze(["taskId", "teamId", "kind", "text", "evidence"]),
  }),
  preOwner: Object.freeze({
    plan: Object.freeze(["goal", "doneWhen", "boundary", "teamId"]),
    start: Object.freeze(["goal", "doneWhen", "model", "boundary", "items"]),
  }),
});

/** 基础干活工具名候选（安装白名单前会按当前作用域 restrictable 已知集合过滤）。 */
export const BASE_WORK_TOOLS = Object.freeze([
  "bash", "read", "edit", "write", "glob", "grep", "apply_patch",
]);

export const READONLY_WORK_TOOLS = Object.freeze(["bash", "read", "glob", "grep"]);

export const VERIFIER_TOOLS = Object.freeze(["bash", "read", "grep", "glob"]);
export const CUA_HOST_TOOLS = Object.freeze(["cua", "cua_run_code"]); // DSH 0.4 ui-cua（@deepseek-ai/dsh-cua）：program=`cua_run_code` / raw=`cua`，agent own 层注册，restrict 裁不掉只能 guard
/**
 * 受管角色白名单候选表（restrict({ allow }) 用；own 层窄 cluster_task 另由注册保证）。
 * projectOwner / leader 保留 web_fetch/web_search 供只读取证（若 profile 挂载且为继承工具）。
 */
export const MANAGED_ROLE_ALLOW_CANDIDATES = Object.freeze({
  projectOwner: Object.freeze([
    "cluster_task", "cluster_team", "cluster_user_action", "cluster_peers", "cluster_peer_send",
    "subagent", "subagent_fork", "plugin_manager",
    "schedule_create", "schedule_edit", "schedule_list", "schedule_view",
    "session_send", "session_list", "workspace_list", "present",
    "skill", "job_output", "job_kill", "job_list", "todo_write", "read_image",
    "list_agents", "send_message",
    "web_fetch", "web_search", ...BASE_WORK_TOOLS,
  ]),
  leader: Object.freeze([
    "cluster_task", "subagent", "send_message", "list_agents",
    "cluster_peers", "cluster_peer_send", "web_fetch", "web_search", ...BASE_WORK_TOOLS,
  ]),
  campaignLead: Object.freeze([
    "cluster_task", "subagent", "send_message", "list_agents",
    "cluster_peers", "cluster_peer_send", "web_fetch", "web_search", ...BASE_WORK_TOOLS,
  ]),
  worker: Object.freeze([...BASE_WORK_TOOLS]),
  workerReadonly: Object.freeze([...READONLY_WORK_TOOLS]),
  ownerSubagentWork: Object.freeze([
    ...BASE_WORK_TOOLS, "todo_write", "job_output", "job_list", "job_kill",
    "skill", "read_image", "send_message", "list_agents", "web_fetch", "web_search",
  ]),
  verifier: Object.freeze([...VERIFIER_TOOLS]),
  reduce: Object.freeze(["cluster_task", ...BASE_WORK_TOOLS]),
  supervisor: Object.freeze(["cluster_task", "cluster_peer_send", ...READONLY_WORK_TOOLS]),
  auditor: Object.freeze(["cluster_task", ...READONLY_WORK_TOOLS]),
});

/** 普通会话只裁治理旁路（保留其原有非治理工具）。 */
export const ORDINARY_GOVERNANCE_DENY = Object.freeze([
  "cluster_task", "cluster_team", "cluster_user_action", "cluster_peers", "cluster_peer_send",
]);
export const PRE_OWNER_GOVERNANCE_DENY = Object.freeze([
  "cluster_team", "cluster_user_action", "cluster_peers", "cluster_peer_send",
]);

function dedupeStrings(list) {
  return [...new Set(list.map(String).filter(Boolean))];
}

export function narrowTaskParameters(baseParameters, actions, role = null) {
  const base = baseParameters && typeof baseParameters === "object" ? baseParameters : { type: "object", properties: {} };
  const cloned = JSON.parse(JSON.stringify(base));
  const actionSet = new Set(dedupeStrings(actions || []));
  const allowedProps = new Set(["action"]);
  for (const action of actionSet) {
    const roleOverride = role && ROLE_ACTION_PARAMS[role]?.[action];
    const list = Array.isArray(roleOverride) ? roleOverride : (ACTION_PARAM_WHITELIST[action] || []);
    for (const key of list) allowedProps.add(key);
  }
  const sourceProps = cloned.properties && typeof cloned.properties === "object" ? cloned.properties : {};
  const nextProps = {};
  if (sourceProps.action) nextProps.action = { ...sourceProps.action, enum: [...actionSet] };
  else nextProps.action = { type: "string", enum: [...actionSet] };
  for (const key of Object.keys(sourceProps)) {
    if (key !== "action" && allowedProps.has(key)) nextProps[key] = sourceProps[key];
  }
  cloned.properties = nextProps;
  // 按角色实际 enum 生成 action/参数说明：杜绝 enum 已裁掉 plan/start/complete 但参数描述仍宣传这些动作。
  const roleDescriptions = buildNarrowRoleDescriptions({ role, actionSet, allowedProps, nextProps });
  for (const [key, node] of Object.entries(nextProps)) {
    if (key === "action") continue;
    nextProps[key] = compactTaskDescriptions(node, key);
  }
  for (const [key, description] of Object.entries(roleDescriptions)) {
    if (nextProps[key] && typeof nextProps[key] === "object") {
      nextProps[key] = { ...nextProps[key], description };
    }
  }
  if (Array.isArray(cloned.required)) {
    cloned.required = cloned.required.filter((key) => key in nextProps);
  } else {
    delete cloned.required;
  }
  // 若顶层存在跨 action 的 oneOf/allOf 条件约束，去掉其中的 action 枚举死分支；无 action 分支保持不动。
  for (const key of ["oneOf", "allOf", "anyOf"]) {
    if (Array.isArray(cloned[key])) {
      const kept = cloned[key].filter((branch) => {
        const enumVal = branch?.properties?.action?.enum;
        if (!Array.isArray(enumVal)) return true;
        return enumVal.some((value) => actionSet.has(value));
      });
      if (kept.length) cloned[key] = kept;
      else delete cloned[key];
    }
  }
  return cloned;
}

/** 预认领可认领根会话的窄 action 集合（仅允许 plan/start 认领）。 */
export const PRE_OWNER_TASK_ACTIONS = Object.freeze(["plan", "start"]);
