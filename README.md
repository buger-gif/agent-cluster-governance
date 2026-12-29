# 集群治理（Agent Cluster）· agent-cluster-governance

**给 DeepSeek Harness（DSH）用的多 Agent 治理插件。** 人类给目标和关键边界；项目负责人调度，常驻团队与独立执行体干活，证据与账本留痕——治理靠状态机、队列、独立复核和 hash 链，而不是只靠提示词。

> 开源名：**集群治理（Agent Cluster）**——项目负责人调度、团队执行、独立复核、证据留痕；人类给目标和关键边界。插件包名为 `dsh-agent-cluster`。

**角色约定**：**人类委托人**（契约中也称「真人」）只给目标、边界与审批/验收；**项目负责人、团队、Leader 与执行体都是 Agent**，故事/拆解/排期/估算由 Agent 负责，不使用人日、人周、工作日历或上下班等人类估时逻辑，只用机器时间（timestamp、`deadlineAt`、租约、`tick`、周期）与预算/并发/依赖排程。

## 这是什么

- **公开面只有 5 个工具**：`cluster_task`（交办/规划/领取/交付/汇报/停止）、`cluster_team`（设撤团队）、`cluster_user_action`（项目负责人理解人类本轮意图后执行人工裁决/任务控制；引擎核验当前回合真实用户消息并留痕，不再按文本关键字猜指令）、`cluster_peers`（目录/收件箱）、`cluster_peer_send`（受限点对点协作）。旧 campaign 工具与独立汇报工具已退出公开面。
- **任务构型由字段推出**：`single` 单件、`items` 批量工作池、`schedule` 周期值守（watch）、`gates` 真人关口（gated）；`plan → start(planId)` 支持先规划后执行。
- **独立复核优先**：`delivered` 只是待独立复核；插件自动安排不同执行实体复核，通过记 `verified` 并不等于真人 `accepted`。
- **确定性与安全边界**：写域、审批、真人签字、停止条件、预算与并发上限由插件与项目规则共同约束；agent 不代签。
- **渐进披露**：常驻一页 SKILL + 按需 `reference/` + 角色手册；方法论与工具契约在 `docs/`。

当前实施状态、未完成项与验收口径以 [`dsh-plugin/README.md`](dsh-plugin/README.md) 与 [`docs/INDEX.md`](docs/INDEX.md) 为准；不宣称未经验收的生产可用。

> **公开工具面只有五个**：`cluster_task`、`cluster_team`、`cluster_user_action`、`cluster_peers`、`cluster_peer_send`。仓库 `docs/specs/contracts/` 的 v3/旧契约与部分历史 runbook 中出现的其他 `cluster_*` 是历史内部工具名，不再是可调用公开面，仅作历史设计依据；现行契约以 `tool-schemas-v4.md` 与 `0045` 为准。

## 目录

```
dsh-plugin/                          插件源码、测试、SKILL、脚本与面板
docs/architecture/                   架构与通信概览
docs/specs/contracts/                稳定接口契约（工具/状态/账本/执行）
docs/specs/active/                   当前实施规格
docs/implementation/runbooks/        开发、提示词卫生、SKILL 编写、升级回滚等 runbook
docs/methodology/                    最终方案与长跑治理方法论
```

## 快速验证（开发）

```bash
cd dsh-plugin
npm install        # 仅装开发依赖 acorn，供 gate 的复杂度检查用；不改 profile
npm test
bash scripts/gate.sh --quick
```

`npm test` 本身不依赖开发依赖（只跑内置测试）；`scripts/gate.sh --quick` 的复杂度检查需要 `acorn`，因此干净克隆后先 `npm install`。插件运行期零第三方依赖，`npm install` 只影响 `dsh-plugin/node_modules`，不改 DSH profile。

要求 Node `>=22.5`（开发/测试）；真实宿主联调需安装 DSH `0.4.0-rc.1+`（见 `dsh-plugin/package.json` 的 `engines.dsh`；旧 0.2.x 不在支持范围、未验证）。DSH `0.4.0-rc.1` 自身要求 Node `^24.22.3` 或 `>=26.13.1`。

## 安装

插件目前**未发布到 npm 或插件市场**，需要先 clone 本仓库，再从本地目录安装：

```bash
git clone https://github.com/buger-gif/agent-cluster-governance.git
cd agent-cluster-governance
```

1. 准备：git、pnpm；按上面的 Node 版本要求准备 DSH `0.4.0-rc.1+`。
2. 任选一种安装入口：
   - **桌面端**：打开 **Plugins → Add plugin**，选择本地 `dsh-plugin/` 目录的绝对路径（例如 `<仓库绝对路径>/dsh-plugin`）。
   - **在 DSH 里让 agent 调插件管理**：`plugin_manager action=install_bundle target=<仓库绝对路径>/dsh-plugin`。
   - **非 Desktop 的 CLI profile**：`dsh plugin --profile <name> add <仓库绝对路径>/dsh-plugin`。
   
   注意：`dsh plugin --profile <name> install` 不是安装插件的命令（`install` 会透传给 pnpm install，不会新增插件依赖）；Desktop profile 也不能这样安装。不要手改 profile 文件。
3. 安装后刷新 Web GUI，在左侧导航找到「集群治理」入口（具体位置以当前客户端为准）。

升级/回滚走插件管理通道；未上架前没有自动更新。

### 首次使用

- **先人工标记模型强度**：至少一个模型需由人类在「集群治理」面板的「资源 → 模型强度」手动标记 tier（面板右上「资源」按钮 → 模型强度；路径以当前客户端为准）。插件不会按模型名自动推断能力；未标记时自动选型 fail-closed，任务会 `blocked`（强度未标记）。若任务或宿主会话已显式指定模型（且该模型在目录中可用/角色允许），则不走自动选型，也不要求人工 tier 标注；只有需要插件自动选型的节点依赖人工标记的 tier。
- 其余可选配置以当前面板与 `docs/specs/contracts/` 为准；模型强度与角色手册是实例级共享配置。

## 行为边界（0.2.0 preview）

- **`teamId` 交办不进入独立复核**：向现有团队交办单件走常驻 Leader 的 `kind=completed` 报告与终态回执，不等于 `verified` 或真人 `accepted`；工作台显示为「已结束（未独立复核）」，不是受阻/失败。需要逐项独立复核并以 `verified` 收口，请使用 `items` 工作池或 `planId` 工作池。
- **默认 web profile 的 `ui-cua`**：DSH 0.4 默认 web profile 启用 `ui-cua` 时无需关闭；插件受限节点/成员会自动隐藏或拒绝调用宿主 CUA 工具，宿主无可用拦截手段时节点 fail-closed。未登记的其它 own-scoped 宿主工具仍按 `tool_still_visible` fail-closed。
- **证据路径**：优先写工作区相对路径；工作区内绝对路径按 realpath 归属规范化后校验，工作区外路径不作为交付证据；默认状态目录在工作区外，插件/宿主状态文件与账本不应作为交付证据。

## 方法论（核心文档）

- [SKILL 极简迭代与 bench](docs/implementation/runbooks/skill-prompt-lean-bench.md)：知识边界三分法（已知/未知/不确定必 bench）、三层 bench、多版择优。
- [项目 Skill 编写方法论](docs/implementation/runbooks/skill-authoring-methodology.md)：何时写 skill、结构、盲读评测、多 skill 治理与检查单。
- [提示词卫生](docs/implementation/runbooks/skill-hygiene.md) 与 [开发流程](docs/implementation/runbooks/development-workflow.md)。
- [提醒与催办机制维护](docs/implementation/runbooks/reminder-mechanisms.md)：在岗提醒、负责人自检、压缩后复习、入箱留存与维护检查单。
- [Agent 集群治理最终方案](docs/methodology/agent-cluster-final-plan.md)。
- 安装后运行期可达的参考（随 skill 安装，不默认注入）：`reference/full-manual.md` 索引 → `mapreduce.md`、`agent-scheduling.md`、`skill-steward.md`、`project-skill-authoring.md`、`prompt-hygiene-and-bench.md`、`project-owner-ops.md`；公开快照的 `docs/implementation/runbooks/` 保留运行/维护 runbook 与契约，但不含内部进度、验收日志、审阅台账与历史规格。

- [Agent-native 故事、排期与估算](docs/implementation/runbooks/agent-native-planning-and-scheduling.md)：人类委托人不估工时，排期/估算由 Agent 用机器时间、预算、并发与依赖负责。

## 许可与协作

MIT License（见 `LICENSE`）；部分适配代码来自 cyber-im-avatar，见 `NOTICE`。贡献见 `CONTRIBUTING.md`；漏洞报告见 `SECURITY.md`。
本仓库为公开快照：不包含内部运行报告、日志、私有工作笔记与真实业务数据；测试中的路径、域名均为示例值。
