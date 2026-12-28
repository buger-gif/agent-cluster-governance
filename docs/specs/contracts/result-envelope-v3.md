# ResultEnvelope / Artifact 契约 v3

来源：`dsh-plugin/lib/artifacts.js`（实现）、`dsh-plugin/tests/artifacts.test.js`（测试）、
`dsh-plugin/tests/fixtures/result-envelope.{valid,invalid}.json`（夹具）。
依据：spec 0003 §5.3 / §5.5 / §7 P0-4 / §9 / §11。
状态：v3 实施单元 A4 冻结接口（2026-12-14）。本文件描述**已实现的纯函数层**；runner/engine/server
把它接入状态机属于后续单元，不在本契约的"已完成"范围内。

## 1. 为什么需要这一层：宿主里没有"可信结果"

本插件的执行节点是 DSH 子会话，结果从 runner 回到 engine 的路径上有三个事实，决定了 envelope 不能自由发挥：

| 宿主事实 | 后果 |
| --- | --- |
| 子会话返回的是自由文本，不是结构化对象 | 必须有一个**结构化信封**承载结论，否则"完成"只是模型自称 |
| runner 可能把原始文本一起回传（`text`/`raw`/`content`） | 原文只允许以 blob 引用（hash + bytes）进入账本，禁止内联 |
| 产物路径由 agent 给出，天然可能越界（`../`、绝对路径、符号链接） | 必须 lexical 清洗 + workspace 根包含 + writeScope + realpath 四道闸，缺一即拒 |

所以本层只做确定性搬运与校验：**校验能拒绝就拒绝（fail-closed），不能确认就降级为 changed/missing，
绝不把"未知"当成"通过"**。设计上刻意不读文件：`realpath`/`lstat`/内容哈希都由调用方注入，
模块本身不落盘、不读全局（测试里才用 `node:fs` 造真实符号链接）。

## 2. 数据模型

```json
{
  "schemaVersion": 1,
  "campaignId": "c_0123456789ab",
  "nodeId": "u1",
  "attemptId": "a0001",
  "executionRevision": "er_0123456789abcdef",
  "constraintRevision": "cr_0123456789abcdef",
  "status": "completed",
  "summary": "一句话结论（必填）",
  "textBlob": { "hash": "<64 hex>", "bytes": 22 },
  "artifacts": [
    {
      "artifactId": "af_0123456789ab",
      "workspaceId": "ws-main",
      "path": "docs/result.md",
      "hash": "<64 hex>",
      "bytes": 22
    }
  ],
  "constraintChecks": [
    { "constraintId": "ct_0123456789ab", "ok": true, "evidenceIds": ["af_0123456789ab"] }
  ],
  "addenda": [
    {
      "constraintRevision": "cr_fedcba9876543210",
      "operationIds": ["co_0123456789ab"],
      "deliveryId": "dl_0123456789ab",
      "acknowledged": true
    }
  ],
  "actualModel": { "provider": "moonshot", "model": "kimi-k3", "family": "kimi" },
  "sessionId": "sess-...",
  "startedAt": "2026-12-14T00:00:00.000Z",
  "endedAt": "2026-12-14T00:00:01.000Z"
}
```

| 字段 | 必填 | 规则 |
| --- | --- | --- |
| `schemaVersion` | 是 | 必须 `=== 1`；缺 → `schema_version_missing`，其他值 → `schema_version_unsupported`（不做"向上兼容"猜测） |
| `campaignId` / `nodeId` / `attemptId` | 是 | `^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$`；空串按缺失处理 |
| `executionRevision` | 是 | 与 revisions.js 同形状 `^[a-z][a-z0-9]{1,9}_[A-Za-z0-9._-]{1,128}$`；表示 attempt 启动基线，**不被 steer 改写** |
| `constraintRevision` | 否（可 null） | 同上；运行期追加约束只走 `addenda`，不改这个字段 |
| `status` | 是 | `completed \| failed \| blocked \| awaiting-human`；与调度态 `NODE_STATUSES` 是两套词表，不得混用 |
| `summary` | 是 | 字符串，≤8000 字符；结论必须是一句可读的话（空串合法但不推荐，验收看结构化字段而非这句话） |
| `textBlob` | 否（可 null） | 只允许 `{hash, bytes}`；`hash` 64 位小写 hex，`bytes` 非负安全整数。原文/`content` 字段一律丢弃，不进 digest |
| `artifacts[]` | 否（缺省 `[]`） | 每条 `{artifactId?, workspaceId, path, hash, bytes}`；`artifactId` 缺省时由内容确定性推导 |
| `constraintChecks[]` | 否（缺省 `[]`） | `constraintId` 非空 token，`ok` 布尔，`evidenceIds` 字符串数组 |
| `addenda[]` | 否（缺省 `[]`） | `constraintRevision` revision 形状、`operationIds` 字符串数组、`deliveryId` 非空、`acknowledged` 布尔 |
| `actualModel` | 否（可 null） | 给对象时 `provider`/`model` 必须非空字符串，`family` 可 null；与 `models.js` 的能力推断分开记账 |
| `sessionId` | 否（可 null） | 非空 token；独立验收靠它区分 `producerSession != verifierSession` |
| `startedAt` / `endedAt` | 是 | 带时区的 ISO-8601（`Z` 或 `±HH:MM`）；`endedAt` 不得早于 `startedAt` |
| 其他未知字段 | — | 保留在归一结果顶层（审计扩展用），但**不能替代任何必填校验**；`digest` 是派生字段，透传值一律丢弃 |

`ArtifactError` 统一为 `status: 422`（契约不合法，不是冲突也不是内部错误），带 `code` 与可选 `field`；
`validateEnvelope(input, expected)` 返回 `{ok, errors[], envelope}` 且**不抛异常**，方便一次收集全部问题；
`normalizeEnvelope` 失败时抛首个错误（422），便于 fail-fast 的调用点。

## 3. 身份与 expected 比对

runner 会把结果放进队列，engine 用它登记账本。若只信 envelope 自报的 `campaignId`/`nodeId`/`attemptId`，
一个过期或错投的结果就能顶替另一次 attempt 的验收。因此：

- `normalizeEnvelope(input, {campaignId, nodeId, attemptId, executionRevision})` 的 `expected`
  由 engine 从调度状态里取（不是 agent 传入），四个字段**逐项严格相等**，不一致 → `identity_mismatch`
  并指出 `field`；`expected` 为 `null`/缺省的字段不比对。
- `executionRevision` 的比对是防"用旧基线结果冒充当前 attempt"；它与 constraintRevision 不同：
  后者允许通过 `addenda` 追加，前者不允许任何 steer 改写。

## 4. 路径安全：最终规则（fail-closed 四道闸）

`checkArtifactPath({ workspaceId, path, workspaces, writeScopes?, realpath?, lstat?, allowSymlink? })`
按固定顺序执行，任一步失败立即返回 `{ok:false, normalized:null|string, reason, message}`；
`reason` 是稳定机器码，调用方不得靠 message 判断。

| 顺序 | 检查 | 失败 `reason` |
| --- | --- | --- |
| 0 | 入参必须是对象 | `invalid_input` |
| 1 | `workspaces` 注册表可解析（数组/对象/字符串条目；数组元素非法也拒绝） | `invalid_workspaces` |
| 2 | `workspaceId` 是合法 id | `invalid_workspace_id` |
| 3 | `workspaceId` 已在注册表里（未注册不猜、不按名假定） | `workspace_unregistered` |
| 4 | 路径 lexical 归一（见下） | `path_empty` / `path_too_long` / `path_control` / `path_backslash` / `path_absolute` / `path_tilde` / `path_empty_segment` / `path_escape` |
| 5 | 注册表里该 workspace 的 `root` 是绝对路径 | `workspace_root_invalid` |
| 6 | `resolve(root, normalized)` 之后仍在根内（`node:path.relative` 不以 `..` 开头且非绝对） | `path_outside_workspace` |
| 7 | `lstat`（若注入）不是符号链接；是的话必须 `allowSymlink` 且同时有 `realpath` | `symlink_denied` / `symlink_unverifiable` |
| 8 | `writeScopes`（若提供）必须数组，且命中任一条目；**显式空数组 = 不给写权限** | `invalid_write_scopes` / `write_scope_denied` |
| 9 | `realpath`（若注入）解析后仍在根内；根外即逃逸，目录级 symlink 也在这里被兜住 | `realpath_escape` |

路径 lexical 规则（与平台无关的 POSIX 相对路径，`/` 分隔）：

- 必须非空、≤1024 字符、不含控制字符（`\u0000-\u001F\u007F`）；
- 拒绝反斜杠（Windows 分隔符会让 `..\` 绕过 `/` 清洗）、盘符（`C:`）、UNC（`//`）、以 `/` 开头的绝对路径；
- 拒绝 `~` 开头（不做家目录展开）；拒绝空段（`a//b`、尾部 `/`），`.` 段被吃掉（`./a.md` → `a.md`）；
- 拒绝任何 `..` 段（`../x`、`a/../../b` 都在这一步被拒，不依赖后续包含判断）；
- **纯空白也按空处理**，空白段（`a/ /b`）按空段拒绝。

writeScope 规则：条目可以是字符串（`"docs"`、`"docs/"`、`"docs/a.md"`）或对象
（取 `path`/`ref`/`scope`/`writeScope`/`pattern` 中第一个字符串；模式类字段不参与判定，仅供审计）。
匹配规则是**相等或以 `scope + "/"` 开头**：`"docs/a.md"` 放行同路径，`"docs"` 放行 `docs/x`，
`docs/a.bak` 不会被 `docs/a` 放行。含通配符（`*`/`?`）的 scope 不授予权限（fail-closed，不做 glob 展开）；
含 `..`/绝对路径的 scope 在归一阶段被丢弃，从而不匹配任何路径；显式 `writeScopes: []` 表示没有任何写权限。

符号链接默认拒绝是**策略**而不是疏漏：产物是 agent 写的，链接目标可能指向工作区外；
确需支持的场景必须显式 `allowSymlink: true` 且注入 `realpath`，由真实路径证明起点与终点都在
workspace 根内。`realpath` 返回 `null`（目标文件尚不存在）**不**视为逃逸——freshness 不归本函数管，
交给 §6 的 hash 复核（`missing`）处理。

## 5. 文本与产物：只认 hash，不认原文

- `textBlob` 与 `artifacts[].hash` 都是裸 sha256 hex（与 `lib/ledger.js` 的 `sha256()` 同口径，
  不重复定义算法）；`bytes` 是非负安全整数。
- `normalizeEnvelope` 对 `textBlob` 只拷 `{hash, bytes}`，即使调用方误传 `content`/`text` 也不会进入
  归一结果或 digest；`publicEnvelope` 只保留 blob 引用，**投影里不含任何原文**（单测显式断言
  序列化结果不含原文标记）。
- `artifactId` 缺省时 = `af_` + `sha256("workspaceId\0path\0hash\0bytes")` 前 12 hex：
  同一产物重复归一得到同一 id（纯函数，不允许随机数）；显式传入时只校验 id 形状。
- `artifacts[].path` 在 envelope 内必须是归一后的相对路径；`workspaceId` 只需要"已注册"这一事实，
  root 是否合法由 `checkArtifactPath` 在真正落盘/复核时要求。

## 6. 内容复核：available / changed / missing / contentExpired

执行时登记的是"当时看到的 hash"，验收时文件可能被改、被删、或按保留策略过期。三态语义固定：

| 状态 | 判定 | 含义 |
| --- | --- | --- |
| `available` | 重算 hash 与登记值相等 | 可以据此确认"证据仍是同一版本" |
| `changed` | hash 不等，或拿不到合法 hash（非法 actual hash 也归此） | 内容已变，旧验收结论失效，必须重验 |
| `missing` | 文件不存在 / 拿不到 hash（`null`/`undefined`） | 不能重放，也不能声称完整 |
| `contentExpired` | 登记项标记 `expired: true` **且** 当前拿不到内容 | 按保留策略清理过；"过期"不是"通过"，不得据此验收 |

`verifyArtifactHash({artifact, actualHash})` 返回 `{ok, status, expected, actual, reason}`；
`artifactStatus(recorded, currentHash)` 是同一套判定的薄封装。全文比较前统一小写，
但登记值必须是**已校验的** 64 位小写 hex——大小写混写在登记侧直接拒绝。
插件只把 manifest 标成这些状态，**永不删除用户产物**（内容过期 ≠ 删除）。

## 7. digest 与对外投影

- `envelopeDigest(envelope, expected?)` = `sha256(canonicalJson(normalizeEnvelope(envelope, expected)))`，
  复用 ledger 的 canonicalJson（对象键排序、数组保序）与 sha256；同一 envelope 换键顺序、
  或先归一后重算，digest 都不变；内容、未知审计字段、任何必填字段变化都会改变 digest。
  未知字段进入 digest 是为了让"夹带"可被发现，而不是允许它绕过校验。
- `publicEnvelope(envelope, expected?)` 是入账/对外的稳定投影：固定字段顺序（归一后的字段顺序），
  `artifacts`/`constraintChecks`/`addenda` 深拷贝，`textBlob` 只留 `{hash, bytes}`，
  顶层 `digest` 为该 envelope 的 digest。投影对非法 envelope 抛第一个 `ArtifactError`（fail-closed），
  不做"尽力而为"的裁剪。

## 8. 错误码速查

| code | 触发 |
| --- | --- |
| `schema_version_missing` / `schema_version_unsupported` | 契约版本缺失/不匹配 |
| `identity_missing` / `identity_invalid` / `identity_mismatch` | 身份字段缺失/形状错/与 expected 不一致 |
| `invalid_revision` | `executionRevision`/`constraintRevision`/`addenda[].constraintRevision` 形状错 |
| `invalid_status` / `invalid_summary` | 结论状态/结论文本不合法 |
| `invalid_hash` / `invalid_bytes` / `invalid_text_blob` | blob 或 artifact 的 hash/bytes 不合法 |
| `invalid_identifier` / `invalid_artifact_id` / `invalid_workspace_id` | id 形状不合法 |
| `invalid_boolean` / `invalid_array` / `invalid_value` | constraintChecks / addenda 结构不合法 |
| `invalid_timestamp` / `invalid_timestamp_order` | 时间戳无时区/不可解析/倒序 |
| `workspace_unregistered` / `workspace_root_invalid` / `invalid_workspaces` | workspace 注册问题 |
| `path_empty` / `path_too_long` / `path_control` / `path_backslash` / `path_absolute` / `path_tilde` / `path_empty_segment` / `path_escape` / `path_outside_workspace` / `path_invalid` | 路径 lexical 或包含判断失败 |
| `symlink_denied` / `symlink_unverifiable` / `realpath_escape` | 符号链接策略 |
| `write_scope_denied` / `invalid_write_scopes` | writeScope 越界或形状错 |
| `invalid_artifact` | manifest 操作拿到非对象 artifact |

## 9. 与 runner/engine 接线的已知事实

- `tests/fake-runner.mjs` 的 `buildEnvelope` 已按本契约产出 `attemptId=a0001`、
  `constraintRevision=cr_0000000000000000`、`actualModel.family=null`（模型目录无 family 时）等，
  因此 `actualModel.family` / `constraintRevision` / `sessionId` 必须允许 null；
- 没有合法 envelope 的节点结果按 §7 P0-4 记 `failed`，不允许用 summary 文本兜底；
- 本模块不 import engine/server/runner/panel，只依赖 `node:path`、`./ledger.js`：
  接线方负责从调度状态提供 `expected` 的四个身份字段与 workspace 注册表。

## 10. 测试

`cd dsh-plugin && node --test tests/artifacts.test.js`：31 项全绿，覆盖
合法/非法夹具、expected 四字段比对、文本与产物 hash/bytes 负向、路径逃逸矩阵（`../`、绝对、
反斜杠、空段、控制字符、`~`）、workspaceId 未注册、writeScope 越界/空数组/通配符、真实符号链接
（默认拒绝、allowSymlink 根外逃逸、根内放行、目录级 symlink 由 realpath 兜住）、
`changed`/`missing`/`contentExpired` 三态四态、deterministic digest、public 投影不含原文。

## 11. W67/W68 补充（2026-12-18，0021）：envelope 契约不变，只消费其结果

- **不改 ResultEnvelope schema/校验**：`envelope.schemaVersion/status/summary/textBlob/actualModel/evidence/artifacts` 语义保持。W67 修复轮复用既有 `verification`/`evidence`/`actualModel` 字段判断质量拒绝与非质量原因；不新增 envelope 字段、不把拒绝原因写入 envelope。
- **修复轮 prompt 注入**：producer prompt 附 `fixFeedback.text` 不可信围栏块（含清洗后的 verifier 拒绝原因 ≤400 字/条、最多 20 条）；它只作证据，不能覆盖角色/政策/审批/写域。envelope 仍按原闸门校验；修复轮 attempt 的 `outcome.tokens` 与 envelope 实际用量同一份，总账只加一次。
- **团队**：受管 lead 每成员由宿主启动的子会话仍是普通宿主会话，没有独立 ResultEnvelope/unit/node；成员 usage/model 仅取 tracker snapshot 汇入 `outcome.team.members[]/tokens`，不生成 `node.completed` 事件。lead 自己的 outcome/envelope 照常校验；治理违规由 runner/engine 在结果收口路径标记 `failed`，不通过伪造 envelope 表达。`actualModel.family` 仍可为 null，不据此伪造异族独立。
- **第二轮红队 P1-4（异常路径，最终）**：envelope 契约仍不变。runner `runAttempt` 在正常返回与异常 `catch` 都先幂等 `finalizeTeamAttempt`；异常对象携带 `failureCode:"team_governance_failed"`、`noAutoRetry:true`、`teamViolationCodes`、`team` 摘要（含成员 `surface` 最小回执）与合计 `tokens`（lead+成员；保留原异常 `message` 并追加 `; team_governance_failed`）。engine 失败路径把该异常转成 `status:"failed"` outcome，lead 节点只记**一次** `node.failed`、账本只入账**一次**、不自动重试、不进修复轮；不因成员没有 envelope 而漏账，也不为同一 attempt 追加第二笔 tokens。`node.team` 保留原始摘要；事件/公开投影用 `projectTeam` 白名单（见 `ledger-events.md` 补充）。
- **P1-3 交叉**：受管 lead 强制 `session` 执行体，`subagent` 执行体在计划期 `plan_invalid`、runner 启动前 `lead_requires_session`，不会进入 envelope 生产/校验路径；普通 `subagent` 节点 envelope 不变。
