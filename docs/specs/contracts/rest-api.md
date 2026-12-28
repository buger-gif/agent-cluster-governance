# REST / SSE 契约（现行实现）

## 0044 补充（2026-12-22，目标契约 · 待实现验证）

- **`GET /api/state` additive（S1 切片）**：顶层增加 `workbench` 及平铺的 `workCards[]`、`tasks[]`、`projects[]`，由 `buildWorkProjection()` 从现有 campaign、常驻团队名册/assignment、团队汇报与旧任务只读行派生；失败时 `workbench:null`、数组为空，不拖垮整页。WorkCard/ProjectCard 字段唯一权威为 0044 §5.1/§5.2 与 `panel-projection-v3.md` 的 0044 补充。旧字段照常保留作诊断/旧深链过渡。
- **Agent 公开面**：只保留 `cluster_task`、`cluster_team`、`cluster_peers`、`cluster_peer_send`（见 [tool-schemas-v4.md](tool-schemas-v4.md)）；旧 `cluster_*` 管理工具与 `/cluster` 命令退隐待删。REST 的人类审批、最终接受、面板入口保持既有鉴权，不因收敛把 agent 写动作扩到 `/api/control` 等路径；`/api/start` 等旧路由保留为现行人类/面板通道，不能冒充新任务工具契约。
- **未完成**：S1 仅有局部测试；`cluster_task list/view` 尚未共用 WorkCard、旧 org/projectOwner/group 渲染与相关旧路由/断言未清完；不得把本文旧条目与 0044 目标混称已上线。

> 基线：2026-12-16 工作树（0013 项目负责人运营模型 P0），实现位于 `dsh-plugin/lib/server.js`（2162 行）、`lib/actor.js`（263 行）；W19 遗留的行号引用可能与当前文件有偏移，以代码为准。
> 本文描述**现行实现**，不是 `docs/specs/proposed/0003-runtime-constraints-and-integration-hardening.md` 的提案态；与 0003 的差异见 §9。任何与本文件冲突的旧描述以代码为准。


> 同目录的 `rest-v3.md` 是 v3 实施期冻结稿；若与本文件冲突，以本文件（W19 起；行号以代码为准）为准。

## 0. 总则

- 同源 HTTP：插件不开监听端口，全部路由挂在 DSH `webServer` 的 `kind:"prefix"` 上（`lib/index.js`）。
- 请求/响应只走 JSON（SSE 除外）；请求体上限 **512 KiB**（超限 `413 body_too_large`），非法 JSON → `400 invalid_json`。
- 响应头固定 `content-type: application/json; charset=utf-8`、`cache-control: no-store`、`x-content-type-options: nosniff`（`server.js:1557`）。
- 失败统一 `{ok:false, code, error, details?}`；成功至少 `ok:true`。`code` 是稳定字符串（少数旧端点例外，见 §8）。
  `/api/control` 是唯一例外：失败体在四字段之外保留引擎给出的动作/投递字段
  `{action?, nodeId?, attempt?, revision?, delivery?, deliveryFailed?, reason?}`（只透出定义过的键，
  不整体展开内部对象），见 §5.6。
- 状态码选择（`respond()`，`server.js:1494`）：结果自带 `status`（400–599）用它；否则按错误文案：`/not found/i` → 404，`/conflict|stale|mismatch|already|superseded/i` → 409，其余 422；显式成功 200。
- 未捕获异常（`handle()`，`server.js:253`）：`SyntaxError` → 400，其余 500；code 回退 `invalid_request`/`internal_error`/`request_failed`，日志只记截断后的 stack。
- 未匹配路由：`404 {ok:false, error:"not found"}`，**没有 code 字段**。

## 1. 挂载、注入与 token

| 项 | 事实 | 位置 |
| --- | --- | --- |
| 前缀 | `config.routePath`，默认 `/plugins/agent-cluster`；路由 = `pathname.slice(prefix.length)` | `server.js:155,243` |
| 页面注入 | `webserver/index-inject` 上追加两行 script global：`AGENT_CLUSTER_API`=前缀、`AGENT_CLUSTER_TOKEN`=进程内随机 token | `server.js:166` |
| token | 每次 `new PanelServer` 用 `randomUUID()` 生成；不落盘、不进日志；进程重启即换新 | `server.js:156` |
| 面板地址 | `${prefix}/`（`pathWithoutApi()`），返回 404 JSON（不提供静态页） | `server.js:275` |

token 只放请求头 `x-agent-cluster-token`（旧 REST 也接受 `?token=`，SSE 不接受）。**不要把 token 写进文档、截图、工单或 URL 以外的任何位置。**

## 2. 鉴权与身份（三层 + 兜底）

入口顺序：先判 SSE（`GET /api/stream` 走 ticket，见 §7），其余一律 `authorized(req)`，不通过 → `403 {ok:false,error:"forbidden"}`（无 code）。

`loopbackRequest(req)` 同时要求：

1. socket `remoteAddress` 是回环（`127.x` / `::1` / `::ffff:127.0.0.1`）；
2. `Host` 主机名是 `localhost` / `127.x` / `[::1]`；
3. 若有 `Origin`，必须同 Host 或回环之间互指。

然后 `authorized()`（`server.js:201`）：

- token 匹配（头或 query）→ 放行；
- 否则 `ctx.get("connection").requestRejection(req) === undefined` → 放行（DSH 连接层兜底）；
- 都不满足 → 403。

**身份**由 `actor.js` 只按入口事实构造，请求体里的 `by/approver/source/principalId/kind/trust` 一律被忽略：

| 入口 | actor | 能否签人类 grant |
| --- | --- | --- |
| 面板同源请求且 token+回环+同源全成立 | `owner:local` / human / panel / **verified** | ✅ |
| 回环同源但无 token | 宿主身份（`host`，非 verified human） | ❌ |
| 工具 `exec.agent` | `agent:<id>` / agent / tool / host | ❌ |
| 命令 `handler({agent})` | 同上 | ❌ |
| 匿名 | `anonymous:*` / agent / tool / unverified | ❌ |

`requireVerifiedHuman()`（`server.js:236`）不满足即 `403`，code 由调用点指定（`start_requires_human`、`approval_requires_human`、`answer_requires_human`、`constraint_requires_human`、`export_requires_human`、`stream_ticket_requires_human`、`manual_write_requires_human`）。**agent 永远不能代签人类决定。**

## 3. 端点总表

27 个 method+path 组合（W41 新增 `/api/attach`；0013 新增 `GET /api/projectOwners`、`POST /api/reports/ack`；W59 新增 `POST /api/workspaces/hide`、`POST /api/project-owners/remove`；W85 新增 `POST /api/project-owners/revoke`；2026-12-21 新增 `POST /api/values`、`POST /api/standing-rules`；W58 的 `POST /api/capacity` 尚未补入本表；2026-12-22 新增 `POST /api/projects/parallelism`）：

| # | 方法 | 路径（相对前缀） | 权限 | 说明 |
| --- | --- | --- | --- | --- |
| 1 | GET | `/api/stream` | ticket/头 token/连接层 | SSE 事件流 |
| 2 | GET | `""`、`"/"`、`/api/state` | 已鉴权 | 总览投影 |
| 3 | GET | `/api/campaign` | 已鉴权 | 单 campaign 详情（分页/过滤/lean） |
| 4 | GET | `/api/models` | 已鉴权 | 模型目录 + 覆盖表 |
| 5 | GET | `/api/constraints` | 已鉴权 | 约束 revision/生效集/投递/回执 |
| 6 | POST | `/api/constraints` | **human** | 约束 add/supersede/withdraw |
| 7 | GET | `/api/revisions` | 已鉴权 | plan/execution/constraint revision |
| 8 | POST | `/api/stream-ticket` | **human** | 换一次性 SSE ticket |
| 9 | POST | `/api/export` | **human** | 导出可移植归档 |
| 10 | POST | `/api/constrain` | **human** | 旧约束适配器（写 `adapter` 字段） |
| 11 | GET | `/api/manuals` | 已鉴权 | 手册清单 |
| 12 | GET | `/api/manual` | 已鉴权 | 单手册全文 |
| 13 | POST | `/api/manual` | attach 已鉴权；save/delete **human** | 手册下发/写入/删除 |
| 14 | POST | `/api/start`（别名 `/api/campaign`） | **human** | 启动 campaign，只回 id/summary |
| 15 | POST | `/api/control` | 已鉴权 | pause/resume/cancel/stop/event/steer/retry/reverify/pace |
| 16 | POST | `/api/approve` | **human** | 放行待批请求（人类可显式调整 scope） |
| 17 | POST | `/api/answer` | **human** | 回答 open question |
| 18 | POST | `/api/models` | 已鉴权 | 保存模型强度覆盖表 |
| 19 | POST | `/api/attach` | 已鉴权（agent/human） | 纳管已存在的原生会话（attach/evidence） |
| 20 | GET | `/api/projectOwners` | 已鉴权 | 项目负责人名册只读投影（`{ok, version, epoch, seq, counters, workspaces[]}`） |
| 21 | POST | `/api/reports/ack` | **human** | 确认 P0 汇报已读（`campaignId|id` + `reportId`，422 `report_ack_requires_human`/`invalid_request`） |
| 22 | POST | `/api/workspaces/hide` | **human** | W59 面板软隐藏/恢复事业群（只写 `ui-hidden.json` + 账本，不碰 DSH 工作区/campaign） |
| 23 | POST | `/api/project-owners/remove` | **human** | W59 从 `project-owners.json` 名册永久移除一个**已结束**的项目负责人（活体 409 `projectOwner_live`），落账本 `project_owner.removed` |
| 24 | POST | `/api/project-owners/revoke` | **human** | W85 人类二次确认撤销一个**在岗** primary/temp 名册身份（释放槽位，不删会话/任务/工作区），落账本 `project_owner.revoked` |
| 25 | POST | `/api/values` | **human** | 人类面板保存/恢复六条价值观覆盖层（2026-12-21；见 §5.15） |
| 26 | POST | `/api/standing-rules` | **human** | 人类面板保存/恢复常驻红线标题与原文覆盖层（2026-12-21；见 §5.16） |
| 27 | POST | `/api/projects/parallelism` | **human** | 按项目配置默认并行度限额（默认 5，落到 `project-parallelism.json`，只影响之后新增常驻团队；见 §5.17） |

**没有** `GET /api/approvals`：审批不存在独立集合端点，读路径是 `GET /api/campaign` 的 `detail.approvals / approvalRequests / grants` 与 `GET /api/state` 的 `attention/queue/seat`。

**没有** `POST /api/projectOwners`：项目负责人认领/路由/签字回执/交付裁决只有工具通道（`cluster_projectOwner_ensure` / `cluster_projectOwner_route` / `cluster_ack` / `cluster_deliver` / `cluster_accept|reject`）。唯一的例外是 P0 汇报已读确认 `POST /api/reports/ack`（面板按钮，走三层鉴权的人类身份）。面板不代签（0013 §7：只认 `message.source.kind==="user"` 的原生消息）。

## 4. 读端点

### 4.1 `GET /api/state`

顶格字段（`server.js:1374-1427`）：

| 字段 | 类型/含义 |
| --- | --- |
| `ok` / `version` / `route` | 成功位；插件版本；路由前缀 |
| `campaigns[]` | campaignSummary 投影，逐条补齐 `openQuestions`、`pendingApprovals`（数字）与 `deferred`（节点 id 数组，≤50） |
| `counts` | `{status: 数量}` |
| `usage` | `{input, output}` token 合计 |
| `settings` | `{policyVersion:"v2"}` |
| `models` | 目录条数（**数字**，不是数组） |
| `manuals[]` | `{id, role, version, origin}` |
| `values`（2026-12-21） | 价值观覆盖层快照：`{source:"builtin"\|"custom",items:[{id,name,core,behaviors[],counter}]×6,corrupt:boolean}`；每次读取现读 `<stateDir>/shared/values.json`（legacy `<store.dir>/values.json`）。缺文件 → `builtin/corrupt:false`；坏文件或非法内容 → `builtin/corrupt:true`。旧引擎缺 `valuesState` 或投影异常时为 `null`，不拖垮 `/api/state`。详见 `state-files.md` 文末补充与 §5.15 |
| `standingRules`（2026-12-21） | 常驻红线覆盖层快照：`{source:"builtin"\|"custom",items:[{id,title,text}],corrupt:boolean}`（恰好一条，固定 id）；每次读取现读 `<stateDir>/shared/standing-rules.json`（legacy `<store.dir>/standing-rules.json`）。缺文件 → `builtin/corrupt:false`；坏文件或非法内容 → `builtin/corrupt:true`。旧引擎缺 `standingRulesState` 或投影异常时为 `null`，不拖垮 `/api/state`。详见 `state-files.md` 文末补充与 §5.16 |
| `queue[]` | 需人类处理的 campaign：`{id, objective, pendingApprovals, openQuestions, deferred, stage}` |
| `attention` | `{pendingApprovals, openQuestions, deferred, actionable, awaitingHuman, blocked}` |
| `seat` | `{pendingApprovals, openQuestions, actionable, campaigns}` |
| `defaultModel` | `{provider, model, reasoningEffort}|null`（读 `agentDefaultModel.currentSelection()`） |
| `workspaces[]` | ≤20 个已注册工作区 `{id, title, path, status}`（`missing-dir` 被过滤） |
| `runner` | `engine.runner.stats` 或 null |
| `projectOwners` | 项目负责人名册投影（同 `GET /api/projectOwners` 的 body）；engine 未提供/抛错 → `{version:1, epoch:0, seq:0, workspaces:[], counters:null, error?}`，**不让整页 500** |
| `duty` | `{counts:{total,open,sent,acked,escalated,frozen}\|null, tickSeq:number\|null, items:[{id,kind,state,priority,workspaceId,campaignId,revision,attempts,createdAt,dueAt}]}`；只透出 `open/sent/escalated`，≤200 条，payload 原文与 hash 一律不下发 |
| `hiddenWorkspaces` | `{[<workspace 分组键>]:{hiddenAt,by,note}}`（W59）：面板「删除」后软隐藏的事业群集合，来自 `<instanceDir>/ui-hidden.json`；只影响面板显示，与 DSH 工作区注册无关 |
| `uiHiddenCorrupt` | boolean（W59）：`ui-hidden.json` 损坏时为 `true`（面板按空表展示，不阻断页面） |
| `dispatch`（campaigns[] 内，0015 B3，2026-12-17） | 瞬态 `{concurrency, maxParallel, effectiveK, verificationMode}`；`verificationMode ∈ "independent"\|"lead-self"\|"unspecified"\|null`，旧快照缺字段为 `null`；不落盘、不进账本 |
| `economy`（顶层，0015 D，2026-12-17） | 经营口径三数（现算）：`{version:1, acceptance:{accepted,rejected,cancelled,settled}, tokens:{accepted,cancelled,all}, tokensPerAccepted:{tokens,accepted}, cancelledTokenShare:{cancelled,total}}`；settled=accepted+rejected+cancelled，delivered 不计；分母 0 时面板显示「—」 |
| `projectOwners[].occupancy`（0015 W60，2026-12-17） | 项目负责人占用内存投影或 `null`：`{state:"busy"\|"idle"\|"unknown"\|"unavailable", busyForMs:number\|null, busyMsToday, nudgesToday, busySince:ISO\|null, thresholdMs:300000, sampleIntervalMs:60000, lastSampleAt:ISO\|null}`；纯内存，不写 `project-owners.json`，无持久历史 |

「seat / health / attention / router」在 0003 里的投影口径未全部落地：现实现只有 `seat`、`attention`、`queue`、`usage`、`settings`（2026-12-17 起另有顶层 `economy` 与摘要 `dispatch`、名册 `occupancy` 瞬态投影）；**没有 `health`、没有 `router` 字段**（§9）。

### 4.2 `GET /api/campaign?id=…`

查询参数：`id`（必填）、`offset`（≥0）、`limit`（10–200，默认 80）、`kind`、`status`、`q`、`lean=1`。`lean=1` 时 `nodeView` 省略 `manualText`，只留 `manualIds/manualHash`（`server.js:1190`，W19）。

- 缺 id：HTTP 400，body `{ok:false, error:"id required", code:400}`（**数字 code**，历史遗留）；不存在：HTTP 404，`{ok:false, error:"campaign not found", code:404}`。
- 响应（`server.js:1155-1245`）：
  - `ok`、`campaign`（= `summary`，campaignSummary 投影）、`summary`；
  - `detail`：`questions[-50]`、`reports[-20]`、`deferredUnits`、`grants[-20]`、`approvalRequests[-50]`、`approvals[-20]`（`{requestId, action, scope, risk, state, inputHash, policyVersion, requestedAt, decidedAt, expiresAt, approver, approverKind, selfDecided, scopeAdjusted, approvedScope, executionRevision, constraintRevision, reason}`，W21e 起直接透出归因字段，面板不再靠 `approver` 字符串猜人类；`grants`/`approvalRequests` 为原始对象，字段更全：grant 带 `scopeAdjusted/scopeAdjustment`，人类 grant 带 `approverKind:"human"`（W21f），request 带 `approverKind`）、`constraints[]`、`constraintState`、`revisions`、`manuals`、`manualErrors`、`policy{autonomy, reportIntervalMs, noProgressMs, stallLimit}`、`scorecard`；
  - `topology.nodes`（当前页 nodeView）、`topology.page{offset, limit, total, counts, hasMore}`、`topology.total`、`topologySummary{total, counts, kinds, phases, filtered{total, counts, hasMore, offset, limit}}`；
  - 面板管理架构树用 `topology.nodes` 懒加载执行体：任务展开时请求 `GET /api/campaign?id=…&lean=1`，只读该数组（`web/panel.js` `loadTreeNodes()`，W35b）；字段表不变。
  - 兼容顶格：`constraints`、`approvals`、`events[-40]`、`autonomy`、`supervisor`、`approvalPlan`、`questions[-20]`、`reports[-20]`、`deferredUnits`、`scorecard`、`page`、`nodes`、`ledger[-60]`（`{seq,kind,at}`）。
- `nodeView` 关键字段：`id/kind/phaseId/title/status/sessionId/sessionMode/modeFallbackReason（兼容字段，现实现恒为 null）/deps/verifies/manualIds/manualHash/model{provider,model,family,label,tier,roles,origin}/provider/modelReason/tokens/attempts/durationMs/startedAt/endedAt/writeScope/summary/error/stopReason/resultHash/envelope/artifacts[]/evidence[]/constraintChecks/verification/audit/acceptance/acceptedAtVersion`；`envelope` 为 `schemas/envelope-v3` 的只读投影（`status/summary/textBlob{hash,bytes}/artifacts/constraintChecks/addenda/actualModel/sessionId/startedAt/endedAt`），`textBlob` 只给 hash 与字节数，不内联正文。`evidence[]` 来自 `node.evidence`、`envelope.evidence` 或 `result.structured.evidence`，最多 20 条，元素投影为 `{title, hash, bytes}`（`title` 取 `title/summary/name/path`，无则「证据」，截 300 字；字符串项同理），供检查器展示；缺证据不得据此判验收通过。

### 4.3 `GET /api/models`

`{ok, catalog[]（describeForPanel 结果）, overrides, sources, errors, dsh:[{id,name,models}], defaultModel}`。`catalog[]` 含 `key/provider/id/name/family/tier/roles/origin/capabilities/contextLimit/costPerUnit/latencyTier/maxParallel/available/toolAllowed/dataAllowed/evidence`。

### 4.4 `GET /api/constraints?id=…&revision=…`

- 缺 id → 400 `id_required`；不存在 → 404 `campaign_not_found`。
- 默认返回当前 revision；指定 `revision` 时：与当前一致 → `isCurrent:true`；命中历史 → 返回该版本的 `active/hash` 但 `isCurrent:false`；不存在 → 404 **`revision_not_found`**。
- 响应：`{ok, id, revision, hash, requestedRevision, isCurrent, active[], constraints[], history[-50], deliveries[], acks[], nodeChecks[], revisionSource}`；`revisionSource ∈ engine|campaign|legacy`。
- 约束长这样：`{id, text, rule, blocking, scope{type,ids}, timing, enforcement? , validation?, source, status(active|superseded|withdrawn), supersedes, createdAt, note, legacy}`（`constraintView`，`server.js:105-132`）。

### 4.5 `GET /api/revisions?id=…`

`{ok, id, planRevision, executionRevision, constraintRevision, revisions{plan, constraint, execution, manuals{hash}|null, policy{hash}|null, workspace{hash}|null}, hashes{manualSetHash, policyHash, workspaceBindingsHash}, history[-40], diff, available, source:["engine","campaign","ledger"]}`。

`history` 只筛 `revision` / `constraint.*` / `campaign.constraint` 三类 kind；由于 `plan.revision.*`、`constraint.added/superseded/…` 等 kind **实现里不存在**（见 `ledger-events.md`），实际只有 `campaign.constraint` 会出现在历史里（§9）。

### 4.6 手册

- `GET /api/manuals` → `{ok, manuals:[{id,role,version,origin,hash,checklist}], errors[]}`。
- `GET /api/manual?id=` → `{ok, manual:{id,role,version,title,origin,hash,checklist,body}}`；不存在 404 `manual_not_found`。

### 4.7 `GET /api/projectOwners`（0013 §6；W59 扩展；W61 透传扩展）

无参数。返回 `{ok:true, version:1, epoch, seq, counters:{primaryCreated,tempCreated,promoted,expired,revoked,removed}, workspaces:[{workspaceId, workspacePath, mode, generation, epoch, primary:{projectOwnerId,sessionId,name,agentName,lastSeenAt,createdAt,state,occupancy,objective,lastProgressAt,lastWakeAt,budget,tokenSpent,wakeMisses}|null, tempCandidates:[{projectOwnerId,sessionId,name,expiresAt,scope,occupancy,objective,createdAt,lastSeenAt}], ended:[{role,projectOwnerId,sessionId,name,state,expiresAt?,occupancy,createdAt,lastSeenAt,lastProgressAt,objective}]}]}`。

- W59 新增：`workspacePath`（由该 workspaceId 的 campaign 快照反查到的 `workspace.path`，查不到为 `null`，供面板把名册条目接到事业群分组）；`ended[]`（仍留在名册里但已结束、允许删除的条目：primary 判 `state !== "active"`；temp 判 `state !== "active"` 或 `expiresAt <= now`；活着的 primary 永远不在 `ended` 里）；`counters.removed`（`remove` 成功次数）。`/api/state` 的 `projectOwners` 字段与 `/api/projectOwners` 同形。

- W61 追加透传（additive，只拷贝名册已有 JSON 标量，不改既有字段名/类型/语义）：`primary` 新增 `agentName`、`objective`、`lastProgressAt`、`lastWakeAt`、`budget`、`tokenSpent`、`wakeMisses`（取自名册同名字段；可空字段缺省 `null`，`budget` 可为 `null`，计数缺省 `0`；字段名是 `tokenSpent` 而非 `spentTokens`）；`tempCandidates` 新增 `projectOwnerId`、`objective`、`createdAt`、`lastSeenAt`；`ended` 每条新增 `createdAt`、`lastSeenAt`、`lastProgressAt`、`objective`、`expiresAt`（temp 名册不存 `lastProgressAt`、primary 名册不存 `expiresAt`，均为 `null`）。`occupancy` 等既有字段与在岗/过期/`ended` 过滤逻辑不变。

- `mode ∈ {"primary","unclaimed"}`（`primary` 有在岗 primary，即 `state==="active"`；`unclaimed` 无在岗 primary，`tempCandidates` 仅列仍存活的 temp 供参考）。`mode:"promote"` 已取消（2026-12-16 取消主项目负责人租约，temp 不再自动晋升）；未登记工作区不出现（不猜、不自动建）。
- `primary` 只看 `state==="active"`，不看时间、不输出 `leaseUntil`：primary 认领后一直在岗，直到被 revoke/替换/工作区删除；时间流逝/未调工具不会过期或消失，也不会产生 `projectOwner.absent`。`lastSeenAt` 仅作「最近活动」展示，不参与在岗判定。无在岗 primary（如被 revoke 后）时 `primary:null`，面板据此显示未登记/缺位。
- `counters.promoted` 仅保留旧字段兼容，不再自增；`expired` 只统计 temp 到期。`projectOwner.lease_expired`/`projectOwner.promoted` 不再产生；`projectOwner.absent` 不因时间/未调工具产生。
- 只读、脱敏：不含 token、不含节点正文、不含账本 payload。

## 5. 写端点

### 5.1 `POST /api/constraints`（及旧 `/api/constrain`）

- 只允许 verified human：agent → 403 `constraint_requires_human`。
- 输入两种：
  - v3：`{id|campaignId, operations:[{action:"add"|"supersede"|"withdraw", baseRevision, expectedActiveHash?, constraint|payload, targetId?}], baseRevision?, expectedActiveHash?, note?}`，单次 ≤50 个 operation，缺 `baseRevision` → 422 `base_revision_required`，非法 action → 422 `invalid_operation`；
  - 旧：`constraints:string[]`、`constraint` 或 `action+constraint`。
- 成功：`{ok:true, id, revision, effective[]（无 active 时回退）, deliveries[], invalidations[], campaign:summary}`；旧适配器额外 `adapter:"/api/constrain"`。
- 失败码：400 `id_required|invalid_json`；422 `constraints_required|too_many_operations|invalid_operation|invalid_base_revision|invalid_expected_hash|invalid_request`；403 `constraint_requires_human`；501 `constraints_unimplemented`；502 `engine_invalid_response`；engine 抛的 409/422（含 `constraint_conflict`、`stale revision`、已终态）原样透传，未带 code 时回退 `campaign_not_found|constraint_conflict|constraint_invalid`。

### 5.2 `POST /api/stream-ticket`

只允许 verified human（403 `stream_ticket_requires_human`）。入参可选 `{campaignId}`；返回 `{ok, ticket, expiresAt, ttlMs}`（ticket 一次性、默认 60s TTL、仅存内存，`server.js:786`）。

### 5.3 `POST /api/export`

- 只允许 verified human：agent → 403 `export_requires_human`。
- 入参：`{id|campaignId, targetDir, confirm:true}`。校验顺序：非法 JSON 400 → 缺 id 400 `id_required` → 缺 targetDir 400 `target_dir_required` → 含 NUL 422 `invalid_target_dir` → 非绝对路径 422 `target_dir_must_be_absolute` → `confirm!==true` 422 `export_not_confirmed` → 不在 campaign 工作区内 422 `target_outside_workspace`。
- engine 无 `exportCampaign` → 501 `export_unimplemented`（不伪造成功）。
- 成功：`{ok:true, id, targetDir, result}`，result 由 engine 给出（见 `state-files.md` §6）。

### 5.4 `POST /api/manual`

- `action:"attach"`（默认）：需 `campaignId` + `ids[]`（或 `manualId`），否则 400 `invalid_request`；结果走 `respond()`（404/409/422）。
- `action:"save"`：human；缺手册仓库 → 503 `manuals_unavailable`；校验失败 422；成功 200 返回 `ManualStore.save()` 结果。
- `action:"delete"`：human；内置手册不可删（422）；需要确认时 409（`needsConfirm`，需 `confirm:true`）。

### 5.5 `POST /api/start`（别名 `/api/campaign`）

- 只允许 verified human：403 `start_requires_human`。
- 入参经 `normalizeStartRequest` 归一：`objective`、`workspacePath`/`workspaceId`、`owner`、`singleInterface`、`stage`（S0–S4，默认 S1）、`autonomy`（auto|guided|strict）、`taskSpec{risk,writeMode,coupling,uncertainty,costPreference}`、`plan{units,auto,integrate}`、`constraints`、`verification`、`capacity`、`policy`、`supervisor`、`manuals`、`singleInterface`。**写任务必须显式给 `writeMode`**，否则 422 `write_mode_required`（不猜）。
- 成功：**只回 `{ok:true, id, summary}`**（campaignSummary），不再回完整 campaign（W19）。
- 失败：`{ok:false, code:start_failed（可被 engine 覆盖）, error:"…；…", errors[]}`，状态取 engine 的 `status` 否则 422。

### 5.6 `POST /api/control`

- 已鉴权即可（agent 也能用；不可逆决定在 engine 内另判）。
- `action ∈ pause|resume|cancel|stop|event|addEvent|steer|retry|reverify|pace`；`stop`/`addEvent` 是别名的对外写法。
- `retry`：有 `nodeId` → `retryNode`，否则 `retryCampaign`；`reverify` 取 `nodeId || unitId`；`pace` 接受 `reportIntervalMs/noProgressMs/stallLimit`。
- 未知 action → 422 `invalid_action`，错误文案列出全部可选值。
- 成功/失败体：pause/resume/cancel/event/pace/steer 回 engine 结果（含 `campaign`）；retry/reverify 在 engine 未实现时 501，不伪造成功。
- 失败时保留 engine 的动作字段（task-0007）：`deliveryFailed`（插话已进账本但监工未收到）、
  `delivery`（投递通道/结果）、`nodeId`、`attempt`、`revision`、`reason`（暂停/拒绝原因）。
  这些字段只在引擎返回时出现；`ok:false` 仍然是失败，不得因字段存在而当成成功。

### 5.7 `POST /api/approve`

- 只允许 verified human：403 `approval_requires_human`。
- 入参：`{id, requestId?, scope?}`；engine 侧记 `approver=principalId`、`approverKind:"human"`。无面板 signer 的 legacy 调用固定 `approver:"human"`。
- `scope` 语义（W21）：verified+panel 人类可收窄（子集；grant 记实际 `scope`，`approvedScope` 为请求范围、不带 `scopeAdjusted`）或显式扩大（`approvedScope` 等于新范围、`scopeAdjusted:true`、`scopeAdjustment.from/to/by`）；agent/body/legacy 只能收窄，扩大 → 409 `scope_expanded` 且状态不变。
- 失败码：404 `campaign_not_found`、409（`scope_expanded`/`stale`）、403 `human_grant_required`。

### 5.8 `POST /api/answer`

- 只允许 verified human：403 `answer_requires_human`。
- 入参：`{id, questionId?, answer?, choice?}`；缺 `questionId` 取最近一个 `state==="open"` 的问题；没有 open → 422 `no_open_question`；campaign 不存在 → 404 `campaign_not_found`。
- 自由文本 `answer` 只按 revise 处理；不可逆要显式 `choice:{effect:"approve"}`（工具语义同源，见 `tool-schemas.md` §4.8）。

### 5.9 `POST /api/attach`

- 已鉴权（token + Origin）；actor 由 `requestActor` 从 body 取，缺身份 → 401 `missing_agent_identity`（与 `/api/control` 同源）。
- 入参与工具 `cluster_attach` 完全一致（`tool-schemas.md` §1.1）：`sessionId`、`objective`、`risk`、`writeMode`、`stage` 必填；`acceptance`、`mode`、`labels` 可选。
- 成功 200：`{ok:true, campaignId, nodeId, mode, governedFrom, warnings[], campaign}`（`campaign` 为 campaignSummary 投影）。
- 失败按 engine `status` 返回 `{ok:false, code, status, error, reason, fixHints[]}`；幂等命中返回 `ok:true` + `warnings:["already_attached"]`，不重复建 campaign/记账。
- 稳定失败码：`invalid_session_id`(400)、`invalid_objective`(400)、`invalid_risk`(400)、`invalid_write_mode`(400)、`invalid_stage`(400)、`invalid_acceptance`(400)、`invalid_mode`(400，mode 非法或 evidence 用于运行中会话)、`invalid_labels`(400)、`session_not_found`(404)、`not_owner`(403)、`session_ended`(409)、`already_attached`(409，仅 body 语义)、`attach_unsupported_mode`(422)、`attach_write_failed`(500)。不返回 token/凭据。

### 5.10 `POST /api/models`

- 入参必须含对象 `models`，否则 400 `models_required`。
- 成功：`{ok:true, overrides, models:[describeForPanel…]}`；覆盖表写 `models.json`（见 `state-files.md` §7）。

### 5.11 `POST /api/reports/ack`（0013）

`{campaignId|id, reportId}` → `{ok, campaignId, reportId, ackState:"acked", ackAt, ackBy}`。

- 人类专用：`requireVerifiedHuman(actor, "report_ack_requires_human")`；身份只来自面板三层鉴权，body 只带业务参数。
- 只改 `report.ackState` 并写 `campaign.report.acked`；**不放行任何动作**（真正的批准/恢复仍走 `/api/approve`、`/api/control`）。
- 已 `acked` 重复确认幂等；不可确认的 report → 422（`ackState` 不变的报告）。

### 5.12 `POST /api/workspaces/hide`（W59，面板「删除/恢复事业群」）

`{key, hidden?: boolean /* 默认 true；false 表示恢复 */, note?: string}` → `{ok:true, key, hidden, changed, hiddenWorkspaces, at, ledgerRecorded?, ledgerError?}`。

- **只做面板软隐藏**：写 `<instanceDir>/ui-hidden.json`（`{version:1, hidden:{<key>:{hiddenAt,by,note}}}`，原子写 0600）并落账本 `workspace.hidden` / `workspace.unhidden`；**绝不删除或修改 DSH 工作区注册、campaign、账本历史或会话**。面板重算显示时仍保留隐藏的事业群在「已归档/隐藏（N）」折叠区，可展开、可恢复。
- `key` 是面板事业群分组键：`campaign.workspace` 字符串原串（去首尾空白），空路径分组用哨兵 `__unassigned__`；非字符串/空串/含控制字符/超 1024 字符/原型污染键 → 422 `workspace_key_invalid`。
- 鉴权：同源 + token 放行后，仍要求 `requireVerifiedHuman(actor, "workspace_hide_requires_human")`；agent / body 自证身份 → 403。engine 未提供 `setWorkspaceHidden` → 503 `state_dir_unavailable`。
- 幂等：已是目标状态 → `changed:false`，不写盘、不重复记账；恢复未隐藏的键同样 `changed:false`。
- 账本 append 失败不回滚隐藏状态：`ok:true` 且 `ledgerRecorded:false`、`ledgerError`（与既有 best-effort 事件同语义）；只读/隔离/已释放实例 → 503 `state_read_only`；写盘失败 → 500 `ui_hidden_write_failed`。
- 成功响应后服务端重读隐藏表；后续 `GET /api/state` 的 `hiddenWorkspaces` 立即反映变更。

### 5.13 `POST /api/project-owners/remove`（W59，面板「删除已结束项目负责人」）

`{workspaceId, role?: "primary"|"temp" /* 默认 primary */, projectOwnerId?: string, sessionId?: string, reason?: string}` → `{ok:true, workspaceId, removed:{role,projectOwnerId,sessionId,name,state}, workspaceRemoved, projectOwners:<最新 /api/projectOwners 投影>, at, ledgerRecorded?, ledgerError?}`。

- **真删名册**：仅对**已结束**条目生效（primary：`state !== "active"`；temp：`state !== "active"` 或 `expiresAt <= now`）。从 `project-owners.json` 的 `workspaces[wsId].primary/temps` 移除条目；`workspaceRemoved:true` 表示该工作区名册被删空、整条工作区记录移出（`route()` 回到 `unclaimed`）。不碰 DSH 会话、campaign、工作区注册。
- 鉴权：同源 + token + `requireVerifiedHuman(actor, "projectOwner_remove_requires_human")`（body 自证无效）；engine 未提供 `removeEndedProjectOwner` → 503 `projectOwner_remove_unavailable`。
- 身份参数：`projectOwnerId` 与 `sessionId` 至少给一个，给了哪个就按哪个精确匹配。参数缺失/非法 → 422 `projectOwner_invalid`（`role` 非 primary/temp、缺 workspaceId 或两个标识都缺）；找不到匹配条目 → 404 `projectOwner_not_found`；**活着的项目负责人**（在岗 primary，或未到期的 active temp）→ 409 `projectOwner_live`（不修改名册/磁盘/账本）。
- 多实例：删除前比对磁盘 `project-owners.json` 的 `seq/epoch` 与该实例内存名册；磁盘领先（另一个实例已写入）→ 409 `projectOwner_state_stale`，不覆盖他人写入；需刷新/重启对齐后再删。落盘失败 → 回滚内存名册并 503 `state_write_failed`。
- 成功后账本追加 `project_owner.removed`（`campaignId:null`，payload 含 `workspaceId/role/projectOwnerId/sessionId/name/state/by/reason/at`）；账本 append 失败不回滚名册删除（`ledgerRecorded:false` 标明）。删除是该区最后一个项目负责人记录后，`projectOwnersView().workspaces` 不再包含该工作区；面板若该区也无任何非终态 campaign，会按默认显示规则自动进入「已归档/隐藏」折叠区。

### 5.14 `POST /api/project-owners/revoke`（W85，人类签字撤销在岗项目负责人名册身份）

`{workspaceId, sessionId?, projectOwnerId?, role?: "primary"|"temp", reason, confirm: true, expectedGeneration?: integer}` → `{ok:true, workspaceId, role, revoked:{projectOwnerId,sessionId,role,state:"revoked"}, generation, epoch, seq, projectOwners:<最新 /api/projectOwners 投影>, at, ledgerRecorded?, ledgerError?}`。

- **只撤销在岗名册身份**：primary 命中时清空 `workspaces[wsId].primary`、`generation+1`（释放同区唯一槽位）；temp 命中时从 `temps` 移除该 active 条目、不推进 generation。两种撤销都推进工作区 `epoch` 与名册 `seq`，并把被撤销 session 写入 `ws.revokedSessions` 持久墓碑（见 `state-files.md` §4.4）。**不删除/停用 DSH 会话、campaign、工作区或账本历史，也不改已有 campaign.supervisor 绑定**（需要转移旧任务时逐单调用既有 `cluster_control action=reassign`）。被撤销 session 在该工作区再 ensure primary/temp 永久 403 `projectOwner_session_revoked`（包括重载后、槽位为空时）；其他未撤销 session 可正常 ensure primary，temp 到期/晋升规则不变。
- 鉴权：同源 + token + `requireVerifiedHuman(actor, "projectOwner_revoke_requires_human")`（未过连接/回环鉴权 403 `forbidden`；无人类身份或 body 自证 agent/owner → 403 `projectOwner_revoke_requires_human`）。engine 未提供 `revokeProjectOwner` → 503 `projectOwner_revoke_unavailable`。
- 输入：`workspaceId` 必填，`sessionId`/`projectOwnerId` 至少一个（都给时须命中同一条目，可选 `role` 消歧；在岗 primary 优先）；`reason` 去空白后须非空、≤300 字、无控制字符；`confirm` 必须严格为 `true`（否则 422 `projectOwner_revoke_not_confirmed`）；坏参数 422 `projectOwner_invalid`。`expectedGeneration` 给定时 CAS；磁盘 `project-owners.json` 的 `seq/epoch` 领先内存 → 409 `projectOwner_state_stale`；generation 不符 → 409 `projectOwner_fenced`；未知工作区/无匹配在岗条目 → 404 `projectOwner_not_found`。
- 落盘/原子性：成功后写 `project-owners.json` 再追加账本 `project_owner.revoked`（`campaignId:null`；payload 含 `workspaceId/role/projectOwnerId/sessionId/name/state/by/reason/generation/epoch/seq/at`）。落盘失败回滚内存名册并 503 `state_write_failed`，不落账；账本 append 失败不回滚名册撤销（`ledgerRecorded:false`）。只读/quarantined/disposed → 503 `state_read_only`。
- 面板：普通项目负责人详情页（及旧名册卡）的在岗管理块提供「撤销 / 更任旧项目负责人」或「撤销临时项目负责人」；点击仅进入确认态，须填写原因并点击「确认撤销名册身份」才 POST（带 `confirm:true`、`expectedGeneration`）；确认文案明确提示先交清 HANDOVER、只释放名册身份不删会话/任务、新项目负责人需在接管会话执行 `cluster_projectOwner_ensure primary`。
- **旧 session 工具边界 / reassign**：撤销后旧 session 不再是 primary，也不能再在本工作区 ensure primary/temp（403 `projectOwner_session_revoked`）；其既有通用 `cluster_*` 工具不因曾在任而拥有特殊权限（现有实现除 W80 standdown 外不按 primary 统一鉴权）。`cluster_control action=reassign` 仅允许已验证人类、该 campaign 所在工作区的**当前在任 primary**，或换绑前的 owner/supervisor 调用；被撤销的旧 supervisor 不再凭旧身份获准换绑（403 `rebind_not_allowed`），新 primary 与已验证人类可逐单转移，已有绑定不会静默删除/取消。

### 5.15 `POST /api/values`（2026-12-21，人类面板专用）

- **鉴权**：外层先过回环、同源 Origin 与有效 token（失败 403 `forbidden`）；随后 `requireVerifiedHuman(actor, "values_write_requires_human")`。只接受本地面板的已验证人类；body 里的 `by` / `actor` 等自证字段不采信，连接层匿名或 agent 身份 403 `values_write_requires_human`。它不是工具、不会出现在 agent 工具面。
- **请求**：`{action:"save",items:[六卡]}` 或 `{action:"reset"}`（缺省 action 按 `save` 处理；其它 action → 400 `values_action_invalid`）。六卡字段、固定 id/顺序、单行化、体量上限与总块 ≤4000 的校验见 `state-files.md` 文末「提示词卫生与价值观覆盖层补充」。
- **成功**：200 `{ok:true,values:{source:"builtin"|"custom",items:[…六卡…],corrupt:false}}`。`save` 保存自定义后返回 `custom`；内容恰好等于内置默认时按恢复默认处理并返回 `builtin`。`reset` 删除覆盖文件并返回内置默认（文件本就不存在时也成功）。
- **失败**：非法/不完整六卡 → 422 `{ok:false,code:"invalid_values",error,errors[]}`（至多 24 条人可读错误，不回传路径）；未知 action → 400 `values_action_invalid`；只读或隔离实例 → 503 `state_read_only`；engine 未提供 `saveValues`/`resetValues` → 503 `values_unavailable`；没有运行期目录 → 503 `values_dir_unavailable`；保存/恢复落盘失败 → 503 `values_write_failed`（保留旧覆盖值）。错误体不包含路径或堆栈。
- **边界**：保存/恢复只写或删除运行期 `values.json`，不写 `state.json`、campaign、证据；**目前未新增账本事件**，也不改变既有 prompt/证据/账本。

### 5.16 `POST /api/standing-rules`（2026-12-21，人类面板专用）

- **鉴权**：与 §5.15 相同，外层先过回环、同源 Origin 与有效 token（失败 403 `forbidden`）；随后 `requireVerifiedHuman(actor, "standing_rules_write_requires_human")`。只接受本地面板的已验证人类；body 里的 `by` / `actor` 自证字段不采信，连接层匿名或 agent 身份 403 `standing_rules_write_requires_human`。它不是 agent 工具。
- **请求**：`{action:"save",items:[{title,text}]}`（可省略唯一规则 id）或 `{action:"reset"}`；缺省 action 按 `save` 处理，其它 action → 400 `standing_rules_action_invalid`。只允许一条常驻规则，固定 id `feishu-human-outreach-consent`；标题 ≤80、原文 ≤2000，空白合并为单行去首尾，拒绝空值与控制字符。只改标题/原文，最高优先级效力说明与“不是技术拦截”的定位固定，不开放修改。校验见 `state-files.md` 文末 W89 补充。
- **成功**：200 `{ok:true,standingRules:{source:"builtin"|"custom",items:[{id,title,text}],corrupt:false}}`。`save` 返回 `custom`；内容恰等于内置默认时按恢复默认处理并返回 `builtin`；`reset` 删除覆盖文件并返回内置默认（文件缺失也成功）。
- **失败**：非法/不完整输入 → 422 `{ok:false,code:"invalid_standing_rules",error,errors[]}`（至多 24 条人可读错误，不回传路径）；未知 action → 400 `standing_rules_action_invalid`；只读或隔离实例 → 503 `state_read_only`；engine 未提供 `saveStandingRules`/`resetStandingRules` → 503 `standing_rules_unavailable`；没有运行期目录 → 503 `standing_rules_dir_unavailable`；保存/恢复落盘失败 → 503 `standing_rules_write_failed`（保留旧覆盖值）。错误体不含路径或堆栈。
- **边界**：保存/恢复只写或删除运行期 `standing-rules.json`，不写 `state.json`、campaign、证据；目前未新增账本事件。仅在之后新组装的节点/规划提示词与 `cluster_observe` / `cluster_status` 输出生效，不追改历史。顶部常驻横幅已由 W89 从所有页面移除，编辑入口改在 `#/values`。

### 5.17 `POST /api/projects/parallelism`（2026-12-22，人类面板专用）

- **鉴权**：外层先过回环、同源 Origin 与有效 token（失败 403 `forbidden`）；随后 `requireVerifiedHuman(actor, "project_parallelism_requires_human")`。body 的 `by`/`actor` 等自证字段不采信；无人类身份或 agent 身份 403 `project_parallelism_requires_human`。不是 agent 工具。
- **请求**：只接受 `{workspaceId, limit}` 两个字段。`workspaceId` 必须是原生工作区注册表中的稳定 id（非路径型；引擎会再核对）；`limit` 必须是 ≥1 的安全整数（项目名额本身不设人为小上限；每队 `maxWorkers` 另有 64 结构安全上限，实际并发由 DSH 原生容量约束）。多余字段 422 `project_parallelism_invalid_argument`；坏 id/路径 422 `project_parallelism_invalid_workspace`；坏 limit 422 `project_parallelism_invalid_limit`；未注册 422 `project_parallelism_unknown_workspace`。
- **成功**：200 `{ok:true, changed, workspaceId, limit, previousLimit, previousConfigured, configured:true, updatedAt, updatedBy, projectCapacity, ledgerRecorded?, ledgerError?}`（`projectCapacity` 同 `GET /api/state` 工作台 `projectCapacity` 的只读投影，字段见 `state-files.md` §4.6）。**同值幂等**：`changed:false`，不写盘、不记账，不返回 `ledgerRecorded`。实际变更先原子写 0600 的 `project-parallelism.json`，再追加账本 `project.parallelism.updated`；`ledgerRecorded` 如实反映 append 成败，append 失败不回滚已落盘配置并附 `ledgerError`。
- **失败**：读取配置损坏 → 409 `project_parallelism_state_invalid`（不修改、不删除原文件）；只读/隔离/已释放实例 503 `state_read_only`；无运行期目录 503 `state_dir_unavailable`；engine 缺方法 503 `project_parallelism_unavailable`；注册表不可用 503 `project_parallelism_workspace_unavailable`；注册表核对抛错 503 `project_parallelism_workspace_check_failed`；写盘失败 503 `project_parallelism_write_failed`（无已生效变更）；账本 append 不会把成功写盘改判失败。
- **边界**：只影响本项目之后新增常驻团队准入（active/draining 计数；retired、临时会话、Session 内 DSH 原生 subagent 不占）；调低不杀既有团队/在飞，只在达到/超过当前限额时拒绝新增；既有超限仍可调高/调低，不是只读。单实例内同一 workspace 的 `teamHire` 与 setter 串行；不同 workspace 的 `teamHire` 不互阻，但 setter 因共享 `project-parallelism.json` 整表文件锁会跨 workspace 短暂串行（必要）。锁只覆盖 `teamHire`/`setProjectParallelism`，`teamAssign`/`teamFire`/`teamResize` 未并入（残留风险），且进程内锁不跨进程/多实例，无超时。不改 campaign、DSH 会话或工作区注册。项目容量只读投影与 `editable` 规则见 `state-files.md` §4.6；本轮复验/未验项见 `docs/implementation/PROGRESS.md` 顶部。

## 6. 错误码速查

| HTTP | 常见 code | 触发 |
| --- | --- | --- |
| 400 | `invalid_json` / `id_required` / `target_dir_required` / `models_required` / `invalid_request` | 入参缺失/畸形 |
| 403 | `forbidden`（无 code）/ `*_requires_human` / `human_grant_required` / `execution_agent_no_cross_workspace`(工具侧) / `message_id_required` / `forged_source`(工具侧) / `projectOwner_session_revoked`(W85) / `rebind_not_allowed`(W85) | 鉴权、人类身份不足、agent 代签；已撤销 session 再认领项目负责人名册；非授权调用者试图换绑 supervisor |
| 404 | `campaign_not_found` / `revision_not_found` / `manual_not_found` / `not_found`(无 code) | 资源不存在 |
| 409 | `constraint_conflict` / `scope_expanded` / `stale` / `conflict` / `projectOwner_exists`(工具侧) / `projectOwner_generation_conflict` / `challenge_expired` / `already_accepted` / `projectOwner_live`(W59) / `projectOwner_state_stale`(W59/W85) / `projectOwner_fenced`(W85) | revision/scope/名册代际/签字过期/重复交付冲突；W59 删除活体项目负责人；W85 撤销 CAS 过期或名册被别的实例推进 |
| 413 | `body_too_large` | >512 KiB |
| 422 | `invalid_operation` / `base_revision_required` / `write_mode_required` / `invalid_target_dir` / `target_dir_must_be_absolute` / `export_not_confirmed` / `target_outside_workspace` / `no_open_question` / `invalid_action` / `invalid_request` / `attach_unsupported_mode` / `workspace_key_invalid`(W59) / `projectOwner_invalid`(W59/W85) / `projectOwner_revoke_not_confirmed`(W85) | 语义校验失败；W59 隐藏键或项目负责人删除参数非法；W85 撤销参数非法/未显式确认 |
| 500 | `internal_error` / `export_failed` / `attach_write_failed` / `ui_hidden_write_failed`(W59) / `projectOwner_remove_failed`(W59) / `projectOwner_revoke_failed`(W85) | 未捕获/导出/纳管落盘失败；W59 隐藏表写失败或名册删除未预期异常；W85 撤销未预期异常 |
| 501 | `export_unimplemented` / `constraints_unimplemented` / `not_implemented`(工具侧，方法缺失兜底) | engine 未提供能力（诚实失败；0013 的 7 个工具方法已实现，见 `tool-schemas.md` §19.1） |
| 502 | `engine_invalid_response` | engine 返回非对象 |
| 503 | `manuals_unavailable` / `state_read_only`(W59/W85) / `state_dir_unavailable`(W59) / `state_write_failed`(W59/W85) / `projectOwner_remove_unavailable`(W59) / `projectOwner_revoke_unavailable`(W85) | 手册仓库不可用；名册操作实例只读/无状态目录/落盘失败（已回滚）/引擎未提供删除或撤销能力 |

价值观端点补充（2026-12-21）：422 `invalid_values`、400 `values_action_invalid`、403 `values_write_requires_human`、503 `state_read_only` / `values_unavailable` / `values_dir_unavailable` / `values_write_failed`，定义见 §5.15。

并行度端点补充（2026-12-22）：422 `project_parallelism_invalid_argument` / `project_parallelism_invalid_workspace` / `project_parallelism_invalid_limit` / `project_parallelism_unknown_workspace` / `project_parallelism_invalid_table`；403 `project_parallelism_requires_human`；409 `project_parallelism_state_invalid`；503 `state_read_only` / `state_dir_unavailable` / `project_parallelism_unavailable` / `project_parallelism_workspace_unavailable` / `project_parallelism_workspace_check_failed` / `project_parallelism_write_failed`，定义见 §5.17。

## 7. SSE：`GET /api/stream`

- **鉴权独立于普通 REST**：先判断 ticket（`?ticket=`，一次性、短时、内存 Map，默认 60s）；无 ticket 时接受 `x-agent-cluster-token` 头或连接层兜底；**query 里的长期 token 一律拒绝**（`403 stream_ticket_required`），无效/已用/过期 ticket → `401 stream_ticket_invalid`；其余 403（`server.js:820-860`）。
- 事件：`hello`（`{ok, route, at}`）、`campaign`（campaignSummary/变更投影）；每 15s 注释心跳；客户端写缓冲 >1MB 直接断开（慢消费者不拖垮宿主）。
- 面板优先 SSE，断开后降级轮询；节点跳转仍走 DSH 原生会话 id。

## 8. 已知不一致 / 实现味道（不要当契约用）

1. `GET /api/campaign` 缺 id/不存在时返回 **数字 code**（`code:400` / `code:404`），其余端点都是字符串 code。
2. 未知路由 404 体没有 `code` 字段。
3. `GET /api/state.models` 是数字（条数）；模型目录在 `GET /api/models.catalog`。
4. `GET /api/campaign` 的 `events` 来自 `campaign.events`，多数 campaign 为空数组（事件真源是 `ledger`）。
5. `revisions.history` 依赖的 `revision`/`constraint.*` 事件 kind 未实现，故通常只有 `campaign.constraint` 一条链（§9）。
6. 缺 `GET /api/approvals`、`GET /api/metrics`、`GET /api/health`（0003 提案里有，未实现）。
7. `duty.items[].dueAt` 恒为 `null`：源条目只有 `nextWakeAt`/`ackDeadline` 两个时间字段，视图层取的是不存在的 `dueAt`（面板当前不依赖它；修不修由后续版本定，改成 `nextWakeAt` 前别当契约）。
8. 交付裁决（accept/reject）与签字回执（cluster_ack）**没有 REST 写端点**，只有工具通道；面板「待验收/待签字」卡是只读展示 + 引导到会话回执。**例外**：P0 汇报的「已读确认」有 `POST /api/reports/ack`（只解决停批，不等于批准动作）。
9. `campaign.status="delivered"` 不在 `RECENT_ALWAYS_STATUSES`（`running/listening/awaiting-human/planned/planning`）里：交付后 24h 内靠 `updatedAt` 落在 `recent`，超过 24h 会掉进 `history`，而它并不是终态。等裁决的任务因此可能从「近期」消失（面板待验收视图仍能从全量拿到）；修法是把 `delivered` 加进白名单（属 server.js，不在本文档单元）。

## 9. 与 0003 提案的差异（按实现记录）

| 0003 提案 | 现行实现 |
| --- | --- |
| `/api/state` 含 `seat/health/attention/router` 四投影 | 只有 `seat/attention/queue/usage/settings`；无 `health/router` |
| 独立 `/api/approvals` 读端点 | 无；审批在 campaign detail 与 state.attention |
| `/api/start` 回完整 campaign | 只回 `id` + `summary`（W19，避免大包） |
| `/api/campaign` 允许大数据包 | `lean=1` 省略 `manualText`；`limit` 上限 200；默认 80 |
| 约束 GET 用 `effective` 字段 | 同时给 `active` 与 `effective`（`effective` 由 active 回退） |
| 约束历史来自 `constraint.added/superseded` 等事件 | 这些 kind 未实现；历史目前只有 `campaign.constraint` |
| `plan.revision.*` 事件 | 未实现；revision 只在 campaign 投影与 `campaign.constraint` 里 |
| token 可长期放 query | 仅旧 REST 兼容；SSE 必须 ticket |

0003 仍位于 `docs/specs/proposed/`（未归档），因为上述差异与剩余 P2 尚未收敛；归档前不得把提案字段写成本文事实。

## W65 补充（2026-12-17）：`GET /api/state` 只读 `decisionDesk`

- **新增顶层字段**：`GET /api/state`（`scope=all|recent|history`、`supervisor`）响应新增 `decisionDesk`，与 `campaigns/attention/duty/ledger` 同一可见范围；仅 GET 只读附带，不新增路由、不改既有一字段，不改 `/api/approve`、`/api/answer`、`/api/reports/ack`、`/api/control`。不写账本/state/project-owners/duty/缓存文件，不新增持久化文件、环境变量或定时器/tick 工作。
- **实现归属**：`lib/server.js state()` → `decisionDeskView(engine,{now,scope,campaignIds:campaigns.map(id),supervisor})`；`lib/engine.js getDecisionDesk(options)`。旧引擎/测试桩没有 `getDecisionDesk` 或调用异常 → `decisionDesk: null`（绝不使 `/api/state` 失败）。
- **形状（version 1）**：
```jsonc
{
  "version": 1, "ready": true, "generatedAt": "<ISO>", "scope": "all|recent|history",
  "pending": { "sign": [], "ack": [], "decide": [], "accept": [] },
  "counts": { "sign": 0, "ack": 0, "decide": 0, "accept": 0, "actionable": 0 },
  "recentDecisions": [], "recentLimit": 30, "recentHasMore": false,
  "scannedSeq": 0, "totalScanned": 0
}
```
- **pending 条目（全部白名单重建；无可选字段则省略，不填空串冒充）**：
  - 审批：`{key,campaignId,kind:"approval",itemId,title,whyCode,risk,actionable:true,requestId?,deadline?,canConversationDraft:false}`；`itemId=approval.requestId||grantId||id`；`risk` 仅 `r0|r1|r2|r3`（缺失/非法回落 `r2`）；`whyCode:"irreversible-sign"`（r3）或 `"approval-pending"`；只收 `state==="pending"` 且未过 `expiresAt` 的审批。
  - 问题：`{key,campaignId,kind:"question",itemId,title,whyCode,actionable:true,reversible,options?,deadline?,canConversationDraft}`；`itemId=question.id`；`whyCode:"irreversible-sign"`（复用 `signingRequiredFor`，异常保守视为签字）或 `"question-open"`；只收 `state==="open"` 且未过期；`reversible` 仅 `question.reversible===true` 为 true，否则 false；`options` 仅在非签字时给出，最多 12 项 `{label,value}`（label 经 `safeDecisionLabel`，空则用安全化的 option id/value；value 优先合法 `/^[A-Za-z0-9][A-Za-z0-9_.-]{0,31}$/` 的 option.id，否则 option.effect）；`canConversationDraft = !signing && question.deferral!==true && question.reversible===true && options.length>0`。签字问题不带 options；是否可会话草稿由 `canConversationDraft` 明示。
  - P0 回执（**kind 实际为 `"ack"`，不是 `report`/`delivery`**）：`{key,campaignId,kind:"ack",itemId:<reportId>,reportId,title,whyCode:"p0-ack",ackState:"unacked"|"gate-blocked"|null,requiresAck,escalated,ackUnblocks,actionable:true,deadline?}`。直接读非终态 campaign 的 `reports[]`：仅 `kind==="p0"` 且 `id` 非空且 `ackState` 为 `unacked`/`gate-blocked`/缺省或 null（旧 P0 即使 `ackState`、`requiresAck` 两字段全缺也纳入，与 `ackReport` 可补确认一致）；`acked`/`superseded`/未知状态排除。`requiresAck=report.requiresAck===true`；`deadline` 取合法 `report.ackDeadline`；`escalated` 只读内存 duty：同 campaignId、`kind==="p0.unacked"`、`state==="escalated"||"frozen"`，若 duty `payload.reportId` 存在须与 reportId 精确相等，无 payload/reportId 才退 campaign 级；`ackUnblocks = ackState==="gate-blocked" && campaign.blocked.code==="REPORT_GATE"`。**过期/超时仍列出**（`unacked+requiresAck` 未 guard 标到期，`ackDeadline` 不是排除条件）。
  - 待验收（**kind 实际为 `"accept"`**）：`{key,campaignId,kind:"accept",itemId:"delivery",title,whyCode:"delivery-pending",deadline:null,actionable:true,deliveredAt?}`；来自 `deliveryOf(campaign)` 或 `campaign.delivery`，仅 `status==="delivered"||delivery.state==="delivered"` 且 `delivery.state` 非 `accepted|rejected`。
  - `key = sha1("kind:campaignId:itemId").slice(0,16)`（DOM 只放该 opaque key；`campaignId/reportId/itemId` 仅供模板/操作，不进属性）。排序：`sign`（r3 审批先，其后签字问题；各组按 deadline 升序、缺 deadline 排后，再按 key）；`ack`（`ackUnblocks` 先 → `escalated` → `requiresAck` → 其余；再 deadline/key）；`decide`（deadline/key）；`accept`（`deliveredAt` 早→晚，缺者后，再 key）。`counts` 为四桶长度，`actionable=sign+ack+decide+accept`。
  - **排除项**：终态 `completed/cancelled/failed`（队列层）；`delivered` 仍可为 `accept` 桶；已过期的审批/问题、已答/已关闭、`deferred/info`、旧 acked duty、`node.failed/campaign.blocked/projectOwner.absent/awaiting-human` 技术 duty、已取消残留审批、projectOwner.nudged 等一律不进 `decisionDesk.pending`。
- **`pending[].title` / `options[].label` 隐私**：`safeShortTitle`/`safeDecisionLabel` 统一 NFKC + 剥控制符/零宽/方向控制符；整段剥 scheme URL、真实 campaignId、以及含 `/ \\ ~` 的路径片段；按显示宽度截断（title ≤40 宽，label 同理）；空标题回落 `未命名任务`。投影不含 objective/report/question/answer/scope/evidence 正文、路径、sessionId、projectOwner_/session 原始 ID、token、hash、principalId、messageId。`pending` 的 `key` 为不可逆哈希。
- **`recentDecisions`**：只包含 `isHumanDecision===true` 的人类既有账本事件，新→旧，最多 `recentLimit`（缺省/上限 **30**；`options.recentLimit` 仅供内部/测试传 ≤30）。本版实现**不把** `approval.self-decided`/项目负责人代理/系统事件放进 recent（`actorKind` 实际仅 `"human"`，`via` 实际为 `panel|conversation|legacy`）；分类器 `classifyDecisionLedgerEntry` 是纯函数，仍可产出 `projectOwner|system|unknown`、`self|unknown` 等非人类分类供测试/后续使用，但 `_decisionDeskIngest` 只缓存人类条目。每条字段：`{seq,at,kind,campaignId,title,result,actorKind:"human",via:"panel"|"conversation"|"legacy",isHumanDecision:true,risk?}`。
  - `kind` 为事件族白名单：`approval.granted`/`approval.self-decided` → `approval`；`question.answered` → `question`；`campaign.report.acked` → `report`；`campaign.accepted`/`campaign.rejected` → `delivery`。其他 ledger kind 丢弃。
  - `result` 枚举：`approved`（approval.granted；self-decided 固定 `self-decided` 但不会入 recent）、`approved|revised|abandoned|answered`（question.answered：payload.effect approve/approved→approved，revise/revised→revised，abandon/abandoned→abandoned，其余→answered）、`acked`（report.acked）、`accepted|rejected`（delivery）。
  - 来源判定（证据不足宁可不认，绝不把代理/未知来源写成人）：`approval.granted` 有 `payload.actor` 且 `actor.kind==="human"` → human/panel；无非 human 的 `actor.kind`（integration→system 等）不入 recent；无 actor 时 `payload.selfDecided===true` → projectOwner/self（不入）；无 actor 且 `payload.approver` 匹配 `^(human|owner|user)(:|$)` → human/legacy。`question.answered`：`actor.kind==="human"` → human/panel；无 actor 且 `payload.by` 匹配 human/owner/user 前缀 → human/panel；否则 projectOwner/self 或 system/self 或 unknown/unknown（均不入 recent）。`campaign.report.acked`：`payload.via==="conversation"` 或 `ackBy` 匹配 `/^human:message:/i` → human/conversation；`ackBy` 匹配 `/^user(:|$)/` 且无会话证据 → unknown/unknown（不入）；`ackBy` 匹配 human/owner/user 前缀 → human/panel；其余 unknown/unknown。`campaign.accepted|rejected`：`payload.by` 为 `user:*` 时有非空 `payload.messageId` → human/conversation，无 messageId → unknown（不猜）；`by` 为 human/owner/user 前缀 → 有 messageId 为 human/conversation、无则 human/panel。`title` 取 campaign.objective 的 `safeShortTitle`，拿不到时 `未命名任务`；`risk` 仅 approval.granted 且白名单内透出。`seq/at` 原值。`payload` 的 scope/inputHash/answer/text/objective/approver 原串/actor.principalId/messageId/evidence 等全部丢弃。
  - 每 campaign 在内存保留最近 30 条人类决策 ring 与历史总数 `count`；按本次可见集合合并后按 seq 降序取最新 `recentLimit` 条。`recentHasMore = 可见集合人类决策总数 > 返回条数`。`scannedSeq` 为已扫描到最后一条合法连续账本行的 seq（空/失败为 0），`totalScanned` 为该轮完整扫描/增量累计的行数（空/失败为 0）。`generatedAt = new Date(engine.nowMs()).toISOString()`。
- **懒扫描与缓存语义**：缓存 `_decisionDeskCacheState` 仅挂当前 engine 实例内存，按账本路径区分；首次读取 `state()` 时触发后台异步流式单遍扫描（`createReadStream` 64KiB 块、行缓冲、逐行 JSON parse + seq 连续校验；不整文件常驻、不驻留全量对象）。扫描未完成 `ready:false`（`pending`/`counts` 仍同步实时给出，`recentDecisions:[]`、`recentHasMore:false`、`scannedSeq:0`、`totalScanned:0`）；不阻塞 HTTP 其余字段/tick。完成后按 `scannedOffset` + 未完成行 partial 增量读取新尾部；inode 变化、文件截断（size<offset）、mtime 变化而无增量、seq 缺口、坏行/坏 JSON → 清缓存重置重建（`ready:false` 直至重建完成）；累计失败后 1500ms 退避重试；账本不存在/空 → `ready:true` 空结果（真实 0 条）。**任何扫描异常只降级 `decisionDesk`（server null 或引擎 fallback `ready:false` 零值结构），绝不影响 `/api/state` HTTP 200 与旧字段/旧面板。**
- **只读与既有写 API 语义澄清**：W65B 不调用写方法；`pending` 的过期过滤是读视图，不改审批/问题状态。`POST /api/reports/ack {campaignId,reportId}` 仍是面板已验证人类同源入口（`via` 未传，`ackBy` 为 `human:…` 归类 panel）；`unacked|gate-blocked|旧 null` 可补确认（含 `ackDeadline` 已过），`superseded/acked` 不再可确认（`acked` 幂等已确认，`superseded` 409 `report_not_ackable`）；确认只写 `campaign.report.acked` + `ackState/ackAt/ackBy/ackMessageId?/ackVia?`，仅当该报告是 `blocked.code==="REPORT_GATE"` 的闸门时才清闸并 `campaign.resumed`；r385 `finalize_blocked` 不因此续跑。

- **面板侧消费口径（W65 红队后终版）**：仅 `version===1 && ready===true` 且结构合法时整体消费 live，否则 fallback；复制模板只用于 report/ack 的确认回复，不自动 ack、不发 `/api/control`。`buildReportAckReply` 白名单 `ackState ∈ undefined|null|"unacked"|"gate-blocked"` 且 `actionable!==false && acked!==true && superseded!==true`，**不因 `ackDeadline<=now` 隐藏**（到期只是催办/停批计时）；普通问题草稿严格 `reversible===true` 等白名单。终版验证：`decision-desk.test.js` 8 pass；W65A 面板合计 321 pass（`panel-model` 146 / `panel-source` 170 / `panel.test` 5）；全量 `gate.sh --quick` **1561 tests / 1561 pass / 0 fail / 82 suites**；`lib/client.js` **838189 bytes**（SHA-256 前缀 `966a00c1ef7838c94de3c612`；HEAD `3f9868b` + 未提交工作树）。
- **红队与最终隔离 smoke**：`w65-redteam` 复核关闭（P0-1/P1-1/P2-1 全闭环，lead 两处补充正确，无新增必须修缺陷；红队亲跑 panel-model+panel-source 316 pass，不含 panel.test 5 条，三者合计 321 与 lead gate 一致）。最终隔离 smoke（client 838189 B，SHA-256 前缀 `966a00c1ef7838c94de3c612`；HEAD `3f9868b` + 未提交工作树）：V2 fallback PASS（内存 fetch 拦截移除 decisionDesk+合成夹具、真实刷新；没有新增/修改任何 API）；V1 最终 live 部分 PASS（r385 待回执卡 NOT_EXERCISED：旧版在隔离克隆已确认致最终快照 counts.ack=0，非产品 FAIL；830018/831623 旧构建曾 PASS）；V3 375px 窄屏 NOT_EXERCISED。证据 `/tmp/ac-w65-20261217-213338/evidence/REPORT-final-838189.md`、`final-fallback-assertions.json`、`final-state-r385-fixture2.json`。

## W67/W68 补充（2026-12-18，0021）：只读响应追加字段，无新路由

- **无新增/删除/改语义路由**；仍 `GET /api/state?scope=all`、`GET /api/campaign?id=&lean=1&limit=200` 等。`GET /api/state` 的 `campaigns[]` 摘要追加 `maxFixRounds/currentFixRound/fixRounds[]/fixRoundSummary/teams[]`；`GET /api/campaign` 的 `topology.nodes[].teamRole/teamSize/team`。详见 `panel-projection-v3.md` 与 `ledger-events.md` W67/W68 补充。
- 写操作仍走既有 `/api/control`；修复轮由引擎在独立验收质量拒绝时自动推进，团队由 lead 节点运行时自动登记，均不新增人类控制动作。账本 `payload.team` 等原始明细不经新接口暴露。

## W69–W71 补充（2026-12-18）：W70-2/W70-3 新路由与 `/api/state` 追加字段

- **W70-2 新路由（仅同源已验证人类）**：
  - `POST /api/campaign/archive`、`POST /api/campaign/unarchive`、`POST /api/campaign/abandon`：body `{campaignId|id, reason?, confirmed?}`（`confirmed:true` 仅放弃用，只记录面板二次确认事实）；身份只来自入口 `requestActor`，`requireVerifiedHuman(actor,"archive_requires_human")`，body 自证被忽略。响应白名单 `campaignId,archived,unarchived,abandoned,archivedAt,archivedBy,unarchivedAt,abandonedAt,status,reason,note,confirmed`；失败按引擎结果 403 `human_only`/`read_only`、404 `campaign_not_found`、409（`campaign_terminal`/`not_archived`/`legacy_archive_unsupported`/`campaign_in_flight` 等）、422。解档不自动 resume；归档不改 status、可逆、不删账本/证据。
  - `/api/control` 对 `action∈{archive,abandon,unarchive}` 返回 **403 `{ok:false,code:"human_only",…}`**（即使带人类身份也不在该通道开放）；无 agent 工具可写归档。只读建议 `archiveSuggestions[]` 只经 `cluster_list/cluster_status/cluster_observe` 工具输出，不新增 REST。
- **预算人工路由 `POST /api/campaign/budget/adjust`（W70-3→W87，仍仅同源已验证人类）**：body 须对象 `{id|campaignId,maxTotalTokens?,maxWallMs?,reason(必填≤500),confirmLower?}`（只允许这些键）；`requireVerifiedHuman(actor,"budget_adjust_requires_human")` 且 `actor.kind==="human"`，否则 403 `{ok:false,code:"budget_adjust_requires_human",…}`。成功 200 返回 `adjustBudget` 结果 `{ok:true,code:"budget_extended"|"budget_lowered"|"budget_cleared",campaignId,budget:budgetSummary,kind,revision,actorKind,principalId,before,after,reason,unblocked,reblocked,unblockedFrom,observation,report}`；失败 `{ok:false,code,error,details?}` + 状态码：404 `campaign_not_found`、409 `campaign_archived`/`campaign_terminal`/`budget_lower_confirm_required`/`budget_still_exceeded`/`instance_read_only`、422 `budget_invalid`/`budget_not_enabled`。提交**绝对新上限**；W87 起 token 为软治理（可 set/raise/lower/`null` 取消；调低不需确认、不清墙钟硬 latch），`maxWallMs` 仍硬：降低且新墙钟上限≤已耗墙钟需 `confirmLower:true`、提高仍≤已耗墙钟 409 `budget_still_exceeded`；只清变化的预算 latch/复位变动维 warning，不清 pause/其他 block/P0、不重试 failed、不重启被打断 attempt、不清计数/不移起点。本项目负责人自管走专用工具 `cluster_budget`（见 `tool-schemas-v3.md`）；`/api/control` 对 `action∈{budget_adjust,adjust_budget,budget,budget/adjust,extend_budget}` 仍返回 403 `budget_adjust_requires_human`。
- **`GET /api/state`（W70-1/W70-2）**：`campaigns[]` 每行追加状态投影 `schemaVersion,effectiveSchemaVersion,blocked,blockedReason,blockSeq,blockedHistoryCount,lastBlockedAt,category,nextAction,nextActions,retryable,acceptance,canary,currentError,fixRounds`（只含当前 block/currentError；读时归一副本）；归档字段 `archived(boolean),archivedAt,archivedBy,archivedReason`，顶层 `archivedCount`。**默认只返回未归档**，`includeArchived=1|true|yes`（别名 `archived`）才附带归档行；dashboard/attention/counts/usage/queue/supervisors 只按未归档活动集合计算。`duty` 只列 open/sent/escalated，`p0.unacked` 的 `payload={reportId,ackDeadline}` 现查最新未签 P0；软态（`softAckAt/softAck`）不改变未签指标/筛选。`POST /api/reports/ack` 仍是面板强回执入口（见上文 W65/W70-1）；口语软态不经 REST，只经项目负责人工具 `cluster_report_soft_ack`（仅登记项目负责人会话可调用，返回 `verifiedHumanAck:false, ackVia:"chairman_chat", dutySoftAcked, ackState:"unacked"`）。
- **W71（已合 main：核心 `c1232f7`、收尾 `7908b8a`；最终 `62eb2cb`）**：`/api/state` 顶层追加只读 `runtime:{version:"0.2.0",defaultsVersion:"2026-12-18.1",skillVersion,capabilities:{topologies,presets,clusterRunFields,policyFields,deprecatedPolicyFields,planSchemaVersion:4,skillVersion:"10"},skill:{status,installedVersion}}`；复用 `/api/state`，不新增端点；本机已安装 SKILL 仍 v9，`skill.status` 预期 `stale`（重装后 `current`）。第二轮时点 UI 已知缺口（第三轮 `9ddddee` 已补齐，见文末第三轮补充）：`/api/campaign` 详情未投影派生 `category/acceptance/blockedHistory/currentError`（前端从 `/api/state` 同 id 补齐）；`nodePage.nodeView` 无 `currentError/retryHistory`/派生 verdict；`dutyView` 仅活动项未投闭环。

## 第三轮补充（2026-12-18，最终 main `8161a33`）：W70 投影补齐与完成闸门（additive）

- **`GET /api/campaign` 详情（`9ddddee`/`0022575`，additive，旧字段保留）**：追加 `schemaVersion,effectiveSchemaVersion,blocked,blockedReason,category,blockedCategory,nextAction,nextActions,retryable,blockSeq,blockedAt,lastBlockedAt,blockedHistoryCount,blockedHistory,acceptance,canary,fixRounds,currentError,archived,archivedAt,archivedBy,archivedReason,currentDutyCount`（第四轮追加 `deliveryGate,plan`，见下）。`blockedHistory` 仅摘要白名单（`blockSeq/category/code/reason/nodeId/at/clearedAt/clearedCause/clearedReason/retryable`，最多 20 条）；`archived/archivedAt/archivedBy/archivedReason` 此前已由 `/api/state` 行提供，详情同步。第二轮条目所述「详情未投影派生字段」缺口已关闭。
- **节点检查器 `nodePage.nodeView`（`9ddddee`）**：追加 `currentError`、`lastError`（`{message≤500,attemptId≤120,at≤60,reason≤120}|null`）、`retryHistory`（最多 20 条：`attemptId/at/reason/message`）、`derivedAcceptance`、`verdict`（`passed|rejected|pending|not_run` 等安全摘要）；不返回原始 evidence/路径/payload。
- **`GET /api/state`（`9ddddee` + `c69f1b6`）**：行新增 `deliveryGate:{ok,code,error,independent,mode}`；派生改用完整快照 `engine.store.getCampaign(id)`（`engine.list()` 索引摘要 units 为字符串，不能用于验收计算）；`duty` 视图追加只读 `closed[]`（最多 50 条：`id,kind,state,priority,workspaceId,campaignId,revision,attempts,createdAt,updatedAt,dueAt,ackDeadline,resolvedBy,resolvedAt,resolvedReason,softAckAt,payload:null`）、`closedCount`、`closedLimit:50`、`closedTruncated`；`closed` 不进 `items`、不写队列、不提供复活/审批后门。
- **完成闸门失败响应（`c69f1b6`/合并 `6370bfc`）**：`engine.deliver` 与人类验收 `engine.accept` 均先过 `deliveryGate`；不通过返回 409 `{ok:false,code,error,acceptance[,delivery]}`，不写状态/账本。失败码 `units_failed`、`verification_rejected`、`verification_pending`、`requirements_empty`、`verification_required`、`verification_incomplete`、`acceptance_incomplete`（legacy 未全 accepted）；显式 `lead-self`（`verify:false`）仅非独立口径允许交付（`ok:true, code:"lead_self"`, `independent:false`，verdict 永不 `passed`）。
- **测试**：新增 `tests/w70-projection.test.js`、`tests/completion-gate.test.js`（6 例）；最终 main `8161a33` gate 1725/88。`/api/control` 不新增 archive/budget 动作；无 agent 写入口。

## 第四轮补充（2026-12-18，基于 main `a1d2043`）：详情完成闸门与 W71 plan 白名单投影（additive）

- **`GET /api/campaign` 详情**：`campaign` 顶层（及其 `summary`）新增 `deliveryGate:{ok,code,error,independent,mode}`，与 `/api/state` 行同一 `deriveCampaignState` 来源、同形状；新增只读 `plan` 投影 `{preset?:{id,version?},defaultsVersion?,canary?:{requested?,effective?,reason?},maxFixRounds?,maxFixRoundsSource?,verify?}`（仅从 `campaign.plan` 白名单提取；`maxFixRounds` 在旧快照可从 campaign 顶层取，来源缺省 `legacy`；不含 applied/sources/capacity/policy/budget/units/warnings 等内部字段）。无 `plan` 的旧快照返回 `plan:null`，不伪造新默认。顶层派生 `canary:{state,reasons[]}` 语义不变，不被 `plan.canary` 覆盖。
- **`GET /api/state` 行**：同步追加 `plan`（与详情同源、同形状，旧快照 `null`）；此前已有的 `deliveryGate` 形状不变。
- **面板**：验收徽标旁显示 `独立验收：否（非独立验收）`（`acceptance.independent===false` 或 `verificationMode==="lead-self"`，且该口径永不显示 passed）与 `不可交付：<code>（reason 短标签）`（`deliveryGate.ok===false`，带 `data-delivery-gate-code`）；live 从 `/api/state` 行进入详情时白名单补齐 `deliveryGate`/`plan`；旧快照缺字段不渲染新徽标/plan 行，`maxFixRoundsSource` 缺失的旧计划显示「旧版默认」。
- **测试**：`tests/completion-gate.test.js` 详情 `deliveryGate` 同源 + `lead-self` 非 passed；`tests/w70-projection.test.js` 详情/state 行 `plan` 同源白名单、顶层派生 `canary` 不被覆盖、旧快照不伪造默认；`tests/panel-source.test.js` 非独立/不可交付徽标与 live plan 回退渲染。

## 第五轮补充（2026-12-18，W72 原生子代理自动纳管）：只读内存投影与两条管理 POST（additive）

- **`GET /api/state` 的 `project-owners.workspaces[].primary` 与 `GET /api/projectOwners`**：新增只读 `nativeSubagents`（旧字段不删不改）。形状：`{status:"ok"|"unknown"|"unavailable", reason:string|null, observedAt:number|null, ttlMs:number, residentCount:number|null, executingCount:number|null, nodes:[{id,parentId,depth,path,name,label,mode,activity:"running",live:true,executing:boolean,startedAt:number|null}]}`（以实际投影为准）。仅 active primary 项目负责人的当前存活原生子树，**不写 campaign/ledger/state、不新增 node/unit、不计验收/容量分母**；无 `unassigned` 计数（无法映射的 root 不扫描、不报 0）。`status!=="ok"` 时 `residentCount/executingCount` 为 `null`（未知），不是 0；`nodes[]` 不列 inactive 历史。
- **`/api/state` 取数时机**：读取时对当前 active primary 项目负责人树做 TTL（12s 默认，可由 manager 注入）对账；同 root 并发 `listDescendants` single-flight；`/api/projectOwners` 同源同 manager。`subagent/start|end` 内存事件实时增删（end 仅当前 `runId` 精确匹配时删除，对账后 runId 未知则置脏待对账、不猜删）。缓存仅在进程内存，重启/重载只由 `listDescendants` 补当前 resident。
- **去重**：campaign 各 node/sessionId、TeamRegistry 受管 lead/成员/rejected、`campaign.observedSubagents` 及 supervisor/singleInterface 等受管会话先剔除；受管节点整棵子树不计原生。原生树与 `observedSubagents` 重叠时只显示一次。
- **`POST /plugins/agent-cluster/api/native-subagent/message`**：同源 + 既有面板鉴权 + `requireVerifiedHuman`。body `{projectOwnerSessionId,targetSessionId,message}`；服务端重新校验 projectOwner 为 active primary、target 是当前该项目负责人树内 live 节点、sender agent 精确 live；`message` 非空字符串、trim 后 ≤4000 字、CRLF→LF、拒绝控制字符。成功 `{ok:true,accepted:true,projectOwnerSessionId,targetSessionId,messageId:string|null}`；实际调 `ctx.subagents.sendMessage(projectOwnerAgent,targetId,[{type:"text",text}],{signal})`。错误 400 `invalid_request`、409 `native_projectOwner_not_active|native_target_not_live|native_send_failed`、503 `native_unavailable`。不持久化消息。
- **`POST /plugins/agent-cluster/api/native-subagent/interrupt`**：同源 + 鉴权 + `requireVerifiedHuman`，body 同上不含 `message`；调 `ctx.subagents.interrupt(targetId,{kind:"ancestor",agent:projectOwnerAgent})`；成功 `{ok:true,accepted:true,dispatched:true,projectOwnerSessionId,targetSessionId}`，仅表示停止请求已发出——**不保证立即停止，不级联其子代理，不返回 stopped 语义**。错误同上（409 `native_interrupt_failed`）。
- **不变**：既有错误 JSON 格式、`/api/state` 其它字段、`/api/bootstrap`、`cluster_*` 工具（无新增便捷接口）；`effectiveK`/capacity 四项**未**约束原生执行，明确后续。范围/风险见 `docs/specs/archive/0023-native-live-subagent-auto-manage.md`。

## 0045 补充（2026-12-28）：首屏项目级总览只读端点（additive）

- **新增三个只读 GET（不改旧 `/api/state` 契约）**：`GET /api/workbench`、`GET /api/workbench/project?id=<projectId>`、`GET /api/workbench/seat`。三者均走既有回环 + 同源 + token 鉴权，无新写路由、无 agent 工具、无 SSE/新 revision。
- **`GET /api/workbench`（项目总览首屏）**：响应 `{ok:true,version,route,generatedAt,workbench,hiddenProjects,uiHiddenCorrupt,projectOwners,values,standingRules,runtime,seat,includeArchived}`。`workbench` 含 `version/generatedAt/projects/counts:{projects}/sources`；`projects[]` 只含项目级事实：`id/workspaceId/workspacePath/name/goal/stage/owner/northStar/outcomeMetrics(≤3)/funnel/summary:true`。不携带 `activeWork/allWork/humanDecisions/teams/reports/latestEvidence/finalResult/nextAction/projectCapacity/counts` 及 `workCards/tasks`。顶层不携带 `campaigns/ledger/duty/decisionDesk/queue/supervisors` 等旧重载荷；`seat` 为 `{attention,running,campaigns}`（口径见下）。首屏不调用 `stateCore`/`engine.list`，不扫描完整 campaign、团队汇报、账本或构建工作卡；项目来源为项目负责人名册、项目种子、指标与工作区注册表，不从历史 campaign 临时生成无主/孤立 UUID 项目。`stage` 由已读取的 campaign 摘要索引按工作区判定（`待真人决定/有受阻工作/待独立复核/进行中/空闲`），摘要不可用时为 `null`；隐藏项目在生成投影前剔除。
- **`GET /api/workbench/project?id=<projectId>`**：成功 200 `{ok:true,version,route,generatedAt,project}`，`project` 为该 id 的完整 ProjectCard（含 `allWork/activeWork/goal/outcomeMetrics/funnel/finalResult/reports/latestEvidence/projectCapacity` 等），不带 `summary:true`。id 缺失/空白/超长/含控制字符 → 422 `{ok:false,code:"invalid_project_id",error}`；项目不存在**或已隐藏** → 404 `{ok:false,code:"project_not_found",error:"项目不存在或已隐藏"}`，两者同文案同响应、不回业务内容、不泄漏存在性。查找只在本次可见投影内进行。
- **`GET /api/workbench/seat`（角标极小载荷）**：200 `{ok:true,version,route,generatedAt,seat:{attention,running,campaigns}}`。`attention` 仅累计未归档活动 campaign 中非终态（非 `completed`/`cancelled`）的 `pendingApprovals + openQuestions`；`running` 仅统计 `status=running|listening`；`campaigns` 为活动池条数。与面板项目角标同口径。
- **实现边界**：项目总览端点不构建 `workCards`，完整项目详情仍由 `/api/workbench/project` 按需返回；旧 `/api/state`（含完整 `workbench/workCards/tasks/projects`）保持供诊断、待决策与旧深链。生产状态副本实测：旧 `/api/workbench` 约 5.4–7.6s，新端点冷启约 0.7s、热态约 40–45ms，seat 约 40–45ms；项目级投影只保留 3 个在岗项目（旧投影 7 个，多出的 4 个为历史 UUID/无主项目）。面板回退/懒加载行为见 `panel-v3.md` 0045 补充；症状、根因与验证记录见 `docs/implementation/workbench-first-screen-lean-loading.md`。
