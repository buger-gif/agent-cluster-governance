# Revisions v3 契约（plan / execution revision 与 grant 覆盖证明）

- 状态：active（阶段1 W1 A3 交付，spec 0003 §5.3 / §6.5）
- 实现：`dsh-plugin/lib/revisions.js`（`planRevisionOf` / `executionRevisionOf` / `policyHash` / `manualSetHash` / `workspaceBindingsHash` / `grantScopeProof` / `invalidationFor`）
- 测试：`dsh-plugin/tests/revisions.test.js`（16 条）
- 依赖：零第三方依赖，ESM；只 import `node:crypto` 与 `../lib/ledger.js` 的 `canonicalJson` / `sha256`

## 1. 语义与边界

这一层只回答三个问题，全部是纯函数：

1. 当前计划/执行环境对应哪个 **revision/hash**；
2. 一份人类 grant 能否覆盖**当前节点请求的 scope 与 revision**；
3. 约束变化后，已完成的节点应该 **none / stale / retry / reapprove**。

不做 I/O、不读写 grant 存储、不 append 账本、不启动节点。输入对象不被修改；计算结果只依赖传入值（`grantScopeProof` 的 `now` 可由 `current.now` / `request.now` / `grant.now` 注入，缺省才取墙钟）。

## 2. canonical JSON 与 hash 基元

所有 hash 都走 `lib/ledger.js` 的 `sha256(canonicalJson(value))`：

- 对象键递归排序；数组顺序保留（除 `manualSetHash` / 数组形态 `workspaceBindingsHash` 显式做集合语义）；
- 只接受 JSON 值：拒绝 `undefined`、函数、Symbol、`NaN`、`Infinity`、循环引用、非普通对象（`Date` 归一为 ISO 字符串）；
- 输入不可 canonical 化 → `RevisionError`（422，`code:"unhashable_value"`），不返回半成品 hash。

`RevisionError` 的 `details` 始终是数组（对象会被包成单元素数组），`status` 固定 422；**grant 不覆盖属于业务结果，不抛错**，由 `grantScopeProof` 返回 `{ok:false, reason, proof:null}`。

## 3. plan revision

```js
planRevisionOf(plan) =
  "pr_" + sha256(canonicalJson({
    units: [{
      id, title, prompt, dependsOn, writeScope, risk, reversible, capabilities
    }],
    integrate,
    verifyPrompt,
    topology,
    policyVersion,
    manualSetHash,
    workspaceBindingsHash
  })).slice(0, 16)
```

| 字段 | 归一规则 |
| --- | --- |
| `units` | 必须是数组；每个 unit 必须普通对象，`id` 非空、trim、≤256；重复 `id` → 422 |
| `unit.title` / `unit.prompt` | 缺省 `""`；必须是字符串 |
| `unit.dependsOn` / `unit.writeScope` / `unit.capabilities` | 缺省 `[]`；必须是字符串数组，每项 trim、非空、≤512；保留顺序（顺序参与 hash） |
| `unit.risk` | 缺省 `null`；非空字符串或 null；trim 后参与 hash |
| `unit.reversible` | 缺省 `null`；布尔或 null |
| `integrate` | 缺省 `null`；任意 JSON 值（对象/数组/字符串等） |
| `verifyPrompt` | 缺省 `""`；必须是字符串 |
| `topology` / `policyVersion` / `manualSetHash` / `workspaceBindingsHash` | 缺省 `null`；为非空字符串（trim 后）；空字符串 → 422 |

- **未知字段忽略**：只有上表字段进入 payload，HTTP/磁盘快照多带的元数据不会改变 revision。
- `units` 数组顺序、`dependsOn`/`writeScope`/`capabilities` 顺序均参与 hash；语义相同但顺序不同视为不同计划，这是有意的保守行为。
- `executionRevision` 是分层 hash：plan revision 变了，execution revision 一定变；仅改 `manualSetHash` / `policyHash` / `workspaceBindingsHash` 也会变。

## 4. execution revision

严格按 spec 0003 §5.3：

```js
executionRevisionOf({planRevision, constraintRevision, manualSetHash, policyHash, workspaceBindingsHash}) =
  "er_" + sha256(canonicalJson({
    planRevision, constraintRevision, manualSetHash, policyHash, workspaceBindingsHash
  })).slice(0, 16)
```

- 五个字段必须都是非空字符串；缺失/空串 → `invalid_execution_parts`。本函数不做前缀/长度格式校验（`pr_`/`cr_`/`mh_`/`pol_`/`wb_` 的形状由各自生成函数保证），集成层若需要可自行加严。
- 字段集合固定：多传字段不进入 hash；少传直接拒绝（fail-closed）。

## 5. policy / manualSet / workspaceBindings hash

| 函数 | 前缀 | 长度 | 缺省 | 语义 |
| --- | --- | --- | --- | --- |
| `policyHash(policy)` | `pol_` | 完整 64 hex | `{}` | 普通对象 canonical hash；`undefined`/`null` 与 `{}` 等价 |
| `manualSetHash(manuals)` | `mh_` | 完整 64 hex | `[]` | 集合语义：每个元素先 canonical，排序去重后再整体 canonical；元素顺序/重复不影响结果 |
| `workspaceBindingsHash(bindings)` | `wb_` | 完整 64 hex | `{}` | 对象 → canonical hash；数组 → 集合语义（排序去重）；`{}` 与 `[]` **不同**，不能互相替代 |

- `manualSetHash` 接受任意 JSON 元素；数组元素为 `undefined` → `invalid_manuals`。
- `workspaceBindingsHash` 只接受普通对象或数组；数组元素为 `undefined` → `invalid_workspace_bindings`。
- 三个函数都返回带前缀的完整 hash，便于直接存入 `executionRevision` payload 与账本。

## 6. grantScopeProof

### 6.1 输入与输出

```js
grantScopeProof({grant, request, current}) -> {
  ok: true,
  reason: "covered" | "covered_subset",
  proof: {
    revision,            // 当前 executionRevision
    scope,               // 请求的 scope（归一后的 JSON）
    hash,                // grant 覆盖证明 hash（64 hex）
    constraintRevision,  // 当前 constraintRevision
    subset: true,
    equal,               // 请求 scope 与 approvedScope 是否完全相等
    revisionsMatch       // execution/constraint revision 是否都与 grant 一致
  }
} | {ok: false, reason, proof: null}
```

- `context` 必须是普通对象，否则抛 `RevisionError("invalid_grant_context")`；`grant` 缺失/非对象 → `missing_grant`；`request`/`current` 缺失按 `{}` 处理。
- `current` 可传字符串，等价于 `{executionRevision: current}`（constraint revision 仍需 request/current 另给）。
- `request.scope` 与 `current.scope` 二选一；`request` 优先。`request.action`、`request.risk`、`request.policyVersion`、`request.inputHash` 同理可回退到 `current`。
- **不抛业务错误**：除 `context` 非对象、内部 canonical 化失败外，所有拒绝都返回 `ok:false`。

### 6.2 fail-closed 校验顺序

严格按以下顺序短路，先命中者即 `reason`：

| # | 检查 | 失败 reason |
| --- | --- | --- |
| 1 | grant 存在 | `missing_grant` |
| 2 | request.action 非空 | `missing_action` |
| 3 | grant.action（字符串或数组）包含 request.action | `action_mismatch` |
| 4 | grant.risk 是 `r0/r1/r2/r3` | `missing_risk` |
| 5 | request.risk（或 current.risk）存在 | `missing_risk` |
| 6 | 请求 risk 在枚举内 | `unknown_risk` |
| 7 | 请求 risk 等级 ≤ grant risk（r0<r1<r2<r3） | `risk_exceeds_grant` |
| 8 | grant.policyVersion 非空 | `missing_policy_version` |
| 9 | 请求 policyVersion 存在 | `missing_policy_version` |
| 10 | 两者字符串严格相等 | `policy_version_mismatch` |
| 11 | grant.expiresAt 存在 | `missing_expiry` |
| 12 | expiresAt 可解析且 >0 | `invalid_expiry` |
| 13 | `expiresAt > now` | `expired` |
| 14 | grant 与请求均有 scope | `missing_scope` |
| 15 | 两侧 scope 形状合法 | `invalid_scope` |
| 16 | 请求 scope ⊆ approvedScope；`grant.scopeAdjusted===true`（仅人类显式调整）时跳过本行 | `scope_expanded` |
| 17 | grant 的 executionRevision/constraintRevision 非空 | `missing_grant_revision` |
| 18 | 当前 executionRevision/constraintRevision 非空 | `missing_current_revision` |
| 19 | execution 与 constraint 的“是否相等”一致 | `inconsistent_revision_binding` |
| 20 | revision 不一致时，scope 必须是严格真子集 | `revision_mismatch` |
| 21 | grant 带 inputHash 时请求必须匹配 | `missing_input_hash` / `input_hash_mismatch` |
| 22 | grant 带 proofHash/hash 时必须等于重算值 | `grant_tampered` |

实现中 expiry 在 scope 之前、revision 在 scope 之后；顺序本身是契约的一部分（用于稳定 reason 与审计叙事）。

### 6.3 risk / policyVersion / expiry

- `risk` 只接受 `r0`、`r1`、`r2`、`r3`；请求 risk 高于 grant → 拒绝。grant risk 未知 → `missing_risk`（不猜默认 r0）。
- `policyVersion` 只做字符串严格相等，不解析 semver；grant 缺失/空串直接拒绝。
- `expiresAt` 支持：毫秒数、纯数字字符串、ISO 字符串、`Date`。`expiresAt <= now` 即 `expired`；`<=0` 或不可解析 → `invalid_expiry`；缺失 → `missing_expiry`。
- `now` 取 `current.now ?? request.now ?? grant.now`；不可解析时回退 `Date.now()`。**宿主应注入 `current.now`**，面板传入的 `now` 不应被信任，否则可影响过期判断。
- `grant.expiresAt` 必须显式存在；没有过期时间的 grant 一律拒绝（不视为永久有效）。

### 6.4 scope 覆盖

`normalizeScope` 把 scope 归一成三种形状：

| 输入 | 内部形状 | 覆盖规则 |
| --- | --- | --- |
| 字符串 | `{kind:"string", value}` | 与 approved 字符串**完全相等**才覆盖；不做路径前缀匹配（字符串是不透明 token） |
| 字符串数组 | `{kind:"paths", values}` | 请求的每个路径都能被 approved 中某一路径覆盖 |
| 维度对象 | `{kind:"object", dimensions}` | 请求的每个维度都必须存在于 approved；每个值按该维度语义覆盖 |

- 字符串 trim、非空、≤2048。
- 数组/对象中的路径值：trim、非空、≤1024；`\` 归一为 `/`；去掉末尾 `/`（根 `/` 除外）；去重。空字符串 → `invalid_scope`。
- 对象维度名 trim 后非空；重复维度名 → `invalid_scope`；值为 `null`/`undefined` 的维度被丢弃；值必须是字符串或字符串数组。
- **路径语义维度**（大小写不敏感的维度名）：
  `path, paths, file, files, dir, dirs, directory, directories, writescope, writescopes, root, roots, workspace, workspaces`。
  覆盖规则 `pathCovers(approved, requested)`：相等；approved 为根（`/`、`.`、空）；或 requested 在 approved 目录前缀下（`approved + "/"`）。其余维度按字符串**完全相等**。
- 请求 scope 的每个维度都必须在 approved 中存在；approved 多出的维度允许。不同 kind（如 approved 是字符串、请求是数组）→ `scope_expanded`。
- 归一化会排序/去重用于相等判断，但 proof 中 `scope` 保留请求值的归一化 JSON（不排序对象键以外的数组顺序）。
- `equal` 用归一化 fingerprint 判断；`subset` 通过且 `equal=false` 才是严格真子集。

### 6.5 revision 绑定

- grant 必须带 `executionRevision` 与 `constraintRevision`（非空字符串；不校验前缀形状）。
- 当前值取 `current.executionRevision ?? request.executionRevision`、`current.constraintRevision ?? request.constraintRevision`。
- 两个 revision 必须“同进同退”：
  - 都与 grant 一致 → `revisionsMatch=true`；
  - 只有一个一致 → `inconsistent_revision_binding`（防止只改一个字段的拼接/篡改）；
  - 都不一致且 scope 相等 → `revision_mismatch`；
  - 都不一致且 scope 是**严格真子集** → 允许，`reason="covered_subset"`；
  - 都不一致且 scope 扩大/不可比 → 已在 §6.2 第 16 步 `scope_expanded`。
- 因此 `reason="covered"` 只表示 revision 一致，不代表 scope 相等；scope 是否相等看 `proof.equal`。
- 设计后果：**任何 plan/constraint revision 变化，只要 scope 不变，旧 grant 都不再覆盖**，必须重新授权。这是有意的 fail-closed；若业务希望“纯汇报格式调整不重批”，应在引擎层选择不要求 grant proof，而不是放宽本函数。

### 6.6 inputHash 与篡改证明

- grant 未带 `inputHash`（null/undefined）时不校验请求 inputHash。
- grant 带 `inputHash` 时，请求必须提供非空 `inputHash` 且字符串相等；否则 `missing_input_hash` / `input_hash_mismatch`。
- 每次成功证明都计算 `proofHash`：

```js
sha256(canonicalJson({
  schemaVersion: 1,
  grantId: grant.grantId ?? grant.requestId ?? null,
  action: grant.action,
  approvedScope: grant.approvedScope ?? grant.scope,
  risk: grant.risk,
  policyVersion: String(grant.policyVersion),
  actor: grant.actor ?? grant.approver ?? null,
  expiresAt,              // 归一化后的毫秒数
  executionRevision: grant.executionRevision,
  constraintRevision: grant.constraintRevision,
  inputHash: grant.inputHash ?? null
}))
```

- grant 若带 `proofHash` 或 `hash`，必须与重算值逐字符相等，否则 `grant_tampered`；不带则不校验（兼容旧 grant）。
- `proof.hash` 就是该值；`proof.revision` 是当前 executionRevision，`proof.constraintRevision` 是当前 constraintRevision，`proof.scope` 是请求 scope。
- 注意 `proofHash` 绑定的是 **grant 里的** revisions/scope/actor/expiry，不是请求的；因此 grant 任意绑定字段被改都会在 proofHash 比对时暴露。

## 7. invalidationFor

```js
invalidationFor(onChange, nodeStatus) -> "none" | "stale" | "retry" | "reapprove"
```

| onChange \ nodeStatus | `completed` | 其他状态 |
| --- | --- | --- |
| `reverify` | `stale` | `none` |
| `retry` | `retry` | `none` |
| `reapprove` | `reapprove` | `none` |
| `none` / 未知 / 空 | `none` | `none` |

- 只对 `status` 严格等于 `"completed"` 的节点触发历史失效；`failed`/`cancelled`/运行中节点不重开。
- 返回的是**建议动作**，实际重开 verify/attempt/审批由调用方执行并记账。

## 8. 与旧 grant / 旧代码的兼容

- `lib/contracts.js` 的旧 `grantCovers(grant, request, policyVersion)` 保持原样，不被本模块替换；新代码应优先调用 `grantScopeProof` 并按 `ok` fail-closed，旧函数只作为过渡期读取路径。
- 旧 grant 字段兼容：
  - `approvedScope` 缺失时读 `scope`；scope 支持字符串、字符串数组、维度对象（旧实现可能只写字符串）；
  - `expiresAt` 支持毫秒数或 ISO 字符串；
  - `action` 支持字符串或字符串数组；
  - `actor` 缺失时读 `approver`，仅用于 proof hash，不用于身份判断（身份仍由 actor.js 的 Actor 层负责）。
- 旧 grant **没有** `executionRevision` / `constraintRevision` → `missing_grant_revision`，不能静默放行；迁移时必须为旧 grant 补绑定或重新签发。
- 旧 `planRevisionOf` 只按 unit 数量/摘要计算的做法被本实现取代：本实现把 unit prompt/deps/writeScope/risk/capabilities 全部纳入，旧 revision 不能继续复用。

## 9. 设计决定与歧义

1. **严格真子集才允许 revision 变化**：task-7 要求“缩小范围时若 current scope ⊆ approvedScope 返回 ok 并附 subset proof”；本实现进一步要求必须是**严格**真子集，scope 相等而 revision 变化 → `revision_mismatch`。理由：scope 没缩小却换了 plan/constraint，说明执行内容已变，不能仅凭“范围没扩大”继续用旧授权。副作用是“纯文案调整”也会要求重批；集成层若认为某类变化无风险，应显式跳过 proof，而不是放宽这里的判定。
2. **字符串 scope 不做路径前缀**：字符串被当作不透明 token（如 `"workspace-a"`），只有数组/对象中特定维度才启用路径语义；避免把 `"src"` 误当目录去覆盖 `"src/lib"`。授权方若要路径语义，应使用 `{writeScope:["src"]}`。
3. **`revision_mismatch` 与 `covered_subset` 的分界**：先判 scope 包含，再判 revision 是否相等；scope 包含但 revisions 不同一律 `covered_subset`（即使请求 scope 与 current scope 不同，本函数只看 `request.scope ?? current.scope`）。调用方应把请求的 scope 传成当前 attempt 的真实 scope。
4. **grant 必须显式带 expiry 与两个 revision**：缺失即拒绝，不假设永久有效或“未绑定=全部”。旧 grant 迁移必须重新签发，这是 fail-closed 的代价。
5. **proofHash 可选**：不带 `proofHash` 的 grant 仍可通过字段校验，但无法证明 grant 本身未被篡改；生产签发路径应始终写入 `proofHash`，读取路径在缺失时可选择拒绝（本函数为兼容旧数据不强制）。
6. **`now` 信任边界**：`current.now` 由宿主注入时才是可信时钟；本函数为纯函数不读系统时间以外的状态，但会回退 `Date.now()`，调用方不要把面板/会话传入的 `now` 放进 `current`。
7. **hash 中的数组顺序**：`planRevisionOf` 的 units 顺序与 unit 内数组顺序参与 hash；`manualSetHash` / 数组形态 `workspaceBindingsHash` 则显式排序去重。二者语义不同，不要互相套用。
8. **未实现**：本模块只做证明与 hash，不生成 grant、不校验签名、不写账本；grant 的签发/存储/审计属于 actor/server 层。

## W69–W71 补充（2026-12-18）：W71 已合 main 的 plan revision 追加可选审计字段（additive）

- **W69/W70（main `628e1ce`）与最终合流**：W71 前本模块未改；最终 main `62eb2cb` 的 `planRevisionOf` 基础 payload 仍为旧字段，另经 `planAuditFields` 追加可选审计字段；`executionRevisionOf` 字段仍严格 5 个（`planRevision,constraintRevision,manualSetHash,policyHash,workspaceBindingsHash`），审计字段经 `planRevision` 传递影响 `executionRevision`，不新增字段；`engine.refreshRevisions` 重算 planRevision 同源展开 `planAuditFields(campaign.plan)`，旧快照无字段哈希不变；W70-1/W70-2 的新状态字段不进入 revision。
- **W71（已合 main：核心 `c1232f7`、收尾 `7908b8a`；最终 `62eb2cb`）**：plan revision payload 追加**可选**字段 `preset`（`plan.preset` 对象）、`defaultsVersion`、`canary`（`plan.canary` 对象）、`defaultsApplied`、`maxFixRoundsSource`、`budget`（`plan.budget` 对象）；仅当计划存在该字段（新计划/带 preset）才写入 payload，旧计划/旧快照缺字段不补写、哈希与旧语义不变；字段经 `optionalJson`/`optionalString` 校验，类型非法 fail-closed；`planAuditFields(plan)` 返回可选键（缺省/undefined 不产生键）：`schemaVersion`（正整数）、`preset`、`defaultsVersion`、`canary`、`defaultsApplied`、`maxFixRoundsSource`、`budget`（`plan.budget` 审计快照）、`capacity`、`policy`、`verify`（boolean）、`maxFixRounds`（整数）。`plan.defaultsVersion`、`plan.preset`、`plan.canary`、`plan.defaultsApplied`、`plan.maxFixRoundsSource` 由 planner 仅对新计划/带 preset 物化（见 `plan-v3.md`）。**`plan.budget` 最终语义：`planner.freezeBudget` 严格校验冻结到 `campaign.budget` 后，取独立审计快照 `{...budgetResult.budget}` 存 `plan.budget` 并进入 revision（运行期 `campaign.budget.frozenAt` 等推进不污染 revision）；非法输入不落 `plan.budget`；预算分档/收据/latch 以 W70-3 为准**。旧 grant/revision 绑定/严格真子集规则与 §9 设计决定全部不变。
- **W87**：不改变 plan revision payload/哈希；预算调额/取消/恢复/软超限/硬触顶只写账本事件与 `campaign.budget` 状态（见 `ledger-events.md`、`state-files.md`），`plan.budget` 审计快照保持冻结时值。
