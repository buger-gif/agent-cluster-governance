# Changelog

## 0.2.0 — 未发布

- **首次使用与工具面加固**：项目工作台页头新增「资源」入口（模型强度、角色手册、并行度、实例信息与诊断）；强度未标记的失败提示指向「资源 → 模型强度」；修正 `boundary.writeScope` 工具描述，并清理面板中已退出公开面的工具/命令提示。案头报告确认与问题回答只保留面板直接操作，移除会引导调用旧工具的复制回复模板；现行契约文档同步去除旧工具指令与失效章节引用。
- **提醒投递加固**：同一 owner 的 fresh 与 overdue resend 在 60 秒 / 12 小时限速内公平轮转（仅成功投递占槽位），并发调用立即返回 `wake_in_flight`，多条 fresh 未投递项正确回报 `skipped`；peer 唤醒描述与真实校验保持一致。
- **公开文档发布卫生**：安装说明改为本地目录/插件管理安装（未上架 npm/插件市场），修正 CLI `install` 误写与干净克隆门禁前置；清理公开文档中的内部证据路径、内部进度/日志/审阅台账/历史规格引用与内部迭代流水，保留现行契约与维护方法；统一公开版本口径为 0.2.0。
- **新增“工作沉淀与提示词 bench”内置参考**：随 skill 安装新增按需参考 `reference/skill-steward.md`（何时值得沉淀、沉淀到哪一层、改提示词与三层 bench、角色边界）；主 `SKILL.md` 与 `full-manual.md` 增指针/索引，Lead 手册增“沉淀与提示词边界”小节，负责人基线同步增加按内置沉淀指南过 bench 的触发；根 README 参考清单、docs/INDEX 运行期参考列表与三份方法 runbook 同步；主 SKILL 与 Lead 手册升版。
- **提醒机制纠偏**：在岗提醒按连续忙碌时长计，每段每人只提醒一次（默认 5 分钟，不周期重发）、跨自然日只清当日统计不重置忙碌段、成功送达才计数；上下文压缩后复习提醒先强调重新理解管理方法论与项目负责人职责；负责人快查边界与 lead 手册同步校正，维护手册补齐 P0 等待人工定期重投等全量矩阵与「inject 不唤醒 / inbox 非主动到达」分类。SKILL 与 lead 手册同步升版。

## 0.1.0 — initial public snapshot

- DSH plugin: deterministic agent-cluster governance engine (plan → dispatch → verify → integrate → finalize).
- Human attention protocol: p0 / decision / digest reports, report gate with ack, steer-based delivery.
- 项目负责人 layer: on-demand 项目负责人 registry, charter, persistent duty queue, 9 duty kinds, delivered → accepted/rejected lifecycle.
- Safety: fail-closed risk/write-mode/permission validation, independent verifier sessions, ledger hash chain, redlines metadata.
- Execution surfaces: session execution (observable in DSH) and subagent execution (top-level parent) with explicit, never-silent fallback.
- Panel: overview / 项目负责人 / attention / resources, decision grouping by signature/choice/notice, lifecycle retirement trail.
- Handbooks: role manuals shipped with the plugin, delivered per node; agent-cluster skill.
