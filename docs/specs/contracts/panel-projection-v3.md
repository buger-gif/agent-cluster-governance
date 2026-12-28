# 面板投影层 v3（panel-model.js）

> **最终简化版提示（2026-12-22）**：唯一权威是 [0045 — 原生项目工作台与简单任务流](../active/0045-native-project-workbench.md)；下文旧的 0044 过渡口径与段号若冲突，以 0045 全文为准。

> **0044 补充（2026-12-22，待实现验证）**：面板/项目页与 `cluster_task list/view` 的日常事实改用统一 WorkCard/ProjectCard 投影；本节之后的旧 campaign 行/计数/预算投影仍用于技术诊断与旧深链过渡，但不得与 WorkCard 各算一套。唯一字段权威是 active 0045 §5.1/§5.2；S1 已落盘 `lib/work-projection.js` 及 `/api/state` additive 切片，**尚未独立验收**。详见文末「0044 补充」。

来源：`docs/specs/proposed/0003-runtime-constraints-and-integration-hardening.md` P1-2 / P1-8 / P1-9；`docs/specs/contracts/result-envelope-v3.md`；`lib/ledger.js` `campaignSummary()`、`lib/server.js` `campaignPayload()` / `nodeView()`、`lib/artifacts.js`。

依据：W6-C1 实施单元（task-17）。契约冻结后，`web/panel.js` 只做渲染与同源 POST，不再各自判断状态/注意力/动作可用性。

状态：v3 实施单元 C1 冻结接口（2026-12-14）。接线（C2/C3）另行提交，本文件先固定字段与派生规则。

## 1. 边界

`dsh-plugin/web/panel-model.js` 是纯投影层：

- 零依赖，只使用 ECMAScript 内置对象；
- 不 import 宿主模块，不读 `window` / `document` / `fetch` / `localStorage`；
- 不发起请求、不写状态、不注册定时器；
- 不修改入参：返回新对象/新数组，未知字段原样透传；
- 所有函数对 `null` / 非对象输入返回 `null` 或安全默认（空列表、0）。

`web/panel.js` 不在本单元改动；`scripts/build_client.js` 仍只内联 `web/panel.js`，因此本模块暂不进入 `lib/client.js` 构建产物，接线由后续单元完成。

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

输入形状来自引擎 `keepQuestion`：`{id, kind, reversible, nodeId, state, askedAt, expiresAt, answer, answeredBy, answeredAt, closedAt?, closedReason?}`（W22 终态关闭追加 `closedAt`/`closedReason`）。

- `state`：`open` / `answered` / `defaulted` / `cancelled`；空值归一为 `unknown`，无法识别的状态原样保留（透明显示）；
- `stateLabel`：`待回答` / `已回答` / `已按默认值处理` / `已取消` / `状态未知`；
- `actionable = state === "open" && !expired`；`historical = !actionable`；
- 终态兜底（W22）：`completed` / `cancelled` campaign 上仍为 `open` 的历史问题投影为 `cancelled`（`stateLabel="已取消"`、`historical=true`、`actionable=false`），并给可读 `answer`（缺省「任务已结束，无需回答」）与 `answeredBy`（缺省 `system:campaign-terminal`）；不回写账本、不补事件；
- `expiresAt` 用 `<= now` 判定过期；缺少 `expiresAt` 视为未声明过期；
- 选项兼容 `{label, value, effect}` 与裸字符串，统一为 `optionViews`。

### 5.2 审批

输入形状来自引擎 `approvalRequest` / `grant`（或 `detail.approvals` 投影）：`{requestId, action, scope, risk, state, inputHash, policyVersion, requestedAt, decidedAt, expiresAt, approver, approverKind?, selfDecided?, scopeAdjusted?, approvedScope?, scopeAdjustment?}`；`approvalRequest` 与人类 `grant` 都带 `approverKind`（W21f：值为 `human`，并带 `selfDecided:false`），`detail.approvals` 透出 `approverKind/selfDecided/scopeAdjusted/approvedScope`（W21e），面板据此归因，不靠猜。扁平 `grant` 只带 `grantedAt` 时，投影的 `requestedAt`/`decidedAt` 回退 `grantedAt`（W22，`web/panel-model.js:266-268`），历史时间列不再显示「—」；`pending`/`expired` 行没有 `grantedAt`，不受影响。

- `state` 归一为 `pending` / `granted` / `expired` / `revoked` / `selfDecided` / `denied` / `unknown`；
- `pending` 且 `expiresAt <= now` → `expired`；
- `grant` 的 `approver != "human"`、`approverKind != "human"` 且不以 `human:` 开头 → `selfDecided`（自主决定，不是人类授权）；`approverKind==="human"` 或 `approver` 以 `human:` 开头时保留 `granted`（W21：approver 存 principalId，不得误标）；`humanAuthorized = state==="granted" && 人类判定成立`；
- 只有 `pending` 的 `actionable = true`；已决、过期、历史项一律 `actionable = false`；
- 终态 campaign 上的残留请求降级为历史项。
- 行去重（W22）：归一为 `granted` 的请求行与同 `requestId` 的 grant 合并为一行；`grants` 按 `requestId || grantId || id` 保留首条。`detail.grants` 只取最近 20 条、`detail.approvalRequests` 最近 50 条，跨窗口的同一请求可能只显示其一。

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

`dsh-plugin/tests/panel-model.test.js`（39 个用例）覆盖：终态只读与历史项降级、最小载荷默认值、计数/分母兜底、注意力原因、动作矩阵（含未知状态与需确认动作）、审批明细重算与 `selfDecided`、问题过期、`attentionCount` 口径、列表筛选/排序/不变性、`formatModel` 的 `[object Object]` 回归、`formatTokens`、节点 artifact 归一与验收文案、拓扑轮转与 hidden、筛选器 `filtered` 语义、源码纯模块边界（零 import、零浏览器全局）。运行：

```bash
cd dsh-plugin && node --test tests/panel-model.test.js
```

## 补充：W60 派工与经营口径投影（0015 B3/D/W60，2026-12-17）

纯展示派生函数（`web/panel-model.js`，仍为零 import、无副作用、无 I/O）；缺失/非法字段一律不渲染或降级，不告警、不改服务端事实。

- **campaign 卡 `dispatch-chip`**：`dispatchChipView(campaign.dispatch)` → `{concurrency, maxParallel, verificationMode, label, text}`。`dispatch` 缺失/null、`concurrency` 非数字或缺 `verificationMode` 时返回 `null`（整枚 chip 不渲染）。文案固定：有 `maxParallel` → `派工：并发 ${concurrency}（上限 ${maxParallel}）· 验收 ${label}`，缺失 → `派工：并发 ${concurrency} · 验收 ${label}`。`verificationMode` 只做固定映射 `independent→独立`、`lead-self→自验`、`unspecified→未指定`，未登记取值原样展示不伪造。DOM：`<span class="ac-chip ac-card-dispatch" data-field="dispatch-chip" data-dispatch-mode="…">`，紧邻拓扑/权限 chip。
- **项目负责人卡占用行**（W63 修订，取代「占用：未知」）：`occupancyView(occupancy)` → `{state, text, available, busyForMinutes, busyMinutes, nudges, sampleSeconds}`；`occupancy` 缺失/null/非对象返回 `null`（整行不渲染，兼容旧服务端）。`state="busy"` → `available:true`，`占用：执行中约 X 分钟 · 本次运行忙 Y 分钟 · 提醒 N 次（60s 采样估算）`（采样秒数取 `sampleIntervalMs`，默认 60）；`idle` → `available:true`，`占用：空闲 · 本次运行忙 Y 分钟 · 提醒 N 次`；`unknown`/`unavailable`/其它非法 state → `{state, text:"", available:false, busyForMinutes:null, busyMinutes:null, nudges:null, sampleSeconds:null}`，面板据此整行隐藏，不推断、不编造占用数据。分钟向下取整。primary 行 `data-field="project-owner-occupancy" data-occupancy-scope="primary"`，temp 行 `data-occupancy-scope="temp"`；只展示不告警，无持久历史。文案是估算提示，不是绩效数据。
- **技术细节 `economy-block`**：`economyBlockView(state.economy)` → `{version, title, rows[4], lines, sampleHint, acceptance, tokens}`；`economy` 缺失/null 整块不渲染。**W63 起只在面板「技术细节」（`dock.advanced=true`，项目负责人详情页 `renderLegacyList` 内）渲染一个 `economy-block`**（`renderEconomyBlock()`，`data-field="economy-block"`，可带 `data-economy-version`）；默认组织首页与默认详情页均不渲染（0 个），`state.economy` 缺失不渲染。W60 原文「只在技术细节」→ W61 曾改为「第一页组织页顶部置顶默认可见」→ W63 撤销置顶、回到技术细节内；纯文本、无图表、无颜色告警（不返回 tone）不变。标题 `经营口径（全库累计·节点 token，不含项目负责人/规划会话）`；四行：全验收率、每全验收单 token、cancelled token 占比、样本量。分母为 0/缺失时对应数值为 `—`（cancelled 单数仍列出）；每全验收单 token 形如 `已验收 token/已验收单数`，cancelled 占比形如 `cancelled token/全部 token = xx.x% · cancelled 单 N 个`；样本量 `settled=0 → 无验收单`、`0<settled<5 → 样本小（已结算 N 单）`、`settled>=5 → 已结算 N 单`。

## 补充：W61 项目负责人组织投影（0016，2026-12-17）

纯展示派生函数（`web/panel-model.js`，零 import、无副作用、无 I/O、不改入参；对 null/非对象/缺字段安全）。面板在 `dock.treeNodes[campaignId]` 持有节点缓存；名册字段透传见 `rest-api.md` §4.7，页面结构见 `panel-v3.md` §1.1/§1.2。

- **`shortSessionId(sessionId)`**：非字符串/空白 → `""`；否则 trim 后前 13 个字符（如 `session-3d550`）。只做展示，不参与归属，不伪造身份。
- **`projectOwnerCampaigns(projectOwner, campaigns)`**：按任务自身会话归属某项目负责人，返回 `updatedAt` 降序新数组（缺失/畸形时间排后，同时间按 id 升序）。归属只按 sessionId 精确判定（原串 trim，大小写敏感）：`supervisor.sessionId` 非空时只看它；否则 `projectOwner`/`owner`/`singleInterface` 的 sessionId（裸字符串或对象）任一命中即归属。`projectOwnerId`/name/workspaceId 不参与归属，不得用 live-primary 兜底。`projectOwner` 可为 entry（含 `.primary`）或 primary；无有效 sessionId/非法输入 → `[]`。结果经 `orgTaskView` 投影：`failed/rejected/accepted` 补正 `terminal:true`、`readOnly:true`（不改通用 `normalizeCampaign`）。
- **`projectOwnerOrgView(projectOwners, campaigns)`**：`projectOwners` 可传整个 `/api/state.projectOwners` 对象或 workspaces 数组。返回 `{projectOwners, unassigned, legacy, totals}`。在岗主线名册 = `primary` 为对象、`state==="active"` 且 `primary.sessionId` trim 后非空的条目，保持名册顺序（含 0 任务）；条目 `{key, workspacePath, workspaceId, primary(浅拷贝), projectOwnerId, sessionId, name, occupancy, objective, lastProgressAt, lastSeenAt, stats, tasks, active, ended, recentEnded, moreEnded}`：`key = workspacePath || workspaceId || projectOwnerId || sessionId`；`name = primary.name || primary.agentName || null`；`objective = primary.objective || ws.objective`；`lastProgressAt/lastSeenAt` primary 优先回落 ws；`tasks` 降序，`stats = taskStats(tasks)`，`active` = 非终态，`ended` = 终态，`recentEnded = ended.slice(0,3)`，`moreEnded = ended.length - recentEnded.length`。分区互斥：命中一个或多个 active primary → 计入相应项目负责人（同 sessionId 多工作区同时计入，异常数据）；未命中时含 active temp（`state==="active"` 或缺失）sessionId 的任务 → 仅计入 `totals.tempOwned`；有监工/兜底会话但非在岗 → `legacy`（按 `supervisor.sessionId`，其次 `projectOwner/owner/singleInterface` 首个非空兜底会话分组）；无任何会话线索 → `unassigned`。`legacy[]` 项 `{sessionId, short, tasks(降序), stats, latestAt, workspaces[], label}`（`workspaces` 为出现过的 path/id 升序去重；`latestAt` = 组内 `updatedAt/createdAt` 最大，全缺 null；组按 `latestAt` 降序、缺后置、同值 sessionId 升序）；`unassigned[]` 按 `updatedAt` 降序；非对象 campaign 忽略。`totals = {activeProjectOwners, campaigns, attributed, unassigned, legacy, legacyGroups, tempOwned}`，恒等：`campaigns = attributed + unassigned + legacy + tempOwned`、`attributed = Σ projectOwners[].tasks.length`（`unassigned/legacy` 为任务数、`legacyGroups` 为组数）。
- **终态口径（组织视图专用）**：`ORG_TERMINAL_STATUSES = completed/cancelled/failed/rejected/accepted`，或 `campaign.terminal===true`；其余（含 blocked/delivered/未知/旧状态）非终态。与通用 `TERMINAL_STATUSES`（仅 completed/cancelled）不同，仅用于组织投影，不改变通用归一、attention 与动作矩阵。W63 起同一函数以 `isOrgTerminalCampaign(campaign)` 导出供面板复用（同一集合，不另造第二套；`delivered` 非终态）。`taskStats`：`total`、`open`（非终态，含 blocked）、`blocked`（其中原始 `status==="blocked"` 子集）、`completed`、`cancelled`（原始 status 精确）、`other`（终态中非 completed/cancelled）、`nodes`（各任务 `nodes` 数字非负/数组长度，缺失 0 之和）；恒等 `total = open+completed+cancelled+other`、`open ≥ blocked`。
- **`filterProjectOwnerTasks(campaigns, filter)`**（W63 扩展）：`status` trim+小写，缺省 `all`（纯函数保留全量，旧调用兼容）；`all` 全部、`open` 非终态、**`ended` 全部终态（W63 新增，与 `open` 互补不交）**、`blocked/completed/cancelled` 及 `ORG_KNOWN_CAMPAIGN_STATUSES`（`CAMPAIGN_STATUS_SET` + delivered/failed/rejected/accepted）内其它具体状态精确匹配，未登记值按 `all` 不抛错；`q` trim 后大小写不敏感子串匹配 `objective/id/status/topology/workspace/blockedReason`（`searchableText` 对对象取字符串字段；不匹配节点正文/summary/会话内容）。返回 `updatedAt` 降序新数组；非法输入 → `[]`。面板 W63 起默认 `open`，chips 六个：`open/ended/blocked/all/completed/cancelled`；`other` 只计入 `all`/`ended`，`stats.other>0` 时旁注「其他终态 N（失败/拒绝/已验收）」（W61 原文「chips 五项/all 默认」已被取代）。
- **`leafWorkItems(projectOwner, campaigns, nodesByCampaign)`**：`campaigns` 传筛选后列表即只派生筛选后任务；内部先 `projectOwnerCampaigns`。`nodesByCampaign[id]` 可为节点数组或 `{loading,nodes}`（缺失/非数组跳过；加载中/失败的空数组不产生条目）。逐节点产出 `{campaignId, campaignStatus, campaignObjective, nodeId, kind, kindLabel, title, status, sessionId, nodeMode, summary, error, durationMs, tokens, startedAt, endedAt, updatedAt, hasSession}`：`kindLabel` unit→单元、verify→验收、integrate→集成，其它 kind 原样、空→「节点」（不按 kind 过滤）；`title` 原值（可空，面板回落）；`status` 缺省 `unknown`；`nodeMode = node.nodeMode || node.sessionMode`；`summary/error` 依次取 `node.summary/error`、`node.result.summary/error`，**不截断**（面板截断 140 字）；`durationMs` 仅非负有限数字否则 null；`tokens` 仅 `node.tokens` 为对象且 input/output 至少一项为数字时 `{input, output}`（另一项补 0、负数夹 0），否则 null；`updatedAt = node.updatedAt ?? campaign.updatedAt ?? null`；`hasSession` = trim 后 sessionId 非空。排序键 `endedAt || node.updatedAt || startedAt || campaign.updatedAt` 降序（缺失按 0 后置），同值按 campaignId、nodeId 升序。返回 `{items, total: items.length}`。
- **`filterLeafWork(items, filter)`**：`status` trim+小写，缺省 `all`；`all` 全部、`done`→completed/accepted、`failed`→failed/rejected/error、`pending`→pending/running/awaiting-human、其它精确匹配；`q` trim 后大小写不敏感匹配 `title/summary/campaignObjective/nodeId/campaignId`。保持输入顺序返回新数组。W61 面板未接 UI（保留为模型能力与单测覆盖）。
- **`projectOwnerDepartureView(projectOwners, campaigns, projectOwner)`**：返回 `{rosterEnded, legacy, total}`。`projectOwner` 兼容 entry/primary，取 sessionId/workspacePath/workspaceId/projectOwnerId（entry 优先，回落 primary）；`ref` 为空返回空集。匹配工作区 = `workspacePath` 或 `workspaceId` 相等的名册条目，未命中且 ref 有 sessionId 时按 `primary.sessionId` 回查；目标路径/ID 集合 = ref 自身 + 命中工作区的 path/id。`rosterEnded[]`：命中工作区 `ended[]` → `{role, roleLabel, label, projectOwnerId, sessionId, name, state, stateLabel, rawState, expiresAt, createdAt, occupancy}`（`roleLabel`：primary→正式项目负责人、temp→临时项目负责人、其它 role 原样/「项目负责人」；`state` 已映射：expired→已到期、revoked→已撤销、其它原样、空→null；`label=roleLabel`、`stateLabel=state`）。`legacy[]`：campaign 工作区命中目标（摘要 `workspace` 路径/`workspaceId`/原始 `workspacePath`），归属监工会话 = `supervisor.sessionId` 其次 `projectOwner.sessionId`（`owner/singleInterface` **不算**监工），非空、≠选中项目负责人的 sessionId、不属命中工作区的 active（或 state 缺失）temp，按监工 sessionId 分组 → `{sessionId, short, tasks, stats, latestAt, label:"历史监工/历届经办"}`（按 `latestAt` 降序、缺后置、同值 sessionId 升序）。`total = rosterEnded.length + legacy.length`（legacy 为组数）；无数据返回空数组与 0，不抛错、不推断任期/离职原因。
- **展示约定**：面板只从 `projectOwnerOrgView().projectOwners[].stats`/`filterProjectOwnerTasks`/`leafWorkItems`/`projectOwnerDepartureView` 取数，不在 UI 另算；缺失字段显示「—」/「未知」或省略，不补造；不展示 wave/构型理由/费用/绩效，不把节点 token 写成费用。`tests/panel-model.test.js` 覆盖以上函数的 happy path、空/旧载荷、输入不变性与边界；`panel-source` 的 9 条 W61 真实 DOM 集成覆盖渲染接线。

## 补充：W62 归档投影（0017，2026-12-17）

- **`projectOwnerOrgView(projectOwners, campaigns, archived = {})`**：第三参可选，`archived` 可为 `ui-hidden.json` 的 `hidden` 对象表、key 数组或 `Set`（缺省 `{}`；null/数字/字符串等按空集，不抛错）；key trim 后使用，忽略空串/含控制字符/超 1024 的项。active primary entry 的 `workspacePath` 或 `workspaceId` 命中归档键（或 `"s:"+sessionId` 命中）→ 移入返回的新字段 `archivedProjectOwners`（与 `projectOwners[]` 同形 entry，保留 stats/tasks/active/ended/recentEnded/moreEnded，名册原顺序）；未命中的可见 entry 仍在 `projectOwners[]`，顺序不变。
- **归属守恒**：每个合法 campaign 仍完整归属一次其 session 对应的 active primary entry（同 sessionId 多工作区异常口径照旧）；可见 entry 名下的任务只计入 `totals.attributed`，归档 entry 名下的任务只计入新字段 `totals.archivedTasks`；命中任一即不再进入 `tempOwned`/`legacy`/`unassigned`（归档项目负责人的任务绝不落入未归口或历史监工）。`totals.activeProjectOwners = project-owners.length`、`totals.archivedProjectOwners = archivedProjectOwners.length`；原有 `legacy/legacyGroups/tempOwned` 等字段口径不变，`campaigns = attributed + unassigned + legacy + tempOwned` 仍成立（`archivedTasks` 是原 attributed 槽位中归档项目负责人名下那部分的拆分计数；异常数据同一 sessionId 同时挂在可见与归档 entry 时两边各自计入）。
- **兼容性**：旧 2 参调用返回的 `project-owners/unassigned/legacy` 与所有既有计数不变，仅 `totals` additive 多出 `archivedProjectOwners: 0, archivedTasks: 0`（`panel-model.test.js` 既有 deepEqual 已同步）。`legacy` 的渲染层按 `hiddenWorkspaces` 过滤规则见 `panel-v3.md` W62 补充（模型不改 legacy 数据）；`pmProjectOwnerOrgView` 原样透传第三参，第一/第二页传安全对象表。
- **测试**：`tests/panel-model.test.js` 新增 W62 用例覆盖 2 参兼容、归档一个 active 项目负责人后可见/归档归属与 stats/tasks、totals.activeProjectOwners/attributed/archivedProjectOwners/archivedTasks 与守恒（含 tempOwned）、对象/数组/Set 与空白键、workspaceId 命中、`s:<sessionId>` 命中、未知隐藏 key 无影响、空/坏输入不抛、全归档；`panel-model` 95 pass / 21 suites，全量 gate 1472 tests / 70 suites 全绿。

## 补充：W63 注意力口径与占用中性化（0018，2026-12-17；supersedes 冲突的 W60/W61 展示口径）

- **终态单源**：`ORG_TERMINAL_STATUSES = completed/cancelled/failed/rejected/accepted`；`isTerminalCampaign(campaign)` = `terminal===true` 或 status（trim+小写）在集合内，非对象 false；新增导出 `isOrgTerminalCampaign(campaign)` 直接复用同一函数（不另造状态集、只读、不改入参）。`delivered`、`blocked`、未知状态非终态。通用 `TERMINAL_STATUSES`/`normalizeCampaign`/`attentionCount` 未改。
- **`filterProjectOwnerTasks`**：纯函数缺省仍 `all`；新增 `status:"ended"` = 全部终态（含 `terminal:true`，与 `open` 互补不交）；`q` 与 `updatedAt` 降序排序不变；`blocked/completed/cancelled` 仍按原始 status 精确匹配，`failed/rejected/accepted` 通过 `ended`/`all`（或对应具体状态）进入。面板 UI 默认 `open`；详情状态筛选为 6 个 chips（在办 `open`/已结束 `ended`/受阻 `blocked`/全部 `all`/已完成 `completed`/已取消 `cancelled`），无 `detail-ended:` 折叠键。
- **面板展示聚合 `orgTaskStats(entry)`**（`panel.js` 内部，不导出到模型、不改 `projectOwnerOrgView().stats`）：`open = entry.active.length`（非终态，含 `blocked`/`delivered`）；`blocked = active` 中原始 status 为 `blocked` 的个数；`pending = Σ active (pendingApprovals + openQuestions)`（只计在办，非数字按 0）；`ended = entry.ended.length`；`total = open + ended`。项目负责人卡 `org-project-owner-stats`「在办 X [· 受阻 Y] [· 待拍板 N] [· 已结束 Z]」（0 值项省略）；级别栏 `org-level-attention` 的待拍板改用 `attentionNumber()`（与服务端 `attention.actionable`/`attentionCount` 同源），汇总 `Σopen/Σblocked/Σended`。已结束任务残留的待办不计入任何「待拍板」。
- **`occupancyView(occupancy)`**：busy → `{state:"busy", text:<原执行中文案>, available:true, busyForMinutes, busyMinutes, nudges, sampleSeconds}`；idle → `{state:"idle", text:<原空闲文案>, available:true, busyForMinutes:null, busyMinutes, nudges, sampleSeconds}`；unknown/unavailable/其它非法 state → `{state:<原值>, text:"", available:false, busyForMinutes:null, busyMinutes:null, nudges:null, sampleSeconds:null}`；缺失/null/非对象仍 `null`。分钟向下取整等 W60 口径不变。面板 `orgOccupancyAvailable(view)` 仅 `available===true && state∈{busy,idle} && text` 为真才渲染占用行；`unknown/unavailable` 或旧模型无 `available` 一律整行隐藏，不再出现「占用：未知」。**旧单测兼容**：`panel-model.test.js` 的 occupancy 用例改为断言 `available:false`/`text:""`/不含「未知」；面板对旧服务端 `null` 与 `unknown` 均不抛错。
- **面板展示边界**：`projectOwnerOrgView`/`taskStats`/`leafWorkItems`/`projectOwnerDepartureView`/`projectOwnerCampaigns`/`shortSessionId` 的投影字段与归属守恒不变；`leafWorkItems` 的 W63 差异只在接线层——只为筛选后/已加载任务派生（默认仅非终态，终态节点显式展开后才有数据），默认 8 条与 `leaf-truncated-note` 口径不变；`projectOwnerDepartureView` 不变，面板在两组皆空时整块不挂载（返回 `null`）。
- **接线口径（最终确认）**：项目负责人卡统计行仅在 `counts.total>0` 时渲染（0 任务不显示；0 在办有已结束显示「在办 0 · 已结束 E」）；`leaf-work` 仅在 `filtered.length>0` 时挂载，默认 `open` 只由在办任务已加载节点派生，终态不预取节点，只有用户在 `ended/all` 中显式展开某终态任务（`detailTaskOpen[id]===true` 触发按需加载）后，其节点才可能进入该筛选下的末端工作；`model` 的 `leafWorkItems` 逻辑未变。
- **经济口径块位置**：`economyBlockView(state.economy)` 模型投影不变；W63 起默认组织页不挂载 `economy-block`，只在 `dock.advanced=true` 展开项目负责人详情技术细节时渲染一个，`economy` 缺失不渲染。
- **测试**：`panel-model.test.js` **96 pass / 21 suites**（W62 95 + 新增 `ended` 终态桶用例、改写 occupancy 未知用例）；`panel-source.test.js` **150 pass / 44 suites**（W62 143；W63 共新增 7 条：5 条主项 + R1/R2 2 条终版回归）；全量 `gate.sh --quick` **1480 tests / 70 suites / 1480 pass / 0 fail**；`lib/client.js` 终版重建 **636795 bytes**（18:56；SHA-256 `eef1772b…a63bce`；较上一版仅增通知 sticky 规则与 panel-source 静态断言）。终版 R1/R2 仅涉及 `panel.js` 展示接线、模型口径不变：7 种组织折叠的 `details`/`summary` 显式 `aria-expanded` 同步（R1）；`setWorkspaceHidden` 成功分支当帧更新 `hiddenWorkspaces`/`uiHiddenCorrupt` 并重绘（R2），坏种子归档后提示不滞留。隔离实例真机走查首轮主项全部 PASS（R1/R2 修复前）（economy 仅详情技术细节 1 处、rawPaint/rawAll/titleHits/ariaHits 全 0 含高级技术区、唯一会话入口详情头、中文徽标、0 任务/0 在办卡与窄屏、坏表归档重写与恢复；详见 0018 §5/§8）。**终版定向真机复验（isolated-smoker，636795B，隔离实例 PID50036 已清理）R1/R2 均 PASS**：R1——七种组织折叠（B/未归口/历史/归档）的 `details`+`summary` 显式 `aria-expanded` 均 false→true→false，34px 严格单行并跨轮询保持未回退；R2——坏种子点归档确认当帧 cards=2、红损坏提示 0、绿色成功通知 rect=[300,28,1115,30]、bottom=58≤900、`inViewport:true`、`position:sticky`（截图 v4-05-r2-hotfix-green-notice-visible-1440.jpg），约 4.0s 自动消失；真实点恢复→cards=3、red=0、绿色通知同样视口内可见（v4-06），服务端 `hiddenWorkspaces:{}`、`uiHiddenCorrupt:false`；恢复后桌面三卡正常（W162/A674/B207 自然高顶对齐），390×844 三卡宽 281、无横向溢出（v4-08/v4-09）；高级技术区 raw=0 结论仍成立；三点菜单/ellipsis NOT_EXERCISED 保留。**通知可见性 sticky 热修（终版 636795B；较上一版仅增该规则与 panel-source 静态断言）**：`orgW63Css()` 顶部追加 `.ac-root-page > .ac-notice{position:sticky;top:8px;z-index:40;box-shadow:0 4px 14px rgba(0,0,0,.10);margin-top:0}`，保证坏种子归档（cards=2）与恢复（cards=3）后的绿色成功通知留在视口内；`panel-source` 150 pass、`panel-model` 96 pass、gate 1480/70 不变。三点菜单/ellipsis 在当前组织/详情 DOM 不存在，记为 NOT_EXERCISED（非回归）。详见 `docs/specs/archive/0018-attention-separation-and-neutral-baseline.md`。

## W64 补充（2026-12-17，0019 一核五层；纯前端派生，零后端字段变更）

- **新增纯函数**（`web/panel-model.js` 末尾，UMD 导出，不改 W61–W63 函数返回）：`groupKeyOf(rawKey)`（固定 15 字符 opaque，groupKey 格式 `/^g[0-9a-z]{14}$/`）、`buildOrgHash(route)`、`parseOrgHash(hash)`、`isOrgIntentHash(hash)`、`resolveGroupByHash(view,hashKey,keyFn)`、`orgRouteNext(input)`、`groupDisplayName(entry)`、`groupDirectoryViewModel(view,filter)`、`groupLayersView(entry,ctx)`、`groupAssuranceView(entry,nodesByCampaign,duty)`、`groupCommsView(entry,duty)`、`groupS2View(entry,ctx)`。`projectOwnerOrgView/isOrgTerminalCampaign/occupancyView/filterProjectOwnerTasks/taskStats/leafWorkItems/projectOwnerDepartureView` 等原有投影字段与归属守恒不变。
- **分组与入口输入**：`groupKeyOf` 输入 `entry.key`（原始工作区/会话标识，仅计算不可逆 hash，不进 DOM/持久化原文）；`resolveGroupByHash` 只在 `projectOwnerOrgView.project-owners/archivedProjectOwners` 内收集候选；不读 `state.attention/queue/seat` 深对象。归属仍按会话口径 `projectOwnerOrgView`（不是 `/api/state.campaigns[].projectOwner` 的 workspaceId 口径）；未归口/历史监工/临时项目负责人任务不进入事业群专属页（temp 仅 S4 展示）。
- **分层投影**：`groupDirectoryViewModel` 返回目录三态（active/archived/all）+ 活跃度（any/open/idle/blocked）+ 关键词过滤与计数，卡片只含展示名、人数/在办/受阻/待拍板等由 entry 任务派生的计数；`待拍板` 只计本组非终态任务的 `pendingApprovals+openQuestions`。`groupLayersView` 返回 `{s5,s4,s3,s1,base,s2}`：S5 静态规则卡；S4 在岗 primary + 未过期 temp（脱敏可读名）；S3 本组任务卡（仅真实摘要字段：objective 安全文本、status/stage/topology/units/acceptedUnits/totalUnits/tokens/updatedAt/blocked/reports/监督摘要等；默认只显示非终态含 blocked/delivered，终态只在 ended 页签单行摘要）；S1 只从已加载 `nodesByCampaign` 取节点；base 底座见下；S2 `groupS2View` 只读节点现有字段，未投影的队列位次/容量/超时/租约/心跳等明确「未投影/暂无数据」，全局 capacity 必须标「实例级（全局）」。
- **S3* 已记录独立验收**：`groupAssuranceView(entry,nodesByCampaign,duty)` 只从已加载 verify 节点记录（非 pending、存在 `verification`）与被验单元的配对派生「已记录独立验收（按 verify 节点记录派生）」；不把 audit/汇报文本当验收结论；无记录整栏淡灰单行；独立模型家族校验固定 `接口未投影`/`暂无数据`（不伪造通过）。
- **报告窗口口径**：`w64ReportTotals(task)` 仅接受原始数值三元组 `{total,pending,failed}`（`task.reportCounts`/`task.reports` 对象或预投影 `w64.reportTotals`；`w64.reports===false` 明确未投影→null）；每任务最多保留 `W64_REPORT_LIMIT=50` 条（保留窗口，非累计/非全量，不展示正文）。单任务 `reportsText`：`保留报告 ${total} 条（每任务最多保留 50 条）· 待回执 ${pending} · 失败 ${failed}`；缺失 → `未投影`。`groupCommsView` 对本组所有任务摘要求和；任一任务缺失 → 组级「未投影」；`pending` 含义沿用摘要口径（含未记录投递状态/重试中），`failed` 为投递失败；催办 K 由 duty 只读计数。不声称实时聊天/已读回执。
- **底座 verified 三态与 hash**：`w64BaseView` 仅 `ctx.verified===true` 为 true、`===false` 为 false、其余（undefined/null/非 boolean）→ null「本次未加载」。true → ok 语气「账本：最近 <windowSize> 条窗口未发现断链（整链校验入口未开放）· 已登记 <ledgerTotal 或 未投影> 条」；若 `ledger` 非空再附「窗口末条头 hash」= `ledger[last].hash` 前 8 位+…，并明示取自返回窗口末条、非独立 head；false → danger「账本：窗口验链未通过」；null → muted「账本：本次未加载」。`totalLabel` 在 verified true 时取 `ledgerTotal`（非法→未投影），null 时「本次未加载/未投影」。策略版本固定「接口未投影」；检查点/实时心跳标暂无数据/未投影；证据计数只数窗口内 `verification.applied`；tokens 标「已登记节点用量之和（非费用账单）」。不将窗口 boolean 冒充整链证明。
- **隐私两级**：见 `panel-v3.md` W64 补充（W65 热修后最终口径）——可见文本/title/aria-label/hash/sessionStorage 不露完整 sessionId 或 `projectOwner_…`、原始 `session-…` 界面串、任务短 ID、路径、长正文；原生深链 `href` 保留（`dsh-app://app/chat/session-…`，功能必需），`sessionLink.title` 固定「在 DSH 原生会话中打开」；节点/排障 `data-*` 不写短 session；DOM `data-*` 仅旧白名单 + `data-group-key`；`groupKeyOf` 不可逆非加密；不展示 `w64` 原文。
- **测试**：W64 时点 `panel-model.test.js` 128 pass、`panel-source.test.js` 157 pass（历史口径）；终版 `panel-model.test.js` **146 pass**、`panel-source.test.js` **170 pass**、`panel.test.js` **5 pass**（W65A 合计 321），`decision-desk.test.js` **8 pass**；全量 1561/82、client 838189 bytes。W64 新增模型用例覆盖 groupKey 确定性/格式/不可逆、build/parse/isOrgIntent、resolve 候选、routeNext 全分支与 normalization、目录筛选/计数、五层空态/缺失未投影、S3* verify 派生、报告窗口缺失、verified 三态/hash 截取、协作动态缺失、S2 未投影、隐私脱敏。

## W65 补充（2026-12-17，0020 人类委托人案头；红队修复后终版）

- **新增纯函数与输出字段**（`web/panel-model.js` 末尾，UMD 导出；总 3842 行，W65 约 +1020）：`chairmanDeskModel(input)`（L1091）、`buildReportAckReply(item)`（L520）、`buildQuestionReply(item,option)`（L537）、`buildDeliveryDraft(item,{verdict,reason})`（L582）、`classifyDecisionEntry(entry,campaignTitle="")`、`recentDecisionsFromLedger(ledger,campaigns,{now})`（L488）、`deskSafeTitle(value)`（L320，红队强化）、`deskKey(kind,campaignId,itemId)`（L372）。模型输出 `{source:"live"|"fallback",pending:{sign,ack,decide,accept},counts:{sign,ack,decide,actionable},recent:{items,total,window,hasMore,available?,windowLimit?,ready?,ledgerReady?},notices:{...},degradedReason,warming,loading}`；live 时 `recent.window="decisionDesk"`、`recentLimit=30`、`total=返回人类条数`、`hasMore=decisionDesk.recentHasMore`；fallback 时 `window="last100"`、只读 `state.ledger` 最后 ≤100 条；`ledgerProjected===false` 或模型异常时 `total=null` 不伪造 0。`counts.actionable`=四桶之和（面板「待决策」徽标用）。
- **live/fallback 选取规则**：`state.decisionDesk` 必须 `version===1 && ready===true` 且 `pending.{sign,ack,decide,accept}` 皆数组、`counts.{sign,ack,decide,accept,actionable}` 皆有限 number、`recentDecisions` 数组，否则 fallback。live 整体消费（不引入 duty/attention/last100 条目，避免重复/过期回流）；fallback 才由 `attention` 明细（非终态、actionable approvals/questions，签字类进 sign、其余 decide）、**`campaign.reports[]` 每条未确认 P0 + duty `p0.unacked` 升级态合并**、摘要 `delivered` 交付候选（进 accept）和 last100 ledger 组合；`approvalDetailMissing` 只提示「明细未返回」不显示可批错觉。live pending 保留服务端真实 kind：`ack`/`accept`（模型对别名 report/delivery 兼容归一）；字段只透传白名单（title 再经 `deskSafeTitle`，options label 再净化限宽，ID 校验），不输出任何正文/路径/sessionId/原始 projectOwner_/session ID/principalId/messageId/evidence/scope/answer。模板对象仅存展示所需的合规字段，明文仅用于 `<pre>.textContent`，不落 `data-*`/title/aria-label/log。`deskKey` 生成 DOM 用 opaque key。
- **红队 W65A 修复（P0-1/P1-1/P2-1）**：① `deskSafeTitle`（`deskLabel` 同源）为前端 fallback 标题/选项标签统一净化器：NFKC、删控制/零宽/方向符、剥 `scheme://` 与 `javascript:/data:/mailto:` 等、真实 campaignId `c\d{14}-[0-9a-f]{6}`、session/UUID/邮箱/`sk-`/`ghp_`/`AKIA`/Bearer/password=，并按空白切 token 整段剥除任何含 `/`、`\`、`~` 的片段（中文紧邻、相对路径、全角斜杠、Windows 盘符）；偏短/空→「未命名任务」（≤40 显示宽）。例：`读取/Users/alice/company-secret/roadmap.txt 后汇报`→`后汇报`；`任务 c20261217100941-13d032 清理完毕`→`清理完毕`。ack 标题优先净化后的 `campaign.objective`，空再净化 `report.title`；fallback `question.options` 标签同样净化；只进安全文本。② fallback ack 从 `campaign.reports` 纳入每条未确认 P0：`r.id` 优先兼容旧 `reportId`；acked/superseded/非 p0/未知 ackState 不纳入；duty 升级态按 reportId 合并；`ackUnblocks` 仅当该报告自身 `ackState==="gate-blocked"` 且整单 `blocked.code==="REPORT_GATE"`（同任务多 P0 只有对应 gate-blocked 那条 true）；duty-only/找不到报告/报告已非待确认保守 `ackState:"unacked"`、`ackUnblocks:false`。本地过滤 `deskFilterFallbackAcks` 确认成功即把 `campaign.reports` 对应报告标 acked、只移除当前卡，不误伤同单其他 P0，不发 `/api/control` retry；DOM 回归覆盖同任务 2 P0+duty-only 另 1 份，确认 rep-A 仅剩 rep-B/rep-D1。③ `buildQuestionReply` 严格白名单见下。
- **模板白名单（终版）**：P0 `buildReportAckReply` **不因 `ackDeadline<=now` 隐藏**（到期只展示已到期/停批计时）；仅 `ackState ∈ undefined|null|"unacked"|"gate-blocked"` 且 `actionable!==false && acked!==true && superseded!==true`（kind 属 report/ack/p0/p0-ack/p0.unacked、合法 campaignId/reportId）才返回逐字模板；`weird/0/""/acked/superseded/finalized/expired`、跨桶 kind、`actionable:false`、已确认标记一律 null。普通问题仅 question、`actionable!==false`、`whyCode!=="irreversible-sign"`、`signing` 只缺省/null/false、`reversible===true` 严格布尔、`deferral` 只缺省/null/false、`canConversationDraft!==false`、未过期、选项属真实 options 才出草稿；`reversible` 缺失/`"true"`/false 等 fail-closed；无 `canConversationDraft` 的旧普通可逆问题仍可出草稿；R3/审批/签字问题无模板。验收草稿仅文本、`reason` 清理控制/零宽/方向符并限 80 字符，空原因用占位。**复制模板只用于 report/ack 确认回复，不自动 ack、不发 `/api/control`**。
- **最近拍板**：live 只保留 `isHumanDecision===true` 且 kind∈approval/question/report/delivery（模型白名单 `DESK_KINDS`）、result∈approved/revised/abandoned/answered/acked/accepted/rejected、actorKind∈human/projectOwner/system/unknown、via∈panel/conversation/legacy/self/unknown、合法 seq/at/campaignId 的条目，最多 30；`getDecisionDesk.recentDecisions` 仅含人类（self-decided 不入 live，只有纯函数 `classifyDecisionEntry` 可为测试标 projectOwner/system/auto）；self/自动不进列表、不计人类拍板数。fallback `recentDecisionsFromLedger` 只读白名单既有 ledger 事件并输出 display 项（`approval.granted` 人类 actor→panel、非 human actor 不认、无 actor 且 approver 人类→legacy；`approval.self-decided`→projectOwner/self 非人类；`question.answered` 人类 actor 或旧 by human/owner/user→panel，其余 projectOwner/system/unknown 非人类；`campaign.report.acked` via=conversation 或 ackBy human:message→conversation，`user:*` 无原生证据→unknown，human/owner/user→panel，其余 unknown；`campaign.accepted/rejected` `user:*` 仅带 messageId 才 conversation，无→unknown；human/owner/user 有 messageId→conversation 否则 panel；未知 kind 丢弃）。`recent.total` 为本次窗口内人类条数；fallback 各条保留来源分类，仅人类进 items（live 同）。
- **W65B 真后端来源字段**：`state.decisionDesk` 形状/枚举/排序/缓存见 `rest-api.md` W65 补充。要点：`pending` 已按 sign→ack→decide→accept 排序，模型 `deskSortBucket` 再做稳定兜底；`recentDecisions` 服务端已是人类白名单投影（无正文），前端二次白名单。`recentHasMore=false` 且 ready 空数组是「全历史无人类拍板」的权威空态；fallback 空只代表窗口内，UI 注明「当前仅统计最近 100 条账本事件」，不推断无历史。
- **W65 测试与终版口径（lead 亲自复跑 `gate.sh --quick` 全绿）**：`panel-model.test.js` **146 pass**（W65 起 +772 行；含红队回归 `describe("W65A 红队回归：净化器、fallback P0 多报告与白名单")`：净化器路径/密钥/campaignId/全角斜杠/Windows 盘符、过期 gate-blocked 与过期 unacked r385 仍出模板、fallback 多 P0 与 duty-only 保守、`ackState` 白名单与失效标志、`buildQuestionReply` 严格布尔/怪值、旧普通可逆问题兼容）；`panel-source.test.js` **170 pass**（W65 起 +882 行；含首屏位置、四桶渲染、模板/无模板、过期 unacked/旧 null DOM `<pre>`/复制回复/面板确认已读/看任务、fallback 多 P0/duty-only 与单条确认本地同步、复制三路径、ack 成功/已确认/409、时间线点击/展开/空态、live/fallback、响应式 CSS/ARIA、隐私 DOM）；`panel.test.js` **5 pass**；W65A 合计 **146+170+5=321 pass**；新增 `decision-desk.test.js` **8 pass**；全量 **1561 tests / 1561 pass / 0 fail / 82 suites**；`lib/client.js` **838189 bytes**（SHA-256 前缀 `966a00c1ef7838c94de3c612`；HEAD `3f9868b` + 未提交工作树）。更早的中间构建数字不再作为最终口径。**最终隔离 smoke（isolated-smoker；最终 client 838189 B，SHA-256 前缀 `966a00c1ef7838c94de3c612`；HEAD `3f9868b` + 未提交工作树；隔离实例 `ac-smoke-20261217-213338`，PID 48131，端口 58287，临时 DSH_HOME `/tmp/ac-w65-20261217-213338/home`，已 SIGTERM/清理，主实例未碰；证据 `/tmp/ac-w65-20261217-213338/evidence/REPORT-final-838189.md`、`final-fallback-assertions.json`、`final-state-r385-fixture2.json`）**：① **V1 最终版 live：部分 PASS**——最终版下 r385 待回执卡 **NOT_EXERCISED**：r385 先前已在隔离克隆中被旧版确认，最终重建从只读快照恢复时 `counts.ack=0`，未观察到最终版待回执原生 live 卡（非产品 FAIL；830018/831623 版本曾 PASS）；最终版真实待拍板签字卡显示正常、「最近拍板」3 条均人类/面板。② **V2 fallback：PASS**——仅用浏览器内存 fetch 响应拦截移除 `decisionDesk` 并注入合成夹具后点真实「刷新」；P0 标题敏感路径/真实 campaignId/原始 session 全剔除，只显示「核对交付证据」，原始 ID 仅在复制回复 `<pre>`；真实形状 gate-blocked P0（`campaignId=c20261217210959-a1b2c3`、`reportId=rep-1797515399000`）识别为待回执卡，有「复制回复」、aria-label「复制回复给项目负责人」、「面板确认已读」、「看任务」及提示「确认后引擎将清除该汇报闸门并续跑。」；duty-only 旧格式 `c20261217211000-d4e5f6` 明确「确认只记回执，不会自动解封任务…」，无「确认即解闸」承诺。③ **V3 375px 窄屏：NOT_EXERCISED**——真实浏览器无法精准模拟窄视口，时间窗内未硬凑；桌面无横向溢出不能替代。**其余 NOT_EXERCISED**：390px 窄屏、归档直达/恢复/切组/F5/Back-Forward、W65 其余 decide/accept 桶与旧服务降级未逐项真机。红队 `w65-redteam` 复核关闭（P0-1/P1-1/P2-1 全闭环，无新增必须修缺陷；红队亲跑 panel-model+panel-source **316 pass**，不含 panel.test.js 5 条，三者合计 321 与 lead gate 一致）。

## W67/W68 补充（2026-12-18，0021）：新投影字段对面板只增不改

- **`/api/state.campaigns[]`（campaignSummary）追加**：`maxFixRounds`、`currentFixRound`、`fixRounds[]`（白名单：`round,maxRounds,status,trigger,openedAt,closedAt,failedReasons[{unitId,reason,hash,truncated}],reasonsHash,feedbackHash,reopenedUnits,producerSessionIds,producerAttempts,producerAttemptIds,verifierSessionId,tokens{input,output}`）、`fixRoundSummary{maxFixRounds,usedRounds,currentRound,activeRound,status,exhausted,remainingRounds,reopenedUnits,tokens}`、`teams[]`（`projectTeam` 白名单，≤32 条）。旧字段全部保留，旧面板忽略未知字段不报错；`fixRoundSummary.tokens` 只是按轮归因，不另计入总账（用量仍看既有 `campaign.usage`/节点 tokens）。`teams[].members[].actualModel/provider,model`、`label/activity/governance/tokens/order/startedAt/endedAt` 与**成员最小安全回执 `surface:{ok:boolean,error?:string}|null`**（error 清洗截断 ≤120 字，不含 denied/verifiedAbsent/ignored/missing 名单）可供面板显示受管团队摘要；**不透出 surface/recoveries 明细、不返回原始 `node.team` 全文**。
- **`/api/campaign`（detail）`topology.nodes[]` 的 `nodeView` 追加**：`teamRole`（`"lead"|null`）、`teamSize`（整数|null）、`team`（`projectTeam`|null）；`source` 等旧字段不变。`reports/questions` 窗口语义不变。集成节点仍按既有 detail 读取。
- **工具文本 `renderCampaign`**：修复轮开启/耗尽时追加「自动修复轮次：used/max（状态…）」行；团队按 `teamRole==="lead"` 或 `node.team` 输出受管团队行、成员前 8 行、用量行（`lead+成员`，input+output）、被拒子代理前 3、违规前 3（每条截 300 字）；其它工具回执不变。
- **面板（W68 最小展示：受管团队只读事实）**：`web/panel-model.js` 新增导出 `teamView(team,node={})`——仅 `teamRole==="lead"` 或 `team` 为对象时返回归一视图（`isLead/hasTeam/teamSize/memberCount/badgeText/warningText/violationCount/violations[{code,message}]/rejected{count,items[{code,message}]}/members[{order,label,activity,activityLabel,governance,surfaceOk,surfaceFailed,surfaceState,surfaceLabel,surfaceError,tokens,actualModel}]/membersTruncated/status/statusLabel/resultStatus/resultLabel/closeReason/tokens/leadTokens/memberTokens`），普通节点返回 null；label/message ≤180、error ≤140、model ≤120、code ≤48，并把已知完整会话 ID（node.sessionId、team.leadSessionId、members/rejected/violations 的 subagentId）与形如 `session-…` 的长 ID 替换为 `…`；不返回原始 ID 字段。`web/panel.js` 只在既有 campaign 详情节点卡片追加：`node-team-badge` 灰 chip（`领队 · 成员 n/N`；lead 无团队时显示尚未观测到成员）、违规时 `node-team-violations` warn chip；受管 lead 节点内默认展开的只读 `<details data-field="node-team">`（状态/结果/关闭原因、团队/lead/成员 tokens、成员 label+运行状态+工具面回执三态（`surface.ok===true`→`surfaceState:"ok"`/`surfaceOk:true`，徽标 mute「工具面已裁剪」；`surface.ok===false`→`surfaceState:"failed"`/`surfaceFailed:true`，徽标 bad「裁剪失败」，仅此时显示脱敏截断后的 `surfaceError`；`surface` 缺失/非对象/`ok` 非布尔→`surfaceState:"missing"`、`surfaceOk/surfaceFailed:false`，徽标 mute「无回执」，不猜失败、不显示错误）、模型、违规/被拒摘要、成员截断提示），仅 `textContent`；无团队不渲染该 details。受管 lead 节点会话行只显示末 8 位（完整 ID 仍可经既有「复制会话 ID」取用，不写进可见文本）；`lib/client.js` 由 `node scripts/build_client.js` 重建，`build_client --check` 一致。不得把 `fixRounds[].producerSessionIds/verifierSessionId` 或 `teams[].leadSessionId/members[].subagentId` 原文写入 DOM/日志；沿用 W64/W65/W66 隐私与既有投影，W64/W65/W66 面板行为不变。
- **第二轮红队 P2-6/P2-7 已知风险（最终）**：① 后端 `projectTeam`/`projectTeams` 仍返回**完整** `leadSessionId`、`members[].subagentId`、`rejected[].subagentId`、`violations[].subagentId`，`label/error/message/reason` 仅做长度截断/有限清洗、未深度净化；契约允许后端完整，安全边界是前端 `teamView` 对已知完整会话 ID（`node.sessionId/team.leadSessionId/成员/rejected/violations.id`）与形如 `session-…` 的长 ID 脱敏为 `…`，并对 `surfaceError` 等做错误净化（去堆栈/本机路径/控制字符，≤140/≤120），返回值不含原始 ID 字段。任何新消费方不得直接把原始 `projectTeam` 写入 DOM/日志；后端深度净化列为后续提案，不在 0021 v1。② `teams≤32` 仅是 `campaignSummary.teams` 投影条数上限；`TeamRegistry.teams/memberToLead` 在 runner 进程内**只增不删**，多轮/多 campaign 长期运行内存累积，当前无有界淘汰（见 `runner-v3.md §10`、`engine-runtime-v3.md §17.3`）。③ 面板 W68 三态 `surface` 展示（ok/failed/missing）与 ID 脱敏已由 `panel-model.test.js`/`panel-source.test.js` 验证；真实宿主 `ctx.tools.restrict` 首次工具调用拦截未真机验证，不声称已通过。 **（2026-12-18 后续修复，未发版：TeamRegistry 已按 TEAM_RETENTION_LIMIT=64 有界，仅淘汰最早 finalize 的团队，活跃/closed 未 finalize 团队不淘汰，并清理 memberToLead 与 childParents；projectTeam/projectTeams 已改为 ref-<12hex> 脱敏短引用（同投影内稳定可关联），label/reason/message/error 复用深度净化+截断（≤300/≤120），teamView 第二层保留；回归见 tests/team.test.js、tests/w68-backend.test.js。）**

## W69–W71 补充（2026-12-18）：新投影字段与面板路由（additive，旧字段保留）

- **`/api/state`（W70-1/W70-2）**：`campaigns[]` 每行追加 `schemaVersion,effectiveSchemaVersion,blocked,blockedReason,blockSeq,blockedHistoryCount,lastBlockedAt,category,nextAction,nextActions,retryable,acceptance{units{accepted,total,rejectedIds,submittedIds,failedIds},verdict,fixRounds{max,used,remaining,exhausted,lastOutcome}},canary{state,reasons[]},currentError,fixRounds`（只含当前 block/currentError；读时归一副本，不写回）；归档字段 `archived(boolean),archivedAt,archivedBy,archivedReason` 与顶层 `archivedCount`；默认只返回未归档，`includeArchived=1` 才附带（dashboard/attention/counts/usage/queue/supervisors 只按未归档活动集合）。`duty` 只列 open/sent/escalated，`p0.unacked` payload 现查最新未签 P0；软态 `softAck` 不改未签指标/筛选。旧字段全部保留，旧面板忽略未知字段不报错。**main 的 `panel.js/panel-model.js` 尚未消费归档/预算字段与归档/放弃/预算续额按钮（UI 补线待做）；后端 REST/字段已可用**。
- **只读预算投影（W70-3→W87）**：`/api/state` 行与 `/api/campaign` 详情的 `campaigns[].budget` 均为 `budgetSummary`：`{enabled,status:"ok"|"warning"|"soft_exceeded"|"exceeded_latched"|"exceeded_blocked"|"legacy_blocked"|"not_enabled",source,formulaVersion,defaultsVersion,frozenAt,budgetN,unitsAtFreeze,teamMembersAtFreeze,limits:{maxTotalTokens|null,maxWallMs},spent:{tokens,knownTokens,buckets:{uncachedInput,cacheRead,cacheWrite,output},calls,knownReceipts,unknownReceipts,activeWallMs,activeMs,unobservedGapMs},triggerDims,trippedAt,trippedReason,hardTrip:null|{at,reason,dims,spentAtTrip,limitsAtTrip,inFlightAtTrip,overrunAtTrip},softExceeded:null|{at,reason,limit,spentAtTrip,overrunTokens,revision,liveSpentTokens,liveOverrunTokens,legacy},tokenBudget:{soft:true,enabled,limit,spentTokens,basis:"gross_tokens_incl_cache_read",formula:"uncachedInput+cacheRead+cacheWrite+output",reliable,exceeded,exceededAt,overrunTokens},inFlightAtTrip,overrunAtTrip,warnings:{tokens,wall},warning80,coverage,hardLimitEnforced:{tokens:false,wall:true},suggestions?,adjustRevision}`；未启用为 `{enabled:false,status:"not_enabled",hardLimitEnforced:{tokens:false,wall:false},coverage:{reliable:false,status:"unknown",paths:{}}}`。**口径**：`spent.tokens` 与 `tokenBudget.spentTokens` 均为实时累计毛耗（含 cacheRead，四桶相加）；`hardTrip.spentAtTrip`/`softExceeded.spentAtTrip` 只是首次触限/硬停批时点历史快照，另有 `revision`/`liveSpentTokens`。**移除**裸 `trigger` 与 `trigger.spent`，避免与实时累计混淆；`triggerDims`/`trippedAt` 保留兼容但硬触发只来自 wall。`suggestions` 在软超限或硬触顶时给出纯建议档位（token `+50%`/`×2`/`+5,000,000`、wall `+24h`/`+72h`/`×2`，不自动续额；是否采纳由本项目负责人（token）或人类面板（墙钟）决定）。工具文本 `renderCampaign`/`cluster_status`/`cluster_budget` 展示同源字段（见 `tool-schemas-v3.md`）。
- **W69 面板消费（已在 main）**：`web/panel-model.js` 导出 `W69_TASK_TABS=["overview","lanes","nodes","hierarchy","constraints","history"]`、`W69_RESOURCE_SECS=["models","manuals","capacity","instance","diagnostics"]`、`buildPanelHash(route)`/`parsePanelHash(hash)`（`W69_ROUTE_KEY_RE=/^[ct][0-9a-z]{14}$/`、`W69_GROUP_ROUTE_RE=/^g[0-9a-z]{14}$/`；合法输出 `#/org`、`#/org/<gk>`（`?tab=ended`）、`#/org/c/<ck>`、`#/decisions`、`#/resources[/<sec>]`、`#/task/<tk>[/<tab>]`（tab≠overview 时带）；不合法返回 null，调用方 fallback `#/org`；旧 `#/task/<id>/detail` 等深链兼容）。面板只写 `location.hash` + 听 `hashchange`，不用 History API/popstate。顶层三 tab「组织｜待决策｜资源」（`data-zone="projectOwner|attention|resources"`，`role="tab"`）；待决策=人类委托人案头完整版（含按任务明细），组织首页只留只读案头摘要；旧「技术细节/经营口径/统计」集中到 资源→诊断（`data-field="diagnostics-page"`，默认折叠、展开态内存 `dock.diagOpen` 不写 sessionStorage，渲染失败显示「诊断区块渲染失败：…」不阻断其他块）；旧全局列表/advanced 开关不再产品默认暴露（仅旧测试/诊断深链保留）。
- **W71（已合 main：核心 `c1232f7`、收尾 `7908b8a`；最终 `62eb2cb`）**：`/api/state.runtime` 只读投影 `{version:"0.2.0",defaultsVersion:"2026-12-18.1",skillVersion,capabilities{topologies,presets{batch:1,dag:1,serial:1,continuous:1},clusterRunFields,policyFields,deprecatedPolicyFields:["concurrency"],planSchemaVersion:4,skillVersion:"10"},skill:{status:"current"|"stale"|"locally_modified"|"other_instance"|"missing",installedVersion}}`；面板/工具消费见 `rest-api.md`/`tool-schemas-v3.md`；本机安装 SKILL 仍 v9，`skill.status` 预期 `stale`（重装后 `current`）。面板补线（`62eb2cb`/`77c2c4e`）已消费 `/api/state` 派生 `category/acceptance/currentError`、归档字段与 `runtime`（资源→诊断）。**第二轮时点已知后端投影缺口（第三轮 `9ddddee` 已补齐，见文末第三轮补充）**：`/api/campaign` 详情未投影派生 `category/acceptance/blockedHistory/currentError`（前端从 `/api/state` 同 id 补齐）；`nodePage.nodeView` 无 `currentError/retryHistory`/派生 verdict；`dutyView` 仅活动项（open/sent/escalated）未投闭环；`plan.preset/canary/maxFixRoundsSource` 需投影带 plan 字段才显示（渐进隐藏）。**真机浏览器走查 NOT_EXERCISED**。

## 第三轮补充（2026-12-18，最终 main `8161a33`）：面板后端投影缺口关闭

- **后端已提供（`9ddddee`/`0022575`，additive）**：`/api/campaign` 详情含派生 `category/acceptance/deliveryGate/blockedHistory/currentError/archive/currentDutyCount` 等；`nodePage.nodeView` 含 `currentError/lastError/retryHistory/derivedAcceptance/verdict`；`/api/state.duty` 含只读 `closed/closedCount/closedLimit:50/closedTruncated`；`/api/state` 每行含 `deliveryGate`，并用完整快照派生。第二轮所记三项缺口（详情派生字段、nodeView、duty 闭环）**已关闭**；前端可保留同 id 回退作防御。
- **第三轮时点仍渐进隐藏（第四轮已关闭，见下）**：`plan.preset/canary/maxFixRoundsSource` 需投影携带 `plan` 字段才显示；`lead-self` 显示为「独立验收：否（非独立验收）」，不得显示为独立通过；`deliveryGate.ok=false` 时应显示不可交付原因码。
- **真机走查**：W69–W71 面板浏览器走查仍 NOT_EXERCISED；新增后端投影测试随最终 main `8161a33` gate 1725/88。

## 第四轮补充（2026-12-18，基于 main `a1d2043`）：完成闸门与 W71 plan 面板呈现

- **数据源（additive）**：`/api/campaign` 详情顶层与 `/api/state` 行新增同源 `deliveryGate`（详情此前缺失）与 `plan` 白名单投影（`preset/defaultsVersion/canary/maxFixRounds/maxFixRoundsSource/verify`，缺省 `null`）；顶层派生 `canary:{state,reasons[]}` 语义不变。面板 live 从 `/api/state` 行进入详情时白名单补齐 `deliveryGate`/`plan`；旧快照缺字段降级，不伪造默认。
- **验收徽标**：`acceptanceBadgeFor` 在 verdict 徽标旁按紧凑设计显示 `独立验收：否（非独立验收）`（`acceptance.independent===false` 或 `verificationMode==="lead-self"`；此时即使输入 verdict 为 passed 也不得显示通过，降为 not_run）与 `不可交付：<code>（reason 短标签）`（`deliveryGate.ok===false`；`data-field=campaign-acceptance-delivery-gate`、`data-delivery-gate-code`）；多徽标用 `.ac-badge-group` 包裹，旧快照缺字段只渲染既有 verdict。
- **W71 plan 行**：`campaignPlanRows`/`canaryText` 直接消费真实 `plan` 投影——preset、defaultsVersion、plan canary（requested/effective/reason）、maxFixRounds 及来源（缺失的旧计划显示「旧版默认」）；无 `plan` 的旧快照不显示新行。
- **测试**：`tests/panel-source.test.js` 新增「非独立验收与不可交付原因码」「live 从 `/api/state` 行补齐 deliveryGate/plan 驱动 Canary 与 maxFixRounds 行」两例。

## 第五轮补充（2026-12-18，W72 原生子代理自动纳管）：只读投影与面板消费

- **投影（additive）**：`/api/state`（`project-owners.workspaces[].primary`）与 `/api/projectOwners` 新增 `nativeSubagents:{status,reason,observedAt,ttlMs,residentCount,executingCount,nodes[],...}`；`status=ok|unknown|unavailable`，未知时计数 `null`；仅进程内存缓存，不写 campaign/ledger/state、不计验收/容量；去重受管 campaign/team 子树；无全局 `unassigned` 字段/扫描（不报 0）。
- **面板消费**：组织页项目负责人卡/详情的 `org-native-sub` 区按 `nativeSubagentsView` 白名单消费——`ok` 显示「存活驻留 N · 正在执行 M」、树（depth/parentId/path/name/label/mode/activity/executing/startedAt）、逐节点「发消息」「停止当前轮次」；`unknown` 显示「未知」绝不显示 0/暂无。仅在 `status=ok` 且 `live` 节点启用动作；动作草稿/确认/忙态/提示按项目负责人+target 键控跨 15s 重绘保留，发消息带 `data-focus-key` 保焦点。停止确认后只提示已发送（不保证立即停止、不级联）。
- **组织页负载区**：显示受管任务与原生「存活驻留 / 正在执行」两个口径；不改变受管在办/验收分母。字段缺失的旧投影按 unknown 降级。
- **测试与未验**：`tests/native-subagents.test.js`、`tests/native-subagents-server.test.js`、`tests/panel-model.test.js`、`tests/panel-source.test.js` 覆盖；真机浏览器 NOT_EXERCISED。详见 `docs/specs/archive/0023-native-live-subagent-auto-manage.md`。

## W81 补充（2026-12-20）：inbox 的只读消费

- **不改后端投影/接口**：W81 未新增报告投影字段或面板 API；`/api/state`/campaign 详情既有的 `reports[]` 与（如有缓存的）`reportCounts` 由 `reportCountsOf`/`campaignReportCounts` 只读消费，`inbox` 状态由客户端单独计数，不误计 pending/failed。旧 W64/W65 报告窗口与 P0 回执/确认口径不变。
- **展示**：`data-delivery-state="inbox"`、`data-reports-inbox`、`data-reports-total`/`data-reports-failed` 只是 DOM 属性，非新增 API 字段；标签「已入收件箱」mute、计数徽标含「入箱 N」及 title 口径见 `panel-v3.md` W81。

## 提示词卫生与价值观覆盖层补充（2026-12-21，已随 595b63d 落地并复验；后续称谓统一见 v24）

- **`GET /api/state.values` 投影（additive）**：`{source:"builtin"|"custom",items:[{id,name,core,behaviors[],counter}]×6,corrupt:boolean}`；固定六卡顺序，由服务端 `valuesView()` 每次现读 `engine.valuesState()` 直接透传，不经过 `panel-model.js` 派生。缺覆盖 → `builtin/false`；坏文件或非法内容 → `builtin/true`（items 为内置默认）；旧引擎缺 `valuesState` 或异常 → `null`，不拖垮状态加载。
- **面板消费**：`panel.js` 对 `values` 做形状归一（六卡 + `source`/`corrupt`），缺失或形状不可用才回退本地内置默认快照；不把 `custom` 判定建立在文本相似度上。徽标只按服务端 `source` 显示「内置默认 / 已自定义」；`corrupt:true` 仍显示内置默认，并另示文件不可读回退提示。`values` 不影响 campaign 行、注意力计数、排队或任何既有投影。
- **保存后的本地投影**：保存/恢复成功只有在 HTTP 成功且返回的 `values` 形状可归一后才替换 `dock.values`；失败不替换已确认快照，旧值继续生效，草稿保留供重试。此状态不是新增 `/api/state` 缓存，也不新增轮询或 SSE 事件；下一次 `/api/state` 仍以服务端现读为准。

## 常驻红线覆盖层投影补充（2026-12-21，W89）

- **`GET /api/state.standingRules` 投影（additive）**：`{source:"builtin"|"custom",items:[{id,title,text}],corrupt:boolean}`，恰好一条固定 id；由服务端 `standingRulesView()` 每次现读 `engine.standingRulesState()` 直接透传，不经过 `panel-model.js` 派生。缺覆盖 → `builtin/false`；坏文件或非法内容 → `builtin/true`（items 为内置默认）；旧引擎缺 `standingRulesState` 或异常 → `null`，不拖垮状态加载。
- **面板消费**：`panel.js` 对 `standingRules` 做形状归一（恰好一条 + 标题/原文为字符串 + `source`/`corrupt`），并仅保留 `{title,text}`（不把 id 放入 DOM）；缺失或形状不可用才回退本地内置默认快照。徽标只按服务端 `source` 显示「内置默认 / 已自定义」；`corrupt:true` 显示内置默认并另示文件不可读回退提示。`standingRules` 不影响 campaign 行、注意力计数、排队、`values` 或任何既有投影。
- **保存后的本地投影**：保存/恢复成功只有在 HTTP 成功且返回的 `standingRules` 形状可归一后才替换 `dock.standingRules`；失败不替换已确认快照，旧值继续生效，草稿保留供重试。此状态不是新增 `/api/state` 缓存，也不新增轮询或 SSE 事件；下一次 `/api/state` 仍以服务端现读为准。

## 0044 补充（2026-12-22，目标契约 · 待实现验证）

- **新增只读投影（additive，S1 切片；未验收）**：`GET /api/state` 顶层增加 `workbench`，并平铺 `workCards[]`、`tasks[]`、`projects[]`；数据由 `lib/work-projection.js` 的 `buildWorkProjection()` 从现有 campaign、常驻团队名册/assignment、团队汇报与旧任务只读行派生，不新建第二套项目/指标存储。`workbench` 计算失败时为 `null` 且三个平铺数组为空，不让整页 500；其它旧字段保持不变。
- **WorkCard 唯一权威字段**：`taskId,itemId,claimId,config("single"|"batch"|"watch"),mode("auto"|"gated"),state("open"|"leased"|"running"|"delivered"|"verifying"|"accepted"|"blocked"|"released"|"stopped"),goal,doneWhen,owner{kind,id,name,state},boundary{writeScope,maxTokens,maxWallMs,workerLimit},evidence[{kind,ref,asOf}],gaps,humanDecision,nextAction{owner,verb,entry}`（0044 §5.1）。投影可加只读辅助字段供审计，但不得改变上述字段语义；`nextAction.entry` 只能指向新公开面（`tool-schemas-v4.md`）可直接执行的调用。
- **状态口径**：旧 campaign 状态/团队 assignment 状态、QA PASS、板上完成只能映射为过程事实并保留原状态供审计；机器验收 `accepted` 与最终真人签收分开，`completed`/QA PASS 不得投影成最终 accepted。未知/解析失败不得伪装成完成；空列表与读取失败区分。
- **项目并行度容量投影（additive，0045）**：Server 对 `workbench.projects[]` 中 `workspaceId` 属于原生已注册工作区集合的项目附 `projectCapacity`（未注册项目不附）。字段为 engine 的只读容量（`limit/defaultLimit/configured/active/draining/counted/remaining/overCapacity/status/readOnly/message/updatedAt/updatedBy`）加 `workspaceId/editable`；不改变 ProjectCard 既有字段、不写任何文件。`defaultLimit` 恒 5；损坏状态 `status:"state_invalid"`、`limit:null`、`remaining:null`、`readOnly:true`、`editable:false`；正常时 `editable:true`。字段与计数口径见 `state-files.md` §4.6。
- **ProjectCard**：由工作区、持续目标与同一投影派生 `id/workspaceId/name/goal/doneWhen/owner/outcomeMetrics(≤3)/humanDecisions/activeWork/teams/latestEvidence/counts/nextAction/updatedAt` 等；业务指标只来自项目负责人 `cluster_task report` 的 `{key,label,value,unit?,asOf,evidence}`，插件不推断领域结论。
- **未实现/不达标（截至 2026-12-22）**：`cluster_task list/view` 尚未共用 WorkCard；`outcomeMetrics` 仅有只读钩子、无 `report` 生产写入；旧 org/projectOwner/group 视图与计数旧字段尚未删/重定向完成；旧 UI 断言仍需迁移；S1 的局部测试不代替隔离真实 UI 走查。

## 常驻团队交办 closeout 只读投影补充（2026-12-22，候选实现；2026-12-23：独立代码复审 PASS（无 P0/P1）· 隔离真机 UI 走查 PASS（无新 P0/P1；范围与局限见 `/tmp/ac-combined-ui-20261223-004212/REPORT.md`，合成 oversize-closeout/pending retryable=false 夹具不等同真实团队终局或真实重启/steer/故障注入验收）· 已热载（2026-12-23 08:53 短窗；非最终人类验收））

- **additive 字段**：`/api/state.workCards[]` 的团队交办卡追加可选 `closeout`（由 `lib/work-projection.js` 的 `assignmentCloseoutView` 从 `teams.json` 的 `assignment.closeout` 只读派生）。形状 `{phase,reason,rounds,maxRounds,waitStartedAt,waitDeadlineAt,reportId,reportAt,reportEvidenceCount,followUpSkippedReason,settledState,settledAt,receipt?}`，其中 `receipt` 为 `{deliveryState,attempts,retryable,lastAttemptAt,deliveredAt,error}`。缺字段或非法形状返回 `null`，不伪造等待态/收口态；旧快照没有 closeout 的卡渲染不变。
- **投影口径**：`phase` 保留 `waiting_final_report | waiting_follow_up | reported_waiting_closeout | settled` 等原值，`reason` 保留时间线/终态原因码；`rounds/maxRounds` 仅整数，缺失为 `null`；`waitStartedAt/waitDeadlineAt/reportAt/settledAt` 归一为 ISO 或 `null`；`reportId` 截断 ≤200；`followUpSkippedReason` ≤160；`settledState` 保留 `completed|failed`。投影不计算“已收口/已验收”，只转述服务端 closeout。
- **证据计数口径（2026-12-23 修复）**：`reportEvidenceCount` 优先取 `raw.reportEvidenceCount`（非负整数，即 `teams.json` closeout 落盘的截断前总数，可 >8）；字段缺失或非整数时才回退 `raw.reportEvidence.length`。面板“报告证据 N 条”因此显示总数，不受保留上限 8 或投影数组长度截断。报告存储与回执 evidence 的保留上限 8 不变。
- **不新增写入面**：closeout 只读 `teams.json` 既有字段，不新增 API、不新增轮询/SSE、不新增本地存储，也不提供面板写入口；等待/收口推进仍只由 engine watcher 与终态结算完成。

## 0045 补充（2026-12-23，候选实现）：工作台摘要项目与完整项目同源消费

- **摘要项目模型**：`wbProject(raw)`（`web/panel-model.js`）对 `raw.summary === true` 的项目优先保留显式 `activeWorkCount/allWorkCount`（缺失/非整数才回退数组长度），输出 `summary:true`，其余展示字段（名称/阶段/负责人/价值观相关 northStar/计数/团队/决策）与完整 ProjectCard 同口径；摘要不带 `activeWork/allWork/goal/outcomeMetrics/funnel/finalResult/reports/latestEvidence/nextAction/projectCapacity` 时不伪造、不计算，卡片以计数呈现。完整项目行为不变，`wbProject` 仍不把 `summary` 当业务字段解释。
- **详情替换**：`data-field` 详情加载/错误态由 `web/panel.js` 管理，见 `panel-v3.md` 0045 补充。`/api/workbench/project` 返回的完整 ProjectCard 经既有 `wbProject` 归一后替换缓存；摘要缓存不得反向覆盖完整详情；刷新列表时若详情仍在打开，优先用缓存详情渲染，详情刷新失败保留旧详情并显示提示。投影字段仍以 0044/0045 与 `rest-api.md` 0045 补充为权威，本文不另定义一套字段。
- **计数与失败口径**：`summary` 项目卡的 `activeWorkCount/allWorkCount` 是服务端摘要时的只读计数，不在面板重算；缺少摘要计数而只有完整数组的旧服务端由完整路径消费，不显示假 0。读取失败不伪装为空列表，按 `panel-v3.md` 的错误/回退规则处理。
