# 集群治理（Agent Cluster）· agent-cluster-governance

**给 DeepSeek Harness（DSH）用的多 Agent 治理插件。** 人类给目标和关键边界；项目负责人调度，常驻团队与独立执行体干活，证据与账本留痕——治理靠状态机、队列、独立复核和 hash 链，而不是只靠提示词。

> 开源名：**集群治理（Agent Cluster）**——项目负责人调度、团队执行、独立复核、证据留痕；人类给目标和关键边界。插件包名为 `dsh-agent-cluster`。

**角色约定**：**人类委托人**（契约中也称「真人」）只给目标、边界与审批/验收；**项目负责人、团队、Leader 与执行体都是 Agent**，故事/拆解/排期/估算由 Agent 负责，不使用人日、人周、工作日历或上下班等人类估时逻辑，只用机器时间（timestamp、`deadlineAt`、租约、`tick`、周期）与预算/并发/依赖排程。

## 这是什么

- **公开面只有 4 个工具**：`cluster_task`（交办/规划/领取/交付/汇报/停止）、`cluster_team`（设撤团队）、`cluster_peers`（目录/收件箱）、`cluster_peer_send`（受限点对点协作）。旧 campaign 工具与独立汇报工具已退出公开面。
- **任务构型由字段推出**：`single` 单件、`items` 批量工作池、`schedule` 周期值守（watch）、`gates` 真人关口（gated）；`plan → start(planId)` 支持先规划后执行。
- **独立复核优先**：`delivered` 只是待独立复核；插件自动安排不同执行实体复核，通过记 `verified` 并不等于真人 `accepted`。
- **确定性与安全边界**：写域、审批、真人签字、停止条件、预算与并发上限由插件与项目规则共同约束；agent 不代签。
- **渐进披露**：常驻一页 SKILL + 按需 `reference/` + 角色手册；方法论与工具契约在 `docs/`。

当前实施状态、未完成项与验收口径以 [`dsh-plugin/README.md`](dsh-plugin/README.md) 与 [`docs/INDEX.md`](docs/INDEX.md) 为准；不宣称未经验收的生产可用。

## 目录

```
dsh-plugin/                          插件源码、测试、SKILL、脚本与面板
docs/architecture/                   架构与通信概览
docs/specs/contracts/                稳定接口契约（工具/状态/账本/执行）
docs/specs/active/                   当前实施规格
docs/implementation/runbooks/        开发、提示词卫生、SKILL 编写、发布会话等 runbook
docs/methodology/                    最终方案与长跑治理方法论
```

## 快速验证（开发）

```bash
cd dsh-plugin
npm test
bash scripts/gate.sh --quick
```

要求 Node 22+；真实宿主联调需安装 DSH。安装/升级通过 DSH 插件管理完成，不手改 profile。安装后在 Web GUI 右侧栏出现「集群治理」页签。

## 方法论（核心文档）

- [SKILL 极简迭代与 bench](docs/implementation/runbooks/skill-prompt-lean-bench.md)：知识边界三分法（已知/未知/不确定必 bench）、三层 bench、多版择优。
- [项目 Skill 编写方法论](docs/implementation/runbooks/skill-authoring-methodology.md)：何时写 skill、结构、盲读评测、多 skill 治理与检查单。
- [提示词卫生](docs/implementation/runbooks/skill-hygiene.md) 与 [开发流程](docs/implementation/runbooks/development-workflow.md)。
- [提醒与催办机制维护](docs/implementation/runbooks/reminder-mechanisms.md)：在岗提醒、负责人自检、压缩后复习、入箱留存与维护检查单。
- [Agent 集群治理最终方案](docs/methodology/agent-cluster-final-plan.md)。
- 安装后运行期可达的参考（随 skill 安装，不默认注入）：`reference/full-manual.md` 索引 → `mapreduce.md`、`agent-scheduling.md`、`skill-steward.md`、`project-skill-authoring.md`、`prompt-hygiene-and-bench.md`、`project-owner-ops.md`；仓库 runbook 为完整维护版。

- [Agent-native 故事、排期与估算](docs/implementation/runbooks/agent-native-planning-and-scheduling.md)：人类委托人不估工时，排期/估算由 Agent 用机器时间、预算、并发与依赖负责。

## 许可与协作

MIT License（见 `LICENSE`）；贡献见 `CONTRIBUTING.md`；漏洞报告见 `SECURITY.md`。
本仓库为公开快照：不包含内部运行报告、日志、私有工作笔记与真实业务数据；测试中的路径、域名均为示例值。
