# MapReduce 标准（按需参考）

> 非默认参考：按需阅读，不随 SKILL 自动注入；不写版本号、日期或内部仓库路径。适用于多应用/多分片同构任务。

## 0. 通用性契约（跨任务构型）
- **构型矩阵**：`single`（单点/少量验收）、`batch(items)`（同构多片，原子领片，MapReduce 首选）、`teamId+workerLimit`（已有明确预分片、负责人逐片指定给固定团队；无工作池/原子领片，多队同构多片不推荐）、`watch`（周期值守/触发检查）、`gates`（真人关口）、`plan`（先规划再启用）。多片同构统一用 batch(items)；single 不走 Map 池；watch 只负责触发；gates/plan 不替代既定规则。
- **通用层只保证结构不变量**：唯一片清单与原子领片、每片归属唯一、只写本片输出、完成后回执与证据、reduce 只读终态、幂等/快照/隔离、单一写者、状态可回读、指标经 report。这些不依赖具体领域。
- **项目 skill 负责领域适配器**：片粒度、输出 schema、硬门清单/阈值、指标定义、reduce 脚本/合并路径、产物命名与验收口径；项目 skill 可扩充但不得削掉上述结构不变量；放宽硬门必须用户授权。
- **不同构型怎么套用**：single 不需要 Map 池，仍需证据/report/验收；teamId 只用于固定预分片直写，沿用写边界/终态 reduce 规则但不承诺防重复领取（无原子领片）；batch 是原子领取实现；watch 只负责按节奏触发检查/补派/reduce；gated/plan 是额外闸门，不替代 Map/Reduce 规则。
- **不写死领域名**：app/模块/文件等仅为示例，任何"片"按项目定义；项目特有路径/清单/阈值只留在项目 skill，不写进通用 SKILL。

## 1. 何时用哪种构型
- **single**：单个接口在线验证、少量单点验收、探索性小活；不要用它逐项堆叠几十个同构任务。
- **batch(items)（多片同构首选）**：分片清单稳定、需要并行且不想重复领取；由常驻团队 Leader 用 `next` 原子领片。
- **teamId+workerLimit**：仅用于已有明确预分片、由负责人逐片指定给固定团队的场景；该构型没有工作池/`next` 原子领片，多队同构多片请改用 batch(items)，并由负责人预切片防重复；定时 reduce 仍按同一规则。
- **watch**：周期性值守/自检，不是干活单元。

## 2. 角色分工（唯一写者）
- **负责人**：定唯一片清单、派单、在阈值/时间盒触发 reduce、看异常/隔离清单、report 指标；不手工逐条搬数据。
- **团队 Leader**：用 `next` 领片（一次一片或按约定批），派 worker；收 worker 回执，`complete` 交 claimId/result/evidence；不自行拼全局结果。
- **worker**：只读自己片需要的源码/证据；只写 claim 回执的 `outputDir`/`writeScope` 内（不硬编码 out/ 目录，以回执为准）；禁写汇总输出、项目账本/注册表/状态库（如项目自己的 results、ledger 等）与他人目录。
- **确定性脚本**：硬门校验、去重、原子合并、闭环入账、计数/打包；是汇总输出与账本类文件的唯一写入者；必须幂等、带批次号、留快照。
- **QA/verifier**：独立复核，不采信生产者自述；QA 报告绑定快照/账本 hash。

## 3. 分片与派单
- 负责人列**唯一片清单**：一条 item 对应一个明确工作单元（如一个 app、模块、文件或路由簇，粒度由项目 skill 定义），命名语义化且互不重复；多队同构多片用 batch(items) 原子领取，不靠各队自行扫描未领取队列选片。
- 先用单一口径从待办集合切出未完成项；派单前检查重复，重复项先合并/去重。
- 有 active 常驻团队后建池：`cluster_task action=start goal="<总目标>" doneWhen="..." items=["slice-1","slice-2",...]`；无 active 团队则先 `cluster_team hire`（或改用既有团队）。
- 并发约束：宿主全局 subagent 并发上限 10；团队 workerLimit 建议 1～2、并行团队 ≤5；不改宿主 profile 配置。
- 派单任务书模板（复制后填应用数据）：
  - 目标：<本片工作范围>；完成标准：每片产出放在 claim 回执的 outputDir 下（明细 + 可复核证据），无遗留 unknown/待定；禁止写汇总/账本/他人目录。
  - 任务书直接写规则要点，或给工作区规则文件路径（由负责人下发路径；非负责人角色没有 `skill` 工具）；不手抄规则/签名线/时间口径；规则合并不追加，优先引用；放宽硬门须用户授权，内外层同步核。

## 4. Map 阶段规则
- Leader 用 `next` 原子领取 item（拿到 claimId），每个 item 只被一个 owner 领到；worker 完成本片后由 Leader `complete` 交回 claimId+result+evidence。
- worker 输出目录：以 claim 回执的 outputDir/writeScope 为准；冲突/重复/无法判定时停止写入并在回执说明，不自行覆盖先前产物。
- 只写结论与证据指针（文件:行号/日志/报告）；不把「在跑」「测试绿」写成闭环。
- 领取后无法完成：`complete` 交 blocked/released 并写清断点（残留/下一动作/负责人/恢复条件）；超时按急救卡处理，不静默取消。

## 5. Reduce 阶段标准
- **触发**：由负责人根据自检卡/主循环里 verified 计数，达项目阈值（如 1/3 或约定 N 片）或每约 20～30 分钟运行一次确定性脚本；不要每来一个文件就全量重扫。
- **输入判定**：只读已按复核规则收起的分片产出——普通 item 只认 `verified`（或真人明确 accepted），不认 `delivered`；不要求整个任务/交办先到终态即可增量 reduce；不扫运行中/未报告的文件，不 glob 全目录捡到就并。
- **硬门**（由项目 skill 定义并在单一模块实现、各脚本复用）：按项目口径对齐分母/覆盖、字段/枚举合法、证据引用存在、禁用占位参数、比例或红线阈值、禁止写入越界路径等；不要把同一硬门在多脚本各抄一份。
- **合并**：按业务键幂等（如单元+内容 sha）原子写入；先快照/备份，记录 merge batch id；冲突进隔离清单待复核，不自动覆盖。
- **入账**：闭环只经确定性脚本/单一 CLI 写入 canonical 账本（唯一写者，不可手改）；随后负责人 `cluster_task action=report` 带新 northStars/进度/证据。
- **验收**：回读账本/合并结果/QA 快照 hash；不以 validate 通过、节点 completed 或单测绿冒充已验收。

## 6. 状态与单一权威
- 一个项目只保留一份 canonical 事件账（append-only 或带 hash 的等价物）；master/注册表/进度页/snapshot 均由它派生，避免多口径漂移。
- 汇总输出与账本只有一个写入入口（脚本/CLI，带文件锁、原子替换、幂等键与批次号）；agent 只写 claim 回执的 outputDir（且在 writeScope 允许范围）、调用 CLI、调用 report，不手改账本/状态库/汇总输出。
- QA/发布快照绑定账本 hash；发布前用「快照→当前 live→差分」脚本复验；版本落后时刷新再发布。
- **hash 口径**：快照/合并产物/每片结果建议对规范化 JSON 或目标文件计算 sha256，并排除自身 hash 字段；计算对象与范围由项目约定并在 QA 报告注明。
- 手工回滚/隔离也必须走同一 CLI 留痕（原因/范围/证据/恢复条件），不要只改文件不留账。

## 7. 故障与急救
- 交办超时或卡 `reported_waiting_closeout`：按 SKILL 急救卡由 Leader 用 `cluster_task action=report kind=completed` 收口（带 text/evidence）；确要弃单才 stop；不代签审批。
- 连续 `final_report_missing`、模板化废话、同一 Leader 会话上下文包重/多次压缩后做判断质量下降：**stop→fire→hire** 新团队换新 Leader 会话，不要死磕旧会话。
- 重复选样/claim 冲突：停止冲突写入，核对唯一片清单与 claim 记录，剩余分片重新入池。
- 隔离/误并：保留现场到 incident 目录、回退闭环并报告，恢复后重新验证并留 RESOLVED 证据。

## 8. 提醒与验收自测
- 插件定时自检卡会附：运行中团队累计 completed/running/failed、maxWorkers、空闲可补派估算；运行中任务节点/分片与 batch 工作池各状态计数、活动 claims；仅当存在 batch/工作池时给 reduce 时机提示。用它们决定补派或 reduce，不要额外写巨型调度提示词。
- 项目可按上述结构不变量自建检查清单：分片唯一/原子领取、只写 claim 回执 outputDir、只读 verified、硬门单一实现、幂等/快照/隔离、唯一写者、QA hash 差分、故障换血。插件维护侧有自动 bench 与门禁，验收以真实往返用例与卫生检查为准，不以关键字自证。

## 9. 其他构型字段与示例（按需）
- **single**：`cluster_task action=start goal="验证接口 X" doneWhen="有回执和证据"`；对话、负责人职责、一步轻量动作和无语义小修可直接处理，需要独立交付或复核的执行工作（含生产/不可逆变更）一律按有界交付派工（连续多轮读写/扫描不算一步动作）；需要交办、独立验收、可回查入账的在线验证用 single；仅需外网的普通单件才加 `boundary:{permission:"full"}`。
- **batch(items)**：见上文；`items` 是唯一分片标识字符串数组（一片一单位，不是输出路径），须有 active 常驻团队；写任务按项目需要给 `boundary:{writeScope:[...]}`，实际输出以 claim 回执的 `outputDir` 且在 claim `writeScope` 允许范围内为准；不要传 teamId/schedule/gates；重复 items 在建池前拒绝。
- **teamId+workerLimit**：`cluster_task action=start teamId="<固定团队>" goal="片1：…；片2：…" doneWhen="…" boundary:{workerLimit:1}`；该构型只接 `workerLimit`（团队交办并发；不接受 writeScope 等，传会 422；写域按团队/项目既有约定）；`cluster_team maxWorkers` 是团队结构上限、不是一次交办并发，勿混。没有 items/原子领片，分片只能写进 goal 文本（固定预分片、不承诺防重）。
- **watch**：`cluster_task action=start goal="每 60 秒检查新文件" doneWhen="发现时补派" schedule:{timing:{kind:"every",every_seconds:60}}`；常见 timing：every/after/at/daily/weekly/cron/rrule；停止用 `cluster_task action=stop taskId=...`（先删宿主定时器；修改已有定时器用 schedule_edit）；watch 只触发检查，发现新情况由负责人另起 single/batch/team 任务补派。
- **gated**：`cluster_task action=start goal="不可逆写入准备" doneWhen="真人签后完成" items=["slice-1"] gates:["high_risk"] boundary:{writeScope:[...]}`（项目最终验收场景用 `project_final`）；`gates` 是数组：`high_risk` 表示开工前须真人批准（不可逆写入等用这个），`project_final` 表示全部工作 verified 后、最终收口前须真人批准；可与 items 同用（gated batch），不可与 schedule/teamId/planId 同用；真人签字前不代签不推进不可逆动作；一次关口批准按审批卡范围生效，不自动覆盖后续越界/新的不可逆动作。
- **plan**：`cluster_task action=plan teamId="<规划团队>" goal="拆解并给计划" doneWhen="返回可执行计划"`；`plan` 的 `teamId` 是规划团队；回执含 `planId`，复核后用 `cluster_task action=start planId="plan_..."`（只传 planId，不混 teamId/items）；复核后启用是流程建议非额外审批；规划产物如何成为 items 以回执为准；`plan` 可按需带 `boundary`。
- **claim 回执字段**：`next` 回执含 `taskId/itemId/claimId/outputDir/leaseUntil/leaseMs/boundary/writeScope` 等；输出请写 `outputDir` 下并在 `writeScope` 允许范围；以回执字段为准（路径形态见回执原值）。
- **report 指标**：过程指标 `{metric:{key,label,value,unit?,evidence}}`；主目标 `{northStars:[{label,value,unit?}]}`（1–5 项；旧单值 `{northStar:{...}}` 仅兼容；或项目约定）；不与 `text`/`metric` 混传，回执核对当前值；northStars 推荐总分母完成度。
