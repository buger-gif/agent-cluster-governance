# 仓库开发与交付流程 Runbook

> 适用：在本仓库实现、评审或交付改动的 agent / 维护者。根 [AGENTS.md](../../../AGENTS.md) 的最终目标、工作基线、项目约束是长期上位规则；本文件收纳过程性、操作性与 DSH 接线细节。文档导航先看 [docs/INDEX.md](../../INDEX.md)。
> 边界：本文件是开发/交付纪律，不新增运行时业务闸门、工具、依赖或 env 开关。

## 1. 改动流程

1. **先定位权威**：读 `AGENTS.md`，再从 `docs/INDEX.md` 只打开相关现行 spec、契约和 runbook；不要一次通读全部文档。行为变化先写 spec（模板 `docs/specs/_template.md`）：`docs/specs/active/` 最多 2 份现行 spec，新增前先合并或取代旧条款，不得冒充已批准或硬挤掉现行 spec。相关 spec 落定后把稳定条款同步到 `docs/specs/contracts/`。
2. **契约先行**：对外契约（REST 路由、tool schema、状态文件、账本事件、面板行为）变更必须同步 `docs/specs/contracts/`，不能只在代码或提示词里约定。
3. **实现只走显式交互**：`dsh-plugin/lib/` 按模块划分（见 `docs/architecture/overview.md`）；模块只通过显式参数/返回交互，不互相读全局变量。
4. **测试**：`cd dsh-plugin && npm test`（即 `node --test tests/*.test.js`）。纯逻辑模块（选型、校验、拓扑、账本）必须有单测；执行环用 `tests/fake-runner.mjs` 假执行器跑完整 campaign。修复问题先写可复现回归用例。
5. **门禁**：提交前 `bash dsh-plugin/scripts/gate.sh --quick` 必须全绿（语法检查、面板构建一致性、`check_skill_hygiene.js`、单测、manifest）；任何一步失败即停，不改门槛绕线。改面板后先 `node scripts/build_client.js`，不手改 `lib/client.js`。
6. **收尾记录**：行为变化写 `CHANGELOG.md` 的 `## 未发布`；同步受影响的公开文档（`docs/INDEX.md`、相关 runbook/契约）与测试。测试数、独立审阅或人工验收未实际执行就写「待复验」；文档改动也按第 3 节归位、登记。内部维护仓另有进度与审阅台账，公开快照不适用、也不要求公开贡献者维护。
7. **发布与更新**：公开仓库不含内部发布流水。维护者把插件安装到本机或隔离实例前，先跑完本文件第 5 步门禁，再按 `plugin-upgrade-rollback.md` 与 `package.md` 的安装/升级/回滚步骤操作，并用只读探针核实实际加载行为。高风险或真机验证使用隔离实例，禁止污染其他 profile；对外推送/发版须人类维护者签字。不得把未生效当已生效；失败如实报告并保留回退证据。
8. **磁盘与产物可持续**：只留必要交付物、核心证据、账本与未结项状态；临时日志/备份/构建缓存/重复导出/已完成 worktree 用完即清（删前核验路径、无进程占用、可恢复/非唯一证据）；不删活库/用户原始数据/唯一证据。新增大文件或备份先报，发现磁盘吃紧立即定位大户并回收可再生缓存。

## 2. 提示词卫生（项目负责人/节点可见文本）

凡会改变项目负责人/节点实际收到提示词或工具 description 的改动——`dsh-plugin/skill/**`、`lib/values-core.js`、`lib/standing-rules.js`、`lib/manuals.js` 的渲染、工具 description、`lib/planner.js` 的 prompt 接线、面板价值观/红线内容及编辑后进入后续角色提示词上下文的覆盖层——只写当前可执行规则，不写可见版本号、日期、工单号、发布/审阅状态、版本历史或对项目负责人无决策价值的实现内部信息；内部版本、hash、审计元数据留在源码元数据、README、CHANGELOG 与账本，不得经渲染/注入泄露。同一现行规则只保留一个权威位置，其他位置引用而不复制。提示词体量硬预算不得上调，超限须删冗余或拆到按需材料（这是提示词字节预算，不是运行时 token 预算）。完整触发范围、自动检查、独立只读审阅检查表与发布前复验见 [skill-hygiene.md](skill-hygiene.md)；这是发布阻断条件与开发纪律，不是运行时业务闸门。

## 3. 文档卫生与命名

- **分层**：`AGENTS.md` 只留长期稳定的工作基线、项目约束、最终目标及文档索引入口；过程细节、检查表、操作步骤放对应 runbook，调查/验收/进度放实现文档。不要把长篇操作手册塞回 AGENTS。
- **归位并登记**：新增长文/运行手册/记录放到语义对应的目录（流程放 `docs/implementation/runbooks/`，现行 spec 放 `docs/specs/active/`，稳定接口放 `docs/specs/contracts/`；历史提案/归档规格未随公开快照导出）；新增、移动或改名后同步 [docs/INDEX.md](../../INDEX.md) 及一句「何时读」；同一事实只保留一个权威来源，其他位置链接。
- **语义化命名**：团队、角色/agent、工作流、分支、文档、章节、索引条目的名称必须语义化、可搜索、自解释，说明对象/职责/范围；禁止「团队1 / 组2 / 文档3 / B组 / task1」这类纯序号或无语义编号。序号可作稳定排序/ID 前缀（如 `0045-native-project-workbench`），不能代替有意义名称；已有名称不无意义地改名，新增和改写的标题/文件名/团队名遵守。
- **索引维护**：索引只放导航和一句用途，不复写正文；每次新增/移动/归档时更新，避免孤儿文档和过期入口。

## 4. DSH 插件硬约束（接线侧事实）

- `package.json` 必须带 `dsh.manifestVersion: 1`、`dsh.bundle.patch`、`dsh.client`，`main` 指向 `lib/index.js`，`exports` 覆盖 `.`、`./client`、`./cordis.patch.yml`、`./package.json`、`./locale/*.json`、`./icon`。
- 宿主入口：`export const name`、`export function apply(ctx)`；资源用 `ctx.effect()` / `ctx.on()` 注册，返回 disposer；可选服务一律 `ctx.get(name)` 并判空降级。
- 工具：`ctx.tools.register({name, description, parameters, output:{schema, render}, execute(args, exec)})`，`exec.agent` 是调用者 agent。
- 命令：`ctx.commands.register({name, description, input:{hint}, handler({agent, rawInput})})`。
- 子代理/会话：子节点用 `ctx.subagents.startActivation({provider, prompt, parent, agentOptions, cwd, delivery:'caller', signal})`（provider 由本插件注册为 `agent-cluster`，`prepareContinuable` 交还 `{}`）；独立会话用 `ctx.sessionController.create({workspaceId|cwd})` + `resolveAgent`。
- 模型：`ctx.llm.listProviders()/listModels()/resolveModelInfo()` 只能拿到目录与 `contextWindow`、`reasoning`、`inputModalities`；**强弱（tier）只能由人类在面板手动标记**（`models.json`），插件不得按模型名字/启发式推断，未标记的模型不参与自动选型；单能力等级只来自人工 `override.capabilities` 与平台声明字段（见 `lib/catalog.js`）。
- 客户端：`lib/client.js` 由 `scripts/build_client.js` 把 `web/panel.js` 内联进 `lib/client.template.js`；面板只做展示与同源 POST，不做业务判断。
- 安装验证：桌面端 **Plugins → Add plugin** 选本地 `dsh-plugin/` 目录（或 `plugin_manager action=install_bundle target=<仓库绝对路径>/dsh-plugin`；非 Desktop CLI 用 `dsh plugin --profile <name> add <仓库绝对路径>/dsh-plugin`，不要用 `install` 当安装插件）→ 刷新 Web GUI → 在左侧导航找到「集群治理」入口（具体以当前客户端为准）→ 跑 `tests` 与一次真实任务；日常升级与回滚走插件管理通道、以宿主 `application` 字段为准，不手改 profile、不手改 `lib/client.js`。

## 5. 完成、停止与汇报纪律

- **完成四要素（缺一不算完成）**：事前验收口径逐项有可核对证据；交付物真实落盘且可回读；门禁/独立验收/账本一致；无未交代残留（或残留已逐项明确交回）。节点 `completed`、局部测试绿、停工回执、交付 `delivered` 都不是完成。
- **允许停手仅四类**：验收口径完成；人类委托人明确叫停；不可逆/安全红线/硬外部阻断且有证据（不可逆待签）；窗口到点。其余情况只停新重活、不关工单。
- **未到点/峰时**：只停新重活，并留下恢复断点：残留、下一动作、负责人、恢复条件、唤醒方式；不得把停工回执、局部绿或节点 `completed` 当完成，不得由峰时停工推导 `completed/accepted`。
- **`verify:false`**：只称「自验完成·非独立验收」，不得写成独立验收或 `passed`。
- **等待只阻受影响线**：等待写 `waitingOn + nextAction + eta`，只阻受影响任务线，不冻结其他可逆且不受影响的工作。
- **汇报口径**：中途汇报标「阶段/未完成」；结束汇报四行：证据 / 残留 / 下一动作与负责人 / ETA。
- **正反例**：反例——把节点完成、局部绿或停工回执写成「已完成」，由停工推导已验收；正例——如实标「阶段完成/未完成」，带证据、残留清单与恢复条件，验收口径未过就写未完成。

## 6. 文档与代码路径速查

| 位置 | 用途 |
| --- | --- |
| `docs/specs/active/` | 现行实施规格（历史提案与归档规格未随公开快照导出） |
| `docs/specs/contracts/` | 现行对外契约；改行为先同步 |
| `docs/architecture/overview.md` | 模块、数据流、状态机总览（字段以契约为准） |
| `docs/implementation/runbooks/` | 操作/交付检查表；按任务读，不整目录通读 |
| `docs/INDEX.md` | 文档导航唯一入口（分组：必读现行 / 任务时按需 / 历史证据） |
| `dsh-plugin/lib/`、`web/`、`skill/`、`tests/`、`scripts/` | 实现、面板源码、随包提示词、测试、构建与门禁 |
