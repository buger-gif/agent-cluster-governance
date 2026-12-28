# 架构总览

- 适用版本：`dsh-agent-cluster@0.1.0`（未发版），代码基线 `715bce8`（2026-12-15 W30）。
- 规模：`dsh-plugin/lib/` **35 个模块 / 57,120 行**（其中 `client.js` 16,564 行为构建产物；源码 34 模块 40,556 行）；面板源码 `web/panel.js` 12,294 行 + `web/panel-model.js` 4,063 行；`tests/` **82 个** `*.test.js`（另 `fake-runner.mjs`、fixtures、helpers；全目录 85 项），**1641 个测试 / 84 suites**（W67/W68 第二轮红队修复后收口口径，2026-12-18；`scripts/` 3 脚本）。
- 对外契约以 `docs/specs/contracts/` 为准：`rest-api.md`、`state-files.md`、`tool-schemas.md`、`ledger-events.md`。本文只讲分层、数据流与设计取舍，不重复字段表。
- `docs/specs/proposed/0003-*.md` 仍是提案；文中标注「0003」的差异指提案要求尚未实现，不是回归。

## 1. 定位与边界

插件把《Agent 集群治理最终方案》落成 DSH 的一个**确定性搬运层**：

- 人类是唯一决策源：agent 只能调用 `cluster_*` 工具；r2/r3、共享写、跨工作区、导出、手册写入必须**人类本人在面板/单点对话**做（`actor.verified`），agent 代签一律 403。
- 插件只做确定性部分：归一化、校验、拓扑、打分、调度、账本、路由。所有判断理由外置成结构化字段（`risk`/`writeMode`/`enforcement`/`evidence`），不藏在提示词里。
- 不碰宿主：不开端口（DSH `webServer` prefix 路由）、零第三方依赖（只有 `node:` 内置与 `ctx` 服务）、不改 profile。
- 运行期状态只写 `~/.dsh/storages/agent-cluster/`；仓库只放代码、测试、文档。

采用阶梯（S0–S4）与 autonomy 是**策略字段**，不是代码分支：默认 S0/S1、`autonomy=auto`；S3/S4 需显式开启并仍受审批/容量/fail-closed 约束。

## 2. 运行时拓扑

```
DSH host
 ├─ ctx.tools        ← tools.js      11 个 cluster_*（对话入口，exec.agent 为真实调用者）
 ├─ ctx.commands     ← command.js    /cluster 人类命令（身份仍是 agent，人类专属动作 403）
 ├─ ctx.webServer    ← server.js     同源 prefix 路由 /plugins/agent-cluster（19 method+path + SSE；另含 /api/constrain 旧适配器）
 ├─ ctx.sidebar      ← index.js      左栏入口（sidebar.panellist，order 40）
 ├─ ctx.main         ← index.js      主区整页（ENTRY_ID="dsh-agent-cluster"，标题「集群治理」）
 ├─ sessionController← runner.js     节点 = 独立会话（subagent 可选，可回退）
 ├─ subagents        ← runner.js     subagent activation（父 agent 存活才可用）
 ├─ llm              ← catalog.js    目录 + resolveModelInfo（强度/能力等级只来自人工标记与平台声明字段）
 ├─ workspaceRegistry← engine/tools  按 id 解析真实路径（W18）
 └─ connection       ← server.js     Host 鉴权的兜底通道（回环且同源）
```

- `index.js` 是唯一装配点：读 `config`（policy/instanceId/routePath/token 等）→ 建 `CommitWriter`+`Engine`+`CapacityScheduler`+`Supervisor` → 注册工具/命令/路由/面板；资源一律 `ctx.effect()`/`ctx.on()` 返回 disposer。
- `server.js` 与 `tools.js` 都通过 `Engine` 公共方法交互，不直接读写文件、不互相 import 业务状态；`Engine` 内再调 `planner`/`constraints`/`capacity`/`artifacts`/`revisions`/`manuals` 纯逻辑模块。
- `command.js` 复用 `tools.js` 的 `normalize*`/`runNodeAction`/`render*`，只把参数翻译成引擎调用；身份由 `actorFromCommand` 固定为 `surface:"command", verified:false`。
- W26 另增管理层级协议 `messages.js`/`cluster-topology.js`（flat/dualLayer/recursive），但 engine/server/panel 尚未接线，运行期仍是事实上的单层 flat；协议细节与未做清单见 `agent-communication.md`。

## 3. 模块地图

| 模块 | 行数 | 职责要点 |
| --- | --- | --- |
| `index.js` | 1,087 | 宿主入口：配置归一、装配、四条通道注册、就绪闸门（就绪前 503/423）；W68 子代理事件先经 runner 受管团队同步处理再交 engine |
| `actor.js` | 252 | 身份与信任归一：从 Host 注入/Panel 会话/命令/工具拿真实主体，剥离请求体自述 |
| `contracts.js` | 717 | 可执行规则：TaskSpec/ModelNeed/Profile 校验、拓扑、effectiveK、完成口径、状态词表、usage 归一、节点权限三档 |
| `catalog.js` | 390 | 模型目录、家族先验、`origin/evidence`、人工覆盖（tier/capabilities 只来自人工标记与平台声明）、打分选型 |
| `planner.js` | 1,798 | 一句话目标 → 计划：节点/依赖、阶段门 G0–G2、模型选择、权限、提示词、结果/计划解析、摘要；W67 `maxFixRounds` 落计划与缺省；W68 unit `role:"lead"`/`teamSize` 校验、容量硬门与受管 lead 强制 `session`（`plan_invalid`） |
| `constraints.js` | 1,020 | 约束生命周期纯逻辑：归一、enforcement/validation、scope/timing、状态迁移、todo 计算 |
| `revisions.js` | 622 | 计划/执行/约束 revision 与 grant 覆盖证明（canonical hash） |
| `artifacts.js` | 816 | ResultEnvelope 校验、路径安全、内容 hash、投影 |
| `capacity.js` | 411 | 跨 campaign 全局容量调度（effectiveK、租约、等待队列、唤醒） |
| `supervisor.js` | 514 | 可销毁 tick 环：无进度/超时/汇报节流，投递状态机（显式 `delivered:true` 才算送达） |
| `runner.js` | 3,356 | 节点执行：会话/子代理、事件取数、usage、工作区解析、三档权限预设与漂移断言、超时、模型 fail-closed、有界 TurnTracker、退役幂等与工作区回收复核（W30）；W68 受管 lead 登记/成员工具面同步裁剪/违规回收/团队摘要与 tokens 单份归集；双击 `lead_requires_session`；正常与异常路径均幂等 `finalizeTeamAttempt` |
| `team.js` | 493 | **W68 新增**：受管团队纯状态——一阶成员准入（上限 teamSize、仅 lead 会话、拒绝再派生）、违规码、成员 tracker usage/actualModel 快照汇总、尽力取消与幂等收口；无 I/O、不写账本 |
| `node-surface.js` | 360 | 节点工具面裁剪：三档权限预设与逐项回读；W68 受管成员启动即全量 deny 并回执（裁剪失败 fail-closed）；`GOVERNANCE` 覆盖实际注册 21 个 `cluster_*`（表驱动双向差集为零） |
| `engine.js` | 12,935 | 状态机与编排：预检、计划、调度、验收/审计、finalize（W30 fail-closed 完成闸门/旧 completed 降级）、生命周期退役、安全回收工作区、暂停/续跑/取消/事件、软约束、插话、scorecard；W67 有限自动修复轮状态机/归因/中断；W68 lead 权重预留、团队回写与治理违规直接 failed 不自动重试（含异常路径单次入账）；P1-2 最终验收口径；P2-5 `projectOwner_thrash` 校验 |
| `commit-writer.js` | 1,530 | 实例单写者锁、不可变对象写入顺序、hash 链、quarantine、投影重建、reconcile |
| `ledger.js` | 525 | 只读账本：解析、链校验、摘要、按 campaign 过滤；W67 `projectFixRounds/fixRoundSummaryOf`；W68 `projectTeam/projectTeams` 白名单投影 |
| `migrations.js` | 750 | v2 根目录 → v3 实例布局的一次性只复制迁移 |
| `manuals.js` | 788 | 角色手册仓库：内置 7 角色（W68 新增 `lead`）、热加目录、按角色注入、版本/hash |
| `server.js` | 2,371 | REST v3 + SSE：鉴权、路由、actor、lean 投影、payload 组装、汇报 ack；W67/W68 摘要追加字段、nodeView `team/teamRole/teamSize`（只读派生） |
| `tools.js` | 2,781 | 21 个 `cluster_*` 工具（19 静态注册 + 动态 `cluster_accept`/`cluster_reject`）：入参校验、身份、调用引擎、文本渲染；W67/W68 修复轮/团队文本行与 `cluster_manual` role 枚举加 `lead` |
| `command.js` | 353 | `/cluster` 命令解析、动作分派、帮助与身份提示 |
| `messages.js` | 866 | 消息信封/身份/方向/路由矩阵/载荷预算/数据围栏/Inbox/投递幂等（协议层，engine 未 import） |
| `cluster-topology.js` | 648 | 管理层级 flat/dualLayer/recursive 校验、父子链/深度/工作区/权限/阶段、有界 rollup（协议层，engine 未 import） |
| `client.template.js` | 160 | 客户端模块壳（构建时内联面板） |
| `client.js` | 16,564 | 构建产物（`web/panel.js` + `panel-model.js` + 模板），不一致则门禁失败；W68 重建后 855,116 bytes（sha256 `df002edd3fa70720…`），含 `teamView` 与详情节点受管团队只读块 |

## 4. 端到端数据流

### 4.1 启动一次 campaign

1. 入口：`cluster_run` 或 `/cluster <目标>`；入参经 `normalizeStartRequest`（服务端/工具共用）归一为 `objective/workspace/units/constraints/stage/autonomy/supervisor/model`。
2. 工作区：显式 `workspacePath` → 会话 header `cwd`（`resolveSessionWorkspace`）→ `DSH_WORKSPACE`；只有 `workspaceId` 时先 `resolveWorkspacePath` 查注册表。解析不到返回 `workspace_unresolved`，**不落 blocked campaign**。
3. 预检：`assertWritableWorkspace` + 只读沙箱能力检测（`ensureWritable`）；不可写返回 503/423，不启动。
4. 计划：`planner` 归一 TaskSpec → 建节点/依赖 → 选模型 → 校验 Profile → 过 G0/G1/G2；任何一步 fail-closed（`plan.errors` 非空即 blocked）。
5. 提交：`campaign.planned`（含 plan/hash/revision）→ `state.json` 索引 + `campaigns/<id>.json` 快照。
6. 调度：`Engine.drive` 循环 → `CapacityScheduler` 按 effectiveK 发租约 → canary → 分层 → 集成 → 独立验收 → 审计。
7. 执行：`runner` 建会话（`addressed` 模式）/subagent，注入节点提示词 + 手册 + 约束 + 写作用域；从会话事件取结果、usage、停止原因，再严格解析结构化结果。
8. 权限：`runner` 按 `node.permission`（`readonly/workspace/full`）设置会话预设并复核，结束时再核对；漂移即判节点失败（W25）。
9. 验收/审计：独立 family、证据完整性、checks 的 blocking/required、canary 显式 pass、cell 显式 groupAccepted；`verified` 只随 `validated`。
10. 收口：`finalizeCampaign` 复核产物 hash（stale 则 blocked）→ 有 lifecycle 配置时退役节点会话/恢复只读/清理运行时工作区 → **完成闸门 fail-closed**：退役与尾巴不干净只写 `blocked`，不写 `completedAt`/完成证据；旧 `completed` 再次 finalize 不干净时降级并写 `finalized.demotedFrom`（W30）→ `campaign.completed`/`partially-deferred`/`blocked`/`cancelled`，写 scorecard。

### 4.2 运行中软约束

`applyConstraints` → 归一 + 权限（人类，或硬约束下 Agent 可建议）→ `campaign.constraints[]` 追加/替换/撤回 → `constraint.added/superseded/withdrawn`（**0003 提案，尚未实现**，见 ledger-events.md §4）→ 受管节点在**触发点**（每轮/每节点/每次产物写入）注入；未确认的约束在 `acknowledged` 前只对新人可用。

### 4.3 人类决策

`/api/approve`（人类 grant）→ 校验 scope/baseRevision/inputHash/expiresAt → `approval.granted` → 节点从 `awaiting-human` 恢复；`/api/answer` → `question.answered`，按 effect 推进（approve/revise/abandon/partial abort）；超时/取消 → `question.expired` + `question.defaulted`（默认不批准）。

### 4.4 观测

- 面板：`GET /api/state`（索引/注意力/容量）→ `GET /api/campaign?id&lean=1`（详情，省略手册全文）→ `GET /api/constraints|revisions|models|manuals`；SSE `/api/stream?ticket=` 推送 `hello`/`campaign` 事件，失败降级 2s 轮询。
- 工具：`cluster_list/status/observe` 返回结构化摘要；`cluster_export` 供人类归档（agent 恒 403）。
- 账本：`ledger.jsonl` 是唯一证据源；`ledger.js` 只读校验，导出走 `engine.exportCampaign`（manifest + 文件 + 账本证明）。
- 汇报回执：`POST /api/reports/ack`（verified human）确认 P0；`report.ackState/ackDeadline` 随详情返回，未确认超 TTL 会停批；面板暂无 ack 入口（W28）。

### 4.5 预算软硬分治（W87）

- **计划冻结**：`freezeBudget` 在计划期校验并冻结 `plan.budget`/`campaign.budget`（`maxTotalTokens`/`maxWallMs` 正整数；缺省按 `budgetN` 分档；非法 fail-closed；旧快照不追溯），`plan.budget` 仅审计快照，运行期调额不回写。
- **收据与口径**：`usage.receipt` 按持久 `receiptId` 幂等入账；实时累计毛耗 = `uncachedInput+cacheRead+cacheWrite+output`（含 cacheRead，四桶都耗完后按 coverage reliable 才触发 token 信号）；未知/不可靠时 known 仅为下界。`spent.tokens` 实时累计，`softExceeded.spentAtTrip` / `hardTrip.spentAtTrip` 是触限时点历史快照。
- **token 软治理**：达/超 `maxTotalTokens` 只写 `campaign.budget.soft_exceeded`、投影 `soft_exceeded`（软超预算·继续中）并发本项目负责人 inbox 提醒（每冻结基线一次）；不撤排队、不 drain/block、不 awaiting_human/P0、不等人类。本项目负责人通过 `cluster_budget`（set/clear/resume/cancel，必填 reason）自管；token 调额/取消只改 `campaign.budget`、写账本并递增 `adjustRevision`，不复位墙钟硬 latch。
- **墙钟硬上限**：`maxWallMs` 达/超仍硬 latch（`campaign.budget.exceeded` dims wall），撤未开始排队、在飞结算后 `blocked(budget_exceeded)` awaiting_human/P0；仅人类面板 `POST /api/campaign/budget/adjust` 可调（降≤已耗需 `confirmLower`），agent 工具禁止传 `maxWallMs`。
- **历史兼容**：旧 token-only latch 重放只迁软信号并清硬 latch 字段，不改 `campaign.status`；历史 `blocked(budget_exceeded)` 重启保持，只有本项目负责人显式 `resume/set/clear` 或人类调墙才解除；只清预算阻断并重调度 pending，不重试 failed/不重启 attempt/不清 pause、其他 block/P0。
- **契约与验证**：字段/事件/接口见 `docs/specs/contracts/{state-files,ledger-events,panel-projection-v3,tool-schemas-v3,rest-v3,rest-api,engine-runtime-v3,plan-v3,supervisor-v3}.md`；spec `docs/specs/archive/0026-w87-token-budget-soft.md`；回归 `tests/w87-token-budget-soft.test.js` + 更新 `w70-budget`/`w81-report-inbox`/`panel-source`/`tools`。
## 5. 存储与提交（摘要）

详见 `state-files.md`。要点：

```
~/.dsh/storages/agent-cluster/
├─ shared/            models.json（人工强度覆盖）、manuals/（热加手册）
├─ migrations/        legacy-v1.done.json | legacy-v1.failed.json
└─ instances/<instanceId>/
   ├─ state.json          v3：{version:3, instanceId, campaigns, updatedAt, head, seq}
   ├─ ledger.jsonl        hash 链，seq/prevHash/hash
   ├─ campaigns/<id>.json 投影快照
   ├─ campaigns/<id>/revisions/<executionRevision>.json
   ├─ campaigns/<id>/results/<nodeId>/<attemptId>.json
   ├─ blobs/sha256/<sha256>   不可变大对象（0600）
   ├─ leases/                 容量租约（可选）
   ├─ writer.lock             单写者锁
   └─ quarantine.json         隔离标记
```

- 一次提交固定四阶段：**校验/幂等 → 写不可变对象（blobs/revision/result）→ 追加账本 → 写投影**。投影失败不回滚账本，标 `projectionDirty` 并可 `rebuildProjections`。
- 锁：`writer.lock` 以 `wx` 创建；pid 存活判 `lock_held`，损坏拒绝接管；takeover 有 30s guard + generation/fencingToken（取 max+1）。只允许一个进程写一个实例。
- 隔离：坏链（`ledger_corrupt`/`ledger_chain_invalid`）或坏对象（`missing_object`/`object_hash_mismatch`）→ 写 `quarantine.json` 并转只读；**不往坏链追加** `campaign.quarantined`（0003 有、实现无）。
- 迁移：v2 根目录 → `instances/default`，只复制不删不改，invalid 即 fail-closed，marker 决定幂等；`models.json`/`manuals` 迁到 `shared/`。

## 6. 接口层

| 通道 | 入口 | 语义 |
| --- | --- | --- |
| 工具 | `tools.js` 11 个 | agent 可调用；身份不可自证，人类专属动作 403；输出 `{text, ...}` 供渲染 |
| 命令 | `command.js` 19 个动作（含 stop/addEvent 别名） | 人类在对话里用；身份是 agent，所以 approve 等仍 403（提示去面板） |
| REST | `server.js` 19 组（含 `/api/reports/ack`） | 面板同源调用；三层鉴权 + actor 归一；错误统一 `{ok:false, code, error, details?}` |
| SSE | `GET /api/stream?ticket=` | 一次性 ticket（60s、单次消费），`hello` + `campaign` 事件；token 不允许出现在 URL 查询参数 |
| 面板 | `web/panel.js` | 左栏入口 + 主区整页；列表/详情/模型强度三视图；只做展示与同源 POST，不做业务判断 |

## 7. 状态机

- campaign：`planning → planned → running → listening/awaiting-human/paused/deferred/blocked → completed|cancelled`。`completed`/`cancelled` 是唯一终态；终态只读（约束、控制、event 均拒）。
- node：`pending → running → submitted → accepted|rejected → completed|failed|awaiting-human|deferred`。
- 权限：`node.permission ∈ readonly | workspace | full`；verify/audit 恒 readonly，full 仅 S3/S4，unit 不得高于 campaign（W25）。
- 完成口径：`missionComplete` 只认 `units > 0`、`independentUnits ≤ units`、每个单元有 accepted 且证据完整；`unknown/submitted/notExercised` 一律不算通过。
- 失败语义：fail-closed 优先于便利——未知 risk/writeMode/owner、不可能的 deadline、模型不存在、路径逃逸一律拒绝并落事件。

## 8. 安全

1. **回环**：只接受 `127.0.0.1/::1/localhost` 的 socket 与 Host。
2. **同源**：带 Origin 的写请求必须与 Host 同源，或双方都在回环。
3. **token**：`x-agent-cluster-token` 或 GET 查询参数；SSE 用 ticket；`connection` 服务可用时作为 Host 级兜底。
4. **身份**：REST body 的 `actor/panel` 自述忽略；`actorFromRequest` 只认 Host 注入；人类 grant 要求 `verified:true` + `principalId`，agent 代签 403（`human_grant_required`）。
5. **权限**：跨工作区执行、共享写、导出、手册保存/删除、r2/r3 审批全部人类专属。
6. **数据**：仓库无凭据、无真实会话内容；运行期 0600；导出默认不含正文（需显式 `includeContent`）。

## 9. 与 0003 的差异（未实现）

| 提案 | 现状 |
| --- | --- |
| `plan.revision.*`、`constraint.added/superseded/withdrawn/delivered/acknowledged/failed` 事件 | 未实现；`revisions.history` 只有 `campaign.constraint`（见 ledger-events.md §4） |
| `artifact.*`、`capacity.*`、`report.*`、`lease.*`、`migration.*`、`campaign.quarantined` 事件 | 未实现（账本 55 kind 里没有） |
| `state.health`、`state.router`、`/api/approvals` | 未实现；等价信息在 `attention`/`seat`/`queue`/`detail.approvalRequests` |
| deadline 单独事件 | 复用 `campaign.blocked` + `payload.deadline:true`（engine.js:922） |
| 单点对话 S4、continuous → listening 真实链路 | 只有单测/骨架，未在真机跑通 |
| `state.json` 拆分指针 | 未做；当前每次提交全量重写（P2，见 PROGRESS.md §6） |
| 管理层级/消息信封（0003 P0-3/P0-4） | 仅协议层 `messages.js`/`cluster-topology.js`；engine 未接线，campaign 无父子字段 |
| 汇报人工确认（W28 ReportSafe） | `ackReport`/`POST /api/reports/ack` 已实现；面板无 ack 入口 |

## 9.1 W67/W68 增量数据流（2026-12-18，0021）

- **自动修复轮**：独立验收纯质量拒绝 → `maybeOpenFixRound` 重开被拒 producer（新 attempt/会话，prompt 附清洗后的拒绝原因围栏）→ 失效受影响下游 → `fix.round.opened` → 新 verifier 会话复验 → `settleFixRoundOnVerification` 写 `fix.round.completed`（passed/rejected）→ 通过走原收口 / 仍拒且有余量开下一轮 / 耗尽写 `fix.round.exhausted` 后原 `blockCampaign(verification_rejected)`。**第二轮红队 P1-2 最终口径**：`verdictOk=false` 时 `acceptedUnitIds` 完全不生效；仅此前 `verdictOk=true` 真正接受且未被重开的旧 accepted（`genuinelyAcceptedBefore`，如 u2）在中间轮保留；被重开但 `pass:false` 仍列 accepted 的 u1、以及 submitted 未真正接受的单元清 `verified/validated/acceptedAt` → `rejected` 并入 `qualityRejectedUnits`/本轮原因/下一轮重开；耗尽/无轮可开全量清 rejected。`maxFixRounds=2/3` 多轮同规则：中间 `pass:false` 只重开 u1 保留 u2；终验 `true` 时 u1 修复后接受且 u2 不被错误重开；终验 `false` 全 rejected + exhausted。非质量失败不开轮不耗额度；人工 retry 不清 `fixRounds`。默认 `maxFixRounds=0`（仅 `verify:true` 独立验收缺省 1），硬上限 3。
- **受管 lead 团队**：计划 `unit.role:"lead"+teamSize` → 计划期校验（仅 lead 可带、1..8、整组容量 `effectiveK≥1+max(teamSize)`、一阶无嵌套；**P1-3 受管 lead 强制 `session`**：policy/plan/unit `nodeMode` 为 `subagent` 或任一非 `session` → `plan_invalid`）→ engine 为 lead 预留 `1+teamSize` 槽位 → runner 启动前再闸 `lead_requires_session`（不激活/不建会话/不发 prompt）→ 登记 lead 会话、放行其 `subagent`；成员启动即裁剪为全量 deny 且不能再派/治理/审批，超额或裁剪失败计违规并尽力回收；**P0-1** `GOVERNANCE` 与真实注册 21 个 `cluster_*` 表驱动一致，普通/成员全禁、lead 仅放行 `subagent` → attempt 收口 `finalizeTeamAttempt`（正常返回与异常 catch 均先幂等调用）汇总 tracker usage/actualModel（tokens=lead+成员一份）；**P1-4** 异常对象携带 `failureCode:"team_governance_failed"`、`noAutoRetry:true`、`teamViolationCodes`、`team` 摘要与合计 tokens（保留原 message）；engine 回写 `node.team`，`node.completed/普通 node.failed` 附原始摘要；治理违规由 engine 直接 `failed+NODE_FAILED`、只记一次 `node.failed`、只入账一次、不自动重试、不进修复轮，payload 用 `projectTeam` 投影。账本不新增团队 kind；成员不计真实分母、不算独立验收。`P2-5` `projectOwner_thrash` 要求 `supersedes` 存在、同工作区、活动/非终态旧单且 `residuals` 非空。
- **投影与边界**：`campaignSummary` 追加 `fixRounds/fixRoundSummary/maxFixRounds/currentFixRound/teams[]`；`/api/campaign` `nodeView` 追加 `teamRole/teamSize/team`。旧字段/旧快照兼容、无迁移/新文件/开关。**W68 面板最小展示（受管团队只读事实）**：`web/panel-model.js` 新增 `teamView(team,node)`（归一/截断/抹除已知完整会话 ID 与 `session-…` 长 ID，普通节点 null）；`web/panel.js` 只在既有 campaign 详情节点追加受管团队 chip、违规警示与默认展开的只读 `<details data-field="node-team">`（状态/结果/关闭原因、团队/lead/成员 tokens、成员 label/运行态/工具面回执三态（`surface.ok===true`→`surfaceState:"ok"`/mute「工具面已裁剪」；`ok===false`→`"failed"`/bad「裁剪失败」并仅此时显示脱敏 `surfaceError`；缺失/null/非布尔→`"missing"`/mute 中性「无回执」，不猜失败）/模型、违规与被拒摘要、截断提示，全部 textContent）；受管 lead 节点会话行只显示末 8 位。`lib/client.js` 用 `node scripts/build_client.js` 重建（855,116 bytes，sha256 `df002edd3fa70720…`）；W64/W65/W66 既有面板行为与投影不变；面板最终 329 pass（`panel-model` 149 + `panel-source` 175 + `panel` 5）。**已知风险（如实披露）**：① **P2-6** `TeamRegistry.teams/memberToLead` 只增不删，长寿命进程多轮/多 campaign 会累积，当前未做有界清理；`teams≤32` 只是摘要投影上限。② **P2-7** 后端 `projectTeam` 投影仍返回完整 `leadSessionId/subagentId` 且 `label/error` 未深度净化；契约允许后端完整，靠前端 `teamView` 完整 ID 脱敏与错误净化（非后端脱敏保证）。③ 真实宿主 `ctx.tools.restrict` 首次工具调用拦截未真机验收；W67/W68 真实模型端到端未真机验收（隔离实例模型目录为空/无凭据），隔离合成夹具 UI 冒烟仅加载/API/团队三态 PASS，真实 turn NOT_EXERCISED，不得写成已通过。

## 10. 测试与门禁

```bash
cd dsh-plugin && node --test tests/*.test.js   # 1641/1641，84 suites（W67/W68 第二轮红队收口，2026-12-18，约 27–33s）
bash dsh-plugin/scripts/gate.sh --quick        # ESM 语法 + build_client --check + 技能卫生体检 + 单测 + manifest
```

- 纯逻辑模块（contracts/planner/constraints/revisions/artifacts/capacity/catalog/manuals）单测覆盖边界与 fail-closed。
- 执行环用 `tests/fake-runner.mjs` 假执行器跑完整 campaign（计划→调度→验收→finalize→导出）。
- 面板一致性：`scripts/build_client.js --check` 要求 `web/panel.js` 与 `lib/client.js` 同步；改面板必须重建。
- 技能卫生（W79）：`gate.sh --quick` 在单测前运行 `scripts/check_skill_hygiene.js`（现行提示词版本链/术语/关键语义/体量预算，阻断）；发布/热加载前还须按 `docs/implementation/runbooks/skill-hygiene.md` 做独立审阅并登记 `docs/implementation/skill-hygiene-register.md`。
- 真实实例验证与桌面矩阵见 `docs/implementation/PROGRESS.md` §5 与 `runbooks/desktop-validation.md`。

## 11. 关键文件索引

| 想改什么 | 先看 |
| --- | --- |
| 校验/选型/完成口径 | `lib/contracts.js`、`lib/catalog.js` |
| 拆任务/阶段门/结果解析 | `lib/planner.js` |
| 状态机/审批/调度/收口 | `lib/engine.js` |
| 会话执行/超时/usage | `lib/runner.js` |
| 存储/账本/锁/隔离 | `lib/commit-writer.js`、`lib/ledger.js` |
| REST/SSE/鉴权 | `lib/server.js`、`lib/actor.js` |
| 工具/命令 | `lib/tools.js`、`lib/command.js` |
| 消息/管理层级（协议层） | `lib/messages.js`、`lib/cluster-topology.js`；先读 `docs/architecture/agent-communication.md`（engine 未接线） |
| 面板 | `dsh-plugin/web/panel.js`（改完 `bash dsh-plugin/scripts/build_client.js`） |
| 契约 | `docs/specs/contracts/*.md` |
| 发布/验收 | `docs/implementation/runbooks/*.md` |

## 12. 运行期价值观覆盖层（2026-12-21 补充，已随 595b63d 落地并复验；后续称谓统一见 v24）

- **模块分工**：`lib/values-core.js` 保留内置六卡与 `valuesCoreBlock(cards?)` 渲染；新增 `lib/values-store.js` 负责覆盖层的校验、规范化、原子读写与清空；`lib/server.js` 暴露面板读取投影与人类写路由；`lib/engine.js` 的 `valuesState()` / `valuesItemsForPrompt()` / `saveValues()` / `resetValues()` 做路径解析与只读保护；`lib/planner.js` 的 `nodePrompt` 消费可选卡片。
- **数据流**：人类在 `#/values` 编辑 → `POST /api/values`（回环 + 同源 + token + 已验证人类）→ `Engine.saveValues` → `<stateDir>/shared/values.json`（legacy `<store.dir>/values.json`），或 `reset` 删除该文件 → 之后新组装节点提示词 / 新尝试通过 `engine.valuesItemsForPrompt()` 现读 → `valuesCoreBlock(customCards)`。坏文件 fail-safe 回退内置并标 `corrupt:true`；无覆盖回内置精简基线。
- **边界与审计**：只改运行期共享文件，不改仓库内置文案/手册/证据，不追溯已冻结提示词；不新增工具、审批/验收/容量语义、revision、SSE 事件或账本事件。读写契约见 `docs/specs/contracts/state-files.md`、`rest-api.md`、`rest-v3.md`、`panel-v3.md`、`panel-projection-v3.md`、`manuals-v3.md`。
