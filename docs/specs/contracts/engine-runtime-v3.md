# Engine 运行态契约 v3 — 结果信封、实际模型、产物闸门、硬截止、容量、监管与汇报投递

> **公开面注记**：Agent 公开工具面为 `cluster_task`/`cluster_team`/`cluster_user_action`/`cluster_peers`/`cluster_peer_send`（见 `tool-schemas-v4.md`）。本文出现的 `cluster_run`/`cluster_control` 等是 engine 层旧调用/内部行为记录，不再是公开工具契约；engine 方法可在迁移期供新主链内部调用，但不得再暴露给 Agent。原生工作池/独立复核/恢复等能力中尚未完成验证的部分见文末说明。

来源：`dsh-plugin/lib/engine.js`（实现）、`dsh-plugin/tests/engine-runtime.test.js`（B7 契约测试，28 例）。
依据：现行任务/证据/容量/恢复契约与 0045。
状态：v3 engine 契约（现行行为以代码与测试为准）。本文件只描述 **engine 层已实现**的行为；信封本身的结构见 `result-envelope-v3.md`，容量调度器 API 见 `capacity-v3.md`，监管 tick 环见 `supervisor-v3.md`。

## 1. 开关与兼容

| 入口 | `config.strictEnvelope` 默认 | 效果 |
| --- | --- | --- |
| `lib/index.js`（真实宿主） | `true` | 每个节点结果必须带合法 `envelope` + `actualModel` 回执，否则节点 failed、campaign blocked |
| `new ClusterEngine(...)` 直连（旧测试/嵌入） | `false` | 只做 envelopeDigest 一致性、attempt/revision、actualModel（若有）、产物状态等**可判定项**校验；缺信封不拦 |

`engine.strictEnvelope` 是只读 getter；`campaign.runtime.envelope.strict` 落盘本次 campaign 生效的开关，事后可审计。

不变量：`strictEnvelope=false` 时旧 structured 路径逐字节保持原行为（无 envelope 也能 completed/listening），508→576 全量回归全绿。

## 2. 结果信封闸门（`envelopeGate`）

节点完成（`runOne` 拿到 runner 返回值）后、写入 `node.completed` 之前，engine 统一过闸：

```js
gate = {
  ok, errors,          // errors 是给人看的中文逐条原因，最多 20 条落盘
  digest,              // 按 envelope 重算的 sha256（与 outcome.envelopeDigest 比对）
  artifactManifest,    // 只读闸门对账结果
  actualModel,         // {provider, model, family, ...}
}
```

校验顺序与规则：

1. `strictEnvelope=true` 且 `outcome.envelope` 缺失 → `strictEnvelope：结果缺少 envelope`。**例外**：runner 排队超时（`queue_timeout`）与未实际起会话的 early-failure（`queue_timeout`/`aborted`/`invalid_mode`，无 `actualMode`/`modeUsed`/`sessionId`/`envelope`/`actualModel`/`text`/`structured`）没有 envelope 与模型回执，跳过本闸门必填校验，保留容量原因走既有 failed→`retryLimit`→`NODE_FAILED` 路径，不产生 `ENVELOPE_GATE`/「闸门失败」P0；真实执行后的失败仍按本节 fail-closed，见 §16。**受管团队例外**：`outcome.failureCode==="team_governance_failed"` 的受管团队治理失败在 envelope 闸门之前识别并豁免（即使 `strictEnvelope=true` 且无 envelope），直接走 `team_governance_failed` → `node_failed`（`NODE_FAILED`）出口，保留 `teamViolationCodes/noAutoRetry/team` 与节点 `failureCode`，不产生 `envelope_gate`、不自动重试；其他真实执行失败不受影响。
2. 有信封时先 `validateEnvelope` 做结构校验；非法结构 → `envelope 结构非法：…`。
3. 绑定校验（有信封才做）：
   - `envelope.campaignId !== campaign.id` → 拒；
   - `envelope.nodeId !== node.id` → 拒；
   - `envelope.attemptId !== node.attemptId`（`a0001` 形态，本次 attempt） → 拒；
   - `envelope.executionRevision !== campaign.executionRevision`（revision 绑定） → 拒。
4. `envelopeDigest`：engine 用 `envelopeDigest(envelope)` 重算并与 runner 返回的 `outcome.envelopeDigest` 比对；**任何非 undefined/HMAC 的 64hex digest 不一致都拦（strict 与否都拦）**，防止信封被临场改写。
5. 文本 blob：`envelope.textBlob.hash` 必须等于 `digestResult(outcome.text || outcome.allText).hash`，否则 `envelope.textBlob.hash 与结果文本不一致`。
6. `actualModel`：
   - `strictEnvelope=true` 且信封无 `actualModel` → `strictEnvelope：缺少 actualModel 回执`；
   - 有回执时必须等于请求模型 `{provider, model}`（`实际模型 provider/model 与请求模型不一致：…`）；
   - `family` 不满足节点 `modelNeed`（要求指定平台族时） → `actualModel.family 不满足 modelNeed…`；
   - 回执落盘为 `node.actualModel` + `node.actualModelEvidence = { source: "envelope", family, matched, checkedAt }`。
7. 产物只读闸门：
   - runner 可返回 `artifactManifest`（`{checked, artifacts[], rejected[]}`）；engine 逐个重算 `currentArtifactStatus`；
   - 任一 `rejected` → `artifact 被只读闸门拒绝：<path>（<reason>）`；
   - 任一产物状态（`available|changed|missing|outside|unchecked`）不是 `available/unchecked` → `产物 <path> 状态 <status>`；
   - `config.checkArtifactPath` / `config.artifactHash` 存在时交给宿主实现真实对账；未注入时一律 `unchecked`（不伪称可用）。
8. `pass`：任一 error 非空 → `node.status="failed"`、`campaign.status="blocked"`、`blockedReason=节点 <id> …`，账本写 `node.failed`（含 `envelopeErrors`、`envelopeDigest`），**不再进入验收**。
   - `node.error = "envelope 闸门失败：<errors 拼接>"`；若 runner 已经给出 `outcome.error`（如 `readonly_unavailable`、会话回合失败），必须追加 `；runner: <outcome.error>`，**不允许只显示信封缺失而覆盖真实原因**。
   - `node.result = {status:"failed", error:<outcome.error|null>, envelopeErrors:[…≤20]}`：失败原因外置，面板/导出/审计可直接读到。
   - 账本 `node.failed.payload` 增加 `cause`（即 `outcome.error`）；runner 抛错被 `runOne` 捕获时，`outcome.error` 形如 `<error.code> <message>`（缺 code 时只有 message），因此 `cause` 带机器可判别的错误码。

落盘字段（节点）：`envelope`、`envelopeDigest`、`envelopeErrors[]`、`actualModel`、`actualModelEvidence`、`artifactManifest`、`stopReason`（现读 runner `outcome.stopReason`，无则 `null`）。

runner 侧只读预检错误（`RunnerError.code="readonly_unavailable"`，`details.reason` 为 `preset_writer_unavailable` / `preset_current_unavailable` / `preset_write_failed` / `preset_not_readonly` / `preset_current_failed` / `session_object_unavailable` 等）不再被“缺少 envelope”掩盖：`runOne` 捕获时保留 `error.code` 前缀，信封闸门失败时按第 8 条写入 `node.error` / `node.result.error` / `node.failed.payload.cause`。runner 直连（非 strict）同样通过 `node.error` 暴露该原因。

## 3. 硬截止（`hardDeadline`）

- `taskSpec.hardDeadline` 支持 ISO-8601 字符串或 epoch 毫秒；**过去/非法值在 `startCampaign` 由 contracts 直接拒绝（fail-closed）**，不创建可运行 campaign。
- 已创建 campaign 的预算：`campaign.runtime.deadline = { at, iso, setAt, exceededAt? }`。
- `engine.nodeBudget(campaign, node)` 返回 `{deadlineAt, remainingMs, timeoutMs, exhausted}`：节点超时 = `min(节点基线超时, 截止剩余量)`；调用方按注入 clock 取 `nowMs()`，测试不真等。
- 节点启动前 `exhausted` → 不起会话：节点 failed、campaign blocked（`hardDeadline 已过：<iso>`），账本 `node.failed`。
- 运行中超时（`now >= deadlineAt`）→ 节点 failed、campaign blocked（`hardDeadline 超时：<iso>`），并记 `runtime.deadline.exceededAt`。
- `Supervisor` 每次 tick 对 running/planned campaign 复判；到点由 engine abort 在跑会话（`AbortController`），未完成节点失败，已建立的容量槽位全部归还。

## 4. 全局容量（`CapacityScheduler`）

- `startCampaign` 尾部 `attachRuntime` 建立调度器；配置非法（如 `effectiveK: 0`）**fail-closed**：`startCampaign` 返回 `ok:false`、campaign blocked、原因 `运行期配置非法：容量配置非法：…`，不静默放开。
- `effectiveK = firstFinite(config.effectiveK, config.capacity.effectiveK) ?? 4`；必须 ≥1 安全整数。`perCampaign` 默认取 `config.maxParallel`，`perModel` 取 `config.capacity.perModel`。
- 节点启动前 `await reserveSlot`（`reserve({campaignId, role: node.kind, modelKey: "provider:model", count:1, signal})`）；节点结束（completed/failed/aborted/paused）在 `finally` 中 `release()`。
- `campaign.runtime.capacity` 投影：`{effectiveK, limits, inUse, queued, reservations[]}`；`reservations` 有界 50 条，每条含 `{reservationId, nodeId, role, modelKey, grantedAt, releasedAt}`。
- `pause`/`cancel` 使 queued 预留以 `AbortError` 放弃并回 pending/failed，`supervisorStatus().capacity.inUse` 归零；`resume` 重新排队。
- 容量错误（非 Abort）→ 节点 failed `容量配置非法：…` + campaign blocked，账本 `node.failed {capacity:true}`。

## 5. 监管 tick 与关停

- `engine.init()` 自动 `startSupervisor()`：用 `config.setTimer/clearTimer`（缺省 `node:timers`），间隔 `config.supervisor.intervalMs`（缺省 60 秒，即 1 分钟；`Supervisor` 自身校验 60s..24h）。
- `engine.supervisorTick(now)` 可手动推一次（测试用），返回 `{ticked, driven[]}`；`engine.supervisorStatus()` 返回 `{running, intervalMs, engineTicks, lastTickAt, capacity:{inUse, queued}, deliveryPending}`。
- `engine.close()` 先 `supervisor.stop()` 再释放 store/写盘；无 writer 时仍返回 `{closed:true, released:false, reason:"no_writer"}`。

## 6. 汇报投递（`ReportDelivery`）

- `engine.report(campaign, kind, text, to)` 先落 `campaign.reports[]`（`deliveryState:"pending", deliveryAttempts:0, deliveryError:null`，账本定义见 `ledger-events.md`），再 `reportDelivery.enqueue({id, kind, text, campaignId})` 并 `attempt` 一次。
- 节流与强报：`report()` 只对 `kind="digest"` 按 `policy.reportIntervalMs`（默认 600000，10 分钟）节流；`extra.forceThrottle=true` 跳过该判断（仅供开工/派活/收口等事件型汇报，不写进记录）。四类汇报与 `campaign.progressSnapshot` 语义见 `supervisor-v3.md` 与 `ledger-events.md`。
- 投递状态机完全复用 `lib/supervisor.js` 的 `ReportDelivery`：`pending → retrying… → delivered | failed`；`attempts` 只统计失败次数（B6 冻结语义：首次即成功时 `deliveryAttempts === 0`）。
- `applyReportDelivery` 把结果写回 campaign.reports 对应条目并落 `campaign.report.delivery {reportId, deliveryState}`；成功 `deliveryError=null`，失败保留脱敏后的错误文本。
- `supervisorTick` 调 `retryPendingReports()`：对 `pending/retrying` 且未达 `reportMaxAttempts`（默认 3）的条目重投；**汇报失败不改 campaign 终态、不阻塞调度**。
- `readOnly` 闸门：`isReadOnly()` 时不投递（只落盘），避免把内部汇报发到只读会话。
- **验收通过后的项目收尾提醒**：首次 `accept` 成功并把 campaign 落为 completed/accepted 后，若有 `supervisor.sessionId`，`Engine.accept()` 调 `remindProjectStewardship(campaign)`，复用 `report(campaign,"digest",text,{forceThrottle:true,maintenanceReview:"post-acceptance"})` 注入一次项目负责人上下文；该可选 report 字段只标识「基建与文档维护」提醒。报告经正常 ReportDelivery/重试/停机边界，不是 duty，不设 `requiresAck`，不改验收状态；重复 `accept`、`deliver`、`reject` 不触发，无 supervisor 不追加。

## 7. 事件追加与重验（`addEvent` 不变量）

`engine.steerNode(campaignId, nodeId, text)`（历史上由旧控制工具转发；旧工具已退出公开面）：调用 `runner.steerNode(sessionId, text)`，回执写 `node.deliveryState = {revision, delivery, deliveryFailed, error, at}`；`ok:false | delivery:"failed" | error` 任一出现即 `deliveryFailed:true`，账本记 `node.steer.failed`（成功记 `node.steered`），面板可见。补充约束时的批量投递只命中 `scope` 内的 running 节点：`immediate+blocking` 不直接 steer，改落 `campaign.pendingSafetyPause`，由 `step()` 在无 running 节点时暂停（`campaign.safety-pause`）；`nextNode` 只写 `deliveryState`；其余路径的 steer 同样记录 `deliveryFailed`。

`engine.addEvent(campaignId, text)`（历史旧入口已退出公开面）必须同时满足：

1. 新 unit 节点 `u2`（依次递增）`deps = [u1]`，`manualHash` 为 64hex（`freezeNodeManual` 冻结本次手册文本），`prompt` 现算并落盘；
2. `refreshRevisions(campaign)` 刷新 `campaign.executionRevision`（新事件=新契约）；
3. 既有 `verify`/`audit` 节点**全部回到 `pending`** 并在 `campaign.invalidations[]` 追加 `{reason:"campaign.event", nodeId, nodeIds, at}`（有界 20 条）——旧验收结论一律作废；
4. `campaign.status="running"` 后 `schedule()` 重入驱动；最终重新验收通过才回到 `listening`/`completed`；
5. 账本写 `campaign.event {nodeId, text(≤200), invalidated[]}`。

> **事件追加语义**：`engine.addEvent` 仅接受 `campaign.status === "listening"` 或 `"running"`（其余返回 `not accepting events`）；新 unit 追加在最后一个 unit 之后（`deps=[lastUnit]`，无 unit 时 `[]`），并重置 `verify`/`audit` 验收依赖。手动 `event` 是末尾串行追加，**不是自动轮询**；自动持续监听只属于 `eventDriven` + `taskSpec.duration:"continuous"` 任务（工具描述同步真实语义，行为未变）。

`applyVerification` 在验收前先跑 `producerStaleReasons(campaign, producer)`，任一命中则该 unit `rejected`（`验收依据失效：…`）并写 `unit.rejected`：

- 约束新增引起的版本推进不再做全局失效：strict 下按每个 unit 的 producer 计算 scope 命中的 blocking 必需检查与 addenda 回执（见 §8），不再用 `producer.executionRevision !== campaign.executionRevision` 判 `产物版本过期`；无 `constraintState` 的旧 campaign / 直接调用 `producerStaleReasons` 的兼容路径仍保留该判据（仅此一条）；
- `envelope.textBlob.hash !== producer.result.hash` → `envelope.textBlob.hash 与既有 result hash 不一致`；
- `envelopeDigest(producer.envelope) !== producer.envelopeDigest` → `envelopeDigest 重算不一致（契约已漂移）`；
- `artifactManifest.rejected` 非空，或产物状态非 `available/unchecked` → 逐条 `产物 <path> 状态 <status>` / `被只读闸门拒绝`；
- `strictEnvelope=true` 时 producer 缺 envelope 同样失效；
- `verification.requiresIndependentFamily=true` 时，生产与验收的 `observedFamily` 必须都存在且不同，否则 `验收模型家族 X 与生产家族重复（不独立）` / `无法证明验收模型家族独立`。

## 8. 验收侧闸门（smallCell 与 verify）

- `smallCell` 聚合：`cell` 节点完成时 `applyCellAcceptance` 生成 `node.cell = {accepted, groupAccepted, members, notSubmitted, evidenceMissing, reasons, checkedAt}`；
  - `groupAccepted` **必须显式 `structured.groupAccepted === true`**（缺 `pass` 不算通过），且 `structured.status` 为 `undefined|"completed"`、`structured.pass !== false` 才为 true；
  - 没有结构化结论（`structured` 空对象）→ 直接拒绝（`缺少结构化结论（groupAccepted 必须显式）`）；`groupAccepted` 既非 `true` 也非 `false`（缺字段/非法值）→ `groupAccepted 未显式为 true`；
  - 成员是否提交以 `campaign.units[].status ∈ {submitted, accepted}` 判定（**不看节点 status**）；
  - 不通过 → `campaign.blocked`（`smallCell 聚合未通过：…`）+ 账本 `cell.blocked`；通过 → 成员置 `accepted/verified/validated/acceptedAt` + 账本 `cell.accepted`。
- `verify` 节点的 `acceptedUnitIds` 仍是唯一采纳依据；strict 下验收节点同样要过 envelope 闸门；独立家族校验按 §7 最后一条。
- **`checks` 的 blocking/required 语义（fail-closed）**：`structured.checks ∪ envelope.constraintChecks` 中任一检查标了 `blocking:true` 或 `required:true` 且未通过（`ok !== true && status !== "ok"`）→ verify 整体判不通过（`机器检查未通过`），**verifier 的 `pass:true` 不能覆盖**；只有未标 `blocking/required` 的 informational 失败才允许被显式 `pass:true` 覆盖。`structured.pass:false` / `structured.status:"failed"` 的负向判定不受影响；必需约束检查另由 §8 上一条严判。
- **canary 放行条件**：首单元必须 `structured.pass === true` 才放行其余单元；**缺 `pass` 字段按不通过**（`structured.pass 未显式为 true`），不再沿用旧的 `pass !== false` 判定；`node.status="running"` 不算 canary 已结束，`readyNodes` 不会提前放开后续单元；失败即 `campaign.blocked` + 账本 `canary.blocked`。
- **必需约束检查（strictEnvelope=true，按 unit）**：对每个 unit 取其 producer 节点，必需集 = `campaign.constraintState.active` 中 `blocking=true`、`timing.onChange !== "none"`、且 `scopeMatches(constraint.scope, producerNode)` 的约束 id。`structured.checks ∪ envelope.constraintChecks` 必须逐条 `ok:true|status:"ok"` 且覆盖该 unit 的全部必需 id；缺失或检查集为空只把该 unit 置 `rejected`（`<unit>: 缺少约束检查：<id>` / `<unit>: 必需检查集为空`），同批其它 unit 不受影响；`non-blocking` 与显式 `onChange=none` 不进入必需集。非 strict 保持旧 structured 契约，不因约束集为空而挂。
- **addenda 回执（strict）**：属于必需集的约束若通过 `deliveryState.addenda` 投递，目标 unit 还必须证明已读：producer envelope `addenda[]` 或 verify envelope `addenda[]` 中存在 `deliveryId` 匹配、`constraintRevision` 匹配、`operationIds` 覆盖且 `acknowledged=true` 的条目。缺失只拒命中 unit（`<unit>: 补充约束未确认：<deliveryId>`）；producer envelope 回执后 `deliveryState.addenda[].acknowledged` 写回 `true`，面板可追溯。

## 9. 配置项（`lib/index.js` 归一，engine 只读）

| 键 | 类型 | 默认 | 说明 |
| --- | --- | --- | --- |
| `strictEnvelope` | boolean | `true`（index）/ `false`（engine 直连） | 缺信封/缺 actualModel 是否拦 |
| `effectiveK` | int ≥1 | `4` | 全局并发上限（Σconcurrency ≤ K） |
| `capacity.perCampaign` / `.perModel` / `.hostSessions` | int ≥1 | 由 planner `maxParallel` / `Infinity` | CapacityScheduler 细分闸门 |
| `artifactHash` | `(path)=>Promise<string>` | 无 | 只读闸门真实 hash 对账 |
| `checkArtifactPath` | `(path, workspacePath)=>Promise<{ok,reason}>` | 无 | 只读闸门真实路径校验 |
| `supervisor.intervalMs` | int 60s..24h | 60 秒（index `supervisorIntervalMs`） | 监管 tick 间隔 |
| `setTimer` / `clearTimer` | 函数 | `node:timers` | 可注入 clock，测试不真等 |
| `reportMaxAttempts` | int 1..100 | 3 | 汇报重投上限 |

## 10. 兼容性与回归

- 旧 structured 结果（无 envelope）在 `strictEnvelope=false` 下行为不变；engine 测试默认不传该配置。
- 所有时间语义走 `config.now`；单测用可注入 clock 与同步 tick，不 `sleep` 等真实截止。
- 测试以 `tests/engine-runtime.test.js` 与 `bash dsh-plugin/scripts/gate.sh --quick` 的当前输出为准。

## 11. 排队态与取消顺序

- `NODE_STATUSES` 增加 `queued`。`runOneAttempt` 先等 `reserveSlot`（全局容量）拿到槽位，成功后才写 `running`/`startedAt` 并落 `node.started`；排队期只写 `queued`/`queueSince`，不计 `attempts`（attempt 在拿到槽位后递增）。旧实现在占槽前就写 `running`，导致 3 个监听 campaign 的节点被误判「在跑」、无会话、且占着容量。
- `readyNodes` 把 `queued` 计入「在跑」，避免同一节点被重复派活；`cancel` 先把 running/queued 全部 abort，再统一置 `failed`（error=`campaign cancelled`，`queueSince=null`），释放槽位后才落 `campaign.cancelled`——账本顺序保证「cancel 之后不再出现 node.started」。
- 排队超时：`queueTimeoutMs`（运行时配置默认 600000，`campaign.policy.queueTimeoutMs` 覆盖；下限 1 便于测试/压测）到期后节点 `failed`+`queueTimeout:true`、写 `node.failed` 并 digest 汇报「排队超时」；`reserveSlot` 用独立 AbortController + `Promise.race`，超时先 abort 待定排队，杜绝槽位泄漏。
- **`queue_timeout` 归类**：它是容量事实/未实际执行，不再被误拼成 `envelope 闸门失败`；保留 `code=queue_timeout`/`queueTimeout`/容量原因，走既有 failed→`retryLimit`→`NODE_FAILED` 最小状态机，详见 §16。紧接 `cancel` 之后的取消/暂停栅栏与终态单调冻结也在 §16。
- `capacity.effectiveK` 默认 10（原 4），`capacity` 对象仍可显式覆盖。
- 汇报投递走 steer（见 `supervisor-v3.md` §5），与排队态无关但同批落地。

## 12. 子代理执行体

`nodeMode="subagent"` 时节点走 `subagents.startActivation`，不走 `sessionController.create`。运行期契约按执行体区分，**不静默回退会话模式**。

### 12.1 能力口径

| 能力 | session | subagent |
| --- | --- | --- |
| 建会话 | `sessionController.create` + `resolveAgent` | `subagents.startActivation`（`subagents.startActivation` 不可用 → `dispatchFailure("subagent_unavailable")`） |
| 只读前置（`assertReadOnlyExecutable` / `assertSandbox`） | 要求 permissionPresets + sessionController | 剔除 `session_controller_unavailable`；`startActivation` 不可用时以 reason `subagents_start_activation_unavailable` 拒绝 |
| 结束态复核（`verifyNodePermission` / `verifyAttemptPermission`） | 回读失败即 fail-closed | 仅「会话已不存在」类 reason → `driftCheck:"unavailable"`，不把已完成节点判失败 |
| 交互面裁剪 | `sessionController.create` 之后、prompt 之前 | 激活拿到 `childId` 之后立即裁剪，窗口记 `nodeSurfaceWindow` |
| 父会话 | 无 | `campaign.owner` 必须可解析（`agents.get`）；owner 不在运行 → `owner_unavailable` |

### 12.2 宿主调用形状（支持基线 DSH 0.4.0-rc.1+；旧 DSH 0.2.x 不在支持范围、未验证）

```js
subagents.startActivation({
  provider, label, delivery: "caller", signal,
  request: {
    prompt: [{ type: "text", text: prompt }],   // 必须是 content 数组
    parent,
    ...(agentOptions ? { agentOptions } : {}),  // {provider, model, permissionPreset, approvalPolicy}
  },
})
```

- `request` 必须嵌套：扁平形状会让宿主读 `request.maxDepth` 时抛 `Cannot read properties of undefined`。
- 激活前权限（`permissionPreset`/`approvalPolicy`）只在宿主支持时放进 `agentOptions`（`permissionBeforeStart` 能力位）；不支持则激活后写预设 + `current` 复核，并把窗口外置为 `runnerPermissionDeferred{reason:"activation_has_no_permission_param",permission,presetName,at}`。`policy.permissionBeforeStart="strict"` 且宿主不支持时直接 `permission_before_start_unsupported` fail-closed，不降级。
- 结果解析：`activation.result` resolve 后 childId 可能已销毁，因此文本优先取 TurnTracker 快照，`parseEnvelope` 额外提取顶层平衡花括号片段（倒序优先）再由 `validateEnvelope` 严格校验；`canary` 首单元仍需显式 `pass:true`。
- 服务探测：`getService` 对 `ctx[name]` 的属性回落包 try/catch——Cordis 未 `inject` 的服务会同步抛 `cannot get property "X" without inject`，探测失败按缺失降级，不得把节点判失败。

## 13. 重启恢复与冷启动

- `deferSupervisorStart:true` 时 `init()` 不立即启动监管 tick，改由宿主注入完成后的 `engine.onHostReady()` 启动（5s 兜底）；`dispose()` 清兜底定时器。
- `reconcile()` 把 `queued` 孤儿收归 `pending` 并写 `campaign.reconciled{action:"requeue-orphans",reason,from,to,nodeIds}`；`resume()` 同样收归；`resolveResidualNodes()` 的 queued 记 `cancelled` 并进 `finalizedResiduals`。
- `recoverOrphanRunning(campaign)`：仅只读 + r0/r1 + 启动超 `orphanAfterMs`（缺省 10 分钟）+ 未超 `policy.retryLimit`（缺省 2）时把 `running` 收回 `pending`，写 `campaign.orphan-recovered{nodeIds,reason}`；不满足保持原状。
- **恢复入口**：恢复统一由 `Engine.init()` 在 store 初始化（自建 CommitStore 或注入 LedgerStore）、只读/quarantine 判定、过期清理与 `reconcile()` 之后、启动监管 tick 之前调用 `engine.restoreReportQueue()`：按所有 `campaign.reports` 中 `deliveryState∈{pending,retrying}` 重建 `ReportDelivery` 内存队列，不按 campaign 终态筛选（已 completed 的验收后收尾提醒同样恢复）；只读/隔离实例不恢复。原 `CommitStore.init()` 同名未接线实现已删除，恢复只有 Engine 这一处。
- `ReportDelivery.restore(...)` 只接受 pending/retrying：复用 `enqueue` 的输入校验与按 id 幂等，保留有限非负整数 `deliveryAttempts` 和截断后的 `deliveryError`，不新增持久字段；不恢复 delivered/failed/suppressed/inbox。恢复不立即投递，下一次监管 tick 的 `retryPendingReports()` 按既有退避重投；保留 attempts 避免重启重置重试预算。
- 运行时配置 `reportRetryBackoffMs`（缺省 60000）为投递退避基数；第 n 次失败后等待 `min(base*2^(n-1), 10min)`。

## 14. duty tick 与交付裁决

### 14.1 tick single-flight

- `supervisorTick(now)` 入口检查 `this.tickInFlight`：已在跑 → 立即返回 `{ticked:false, skipped:"tick-in-flight", tickSeq}`，**不排队、不并发**。
- 实际执行体 `runSupervisorTick`：入口先 `duty.nextTickSeq()` 自增并同步写 `this.supervisorTicks`（宿主 `Supervisor.tick` 不 await async `onTick`，「tick 过」必须在首个 await 前可观测）。
- 收尾 `persistDutyState()` **每个 tick 都写**（即使零变化），否则重启后 `tickSeq` 回退，single-flight 的持久依据失效。

### 14.2 blocked 进 tick

- 旧行为：`blocked` campaign 被 tick 跳过 → 停批永久静默。
- 新行为：`blocked` 进 `blocked[]` 清单且**不参与调度**，随后由 `deriveDuty` 统一派生 `campaign.blocked` + 失败节点 `node.failed`，保证每轮 tick 都能看到它。

### 14.3 duty 派生（9 类）

`deriveDuty({now, campaigns})` 只对非终态 campaign 派生「事实存在」的条目：

| kind | 触发事实 |
| --- | --- |
| `campaign.blocked` | `status==="blocked"` |
| `node.failed` | 存在 `status==="failed"` 的节点（仅 blocked campaign 下） |
| `p0.unacked` | P0 汇报未确认（`ackState!=="acked"`） |
| `awaiting-human` | `status==="awaiting-human"` |
| `restart.interrupted` | 重启标记（孤儿 running 已收回/待人工） |
| `planned.unscheduled` | `status==="planned"`（计划好了没派） |
| `projectOwner.absent` | 工作区登记过项目负责人但当前无在岗 primary（`state!=="active"` 或已被 revoke/替换/删除；新工作区不刷）。**不因时间流逝或未调工具产生**：primary 一直 active 直到 revoke/替换/删除，`livePrimary` 只看 `state==="active"`、不看旧 `leaseUntil` |
| `goal.premature_complete` | `campaign.goal.premature.at` 存在 |
| `charter.deviation` | `campaign.charterDeviation.hash` 存在 |

去重由 `DutyQueue.dedupeKey=sha256(kind|campaignId|revision|payloadHash)` 承担，派生端不做启发式。

### 14.4 心跳判进度

- `heartbeat(campaign, {nodeId})` 只写内存投影 `heartbeatAt/lastEventAt`（campaign + node），**不写账本**（高频、无审计价值、会污染 hash 链）。
- 判卡死用 `heartbeatAtOf(campaign)`：取 campaign 与所有节点 `heartbeatAt/lastEventAt` 的最大值；还在上报就不算卡死，两者都过期才进观察窗（`engine.js:6559`）。
- `lastEventAt` 是账本事件时间，`heartbeatAt` 是显式进度心跳；两者不能互相替代（一个 campaign 可以「有事件但无进度」）。

### 14.5 交付 / 验收 / 目标双条件

- `deliver(id,{evidenceHash,by,note})`：允许起点 `running|planned|deferred|awaiting-human|listening`，否则 `deliver_invalid_status`；置 `campaign.status="delivered"`（**非终态**，`TERMINAL={completed,cancelled}`）、写 `delivery{state,evidenceHash,deliveredAt,acceptanceOwner,deliveredBy,note}`、发 `campaign.delivered`、把该 campaign 的 open duty 收口、发一条 P0 汇报（`waitingOn:"acceptance"`、`nextAction:"accept|reject"`）。
- `accept`：`delivery.state="accepted"` + `campaign.accepted`；再判 goal 双条件（所有 campaign ∈ {accepted, 显式 deferred} 且无 open duty）→ 满足才 `completed`+`goal.completed`，否则 `goal.premature_complete` + 自动重开（带剩余项）。
- `reject`：`delivery.state="rejected"` + `campaign.rejected` + `goalRevision++` + 纠偏约束 + 重规划；不新开 goal。
- `maxGoalRounds=10`，超轮次不再自动重开，转 P0 等人类。
- 读端双认：`delivery.state`（新）与旧的 `deliveredAt`/`deliveryState`（面板/旧面板）都能判「待验收」。

## 15. 在岗占用采样与派工回执

- **占用纯内存**：`ClusterEngine` 构造时建一个 `createOccupancyTracker({thresholdMs, sampleIntervalMs, now})`（`lib/occupancy.js` 纯逻辑）；不新增定时器，不新增状态文件，不写 campaign / 账本 / `project-owners.json` / `state.json`。阈值取 `runtimeConfig.supervisorBusyNudgeMs`（缺省 5 分钟）；采样间隔取 `runtimeConfig.supervisorIntervalMs` 夹在 `[60s, 1 天]`，缺省 60 秒。
- **每 tick 至多 1 次 `controller.list({})`**：`observeProjectOwnerOccupancy(now)` 由既有 tick 末尾调用，只针对名册里 active 的 primary 与未过期 active temp 的 `sessionId`（去重）；无目标/只读/隔离/无 controller 或 `list` 非函数时 **0 次调用**并标 `unavailable`；有 controller 时至多 1 次 `controller.list({})`，绝不调 `inspect`/`state`。单飞：同一时刻仅等待 1 个 list 调用；前一轮仍在等待（6 秒内）时重入 → `skipped="list_in_flight"`，不叠发。等待满 6 秒超时 → 该轮按 `skipped="list_failed"`（`error` 含 `list_timeout`）记 `unknown`，并**释放单飞句柄**：下一轮允许重新 `controller.list({})`（仍至多 1 次/轮），旧调用若迟到 settle 其结果直接作废；因此宿主 `list({})` 永久不 settle 也不会让占用采样永久失明。`list` 抛错/超时/返回非数组或 `{items:[]}` 以外的形状 → 全部目标 `unknown`，不计时、不提醒、不重置 `busySince/streakMs/nudgeSeq/lastRemindedBusyMs`。只按行 `sessionId` 匹配，`running===true` busy、`false` idle、缺行或非布尔 unknown；`unknown/unavailable` 盲区不计入连续忙碌。
- **每段连续忙碌每 5 分钟持续提醒**：`createOccupancyTracker` 的阈值缺省 5 分钟（`supervisorBusyNudgeMs`）。连续忙碌 `streakMs` 满阈值，且距上次成功送达时记录的连续忙碌进度（无成功送达时从段起点）再累计满阈值 → tracker 返回提醒 `{sessionId, id, minutes, busyMs, text:"【在岗提醒】…"}`；重复间隔按观测到的连续忙碌进度累计、不按墙钟，正常轮询节拍下表现为每 5 分钟一次。同一段首条 id 为 `plugin-project-owner-busy:<hash(sessionId:busySince)>`，后续依次为 `...:<seq>`（`seq` 从 2 起、由 `nudgeSeq` 决定）。引擎经 `lib/occupancy-delivery.js` 的 `deliverOccupancyReminders` 逐条调 `steerSession(sessionId, {id, text, source:{kind:"plugin-project-owner-reminder"}})` 投递，只有 `delivered===true` 才 `markReminded`：`nudgeSeq++`、`lastRemindedBusyMs=当时 streakMs`、`nudgesToday++`；失败不计数，下一轮用同一 id 重试（文案按当前时长重算）。送达后只要仍连续忙碌，就从该次记录到的连续忙碌进度起再累计满同一阈值重复提醒，不设总次数上限；已有 subagent、已有常驻团队或成功派工都不停止；只有确认 `idle` 才结束本段并允许下一段重新计时。跨自然日（Asia/Shanghai）只清当日 `busyMsToday`/`nudgesToday`、保留连续忙碌段与提醒进度（`state/busySince/streakMs/nudgeSeq/lastRemindedBusyMs`），跨午夜同一段继续按进度节奏提醒。`unknown/unavailable` 不计时、不提醒、不重置本段状态，也不计入或推进连续忙碌提醒进度。提醒只随既有 tick 采样发送，同 tick 可给多名负责人各发一条；不新增 timer（`controller.list` 单次 6 秒超时保护不是提醒周期 timer）、不新增默认关闭开关、不持久化新状态、不拦截/暂停负责人工具，没有达到 10 分钟就暂停/拦截的硬门；收件范围仅限在岗 active primary 与未过期 active temp。`pendingReminder(sessionId, nowMs)` 供压缩复习追加同卡（段忙碌满阈值且未 `idle` 时返回当前检查卡，不推进 `nudgeSeq/lastRemindedBusyMs`、不计送达）。**不再写 `campaign.projectOwner.busy-reminded`**（该事件旧版只读）。
- **引擎签名**：`pause(campaignId, {actor=null}={})`、`resume(campaignId, {actor=null}={})`、`cancel(campaignId, {actor=null}={})`；成功时分别向 `campaign.paused`（payload 含 `pauseEpoch`）、`campaign.resumed`、`campaign.cancelled` 追加 `actor`（传入的归一 actor 或 `null`），旧 payload 字段全部保留；`campaign.abandoned` payload 追加 `actor` 并保留 `by`。引擎不改写/不回填旧账本。缺省调用旧签名 `engine.pause(id)` 仍兼容（记 `actor:null`）。
- **`startCampaign` 回执**：成功时返回对象上附瞬态 `advisories = dispatchLint(campaign)`（最多两条 `{code, message}`，`verify_unspecified`/`parallel_clamped`），只存在于本次返回值，不写 campaign、不进账本、不进 state.json；不改 plan/policy，不阻断启动。
- **`projectOwnersView()`**：每个 primary/temp 条目附 `occupancy` 投影（`tracker.view(sessionId, now)`，无 sessionId 为 `null`；形状见 `rest-v3.md` §6），只读内存。插件卸载/dispose 后 tracker 随之丢弃，重启后从空开始（无历史）。
- 失败语义不变：自动拆解失败仍 fail-closed `blocked`（`decompose_failed`，常量 `BLOCK_CODES.DECOMPOSE_FAILED`）；`subagent` 节点失败即节点失败不回落会话；仅启动前 `sessionController` 不可用且 `subagents` 可用时 `session` 降级并记 `executionFallback`。容量两个口径：计划 `capacity` 缺省 `{4,2,2,4}` → 计划 effectiveK=2；全局调度缺省 10（无配置回落 4）。

## 16. 终态单调/取消栅栏与 `queue_timeout` 归类

> 本节记录引擎现行行为；不新增工具参数、policy 字段、账本事件种类、开关或队列公平性策略。

### 16.1 P0 取消/暂停幽灵派活：冻结投影单调写保护 + 驱动对象 pin + 世代栅栏

- **根因**：`CommitStore` 16 槽 LRU 可能挤出正在驱动的对象 A；`cancel` 将新对象 B 写入存储并置 `cancelled` 后，旧驱动仍持有 A，A 经 `mergeStaleProjection`/旧完成路径回写并「复活」覆盖终态（后续还可能写入 blocked/P0 或节点完成、错占/泄漏槽位）。
- **冻结投影只进不退**：`COMMIT_FROZEN_STATUSES = {completed, cancelled, delivered, accepted, rejected}`；`isFrozenWriteAllowed(fresh, campaign, kind, payload)` 与 `isSafeFrozenMetadataWrite` 下沉到 `saveCampaign`/`persist`（CommitStore 与 LedgerStore 注入路径共用同一判定）。fresh 已冻结时只允许：
  - 显式 lifecycle 收尾/退役与投递回执：`lifecycle.retirement`、`campaign.lifecycle.closed`、`campaign.report.delivery`；同态合法收口：`cancelled` 的 `campaign.cancelled`/`campaign.abandoned`、`completed` 的 `campaign.completed`、`completed`→`accepted`（投递回执）、`delivered` 的 `campaign.delivered`；`completed`/`cancelled` 的非 P0 `campaign.report`、`delivered` 的 `campaign.report`；`completed` 仅可因 `campaign.blocked`/`campaign.lifecycle.tail` 且带 `lifecycleBlocked` 的退役兜底降级为 `blocked`；`delivered` 仅可按验收/拒收/取消白名单迁移（`accepted`→`completed`、`rejected`→`planned`、`campaign.cancelled`）。
  - 冻结态上的合法纯元数据写：`accepted/rejected` 之后不再接受任何回写；`node.*`/`unit.*`/`canary.*`、`campaign.blocked`、`campaign.lifecycle.tail`、payload `kind/reportKind === "p0"` 一律拒绝；且候选投影的 `nodes`、`blocked`、`blockedReason`、`lifecycleBlocked`、`cancelledAt`、`completedAt` 必须与 fresh 完全一致才放行（目标重开/收口、约束 invalidation、不可变结果等业务元数据）。
  - stale 对象对 running/blocked/P0/节点完成的回写被拒并记日志，不再覆盖终态；合法首次进入冻结态的回执由白名单显式放行。
- **驱动对象 pin**：`CommitStore.pinCampaign(campaignId, campaign)` / `unpinCampaign(campaignId, campaign)`（仅当仍钉住同一对象才解钉，避免旧驱动 `finally` 误释放新驱动）；pin 后 `getCampaign` 恒返回同一 canonical 引用、LRU 淘汰跳过 pinned，`cancel`/`pause`/`resume` 优先作用于真实驱动句柄（不再对未来可被 merge 的旧副本下手）。`schedule()` 启动驱动时 pin 并记入 `driveCampaigns`，驱动结束 `finally` unpin；终态/冻结/已取消对象不再启动驱动（含 `pendingDrive` 重入）。
- **驱动栅栏 `freshCampaign`/`driveGate`**：`driveGate(campaign, signal, {pauseEpochAtStart})` 每次重读权威对象，返回 `fresh/status/frozen/epochChanged/staleObject/aborted/cancelled/paused/running`；`running` 要求非 stale/frozen、权威状态 `running`、未 abort 且 `pauseEpoch` 世代未变。驱动在 `drive`/`step`/`runOneAttempt` 入口、reserve 前后、runner 返回、回调、`envelopeGate` 前后均复核；除合法生命周期回写外，cancel 后不再写 `node.started`/完成/失败、排队态或新汇报。
- **取消/暂停/恢复**：`cancel` 递增 `cancelEpoch` + abort + 幂等释放槽位，终态 `cancelled` 后迟到 runner 返回/旧回调不再落盘；`pause` 递增 `pauseEpoch` 并释放占槽（节点回 `pending`/暂停态，旧 attempt 不再写 completed/pending/事件），`resume` 仅允许新一轮 `attemptId`/`pauseEpoch` 推进，旧 attempt 的迟到写回被 `attemptId`/`pauseEpoch` 拒绝；`reservedGate.paused && node.attemptId === previousAttemptId` 时才回退节点状态。`markBlocked`/`blockCampaign` 以 fresh 为准：fresh 已冻结或已 `blocked` 时不再写 `blocked`/P0，只有非冻结活动态才落 blocked。
- **边界**：这些是内部字段/方法（`cancelEpoch`/`pauseEpoch`/`attemptId` 等已有或内部使用），不改工具 schema、不新增账本事件种类；原有失败/重试策略不变。

### 16.2 P1 `queue_timeout` 归类：容量事实不误归因为 envelope 闸门失败

- 新增判定：`isQueueTimeoutOutcome(outcome)` 认 `outcome.queueTimeout === true || outcome.code === "queue_timeout" || outcome.stopReason === "queue_timeout"`；`isNonExecutedOutcome(outcome)` 认排队超时，或未实际起会话的 early-failure（`actualMode === null && modeUsed === null && sessionId == null && envelope == null && actualModel == null && !text && !structured` 且 `code ∈ {aborted, invalid_mode, queue_timeout}`）。
- **行为**：`runOneAttempt` 对 `isNonExecutedOutcome` 跳过 `envelopeGate` 必填校验（`strictEnvelope=true` 下也不要求 `envelope`/`actualModel`），保留 `code=queue_timeout`/`queueTimeout`/容量原因（缺 `error` 时以 `code[: reason]：节点未实际执行` 说明），走既有 failed→`retryLimit`→`NODE_FAILED` 最小状态机；**不进入** `envelopeGate`、**不产生** `ENVELOPE_GATE` 或「闸门失败」P0，不误发 blocked/闸门归因汇报。真实执行结果（已起会话/有返回但缺 `envelope`/`actualModel` 或结构非法）仍按 §2 fail-closed 拦截。
- **未改**：`queueTimeoutMs` 默认与语义（§11）、队列顺序/公平性、`retryLimit` 退避/失败策略、`envelopeGate` 对真实结果的严格性；无新开关。

### 16.3 验证口径

- `tests/engine-w66-fences.test.js` 覆盖：① 慢节点运行中被 16 槽 LRU 挤出 → `cancel` → 迟到完成/后续节点不再写、终态保持 `cancelled` 且槽位释放；② `pause` 后旧 runner 不写 `completed`，`resume` 后才允许新一轮执行；③ `strictEnvelope` 下 runner 排队超时保留 `queue_timeout`，不误判 `envelope_gate`、不发闸门 P0。仅本地自动化，未跑真实 DSH 实例端到端。

## 17. 有限自动修复轮 + 受管 lead 团队

> 本节记录引擎运行期行为；未改冻结/栅栏策略、未新增工具开关或环境变量。字段投影与工具 schema 见 `plan-v3.md`、`tool-schemas-v4.md`、`ledger-events.md`。

### 17.1 有限自动修复轮

- **计划期落值**：`request.plan.maxFixRounds` 由 planner 校验/缺省为 `campaign.maxFixRounds`（0..3），建 `campaign.fixRounds=[]`、`currentFixRound=0`。旧快照缺字段按 0/`[]` 读，不追溯。运行时硬钳 `FIX_ROUNDS_HARD_MAX=3`。
- **触发**：只有 `campaign.verification.mode==="independent"`、`maxFixRounds>0`、`used=campaign.fixRounds.length<max`、verifier 结论为拒且 `qualityOnlyRejection===true && nonQualityReasons.length===0` 才可开轮；被拒单元须有 `kind:"unit"` 且 `status==="completed"` 的 producer 节点。非质量失败（独立性/异族/信封/证据/产物变化/约束/verifier 或 audit 执行失败/infra 等）永不开轮、不重开 producer、不消耗修复轮次，按既有路径停批。
- **开轮 `maybeOpenFixRound`**：`round=used+1`；对每个被拒 producer 执行 `resetNodeForFixRound`（同节点同 unit、全新 `attemptId`、清空旧 session/result/verification/verifier 引用，保留并递增 `attempts` 计数，`retryHistory` 记 `reason:"fix_round_r"`）；`fixFeedback={round,text,hash}`，prompt 用不可信围栏块附拒绝原因（见 `runner-v3.md` 补充）。`invalidateDownstreamNodes(producerNodes,{reason:"fix_round_<r>",actor:null})` 复位受影响下游 `integrate/verify/audit` 及依赖它们的 accepted unit；保留未受影响 unit，真实分母不变；被失效且曾执行过的节点 attempt 计数不倒退、下一轮必须新 attemptId。verify/audit 不在标准失效集合时也由 `resetNodeForFixRound` 兜底。先写 `fix.round.opened`（`producerSessions:{}`，真实 session 不在开轮时落账），**不调用 blockCampaign、不结案**。
- **复验**：新 verify attempt 起即 `verifying`；全新 verifier 会话/attemptId，不复用首轮。`trackFixRoundAttempt` 只对当前 active 轮归因 producer/verifier 的首个真实 attempt：写 `producerAttempts{unitId:attempts}`、`producerSessionIds{unitId:sessionId}`、`producerAttemptIds{unitId:attemptId}`、`verifierSessionId`、`tokens`（`{input,output}` 差额）；producer 完成后清 `fixFeedback`。`attributeFixRoundUsage` 只读取同一份 `outcome.tokens`（input/output），不含 cached，不修改总账。
- **结算 `settleFixRoundOnVerification`**：无拒绝原因 → 轮 `passed`+`closedAt`，写 `fix.round.completed{outcome:"passed"}`，继续既有 finalize；被拒 → 更新 `failedReasons`（最新原因，含检查明细，`clampFixReasonText` 清洗截 400 字/条，最多留 20 条）、`reasonsHash`，轮 `rejected`+`closedAt`，写 `fix.round.completed{outcome:"rejected",reasons[]}`；若纯质量拒绝且 `used<max` 则开下一轮并保持 running，否则（额度耗尽）轮改 `exhausted`，写 `fix.round.exhausted`，调用方继续既有 `blockCampaign({code:"verification_rejected"})`，不伪造 accepted。无 active 轮时纯质量首拒也可开第 1 轮。**最终口径**：`verdictOk=false` 时 `acceptedUnitIds` 完全不生效。`applyVerification` 对被验/已 accepted 的每个 unit 先记 `genuinelyAcceptedBefore`（本轮之前 `status==="accepted" && verified===true && validated===true && acceptedAt!=null`）；只有 `verdictOk && accepted.has(unit.id)` 才接受。否则仅当 `hasActiveFixRound && !activeRoundExhausting && genuinelyAcceptedBefore` 时保留该旧 accepted（即**此前 `verdictOk=true` 真正接受且未被重开**的单元，如 u2）；凡被重开但 `pass:false` 仍列 accepted 的 u1、以及任何 submitted 未真正接受的单元，一律 `status="rejected"`、清 `verified/validated/acceptedAt` 并进入 `qualityRejectedUnits/本轮 reasons`，由下一轮重开。耗尽轮（`fixRounds.length>=active.maxRounds`）或无轮可开时全量清 rejected，保留最新残余拒绝原因；耗尽/无轮可开时不保留任何旧 accepted。**多轮语义（`maxFixRounds=2/3` 同规则）**：中间轮 `pass:false` 只重开被拒的 u1、保留真正接受的 u2 为 accepted；终验 `pass:true` 时修复后的 u1 经复验被接受、未重开的 u2 不被错误重开；终验 `pass:false` 时全部 rejected 并 exhausted。
- **事件载荷**：`fix.round.opened{round,maxRounds,trigger:"verification_rejected",reopenedUnits[],producerSessions:{},producerNodes[],feedbackHash,reasonsHash,reasonsCount,failedReasons[{unitId,reason,hash}]}`；`fix.round.completed` 正常路径 `{round,maxRounds,outcome:"passed"|"rejected",verifierSessionId,verifierAttemptId,verifierFamily,producerSessionIds,producerAttemptIds,producerAttempts,tokens,reasonsHash,reasonsCount,residualUnits[]}`，被拒另带 `reasons[]`（已清洗截断文本）；`fix.round.exhausted{round,maxRounds,residualUnits[],reasonsHash,verifierSessionId,reasons[{reason,hash,truncated}]}`。`residualUnits`=当前非 accepted 的 unit id；`verifierFamily` 取 `node.model?.family||null`，不伪造。
- **中断**：`blockCampaign` 在写 blocked 前若存在 active 轮 → 该轮 `status:"rejected"`、`closedAt` 并写 `fix.round.completed{round,maxRounds,outcome:"rejected",reasonCode:code||null,interrupted:true,verifierSessionId,producerSessionIds,producerAttemptIds,producerAttempts,tokens,reasonsHash,reasonsCount:0,residualUnits[]}`（不写 `reasons[]`/`verifierAttemptId`/`verifierFamily`），再 `markBlocked`；`cancel` 同理（`reasonCode:"campaign.cancelled"`、`interrupted:true`、轮 `interruptedBy:"cancelled"`），**先写轮次收尾再写取消冻结**，之后不再后台续跑。轮不标 exhausted、不伪造通过。
- **人工出口与历史**：耗尽/中断后 `retry/reverify/cancel` 仍可用；人工 retry 不清空、不篡改 `fixRounds`，已用轮数继续占 `used<maxFixRounds`；人工复验通过可正常完成收口。已 `passed` 的轮不重开。
- **token 口径（最终）**：每次 attempt（含修复轮 producer/verifier）的 `outcome.tokens` 在通用回写路径累加进 `node.tokens` 与 `campaign.usage/usage.entries` 仅一份；`fixRounds[].tokens`/`fixRoundSummary.tokens` 是从同一份 outcome.tokens 按轮归因的 `{input,output}`（无 cached、不含首轮），**不是第二份费用**，不存在 `fixRounds.totalTokens`/`rounds[]`。**逐次收据条目**：`campaign.usage.entries` 现按逐次收据写——每张收据经 `normalizeReceipt` 写一条 `{input:buckets.uncachedInput, output:buckets.output, known:receipt.known===true, buckets, grossTokens, receiptId}`（unknown 收据为 `input:null`/`output:null`/`known:false`，不写 0，不用 legacy `outcome.tokens` 洗成 known）；同一 `receiptId` 不追加重复条目，entries 最多保留 200 条；无收据的 legacy `input/output` 调用保持旧口径；planner 多张收据与 `outcome/error.receipts`/`outcome/error.usageReceipts` 均逐条进入 entries。预算权威口径仍是 `campaign.receipts`（按 `receiptId` 幂等、`coverage.reliable`）与账本 `usage.receipt`，不因 entries 双计。

### 17.2 受管 lead 团队

- **预留权重**：`reserveSlot` 对 `node.teamRole==="lead"` 以 `weight=1+teamSize`（`teamSize` 非整数按 0 兜底）整块调用 `scheduler.reserve({campaignId,role,modelKey,count:weight,signal})`；普通节点权重 1。团队未获批前不启动 attempt；取消/暂停/超时/失败释放沿用既有同一 reservation 整块归还，成员不单独占调度槽位。
- **建档与接线**：`attempt` 启动 prompt 之前由 `registerTeamLead(attempt,campaign,node)` 为 lead 登记；仅 `node.teamRole==="lead"`，teamSize 来自计划期。根 `ctx` 子代理事件先由 `runner.handleHostSubagentEvent(info,phase,parent)` 同步处理再交 `engine.observeSubagent(info,phase,parent,teamResult)`；受管成员（`teamResult.managed` 或 `runner.teams.isManagedSession`）不进入旧 `observedSubagents`，由 team 单独统计；`observeSubagents` 扫描也跳过团队 `members/rejected` 的 id，不重复记账、不当作 unmanaged。
- **节点字段回写**：runner outcome 抵达 engine 后 `if (outcome.team && typeof outcome.team === "object") node.team = outcome.team`；违规 outcome 已在 runner `finalizeTeamAttempt` 置 `status:"failed"`、`failureCode:"team_governance_failed"`、`error` 含该码、`teamViolationCodes[]`。**治理违规不可自动重试（已落盘）**：`outcome.failureCode==="team_governance_failed"` 时 engine 直接 `node.status="failed"`（unit 同步 failed/producerEnded）、**不因 `attempts<=retryLimit` 重排、不开修复轮**；`node.error` 确保含 `team_governance_failed`，`node.failureCode="team_governance_failed"`（有 `node.result` 时同步写入），然后 `blockCampaign({code:NODE_FAILED,kind:"node.failed",payload})` 直接进人工出口（retry candidate 可由人工 retry 再次尝试）。`node.team` 仍保留原始对象，但该失败事件的 `payload.team` 用 `projectTeam(node.team)` 投影（非完整回执明细）。
- **账本**：`node.completed` 与普通路径 `node.failed` 的 payload 在节点有 `node.team` 时附 `team: node.team`（runner `_summary`，含成员 `surface` 回执、rejected/violations、recoveries）；治理违规失败的 `node.failed`/`campaign.blocked` payload 附的是 `projectTeam(node.team)`（无明细），并带 `failureCode/teamViolationCodes/retryable:false/noAutoRetry:true`（可选 `nodeSurfaceFailure`）。不新增团队专用 kind，不写回旧事件。
- **tokens**：`outcome.tokens` 只保留一份 `=team.tokens`（lead+成员，含 cached）；engine 通用回写只把 `input/output` 累加到 `node.tokens` 与 `campaign.usage`（cached 不入总账，只留团队摘要），不重复加 lead。`fix.round` 归因与团队合计互不重复。
- **手册角色**：`manualRoleForKind(node.teamRole==="lead" ? "lead" : node?.kind)`，lead 节点注入 `lead.md`（role `lead`）；成员不是独立 unit/node，不单独渲染手册/验收，由 lead 的受管 prompt 与 lead 手册约束；lead 自身权限/只读/写域/审批照旧，成员继承 lead 不提升。
- **关闭/收尾**：runner 在 attempt 结束（成功、失败、取消、超时、重试）时 `finalizeTeamAttempt` 汇总成员与 lead 的 tracker usage/actualModel、关闭并尽力回收残留；中止路径 `closeTeamForAttempt` 幂等关闭；细节见 `runner-v3.md` 补充。`runner.teams` 可注入自定义 `TeamRegistry`（测试）。

### 17.3 边界补充

- **P1-3 受管 lead 强制 `session` 执行体**：计划期 `plan-v3`/`engine-runtime` 入口校验 `policy.nodeMode`、`plan.nodeMode` 或 `unit.nodeMode` 非 `session` → `plan_invalid`（不静默改回 session）；运行期 runner 在启动激活/建会话/发 prompt 之前再闸 `lead_requires_session`（fail-closed）。普通节点仍可使用 `subagent`。`manualRoleForKind` 与 `lead.md` 同步要求独立会话。
- **P1-4 异常路径收尾与单次入账**：runner `runAttempt` 正常返回与 catch 异常都先幂等 `finalizeTeamAttempt`；异常对象携带 `failureCode:"team_governance_failed"`、`noAutoRetry:true`、`teamViolationCodes`、`team` 摘要与合计 `tokens`（保留原异常 message 并追加 `; team_governance_failed` 标记）。engine 失败路径（`outcomeFromRunnerError` 等）接住这些字段并转成 `status:"failed"` outcome；治理违规分支使 lead 节点 **只记一次 `node.failed`、账本只入账一次、不自动重试、不进修复轮**；`fix.round.*` 不因治理违规开启/消耗；人工 retry 仍可用。payload/evidence 见 `ledger-events.md` 补充。
- **P0-1 工具面常量**：本文件不重复工具表；`lib/node-surface.js` 的 `GOVERNANCE` 与真实注册名由 `tests/redteam2-core.test.js` 表驱动双向差集为零（见 `runner-v3.md §10`）。
- **P2-5 `projectOwner_thrash`（最终）**：同工作区存在同目标活动单时要求 `supersedes + residuals`。带 `supersedes` 时必须：旧单存在（`store.getCampaign`）、同工作区（`workspaceIdOf(target)===workspaceId`）、非终态（非 `completed`/`cancelled`）、命中当前活动窗口，且 `residuals` 非空；任一缺失（伪造 id、已完成/已取消单、跨工作区 id、空 residuals）→ 409 `projectOwner_thrash` 并点名处方。无 `supersedes` 的异目标并行放行；合法交接（活动旧单 + 非空 residuals）通过并记 `supersedes`。
- **TeamRegistry 有界与脱敏**：`TeamRegistry.teams` Map 与 `memberToLead` Map **只增不删**，长寿命进程多轮/多 campaign 会持续累积；当前不做有界清理/淘汰。`projectTeams(campaign) ≤ 32` 只是摘要投影条数上限，不能限制注册表内存。 TeamRegistry 已按 TEAM_RETENTION_LIMIT=64 有界：仅淘汰最早 finalize 的团队，活跃/closed 未 finalize 团队不淘汰，并清理 memberToLead 与 childParents；projectTeam/projectTeams 用 ref-<12hex> 脱敏短引用（同投影内稳定可关联），label/reason/message/error 复用深度净化+截断（≤300/≤120）；回归见 `tests/team.test.js`、`tests/w68-backend.test.js`。

### 17.4 状态派生、duty v2、归档与预算

- **状态派生**：`lib/state-view.js` 纯函数提供 `deriveCampaignState`/`ensureSchemaV2`/`blockCategoryOf`/`nextActionsOfCategory`/`validateEvidenceProvenance` 等；引擎在状态迁移、block 产生/清除（`raiseBlock` 幂等、`clearBlockState` 把残留移入 `blockedHistory`，cause 如 `legacy_residual/user_paused/report_acked/superseded/resume`）、pause（清 block 入 history、不改未签 P0）时保持 `schemaVersion:2`/`blockSeq` 单调；旧快照读时归一副本，不批量迁移。`/api/state` 行投影见 `rest-api.md`；工具文本按派生验收/`nextAction`/canary 展示。attempt provenance：attemptId 在 prompt 构建前分配注入，producer 文件证据收口盖 `producerAttemptId`；verifier/auditor 证据经 `validateEvidenceProvenance` 校验（接受当前 producer attempt 根、verifier 自身根、manifest、共享只读根；拒 superseded 旧 attempt/跨 attempt 伪造/越界/哈希不符），失败写 `node.result={status:"failed",error:"证据 provenance 校验失败：…",provenanceProblems}` 并停批；旧快照无 provenance 文件证据兼容放行；非 OS 沙箱。P0 通道：`ackReport`（面板验证人类强回执，默认 `ackChannel:"panel"`）与 `recordReportSoftAck`（仅登记项目负责人会话工具调用，写 `softAck`/`softAckAt`，账本 `campaign.report.chairman_chat`；`softSuppressed` 只抑制 `p0.unacked/campaign.blocked/node.failed` 该 occurrence 对项目负责人的重复催办，不改 `ackState`/不降未签指标/不授权）。
- **归档/放弃**：`archiveCampaign`/`unarchiveCampaign`/`abandonCampaign` 仅人类入口（面板已验证 actor，或项目负责人模型基于当前回合真人消息调用 `cluster_user_action` 后由 engine 构造的 native actor，否则 403 `human_only`），只读实例 403 `read_only`；归档前 `archiveBlockerOf` 拒绝推进中/活跃节点/活跃驱动/在飞句柄（409 `campaign_in_flight` 等）；归档可逆、不改 status、不删账本/结果/证据，账本 `campaign.archived`；解档删 `campaign.archived/archivedAt`、`dutyReopenEpoch+1`（常规 duty 以新 occurrence 重新派生，不复活已闭环旧 duty，不改 `blockSeq`/上限约束）、不自动 resume/running，账本 `campaign.unarchived`；旧式仅 `status:"archived"` 无原状态元数据 409 `legacy_archive_unsupported`；放弃 = `cancel(reason:"abandoned_by_human")` → `campaign.abandoned`（`confirmed` 只记录面板二次确认事实；`cluster_user_action action=abandon` 单步记 `false`）→ 未归档则自动归档，事件序 `cancelled → abandoned → archived`，终态 409 `campaign_terminal`；归档 campaign 对 pause/resume 409 `campaign_archived`，排除 duty/tick，`/api/state` 默认排除、`includeArchived=1` 附带。`archiveSuggestions` 只读建议（见 `tool-schemas-v3.md`）。
- **预算冻结与收据**：`buildPlan` 调 `freezeBudget` 冻结 `plan.budget`（仅新计划，旧快照不追溯；公式/字段见 `plan-v3.md`）；`recordBudgetReceipt` 归一收据→按 `receiptId` 幂等归并 `campaign.receipts`→追加账本 `usage.receipt`→立即评估 warning/latch（终态/取消后迟到收据只记账不改状态；无稳定 receiptId 计 unknown；旧 input/output 摘要记 `legacy_summary` unknown）；启动/读取按账本 `usage.receipt` 增量重放并 `restartSettle`（活跃段只结算到最后持久 `lastObservedAt`，空窗 `unobservedGapMs`，账本 `campaign.budget.restart_settled`）。单相位时钟：进入 `planned/running` 置 `activeSince`，tick 只更新 `lastObservedAt`，离开 active 才结算 `activeMs`；`observeBudgetState` 80% warning 每维每上限一次（账本 `campaign.budget.warning` + digest 提醒，仅提醒不阻断）与首次越线置 latch（账本 `campaign.budget.exceeded`，不直接 block）；`beginBudgetAttempt` 登记 expectation+inFlight，`endBudgetAttempt`/`closeBudgetExpectations` 缺收据降级 coverage；`drainBudgetLatch` 在 inFlight=0 时对 `planned/running` 且无其他 block 写 `blocked(code:"budget_exceeded",category:"awaiting_human",nextAction:"human",evidence{trigger,inFlightAtTrip,overrunAtTrip,spent,limits,coverage,suggestions})` + P0 摘要/建议档位（不覆盖 paused/其他 block/P0/终态，可重入幂等）；token 硬上限仅 coverage reliable 时触发、wall 始终强制，不称全覆盖硬上限。收据归一 `normalizeReceipt` 仍只认 canonical 四桶（缺桶 `known:false`）；宿主字段映射已前移到 runner 收据适配层（`TurnTracker.collectReceipt`/`extractUsageReceipt` 共用 canonicalizer，见 `runner-v3.md`），因此真实宿主 `assistant/message`/stream/attempt 收据以完整四桶、`grossTokens=四桶和` 进入 `recordBudgetReceipt` 与 `usage.receipt` 账本，而非 `unknown/grossTokens:0`；`rawBuckets` 仅留诊断。回归 `tests/w70-budget.test.js`（真实宿主形状 → TurnTracker → fake-runner → engine，`maxTotalTokens=1` 触发 warning/exceeded/blocked/P0）。受管团队收据：engine 的收据来源合并 `outcome.receipts`（lead host 收据）与 `outcome.usageReceipts`（受管团队成员收据；异常路径 `error.usageReceipts`）后按 `receiptId` 幂等入账，两套前缀不重叠；`normalizeReceipt` 对显式 `known:false` 的 canonical 收据（即便四桶齐全且为零占位）保持 `known:false/grossTokens:null` 并保留其 reason，不洗成 known 0；团队部分未知成员收据仍入账计 unknown、不虚增 gross。回归 `tests/w70-budget.test.js` D1b 团队 known/部分未知端到端。`adjustBudget`（调用方已完成 `requireVerifiedHuman` 且 `actor.kind==="human"`、trust verified/local；只读/quarantined 409 `instance_read_only`）：`planBudgetAdjustment` 校验绝对新上限/`reason`/`confirmLower`/终态/归档；写 `campaign.budget.extended|lowered`（`before/after/spent/reason/actorKind:"human"/principalId/revision`），只清预算 latch、只复位变动维度 warning、不清 pause/其他 block/P0、不重试 failed、不重启被打断 attempt、不清计数/不移起点；原 `blocked(budget_exceeded)` 只解除该阻断并记 `campaign.budget.unblocked`，仍越线则重新 latch。 **收据口径补充**：P2——`extractUsageReceipt` 与 `TurnTracker.collectReceipt` 共用同一读取函数，支持嵌套 `event.data.message.usage`（并保留 `event.data.usage`），真实/兼容事件不再因路径差异变成 `usage_missing`。P1——`TurnTracker` 明细仍只留 64 条，`dropped>0` 时 `snapshot.usageReceipts` 追加每会话一条稳定的 `usage:<sid>:overflow` 合成 marker（`source:"usage:overflow"`、`known:false`、零占位桶、`reason:"receipt_window_truncated"`、`dropped:n`；id ≤200）；`maxReceiptSeq` 水位拒绝已淘汰 seq 的重复/重放事件，`usageRaw.buckets/receiptCount/knownCount/unknownCount` 仍只计真实调用且不双计（raw 桶保留全部 known 调用金额，包括被挤出明细的），marker 不计入这些计数。`selectTeamUsageReceipts` 把成员 marker 经 `outcome/error.usageReceipts` 交 `recordBudgetReceipt`；`normalizeReceipt` 保持显式 `known:false`（`grossTokens:null/buckets:null`），账本 `usage.receipt` 幂等记一条 unknown，使 `totals.unknown>0`、`coverage.reliable=false`（`lower_bound_only`）；`grossTokens/spent/coverage.paths` 只是窗口内已知收据的下界，token warning/硬闸在 coverage 不可靠时不宣称全覆盖。`totals.calls/known` 为窗口内明细 + 合成 marker 的收据口径，可能低于真实调用数（不在 budget 层伪造 known 聚合收据）；同一会话溢出只占一条 unknown marker，重放/重复账本条目按 `receiptId` 幂等不双计。回归 `tests/team-runner.test.js`/`tests/w70-budget.test.js`（P1/P2，含 fake-runner→engine 账本投影与 replayReceipts 幂等）。
- **token 软预算 / 墙钟硬上限**：`observeBudgetState` 在 coverage reliable 时按实时四桶毛耗（含 cacheRead）与 `maxTotalTokens` 比较，达/超只置软信号并追加 `campaign.budget.soft_exceeded`（每冻结上限基线一次）并发本项目负责人 inbox digest（强制去重仅提醒一次）；不置 `trippedAt`、不撤排队、不 drain/block、不产生 awaiting_human/P0、不等待人类。80% warning 按同一实时累计计算，每维每基线一次，发本项目负责人 inbox digest。`maxWallMs` 达/超仍置硬 latch（`dims:["wall"]`），撤未开始排队、不 abort 在飞，在飞结算后由 `drainBudgetLatch` 写 `blocked(budget_exceeded)/awaiting_human/P0`；其他审批/验收不变。`adjustBudget(id,input,{actor})` 校验 actor：`actor.kind==="human"`（面板已验证或当前回合原生会话消息）可调 token/墙钟，本项目负责人（`supervisor.sessionId` 对应 agent principal，或显式 host 信任）只能 token：`maxTotalTokens` 正整数或 `null`，任何 `maxWallMs` 输入 403 `budget_wall_requires_human`；内部调用 `adjustBudget` 传 agent actor 时只做校验后走同一引擎方法（预算调整入口：面板 `POST /api/campaign/budget/adjust`，或项目负责人模型基于当前回合真人消息调用 `cluster_user_action action=adjust_budget`；后者以当前回合真人消息构造 human actor，可调整 token/墙钟；普通 agent actor 仍只能 token）。token 变动清软超限基线/复位 token warning，不清墙钟硬 latch；仅墙钟变动清 `trippedAt` 硬 latch并复位 wall warning；只有新墙钟上限仍≤已耗才需 `confirmLower`/仍超 409 `budget_still_exceeded`。调整写 `campaign.budget.{extended,lowered,cleared}`（带 actorKind/principalId/actorSessionId/before/after/spent/reason/revision）；若解除原 `blocked(budget_exceeded)` 则追写 `campaign.budget.unblocked` 并重调度 pending（不清 pause/其他 block/P0、不重试 failed、不重启被打断 attempt、不清计数/不移起点）。`resumeBudgetBlocked(id,{reason},{actor})` 只允许本项目负责人对历史/当前预算阻断且墙钟未硬越线者显式恢复：写 `campaign.budget.resumed`，只解除该预算阻断并重调度 pending；墙钟硬阻断 409 `wall_budget_hard`，非预算阻断 409 `not_budget_blocked`。`hydrateBudget` 按 seq 重放 usage/warning/soft/exceeded/adjust/unblocked/resumed 事件，旧 token-only latch 只迁软不改状态。`budgetSummary` 输出新投影见 `panel-projection-v3.md`；不改 plan 冻结规则、r2/r3 审批与人类验收/签字流程（公开面不提供独立验收工具）。
- **受管团队等待与收据**：runner lead 异步等待（`leadFollowUpPending`：团队 open 且已接纳成员 running → `hold(members_running)`；否则 `setImmediate` 后读宿主 SessionState：`hasPendingLeadInput` → `hold(lead_pending_input)`、`running===true` → `hold(lead_turn_running)`；仅正常 completed 回合进入等待下一 turn/end，error/aborted 立即 `finalizeTeamAttempt`/`stopAttempt` 回收；`teamWait={rounds,reasons[]}` 留末 8 条）。成员/宿主 usage 原始四桶收据按 `receiptId` 幂等归集（`usage:<sessionId>:<seq>` / `host:<sid>:call:<stable>`，缺稳定身份记 unknown），lead 的 `outcome.receipts` 与成员的 `outcome.usageReceipts` 交 engine `recordBudgetReceipt`（按 receiptId 去重，lead 的 usage: 收据不重复交）；lead+成员 tokens 只计一次。缺事件/裁剪显式失败：`member_event_missing`/`member_id_missing`/`surface_restrict_failed`/`member_roster_unavailable`（`listDescendants` 收口复核，旧宿主无 API 兼容 `{checked:false}`），失败成员不接纳、不宣称受管，治理违规不可自动重试（见 §17.2）。
- **canary 与 plan 默认**：`canaryActive(campaign)`：新计划以物化 `plan.canary.effective===true` 为准（单单元 `effective:false` → 不做首单元探针、不做完成时轻验收、不阻塞首单元结算），旧快照无 `plan.canary` 回退 `policy.canary!==false`；轻验收、首单元探针 pending、canary 释放全部改用该判定。新计划默认 `capacity` 4/4/4/4、`maxParallel` 4、`canary` true（仅带 `plan.defaultsVersion` 的新计划；legacy 4/2/2/4、2、旧 canary）；预设展开/冲突见 `plan-v3.md`；**`plan.budget` 语义已合流：`planner.freezeBudget` 严格校验并冻结到 `campaign.budget`，`plan.budget` 仅为冻结后审计快照入 `plan revision`（运行期 `frozenAt` 不污染 revision），预算分档/收据/latch 以 `ledger-events.md` 为准**。

### 17.5 完成闸门与真实宿主归属

- **完成闸门**：`deriveAcceptance(campaign)` 返回追加 `verificationMode`（`independent|lead-self|unspecified|legacy`）、`independent`（仅 independent 为 true）、`verifyPending`、`verifyPendingIds`；verify 节点非 `cancelled/skipped` 且未「completed 且带对象 verification 且 pass!==false、checksOk!==false」即 pending；`verdict=passed` 条件排除 `lead-self` 并要求 `!verifyPending`。新增导出纯函数 `deliveryGate(campaign)`，返回 `{ok,code,error?,note?,acceptance,mode,independent}`；`engine.deliver` 与 `engine.accept` 开头均调用，不过返回 `{ok:false,status:409,code,error,acceptance[,delivery]}` 不写状态/账本。`lead-self` ok 仅 `code:"lead_self"` 非独立放行；`independent/unspecified` 要求 verdict passed 且 total>0 否则 `requirements_empty/verification_required/verification_incomplete`；legacy 有分母须全 accepted 否则 `acceptance_incomplete`。`deriveCampaignState` 投影追加 `deliveryGate` 摘要。`/api/state` 用完整快照派生。
- **真实宿主归属**：真实 runtime info 可能仅 `{runId,provider,id,local}`、无 `parentSessionId`；runner 订阅 `session/event`，从子 `session.header.parentSession` 与父 `subagent/catalog` 的 `childId` 缓存精确 child→parent，`subagent/start` 早到暂存 pending，header/catalog 到达后同步重放并补 `ctx.tools.restrict`，end/finalize 清理；`TeamRegistry` 精确 parent 映射隔离 lead。事件订阅按对象身份去重 ctx/root 双订阅。
- **验证边界**：完整 campaign 内部旧路径/ledger/coverage/latch 与真实模型收据、真机浏览器走查等以当前测试与独立验收记录为准；未验证项不得写成已通过。

## 18. 原生工作池与验收恢复边界

- **原生工作池 engine 接口**：`engine.queueNext()` 原子领取并提交 `claim/lease/attempt/inputHash/outputDir/boundary`；`engine.queueComplete()` 以 `claimId`+`result=delivered|blocked|released` 幂等提交，`delivered` 只进入待独立复核，不写 accepted。二者必须走现有单写者/`persist` 提交路径；返回 `claimReceipt` 中 `fencingToken`/`attempt`/`nextAction`。S2 审阅的 P1 未关闭前不得视为通过。首次建池通知与补叫共用 `queueAdmissionBlock`：pending `high_risk`/未批关口或任务非 `planned`/`running` 时不投递、不写 `workQueueDispatch`/账本、不记冷却；真实 Leader claim 时把团队与在跑 assignment 写入 `campaign.teamIds`/`campaign.teamAssignmentIds`。
- **边界执行归属**：普通任务/批量的 `boundary` 的 `writeScope/maxTokens/deadlineAt`（折合内部 `maxWallMs`）/`workerLimit` 必须在真实权限/预算/时限/领取上限执行面落地，不能只注入提示词；向现有常驻团队交办（含 `plan`）当前只强制执行 `workerLimit`，其余字段由工具入口以 `TEAM_BOUNDARY_UNENFORCEABLE` 拒绝；`workerLimit=0` 只允许 Leader 本人。旧工具名下的参数与门禁不是当前 `cluster_task start` 的 schema，不能平移到新面。
- **验收与恢复**：delivered 触发不同执行实体的独立复核；机器 verdict 与真人 accepted 分账留证；插件更新/重启按 lease/attempt 恢复或安全重试、旧 watcher 迟到回执不得覆盖新 attempt、不因更新直接把 running 写业务失败。未完成验证前仅能写「实现中/待复验」。
- **报告**：`cluster_task report` 的普通进展默认进入可拉取记录，例外按现行通道提醒；原团队独立报告入口退隐，语义并入 report/view。具体存储/提醒接线与 `outcomeMetrics` 生产写入仍待实现验证。

## 19. 常驻团队交办终局（尚未完成最终人类验收）

- **合格终局报告与“已报待收口”**：终局报告资格取当前交办的最新团队汇报记录，须 `kind:"completed"`、`teamId/assignmentId` 匹配当前交办、服务端 `reportId` 非空、`text` 非空且归一后至少一条非空 `evidence` 引用/指针；evidence 只是最低语法门槛，服务端不核验路径存在或内容可读，也不据此宣称报告已核对/可回读。汇报自身的 `deliveryState` 不参与资格（失败/未送达的报告记录仍可能作为终局依据）。报告写入后，若当前 assignment 仍 `running`，`noteTeamFinalReportReceived` 把 `closeout` 记为 `reported_waiting_closeout`/`final_report_received` 并返回 `assignmentState:"running"`；这**不关闭交办**。报告先到而 watcher 尚未启动时，watcher 保留该“已报待收口”状态，不覆盖回 `waiting_final_report`。输入校验、证据形状与工具回执见 `tool-schemas-v4.md` 与 `state-files.md`。
- **有界等待与终局判定**：`watchTeamAssignment` 先以 `teamWatchTimeoutMs`（默认 60 分钟）限定整体等待；初始 closeout 为 `waiting_final_report`/`leader_turn_running`，等待本身用 AbortController 驱动 `runner.tracker.waitTurn(..., {signal})`，超时不以 completed 冒充。报告所在回合格必须正常结束（`waited.end.reason.kind === "completed"`）；报告已落但回合不结束仍按 `watch_timeout` 失败。回合正常结束后，若 `leadFollowUpPending` 仍成立则进入追等，最多 8 轮；**追等总时限只在第一轮设置一次**：`followUpDeadlineMs = min(watchDeadlineMs, followUpStartedAt + teamFollowUpTimeoutMs)`（默认 10 分钟），后续轮次不得刷新，8 轮只是轮次上限而不是 8 倍时限；轮次/截止/原因持续写入 closeout。追等自身总预算先到期记 `follow_up_wait_timeout`；期限被初始 `teamWatchTimeoutMs` 剩余总等待截短、到点仍由总等待到期触发时记 `watch_timeout`；到达 8 轮仍 hold 记 `turn_follow_up_limit`。已收合格终局报告且报告所在回合格正常结束后，纯 `lead_pending_input`/`lead_turn_running` 的 hold 记 `followUpSkippedReason` 并直接结束等待；`members_running` 不跳过，继续追等并保持 `reported_waiting_closeout`。缺合格报告的正常回合在追等结束后最多补催 2 次：仅当最新 assignment 仍 running、整体等待预算未用完、无运行态治理违规且 `steerSession(...).delivered === true` 才计一次并等待下一回合；投递失败不伪造计数，按现有失败口径收口；补催等待仍受 `teamWatchTimeoutMs` 约束。最终结算前重读报告：运行态治理违规同步为持久历史并优先判 `team_governance_violation`；缺合格报告判 `failed/final_report_missing`，不静默 completed。非 completed 回合的 `stopReason` 为 `watch_timeout`、`follow_up_wait_timeout`、`turn_follow_up_limit` 或 `turn_<kind>`；watcher 因 dispose 退出不结算，由重启恢复处理。等待轮次、补催次数细节与配置权威见 `plugin-lifecycle-v3.md`、`runner-v3.md` 的 lead follow-up 约束。
- **结算顺序**：正常终局先把终态 assignment、settled `closeout` 与回执种子落盘；落盘失败回滚名册并返回，不记事件、不宣称为 settled。落盘成功后依次追加 `team.assignment_completed|failed`、结算规划交办、清理运行态成员并处理 `team.retired`，最后才 `await` sponsor 终态回执投递；sponsor steer 不阻塞核心落账，投递失败也不回滚已落定终态。`prompt_failed` 路径同序：先写终态；仅落盘成功后记 `team.assignment_failed`，active 团队清理该交办运行周期，若团队已 draining 且本次结算使其立即退役则 finalize Lead runtime 并记 `team.retired`，之后才投递终态回执；持久化失败不记事件、不清理、不投递。watch 异常兜底路径先落盘 `failed/watch_failed` 并记事件，再投递回执；回执仍失败不回滚终态。回执状态/字段/至少一次边界见 `state-files.md` 与 `ledger-events.md`。
- **补投与重启**：`retryTeamAssignmentReceipts()` 在每轮 supervisor tick 的 `retryPendingReports` 之后执行，宿主 ready 也触发一次；只扫描带 `closeout.receipt` 且未 delivered/suppressed/不可重试的终态 assignment，按尝试上限与退避补投，旧终态没有回执则不补种、不群发。启动 `loadTeamState` 将仍 `running` 的交办收口为 `failed/runtime_restarted`，若有合格报告则带入终态回执，种子为 pending；已终态 assignment 不回溯改判。只读/隔离实例跳过投递并保留 pending。该补投不使用新定时器、不新增账本事件，也不产生审批/验收。

## 20. 节点级等待、独立分支与负责人提醒

- **节点级等待不阻塞其他分支**：attempt outcome `awaiting-human` 只把该节点置 `awaiting-human` 并确保存在 `deferral:true`、`deferredTargets` 含该节点的可回答问题；不直接把 campaign 置 `awaiting-human`。等待闭包以 `awaiting-human`/`deferred` 节点为种子，沿 `node.deps` 向下游求闭包；`step()` 仅在 pending 全部落在闭包内且无 running/inflight 时调用 finalize。闭包外还有 ready/pending 分支时继续调度；canary 首单元本身或依赖闭包等待人类时不触发 `CANARY_DEFERRED` 且不阻挡其他单元；下游 pending 不被误判 `DEPENDENCY_UNSATISFIABLE`；真正的 cancelled/missing 依赖仍按原语义 blocked。提醒分类（`includeOpenTargets:true`）还把开放问题 `deferredTargets`（含直接指向的工作池条目）作为条目级等待种子，下游一并进入等待闭包；只有被 open question 明确关联的条目才算人工等待，技术失败 `blocked`/`blockedAt` 不算，12 分钟空闲提醒照常触发；所有明确关联条目都等待时按整项等待处理，50 分钟与 12 分钟提醒均不误催。
- **收口与恢复**：`evaluateFinalize`/`finalize` 在等待闭包外存在 `pending/running/queued` 分支时不会整体进入等待（finalize 早退 `waiting:true`）。`answerQuestion`/`approve` 恢复对应 deferred/awaiting 节点；campaign 原本在 running 且仍有独立分支时保持 running，不降回 planned/awaiting，仅整项只剩等待时才整体等待。`reconcile` 对 running 的不安全活跃节点转 deferred 后同样计算等待闭包：闭包外仍有 `pending/running/queued` 时保持 running 并 schedule，仅全部可推进分支落入闭包才整单 `awaiting-human`；旧 `awaiting-human`/`deferred` 若闭包外仍有可推进分支且无待批审批/未批 `high_risk` 关口，恢复 running。P0 `REPORT_GATE`、high_risk 审批、显式 `paused`、失败类 blocked 的作用域不变。
- **50 分钟负责人提醒**：`nudgeStaleProjectOwner` 委托 `owner-reminder.js`，用 `owner-progress.js` 的独立分支真实进展指纹判定；只有存在独立分支、存在在跑/可推进场景、非整项等待、非 12 分钟空闲场景且有在岗负责人时才可能触发。仅 `delivered===true` 才增加 episode 送达数、写 `campaign.project_owner.nudged` 与 `projectOwnerNudgeAt`；失败不计数、30 分钟后同 id 重试；每 episode 最多 2 次成功送达、间隔≥60 分钟。指纹只认独立分支节点/attempt、单元/工作池、团队交办/Leader 主动汇报与角色主动 `cluster_task.report`；团队交办通过真实 `teamAssign(planningHostTaskId)` 写入 `assignment.taskId`，真实 Leader claim 写入 `campaign.teamIds`/`campaign.teamAssignmentIds`；排除 `updatedAt`/`lastProgressAt`/自动进度报告/提醒自身。episode 内存于 `_ownerProgressNudges`，不新增 timer/状态文件。真实进展、离开 running、整项等待、无目标/停机/空闲场景会重置或跳过。
- **12 分钟空闲提醒**：`notifyIdleUnfinishedOwners` 委托 `owner-reminder.js`，整项只剩等待真人的 campaign 不触发；其余触发、成功送达计数、失败不计数/冷却、内存 `_ownerStallNudges` 语义不变。文案改为有授权内下一步继续派工、仅等待分支保持挂起、不暂停/停掉其他可推进工作、不重复催问，不再诱导“明确 paused 还是 stop”。
- **提示词/审计对齐**：Owner 管理基线第 7 条、SKILL 停止段、在岗检查卡、压缩复习、DUTY hint/footer 统一写明「可问但提问不停止其他工作；只挂起依赖该决定的分支，其余继续；不暂停整任务、不轮询；必要关口不误伤无关分支」，并补「问答与沉默不等于签字；high_risk/project_final/不可逆仍须用户本轮明示」。SKILL 硬预算为 8700 bytes。
- **送达回执**：`steerSession` 对 `agent.steer`/followup 显式返回 `ok:false`/`accepted:false`/`delivered:false` 或布尔 `false` 时按未送达返回 `{delivered:false,reason:"send_rejected"}`，不计数、不推进冷却；void/undefined 或非拒绝回执仍按旧成功口径。
