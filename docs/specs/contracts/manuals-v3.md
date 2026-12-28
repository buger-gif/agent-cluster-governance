# Manuals v3 契约（手册集 revision / 并发编辑 / supersede / detach）

> **0044 收敛注记（2026-12-22，待实现验证）**：Agent 公开工具面改为 `cluster_task`/`cluster_team`/`cluster_peers`/`cluster_peer_send`（`tool-schemas-v4.md`），下文/旧 prompt 中出现的 `cluster_run`、`cluster_observe`、`cluster_status`、`cluster_manual`、`cluster_team_report(s)` 等仅为旧实现/旧手册记录。0044 §5.7 要求角色手册只写当前可执行方法并随新工具面统一更新（项目负责人、常驻 Leader、worker、verifier、reduce、auditor；SKILL/manuals/values 由负责人另行统一同步，本文件不提前改写它们，也不宣称已同步）。

- 状态：active（阶段2 W2 B3 交付，spec 0003 §6.6 / P1-11）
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

## 8. W68 补充（2026-12-18，0021）：新增 `lead` 角色与内置手册

- **`MANUAL_ROLES`**：由 `["executor","verifier","integrator","cell-leader","auditor","planner"]` 扩为含 **`"lead"`**（位于 `cell-leader` 之后、`auditor` 之前）；`ROLE_FOR_KIND.lead = "lead"`。engine `manualRoleForKind(node.teamRole==="lead" ? "lead" : node?.kind)`：受管 lead 节点注入 `lead` 手册；成员不是节点、不单独选手册；普通节点角色映射不变。`cluster_manual save role` 枚举同步允许 `lead`（见 `tool-schemas-v3.md §12`）。
- **内置 `skill/manuals/lead.md`**（31 行，头 `<!-- manual: id=lead role=lead version=1 -->`）：面向受管一阶 lead——只对本人单元的结果负责、真实分母仍为 1、成员只是执行助手不算验收方；上限 `teamSize`、一阶成员仅用原生 `subagent` 直接派、无需注册；成员不能再派/调用治理审批签字类工具；R2/R3 与验收仍归人类/独立 verifier；超额或裁剪失败是治理违规，不尝试绕过 `teamSize`/权限/写域；成员产出由 lead 核验整合后交付。
- **既有手册/角色不变**：executor/verifier/auditor/integrator/cell-leader/planner 文本与 hash 语义保持（仅 SKILL 同步修正成本口径）；`lead` 随内置手册清单分发，与其它内置手册同机制（`list/resolve/get/hash/checklist` 均适用）。
- **测试**：`tests/manuals-lead.test.js` 覆盖 MANUAL_ROLES 含 lead/拒绝非法角色、内置清单解析 lead.md 与 hash/约束、热加自定义 lead、`lead` 手册随 engine 注入；`manuals.test.js` 原有断言同步更新。
- **第二轮红队 P1-3 / P0-1 手册口径（最终）**：内置 `lead.md` 与工具描述明确受管 lead **只能以独立会话（`session`）运行**，不得用 `subagent` 执行体；成员才由 lead 通过原生 `subagent` 直派一阶。成员/普通节点全量禁治理工具，受管 lead 也只放行 `subagent`、禁 `cluster_*`（21 个治理工具与真实注册名表驱动一致，见 `runner-v3.md §10`）。手册不能覆盖 `lead_requires_session` 或工具面裁剪；P1-4 异常路径团队证据与正常路径同样入账（见 `runner-v3.md §10`）。人工口述/自定义 lead 手册不改变计划期校验。

## W69–W71 补充（2026-12-18）：手册/SKILL 版本与 W71 变更（已合 main）

- **W70/W68-hardening（main `628e1ce`）**：未新增/改名手册角色或内置手册（`MANUAL_ROLES` 仍含 `lead` 共 7 个）；W68-hardening 只改团队运行时/收据/失败语义，不改变手册注入与 `manualHash`/`extractChecklist` 契约。
- **W71（已合 main：核心 `c1232f7`、收尾 `7908b8a`（`0c15e53`）；最终 `62eb2cb`；`dsh-plugin/README.md` 与 `dsh-plugin/skill/**` 已入仓，本轨未改）**：`SKILL.md` 升 **v10**（头部 `agent-cluster v10`；首步自检 runtime/`skillVersion`；先预设后 topology；四预设 `batch/dag/serial/continuous` 与七 topology 兼容；新计划 raw 默认 `capacity` 4/4/4/4、`maxParallel` 4、`canary` true，单单元新计划 `plan.canary.effective:false` 不探针不轻验收；`maxFixRounds` 来源与 `0` 可见；受管 lead 仍以第 0 波真机证据为准，不因预设推荐而宣称真机可用）。内置手册 `skill/manuals/lead.md`、`cell-leader.md` 各追加「与预设/默认值的关系（W71）」：四预设只物化调度参数、不改写显式 `units/role/teamSize/writeScope`、不设权限/审批默认；受管 lead 仍占 1 验收分母；多单元 `canary:true` 首单元探针轻验收后放量，单单元不适用；`maxFixRounds` 由预设/显式/默认决定且回执标来源，`verify:false`/`maxFixRounds:0` 醒目标「未独立验收 / 不自动修复」；`smallCell` 是进阶/显式 topology 不属四预设（`serial→serialWorkflow` 不改 `smallCell`，cell1 仍只是组验收聚合节点不是受管 lead）。手册角色/头格式/热加载/`MANUAL_ROLES` 语义不变。`runtime-info.js` 的 `SKILL_VERSION="10"` 与 `inspectSkill` 只读五态（`current|stale|locally_modified|other_instance|missing`）供 `/api/state.runtime`/`cluster_capacity get.runtime` 自检，不自动刷新/覆盖安装副本；本次重启前本机已安装 SKILL 仍为 v9（未热更，`runtime.skill.status` 预期 `stale`）；按 `installSkill` 安全刷新规则，下次加载插件（重启或重装）且同 instance、未本地修改时会自动覆盖为 v10，重启后以 `cluster_capacity get.runtime` 实测为准。


## W75 补充（2026-12-19）：SKILL v13 / values v2 经营审查
- `SKILL.md` 升 v13（`SKILL_VERSION="13"`）；§0.2 勤俭可持续与复盘进化补长跑经济性/边际收益/失败返工与改进复验，新增「经营审查（大规模同构长跑）」4 条：计划即定审查节奏、同口径经济性、抽查单任务实际方法、改进闭环复验。软纪律，不增硬验收工具/开关。
- 内置 `values.md` 仍 role=lead，version 1→2：六条卡/自检/反例/带人提纲同步经营审查；带人时以勤俭/复盘为主锚点并加长跑问题。`lead.md` 内容/版本不变仍指向六条；`runtime-info.SKILL_VERSION` 与相关版本断言同步 v13；README 基线同步。测试：manuals-lead/manuals/w71/w73 更新；全量 gate 1811/1811。

## W76 补充（2026-12-19）：SKILL v14 / values v3 项目负责人自我管理

- **`SKILL.md` 升 v14**（`SKILL_VERSION="14"`）：新增 §0.3「项目负责人自我管理：任务规划、自我调度、价值观培训」（软纪律，非硬闸门，不新增工具/代码开关/依赖）：任务规划先行（可验收结果/验收证据/负责人/最早何时检查/卡住怎么办，变化重规划；项目负责人亲自动手仍受 3 分钟原则）；项目负责人用宿主 `schedule_list`/`schedule_view`/`schedule_create`/`schedule_edit` 主动给自己设并随触发调整/删除自己的跟进与复盘定时任务（只管理自己的，仅在人类委托人明确要求/已授权职责范围内；节拍器不是产出，只设到点核实什么证据/做什么调整、有目的/预期证据或动作/停止条件，状态变化立即 edit/delete）；价值观培训纳入周期（`cluster_manual show values` + 5–10 分钟提纲、真实案例、1 主锚点+1 相邻条、可观察行为 vs 反例、行为承诺、下次证据复验、不伪造签到/打卡、不设形式主义硬验收）；规划—定时—培训闭环，模板不能替代判断与验收。不改变既有工具/账本/状态文件/硬闸门。
- **内置 `values.md`**：role=lead 不变，version 2→3，末尾新增「把培训变成节奏」（周期短训/真实典型事件复盘、1+1、行为承诺、下次证据复验、不打卡）；原六条卡/自检 6 问/经营审查四问/带人提纲保持；`lead.md` 内容/版本不变。`runtime-info.js` `SKILL_VERSION` 13→14；相关版本测试与 README 基线同步。
- **历史记录**：旧 v13 / values v2 及更早各节记录仍为当时基线，不因 W76 改写；`docs/specs/contracts/panel-v3.md` 同步记静态来源标签对齐（六卡/自检/经营审查静态内容未改）。

## W77 补充（2026-12-19）：SKILL v15 / values v3 定时任务「完结即关闭」

- **W77 当时基线（已由 W78 更新）**：`runtime-info.js` `SKILL_VERSION="15"`，随包 `SKILL.md` 头 `agent-cluster v15`；`values.md` 仍 role=lead v3（本轮内容不变）。以上及更早各节（含 W76 SKILL v14 / values v3 记录）保留为当时历史基线，不因 W77 改写；现行基线见 W78 补充（SKILL v16 / lead v3 / values v3）。
- **`SKILL.md` §0.3 新增「完结即关闭」行为纪律**（必须遵守，非工具/状态机自动硬闸门；W78 统一术语；不新增工具 schema、引擎、调度器代码、env 开关或硬闸门）：每次任何自己管理的定时任务触发，先判定被跟进任务是否真正完结、被取代或已无继续意义；不得只看「做完一小步／节点 completed／一轮无新增／running／定时器 COUNT 可自然耗尽」。交付物／工单跟进型按仓库完成四要素核证（验收口径逐项可核对证据、交付物真实落盘可回读、门禁／独立验收／账本一致、无未交代残留或残留逐项交回）；持续职责／周期节拍型（巡检、周期复盘、带人培训等）关闭条件是职责本身取消、转移、终止／被取代或人类委托人叫停，单轮执行完／一次培训／单次巡检／COUNT 耗尽 ≠ 职责终结，不得误关，也无需用交付物四要素硬套（W78 更正）。确认真正完结：立即用 `schedule_edit` `action:"delete"` 自己关闭该定时任务（只动自己的），不等下一次触发，不靠 COUNT 用完自动失效代替关闭；被取代、已无继续价值、人类委托人叫停的也立即 delete 自己的对应任务。持续职责／周期节拍型不得因单轮执行完／一次培训／单次巡检／COUNT 耗尽而关闭（W78 更正）；不得以「未完成／还有遗憾」拖延关闭已完成任务，也不得由到点／COUNT 用尽／停手回执推导工作完成。未到真正完结：写清残留、下一动作与负责人、恢复条件／ETA，再决定保留或 edit 调整频率，继续守既有「为完成而设的检查点」规则。`schedule_edit` 支持 update/pause/resume/delete：调频/改时用 update，暂歇 `active:false`，恢复 `active:true`（timing 已无未来 occurrence 时同时给新 rrule），只有真正完结／被取代／无继续价值／人类委托人叫停才 delete 自己的任务（W78 更正）；不自动创建或修改任务、不改别人的、不新增硬闸门。
- **测试/文档同步**：`w76-project-owner-selfmanage`、`w71-presets-runtime`、`w73-lifecycle`、`manuals-lead` 版本断言同步 v15；新增 `tests/w77-timer-closure.test.js` 断言上述核心语义、版本同源、面板静态来源标签 values v3 + SKILL v15 且无 `SKILL v14` 残留，并确认治理工具面未新增 `schedule_*` 工具/`lib` 无定时调度器文件。`dsh-plugin/README.md` 基线 v15 并补 W77 一句；`panel-v3.md` 追加当前来源标签说明。

## W78 补充（2026-12-19）：SKILL v16 / lead v3 / 全员共同行为准则基线

- **现行基线**：`runtime-info.js` `SKILL_VERSION="16"`，随包 `SKILL.md` 头 `agent-cluster v16`（`版本：v16（2026-12-19）`）；`values.md` 保持 role=lead v3（正文未改）；`lead.md` role=lead v2→v3（新增成员 prompt 转达责任 + 自验口径用词改准）。W78 更正 W77 段的 `schedule_edit` 语义（支持 update/pause/resume/delete）、完结口径分类与「行为纪律」术语；历史条目保留但错误已就地改准。`values.md` 不升 v4：六卡/自检/经营审查正文未动，W77 记录只改 W78 口径不改手册。
- **`schedule_edit` 真语义与完结口径**：调频/改时/改 title/prompt 用 update；暂歇用 `active:false`；恢复用 `active:true`（timing 已无未来 occurrence 时同时给新 rrule）；只有真正完结、被取代、无继续价值或人类委托人叫停才 delete 自己的任务。完结即关闭分两类：**交付物/工单跟进型**按完成四要素核证（完成四要素逐项可核对证据、交付物落盘可回读、门禁/独立验收/账本一致、无未交代残留或残留逐项交回）；单步、commit、节点 `completed`、一轮无新增、running、COUNT 耗尽、触发都不能当完成；确认完结/被取代/无继续价值/人类委托人叫停立即 delete 自己的任务。**持续职责/周期节拍型**（巡检、周期复盘、带人培训等）仅职责本身取消、转移、终止/被取代或人类委托人叫停时关闭；单轮执行完/一次培训/单次巡检/COUNT 耗尽≠职责终结，不得误关，无需硬套四要素；仅暂歇用 `active:false`，不 delete。定时任务不是产出、频率自裁量、只管理自己的任务且须在授权职责内。
- **术语**：统一为「行为纪律」——必须遵守，但不是工具/状态机自动拒绝或标注的「硬闸门」；硬闸门只指工具实际拒绝/标注。不新增任何自动闸门/引擎/依赖/env 开关；SKILL 全文不再出现「软纪律」或「硬性行为纪律」。
- **全员共同行为准则（覆盖断层）**：新增零依赖 `dsh-plugin/lib/values-core.js`（`VALUES_CORE_VERSION="1"`、`VALUES_CORE_ITEMS` 六条、`valuesCoreBlock()` 366 字），六条为实事求是、第一性原理、向前一步·当责授权、诚信守界、勤俭可持续、复盘进化。`dsh-plugin/lib/planner.js` 的 `nodePrompt` 在 `standingRulesBlock()` 之后、阶段任务之前注入 `valuesCoreBlock()`，所有节点（executor/verifier/integrator/auditor/cell-leader/lead）都可收到，常驻红线仍居最前（`prompt.startsWith(standingRulesBlock()+"\n\n")` 不变）。原生 subagent 成员不进 planner：`lead.md` v3 明确要求每个成员 prompt 原样带上常驻红线原文与「共同行为准则 · 全员基线」全文，保留 standing rules 同传。项目负责人主会话已通过 SKILL §0.2/0.3 收到完整版，不额外注入；`values.md` 仍 role=lead v3，全员可达靠 values-core。无新工具 schema、无 env、无新依赖。
- **`lead.md` v3 与自验口径**：成员委派段新增转达责任；全文用「自验完成·非独立验收」，不再出现「自验通过」（`SKILL.md`、`values.md`、`lead.md` 三份活跃手册加断言）。
- **测试/面板**：新增 `dsh-plugin/tests/w78-skill-repair.test.js` 5 例（values-core 零依赖/六条/≤900 字；nodePrompt 六类节点全含基线且红线最前；buildPlan 全节点带基线；lead 转达责任+无「自验通过」；版本链一致）；重写 `dsh-plugin/tests/w77-timer-closure.test.js` 3 例（两类口径、schedule 真语义、术语、版本 v16、v15 注解、面板标签、无新增 schedule 工具/引擎文件）。`web/panel.js` #/values 来源标签改为 `values（v3）· SKILL v16 §0.2 · 六条全部展示`，重建 `lib/client.js` 且 `--check` 通过；`README.md` 基线 v16；同步 w71/w73/w76/manuals-lead 版本断言。门禁见实施日志/CHANGELOG。
- **未做（P2 残留）**：`renderManual` 验收清单重复、SKILL/values 双份培训大删、§18 历史瘦身未做；不拆 SKILL、不改预设/topology 规则。未热加载、未合 main、未 push。

## W79 补充（2026-12-19，审阅修正后）：SKILL v18 / lead v4 / values v4 / 技能防劣化门禁

- **现行基线**：`runtime-info.js` `SKILL_VERSION="18"`；`SKILL.md` 头 `agent-cluster v18`（`版本：v18（2026-12-19）`、`本手册版本 `v18``、§19 标题 v18），§18 顶部 v18 记录、不新增常驻条款；`lead.md` role=lead v3→v4（两处术语由「工作纪律（软约束）」改为「行为纪律（必须遵守；非工具自动硬闸门）」）；`values.md` role=lead v4（两处术语统一行为纪律）；`values-core.js` `VALUES_CORE_VERSION="1"`、`valuesCoreBlock()` 366 字符、六条名称/顺序不变。
- **`schedule_edit` 事实（W79 审阅再更正）**：宿主 action 只有 `update|delete`；调频/改时用 update，暂歇 `active:false`、恢复 `active:true`（timing 已无未来 occurrence 时同时给新 rrule）；不存在 pause/resume action。不得写「无暂停/没有暂停动作」，也不得再把准确的「只有 update|delete」当禁语。W78 旧记录「支持 update/pause/resume/delete」有误，已由 W79 在 SKILL §18 历史条目诚实更正。
- **自动闸门**：`dsh-plugin/scripts/check_skill_hygiene.js`（零依赖，纯函数 + CLI）校验版本链（新增仓库根 README 历史快照校验：旧基线必须显著标「历史快照·已过时」并指向 `dsh-plugin/README.md` + 随包 SKILL）、现行正文禁用错话/术语（新增「纪律（软约束）」；`自验通过（非独立验收）`、`硬性行为纪律`、`软纪律`、`无暂停`、`支持 pause/resume action` 阻断）、关键语义、六条顺序/名称/覆盖与体量预算；`gate.sh --quick` 在单测前执行。§18 只豁免以 `- **vN（…）**` 开头的结构化历史条目，且条目提旧错话须同行带明确更正标记；§18 内其他行与现行正文不豁免（写「有误/已更正」也不豁免）。
- **渲染行为**：`extractChecklist` 与 `renderManual` 共用「验收清单小节」判定（标题含 `验收清单`）；`## 验收清单`、自定义标题（如 `## 关键验收清单`）、空小节均视为正文已有、不追加第二份清单；仅当结构化 `checklist` 非空且正文没有该小节时保留原补充分支。`manual` 字段/hash/公开 API 不变。
- **流程**：`docs/implementation/runbooks/skill-hygiene.md` + `docs/implementation/skill-hygiene-register.md`；`AGENTS.md` §3 新增发布/热加载阻断入口。属开发/发布文档纪律，不新增运行时业务闸门、工具、依赖或 env；W79（v18）未热加载，待独立审阅复验与项目负责人放行。

## 提示词卫生与价值观覆盖层补充（2026-12-21，已随 595b63d 落地并复验；后续称谓统一见 v24）

- **内置手册不随覆盖改写**：`skill/manuals/values.md` 仍是完整的内置价值观/带人手册，`ManualStore` 的正文、hash、version、revision 与列出/解析 API 均不因这次面板覆盖新增字段或变更；`lead.md`、`SKILL.md`、项目负责人手册/培训材料和面板其余静态说明也不被覆盖层写回。节点提示词里的精简基线来自 `values-core.js`，与完整手册分开。
- **节点提示词注入**：`planner.nodePrompt` 继续把共同行为准则放在常驻红线之后、任务与角色手册之前。无覆盖时 `valuesCoreBlock()` 仍用内置精简基线（本轮提示词卫生只删指定冗余句，不放宽体量预算）；有自定义覆盖时，`valuesCoreBlock(customCards)` 渲染固定六卡顺序的 `name / core / 可观察行为 / 反例`（空 behaviors/counter 不输出对应行）。内容来自保存的六张卡片，不是改内置常量。
- **生效时机**：每次新组装节点提示词、新尝试与计划阶段生成节点提示词时现读运行期覆盖快照；保存后不经重启即对后续新组装生效，使用同一运行期目录重启后仍读到。保存/恢复不追溯改写已生成、已注入或已冻结的 prompt、证据或账本；失败写入保留旧覆盖继续生效。
- **同步面**：覆盖只进入节点提示词。原生 subagent 成员不经 planner 直接生成，仍由受管 lead 按 `lead.md` 的现行要求把它收到的「共同行为准则」原文带入成员 prompt——自定义基线随该转达生效，但不单独注入既有成员会话或追改已发出的消息，也不新增同步工具/字段。

## 常驻红线覆盖层补充（2026-12-21，W89）

- **默认与人类覆盖分离**：`dsh-plugin/lib/standing-rules.js` 的内置 `STANDING_RULES`、`STANDING_RULE_TEXT`、`STANDING_RULE_VERSION` 与默认 `standingRulesBlock()` 输出保持逐字不变；人类在面板保存的只覆盖标题/原文两项，存独立 `standing-rules.json`，不写回 SKILL、`lead.md`、`values.md` 或 `values.json`。最高优先级效力说明与「不是技术拦截」定位固定，不由人类编辑；生效后不改变红线相对位置（所有节点仍最前，lead 仍须原样转达当前接收到的红线）。
- **注入同步面**：`nodePrompt`、`buildPlan` 新节点、`promptFor` 规划请求与 `cluster_observe` / `cluster_status` 输出使用同一有效当前规则；无自定义覆盖时用内置默认 `standingRulesBlock()`，有合法覆盖时用 `standingRulesBlock(items)` 的标题/原文。每次新组装/新尝试现读运行期覆盖快照；已生成、已注入、已冻结的 prompt 与证据/账本不追溯。原生 subagent 成员仍由受管 lead 原样转达其当时收到的版本。
- **不改手册/预算**：无新工具 schema、角色手册修订、SKILL 版本或体量预算变化；红线块上限/卫生扫描口径见 `dsh-plugin/scripts/check_skill_hygiene.js`。
