# Changelog

## 未发布

- 暂无；下一个版本在此登记。

## 0.1.1 — 2026-12-29

修复内置 `agent-cluster` skill 的触发与首轮认领文案；发布补丁版本。

- **内置 skill 触发与首轮认领**：`agent-cluster` 描述明确仅人类指定项目负责人时加载；开头说明首个合法 `cluster_task start`（有规划团队时可用 `plan`）自动认领并承接首项任务；只读免建任务只适用于已有在岗负责人；工作区自动认领限定为同工作区真实用户根会话且无 active primary；内部 `SKILL_VERSION` 升到 40。
- **口径同步**：根与插件 README、MapReduce 参考、项目工作台规格和工具契约同步新措辞；SKILL 保持 8698/9000 bytes，继续通过提示词卫生与 8700 字节硬预算。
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
