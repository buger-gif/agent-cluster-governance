# Runbook：项目自维护规则包（W81，零代码基座）
> 安装后按需版：`dsh-plugin/skill/agent-cluster/reference/project-owner-ops.md`（随 skill 安装，已装 Agent 可按需读取）；本文件为完整/维护者版。

> 定位：集群治理（CAP）只维护通用方法论/价值观/角色手册/组织与任务构型，并发布本约定与骨架；各项目（PROP）在自己的仓库里维护领域规则。本约定不写任何项目业务内容，不新增插件代码、工具、存储或权限。
> 边界：本页是约定与提示层，不是硬闸门；权限、审批、验收、预算与红线仍由引擎和人类按现行规则执行。

## 1. 谁维护什么

- **集群治理（CAP）**：`values-core`、内置角色手册、SKILL/项目负责人通用条款、组织与任务构型，以及本 runbook（规则包约定 + 模板）。不代写、不代审任何项目的领域 SOP、阈值、授权默认、方法库。
- **项目（PROP）**：在自己的项目仓库维护领域授权默认、阈值、SOP、报告/证据格式；自定规则 owner、复核日与验收例子。项目规则不提交进通用 SKILL、values、内置手册或 CHANGELOG。

## 2. 项目规则放哪里

1. **首选：项目仓库根 `AGENTS.md`**。DSH 宿主按 workspace 加载 AGENTS.md；规则多了可拆子目录 `AGENTS.md`，保持每个文件短而可执行。
2. **按需长流程**：`.agents/skills/<name>/SKILL.md`。DSH 识别项目技能，按需加载（不是自动全文注入）；适合长清单/复用手法，入口仍在 AGENTS.md 里指一下。
3. **单次任务特化**：campaign 约束（见 §3），只引用项目规则并写本次差异，不复制正文。
4. **不要这样放**：不要用 `cluster_manual save` 写项目规则。手册存储是**实例级全局**的（`<stateDir>/shared/manuals`），同名用户手册会覆盖内置手册（包括 lead/verifier 等高层角色），未指定 ids 时默认把全部 active 手册按角色注入每个 campaign 的节点——一个项目写进去会污染所有其他项目。也不要为此新增 `workspaceProfile`/`projectConventions` 之类字段、新存储或新工具：现有 `AGENTS.md` 已够用。
5. **必须影响拆解的规则**：插件 planner 只拿常驻红线，**不读** values-core/manual/constraints；凡必须影响拆解/规划的规则，落 `AGENTS.md` 或首轮任务简报 / `node.taskText`（在文本里写 `AGENTS.md@<short-sha>`），不能只写在约束或手册里。

## 3. 临时/任务特化：只用 campaign 约束

- 临时/任务特化差异只写在任务交办（`cluster_task action=start` 的 `boundary`/任务简报；分片差异用 `items`/项目 skill 说明），只引用项目规则并写本次差异，不复制正文；只随本任务生效，不跨任务/项目，收口即失效，不提供独立约束工具。
- **无独立约束存储**：差异随任务 boundary/简报生效，任务收口即失效；规则变更走项目 git/AGENTS.md 版本管理。
- 写法：`项目规则：<repo-relative-path>/AGENTS.md@<short-sha>；本次差异：<范围/期限/优先级>`。正文留在项目仓库，凭 sha 可复现。
- 约束只写本轮目标/范围/期限/资源/引用；不得把临时约束包装成永久授权，也不得当项目规则库用。

## 4. 生效范围与现状边界（如实看）

- **宿主能力，不是插件代码**：DSH 按 workspace 自动加载 AGENTS.md、按需加载 `.agents/skills/<name>/SKILL.md`。**该加载路径尚未由集群治理在隔离实例做真机探针复跑**，本页不声称已验证；项目接入时把它列为验收项——起真实节点/规划会话，确认它读到本 workspace 的 AGENTS.md（引用规则出处与 sha）才算接入通过。
- **planner 与主会话**：planner 不读 values-core/manual/constraints；项目负责人主会话与原生子代理也不自动获得 values-core/手册注入。原生成员是否看到项目规则取决于 lead 转达；lead 必须明确转达适用规则引用与约束。
- **不是硬闸门**：文档规则只影响提示。权限/审批（r2/r3 仍须真实人类签字）、独立验收、真实分母、预算与红线由引擎与人类照旧执行；写进 AGENTS.md 不放宽任何限制。涉及授权边界或红线的变更仍按项目程序报人类委托人确认。
- **粒度**：AGENTS.md 按 workspace/目录链生效，不按 campaign。同一 workspace 下的多个项目应各自放子目录规则；若一个 campaign 横跨多个项目，用首轮简报/约束明确引用哪份规则。

## 5. 版本、撤销与复核

- 用项目 git 管理：commit 是版本，`revert` 或删除即撤销；在任务简报/约束里引 `AGENTS.md@<short-sha>` 留审计锚点（不要求插件解析或校验文件）。
- 每个规则文件写明 owner、最近复核日、下次复核日；到期未复核视为失效候选，由项目 owner 更新或回收。
- 改动规则时，项目自备最小正例/反例/自检题并在下次真实或模拟任务核验；有仓库测试就加回归。
- 集群治理不越界替项目改规则；项目也不得把业务规则写进通用层文件。发现文档规则与硬闸门/通用条款冲突时，以硬闸门和通用条款为准并报对应 owner。

## 6. 最小项目规则包骨架（复制到项目仓库根 `AGENTS.md`，把占位符换成自己的内容）

````markdown
# 项目规则包：<项目名>

- 规则 owner：<角色 / 会话 / 人名>
- 适用仓库或 workspace：<路径 / workspace 标识>
- 最近复核：<YYYY-MM-DD>；下次复核：<YYYY-MM-DD>
- 引用方式：<repo-relative-path>/AGENTS.md@<short-sha>
- 上位不变项：通用 SKILL / values-core / 引擎与人类签字的权限、审批、验收、预算红线不放宽

## 1. 领域与默认授权
- 领域范围：<占位>
- 默认可按既有授权自主做的事：<占位>
- 必须升级 / 报人类委托人的边界：<占位>

## 2. 阈值与触发
- <阈值名>：<值>；动作：<占位>；owner：<占位>

## 3. SOP / 方法库
- <场景>：<步骤，或指向 docs/<路径>>；owner：<占位>；复核日：<YYYY-MM-DD>

## 4. 报告与证据格式
- 报告模板：<占位>；证据留存：<占位>；验收口径：<占位>

## 5. 临时特化
- 单任务特化走 `任务交办.constraints` / `任务特化约束`，写 `AGENTS.md@<short-sha>` 引用；到期显式 withdraw，不改本文件视为永久授权。

## 6. 变更记录
| 日期 | commit | 变更 | owner |
|---|---|---|---|
| <YYYY-MM-DD> | <short-sha> | <占位> | <占位> |
````
