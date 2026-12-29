# Runner v3 契约：只读闸门、生命周期与 Envelope 接入

来源：`dsh-plugin/lib/runner.js`（实现）、`dsh-plugin/tests/runner.test.js`（41 条测试）、
`dsh-plugin/tests/helpers/host.mjs`（假宿主）、`dsh-plugin/tests/helpers/clock.mjs`（注入时钟）。
依据：现行任务/证据/执行契约与 0045；`result-envelope-v3.md`；`policy-schema-v3.md`。
状态：v3 执行契约。当前支持基线为 DSH `0.4.0-rc.1+`；下文中标注「DSH 0.2.1」处为**历史版本实现记录（当时 DSH 0.2.1）**，不代表当前支持基线；旧版本不在支持范围、未验证。
本文描述 runner 的**对外行为**；失败原因与 engine 的联动见 `engine-runtime-v3.md` §2。engine 如何消费这些字段属于 engine 侧契约（`supervisor-v3.md`），本文只保证不改变 engine 已依赖的旧字段。

> **公开面说明**：现行公开工具面为 `cluster_task`/`cluster_team`/`cluster_user_action`/`cluster_peers`/`cluster_peer_send`（`tool-schemas-v4.md`）。受管 Leader 只能使用 `cluster_task` 的限权动作与窄 peer 工具；普通节点/成员不得因 `cluster_task` 获得管理或分派权；`cluster_team` 仅项目负责人可用。旧工具名已退出公开面。

## 1. 范围与宿主事实

runner 的输入是 engine 选出的 `{campaign, node}`，输出是一个可落账的执行结果。DSH 宿主提供的事实
决定了实现边界：

| 宿主事实 | runner 的应对 |
| --- | --- |
| 没有 `ActorContext`；`ctx.get(name)` 是唯一服务入口，服务可能缺失 | 每个服务都判空；只读能力不满足时**在启动前拒绝**，不猜 |
| `permissionPresets` 的接口以当前宿主探测为准（历史 0.2.1 实现记录：写入口 `set(session, preset)`、复核口 `current(session)`，无 `setPreset`） | 只认实际可用的 `set`+`current`；缺任一判不可用，不猜旧签名 |
| `set`/`current` 的目标是**会话对象**，来自 `sessionController.resolveAgent(sessionId).agent.session` | 先解析出 `agent.session` 再写入/复核；解析不到即 fail-closed，不用 sessionId 字符串猜宿主签名 |
| 历史 0.2.1 实现记录：`sandbox.describe()` 不是该版本 API（宿主无 sandbox 服务） | `sandbox.describe()` 仅旁路观测（记录 `enforcement`/`enforcementError`）；缺失、抛错、`partial` 都不阻断只读执行 |
| `workspaceRegistry` 可能返回 `{id,path}` / `{workspace:{id,path}}` / `{record:{id,path}}`，也可能没有 id | 统一归一取 id；拿不到 id 就保留 `cwd` 建会话，不把 `null` 写进 workspaceId |
| 子代理 `startActivation` 没有 timeout 字段，只能 `signal` + `activation.dispose()` | 超时由 runner 的注入 clock 统一控制，到点主动 stop |
| 宿主 LLM 元数据没有模型 `family` | `actualModel.family` 一律 `null`，并外置 `actualModelEvidence.reason` |
| 事件流 `session/event` 的 `turn/end` 才是回合完成信号 | runner 以 `turn/end.seq > baseline` 判定本轮完成，不以文本猜测 |

runner 不读文件、不做 `realpath`：artifact 校验通过注入的 `checkArtifactPath` 回调完成，回调由
engine/server 提供（见 `result-envelope-v3.md` §7）。

## 2. 只读能力判定矩阵

### 2.1 何时要求只读

| stage | writeMode | 要求只读 | 行为 |
| --- | --- | --- | --- |
| S0 / S1 | 任意 | 是 | 先探测能力；不可用则拒绝启动 |
| S2 / S3 / S4 | `readOnly` | 是 | 同上 |
| S2 / S3 / S4 | `partitioned` / `shared` | 否 | 不写预设、不探测沙箱 |
| 缺失 / 未知 stage | 任意 | — | **直接拒绝**（`unknown_stage`），无法判断采用阶梯 |
| 任意 | 缺失 | — | **直接拒绝**（`missing_write_mode`） |
| 任意 | 未知值 | — | **直接拒绝**（`invalid_write_mode`） |

`stage` 大小写不敏感（`s1` 归一为 `S1`）；`writeMode` 只认 `readOnly` / `partitioned` / `shared`，
其余字符串不降级。判定函数 `readOnlyRequirement()` 可单独调用，返回
`{required, stage, writeMode, stageRequires, missingStage, missingWriteMode, unknownWriteMode}`。

### 2.2 只读可用（`detectHostCapabilities`）

判定按当前 DSH（支持基线 `0.4.0-rc.1+`；历史 0.2.1 记录为 `permissionPresets` 三件套 + `sessionController`）的实际 API；同时满足才算可用，
任一不满足都返回 `available=false` 并把原因放进 `reasons`：

1. `permissionPresets` 服务存在，且 `resolve("read-only")` 返回的 `preset.sandbox === "read-only"`；
2. `permissionPresets.set` 是函数（真实写入口 → `presetWriter="set"`、`presetWritable=true`）；
3. `permissionPresets.current` 是函数（真实复核口 → `presetCurrent=true`）；
4. `sessionController.create` 与 `sessionController.prompt` 都是函数。

`sandbox` 服务**不参与放行**。宿主有 `sandbox.describe()` 时只把 `enforcement`
（`full`/`partial`/`unknown`）与 `enforcementError` 记进快照供排障；服务缺失、`describe` 抛错或
`enforcement=partial` 都不进 `reasons`、不改 `available`。真正 fail-closed 的点是写入/复核失败（§2.4）。

| reason | 阶段 | 含义 |
| --- | --- | --- |
| `permission_presets_unavailable` | 探测 | 宿主没有 permissionPresets 服务 |
| `preset_writer_unavailable` | 探测 | 没有 `set(session,preset)` 写入口（只有旧 `setPreset` 也算缺） |
| `preset_current_unavailable` | 探测 / 写入后复核 | 没有 `current(session)` 复核口 |
| `preset_resolve_unavailable` | 探测 | permissionPresets 没有 `resolve` |
| `readonly_preset_unresolvable` | 探测 | `resolve("read-only")` 抛错或拿不到预设 |
| `readonly_preset_resolves_writable` | 探测 | read-only 预设实际解析成可写沙箱 |
| `session_controller_unavailable` | 探测 | 无法创建/驱动节点会话（`create`/`prompt` 缺失） |

返回值同时包含 `sessionController` / `permissionPresets` / `sandbox` / `subagents` / `tools` /
`approval` 的逐项探测结果，以及 `readOnly.checkedAt`，便于落账排障。`readOnly` 快照字段：
`available`、`presetName`、`presetSpec`、`presetWriter`、`presetWritable`、`presetCurrent`、
`enforcement`、`enforcementError`、`reasons[]`、`checkedAt`。

### 2.3 启动前闸门

`assertReadOnlyExecutable({ctx,campaign,node,signal,capabilities})` 在**创建会话之前**执行；
也兼容脚本/单测的 `{host,stage,writeMode}` 入口（`host` 可为 `{get,on}` 的 ctx 或 `{ctx}` 包装）。

- 不要求只读：返回 `{required:false, ok:true}`，不调用任何探测；
- 要求只读且能力不足：抛 `RunnerError(code="readonly_unavailable")`，`details` 包含
  `reason`、`reasons[]`、`stage`、`writeMode`、完整 `requirement` 与 `readOnly` 探测快照；
- 未知/缺失 stage 或 writeMode：分别以 `unknown_stage` / `missing_write_mode` / `invalid_write_mode`
  拒绝，即使沙箱能力齐全也不执行；
- 调用方 signal 已 abort：抛 `RunnerError(code="aborted")`。

`execute()` 不捕获这个异常：engine 必须先拒绝节点（通常是 `paused` 或 `failed`），不得降级成
"普通会话再试"。

### 2.4 运行中与结束前复核

调用方（`NodeRunner`）在要求只读时做两次「解析 → 写入 → 复核」：

1. **会话创建后、任何模型调用前**：`sessionController.resolveAgent(sessionId)` 取 `agent.session`
   → `permissionPresets.set(session, "read-only")` → `permissionPresets.current(session)` 必须返回
   `"read-only"`。任一步失败 → `RunnerError(code="readonly_unavailable")`，取消会话并拒绝，不进入模型回合；
2. **回合结束后**：`assertSandbox()` 先复核能力快照（`readOnly.available` 不成立 → `reason="readonly_unavailable"`，
   `details.reasons` 给探测原因），再**重复一次**「解析 → set → current」（防止运行中被改回可写）。

写入/复核链的 `details.reason`：

| reason | 触发 |
| --- | --- |
| `missing_session` | `assertSandbox()` 没有 sessionId |
| `readonly_unavailable` | 结束前能力快照已不可用（`details.reasons` 带探测原因） |
| `session_resolver_unavailable` / `session_resolve_failed` | `sessionController.resolveAgent` 缺失或抛错 |
| `session_object_unavailable` | 解析结果没有 `agent.session` 对象 |
| `preset_writer_unavailable` | 没有 `set(session,preset)` |
| `preset_write_failed` | `set` 抛错 |
| `preset_current_unavailable` / `preset_current_failed` | `current` 缺失 / 抛错 |
| `preset_not_readonly` | `current(session)` 不是 `"read-only"`（`details.observed` 带实际值） |

复核失败不会把节点判成功：结果 `status` 改为 `failed`，并携带 `readonlyFailure="readonly_unavailable"`
与 `readonlyFailureDetail`（即该 `RunnerError.details`，含 `reason`/`sessionId`/`observed` 等）。
engine 侧把这些原因写进 `node.error`、`node.result.error` 与账本 `node.failed.payload.cause`，
不让"缺少 envelope"覆盖真实原因（见 `engine-runtime-v3.md` §2）。

子代理模式在 `startActivation()` 返回 `childId` 后立刻走同一条「解析 → set → current」。宿主没有
"创建时即带预设"的入口，因此存在"子代理已启动、预设尚未写入"的极短窗口；写失败会 `dispose()` 并拒绝，
不会继续执行，更不会降级回 session（`RunnerError` 永远不触发 fallback）。`childId` 也必须能被
`resolveAgent` 解析出 `agent.session`，否则按 `session_object_unavailable` fail-closed（见 §9-2）。
工具面不同：provider 为本地 continuable 时，runner 先预留 `childId` 并登记节点画像，宿主在
`agent/created` 等待异步监听器完成，插件据此在首条请求前安装准确工具面；非 continuable provider
或旧宿主忽略预留 `childId` 时回退旧激活路径，并保留下述 `nodeSurfaceWindow` 窗口。DSH 内置
`spawn`/`fork` 与插件默认 `agent-cluster` 均为 continuable。

## 3. 执行生命周期

```
execute({campaign,node,signal,prompt,onSession,checkArtifactPath})
  ├─ disposed? → RunnerError(runner_disposed)
  ├─ acquireSlot()                       # 跨 campaign 全局并发上限 maxActiveSessions
  ├─ assertReadOnlyExecutable(...)       # 见 §2.3；不通过直接抛
  ├─ createAttempt(signal)               # AbortController + 外部 signal 联动
  ├─ runAttempt()
  │    ├─ Promise.race(performAttempt, timeoutPromise, abortPromise)
  │    ├─ timeout → stopAttempt("timeout") → status=failed, stopReason=timeout
  │    ├─ abort   → stopAttempt("aborted") → status=cancelled, stopReason=aborted
  │    └─ error   → stopAttempt("error")   → 原样抛（只读 RunnerError 不被 abort 掩盖）
  │    └─ performAttempt()
  │         ├─ session 模式：create → [resolveAgent→set→current 复核] → selectModel → approval.setPolicy(never)
  │         │                → tracker.mark → prompt(queue) → waitTurn(turn/end)
  │         │                → [assertSandbox 再写+复核] → 汇总 text/tokens/actualModel
  │         └─ subagent 模式：reserve childId + register node surface
  │                          → startActivation(provider=agent-cluster, delivery=caller, childId, signal)
  │                          → [resolveAgent→set→current 复核(childId)] → await activation.result
  │                          → [assertSandbox 再写+复核] → 汇总
  │         └─ 子代理启动失败即节点失败（fail-closed），不自动回退会话模式
  ├─ parseNodeResult(text)               # 旧字段，保留
  ├─ parseEnvelope(text, campaign,node)  # §4
  └─ 汇总 outcome + modeUsed + startedAt/durationMs
```

slot 在 `finally` 释放；attempt 在 `executeUnlocked` 的 `finally` 从活动表移除；timer/listener 在
`runAttempt` 的 `finally` 清理。

## 4. Envelope 接入

### 4.1 提取与校验

- 从节点输出文本中提取 JSON：先整段，再逐个 ` ```json ` 代码块（允许未闭合围栏）；
- 候选对象只要带 `schemaVersion`，或同时带 `campaignId/nodeId/attemptId/status`，就按 Envelope 校验；
- 校验使用 `artifacts.validateEnvelope(candidate, expected)`，**不抛异常**；
- expected 口径与 engine 的 attempt 一致：

| 字段 | expected |
| --- | --- |
| `campaignId` | `campaign.id` |
| `nodeId` | `node.id` |
| `attemptId` | `a` + `String(node.attempts || 1).padStart(4,"0")`（`a0001`、`a0002`…） |
| `executionRevision` | `node.executionRevision` → `campaign.executionRevision` → `node.revisions.executionRevision` → `campaign.revisions.executionRevision`；都缺失时不比对 |

- 合法：`envelope` 为规范化对象，`envelopeDigest = sha256(canonicalJson(envelope))`（64 hex）；
- 非法但像 Envelope：`envelope=null`、`envelopeErrors=[{code,field,message}]`、`envelopeDigest=null`；
- 没有 Envelope：`envelope=null`、`envelopeErrors=[]`，旧 `structured=parseNodeResult(text)` 照旧；
- runner 永不因为 Envelope 非法而抛错或伪造成功；engine 依据 `envelope`/`envelopeErrors` 决定是否算验收通过。

### 4.2 actualModel

优先级：**宿主回执**（`assistant/message.message.source {provider,model}`）→
`sessionController.selectModel()` 回执 → `node.model` 请求值 → `null`。

```json
{
  "actualModel": { "provider": "...", "model": "...", "family": null },
  "actualModelEvidence": {
    "source": "session_assistant_message",
    "family": null,
    "reason": "host_llm_metadata_has_no_family"
  }
}
```

`source` 可为 `session_assistant_message` / `session_select_model_receipt` / `requested_selection` /
`unavailable`。`family` 恒为 `null`：DSH LLM 元数据没有族信息，不伪造，交 verify 侧判独立族。

### 4.3 artifactManifest

```json
{
  "checked": true,
  "artifacts": [{ "...": "原 envelope 字段", "path": "归一化路径", "absolute": "/ws/...", "matchedScope": "src/", "checked": true }],
  "rejected": [{ "artifactId": "...", "path": "...", "reason": "path_outside_workspace", "message": "" }]
}
```

- 回调来源：`execute({checkArtifactPath})` 优先，其次构造器 `new NodeRunner(ctx,{checkArtifactPath})`；
- 回调入参：`{workspaceId,path,writeScopes: node.writeScope || node.writeScopes || []}`；
- 回调返回 `{ok:true, normalized, absolute?, matchedScope?}` 才进入 `artifacts`；
  `ok:false` → `rejected[].reason`；回调抛错 → `rejected[].reason="artifact_check_failed"`；
- 没有回调：`checked=false`，清单仍返回，每项 `checked:false`（明确"未校验"，不算通过）；
- 没有 Envelope：`artifactManifest=null`；
- runner 自身不 `realpath`、不读盘，避免把执行环变成文件系统判官。

## 5. 返回字段（engine 兼容契约）

旧字段全部保留，新字段只增不改：

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `status` | `completed` / `failed` / `cancelled` / `awaiting-human` | 执行状态；`structured.status=blocked/awaiting-human` 且原为 completed 时转 `awaiting-human` |
| `structured` | object | `parseNodeResult(text)` 结果；无 JSON 时为 `null` |
| `envelope` | object / null | §4 规范化信封 |
| `envelopeErrors` | array | 校验错误；合法或非 Envelope 文本为 `[]` |
| `envelopeDigest` | string / null | 规范化信封的 sha256（64 hex） |
| `actualModel` | object / null | `{provider,model,family:null}` |
| `actualModelEvidence` | object | `{source,family,reason}` |
| `artifactManifest` | object / null | §4.3；无 Envelope 为 `null` |
| `modeUsed` | `session` / `subagent` | 实际执行模式 |
| `modeFallbackReason` | string / null | 兼容字段：历史回退原因；现实现不再自动回退，恒为 `null` |
| `sessionId` | string / null | 节点会话或子代理 childId |
| `text` / `allText` | string | 最后一条 / 全部 assistant 文本 |
| `tokens` | `{input,output,cached}` | 由 `normalizeUsage` 归一 |
| `stopReason` | string | `completed` / `error` / `timeout` / `aborted` / `disposed` / 子代理原值 |
| `timedOut` | boolean | 仅超时结果携带 |
| `error` | string | 失败原因；只读复核失败时追加明细 |
| `readonlyFailure` / `readonlyFailureDetail` | string / object | 只读复核失败的 code 与 details |
| `nodeSurface` | object / 缺省 | 节点人机交互面裁剪回执：`{mechanism:"tools.restrict",scope:"node-agent",denied[],verifiedAbsent[],unverified[],resolution,appliedAt}`；裁剪成功才携带。受管成员同步裁剪另有 `guarded[]`（restrict 无法移除的 agent-scoped 工具，如 `subagent`，改用宿主 `tools.guard` 按名拦截并用 `tools.guardReason` 回读确认不可调用；guard 注册/回读失败 fail-closed，不写入 `verifiedAbsent`）；异步 `applyNodeSurface` 成功回执同样带 `guarded[]`（`ignored` 中不可移除但已 guard 的工具） |
| `nodeSurfaceWindow` | object / 缺省 | 非 continuable provider 或旧宿主忽略预留 `childId` 时：`{reason:"activation_has_no_surface_param",mode:"subagent",sessionId,at}` 表示「已激活、未裁剪」的窗口；支持预留 `childId` 的路径在 `agent/created` 前已裁剪，不产生该窗口 |
| `nodeSurfaceFailure` / `nodeSurfaceFailureDetail` | string / object | 裁剪 fail-closed 失败时的 code（`node_surface_unavailable`）与 details（`reason`、`sessionId`、`stillVisible?`）；runner 以 `RunnerError` 抛出，engine catch 转成 outcome 同名字段 |
| `startedAt` / `durationMs` | number | 使用注入 clock 的 `now()`，测试里可确定性断言 |

`execute()` 对"能力不足 / writeMode 非法 / runner 已 dispose / 宿主创建会话失败"是**抛异常**；
对"节点执行完成但结论失败、超时、中止、只读复核失败"是**返回 failed/cancelled 结果**。engine 必须
两者都处理（前者在 `engine` 的节点 catch 中）。

## 6. steer 契约

`steerNode(sessionId,text)` 永不抛：

```json
{ "delivery": "steered", "deliveryState": "accepted", "queued": false, "accepted": true }
{ "delivery": "failed",  "deliveryState": "failed",   "queued": false, "accepted": false, "error": "..." }
```

- 宿主 `prompt(request,{mode:"steer"})` 返回 `accepted:false` → `failed`；
- 宿主抛错 → `failed`（原因截断 200 字符），绝不把插话失败升级成节点失败；
- 空 sessionId / 没有 `sessionController.prompt` → `failed`。

engine 的 `addConstraints()` 依赖这个"不抛"约定；`steerNode` 自身也只做形状归一，不重试。

## 7. timeout / abort / dispose

| 动作 | 触发 | 行为 | 结果 |
| --- | --- | --- | --- |
| 超时 | `campaign.policy.timeoutMs`（缺省 `config.nodeTimeoutMs`，再缺省 20 分钟）经注入 clock | `stopAttempt("timeout")`：abort → `activation.dispose()` → `sessionController.cancel()` | `status=failed`、`stopReason=timeout`、`timedOut=true` |
| 外部 abort | 调用方 `signal` | 同上，`stopAttempt("aborted")` | `status=cancelled`、`stopReason=aborted` |
| runner.dispose | engine/测试主动收口 | 摘 `session/event` 监听器、拒绝 slot 等待者、对所有在跑 attempt 执行 `stopAttempt("disposed")` | 在跑 execute 以 `cancelled` 结束；返回 `{attempts, listeners}` receipt |

- `dispose()` 幂等：重复调用返回同一个 promise；dispose 后 `execute()` 抛 `runner_disposed`，
  `start()` 抛 `runner_disposed`；
- `stop()` 是 `dispose()` 的别名；
- timeout 与 abort 的 timer 使用注入 clock（`createClock()`），测试不产生真实等待；
- 截止时间无法解析（非有限正数）回退 20 分钟；`Infinity` 表示不设超时。

## 8. 测试证据

`tests/runner.test.js` 与当前门禁覆盖以下行为（用例数与结果以当前输出为准）：

- 能力探测：`set`+`current` 且无 sandbox 判可用 / `describe=partial` 不阻断 / sandbox 服务缺失不阻断 / 旧 `setPreset` 不算可用 / 缺 `set` / 缺 `current` / read-only 预设解析成可写即拒绝；
- 只读矩阵与闸门：S0/S1/readOnly、partitioned 跳过、未知 stage、缺失/未知 writeMode、拒绝时不建会话、`{host,stage,writeMode}` 入口；
- 会话只读：创建后 set+current、结束前两次写、复核被改回可写、current 抛错、set 抛错拒绝且不发 prompt、解析不到 `agent.session` 拒绝；
- workspace：嵌套 `{workspace:{id}}` 取真实 id、只有 path 时退回 cwd 不写 null；
- timeout / abort / dispose：真停会话、状态映射、幂等与监听器清理；
- steer、Envelope（合法摘要、身份不匹配、非法 status、无 Envelope 保留旧行为、executionRevision 优先 node）、actualModel、artifact、subagent（成功、回退、只读失败不降级、超时 dispose）。

## 9. 已知限制与未决

1. **没有 ActorContext**：只读能力只能按"服务存在 + 探针结果"判定，无法绑定到具体 agent 身份；
   若宿主后续提供 actor 级预设查询，应扩展 `detectHostCapabilities` 并在 expected 中记录 actor。
2. **子代理预设窗口**：`startActivation` 没有权限预设参数，权限写入仍在拿 `childId` 后立即复核，
   写失败即 dispose；工具面已改为预留 `childId` + `agent/created` 先裁剪，首条请求不再带全量工具。
   若宿主后续支持 `agentOptions.permissionPreset`，权限窗口也应前移。
3. **family 缺失**：宿主 LLM 元数据没有模型族，`actualModel.family=null`；独立族校验只能靠 verify
   侧的人工/规则判断，不能由 runner 伪造。
4. **`set`/`current` 只认会话对象**（历史 DSH 0.2.1 记录：`set(session,preset)` / `current(session)`），
   session 来自 `resolveAgent(sessionId).agent.session`。runner **不退回 sessionId 字符串**，解析不到
   `agent.session` 即 `session_object_unavailable`（宁可拒绝也不猜签名）。若后续宿主改为接受 sessionId 或
   actor 级预设，应扩展 `resolvePresetSession` 并同步本节与 §2.2。
5. **全局并发**：`maxActiveSessions` 默认 4，是 runner 进程内闸门；与 engine 的 `effectiveK` 不是同一层，
   engine 仍须自己算容量（见 `capacity-v3.md`）。
6. **`enforcement` 不是合规证据**：历史 DSH 0.2.1 无 `sandbox.describe()`，`readOnly.available` 只证明
   "宿主有 resolve/set/current 且 current 回执为 read-only"；`enforcement` 字段仅为观测值，不能当作
   只读已生效的证明。子代理的只读窗口（§9-2）同样只能靠 `current` 复核兜底。

## 10. 修复轮、受管 lead 团队与默认执行体

### 10.1 修复轮 runner 契约
- **不再二次改 prompt 拼拒绝原因**：planner/engine 在开轮时已把 `node.fixFeedback.text` 放进重启后的 producer prompt（不可信围栏块，来自 verifier 拒绝原因清洗截断）；runner 仅执行该 attempt。新 verifier attempt 由既有失效/重开路径产生全新会话与 attemptId；runner 不区分“修复轮”语义，不自行重开节点或重试。
- 修复轮 attempt 的 `outcome.tokens` 与其他 attempt 完全相同，由 engine 统一回写总账并归因；runner 不额外累加。
- 受管 lead 仅从节点禁用工具列表中移除 `subagent`（`LEAD_ALLOWED_TOOLS=["subagent"]`）；`subagent_fork`、`workflow`、`cluster_*` 与交互类工具仍禁。成员启动即全量 deny 并逐项回读确认缺席；回执失败视为违规并回收。
- **受管 lead 执行体**：`runSubagentNode`/`runAttempt` 在启动激活/建会话/发 prompt 之前校验 `node.teamRole==="lead"` 的 `nodeMode`；非 `session` 返回 `lead_requires_session`，不触发任何激活或请求。计划期先拦 `policy/plan/unit.nodeMode` 非 `session` → `plan_invalid`；runner 是第二层 fail-closed。普通节点继续允许 `subagent`。

### 10.2 受管 lead 团队运行时
- **`Runner` 可注入 `teams`**，缺省 `new TeamRegistry(...)`；每个 lead attempt 在 prompt 前 `registerTeamLead(attempt,campaign,node)` 建档并记 `attempt.teamId`。
- **`handleHostSubagentEvent(info,phase,parent)`**：必须同步返回；内部 `teams.onHostEvent(...)`，并同步对 child 应用工具面裁剪。被拒/裁剪失败时异步尽力中断与取消，不阻塞事件、不向同步事件抛异常；受管团队 ownership 只来自真实宿主 parent 关系。
- **成员回收**：`cancelTeamMember` 优先让宿主 `subagents.interrupt`（仅显式拒绝才回退 `sessionController.cancel`）；失败只记日志不反噬主流程。回收异步尽力，记录 `recoveries`。
- **收口**：`closeTeamForAttempt` 幂等；`finalizeTeamAttempt` 汇总成员与 lead 的 usage/actualModel、关闭并尽力回收残留，返回 `team/leadTokens/memberTokens`。`runAttempt` 正常返回与异常 `catch` 都先幂等调用 `finalizeTeamAttempt`；异常对象携带 `failureCode:"team_governance_failed"`、`noAutoRetry:true`、`teamViolationCodes[]`、`team` 摘要与合计 `tokens`（保留原 message）。engine 将治理违规按不可自动重试处理（只记一次 `node.failed`、不进修复轮；见 `engine-runtime-v3.md`）。
- **违规码**：`team_size_exceeded`、`member_surface_failed`、`lead_closed`、`member_id_missing`、`surface_restrict_failed`、`member_event_missing` 等；任何非空未知违规码按 fail-closed。被拒 child 不进 `members`、不参与验收。
- **`TeamRegistry` 有界**：`TEAM_RETENTION_LIMIT=64`，仅淘汰最早 finalize 的团队，活跃/closed 未 finalize 团队不淘汰，并清理 `memberToLead`/`childParents`；投影使用脱敏短引用与净化截断（见 `ledger-events.md`）。
- **lead 异步等待**：`leadFollowUpPending(attempt)`：团队 open 且有已接纳成员 `running` → `hold("members_running")`；否则读宿主 SessionState：`hasPendingLeadInput` → `hold("lead_pending_input")`、`running===true` → `hold("lead_turn_running")`；仅正常 completed 回合进入等待下一 turn/end，error/aborted 立即收口回收；`teamWait={rounds,reasons[]}` 留末 8 条。
- **用量收据**：成员 `assistant/message.usage` → `extractUsageReceipt(sid,event)`（`receiptId="usage:<sessionId>:<seq>"`；缺稳定身份 `receiptId:null,known:false,reason:"receipt_identity_unavailable"`）；`TurnTracker` 同时收集宿主 `llm/stream` chunk 与 `assistant/message` 聚合（同 callId 去重）；`TurnTracker` 明细保留 64 条，超出时产生 `usage:<sid>:overflow` marker（见 `ledger-events.md`）；lead 收据走 `outcome.receipts`、成员收据走 `outcome.usageReceipts`，engine 按 `receiptId` 幂等入账、不双计。

### 10.3 默认执行体与角色工具面
- **默认执行体（`defaultCampaignNodeSessionMode(campaign, node)`）**：`teamRole==="lead"`、`kind==="audit"` 或 `kind==="lead"` 恒用 `session`；`r2`/`r3` 风险档、`watch` 值守或 `duration==="continuous"` 恒用 `session`。其余节点仅在 `kind==="verify"`，或单个 `kind==="unit"` 且 `topology==="single"`/`taskEntry` 简单单件时用 `subagent`；其余用 `session`。
- **池自动复核**：`_scheduleQueueVerification` 对 `delivered` 项派独立只读 verifier 节点（`permission:"readonly"`）：父会话在线默认 `sessionMode:"subagent"`，否则 `session`。
- **真实宿主事件归属**：真实 runtime info 可能无 `parentSessionId`（历史记录：真实宿主 `subagent/start` 的 info 仅 `{runId,provider,id,local}`）；runner 订阅 `session/event`，从子会话 `session.header.parentSession` 与父会话 `subagent/catalog`（`childId`）缓存精确归属；早到 start 暂存 pending，header/catalog 到达后同步重放并补裁剪，end/finalize 清理。ctx/root 双订阅按事件对象身份去重。
- **Cordis disposer 兼容**：disposer 可能是函数型 thenable；node-surface 先接受 `typeof disposer === "function"` 并回读验证，真 Promise 仍 await/fail-closed。
- **验证边界**：上述行为以当前测试（`tests/team*.test.js`、`tests/runner*.test.js` 等）与独立验收为准；真实宿主端到端与完整预算/收据仿真仍属待验收项，不据本文宣称已通过。
