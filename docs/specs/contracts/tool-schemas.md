# 工具与命令 Schema 契约（现行实现）

> **已退出公开面（0044 §2.3，2026-12-22；待实现验证）**：人类委托人已授权破坏性收敛。Agent 的 `cluster_*` 公开工具面只剩 `cluster_task`、`cluster_team`、`cluster_peers`、`cluster_peer_send`；唯一契约是 [tool-schemas-v4.md](tool-schemas-v4.md)。**本文下面的旧 `cluster_*` 清单、19 个工具 schema 和 `/cluster` 命令已被取代**，只在删除前作为旧实现基线/迁移对照保留，不得再被 SKILL、提示词、回执或验收引用。当前代码尚未完成删除，本注记不代表已上线。

> 基线：2026-12-16 工作树（0013 项目负责人运营模型 P0）。实现：`dsh-plugin/lib/tools.js`（2448 行）、`lib/command.js`（360 行）；W19 遗留的行号引用可能与当前文件有偏移，以代码为准。
> 19 个 `cluster_*` 工具（另有 3 个 `cluster_workspace_*` 由 `lib/workspace-tools.js` 挂载）+ 1 个 `/cluster` 命令。所有工具 `parameters.type="object"`、`additionalProperties:false`，宿主按 DSH 契约调用 `execute(args, exec)`；`exec.agent` 是唯一身份来源（`lib/index.js` 注册处）。


> 同目录的 `tool-schemas-v3.md` 是 v3 实施期冻结稿；若与本文件冲突，以本文件（W19 起；行号以代码为准）为准。

## 0. 通用约定

- **身份**：`makeIdentityResolver`（`tools.js:135`）默认只认 `exec.agent` → `actorFromTool`；`createClusterTools({resolveActor})` 可注入已验证人类（面板用），缺省不注入。需要人类身份的动作（`cluster_approve`、`cluster_answer`、`cluster_export`、`cluster_manual save/delete`）失败即 **fail-closed**：401 `missing_agent_identity` 或 403 `human_grant_required`，**不退回 legacy 人类桥**。
- **输出**：`output.schema` 至少含 `text`（字符串，人类可读摘要）；多数同时回 `ok/code/status`，便于宿主 UI 折叠。失败也走 `{ok:false, text, code, status}`，不抛裸异常。
- **写路径**：工具只调 engine 的公开方法，不直接写 `state.json`/账本；目录/账本契约见 `state-files.md`。
- **未知动作/参数**：显式 `422 invalid_action` / `invalid_*`，不猜默认值（fail-closed）。
- **禁止**：agent 不得代签人类决定（审批/回答 approve/导出/手册写）；工具侧写死拒绝，并在 `text` 里给出面板路径。

工具清单（注册顺序 / `createClusterTools` 返回顺序，共 19 个）：`cluster_run`、`cluster_manual`、`cluster_constrain`、`cluster_observe`、`cluster_list`、`cluster_status`、`cluster_control`、`cluster_approve`、`cluster_answer`、`cluster_export`、`cluster_models`、`cluster_attach`、`cluster_ack`、`cluster_deliver`、`cluster_accept`、`cluster_reject`、`cluster_projectOwner_ensure`、`cluster_projectOwner_list`、`cluster_projectOwner_route`。

> 后 7 个（`cluster_ack` 起）是 0013 新增的项目负责人侧工具；全部 `additionalProperties:false`，参数缺失/非法一律显式 4xx，不猜默认值。engine 侧方法均已接线（`ackChallenge`/`deliverCampaigns`/`acceptDelivery`/`rejectDelivery`/`projectOwnerEnsure`/`projectOwnerList`/`projectOwnerRoute`，见 §19.1 与 `tests/e2e-duty.test.js`、`tests/tools.test.js`）；`cluster_ack` 只用于人类委托人裁决回执，**不是 duty ack**。

## 1. `cluster_run` — 启动 campaign

**必填**：`objective`（string）。
执行节点会话显式传 `workspacePath`/`workspaceId` → 403 `execution_agent_no_cross_workspace`（工作区选择只属监工会话/人类入口，`tools.js:616-635`）。

| 参数 | 类型 | 默认/说明 |
| --- | --- | --- |
| `objective` | string | 目标自然语言，拆解依据 |
| `workspacePath` | string | 绝对路径；缺省用当前会话工作区 |
| `workspaceId` | string | 已注册工作区 id（面板/监工会话） |
| `risk` | enum `r0..r3` | 缺省 r1；r2/r3 需人类审批 |
| `writeMode` | enum `readOnly\|partitioned\|shared` | 缺省 readOnly |
| `coupling` | enum `independent\|producerConsumer\|reciprocal` | 单元耦合 |
| `uncertainty` | enum `low\|high` | 不确定性 |
| `units` | array | 跳过自动拆解；item 必填 `title`,`prompt`，可选 `writeScope`(string/array)、`dependsOn`(string/array)、`risk`、`reversible`(bool)、`capabilities[]` |
| `verifyPrompt` | string | 自定义独立验收标准；给了就视为 lead 要独立验收 |
| `verify` | boolean | 由 lead 决定是否独立验收：`true` 建验收节点；`false` 监工自行验收（`verification.mode="lead-self"`，按完成+证据收口）；不传=不建节点，任务停在「待验收」 |
| `integrate` | string \| object | 集成阶段要求（`{title?,prompt}`）；**只有显式给出才建集成节点**，不再按单元数/拓扑自动加 |
| `topology` | enum `deterministic\|single\|serialWorkflow\|mapReduce\|dynamicDAG\|smallCell\|eventDriven` | lead 判断的构型；给了就按 agent 决策校验采用，不传才用规则兜底 |
| `model` | string \| `{provider,model}` | campaign 默认模型偏好；单元 `model` 优先；必须在本机目录且角色允许，否则计划期拒绝 |
| `autonomy` | enum `auto\|guided\|strict` | 缺省 auto：确定后自决策推进；r3 不可逆延后等人类；strict 每个 r2/r3 都等 |
| `constraints` | string[] | 启动时已知软约束；运行中可 `cluster_constrain` 追加 |
| `capacity` | object | `{execute,integrate,verify,tool}` 均为 integer；`Σ ≤ effectiveK` |
| `stage` | enum `S0..S4` | 默认 S1（只读）；写任务显式 S2+ |
| `manuals` | string[] | 手册 id；缺省按角色自动分发 |
| `nodeMode` | enum `session\|subagent` | 执行体；**缺省 `session`（独立会话）**。要子代理必须显式传（等价 `policy.nodeMode`；两者都给时顶层优先）。子代理派发失败 **fail-closed**、`fixHints` 指路重试/改 `nodeMode`，**不自动回退会话模式**；未知值计划期拒绝（`invalid_mode`） |
| `policy` | object | `maxParallel`(int，缺省 2)、`canary`(bool，缺省 true)、`retryLimit`(int)、`nodeMode`(`session\|subagent`，缺省 session)、`timeoutMs`(int，节点单次执行超时)、`allowCreateWorkspace`(bool，缺省 false)、`autonomy`、`noProgressMs`(int，缺省 10 分钟)、`reportIntervalMs`(int，缺省 10 分钟)；**2026-12-17（0015 B2）补执行期四字段**：`modelPolicy`(`balanced\|quality-first\|cost-first`，缺省 balanced)、`verifierIndependentFamily`(bool，缺省 true)、`attention`(`dashboard\|digest\|decision\|p0`，缺省 dashboard)、`stallLimit`(integer 1..10，缺省 2；schema 不写 min/max)。`cluster_run` 成功回执另可带瞬态 `advisories[]`（`verify_unspecified`/`parallel_clamped` 纯提示，不进账本）与容量事实行 `capacityLine`，详见 `tool-schemas-v3.md` §1 |

**节点生成口径（W37）**：集成/验收/审计都由 lead 决定，不替 lead 表态。
- `integrate` 节点：仅 `plan.integrate` 显式给出要求时生成。
- `verify` 节点：仅 `plan.verify === true` 或非空 `verifyPrompt` 时生成。
- `plan.verify === false`：不生成验收节点，`campaign.verification = { mode:"lead-self", decidedBy:"lead" }`；收口按「单元完成 + 生产者会话结束 + 证据齐全」，不伪造 `unit.verified`。
- 不传 `plan.verify`：`mode="unspecified"`，不生成验收节点；收口 `blockedReason` 明确写「待验收：…补 plan.verify=true/verifyPrompt，或显式 plan.verify=false」。
- `audit` 节点：只在验收节点存在且 `attention=decision` 或风险 r2/r3 时生成。

**执行体（W47）**：`nodeMode` 只支持整批选择，plan 期写进每个节点的 `sessionMode`；单元级覆盖（`units[].nodeMode`）尚未开放，归 `proposed/0004`。子代理失败的结构化原因（`code/reason/fixHints`）进节点 `error` 与 `node.failed.payload.cause`，engine 按 `policy.retryLimit` 重试、超限停批，不自动回退会话模式。

**超时**：节点单次执行超时取 `node.timeoutMs > policy.timeoutMs > policy.nodeTimeoutMs`；契约层 `nodeTimeoutMs` 缺省 0 表示不限，但插件配置 `nodeTimeoutMs` 缺省 20 分钟、`startCampaign` 会把它注入 `policy.timeoutMs`，**真机缺省因此是单节点 20 分钟**。

**canary**：`policy.canary=true` 且单元数 > 1 时，首单元的结构化结果必须**显式 `pass:true`** 才放行其余单元；缺 `pass` 字段一律按不通过（`structured.pass 未显式为 true`），派活时须提前告知执行节点。

输出 schema：`required ["ok","campaignId","status"]`，另 `code/errors[]/summary`。
失败码：`execution_agent_no_cross_workspace`(403)、`workspace_unresolved`(422，`tools.js:658`)、`write_mode_required`(422，engine)、`invalid_plan`/`invalid_unit`(422)。

## 1.1 `cluster_attach` — 纳管已存在的原生会话（W41）

**必填**：`sessionId`（string）、`objective`（string，≤500 字）、`risk`（`r0..r3`）、`writeMode`（`readOnly|partitioned|shared`）、`stage`（`S0..S4`）。**risk/writeMode/stage 没有默认值，缺失即 400 fail-closed。**

| 参数 | 类型 | 默认/说明 |
| --- | --- | --- |
| `sessionId` | string | 宿主已存在会话（原生 `sessionController.create` 或 subagent） |
| `objective` | string | 成为 campaign 的 title/objective |
| `risk` / `writeMode` / `stage` | enum | 语义声明；插件不从名字/历史推断 |
| `acceptance` | object | `units`(1..64，缺省 1)、`independentUnits`(缺省=units，≤units)、`criteria`(≤20 条×≤500 字)、`verify`(bool，缺省 false)；attach 不验收，仅记录声明 |
| `mode` | enum `attach\|evidence` | 缺省 `attach`；`evidence` 只追认已结束会话，节点直接 completed、`acceptance:"none"` |
| `labels` | object | ≤16 个键，键名 ≤40 字，值 string |

- 成功回 `{ok:true, campaignId, nodeId, mode, governedFrom, warnings[], campaign?}`；`warnings` 可含 `already_attached`、`attached_unverified`（宿主会话存在性无法验证）。
- 失败不抛异常：`{ok:false, code, status, error, reason, fixHints[]}`；code 与 `rest-api.md` §5.9 同一张表。
- 幂等键是 `sessionId`：同一会话已纳管 → `ok:true` + `warnings:["already_attached"]`，不新建、不重复记账/容量。
- 同一进程内对同一 `sessionId` 的并发 attach 串行处理：先到的请求落盘后，后到的请求重新查幂等键并返回 `already_attached`，不会各建一个 campaign。
- 不可逆声明（risk r2/r3 或 stage S3/S4）在 `mode=attach` 且宿主报告会话已开始动作时 → 422 `attach_unsupported_mode`，fixHints 指路 `cluster_run`；`mode=evidence` 只追认已结束会话，宿主明确报告仍在运行时 → 400 `invalid_mode`（无法探测时允许并带 `attached_unverified`）。
- 账本：`campaign.created` → `node.adopted` → `campaign.adopted`；命中影子（`observedSubagents[]`）时升级为受治理节点并写 `campaign.subagent.adopted`。
- agent 只能纳管自己的会话、自己 root 下的宿主子代理或自己 campaign 观测到的影子；人类 actor 不受 `not_owner` 限制。

## 2. `cluster_manual` — 手册查询/下发/写删

**必填**：`action` ∈ `list | show | attach | save | delete`（`list` 缺省）。

| 参数 | 说明 |
| --- | --- |
| `id` | `show` 用手册 id |
| `ids` | `attach` 用 id 数组 |
| `campaignId` | `attach` 必填（否则 400 `invalid_request`） |
| `role` | `save` 用角色：`executor / verifier / integrator / cell-leader / auditor / planner` |
| `version` | 新版本号（`save`）；不覆盖既有版本用新号 |
| `body` | 手册 Markdown 正文（`save`） |

- `save`/`delete` 只允许 verified human（403 `human_grant_required`）；内置手册不可删（422）；需要确认时 409（`needsConfirm`，再传 `confirm:true`）。
- `attach` 把手册 hash 写进节点（`manualIds/manualHash`），账本记 `manual.attached`。
- 失败码：`invalid_request`(400)、`manual_not_found`(404)、`manuals_unavailable`(503)。

## 3. `cluster_constrain` — 运行中追加/替换/撤回约束

**必填**：`id`（campaign）。

| 参数 | 说明 |
| --- | --- |
| `action` | `add \| supersede \| withdraw` |
| `constraint` | string 或结构化对象（`{id,text,rule,blocking,scope,timing,enforcement?,validation?}`） |
| `targetId` | `supersede`/`withdraw` 要作用的约束 id（`ct_…`） |
| `baseRevision` | 乐观并发 revision（`cr_…`）；v3 写操作必填，否则 422 |
| `expectedActiveHash` | 可选 sha256，锁定期望的 active 集 |
| `operations` | 高级：一次 ≤50 个 `{action,targetId,constraint,baseRevision,expectedActiveHash}` |
| `constraints` | 旧入口：string[] |
| `note` | 人类说明 |

- 只允许 verified human（403 `human_grant_required` / `constraint_requires_human`）。
- 归一：`normalizeConstrainInput`（`tools.js:270`），`add` 缺 constraint → 422 `constraint_required`；`supersede/withdraw` 缺 `targetId` → 422 `target_required`；空 ops → 422 `constraints_required`。
- 成功回 `{ok, revision, deliveries[], invalidations[], campaign?}`，账本记 `campaign.constraint` 并投递到运行中节点（`constraint.deliveries`）。

## 4. `cluster_observe` — 监工快照

参数：`limit`（int，缺省 8，上限 20）。只读；输出人类可读的多 campaign 摘要 + 需决策数与延后节点，不返回大 JSON。失败仅 `engine 未就绪` 类文本。

## 5. `cluster_list`

参数：`limit`（int，缺省 10，上限 50）。只读；输出 `id [状态] 单元数 · topology · token · 目标`。

## 6. `cluster_status`

**必填**：`id`；可选 `ledger`（bool）。只读；输出节点/依赖/选型/验收/待人工事项；`ledger:true` 追加账本尾部 12 条与链校验结果（`完整` 或 `断在 #N`）。

## 7. `cluster_control` — 控制 campaign

**必填**：`id`、`action` ∈ `pause|resume|cancel|stop|event|addEvent|steer|retry|reverify|pace`。

| 参数 | 用于 | 说明 |
| --- | --- | --- |
| `text` | `event`/`steer` | 事件内容/插话内容 |
| `nodeId` | `steer`/`retry`/`reverify` | 目标节点（如 `u1`）；`retry` 有 nodeId 走 `retryNode`，否则 `retryCampaign` |
| `reportIntervalMs` | `pace` | ≥60000，缺省 10 分钟；开工/派活/收口为事件型强报，不受它限制 |
| `noProgressMs` | `pace` | 无进度观察窗 |
| `stallLimit` | `pace` | 连续无进度几次停批（1–10） |

- 别名：`stop` → `cancel`；`addEvent` → `event`（对外保留调用方写的动作名）。
- actor（0015 D，2026-12-17）：`pause`/`resume`/`cancel`/`stop` 由工具层从 `exec.agent` 归一调用者身份，传 `engine.pause/resume/cancel(campaignId, {actor})`；账本事件 `campaign.paused/resumed/cancelled` 增可选 `actor`（归一形状 `{principalId,kind,origin,trust}` 或 null），旧字段保留，旧事件不回填；不接受调用方手填 actor。
- 输出含 `ok/action/code/status/revision/attempt/campaign`。
- `retry/reverify` 在 engine 未实现时明确 **501 `not_implemented`**（`tools.js:485-490`），不伪造成功；未知 action → 422 `invalid_action`。
- 注意：`cluster_control` **不要求人类身份**，但 `resume` 等动作若涉及不可逆放行仍由 engine/审批层拦截。

## 8. `cluster_approve`

**必填**：`id`；可选 `scope`（人类可显式调整；agent/body/legacy 扩大 → 409 `scope_expanded`）、`expectedExecutionRevision`（`er_…`，不一致拒绝）。

- 只允许 verified human：工具身份是 agent → engine 403 `human_grant_required`；工具侧 `auth.require` 缺身份 → 401 `missing_agent_identity`。`text` 明确提示「请到面板待决策批准，agent 不得代签」。
- 账本记 `approval.granted`（含 `scope/approvedScope/risk/policyVersion/approver/actor/proof/legacy`）；`scopeAdjusted/scopeAdjustment` 在 grant 对象（`campaign.grants[]`/`lastGrant`），账本事件不展开；同一 `requestId` 只留一条 grant，重复批准不重复 push。

## 9. `cluster_answer`

**必填**：`id`；`questionId` 缺省取最近一个 `state==="open"`；`choice` 为 string/int/object（`{effect:"approve"|"revise"|"abandon"}`）；`answer` 自由文本。

- `answer` **只按 revise 处理**，不当作 approve；要放行必须显式 `choice` 含 `approve`（`tools.js:1060`）。
- `choice` 与 `answer` 都缺 → 422 `answer_required`；没有 open question → 文本「没有待决策问题」。
- 只允许 verified human；失败 401/403，不代签。
- 结果：`{ok, questionId, effect, resumed, code, status}`；`approve` 会恢复延后节点，账本记 `question.answered` + `approval.granted`。

## 10. `cluster_export`

**必填**：`id`、`dir`（绝对路径）；可选 `includeContent`（bool，默认 false）。

- 只允许 verified human：agent/匿名 → **403 `human_grant_required`**（工具入口恒为 agent，故工具实际不可用；人类走面板 `POST /api/export`，需 `confirm:true`）。
- 校验：缺 dir → 422 `dir_required`；非绝对 → 422 `target_dir_must_be_absolute`；不在 campaign 工作区内 → 422 `target_outside_workspace`；engine 无 `exportCampaign` → 501 `export_unimplemented`。
- 成功回 `{ok, dir, manifestPath, counts, manifestHash, files[]}`；归档布局见 `state-files.md` §10。

## 11. `cluster_models`

参数 `set`：object `{ tier:1-3, roles:string[], maxParallel:int, available:bool }`，按 provider/model key 保存到 `shared/models.json`，并记 `model-profiles.updated`。只读模式无 `set` 时返回当前目录摘要。

## 12. `/cluster` 命令（`lib/command.js`）

注册：`ctx.commands.register({name:"cluster", description, input:{hint:"<目标> | status <id> | …"}, handler({agent, rawInput})})`（`command.js:64-70`）。

| 用法 | 行为 |
| --- | --- |
| `/cluster <目标>` | 启动 campaign（工作区=当前会话工作区，等价 `cluster_run`） |
| `/cluster status <id>` / `list` | 同 `cluster_status` / `cluster_list` |
| `/cluster pause\|resume\|cancel\|stop <id>` | 同 `cluster_control` |
| `/cluster retry\|reverify <id> <node>` | 未实现时明确 501 |
| `/cluster pace <id> <分钟>` | 汇报节奏 |
| `/cluster event <id> <内容>` | 追加事件 |
| `/cluster approve <id>` | **命令身份是 agent，必然 403**；文本提示去面板 |
| `/cluster answer <id> [回答\|approve\|abandon\|revise] [questionId]` | 回答；自由文本=revise |
| `/cluster constrain <id> [add 文本\|supersede <ctId> 文本\|withdraw <ctId>]` | 约束 |
| `/cluster export <id> <绝对目录>` | 同工具，403（agent 身份） |
| `/cluster manual` / `models` | 手册 / 模型目录 |

- 帮助文本 `HELP` 与 `KNOWN_ACTIONS` 是命令层白名单（`command.js:18-40`）；未知动作按文本提示，不静默忽略。
- 命令身份由 `actorFromCommand({agent})` 构造；403 时 `identityHint` 追加「人类请到面板，命令身份是 agent，不能代签」（`command.js:52-60`）。
- 命令与工具共用 `normalizeConstrainInput`、`answerInputFromText`、`renderCampaign` 等归一/渲染函数，保证同一语义。

## 13. `cluster_ack` — 人类委托人回执（0013 §7）

`{orderId: string, messageId: string, nonce?: string, quoteHash?: string, campaignId?: string}` → `{ok, text, orderId, state, duplicate, challengeId?, verdict?, proof?}`

- `orderId` 为空 → 422 `invalid_argument`；`messageId` 为空 → 工具层 403 `message_id_required`（**agent 不能代签**；直接调 engine 时同码为 422，属实现差异）。
- 只接受 `message.source.kind === "user"`；agent 转述/机器人消息 → 403 `forged_source`。scope 或 policyVersion 不匹配 → 403 `challenge_scope_mismatch`；challenge 不存在/已撤销 → 409 `challenge_expired`；变更单另有 60 分钟硬过期（`charter_expired`/410）。
- 幂等：同一 `messageId` 重复回执不重复执行，记 `approval.duplicate`，`duplicate:true`，`planRevision` 不增。
- 行为：`granted` 的签字落 `challenges[]`（长期有效：同一 `action + scopeHash + policyVersion` 不再重复确认；scope/policyVersion 变化或显式撤销才需重签），并解除对应 `awaiting-human` duty。
- `verdict ∈ {"granted","rejected"}`（批准/同意 → granted；拒绝/否决 → rejected）；回执正则 `^(批准|同意|拒绝|否决)\s+(ch_[0-9a-f]{16})$`。

## 14. `cluster_deliver` — 交付待验收（0013 §9）

`{campaignIds: string|string[], evidenceHash: string, pendingItems?: string[], summary?: string}` → `{ok, text, campaignIds, state:"delivered", revision?}`

- `campaignIds` 去重去空，至少 1 个；`evidenceHash` 必须 `^[0-9a-f]{16,128}$`i，否则 422 `invalid_evidence_hash`（**给不出证据就不许交付**）。
- 只做状态迁移 → `campaign.status="delivered"`（非终态）：停调度、写 `delivery{state,evidenceHash,deliveredAt,acceptanceOwner,deliveredBy,note,pendingItems}`、发 `campaign.delivered` 账本事件 + 一条 P0 汇报（`waitingOn:"acceptance"`、`nextAction:"accept|reject"`），**不写 `completed`**。允许的起点状态：`running|planned|deferred|awaiting-human|listening`；正常执行自动收口、尚未验收的 `completed`（`finalized.status==="completed"` 且 `delivery.state` 缺省/`working`）也允许补交付，其他终态返回 `campaign_terminal`。
- 已 `accepted` 的 campaign 再交付 → **拒绝**（`campaign_terminal`）；`pendingItems`（最多 50 条）写入 `campaign.delivery.pendingItems`、`deliveryOf()` 投影、`campaign.delivered` 账本 payload 与 P0 汇报条目/正文，重启后仍在。
- 注意：项目负责人只能「送审」，不能自批；通过与否走 §15。

## 15. `cluster_accept` / `cluster_reject` — 交付裁决（0013 §9）

`deliveryDecisionTool(verdict)` 生成两个工具，入参同为 `{campaignId: string, messageId?: string, quoteHash?: string, reason?: string}` → `{ok, text, campaignId, state, campaign?, revision?}`。

- **人类专用**：agent 且无 `messageId` → 403 `human_grant_required`；带 `messageId` 也必须是 `source.kind==="user"` 的真回执，否则 403。
- `accept`：`delivery.state=accepted` + `campaign.accepted` 账本；再检查 goal 双条件（所有未取消同 goal campaign 的 `delivery.state==="accepted"` 且无 open/sent/escalated 阻塞 duty；`p0.unacked` 和 `goal.premature_complete` 不算阻塞）→ 满足则清历史 premature 并记 `goal.completed`（首个满足的 campaign 随其 `campaign.accepted` 提交），否则记 `goal.premature_complete` 并重开目标（带剩余项）。
- `reject`：`delivery.state=rejected` + `campaign.rejected`；同 goal `plan.revision+1` + 纠偏约束 + 回到 `planned` 重新调度，**不新开 goal，也不会自动重建已有 accepted 单元**；`reason` ≤500 进账本。
- `quoteHash`（若提供）是可选的原生消息摘要审计记录：验收/拒收时分别写入 `delivery.acceptedQuoteHash` / `rejectedQuoteHash` 与对应账本 payload；当前只留存，不校验原文 hash。

## 16. `cluster_projectOwner_ensure` — 认领/建项目负责人（0013 §6）

`{objective: string, workspace?: string, workspaceId?: string, cwd?: string, kind?: "primary"|"temp", scope?: string, ttlMs?: number, expectedGeneration?: number}` → `{ok, text, projectOwnerId, created, workspaceId, projectOwner?, operatingChecklist?: {version:"W86", firstHourBrief: string[6], reporting: string[5], rule: string}}`

- `objective` 必填；`workspace|workspaceId|cwd` 至少给一个，都不给 → 422 `workspace_unresolved`（不默认取当前会话）；缺 `sessionId` 时用 `exec.agent.id`。
- `kind` 缺省 `primary`；同工作区已有在岗 primary（`state==="active"`，不看时间）且不是同一会话 → **409 `projectOwner_primary_exists`**（不静默顶替，不因时间过去被接管）；同会话重复 ensure 幂等成功（`created:false, duplicate:true`，仅刷新 `lastSeenAt`，不是续租）。
- `temp` 必须给 `objective`，带显式 TTL（默认 2h、上限 2h）；`expectedGeneration` 与名册 `generation` 不符（且当前无在岗 primary）→ 409 `projectOwner_fenced`（CAS）。
- **在岗无租约（2026-12-16 起；W85 复核 2026-12-20）**：primary 认领成功后一直是主项目负责人，直到被人类在插件面板撤销名册身份、被替换（撤销后由其他会话重新 ensure）或工作区删除；没有 `leaseUntil` 过期计时，不要求任何心跳/`cluster_*` 调用保活，长时间不调工具仍 active。**被撤销的 session 在该工作区永久 403 `projectOwner_session_revoked`（primary 与 temp 均同，槽位为空/重启后仍拒绝）；撤销后可重新 ensure 的是其他未撤销会话。** 任何工具都不必先心跳；`heartbeat`/`touchProjectOwner` 仅可选刷新 `lastSeenAt`/`lastProgressAt`。旧格式 `project-owners.json` 里已过期的 `leaseUntil` 读入后忽略，primary 仍算在岗、可路由、可被人类撤销。
- **W85 `cluster_control action=reassign` 权限边界（2026-12-20）**：仅已验证人类、该 campaign 所在工作区的当前在任 primary，或换绑前的 owner/supervisor 允许换绑（目标字段/activity 仍按既有语义校验）；被撤销的旧 supervisor 即使仍是 campaign 的 supervisor 也不再获准（403 `rebind_not_allowed`）。新 primary 接管后可在自己工作区逐单转移；R3 等原有审批和不可逆门禁不变。撤销不会自动改绑、删任务或取消 campaign；旧会话的通用 cluster_* 权限不因撤销统一收回（仅 W80 standdown 等既有闸门）。
- `temp` 到期由名册 tick 移出并记 `projectOwner.temp_expired`（只过期/计数，不自动升 primary；无 primary 时 route 为 `unclaimed`）。`projectOwner.lease_expired`/`projectOwner.promoted` 不再产生；`projectOwner.absent` 不因时间/未调工具产生。

- **W86 只读产物 `operatingChecklist`**：成功回执（新建与 `created:false` 幂等/duplicate 均有）追加 `{version:"W86", firstHourBrief:[6 项: 身份/名册与撤销路径、冻结口径/真实结果/as_of、授权/停工边界、owner通讯录/默认路由、top3风险/逾期、节拍/下次核对], reporting:[5 项: 结果(证据/owner)、漏斗(as_of)、变化(±/ETA)、卡点/执行阻断(单列)、要人类委托人(仅不可逆/无)], rule}`；只读提示经营仪式（上岗 15 分钟六槽对账、经营五段式、动作量≠产出、执行阻断≠终态等），并指向 `docs/implementation/runbooks/project-owner-handover.md`。不改变 engine 状态/账本/参数 schema，不新增工具/定时器/硬闸门。

## 17. `cluster_projectOwner_list` — 项目负责人名册（0013 §6）

`{workspace?: string, workspaceId?: string}` → `{ok, text, projectOwners: [{projectOwnerId, sessionId, name, role, state, workspaceId, createdAt, lastSeenAt, temps}]}`。只读；不含 token 内容与节点正文。渲染以 `lastSeenAt=` 展示最近活动，不再输出 `lease=`/`leaseUntil`；`state==="active"` 即在岗，不按时间告警。筛选值可为工作区 id、注册表标题或路径（经 `workspaceRegistry` 的同一解析口径；歧义不猜）；命中注册表工作区根时，也包含名册里位于其下级目录的项目负责人（项目根可为 `<工作区>/<repo>`）；未知筛选返回空名册，不能退化成不过滤。

## 18. `cluster_projectOwner_route` — 跨区项目负责人路由（0013 §6）

`{workspace?: string, workspaceId?: string, objective?: string}` → `{ok, text, mode, workspaceId, projectOwner?, queued?}`

- `mode ∈ {local, existing, temp, queued, parent}`：本区已有在岗 primary（`state==="active"`，不看时间）→ `existing`（项目负责人↔项目负责人信封，不复制上下文）；无 → 可建 temp（显式 TTL 2h，到期只过期不晋升）→ `temp`；建不了 → `queued`（进「待认领」队列，超 24h 孤儿报人类委托人）。primary 不会因时间/未调工具过期，因此不会被 temp 接管。
- 只做路由决定，不投递任务正文；投递仍走 `cluster_message`（`source.kind="agent-message"`，`steer` 优先）。

## 19. 与 0003 提案的差异

| 0003 提案 | 现行实现 |
| --- | --- |
| 工具可代人类 approve/answer | 只有 verified human 能签；agent 一律 403 |
| `cluster_export` 对 agent 开放 | agent 恒 403，人类走面板 confirm |
| `cluster_run` 允许执行节点自选工作区 | 403 `execution_agent_no_cross_workspace` |
| `cluster_control` 有 `deadline`/`cancel-node` | 无；`retry/reverify` 明确 501 |
| 统一 `{ok,data}` 输出 | 输出以 `text` 为主，兼 `ok/code/status` |
| `cluster_models` 读平台能力等级 | 强弱（tier）只能由人类在面板手动标记（`models.json`），未标记模型不参与自动选型；单能力等级只来自人工 `override.capabilities` 与平台声明字段（`lib/catalog.js`），不做名字推断 |
| 监工 `session_*` 单通道汇报 | 0013：`duty` 队列 + tick 唤醒 + 五类事件型汇报 + digest；项目负责人名册与长期签字 |
| 交付即可完成 | `delivered` 不是终态；`accepted` + goal 双条件才 `completed` |
| 审批 grant 逐次确认 | 长期有效：`action+scopeHash+policyVersion` 不变即复用；scope 变更/撤销/不可逆动作才重签 |

### 19.1 接线核对（2026-12-16 复核）

工具层与 engine 方法名**一致且已在 `lib/engine.js` 实现**：`ackChallenge`(2950) · `deliverCampaigns`(3021) · `acceptDelivery`(3078) · `rejectDelivery`(3084) · `projectOwnerEnsure`(3106) · `projectOwnerList`(3148) · `projectOwnerRoute`(3163)；`withReadinessGuard` 在方法缺失时回 `501 not_implemented`，属兜底而非现状。凡后续改动重命名 engine 方法，必须同步 `tools.js` 并保留 501 兜底。

## cluster_workspace_list / cluster_workspace_open / cluster_message（W40/W42 跨工作区与跨会话，参照值班插件）

| 工具 | 入参 | 返回 |
|---|---|---|
| `cluster_workspace_list` | 无 | `{ok:true, current:{cwd,id,title,registered}, default_path, workspaces:[{id,title,path,is_default,exists,sessions}], truncated}`；`workspaceRegistry` 不可用 → `{ok:false,reason:"host_unavailable"}` |
| `cluster_workspace_open` | `workspace`：标题/绝对路径/id；`task`：简报 1–4000 字；可选 `objective`、`risk`、`writeMode`、`stage`、`acceptance` | `{ok:true, session_id, workspace:{id,title,path}, cross_workspace, delivery, chars, campaign_id, adoption_mode:"auto", warnings[]}`；失败 `{ok:false, reason, candidates?, target_session_id?, adopt_code?, detail?, fixHints?}` |
| `cluster_message` | `sessionId`、`text` 1–4000 字 | `{ok:true, session_id, delivery:"wake"\|"steer", chars}`；失败 `{ok:false, reason, detail?}` |

- 失败码：`host_unavailable`、`no_sender`、`bad_request`、`too_long`、`rate_limited`、`ambiguous`（附 `candidates`）、`not_registered`、`create_failed`、`attach_unavailable`、`attach_failed`（附 `adopt_code/fixHints`）、`deliver_failed`；`cluster_message` 另有 `session_not_found`。不新建、不猜路径。
- 解析顺序：规范路径（`realpath` 回退 `resolve`）→ id 精确 → 标题精确 → 标题忽略大小写精确 → 唯一子串（≥2 字符，标题或路径）。同层多命中返回 `ambiguous`。
- 发送：`sessionController.create({workspaceId})` → 无 agent 时 `resolveAgent(sessionId)` → **先 `engine.attachSession({mode:"auto"}, actorFromTool(exec))` 自动纳管**（成功前不投递任务）→ `agent.steer(buildUserMessage(text, senderSessionId))`；消息 `source={kind:"agent-message",form:"relay",senderSessionId}`；空运行时 `delivery:"wake"`，运行中 `delivery:"steer"`；默认语义 `r1/readOnly/S1` 并 warning `adopted_default_semantics`，显式 `risk/writeMode/stage/acceptance` 原样透传。
- 限流：每 sender `cluster_workspace_open` 10 分钟窗口最多 5 次（进入解析前计次，含解析失败）；`cluster_message` 每 sender 10 分钟最多 20 条。
- 审计：`<stateDir>/logs/workspace.jsonl`，只记 `at/sender_session_id/workspace_query/chars/target_session_id/workspace_id/workspace_path/cross_workspace/delivery/ok/reason`，不记任务正文。
- 命名与共存：本插件工具统一 `cluster_*` 前缀（`cluster_workspace_list` / `cluster_workspace_open` / `cluster_message`），与值班插件（im-standin）的 `session_*` / `workspace_*` / `im_watch` 不重名；宿主工具表按名字 fail-closed（重复注册抛错），统一前缀保证两插件同装时互不挤占。
- 挂载：`mountWorkspaceTools(toolsSvc, definitions)` 逐个先 `toolsSvc.get(name)`，已存在或注册抛错都记入 `skipped` 不抛出（兜底，防未来同名）；`dispose()` 只注销本次挂载成功的工具；挂载结果记录在插件运行期 `runtime.workspaceTools={mounted,skipped}`，启动日志会打出被跳过的工具名。
- 新建的目标会话在**投递任务前自动纳入集群治理**（`adoption.mode="auto"`，见 0011 §3.4）；纳管失败则整个调用失败、不投递。
