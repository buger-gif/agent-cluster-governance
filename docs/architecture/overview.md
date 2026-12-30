# 架构总览

- 适用版本：`dsh-agent-cluster@0.2.0`（npm 公开预览 / 开发中）。
- 现行实施规格：[0045 — 原生项目工作台与简单任务流](../specs/active/0045-native-project-workbench.md)；公开工具契约：[tool-schemas-v4.md](../specs/contracts/tool-schemas-v4.md)；其余契约以 `docs/specs/contracts/` 为准（`rest-api.md`、`state-files.md`、`ledger-events.md` 等）。
- 本文讲分层、数据流与设计取舍，不重复字段表；测试数量与门禁结果**以 `bash dsh-plugin/scripts/gate.sh --quick` 的实际输出为准**，不在此固化易过期数字。
- 早期历史提案与实施流水未随公开快照导出，不作为公开依据；现行行为以本仓库规格、契约、代码与测试为准。

## 1. 定位与边界

插件把《Agent 集群治理最终方案》落成 DSH 的一个**确定性搬运层**：

- 人类是唯一决策源：agent 只能调用公开 `cluster_*` 工具；关键审批、验收与不可逆动作必须**人类本人在面板/单点对话**做（`actor.verified`），agent 代签一律 403。
- 插件只做确定性部分：归一化、校验、排序、调度、账本、路由。所有判断理由外置成结构化字段（`risk`/`writeMode`/`enforcement`/`evidence`），不藏在提示词里。
- 不碰宿主：不开端口（走 DSH `webServer` prefix 路由）、零第三方运行期依赖（只有 `node:` 内置与 `ctx` 服务）、不改 profile。
- 运行期状态只写 `~/.dsh/storages/agent-cluster/`；仓库只放代码、测试、文档。

采用阶梯（S0–S4）与 autonomy 是**策略字段**，不是代码分支：默认 S0/S1、`autonomy=auto`；S3/S4 需显式开启并仍受审批/容量/fail-closed 约束。

## 2. 运行时拓扑

```
DSH host
├─ ctx.tools        ← public-surface / role-surface   5 个公开工具：cluster_task / cluster_team / cluster_user_action / cluster_peers / cluster_peer_send
 ├─ ctx.webServer    ← server.js                       同源 prefix 路由 /plugins/agent-cluster（REST + SSE）
 ├─ ctx.sidebar      ← index.js                        侧栏入口
 ├─ ctx.main         ← index.js                        主区整页，标题「集群治理」
 ├─ sessionController← runner.js                       节点 = 独立会话
 ├─ subagents        ← native-subagents / runner.js     原生子代理观测与受管团队
 ├─ llm              ← catalog.js                      模型目录与人工标记
 ├─ workspaceRegistry← engine/tools                     按 id/path 解析真实工作区
 └─ connection       ← server.js                        Host 鉴权的兜底通道（回环且同源）
```

- `index.js` 是唯一装配点：读 `config`（policy/instanceId/routePath/token 等）→ 建 `CommitWriter`+`Engine`+`CapacityScheduler`+`Supervisor` 等 → 注册工具/路由/面板；资源一律 `ctx.effect()`/`ctx.on()` 返回 disposer。
- `server.js` 与工具层都通过 `Engine` 公共方法交互，不直接读写文件、不互相 import 业务状态；`Engine` 内再调 `planner`/`constraints`/`capacity`/`artifacts`/`revisions`/`manuals` 等纯逻辑模块。
- 旧 `/cluster` 命令、独立团队报告工具及其他历史管理工具已退出公开面。
- 早期协议层模块（消息信封、管理层级校验）保留为纯逻辑实现与单测；是否接入运行期以当前代码 import 与测试为准，本文不把协议设计当作已启用能力。

## 3. 模块划分

| 领域 | 代表模块 | 职责要点 |
| --- | --- | --- |
| 宿主入口 | `index.js`、`runtime-info.js`、`presets.js` | 配置归一、装配、注册通道、就绪闸门、运行期能力与版本投影 |
| 身份与边界 | `actor.js`、`contracts.js`、`role-rules.js`、`role-tool-profile.js`、`role-surface.js`、`public-surface.js`、`node-surface.js` | 真实主体归一、任务/模型/权限校验、角色工具白名单与窄 schema、工具面裁剪回执与 fail-closed |
| 规划与执行 | `planner*.js`、`runner*.js`、`engine-attempt*.js`、`native-sessions.js`、`native-subagents.js`、`persistent-teams.js`、`team-report.js` | 任务/计划构建、会话与原生子代理执行、事件与 usage 采集、受管团队归属与收口 |
| 治理与调度 | `engine.js`、`capacity.js`、`supervisor.js`、`budget.js`、`charter.js`、`duty.js`、`duty-wake.js`、`occupancy.js`、`occupancy-delivery.js`、`project-owner-registry.js`、`project-parallelism.js` | 状态机与编排、容量租约、soft budget、待办与唤醒限速、项目负责人与项目并行度 |
| 队列与工作台 | `work-queue.js`、`work-projection.js` 等（以 `lib/` 实际文件为准） | 原生工作池、领取/交付、项目级只读投影 |
| 存储与账本 | `commit-writer.js`、`ledger.js`、`migrations.js`、`quarantine` 相关、`artifacts.js`、`revisions.js`、`constraints.js`、`manuals.js`、`values-core.js`、`values-store.js` | 单写者锁、不可变对象与 hash 链、隔离、迁移、证据/修订/约束/手册/价值观 |
| 接口与面板 | `server.js`、`web/panel.js`、`web/panel-model.js`、`scripts/build_client.js` | REST + SSE、同源鉴权、面板模型与渲染；`lib/client.js` 是构建产物，改面板后必须重建 |
| 协议层 | `messages.js`、`cluster-topology.js`、`peer-comm.js`、`peer-comm-messages.js` | 消息围栏/信封、管理层级校验、受限 peer 通信；纯逻辑与内存类为主，运行期接线范围以代码为准 |

## 4. 端到端数据流

### 4.1 交办与执行

1. 入口：项目负责人调用 `cluster_task`（`plan`/`start`/`list`/`view`/`report`/`stop`/`resume`；常驻 Leader 另可用 `next`/`complete`）或经由同源面板操作。
2. 归一：调用者身份来自真实 `exec.agent`/Host 注入；`workspaceId`/路径、团队、角色、claim/attempt 与状态由插件校验，`ActionKey`/`revision`/`lease`/`inputHash`/`outputDir` 由插件内部生成。
3. 构型：无 `items/schedule` 是单件，有 `items` 是批次工作池，有 `schedule` 是值守，有 `gates` 才产生真人关口；复杂异构任务才需要 `plan → start(planId)`。
4. 调度：工作进入内部任务/campaign 与 unit/claim 流水线；`CapacityScheduler` 按 effectiveK 与项目并行度发租约，受预算与依赖约束。
5. 执行：`runner` 建独立会话（或可回退的 subagent），按角色裁剪工具面并注入角色手册、core 价值观短句与两行常驻红线短块；从会话事件取结果、usage、停止原因，严格解析结构化结果。
6. 权限：按 `readonly/workspace/full` 设置并回读权限预设，结束时再核对；漂移即判失败并 fail-closed。
7. 复核：`complete(delivered)` 后自动派不同执行实体独立复核，通过记 `verified`；`verified` 不等于真人 `accepted`。
8. 收口：有界等待与终态回执；终态清理运行资源，保留断点、证据与账本；重启时仍 `running` 的常驻交办按 `failed/runtime_restarted` 有界收口。

### 4.2 人类决策

`/api/approve`（人类 grant）→ 校验 scope/baseRevision/inputHash/expiresAt → 审批事件 → 节点从 `awaiting-human` 恢复；`/api/answer` 按 effect 推进（approve/revise/abandon/partial abort）；超时/取消按默认不批准处理。真人签字只走真实人类入口，agent 不能代签。

### 4.3 观测

- 面板：`GET /api/state`（索引/注意力/容量/runtime）、`GET /api/workbench` 与 `/api/workbench/project`（项目工作台首屏与懒加载详情）、`GET /api/campaign`（详情）等；SSE `/api/stream` 推送事件，失败降级轮询。
- 交付与报告：`POST /api/reports/ack`（verified human）确认 P0；面板只做展示与同源 POST，不做业务判断。
- 账本：`ledger.jsonl` 是唯一证据源；`ledger.js` 只读校验。

### 4.4 预算软硬分治

- **计划冻结**：预算在计划期校验并冻结（`maxTotalTokens`/`maxWallMs` 正整数；缺省按 `budgetN` 分档；非法 fail-closed；旧快照不追溯），`plan.budget` 仅审计快照。
- **收据与口径**：`usage.receipt` 按持久 `receiptId` 幂等入账；实时累计毛耗四桶相加；未知/不可靠时 known 仅为下界。
- **token 软治理**：达/超 `maxTotalTokens` 只写软超限信号并提醒本项目负责人，不撤排队、不阻断、不生成 P0；由本项目负责人按规定调整/清除/恢复。
- **墙钟硬上限**：`maxWallMs` 达/超为硬上限，撤销未开始排队、在飞结算后进入预算阻断并等待真人处理；普通执行 agent 工具不允许传 `maxWallMs`，只有项目负责人基于当前回合真人消息调用 `cluster_user_action` 的人工动作才可调整。
- **契约**：字段/事件/接口以 `docs/specs/contracts/` 与 `0045` 为准。

## 5. 存储与提交（摘要）

详见 `state-files.md`、`engine-storage-v3.md`。要点：

```
~/.dsh/storages/agent-cluster/
├─ shared/            models.json、values.json、manuals/
├─ migrations/        旧布局迁移标记
└─ instances/<instanceId>/
   ├─ state.json          v3 索引
   ├─ ledger.jsonl        hash 链，seq/prevHash/hash
   ├─ campaigns/<id>.json 投影快照
   ├─ campaigns/<id>/revisions/<executionRevision>.json
   ├─ campaigns/<id>/results/<nodeId>/<attemptId>.json
   ├─ blobs/sha256/<sha256>   不可变大对象（0600）
   ├─ leases/                 容量租约（可选）
   ├─ writer.lock             单写者锁
   └─ quarantine.json         隔离标记
```

- 一次提交固定四阶段：**校验/幂等 → 写不可变对象（blobs/revision/result）→ 追加账本 → 写投影**。投影失败不回滚账本，标 `projectionDirty` 并可重建投影。
- 锁：`writer.lock` 以 `wx` 创建；pid 存活判 `lock_held`，损坏拒绝接管；takeover 有 guard + generation/fencingToken。只允许一个进程写一个实例。
- 隔离：坏链或坏对象时写 `quarantine.json` 并转只读；**不往坏链追加**。
- 迁移：旧布局 → 新实例布局，只复制不删不改，invalid 即 fail-closed，marker 决定幂等。

## 6. 接口层

| 通道 | 入口 | 语义 |
| --- | --- | --- |
| 工具 | `cluster_task`、`cluster_team`、`cluster_user_action`、`cluster_peers`、`cluster_peer_send` | 公开面只有这五个；按角色窄 schema 与真实调用者鉴权，人类专属动作 403 |
| REST | `server.js` 同源路由 | 面板同源调用；多层鉴权 + actor 归一；错误统一 `{ok:false, code, error, details?}` |
| SSE | `GET /api/stream` | 一次性 ticket，`hello` + 事件推送；token 不允许出现在 URL 查询参数 |
| 面板 | `web/panel.js` | 项目工作台 + 价值观页等；只做展示与同源 POST，不做业务判断 |

## 7. 状态机

- 交办/工作项：`open → running → delivered → verified`，以及 `blocked / released / stopped`；`accepted` 只用于项目/阶段最终结果或明确真人关口。
- 内部 campaign：`planning → planned → running → listening/awaiting-human/paused/deferred/blocked → completed|cancelled`；终态只读。节点级 `awaiting-human`/`deferred` 只挂起该节点及依赖闭包，独立分支仍在 running 内继续；只有等待闭包外没有可推进的 `pending/running/queued` 分支时才整体进入 `awaiting-human/deferred`。
- 权限：`node.permission ∈ readonly | workspace | full`；verify/audit 恒 readonly，unit 不得高于任务边界。
- 完成口径：`verified` 需要独立复核证据；`unknown/submitted/notExercised` 一律不算通过。
- 失败语义：fail-closed 优先于便利——未知 risk/writeMode/owner、不可能的 deadline、模型不存在、路径逃逸一律拒绝并落事件。

## 8. 安全

1. **回环**：只接受 `127.0.0.1/::1/localhost` 的 socket 与 Host。
2. **同源**：带 Origin 的写请求必须与 Host 同源，或双方都在回环。
3. **token**：`x-agent-cluster-token` 或受限查询参数；SSE 用 ticket；`connection` 服务可用时作为 Host 级兜底。
4. **身份**：REST body 的 `actor/panel` 自述忽略；`actorFromRequest` 只认 Host 注入；人类 grant 要求 `verified:true` + `principalId`，agent 代签 403。
5. **权限**：跨工作区执行、共享写、导出、手册保存/删除、高风险审批全部人类专属或受角色面严格约束。
6. **数据**：仓库无凭据、无真实会话内容；运行期 0600；导出默认不含正文（需显式 `includeContent`）。

## 9. 测试与门禁

```bash
cd dsh-plugin
npm install                                  # 仅装开发依赖 acorn（gate 复杂度检查用）
npm test                                     # 单元/集成测试
bash scripts/gate.sh --quick                 # ESM 语法 + build_client --check + 技能卫生体检 + 单测 + manifest
```

- 测试数量与耗时以 `bash dsh-plugin/scripts/gate.sh --quick` 的实际输出为准。
- 纯逻辑模块（contracts/planner/constraints/revisions/artifacts/capacity/catalog/manuals 等）单测覆盖边界与 fail-closed。
- 执行环使用假执行器跑完整流程（计划→调度→验收→finalize→导出），另有真实宿主形状的集成用例。
- 面板一致性：`scripts/build_client.js --check` 要求 `web/panel.js` 与 `lib/client.js` 同步；改面板必须重建。
- 技能卫生：`gate.sh --quick` 在单测前运行 `scripts/check_skill_hygiene.js`；发布前还须按 `docs/implementation/runbooks/skill-hygiene.md` 做独立审阅（内部维护仓另有审阅台账，未随公开快照导出）。
- 真实实例验证与桌面矩阵见 `docs/implementation/runbooks/desktop-validation.md`。

## 10. 关键文件索引

| 想改什么 | 先看 |
| --- | --- |
| 校验/选型/完成口径 | `lib/contracts.js`、`lib/catalog.js` |
| 拆任务/阶段门/结果解析 | `lib/planner.js` 及 `planner-*.js` |
| 状态机/审批/调度/收口 | `lib/engine.js` |
| 待办与唤醒限速 | `lib/duty.js`、`lib/duty-wake.js` |
| 会话执行/超时/usage | `lib/runner.js` |
| 存储/账本/锁/隔离 | `lib/commit-writer.js`、`lib/ledger.js` |
| REST/SSE/鉴权 | `lib/server.js`、`lib/actor.js` |
| 公开工具/角色裁剪 | `lib/public-surface.js`、`lib/role-rules.js`、`lib/role-tool-profile.js`、`lib/role-surface.js` |
| 消息/管理层级（协议层） | `lib/messages.js`、`lib/cluster-topology.js`；说明见 `docs/architecture/agent-communication.md` |
| 面板 | `dsh-plugin/web/panel.js`（改完 `bash dsh-plugin/scripts/build_client.js` 重建 `lib/client.js`） |
| 契约 | `docs/specs/contracts/*.md` |
| 维护 runbook | `docs/implementation/runbooks/*.md` |

## 11. 运行期价值观与常驻红线覆盖层

- **模块分工**：`lib/values-core.js` 保留六条完整卡、`valuesCoreBlock(cards?)`（文档/面板/校验用完整渲染）与 `valuesRoleBlock(role,{cards})`（角色 core 短句）；`lib/standing-rules.js` 维护红线全文、完整展示块与两行 prompt 短块；`lib/values-store.js`/`standing-rules-store.js` 负责覆盖层的校验、规范化、原子读写与清空；`lib/server.js` 暴露面板读取投影与人类写路由；`lib/engine.js` 做路径解析与只读保护；`lib/role-surface.js` 的受管角色 `prompt.context` 消费角色短句与红线短块，并对 active Owner 安装同一来源的管理基线（order 230，`lib/project-owner-goal-surface.js#PROJECT_OWNER_MANAGEMENT_BASELINE_TEXT`）；`nodePrompt` 不拼管理基线/红线/价值观。
- **数据流**：人类在 `#/values` 编辑 → `POST /api/values` / `POST /api/standing-rules`（回环 + 同源 + token + 已验证人类）→ 写入 `<stateDir>/shared/values.json` / `standing-rules.json`，或 `reset` 删除 → 之后新组装的受管角色提示词上下文（`valuesRoleBlock(customCards)` 与 `standingRulesPromptBlock(items)`）现读。坏文件 fail-safe 回退内置并标 `corrupt:true`；无覆盖回内置默认。
- **边界与审计**：只改运行期共享文件，不改仓库内置文案/手册/证据，不追溯已冻结提示词；不新增工具、审批/验收/容量语义、revision、SSE 事件或账本事件。读写契约见 `docs/specs/contracts/state-files.md`、`rest-api.md`、`rest-v3.md`、`panel-v3.md`、`panel-projection-v3.md`、`manuals-v3.md`。
