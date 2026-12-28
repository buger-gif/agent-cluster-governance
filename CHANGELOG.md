# Changelog

## 未发布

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
