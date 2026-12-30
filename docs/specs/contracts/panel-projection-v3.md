# 面板投影层 v3（panel-model.js）

> 唯一权威是 [0045 — 原生项目工作台与简单任务流](../active/0045-native-project-workbench.md)；面板/项目页与 `cluster_task list/view` 的日常事实使用统一 WorkCard/ProjectCard 投影；下文旧的 campaign 行/计数/预算投影用于技术诊断与旧深链过渡，不与 WorkCard 各算一套。字段与行为以 0045、`state-files.md`、`rest-api.md` 与当前实现为准。

来源：`lib/ledger.js` `campaignSummary()`、`lib/server.js` `campaignPayload()` / `nodeView()`、`lib/artifacts.js`；依据现行任务/证据/面板契约与 0045。

状态：`web/panel.js` 只做渲染与同源 POST，不再各自判断状态/注意力/动作可用性；`web/panel-model.js` 为纯投影层。

## 1. 边界

`dsh-plugin/web/panel-model.js` 是纯投影层：

- 零依赖，只使用 ECMAScript 内置对象；
- 不 import 宿主模块，不读 `window` / `document` / `fetch` / `localStorage`；
- 不发起请求、不写状态、不注册定时器；
- 不修改入参：返回新对象/新数组，未知字段原样透传；
- 所有函数对 `null` / 非对象输入返回 `null` 或安全默认（空列表、0）。

`web/panel.js` 与 `web/panel-model.js` 均由 `scripts/build_client.js` 打包进 `lib/client.js`（panel-model 作为 IIFE 命名空间内联，见构建脚本）；改任一源码都必须重建 `lib/client.js` 并通过 `--check`。

## 2. 导出签名

```js
export const PANEL_PROJECTION_VERSION = 1;

export function normalizeCampaign(raw, opts = { now }): CampaignProjection | null;
export function normalizeNode(raw): NodeProjection | null;
export function questionView(raw, opts = { now }): QuestionProjection | null;
export function approvalView(raw, opts = { now }): ApprovalProjection | null;
export function attentionCount(campaigns, opts): number;
export function campaignList(campaigns, { filter, sort }): CampaignProjection[];
export function formatModel(model): string;
export function formatTokens(value): string;
export function groupTopology(nodes, { limit }): TopologyGrouping;
export function filterNodes(nodes, filter): { nodes, filtered, total, matched, filter };
```

`opts.now` 用于测试注入时钟；缺省取 `Date.now()`。`normalizeCampaign` 的输出带 `projectionVersion: 1`，重复调用直接返回入参（幂等，避免列表渲染反复搬运）。

## 3. campaign 投影

### 3.1 透传字段

`id`、`objective`、`status`、`stage`、`topology`、`workspace`、`owner`、`singleInterface`、`createdAt`、`updatedAt`、`risk`、`missionComplete`、`blockedReason`、`awaitingReason`、`policyVersion`、`policy`、`autonomy`、`supervisor`、`approvalPlan`、`constraints`、`reports`、`deferredUnits`、`deferred`、`units`、`acceptedUnits`、`totalUnits`、`counts`、`tokens`、`nodeCount`，其余未知字段原样保留。

0013 新增透传：`projectOwner`、`projectOwnerId`、`projectOwnerName`、`projectOwnerRole`、`projectOwnerState`、`workspaceId`、`goalId`、`goalRevision`、`delivery`、`deliveryState`、`heartbeatAt`、`lastEventAt`、`openDuties`。缺字段一律 `null`/`0`，**不推断**。

`counts` 缺省时按 `nodes[]` 现算；`units` 允许 ledger 的 `"accepted/total"` 字符串，解析为 `acceptedUnits` / `totalUnits`。分母一律来自完整 campaign 摘要，不在面板侧重新推断（P1-9「真实分母」）。

### 3.2 派生字段

| 字段 | 规则 |
| --- | --- |
| `terminal` | `status ∈ {completed, cancelled}` |
| `statusKnown` | `status ∈ CAMPAIGN_STATUSES` |
| `readOnly` | `availableActions` 全部为 `kind: "read"` |
| `attentionReasons[]` | 非终态才有：`pending-approval`（warn）、`open-question`（warn）、`awaiting-human`（warn）、`blocked`（bad）、`deferred`（info）；每项含 `code/label/severity/count/actionable` |
| `openQuestions` | 有明细时 = 可操作问题数；只有计数时用摘要值；终态恒 0 |
| `pendingApprovals` | 有明细时 = 可操作审批请求数；只有计数时用摘要值；终态恒 0 |
| `questionDetailAvailable` | `questions` 数组是否随载荷下发 |
| `approvalDetailAvailable` | `approvals` / `approvalRequests` / `grants` 是否随载荷下发 |
| `approvalDetailMissing` | `!terminal && pendingApprovals > 0 && 可操作明细为 0`：明确「有计数但明细不可用」，不当成 0 |
| `deferredCount` | `deferredUnits.length`（`deferred` 兼容旧字段） |
| `availableActions[]` / `actionIds[]` | 见 §4 |
| `deliveryView` | `{state, evidenceHash, deliveredAt, acceptedAt, rejectedAt, note}`；`state` 双认：先认 `delivery.state`，再回落旧字段 `deliveryState`/`delivered`；都没有 → `null`（不臆造） |
| `p0` | `openDuties>0` 或存在 `kind:"p0" && ackState!=="acked"` 的汇报 → 红点（P0 独立高优通道，默认折叠不占主视图） |
| `projectOwnerView` | `{name, role, state, sessionId, lastSeenAt}`；在岗只看 `state`（`active` 即在岗），`lastSeenAt` 仅作「最近活动」展示、不告警；不再展示 `leaseUntil`/在岗倒计时/静默倒计时（2026-12-16 取消主项目负责人租约）。`projectOwner` 为 null 时按 `supervisor.sessionId` 兜底显示，标 `unregistered` |
| `dutyList` | 来自 `/api/state.duty.items[]`：`{id, kind, state, priority, workspaceId, campaignId, revision, attempts, createdAt, dueAt}`；`dueAt` 目前恒 `null`（服务端字段缺口，见 `rest-api.md` §8.7） |
| `projectionVersion` | 恒 `1` |

### 3.3 与服务端载荷的映射

`lib/server.js` `campaignPayload()` 已下发 `questions`（slice -20）、`reports`、`deferredUnits`、`approvals`（pending/grant/无状态，slice -20）、`constraints`、`supervisor`、`autonomy`；`lib/ledger.js` `campaignSummary()` 提供计数、分母与 `pendingApprovals` 但缺 `openQuestions`。投影层因此：

- 有明细 → 以明细为准（过期、已决项不计数）；
- 只有摘要计数 → 保留计数并标记 `*DetailAvailable=false`；
- 典型摘要场景 `pendingApprovals>0` 而 `approvalDetailMissing=true` 时，UI 必须提供「回会话处理」而不是假装没有待审批。

## 4. 动作可用性（P1-8）

所有动作来自 `ACTION_DEFS` 单一目录，`availableActions` 按固定顺序输出：读 → 导航 → 决策 → 控制 → 破坏性。

| id | 标签 | kind | 需确认 | 出现条件 |
| --- | --- | --- | --- | --- |
| `view` | 查看 | read | 否 | 恒有 |
| `view-ledger` | 查看账本 | read | 否 | 恒有 |
| `copy-id` | 复制 ID | read | 否 | 恒有 |
| `open-session` | 回到会话 | read | 否 | 有 supervisor / singleInterface / owner sessionId |
| `answer` | 回答 | decision | 否 | 非终态、已知状态、`openQuestions>0` |
| `approve` | 批准 | decision | 否 | 非终态、已知状态、`pendingApprovals>0` |
| `revise` | 要求调整 | decision | 否 | 同上 |
| `abandon` | 放弃 | decision | 否 | 同上 |
| `pause` | 暂停 | write | 否 | `running` / `listening` / `planned` |
| `resume` | 恢复 | write | 否 | `paused` |
| `retry` | 重试 | write | 否 | `blocked` |
| `add-constraint` | 补充约束 | write | 否 | `running` / `listening` / `planned` / `paused` / `blocked` |
| `view-delivered` | 待验收 | read | 否 | `deliveryView.state==="delivered"`（引导到会话回执，不在面板代签） |
| `cancel` | 取消 | write | 是 | 非终态已知状态 |
| `delete` | 删除 | write | 是 | `planned` / `paused` / `blocked` |

铁律：

- `completed` / `cancelled` 只读，即使载荷里残留 `pendingApprovals` / `openQuestions`；
- 未知 `status` 只读（失败关闭），不给 `answer` / `approve` / 写操作；
- 决策动作只由真实待办驱动，不由「当前状态看起来像要决策」推断；
- 破坏性动作 `cancel` / `delete` 必须 `requiresConfirm: true`，接线层负责二次确认。
- **面板不代签**：`accept`/`reject`/`ack` 不出现在 `ACTION_DEFS`，`view-delivered` 只做只读展示并提示「请在会话里回执」。
- `status="delivered"` 属已知状态、非终态：允许 `view`/`view-ledger`/`view-delivered`/`open-session`，不给 `pause`/`resume`/`retry`（等裁决，不是卡住）。

## 5. 决策项投影

### 5.1 问题

输入形状来自引擎 `keepQuestion`：`{id, kind, reversible, nodeId, state, askedAt, expiresAt, answer, answeredBy, answeredAt, closedAt?, closedReason?}`。

- `state`：`open` / `answered` / `defaulted` / `cancelled`；空值归一为 `unknown`，无法识别的状态原样保留（透明显示）；
- `stateLabel`：`待回答` / `已回答` / `已按默认值处理` / `已取消` / `状态未知`；
- `actionable = state === "open" && !expired`；`historical = !actionable`；
- 终态兜底：`completed` / `cancelled` campaign 上仍为 `open` 的历史问题投影为 `cancelled`（`stateLabel="已取消"`、`historical=true`、`actionable=false`），并给可读 `answer`（缺省「任务已结束，无需回答」）与 `answeredBy`（缺省 `system:campaign-terminal`）；不回写账本、不补事件；
- `expiresAt` 用 `<= now` 判定过期；缺少 `expiresAt` 视为未声明过期；
- 选项只接受显式 `{label, value?, effect}` 且 `effect ∈ approve/revise/abandon`，统一为 `optionViews`；旧字符串、缺 effect、非法 effect 不进入可点集合。原始 `options` 非空但全部不可用时，投影 `legacyOptions=true`，面板不渲染回答控件，改为提示回项目负责人会话。

### 5.2 审批

输入形状来自引擎 `approvalRequest` / `grant`（或 `detail.approvals` 投影）：`{requestId, action, scope, risk, state, inputHash, policyVersion, requestedAt, decidedAt, expiresAt, approver, approverKind?, selfDecided?, scopeAdjusted?, approvedScope?, scopeAdjustment?}`；`approvalRequest` 与人类 `grant` 都带 `approverKind`，`detail.approvals` 透出 `approverKind/selfDecided/scopeAdjusted/approvedScope`，面板据此归因，不靠猜。扁平 `grant` 只带 `grantedAt` 时，投影的 `requestedAt`/`decidedAt` 回退 `grantedAt`，历史时间列不再显示「—」；`pending`/`expired` 行没有 `grantedAt`，不受影响。

- `state` 归一为 `pending` / `granted` / `expired` / `revoked` / `selfDecided` / `denied` / `unknown`；
- `pending` 且 `expiresAt <= now` → `expired`；
- `grant` 的 `approver != "human"`、`approverKind != "human"` 且不以 `human:` 开头 → `selfDecided`（自主决定，不是人类授权）；`approverKind==="human"` 或 `approver` 以 `human:` 开头时保留 `granted`；`humanAuthorized = state==="granted" && 人类判定成立`；
- 只有 `pending` 的 `actionable = true`；已决、过期、历史项一律 `actionable = false`；
- 终态 campaign 上的残留请求降级为历史项。
- 行去重：归一为 `granted` 的请求行与同 `requestId` 的 grant 合并为一行；`grants` 按 `requestId || grantId || id` 保留首条。`detail.grants` 只取最近 20 条、`detail.approvalRequests` 最近 50 条，跨窗口的同一请求可能只显示其一。

## 6. 节点投影

透传并归一：`id`、`kind`、`phaseId`、`title`、`status`、`sessionId`、`sessionMode`、`deps`、`verifies`、`manualIds`、`manualHash`、`manualText`、`model`、`provider`、`modelReason`、`tokens`、`attempts`、`writeScope`、`result`、`envelope`、`artifacts`、`evidence`、`constraintChecks`、`verification`、`audit`、`summary`、`error`、`stopReason`、`acceptance`、`durationMs`、`startedAt`、`endedAt`，未知字段保留。`evidence` 归一为数组（`node.evidence || envelope.evidence || result.structured.evidence`），空值 → `[]`；元素为 `{title, hash, bytes}`（`title` 无则「证据」、截 300 字），面板显示 `title`，`hash` 渲染为 `sha256:` 前 12 位。

### 6.1 模型（`[object Object]` 回归点）

`normalizeModel` 兼容字符串、`{provider, model|id, family, label, tier, roles, origin}`；`formatModel` 输出：

- `"provider/model"`；
- `auto` / `origin:"auto"` → `"自动（provider/model）"`；
- 缺模型/无法识别/含 `[object Object]` → `"模型未定"`。

任何分支都不得把对象模板串进 DOM。

### 6.2 产物

状态归一为 `available` / `changed` / `missing` / `contentExpired`，并给出 `statusLabel`、`rawStatus`、`reusable`（仅 `available` 为真）。未知状态按 `missing` 处理（失败关闭），字符串产物按缺失路径处理。`stale = raw.stale || envelope.stale || 存在 changed 产物`。

### 6.3 验收标记

`acceptedRevision` / `acceptedVersion` / `executionRevision` 任一存在时生成 `acceptedAtVersion`：

- `accepted`：`当时版本 <rev> 已验收`；产物变化追加 ` · 产物已变化，需复验`；
- 无版本号：`当时版本（未记录） 已验收`；
- 非 `accepted` 但有验收痕迹：`当时版本 <rev> 曾验收，当前状态 <status>`。

### 6.4 节点筛选

`filterNodes(nodes, filter)` 返回 `{nodes, filtered, total, matched, filter}`：

- `filter` 支持字符串状态或 `{status, kind, phaseId|phase, q}`，数组表示多选；
- `all` / `*` / 空条件 → `filtered=false`（明确告诉 UI 这是全量视图）；
- 有有效条件且零命中 → `filtered=true` + `matched=0`，不静默回退全量。

## 7. 拓扑分桶（P1-9）

`groupTopology(nodes, {limit})` 按 `phaseId` 分桶，缺 `phaseId` 时按 `kind` 兜底：`unit/cell → p1`、`integrate → p2`、`verify → p3`、`audit → p4`，其余 `ungrouped`。分组顺序固定 `p1 → p2 → p3 → p4 → ungrouped`。

`limit` 是全局展示预算，采用跨组轮转分配，避免 p1 吃光预算导致 verify/audit 不可见。返回：

```js
{
  groups: [{ key, label, count, nodes, hidden }],
  hidden,          // 未展示节点总数
  truncated,       // hidden > 0
  sortKey: "phase",
  total
}
```

所有桶始终出现，`hidden` 显式记录未展开数量；接线层必须渲染「还有 N 个未展示」而不是丢弃节点。

## 8. 注意力计数

`attentionCount(campaigns)` = Σ 非终态 campaign 的 `pendingApprovals + openQuestions`（只算可操作项：未过期审批、`state==="open"` 且未过期问题）。终态 campaign 恒 0，即使载荷残留历史待办。

列表投影 `campaignList(campaigns, {filter, sort})`：

- `filter`：`all`（默认）/ `active`（非终态已知状态）/ `blocked` / `completed` / `attention`（可操作项 > 0），其余按精确 `status`；
- `sort`：`updated`（默认）/ `created` / `attention`，同值按 `id` 稳定排序；
- 返回新数组并保持输入顺序不变。

## 9. 不变量

1. **失败关闭**：未知 campaign 状态只读；未知 artifact 状态按缺失；未知问题状态不可操作；非人类 grant 不算人类授权。
2. **真实分母**：`units` / `acceptedUnits` / `totalUnits` 只来自完整摘要或明细，不从当前页节点数推断。
3. **不假装没有**：有计数无明细时保留 `approvalDetailMissing`；筛选、截断、隐藏均有显式字段。
4. **未知字段透传**：旧面板/新服务端混跑时不丢数据。
5. **幂等**：`normalizeCampaign` 对已投影对象直接返回；列表/计数可重复调用。
6. **纯函数**：无副作用、无全局、无 I/O；测试仅依赖 `node:test` / `node:assert`。

## 10. 测试覆盖

`dsh-plugin/tests/panel-model.test.js`（用例数以当前 `node --test tests/panel-model.test.js` 输出为准）覆盖：终态只读与历史项降级、最小载荷默认值、计数/分母兜底、注意力原因、动作矩阵（含未知状态与需确认动作）、审批明细重算与 `selfDecided`、问题过期、`attentionCount` 口径、列表筛选/排序/不变性、`formatModel` 的 `[object Object]` 回归、`formatTokens`、节点 artifact 归一与验收文案、拓扑轮转与 hidden、筛选器 `filtered` 语义、源码纯模块边界（零 import、零浏览器全局）。运行：

```bash
cd dsh-plugin && node --test tests/panel-model.test.js
```

## 10. 现行补充投影

- **案头（`state.decisionDesk`）**：`chairmanDeskModel({state,attention,now,loading})` 返回 `{source:"live"|"fallback",pending:{sign,ack,decide,accept},counts:{sign,ack,decide,accept,actionable},recent:{items,total,window,hasMore,available},notices:{...},degradedReason,warming,loading}`。live 仅在 `state.decisionDesk.version===1 && ready===true` 且结构完整时整体消费，不与 fallback 合并；fallback 从 attention、未确认 P0 报告与 duty 升级态派生，`ledgerProjected===false` 时 `recent.total=null` 不伪造 0。报告确认卡与问题卡不生成复制回复模板，只保留「面板确认已读」（`POST /api/reports/ack`）、「去面板回答」「去面板签字」等直接面板入口；若仍保留交付验收的人类自然语言草稿（如 `buildDeliveryDraft`），它只是只读展示文本，不自动提交、不调用工具、不代签。`deskSafeTitle` 做 NFKC/控制符/方向符/路径/密钥/campaignId/会话 ID 等净化。前台净化为展示层二次防护，后端另有安全净化。
- **团队/原生子代理视图**：`teamView(team,node)` 对受管团队做归一/截断并抹除完整会话 ID；仅 `surface.ok===true/false/缺失` 映射为 `ok/failed/missing` 三态，`failed` 才显示脱敏错误。`nativeSubagentsView` 白名单归一数值（可为 null，不伪造 0）、去控制符/绝对路径，仅元数据；存活驻留与正在执行口径不混。
- **项目总览/工作台**：`/api/state` 与 `/api/workbench` 提供 `workbench/workCards/tasks/projects`（只读派生；失败时 `workbench:null`、数组为空，不拖垮整页）；`/api/workbench` 首屏只返回项目级摘要与所需注意力项，不构建完整 `workCards`；项目详情由 `/api/workbench/project` 懒加载。项目卡摘要/完整卡同源字段，摘要不渲染工作/团队/人工计数。
- **关闭收口投影**：工作卡 `closeout` 来自 `teams.json`/`assignment.closeout` 的白名单投影（字段见 `state-files.md`）；`phase/reason/rounds/maxRounds/waitDeadlineAt/reportId/reportEvidenceCount/followUpSkippedReason/settledAt/receipt{deliveryState,attempts,error}` 只读展示，不产生动作入口。
- **预算投影**：`campaigns[].budget` 为 `budgetSummary`（`enabled/status/source/limits/spent/buckets/coverage/softExceeded/hardTrip/tokenBudget/warnings/suggestions/adjustRevision/hardLimitEnforced` 等）；`spent.tokens` 与 `tokenBudget.spentTokens` 均为实时累计毛耗（含 cacheRead），`hardTrip/softExceeded.spentAtTrip` 是触限时点快照。`status` 区分 `ok|warning|soft_exceeded|exceeded_latched|exceeded_blocked|legacy_blocked|not_enabled`；未启用时 `enabled:false`。工具/面板同源，不各算一套。
- **运行期自检**：`/api/state.runtime` 只读投影 `{version,defaultsVersion,skillVersion,capabilities{...},skill:{status,installedVersion},skills:{"agent-cluster":{...},"prompt-craft":{...}}}`；`inspectSkill` 只读安装副本/marker，不写文件、不刷新。`skill.status`/`skills[*].status` 取值 `current|stale|locally_modified|other_instance|missing`。
- **状态/验收派生**：`/api/state` 行与 `/api/campaign` 详情提供同源 `category/acceptance/deliveryGate/blockedHistory/currentError/archive/currentDutyCount`；`nodeView` 提供 `currentError/lastError/retryHistory/derivedAcceptance/verdict/teamRole/teamSize/team`；`/api/state.duty` 提供 `closed/closedCount/closedLimit:50/closedTruncated`（`payload:null`）。`verified`/验收通过不写成真人 `accepted`。
- **原生工作池/项目卡**：`cluster_task list/view`、`/api/state.workbench` 与项目卡共享只读投影；`report` 写入的项目指标与项目卡种子见 `state-files.md`。
- **验证**：投影字段/行为以 `tests/panel-model.test.js`、`panel-source.test.js`、`workbench-dom.test.js` 等当前输出与隔离真机走查为准；未完成最终人类验收的能力不因本文视为已验收。
