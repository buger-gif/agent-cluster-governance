# PolicySchema v3 契约（`normalizePolicy`）

> **0044 收敛注记（2026-12-22，待实现验证）**：本文 `cluster_run.policy` 等参数是旧公开面的内部策略记录；Agent 公开面只剩 `cluster_task`/`cluster_team`/`cluster_peers`/`cluster_peer_send`（`tool-schemas-v4.md`），`cluster_task start` 不得暴露 topology/preset/capacity 等选择字段。内部策略仍可被新主链调用，但不得再作为 Agent 可选入口或验收依据。

- 状态：active（阶段1 A8 交付，spec 0003 §7 P1-7）
- 实现：`dsh-plugin/lib/contracts.js`（`normalizePolicy` / `POLICY_DEFAULTS` / `POLICY_LIMITS` / `PolicyError`）
- 测试：`dsh-plugin/tests/contracts.test.js`（A8 新增 17 条，旧 9 条逐字保留）
- 依赖：零第三方依赖，ESM，纯函数。

## 1. 语义

`normalizePolicy(input?) -> Readonly<Policy>` 是**严格归一**入口：

1. 缺失字段补安全默认值（见 §4）；
2. 显式字段逐项校验，**未知字段、错类型、NaN、Infinity、小数、负数、越界、非法枚举一律拒绝**；
3. 任一字段不合法 → 抛 `PolicyError`（422，`code: "invalid_policy"`，逐字段 `details`），**不做部分成功**；
4. 成功时返回**深度冻结**对象，且幂等：`normalizePolicy(normalizePolicy(x))` 成功且与原结果 deepEqual。

> 铁律：`autonomy` 非法时**绝不回退 `auto`**。旧函数 `normalizeAutonomy(value, fallback="auto")` 的回退语义原样保留，两条路径互不改写；需要 fail-closed 的入口只走 `normalizePolicy`。

输入约束：`undefined`/`null` 视为空对象（全默认）；其余必须是**普通对象**（原型为 `Object.prototype` 或 `null`），数组、字符串、数字、函数、`Date` 等一律 `PolicyError`。只读取自有属性（`hasOwnProperty`），原型链不参与。

## 2. 字段、边界与默认值

数字字段是**闭区间** `[min, max]`，且必须是有限整数（`Number.isInteger`）。

| 字段 | 类型 | 边界 | 默认值 |
|---|---|---|---|
| `maxParallel` | int | 1..64 | 2 |
| `concurrency` | int | 1..64 | 2 |
| `retryLimit` | int | 0..10 | 1 |
| `nodeTimeoutMs` | int | 0..86400000（0 = 不限） | 0 |
| `noProgressMs` | int | 60000..86400000 | 600000 |
| `reportIntervalMs` | int | 60000..86400000 | 600000 |
| `queueTimeoutMs` | int | 1..86400000 | 600000（W46：排队超时；未拿到容量槽位超时即节点 failed + digest 汇报；W66：`queue_timeout` 是容量事实，不进 strictEnvelope 闸门归因，保留 `code=queue_timeout`/`queueTimeout`/容量原因走既有失败/重试路径，见 `engine-runtime-v3.md` §16） |
| `stallLimit` | int | 1..10 | 2 |
| `retentionDays` | int | 0..3650 | 30 |
| `questionTimeoutMs` | int | 60000..604800000 | 172800000 |
| `canary` | boolean | — | `true` |
| `autonomy` | enum | `auto` / `guided` / `strict` | `auto` |
| `modelPolicy` | enum | `balanced` / `quality-first` / `cost-first` | `balanced` |
| `nodeMode` | enum | `session` / `subagent` | `session` |
| `attention` | enum | `dashboard` / `digest` / `decision` / `p0` | `dashboard` |
| `verifierIndependentFamily` | boolean | — | `true` |
| `allowCreateWorkspace` | boolean | — | `false`（2026-12-17 修正：此前本表误写 `true`；`contracts.js` 的 `POLICY_DEFAULTS` 与插件 `DEFAULT_POLICY` 都是 `false`，不自动创建工作区） |
| `timeoutMs` | int | 0..86400000，旧字段（见 §3） | 镜像 `nodeTimeoutMs` |

默认值遵循 spec 0003 的安全下限：`retryLimit` 不为 0 默认放大、`nodeTimeoutMs` 默认不限但保留上界、`retentionDays` 非负、`questionTimeoutMs` 上限 7 天防人类注意力被无限占用。

### 2.1 返回对象的形状

返回对象固定含 **17 个键**（上表全部字段，含旧 `timeoutMs`），方便 B 层直接以归一结果替换 `campaign.policy`，旧读取方（runner/engine 读 `policy.timeoutMs`）行为不变。

### 2.2 工具面四字段与容量口径（2026-12-17，0015 B2）

- `cluster_run.policy` 此前只声明了旧字段，`modelPolicy`/`verifierIndependentFamily`/`attention`/`stallLimit` 会被工具层静默剥掉；现在四字段进入工具 schema 并原样交给引擎 `normalizePolicy`。缺省与上表一致：`modelPolicy="balanced"`、`verifierIndependentFamily=true`、`attention="dashboard"`、`stallLimit=2`。`stallLimit` 边界 1..10 由 `normalizePolicy` 强制（越界 422 `invalid_policy` 逐字段 details）；**工具 JSON schema 只写 `type:"integer"`，不写 `minimum/maximum`**，以免两套边界漂移。
- `allowCreateWorkspace` 缺省 `false`；`canary` 缺省 `true`；`nodeMode` 缺省 `session`；`maxParallel` 缺省 `2`（注意 `contracts.js` 的 `POLICY_DEFAULTS.stallLimit=2`、`index.js` 的 `DEFAULT_POLICY` 另有 `timeoutMs:20min` 等运行时配置项，以各自入口为准，工具调用走 `normalizePolicy`）。
- **容量两个口径不要混**：
  - **计划级 `capacity`**：`cluster_run.capacity` 缺省 `{execute:4, integrate:2, verify:2, tool:4}` → 计划 `profile.effectiveK = min(四项) = 2`；要 N 路并发须四项都 ≥ N，且同时受就绪 DAG 宽度与 `policy.maxParallel` 钳制。`policy.maxParallel` 缺省 2，只钳本 campaign。
  - **全局调度 `capacity.effectiveK`**：插件配置缺省 **10**（`DEFAULT_CONFIG.capacity.effectiveK=10`），引擎无配置时回落 **4**；面板「资源 → 并行度」、`cluster_capacity` 与 `POST /api/capacity {effectiveK}` 改的是这同一个**全局**值，只影响之后的新派发，不回溯旧 campaign，也不改写本单计划 `profile.effectiveK`。回执容量行 `capacityLine` 在全局值 ≠ 计划值时额外标注 `全局调度 effectiveK g`。
- 容量回执与派工提示（`capacityLine` / `advisories`：`verify_unspecified`、`parallel_clamped`）是 `cluster_run` 的瞬态返回，不写入 `policy`、不写账本；规则文案见 `tool-schemas-v3.md` §1。

### 2.3 计划期构型/耦合与 canary 校验（W66，2026-12-17）

- **默认值不变**：`POLICY_DEFAULTS` / `normalizePolicy` 未改；`maxParallel` 缺省 2、`canary` 缺省 true、`nodeMode` 缺省 `session`；计划 `capacity` 四项缺省 `{execute:4,integrate:2,verify:2,tool:4}` → 计划 `effectiveK=min(四项,…)=2`。要 N 路须 capacity 四项与 `maxParallel` 均 ≥N（且依赖就绪、全局容量允许）。
- **G2 `canary`（已有校验，W66 只把失败 `detail` 改自解释）**：计划期对 `unitNodes.length > 1` 要求 `policy.canary === true`；显式 `false` → G2 check 名 `canary` 不过 → `campaign.errors` 含 `canary: false（多单元必须 policy.canary:true：首单元探针完成后自动放量；不要拆单绕过——拆成多个单单元 campaign 只会失去批量并行与统一验收）`，引擎建单返回 `plan_invalid`（不是 bug；不得拆成多个单单元 campaign 绕过）。正确做法：保持 `canary:true`，把最快/最小单元放 u1 作探针，首单元完成并通过轻验收后其余就绪单元自动按依赖/并行度放量。单单元计划不受此限。`detail` 仍保留原 `String(policy.canary)`；策略形状/范围/默认值未改。
- **G1 构型/耦合冲突（W66 新增计划期拒绝）**：`planner.buildPlan` 对显式 `topology∈{dynamicDAG,mapReduce,deterministic}` 且 `coupling∈{producerConsumer,reciprocal}` 追加 `errors`，G1 `errors empty` 不过 → `plan_invalid`。原因：这两种 `coupling` 在 `buildPlan` 强制 u1→u2→… 串链并覆盖 `dependsOn`、并发 1，与图型按 `dependsOn` 调度矛盾；`detail` 建议 `coupling:"independent"` 或显式 `topology:"serialWorkflow"`（`reciprocal` 配 `"smallCell"`）。规则兜底的 `topologyFor` 对 `producerConsumer` 返回 `serialWorkflow`、对 `reciprocal` 返回 `smallCell`，不触发本检查。`coupling` 字段本身枚举/边界不变。
- **未改**：`normalizePolicy` 不负责拓扑/耦合冲突；无新增 policy 字段、无新增开关、无自动 replan/迭代策略。运行期 `queue_timeout` 归类与终态单调冻结见 `engine-runtime-v3.md` §16。

## 3. 旧字段兼容

- **`timeoutMs` 输入别名**：只给 `timeoutMs` 时按 `nodeTimeoutMs` 校验并映射；只给 `nodeTimeoutMs` 时输出镜像同值；两者同给时必须**严格相等**，否则 `PolicyError`（`field: "timeoutMs"`，reason 说明冲突）。
- **旧 `planner.js` 的 `DEFAULT_POLICY` 字段集可直接传入**：其 `timeoutMs: 1200000` 被映射为 `nodeTimeoutMs`，未列出的新字段补默认值。
- **旧导出语义冻结**：
  - `normalizeAutonomy(value, fallback="auto")` 仍回退 fallback；
  - `effectiveK(capacity)` 缺项仍返回 0（严格入口是新增的 `assertEffectiveK`）；
  - `grantCovers(grant, request, policyVersion)` 仍是三参、仍绑定 action/scope/inputHash/policyVersion/risk/expiresAt。
- `POLICY_LIMITS`、`POLICY_DEFAULTS`、状态常量均深度冻结，调用方可安全共享，不会被下游篡改。

## 4. 错误形状

```js
class PolicyError extends Error {
  name = "PolicyError";
  code = "invalid_policy";
  status = 422;
  details = Object.freeze([{ field: string, reason: string }, ...]);
}
```

- 校验会**收集全部字段错误**再一次性抛出（不是只报第一个），便于调用方逐条修正。
- `reason` 是稳定英文短语，如：
  - `unknown policy field`
  - `must be a number (got "2")` / `must not be NaN` / `must be finite` / `must be an integer (got 2.5)`
  - `must be within 1..64 (got 0)`
  - `must be one of: auto, guided, strict (got "fast")`
  - `must be a boolean (got 1)`
  - `must equal nodeTimeoutMs when both are provided (got 1000 vs 2000)`
  - `must be a plain object (got array)`
- 未知字段（含 JSON 文本里的 `__proto__` 自有属性）按字段名逐条报告，不会被静默丢弃或写入对象原型。

## 5. 状态常量

| 常量 | 值 | 说明 |
|---|---|---|
| `TERMINAL_STATUSES` | `completed`、`cancelled` | 不可逆终态，只有这两个 |
| `CAMPAIGN_STATUSES` | `planning`、`planned`、`running`、`listening`、`awaiting-human`、`paused`、`blocked`、`deferred`、`completed`、`cancelled` | 覆盖 state-files.md 契约与 engine 实际写入 |
| `NODE_STATUSES` | `pending`、`running`、`submitted`、`accepted`、`rejected`、`failed`、`awaiting-human`、`deferred`、`completed` | 同上 |

判定函数 `isTerminalStatus` / `isKnownCampaignStatus` / `isKnownNodeStatus` 对非字符串输入返回 `false`，不抛错。三组常量均冻结，禁止 `push`。

## 6. 配套严格函数

- `assertEffectiveK(capacity)`：`execute/integrate/verify/tool` 必须**正整数**，否则 `PolicyError`（逐字段 details）；返回四者最小值。忽略额外键。旧 `effectiveK()` 不变。
- `normalizeUsage(usage)`：只有非负整数记真实值；缺失/负数/NaN/小数/非数字记 0，并用 `unknown: true` + `unknownFields: ["input"|"output"]` 标注“这不是真实的 0”，不伪造成功。返回深度冻结对象 `{input, output, unknown, unknownFields}`。

## 7. 与 B 层（执行环）的集成约定

1. 请求里的 `policy` 先过 `normalizePolicy`，失败即 422 拒绝启动（不落库、不尝试部分启动）。
2. 落库/进 ExecutionRevision 的 `policy` 用归一结果，`policyHash` 基于归一结果计算（B 层 revisions 模块负责）。
3. 读取方继续使用 `policy.timeoutMs` 或 `policy.nodeTimeoutMs` 均可，二者恒等。
4. 校验失败时按 `error.details` 生成人类可读提示；不要把 `PolicyError` 折叠成通用 500。

## 8. 变更记录

- 2026-12-14：初版（A8）。新增 `POLICY_LIMITS`/`POLICY_DEFAULTS`/`PolicyError`/`normalizePolicy`、状态常量与判定、`normalizeUsage`、`assertEffectiveK`；旧导出语义不变。
- 2026-12-17（0015 B1/B2）：工具 schema 补四字段（`modelPolicy`/`verifierIndependentFamily`/`attention`/`stallLimit`）并注明默认值；修正 `allowCreateWorkspace` 默认值为 `false`；补计划/全局 effectiveK 口径；`stallLimit` 1..10 只在 `normalizePolicy` 强制、JSON schema 不写 min/max；schema 返回键数与默认值未变。
- 2026-12-17（W66）：默认值/形状/边界不变；新增 §2.3 记录计划期多单元 `canary:false` 被 G2 拒（`plan_invalid`，正确 `canary:true`+u1 探针）与显式图型 topology × 强串 coupling 的 G1 冲突拒绝（`topologyFor` 兜底不误伤）；`queueTimeoutMs` 注补 `queue_timeout` 不误归因 envelope 闸门（§16 engine-runtime）。
- 2026-12-18（W69–W70）：`policy` 形状/默认值/`POLICY_DEFAULTS`/`normalizePolicy` 不变；W70-1 状态派生（阻断分类/`nextAction`/派生验收）与 W70-3 预算冻结不改 policy schema；W70-2 归档不改 policy。W71 已合 main（最终 `62eb2cb`）口径见下。

## W71 补充（2026-12-18，已合 main：核心 `c1232f7`、收尾 `7908b8a`；最终 `62eb2cb`）：新计划 policy 默认与 `concurrency`

- **新计划默认（仅带 `plan.defaultsVersion="2026-12-18.1"` 的新计划）**：`policy.maxParallel` 缺省由 legacy `2` 变为 **`4`**；`policy.canary` 缺省仍 `true`（单单元新计划物化 `plan.canary.effective:false` 不探针不轻验收；多单元显式 `canary:false` 仍被 G2 拒）；`capacity` 四项缺省对称 `{execute:4,integrate:4,verify:4,tool:4}` → `effectiveK=4`（legacy/旧请求重放仍 `{4,2,2,4}` → 2、`maxParallel:2`、旧 canary 语义；`plan.capacity`/`policy` 显式逐字段覆盖，预设 `batch/dag` 缺省四项=`N`、`maxParallel=N`（N=min(units.length,64)，受全局 effectiveK 钳制，缺省 10），`serial/continuous` 四项=1、`maxParallel=1`）。真正调度字段仍为 `capacity` 四项 + `maxParallel`（有效并行 `effectiveK=min(execute,integrate,verify,tool,maxParallel,全局effectiveK)`）。
- **`policy.concurrency`**：保留接受但为 **deprecated no-op**（原样归一化记录，不参与调度/并发计算），列入 `RUNTIME_CAPABILITIES.deprecatedPolicyFields`/`POLICY_DEPRECATIONS`（`lib/runtime-info.js`）；`POLICY_FIELDS` 列表不变。`policySchema` 顶层形状/键集不变；`stallLimit`/`retryLimit`/`timeoutMs`/`queueTimeoutMs`/`modelPolicy`/`verifierIndependentFamily`/`attention`/`allowCreateWorkspace`/`nodeMode`/`autonomy` 默认与边界不变。未知 `defaultsVersion` fail-closed（`defaults_version_unknown`）；`plan.budget` 的 W70-3 冻结/校验/分档见 `plan-v3.md`（最终语义：`freezeBudget` 严格校验冻结到 `campaign.budget`，`plan.budget` 仅冻结后审计快照入 revision，运行期不污染）。**W71 已合 main 并计入 1714/88 门禁（18 个专项测试）；真机未验证**。
