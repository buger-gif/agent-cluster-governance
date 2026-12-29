# Plan v3 契约（单元规格 / DAG preflight / planRevision）

> **公开面说明**：本文 `cluster_run` 等工具入口与 topology/preset 参数是历史内部计划记录，已退出公开面；Agent 公开面只有 `cluster_task`/`cluster_team`/`cluster_user_action`/`cluster_peers`/`cluster_peer_send`（`tool-schemas-v4.md`）。`cluster_task start` 不暴露 topology/preset/capacity 等选择字段。

- 状态：active（当前计划契约；历史实现流水不在本文保留）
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

## 11. 计划期 risk fail-closed

- `normalizeTaskSpec` 不再把缺省 risk 强制成 `r1`：缺省保留 `null`；`isHighRisk(null)` 按「未知」处理，不误判。
- 计划期判定「写任务」：`writeMode !== "readOnly"`（显式）、`stage ∈ {S2,S3,S4}`（显式或归一后）、`permission !== "readonly"`、任一单元 `writeScope` 非空，四者任一成立。
- 写任务缺 risk → `errors` 追加 `缺少 risk：写任务必须显式声明风险等级 r0–r3（fail-closed，服务端不做默认推断）`，campaign `blocked`；纯只读任务缺 risk → 默认 `r1` 且 `taskSpec.riskSource="default-readonly"`。
- 有效风险 = max(`taskSpec.risk`, 所有单元 `risk`)；任一单元 `reversible === false` 视为 `r3`。有效风险为 `r3` 且 stage ≠ S4 → 计划期报 `单元 … 声明 r3/不可逆（…），有效风险按 r3 处理，需 S4 + 人类审批（当前 Sx）`，不留给执行期。
- `plan.integrate` 归一只接受字符串或 `{title?, prompt}`（字符串等价 `{prompt}`），空/非法类型进 `errors`，不再静默丢弃。
- `nodeRisk` 遇到未知 risk 按 `r2` fail-closed；`effectiveCampaignRisk(campaign)` 供 `launch()` 使用（含节点级 risk 与不可逆）。

## 12. 相关测试

- `planner.test.js`：写任务缺 risk → blocked；只读缺 risk → r1 + riskSource；unit.writeScope 缺 risk → blocked；单元 r3 → 阶段门 blocked；显式非法 autonomy → `unknown autonomy`。
- `engine-runtime.test.js`：`effectiveCampaignRisk` 取 max、`reversible:false` → r3、`launch()` 拦截。
- `engine-topology.test.js`：显式拓扑/模型优先、非法或与单元数冲突 → blocked、`topologyDecidedBy` 记账。

## 13. 模型选型：强度与能力等级只来自人工标记 / 平台声明

人类已拍板：模型「强弱（tier）」**只能由人类手动标记**（写 `models.json`；面板「资源 → 模型强度」或项目负责人模型调用 `cluster_user_action action=model_tier`），插件不得按模型名字或启发式推断。未标记的模型不参与自动选型。

- **tier 唯一来源**：`models.json` 的 `override.tier`（面板或 `cluster_user_action` 保存）合法 1–3 时使用；否则 `tier = null`、`tierEvidence = {kind:"unmarked", note:"未手动标记强度"}`。已删除 `tierFromName` / `inferTier` 及一切按名字推 tier 的代码。
- **单能力等级来源**：只来自 (a) `override.capabilities[cap]`（人工）与 (b) 平台声明字段——`contextWindow`→`longContext`、`inputModalities` 含 image→`vision`、`reasoning.efforts` 数量 ≥2→`reasoning`，证据 kind 为 `declared`。名字正则（reasoner/thinking/o1→reasoning、coder/code→coding、formal/proof、research、no-tools）全部删除。
- **`costTier` / `latencyTier`**：只来自 override，缺省中性值 2；不再由名字推断。
- **need 表达强弱**：`needsForKind` 生成 `need.tier`（unit 与 verify/audit/integrate/cell 均 ≥2），`requirements` 只保留 Agent/单元显式给出的 `unit.capabilities`（level 2，为空则不产生 capability 门槛）；`contextWindow`（verify/integrate/cell 64000，其余 32000）与 `requiresTools` 规则保留。
- **`modelEligible` 硬过滤**：`model.tier == null` → 不合格，理由「强度未标记（请在面板或负责人会话通过 cluster_user_action 手动标记）」；`model.tier < need.tier` → 不合格，理由「强度 X < 要求 Y」；显式 capability 需求仍按等级检查（`capability 0 < required 2` 这类具体理由）。
- **`selectModel` 排除未标记**：未标记模型进 `rejected`，不参与打分；`resolveModelChoice`（显式 `unit.model` / `plan.model`）只校验可用性，不因未标记而拦截——**显式即允许**。
- **面板**：tier 下拉首项「强度：未标记（不参与自动选型）」，未标记 badge 显示「未标记」（不再出现「（推断）」「自动（按能力推断）」）。
- 测试：`tests/catalog.test.js`（未标记 tier=null、名字不再提升能力、未标记不自动选型但显式放行）、`tests/contracts.test.js`（`need.tier` 未标记/不足/缺省不误杀）、`tests/planner.test.js`（need 不含自动 capability 门槛、强弱用 need.tier 表达）、`tests/panel-source.test.js`（文案断言）。

## 14. 集成/验收/审计节点由 lead 决定

- `request.plan.integrate`：只有显式给出（字符串或 `{title?, prompt}`）才建 `integrate` 节点；不再按 `unitNodes.length>1 && topology…` 自动加。
- `request.plan.verify`：
  - `true` 或非空 `verifyPrompt` → 建 `verify` 节点；
  - `false` → 不建；`campaign.verification = { mode:"lead-self", decidedBy:"lead" }`，收口按「单元完成 + 生产者会话结束 + 证据齐全」，**不伪造 `unit.verified`**；
  - 非布尔 → `errors`（fail-closed）；
  - 不传/`null` → 不建；`mode="unspecified"`，收口 `blockedReason` 写「待验收：…」，不静默替 lead 决定。
- `audit` 节点依赖 `verify`：只在 `verify` 存在且 `attention=decision` 或风险 r2/r3 时生成。
- `missionComplete`：`mode="lead-self"` 的单元满足上述简化条件即计入；`mode="independent"` 仍要求独立 verifier 的 accepted/verified/validated。
- 旧工具入口（历史；`cluster_run` 已退出公开面）曾新增 `verify` / `topology` / `model` 参数并透传到 `plan`；`plan.verify` 只认布尔值。
- 测试：`tests/planner.test.js` 新增 5 条（默认不建节点、integrate 显式、verify=false、非布尔 fail-closed、missionComplete lead-self）；engine 套件既有用例显式 `plan.verify=true`/`integrate` 以保留原断言强度。

## 15. 修复轮、受管 lead 编制与 v4 审计字段

- **`maxFixRounds`**：可选 0..3 整数，越界/非整数 → `errors` → `plan_invalid`。独立验收计划未显式给出时默认 1 轮；未要求独立验收的计划默认 0；显式 0 关闭。`lead-self` 永不自动修复。`maxFixRounds>0` 需要独立验收，否则报错。写入 `campaign.maxFixRounds/fixRounds=[]/currentFixRound=0`；旧快照缺字段按 0/`[]` 读，不追溯。自动修复轮行为见 `engine-runtime-v3.md`。
- **`units[].role/teamSize`**：`role` 为 `"lead"` 或 `null`；`role:"lead"` 必须整数 `teamSize` 1..8；普通 unit 的 `teamSize` 仅 `undefined/null` 合法；非法值进 `errors` → `plan_invalid`。受管 lead 计划期要求 `effectiveK(capacity) >= 1+max(teamSize)`，否则 `plan_invalid`（点名容量不足与处方）。`units[]` 投影增 `role/teamSize`；对应节点增 `teamRole/teamSize`，lead 的 prompt 追加受管要求（受管 lead、原生 subagent 直派一阶、最多 N 名、成员不能再派/不充当独立验收、亲自核验整合、勿调用治理工具/审批）。lead 仍是 1 个 unit，不增加分母，可作 canary u1；成员不建 unit/节点。
- **受管 lead 强制 `session`**：计划期对 `unit.nodeMode`、`policy.nodeMode`、`options.policy.nodeMode`、`request.plan.nodeMode`、`request.nodeMode` 任一非 `"session"` → `plan_invalid`（不静默回退；普通节点仍可用 `subagent`）。runner 运行期再闸 `lead_requires_session`。
- **`plan.budget` 冻结**：`buildPlan` 调用 `freezeBudget(units, request.plan.budget)`，结果写入 `plan.budget`（仅新计划；旧快照不追溯）。只允许正整数 `maxTotalTokens`/`maxWallMs`（部分覆盖保留另一维默认），未知键/非法值 → `errors` → `plan_invalid`；`source` 记 `explicit`/`default`。冻结字段：`{maxTotalTokens,maxWallMs,unitsAtFreeze,teamMembersAtFreeze,budgetN,formulaVersion:"w70-3.budgetN.v1",defaultsVersion:"w70-3.defaults.v1",source,frozenAt}`。**`budgetN = units.length + Σ(role:"lead" 且整数 teamSize>0 的 teamSize)`**（无 lead 时即 `units.length`），不因重试/修复/派生节点增长。默认：`budgetN=1 → 2,000,000 token / 24h active`；`budgetN≥2 → max(5,000,000, 750,000×budgetN) / 72h active`。`plan.budget` 仅为审计快照，运行期调额只改 `campaign.budget` 与账本，不回写 plan revision；`maxWallMs` 运行期始终硬上限，仅验证人类可调。
- **默认值版本**：带 `plan.defaultsVersion` 的新计划缺省 `capacity={4,4,4,4}`（effectiveK=4）、`policy.maxParallel=4`、`policy.canary=true`；legacy 仍 `{4,2,2,4}`/`maxParallel:2`/旧 canary 语义；未知 `defaultsVersion` → `defaults_version_unknown`。`policy.concurrency` 保留接受但 deprecated no-op。有效并行 = `min(capacity.execute,integrate,verify,tool,maxParallel,全局effectiveK)`。
- **四预设**（顶层 `preset`）：`batch`→`mapReduce`+`coupling:"independent"`（≥2 同质独立单元；并行写不允许 `writeMode:"shared"`/任一 `risk:"r3"`）；`dag`→`dynamicDAG`（同并行约束、不重写显式 `dependsOn`）；`serial`→`serialWorkflow`；`continuous`→`eventDriven`+`duration:"continuous"`。四预设 `canary:true`、`verify:true`、`maxFixRounds:1`；`batch/dag` 缺省 `capacity` 四项=`N`、`maxParallel=N`（`N=min(units.length,64)`，受全局 effectiveK 钳制），`serial/continuous` 四项=1、`maxParallel=1`。显式 `capacity/policy` 逐字段覆盖；显式 `units/role/teamSize/writeScope/dependsOn` 永不改写；`permission/stage/risk/writeMode/redlines/autonomy/nodeMode` 不设预设默认；预设冲突按 `errors` fail-closed。
- **v4 审计字段**：plan revision payload 可选追加 `preset/defaultsVersion/canary/defaultsApplied/maxFixRoundsSource/budget`；仅当计划存在该字段才写入，旧计划不补写、哈希不变；校验非法 fail-closed。`schemaVersion`（正整数）、`capacity`、`policy`、`verify`、`maxFixRounds` 等见 `revisions-v3.md`。
- **验证**：字段/行为以当前测试与 `bash dsh-plugin/scripts/gate.sh --quick` 为准。
