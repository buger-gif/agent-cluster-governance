# Engine 收口 / 归档 / 重试 / 重新验收契约 v3

> **公开面说明**：本文旧 `cluster_export`/重试等工具名只作 engine 方法或旧调用记录，已退出公开面；Agent 公开面只有 `cluster_task`/`cluster_team`/`cluster_user_action`/`cluster_peers`/`cluster_peer_send`（`tool-schemas-v4.md`）。

来源：`dsh-plugin/lib/engine.js`（实现）、`dsh-plugin/tests/engine-finalize.test.js`（30 例）。
依据：spec 0003 §7 P0-4（可移植归档）、P0-5（usage 未知≠0）、P1-1（重试/重新验收新 attempt）、P1-10（dispose 幂等）、P1-12（完成态不可逆）。
状态：v3 engine 单元 B8 冻结（2026-12-14）。本文件描述 engine 层已实现行为；上层入口（历史工具名已退出公开面）只按方法存在性分派，方法存在即走真实分支，不在本文件范围。
测试基线：`cd dsh-plugin && node --test tests/engine-finalize.test.js` = 30/30；全量 627/627。

## 0. 设计不变量

1. **收口单一入口**：`finalize(campaign)` 是唯一把 campaign 从活动态推入终态/监听态的函数；`runOne` 在最后一个节点完成后调用它，`schedule` 在不剩可跑节点时也会调用。节点级等待只挂起等待闭包（`awaiting-human`/`deferred` 及其下游），等待闭包外仍有可推进分支时 `finalize` 不提交收口、直接返回 `{ok:true,status,waiting:true,awaitingReason}`；只有独立分支已完成/受阻、仅剩等待分支时才收口。重复调用幂等（已终态直接 `{ok:true, already:true}`）。
2. **终态不可逆**：`completed` / `cancelled` 只能由 `finalize` 成功路径写入；`retryNode` / `reverifyNode` / 普通迁移表都不允许把 completed/cancelled 拉回活动态。恢复动作必须显式、可审计、留旧 attempt。
3. **真实分母**：scorecard 的 `acceptedUnits/totalUnits` 直接来自 `campaign.units`；缺 usage 收据记 `known:false`，不填 0；`tokens` 只汇总已知数（节点 tokens + planner 已知 token）。
4. **归档 fail-closed**：导出前校验账本 hash 链、envelope 与 campaign 绑定、完成节点 result hash、产物清单；任何不完整一律 409，不写半份归档。
5. **默认脱敏**：manifest 默认不导出可移植原文（`text/raw/content/prompt/answer/verifyPrompt/...`）、任何密钥字段、绝对路径（workspace 根内改写相对路径，根外 `[redacted-path]`）；`includeContent:true` 才写正文文件，且每份正文重新算 hash。
6. **归档位置显式**：`targetDir` 必须是绝对路径；目录必须不存在或为空，避免覆盖/混入旧文件。

## 1. `finalize(campaign)`

```js
const result = engine.finalize(campaign);
// 或 engine.finalize(campaignId)（兼容传 id）
```

### 1.1 幂等/早退

| 传入状态 | 返回 |
| --- | --- |
| `completed` / `blocked` / `cancelled` / `paused` | `{ok:true, already:true, status, finalizedAt}`，不改变状态 |
| `listening` | `{ok:true, already:true, status:"listening", finalizedAt, eventsAccepted}` |
| 其它活动态 | 进入下方判定 |

传 campaignId 且不存在：`{ok:false, code:"campaign_not_found"}`。

存在等待闭包种子（`awaiting-human`/`deferred`）且闭包外仍有 `pending/running/queued` 分支时，`finalize` 在主动作前早退返回 `waiting:true`，不写 scorecard、不写终态账本、不取消独立兄弟节点；`evaluateFinalize` 同样不会在独立分支存在时给出 `awaiting-human`。

### 1.2 判定顺序（第一个命中即返回）

1. **awaiting-human**：存在 `node.status==="awaiting-human"` 且等待闭包外没有可推进的 `pending/running/queued` 分支 → campaign `awaiting-human`，`awaitingReason` 列出节点；不写 scorecard。
2. **deferred**：mission 不成立、无 failed、且有 deferred 节点 → campaign `deferred`，`deferredUnits` 为 deferred unit 节点 id；发一条 `decision` 汇报；不写 scorecard。
3. **blocked**：mission 不成立或存在 failed 节点 → campaign `blocked`；`blockedReason` 为“节点失败：…”或“MissionComplete 不成立，缺：…”；写 `campaign.blocked`。
4. **listening**（continuous）：`taskSpec.duration==="continuous"` → campaign `listening`，`eventsAccepted` 默认 0，`finalizedAt`+`finalized{at,status,executionRevision,residuals}`，写 `campaign.listening`。**不要求 eventsAccepted>0**。
5. **completed**：mission 成立 → 清残留（见 1.3）→ `status:"completed"`、`completedAt/finalizedAt`、`mission`、`scorecard`、`finalized{...}`，写 `campaign.completed`（payload 含 scorecard、tokens、finalizedAt、residuals 数）。

### 1.3 残留节点清零（success 分支）

- `running` → `failed`，`error="finalize：节点仍在运行，已终止"`，`finalized{at,from:"running",to:"failed"}`；
- `pending` → `cancelled`，`cancelledReason="finalize：未执行的节点随收口取消"`，`finalized{at,from:"pending",to:"cancelled"}`；
- 有残留时 campaign 写 `finalizedResiduals=[{nodeId,from,to}]`，返回值也带 `residuals`。

### 1.4 返回形状

```json
{ "ok": true, "status": "completed", "finalizedAt": "ISO", "residuals": [] }
```

## 2. `scorecard(campaign)`

写入 `campaign.scorecard`，并随 `campaign.completed` 账本事件落盘。字段（schemaVersion 2）：

```json
{
  "schemaVersion": 2,
  "acceptedUnits": 1,
  "totalUnits": 1,
  "tokens": { "input": 40, "output": 20 },
  "tokensPerAcceptedUnit": 60,
  "nodes": 2,
  "attempts": 2,
  "retries": 0,
  "humanInterventions": 1,
  "humanInterventionRefs": ["req-1"],
  "selfDecided": 0,
  "tokensKnown": true,
    "planner": { "input": 10, "output": 5, "known": true, "unknown": false, "entries": 1 },
  "usage": {
    "version": 1,
    "stages": {
      "planner": { "input": 10, "output": 5, "known": true, "unknown": false, "entries": 1 },
      "unit":    { "input": 30, "output": 10, "known": true, "unknown": false, "entries": 3 },
      "verify":  { "input": 0,  "output": 5,  "known": true, "unknown": false, "entries": 1 },
      "report":  { "input": null, "output": null, "known": false, "unknown": false, "entries": 0 }
    },
    "totals": { "input": 40, "output": 20, "known": true, "unknown": false, "entries": 5 },
    "entries": 5,
    "recordedAt": "ISO"
  },
  "durationMs": 1234
}
```

- `tokens`：所有节点 `node.tokens` 之和 + planner 已知 token；缺收据不补 0。
- `tokensKnown`：`usage.totals.known`（所有阶段都已知才 true）。
- `usage.entries`：本 campaign 记下的 usage 条目数（`campaign.usage.entries` 数组长度）；每个 stage 也有自己的 `entries` 计数（无条目时 0，`unknown` 仅在“存在条目但缺收据”时为 true）。
- `humanInterventions`：按 `requestId` 去重后的“请求+授予”人类干预数；`selfDecided` 不计入。
- `durationMs`：`startedAt` 存在时 = `completedAt - startedAt`。

## 3. `exportCampaign(campaignId, { targetDir, includeContent, actor })`

上层导出入口（历史工具名 `cluster_export` 已退出公开面；当前由面板/路由 `POST /api/export` 调用）已负责“目录在工作区内”等前置校验，engine 再做自己的 fail-closed 校验。

### 3.1 前置校验（顺序即错误优先级）

| 条件 | code | status |
| --- | --- | --- |
| engine 已 dispose | `engine_disposed` | 423 |
| campaign 不存在 | `campaign_not_found` | 404 |
| `targetDir/dir` 缺失/非字符串 | `target_dir_required` | 422 |
| `targetDir` 非绝对路径 | `target_dir_must_be_absolute` | 422 |
| actor 非法 | actor 错误码（`invalid_actor*`） | 401 |
| 账本 `store.verify()` 不 ok | `export_incomplete`（stage=ledger） | 409 |
| completed 节点缺 result / hash 非法 | `export_incomplete`（stage=result） | 409 |
| envelope 缺失/结构非法/与 campaign 不符 | `export_incomplete`（stage=envelope） | 409 |
| 产物路径非法 / hash 非法 | `export_incomplete`（stage=artifact） | 409 |
| 目录存在且非空 | `export_dir_not_empty` | 409 |
| 正文读不到 / hash 或字节不符 | `export_incomplete`（stage=content） | 409 |
| 写盘失败 | `export_write_failed` | 500 |

错误返回统一为 `{ok:false, code, status, error, details}`；成功返回 `{ok:true, dir, path, targetDir, manifestPath, counts, head, files, includeContent, manifestHash}`。

### 3.2 目录布局

```
<targetDir>/manifest.json          # 必需，UTF-8，JSON + 末尾换行
<targetDir>/files/<sha256>.txt     # 仅 includeContent:true 且脚本可读取正文时
```

`counts.files = 正文文件数 + 1（manifest）`；`counts.bytes` 为 manifest 字节 + 正文文件字节总和；`counts.objects = envelopes.length + artifacts.length`。

### 3.3 `manifest.json` 结构（version 1）

```json
{
  "version": 1,
  "kind": "campaign-export",
  "exportedAt": "ISO",
  "campaign": {
    "id": "c-...",
    "objective": "...",
    "status": "completed",
    "stage": "S1",
    "topology": "single|chain|fanout",
    "createdAt": "ISO",
    "updatedAt": "ISO",
    "completedAt": "ISO",
    "finalizedAt": "ISO",
    "blockedReason": null,
    "awaitingReason": null,
    "cancelReason": null,
    "mission": { "ok": true, "missing": [] },
    "taskSpec": { "...": "policy 输入，脱敏" },
    "policy": { "...": "生效策略，脱敏" },
    "units": { "total": 1, "accepted": 1 }
  },
  "revisions": {
    "plan": { "revision": "pr_hex", "hash": null, "parts": null },
    "execution": {
      "revision": "er_hex", "hash": null,
      "parts": { "planRevision": "pr_hex", "constraintRevision": "cr_hex",
                 "manualSetHash": "mh_hex", "policyHash": "pol_hex",
                 "workspaceBindingsHash": "wb_hex" }
    },
    "manualSetHash": "mh_hex", "policyHash": "pol_hex", "workspaceBindingsHash": "wb_hex"
  },
  "plan": {
    "units": [
      { "id": "u1", "title": "...", "dependsOn": [], "writeScope": null, "risk": "r1",
        "reversible": true, "capabilities": [], "status": "completed", "attempts": 1 }
    ],
    "integrate": null,
    "verifyPrompt": "[redacted-content] 或原文",
    "topology": "single"
  },
  "envelopes": [
    { "nodeId": "u1", "attemptId": "a0001",
      "envelope": { "version": 1, "campaignId": "c-...", "nodeId": "u1",
        "attemptId": "a0001", "executionRevision": "hex",
        "summary": "...", "textBlob": { "hash": "64hex", "bytes": 12 },
        "artifacts": [], "actualModel": { "provider": "...", "model": "..." } } }
  ],
  "artifacts": [
    { "nodeId": "u1", "artifactId": "a-1", "workspaceId": "ws-1",
      "path": "out/report.md", "hash": "64hex", "bytes": 120, "status": "available" }
  ],
  "nodes": [
    { "id": "u1", "kind": "unit", "status": "completed", "attempts": 1,
      "attemptId": "a0001", "executionRevision": "hex", "canary": null,
      "verification": { "...": "验收结论" }, "audit": null,
      "rejectedArtifacts": [],
      "result": { "status": "completed", "summary": "...", "hash": "64hex",
                  "stopReason": null, "structured": null } }
  ],
  "ledger": {
    "fromSeq": 1, "toSeq": 12, "count": 12,
    "head": { "seq": 12, "hash": "64hex", "chainHead": "64hex" },
    "verified": true,
    "proof": { "algorithm": "sha256", "length": 12, "head": "64hex" },
    "entries": [
      { "seq": 1, "at": "ISO", "kind": "campaign.created", "campaignId": "c-...",
        "hash": "64hex", "prevHash": null, "payload": { "...": "脱敏" } }
    ]
  },
  "content": { "included": false, "files": [] },
  "source": { "engine": "agent-cluster-governance", "instanceId": "default" }
}
```

字段语义：

- `campaign` 是投影层概要，不含完整 nodes/units 数组；完整节点在 `nodes`，完整计划在 `plan`。
- `revisions`：有 `campaign.revisions` 直接导出；没有时 engine 尝试 `refreshRevisions` 现场复算；复算失败则导出 `{}`（不伪造 revision）。`plan/execution.parts` 给出可复算的分项 hash。
- `envelopes`：只导出 `publicEnvelope`（已去掉内部字段）并再次脱敏；`textBlob` 保留 hash/bytes，正文不在 manifest。
- `artifacts`：仅 `available` 等已对账清单；`path` 必须是 workspace 内相对路径；`workspaceId` 为标识而非绝对路径。
- `nodes[].result.structured` 仅在 `includeContent:true` 时导出；默认 null。
- `ledger.entries` 为**本 campaign 的账本片段**，每条保留 seq/at/kind/campaignId/hash/prevHash/payload；`ledger.head.chainHead` 是本实例全局链头 hash（字符串），可用 `verifyChain` 复核。
- `content.files` 每项 `{nodeId, attemptId, hash, bytes, file}`，`file` 形如 `files/<hash>.txt`。
- 所有字符串值中的绝对路径已改写为相对路径或 `[redacted-path]`；密钥键（token/secret/credential/password/apiKey/authorization/cookie/session）整键剔除；默认 `includeContent:false` 时可移植原文键替换为 `[redacted-content]`。

### 3.4 归档副作用

写入成功后追加账本 `export.completed`，payload：

```json
{ "dirHash": "sha256(绝对目录字符串)", "manifestHash": "sha256(manifest 文本)",
  "counts": { "files": 2, "bytes": 345, "objects": 2, "artifacts": 0,
              "envelopes": 2, "ledgerEntries": 12 },
  "includeContent": true, "ledgerHead": "64hex", "ledgerSeq": 12,
  "actor": "owner:panel" }
```

`dirHash` 是目录字符串的 hash（用于审计“导出到了哪”，不重复写绝对路径）。

## 4. `retryNode(campaignId, nodeId, { actor })`

### 4.1 允许条件（全部满足）

- engine 未 dispose、campaign 存在且状态不是 `completed`/`cancelled`；
- 目标节点存在，`kind` 为 `unit`/`cell`（verify/audit/integrate 不允许原地重试）；
- 节点状态 ∈ `failed | pending | cancelled | deferred`；`running` 拒绝（避免双写）、`awaiting-human` 拒绝（先回答）、`completed` 拒绝（不破坏可审计结论）；
- actor（可选）通过 `normalizeActor`：形如 `{principalId:"owner:panel", kind:"human", origin:"panel", trust:"verified"}`；非法 actor 返回 401 且状态不变。

### 4.2 效果

1. 节点 `retryHistory` 追加 `{status, attempts, attemptId, executionRevision, resultHash, error, at, requestedAt, actor}`（最多保留 20 条）；
2. `status="pending"`、`previousStatus=旧状态`、`retryPending=true`、`attempts=0`、`attemptId=null`、`executionRevision` 清空、`error/verification` 清空、`result` 清空；
3. 下游所有 `completed` 的 verify/audit 置 `pending`，`retryPending=true`，`attempts=0`，旧摘要保留在 `retryHistory`；这些节点若属于 unit 验收记录，对应 `campaign.units[].status` 重置 `pending`（旧验收信息存 `previous.lastAcceptance`）；
4. campaign：`status` 从 `blocked` 改 `planned`，清 `blockedReason`；paused 保持 paused；`refreshRevisions` 重算 executionRevision；写 `node.retried`（含 previousStatus、attempts=0、executionRevision、actor、historyHash、invalidated）；
5. 非 paused 时立即 `schedule(campaign)` 重跑（返回 promise，不阻塞调用方）；返回 `{ok:true, campaign, nodeId, status:"pending", attempts:0, attemptId:null, executionRevision, invalidated, campaignStatus}`。

### 4.3 错误码

`engine_disposed`、`campaign_not_found`、`campaign_terminal`、`node_not_found`、`node_running`、`node_awaiting_human`、`node_completed_not_retryable`、`node_not_retryable`，以及 actor 归一错误（`invalid_actor*`）。

## 5. `reverifyNode(campaignId, opts={})`

重新打开验收：不重跑已完成的 unit 生产，只让 verify 节点重跑并重新判定 accepted。

### 5.1 入参

- `unitId` / `nodeId`：要重验的 unit 节点 id（必须 accepted）；缺省 = 所有 accepted unit；
- `reason`：字符串，落 `node.reverified.reason`，默认空；
- `actor`：同 retry，可选。

### 5.2 允许条件

- engine 未 dispose、campaign 存在且不是 `completed`/`cancelled`/`paused`（paused 不自动重验，避免后台抢跑）；
- 无 `running` 节点；
- 目标 unit 存在且 `accepted`（未验收的 unit 不能“重新验收”）；
- campaign 有 `kind==="verify"` 节点；优先匹配 `verification.acceptedUnitIds` 命中目标 unit 的 verify，旧快照没记时回落到全部已完成的 verify 节点（宁可重验，不假装已验）。

### 5.3 效果

1. 每个目标 unit：`stale=true`、`verified=false`、`previous={lastAcceptance:{status,at,...}, at}`，`campaign.units[]` 置 `pending`；写 `node.reverified`；
2. verify 节点：`status="pending"`、`retryPending=true`、`attempts=0`、`attemptId=null`、`executionRevision=null`、`error/result` 清空；旧摘要进 `retryHistory`（`reason:"reverify"`），`reverified={at,reason,executionRevision}`；
3. campaign：`status="planned"`（paused 直接拒绝，不会自动重跑）、清 blocked/awaiting 原因、`refreshRevisions` 重算 executionRevision，写 `node.reverified`（unitIds/verifyNodeIds/invalidated/attempts=0/executionRevision/actor/historyHash），随后 `schedule`；
4. 返回 `{ok:true, campaign, unitIds, verifyNodeIds, invalidated, status:"pending", attempts:0, executionRevision}`。

> `reverify` 是恢复动作而不是普通状态迁移：它只允许“已 accepted 的 unit + verify 节点”，且要求调用方显式选择目标；completed/cancelled campaign 必须先走人工恢复流程，engine 不自动复活。

### 5.4 错误码

`engine_disposed`、`campaign_not_found`、`campaign_terminal`、`campaign_paused`、`campaign_running`、`no_accepted_units`、`unit_not_found`、`unit_not_accepted`、`verify_node_missing`、`invalid_actor`。

## 6. `dispose()`

- 幂等：重复调用返回同一份 `disposeInfo`（`{ok:true, disposed:true, disposedAt, abortedCampaigns, listeners, queuedReports, supervisor, capacity, writer}`），不重复 abort/落盘；
- 置 `disposed=true`、`eventsAccepted` 不变；关闭 supervisor 计时器（`supervisor.dispose()`）、容量调度器队列（`capacity.dispose?.()`）、CommitWriter 锁（`writer.close?.()`）；清理 `bus`、`aborts`、`driving`、`pendingDrive`；
- 之后 `retryNode/reverifyNode/exportCampaign/finalize/...` 统一返回 `{ok:false, code:"engine_disposed", status:423}`，不写存储、不起后台；
- `close()` 保留为 `dispose()` 的别名（宿主 install 的旧路径仍可用）。

## 7. 账本事件

| kind | 触发 |
| --- | --- |
| `campaign.completed` | finalize success（含 scorecard/tokens/residuals） |
| `campaign.listening` | finalize continuous |
| `campaign.blocked` / `campaign.deferred` | finalize 对应分支 |
| `node.retried` | retryNode（含 previousStatus/attempts=0/invalidated） |
| `node.reverified` | reverifyNode（含 unitIds/verifyNodeIds/invalidated） |
| `export.completed` | 归档写盘成功（manifestHash/dirHash/counts/ledgerHead） |

## 8. 兼容与边界

- `finalize` 对旧 campaign（无 usage、无 finalized 字段）保持可用：scorecard.usage 全 unknown，`tokens` 仍按节点已知数汇总。
- `scorecard.tokens` 字段保持不变（旧工具/面板读 `.tokens.input/.output`）；新字段是增量。
- `exportCampaign` 不做“目录自动创建后回滚”：目录非空/写入失败直接报错，已写入文件不回滚（manifest 最后写，半份目录无 manifest 即不可信）。
- `retryNode`/`reverifyNode` 的 actor 只是审计记录，不是凭据；人类身份仍由 S4 路由的三层鉴权决定。
- 上层导出入口要求 `dir` 绝对且位于 workspace 内；engine 只校验绝对路径与空目录，工作区边界由调用层/路由负责。
