# 提醒与催办机制维护

## 目的与适用范围

本文供维护者排查「提醒没到负责人 / 提醒重复刷屏 / 改坏触达与冷却」时使用，列出当前生效的提醒、催办、入箱与点对点消息机制及维护检查单。面向项目负责人的现行行为仍以 `dsh-plugin/skill/agent-cluster/SKILL.md`、按角色注入手册与 `docs/specs/contracts/` 为准；本文不替代授权、审批或验收。文中的「管理方法论」为通用方法概念，不指代特定个人、公司或内部路径。

## 总原则

- **只提醒，不代签、不阻断**：提醒不改变任务/节点的业务状态，不放行审批、验收、续额或对外承诺，不扩权、不代真人决定。
- **默认开启、无暗开关**：不新增默认关闭、需人工打开的功能开关；既有环境变量配置可保留，但不得借此新增暗开关或将提醒默认静默。
- **提醒必须真正到达（按机制登记）**：除机制表显式登记的尝试计数（如 P0 等待人工重投）外，发送与计数以送达为准；`steerSession` 对 `agent.steer`/followup 与宿主 `prompt(queue)` 的显式拒绝回执（`ok:false`/`accepted:false`/`delivered:false`）均按未送达处理，仅 void/非拒绝回执算成功；入箱留存不等于主动提醒，只计数不投递或静默停发都不合格；各机制按表逐项登记。
- **等待真人决策不阻塞其他分支**：节点级 `awaiting-human`/`deferred` 只挂起该节点及其依赖下游；闭包外有独立分支时继续调度/执行，只有整项只剩等待（且存在真实等待事实）才整体进入 `awaiting-human/deferred`。提醒分类还把开放问题 `deferredTargets`（含直接指向的工作池条目）作为条目级等待种子；技术失败 `blocked`/`blockedAt` 不构成人工等待，全池技术失败时 12 分钟空闲提醒照常触发。50 分钟与 12 分钟提醒都不对整项等待触发；等待分支不算停滞、不催、不暂停其他工作。文本同步写明「问答与沉默不等于签字；high_risk/project_final/不可逆仍须用户本轮明示」。
- **送达、重试与上限逐机制登记**：各机制按表说明是成功送达计数还是记录尝试数；是否重试、是否同 id、上限按成功送达数还是尝试数、失败如何刷新冷却，均逐项登记，不把全部机制写成统一重试。
- **克制，不做通用重复周期提醒；已登记的显式例外逐项保留**：按事件/段/冷却提醒；**在岗提醒每 5 分钟持续提醒**（首次连续忙碌满 5 分钟后，按成功送达时记录的连续忙碌进度 `lastRemindedBusyMs` 再累计满 5 分钟重复，直到确认 `idle`；已有 subagent/常驻团队或成功派工不停止；正常节拍下表现为每 5 分钟一次）和**安全/人工等待类有上限的定期重投**（如 P0 等待人工重投）都是用户批准的显式例外，必须逐项登记，不得据此泛化为通用重复提醒。
- **复用既有节拍，不新增提醒周期定时器**：优先复用 supervisor tick、会话事件或既有等待循环；`controller.list` 有单次 6 秒超时保护，这不是新增的提醒周期 timer。确需计时时仅限机制表已登记的窗口，不新起后台周期 timer。
- **不把提醒落成业务状态**：除机制表已登记的投递/冷却/审计记录（如 `campaign.awaitingRedeliveries/awaitingReportAt`、`campaign.project_owner.nudged`、`campaign.workQueueDispatch`、`node.idle_reminder`、`workqueue.leader_notified`）外，不写 campaign/ledger/状态，不新增状态文件，不靠提醒伪造进度或完成。
- **透明可查**：触发条件、文案、`source.kind`、投递结果与计数可回读；禁止在无说明情况下静默抑制。
- **变更同步**：触发、文案、通道、冷却、上限或停用必须同步测试、现行契约/本手册、用户可见 SKILL/手册（如涉及行为）与变更记录；提示词改动还须过 `check_skill_hygiene.js` 与字节预算。

## 分类边界

- **主动叫醒/到达**：`steer`（即时插话/送达；`wakeIfInactive:true` 对已加载 idle agent 仍走 `agent.steer`，agent 缺失/disposed 才经宿主 `sessionController.prompt(queue)` 叫起）、宿主 `sessionController.prompt`（含 `mode:"queue"`）；`agent.followup` 也是主动到达通道（空闲唤醒、忙时排入下一回合不打断当前生成）。
- **静默下一拍注入（不唤醒空闲）**：`agent.inject`，含压缩后复习（必要时追加在岗检查卡）、执行下沉自检、规则变动自检、指标停滞、schedule 首拍主目标对齐、routine digest 注入等。它只写入当前会话的下一拍上下文，不唤醒空闲会话、不产生送达回执。
- **入箱留存**：只写 `campaign.reports` 且 `deliveryState:"inbox"`，不推送、不唤醒、不入 `ReportDelivery` 队列，供按需读取。
- **报告即时投递/等待人工**：P0/decision 经 `ReportDelivery` 即时投递与相应确认/审批闸门，不是节律提醒；等待人工的 P0 另有有上限的定期重投（见机制表，登记例外）。
- **催办但非负责人提醒**：给团队 Leader、叶节点上级发催办，不等于给项目负责人发提醒。
- **点对点消息**：`cluster_peer_send` 仅 agent 主动调用，不是周期性提醒器。

## 机制清单

| 类别 | 机制 | 谁能收到 / 归属 | 触发条件 | 通道 | 频率与上限 | 是否主动到达 | 代码位置 | 测试文件 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 负责人主动提醒 | 在岗提醒 | 在岗 active primary 与未过期 active temp 负责人（停机、撤销、过期不算；去重） | supervisor tick 采样看到连续 `running` 的忙碌时长满 `supervisorBusyNudgeMs`（默认 5 分钟）首次提醒；之后按成功送达时记录的连续忙碌进度再累计满同一间隔重复，只要仍连续忙碌（正常节拍下表现为每 5 分钟一次）；只看连续忙碌时长，不按工具次数或是否派工；已有 subagent、已有常驻团队或成功派工都不停止 | `steerSession`；`source.kind="plugin-project-owner-reminder"`；id 首条 `plugin-project-owner-busy:<hash(sessionId:busySince)>`，同段后续依次为 `...:<seq>` | 无总次数上限，持续到确认 `idle`：同 tick 可给多名负责人各发一条；仅成功送达才 `markReminded`、`nudgeSeq++`、`lastRemindedBusyMs=当时 streakMs` 并计 `nudgesToday`，失败不计数、下一 tick 用同一 id 重试；只有确认 `idle` 才结束本段；跨 Asia/Shanghai 自然日只清当日 `busyMsToday`/`nudgesToday`，保留连续忙碌段与提醒进度（`state/busySince/streakMs/nudgeSeq/lastRemindedBusyMs`） | 是（主动 steer） | `dsh-plugin/lib/occupancy.js`（`createOccupancyTracker`/`applySample`/`occupancyReminderId`/`pendingReminder`/`ownerDispatchCheckText`）；`dsh-plugin/lib/occupancy-delivery.js`（`deliverOccupancyReminders`）；`dsh-plugin/lib/engine.js`（`observeProjectOwnerOccupancy`/`occupancyTargets`）；`dsh-plugin/lib/index.js`（压缩后追加） | `dsh-plugin/tests/occupancy.test.js`、`project-owner-occupancy.test.js` |
| 能力自检（静默注入） | 上下文压缩后复习 | 在岗 Owner 根会话（不含子会话） | 会话事件 `compaction/end`；若当前 Owner 段连续忙碌已满阈值且尚未 `idle`，复习注入正文追加同一张在岗检查卡 | `agent.inject`；`source.kind="plugin-compaction-skill-review"`；不唤醒模型 | 每个 `compaction/end` 事件 1 条；追加卡不改变在岗提醒进度、不计送达、不重试/不冷却 | 否（静默下一拍注入，不叫醒空闲） | `dsh-plugin/lib/index.js`（`maybeInjectSkillReviewOnCompaction`、`pullSessionEventsForOwnerReminders`） | `dsh-plugin/tests/batch13-reminder-fixes.test.js` |
| 负责人自检（静默注入） | 负责人执行下沉自检 | 在岗 primary Owner 根会话 | 30 分钟滚动窗口内 `bash`/`write`/`edit`/`apply_patch` ≥25 次且 0 次真实派工（仅认成功回执：`subagent`/`subagent_fork`、`cluster_task start` 带 `items`/`teamId`/`planId`、`cluster_task plan` 带 `teamId`；失败/拒绝回执不算） | `agent.inject`（静默注入，不改变权限/状态）；`source.kind="plugin-owner-exec-drift"`；与在岗提醒共用同一张强检查卡 | 60 分钟冷却；按条件+冷却触发，无送达回执；`inject` 调用成功才刷新冷却，不按送达失败重试/计数 | 否（静默下一拍注入，不叫醒空闲） | `dsh-plugin/lib/engine.js`（`recordOwnerToolCallBehavior`/`recordOwnerToolResult`/`_injectOwnerSoftReminder`）；`dsh-plugin/lib/index.js`（`pullSessionEventsForOwnerReminders`） | `dsh-plugin/tests/b24-owner-behavior-reminders.test.js`、`b26-prestep-pull-reminders.test.js` |
| 负责人自检（静默注入） | 规则变动自检 | 在岗 primary Owner 根会话 | 2 小时内对 `AGENTS.md` 或规则/策略脚本写入 ≥4 次 | `agent.inject`；`source.kind="plugin-owner-rule-churn"` | 2 小时冷却；按条件+冷却触发，无送达回执 | 否（静默下一拍注入，不叫醒空闲） | `dsh-plugin/lib/engine.js`（`recordOwnerToolCallBehavior`） | `dsh-plugin/tests/b24-owner-behavior-reminders.test.js`、`b26-prestep-pull-reminders.test.js` |
| 负责人自检（静默注入） | 核心价值指标停滞 | 本工作区在岗 primary Owner（且会话 `running`） | `northStars` 中各数字型项（兼容旧 `northStar` 单项）与各数字型 `metric` 独立追踪，任一 ≥90 分钟数值未变 + 本区仍有 running 工作（running campaign 或 running 团队交办）+ Owner 近 30 分钟有工具活动 | `agent.inject`；`source.kind="plugin-owner-metric-stagnant"` | 每指标 2 小时冷却；每 5 分钟最多检查一次；`inject` 调用成功才记冷却；无送达回执 | 否（静默下一拍注入，且仅 `running` Owner；不叫醒空闲） | `dsh-plugin/lib/engine.js`（`notifyStagnantObjectiveMetrics`） | `dsh-plugin/tests/b24-owner-behavior-reminders.test.js` |
| 负责人主动提醒 | 50 分钟独立分支进展提醒 | running campaign 的负责人（按 supervisor/工作区路由到在岗负责人；停机、无在岗目标跳过） | 存在独立分支（未被等待闭包覆盖的活跃节点/单元/工作池项）、该独立分支的活跃/可执行状态存在且在跑/由 drive 推进、整项不是只剩等待真人、不是 12 分钟空闲未收口场景；独立分支真实进展指纹连续 50 分钟不变才触发 | `steerSession` 主动送达；`source.kind="plugin-owner-progress-nudge"`；id `owner-progress-nudge:<campaignId>:<第N次送达>`，失败重试沿用同 id | 每 episode 最多 2 次成功送达、间隔≥60 分钟；仅 `delivered===true` 才计数并写 `campaign.project_owner.nudged` 与 `projectOwnerNudgeAt`；失败不计数、30 分钟后同 id 重试；独立分支真实进展、离开 running、整项等待、空闲场景/无目标/停机重置或跳过；每 tick 复用既有 tick 与内存 `_ownerProgressNudges`，不新增 timer/持久化状态文件 | 是（主动 steer，不再写 inbox） | `dsh-plugin/lib/engine.js`（`nudgeStaleProjectOwner` 委托）、`dsh-plugin/lib/owner-reminder.js`（`nudgeStaleProjectOwnerImpl`）、`dsh-plugin/lib/owner-progress.js`、`dsh-plugin/lib/human-wait.js` | `dsh-plugin/tests/owner-progress-reminder.test.js`、`batch0-provenance-nudge.test.js`、`ledger-kind-regression.test.js` |
| 负责人主动提醒 | 空闲未收口负责人提醒 | running campaign 负责人（按工作区路由到在岗负责人；整项只剩等待真人的 campaign 不触发） | campaign 仍 running、不是整项等待真人、无任何 running/queued 节点且引擎未 driving 的状态持续 12 分钟（计时从首次观测该无活动节点状态起，不按 Owner 空闲时长）；到期时若 Owner 会话仍在 running 则跳过不打断，Owner 非 running（含缺失/disposed/idle）才发送 | `steerSession({wakeIfInactive:true})`：已加载 idle 负责人走 `agent.steer` 唤醒（无 steer 时兼容 followup）；缺失/disposed 才经宿主 `sessionController.prompt(queue)` 叫起；running Owner 跳过不打断；`source.kind="plugin-owner-stall-nudge"` | 最多 2 次确认送达；失败/拒绝不计数、有日志不推进计数；每次尝试（含失败）刷新 30 分钟冷却，冷却后可重试；函数返回尝试数 | 是（叫起空闲/未运行负责人；不打断 running 负责人） | `dsh-plugin/lib/engine.js`（`notifyIdleUnfinishedOwners` 委托）、`dsh-plugin/lib/owner-reminder.js`（`notifyIdleUnfinishedOwnersImpl`） | `dsh-plugin/tests/batch13-reminder-fixes.test.js`、`owner-progress-reminder.test.js` |
| 催办（团队 Leader） | 未领工作池提醒 | 本区 active 且空闲的团队 Leader（一个池只叫 1 队） | 池可领取（campaign 为 `planned`/`running` 且无待批 `high_risk` 关口；`paused`/`awaiting-human`/`blocked`/`cancelled`/`deferred`/终态不触发）、本区有 `open`/`pending` 池项且存在同工作区空闲 active 团队 Leader（无 running assignment） | 宿主 `sessionController.prompt({mode:"queue"})`；账本 `workqueue.leader_notified`；记录 `campaign.workQueueDispatch` | 仅确认接受回执（非 `ok:false` 且非 `accepted:false`）算送达并记 `delivered:true`；拒绝/异常算失败并记 `error`、不冒用成功冷却：成功 30 分钟冷却、失败 5 分钟退避；并发 in-flight 防重叠；无空闲团队或池不可领取时不记冷却；无总次数上限，按池可领状态持续巡检 | 是（叫起 Leader） | `dsh-plugin/lib/engine.js`（`notifyUnclaimedPoolsForTeams`/`notifyPoolReadyForTeams`/`notifyPoolLeaderForBatch`）；`dsh-plugin/lib/session-wake.js`（`promptDeliveryRejected`） | `dsh-plugin/tests/batch0-peer-reported-fixes.test.js`、治理审计相关测试 |
| 催办（叶节点上级） | 叶节点闲时催办 | 叶节点的上级会话（父节点/监工/Owner） | 仅叶任务节点，超过闲时窗口（默认 20 分钟，按策略/节点阈值配置）无新进展 | `steerNode` 给上级；账本留 `node.idle_reminder` | 每 attempt 最多 2 个窗口（信封修复/续计时沿用同一 attempt 的既有窗口记录，不得突破 2 次）；不自动中止节点；无送达确认后的额外重试承诺 | 是（steer 催上级） | `dsh-plugin/lib/runner.js`（`startIdleReminderTimer`/`idleReminderText`/`idleReminderTarget`）；`dsh-plugin/lib/engine.js`（`recordIdleReminder`） | `dsh-plugin/tests/batch16-pack.test.js`、`engine-duty.test.js`、`runner.test.js`、`runner-state-recovery.test.js` |
| 催办（团队 Leader） | 团队终局报告缺失补催 | 团队 Leader | 交办仍 running 但回合正常结束仍缺合格终局报告 | `steerSession` 给 Leader；`source.kind="plugin-team-report-reminder"`；id `team-report-reminder:<teamId>:<assignmentId>:<n>` | 最多 2 次；仅 `delivered===true` 才计 `reportReminders` 并继续补催；`!reminder?.delivered` 直接 break，不再重试；仍缺按 `failed/final_report_missing` 收口 | 是（steer 叫回 Leader） | `dsh-plugin/lib/engine.js`（`watchTeamAssignment`、`teamReportReminderText`） | `dsh-plugin/tests/team-assignment-terminal-receipt.test.js`、`team-report.test.js`、`team-governance-alignment.test.js` |
| 入箱留存 | 常规节存 inbox 报告 | campaign 报告收件箱 | 常规进度、无进展、排队超时 digest、token/预算 80% 与软超限等节存类报告（50 分钟提醒已改为主动 steer，不在 inbox） | `route:"inbox"` 只落 `campaign.reports`（`deliveryState:"inbox"`），不入 `ReportDelivery`、不 steer/wake/inject；账本仍照常落 `campaign.report` | 按各自节流/限频（如进度 `reportIntervalMs`、无进度 guard、超时/预算每基线一次等）；入箱不计数为送达 | 否（不推送、不唤醒；硬墙/触顶 P0 等仍按对应机制推送） | `dsh-plugin/lib/engine.js`（`report` 的 inbox 分支、`reportProgress`、`guardProgress`、预算提示调用点）；`dsh-plugin/lib/engine-attempt.js`（QueueTimeout 分支的排队超时 digest） | `dsh-plugin/tests/w81-report-inbox.test.js`、`w87-token-budget-soft.test.js` |
| 点对点消息 | peer 消息 | 被选中的 active peer（Leader/负责人） | 仅 agent 主动调用 `cluster_peer_send`，不存在周期性自动 peer 提醒 | `lib/peer-comm.js` 三轨：① 显式 `wake:true`、`kind=ask` 或 `needsReply=true` → `steer` 立即（`steer_wake`）；② 默认（不传 `wake`）且 `needsReply≠true` 的 `notice`/`receipt`/`handoff` → 宿主 `agent.followup`（`followup_queue`，空闲唤醒、忙时排下一回合，`handoff` 只读证据交接同样排队唤醒；目标无 followup/停机时回退 `steerSession`）；③ 仅 `notice`/`receipt` 且 `needsReply` 不为 `true` 可显式 `wake:false` → `inbox_only`，不 steer/inject；`ask`/`handoff`/`needsReply=true` 传 `wake:false` 报 400。另：目标未加载/不在运行时可经 `steerSession(wakeIfInactive:true)` 唤醒（已加载 idle 走 `agent.steer`/`followup`；缺失/disposed 才走宿主 `sessionController.prompt(queue)`）；日志 `comm-journal.jsonl` | 无自动周期；调用受每发送会话 20 条/10 分钟限流，journal 上限 2000 条/2 MiB；默认三轨不设自动重试 | 仅主动调用时按轨到达：`steer_wake` 立即到达，`followup_queue` 空闲唤醒、忙时排下一回合（不打断），`inbox_only` 不唤醒 | `dsh-plugin/lib/peer-comm.js`（`cluster_peer_send` 投递段、delivery mode 判定）；`dsh-plugin/lib/engine.js`（`steerSession` 的 `wakeIfInactive`） | `dsh-plugin/tests/peer-wake.test.js`、`w81-peer-comm.test.js`、`peer-comm-persistent-teams.test.js` |
| 报告/人工等待重投 | P0 等待人工定期重投（登记例外） | `awaiting-human` campaign 的项目负责人/监工（停机目标跳过） | campaign 状态 `awaiting-human` 且未停机；按 `awaitingReportAt`（无则 `updatedAt`）距上次 ≥ `policy.awaitingRedeliverMs`（默认 5 分钟）触发 | `report(campaign, "p0", "【等待人工】…（第 N 次提醒）", {forceThrottle:true})`，走 `ReportDelivery` 即时 P0 投递（非 inbox） | 默认最多 3 次重投尝试（`policy.awaitingRedeliverLimit`）；每次尝试先记 `awaitingRedeliveries++` 与 `awaitingReportAt`，属尝试数而非送达数；人类批准/回答使 campaign 离开 `awaiting-human` 后由 `clearAwaitingRedelivery` 清零计数与时间 | 是（P0 即时投递；受该上限约束） | `dsh-plugin/lib/engine.js`（`redeliverAwaitingHuman`、`report`、`clearAwaitingRedelivery`；由 supervisor tick 对 `awaiting-human` 分支调用） | `dsh-plugin/tests/awaiting-human-redelivery.test.js` |

## 相关但不同类的主动通知

- `[DUTY]` 待办/阻断/待确认汇总经 `steerSession` 唤醒负责人；按每个 project owner 的 sessionId 独立维护 `DutyWakeLimiter`（≥60 秒间隔、滚动 1 小时 ≤12 次；Map 有界 LRU 512）。fresh 与 resend 共用同一 limiter 与 owner 级「上次成功投递 kind」：仅 `delivered===true` 才 record，被限速或送达失败不 `markSent`、条目保持待发由后续 sweep 重试；同一 tick 两者都有且尚无上次成功 kind 时优先 fresh，此后按上次成功 kind 交替优先（fresh↔resend），一方缺席时直接服务另一方并记录成功 kind（新出现的另一方下次优先）；多条 resend 按 duty 全序（priority → createdAt → id）跨 workspace 逐条尝试，每次成功投递占用该窗口唯一槽位并推进该条 `markSent`（attempts/ackDeadline）。因此持续 fresh 下 overdue resend 仍能在有限槽位内重试并最终升级，持续 resend 下 fresh 也不会被饿死；首选方被限速时本轮跳过、不绕过 limiter。限速/公平状态按 owner 存于有界 LRU（512）；若单个 tick 的不同活跃 owner 超过 512，被淘汰 owner 的限速与「上次成功 kind」状态会重置（当前单机部署假设远低于该规模）。（`dsh-plugin/lib/duty-wake.js` 的 `dutyWakerFor`/`deliverDutyGroups`；`engine.wakeDuty`）它是待办汇总/唤醒而不是节律提醒。
- 即时 P0/decision 报告走 `ReportDelivery` 即时投递与相应确认/审批闸门，不是节律提醒；等待人工的 P0 另按上表「P0 等待人工定期重投」做有上限的登记例外。
- peer 消息是 agent 主动调用，按三轨可唤醒离线/空闲负责人，不是周期提醒。
- 治理规则/指标/执行自检与 schedule 首拍主目标对齐都是事件驱动的 `agent.inject` 静默注入（不唤醒空闲），与在岗提醒（按连续忙碌时长每 5 分钟重复、steer 主动到达，已有执行体不停止）互补。
- **跨区临时会话结果/到期回传（非节律提醒）**：优先 `engine.steerSession`，已缺失/disposed 才回退宿主 `sessionController.prompt(queue)`；通道以真实接受回执为准，`ok:false` 或 `accepted:false` 一律判失败且不记 `delivered`（结果保留、由 supervisor tick 重试；到期通知保留 `noticeError` 重试）。来源项目负责人停机时插件来源通知一律抑制（`suppressed:true`），回退 `prompt` 也不得绕过。测试：`dsh-plugin/tests/temp-workspace-session.test.js`。

## 其他已登记的通知/注入（非提醒器）

- **验收通过一次性收尾 digest**：`engine.remindProjectStewardship` 在人类验收通过（`accept`）后调用一次 `report(..., "digest", ..., {forceThrottle:true, maintenanceReview:"post-acceptance"})`，走普通报告即时投递；非周期、不设确认闸门、不新增 duty；重复验收不重复发送。测试：`dsh-plugin/tests/w88-project-stewardship.test.js`、`w88-report-delivery-restore.test.js`。
- **schedule 定时唤醒首拍主目标自检**：`maybeInjectObjectiveAlignmentOnScheduleWake` 仅在在岗 Owner 根会话收到 `source.kind="schedule"` 的定时唤醒事件时，经 `agent.inject` 静默注入（`source.kind="plugin-objective-align"`，不唤醒空闲）；有项目 goal/northStars（含旧 northStar 派生）时发送，附运行中团队/分片进度与 reduce 提示。测试：`dsh-plugin/tests/night1-objective-alignment.test.js`、`b26-prestep-pull-reminders.test.js`。
- **routine digest 的 inject 通道**：`reportStarted`/`reportDispatch` 生成的开工/派活 digest 标 `routineDigest:true`；`engine.transportReport` 在宿主支持 `agent.inject` 且非 requiresAck 时只注入上下文不唤醒 Owner 新模型回合，否则走 steer（无 steer 时兼容 followup）。它仍走 `ReportDelivery` 队列，不是主动提醒。测试：`dsh-plugin/tests/batch0-peer-reported-fixes.test.js`。

## 在岗提醒硬口径

在岗提醒是用户明确批准的显式例外：连续忙碌每 5 分钟持续提醒，直到确认 `idle`。维护时不得改回「每段只提醒一次」或静默抑制：

- **执行层自办受限**：项目负责人可直接处理对话、负责人职责、一步轻量动作、无语义小修与安全/授权不清时的停问；需要独立交付或复核的执行工作（含生产/不可逆变更）一律拆解派工。对外 IM 单条例外只限用户本轮明确授权、收件方和内容确定的一条，单条授权不产生额外联系权，对本人通知仍按第 9 条；已明确收件方和内容的批量发送仍按执行工作派工，不再重复请示，也不得扩群或改文。用户说「直接改完发」「不用问」只免等待确认，不免拆解、派工和独立复核。
- **只看连续忙碌**：只认 supervisor 采样观测到的连续 `running` 时长，满 `supervisorBusyNudgeMs`（默认 5 分钟）触发首次提醒；不按工具调用次数、不按是否派工。
- **每 5 分钟重复（按连续忙碌进度，不按墙钟）**：首次提醒后，只要仍连续忙碌，就按成功送达时记录的连续忙碌进度（`lastRemindedBusyMs`）再累计满同一间隔（默认 5 分钟）重复提醒，不设总次数上限；正常 supervisor 节拍下表现为每 5 分钟一次，`unknown`/`unavailable` 盲区不计入该进度。已有 subagent、已有常驻团队或成功派工都不停止。同 tick 可给多名负责人各发一条（不是一轮 tick 全局限一条）；没有「达到 10 分钟就暂停/拦截工具」的硬门。
- **文案为强检查卡**：提醒卡先判是否形成需独立交付或复核的执行成果，或属于生产/不可逆变更；需要时按「拆解—构型—团队—复核」要求：拆成可独立验收的单元（`goal/doneWhen/boundary/items`）；按形状选 `single`、`batch(items)`、`teamId+workerLimit`、`plan→start(planId)` 或 `subagent`，简单交付至少交 `subagent`/`subagent_fork`，一步轻量动作不派工；查当前项目 active 团队、空闲 worker 与未终态任务，缺团队先 `cluster_team hire/resize` 或 subagent 下放；生产与独立复核分开；明确写出「即使已有 subagent 或常驻团队，仍自办交付工作就继续派」和「不要用连续读写替代应交付工作」；并写明「等待真人决策不等于停工：需要时写清问题、选项、建议、影响与所需时间；只挂起依赖该决定的分支，其他授权内可独立推进的工作照常派工/执行；不暂停整个任务、不轮询、不重复催问；仅剩该决定时才整体等待」。按需读 `reference/agent-scheduling.md`、`reference/mapreduce.md`，不强制每 5 分钟重读 SKILL。
- **成功才计数，id 同段递增**：经 `steerSession` 投递，`source.kind="plugin-project-owner-reminder"`；同一段 id 基底为 `plugin-project-owner-busy:<hash(sessionId:busySince)>`，同段后续提醒依次追加 `:<seq>`（`seq` 从 2 起）。只有 `delivered===true` 才 `markReminded`：`nudgeSeq++`、`lastRemindedBusyMs=当时 streakMs`、`nudgesToday++`；失败不计数，下一 tick 用同一 id 重试（文案按当前时长重算）。
- **只有确认 `idle` 才结束本段**：`idle` 清空 `busySince/streakMs/nudgeSeq/lastRemindedBusyMs`，允许新段重新计时并从首条 id 重新开始；当日累计保留。
- **跨日不清段**：跨 Asia/Shanghai 自然日只清当日 `busyMsToday`/`nudgesToday`，保留连续忙碌段与提醒进度（`state/busySince/streakMs/nudgeSeq/lastRemindedBusyMs`）；跨午夜同一段继续按进度节奏提醒。
- **未知不误算**：`unknown`/`unavailable` 不计时、不提醒、也不重置本段状态；恢复后从原已观测进度继续，不把观测盲区算成忙碌。
- **收件范围**：只发给名册中在岗 active primary 与未过期 active temp（去重）；停机、撤销、过期、worker、子代理不收。
- **无提醒周期 timer、无持久化、无开关、不拦截工具**：复用 supervisor tick，纯内存追踪；`controller.list` 单次 6 秒超时保护不是提醒周期 timer；不写 campaign/ledger/状态文件，不新增默认关闭开关，不持久化新状态，不靠重启后回放补发；用户明确选择「强提醒，不暂停执行工具」，不得拦截/暂停负责人工具。

## 上下文压缩后复习口径

- 仅对在岗 Owner 根会话，在 `compaction/end` 时发一条静默 `agent.inject`（`source.kind="plugin-compaction-skill-review"`），不唤醒模型、不打断其它角色。
- 文案先提醒：**重新理解管理方法论——项目负责人职责：定方向、派工协调、独立复核、核验收口，不亲自下沉批量工作**。
- 等待不阻塞：注入正文同时写明「等待真人决策不等于停工：可问，但只挂依赖分支，其余继续，不轮询」。
- 再提醒：后续做派工、验收、停手或真人关口判断前，先用 skill 工具加载 `agent-cluster`（或用 read 读取已安装的 `SKILL.md`）核对现行规则，不凭压缩摘要操作。
- 若当前 Owner 段的连续忙碌已满阈值且尚未确认 `idle`，在上述注入后追加同一张在岗检查卡（拆解—构型—团队—复核），防止压缩丢掉未处理提醒；追加不改变在岗提醒进度、不计送达、不产生新的提醒间隔，仍不唤醒、不 steer。
- 这不是「只说重读 SKILL」的单句提示，也不是主动叫醒；每次压缩结束只注入一条。
- **pre-step 拉取首次基线**：首次见到会话时以当前轮次 `turn/start` 为游标基线（旧轮次历史不回放，当前轮次尾部已出现的 schedule/compaction/end 等照常处理；无轮次标记时退回 `session.firstLifecycleSeq`（恢复前缀之后）或当前末尾），处理完后游标推进去重。测试：`dsh-plugin/tests/b26-prestep-pull-reminders.test.js`。

## 负责人执行下沉自检口径

- 触发保持为在岗 primary 根会话：30 分钟滚动窗口内 `bash`/`write`/`edit`/`apply_patch` ≥25 次且 0 次真实派工；`agent.inject` 静默注入、不改变权限/状态，60 分钟冷却。
- 真实派工只认成功回执：`subagent`/`subagent_fork`，`cluster_task start` 带 `items`/`teamId`/`planId`，`cluster_task plan` 带 `teamId`；`next`/`complete`、普通单件 `start`、失败/拒绝回执都不算。
- 文案与在岗提醒共用同一张强检查卡（先按执行成果边界判是否派工，再按拆解—构型—团队—复核）；只写可核查事实、行动建议，不写「只提醒不拦截」「确定性提醒」「不加开关」等机制自述，也不复述内部计数/冷却/触发实现。
- 它不替代每 5 分钟在岗提醒；同样不拦截/暂停工具，没有「满 10 分钟就暂停/拦截」硬门。

## 维护与变更检查单

- **改触发条件/阈值/冷却/上限**：改代码与可复现测试（假时钟/事件/送达回执），同步本手册与现行契约（`tool-schemas-v4.md` 的「值守提醒与复习细节」；涉及账本字段时同步 `ledger-events.md`；涉及运行细节时同步相应现行契约），在 `CHANGELOG.md` 的「未发布」记一条。若改变负责人可见行为，同步 `SKILL.md`/相关手册。
- **改文案**：改实现文案并调整断言；涉及项目负责人可见提示词时过 `check_skill_hygiene.js`，保持 SKILL 硬预算 ≤8700 bytes，不写工单号、日期、可见版本、发布/更新状态或内部路径等噪声；提示词改动须独立只读审阅。
- **改通道**：必须用测试证明实际走的是 `steer`、`inject`、宿主 `prompt(queue)`、`wakeIfInactive`、`followup` 还是 `route:"inbox"`；不得把主动提醒悄悄改成只入箱，也不能把入箱写成「会主动提醒」。通道变更同步本手册、契约与测试。
- **停用/移除机制**：先获得用户明确授权；同步删除或改写测试、契约、本手册与索引，在「未发布」说明。禁止无测试的「先静默停发」或「只计数不投递」；禁止未经授权增加人工开关或默认关闭。
- **新增机制/周期重投**：属于行为变化，先获用户拍板；复用既有 tick/事件，不新增提醒周期 timer；周期重投必须逐项登记为显式例外并说明上限与停止条件，不得泛化。在岗提醒已是登记的持续重复例外（每 5 分钟直到 `idle`），改其节奏或停止条件仍须用户拍板并逐项登记。至少补齐触发、收件范围、通道、送达/尝试计数、失败重试/idle 重置、冷却上限与防重复测试，并登记本手册、索引与变更记录。
- **常见回归检查项**：① 在岗提醒首次满 5 分钟提醒、之后按成功送达时记录的连续忙碌进度每再满 5 分钟重复（不按墙钟），已有 subagent/团队或成功派工不停止，跨日只清当日统计、不重置忙碌段与提醒进度（`nudgeSeq`/`lastRemindedBusyMs`），只有确认 `idle` 才结束段，无硬门/不拦截工具；② P0 等待人工重投是登记例外（默认 5 分钟、最多 3 次尝试，人类决策离开 `awaiting-human` 后清零），不得泛化或漏登；③ `agent.inject` 不唤醒空闲会话，不能写成主动到达/叫醒；④ `route:"inbox"` 不等于主动到达；⑤ 验收通过一次性收尾 digest、schedule 首拍目标对齐、routine digest 注入与 queueTimeout inbox 不得漏登或误写成周期提醒；⑥ 压缩后复习在段忙碌已满阈值且未 `idle` 时追加强检查卡且不改变提醒进度；执行下沉自检只认成功派工回执，与在岗提醒共用同一张检查卡；⑦ 50 分钟提醒只认独立分支真实进展指纹（不认自动进度/updatedAt/提醒自身），每 episode 最多 2 次成功送达、间隔≥60 分钟，失败不计数同 id 退避，整项等待/停机/无目标/12 分钟空闲场景不触发；12 分钟空闲提醒对整项等待不触发，文案不含「决定继续派工推进、明确 paused 还是 stop」；⑧ 只有开放问题 `deferredTargets` 明确关联的工作池条目才算人工等待，技术失败 blocked（含 blockedAt）不得排除 12 分钟空闲提醒；真实 `teamAssign(planningHostTaskId)` 写 `assignment.taskId`、真实 claim 写 campaign 团队/交办关联，Leader 汇报/交办状态须刷新指纹；首次工作池通知未过准入不得投递或记冷却；提示词/提醒须保留「问答与沉默不等于签字；high_risk/project_final/不可逆仍须用户本轮明示」。
- **需要用户拍板**：改变默认行为、收件范围、通道或是否主动到达；停用/删除提醒；降低触达、缩短冷却/放宽上限或新增周期重投；新增或移除开关；任何涉及审批/验收/授权边界的改动。
- **需要独立对抗审核**：提示词/SKILL/手册改动；触达链路、送达/尝试计数、wake/followup 行为、幂等/去重、静默抑制、冷却、重复节奏（含在岗提醒每 5 分钟重复与压缩后追加）或跨日逻辑改动；新增或停用提醒机制。审核者须独立于实现者，专门尝试证明「提醒没到达却计数」「静默停发」「重复刷屏」「新增 timer/暗开关」「跨日误清段」「把 inject/inbox 当主动到达」。

## 如何审查

1. **触发与收件范围**：确认只读声明的事实（时间、状态、事件）与名册/路由，核对 primary/temp、停机/过期、子会话、Leader/上级等边界；空闲未收口提醒核对计时起点是否为「无活动节点/未 driving」而非 Owner 空闲时长，以及到期 Owner running 时是否跳过；不靠记忆补条款。
2. **通道与到达**：在代码与测试中确认实际通道；主动到达只能是 `steer`/宿主 `prompt`/`wakeIfInactive`/`followup`；`inject` 是静默下一拍注入、不唤醒空闲；`inbox` 只证明落库，不能证明到达。
3. **送达、尝试与计数**：逐机制核对是「成功送达才计数」还是「记录重投尝试」；失败是否不计数、下一轮是否同 id 重试或按机制直接停止；上限是成功数还是尝试数；冷却是否按机制刷新。不要假定所有机制统一重试。宿主 `sessionController.prompt` 的 `ok:false` 与 `accepted:false` 都必须判为未送达/拒绝，不能只查其一。
4. **防重复与周期**：确认达到上限/冷却后不再发送（在岗提醒按登记节奏每 5 分钟重复直到 `idle`，不设总次数上限）；在岗提醒确认同段首条 id 无后缀、后续带 `:<seq>`、同 tick 可给多人各发一条；已有 subagent/常驻团队或成功派工不停止；只有已登记的安全/人工等待类与在岗提醒才有周期重投/重复，且逐项登记。
5. **跨日、未知与重置**：确认在岗提醒跨 Asia/Shanghai 日只清当日统计、保留连续忙碌段与提醒进度（`nudgeSeq`/`lastRemindedBusyMs`）；`unknown`/`unavailable`/采样失败不计时、不提醒、不重置，也不计入或推进连续忙碌提醒进度；只有确认 `idle` 结束段；其他机制的重置/清零（如离开 `awaiting-human` 清零重投计数）按对应测试验证。
6. **副作用**：确认未新增提醒周期 timer（`controller.list` 6 秒单次超时不算）、未新增默认关闭开关、未借提醒写任务业务状态；只允许本手册登记的投递/冷却/审计记录。
7. **文档与测试闭环**：确认测试能防「删掉投递只剩计数」「在岗提醒改回每段只一次或静默抑制」「跨日清段」「静默入箱」「inject 误当主动到达」；契约、本手册、索引、变更记录与用户可见 SKILL/手册同步；提示词改动已过卫生检查与字节预算。
8. **权限与授权**：确认提醒仍未代签、未放行审批/验收/续额，未扩大任何 agent 权限。
