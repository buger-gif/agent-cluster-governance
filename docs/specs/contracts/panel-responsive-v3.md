# 面板响应式 / 可访问性 / 大 DAG 契约 v3

范围：`dsh-plugin/web/panel.js` 的展示层收口（W5-C2b）。
本文只约定**断点、尺寸、键盘、聚合与截断、证据徽标**，不改变信息架构与同源数据来源；
信息架构见 `docs/specs/contracts/panel-v3.md`，投影口径见 `docs/specs/contracts/panel-projection-v3.md`。

## 1. 断点与布局（真实 CSS `@media`，不做 JS 断点计算）

| 视口 | 节点区布局 | 规则 |
| --- | --- | --- |
| `<640px` | 泳道**纵向列表**（每列整宽堆叠），不画依赖边线 | 列 `min-width:0`；节点卡 `min-height:48px`；按钮/操作行允许换行 |
| `640–959px` | 四列泳道**可控横向滚动**，每列 `flex:0 0 160px; min-width:160px` | 滚动容器为 `.ac-lanes`（`overflow-x:auto`）；不画边线，依赖看卡片「← 上游」按钮 |
| `>=960px` | 四列网格 `grid-template-columns:repeat(4,minmax(160px,1fr))` | 绘制 SVG 依赖边线 |

- 断点全部写在 CSS 的三段 `@media` 中，面板不做 `window.innerWidth` 计算布局；JS 的 `resize` 只用于重算已绘制边线坐标。
- 面板根元素 `.ac-root{overflow-x:hidden;max-width:100%;min-width:0;min-height:0}`，任何一档都不出现**整页横向滚动**。
- 窄屏下 `.ac-head` / `.ac-tabbar` / 操作按钮行允许换行；`.ac-facts`、`.ac-form-grid`、`.ac-constraint-grid`、`.ac-manual-grid` 退化为单列。
- `.ac-dag-note` 在 `<960px` 显示窄屏说明；`>=960px` 隐藏。

## 2. 尺寸与可读性

- 正文（`.ac-sub`、卡片标题/正文、`.ac-inline-note`、`.ac-warn-note`、`.ac-question-text`、`.ac-empty-title` 等）`font-size:12px`。
- 辅助信息（`.ac-card-meta`、`.ac-node-meta`、`.ac-lane-head`、`.ac-badge`、`.ac-section-title`、`.ac-mono`、`.ac-count` 等）`font-size:11px`。
- 可点击目标（`.ac-tab`、`.ac-btn`、`.ac-input`、`.ac-select`、`.ac-textarea`）最小高度 `24px`；节点依赖按钮 `.ac-node-dep` 最小 `24×24px`。
- 长 revision / hash / 路径：可换行处 `overflow-wrap:anywhere;word-break:break-word`（`.ac-inline-note`、`.ac-kv-line`、`.ac-constraint-text`、`.ac-question-text` 等）；单行 id 用 `.ac-mono` 的 nowrap + ellipsis，不撑破容器。
- 次要文字使用 `--dsw-alias-text-secondary`（无主题变量时回退 `#5b6475`），不再使用过淡的 tertiary 灰。

## 3. 键盘与可访问性

- 顶部四区 tab（W61 起：组织 / 项目负责人详情 / 待决策 / 资源）与详情页签为原生 `<button role="tab">`，容器 `role="tablist"`，选中项写 `aria-selected="true"`；`Tab` 可聚焦，`Enter/Space` 由原生按钮触发。W61 的项目负责人切换器 `project-owner-switcher` 同为 `role="tablist"` + 每个 `project-owner-switch` 原生 button `role="tab"`/`aria-selected`；状态 chips `project-owner-filter-status-btn` 与「展开全部/收起」`leaf-toggle-all` 为原生 button + `aria-pressed`/`aria-expanded`；任务折叠 `detail-task-toggle` 带 `aria-expanded`。
- 节点卡（`role="button"` + `tabindex="0"`）已支持 `Enter/Space`；任务卡、统计格、行按钮均为原生 `button`。
- 所有可交互元素有 `:focus-visible` 描边（2px，`outline-offset:1px`），覆盖 tab、输入、卡片、节点、统计格。
- **Esc 关闭最近一层**：确认态（删除/取消任务）→ 批准范围编辑器 → 节点检查器 → 泳道聚焦，逐层关闭；只改展示状态，不提交、不删除业务数据（`closeTopLayer` / `onDockKeydown`）。批准没有确认态，Esc 不承担「取消批准」。
- **单击批准**：「批准当前范围」**单击即直接** `POST /api/approve`（W12b；人类身份由服务端 `ActorContext` 判定），请求期间按钮 `disabled`（`dock.approval.busy = requestId`）防重复提交；**不再有「确认批准？」二次点击/4 秒超时**。
- **其余破坏性动作仍二次确认**：删除（`确认删除？`）、放弃（`确认放弃？`）、取消任务（`确认取消？`）为 4 秒内二次点击才发请求；超时恢复原文案。
- `@media (prefers-reduced-motion:reduce)` 关闭边线/卡片/节点/连接指示的 transition 与 animation。

## 4. 大 DAG：聚合、未展开与截断

- 四列泳道按 phase/组聚合（执行 / 集成 / 验收 / 审计），图例给出各组当前展示计数。
- 节点窗口固定 `NODES_MAX = 150`：分组用 `pmGroupTopology(dock.nodes, NODES_MAX)` 计算，图例显示
  `未展开 N 个（截断原因：节点窗口 150；已加载 x / 共 y）`；`加载更多` 只追加窗口，不改变全量分母。
- 边线预算 `MAX_EDGES = 160`：超出时只绘制前 160 条，并在 `.ac-edge-note` 显示
  `边线截断：共 N 条依赖，只画前 160 条（MAX_EDGES），其余 M 条未绘制；可用筛选或聚焦收窄。`
- 固定文案：`验收分母 = 全量 units（固定为 N 个单元；筛选、加载更多都不改变分母）`；
  节点页签标题在有筛选时写 `当前筛选（节点列表）`，否则 `节点列表（全量窗口）`。
- `<960px` 不绘制边线（`display:none`），依赖关系通过节点卡片的「← 上游」跳转查看。

## 5. 证据与状态徽标

- 产物四态（颜色 + 中文文字，`data-status` 带英文枚举）：
  `available` → 可用（ok）、`missing` → 缺失（bad）、`changed` → 已变更（warn）、
  `contentExpired` → 内容过期（warn）；未知状态 → 未知（warn），不把缺失当通过。
- 历史验收：存在 `acceptedVersion` 时标题旁显示「当时版本已验收」徽标，正文仍注明「当时版本 X 已验收（不代表当前版本）」。
- 约束卡：`delivery` 显示「投递：已投递/待投递/失败」徽标（`data-delivery`），`ack` 显示「回执（ack）已确认」徽标，`stale` 显示「旧版本（stale）」徽标。

## 6. 待决策计数一致性

- `attentionNumber()`：明细已加载时用 `attentionLoadedCount()` 对下方列表逐条计数（可操作 approvals + questions；无明细的 fallback 卡按 1 计），未加载时才回退服务端 `attention.actionable` 或 `PM.attentionCount`。
- 因此窄屏/宽屏标题 `待决策（n）` 与列表条目一致；空态（`当前没有需要你决定的事`）与错误态（`待决策明细加载失败：…` + 重试）均有明确文案。

## 7. 测试与构建

- 静态契约：`tests/panel-source.test.js` 追加 8 组断言，覆盖三档断点、`min-width:160px`、`font-size:12/11px`、`min-height:24px`、`overflow-x:hidden`、`focus-visible`、`prefers-reduced-motion`、Esc 逐层关闭、DAG 截断、四态徽标、全量分母/当前筛选、待决策计数。W61 起该文件覆盖组织页与项目负责人详情页（四 tab、切换器、状态 chips、详略展开、leaf 展开/收起、离职记录、空态、懒加载并发 ≤4/去重/缓存/签名失效/重试、XSS 夹具、sessionStorage 恢复）以及红队终检回归（首屏失败错误条、加载骨架不误报 0 位、`supervisorArchiveCorrupt` 损坏提示、签名各字段变化失效、失败缓存防循环 + 手动重试、折叠含嵌套任务跨重绘保持、200/250 截断两页 + leaf、恰 200 边界、恶意文本仅文本无 `IMG`/`SCRIPT`/`on*` 及 `orgProjectOwnerName` 去硬编码），旧断言随新 IA 迁移。**W63 最终口径**：该文件 **150 pass / 44 suites**（W62 为 143；W63 新增 7 条（5 条主项——注意力口径、隐藏表损坏防御、终态摘要单行、去噪音回归、视觉基线；2 条终版回归——R1 七种折叠显式 ARIA、R2 坏种子归档成功当帧清除损坏提示）；另迁移多条旧断言：状态 chips 改为 6 个含「已结束」、默认 `open`、occupancy 不可用整行隐藏等），`panel-model.test.js` **96 pass / 21 suites**；全量 `bash dsh-plugin/scripts/gate.sh --quick` 最终 **1480 tests / 70 suites / 1480 pass / 0 fail**；`lib/client.js` 重建 **636795 bytes**（18:56）。
- 交互契约（W12b）：追加 3 例——源码断言「批准单击直接提交且不存在 `确认批准？`、删除/放弃仍二次确认」；VM+DOM 断言单击「批准当前范围」只 `POST /api/approve` 一次（busy 防重）；无 `dock.detail` 时问题卡选项目标按传入 campaign `POST /api/answer`。
- 修改 `web/panel.js` 后 `node scripts/build_client.js --check` 会报告 `lib/client.js` 与源不一致——这是预期；由 C3 统一重建 `lib/client.js`，本单元不改构建产物、不跑 gate。

## 8. 兼容性

- 保持 C2a 全部功能与中文文案（W61 起四区：组织（原「任务」，默认）/项目负责人详情/待决策/资源；旧全局任务列表与新建入口保留在项目负责人详情页的技术细节内；审批三按钮、约束 CRUD、创建流程、历史页签、SSE/轮询降级）。
- 构建契约不变：仍通过 `__AC_PANEL_MODEL` 注入投影层；面板仍为单文件 IIFE、原生 DOM、零第三方依赖。

## 9. W61 组织页 / 项目负责人详情响应式补充（0016，2026-12-17）

- 两个组织页面都在 343px 右栏内 `min-width:0`、无整页横向滚动：`.ac-orgpage{display:flex;flex-direction:column;gap:12px;width:100%;min-width:0}`；项目负责人卡网格 `.ac-org-projectOwners{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,300px),1fr));gap:12px;min-width:0}`（宽屏多列、窄屏单列自动换行，不写 JS 断点）。
- 切换器 `.ac-org-switcher`、状态 chips `.ac-org-chips`、任务头与 leaf 头均为 flex-wrap；搜索框 `flex:1 1 180px;min-width:120px;max-width:100%`；任务标题 `flex:1 1 150px;min-width:0`；objective/摘要 `word-break:break-word`，超长文本先按模型/面板截断（objective 80/160 字、节点摘要 60/120 字、leaf 摘要 140 字、未归口标题 70 字、leaf 所属任务 objective 60 字）再由 CSS 断行/省略，title 保留全文；不撑破右栏。
- 触控目标：W61 的切换器、chips、链接、展开/收起、重试按钮最小高度沿用 `.ac-btn`/`.ac-tab` 的 24px 与既有 `:focus-visible` 描边；单行 id/短会话链用 `ac-mono` 不换行、不撑破卡片（W63 起组织首页与详情默认视图不再显示原始/短 ID 或短会话链，仅保留纯文案与统计）。
- 大节点列表：组织页节点行是紧凑行（非泳道 DAG，不绘制边线、不受 `NODES_MAX=150` 泳道窗口约束）；单任务最多取 200 个节点并显示截断提示，并发 ≤4。第二页默认展开非终态、折叠终态以控制首屏高度；leaf 默认 8 条。
- 终检补充（W61 红队终检后）：首屏 `errorBanner`/损坏提示、`skeleton`「加载组织名册…」与「正在加载组织名册…」说明文字在两页/343px 下同样 `word-break:break-word`、不撑破右栏；过 200 节点的 `org-nodes-truncated`「已显示 X / 共 Y（单次上限 200）」显示在节点容器末尾、`leaf-truncated-note` 与 `leaf-count`「末端工作 · 已加载 N 条…（非全量）」可换行；折叠区展开态仅内存保持（`dock.orgFolds`），不影响断点/字号/触控目标契约；工作区名按 basename/`workspaceName` 通用显示，不做硬编码别名（旧截图中的中文别名不再出现）。
- 改动只增补 W61 CSS/JS 与重建 `lib/client.js`，未改变 §1 泳道断点、§2 字号、§5 徽标、§6 待决策计数口径。

## 10. W63 注意力分离与中性视觉基线补充（0018，2026-12-17；supersedes 与本节冲突的 W61 描述）

- **视觉基线**：`orgW63Css()` 将中性 token 限定在 `.ac-root`（白底 `#ffffff`、弱面 `#f7f7f8`、细边 `rgba(0,0,0,.08)`、三级文字 `#1d1d1f/#6e6e73/#86868b`、accent `#2563eb`、warn `#8a5300`、danger `#d70015`；卡片圆角 14px、控件 8px、轻阴影、正文 13px/1.5）。warn/danger 仅用于受阻/失败/危险，完成、在岗、历史终态用 mute 中性徽章，主按钮/激活 tab 用深色 `#1d1d1f`；不引入第三方 CSS/JS、CDN `<link>`、`@import url` 或外部字体。样式只追加，不改变 §1 泳道断点、§2 字号、§5 证据徽标、§6 待决策计数口径。
- **卡片与留白**：`.ac-body` 内边距 `18px 20px 32px`、组织页/详情 `gap:20px`、卡片间距 16px；项目负责人卡网格 `.ac-org-projectOwners` `repeat(auto-fill,minmax(min(100%,300px),1fr))`、`gap:16px;align-items:start`，343px 右栏为单列、宽屏多列，不写 JS 断点；卡片按内容取自然高度，0 在办卡不得被同行高卡拉伸留白。0 在办卡 `.ac-org-projectOwner.is-idle` 紧凑：0 任务只一行淡灰「暂无任务」；0 在办但有已结束只留统计行（如「在办 0 · 已结束 Z」）与默认收起的历史摘要折叠，不显示「当前无在办任务」空提示，不铺目标/节点/任务卡。
- **已结束摘要**：卡内「最近已结束」与未归口/历史监工的终态一律 `.ac-org-ended-row` 单行安静样式——可见只有三节点：标题 `.ac-org-ended-title`（`flex:1 1 0%;min-width:0;white-space:nowrap;overflow:hidden;text-overflow:ellipsis`）、短暂时间 `.ac-org-ended-meta`（nowrap）、中性状态徽章（nowrap）；units/完整时间/验收结论只在悬浮提示，不进窄屏正文。详情收起终态 toggle `flex-wrap:nowrap;min-width:0`，标题省略，验收 `.ac-org-ended-verdict{display:none}`，≤520px 隐藏 `.ac-org-ended-meta`，保留标题、状态徽章与展开箭头可点；`detail-task-toggle.title` 含完整提示。≤520px 媒体查询收紧内边距；终态详情行默认收成单行摘要、非终态默认展开，与 W61「默认展开非终态」一致；W61 的「5 个 chips」不再适用（W63 为 6 个：在办/已结束/受阻/全部/已完成/已取消），chips 行保持 flex-wrap，触控目标沿用 `.ac-btn`/`.ac-org-filter-chip` 最小高度与 `:focus-visible`。
- **占用去噪**：无真实 `busy/idle` 数据时不渲染占用行（`org-project-owner-occupancy`/`project-owner-occupancy` 整行省略），不显示「占用：未知」，因此不占首屏高度也不会误导窄屏用户；真实数据恢复时按既有行样式重绘。
- **身份与去噪**：身份行仅「在岗项目负责人」，超长工作区名由 `word-break` 换行；仅详情头 `project-owner-detail-session-link`（「打开项目负责人会话 ↗」）保留会话链接，窄屏随头部 flex-wrap 换行，不撑破右栏；节点行（`org-node`/`detail-node`）与末端工作 `leaf-item` 不再有「会话 ↗」/「执行体会话 ↗」链接，减少窄屏拥挤；末端工作「所属任务」只显示 objective 截断 60（无 objective 仅「所属任务」），不显示任务短 ID；详情任务 meta 不显示短 id，终态单行标题由 `ac-org-detail-task-title` 截断/换行；历史监工/离职记录去掉短 sessionId/短链，只保留角色/标签/统计/时间，窄屏更短且不暴露原始标识。
- **经济口径块**：组织首页不渲染 `economy-block`（无论是否 advanced），首屏少一块长文本；只在项目负责人详情 → 展开技术细节后出现一个，其既有多行文本换行/宽度规则沿用 W60，343px 下不横向溢出。
- **状态徽标**：节点行与 leaf-item 的状态徽标统一中文 `statusLabel`（长度可能略长于英文原值），徽标随行 flex-wrap 换行，不撑破右栏。
- **图标片与强调色**：项目负责人卡/详情头部 `.ac-org-project-owner-tile` 为浅灰 40px 圆角图标片，≤520px 缩为 36px；`accent #2563eb` 只用于选中/焦点/链接，不做大面积底色；warn/danger 仅用于受阻/失败/危险，完成/在岗/历史终态为中性灰。
- **损坏表/去噪提示**：`uiHiddenCorrupt=true` 的非重试型提示 `errorBanner` 在 343px 下随 `.ac-body` 换行不溢出；技术细节已展开时它位于 `project-owner-tech-body` 内且整页只一条。去噪后节点行/末端工作不再带任务短 ID 与逐行会话链接，终态摘要只留标题/时间/徽章，长标题省略显示并靠 `title` 悬浮提示兜底。
- **折叠显式 ARIA（R1）**：7 种组织折叠（`project-owner-ended:<key>`/`archived`/`unassigned`/`unassigned-ended`/`legacy`/`legacy-ended:<session>`/`legacy-ended-groups`）的 `details` 与 `summary` 均显式 `aria-expanded="true"|"false"`，随初始 `open` 恢复、点击 `toggle` 与追加 `summary` 同步，不依赖轮询重绘；读屏/触屏可感知展开态。
- **披露**：W63 已经本地 `gate --quick`（终版 1480/70 全绿，panel-model 96 / panel-source 150）与源码/CSS 静态断言验证，并完成隔离实例（isolated-smoker）真机走查：首轮主项全部 PASS（R1/R2 微修前），终版定向真机复验通过：宽屏 1440×1000 选中项目负责人卡自然高度约 674 全貌完整、1440×900 需约 51px 滚动看最底按钮；三卡顶对齐（0 任务约 348×162 仅淡灰「暂无任务」，0 在办约 348×207「在办 0 · 已结束 8」+ 默认收起「最近已结束 8 条」无空提示）；窄屏无横向溢出；0 在办展开 3 条已结束预览均约 34px 严格单行，跨约 25 秒实时轮询保持展开、收起重开正常；economy 只于详情展开技术细节后 1 处；坏 `ui-hidden.json` 首页与详情完整红色非重试提示，归档确认后服务端重写合法 `version:1`/`0600`、恢复空表三卡恢复无警告；三点菜单/ellipsis 在当前组织/详情 DOM 不存在，记为 NOT_EXERCISED（非回归）。走查发现两项残留 R1（折叠缺显式 ARIA）/R2（归档成功后坏表提示滞留到下一 tick），w63-impl 已修复并各补 1 条回归（R2 成功分支当帧清 `uiHiddenCorrupt` 并重绘）。**终版定向真机复验（isolated-smoker，636795B，隔离实例 PID50036 已清理）R1/R2 均 PASS**：R1——七种组织折叠（B/未归口/历史/归档）的 `details`+`summary` 显式 `aria-expanded` 均 false→true→false，34px 严格单行并跨轮询保持未回退；R2——坏种子点归档确认当帧 cards=2、红损坏提示 0、绿色成功通知 rect=[300,28,1115,30]、bottom=58≤900、`inViewport:true`、`position:sticky`（截图 v4-05-r2-hotfix-green-notice-visible-1440.jpg），约 4.0s 自动消失；真实点恢复→cards=3、red=0、绿色通知同样视口内可见（v4-06），服务端 `hiddenWorkspaces:{}`、`uiHiddenCorrupt:false`；恢复后桌面三卡正常（W162/A674/B207 自然高顶对齐），390×844 三卡宽 281、无横向溢出（v4-08/v4-09）；高级技术区 raw=0 结论仍成立；三点菜单/ellipsis NOT_EXERCISED 保留。**通知可见性 sticky 热修（终版 636795B；较上一版仅增该规则与 panel-source 静态断言）**：`orgW63Css()` 顶部追加 `.ac-root-page > .ac-notice{position:sticky;top:8px;z-index:40;box-shadow:0 4px 14px rgba(0,0,0,.10);margin-top:0}`，保证坏种子归档（cards=2）与恢复（cards=3）后的绿色成功通知留在视口内；`panel-source` 150 pass、`panel-model` 96 pass、gate 1480/70 不变。W64 不在本提交。

## W64 补充（2026-12-17，0019 组织页响应式与主题）
- W64 新目录条/目录筛选/事业群专属页/五层卡全部沿用 W63 `.ac-root` 中性 token（白底、浅灰弱面、细边、深色激活、accent 仅焦点/选中/链接、warn/danger 仅语义）；CSS 独立追加，不覆盖 W63 规则。桌面按「S4 在岗 → S3 在办任务 → S1 节点」主视线，S5 压一行静态卡，S2/底座/协作动态 `<details>` 默认收起一行摘要；卡片自然高度顶对齐，无空数据不挂空卡。小屏/窄屏单列堆叠、无横向溢出，长标题省略并留 `title`；silent ARIA：`details`/`summary` 保留显式 `aria-expanded`（W63 R1 规则对 W64 折叠同样适用），新按钮可键盘操作。终版 `lib/client.js` **838189 bytes**（W65 后；SHA-256 前缀 `966a00c1ef7838c94de3c612`；HEAD `3f9868b` + 未提交工作树）；隔离真机 W64 `#/org` 快照/事业群页/协作动态/底座与隐私热修已走查（见 `PROGRESS.md`/`0019 §10`）；W64/W65 live 已隔离走查（含隐私热修），窄屏等未逐项真机项见 `0020 §9` 与 `PROGRESS.md`。

## W65 补充（2026-12-17，0020 人类委托人案头）
- **桌面 ≥980px**：`.ac-desk-grid{display:grid;grid-template-columns:minmax(0,1.6fr) minmax(260px,1fr);gap:14px;align-items:start}` 两栏（左待拍板四桶，右最近拍板）；案头位于 tabs 与 body 之间、组织板之前，首屏常驻，不遮挡 tabs/notice。**<980px（max-width:979px）**：单列 `minmax(0,1fr)`、gap 10px，待拍板在前、时间线在下。**<720px（max-width:719px）**：`.ac-desk` padding 10px、单列，按钮 flex-wrap、长模板 `<pre>` `white-space:pre-wrap; overflow-wrap:anywhere`、ID 长串换行，无横向溢出；时间线项整行可点、键盘 Enter/Space 触达。复制失败的「请手动复制」提示在按钮内联/`aria-live="polite"` 可见，不依赖 toast。窄屏保留所有签字入口与复制按钮，不隐藏关键动作。
- **视觉**：自有 `deskW65Css()`（`panel.js` L11271）仅 `ensureStyle` 追加一次；沿用中性白/#f7f7f8 弱面/rgba(0,0,0,.08) 细边/#1d1d1f,#6e6e73,#86868b/蓝 #2563eb/琥珀 #8a5300/红 #d70015；card radius 12、控件/回复 8、13px 正文/12px 模板等宽 `ui-monospace,SFMono-Regular,Menlo,Consolas,monospace`、`user-select:text`；无渐变重阴影/无第三方字体/CDN。已过期/停批提示用 warn/danger 语义，不夸大 ack 自动续跑。复制模板只用于 report/ack 确认回复（不自动 ack、不发 `/api/control`）；过期 P0 到期仍保留模板/复制/面板确认，只在卡面标已过期。测试：`panel-source.test.js` **170 pass**（W65 起 +882 行；含过期 unacked/旧 null DOM、fallback 多 P0、三路复制、时间线窄屏顺序与断点/无横向溢出 CSS/ARIA 断言），`panel-model.test.js` **146 pass**，`panel.test.js` **5 pass**，W65A 合计 **321 pass**；全量 `bash dsh-plugin/scripts/gate.sh --quick` **1561 tests / 1561 pass / 0 fail / 82 suites**；`lib/client.js` 终版 **838189 bytes**。真机：W65 复制三路径 PASS（clipboard API 用打桩替身，非 OS 剪贴板端到端）；W64/W65 live 隔离走查通过；**最终隔离 smoke（838189 B，SHA-256 前缀 `966a00c1ef7838c94de3c612`；HEAD `3f9868b` + 未提交工作树）：V2 fallback PASS（内存 fetch 拦截移除 decisionDesk + 合成夹具后真实刷新；敏感标题净化、gate-blocked 待回执卡复制/确认/看任务与 duty-only 提示均验证）；V1 最终 live 部分 PASS（r385 待回执卡 NOT_EXERCISED：旧版已在隔离克隆确认，最终快照 counts.ack=0，非产品 FAIL；830018/831623 曾 PASS）；V3 375px 窄屏 NOT_EXERCISED（真实浏览器无法精准模拟，时间窗内未硬凑；桌面无横向溢出不能替代），390px 同样未逐项真机；仅静态 CSS 断言，不冒充真机通过**。证据 `/tmp/ac-w65-20261217-213338/evidence/REPORT-final-838189.md`、`final-fallback-assertions.json`、`final-state-r385-fixture2.json`。 红队 `w65-redteam` 复核结论：**关闭**——P0-1/P1-1/P2-1 全闭环，lead 两处补充（过期 ack、W64 隐私）正确，无新增必须修缺陷；红队亲跑 `panel-model.test.js`+`panel-source.test.js` **316 pass**（不含 `panel.test.js` 5 条；三者合计 321 与 lead 全量 gate **1561 tests / 82 suites** 一致）。
