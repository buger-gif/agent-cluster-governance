# 文档索引（公开快照）
> **安装后运行期可达**：插件安装 `dsh-plugin/skill/agent-cluster/SKILL.md` + `reference/*.md`（`full-manual.md` 索引）与 `dsh-plugin/skill/prompt-craft/SKILL.md` + `reference/*.md`，以及按角色注入的手册；已装 Agent 不读本仓库 `docs/`。运行期参考：agent-cluster 的 `agent-scheduling.md`、`project-owner-ops.md`、`mapreduce.md`；prompt-craft 的 `project-skill-authoring.md`、`prompt-hygiene-and-bench.md`、`skill-steward.md`。公开快照包含运行/维护 runbook 与契约，但不含内部进度、验收日志、审阅台账与历史规格。


> **当前可调用公开工具只有 `cluster_task` / `cluster_team` / `cluster_user_action` / `cluster_peers` / `cluster_peer_send`**。`docs/specs/contracts/` 中 v3/旧契约与部分历史 runbook 里的其他 `cluster_*` 是历史内部工具名，不再是可调用公开面，仅作历史设计依据；以 `tool-schemas-v4.md` 与 `0045` 为现行口径。

- [架构概览](architecture/overview.md) / [Agent 通信](architecture/agent-communication.md)
- [最终方案](methodology/agent-cluster-final-plan.md)
- 契约：`specs/contracts/`（工具 schema、状态文件、账本事件、执行器、面板等稳定接口）
- 实施规格：`specs/active/0045-native-project-workbench.md`（唯一终局规格；`specs/active/0001-agent-cluster-plugin.md` 为历史总纲，已被 0045 取代）
- 开发与流程 runbook：`implementation/runbooks/development-workflow.md`
- 提示词/SKILL 方法：`implementation/runbooks/skill-hygiene.md`、`skill-prompt-lean-bench.md`、`skill-authoring-methodology.md`
- 其他运行手册：`implementation/runbooks/` 下 project-rule-packs、project-owner-collaboration-and-internalization、project-owner-handover、desktop-validation、plugin-upgrade-rollback、package、market-listing、storage-migration、quarantine-recovery、panel-build、reminder-mechanisms

> 本快照不包含内部验收报告、运行日志、内部进度与审阅台账、历史规格与真实项目材料；完整开发历史不在公开镜像中。需要追溯时以本仓库现行契约、runbook 与测试为准。
- Agent-native 故事/排期/估算：`implementation/runbooks/agent-native-planning-and-scheduling.md`
