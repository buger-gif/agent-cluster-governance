# 0001 — Agent 集群治理插件（现行）

> **现行公开面提示（2026-12-22）**：本文保留 0001 的实现与历史口径，不再作为当前工具/命令清单。现行公开面只有四个工具 `cluster_task`、`cluster_team`、`cluster_peers`、`cluster_peer_send`，动作与权限以 [`0045 — 原生项目工作台与简单任务流`](0045-native-project-workbench.md) 和公开契约 [`tool-schemas-v4.md`](../contracts/tool-schemas-v4.md) 为准。本文提到的旧管理工具与 `/cluster` 命令均已退出公开面；若与 0045 冲突，一律以 0045 为准。

- 状态：active
- 日期：2026-12-13（本次按代码全面校正；同日早期版本对工具数、面板视图、门数、stage 门的描述已过时）
- 负责人：agent-cluster-governance 维护者
- 关联契约：`docs/specs/contracts/rest-api.md`、`tool-schemas.md`、`state-files.md`、`ledger-events.md`
- 关联架构：`docs/architecture/overview.md`
- 关联代码：`dsh-plugin/lib/*`、`dsh-plugin/web/panel.js`
- 被取代：无

本 spec 描述**当前已落地的行为**，不是未来规划。10 条治理铁律逐条给出实现位置与验证方式；未实现/未验证部分写进第 8、9 节。凡是旧版本与代码冲突之处，以代码与本 spec 为准。

## 1. 背景

《Agent 集群治理最终方案》要求：人类只做目标与关键决策，集群一侧把「选型、拓扑、并发、调度、验收、留痕、完成判定」做成确定性流程，而不是靠提示词和对话记忆。DSH 已提供会话、子代理、模型目录、工作区、工具、命令、同源 Web 服务等原语，但缺少把上述流程固化下来的载体。

本插件在 DSH 内实现该载体：一条命令/一次工具调用下发目标，之后每一步由引擎状态机推进，结论与理由外置为结构化字段并进 hash 链账本；右栏面板只做投影与人机决策入口。

## 2. 目标

- [x] 人类单点入口（`/cluster` 命令、`cluster_*` 工具、S4 单点会话 `campaign.singleInterface`）下发目标，插件自动拆解、选型、铺节点、调度、验收、判定。
- [x] 任务规格、拓扑、并发、容量可由代码复算：`contracts.js` 纯函数 + `planner.js` 计划生成，单测覆盖。
- [x] 节点执行可追踪：每个节点有 `model`、`modelReason`、`sessionId`、`tokens`、`attempts`、`result.hash`。
- [x] 结论可审计：单一 `ledger.jsonl` hash 链 + `state.json` 索引 + `campaigns/<id>.json` 快照；篡改可被 `verify()` 发现。
- [x] 运行期零三方依赖：宿主入口仅 `node:` 内置模块；面板原生 DOM。
- [x] 右栏「集群治理」面板：列表/详情/模型强度三视图，SSE 优先、轮询降级。

## 3. 非目标

- 不做模型能力等级的平台级声明：强弱（tier）只能由人类在面板手动标记（`models.json`），未标记模型不参与自动选型；单能力等级只来自人工 `override.capabilities` 与平台声明字段（上下文/模态/reasoning），不做名字推断。
- 不做通用工作流引擎：只服务「一个有明确验收口径的交付目标」，不替代 DSH 的会话/子代理原语。
- 不做多实例/分布式：单进程、单目录状态，无文件锁、无跨进程 fencing。
- 不做 S2–S4 自动放行：所有入口固定 `stage:"s1"`，写任务在 G1 被拦（铁律 10）。
- 不做自动同意：审批必须由人显式放行；未回复即安全暂停。
- 面板不做启动入口：启动只走工具/命令，避免「面板交互 = 人情味审批」被绕过。

## 4. 模块与职责

| 模块 | 行数 | 关键输出 | 职责 |
| --- | --- | --- | --- |
| `lib/contracts.js` | 357 | `normalizeTaskSpec`、`normalizeModelNeed`、`modelEligible`、`effectiveK`、`topologyFor`、`buildProfile`、`validateProfile`、`assignmentValid`、`acceptedUnit`、`missionComplete`、`evidenceComplete`、`assessStageGate`、`isHighRisk`、`grantCovers` | 纯判定：规格归一、拓扑、Profile、门、独立性、完成口径 |
| `lib/catalog.js` | 390 | `MODEL_ROLES`、`inferFamily`、`profileModel`、`loadCatalog`、`selectModel`、`describeModel` | 模型目录 → 能力画像（人工标记 + 平台声明，带证据）→ 合格过滤 → 打分选型 |
| `lib/planner.js` | 558 | `DEFAULT_POLICY`、`DEFAULT_CAPACITY`、`newCampaignId`、`normalizeConstraints`、`buildPlan`、`nodePrompt`、`parseNodeResult`、`decomposePrompt`、`parsePlanOutput`、`summarizeCampaign` | 计划生成：节点、units、G0–G2、提示词、结果解析 |
| `lib/ledger.js` | 288 | `canonicalJson`、`sha256`、`entryHash`、`verifyChain`、`campaignSummary`、`LedgerStore`、`digestResult`、`loadModelOverrides`、`saveModelOverrides` | 索引/快照/hash 链/覆盖表/LRU |
| `lib/runner.js` | 425 | `TurnTracker`、`NodeRunner`、`runSessionNode`、`runSubagentNode`、`resolveTargetWorkspace`、`normalizeUsage` | 节点执行：会话/子代理、轮次跟踪、插话、token 归一 |
| `lib/engine.js` | 774 | `ClusterEngine`（`startCampaign/schedule/drive/step/launch/approve/readyNodes/runOne/applyVerification/applyAudit/finalize/scorecard/pause/resume/cancel/addEvent/addConstraints/steerNode/verifyLedger/subscribe`） | 状态机与编排；持久化与 SSE 广播的唯一出口 |
| `lib/server.js` | 426 | `PanelServer`（`authorized/route/campaignPayload/modelsPayload/stream`）、`describeForPanel` | 同源 REST + SSE + 三/四层鉴权；面板 token 注入 |
| `lib/tools.js` | 356 | `createClusterTools` → 8 个 `cluster_*` 工具 | agent 入口 |
| `lib/command.js` | 124 | `createClusterCommand`（`/cluster`，10 个子动作） | 人入口 |
| `lib/index.js` | 167 | `name="agent-cluster"`、`apply(ctx, config)`、`resolveStateDir`、`installSkill` | 宿主组装：服务装配、工具/命令/面板/子代理注册、webServer 前缀路由与 index 注入 |
| `web/panel.js` + `lib/client.template.js` | 755 / 182 | 生成物 `lib/client.js`（936 行） | 三视图面板；只渲染与 POST，不做业务判断 |

依赖单向：`contracts`/`catalog` ← `planner` ← `engine` ← `index`；`runner`/`ledger`/`server`/`tools`/`command` 只由 `index` 组合。

## 5. 治理铁律逐条落地

### 铁律 1 — 人类最终负责

- 人类入口：命令 `/cluster`（`command.js`）、右栏面板（`web/panel.js`，含审批/软约束/暂停等 POST）、S4 单点会话（`campaign.singleInterface`，G0 校验 `sessionId` 存在）。
- 审批：`engine.launch` 对 `risk ∈ {r2,r3}` 且无有效 `granted` 时生成 `approvalRequest`（`action:"campaign.launch"`、`scope`、`inputHash=sha256(requestSnapshot)`、`policyVersion`、`risk`、24h `expiresAt`），campaign 落 `awaiting-human` 并停；只有 `engine.approve` 才能放行，放行后回 `planned` 并重新调度（`pendingDrive` 保证审批落在 drive 退出之后也不会丢调度）。
- Grant 必须通过 `contracts.grantCovers`：`action/scope/inputHash/policyVersion/risk` 全等 + 未过期；不覆盖 → `campaign.blocked`，不降级放行。`approver !== "human"` 的 grant 只入账，campaign 继续等人类。
- 边界：`approver` 只是记录字段，插件不校验调用者是不是人；`cluster_approve` 工具可被 agent 调用 → 「人类入口」靠部署约束（指令/面板）保证，不靠代码强制。
- 验证：`tests/engine.test.js`「r2 写任务必须停在 awaiting-human，人类批准才启动」；`tests/contracts.test.js`「grantCovers: 动作/范围/输入/策略版本/风险/到期全绑定」。

### 铁律 2 — 单一职责（确定性搬运，理由外置）

- 判定全部是纯函数：`normalizeTaskSpec`、`topologyFor`、`buildProfile`、`validateProfile`、`assignmentValid`、`acceptedUnit`、`missionComplete`、`assessStageGate`、`grantCovers`；模型过滤/打分在 `catalog.modelEligible` / `catalog.selectModel`。
- 理由外置：`gates.G0/G1/G2.checks[] = {name, ok, detail}`、`node.modelReason`、`node.familyIndependent`、`node.verification.reasons`、`campaign.blockedReason`、`campaign.decomposition.{source,error}`、`campaign.errors`。
- 自然语言只用于两处，且产出被 JSON 校验：拆解（`decomposePrompt` → `parsePlanOutput`，只接受带 `units` 的计划）与节点结果（`nodePrompt` 要求 `json` 块 → `parseNodeResult`，解析不出按失败处理）。
- 面板不重算：只渲染 `campaignSummary`、`campaign.gates`、`node.*`；POST 只提交原始参数。
- 边界（现存缺陷，见第 8 节）：工具摘要 `renderCampaign` 把 `gates`（对象）当数组，门状态在工具文本里不显示；REST 审批过滤条件与 engine 状态值不一致导致待审批列表恒空。

### 铁律 3 — 真实分母

- `normalizeTaskSpec`：`units` 必须是正整数，`independentUnits ≤ units`，否则写 `errors` 并让 G1 不过；`buildPlan` 还拒绝空 unit 列表与「显式 unit 数超过 `spec.units`」。
- 分母不是 agent 自报：`campaign.units` 由 unit 节点一对一生成；`submitted` 只代表生产者交卷。
- `contracts.acceptedUnit`：`status==="accepted"` 且 `producerEnded` 且 `verified` 且 `validated`（`evidenceComplete`）才算通过；`unknown/submitted/notExercised` 天然不等于 `accepted`。
- `contracts.missionComplete`：`units.length>0`，除 `deferredBy==="human"` 外逐项 `acceptedUnit`，否则返回 `{ok:false, missing}`；`engine.finalize` 据此判 `completed` 或 `blocked`。
- 面板与摘要只显示「accepted / total」，不显示可注水的「完成度百分比」。
- 验证：`tests/contracts.test.js`「normalizeTaskSpec: 真实分母与 fail-closed」「acceptedUnit / missionComplete / evidenceComplete: unknown 不算通过」；`tests/planner.test.js`「分母为 0 / 超出 spec 都拒绝」；`tests/engine.test.js`「计划→启动→分层调度→验收→MissionComplete 全绿」。

### 铁律 4 — 独立验收

- verify 节点 `sessionMode` 强制 `session`（绝不复用生产者会话）；`applyVerification` 用 `assignmentValid`：`producerSession !== verifierSession`，`requiresIndependentFamily` 时 `producerFamily !== verifierFamily`。
- `requiresIndependentFamily = policy.verifierIndependentFamily !== false && risk !== "r1"`：r0/r2/r3 要求族独立，r1 只要求会话独立。
- 计划期选验收模型时排除已被单元占用的 family；族不足时退一步用同族，但写 `node.familyIndependent=false` 并进 `node.modelReason`，验收时把「族未独立」写进 `verification.reasons`。
- 验收结论只认 verify 节点结构化输出：`acceptedUnitIds` + `checks`；`checksOk === false` 时即使有单元被接受也直接 `blocked`。
- 验证：`tests/contracts.test.js`「assignmentValid: 验收会话必须独立，要求时模型族也要独立」；`tests/planner.test.js`「验收族不足时退一步但把事实写进理由（不是静默通过）」。

### 铁律 5 — 证据外置

- 节点结果：`digestResult(text)` 生成 400 字 `summary` + 全文 `sha256`；账本 `node.completed` 记 `{nodeId, kind, summary, hash, sessionId, tokens}`。
- 验收结论：`verification.applied` 记 `{acceptedUnitIds, checksOk, reasons, independent}`；审计结论：`audit.passed`。
- 审批：`approval.requested` + `approval.granted` 成对入账，grant 字段与 `grantCovers` 判据同源。
- 完整性：`entryHash` 覆盖 `{seq,at,kind,campaignId,payload,prevHash}`；`verifyChain` 逐条校验，`engine.verifyLedger()` 给面板/工具。真实账本 102 条校验通过（head `43b704…62fe`）。
- 恢复：`state.json` 索引 + `campaigns/<id>.json` 快照 + `ledger.jsonl` 可重建内存态，不依赖对话记忆（但见第 8 节：无自动 reconcile）。
- 验证：`tests/ledger.test.js`「追加成链、重载后仍可校验」「账本被篡改时 verify 失败并指出位置」；`tests/engine.test.js`「campaign 快照与账本一起落盘」。

### 铁律 6 — 共享写互斥

- `buildProfile`：`writeMode === "shared"` → `concurrency = 1`、`writeProtection = true`；多单元且 `plan.partitionedWrite` 未声明 → `writeProtection=false` + `profile.error` → ProfileValid 不过。
- `validateProfile`：共享写时 `concurrency !== 1`、`writeProtection=false` 均判不通过；`reciprocal` 耦合同样强制 `concurrency = 1`。
- 拓扑：共享写在 `topologyFor` 里映射为 `smallCell`（并发 1），不是 `serialWorkflow`；人类审批只在 `oracle:"human"` 或 `risk ∈ {r2,r3}` 时强制，**不由 shared 单独触发**。
- 边界：`owner`/`fencingToken`/`ActionKey` 目前只是契约与计划期校验（`writeProtection`、分区要求），**没有**运行期 fencing token 发放与幂等键校验；且 S1 阶段写任务整体被拦，运行期不会真正走到共享写。

### 铁律 7 — 全局容量

- `contracts.effectiveK = min(capacity.execute, integrate, verify, tool)`，任一缺项/非正 → 0（不猜默认），G0 直接不过。
- `planner.DEFAULT_CAPACITY = {execute:4, integrate:2, verify:2, tool:4}` → `effectiveK = 2`。
- `buildProfile.concurrency = max(1, min(effectiveK || 1, independentUnits, policy.maxParallel))`；`validateProfile` 要求 `concurrency ≤ effectiveK`（k>0 时）。
- 执行期 `readyNodes` 用 `profile.concurrency` 限单元并发；`integrate/verify/audit` 同类同时最多 1 个；canary 先放一个单元。
- `GET /api/state` 暴露 `usage`（tokens）与 `settings.policyVersion`，便于核算成本。
- 验证：`tests/contracts.test.js`「effectiveK: 四项容量取最小，缺项即 0」；`tests/planner.test.js`「buildPlan: 依赖、模型快照、门与真实分母」。

### 铁律 8 — fail-closed

未知值一律拒绝，不猜默认：

| 输入 | 行为 | 位置 |
| --- | --- | --- |
| 未知 `risk`/`writeMode`/`coupling`/`uncertainty`/`oracle`/`duration`/`shape` | `errors` → G1 不过 → `blocked` | `contracts.normalizeTaskSpec` |
| `units` 非正、`independentUnits > units`、空计划 | 拒绝并逐条说明 | `normalizeTaskSpec` / `buildPlan` |
| `hardDeadline` 已过期 / 不可解析 | 错误 | `normalizeTaskSpec` / `parseDeadline` |
| 无模型目录 | `startCampaign` 直接拒绝（不落 campaign），返回 `{ok:false, errors}` | `engine.startCampaign` |
| 无合格模型 | G1 不过，逐条理由进 `campaign.errors` | `planner.buildPlan` + `catalog.modelEligible` |
| grant 不覆盖 / 已过期 | `campaign.blocked`，不降级放行 | `engine.approve` + `grantCovers` |
| 依赖失败 / 无就绪节点 / 无运行节点（死锁） | `blocked` + `blockedReason` + 账本 `campaign.blocked` | `engine.step` |
| 节点会话无法创建 / 父会话不活跃（subagent） | 抛错并转 `node.failed`，不静默跳过 | `runner.runSessionNode/runSubagentNode` |
| 完成口径不满足 | `blocked` + `missing` | `engine.finalize` + `missionComplete` |

- 验证：`tests/catalog.test.js`「不合格集给出逐条理由（不猜）」；`tests/engine.test.js`「没有模型目录时拒绝启动并说明原因」；`tests/planner.test.js`「没有合格模型时 G1 不过并给出逐条理由」。

### 铁律 9 — 人类注意力

- `policy.attention ∈ {dashboard, digest, decision, p0}`，G2 用白名单校验（非法值 → G2 不过）；`attention === "decision"` 或 `risk ∈ {r2,r3}` 时计划里额外加 audit 节点（依赖 verify）。
- 节点结构化结果 `status = awaiting-human` → 节点 `awaiting-human`、campaign `awaiting-human` 并停（`awaitingReason`），不自动继续、不自动同意。
- `finalize` 时仍有 `pending/running/awaiting-human` 节点 → campaign 停 `awaiting-human`（只写快照，不写终态账本）。
- 面板/工具/命令的暂停、续跑、放行全部是显式动作；`resume` 在 `awaiting-human` 且无 grant 时拒绝。
- 验证：`tests/contracts.test.js`「buildProfile: r3 强制串行 + 人类审批，shared 写需要防护」。

### 铁律 10 — 采用阶梯

- `contracts.assessStageGate({stage, spec, policy})`：`S0/S1` 只允许 `writeMode:"readOnly"`；`r2` 写需 `≥S3`；`r3` 需 `S4` 且有显式 human approver；未知 stage 回退 `S1`。
- 代码**没有**「S2 只允许 partitioned」这类细分：非只读任务只要不是 S0/S1，且风险门满足，S2+ 即可放行（由 risk 门兜底）。本 spec 明确以此为准。
- **当前所有入口固定 `stage:"s1"`**（`command.js`、`tools.js`、`server.normalizeStartRequest` 都硬编码），`engine.startCampaign` 再转大写为 `S1`。因此只读任务可跑；任何 `writeMode≠readOnly` 的任务在 G1 被拦成 `blocked`。这是有意的 fail-closed，不是缺陷。
- S2–S4 的开启方式（配置项或显式授权参数）**尚未实现**，属于后续 spec。
- 验证：`tests/planner.test.js`「r3 强制 serialWorkflow + 人类审批，S1 直接挡住」；`tests/contracts.test.js`「assessStageGate: 写操作按阶段放行，r3 必须 S4」。

## 6. 对外契约

- REST：`docs/specs/contracts/rest-api.md`（前缀 `/plugins/agent-cluster`，11 个方法+路径组合，含 SSE `/api/stream`，三层鉴权 + token）。
- 工具：`docs/specs/contracts/tool-schemas.md`（8 个：`cluster_run/constrain/observe/list/status/control/approve/models`）。
- 状态文件：`docs/specs/contracts/state-files.md`（`state.json` v2 索引 / `campaigns/<id>.json` 快照 / `ledger.jsonl` / `models.json`）。
- 账本事件：`docs/specs/contracts/ledger-events.md`（20 种 kind 与 payload；**无** `gate.*`/`mission.*`）。
- 命令：`/cluster`，子动作 `<目标>|status|list|pause|resume|cancel|approve|event|steer|models`，语法见 `command.js` 的 `input.hint`。

## 7. 验收标准

以 2026-12-13 21:2x 的实测为基线；**代码正在并行修改，测试数与门禁状态会变**，以最后一次 `bash dsh-plugin/scripts/gate.sh --quick` 与 `npm test` 为准。

- [x] 静态检查：`node --check` 覆盖 `lib/*.js`、`web/panel.js`、`scripts/*.js`（gate 第一段）。
- [x] `node scripts/build_client.js --check` → `[build_client] 面板产物与源一致`。
- [x] `node scripts/check_manifest.js` → `manifest 检查通过：dsh-agent-cluster@0.1.0`（插件目录 `README.md` 已存在）。
- [x] `scripts/gate.sh` 的 `node_bin` 引号问题已修复（现为 `"$node_bin"`）。
- [ ] `node --test tests/*.test.js`：21:14 时 5 文件 35 通过；21:22 时 7 文件 55 个中 6 个 `engine-behavior` 用例失败；21:3x 同一命令 32 pass / 23 fail——**同事正并行改 engine/测试，失败数在 10 分钟内 0→6→23 剧烈波动，非文档基线**，需以最终态复跑。
- [x] 真实 DSH 实例端到端：已安装（右栏页签存在）、`~/.dsh/storages/agent-cluster/` 有 16 个 campaign、2 个真实完成（各 1/1 单元、独立验收）、账本链 102 条校验通过。真实路径只跑过 `session` 模式。
- [x] 代码零三方依赖：`lib/` 只 import `node:` 内置模块。

## 8. 边界与残余风险（与代码一致的现存问题）

| 问题 | 影响 | 证据 |
| --- | --- | --- |
| REST 审批过滤用 `state==="requested"`，engine 实际写 `pending`/`grant` | `/api/campaign` 的 `approvals` 恒空，面板待审批区拿不到数据 | `server.js:177` + `engine.js` 审批写入 |
| `campaign.events` 从未赋值 | REST `events` 恒 `[]`，面板事件流为空 | `server.js:178` |
| `normalizeStartRequest` 丢弃 `constraints` | HTTP/面板启动不能带软约束（工具路径可） | `server.js` 启动归一化 |
| `cluster_models.set` 与 `/cluster models` 写覆盖表形状错误 | `models.json` 会被写成空表；实测状态目录至今无该文件 | `tools.js` / `command.js` 调 `saveModelOverrides` |
| `renderCampaign` 把 `gates` 对象当数组 | 工具文本摘要不显示 G0–G2 | `tools.js:33-34` |
| `command.js` 用 `node.model.id`、`m.key` | `/cluster status` 模型列、`/cluster models` 列表显示 undefined | `command.js:17`、`command.js` 模型列表 |
| 无重启 reconcile | 进程重启后 `running` 的 campaign 永久停留（实测 3 个） | 引擎无启动恢复逻辑 |
| 无过期清理 | `campaigns/` 与账本只增不减；`removeCampaign` 未被调用 | `ledger.js` 有方法、引擎不调用 |
| 运行期无 fencing token / ActionKey | 共享写只有 `concurrency=1` 的保护 | 见铁律 6 |
| 审批不校验调用者身份 | agent 可经 `cluster_approve` 自审批 | 靠部署约束 |
| 节点级 `awaiting-human` 无恢复入口 | 只能整 campaign 处理 | 无节点级 approve |
| 面板无启动入口、无 gate 呈现 | 起任务必须回会话；门失败只能看摘要/账本 | `web/panel.js` 只有 3 视图 |
| `subagent` 节点模式未实测 | 只有回退逻辑与单测，真实实例全 session | `runner.execute` 回退分支 |
| S3/S4 未演练 | 阶梯门只被 S1 验证过 | 所有入口硬编码 S1 |
| `maxActiveSessions`、`nodeTimeoutMs` 声明未使用 | 配置项误导 | `index.js` DEFAULT_CONFIG |

回退方式：插件整体卸载（`plugin_manager`）；运行期状态删 `~/.dsh/storages/agent-cluster/` 即可；仓库内回退是删改动文件。`state.json` 有 v1→v2 迁移逻辑（读到 v1 会把内联 `nodes` 拆成 per-campaign 文件并写回索引）。

## 9. 未实现与后续 spec 建议

1. S2–S4 放行开关：让 `stage` 可由受信配置/人类参数显式指定，并保留 `assessStageGate` 判定。
2. 共享写的 `owner + fencingToken + ActionKey` 运行期实现（写前校验 token 单调、动作幂等）。
3. 节点级人工处理：`node.awaiting-human` 的继续/放弃入口。
4. 重启 reconcile：启动时把 `running` 且无活动驱动环的 campaign 标 `blocked`（或续跑），避免僵尸状态。
5. 状态清理：`removeCampaign` 接线 + 账本轮转/归档策略。
6. 修复第 8 节的 REST/工具/命令层契约不一致（审批过滤、events、constraints、models 覆盖表、gates 渲染）。
7. `subagent` 节点模式的真实链路与回退验证。
8. `maxActiveSessions`、`nodeTimeoutMs` 接线或删除。

## 10. 决策记录

- 拆解交给模型一次，但计划生成与所有判定在代码里做（确定性可复算），不用「让 agent 自己决定拓扑」。
- 验收独立用「会话 id + 模型族」双重判据，族不足时降级但留痕，不静默通过。
- 审批用「请求 + Grant 全字段绑定」而不是简单布尔，防止批准后被替换计划。
- 账本用 JSONL + 逐条 hash 链，不用外部数据库：零依赖、可 diff、可人工核对。
- 状态拆成「索引 + per-campaign 快照」（`state.json` v2 + `campaigns/<id>.json`）：编辑/详情不重写整库，列表只读索引。
- 面板用原生 DOM 而非框架，且不做启动入口：满足零依赖红线，把「启动」留在有人类意图的会话里。
- 所有入口固定 `S1`：先保证线上行为只读，写能力等审批与 fencing 机制齐备后再开。

- 集成/验收/审计节点改由 lead 表态（W37）：不显式要就不生成；`plan.verify=false` 记 `verification.mode="lead-self"`（监工自行验收的简化口径），不表态则任务停在「待验收」；插件只做校验与收口判定，不再替 lead 固定加节点。
