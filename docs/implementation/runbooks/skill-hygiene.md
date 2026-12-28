# Runbook：提示词卫生（prompt hygiene）与独立只读审阅
> 安装后按需版：`dsh-plugin/skill/agent-cluster/reference/prompt-hygiene-and-bench.md`（随 skill 安装，已装 Agent 可按需读取）；本文件为完整/维护者版。
> 运行期入口层级：先读随 skill 安装的 `reference/skill-steward.md`（负责人按需；Lead 用 lead 手册自包含版）；细版仍是 `project-skill-authoring.md` / `prompt-hygiene-and-bench.md`。

> 适用：任何会改变项目负责人或节点实际收到提示词的改动。目标是在合入前挡住可见版本噪声、过时或互相矛盾的口径、关键语义丢失与体量膨胀，并由未参与实现的独立审阅者通读现行全文，补上自动脚本抓不到的语义问题。
> 边界：`check_skill_hygiene.js` 接在开发门禁 `gate.sh --quick` 中，是**发布/热加载前的阻断条件**；它不是运行时业务闸门，不新增工具、引擎、依赖或 env 开关。
> 精简/重构与多版本 bench 方法见 [skill-prompt-lean-bench.md](skill-prompt-lean-bench.md)（本文件仍是卫生标准与独立审阅的权威）。

## 1. 触发范围（命中任一即走本流程）

- `dsh-plugin/skill/**`（`SKILL.md` 与 `skill/manuals/*.md`）；
- `dsh-plugin/lib/values-core.js`（全员共同行为准则基线）；
- `dsh-plugin/lib/manuals.js` 的手册渲染（内部头信息不得变成提示词正文）；
- 工具 registration 的 `description` 与参数说明等工具描述；
- `dsh-plugin/lib/planner.js` 及其他 prompt 组装/注入点（红线、基线、角色手册、阶段任务）；
- 面板价值观内容与“编辑并保存后进入后续节点提示词”的覆盖层；
- 任何会改变上述文本的脚本、检查器或公共格式改动；
- **任何发版或热加载前**（即使没有改提示词也要按当次复跑，发版与热加载分别留证）。

## 2. 现行规则卫生标准

1. **只写当前可执行规则**：面向项目负责人的提示词写清要做什么、如何判断、边界和回执含义；不写版本号、日期、W 工单、发布/热加载/审阅状态、版本流水账、变更经过或对项目负责人没有决策价值的实现内部信息。历史与过程留在 CHANGELOG、PROGRESS、日志、台账。
2. **内部元数据只留内部**：源码常量、手册头 `id/role/version`、hash、审阅与账本标识继续服务追溯；不得通过手册渲染头、values 基线输出、工具描述或面板来源标签泄露为项目负责人可见文本。内部版本号可维护，但不再作为提示词正文、标题或自检项的可见版本链。
3. **单一权威口径**：同一现行规则只在一个位置写完整规则，其他位置只引用。新增前先查已有规则能否归并；能放按需手册的不进常驻 SKILL；一次性案例不灌进常驻文本。
4. **面向当前实现**：工具参数、工具存在性、状态与返回值以当前 schema 与实际回执为准，不写待实现/未加载状态下的条件分支；不得把删除的历史错话改写成「已更正」再留在现行提示词里。
5. **可执行、可判**：条款要能对应到一个可观察行为或证据；泛泛催促、没有负责人或停止条件的口号不是规则。
6. **六条价值观同源**：`values-core` 常驻基线、SKILL 与 values 手册的名称、顺序、覆盖一致；任何自定义覆盖必须按下面的第 4 节边界验收。

## 3. 流程

1. **先定性再改**：行为变化按 `AGENTS.md` 先落 spec/契约。说明改的是哪一条现行规则、权威位置在哪、其他位置如何交叉引用；不要用增加历史说明绕过清理。
2. **实现者本地快检**：先跑定向测试，再在 `dsh-plugin` 下跑 `bash scripts/gate.sh --quick`。门禁在单测前跑 `node scripts/check_skill_hygiene.js`：至少覆盖项目负责人/节点可见文本的版本噪声、禁用错话与术语、关键语义、六条价值观名称/顺序/覆盖、体量预算。若实际提示词面（例如工具描述）尚未纳入扫描，这是检查器缺口，不得把「脚本通过」写成整套已通过；先补检查/负向用例。红就停，不放行。
3. **独立只读审阅（不可省）**：由项目负责人起一个**未参与实现**的新只读 subagent，通读当前全套提示词与实际渲染输出，不是只看 diff。范围包括 `SKILL.md`、全部角色手册及其渲染头、`valuesCoreBlock()` 输出、全部工具描述、常驻红线与相关动态注入；改动价值观覆盖层时，还要读保存/持久化/后续节点取值路径。逐项核：
   - **卫生**：有无可见版本号、日期、W 工单、发布/热加载/审阅状态、版本历史段或内部实现信息；手册头、基线头、来源标签是否把内部元数据带出来；
   - **单一事实来源**：同一条规则是否在多处重复、分歧或一条已删另一条还在；交叉引用是否指向存在且现行的位置；
   - **工具与事实**：工具名、参数、状态值与回执含义符合当前 schema（例：`schedule_edit` 的 action 只有 `update|delete`，暂歇用 `active:false`、恢复用 `active:true`；不得写「支持 pause/resume action」或「无暂停能力」）；
   - **称谓一致**：面向人类的提示词、角色手册、工具/回执与面板统一称「项目负责人」；`projectOwnerId`、`cluster_projectOwner_*`、`projectOwner_only` 等内部标识/工具名/字段/事件保留兼容，不得因改称谓误改，也不得回退旧称谓。
   - **红线与口径**：审批、独立验收、完成/停止口径无冲突（`completed ≠ accepted`、`verify:false` 只称「自验完成·非独立验收」、R2/R3 不得代签）；行为纪律术语统一为「行为纪律（必须遵守；非工具自动硬闸门）」，不出现「软纪律」「硬性行为纪律」，也不把行为纪律称作「软约束」。campaign 的 `constraint`/「软约束」是另一个合法领域概念，只有用它代称行为纪律或把纪律口径写成软约束时才阻断；
   - **角色可达**：六类节点、受管 lead 与成员转达、values 六条同源；新增规则能到达它要约束的角色；
   - **可执行性**：条款可观察、可判定，不虚空催办，不拿未经核实的工具能力当承诺；
   - **体量与密度**：对照冻结预算与当前实测字节，新增是否靠删冗余/归并换来；不拿历史版本净增作门槛；
   - **价值观覆盖层（如本轮涉及）**：默认内置内容不变；面板可编辑六条并保存；覆盖层只存运行期状态目录；保存后新组装的后续节点提示词读到保存值；已组装/已注入/已冻结的提示词不被追溯改写；已确认范围之外的同步面（如原生成员转达、项目负责人手抄手册）不得冒充已验收。
4. **整改闭环**：审阅问题分级，整改后重跑第 2 步并复验：
   - **P0**：事实错误、安全或治理红线冲突——必须清零；
   - **P1**：现行指导互相矛盾、过时、误导、权限边界错误——必须清零；
   - **P2**：冗余、低价值实现信息、编辑低效或预算告警——当轮处理，或写清负责人与截止点，不能口头挂账；
   - 自动体量预算不合规一律阻断，不得上调上限绕线；提示词体积预算不是运行时 token 预算。
5. **合入 main 后复验并留证**：项目负责人合入 `main` 后重跑 `bash dsh-plugin/scripts/gate.sh --quick`，要求 exit 0；`check_skill_hygiene.js`、`build_client.js --check`、`git diff --check` 的输出与测试结果按实际记录。未跑就写「待复验」，不要补造数字。在 `docs/implementation/skill-hygiene-register.md` 逐次登记：时间、触发类型（提示词改动 / 发版 / 热加载）、内部版本/hash 元数据（若实现仍保留）、commit、diff stat 与实际文件/大小、自动体检结果、独立审阅结论与残留、放行决定。
6. **才允许热加载**：仅项目负责人按 `AGENTS.md` 的授权与上线基线及 [development-workflow.md](development-workflow.md) 的现行流程执行；实现代理不热加载、不安装。热加载后用低副作用只读探针确认 `runtime.skill.status` 为 `current`、安装副本与仓库源文件 hash 一致，并核对新内容实际进入后续提示词。不要把提示词正文里的版本号或「已加载」自述当作证明；失败按 `plugin-upgrade-rollback.md` 回退并如实记录。发版与热加载分别留证，不得互相替代。

## 4. 自动脚本与独立审阅的分工

- **脚本（自动、阻断）**：防已知回归——可见版本/日期/工单/发布状态等噪声、禁用错话与术语漂移、关键语义（定时任务口径、行为纪律非自动硬闸门等）、六条价值观顺序/名称/覆盖、体量硬预算。当前语义回归含：report/role 不得误限为仅 Leader、complete 的 evidence 不得对 released/blocked 一律必填、规划团队不得读取未提供的项目卡 northStar/指标、plan/start(planId) 不可用时不得等待未来接通、teamId 说明须写明团队汇报仅 sponsor 项目负责人可读。运行时 nextAction/错误文案源（`lib/tools.js`、`lib/task-entry.js`、`lib/work-projection.js`、`lib/work-queue.js`）也纳入扫描：不得承诺等待未来接通（`RUNTIME_NO_WAITING_PROMISE`），不得把内部预算字段 `maxWallMs` 当 agent 可见口径（`RUNTIME_INTERNAL_BUDGET_NAME`）；运行时源缺失阻断（`COVERAGE_RUNTIME_SOURCES_MISSING`）。`nextAction.entry` 的 tool/action 是否落在公开工具及公开 enum 另有源码与投影回归扫描（`tests/nextaction-entry-contract.test.js`）。脚本抓不到新的事实错误、跨文件矛盾或新增的实现细节泄露。
- **独立审阅（语义，不得用脚本代替）**：通读现行全套提示词与渲染结果，检查单一权威、角色可达、隐藏冲突、信息密度和覆盖层边界。审阅者不参与实现、不能替人类委托人签收验收；实现者自测通过不等于独立审阅，也不等于可热加载。
- **项目负责人对最终放行负责**。

## 5. 冻结体量预算（`scripts/check_skill_hygiene.js` 顶部常量）

| 对象 | 上限 | 说明 |
| --- | --- | --- |
| `skill/agent-cluster/SKILL.md` | **9000 bytes** | 常驻项目负责人手册；新增条款先归并/拆按需手册 |
| `valuesCoreBlock()` 输出 | **900 chars** | 每节点都注入的精简基线，不能灌整本手册 |
| `valuesCoreBlock(自定义六卡)` 输出 | **4000 chars** | 人类保存的六卡完整覆盖值（名称/核心句/可观察行为/反例）之上限；它是 opt-in 的运行期配置，不是常驻默认基线。默认无覆盖仍按 900 chars 验收，不能用这个上限给内置提示词灌水，也不因保存覆盖而把默认预算上调 |
| `skill/manuals/values.md` | 11500 bytes | 行为准则/自营审查/带人提纲 |
| `skill/manuals/lead.md` | 9000 bytes | 受管 lead 职责与完成纪律 |
| `skill/manuals/executor.md` | 3500 bytes | |
| `skill/manuals/verifier.md` | 4000 bytes | |
| `skill/manuals/integrator.md` / `cell-leader.md` / `auditor.md` | 各 2500 bytes | |

超限失败文案：`需删冗余/拆出按需材料，不能默默超预算`。预算检查与语义检查一样是阻断项（exit 1）；本轮不得上调这里的任何上限。现状实测大小记在登记台账，不写进提示词正文。

## 6. 证据与台账

- 每次准备放行的改动在 `docs/implementation/skill-hygiene-register.md` 追加登记；未审阅、未复验、未放行、未热加载都要如实写，主代理审阅后回填。
- 自动体检证据：`node dsh-plugin/scripts/check_skill_hygiene.js` 的实际输出（包含字节/字符用量）、`gate.sh --quick` 的 tests/suites/pass/fail/耗时，以及 `build_client.js --check`、`git diff --check`。测试数/热加载/commit 未实测时写「待复验」。
- 独立审阅记录：审阅者会话（未参与实现）、覆盖文件与实际渲染面、P0/P1/P2 结论、逐项整改与残留负责人/截止点、放行决定。
- 内部版本/hash/commit 可以登记为元数据，但不得成为提示词正文的一部分；历史日志不补造时间线或实测结果。
