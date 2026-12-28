# Plan v3 契约（单元规格 / DAG preflight / planRevision）

> **0044 收敛注记（2026-12-22，待实现验证）**：本文 `cluster_run` 等工具入口与 topology/preset 参数是旧公开面的内部计划记录；Agent 公开面只剩 `cluster_task`/`cluster_team`/`cluster_peers`/`cluster_peer_send`（`tool-schemas-v4.md`），`cluster_task start` 不暴露这些内部选择。新的 `WorkPlan`（`cluster_task plan`/`start(planId)`，0044 §5.9）与旧 campaign plan 的关系/落盘待实现冻结，本文旧计划语义不冒充新 `WorkPlan` 已实现。

- 状态：active（阶段2 W2-B2 交付，spec 0003 §P0-3 / P1-7 / §6.5）
- 实现：`dsh-plugin/lib/planner.js`
- 测试：`dsh-plugin/tests/planner.test.js`（24 条，其中 15 条为 P0-3 新增）、`dsh-plugin/tests/scale.test.js`（1000 单元压测计划）
- 依赖：零第三方依赖，ESM；复用 `lib/contracts.js`（`normalizeTaskSpec` / `normalizePolicy` / `RISKS` / `CAPABILITIES` / `effectiveK`）与 `lib/revisions.js`（`planRevisionOf`），**不重复实现公式**

## 1. 语义与边界

计划层只做确定性判断：在创建任何节点/会话前，把「任务分母、单元规格、依赖图、写域冲突、policy 合法性」一次说清；非法输入 **fail-closed**，不静默删字段、不猜、不把环或非法依赖改写成另一种计划。

时间点划分：

1. **preflight**（`preflightRequest`）：只读校验 request，返回 `{ok, errors[], notes[]}`，可单独在创建 campaign 前调用；
2. **plan build**（`buildPlan`）：用已归一的任务规格 + 单元规格生成 campaign；任何残留错误让 `status="blocked"`，`errors` / `blockedReason` 具名；
3. **plan revision**（`campaign.plan.revision` / `campaign.planRevision`）：对计划语义做稳定摘要，供 grant 覆盖证明与失效判断使用。

不做 I/O、不写账本、不启动会话；输入对象不被修改。

## 2. 单元规格（unit spec）

`normalizeUnitSpecs(units, options = {})` → `{ok, errors[], units[], notes[]}`

| 字段 | 类型 | 规则 |
| --- | --- | --- |
| `title` | string | 缺省 `单元 N`；显式空串报错 |
| `prompt` | string | 缺省 `""`；为空只记 notes（执行前需补），不挡计划 |
| `writeScope` | string / string[] / null | 字符串去空白；数组去重、拒空串；统一规范成 `string[]` 用于冲突检测与 revision |
| `dependsOn` | Array | 只接受 0-based 下标（number）或已存在单元 id `uN`（string）；自依赖 / 重复边 / 越界 / 非整数 / 未知 id 一律具体报错 |
| `risk` | `r0..r3` / null | 必须是 `contracts.RISKS` 成员，否则报错 |
| `reversible` | boolean / null | 非布尔报错 |
| `capabilities` | string[] | 只允许 `contracts.CAPABILITIES`；未知能力报错（不静默过滤）。只作为**显式能力门槛**（level 2）传给 `modelEligible`，不由插件自动推导/补齐 |

- 单元数上限：`MAX_PLAN_UNITS = 1000`（`UNIT_LIMITS = {min:1, max:1000}`）。`units=0` 报 `units 至少 1 个（真实分母不能为 0）`；`>1000` 报 `units N 超过计划上限 1000（fail-closed）`。**150 是面板 DAG 单页节点上限（P1-9，展示层），不是计划层上限**，`scale.test.js` 的 1000 单元计划必须继续合法。
- 每个单元固定得到 `u1..uN` 的 id；`options.count`（来自 TaskSpec.units）用于分母校验，越界时保留旧文案 `plan units N exceed spec.units M`。
- `options.policy` 预留给后续策略化上限，当前不参与判定（不改变行为）。

## 3. DAG 校验

`validateDag(units)` → `{ok, errors[], order[], independentUnits, cycles[]}`

- 依赖来源：`unit.dependsOn`，兼容 `unit.deps`；
- id 唯一（缺省 `uN`）；number 视为本数组 0-based 下标，string 必须命中已有 id；
- 拒绝：自依赖、重复边、指向不存在单元、`dependsOn` 非数组；
- **环检测**：Kahn 拓扑排序后仍有剩余节点 → DFS 找出闭环，错误文案 `检测到依赖环：u1 → u2 → u1`，`cycles` 返回闭环数组，`order=[]`；
- `order` 为稳定拓扑序（同层按声明顺序）；`independentUnits` = **最大层宽**（同一层可并行的单元数），恒 ≤ `units.length`；
- 空数组返回 `ok:false`（真实分母不能为 0）。

`buildPlan` 对「最终写入节点的 deps」（含 sequential 链）再跑一次 `validateDag`；清洗后的图合法时 DAG 检查通过，而非法输入已在此前的 `normalizeUnitSpecs` 中逐条进入 `errors`，两者不互相掩盖。

## 4. writeScope 冲突（fail-closed）

- 两条路径按路径段做前缀比较（`a/b` 与 `a/b/c` 重叠；`a/b` 与 `a/bc` 不重叠）；
- 同一计划内两个**可并行**单元（互不可达）路径重叠 → error：`writeScope 冲突：u1（src/shared）与 u2（src/shared/b.js）并行且路径重叠（fail-closed：共享写必须串行）`；
- 若二者存在传递依赖（串行），允许重叠；
- 冲突让 `G1` 不过、campaign `blocked`，不会被静默改成串行。

## 5. policy / capacity / TaskSpec 归一

- `request.policy` 走 `contracts.normalizePolicy`（严格：未知字段、越界值直接报错，不 spread 静默接受）；为兼容旧调用，**两者都不含 `timeoutMs`/`nodeTimeoutMs` 时**注入 `DEFAULT_POLICY.timeoutMs`，旧行为不变；
- 归一结果是冻结对象；`campaign.policy` 存一份**可变浅副本**，因为 `engine.applyPace` 会就地调节 `reportIntervalMs`/`noProgressMs`/`stallLimit`；
- `request.capacity` 只接受 `execute/integrate/verify/tool`，非负整数；`effectiveK(capacity) <= 0` 在 preflight 报错；
- `request.taskSpec` 走 `normalizeTaskSpec`，错误前缀 `taskSpec:`；
- `options.policy`（宿主配置）同样严格校验，错误前缀 `config policy:`。

## 6. preflightRequest

```js
preflightRequest(request, options = {}) -> { ok, errors: string[], notes: string[] }
```

检查项（按序，错误保序去重）：

1. `request` 必须是普通对象；
2. `objective` 非空；
3. `workspace.path`（或兼容的 `request.workspacePath`）非空；
4. `singleInterface.sessionId` 非空（只有 S4 单点接口代表人类入口）；
5. `stage` 缺省 → note「按 S1 处理」；非法 stage 报错；
6. capacity 归一 + `effectiveK>0`；
7. `request.policy`（前缀 `policy:`）与 `options.policy`（前缀 `config policy:`）；
8. `taskSpec`（前缀 `taskSpec:`）；
9. `request.plan.units` 若存在：必须是数组；非空时跑 `normalizeUnitSpecs` + `validateDag` + `checkWriteScopeOverlap`，note 记录 `DAG 拓扑序：u1 → u2（拓扑层宽 N）`；
10. 没有显式 units 且 `request.plan.auto !== false` → note「由规划会话拆解；失败按单单元收敛」。

`options.catalog` 为接口预留，当前 preflight 不做模型选型（选型在 buildPlan 内）。

## 7. planContract（稳定摘要）

`planContract(plan)` → `{ units, integrate, verifyPrompt, planRevision }`

- 接受 campaign（有 `nodes`）或裸计划（有 `units`）；只取 `kind === "unit"` 的节点；
- `units[]` 固定字段：`{id, title, deps: string[], writeScope: string[], risk: string|null, reversible: boolean|null, capabilities: string[]}`，缺省值固定，便于跨来源比较；
- `integrate`：campaign 取 integrate 节点的 `{id,title,deps}`，裸计划取 `plan.integrate`；
- `planRevision`：优先 `plan.planRevision`，其次 `plan.plan.revision`；
- 只做展示/对比/验收口径，不参与执行调度。

## 8. planRevision 与 buildPlan 集成

`buildPlan(request, unitSpecs, catalog, options)` 签名不变；新增：

- `campaign.plan = {source, unitCount, revision, independentUnits, order}`；
- 顶层 `campaign.planRevision` 与 `campaign.plan.revision` 相同；
- 计算方式：调用 `revisions.planRevisionOf({ units:[{id,title,prompt,dependsOn,writeScope,risk,reversible,capabilities}], integrate, verifyPrompt, topology, policyVersion })`，**不复制公式**；`revisions` 报错时进入 `errors`，revision 置 `null`；
- `campaign.notes`：`TaskSpec.independentUnits` 大于 DAG 拓扑层宽时只记 note（拓扑选择仍按声明的 TaskSpec），**不是错误**（`dynamicDAG` 声明 3、实际链宽 1 的既有用例保持通过）；
- 门禁 `G1` 新增两项：`DAG`（清洗后的图可执行）与 `plan revision`（`pr_` 前缀），与既有 `taskSpec / models / profile / units denominator / stage gate / errors empty` 并列；
- 节点继承 `risk` / `reversible` / `capabilities`，`writeScope` 保留字符串或字符串数组形态（DAG 冲突检测使用规范化后的路径数组）。

## 9. parsePlanOutput（规划会话输出）

- 仍要求 JSON、`units` 为非空可用数组（缺 title/prompt 的单元被跳过；全不可用 → `planner produced no usable units`）；
- **非法 dependsOn 不再 filter 后静默接受**：越界下标、自依赖、重复边、引用不可用/不存在单元、非 number/string → 全部进 `errors`，`ok=false`，由 engine 退回单单元并保留错误原因；
- `capabilities` 仍按 `CAPABILITIES` 过滤（P0-3 只强制 dependsOn 严格；保持旧输出兼容，文档在此明示）；
- 返回值形状不变：`{ok, errors, topology, summary, units, integrate, verifyPrompt, risks}`。

## 10. 兼容性与测试

- `scale.test.js`：1000 单元 `buildPlan` 仍 `ok:true`、G0/G1 通过、`verify.verifies.length=1000`、数组规划 <3s；
- `planner.test.js` 原有 9 条全部保留；新增 15 条覆盖：units=0、>1000、自依赖/越界/重复边、环（normalize 与 buildPlan 两路）、未知 capability/risk、非布尔 reversible、writeScope 重叠与串行允许、independentUnits 层宽与 note、planRevision 稳定性、legacy 计划字段、blocked 原因、preflight 缺项与非法 policy、preflight 显式 units、parsePlanOutput 严格 dependsOn、planContract 摘要；
- 唯一旧断言改写：`planner.test.js` 的 `parsePlanOutput` 旧用例只覆盖「过滤后仍接受」的最小场景，本次新增严格用例并保留其合法输入断言；未削弱任何旧校验；
- 不改 `engine/server/runner/contracts/revisions/panel` 行为；`planRevision` 只新增字段。

## 11. 计划期 risk fail-closed（W36）

- `normalizeTaskSpec` 不再把缺省 risk 强制成 `r1`：缺省保留 `null`；`isHighRisk(null)` 按「未知」处理，不误判。
- 计划期判定「写任务」：`writeMode !== "readOnly"`（显式）、`stage ∈ {S2,S3,S4}`（显式或归一后）、`permission !== "readonly"`、任一单元 `writeScope` 非空，四者任一成立。
- 写任务缺 risk → `errors` 追加 `缺少 risk：写任务必须显式声明风险等级 r0–r3（fail-closed，服务端不做默认推断）`，campaign `blocked`；纯只读任务缺 risk → 默认 `r1` 且 `taskSpec.riskSource="default-readonly"`。
- 有效风险 = max(`taskSpec.risk`, 所有单元 `risk`)；任一单元 `reversible === false` 视为 `r3`。有效风险为 `r3` 且 stage ≠ S4 → 计划期报 `单元 … 声明 r3/不可逆（…），有效风险按 r3 处理，需 S4 + 人类审批（当前 Sx）`，不留给执行期。
- `plan.integrate` 归一只接受字符串或 `{title?, prompt}`（字符串等价 `{prompt}`），空/非法类型进 `errors`，不再静默丢弃。
- `nodeRisk` 遇到未知 risk 按 `r2` fail-closed；`effectiveCampaignRisk(campaign)` 供 `launch()` 使用（含节点级 risk 与不可逆）。

## 12. 与 W36 测试

- `planner.test.js`：写任务缺 risk → blocked；只读缺 risk → r1 + riskSource；unit.writeScope 缺 risk → blocked；单元 r3 → 阶段门 blocked；显式非法 autonomy → `unknown autonomy`。
- `engine-runtime.test.js`：`effectiveCampaignRisk` 取 max、`reversible:false` → r3、`launch()` 拦截。
- `engine-topology.test.js`：显式拓扑/模型优先、非法或与单元数冲突 → blocked、`topologyDecidedBy` 记账。

## 13. 模型选型：强度与能力等级只来自人工标记 / 平台声明

人类已拍板：模型「强弱（tier）」**只能由人类在面板手动标记**（写 `models.json`），插件不得按模型名字或启发式推断。未标记的模型不参与自动选型。

- **tier 唯一来源**：`models.json` 的 `override.tier`（面板保存）合法 1–3 时使用；否则 `tier = null`、`tierEvidence = {kind:"unmarked", note:"未手动标记强度"}`。已删除 `tierFromName` / `inferTier` 及一切按名字推 tier 的代码。
- **单能力等级来源**：只来自 (a) `override.capabilities[cap]`（人工）与 (b) 平台声明字段——`contextWindow`→`longContext`、`inputModalities` 含 image→`vision`、`reasoning.efforts` 数量 ≥2→`reasoning`，证据 kind 为 `declared`。名字正则（reasoner/thinking/o1→reasoning、coder/code→coding、formal/proof、research、no-tools）全部删除。
- **`costTier` / `latencyTier`**：只来自 override，缺省中性值 2；不再由名字推断。
- **need 表达强弱**：`needsForKind` 生成 `need.tier`（unit 与 verify/audit/integrate/cell 均 ≥2），`requirements` 只保留 Agent/单元显式给出的 `unit.capabilities`（level 2，为空则不产生 capability 门槛）；`contextWindow`（verify/integrate/cell 64000，其余 32000）与 `requiresTools` 规则保留。
- **`modelEligible` 硬过滤**：`model.tier == null` → 不合格，理由「强度未标记（请在面板手动标记）」；`model.tier < need.tier` → 不合格，理由「强度 X < 要求 Y」；显式 capability 需求仍按等级检查（`capability 0 < required 2` 这类具体理由）。
- **`selectModel` 排除未标记**：未标记模型进 `rejected`，不参与打分；`resolveModelChoice`（显式 `unit.model` / `plan.model`）只校验可用性，不因未标记而拦截——**显式即允许**。
- **面板**：tier 下拉首项「强度：未标记（不参与自动选型）」，未标记 badge 显示「未标记」（不再出现「（推断）」「自动（按能力推断）」）。
- 测试：`tests/catalog.test.js`（未标记 tier=null、名字不再提升能力、未标记不自动选型但显式放行）、`tests/contracts.test.js`（`need.tier` 未标记/不足/缺省不误杀）、`tests/planner.test.js`（need 不含自动 capability 门槛、强弱用 need.tier 表达）、`tests/panel-source.test.js`（文案断言）。

## 14. 集成/验收/审计节点由 lead 决定（W37）

- `request.plan.integrate`：只有显式给出（字符串或 `{title?, prompt}`）才建 `integrate` 节点；不再按 `unitNodes.length>1 && topology…` 自动加。
- `request.plan.verify`：
  - `true` 或非空 `verifyPrompt` → 建 `verify` 节点；
  - `false` → 不建；`campaign.verification = { mode:"lead-self", decidedBy:"lead" }`，收口按「单元完成 + 生产者会话结束 + 证据齐全」，**不伪造 `unit.verified`**；
  - 非布尔 → `errors`（fail-closed）；
  - 不传/`null` → 不建；`mode="unspecified"`，收口 `blockedReason` 写「待验收：…」，不静默替 lead 决定。
- `audit` 节点依赖 `verify`：只在 `verify` 存在且 `attention=decision` 或风险 r2/r3 时生成。
- `missionComplete`：`mode="lead-self"` 的单元满足上述简化条件即计入；`mode="independent"` 仍要求独立 verifier 的 accepted/verified/validated。
- 工具入口：`cluster_run` 新增 `verify` / `topology` / `model` 参数并透传到 `plan`；`plan.verify` 只认布尔值。
- 测试：`tests/planner.test.js` 新增 5 条（默认不建节点、integrate 显式、verify=false、非布尔 fail-closed、missionComplete lead-self）；engine 套件既有用例显式 `plan.verify=true`/`integrate` 以保留原断言强度。

## 15. W67/W68 补充（2026-12-17，0021）：有限自动修复轮次与受管 lead 编制

### 15.1 W67 `request.plan.maxFixRounds` 与默认矩阵

- `request.plan.maxFixRounds` 可选，仅接受 0..3 整数（`number && Number.isInteger`）；越界/小数/负数/字符串/布尔/`null` → `errors` → `plan_invalid`。工具入口是 `cluster_run` 顶层 `maxFixRounds`，`execute` 只在显式给出时写入 `plan.maxFixRounds`。
- 归一先于建模：`verifyRaw = request.plan.verify`；非布尔且非 `undefined/null` → `errors`。`verifyRequested = verifyRaw===true || (verifyRaw!==false && String(verifyPrompt).trim()!=="")`；`verifyDeclined = verifyRaw===false`。默认/校验：`undefined` → `verifyRequested ? 1 : 0`；合法显式值 → 自身（`0` 关闭）；`!verifyRequested && raw>0` → `errors`（`plan.maxFixRounds=N 需要独立验收…`）；非法值报错后按默认占位（计划仍 `plan_invalid`，不建节点）。
- 写入 `campaign.maxFixRounds`（0..3 已校验）、`campaign.fixRounds:[]`、`campaign.currentFixRound:0`。旧快照缺字段由引擎/投影按 0 / `[]` 读，不追溯。只有 `verification.mode==="independent"` 且质量被拒才可能自动开启修复轮（见 `engine-runtime-v3.md` §17）；`lead-self` 永不自动修复。
- 计划期默认变化：独立验收计划未给 `maxFixRounds` 时从「无自动修复」变为默认 1 轮；未要求独立验收的计划仍默认 0，行为同 W66。显式 0 可在需要时关闭。

### 15.2 W68 `units[].role/teamSize` 与容量门

- `normalizeUnitSpecs` 对每个 unit 归一 `role`（`"lead"` 或 `null`）与 `teamSize`（整数或 `null`）：仅 `role` 省略为普通叶子；`role:"lead"` 必须整数 1..8；普通 unit 的 `teamSize` 仅 `undefined/null` 合法；错误累计进 `errors` → `plan_invalid`。
- `buildPlan` 在创建节点前做受管 lead 容量门：取所有 lead 的 `max(teamSize)`，需 `effectiveK(capacity) >= 1+maxTeamSize`，否则 `errors` 点名容量不足、需要槽位与当前 `effectiveK` 并给处方（四项均调到至少 N 或减小 teamSize）。`policy.maxParallel` 与全局运行余量仍按 §5/§13 原有规则约束；计划期硬门是上述公式。`capacity` 缺省沿用既有默认，不因 lead 改变。
- `campaign.units[]` 投影增 `role`、`teamSize`；unit 节点增 `teamRole:"lead"|null`、`teamSize:N|null`（`nodePrompt` 对 lead 追加：受管 lead、原生 subagent 直派一阶、最多 N 名、成员不能再派/不充当独立验收、亲自核验整合、勿调用 `cluster_*`/审批）。lead 不增加 unit 数/真实分母/独立单元数；仍是 1 个 unit，可作 canary u1；成员不建 unit、不建节点。七构型、`canary:false` 多单元 G2、`writeScope` 重叠拒绝与 `coupling` 强制链规则都不因 W68 改变。
- `plan.maxFixRounds` 等新字段均为追加式；旧请求（不含 `role/teamSize/maxFixRounds`）除「独立验收默认 1 轮」外计划输出与 W66 相同。W68 无新 env/flag/拓扑/工具参数以外的状态文件。
- **第二轮红队 P1-3（最终）**：受管 lead（`units[].role==="lead"`）强制 **`session`** 执行体。计划期 `normalizeUnitSpecs` 对 `unit.nodeMode` 若存在且非 `null` 且 `!== "session"` → 追加 error → `plan_invalid`；`buildPlan`/请求校验对 `policy.nodeMode`、`options.policy.nodeMode`、`request.plan.nodeMode`、`request.nodeMode` 任一非 `"session"` → `plan_invalid`（文案点名「受管 lead 不支持 subagent 执行体…必须用 session」）。不在计划期静默回退；普通节点缺省/显式 `subagent` 不受影响。`plan` 产物不新增字段。runner 在同一规则上再做双层 `lead_requires_session` 运行期兜底（见 `runner-v3.md §10`、`engine-runtime-v3.md §17.3`）。
- **第二轮红队 P0/P2 交叉**：P0-1 工具面与 `plan-v3` 无关（`runner-v3.md §10`）；P1-2 多轮修复后计划字段不变；`policy.nodeMode:"subagent"` 即使仅由 `options/plan/request` 任一层传入也被拒绝，不会落到节点后才发现。

## W69–W71 补充（2026-12-18）：`plan.budget` 冻结与 v4 additive 审计字段（W71 已合 main，最终 `62eb2cb`）

- **W70-3（已在 main `628e1ce`）**：`buildPlan` 在计划冻结时调用 `freezeBudget(units, request.plan.budget)`，结果写入 `plan.budget`（仅新计划；旧快照无 `budget` 不追溯）。`plan.budget` 只允许正整数 `maxTotalTokens`/`maxWallMs`（部分覆盖保留另一维默认），未知键/非正整数 → `errors` → `plan_invalid`（fail-closed）；显式覆盖记 `source:"explicit"`，全默认记 `source:"default"`。冻结字段：`{maxTotalTokens,maxWallMs,unitsAtFreeze,teamMembersAtFreeze,budgetN,formulaVersion:"w70-3.budgetN.v1",defaultsVersion:"w70-3.defaults.v1",source:"default"|"explicit",frozenAt}`。**`budgetN = units.length + Σ(role:"lead" 且整数 teamSize>0 的 teamSize)`**（无 lead 时即 `units.length`；与预设/并发 `units.length`、验收分母分开；不因重试/修复/派生节点增长）。默认：`budgetN=1 → 2,000,000 token / 24h active`；`budgetN≥2 → max(5,000,000, 750,000×budgetN) / 72h active`；raw 多单元/serial/continuous/batch/dag 全入口同一公式。例：raw4/serial2→5M/72h；单独 lead(teamSize8)→budgetN=9→6.75M/72h；lead(teamSize8)+1 普通 unit→budgetN=10→7.5M/72h。未来 `addUnits/event` 追加不自动放大预算，须显式调整。
- **W87（token 软治理）不改变计划期冻结契约**：`plan.budget`/`campaign.budget` 初始仍只接受正整数 `maxTotalTokens`/`maxWallMs`，未知键/非法值 `plan_invalid` fail-closed，缺省按 `budgetN` 分档默认；`plan.budget` 仍是审计快照，运行期本项目负责人 `cluster_budget` 调/取消 token 软上限只改 `campaign.budget` 并在账本留证，不回写 plan revision。`maxWallMs` 运行期始终硬上限，仅验证人类可调；上述公式/分档/来源不变。
- **W71（已合 main：核心 `c1232f7`、收尾 `7908b8a`（wt/w71-sub `0c15e53`）、面板补线 `62eb2cb`；以下为最终实现口径，v4 审计字段为 additive 兼容扩展，旧计划/旧快照不补写）**：
  - `cluster_run` 新工具层给新计划盖 `plan.defaultsVersion`（当前 `KNOWN_DEFAULTS_VERSIONS=["2026-12-18.1"]`）；未知值 `errors` `defaults_version_unknown: …` fail-closed；旧请求重放（直接 `engine.startCampaign`/旧命令，无该标记）走 legacy 默认，输出/哈希不变。
  - **新默认（仅带 `plan.defaultsVersion` 的新计划）**：`capacity` 缺省 `{execute:4,integrate:4,verify:4,tool:4}`（`effectiveK=4`）、`policy.maxParallel` 缺省 `4`、`policy.canary` 缺省 `true`；legacy 仍 `{4,2,2,4}`/`maxParallel:2`/旧 canary 语义。`policy.concurrency` 保留接受但 deprecated no-op（有效并行 = `min(capacity.execute,integrate,verify,tool,maxParallel,全局effectiveK)`）。
  - **四预设（顶层 `preset`，预设目录 v1 冻结）**：`batch`→`mapReduce`+`coupling:"independent"`（≥2 同质独立单元；并行写不允许 `writeMode:"shared"`/任一 `risk:"r3"`）；`dag`→`dynamicDAG`（同并行约束、不重写显式 `dependsOn`）；`serial`→`serialWorkflow`；`continuous`→`eventDriven`+`duration:"continuous"`；四预设 `canary:true`、`verify:true`、`maxFixRounds:1`。`batch/dag` 缺省 `capacity` 四项=`N`、`maxParallel=N`（`N=min(units.length,64)`，再受全局 effectiveK 钳制，缺省 10）；`serial/continuous` 四项=`1`、`maxParallel=1`。显式 `capacity/policy` 逐字段覆盖预设；显式 `units/role/teamSize/writeScope/dependsOn` 永不改写；`permission/stage/risk/writeMode/redlines/autonomy/nodeMode` 不设预设默认；与预设不变量冲突 → `errors` `preset_conflict: …`，未知 preset → `preset_invalid: 未知 preset … 可用值：batch/dag/serial/continuous … 迁移提示`（七 topology 仍合法：`mapReduce→batch`、`dynamicDAG→dag`、`serialWorkflow→serial`、`eventDriven→continuous`；`deterministic/single/smallCell` 仅显式 topology）；显式 `verify:false` 允许但 warning「未独立验收 / 不自动修复」，sources 记 `explicit`。
  - **`maxFixRounds` 来源与单单元 canary**：`plan.maxFixRoundsSource` ∈ `explicit`｜`preset:<id>@1`｜`default:<defaultsVersion>`｜`legacy`（始终可见，`maxFixRounds=0` 也显示）；显式 `verify:false` 或未要求独立验收时默认 0，预设/独立验收缺省 1；`!verifyRequested && maxFixRounds>0` 仍 `plan_invalid`。新计划物化 `plan.canary={requested: policy.canary!==false, effective: requested && unitCount>1, reason: "disabled_by_policy"|"multi_unit"|"single_unit"}`：单单元新计划 `effective:false` 不做首单元探针也不做完成时轻验收；多单元显式 `canary:false` 仍被 G2 拒。旧快照无 `plan.canary` 回退 `policy.canary` 旧语义。
  - **计划物化（仅新计划/带 preset，additive，不补写旧快照）**：`plan.preset={id,version,applied,sources,requestedN?,plannedN?}`、`plan.defaultsVersion`、`plan.topology/capacity/policy/verify/verifyPrompt/maxFixRounds`（与 `campaign.*` 同值）、`plan.canary`、`plan.defaultsApplied={topology,coupling,duration,capacity:{execute,integrate,verify,tool},maxParallel,canary,verify,maxFixRounds}`（每项 `explicit`｜`preset:<id>@1`｜`default:<dv>`｜`rule`｜`legacy`）、`plan.maxFixRoundsSource`。**最终 `plan.budget` 语义**：`planner.freezeBudget` 严格校验并冻结到 `campaign.budget`；`plan.budget` 仅为冻结后的独立审计快照 `{ ...budgetResult.budget }`（写入 `plan revision`，经 `planAuditFields`/引擎 `refreshRevisions` 同源；运行期 `campaign.budget.frozenAt` 等推进不污染 revision）；预算分档/收据/latch 以 W70-3 为准。旧计划/旧快照哈希不变。
