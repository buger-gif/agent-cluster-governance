/**
 * role-tool-descriptions.js — 窄 cluster_task schema 的字段说明与按角色 action 生成的描述。
 * 纯函数、零宿主依赖，由 role-tool-profile.js 组合使用。
 */
const NARROW_DESCRIPTIONS = Object.freeze({
  goal: "plan/start 必填",
  doneWhen: "plan/start 必填",
  model: "provider/model；单件/batch/teamId",
  boundary: "任务边界；teamId 仅接 workerLimit",
  teamId: "start/plan 交办，view 查；不与 items/schedule/gates 混用",
  planId: "start 启用 WorkPlan；与 goal/items 互斥",
  items: "非空数组；batch 池需 active 团队",
  schedule: "可选 {timing}；推导 watch 并绑定周期唤醒，不与 items/gates 同用",
  gates: "真人关口 high_risk/project_final；不与 schedule/teamId 同用",
  workspaceId: "跨区临时会话：目标工作区 id；已有负责人拒绝",
  objective: "跨区临时会话必填：当地目标",
  sponsor: "跨区临时会话必填：来源真实 sessionId",
  expiresAt: "跨区临时会话必填：到期 ISO（≤24h）",
  writeScope: "仅跨区特殊临时会话：可写范围；省略只读", "boundary.writeScope": "本地任务写域：相对工作区路径；省略只读",
  claimId: "next 的 claim 凭证；complete 必填",
  result: "complete 结果：delivered/blocked/released",
  summary: "complete 摘要；blocked 必填原因",
  evidence: "report/交付可回读证据",
  projectGoal: "report 主目标 {goal,doneWhen?}",
  northStar: "report 旧单值别名；仅 primary；多项拒写",
  northStars: "report 主目标 1..5 项数组；仅 primary",
  funnel: "report 漏斗 1..12 层数组/对象",
  metric: "report 过程指标 {key,label,value,evidence}",
  key: "指标 key", label: "指标 label", value: "指标值", unit: "单位", asOf: "时点", source: "来源",
  status: "list 状态过滤；缺省未终态",
  taskId: "任务 id；view 可只传 teamId 或 assignmentId",
  include_team_assignments: "list true 附 team assignment 摘要",
  workerLimit: "0..64；0=Leader 本人；batch/teamId/plan",
  permission: "readonly/workspace/full；仅单件 start",
  maxTokens: "正整数；单件软告警，batch 硬上限",
  deadlineAt: "截止 ISO；到点不领取，活动墙钟硬上限",
  after_seconds: "after 必填正数秒", every_seconds: "every 必填正数秒",
  at: "at：时间或 {date,time,time_zone}",
  daily: "daily {time,time_zone}", weekly: "weekly {time,time_zone,weekdays}",
  cron: "cron {expression,time_zone}", rrule: "rrule 含 DTSTART/RRULE",
  timing: "按 kind 匹配字段",
  reason: "stop 原因；跨区会话必填",
  limit: "view 最多 1..50（缺省20）",
  sinceSeq: "seq 大于此",
  action: "当前角色可用 action",
});

export function compactTaskDescriptions(node, keyName, parentKey) {
  if (!node || typeof node !== "object") return node;
  if (Array.isArray(node)) return node.map((value) => compactTaskDescriptions(value, keyName, parentKey));
  const out = { ...node };
  const descriptionKey = keyName === "writeScope" && parentKey === "boundary" ? "boundary.writeScope" : keyName;
  if (typeof out.description === "string" && descriptionKey && descriptionKey !== "action" && Object.hasOwn(NARROW_DESCRIPTIONS, descriptionKey)) {
    out.description = NARROW_DESCRIPTIONS[descriptionKey];
  }
  if (out.properties && typeof out.properties === "object") {
    const props = {};
    for (const [name, value] of Object.entries(out.properties)) {
      props[name] = name === "action" ? value : compactTaskDescriptions(value, name, keyName);
    }
    out.properties = props;
  }
  for (const key of ["oneOf", "allOf", "anyOf"]) {
    if (Array.isArray(out[key])) out[key] = out[key].map((value) => compactTaskDescriptions(value, keyName, parentKey));
  }
  if (out.items && typeof out.items === "object") out.items = compactTaskDescriptions(out.items, keyName, parentKey);
  return out;
}

/** 按角色实际 action 与参数生成 action/taskId/teamId 等说明（不宣传已裁掉的动作）。 */
export function buildNarrowRoleDescriptions({ role, actionSet, allowedProps, nextProps }) {
  const actionLabel = {
    plan: "plan=规划",
    start: "start=交办",
    list: "list=列表",
    view: "view=查看",
    report: "report=汇报",
    stop: "stop=停止",
    next: "next=领取",
    complete: "complete=交割",
    resume: "resume=恢复",
  };
  const roleDescriptions = {
    action: `可用 action：${[...actionSet].map((a) => actionLabel[a] || `${a}=${a}`).join("；")}`,
  };
  if (role === "projectOwner") {
    Object.assign(roleDescriptions, {
      taskId: `任务 id（${["view", "stop", "resume", "report"].filter((a) => actionSet.has(a)).join("/") || "view"}；report 文字汇报必填，report metric/northStars/northStar/funnel 不用传；view 可传 teamId/assignmentId）`,
      evidence: "report 证据",
      kind: "report progress|blocked|completed",
      text: "report 正文",
    });
    return roleDescriptions;
  }
  if (nextProps.taskId) {
    const uses = ["view", "next", "complete", "stop"].filter((a) => actionSet.has(a)).join("/") || "view";
    roleDescriptions.taskId = `任务 id（本角色用于 ${uses}${actionSet.has("view") && nextProps.teamId ? "；view 也可只传 teamId" : ""}）`;
  }
  if (nextProps.evidence) roleDescriptions.evidence = actionSet.has("complete")
    ? "complete delivered 与 report 可附的证据引用"
    : "report 可附的证据引用";
  if (nextProps.kind) roleDescriptions.kind = "report 的汇报类型（按本角色允许范围）";
  if (nextProps.text) roleDescriptions.text = "report 的汇报正文";
  if (nextProps.teamId) {
    roleDescriptions.teamId = (actionSet.has("start") || actionSet.has("plan"))
      ? "交办/规划团队 id，或 view 查看的团队 id"
      : (actionSet.has("view")
        ? "仅 view 查看团队紧凑状态用（本角色不可 start/plan）"
        : "仅按团队过滤 list/view 查询使用（本角色不可 start 交办）");
  }
  return roleDescriptions;
}
