# 文档索引（公开快照）
> **安装后运行期可达**：插件安装后只装 `dsh-plugin/skill/agent-cluster/SKILL.md` + `reference/*.md`（`full-manual.md` 索引）与按角色注入的手册；已装 Agent 不读本仓库 `docs/`。运行期参考已随 skill 安装：`agent-scheduling.md`、`skill-steward.md`、`project-skill-authoring.md`、`prompt-hygiene-and-bench.md`、`project-owner-ops.md`、`mapreduce.md`。本仓库 runbook 为完整维护版。


- [架构概览](architecture/overview.md) / [Agent 通信](architecture/agent-communication.md)
- [最终方案](methodology/agent-cluster-final-plan.md)
- 契约：`specs/contracts/`（工具 schema、状态文件、账本事件、执行器、面板等稳定接口）
- 实施规格：`specs/active/0045-native-project-workbench.md`、`specs/active/0001-agent-cluster-plugin.md`
- 开发与流程 runbook：`implementation/runbooks/development-workflow.md`
- 提示词/SKILL 方法：`implementation/runbooks/skill-hygiene.md`、`skill-prompt-lean-bench.md`、`skill-authoring-methodology.md`
- 其他运行手册：`implementation/runbooks/` 下 project-rule-packs、project-owner-collaboration-and-internalization、project-owner-handover、desktop-validation、plugin-upgrade-rollback、package、storage-migration、quarantine-recovery、panel-build、reminder-mechanisms

> 本快照不包含内部验收报告、运行日志、PROGRESS、内部注册表与真实项目材料；完整开发历史不在公开镜像中。
- Agent-native 故事/排期/估算：`implementation/runbooks/agent-native-planning-and-scheduling.md`
