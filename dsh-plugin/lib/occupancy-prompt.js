/**
 * occupancy-prompt.js — 在岗提醒/负责人检查卡的文案生成。
 * 文案与触发逻辑分离，供 occupancy.js、owner-behavior.js 与压缩复习共用。
 */

/** 拆解—构型—团队—复核的强提醒检查卡；在岗提醒与负责人下沉自检共用。 */
export function ownerDispatchCheckText() {
  return [
    "按“拆解—构型—团队—复核”处理：",
    "1) 拆解：把剩余工作拆成可独立验收的单元（goal/doneWhen/boundary/items）；复杂工作不能整块自干。",
    "2) 构型：按工作形状选 single、batch(items)、teamId+workerLimit、plan→start(planId) 或 subagent；简单工作至少安排给 subagent/subagent_fork。",
    "3) 团队：查当前项目的 active 团队、空闲 worker 与未终态任务；有合适的就派，缺团队先 cluster_team hire/resize 或 subagent 下放，先派能派的部分。",
    "4) 复核：生产与独立复核分开，指定复核、合并与验收；你只做定界、派工和收口。",
    "5) 等待真人决策不等于停工：需要时写清问题、选项、建议、影响与所需时间；只挂起依赖该决定的分支，其他授权内可独立推进的工作照常派工/执行；不暂停整个任务、不轮询、不重复催问；仅剩该决定时才整体等待。问答与沉默不等于签字；high_risk/project_final/不可逆仍须用户本轮明示。",
    "不要只列 todo/list 或只建一个自己做的 single；用户说“亲自做完/直接改完发/不用问/少量收尾”都不是例外。即使已有 subagent 或常驻团队，只要本会话仍连续忙碌，就继续按这张卡派工，不要自己接着做。需要时按需读 reference/agent-scheduling.md（拆解/排期）、reference/mapreduce.md（构型/工作池）。",
  ].join("\n");
}

/** 在岗提醒文案：自办窗口已用完，要求停手派工并给出检查卡；不附带参数模板。 */
export function occupancyReminderText(minutes) {
  return `【在岗提醒】已连续忙碌约 ${minutes} 分钟，自办窗口已用完，先停手，不要继续自己直接读写执行。\n${ownerDispatchCheckText()}`;
}
