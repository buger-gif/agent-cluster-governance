# dsh-agent-cluster

《Agent 集群治理最终方案》的 DSH 插件实现：**人类只交代目标和关键边界，项目负责人调度，各角色会话执行，证据与账本留痕**。

> **当前版本：`0.1.1`（公开预览补丁）** · npm [`dsh-agent-cluster@0.1.1`](https://www.npmjs.com/package/dsh-agent-cluster) · 要求 DSH `0.4.0-rc.1+`。尚未完成最终人类验收，不宣称生产可用。

![Agent Cluster 流程示意](https://raw.githubusercontent.com/buger-gif/agent-cluster-governance/main/dsh-plugin/docs/images/overview.png)

当前任务主链路沿用 [0045 — 原生项目工作台与简单任务流](../docs/specs/active/0045-native-project-workbench.md)；公开工具契约见 `docs/specs/contracts/tool-schemas-v4.md`。0045 未完成最终人类验收；未接通或未验收能力不写成已验收，实际行为以当前工具 schema 与实测为准。

> 对外称谓统一为「项目负责人」；`projectOwner` 等内部标识仅为兼容与审计保留，不是对人类的称谓。

## 快速开始

1. 在 DSH 会话里安装（或通过同等的插件管理入口）：

   ```text
   plugin_manager action=install_bundle target=dsh-agent-cluster@0.1.1
   ```

2. 打开目标工作区的会话，用 DSH 的模型选择器选好你想让**主控**使用的模型。这个插件里主控叫**项目负责人**：它不是后台服务，而是你在目标工作区发起治理的那个 agent 会话。
3. 在会话里说：「你现在是这个项目的负责人，去集群治理那边注册一下。」然后直接口述任务。该工作区还没有在岗 `primary` 项目负责人时，**首个参数合法的 `plan`/`start` 会自动认领 `primary`**；同一工作区只有一个 primary，已有在岗负责人时后来会话不会顶替。当前没有单独的「注册」工具；如果面板/名册里还没有出现负责人，让它先发起一个最小任务（如只读规划）完成登记。
4. 注册后就可以自然对话，例如：「先读一下这个仓库，给我一个执行计划，不要改代码」或「把这个 bug 修掉，只改 `src/`，完成后独立复核」。负责人会自己拆解、下发、复核和收口。

5. 需要批准、回答或验收时，在会话里继续说人话，或在左侧「集群治理」面板的「待决策」里操作。模型会理解当前回合的真人意图并调用 `cluster_user_action`；`verified` 不等于你 `accepted`。

想更换主控：先按 [项目负责人交接 runbook](../docs/implementation/runbooks/project-owner-handover.md) 交清，再在负责人会话里明确要求撤销/更任（由负责人调用 `cluster_user_action action=revoke_project_owner`）或在面板「项目负责人名册身份管理」撤销旧主负责人，最后由新会话在目标工作区发起任务自动认领；接手的在岗 primary 可在会话中用 `cluster_user_action action=rebind_supervisor` 逐单换绑旧任务。仅关闭旧会话不保证自动释放主控位。

更完整的安装、主控选择、第一句话、审批和面板说明见[仓库根 README](https://github.com/buger-gif/agent-cluster-governance#readme)。

## 当前公开面：五个工具

| 工具 | 动作 | 使用方 | 用途 |
| --- | --- | --- | --- |
| `cluster_task` | `plan / start / list / view / next / complete / report / stop / resume` | 项目负责人、常驻 Leader、reduce 等按真实角色裁剪的执行者 | 交办、规划、领取、交付、独立复核、汇报、停止与恢复 |
| `cluster_team` | `hire / list / resize / fire` | 仅项目负责人 | 常驻团队与 Leader 的设岗、名册、编制和撤岗 |
| `cluster_user_action` | 人工动作枚举（见下） | **仅项目负责人** | 理解用户本轮意图后执行人工裁决与任务控制；引擎核验当前回合真人消息并记录 `intent`/消息 id/工具调用 id |
| `cluster_peers` | `directory`（缺省）/ `inbox` | 受限 active peer 目录与本人收件 | 可联系范围的窄协作目录（项目负责人另见他区在岗项目负责人）、直发/抄送收件箱只读抽检 |
| `cluster_peer_send` | — | 受限点对点发送 | 同工作区 active peer 之间或跨区项目负责人↔项目负责人发协调/取证信息；supervisor 目标 `leadId` 来自监督任务输入 |

- 公开面只有这五个工具；其他管理工具、独立团队报告工具与旧 `/cluster` 命令均不在注册面。历史文档/归档只用于追溯，不能当新增调用依据。
- 公开 schema 不含内部拓扑、手册或账本选择；`start` 的构型由 `items/schedule/gates` 字段推导，显式执行/团队模型可用可选 `model` 指定。幂等键、revision、领取租约、inputHash、outputDir 由插件内部生成，Agent 不填。
- 当前 `task-entry` 已接通单件、`items` 批量、`schedule`（watch，绑定宿主周期唤醒 owner 会话）与 `gates`（`high_risk`/`project_final` 真人关口）；精确组合边界见 `docs/specs/contracts/tool-schemas-v4.md`。`plan`、`start(planId)`、`next/complete`、`report`、`stop`、`resume` 有对应接线，角色可用性以当前调用者角色与实测为准。
- 详细字段与权限矩阵见 [工具契约 v4](../docs/specs/contracts/tool-schemas-v4.md) 与 0045；两者冲突时以 0045 为准。

## 工作方式（0045）

- **单件**：`cluster_task action=start` 传 `goal/doneWhen/boundary`，由 owner 执行；`complete(delivered)` 后自动派不同执行实体独立复核，通过记 `verified`。`verified`、QA PASS 与真人 `accepted` 分开留证，工作项默认以 `verified` 收口。
- **批量**：`start` 传非空 `items` 建原生工作池（**要求当前工作区已有 `active` 常驻团队领取**，否则 422 `TASK_POOL_NO_CLAIMANT`；无团队时可先 `cluster_team hire` 或不带 `items` 用单件 `start`）；`next` 原子领取一项，`complete` 以 `delivered | blocked | released` 收口，池项独立复核通过记 `verified` 并解锁下游。不带 `items` 的普通单件走经典 campaign 路径，复核通过后引擎内部 unit 状态字段名为 `accepted`（不代表真人已签收）。
- **规划**：项目负责人用 `plan`（指定项目内 `teamId`）把复杂拆解交给规划团队；规划团队交付 `WorkPlan` 后，用 `start(planId)` 启用。
- **团队**：每项目默认并行度限额为 5 个 active/draining 常驻团队（项目工作台可由人类按项目调高或调低；调低不杀既有团队/在飞，只有新增达到或超过限额时拒绝）；`retired` 不占名额，draining 仍计数；每队长期 `maxWorkers` 为 1..64（结构安全上限，不是并行配额），Leader 不占 worker 名额；`workerLimit` 0..64，`0` 表示本轮 Leader 本人执行；Session 内 DSH 原生 subagent 与临时会话不占项目团队名额。配置损坏 fail-closed，*不*静默回默认。
- **边界**：`boundary` 的写域、token、时限与 `workerLimit` 由真实权限、预算与队列执行，不只写提示词。默认全部锁定在调用者本地工作区；跨区仅项目负责人经 `cluster_peer_send` 协作，或在目标区确无项目负责人时用 `start(workspaceId + objective/reason/expiresAt/sponsor)` 创建限时单次特殊临时会话。
- **人类注意力**：人类只看自己点名的结果、关键指标与真人关口；小工作项由独立 `verified` 收口，不进入逐项人类验收。真人签字可来自项目负责人会话里的宿主原生用户消息，也可来自面板；agent 不能代签。

## 真人交互：人类说意图，项目负责人调用人工动作工具

人类只需要在项目负责人会话里说明意图（例如「同意开始」「把这个任务批了」「确认收到汇报」「先暂停一下」「这版可以验收」），由项目负责人模型结合本轮上下文理解并调用 `cluster_user_action`。插件不再从人类文本里匹配关键词或短令来决定动作；同意、放行、已读、取消等短句是否对应某个动作、目标是谁，由模型判断。面板保留等价入口。

工具参数为 `action` + `intent`（模型对用户本轮意图的简短转述），并按动作传 `taskId/gate/requestId/reportId/questionId/answer/scope/reason/text` 等。引擎只核验：调用者是当前 active 项目负责人、当前回合确有宿主原生用户消息（`source.kind=user`、`rpcId` 非空、带消息 id）；随后用该消息构造真人归因（`human:message:<id>`），记录 `via:"conversation"`、消息 id、工具调用 id 与 intent 到账本（`human_action.applied` / `human_action.rejected`）。旧回合消息、定时唤醒或插件注入、agent 转述、工具参数自述和非负责人会话都不能授权。

没有当前真人消息或目标有歧义时，工具返回结构化失败，由模型向用户澄清，不改变状态。沉默、未回应不等于同意，agent 不能代签或自签。多个目标时必须明确 `taskId/gate/reportId/questionId`；无目标时仅在候选唯一才生效。

排队中的消息只有等宿主 `agent/inbox/claimed` 领取并进入当前回合后，模型才可能针对它调用工具；`inserted` 阶段不会自动执行。`停`/`恢复` 仍保留为即时的紧急停机安全旁路（精确短令，可在 `inserted` 生效；同一消息 id 不重复处理），与人工动作工具分开。

| 人类意图（示例，非关键字表） | 模型可调用的 `action` |
| --- | --- |
| 同意/批准高风险、最终交付或待批请求 | `approve`（可带 `gate`/`taskId`/`requestId`/`scope`）、`approve_scope` |
| 调整批准范围后放行 | `approve_scope`（`scope`） |
| 确认收到汇报 | `ack_report`（`reportId`） |
| 回答待决问题 | `answer`（`questionId`/`optionId`/`effect`/`answer`；`effect` 只取 `approve/revise/abandon`，未精确匹配选项则拒绝） |
| 验收/拒收交付 | `accept_delivery` / `reject_delivery`（`taskId`、`reason`） |
| 暂停/继续任务、取消、重试、归档/解档、放弃并归档 | `pause` / `resume_campaign` / `cancel` / `retry` / `archive` / `unarchive` / `abandon` |
| 新增约束 | `add_constraint`（`taskId`/`text`） |
| 调整预算 | `adjust_budget`（`maxTotalTokens`，`maxWallMs`；`maxTotalTokens=0` 取消软上限） |
| 并行度 | `capacity`（`effectiveK`）、`project_parallelism`（`workspaceId`/`limit`） |
| 模型强度 | `model_tier`（`model`/`tier`）、`model_clear`（`model`） |
| 恢复默认规则/价值观 | `reset_rules` / `reset_values` |
| 撤销/更任负责人名册身份 | `revoke_project_owner`（`reason` 必填；缺省本人；只能撤销当前负责人在岗工作区的条目） |
| 换绑任务负责人 | `rebind_supervisor`（`taskId`；`sessionId` 缺省当前会话；目标须为该任务工作区当前在岗 primary） |
| 停止/恢复项目负责人（紧急安全旁路） | 直接发精确短令 `停`/`恢复` 等；不经过模型动作工具 |

工具调用失败时，项目负责人应把原因用自然语言告诉用户并询问；不要猜测目标或用旧消息重试。

## 安装

插件已发布 npm 包 [`dsh-agent-cluster@0.1.1`](https://www.npmjs.com/package/dsh-agent-cluster)。优先用插件管理通道安装；插件包不能用 `npm install -g` 或手改 profile 来启用：

- **在 DSH 会话里**：

  ```text
  plugin_manager action=install_bundle target=dsh-agent-cluster@0.1.1
  ```

- **非 Desktop 的 CLI profile**：

  ```bash
  dsh plugin --profile <name> add dsh-agent-cluster@0.1.1
  ```

也可以从源码/本地目录安装（开发或回滚）：

```bash
git clone https://github.com/buger-gif/agent-cluster-governance.git
cd agent-cluster-governance
```

前置要求：

- DSH `0.4.0-rc.1` 及以上（`package.json` 的 `engines.dsh`）。
- 运行宿主的 Node 版本以 DSH 安装说明为准；插件开发/测试要求 Node `>=22.5`（`engines.node`）。
- 运行期零第三方依赖（仅使用 Node 内置模块与 DSH 宿主服务）。

本地目录安装（任选其一）：

- **Desktop**：打开 **Plugins → Add plugin**，选择本地 `dsh-plugin/` 目录。
- **在 DSH 中**：调用 `plugin_manager action=install_bundle target=<绝对路径>/dsh-plugin`。
- **非 Desktop 的 CLI**：`dsh plugin --profile <name> add <绝对路径>/dsh-plugin`。Desktop profile 由 Electron 独占，不能使用 CLI 安装。

不要使用 `dsh plugin --profile <name>` 的 `install` 子命令：DSH 会把 `install` 透传给 pnpm install，不会把插件加入 profile 依赖。

安装后 Web GUI 出现「集群治理」入口（当前布局：左侧「全局面板」→「集群治理」；具体以当前客户端为准）。安装/升级/回滚只走上述官方安装通道，不手改 profile 或产物；升级/回滚以插件管理返回的 `application` / `nextStep` 为准。首次使用需由人类在面板「资源 → 模型强度」手动标记至少一个可用模型的强度；未标记模型不参与自动选型。若任务或宿主会话已显式指定模型（且该模型在目录中可用、角色允许），则不走自动选型，也不要求人工 tier 标注；只有需要插件自动选型的节点依赖人工标记的 tier。其余常规使用无需额外配置；可选配置键以 `dsh-plugin/lib/index.js` 的 `RUNTIME_CONFIG_KEYS` 为准，`stateDir` 默认 `<DSH_HOME>/storages/agent-cluster`。

### 插件市场

- **DSH「发现」/ 自定义索引**：启用实验性插件「自定义插件索引」后，把下面的索引源加入「发现」：

  ```text
  https://raw.githubusercontent.com/buger-gif/agent-cluster-governance/main/dsh-plugin/market/index.json
  ```

  搜索「集群治理」或 `dsh-agent-cluster` 即可安装。

- **社区市场 `dsh-market`**：其目录由 `awesome-dsh-plugin` 维护，需要社区收录 PR。本插件已把 `dsh.bundle`、`dsh-plugin` topic、`screenshots.json`、PNG 图标、简介和配图准备好；收录要求和流程见[插件市场收录与索引](../docs/implementation/runbooks/market-listing.md)。

插件安装后的详情页使用 `locale/*.json` 的 `meta.title` / `meta.description`，并展示 `docs/DETAIL*.md` 的单张 16:9 流程配图；图片只表达通用治理流程，不含真实任务或内部数据。

## 行为边界（0.1.1 公开预览）

- **`teamId` 交办不进入独立复核**：向现有团队交办单件走常驻 Leader 的 `kind=completed` 报告与终态回执，不等于 `verified` 或真人 `accepted`，不进入工作池的独立复核生命周期；工作台将其显示为「已结束（未独立复核）」，不是受阻/失败。需要逐项独立复核并以 `verified` 收口，请使用 `items` 工作池或 `planId` 工作池。
- **默认 web profile 的 `ui-cua`**：DSH 0.4 默认 web profile 启用 `ui-cua` 时无需关闭；插件受限节点/成员会自动隐藏或拒绝调用宿主 CUA 工具（`cua` / `cua_run_code`），宿主无可用拦截手段时节点 fail-closed，不会带着可调用 CUA 启动。未登记的其它 own-scoped 宿主工具仍按 `tool_still_visible` fail-closed。
- **证据路径**：文件证据优先写工作区相对路径；工作区内绝对路径会先按 realpath 归属规范化再校验，工作区外路径不作为交付证据；默认状态目录在工作区外，插件/宿主状态文件与账本不应作为交付证据。`..` 逃逸、跨 attempt、superseded 与 manifest hash 不一致仍拒绝。
- **工作池收口**：`items` 工作池的所有生产项由独立 verifier 复核为 `verified`、监督项已交付后，campaign 级收口自动完成并进入既有 `finalize`；`high_risk` 真人关口未获批前 `next` 拒绝领取，`project_final` 收口前等待真人批准。仍有未收口项时保持运行，由 Leader 用 `next` 推进。

## 面板与状态

- 面板是只读观察与人工关口的等价入口（负责人会话里的原生消息经模型调用 `cluster_user_action` 同样可作人工裁决），优先读取同源 `/api/workbench`（详情按需懒加载；旧服务端回退时才读 `/api/state`），展示项目、工作卡、证据指针与人类需要拍板的事项；具体可见项以当前面板实现和 0045 验收为准。面板只做展示与同源 POST，不做业务判断。
- 运行期状态只写 `stateDir`：任务与工作池的持久状态、团队/项目负责人名册、报告与 hash 链账本、证据指针；结构见 `docs/specs/contracts/state-files.md`、`engine-storage-v3.md` 与 `ledger-events.md`。仓库不保存运行期状态。

## 开发

```bash
cd dsh-plugin
npm ci                      # 仅安装开发依赖 acorn（供 gate 复杂度检查），不是安装插件到 profile
npm test                    # node --test tests/*.test.js（用例数以当前输出为准）；不依赖 devDependencies
npm run build               # 将 web/panel.js 内联进 lib/client.js
bash scripts/gate.sh --quick  # 语法 + 产物一致性 + 技能卫生体检 + 复杂度 + 文档链接 + 单测 + 清单
```

干净克隆后先执行 `npm ci` 再跑 gate：复杂度检查需要 devDependency `acorn`；该命令只安装开发依赖，不是把插件安装进 DSH profile（插件安装见上一节）。`npm test` 本身不依赖 devDependencies。GitHub Actions 在 Node 22/24 上运行同样的全量门禁（[Actions](https://github.com/buger-gif/agent-cluster-governance/actions)）。

`gate.sh --quick` 在单测前自动运行 `node scripts/check_skill_hygiene.js`（版本链/术语/关键语义/体量预算），任一项失败即阻断；改提示词/SKILL 前按 `docs/implementation/runbooks/skill-hygiene.md` 做独立审阅；本快照不含内部审阅台账。本轮文档不固化历史测试计数；测试与门禁是否通过以当前实际输出为准。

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

MIT（见仓库根 `LICENSE`）。代码改编自 cyber-im-avatar 的第三方归属与完整 MIT 许可正文见仓库根 `NOTICE`（同随包 `dsh-plugin/NOTICE`）。

## 安装后的 skill 参考（按需，不默认注入）

插件安装两个用户可见 skill，各自有 `SKILL.md` 与 `reference/*.md`：

`~/.dsh/skills/agent-cluster/`（治理/角色；`reference/full-manual.md` 是索引）：

- `mapreduce.md`：MapReduce 标准
- `agent-scheduling.md`：Agent-native 排期与角色
- `project-owner-ops.md`：负责人交接/经营报告/协作/规则包

`~/.dsh/skills/prompt-craft/`（提示词/技能编写与盲测）：

- `project-skill-authoring.md`：项目 skill 编写与评测
- `prompt-hygiene-and-bench.md`：提示词卫生与 bench（含共享盲测方法）
- `skill-steward.md`：工作沉淀与提示词 bench 指南

公开仓库包含运行/维护 runbook（`docs/implementation/runbooks/`）；内部进度、验收记录与审阅台账不随公开快照导出。安装后的 Agent 只依赖已装 SKILL、reference 与按角色注入的手册。

## 威胁模型与“真人签字”的真实含义

本插件的回环地址校验、Host/Origin 校验、panel token 和审批状态机，是**防止误操作、串会话和未授权网页跨站请求的治理护栏与审计归因机制**，不是隔离本机恶意进程的安全沙箱。

一旦某个 Agent（或任意本地脚本）被授予本机完整执行能力（例如可执行 shell / 读取本机文件 / 发起本地网络请求），它就可以读取本地 token、请求回环接口并模拟面板请求，从而绕过所有仅基于本机回环的身份与权限管控。这是「Agent 拥有全电脑能力」的固有属性，不是插件能独自消除的。

因此，文档与界面中的「真人审批 / 真人验收」指**治理流程上要求由真人做出决定**，不代表在技术上能阻止一个已拥有全机权限的 Agent 代发请求。涉及不可逆线上操作的场景，必须结合工作区权限最小化、外部审批流或人工物理确认兜底；插件账本负责如实记录 actor 来源与 trust 标记。
