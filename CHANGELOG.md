# Changelog

## 未发布

- 暂无；下一个版本在此登记。

## 0.3.0 — 2026-12-30

新增 `prompt-craft` 跨会话迭代能力与 SkillHone 方法参考，按“需独立交付/复核”重定项目负责人执行边界；版本与发布件同步到 `0.3.0`。

- **项目负责人执行边界按“执行成果”重定（SKILL v45）**：负责人管理基线、`agent-cluster` SKILL、在岗提醒和执行下沉自检取消固定耗时亲办与收到提醒无条件停手的旧口径，改为单一判据——是否形成需独立交付或复核的执行成果，或属于生产/不可逆变更；对话、负责人职责、一步轻量动作、无语义小修与安全/授权不清时的停问可直接处理，其余执行工作拆解派工。提醒只约束执行层自办，保留按连续忙碌每 5 分钟、成功送达计数、id 递增、idle 结束的既有机制。对外 IM 单条例外限用户本轮明确授权且收件方与内容确定的一条，对本人通知仍按第 9 条；已明确收件方和内容的批量发送仍按执行工作派工、不再重复请示，不得扩群或改文。同步基线/SKILL/提醒卡、测试、hygiene 语义门禁、README、MapReduce 参考、提醒 runbook、契约 v4 与 0045；内部 `SKILL_VERSION` 升至 45，SKILL 为 8697/8700 bytes。该功能改动不改工具/字段/通知触发/定时器/开关；发布件版本在本次发布统一更新。
- `prompt-craft` 增补跨会话技能迭代/决策史、练习/验收与评估分权、运行期可复现缺陷入口（含纯笔误/格式/断链等不改变可执行语义与字段/权限/审批/独立复核/停止判断的小修只跑确定性检查、不做行为 e2e 与盲读的窄例外）；仅改 skill/reference/runbook/测试，无运行时新增工具/字段/存储/定时器。根 README 增补「方法参考与致谢」，说明设计参考 SkillHone 论文与开源实现，未复制其代码。

## 0.2.0 — 2026-12-30

新增项目卡多主目标（1–5 项）、负责人会话内撤销/更任与任务换绑、口头临时放宽提示词边界；版本与发布件同步到 0.2.0。

- **口头临时放宽只作当前任务/工作段的提示词规则**：负责人管理基线新增第 10 条与按需 `project-owner-ops.md` §7 示例：用户当轮口头放宽规则、限额或关口，默认只作用当前任务/工作段（固定会话同样），能落到既有 `boundary` 就落；不推成长期、不写 `AGENTS.md`，任务终态、工作段结束、到期点或新口径覆盖即恢复常法，旧口径不累加；低风险可逆直接推进（小歧义按窄、回执写范围、不打断用户），仍按第 2 条拆解派工、不新增亲办例外；不可逆/越权/对外、改全局默认/指标口径、真人关口才停下问；“别问我”不豁免 P0/真人关口提醒，“跳过复核”不绕过已配置的独立复核、不称 verified、仍标未验证；新目标/新功能/扩范围是正常任务。为精简 prompt，价值观带人参考详版移到 ops §8、基线保留指针；基线 2930 字符（原 2943），SKILL 仍为 8670/8700 bytes。只改提示词、按需参考、规格与测试，未新增 action、字段、存储或定时器，未恢复 ChangeOrder。
- **项目卡北极星支持 1–5 项并列**：`cluster_task action=report` 新增 canonical `northStars` 数组（1–5 项，每项字符串或 `{label,value,unit,asOf,evidence}` 对象；空数组、6 项及以上、非数组拒绝，不提供清空能力）；旧 `northStar` 保留为单值读写别名，不双写/不双存，同次两个字段同传拒绝，已有 2–5 项时再用旧单值写入拒绝，明确缩容须写 1 项 `northStars` 数组。旧项目卡单值读取时迁移为 1 项；`outcomeMetrics` 仍最多 3 项且不自动升格；只读投影与成功回执可派生 `northStar` 首项兼容旧读端，不落盘。`project-metrics.json` 只保存 `northStars`；项目卡 UI（详情与卡片）展示全部 1–5 项不截断；停滞提醒按所有数字型项独立追踪，定时目标自检展示全部目标。方法论补入项目负责人按需参考：只有真正并列、不能合并、各自可核对完成口径的最终成果才放入，5 是结构上限而非目标数，写满前先检查是否应拆项目或阶段。同步工具描述/schema、角色参数白名单、报告/投影/回执、工作台、测试与契约文档。
- **负责人撤销/更任与任务换绑接入会话动作**：`cluster_user_action` 新增 `revoke_project_owner`（撤销当前负责人在岗工作区名册条目，`reason` 必填；缺省撤销本人；本人可撤销自己，项目中在岗 primary 可清退本区 temp，temp 不能撤销 primary，不能跨区）与 `rebind_supervisor`（把一条非终态任务换绑给该任务工作区当前在岗 primary 项目负责人，`taskId` 指定任务、`sessionId` 缺省当前会话）。两者仍只认当前回合宿主真实用户消息并写人工动作审计；撤销只释放名册身份，不删除会话/任务/工作区，不自动改 campaign 绑定；接任仍由新负责人在目标工作区新会话合法认领 primary。`engine.rebindActorAllowed` 接受当前回合真实用户消息构造的 actor；面板「负责人管理」与 HTTP 路由保留，旧“只能去面板换绑”提示更新为会话可用；同步工具 schema、README、技能手册、契约与测试。
- **人类注意力边界与任务责任提示补齐**：项目负责人管理基线新增“常规进展不主动逐条转述给人类，仅 P0/待决策/硬阻断/明确真人关口或用户明确要求即时”的低打扰边界；`report`/团队汇报/子代理回执明确为给 AI 项目负责人或派活方的工作指令，不是人类即时通知。用户未指定时，项目负责人可在开始时询问渠道；用户本人在当前会话明确要求将某类通知经指定 IM 发给本人的，可按该指示及范围直接发送，仅限本人、单向通知、不接回复、不构成审批/验收，无需每次重问；未指定或失败回主会话/工作台。常驻 IM 红线升 v3：新增本人通知例外，发给他人/群组/代发仍需逐次明确同意。渠道与发送仍由提示词驱动，不新增 action/tool/存储。节点、受管成员、常驻 Leader、verifier、cell、integrate、audit 的运行时任务提示补齐短角色责任与“不代签、不自行验收、最终接受归真人或明确关口”边界，不恢复整本角色手册。审批错误与工具提示改为“用户在本会话明确授权，由项目负责人理解本轮意图后调用 `cluster_user_action`，面板为替代入口”；非 `human_grant_required` 的 403 改为角色/权限/参数核对提示，不再误报为需要人类授权。不改变既有通知路由、P0/decision 防误入 inbox、当前轮真实用户消息校验或安全门，不新增插件级人类直发通道、timer、存储或开关。
- **插件用户可见 skill 拆为两个**：`agent-cluster`（治理/角色）与 `prompt-craft`（提示词/技能编写与盲测；正文与三份 reference 采用已盲测的 two-skill 候选，`prompt-hygiene-and-bench.md` 保留共享 §6 盲测方法）。`agent-cluster` SKILL 与 `full-manual.md` 不再列出移出的三份参考，改为指向 `prompt-craft` skill；`agent-cluster` SKILL 升至 v44（8616/8700 bytes），内部 `SKILL_VERSION` 同步为 44。安装器支持两个 skill：各自安装到 `~/.dsh/skills/<name>/` 与各自 `reference/*.md`，agent-cluster 沿用 `skill-owner.json` 兼容升级、prompt-craft 使用独立 marker；两端各自维护 HMR 多实例 claim、本地修改保护与未改副本清理。runtime-info 增加 `skills`（agent-cluster + prompt-craft），面板只读显示两个 skill 状态，启动日志报告两个安装结果；同步 hygiene 覆盖/锚点、bench、README、契约与回归测试。
- **节点级等待不阻塞独立分支 + 50 分钟真实进展提醒 + 等待提示词对齐**：`awaiting-human` outcome 只挂起节点及依赖闭包，不再立即把整个 campaign 置等待；`reconcile` 对 running 不安全节点转 deferred 后若闭包外仍有可推进分支则保持 running 并 schedule，旧 awaiting-human 在无待批审批/未批 high_risk 时恢复独立分支，不再整单误挂；待批审批/未批 high_risk 先于 restart-deferral 自动恢复检查，命中时保留问题与挂起节点、不调度，仅补投；`step`/`readyNodes`/`finalize` 在闭包外仍有可推进分支时继续调度，canary 首单元等待不触发 `CANARY_DEFERRED`、下游不被 `DEPENDENCY_UNSATISFIABLE` 误停批，只有整项只剩等待才整体收口；`answerQuestion`/`approve` 在 running 仍有独立分支时保持 running。首次工作池通知与补叫共用 `queueAdmissionBlock`，pending high_risk/非活动态不投递、不写 dispatch/账本、不记冷却。50 分钟提醒由 `campaign.updatedAt + inbox` 改为只读 `human-wait.js` 等待闭包与 `owner-progress.js` 独立分支真实进展指纹（节点/attempt、单元/工作池、团队交办/Leader 主动汇报、角色主动 report；排除 updatedAt/lastProgressAt/自动进度报告/提醒自身），团队交办通过真实 `teamAssign(planningHostTaskId)` 写入 `assignment.taskId`、真实 claim 写入 campaign 团队/交办关联字段；工作池条目只有被开放问题 `deferredTargets` 明确关联时才按人工等待，技术失败 `blocked`/`blockedAt` 不算，全池技术失败仍由 12 分钟空闲提醒兜底；通过 `steerSession` 主动送达在岗负责人（`source.kind="plugin-owner-progress-nudge"`），每 episode 最多 2 次成功送达、间隔≥60 分钟、失败不计数且 30 分钟后同 id 重试；仅成功才写 `campaign.project_owner.nudged` 与 `projectOwnerNudgeAt`，整项等待/停机/无目标/12 分钟空闲场景不触发。`steerSession` 同时校验 `agent.steer`/followup 真实回执，显式 `ok:false`/`accepted:false`/`delivered:false` 记失败不计数。12 分钟空闲提醒排除整项等待，删除“明确 paused 还是 stop”诱导，改为继续授权内可做下一步、等待分支保持挂起、不暂停其他工作、不重复催问。Owner 管理基线第 7 条、SKILL（v43，8654/8700 bytes）、在岗检查卡、压缩复习、DUTY 与 50 分钟/空闲提醒统一“可问但提问不停止其他工作、只挂依赖分支、其余继续、不轮询”，并补齐“问答/沉默不等于签字，high_risk/project_final/不可逆仍须用户本轮明示”；SKILL 硬预算统一为 8700 bytes；补齐状态机/提醒/提示词回归、runbook 与契约。
- **提醒投递三项 P1 修复**：① 工作池补叫只对可领取状态的池触发（campaign 为 `planned`/`running` 且无待批 `high_risk` 关口；`paused`/`awaiting-human`/`blocked`/`cancelled`/`deferred`/终态不再叫醒空闲 Leader），`notifyPoolLeaderForBatch` 同时检查 `ok:false` 与 `accepted:false`，拒绝/异常不记送达、按失败 5 分钟退避，确认接受才进入 30 分钟成功冷却；② 跨区临时会话结果/到期回传的 `sessionController.prompt` 回退统一按真实接受回执判定，不再假成功，并遵循项目负责人停机抑制（`steerSession` 抑制或抛错都不回退绕过）；③ pre-step 事件拉取首次见到会话以当前轮次 `turn/start` 为基线，旧轮次历史不回放、当前轮次尾部的 schedule/compaction/end 照常处理，游标推进去重。同步维护 runbook、工具/账本契约与 0045 规格并补回归测试；未改动在岗提醒协议、提示词基准/角色手册或 50 分钟提醒方案，不新增提醒周期 timer、持久状态或暗开关。
- **价值观按角色注入 core 短句 + 常驻红线两行注入**：角色 `prompt.context` 默认改用六条价值观各自的 `core` 短句（完整解释/可观察行为/反例只留 values 手册与面板价值观页），角色矩阵更新为 projectOwner 5 条（实事求是、第一性原理、当责、诚信守界、勤俭）、leader 5 条（实事求是、当责、诚信守界、勤俭、复盘）、planner 4 条（实事求是、第一性原理、当责、诚信守界）、worker 3 条、verifier 2 条、reduce/supervisor 3 条、auditor 2 条，所有角色都含 facts+integrity；campaignLead 同 leader、规划态同 planner。Owner 不再注入完整六条基线或要求派工手抄价值观，统一为「任务书只写任务/输入/doneWhen/写域/证据格式/停止边界」，带人参考改为可选；Owner/Lead 原生 `subagent`/`subagent_fork` 派出的工作子代理走 worker 价值观，独立 verifier 仍走 verifier。ownership core 补齐为「授权内主动补位，授权后不甩责；报告带证据、下一步、负责人与 ETA」（与完整 text 的报告口径一致）。常驻红线默认标题/原文更新为「对外发 IM 消息红线」短版（ID 不变、仍只允许单条、title/text 覆盖层可用、内置版本升到 2）；prompt 只注入两行短块 `【常驻红线 · 最高优先级】${title}\n${text}`，完整效力/定位/「不是技术拦截」说明留在面板帮助、文档与校验用展示块；短红线与 core 价值观经受管角色 `prompt.context` 实际到达项目负责人、团队 Leader、campaign 节点/执行体和原生工作子代理（不拼进 `nodePrompt`/交办正文，避免重复；跨区临时会话/ordinary/preOwner 不覆盖）。同步 values 手册 v10、lead 手册 v11、`VALUES_CORE_VERSION=6`、卫生检查语义/预算锚点、契约/runbook/面板文案与测试。新增 `dsh-plugin/scripts/export_prompt_excerpts.mjs`，从生产组装函数导出上述 `prompt.context` 最终文本、注册名/order 与调用来源，供独立盲读复跑（不手写提示词）。
- **active Owner 接入管理基线**：`lib/role-surface.js` 的 projectOwner 安装/清理流程以 `lib/project-owner-goal-surface.js#PROJECT_OWNER_MANAGEMENT_BASELINE_TEXT` 为单一来源注入 `agent-cluster:project-owner-management-baseline`（order 230，required），与常驻红线、core 价值观同批安装/释放，不调用 legacy 整套安装、不重复工具面/窄 schema/价值观；管理基线补上生产/不可逆变更任务书的写清风险、回滚/止损、负责人、ETA/恢复条件。导出脚本的 `[projectOwner]` 现为真实 role-surface runtime（含管理基线），旧 `[projectOwner:legacyManagementBaseline]` 仅保留旧 comparator/兼容核对，并补充 `nodePrompt(kind=verify)` 职责段导出。
- **在岗提醒升级为无例外强提醒**：项目负责人本人只可做简单且预计 5 分钟内能做完的工作，其余一律拆解并派工，用户要求“亲办/少量收尾”等也不算例外；在岗提醒连续忙碌满 5 分钟首次提醒，之后按成功送达时记录的连续忙碌进度再累计满 5 分钟重复（不按墙钟），已有 subagent/常驻团队或成功派工都不停止，只有确认 idle 才结束，提醒卡改为“拆解—构型—团队—复核”强检查并给出构型与团队、复核核对项。上下文压缩后的静默复习在当前 Owner 段忙碌满阈值且未 idle 时追加同一张在岗检查卡，不唤醒、不 steer、不计送达。负责人执行下沉自检保留 30 分钟窗口 ≥25 次直接执行且 0 次真实派工，真实派工只认成功回执（`subagent`/`subagent_fork`、`cluster_task start` 带 `items`/`teamId`/`planId`、`cluster_task plan` 带 `teamId`），文案改用同一张强检查卡。提醒仍走既有 supervisor tick + `steerSession`，成功送达才计数、失败同 id 重试，不新增提醒周期 timer、默认关闭开关或持久化状态，不拦截/暂停负责人工具，也没有“满 10 分钟暂停/拦截”硬门；内部 `SKILL_VERSION` 升到 41。

## 0.1.1 — 2026-12-29

修复内置 `agent-cluster` skill 的触发与首轮认领文案；发布补丁版本。

- **内置 skill 触发与首轮认领**：`agent-cluster` 描述明确仅人类指定项目负责人时加载；开头说明首个合法 `cluster_task start`（有规划团队时可用 `plan`）自动认领并承接首项任务；只读免建任务只适用于已有在岗负责人；工作区自动认领限定为同工作区真实用户根会话且无 active primary；内部 `SKILL_VERSION` 升到 40。
- **口径同步**：根与插件 README、MapReduce 参考、项目工作台规格和工具契约同步新措辞；SKILL 通过提示词卫生与 8700 字节硬预算。
- **版本与发布件**：包、运行时、面板版本、自托管市场索引与相关文档统一到 `0.1.1`，面板客户端重建。

## 0.1.0 — 2026-12-29

首个公开版本：npm [`dsh-agent-cluster@0.1.0`](https://www.npmjs.com/package/dsh-agent-cluster)，GitHub 仓库公开，MIT 许可。

- **开源发布与使用文档**：补齐根 README 与插件 README 的安装、项目负责人（主控）选择、第一句示例、审批/验收、面板与升级说明；新增 GitHub Actions CI（Node 22/24 运行全量门禁）与 `package-lock.json`。
- **插件市场材料**：新增自托管 format-1 索引（`dsh-plugin/market/index.json`）与生成器；补充 `dsh-plugin/screenshots.json`、GitHub 托管的 PNG 图标；重写 locale 的 `meta.title` / `meta.description` 并新增 `meta.detail` 16:9 通用流程配图；新增[插件市场收录与索引](docs/implementation/runbooks/market-listing.md) runbook。配图只表达通用流程，不含真实任务、会话或内部路径。
- **旧问题与外部 provider 边界**：彻底移除按选项标签推断 `effect`；新问题选项必须显式声明 `effect ∈ approve/revise/abandon`；旧问题中的无效选项不再渲染成可点击按钮或回答输入框，面板提示回项目负责人会话；非 continuable 外部 `subagentProvider` 自动回退旧激活路径。

- **真人交互改为 AI 原生**：新增仅项目负责人可见的 `cluster_user_action`，由模型理解用户本轮意图后提交 `action+intent`；引擎只核验 active 负责人与当前未结束回合的宿主 `source.kind=user + rpcId + 消息 id`，再用该消息构造 `human:message:<id>` 真人 actor 并调用既有 engine 方法。移除 `parseProjectOwnerConversationCommand` 与人类文本关键字表、移除 `ackReportByHumanMessage`/`findHumanConfirmation` 的文本匹配路径；`停`/`恢复` 保留为精确短令安全旁路（`inserted` 即时、按消息 id 去重）。非紧急动作不再由 `agent/inbox/inserted/claimed` 自动触发，排队编辑/删除不会提前执行；由模型在真实回合里调用工具。新增 journal 审计 `human_action.applied`/`human_action.rejected`（`intent`/消息 id/工具调用 id），拒绝/歧义返回可读结果由模型向用户澄清；公开面改为五工具，角色白名单、节点 deny、警卫、提示、README、契约与测试同步。补齐 `items + gates:["project_final"]` 在真人批准后的自动收口（此前停在 `planned`、仅重启恢复）。
- **常驻 Leader 首步工具面稳定**：协调器接管 `teamHire` 预装的健康 Leader 工具面时只认领所有权、不在 `agent/pre-step` 释放重装；仅认领当前引擎实例且完整 signature 匹配的面，跨 HMR/新引擎不复用旧闭包；修复新 Leader 首次 `cluster_task` 调用偶发 `UNKNOWN_TOOL`。
- **工作池 `project_final` 批准后自动收口**：`approve()` 批准真人关口后触发工作池收口检查；`items + gates:["project_final"]` 在全部项 verified、真人批准后自动完成，不再停到重启才补；批准前保持 `awaiting-human`。
- **工具回执契约修复**：`cluster_task action=next/complete` 的 `owner` 补齐宿主输出 schema 必填的 `role`（team/teamLeader、team-member/teamMember、session/projectOwner），避免 DSH 0.4 以 `INVALID_TOOL_OUTPUT` 拒收工作池领取/提交回执；新增按宿主官方 `output.schema` 校验真实工具返回值的回归测试。
- **默认 DSH 0.4 web profile 兼容（受限节点拒绝 CUA own-scoped 工具）**：受限节点/成员遇到宿主 `ui-cua` 的 `cua` / `cua_run_code` 时不再报 `tool_still_visible`，统一安装调用期 guard 拒绝并记录；未知 own-scoped 残留仍 fail-closed。
- **证据路径与工作池收口**：工作区内绝对路径证据经 realpath 归属规范化后参与 provenance 校验（工作区外/symlink 逃逸/`..`/跨 attempt/superseded/hash 不一致仍拒绝）；`items` 工作池全部生产项 `verified`（监督项已交付）后自动完成 campaign 收口（独立复核后走既有 finalize）；`high_risk` 真人关口未获批前 `next` 拒绝领取新工作项；只读监督项不参与生产/验收分母；工作区路径比较使用 canonical 路径。
- **面板模型覆盖**：「清除标记」现在真正删除该模型的覆盖条目（显式 null 删除），不再被合并语义写回。
- **已知边界**：`teamId` 交办只走 Leader completed 报告与终态回执，不映射为 `verified` / `accepted`，不进入独立复核生命周期（README 与工具契约已写明）；正常结束的工作台状态为「已结束（未独立复核）」，不再误报为受阻/失败。

- **首次使用与工具面加固**：项目工作台页头新增「资源」入口（模型强度、角色手册、并行度、实例信息与诊断）；强度未标记的失败提示指向「资源 → 模型强度」；修正 `boundary.writeScope` 工具描述，并清理面板中已退出公开面的工具/命令提示。案头报告确认与问题回答只保留面板直接操作，移除会引导调用旧工具的复制回复模板；现行契约文档同步去除旧工具指令与失效章节引用。
- **提醒投递加固**：同一 owner 的 fresh 与 overdue resend 在 60 秒 / 12 小时限速内公平轮转（仅成功投递占槽位），并发调用立即返回 `wake_in_flight`，多条 fresh 未投递项正确回报 `skipped`；peer 唤醒描述与真实校验保持一致。
- **运行时提醒文案去噪**：负责人执行/规则/指标、在岗、进度、闲时催办、上下文压缩后、定时主目标对齐、预算与团队补催等 Agent 可见文案改为只写可核查事实、行动建议与例外；移除「只提醒不拦截」「确定性提醒」「插件自动附加」等机制自述、内部计数/冷却与过细特例；契约与维护 runbook 同步文案卫生规范。
- **公开文档发布卫生**：修正 CLI `install` 误写与干净克隆门禁前置；清理公开文档中的内部证据路径、内部进度/日志/审阅台账/历史规格引用与内部迭代流水，保留现行契约与维护方法；统一公开版本口径为 0.1.0。
- **新增“工作沉淀与提示词 bench”内置参考**：随 skill 安装新增按需参考 `reference/skill-steward.md`（何时值得沉淀、沉淀到哪一层、改提示词与三层 bench、角色边界）；主 `SKILL.md` 与 `full-manual.md` 增指针/索引，Lead 手册增“沉淀与提示词边界”小节，负责人基线同步增加按内置沉淀指南过 bench 的触发；根 README 参考清单、docs/INDEX 运行期参考列表与三份方法 runbook 同步；主 SKILL 与 Lead 手册升版。
- **提醒机制纠偏**：在岗提醒按连续忙碌时长计，每段每人只提醒一次（默认 5 分钟，不周期重发）、跨自然日只清当日统计不重置忙碌段、成功送达才计数；上下文压缩后复习提醒先强调重新理解管理方法论与项目负责人职责；负责人快查边界与 lead 手册同步校正，维护手册补齐 P0 等待人工定期重投等全量矩阵与「inject 不唤醒 / inbox 非主动到达」分类。SKILL 与 lead 手册同步升版。

### 初始快照（0.1.0 基线）

- DSH plugin: deterministic agent-cluster governance engine (plan → dispatch → verify → integrate → finalize).
- Human attention protocol: p0 / decision / digest reports, report gate with ack, steer-based delivery.
- 项目负责人 layer: on-demand 项目负责人 registry, charter, persistent duty queue, 9 duty kinds, delivered → accepted/rejected lifecycle.
- Safety: fail-closed risk/write-mode/permission validation, independent verifier sessions, ledger hash chain, redlines metadata.
- Execution surfaces: session execution (observable in DSH) and subagent execution (top-level parent) with explicit, never-silent fallback.
- Panel: overview / 项目负责人 / attention / resources, decision grouping by signature/choice/notice, lifecycle retirement trail.
- Handbooks: role manuals shipped with the plugin, delivered per node; agent-cluster skill.
