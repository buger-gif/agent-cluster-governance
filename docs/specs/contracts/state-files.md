# 运行期状态文件契约（现行实现）

> **0044 补充（2026-12-22，目标契约 · 待实现验证）**：新增/复用的持久事实为 campaign 上的 `workQueue`、claim/lease/attempt/fencing、assignment 的 0044 字段与报告证据（见文末 0044 补充）。本文旧字段与旧状态词仍是收敛前实现；没有第二套项目/认领数据库，也不新增 `metrics/`。`team_hire` 等旧动作名自 0044 §2.3 起以 `cluster_team`/`cluster_task start(teamId)` 为准，`team.*` 事件 kind 暂保留。**0045 并行度补充覆盖 0042 旧值**：每项目 active/draining 常驻团队默认限额 5 个（人类可在项目工作台按项目配置，见 §4.6），每队 `maxWorkers` 1..64、本轮 `workerLimit` 0..min(maxWorkers,64)；64 是结构安全上限，不是并行配额，draining 仍计数；既有超限项目标 `over_capacity` 并安全收敛，不自动杀在飞工作。S1/S2 是未验收切片，S3 的交付/复核/恢复字段与 G4/G6 待完成。

> 基线：2026-12-16 工作树（0013 项目负责人运营模型 P0）；W19 遗留的行号引用可能与当前文件有偏移，以代码为准。实现：`dsh-plugin/lib/commit-writer.js`（唯一写入口）、`lib/ledger.js`（只读/哈希）、`lib/migrations.js`（旧版迁移）。
> 本文描述**现行落盘格式与写入顺序**。与 0003 提案不一致处见 §12（0003 仍在 `docs/specs/proposed/`）。
>
> **变更（2026-12-15，索引 v2 / U1）**：`state.json` 增加 `indexVersion=2` 并按 campaign 快照重建摘要（§4.1）；
> 面板读路径 `/api/state` 增加 `scope/supervisor/ledger` 投影（§4.2）。已有实例（含 default 的 47 条存量索引）
> 在下次启动时自动回填。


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
│   ├── ui-hidden.json                       面板事业群隐藏表（W59；非投影，见 §4.5）
│   ├── teams.json                           常驻团队名册（0042；非投影，见文末 0042 补充）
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
`ui-hidden.json`（§4.5，W59）同样不预建：首次在面板隐藏事业群时由 `setWorkspaceHidden` 写入，缺文件即视为未隐藏任何事业群。
`teams.json`（0042）同样不预建：首次 `team_hire` 落盘时写入，缺文件即空名册；它不可由 campaign 快照重算。
`project-parallelism.json`（0045）同样不预建：首次人类在项目工作台保存限额时写入；缺文件即全部项目按默认限额 5；它不可由 campaign 快照重算。
`project-metrics.json`（0045）同样不预建：首次提交项目指标或项目卡 northStar/funnel 时写入；缺文件即没有项目指标与种子；它不可由 campaign 快照或账本重算。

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
- **这是已知 P2（投影膨胀）**：`state.json` 内嵌全部 campaignSummary，长会话下可达数 MB，且每次提交全量重写（`writeProjection`）；W16 已把它列为待拆（指针化/分段），见 `PROGRESS.md` 已知问题。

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

> 实测（2026-12-15，`default` 实例**只读副本** 47 条存量索引）：启动前 `indexVersion` 缺失、0 条有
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
| `hiddenWorkspaces` | `{[<key>]:{hiddenAt,by,note}}`（W59） | `<instanceDir>/ui-hidden.json` 的隐藏表快照；只影响面板显示，`/api/state` 的 `campaigns` 仍按原 scope 返回全量摘要（不因隐藏而删任务） |
| `uiHiddenCorrupt` | boolean（W59） | `ui-hidden.json` 损坏时为 `true`（读为空表并保留原文件；下次隐藏写入会重建为合法文件） |
| `counts` / `usage` / `queue` / `attention` / `seat` | 原语义 | **仍按全量**统计（旧面板/seat 徽标兼容；不要用它们推导 scope 内数量） |
| `projectOwners` | 对象（W59 扩展） | 同 `GET /api/projectOwners` 的 `{version, epoch, seq, counters, workspaces[]}`；每项含 `workspacePath` 与 `ended[]`（见 `rest-api.md` §4.7），供面板判断「有项目负责人记录」与渲染可删除的已结束条目 |

> 实测（同上 47 条只读副本，`now=2026-12-15T12:09:43+08:00`）：`recent=6`（1 awaiting-human + 5 个 24h 内
> blocked）、`history=41`、`supervisors` 3 组（2 个会话 4+3=7 绑定，未绑定 40）；`ledger` 缺省 100 条、
> `limit=16` 时 16 条且 payload 完整、`verified=true`。

### 4.3 `duty.json`：待办队列（0013，非投影）

- 由 `DutyQueue` 维护（`lib/duty.js`），tick 派生后 `syncDuty()` 落盘；**不是**由 campaign 快照重算的投影。
- 形状：`{version:1, tickSeq:<int>, items:[…]}`，`items` 按 `id` 升序（同状态写盘稳定，便于比对）。
- 条目字段：`id(du_ 前缀)`、`dedupeKey(sha256(kind|campaignId|revision|payloadHash))`、`workspaceId`、`campaignId`、`kind`（9 类：`campaign.blocked`/`p0.unacked`/`awaiting-human`/`restart.interrupted`/`node.failed`/`planned.unscheduled`/`projectOwner.absent`/`goal.premature_complete`/`charter.deviation`）、`priority`、`state`（5 态：`open→sent→acked`，或 `escalated`（三次 5/15/45 未 ack，冻结调度直到回复/revision 变化），或 `frozen`（显式冻结，不再 due、不接受 ack，只能 `revive`）；**没有 `resolved`**）、`revision`、`attempts(0..3)`、`createdAt/updatedAt/lastWakeAt/nextWakeAt/ackDeadline`、`nonce`、`messageId`、`resolvedBy/resolvedAt`、`frozenReason`、`escalatedAt/escalationReason`、`payloadHash`。
- `tickSeq` 先自增再执行，重启后不回退（single-flight 的持久依据）。
- **0047 `p0.unacked` 新投递边界**：`p0.unacked` 需人类在面板/报告中确认（`campaign.reports[].ackState` 的真人签收态不受 duty 迁移影响）。为避免「等人类 ack 的提醒以 `user` 消息投给 AI Owner 会话、AI 回复又不算 ack 而陷入 5/15/45 退避」，新 `wakeDuty` 在 sweep 前对未闭环 `p0.unacked` 调用 `duty.ack({resolvedBy:"policy:no_agent_p0_delivery", ...})` 幂等关闭投递项并落盘，不再向其 target session 投递 `[DUTY]`、不再升级到 `ack_missed`；同 occurrence 不复活。归档或终态（`completed`/`cancelled`）campaign 的其它 duty 也不再向会话投递。存量历史报告与账本不删除。
- 读入即校验：`version` 不符、未知 `kind/state`、时间戳/哈希非法一律抛错（fail-closed），不静默丢条目。
- `state=sent` 的条目 `attempts≥1`；`acked` 只由 `ack()` 迁移、`frozen/escalated` 只由 `freeze()/sweep()` 迁移，tick 不回头改。

### 4.4 `project-owners.json`：项目负责人名册（0013，非投影）

- **W85 复核修订（2026-12-20）**：工作区快照可含 `revokedSessions: [{sessionId, projectOwnerId, role:"primary"|"temp", reason, at, generation}]`（空数组/全空时快照省略该字段以保持旧 digest 兼容；`normalize` 读入缺省为 `[]`，重载后保留）。`engine.revokeProjectOwner` 撤销在岗 primary/temp 时除原状态变化外，都推进工作区 `epoch` 与名册 `seq`，并把条目记入该墓碑；只有 primary 撤销推进 `generation`。同一工作区的已撤销 session 再 `ensurePrimary` 或 `createTemp` 均 403 `projectOwner_session_revoked`，即使无在岗 primary 或进程重启后仍拒绝；其他未撤销 session 正常。墓碑只限制该区项目负责人名册认领，不删除会话/任务，也不是通用 cluster_* 工具鉴权闸门。撤销打点/墓碑持久化见 `lib/project-owner-registry.js` 与 `tests/project-owner-registry.test.js`（W85 复核用例）。

- 由 `ProjectOwnerRegistry` 维护（`lib/project-owner-registry.js`），`snapshot()` 落盘。
- 形状：`{version:1, epoch, seq, counters:{primaryCreated,tempCreated,promoted,expired,revoked,removed}, workspaces:{<workspaceId>:{generation, epoch, activeCampaignId, primary|null, temps:[…]}}}`（另含同文件运行期字段 `challenges`、`usedMessages`，见 `lib/engine.js#persistProjectOwnerState`）。`counters.removed` 为 W59 新增：已结束条目从名册删除成功的次数。
- `primary`：`{projectOwnerId, sessionId, agentName, generation, epoch, state, charterId, objective, createdAt, lastSeenAt, lastProgressAt, lastWakeAt, wakeMisses, tokenSpent, budget, surface}`。**不再写 `leaseUntil`**；旧格式文件里遗留的 `leaseUntil`（即使早已过期）读入后忽略，不参与在岗判定，下次快照不再写出。
- `temps[]`：`{projectOwnerId, sessionId, parentProjectOwnerId, scope, objective, createdAt, lastSeenAt, expiresAt, generation, epoch, state}`；TTL 默认 2h、上限 2h，带显式 `expiresAt`。
- `generation` 是名册层 CAS 版本（`expectedGeneration` 冲突 → 409）；`epoch` 是 fencing 代际，旧 epoch 的写入一律作废。
- **同工作区唯一 primary（无租约，2026-12-16 起）**：`livePrimary(workspaceId)` / `live` / `route` 只认 `state === "active"`，不看时间。primary 认领后一直在岗，直到被人类/项目负责人 `revoke`、被替换（撤销后重新 ensure）或工作区删除；没有 `leaseUntil` 过期计时，不要求心跳续租，长时间不调工具仍 active。`lastSeenAt`/`lastProgressAt` 只是可选刷新的进度时间戳（`heartbeat`/`touchProjectOwner` 仅更新时间，不续租）。同区已有在岗 primary 时别的会话 ensure → 409 `projectOwner_primary_exists`（不因时间被接管）；同会话重复 ensure 幂等；revoke 后 generation 前进、可重新 ensure。
- **`counters` 兼容字段**：`promoted` 保留但不再自增（恒为旧值/0）；`expired` 只统计 temp 到期。
- **temp 到期（只过期，不晋升）**：tick 移出到期 temp，registry 内部事件 `type` 为 `projectOwner.temp_expired`，引擎追加账本 `project_owner.temp_expired`（payload 保留内部 `type`），只过期/计数；不再自动升 primary。无在岗 primary 时 `route` 为 `unclaimed`（`tempCandidates` 仅列存活 temp 供参考，`mode:"promote"` 已取消）。`projectOwner.lease_expired`、`projectOwner.promoted` 不再产生；`projectOwner.absent` 不因时间/未调工具产生。

- **W59 已结束条目删除（`ProjectOwnerRegistry.remove` / `engine.removeEndedProjectOwner`）**：只删已结束条目——primary 仅 `state !== "active"`（旧文件遗留的 expired/revoked 记录；活体 active → 409 `projectOwner_live`）；temp 需 `state !== "active"` 或 `expiresAt <= now`（未到期的 active temp → 409 `projectOwner_live`）。按 `projectOwnerId`/`sessionId`（至少给一个，精确匹配）命中后从 `ws.primary` / `ws.temps` 移除；删 primary 时 `generation += 1`（temp 删除不改 generation），`counters.removed += 1`，并写账本 `project_owner.removed` 事件（见 `ledger-events.md`）。工作区删到 `primary === null && temps.length === 0` 时整条 `workspaces[workspaceId]` 被移出，`route()` 回到 `unclaimed`。删除**不触碰** DSH 会话、campaign、工作区注册或其他工作区记录。多实例下若磁盘 `project-owners.json` 的 `seq/epoch` 领先于本实例内存名册，删除被拒绝（409 `projectOwner_state_stale`），不覆盖他人写入。`snapshot()` 投影给面板的 `ended[]` 由 `engine.projectOwnersView()` 计算（primary `state !== "active"`；temp `state !== "active"` 或已过期），活体永不在列。

### 4.5 `ui-hidden.json`：面板事业群隐藏表（W59，非投影）

- 路径 `<instanceDir>/ui-hidden.json`（与 `project-owners.json` 同目录，由 `lib/ui-hidden.js` 维护，`setWorkspaceHidden` 读写）。**只影响面板「事业群」列表的显示归属**，不是 DSH 工作区注册表，也不删改任何 campaign/账本历史/会话；与 `~/.dsh` 的 profile/工作区注册文件无关。
- 形状：`{version:1, hidden:{"<key>":{hiddenAt:"<ISO>", by:"<principalId|null>", note:"<≤300 字>"}}}`。`key` 为面板分组键：`campaign.workspace` 原串（去首尾空白）或空路径哨兵 `__unassigned__`；非法键（非字符串/空/含控制字符/超 1024 字符/原型污染键）在写入时 422 `workspace_key_invalid`，在读取时静默丢弃。
- 写入：同目录临时文件 + `rename` 原子替换，`mode 0600`。读入容错：文件缺失/无目录 → 空表 `corrupt:false`；坏 JSON 或非对象 → 空表 `corrupt:true`（不抛、不改写、不删除原文件）；`/api/state.uiHiddenCorrupt` 透出该标记。下次成功写入会把文件重建为合法表。
- 变更与账本：`setWorkspaceHidden({key, hidden, note, actor})` 仅在状态实际变化时写盘并追加 `workspace.hidden`（`{workspace:key, by, note, at}`）或 `workspace.unhidden`（`{workspace:key, by, at}`）；幂等重复调用 `changed:false` 不记账。账本 append 失败不回滚隐藏状态（`ledgerRecorded:false`）；只读/隔离/已释放实例 → 503 `state_read_only`；写盘失败 → 500 `ui_hidden_write_failed`。
- 面板显示口径（纯投影，不新增持久字段）：主列表只显示「名册里有该事业群的项目负责人记录（含已结束、`ended`）」或「有非终态 campaign（`status ∉ {completed, accepted, rejected, cancelled}`；delivered 视为未结束）」的分组；其余自动进「已归档 / 已隐藏（N）」折叠区。显式隐藏的键无视上述两条一律进折叠区（可展开、可恢复；恢复即从本文件删除该键）。同名键重名/空路径分组见 `panel-v3` 面板分组规则。

### 4.6 `project-parallelism.json`：项目默认并行度限额表（0045，非投影）

- 路径 `<instanceDir>/project-parallelism.json`（由 `lib/project-parallelism.js` 校验与落盘，engine 读写）。**不是**由 campaign 快照重算的投影，也不改变 DSH 工作区注册；只约束本项目之后**新增常驻团队**的准入。
- 形状：`{version:1, projects:{"<稳定 workspaceId>":{limit:<非负安全整数≥1>, updatedAt:"<ISO>", updatedBy:"<principalId|null>"}}}`。缺省 limit **5**（不写默认项）；键必须是原生注册表的非路径型稳定 id（`/...`、`~`、盘符、反斜杠等路径型字符串拒绝）。严格校验：未知顶层/条目字段、坏 version、非法 limit、危险键、控制字符、空文件/坏 JSON 一律 `ok:false`（fail-closed），不改写/不删除原文件。
- 写入：仅 PanelServer `POST /api/projects/parallelism` → `engine.setProjectParallelism`，只允许已验证本地面板人类；引擎向原生 `workspaceRegistry` 核对稳定 id（注册表缺服务 → 503 `project_parallelism_workspace_unavailable`，有效注册表但 get/list 抛错 → 503 `project_parallelism_workspace_check_failed`，未知 workspace → 422）。同目录临时文件 + `rename` 原子替换、`mode 0600`；同值 `changed:false` 不写盘不记账。保存成功且实际变化时追加账本 `project.parallelism.updated`；只读/无目录/落盘失败不伪造记账。单实例内同一 workspace 的 `teamHire` 准入与 setter 写入经进程内锁串行（锁内重读配置表再比较/应用），并发 setter 不丢更新；不同 workspace 的 `teamHire` 不互阻，但 setter 因共享 `project-parallelism.json` 整表文件锁会跨 workspace 短暂串行（必要）。该锁只覆盖 `teamHire`/`setProjectParallelism`，`teamAssign`/`teamFire`/`teamResize` 未并入（残留风险）；且**只保证同一 Node 实例内的顺序，不跨进程/多实例**（锁无超时），多实例共享状态仍需上层串行或重启对齐。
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

### 5.4 纳管（attach）投影字段（W41）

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

- `campaign.adoption` 同时出现在 `GET /api/state`、`GET /api/campaign`、`cluster_status` / `cluster_observe` 的摘要与详情；`evidenceGrade ∈ governed|attached|evidence-only`。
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

- `delivered` **不是**终态，但**是 `status` 的一个取值**：`cluster_deliver` 会把 `campaign.status` 置为 `"delivered"`（`TERMINAL` 只有 `completed|cancelled`），同时在 `delivery` 里记 `{state:"delivered", evidenceHash, deliveredAt, acceptanceOwner, deliveredBy, note, pendingItems}`；`pendingItems` 与 `acceptedQuoteHash`/`rejectedQuoteHash` 持久在快照里并出现在 `deliveryOf()` 投影。正常自动收口（`finalized.status==="completed"` 且尚未验收）的 `completed` 可补 `deliver` 回到 `delivered`，其余终态仍拒绝交付。只有 `accept` 才把本条 campaign 置为 `completed`；`reject` 回到 `planned` 并 `plan.revision+1`（不会自动重建 accepted 单元）。goal 级双条件不成立时单独记 `goal.premature_complete` 并重开目标。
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
7. **无自动保留策略**：账本/对象只增不减，磁盘增长靠人工归档（P2，见 `PROGRESS.md`）。
8. **索引以快照为准**：`state.json.indexVersion=2` 的每条摘要必须能由 `campaigns/<id>.json` 重算出来；
   账本 `projection.state` 只是历史证据，不得覆盖快照（§4.1）。
9. **`duty.json` / `project-owners.json` 不是投影**：它们无法由 campaign 快照重算（队列时序、在岗名册登记、回执都只有一份），
   只能由 engine 在 `writer.lock` 下原子替换；手改或回滚旧副本会造成重复唤醒/顶替，必须走 engine。
10. **tickSeq / epoch 单调**：`duty.tickSeq` 与 `project-owners.epoch` 只增不减，重启后也不回退；发现回退即视为状态损坏（隔离，不自动修）。

## 12. 与 0003 提案的差异

| 0003 提案 | 现行实现 |
| --- | --- |
| `events/`、`telemetry/`、`approvals/` 分目录 | 无；事件只进 `ledger.jsonl` |
| 独立 `metrics/` 快照 | 无；指标从 ledger 现算 |
| `state.json` 只存指针 | 内嵌全量 campaignSummary（P2 投影膨胀） |
| 迁移后删除旧文件 | 只复制不删，旧布局保留可读（fail-closed） |
| `quarantine` 事件进账本 | 禁止写坏链；只写 `quarantine.json` 标记 |
| 自动保留/滚动 | 无（只增） |

0003 仍在 proposed；上述差异未收敛前不得把提案字段当现行契约。

## 补充：W60 不新增状态文件（0015，2026-12-17）

- **无新文件**：目录树、`ensureLayout`、`state.json`、`campaigns/<id>.json`、`project-owners.json`、`ledger.jsonl` 均不因 0015 增加字段或文件；不存在 `occupancy.json`。在岗占用（`occupancy`）只活在引擎进程内存的 tracker 里，重启即空、无历史。
- **不落盘的瞬态投影**：`dispatch`（`dispatchFacts`：`{concurrency,maxParallel,effectiveK,verificationMode}`）、`advisories`（`dispatchLint`）、容量事实行 `capacityLine`、经营口径 `economy`（`economyView`）全部在读取/回执时现算，只出现在 `/api/state`、工具回执、开工汇报等响应里；不写 campaign 快照、不写 `state.json`、不进账本。
- **账本只多可选 actor**：`campaign.paused/resumed/cancelled/abandoned` 新事件的 payload 可带 `actor`（归一形状或 `null`），旧事件缺省读作 `null`，不回填、不重写；`campaign.projectOwner.busy-reminded` 为旧版只读事件，W60 起不再产生。不新增事件 kind。
- 目录树中 `shared/manuals/<id>.md` 是既有手册目录（见 §9）；`shared/` 仍为跨实例只读复用，不在本轮变化。

## 补充：W67/W68 状态字段（0019→0021，2026-12-18）

- **无新文件、无新目录、无新显式开关**：`state.json`/`campaigns/<id>.json` 结构只在既有 campaign 文档内追加字段；账本仍只追加，`ledger.jsonl` 不重写。`state.json` 的 summary 随 `campaignSummary` 自然多出 W67/W68 投影字段（旧读者忽略未知字段）。
- **`campaigns/<id>.json`（root）**：`maxFixRounds`（整数 0..3，旧快照缺省按 0 读）、`fixRounds[]`（修复轮记录，`round,maxRounds,status,trigger,openedAt,closedAt,failedReasons[],reasonsHash,feedbackHash,reopenedUnits[],producerSessionIds,producerAttempts,producerAttemptIds,verifierSessionId,tokens{input,output}`；内部 `interruptedBy`；最多 3 轮）、`currentFixRound`（最近轮号/0）。`units[]` 每项可带 `role:"lead"|null,teamSize:int|null`；lead 对应 `nodes[]` 节点 `teamRole:"lead",teamSize:N`。普通叶子无团队字段。
- **节点（持久化）**：lead 节点在 runner outcome 到达后落 `team`（`_summary`，含成员 surface 回执/rejected/violations/recoveries 明细）；`node.tokens` 与 `campaign.usage` 已含修复轮/团队全部 attempt；无独立团队状态文件。runner registry 只在进程内存，不落盘。
- **`state.json` 投影（只读派生，不写回 campaign）**：每个 campaign summary 增 `teams[]`（`projectTeams`，≤32 条白名单投影）、`fixRounds[]`、`fixRoundSummary`、`maxFixRounds`、`currentFixRound`；不存 `surface` 完整明细/recoveries 明细（成员仅保留最小安全回执 `surface:{ok,error?}|null`，error ≤120 字；`teams[]`/`nodeView.team` 均同口径）。`/api/campaign` 的 `nodeView.team` 为单个 `projectTeam`。
- **不新增**：`occupancy.json`、修复轮历史文件、迁移脚本（0042 起另行新增独立 `teams.json`，见文末 0042 补充）。未发布特性不开 env/feature flag；旧快照不迁移、不追溯补轮/补团队。
- **第二轮红队已知风险（P2-6/P2-7）**：`campaigns/<id>.json` 的 `node.team` 为原始 runner `_summary`（可含完整成员会话 ID、拒绝消息），`state.json` 的 `teams[]/nodeView.team` 为白名单投影但**仍保留完整 `leadSessionId/subagentId`、label/error 未深度净化**；状态文件/接口属内部排障数据，前端必须脱敏后入 DOM。`TeamRegistry` 仅在 runner 进程内存、只增不删且**不落盘**（无有界清理）；这不影响磁盘快照，但长寿命宿主内存会累积。 **（2026-12-18 后续修复，未发版：TeamRegistry 已按 TEAM_RETENTION_LIMIT=64 有界，仅淘汰最早 finalize 的团队，活跃/closed 未 finalize 团队不淘汰，并清理 memberToLead 与 childParents；projectTeam/projectTeams 已改为 ref-<12hex> 脱敏短引用（同投影内稳定可关联），label/reason/message/error 复用深度净化+截断（≤300/≤120），teamView 第二层保留；回归见 tests/team.test.js、tests/w68-backend.test.js。）**

## W69–W71 补充（2026-12-18）：状态字段（W70-1/W70-2/W70-3/W68-hardening 在 main；W71 已合 main，最终 `62eb2cb`）

- **无新状态文件/目录/迁移脚本**（duty 既有持久文件随 `DUTY_VERSION=2` 落盘 v2；旧 v1 读兼容、写时升 v2，未知版本 fail-closed）。旧快照不批量迁移：`state-view` 读时归一，写入前 `ensureSchemaV2` 落 `schemaVersion:2`。
- **W70-1 `campaigns/<id>.json`**：root 追加 `schemaVersion:2`、`blockSeq`（单调）、`blocked`（归一 `{code,reason,nodeId,at,category,retryable?,fixRound?,attempt?,evidence?,blockSeq?}`，仅当前阻断；paused 不是故障不入 blocked）、`blockedHistory[]`（末 20 条，离开 blocked 时追加 `clearedAt/clearedBy/clearedReason/clearedCause`，cause 如 `legacy_residual/user_paused/report_acked/superseded/resume`）。节点追加 `attempt`（`attemptId,startedAt,lastError`）、`retryHistory[]`（末 20，含 `attemptId,error,at,status`）；`node.error` 只保留当前 failed attempt 的错误，非 failed 残留移入 `attempt.lastError/retryHistory`。attempt provenance：producer 节点/文件证据盖 `producerAttemptId`（及 `provenance.attemptId`），attempt 根为 `work/attempts/<campaign>/<unit>/<attempt>`（仅附加工作/交接产物区，不写状态文件）；verifier/auditor 校验失败落 `node.result={status:"failed",error:"证据 provenance 校验失败：…",provenanceProblems[]}` 并停批。`reports[]` 追加 `ackChannel`（默认 `"panel"`）、`softAck:{verifiedHumanAck:false,ackVia:"chairman_chat",reportedByAgentId,recordedAt,quoteSummary}`、`softAckAt`；`ackState` 只由人类强回执/系统关闭推进，软态不回写。duty item 追加 `subjectKey/occurrenceKey/softAckAt/softAckBy/softAck`，`version:2`。
- **W70-2**：归档不改 `status`，root 追加 `archived:{at,by,reason}`（`by=actor.principalId||"owner:local"`，`reason` 截断）；解档删除 `archived`/旧 `archivedAt` 并递增 `dutyReopenEpoch`（常规 duty 以新 occurrence 重新派生，不复活已闭环旧 duty，不改 `blockSeq`/上限约束），不自动 resume/running。旧式仅 `status:"archived"` 且无原状态元数据的快照不可解档（409 `legacy_archive_unsupported`）。`state.json` 归档行由 `campaign.archived` 派生 `archived/archivedAt/archivedBy/archivedReason`，归档行不进活动统计/duty/tick。
- **W70-3**：root 追加 `budget`（冻结上限 + 时钟/latch）：`{maxTotalTokens,maxWallMs,unitsAtFreeze,teamMembersAtFreeze,budgetN,formulaVersion,defaultsVersion,source,frozenAt,activeMs,activeSince,lastObservedAt,activeWallMs?（派生不落盘）,unobservedGapMs,warnings:{tokens:null|{at,percent,limit},wall:…},trippedAt,trippedReason,trigger:{dims,tokens?,wall?},inFlightAtTrip,overrunAtTrip,trippedRevision?,adjustRevision,lastAdjustedAt,loweredBefore?,clockStarted?}`（旧快照无 `budget` 不追溯）；root `receipts` 为按 `receiptId` 幂等投影 `{version:1,byId,totals:{calls,known,unknown,grossTokens,buckets{uncachedInput,cacheRead,cacheWrite,output}},paths{planner/unit/cell/integrate/verify/audit/fix/retry/report:{path,receipts,known,unknown,grossTokens}},expectations,unidentified,coverage:{reliable,status,paths},updatedAt}`；`campaign.usage.receiptId` 记录最近入账收据。收据/警告/latch 可由账本 `usage.receipt`/`campaign.budget.warning`/`campaign.budget.exceeded` 重放，重启不丢、不重复触发。终态/取消后迟到收据只入投影与账本、不改状态。W70-3 D1（2026-12-18）：`receipts` 投影的 `known:true` 收据其 `buckets` 为 runner 适配层归一后的四桶（真实宿主 `inputTokens/outputTokens/cacheReadTokens/totalTokens` 形状经 canonicalizer 转成 `uncachedInput/cacheRead/cacheWrite/output`，缺省 cache 桶按宿主语义取 0），`receipts` 明细中的 `rawBuckets` 只作诊断保留原字段、不参与合计；缺桶仍记 `unknown`、不计入 `grossTokens`。W70-3 D1b：团队模式成员收据同时经 `outcome.usageReceipts` 入账（`receipts` 投影计入），lead 仅 host 收据，unknown 保持 unknown/gross null。**O1（2026-12-18 已修复并合入 main `d5310a1`；原分支 `fix/o1-usage-entries-20261218`，基于 `a64bca5`）**：`campaign.usage.entries` 已改为逐次收据兼容历史——`engine.recordUsage` 对每张收据按 `normalizeReceipt` 规范化四桶写一条 entry：`input=buckets.uncachedInput`、`output=buckets.output`、`known=receipt.known===true`，并附带 `buckets`（四桶副本）、`grossTokens`、`receiptId`（以及 `nodeId`/`attemptId`/`source`/`stage`/`recordedAt`）；显式 `known:false`、缺桶或无稳定 `receiptId` 的收据写 `input:null, output:null, known:false`（`buckets`/`grossTokens` 为 null，不写 0，也不用 legacy `outcome.tokens` 洗成 known）。无收据、只有 legacy `input/output` 的调用保持旧口径（两者都是有限非负数字才 `known:true`，否则 null/`known:false`）。同一 `receiptId` 重复入账不追加 entry（预算幂等重复时回滚本次 entry 追加）；entries 仍最多保留最近 200 条。`outcome.receipts`/`outcome.usageReceipts`（含错误/取消路径的 `error.receipts`/`error.usageReceipts`）与 planner 多张收据均逐条进入 entries，每张收据一条。预算权威口径不变：`campaign.receipts`（按 `receiptId` 幂等、`coverage.reliable`）与账本 `usage.receipt` 仍是用量与覆盖率口径，`usage.entries` 仅作 legacy per-call 历史展示、不参与预算合计/触发；`campaignUsage()`/`scorecard()` 的 known 聚合语义未改（有已知即 `totals.known=true`、另有 `unknown` 标志）。
- **W87 预算软硬分治（state additive，不新增文件）**：`campaign.budget` 在上列字段上新增 `softExceededAt/softReason/softTrigger/softOverrunTokens/softRevision`（token 软超限，每冻结上限基线一次）与 `trippedRevision`；`trippedAt/trippedReason/trigger/inFlightAtTrip/overrunAtTrip` 仅墙钟硬触发；`maxTotalTokens` 运行期可为正整数或 `null`（取消 token 软预算后仅保留 `maxWallMs` 硬墙；`plan.budget` 审计快照不回写）；`maxWallMs` 始终正整数。`adjustRevision` 调额/取消/恢复时递增；`warnings` 仍每维每基线一次，变动维由调整复位。读取/重放旧 token-only latch（`trigger.dims` 仅 tokens/无 wall）只迁为 `softExceededAt` 等软信号并清硬 latch 字段，绝不改 `campaign.status`；历史 `blocked(budget_exceeded)` 保持 `blocked`（投影 `legacy_blocked`）直到本项目负责人显式 `resume/set/clear` 或人类调墙；不批量改写历史快照文件，下一次持久化写出新字段。
- **W68-hardening**：团队仍无独立状态文件；`node.team` 为 runner `_summary`，成员 usage 原始四桶收据（`receiptId/sessionId/seq/buckets/known`）按 `receiptId` 幂等合并进 `team.usage`（lead/member/team 各 leg 含 `buckets/known/receiptCount/knownCount/unknownCount/receipts` 有界明细），`outcome.receipts`（lead host 收据）与 `outcome.usageReceipts`（成员收据，经 `selectTeamUsageReceipts` 去重、不重 lead）交 engine 按 `usage.receipt` 入账；lead 等待过程记 `node.teamWait={rounds,reasons[]}`（末 8 条）仅排障。缺事件/裁剪失败/名单不可用显式记违规（`member_event_missing/member_id_missing/surface_restrict_failed/member_roster_unavailable`），不接纳为受管成员。 **P1/P2 收据上限与溢出（2026-12-18，分支 `fix/residual-p1p2-20261218`，基于 `a64bca5`，已合入 main）**：`TurnTracker.usageRaw.receipts` 仍每会话有界 64 条；当 `dropped>0`，`snapshot.usageReceipts` 在明细之外追加一条每会话稳定的合成 marker（`receiptId="usage:<sid>:overflow"` 截断 ≤200，`sessionId=<sid>`，`seq:null`，`source:"usage:overflow"`，`known:false`，全零占位 `buckets`，`reason:"receipt_window_truncated"`，`dropped` 为被挤出明细的真实调用数；重复 snapshot/重放不重复 push、同 id）。`usageRaw` 输出 `{known,buckets,receiptCount,knownCount,unknownCount,dropped}` 全部只计真实调用：`buckets` 含全部 known 调用（含已挤出明细的），`receiptCount=knownCount+unknownCount`，`known = unknownCount===0 && dropped===0`；marker 不计入 `receiptCount/knownCount/unknownCount`。`team.usage.receipts` 经 `rawUsageLeg` 自动克隆该列表（lead/member 归属与 lead 入账策略不变），`selectTeamUsageReceipts` 将成员 marker 交给 engine 预算账本；`budget.receipts` 按 `receiptId` 幂等，`totals.calls/known/unknown` 为"窗口内明细 + 每会话一条 marker"的收据数（可能低于真实调用数，known 只是下界），`grossTokens` 只作已知下界、`coverage.reliable=false/status=lower_bound_only/unknownReceipts≥1`。成员 `assistant/message.usage` 提取同时读取 `data.usage` 与 `data.message.usage`（v3/v4 宿主），成员 `usage:<sid>:<seq>` 收据保持 known。
- **W71（已合 main：核心 `c1232f7`、收尾 `7908b8a`；最终 `62eb2cb`）**：新计划 `plan` 追加 `preset/defaultsVersion/canary/defaultsApplied/maxFixRoundsSource` 及与 campaign 同值的 `topology/capacity/policy/verify/verifyPrompt/maxFixRounds`（additive，旧快照不补写）；`/api/state.runtime` 为只读现算（不落盘），`inspectSkill` 只读不写安装副本/marker；本机安装 SKILL 仍 v9（未刷新/未热更），状态预期 `stale`、重装后 `current`；`plan.budget` 为冻结后审计快照写入 plan revision（运行期 `campaign.budget.frozenAt` 等不污染 revision）；无新状态文件。

## 第三轮补充（2026-12-18，最终 main `8161a33`）：派生投影、完成闸门与归属缓存

- **只读派生不改落盘主形状**：`campaign.verification.mode` 可取值 `independent|lead-self|unspecified`（旧快照缺失归一为 `legacy`）；`acceptance`（新增 `verificationMode/independent/verifyPending/verifyPendingIds`）与 `deliveryGate` 均由读时派生（`deriveAcceptance`/`deliveryGate`），不写为权威落盘字段，旧快照不批量迁移。
- **`/api/campaign` 详情 / `nodePage.nodeView` / `/api/state.duty` 新字段**（`9ddddee`）为读时投影：`blockedHistory` 摘要≤20、`retryHistory`≤20、`lastError` 摘要截断、`closed` 只读摘要≤50 且 `payload:null`；不新增状态文件，`closed` 不进队列、不写回 duty 状态；`campaign.archived`/`abandoned`、`campaign.receipts`/`budget`、`team.usage` 形状不变。
- **W68 真实宿主归属缓存**（`2691bda`/`8161a33`）：`session/event` 缓存的 child→parent 与早到 pending `subagent/start` 仅存在于 runner/TeamRegistry 进程内内存，end/finalize 清理，不落盘；`probe_w68_team.mjs` 只读临时 `DSH_HOME` 下持久 header/catalog/真实 `assistant/message.usage`（脱敏证据不入库）。
- **完成闸门**（`c69f1b6`/`6370bfc`）不引入新落盘字段/事件 kind；deliver/accept 被拒 409 时状态与账本均不写入。

## W80 补充（2026-12-19）：`project-owners.json` 停机态

- `version:2` 的 primary/temp 根对象新增可选 `standdown`：`{at, reason, by:{kind:"chairman-message", sessionId, messageId?, rpcId?, textDigest?}, epoch, updatedAt?, pausedCampaignIds:string[], alreadyPausedIds:string[], pauseErrors:{campaignId,error}[], schedulePause:"unsupported_by_host", hostSchedulesRemainActive:true, activeHostScheduleIds:string[], scheduleErrors:{taskId,error}[], suppressedReportIds:string[]}`；以及可选 `standdownEpoch:number≥1`。旧版不实字段 `pausedScheduleIds` 不再读入（宿主无暂停 API，插件只读观察）。仅停机时写出，旧文件/旧快照与无停机名册的 digest 不变；state 仍 `active`。加载校验失败按既有名册 quarantine/fail-closed 语义。停机停的是项目负责人的自动触发，**不是**删除会话/名册/campaign/证据。standdown 随 active 条目存在；revoke/replace 移出 activeEntries 后围栏随条目失效（不是独立持久 session fence）。

## W81 补充（2026-12-20）：报告入箱态与 peer 通讯日志

- **`campaign.reports[]` 新终态 `inbox`**：`engine.report(campaign, kind, text, {route:"inbox"})` 仅在 `kind==="digest"` 且 `requiresAck!==true` 时成立，条目 `deliveryState:"inbox"`、`deliveryError:null`（`deliveryAttempts:0`、`hostNotified:false`）。它是正常终态，不是失败/抑制：只读/隔离实例或项目负责人停机不会再把它改写成 `failed`/`suppressed`。`inbox` **不创建 ReportDelivery、不入 enqueue、不 steer、不尝试投递、不写 `campaign.report.delivery` 事件**；`restoreReportQueue()` 只回填 `pending|retrying`，`ledger.js` 的 `reportHealth` 只计 pending/failed（inbox 不计入二者，仅计入 total）。P0/decision/`requiresAck===true` 即使误传 `route:"inbox"` 也回落原 push / 既有 W80 停机与只读语义。未走 inbox 的 `suppressed(projectOwner_stood_down)` 等 ReportDelivery 既有状态/事件不变（W80 已定义），W81 未给 ReportDelivery 增加 `inbox` 状态。
- **五类定期调用走 inbox**：预算越过 80% 的警示（`budgetWarning`）、`nudgeStaleProjectOwner`（`forceThrottle:true`）、运行进度摘要 `runProgressDigest`、`guardProgress` 无进展 digest、排队超时 digest（`kind:"digest"` + `route:"inbox"`）。预算触顶的 P0、开工、派活、完成、验收等仍走原 push 路径与既有唤醒语义；`cluster_run` 不因此新增派活。
- **`comm-journal.jsonl`（W81 peer 通讯日志）**：路径 `<stateDir>/instances/<instanceId>/comm-journal.jsonl`（不在 `ensureLayout` 预建，首次发送时递归建目录后追加写入；`stateDir` 亦取 `engine.store.dir || engine.stateDir || fallback`）。**不是** `state.json` 字段、不是 ledger、不写 campaign/`campaign.updatedAt`，不另行唤醒或 steer 项目负责人；属独立运行期文件。文件权限 `0600`（写入/压缩时尝试 chmod，失败不改变语义）。无 TTL/定时清理，重启后继续使用同一文件；空间上限靠写入时压缩：最多 2000 条且 ≤2 MiB（`maxBytes-8192` 触发），只保留最新记录（至少最新 1 条），tmp+rename 替换。
  - **格式与去重**：JSONL，每行一条；首次 `deliveryState:"pending"`，投递后追加同 `id` 的终态记录（`delivered`/`failed`，`error:null` 或截断 ≤300 字）。读取时非法行跳过、按 `id` 去重（后条覆盖前条）、按 `seq` 升序；`seq` 自增，`id="peer-"+uuid`。记录字段：`{id,seq,at,workspaceId,kind,text,taskRef,needsReply,replyBy,from:{leadId,sessionId,campaignId,nodeId},to:{...},cc:[...],deliveryState,error}`；提供幂等键时另存 `idempotencyKeyHash`（sha256），**不存幂等键原文**。`cc` 为双方项目负责人的 `supervisorSessionId` 去重（缺失则不写、不猜 primary），只用于 inbox 过滤，不作为推送到项目负责人的队列。
  - **来源语义**：`lib/messages.js` 的 `MESSAGE_SOURCE_KINDS` 含 `plugin-peer-send`；`classifyMessageSource` 返回 `{kind:"plugin-peer-send",plugin:true,trusted:true,human:false,forged:false}`。`trusted` 只是宿主注入白名单内的识别，**不是人类身份或授权**；不是 `user`，不能满足人工确认/审批/验收。

## 提示词卫生与价值观覆盖层补充（2026-12-21，已随 595b63d 落地并复验；后续称谓统一见 v24）

- **文件与位置**：价值观覆盖层是可选文件 `values.json`。v3 共享区为 `<stateDir>/shared/values.json`；legacy（无 writer `stateDir`）为 `<store.dir>/values.json`。它跨实例共享读取，不是 `instances/<instanceId>/` 内的实例状态；`ensureLayout` 不预建该文件，首次保存时按需建目录，恢复默认时删除文件。不写仓库、`state.json`、campaign 或账本。
- **落盘格式**：

```json
{
  "version": 1,
  "updatedAt": "<ISO-8601>",
  "items": [
    { "id": "facts", "name": "…", "core": "…", "behaviors": ["…"], "counter": "…" }
  ]
}
```

`version` 固定为 `1`，`updatedAt` 每次保存更新；`items` 固定六卡，id 顺序为 `facts` / `first-principles` / `ownership` / `integrity` / `frugality` / `retrospective`。
- **六卡字段与校验**：每卡为 `{id,name,core,behaviors[],counter}`。`name` ≤60、`core` ≤160、`behaviors` 0–8 条且每条 ≤400、`counter` ≤160，`valuesCoreBlock(items)` 渲染后总块 ≤4000；归一化时压缩连续空白并去首尾（单行化），拒绝控制字符。`name`、`core` 与每条 `behaviors` 归一化后须非空，`counter` 可省略/`null`（归一为 `""`）或为空。必须正好六条、六个固定 id 各一次；缺 id、重复 id、未知 id 均拒绝。输入乱序按固定 id 顺序归位。校验失败返回至多 24 条人可读 `errors`，不回传路径。
- **读取与回退**：每次读取现读文件。文件缺失 → `{source:"builtin",items:<内置默认>,corrupt:false}`；合法自定义 → `{source:"custom",items:<规范化六卡>,corrupt:false}`；坏 JSON、结构不合法或校验失败 → `{source:"builtin",items:<内置默认>,corrupt:true}`，不抛错、不改写也不删除原文件；下一次成功保存可重建为合法覆盖层。
- **保存、恢复与原子性**：保存写同目录临时文件，`chmod 0600` 后 `rename` 原子替换；失败不破坏已有覆盖文件。保存内容恰好等于内置默认六卡时等同于恢复默认（删除覆盖文件，返回 `source:"builtin"`）。`reset` 删除覆盖文件，文件缺失也返回成功；成功返回内置默认快照。保存/恢复不写 `state.json`、campaign 或证据，**目前不新增账本事件**（`ledger-events.md` 无变化）。

## W88 补充（2026-12-21）：验收后收尾提醒标记

- **`campaign.reports[]` 可选 `maintenanceReview:"post-acceptance"`**：仅首次 `accept` 成功后追加的项目负责人基建与项目文档轻维护提示会带此标记，`kind:"digest"`、无 `requiresAck`，由既有 ReportDelivery steer 投递。不是新事件类型或新状态机，无额外存储文件；无 supervisor 不追加，重复验收不追加。其余报告默认没有该字段。
- **W88-P2 重启恢复（2026-12-21）**：不新增报告字段、状态或事件；`Engine.init()` 只以既有 `campaign.reports[]` 中 `deliveryState∈{pending,retrying}` 为恢复事实源，保留既有 `deliveryAttempts`/`deliveryError`，不按 campaign 终态筛选（已 completed 的提醒也恢复）。delivered/failed/suppressed/inbox 不复活；只读/隔离实例不恢复。机制与下一 tick 重投见 `engine-runtime-v3.md` §13 与 `supervisor-v3.md` §2.1。

## W89 补充（2026-12-21）：常驻红线人类覆盖层

- **文件与位置**：常驻红线覆盖层是独立于价值观的嵌套可选文件。v3 共享区为 `<stateDir>/shared/standing-rules.json`；legacy（无 writer `stateDir`）为 `<store.dir>/standing-rules.json`；派生自 `overridesDir()`，跨实例共享，不在 `instances/<instanceId>/`。`ensureLayout` 不预建该文件；首次保存按需建目录，恢复默认时删除。不写仓库、`state.json`、campaign 或账本。
- **落盘格式**：

```json
{
  "version": 1,
  "updatedAt": "<ISO-8601>",
  "items": [
    { "id": "feishu-human-outreach-consent", "title": "…", "text": "…" }
  ]
}
```

`version` 固定为 `1`，`updatedAt` 每次保存更新；`items` 固定一条，id 恒为 `feishu-human-outreach-consent`。标题 `≤80`、原文 `≤2000`，空白（含换行/制表）合并为单行并去首尾；标题/原文归一化后须非空，拒绝控制字符，不接受第二条或错误 id（id 省略时归位固定 id）。`standingRulesBlock(items)` 仍逐字输出固定最高优先级效力说明与「不是技术拦截」定位；仅标题/原文可被人类覆盖，内置 `STANDING_RULES` 常量与 `STANDING_RULE_VERSION` 不改。
- **读取与回退**：每次读取现读文件。缺文件 → `{source:"builtin",items:[内置单条],corrupt:false}`；合法自定义 → `{source:"custom",items:[规范单条],corrupt:false}`；坏 JSON、结构不合法或校验失败 → `{source:"builtin",items:[内置单条],corrupt:true}`，不抛错、不改写也不删除原文件；下一次成功保存可重建合法覆盖。旧 engine 无 `standingRulesState` 或投影异常时 `/api/state.standingRules` 为 `null`。
- **保存、恢复与原子性**：写同目录临时文件，`chmod 0600` 后 `rename` 原子替换；失败不破坏已有覆盖文件。保存值恰好等于内置默认时等同于恢复默认（删除覆盖文件，返回 `source:"builtin"`）；`reset` 删除覆盖文件，缺失也成功并返回内置默认。校验失败 422 `invalid_standing_rules`，无运行期目录/写失败分别 503 `standing_rules_dir_unavailable` / `standing_rules_write_failed`，只读/隔离 503 `state_read_only`；错误不回传路径。
- **生效面**：保存/恢复后，下一次 `promptFor`、`buildPlan` 新节点、规划请求和 `cluster_observe` / `cluster_status` 输出现读覆盖层；不改已冻结的 prompt、证据或历史账本，不写 `state.json`/campaign，**目前不新增账本事件**。内置默认无覆盖时输出逐字不变；人类自定义不修改 `dsh-plugin/lib/standing-rules.js` 常量。

## 0042 补充（2026-12-22）：常驻团队名册 `teams.json`

> **0044 入口映射（待实现验证）**：本节动作名按旧实现记录。公开动作改由 `cluster_team action=hire/list/resize/fire` 与 `cluster_task action=start(teamId)` 表达；`team.hired/resized/fire_requested/...` 事件 kind 与名册事实不改，事件触发语义不变。0042 的 `running|completed|failed` 等旧 assignment 词表与「重载即 failed」规则已被 0044 §5.5 取代（待 S3 实现验证）；下述未变的不变量继续有效。

- **路径与写入**：`<instanceDir>/teams.json`，独立于 `state.json` 与 campaign 投影，不能由 `campaigns/*.json` 重算；`ensureLayout` 不预建，首次 `team_hire` 写入。engine `writeJsonState` 以同目录临时文件 + rename 原子替换；缺文件为空名册。读入字段/版本非法按 `team_state_invalid` fail-closed；engine 启动读失败只记录并忽略该文件（见 0042 §6 的残留风险）。
- **格式**：`{version:1, teams:[…]}`；team `{id,workspaceId,workspacePath,name,charter,status,maxWorkers,leader:{sessionId,name},sponsorSessionId,revision,createdAt,updatedAt,retiredAt,retireReason,firingRequestedAt,usage:{input,output,cached,known,updatedAt},assignments:[…]}`；assignment `{id,state,startedAt,endedAt,stopReason,summary,goal,doneWhen,usage:{input,output,cached,known}}`。`status` 为 `active|draining|retired`，assignment `state` 为 `running|completed|failed`；同队最多一条 running，每队最多 50 条（淘汰最旧非 running，running 不淘汰）。`team_list` 的最近 5 条与 `totalAssignments` 是读时派生视图，不另落盘。
- **可选模型字段（0047，向后兼容）**：v2 可选键新增 team 级 `model` 与 assignment 级 `model`（v1 文件出现仍按白名单规则校验；两者仅接受非空 `"provider/model"` 字符串）。仅在显式传入 `model`（或 assignment 继承到显式 `team.model` 作为本轮成员模型）时写入，未指定时**不写出该键**（不写 `null`）。`team.model` 表示 hire 指定的团队模型（已用于 Leader 会话 `selectModel` 与默认成员模型），`assignment.model` 为本轮生效的成员模型字符串；旧名册无此字段照常加载。代码回退到不识别该可选键的旧版本前，须先备份 `teams.json` 并移除其中的 `model` 键，避免旧版严格字段白名单拒绝加载。
- **不变量**：`id = team_<uuid>` 与 `leader.sessionId` 跨交办稳定；`maxWorkers` 1..64（不含 Leader；64 为结构安全上限，0045 覆盖 0042 的旧 1..8）；同工作区 active/draining 成功团队名唯一（忽略大小写），retired 名称可复用；`revision` 随有效变更递增（resize 同值也递增，非法操作不变）；`usage.known=false` 表示未知、不得当真实 0；启动时 running assignment 记 failed/`runtime_restarted`，不记 completed。完整转移、权限与账本见 `docs/specs/active/0042-persistent-teams-and-project-owner-people-management.md` §4。
- **不是 campaign 团队**：不改变 campaign `teamRole:"lead"` 的计划期固定语义，不给 `state.json` 或 campaign 快照加团队字段。

## 0044 补充（2026-12-22，目标契约 · 待实现验证）：原生工作池、统一投影与恢复

- **不建第二套存储**：`workQueue` 只落在现有 `campaigns/<id>.json`（campaign 文档）上，随既有提交/恢复路径持久化；不新建 work 数据库或目录。WorkCard/ProjectCard 是读时派生投影，不落盘第二份；项目级 `outcomeMetrics` 与项目卡种子按下文 0045 补充落 `<instanceDir>/project-metrics.json`，它不是第二套任务/认领库，也不建 `metrics/` 目录。
- **S2 切片字段（已写草稿，未独立验收）**：`campaign.workQueue` 可含 `{version,campaignId,createdAt,updatedAt,boundary,doneWhen,order[],items{},claims{},actionKeys{},revision,fenceSeq}`。item `{id,title,goal,doneWhen,inputHash,state:"open"|"leased"|"delivered"|"blocked",attempt,currentClaimId,createdAt,updatedAt,result}`；claim `{id,itemId,owner,ownerKey,sessionId,claimedAt,leaseUntil,leaseMs,attempt,inputHash,outputDir,fence,fencingToken,writeScope,boundary,state:"active"|"expired"|"delivered"|"blocked"|"released",actionKey,result}`；actionKey 幂等映射 `{kind,ownerKey,claimId,...}`。claim 状态与任务完成态分账，delivered 不是 accepted。
- **0044 目标要求**：assignment/claim 增加或复用 `taskId/itemId/leaseUntil/inputHash/outputDir/boundary/attempt/evidence/result`（0044 §5.5）；`teams.json` 的 assignment 扩展须通过版本迁移与旧文件 fail-closed 校验（S3 进行中的 v2 切片未验收），不能把 running 直接写成业务失败终态；旧 watcher 的迟到回执不得覆盖新 attempt，usage 不完整仍标 `known:false`。
- **写路径与原子性**：`next`/`complete` 只经 engine 的单写者/提交路径（`concurrency=1 + owner + fencingToken + ActionKey`）；同 item 至多一个活动 claim，Worker/团队按 `boundary.workerLimit` 限活动领取数；过期/重放/冲突需有持久回执可回查。S2 审阅未修的 P1（写域重叠、角色绕权、真实写域校验、CAS/fencing 生效面、预算/时限执行）未修复前不得称通过。
- **证据与恢复**：delivered → 独立复核 → 机器 verdict → 真人 accepted 的证据需在账本/结果文件中分账；`campaign.delivery.state=accepted` 才是真人签收。G4/G6 目前未实现；禁止用现有 `completed`/QA PASS 冒充。旧只读 claim/任务适配仅为过渡，旧业务证据不得删改。
- **投影读取**：`GET /api/state` 的 `workbench/workCards/tasks/projects` 只读派生；`workbench` 计算失败时返回 null、相应数组为空，不拖垮整页。当前 `report` 已可写项目指标与项目卡 northStar/funnel（见文末 0045 补充）；`cluster_task list/view` 与 workbench 的其余统一仍以 0044 §5.1/§5.2 为字段权威。

## 0045 补充（现行）：项目指标与项目卡种子 `project-metrics.json`

- **路径与性质**：`<instanceDir>/project-metrics.json`（与 `teams.json`、`project-parallelism.json` 同一实例目录解析，取自 `store.dir` 或 `stateDir`）；`ensureLayout` 不预建，首次项目指标或项目卡种子写入时生成。它是项目级指标与项目卡种子的独立持久事实，不是 campaign 投影，也不能由 campaign/账本重建；不写 `state.json` 或 campaign 快照，不追加账本事件、待办、审批，不发送通知。
- **格式**：`{version:1, projects:{[workspaceId]:{workspaceId, metrics:[metric...], seed?:{name,goal,doneWhen,stage,northStar,funnel,finalResult,humanDecisions,reports}, updatedAt}}}`。每个项目最多 3 项指标；同 `key` 更新已有项。seed 是归一后的项目卡业务事实，字段与 `work-projection.js` 的种子归一一致，不带 UI 推导值。
- **写入权限**：`report(metric)` 与 `report` 的 `northStar`/`funnel` 均由当前工作区在岗 primary 项目负责人调用，engine 写侧再次按 session 与 workspaceId 校验 primary；其他角色、非 primary temp、他区负责人、无 owner 均被拒，不落盘。不存在直接文件编辑或第二写入口。
- **创建与合并**：项目尚无 seed 时（包括项目记录不存在，或先由指标路径建了记录但无 seed），首次提交 `northStar` 或 `funnel` 可创建 seed 并保留已有指标；项目记录已有 seed 时只覆盖本次提供的 `northStar`/`funnel`，未提供的种子字段与全部已有指标保持原值。`metric` 上报只改 `metrics`，不改 seed；项目卡上报只改 seed 对应字段，不改 metrics。
- **原子性与失败**：整文件按 `writeJsonState` 同目录临时文件 + rename 原子替换；落盘失败返回失败回执（`PROJECT_SEED_PERSIST_FAILED`/`METRICS_PERSIST_FAILED` 503），不宣告已保存，内存投影不改。损坏或版本/形状非法按现有读取校验 fail-closed，不静默清空。

## 常驻团队交办终局补充（2026-12-22，候选实现；2026-12-23：独立代码复审 PASS（无 P0/P1）· 隔离真机 UI 走查 PASS（无新 P0/P1）· 已热载（2026-12-23 08:53 短窗；非最终人类验收））：`closeout` 与终态回执 journal

- **`teams.json` 的 `assignment.closeout`（v2 可选）**：旧快照和旧终态可以没有该字段；不迁移、不回填。形状为 `{phase, waiting, reason, rounds, maxRounds, waitStartedAt, waitDeadlineAt, reportId, reportAt, reportSummary, reportEvidence, reportEvidenceCount, followUpSkippedReason, reportReminders, settledState, settledAt, receipt?}`。`phase` 为 `waiting_final_report | waiting_follow_up | reported_waiting_closeout | settled`；`reason` 保留等待/终态原因码（如 `leader_turn_running`、`final_report_received`、`final_report_received_but_members_running`、`report_reminder_sent`、`final_report_missing`、`watch_timeout`、`follow_up_wait_timeout`、`turn_follow_up_limit`、`runtime_restarted`、`completed`）；`waiting` 表示交办尚未终态，`settledState` 在 settled 时与 assignment 终态一致，`settledAt` 等于终态 `endedAt`。`waitStartedAt/waitDeadlineAt` 为 ISO 时间；`rounds` 是已进入的追等轮次（0..8），`maxRounds` 为 8；追等总期限只在第一轮设置一次（≤ `teamFollowUpTimeoutMs` 且受初始总等待剩余约束），后续轮次不刷新，8 轮是轮次上限而非 8 倍时限。`reportSummary` ≤1200 字；`reportEvidence` 为归一后的非空字符串或 `{kind,ref,asOf}` 引用/指针，最多 8 条，只作最低语法门槛，插件不核验路径存在或内容可读；`reportEvidenceCount` 是截断前总数（`teams.json` 落盘值），投影/面板须优先展示该总数，字段缺失时才回退数组长度，不得用保留数组的 8 条代替总数。`reportReminders` 是已成功送达的缺报告补催次数（0..2），只在观测到 `steerSession.delivered === true` 时递增；无报告且回合正常结束时最多补催 2 次，补催等待仍受总体 `teamWatchTimeoutMs` 约束，已有合格报告或运行态治理违规时不补催。等待态只可写 running assignment；终态 closeout 只由终态结算或显式允许终态的路径更新，`closeout` 更新不改变 assignment 的 `state/summary/endedAt`，但按名册现有语义递增 `team.revision/updatedAt`。`closeout` 是对象，单字段落盘上限 32 KiB；非法形状按名册校验 fail-closed。
- **`closeout.receipt`（终态回执状态）**：形状 `{id, teamId, teamName, sponsorSessionId, assignmentId, state, stopReason, summary, reportId, evidence, endedAt, reportReminders, deliveryState, attempts, retryable, lastAttemptAt, deliveredAt, error, createdAt}`（无 sponsor 的抑制路径可另带内部 `deliveryStateReason`）。`id = team-assignment-receipt:<teamId>:<assignmentId>`，截断到 200 字；`evidence` 为报告证据前 8 条；`reportReminders` 为 0..2；`summary` ≤1200 字；`deliveryState` 为 `pending | delivered | failed | suppressed`。`teams.json` 中存的是回执的最新投影，不是送达真源；journal 的最新 `delivered` 行可回写修复此字段。回执不是验收、不是人类授权，不写审批/验收状态。
- **独立投递 journal**：`<instanceDir>/team-assignment-receipts.jsonl`（实例目录与 `comm-journal.jsonl` 同一解析：`engine.store.dir || engine.stateDir`；非 `shared/`、非 campaign 子目录）。`ensureLayout` 不预建该文件；首次投递/重投时递归建目录并追加 JSONL，文件权限 `0600`（尽力 chmod）。每行一条记录：`{seq, id, kind:"team_assignment_terminal_receipt", teamId, teamName, workspaceId, sponsorSessionId, assignmentId, state, stopReason, summary, reportId, evidence, endedAt, reportReminders, closeoutPhase, deliveryState, attempts, retryable, lastAttemptAt, deliveredAt, error, at}`；同一 `id` 允许有多行（pending/attempt → 终态）。读取按 `id` 取最后一行，再按 `seq` 升序；无 `seq` 或非正 `seq` 的行以及无法解析的行忽略。`seq` 以文件中已读到记录的最大值 +1 追加，当前没有额外文件锁。该 journal 不是账本、不替代 `teams.json`、不追加新账本事件，不写 campaign；当前不自动裁剪、压缩或轮转。`TEAM_ASSIGNMENT_RECEIPT_JOURNAL_MAX_RECORDS = 5000` 目前只是未被引用的常量，**不构成实际保留上限**。
- **投递、重试与抑制边界**：终态结算为回执种子置 `pending`；投递前先更新 `teams.json` 并追加待投/尝试 journal 行，然后经既有 sponsor `steerSession` 通道发送；只有观测到 `delivered === true` 且终态 journal 行落盘成功才记 `delivered`。发送成功但终态留痕失败时不得宣称 delivered，下一次重试可能重发，故语义是**至少一次（非 exactly-once）**；消费方以同一 `id` 去重。`delivered`/`suppressed`/`retryable:false` 不再重投；重试只覆盖带 `closeout.receipt` 的终态 assignment，旧终态不回填、不群发。重投尝试上限取 `reportMaxAttempts`（含首次，默认 3），退避由内部 `reportRetryBackoffMs` 起算（默认基数 60 秒、指数增长、封顶 10 分钟）；达到上限记 `failed/retryable:false`。无 sponsor 记 `suppressed`、`error:"team_sponsor_missing"`；`steerSession` 返回 `suppressed` 时记 `suppressed`（原因如 `projectOwner_stood_down`），不重试。只读/隔离实例跳过投递并保留 pending；`teams.json` 自称 delivered 而 journal 没有 delivered 行时不认定送达（返回跳过/失败，待补证）。
- **验证边界**：上述字段/流程来自当前候选实现及其局部测试；独立代码复审 PASS（无 P0/P1）；隔离真机 UI 走查 PASS（无新 P0/P1；范围与局限见 `/tmp/ac-combined-ui-20261223-004212/REPORT.md`，合成 oversize-closeout/pending retryable=false 夹具不等同真实团队终局或真实重启/steer/故障注入验收）；已热载（2026-12-23 08:53 短窗；非最终人类验收），不得据此声明已验收；本轮未做真实队列/重启/steer/故障注入验收。发送运行期间 `teams.json` 与 journal 的落盘失败窗口意味着可能重发或最终仍未送达，均按真实 `deliveryState` 展示。
- **团队治理违规持久化（v2 可选团队字段 `violations`）**：`teams.json` 的团队对象可带 `violations` 数组；v1 文件出现该字段 fail-closed。每条形如 `{code, at, subagentId, tool?, callId?}`，只保留安全代码、时间与标识，不存 `message`、原始参数或正文；`subagentId` 未知时为 `null`。按 `(code, subagentId, tool, callId)` 去重；写入时单团队最多 200 条，超出按环形丢弃最旧记录、保留最新 200 条，不拒绝写入；加载既有文件时仍校验单团队不超过 200 条（超限 fail-closed）；有新增或裁剪时递增 `revision` 并更新 `updatedAt`。运行态违规在交办结算、交办入口和撤岗前同步进名册；`beginTeamAssignment` 开启新任务周期时清空运行态 `violations`，持久审计历史保留；`fire`/`retire` 不清空历史，也不得新增清空或重置历史入口。`violations` 只作审计历史，不影响任务/团队的 `resultStatus`/`closeReason` 成败判定，不再因历史违规拒绝新交办（`TEAM_GOVERNANCE_HISTORY` 已移除），也不再自动取消成员（成员调用被禁工具只记 `member_forbidden_tool` 审计，依赖工具白名单真隐藏从根上拦截）。旧数据没有 `violations` 字段但存在 `assignment.stopReason=team_governance_violation` 时，读时按旧交办派生治理违规历史（不写回、不编造 code/subagentId/tool/callId，展示标记“旧历史信息缺失”），仅作审计展示、不阻断后续交办；已有持久 `violations` 时以其为准，不重复计入旧交办；重复读取或重载后结论稳定。
