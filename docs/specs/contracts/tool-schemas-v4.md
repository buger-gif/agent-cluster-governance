# 工具契约 v4 — 公开任务、团队与协作工具（0045）

> 本契约是现行公开工具契约；公开面只有 `cluster_task`/`cluster_team`/`cluster_user_action`/`cluster_peers`/`cluster_peer_send`，其它历史工具名不再可调用。

- 状态：**现行公开工具契约；对应唯一终局规格 [0045](../active/0045-native-project-workbench.md)（F1–F12，未验收）。**
- 权威关系：任务主链路与终局验收到 [0045](../active/0045-native-project-workbench.md)；角色工具面/上下文与 Owner 配套已并入 0045 §7.1/§8.1；历史规格未随公开快照导出。历史变更见 CHANGELOG；本契约是现行公开工具面唯一权威。

## 0. 唯一公开工具面

Agent 可见的 `cluster_*` 公开面只保留五个工具：

| 工具 | 谁可用 | 职责 |
| --- | --- | --- |
| `cluster_task` | 项目负责人、常驻 Leader、reduce 等按真实角色裁剪的执行者（动作按角色与范围限权） | 工作任务闭环：`plan/start/list/view/next/complete/report/stop/resume` |
| `cluster_team` | **仅项目负责人** | 常驻团队生命周期：`hire/list/resize/fire` |
| `cluster_user_action` | **仅项目负责人** | 理解用户本轮意图后提交人工裁决/任务控制；引擎核验当前回合真人消息并记录 `intent` 与消息 id |
| `cluster_peers` | 受限 active peer 目录与本人收件（按 `exec.agent` 真实身份鉴权） | 可联系范围内的窄协作目录（同工作区 active peer；项目负责人另见他区在岗项目负责人）、直发/抄送收件箱只读抽检（`action=directory` 缺省，或 `action=inbox`） |
| `cluster_peer_send` | 受限点对点发送（按 `exec.agent` 真实身份鉴权） | 同工作区 active peer 之间，或跨区项目负责人↔项目负责人，发协调/取证信息；supervisor 无目录，目标 `leadId` 来自监督任务输入 |

约束：

- 只存在这五个公开工具；其他管理工具、独立团队报告工具与旧斜杠命令均不在注册面。团队终局报告统一走 `cluster_task action=report`（内部经 team-report 实现，`cluster_team_report` 未注册为独立工具）。
- 公开 schema 只描述目标、完成标准、边界与工作项；构型由传入字段推导，Agent 不选择内部构型或拓扑。`model`（`"provider/model"` 字符串）仅用于显式指定普通执行或团队模型，不作内部拓扑参数；手册、账本等内部概念不作为入参。
- 幂等键、revision、领取租约、inputHash、outputDir 等均由插件内部生成、校验和持久化，Agent 不填写；它们不属于公开输入字段。
- 身份唯一来源是宿主提供的 `exec.agent`；参数不能自述 sessionId、owner、团队归属或角色。越权、跨区和越界写一律结构化拒绝，不静默降级成别的动作。
- 宿主原生能力（如 `schedule_*`、`subagent`）不由本文件定义；本文件只约束 `cluster_*` 公开面。

## 1. 角色与工作区

| 角色 | 插件动作 |
| --- | --- |
| 项目负责人 | `cluster_task` 的 `plan/start/list/view/report/stop/resume`（窄 schema）、`cluster_team`（`hire/list/resize/fire`）、`cluster_user_action`、`cluster_peers`、`cluster_peer_send`；原生工具含基础读写/检索、`subagent`、`subagent_fork`、`plugin_manager`（仅本插件 `set_plugin`/`list_*`，受控 guard）、`schedule_create/edit/list/view`、`skill`、`job_output/job_kill/job_list`、`todo_write`、`read_image`、`list_agents`、`send_message`（限本人子代理树）、`session_send/list`、`workspace_list`、`present`、`web_fetch/search` 等；以 `lib/role-tool-profile.js` 的 `MANAGED_ROLE_ALLOW_CANDIDATES.projectOwner` 为唯一权威 |
| 常驻 Leader | `cluster_task` 的 `list/view/next/complete/report` 与仅限本人活动 claim 的 `stop`；`cluster_peers`、`cluster_peer_send` |
| 受管 lead 节点 | 一次性 campaign `teamRole:"lead"` 节点：`cluster_task` 的 `list/view/report`；不领池、不收口、不 `stop` 任务，工作由自己用原生 `subagent` 组织成员完成；`cluster_peers`、`cluster_peer_send` |
| 一次性 worker | 不调用 `cluster_task` 管理动作；只按交办输入与显式 `writeScope` 执行 |
| verifier | 不持 `cluster_task`（不能 `view/report`）：只持 `bash/read/grep/glob` 4 件只读工具（沙箱 `read-only`），复核结论只写最终回复唯一一个 `json` 代码块；不写、不生产、不自签 |
| reduce | `list/view/report`：只读输入并提交整合证据/汇报，不领池/交割；只写新的 reduce 输出 |
| supervisor | `list/view/report` 与 `cluster_peer_send`：只读、异常升级；不生产、不代验收、不陪聊 |
| auditor | `list/view/report`：账本只读；不写、不代签 |

> supervisor/auditor 保留 `list/view/report`；各角色动作集以 `lib/role-rules.js` 的 `ROLE_RULES` 为唯一权威，工具可见性另受 `lib/role-tool-profile.js` 与 `lib/role-surface.js` 白名单约束。

- 工作区默认取调用者的本地工作区；所有团队、执行者、复核者与证据都限定在该项目工作区。
- **非负责人执行与复核模型**：普通执行节点、`subagent` 与池复核默认模型为 `deepseek-official/deepseek-v4.1-flash`（Kimi 系不作为非负责人自动执行/复核模型候选；负责人本人会话模型由人类选择，不受此限）。`r2/r3` 异模型 family 独立验收默认在非 Kimi 候选池中选择；显式声明 `independentFamily:true` 且候选不足时仍 fail-closed，自动默认口径下若排除 Kimi 后不足两个可用 family，自动降级为独立执行上下文并记录原因。
- **Owner 原生子代理（核查/工作）**：Owner 直接派出的原生 `subagent` 统一按 `ownerSubagentWork` 画像：沙箱为 `workspace-write`（不改写 `approval` 为 `never`，保留会话默认审批策略；历史残留 `read-only` 在下一拍自动拉回 `workspace-write`），工具白名单为常规干活工具集（不暴露 `subagent_fork`/`plugin_manager` 等治理旁路；以 `lib/role-tool-profile.js` 的 `ownerSubagentWork` 为唯一权威），并覆盖 `subagent:identity` context 说明权责；调用期 guard 继续兜底。
- **团队 assignment 的 `view`/`stop` 与联动释放**：`view` 的 `taskId` 支持传 `asg_` 前缀 assignmentId，返回结构化 `{assignmentId, teamId, state, stopReason, closeout, evidence, ...}`；`stop` 的 `taskId` 传 assignmentId（或本区 assignment）结束 running assignment（合法终态 `state:"failed"`, `stopReason:"assignment_cancelled"`）释放 `team_busy` 并通知 Leader 不要再对旧 taskId `next`。`stop` 取消 campaign/工作池时自动联动关闭 `assignment.taskId` 指向它的 running assignment。`view(teamId)` 与 assignment 查看对常驻 Leader 均限本队。
- 跨区只允许两种路径：跨区 项目负责人 之间经 `cluster_peer_send` 协调（`cluster_peers` 目录让项目负责人可见他区在岗项目负责人）；目标区确无 项目负责人 且必须在当地完成时，项目负责人 用 `cluster_task action=start` 显式传 `workspaceId` 及 `objective/reason/expiresAt/sponsor`（可选 `writeScope`）创建限时单次特殊临时会话，默认只读、到期停止、结果回传来源 项目负责人（优先 `engine.steerSession`，缺失/disposed 才回退 `sessionController.prompt(queue)`；回执以真实接受为准，`ok:false`/`accepted:false` 判失败不记送达并由后续 tick 重试；来源负责人停机时插件来源通知一律抑制，回退通道不得绕过）。目标区已有项目负责人时拒绝并指回 `cluster_peer_send`。
- `cluster_team` 不接收 `cwd/workspaceId`；归属只从调用者真实会话的工作区派生。

## 2. `cluster_task`

`action` 枚举：`plan | start | list | view | next | complete | report | stop | resume`（缺省 `start`；枚举由 `TASK_ACTIONS` 生成）。

| action | 项目负责人 | 常驻 Leader | 最小输入与用途 |
| --- | --- | --- | --- |
| `plan` | ✓ | — | `goal/doneWhen/boundary/teamId`：把项目规划作为有界交付交给项目内规划团队，交付 `WorkPlan` |
| `start` | ✓ | — | `goal/doneWhen/boundary` 或已登记 `planId`；可选 `teamId`、`items`、`schedule`、`gates`、跨区临时会话字段 |
| `list` | ✓ | ✓ | 当前工作区的工作卡；可选只读 `status` 按状态过滤；Leader 只见本队可领/已领工作 |
| `view` | ✓ | ✓ | 传 `taskId` 看任务卡；或只传 `teamId`（不带 `taskId`）看指定团队紧凑状态与团队汇报（常驻 Leader 限本队） |
| `next` | — | ✓ | 可选 `taskId`、`itemId`；原子领取下一项；已有活动 claim 时回当前 claim 或明确冲突 |
| `complete` | — | ✓ | `claimId`、`result=delivered\|blocked\|released`、`evidence`；交付后进入独立复核 |
| `report` | ✓ | ✓ | 常驻 Leader 的 `kind/text` + 完成报告必填的 `evidence`，或项目负责人提交项目指标；仅本项目在岗 primary 项目负责人可提交项目卡 `northStars`（兼容旧 `northStar` 单值）/`funnel`（首次创建或局部合并） |
| `stop` | ✓ | 仅本人 claim | `taskId/claimId + reason`；保留断点，不写成验收通过 |
| `resume` | ✓ | — | `taskId`（可选附 `reason` 说明，当前只读取 `taskId`）：恢复本工作区 `paused` 或非审批类 `blocked` 任务（真人审批/待人类决策关口不可绕过） |

### 2.1 `start` 与规划

- 不带 `items/schedule/gates` 是单件；给 `items` 是批量工作池；给 `schedule` 是持续值守；给 `gates` 是真人关口。Agent 只传字段，不传额外构型选择参数。
- `items` 是非空字符串数组（每项是一个可独立领取的工作目标），不能为空数组伪装单件；有 `items` 即建原生工作池，`next` 逐项原子领取，`complete` 逐项收口。不带 `teamId` 的 `items` 批次在创建前先查当前工作区 `status=active` 且匹配该工作区的常驻团队：没有 active 常驻团队时返回 422 `TASK_POOL_NO_CLAIMANT`（`field=items`），不创建任务、不留无人可领的死池；有 active 团队时正常建池，并从其中选 1 个团队（running 交办数最少，并列取 id 字典序最小）由插件通知其 Leader 用 `next` 领取，回执带 `poolDispatch`（`notifiedTeamId/leaderSessionId/delivered/itemCount/at`，未确认送达时带 `error`）；通知失败不撤销已建工作池，`nextAction` 提示人工提醒 Leader 用 `next`。`teamId + items` 仍按未接线组合 422 拒绝（`TASK_TEAM_CONFIG_UNWIRED`）。
- `teamId` 表示向本工作区现有活跃常驻团队交办单件（交办合并到 `start`，不是创建团队）；`teamId` 交办只接 `boundary.workerLimit`，传 `boundary.writeScope`/`maxTokens`/`deadlineAt` 会 422 拒绝（`TEAM_BOUNDARY_UNENFORCEABLE`）；不能与 `items`/批量、`schedule`、`gates` 或 `planId` 同用，这些组合会结构化拒绝；`teamId` 可配可选 `model`（`"provider/model"`）指定本轮团队默认成员模型（覆盖 `hire` 时的团队默认 `model`；未传则用 `team.model` 或团队默认），`schedule + model` 仍 422 拒绝并提示去掉 `model`。`plan` 也得有 `teamId`，同样只接 `workerLimit` 边界。团队汇报（`cluster_task action=view` 读取路径）仅招聘该团队的 sponsor 项目负责人会话可读，其他角色即使传 `teamId` 也拿不到。`teamId` 交办的 Leader `kind=completed` 报告与终态回执不等于 `verified` 或真人 `accepted`，不进入工作池的独立复核生命周期；需要逐项独立复核请使用 `items` 工作池或 `planId` 工作池。
- `planId` 表示启用规划团队已交付并由插件登记的 `WorkPlan`；它与 `goal/doneWhen/boundary/teamId/items/schedule/gates` 互斥。规划团队交付 `WorkPlan` 后，由项目负责人用 `start(planId)` 启用，不逐项手改。
- **`boundary.permission`（仅不带 `teamId` 的普通单件 `start`）**：可选 `readonly` / `workspace` / `full`；未传时保持默认（有 `writeScope` 为 `workspace`/`S2`/`partitioned`，否则 `readonly`/`S1`/`readOnly`）。`readonly` 与非空 `writeScope` 同传 422。`permission:"full"` 映射 `stage:"S3"`、宿主预设 `danger-full-access`（可同传 `writeScope`，写工具 guard 仍生效，用于确需 `ps` 等进程查询或外网的执行器；`permission:"full"` 必须过 planner `S3/S4` 校验）。`teamId`（`TEAM_BOUNDARY_UNENFORCEABLE`）、`items`/batch、`schedule`/watch 传 `permission` 一律 422，不假接。
- **节点审批固定 `never`（防 `approval/asked` 无人值守挂死）**：`prepareNodePermission` 在 `permissionPresets.set` 写入预设后立即写入 `approval/policy = never` 并回读确认（宿主 `workspace-write` 预设默认把 approval 重置为 `ask`）；回读非 `never` 则按权限失败 fail-closed 停止子会话，不投递任务。因此节点内带 `sandbox_permissions` 的提权重试会被确定性自动拒绝，不会挂起等待人类。
- `boundary` 只含 `writeScope`、`maxTokens`、`deadlineAt`、`workerLimit`、`permission`：`writeScope` 为工作区内路径或路径数组（省略即只读）；`workerLimit` 仅在批量或向现有团队交办（含 `plan`）时可用，取 0..64（0 表示本轮仅 Leader 本人执行，团队长期 `maxWorkers` 为 1..64 的**结构安全上限**；带 teamId 时不得超过该队 `maxWorkers`）。`deadlineAt` 折算活动墙钟硬预算（到点硬停）。`teamId` 交办（含 `plan`）当前只有 `workerLimit` 能真实执行，传 `writeScope/maxTokens/deadlineAt/permission` 会被拒绝，不靠提示词自觉。
- **token 预算双轨**：普通单件的 token 预算上限为软告警继续运行；批量工作池的 token 预算上限为硬边界（领取要求可计量，超限交付拒绝、可交 blocked 保留断点）。
- **批池共享写域根与自动领取通知**：`items` 工作池共享的 `boundary.writeScope` 视为授权根目录而非独占分区，不触发 planner `writeScope 冲突`（unit 写域 guard 范围仍保留，各 item 另有隔离 `outputDir`）。建池首次仍由 `poolDispatch`（`notifyPoolLeaderForBatch`）通知 1 个团队 Leader（通知正文已修正为明确要求 `next` 携带池 `taskId`，修原先未给 taskId 导致 Leader next 422 空转）；supervisor 周期巡检只对可领取的池（campaign 为 `planned`/`running` 且无待批 `high_risk` 关口，排除 `paused`/`awaiting-human`/`blocked`/`cancelled`/`deferred`/终态）且仍有 `open` item、本区有空闲团队时，在上次成功通知满 30 分钟（或上次未送达）后通过同一方法补叫一次。`prompt` 回执统一按真实接受判定：`ok:false`、`accepted:false` 或 `delivered:false` 任一出现都算未送达，记 `delivered:false`+`error` 并按失败 5 分钟退避；只有确认接受才记 `delivered:true` 并进入 30 分钟冷却。
- **常规 digest 静默注入与 DUTY 边界**：`reportStarted`/`reportDispatch` 标记 `routineDigest:true`，`transportReport` 在宿主 `agent.inject` 可用时调用 `inject`（内部 `send(next-step, wake=false)`，只进上下文不唤醒新模型回合），无 `inject` 时回退 steer；终态完成/异常汇报仍即时投递。`p0.unacked` duty 策略 ack 后，DUTY 对同 campaign `campaign.blocked`/`node.failed` 的折叠改按 `campaign.reports` 中真人未签 `kind==="p0"` 判断。`team_list` 默认返回紧凑 `teams` 摘要对象数组（不含内嵌 assignment 报告正文）。窄 `cluster_task` schema 的 `action` 描述按各角色实际 enum 生成。`northStars` 每项（兼容旧单值 `northStar`）支持 `{label,value}` 对象、JSON 对象字符串或纯字符串（数字字符串按 value，文本字符串作 label）。插件初始化/更新时 `plugin_disposed`/`instance_not_ready` 错误回执的下一步提示 5–10 秒后用相同 evidence 重试。
- **信封失败自动重试与团队收口/停止细节**：`failureCode=envelope_invalid` 的节点（unit/verify 等）不再进入 `awaiting-human`，由 `finalizeEvaluated` 自动原地重试每节点最多 2 次（并发过期评估幂等忽略）；耗尽后以 `envelope_gate` 终态 `blocked` 停批并 `notify:false`（不发新 P0 报告、不产生真人审批关口）。团队 `team_report` 补催之后再次提交的 `kind=progress`（带非空 summary 与 evidence）视作 Leader 确认的终局结论收口（补催前 progress 不追溯升格），`completed` 文案明确指交办闭环（0 包/无漏洞收尾同样适用）。`cluster_task stop` 传 assignmentId 的返回符合窄 schema 通用 `output.schema`（`config/mode` 为 null、`owner` 为对象或 null），并在结束 assignment 时尽力以 Leader 祖先权限调用 `subagents.interrupt` 叫停该队仍在跑的原生成员（返回 `interruptedMembers` 计数，服务异常不影响停止落盘）。`cluster_team list` 默认 `text` 与 `teams` 均只给紧凑摘要（`teams` 不内嵌 `assignments` 数组）；`list` 传 `teamId` 保留单队完整详情。
- **值守提醒与复习细节**：`watch` 定时唤醒 prompt 中 `goal` 最多传 2000 字、`doneWhen` 最多传 1200 字，发生截断时行尾带显式 `截断警告` 并要求先 `view` 回读完整文本；对已处于终态的 `watch` 调 `stop` 若宿主定时任务已成功删除，直接返回 `ok:true`（说明终态无需再次取消、定时任务已删），不再对 `completed` 撞 `cancel` 报 409。`notifyIdleUnfinishedOwners` 在 supervisor tick 中对仍 `running`、非整项只剩等待真人、无任何 running/queued 节点且引擎未 driving 的状态持续 12 分钟的任务触发断档提醒（计时从首次观测到该无活动节点状态起；到期时若 Owner 仍在 running 则跳过不打断，Owner 非 running 才经 `steerSession({wakeIfInactive:true})` 唤醒：已加载 idle 负责人走 `agent.steer`（无 steer 时兼容 followup），仅缺失/disposed 才交宿主 `sessionController.prompt(queue)` 叫起；每任务最多 2 次确认送达、失败/拒绝不计数，每次尝试刷新 30 分钟冷却；纯内存 Map 不落新状态）。`nudgeStaleProjectOwner` 改为仅当存在独立分支且该分支真实进展指纹 50 分钟不变时主动 `steerSession` 给在岗负责人（`source.kind="plugin-owner-progress-nudge"`，id `owner-progress-nudge:<campaignId>:<第N次送达>`），每 episode 最多 2 次成功送达、间隔≥60 分钟，仅 `delivered===true` 才计数并写 `campaign.project_owner.nudged` 与 `projectOwnerNudgeAt`，失败不计数且 30 分钟后同 id 重试，真实进展/离开 running/整项等待/无目标/停机/12 分钟空闲场景重置或跳过；真实进展只认独立分支节点/attempt、单元/工作池、团队交办/Leader 主动汇报与角色主动 report，不认 `updatedAt`/`lastProgressAt`/自动进度报告/提醒自身；不再写 inbox digest。`[DUTY]` 每行末尾附一句话原因/提示与 `view` 指引（保留原前缀）；`awaiting-human` 提示说明仅依赖该决定的分支等待、其余继续；footer 明确等待不等于停工，并写明「问答与沉默不等于签字；high_risk/project_final/不可逆仍须用户本轮明示」。`compaction/end` 会话事件对在岗 Owner 根会话发一次静默 `inject` 复习提醒（不唤醒模型）：先提醒重新理解管理方法论与项目负责人职责（定方向、派工协调、独立复核、核验收口，不亲自下沉批量工作），并写明等待真人决策不阻塞（可问但只挂依赖分支，其余继续，不轮询），再提醒后续做派工、验收、停手或真人关口判断前先用 skill 工具加载 `agent-cluster` 或用 read 读取已安装的 `SKILL.md` 核对现行规则，不凭压缩摘要操作；若该 Owner 当前连续忙碌段已满 `supervisorBusyNudgeMs` 且尚未确认 `idle`，同一注入正文追加同一张在岗检查卡（拆解—构型—团队—复核），防止压缩丢掉未处理提醒，追加不改变提醒进度、不计送达、不新增推送。在岗提醒按 supervisor 采样观测到的连续 `running` 忙碌时长计：满 `supervisorBusyNudgeMs`（默认 5 分钟）首次提醒；之后按成功送达时记录的连续忙碌进度（`lastRemindedBusyMs`）再累计满同一间隔重复，只要仍连续忙碌（已有 subagent、已有常驻团队或成功派工都不停止；正常节拍下表现为每 5 分钟一次；`unknown`/`unavailable` 盲区不计入该进度），直到确认 `idle` 才结束本段；同 tick 可给多名负责人各发一条。提醒经 `steerSession` 以 `source.kind="plugin-project-owner-reminder"` 投递，仅 `delivered===true` 才 `markReminded`、`nudgesToday++` 并推进 `nudgeSeq`/`lastRemindedBusyMs`；失败不计数、下一 tick 用同一 id 重试。id 首条为 `plugin-project-owner-busy:<hash(sessionId:busySince)>`，同段后续依次为 `...:<seq>`（`seq` 从 2 起）。跨 Asia/Shanghai 自然日只清当日 `busyMsToday`/`nudgesToday`，保留连续忙碌段与提醒进度；`unknown`/`unavailable` 不计时、不提醒、不重置。提醒文案是同一张强检查卡（拆解—构型—团队—复核）：拆成可独立验收单元（`goal/doneWhen/boundary/items`），按形状选 `single`、`batch(items)`、`teamId+workerLimit`、`plan→start(planId)` 或 `subagent`，简单交付至少交 `subagent`/`subagent_fork`，一步轻量动作不派工；查 active 团队、空闲 worker 与未终态任务，缺团队先 `cluster_team hire/resize` 或 subagent 下放；生产与独立复核分开；明确写出「即使已有 subagent 或常驻团队，仍自办交付工作就继续派」和「不要用连续读写替代应交付工作」；并写明等待真人决策不等于停工、只挂依赖分支、其余照常派工/执行、不暂停整任务、不轮询、不重复催问，以及问答/沉默不等于签字，high_risk/project_final/不可逆仍须用户本轮明示。项目负责人可直接处理对话、负责人职责、一步轻量动作、无语义小修和安全/授权不清时的停问；需独立交付或复核的执行工作、生产/不可逆变更一律拆解派工。对外 IM 单条例外只限用户本轮明确授权、收件方和内容确定的一条，单条授权不产生额外联系权，对本人通知按第 9 条；已明确收件方和内容的批量发送仍按执行工作派工、不再重复请示，也不得扩群或改文；按需读 `reference/agent-scheduling.md`、`reference/mapreduce.md`，不强制每 5 分钟重读 SKILL。不新增提醒周期 timer、不新增默认关闭开关、不新增持久化状态、不拦截/暂停负责人工具。等待人工的 P0 另有有上限的定期重投登记例外（默认每 5 分钟、最多 3 次尝试并按尝试计数，离开 `awaiting-human` 后清零）。首次工作池通知与补叫共用 `queueAdmissionBlock`：pending high_risk/非活动态不投递、不写 dispatch/账本、不记冷却；真实 Leader claim 写 `campaign.teamIds`/`teamAssignmentIds`，plan/teamAssign 写 `assignment.taskId`，50 分钟指纹据此纳入团队汇报与交办状态；工作池条目只有被开放问题 `deferredTargets` 明确关联时才按等待闭包处理，技术失败 `blocked`/`blockedAt` 不算人工等待、12 分钟空闲提醒照常触发。完整提醒矩阵与维护口径见 [提醒与催办机制维护](../../implementation/runbooks/reminder-mechanisms.md)。
- **团队 completed 汇报与 `at` 唤醒补充**：当 Leader 在 assignment 仍 `running` 时提交 `kind=completed` 报告，插件即将核对并单独发正式终态回执，此时报告原文优先用宿主 `agent.inject` 静默投递给 sponsor 上下文（不立即 steer 唤醒模型回合，避免与几秒内到达的终态回执形成两份相近消息的重复唤醒；宿主不支持 `inject` 时回退 `steerSession`）。`progress`/`blocked` 汇报投递通道不变。`watch` 的定时 `timing.kind === "at"` 时提醒尾注明确允许按 goal/执行书到点启动既定新批次（不算重复交办），其它周期定时保留原防重复尾注。
- **Owner 原生临时工作子代理**：Owner 直接调宿主 `subagent` 工具派生（非 runner campaign 节点）的子会话统一使用 `ownerSubagentWork` 工作画像：沙箱默认 `workspace-write`（不改写 `approval` 为 `never`，保留会话默认审批策略；`read-only` 等残留沙箱会在下一拍自动拉回 `workspace-write`），工具白名单为常规干活工具（`bash/read/write/edit/apply_patch` 等加 `todo_write/job_*/skill/read_image`）与通信取证工具（`send_message/list_agents/web_fetch/web_search`），**不包含** `cluster_*` 集群治理工具、`plugin_manager` 等宿主管理工具与 `subagent/subagent_fork` 嵌套分派工具。中文身份段说明可读写工作区、不代真人审批、不对外发布。runner 派生的正式 campaign 节点与只读 verifier 仍由 runner 按节点权限自管（verifier 保持只读沙箱），且子代理交付物不自动视为集群治理独立验收通过。
- **治理可用性与防误杀五项补充**：① `validateEvidenceProvenance` 对合法相对路径但不在 `writeScope`/`manifest`/只读根内的证据引用改记入返回 `warnings`（`outside_write_scope`），不再加入 `problems` 阻断终态；跨 attempt 伪造、`superseded_attempt`、`hash_mismatch`、非法路径仍硬阻断。`workQueueComplete` 对 `changedFiles` 的 `outside_write_scope` 写域拦截保持不变。② `cluster_task` 增加 `action=resume`（`TASK_ACTIONS` 与负责人 `ROLE_RULES` 均含 `resume`，窄 schema 白名单 `taskId/reason`）：仅本工作区 `paused` 或非审批类 `blocked` 可调 `engine.resume`；`awaiting-human`、存在 `pending` 审批或阻断类别 `awaiting_human` 返回 403 `RESUME_HUMAN_GATE_FORBIDDEN`；跨工作区 403 `TASK_WORKSPACE_FORBIDDEN`；其它状态 409 `RESUME_STATE_UNSUPPORTED`。③ 叶节点超时催办 `idleReminder` 每个 attempt 最多 2 个窗口后停止重排定时器，文案改为允许上级确认卡死后按规则取消/重试，不再写「不要中止」。④ 负责人白名单恢复 `plugin_manager` 但安装窄 guard `createOwnerPluginManagerGuard`：仅允许 `set_plugin` 且 `target` 为 `include:dsh-agent-cluster` 或 `dsh-agent-cluster` 且显式 `enabled:boolean`，或只读 `list_plugins`/`list_bundles`；其它动作/target 报 `OWNER_PLUGIN_MANAGER_SCOPE_DENIED`。⑤ Owner 工具白名单归还 `subagent_fork` 与 `schedule_create/edit/list/view`，并从 `EMERGENCY_DENY_BY_PROFILE.projectOwner` 移除，同步取消 `tool:schedule` 提示段遮蔽。
- **peer 收件箱可查（默认投递以“peer 三轨投递与 4000 字正文”为准）**：`cluster_peer_send` 接收可选 `wake`；默认（不传 `wake`）且 `needsReply` 不为 `true` 的 `notice`/`receipt`/`handoff` 走宿主 `agent.followup`（`followup_queue`，空闲唤醒、忙时排下一回合；`handoff` 只读证据交接同样排队唤醒），`kind=ask`/`needsReply=true`/显式 `wake:true` 走 `steer`（`steer_wake`），不是全部默认走 `steerSession`。仅 `notice`/`receipt` 且 `needsReply` 不为 `true` 可显式传 `wake:false` 做纯背景归档；`ask`/`handoff`/`needsReply=true` 传 `wake:false` 报 400：只写 journal 与收件箱、`deliveryMode` 记 `inbox_only`（`ok:true/delivered:true/deliveryState:delivered`），不 `steer` 也不向空闲会话 `inject`，回执文案明确写明未唤醒。`cluster_peers action=inbox`（内部实现名 `cluster_peer_inbox`，非公开工具）从「仅 CC」扩展为「直发给本 leadId（当前 active leadId）或本 sessionId + CC 含本 sessionId」，条目新增 `via`（`direct|cc`）、`wake`、`deliveryMode`，与原有 `seq/at/deliveryState` 一并返回（仍不暴露 sessionId 列表；其它 lead 的直发消息严格不可见）。插件完整注销再重注册的窗口内工具可能短暂 `unknown tool`；更新时优先使用温和的 `set_plugin` reconcile，避免全插件注销窗口。
- **peer 三轨投递与 4000 字正文**：`cluster_peer_send` 的 `PEER_TEXT_MAX` 对齐 `session_send` 调整为 **4000** 字；超长报 `peer_invalid_args`(400) 并返回结构化 `currentLength/limit/excessLength` 与 `fixHints` 精简建议（文案同时写明当前实际字数与超出字数）。投递分轨改为三档（仍无新开关，由 `kind`/`needsReply`/`wake` 决定）：① 默认（不传 `wake`）下 `kind=ask` 或 `needsReply=true` 走 `steer` 即时送达（`steer_wake`）；② 默认（不传 `wake`）且 `needsReply` 不为 `true` 的 `notice`/`receipt`/`handoff` 走宿主 **`agent.followup`**（内部为 `send(next-turn, wakeup=true)`：接收方空闲立即唤醒新回合、正忙则排入下一回合不插当前 `next-step` 打断，返回 `deliveryMode:"followup_queue"`；`handoff` 只读证据交接同样排队唤醒；目标无 `followup` 或停机时回退 `steerSession`）——同时解决「空闲 inject 黑洞」与「steer 插话打断上下文重注入」两类问题；③ 显式 `wake:true` 强制 `steer` 立即插话；仅 `notice`/`receipt` 且 `needsReply` 不为 `true` 可显式 `wake:false` 进入纯 `inbox_only` 不唤醒且 inbox 可查，`ask`/`handoff`/`needsReply=true` 传 `wake:false` 报 400。注：分轨由 `followup` 原生保证无队列黑洞，若使用方需彻底静音归档可显式 `wake:false`。
- **终局报告显式放弃残留成员分片**：`cluster_task action=report`（内部经 team-report 实现）新增可选 `abandonPendingMembers`（boolean，仅允许 `kind=completed`；非 boolean 或与 progress/blocked 同用报 422）。不传时保持原有 `members_running` 有界追等不变。传 `true` 时，journal 记录与 `noteTeamFinalReportReceived` closeout 带 `abandonPendingMembers:true`；watcher 在追等循环顶部发现该标记且已有合格终局报告时，立即复用成员中断逻辑叫停本队 running 成员 subagent（`_interruptTeamRunningMembers`，与 `stopTeamAssignment` 共用同一实现），随后直接进入既有 `completed` 终态结算（assignment `state=completed`、正常 summary/receipt，**不记 failed/assignment_cancelled**），closeout 记 `abandonPendingMembers:true`、`interruptedMemberCount` 与 `followUpSkippedReason:"abandon_pending_members"` 作审计证据。
- **项目主目标持久化入口 `projectGoal` 与 view 双目标区分**：`cluster_task action="report"` 新增 `projectGoal: { goal, doneWhen? }`（`goal` 1..2000 字、`doneWhen` 可选 1..2000 字，`additionalProperties:false`），归入 `northStars`（兼容旧 `northStar` 单值）/`funnel`/`projectGoal` 项目卡通道（仅限在岗 primary Owner，`allowedReportKeys` 仅 `action/taskId/northStars/northStar/funnel/projectGoal`，与 `kind/asOf/evidence/doneWhen/text/metric` 互斥报 422）。内部经既有 `saveProjectSeed` 合并写入 `seed.goal`（及可选 `seed.doneWhen`），`northStars/funnel/outcomeMetrics` 全部保留不清零；后续单独更新 `northStars` 也不会覆盖 `goal`。窄 `view` 单任务返回明确区分：`goal/doneWhen` 为该**任务卡自身**目标（label「任务卡自身 goal」），另附 `projectGoal/projectDoneWhen` 字段与「项目卡主目标 goal（定时唤醒自检以此为准）」行；定时自检 `maybeInjectObjectiveAlignmentOnScheduleWake` 优先读取项目卡 `seed.goal/doneWhen` 与 `northStars`（兼容旧 `northStar`；`seed.goal` 为空时才回退 `activeCampaignId` 主任务 goal）。窄 `cluster_task` 参数白名单 `report` 同步加入 `projectGoal`（窄 schema 实测 6432/6500 字符，预算固定 6500）。
- **负责人角色治理提醒（默认生效、不改变权限/任务状态、不加新开关）**：`engine.recordOwnerToolCallBehavior` / `recordOwnerToolResult` 由 `runProjectOwnerPreStep` 通过 `pullSessionEventsForOwnerReminders` 游标拉取 `tool/call` 与 `tool/result`（按 `callId` 配对；跳过有 `parentSession` 的子会话，仅对在岗 active primary Owner 根会话统计）：① 30 分钟滑动窗口内 `bash/write/edit/apply_patch` ≥25 次且期间 0 次真实派工 → `agent.inject` 下一拍提醒下放执行活（60 分钟冷却）；真实派工只认成功回执：`subagent`/`subagent_fork`、`cluster_task start` 带 `items`/`teamId`/`planId`、`cluster_task plan` 带 `teamId`（`next`/`complete`、普通单件 `start`、失败/拒绝回执都不算）；③ 2 小时内 `AGENTS.md` 或文件名含 `preflight/rate_guard/policy/rules` 的脚本类文件写入 ≥4 次 → 提醒核对是否每次有用户明确授权及内外层参数同步（2 小时冷却）。`engine.notifyStagnantObjectiveMetrics` 挂在既有 supervisor tick（复用 `notifyIdleUnfinishedOwners` 调用点，内置 5 分钟节流、不新增 timer/effect）：项目卡 `northStars` 中各数字型项（兼容旧 `northStar` 单值）与各数字型 `metric` **按指标独立**追踪数值变更时间，任一指标 ≥90 分钟未变化且本工作区有 running campaign 或 running 团队交办、Owner 会话近 30 分钟有工具活动时，点名具体停滞指标注入提醒（每指标 2 小时冷却，重启后从首次观测起算）。三类提醒以 `agent.inject` 静默注入下一拍（不唤醒空闲会话、不 steer 打断当前生成；注入无送达回执），文案只写可核查事实、行动建议与可忽略条件，不写机制自述（如「只提醒不拦截」）、内部计数/冷却或过细例外清单；执行下沉提醒与在岗提醒共用同一张强检查卡（先按执行成果边界判是否派工，再按拆解—构型—团队—复核），不把用户明确要求亲办或少量收尾当作执行豁免；它不替代每 5 分钟在岗提醒，不拦截/暂停工具，也没有达到 10 分钟就暂停/拦截的硬门。
- **负责人提醒事件由 pre-step 游标拉取，不保留 session/event 订阅**：`runProjectOwnerPreStep` 调 `pullSessionEventsForOwnerReminders` 消费 `tool/call`、`tool/result`、`compaction/end`、`schedule` 等会话事件；插件子上下文经 `ctx.on("session/event")` 收不到根总线事件，生产接线不再保留该订阅。首次见到会话时以当前轮次 `turn/start` 为基线：旧轮次历史不回放，当前轮次尾部已出现的 schedule/compaction/end 等照常处理（无轮次标记时退回 `session.firstLifecycleSeq`（恢复前缀之后）或当前末尾）。回归测试须验证首次基线不回放历史且不吞当前轮次事件、游标去重、工具事件按 `callId` 配对，以及事件驱动后真实产出提醒注入。
- **实现状态（本轮已接线）**：`single`、`batch`（`items`）、`schedule`（watch）与 `gates`（gated）均已有接线；精确边界见下节。`stage_final` 与 `teamId + gated/watch/batch` 明确结构化拒绝，不创建任务。

#### `schedule`（watch）边界

- 只接受精确对象 `{timing}`，`timing` 按 `kind` 精确保形状：`after{after_seconds>0}`、`every{every_seconds>0}`、`at{at:非空字符串或{date,time,time_zone}}`、`daily{daily:{time,time_zone}}`、`weekly{weekly:{time,time_zone,weekdays}}`（`weekdays` 为不重复 1..7 整数非空数组）、`cron{cron:{expression,time_zone}}`、`rrule{rrule}`。字符串、旧 `{rrule}` 简写、缺字段、额外字段、非正数或空值在创建任务前以 `TASK_SCHEDULE_INVALID` 拒绝；日期/RRULE 语法和 IANA 时区由宿主校验。`schedule` 不能与 `items` 或 `gates` 同用（`TASK_CONFIG_CONFLICT` / `TASK_GATES_CONFIG_CONFLICT`）。
- `start` 通过校验并创设 watch 任务载体后，插件用 owner/supervisor 会话身份调用宿主 `schedule.create({title,prompt,timing,target:{kind:"session",sessionId:owner}}, actor)`，并把返回的宿主 `scheduleId`、状态、timing 与下次时间持久化到 `taskEntry.watch`。宿主服务不可用、创建抛错或无有效 id 时本次 `start` 失败（`SCHEDULE_UNAVAILABLE` / `SCHEDULE_CREATE_FAILED`），已建载体回滚取消；回滚失败返回 `residual`，不宣称成功，不把 watch 记成已绑定。
- **宿主定时任务到点会真正唤醒 owner 会话并跑模型**：每次唤醒让 owner 回读任务、对照目标/完成标准判断是否出现新事件；有新事件才交办一项有界工作，无新事件则结束本轮。它不是“无事件零模型等待”，也不新增事件总线、工具或通知通道。
- 绑定后的 `stop` 必须带 1..500 字非空 reason；插件先调用宿主 `schedule.edit({id, action:"delete"}, actor)` 删除宿主定时任务，成功或宿主返回 `schedule_not_found` 后才 `cancel` 任务。删除失败/服务不可用返回 `SCHEDULE_DELETE_FAILED`/`SCHEDULE_UNAVAILABLE` 且不得继续取消或宣称已停止；已删过的重试幂等。**只有 `cluster_task action=stop` 的 watch 分支会删宿主定时任务；其它取消、归档或自然完成路径不自动删，残留宿主任务仍可能周期唤醒，需要由 stop 或宿主侧清理。**

#### `gates`（gated）边界

- `gates` 是非空关口数组，仅支持 `high_risk` 与 `project_final`，可并用（去重保序）；未知值 `TASK_GATES_INVALID`；`stage_final` 是结构化拒绝 `TASK_GATES_UNSUPPORTED`，不映射成任何现有关口。`gates` 与 `schedule`/`teamId` 冲突（`TASK_GATES_CONFIG_CONFLICT`）；`items + gates` 是 gated batch 工作池。
- `high_risk`：`startCampaign` 在 `reportStarted`/`schedule` 之前挂既有 pending 审批并置 `awaiting-human`；真人批准前不报开工、不调用执行器、不开始任何工作。`project_final`：只有在最终评估 `outcome=completed`（有产物重算时在重算通过之后）才在完成提交之前挂 pending 审批并保持 `awaiting-human`，不写 `completed`；未通过/`blocked` 不挂该关口。
- 两个关口都复用既有 `approve` / grant 路径，真人可在项目负责人会话表达同意/批准，由项目负责人模型理解后调用 `cluster_user_action`（`approve`/`approve_scope`，可指定 `gate`/`taskId`/`requestId`），也可在面板审批卡放行。工具入口只核验 active 项目负责人、当前回合确有宿主原生用户消息（`source.kind=user + rpcId` + 消息 id），再用该消息构造 actor，记录消息 id、`via:"conversation"`、`intent` 与工具调用 id；没有人类文本关键词解析，也没有其他 agent 自签入口。旧回合/插件注入消息、伪造来源或歧义目标不执行。无人回应不算同意，保持等待；批准后按原 `schedule` 继续开工或收口。

### 2.2 `list` / `view` / `next`

- `list` 返回当前工作区范围内紧凑的工作卡与必要例外，不注入整本 WorkPlan、他队 claim 或完整日志；可选 `status`（如 `"blocked"` 等合法状态、逗号分隔或 `"active"`）按状态过滤，非法值返回 422；文本回执中的缺口摘要单行去重截断，不倾倒长段重复句。常驻 Leader 只看到本队可领/已领。
- `view` 传 `taskId` 时读一个 task/claim 的边界、证据指针、会话与下一动作；只传 `teamId`（不传 `taskId`）时返回本工作区内该团队的紧凑状态、运行中与最近交办概要及分页团队汇报（`teamId`/`sinceSeq`/`limit`）；两者都不传返回 422 `TASK_ID_REQUIRED`。未知或越权对象返回结构化拒绝，不返回空成功。
- `view` 附带当前工作区最多三项项目指标：工作区已确定时只按当前工作区身份（含 path/workspaceId 已知别名）严格过滤；当前区无指标不回退其他区，缺 `workspaceId` 的旧指标与未知归属不展示；先过滤再截上限，各可 view 角色共用同一边界。
- `next` 可选 `taskId`、`itemId`（`itemId` 用于显式选择工作项）。领取按工作项顺序、依赖与资格执行；同一工作项同时至多一个活动 claim，团队按本轮 `workerLimit` 限制活动 claim 数；已有活动 claim 时返回当前 claim 或冲突，不重复发放。
- 领取绑定输入快照与租约，由插件内部原子保存；交付时校验 claim 归属、租约与输入一致性，过期、错误 owner、越界或输入已变一律 fail-closed。成功回执指向真实会话，且给出当前公开面可直接执行的 `nextAction`。

### 2.3 `complete`

- 输入 `claimId`、`result`（`delivered | blocked | released`）、`evidence`；`delivered` 必须有可回读证据，`blocked` 必须保留原因与断点，`released` 释放回可领池并留回执。
- 同 claim 重复提交必须幂等；同 claim 传不同结果或换发新 claim 必须拒绝。过期、错误 owner、跨区或越界交付拒绝。
- 工作池项 `delivered` 后由插件自动派不同执行实体的独立 verifier 复核，通过记 `verified`；`verified`、QA PASS 与真人最终 `accepted` 分开留证。`accepted` 作为真人签收只用于项目/阶段最终结果或明确真人关口，不由工具完成调用自行宣称。
- **普通单件/经典引擎字段名差异**：不带 `items` 的普通 `single`（非 watch/gated 工作池载体）走经典 campaign 引擎，verifier 通过后引擎内部 unit `status` 字段会写成 `"accepted"`、`acceptedUnits` 计数并 `completed`（`engine.js` 经典结算路径），这同样只是机器复核通过、不代表真人已签字；读回卡片时需按此解释，不与工作池 item 的 `verified` 状态混淆。
- 小工作项以 `verified` 收口并解锁下游，不进入人类验收链；插件只按证据与门禁判定，不把调用成功或复核通过自动写成人类接受。

### 2.4 `report` / `stop`

- `report`：文字汇报用 `kind`（缺省 `progress`，另可 `blocked`、`completed`）、`text`（必填，1..2000 字）与可选 `evidence`。项目负责人、reduce、supervisor、auditor、受管 lead 节点提交到任务（`report` 不接受 `teamId` 过滤，读取走 `action=view`；受管 lead 节点的 `taskId` 缺省自动归到自身 campaign）；verifier 不持 `cluster_task`，不能 `report`；常驻 Leader 走本队单向汇报路径，`kind=completed` 必须带至少一条非空 `evidence`。读取本队汇报走 `action=view`（可带 `teamId`、`sinceSeq`、`limit`）；团队汇报只向招聘该团队的 sponsor 项目负责人会话可见，其他角色传 `teamId` 也拿不到。项目负责人用 `metric {key,label,value,evidence,unit?,asOf?}`（也接受同名字段平铺）提交项目指标，仅当前工作区在岗 primary 项目负责人可提交；写入先按 path/workspaceId 已知别名解析并校验 primary 确属该区，无匹配或多匹配拒绝且不写盘，不取名册第一条兜底。若请求同时带 `workspaceId` 与 `workspacePath` 两个锚点，两个锚点必须各自解析到同一个 canonical 工作区：任一未知（`422 METRIC_WORKSPACE_UNRESOLVED`）、任一身份歧义（`409 METRIC_OWNER_AMBIGUOUS`）、两锚点指向不同工作区（`409 METRIC_WORKSPACE_CONFLICT`）或解析后仍冲突一律拒绝且不写盘；不得用两个锚点的别名连通分量并集互相桥接。只有一个锚点时保持既有别名解析（含 primary 以路径登记、campaign 以 native id 登记的合法别名）。每个工作区最多三项、同 key 更新。插件只存取与展示指标，不按领域名称推断结论；普通进展走拉取，异常/重要交付按现行提醒通道去重。
- `report` 的项目卡字段（`northStars`/`northStar` 兼容别名与 `funnel`，可单独或同次提交）：仅当前工作区在岗 primary 项目负责人可写。上岗、接手或目标/范围/阶段变化时，以项目目标与交接事实为依据定义或更新，不猜不编造；当前项目尚无既有项目种子时，用本次提供的字段首次创建种子；已有种子时仅局部合并本次提供的字段，未提供的种子字段与既有指标保持原值。`northStars` 为 1–5 项数组（每项字符串或 `{key,label,value,unit,asOf,evidence}` 对象）；空数组/0 项、6 项及以上、非数组返回 422 `TASK_REPORT_INVALID`，不提供清空能力；同一次同时传 `northStars` 与旧 `northStar` 返回 422 `TASK_REPORT_PAYLOAD_CONFLICT`；已有 2–5 项时用旧 `northStar` 单值写入返回 422 `TASK_REPORT_INVALID`（避免无意缩容；有意缩容必须显式写 `northStars` 1 项数组）；整组替换，未提供字段保留；`outcomeMetrics` 仍最多 3 项，不自动升格为 `northStars`。读取投影可派生 `northStar` 为 `northStars[0]`，仅兼容旧读端、不落盘。与 `metric`/`kind`/`text`/`evidence`/`teamId` 或其他种子字段混传返回 `422 TASK_REPORT_PAYLOAD_CONFLICT`；角色不是项目负责人时返回 `403 TASK_REPORT_PROJECT_OWNER_ONLY`；角色为项目负责人但不是当前工作区在岗 primary（含非 primary temp、他区负责人）返回 `403 TASK_PROJECT_OWNER_REQUIRED`；当前工作区匹配多张项目卡片/多个 primary 身份返回 `409 PROJECT_CARD_AMBIGUOUS`；均不保存。成功回执含 `workspaceId/updatedFields/northStars/northStar/funnel/nextAction`（`northStar` 为首项派生），文本区分首次创建与局部更新，并给出当前 northStars/funnel 摘要供核对；只更新项目卡片，不生成通知、待决策或人类验收。常驻 Leader 与其余角色无项目卡写入入口。
- `kind=completed` 的常驻 Leader 报告必须带至少一条非空 `evidence` 引用/指针（字符串、字符串数组或 `{kind,ref,asOf}` 对象数组，最多 50 条；字符串/ref 非空且 ≤1000 字，`kind`≤40、`asOf`≤80 入库截断）。这是最低语法门槛：插件不核验路径存在或内容可读，也不宣称已核对/可回读。缺证据在写 journal/投递前返回 `422 team_report_evidence_required`。成功回执含 `reportId/seq/teamId/kind/deliveryState/delivered/evidenceCount/assignmentState/closeout`；`closeout` 回写成功时，若当前 assignment 仍 `running`，`assignmentState` 为 `running`，`closeout` 为 `reported_waiting_closeout`（报告不等于关闭）；回写失败时不宣称已进入“已报待收口”。`journal` 写失败返回 `503 team_report_journal_unavailable`，未写 journal、未回写 closeout、未投递；journal 已落但投递失败返回 `502 team_report_delivery_failed`，报告仍可能已被终局核对采信，closeout 回写也可能已发生。报告、终局资格、缺报告最多 2 次有界补催与 `final_report_missing` 见 `engine-runtime-v3.md` 的终局补充：缺当前交办的合格 completed 报告不得 `completed`，补催次数只在真实送达时计入 `closeout.reportReminders`；报告投递状态不参与资格。此处 `evidence` 是报告证据，不是人类验收或授权。
- `stop`：项目负责人可停止本工作区任务；常驻 Leader 只能停止本人持有的活动 claim。必须给 `taskId`（及适用时 `claimId`）与非空 `reason`（写清原因、断点与后续去向），保留断点与证据，不自动续跑，不视为验收通过。

### 2.5 `plan` 与 `WorkPlan`

- 项目负责人用 `plan` 把“规划”本身作为有界交付交给 `teamId` 指定的本工作区现有团队；规划团队占项目团队名额，其交付走证据与独立复核。
- 规划团队交付的 `WorkPlan` 字段以 0045 §4.2 为准：`goal/doneWhen/items`，每项含 `id/goal/doneWhen/owner/kind/dependsOn/boundary`。`kind` 缺省 `map`，可 `reduce` 或 `supervise`；`verify` 项由插件自动生成，不由 WorkPlan 手写；内部生成和持久字段不写入 WorkPlan。
- 依赖项 `verified` 后才解锁下游；`next(itemId)` 可选指定项；`deadlineAt` 到后 `next` 返回明确窗口关闭回执，不靠消息阻断。实现是否已接通以当前工具实测为准。
- 当前环境没有规划交付/启用接口时，`plan` 与 `start(planId)` 返回 `501 TASK_PLAN_UNAVAILABLE`，不创建任务也不发送消息；回执只说明当前不可用与可执行的替代（保留输入、改走当前可用的 `start`/`items`），不承诺未来接通，也不引导反复重试。

## 3. `cluster_team`

仅项目负责人可调用；动作枚举 `hire | list | resize | fire`（缺省 `list`）。

| action | 必填 | 可选 | 语义 |
| --- | --- | --- | --- |
| `hire` | `name`、`charter` | `maxWorkers`（缺省 1，1..64）、`leaderName`、`model`（`"provider/model"`） | 在本工作区创建常驻团队并建 Leader 会话；传 `model` 时在投递前用宿主 `selectModel` 硬切 Leader 会话模型并作为该队默认成员模型，切换失败则不登记团队并返回残留 `createdSessionId`；初始 `revision=1` |
| `list` | — | `teamId`（过滤单队详情）、`status`（`active\|draining\|retired\|all`，缺省仅 active+draining） | 默认紧凑回读本工作区 active/draining 名册：每队状态/编制/running 数/最近 1 条交办概要（摘要截断）；传 `teamId` 或显式 `status` 时查对应详情/历史名册 |
| `resize` | `teamId`、`maxWorkers`（1..64） | — | 调整长期 worker 上限；不中断在飞 worker，下一轮生效 |
| `fire` | `teamId`、`reason` | — | 撤岗；有在飞交办转 `draining`（不杀在飞），否则 `retired`；保留名册与证据 |

- 每项目默认并行度限额 **5 个 active/draining 常驻团队**，默认第 6 个拒绝（`PROJECT_TEAM_LIMIT`）；人类可在项目工作台按项目调高或调低（按原生稳定 workspaceId 保存到 `project-parallelism.json`）。`retired` 不占名额；draining 仍计数；调低不杀既有团队/在飞，只在达到或超过当前限额时拒绝新增；既有超限项目由项目负责人规划合并、交接与撤岗。配置损坏 fail-closed（`project_parallelism_state_invalid`），不静默回默认。
- 每队长期 `maxWorkers` 为 **1..64**，`workerLimit` 为 0..64（0 表示本轮由 Leader 本人执行），Leader 不占 worker 名额。**64 是结构安全上限，不是并行配额**；实际并行受 DSH 原生容量、权限与证据约束。Session 内 DSH 原生 subagent、临时会话不占项目团队名额。
- 团队名册、Leader 会话与证据持久保存；常驻 Leader 不能调用 `cluster_team`，也不能通过 `start` 管理团队。向现有团队交办用 `cluster_task action=start` 传 `teamId`。
- `cluster_team action=list` 是项目负责人只读回读：`teams[].assignments[]` 最多最近 5 条，带 `closeout`（字段见 `state-files.md`；旧的没有该字段，不补造）。文本概览对 running 交办显示等待终局报告/已报待收口/等待追等及原因、轮次、截止、补催次数与 `reportId`；对终态交办显示回执 `deliveryState/attempts/reportReminders/error`。结构化 `teams[]` 还带 `violations` 持久违规历史（安全字段 code/at/subagentId/tool/callId，不存 message/正文）、reportId/证据数/跳过追问原因/收口时间与 receipt 状态。`violations` 仅作审计展示，不阻断新交办（`TEAM_GOVERNANCE_HISTORY` 拒单已移除）；`beginTeamAssignment` 清空运行态 `violations`，持久历史保留，`fire`/`retire` 不清空历史；成员调用被禁工具只记 `member_forbidden_tool` 审计，不再自动取消成员或判整单失败。只有旧 `assignment.stopReason=team_governance_violation` 而无 `violations` 字段的团队仍按“旧历史信息缺失”展示（不编造 code/subagentId/tool/callId），同样只作审计不拦截；`cluster_task action=view` 带 `teamId` 时使用同一历史与下一步口径。文本不包含完整报告正文，不据此改写状态。报告不等于关闭，等待/回执回读不产生群发。

## 4. `cluster_peers` / `cluster_peer_send`

- `cluster_peers`：`action=directory`（缺省）只读当前可联系范围的 active peer 受限目录，返回稳定 `leadId`。同工作区在岗项目负责人、运行中工作节点 lead/supervisor 与 active 常驻团队 Leader 按可联系规则互相可见；项目负责人另可见他区在岗项目负责人（跨区目录只对项目负责人开放）。`action=inbox` 只读本人被直发或抄送（CC）的收件记录，可传 `sinceSeq`（seq>N）、`limit`（1..50，缺省 20）、`kind`、`status`。只做拉取，不推送、不唤醒、不 steer、不写任务或账本；不返回任意会话列表、密钥或完整日志。supervisor 有 `cluster_peer_send` 但没有目录权限。
- `cluster_peer_send`：必填 `toLeadId`、`kind`（限 `ask | handoff | receipt | notice`）、`text`；可选 `taskRef`、`needsReply`、`replyBy`、`idempotencyKey`。目标必须是合法 active peer；同工作区 active peer 之间可发，跨区只允许项目负责人↔项目负责人。`toLeadId` 用 `cluster_peers` 返回的标识（工作节点 lead/supervisor 为 `工作id:nodeId`，常驻团队 Leader 为 `team:<teamId>`，项目负责人为项目负责人 `leadId`），不接受 `sessionId`。supervisor 无目录权限，其 `toLeadId` 来自监督任务说明/上下文给定的负责人，不自行枚举或猜测。
- 该通道只用于只读核对、取参、取证复现请求与回执：不授予写执行、发布、跨库写、审批、验收、续额或恢复停机授权；禁止传密钥/凭据/完整日志/原始攻击发包。发送受理时把双方所属 campaign 的 supervisor 会话抄送到独立 `comm-journal.jsonl`（去重，不唤醒、不改任务状态、不写账本；常驻团队与项目负责人无 supervisor 时不额外抄送）；失败如实返回并保留失败记录。调用身份只从 `exec.agent` 得出。

## 4.1 `cluster_user_action`

- **仅项目负责人**：`MANAGED_ROLE_ALLOW_CANDIDATES.projectOwner` 放行；Leader/普通节点/成员/子代理/预认领会话及节点 deny 均不含；非 active 项目负责人调用返回 403。
- **参数**：必填 `action` 与 `intent`；`intent` 是模型对用户本轮消息的简短转述，会写入账本，供人核对 AI 是否误判。按动作可选：`taskId/gate/requestId/reportId/questionId/optionId/effect/answer/scope/reason/text/model/tier/maxTotalTokens/maxWallMs/effectiveK/workspaceId/sessionId/projectOwnerId/role/limit`。`answer` 的 `effect` 仅接受问题声明的 `approve/revise/abandon`（或精确 `optionId`/选项 id/label），引擎不再从自由文本猜 effect；未精确匹配返回 `answer_ambiguous`。
- **action 枚举**：`approve`、`approve_scope`、`answer`、`ack_report`、`accept_delivery`、`reject_delivery`、`pause`、`resume_campaign`、`cancel`、`retry`、`archive`、`unarchive`、`abandon`、`add_constraint`、`adjust_budget`、`capacity`、`project_parallelism`、`model_tier`、`model_clear`、`reset_values`、`reset_rules`、`revoke_project_owner`、`rebind_supervisor`。旧变更单签发入口已不在公开面，`reject_challenge` 不再暴露；旧 engine `ackChallenge` 仅保留为历史/测试内部方法，不进入 `cluster_user_action`。
- **负责人管理**：`revoke_project_owner` 只撤销当前负责人在岗工作区的名册条目（`reason` 必填，缺省撤销本人；本人可撤销自己；撤销他人仅限该区在岗 primary 且目标为 temp）。`rebind_supervisor` 把一条非终态任务换绑给该任务工作区当前在岗 primary 项目负责人（`taskId` 指定任务，`sessionId` 缺省当前会话）。两者仍由当前回合宿主原生用户消息授权并写人工动作审计；UI/HTTP 入口保留，不是替代关系。
- **授权与留痕**：engine 不解析人类文本；只核验当前未结束回合中存在最新宿主 `user/message`（`source.kind=user`、`rpcId` 非空、消息 id 合法），并以该消息构造 `human:message:<id>` actor。无当前真人消息、旧回合/定时唤醒/插件消息、缺 `rpcId` 或已停机均拒绝。动作成功后写 `human_action.applied`，参数/目标/歧义等失败写 `human_action.rejected`（payload 含 `action/intent/messageId/rpcId/turn/toolCallId/code`）；鉴权/回合不足的早期拒绝也写 `human_action.rejected`（含 `sessionId/action/intent/code/toolCallId`，无可信消息时不冒充 `messageId`），参数构建阶段失败保留 `request`；审批/验收等既有事件仍保留 `via:"conversation"` 与消息 id。
- **失败与歧义**：缺参、目标不存在、目标歧义、状态不允许等返回结构化 `{ok:false, code, status, error, text}`；不改变状态，由模型向用户澄清。工具可重复调用；同一真人消息可在同一回合显式提交多个不同动作，同一目标的状态机幂等/冲突仍由 engine 判定。`停`/`恢复` 是独立的即时停机安全旁路，不在此工具枚举内。
- **answer 结构化**：模型提交 `effect`（仅 `approve`/`revise`/`abandon`）或 `optionId`，或让 `answer` 精确等于问题声明的 id/label/effect；引擎不再从回答的自由文本推断 `approve/revise/abandon`。未精确匹配返回 422 `answer_ambiguous`，问题保持 open，不落 grant、不改节点状态；`effect` 与 `optionId/id/label/index` 指向的选项冲突返回 422 `answer_conflict`；`effect` 非枚举值返回 422 `answer_effect_invalid`。`/api/answer` 也走同一结构化判定（支持 `choice` 对象与顶层 `effect`/`optionId`）。模型应先用 `intent` 记录对用户意图的转述，再提交自己理解出的 `effect`/选项。
- **输出**：工具回执只返回有界、可无损序列化的字段（`ok/text/action/code/status/error/campaignId/requestId/gate/reportId/questionId/effect/reason/nextAction/...`；配置/预算动作另含 `effectiveK/capacity/workspaceId/limit/before/after/budget/...`），不携带完整 `campaign` 对象；宿主输出的 lossless JSON 校验不会因内部 `undefined`/循环引用失败。模型需要任务细节时再 `cluster_task action=view`。

## 5. 回执与失败

- 成功回执保留 `ok: true` 与可读 `text`，可带 `taskId`、`claimId`、`planId`、`nextAction` 等；`nextAction.entry` 必须是当前五个公开工具内可直接执行的调用，不复用已退出入口（如旧 `team_list`）；源码与投影回归扫描要求每个 entry 的 `tool` 与 `action` 都落在公开工具及公开 enum 内。
- 失败统一结构化 `{ok:false, code, status, error, field?, nextAction:{owner,verb,text,entry?}}`（需要时带 `fixHints/details`），`error` 是字符串、`field` 在顶层；读取时读顶层 `code`、`field`、`error` 与 `nextAction.text`，不存在 `error.code`/`error.field`/`error.nextAction` 写法。不抛裸异常、不返回带 `undefined` 的非无损 JSON、不用空列表掩盖越权或未找到、不把未实现写成成功。
- 参数未知/冲突、缺必填、角色不允许、跨工作区、团队非活跃、claim 冲突/过期/错误 owner、输入哈希过期、落盘失败均 fail-closed 并给出明确下一步。幂等重试返回同一结果；不同载荷复用幂等键拒绝。

## 6. 原子性、独立复核与验收边界

- 领取、交付、停止使用单一写者路径持久化；内部以 `owner + fencingToken + 幂等键` 串行化并校验活动 claim/租约。并发 `next` 不会把同一工作项发给两个 claim；重复 `complete` 不会换发新 claim 或覆盖旧结果。
- 写域与边界由真实权限面校验：声明只读、空写域、越界路径、未满足预算/时限或跨工作区交付一律拒绝。相对路径按项目工作区归一化校验；worker 的实际写能力受宿主权限与 writeScope 双重约束。
- 独立复核的执行实体与被验执行者不同；通过只写 `verified`。`completed`、`delivered`、QA PASS 与 `accepted` 不混用；最终验收由真人入口签字。
- verifier 只持 `bash/read/grep/glob` 4 件只读工具、沙箱 `read-only`，不持 `cluster_task`（不能 `view/report`）；复核只认其最终回复中唯一一个 `json` 代码块（含 `pass`、`evidence`、`checks`），blocking 检查不成立或缺证据不得因 `pass:true` 通过。supervisor/auditor 仍保留 `list/view/report`。
- 插件更新/重启按持久 claim 与 attempt 恢复或安全重试；不可逆/高风险/权限无法确认的工作进入明确待决定，不自动重放；迟到回执不得覆盖新 attempt。这些均为待验收项，非本文已通过声明。

## 7. 实现状态与验证边界

- `dsh-plugin/lib/public-surface.js` 与 `dsh-plugin/lib/index.js` 当前只注册上述五个工具；旧公开管理工具、独立团队报告工具与旧 `/cluster` 命令不在注册面。旧的静态文档/契约文本不是可用入口。
- 当前 `task-entry.js` 接通 `single`、`items` 批量、`schedule`（watch，宿主周期唤醒）与 `gates`（gated：`high_risk` 开工前、`project_final` 最终收口前）；规划 `plan`、`start(planId)`、工作池 `next/complete`、`report`、`stop` 在代码中有对应接线；是否可用以当前工具实测与代码为准，不以本文字面替代运行验证。
- 终局验收以 0045 §11 的 F1–F12 为准；实现与验收证据以当前门禁/验证记录为准，不以文档完成代替。
- 团队交办终局：§2.4/§3 记录报告证据门槛、已报待收口与终态回执回读语义；尚未完成最终人类验收（真实团队终局/重启/steer/故障注入等仍待验收），本文字不代替运行验证。
- 实际工具 schema 或行为与本契约不一致时，先回读 0045 与当前代码，按 0045 修正实现或文档；实现里仍残留的过渡参数不属于公开契约，Agent 不应使用，也不得据此宣称旧面仍可用。
- **换血与急救卡固化（SKILL 内嵌）**：`cluster_team` 保持 `hire/list/resize/fire`（不加 `reset`；换血标准路径为无 running 后 `stop`→`fire`→`hire`）；action 参数描述补换血说明。SKILL 末尾内嵌「实战急救卡」，含换血、优先 `abandonPendingMembers:true`、`schedule_edit`、禁止在插件内自行更新插件。
- **构型建议与 mapreduce 提醒**：`cluster_task start` 新增非阻塞 `constructionHints`（`construction_suggests_batch_or_team` / `worker_limit_high` / `skill_refs_should_be_named`，不拦截不改既有行为）；定时唤醒自检卡附确定性 `mapreduce` 团队/任务进度与 reduce/时间盒提示（`buildMapReduceProgressLines`，只读 `teamRoster` 与 `store` 现有字段）；`SKILL` 新增「派单速查」，`lead` 手册固化规则引用与构型/并发规约；不扩窄 `cluster_task` schema（不加 `skill_refs` 字段，预算固定 6500）。
- **Leader 汇报工具名统一**：提示词（SKILL 急救卡/engine/tools）统一用 `cluster_task action=report`（不再写 `cluster_team_report`/裸 `team_report`）；`source:"team_report"` 字段值保持不变。
- **Leader 汇报唯一入口与 abandonPendingMembers 接通**：`cluster_team_report` 未注册为独立工具（内部经 team-report 实现），Leader 统一用 `cluster_task action=report`（kind/text/evidence；`kind=completed` 须 text+evidence）；`cluster_task` 基础 schema 与 Leader 白名单增 `abandonPendingMembers`（仅 completed 有效）并在代理分支透传；提示词统一 `cluster_task action=report`（不再写 team_report/cluster_team_report）。
- **当前工具面与提示词基线（现行真值，以 `scripts/check_skill_hygiene.js` 输出为准）**：公开工具 5 个（`cluster_task`/`cluster_team`/`cluster_user_action`/`cluster_peers`/`cluster_peer_send`）；SKILL v45，8697/8700 bytes；负责人窄 `cluster_task` schema 6432/6500 字符。
