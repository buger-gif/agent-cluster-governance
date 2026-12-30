# 运行期状态文件契约（现行实现）

> **公开面与版本说明**：当前公开工具面为 `cluster_task`/`cluster_team`/`cluster_user_action`/`cluster_peers`/`cluster_peer_send`；每项目 active/draining 常驻团队默认并行度限额 5 个，可由人类在项目工作台按项目调整（见 0045 与 `rest-api.md`）。历史工具动作名与旧设计文档不作为公开调用依据。

> 实现：`dsh-plugin/lib/commit-writer.js`（唯一写入口）、`lib/ledger.js`（只读/哈希）、`lib/migrations.js`（旧版迁移）。
> 本文描述**现行落盘格式与写入顺序**。
>
> `state.json` 使用 `indexVersion=2` 并按 campaign 快照重建摘要（§4.1）；`/api/state` 提供 `scope/supervisor/ledger` 等只读投影（§4.2）。旧实例在下次启动时自动回填。

> 同目录的 `storage-v3.md` 是 v3 实施期冻结稿；若与本文件冲突，以本文件为准。

## 1. 根目录与实例

| 项 | 事实 | 位置 |
| --- | --- | --- |
| 默认根 | `<DSH_HOME>/storages/agent-cluster`（`config.stateDir` 优先） | `lib/index.js:324` |
| 实例 id | `config.instanceId` 或环境变量 `DSH_AGENT_CLUSTER_INSTANCE`，正则 `^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$`，默认 `default` | `lib/index.js:184-205` |
| 实例目录 | `<stateDir>/instances/<instanceId>`；所有可变状态按实例隔离 | `commit-writer.js:307` |
| 目录权限 | 目录 `0700`，文件 `0600`（`atomicWriteText`/`appendFileSync` 后 `chmod`） | `commit-writer.js:597,1348` |

同一根下多个实例互不共享状态；`shared/` 跨实例共享：手册与模型覆盖表只读复用，`values.json` 由人类面板写入（见文末「提示词卫生与价值观覆盖层补充」）。

## 2. 目录树（初始化顺序即 `ensureLayout` 顺序）

`ensureLayout()`（`commit-writer.js:589`）按下列顺序 `mkdir -p`：

```
<stateDir>/                                  0700
├── shared/                                  跨实例共享（values.json 面板写；其余只读复用）
│   ├── manuals/<id>.md                      用户手册（engine 亦可回退旧 <stateDir>/manuals）
│   ├── models.json                          面板「模型强度」覆盖表
│   └── values.json                          可选的价值观覆盖层（人类面板写；见文末补充）
├── migrations/
│   ├── legacy-v1.done.json                   旧布局迁移成功标记（含 head/seq/counts）
│   └── legacy-v1.failed.json                 迁移失败标记（旧目录原样保留）
├── instances/<instanceId>/
│   ├── state.json                           索引投影（可重建）
│   ├── ledger.jsonl                         追加式账本（真源）
│   ├── duty.json                            待办队列（0013；非投影，见 §4.3）
│   ├── project-owners.json                            项目负责人名册（0013；非投影，见 §4.4）
│   ├── ui-hidden.json                       面板分组隐藏表（非投影，见 §4.5）
│   ├── teams.json                           常驻团队名册（非投影，见 §6.4）
│   ├── project-parallelism.json             项目默认并行度限额表（0045；非投影，见 §4.6）
│   ├── project-metrics.json                 项目指标与项目卡种子（0045；非投影，见文末补充）
│   ├── campaigns/<campaignId>.json          可变 campaign 投影（可重建）
│   ├── campaigns/<campaignId>/revisions/<executionRevision>.json
│   ├── campaigns/<campaignId>/results/<nodeId>/<attemptId>.json
│   ├── blobs/sha256/<sha256>                节点正文/产物内容（按内容寻址）
│   ├── leases/                              预留（运行期租约，当前由 lock 承担互斥）
│   ├── writer.lock                          写入互斥锁（见 §6）
│   └── quarantine.json                      隔离标记（存在即只读，见 §7）
```

`campaigns/`、`blobs/`、`blobs/sha256/`、`leases/` 由同一循环创建（`commit-writer.js:596`）。**没有** `events/`、`telemetry/`、`approvals/`、`metrics/` 子目录。
`duty.json`（§4.3）与 `project-owners.json`（§4.4）不在 `ensureLayout` 里预建：engine 首次落盘时写入（0013），缺文件即视为空队列/空名册。
`ui-hidden.json`（§4.5）同样不预建：首次在面板隐藏分组时由 `setWorkspaceHidden` 写入，缺文件即视为未隐藏任何分组。
`teams.json` 同样不预建：首次 `cluster_team hire` 落盘时写入，缺文件即空名册；它不可由 campaign 快照重算。
`project-parallelism.json`（0045）同样不预建：首次人类在项目工作台保存限额时写入；缺文件即全部项目按默认限额 5；它不可由 campaign 快照重算。
`project-metrics.json`（0045）同样不预建：首次提交项目指标或项目卡 northStars/funnel（旧 northStar 兼容读取）时写入；缺文件即没有项目指标与种子；它不可由 campaign 快照或账本重算。

## 3. 账本行格式（`ledger.jsonl`）

每行一个 JSON 对象，UTF-8、单行追加，不允许改写历史行（`appendEntry`，`commit-writer.js:1330-1360`）：

```json
{
  "seq": 12,
  "at": "2026-12-14T15:04:05.000Z",
  "kind": "node.completed",
  "campaignId": "cmp_ab12cd34",
  "payload": { "...": "事件负载 + objects/projection/commitId/idempotencyKey" },
  "hash": "<sha256(规范化 {seq,at,kind,campaignId,payload,prevHash})>",
  "prevHash": "<上一条 hash，首条 null>"
}
```

- hash 算法：`entryHashOf`，与 `lib/ledger.js` 的 `entryHash` **逐字段一致**（`commit-writer.js:196`），canonical JSON 后 sha256；任何字段改动都会断链。
- 链校验 `store.verify()` 返回 `{ok, length, head, reason?}`；导出、启动对账、`/api/revisions` 都依赖它。
- 事件 `kind` 与 payload 字段见 `ledger-events.md`，本文只管行信封。

一次提交的 payload 固定含 4 个键（由 `prepareCommit` 注入，禁止调用方自带同名键，`commit-writer.js:1114`）：

| 键 | 含义 |
| --- | --- |
| `commitId` | `cm_<hex16>`，同一次提交唯一 |
| `objects[]` | `{kind:"blob"|"revision"|"result"|"campaign", path, hash, bytes}`，内容寻址清单 |
| `projection` | `{campaign:{path,hash,bytes}\|null, state:{campaigns:<summary>}}`，重建 state.json 的最小证据 |
| `idempotencyKey` | 可选；同 key 重复提交直接返回首次结果（`replayed:true`）；同 key 但 campaign 不同 → `409 idempotency_conflict` |

## 4. `state.json`（索引投影，version 3 + indexVersion 2）

```json
{
  "version": 3,
  "indexVersion": 2,
  "instanceId": "default",
  "campaigns": { "cmp_ab12cd34": { "...": "campaignSummary" } },
  "updatedAt": "2026-12-14T15:04:05.000Z",
  "head": "<最新账本 hash>",
  "seq": 12
}
```

- `version=3` 是**外层文件格式**；`indexVersion=2` 是**索引投影版本**，两者独立演进。
- `campaigns` 是 **campaignSummary 索引**（id/objective/status/stage/units 计数/workspace/时间戳等面板列字段），不是完整 campaign。
- `head`/`seq` 必须等于账本末尾；不符即视为投影落后，可 `rebuildProjections()` 重建。
- **这是已知 P2（投影膨胀）**：`state.json` 内嵌全部 campaignSummary，长会话下可达数 MB，且每次提交全量重写（`writeProjection`）；后续可考虑指针化/分段。

### 4.1 索引 v2：按 campaign 快照重建摘要（单一事实来源）

`indexVersion=2` 起，**每条 campaignSummary 都必须由 `campaigns/<id>.json` 快照经
`ledger.js#campaignSummary` 重算**，至少含下列字段（缺一即视为旧索引）：

| 字段 | 形状 | 来源 |
| --- | --- | --- |
| `supervisor` | `{sessionId: string\|null, agent: string\|null}` 或 `null` | 快照顶层 `campaign.supervisor`；`{sessionId,name}` 归一到 `{sessionId,agent}`；无监工 → `null`（**不是缺键**） |
| `status` | string | 快照 `campaign.status` |
| `updatedAt` | ISO string | 快照 `campaign.updatedAt` |
| `units` | `"<accepted>/<total>"` | 快照 `campaign.units` |
| `tokens` | `{input:number, output:number}` | 快照 `campaign.nodes[].tokens` 求和 |

重建与回填规则（`commit-writer.js#refreshIndex`，init 第 5 步调用）：

1. 启动/只读打开时**全量扫描** `campaigns/*.json`，逐条重算摘要；已有条目缺字段也重算，
   **不是只补缺失 id**。旧格式（`indexVersion` 缺失、或 `indexVersion=2` 但摘要缺 `supervisor` 键）都算旧索引。
2. 只写一次：与旧索引逐条比较，只有变化或 `indexVersion` 升级时才落盘；二次启动
   `status().index.backfilled=0 / persisted=false`，`state.json` 逐字节不变（幂等）。
3. **快照缺失**的旧摘要原样保留（fail-closed，不删索引），并在 `status().index.missingSnapshots` 报出。
4. `commit()` 写 `state.json` 时，调用方提供的 `projection.state` 与快照重算结果合并，
   **快照字段优先**（调用方不能覆盖 supervisor/status/updatedAt/units/tokens）。
5. `rebuildProjections()` 从账本重建后，再用快照覆盖 `projection.state`，避免旧账本把索引回退成缺字段的形状。
6. `status().index` 暴露 `{version, campaigns, scanned, backfilled, missingSnapshots[], persisted}`，便于运维核对回填结果。

> 旧实例（无 `indexVersion` 的存量索引）：启动前 `indexVersion` 缺失、0 条有
> `supervisor`；启动后 `backfilled=47 / persisted=true`，47 条全部具备上表字段，其中 7 条绑定监工、
> 40 条 `supervisor=null`。二次启动 `backfilled=0 / persisted=false`。

### 4.2 面板读路径 `/api/state` 的索引投影

`GET /api/state`（面板根路由 `GET /` 同一实现）支持以下查询参数：

| 参数 | 取值 | 缺省 | 语义 |
| --- | --- | --- | --- |
| `scope` | `recent` \| `history` | `recent` | 只过滤 `campaigns` 数组；未知值 → `400 invalid_scope`（fail-closed，不静默当 recent） |
| `supervisor` | `<sessionId>` \| `<组键 s:…/a:…>` \| `unbound` \| `all` | 不过滤 | 按 campaign **顶层** `supervisor` 过滤；`unbound` 只看未绑定；与 `scope` 取交集 |
| `limit` | 1..100 | 100 | `ledger` 尾部条数（夹在 1..100） |

**scope 口径**（`lib/server.js#campaignScopeOf`，recent/history 互斥且并集为全部 campaign）：

- 终态 = `completed` | `cancelled`（不可逆）；**`blocked` 属非终态**。
- `recent`：非终态，且（`status ∈ running/listening/awaiting-human/planned/planning`
  或 `updatedAt` 在 24h 内）。`updatedAt` 非法时回退 `createdAt`；两者都没有 → 归 `history`。
- `history`：终态，或超过 24h，或时间不可解析。

**supervisor 口径**：只认 campaign 快照顶层 `campaign.supervisor`（正文/日志/汇报里提到 supervisor 不算绑定）。
组键与面板一致：`s:<sessionId>` 优先，其次 `a:<agent>`，都没有 → `__unbound__`；`shortSession` 取 sessionId
**末 8 位**（DSH 会话 ID 统一 `session-` 前缀，取前 8 位无法区分）。

响应新增/约定字段（其余字段保持原语义）：

| 字段 | 形状 | 说明 |
| --- | --- | --- |
| `scope` | `"recent"\|"history"` | 生效后的 scope |
| `supervisor` | 组键或 `null` | 生效后的监工过滤 |
| `campaigns` | 数组 | **按 scope+supervisor 过滤后**的摘要 |
| `count` | number | 过滤后的任务数（兼容字段，= `campaigns.length`） |
| `total` | number | 全量任务数（过滤前分母） |
| `scopeCounts` | `{recent, history}` | 全量按 scope 计数，和恒等于 `total` |
| `supervisors` | 数组 | `{key, supervisor{sessionId,agent}\|null, sessionId, agent, shortSession, unbound, total, recent, history}`；未绑定组固定最后 |
| `ledger` | 数组 | 最近 `limit` 条 `{seq, kind, at, hash, campaignId, payload}`；`payload` 原样完整返回，不截成只有 `kind` |
| `ledgerTotal` | number | 账本总条数（不受 limit 影响） |
| `ledgerLimit` | number | 生效后的 limit |
| `verified` | boolean | `engine.verifyLedger()/store.verify().ok`；抛错/缺失一律 `false` |
| `hiddenWorkspaces` | `{[<key>]:{hiddenAt,by,note}}` | `<instanceDir>/ui-hidden.json` 的隐藏表快照；只影响面板显示，`/api/state` 的 `campaigns` 仍按原 scope 返回全量摘要（不因隐藏而删任务） |
| `uiHiddenCorrupt` | boolean | `ui-hidden.json` 损坏时为 `true`（读为空表并保留原文件；下次隐藏写入会重建为合法文件） |
| `counts` / `usage` / `queue` / `attention` / `seat` | 原语义 | **仍按全量**统计（旧面板/seat 徽标兼容；不要用它们推导 scope 内数量） |
| `projectOwners` | 对象 | 同 `GET /api/projectOwners` 的 `{version, epoch, seq, counters, workspaces[]}`；每项含 `workspacePath` 与 `ended[]`（见 `rest-api.md` §4.7），供面板判断「有项目负责人记录」与渲染可删除的已结束条目 |

> 示例投影：`recent=6`（1 awaiting-human + 5 个 24h 内
> blocked）、`history=41`、`supervisors` 3 组（2 个会话 4+3=7 绑定，未绑定 40）；`ledger` 缺省 100 条、
> `limit=16` 时 16 条且 payload 完整、`verified=true`。

### 4.3 `duty.json`：待办队列（0013，非投影）

- 由 `DutyQueue` 维护（`lib/duty.js`），tick 派生后 `syncDuty()` 落盘；**不是**由 campaign 快照重算的投影。
- 形状：`{version:1, tickSeq:<int>, items:[…]}`，`items` 按 `id` 升序（同状态写盘稳定，便于比对）。
- 条目字段：`id(du_ 前缀)`、`dedupeKey(sha256(kind|campaignId|revision|payloadHash))`、`workspaceId`、`campaignId`、`kind`（9 类：`campaign.blocked`/`p0.unacked`/`awaiting-human`/`restart.interrupted`/`node.failed`/`planned.unscheduled`/`projectOwner.absent`/`goal.premature_complete`/`charter.deviation`）、`priority`、`state`（5 态：`open→sent→acked`，或 `escalated`（三次 5/15/45 未 ack，冻结调度直到回复/revision 变化），或 `frozen`（显式冻结，不再 due、不接受 ack，只能 `revive`）；**没有 `resolved`**）、`revision`、`attempts(0..3)`、`createdAt/updatedAt/lastWakeAt/nextWakeAt/ackDeadline`、`nonce`、`messageId`、`resolvedBy/resolvedAt`、`frozenReason`、`escalatedAt/escalationReason`、`payloadHash`。
- `tickSeq` 先自增再执行，重启后不回退（single-flight 的持久依据）。
- **`p0.unacked` 投递边界**：`p0.unacked` 需人类确认（面板，或项目负责人模型在收到人类当前消息后调用 `cluster_user_action action=ack_report`）（`campaign.reports[].ackState` 的真人签收态不受 duty 迁移影响）。为避免「等人类 ack 的提醒以 `user` 消息投给 AI Owner 会话、AI 回复又不算 ack 而陷入 5/15/45 退避」，新 `wakeDuty` 在 sweep 前对未闭环 `p0.unacked` 调用 `duty.ack({resolvedBy:"policy:no_agent_p0_delivery", ...})` 幂等关闭投递项并落盘，不再向其 target session 投递 `[DUTY]`、不再升级到 `ack_missed`；同 occurrence 不复活。归档或终态（`completed`/`cancelled`）campaign 的其它 duty 也不再向会话投递。存量历史报告与账本不删除。
- 读入即校验：`version` 不符、未知 `kind/state`、时间戳/哈希非法一律抛错（fail-closed），不静默丢条目。
- `state=sent` 的条目 `attempts≥1`；`acked` 只由 `ack()` 迁移、`frozen/escalated` 只由 `freeze()/sweep()` 迁移，tick 不回头改。

### 4.4 `project-owners.json`：项目负责人名册（0013，非投影）

- **工作区快照字段补充**：工作区快照可含 `revokedSessions: [{sessionId, projectOwnerId, role:"primary"|"temp", reason, at, generation}]`（空数组/全空时快照省略该字段以保持旧 digest 兼容；`normalize` 读入缺省为 `[]`，重载后保留）。`engine.revokeProjectOwner` 撤销在岗 primary/temp 时除原状态变化外，都推进工作区 `epoch` 与名册 `seq`，并把条目记入该墓碑；只有 primary 撤销推进 `generation`。同一工作区的已撤销 session 再 `ensurePrimary` 或 `createTemp` 均 403 `projectOwner_session_revoked`，即使无在岗 primary 或进程重启后仍拒绝；其他未撤销 session 正常。墓碑只限制该区项目负责人名册认领，不删除会话/任务，也不是通用 cluster_* 工具鉴权闸门。撤销打点/墓碑持久化见 `lib/project-owner-registry.js` 与 `tests/project-owner-registry.test.js`（ 复核用例）。

- 由 `ProjectOwnerRegistry` 维护（`lib/project-owner-registry.js`），`snapshot()` 落盘。
- 形状：`{version:1, epoch, seq, counters:{primaryCreated,tempCreated,promoted,expired,revoked,removed}, workspaces:{<workspaceId>:{generation, epoch, activeCampaignId, primary|null, temps:[…]}}}`（另含同文件运行期字段 `challenges`、`usedMessages`，见 `lib/engine.js#persistProjectOwnerState`）。`counters.removed` 为  新增：已结束条目从名册删除成功的次数。
- `primary`：`{projectOwnerId, sessionId, agentName, generation, epoch, state, charterId, objective, createdAt, lastSeenAt, lastProgressAt, lastWakeAt, wakeMisses, tokenSpent, budget, surface}`。**不再写 `leaseUntil`**；旧格式文件里遗留的 `leaseUntil`（即使早已过期）读入后忽略，不参与在岗判定，下次快照不再写出。
- `temps[]`：`{projectOwnerId, sessionId, parentProjectOwnerId, scope, objective, createdAt, lastSeenAt, expiresAt, generation, epoch, state}`；TTL 默认 2h、上限 2h，带显式 `expiresAt`。
- `generation` 是名册层 CAS 版本（`expectedGeneration` 冲突 → 409）；`epoch` 是 fencing 代际，旧 epoch 的写入一律作废。
- **同工作区唯一 primary（无租约）**：`livePrimary(workspaceId)` / `live` / `route` 只认 `state === "active"`，不看时间。primary 认领后一直在岗，直到被人类/项目负责人 `revoke`、被替换（撤销后重新 ensure）或工作区删除；没有 `leaseUntil` 过期计时，不要求心跳续租，长时间不调工具仍 active。`lastSeenAt`/`lastProgressAt` 只是可选刷新的进度时间戳（`heartbeat`/`touchProjectOwner` 仅更新时间，不续租）。同区已有在岗 primary 时别的会话 ensure → 409 `projectOwner_primary_exists`（不因时间被接管）；同会话重复 ensure 幂等；revoke 后 generation 前进、可重新 ensure。
- **`counters` 兼容字段**：`promoted` 保留但不再自增（恒为旧值/0）；`expired` 只统计 temp 到期。
- **temp 到期（只过期，不晋升）**：tick 移出到期 temp，registry 内部事件 `type` 为 `projectOwner.temp_expired`，引擎追加账本 `project_owner.temp_expired`（payload 保留内部 `type`），只过期/计数；不再自动升 primary。无在岗 primary 时 `route` 为 `unclaimed`（`tempCandidates` 仅列存活 temp 供参考，`mode:"promote"` 已取消）。`projectOwner.lease_expired`、`projectOwner.promoted` 不再产生；`projectOwner.absent` 不因时间/未调工具产生。

- **已结束条目删除（`ProjectOwnerRegistry.remove` / `engine.removeEndedProjectOwner`）**：只删已结束条目——primary 仅 `state !== "active"`（旧文件遗留的 expired/revoked 记录；活体 active → 409 `projectOwner_live`）；temp 需 `state !== "active"` 或 `expiresAt <= now`（未到期的 active temp → 409 `projectOwner_live`）。按 `projectOwnerId`/`sessionId`（至少给一个，精确匹配）命中后从 `ws.primary` / `ws.temps` 移除；删 primary 时 `generation += 1`（temp 删除不改 generation），`counters.removed += 1`，并写账本 `project_owner.removed` 事件（见 `ledger-events.md`）。工作区删到 `primary === null && temps.length === 0` 时整条 `workspaces[workspaceId]` 被移出，`route()` 回到 `unclaimed`。删除**不触碰** DSH 会话、campaign、工作区注册或其他工作区记录。多实例下若磁盘 `project-owners.json` 的 `seq/epoch` 领先于本实例内存名册，删除被拒绝（409 `projectOwner_state_stale`），不覆盖他人写入。`snapshot()` 投影给面板的 `ended[]` 由 `engine.projectOwnersView()` 计算（primary `state !== "active"`；temp `state !== "active"` 或已过期），活体永不在列。

### 4.5 `ui-hidden.json`：面板分组隐藏表（非投影）

- 路径 `<instanceDir>/ui-hidden.json`（与 `project-owners.json` 同目录，由 `lib/ui-hidden.js` 维护，`setWorkspaceHidden` 读写）。**只影响面板「事业群」列表的显示归属**，不是 DSH 工作区注册表，也不删改任何 campaign/账本历史/会话；与 `~/.dsh` 的 profile/工作区注册文件无关。
- 形状：`{version:1, hidden:{"<key>":{hiddenAt:"<ISO>", by:"<principalId|null>", note:"<≤300 字>"}}}`。`key` 为面板分组键：`campaign.workspace` 原串（去首尾空白）或空路径哨兵 `__unassigned__`；非法键（非字符串/空/含控制字符/超 1024 字符/原型污染键）在写入时 422 `workspace_key_invalid`，在读取时静默丢弃。
- 写入：同目录临时文件 + `rename` 原子替换，`mode 0600`。读入容错：文件缺失/无目录 → 空表 `corrupt:false`；坏 JSON 或非对象 → 空表 `corrupt:true`（不抛、不改写、不删除原文件）；`/api/state.uiHiddenCorrupt` 透出该标记。下次成功写入会把文件重建为合法表。
- 变更与账本：`setWorkspaceHidden({key, hidden, note, actor})` 仅在状态实际变化时写盘并追加 `workspace.hidden`（`{workspace:key, by, note, at}`）或 `workspace.unhidden`（`{workspace:key, by, at}`）；幂等重复调用 `changed:false` 不记账。账本 append 失败不回滚隐藏状态（`ledgerRecorded:false`）；只读/隔离/已释放实例 → 503 `state_read_only`；写盘失败 → 500 `ui_hidden_write_failed`。
- 面板显示口径（纯投影，不新增持久字段）：主列表只显示「名册里有该事业群的项目负责人记录（含已结束、`ended`）」或「有非终态 campaign（`status ∉ {completed, accepted, rejected, cancelled}`；delivered 视为未结束）」的分组；其余自动进「已归档 / 已隐藏（N）」折叠区。显式隐藏的键无视上述两条一律进折叠区（可展开、可恢复；恢复即从本文件删除该键）。同名键重名/空路径分组见 `panel-v3` 面板分组规则。

### 4.6 `project-parallelism.json`：项目默认并行度限额表（0045，非投影）

- 路径 `<instanceDir>/project-parallelism.json`（由 `lib/project-parallelism.js` 校验与落盘，engine 读写）。**不是**由 campaign 快照重算的投影，也不改变 DSH 工作区注册；只约束本项目之后**新增常驻团队**的准入。
- 形状：`{version:1, projects:{"<稳定 workspaceId>":{limit:<非负安全整数≥1>, updatedAt:"<ISO>", updatedBy:"<principalId|null>"}}}`。缺省 limit **5**（不写默认项）；键必须是原生注册表的非路径型稳定 id（`/...`、`~`、盘符、反斜杠等路径型字符串拒绝）。严格校验：未知顶层/条目字段、坏 version、非法 limit、危险键、控制字符、空文件/坏 JSON 一律 `ok:false`（fail-closed），不改写/不删除原文件。
- 写入：PanelServer `POST /api/projects/parallelism` 或项目负责人模型调用 `cluster_user_action action=project_parallelism` → `engine.setProjectParallelism`，只允许人类入口（已验证面板身份或当前回合宿主原生用户消息经 active 负责人工具提交）；引擎向原生 `workspaceRegistry` 核对稳定 id（注册表缺服务 → 503 `project_parallelism_workspace_unavailable`，有效注册表但 get/list 抛错 → 503 `project_parallelism_workspace_check_failed`，未知 workspace → 422）。同目录临时文件 + `rename` 原子替换、`mode 0600`；同值 `changed:false` 不写盘不记账。保存成功且实际变化时追加账本 `project.parallelism.updated`；只读/无目录/落盘失败不伪造记账。单实例内同一 workspace 的 `teamHire` 准入与 setter 写入经进程内锁串行（锁内重读配置表再比较/应用），并发 setter 不丢更新；不同 workspace 的 `teamHire` 不互阻，但 setter 因共享 `project-parallelism.json` 整表文件锁会跨 workspace 短暂串行（必要）。该锁只覆盖 `teamHire`/`setProjectParallelism`，`teamAssign`/`teamFire`/`teamResize` 未并入（残留风险）；且**只保证同一 Node 实例内的顺序，不跨进程/多实例**（锁无超时），多实例共享状态仍需上层串行或重启对齐。
- 读取与准入：`projectTeamCapacity(workspaceId)` 每次现读；计数只算本项目 `active|draining` 常驻团队（每队 1 个独立 Leader 会话），retired、临时会话、Session 内 DSH 原生 subagent 不占名额。限额只拦新增：达到/超过限额时 teamHire 在创建 Leader 会话前返回 409 `PROJECT_TEAM_LIMIT`；draining 仍计数，调低不终止既有团队或 in-flight 工作，回落到限额内即恢复准入。既有超限（`over_capacity`/`within_limit`）**不是只读配置**，`readOnly:false`，仍可在面板调高或调低；只有配置损坏时容量为 `status:"state_invalid"`、`limit:null`、`readOnly:true`，阻塞新增且 setter 409，修复文件后下一次读取即恢复，无需重启。
- 读路径：`GET /api/state` 仅对已注册工作区项目在 `workbench.projects[].projectCapacity` 附只读容量投影（`limit/defaultLimit/configured/active/draining/counted/remaining/overCapacity/status/readOnly/message/updatedAt/updatedBy/workspaceId/editable`）；未注册项目不附，不伪造可配置表单。损坏状态 `editable:false`。

## 5. campaign 投影与对象

### 5.1 `campaigns/<id>.json`

可变 campaign 投影（`writeProjection` 先写它、再写 `state.json`；顺序颠倒会在崩溃时留下「索引有、投影无」的幻影，`commit-writer.js:1394`）。

### 5.2 不可变对象

| 对象 | 路径 | 写入时机 |
| --- | --- | --- |
| revision | `campaigns/<id>/revisions/<executionRevision>.json` | 每次 plan/execution revision 变更 |
| result | `campaigns/<id>/results/<nodeId>/<attemptId>.json` | 节点每次尝试结束 |
| blob | `blobs/sha256/<sha256>` | 节点正文、完成信封、产物、验收摘要等大块内容 |
| campaign 快照 | 每次提交的 `campaigns/<id>.json` 当前版本（历史版本靠 revision/result 与账本保留） | 每次提交 |

内容寻址规则：`sha256(text)` 即文件名；同 hash 已存在则只校验 `hash` 与 `bytes` 一致，`existing:true`，不重写。**同路径不同内容**视为冲突：revision/result → `CommitError object_conflict`；blob → 进隔离（`object_hash_mismatch`），不覆盖。

### 5.3 写入顺序（一次提交的 4 个阶段）

`commit()`（`commit-writer.js:1340` 附近）：

1. **prepare**：校验 id/kind/路径、计算 `commitId`、`objects[]`、`projection`、`idempotencyKey`；此时不落盘（`prepareCommit`）。
2. **writeObjects**：按清单写 blob/revision/result/campaign 快照；每个文件原子写（临时文件 + `rename`）、`0600`；失败回滚本次新建的文件；blob 冲突进隔离、其余冲突报错。
3. **appendEntry**：`seq=head.seq+1`、`prevHash=head.hash`，写前 + 写后各校验文件大小；`appendFileSync` 后 `chmod 0600`；若追加失败只截断本次半行（回到写前 offset），截断也失败 → 隔离（`ledger_write_failed`）。**绝不写半条账本还继续。**
4. **writeProjection**：写 `campaigns/<id>.json` → 写 `state.json`；任一步失败 → `projectionDirty=true` 并抛 `CommitError projection_failed`，但错误对象带 `ledgerCommitted:true / seq / head`（账本已生效，投影可由 `rebuildProjections()` 修复）。

**权威顺序是「先对象 → 再账本 → 最后投影」**；读路径永远先看账本，投影缺失只降级不报假成功。

### 5.4 纳管（attach）投影字段

`campaigns/<id>.json` 顶层新增：

```json
{
  "adoption": {
    "mode": "attach", "governedFrom": "…", "attachedAt": "…",
    "attachedBy": { "kind": "agent", "sessionId": "…", "role": "supervisor" },
    "preAttachUngoverned": true, "evidenceGrade": "attached",
    "declared": { "risk": "r1", "writeMode": "readOnly", "stage": "S1" }
  },
  "attachVerification": {
    "verified": true, "checkedAt": "…", "sources": ["sessionController.list"],
    "reason": null
  },
  "observedSubagents": [
    { "subagentId": "…", "parentSessionId": "…", "label": "…", "activity": "running",
      "governance": "unmanaged", "source": "subagent/start", "at": "…" }
  ]
}
```

- `campaign.adoption` 同时出现在 `GET /api/state`、`GET /api/campaign`（以及当前任务查询面）的摘要与详情；`evidenceGrade ∈ governed|attached|evidence-only`。
- `attachVerification.verified=false` 时 `reason` 为 `host_session_service_unavailable`，并给 `warnings:["attached_unverified"]`；宿主可访问但查无会话才是 `session_not_found`。
- 纳管节点：`node.sessionId`、`node.sessionMode:"native"`、`node.producerSession`、`node.acceptance:"none"`、`node.adoption:{mode,governedFrom,evidenceGrade}`；命中影子升级时 `node.adoptedFromShadow=true`。
- `observedSubagents[]` 最多 50 条，只记元数据（不写 prompt/正文），不占容量、不验收；影子升级后原记录 `governance:"governed"` 并挂 `nodeId/campaignId/adoptedAt/adoptedBy`。`governance` 只有 `unmanaged|governed` 两态。
- `engine.list()`/`summary()` 的 campaignSummary 保留 `observedSubagents` 数字（兼容旧面板）；`GET /api/state.campaigns[]`、`GET /api/campaign.summary` 另给明细数组 + `observedSubagentsCount`。
- 账本事件：`campaign.created`、`node.adopted`、`campaign.adopted`、`campaign.subagent.observed`、`campaign.subagent.adopted`（均走既有 hash 链，payload 见 `ledger-events.md`）。
- attach 幂等键是 `sessionId`：重复 attach 不写账本；同一进程内同 `sessionId` 的并发 attach 串行化，后到者按幂等重查后返回 `already_attached`。`mode=evidence` 的节点为 `completed` 且 campaign 直接 `completed`（无 `finalized.status`，不能走交付补交）。

### 5.5 交付 / goal / 项目负责人字段（0013）

campaign 快照新增（`state.json` 摘要与 `/api/state` 的 `campaigns[]` 同源投影，缺省字段按 `null` 输出）：

| 字段 | 形状 | 语义 |
| --- | --- | --- |
| `projectOwner` | object\|null | `{projectOwnerId, sessionId, name, role:"primary", state:"active", source, workspaceId, lastSeenAt}`；来源 `registry` 优先（`lastSeenAt` 仅作最近活动展示，不参与在岗判定；不再输出 `leaseUntil`），回落 `campaign.projectOwner` / `campaign.supervisor` 时 `source` 为 `campaign`/`campaign.supervisor`、`state` 为 `unregistered`/`absent` |
| `projectOwnerId` / `projectOwnerName` / `projectOwnerRole` / `projectOwnerState` | string\|null | `projectOwner` 的扁平别名（面板/筛选用） |
| `workspaceId` | string\|null | 归属工作区（未绑定为 `null`） |
| `goalId` | string\|null | goal 标识 |
| `goalRevision` | number | goal 改版计数（拒绝/重规划 +1） |
| `delivery` | object\|null | `{state, evidenceHash, deliveredAt, acceptedAt, rejectedAt, reason, acceptanceOwner, deliveredBy?, by?, note?, pendingItems?, acceptedQuoteHash?, rejectedQuoteHash?}`；`state ∈ delivered\|accepted\|rejected` |
| `deliveryState` | string\|null | `delivery.state` 的扁平别名 |
| `heartbeatAt` | string\|null | 最近一次「有进度」心跳（节点工具/token 变化）；无进度判停用它，不用 `updatedAt` |
| `lastEventAt` | string\|null | 最近一条账本事件时间（**不是**进度心跳） |
| `openDuties` | number | 该 campaign 未结 duty 条数（`/api/state` 与 `/api/projectOwners` 的 `campaigns[].openDuties` 同源） |

- `delivered` **不是**终态，但**是 `status` 的一个取值**：既有交付路径（`engine.deliver`；当前公开工具面不暴露独立交付工具）会把 `campaign.status` 置为 `"delivered"`（`TERMINAL` 只有 `completed|cancelled`），同时在 `delivery` 里记 `{state:"delivered", evidenceHash, deliveredAt, acceptanceOwner, deliveredBy, note, pendingItems}`；`pendingItems` 与 `acceptedQuoteHash`/`rejectedQuoteHash` 持久在快照里并出现在 `deliveryOf()` 投影。正常自动收口（`finalized.status==="completed"` 且尚未验收）的 `completed` 可补 `deliver` 回到 `delivered`，其余终态仍拒绝交付。只有 `accept` 才把本条 campaign 置为 `completed`；`reject` 回到 `planned` 并 `plan.revision+1`（不会自动重建 accepted 单元）。goal 级双条件不成立时单独记 `goal.premature_complete` 并重开目标。
- 旧读端只认 `deliveryState`、新读端认 `delivery.state`：两条路径都必须给出（双认）。

## 6. 写入互斥 `writer.lock`

- 文件：`instances/<instanceId>/writer.lock`，JSON：`{version:1, instanceId, pid, startedAt, updatedAt, generation, fencingToken, token}`（`commit-writer.js:612`）。
- 获取：`flag:"wx"`（`O_EXCL`）创建；已存在时读锁：同 pid 视为自己（可复用）；原 pid 仍存活 → `LockError lock_held`，启动转 read-only。锁文件不是合法 JSON/缺 `instanceId/pid/generation/fencingToken/token` → `lock_corrupt`，**拒绝接管**（无法证明持有者已消失）。
- 陈旧锁接管 `takeoverLock`：先 `mkdir <lockPath>.takeover` 作为原子互斥；在临界区内重读锁并再次确认原 pid 不存在（否则 `lock_held`）；`generation=fencingToken=max(现有 generation,fencingToken)+1`，原子重写 `writer.lock` 并写 `takeoverFrom{instanceId,pid,generation}`。guard 目录超过 `LOCK_TAKEOVER_STALE_MS=30000` 才允许清掉重试（`lock_contended`）。
- 释放 `close()`：只在 `token/instanceId/pid/generation` 全匹配时删除锁文件；不匹配（已被接管）则不动。
- 只有持锁进程可写；拿不到锁 → `status.readOnly=true`，engine 拒写但可读（面板/工具返回明确错误，不静默降级）。

## 7. 隔离 `quarantine.json`

触发条件（fail-closed，`commit-writer.js:690-760`）：

- 账本不可读/中段损坏/链校验失败（`ledger_unreadable`、`ledger_corrupt`、`ledger_chain_invalid`）；
- 账本引用的不可变对象缺失或内容不一致（`missing_object` / `object_hash_mismatch`，`commit-writer.js:955-963`）；
- blob 同路径不同内容（`object_hash_mismatch`）；
- 追加失败且截断失败（`ledger_write_failed`）。

`state.json` 损坏**不进隔离**：`readStateDoc` 失败置 `stateCorrupt=true`，下一次 `writeProjection` 前先 `backupCorruptState()`（把坏文件备份为 `state.json.corrupt-<ts>`）再用账本重建，不阻断提交。

隔离后：写 `quarantine.json`（`{version,instanceId,code,reason,at,head,seq,details}`，原子、`0600`），此后 **只读**（`store.status().quarantine` 有值，engine `init` 转只读）；**不允许**往坏链里追加 `campaign.quarantined` 事件（会污染证据）。恢复手段：人工修文件 → 重启 → `archiveResolvedQuarantine()` 把标记归档为 `quarantine.resolved-<ts>.json` 并重新校验；脚本化恢复未实现（P2）。

## 8. 启动、对账与迁移

### 8.1 启动顺序

`init()`（`commit-writer.js`）：

1. `ensureLayout()`；
2. `acquireLock()`（拿不到 → read-only，仍可读）；
3. `loadLedger()`：逐行解析；**只容忍文件尾半行**（`recovered.partialTail=true, partialTailBytes`），中间坏行 → 隔离；
4. `reconcileState()`：用账本 `projection.state.campaigns` 合并 state.json，补齐缺失/落后项（`campaign.reconciled` 事件由 engine 记）；
5. `refreshIndex()`：按 `campaigns/*.json` 快照全量重算索引摘要并回填 `indexVersion=2`（见 §4.1）；只读实例只更新内存不改盘；
6. `archiveResolvedQuarantine()`：若存在旧 resolved 标记则归档。

`status()` 返回：`{version:3, instanceId, stateDir, instanceDir, initialized, closed, readOnly, lock, index{version,campaigns,scanned,backfilled,missingSnapshots,persisted}, recovery{partialTail,partialTailBytes,bytesMismatch}, integrity{chain,checkedObjects,failures,staleProjections,missingCampaigns}, projectionDirty, quarantine}`。

### 8.2 旧布局迁移（v2 根 → v3 实例）

- 识别：`<root>/ledger.jsonl`、`state.json`、`campaigns/`、`blobs/sha256/`、`models.json`、`manuals/` 直接位于根下（`migrations.js:35`）。
- 目标：`<root>/instances/default/`（`LEGACY_INSTANCE_ID="default"`）。
- **只复制，不移动/不删除**旧文件；复制前先校验（账本链、state 可解析、campaign 数一致），失败 → 写 `migrations/legacy-v1.failed.json` 并**不落半成品**，旧布局继续可读。
- 成功 → 写 `migrations/legacy-v1.done.json`（含 `head/seq/counts`）；**不写账本事件**（迁移前后账本 head 必须逐字节一致）。
- 幂等：标记存在 → `{ok:true, alreadyMigrated:true}`；标记损坏 → `migration_marker_corrupt` 并停。
- 冲突：根下 `models.json/manuals` 与 `shared/` 同名但内容不同 → `shared_conflict`，拒绝覆盖。
- 返回：`{ok, migrated, alreadyMigrated, reason, instanceDir, head, seq, counts{entries,campaigns,revisions,results,blobs,models,manuals}, legacy, detail}`。

## 9. 模型覆盖表与手册

- `shared/models.json`：`{ "<provider>/<model>": {tier, roles, maxParallel, available} }`，面板写入；账本同时记 `model-profiles.updated`（`ledger.js:264`）。
- `shared/manuals/<id>.md`：用户手册；内置手册在 `dsh-plugin/skill/manuals/`（随版本发布，账本记 hash）。engine `manualPaths` 回退旧 `<stateDir>/manuals`（`lib/index.js:767`）。
- 内置手册不可删；删除/覆盖用户手册需 `confirm:true`（否则 409）。

## 10. 导出归档（`/api/export`）

engine `exportCampaign`（`engine.js:5124`）在**人类授权且明确确认**后写归档目录：

```
<targetDir>/
├── manifest.json                 唯一入口清单（见下）
└── files/<sanitized 相对路径>     仅 includeContent:true 时的节点正文/产物内容
```

`manifest.json` 关键字段：`campaign{id,objective,status,workspace,mission,taskSpec,policy,units{total,accepted},topology,createdAt,updatedAt,completedAt,finalizedAt,blockedReason,awaitingReason,cancelReason}`, `revisions`, `plan{units,integrate,verifyPrompt,topology}`, `envelopes[]`, `artifacts[]`, `nodes[]`, `ledger{fromSeq,toSeq,count,head,verified,proof{algorithm,length,head},entries[-N]}`, `content{included,files[{path,bytes,hash}]}`, `source{engine:"agent-cluster-governance",instanceId}`；同时回 `{ok, dir, path, targetDir, manifestPath, counts{files,bytes,objects,artifacts,envelopes,ledgerEntries}, head, files[], includeContent, manifestHash}`，并记 `export.completed` 事件（含 `manifestHash/dirHash/ledgerHead/ledgerSeq/counts/actor`）。

失败码：`export_incomplete`（409，`details.stage ∈ ledger|result|envelope|artifacts|content|write`，**拒绝导出半成品**）、`target_dir_required`/`target_dir_must_be_absolute`/`target_outside_workspace`（422）、`export_write_failed`（500）。写归档前先 `store.verify()` 验链。

## 11. 读写不变量（评审可逐条对照）

1. 账本是唯一真源；`state.json`/`campaigns/*.json` 都是**可重建投影**。
2. 只有持 `writer.lock` 的进程可写；其余只读，并显式报错。
3. 账本只追加；半行只允许出现在文件尾，出现即截断或隔离。
4. 同路径不同内容 = 冲突；blob 冲突隔离，revision/result 冲突报错，永不静默覆盖。
5. 不要手改 `state.json`、`campaigns/*.json`、`ledger.jsonl`；要改就走提交 API/engine 的 persist。
6. 运行期目录不得进仓库（`AGENTS.md` §1）；导出归档也含运行期内容，只放临时工作区并脱敏报告。
7. **无自动保留策略**：账本/对象只增不减，磁盘增长靠人工归档（P2）。
8. **索引以快照为准**：`state.json.indexVersion=2` 的每条摘要必须能由 `campaigns/<id>.json` 重算出来；
   账本 `projection.state` 只是历史证据，不得覆盖快照（§4.1）。
9. **`duty.json` / `project-owners.json` 不是投影**：它们无法由 campaign 快照重算（队列时序、在岗名册登记、回执都只有一份），
   只能由 engine 在 `writer.lock` 下原子替换；手改或回滚旧副本会造成重复唤醒/顶替，必须走 engine。
10. **tickSeq / epoch 单调**：`duty.tickSeq` 与 `project-owners.epoch` 只增不减，重启后也不回退；发现回退即视为状态损坏（隔离，不自动修）。

## 12. 与早期提案的差异

早期设计提案中的分目录事件/指标快照、`state.json` 指针化、迁移后删除旧文件、`quarantine` 进账本、自动保留/滚动等均未采用；现行实现以本文件以下各表为准，未被本文件登记的字段不得当作现行契约。

## 6. 现行补充

### 6.1 瞬态投影与旧事件

- **不落盘的瞬态投影**：`dispatch`（`dispatchFacts`）、`advisories`、容量事实行 `capacityLine`、经营口径 `economy` 全部在读取/回执时现算，只出现在响应里，不写 campaign 快照/`state.json`/账本。
- 账本 `campaign.paused/resumed/cancelled/abandoned` 的 payload 可带 `actor`（归一形状或 `null`）；`campaign.projectOwner.busy-reminded` 为旧版只读事件，不再产生；不新增事件 kind。
- 在岗占用（`occupancy`）只活在引擎进程内存 tracker，重启即空、无历史；不新增 `occupancy.json`。
- 50 分钟独立分支进展 episode（`_ownerProgressNudges`）与 12 分钟空闲未收口计时（`_ownerStallNudges`）只活在引擎进程内存，重启即空；不新增状态文件。成功送达的 50 分钟提醒只写既有 `campaign.project_owner.nudged` 审计与 `campaign.projectOwnerNudgeAt`，失败不写；等待闭包/独立分支由节点事实即时计算（提醒分类纳入开放问题 `deferredTargets`，含其显式关联的工作池条目；技术失败 blocked/blockedAt 不是人工等待），不持久化。真实 Leader claim 只把团队/在跑交办写入既有 `campaign.teamIds`/`campaign.teamAssignmentIds` 关联字段，不建第二套存储。

### 6.2 campaign 快照新增字段（additive）

- **修复轮/受管团队**：root 追加 `maxFixRounds`（0..3，旧快照按 0 读）、`fixRounds[]`、`currentFixRound`；`units[]` 可带 `role/teamSize`；lead 节点在 outcome 到达后落 `team`（原始 runner 摘要，可含成员会话 ID 等内部排障信息），`node.tokens`/`campaign.usage` 已含全部 attempt。`state.json` 投影的 `teams[]`/`nodeView.team` 使用白名单 `projectTeam`/`projectTeams`；团队注册表仅在进程内存（有界 64，不落盘），无独立团队状态文件。
- **状态派生（schema v2）**：root 追加 `schemaVersion:2`、`blockSeq`（单调）、`blocked`（`{code,reason,nodeId,at,category,retryable?,fixRound?,attempt?,evidence?,blockSeq?}`，仅当前阻断）、`blockedHistory[]`（末 20 条，离开阻断时记 `clearedAt/clearedBy/clearedReason/clearedCause`）；节点追加 `attempt{attemptId,startedAt,lastError}`、`retryHistory[]`（末 20）。旧快照读时归一，不批量迁移。
- **归档/放弃**：归档不改 `status`，root 追加 `archived:{at,by,reason}`；解档删除 `archived`/旧 `archivedAt` 并递增 `dutyReopenEpoch`（不复活已闭环旧 duty、不改 `blockSeq`），不自动 resume；旧式仅 `status:"archived"` 无原状态元数据的快照不可解档（409 `legacy_archive_unsupported`）。归档行不进活动统计/duty/tick。
- **预算**：root 追加 `budget`（冻结上限、时钟/硬上限点、`warnings`、`softExceeded*`、`tripped*`、`inFlightAtTrip/overrunAtTrip`、`adjustRevision` 等；运行期 `maxTotalTokens` 可为正整数或 `null`，`maxWallMs` 始终正整数；旧 token-only 硬上限重放只迁为软信号）与按 `receiptId` 幂等的 `receipts`。`plan.budget` 仅为冻结后审计快照，不随运行期推进改写。预算软硬语义见 `ledger-events.md`。
- **验证/闸门只读派生**：`deliveryGate`、`acceptance`（含 `verificationMode/independent/verifyPending/verifyPendingIds`）等由读时派生，不写为权威落盘字段，旧快照不批量迁移；`campaign.verification.mode` 取值 `independent|lead-self|unspecified`（旧缺失归 `legacy`）；deliver/accept 被拒 409 时状态与账本均不写。
- **报告**：`campaign.reports[]` 支持 `maintenanceReview:"post-acceptance"`（人类验收通过后一次性收尾提醒）；`inbox` 报告终态为 `deliveryState:"inbox"`，不入 ReportDelivery；`suppressed` 表示停机项目负责人永久抑制。`restoreReportQueue` 只恢复 `pending|retrying`。
- **归属缓存**：`session/event` 的 child→parent 缓存与早到 pending `subagent/start` 仅在 runner/TeamRegistry 进程内内存，end/finalize 清理，不落盘。

### 6.3 项目负责人名册 `project-owners.json`

- primary/temp 根对象可带 `standdown`（`{at,reason,by:{kind:"chairman-message",...},epoch,updatedAt?,pausedCampaignIds,alreadyPausedIds,pauseErrors,schedulePause:"unsupported_by_host",hostSchedulesRemainActive:true,activeHostScheduleIds,scheduleErrors,suppressedReportIds}`）与可选 `standdownEpoch`（≥1），仅在停机时写出；旧字段 `pausedScheduleIds` 不再读入。
- 名册状态与 duty 不是可重建投影，只能由 engine 在 `writer.lock` 下原子替换；`duty.json` 落盘 `version:2`。

### 6.4 共享覆盖层与实例文件

- **价值观覆盖层** `<stateDir>/shared/values.json`（legacy 为 `<store.dir>/values.json`）：`{version:1,updatedAt,items:[六卡]}`，六卡固定 id 顺序 `facts/first-principles/ownership/integrity/frugality/retrospective`；字段 `{id,name,core,behaviors[],counter}`，限制 `name≤60/core≤160/behaviors 0..8 每条≤400/counter≤160`，渲染后总块 ≤4000。缺文件→内置；坏文件→内置并 `corrupt:true`；保存/恢复原子写/删除，不写 `state.json`/campaign/证据，不新增账本事件。
- **常驻红线覆盖层** `<stateDir>/shared/standing-rules.json`（legacy `<store.dir>/standing-rules.json`）：`{version:1,updatedAt,items:[{id:"feishu-human-outreach-consent",title,text}]}`；`title≤80/text≤2000`，单行化；失败码 `invalid_standing_rules`(422)/`standing_rules_dir_unavailable`/`standing_rules_write_failed`/`state_read_only`(503)；保存/恢复后之后新组装的受管角色提示词上下文（两行红线短块）与状态输出可见，`nodePrompt`/交办正文不拼；不追溯已冻结 prompt/证据/账本，不新增账本事件。
- **常驻团队名册** `<instanceDir>/teams.json`：`{version:1,teams:[…]}`，team 字段 `{id,workspaceId,workspacePath,name,charter,status,maxWorkers,leader,session,sponsorSessionId,revision,createdAt,updatedAt,retiredAt,retireReason,firingRequestedAt,usage,assignments[]}`，assignment `{id,state,startedAt,endedAt,stopReason,summary,goal,doneWhen,usage}`，可选 `taskId`（规划宿主/真实任务关联）；`status` 为 `active|draining|retired`，assignment `state` 为 `running|completed|failed`；同队最多一条 running、每队最多 50 条历史。可选 `model`（team/assignment 级，非空 `"provider/model"`，未指定不写键；旧版读取前先备份并移除 `model`）。启动时仍 running 的 assignment 记 `failed/runtime_restarted`。`teams.json` 读写失败 fail-closed（`team_state_invalid`）。`maxWorkers` 1..64（不含 Leader）；同工作区 active/draining 团队名唯一（忽略大小写）；`revision` 随有效变更递增。
- **终态回执**：`assignment.closeout`（可选，v2）形状 `{phase,waiting,reason,rounds,maxRounds,waitStartedAt,waitDeadlineAt,reportId,reportAt,reportSummary,reportEvidence,reportEvidenceCount,followUpSkippedReason,reportReminders,settledState,settledAt,receipt?}`；`phase∈waiting_final_report|waiting_follow_up|reported_waiting_closeout|settled`。`closeout.receipt` 形状 `{id,teamId,teamName,sponsorSessionId,assignmentId,state,stopReason,summary,reportId,evidence,endedAt,reportReminders,deliveryState,attempts,retryable,lastAttemptAt,deliveredAt,error,createdAt}`，`deliveryState∈pending|delivered|failed|suppressed`，`id=team-assignment-receipt:<teamId>:<assignmentId>`（≤200），`evidence` 前 8 条，`summary≤1200`。独立 journal `<instanceDir>/team-assignment-receipts.jsonl`（0600，每行一条，含 `seq,id,kind:"team_assignment_terminal_receipt",...deliveryState,attempts,retryable,lastAttemptAt,deliveredAt,error`）。只有 `delivered===true` 且终态 journal 落盘成功才记 `delivered`；发送成功但留痕失败不宣称 delivered，重试可能重发（至少一次、消费方按同一 `id` 去重）；`delivered`/`suppressed`/`retryable:false` 不再重投；旧终态不回填、不群发；重试上限取 `reportMaxAttempts`（含首次，默认 3），退避 `reportRetryBackoffMs` 起算（默认 60 秒指数增长、封顶 10 分钟）；无 sponsor 记 `suppressed`；只读/隔离实例跳过投递并保留 pending。
- **原生工作池**：`campaign.workQueue` 可含 `{version,campaignId,createdAt,updatedAt,boundary,doneWhen,order[],items{},claims{},actionKeys{},revision,fenceSeq}`；item `{id,title,goal,doneWhen,inputHash,state:"open"|"leased"|"delivered"|"blocked",attempt,currentClaimId,createdAt,updatedAt,result}`；claim `{id,itemId,owner,ownerKey,sessionId,claimedAt,leaseUntil,leaseMs,attempt,inputHash,outputDir,fence,fencingToken,writeScope,boundary,state:"active"|"expired"|"delivered"|"blocked"|"released",...}`。只落在现有 campaign 文档，不建第二套存储；读写/恢复以当前实现与 0045 为准（尚未完成最终人类验收）。
- **项目指标与项目卡种子** `<instanceDir>/project-metrics.json`：`{version:1, projects:{[workspaceId]:{workspaceId,metrics:[…],seed?:{name,goal,doneWhen,stage,northStars,funnel,finalResult,humanDecisions,reports},updatedAt}}}`；每项目最多 3 项指标、同 key 更新；seed 仅首次 `northStars`（1–5 项；旧 `northStar` 单值读取时迁移为 1 项）/`funnel` 创建或局部合并（未提供字段保持原值；空数组/0 项、6 项以上、非数组拒绝；已有 2–5 项时旧 `northStar` 单值写入拒绝，只有显式 `northStars` 1 项数组才允许有意缩容；读取投影可派生 `northStar` 首项，不落盘），`metric` 只改 metrics、不改 seed，`outcomeMetrics` 不自动升格。写侧仅当前工作区在岗 primary 项目负责人可写并再次校验；整文件原子替换，失败返回 `PROJECT_SEED_PERSIST_FAILED`/`METRICS_PERSIST_FAILED`(503)，不宣告保存、不改内存投影；损坏 fail-closed。不写 `state.json`/campaign/账本、不发通知。
- **peer 通讯日志** `<instanceDir>/comm-journal.jsonl`（首次发送时创建，0600；最多 2000 条且 ≤2 MiB，只留最新；JSONL 每行一条，首次 pending、投递后追加同 `id` 终态，读取去重按 seq 升序；含 `idempotencyKeyHash` 不存原文；`cc` 为双方项目负责人 sessionId 去重；不是账本/campaign/state 字段，不唤醒不 steer）。`plugin-peer-send` 来源不是人类身份或授权。
