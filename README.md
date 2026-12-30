# 集群治理（Agent Cluster）

[![npm version](https://img.shields.io/npm/v/dsh-agent-cluster?label=npm&color=cb3837)](https://www.npmjs.com/package/dsh-agent-cluster)
[![CI](https://github.com/buger-gif/agent-cluster-governance/actions/workflows/ci.yml/badge.svg)](https://github.com/buger-gif/agent-cluster-governance/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

![Agent Cluster 流程示意](dsh-plugin/docs/images/overview.png)

**给 DeepSeek Harness（DSH）用的多 Agent 治理插件。** 人类给目标和关键边界；项目负责人理解任务、拆解、组队、交办、独立复核并收口，证据和账本留痕。治理靠状态机、队列、独立复核和 hash 链，而不是只靠提示词。

> **当前版本：`0.2.0`（公开预览）** · npm 包 [`dsh-agent-cluster@0.2.0`](https://www.npmjs.com/package/dsh-agent-cluster) · 要求 DSH `0.4.0-rc.1+`。
> 尚未完成最终人类验收；实际行为以当前工具契约和实测为准，不宣称生产可用。

**角色约定**：**人类委托人**（契约中也称「真人」）只给目标、边界与审批/验收；**项目负责人、团队、Leader 与执行体都是 Agent**。故事、拆解、排期和估算由 Agent 负责，不使用人日、人周、工作日历或上下班等人类估时逻辑，只用机器时间（timestamp、`deadlineAt`、租约、`tick`、周期）与预算、并发和依赖排程。

## 它解决什么问题

- **公开面只有 5 个工具**：`cluster_task`（交办/规划/领取/交付/汇报/停止）、`cluster_team`（设撤团队）、`cluster_user_action`（项目负责人理解人类本轮意图后执行人工裁决或任务控制）、`cluster_peers`（目录/收件箱）、`cluster_peer_send`（受限点对点协作）。
- **人类不用学工具参数**：在项目负责人会话里说人话，由项目负责人模型理解意图并调用工具；引擎只接受当前回合的真人消息作为授权依据，agent 不能代签或自签。
- **任务构型由字段推出**：`single` 单件、`items` 批量工作池、`schedule` 周期值守、`gates` 真人关口、`plan → start(planId)` 先规划后执行。
- **独立复核优先**：`delivered` 只是待独立复核；插件自动安排不同执行实体复核，通过记 `verified`。`verified` 不等于真人 `accepted`。
- **确定性与安全边界**：写域、审批、真人签字、停止条件、预算与并发上限由插件和项目规则共同约束。
- **渐进披露**：常驻一页 SKILL + 按需 `reference/` + 角色手册；方法论和工具契约在 `docs/`。

## 快速开始

### 1. 安装插件

插件包是 **DSH 插件包**，请用 DSH 的插件管理通道安装，不要用 `npm install -g` 或手改 profile 来启用。

- **在 DSH 会话里**：

  ```text
  plugin_manager action=install_bundle target=dsh-agent-cluster@0.2.0
  ```

- **非 Desktop 的 CLI profile**：

  ```bash
  dsh plugin --profile <profile> add dsh-agent-cluster@0.2.0
  ```

- **从源码/本地目录安装**（开发或回滚）：

  ```bash
  git clone https://github.com/buger-gif/agent-cluster-governance.git
  cd agent-cluster-governance
  ```

  ```text
  plugin_manager action=install_bundle target=<仓库绝对路径>/dsh-plugin
  ```

  Desktop profile 由 Electron 独占，不要用 CLI 改它；请在 DSH 会话里使用 `plugin_manager` 安装入口。`dsh plugin --profile <name> install` 不是安装插件的命令（`install` 会透传给 pnpm install，不会新增插件依赖）。不要手改 profile 文件。升级/回滚也走插件管理通道，以返回的 `application` / `nextStep` 为准。

前置要求：

- DSH `0.4.0-rc.1` 及以上（`engines.dsh`）。
- 运行宿主的 Node 版本以 DSH 安装说明为准；插件开发/测试要求 Node `>=22.5`（`engines.node`）。DSH `0.4.0-rc.1` 自身要求 Node `^24.22.3` 或 `>=26.13.1`。
- 运行期零第三方依赖；`npm` 只用于安装插件或跑开发门禁。

安装并启用后，刷新 Web GUI，在左侧导航找到「集群治理」入口（当前布局为左侧「全局面板」→「集群治理」；具体以当前客户端为准）。

### 2. 选主控：谁来做项目负责人

> 你说的「主控」，在这个插件里叫 **项目负责人（Project Owner）**。它不是后台服务，也不是某个固定模型，而是**你在目标工作区里发起治理的那个 agent 会话**；该会话使用的模型就是主控模型。

1. 在 DSH 打开**目标工作区**的新会话。
2. 在会话里选好你想让主控使用的模型（使用 DSH 自己的模型选择器）。插件不会偷偷换掉当前会话的模型。
3. 直接对会话说：「你现在是这个项目的负责人，去集群治理那边注册一下。」然后再口述你要它做的事；项目负责人 agent 会在第一次合法的任务发起时完成登记。

**谁会成为主控**：如果该工作区还没有在岗 `primary` 项目负责人，**第一个合法完成任务发起（`plan` 或 `start`）的会话会自动认领 `primary`**。你不需要手动创建后台负责人，也不需要填工具参数。一个工作区同一时间只有一个 `primary`；如果已有在岗负责人，后来的会话不会自动顶替，它会提示回到现有负责人。

**想换主控**：不要直接杀会话或删任务。先按[项目负责人交接 runbook](docs/implementation/runbooks/project-owner-handover.md)把任务收口/交接清楚。你可以直接在负责人会话里说明要撤销/更换负责人，由负责人模型按当前回合真实用户消息调用 `cluster_user_action action=revoke_project_owner` 撤销名册身份；也可在集群治理面板的「负责人管理」执行撤销。这个动作只释放名册身份，不删除会话或任务。之后让新会话在目标工作区发起一个新任务，自动认领 `primary`；接手的在岗 primary 可在会话里用 `cluster_user_action action=rebind_supervisor` 逐单换绑旧任务，面板/接口入口同样保留。仅关闭旧会话不保证自动释放主控位，以名册状态为准。

**想换主控所用的模型**：在同一个主控会话里切换模型即可；如果要换会话/换一个 agent 来当主控，走上面的更任流程。执行任务和常驻团队也可以由负责人显式指定模型；不指定时沿用宿主为当前会话/工作区选择的可用模型。

### 3. 开始治理：先注册负责人，再口述任务

日常用法不需要复杂任务书，先发这一句：

```text
你现在是这个项目的负责人，去集群治理那边注册一下。
```

注册后，直接口述想做的事即可，例如：

- 「先读一下这个仓库，给我一个执行计划，不要改代码。」
- 「把这个 bug 修掉，只改 `src/`，完成后独立复核，把证据给我。」
- 「这版交付前先给我看，等我验收。」

负责人会接着和你对话，自己拆解、下发任务、做独立复核和收口；需要你决定时会来问你。

实际登记：当前没有单独的「注册」工具；工作区还没有主负责人时，**第一次合法的 `cluster_task plan/start` 会自动认领**。如果它只是口头答应、面板或名册里还没有项目负责人，就让它先发起一个最小任务（例如只读规划）完成登记。

如果想把边界一次说全，可以再补一句：目标、验收标准、写域、需要你批准的项，例如「验收标准是 `…`；只改 `src/`；发布或删除前先问我」。不必在第一句就全部想好。

**更多说法（示例，不是关键字表）**：

| 你想做什么 | 可以怎么说 |
| --- | --- |
| 先规划，不直接开工 | 「用集群治理先规划一下：拆成可执行工作项，告诉我风险、依赖和我需要决定的事，先不要开始。」 |
| 开始一个明确交付 | 「用集群治理修掉 `<问题>`，验收标准是 `<...>`，只改 `<目录>`；完成后给我证据和结果。」 |
| 并行/团队执行 | 「用集群治理把这两件事拆成并行项，招一个团队执行，每项独立复核，最后汇总给我。」 |
| 批准高风险/最终交付 | 「同意这个范围，继续；最终交付前把结果给我验收。」或「先别发布，等我确认。」 |
| 回答待决问题 | 「选 A，按你推荐的方案做。」或「这个部分先只做只读调研。」 |
| 加约束/改范围 | 「给这个任务加一条约束：不要改公共 API；只改 `src/`。」 |
| 看进度 | 「现在做到哪了？有没有阻塞？需要我决定什么？」 |
| 验收/拒收 | 「这版可以验收。」或「验收不通过：原因是 `<...>`，退回修改。」 |
| 暂停/继续/取消 | 「暂停这个任务」「继续」「取消这个任务」。紧急停机可以直接发 `停`，恢复发 `恢复`（保留精确短令的安全旁路）。 |

模型会先理解你的本轮意图，再决定调用 `cluster_user_action` 还是任务工具；目标有歧义或缺少当前真人消息时会先问你，不会猜。**停** / **恢复** 是即时的安全短令，其余动作用自然语言即可。

> 项目负责人可直接处理对话、负责人职责、一步轻量动作和无语义小修；需要独立交付或复核的执行工作（含生产/不可逆变更）拆解并派给团队或子代理。用户本轮已明确收件方和内容的批量发送仍按执行工作派工、不再重复请示，但不能扩群或改文。若希望留下任务、独立复核和账本，请明确说「按集群治理入账并独立复核」。

### 4. 执行时会发生什么

```text
你：给目标、边界、审批
  ↓
项目负责人（主控）：判断是快查还是正式交付 → 拆解 → 选模型/团队 → 交办
  ↓
执行体 / 常驻团队：在写域和预算内交付
  ↓
独立复核：不同执行实体复核证据 → verified
  ↓
项目负责人：汇总结果；需要你签字的进入待决策
  ↓
你：批准/回答问题/验收（项目最终结果或明确真人关口）
```

- 项目负责人负责目标、边界、拆解、派工、复核与收口，不绕过团队包揽可交办的工作；对话、负责人职责、一步轻量动作和无语义小修可直接处理，需要独立交付或复核的执行工作（含生产/不可逆变更）一律拆解派工。
- `verified` 是独立复核通过，不等于你 `accepted`；`teamId` 交办走 Leader 的 completed 报告，不进入独立复核，需要逐项复核请用 `items` 工作池或 `planId`。
- 常驻团队由负责人管理和调度；每项目默认最多 5 支 active/draining 常驻团队（项目工作台可由人类调高或调低），`retired` 不占名额。
- 预算、写域、时限、并发与审批是实际约束，不只是写进提示词。插件内部默认只读；写任务要在边界里显式给出写域。

### 5. 面板看什么

在左侧「集群治理」入口可以看：

- **项目/任务**：谁负责、做到哪一步、执行体和证据指针；
- **待决策**：待审批、待回答问题、需要确认的汇报；
- **组织/负责人**：当前工作区的主项目负责人、团队和更任入口；
- **资源**：模型强度、角色手册、并行度等实例级配置。

面板和项目负责人会话是等价的人类入口。供你直接点了就能完成的动作（批准、回答问题、验收等）在两边都可用；会话里的自然语言最终由模型理解后调用工具，面板则直接提交同源接口。

首次使用如果希望插件**自动**为任务节点选模型，需要人类在「资源 → 模型强度」为至少一个模型手动标记 tier；未标记时自动选型会 fail-closed，任务可能 `blocked`。如果任务或宿主会话已经显式指定模型，则不走自动选型，也不依赖人工 tier 标记。插件不会按模型名推断能力。

## 插件市场

本仓库准备了两种入口：

- **DSH 自带「发现」/ 自定义索引**：使用项目自托管的 format-1 索引：

  ```text
  https://raw.githubusercontent.com/buger-gif/agent-cluster-governance/main/dsh-plugin/market/index.json
  ```

  在 DSH 的 Plugins 里启用实验性插件「自定义插件索引」，进入「发现」→「添加索引源」，粘贴上面的地址；搜索「集群治理」或 `dsh-agent-cluster` 即可安装。索引跟随 `main` 更新，当前指向 npm 包 `dsh-agent-cluster@0.2.0`。

- **社区市场（`dsh-market`）**：它的目录来自 `awesome-dsh-plugin` 的社区收录，需要在该仓库提交一个插件条目 PR。本仓库已准备收录材料：`dsh.bundle`、`dsh-plugin` topic、`dsh-plugin/screenshots.json`、GitHub 托管的 PNG 图标、插件简介和脱敏后的流程配图；具体流程见[插件市场收录 runbook](docs/implementation/runbooks/market-listing.md)。

## 行为边界（0.2.0 公开预览）

- **`teamId` 交办不进入独立复核**：向现有团队交办单件走常驻 Leader 的 `kind=completed` 报告与终态回执，不等于 `verified` 或真人 `accepted`；工作台显示为「已结束（未独立复核）」。需要逐项独立复核并以 `verified` 收口，请使用 `items` 工作池或 `planId` 工作池。
- **默认 web profile 的 `ui-cua`**：DSH 0.4 默认 web profile 启用 `ui-cua` 时无需关闭；插件受限节点/成员会自动隐藏或拒绝调用宿主 CUA 工具，宿主无可用拦截手段时节点 fail-closed。未登记的其它 own-scoped 宿主工具仍按 `tool_still_visible` fail-closed。
- **证据路径**：优先写工作区相对路径；工作区内绝对路径按 realpath 归属规范化后校验；工作区外路径不作为交付证据。默认状态目录在工作区外，插件/宿主状态文件与账本不应作为交付证据。
- **团队与并发资源**：`teamId`/`batch`/`watch` 的任务不能传 `boundary.permission="full"`；`teamId` 交办的 `boundary` 只接受 `workerLimit`。这些是当前公开契约的明确边界，详见 `tool-schemas-v4.md`。
- **仍未最终验收**：本仓库是公开预览，不代表所有路径都已验收或生产可用；使用前请按项目需要自行复核。

## 开发与验证

```bash
cd dsh-plugin
npm ci            # 只安装开发依赖 acorn（供复杂度门禁），不改 DSH profile
npm test          # node --test tests/*.test.js
bash scripts/gate.sh --quick
```

- `npm test` 本身不依赖开发依赖；`scripts/gate.sh` 的复杂度检查需要 `acorn`，所以干净克隆后先 `npm ci` 或 `npm install`。
- `npm run build` 把 `web/panel.js` 内联进 `lib/client.js`；修改 `web/` 后必须重建。门禁会校验构建产物与源一致。
- `bash scripts/gate.sh --quick` 会跑语法、面板产物、技能卫生、复杂度、文档链接、单测和插件清单；`--quick` 只是标注未跑真实 DSH 实例端到端，不是跳过单测。
- GitHub Actions 在 Node 22/24 上运行同样的全量门禁；工作流见 [`.github/workflows/ci.yml`](.github/workflows/ci.yml)。
- npm 发布走 [`.github/workflows/publish.yml`](.github/workflows/publish.yml)（npm Trusted Publishing / OIDC，手动 `workflow_dispatch`，仅允许 `main`）；需先在 npmjs.com 为 `dsh-agent-cluster` 配置一次 trusted publisher（workflow 填 `publish.yml`），之后发布无需 `NPM_TOKEN`，也无需本地 2FA。
- 打包、tarball 校验、安装和回滚维护流程见 [package runbook](docs/implementation/runbooks/package.md)。发布前应使用干净克隆、`npm ci` 和全量门禁复核。

要求 Node `>=22.5`（开发/测试）；真实宿主联调需安装 DSH `0.4.0-rc.1+`（见 `engines.dsh`）。DSH `0.4.0-rc.1` 自身要求 Node `^24.22.3` 或 `>=26.13.1`。

## 方法参考与致谢

`prompt-craft` skill 的跨会话迭代设计参考了 SkillHone 的方法与开源实现（决策史、练习/验收分离、评估与优化分权、运行期可复现缺陷入口）：

- 论文：Zhiwei Li, Yong Hu, “SkillHone: A Harness for Continual Agent Skill Evolution Through Persistent Decision History”, EMNLP 2026 Industry Track, [arXiv:2606.08671](https://arxiv.org/abs/2606.08671)
- 开源实现：[Tencent/SkillHone](https://github.com/Tencent/SkillHone)

本项目的 `prompt-craft` 指引是按自身治理口径做的轻量方法改写，未复制其实现代码，也不代表 SkillHone 作者背书或合作。

## 文档

- [项目指引与开源红线](AGENTS.md)、[插件说明](dsh-plugin/README.md)、[文档导航](docs/INDEX.md)
- [现行任务流规格 0045](docs/specs/active/0045-native-project-workbench.md)、[工具契约 v4](docs/specs/contracts/tool-schemas-v4.md)
- [安装/升级/回滚](docs/implementation/runbooks/plugin-upgrade-rollback.md)、[插件市场收录](docs/implementation/runbooks/market-listing.md)、[桌面端验证](docs/implementation/runbooks/desktop-validation.md)、[项目负责人交接](docs/implementation/runbooks/project-owner-handover.md)
- [Agent 集群治理最终方案](docs/methodology/agent-cluster-final-plan.md)、[开发流程](docs/implementation/runbooks/development-workflow.md)、[提示词卫生](docs/implementation/runbooks/skill-hygiene.md)
- [SKILL 极简迭代与 bench](docs/implementation/runbooks/skill-prompt-lean-bench.md)、[项目 Skill 编写方法论](docs/implementation/runbooks/skill-authoring-methodology.md)、[提醒与催办机制维护](docs/implementation/runbooks/reminder-mechanisms.md)、[Agent-native 故事、排期与估算](docs/implementation/runbooks/agent-native-planning-and-scheduling.md)
- 安装后运行期可达的参考（随 skill 安装，不默认注入）：`agent-cluster` skill 的 `reference/full-manual.md` 索引 → `mapreduce.md`、`agent-scheduling.md`、`project-owner-ops.md`；`prompt-craft` skill 的 `SKILL.md` 与 `reference/project-skill-authoring.md`、`prompt-hygiene-and-bench.md`、`skill-steward.md`；公开快照的 `docs/implementation/runbooks/` 保留运行/维护 runbook 与契约，但不含内部进度、验收日志、审阅台账与历史规格。

当前公开面只有 `cluster_task`、`cluster_team`、`cluster_user_action`、`cluster_peers`、`cluster_peer_send` 五个工具。`docs/specs/contracts/` 中的 v3/旧契约和部分历史 runbook 里的其他 `cluster_*` 是历史内部工具名，不再是可调用公开面，仅作历史设计依据；现行口径以 `tool-schemas-v4.md` 与 0045 为准。

## 许可与协作

MIT License（见 [`LICENSE`](LICENSE)）；部分适配代码来自 cyber-im-avatar，见 [`NOTICE`](NOTICE)。贡献见 [`CONTRIBUTING.md`](CONTRIBUTING.md)、行为准则见 [`CODE_OF_CONDUCT.md`](CODE_OF_CONDUCT.md)；漏洞报告见 [`SECURITY.md`](SECURITY.md)。

本仓库为公开快照：不包含内部运行报告、日志、私有工作笔记与真实业务数据；测试中的路径、域名均为示例值。
