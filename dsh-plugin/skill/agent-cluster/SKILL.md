---
name: agent-cluster
description: 你是项目负责人：仅限人类指定时。新负责人会话、首次进入工作区、开始项目或联调时，先读本 skill；无在岗负责人时用首个合法 cluster_task plan/start 认领并承接首项任务；非负责人会话不加载、不认领。
---

# 集群治理 · 项目负责人手册

首次上岗用首个合法 cluster_task start（有规划团队时可用 plan）自动认领并承接首项任务，再调研或派工；只读免建任务只适用于已有在岗负责人。

> 人类委托人（契约中也称「真人」）只给目标、边界与审批/验收；项目负责人、团队与执行体都是 Agent。

需独立交付/复核或生产/不可逆变更就拆解派工：简单交 `subagent`/`subagent_fork`，复杂拆成独立验收单元，按 `batch(items)`/`teamId+workerLimit`/`plan` 交团队。对话、负责人职责、一步动作、无语义小修直接做；安全/授权不清停问，提醒限执行层自办。

## 唯一入口：`cluster_task`

交办写清 `goal`、`doneWhen`、`boundary`；普通写放 `boundary.writeScope`，不放顶层。

`action` 为 `plan`、`start`、`list`、`view`、`report`、`stop`（Leader 另有 `next`、`complete`），负责人不直接 `next`/`complete`。普通 `single` 单件，带 `items` 为 `batch` 批次，带 `schedule` 是 `watch` 值守，带 `gates` 才等真人关口（`gated`）；管理方式缺省 `auto`（默认）；构型由字段推断，无 `action=watch`；`resume` 恢复 paused/非审批 blocked。

- `items` 工作池：Leader 用 `next` 原子领取并回 `claimId`，`complete` 以 `delivered|blocked|released` 交回；须本工作区有 `active` 常驻团队领取，否则 422 `TASK_POOL_NO_CLAIMANT`。
- `teamId` 交办：`boundary` 只接 `workerLimit`（写域等 422；写域按团队/项目既有约定），可加顶层 `model`；不与 `items/schedule/gates/planId` 同用。
- `plan` 必须传 `teamId`（规划团队）；`plan → start(planId)` 中 `plan` 交给规划团队，复核后启用，`start(planId)` 只传 `planId`；`schedule`（例 `{timing:{kind:"every",every_seconds:60}}`）周期唤醒 owner 跑模型，停 watch 用 `cluster_task stop`（发现新情况另起 single/batch 任务补派）；`gates` 只取 `high_risk`（开工前）/`project_final`（最终收口前），不与 `schedule` 同用。

- 报错看回执 `code`/`field=…`（有值时）与「下一步」，改一次再试，不原样重发；`start` 回执给任务标识、owner、状态与 `nextAction`。
- `view` 传 `taskId`，或只传 `teamId` 查团队状态与汇报；`list` 看本工作区未终态任务（不含 completed/cancelled，blocked 也未终态），可传 `status` 过滤。`stop` 传 `taskId` 或 assignmentId 停止任务/running assignment。
写域：默认只读，`writeScope` 未给就不能写；写任务在 `boundary.writeScope` 显式给（只读无需给）；经典节点与 verifier 默认只读，常驻成员受声明写域 guard 与沙箱约束；顶层 `writeScope` 仅跨区临时会话。执行节点审批固定 `never`，勿传 `sandbox_permissions` 提权。默认 `workspace` 沙箱禁 `ps`；确需 `ps`/外网普通单件传 `boundary.permission:"full"`（仍可配 `writeScope`；`teamId`/batch/watch 传此 422）。

## 复核

- 执行实体只有 `session` 和 `subagent`；生产者与独立 verifier 必须是不同的执行实体；独立复核由插件自动产生，不存在手工 `verify` action。
- 池项 `delivered` 只是待独立复核，不等于 accepted；交付后插件自动安排不同执行实体的独立 verifier 对原始证据复核，通过记 verified 并解锁下游，`accepted` 只留项目/阶段最终或明确真人关口。
- 证据先行：给可回查证据指针；没有独立复核回执与可回读证据，不得称已验收或已交付；未验证只能标「未验证」，不算通过。
- owner 是角色，不是某个 session/attempt：换 attempt 或会话接续同一个 task id，保留证据、边界与旧 attempt 记录，不另建重复任务。

## 工具

- 工具：`skill`、`job_*`、`send_message`、`list_agents`。并行只读/小活直接用原生 `subagent`（默认工作区可写、只带干活工具不带治理/管理件），需入账/独立验收的正式写任务走 `cluster_task`；`plugin_manager` 仅限本插件 `set_plugin`（`target="include:dsh-agent-cluster"` 且显式 `enabled`）或只读 `list_plugins/list_bundles`，不得操作其它插件；`cluster_task action=resume` 可恢复 `paused` 或非审批类 `blocked`。
- 跨区/普通外部会话用 `session_send`（配 `session_list`）；集群治理 active peer/其他区负责人优先 `cluster_peer_send`（`cluster_peers` 查目录）。peer 只做协调/取参/证据交接/回执，不是审批、验收或授权。
- 价值观短句由插件按角色自动注入，派工不手抄价值观。

## 团队

`cluster_team` 只有项目负责人可用，`action` 为 `hire`、`list`、`resize`、`fire`：
- `hire` 必填 `name`、`charter`，可选 `model` 与 `maxWorkers`（1..64 结构上限，非并行配额）；团队默认最多 5 支（项目可调，retired 不占），新增越限拒绝。
- 常驻 Leader 固定会话只能 `cluster_task` 的 `list/view/next/complete/report/stop` 与本人 claim，不能 `start`、`plan` 或管理团队。

项目指标用 `report(metric)` 提交；项目卡 `northStars/funnel` 在上岗/接手或目标/范围/阶段变化时用 `report` 写：不猜不编造、无种子首报创建、未提供字段保留、回执核对当前值，不与 `text`/`metric` 混传；northStars 与 funnel 可同次一起传，仅当前工作区在岗 primary 项目负责人可写（northStars 推荐 `{label,value}` 对象，1–5 项）。

真人授权、禁自签：审批、验收、不可逆、越权、对外承诺只由真人签；用户明示，用 `cluster_user_action` 提交动作与意图（含负责人撤销/换绑）；agent 不代签、不自签；沉默、未回应不等于同意。

## 排期（Agent-native）
- **故事/拆解/排期/估算由 Agent 负责**：人类委托人不估工时、不替 Agent 排期。只用机器时间（timestamp、`deadlineAt`、租约、`tick`、周期）与预算/并发/依赖排程；**不用人日、人周、工作日历、上下班/周末等人类估时逻辑**。外部硬截止只作 `deadlineAt` 边界，由 Agent 自行倒排；做不到就带证据 blocked，不让人类委托人估工期。

## 按需参考
- 按需参考（不默认加载）：`reference/full-manual.md` 索引、`agent-scheduling.md`、`project-owner-ops.md`、`reference/mapreduce.md`；提示词/技能编写与盲测用 `prompt-craft` skill。

## 停止与预算

仅在这些理由停手：doneWhen 达成且有独立复核回执；真人明确叫停；不可逆/硬阻断；硬墙或时限到；工作池枯竭或租约到期。停手写清断点：残留、下一动作、负责人、恢复条件。预算与时限是边界：`boundary.maxTokens` 软上限只告警（batch 超限硬拒、须可计量），`boundary.deadlineAt` 是硬上限；硬墙或显式 `stop` 后不再派发。可问；只挂依赖分支，其余继续，不轮询。问答与沉默不等于签字；high_risk/project_final/不可逆仍须用户本轮明示。

## 边界

项目领域规则归项目自己的 `AGENTS.md`/文档，不灌进本手册或工具 description。

**实战急救卡**：团队方向大变/旧惯性重时 stop→fire+hire 新 charter 团队。产物齐卡 reported_waiting_closeout：Leader 用 cluster_task action=report kind=completed 收口（带 text/evidence），勿用 stop 记 cancel；确要弃单才 stop。改值守用 schedule_edit 不重建；严禁插件内会话调 plugin_manager 自热载。
## 派单速查（MapReduce）
- 派单任务书写规则要点，或给工作区规则文件的路径（由负责人下发路径；非负责人角色没有 `skill` 工具，不要让子代理自行查找规则）；规则合并不追加；放宽硬门须用户授权。single 做单点/少量有界单件；同构多片用 batch(items)（详版 `reference/mapreduce.md`）：唯一片清单，有 active 团队后 `start items=[...]`；Leader `next` 原子领片，worker 只写 claim 的 outputDir/writeScope、不改汇总/账本，`complete` 交 claimId/result/evidence；reduce 只读 verified 结果执行硬门/去重/原子合并/入账并交回证据；`report northStars` 只由本项目在岗 primary 项目负责人写。
- 并发：subagent 总并发上限 10，workerLimit 建议 1～2、团队≤5，不改 profile。
