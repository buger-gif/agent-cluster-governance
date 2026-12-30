# REST v3 契约 — 面板同源通道

- 状态：active（现行面板通道行为契约）
- 实现：`dsh-plugin/lib/server.js`；身份归一：`dsh-plugin/lib/actor.js`
- 测试：`dsh-plugin/tests/server.test.js` 等，用例与结果以当前输出为准
- 关系：本文是面板通道的**行为契约**。旧文档 `rest-api.md` 记录的“EventSource 允许 `?token=`”“start 返回完整 campaign”“首工作区兜底”等行为已被本文替代；两者冲突时以本文与代码为准。

插件不开监听端口。所有 HTTP 能力挂在 DSH webServer 的同源前缀路由下，由宿主进程转发。

> **公开面说明**：Agent 任务/团队闭环只经 `cluster_task`/`cluster_team`/`cluster_user_action` 等五个公开工具（`tool-schemas-v4.md`）；旧 `cluster_*` 工具与 `/cluster` 命令已退出公开面。`/api/start`、`/api/control` 等保留为面板/人类与诊断通道的现行行为，不是 Agent 公开工具。`GET /api/state` 顶层含 `workbench/workCards[]/tasks[]/projects[]`（只读派生，失败时 `workbench:null`、数组为空）；最终接受/审批/不可逆签认仍只走真实人类入口与既有鉴权。

## 1. 前缀、注入与请求体

| 项 | 值 |
| --- | --- |
| 默认前缀 | `/plugins/agent-cluster`（`config.routePath` 可改） |
| 请求路径 | `{base}/api/*` |
| 注入变量 | `AGENT_CLUSTER_API`（前缀）、`AGENT_CLUSTER_TOKEN`（本次激活 UUID，仅注入同源页面） |
| 请求体上限 | 512 KiB；JSON 解析失败 → `400 invalid_json`，超限 → `413 body_too_large` |
| 响应头 | `content-type: application/json; charset=utf-8`、`cache-control: no-store`、`x-content-type-options: nosniff` |
| SSE 响应头 | `content-type: text/event-stream`、`cache-control: no-store`、`connection: keep-alive`、`x-accel-buffering: no` |

`{base}` 外路径仍先过鉴权，再返回 `404 {ok:false,error:"not found"}`。

## 2. 鉴权与身份（P0-1）

### 2.1 三层入口事实

`PanelServer` 对每个请求计算 `authFacts`：

1. **回环 socket**：`remoteAddress` ∈ `127.0.0.1`、`::1`、`::ffff:127.0.0.1`、`127.*`。
2. **回环 Host**：Host 主机名 ∈ `localhost`、`::1`、`127.0.0.1`、`127.*`（支持 `[::1]:port`）。
3. **同源 Origin**：无 `Origin` 放行；否则 `Origin.host === Host`，或二者都是回环。
4. **token**：`x-agent-cluster-token` 严格等于本次激活 UUID；REST 为兼容旧客户端仍接受 `?token=`，SSE 不接受（§9）。
5. **connection 兜底**：仅当 1–3 全部成立时调用 `ctx.get("connection").requestRejection(req)`，返回 `undefined` 视为放行；抛错不放行。

任一条不过 → `403 {ok:false,error:"forbidden"}`。

### 2.2 actor 只能来自入口事实

`actor = actorFromBody(body, actorFromPanel(authFacts))`。**请求体里的 `by` / `approver` / `source` / `actor` / `principalId` / `trust` 一律不采信**。只有“回环 + 同源 + 有效 token”三者同时成立才归一为：

```json
{ "principalId": "owner:local", "kind": "human", "origin": "panel", "trust": "verified" }
```

`connection` 兜底（无 token）得到的是 `unverified` 的匿名 actor。

### 2.3 写路由身份矩阵

| 路由 | 是否要求 verified human | 失败码 |
| --- | --- | --- |
| `POST /api/start`、`/api/campaign` | 是 | 403 `start_requires_human` |
| `POST /api/constraints`、`/api/constrain` | 是 | 403 `constraint_requires_human` |
| `POST /api/export` | 是 | 403 `export_requires_human` |
| `POST /api/approve` | 是 | 403 `approval_requires_human` |
| `POST /api/answer` | 是 | 403 `answer_requires_human` |
| `POST /api/stream-ticket` | 是 | 403 `stream_ticket_requires_human` |
| `POST /api/manual`（`save` / `delete`） | 是 | 403 `manual_write_requires_human` |
| `POST /api/control`、`POST /api/models`、`POST /api/manual`（attach） | 否（仅派生 actor 记账） | — |

由此产生一条**有意的收紧**：只有 connection 兜底、没有 token 的客户端可以只读，但所有写路由一律 403。面板由 `index.js` 注入 token，不受影响。

## 3. 错误契约

统一响应：

```json
{ "ok": false, "code": "stable_machine_code", "error": "人类可读信息", "details": {} }
```

- `HttpError` / `ActorError` / `ConstraintError` 的 `status`、`code`、`details` 直接透传。
- `engine` 返回 `{ok:false}` 时按 `{status}` 或错误文本映射：`not found` → 404；`conflict|stale|mismatch|already|superseded` → 409；其余 → 422。
- 未捕获异常 → 500（日志只截断 stack，不记录 token/ticket/请求体）。
- `400`：缺 id、非法 JSON、非法 operation；`401`：仅 SSE ticket 无效；`404`：campaign/revision/manual 不存在；`409`：approval/约束版本冲突；`413`：请求体超限；`422`：语义校验失败；`501`：engine 未实现的能力；`500`：内部错误。

## 4. 路由总表

| 方法 | 路径 | 作用 | 主要成功码 |
| --- | --- | --- | --- |
| GET | `{base}`、`{base}/`、`{base}/api/state` | 面板总览 / seat / attention | 200 |
| GET | `{base}/api/campaign` | summary + detail + 分页拓扑 | 200 |
| GET | `{base}/api/constraints` | 约束状态 / 指定 revision | 200 |
| POST | `{base}/api/constraints` | 约束 operation 批量提交 | 200 |
| GET | `{base}/api/revisions` | plan/execution/constraint 版本与账本历史 | 200 |
| POST | `{base}/api/export` | 导出（校验后由 engine 执行） | 200 / 501 |
| POST | `{base}/api/stream-ticket` | 换取一次性 SSE ticket | 200 |
| GET | `{base}/api/stream` | SSE（`?ticket=`） | 200（流） |
| POST | `{base}/api/start`、`{base}/api/campaign` | 启动 campaign（两路径等价） | 200 |
| POST | `{base}/api/constrain` | 旧约束入口（适配器） | 200 |
| GET/POST | `{base}/api/models` | 模型目录 / 写覆盖表 | 200 |
| GET | `{base}/api/manuals`、`{base}/api/manual` | 手册列表 / 正文 | 200 |
| POST | `{base}/api/manual` | attach / save / delete | 200 |
| POST | `{base}/api/control` | pause / resume / cancel / event / steer / pace | 200 |
| POST | `{base}/api/approve` | 人类放行 | 200 |
| POST | `{base}/api/answer` | 回答待决问题 | 200 |
| POST | `{base}/api/projects/parallelism` | 人类按项目设置默认并行度限额（0045） | 200 |

## 5. 启动 campaign（P1-3 / P2-1）

`POST /api/start`（等价 `POST /api/campaign`）请求体：

```json
{
  "objective": "string（必填）",
  "workspacePath": "/abs/path",
  "workspaceId": "optional-id",
  "owner": { "sessionId": "sess" },
  "singleInterface": { "sessionId": "sess" },
  "stage": "S0|S1|S2|S3|S4",
  "autonomy": "auto|guided|strict",
  "risk": "r1|r2|r3",
  "writeMode": "readOnly|partitioned|shared",
  "taskSpec": {},
  "plan": { "units": [] },
  "manuals": ["manual-id", { "id": "manual-id" }],
  "supervisor": {},
  "constraints": [],
  "verification": {},
  "capacity": {},
  "policy": {},
  "policyVersion": "v1"
}
```

校验规则（全部 fail-closed，错误码固定）：

| 条件 | 结果 |
| --- | --- |
| `workspacePath` 与 `workspaceId` 都缺失 | `422 workspace_required`；**不再回退到注册表第一个工作区** |
| 注册表存在且路径/id 未注册 | `422 workspace_not_registered` |
| `stage` 非法 | `422 invalid_stage`（缺省仍为 `S1`） |
| `autonomy` 非法 | `422 invalid_autonomy` |
| `risk` 非法 | `422 invalid_risk` |
| `writeMode` 非法 | `422 invalid_write_mode` |
| `plan.units[].writeScope` 非空但未给 `writeMode` | `422 write_mode_required` |
| `supervisor` 非对象 / `manuals` 非数组 | `422 invalid_supervisor` / `invalid_manuals` |

成功响应**只含摘要**，不再返回整棵树：

```json
{ "ok": true, "id": "c1", "summary": { "id": "c1", "objective": "…", "status": "…", "attentionReasons": [], "availableActions": [] } }
```

失败：`422 {ok:false, code:"start_failed", error, errors:[]}`。

## 6. state / seat / attention

`GET {base}/api/state` 在旧字段（`campaigns/counts/usage/queue/settings/defaultModel/workspaces/runner`）基础上新增：

```json
{
  "attention": { "pendingApprovals": 2, "openQuestions": 4, "deferred": 1, "actionable": 6, "awaitingHuman": 0, "blocked": 1 },
  "seat": { "pendingApprovals": 2, "openQuestions": 4, "actionable": 6, "campaigns": 2 }
}
```

- `engine.list()` 的摘要若缺 `openQuestions/deferred/pendingApprovals`，server 会按 id 调 `engine.get()` 补齐；`get()` 返回 null 时计 0。
- `queue` 收录 `awaiting-human`、有待审批、有待回答的 campaign。
- `settings` 仍精确为 `{ "policyVersion": "v2" }`，不得塞入新字段。

**2026-12-17 增补（0015 B3/D，不新增路由）**：

- 顶层 `economy`：`economyView(all)` 由本轮 `engine.list()` 的只读摘要**现算**，不读全量 campaign 快照、不缓存、不落盘。形状 `{version:1, acceptance:{accepted,rejected,cancelled,settled}, tokens:{accepted,cancelled,all}, tokensPerAccepted:{tokens,accepted}, cancelledTokenShare:{cancelled,total}}`；`settled = accepted + rejected + cancelled`（`delivered` 待验收不进 settled），token 只累加 `tokens.input+tokens.output`（缺失/非法/负数按 0），分母 0 时面板显示「—」。
- `campaigns[]` 每条摘要带瞬态 `dispatch`（`dispatchFacts(campaign)`，旧快照缺字段为 `null`）：`{concurrency, maxParallel, effectiveK, verificationMode}`，其中 `verificationMode ∈ "independent"|"lead-self"|"unspecified"|null`、`maxParallel` 缺省 2。它只在响应里派生，不写进 `campaignSummary` 持久字段/state.json，也不进账本。
- `projectOwners[]`（以及 `project-owners.workspaces[]` 内的 primary/temp 条目）每条带 `occupancy`：来自引擎内存占用跟踪器的只读投影，无 `sessionId` 时为 `null`。非空形状 `{state:"busy"|"idle"|"unknown"|"unavailable", busyForMs:number|null, busyMsToday:number, nudgesToday:number, busySince:ISO|null, thresholdMs:number(默认 300000), sampleIntervalMs:number(默认 60000), lastSampleAt:ISO|null}`；`busyForMs` 只在当前连续忙碌时非空，从最近一次 busy 样本外推（unknown/unavailable 盲区不计入）。纯内存，不写 `project-owners.json`。
- `POST /api/control` 的 `pause`/`resume`/`cancel`/`stop` 走引擎 `pause/resume/cancel(campaignId,{actor})`，把归一 actor 写入账本事件可选 `actor`（旧字段保留）；面板 HTTP 入口的 actor 仍由三层鉴权事实推导，不接受 body 自报身份。
- **投影增补（不新增路由/写操作）**：`GET /api/state` 的 `project-owners.workspaces[]` 与 `GET /api/projectOwners` 的 `workspaces[]` 由 `projectOwnersView()` 对名册已有字段做只读 additive 透传——`primary` 增 `agentName/objective/lastProgressAt/lastWakeAt/budget/tokenSpent/wakeMisses`（`tokenSpent` 非 `spentTokens`；缺省 `null`，计数缺省 `0`），`tempCandidates[]` 增 `projectOwnerId/objective/createdAt/lastSeenAt`，`ended[]` 增 `createdAt/lastSeenAt/lastProgressAt/objective/expiresAt`（名册不存则为 `null`）；旧 `temps[]` 同形附带。只读投影，不写 `project-owners.json`/账本，不改变既有字段语义；字段明细以 `rest-api.md` §4.7 为准。

## 7. 单 campaign 投影（P1-2 / P2-1）

`GET {base}/api/campaign?id=<id>&offset=0&limit=80&kind=&status=&q=`

响应：

```json
{
  "ok": true,
  "campaign": { "…": "campaignSummaryView，同 summary" },
  "summary": { "…": "摘要" },
  "detail": { "…": "完整列表（按需）" },
  "topology": { "nodes": [], "page": {}, "total": 0 },
  "topologySummary": { "total": 0, "counts": {}, "kinds": {}, "phases": {}, "filtered": {} }
}
```

### 7.1 summary

`campaignSummary(campaign)` 的字段（id/objective/status/stage/topology/workspace/owner/singleInterface/units/acceptedUnits/totalUnits/nodes 计数/counts/tokens/risk/missionComplete/blockedReason/pendingApprovals/policyVersion）再补：

| 字段 | 语义 |
| --- | --- |
| `openQuestions` | 未回答 questions 数量 |
| `deferred` / `deferredCount` | 延后等待人类的 node id（≤50） |
| `attentionReasons` | `[{code,label,severity,count,actionable}]` |
| `availableActions` | `[{id,label,kind,requiresConfirm}]`，与 `web/panel-model.js` 同规则 |
| `autonomy` / `supervisor` / `approvalPlan` | 原样透传 |
| `dispatch`（2026-12-17，0015 B3） | 瞬态派工事实 `dispatchFacts(campaign)`：`{concurrency, maxParallel, effectiveK, verificationMode}`；旧快照缺字段为 `null`。只读派生，不写 state.json/账本；面板 campaign 卡的 dispatch-chip 消费它，字段缺失不渲染 |

**summary 不承载** `questions`/`reports`/`deferredUnits`/`nodes` 数组。

### 7.2 detail

| 字段 | 内容 |
| --- | --- |
| `questions` | 最近 50 条 |
| `reports` | 最近 20 条 |
| `deferredUnits` | 延后 node id（≤50） |
| `grants` / `approvalRequests` / `approvals` | 已批准 / 全量最近 50 / 活动审批（旧面板 shape） |
| `constraints` | `constraintView` 视图（新 schema 透传，旧字符串标 `legacy:true`） |
| `constraintState` | `{revision,hash,active,effective,history,deliveries,acks,nodeChecks,source}` |
| `revisions` | 同 §8 |
| `manuals` / `manualErrors` / `policy` / `scorecard` | 原样 |

### 7.3 topology 与 topologySummary

- `topology.nodes`：过滤后的分页窗口（默认 80，夹在 10..200），每项为 §7.4 的 `nodeView`。
- `topology.page`：`{offset,limit,total,counts,hasMore}`，`total` 是过滤后数量。
- `topologySummary.total/counts/kinds/phases` **永远基于全量节点**；`filtered` 才是过滤后的统计。分页/过滤不会改变摘要。

### 7.4 nodeView

在旧 20 键之外新增：`manualText`、`envelope`、`artifacts`、`constraintChecks`、`verification`、`audit`、`provider`、`durationMs`、`startedAt`、`endedAt`、`resultHash`、`acceptedAtVersion`（共 33 键）。

`envelope` 只投影可审计字段：`schemaVersion/status/summary/textBlob{hash,bytes}/artifacts/constraintChecks/addenda/actualModel/sessionId/startedAt/endedAt`。**原始正文 `text` 永不回传。**

### 7.5 兼容字段

响应顶层继续保留旧面板读取的 `constraints/approvals/events/autonomy/supervisor/approvalPlan/questions/reports/deferredUnits/scorecard/page/nodes/ledger`。新代码只应消费 `summary/detail/topology`；这些字段在下一版契约中标记 deprecated。

## 8. 版本与 revisions

`GET {base}/api/revisions?id=<id>`：

```json
{
  "ok": true,
  "id": "c1",
  "planRevision": "p9",
  "executionRevision": "e5",
  "constraintRevision": "r2",
  "revisions": {
    "plan": { "revision": "p9", "hash": null, "parts": null },
    "constraint": { "revision": "r2", "hash": "h2" },
    "execution": { "revision": "e5", "hash": "he5", "parts": {} },
    "manuals": { "hash": "mh" }, "policy": { "hash": "ph" }, "workspace": { "hash": null }
  },
  "hashes": { "manualSetHash": "mh", "policyHash": "ph", "workspaceBindingsHash": null },
  "history": [{ "seq": 2, "kind": "campaign.constraint", "at": "…", "payload": {} }],
  "diff": null,
  "available": true,
  "source": ["engine", "campaign", "ledger"]
}
```

- revision 字段兼容裸字符串与 `{revision,hash,parts}`；`executionRevision` 优先取 engine 写入的新字段。
- `history` 只收账本中 revision/约束/approval 相关 kind，尾部 40 条；账本不可读时为空，不伪造。
- campaign 不存在 → 404 `campaign_not_found`；缺 id → 400 `id_required`。

## 9. 约束

### 9.1 读

`GET {base}/api/constraints?id=<id>&revision=<rev>`

```json
{
  "ok": true, "id": "c1", "revision": "r2", "hash": "h2",
  "requestedRevision": null, "isCurrent": true,
  "active": [], "constraints": [], "history": [],
  "deliveries": [], "acks": [], "nodeChecks": [], "revisionSource": "engine"
}
```

- 不传 `revision`：返回当前状态；传当前 revision：`isCurrent:true`；命中历史：`isCurrent:false`；未命中：404 `revision_not_found`。
- `active` 项为 `constraintView`：新 schema 15 字段原样透传；旧字符串 → `{id:null,text,status:"active",legacy:true}`。
- 状态来源优先级：`engine.constraintState(id)` → `campaign.constraintState` → 旧 `campaign.constraints`。

### 9.2 写

`POST {base}/api/constraints`

```json
{
  "id": "c1",
  "baseRevision": "r2",
  "expectedActiveHash": "h2",
  "note": "人工补充",
  "operations": [
    { "action": "add", "constraint": { "text": "…", "enforcement": ["prompt"] } },
    { "action": "supersede", "targetConstraintId": "ct_…", "constraint": { "text": "…" } },
    { "action": "withdraw", "targetConstraintId": "ct_…" }
  ]
}
```

- 单 operation 也可直接放在顶层（`body.action`）。
- 每个 operation 的 `baseRevision` 缺省回退到 body 的 `baseRevision`；`expectedActiveHash` 同理。缺 `baseRevision` → 422 `base_revision_required`；`action` 非法 → 422 `invalid_operation`；>50 条 → 422 `too_many_operations`。
- 请求体里的 `source/actor/by` 被忽略；server 注入 `{source:"human", actor}`（`actor` 必须是 §2.2 的 verified human）。
- 成功响应透传 engine 新字段：`revision`、`effective`、`deliveries`、`invalidations`，并保留旧 `added`/`delivered`；`campaign` 为 summary。
- 失败：engine 的 404/409/422 原样透传；无 `code` 时按 `campaign_not_found` / `constraint_conflict` / `constraint_invalid` 归一。

### 9.3 旧适配器

`POST {base}/api/constrain` 接受 `{id, constraints:[string|{text}]}`，内部走同一 `applyConstraints(..., {legacy:true})`，成功响应额外带 `adapter:"/api/constrain"`。该路由仅用于兼容，新客户端用 §9.2。

## 10. 导出

`POST {base}/api/export`

```json
{ "id": "c1", "targetDir": "/abs/path", "confirm": true }
```

校验顺序与错误码：

1. 缺 id → 400 `id_required`；campaign 不存在 → 404 `campaign_not_found`。
2. 缺 `targetDir` → 400 `target_dir_required`。
3. 非绝对路径 / 含 NUL → 422 `target_dir_must_be_absolute` / `invalid_target_dir`。
4. `confirm !== true` → 422 `export_not_confirmed`。
5. 目录不在 `campaign.workspace.path` 内 → 422 `target_outside_workspace`。
6. `engine.exportCampaign` 不存在 → **501 `export_unimplemented`**，响应带 `targetDir`，**绝不伪造成功**。
7. engine 实现后：`200 {ok:true,id,targetDir,result}`；engine 抛错按错误契约透传。

导出必须由 verified human 发起（403 `export_requires_human`）。

## 11. SSE 与一次性 ticket（P2-2）

### 11.1 换取 ticket

`POST {base}/api/stream-ticket`（verified human）：

```json
{ "ok": true, "ticket": "st_<32hex>", "expiresAt": "2026-…Z", "expiresInMs": 60000 }
```

- ticket 只存在于内存 `Map`，不写磁盘、不写日志；默认 TTL 60s（`config.streamTicketTtlMs`），`config.now` 可注入时钟。
- **一次性**：`consumeStreamTicket` 成功后立即删除；重放、过期、已用一律失败。

### 11.2 建流

`GET {base}/api/stream?ticket=<st_…>`

- ticket 有效 → 200 流；无效/已用/过期 → `401 {ok:false,code:"stream_ticket_invalid"}`。
- 无 ticket 时：请求头 token 或 connection 兜底可建流；`?token=` → `403 stream_ticket_required`。
- 兼容开关：`config.allowLegacyStreamToken === true` 时允许旧 `?token=` 行为，默认关闭。
- 事件：`event: hello` 首帧；之后 `event: campaign`，`data` 为 engine 事件；15s 注释心跳。慢客户端 `writableLength > 1MB` 时主动断开。

## 12. 与旧 rest-api.md 的差异清单

| 旧行为 | v3 行为 |
| --- | --- |
| start 返回完整 campaign | 只返回 `{ok,id,summary}` |
| 无 workspace 时取注册表第一个 | `422 workspace_required` |
| body 的 `approver` 直接进 engine | 只信入口事实；body 自证被忽略 |
| 写路由无身份要求 | 关键写路由要求 verified human |
| `?token=` 可建 SSE | 一次性 ticket；`?token=` 403 |
| 未捕获异常统一 500 | 400/401/403/404/409/413/422/501 分码 |
| campaign 返回整棵树 | summary/detail/topology 分离，拓扑分页 |
| `constraint` 只能追加文本 | operation 批量 + baseRevision/expectedActiveHash/409 |
| 无 revisions/export | `GET /api/revisions`、`POST /api/export`（未实现 501） |

## 13. 验证

```bash
cd dsh-plugin
node --check lib/server.js
node --test tests/server.test.js
npm test
```

覆盖点（以当前测试为准）：三层鉴权、body 自证拒绝、ticket 一次性/过期、start 摘要、投影分离、约束 409、revisions 组合、导出错误语义、错误码、state attention/seat、workspace/writeMode 校验、envelope 正文不落面板。

## 补充：只读投影与人类写路由

- **`/api/state.decisionDesk`**：`version:1`、`ready`、`generatedAt`、`scope`、`pending:{sign,ack,decide,accept}`、`counts`、`recentDecisions`、`recentLimit:30`、`recentHasMore`、`scannedSeq`、`totalScanned`；`ready:false` 是合法中间/降级态，不表示 0 待办；`recentDecisions` 仅人类既有账本事件白名单（`approval.granted`/`question.answered`/`campaign.report.acked`/`campaign.accepted`/`campaign.rejected`），不新增账本 kind、不写状态文件。字段/净化/缓存与降级语义见 `rest-api.md` §7.1。
- **只读写边界**：只读投影不新增/改写任何写型 POST；面板的「面板确认已读」走 `POST /api/reports/ack`，问题/审批走「去面板回答」「去面板签字」等直接入口，不生成复制回复模板、不自动 ack、不发 `/api/control`；过期 P0 仍可补确认（到期不是隐藏理由）。
- **归档/放弃/预算/项目并行度/价值观/红线路由**：`POST /api/campaign/archive|unarchive|abandon`、`POST /api/campaign/budget/adjust`、`POST /api/projects/parallelism`、`POST /api/values`、`POST /api/standing-rules` 均仅同源 + 已验证人类（`actor.kind==="human"`），body 自证字段不采信；`/api/control` 对 archive/abandon/unarchive 返回 403 `human_only`，对预算动作返回 403 `budget_adjust_requires_human`。请求/响应/错误与边界详见 `rest-api.md` §7.2 与 `state-files.md` §6.4。
- **`/api/state` 行与 `/api/campaign` 详情**：追加状态投影 `schemaVersion,effectiveSchemaVersion,blocked,blockedReason,blockSeq,blockedHistoryCount,lastBlockedAt,category,nextAction,nextActions,retryable,acceptance,deliveryGate,canary,currentError,fixRounds,plan` 与归档字段 `archived,archivedAt,archivedBy,archivedReason`；`nodeView` 追加 `currentError/lastError/retryHistory/derivedAcceptance/verdict`；`duty` 追加只读 `closed/closedCount/closedLimit:50/closedTruncated`（`payload:null`，不进 `items`）；派生基于完整快照。归档 campaign 对 pause/resume 409 `campaign_archived`，排除 duty/tick，`/api/state` 默认排除、`includeArchived=1` 附带。
- **运行时自检**：`GET /api/state.runtime` 只读投影 `{version,defaultsVersion,skillVersion,capabilities{...},skill:{status,installedVersion},skills:{"agent-cluster":{...},"prompt-craft":{...}}}`；`inspectSkill` 只读安装副本/marker，不写文件、不刷新；`skill.status`/`skills[*].status` 为 `current|stale|locally_modified|other_instance|missing`。
- **交付/验收闸门**：`engine.deliver`/`engine.accept` 先过 `deliveryGate`，未通过 409 不写状态/账本；`lead-self` 仅非独立放行、永不 passed；v3 路由清单不变，无新写路由。
- **共享覆盖层**：`GET /api/state` 顶层追加 `values`（六卡 `{source,items,corrupt}`）与 `standingRules`（单条 `{source,items,corrupt}`）；缺覆盖 `builtin/corrupt:false`，坏文件 `builtin/corrupt:true`，旧引擎/投影异常为 `null` 不拖垮状态加载。`POST /api/values` 与 `POST /api/standing-rules` 只写/删运行期共享覆盖层，不改 campaign/`state.json`/证据/账本；之后新组装的各角色价值观上下文、受管角色红线两行短块与状态输出生效，`nodePrompt`/交办正文不拼，不追溯已冻结 prompt；无新 SSE/新 revision/无 agent 工具。
- **项目并行度限额**：`POST /api/projects/parallelism` 只接受 `{workspaceId,limit≥1 安全整数}`；成功返回 `changed/workspaceId/limit/previousLimit/previousConfigured/configured/updatedAt/updatedBy/projectCapacity/ledgerRecorded?/ledgerError?`；同值幂等；错误 403/422/409/503 按当前实现；默认限额 5，只约束此后新增 active/draining 常驻团队，调低不杀既有团队/在飞，draining 仍计数，retired/临时会话/原生 subagent 不占。规则见 `state-files.md` 与 `rest-api.md` §7.2。
- **项目总览只读端点**：`GET /api/workbench`、`GET /api/workbench/project?id=`、`GET /api/workbench/seat` 沿用本契约 §2 鉴权，无新写路由/SSE/revision；旧 `/api/state` 完整字段与旧调用方不变。字段与回退语义见 `rest-api.md` §7.4 与 `panel-v3.md`。
- **兼容**：新增/修改只读字段均为 additive；旧快照缺字段按安全缺省/null 处理，不伪造默认；新增/未验证能力以当前测试与独立验收为准，不因本文视为已验收。
