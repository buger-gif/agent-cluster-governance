# 0045 — 原生项目工作台与简单任务流

- 状态：**active — 唯一终局规格（合并历史过渡规格的现行条款）；尚未完成最终人类验收，不宣称生产可用**
- 负责人：集群治理项目负责人
- 合并来源：角色能力白名单与分层价值观上下文、负责人工具面与第 0 批加固等历史条款（均已并入本文件；历史规格未随公开快照导出；现行以本文件与 `docs/specs/contracts/` 为准）。
- 取代：0001/0013 及 v1/v3 工具与运行时契约（均已归档；开源不导出历史契约）。
- 现行关联契约：[tool-schemas-v4.md](../contracts/tool-schemas-v4.md)、[state-files.md](../contracts/state-files.md)、[ledger-events.md](../contracts/ledger-events.md)。
- 发布/复验流水不写入本规格；本规格只保留现行条款与验收口径。

- 关联代码：`dsh-plugin/lib/{tools,engine,work-queue,work-projection,persistent-teams,native-sessions,public-surface,node-surface,project-owner-goal-surface}.js`、`dsh-plugin/web/*`、`dsh-plugin/skill/*`
- 取代：0041–0043 的旧 campaign/工具/组织页/固定 Leader/报告入口及本文件此前所有过渡性复杂设计。保留工作区隔离、证据、独立复核、共享写单写者、真人红线和账本。

## 1. 最终目标

做一个薄、原生、低打扰的项目工作台：

- 人类只交代目标和少数关键边界，只看自己点名的结果与漏斗。
- 项目负责人 是项目第一责任人，自主规划、组队、调度、纠偏和收口。
- Agent 只学少量工具和当前工作，不学插件内部实现。
- 所有独立 session 都在 DSH 原生侧边栏可见，所有小交付由 AI 独立复核。
- 删除旧公开面、过渡约束、重复提示和历史死代码。

## 2. 公开模型只有四个

| 概念 | 含义 |
| --- | --- |
| 项目 | 一个工作区及其持续目标、负责人、北极星指标和漏斗 |
| 工作 | 一个有界交付；底层可复用现有 campaign/unit/assignment |
| 负责人 | 项目负责人、团队 Leader、一次性 worker、verifier、reduce、supervisor |
| 证据 | 文件、hash、命令、独立复核、报告与账本指针 |

内部实现细节不进入 Agent 日常词表。快查直接由当前 session 完成，不建工作卡。

## 3. 工具只保留五个

### `cluster_task`

| action | 谁用 | 最小输入与用途 |
| --- | --- | --- |
| `plan` | 项目负责人 | `goal/doneWhen/boundary/teamId`：把复杂规划交给项目内团队 |
| `start` | 项目负责人 | `goal/doneWhen/boundary` 或 `planId`；可选 `teamId/items/schedule/gates/workspaceId` |
| `list` | 项目负责人、常驻 Leader、受管 lead 节点、reduce、supervisor、auditor | 看当前工作区或本队工作 |
| `view` | 项目负责人、常驻 Leader、受管 lead 节点、reduce、supervisor、auditor | 看一个任务、claim、证据和下一动作 |
| `next` | 常驻 Leader | 可选 `taskId/itemId`：领取下一项合格工作 |
| `complete` | 常驻 Leader | `claimId/result/evidence`：`delivered|blocked|released` |
| `report` | 项目负责人、常驻 Leader、受管 lead 节点、reduce、supervisor、auditor | 进展、异常、复核结论、项目指标或项目 northStars（兼容旧 northStar 单值）/漏斗 |
| `stop` | 项目负责人；常驻 Leader 仅本人 claim | `taskId/claimId + reason`，保留断点 |
| `resume` | 项目负责人 | `taskId`（可选附 `reason` 说明，当前只读取 `taskId`）：恢复本工作区 paused 或非审批类 blocked 任务（真人审批关口不可绕过） |

规则：

- 无 `items/schedule` 是单件，有 `items` 是批次，有 `schedule` 是值守，有 `gates` 才等真人关口。
- 简单批次直接给 `items`；复杂异构工作才需要 `plan → start(planId)`。
- `workspaceId` 只用于第 6 节的特殊临时会话；默认禁止跨区。
- ActionKey、revision、lease、inputHash、outputDir 都由插件内部生成，Agent 不填。
- `view` 只附带当前会话工作区最多三项项目指标：工作区已确定时按 path/workspaceId 已知别名严格归属，当前区无指标不回退其他区，缺 workspaceId 的旧指标不展示；先过滤再截上限，各可 view 角色一致。
- `report(metric)` 写入先按 path/workspaceId 已知别名解析工作区，再校验调用者确是该区在岗 primary 项目负责人；无匹配或多匹配均拒绝且不写盘，不取名册第一条兜底。
- 团队汇报仅招聘该团队的 sponsor 项目负责人会话可读；`list/view` 的 `teamId` 过滤不扩大该范围。

### 其他三个

- `cluster_team`：仅 项目负责人，`hire/list/resize/fire`。
- `cluster_peers`：受限目录与本人收件。
- `cluster_peer_send`：受限协作；跨区只用于 项目负责人↔项目负责人。

旧 `cluster_*`、`/cluster`、独立团队报告工具、拓扑/预设/模型/名册工具全部退出并删除。

## 4. 工作流与领取

### 4.1 状态

```text
open → running → delivered → verified
                    └→ blocked / released / stopped
```

- `complete(delivered)` 后自动由不同执行实体独立复核，通过为 `verified`。
- 小而内聚的工作项以 `verified` 收口并解锁下游，不进入人类验收链。
- `accepted` 只用于项目/阶段最终结果或明确真人关口，不是工作项默认状态。
- `verified`、QA PASS 与真人 `accepted` 分开留证。

### 4.2 简单 WorkPlan

复杂任务才由规划团队交付：

```jsonc
{
  "planId": "内部生成",
  "goal": "项目结果",
  "doneWhen": "如何核对",
  "items": [{
    "id": "稳定 id",
    "goal": "本项结果",
    "doneWhen": "本项验收",
    "owner": "teamId 或 any",
    "kind": "map（缺省）|reduce|supervise",
    "dependsOn": ["前置 item id"],
    "boundary": {
      "writeScope": [],
      "workerLimit": 0,
      "maxTokens": null,
      "deadlineAt": null
    }
  }]
}
```

只保留这些规则：

- `owner=teamId`：只有该队可执行；`owner=any`：合格团队可自助领取。
- `kind` 缺省 map；reduce 只做汇总；supervise 只读监督，不计生产与验收。
- verify 由插件自动产生，不写进 WorkPlan。
- 依赖项 `verified` 后下游才解锁；reduce 可以只依赖一个子集，因此无需等整批。
- 数组顺序就是默认领取顺序；`next(itemId)` 可显式选择。
- `deadlineAt` 到期后 `next` 返回 `WINDOW_CLOSED`，不靠消息阻止领取。
- inputHash/outputDir/lease/attempt 由插件内部生成和持久化。

不再使用 `readyWhen/eligibleTeamIds/priority/leaseMs/contextManifest/capabilityHash` 等过渡字段。

## 5. 团队与 Leader

- 每项目默认并行度限额为 **5 个 active/draining 常驻团队**（每队 1 个独立 Leader 会话）；默认第 6 个拒绝。人类可在项目工作台按项目调高或调低该限额（`project-parallelism.json` 按稳定 workspaceId 保存；调低不终止既有团队/在飞工作，draining 仍计数，retired 不占名额；限额达到/超过时只拒绝新增）。配置损坏 fail-closed：停止新增并在面板标只读，不静默回默认。
- 限额只约束新增常驻团队，项目之间隔离；Session 内 DSH 原生 subagent、临时会话不占这个额度，其并发由 DSH 原生容量控制。
- 并发实现边界：单 engine 实例内同一 workspace 的 `teamHire` 准入与 `setProjectParallelism` 串行；不同 workspace 的 `teamHire` 不互阻，但 setter 因共享 `project-parallelism.json` 整表文件锁会跨 workspace 短暂串行（必要）。锁只覆盖 `teamHire`/`setProjectParallelism`，`teamAssign`/`teamFire`/`teamResize` 未并入（残留风险）；不跨进程/多实例，无超时。
- 原生工作区解析：真实 DSH `WorkspaceEntity` 自带 enumerable `record`（无 `id`）且带 `id`/`path` getter。解析须优先直接 `id` 与绝对 `path`，仅在直接形状无效时才解包 `workspace`/`record`；随后 `resolveByPath` 优先、`list` 精确匹配兜底，仍失败则 fail-closed。回归见 `dsh-plugin/tests/engine-persistent-team-hire.test.js` 的原生实体形状用例。
- 每队 `maxWorkers` 与本轮 `workerLimit` 的**结构安全上限为 64**；`maxWorkers` 不含 Leader，`workerLimit:0` 表示本轮 Leader 自己执行。64 是结构上限，不是并行配额；实际并行仍受 DSH 原生容量、权限与证据约束。
- 同构连续任务保留 Leader session，复用方法与上下文；任务族变化、漂移、违规、持续失败或长期无事时才轮换。
- 项目负责人 可在上限内自主 `hire/resize/fire`，记录理由和证据；resize 不打断在飞，fire 在飞时 draining 后退役。
- 超限旧项目由 项目负责人 规划合并、交接和撤岗，不自动杀任务或删会话。
- 责任与账本持续，session 可恢复和替换；新 项目负责人/Leader 从项目卡、WorkPlan、claim 与证据接续。
- **交办终局（现行实现；未最终人类验收）**：常驻 Leader 的最终交付走 `cluster_task action=report` 的 `kind=completed`，正文须给出结果摘要并附至少一条非空 `evidence` 引用/指针；这只是最低语法门槛，插件不核验路径存在或内容可读，也不称已核对/可回读。未完成项与残留须据实说明。插件在报告所在回合格正常结束、成员收口后回读当前交办的最新合格 completed 报告；缺合格报告不得 `completed`，落 `failed/final_report_missing`。报告不等于关闭或验收：收到报告而尚未收口时交办保持 `running`，工作台显示「已报待收口」；报告所在回合未正常结束仍按等待超时失败，报告本身不能代替回合结束。已收合格报告且该回合格正常结束后，仅纯 Leader 的后续待输入/空闲回合（`lead_pending_input`/`lead_turn_running`）不拖延收口；确有成员仍在运行（`members_running`）才继续有界追等。
- **等待有界（现行实现；未最终人类验收）**：首次等待默认上限 60 分钟；追等总时限只在第一轮设置一次，默认上限 10 分钟并受初始总等待剩余约束，后续轮次不刷新；最多 8 轮只是轮次上限，不是 8 倍时限。追等自身总预算先到期记 `follow_up_wait_timeout`；被总等待剩余截短、到点由总等待到期记 `watch_timeout`；轮次耗尽记 `turn_follow_up_limit`。两项时长由插件配置项调整；超时或轮次耗尽按 failed 收口并保留原因，不无限保持 `running`。
- **终态回执（现行实现；未最终人类验收）**：每次交办进入终态，插件自动生成并持久化终态回执，经既有 sponsor 通道投递；只有观测到送达才记 `delivered`，失败有界重试，无 sponsor 或停机闸门命中时记 `suppressed`。至少一次、非 exactly-once；回执只是收口通知，不是验收或人类授权。旧终态不回填；重启时仍 `running` 的交办按 `failed/runtime_restarted` 收口并补投回执。`prompt_failed` 同样先落盘终态，持久化成功后才记事件、清理运行周期或 finalize 退役 runtime，最后投递回执。
- **角色先读、不包揽与价值观/红线自动注入（现行）**：项目负责人开始项目/任务管理前加载配套的 `agent-cluster` skill；常驻 Leader 与非 Owner 角色没有 `skill` 工具，按插件注入的手册、交办提示与任务书给出的规则文本/工作区规则文件路径推进（规则文件路径由项目负责人下发）；负责人负责目标、边界、拆解、交办、复核、收口，不绕过团队自己埋头执行，也不替代团队完成可交办工作（对话、负责人职责、一步轻量动作、无语义小修和安全/授权不清时的停问可直接处理；需独立交付或复核的执行工作、生产/不可逆变更一律拆解派工；对外 IM 单条例外限本轮明确授权且收件方与内容确定的一条，单条授权不产生额外联系权，对本人通知按第 9 条；已明确收件方和内容的批量发送仍按执行工作派工、不再重复请示、不得扩群或改文）；Leader 接办后按手册组织 worker、复核与收口，不绕过团队自己埋头执行，也不亲自包揽可交办执行的工作。价值观按角色由插件以 core 短句注入 prompt.context，常驻红线以两行短块同时注入；Owner 另经 role-surface 注入管理基线（order 230），含生产/不可逆变更任务书的写清风险、回滚/止损、负责人、ETA/恢复条件，并写明可问但提问不停止其他工作、只挂起依赖分支、其余继续、不轮询等待；问答与沉默不等于签字，high_risk/project_final/不可逆仍须用户本轮明示；口头临时放宽只作用当前任务/工作段，能落到既有 boundary 就落，不推成长期、不写长期规则，旧口径不累加，不绕过已配置的独立复核，红线不豁免；派工任务书只写任务/输入/doneWhen/写域/证据格式/停止边界，不手抄价值观或红线；已发出的提示词、历史证据与账本不追改。

## 6. 工作区与特殊临时会话

默认全部锁定在调用者本地工作区：

- 创建时直接传同一个 workspaceId/cwd 与权限 preset；传错才拒绝。
- 团队、worker、verifier、reduce、auditor、supervisor 继承该工作区。
- 语义标题只是显示增强，rename/回读失败不阻断本地执行。
- 不为每次 prompt/next/retry 重复做标题与归属门。
- 普通任务及自动复核沿用宿主为当前会话/工作区显式选择的可用模型；需要插件自动选型时才使用人工 tier 或平台能力声明，不设全局 tier 门槛，不按模型名推断能力。

跨区只有两种：

1. 目标区已有 项目负责人：两边 项目负责人 用 `cluster_peer_send` 沟通，由目标 项目负责人 在本地创建和管理工作。
2. 目标区确无 项目负责人 且确需当地完成：项目负责人 可显式 `workspaceId` 创建特殊临时会话，带 `objective/reason/writeScope/expiresAt/sponsor`。默认只读、限时、单次、到期停止，不占常驻团队名额、不写 primary、结果回传来源 项目负责人，也显示在目标区侧边栏；结果/到期回传优先 `engine.steerSession`，缺失时才回退宿主 `sessionController.prompt(queue)`，两通道均按真实接受回执判定（`ok:false`/`accepted:false` 视为未送达、不记完成，下轮 tick 重试），来源负责人停机时插件来源通知一律抑制，回退通道不得绕过。

## 7. 上下文与工具裁剪

### 四层上下文

| 层 | 只放什么 |
| --- | --- |
| 共同短规则 | 真实、授权、证据、独立复核、人类注意力、写边界 |
| 当前角色卡 | 输入、循环、交付、停止、升级、下一动作 |
| 当前项目/任务族 | northStars（1–5 项，兼容旧 northStar）、WorkPlan、指标/漏斗、按需项目 skill |
| 当前 claim 与 attempt 增量 | goal、doneWhen、boundary、依赖、当前证据、失败/纠偏 |

完整报告、账本、会话原文、DAG、容量和模型只在主动 view 时读取。next/retry 不注入全 WorkPlan、他队 claim/outputDir/evidence 或旧聊天。同构任务保留 Leader 和稳定任务包以复用缓存。

### 角色工具面

| 角色 | 插件动作 | 原生能力与禁止项 |
| --- | --- | --- |
| 项目负责人 | plan/start/list/view/report/stop、team、peers | 项目文档维护、schedule、项目负责人 通信；不默认亲自大执行 |
| Leader | list/view/next/complete/report/stop、peers | 仅本队/本人 claim；当前 claim 的一次性 worker 不超过 `maxWorkers`（结构上限 64） |
| worker | 无管理动作 | 仅当前单元只读与显式 writeScope；无 subagent/消息/schedule |
| verifier | 不持 `cluster_task` | 只读复核并交最终回复唯一一个 `json` 结论块；不写、不生产、不自签 |
| reduce | list/view/next/complete/report | 只读输入，只写新 reduce 输出 |
| supervisor | list/view/report/peer_send | 只读，异常才升级；不生产、不代验收、不陪聊 |
| auditor | list/view/report | 账本只读，不写、不代签 |

裁剪分四层：

1. 注册面只保留五个工具（含项目负责人理解人类意图后调用的人工动作工具 `cluster_user_action`）。
2. 角色可见面用 `tools.restrict`，agent 自有工具用 `tools.guard` 补充，schema 只列可用 action。
3. 每次调用校验真实 `exec.agent`、workspace、team、claim、attempt、状态与权限。
4. 宿主权限、realpath/writeScope、worker 上限、预算、共享写单写者真实执行。

用一份简短 `ROLE_RULES` 描述上述角色动作，供 schema、guard 和测试共用；不再引入复杂能力清单和 context manifest。裁剪入口、guard 或创建参数错误才 fail-closed。

## 8. 项目负责人 主动经营与人类注意力

项目负责人 默认循环：

```text
观察项目事实 → 必要时委托规划 → 组队/工作池 → 持续领取
→ 独立复核与监督 → 纠偏/扩缩 → 汇总结果并沉淀方法
```

- 项目负责人 不逐项问人类，不亲自做最大执行者，不让全队等最慢项。
- 人类只看自己点名的 northStars（1–5 项）、最多三项关键指标和一条漏斗。
- 项目卡 northStars/漏斗由本项目在岗 primary 项目负责人用 `cluster_task action=report` 的 `northStars`（兼容旧 `northStar` 单值别名）/`funnel` 维护：上岗、接手或目标/范围/阶段变化时，以项目目标与交接事实为依据定义或更新，不猜不编造；无既有种子可首报创建，已有时仅局部合并本次提供字段并保留已有指标与其余种子字段，成功回执给出当前值供核对。`northStars` 为 1–5 项（6 项以上或空数组拒绝），整组替换；旧 `northStar` 写入在已有 2–5 项时拒绝；`outcomeMetrics` 不自动升格，仍最多 3 项；读取投影可派生 `northStar` 首项给旧读端，不落盘。其他角色与常驻 Leader 不写；无 primary、跨区、非 primary 或多身份/多卡片歧义拒绝且不保存。
- 项目指标由同一在岗 primary 写入；`view` 只读当前工作区最多三项，写侧按同一工作区别名严格校验。写侧同时带 `workspaceId` 与 `workspacePath` 时，两个锚点必须分别解析到同一 canonical 工作区；任一未知/歧义、两锚点不一致或解析后仍冲突，一律 409/422 拒绝且不落盘，不用别名连通分量并集桥接；单个锚点保留合法别名解析。`complete` 的证据要求按结果区分：`delivered` 必带 evidence，`blocked` 必须给非空 summary，`released` 不需 evidence 但保留回执/原因。
- 示例：样本验证数，以及候选 → probe_request → probe_outcome → confirmed 的各层数量。
- 工作、团队、报告、证据列表默认收起；无 decision/P0 时零主动推送、零逐项验收、零团队聊天转发。
- 常规进展、开工/派活/排队/预算提示发给 AI 项目负责人或留在 digest/inbox，不由 AI 项目负责人主动逐条转述给人类；人类可在会话中询问或按需查看。只有 P0、待决策、硬阻断、明确真人关口或用户明确要求才即时提醒人类；不改现有通知路由，不新增插件级人类直发通道。项目负责人可在项目开始时询问用户希望从哪里接收即时提醒；用户本人在当前会话中明确要求将某类通知通过指定 IM 渠道发给其本人的，可由项目负责人按该指示及范围直接发送，仅限用户本人、单向提醒、不接回复、不构成审批/验收，无需每次重问；未指定或发送失败回主会话/工作台，不猜目标、不发群或他人；不新增 tool/action/存储/开关。
- 负责人名册撤销/更任可从会话完成：`cluster_user_action` 提供 `revoke_project_owner`（释放当前负责人在岗工作区名册身份，缺省本人；primary 可清退本区 temp，temp 不能撤销 primary，不能跨区）与 `rebind_supervisor`（把非终态任务换绑给该任务工作区当前在岗 primary；缺省当前会话）。两者仍只由当前回合宿主真实用户消息授权并留人工动作审计；面板与 HTTP 入口保留。撤销不删除会话/任务/工作区也不自动转移任务绑定；新负责人按现行流程认领 primary 后可在会话中逐单换绑。
- 项目/阶段结束最多呈现一屏：目标是否达成、关键结果、证据链接、残留风险、下一动作。
- 例行 schedule/followup 不 abort；同类提醒去重并先读实时状态。真实安全红线或真人叫停才 cancel。
- 普通配置或执行错误只记 blocked、可操作的下一动作与证据，同类去重，不生成 P0 或自动唤醒链；明确真人 gates、最终结果与真实安全红线才升级。

## 9. 原生场景

| 场景 | 做法 |
| --- | --- |
| 快查 | 当前 session 直接完成，不建工作卡 |
| 单件 | `start`，一个 owner，AI 独立复核 |
| map-reduce | 简单 `items` 或复杂 `plan`；完成即复核并流入已解锁 reduce |
| 顺序依赖 | `dependsOn`，上游 verified 才解锁；无依赖继续并行 |
| 强依赖/共享写 | 单主责、单写者，受影响范围串行 |
| 长跑值守 | `start(schedule)`，持久项目与账本，新事件才唤醒，无事件零模型等待 |
| 独立监督 | 原生 supervisor session，只读观察在飞工作与证据增量 |
| 高风险/不可逆 | 顺序执行 + 明确真人 gates |
| 分类不明 | 单主责只读核查后再规划 |

## 7.1 角色工具面与价值观上下文（已并入本文件）

- 角色动作集唯一权威：`lib/role-rules.js` 的 `ROLE_RULES`；工具白名单与窄 schema 由 `lib/role-tool-profile.js` + `lib/role-surface.js` 实施，公开契约为 `tool-schemas-v4.md`。
- 项目负责人：`cluster_task`（窄 schema：`plan/start/list/view/report/stop/resume`）、`cluster_team`、`cluster_user_action`、`cluster_peers`、`cluster_peer_send`，以及原生干活/协作工具（基础读写检索、`subagent`、`subagent_fork`、`plugin_manager`（仅本插件 set/list）、`schedule_*`、`skill`、`job_*`、`todo_write`、`read_image`、`list_agents`、`send_message`（限本人子代理树）、`session_send/list`、`workspace_list`、`present`、`web_fetch/search`）；以 `role-tool-profile.js` 为唯一权威。
- 常驻 Leader：窄 `cluster_task`（`list/view/next/complete/report/stop`）、`subagent`、`send_message`（限本队成员）、`list_agents`、`cluster_peers`、`cluster_peer_send`、只读/基础干活工具。
- 一次性受管 lead 节点：窄 `cluster_task`（`list/view/report`，不领池/交割/stop 任务）、`subagent`、`send_message`（限本队成员）、`list_agents`、`cluster_peers`、`cluster_peer_send`。
- worker/verifier 按只读/写域面与沙箱限制。
- reduce：`list/view/report`（只读输入并交整合证据/汇报，不领池/交割）；supervisor/auditor 按只读/报告面裁剪。
- 工具面通过 `tools.restrict({ allow })` + 继承层 + own 窄 `cluster_task` 实现；`guard` 只做目标级兜底；回读已不可见的工具不在 prompt 中解释「已禁用」。
- 价值观按角色由 `lib/values-core.js` 的 `VALUES_FOR_ROLE` 选条并以各条 core 短句注入 `prompt.context`（projectOwner 5 条 ≤230 字、leader 5 条 ≤200 字、planner 4 条 ≤200 字、worker 3 条 ≤140 字、verifier 2 条 ≤140 字、reduce/supervisor 3 条/auditor 2 条各 ≤140 字；所有角色含 facts+integrity；campaignLead 同 leader、规划态同 planner；原生工作子代理走 worker，独立 verifier 仍走 verifier）；不注入完整解释/可观察行为/反例长卡，派工与成员 prompt 不手抄价值观。常驻红线由 `standingRulesPromptBlock()` 生成两行短块，经同一 `prompt.context` 到达项目负责人、常驻/受管 Leader、campaign 节点/执行体与原生工作子代理；Owner 另经同一 `role-surface` 安装管理基线（order 230，`PROJECT_OWNER_MANAGEMENT_BASELINE_TEXT` 单一来源，含生产/不可逆变更任务书的写清风险、回滚/止损、负责人、ETA/恢复条件、可问但提问不停止其他工作、只挂依赖分支/其余继续/不轮询等待），不重复价值观/红线/工具面；`nodePrompt` 不拼红线与价值观；跨区临时会话、ordinary 与 preOwner 不注入。红线和价值观都不是技术拦截，不宣称代码层阻断。
- 手册全文不再自动拼进节点 prompt；节点/成员只带短角色责任与最终接受边界（不自行验收、不代签、最终接受归真人或明确关口），常驻 Leader 交办与成员身份同步成员核验边界；唯一保留项目内价值观页（`/api/values`，查看/编辑/自检），旧重复价值观页与标签删除；项目领域规则归项目自己的 `AGENTS.md`/skill。

## 8.1 项目负责人工具面与第 0 批加固（已并入本文件）

- Owner 工具面恢复：`skill`、`job_output/job_kill/job_list`、`todo_write`、`read_image`、`list_agents`、受控 `send_message`（仅本人子代理树目标）等，以 `role-tool-profile.js` + `role-surface.js` 为准；早先被裁掉的原生工具由受控恢复替代旧无保护放行。
- Owner 原生子代理（工作/核查）统一为 `workspace-write` 沙箱 + 保留会话默认 approval 策略（不再强制 `read-only`/`approval=never`）；只读取证子代理若显式只读则按其自身角色沙箱与工具面约束；调用期 guard 继续防止工具面泄漏。
- 团队 `model` 可选入参（`provider/model`）落团队/交办元数据；`view` 支持只传 `teamId` 看团队紧凑摘要与分页汇报；`list` 支持 `status`（单值/逗号分隔）；`cluster_team list` 默认只列 active/draining 紧凑摘要，`status/teamId` 可查历史；`cluster_peer_send` 正文上限 4000 字、默认唤醒；peer 目录按 canonical workspace 归一；`abandonPendingMembers`（仅 `kind=completed`）用于显式放弃残留成员分片。
- 证据 provenance 对越界但可读的相对路径改记 `warnings`（不阻断终态）；跨 attempt/伪造/hash 不匹配仍硬阻断；`blocked` 不触发 owner 催办；`p0.unacked` 不向 AI Owner 会话投递；根 `session/event` 总线订阅（`ctx.root`）承载 owner 提醒；普通单件 `start` 可显式 `boundary.permission=readonly|workspace|full`（默认不变，batch/team/watch 不支持）。
- 角色先读、不包揽、复核独立、`verified` ≠ `accepted`、报告/回执/收口门槛与旧账本兼容要求不因精简降低；细节以 `tool-schemas-v4.md` 与代码现行行为为准。

## 10. 清理与实施要求

- 删除旧公开工具、命令、组织页、重复报告/名册/资源/模型页面、旧审批教学、无引用 helper 和只保护旧行为的测试；**价值观只保留唯一项目内价值观页，旧重复价值观页/页签仍删**。
- 首屏不保留旧组织抬头、常驻待决策/资源页签，也不保留模型、手册、容量、实例诊断入口；**项目工作台首屏保留明显的价值观入口**（查看六条价值观、编辑与自检），进入唯一项目内价值观页并可返回工作台；真实人类关口只在有事项时出现。
- 删除过渡实现：重复原生标题硬门、readyWhen/eligibleTeamIds/priority/leaseMs/contextManifest/capabilityHash、Agent 自填 ActionKey/revision、重复计划复核层。
- 默认 SKILL、角色手册、工具 description、任务 prompt、nextAction 只写当前真实能力；旧固定 Leader、Leader 禁用 cluster_task、旧 campaign/拓扑/审批话术全部清除。
- 主链仍复用的内部实现合并为语义清晰模块；旧证据和账本保留可读。
- 发布/更新已装插件前必须完成真实渲染/注入检查、全量门禁、独立只读审阅、隔离真实 UI/队列/重载验收。

## 11. 终局验收：F1–F12（取代悬空 G1–G8）

| ID | 验收项 | 通过判据与证据 |
| --- | --- | --- |
| **F1** | 五工具与 schema 单一真值 | 只注册 `cluster_task` / `cluster_team` / `cluster_user_action` / `cluster_peers` / `cluster_peer_send`；`cluster_user_action` 仅项目负责人可见、按当前回合真人消息授权并留痕；schema `action.enum` 由 `TASK_ACTIONS` 生成且含 `resume`；窄 `cluster_task` schema ≤6,500 字符；无旧公开工具与 `/cluster` 旧入口残留 |
| **F2** | 角色画像与提示词一致 | 逐角色（Owner/Leader/worker/verifier/reduce/supervisor/auditor）在真实会话捕获 tool list 与 prompt：工具白名单与 `role-tool-profile.js` 一致；无旧 campaign/7 拓扑/价值观手抄话术；无他队数据；文档契约 v4 与代码一致 |
| **F3** | 核心任务流端到端 | 隔离真实 DSH 实例跑通：简单 `start`（单 owner + 独立 AI 复核）、`plan → start(planId)`、map→reduce、异构 owner + `dependsOn` 顺序解锁、`supervise`；每项有真实文件/hash/复核结论 |
| **F4** | 队列原子性、幂等与越权拒绝 | 并发 `next` 不超领；重复 `next`/`complete` 幂等；过期 claim、越权 action、跨工作区写、内部参数自填均被拒；ActionKey/revision/lease 由内部正确生成 |
| **F5** | 团队与容量限额 | 默认第 6 队拒绝、自定义 +1 放行、worker >64 拒绝；调低限额不杀既有团队/在飞（`draining`→退役）；DSH 原生 subagent 不占项目团队限额 |
| **F6** | 独立复核与真人关口/威胁模型 | 100 个小项由不同执行实体 verified 收口、产生 **0 个**人类验收请求；高风险/不可逆 gate 正确停在真人关口；README/SECURITY 已写入「全机能力 Agent 可绕过本机管控」威胁模型说明 |
| **F7** | 时限、热重载与重启恢复 | deadline 后 `next` 返回 `WINDOW_CLOSED`；普通提醒不打断在飞工具；热重载不重复领取、旧 watcher 不覆盖新 attempt；重启时仍 `running` 的交办有界收口并留 `runtime_restarted` 证据 |
| **F8** | 交办报告门槛与终态回执 | `kind=completed` 必带非空 evidence 引用（无则 `failed/final_report_missing`）；「已报待收口」与「报告等待」可区分；终态自动生成回执且 `delivered/failed/suppressed` 可查；追等总预算只设一次不刷新 |
| **F9** | 原生会话与工作区隔离 | 所有独立 session 在 DSH 原生侧边栏按项目/任务可找到并可点开；标题服务失败不影响执行；临时会话字段完整且到期停止；workspaceId/path 解析 fail-closed |
| **F10** | 薄工作台 UI 真机人类视角走查 | 在隔离实例逐页截图人工走查：首屏只有工作台与明显价值观入口；无旧组织抬头/旧组织页/资源容量/模型/手册/常驻决策 tab；窄屏与宽屏布局正常；0 前端 console 报错；已删旧视图无残留入口与死代码 |
| **F11** | 双 Node 全量门禁、复杂度棘轮与 CI | Node `22.23.x` 与 `24.22.x` 各连续 2 次全量 `gate.sh --quick` exit 0（0 fail / 0 cancelled）；复杂度检查通过（新函数 CC≤25、存量不超 baseline）；`build_client.js --check` 通过；死链 0；CI 绿 |
| **F12** | 发布包闭环与最终人类签收 | tarball 含 `LICENSE`、MIT README、当前版本 CHANGELOG，不含清理/探针/bench 脚本；干净临时环境按 README 唯一安装路径装通并打开面板冒烟；独立只读复审 PASS（无 P0/P1）；**人类委托人亲自验收签字**（agent 不代签，人类不回复不视为同意） |

- 局部切片、单测绿、`delivered`、`verified` 或 `applied` 均不代表终局完成；**F1–F12 全部证据齐全 + 人类委托人亲自签收 = 最终版**，少一条都不叫最终版。
- 每条证据须可回读（命令输出/测试文件、隔离实例截图或会话 ID、账本指针、报告链接），并归档在对应发布记录/验收报告中。
