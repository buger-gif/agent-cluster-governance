# dsh-agent-cluster

《Agent 集群治理最终方案》的 DSH 插件实现：**人类只交代目标和关键边界，项目负责人调度，各角色会话执行，证据与账本留痕**。

当前任务主链路沿用 [0045 — 原生项目工作台与简单任务流](../docs/specs/active/0045-native-project-workbench.md)；角色工具面、上下文与模型/团队入参规则按 0046 与 0047 的覆盖条款（见 `docs/specs/contracts/tool-schemas-v4.md`）。0045/0046 均未完成最终人类验收；未接通或未验收能力不写成已验收，实际行为以当前工具 schema 与实测为准。

> 对外称谓统一为「项目负责人」；`projectOwner` 等内部标识仅为兼容与审计保留，不是对人类的称谓。

## 当前公开面：四个工具

| 工具 | 动作 | 使用方 | 用途 |
| --- | --- | --- | --- |
| `cluster_task` | `plan / start / list / view / next / complete / report / stop / resume` | 项目负责人、常驻 Leader、reduce 等按真实角色裁剪的执行者 | 交办、规划、领取、交付、独立复核、汇报、停止与恢复 |
| `cluster_team` | `hire / list / resize / fire` | 仅项目负责人 | 常驻团队与 Leader 的设岗、名册、编制和撤岗 |
| `cluster_peers` | `directory`（缺省）/ `inbox` | 受限 active peer 目录与本人收件 | 可联系范围的窄协作目录（项目负责人另见他区在岗项目负责人）、直发/抄送收件箱只读抽检 |
| `cluster_peer_send` | — | 受限点对点发送 | 同工作区 active peer 之间或跨区项目负责人↔项目负责人发协调/取证信息；supervisor 目标 `leadId` 来自监督任务输入 |

- 公开面只有这四个工具；其他管理工具、独立团队报告工具与旧 `/cluster` 命令均不在注册面。历史文档/归档只用于追溯，不能当新增调用依据。
- 公开 schema 不含内部拓扑、手册或账本选择；`start` 的构型由 `items/schedule/gates` 字段推导，显式执行/团队模型可用可选 `model` 指定。幂等键、revision、领取租约、inputHash、outputDir 由插件内部生成，Agent 不填。
- 当前 `task-entry` 已接通单件、`items` 批量、`schedule`（watch，绑定宿主周期唤醒 owner 会话）与 `gates`（`high_risk`/`project_final` 真人关口）；精确组合边界见 `docs/specs/contracts/tool-schemas-v4.md`。`plan`、`start(planId)`、`next/complete`、`report`、`stop`、`resume` 有对应接线，角色可用性以当前调用者角色与实测为准。
- 详细字段与权限矩阵见 [工具契约 v4](../docs/specs/contracts/tool-schemas-v4.md) 与 0045；两者冲突时以 0045 为准。

## 工作方式（0045）

- **单件**：`cluster_task action=start` 传 `goal/doneWhen/boundary`，由 owner 执行；`complete(delivered)` 后自动派不同执行实体独立复核，通过记 `verified`。`verified`、QA PASS 与真人 `accepted` 分开留证，工作项默认以 `verified` 收口。
- **批量**：`start` 传非空 `items` 建原生工作池（**要求当前工作区已有 `active` 常驻团队领取**，否则 422 `TASK_POOL_NO_CLAIMANT`；无团队时可先 `cluster_team hire` 或不带 `items` 用单件 `start`）；`next` 原子领取一项，`complete` 以 `delivered | blocked | released` 收口，池项独立复核通过记 `verified` 并解锁下游。不带 `items` 的普通单件走经典 campaign 路径，复核通过后引擎内部 unit 状态字段名为 `accepted`（不代表真人已签收）。
- **规划**：项目负责人用 `plan`（指定项目内 `teamId`）把复杂拆解交给规划团队；规划团队交付 `WorkPlan` 后，用 `start(planId)` 启用。
- **团队**：每项目默认并行度限额为 5 个 active/draining 常驻团队（项目工作台可由人类按项目调高或调低；调低不杀既有团队/在飞，只有新增达到或超过限额时拒绝）；`retired` 不占名额，draining 仍计数；每队长期 `maxWorkers` 为 1..64（结构安全上限，不是并行配额），Leader 不占 worker 名额；`workerLimit` 0..64，`0` 表示本轮 Leader 本人执行；Session 内 DSH 原生 subagent 与临时会话不占项目团队名额。配置损坏 fail-closed，*不*静默回默认。
- **边界**：`boundary` 的写域、token、时限与 `workerLimit` 由真实权限、预算与队列执行，不只写提示词。默认全部锁定在调用者本地工作区；跨区仅项目负责人经 `cluster_peer_send` 协作，或在目标区确无项目负责人时用 `start(workspaceId + objective/reason/expiresAt/sponsor)` 创建限时单次特殊临时会话。
- **人类注意力**：人类只看自己点名的结果、关键指标与真人关口；小工作项由独立 `verified` 收口，不进入逐项人类验收。真人签字只走真实人类入口，agent 不能代签。

## 安装

```bash
# 在 dsh 实例所在的 profile 里（profile 目录内 package.json 声明依赖）
dsh plugin --profile <name> install
# 或直接用 plugin_manager 安装绝对目录
```

安装后在 Web GUI 右侧栏出现「集群治理」页签，侧边栏底部出现入口胶囊；安装/升级/回滚只走 `plugin_manager`，不手改 profile 或产物。常规使用无需额外配置；可选配置键以 `dsh-plugin/lib/index.js` 的 `RUNTIME_CONFIG_KEYS` 为准，`stateDir` 默认 `<DSH_HOME>/storages/agent-cluster`。

## 面板与状态

- 面板是只读观察与人工关口入口，优先读取同源 `/api/workbench`（详情按需懒加载；旧服务端回退时才读 `/api/state`），展示项目、工作卡、证据指针与人类需要拍板的事项；具体可见项以当前面板实现和 0045 验收为准。面板只做展示与同源 POST，不做业务判断。
- 运行期状态只写 `stateDir`：任务与工作池的持久状态、团队/项目负责人名册、报告与 hash 链账本、证据指针；结构见 `docs/specs/contracts/state-files.md`、`engine-storage-v3.md` 与 `ledger-events.md`。仓库不保存运行期状态。

## 开发

```bash
cd dsh-plugin
npm test                    # node --test tests/*.test.js（用例数以当前输出为准）
npm run build               # 将 web/panel.js 内联进 lib/client.js
npm run gate                # 语法 + 产物一致性 + 技能卫生体检 + 单测 + 清单
```

`gate.sh --quick` 在单测前自动运行 `node scripts/check_skill_hygiene.js`（版本链/术语/关键语义/体量预算），任一项失败即阻断；发布/热加载前还须按 `docs/implementation/runbooks/skill-hygiene.md` 独立审阅并登记台账。本轮文档不固化历史测试计数；测试与门禁是否通过以当前实际输出为准。

## 文档入口

- 唯一实施规格：[0045 — 原生项目工作台与简单任务流](../docs/specs/active/0045-native-project-workbench.md)
- 公开工具契约：[tool-schemas-v4.md](../docs/specs/contracts/tool-schemas-v4.md)
- 提醒与催办维护：[reminder-mechanisms.md](../docs/implementation/runbooks/reminder-mechanisms.md)
- 文档导航：[docs/INDEX.md](../docs/INDEX.md)；架构：[docs/architecture/overview.md](../docs/architecture/overview.md)
- 契约、字段与持久结构的权威以 active 规格与 `docs/specs/contracts/` 为准；历史归档不是现行规则。

## 治理硬规则（实现层）

1. **人类最终负责**：审批、验收与不可逆动作只能由真人签；agent 不得代签或把工具调用成功写成真人接受。
2. **证据外置**：结果、独立复核、报告、验收与变更写入证据与 hash 链账本，不依赖对话记忆。
3. **独立复核**：`producerSession != verifierSession` 的独立复核后才能 `verified`；`verified` 不等于 `accepted`。
4. **fail-closed**：未知角色、跨区、越权、错误 owner、过期 claim、越界写与非法参数一律结构化拒绝，不猜。
5. **单写者**：共享写与队列领取/提交走单一写者路径，内部有 owner、fencing 与幂等键，不靠提示词互斥。
6. **默认本地**：工作区、团队、执行体与证据默认锁定在项目工作区；跨区只走 0045 允许的两种路径。
7. **不开暗开关**：能力按当前角色直接可用，不新增默认关闭、需人工打开的功能开关。

## 许可

MIT（见仓库根 `LICENSE`）。

## 安装后的 skill 参考（按需，不默认注入）

安装后 `~/.dsh/skills/agent-cluster/` 下包含 `SKILL.md` 与 `reference/*.md`；`reference/full-manual.md` 是索引：

- `mapreduce.md`：MapReduce 标准
- `agent-scheduling.md`：Agent-native 排期与角色
- `skill-steward.md`：工作沉淀与提示词 bench 指南
- `project-skill-authoring.md`：项目 skill 编写与评测
- `prompt-hygiene-and-bench.md`：提示词卫生与 bench
- `project-owner-ops.md`：负责人交接/经营报告/协作/规则包

仓库 `docs/implementation/runbooks/` 为完整维护版；安装后的 Agent 只依赖已装 SKILL、reference 与按角色注入的手册。

## 威胁模型与“真人签字”的真实含义

本插件的回环地址校验、Host/Origin 校验、panel token 和审批状态机，是**防止误操作、串会话和未授权网页跨站请求的治理护栏与审计归因机制**，不是隔离本机恶意进程的安全沙箱。

一旦某个 Agent（或任意本地脚本）被授予本机完整执行能力（例如可执行 shell / 读取本机文件 / 发起本地网络请求），它就可以读取本地 token、请求回环接口并模拟面板请求，从而绕过所有仅基于本机回环的身份与权限管控。这是「Agent 拥有全电脑能力」的固有属性，不是插件能独自消除的。

因此，文档与界面中的「真人审批 / 真人验收」指**治理流程上要求由真人做出决定**，不代表在技术上能阻止一个已拥有全机权限的 Agent 代发请求。涉及不可逆线上操作的场景，必须结合工作区权限最小化、外部审批流或人工物理确认兜底；插件账本负责如实记录 actor 来源与 trust 标记。
