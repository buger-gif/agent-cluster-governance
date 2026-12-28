# 账本事件契约（现行实现）

> **0044 补充（2026-12-22，目标契约 · 待实现验证）**：公开任务工具收敛为 `cluster_task`/`cluster_team`/`cluster_peers`/`cluster_peer_send`（见 `tool-schemas-v4.md`）；旧 `cluster_*` 工具与 `/cluster` 退隐。新面不改 `team.*` 事件 kind，S2 原生工作池以 `queue.*` 事件留证（文末 0044 补充，未独立验收）；G4 的交付→独立复核→真人接受证据链仍未实现。本文旧工具名只作旧实现记录。

> 基线：2026-12-16 工作树（0013 项目负责人运营模型 P0）；W19 遗留的行号引用可能与当前文件有偏移，以代码为准。唯一写入口：`dsh-plugin/lib/commit-writer.js`（行信封）与 `lib/engine.js` 的 `persist(campaign, kind, payload)` / `store.append(kind, campaignId, payload)`（事件内容）。
> 事件是**证据**：只追加、可校验、不可改写；任何结论（验收、审批、导出）必须落到账本，不依赖对话记忆。
>
> **`campaignId` 落盘口径**：不挂 campaign 的事件在 engine 调用 `store.append(kind, null, payload)`；`CommitStore.append` 归一为 `campaignId:"journal"` 后交 `CommitWriter`，因此真实账本行的 `campaignId` 是 `"journal"`（不是 JSON null）。下文表格写 `campaignId:null` 表示逻辑上不挂 campaign；读取/校验落盘行以 `"journal"` 为准。


> 同目录的 `engine-runtime-v3.md` 是 v3 实施期冻结稿；若与本文件冲突，以本文件（W19 起；行号以代码为准）为准。

## 1. 信封与不变量

```json
{"seq":13,"at":"2026-12-14T15:04:05.000Z","kind":"node.completed","campaignId":"cmp_ab12cd34",
 "payload":{"nodeId":"u1","kind":"unit","summary":"…","hash":"<sha256>","sessionId":"…","tokens":{"input":1,"output":2}},
 "hash":"<sha256>","prevHash":"<上一条>"}
```

1. `seq` 从 1 连续递增；`prevHash` 指向上一条 `hash`；`hash = sha256(canonical({seq,at,kind,campaignId,payload,prevHash}))`，与 `lib/ledger.js` 的 `entryHash` 一致（`commit-writer.js:196`）。
2. 一次提交只追加**一条**事件；对象（blob/revision/result/快照）先落盘，账本行随后，最后投影（顺序见 `state-files.md` §5.3）。
3. `kind` 是稳定公开契约；**不得**在同一 `kind` 下悄悄改 payload 语义（面板/导出/验收依赖它）。新增字段只能可选追加。
4. payload 必须结构化、可脱敏：**不写真实 token/密钥/个人路径/完整提示词**；节点正文只给 `hash`，正文进 blob。
5. 禁止手工 append：只有 engine/commit-writer 能写；坏链状态下不写（隔离见 `state-files.md` §7）。
6. 事件名用 `domain.action` 小写点分；`campaign.saved` 是 commit-writer 在 kind 缺省时的兜底名。

## 2. 按域分组

### 2.1 campaign.*

| kind | 触发 | payload 关键字段 |
| --- | --- | --- |
| `campaign.started` | launch 成功（人工门/自主放行后） | `stage`、`risk`、`actor`(principalId 或 null)、`selfDecided?` |
| `campaign.planned` | 拆解+拓扑+选型通过 | `objective`、`topology`、`errors[]`（通常空） |
| `campaign.blocked` | 计划失败/验收不过/超时/deadline | `reason` 或 `error`、`errors[]`、`preflight?`、`deadline?`、`reasons[]` |
| `campaign.completed` | 终态收口（finalize） | `scorecard`、`tokens{input,output}`、`finalizedAt`、`residuals`(残留节点数)、`closedQuestions?`(string[]，本次关闭的问题 id) |
| `campaign.partially-deferred` | 通过但存在延后节点 | `deferred[]`、`accepted` |
| `campaign.deferred` | r3/不可逆子图延期等人类 | `deferred[]`（节点 id） |
| `campaign.paused` / `campaign.resumed` | 人工/安全点暂停恢复 | `by?`、`reason?`；2026-12-17 起另有可选 `actor`（归一 actor 或 `null`，见文末 W60 补充） |
| `campaign.cancelled` | 取消（含 question abandon） | `closedQuestions?`(string[]，本次关闭的问题 id)；另见 W60 补充的可选 `actor`；**W73**：`reason?`（trim 后 1..500 字；旧调用/无 reason 为 `null`）、`impact`（取消前影响快照）、`checkpoint`（自动断点）；`cancelledNodes`/`releasedSlots`/`confirmed` 既有 |
| `campaign.abandoned` | 人类放弃 | `questionId`、`by`；2026-12-17 起另有同形 `actor`（保留 `by`，见文末 W60 补充） |
| `campaign.event` | 旧 `/cluster event`（0044 已退隐，待删）追加 | `text`、`by` |
| `campaign.pace` | 调整节奏 | `reportIntervalMs`、`noProgressMs`、`stallLimit` |
| `campaign.constraint` | 约束 add/supersede/withdraw | `revision`、`hash`、`operations[]`、`deliveries[]`、`invalidations[]` |
| `campaign.retry` | 整 campaign 重试 | `attempts`/`reason` |
| `campaign.reconciled` | 启动对账补投影 | `added[]`/`missingCampaigns[]` |
| `campaign.redelivered` | 重启后重投待办 | `questions[]`、`approvals[]` |
| `campaign.report` | 汇报（节流后） | `kind`(dashboard/digest/decision/p0)、`text`、`questionId?` |
| `campaign.report.delivery` | 每次投递尝试的结果（delivered/retrying/failed；task-0007 起如实登记） | `reportId`、`deliveryState`（`delivered\|retrying\|failed`） |
| `campaign.no-progress` | 连续窗口无进度 | `windowMs`、`stallLimit`、`ticks` |
| `campaign.safety-pause` | 安全点暂停 | `reason`、`constraintId?` |
| `campaign.listening` | 单点对话待命 | `budget?`、`since` |
| `campaign.created` | W41 attach 首次落出受治理 campaign 快照 | `title`、`topology`、`unitCount`、`source?` |
| `campaign.adopted` | W41 纳管完成（含 adoption 记录） | `campaignId`、`nodeId`、`adoption`、`warnings[]` |
| `campaign.subagent.observed` | W41 影子子代理观测（start/end 元数据） | `subagentId`、`parentSessionId`、`label`、`activity`、`at` |
| `campaign.subagent.adopted` | W41 影子升级为受治理节点 | `subagentId`、`nodeId`、`adoptedAt`、`adoptedBy` |

### 2.2 node.*

| kind | 触发 | payload |
| --- | --- | --- |
| `node.started` | 节点开始一次尝试 | `nodeId`、`attempt`、`attemptId`、`revision`、`model`(label)、`capacity`、`deadlineAt` |
| `node.completed` | 节点成功产出信封 | `nodeId`、`kind`(unit/cell/verify/audit/integrate)、`summary`、`hash`、`sessionId`、`tokens`、`nodeSurface`（W44 裁剪回执；无则 `null`）、`nodeSurfaceWindow?`（仅 subagent 模式） |
| `node.failed` | 执行失败/超时/容量非法/交互面裁剪失败 | `nodeId`、`error`、`stopReason?`、`budget?`、`capacity?`、`nodeSurfaceFailure?{code,reason,sessionId,at}`（W44） |
| `node.awaiting-human` | 节点需人类决定 | `nodeId`、`reason` |
| `node.paused` | 节点暂停 | `nodeId`、`reason?` |
| `node.retried` / `node.retry` | 单节点重试 | `nodeId`、`attempt`、`by?` |
| `node.reverified` | 单节点重验 | `nodeId`、`attempt`、`by?` |
| `node.session` | 会话 id 绑定（早期落账） | `nodeId`、`sessionId` |
| `node.steered` / `node.steer.failed` | 运行中插话成功/失败 | `nodeId`、`text`、`error?` |
| `node.adopted` | W41 纳管节点绑定 `sessionId` | `nodeId`、`sessionId`、`sessionMode:"native"`、`adoption`、`adoptedFromShadow?` |

### 2.3 验收/审计/产物

| kind | 触发 | payload |
| --- | --- | --- |
| `verification.applied` | 验收结论写回 | `node.verification` 对象（verifier 节点/结论/reasons/checkedAt 等） |
| `cell.accepted` / `cell.blocked` | 细胞验收 | `nodeId`、`accepted`、`units`/`reasons` |
| `canary.passed` / `canary.blocked` | 金丝雀结论 | `nodeId`、`checked`/`reasons` |
| `audit.passed` | 独立审计通过 | `nodeId`、`acceptance`/`scorecard` |
| `result.artifact.changed` | 产物清单变化（shrink/replace） | `nodeId`、`hash`、`before/after` |

### 2.4 approval.*

| kind | 触发 | payload |
| --- | --- | --- |
| `approval.requested` | 需要人类/自主放行 | `requestId`、`action`、`risk`、`scope`、`reason` |
| `approval.granted` | 人类/自主放行成功 | `requestId`、`grantId`、`action`、`scope`/`approvedScope`、`risk`、`policyVersion`、`approver`(principalId)、`actor`(signerFacts)、`selfDecided`、`proof`、`legacy`、`closedQuestions?`(string[]，问题 approve 恢复时本次关闭的问题 id) |
| `approval.verified` | grant 校验通过 | `requestId`、`proof`（hash/challenge） |
| `approval.invalidated` | grant 失效（revision/scope 变） | `requestId`、`reason` |
| `approval.expired` | TTL 到期 | `requestId`、`expiresAt` |
| `approval.self-decided` | auto/guided 下 r2 自决 | `risk`、`scope`、`policyVersion` |
| `approval.self-decided-rejected` | 自决被策略拒绝 | `reason` |
| `approval.grant-verification-failed` | grant 校验失败 | `requestId`、`reason` |

> `approval.granted` 有两条代码路径（问题 approve 恢复延后节点 / 面板审批），字段并集如上；`approver` 只认签名者 principalId，agent 代签会 403 且不落账。

### 2.5 question.*

| kind | 触发 | payload |
| --- | --- | --- |
| `question.asked` | 产生待人类决策 | `questionId`、`kind`、`reversible`、`deferral`、`text` |
| `question.answered` | 人类回答 | `questionId`、`by`、`answer`、`effect`(approve/revise/abandon) |
| `question.defaulted` | 超时按默认 | `questionId`、`option`、`defaultedBy` |
| `question.expired` | TTL 到期仍未答 | `questionId`、`ttlMs`/`expiresAt` |

> 关闭开放问题**不产生独立事件**：全仓不存在 `question.closed`。`campaign.completed`、`approval.granted`、`campaign.cancelled` 在关闭仍为 `open` 的问题时，把本次关闭的问题 id 放进可选 `closedQuestions`（string[]，可为空数组；旧事件可能没有该字段）。问题对象本身置 `state="cancelled"`，并写 `closedAt`（ISO 时间）、`closedReason`（`campaign-completed` / `campaign-cancelled` / `approval-granted`）、`answeredBy="system:<closedReason>"`、可读 `answer`；已 `answered` / `defaulted` / `expired` 的问题不改写。旧数据里终态 campaign 残留的 `open` 问题由面板投影兜底为 `cancelled`，不回写账本。

### 2.6 其他

| kind | 触发 | payload |
| --- | --- | --- |
| `manual.attached` | 手册下发到 campaign | `manuals[]`（含 id/role/version/hash）、`errors[]`、`manualSetHash` |
| `model-profiles.updated` | 面板保存模型覆盖表 | `count`（覆盖条数） |
| `workspace.hidden` | W59 面板软隐藏事业群（`engine.setWorkspaceHidden`，状态实际变化时） | `{workspace:<分组键>, by:<principalId|null>, note, at}`；`campaignId:null`；只影响面板显示，不动 DSH 工作区注册/campaign |
| `workspace.unhidden` | W59 面板恢复已隐藏事业群 | `{workspace:<分组键>, by:<principalId|null>, at}`；`campaignId:null` |
| `project_card.hidden` | 面板 `POST /api/projects/hide`（人类；`hidden` 缺省 true）软隐藏项目卡（`engine.setProjectCardHidden`，写 `ui-hidden.json.hiddenProjects`，不动 DSH 工作区/campaign；幂等重复不写不记账） | `{projectId, name, by:<principalId|null>, note, at}`；`campaignId:null` |
| `project_card.restored` | 同一面板入口 `hidden:false` 恢复项目卡（删 `hiddenProjects` 条目） | `{projectId, by:<principalId|null>, at}`；`campaignId:null` |
| `project.parallelism.updated` | 面板 `POST /api/projects/parallelism`（人类；`engine.setProjectParallelism`）保存项目默认并行度限额；仅实际变化时原子写 `project-parallelism.json` 后追加，同值 `changed:false` 不写不记账；append 失败不回滚已写配置（`ledgerRecorded:false`） | `{workspaceId, from:<旧限额>, fromConfigured:<旧限额是否为显式配置>, to:<新限额>, by:<principalId|null>, at}`；`campaignId:null` |
| `project_owner.revoked` | W85 人类在面板 `POST /api/project-owners/revoke`（confirm:true）撤销一个在岗 primary/temp 名册身份（`engine.revokeProjectOwner`）；只释放名册身份，不删会话/campaign/工作区、不改 supervisor 绑定 | `{workspaceId, role:"primary"|"temp", projectOwnerId, sessionId, name, state:"revoked", by:<principalId|null>, reason, generation, at}`；`campaignId:null`；主项目负责人撤销使 generation 前进 1 并可重新 ensure（新会话在岗后旧会话不能再 claim），temp 撤销不改 generation |
| `project_owner.removed` | W59 从 `project-owners.json` 名册永久删除一个已结束项目负责人（`engine.removeEndedProjectOwner`；活体 409 不落事件） | `{workspaceId, role:"primary"|"temp", projectOwnerId, sessionId, name, state, by:<principalId|null>, reason, at}`；`campaignId:null`；与 `project_owner.revoked`/`project_owner.temp_expired` 区分：这是名册清理，不改变会话或 campaign 状态 |
| `export.completed` | 导出成功（`engine.js:5405`） | `dirHash`、`manifestHash`、`counts{files,bytes,objects,artifacts,envelopes,ledgerEntries}`、`includeContent`、`ledgerHead`、`ledgerSeq`、`actor` |
| `campaign.saved` | commit 未给 kind 的兜底 | 调用方 payload 原样 |

> `export.completed` 的 append 失败只记日志不失败导出（`engine.js:5406-5409`），这是已知语义弱点：归档已写但账本未记。复核导出证据时必须同时看 `manifestHash` 与账本，不能只看目录存在。

## 3. kind 全集（60 + 7 = 67，见 §3.1）

```
approval.expired                approval.grant-verification-failed  approval.granted
approval.invalidated            approval.requested                  approval.self-decided
approval.self-decided-rejected  approval.verified                   audit.passed
campaign.abandoned              campaign.adopted                    campaign.blocked
campaign.cancelled              campaign.completed                  campaign.constraint
campaign.created                campaign.deferred
campaign.event                  campaign.listening                  campaign.no-progress
campaign.pace                   campaign.partially-deferred         campaign.paused
campaign.planned                campaign.reconciled                 campaign.redelivered
campaign.report                 campaign.report.delivery            campaign.resumed
campaign.retry                  campaign.safety-pause               campaign.started
campaign.subagent.adopted       campaign.subagent.observed
canary.blocked                  canary.passed                       cell.accepted
cell.blocked                    export.completed                    manual.attached
model-profiles.updated          node.adopted                        node.awaiting-human
node.completed
node.failed                     node.paused                         node.retried
node.retry                      node.reverified                     node.session
node.started                    node.steer.failed                   node.steered
question.answered               question.asked                      question.defaulted
question.expired                result.artifact.changed             verification.applied
campaign.saved
```

### 3.1 0013 新增 kind（7 个，全集 67）

0013 的项目负责人治理只新增下列 7 个 kind，**没有改名**（改名停在第 0 阶段：旧 kind 冻结，不用别名）。

| kind | 触发 | payload 要点 |
| --- | --- | --- |
| `campaign.delivered` | `cluster_deliver`/`engine.deliver` | `{evidenceHash, acceptanceOwner, by, planRevision, pendingItems}` |
| `campaign.accepted` | `cluster_accept` | `{by, messageId?, ackNonce?, quoteHash?, acceptedAt, goal}`；`quoteHash` 只为可选审计记录，不校验原文 |
| `campaign.rejected` | `cluster_reject` | `{by, messageId?, ackNonce?, quoteHash?, reason?, revision}` |
| `campaign.report.acked` | 人类在面板/工具确认报告已读 | `{reportId, ackNonce?, by}` |
| `campaign.supervisor.rebound` | 监工/项目负责人会话重绑 | `{from, to, sessionId}` |
| `goal.completed` | goal 双条件成立 | `{goalId, at}` |
| `goal.premature_complete` | 提前 complete 被拦下并重开 | `{goalId, at, remaining?}` |

补充（既有 kind 的新语义，不改名）：`campaign.delivered` 不再等于「完成」，`status` 变 `delivered`（非终态）；`campaign.reconciled` 增加 `action="goal-reopen"` 场景。

**未落账（现状，勿当已实现）**：名册的 `primary_created`/`temp_created` 与 duty 状态迁移（`claimed/sent/acked/escalated/frozen`）主要**只写 `project-owners.json`/`duty.json`，不保证进 `ledger.jsonl`**；`charter.*`/`decision.*` 也只是内存事件（`charter.js`）与签字回执结果，不进 `ledger.jsonl`。`projectOwner.*` 内部事件中，revoked/removed 以及 engine tick 观察到的 temp 到期/未知 tick 事件会由引擎改名后追加账本（见下）；registry 内部事件 `type` 仍是 camelCase。要落账需同时改本文件与 `docs/architecture/overview.md` §9。

> W85 补记（2026-12-20）：`project_owner.revoked` 已由 `engine.revokeProjectOwner` 真正追加到 `ledger.jsonl`（见上表与 W85 补充）；其余 `projectOwner.*` 当时现状不变，勿把名册事件当账本事实。后续 2026-12-22 补记已把其余 `projectOwner.*` 账本 kind 全小写合法化，但内部事件 `type` 与历史日志不改，仍未落账的名册/duty 事件不因改名自动进账本。

> 2026-12-22 补记：`project_card.hidden` / `project_card.restored` / `project_owner.revoked` 已改为全小写合法 kind；同日深夜，直接 append 与 campaign 事件的其余残留也一并合法化——`projectOwner.removed`→`project_owner.removed`、`projectOwner.resume`→`project_owner.resume`、`projectOwner.standdown`→`project_owner.standdown`、`projectOwner.standdown.effects`→`project_owner.standdown.effects`、`projectOwner.standdown.hostSchedules`→`project_owner.standdown.host_schedules`、`projectOwner.thrash`→`project_owner.thrash`、fallback `projectOwner.tick`→`project_owner.tick`、`campaign.projectOwner.nudged`→`campaign.project_owner.nudged`。真实 `CommitWriter` 的 `KIND_RE` 可接收并落账；旧日志中已有条目照常可读，不回写。内部事件 `type`（如 `projectOwner.temp_expired`、`projectOwner.future_*`）、409 错误码与 duty kind 不因账本改名而变；tick 的 `projectOwner.temp_expired` 映射为 `project_owner.temp_expired`，其余未知 type 才落 `project_owner.tick`，payload 仍保留内部 `type`。

> 验证状态（2026-12-22 22:04）：第二轮独立复审 PASS（无阻断；真实 `CommitWriter` 回归 7 tests；仅单 engine/单进程，未验真实宿主、真实团队准入）；隔离真机 UI 回读 `verified:true`，新增事件为小写 `project.parallelism.updated`（`campaignId:"journal"`）；该批已于 2026-12-22 23:06–23:07 安全窗口热载，热载后未对该切片单独回读。范围与未验项见 `docs/implementation/PROGRESS.md` 顶部。

**已取消/收窄的项目负责人事件（2026-12-16 取消主项目负责人租约起，历史账本仍可读）**：`projectOwner.lease_expired`、`projectOwner.promoted`（temp 自动升 primary）**不再产生**；`projectOwner.absent` 不再因「时间过去 / 没调工具」产生，只保留状态事实派生（工作区登记过项目负责人但当前无在岗 primary，如被 revoke 后；属于 duty 派生而非账本事件）。`projectOwner.temp_expired` 仍因 temp 显式 TTL 到期产生（只过期/计数，不晋升），引擎以账本 kind `project_owner.temp_expired` 追加。

## 4. 未实现的事件（0003 提过，代码里没有）

| 提案 kind | 现状 |
| --- | --- |
| `plan.revision.created/updated`、`constraint.added/superseded/withdrawn/delivered/acknowledged/failed` | **无**；约束只在 `campaign.constraint` 记一条，`/api/revisions` 历史因此几乎为空（见 `rest-api.md` §4.5） |
| `artifact.registered/verified/rejected` | 无；产物变化记 `result.artifact.changed` |
| `capacity.rejected/reserved` | 无；容量问题并入 `node.failed{capacity:true}` / `campaign.blocked` |
| `report.sent/failed` | 无；用 `campaign.report` + `campaign.report.delivery` |
| `lease.acquired/released/fenced` | 无；互斥由 `writer.lock` 文件承担，不落账 |
| `migration.*` | 无（迁移只写 `migrations/legacy-v1.done.json`，不写账本，保证 head 不变） |
| `campaign.quarantined` | **禁止写**（坏链不可再追加）；隔离只在 `quarantine.json` |
| `campaign.deadline-exceeded` | 无；用 `campaign.blocked{deadline:true}`（`engine.js:922`） |
| `audit.*` 全集 | 只有 `audit.passed`；未通过并入 `campaign.blocked{reasons}` |
| `verification.*` 全集 | 只有 `verification.applied`（payload 即 verification 对象） |

新增事件时必须同时更新本文件、`docs/architecture/overview.md` §9 与 `PROGRESS.md`；只在代码里加 kind 视为契约破坏。

## 5. 读法（面板/工具/导出）

- 面板：`GET /api/campaign` 的 `ledger[-60]` 只回 `{seq,kind,at}`；`detail.approvals` 来自 campaign 投影，不遍历账本。
- 工具：`cluster_status {ledger:true}` 回最后 12 条 + 链校验；`engine.verifyLedger()` 失败只报 `断在 #N（reason）`，不返回可写句柄。
- 导出：`manifest.ledger.entries` 带完整 payload（已脱敏），`proof{algorithm,length,head}` 供第三方复算。
- 验收/回放：任何「谁批准了什么」都要能从 `approval.granted` + `question.answered` + `export.completed` 复原；对话记录不是证据。

## 补充（W48）

- `campaign.reconciled`：`action="requeue-orphans"` 等动作，payload 带 `reason/from/to/nodeIds`。
- `campaign.orphan-recovered`：`{nodeIds, reason:"orphan-running"}`；节点 `retryHistory` 追加 `{reason:"orphan-running",from:"running",to:"pending"}`。
- `campaign.report.unacked`：`payload.ackState` 为 `gate-blocked`；`resume`/`approve` 后同一 reportId 不再二次停批（旧条目 `ackState="superseded"`）。

## 补充（W85，2026-12-20）

- `project_owner.revoked`：只由 PanelServer `POST /api/project-owners/revoke` → `engine.revokeProjectOwner` 产生（已验证本地面板人类；confirm:true、非空 reason、可选 expectedGeneration CAS）。被拒的撤销（未鉴权/自证 agent 403、422、404、409 `projectOwner_fenced`/`projectOwner_state_stale`、503）不落事件、不改名册。成功先原子写 `project-owners.json` 再 append 本事件；落盘失败回滚内存名册且不落账；append 失败不回滚名册撤销（`ledgerRecorded:false`）。payload 的 `by` 只取入口 actor 的 `principalId`，不采信 body 自证。
- **复核修订（2026-12-20）**：上表与初稿漏列的部分以本 bullet 为准——`project_owner.revoked` payload 同时含 `epoch`、`seq`（撤销后名册值）；primary 与 temp 撤销都会推进工作区 `epoch` 与名册 `seq`，只有 primary 撤销推进 `generation`。撤销并将该 session 写入工作区 `revokedSessions` 持久墓碑，因此旧 session 后续 ensure 永远 403 `projectOwner_session_revoked`（即使槽位为空或重载后），不是只在「新 primary 已上岗」时 409；其他未撤销 session 可正常接管。双实例都持旧快照时，首个撤销落盘后另一实例凭旧 `generation/seq` 重试须 409 `projectOwner_fenced`/`projectOwner_state_stale`，不得重复撤销或擦掉墓碑。

## 补充（W59，2026-12-16）

- `workspace.hidden` / `workspace.unhidden`：面板软隐藏表（`ui-hidden.json`）的状态变化镜像；幂等调用不重复记。payload 极小、不含路径以外任何正文；只记事实，不删任何历史。账本 append 失败不回滚隐藏表（响应 `ledgerRecorded:false`）。
- `project_owner.removed`：只由 PanelServer `POST /api/project-owners/remove` → `engine.removeEndedProjectOwner` 产生（人类在面板触发）。被拒的删除（409 `projectOwner_live` / `projectOwner_state_stale`、404、422）不落任何事件。名册删除是真删 `project-owners.json` 条目；落盘失败会回滚内存名册且不落事件；落盘成功后 append 失败不回滚（`ledgerRecorded:false`）。`projectOwnerId` 可为 `null`（旧 temp 记录无 projectOwnerId 时按 sessionId 命中）；`name` 取 `agentName || name || null`。

## 补充（W60，2026-12-17）

- **control actor（0015 D）**：`campaign.paused` / `campaign.resumed` / `campaign.cancelled` 的 payload 增可选 `actor`：归一后的调用者身份 `{principalId, kind, origin, trust}`（`actor.js` 的 `normalizeActor` 形状，冻结对象），无可验证调用者身份时为 `null`。既有字段全部保留（`paused`/`resumed` 原有 `by?`、`reason?` 不删除；`cancelled` 的 `closedQuestions/cancelledNodes/releasedSlots` 等照旧并新增 `actor`）。只由工具层/引擎入口从宿主注入的 `exec.agent` 或面板鉴权身份取得，不接受调用方在参数里自填 `actor`。
- `campaign.abandoned` 的 payload 增同形可选 `actor`（无身份时 `null`），**保留**旧字段 `by`（仍为 `principalId` 字符串回落链 `actor?.principalId || question.answeredBy || "human"`）。
- **只写新事件**：上述 `actor` 仅出现在 2026-12-17 之后新产生的暂停/恢复/取消/放弃事件里；旧账本事件没有该字段，读取方按 `actor ?? null` 解释，**不回填历史、不重写旧账本、不新增事件类型**（kind 全集不变）。
- `campaign.projectOwner.busy-reminded`：**旧版只读**事件。现行在岗占用为纯内存采样；同一段连续忙碌首次达阈值（默认 5 分钟）仅提醒一次、不周期重发，成功送达才计数、失败下一轮同 id 重试，`idle` 后才结束本段并允许下一段再提醒（跨自然日只清当日统计、不重置忙碌段）。不再写该事件、不再落占用字段到 campaign/状态文件；旧账本里已有的 `campaign.projectOwner.busy-reminded` 条目照常可读可导出，不回填、不改写。不在 §3.1 新增 kind。

## W65 补充（2026-12-17）：只读复用既有事件，无新 kind
- `state.decisionDesk.recentDecisions` 仅从既有账本事件白名单只读派生：`approval.granted`、`question.answered`、`campaign.report.acked`、`campaign.accepted`、`campaign.rejected`（`approval.self-decided` 由纯分类器识别为非人类，但当前投影不纳入 recent）；不新增/不改写任何 ledger kind，不追加账本记录。分类规则（人类 actor/by、`via:"conversation"` 或 `ackBy:"human:message:*"`、`messageId` 证据；证据不足 unknown/legacy）与白名单输出字段见 `rest-api.md` W65 补充。`w65B` 扫描缓存只驻 engine 内存，不落盘、不建文件。
- **W65 终版补充**：`getDecisionDesk.recentDecisions` 仅含 `isHumanDecision===true` 的人类既有事件；`approval.self-decided` 仅纯分类器可识别为非人类，不进入 live recent。案头复制模板只用于 report/ack 确认回复，不自动调用 `cluster_report_ack`、不自动 ack、不发 `/api/control`；隔离克隆真点确认只追加既有 `campaign.report.acked`（原账本 5009 条不变 + 新增回执），r385 `finalize_blocked` 不因 ack 自动续跑。终版 `tests/decision-desk.test.js` 8 pass；全量 **1561 tests / 1561 pass / 0 fail / 82 suites**。
- **红队与最终隔离 smoke**：`w65-redteam` 复核关闭（P0-1/P1-1/P2-1 全闭环，lead 两处补充正确，无新增必须修缺陷；红队亲跑 panel-model+panel-source 316 pass，不含 panel.test 5 条，三者合计 321 与 lead gate 一致）。最终隔离 smoke（client 838189 B，SHA-256 前缀 `966a00c1ef7838c94de3c612`；HEAD `3f9868b` + 未提交工作树）：V2 fallback PASS（内存 fetch 拦截移除 decisionDesk+合成夹具、真实刷新；没有新增/修改任何 API）；V1 最终 live 部分 PASS（r385 待回执卡 NOT_EXERCISED：旧版在隔离克隆已确认致最终快照 counts.ack=0，非产品 FAIL；830018/831623 旧构建曾 PASS）；V3 375px 窄屏 NOT_EXERCISED。证据 `/tmp/ac-w65-20261217-213338/evidence/REPORT-final-838189.md`、`final-fallback-assertions.json`、`final-state-r385-fixture2.json`。

## W67/W68 补充（2026-12-18，0021）：修复轮事件 + 团队证据随节点入账

> 仍遵守账本追加式、hash 链、旧事件不改写。W67 **新增 3 个事件 kind**（`fix.round.opened/completed/exhausted`）；W68 **不新增团队 kind**，只在既有节点事件 payload 追加可选 `team`。

### W67 自动修复轮
| kind | 触发 | payload |
| --- | --- | --- |
| `fix.round.opened` | 质量拒绝开启第 r 轮 | `{round,maxRounds,trigger:"verification_rejected",reopenedUnits[],producerSessions:{},producerNodes[],feedbackHash,reasonsHash,reasonsCount,failedReasons[{unitId,reason,hash}]}`；真实 session **不**入 opened |
| `fix.round.completed` | 本轮复验通过/仍被拒 | `{round,maxRounds,outcome:"passed"\|"rejected",verifierSessionId,verifierAttemptId,verifierFamily,producerSessionIds{unitId:sessionId},producerAttemptIds{unitId:attemptId},producerAttempts{unitId:n},tokens{input,output},reasonsHash,reasonsCount,residualUnits[]}`；被拒另带 `reasons[]`（`clampFixReasonText` 清洗控制/零宽/双向字符与围栏、折空白、按码点截 400 字含省略号，最多 20 条）；`verifierFamily` 为 `node.model?.family\|\|null` |
| `fix.round.completed`（中断） | 轮进行中被非质量停批或取消 | `{round,maxRounds,outcome:"rejected",reasonCode,interrupted:true,verifierSessionId,producerSessionIds,producerAttemptIds,producerAttempts,tokens,reasonsHash,reasonsCount:0,residualUnits[]}`；取消 `reasonCode:"campaign.cancelled"` 先写本事件再写 `campaign.cancelled`；不带 `reasons[]`/`verifierAttemptId`/`verifierFamily` |
| `fix.round.exhausted` | 额度用尽仍被拒（随后既有 `campaign.blocked{code:"verification_rejected"}`） | `{round,maxRounds,residualUnits[],reasonsHash,verifierSessionId,reasons[{reason,hash,truncated}]}` |

- 轮归因 `tokens` 只是从同一 `outcome.tokens` 按轮投影（input/output），**不是**第二笔入账；`node.tokens`/`campaign.usage` 总账已含修复轮每次 attempt，不新增 `fixRounds.totalTokens`。
- 投影（`ledger.js`）：`projectFixRounds(campaign)` 白名单输出每轮 `round,maxRounds,status(≤24),trigger(≤64),openedAt,closedAt,reasonsHash,feedbackHash,reopenedUnits≤64,producerSessionIds/producerAttempts/producerAttemptIds(各≤64键，字符串值≤200),verifierSessionId≤200,tokens{input,output},failedReasons[{unitId≤64,reason≤400,hash≤64,truncated}]`；`fixRoundSummaryOf` 输出 `{maxFixRounds,usedRounds,currentRound,activeRound,status,exhausted,remainingRounds,reopenedUnits,tokens}`；`campaignSummary` 追加 `maxFixRounds,currentFixRound,fixRounds,fixRoundSummary`。

### W68 受管 lead 团队
- **节点事件（完成/普通失败）**：`node.completed` 与普通路径 `node.failed` 的 payload 在 `node.team` 存在时附 `team: <runner _summary>`；`team` 含 `id/leadSessionId/campaignId/nodeId/unitId/teamSize/status("open"→"closed")/resultStatus/openedAt/closedAt/closeReason/members[]/rejected[]/violations[]/recoveries[]/tokens/leadTokens/memberTokens/capacityWeight/memberCount`。`members[]` 保留 `surface{ok,denied[],verifiedAbsent[],ignored[],guarded[],error?,missing?}`、`tokens{input,output,cached}`、`actualModel`（`guarded[]` 为 restrict 无法移除、改用宿主 `tools.guard` 按名拦截并回读确认的 agent-scoped 工具）；`rejected[]` 与 `violations[]` 可能含 `message/parentSessionId/teamSize` 等明细。**账本原文是内部排障证据**：含成员 sessionId、拒绝消息；不进公开摘要，面板只消费 `projectTeam`/`projectTeams` 的白名单投影（不暴露 denied/verifiedAbsent/ignored/missing 等 surface 明细与 recoveries 明细；仅给最小安全回执 `surface:{ok,error?}|null`）。
- **治理违规失败事件**：`blockCampaign({kind:"node.failed",code:NODE_FAILED})` 先后写入 `node.failed` 与 `campaign.blocked`（同一 payload）：`{nodeId,error(含 team_governance_failed),failureCode:"team_governance_failed",teamViolationCodes[],retryable:false,noAutoRetry:true,team?:projectTeam(node.team),nodeSurfaceFailure?}`；`blocked.evidence` 另含 `{attempts,failureCode,teamViolationCodes,retryable:false,noAutoRetry:true,team?}`。此路径**不写 raw `_summary`**；`node.team`（campaign 快照）仍为原始对象。
- **不新增团队 kind**：团队生命周期（open/closed/rejected/recovery）不是独立账本事件；由节点结果 payload 与后续既有事件（如 `campaign.blocked`/`node.retry`）体现。`node.retry` 等旧事件形状不变。
- **投影**：`projectTeam(team)`（无团队→null）白名单：`id,leadSessionId,campaignId,nodeId,unitId,teamSize,status,resultStatus,openedAt,closedAt,closeReason,capacityWeight,memberCount,tokens,leadTokens,memberTokens,members[],rejected[],violations[],recoveriesCount,truncated{members,rejected,violations}`；`members[]` 每项 `{subagentId,label,order,activity,governance,startedAt,endedAt,tokens,actualModel:{provider,model}|null,surface:{ok:boolean,error?:string}|null}`（`surface` 为**成员最小安全回执**：只留 ok 与清洗截断 ≤120 字的 error 文本，不含 denied/verifiedAbsent/ignored/missing 名单；原始成员无 surface → null）；`rejected[]` `{subagentId,code,reason,at}`；`violations[]` `{code,subagentId,message,at}`。文本上限 300 字（leadSessionId/subagentId 200、id 128、code/closeReason 64、provider 80、model 160；成员 surface.error ≤120 字）；`members≤16`、`rejected≤16`、`violations≤20`，超出计数进 `truncated`；`recoveriesCount` 只给数。`projectTeams(campaign)` 最多 32 条。`campaignSummary.teams` = `projectTeams(campaign)`；`/api/campaign` 的 `nodeView.team` = `projectTeam(node.team)`，另出 `teamRole/teamSize`。
- **治理违规证据位置**：runner `outcome.failureCode="team_governance_failed"`/`teamViolationCodes[]` 只在 runner 返回值；落盘后看 `node.failureCode`/`node.result.failureCode`、`node.error`、`node.team.violations[].code`（`team_size_exceeded/member_surface_failed/lead_closed/member_id_missing`，未知非空码也 fail-closed）与 `node.failed.payload.{failureCode,teamViolationCodes,team(投影)}`。`fixRounds[]` 不因团队治理违规开启或消耗。
- **第二轮红队 P1-4（异常路径，最终）**：runner `runAttempt` 正常返回与异常 `catch` 都先幂等 `finalizeTeamAttempt`；异常对象携带 `failureCode:"team_governance_failed"`、`noAutoRetry:true`、`teamViolationCodes[]`、`team` 摘要与合计 `tokens`（保留原异常 `message`，仅追加 `; team_governance_failed` 标记）。engine 失败路径接住并走同一治理违规分支：lead 节点**只写一次 `node.failed`、只入账一次、不自动重试、不进修复轮**；`node.failed`/`campaign.blocked` payload 仍为 `{nodeId,error,failureCode:"team_governance_failed",teamViolationCodes,retryable:false,noAutoRetry:true,team?:projectTeam(node.team)}`（与正常返回路径同形）。`fix.round.*` 事件不因治理违规开启/消耗。
- **P2-7 隐私已知风险（第四层）**：后端 `projectTeam`/`projectTeams` 白名单**仍返回完整** `leadSessionId`、成员/被拒/违规条目的 `subagentId`（仅限长），且 `label/reason/message/error` 只做长度截断/有限清洗、**未深度净化**（可能残留路径/敏感片段）；契约允许后端保留完整 ID 以支持 runner/追踪，由前端 `teamView` 做完整 ID 脱敏与错误净化后才进 DOM——不是后端脱敏保证。`teams≤32`、`members≤16`、`rejected≤16`、`violations≤20` 仅限制单 campaign 投影体积，不是注册表有界清理。 **（2026-12-18 后续修复，未发版：TeamRegistry 已按 TEAM_RETENTION_LIMIT=64 有界，仅淘汰最早 finalize 的团队，活跃/closed 未 finalize 团队不淘汰，并清理 memberToLead 与 childParents；projectTeam/projectTeams 已改为 ref-<12hex> 脱敏短引用（同投影内稳定可关联），label/reason/message/error 复用深度净化+截断（≤300/≤120），teamView 第二层保留；回归见 tests/team.test.js、tests/w68-backend.test.js。）**
- **P2-6 风险（运行时内存）**：`TeamRegistry.teams/memberToLead` 只增不删，账本/状态投影不改变该行为；长寿命进程会累积，当前不实施有界清理。 **（2026-12-18 后续修复，未发版：TeamRegistry 已按 TEAM_RETENTION_LIMIT=64 有界，仅淘汰最早 finalize 的团队，活跃/closed 未 finalize 团队不淘汰，并清理 memberToLead 与 childParents；projectTeam/projectTeams 已改为 ref-<12hex> 脱敏短引用（同投影内稳定可关联），label/reason/message/error 复用深度净化+截断（≤300/≤120），teamView 第二层保留；回归见 tests/team.test.js、tests/w68-backend.test.js。）**

## W69–W71 补充（2026-12-18）：新增账本 kind（additive，旧事件形状不变）

以下 kind 均已在 main `628e1ce` 代码核实（W69 纯前端不改账本；W71 已合 main（最终 `62eb2cb`）不改账本 kind，仅 plan revision payload 追加可选审计字段（含 `plan.budget` 冻结快照），见 `revisions-v3.md`）。

| kind | 触发 | payload（要点） |
| --- | --- | --- |
| `campaign.report.chairman_chat` | W70-1 通道② 项目负责人口语转述留痕（`cluster_report_soft_ack` → `recordReportSoftAck`） | `{campaignId,reportId,verifiedHumanAck:false,ackVia:"chairman_chat",reportedByAgentId,recordedAt,quoteSummary}`；仅软态，不改 `ackState`、不写 acked/closed、不降未签指标、不授权；重复软态不改变 `p0.unacked` 强回执状态 |
| `campaign.archived` | W70-2 人类归档（可逆、不改 status、不删账本/证据） | `{at,by,reason,status:归档前状态,actor}` |
| `campaign.unarchived` | W70-2 人类解档（不自动 resume；`dutyReopenEpoch+1`） | `{at,by,reason,status,previousArchived,actor}` |
| `campaign.abandoned` | W70-2 人类放弃并归档（在 `campaign.cancelled` 之后、`campaign.archived` 之前） | `{reason:"abandoned_by_human",by,actor,confirmed:true\|false,confirmedAt:confirmed?at:null,note:reason\|null,at}`；`confirmed` 只记录面板二次确认事实 |
| `usage.receipt` | W70-3 收据入账（按持久 `receiptId` 幂等；仅新计划启用预算时；终态/取消后迟到收据只记账不改状态） | `{receipt:{receiptId,campaignId,nodeId,attemptId,stage,path,known,buckets{uncachedInput,cacheRead,cacheWrite,output}\|null,rawBuckets,grossTokens\|null,source,reason,recordedAt}}`；缺稳定 `receiptId` 不写本事件（计 `unidentified`）。W70-3 D1 后 runner 适配层已把真实宿主 usage（`inputTokens/outputTokens/cacheReadTokens/totalTokens`）归一为 canonical 四桶再入账，`buckets` 为归一后四桶、`rawBuckets` 仅为诊断原始字段；真正缺桶仍 `known:false`、`grossTokens:null`，`normalizeReceipt` 的 fail-closed 规则未放宽。W70-3 D1b：团队受管成员的 `team.usage.receipts` 经 `outcome.usageReceipts` 进入本账本（lead 仍走 `outcome.receipts`，不双计）；显式 `known:false` 的 canonical 收据（含 extract 的全零占位四桶）保持 `known:false/grossTokens:null`，reason 保留（如 `usage_invalid`），仅作 unknown 计数 | **P1（2026-12-18，隔离分支 `fix/residual-p1p2-20261218` 待合）**：`TurnTracker` 明细超 64 条后写入的 `usage:<sid>:overflow` marker 同样作为 `usage.receipt` 入账：`known:false`、`buckets:null`、`grossTokens:null`、`source:"usage:overflow"`、`reason:"receipt_window_truncated"`，只计 unknown、使 coverage 非 reliable；同一会话重复 snapshot/重放共享同一 `receiptId` 幂等不双计。
| `campaign.budget.warning` | W70-3/W87 越过当前冻结上限 80%（每维每基线一次，仅提醒不阻断；另发本项目负责人 inbox digest） | token：`{dimension:"tokens",at,spent,limit,percent:floor,threshold:"80%"}`；wall：`{dimension:"wall",at,spentMs,limitMs,percent,threshold:"80%"}` |
| `campaign.budget.exceeded` | W87 仅墙钟 hard latch 首次触顶（不直接 block；撤未开始排队、不 abort 在飞；token 不再触发本事件，旧 token-only latch 重放迁为软信号） | `{at,reason,dims:["wall"],trigger,inFlight,overrun,spentAtTrip:{tokens,unknownReceipts,activeWallMs},limits:{maxTotalTokens,maxWallMs},coverage:{reliable,status}}` |
| `campaign.budget.extended` | W70-3/W87 调额（升高/未变）或本项目负责人 set；actorKind=human 或 agent（agent 仅 token） | `{at,reason,actorKind:"human"\|"agent",principalId,actorSessionId?,before:{maxTotalTokens,maxWallMs},after:{maxTotalTokens,maxWallMs},spent:{tokens,activeWallMs},revision:adjustRevision}` |
| `campaign.budget.lowered` | 调低上限（human 可调墙钟/token；agent 仅 token；墙钟且新上限≤已耗需 `confirmLower:true`） | 同上，另带 `confirmLower:boolean` |
| `campaign.budget.unblocked` | W87 调整后原 `blocked(budget_exceeded)` 解除并重调度 pending（仅预算阻断；仍越墙线则重新 latch；不重试 failed/不重启 attempt/不清其他阻断） | `{reason:"budget_adjusted_by_human"\|"budget_adjusted_by_projectOwner",blockedBy:"budget_exceeded",status,budgetRevision,actorKind:"human"\|"agent",principalId,adjustReason:<必填理由>}` |
| `campaign.budget.cleared` | W87 取消 token 软预算（`maxTotalTokens:null`，保留 `maxWallMs` 硬上限；不清计数、不改墙钟 latch） | `{at,reason,actorKind:"human"\|"agent",principalId,actorSessionId?,before,after:{maxTotalTokens:null,maxWallMs},spent:{tokens,activeWallMs},revision:adjustRevision}` |
| `campaign.budget.soft_exceeded` | W87 token 首次达/超冻结软上限（每冻结上限基线一次；软信号不阻断、不 P0、不等人类） | `{at,reason,dimension:"tokens",spentAtTrip:{tokens,unknownReceipts,activeWallMs,buckets:{uncachedInput,cacheRead,cacheWrite,output}},limit,overrunTokens,revision,limits:{maxTotalTokens,maxWallMs},coverage:{reliable,status}}` |
| `campaign.budget.resumed` | W87 本项目负责人经 `cluster_budget resume` 显式恢复历史 `blocked(budget_exceeded)`（只能预算阻断；墙钟硬阻断 409 不发本事件） | `{at,reason,actorKind:"agent",principalId:"agent:<sessionId>",actorSessionId,revision,before:{maxTotalTokens,maxWallMs},after:{maxTotalTokens,maxWallMs},spent:{tokens,activeWallMs},priorBlock:{code,reason,at,nodeId}}`；只解除该阻断并重新调度 pending，不重试 failed/不重启被打断 attempt/不清 pause/其他 block/P0 |
| `campaign.budget.restart_settled` | W70-3 启动时活跃段只结算到最后持久 `lastObservedAt`，空窗记 `unobservedGapMs` | `{at,activeMs,lastObservedAt,unobservedGapMs}` |

- 重放：启动/读取按账本 `usage.receipt`（每 campaign seq 游标增量）与 `campaign.budget.{warning,exceeded,extended,lowered,cleared,soft_exceeded,resumed,unblocked}` 按序恢复收据投影、warning/软超限基线、调额新基线与墙钟 latch，不依赖内存 seen set、不重复触发；旧 token-only latch 重放只迁为 `softExceededAt` 等软信号，不改 `campaign.status`，历史 `blocked(budget_exceeded)` 保持阻断直到本项目负责人显式 resume/set/clear。`campaign.report.chairman_chat` 与 duty 软态只抑制该 occurrence 对项目负责人的重复催办，强回执仍以 `campaign.report.acked`（面板验证人类/真实 user 消息）为准。
- W70-1 duty 持久化落盘 `version:2`（`subjectKey/occurrenceKey/softAckAt/softAckBy/softAck`），duty 队列不是账本 kind；`campaign.blocked` 新增 `category/nextAction` 等派生提示（旧字段保留）。W68-hardening 不新增团队 kind，原始成员收据/`teamWait` 仍在节点结果与既有 `usage.receipt` 入账中体现。

## W73 补充（2026-12-19）：`campaign.cancelled` 的 `reason` 与 `impact`

- `campaign.cancelled` payload 追加必有的 `impact`（旧账本事件无此字段仍可读，不回填历史）：`{units:{accepted,total}, tokens:{input,output,total,known,unknown,unmetered,unknownReceipts,coverageIncomplete}, nodes:{running,queued,inFlight,total}}`，在取消落状态前由 `buildCancelImpact(campaign, totalTokens, campaignUsage)` 计算；收据 unknown 或预算覆盖缺口（`receipts.coverage.reliable===false` / missing / pending expectations）均标 `unknown:true,known:false`（total 仅已知下界）；`nodes.running/queued` 是取消瞬间的在飞/排队数（随后节点会被置 failed）。
- `reason` 来自 `cluster_control action=cancel|stop` 的必填参数（工具层 trim 后 1..500 字校验）；写入 `campaign.cancelReason` 与账本 payload `reason`（trim，最多 500 字）。直接调用 `engine.cancel` 仍是可选 reason（兼容既有测试/旧调用），此时 payload `reason:null`。`confirmed` 仅记录既有确认事实，工具不要求额外确认。
- 影响快照只读、不是硬闸门；`cluster_control` 成功回执追加 `取消影响：…` 行并返回 `cancelImpact`。


## W80 补充（2026-12-19）：项目负责人持久停机

- `project_owner.standdown`：人类委托人在项目负责人原生会话说停止短令后先落盘再写入（幂等，重复停不重复写）。payload：`{workspaceId,projectOwnerId,sessionId,at,reason,by:{kind:"chairman-message",sessionId,messageId?,rpcId?,textDigest?},epoch,pausedCampaignIds,alreadyPausedIds,pauseErrors,suppressedReportIds,schedulePause:"unsupported_by_host",hostSchedulesRemainActive:true,activeHostScheduleIds:[],scheduleErrors:[],hostScheduleObservation:"pending"}`；`by` 仅取宿主 `message.source` 的 `kind:"user"` + `rpcId`，是证据摘要，不保存原文。该基本事实账本在等待宿主 schedule 只读观察之前提交。
- `project_owner.standdown.host_schedules`：随后只读 `schedule.catalog()` 观察的回填；payload `{sessionId,projectOwnerId?,workspaceId?,at,activeHostScheduleIds,scheduleErrors,schedulePause:"unsupported_by_host",hostSchedulesRemainActive:true}`。不表示插件暂停了宿主日程（平台无暂停 API）。
- `project_owner.standdown.effects`：supervisor tick 只读 sweep 发现新报告/新非终态 campaign/新 active 宿主任务时追加的幂等效果回填；payload 含 `pausedCampaignIds,alreadyPausedIds,pauseErrors,suppressedReportIds,activeHostScheduleIds,scheduleErrors,schedulePause,hostSchedulesRemainActive`。
- `project_owner.resume`：同会话原生恢复短令；payload 含 `previous`（上一 `standdown` 摘要）、`activeHostScheduleIds`、`schedulePause:"unsupported_by_host"`、`hostSchedulesRemainActive:true` 与 `restored:false`（仅解除停机，不自动恢复 campaign/report/宿主任务（宿主任务从未被暂停））。
- `projectOwner.registry.state`/`state` 仍 `active`；不删除 details。`campaign.report.delivery` payload 的 `deliveryState` 新增 `suppressed`（`deliveryError` 不写；由 report 记录上的 `deliveryError:"projectOwner_stood_down"` 表达）。

## W81 补充（2026-12-20）：报告入箱不新增事件；peer 通讯不写账本

- **不新增 kind**：W81 未扩大事件 kind 全集，没有 `campaign.report.inbox` 或 peer 通讯事件；`campaign.report.chairman_chat` 等既有事件不变。
- **`campaign.report` 照常写**：`engine.report` 不论是否走 inbox，仍在构造报告条目后 `persist(campaign, "campaign.report", {kind,text})`，所以每条 `deliveryState:"inbox"` 的常规 digest **仍有一条既有 kind 的 `campaign.report` 事件**（payload 形状不变）。它只是入箱，**不是送达**。
- **不写交付事件**：inbox 不入 ReportDelivery 队列，因此没有 `campaign.report.delivery`，也不会写 `deliveryState:"delivered"` / `failed` / `suppressed`。非 inbox 报告仍按既有路径写 `campaign.report.delivery`（W80 的 `suppressed` payload 不写 `deliveryError`，由 report 条目的 `deliveryError:"projectOwner_stood_down"` 表达）。`ledger.js` 的 `reportHealth` 只把 pending/retrying/缺状态计 pending、failed 计 failed，inbox 不计入二者（total 仍计入），投影口径未改。
- **peer 通讯不写 ledger/campaign**：`cluster_peer_send` 只写独立 `comm-journal.jsonl`（pending→终态两条记录，最多 2000 条/2 MiB，幂等键仅存 hash）；`cluster_peers`/`cluster_peer_inbox` 只读。无持久化事件、无 campaign 状态/复现变更、无项目负责人唤醒。

## 0042 补充（2026-12-22）：常驻团队 `team.*` 事件（新增 7 个 kind）

> **0044 入口映射（待实现验证）**：`team_hire/resize/fire` 等触发名改由 `cluster_team action=hire/list/resize/fire` 表达，`team_assign` 并入 `cluster_task action=start(teamId)`；`team.*` 七个事件 kind 与 payload 语义保留。团队交办旧词表/重启规则被 0044 §5.5 取代的部分见 state-files 的 0044 补充。

- **不挂 campaign**：`store.append(kind, null, payload)`，落盘账本行由 `CommitStore.append` 归一为 `campaignId:"journal"`；不改变 campaign 状态、投影或 `campaign.updatedAt`，不改既有 kind。事件在名册变更落盘后追加；`recordTeamEvent` 写账本失败只记 log、不回滚名册。
- **payload 约定**：均带 `at`（ISO 时间）；`by` 为 actor 的 `principalId` 或 `label`（自动收口/结算路径可为空）。`team.assignment_started` 在 prompt 成功排队后写；`team.fire_requested` 表示已转 `draining`，`team.retired` 在立即撤岗或 draining 交办收口后写。

| kind | 触发 | payload 关键字段 |
| --- | --- | --- |
| `team.hired` | `team_hire` 成功 | `teamId, workspaceId, name, maxWorkers, leaderSessionId, by, at` |
| `team.resized` | `team_resize` 成功 | `teamId, from, to, by, at` |
| `team.fire_requested` | active 团队有在飞交办时 `team_fire` → draining | `teamId, reason, by, at` |
| `team.retired` | 立即撤岗，或 draining 交办收口自动退役 | `teamId, reason, by?, at` |
| `team.assignment_started` | prompt 成功排队 | `teamId, assignmentId, name, by, at` |
| `team.assignment_completed` | watcher 回读当前交办的合格 completed 终局报告后结算 completed | `teamId, assignmentId, state, usage, at` |
| `team.assignment_failed` | 交办结算 failed：prompt 发送失败、watch 异常、重启对账、watcher 回合异常，或缺合格终局报告（`final_report_missing`）/等待超时/追等轮次耗尽 | `teamId, assignmentId, state, usage, stopReason?, by?, at` |

- **失败/重启与幂等边界**：prompt 发送失败（未成功排队，不写 started）、watch 异常、重启对账与 watcher 结算 failed 在名册落盘成功后追加 `team.assignment_failed`；持久化失败时不记失败事件、不清理运行态。active 团队随后清理该交办的运行周期；draining 团队在本次结算触发立即退役时先 finalize Lead runtime，再补 `team.retired`，之后才投递终态回执。重启/draining 结算后补 `team.retired`；对已 retired 团队重复 `team_fire` 不再追加 `team.retired`。`recordTeamEvent` 写账失败只记日志、不回滚名册；名册落盘失败不补事件。事件缺席不能证明未变更，完整行为见 `docs/specs/active/0042-persistent-teams-and-project-owner-people-management.md` §4；交办终局资格、等待与回执另见 `engine-runtime-v3.md` 与 `state-files.md` 的 2026-12-22 补充。回执投递不追加新的账本事件，也不写审批/验收。

## 0044 补充（2026-12-22，目标契约 · 待实现验证）：原生工作池 `queue.*`（S2 切片）

- **状态**：以下 5 个 kind 由 S2 的 `lib/work-queue.js` + `lib/engine.js` 写入，属**已写草稿、未独立验收**；尚未完成 G4/G6，不把 delivered 当 accepted。事件走既有 `persist(campaign, kind, payload)` 提交，不建第二份账本/数据库。

| kind | 触发 | payload 关键字段（S2 切片） |
| --- | --- | --- |
| `queue.item_claimed` | `cluster_task next` 原子领取并成功落盘后 | `taskId,itemId,claimId,owner,ownerKey,leaseUntil,attempt,inputHash,outputDir,limit,expiredClaims,at` |
| `queue.lease_expired` | 领取/完成路径回收过期 claim 时 | `taskId,expiredClaims,at` |
| `queue.item_delivered` | `cluster_task complete result=delivered` 成功落盘后 | `taskId,itemId,claimId,result,owner,summary,evidence,changedFiles,completedAt,at` |
| `queue.item_blocked` | `complete result=blocked` | 同上（result=`blocked`），需保留原因与证据 |
| `queue.item_released` | `complete result=released`，item 回 `open` | 同上（result=`released`）；保留历史 claim/attempt 证据 |

- **不变量**：失败不写成功事件；事件与 claim/item 变更在同一次提交成功后才可回读；同一 ActionKey 重试回放同一 claim，不重复追加领取事件。旧 watcher 的迟到回执不得覆盖新 attempt；任何 delivered 事件都不能替代独立复核/真人 accepted 证据。
- **未定**：独立复核 verdict、真人接受、报告/项目指标落盘的事件 kind 与 payload 尚未冻结；实现时须沿用现有证据/账本与真人入口，不得以 QA PASS 写 accepted。S2 审阅未修的 P1 未关闭前不得据此宣称验收。

## 0046 补充（2026-12-24，工作树实现 · 未独立验收）：`workqueue.leader_notified`

- **新增 1 个 kind**：`workqueue.leader_notified`。仅由 `lib/engine.js` 的 `notifyPoolLeaderForBatch(campaign, team)` 写入；触发于 `cluster_task action=start` 创建无 `teamId` 的 `items` 批次工作池后，插件选中 1 个 active 常驻团队并调用 `sessionController.prompt` 通知其 Leader 用 `cluster_task action=next` 领取。事件走 `this.persist(campaign, "workqueue.leader_notified", info)`，挂在当前工作池 campaign（`campaignId` 为工作池 taskId），不写独立 journal。
- **payload**：`{notifiedTeamId, leaderSessionId, delivered, itemCount, at}`，未确认送达（`prompt` 返回 `ok:false` 或无有效结果）时追加 `error`（如 `prompt_not_ok`，字符串截断 200 字）；`itemCount` 取 `workQueue.items` 的键数，缺工作队列时回退 `units` 长度。`campaign.workQueueDispatch` 同步记录同形信息。
- **写入边界**：`sessionController.prompt` 调用返回后写账本（`delivered:false` 也写审计）；账本写入用 try/catch 尽力而为，失败只忽略，不回滚已创建的工作池。目标非法、`team.status !== "active"`、`sessionController` 不可用时不写事件；`prompt` 抛错只更新 `campaign.workQueueDispatch`（`delivered:false` + `error`），不写本事件。通知失败不代表工作池可领取性变化，回执 `nextAction` 提示人工提醒 Leader 用 `next`。
