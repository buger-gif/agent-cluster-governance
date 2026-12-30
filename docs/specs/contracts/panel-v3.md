# 面板契约 v3（原生 DOM · 项目工作台）

面板是「集群治理」入口的只读观察与真人操作界面：默认项目总览（`#/projects`）、价值观页（`#/values`）、人类案头/资源/诊断与任务详情（历史路由保留供深链与诊断）。面板只做展示与同源 POST，不做业务判断；agent 不能代签审批/验收。

## 1. 信息架构（现行）

- 默认页 `#/projects`「项目总览」：项目卡、目标/北极星/漏斗/关键指标、负责人、隐藏项目恢复区；右上「价值观」入口进入唯一项目价值观页。项目详情按需加载。
- `#/values`：查看/编辑六条价值观与常驻红线；提供返回项目总览；不新增重复价值观页或一级页签。
- 人类案头（`#/decisions`）：签字/确认/拍板/验收 + 最近拍板；待决策、待确认、可回执卡按模型桶展示，通过直接面板按钮处理（「去面板签字」「面板确认已读」「去面板回答」等）；报告/问题/审批不再提供复制回复或引导调用旧工具的模板；验收卡保留人类自然语言草稿复制（不自动提交、不代签）。
- 项目/任务详情：概览、依赖泳道、节点、约束、历史（账本/事件）等只读视图；终态只读。
- 资源/诊断（`#/resources`）：模型强度、角色手册、并行度、实例信息与诊断；诊断区默认折叠、展开状态只存内存。
- 工作台首屏与价值观页只请求轻量 `GET /api/workbench`（+ 已打开的 `/api/workbench/project`）；`#/decisions`/`#/resources`/`#/task` 等旧完整视图才补拉 `/api/state`。旧服务端（404/405/响应形状不符）自动回退一次 `/api/state` 并记住回退状态。

## 2. 数据来源与刷新

- 项目总览：`GET /api/workbench`（项目级摘要，不构建完整 `workCards`）；项目详情：`GET /api/workbench/project?id=<id>`（懒加载）；座位角标：`GET /api/workbench/seat`。
- 旧接口 `GET /api/state`、`GET /api/campaign`、`GET /api/projects`、`/api/constraints|revisions|models|manuals|values|standing-rules` 仍供完整视图/诊断；SSE `GET /api/stream` 优先，失败降级轮询。
- 面板只发出同源 POST：审批/回答、报告 ack、归档/解档/放弃、预算调整（仅人类/续额）、并行度、隐藏/恢复项目、价值观与红线保存/恢复、原生子代理消息/中断等；写路由的成功/失败按真实返回展示，不乐观宣告成功。

## 3. 项目总览与详情

- 项目卡展示项目级事实（负责人、主目标、北极星、漏斗、关键指标与摘要状态）和项目自带的隐藏/恢复入口；不渲染伪造的计数或空卡；0 在办/无数据有明确空态。
- 点击摘要项目卡 → 详情加载态 → 用完整 ProjectCard 替换缓存；失败显示错误态与「重试/返回」；返回取消在飞请求；列表刷新优先展示缓存详情，详情刷新失败保留旧详情并紧凑提示。
- 项目详情包含：负责人管理（更任/撤销/已结束清理等可由人类在面板操作，项目负责人也可在会话中用 `cluster_user_action` 的 `revoke_project_owner`/`rebind_supervisor` 在用户当前回合明确要求下完成）、并行度限额表单（仅 `projectCapacity.editable:true`；非法草稿保留并显示服务端错误；损坏配置只读提示）、隐藏/恢复项目卡、工作卡与关闭收口信息；不提供直接改业务状态的后门。
- **关闭收口只读区块**：工作卡带 `closeout` 时显示 `[data-field="work-closeout"]` 与 `data-closeout-phase`，并在有回执时带 `data-receipt-state`。phase 标签：「等待终局报告（交办仍进行中）」「等待终局报告 · 追等（交办仍进行中）」「已报待收口（交办仍进行中）」「交办已收口（<settledState>）」；`watch_timeout` 显示「等待总超时」。内容含等待/收口原因、追等轮次、截止、终局报告、报告证据条数（优先落盘 `reportEvidenceCount`，可 >8）、跳过 Leader 追问原因、收口时间与回执 `deliveryState`（已送达/已抑制/未送达/待投递）、尝试次数与错误。全部只读、纯展示，不提供重试/关闭/验收按钮；不是验收或授权。
- **原生子代理只读区**：`status:"ok"` 才显示存活/正在执行数量；未知不显示 0；动作仅对 `live!==false` 的节点开放，需确认后发同源 POST，回执只表示 accepted/dispatched，不保证立即停止、不级联；草稿/忙态按 owner+target 隔离，重绘不丢焦点。

## 4. 价值观与常驻红线

- `#/values` 顶部六条速览可跳转到对应卡；六卡可查看、编辑（`name/core/behaviors[]/counter` 约束见 `state-files.md`）、保存、取消、恢复默认；来源徽标区分「内置默认/已自定义」，`corrupt:true` 明确提示已回退内置且可重新保存修复。保存成功只更新面板快照；失败保留草稿与旧快照。
- 红线编辑器同一页面内，只开放标题/原文两字段；来源徽标与恢复默认同价值观；保存/恢复语义与错误文案按服务端返回，不伪造成功。
- 红线保存只影响之后新组装的受管角色提示词上下文（项目负责人、团队 Leader、任务节点/执行体、原生工作子代理）与面板显示；跨区临时会话、ordinary 与 preOwner 不注入。完整效力/定位说明只留在面板帮助与文档，不宣称技术拦截。
- 价值观保存只影响之后新组装的各角色 core 价值观短句上下文；完整解释/可观察行为/反例只留在面板与 values 手册。
- 通过 `POST /api/values`、`POST /api/standing-rules` 写入运行期共享覆盖层；只影响之后新组装的提示词上下文，不追溯历史证据/账本。

## 5. 案头与人类确认

- 案头模型（live/fallback）：live 仅在 `state.decisionDesk.version===1 && ready===true` 且形状完整时整体消费；否则 fallback 由 attention、未确认 P0 报告与 duty 升级态派生，不把缺失数据写成「没有待办」。
- P0 可确认/已过期语义：过期不会隐藏「面板确认已读」按钮（到期只是催办/停批计时）；标题与标签经 `deskSafeTitle` 等做 NFKC/控制符/路径/密钥/campaignId/会话 ID 等净化，全部经 `textContent` 渲染，不写属性/日志。
- 报告确认卡直接提供「面板确认已读」（走 `POST /api/reports/ack`，仅成功响应后刷新状态）；问题卡直接提供「去面板回答」，审批卡提供「去面板签字」；不再提供复制回复模板或引导调用旧工具。fallback 本地过滤仅移除当前确认成功的卡；duty-only/过期条目保守显示，不承诺「确认即解闸」。
- 交付验收卡：如仍显示「验收通过/拒收」的人类自然语言草稿，仅为展示文本，不自动提交、不调用工具、不代签；人类验收/签字按现行面板或流程处理；当前公开工具面不提供 accept/reject 工具。最近拍板只显示 `isHumanDecision===true` 的人类既有事件；原始 ID/正文不进可见文本。

## 6. 安全与渲染

- 全部用户/节点/模型文本经 `textContent` 渲染；无 innerHTML、外链脚本或 CDN；交付验收草稿等动态内容只来自白名单构造器，不渲染旧复制回复模板。
- 面板不输出完整 sessionId、原始 `projectOwnerId`、本机绝对路径、密钥/凭据/报告正文；hash 路由键与 sessionStorage 组键使用不可逆 opaque key（功能必需的深链除外，见 `state-files.md`），`data-*` 仅白名单键。
- 响应式：窄容器/窄屏单列、无横向溢出、最小字号 12px；长标题省略并保留 `title`；折叠用 `<details>/<summary>` 并显式同步 `aria-expanded`。

## 7. 构建与测试

- `lib/client.js` 是 `web/panel.js` + `web/panel-model.js` 的构建产物；改面板后必须 `node dsh-plugin/scripts/build_client.js` 重建并 `--check`。
- 自动化覆盖（`tests/panel-source.test.js`、`panel-model.test.js`、`panel.test.js`、`workbench-dom.test.js` 等）以当前输出为准；隔离真机走查见 `docs/implementation/runbooks/desktop-validation.md`。DOM/单测不替代人类真机验收；尚未完成最终人类验收的能力不因本文视为已验收。
