/**
 * role-tool-descriptions.js — 窄 cluster_task schema 的字段说明与按角色 action 生成的描述。
 * 纯函数、零宿主依赖，由 role-tool-profile.js 组合使用。
 */
const NARROW_DESCRIPTIONS = Object.freeze({
  goal: "要什么结果（plan/start 必填）",
  doneWhen: "怎么算完成与核对（plan/start 必填）",
  model: "可选 provider/model（单件/batch/teamId）；非 plan/planId/schedule",
  boundary: "任务边界：writeScope、maxTokens、deadlineAt、permission；teamId 仅接 workerLimit",
  teamId: "向现有活跃团队交办单件或规划团队（start/plan）；可 view(teamId)；不与 items/schedule/gates/planId 混用",
  planId: "可选 start：启用已登记 WorkPlan；与手写 goal/doneWhen/items 互斥",
  items: "非空字符串数组；建 batch 工作池，需 active 常驻团队",
  schedule: "可选 {timing}；推导 watch 并绑定宿主周期唤醒；不可与 items/gates 同用",
  gates: "可选真人关口：high_risk、project_final（可并用）；不可与 schedule/teamId/planId 同用",
  workspaceId: "仅跨区特殊临时会话：目标工作区 id；目标区已有负责人时拒绝",
  objective: "仅跨区特殊临时会话必填：当地目标",
  sponsor: "仅跨区特殊临时会话必填：来源负责人真实 sessionId",
  expiresAt: "仅跨区特殊临时会话必填：到期 ISO 时间（≤24h）",
  writeScope: "仅跨区特殊临时会话：可写范围；省略即只读", "boundary.writeScope": "本地任务写域：写相对工作区路径；省略只读",
  claimId: "next 返回的 claim 凭证；complete 必填",
  result: "complete 结果：delivered/blocked/released",
  summary: "complete 摘要；blocked 必填原因与断点",
  evidence: "报告/交付的可回读证据",
  projectGoal: "report 更新持久主目标 {goal,doneWhen?}，仅 primary",
  northStar: "report 主目标进度 {label,value,unit?}；仅 primary",
  funnel: "report 漏斗：1..12 层数组或 {title,stages}；value 字符串/数字/null",
  metric: "report 过程指标 {key,label,value,evidence}",
  key: "指标 key", label: "指标 label", value: "指标值", unit: "单位", asOf: "时点", source: "来源",
  status: "list 可选状态过滤；缺省未终态",
  taskId: "任务 id；view 可只传 teamId 或 assignmentId",
  include_team_assignments: "list 传 true 附 running team assignment 摘要",
  workerLimit: "worker 上限 0..64：0=Leader 本人；仅 batch/teamId（含 plan）",
  permission: "沙箱档（仅普通单件 start）：readonly/workspace/full",
  maxTokens: "正整数；单件软告警；batch 硬上限",
  deadlineAt: "截止 ISO 时间；到点不领取，活动墙钟硬上限",
  after_seconds: "after 必填：正数秒", every_seconds: "every 必填：正数秒",
  at: "at 必填：时间字符串或 {date,time,time_zone}",
  daily: "daily 必填：{time,time_zone}", weekly: "weekly 必填：{time,time_zone,weekdays}",
  cron: "cron 必填：{expression,time_zone}", rrule: "rrule 必填：含 DTSTART 与 RRULE",
  timing: "按 kind 匹配：after/every/at/daily/weekly/cron/rrule",
  reason: "stop 必填原因；跨区特殊临时会话亦必填",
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
    start: role === "projectOwner" ? "start=交办/启用 plan" : "start=交办",
    list: "list=列表",
    view: allowedProps.has("teamId") ? "view=查看任务/团队" : "view=查看任务",
    report: role === "projectOwner" ? "report=汇报/写指标" : "report=汇报",
    stop: "stop=停止",
    next: "next=领取",
    complete: "complete=交割",
    resume: "resume=恢复暂停/非审批阻断",
  };
  const roleDescriptions = {
    action: `当前角色可用 action：${[...actionSet].map((a) => actionLabel[a] || `${a}=${a}`).join("；")}`,
  };
  if (role === "projectOwner") {
    Object.assign(roleDescriptions, {
      taskId: `任务 id（用于 ${["view", "stop", "resume", "report"].filter((a) => actionSet.has(a)).join("/") || "view"}；report 文字汇报必填，report metric/northStar/funnel 不用传；view 可传 teamId/assignmentId）`,
      evidence: "report 可读证据（字符串/数组/对象）",
      kind: "report 类型 progress|blocked|completed（缺省 progress）",
      text: "report 正文（1..2000 字）",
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
