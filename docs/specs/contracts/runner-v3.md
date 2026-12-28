# Runner v3 契约：只读闸门、生命周期与 Envelope 接入

来源：`dsh-plugin/lib/runner.js`（实现）、`dsh-plugin/tests/runner.test.js`（41 条测试）、
`dsh-plugin/tests/helpers/host.mjs`（假宿主）、`dsh-plugin/tests/helpers/clock.mjs`（注入时钟）。
依据：spec 0003 §4 / §5.2 / §5.3 / §7 P0-2、P0-4 / §9；`result-envelope-v3.md`；`policy-schema-v3.md`。
状态：v3 实施单元 B4 冻结（2026-12-14）；W9-1 按 DSH 0.2.1 真实 API 改写只读能力判定与失败语义
（2026-12-14，失败原因与 engine 的联动见 `engine-runtime-v3.md` §2）。本文件描述 runner 的**对外行为**；
engine 如何消费这些字段属于 engine 侧契约（`supervisor-v3.md`），本文只保证不改变 engine 已依赖的旧字段。

> **0044 收敛注记（2026-12-22，待实现验证）**：公开工具面已变为 `cluster_task`/`cluster_team`/`cluster_peers`/`cluster_peer_send`（`tool-schemas-v4.md`）。本文 §10.1 的旧 `GOVERNANCE`/`NODE_DENIED_TOOLS` 名单、`LEAD_ALLOWED_TOOLS`（仍含 `cluster_team_report`、不含 `cluster_task`）只描述收敛前实现；目标上受管 Leader 必须能用 `cluster_task` 的限权动作（及窄 peer 工具），普通节点/成员不得因 `cluster_task` 获得管理或分派权，`cluster_team` 仅 项目负责人；`cluster_team_report(s)` 等旧工具将删除。**现在直接以旧名单验收会与 0044 §5.3/§5.7 冲突**：角色动作白名单、node-surface 放行/拒绝和测试必须随实现同步并独立验证，当前未完成。

## 1. 范围与宿主事实

runner 的输入是 engine 选出的 `{campaign, node}`，输出是一个可落账的执行结果。DSH 宿主提供的事实
决定了实现边界：

| 宿主事实 | runner 的应对 |
| --- | --- |
| 没有 `ActorContext`；`ctx.get(name)` 是唯一服务入口，服务可能缺失 | 每个服务都判空；只读能力不满足时**在启动前拒绝**，不猜 |
| `permissionPresets` 的真实写入口是 `set(session, preset)`、复核口是 `current(session)`；0.2.1 没有 `setPreset` | 只认 `set`（记录 `presetWriter="set"`）+ `current`；缺任一判不可用，不猜旧签名 |
| `set`/`current` 的目标是**会话对象**，来自 `sessionController.resolveAgent(sessionId).agent.session` | 先解析出 `agent.session` 再写入/复核；解析不到即 fail-closed，不用 sessionId 字符串猜宿主签名 |
| `sandbox.describe()` 不是 0.2.1 的 API（宿主没有 sandbox 服务） | `sandbox.describe()` 仅旁路观测（记录 `enforcement`/`enforcementError`）；缺失、抛错、`partial` 都不阻断只读执行 |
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

判定按 DSH 0.2.1 的真实 API（`permissionPresets` 三件套 + `sessionController`）。同时满足才算可用，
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
  │         └─ subagent 模式：startActivation(provider=agent-cluster, delivery=caller, signal)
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
| `nodeSurface` | object / 缺省 | W44 节点人机交互面裁剪回执：`{mechanism:"tools.restrict",scope:"node-agent",denied[],verifiedAbsent[],unverified[],resolution,appliedAt}`；裁剪成功才携带。W68-surface additive：受管成员同步裁剪另有 `guarded[]`（restrict 无法移除的 agent-scoped 工具，如 `subagent`，改用宿主 `tools.guard` 按名拦截并用 `tools.guardReason` 回读确认不可调用；guard 注册/回读失败 fail-closed，不写入 `verifiedAbsent`）；异步 `applyNodeSurface` 成功回执同样带 `guarded[]`（`ignored` 中不可移除但已 guard 的工具） |
| `nodeSurfaceWindow` | object / 缺省 | 仅 subagent 模式：`{reason:"activation_has_no_surface_param",mode:"subagent",sessionId,at}`，表示「已激活、未裁剪」的窗口 |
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

`node --test tests/runner.test.js`：**41 条全绿**，覆盖：

- 能力探测 7 条（W9-1 改写为真实 API）：`set`+`current` 且无 sandbox 判可用 / `describe=partial` 不阻断 /
  sandbox 服务缺失不阻断 / 旧 `setPreset` 不算可用 / 缺 `set` / 缺 `current` / read-only 预设解析成可写即拒绝；
- 只读矩阵与闸门 8 条：S0/S1/readOnly、partitioned 跳过、未知 stage、缺失/未知 writeMode、拒绝时不建会话、
  `{host,stage,writeMode}` 入口；
- 会话只读 6 条（W9-1 扩写）：创建后 set+current、结束前两次写、复核被改回可写、current 抛错、
  set 抛错拒绝且不发 prompt、解析不到 `agent.session` 拒绝；
- workspace 2 条（W9-1 新增）：嵌套 `{workspace:{id}}` 取真实 id、只有 path 时退回 cwd 不写 null；
- timeout / abort / dispose 3 条：真停会话、状态映射、幂等与监听器清理；
- steer 1 条：成功、宿主抛错、空 sessionId；
- Envelope 5 条：合法摘要、身份不匹配、非法 status、无 Envelope 保留旧行为、executionRevision 优先 node；
- actualModel 2 条、artifact 3 条、subagent 4 条（成功、回退、只读失败不降级、超时 dispose）。

全量 `node --test tests/*.test.js` 于 2026-12-14 W9 集成终态：**708 条、708 通过、0 失败**（35 个测试文件）。
历史观测：B4 冻结时 435 条、W9 前 691 条；W9 三单元（runner 真实 API、面板空节点白屏、retry 摘要渲染）后 708。

## 9. 已知限制与未决

1. **没有 ActorContext**：只读能力只能按"服务存在 + 探针结果"判定，无法绑定到具体 agent 身份；
   若宿主后续提供 actor 级预设查询，应扩展 `detectHostCapabilities` 并在 expected 中记录 actor。
2. **子代理预设窗口**：`startActivation` 先启动后拿 `childId`，无法在启动前写预设；当前以"立刻写 +
   写失败即 dispose"兜底，窗口极短但非零。若宿主后续支持 `agentOptions.permissionPreset`，应前移。
3. **family 缺失**：宿主 LLM 元数据没有模型族，`actualModel.family=null`；独立族校验只能靠 verify
   侧的人工/规则判断，不能由 runner 伪造。
4. **`set`/`current` 只认会话对象**：DSH 0.2.1 的签名是 `set(session,preset)` / `current(session)`，
   session 来自 `resolveAgent(sessionId).agent.session`。runner **不退回 sessionId 字符串**，解析不到
   `agent.session` 即 `session_object_unavailable`（宁可拒绝也不猜签名）。若后续宿主改为接受 sessionId 或
   actor 级预设，应扩展 `resolvePresetSession` 并同步本节与 §2.2。
5. **全局并发**：`maxActiveSessions` 默认 4，是 runner 进程内闸门；与 engine 的 `effectiveK` 不是同一层，
   engine 仍须自己算容量（见 `capacity-v3.md`）。
6. **`enforcement` 不是合规证据**：`sandbox.describe()` 在 0.2.1 不可用，`readOnly.available` 只证明
   "宿主有 resolve/set/current 且 current 回执为 read-only"；`enforcement` 字段仅为观测值，不能当作
   只读已生效的证明。子代理的只读窗口（§9-2）同样只能靠 `current` 复核兜底。

## 10. W67/W68 补充（2026-12-18，0021）

### 10.1 W67 修复轮 runner 契约
- **不再二次改 prompt 拼拒绝原因**：planner/engine 在 `maybeOpenFixRound` 时已把 `node.fixFeedback.text` 放进重启后的 producer prompt（不可信围栏块，来自 verifier 拒绝原因清洗截断）；runner 仅执行该 attempt。新 verifier attempt 由既有 `invalidateDownstreamNodes`/`resetNodeForFixRound` 产生全新会话与 attemptId；runner 不区分“修复轮”语义，不自行重开节点或重试。
- 修复轮 attempt 的 `outcome.tokens` 与其他 attempt 完全相同，由 engine 统一回写总账并归因；runner 不额外累加。
- runner 的 `subagent` 工具面对受管 lead：仅 `teamRole==="lead"` 节点从 `NODE_DENIED_TOOLS` 移除 `"subagent"`（`LEAD_ALLOWED_TOOLS=["subagent"]`）；`subagent_fork`、`workflow`、`cluster_*` 与交互类工具仍禁。成员启动即全量 deny 并逐项回读确认缺席；回执失败视为违规并回收。
- **治理工具常量（第二轮红队 P0-1）**：`lib/node-surface.js` 的 `GOVERNANCE` 冻结名单补齐实际注册的 **21 个** `cluster_*` 工具（含容易漏的 `cluster_capacity`、`cluster_report_ack` 与动态 `cluster_accept`/`cluster_reject`）：`cluster_run/cluster_list/cluster_status/cluster_control/cluster_constrain/cluster_observe/cluster_approve/cluster_answer/cluster_export/cluster_capacity/cluster_report_ack/cluster_models/cluster_manual/cluster_attach/cluster_ack/cluster_deliver/cluster_accept/cluster_reject/cluster_projectOwner_ensure/cluster_projectOwner_list/cluster_projectOwner_route`。普通节点与受管成员全量禁治理工具；受管 lead 仅放行 `subagent`，仍禁全部 `cluster_*`。`tests/redteam2-core.test.js` 表驱动遍历 `tools.js` 实际注册的 `cluster_*` 名称与 `GOVERNANCE` 做双向差集（两方向均为零），新增/改名治理工具而漏登记会红灯；该测试不依赖真实宿主。
- **受管 lead 执行体（P1-3）**：`runSubagentNode`/`runAttempt` 在启动激活、建会话、发 prompt 之前校验 `node.teamRole==="lead"` 的 `nodeMode`；非 `session`（如 `subagent`）抛出/返回 `lead_requires_session`，不触发任何激活或请求。计划期已先拦截 `policy/plan/unit.nodeMode` 非 `session` → `plan_invalid`；runner 是第二层 fail-closed。普通节点继续允许 `subagent`。手册/工具 schema 同步声明「受管 lead 只能用独立会话（`session`）」。

### 10.2 W68 受管 lead 团队运行时
- **`Runner` 新成员**：构造可注入 `teams`，缺省 `new TeamRegistry({maxTeamSize:8, cancelMember:(subagentId,meta)=>this.cancelTeamMember(subagentId,meta)})`；每个 lead attempt 在 prompt 前 `registerTeamLead(attempt,campaign,node)` 建档并把 `team.id` 记入 `attempt.teamId`（`startActivation` resolve 后兜底再调保证早到事件可归属）。
- **`handleHostSubagentEvent(info,phase,parent=null)`**：必须同步返回；内部 `teams.onHostEvent({info,phase,parent,at,restrict})`，`restrict` 调 `applyNodeSurfaceSync({ctx,sessionId:childId,deny:NODE_DENIED_TOOLS})`。被拒/裁剪失败（`cancel:true`）异步尽力 `interrupt → sessionController.cancel`，不 await、不阻塞事件、不向同步事件抛异常；异常或非受管父返回 `{managed:false}`。
- **`cancelTeamMember(subagentId,{leadSessionId})`**：如有活 lead Agent 且宿主 `subagents.interrupt` 可用，先 `interrupt(subagentId,{kind:"ancestor",agent:leadAgent})`（仅显式拒绝才回退）；否则 `sessionController.cancel({sessionId:subagentId})`。失败只记日志返回 false，不反噬主流程。回收是异步尽力，记录 `recoveries[{status:"requested"→"completed"|"failed"|"unavailable"}]`，不保证宿主已停。
- **`closeTeamForAttempt(attempt,reason)`**：非 lead/无 teamId no-op；`closeForLead(sessionId,{reason:reason||attempt.stopReason||"runner_closed",at})` 幂等，已 finalize 摘要不重复回收。
- **`finalizeTeamAttempt(attempt,outcome)`**（在 tracker.forget 之前）：调用 `finalizeLead(sessionId,{tracker:this.tracker,status:outcome?.status,at})`；返回 `{...outcome,team,tokens:{...team.tokens},leadTokens:{...team.leadTokens},memberTokens:{...team.memberTokens}}`。`finalizeLead` 逐成员与 lead 取 `tracker.snapshot(id,{seq:0,end:null})` 的 `usage/actualModel`（取不到按 zero/null，不回填），`tokens=leadTokens+memberTokens` 含 cached，**outcome.tokens 只保留一份合计，不重复加 lead**。若 `hasTeamGovernanceViolations(team)` → `status:"failed"`、`failureCode:"team_governance_failed"`、`error` 追加该码（已含则不重复）、`teamViolationCodes` 去重非空码；团队仍保留。attempt 成功完成时先 finalize 并在通用收尾 `closeTeamForAttempt(attempt,stopReason||"runner_finalized")`；失败/取消/超时/重试路径 close 并回收残留。
- **违规码**：已知 `team_size_exceeded`（超 teamSize 的第 N+1 个 child 拒绝，记 rejected+violations）、`member_surface_failed`（restrict 失败/抛错/返回 thenable/回读仍可见，成员留 members 占名额并回收）、`lead_closed`（已关闭 lead 仍派生）、`member_id_missing`（启动事件缺 childId）；任何非空未知违规码同按 fail-closed。被拒 child 不进 `members`、不进旧 `observedSubagents`、不参与验收分母。
- **engine 协作（按最终契约）**：runner 返回的治理违规 `outcome.status:"failed"` 由 engine 特判为不可自动重试（直接节点 failed、证据入账、不进修复轮；见 `engine-runtime-v3.md §17.2`）。普通非治理失败仍按既有重试策略。
- **异常路径收尾（P1-4）**：`runAttempt` 的每个 lead attempt 在正常返回与异常 `catch` 两条路径都**先幂等调用 `finalizeTeamAttempt`**（`team.finalized` 防重复回收/重复汇总），再 `tracker.forget`/`closeTeamForAttempt`。异常对象附 `failureCode:"team_governance_failed"`、`noAutoRetry:true`、`teamViolationCodes[]`、`team` 摘要与合计 `tokens`（保留原异常 `message`，仅追加 `; team_governance_failed` 标记）；`finalizeTeamAttempt` 自身绝不吞掉原异常。engine 失败路径接住该异常并转成治理违规 outcome，只记一次 `node.failed`、只入账一次、不自动重试不入修复轮。普通异常仍走既有 retry；runner 异常路径不再遗留未 finalize 的 open team。
- **P2-6 已知风险（TeamRegistry 无界累积）**：`TeamRegistry.teams` 与 `memberToLead` 只增不删（成员注册/成员↔lead 映射无 delete/clear/上限淘汰）；长寿命 runner 进程经历多轮修复/多 attempt/多 campaign 会持续增长内存。摘要投影 `teams≤32` 与成员/拒绝/违规截断仅限制输出体积，**不能**清理注册表；有界淘汰（如按 closed 时间 LRU 或 campaign 结束时释放）列为后续提案，不在 0021 v1，测试不宣称有界。 **（2026-12-18 后续修复，未发版：TeamRegistry 已按 TEAM_RETENTION_LIMIT=64 有界，仅淘汰最早 finalize 的团队，活跃/closed 未 finalize 团队不淘汰，并清理 memberToLead 与 childParents；projectTeam/projectTeams 已改为 ref-<12hex> 脱敏短引用（同投影内稳定可关联），label/reason/message/error 复用深度净化+截断（≤300/≤120），teamView 第二层保留；回归见 tests/team.test.js、tests/w68-backend.test.js。）**

## W69–W71 补充（2026-12-18）：W68-hardening lead 等待/收据与 W70-3 收据入账

- **lead 异步等待（修「首回合 turn/end 提前结算并误取消仍在运行的成员」）**：`leadFollowUpPending(attempt)`：团队 open 且仍有已接纳成员 `running`（`!endedAt`）→ `hold("members_running")`；否则 `setImmediate` 让出宏任务后再读宿主 SessionState：`hasPendingLeadInput` → `hold("lead_pending_input")`、`state.running===true` → `hold("lead_turn_running")`；无团队/团队已关闭/不可读且无运行成员 → 可结算。`teamWait={rounds,reasons[]}` 记在 attempt（reasons 保留末 8 条）。仅正常 `completed` 回合进入循环等下一 turn/end；lead 回合以 error/aborted 结束立即 `finalizeTeamAttempt`/`stopAttempt` 回收成员；取消/超时由 `runAttempt` 的 abort/timeout race 调 `stopAttempt`（abort controller + `closeTeamForAttempt`），不误结算也不漏回收。
- **缺事件/裁剪显式失败（`lib/team.js`）**：`subagent/end` 无对应 start → 违规 `member_event_missing`（「收到 subagent/end 但从未收到 <id> 的 subagent/start 事件：归属与裁剪不可验证，不宣称受管」），不宣称受管；start 缺 child session id → `member_id_missing` 拒绝；`restrict` 返回 thenable 视为同步裁剪失败 → cancel + `surface_restrict_failed`/`member_surface_failed`（不接纳为受管成员、不回滚名额，lead 最终 failed）；收口 `reconcileTeamRoster` 用宿主 `listDescendants` 复核，树中有但从未收到 start 的子会话 → `member_event_missing` 违规并尽力回收；`listDescendants` 抛错 → `member_roster_unavailable` fail-closed；旧宿主无 API → `{checked:false}` 兼容。只有裁剪回读通过且接纳的成员才进 `memberToLead`/`team.members`。违规码新增 `member_event_missing`、`member_roster_unavailable`（保留既有 `team_size_exceeded`/`member_surface_failed`/`lead_closed`/`member_id_missing` 与未知非空码 fail-closed）。
- **用量收据（与 W70-3 对接）**：成员会话 `assistant/message.usage` → `extractUsageReceipt(sid,event)`（`receiptId="usage:<sessionId>:<seq>"`；缺稳定身份 `receiptId:null,known:false,reason:"receipt_identity_unavailable"`）；runner `TurnTracker` 同时收集宿主 `llm/stream` chunk 与 `assistant/message` 聚合（同 callId 去重，`receiptId="host:<sid>:call:<stable>"`），失败/取消也收，无稳定身份仅作 unknown 来源；`team.usage` 的 lead/member/team 各 leg 含 `buckets{uncachedInput,cacheRead,cacheWrite,output}`、`known/knownCount/unknownCount/receiptCount` 与有界 `receipts` 明细（按 `receiptId` 幂等合并）；`outcome.receipts`/`error.receipts` 挂宿主收据供 engine `recordBudgetReceipt` 按 `usage.receipt` 入账；`outcome.tokens` 仍只保留一份合计（lead+成员，含 cached），不重复计费。W70-3 侧 runner/engine 对每次派发登记 expectation、attempt 结束收口缺收据降级 coverage（`lower_bound_only/unknown`）。**D1 口径修复（2026-12-18）**：`TurnTracker.collectReceipt` 与 `extractUsageReceipt` 统一经同一 canonicalizer 归一宿主 usage——真实宿主 `assistant/message.usage` 形状 `{inputTokens,outputTokens,cacheReadTokens,totalTokens?}` → `buckets:{uncachedInput:inputTokens,cacheRead:cacheReadTokens(缺省 0),cacheWrite:0(缺省),output:outputTokens}`（`grossTokens` 为四桶之和=宿主 `totalTokens`，不把 `inputTokens` 在 cache 之上再加一遍）；已是规范四桶的收据原样保留（同 callId 流式/聚合去重与失败/取消收集行为不变），宿主原始 usage 保留在可选诊断字段 `rawBuckets`（不参与计价）。真正缺规范桶或字段非法（负值/非数）仍 `known:false`（`missing_bucket`/不合法原因），不补零、不伪造 `known:true`；回归 `tests/w70-budget.test.js` 含真实宿主形状单测与 `maxTotalTokens=1` fake-runner 端到端。**D1b 团队收据入账（2026-12-18）**：`finalizeTeamAttempt` 调 `selectTeamUsageReceipts(team,{leadSessionId,hostReceipts})` 从 `team.usage.receipts` 选出 `outcome.usageReceipts`——成员（`team.members[].subagentId`）的 known/unknown 收据全部保留；lead 的 `usage:<sid>:<seq>` 收据不再重复交给 engine（lead 由 `outcome.receipts` 的 host 收据覆盖，含同 callId 去重与 stream-only 调用），仅当 lead 无任何 host 收据时回退交 lead 的 team usage 收据；按 receiptId 去重。抛出型异常路径把同一 `usageReceipts` 挂到 `error.usageReceipts`。`team.usage` 与 legacy tokens 口径不变，不把 team 汇总与 host 收据相加。回归 `tests/team-runner.test.js`（成员收据选择/未知成员）与 `tests/w70-budget.test.js` D1b fake-runner 团队端到端。 **P1/P2 收据口径修复（2026-12-18，隔离分支 `fix/residual-p1p2-20261218`，基于 `a64bca5`，待 lead 合并）**：P2——`extractUsageReceipt` 与 `TurnTracker.collectReceipt` 共用同一读取函数 `assistantMessageUsage(event)`：`event.data.usage` 缺失时回退 `event.data.message.usage`（v3/v4 宿主实际/兼容形状），嵌套 usage 正常归一为 `known:true` 四桶，原 `data.usage` 形状不变。P1——`TurnTracker` 每会话明细仍保留前 64 条 `usageRaw.receipts`；一旦 `dropped>0`，`snapshot.usageReceipts` 在该明细之外追加一条每会话稳定的溢出 marker：`receiptId="usage:<sid>:overflow"`（超长 `sid` 截断保证 ≤200）、`sessionId=<sid>`、`seq:null`、`source:"usage:overflow"`、`known:false`、全零占位 `buckets`、`reason:"receipt_window_truncated"`、`dropped:n`；marker 不占 64 条明细上限，重复 snapshot 生成同 id/同形状且不重复 push。`usageRaw` 的 `{known,buckets,receiptCount,knownCount,unknownCount,dropped}` 仍只统计真实调用（marker 不计入这些计数）：`buckets` 含全部 known 调用金额（包括已挤出明细的），`receiptCount=knownCount+unknownCount`，`known = unknownCount===0 && dropped===0`（只要明细被截断即为 false，不宣称可靠）。`rawUsageLeg` 自动带出 marker（`team.usage.receipts` 含合成项；lead/member 归属不变），`selectTeamUsageReceipts` 将成员 marker 保留并随 `outcome/error.usageReceipts` 交 engine `recordBudgetReceipt`；`normalizeReceipt` 保持显式 `known:false` 不被洗成 known 0，预算账本记入 `totals.unknown`，coverage 为 `lower_bound_only`/`reliable:false`，`grossTokens` 只是窗口内已知收据的下界，不宣称溢出金额可靠；溢出区内的 known/unknown 调用不再逐条入账，仅由该 marker 声明截断（这使预算 `totals.calls/known` 是"窗口内明细+每会话一条合成 marker"的收据口径，可能低于真实调用数——有意 fail-closed，不做会与幂等冲突的 known 聚合）。防重：`assistant/message` 的 `usage:<sid>:<seq>` 以每会话 `maxReceiptSeq` 单调水位拒绝重复/重放（含已淘汰 seq），不引入无界 seen 集合；无 seq 身份的事件不套水位、沿用原逻辑。窗口内真实 unknown 与溢出（含溢出区里的 unknown）均至少保留一条 `known:false` 收据，coverage 不谎报 reliable。回归 `tests/team-runner.test.js` 2 例（P2 嵌套收据/团队 known；P1 成员 65 条 known 溢出 marker 与 raw 桶全量、重复事件不双计）与 `tests/w70-budget.test.js` 4 例（P2 extractor/TurnTracker/旧形状；P1 水位/长 id/无 seq；fake-runner→engine 65 条 known 溢出账本与重放幂等；窗口内 unknown + 已知溢出混合及 unknown 落入溢出区 coverage 均非 reliable）。
- **隔离探针脚本**：`dsh-plugin/scripts/probe_w68_team.mjs`（`node dsh-plugin/scripts/probe_w68_team.mjs [boot|subagent]`）：只碰 `mkdtemp` 临时 `DSH_HOME`，不读主 profile；env `DSH_CLI`、`DEEPSEEK_API_KEY`（仅 subagent，只继承环境）、`DSH_PROBE_TIMEOUT_MS`（boot 60000/subagent 180000）、`DSH_PROBE_KEEP=0`。`boot`：临时 profile 加本 worktree 插件 + `dsh headless --json`，断言真实宿主 session 事件进入 turn，分类 `model ok|missing_credential`；`subagent`：需环境 `DEEPSEEK_API_KEY`，否则 `status:"not_executed", reason:"MISSING_CREDENTIAL: export DEEPSEEK_API_KEY …"` exit 2；headless 原生 subagent 起 2 成员后解压临时 `DSH_HOME/sessions/*.zstd` 核对 `subagent/start≥2` 且 `parentSessionId` 非空、`subagent/end≥2` id 匹配、成员 `assistant/message.usage` 有 `inputTokens/outputTokens`。**`boot` 已在隔离临时实例跑通；`subagent` 档未跑（NOT_EXERCISED），真实宿主 `restrict` 拦截/真实模型团队端到端未验，不宣称受管 lead 真机可用**。

## 第三轮补充（2026-12-18，最终 main `8161a33`）：W68 真实宿主归属修复（`2691bda`/`8161a33`）

- **真实事件归属**：真实宿主 `subagent/start` 的 info 仅 `{runId,provider,id,local}`（无 `parentSessionId`），原 probe 假设的持久 `subagent/start|end` 也不成立（真实仅内存 emit）；runner 订阅 `session/event`，从子会话 `session.header.parentSession` 与父会话 `subagent/catalog`（`childId`）缓存精确 `childId→parentSessionId`；`subagent/start` 早到先暂存 pending，header/catalog 到达后同步重放归属并补 `ctx.tools.restrict`；`end`/finalize 清理缓存与 pending；`TeamRegistry.rememberChildParent` 精确 parent 映射隔离 lead，不再按会话前缀/宽松猜测。
- **探针与回归**：`scripts/probe_w68_team.mjs` 改为核对临时 `DSH_HOME` 下持久 header/catalog 与真实 `assistant/message.usage`，注释明确真机团队视图仍需修复后插件隔离 run 采集；`tests/team.test.js`/`team-runner.test.js` 增 runtime-shaped 回归（minimal info 无 parentSessionId、早到 start、迟到 catalog、清理）。
- **真实隔离验证**：real-host-verifier 用隔离临时 home/profile（复用凭据只复制到 0600 临时目录后清理）跑通真实模型 + 2 个 continuable 子代理，采集 7 条真实 `assistant/message` usage，提取器 in-process 7/7 known；脱敏证据 `/tmp/ac-realhost-20261218/W68-realhost-evidence.json`（不入库）。**第二次真机复跑 failed 后修复，第三次 passed**：真机隔离复跑共三次：首轮（上记）真实模型 + 2 个 continuable 子代理、采集 7 条真实 `assistant/message` usage，usage 提取器 in-process **7/7 known**；**第二次真机复跑 failed**，定位两个宿主集成缺陷——① Cordis 的 disposer 是函数型 thenable，node-surface 未先接受 `typeof function` 导致裁剪失败；② runner 同时订阅 ctx 与 root 的 `session/event`，同一事件对象被处理两次（events 144）。**修复 `b7f6d41`（合入 main `e3ae6d8`）**：node-surface 先接受函数 disposer 并回读验证（真 Promise 仍 await/fail-closed）；runner 用 `WeakSet` 按 event 对象身份去重 ctx/root 双订阅。**第三次真机隔离复跑 passed**（`/tmp/ac-realhost-20261218/W68-realhost-after-fix2.json`）：host exit0/stderr0/25.60s、真实 3 会话 5 条 usage；teamCount 1、memberCount 2、managed order [1,2] ended；两成员 `surface.ok=true`、`error:null`，`verifiedAbsent 37 / denied 30 / ignored 7 / missing 0`，violations[]/rejected[]；team closed、resultStatus completed、closeReason completed、finalizeError null；runnerStats events 72（children 72、root 0、threw 0；修复前 144）、`assistant/message` 观测 5 = 持久 5；raw 5 张全 known；team raw 合计 `uncachedInput 77493 / cacheRead 67328 / cacheWrite 0 / output 635`，`finalSummary.tokens {input:77493, output:635, cached:67328}` 与 raw 逐项相等、不再双计（数值因真实模型输出变化略有差异，不变量成立）。**边界**：临时副本诊断装配 `W68_DIAG_AUTO_LEAD=1`（普通 headless 无 `cluster_run` attempt），是真实宿主事件 + 真实插件归属/裁剪/usage 代码 + 诊断装配，**不是完整 `cluster_run` campaign**；未在真机跑完整 W70-3 预算/收据投影/latch/续额；W69–W71 浏览器真机走查仍 **NOT_EXERCISED**；最新 main quick gate **1729 tests / 88 suites / 1729 pass / 0 fail**（`/tmp/ac-gate-main-b7f6d41.log`，约 37.3s）。 `probe_w68_team.mjs subagent` 未以该脚本复跑（需环境 `DEEPSEEK_API_KEY`）。
## 第四轮补充（2026-12-18，最终 main `e3ae6d8`，含 `b7f6d41`）：真机复跑 passed

- **Cordis thenable 函数 disposer（node-surface）**：Cordis 的 disposer 可能是函数型 thenable；node-surface 先接受 `typeof disposer === "function"` 并回读验证，不再先误判为非法；真 Promise 仍 await、失败仍 fail-closed。该缺陷导致第二次真机隔离复跑的成员工具面裁剪校验失败（`surface.ok=false`）。
- **runner 双订阅去重**：runner 同时订阅 ctx 与 root 的 `session/event` 时会收到同一事件对象两次（修复前 events 144）；改为 `WeakSet` 按 event 对象身份去重（修复后 events 72 = children 72 + root 0 + threw 0）。
- **第三次真机隔离复跑 passed**：`/tmp/ac-realhost-20261218/W68-realhost-after-fix2.json`：host exit0/stderr0/25.60s，真实 3 会话 5 条 `assistant/message` usage；teamCount 1 / memberCount 2 / managed order [1,2] ended；两成员 `surface.ok=true`、`error:null`，`verifiedAbsent 37 / denied 30 / ignored 7 / missing 0`，violations[]/rejected[]；team closed、resultStatus completed、closeReason completed、finalizeError null；观测 5 = 持久 5；raw 5 张全 known；team raw 合计 `uncachedInput 77493 / cacheRead 67328 / cacheWrite 0 / output 635`，`finalSummary.tokens {input:77493, output:635, cached:67328}` 与 raw 逐项相等、不再双计。
- **边界**：临时副本诊断装配 `W68_DIAG_AUTO_LEAD=1`（普通 headless 无 `cluster_run` attempt），真实宿主事件 + 真实插件归属/裁剪/usage 代码 + 诊断装配，不是完整 `cluster_run` campaign；未在真机跑完整 W70-3 预算/收据投影/latch/续额；W69–W71 浏览器真机走查仍 NOT_EXERCISED；最新 main quick gate **1729 tests / 88 suites / 1729 pass / 0 fail**（`/tmp/ac-gate-main-b7f6d41.log`，约 37.3s）。

## 0046 补充（2026-12-24，工作树实现 · 未独立验收）：默认执行体、角色工具面与通信分工

- **默认执行体（`lib/engine.js` `defaultCampaignNodeSessionMode(campaign, node)`）**：`teamRole === "lead"`、`kind === "audit"` 或 `kind === "lead"` 恒用 `session`；`r2`/`r3` 风险档、`watch` 值守或 `duration === "continuous"` 恒用 `session`。其余节点仅在 `kind === "verify"`，或单个 `kind === "unit"` 且 `topology === "single"`/`taskEntry.config === "single"` 且可执行 unit 数 ≤1，并且父会话（`campaign.owner.sessionId/id` 或 `campaign.supervisor.sessionId`）在宿主 `agents.get` 可见时默认 `subagent`；父会话不在线回退 `session`。原生 `subagent` 仍是独立 `sessionId` + fresh 上下文，满足 `producerSession != verifierSession`；跨工作区、`watch`、`r2/r3` 保持独立 `session`。
- **池自动复核**：`lib/engine.js` `_scheduleQueueVerification` 对 `delivered` 项派独立只读 verifier 节点（`permission:"readonly"`）：父会话在线默认 `sessionMode:"subagent"`，否则 `session`。轻量 campaign 的 `verify` 节点与单单元 single 执行体共用上述默认规则。
- **工具面与沙箱**：`lib/role-tool-profile.js` 的 `MANAGED_ROLE_ALLOW_CANDIDATES` 按角色裁剪——`worker` 只留 BASE 工作工具；`workerReadonly` 留 `bash/read/glob/grep`；`verifier` 只留 `bash/read/grep/glob`（无 `cluster_task`、无 `report`）；`reduce` 留 `cluster_task`+BASE；`supervisor` 留 `cluster_task`+`cluster_peer_send`+只读工作工具；`auditor` 留 `cluster_task`+只读工作工具；owner/leader 按各自角色名单。`lib/role-surface.js` 以 `restrict({allow})` 原子替换整组层、安装失败 fail-closed，并按角色注入分层 values context。节点权限缺省 `readonly`（verifier 沙箱 `read-only`）；受管成员（原生 `subagent`）显式降到 `workspace-write` 且 `approval=never`，不继承 Leader 的 `danger-full-access`；节点会话没有人类审批通道，需审批的工具直接 fail-closed 拒绝。
- **通信分工**：常驻 Leader / 受管 lead 保留原生 `subagent`、`send_message`（仅本队当前成员；`createLeaderSendMessageGuard` 拒绝外部目标与自身）与 `list_agents`；负责人保留 `session_send`/`session_list` 用于跨区与非集群治理普通会话，集群治理 active peer 走 `cluster_peer_send`/`cluster_peers`（supervisor 仅 `cluster_peer_send`，无目录）；worker/verifier 无通信管理工具。
