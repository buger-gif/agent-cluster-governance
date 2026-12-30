# 账本事件契约（现行实现）

> 唯一写入口：`dsh-plugin/lib/commit-writer.js`（行信封）与 `lib/engine.js` 的 `persist(campaign, kind, payload)` / `store.append(kind, campaignId, payload)`（事件内容）。
> 事件是**证据**：只追加、可校验、不可改写；任何结论（验收、审批、导出）必须落到账本，不依赖对话记忆。
>
> **`campaignId` 落盘口径**：不挂 campaign 的事件在 engine 调用 `store.append(kind, null, payload)`；`CommitStore.append` 归一为 `campaignId:"journal"` 后交 `CommitWriter`，因此真实账本行的 `campaignId` 是 `"journal"`（不是 JSON null）。下文表格写 `campaignId:null` 表示逻辑上不挂 campaign；读取/校验落盘行以 `"journal"` 为准。


> 同目录的 `engine-runtime-v3.md` 是 v3 实施期契约；若与本文件冲突，以本文件为准。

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
| `campaign.paused` / `campaign.resumed` | 人工/安全点暂停恢复 | `by?`、`reason?`、可选 `actor`（归一 actor 或 `null`） |
| `campaign.cancelled` | 取消（含 question abandon） | `closedQuestions?`(string[]，本次关闭的问题 id)、可选 `actor`、`reason?`（trim 后 1..500 字；旧调用/无 reason 为 `null`）、`impact`（取消前影响快照）、`checkpoint`（自动断点）；`cancelledNodes`/`releasedSlots`/`confirmed` 既有 |
| `campaign.abandoned` | 人类放弃 | `questionId`、`by`、同形可选 `actor` |
| `campaign.event` | 旧事件入口追加（历史兼容） | `text`、`by` |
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
| `campaign.created` | attach 首次落出受治理 campaign 快照 | `title`、`topology`、`unitCount`、`source?` |
| `campaign.adopted` | 纳管完成（含 adoption 记录） | `campaignId`、`nodeId`、`adoption`、`warnings[]` |
| `campaign.subagent.observed` | 影子子代理观测（start/end 元数据） | `subagentId`、`parentSessionId`、`label`、`activity`、`at` |
| `campaign.subagent.adopted` | 影子升级为受治理节点 | `subagentId`、`nodeId`、`adoptedAt`、`adoptedBy` |

### 2.2 node.*

| kind | 触发 | payload |
| --- | --- | --- |
| `node.started` | 节点开始一次尝试 | `nodeId`、`attempt`、`attemptId`、`revision`、`model`(label)、`capacity`、`deadlineAt` |
| `node.completed` | 节点成功产出信封 | `nodeId`、`kind`(unit/cell/verify/audit/integrate)、`summary`、`hash`、`sessionId`、`tokens`、`nodeSurface`（裁剪回执；无则 `null`）、`nodeSurfaceWindow?`（仅旧宿主忽略预留 childId 时的子代理窗口） |
| `node.failed` | 执行失败/超时/容量非法/交互面裁剪失败 | `nodeId`、`error`、`stopReason?`、`budget?`、`capacity?`、`nodeSurfaceFailure?{code,reason,sessionId,at}` |
| `node.awaiting-human` | 节点需人类决定 | `nodeId`、`reason` |
| `node.paused` | 节点暂停 | `nodeId`、`reason?` |
| `node.retried` / `node.retry` | 单节点重试 | `nodeId`、`attempt`、`by?` |
| `node.reverified` | 单节点重验 | `nodeId`、`attempt`、`by?` |
| `node.session` | 会话 id 绑定（早期落账） | `nodeId`、`sessionId` |
| `node.steered` / `node.steer.failed` | 运行中插话成功/失败 | `nodeId`、`text`、`error?` |
| `node.adopted` | 纳管节点绑定 `sessionId` | `nodeId`、`sessionId`、`sessionMode:"native"`、`adoption`、`adoptedFromShadow?` |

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
| `approval.granted` | 人类/自主放行成功 | `requestId`、`grantId`、`action`、`scope`/`approvedScope`、`risk`、`policyVersion`、`approver`(principalId)、`actor`(signerFacts)、`selfDecided`、`proof`、`legacy`、`closedQuestions?`(string[]，问题 approve 恢复时本次关闭的问题 id)；原生会话消息批准另有 `via:"conversation"` 与 `messageId` |
| `approval.verified` | grant 校验通过 | `requestId`、`proof`（hash/challenge） |
| `approval.invalidated` | grant 失效（revision/scope 变） | `requestId`、`reason` |
| `approval.expired` | TTL 到期 | `requestId`、`expiresAt` |
| `approval.self-decided` | auto/guided 下 r2 自决 | `risk`、`scope`、`policyVersion` |
| `approval.self-decided-rejected` | 自决被策略拒绝 | `reason` |
| `approval.grant-verification-failed` | grant 校验失败 | `requestId`、`reason` |

> `approval.granted` 有三条代码路径（问题 approve 恢复延后节点 / 面板审批 / 项目负责人模型经 `cluster_user_action` 携带当前回合原生用户消息），字段并集如上；`approver` 只认签名者 principalId（会话消息为 `human:message:<id>`），agent 代签会 403 且不落账。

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
| `workspace.hidden` | 面板软隐藏分组（`engine.setWorkspaceHidden`，状态实际变化时） | `{workspace:<分组键>, by:<principalId|null>, note, at}`；`campaignId:null`；只影响面板显示，不动 DSH 工作区注册/campaign |
| `workspace.unhidden` | 面板恢复已隐藏分组 | `{workspace:<分组键>, by:<principalId|null>, at}`；`campaignId:null` |
| `project_card.hidden` | 面板 `POST /api/projects/hide`（人类；`hidden` 缺省 true）软隐藏项目卡（`engine.setProjectCardHidden`，写 `ui-hidden.json.hiddenProjects`，不动 DSH 工作区/campaign；幂等重复不写不记账） | `{projectId, name, by:<principalId|null>, note, at}`；`campaignId:null` |
| `project_card.restored` | 同一面板入口 `hidden:false` 恢复项目卡（删 `hiddenProjects` 条目） | `{projectId, by:<principalId|null>, at}`；`campaignId:null` |
| `project.parallelism.updated` | 面板 `POST /api/projects/parallelism`（人类；`engine.setProjectParallelism`）保存项目默认并行度限额；仅实际变化时原子写 `project-parallelism.json` 后追加，同值 `changed:false` 不写不记账；append 失败不回滚已写配置（`ledgerRecorded:false`） | `{workspaceId, from:<旧限额>, fromConfigured:<旧限额是否为显式配置>, to:<新限额>, by:<principalId|null>, at}`；`campaignId:null` |
| `project_owner.revoked` | 人类在面板 `POST /api/projectOwners/revoke`（confirm:true），或项目负责人模型基于当前回合真人消息调用 `cluster_user_action action=revoke_project_owner` 撤销一个在岗 primary/temp 名册身份（`engine.revokeProjectOwner`）；只释放名册身份，不删会话/campaign/工作区、不改 supervisor 绑定 | `{workspaceId, role:"primary"|"temp", projectOwnerId, sessionId, name, state:"revoked", by:<principalId|null>, reason, generation, at}`；`campaignId:null`；主项目负责人撤销使 generation 前进 1 并可重新 ensure（新会话在岗后旧会话不能再 claim），temp 撤销不改 generation |
| `project_owner.removed` | 从 `project-owners.json` 名册永久删除一个已结束项目负责人（`engine.removeEndedProjectOwner`；活体 409 不落事件） | `{workspaceId, role:"primary"|"temp", projectOwnerId, sessionId, name, state, by:<principalId|null>, reason, at}`；`campaignId:null`；与 `project_owner.revoked`/`project_owner.temp_expired` 区分：这是名册清理，不改变会话或 campaign 状态 |
| `export.completed` | 导出成功 | `dirHash`、`manifestHash`、`counts{files,bytes,objects,artifacts,envelopes,ledgerEntries}`、`includeContent`、`ledgerHead`、`ledgerSeq`、`actor` |
| `campaign.saved` | commit 未给 kind 的兜底 | 调用方 payload 原样 |

> `export.completed` 的 append 失败只记日志不失败导出，这是已知语义弱点：归档已写但账本未记。复核导出证据时必须同时看 `manifestHash` 与账本，不能只看目录存在。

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

### 3.1 早期新增 kind（7 个，全集 67）

项目负责人治理只新增下列 7 个 kind，**没有改名**（旧 kind 冻结，不用别名）。

| kind | 触发 | payload 要点 |
| --- | --- | --- |
| `campaign.delivered` | 内部交付路径 `engine.deliver` | `{evidenceHash, acceptanceOwner, by, planRevision, pendingItems}` |
| `campaign.accepted` | `cluster_user_action` accept_delivery / 既有 engine 验收路径 | `{by, messageId?, ackNonce?, quoteHash?, acceptedAt, goal}`；原生会话 `by="human:message:<id>"`、`messageId` 为宿主消息 id；`quoteHash` 只为可选审计记录，不校验原文 |
| `campaign.rejected` | `cluster_user_action` reject_delivery / 既有 engine 拒收路径 | `{by, messageId?, ackNonce?, quoteHash?, reason?, revision}`；原生会话归因同上 |
| `campaign.report.acked` | 人类在面板或项目负责人模型调用 `cluster_user_action` ack_report 确认报告已读 | `{reportId, ackNonce?, by, messageId?, via?}`；会话确认 `via:"conversation"` |
| `campaign.supervisor.rebound` | 监工/项目负责人会话重绑 | `{from, to, sessionId}` |
| `goal.completed` | goal 双条件成立 | `{goalId, at}` |
| `goal.premature_complete` | 提前 complete 被拦下并重开 | `{goalId, at, remaining?}` |

补充（既有 kind 的新语义，不改名）：`campaign.delivered` 不再等于「完成」，`status` 变 `delivered`（非终态）；`campaign.reconciled` 增加 `action="goal-reopen"` 场景。

**未落账（现状，勿当已实现）**：名册的 `primary_created`/`temp_created` 与 duty 状态迁移（`claimed/sent/acked/escalated/frozen`）主要**只写 `project-owners.json`/`duty.json`，不保证进 `ledger.jsonl`**；`charter.*`/`decision.*` 也只是内存事件（`charter.js`）与签字回执结果，不进 `ledger.jsonl`。`projectOwner.*` 内部事件中，revoked/removed 以及 engine tick 观察到的 temp 到期/未知 tick 事件会由引擎改名后追加账本（见下）；registry 内部事件 `type` 仍是 camelCase。要落账需同时改本文件与 `docs/architecture/overview.md` §9。

> 账本 kind 均为小写合法形式；`project_owner.*`、`project_card.*`、`campaign.project_owner.*` 等旧 camelCase 名称已统一为下划线式并正常落账。旧日志中已有条目照常可读，不回写；内部事件 `type`、409 错误码与 duty kind 不因账本改名而变（tick 的 `projectOwner.temp_expired` 映射为 `project_owner.temp_expired`，其余未知 type 落 `project_owner.tick`，payload 保留内部 `type`）。仍未落账的名册/duty 事件不视为账本事实。

**已取消/收窄的项目负责人事件（历史账本仍可读）**：`projectOwner.lease_expired`、`projectOwner.promoted`（temp 自动升 primary）**不再产生**；`projectOwner.absent` 不再因「时间过去 / 没调工具」产生，只保留状态事实派生（工作区登记过项目负责人但当前无在岗 primary，如被 revoke 后；属于 duty 派生而非账本事件）。`projectOwner.temp_expired` 仍因 temp 显式 TTL 到期产生（只过期/计数，不晋升），引擎以账本 kind `project_owner.temp_expired` 追加。

## 4. 未记录的候选事件

| 候选 kind | 现状 |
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

新增事件时必须同时更新本文件与 `docs/architecture/overview.md`；只在代码里加 kind 视为契约破坏。

## 5. 读法（面板/工具/导出）

- 面板：`GET /api/campaign` 的 `ledger[-60]` 只回 `{seq,kind,at}`；`detail.approvals` 来自 campaign 投影，不遍历账本。
- 工具/视图：账本摘要与链校验以当前实现为准；`engine.verifyLedger()` 失败只报 `断在 #N（reason）`，不返回可写句柄。
- 导出：`manifest.ledger.entries` 带完整 payload（已脱敏），`proof{algorithm,length,head}` 供第三方复算。
- 验收/回放：任何「谁批准了什么」都要能从 `approval.granted` + `question.answered` + `export.completed` 复原；对话记录不是证据。

## 6. 补充：现行事件与边界

### 6.1 恢复、回执与停机

- `campaign.reconciled`：`action="requeue-orphans"` 等动作，payload 带 `reason/from/to/nodeIds`。
- `campaign.orphan-recovered`：`{nodeIds, reason:"orphan-running"}`；节点 `retryHistory` 追加 `{reason:"orphan-running",from:"running",to:"pending"}`。
- `campaign.report.unacked`：`payload.ackState` 为 `gate-blocked`；`resume`/`approve` 后同一 reportId 不再二次停批（旧条目 `ackState="superseded"`）。
- **control actor**：`campaign.paused` / `campaign.resumed` / `campaign.cancelled` / `campaign.abandoned` 的 payload 可带 `actor`（`{principalId,kind,origin,trust}` 或 `null`），来自宿主注入/面板鉴权身份，不接受调用方自填；旧字段保留，旧事件无此字段按 `actor ?? null` 解释，不回填历史。
- **`campaign.cancelled` 的 `reason` 与 `impact`**：payload 追加 `impact`（`{units:{accepted,total}, tokens:{...}, nodes:{running,queued,inFlight,total}}`，取消前影响快照，只读、不是硬闸门）与可选 `reason`（工具层 trim 后 1..500 字；直接调用 `engine.cancel` 为可选）。`confirmed` 仅记录既有确认事实。
- **项目负责人持久停机**：`project_owner.standdown`（先落盘再写入；`by` 只取宿主 `message.source` 的 `kind:"user"` 证据摘要）、`project_owner.standdown.host_schedules`（只读宿主 schedule 观察回填）、`project_owner.standdown.effects`（tick 只读 sweep 的幂等效果回填）、`project_owner.resume`（仅解除停机，不自动恢复 campaign/report/宿主任务）；不删除 details。`campaign.report.delivery` 的 `deliveryState` 可含 `suppressed`（`deliveryError` 由 report 条目表达）。
- **报告入箱不新增 kind**：inbox 报告仍写 `campaign.report`（`deliveryState:"inbox"`），不写 `campaign.report.delivery`，不计入 pending/failed；peer 通讯只写独立 `comm-journal.jsonl`，不写 ledger/campaign。
- **只读复用既有事件**：`state.decisionDesk.recentDecisions` 仅从既有事件白名单（`approval.granted`、`question.answered`、`campaign.report.acked`、`campaign.accepted`、`campaign.rejected`）派生 `isHumanDecision===true` 的记录；`approval.self-decided` 仅分类器可识别为非人类，不进入 live recent；不新增/不改写 kind，不追加账本记录；扫描缓存只驻内存、不落盘。

### 6.2 项目负责人/团队名册

- `project_owner.revoked`：由面板 `POST /api/projectOwners/revoke`（已验证人类；`confirm:true`、非空 `reason`、可选 `expectedGeneration` CAS）或项目负责人模型在真实用户回合调用 `cluster_user_action action=revoke_project_owner`（`reason` 必填；`by` 为 `human:message:<id>`，另有 `human_action.applied` 审计）→ `engine.revokeProjectOwner` 产生。被拒请求（403/404/409/422/503）不落事件不改名册。成功先原子写 `project-owners.json` 再 append；落盘失败回滚内存名册且不落账，append 失败不回滚撤销（`ledgerRecorded:false`）。payload 含 `epoch`、`seq`、`generation`（仅 primary 撤销推进 `generation`）与 `by:principalId`；撤销 session 写入工作区 `revokedSessions` 持久墓碑，旧 session 后续 ensure 返回 403 `projectOwner_session_revoked`。双实例旧快照竞争须 409 `projectOwner_fenced`/`projectOwner_state_stale`。
- `project_owner.removed`：仅由面板 `POST /api/projectOwners/remove` → `engine.removeEndedProjectOwner` 产生；真删 `project-owners.json` 条目；活体/陈旧状态 409/404/422 不落事件；落盘失败回滚且不落事件，append 失败不回滚（`ledgerRecorded:false`）；`projectOwnerId` 可为 `null`（旧 temp 记录按 sessionId 命中），`name` 取 `agentName || name || null`。
- `workspace.hidden` / `workspace.unhidden`、`project_card.hidden` / `project_card.restored`：面板软隐藏镜像，只记事实、不删历史；幂等调用不重复记；append 失败不回滚隐藏表（`ledgerRecorded:false`）。
- `campaign.projectOwner.busy-reminded`：**旧版只读**事件。现行在岗占用为纯内存采样，不再写该事件或占用字段；旧账本条目照常可读/导出，不回填、不改写。
- `projectOwner.lease_expired`、`projectOwner.promoted` 不再产生；`projectOwner.absent` 不再因时间/未调用工具产生；`projectOwner.temp_expired` 仍因 temp 显式 TTL 到期产生（只过期/计数，不晋升），引擎以 `project_owner.temp_expired` 追加。`charter.*`/`decision.*` 只是内存事件，不进账本。

### 6.3 自动修复轮与受管团队

- 自动修复轮新增 3 个 kind：`fix.round.opened`、`fix.round.completed`、`fix.round.exhausted`（节点质量拒绝开启/复验通过或被拒/额度耗尽）。`fix.round.opened` 记录 `{round,maxRounds,trigger:"verification_rejected",reopenedUnits[],producerSessions,producerNodes[],feedbackHash,reasonsHash,reasonsCount,failedReasons[]}`；`completed` 记录复验结果与 `tokens{input,output}`、被拒原因清洗截断（≤400 字、最多 20 条），中断路径记 `interrupted:true` 与 `reasonCode`；`exhausted` 记 `residualUnits[]`、`reasonsHash`、`reasons[{reason,hash,truncated}]`。轮归因 tokens 不是第二笔入账。`projectFixRounds`/`fixRoundSummaryOf` 提供白名单投影，`campaignSummary` 追加 `maxFixRounds,currentFixRound,fixRounds,fixRoundSummary`。
- 受管 lead 团队不新增团队 kind：`node.completed` 与普通路径 `node.failed` 在 `node.team` 存在时附 `team` 摘要（成员 `surface`、`tokens`、`actualModel`、`rejected[]`、`violations[]` 等）；治理违规失败写 `node.failed` 与 `campaign.blocked`，带 `failureCode:"team_governance_failed"`、`teamViolationCodes[]`、`retryable:false`、`noAutoRetry:true` 与白名单 `team` 投影；`node.team` 原始对象仅内部排障，不进公开摘要/规范中文档。`projectTeam`/`projectTeams` 投影使用 `ref-<12hex>` 脱敏短引用（同投影内稳定可关联），`members≤16`、`rejected≤16`、`violations≤20`，超限计入 `truncated`。
- `TeamRegistry` 有界（`TEAM_RETENTION_LIMIT=64`，只淘汰最早 finalize 的团队，活跃/未 finalize 团队不淘汰），并清理 `memberToLead`/`childParents`。

### 6.4 预算、收据与归档

- `campaign.report.chairman_chat`：项目负责人口语转述留痕（`verifiedHumanAck:false`, `ackVia:"chairman_chat"`）。仅软态：不改 `ackState`、不写 acked/closed、不降未签指标、不授权；重复软态不改变 `p0.unacked` 强回执。
- `campaign.archived` / `campaign.unarchived`：人类归档（可逆、不改 status、不删账本/证据）与解档（不自动 resume；`dutyReopenEpoch+1`）；`campaign.abandoned` 记录人类放弃并归档（在 cancelled 之后、archived 之前），`confirmed` 只记录面板二次确认事实。
- `usage.receipt`：按持久 `receiptId` 幂等入账；`receipt` 含 `buckets{uncachedInput,cacheRead,cacheWrite,output}`、`rawBuckets`（诊断原始字段）、`known`、`grossTokens`、`source`、`reason`；真实宿主 usage 归一为 canonical 四桶；缺稳定 `receiptId` 不写事件（计 `unidentified`）；显式 `known:false` 保持 `known:false/grossTokens:null`。`TurnTracker` 明细超 64 条后的 `usage:<sid>:overflow` marker 也以 `usage.receipt` 入账（`known:false`、`source:"usage:overflow"`、`reason:"receipt_window_truncated"`，只计 unknown、使 coverage 非 reliable；同一会话重复 snapshot/重放共享 `receiptId` 幂等不双计）。团队受管成员收据经 `outcome.usageReceipts` 进入同一账本，lead 走 `outcome.receipts`，不双计。终态/取消后迟到收据只记账不改状态。
- 预算事件：`campaign.budget.warning`（80%，每维每基线一次，只提醒不阻断）、`campaign.budget.exceeded`（墙钟硬上限首次触顶，不直接 block）、`campaign.budget.extended`、`campaign.budget.lowered`（调低上限；墙钟新上限≤已耗需 `confirmLower`）、`campaign.budget.unblocked`（解除预算阻断并重调度 pending）、`campaign.budget.cleared`（取消 token 软预算，保留墙钟硬上限）、`campaign.budget.soft_exceeded`（token 首次达/超冻结软上限，不阻断/不 P0）、`campaign.budget.resumed`（负责人显式恢复历史预算阻断；墙钟硬阻断不发本事件）、`campaign.budget.restart_settled`（启动时结算到最后持久 `lastObservedAt`，空窗记 `unobservedGapMs`）。payload 形状与重放规则以本表字段为准：启动/读取按 `usage.receipt` 与预算事件按序恢复收据投影、warning/软超限基线、调额新基线与墙钟硬上限，不依赖内存 seen set、不重复触发；旧 token-only 硬上限重放只迁为软信号，不改 `campaign.status`。duty 队列落盘 `version:2`，不是账本 kind。

### 6.5 常驻团队与原生工作池事件

仅 append、不挂 campaign（真实账本行 `campaignId:"journal"`）；不改变 campaign 状态/投影/`updatedAt`；事件在名册变更落盘后追加，写账本失败只记日志、不回滚名册。

| kind | 触发 | payload 关键字段 |
| --- | --- | --- |
| `team.hired` | `cluster_team hire` 成功 | `teamId, workspaceId, name, maxWorkers, leaderSessionId, by, at` |
| `team.resized` | `cluster_team resize` 成功 | `teamId, from, to, by, at` |
| `team.fire_requested` | active 团队有在飞交办时转 draining | `teamId, reason, by, at` |
| `team.retired` | 立即撤岗，或 draining 交办收口自动退役 | `teamId, reason, by?, at` |
| `team.assignment_started` | prompt 成功排队 | `teamId, assignmentId, name, by, at` |
| `team.assignment_completed` | 回读合格终局报告后结算 completed | `teamId, assignmentId, state, usage, at` |
| `team.assignment_failed` | 发送失败、watch 异常、重启对账或缺少合格终局报告/等待超时/追等耗尽 | `teamId, assignmentId, state, usage, stopReason?, by?, at` |

- 失败/重启边界：prompt 未成功排队时不写 started；结算 failed 在名册落盘成功后追加；名册落盘失败不补事件；draining 团队结算触发退役时先 finalize Lead runtime，再补 `team.retired`，之后才投递终态回执；重复 `team_fire` 不重复追加 `team.retired`；回执投递不追加新事件，也不写审批/验收。

**原生工作池 `queue.*`（5 个 kind）**：`queue.item_claimed`（`cluster_task next` 原子领取落盘后）、`queue.lease_expired`（回收过期 claim）、`queue.item_delivered` / `queue.item_blocked` / `queue.item_released`（`complete` 对应结果）。payload 含 `taskId,itemId,claimId,owner,ownerKey,leaseUntil,attempt,inputHash,outputDir,limit,expiredClaims,at` 等按动作字段；失败不写成功事件；事件与 claim/item 变更在同一次提交成功后才可回读；同一 ActionKey 重试回放同一 claim；迟到回执不得覆盖新 attempt；`delivered` 事件不替代独立复核或真人 `accepted`。

**`workqueue.leader_notified`**：无 `teamId` 的 `items` 批次建池后，插件选 1 个 active 常驻团队并通知其 Leader 用 `cluster_task action=next` 领取时写入（挂工作池 campaign）；payload `{notifiedTeamId,leaderSessionId,delivered,itemCount,at}`，未确认送达时追加 `error`（截断 200 字）；`prompt` 返回 `ok:false` 或 `accepted:false` 同样记 `delivered:false`+`error`（含 `reason`），不冒充成功。`prompt` 抛错只更新 `campaign.workQueueDispatch`（`delivered:false`+`error`），不写本事件；写入尽力而为，失败不回滚工作池；通知失败不影响池可领取性。

> 以上为现行公开契约；更细的字段/回归以代码与 `dsh-plugin/tests/` 为准；尚未完成最终人类验收的能力不因本文记录视为已验收。

## AI 人工动作审计（项目负责人理解意图后调用 `cluster_user_action`）

- **新增 2 个不挂 campaign 的 kind**：`human_action.applied`（动作已执行且成功）与 `human_action.rejected`（已核验当前真人消息，但参数/目标/状态拒绝）。二者均由 `engine.executeProjectOwnerUserAction` 走 `store.append(kind, null, payload)` 写入 journal（落盘 `campaignId:"journal"`）；不改 campaign 账本事件，也不因审计写入失败回滚已执行动作（结果带 `ledgerRecorded:false`）。
- **payload**：`{at, sessionId, turn, messageId, rpcId, action, intent, appliedBy, via:"agent_interpreted", tool:"cluster_user_action", toolCallId, ok, code, campaignId?}`；动作通过参数归一后额外带 `request`（结构化 command：`action/target/gate/reason/scope/answer/text/fields/workspaceId/limit/tier/effectiveK` 等）。`intent` 是模型对用户本轮意图的转述（≤1000 字符），不是引擎对文本的语义核验；`messageId/rpcId/turn/toolCallId` 用于回查真实用户消息与工具调用。
- **写入边界**：只有 active 项目负责人且当前未结束回合含宿主原生 `user/message`（`source.kind=user`、`rpcId` 非空、消息 id 合法）时才进入审计；无当前真人消息/旧回合/插件/定时唤醒/非负责人会话不执行也不以此免检。`停`/`恢复` 仍走独立的 `project_owner.standdown`/`project_owner.resume` 事件，不写 `human_action.*`。
