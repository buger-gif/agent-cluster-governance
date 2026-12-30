# Manuals v3 契约（手册集 revision / 并发编辑 / supersede / detach）

> **公开面说明**：Agent 公开工具面为 `cluster_task`/`cluster_team`/`cluster_user_action`/`cluster_peers`/`cluster_peer_send`（`tool-schemas-v4.md`）；旧管理工具名已退出公开面，仅作历史记录。

- 状态：active（现行手册/提示词契约）
- 实现：`dsh-plugin/lib/manuals.js`（`ManualStore` / `manualHash` / `manualRevision` / `manualSetRevision` / `normalizeManualMeta` / `parseManual` / `renderManual` / `MANUAL_STATUSES` / `MANUAL_ERROR_CODES`）
- 测试：`dsh-plugin/tests/manuals.test.js`（23 条：既有 8 条兼容 + v3 新增 15 条）
- 依赖：零第三方依赖，ESM；`node:fs` / `node:path` 与 `lib/ledger.js` 的 `canonicalJson` / `sha256`；`manualSetRevision` 直接复用 `lib/revisions.js` 的 `manualSetHash`

## 1. 语义与边界

这一层管理**手册文件 + 运行期生命周期元数据**，回答四个问题：

1. 当前手册集对应哪个 revision（`mh_...`），单份手册对应哪个内容 hash / revision；
2. 保存、删除、停用时，调用方手里的 base hash 是否仍然有效（乐观并发）；
3. 哪些手册参与下发（`resolve` 只注入 `status="active"` 的手册）；
4. supersede/detach 之后，历史是否仍然可查（文件不删，`history()` 可见）。

边界：

- `ManualStore` 只做文件读写、状态合并与确定性 hash；不 append 账本、不启动节点、不判断业务授权。`actor` 只是宿主注入的留痕字段，不是权限证明。
- `applyManuals` / `attachManuals` / 节点 prompt 渲染与快照冻结留在 engine（本单元不越界）。store 不主动推送变更。
- 内置目录（`<plugin>/skill/manuals`）保持只读；supersede/detach 状态写入用户目录的 `.manual-meta.json`，不修改内置文件。
- 同一输入（文件内容 + 元数据）必须得到同一 hash/revision；集合语义的顺序与重复不影响 `mh_...`。

## 2. 数据模型

`ManualStore` 对外的每份手册视图固定包含：

| 字段 | 类型 | 规则 |
| --- | --- | --- |
| `id` | string | 文件名（去 `.md`）；用户保存时归一为小写 `[a-z0-9-]` |
| `role` | string | `executor / verifier / integrator / cell-leader / auditor / planner` |
| `version` | string | 缺省 `"1"`；来自文件头 `version=` |
| `body` | string | 去掉头部注释与首尾空白后的正文 |
| `checklist` | string[] | 正文 `## 验收清单` 下的 `- ` 条目 |
| `origin` | `builtin` \| `user` | 目录来源；user 目录同名覆盖 builtin |
| `hash` | 64 hex | 内容 hash，见 §3.1；supersede/detach 不改它 |
| `revision` | `mr_...` | 单份手册 revision，见 §3.3；元数据变化会换 revision |
| `status` | `active` \| `superseded` \| `detached` | 缺省 `active`；只有 supersede/detach 产生非 active |
| `supersedes` | string \| null | 本手册取代的旧手册 id |
| `supersededBy` | string \| null | 取代本手册的新手册 id（仅被取代方） |
| `statusUpdatedAt` | ISO 字符串 \| null | 最近一次生命周期变更时间 |
| `locked` | boolean | `origin === "builtin"`；面板据此禁用删除/停用 |

文件头约定（保持不变，新增可选字段）：

```md
<!-- manual: id=executor role=executor version=1 -->
<!-- manual: id=new-runner role=executor version=2 supersedes=old-runner -->
<!-- manual: id=temp-runner role=executor version=1 status=detached -->
```

- 文件头 `status` / `supersedes` 是**静态声明**；运行期变更（`detach` / `save({supersedes})`）写入 `<userDir>/.manual-meta.json`，overlay 优先于文件头。
- overlay 结构：

```json
{
  "version": 1,
  "updatedAt": "2026-01-01T00:00:00.000Z",
  "entries": {
    "old-runner": { "status": "superseded", "supersededBy": "new-runner", "updatedAt": "...", "actor": "human:lead" },
    "new-runner": { "status": "active", "supersedes": "old-runner", "updatedAt": "...", "actor": "human:lead" },
    "temp-runner": { "status": "detached", "updatedAt": "...", "actor": "human:lead" }
  }
}
```

- overlay 只保留非默认条目（`status !== "active"` 或带 `supersedes` / `supersededBy`），避免无限膨胀；写入用临时文件 + rename 原子替换。解析失败时保留上一次成功读取的元数据（fail-closed），并把错误放进 `store.errors`。

## 3. hash 与 revision 公式

所有 hash 都走 `lib/ledger.js` 的 `canonicalJson` / `sha256`：对象键递归排序，数组顺序保留（集合语义显式排序去重）。

### 3.1 内容 hash `manualHash(manual)`

```js
manualHash = sha256(`${manual.id}@${manual.version}\n${manual.body}`)   // 64 hex
```

- 只覆盖 id / version / 正文；`status`、`supersedes`、`origin` 不参与，因此 supersede/detach **不改变旧手册的 `hash`**。
- 与 v2 公式完全一致，engine 账本里已有的 `manualHash` 继续可比。

### 3.2 手册集 revision `manualSetRevision(manuals)`

```js
normalizeManualMeta(m) = { id, role, version, hash, origin, status, supersedes }
manualSetRevision(manuals) = manualSetHash(manuals.map(normalizeManualMeta))
                           = "mh_" + sha256(canonicalJson(
                               [...new Set(items.map(canonicalJson))].sort()
                             ))
```

- `manualSetHash` 直接来自 `lib/revisions.js`，**不维护第二套公式**。
- 集合语义：`[a,b]`、`[b,a]`、`[b,a,a]` 得到同一 `mh_...`。
- 字段缺省固定：`role=""`、`version="1"`、`hash=""`、`origin="unknown"`、`status="active"`、`supersedes=null`；未知字段忽略。
- 空集合有确定 revision（`manualSetRevision([]) === manualSetHash([])`），可作为首次保存的 `expectedHash` 起点。
- `manualSetHash` 对不可 canonical 化的输入抛 `RevisionError`（422，`code:"unhashable_value"`），不返回半成品 hash。

### 3.3 单份 revision `manualRevision(manual)`

```js
manualRevision = "mr_" + sha256(canonicalJson(normalizeManualMeta(manual)))
```

- 内容变化（`hash`）或生命周期变化（`status` / `supersedes` / `origin`）都会换 `mr_...`。
- `get()` / `resolve()` / `list()` 返回的 `revision` 都由当前视图现算，调用方无需自行拼接。

## 4. 操作与签名

### 4.1 `save(input, options?)`

```js
store.save({ id, role, version, body | text, supersedes? }, { expectedHash?, actor? })
// → { ok, manual, revision, previousHash, previousRevision, superseded, actor, errors? }
```

- 旧签名 `save({id, role, version, body, text})` 保持不变；`options` 可省略。
- 写入 `<userDir>/<id>.md`；同名重新保存会清掉该 id 的历史 overlay（复活为 active）。
- `supersedes` 可放在 `input` 或 `options` 中。带 `supersedes` 时在同一次操作里：
  1. 校验目标存在且 `status="active"`、不是自身；
  2. 写新手册（文件头带 `supersedes=...`）；
  3. 把旧目标标成 `status="superseded"`、`supersededBy=<新 id>`，新手册标成 `status="active"`、`supersedes=<旧 id>`；
  4. 旧文件不删除、`hash` 不变，`list()` 默认隐藏、`history()` 保留。
- 失败返回 `{ok:false, code, status, errors}`，不写文件（参数/并发/目标校验都在写之前）。

### 4.2 `remove(id, options?)`

```js
store.remove(id)                                      // 旧签名：立即删除（兼容）
store.remove(id, { confirm: true, expectedHash?, actor? })
// → { ok, id, removed, revision, warnings?, actor }
```

删除语义分三层：

1. **不存在** → `404 manual_not_found`；
2. **内置手册** → `409 manual_builtin_locked`，文案保持「内置手册不可删除（可新建同名用户版本覆盖）」；
3. **用户手册**：
   - 传了 `options` 且 `options.confirm !== true` → `409 manual_confirm_required` + `needsConfirm:true`，**不删除**；二次确认由调用方（面板）负责；
   - `options.confirm === true` 时才真正删文件，`expectedHash` 校验通过后返回 `removed` 快照与新的集合 revision；
   - 不传 `options`（旧调用）保持立即删除，兼容 `server.js` / `tools.js` 的既有路径。

### 4.3 `detach(id, options?)`

```js
store.detach(id, { expectedHash?, actor? })
// → { ok, id, status: "detached", manual, revision, actor } | { ok, unchanged: true, ... }
```

- 只改元数据：`status="detached"`，文件保留、内容 `hash` 不变。
- `detach` 幂等：已 detached 再调用返回 `unchanged:true`，不重复写盘。
- 已被取代（`superseded`）的手册不能 detach → `409 manual_not_active`；内置手册锁定 → `409 manual_builtin_locked`。
- `expectedHash` 冲突 → `409 manual_conflict`。

### 4.4 `list` / `history` / `get`

```js
store.list()                                   // 仅 active（旧行为，引擎默认下发不受影响）
store.list(role)                               // 仅 active + 角色过滤（旧签名）
store.list({ role?, includeInactive? })        // 新写法
store.list(undefined, { includeInactive: true })
store.history()                                // = list(undefined, { includeInactive: true })
store.get(id)                                  // 含历史状态；不存在返回 null
```

- 默认 `list()` 只返回 active，保证 engine 的「缺省下发全部手册」不会把历史版本重新注入。
- 每项带 `origin/hash/revision/locked/status/supersedes/supersededBy`。

### 4.5 `resolve(idsOrOptions, options?)`

```js
store.resolve(ids, { required?, role? })       // 新签名
store.resolve({ ids?, role?, required? })      // 旧签名（engine 在用）
// → { manuals, missing, inactive, revision, errors, required, requiredMissing, ok }
```

- 显式 `ids`：
  - 不存在 → `missing:[{id, reason:"missing"}]`；
  - `status !== "active"` → `missing:[{id, reason:"inactive", status}]` + `inactive` 明细，**不注入**；
  - 其余按传入顺序去重后注入 `manuals`。
- `required:true` 时 `ok = (missing.length === 0)`、`requiredMissing:true`，调用方据此让计划期失败；缺省 `required:false` 只把问题写进 `errors`（旧语义，engine 据此写 notes）。
- `revision` = 本次实际注入的 `manuals` 的 `manualSetRevision`；空集也有确定值。
- 无显式 ids 时按 `role`（缺省全部 active）下发，`revision` 同理。

### 4.6 `revision()`

```js
store.revision()   // = manualSetRevision(store.history())
```

返回**含历史**的完整集合 revision；保存/删除/停用/取代都会改变它，可作为下一次写操作的 `expectedHash`。

## 5. 冲突码与错误码

| code | HTTP | 触发 | 关键返回字段 |
| --- | --- | --- | --- |
| `manual_conflict` | 409 | `expectedHash` 与当前集合 revision / 单份 hash / 单份 revision 不一致 | `expectedHash`、`currentHash`、`revision` |
| `manual_builtin_locked` | 409 | 删除或 detach 内置手册 | `manual`（locked 视图） |
| `manual_confirm_required` | 409 | 用户手册删除未 `confirm:true` | `needsConfirm:true`、`manual` |
| `manual_not_found` | 404 / 422 | 删除/detach 的 id 不存在（404）；save 的 supersedes 目标不存在（422） | `error`、`errors` |
| `manual_not_active` | 409 | 对 superseded 手册 detach；supersede 一个非 active 目标 | `manual` |
| `invalid_expected_hash` | 422 | `expectedHash` 不是 `mh_`/`mr_` + 64 hex 或 64 hex | `expectedHash` |
| `invalid_manual` | 422 | id / role / 正文 / 文件头解析失败 | `errors` |
| `invalid_supersedes` | 422 | 手册 supersede 自身 | `errors` |
| `manual_read_only` | 409 | 未配置用户手册目录（无法写入） | `errors` |
| `manual_write_failed` / `manual_delete_failed` / `manual_metadata_write_failed` | 500 | 文件系统错误 | `errors` |

`expectedHash` 接受三种 token：

1. `mh_` + 64 位小写 hex：与 `store.revision()` 比较（**并发编辑首选**）；
2. 64 位小写 hex：与同名手册当前内容 `hash` 比较（无该手册即冲突）；
3. `mr_` + 64 位小写 hex：与同名手册当前 `revision` 比较。

## 6. 与 engine 冻结语义的边界

- engine 在 `applyManuals` / `attachManuals` 时把手册渲染文本与 `manualHash` 冻结到节点（`node.manualText` / `node.manualHash` / `node.manualIds`）；已执行节点不会因磁盘热改重新渲染，「在跑 attempt 永远保留旧 hash」由 engine 保证。
- 本模块只保证 `get()` / `resolve()` / `list()` 返回的 `hash` 与 `revision` 稳定、可复算；不主动改写任何节点或 campaign。
- `detach` / `supersede` 只改变后续 `resolve` / 默认 `list` 的结果。要让未执行节点换用新集合，调用方仍需走 engine 的 `attachManuals`（或等下一次 `applyManuals`）；该动作留在 engine，不在本模块。
- 默认 `list()` 过滤非 active 是 engine 缺省下发正确性的前提；需要历史/审计时用 `history()` 或 `list({includeInactive:true})`。
- `attachManuals` 的 added/updated 判定、`manual.attached` 账本事件、prompt 渲染顺序均不属本契约。

## 7. 兼容性清单

- 构造签名 `new ManualStore({ dirs })`、`init()`、`refresh()` 不变。
- 既有导出的语义不变：`MANUAL_ROLES`、`ROLE_FOR_KIND`、`manualRoleForKind`、`manualHash`、`parseManualHeader`、`extractChecklist`、`parseManual`、`renderManual`、`resolveManualDirs`。
- `list(role)`、`get(id)`、`resolve({ids})`、`save({...})`、`remove(id)` 旧调用全部保持原行为；新增字段与返回值是追加式的。
- `remove(id)` 不传 `options` 时仍立即删除：旧工具/HTTP 路径不经过确认门。面板等新调用方必须传 `{confirm:true}` 才具备二次确认语义。
- 只有 manifest 的示例数据（无用户目录）时，`save`/`remove`/`detach` 返回 `manual_read_only` 或旧「未配置用户手册目录」错误，不抛异常。

## 8. 现行补充

- **角色**：`MANUAL_ROLES` 含 `lead`（`executor/verifier/integrator/cell-leader/lead/auditor/planner` 共 7 个），`ROLE_FOR_KIND.lead="lead"`；受管 lead 节点注入 `lead` 手册，成员不是节点、不单独选手册；普通节点映射不变。内置手册随包分发（`skill/manuals/*.md`），`list/resolve/get/hash/checklist` 语义不变。
- **`lead` 手册**：面向受管一阶 lead——只对本人单元结果负责、真实分母仍为 1、成员不算验收方；上限 `teamSize`、一阶成员仅用原生 `subagent` 直接派且无需注册；成员不能再派/调用治理类工具；R2/R3 与验收仍归人类/独立 verifier；超额或裁剪失败是治理违规，不绕过 `teamSize`/权限/写域；成员产出由 lead 核验整合后交付。受管 lead 必须独立会话（`session`），不得用 `subagent` 执行体；手册不能覆盖运行期工具面裁剪或 `lead_requires_session`。
- **角色价值观短句与完整六卡**：`lib/values-core.js` 维护 `VALUES_CORE_VERSION`、`VALUES_CORE_ITEMS` 六条（完整 `text`、`core` 短句、可观察行为与反例）与 `valuesCoreBlock(cards?)`。角色提示词只经 `prompt.context` 注入 `valuesRoleBlock(role,{cards})` 的 `core` 短句，不渲完整解释/可观察行为/反例：projectOwner 5 条（facts/first-principles/ownership/integrity/frugality）、leader 5 条（facts/ownership/integrity/frugality/retrospective；campaignLead 同 leader、规划态同 planner）、planner 4 条（facts/first-principles/ownership/integrity）、worker 3 条（facts/integrity/frugality）、verifier 2 条（facts/integrity）、reduce/supervisor 3 条（facts/ownership/integrity）、auditor 2 条（facts/integrity）；所有角色都含 facts+integrity。workerReadonly、受管成员与 Owner/Lead 原生工作子代理默认映射到 worker，独立 verifier 仍走 verifier；workerReadonly 支持显式 `valuesRole` 覆盖，`engine.decompose` 生成的自动拆解规划节点带 `manualRole="planner"`，由 runner 沿真实 session 路径传入 `valuesRole="planner"` 并拿到 planner 4 条，普通只读节点仍默认 worker。Owner 用 projectOwner 5 条，不再注入完整六条基线；`valuesCoreBlock()` 完整六卡仅作文档、面板与覆盖层校验，不进角色提示词。`planner.nodePrompt` 不拼价值观/红线，由角色 `prompt.context` 注入；自定义覆盖只影响之后新组装的上下文，不写回内置手册、不改 `manualHash`/version，不追溯已冻结 prompt。
- **项目负责人管理基线**：`lib/project-owner-goal-surface.js` 的 `PROJECT_OWNER_MANAGEMENT_BASELINE_TEXT` 是唯一文本源，并包含生产/不可逆变更任务书写清风险、回滚/止损、负责人、ETA/恢复条件与「不手抄价值观、按角色注入」口径；同时写明需要真人决策时可以问，但提问不停止其他工作，只挂起依赖该决定的分支、其余已授权且可独立推进的工作照常派工/执行，不暂停整个任务、不轮询等回复，仅所有可推进分支完成/受阻且只剩该决定时才整体等待；不可逆/越权/对外承诺仍由用户本轮明示后经 `cluster_user_action` 提交，`high_risk`/`project_final` 等关口只在需要的任务/分支上挂。当前 active Owner 由 `lib/role-surface.js` 的 projectOwner 安装流程以 `agent-cluster:project-owner-management-baseline`（order 230、required、interpolate false）注入，随该 surface 释放清理；当前运行路径不走 legacy 整套安装，不重复工具面/窄 schema/价值观。legacy `project-owner-goal-surface.js#installProjectOwnerGoalSurface` 仅保留兼容与旧 comparator 核对文本。
- **术语**：统一「行为纪律（必须遵守；非工具自动硬闸门）」；硬闸门只指工具实际拒绝/标注。`schedule_edit` 的宿主 action 只有 `update|delete`；调频/改时用 update，暂歇 `active:false`、恢复 `active:true`（timing 无未来 occurrence 时同时给新 rrule）；完结即关闭按交付物/工单跟进型（完成四要素）与持续职责/周期节拍型分类。不新增 `schedule_*` 治理工具或定时调度器文件。
- **常驻红线覆盖层**：内置 `STANDING_RULES`/`STANDING_RULE_TEXT`/`STANDING_RULE_VERSION`（内置原文变更时升版）与固定 id 不变；人类只可覆盖标题/原文，存独立 `standing-rules.json`，不写回 SKILL/`lead.md`/`values.md`/`values.json`。`standingRulesBlock()` 完整展示块保留最高优先级效力与「不是技术拦截」定位，只用于面板帮助、覆盖层校验与文档/工具展示；角色提示词只注入 `standingRulesPromptBlock()` 两行短块 `【常驻红线 · 最高优先级】${title}\n${text}`，由受管角色（projectOwner、常驻/受管 Leader、campaign 节点/执行体、原生工作子代理与成员）的 `prompt.context` 到达，不拼入 `nodePrompt`/交办正文以避免重复；跨区临时会话、ordinary 与 preOwner 不在覆盖范围。它不是技术拦截，不宣称代码层阻断所有对外触达。卫生脚本的 200 字 prompt 短块预算只约束内置默认输出；人类自定义覆盖仍按 `standing-rules-store.js` 的 `title≤80/text≤2000/展示块≤4000` 校验，不因该预算被改写、截断或拒绝。
- **流程与门禁**：提示词/手册改动按 `docs/implementation/runbooks/skill-hygiene.md` 执行；`scripts/check_skill_hygiene.js` 在 `gate.sh --quick` 单测前阻断（版本链、禁用错话、关键语义、六条价值观顺序/名称/矩阵/core 短句、红线两行 prompt 短块与预算、体量预算）。公开仓库不含内部审阅台账；未完成独立审阅/门禁复验的改动不得宣称放行。
