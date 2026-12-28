# 工具契约 v3 — `cluster_*` 与 `/cluster` 命令

> **已退出公开面（0044 §2.3，2026-12-22；待实现验证）**：人类委托人已授权破坏性收敛。Agent 的 `cluster_*` 公开工具面只剩 `cluster_task`、`cluster_team`、`cluster_peers`、`cluster_peer_send`；唯一契约是 [tool-schemas-v4.md](tool-schemas-v4.md)。**本文的旧 `cluster_*` 工具、`cluster_task` 的 `team_*` 旧动作和 `/cluster` 命令均已被取代**，只在删除前作为实现记录/迁移对照保留，不得再被 SKILL、提示词、回执或验收引用。当前代码尚未完成删除，本注记不代表已上线。

来源：`dsh-plugin/lib/tools.js`（`createClusterTools`）与 `dsh-plugin/lib/command.js`（`createClusterCommand`），
2026-12-14 由 task-23（W5 工具单元）实现；现行 `tool-schemas.md` 是 v1 基线，本文件记录 v3 增量，
不替换旧文件的通识说明。

task-30（W8-D）在同一份文件上收紧两处能力边界（不改 HTTP/REST 路径、不改旧错误码语义）：
`cluster_export` 只给 verified human（agent/匿名 403 `human_grant_required`）；
`cluster_run` 的工作区选择只给监工会话/人类入口（执行节点会话显式传工作区 403
`execution_agent_no_cross_workspace`）。

设计约束（与 AGENTS.md §2 铁律对应）：

- 工具/命令只做确定性搬运（参数归一、身份归一、错误渲染），选型/校验/调度/账本全部在引擎内完成。
- 身份只有一个来源：工具的 `exec.agent`（`actorFromTool`，`kind=agent`、`trust=host`、`origin=tool`）
  或命令的 `handler({agent})`（`actorFromCommand`，`origin=command`）。参数里的 `approver/by` 不是身份，
  agent 不得代签人类 grant；人类 grant 只在面板/单点对话由 `human+verified` 身份签发。
- 能力边界 fail-closed：导出仅 `human+verified+panel`；`cluster_run` 的 `workspacePath/workspaceId`
  只有监工会话/人类入口能选，执行节点只继承 campaign 工作区（见 §1、§6）。
- 不伪造能力：engine 未实现的 `retryNode/reverifyNode/exportCampaign` 显式返回 501
  `not_implemented` / `export_unimplemented`，与 server 的 501 语义一致。
- 返回值必须是 lossless JSON（不能有 `undefined` 占位，宿主会校验拒绝）。
- **失败统一为结构化对象**（task-0007）：任何工具失败都带 `ok:false`，且 `text` 可读；
  工具层能判定原因时补 `code/status/error`，写工具与只读工具的引擎失败路径还带
  `details?/fixHints?`（至少一条：等就绪重试 / 改配置 / 去审批）。只读工具
  （observe/list/status/models/manual、export 的读路径）查不到或引擎未就绪时也走这个结构，
  不再只回一句 `text`；`cluster_run` 的参数/工作区前置拒绝保留既有 `{ok:false,status,code,summary,errors}`
  形状（schema 同时声明两种失败形态）。

  只读工具失败码：`campaign_not_found`(404) / `campaign_archived`(410) /
  `invalid_argument`(422) / `instance_not_ready`(503) / `read_only_instance`(423) /
  `internal_error`(500)；有 campaign 能定位时 `status` 附 `campaign.status`，便于面板区分「不存在」
  与「已归档/暂停」。写工具（run/control/models 的 `set`）在同一结构上保留
  `details`（引擎原始错误/校验项），引擎未就绪时 `code=instance_not_ready`、`status=503`。
  `cluster_manual` 的手册仓库未注入、`cluster_export` 的权限/目录/引擎未实现错误同样走该结构。

---

## 0. 工具清单（11 个，顺序固定）

| 顺序 | 工具 | 定位 | 关键参数 |
| --- | --- | --- | --- |
| 1 | `cluster_run` | 启动 campaign（唯一带 objective） | `objective` 必填，其余可选 |
| 2 | `cluster_manual` | 角色手册 list/show/attach/save/delete | `action` 必填 |
| 3 | `cluster_constrain` | 追加/替换/撤回软约束 | `id` 必填（v3 起 `constraints` 不再是必填） |
| 4 | `cluster_observe` | 监工紧凑快照 | `limit`（1–20，默认 8） |
| 5 | `cluster_list` | 最近 campaign 列表 | `limit`（1–50，默认 10） |
| 6 | `cluster_status` | 单 campaign 进度 | `id` 必填、`ledger` |
| 7 | `cluster_control` | pause/resume/cancel/stop/event/steer/pace/retry/reverify/reassign | `id`、`action` 必填（`retry` 可省略 `nodeId` 走整单重试）；`cancel`/`stop` 还必须 `reason`（trim 后 1..500 字，W73） |
| 8 | `cluster_approve` | 人类放行 | `id` 必填、`scope?`、`expectedExecutionRevision?` |
| 9 | `cluster_answer` | 回答待决策问题 | `id` 必填、`questionId?`、`choice?`、`answer?` |
| 10 | `cluster_export` | 导出可移植归档（仅 verified human） | `id`、`dir` 必填 |
| 11 | `cluster_models` | 模型目录 + 人工强度表 | `set?`（合并语义） |

改变名称/顺序/必填项必须同步本文件、`README`、`SKILL.md`、`tests/tools.test.js` 的 `EXPECTED_NAMES`。

---

## 1. cluster_run

`parameters.additionalProperties: false`。

| 参数 | 类型 | 说明 |
| --- | --- | --- |
| `objective` | string | 必填；目标（自然语言，拆解依据） |
| `workspacePath` | string | 节点工作区绝对路径；缺省 `exec.agent.cwd`，再退 `DSH_WORKSPACE`。仅监工会话/人类入口可选；执行节点会话显式传会被 403 拒绝 |
| `workspaceId` | string | 已注册工作区 id。仅监工会话/人类入口可选；执行节点会话显式传会被 403 拒绝 |
| `risk` | enum `r0\|r1\|r2\|r3` | 风险等级简写；**写任务必填**（fail-closed：显式写模式 / S2+ / 非只读 permission / 单元 `writeScope` 任一成立即视为写任务，缺 risk 计划期 blocked，服务端不做默认推断）；纯只读任务缺省按 r1 并记 `taskSpec.riskSource="default-readonly"` |
| `writeMode` | enum `readOnly\|partitioned\|shared` | 缺省 readOnly；S1 下非只读由门禁拦 |
| `coupling` | enum `independent\|producerConsumer\|reciprocal` | 单元耦合 |
| `uncertainty` | enum `low\|high` | 不确定性 |
| `taskSpec` | object | 完整 TaskSpec，显式字段优先于顶层简写；字段：`risk/uncertainty/coupling/oracle/duration/shape/independentUnits`（枚举与 `contracts.js` 一致，未知字段拒绝） |
| `units` | object[] | 直接给定单元（跳过自动拆解） |
| `verifyPrompt` | string | 自定义独立验收判断标准 |
| `integrate` | string \| object | 集成阶段要求；对象 `{title?, prompt}` 原样写入 `plan.integrate`，字符串等价 `{prompt}`（向后兼容），planner 生成 integrate 节点时使用其标题/要求 |
| `autonomy` | enum `auto\|guided\|strict` | 缺省 `auto`；同时作为 request.autonomy 与 `policy.autonomy` 的优先级来源 |
| `constraints` | string[] | 启动时已知的软约束（风格/口径/禁改范围/交付格式） |
| `capacity` | object | `execute / integrate / verify / tool`（integer） |
| `stage` | enum `S0\|S1\|S2\|S3\|S4` | 缺省 S1；大小写不敏感，统一转大写 |
| `manuals` | string[] | 指定下发的角色手册 id；缺省=全部内置/热加手册按角色自动分发 |
| `policy` | object | `maxParallel / canary / retryLimit / nodeMode(session\|subagent) / timeoutMs / allowCreateWorkspace / autonomy / noProgressMs / reportIntervalMs` + **2026-12-17（0015 B2）执行期四字段**：`modelPolicy`（enum `balanced\|quality-first\|cost-first`，缺省 `balanced`）、`verifierIndependentFamily`（boolean，缺省 `true`）、`attention`（enum `dashboard\|digest\|decision\|p0`，缺省 `dashboard`）、`stallLimit`（integer `1..10`，缺省 `2`；工具 schema 只写 `type:"integer"` 不写 min/max，越界由引擎 policy 校验 422 逐字段 details）。四字段此前被工具 schema 静默剥掉，现原样传进引擎；其余默认值见 `policy-schema-v3.md` |

`units[]` 项（`additionalProperties:false`，`title`/`prompt` 必填）：

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `title` / `prompt` | string | 必填 |
| `writeScope` | string \| string[] | 写范围；工具层把字符串归一为 `[string]`；并行单元路径重叠由 planner 拒绝 |
| `dependsOn` | string \| (string\|number)[] | 依赖的单元 id（如 `u1`）或 0 起下标；工具层把字符串归一为数组，越界/自依赖/环由 planner 报错 |
| `risk` | enum `r0\|r1\|r2\|r3` | 单元风险；缺省继承 campaign |
| `reversible` | boolean | false 时不可逆动作由引擎按自主模式延后等人类 |
| `model` | string \| object | 显式模型偏好（`"provider/model"` 或 `{provider, model}`）；须在目录且角色允许，不可用则计划期 blocked，不静默替换 |
| `capabilities` | string[] | 单元需要的能力（选型依据） |

执行行为：

1. `units` 逐项 `normalizeUnitSpec`（仅 writeScope/dependsOn 字符串归一，其余原样透传，不猜非法值）。
2. 拼 request：`workspacePath/workspaceId`、大写 `stage`、`taskSpec`（顶层 `risk/writeMode/coupling/uncertainty`
   与显式 `taskSpec` 合并，显式 `taskSpec` 优先，忽略 undefined）、`capacity`、`policy`、
   `plan{units,verifyPrompt,integrate?}`、`manuals`、`constraints`、`owner`、
   `singleInterface`、`supervisor`、`autonomy`、`policyVersion:"v2"`。
3. `engine.startCampaign(request, {source:"tool", actor?})`；`actor` 仅在 `exec.agent` 存在时附带。
4. planner 的拒绝原因（`dependsOn` 越界、`writeScope` 重叠、容量/分母非法等）逐条进 `errors` 与 summary，
   不用 `blockedReason` 一句吞掉。自动拆解失败是 **fail-closed**：campaign 落 `blocked`（`decompose_failed`，常量 `DECOMPOSE_FAILED`），
   不退化为单单元。
5. **容量回执与派工提示（0015 B1/B2，2026-12-17）**：`startCampaign` 成功时返回瞬态 `advisories: dispatchLint(campaign)`
   （不写 campaign、不进账本、不进 state.json）；工具把它们渲染成 summary 末尾每行 `提示：<message>`，并可选放进输出的
   `advisories[]`（非空才出现）。启动摘要含容量事实行（`capacityLine`，见下），渲染/开工汇报同源。

身份与监工投递（task-0007）：

- 调用者身份只在入口解析一次：`agent.sessionId || agent.id`（`agentSessionId`），
  `owner.sessionId`、`singleInterface.sessionId`、`supervisor.sessionId` 与 `actor` 同源使用，
  不再各写一套。
- `exec.agent` 缺失、或既无 `sessionId` 也无 `id` 时，上述 sessionId 均为 null；引擎会创建
  `supervisor.sessionId=null` 的 campaign，后续汇报与待决策没有接收方。工具必须显式返回
  `supervisorNotice:"no_supervisor"`，并在 summary 中写「本次 campaign 的汇报/待决策无人接收」，
  不允许静默启动。`supervisorNotice` 只在该情况下出现。

工作区能力边界（task-30，先于启动执行）：

5. 工具执行前只读扫描 `engine.list()` → `engine.get(id)` 的 `nodes[].sessionId`（`running/completed/failed`
   的节点都算）。若调用者 `exec.agent` 的 `sessionId`（其次 `id`）命中任一节点会话，且显式传了
   `workspacePath`（非空字符串）或 `workspaceId`（非空字符串），返回 403
   `execution_agent_no_cross_workspace`：`{ok:false, campaignId:"", status:"blocked", code, errors:[理由], summary}`，
   `summary` 首行带 `（code=execution_agent_no_cross_workspace, status=403）` 并提示“执行节点请省略
   workspacePath/workspaceId（继承 campaign 工作区），或回到监工会话发起”，且**不会调用** `startCampaign`。
6. 执行节点不传工作区时仍继承 `exec.agent.cwd`（引擎再退 campaign 工作区）；监工会话/人类入口
   （会话 id 不在任何节点上）与无 `exec.agent` 的调用照旧放行。
7. 扫描不到就放行：引擎没有 `list`/`get`、读取抛错、或调用者会话不在任何节点上，一律不拦（不误伤监工）。

`output.schema`：`{ok, campaignId, status, code?, summary, errors?, error?, details?, fixHints?, supervisorNotice?, advisories?}`
（`errors` 只在失败时出现，截断 8 条；`code` 用于工作区 403、参数拒绝、实例未就绪等本地拒绝；
`supervisorNotice` 仅 `"no_supervisor"`，表示没有可接收汇报的监工会话；`advisories` 仅在非空时出现，
每项 `{code, message}`，最多 2 条，纯提示不阻断启动、不改变 plan/policy）。
summary 首行 `已启动/未启动 campaign <id>（<status>，拓扑 <topology>）`，失败时追加 `启动错误：` 逐条列表。
成功摘要含容量事实行 `并行：并发 c · 计划 effectiveK k=min(execute a, integrate b, verify d, tool e)（瓶颈 <key>）· maxParallel m · canary 开/关`
（仅当全局调度 `effectiveK` 有限且 ≠ 计划 k 时追加 ` · 全局调度 effectiveK g`）。这是事实行，不是提示。

**dispatch-lint 规则 summary（0015 B1）**——`dispatchLint(campaign)` 纯派生、缺字段静默、不抛错：

| code | 触发条件 | message |
| --- | --- | --- |
| `verify_unspecified` | `verification.mode === "unspecified"` 且独立单元数（优先计划 DAG 实测层宽 `plan.independentUnits`，其次 `taskSpec`/campaign，最后 `units.length`）> 1 | `没传 verify：跑完会停在待验收，不建验收节点；要独立验收传 verify:true，打算自己验收传 verify:false。` |
| `parallel_clamped` | 独立单元数 > 1 且 `profile.concurrency` 有限、`policy.maxParallel > 1`、`maxParallel > concurrency`，且非设计性串行（拓扑 `single/smallCell/serialWorkflow`、`writeMode=shared`、耦合 `reciprocal/producerConsumer`、`duration=continuous`、`risk=r3` 任一命中即静默） | `你要求最多 <maxParallel> 路，实际并发只有 <concurrency>（<归因>）。` 归因：容量四数齐全且 min ≤ 独立单元数时 `effectiveK=min(execute a, integrate b, verify v, tool t) 的瓶颈是 <最小项>`；否则独立单元只有 N / 计划 effectiveK=k / 计划并发只有 c |

最多两条，顺序固定 `verify_unspecified` 在前。`cluster_run` 工具 schema 的字段 description 已同步（0015 B2）：
`modelPolicy/verifierIndependentFamily/attention/stallLimit` 四字段入 schema 并由引擎消费；`verify` 三态
（不传=unspecified 停在待验收 / true=独立验收节点 / false=项目负责人自验）；`nodeMode` 缺省 session 且要子代理必须显式传；
`canary` 缺省 true；计划 capacity 缺省 `{4,2,2,4}` → effectiveK=2。自动拆解失败 blocked `decompose_failed`（常量 `DECOMPOSE_FAILED`）；
结构性变更只能取消旧单重开（`supersedes` + `residuals`）属于项目负责人手册纪律，不是工具参数。

## 2. cluster_constrain

`parameters.required: ["id"]`；新旧两套输入都接受：

| 参数 | 类型 | 说明 |
| --- | --- | --- |
| `id` | string | 必填 |
| `action` | enum `add\|supersede\|withdraw` | v3 结构化操作 |
| `constraint` | string \| object | add/supersede 的约束正文；字符串转 `{text}`，对象原样交给 constraints 校验；withdraw 不需要 |
| `targetId` | string | supersede/withdraw 要替换/撤回的约束 id（`ct_…`） |
| `baseRevision` | string | 期望基线约束 revision（`cr_…`）；与当前不一致时 engine 抛 409 |
| `expectedActiveHash` | string | 期望 active 约束集合 hash（64 位 hex）；不一致 409 |
| `operations` | object[] | 批量结构化操作，原样交给 engine |
| `constraints` | string[] | 旧参数（兼容输入）：逐条转 add |
| `note` | string | 可选，写进账本 |

归一规则（`normalizeConstrainInput`，工具与命令共用）：

- 给了 `operations` → 原样作为 `{operations, baseRevision?, expectedActiveHash?}` 输入。
- 给了 `action` → 生成单条 operation；本地先拒绝未知 action（422 `invalid_action`）、缺 `constraint`
  （422 `constraint_required`）、缺 `targetId`（422 `target_required`），非法输入不打到引擎。
- 只给 `constraints[]` → 旧输入原样传 engine（兼容 v1 调用方）。

返回文本：`已追加|已替换|已撤回 N 条约束（campaign <id>）`；有 revision/effective 时第二行
`revision <cr_> · active N 条`；有投递时 `已投递：u1:inline u2:失败`；add/legacy 且无投递时
`当前没有运行中的节点，约束会在后续节点生效`；有失效登记时 `失效登记：u2←reverify`（最多 8 条）。

`output.schema`：`{ok, text, revision?, deliveries?, invalidations?, code?, status?}`。
engine 抛 `ConstraintError` 时保留 `code/status`（如 `base_revision_mismatch` 409、`stale_revision` 409、
`invalid_expected_hash` 422、`missing_target` 422），不转成成功。

## 3. cluster_answer

`parameters.required: ["id"]`；**没有 `by` 参数**——回答者身份只来自 `exec.agent`，传给 engine 的是
`{answer, by: actor.principalId, actor}`（`by` 仅作审计记录，不是授权依据）。

| 参数 | 类型 | 说明 |
| --- | --- | --- |
| `id` | string | 必填 |
| `questionId` | string | 缺省取 campaign 最近一个 `state==="open"` 的问题 |
| `choice` | string \| integer \| object | 显式选项：option id/label、0 起下标，或 `{effect:"approve"\|"revise"\|"abandon"}` |
| `answer` | string | 自由文本说明；工具层包成 `{effect:"revise", answer:<text>}`，绝不当作 approve |

三个 effect 的渲染：

- `revise`：`已记录调整（问题 <qid>）：<文本>；等待补充说明，不擅自放行` + campaign 摘要。
- `approve`：`已批准（问题 <qid>）` + `N 个延后节点恢复调度` / `当前没有延后节点需要恢复` + campaign 摘要。
- `abandon`：`已放弃（问题 <qid>），campaign 已取消` + campaign 摘要。

agent 身份回答需要人类签名的决定时，engine 返回 403 `human_grant_required`；工具保留 code/status，
并追加“人类请到面板「待决策」批准”的提示。`question_became_expired|answered|defaulted`、`question_not_open`
等 409 原样透出。

`output.schema`：`{ok, text, questionId, effect, resumed, code?, status?}`。

## 4. cluster_approve

| 参数 | 类型 | 说明 |
| --- | --- | --- |
| `id` | string | 必填 |
| `scope` | string | 在待批范围内收窄授权；扩大由 engine 返回 409（`scope_expanded`） |
| `expectedExecutionRevision` | string | 预留给 v3 执行版本校验；当前 `engine.approve` 只消费 `actor/scope`，**不因该参数拒绝**，调用方不得依赖它做并发保护 |

- `approver` 参数已删除（它不是身份）。payload 只含 `{actor, scope?, expectedExecutionRevision?}`。
- 工具身份必为 agent（`exec.agent` 缺失时 401 `missing_agent_identity`），引擎对 agent 一律 403
  `human_grant_required`；这是预期行为，不是缺陷。人类在面板「待决策」批准。
- 成功：`已放行 <id>` + campaign 摘要。

## 5. cluster_control

| 参数 | 类型 | 说明 |
| --- | --- | --- |
| `id` | string | 必填 |
| `action` | enum `pause\|resume\|cancel\|stop\|event\|addEvent\|steer\|pace\|retry\|reverify\|reassign` | `stop` 是 `cancel` 的别名（执行走 `engine.cancel`）；`addEvent` 是 `event` 的别名 |
| `text` | string | event 内容 / steer 插话 |
| `reason` | string | W73：`cancel`/`stop` **必填**，trim 后 1..500 字（为什么停 + 残留单元/后续去向）；缺失/空白 → 422 `cancel_reason_required`，超 500 字 → 422 `cancel_reason_too_long`，均不调用引擎。其它 action 忽略 |
| `nodeId` | string | `steer`/`reverify` 必填；`retry` **可选**（W65 热修，commit `b2cfdef`）：传 `u1` 重试该节点，省略则整单重试（等同面板「重试」）；`reassign` 不使用 |
| `timeoutMs` | integer | 仅 `retry` 带 `nodeId` 时可放宽该节点本次超时（毫秒，≥60000） |
| `sessionId` | string | `reassign` 的目标项目负责人会话 id（必须仍存活） |
| `reportIntervalMs` / `noProgressMs` / `stallLimit` | number | pace 的三个阈值（reportIntervalMs ≥60000，缺省 10 分钟；stallLimit 1–10） |
| `actor`（不可由调用方传） | — | `pause`/`resume`/`cancel`（含别名 `stop`）由工具层从 `exec.agent` 归一调用者身份，以 `{actor}` 传给 `engine.pause/resume/cancel(campaignId, {actor})`；不可伪造，不接受参数覆盖 |

- **actor 入账（0015 D，2026-12-17）**：`pause`/`resume`/`cancel`/`stop` 成功时，引擎把归一 actor（`{principalId, kind, origin, trust}`，无调用者身份时为 `null`）写入账本事件 `campaign.paused`/`campaign.resumed`/`campaign.cancelled` 的可选 `actor` 字段；旧字段（如 `by`/`reason`）保留。旧事件缺 `actor` 读作 `null`，不回填历史。工具调用方身份只来自 `exec.agent`。
- `retry` / `reverify`（**2026-12-17 r385 热修，commit `b2cfdef`；按要求核对 `lib/tools.js` 与 `lib/engine.js` 实际行为**）：
  - `retry` 且**省略 `nodeId`**：`campaignWide=true` → `runCampaignRetry(engine,id,auth.actor(exec))` → `engine.retryCampaign(campaignId,{actor?})`。这是**整单重试**，等同面板「重试」。带 `nodeId`（或任何 `reverify`）走 `runNodeAction` → `engine.retryNode/ reverifyNode`；缺 `nodeId` 为 `422 node_required`，引擎无方法为 `501 not_implemented`，不伪造成功。`reverify` 必须带 `nodeId`（仅已 accepted 单元，恢复被验收拒绝的单元用 `retry`）。
  - `runCampaignRetry` 失败透传引擎 `code/status/error`（无方法为 501 文案 `engine 未提供 retryCampaign（B7 未实现），本工具不伪造成功`；引擎拒绝/异常为 `重试失败：…`）。成功 `{ok:true,method:"retryCampaign",nodeId:result.nodeId,campaignWide:true,result}`。工具成功文本由 `renderCampaignRetry(outcome.result)`：`result.retried` 存在时 `已重试 <retried> 节点 <nodeId>（campaign 状态 <中文 STATUS_LABEL>…）`；否则退回 `renderNodeAction("retry",result.nodeId,result)`。工具有值仅对 `campaignWide && outcome.nodeId` 透出 `nodeId`（整单被重开的具体节点）。
  - `engine.retryCampaign` 实际：非终态 campaign 才可；优先找 `kind==="unit"||"cell"` 且 `status==="failed"||"deferred"` 的第一个节点 → 委托 `retryNode`（该函数校验 actor、追加 `retryHistory`、重置节点 `pending`/attempts=0/清 session、`deferred=false`、作废下游与 deferredUnits、`refreshRevisions`、写 `node.retried`；非 paused 时清 `blockedReason` 置 `planned` 并调 `schedule(campaign)`；**`schedule` 按既有规则可把非 paused 的 blocked 单推进为 `running` 并写 `campaign.started`，返回值/回执中的 campaign 状态以实际为准**；`paused` 绝不清 blockedReason/不自动恢复）。若无 failed/deferred unit/cell：优先找失败或已完成但 `verification.reasons` 非空的 `verify`，其次 `audit` 且 `audit.pass===false` 的节点，同样重置并 `schedule`；`verify/audit` 重置有 `retryPending` 等既有字段。无可用节点 → `409 no_retryable_node`（`没有可重试的失败/延后节点`）；campaign 不存在 404；终态/已回收拒绝；无效 actor 401。持久化事件 `campaign.retry` payload `{nodeId,kind,previousStatus,actor?}`。
  - `runNodeAction` 单节点成功返回 `{ok:true,method,nodeId,result}`；工具成功 `value={ok:true,action,text,revision?,attempt?,nodeId?,campaign?}`。文本首行：`reverify` 为 `已重验 <nodeId>（attempt N，revision R）`；带 nodeId 的 `retry` 为 `已重试 <nodeId>（…）`；若能取到完整 campaign 再附 campaign 摘要行。失败统一 `{ok:false,code,status,error,text,action?,nodeId?,attempt?,timeoutMs?,…fixHints?}`。
  - **签权边界**：`cluster_control retry` 是 agent 在收到人类委托人明确指示后可调用的治理动作，不是自动放行；它不会把普通口述变成结构化签字，也不绕过 R3/验收权限。r385 `finalize_blocked` 场景解封靠此整单 retry/续跑，而非 `cluster_report_ack`。
- `stop`：与 `cancel` 同义（`cancel||stop → engine.cancel`），返回的 `action`/文案保留调用方传入的 `stop`
  （例如 `stop 完成` / `stop 失败：…`），行为与终态保护完全同 `cancel`。
- 未知 action 返回 422 `invalid_action`，文本 `未知 action：<action>（可选 …）（code=invalid_action, status=422）`。
- 失败时统一返回 `{ok:false, code, status, error, text, action?, nodeId?, attempt?, delivery?, deliveryFailed?, reason?, fixHints?}`
  （task-0007）。`deliveryFailed:true` 表示插话/约束已写进账本但监工没收到，调用方不能当成“节点已收到”；
  `reason` 保留引擎给出的暂停/拒绝原因。成功仍是 `{ok:true, action, text, campaign?, revision?, attempt?, nodeId?}`。
- 成功：`<action> 完成` + campaign 摘要；steer 成功 `已插话 <nodeId>（<delivery>）`；
  pace 成功 `节奏已调整：汇报间隔 N 分钟，无进度阈值 M 分钟，停批阈值 K 次`。

### 5.1 W73（2026-12-19）取消可问责与诚实状态

- **`cluster_control action=cancel|stop` 的 `reason` 必填**：参数 schema 新增 `reason: string`（description 要求可发现）；工具层 trim 后按 Unicode 码点 1..500 字校验；缺失/空白/非字符串 → `{ok:false, code:"cancel_reason_required", status:422, error, text, fixHints}`（fixHints 提示先看影响并写清为什么停、残留与后续去向）；超长 → 422 `cancel_reason_too_long`。不要求 `confirmCancel`，不新增动作/工具。
- **引擎 `cancel(campaignId,{actor,reason,confirmed})`**：工具把 trim 后的 reason 传入；engine 级仍兼容旧调用（无 reason 可取消，`reason=null`），取消落账 `campaign.cancelled.reason` 按 Unicode 码点保留到最多 500 字（不截断代理对）。**落状态前**计算 `cancelImpact` 并写入 ledger payload `impact`，同时 `cancel()` 返回值带 `cancelImpact`（旧调用同样返回/落账）。
- **`cancelImpact` 形状**：`{units:{accepted,total}, tokens:{input,output,total,known,unknown,unmetered,unknownReceipts,coverageIncomplete}, nodes:{running,queued,inFlight,total}}`。units 按 `campaign.units[].status==="accepted"`；nodes 按取消前 `running`/`queued` 计数（`inFlight=running+queued`）；tokens 与 `scorecard.tokens` 同源（`engine.totalTokens`：节点已知 tokens + planner 已知 usage）；若有 `usage.totals.unknown`、`receipts.totals.unknown>0` 或预算覆盖不完整（`receipts.coverage.reliable===false`，或 `missingExpectations/pendingExpectations>0`）则 `unknown:true,known:false`，`coverageIncomplete` 标明覆盖缺口（total 仅为已知下界）；没有任何计量证据时 `total:null,unknown:true,unmetered:true`，**不把未知当 0**。这不是硬闸门，只是事实快照。
- **工具成功回执**：`<action> 完成` + campaign 摘要 + checkpoint（不变）再追加一行 `取消影响：已 accepted 单元 a/t · 当前累计 tokens N · 在飞 R / 排队 Q 个节点`；unknown 时附「已知下界…未当 0」，未计量时 `tokens 未知（未计量，不记 0）`；返回对象附 `cancelImpact`（output.schema 声明 object）。`stop` 别名同样要求 reason 并追加该行（首行仍为 `stop 完成`）。`cluster_control` 失败分支仍按原结构透传。
- **状态标签**：`STATUS_LABEL.completed` 由「已完成」改「已执行完（≠验收）」（`cluster_list`/`renderCampaignRetry`/deliver 回执等所有复用点生效）。`cluster_observe` 对 `completed` 用 `deriveCampaignState(copy).acceptance`：`independent` 且 `verdict==="passed"` → `独立验收通过·待交付/验收`；`lead-self` → `自验完成·非独立验收`；`unspecified`/`legacy` → `已执行完·未独立验收`；`independent` 未通过 → `已执行完·独立验收未通过`；`engine.get` 取不到 view 时退回 `已执行完（≠验收）`。在行尾 objective 前追加：completed 且 `view.deliveryGate.ok===true` → `→ 下一步：cluster_deliver（附证据 hash；交付≠人类委托人验收）`；`ok===false` → `→ 不可交付（<code>）`；`delivered` → `→ 待人类委托人 cluster_accept/面板验收`。不改 lead-self 允许交付语义，不自动交付/验收，不新增工具。
- **版本**：`lib/runtime-info.js` `SKILL_VERSION` `10→11`（`RUNTIME_CAPABILITIES.skillVersion`/缺失副本回退为 11）；runtime/package version 不变，SKILL.md 文本由手册改动同批写 v11。

## 6. cluster_export

| 参数 | 类型 | 说明 |
| --- | --- | --- |
| `id` | string | 必填 |
| `dir` | string | 必填、必须是绝对路径且位于 campaign 工作区内；空→422 `dir_required`，相对→422 `target_dir_must_be_absolute`，越界→422 `target_outside_workspace` |
| `includeContent` | boolean | 缺省 false（只含摘要与 hash）；true 才含节点结果正文 |

导出是人类专属能力（task-30），校验顺序固定、fail-closed：

1. **身份**：只接受 `human + verified + panel`（`canSignHumanGrant`）。工具入口的 `exec.agent`
   恒让 `actorFromTool` 得到 `agent/host/tool`，因此生产环境 `cluster_export` 一律 403
   `human_grant_required`；匿名（缺 `exec.agent`）同样 403 `human_grant_required`（不返回 401，
   与 REST“非人类即拒绝”一致）。**身份门在目录门之前**，agent 连 dir 都不传也先 403。
   人类导出走面板 `POST /api/export`（REST 侧 code 为 `export_requires_human`，语义相同）。
2. **目录**：`dir` 必须显式、绝对；空/相对按上表 422。
3. **目录包含**：campaign 有 `workspace.path` 时，`dir` 必须等于该路径或以 `工作区/` 为前缀，
   否则 422 `target_outside_workspace`（与 `POST /api/export` 的 target_outside_workspace 一致）。
4. **confirm**：REST 要求请求体 `confirm:true`（否则 422 `export_not_confirmed`）。工具 schema
   没有 `confirm` 参数——工具身份不可能是人类，identity gate 已先拒绝，故工具侧不重复该字段；
   人类入口（面板）负责 confirm。

`createClusterTools({engine, version, resolveActor})`：`resolveActor` 仅供宿主/测试注入“已验证人类”
身份（缺省不注入，生产入口 `lib/index.js` 不传）；注入为空按匿名处理、抛错按 ActorError 原样渲染，
参数里的任何自证字段（by/role/human 等）都不参与。

- engine 无 `exportCampaign` 时返回 501 `export_unimplemented`（与 `POST /api/export` 的 501 一致），不伪造成功。
- 成功时把 `human/verified/panel` actor 交给 `engine.exportCampaign(id, {targetDir, includeContent, actor})`。
- 成功：`已导出 campaign <id> → <path>` + `清单：文件 N · 账本 M 条 · 对象 K · B 字节`（有计数才追加）。
  只列路径与计数，不打印 token/secret/凭据。
- `output.schema`：`{ok, text, path?, code?, status?}`。

## 7. `/cluster` 命令（与工具共用归一）

注册：`ctx.commands.register({name:"cluster", input:{hint}, handler({agent, rawInput})})`。
身份用 `actorFromCommand({agent})`（`kind=agent`、`origin=command`、`trust=host`），与工具共享 ActorContext 语义。

```
/cluster <目标>                     启动 campaign（source=command，S1，workspace=agent.cwd）
/cluster status <id>                campaign 进度 + 账本尾 + hash 链
/cluster list                       最近 campaign
/cluster pause|resume|cancel <id>
/cluster event <id> <内容>
/cluster steer <id> <nodeId> <内容>
/cluster retry|reverify <id> <nodeId>
/cluster pace <id> <分钟>
/cluster approve <id>               以 agent 身份调用 → 403，提示去面板
/cluster answer <id> [回答|approve|abandon|revise] [questionId]
/cluster constrain <id> [add <文本>|supersede <ctId> <文本>|withdraw <ctId>]
/cluster export <id> <绝对目录>
/cluster observe | models | manual [show <id>] | help
```

- `answer`：第二个词若形如问题 id（`q…`）则作为 questionId，否则回答文本；回答首词为
  `approve/批准/同意/放行`→`{effect:"approve"}`，`abandon/放弃/取消`→`{effect:"abandon"}`，
  `revise/调整/补充`→`{effect:"revise"}` + 余下文本，否则整段自由文本按 revise。
- `status`：兼容完整 campaign 与 `campaignSummary`（`units` 可能是 `"accepted/total"` 字符串），
  统一用 `campaignUnitProgress` 计算 `单元验收：<accepted>/<total> accepted`；
  `retry`/`reverify` 与工具共用 `preferFullCampaign` + `renderCampaign`，优先完整投影，摘要只作回退。
- `constrain`：`add`/`supersede`/`withdraw` 子命令走同一 `normalizeConstrainInput`；无子命令时按旧
  `constraints:[文本]` 传给 engine，兼容旧用法。
- 已知动作但缺参数（如 `/cluster status`）返回 `用法错误：` + 帮助，不把动作词当目标启动；
  未知文本一律视为目标并启动 campaign（`source:"command"`，附 actor）。
- 命令的 403 文案追加“命令身份是 agent，不能代签人类 grant”；501（retry/reverify/export 未实现）
  明确说明引擎未实现。

---

## 8. 兼容矩阵（v1 → v3）

| 项 | v1 | v3 | 处理 |
| --- | --- | --- | --- |
| `cluster_constrain.required` | `["id","constraints"]` | `["id"]` | 旧 `constraints[]` 仍可用；新增结构化 action |
| `cluster_approve` 参数 | `approver` | 删除；新增 `scope`、`expectedExecutionRevision` | `approver` 从未是身份来源，删除不降低安全性 |
| `cluster_approve` 调用 | `{approver:"human"}` | `{actor}`（来自 exec） | 旧调用方传 `approver` 会被忽略，按 agent 身份 403；这是收紧 |
| `cluster_answer` 参数 | 无历史测试；REST 用 `choice`+`by` | `choice` 或 `answer`；删除 `by` | agent 身份显式化，自由文本只 revise |
| `cluster_answer` 安全 | 自由文本可能被 engine 推断 approve | 工具层显式 `{effect:"revise"}` 包裹 | 不可逆操作必须显式 choice，收紧 |
| `cluster_control` 未知 action | `未知 action：x` | `未知 action：x（可选 …）（code=invalid_action, status=422）` | 文本加信息，不减弱拒绝 |
| 新工具 | — | `cluster_export` | 501 未实现 / 成功导出两态，不伪造 |
| `cluster_export` 调用身份 | agent 可调用（可把归档写进任意空目录） | 仅 verified human；agent/匿名 403 `human_grant_required` | 安全收紧；人类走面板 `POST /api/export` |
| `cluster_run` 工作区选择 | 任意调用方都可显式选 `workspacePath/workspaceId` | 仅监工会话/人类入口；执行节点会话 403 `execution_agent_no_cross_workspace` | 安全收紧；执行节点只继承 campaign 工作区 |
| `cluster_run` 请求 | `policyVersion:"v1"`、无 autonomy/supervisor | `policyVersion:"v2"`、`autonomy`、`supervisor` | 由 engine v3 消费；旧字段保留 |
| 错误渲染 | 纯 `error` 文本 | `error` + `code/status` 结构化 | 测试断言同时覆盖 |

---

## 9. 错误码映射（工具/命令可见）

| code | status | 来源 |
| --- | --- | --- |
| `missing_agent_identity` | 401 | approve/answer 缺 `exec.agent`（含宿主未注入 actor） |
| `human_grant_required` | 403 | agent 代签人类 grant / 不可逆决定 / 非 verified human 调 `cluster_export` |
| `execution_agent_no_cross_workspace` | 403 | 执行节点会话显式选工作区（`cluster_run`） |
| `base_revision_mismatch` / `stale_revision` | 409 | 约束乐观并发 |
| `approval_not_found` | 409 | 无待批请求 |
| `scope_expanded` | 409 | approve/answer 扩大授权范围 |
| `question_became_expired` / `_answered` / `_defaulted` | 409 | 问题状态已变 |
| `invalid_action` | 422 | 未知约束/控制动作 |
| `constraints_required` / `constraint_required` / `target_required` | 422 | 约束输入不完整 |
| `answer_required` | 422 | 既无 choice 也无 answer |
| `node_required` | 422 | retry/reverify 缺 nodeId |
| `dir_required` / `target_dir_must_be_absolute` | 422 | 导出目录非法 |
| `target_outside_workspace` | 422 | 导出目录不在 campaign 工作区内 |
| `not_implemented` | 501 | engine 缺 retryNode/reverifyNode |
| `export_unimplemented` | 501 | engine 缺 exportCampaign |
| `campaign_not_found` | 404 | 工具层查不到 campaign（只读工具/control/export 读路径；不再只回裸 text） |
| `campaign_archived` | 410 | campaign 已归档（`archived=true` / `status="archived"` / 有 `archivedAt`） |
| `invalid_argument` | 422 | 工具层参数非法（空 id、limit 越界、未知手册等，不打到引擎） |
| `instance_not_ready` | 503 | 插件实例未注入/初始化中/正在释放；写工具不再抛 `PluginNotReadyError` |
| `read_only_instance` | 423 | 插件 quarantine 只读隔离 |
| `internal_error` | 500 | 未归类的工具/引擎异常（不伪造成功） |

未知/未列错误按 `error` 文本透出；工具不把未知错误猜成成功。


## 10. W65 收口补充（2026-12-17；红队修复后终版）

- **未新增或改动其他工具 schema**：`cluster_report_ack`、`cluster_approve`、`cluster_answer`、`cluster_accept`、`cluster_reject` 的参数、校验与错误码保持原契约；W65 只做只读 `state.decisionDesk` 与前端案头/复制模板。**复制模板只用于 report/ack 的确认回复（给项目负责人 agent 的指令文本），不自动 ack、不发 `/api/control`、不代签。**
- `cluster_report_ack` 会话内复制模板逐字（`web/panel-model.js` `buildReportAckReply` L520）：`请调用 cluster_report_ack 确认汇报：campaignId=<id>，reportId=<rep-…>。这是我本人的确认。` ——它是给原生会话里的 **项目负责人 agent** 的指令：由项目负责人调工具；引擎 `ackReportByHumanMessage → findHumanConfirmation(reportId, report.at)` 在宿主注入的最近 500 条 inbox 消息中找 `source.kind` 为 user/human/user-message 且 `text.includes(reportId)` 的最新一条。前端模板白名单：仅 `ackState ∈ undefined|null|"unacked"|"gate-blocked"` 且 `actionable!==false && acked!==true && superseded!==true`（kind 属 report/ack/p0/p0-ack/p0.unacked、合法 campaignId/reportId）才生成；`weird/0/""/acked/superseded/finalized/expired` 一律 null。**`ackDeadline<=now` 只是催办/停批计时，不禁止补确认、也不隐藏模板/复制回复/面板确认按钮**（仅卡面标已过期）；过期 gate-blocked 与过期 unacked r385 形状仍有模板；`unacked/gate-blocked/缺省旧 null` 可确认，`acked` 幂等，`superseded` 永不确认。`ackUnblocks` 仅 `gate-blocked && blocked.code==="REPORT_GATE"`；r385 `finalize_blocked` 确认只消回执/duty，不自动续跑。
- `cluster_ack` 需要 `ch_<16hex>` challenge；当前无生产签发接线（`project-owners.json` 无 challenge），面板审批走同源 verified-human `/api/approve`，案头绝不为审批/R3 生成 `批准 ch_…` 模板。审批/R3 问题只给面板入口。
- `cluster_answer` 普通非签字问题可复制草稿（`buildQuestionReply` L537）：`请调用 cluster_answer 回答 <campaignId> 的问题 <questionId>：选择选项「<label>」（option id=<value>）。` 仍需项目负责人读回复后调用；自由文本仅 revise。白名单（终版）：仅 question、`actionable!==false`、`whyCode!=="irreversible-sign"`、`signing` 只缺省/null/false、`reversible===true` 严格布尔、`deferral` 只缺省/null/false、`canConversationDraft!==false`、未过期、选项属真实 options 且 value 合法；`reversible` 缺失/`"true"`/false、`canConversationDraft===false`、签字/R3、过期、非 question 一律 null；无 `canConversationDraft` 的旧普通可逆问题仍可出草稿。签字/R3/不可逆问题 agent 调必 403，只面板。
- 验收草稿（`buildDeliveryDraft` L582）：`验收通过 <campaignId>。` / `拒收 <campaignId>。原因：<…>` 只是文本草稿，须该任务项目负责人将本人消息 `messageId` 传给 `cluster_accept/cluster_reject`；agent 不能代签，面板无自动验收按钮；拒收原因清理控制/零宽/方向符并限 80 字符，空用 `（请补充）`。泛化口述放行仍不入账。
- **W65 终版测试**：`tests/decision-desk.test.js` 8 pass；W65A 面板合计 321 pass（`panel-model` 146 / `panel-source` 170 / `panel.test` 5）；全量 `gate.sh --quick` **1561 tests / 1561 pass / 0 fail / 82 suites**；`lib/client.js` 838189 bytes。工具契约真相与案头模板白名单以本节和 `panel-v3.md`/`panel-projection-v3.md` W65 补充为准。红队 `w65-redteam` 复核关闭（P0-1/P1-1/P2-1 全闭环，lead 两处补充正确，无新增必须修缺陷；红队亲跑 panel-model+panel-source 316 pass，不含 panel.test 5 条，三者合计 321 与 lead gate 一致）。最终隔离 smoke（client 838189 B，SHA-256 前缀 `966a00c1ef7838c94de3c612`；HEAD `3f9868b` + 未提交工作树）：V2 fallback PASS（真实刷新路径验证 gate-blocked P0 有复制回复/面板确认已读/看任务及「确认后引擎将清除该汇报闸门并续跑。」；duty-only 明确只记回执不自动解封、无确认即解闸承诺；敏感标题净化）；V1 最终 live 部分 PASS（r385 待回执卡 NOT_EXERCISED，旧版在隔离克隆已确认致快照 counts.ack=0，非产品 FAIL；旧构建 830018/831623 曾 PASS）；V3 375px 窄屏 NOT_EXERCISED（桌面无横向溢出不可替代）。证据 `/tmp/ac-w65-20261217-213338/evidence/REPORT-final-838189.md` 等。

## 11. W66 收口补充（2026-12-17，派工真值纠偏；未提交）

> W66 **不改任何工具的参数字段、类型、枚举、必填项或输出 shape**；只把 description/提示文案改成真实语义，并新增两处计划期拒绝（G2 多单元 `canary:false` 与 G1 显式图型 topology × 强串 coupling 冲突，均 `plan_invalid`）。指引全文见 `dsh-plugin/skill/agent-cluster/SKILL.md` **v8（255 行）**；校验规则见 `policy-schema-v3.md` §2.3；引擎行为见 `engine-runtime-v3.md` §16。

### 11.1 `cluster_run` 描述与参数描述真值

- **顶层 description（仅文案）**：去掉不实的「分层执行」，写明：项目负责人/调用方是唯一 lead，`units` 是叶子节点、受管节点不可再 `subagent`/`cluster_run`/再派；七个 `topology` 都是静态/受约束的节点调度（`dynamicDAG` 与 `mapReduce` 同为静态依赖图，不自动迭代、不自动 replan、不加节点/改边/改并行度）；多轮返工只能在项目负责人外层 `cluster_control cancel` 旧单后用 `cluster_run {supersedes, residuals}` 开新单；没有自动迭代、replan、子 lead。附默认值陷阱与先读 SKILL §5 的提示。
- **`topology` 逐值 description（语义与枚举不变）**：
  - `deterministic`：只读低不确定任务的默认标签，仍按 `dependsOn` 调度，不是确定性执行器；
  - `single`：单单元；多单元计划期错；
  - `mapReduce`：静态依赖图按 `dependsOn` 分层并行；不强制无依赖、不自动建 reduce；汇总/复核节点须显式（`integrate` 或显式只读/分区单元且写域不与 worker 重叠；`verify:true` 才生成独立验收节点）；
  - `serialWorkflow`：强制 u1→u2→… 串链、忽略 `dependsOn`、并发 1（r3 等强制串行落点）；
  - `dynamicDAG`：静态异质依赖图层级并行；不会运行中加节点/改边/自动迭代/replan/并行度随结果变；
  - `smallCell`：强制链并发 1；>1 单元只追加 `cell1` 聚合节点，`cell1` 仅聚合、不是 lead；
  - `eventDriven`：仅用于 `continuous` 持续监听（`event` 仅 `listening`/`running` 末尾串行追加，不是自动轮询）。
- **`capacity` description（schema 仍只有四个 integer 子项，无新字段）**：缺省 `{execute:4,integrate:2,verify:2,tool:4}` → 计划 `effectiveK=min(四项,…)=2`；要 N 路须四项都 ≥N（并受依赖就绪宽度、全局容量等限制）；`effectiveK` 取四项最小值。四子项补 description。
- **`policy` description（字段/枚举不变）**：`maxParallel` 缺省 2；`canary` 缺省 true；多单元（>1 unit 节点）显式 `canary:false` 在计划期被 G2（check 名 `canary`）拒绝 → `plan_invalid`，不是 bug、不要拆成多个单单元 campaign 绕过；正确为 `canary:true` + 最快/最小单元放 u1 作探针，首单元完成并通过轻验收后自动放量其余就绪单元。其余 0015 四字段/默认语义不变。
- **G1 新增计划期冲突拒绝**：显式 `topology∈{dynamicDAG,mapReduce,deterministic}` 且 `coupling∈{producerConsumer,reciprocal}` → `planner.buildPlan` 将冲突说明加入 `errors`，G1 `errors empty` 不过 → 引擎 `plan_invalid`。`detail` 说明该 coupling 会强制 u1→u2→… 串链并覆盖 `dependsOn`、并发 1，与图型语义矛盾；建议 `coupling:"independent"` 或显式 `topology:"serialWorkflow"`（`reciprocal` 配 `"smallCell"`）。`topologyFor` 规则兜底对两 coupling 自动返回串行构型，不误伤自动路径。`errors` 仍按既有 `campaign.errors`/`blockedReason` 拼接输出。

### 11.2 `cluster_control` 描述真值（枚举/行为不变）

- 保留 `cancel 取消（stop 同义）` 原 describe 正则串；补换轮指引：结构性变更/多轮返工应由项目负责人外层 `cancel` 旧单后 `cluster_run {supersedes, residuals}` 开新单（运行中没有 replan/加派/改拓扑工具）。
- `event`/`addEvent`：仅 `campaign.status` 为 `listening` 或 `running` 时接受；向末尾串行追加新 unit（`deps=[lastUnit]`），重置 `verify`/`audit` 验收依赖并重开验收；**是手动追加，不是自动轮询**，自动持续监听仅属 `eventDriven` + `continuous` 任务。其余 action（`pause`/`resume`/`cancel`/`steer`/`pace`/`retry`/`reverify`/`reassign`）参数与既有契约不变；描述中已无不实的 `refine`/分层措辞。

### 11.3 规划提示、节点提示与输出契约（不改 JSON schema）

- `lib/planner.js` `decomposePrompt`：拓扑指南改为七值真值速查（每值 1–2 行，含 serialWorkflow/smallCell 强制链、dynamicDAG 静态不自动迭代、mapReduce 不自动建 reduce、deterministic 只读低不确定默认标签按 `dependsOn`、eventDriven 仅 continuous、禁止输出不存在的 topology/lead/rounds/iterative），补「构型与耦合必须一致」（`dynamicDAG`/`mapReduce`/`deterministic` 不能配 `producerConsumer`/`reciprocal`；自由 fan-out 用 `independent`，确需串联用 `serialWorkflow`/`smallCell`）与「大任务按可独立验收边界拆成少量批次，别把每个文件/应用拆成单单元 campaign」。规划输出 JSON schema 未改。
- 节点 prompt（`nodePrompt`）补 `artifacts` 契约：可省略或 `[]`；如填每项必须为真实产物元数据对象 `{artifactId,workspaceId,path,hash,bytes}`（标识符字母数字开头、仅含字母数字/`_`/`.`/`-`；`path` 用 `/` 分隔的规范化相对路径且无绝对路径/`~`/`..`/反斜杠；`hash` 为 64 位小写 sha256 hex；`bytes` 非负整数）；不要自造 `{type:"file",ref:"...",note:"..."}` 这类 evidence 对象写进 `artifacts`；`artifacts` 非法或不认识结果信封会被 `strictEnvelope` 拒收。
- `lib/artifacts.js` `normalizeEnvelopeArtifacts`：校验错误保留原 `error.message` 字段短语、`error.code`/`error.field`/`error.details`，并追加 `ARTIFACT_CONTRACT_HINT`（`artifacts 可省略或 []；若填写，每项必须为 {artifactId,workspaceId,path,hash,bytes}（真实产物元数据对象：artifactId/workspaceId 为标识符，path 为规范化相对路径，hash 为 64 位小写 sha256 hex，bytes 为非负整数；不要自造 {type,ref,note}）`）；校验规则未放松（仍拒非法/缺字段/伪造结构）。
- `skill/manuals/executor.md`/`verifier.md`：各新增「输出契约」段（仅提示，不改角色职责/结果判定）：`version=1`、`artifacts` 可省略或 `[]`、五字段真实产物元数据、`hash` 为真实 sha256、不要拿 `{type,ref,note}` evidence 冒充 artifact；`actualModel`/`envelope` 等仍按 `strictEnvelope` 校验，缺失/非法会被拒收。工具/手册描述为可发现性提示，不替代 `envelopeGate`/`normalizeEnvelopeArtifacts` 的机械校验。
- `lib/occupancy.js`：在岗提醒文案 `cluster_run/refine 单元或 subagent` → `cluster_run 单元或 subagent`（仅文案，提醒语义/阈值/长度不变；无 `refine` 工具）。

### 11.4 W66 验证口径

- `tests/tools.test.js` 增描述真值断言；`tests/planner.test.js` 增七值/decomposePrompt/G2 多单元 `canary:false`/G1 冲突与兼容断言；`tests/artifacts.test.js` 增错误保留原短语并含契约提示；`tests/manuals-contract.test.js` 新增；`tests/occupancy.test.js`/`project-owner-occupancy.test.js` 同步文案。全量 `bash dsh-plugin/scripts/gate.sh --quick` 全绿：**1572 tests / 82 suites / 1572 pass / 0 fail**；仅本地自动化，未跑真实 DSH 实例端到端。W66 全部改动未提交、未 push；`lib/client.js` 未改。

## 12. W67/W68 补充（2026-12-17，0021）：cluster_run 可选字段与回执文案；不新增工具

- **W67 `cluster_run` 顶层可选 `maxFixRounds`**（与 `verify/verifyPrompt/topology` 同级，**不是** `args.plan`）：`type:"integer", enum:[0,1,2,3]`（DSH schema 不支持 min/max，用 enum 限定整数子集；planner 仍对越界/非整数/字符串/`null` fail-closed）。`execute` 仅当 `args.maxFixRounds !== undefined` 时写入 `request.plan.maxFixRounds`，不补默认；缺字段由 `buildPlan` 决定：独立验收计划（`verify:true` 或非空 `verifyPrompt`）未给→1；其它（`verify:false`/未表态/无独立验收）未给→0；非独立计划显式 `>0` → `plan_invalid` 并提示改 `verify:true`/`verifyPrompt` 或设 0；非整数/负数/>3/字符串/`null` → `plan_invalid` 点名 `plan.maxFixRounds`；非布尔 `verify`（`undefined`/`null` 以外）→ `plan_invalid` 点名 `plan.verify`。`cluster_control` 等其余工具参数不变（无运行中修改 `maxFixRounds` 的参数）。
- **W68 `cluster_run` `units[]` 可选 `role`/`teamSize`**：`role` 加在 units item properties（`type:"string", enum:["lead"]`）；`teamSize`（`type:"integer", enum:[1,2,3,4,5,6,7,8]`）。schema 层仅发现性提示；归一规则在 `lib/planner.js normalizeUnitSpecs`：只有 `role` 省略才是普通叶子；显式 `null`/其它值/非 `"lead"` 一律 `plan_invalid`（`uN: role 只允许字符串 "lead"…`）；`role:"lead"` 必须给 1..8 整数 `teamSize`（`uN: role="lead" 必须显式给整数 teamSize（1..8），实际 …`）；普通 unit 带非空/非 `null` 的 `teamSize` → `plan_invalid`（`uN: 普通叶子单元不能带 teamSize…`）。规划通过后 `campaign.units[]` 每项带 `role`（`"lead"`/`null`）与 `teamSize`（整数/`null`）；lead 的 unit 节点 `teamRole:"lead"`、`teamSize:N`；普通节点 `teamRole:null`、`teamSize:null`；lead 仍为 1 个 unit / 1 个真实分母，可作 u1 canary；成员不建 unit/node。
- **W68 计划期容量门**：`maxTeamSize = max(lead.teamSize)`；`effectiveK(capacity)=min(execute,integrate,verify,tool)`；若 `effectiveK < 1+maxTeamSize` → `plan_invalid`，错误文案形如「受管 lead 容量不足：最大 teamSize=…，需要 1+teamSize=… 个槽位，当前 effectiveK=…；请把 capacity 四项…都调到至少…，或减小 teamSize」。不新增容量参数。
- **`renderCampaign` 文案（追加，不改旧行）**：① W67：`fixRoundSummary.maxFixRounds>0 || usedRounds>0` 时追加 `自动修复轮次：used/max（状态[ · 进行中第 N 轮][ · 重开单元 u1,…][ · 修复轮次已耗尽（需人工 retry/reverify/cancel）]）`；状态标签 `fixing→修复中 / verifying→复验中 / passed→已通过 / rejected→本轮被拒 / exhausted→已耗尽 / idle→未开启`；缺 `fixRoundSummary` 时由 `fixRounds/maxFixRounds` 局部计算兜底。② W68：节点 `teamRole==="lead"` 或带 `team` 时追加 `    ↳ 受管团队：lead=true · 容量名额 members/teamSize · 状态 …[ · 结果 …][ · 违规 N]`、成员行（前 8 个，`subagentId(activity/governance[,Ntok])`，超出 ` …+K`）、用量行 `团队 X tok（lead Y + 成员 Z）`（按 input+output 计）、被拒行（前 3 个）与违规行（前 3 个，截 300 字）。普通旧节点文案不变。
- **`cluster_manual` `save` 的 `role` enum** 增 `"lead"`（受管 lead 单元手册）；`show/list/attach/delete` 参数不变。无新增注册工具（不新增 `cluster_team` 等）；`subagent` 是宿主原生工具，仅对受管 lead 节点放开；`subagent_fork/workflow/cluster_*` 仍禁。
- `cluster_run` description 同步 W67 自动修复轮次、W68 受管 lead 与项目负责人多任务并行（同工作区不同目标可并行，`supersedes+residuals` 仅同目标换轮；仅无 `supersedes` 且 objective 归一化与活动单相同才 409 `projectOwner_thrash`）；`units[].role/teamSize` 的 item description 注明 1..8、整组占 `1+teamSize`、仅 lead 可带。
- **第二轮红队最终口径（2026-12-18）**：① **P1-3**：`cluster_run` 的 `units[] role:"lead"` 只能用 `session` 执行体；显式 `nodeMode` 仍只有 `session|subagent`，但受管 lead 下 `policy.nodeMode/plan.nodeMode/unit.nodeMode` 为 `subagent`（或任一非 `session` 值）由 planner 判 `plan_invalid` 并点名字段与处方（改 `session` 或去掉 `role:"lead"`）；普通节点仍可用 `subagent`。`tools.js` 的 schema/描述已注明，runner 另有 `lead_requires_session` 运行期闸（见 `runner-v3.md §10`）。② **P2-5**：`cluster_run` description 与回执的 `projectOwner_thrash` 处方明确：`supersedes` 必须指向**同工作区、存在、活动/非终态**的旧 campaign 且 `residuals` 非空；伪造 id、已完成/已取消旧单、跨工作区 id 或不给 residuals 仍 409 `projectOwner_thrash`；无 `supersedes` 的不同目标并行放行。③ **P0-1**：工具注册名与 `GOVERNANCE` 常量表驱动一致（21 个 `cluster_*`，含 `cluster_report_ack`/动态 accept/reject），受管 lead 不可调用任何治理工具（见 `runner-v3.md §10`）；新增治理工具必须同步 `node-surface.js` 否则 `tests/redteam2-core.test.js` 红灯。

## W69–W71 补充（2026-12-18）：新增/扩展工具参数与回执（W69 不改工具）

- **W70-1 新工具 `cluster_report_soft_ack`**（项目负责人口语软回执留痕，不是强回执）：参数 `{campaignId: string 必填, reportId?: string（省略自动定位该 campaign 最新一条 `ackState:"unacked"` 的 P0 汇报）, quoteSummary: string 必填≤300}`；仅本 campaign 登记的项目负责人会话（`exec.agent` 会话等于 `campaign.supervisor.sessionId`）可调用，否则 403 `projectOwner_only`；无未签 P0 → 409 `no_unacked_p0_report`；campaign 不存在 404 `campaign_not_found`。返回 `{ok:true,text,campaignId,reportId,verifiedHumanAck:false,ackVia:"chairman_chat",reportedByAgentId,recordedAt,quoteSummary,dutySoftAcked,ackState:"unacked"}`；只写 `report.softAck`/`softAckAt` 与 duty `softAck*`、账本 `campaign.report.chairman_chat`，**不改 `ackState`/不写 acked/closed/不降 `p0.unacked` 未签指标与筛选/不授权审批验收续额/不伪造 messageId**。强回执工具 `cluster_report_ack` 不变（只认真实 user 消息含 reportId）；面板 `POST /api/reports/ack` 为已验证人类强回执入口。
- **W70-2 只读建议**：`cluster_list`、`cluster_status`、`cluster_observe` 输出追加 `archiveSuggestions[]`（`engine.archiveSuggestions()`：未归档、无 blocker、最后活动距今 ≥24h 的 blocked/paused/终态，最多 8 条，项 `{campaignId,title,status,lastActivityAt,reason}`）并附文本建议；**不新增任何归档/放弃/解档写工具**，`cluster_control` 参数/枚举不变（对归档 campaign 的 pause/resume 等由引擎拒绝 409 `campaign_archived`；`cluster_status` 对归档 campaign 返回失败 `campaign_archived`，映射 HTTP 410）。
- **W70-3 只读预算展示**：`cluster_status` 文本追加 `预算：status · tokens spent/limit（unknown N 笔 · 收据覆盖 status） · active Xs/Ys · 来源 source · 触发 dims@time`（旧快照 `预算：未启用（旧快照不追溯；budget_not_enabled）`）；`cluster_list` 行带预算标记；`cluster_observe`/工具回执用 `budgetSummary` 字段。**W70-3 当时无预算调整工具**；W87 起新增本项目负责人专用 `cluster_budget`（见文末 W87 补充），`/api/campaign/budget/adjust` 仍仅人类 REST（调墙钟/复核）。
- **W71（已合 main：核心 `c1232f7`、收尾 `7908b8a`；最终 `62eb2cb`）**：`cluster_run` 顶层新增可选 `preset`（`batch|dag|serial|continuous`，预设目录 v1）与 `budget`（最终语义：`freezeBudget` 严格校验并冻结到 `campaign.budget`；`plan.budget` 仅为冻结后的独立审计快照写入 plan revision，运行期 `frozenAt` 不污染；预算分档/收据/latch 以 W70-3 为准）；`defaultsVersion` 不在工具 schema 入参中，由 `execute` 给每个新计划内部盖 `plan.defaultsVersion="2026-12-18.1"`；`CLUSTER_RUN_FIELDS`（runtime-info 单源）含 `preset`、`budget`；`POLICY_FIELDS` 不变，`concurrency` 保留接受但 deprecated no-op。新计划缺省 `capacity` 4/4/4/4、`maxParallel` 4、`canary` true（旧请求 legacy 4/2/2/4、2）。`cluster_run` 回执追加 `preset`、`defaultsVersion`、`canary`、`maxFixRounds`（整数否则 0）、`maxFixRoundsSource`；`renderCampaign`/`cluster_status` 追加 `预设：id@vN · 应用：…`、`默认值：defaultsVersion …（新默认：capacity 4/4/4/4 · maxParallel 4 · canary true）`、`首单元探针：启用/不适用（requested=… · effective=false · reason=single_unit|disabled_by_policy）/旧快照语义`、`独立验收 + maxFixRounds 来源：…`（`max=0` 也显示，`verify:false`/无独立验收醒目标注「未独立验收 / 不自动修复」）；`cluster_capacity` `get` 输出追加 `runtime:{version,defaultsVersion,skillVersion,capabilities{topologies,presets,clusterRunFields,policyFields,deprecatedPolicyFields,planSchemaVersion,skillVersion},skill:{status,installedVersion}}` 且文本追加 `运行时：v… · defaultsVersion … · skill v…（status） · 预设 v1`（`set` 不变）。`cluster_run` 描述改为先预设后 topology、新默认 effectiveK=4、四预设语义与 `preset_conflict`/`preset_invalid` fail-closed；面板对预设/canary/maxFixRoundsSource 的显示依赖投影带对应 plan 字段，缺字段整行省略（渐进隐藏）；本机安装 SKILL 仍 v9，`cluster_capacity get.runtime.skill.status` 预期 `stale`，重装后 `current`。

## 第三轮补充（2026-12-18，最终 main `8161a33`）：验收/完成状态投影与工具展示

- **验收/完成状态只读投影**（`c69f1b6`/`6370bfc`）：`acceptance` 追加 `verificationMode/independent/verifyPending/verifyPendingIds`；`cluster_status`/`cluster_observe` 等状态渲染显示 `deliveryGate` 摘要并追加验收行 `独立验收：已通过` / `独立验收：否（lead 显式 verify:false，监工自行验收）` / `独立验收：未声明（待验收）` / `不可交付（code）`。`lead-self` 永不呈现为独立通过。
- **工具入口边界**：无新增工具、无交付/验收写参数；`cluster_control` 无 archive/abandon/unarchive 或 budget adjust 动作；`cluster_report_soft_ack` 仍只记软态（`verifiedHumanAck:false`），不改变 P0 ackState、不授权验收/续额。
- **W70 投影补齐**（`9ddddee`）：`/api/campaign` 详情、节点 `nodeView`、`/api/state.duty` 的派生/闭环字段仅供展示与诊断；`plan.preset/canary/maxFixRoundsSource` 在工具/面板的显示仍取决于投影是否携带 `plan` 字段（渐进隐藏）。

## W80 补充（2026-12-19）：停机项目负责人工具门

- 无新工具/参数。**所有**由本插件注册的工具（`cluster_*` 与 `cluster_workspace_*`，含只读/`cluster_projectOwner_list`）统一经 `withClusterStanddownGate` 外层包装：caller 项目负责人处于 standdown → 参数校验/业务 handler 之前即 `{ok:false,status:409,code:"projectOwner_stood_down",error,text,errors,fixHints}`（不改变成功 schema）。只读工具也暂不可用（deny-by-default）；新增工具自动被包装覆盖。
- 纵深：engine 方法 `deliverCampaigns`/`ackChallenge`/`answerQuestion`/`approve`/`addConstraints`/`setCapacity`/`recordReportSoftAck` 对显式 `actor`/`agentId` 同源拒绝（409 `projectOwner_stood_down`）；不替代全工具包装。非工具入口（面板、slash 命令、内部系统调用）不是模型工具，静态审阅仅两注册工厂。
- `cluster_projectOwner_list`（及 `/api/projectOwners`）的 primary/temp 项新增读时投影 `stoodDown:boolean` 与 `standdown` 对象（含 `at/reason/by/epoch`、`schedulePause`、`hostSchedulesRemainActive`、`activeHostScheduleIds` 等证据摘要；这是给能查看该工具的非停机调用者/面板的读投影，不是停机项目负责人自己的逃生通道）。普通 agent 不能靠工具解除项目负责人停机（只有该项目负责人原生会话的恢复短令）。

## W81 补充（2026-12-20）：受管 lead 点对点通讯、项目负责人只读收件箱与报告入箱

- **工具面与边界**：W81-B 新增 `cluster_peers` / `cluster_peer_send` / `cluster_peer_inbox` 三个 `cluster_*` 工具。`createClusterTools` 既有 22 个 + `createPeerTools` 3 个 = 当前 25 个注册的 `cluster_*`（另有独立挂载的 2 个 `cluster_workspace_*`，不在这 25 个内）。**`cluster_run` 的 schema、orchestration、自动派活均未改**；W81 不新增外部编排、自动派活、登记名单或合并视图工具。三者均经 W80 `withClusterStanddownGate`（停机项目负责人先得 409 `projectOwner_stood_down`）；`node-surface.js` 把三者归 `peerComm`：仅受管 active lead（`LEAD_ALLOWED_TOOLS`）放行 `cluster_peers`/`cluster_peer_send`，`cluster_peer_inbox` 对节点永不放行；普通节点、成员、原生子代理三者全禁。
- **`cluster_peers`（无参数，只读）**：空对象 schema（`additionalProperties:false`，多余字段 400 `peer_invalid_args`）。调用者身份仅取宿主 `exec.agent` 的会话 id（不可自填），须精确命中本工作区一名 active 受管 lead，否则 401 `peer_no_caller` / 403 `peer_not_lead` / 409 `peer_identity_ambiguous`。active 每次实时派生（不建第二名单、不缓存）：campaign 为 `running|listening` 且未归档，node `teamRole:"lead"`、`status:"running"` 且有合法 `sessionId`；同工作区可见。返回 `{ok,workspaceId,self,peers[],count,text}`；`self`/`peers[]` 仅白名单 `{leadId,title,role:"lead",teamSize,status:"running",campaignId,nodeId}`（`leadId=campaignId:nodeId`，`peers` 排除自己，按 campaignId/nodeId 排序），**不返回 sessionId**；跨工作区不可见。
- **`cluster_peer_send`（窄权限点对点）**：参数 `{toLeadId:string 必填, kind:"ask"|"handoff"|"receipt"|"notice" 必填, text:string 必填, taskRef?:string, needsReply?:boolean 默认 false, replyBy?:string, idempotencyKey?:string}`，`additionalProperties:false`（`sessionId`/`from`/`to` 等多余字段 400）。`toLeadId` 非空 ≤300 且无空白；`text` trim 后非空且 ≤2000；`taskRef` trim 单行 ≤200；`replyBy` ≤64；`idempotencyKey` ≤128；`needsReply` 必须布尔。目标按同工作区 active 目录解析，不接受任意 sessionId。错误：参数 400 `peer_invalid_args`、自发 403 `peer_self_send`、目标已不在 active 目录 404 `peer_target_unavailable`、跨区/不可证同区 403 `peer_cross_workspace`、内容扫描命中 400 `peer_payload_rejected`、journal 不可用 503 `peer_journal_unavailable`、超限 429 `peer_rate_limited`（带 `retryAfterMs`）、投递失败 502 `peer_delivery_failed`、内部 500 `peer_internal_error`。先过写就绪闸门 `engine.ensureWritable`：quarantine/只读实例 423 `read_only_instance`，未就绪 503 `instance_not_ready`；此时**当次不写 journal、不投递**。
  - **允许内容**：只承载只读核对、取参、受控取证/复现请求与回执的协调信封；禁止 exploit/原始发包、跨库写、发布/停机、改规则、授权代签、对外承诺、密钥/完整日志。`peer_payload_rejected` 只是有限规则扫描，不宣称语义完备；成功发送不扩权，不能替代人类审批/验收/续额。发出文本带 agent-peer 头（明确非人类委托人/非人类指令/非授权）并围栏。
  - **来源与投递**：以 `engine.steerSession(target.sessionId,{id:"plugin-peer-send:"+commId, source:{kind:"plugin-peer-send", messageId:commId, fromLeadId, fromSessionId, fromCampaignId}})` 送达；`messages.js` 的 `classifyMessageSource` 视为 `plugin:true/trusted:true/human:false/forged:false`（`trusted` 仅为宿主注入白名单的识别，不是授权）。仅 target 明确 `delivered===true` 才回 `{ok:true,delivered:true,commId,seq,deliveryState:"delivered",toLeadId,duplicate:false,text}`；失败记终态并回 502，不伪造送达。幂等按 `from.leadId`+幂等键 sha256 去重：只落 `idempotencyKeyHash`，**不存幂等键原文**；重放返回原结果并标 `duplicate:true`，不重复投递。
  - **限流/留痕**：同一发送会话 10 分钟最多 20 条（含 pending/failed），超限 429。每次发送写实例目录下 `comm-journal.jsonl`（见 `state-files.md` W81）：先写 `pending`、再追加同 id 的 `delivered|failed` 终态；不写 ledger/campaign、不改 campaign 状态，不直接 steer 其他节点或项目负责人，也不唤醒项目负责人。
- **`cluster_peer_inbox`（项目负责人只读收件箱）**：参数 `{sinceSeq?:整数≥0 默认 0, limit?:整数 1..50 默认 20, kind?:ask|handoff|receipt|notice, status?:pending|delivered|failed}`，`additionalProperties:false`；`sinceSeq`/`limit` 不合法**不 clamp**，400 `peer_invalid_args`。实现仅按「调用会话 id ∈ 记录 `cc`」过滤（`cc` 为发送方、接收方各自项目负责人的 `supervisorSessionId` 去重；缺失不猜 primary）：正常只有被抄送的项目负责人会话能读到，普通 lead 不因工具名获得项目负责人收件箱；服务端无额外角色断言，非 CC 调用者得空列表。返回 `{ok:true,entries,count,limit,sinceSeq,nextSeq,hasMore,oldestSeq,latestSeq,text}`，按 seq 升序；`entries[]` 白名单 `{commId,seq,at,workspaceId,kind,text(≤2000),taskRef,needsReply,replyBy,from:{leadId,campaignId,nodeId},to:{...},deliveryState,error}`，**不含 cc 数组或任何 sessionId**。`nextSeq` 取本页最后一条 seq（空则回显 sinceSeq）；`hasMore` 示过滤后还有更多；`oldestSeq/latestSeq` 为全部 CC 匹配记录的边界。缺调用者 401、journal 不可用 503。只读，不写 journal/ledger/campaign。
- **`cluster_status` 新增可选 `reports`**：`args.reports` 省略或 `null` 时输出**没有** `reports` 数组（保留原默认最近汇报摘要预览）；非 `undefined|null` 且非整数 → 422 `invalid_argument`（`reports 必须是 1..50 的整数`）；任意整数夹到 `1..50`（0/负数→1，>50→50）。传参时 `reports` 为 `campaign.reports.slice(-N).reverse()` 的最多 N 条**倒序**白名单摘要 `{id,kind,at,deliveryState,text}`（缺省 `deliveryState:"missing"`；不返回 `ackNonce`/`messageId`/ack 字段等）。无论是否传 `reports`，`cluster_status` 结果都返回 `reportCounts:{total,delivered,inbox,pending,failed,suppressed,other}`（缺失/空/`pending`/`retrying` 计 pending，非对象计 other，`inbox` 单列）；文本汇总行含 `已送达/inbox/待投递/失败/已抑制[ /其他]`。
- **报告入箱**：`engine.report` 的 `route:"inbox"` 仅对 `kind==="digest"` 且 `requiresAck!==true` 生效，终态 `deliveryState:"inbox"`、`deliveryError:null`；不建 ReportDelivery、不入队、不 steer。P0/decision/requiresAck 误传 route 仍走原 push，停机/只读对非 inbox 的语义不变。五类定期 digest 内部走 inbox（预算 80% 警示、`nudgeStaleProjectOwner`、运行进度摘要、无进展 digest、排队超时 digest）；预算触顶、开工、派活、完成、验收等仍原 push。详见 `state-files.md` / `ledger-events.md` W81。

## W87 补充（2026-12-21）：token 软预算与 `cluster_budget`

- **新工具 `cluster_budget`（仅本项目负责人；工具总数 23）**：参数 `{campaignId: string 必填, action: "set"|"clear"|"resume"|"cancel" 必填, maxTotalTokens?: 正整数|null, reason: string 必填 1..500}`，`additionalProperties:false`。`set` 必须传正整数 `maxTotalTokens`（绝对新值：设置/提高/调低 token 软上限）；`clear` 可省略或传 `null`（取消 token 软预算，保留 `maxWallMs` 硬墙）；`resume`/`cancel` 不接受 `maxTotalTokens`（422 `budget_invalid`）。任何动作传 `maxWallMs` → 403 `budget_wall_requires_human`；agent 永远不能改墙钟。
- **权限**：仅本 campaign 登记的本项目负责人（`campaign.supervisor.sessionId` 精确等于 `exec.agent` 会话，principalId `agent:<sessionId>`）可调用；普通执行节点、无关 agent、未登记监工 403 `projectOwner_only`。节点面 `GOVERNANCE` 包含 `cluster_budget`，但普通节点/受管成员/lead 的 surface 均裁掉；项目负责人/监工入口仍由工具内身份校验；`/api/control` 不新增 budget action。
- **语义与回执**：返回 `{ok:true,text,campaignId,action,kind,revision,status,actorKind,principalId,reason,unblocked,budget:budgetSummary,before?,after?,cancelImpact?}`（`cancel` 等价 `cluster_control cancel`，附 `cancelImpact` 与取消后状态）。`set/clear` 无需人类签字，写 `campaign.budget.extended|lowered|cleared`（`actorKind:"agent"`, `principalId:"agent:<sessionId>"`, `actorSessionId`, before/after/spent/reason/revision）；`resume` 只对历史 `blocked(budget_exceeded)` 且墙钟未硬越线，写 `campaign.budget.resumed`，仅解除该预算阻断并重新调度 pending（不重试 failed、不重启被打断 attempt、不清 pause/其他 block/P0），非预算阻断 409 `not_budget_blocked`、墙钟硬阻断 409 `wall_budget_hard`、终态/归档沿用既有 409；`cancel` 必填 reason，写取消事件与影响快照，不自动续跑。重新调高/取消 token 后仅重置 token soft/warning 基线，不清墙钟硬 latch。
- **只读预算文案**：`cluster_status`/渲染的预算行区分实时累计毛耗（含 cacheRead；`uncachedInput+cacheRead+cacheWrite+output`）与触顶/超限时点快照；token 超限显示 `soft_exceeded`/「软超预算·继续中」（不阻断、不等待人类），墙钟硬阻断显示 `blocked(budget_exceeded)` awaiting_human/P0；历史 token-only blocked 显示 `legacy_blocked` 并提示本项目负责人 resume/set/clear。`cluster_budget` 本身返回 `budgetSummary` 新投影。
