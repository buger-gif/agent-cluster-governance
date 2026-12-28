# 面板契约 v3（右栏 · 原生 DOM）

> **最终简化版提示（2026-12-22）**：唯一权威是 [0045 — 原生项目工作台与简单任务流](../active/0045-native-project-workbench.md)；下文旧段号、过渡字段与多重约束若冲突，以 0045 全文为准。

> **0044 目标变更（2026-12-22，待实现验证）**：按 active 0045 §5.1/§5.2/§5.6，默认一级页面从「组织」改为「项目」，项目页消费统一 `WorkCard`/`ProjectCard` 投影，并把旧组织/负责人/资源/价值观等重复页收敛为项目内视图或技术诊断；原生侧边栏会话是必备入口。**下文旧信息架构、默认页、旧创建路径与重复页若与本段冲突，以本段及 0045 为准**，其余交互细节保留至实现/验收回读。当前仅有 S1 切片且旧视图/旧断言未清完，不宣称完成。

面板源码：`web/panel.js`（单文件 IIFE，原生 DOM，无第三方依赖），构建时由
`scripts/build_client.js` 把 `web/panel-model.js` 包成 `const __AC_PANEL_MODEL = (function(){…})();`
插到 `web/panel.js` 之前，再内联进 `lib/client.js`。

- 投影规则（字段、分母、attention 计数、stale 判定）见 `docs/specs/contracts/panel-projection-v3.md`；
  本文只约定**视图结构、数据来源与人类动作**。
- 面板只做展示与同源请求，不做业务判断；所有写操作都走服务端路由与三层鉴权。

## 1. 信息架构：组织 / 项目负责人详情 / 待决策(n) / 资源（W61 · 0016）

顶部四个区（W61 起）；`detail` 是钻取视图，不是第五个 tab。URL 无路由，状态存
`sessionStorage`（`agent-cluster:panel:view:v2`），刷新后恢复视图、选中任务、详情页签，以及 W61 的
`advanced`、`selectedProjectOwnerKey`、`projectOwnerFilterStatus`（W63 起合法值 `open/ended/blocked/all/completed/cancelled`、缺省 `open`；同时写 `orgViewV:3`；无该标记的旧会话把 `all` 迁移为 `open`，新会话显式 `all` 原样恢复）、`projectOwnerFilterQ`、`leafShowAll`；
损坏/缺字段/选中项目负责人已不在岗时必须回退默认且不抛错。`detail` 返回第二页（`detailFrom==="list"`）保留选中项目负责人与筛选；
`restoreViewState()` 必须恢复 `advanced`（修复 W60「保存了未恢复」遗留）。tab 计数沿用既有口径，`n = attentionNumber()`。

| 区 | 视图 key | 内容 |
| --- | --- | --- |
| 组织（默认） | `projectOwner` | W61 第一页：根「人类委托人（你）」→ 在岗项目负责人名册（active primary 全显，含 0 任务）→ 在办任务 → 节点（见 §1.1）；W63 起本页不渲染 `economy-block`（经营口径只在第二页展开技术细节时出现） |
| 项目负责人详情 | `list` | W61 第二页（W63 调整默认与详略，见 §1.2 与 W63 补充）：在岗项目负责人单选切换器 + 概览 + 6 状态 chips（默认在办）与关键词 + 组织明细 + 末端工作 + 离职记录 + 技术细节（见 §1.2）；旧全局任务列表/新建入口/名册/占用/duty/旧组织树等保留在技术细节 `dock.advanced` 内 |
| 待决策（n） | `attention` | 只聚合**可操作**的待审批与待回答问题；历史项在详情里只读展示，不计入 n |
| 资源 | `resources` | 环境级共享配置：模型强度、角色手册、实例信息 |
| 详情 | `detail` | 概览 / 依赖泳道 / 节点 / 约束 / 历史（账本/事件） |

`n = attentionNumber()`：优先取 `GET /api/state` 的 `attention.actionable`（非终态 campaign 的
`pendingApprovals + openQuestions`），缺失时回退 `PM.attentionCount(campaigns)` 或本地同口径累加；
`pendingApprovals > 0` 但明细为空时标记 `approvalDetailMissing` 并在卡片里明确提示，不静默忽略。

历史/终态只读：`completed`、`cancelled` 等终态任务不渲染任何控制写按钮，只提示「任务已结束：面板只读」。

### 1.1 组织页（第一页，`projectOwner`；W61 替代 W35b 管理架构树）

- 首屏防御（W61 终检）：`renderProjectOwnerOrgPage` 顶部先渲染 `errorBanner(dock.listError, () => loadState({force:true}))`（`/api/state` 失败 +「重试」）；`dock.list.supervisorArchiveCorrupt` 时追加「项目负责人归档表损坏，已按空表加载（任务/账本未受影响）；下一次归档会重写该文件。」且组织页继续渲染（不伪装成加载失败）；`!dock.list && dock.listLoading` 时只渲染 `skeleton("加载组织名册…")` 并返回，不得误报「在岗项目负责人 · 0 位」；`dock.listLoading` 且已有 `dock.list` 时 board 显示「正在加载组织名册…」，`dock.list` 为空且非加载中才显示「暂无在岗项目负责人组织信息 / 名册中暂无在岗项目负责人」。
- 挂载顺序（W63 现状，`renderProjectOwnerOrgPage`）：错误条/损坏提示 → `org-board` → `renderProjectOwnerDecisions()` → `org-archived`（仅归档数 >0，W62）→ 未归口/历史监工折叠（各自无数据时不渲染）。**W63 起组织首页不再挂载 `economy-block`（默认页面 0 个 economy-block）；经营口径只在第二页 `dock.advanced=true` 展开技术细节时由 `renderLegacyList` 渲染一个（`state.economy` 缺失不渲染）**——W61 原文「economy-block 置顶默认首屏可见」已被取代。`org-board` 内根 `org-chairman`「人类委托人（你）」+ `org-level-head`（`org-level-attention` 注意力摘要，见下）+ `org-project-owner-grid` 内 `org-projectOwner` 卡：在岗 active primary 全显（含 0 任务；W62 归档项移出）；卡内工作区名由 `orgProjectOwnerName` 通用计算（`workspacePath||path||workspaceId` basename，依次回落 `workspaceName`→`label`→basename→`name`→「未命名工作区」，不硬编码任何工作区名/旧别名）；头部为 `ac-org-project-owner-tile` 首字方块（aria-hidden）+名称+`org-project-owner-identity`（仅「在岗项目负责人」）+mute 在岗徽章；占用行仅 `orgOccupancyAvailable` 为真时渲染（`org-project-owner-occupancy`）；objective 仅 `open>0` 且有值（`org-project-owner-objective`，截 80）；统计仅 `total>0`（`org-project-owner-stats`：`在办 X [· 受阻 Y] [· 待拍板 N] [· 已结束 Z]`，0 值项省略，`data-pending-count`/`data-blocked-count` 有值才写）；有在办时「在办任务 · N」+ `org-task` 卡（`org-task-status`、units chip、`dispatch-chip` 取 `PM.dispatchChipView`，无值不渲染）+ 其 `org-task-nodes`；有已结束时附 `org-project-owner-units`；0 在办卡加 `is-idle` 并按自然高度（网格 `align-items:start`）：0 任务只在任务区给一行淡灰 `org-project-owner-no-active`「暂无任务」；0 在办但有已结束时不渲染 `org-project-owner-no-active` 或任何空提示，只留 `org-project-owner-stats`（「在办 0 · 已结束 Z」）与默认收起的 `org-project-owner-ended`；两类均不渲染 objective/任务卡/节点。卡底部 `org-project-owner-open-detail`「查看项目负责人详情 →」+ W62 两段式归档（`org-project-owner-archive`→`org-project-owner-archive-confirm`→`org-project-owner-archive-confirm-ok`/`org-project-owner-archive-cancel`）。**W62 已删除 `org-workspaces`（W59 事业群卡旧视图入口）与 `renderOrgChart` 等死代码**，第一页不再有该折叠。折叠区均为原生 `<details>`、默认收起，展开态仅在内存 `dock.orgFolds`（`Object.create(null)`，不写 storage），`orgBindFold(details,key)` 创建时恢复 `open`、`toggle` 只回写不重绘，轮询/重绘不收起：`archived`、`project-owner-ended:<entry.key>`（每卡「最近已结束」）、`unassigned`、`unassigned-ended`、`legacy`、`legacy-ended:<sessionId||short||"unknown">`、`legacy-ended-groups`。
- 任务层口径（W63）：`entry.active` 非终态任务全部显示（在办含 `blocked`、`delivered` 待验收），节点默认展开自动加载；`entry.ended` 不得作为 `org-task` 混排、不得自动预取节点——只在卡内独立软折叠 `org-project-owner-ended`（summary「最近已结束 N 条」）中展开可见最近 3 条 `org-ended-task` 单行摘要（标题截 72、units 非 `0/0`、时间、验收结论截 18、mute tone 的中文 `statusLabel` 徽章；无节点/会话链接/无展开），底部 `org-ended-detail-link`「在项目负责人详情查看全部 N 个已结束任务 →」/「…查看已结束任务 →」点击 `openProjectOwnerDetail(key, "ended")`（置筛选 `ended`、清关键词与 leaf 展开、跳第二页）；0 任务卡只显示「暂无任务」；0 在办但有已结束不显示空提示（只留统计行与已结束折叠）。无在岗项目负责人显示 `org-empty`（全部归档时提示「在岗项目负责人均已归档（N 位）…」；无归档时「名册中暂无在岗项目负责人」）。归属、终态与统计口径见 `panel-projection-v3.md` 与 W63 补充；面板不得按 workspaceId 或 live-primary 把历史/未归口任务算到在岗项目负责人。
- 节点层（W63）：第一页只为在办 `org-task` 自动入队节点（全部在办都加载，不截 12；已结束节点需在第二页显式展开对应终态任务才按需拉取）。compact 行 `org-node`（`data-node-id`/`data-campaign-id`/`data-node-status`）含状态徽章、kindLabel、title、摘要/错误截 60；**不渲染会话链接、不写 `data-session-id`**；`org-nodes-loading`/`org-nodes-empty`/`org-nodes-error`+`org-nodes-retry`/`org-nodes-truncated` 状态保留。归属、终态与统计口径见 `panel-projection-v3.md`；面板不得按 workspaceId 或 live-primary 把历史/未归口任务算到在岗项目负责人。
- 旧 `renderOrgChart()`（W35b 管理架构树）与 `renderProjectOwnerHome`/`renderWsCard`/`renderFoldedWorkspaces`/`requestWorkspaceHide` 已在 W62（0017）删除，不得再挂载或引用；W61 页面承接的等价数据仍在（含 `GET /api/campaign?id=&lean=1&limit=200`、摘要），旧全局视图仅在第二页技术细节 `renderLegacyList` 内保留。

### 1.2 项目负责人详情（第二页，`list`；W61 · 0016）

- 结构（`renderProjectOwnerDetailPage`，根 `data-field="project-owner-detail-page"`）：`project-owner-switcher`（`role="tablist"`，每个 `project-owner-switch` 为原生 button `role="tab"` + `aria-selected`，文案「工作区名 · N 任务」，单选，`data-project-owner-key`）→ `project-owner-detail-header`（缩略方块、工作区名、在岗徽章、`org-project-owner-identity`「在岗项目负责人」、次要 `project-owner-detail-session-link`「打开项目负责人会话 ↗」（仅详情头，title 固定「在 DSH 中打开该项目负责人的原会话」，href 含会话）、`project-owner-occupancy`（仅真实 busy/idle 数据）、`project-owner-objective`（有值即显示，截 160）、`project-owner-detail-stats`「在办 X · 已结束 Y · 全部 Z · 节点 N」）→ `project-owner-detail-filters`（`project-owner-filter-status` 内 **6 个** `project-owner-filter-status-btn`，固定顺序：在办 `open` / 已结束 `ended` / 受阻 `blocked` / 全部 `all` / 已完成 `completed` / 已取消 `cancelled`，文本「标签 计数」，带 `data-status`、`data-active`、`aria-pressed`；`stats.other>0` 时只读 `project-owner-filter-other`「其他终态 N（失败/拒绝/已验收）」；搜索框 `project-owner-filter-q` 匹配任务标题/ID；`project-owner-filter-clear`「清除筛选」）→ `project-owner-org-detail`（项目负责人 → 任务 → 节点；任务行 `detail-task` 带 `data-campaign-id/data-expanded/data-terminal/data-task-status`，`detail-task-toggle` 带 `aria-expanded`；节点行 `detail-node` 与结论 `detail-node-summary` 在 `detail-task-nodes` 内，仅展开时渲染）→ `leaf-work`（仅 `filtered.length>0` 时渲染；`leaf-count`、`leaf-item`、`leaf-summary`、`leaf-toggle-all` 带 `aria-expanded`、`leaf-loading`/`leaf-empty`、`leaf-truncated-note`）→ `project-owner-departures`（仅两组任一有数据时渲染；名册组 `departure-roster` 含 `departure-roster-item`/`departure-roster-empty`；历史监工组 `departure-legacy` 含 `departure-legacy-item`（`data-session-short`）/`departure-legacy-empty`）→ `project-owner-tech-section`（`project-owner-tech-toggle` 带 `data-role="adv-toggle"`；展开时 `project-owner-tech-body` 内渲染 `renderLegacyList`：旧 W59/W60 全局视图、名册/占用/duty、旧项目负责人卡列表等，**其中 W63 起 `renderEconomyBlock()` 只在 `dock.advanced=true` 时于 `renderLegacyList` 内渲染一个 `economy-block`（`state.economy` 缺失不渲染；默认详情与组织首页均不渲染）**；原生 `<summary>` 与按钮切换均同步 `dock.advanced` 并保存）。
- 默认选中与首屏防御：`orgSelectProjectOwner` 优先持久化 `selectedProjectOwnerKey`（仍有效时），否则第一个有归属任务的 active 项目负责人，否则第一位；切换器只列可见在岗 active primary（W62 起不含已归档）。无在岗项目负责人渲染 `project-owner-detail-empty`「名册中暂无在岗项目负责人」+ 重载按钮，切换器旁显示「暂无在岗项目负责人」，技术细节仍渲染可展开。`renderProjectOwnerDetailPage` 在 `!dock.advanced` 时同样渲染 `errorBanner(dock.listError, 重载)` 与 `supervisorArchiveCorrupt` 损坏提示（advanced 展开时由旧视图自带，不重复）；`!dock.list && dock.listLoading` 只渲染 `skeleton("加载项目负责人名册…")` + 技术细节并返回。切换器/筛选/leafShowAll 写入 sessionStorage（`dock.orgFolds`、`dock.detailTaskOpen` 除外，仅内存）。
- 详略（W63，取代 W61「默认 all」口径）：默认 `projectOwnerFilterStatus="open"`、空关键词；`open` 下只列非终态任务且全部默认展开已加载节点；终态任务只在 `ended`/`all`（或具体终态筛选）下出现且默认收起为单行摘要（标题截 64、units、时间、验收截 18、mute tone 的中文 `statusLabel` 徽章，无 meta/dispatch/受阻原因/节点，也不显示任务短 ID），点击 `detail-task-toggle` 在 `dock.detailTaskOpen[campaignId]` 记显式覆盖（可再点收起；终态仅当覆盖为 `true` 才展开并按需拉节点；非终态默认 `!terminal` 为展开，显式点击同样写入覆盖），筛选/关键词/轮询不重置覆盖。默认 `open` 且无在办时 `project-owner-org-detail` 的 `project-owner-detail-empty` 文案：「该项目负责人名下暂无任务」（0 任务）/「当前无在办任务。已结束任务收在下方摘要里。」（有历史终态）；其它筛选为空才显示「没有符合筛选的任务」。`status==="open"` 时若有在办显示 `detail-open-heading`「在办任务」，其它状态由 `detail-list-heading` 给出（`ended`「已结束任务 · 仅摘要，点击展开节点」/`all`「全部任务 · 在办完整展示，已结束仅摘要」/其它「筛选结果 · 仅摘要」）。若 `endedTotal=total−open>0`，默认在办视图末尾渲染 `detail-ended-entry`「已结束 N 条（已完成 a · 已取消 b [· 其他终态 c]）· 查看摘要 →」，点击切到 `ended`。筛选计数取 `PM.projectOwnerOrgView(...).projectOwners[].stats`（不随关键词变化）；关键词 `input` 事件只更新 `dock.projectOwnerFilterQ` 不重绘（保护输入法），`change`/Enter/blur 才保存并重绘，blur 重绘延后 `setTimeout(0)` 以免吞掉随后 chip 点击。
- 末端工作：仅 `filtered.length>0` 时挂载 `orgRenderLeafWork`（默认在办且无在办任务时不渲染空 leaf 卡；`leaf-empty`「暂无末端工作记录」只在有筛选结果但无已加载节点时出现）。`PM.leafWorkItems(entry, filteredTasks, dock.treeNodes)`，`filteredTasks` 为选中项目负责人经 `PM.filterProjectOwnerTasks` 筛选后的任务（默认在办 → leaf 只来自在办任务已加载节点；切到已结束/全部后只来自该结果中已加载的节点，即显式展开过的终态任务才有节点数据）；默认渲染前 `ORG_LEAF_PREVIEW = 8` 条，`total > 8` 显示 `leaf-toggle-all`「展开全部 N 条」/「收起」（切 `dock.leafShowAll`）。条目显示：状态徽章（统一中文 `statusLabel`）、kindLabel、title、「所属任务」只显示 objective 截断 60（无 objective 时只写「所属任务」，不显示任务短 id、不渲染任何会话链接）、`fmtDuration` 耗时、时间（`endedAt||updatedAt||startedAt`）、节点 tokens（`fmtTokens`，标为节点 token 不称费用）、nodeMode chip、`leaf-summary` 结论摘要（`summary` 优先，否则 `error`，否则「暂无结论」；截断 140 字带全文 title）。只统计已加载完成的节点；有任务仍在加载且无条目时 `leaf-loading`「正在加载末端工作…」。截断计数规则见 W61 终检补充。`PM.filterLeafWork` 保留为模型能力，当前不接 UI。
- 离职记录（W63）：`PM.projectOwnerDepartureView(rawProjectOwners, campaigns, entry)` → `{rosterEnded, legacy, total}`；`orgRenderDepartures` 在 `rosterEnded` 与 `legacy` 都为空时必须返回 `null`：不渲染 `project-owner-departures`、不渲染两组空态。只有一组有数据时，另一组仍保留空态文案（`departure-roster-empty`「名册中暂无离任/到期记录」/`departure-legacy-empty`「暂无历史经办/离任记录」）。两组均只读、只显示可读角色/标签/统计/时间，**不得含任何原始/短 ID、`data-session-short`、`data-session-id` 或会话链接**：`departure-roster-item` 含 mute 角色徽章（`item.label`，正式项目负责人 / 临时项目负责人 / 其它可读 label）、`stateLabel`（已到期 / 已撤销 / 原样 / 「已离任」）、name（若有）、入职 `createdAt`、临时到期 `expiresAt`；`departure-legacy-item`（同工作区历史监工按会话分组：`supervisor.sessionId` 其次 `projectOwner.sessionId`，排除选中项目负责人本人与该工作区 active temp，`owner/singleInterface` 不算监工）含 mute 标签徽章（`group.label`，如「历史监工/历届经办」）、共 N 个任务、完成/取消/受阻计数（other>0 附其他数）、最近时间。不推断任期/离职原因。
- 节点数据来源（W63 预取范围：第一页只对在办任务 `orgEnsureNodes`；第二页只对非终态任务 + `dock.detailTaskOpen[id]===true` 的终态任务 `orgEnsureNodes`，终态默认收起不请求节点、仅点击展开时入队；其余同 W61 终检）：`GET /api/campaign?id=<id>&lean=1&limit=200`，读 `topology.nodes[]` 与 `topology.total/hasMore`（或 `data.hasMore`）。`dock.treeNodes` 缓存 `{loading,nodes,total,hasMore,error,sig}`；并发上限 `ORG_NODE_CONCURRENCY=4`；同 id 排队/加载中/已缓存且签名一致不重复请求；签名 `orgNodeCacheSig(task)` = `status + nodeCount + counts{pending,running,awaiting-human,completed,failed} + updatedAt`；队列元素为 `{id, sig}`；缓存项 `sig` 与任务当前签名不一致（`nodeCount`/`updatedAt`/`status`/任一 counts 变化）时自动删除旧缓存并重入队重拉一次；同签名已缓存（成功或失败）不重复请求——**失败缓存保留签名，不自动循环重试**，只由手动「重试」`org-nodes-retry`（删缓存重入队）或签名变化后重拉；请求完成统一 `setTimeout(0)` 调度重绘（`dock.orgRenderTimer`，非轮询定时器）。缓存仅存内存，不写 storage/服务端。`total > nodes.length || hasMore`（且 `nodes.length ≥ 200` 或 `total > 200`）时节点区末尾追加 `org-nodes-truncated`「已显示 X / 共 Y 个节点（单次上限 200）」（或还有更多未加载）；第一页 compact 与第二页 detail 共用 `orgAppendTruncationNote(nodesEl, nodes, total, hasMore)`，仅追加额外提示行不把第 200 行当特殊行；恰 200 且无 `hasMore` 不提示。末端工作 `orgRenderLeafWork` 通过 `orgCacheTruncated(entry.tasks, dock.treeNodes)` 判定任一已加载缓存截断时，`leaf-count` 写「末端工作 · 已加载 N 条…（非全量）」并显示 `leaf-truncated-note`「部分任务节点超过单次 200 上限，末端工作非全量。」；不循环翻页。失败只在对应任务分支显示 `org-nodes-error` +「重试」，不阻塞其余任务。
- 重入防御：`renderProjectOwnerOrgPage()` 不得在渲染期同步调用 `loadAttention()`（候选为空时会同步 `render()` 重入 → 双 `.ac-body`/重复节点）；改为 `Promise.resolve().then(...)` 微任务补拉并以 `dock.attentionDeferred` 防重（`loadAttention` 完成后复位，销毁后不调用）。

## 2. 数据来源

| 用途 | 路由 |
| --- | --- |
| 任务列表、工作区注册表、全局用量/队列 | `GET /api/state` |
| 详情（summary + detail 明细 + 节点窗口 + 审批/问题/事件/账本/计分） | `GET /api/campaign?id=&offset=&limit=&kind=&status=&q=` |
| 组织页 / 项目负责人详情节点全量懒加载（W61；两个组织页面唯一额外 GET） | `GET /api/campaign?id=<id>&lean=1&limit=200`（不带 `kind/status/q/offset`，不取 `manualText`；解析 `topology.nodes/total/hasMore`） |
| 在岗项目负责人名册、占用、objective、economy、待决策、事业群 | `GET /api/state`（`project-owners.workspaces[]` 的 `primary/tempCandidates/ended` W61 additive 字段见 `rest-api.md` §4.7） |
| 约束 revision / 生效项 / 投递 / 回执 / 节点核对 | `GET /api/constraints?id=` |
| plan / execution / constraint revision 历史 | `GET /api/revisions?id=` |
| 模型目录与强度覆盖 | `GET /api/models`、`POST /api/models` |
| 角色手册目录与 CRUD | `GET /api/manuals`、`POST /api/manual` |
| 创建 | `POST /api/start` |
| 审批 / 控制 / 回答 | `POST /api/approve`、`POST /api/control`、`POST /api/answer` |
| 约束写 | `POST /api/constraints` |
| 实时事件 | `POST /api/stream-ticket` 换票后 `GET /api/stream?ticket=`；不可用时降级轮询 |

详情响应按 summary/detail 分离：`questions/reports/deferredUnits/approvals/grants/constraints/manuals`
只在 detail 下发；数组缺席时保留 summary 计数并提示「明细不可用」，不伪造空数组。

## 3. 各功能区

### 3.1 创建（任务区顶部）

- 主按钮 **「在监工会话中创建」**：0044 目标为打开项目负责人/原生工作会话（`sessionId` 同一事实），以当前公开的 `cluster_task` 入口开始；**旧 `/cluster <目标>` 预填退出公开面并待删除，不再作为新契约**。拿不到会话 ID 时仍不得静默失败（目标态文案/回退待实现冻结）。
- 受信表单按钮「直接创建（受信表单）」：`POST /api/start`。
- **必须显式选择工作区**（下拉取 `/api/state.workspaces`；注册表不可用时填绝对路径）——不再自动取第一个。
- 写任务（`S2/S3/S4` 或 `writeMode`）必须显式选择写入模式；面板不合成 owner。
- `objective/stage/risk/autonomy/writeMode/manuals` 原样透传；`workspaceId`（或 `workspacePath`）必填。

### 3.2 待决策（n）

- 每个待处理 campaign 一张卡：目标、状态、风险、工作区、执行版本、约束版本、自主度。
- 待回答问题：直接输入或点选项 → `POST /api/answer`。
- 待审批：**主卡直接给三按钮**：
  - 「批准当前范围」→ `POST /api/approve {id, requestId, scope?}`；
  - 「调整范围」→ 面板内编辑**纯文本 scope**（预填 `grant.scope` 文本，不回填 JSON 字符串）后按调整后的 scope 批准；verified+panel 人类可收窄（子集，grant 记实际 `scope`）或显式扩大（`scopeAdjusted:true` + `scopeAdjustment.from/to/by`）；agent/body/legacy 扩大 → 409 `scope_expanded`；
  - 「放弃」→ `POST /api/control {action:"cancel"}`（服务端没有单独 deny 路由，放弃 = 请求取消任务）。
- 批准前展示：执行版本、约束版本、工作区、写入范围、风险、过期时间、请求时间、策略版本、requestId/inputHash。
- 审批历史按 `approverKind` 识别人类：`approverKind==="human"` 时即使 `approver` 是 principalId 也显示「已批准」，不得误标「自主决定」；`detail.approvals` 自 W21e 起直接带 `approverKind/selfDecided`，`human:` 前缀只作旧数据兜底；agent 不能代批。
- **历史只读**：granted/expired/revoked/selfDecided/不可操作的 pending 只在「审批历史（只读）」里展示
  actor/origin/time/scope/revision，不带审批按钮。
- 未回复 ≠ 同意：`autonomy=auto` 下任务继续推进可推进部分，不可逆动作保持 `deferred`；
  r3 的批准只能由人类在此区显式给出。

### 3.3 详情 · 概览

KPI（单元/验收分母、节点、待决策、Token）、集群状态、版本与授权（执行版本、约束版本、策略版本、
审批计划、监工会话）、验收计分，以及「事件流、账本尾部与审批历史在历史页签」的指引。

### 3.4 详情 · 约束（v3 管理）

- 顶部 revision bar：`revision`、`hash`、`revisionSource`、`isCurrent`，可刷新/查看历史。
- 生效中列表（`constraintState.active`，缺省回退 `campaign.constraints` 兼容视图）：
  每条展示 id、状态（生效中/已撤回/已替换/旧版本/legacy）、阻塞、正文、执行方式、范围、时机、
  来源、校验（machine/semantic/human）、投递（steer/下一 revision/安全点暂停）、回执、节点核对。
- 写入（仅非终态 + `isCurrent` + 有结构化 id）：「新增约束」「替换」「撤回」。
  表单字段：正文、key、范围类型（campaign/node/role/phase/descendants）+ ids、生效时机
  （nextNode/nextTurn/immediate）、已完成节点变化（none/reverify/retry/reapprove）、验收方式
  （machine/semantic/human）、执行方式多选（prompt/checklist/machine/tool/approval）、阻塞、备注。
- **提交前本地生效预览**：命中运行中 → steer；未开始 → 下一 revision；已完成 → 按 onChange 失效
  （stale / 新 attempt / 等新 grant）；范围未命中或无可投递节点 → 明确提示**安全点暂停**。
- 提交带 `baseRevision` + `expectedActiveHash`；409（`stale_revision`/`base_revision_mismatch`/`key_conflict`/
  `target_not_active`）与 422（`invalid_*`/`unknown_rule`/`rule_required`/`semantic_rule_forbidden`/…）
  均显示稳定 code + 中文文案；409 后自动刷新约束状态。
- 历史页签只读：旧 revision 约束（已撤回/已替换）与 `GET /api/constraints.history`。

### 3.5 详情 · 节点与依赖泳道

- 泳道头固定提示：**验收分母 = campaign.units，不受节点窗口影响**；当前只展示窗口 `X / 共 Y`，
  未展示节点计入 `groupTopology.hidden` 提示。
- 节点 tab 同样提示「当前筛选只影响展示与筛选，不改变验收分母」，筛选标题写「当前筛选」。
- 节点检查器（证据面）：执行版本与审批计划、状态/尝试、实际模型（按节点记录，非当前设置）、
  角色/手册与 hash、归档路径、产物证据（available/changed/missing/contentExpired、hash、退避/无回执可选、
  `artifact_detail_unavailable`）、回传证据（`evidence[]`，优先显示 `title`（无则「证据」）与 `hash` 的 `sha256:` 前 12 位）、约束核对
  （pass/fail/pending/stale + 投递/回执/已核对版本）、
  验收独立性、envelope 是否当前、blocked/deferred/待回答、上游依赖、失败重试、历史验收
  （标「当时版本已验收」/当时版本，强调不覆盖当前证据）。
- 证据为空时显示「该节点没有回传证据条目；验收不因证据缺失而通过」，不渲染假的证据区。

### 3.6 详情 · 历史（账本/事件）

审批历史（只读）、保留原有账本尾与事件流视图；不改变账本 hash 链的展示口径。

### 3.7 资源

- 模型强度：`GET /api/models` 目录 + 本机覆盖（tier/role），保存整表合并覆盖，说明「强度是插件推断」。
- 角色手册：目录列表（id/version/origin/hash/更新时间）、新建/编辑/删除用户手册；
  内置手册只读（保存会写本机用户手册目录覆盖同名）。
- 实例信息：绑定实例、默认模型、运行器、队列、累计 Token、存储位置、面板版本、路由前缀；
  明确「只显示当前 DSH 实例，不跨实例聚合」。

## 4. 构建与防御契约

- 面板用 `const PM = (typeof __AC_PANEL_MODEL !== "undefined" ? __AC_PANEL_MODEL : {});` 挂载投影层；
  **每个** `PM.fn(...)` 调用点都带兜底（`PM.fn ? PM.fn(x) : 本地 fallback`），构建前单独打开
  `web/panel.js` 不报错。
- 投影输出字段以后端 payload 为准，禁止面板自行合成分母/状态/owner；未知状态显示「未知」并标注。
- 节点窗口上限 `NODES_MAX`，只影响展示；筛选/搜索只发 `kind/status/q` 查询参数。
- W61 组织两页对 `PM.projectOwnerOrgView/projectOwnerCampaigns/filterProjectOwnerTasks/leafWorkItems/filterLeafWork/projectOwnerDepartureView/shortSessionId` 同样逐处兜底（旧 `panel-model` 缺函数时降级为空视图/空数组/空态，不抛错）；W63 起 `PM.isOrgTerminalCampaign` 缺失或非布尔时 `orgTaskIsTerminal` 按同一组织终态集合本地兜底；`dispatch-chip` 经 `dispatchChipView` 兜底，缺失不渲染；**W63 起 occupancy 缺失/unknown/unavailable 或旧模型无 `available:true` 时整行不渲染（W61 原文「占用：未知」已被取代）**。
- W61 两页只发只读 GET（`/api/state` 与上表 `/api/campaign`），不发任何 POST/订阅；`ORG_NODE_CONCURRENCY=4`、`ORG_LEAF_PREVIEW=8`；不新增依赖/环境变量/feature flag/轮询定时器。
- 所有服务端文本（objective/title/summary/工作区名/name/sessionId 等）必须经 `h()` 文本节点、`textContent`、`setAttribute`/`title` 写入，不得拼接进 `innerHTML`。
- W61 终检补充契约：节点缓存以任务摘要签名（`status + nodeCount + counts{pending,running,awaiting-human,completed,failed} + updatedAt`）为准，变化自动重拉一次、同签名失败缓存不自动循环重试，队列元素 `{id, sig}`；折叠展开态只在内存 `dock.orgFolds`（不写 sessionStorage）；截断提示必须诚实（`org-nodes-truncated` / `leaf-truncated-note` / `leaf-count`「已加载…非全量」）；`orgProjectOwnerName` 仅通用 `workspaceName`/basename 兜底，不得硬编码具体工作区名。以上均有 `panel-source` 红队回归覆盖。

## 5. 静态契约测试

`tests/panel-source.test.js` 锁住本文件的要点（四区 IA、W61/W62/W63 组织页/项目负责人详情页结构与 `data-field`、PM 防御、约束 v3 字段、审批三按钮与只读历史、资源区、验收分母与当前筛选、证据字段、历史页签）；**W63 最终口径：150 pass / 44 suites**（W62 时为 143；W63 新增 7 条真实 DOM/VM 用例——5 条主项：注意力口径、隐藏表损坏防御、终态摘要单行、去噪音回归、视觉基线；2 条终版回归：R1 七种折叠 details/summary 显式 ARIA、R2 坏种子归档成功当帧清除损坏提示；另迁移/改名多条旧断言：默认 `open`、0 任务「暂无任务」/0 在办有已结束无空提示、6 chips、终态默认折叠与按需拉节点、占用隐藏、离职整块无数据不渲染、W60 经营口径回归改为只在详情展开技术细节后出现 1 个等）。`panel-model.test.js` **96 pass / 21 suites**。全量 `bash dsh-plugin/scripts/gate.sh --quick`（W63 终版工作树，w63-docs 复跑）：**1480 tests / 70 suites / 1480 pass / 0 fail**（语法、`build_client --check`、manifest）；`lib/client.js` 636795 bytes。改 UI 结构时同步更新该测试与本文件。
资源区、验收分母与当前筛选、证据字段、历史页签）；W61 起 **138 pass**（原 120，W61 净增 18 条：9 条主干真实 DOM/VM 集成测试——默认组织页、切换器、5 chips 筛选、详略展开、leaf 展开/收起、离职记录、空态、懒加载并发/去重/缓存/签名失效/失败重试、XSS 夹具、`advanced` 恢复，并迁移旧断言；外加 9 条红队终检回归——首屏失败错误条、加载骨架不误报 0 位、`supervisorArchiveCorrupt` 损坏提示、签名各字段变化失效、失败缓存防循环 + 手动重试、折叠（含嵌套任务）跨重绘保持、200/250 截断两页 + leaf、恰 200 边界、恶意文本仅文本无 `IMG`/`SCRIPT`/`on*` 及 `orgProjectOwnerName` 去硬编码）。改 UI 结构时同步更新该测试与本文件。全量 `bash dsh-plugin/scripts/gate.sh --quick`（W61 工作树，红队终检修复后最终）：**1463 tests / 70 suites / 1463 pass / 0 fail**。

## 补充：W62 项目负责人组织页归档与旧视图移除（0017，2026-12-17）

- **归档按钮（第一页在岗项目负责人卡）**：`org-project-owner-archive`（文案「归档」；`dock.wsBusy === archiveKey` 时 disabled）→ 待确认 `org-project-owner-archive-confirm`（`.ac-archive-confirm`，说明「归档后仅从组织页默认列表隐藏，不影响项目负责人在岗/名册、任务调度、审批、会话、账本与 DSH 工作区注册；可在页面底部『已归档』折叠区恢复。」）→ `org-project-owner-archive-confirm-ok`（「确认归档」/处理中…）调现有 `setWorkspaceHidden(key, true)`；`org-project-owner-archive-cancel` 只清 `dock.wsConfirm`。key=`entry.workspacePath || entry.workspaceId`；点击按钮本身不发请求，`setWorkspaceHidden` POST `/api/workspaces/hide` `{key, hidden:true|false}`（只写 `ui-hidden.json`，不新增路由/不改后端）。成功通知「已归档（仅面板隐藏，不影响在岗/名册、任务调度、审批、会话、账本与 DSH 工作区注册，可恢复）」/「已恢复（回到在岗项目负责人主列表）」，tone ok；`ok:false` 通知 error/code（warn）；网络错误通知「操作失败：…（已从服务端重新拉取状态）」并 `loadState({force:true})`；失败保留卡片、busy 复位。
- **已归档折叠区**：`renderProjectOwnerOrgPage` 顺序 = economy → board → decisions → `org-archived`（仅 `archivedProjectOwners.length>0`，无归档项不渲染）→ `org-unassigned` → `org-legacy`。`details.ac-org-fold.ac-org-archived[data-field="org-archived"]` 默认收起，展开态 `dock.orgFolds.archived` 经 `orgBindFold(details,"archived")` 跨重绘保持；summary「已归档（N）」；行 `org-archived-row[data-project-owner-key]` 显示 `orgProjectOwnerName`、badge 已归档、「在办 X · 已结束 Y · `orgUnitsSummary`」（W63 调整；W62 原文 `stats.total` 不再适用）、恢复按钮 `org-archived-restore`（在途 disabled，点击 `setWorkspaceHidden(key,false)`，成功后回主列表且折叠区消失）。全部归档时 board 空态文案「在岗项目负责人均已归档（N 位），见页面底部「已归档」折叠区」。
- **历史监工过滤（渲染层）**：`dock.list.hiddenWorkspaces` 安全取对象（缺省/损坏 → `{}`）；`orgVisibleLegacy(view)` 仅隐藏「组内每个任务的工作区键（`workspace` 字符串/对象 path、`workspacePath`、`workspaceId`，path 优先）都存在且全部命中归档表」的 legacy 组，混合组/缺键组保守保留；`orgRenderLegacyFold` 用过滤后结果（W63 起 board 级别栏不再显示历史监工计数；W62 原文「board『历史监工 N 组』提示」已随 W63 注意力改写移除），模型 `view.legacy` 口径不变。
- **旧视图移除/死代码**：`renderProjectOwnerOrgPage` 不再挂载 `orgRenderWorkspacesFold()`（`org-workspaces` 与「事业群卡（旧视图）」入口删除）；删除 `renderWsCard/renderFoldedWorkspaces/renderProjectOwnerHome/orgRenderWorkspacesFold/renderOrgChart/requestWorkspaceHide`；`renderLegacyList`（技术细节）、`renderEconomyBlock`、`renderProjectOwnerDecisions`、第二页离职/末端/技术细节等保留。
- **tab 计数与第二页**：`renderTabs` 的「组织」「项目负责人详情」计数都取 `pmProjectOwnerOrgView(orgProjectOwnersRaw(), orgCampaigns(), orgArchivedTable()).project-owners.length`（可见在岗数；0 不显示括号；归档/恢复同步变化）。`renderProjectOwnerDetailPage` 同样传归档表；switcher/选中逻辑只含可见项目负责人，`selectedProjectOwnerKey` 指向已归档项时 `orgSelectProjectOwner` 回退可见第一位（无可见则原空态）。选中项目负责人名下 0 任务空态「该项目负责人名下暂无任务」；有任务被筛选为空按 W63 口径：默认 `open` 且名下有任务 →「当前无在办任务。已结束任务收在下方摘要里。」，其它筛选为空 →「没有符合筛选的任务」（`orgRenderDetailOrg(entry, filtered, stats, status)` 按 `Math.max(stats.total, tasks.length)` 与 `status` 判断；W62 原文的笼统「没有符合筛选的任务」已被取代）。
- **测试**：`panel-source` W62 新增 6 条真实 DOM/VM 用例（两段式+取消/确认/恢复/折叠保持、tab 计数与详情回退、legacy 过滤与刷新、ok:false 与网络失败、hidden 表缺省/损坏与 busy disabled、0 任务/筛选空态），并迁移旧 org-workspaces/W35b/renderOrgChart/renderProjectOwnerHome/tab 计数断言；`panel-source` **143 pass / 44 suites**，`panel-model` **95 pass / 21 suites**，全量 `gate.sh --quick` **1472 tests / 70 suites / 0 fail**（W62 当时数字；W63 最终 150 pass / 96 pass / 1480 tests 见 §5 与 W63 补充）。

## 补充：W63 注意力分离与中性视觉基线（0018，2026-12-17；supersedes 与本节冲突的 W61/W62 展示口径）

- **默认注意力（第一页）**：每卡只把 `entry.active`（非终态，含 `blocked`/`delivered`）渲染为 `org-task` 并加载其节点；`ended` 不再作为任务卡混排、不自动预取节点，改默认收起的 `org-project-owner-ended`「最近已结束 N 条」（`orgBindFold(details,"project-owner-ended:"+entry.key)`），展开最多 3 条 `org-ended-task` 单行摘要（`orgRenderEndedRow` 可见正文恰 3 节点：标题截 72 nowrap + 短暂相对时间 + mute 中文 `statusLabel` 徽章；units/完整时间/验收结论只在 `row.title` 与标题 `title` 悬浮提示里）+ `org-ended-detail-link` → `openProjectOwnerDetail(key,"ended")`。0 在办卡 `is-idle` 自然高度：0 任务只在任务区给淡灰 `org-project-owner-no-active`「暂无任务」；0 在办但有已结束**不渲染空提示**，仅留 `org-project-owner-stats` 与 `org-project-owner-ended`；两类均不渲染 objective/任务卡/节点。展开的 `org-ended-task` 与节点行状态徽章统一中文 `statusLabel`。级别栏 `org-level-attention`：「在办 X [· 受阻 Y] [· 待拍板 N] · 已结束 Z（已折叠）」（`待拍板 = attentionNumber()`，>0 才显示；不再显示归属技术计数）。项目负责人卡 `org-project-owner-stats` 的待拍板由 `orgTaskStats` 只对 `entry.active` 累加 `pendingApprovals + openQuestions`（终态残留待办不计），`data-pending-count`/`data-blocked-count` 有值才写。终态单一口径 `ORG_TERMINAL_STATUSES = completed/cancelled/failed/rejected/accepted` 或 `terminal===true`；`delivered`/`blocked` 属在办。
- **第二页**：默认 `open`；`project-owner-filter-status-btn` **6 个**（在办/已结束/受阻/全部/已完成/已取消；「已结束」= `total−open` 聚合全部终态，`other>0` 时 `project-owner-filter-other` 旁注「其他终态 N（失败/拒绝/已验收）」）；`detail-ended-entry` 聚合入口切 `ended`。终态任务在 `ended`/`all`/具体终态筛选下默认收成单行摘要，点击 `detail-task-toggle` 写 `dock.detailTaskOpen[id]` 并在展开时按需 `orgEnsureNodes([task])`；收起终态 toggle 的 `title` 保留完整提示（完整标题 · units · 完整时间 · 完整验收结论），CSS 对收起终态 `flex-wrap:nowrap`、标题省略、`.ac-org-ended-verdict` `display:none`、≤520px 隐藏 `.ac-org-ended-meta`；非终态默认展开、可显式收起。`renderProjectOwnerDetailPage` 预取 = 非终态任务 + `detailTaskOpen[id]===true` 的终态任务。`project-owner-detail-stats`「在办 X · 已结束 Y · 全部 Z · 节点 N」。`leaf-work` 仅 `filtered.length>0` 时挂载，默认只由在办任务已加载节点派生。`project-owner-departures` 两组皆空返回 `null`；两组只给可读角色/标签/统计、无短 sessionId/`data-session-short`/链接；节点与 leaf 状态徽章统一中文 `statusLabel`，详情任务 meta 与 leaf「所属任务」不显示任务短 ID。
- **未归口/历史监工**：`view.unassigned`/`orgVisibleLegacy(view)` 为空时不渲染（无 `org-unassigned`/`org-legacy`/旧 `org-unassigned-empty`/`org-legacy-empty`）；`org-unassigned` 有在办时预览 ≤20 条 `org-unassigned-row`，无在办给 `org-unassigned-no-active`，终态进嵌套 `org-unassigned-ended`（key `unassigned-ended`）；`org-legacy` 有在办的组在前（`org-legacy-row` + 在办 `org-legacy-task`，组内终态嵌套 `org-legacy-ended`，key `legacy-ended:<sessionId||short||"unknown">`），纯已结束组进 `org-legacy-ended-groups`（key `legacy-ended-groups`，行 `org-legacy-ended-group` + `org-ended-task`），无在办组给 `org-legacy-no-active`。所有 `org-ended-task` 行由 `orgRenderEndedRow` 生成（标题/units/时间/验收/mute 徽章，无节点/会话链接）。
- **去噪（原始 ID 全禁）**：`orgRenderProjectOwnerIdentity` 只输出「在岗项目负责人」，不把原始 `projectOwnerId/sessionId` 写入可见文本、`title`（为空）、`aria-label` 或 data 属性。组织首页与项目负责人详情默认视图（含折叠区展开后的历史监工/未归口/已归档/离职记录/末端工作）的可见文本、`title`、`aria-label` 均**不得**包含 `session-…`/`projectOwner_…`/`c2026…` 任务短 ID（含 `shortId`/`orgShortSession`/`shortSessionId` 派生片段）；`data-campaign-id`/`data-node-id`/`data-project-owner-key` 等只作 DOM 属性，不得进可访问名称。第一页 `org-node`、第二页 `detail-node` 与 `leaf-item` 不得渲染任何会话链接（无「会话 ↗」「执行体会话 ↗」），不得写 `data-session-id`；历史监工组头只含「历史监工」徽章/在办·已结束计数/最近时间，`org-legacy-task` 只显示标题；离职名册与历史组只给角色/标签/统计/时间，均不得带短 sessionId、项目负责人短 id、`data-session-short` 或会话链接。**唯一保留的会话入口**：详情头次要操作 `project-owner-detail-session-link`「打开项目负责人会话 ↗」（title 固定文案，`href` 含原始会话；不在组织首页渲染）。
- **占用**：`occupancyView` 新增 `available`；busy/idle → `available:true` 且文案不变；unknown/unavailable/非法 → `text:""`、`available:false`（其余统计字段 null）；缺失/非对象仍 `null`。面板统一 `orgOccupancyAvailable` 判定，`org-project-owner-occupancy`/`project-owner-occupancy`/旧卡 `renderProjectOwnerOccupancyLine` 无真实数据整行不渲染；全仓不得再出现「占用：未知」。旧 `panel-model` 缺 `available` 时按不可用隐藏；`panel-model.test.js` 旧断言同步更新（96 pass / 21 suites）。
- **视觉基线**：`orgW63Css()` 追加 `.ac-root` 作用域 token（白底/`#f7f7f8` 弱面/`rgba(0,0,0,.08)` 细边/`#1d1d1f`、`#6e6e73`、`#86868b` 文字/`#2563eb` accent/`#8a5300` warn/`#d70015` danger/卡片圆角 14px、控件 8px/轻阴影/正文 13px）；warn/danger 只用于受阻/失败/危险，完成、在岗、历史终态用 mute 中性徽章；主按钮/选中 tab 深色 `#1d1d1f`；`accent #2563eb` 只用于选中/焦点/链接；项目负责人卡头部 `ac-org-project-owner-tile` 为浅灰 40px 圆角图标片（≤520px 36px）；`orgW63Css()` 仅追加、token 在 `.ac-root`、新覆盖只命中新类；卡片网格 `repeat(auto-fill,minmax(min(100%,300px),1fr))`、`gap:16px;align-items:start`（自然高度，0 在办卡不被拉伸留白），0 在办 `.ac-org-projectOwner.is-idle` 紧凑（0 任务一行淡灰「暂无任务」；0 在办有已结束只留统计行与折叠摘要），`.ac-org-ended-row/.ac-org-ended-title` 单行安静；筛选 chip 类 `ac-org-filter-chip`（激活 `.is-active`，保留 `aria-pressed`/`data-active`）。节点/leaf 状态徽标统一中文 `statusLabel`（`data-node-status` 仍存原始英文枚举）。无 CDN/`<link>`/`@import`/第三方依赖。
- **持久化迁移**：`saveViewState` 写 `projectOwnerFilterStatus || "open"` 与 `orgViewV: 3`；`restoreViewState` 仅接受 `ORG_FILTER_STATUSES = open/ended/blocked/all/completed/cancelled`，`parsed.orgViewV !== 3 && restoredProjectOwnerStatus === "all"` → `"open"`；`dock.orgFolds` 仅内存，键为 `archived`/`project-owner-ended:<key>`/`unassigned`/`unassigned-ended`/`legacy`/`legacy-ended:<sessionId||short||"unknown">`/`legacy-ended-groups`；`dock.detailTaskOpen` 仅内存；**无 `detail-ended:` 折叠键**（详情页已结束为筛选态）。
- **损坏表提示与旧排障卡**：`uiHiddenCorrupt===true` 时，组织首页、默认项目负责人详情（非 advanced）、展开技术细节后的 `renderLegacyList` 各恰一条非重试型提示（`errorBanner(text,null)`「事业群隐藏表(ui-hidden.json)损坏：已按空表加载，归档隐藏暂不生效；任务、名册、账本未受影响；下一次归档会重写该文件。」；不是 `.ac-error-box` 重试型加载错误，不替代组织板/详情正文；advanced 时由技术细节内那条承接，整页不重复）。`supervisorArchiveCorrupt` 提示保留。技术细节旧排障卡若 `supervisor.agent` 是 `session-…` 原始串则隐藏 agent 文本、可读名称保留。**R2 即时清除**：`setWorkspaceHidden` 成功（`data.ok===true`）分支立即将 `dock.list.hiddenWorkspaces` 更新为响应表（非对象回退 `{}`）、`dock.list.uiHiddenCorrupt` 取响应布尔值否则 `false` 并 `render()`：坏种子确认归档/恢复后损坏提示当帧消失，不等下一轮 tick；失败分支不清提示。
- **折叠显式 ARIA（R1）**：7 种组织折叠（`project-owner-ended:<key>`/`archived`/`unassigned`/`unassigned-ended`/`legacy`/`legacy-ended:<sessionId||short||"unknown">`/`legacy-ended-groups`）的 `details` 与其 `summary` 均必须显式带 `aria-expanded="true"|"false"`：`orgBindFold(details,key)` 按 `dock.orgFolds[key]` 恢复初始 `open` 后、每次 `toggle` 回写时，以及各折叠追加 `summary` 后均调用 `orgSyncFoldAria(details)` 同步；`toggle` 不重绘但 ARIA 即时翻转，`dock=true` 重绘/恢复保持 `true`。
- **通知可见性 sticky 热修（终版 636795B；较上一版仅增该规则与 panel-source 静态断言）**：`orgW63Css()` 顶部追加 `.ac-root-page > .ac-notice{position:sticky;top:8px;z-index:40;box-shadow:0 4px 14px rgba(0,0,0,.10);margin-top:0}`，保证坏种子归档（cards=2）与恢复（cards=3）后的绿色成功通知留在视口内；`panel-source` 150 pass、`panel-model` 96 pass、gate 1480/70 不变。
- **测试补充（7 条 W63 用例：5 条主项 + 2 条终版回归 R1/R2）**：注意力口径、隐藏表损坏防御、终态摘要单行（`orgRenderEndedRow` 三节点 + 完整悬浮提示 + 收起终态 CSS 单行约束 + DOM 保留 units/验收提示）、去噪音回归（组织/详情节点与末端工作只把任务 id 留作 `data-*` 属性、不拼可见文本；旧排障卡隐藏 `session-` 原始 agent）、视觉基线；R1「W63 R1 显式 ARIA：组织页全部已结束/归档折叠的 details 与 summary 默认 aria-expanded=false，dock=true 重绘为 true，toggle 实时翻转」、R2「W63 R2 坏种子归档成功：确认 POST 后不等下一轮轮询，立即清除 uiHiddenCorrupt 提示并按 hiddenWorkspaces 重绘两卡界面」。
- **损坏 JSON 重写与高级诊断区**：`ui-hidden.json` 为坏 JSON 时主视图提示后仍可归档；用户确认归档后服务端把该文件重写为合法 `version:1` JSON（`mode 0600`）。高级诊断区（技术细节 `dock.advanced=true`）除隐藏 `session-…` 原始 `supervisor.agent` 外，其他旧调试字段可保留并注明属诊断信息，不纳入主视图去噪。
- **经济口径位置**：`renderEconomyBlock()` 不再出现在组织首页（默认页面 `economy-block` 计数为 0）；只在项目负责人详情页 `dock.advanced=true` 展开技术细节时于 `renderLegacyList` 内渲染一个，`state.economy` 缺失不渲染；W60 口径文案/分母/纯文本不变，W61「置顶默认可见」被取代；组织首页即使 `dock.advanced=true` 仍为 0 个 `economy-block`（首页无技术细节区），仅详情页 `dock.advanced=true` 时在 `project-owner-tech-body` 内恰一个。
- **测试与遗留**：`panel-source` 150 pass / 44 suites、`panel-model` 96 pass / 21 suites、全量 `gate.sh --quick` **1480 tests / 70 suites / 1480 pass / 0 fail**；`lib/client.js` 终版重建为 636795 bytes（18:56；SHA-256 `eef1772b…a63bce`；较上一版仅增通知 sticky 规则与 panel-source 静态断言）。W63 隔离实例真机走查（isolated-smoker）首轮主项全部 PASS（R1/R2 微修前；临时隔离 DSH_HOME/profile 与独立端口，实例已清理）主项全部 PASS：economy 只在选中项目负责人详情展开技术细节后 1 处（默认首页/默认详情/坏种子/窄屏 0 处）；默认首页、卡折叠展开、未归口/历史终态展开、已归档展开、默认与各筛选详情、终态只读展开及高级技术区展开均 `rawPaint=0/rawAll=0/titleHits=0/ariaHits=0`，唯一会话链接为详情头 `project-owner-detail-session-link`「打开项目负责人会话 ↗」；节点/leaf 中文徽标；0 任务卡约 348×162 仅淡灰「暂无任务」、0 在办卡约 348×207「在办 0 · 已结束 8」+ 默认收起「最近已结束 8 条」无空提示、三卡顶对齐；窄屏无横向溢出；坏 `ui-hidden.json` 时首页与详情显示完整红色非重试提示，真实点归档→确认后服务端重写为合法 `version:1`、`mode 0600`、API `uiHiddenCorrupt=false`、22 个 campaigns 保留，随后恢复合法空表、三卡恢复无警告；三点菜单/ellipsis 在当前组织/详情 DOM 不存在，记为 NOT_EXERCISED（非回归）。走查发现两项残留 R1（7 种折叠缺显式 ARIA）/R2（归档成功后坏表提示滞留到下一 tick），w63-impl 已修复并各补 1 条回归（panel-source 150、W63 共 7 条）。**终版定向真机复验（isolated-smoker，636795B，隔离实例 PID50036 已清理）R1/R2 均 PASS**：R1——七种组织折叠（B/未归口/历史/归档）的 `details`+`summary` 显式 `aria-expanded` 均 false→true→false，34px 严格单行并跨轮询保持未回退；R2——坏种子点归档确认当帧 cards=2、红损坏提示 0、绿色成功通知 rect=[300,28,1115,30]、bottom=58≤900、`inViewport:true`、`position:sticky`（截图 v4-05-r2-hotfix-green-notice-visible-1440.jpg），约 4.0s 自动消失；真实点恢复→cards=3、red=0、绿色通知同样视口内可见（v4-06），服务端 `hiddenWorkspaces:{}`、`uiHiddenCorrupt:false`；恢复后桌面三卡正常（W162/A674/B207 自然高顶对齐），390×844 三卡宽 281、无横向溢出（v4-08/v4-09）；高级技术区 raw=0 结论仍成立；三点菜单/ellipsis NOT_EXERCISED 保留。W64 不在本提交。详见 `docs/specs/archive/0018-attention-separation-and-neutral-baseline.md`。

## W64 补充（2026-12-17，0019 一核五层组织页；已提交 `3f9868b`；W64 隐私热修随 W65 前端批次落盘）

- **承载不变**：事业群目录/专属页/选择页仍是既有「组织」tab（`view="projectOwner"`）模式，不新增第五 tab、不改四 tab 文案与顺序；目录与群页的真实入口只加在既有组织页内（`data-field=org-dir-*`、`org-group-open` 等 W64 新钩子，不改 W63 旧 `data-field`/class/顺序）。Tabs「待决策」计数在 W65 后由案头模型 `counts.actionable` 统一（见下 W65 补充）。
- **hash 路由**：纯函数 `groupKeyOf(rawKey)` → `g` + 两段 7 位 base36（双种子 FNV-1a，固定 15 字符、不可逆，非加密）；`buildOrgHash` / `parseOrgHash`：`#/org`、`#/org/` → 目录；`#/org/<g+14>`（总长 21）→ 群页；其余 null。`isOrgIntentHash` 仅 `#/org`、`#/org/` 或 `#/org/` 前缀；`resolveGroupByHash(view,key,keyFn)` 在在岗 ∪ 已归档 `projectOwnerOrgView` 中收集候选（不去重、不加后缀、不猜）；`orgRouteNext` reducer：非 org 意图 `ignore`；org 意图但 state 未 ok → `pending` + `effectiveView:"projectOwner"`；非法/0 候选 → `fallback` + `normalizeTo:"#/org"`；唯一候选 → `group` + `normalizeTo:"#/org/<key>"`；多候选命中内存 `orgGroupKey` → group，否则 `choose`。**接线**：真实 `<a href="#/org/...">` + `location.hash` 赋值 + 仅 `hashchange`；不调用 History API、不听 `popstate`；`mount` 绑定一次、`teardownDock` 解绑；`openDetail` 不改 hash；启动时 org 意图优先于 sessionStorage 记忆视图：`dock.view="projectOwner"` + `orgPendingHash=bootHash`，首份 `/api/state` 成功后才 `applyOrgHash` 结算（失败保留 pending 与错误/重试），非 `projectOwner` 旧 tab 忽略 org hash（不解析、不改写）；未知/非法形态成功后规范化为 `#/org`。碰撞时显式 `orgChoiceKey` 选择，不改 URL 加后缀。
- **sessionStorage**：同 `STORE_KEY` 新增 `orgGroup`（仅 `groupKeyOf(rawKey)` 的 `g`+14 位 opaque key；不得存原始路径/sessionId/name）、`orgTab`（`open|ended`，缺省 open）、`orgDir`（`{status:"active"|"archived"|"all", activity:"any"|"open"|"idle"|"blocked", q:string≤80}`）；`orgViewV` 保持 3。恢复：`orgGroupKey=null`、`orgChoiceKey=null`，合法 `orgGroup` 仅还原为内存 `orgGroupHash`（真正进群要等首份 state 唯一解析或显式 hash）；`orgGroupTab` 内存值由 `orgTab` 恢复；其余 `orgPendingHash/orgGroupKey/orgChoiceKey/orgChoice...` 不落盘。`sessionStorage` 不可用/坏 JSON 静默降级。
- **纯模型（`web/panel-model.js` 导出）**：`groupDisplayName`、`groupDirectoryViewModel(view,filter)`（在岗/已归档目录三组状态 + 活跃度 + 关键词；本组统计只由 `projectOwnerOrgView` entry 的 `tasks/active/ended` 派生；不读 `state.attention/queue/seat`；缺失字段显示未投影，不伪造 0）、`groupLayersView(entry,ctx)` → `{s5,s4,s3,s1,base,s2}` 各 `{available,items,emptyKey}`（S5 静态规则卡；S4 在岗 primary + 有效 temp；S3 在办任务卡含 blocked/delivered，默认只用于非终态任务，终态在 ended 页签单行；S1 已加载节点；S2 `groupS2View` 节点容量/排队只读现有字段，未投影项明示；base 底座）、`groupAssuranceView(entry,nodesByCampaign,duty)`、`groupCommsView(entry,duty)`。
- **S3* 已记录独立验收**：只从已加载且非 pending、带 `verification` 的 `verify` 节点记录派生，按被验单元配对；不把 audit 当验收、无记录不推断通过；界面名称「已记录独立验收（按 verify 节点记录派生）」；独立模型家族校验接口未投影，固定「独立家族校验：接口未投影」/无数据淡灰说明；`verification.applied` 等只作证据计数，不造节点。
- **报告口径**：每任务摘要 `reports` 若为原始数值三元组（`total/pending/failed`）或 `reportCounts` 才投影；`保留报告 T 条（每任务最多保留 50 条）· 待回执 P · 失败 F` 为**每任务保留窗口**，组级为所有任务求和，非累计/全量、不展示报告正文；任一任务缺失 →「未投影」。`pending` 含未记录投递状态/重试中（按现有面板报告口径），`failed` 为投递失败。详情窗口只展示现有 `detail.reports` 最后 N 条，不伪称全史。
- **底座与 verified**：`verified` 三态：`true` → 账本窗口验链通过（仅窗口内，非整链；不提供整链入口/检查点）；`false` → 危险色「窗口验链未通过」；缺失/null → 灰「本次未加载」。`true` 时显示 `最近 <ledgerLimit或窗口条数> 条窗口未发现断链（整链校验入口未开放）· 已登记 <ledgerTotal> 条`，非空窗口附「窗口末条头 hash」取 `ledger[last].hash` 前 8 位加 `…` 并注明非独立 head 接口；不把窗口数当全量。策略版本固定「接口未投影」；检查点/实时心跳/租约等无接口者标暂无数据或未投影。tokens 标「已登记节点用量之和（非费用账单）」。
- **隐私两级（W64 新增边界；W65 热修后最终口径）**：① 可见文本、`title`/`aria-label` 等可访问名、hash、sessionStorage 严扫：**不出现完整 sessionId 或 `projectOwner_…` 原始 ID**、原始 `session-…` 界面串、仓库式任务短 id、本机绝对路径、报告/证据/凭据原文；hash key 为不可逆 15 字符，sessionStorage 只存 opaque 组键；workspacePath 最多 basename。② DOM `data-*` 仅 W63 旧白名单 + W64 允许 `data-group-key` 等 opaque 键，不把原始 key/session/path 塞进新属性；任务 `data-campaign-id` 等旧白名单沿用，但不得进入可见文案/可访问名；**节点/排障 `data-*` 不写短 session**。**原生深链例外（功能必需，不记泄露）**：`sessionLink` 的 `href` 仍为 `dsh-app://app/chat/session-…`，其 `title` 固定「在 DSH 原生会话中打开」、不拼 sessionId（9 个组织树 `.ac-session-link` 生效）；`renderDetailHead` 的项目负责人 fact 回退只在无名称时输出 `String(projectOwner.sessionId).slice(-8)`（再退 projectOwnerId/—），`ac-question-meta` 的项目负责人会话与版本区 `infoRow("项目负责人会话",…)` 同样末 8 位，`supervisorFullText` 为 agent·末 8，均不输出完整 sessionId；隐藏式排障 helper 的原始 `agent` 仍不渲染。W63 主视图去 ID 规则继续适用于默认组织/详情/展开组；技术细节高级诊断字段注明属诊断信息；详情头 `project-owner-detail-session-link`「打开项目负责人会话 ↗」仍是唯一可见会话入口。
- **视觉/布局**：W64 CSS 独立追加（`orgW64Css` 约在 panel 尾部，不改 W63 `.ac-root` token）；沿用中性白/浅灰弱面/细边/蓝只用于链接焦点选中/警告语义色，圆角轻阴影；目录条/目录筛选/群页五层按 S4→S3→S1 主视线，S5 压一行静态卡，S2/底座以 `<details>` 默认收起单行摘要；协作动态 `groupCommsView` 为只读摘要（保留报告窗口/催办计数/缺失未投影），不声称真实项目负责人↔项目负责人聊天或已读回执；无数据不挂空卡或用固定淡灰说明。≤520/窄屏单列无横向溢出，长标题省略 + `title` 悬浮。
- **W64 测试口径**：W64 时点 `panel-model.test.js` 128、`panel-source.test.js` 157、合计 285、`lib/client.js` 747374 bytes 为历史口径；W65 终版 `panel-model.test.js` **146**、`panel-source.test.js` **170**、`panel.test.js` **5**，W65A 面板合计 **321**；`lib/client.js` 终版 **838189 bytes**（SHA-256 前缀 `966a00c1ef7838c94de3c612`；HEAD `3f9868b` + 未提交工作树）。W64 未改后端/账本；B1–B9 仍为非目标/待人类委托人确认。

## W65 补充（2026-12-17，0020 人类委托人案头；红队修复后终版；全量 1561 tests / 82 suites 绿；client 838189 bytes，SHA-256 前缀 `966a00c1ef7838c94de3c612`；HEAD `3f9868b` + 未提交工作树）

- **首屏位置与不变式**：`renderChairmanDesk()` 独立区块由 `doRender` 在 `renderTabs` 之后、view body 之前挂载：`section.ac-desk[data-field="chairman-desk"][aria-labelledby="ac-desk-title"][data-desk-source="live|fallback"]`，位于组织板/列表/详情之上；不改 W64 组织页内部函数、不新增 tab/hash、不强制 attention 重定向；四 tab 仅「待决策」计数改取 `chairmanDeskModel.counts.actionable`（模型不可用保留旧口径）。旧 `renderProjectOwnerDecisions`/`renderAttention`/详情 ack 原样保留（旧底部「知会(n)」短期重复，后续独立小刀）。W65A 落点：`web/panel-model.js` 约 **+1020/-0**（总 **3842** 行；新函数约 901 行 + 红队修复/补充约 119 行），导出位置 `deskSafeTitle` L320、`deskKey` L372、`recentDecisionsFromLedger` L488、`buildReportAckReply` L520、`buildQuestionReply` L537、`buildDeliveryDraft` L582、`chairmanDeskModel` L1091；`web/panel.js` **+932/-11**（净 +921，含 W64 隐私热修；总 **12153** 行）：`deskW65Css` L11271、`deskFilterFallbackAcks` L11326、`renderChairmanDesk` L11590、`copyReplyText` L12000、`ackDeskReport` L12102。
- **模型**：`chairmanDeskModel({state,attention,now,loading})` 纯函数不 mutate/不抛；返回 `{source:"live"|"fallback",pending:{sign,ack,decide,accept},counts:{sign,ack,decide,accept,actionable},recent:{items,total,window:"decisionDesk"|"last100",hasMore,available,...},notices:{degradedReason,warming,stateReady,attentionReady,attentionLoading,attentionError,dutyReady,campaignsReady,ledgerReady,ledgerWindow,approvalDetailMissing,partial,live,scope,generatedAt},degradedReason,warming,loading}`。`live` 严格 `state.decisionDesk.version===1 && ready===true` 且四桶数组、counts 数值、recentDecisions 数组 → **整体消费，不与 fallback 合并**；否则 fallback（`degradedReason ∈ decisionDesk_absent|decisionDesk_version_unsupported|decisionDesk_not_ready|decisionDesk_invalid|state_unavailable|model_error`；`warming=true` 当 `ready===false`）。fallback 来源：attention 明细 + **`campaign.reports[]` 每条未确认 P0（见下）** + duty 升级态合并 + 摘要待验收交付 + `state.ledger` last≤100；`state.ledgerProjected===false` 时 `recent.total=null,ready:false` 不伪造 0。live/fallback 的 `pending` 按 `sign→ack→decide→accept`、桶内既有排序输出。
- **P0 可确认/过期语义（终版）**：`buildReportAckReply(item)` **不因 `ackDeadline<=now` 隐藏模板**（到期只是催办/停批计时，引擎允许补确认）；白名单 `ackState ∈ undefined|null|"unacked"|"gate-blocked"`，且 `actionable!==false && acked!==true && superseded!==true`、kind 属 `report|ack|p0|p0-ack|p0.unacked`（缺省允许）、campaignId/reportId 合法（`rep-…`）；`weird/0/""/acked/superseded/finalized/expired` 一律 null。`buildQuestionReply(item,option)`：仅 question、`actionable!==false`、`whyCode!=="irreversible-sign"`、`signing` 仅缺省/null/false、**`reversible===true` 严格布尔**、`deferral` 仅缺省/null/false、`canConversationDraft!==false`、未过期、option 属 `item.options` 真实列表且 value 合法才返回；无 `canConversationDraft` 的旧普通可逆问题仍可出草稿；`reversible` 缺失/`"true"`/false 等一律 fail-closed。`buildDeliveryDraft(item,{verdict,reason})` 仅 delivery/accept/acceptance 且 `actionable!==false`；通过 `验收通过 <campaignId>。`；拒收原因去控制/零宽/方向符、截 80 字符、空则 `（请补充）`。模板用 `textContent` 进 `<pre>`，不放 `data-*`/title/aria-label。**复制模板只用于 report/ack 确认回复，不自动 ack、不发 `/api/control`**。
- **红队复审 W65A：P0-1、P1-1、P2-1 已全部修复并由回归覆盖**： **w65-redteam 复核结论：关闭**——P0-1/P1-1/P2-1 全闭环，lead 两处补充（过期 ack、W64 隐私）正确，无新增必须修缺陷；红队亲跑 `panel-model.test.js`+`panel-source.test.js` **316 pass**（不含 `panel.test.js` 5 条；三者合计 321 与 lead 全量 gate **1561 tests / 1561 pass / 0 fail / 82 suites** 一致）。
  - **P0 前端 fallback 净化器 `deskSafeTitle`**（对 pending.ack/recent/题目 options 标签统一；`deskLabel` 同源）：NFKC、删除控制/零宽/方向符、剥 `scheme://` 及 `javascript:/data:/mailto:` 等、真实 campaignId `c\d{14}-[0-9a-f]{6}`、session/UUID/邮箱/`sk-`/`ghp_`/`AKIA`/Bearer/password=，并按空白切 token 整段剥除任何含 `/`、`\`、`~` 的片段（中文紧邻、相对路径、全角斜杠、Windows 盘符皆剥）；宁可偏短/空→「未命名任务」（≤40 显示宽）。例：`读取/Users/alice/company-secret/roadmap.txt 后汇报`→`后汇报`；`任务 c20261217100941-13d032 清理完毕`→`清理完毕`。ack 标题优先净化后的 `campaign.objective`，空再净化 `report.title`；fallback `question.options` 标签同样净化。此净化只作用于前端 fallback/展示标题（后端 live 另有 `safeShortTitle`，前端仍二次净化）。
  - **P1 fallback ack 多报告**：从 `campaign.reports` 纳入每条未确认 P0（`r.id` 优先兼容旧 `reportId`；acked/superseded/非 p0/未知 ackState 不纳入）；duty `p0.unacked` 升级态按 reportId 合并；`ackUnblocks` 仅当该报告自身 `ackState==="gate-blocked"` 且整单 `blocked.code==="REPORT_GATE"`（同任务多 P0 只有对应 gate-blocked 那条为 true）；duty-only/找不到报告/报告已非待确认保守 `ackState:"unacked"`、`ackUnblocks:false`。本地过滤 `deskFilterFallbackAcks` 确认成功即把 `campaign.reports` 对应报告标 acked、只移除当前卡，不误伤同单其他 P0，不发 `/api/control` retry。DOM 回归覆盖同任务 2 P0 + duty-only 另 1 份，确认 rep-A 仅剩 rep-B/rep-D1。
  - **P2 `buildQuestionReply` 严格白名单**见上；旧普通可逆问题兼容保持。
- **DOM/交互**：两栏 `.ac-desk-grid`（左 `.ac-desk-pending` 四桶、右 `.ac-desk-recent`）；卡 `.ac-desk-card[data-desk-bucket][data-desk-kind][data-desk-key]`；复制按钮 `data-action="copy-reply"`、`aria-label` 指明对象；模板 `<pre class="ac-desk-reply" data-desk-reply-slot="0|1">` 等宽 pre-wrap 可选；状态 `.ac-desk-copy-status[data-desk-reply-slot][aria-live="polite"]`；可用文本来自白名单 builder，无 builder 的卡不渲染 `<pre>`/按钮。过期 unacked/旧 null P0 的 DOM 仍给 `<pre>`/复制回复/面板确认已读/看任务，卡面仍标已过期；过期 gate-blocked 同样有模板。时间线 `.ac-desk-recent-item[data-desk-recent-seq]` 可点击/键盘进 `openDetail(campaignId)`；只显示人类拍板（`isHumanDecision===true`），显示时间/安全短标题/结果/谁/来源，不显示原始 campaignId/正文。空态区分 loading、attentionError、attentionLoading、未加载 partial/approvalDetailMissing、live 真空态、fallback 窗口限定（最近 100 条）；不把缺数据写成「没有待办/没有记录」。
- **复制三路径**：`copyReplyText(pre,label,btn,{key,slot,statusEl})`：① `navigator.clipboard.writeText` 成功 → 按钮短暂「已复制」+ `.ac-notice`「已复制，请粘贴回项目负责人会话」；② 不可用/拒绝 → 隐藏 textarea+`execCommand("copy")` 成功同①；③ 仍失败 → 选中 `<pre>`、按钮/内联 aria-live「请手动复制（已选中，Ctrl/⌘+C）」+ warn 通知，不冒充已复制。纯文本从 `pre.textContent` 取；模板不写属性/不记录日志；三路均不自动 ack、不发 `/api/control`。面板 ack 复用 `POST /api/reports/ack {campaignId,reportId}`，成功后刷新 state/attention 并重算案头；409/422 只提示失效/不可确认并刷新，不乐观标记；fallback 本地过滤仅移除当前确认成功的报告卡。
- **W65B 口径**：`state.decisionDesk` 形状/枚举见 `rest-api.md`；`getDecisionDesk.recentDecisions` 只含 `isHumanDecision===true` 的人类既有事件（self-decided 不入 live，仅纯分类器可识别），`lib/engine.js` +842/-4（diffstat 846 行变更）、`lib/server.js` +21，只读不落盘。
- **测试与隔离验收（终版，lead 复跑 `gate.sh --quick` 全绿）**：`panel-model.test.js` **146 pass**（W65 起 +772 行）、`panel-source.test.js` **170 pass**（W65 起 +882 行）、`panel.test.js` **5 pass**；W65A 合计 **146+170+5=321 pass**；`decision-desk.test.js` **8 pass**；全量 **1561 tests / 1561 pass / 0 fail / 82 suites**。W65A 回归覆盖：`deskSafeTitle` 路径/密钥/campaignId 净化；过期 gate-blocked 与过期 unacked r385 形状仍出模板；fallback 多 P0/duty-only 合并与单条确认本地同步；`buildQuestionReply` 严格白名单；过期 unacked/旧 null 的 DOM `<pre>`/复制回复/面板确认已读/看任务；复制三路径 vm。W64/W65 live 已隔离走查（临时实例已清理，证据 `/tmp/ac-w65-20261217-213338/evidence/REPORT.md`）：W65 r385 待回执/复制/确认已读/最近拍板与 W64 隐私最终 PASS（隐私历史 FAIL 经 W64 热修后 PASS；初始 829902 过期签字卡记历史 FAIL 后已修）；W64/W65 live 已隔离走查；**最终隔离 smoke（isolated-smoker；最终 client 838189 B，SHA-256 前缀 `966a00c1ef7838c94de3c612`；HEAD `3f9868b` + 未提交工作树；隔离实例 `ac-smoke-20261217-213338`，PID 48131，端口 58287，临时 DSH_HOME `/tmp/ac-w65-20261217-213338/home`，已 SIGTERM/清理，主实例未碰；证据 `/tmp/ac-w65-20261217-213338/evidence/REPORT-final-838189.md`、`final-fallback-assertions.json`、`final-state-r385-fixture2.json`）**：① **V1 最终版 live：部分 PASS**——最终版下 r385 待回执卡 **NOT_EXERCISED**：r385 先前已在隔离克隆中被旧版确认，最终重建从只读快照恢复时 `counts.ack=0`，未观察到最终版待回执原生 live 卡（非产品 FAIL；830018/831623 版本曾 PASS）；最终版真实待拍板签字卡显示正常、「最近拍板」3 条均人类/面板。② **V2 fallback：PASS**——仅用浏览器内存 fetch 响应拦截移除 `decisionDesk` 并注入合成夹具后点真实「刷新」；P0 标题敏感路径/真实 campaignId/原始 session 全剔除，只显示「核对交付证据」，原始 ID 仅在复制回复 `<pre>`；真实形状 gate-blocked P0（`campaignId=c20261217210959-a1b2c3`、`reportId=rep-1797515399000`）识别为待回执卡，有「复制回复」、aria-label「复制回复给项目负责人」、「面板确认已读」、「看任务」及提示「确认后引擎将清除该汇报闸门并续跑。」；duty-only 旧格式 `c20261217211000-d4e5f6` 明确「确认只记回执，不会自动解封任务…」，无「确认即解闸」承诺。③ **V3 375px 窄屏：NOT_EXERCISED**——真实浏览器无法精准模拟窄视口，时间窗内未硬凑；桌面无横向溢出不能替代。**其余 NOT_EXERCISED**：390px 窄屏、归档直达/恢复/切组/F5/Back-Forward、W65 其余 decide/accept 桶与旧服务降级未逐项真机。红队 `w65-redteam` 复核关闭（P0-1/P1-1/P2-1 全闭环，lead 两处补充正确）；红队亲跑 panel-model+panel-source **316 pass**（不含 panel.test.js 5 条；合计 321 与 lead 全量 gate 一致）。测试模拟 clipboard/execCommand/selection 的可注入 `navigator`；旧 `copyText/fallbackCopy/notify` 回归保留。

## W69–W71 补充（2026-12-18）：W69 三 tab / hash 路由 / 案头与诊断归位（已在 main `628e1ce`）

- **信息架构**：顶层只有三个 tab「组织｜待决策｜资源」（`a.ac-tab[data-zone="projectOwner|attention|resources"]`，`href="#/org"`、`#/decisions`、`#/resources`，`role="tab"`，待决策计数为 warn 徽标）；项目负责人详情、任务详情、事业群页归「组织」；「待决策」直接渲染人类委托人案头完整版（签字/确认/拍板/验收 + 最近拍板 + 按任务展开明细清单）；「组织」首页只保留只读案头摘要（`mode="inbox"`，提示「只读摘要 · 完整案头在『待决策』」），不伪造 0 历史。旧全局列表与运行期 `advanced` 开关不再产品默认暴露（仅旧测试/诊断深链保留旧能力）。**W69 真机 UI 走查 NOT_EXERCISED**。
- **hash 路由真源**：只使用真实 `<a href="#/…">` + `location.hash` 赋值 + `hashchange`（不调用 History API、不听 popstate）。路由对象 `{name:"org"}|{name:"group",key,tab?}|{name:"projectOwner",ck}|{name:"task",tk,tab?}|{name:"decisions"}|{name:"resources",sec?}`；`web/panel-model.js` 导出 `buildPanelHash`/`parsePanelHash`、`W69_TASK_TABS`（6 值）、`W69_RESOURCE_SECS`（5 值）；`#/org/<gk>[?tab=ended]`、`#/org/c/<ck>`、`#/task/<tk>[/<tab>]`（`tab≠overview` 才带）、`#/resources/<sec>`、`#/decisions`；旧 `#/task/<id>/detail` 等深链按 legacy 解析并写回规范 hash；`parsePanelHash` 不合法返回 null，`buildPanelHash` 不合法返回 null，调用方 fallback `#/org`。资源页期间不解析背景 org 意图 hash；任务详情 tab 由 `dock.detailTab` 表示（`overview/lanes/nodes/hierarchy/constraints/history`）。
- **诊断归位**：旧「技术细节/经营口径/统计」统一迁到 资源 → 诊断（`renderDiagnosticsPage`，`data-field="diagnostics-page"`），区块默认全折叠、展开状态只存内存 `dock.diagOpen`（不写 sessionStorage/不落盘）；渲染失败显示「诊断区块渲染失败：…」不阻断其他块；资源页五节 `models/manuals/capacity/instance/diagnostics`（模型强度/角色手册/并行度/实例信息/诊断）。旧项目负责人卡列表/全局面板筛选仅诊断页展开时使用。
- **W70/W71 后端字段与面板补线（最终 main `62eb2cb`，`77c2c4e`）**：面板已接线 W70-1 阻断 category/派生验收态/`currentError`/历史 block、W70-2 归档/放弃（二次确认）/解档按钮与历史切换（默认隐藏已归档，`includeArchived=1`）、W70-3 预算触顶/80% 警告/仅验证人类续额表单（非人类/归档/终态无入口）、W71 资源→诊断 `/api/state.runtime` 显示（缺字段整行省略）；面板补线新增 8 个用例（`panel-source.test.js`；1687→1714=+27 含 W71 18/手册 1/工具 1；lead 口径“9 个面板测试”与 diff 待核对）。**第二轮时点 UI 已知后端投影缺口（第三轮 `9ddddee` 已补齐，见文末第三轮补充）**：`/api/campaign` 详情未投影派生 `category/acceptance/blockedHistory/currentError`（前端从 `/api/state` 同 id 补齐）；`nodePage.nodeView` 无 `currentError/retryHistory`/派生 verdict；`dutyView` 仅活动项（open/sent/escalated）未投闭环；`plan.preset/canary/maxFixRoundsSource` 需投影带 plan 字段才显示（渐进隐藏）。旧字段均为 additive，旧面板忽略未知字段不报错；**真机浏览器走查 NOT_EXERCISED**。
- **W87 面板/只读投影**：预算卡与详情展示 `tokenBudget`（token 软上限，软超预算·继续中）、`softExceeded` 时点快照、`hardTrip` 墙钟硬触顶快照，实时累计毛耗（含 cacheRead）与时点快照分别标注；`status=soft_exceeded|legacy_blocked` 有对应文案（历史预算阻断保持，提示本项目负责人可 resume/set/clear；墙钟硬阻断仅提示人类面板调墙）；`hardLimitEnforced.tokens:false,wall:true`。人类面板保留可选 `POST /api/campaign/budget/adjust` 复核表单（通常调 `maxWallMs`；`maxTotalTokens:null` 可取消 token 软预算），不新增人类审批要求；本项目负责人的 `cluster_budget` 为工具侧入口，不在面板伪造按钮。面板价值观/经营审查文案同步 token 软预警自管、墙钟触线停批（不自动续烧）。

## 第三轮补充（2026-12-18，最终 main `8161a33`）：后端投影补齐与验收口径

- **面板数据源**（`9ddddee`）：`/api/campaign` 详情现已携带派生 `category/acceptance/deliveryGate/blockedHistory/currentError/archive/currentDutyCount` 等；`nodeView` 携带 `currentError/lastError/retryHistory/derivedAcceptance/verdict`；`/api/state.duty` 携带只读闭环 `closed/closedCount/closedLimit/closedTruncated`（最多 50 条摘要，`payload:null`）。前文「UI 已知后端投影缺口」为第二轮时点记录，已由本轮关闭；前端保留 `/api/state` 同 id 回退。
- **完成闸门呈现**：`lead-self`（显式 `verify:false`）在验收态只标「非独立验收 / 独立验收：否」，永不 passed；`deliveryGate.ok=false` 时显示不可交付码；`/api/state` 与 `/api/campaign` 同源。面板补线（`62eb2cb`/`77c2c4e`）已接线的 W70-1 category/验收态/currentError、W70-2 归档/放弃/解档按钮与历史切换、W70-3 预算触顶/80% 警告/仅验证人类续额表单、W71 资源→诊断 runtime 显示保持。
- **未验**：W69–W71 真机浏览器走查仍 NOT_EXERCISED；最终 main `8161a33` gate 1725/88（新增后端投影/闸门/归属用例，面板补线仍为 8 个新增用例）。

## 第四轮补充（2026-12-18，基于 main `a1d2043`）：完成闸门与 W71 plan 呈现落地

- **验收徽标**：`acceptanceBadgeFor` 按 verdict 徽标旁显示「独立验收：否（非独立验收）」（`acceptance.independent===false` 或 `verificationMode==="lead-self"`，永不 passed）与「不可交付：<code>（reason 短标签）」（`deliveryGate.ok===false`）；使用既有 `.ac-badge` 紧凑风格与 `.ac-badge-group` 容器，`data-field` 保留 `campaign-acceptance`（多徽标时 verdict 为 `campaign-acceptance-verdict`），并带 `data-acceptance-independent` / `data-delivery-gate-code` 供测试。旧快照缺字段只渲染既有 verdict。
- **数据源**：`/api/campaign` 详情与 `/api/state` 行新增同源 `deliveryGate`、`plan` 投影；live 从 `/api/state` 行进入详情时 `campaignFromPayload` 白名单补齐 `deliveryGate`/`plan`；顶层派生 `canary` 不变。`campaignPlanRows`/`canaryText` 消费 `plan.preset/defaultsVersion/canary/maxFixRounds/maxFixRoundsSource`，`maxFixRoundsSource` 缺失的旧计划显示「旧版默认」，无 `plan` 不显示新行。
- **未验**：真机浏览器走查仍 NOT_EXERCISED（本轮仅自动化 vm 面板测试）。

## 第五轮补充（2026-12-18，W72 原生子代理自动纳管）：只读展示 + 同源动作

- **位置**：组织页每个 active primary 项目负责人卡及项目负责人详情新增「原生子代理（自动纳管）」区（`data-field=org-native-sub`，`data-native-status`）；说明文案固定「项目负责人派生的存活子代理自动归此项目负责人；仅操作管理，不计入 campaign 验收单元。」
- **计数**：显示「存活驻留 N · 正在执行 M」；`status==="ok"` 才显示数字；`unknown/unavailable` 显示「未知」及「未知：无法确认当前存活驻留与正在执行数量。」，**不得显示 0/暂无**；`ok` 且 0 个显示「当前没有存活的原生子代理。」。两者口径不混：`residentCount` 是宿主驻留存活（`activity:"running"`），`executingCount` 是 agent 状态 running（正在执行）。
- **树**：`data-field=org-native-node`、`data-target-id`、`data-parent-id`、`data-depth`；按 `depth` 缩进，显示 `name`（回退 `path`/`id`）、`label`、`mode`、id、状态徽标「正在执行 / 当前未执行」（仅 live 节点），时间可选。只渲染后端投影，**前端不做归属判断**。
- **动作**：仅 `status==="ok"` 且节点 `live!==false` 时启用「发消息」「停止当前轮次」；发消息展开轻量 textarea + 发送/取消，提交中禁用防重复，按项目负责人+target 键控草稿/确认/忙态/提示，~15s 重绘不丢输入焦点（`data-focus-key=native-msg:<projectOwnerId>:<targetId>` 保留）。点停止先出确认框（`org-native-stop-confirm-box`），确认文案「只发送停止当前轮次的请求；不保证立即停止，不级联子代理。」；确认按钮「确认发送停止请求」；成功后提示「已发送停止请求（不保证立即停止，不级联子代理）」，接口只代表 accepted/dispatched，不显示 stopped。成功/失败均有明确提示，动作失败恢复可重试。
- **负载区**：组织页项目负责人卡的「在办」统计/负载区同时显示「受管任务 X｜原生子代理：存活驻留 N / 正在执行 M」（未知显示「未知」），避免在办 0 与存活原生子代理并存误读；**不修改**受管任务/在办/验收分母口径。
- **数据源**：`/api/state`/`/api/projectOwners` 的 `primary.nativeSubagents`；前端 `nativeSubagentsView` 做白名单归一（数值可为 null、去控制字符/本机绝对路径，仅元数据）。动作 POST 到同源 `/plugins/agent-cluster/api/native-subagent/{message,interrupt}`。旧快照缺字段按 unknown 处理，不显示 0。
- **未验**：真机浏览器走查 NOT_EXERCISED；仅 `node --test` + vm 面板源测试。


## 第六轮补充（2026-12-19，W74 价值观页）：纯静态 `#/values`
- 一级页签 4 个：组织｜待决策｜资源｜价值观（`a.ac-tab[data-zone="values"]` → `#/values`，始终可达）；`buildPanelHash({name:"values"})="#/values"`、`parsePanelHash("#/values")` 返回 values；`panelRouteNext` 对 values 静态放行，不读取 state、不发起网络请求、不依赖 `advanced` 开关。
- 页面：hero 速览锚点 + 六张卡（编号/名称/一句话/3–4 可观察行为/1 反例）+ 非折叠「经营审查 · 大规模同构长跑怎么用」区块（经济性 / 单任务工作方式 / 定期审查触发与改进闭环）+ 默认折叠自检 6 问；六卡/反例/自检与 `skill/manuals/values.md` v2 / SKILL v13 逐字或同口径对齐。
- 安全与布局：全部静态文本经 `textContent` 渲染，无 innerHTML、外链或 CDN；右栏窄容器单列、宽窗自适应，最小字号 12px。W74 当时保留的页面顶部常驻红线横幅已由 W89 撤下（见文末 W89 补充），现行红线编辑只在其后的价值观页编辑器内。W74 当时未做真机浏览器走查（NOT_EXERCISED），以 `panel-source` 假 DOM/fetch 测试与 `build_client --check` 为证；现行价值观页已由 2026-12-23 隔离真机 UI 走查覆盖六卡、编辑保存恢复默认与窄屏，自检 6 问仅 DOM（截图未截到自检区），范围与局限见 UI 走查报告。该现行价值观页作为 2026-12-23 价值观入口/终态约束批的一部分已于 08:53 短窗热载（未发版/未 commit、非最终人类验收；回填见文末）。

## 第七轮补充（2026-12-19，W76）：价值观页来源标签对齐 v3/v14

- **仅静态来源标签升版**：`web/panel.js` 与重建的 `lib/client.js` 把 #/values 页 hero 来源文案从「values（v2）· SKILL v13 §0.2」改为「values（v3）· SKILL v14 §0.2 · 六条全部展示」（页面展示的六条/经营审查仍属 §0.2；§0.3 培训节奏是 values 手册新增内容，不在本页展示）。
- **内容未改**：六卡、自检 6 问、经营审查区块的静态数据仍与 `skill/manuals/values.md` v3 的核心六条/自检/经营审查逐字或同口径对齐（W76 仅在 values 末尾追加「把培训变成节奏」）；无新工具/代码开关/硬闸门，仍为软纪律。第六轮及更早各节记录保留为当时基线。

## 第八轮补充（2026-12-19，W77）：价值观页来源标签对齐 SKILL v15

- **仅静态来源标签升版**：`web/panel.js` 与重建的 `lib/client.js` 把 #/values 页 hero 来源文案从「values（v3）· SKILL v14 §0.2」改为「values（v3）· SKILL v15 §0.2 · 六条全部展示」；重建命令 `node dsh-plugin/scripts/build_client.js`，`--check` 通过。
- **内容未改**：values 手册仍 v3，六卡、自检 6 问、经营审查区块的静态数据未变；§0.3 新增的「完结即关闭」属项目负责人自我管理行为纪律（W78 术语统一；必须遵守，非工具/状态机自动硬闸门），不在本页展示，也不新增工具/代码开关/硬闸门。第七轮及更早各节记录保留为当时基线。

## 第九轮补充（2026-12-19，W78）：来源标签对齐 SKILL v16（仅静态标签）

- **仅静态来源标签升版**：`web/panel.js` 与重建的 `lib/client.js` 把 #/values 页 hero 来源文案从「values（v3）· SKILL v15 §0.2 · 六条全部展示」改为「values（v3）· SKILL v16 §0.2 · 六条全部展示」；`node dsh-plugin/scripts/build_client.js` 重建，`--check` 通过。values 仍 v3，六卡、自检 6 问、经营审查区块的静态数据未变。
- **口径**：W78 仅改 SKILL §0.3 定时任务口径、新增零依赖 `lib/values-core.js` 全员共同行为准则基线（planner 节点 prompt 注入，不在本页展示）及 lead.md v3；「行为纪律」术语统一（不新增工具/代码开关/硬闸门）。第八轮及更早各节保留为当时基线。

## 第十轮补充（2026-12-19，W79）：来源标签对齐 values v4 / SKILL v17

- **仅静态来源标签 + 措辞升版**：`web/panel.js` 与重建的 `lib/client.js` 把 #/values 页 hero 来源文案从「values（v3）· SKILL v16 §0.2 · 六条全部展示」改为「values（v4）· SKILL v17 §0.2 · 六条全部展示」；静态说明「软纪律」改为「行为纪律（必须遵守；非工具自动硬闸门）」；`node dsh-plugin/scripts/build_client.js` 重建、`--check` 通过。六卡/自检/经营审查静态内容不变。

## 第十一轮补充（2026-12-19，W79 审阅修正）：来源标签对齐 SKILL v18

- **仅静态来源标签升版（审阅修正）**：`web/panel.js` 与重建的 `lib/client.js` 把 #/values 页 hero 来源文案由「values（v4）· SKILL v17 §0.2 · 六条全部展示」改为「values（v4）· SKILL v18 §0.2 · 六条全部展示」；`node dsh-plugin/scripts/build_client.js` 重建、`--check` 通过。values 仍 v4、lead 升 v4（不在本页展示），六卡/自检/经营审查静态内容不变。

## W81 补充（2026-12-20）：报告入箱态的只读展示

- **标签**：`REPORT_DELIVERY_LABELS` 增 `inbox` →「已入收件箱」，`REPORT_DELIVERY_TONES.inbox="mute"`；报告 chip 的 `data-delivery-state="inbox"`，title「已进入项目负责人收件箱，不推送宿主」；不把 inbox 显示为「已送达」，旧状态文案不变。
- **计数**：`reportCountsOf` 对数组计 `total`，分别计 `failed`、`pending`（仅 `pending|retrying`）与 `inbox`；inbox 单独计数，**不误计入 pending/failed**。摘要对象按同名字段透传（`total/pending/failed/inbox`），`campaignReportCounts` 优先读已有 `campaign.reportCounts` 缓存或回退数组。
- **徽标**：`reportCountsBadge` 文本 `汇报 {total}`，`inbox>0` 追 ` · 入箱 {inbox}`，`failed>0` 追 ` · 失败 {failed}`；属性 `data-reports-total`/`data-reports-failed`/`data-reports-inbox`。title 在 failed>0 为「有 N 条项目负责人汇报未投递给 agent」，否则 inbox>0 为「其中 N 条已入项目负责人收件箱（不推送宿主）」；不称宿主已送达。详情行显示总/失败及 `入箱 N`。
- **范围**：不新增面板 API/业务判断；`web/panel.js` 与重建的 `lib/client.js` 同步，`tests/panel-source.test.js` 覆盖。`data-delivery-state="inbox"` 与 `data-reports-inbox` 等只是 DOM 展示属性。

## 第十二轮补充（2026-12-21）：#/values 可编辑价值观（已随 595b63d 落地并复验；后续称谓统一见 v24）

- **路由与来源**：`#/values` 仍是既有第四页签，不新增页面或独立 GET 路由；来源是既有 `/api/state.values`，`panel.js` 载入 state 时写入 `dock.values`，未取得或形状不可用时以内置默认快照兜底。徽标 `values-source-badge` 按服务端 `source` 显示「内置默认」（mute）或「已自定义」（warn）；`corrupt:true` 显示内置默认并另示「自定义价值观文件不可读，当前已回退内置默认；重新保存即可修复。」工具栏固定说明「保存后只影响之后新组装的节点/受管 lead 提示词；原生成员由 lead 转达。历史证据与账本不改写。」（实际同步面见 `manuals-v3.md`）。
- **编辑**：非编辑态显示「编辑价值观」「恢复默认」；编辑态显示「保存价值观」「取消编辑」。六卡字段 `name`（单行，≤60）、`core`（单行，≤160）、`behaviors[]`（0–8 条，每条 ≤400 的多行输入；可增删）、`counter`（单行，≤160），`id` 固定不可改。相应 `data-field` 为 `value-edit-name/core/behavior/counter`、`value-edit-add-behavior`、`value-edit-remove-behavior`；取消编辑不发请求，丢弃草稿并恢复当前已确认快照。
- **保存**：点「保存价值观」发 `POST /api/values {action:"save",items:<六卡草稿>}`。仅当 HTTP 成功、`ok:true` 且返回 `values` 可归一才更新面板快照、退出编辑并清除草稿；成功通知「价值观已保存，之后新组装的节点/受管 lead 提示词将使用新内容；原生成员由 lead 转达。历史证据与账本不改写。」失败（422/503/网络/响应形状不合法）显示 `values-error`「保存未生效：<服务端 error 或客户端错误>」，保留编辑草稿与之前已确认的旧快照；旧值继续生效，不报成功。
- **恢复默认**：只在 `source:"custom"` 时可点（非自定义时 disabled，title「当前已是内置默认」）；先进入确认态 `values-reset-confirm-row`，点「确认恢复默认」才发 `POST /api/values {action:"reset"}`，点「暂不恢复」取消且不发请求。成功更新为内置默认快照并提示；失败显示真实错误，旧自定义值继续生效。编辑态不显示恢复默认。
- **构建**：`lib/client.js` 仍是 `web/panel.js` 的生成产物，必须用 `node dsh-plugin/scripts/build_client.js` 同步；595b63d 已构建并通过 `--check`，当前 v24 称谓统一后又重建并通过 `--check`。

## W89 补充（2026-12-21）：撤下顶部常驻红线，移入 `#/values` 作为可编辑配置

- **全页顶部横幅撤除**：删除 `doRender` 的无条件旧横幅、旧 `renderStandingRule()`、旧 `.ac-standing-rule*` 样式及旧 `data-field="standing-rule"`；组织/待决策/资源/项目负责人详情/任务钻取不再显示红线。轮询重绘不能把旧横幅带回来；不新增路由或页签。
- **编辑器位置**：`renderValuesPage()` hero 之后、六卡 grid 之前挂唯一 `ac-standing-editor`（`data-field="standing-rules-editor"`），默认查看态显示服务端当前标题/原文（无覆盖为内置默认），来源徽标 `standing-rules-source-badge` 为「内置默认 / 已自定义」。最高优先级效力与「不是技术拦截」定位说明固定展示，DOM 不输出规则 id/version。
- **编辑**：查看态有「编辑红线」「恢复默认」。编辑态（`standing-rules-edit-title` ≤80、`standing-rules-edit-text` ≤2000）只开放标题/原文两个字段，另示固定说明；操作 `standing-rules-save-btn` / `standing-rules-cancel-btn`。取消编辑不发请求，丢弃草稿，恢复已确认快照。恢复默认只在 `source:"custom"` 时启用（否则 disabled，title「当前已是内置默认」），先进入确认区（`standing-rules-reset-confirm` / `standing-rules-reset-cancel`）；取消不发请求，确认才 POST。
- **保存/恢复语义**：点保存发 `POST /api/standing-rules {action:"save",items:[{title,text}]}`（不向人类暴露内部 id），恢复确认发 `{action:"reset"}`。仅 HTTP 成功、`ok:true` 且返回的 `standingRules` 可归一（恰好一条、标题/原文为字符串）才替换 `dock.standingRules`、退出编辑、清除草稿并 `notify`；保存成功通知「常驻红线已保存，之后新组装/新尝试的节点与规划提示词、后续工具状态输出将使用新内容；历史证据与账本不改写。」恢复成功通知「已恢复内置默认常驻红线，之后新组装/新尝试的节点与规划提示词、后续工具状态输出将使用默认内容；历史证据与账本不改写。」失败（422/503/网络/响应形状不合法）在 `standing-rules-error` 显示「保存未生效：<错误>」，保留编辑草稿、已确认旧快照与旧值继续生效，不报成功；恢复失败显示真实错误且旧自定义继续生效。
- **投影与边界**：`panel.js` 的 `standingRules` 归一仅保留 `{source:"builtin"|"custom",items:[{title,text}],corrupt}`，缺失或形状不可用回退内置默认；`corrupt:true` 显示「自定义红线文件不可读，当前已回退内置默认；重新保存即可修复。」这不是新增轮询/SSE 或本地持久化，下一次 `/api/state` 仍以服务端现读为准。历史证据、账本、已组装的提示词不追改。
- **构建与验证**：改 `web/panel.js` 后必须 `node dsh-plugin/scripts/build_client.js` 重建 `lib/client.js` 并 `--check`；W89 真机与自动验证数字见 `docs/implementation/PROGRESS.md` / 日志 / `CHANGELOG.md`。

## 0044 补充（2026-12-22，目标契约 · 待实现验证）

- **默认项目页**：一级默认页改为「项目」；「待决策」保留真人入口。首屏只放项目目标/最多三项业务指标、待处理例外、正在流动的工作、最新证据，并提供打开项目负责人会话。旧 `#/org`、`#/projectOwner`、`#/group` 深链重定向到相应项目/工作详情；被替代的旧组织首页、重复决策卡、空筛选和死代码在迁移回读后删除，不留双轨。
- **统一投影**：项目卡/工作卡与 `/api/state.workbench/workCards/tasks/projects` 使用同一 `WorkCard`/`ProjectCard`（字段见 0044 §5.1/§5.2 及 rest/state 契约的 0044 补充）。`list/view` 与面板不得各算一套状态、owner 或计数。空状态简洁，不把读取失败伪装为空数组。
- **原生会话入口**：项目负责人、常驻 Leader、独立 worker/session、verifier、integrator/reduce、auditor 创建后即在 DSH 原生侧边栏可见，名称包含项目/工作/角色，能辨识运行/等待/受阻/完成并一键打开；subagent 在父会话原生树中可见。完成后会话按任务归档可回查，不因项目页或内部 WorkCard 隐藏。工作卡点击须能定位到对应原生会话（同一 `sessionId`）。
- **项目内视图与诊断**：团队、规则与价值观作为项目内视图；模型、角色手册、容量、DAG、事件与账本进入技术诊断。只保留真实可执行入口；旧「创建」按钮是否由项目页新入口替代、`#/values` 新的挂载位置与项目选择规则，由 0044 面板实现冻结前不开双轨。旧 `/cluster` 预填（§3.1）随收敛删除，不迁移为隐藏别名。
- **项目并行度限额（0045，项目详情）**：项目详情展示默认并行度限额、占用（active/draining 常驻团队，draining 仍计数）与剩余名额，并说明 Session 内 DSH 原生 subagent 不占名额；仅当 `projectCapacity.editable:true` 时提供表单，校验 ≥1 的安全整数后 `POST /api/projects/parallelism`，成功刷新并显示回执；失败保留草稿并显示服务端错误。`editable:false`（配置损坏）时只读提示、不提供表单。字段/状态见 `state-files.md` §4.6 与 `rest-api.md` §5.17；项目并行度限额的真实隔离 UI 两轮已由 2026-12-22 22:04 记录覆盖（默认 5、保存、非法草稿、损坏只读、`over_capacity` 可调高；证据见 `PROGRESS.md`/22 日日志）；真实第 6 队拒绝、真队准入等未验，DOM/单元测试不替代人类验收。
- **待验证**：S1 仅完成投影/首屏部分（工作卡/项目卡、旧深链重定向）；`cluster_task list/view` 尚未共用 WorkCard、`outcomeMetrics` 无生产写入、旧 org/projectOwner/group 渲染与死代码未删、旧 UI 断言仍待迁移，真实隔离 UI 走查未完成。以上任一项不得标完成。

## 常驻团队交办 closeout 只读 UI 补充（2026-12-22，候选实现；2026-12-23 独立代码复审 PASS（无 P0/P1）、隔离真机 UI 走查 PASS（无新 P0/P1；范围与局限见 UI 走查报告）；2026-12-23 08:53 短窗已热载；未发版/未 commit/非最终人类验收）

- **渲染位置**：只有工作卡带 `closeout` 时才渲染 `[data-field="work-closeout"]`，并带 `data-closeout-phase`；有回执时再带 `data-receipt-state`。无 closeout 的旧卡/旧服务端不渲染该区块，既有卡片逻辑不变。
- **标题与标签**：`waiting_final_report` 显示「收口：等待终局报告（交办仍进行中）」；`waiting_follow_up` 显示「收口：等待终局报告 · 追等（交办仍进行中）」（修正旧的「已报待收口 · 等待追等」误导文案）；`reported_waiting_closeout` 显示「收口：已报待收口（交办仍进行中）」；`settled` 显示「收口：交办已收口（<settledState>）」。`watch_timeout` 标签从「初始回合等待超时」改为「等待总超时」，与新的总预算口径一致。
- **只读内容**：等待原因/收口原因、追等轮次 `rounds/maxRounds`、截止时间、终局报告 ID、跳过 Leader 追问原因、收口时间，以及回执的 `deliveryState`（已送达 sponsor / 已抑制（未送达）/ 未送达 / 待投递）、尝试次数与错误。全部经 `textContent` 渲染、来自只读投影；不是验收/授权，也不提供重试、关闭或验收按钮。
- **验证边界**：本轮仅新增 `tests/workbench-dom.test.js` 的 `waiting_follow_up` 来源断言与真实面板 DOM 断言，并重建 `lib/client.js`、通过 `build_client --check` 与定向测试。2026-12-23 修复两处口径：runner hold `lead_turn_running` 与初始 closeout `leader_turn_running` 两个原因码均映射为中性的「Leader 回合仍在运行」；“报告证据 N 条”优先显示落盘 `reportEvidenceCount` 总数（可 >8），仅缺失时回退投影数组长度，并补 DOM 断言。报告存储/回执保留上限 8 不变。2026-12-23 隔离真机 UI 走查 PASS（无新 P0/P1）：覆盖初始 `leader_turn_running` 中性标签、reported/waiting_follow_up/settled/回执态/证据总数 10/只读/legacy 无空挂；running 为合成 oversize closeout 夹具、pending 为人工 `retryable:false` 稳定态，非真实团队终局；DSH 重启/steer、故障注入与 console 未验；证据、范围与局限见 `/tmp/ac-combined-ui-20261223-004212/REPORT.md`；本批已于 2026-12-23 08:53 短窗热载；未发版/未 commit/非最终人类验收（UI 走查不等同人类最终验收）。

## 项目工作台价值观入口与六卡交互补充（2026-12-23，现行；同日 08:53 短窗已热载；未发版/未 commit/非最终人类验收）

- **唯一入口**：项目工作台首屏头部操作区提供「价值观」按钮（`data-field="workbench-values-link"`，title「查看六条价值观、编辑与自检」），点击进入唯一项目内价值观页 `#/values`。项目内不另建重复价值观页或一级页签；旧重复页/页签仍按清理要求删除。
- **返回总览**：价值观页 hero 提供「← 返回项目总览」（`data-field="values-back-workbench"`），点击回到 `#/projects` 项目总览；不在价值观页新增第二套项目切换或写入口。
- **六卡交互**：沿用第十二轮补充的六张卡查看/编辑/保存/恢复默认与 `POST /api/values` 语义；顶部六条速览可按编号跳到对应卡片（`data-value-jump`），查看态展示内置默认或本机已保存的自定义快照并保留来源徽标，编辑态保留草稿与失败错误，保存/恢复成功后才更新面板快照。全部经 `textContent` 渲染，无新增工具、页面或硬闸门；六卡只是行为纪律，不是验收/授权。
- **验证边界**：现有 `tests/panel-source.test.js` 覆盖六卡交互与工作台入口/返回，`tests/workbench-dom.test.js` 覆盖工作台入口/返回 DOM；2026-12-23 隔离真机 UI 走查 PASS（无新 P0/P1）：首屏价值观唯一入口、无旧价值观页签、返回工作台、六卡查看/编辑保存恢复默认、页内自检 6 问（仅 DOM，截图未截到自检区）、窄屏 390×844；范围与局限见 `/tmp/ac-combined-ui-20261223-004212/REPORT.md`；本批已于 2026-12-23 08:53 短窗热载；未发版/未 commit/非最终人类验收；DOM/单测不替代 UI 走查，本轮走查也不替代人类最终验收。

## 2026-12-23 08:53 短窗热载回填（closeout 与价值观入口；未发版/未 commit/非最终人类验收）

- **热载回填**：人类委托人 08:47 批准；审计负责人 08:49 回执其长跑/团队/子代理已收尾无 running，但短窗因 09:00 维护截止 08:59，且其无法单方确认全 profile 0-running；热载前我方 `session_list running=true` 无其它运行会话、`teams.json` 5 active/0 running。08:53:22 备份 `/tmp/ac-pre-hotload-values-constraints-20261223-085322`（85MB）；08:53 对 `include:dsh-agent-cluster` disable→enable，两次 `changed:true`/`application:"applied"`；08:54 回读完成（未跨 09:00）：installed SKILL 从缺失恢复（hash `10d2a6…`、marker 08:53:41）、agent-cluster skill 与更新后的管理基线可见、`cluster_team`/`cluster_task`/`cluster_peers` 可调用；`cluster_task` 首个即时探针短暂 `unknown tool`、紧随重试成功。未 commit/push、未发版、未改 schedule、非最终人类验收；installed SKILL 热载前缺失、根因未查；SKILL 仍 v28，无新 SKILL 版本；此前独立复审/UI PASS 与 P2/局限保持。

## 0045 补充（2026-12-23，候选实现；隔离实测与真机复验已做）：首屏瘦身加载与项目详情懒加载

- **首屏数据源**：进入 `#/projects`（空 hash 的默认项目页）与 `#/values` 时只请求 `GET /api/workbench`，不再拉取完整 `/api/state`；项目页标题为「项目总览」，首屏只显示项目数，项目卡只渲染项目级事实（负责人、主目标、北极星、漏斗、关键指标与摘要状态），不渲染工作/团队/人工计数；隐藏项目区仅在确有已删除项目卡片时渲染。`#/decisions`、`#/resources`、`#/task` 深链以及需要完整数据的旧视图才补拉 `GET /api/state`（`fullStateLoaded` 标记）；切回项目/价值观页后回到轻量路径。初始 `#/values` 同样不拉全量。手动刷新项目页走同理，已有打开项目时后台刷新列表与详情。
- **项目详情懒加载**：列表项目（`summary:true`）点击后请求 `GET /api/workbench/project?id=<id>`，期间渲染详情加载态（`data-field="workbench-detail-loading"`，带「返回」）；成功用完整 `ProjectCard` 替换缓存、清除 `summary:true`；详情加载失败渲染错误态（`data-field="workbench-detail-error"`、`role="alert"`、`data-field="workbench-detail-retry"` 重试与返回）。返回列表取消在飞请求（seq）。对旧服务端/回退全量路径中已完整加载的项目，点击不再重复请求。
- **刷新与缓存**：列表刷新优先展示已缓存详情，避免详情闪回摘要；详情刷新失败保留上次详情并显示紧凑提示（`data-field="workbench-quiet-error"`，文案含「已保留上次详情」）；隐藏/恢复/并行度保存成功后按轻量路径回读（隐藏/恢复回列表、并行度刷新详情），撤销/更任负责人失败走 `reloadCurrentDock` 重新判断当前路径；不再为这些动作默认回拉全量。
- **座位角标**：`loadSeat` 改读 `GET /api/workbench/seat` 的 `seat.{attention,running,campaigns}`；tone/meta/tip 旧公式保留，返回缺 `seat` 或失败时保留既有角标错误提示。仍按既有 `SEAT_POLL_MS` 轮询（单次请求 `dedupe:false`），不新增轮询频率。
- **兼容回退**：`GET /api/workbench` 响应明确不是本契约（无 `workbench` 自有属性等）或 HTTP 404/405 时，自动回退一次 `loadState` 并标记 `workbenchLeanFallback`，旧服务端/旧测试桩继续工作；标志保持到下次重新加载，后续刷新不再先打 lean。403/500 等权限或服务错误照常显示，不伪装成旧服务端。`loadSeat` 404/405 同样回退 `/api/state` 角标并记住旧服务端。lean 响应落地前校验当前路由仍是 `projects`/`values`，不覆盖已切到 `#/decisions` 等路由的全量数据。旧 `/api/state` 与完整路径保留。
- **验证边界（2026-12-28 更新）**：`tests/workbench-dom.test.js` 覆盖项目总览首屏、懒加载/失败重试/返回、刷新保留详情、深链补全量、seat、旧服务端回退与 seat 回退、跨路由竞态；`tests/server.test.js` 覆盖 `/api/workbench` 不调用 `stateCore`/`engine.list`、仅回读注意力项、项目级摘要与摘要索引状态。隔离实例（生产状态副本）真机走查：首屏 3 张项目卡；其中 2 张显示「有受阻工作」、1 张显示「进行中」，北极星/漏斗/关键指标正常，已有隐藏项目显示可恢复；浏览器资源计时 `/api/workbench` 约 43–62ms（旧服务端同一状态副本 5.4–7.6s）；全程未拉 `/api/state`。未真机覆盖：详情加载中/错误/重试、并行度保存、负责人保存/撤销/更任、窄视口、深链、旧服务端真实回退、座位角标独立挂载。证据、字节/耗时与剩余边界见 `docs/implementation/workbench-first-screen-lean-loading.md`；当前改动尚未热载/未最终人类验收。
