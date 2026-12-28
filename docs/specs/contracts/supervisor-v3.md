# Supervisor tick 与汇报投递契约

> **0044 收敛注记（2026-12-22，待实现验证）**：本文的 `cluster_run` 等旧工具名只作 engine/supervisor 旧调用或历史记录；Agent 公开面只保留 `cluster_task`（`report`/`view` 承接原 `cluster_team_report(s)` 语义）、`cluster_team`、`cluster_peers`、`cluster_peer_send`（见 `tool-schemas-v4.md`）。独立 `cluster_team_report(s)` 与 `/cluster` 退隐待删；报告/提醒的投递语义不因此放宽。报告入口接线、去重与 outcomeMetrics 生产写入待实现验证。

来源：`dsh-plugin/lib/supervisor.js`（2026-12-14 实现）、`dsh-plugin/tests/supervisor.test.js`。
上游：`docs/specs/archive/0002-autonomy-and-supervisor.md`（原 active/0002，2026-12-16 归档） §2/§6（heartbeat、`reportIntervalMs`、无进度守卫），`docs/specs/proposed/0003-agent-cluster-final-plan.md` §7.1 P0-5（可销毁 supervisor + 可注入时钟 + 报告 deliveryState/attempts/error）。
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

- `restore({ id, kind, text, campaignId, deliveryState, deliveryAttempts, deliveryError })`（W88-P2 重启恢复）：仅 `deliveryState` 为 pending/retrying 时接受，其余状态返回 `null`、不入队；复用 `enqueue` 校验和按 id 幂等，同 id 已登记时返回已有记录，不覆盖内存状态机。恢复记录保留有限非负整数失败次数（非法则 0）和截断到 500 字符的 `error`，不新增持久字段；`updatedAt` 取恢复时刻，使 retrying 先等待既有退避，下一 tick 才可重投。恢复不改变既有 at-least-once 边界：steer 已成功但 delivery 状态落盘前崩溃，重启仍可能再投；已持久化 delivered 不会复活。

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
5. **默认值**：`reportIntervalMs=600000`（10min，W45 起）、`noProgressMs=600000`（10min）、`stallLimit=2`，仍以 `docs/specs/archive/0002-autonomy-and-supervisor.md`（原 active/0002，2026-12-16 归档） 为准。
6. **事件型强报**：`engine.report()` 的 `extra.forceThrottle=true` 只跳过 `kind="digest"` 的节流判断，不写进 `campaign.reports` 记录；开工（`reportStarted`）、派活（`reportDispatch`）、收口（`reportCompleted`）用它保证不被 10 分钟窗口吃掉。周期进度（`reportProgress`）走正常节流，用 `campaign.progressSnapshot` 算 delta，被节流时不更新快照。四类汇报的字段与触发点见 `docs/specs/archive/0002-autonomy-and-supervisor.md`（原 active/0002，2026-12-16 归档） §13。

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

- `deliveryState ∈ pending|retrying|delivered|failed|suppressed`（W80：目标项目负责人停机时永久抑制，`deliveryError:"projectOwner_stood_down"`；不耗 attempts）；`deliveryAttempts` 只统计失败次数；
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
- `cluster_control` 的 steer 失败会带 `deliveryFailed/delivery/nodeId/reason`；`cluster_run` 在调用方
  解析不出会话 id 时返回 `supervisorNotice:"no_supervisor"`，提示汇报/待决策无人接收。
- 账本 `campaign.report.delivery` 的 payload 只有 `{reportId, deliveryState}`（`delivered|retrying|failed`），
  不含正文、token 或错误全文；`ok/channel` 这类旧描述已删除。

## 4. 测试契约

- 命令：`cd dsh-plugin && node --test tests/supervisor.test.js`（当前 25 项，全部通过）。
- 必须覆盖：start/stop/dispose 幂等、`intervalMs` 边界、`advance` 精确驱动、tick 异常不中断、async tick rejection、`onTick` 内 stop/dispose、dispose 后无残留 timer、投递成功/retrying/failed 三态、error ≤500、并发去重、未知记录 404。
- 测试只通过 `createClock({ start })` 的 `advance()/runPending()` 推进；不得出现 `setTimeout` 真实等待或时间断言依赖墙上时钟。

## 5. 投递通道（W46，2026-12-15）

- `engine.transportReport()` 优先用宿主 agent 的 `steer`（下一步输入）而不是 `followup`（下一轮输入）：监工在飞的一步结束后立即看到汇报，不把进度压到下一轮；宿主没有 `steer` 时才降级 `followup`，并写一条 fallback 日志。
- 投递回执 `{delivered, hostNotified, sessionId, via}`，`via` 取值 `steer | followup`；`delivered:false` 仍走原有 retry/`report_gate` 语义。
- 这条通道对所有 `plugin-report`（开工/派活/进度/收口/问询/P0）一致生效；验收见 `tests/report-safe.test.js` 与 `tests/engine-blocking.test.js`。

## 6. P0 停批与恢复（W48）

- `blockForReportGate` 落账时把 `entry.ackState` 置 `gate-blocked`（不再是 `unacked` 的悬空态）。
- `resume`/`approve` 调 `supersedeUnackedReports`：把仍 `unacked` 的 P0 标 `superseded`（记 `ackAt/ackBy/ackReason`），并更新 `campaign.resumedAt`；`guardReportAcks` 跳过 `entry.at < campaign.resumedAt` 的历史条目。
- P0 只在 `ReportDelivery` 终态 `failed` 时停批；`retrying` 不停批。
- 投递重试按 `reportRetryBackoffMs` 指数退避（缺省 60s，上限 10 分钟）。

## 7. 项目负责人名册与 duty 唤醒（0013，2026-12-16）

监工在 0013 里改名项目负责人：`campaign.supervisor` 仍是兼容字段（旧读端），新写端同时写 `projectOwner` 别名（**双认**，见下）。

### 7.1 campaign 上的项目负责人字段（双写别名）

- `campaign.supervisor = {sessionId, agent?}` 保持原样，不删、不改语义（W46 队列/汇报投递归属仍按它）。
- 新增 `campaign.projectOwner = {projectOwnerId, sessionId, name?, role:"primary", source:"registry"|"campaign"|"campaign.supervisor"}`；`projectOwnerOf(campaign)` 先查名册 `livePrimary(workspaceId)`，查不到才回落 `supervisor.sessionId`（标 `state:"unregistered"`）。
- 汇报投递仍只走 `agent.steer`；名册只影响「唤醒谁」，不影响投递通道。

### 7.2 duty 唤醒协议

- `wakeDuty({now, projectOwnerSessionId})` 每 tick 调一次：`duty.sweep(now)` 先结算到期项（`escalated`/`resend`/`wake`）。
- 按 `workspaceId` 分组（无归属归 `__unbound__`），每组用 `resolveProjectOwnerSession` 找 primary；找不到 → `skipped:"projectOwner_absent"`，不投给不存在的人。
- 合并：`mergeBatch(items, {horizonMs:60_000})` 把 due ≤ now+60s 的条目合成一条 `[DUTY] ids=…`，正文 `dutyTextOf()` 最多列 12 行。
- 限流：按每个 project owner 的 sessionId 独立维护 `DutyWakeLimiter`（≥60 秒间隔、滚动 1 小时 ≤12 次；Map 有界 LRU 512）。fresh 与 resend 共用同一 limiter：仅 `delivered===true` 才 `record(now)`，被限速或失败不 `markSent`，条目保持待发由后续 sweep 重试；同一 tick 先 fresh 后 resend，持续有 fresh 时 resend 可延后但不丢、不误标 `sent`。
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

## 8. W60 在岗占用复用 tick（0015，2026-12-17）

- 不新增 supervisor、不新增定时器：既有 tick 在末尾调用 `engine.observeProjectOwnerOccupancy(now)`（与 `nudgeStaleProjectOwner` 同一 tick；tick single-flight 不变）。每 tick 至多 1 次 `controller.list({})`（无在岗目标/只读/无 controller 时 0 次），只读 `sessionId` 与 `running` 布尔，不做逐会话 `inspect`/`state`；同一时刻已有 list 在途则重入跳过，单轮等待上限 6 秒；超时记 `unknown` 并释放单飞句柄，下一轮允许重新 list（旧调用迟到结果作废），不会因宿主 list 挂死永久失明。
- 采样节奏由 `supervisorIntervalMs` 决定（夹在 60 秒..1 天，缺省 60 秒）；提醒阈值 `supervisorBusyNudgeMs`（缺省 5 分钟）。同一段连续忙碌（`sessionId + busySince`）首次达阈值仅提醒一次，之后同一段不再重发（不周期重发）；成功送达才计次，失败下一轮同 id 重试；跨 Asia/Shanghai 自然日只清当日统计、保留连续忙碌段，跨午夜同一段不重复提醒；只有确认 `idle` 才结束本段并允许下一段重新计时；`unknown/unavailable` 不计时、不提醒、不重置。提醒经 `steerSession` 以 `source.kind="plugin-project-owner-reminder"`、稳定 id `plugin-project-owner-busy:<hash>` 投递；发送只能随采样 tick，每个负责人每段至多一条、同 tick 可给多名负责人各发一条。收件范围仅限在岗 active primary 与未过期 active temp（去重）。
- **零持久化**：不写账本、不写 campaign、不写 `project-owners.json`/`state.json`、不新增状态文件；`campaign.projectOwner.busy-reminded` 旧版只读，W60 起不再产生。`readOnly`/隔离实例不采样（标 `unavailable`）。占用只作提示，不阻断调度、不改节点状态。

## W69–W71 补充（2026-12-18）：duty v2、P0 两通道、归档与预算停批汇报

- **W70-1 duty v2**：`DUTY_VERSION=2`；`dutyIdOfV2({campaignId,kind,subjectKey,occurrenceKey})`、`dedupeKeyOfV2({kind,campaignId,revision,subjectKey,occurrenceKey,payloadHash})`；v2 传 `subjectKey/occurrenceKey` 才启用新身份，缺省退回 v1 兼容身份；同主体新发生必须换 `occurrenceKey`（新 id），已闭环旧条目不复活；v1 读兼容（`subjectKey:null,occurrenceKey:"legacy"`，id 不变），落盘一律 `version:2`，未知版本 fail-closed。item 新字段 `subjectKey,occurrenceKey,softAckAt,softAckBy,softAck`。`ack(id,{resolvedBy,...})` 只接受 `"human"` 或 `SYSTEM_RESOLVERS` 白名单（`system:retracted/cancelled/paused/report_superseded/report_closed/completed/accepted/delivered/rejected/reconciled/report_acknowledged`）；`retract` 只接受系统解析者；`p0.unacked` 仅 human 或系统报告关闭可闭环，`ackChannel==="chairman_chat"` 的软记录不能 ack `p0.unacked`（`soft chairman_chat record cannot ack p0.unacked`）。`recordSoftAck(id,{by,quoteSummary,at})` 只写 `softAckAt/softAckBy/softAck={verifiedHumanAck:false,ackVia:"chairman_chat",reportedByAgentId,recordedAt,quoteSummary≤300}`、`lastSeenAt`，不改 state/resolvedBy/resolvedAt，不降 `p0.unacked` 指标/筛选；`softSuppressed` 只抑制该 occurrence 对项目负责人的重复催办（`p0.unacked/campaign.blocked/node.failed`）。
- **P0 两通道**：通道①强回执只认已验证人类面板签收（`POST /api/reports/ack` → `ackReport`，report `ackState:"unacked"→"acked"`、`ackAt/ackBy/ackVia/ackMessageId`，默认 `ackChannel:"panel"`；`cluster_report_ack` 只认真实 user 消息含 reportId；duty `p0.unacked` 闭环 `resolvedBy:"system:report_acknowledged"`）。通道② 项目负责人口语软态只经项目负责人专用工具 `cluster_report_soft_ack`（仅本 campaign 登记项目负责人会话可调用），写 report `softAck/softAckAt` 与 duty `softAck*`、账本 `campaign.report.chairman_chat`；**不改 `ackState`、不写 acked/closed、不降面板未签指标/筛选、不授权审批/验收/续额、不伪造 messageId**。
- **`/api/state.duty` 投影**：只列 open/sent/escalated，字段 `id,kind,state,priority,workspaceId,campaignId,revision,attempts,createdAt,dueAt,payload`；`p0.unacked` 的 `payload={reportId,ackDeadline}` 现查最新未签 P0（不写队列）。`GET /api/state.campaigns[]` 行追加状态投影/归档字段（见 `rest-api.md`）；默认排除归档，归档行不计 attention/duty/tick；解档 `dutyReopenEpoch+1` 让常规 duty 以新 occurrence 重新派生，不复活 W70-1 已闭环旧条目。
- **W70-3 预算停批汇报**：触顶 latch 在 in-flight 结算后写 `blocked(budget_exceeded)` 并发 P0/digest 摘要（含触发维度、已耗 tokens/unknown 笔数、active 墙钟、上限、coverage、触顶在飞数、实际超支、建议档位；建议档位仅建议，需人类面板提交绝对新上限）；80% warning 只发 digest 提醒不阻断；人类续额成功后仅解除预算阻断（记 `campaign.budget.unblocked`），不清 pause/其他 block/P0、不重试 failed、不重启被打断 attempt、不清计数/不移起点，仍越线重新 latch。
- **W87 预算通知分流**：token 达/超 `maxTotalTokens`（coverage reliable）只是软信号：只标 `soft_exceeded`（软超预算·继续中）并发本项目负责人 inbox 类 digest `【软超预算·继续中】`（不 P0、不 steer、不唤醒人类委托人、不生成 awaiting_human duty，不阻断派发/claim）；80% token warning 亦只发本项目负责人 inbox `【预算提醒】`，每个冻结 token 上限基线各一次（调额/取消复位后可再次提醒）。`maxWallMs` 硬触顶仍在飞结算后 `blocked(budget_exceeded)` P0/digest 如 W70-3；`hardTrip.spentAtTrip` 是硬停批时点快照，`spent.tokens`/`spentAtTrip` 报告文案须区分实时累计毛耗（含 cacheRead）与历史快照。本项目负责人 `cluster_budget` 自管台账/恢复见 `tool-schemas-v3.md` 与 `engine-runtime-v3.md`。
- **W68-hardening**：lead 等待/收据/隔离探针不改变 supervisor 队列结构；治理违规 `team_governance_failed` 不自动重试、不进修复轮（`blocked` 证据 `noAutoRetry:true`，`state-view` 归 `awaiting_human` 当 `evidence.noAutoRetry===true`）。W71 不改 supervisor（已合 main，最终 `62eb2cb`）；`plan.canary.effective:false` 的单单元新计划不做首单元探针/轻验收。


## W80 补充（2026-12-19）：停机目标的报告

- `ReportDelivery.pending()` 只返回 pending/retrying；`suppress(reportId, reason)` 把 pending/retrying 置终态 `suppressed`（`deliveryReason`、`updatedAt`；不覆写 delivered/failed，不改 attempts）。`attempt()` 遇 suppressed 直接返回 `{ok:false,delivered:false,state:"suppressed",reason}`；send 回执 `{suppressed:true}` 也走 suppressed 终态（不消耗失败重试）。
- `engine.report()` 对停机项目负责人不入队，把 report 记在 campaign.reports（`deliveryState:"suppressed", deliveryError:"projectOwner_stood_down"`），回执 `deliveryState:"suppressed"`；`retryPendingReports`/`attemptReport`/`transportReport` 统一 suppress 并跳过，不耗 attempts、不继续退避；`campaign.report.delivery` ledger payload deliveryState 可含 `suppressed`。
- 恢复项目负责人停机态不自动重投旧 suppressed 报告；原报告正文与证据保留。

## 常驻团队终态回执补投（2026-12-22，候选实现；2026-12-23：独立代码复审 PASS（无 P0/P1）· 隔离真机 UI 走查 PASS（无新 P0/P1；范围与局限见 `/tmp/ac-combined-ui-20261223-004212/REPORT.md`，合成 oversize-closeout/pending retryable=false 夹具不等同真实团队终局或真实重启/steer/故障注入验收）· 已热载（2026-12-23 08:53 短窗；非最终人类验收））

- 复用既有 supervisor tick：`runSupervisorTick` 在 `retryPendingReports` 之后调用 `retryTeamAssignmentReceipts`（错误只记日志、不中断循环），不新增定时器、不增加 tick 轮次；宿主 ready 会另触发一次即时应答式补投。single-flight 跳过的 tick 不执行补投。
- 补投只处理 `teams.json` 中带 `closeout.receipt` 的终态交办；回执状态机、journal、尝试上限/退避和 suppressed 边界见 `state-files.md` 与 `engine-runtime-v3.md`。它不写 `ReportDelivery`/`campaign.reports`、不追加账本事件、不写审批或验收；只读/隔离实例跳过并保留 pending。
