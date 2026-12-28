# Constraints v3 契约（约束生命周期纯函数）

- 状态：active（阶段1 W1 A2 交付，spec 0003 §6.1–§6.4）
- 实现：`dsh-plugin/lib/constraints.js`（`normalizeConstraint` / `normalizeOperation` / `materializeConstraints` / `activeHash` / `constraintRevisionOf` / `scopeMatches` / `requiredConstraintIds` / `affectedNodeIds` / `legacyConstraintsToOperations`）
- 测试：`dsh-plugin/tests/constraints.test.js`（28 条）
- 依赖：零第三方依赖，ESM；只 import `node:crypto` 与 `../lib/ledger.js` 的 `canonicalJson` / `sha256`

## 1. 语义与边界

这一层只做**确定性校验与状态推演**，不做 I/O、不读写状态文件、不 append 账本、不判断业务冲突：

1. 输入是普通 JS 对象；输出是新对象，不修改调用方输入。
2. 时间由 `options.now` 注入（毫秒数 / ISO 字符串 / `Date` / 返回它们的函数），缺省取 `Date.now()`；同一输入 + 同一 `now` + 同一 `idFactory` 必须得到逐字节一致的输出。
3. `source`（约束来源）与 `actor`（操作发起人）只能由宿主服务端注入，**不读请求体里的自证字段**。`normalizeConstraint` 只接受 `options.source`，`normalizeOperation` 只接受 `options.actor`；请求对象里同名字段一律忽略。
4. 校验失败抛 `ConstraintError`，`details` 始终是数组（对象会被包成单元素数组），不返回部分结果。
5. 空约束集合也是合法状态，有确定 revision（见 §7），作为第一批 `add` 的 `baseRevision` 起点。

## 2. 数据模型

`normalizeConstraint(input, {now, source, idFactory, registry})` 输出固定 15 个字段：

| 字段 | 类型 | 规则 |
| --- | --- | --- |
| `id` | `ct_<12hex>` | 缺省随机生成；显式给出时必须匹配 `^ct_[0-9a-f]{12}$` |
| `key` | string | 显式 key 必须匹配 `^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$`；缺省由 `text` 推导（§9）；同 key 冲突由 materialize 判断 |
| `text` | string | 去首尾空白后非空，≤4000 Unicode 码点 |
| `enforcement` | string[] | 1..5 个枚举值，去重并按固定顺序 `prompt,checklist,machine,tool,approval` 排列 |
| `validation` | enum | `machine` / `semantic` / `human`，缺省 `semantic` |
| `rule` | `{name,params}` 或 null | `params` 必须是纯 JSON 对象；见 §3 |
| `blocking` | boolean | 缺省 `true` |
| `scope` | `{type,ids}` | 见 §4 |
| `timing` | `{from,onChange}` | 见 §4 |
| `source` | `{principalId,kind,origin}` | 宿主注入；`kind ∈ human/agent/integration`，`principalId` 非空 ≤256，`origin` 非空 ≤512；不含 `trust`（`trust` 只出现在 operation 的 `actor` 上） |
| `status` | enum | 新建只允许 `active`；`superseded` / `withdrawn` 只能由 operation 产生 |
| `supersedes` | `ct_...` 或 null | 新建时可为空；`add` 操作不允许自带非空 `supersedes` |
| `createdAt` | ISO 字符串 | 缺省 `new Date(now).toISOString()`；显式值归一为 ISO |
| `note` | string | 缺省 `""`；≤2000 码点 |

服务端持久化前必须把 `source` 换成宿主可信身份；面板/工具/会话传来的 `source` 只能作为**声称**，不能直接成为 `human`。

## 3. enforcement 与 validation

- `enforcement` 决定插件怎么执行（写 prompt、生成 checklist、跑机器规则、调工具、要求审批）；`validation` 决定怎么验收。
- `enforcement` 含 `machine` 或 `tool`，或 `validation="machine"` 时，`rule` 必须非空，且 `rule.name` 必须在 `registry` 中注册（默认注册表为空集，即默认只接受 semantic/human 约束）。未注册 → `422 unknown_rule`；缺 rule → `422 rule_required`。
- `validation="semantic"` 时 `rule` 必须为 null：semantic 判断不能被包装成“机器已验证”。否则 → `422 semantic_rule_forbidden`。
- `rule.params` 只接受有限 JSON 值（对象/数组/字符串/布尔/null/有限数字；`Date` 归一为 ISO 字符串；拒绝 `undefined`、函数、`NaN`/`Infinity`、循环引用、非普通对象）。
- 注册表形态：函数、`Set`、`Map`、字符串数组或普通对象（键为 rule 名）。注册表只决定“这个名字存在”，不执行规则；执行属于机器验证器。

## 4. scope 与 timing

### 4.1 scope 五类型

| 类型 | `ids` | 命中规则 |
| --- | --- | --- |
| `campaign` | 必须为空数组 | 恒真，覆盖当前与后续所有节点 |
| `node` | 非空字符串数组 | `node.id ∈ ids` |
| `role` | 非空，且只能取 `executor/verifier/integrator/cell-leader/auditor/planner` | `node.role ?? node.kind` 与 ids 精确比较（大小写敏感，必须用小写角色 id） |
| `phase` | 非空，且只能取 `plan/execute/integrate/verify/audit` | `node.phase` 与 ids 精确比较 |
| `descendants` | 非空字符串数组 | 节点自身或任一祖先命中 ids；祖先沿 `node.dependsOn ?? node.deps ?? node.parents` 递归，`ctx.parents` 可传函数 / `Map` / 边数组 / 节点数组 / 普通对象 |

`descendants` 的传递闭包会去重并防环；`ctx.parents` 缺省时只看节点自身的依赖字段。`campaign` 显式给 ids → `422 invalid_scope`；其余类型 ids 为空 → `422 invalid_scope`。

### 4.2 timing

- `from`：`nextNode`（默认，只影响后续节点）/ `nextTurn`（下一轮 steer）/ `immediate`（安全点立即处理）。
- `onChange`：`none`（默认）/ `reverify` / `retry` / `reapprove`。
- `affectedNodeIds(active, {onChange}, nodes)` 只对 **`status="completed"`** 的节点返回失效集合：`none`/未知 → `[]`；`reverify` → 标 stale 重验；`retry` → 新 attempt；`reapprove` → 等新 grant。返回值按 id 排序，去重；函数本身不执行重开动作。
- `requiredConstraintIds(active, node, ctx)` 返回 scope 命中的 active 约束 id，按 `key` 排序；是否只取 `blocking=true` 由 verify 调用方决定（审计需要看到全部）。

## 5. Operation

`normalizeOperation(input, {actor, now, registry, idFactory})`：

```json
{
  "operationId": "co_<12hex>",
  "baseRevision": "cr_<16hex>",
  "action": "add|supersede|withdraw",
  "constraint": { "...": "add/supersede 时必填" },
  "targetId": "ct_...",
  "expectedActiveHash": "64hex|null",
  "actor": {"principalId": "...", "kind": "...", "origin": "...", "trust": null}
}
```

- `actor` 只从 `options` 读；`input.actor` 忽略。
- `operationId` 可显式给，必须匹配 `^co_[0-9a-f]{12}$`；缺省随机。操作内约束若未给 id，由 `sha256("${operationId}:${action}:${targetId||""}")` 前 12 位派生 `ct_`，保证同一操作重放得到同一 id。
- `add`：必须有 `constraint`，禁止 `targetId`，禁止正文自带非空 `supersedes`。
- `supersede`：必须有 `targetId` 与 `constraint`；新约束强制 `status="active"`、`supersedes=targetId`，且 id 不能等于 targetId；正文自带的 `supersedes` 被覆盖。
- `withdraw`：必须有 `targetId`，禁止携带 `constraint`。
- `expectedActiveHash`：可空；给出时必须是 64 位小写十六进制。
- `baseRevision` 必须是 `cr_` + 16 位小写十六进制。

## 6. materialize 顺序与原子性

`materializeConstraints(baseRevision, operations, {baseActive=[], expectedActiveHash, now, registry})`

1. 校验 `baseRevision` 形状、`operations` 是数组、options 是普通对象；把 `baseActive` 逐条经 `publicConstraint` 投影成可写副本，校验每条 `status="active"`、id 不重复、key 不重复。输入 `baseActive` 不被修改。
2. 计算 `baseHash = activeHash(baseActive)`；若 `options.expectedActiveHash` 给出且不等于 `baseHash` → `409 stale_revision`。
3. 按数组顺序逐条 `normalizeOperation`（保留已有 `operationId`；缺省随机；`now`/`registry` 透传）。
4. 预检每个 operation：`operation.baseRevision !== baseRevision` → `409 base_revision_mismatch`；operation 自带 `expectedActiveHash` 且 ≠ `baseHash` → `409 stale_revision`。
5. 按数组顺序应用，后一个操作能看到前一个操作的结果：
   - `add`：同 key 已 active → `409 key_conflict`；同 id 已存在 → `409 duplicate_constraint_id`；否则追加到 active 数组末尾。
   - `supersede`：target 必须存在于 active（否则 `409 target_not_active`）；新 key 必须等于 target.key（否则 `409 key_mismatch`）；新 id 不得与同批其他约束重复（`409 duplicate_constraint_id`）；**原位替换**（保持 target 的数组下标），旧约束退出 active。
   - `withdraw`：target 必须存在（否则 `409 target_not_active`）；从数组删除。
6. 计算 `hash = activeHash(state)`、`constraintRevision = "cr_" + hash.slice(0,16)`；`byKey` 用最终 active 构造（key 唯一）。
7. 返回：

```json
{
  "ok": true,
  "constraintRevision": "cr_...",
  "active": [...],
  "byKey": {"delivery.format": {...}},
  "hash": "64hex",
  "applied": [{"operationId":"co_...","action":"add","targetId":null}]
}
```

失败时抛 `ConstraintError`，**不返回部分状态**；`baseActive` 与 operations 输入均未被修改。

> 约定：`baseRevision` 对应 `baseActive` 由调用方保证；本函数只校验“批次 baseRevision == 每个 operation.baseRevision”，并用 `expectedActiveHash`（若提供）校验 baseActive 内容。若调用方既不给 `expectedActiveHash` 又传错 `baseRevision`，本函数无法从内容反推 revision，这是调用方契约，不是本函数可自行修复的歧义。

## 7. revision 与 hash 公式

```js
activeHash(active) =
  sha256(canonicalJson({
    schemaVersion: 1,
    constraints: active.map(publicConstraint)
  }))

constraintRevisionOf(active) = "cr_" + activeHash(active).slice(0, 16)
```

- `canonicalJson`（`lib/ledger.js`）递归排序对象键、拒绝 `undefined`/非有限数字/循环引用；**数组顺序保留**，因此 `active` 的数组顺序参与 hash，`materializeConstraints` 返回的 `active` 就是应持久化的顺序。
- 不做按 key/id 的隐式排序：相同约束集合若数组顺序不同，revision 不同；调用方需保持一致投影顺序。
- `publicConstraint(c)` 是稳定投影，字段固定为 `id,key,text,enforcement,validation,rule,blocking,scope,timing,source,status,supersedes,createdAt,note`；`enforcement`、`scope.ids` 被复制，避免调用方后续修改影响 hash。
- 空集合 `active=[]` 的 revision 是固定值，作为迁移和第一批写入的起点。

## 8. key 推导

- 显式 key 优先；只校验形状，不校验业务命名空间。
- 缺省 key：`text` 先做 NFKC 归一化并转小写，把连续非 `[a-z0-9]` 字符折叠为单个 `-`，去掉首尾 `-`，截断到 64 后再去尾部 `-`。
- 若正文含非 ASCII 字符（例如中文），即使能提取出部分英文 slug，也整体回退为 `c-<sha256(text)前12位>`，避免不同中文句子因共享某个英文词而撞 key，也避免 key 与正文语义脱节。
- key 是“同一语义槽位”的稳定标识：`supersede` 必须保持同 key；不同 key 视为不同约束，可并存。

## 9. 旧字符串兼容映射

`legacyConstraintsToOperations(strings, {source, now, registry, idFactory})`：

- 输入：`string[]`，也接受 `{text}` 对象数组（只取 `text`）。
- 每条 `text`：`\s+` 折叠为单空格并 trim；空白跳过；按 `text.toLowerCase()` 去重（与旧 planner 的归一行为一致）。
- 固定映射：`enforcement:["prompt","checklist"]`、`validation:"semantic"`、`rule:null`、`blocking:true`、`scope:{type:"campaign",ids:[]}`、`timing:{from:"nextNode",onChange:"none"}`。
- 来源降级：`source` 缺省 → `{principalId:"legacy:unknown",kind:"integration",origin:"legacy",trust:null}`；字符串 `"agent"` → `kind:"agent"`，其余字符串 → `kind:"integration"`；**绝不把旧字符串提升为 `human`**。
- 每条生成一个 `add` operation；`baseRevision` 固定为空集合 revision，因此只能在 `baseActive=[]` 上 materialize。若在非空集合上使用，`add` 的 key 冲突会按 §6 拒绝，调用方应改用结构化 operation 合并。

## 10. 错误形状与主要错误码

```js
class ConstraintError extends Error {
  name = "ConstraintError";
  code: string;
  status: 409 | 422;
  message: string;
  details: object[]; // 永远是数组
}
```

| 错误码 | status | 触发 |
| --- | --- | --- |
| `invalid_text` / `invalid_key` / `invalid_enforcement` / `invalid_validation` / `invalid_rule` / `invalid_rule_params` / `invalid_scope` / `invalid_timing` / `invalid_source` / `invalid_actor` | 422 | 字段形状/枚举不合法 |
| `unknown_rule` / `rule_required` / `semantic_rule_forbidden` | 422 | 规则注册表与 validation 交叉约束 |
| `invalid_status` / `invalid_created_at` / `invalid_note` / `invalid_json_value` | 422 | 新建约束的非法值 |
| `missing_source` / `missing_actor` | 422 | 宿主未注入可信来源/发起人 |
| `invalid_base_revision` / `invalid_operation` / `invalid_action` / `missing_target` / `missing_constraint` / `invalid_target` / `add_must_not_supersede` / `invalid_constraint` / `invalid_expected_hash` | 422 | operation 形状错误 |
| `key_conflict` / `target_not_active` / `key_mismatch` / `duplicate_constraint_id` | 409 | 与当前 active 集合冲突 |
| `stale_revision` / `base_revision_mismatch` | 409 | `expectedActiveHash` 或 `baseRevision` 过期 |
| `invalid_base_active` / `invalid_active` / `invalid_registry` | 422 | 调用方传入的 baseActive/注册表不合法 |

`status` 由 `fail(code, message, details, status=422)` 决定；409 只用于并发/状态冲突，调用方应基于最新 revision 重试。`ConstraintError` 不自动写账本，也不做重试。

## 11. 设计决定与歧义

1. **`supersedes` 是标量**：spec 0003 §6.1 的示例把它画成数组，本实现按 task-7 契约定为 `string|null`，因为每个约束只有一个直接前驱，链式关系足够；数组会让“同 key 多前驱”出现无法确定 lineage 的歧义。下游读取方应按标量处理。
2. **phase 含 `plan`**：spec §6.3 的枚举只列 `execute/integrate/verify/audit`，task-7 要求 `plan` 也合法；实现按 task-7 接受五种 phase，便于约束计划阶段。若评审坚持四 phase，这是唯一需要回退的枚举。
3. **`validation="machine"` 也要求 rule**：task-7 只明说 machine/tool enforcement 需要 rule；实现把 machine validation 一并纳入 `rule_required`，避免出现“声明机器验收却没有可执行规则”的 fail-open。semantic rule 一律拒绝。
4. **`baseRevision` 双重校验**：函数不重算 `baseActive` 的 revision（因为调用方可能传入投影/裁剪后的集合），但要求 operations 的 baseRevision 与批次一致，并可用 `expectedActiveHash` 校验内容。二者都不给时存在调用方传错 revision 的可能，属于集成层契约。
5. **descendants 的 parents 形态**：接受函数/Map/边数组/节点数组/普通对象，是为了兼容 planner 现有 DAG 结构；不在本模块建图缓存，每次调用重算，保证纯函数。
6. **shared state**：模块内只有冻结常量，无缓存、无全局可变状态、无文件/网络访问；`now`、`idFactory`、`registry`、`source` 全部显式注入。
