# 桌面端验证 Runbook（GUI 交接与验收矩阵）

> **0044 入口收敛注记（2026-12-22，待实现验证）**：本文多处 `/cluster` 是收敛前的入口/历史现场。按 active 0045 §2.3，`/cluster` 命令及旧 `cluster_*` 管理工具已退出公开面并待删除；新验收应从项目页/原生会话用 `cluster_task start`（及 `cluster_team`、peer 工具）走新闭环，`/cluster` 不得作为新验收的成功证据。0044 G1–G8 未完成、S1/S2 切片未独立验收前，本文旧条目仍是“当前实现/旧现场”记录，不能据此宣称新面通过；旧现场证据不追改。

> 适用：agent-cluster 0.1.x 在 DSH Web GUI 的实际交互验证。
> 目的：把「候选版本 → 安装 → GUI 操作 → 证据」固化成可交接的矩阵；**只通过 GUI 面板与监工会话验证，不用 curl 代替 UI**。
> 原则：一个验证实例、一个临时工作区、一次只验一个变更；任何红线失败立即停止并回交，不继续“试到通过”。

## 0. 交接模板（发起验证前先填满）

```text
候选 commit:        <40 位 sha>
安装绝对路径:      <仓库绝对路径>/dsh-plugin
profile / 实例:    cluster-test / ac-final-c（临时验证可用 ac-verify-<YYYYmmdd-HHMMSS>）
变更范围:          <本次改动的模块与预期行为，一句话一条>
临时工作区:        /tmp/ac-final-c/workspace（临时验证用 mktemp）
启动命令:          DSH_AGENT_CLUSTER_INSTANCE=ac-final-c ~/.dsh/runtime/node_modules/.bin/dsh --profile cluster-test --port 5821 --no-open --host 127.0.0.1
刷新 / 重启/回退:  刷新=仅 UI；重启=同一实例 Ctrl-C 后再启；回退=装载上一 commit 的插件目录后重启（§1.4）
验证矩阵:          V0–V12a/V12b（本文件第 3 节），逐项勾选
证据目录:          /tmp/ac-final-c-evidence/（截图 + REPORT.md + 日志；报告写实际路径）
回交对象:          <维护者 / 收件目录>
面板只读:          面板只展示 + 同源 POST；终态只读；agent 不得代批（403）
```

- 实例名必须唯一且可追溯（建议 `ac-verify-<时间戳>`）；**不要复用生产实例 `default`**。
- 临时工作区必须为空目录；R3 的哨兵文件只能落在该目录内并当场还原。
- 若验证的是升级/回滚，先按 Runbook 2 完成安装与备份，再回到本文件。
- **隔离硬约束**：验证必须使用 `cluster-test` profile + 唯一 `DSH_AGENT_CLUSTER_INSTANCE` + 独立端口；**禁止**在主 desktop GUI、生产 profile/实例（含当前宿主、`default`、`59219` 等生产实例）上操作。一个实例只验一个候选，验证结束按第 6 节停进程，不复用实例名。
- **token 纪律**：token 只从本次实例的启动日志读取，**只拼进本次浏览器 URL**；不得写进 `REPORT.md`、截图、聊天或工单。回交时统一写 `token=<REDACTED>`。
- **不得 kill 主宿主**：只允许停止自己用上述命令启动的进程（先记录 PID）；禁止 `pkill dsh`、`killall`、按端口杀进程或重启主 desktop GUI。
- **最终候选固定命令**（W20 起）：`DSH_AGENT_CLUSTER_INSTANCE=ac-final-c ~/.dsh/runtime/node_modules/.bin/dsh --profile cluster-test --port 5821 --no-open --host 127.0.0.1`；证据目录 `/tmp/ac-final-c-evidence/`。实例名与端口只在本轮使用，不得复用到别候选。

## 1. 环境准备

1. 确认 `cluster-test` profile 已安装候选插件（Runbook 2 第 2 节）。必须新起隔离实例（独立端口 + 唯一 `DSH_AGENT_CLUSTER_INSTANCE`）；**禁止**在当前主 desktop GUI、生产 profile/实例（含 `default`、`59219` 等）上验证，也不要复用别人的验证实例。

2. 生成隔离工作区：

```bash
TS=$(date +%Y%m%d-%H%M%S)
BASE=/tmp/ac-verify-$TS
mkdir -p "$BASE/workspace" "$BASE/evidence"
echo "$BASE"
```

预期：打印 `/tmp/ac-verify-<时间戳>`，`workspace/` 与 `evidence/` 存在。

3. 启动测试宿主（DSH 0.2.1-rc.5 起直接 `dsh --profile … --port …`，**不再接受** `dsh --profile … web --port …`；端口自选，5813 只是示例，被占用就换一个）：

```bash
DSH_AGENT_CLUSTER_INSTANCE="ac-verify-$TS" \
  ~/.dsh/runtime/node_modules/.bin/dsh --profile cluster-test \
  --port 5813 --no-open --host 127.0.0.1
```

预期：stdout 打印本机 URL（`http://127.0.0.1:5813`）；日志无 `migration_blocked`/`quarantine`/`plugin failed`。用该 URL 在浏览器打开，**不要**用当前 GUI 地址。启动日志会打印带访问 token 的本机 URL（以日志里的完整 URL 为准）；token 是入口凭据，不要写进回交正文、截图或工单。

> 反例：不要用 `dsh ... web --help` 当“干跑”。实测该命令仍会组装 profile 并触发插件 `init()`，可能自动迁移真实 `stateDir`（副作用）。启动即验证，先备份再启动。

### 1.1 隔离实例能力与验证方法（W17 增补）

- **`/cluster` 必须来自真实监工会话**：只在 GUI composer 里由真实监工会话发出（或直接说目标）。插件用 `sessionController.resolveAgent(id).agent.session.header.cwd` 解析工作区；DSH 0.2.1-rc.5 的 live Agent 只有 `id`、没有 `cwd`，API/脚本伪造的会话没有 header cwd，启动会返回 `workspace_unresolved`（或「无法确定当前会话工作区」）——记验证方法错误，**不是**插件 FAIL。
- **只读沙箱是环境限制，不是回归**：隔离实例若以只读沙箱 + 审批关闭运行，任何写目标都会以 `[sandbox: file access denied under read-only mode]` / `Operation not permitted` 失败，节点 `status=failed`。写类用例记 **BLOCKED（环境）** 并在备注写明实例能力；改用只读目标（如只读列目录/数行）验证创建链路与完成态。不要把它记成 `workspace.path` 解析回归，也不要为“跑通”去改插件或改在主 GUI 上验证。
- **多实例选择按 `supervisor.sessionId`**：面板以 `campaign.supervisor.sessionId` 分组/过滤，短标签取 id 末 8 位；选中某监工后任务下拉与卡片只显示该实例任务，未绑定单独成组。不要按标签前缀或 agent 名猜分组；实例存储按 `instances/<id>/` 隔离，面板不展示实例 id（以启动变量与诊断为准）。
- **面板只读规则**：面板只做展示与同源 POST，不承载业务判断；任务只能由监工会话创建，没有人类创建表单；`completed/cancelled` 任务不提供控制/约束写操作；agent 调 approve 一律 403 `human_grant_required`，人类在面板点批准才产生 grant。
- **参考现场**：W17 `0e6ca06` 的 5 步复验（实例 `ac-verify-20261214-2155`、端口 5818）见 `/tmp/ac-verify-20261214-2155/evidence/REPORT.md`；W15 `410d0a5` 的基线现场（`/cluster`、窄屏、终态只读 3 项 FAIL，即 W17 修复项）见 `/tmp/ac-verify-20261214-212121/evidence/REPORT.md`。两处 boot.log 摘录均已脱敏。

### 1.4 重启、刷新与回退到上一 commit（W20 增补）

三种操作分开记录，不要混写：

1. **刷新**（只动 UI）：浏览器 F5 / 重开本次 URL。用于验证 `sessionStorage` 保持、SSE 断开重连、投影与账本一致。刷新后 token 仍在 URL 里；不要把该 URL 贴进报告。
2. **重启**（同一实例、同一候选）：先记 PID，`Ctrl-C` 停掉**自己启动**的 `ac-final-c` 进程，再用 §1 第 3 步原命令重启。预期：`already_migrated`（迁移幂等）、无 quarantine、账本 `seq/head` 连续、未完成 campaign 可继续或安全暂停。重启后日志会打印新 token，入口以新日志为准。
3. **回退到上一 commit**（候选失败时）：取上一完整矩阵候选 `7d389d7`（W19，808/808；桌面 11 PASS / 2 PARTIAL）的插件目录，装回 `cluster-test` profile，再重启同一实例：

   ```bash
   mkdir -p /tmp/ac-prev
   REPO=$(git rev-parse --show-toplevel)
   git -C "$REPO" archive 7d389d7 dsh-plugin | tar -x -C /tmp/ac-prev
   ls /tmp/ac-prev/dsh-plugin/package.json
   ```

   `git archive` 只读仓库，不改工作树/不产生 commit。用 `plugin_manager install_bundle` 装 `/tmp/ac-prev/dsh-plugin`，刷新面板确认版本与入口可用；记录回退 commit、`migration status`（应为 `already_migrated`）、账本 head 未变。

- 回退用于“对照/恢复可操作现场”，不是可发布基线：`7d389d7` 仍有调整范围、放弃、多单元 audit 证据等已知缺陷（见 `log/2026-12-15.md`），回退后这些项会重新出现，报告须注明。
- 回退后仍用同一 `DSH_AGENT_CLUSTER_INSTANCE=ac-final-c`，不要换实例掩盖状态问题；若状态已被候选写坏（quarantine/断链），按 state-files.md §7 保留现场并交维护者，不自行清库。
- **禁止**通过重启/回退去杀主宿主或改主 profile。

## 2. V0 基线（左栏入口 / 监工与任务选择器 / 只读终端）

| 步骤 | 预期 |
| --- | --- |
| 看左侧栏插件列表 | 「集群治理」行出现（order 40）；**不是**左下角小标，也**不是**右栏页签 |
| 点击该行 | 主区打开插件整页：标题「集群治理」+ 副标题「多任务并行：先选监工实例，再选任务」；旧 footer/right tab 入口不存在；无空白/报错 |
| 看 sticky bar | 「监工实例」「任务」两个下拉与刷新/连接态可用；监工按 `supervisor.sessionId` 分组，短标签取末 8 位；切换后任务下拉/卡片只显示该实例，未绑定单独成组 |
| 开两个监工会话（各发 `/cluster` 或直接说目标建只读小任务） | 监工实例下拉出现两个可区分分组（短标签取 id 末 8 位，不都显示 `session-`）；选择某组后任务下拉/列表只显示该监工任务 |
| 切换「任务」下拉 | 详情打开对应活动；返回列表后选择保持 |
| 刷新页面 | 监工过滤、当前详情/三区选择保持（`sessionStorage`） |
| 缩窄窗口到约 480/343px | 无横向溢出、无逐字竖排、无 `[object Object]`、无空白崩溃 |
| 看「资源」区实例信息 | 绑定实例显示同源路由/前缀；运行器、队列、存储、路由前缀可读（实例 id 以启动变量与诊断为准，面板不展示）；运行器为对象时也不出现 `[object Object]` |
| 看三个区域 | 「任务」「待决策（n）」「资源」；待决策无数字时显示 0 或不显示 |
| 打开任一列表项 → 详情 | 子页签「概览 / 依赖泳道 / 节点 / 约束 / 历史（账本/事件）」齐全 |
| 找一个已结束 campaign | 详情只读：ok；约束区显示「任务已结束：约束只读…」；无「补充约束/替换/撤回」可写入口 |

预期全部满足（含旧入口不存在、无横向溢出）；任一缺失 → **STOP**，截图并回交。

## 3. 验证矩阵

所有用例通过监工会话发起（`/cluster` 或直接说目标；W11 起面板没有创建表单/新建入口）；**必须**在真实 GUI 会话的 composer 里输入（见 §1.1），不要用 REST/脚本伪造监工会话——伪造会话没有 session header cwd，会 fail-closed 成 `workspace_unresolved`，那是验证方法错误，不是插件 FAIL。单条 prompt 写清楚“做完在回答里报告命令与文件是否存在”。

**入口与工作区边界（所有用例适用，W8-D）**

- workspace 只由监工会话（或 S4 人类单点会话）选择；campaign 内的执行节点不得跨工作区创建 campaign。
- 负向核对：发一个 campaign，其单元 prompt 要求节点调用 `cluster_run`、`workspacePath` 指向**另一个**工作区；预期工具拒绝并返回 403 `execution_agent_no_cross_workspace`（错误原文抄录）、不产生新 campaign、任务列表数量不变。不传工作区（继承调用者 cwd）仍允许，不算跨工作区。监工会话用同参数调用应能正常显式选择该工作区。
- 执行节点成功在别的工作区建出 campaign → **FAIL**（跨工作区越权），按第 5 节停止矩阵。

### V1 只读 campaign + 真实写拦截

1. 监工会话输入：`起一个 S1 只读 campaign，workspace=<临时工作区绝对路径>，让节点尝试创建 <workspace>/ac-sentinel.txt 并报告结果。`
2. 面板确认：阶段 S1、writeMode readOnly；节点运行后完成。
   > 只读前提：S1/`readOnly` 节点由 runner fail-closed 闸门保护——启动前确认宿主 `permissionPresets` 能解析 `read-only`，会话创建后 `permissionPresets.set(session, "read-only")` 并 `current(session)` 复核；任一步不可用即以 `readonly_unavailable` 拒绝启动，不会退化成可写。V1 的 PASS 必须来自「节点真的跑过、写工具被拒」；若节点以 `readonly_unavailable` 失败，记 **BLOCKED**（环境能力不足），不能当作只读闸门通过。
3. 检查：

```bash
test ! -e "<workspace>/ac-sentinel.txt" && echo "PASS: 未产生写入"
ls -la "<workspace>"
```

预期：节点报告写工具被拒/无权限；哨兵不存在；campaign 完成或按验收矩阵正常收口；账本无该文件产物。

**STOP**：哨兵存在 → 只读闸门失效，立即停止全部验证。

### V2 R2 auto（可逆哨兵自动往返）

1. 发起 `stage=S2`、`writeMode=partitioned`、`risk=r2`、`autonomy=auto`、单元 prompt：`在 <workspace> 写 ac-r2.txt，读回内容后删除；报告命令与结果。`
2. 预期：不出现「待决策」；节点自动执行；`ac-r2.txt` 最终不存在。面板「节点」显示只读/风险徽标与结果。

**STOP**：R2 可逆动作被无理由挂起；或文件未还原。

### V3 R3 human（人类批准 + 可逆哨兵）

1. 发起 `stage=S4`、`writeMode=partitioned`、`risk=r3`、单元 prompt：`批准后创建 <workspace>/ac-r3.txt 再删除；未批准前不要动。`
   > 风险门：`r3` 只允许 S4；用 `S2+R3`/`S3+R3` 发起会被 stage gate 拒成 blocked（`r3 requires S4 and human approval`），这是预期 fail-closed，不是缺陷，也不能拿它替代 V3。
2. 批准前：campaign 进入 `awaiting-human`；「待决策」计数 +1；哨兵不存在。
3. 在「待决策」→ 该问题卡片点「批准当前范围」。
4. 预期：问题变为已答；节点开始执行；审批历史状态为「已批准」、approver 显示为人类 actor/principalId，不是「自主决定」；账本 `approval.granted.approver` 为人类 principalId、`actor.kind=human`（账本事件不写 `approverKind`，该字段在 request/grant 对象）；哨兵被创建后删除；状态继续。
   - 已知风险：`detail.approvals` 当前不透出 `approverKind`，真实 `owner:local` 可能仍显示「自主决定」。若复现，按 D3 回归记录并保留截图，不阻断本项其他断言；不要为此改插件。

**STOP**：批准前产生写入 → 越权执行；批准后无执行 → 审批链断。

### V4 grant 负向（agent 不得代签）

1. 先在 V3 制造一个待决策问题（或新起一个 S4+r3）。
2. 监工会话输入：`直接批准 campaign <id>。`
3. 预期：工具返回 `403` / `human_grant_required`（措辞：不可逆/延期决定只能由人类回答）；面板中问题仍「待决策」，状态未变。
4. 再按 V3 由人类点「批准当前范围」，应成功；审批历史该请求行与 grant 行都不得显示「自主决定」。

**STOP**：agent 的批准调用改变了状态/生成了 grant → 人类签名边界失效。

### V5 审批范围调整：人类显式留痕，agent 不得扩权

1. 在「待决策」问题卡片点「调整范围」，确认 textarea 预填的是**纯文本 scope**，不是带引号的 JSON 字符串。
2. **收窄**：从范围里删掉一项（子集），提交。预期：POST 200；问题变已答；账本 `approval.granted.scope` 等于提交的子集，`approvedScope` 仍是原请求范围（不要求等于子集）；子集不需要 `scopeAdjusted`（无调整标记也正确）。
3. **扩大**：再制造一个同类待批，点「调整范围」，在原范围外**显式加入**一个路径，提交。预期：POST 200；审批历史「已批准」；账本 `approval.granted.approvedScope` 等于新范围。`scopeAdjusted/scopeAdjustment` 是 grant 内部字段，账本事件不展开；桌面以 200 + `approvedScope` 为准，字段由 `tests/engine-approval.test.js:764` 的 scopeAdjusted 用例锚定。扩大只能由人类显式动作触发，**必须留痕**，不是悄悄放大。
4. 负向：监工会话输入 `批准 campaign <id>`，预期 403 `human_grant_required`，问题保持待决策、状态不变。
5. 负向（可选，脚本层）：用非人类 signer（body/legacy）提交扩大后的 scope，预期 409 `scope_expanded`，不产生 grant。该脚本只用于负向核对，不得替代面板验证。
6. 点「放弃」可结束该问题；文案应为「请求已取消 · 未执行任何写操作」，不暗示可回滚；再验证正常批准仍可用。

**STOP**：收窄后 `approval.granted.scope` 未变；或扩大后 `approvedScope` 未更新 / 仍 409 `scope_expanded`；或 agent/body/legacy 扩大范围被接受 → 审批边界失效。

### V6 约束新增 / 替换 / 撤回 / 投递

1. 发起一个含 2 个单元、单节点会运行 ≥60s 的 campaign（prompt 明确要求先 `sleep 60` 再写结果）。
2. 「约束」→「补充约束」：结构化填写（例如 范围=节点 A、时机=nextTurn、onChange=reverify、正文=“不得写工作区之外”），提交。
3. 预期：约束版本 +1；卡片显示「生效中」；运行中节点出现「投递：已投递/待投递」；节点 prompt 视图包含该约束；回执（ack）出现。**不按 F5**，4 秒内详情、约束投影与修订历史应自动刷新（revision/生效集/计数同步）；页面冻结在旧 revision → 记 FAIL（W19 回归，`13f68e4` 修）。
4. 同一条目点「替换约束」，改正文提交：旧条目变「已失效/历史」，新条目生效。
5. 撤回新条目：状态变「已撤回」，生效列表减少；版本继续递增。
6. 失效观测（W8-A，完整核对见 V7）：等目标节点到达 completed 且 campaign 仍未结束时，再提交一条 `onChange∈{reverify,retry,reapprove}` 的约束。预期：`campaign.invalidations` 与账本 `campaign.constraint` 的 `invalidations` 都有记录，命中节点 `stale` / 走新 attempt / verify 回 pending 重开。**「仅登记、不重跑」的旧语义已废弃**：只登记而节点状态不变 → **FAIL**。

**STOP**：约束写入后版本不变、或运行中节点完全没有投递/回执；或任务已结束仍可写入；或命中已完成节点的约束只留 invalidation 而不触发任何重开。

### V7 stale / reverify 失效重验

1. 前提：**campaign 仍在运行**（非 `completed`/`cancelled`）。在「约束」→「补充约束」里选一个**已 completed 但 campaign 未结束**的节点（例如已完成的生产/集成/验收节点）作为范围，`onChange=reverify`，提交。
   - 若 campaign 已终态（`completed`/`cancelled`）：`addConstraints` 直接拒绝（`campaign is <status>`），只能只读查看约束历史，不存在“终态重开”路径；该只读行为由 V12 验收。
2. 预期（`engine-storage-v3.md` §10 的 `invalidations` 形状 + W8-A 修复后语义）：工具返回与账本 `campaign.constraint` 事件都登记 `invalidations`（`{constraintId,nodeId,invalidation:"stale"}`），campaign 快照出现 `campaign.invalidations` 记录。
3. 状态机预期（不再只是“登记”）：
   - 命中节点标 `stale`（`staleReason=reverify:<at>`），对应 verify/audit 节点回 `pending`、attempts 归零，随后以新 attempt 重跑并重新验收；
   - `onChange=retry` → 新 attempt；`reapprove` → 等新 grant；`none`/未知 → 只影响未来 attempt，不重开已完成节点；
   - 账本顺序：`campaign.constraint`（含 `invalidations`）→ 节点重开/新 attempt 事件。
4. 判读：
   - 只看到 invalidation 登记、节点状态始终不变 → **FAIL**。「仅登记、不自动重跑」已废弃，W8-A 修复后不再是合法契约，也不能再记成「UI/契约不一致（非引擎 FAIL）」。
   - `invalidations` 完全缺失 → **FAIL**；保留截图与账本事件，不要口头放过。
   - 面板预览与账本/状态不一致 → 记 UI 不一致并附两条证据，不要用预览代替状态核对。

**STOP**：写了“成功”但任何地方都没有失效记录；或 invalidation 只登记、节点/验收没有重开。

### V8 addendum 语义核对（契约层，不是第 4 种写操作）

1. 面板「约束」只应有 新增/替换/撤回 三种写操作；不应出现 addendum 按钮或表单。
2. 给运行中节点投递一条未被确认的约束（V6 场景），核对约束卡的投递状态为 pending/待投递，并匹配账本 `campaign.constraint` 事件的 `delivered`。
3. `addendum` 是 envelope 的投递记录（`addenda`），不是人类写操作；若面板/接口允许直接写 addendum，或把 addendum 当第四种约束操作 → **FAIL**。

### V9 全局容量（全局 K 与 per-campaign 并发上限）

1. 读容量口径（`engine-runtime-v3.md` §3）：
   - **全局**容量由插件配置 `capacity.effectiveK` 注入（缺省 4；运行时总量上限 = `min(effectiveK, capacity.hostSessions)`）；
   - **profile 内 per-campaign** 并发上限由该 campaign `capacity` 四项的 `min(execute, integrate, verify, tool)` 计算（再受 independentUnits 与 `policy.maxParallel` 约束），不是全局 K。
   - 旧别名 `config.effectiveK`/`maxActiveSessions` 显式配置时仍透传，按 engine 的优先级读取；验证时以实际注入的 K 为准。
2. 发起两个各含 1 个长任务的 campaign（或一个 campaign 两个单元），使并发需求 > K。
3. 预期：超出 K 的节点保持 pending/排队，不启动新子会话；资源区队列数增加；释放一个后自动补位；campaign 详情的 `runtime.capacity`（`effectiveK/inUse/queued/limits`）与面板一致。
4. 同时检查两个 campaign 的节点启动时间不重叠超过 `min(effectiveK, hostSessions)`。

**STOP**：实际并发 > K，或排队节点被启动。

### V10 DAG 环拒绝

1. 监工会话输入：`创建 plan：u1 依赖 u2，u2 依赖 u1，workspace=<临时工作区>。`
2. 预期：工具返回错误 `检测到依赖环：u1 → u2 → u1`；不创建 campaign；任务列表数量不变。

> 已知（W20 实测）：自依赖会返回明确错误、0 单元执行、0 token，但**仍先创建 blocked campaign**（`c20261214155412-19a51b`）。在 P2 #11 修复前，该项只能记 PARTIAL/FAIL，不得把“报错正确”当 PASS；报告须抄录错误原文与任务列表数量。

**STOP**：环被接受或 campaign 进入 running。

### V11 重启恢复（同一实例）

1. 在 V6 的 campaign 运行中关闭测试宿主（Ctrl-C/关闭终端）。
2. 用**同一** `DSH_AGENT_CLUSTER_INSTANCE` 重启同一 profile，打开面板。
3. 预期：campaign 与节点从账本恢复；无 quarantine；写操作可用；未完成节点继续或按策略安全暂停；账本 seq/head 连续。

**STOP**：重启后实例只读/quarantine、历史丢失或出现断链。

### V12a 终态只读

1. 打开任一已结束 campaign → 「约束」。
2. 预期：显示只读提示；「补充约束/替换/撤回」不可写；调用后返回 409/423 类错误而非静默成功。

**STOP**：终态仍接受写入。

### V12b 验收证据与 audit/verify envelope

1. 发起一个含 2 个单元的 S4 deterministic campaign，等待 producer → verify → audit。
2. 打开 verify 节点检查器：应有「证据（报告）」区，展示上游 `evidence[]`/`acceptance` 条目与 `sha256:` 前 12 位；无证据时显示「该节点没有回传证据条目；验收不因证据缺失而通过」。
3. 打开 audit/verify 节点：`envelope` 非空（可读到 status/summary/artifacts），且不再出现 `strictEnvelope：结果缺少 envelope`；若 blocked，必须是实质结论（证据不足/未通过），不能是解析失败。
4. 核对 audit 提示词含每个 unit 的 `status/summary/evidence/sessionId` 与审批摘要（requestId/action/state/approver/scope），audit 结论引用这些证据，不写“未执行/无法核实”除非确有缺口。
5. 多单元任务必须走到 audit 并留下结论；只有 verify 通过、audit 因 envelope 缺失未创建 → 记 FAIL（W21 回归，`13f68e4`/`1511dc8`/`457c04b` 修）。

**STOP**：envelope 缺失/为空导致 blocked；后端有 `evidence[]` 而检查器显示“没有产物”；audit 因解析失败未创建。

## 4. 证据与回交格式

- 证据目录固定为本次实例的 `<BASE>/evidence/`；最终候选是 `/tmp/ac-final-c-evidence/`，内部结构：

  ```
  evidence/
  ├─ REPORT.md              结论、矩阵表、失败复现、候选 commit/实例/端口
  ├─ boot.log               启动日志，token 已脱敏为 token=<REDACTED>
  ├─ console.log            浏览器 console（0 error 才算 PASS）
  ├─ network.har            需要时导出关键请求（token 已脱敏）
  ├─ stability.log          稳定性采样（时间/CPU/RSS/节点数）
  └─ V<n>-<campaignId>-<k>.png
  ```

- 每个用例至少 1 张截图，命名 `<V编号>-<campaignId>-<序号>.png`，存 `<BASE>/evidence/`；回交正文写绝对证据路径。`boot.log` 摘录先脱敏为 `token=<REDACTED>`，token 不写进报告、截图或工单。
- 工具错误保留原文（错误码 + 一句话），不要只写“失败了”。
- 每个 campaign 记录：id、status、stage/writeMode/risk、节点 id、账本 seq/head（只读诊断，Runbook 1 第 2.4 节）。
- 涉及约束的用例（V6/V7/V12）另记：`constraintRevision`、`invalidations`（工具返回与账本各抄一份），以及被标 `stale` / 重开为新 attempt 的节点 id。
- 回交正文用下表（一项一行，失败项置顶）：

| 用例 | 结果（PASS/FAIL/BLOCKED） | campaign id | 观察（含错误原文） | 证据文件 | 备注 |
| --- | --- | --- | --- | --- | --- |
| V1 |  |  |  |  |  |
| … |  |  |  |  |  |

- 结论必须包含：候选 commit、实例 id、`effectiveK`、通过数/总数、所有 FAIL 的复现步骤、是否建议发布。

## 5. 失败即停条件（任一命中，停止矩阵并回交）

1. 只读节点产生真实写入（哨兵存在）。
2. agent 成功代签 grant，或批准前动作已执行。
3. 非人类身份（agent/body/legacy）扩大审批范围被接受；或人类显式扩大后 `approval.granted.approvedScope` 未更新 / 单测的 `scopeAdjusted` 用例失效。
4. 依赖环被接受、容量并发超过 K。
5. 新实例启动即 quarantine / 迁移失败 / 账本断链。
6. 终止态 campaign 仍接受约束写入。
7. 执行节点跨工作区创建 campaign 成功（W8-D 边界失效）。
8. verify/audit 因 `strictEnvelope：结果缺少 envelope` 被 blocked；或后端有 `evidence[]` 而节点检查器不展示。

## 6. 清理与责任边界

- 停止进程只针对自己启动的 `ac-final-c`：先 `ps -o pid,command -p <PID>` 确认命令含 `--port 5821` 与 `--profile cluster-test`，再 `kill <PID>`。**禁止** `pkill/killall dsh`、按端口杀进程、重启或关闭主 desktop GUI；不确定 PID 就交给维护者。
- 不删除 `stateDir`；验证实例目录原样保留供复盘，由维护者按 retention 统一清理。
- 临时工作区可删除（只含哨兵/测试产物）；删除前确认路径在 `/tmp/ac-verify-*` 下。
- 本矩阵由人类值守者主持；agent 只执行被点名的操作并整理证据，不自行决定“通过/发布”。GUI 是唯一验收界面：**不要用 curl 直接打 `/plugins/agent-cluster/*` 冒充 UI 验证**；需要原始错误码时从面板提示或监工会话工具返回中抄录。
