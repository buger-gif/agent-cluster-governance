# Supervisor tick 与汇报投递契约

> **公开面说明**：本文的旧工具名只作 engine/supervisor 历史调用记录；Agent 公开面只保留 `cluster_task`（`report`/`view` 承接团队报告语义）、`cluster_team`、`cluster_user_action`、`cluster_peers`、`cluster_peer_send`。报告/提醒的投递语义不因收敛放宽。

来源：`dsh-plugin/lib/supervisor.js`、`dsh-plugin/tests/supervisor.test.js`。
现状：模块已接入 engine：`report()` 通过 `ReportDelivery.enqueue/attempt` 投递，记录写入
`campaign.reports`（上限 50），终态写账本 `campaign.report.delivery`。本文件定义模块自身契约、
engine 接入面与调用方可见的投递字段；投递失败不伪造成功，也不静默降级成“已送达”。

## 1. Supervisor tick 环

### 1.1 构造与依赖注入

```js
new Supervisor({ now, setTimer, clearTimer, onTick, onError })
```

| 参数 | 必填 | 语义 |
| --- | --- | --- |
| `now` | 否，默认 `() => Date.now()` | 当前毫秒时间；必须返回有限数字 |
| `setTimer` | 否，默认 `setTimeout` | 排 timer；返回 timer 句柄 |
| `clearTimer` | 否，默认 `clearTimeout` | 清 timer；必须幂等 |
| `onTick` | 否 | 每次 tick 回调 `({ now })`；可返回 Promise |
| `onError` | 否 | 异常回调 `(error, { now })` |

- `now`/`setTimer`/`clearTimer` 非函数一律 `TypeError`，不做静默降级；`onTick`/`onError` 可为空。
- 模块只依赖 `node:` 内置能力；无 I/O、无真实等待。测试必须注入 `tests/helpers/clock.mjs` 的 `createClock()`，不得 `sleep`。

### 1.2 方法契约

| 方法 | 行为 | 失败 |
| --- | --- | --- |
| `start({ intervalMs, immediate = false })` | 启动并排下一次 tick；返回 `state()` 快照 | 见下 |
| `tick(at = now())` | 同步驱动一次回调；返回 `{ ticked: true, at }` | `invalid_tick_time` 422 |
| `stop()` | 停循环并 `clearTimer`；幂等，可再 `start` | — |
| `dispose()` | 生命周期终点：`stop()` + 禁止再 `start`/`tick`；幂等 | — |
| `state()` | 只读快照，字段固定：`{ running, intervalMs, ticks, lastTickAt, disposed }` | — |

`start` 的 fail-closed 规则：

- `intervalMs` 必须是整数且落在 **60000..86400000**（60s..24h）；越界、分数、`NaN`、字符串 → `SupervisorError(code="invalid_interval", status=422)`。
- 已 `dispose` → `SupervisorError(code="supervisor_disposed", status=409)`。
- **已 running 时重复 `start` 幂等**：先返回当前 `state()`，不重新排 timer、不改变 `intervalMs`；因此无参 `start()` 在运行中也不报错。
- `immediate` 非布尔 → `invalid_immediate` 422；`now()` 非有限数 → `invalid_tick_time` 422；`setTimer` 抛错时回滚为未运行并上抛。

`tick` 规则：

- 不要求先 `start`（测试/补跑可手动驱动）；`at` 缺省取注入的 `now()`，非有限数 → `invalid_tick_time` 422 且**不计数**。
- 每次 tick 只调用一次 `onTick({ now })`；`onTick` 同步抛错或返回 rejected Promise 都交给 `onError(error, { now })`，**不中断循环**，异步 rejection 不得变成 `unhandledRejection`。
- `onTick` 抛错时 `ticks`/`lastTickAt` 仍然更新（在 `finally` 中计数）；`onError` 自身抛错会被吞掉并记录在 `lastHandlerError()`，不得杀死心跳。

调度语义：

- 使用**固定延迟 `setTimeout`**（非 `setInterval`）：每次 tick 完成后按 `intervalMs` 重排；`onTick` 内调用 `stop()`/`dispose()` 后不再重排。
- `dispose()` 之后无残留 timer；`start`/`tick` 均抛 409；重复 `stop`/`dispose` 安全。

## 2. ReportDelivery 投递状态机

### 2.1 构造与记录形状

```js
new ReportDelivery({ now, maxAttempts = 3, send })
delivery.enqueue({ id, kind, text, campaignId = null })
```

- `send(report, { attempt, maxAttempts })` 是唯一投递出口；`attempt` 为本次是第几次尝试（`attempts + 1`）。
- `maxAttempts` 必须是 1..100 的整数，否则 `invalid_max_attempts` 422。
- 记录字段（`campaign.reports[]` 的投影来源）：

```json
{
  "id": "rep-...", "kind": "digest", "text": "…", "campaignId": "c...",
  "attempts": 0, "deliveryState": "pending", "error": null,
  "createdAt": "2026-12-14T04:00:00.000Z", "updatedAt": "…", "deliveredAt": null
}
```

`enqueue` 校验（全部 422，fail-closed，不猜）：`id` 1..200、首尾无空白、无控制字符；`kind` 1..64 非空；`text` 1..4000 非空；`campaignId` 为 `null` 或 1..200 非空。同 `id` 重复入队**幂等返回已有记录**（不覆盖），避免重放重复建卡。`now()` 非有限数 → `invalid_clock` 422。

- `restore({ id, kind, text, campaignId, deliveryState, deliveryAttempts, deliveryError })`（重启恢复）：仅 `deliveryState` 为 pending/retrying 时接受，其余状态返回 `null`、不入队；复用 `enqueue` 校验和按 id 幂等，同 id 已登记时返回已有记录，不覆盖内存状态机。恢复记录保留有限非负整数失败次数（非法则 0）和截断到 500 字符的 `error`，不新增持久字段；`updatedAt` 取恢复时刻，使 retrying 先等待既有退避，下一 tick 才可重投。恢复不改变既有 at-least-once 边界：steer 已成功但 delivery 状态落盘前崩溃，重启仍可能再投；已持久化 delivered 不会复活。

### 2.2 状态迁移

```text
enqueue                    → pending
attempt 成功               → delivered（终止）
attempt 失败（未达上限）   → retrying（attempts+1，error 记录）
attempt 失败（达到上限）   → failed（终止）
```

- `attempts` **只统计失败次数**：首次即成功保持 0；第 n 次失败后为 n。
- 每次失败都把异常文本写入 `error`，长度截断到 **500** 字符（`MAX_ERROR_LENGTH`）；非 `Error` 抛出、`null` 抛出一律有文本，绝不吞异常而不记录。
- `delivered`/`failed` 是终止态：再次 `attempt` 直接返回既有结果，**不再调用 `send`**。
- `attempt` 成功返回 `{ ok: true, state: "delivered", attempts, error: null, report }`；失败返回 `{ ok: false, state: "retrying" | "failed", attempts, error, report }`，`send` 的异常不向调用方抛。
- 同一记录并发 `attempt` 共享同一个 in-flight Promise，避免重复投递。
- 未知记录（id 或记录对象）→ `unknown_report` 404。
- `pending()` 返回 `pending` + `retrying`，供下一次 tick 重试；`delivered`/`failed` 不在其中。`list()` 按登记顺序返回全部记录。

## 3. engine 接入面

接入保持以下约束：

1. **单环**：engine 只持有一个 Supervisor，`onTick` 内做 digest/stall/deadline 判断；不得再为每个节点挂一组 timer。`dispose` 挂在插件卸载/engine 关停路径，`stop` 用于 pause。
2. **注入**：生产使用 `now: Date.now`、`setTimer: setTimeout`、`clearTimer: clearTimeout`；测试只用假时钟。禁止 `setInterval`、`unref()` 或真实等待。
3. **报告投影**：`enqueue` 的记录写入 `campaign.reports`（`docs/specs/contracts/state-files.md:234`，上限 50）；`pending()` 的记录在下一次 tick 重试；`failed` 不再只留日志——`campaignSummary.reports={pending,failed,total}` 把计数暴露给面板/摘要（task-0007），面板据此区分 delivered 与 failed。
4. **账本**：每次投递尝试的结果都写 `campaign.report.delivery`（`docs/specs/contracts/ledger-events.md` 已登记），包括 `retrying`；payload 见 §3.1；不写未登记 kind。
5. **默认值**：`reportIntervalMs=600000`（10min）、`noProgressMs=600000`（10min）、`stallLimit=2`。
6. **事件型强报**：`engine.report()` 的 `extra.forceThrottle=true` 只跳过 `kind="digest"` 的节流判断，不写进 `campaign.reports` 记录；开工（`reportStarted`）、派活（`reportDispatch`）、收口（`reportCompleted`）用它保证不被 10 分钟窗口吃掉。周期进度（`reportProgress`）走正常节流，用 `campaign.progressSnapshot` 算 delta，被节流时不更新快照。四类汇报的字段与触发点见 `ledger-events.md` 与下文。

### 3.1 投递字段（调用方可见）

`campaign.reports[]` 是持久投影，字段固定（缺字段按默认值，不猜）：

```json
{
  "id": "rep-…", "kind": "digest", "text": "…", "at": "…",
  "deliveryState": "pending", "deliveryAttempts": 0, "deliveryError": null,
  "hostNotified": false, "ackState": "unacked", "ackAt": null, "ackBy": null,
  "ackTtlMs": 1800000, "ackDeadline": "…", "hostNotifiedAt": "仅送达后出现"
}
```

- `deliveryState ∈ pending|retrying|delivered|failed|suppressed`（目标项目负责人停机时永久抑制，`deliveryError:"projectOwner_stood_down"`；不耗 attempts）；`deliveryAttempts` 只统计失败次数；
  `deliveryError` 为截断 500 字符的失败文本，成功为 null；`hostNotified/hostNotifiedAt` 只在
  delivered 后置位（no_supervisor 不算送达）。
- `campaignSummary.reports` 是计数视图：`{pending, failed, total}`，`pending` 含 pending+retrying，
  `failed` 只算 failed；老 campaign 没有 `reports[]` 时三项均为 0（向后兼容）。
- `engine.report()` 返回 `{ok, throttled, reportId, delivered, deliveryState, deliveryError}`，是
  **受理时刻**的快照（入队时通常仍是 `pending`），不是最终投递结果；最终结果以
  `campaign.reports[].deliveryState` 与 `deliveryError` 为准。
- 发送端回执（`engine.transportReport`）只有两种：`{delivered:true, hostNotified:true, sessionId}`
  或 `{delivered:false, skipped:"no_supervisor", reason:"no_supervisor"}`。`skipped` 只存在于本次
  回执，不写进 `campaign.reports`；落库仍是 `deliveryState=retrying|failed` + `deliveryError=no_supervisor`，
  因此面板用 `deliveryState/deliveryError` 就能区分「没监工」与「会话异常」。
- 旧控制/启动入口（已退出公开面）在 steer 失败时会带 `deliveryFailed/delivery/nodeId/reason`；解析不出会话 id 时返回 `supervisorNotice:"no_supervisor"`，提示汇报/待决策无人接收。当前公开面通过对应 engine 行为与 `cluster_task` 回执体现。
- 账本 `campaign.report.delivery` 的 payload 只有 `{reportId, deliveryState}`（`delivered|retrying|failed`），
  不含正文、token 或错误全文；`ok/channel` 这类旧描述已删除。

## 4. 测试契约

- 命令：`cd dsh-plugin && node --test tests/supervisor.test.js`（用例与结果以当前输出为准）。
- 必须覆盖：start/stop/dispose 幂等、`intervalMs` 边界、`advance` 精确驱动、tick 异常不中断、async tick rejection、`onTick` 内 stop/dispose、dispose 后无残留 timer、投递成功/retrying/failed 三态、error ≤500、并发去重、未知记录 404。
- 测试只通过 `createClock({ start })` 的 `advance()/runPending()` 推进；不得出现 `setTimeout` 真实等待或时间断言依赖墙上时钟。

## 5. 投递通道

- `engine.transportReport()` 优先用宿主 agent 的 `steer`（下一步输入）而不是 `followup`（下一轮输入）：监工在飞的一步结束后立即看到汇报，不把进度压到下一轮；宿主没有 `steer` 时才降级 `followup`，并写一条 fallback 日志。
- 投递回执 `{delivered, hostNotified, sessionId, via}`，`via` 取值 `steer | followup`；`delivered:false` 仍走原有 retry/`report_gate` 语义。
- 这条通道对所有 `plugin-report`（开工/派活/进度/收口/问询/P0）一致生效；验收见 `tests/report-safe.test.js` 与 `tests/engine-blocking.test.js`。

## 6. P0 停批与恢复

- `blockForReportGate` 落账时把 `entry.ackState` 置 `gate-blocked`（不再是 `unacked` 的悬空态）。
- `resume`/`approve` 调 `supersedeUnackedReports`：把仍 `unacked` 的 P0 标 `superseded`（记 `ackAt/ackBy/ackReason`），并更新 `campaign.resumedAt`；`guardReportAcks` 跳过 `entry.at < campaign.resumedAt` 的历史条目。
- P0 只在 `ReportDelivery` 终态 `failed` 时停批；`retrying` 不停批。
- 投递重试按 `reportRetryBackoffMs` 指数退避（缺省 60s，上限 10 分钟）。

## 7. 项目负责人名册与 duty 唤醒

监工在项目负责人运营模型里改名项目负责人：`campaign.supervisor` 仍是兼容字段（旧读端），新写端同时写 `projectOwner` 别名（**双认**，见下）。

### 7.1 campaign 上的项目负责人字段（双写别名）

- `campaign.supervisor = {sessionId, agent?}` 保持原样，不删、不改语义（队列/汇报投递归属仍按它）。
- 新增 `campaign.projectOwner = {projectOwnerId, sessionId, name?, role:"primary", source:"registry"|"campaign"|"campaign.supervisor"}`；`projectOwnerOf(campaign)` 先查名册 `livePrimary(workspaceId)`，查不到才回落 `supervisor.sessionId`（标 `state:"unregistered"`）。
- 汇报投递仍只走 `agent.steer`；名册只影响「唤醒谁」，不影响投递通道。

### 7.2 duty 唤醒协议

- `wakeDuty({now, projectOwnerSessionId})` 每 tick 调一次：`duty.sweep(now)` 先结算到期项（`escalated`/`resend`/`wake`）。
- 按 `workspaceId` 分组（无归属归 `__unbound__`），每组用 `resolveProjectOwnerSession` 找 primary；找不到 → `skipped:"projectOwner_absent"`，不投给不存在的人。
- 合并：`mergeBatch(items, {horizonMs:60_000})` 把 due ≤ now+60s 的条目合成一条 `[DUTY] ids=…`，正文 `dutyTextOf()` 最多列 12 行。
- 限流与公平：按每个 project owner 的 sessionId 独立维护 `DutyWakeLimiter`（≥60 秒间隔、滚动 1 小时 ≤12 次；Map 有界 LRU 512）。fresh 与 resend 共用同一 limiter 与 owner 级「上次成功投递 kind」：仅 `delivered===true` 才 `record`，被限速或送达失败不 `markSent`、条目保持待发由后续 sweep 重试；同一 tick 两者都有且尚无上次成功 kind 时优先 fresh，此后按上次成功 kind 交替优先（fresh↔resend），一方缺席时直接服务另一方并记录成功 kind（新出现的另一方下次优先）；多条 resend 按 duty 全序（priority → createdAt → id）跨 workspace 逐条尝试，每次成功投递占用该窗口唯一槽位并推进该条 `markSent`（attempts/ackDeadline）。因此持续 fresh 下 overdue resend 仍能在有限槽位内重试并最终升级，持续 resend 下 fresh 也不会被饿死；首选方被限速时本轮跳过、不绕过 limiter。限速/公平状态按 owner 存于有界 LRU（512）；若单个 tick 的不同活跃 owner 超过 512，被淘汰 owner 的限速与「上次成功 kind」状态会重置（当前单机部署假设远低于该规模）。（`dsh-plugin/lib/duty-wake.js` 的 `dutyWakerFor`/`deliverDutyGroups`；`engine.wakeDuty`）
- 投递：`steerSession(sessionId, {id:"plugin-duty:<ids>", source:{kind:"plugin-duty", workspaceId, ids}})`；`delivered` 才把条目转 `sent` 并记 `attempts/lastWakeAt/nextWakeAt`。
- 无回执：`DutyQueue` 按 5/15/45 分钟升级，`MAX_SEND_ATTEMPTS=3` 用尽 → `frozen`（保留现场，不再刷）。
- `wakeMisses`：名册层计数（`ProjectOwnerRegistry.recordWakeMiss`，单测覆盖），语义是「唤醒后 120s 内没有 `tool/call`」；**当前没有 engine 调用点**（未接线），所以视图里恒为 0——别拿它当健康指标。

### 7.3 与旧监工语义的差异

| 旧（v4） | 新（0013） |
| --- | --- |
| 监工靠 `sessionId` 单点绑定 | 名册 primary + temp：primary 认领后在岗直到 revoke/替换/工作区删除（无时间租约、不靠心跳），temp 显式 TTL 到期只过期不晋升 |
| 唤醒靠周期汇报 | duty 队列按优先级/去重/升级驱动，无 `[DUTY]` 不刷 |
| 汇报四类 | 五类事件型 + 10min digest（`plan.posted`/`dispatch`/`replan`/`blocked|escalated`/`delivered`） |
| 交付即收口 | `delivered` 非终态；`accepted` + goal 双条件才 `completed` |

## 8. 在岗占用复用 tick

- 不新增 supervisor、不新增定时器：既有 tick 在末尾调用 `engine.observeProjectOwnerOccupancy(now)`（与 `nudgeStaleProjectOwner` 同一 tick；tick single-flight 不变）。每 tick 至多 1 次 `controller.list({})`（无在岗目标/只读/无 controller 时 0 次），只读 `sessionId` 与 `running` 布尔，不做逐会话 `inspect`/`state`；同一时刻已有 list 在途则重入跳过，单轮等待上限 6 秒；超时记 `unknown` 并释放单飞句柄，下一轮允许重新 list（旧调用迟到结果作废），不会因宿主 list 挂死永久失明。
- 采样节奏由 `supervisorIntervalMs` 决定（夹在 60 秒..1 天，缺省 60 秒）；提醒阈值 `supervisorBusyNudgeMs`（缺省 5 分钟）。同一段连续忙碌（`sessionId + busySince`）满阈值首次提醒，之后按成功送达时记录的连续忙碌进度再累计满同一间隔重复（不按墙钟；正常节拍下表现为每 5 分钟一次），只要仍连续忙碌（已有 subagent/常驻团队或成功派工不停止），直到确认 `idle` 才结束本段并允许下一段重新计时；成功送达才计次并推进 `nudgeSeq/lastRemindedBusyMs`，失败下一轮同 id 重试；同段首条 id `plugin-project-owner-busy:<hash>`、后续 `...:<seq>`（`seq` 从 2 起）；跨 Asia/Shanghai 自然日只清当日统计、保留连续忙碌段与提醒进度，跨午夜同一段继续按进度节奏提醒；`unknown/unavailable` 不计时、不提醒、不重置，也不计入该进度。提醒经 `steerSession` 以 `source.kind="plugin-project-owner-reminder"` 投递；发送只能随采样 tick，同 tick 可给多名负责人各发一条，不设总次数上限。不新增 timer/开关/持久化，不拦截/暂停负责人工具。收件范围仅限在岗 active primary 与未过期 active temp（去重）。
- **零持久化**：不写账本、不写 campaign、不写 `project-owners.json`/`state.json`、不新增状态文件；`campaign.projectOwner.busy-reminded` 旧版只读，不再产生。`readOnly`/隔离实例不采样（标 `unavailable`）。占用只作提示，不阻断调度、不改节点状态。

## 9. 补充：duty v2、P0 两通道、归档与预算停批汇报

- **duty v2**：`DUTY_VERSION=2`；`dutyIdOfV2({campaignId,kind,subjectKey,occurrenceKey})`、`dedupeKeyOfV2({kind,campaignId,revision,subjectKey,occurrenceKey,payloadHash})`；v2 传 `subjectKey/occurrenceKey` 才启用新身份，缺省退回 v1 兼容身份；同主体新发生必须换 `occurrenceKey`（新 id），已闭环旧条目不复活；v1 读兼容（`subjectKey:null,occurrenceKey:"legacy"`，id 不变），落盘一律 `version:2`，未知版本 fail-closed。item 新字段 `subjectKey,occurrenceKey,softAckAt,softAckBy,softAck`。`ack(id,{resolvedBy,...})` 只接受 `"human"` 或 `SYSTEM_RESOLVERS` 白名单（`system:retracted/cancelled/paused/report_superseded/report_closed/completed/accepted/delivered/rejected/reconciled/report_acknowledged`）；`retract` 只接受系统解析者；`p0.unacked` 仅 human 或系统报告关闭可闭环，`ackChannel==="chairman_chat"` 的软记录不能 ack `p0.unacked`（`soft chairman_chat record cannot ack p0.unacked`）。`recordSoftAck(id,{by,quoteSummary,at})` 只写 `softAckAt/softAckBy/softAck={verifiedHumanAck:false,ackVia:"chairman_chat",reportedByAgentId,recordedAt,quoteSummary≤300}`、`lastSeenAt`，不改 state/resolvedBy/resolvedAt，不降 `p0.unacked` 指标/筛选；`softSuppressed` 只抑制该 occurrence 对项目负责人的重复催办（`p0.unacked/campaign.blocked/node.failed`）。
- **P0 两通道**：通道①强回执只认人类签收（`POST /api/reports/ack` 的面板验证身份，或项目负责人模型基于当前回合真人消息调用 `cluster_user_action action=ack_report` → `ackReport`，report `ackState:"unacked"→"acked"`、`ackAt/ackBy/ackVia/ackMessageId`，默认 `ackChannel:"panel"`，会话路径 `via:"conversation"` 且 `ackBy="human:message:<id>"`；引擎不再按人类文本关键词确认汇报；duty `p0.unacked` 闭环 `resolvedBy:"system:report_acknowledged"`）。通道② 项目负责人口语软态只经旧软确认路径（仅本 campaign 登记项目负责人会话可调用），写 report `softAck/softAckAt` 与 duty `softAck*`、账本 `campaign.report.chairman_chat`；**不改 `ackState`、不写 acked/closed、不降面板未签指标/筛选、不授权审批/验收/续额、不伪造 messageId**。
- **`/api/state.duty` 投影**：只列 open/sent/escalated，字段 `id,kind,state,priority,workspaceId,campaignId,revision,attempts,createdAt,dueAt,payload`；`p0.unacked` 的 `payload={reportId,ackDeadline}` 现查最新未签 P0（不写队列）。`GET /api/state.campaigns[]` 行追加状态投影/归档字段（见 `rest-api.md`）；默认排除归档，归档行不计 attention/duty/tick；解档 `dutyReopenEpoch+1` 让常规 duty 以新 occurrence 重新派生，不复活 已闭环旧条目。
- **预算停批汇报**：触顶 latch 在 in-flight 结算后写 `blocked(budget_exceeded)` 并发 P0/digest 摘要（含触发维度、已耗 tokens/unknown 笔数、active 墙钟、上限、coverage、触顶在飞数、实际超支、建议档位；建议档位仅建议，需人类提交绝对新上限——人类可在负责人会话说明，由模型调用 cluster_user_action（adjust_budget）或面板）；80% warning 只发 digest 提醒不阻断；人类续额成功后仅解除预算阻断（记 `campaign.budget.unblocked`），不清 pause/其他 block/P0、不重试 failed、不重启被打断 attempt、不清计数/不移起点，仍越线重新 latch。
- **预算通知分流**：token 达/超 `maxTotalTokens`（coverage reliable）只是软信号：只标 `soft_exceeded`（软超预算·继续中）并发本项目负责人 inbox 类 digest `【软超预算·继续中】`（不 P0、不 steer、不唤醒人类委托人、不生成 awaiting_human duty，不阻断派发/claim）；80% token warning 亦只发本项目负责人 inbox `【预算提醒】`，每个冻结 token 上限基线各一次（调额/取消复位后可再次提醒）。`maxWallMs` 硬触顶仍在飞结算后 `blocked(budget_exceeded)` P0/digest；`hardTrip.spentAtTrip` 是硬停批时点快照，`spent.tokens`/`spentAtTrip` 报告文案须区分实时累计毛耗（含 cacheRead）与历史快照。预算人工调整入口：面板，或项目负责人模型基于当前回合真人消息调用 `cluster_user_action action=adjust_budget`（不据旧文档名调用）。
- **受管团队等待/收据**：lead 等待/收据/隔离探针不改变 supervisor 队列结构；治理违规 `team_governance_failed` 不自动重试、不进修复轮（`blocked` 证据 `noAutoRetry:true`，`state-view` 归 `awaiting_human` 当 `evidence.noAutoRetry===true`）。`plan.canary.effective:false` 的单单元新计划不做首单元探针/轻验收。

## 10. 停机目标的报告

- `ReportDelivery.pending()` 只返回 pending/retrying；`suppress(reportId, reason)` 把 pending/retrying 置终态 `suppressed`（`deliveryReason`、`updatedAt`；不覆写 delivered/failed，不改 attempts）。`attempt()` 遇 suppressed 直接返回 `{ok:false,delivered:false,state:"suppressed",reason}`；send 回执 `{suppressed:true}` 也走 suppressed 终态（不消耗失败重试）。
- `engine.report()` 对停机项目负责人不入队，把 report 记在 campaign.reports（`deliveryState:"suppressed", deliveryError:"projectOwner_stood_down"`），回执 `deliveryState:"suppressed"`；`retryPendingReports`/`attemptReport`/`transportReport` 统一 suppress 并跳过，不耗 attempts、不继续退避；`campaign.report.delivery` 账本 payload 的 `deliveryState` 可含 `suppressed`。
- 恢复项目负责人停机态不自动重投旧 suppressed 报告；原报告正文与证据保留。

## 11. 常驻团队终态回执补投（尚未完成最终人类验收）

- 每轮 supervisor tick 的 `retryPendingReports` 之后执行终态回执补投，宿主 ready 也触发一次；只扫描带 `closeout.receipt` 且未 delivered/suppressed/不可重试的终态团队交办，按尝试上限与退避补投；旧终态没有回执不补种、不群发。
- 启动时将仍 `running` 的常驻交办收口为 `failed/runtime_restarted`，若有合格报告则带入终态回执（种子 pending）；已终态交办不回溯改判。
- 只读/隔离实例跳过投递并保留 pending；不新增定时器、不新增账本事件，也不产生审批/验收。
- 终局报告资格、等待上限与结算顺序见 `engine-runtime-v3.md` 与 `state-files.md`；真实团队终局/重启/steer/故障注入等仍待验收，不据本文宣称已通过。

## 12. 50 分钟独立分支进展提醒与 12 分钟空闲提醒

- **复用同一 tick**：`runSupervisorTick` 继续在既有 tick 中调用 `nudgeStaleProjectOwner(now)` 与 `notifyIdleUnfinishedOwners({now})`，不新增 timer/开关/持久化状态。
- **50 分钟独立分支进展**：通过 `human-wait.js` 将 `awaiting-human`/`deferred` 节点及其依赖闭包视为等待分支，仅闭包外独立分支参与真实进展指纹；仅当存在独立分支、存在在跑/由 drive 推进场景、非整项等待、非 12 分钟空闲场景且有在岗负责人，且独立分支指纹连续 50 分钟不变时，主动 `steerSession` 在岗负责人（`source.kind="plugin-owner-progress-nudge"`，id `owner-progress-nudge:<campaignId>:<第N次送达>`）。每 episode 最多 2 次成功送达、间隔≥60 分钟；仅 `delivered===true` 计数并写 `campaign.project_owner.nudged` 与 `projectOwnerNudgeAt`；失败不计数、30 分钟后同 id 重试；独立分支真实进展/离开 running/整项等待/无目标/停机/空闲场景重置或跳过。指纹只认独立节点/attempt、单元/工作池、团队交办/Leader 主动汇报与角色主动 report，不认 `updatedAt`/`lastProgressAt`/自动进度报告/提醒自身。内存 `_ownerProgressNudges` 不落盘。
- **12 分钟空闲未收口**：`notifyIdleUnfinishedOwners` 对整项只剩等待真人的 campaign 不触发；其余触发、上限（最多 2 次确认送达）、失败不计数/30 分钟冷却、唤醒通道（`wakeIfInactive:true`，running 负责人不打断）与内存 `_ownerStallNudges` 语义不变。文案要求有授权内可做下一步继续派工、仅等待真人的分支保持挂起、不暂停/停掉其他可推进工作、不重复催问，不再写“决定继续派工推进、明确 paused 还是 stop”。
- 详细状态机与恢复路径见 `engine-runtime-v3.md §20`，提醒矩阵/来源/测试见 [提醒与催办机制维护](../../implementation/runbooks/reminder-mechanisms.md)。
