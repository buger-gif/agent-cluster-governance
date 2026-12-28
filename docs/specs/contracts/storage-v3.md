# 存储 v3 契约：CommitWriter、实例目录与 legacy 迁移

来源：`dsh-plugin/lib/commit-writer.js`（CommitWriter/锁/quarantine）、`dsh-plugin/lib/migrations.js`（legacy v1 根目录 → `instances/default`）、`dsh-plugin/lib/ledger.js`（canonicalJson/sha256/verifyChain）。
状态：**独立可测模块，engine 尚未接线**。接入点与迁移触发时机见 §9。
基线：2026-12-14 的代码与 `tests/commit-writer.test.js`、`tests/migrations.test.js` 一致。

## 0. 设计不变量（任何改动必须先满足）

1. `ledger.jsonl` 是唯一事实源；`state.json` 与 `campaigns/<id>.json` 都是可重建投影。
2. 不可变对象只增不改：同一路径内容不同即 `object_conflict`，绝不覆盖。
3. 每次提交要么完整追加 ledger，要么回滚到提交前字节长度；不存在半条有效账。
4. `state.json.head` 必须等于最后一条 ledger 的 `hash`，`state.json.seq` 必须等于账本条数；启动时以 ledger 为准校正。
5. 账本链校验失败 → 实例只读 quarantine，禁止任何写；修复后自动归档 marker，不自动改账本。
6. 旧版根目录**只读**迁移：不改、不删、不追加旧 `ledger.jsonl`；目标目录已存在内容时拒绝合并。

## 1. 目录布局

```text
<stateDir>/
  state.json                     # 共享：在线实例注册（由 supervisor 维护，本模块不读写）
  shared/
    models.json                  # 共享：模型选型缓存（可缺省）
    manuals/                     # 共享：内置手册（可缺省）
  migrations/
    legacy-v1.done.json          # 迁移完成标记（幂等依据）
    legacy-v1.failed.json        # 迁移失败标记（只记录最近一次失败原因）
  instances/
    default/                     # 单实例；未来按 instanceId 隔离
      ledger.jsonl
      state.json                 # 本实例索引投影
      writer.lock                # 单写者锁（init 获取，close 释放）
      quarantine.json            # 只读 quarantine marker（正常时不存在）
      campaigns/
        <campaignId>.json        # campaign 投影
        <campaignId>/
          revisions/<er_*.json>
          results/<nodeId>/<attemptId>.json
      blobs/sha256/<sha256>.json
      leases/                    # 预留：fencing lease 记录
  campaigns/ ...                 # 旧版 v1 根目录，仅迁移时读取
  ledger.jsonl                   # 旧版 v1
```

- 实例内所有目录 `mkdirSync(..., {recursive:true, mode:0o700})`；文件默认 `0o600`。
- `stateDir` 允许注入 `io`（默认 `node:fs` 同步函数集合）；测试用内存/故障注入替代，生产必须保持同步语义。
- 所有路径由 `instanceId` 与白名单 id 派生，不接受调用方拼接路径（`assertSafeRelativePath`）。

## 2. ledger 记录格式

一行一条 JSON，UTF-8，无 BOM，行尾 `\n`：

```json
{"seq":42,"at":"2026-12-14T03:00:00.000Z","kind":"commit.applied","campaignId":"c1",
 "payload":{"commitId":"cm_9f…","objects":[{"kind":"revision","path":"campaigns/c1/revisions/er_abc.json","hash":"…","bytes":123}],
            "projection":{"campaignId":"c1","campaign":{"path":"campaigns/c1.json","hash":"…","bytes":456},"state":{"id":"c1",…}},
            "idempotencyKey":"idem-1"},
 "prevHash":"…","hash":"…"}
```

- `seq`：从 1 起、跨 campaign 连续；追加前必须等于 `entries.length + 1`。
- `kind`：默认 `commit.applied`；只允许 `^[a-z][a-z0-9_.-]{0,63}$`。业务事件复用本 writer 时必须先登记 `docs/specs/contracts/ledger-events.md`。
- `payload`：调用方 payload 原样展开，再加保留字段：
  - `commitId`：`cm_<16 hex>`；
  - `objects`：不可变对象清单；无对象时为 `[]`；
  - `projection`：`{campaignId, campaign: {path,hash,bytes}|null, state: campaignSummary}`；无投影时为 `null`；
  - `idempotencyKey`：仅当调用方提供时出现。
- `payload` 禁止包含 `objects`/`projection`/`commitId`/`idempotencyKey`（`invalid_payload`）。
- `hash` 算法与 `lib/ledger.js` 的 `entryHash` 完全一致：`sha256(canonicalJson({seq,at,kind,campaignId,payload,prevHash}))`；`prevHash` 为前一条 `hash`，首条 `""`。因此 `verifyChain` 可直接校验本 writer 产出的账本。

## 3. state.json 格式

```json
{
  "version": 3,
  "instanceId": "default",
  "campaigns": { "c1": { "id": "c1", "objective": "…", "status": "done", "units": "1/1", "…": "…" } },
  "updatedAt": "2026-12-14T03:00:00.000Z",
  "head": "…64 hex…",
  "seq": 42
}
```

- `campaigns` 是 `campaignSummary` 的 map；未知键原样保留。
- `head`/`seq` 只由 ledger 推导；`init()` 发现不一致时以 ledger 覆盖并原子重写（`state.json` 不可读时先备份为 `state.corrupt-<ms>.json`）。
- 没有账本时合法值为 `head:"", seq:0, campaigns:{}`。

## 4. 不可变对象

| kind | 路径 | 内容 |
| --- | --- | --- |
| `revision` | `campaigns/<campaignId>/revisions/<executionRevision>.json` | execution revision 全文 |
| `result` | `campaigns/<campaignId>/results/<nodeId>/<attemptId>.json` | 节点结果全文 |
| `blob` | `blobs/sha256/<sha256>.json` | 任意 JSON 内容的寻址存储 |

- `executionRevision` 必须形如 `<prefix>_<suffix>`（与 `revisions.js` 一致：`er_…`/`cr_…`）。
- 内容为字符串或可序列化 JSON 对象；对象先 canonicalJson 再落盘。
- 调用方可给 `hash`/`path` 做断言：`hash` 不符 → `hash_mismatch`；`path` 与派生路径不符 → `path_mismatch`（均不落盘）。
- 已存在同路径：内容 hash/字节完全一致视为幂等重试，不重写；不一致 → `object_conflict`（blob 额外进入 quarantine）。
- 同一次提交内重复对象路径 → `duplicate_object`。

## 5. CommitWriter 接口

```js
import { CommitWriter, CommitError, LockError, QuarantineError } from "./lib/commit-writer.js";

const writer = new CommitWriter({
  stateDir,                  // 必填；实例根 = <stateDir>/instances/<instanceId>
  instanceId = "default",    // 可选
  now = () => new Date(),    // 可选：固定时钟（测试/重放）
  io,                        // 可选：fs 同步操作集合
  logger = () => {},         // 可选：诊断日志（不落账本）
  onCommitted,               // 可选：单监听器；或用 on("committed", fn)
});
writer.init();               // 获取 writer.lock、恢复账本、校正索引；可能抛 LockError/QuarantineError
```

| 方法 | 返回 | 说明 |
| --- | --- | --- |
| `init()` | `this` | 可重复调用：已初始化时直接返回；`close()` 后不可复活（`writer_closed`），需新建实例重新取锁。 |
| `commit(input)` | 提交结果（见下） | 唯一写入口；关闭/未初始化/quarantine 时抛错。 |
| `status()` | `{version, instanceId, stateDir, instanceDir, initialized, closed, readOnly, head, seq, generation, fencingToken, lockPath, ledgerPath, statePath, projectionDirty, stateCorrupt, recovered, quarantine, integrity}` | 只读快照。 |
| `head()` / `listEntries()` | `string` / 副本 | 当前内存账本视图。 |
| `getCampaign(id)` | 投影对象或 `null` | 读 campaigns 投影。 |
| `listCampaigns()` | 投影数组 | 不保证顺序。 |
| `verify()` | `{ok, head, entries, failures, checked}` | 复核链与对象引用；`failures` 逐条 `{code, seq, path?, expected?, actual?, message}`。只读。 |
| `rebuildProjections({force=false})` | `{ok, rebuilt, campaigns, fromLedger, missingCampaigns, head, seq}` | 从 ledger 重建 state 索引；quarantine/关闭时抛错。 |
| `close()` | `{released, reason, generation}` | 幂等；只删除本 writer 持有的锁，generation 不符不动他人锁。 |

### 5.1 commit(input)

```js
const result = writer.commit({
  campaignId,                 // 必填，assertSafeId
  objects: [                  // 可选，默认 []
    { kind: "revision", executionRevision: "er_…", content },
    { kind: "result", nodeId: "n1", attemptId: "a1", content },
    { kind: "blob", content },
  ],
  projection: {               // 可选：campaign 投影 + state 摘要
    campaign: {               //   campaign 投影全文，写 campaigns/<cid>.json
      id: campaignId, objective, status, nodes, units, createdAt, updatedAt, …
    },
    state: { id: campaignId, objective, status, units, … },  // campaignSummary
  },
  payload: { note: "…" },     // 可选：业务字段，展开进 ledger payload
  kind: "commit.applied",     // 可选：业务事件 kind
  idempotencyKey: "idem-1",   // 可选，assertSafeId
});
```

提交顺序（崩溃语义逐级定义）：

| step | 动作 | 失败码 | 失败后磁盘状态 |
| --- | --- | --- | --- |
| 1 | 校验、派生路径、读已有对象、幂等键查重、写 `quarantine` 预检 | `validate` 类 / `object_conflict` | 未写任何文件 |
| 2 | 原子写全部不可变对象（tmp + rename） | `object_write_failed` | 可能留下部分对象；账本未动，可重试 |
| 3 | 校验账本尾部、append 一行、回读字节数 | `ledger_append_failed`（带 `truncated`） | 回滚到提交前长度；账本有效 |
| 4 | 原子写 campaign 投影 → 原子写 `state.json` | `projection_failed`（带 `ledgerCommitted:true, seq, head, campaignId, cause`） | 账本已提交；投影可能旧/缺，重启或 `rebuildProjections()` 重建 |

- 成功返回：`{committed:true, replayed:false, campaignId, seq, head, committedAt, objects, projection, entry}`；`objects` 为 `{kind, path, hash, bytes}`，`projection` 为 `{campaignPath, statePath}|null`，`entry` 为写入账本的完整 entry。
- 幂等重放：同 `idempotencyKey` 且同 campaign → `{replayed:true, campaignId, idempotencyKey, result}`，不追加账本、不改 head；同 key 跨 campaign → `idempotency_conflict`。
- step4 失败会置 `status().projectionDirty = true`；下次 `init()`（重启）按 ledger 校正 state 即可恢复，同一进程内可显式 `rebuildProjections()` 并清除标记。
- `onCommitted(result)` / `on("committed", listener)`：仅在完整提交后调用；监听器抛错只记日志，不影响提交结果。

## 6. 锁协议

`writer.lock`（`0o600`，JSON）：

```json
{"version":1,"instanceId":"default","pid":12345,"startedAt":"…","updatedAt":"…",
 "generation":3,"fencingToken":3,"token":"<32 hex>","takeoverFrom":{"pid":111,"instanceId":"default","generation":2,"at":"…"}}
```

- `init()` 用 `wx` 独占创建一次；已存在则读锁判断持有者。
- 持有者存活（`process.kill(pid,0)` 成功或 `EPERM`）→ `lock_held`；同 pid 同 instance 视为重入（`init` 幂等）。
- 持有者已消失 → 先 `mkdir writer.lock.takeover` 抢占接管临界区（并发接管者只有一个能进）→ 临界区内重读确认原 pid 仍不在 → 原子重写，`generation`/`fencingToken` 取 `max(旧值, 当前锁)+1`，`takeoverFrom` 记录旧持有者；guard 目录 `mtime` 超过 30s 视为崩溃残留可清理。
- lock JSON 缺字段/损坏 → `lock_corrupt`（fail-closed，不猜）。
- `close()` 只删除 `token` 匹配的锁；不匹配返回 `{released:false, reason:"lock_replaced"}`。
- 锁不跨实例共享；不同 `instanceId` 的账本/投影/锁完全隔离。

## 7. 错误码

所有写入口抛 `CommitError`（`LockError`/`QuarantineError` 为其子类），带 `code` 与 `details`：

| code | 触发 |
| --- | --- |
| `invalid_options` / `invalid_id` / `invalid_path` / `invalid_json` / `invalid_kind` / `invalid_object` / `invalid_payload` / `invalid_state` / `invalid_projection` | 参数/路径/投影校验 |
| `hash_mismatch` / `path_mismatch` / `duplicate_object` | 调用方声明与派生不一致 |
| `object_conflict` / `object_read_failed` / `object_write_failed` | 不可变对象冲突或读写失败 |
| `ledger_corrupt` / `ledger_append_failed` / `ledger_rollback_failed` | 账本解析/追加/回滚失败 |
| `projection_failed` | step4 campaign 投影或 state 索引写失败；`details.cause` 为底层错误文本 |
| `projection_mismatch` | `projection.campaign` 与 `projection.state.id` 不一致/投影形状非法 |
| `lock_held` / `lock_contended` / `lock_corrupt` / `lock_unreadable` / `lock_create_failed` | 锁协议 |
| `quarantined` | 实例只读；`details.quarantine` 含 `{code, message, instanceId, at, details}` |
| `writer_not_initialized` / `writer_closed` / `invalid_clock` | 生命周期/时钟 |
| `mkdir_failed` | 目录创建失败 |

## 8. quarantine 行为

进入条件（`init()` 恢复期或 step2 写 blob 时）：

| code | 条件 |
| --- | --- |
| `ledger_chain_invalid` | 账本可逐行解析，但 `verifyChain` 失败（hash/prevHash/seq 不符） |
| `ledger_corrupt` | 账本无法安全解析（非尾部不完整、空行、非对象、行号错误） |
| `ledger_unreadable` | 账本文件存在但不可读 |
| `missing_object` | 账本引用的 revision/result 文件缺失（不检查 blob，blob 可在 step2 检测） |
| `object_hash_mismatch` | 已存在的 blob 内容 sha256 与文件名不符（写 blob 时触发） |
| `ledger_write_failed` | step3 append 失败且无法截断回滚（账本可能半追加，必须人工介入） |

- `init()` 检测到上述条件 → 内存账本置空、`readOnly=true`、写 `quarantine.json`（原子写，含 `version,instanceId,code,reason,at,head,seq,details`）；**不**把 marker 写进账本（坏链不能 append）。
- 只读期间：`commit`/`rebuildProjections` 抛 `QuarantineError`；`getCampaign`/`listCampaigns` 读最后一次成功加载的 state 视图；`head()` 为空、`listEntries()` 为空、`verify()` 返回 `ok:false` 且不因只读抛错。
- 恢复：人工修复账本/对象后重启 writer；`init()` 链校验通过即解除只读，并把 marker 改名为 `quarantine.resolved-<ms>.json` 归档。归档失败只记日志，下次启动重试。

## 9. init 恢复矩阵

| 磁盘状态 | 行为 |
| --- | --- |
| 无账本 | 空账本；按需创建 `state.json`（`head:"", seq:0`） |
| 尾部半行（缺 `\n`，最后一行不可解析） | 截断到最后一个 `\n`+1，记日志；继续启动 |
| 尾部完整但 JSON 损坏 / 空行 | quarantine `ledger_corrupt` |
| 链 hash/seq 不符 | quarantine `ledger_chain_invalid` |
| 引用对象缺失 | quarantine `missing_object` |
| `state.json` 缺失/损坏 | 备份损坏文件，从 ledger 重建索引并原子写回 |
| `state.json` 的 head/seq 过期 | 以 ledger 校正，合并 ledger 中 `payload.projection.state` 的 campaign 摘要 |
| 账本已恢复且存在旧 marker | 归档 marker，解除只读 |
| 上次 step4 失败（同一进程内 `projectionDirty`） | 重启 `init()` 会按 ledger 校正 state；不重启时显式调用 `rebuildProjections()`；writer 不会自动重建 |

## 10. legacy 迁移（`lib/migrations.js`）

```js
import { migrateLegacyState, MIGRATION_DONE, MIGRATION_FAILED } from "./lib/migrations.js";

const result = migrateLegacyState({
  stateDir,
  io,                         // 可选，同 CommitWriter
  now = () => new Date(),     // 可选
  logger = () => {},          // 可选
});
```

返回：

```js
{
  ok,                 // 迁移或已迁移为 true；失败 false
  migrated,           // 本次是否真正搬迁
  alreadyMigrated,    // 目标已完整迁移
  reason,             // 失败原因 / "already_migrated" / "no_legacy"；成功为 null
  instanceDir,        // 目标目录或 null
  head, seq,          // 迁移后目标账本 head/条数
  counts: { entries, campaigns, revisions, results, blobs, models, manuals },
  legacy: { stateDir, ledgerPath, statePath, campaignsDir, blobsDir, modelsPath, manualsDir },
  detail,             // 失败上下文（路径/字段/原因）
}
```

- 实例 id 固定 `default`；目标 `<stateDir>/instances/default`。
- 触发条件（任一旧文件存在）：`ledger.jsonl`、`state.json`、`campaigns/`、`blobs/sha256/`、`models.json`、`manuals/`；都没有 → `no_legacy`，不创建任何目录/标记。
- 顺序：校验旧数据 → 校验/清点目标占用 → 建临时目录 `instances/.migration-<pid>-<hex>` 拷贝 → 原子 rename 到目标 → 复制共享资源 → 写完成标记。
- 旧账本先严格解析（末尾缺换行允许截断到最后一个完整行）并 `verifyChain`；**不修复、不追加**，目标 `ledger.jsonl` 与旧文件逐字节一致，`head` 不变。
- 迁移 state：`version:3`、`instanceId:"default"`、`updatedAt` = 迁移时刻、`head/seq` 取旧账本、`campaigns` 由旧 `campaigns/*.json` 摘要合并旧 `state.json` 中未被文件覆盖的摘要。
- 目标占用判定：目标 `ledger.jsonl` 非空、存在 `quarantine.json`、`campaigns/` 或 `blobs/` 有文件、`leases/` 非空、目标 `state.json.campaigns` 非空 → 拒绝（`destination_not_empty`）；仅空脚手架（`state.json` 空 map、空目录）允许覆盖。
- 删除目标限制：只删除已知空脚手架文件/空目录，其他一律保留。
- 共享资源：`models.json` → `shared/models.json`，`manuals/` → `shared/manuals/`；目标已存在且内容不同 → `shared_conflict`（禁止 last-write-wins）。
- 完成标记 `migrations/legacy-v1.done.json`：`{version,instanceId,head,seq,counts,migratedAt}`；标记存在即返回 `already_migrated`（不再读旧目录）。
- **幂等兜底**：标记丢失/删除但目标内容完整（目标账本文本 === 旧账本文本、state head/seq 与 campaign 数一致、campaign 文件数一致）→ 视为已迁移并补写标记。仅"目标存在任意 state/campaigns"不算已迁移。
- 失败标记 `migrations/legacy-v1.failed.json`：`{version,reason,at,detail}`，每次失败覆盖；不删除旧数据、不留下临时目录。
- 失败原因（fail-closed，完整枚举见 `lib/migrations.js`）：`legacy_ledger_unreadable`、`legacy_ledger_corrupt`、`legacy_chain_invalid`、`legacy_state_corrupt`、`legacy_campaign_corrupt`、`legacy_campaign_id_mismatch`、`legacy_campaigns_unreadable`、`legacy_campaigns_unexpected_file`、`legacy_revision_corrupt`、`legacy_revisions_unreadable`、`legacy_revisions_unexpected_entry`、`legacy_result_corrupt`、`legacy_results_unreadable`、`legacy_results_unexpected_entry`、`legacy_blob_invalid`、`legacy_blob_unreadable`、`legacy_blob_hash_mismatch`、`legacy_manual_unreadable`、`legacy_manuals_invalid`、`legacy_models_corrupt`、`legacy_id_invalid`、`legacy_symlink`、`destination_not_empty`、`destination_rename_failed`、`shared_conflict`、`copy_failed`、`marker_write_failed`、`migration_marker_corrupt`。
- 迁移成功但完成标记写失败 → 返回 `{ok:false, migrated:true, reason:"marker_write_failed"}`；重跑按幂等兜底补标记。

## 11. 接线位置（后续阶段）

- engine 的 `persist`/`saveCampaign` 改为构造一次 `CommitWriter`（启动 `init()`，退出 `close()`），账本 append 与 state/campaign 投影全部走 `commit()`；`ledger.append` 的旧实现只保留给迁移/测试。
- `lib/migrations.js` 在启动前调用一次：`no_legacy`/`already_migrated` 继续；`ok:false && migrated:false` 阻断启动并显示失败原因；`marker_write_failed` 记录后继续（目标已可用）。
- 只读 quarantine 必须在 API 层转成 409/423，且 dashboard 显示 `quarantine.code` 与修复指引。
