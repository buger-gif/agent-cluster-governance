# 引擎存储 v3 契约：双模式存储、revision 与约束生命周期

来源：`dsh-plugin/lib/engine.js`（`ClusterEngine` / `CommitStore`）、`dsh-plugin/lib/commit-writer.js`、`dsh-plugin/lib/migrations.js`、`dsh-plugin/lib/revisions.js`、`dsh-plugin/lib/constraints.js`、`dsh-plugin/lib/actor.js`。
> **历史工具名说明**：本文旧工具/管理面名称只作 engine 存储与历史调用记录；Agent 公开面以 `tool-schemas-v4.md` 为准。新增 `workQueue` 仅存现有 campaign，不建第二套存储；S2 切片未独立验收。

状态：**已接线**。测试：以当前 `tests/` 与门禁输出为准。原说明：`tests/engine-storage.test.js` + 旧 `tests/engine.test.js`、`tests/engine-behavior.test.js` 全绿。
状态：现行存储契约（旧实现记录不再作为当前行为依据）。

## 0. 设计不变量

1. **双模式互斥**：传入 `store` 时 engine 只用调用方的 store（旧 `LedgerStore` 或其它窄接口），不迁移、不重复 `init()`、不建 `instances/`；未传 `store` 时 engine 自建 `<stateDir>/instances/<instanceId>` 与单写者 `CommitWriter`，所有写经 `commit()`。
2. **写前 fail-closed**：quarantine（只读）、迁移失败、未知约束状态一律拒绝写；读接口仍可用。
3. **revision 可复算**：同一计划语义 → 相同 `planRevision`；计划语义、约束 revision、手册集、policy、工作区绑定任一变化 → `executionRevision` 必变。
4. **不可变对象先于投影**：同一次持久化先提交 revision 对象（内容 hash 固定、只写一次），再追加 ledger，最后写 campaign/state 投影；投影失败不回滚已提交的不可变对象与账本。
5. **旧字段保留**：`campaign.constraints` 仍是 `{text, source, scope, at}[]`（旧面板/旧测试按 `.text` 读取）；结构化状态只在 `constraintState`。
6. **人类不可自证**：engine 不把请求体里的 `actor` 当人类凭据；默认 `actorFromBody(null)` → 匿名 agent，只有调用方显式传入已归一化的 actor 才记录（仍由 S4 路由负责人类凭据校验）。

## 1. 双模式接线

| 传入 | 行为 |
| --- | --- |
| `new ClusterEngine(ctx, { store, ... })` | `this.store = store`；`this.writer = store.writer || null`；`this.stateDir = store.dir || null`；`instanceId = store.writer?.instanceId \|\| config.instanceId \|\| "default"`。`init()` 直接调用 `store.init()`，不调用 `migrateLegacyState`，不创建 `instances/`。 |
| `new ClusterEngine(ctx, { runner, config })`（无 store） | `stateDir = resolveStateDir(config)`（`config.stateDir`，否则 `~/.dsh/storages/agent-cluster`）；`instanceId = config.instanceId \|\| AGENT_CLUSTER_INSTANCE_ID \|\| "default"`；`writer = new CommitWriter({stateDir, instanceId, now, logger})`；`store = new CommitStore(writer)`；`store.dir === writer.instanceDir`。 |

- `CommitStore` 是 `CommitWriter` 到 engine 旧窄接口的适配器：`init/head/listEntries/verify/listCampaigns/getCampaign/removeCampaign/saveCampaign/append`。`removeCampaign` 在 v3 退化为 `false`（账本事实链保留，不物理删除）。
- `overridesDir()`：writer 模式返回 `<stateDir>/shared`（迁移把 `models.json`/`manuals/` 放在共享区）；注入 store 模式返回 `store.dir`。`loadModelOverrides`/`saveModelOverrides` 都走它。
- `now`：构造参数 `config.now` 可注入（返回 `Date`）；engine 统一用 `this.isoNow()`，测试固定时钟，不真等待。

## 2. `init()` 与 quarantine

`init()` 顺序：

1. `store.init()`（writer 模式即 `CommitWriter.init()`：建目录 → 取锁 → 载入/校验账本 → 校正投影）。
2. `manuals?.init?.()`。
3. `loadModelOverrides(this.overridesDir())`。
4. 迁移：writer 模式先 `migrateLegacyState({stateDir})`。**继续启动**的 reason 白名单：`already_migrated`、`no_legacy`、`state_dir_missing`、`marker_write_failed`（仅记日志）；其它 `ok:false && migrated:false`（如 `legacy_state_corrupt`）抛 `code="migration_blocked"`、`status=409`，不进入可写状态。
5. 重启恢复：`running`/`listening` 节点置 `blocked`（`reason` 提示执行进程已丢失），`persist("campaign.reconciled")`。
6. 保留期清理：终态 campaign 超过 `retentionDays`（默认 30）走 `removeCampaign`（writer 模式 no-op）。
7. `refreshCatalog()`。

quarantine：

- `CommitWriter.init()` 在账本损坏时进入只读（`readOnly=true`），不抛错；engine 把 `writer.status().quarantine` 映射为 `this.quarantined/this.readOnly/this.quarantine`。
- 写入口统一 `ensureWritable(action)`：quarantined 时抛 `QuarantineError`（`code="quarantined"`，`status=423`，`details.quarantine`）。
- `startCampaign` 在 quarantine 时返回 `{ok:false, errors:["实例处于只读 quarantine（<code>）…"]}`，不创建 planner 会话。
- 读接口（`get/list/summary/ledger`）不受影响。

## 3. `startCampaign` 顺序与 preflight

1. `refreshCatalog()`；catalog 为空 → `{ok:false, errors:["模型目录为空…"]}`。
2. 归一 `source = request.source || {kind:"human", origin:"panel", trust:"unverified"}`；quarantine 早退。
3. **preflight 先于 planner 会话**：`preflightRequest(specInput, {policy: this.config.policy})`，其中 `specInput` 补 `units/independentUnits`（与 `buildPlan` 的显式规格一致；`plan.units` 缺省时由 `units` 字段派生）。失败 → `blockedCampaign`：`status="blocked"`、`blockedReason=errors[0]`、`persist("campaign.blocked", {objective, errors, preflight:true})`；**不调用 `runner.execute`，不建任何节点会话**。
4. `decompose`（planner 会话，45s 超时，`[PLANNER]` 前缀）→ `buildPlan`。
5. `campaign.actor = resolveActor(options.actor, source)`（`normalizeActor` 失败即 422 透传）；回填 `campaign.plan.integrate/verifyPrompt`（供 planRevision 复算）。
6. `applyManuals`（手动角色手册 + hash）、`applyInitialConstraints`（计划期 `constraints` 物化为 `constraintState`）、`refreshRevisions`。
7. `persist("campaign.planned"|"campaign.blocked", …)`；`built.ok` 时 `schedule(campaign)`。

## 4. campaign 新增字段

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `planRevision` | `pr_[0-9a-f]{16}` | 计划语义 revision（units id/title/prompt/deps/writeScope/risk/reversible/capabilities + integrate/verifyPrompt + topology + policyVersion + manualSetHash + workspaceBindingsHash）。 |
| `executionRevision` | `er_[0-9a-f]{16}` | 执行 revision（planRevision + constraintRevision + manualSetHash + policyHash + workspaceBindingsHash）。 |
| `constraintRevision` | `cr_[0-9a-f]{16}` | 当前 active 约束集 revision；与 `constraintState.revision` 同值。 |
| `constraintState` | `{revision, hash, active[], history[], materializedAt, materializedBy}` | `hash = activeHash(active)`；`active` 只含 `status="active"` 的公开投影；`history` 最多 50 条。 |
| `revisions` | `{plan:{revision,hash,parts}, execution:{revision,hash,parts}}` | `parts` 是 hash 输入快照，便于复算/排障。 |
| `workspaceBindings` | `{workspace, paths[]}` | 工作区绑定：workspace 根 + 各 unit `writeScope`，去重排序。 |
| `manualSetHash` / `policyHash` / `workspaceBindingsHash` | 64 hex | 各组成部分的稳定 hash。 |
| `revisionCommitted` | `er_*` | 已提交的 revision 对象 id；同一 id 只提交一次（避免 `object_conflict`）。 |
| `constraints` | `{text, source, scope, at}[]` | 旧字段兼容；由 `constraintState.active` 同步。 |

## 5. 不可变 revision 对象

`CommitStore.saveCampaign(campaign, kind, payload)`：

1. `executionRevision = executionRevisionIdOf(campaign)`；若 `executionRevision && campaign.revisionCommitted !== executionRevision`，构造 revision 对象并标记 `revisionCommitted`。
2. `writer.commit({campaignId, kind, payload, objects:[{kind:"revision", executionRevision, content}], projection:{campaign, state:campaignSummary(campaign)}})`。
3. 提交成功后回写 `campaign.updatedAt = committedAt` 与 `campaign.ledger = {head, seq, commitId}`。

revision 对象路径：`<instanceDir>/campaigns/<campaignId>/revisions/<executionRevision>.json`（`writer.getRevision` 读取）。
内容（只含计划单元，集成/验收/审计节点属编排派生物，不进入计划 revision）：

```json
{
  "planRevision": "pr_…", "executionRevision": "er_…", "constraintRevision": "cr_…",
  "taskSpec": {}, "policy": {}, "workspaceBindings": {"workspace": "/tmp/x", "paths": ["src/a.js"]},
  "units": [{"id":"u1","title":"…","prompt":"…","dependsOn":[],"writeScope":"src/a.js",
             "risk":null,"reversible":null,"capabilities":[]}],
  "at": "2026-12-14T00:00:00.000Z"
}
```

`append(kind, campaignId, payload)` 只记一笔账本事件（`objects: []`、无投影），用于 `manual.attached` 等旁路事实。

## 6. 约束生命周期（`addConstraints`）

两种输入并存：

```js
// legacy（旧面板/旧测试）
await engine.addConstraints(campaignId, ["统一用中文口径"], { note, source, actor });
// → {ok, campaign, added: string[], delivered, deliveries, effective, active, invalidations, revision, constraintRevision}

// 结构化
await engine.addConstraints(campaignId, {
  baseRevision: "cr_…",            // 可选：与当前不一致 → 409 base_revision_mismatch
  expectedActiveHash: "…64hex",    // 可选：与 activeHash(baseActive) 不一致 → 409 stale_revision
  actor,                            // 可选：已归一化 actor
  operations: [{operationId, baseRevision, action: "add"|"supersede"|"withdraw", targetId, constraint, expectedActiveHash}],
});
```

流程：

1. `getCampaign`；不存在 → `{ok:false,error:"campaign not found"}`；终态：legacy 字符串入参（以及任何非 `completed` 终态）→ `{ok:false,error:"campaign is completed"|"campaign is cancelled"}`；`completed` 仅当输入是结构化 `operations` 且每条 `constraint.timing.onChange` 都显式属于 `{none,reverify,retry,reapprove}` 时放行（这样可对已完成节点执行失效/重开），缺 `onChange` 或不在集合内仍按旧契约拒绝；`ensureWritable`。
2. `baseActive = constraintState.active`（缺失时由旧 `campaign.constraints` 归一）；`baseRevision = constraintState.revision || constraintRevision || constraintRevisionOf([])`。
3. legacy 输入：`legacyConstraintsToOperations(texts, …)` → 按现有 active 文本去重 → 全被去重时保持旧契约 `{ok:false,error:"constraints required"}`；每条 op 补 `baseRevision`。
4. 结构化输入：`baseRevision` 冲突抛 `ConstraintError`（`code="base_revision_mismatch"`、`status=409`）；op 缺省注入 `actor/baseRevision`。
5. `materializeConstraints(baseRevision, operations, {baseActive, expectedActiveHash, now})`——`expectedActiveHash` 冲突抛 `stale_revision`（409）；key 冲突 `key_conflict`、目标不在 active `target_not_active`、supersede 换 key `key_mismatch` 等均 409 透传。
6. 写回 `constraintState`（含 history +50 截断）、`constraintRevision`；`campaign.constraints = active.map(({text, source, scope, createdAt}))`。
7. `projectConstraints`：每个节点 `node.constraints = 冻结快照(scope 命中的 active 公开投影)`（JSON 投影后仍是纯数组；`Object.freeze` 仅在内存态）。
8. `refreshRevisions`：约束 revision 变化 → `executionRevision` 变，`planRevision` 不变。
9. `delivered`：只对本批次约束 `scope` 命中的 `status="running"` 节点投递，按 `timing.from` 分流：
   - `immediate` 且任一命中约束 `blocking=true` → **不 steer**，节点 `delivery="safety-pause"`，并登记 `campaign.pendingSafetyPause = {state:"pending", revision, operationIds, nodeIds, constraintIds, at}`（安全点见 §6.1）；
   - `nextNode` → 不 steer，只写 `deliveryState`，等回合边界再读；
   - 其余（`nextTurn` / `immediate` 非 blocking；legacy 字符串入参把缺省 `nextNode` 当 `nextTurn`，保留旧 steer 契约）→ `runner.steerNode(sessionId, text)`，文本 `[软约束补充 <at>] … - C<序号> <text>`；无 `sessionId` 记 `delivery:"failed"`、`deliveryFailed:true`、`error:"node session missing"`，不抛。
   每个被命中节点写 `node.deliveryState = {revision, delivery, deliveryFailed, error, deliveryId, operationIds, addenda:[{deliveryId, constraintRevision, revision, operationIds, constraintIds, acknowledged:false, at}], at}`；投递结果同时进 `delivered[{nodeId, delivery, deliveryFailed, deliveryId}]` 与账本。
10. `invalidations`：本批次新增/替换出来的 active 约束（id 不在 `baseActive`）按 `timing.onChange` 登记，**`none/reverify/retry/reapprove` 四种取值都登记**：
    - `none`：只对 `completed` 且 scope 命中的节点登记，不改变节点；
    - `reverify`/`retry`/`reapprove`：节点集由 `affectedNodeIds(constraint, timing, nodes)`（`completed` + scope 命中）给出。
    每条完整记录 `{constraintId, nodeId, invalidation: invalidationFor(onChange,"completed"), revision, at}` 追加进 `campaign.invalidations[]`（`slice(-50)` 有界）；返回体 `invalidations` 仍保持旧紧凑投影 `{constraintId,nodeId,invalidation}`（兼容既有面板/断言）。
    登记后立即执行失效动作（见 §6.2）：`reverify` 重开 verify/audit，`retry` 把生产节点回 `pending`，`reapprove` 走 `ensurePendingRequest(..., "constraint_reapprove:<id>")` 进 `awaiting-human` 挂 `campaign.launch` 待批、**不自动执行**；`none` 只登记。
11. `completed` campaign 因 `reverify/retry` 产生 `pending` 节点时置回 `planned`；本批次含 `retry|reverify` 时 `schedule()` 重入驱动（`reapprove` 只挂审批，不调度执行）。
12. `persist("campaign.constraint", {constraints, delivered, invalidations, revision, note})`，其中 `invalidations` 为完整记录。

### 6.1 安全点（`pendingSafetyPause`）

`immediate + blocking` 的约束不打断在跑节点，只落 `campaign.pendingSafetyPause`。`step()` 入口在 `pendingSafetyPause.state === "pending"` 且没有任何 `running` 节点时，把状态置 `applied`（写 `appliedAt`）、campaign 置 `paused`，并 `persist("campaign.safety-pause", {revision, operationIds, nodeIds, constraintIds, appliedAt})`，返回 `false` 停止派发；`runOne` 在安全点未应用前不调用 `finalize`，保证不会跳过暂停。人工 `resume()` 后记录保留，不会重复暂停。

### 6.2 失效动作

- `reverify`：目标 verify/audit 回 `pending`，旧 `attempts/resultHash/result` 存入 `previousAttempt`，`retryHistory` 保留旧 `result` 与 `verification`，`invalidateDownstreamNodes` 把下游重开；`units` 对应项在重验期间标 `stale`（旧验收结论保留在 `lastAcceptance`），重新验收通过后才重写。
- `retry`：生产 unit/cell 回 `pending`，旧 `attempts/result` 存入 `previousAttempt` 与 `retryHistory`，`resetUnitForRerun` 清 `verified/validated/acceptedAt/producerEnded/evidenceComplete`，`invalidateDownstreamNodes` 传播下游。
- `reapprove`：只挂审批，不重开节点、不执行任何节点。

### 6.3 产物新鲜度

前提：注入 `runtimeConfig.artifactHash`（生产 `createRuntime` 恒注入 `hashWorkspaceArtifact`，见 `lib/index.js`）。未注入时以下行为不生效，保持旧契约。

1. **按需重算，不认缓存**：`applyVerification` 在把 unit 写成 `accepted` 之前、`finalize` 在收口之前，对 producer 节点 `artifactManifest.artifacts` 逐个调用 `currentArtifactState` 重算当前 hash（`artifact.expired=true` → `contentExpired`；读不到/抛错 → `missing`）。**不得用 producer 完成时缓存的 `artifact.status` 代替重算**；`currentArtifactStatus` 只是同一状态判定的薄封装。
2. **verify 失效**：任一产物状态不是 `available` → 该 unit 不写 accepted，`status="rejected"`、`verified=false`，并写 `unit.artifactStatus`（`{path: status}`）、`unit.artifactStale=true`、`artifactStaleAt`、`stale=true`、`staleReason`；reason 含 `产物已变化：<path> (<status>)`；campaign `blocked`。
3. **finalize 失效**：对 `accepted` 或 `verified` 的 unit 复核；变化/缺失 → unit 回 `status="stale"`，清 `verified/validated/acceptedAt`，写同样的 artifact 失效字段；campaign `blocked`、`blockedReason` 含 `验收后产物变化：…`，并落 `campaign.artifactFreshness={checkedAt, problems[{unitId,path,status,hash}]}`；**不得写 `completedAt`/`campaign.completed`**。有 `artifactHash` 时 `finalize` 返回 Promise（调用方必须 await）；无注入仍同步返回。
4. **账本**：每条失效产物追加 `result.artifact.changed`，payload **只含** `{unitId, path, status, hash}`（`hash` 为重算出的当前实际 hash；不带文件正文）；随后 `campaign.blocked` 记录 `{reason, artifactChanged}`。
5. **恢复**：`reverify`/`retry` 重跑后重新通过 `applyVerification` 时清 `unit.stale/staleReason`（历史失效留在账本事件）。finalize 打回的 `stale` unit 不会被自动改回 `accepted`：producer 节点已 completed 不能原地 retry，`reverify` 只接受 `accepted` 单元，需人工决定重跑或新建 campaign。
6. **旧快照**：producer 无 `artifactManifest` 或未注入 `artifactHash` 时零行为变化。

错误码：

| code | status | 场景 |
| --- | --- | --- |
| `base_revision_mismatch` | 409 | `input.baseRevision` 与当前 revision 不一致 |
| `stale_revision` | 409 | `expectedActiveHash` 与 `activeHash(baseActive)` 不一致 |
| `key_conflict` / `duplicate_constraint_id` / `target_not_active` / `key_mismatch` | 409 | materialize 结构性冲突 |
| `quarantined` | 423 | 只读 quarantine 下的写 |
| 其它 `invalid_*` | 422 | 输入形状/枚举非法 |

## 7. 提示词（`promptFor`）

- 无 active 约束：调用 `nodePrompt({campaign, node, deps, manualText, standingRules: this.standingRulesItemsForPrompt()})`（可选覆盖仅在自定义时传入，否则 undefined 走内置默认）；输出由 `nodePrompt` 决定（最前无条件含常驻红线；红线之后、阶段任务之前注入 `valuesCoreBlock()` 全员共同行为准则基线，见 `manuals-v3.md`；不再与旧 v2 逐字一致）。
- 有 active 约束：只注入 `scopeMatches(constraint.scope, node)` 的约束，每条渲染为 `[<id>] <text>`（source 取 `constraint.source.kind || "human"`）；不再依赖会随顺序漂移的 `C1/C2` 序号。
- 节点执行（`runOne`）与 planner 验证提示词都走 `promptFor`。

## 8. 测试映射（`tests/engine-storage.test.js`）

| # | 用例 | 断言要点 |
| --- | --- | --- |
| 1 | 未注入 store | `writer instanceof CommitWriter`、`instanceDir=<dir>/instances/default`、无迁移 marker、`overridesDir=<dir>/shared` |
| 2 | 注入 store | 不建 `instances/`、不建 `migrations/`、revision/约束状态仍写 |
| 3 | writer 提交顺序 | revision 对象只 1 个、路径正确、投影可读、`verify().ok` |
| 4 | 重启恢复 | 第二实例读回同 `planRevision`/`status` |
| 5 | legacy 迁移 | `legacy-v1.done.json` + `list()` 含旧 campaign |
| 6 | 迁移失败 | `init()` rejects `migration_blocked` + `legacy-v1.failed.json` |
| 7 | quarantine | 读可用、`ensureWritable` 抛 423、`startCampaign` 拒写且无 runner 调用 |
| 8 | preflight | 空 objective/非法 stage → blocked、无 planner 会话、账本 `preflight:true` |
| 9 | planRevision | 同计划同 revision、writeScope 变则 plan/execution 都变 |
| 10 | 计划期约束 | active/hash/节点投影/旧字段/prompt 带 id |
| 11 | legacy addConstraints | `added`/`delivered`/steer 文本/账本 payload/prompt |
| 12 | 结构化 scope | 只投影命中节点、提示词按节点注入 |
| 13 | 409 透传 | `base_revision_mismatch`/`stale_revision` 且状态不变 |
| 14 | completed 失效 | `timing.onChange=retry` → 返回体紧凑 `invalidations[{constraintId,nodeId,invalidation}]`；`campaign.invalidations[]` 完整记录 `{constraintId,nodeId,invalidation,revision,at}`；running 仍按 scope 投递 |
| 15 | executionRevision | 约束变更推高 executionRevision、planRevision 不变、`revisions.execution.parts` 同步 |
| 16 | 批量归一 | add/supersede/withdraw → active 集稳定、`added` 只含 add/supersede |
| 17 | 约束生命周期（`tests/engine-constraint-lifecycle.test.js`，23 例） | 投递矩阵/安全点、none/reverify/retry/reapprove、strict 按 unit 的必需检查与 addenda 回执 |
| 18 | 产物新鲜度（`tests/engine-artifact-freshness.test.js`，9 例） | verify/finalize 重算真文件 hash、changed/missing/多产物、账本 payload 字段、reverify 清 stale、无注入同步旧契约 |

## 补充：新模块、持久化与投影边界

- **模块**：`lib/state-view.js`、`lib/budget.js`（纯函数，无 I/O）、`lib/presets.js`、`lib/runtime-info.js`（只读/纯函数；`inspectSkill` 只读安装副本与 marker，不写文件/不刷新）；`scripts/probe_w68_team.mjs` 是隔离探针（`mkdtemp` 临时 `DSH_HOME`，不读主 profile，不属于默认单测）。无新第三方依赖。
- **持久化（additive，无新状态文件）**：campaign 文档追加 `schemaVersion/blockSeq/blocked/blockedHistory`、`node.attempt/retryHistory`、`producerAttemptId`、`report.softAck/softAckAt/ackChannel`、`archived{at,by,reason}`、`dutyReopenEpoch`、`budget{…}`、`receipts{version:1,byId,totals,paths,expectations,unidentified,coverage,updatedAt}`；duty 持久文件落 `version:2`（旧 v1 读兼容、写时升 v2、未知版本 fail-closed）；账本追加事件 kind 见 `ledger-events.md`。旧快照读时归一/缺省，不批量迁移。
- **重放/重启**：启动按账本 `usage.receipt` 与 `campaign.budget.*` 按序恢复收据投影、warning 基线、软超限与墙钟硬上限，不依赖内存 seen set、不重复触发；`restartSettle` 活跃段只结算到最后持久 `lastObservedAt`，空窗 `unobservedGapMs` 不计 active（账本 `campaign.budget.restart_settled`）；迟到收据在终态只记账不复活。
- **只读派生不改落盘形状**：`deliveryGate`、`acceptance` 新字段（`verificationMode/independent/verifyPending/verifyPendingIds`）、`/api/state.duty.closed` 均为读时派生/只读投影，不写回 campaign/duty 状态文件；`campaign.verification.mode` 沿用计划落盘值，旧快照缺省归一 `legacy` 不批量迁移。`/api/campaign`、`nodeView`、`/api/state` 行从完整快照派生；`blockedHistory`/`retryHistory` 摘要≤20，`closed` 摘要≤50 且 `payload:null`。
- **归属缓存**：`session/event` child→parent 映射与早到 pending start 仅存在于 runner/TeamRegistry 进程内内存，end/finalize 清理，不持久化；探针只读持久 header/catalog/真实 usage；验证证据脱敏、不入库。
- **验证**：测试与门禁以 `bash dsh-plugin/scripts/gate.sh --quick` 当前输出为准；真实宿主/真机走查等未验证项不得写成已通过。
