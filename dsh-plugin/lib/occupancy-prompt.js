/**
 * occupancy-prompt.js — 在岗提醒/负责人检查卡的文案生成。
 * 文案与触发逻辑分离，供 occupancy.js、owner-behavior.js 与压缩复习共用。
 */

/** 拆解—构型—团队—复核的强提醒检查卡；在岗提醒与负责人下沉自检共用。 */
export function ownerDispatchCheckText() {
  return [
    "先看是否形成需独立交付或复核的执行成果，或属于生产/不可逆变更。\n是 → 按“拆解—构型—团队—复核”：",
    "1) 拆解：把剩余工作拆成可独立验收的单元（goal/doneWhen/boundary/items）；不能整块自干。\n2) 构型：按工作形状选 single、batch(items)、teamId+workerLimit、plan→start(planId) 或 subagent；简单交付至少交 subagent/subagent_fork；一步轻量动作不派工。",
    "3) 团队：查当前项目的 active 团队、空闲 worker 与未终态任务；有合适的就派，缺团队先 cluster_team hire/resize 或 subagent 下放，先派能派的部分。\n4) 复核：生产与独立复核分开，指定复核、合并与验收；你负责定界、派工、复核和收口。",
    "5) 等待真人决策不等于停工：需要时写清问题、选项、建议、影响与所需时间；只挂起依赖该决定的分支，其他授权内可独立推进的工作照常派工/执行；不暂停整个任务、不轮询、不重复催问；仅剩该决定时才整体等待。问答与沉默不等于签字；high_risk/project_final/不可逆仍须用户本轮明示。\n否 → 对话、负责人保留动作、一步轻量动作、无语义小修直接做；安全/授权不清停下问。",
    "对外 IM：单条例外只限用户本轮明确授权、收件方和内容确定的一条，不产生额外联系权，对本人通知按第 9 条；已明确收件方和内容的批量发送仍按交付派工、不再重复请示，不得扩群或改文。拿不准是否需独立交付 → 按派工。即使已有 subagent 或常驻团队，仍自办交付工作就继续派；不要用连续读写替代应交付工作。用户说“直接改完发/不用问”只免确认，不免拆解、派工和独立复核。",
    "需要时按需读 reference/agent-scheduling.md（拆解/排期）、reference/mapreduce.md（构型/工作池）。",
  ].join("\n");
}

/** 在岗提醒文案：按执行成果边界检查执行层自办并给出检查卡；不附带参数模板。 */
export function occupancyReminderText(minutes) {
  return `【在岗提醒】已连续忙碌约 ${minutes} 分钟。先核对判据：还在做需独立交付或复核的执行工作，或生产/不可逆变更吗？是则停下自办、按检查卡派工；否，对话、负责人职责、一步轻量动作和无语义小修照常；安全/授权不清停问。\n${ownerDispatchCheckText()}`;
}
