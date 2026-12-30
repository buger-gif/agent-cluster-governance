# Engine 审批契约 v3 — 身份、grant 凭证、回答语义与重启对账

来源：`dsh-plugin/lib/engine.js`（实现）、`dsh-plugin/tests/engine-approval.test.js`（B6 契约测试，25 例）。
依据：现行任务/证据/审批契约与 0045（身份、放行、revision 绑定、对账、状态机）。
状态：v3 engine 冻结接口（现行实现见下）。本文件只描述 **engine 层已实现**的行为；REST/tool/command 的入口归一化见 `actor-v3.md` 与 `rest-v3.md`。

## 1. 身份矩阵：谁能签人类 grant

`lib/actor.js` 是唯一身份判定点：

```js
canSignHumanGrant(actor) = actor.kind === "human"
  && actor.trust === "verified"
  && actor.origin === "panel"
```

engine 只在两个入口做签发判定：`approve()` 和 `answerQuestion()`（后者仅在需要人类签名时）。
原生会话消息的真人 actor 由 `isNativeHumanActor` 显式识别（见 `actor-v3.md` §4.4）；
`canSignHumanGrant` 仍只认面板 actor。两者都必须在 grant/账本留下可回查消息 id。
项目负责人模型调用 `cluster_user_action` 时，engine 先核验 active 负责人与当前回合宿主原生用户消息，
再用该消息构造 native actor；`intent` 是模型对用户意图的转述，与动作、消息 id、工具调用 id 一起记账，
引擎不按人类文本关键词判断意图。`停`/`恢复` 仍是独立的精确短令安全旁路。

| 调用形态 | `actor` | engine 结论 | 结果 |
| --- | --- | --- | --- |
| 面板批准 | `owner:local / human / panel / verified` | `humanSigner` | 可签发人类 grant |
| 项目负责人会话原生消息（由 `cluster_user_action` 携带） | `human:message:<id> / human / conversation / unverified` + 内部消息标记 | `nativeSigner`（仅当 active 负责人且当前回合有宿主 `user+rpcId` 消息） | 可签发人类 grant；记录 `via:"conversation"`、`messageId`、`intent`、`toolCallId` |
| 工具 / 命令 / 系统（未携带当前回合真人消息的普通调用） | `agent / tool|command|system / host` | 非 signer | `403 human_grant_required` |
| body 自证（`approver:"human"` 但带 actor） | `anonymous / agent / body / unverified` | 非 signer | `403 human_grant_required` |
| 旧路径：无 `actor`、`approver === "human"` | 无 | `legacyHuman` | 签发 `grant.legacy = true` 的兼容 grant |
| agent 自决策（仅 r2 + autonomy auto/guided） | 无（system） | `selfDecide` | `approver:"self:supervisor"`、`selfDecided:true`、`humanApproved:false` |

硬不变量：

1. `grant.approver` **永不**被写成 `"human"`，除非它来自旧路径（`legacy:true`）或 `signer.principalId === "human"`（不存在）。
2. `humanApproved` 只在人类签名/旧路径放行时为 `true`；自决策后仍为 `false`。
3. `answerQuestion` 的不可逆/延期决定（`deferral`、`reversible !== true`、任一目标 r3）必须人类签名；agent/body 身份在没有 signer 时直接 403，不落任何状态。
4. 原生会话消息必须带消息 id 与非空 `source.rpcId`；当前回合无真人消息、只有旧回合/插件/
   定时任务消息时不得构造 native actor。同一真人消息可在同一回合显式授权多个不同动作；
   每个动作都要由模型调用工具提交明确目标，批准同一待批请求的状态机幂等/冲突仍由 engine 判定。
5. `answerQuestion` 只按结构化 `choice`（`optionId`/`effect`）或问题声明的精确 id/label/effect
   决定 `approve/revise/abandon`，不再从自由文本推断；未精确匹配返回 422 `answer_ambiguous`，
   问题保持 open、不落 grant、不改节点状态。模型工具 `cluster_user_action` 的 `answer` 必须带
   结构化 `effect`/`optionId`（或精确选项文本）；`/api/answer` 走同一判定。

## 2. grant 数据结构与复核

一次放行在 `campaign.approvals[]` 里是两段式记录：

```jsonc
// 审批请求（request）
{ "requestId": "req-…", "state": "pending|granted|expired|cancelled",
  "action": "campaign.launch", "scope": "…", "inputHash": "…",
  "policyVersion": "v1", "risk": "r2|r3", "expiresAt": 1797… }

// 放行凭证（grant）
{ "grantId": "grant-…", "requestId": "req-…", "state": "grant",
  "action": "campaign.launch",
  "scope": "授权范围（可为 request.scope 的子集）",
  "approvedScope": "请求被批准的完整范围（用于子集证明）",
  "inputHash": "…", "policyVersion": "v1", "risk": "r2",
  "expiresAt": 1797…,
  "approver": "owner:local|self:supervisor|human",
  "approverKind": "human|agent|null",
  "actor": { "principalId": "…", "kind": "human|agent|integration",
             "origin": "panel|system", "trust": "verified|host" },
  "executionRevision": "er_…", "constraintRevision": "cr_…",
  "selfDecided": false, "legacy": false,
  "challenge": 1, "proofHash": "64-hex" }
```

`challenge` 是 `campaign.challengeCursor[action]` 的单调计数，用于 ActionKey 防重放；`proofHash` 是 `grantScopeProof()` 对 proof payload 的 hash，覆盖 `grantId/action/approvedScope/risk/policyVersion/actor/expiresAt/executionRevision/constraintRevision/inputHash`。

人类签发的 grant 自带 `approverKind:"human"`/`selfDecided:false`，agent 自决为 `approverKind:"agent"`/`selfDecided:true`；`detail.approvals` 投影直接透出这两个字段，面板按 `approverKind` 归因，不靠 `approver` 字符串猜。

### 2.1 每次启动都复核（不做"一次批准永久放行"）

`launch(campaign)` 对 `state ∈ {granted, grant}` 的候选逐条调用 `proveGrant()`，以**当前 campaign** 作为请求侧事实（而不是 grant 自报值）：

```js
current = {
  executionRevision: campaign.executionRevision,
  constraintRevision: campaign.constraintRevision,
  scope: campaign.objective.slice(0,120),
  risk: campaign.taskSpec?.risk ?? "r2",
  policyVersion: campaign.policyVersion,
  now: engine.nowMs(),
}
```

拒绝原因（来自 `lib/revisions.js` 的 `grantScopeProof`，engine 追加两个）：

| reason | 含义 | 处置 |
| --- | --- | --- |
| `expired` | `now >= grant.expiresAt`（默认 24h TTL） | 标 `invalid`，重开 pending 请求，不启动 |
| `scope_expanded` | 当前请求范围超出 `approvedScope` | 同上 |
| `risk_exceeds_grant` / `risk_mismatch` | 当前 risk 高于或不同于 grant 记录的 risk | 同上 |
| `policy_version_mismatch` | policyVersion 已变化 | 同上 |
| `revision_mismatch` / `inconsistent_revision_binding` | ExecutionRevision 或 constraintRevision 变化（`addConstraints`、计划/工作区/手册变更都会重算） | 同上 |
| `input_hash_mismatch` / `missing_input_hash` | 请求快照变化 | 同上 |
| `grant_tampered` | 重算 proofHash 与落盘值不一致 | 同上 |
| `action_mismatch` / `missing_*` | 字段缺失或 action 不符 | 同上 |

拒绝路径统一走 `invalidateGrant()`：

1. 原 grant `state = "invalid"`，写 `invalidatedAt/invalidReason`；
2. 记 `approval.invalidated` 账本；
3. `ensurePendingRequest()` 生成/复用一个 `pending` 请求，campaign → `awaiting-human`，写 `approval.requested`，投递 `【待审批】` 报告；
4. `launch()` 返回 `false`，**不启动任何节点**。

成功路径写 `approval.verified`（`requestId/reason/proof/actor/selfDecided`），并更新 `lastGrant`；`recordGrant` 按 `requestId` 去重（同一 pending request 重复批准只留一条 grant，不重复 push/发报告）。

### 2.2 部分范围（人类可显式调整；agent 只缩不扩）

`approve(id,{scope})` 允许**可信人类**收窄或显式扩大范围：默认仍要求 `scopeWithin(requested, request.scope)`；当 actor 满足 `canSignHumanGrant`（human+verified+panel）时，允许显式扩大，grant 记录 `scope`（实际授权）、`approvedScope`，扩大时另记 `scopeAdjusted:true` 与 `scopeAdjustment{from,to,by}`（收窄是子集，不带调整标记）。启动时的子集证明对"收窄后的授权"有效；对 `scopeAdjusted` 授权跳过 scope 子集检查，但 action/risk/policy/expiry/revision/inputHash 仍全部复核。agent/body/legacy 身份扩大范围仍是 `409 scope_expanded`，且**状态不变**（request 仍 pending、campaign 仍 awaiting-human）。

### 2.3 请求生命周期

```
pending ── approve(human) ──▶ granted ── launch(proof ok) ──▶ grant（有效）
   │                              └── launch(proof fail) ──▶ invalid + 新 pending
   ├── 过期 ──▶ expired（approve 时或启动对账时）
   └── cancel ──▶ cancelled（campaign 取消时）
```

`approve()` 的确定性规则：

| 条件 | 结果 |
| --- | --- |
| campaign 终态（completed/cancelled） | `409 campaign_terminal` |
| 无 signer 且非 legacyHuman | `403 human_grant_required` |
| 无 `state==="pending"` 的请求 | 若有 deferred 节点则恢复/新建 pending 请求（`recovered:true`）；否则 `409 approval_not_found` |
| pending 请求已过期 | 标 `expired` + `approval.expired`，然后按上一条处理 |
| agent/legacy 扩大 scope | `409 scope_expanded`，状态不变 |
| 人类显式扩大 scope | 允许；grant 带 `scopeAdjusted`，proof 放宽 scope 子集但保留其余绑定 |
| 人类签名复核失败 | `409`，code 为 proof reason；campaign 回到 awaiting-human |

成功时：`request.state="granted"`、push grant、`humanApproved=true`、`approvalVersion++`、`lastGrant`、清空节点 deferred（`pending`）、记 `approval.granted`（payload 含 `approver/actor/approvedScope/proof/challenge/resumed`），再调度。

`approve()` 返回 `{ok, campaign, grant, proof, challenge: <number>, resumed}`；`grant` 是落库 entry 的浅拷贝（`state:"grant"`），`proofHash/challenge` 以 `campaign.approvals[]` 里的落库值为准。

## 3. answerQuestion：结构化回答

### 3.1 question 结构

```jsonc
{ "id": "q-…", "kind": "decision", "text": "…", "state": "open|answered|defaulted|expired|cancelled",
  "options": [{ "id": "approve", "label": "批准", "effect": "approve" }, …],
  "optionLabels": ["批准", "调整范围", "放弃"],
  "defaultAnswer": null, "reversible": false, "deferral": true,
  "deferredTargets": ["u2", "v1"],
  "askedAt": "…", "expiresAt": 1797…,
  "answer": "…", "effectiveAnswer": {"effect":"approve","option":{…},"matched":"id|label|index|effect|unknown|conflict|invalid"},
  "outputEffect": "approve|revise|abandon", "answeredBy": "owner:local", "answeredAt": "…" }
```

`options` 归一化：问题选项必须是显式 `{id?, label, effect}` 对象，`effect` 只能是 `approve/revise/abandon`；`ask` 对旧字符串数组、缺失 effect 或非法 effect 返回 422 `question_options_invalid`，不再按标签推断。已存在的旧问题里字符串/缺 effect 的选项不会进入可选集合；模型仍可提交显式 `effect`。

### 3.2 解析规则（`resolveQuestionEffect`）

| 输入 | 匹配方式 | 结果 |
| --- | --- | --- |
| `{effect:"approve"}` | effect | 取该 effect；若同时给 id/optionId/label/index，必须都指向同一选项 |
| `{id:"approve"}` | option.id | `matched:"id"` |
| `{optionId:"approve"}` | option.id（optionId 别名） | `matched:"id"` |
| `{label:"批准"}` | option.label | `matched:"label"` |
| `{index:1}` 或整数 `1` | 0 基下标 | `matched:"index"` |
| 数字字符串 `"1"` / `"2"` | 1 基下标（菜单语义） | `matched:"index"` |
| 文本 `"批准"` / `"调整范围"` | 仅精确匹配问题声明的 id/label/effect | `matched:"id"/"label"/"effect"` |
| 未知自由文本 | 不推断，返回 422 `answer_ambiguous`，问题保持 open | `matched:"unknown"` |
| 空值 | 不推断，返回 422 `answer_ambiguous`，问题保持 open | `matched:"unknown"` |

未知自由文本不进入状态写入（问题保持 open、不落 grant、不改节点状态）。若 `effect` 与 `id/label/index`
指向的选项冲突，或多个选择器互相矛盾，返回 422 `answer_conflict`；`effect` 非枚举值返回 422 `answer_effect_invalid`。
项目负责人模型应先理解用户意图，再提交结构化 `effect` 或 `optionId`（`answer` 仅作原话记录或精确选项文本）。

### 3.3 effect 语义

| effect | 行为 | grant | campaign 状态 |
| --- | --- | --- | --- |
| `approve` | 恢复 `deferredTargets` 为 pending；需要签名的场景复核/生成 grant | 人类：`approver=principalId`、`approverKind:"human"`、`selfDecided:false`、`proofHash`；agent（仅 r2 auto/guided）：`self:supervisor` + `selfDecided:true` | 有 deferred 剩余 → running；否则 → planned，再调度 |
| `revise` | 只记录回答与调整理由；deferred 保持、不生成 grant | 无 | 保持 awaiting-human/deferred |
| `abandon` | 关联 deferred 节点 → `cancelled`；campaign → `cancelled`；关闭其它 open 问题与 pending 审批 | 无 | cancelled（记 `campaign.abandoned`） |

签名要求（在改任何状态**之前**判定）：

1. `question.deferral === true`、`question.reversible !== true`、或任一 deferredTarget 为 r3 → 需要人类 signer 或 legacyHuman，否则 `403 human_grant_required`；
2. campaign risk r3 → 不允许 agent 代签；
3. campaign risk r2 且 autonomy 为 strict → 不允许 agent 代签（`403`，提示 autonomy）。

`answerQuestion()` 兼容旧调用 `{answer, by:"human"}`（无 actor）：走 legacyHuman 桥，grant 不带 proof（`legacy:true`），保持旧测试语义；`by` 只作为审计标签，**不再是身份来源**。

返回：

```jsonc
{ ok, campaign, question,
  resumed: <恢复的 unit 节点数>, resumedTotal: <恢复的全部节点数>,
  effect, grant: <本次签发 grant|null>, proof }
```

失败：`campaign_terminal`（409）、`question_not_found`（无 code）、`question_became_answered|defaulted|expired`（409）、`question_not_open`（409）、`human_grant_required`（403）、`scope_expanded`（409）、proof reason（409）。

`expireQuestions(campaign)`：只把 `state === "open"` 且 `expiresAt <= now` 的问题标为 `expired`，逐条写 `question.expired`，返回 id 列表；`answerQuestion` 进入时先执行一次。

## 4. deferForHuman：混合风险只延期不可逆子图

延期目标 = 满足 `nodeRisk(node) === "r3" || node.reversible === false` 的 **unit 节点**，再沿依赖方向闭包加入它们的下游（integrate/verify/audit）。不可逆子图置 `deferred`（`deferredReason` 说明原因），其中 unit 计入 `campaign.deferredUnits`。

- 仍有可逆 pending unit：campaign → `running`，写 `campaign.partially-deferred {risk,deferredUnits,deferredTargets,runnable}`，投递「部分延期」，返回 `true`（旧契约 `launch()` 布尔值）。
- 全部 unit 已延期：campaign → `awaiting-human`，`awaitingReason`，返回 `false`。
- 延期问题只建一次（已有 open 的 `deferral:true` 问题则不重复），选项固定 `approve/revise/abandon`，`reversible:false`，`deferredTargets` 为全部延期节点。
- 重复调用 `deferForHuman`/接管 `partiallyDeferred` 的 campaign 时，`launch()` 不重复问询：直接 `running` + `campaign.partially-deferred`。

## 5. 重启对账（reconcile）

`init()` 读取投影后调用 `reconcile()`；**不再一律 blocked**。每个 campaign 由"当前状态 + 节点事实"决定动作：

| from | 事实 | action | 结果 |
| --- | --- | --- | --- |
| `planned` | — | `resume-schedule` | 保持 planned，重新 `schedule()` |
| `running` | 有 `running` 节点 | `awaiting-human` | 活跃节点 → `awaiting-human`（`restartedFrom:"running"`，保留 `attempts`，`retryable = attempts <= retryLimit`），campaign → awaiting-human，补投待办 |
| `running` | 无活跃节点 | `resume-schedule` | 有 pending → planned，无 pending → running，重新调度 |
| `listening` | — | `keep-listening` | 保持监听，不动会话 |
| `awaiting-human` / `deferred` | — | `redeliver` | 关闭过期 pending 审批（`approval.expired`），问题重新标记 `deliveryState`/`pendingDelivery`，写 `campaign.redelivered` |
| `paused` | — | `keep-paused` | 保持暂停，不自动继续 |
| `blocked` | — | （无动作） | 保留 `blockedReason`，等人工 approve/resume |

统一写 `campaign.reconciled {action, reason, from, to}`（running→awaiting-human 还带 `attempts:[{nodeId,attempts,retryable}]`）；`reconcile()` 返回 `[{id,action,from,to}]`。`quarantine` 模式下不执行任何对账。

注意：旧实现的"插件重启 running → blocked"语义被本契约取代。重启只对**正在执行的节点**暂停（转人工确认），不中断整个 campaign，也不丢账本/attempts。

## 6. 状态机守卫

`CAMPAIGN_TRANSITIONS` / `NODE_TRANSITIONS` 是唯一迁移表；`canTransition(kind,from,to)` 用于所有状态写入，终态 `completed`/`cancelled` 不可逆：

```js
CAMPAIGN: planned→{running,awaiting-human,deferred,paused,blocked,cancelled}
          running→{planned,running,awaiting-human,deferred,paused,blocked,listening,completed,cancelled}
          awaiting-human/deferred/paused/blocked/listening→{…,cancelled}
          completed:[]  cancelled:[]
NODE:     pending→{running,deferred,failed,cancelled}
          running→{completed,failed,pending,awaiting-human,deferred,cancelled}
          deferred/awaiting-human→{pending,failed,cancelled}
          completed:[]  cancelled:[]
```

守卫行为：

- `approve` / `answerQuestion` / `pause` / `resume` / `cancel` 先检查终态，返回 `409 campaign_terminal`（cancel/pause/resume 用 `{ok:false,error}`，approve/answer 用 `code`）。
- `cancel`：campaign → cancelled；`running` 节点 → `failed`；open 问题 → `cancelled`；pending 审批 → `cancelled`；写 `campaign.cancelled {closedQuestions}` 后 abort 执行。
- `resume`：awaiting-human 必须已有 `state ∈ {granted,grant}` 的审批，否则返回原文 `{ok:false,error:"awaiting human approval; approve first"}`；running 节点 → pending（`restartedFrom`），有 pending 则 planned，否则 running，写 `campaign.resumed` 后调度。
- `finalize`：存在等待闭包种子且闭包外仍有可推进分支时早退 `waiting:true`（不整体等待、不取消独立分支）；否则 awaiting-human 节点优先；未完成且存在 deferred → `deferred`；失败/未验收 → `blocked`；长驻 → `listening`；否则 `completed`。`approve`/`answerQuestion` 恢复对应节点时，若 campaign 仍在 running 且还有独立分支则保持 running；全部只剩等待时才整体进入 awaiting-human/deferred。

## 7. 账本事件

| kind | 触发 | 关键 payload |
| --- | --- | --- |
| `approval.requested` | 需要审批/旧 grant 失效后重建 | `requestId,action,risk,scope,reason` |
| `approval.granted` | 人类/legacy 放行 | `requestId,grantId,scope,approvedScope,risk,policyVersion,approver,actor,legacy,challenge,proof,resumed,recovered` |
| `approval.self-decided` / `approval.self-decided-rejected` | r2 自决策成功/被拒 | `requestId,risk,selfDecided,approver,actor,proof` / `reason` |
| `approval.verified` | 启动前 grant 复核通过 | `requestId,reason,proof,actor,selfDecided` |
| `approval.invalidated` | 复核失败 | `requestId,reason` |
| `approval.expired` | 请求过期 | `requestId,expiresAt` |
| `question.asked` / `question.answered` / `question.defaulted` / `question.expired` | 问题生命周期 | 问题 id、`effect/by/answer` |
| `campaign.started` / `campaign.resumed` / `campaign.partially-deferred` / `campaign.deferred` | 调度推进 | `resumed/resumedTotal/effect,risk,deferredUnits,deferredTargets,runnable` |
| `campaign.abandoned` / `campaign.cancelled` | 关闭范围 | `questionId,closed,by` / `closedQuestions` |
| `campaign.reconciled` / `campaign.redelivered` | 重启对账/补投 | 见 §5 |

事件写入由 `persist(campaign, kind, payload)` 统一完成（campaign 快照 + 账本 hash 链），审批/回答的 proof 与 actor 一并落账，不依赖对话记忆。

## 8. 错误码总表

| code | status | 入口 |
| --- | --- | --- |
| `human_grant_required` | 403 | approve / answerQuestion（不可逆或 r3/r2-strict 代签） |
| `campaign_terminal` | 409 | approve / answerQuestion / 可写操作 |
| `approval_not_found` | 409 | approve（无 pending 且无可恢复 deferred） |
| `scope_expanded` | 409 | approve(scope) / answerQuestion(effect.scope) |
| `grant_tampered` 等 proof reason | 409 | approve 复核 / answerQuestion 签名 / launch |
| `question_became_answered` / `question_became_defaulted` | 409 | answerQuestion 重复回答 |
| `question_became_expired` | 409 | answerQuestion（过题） |
| `question_not_open` | 409 | answerQuestion（cancelled 等） |
| 无 code（`ok:false,error`） | — | question_not_found / cancel 非终态 / pause 非终态 |

## 9. 兼容性说明（旧测试/旧调用）

1. `approve(id,{approver:"human"})`（无 actor）保留，grant `legacy:true`、无 proof；`humanApproved=true`。
2. `answerQuestion(id,qid,{answer, by:"human"})` 签名保留；显式 effect 的结构化选项、精确 id/label/effect 与索引选择仍可用；旧字符串选项不再兼容；自由文本不再推断 effect，未精确匹配返回 422 `answer_ambiguous`。模型工具应提交 `choice` 的 `effect`/`optionId`；`resumed` 仍只计 unit 节点（`resumedTotal` 给全量）。
3. `resume()` 在 awaiting-human 无 grant 时返回原文错误串，行为不变。
4. 自决策只允许 r2 且 autonomy 非 strict；grant `approver` 绝不写 `"human"`。
5. 所有时间走 `engine.nowMs()`/`isoNow()`（可注入 `config.now`）；请求 TTL 默认 24h、问题 TTL 默认 48h（`policy.questionTimeoutMs` 可改，夹在 60s–7d）。

## 10. 已知边界

- 旧 legacy grant（无 proof）在启动时仍会按 revision/scope/risk/policy/expiry 复核；但因为它没有 `proofHash`，无法检测"字段级篡改后仍自洽"的场景——这类 grant 只来自无 actor 的旧调用，新入口必须带 actor/proof。
- `challenge` 计数只做单调递增与落账，不承担跨进程幂等；跨进程幂等仍由 ActionKey/账本 hash 链承担（见 `engine-storage-v3.md`）。
