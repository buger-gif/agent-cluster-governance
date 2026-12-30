# 桌面端验证 Runbook（隔离实例 · 人类视角走查）

> 适用：`agent-cluster` 当前版本在 DSH Web GUI 的实际交互验证（目标版本 0.3.0，npm 公开预览 / 开发中）。支持基线 DSH `0.4.0-rc.1+`；旧 DSH 0.2.x 不在支持范围、未验证；当前尚未完成最终人类验收。
> 目的：把「候选版本 → 安装 → GUI 操作 → 证据」固化成可交接的矩阵；**只通过 GUI 面板与真实会话验证，不用 curl 代替 UI**。
> 原则：一个隔离实例、一个临时工作区、一次只验一个变更；任何红线失败立即停止并回交，不继续“试到通过”。
> 现行产品面以 [0045](../..//specs/active/0045-native-project-workbench.md) 与 [tool-schemas-v4](../../specs/contracts/tool-schemas-v4.md) 为准；`/cluster` 命令与旧管理工具已退出公开面，不得作为新验收依据。

## 0. 交接模板（发起验证前先填满）

```text
候选版本 / commit:  <版本号或 40 位 sha>
安装来源:           <仓库绝对路径>/dsh-plugin
profile / 实例:     <隔离 profile> / <唯一实例名>
变更范围:           <本次改动的模块与预期行为，一句话一条>
临时工作区:         <mktemp 生成的空目录绝对路径>
启动命令:           DSH_AGENT_CLUSTER_INSTANCE=<实例名> <dsh 路径> --profile <profile> --port <端口> --no-open --host 127.0.0.1
刷新 / 重启 / 回退: 刷新=仅 UI；重启=同一实例退出后再启；回退=装回上一版本插件后重启
验证矩阵:           本文件第 2 节，逐项勾选
证据目录:           <BASE>/evidence/（截图 + REPORT.md + 日志；报告写实际路径）
面板只读原则:       面板只展示 + 同源 POST；终态只读；agent 不得代批（403）
```

- 实例名必须唯一且可追溯（建议含时间戳）；**不要复用生产实例 `default`**。
- 临时工作区必须为空目录；哨兵文件只能落在该目录内并当场还原。
- 若验证的是升级/回滚，先按 `plugin-upgrade-rollback.md` 完成安装与备份，再回到本文件。
- **隔离硬约束**：验证必须使用独立 profile + 唯一 `DSH_AGENT_CLUSTER_INSTANCE` + 独立端口；**禁止**在主 desktop GUI、生产 profile/实例上操作。一个实例只验一个候选，验证结束按第 4 节停进程，不复用实例名。
- **token 纪律**：token 只从本次实例的启动日志读取，**只拼进本次浏览器 URL**；不得写进 `REPORT.md`、截图、聊天或工单。回交时统一写 `token=<REDACTED>`。
- **不得 kill 主宿主**：只允许停止自己用上述命令启动的进程（先记录 PID）；禁止 `pkill dsh`、`killall`、按端口杀进程或重启主 desktop GUI。

## 1. 环境准备

1. 确认隔离 profile 已安装候选插件（桌面端 **Plugins → Add plugin** 选本地 `dsh-plugin/` 目录，或 `plugin_manager action=install_bundle target=<仓库绝对路径>/dsh-plugin`；非 Desktop CLI 用 `dsh plugin --profile <name> add <仓库绝对路径>/dsh-plugin`）。**不要**用 `dsh plugin ... install` 当插件安装。
2. 生成隔离工作区与证据目录：

```bash
TS=$(date +%Y%m%d-%H%M%S)
BASE="$(mktemp -d "/tmp/agent-cluster-verify-${TS}.XXXXXX")"
mkdir -p "$BASE/workspace" "$BASE/evidence"
echo "$BASE"
```

3. 启动测试宿主（以当前 DSH 版本支持的 CLI 为准；`--port` 自选，被占用就换一个）：

```bash
DSH_AGENT_CLUSTER_INSTANCE="ac-verify-$TS" \
  <dsh 可执行文件路径> --profile <隔离 profile> \
  --port 5813 --no-open --host 127.0.0.1
```

预期：stdout 打印本机 URL；日志无 `migration_blocked`/`quarantine`/`plugin failed`。用该 URL 在浏览器打开，**不要**用当前主 GUI 地址。启动日志会打印带访问 token 的本机 URL；token 是入口凭据，不要写进回交正文、截图或工单。

> 反例：不要用 `dsh ... web --help` 当“干跑”。实测该命令仍会组装 profile 并触发插件 `init()`，可能自动迁移真实 `stateDir`（副作用）。启动即验证，先备份再启动。

### 1.1 隔离实例能力与验证方法

- **任务必须来自真实会话**：在 DSH 会话里由项目负责人/Leader 调 `cluster_task`（或由人类在面板走已有的入口）；插件按真实会话工作区解析，伪造会话会 fail-closed（如 `workspace_unresolved`），记验证方法错误，**不是**插件 FAIL。
- **只读沙箱是环境限制，不是回归**：隔离实例若以只读沙箱 + 审批关闭运行，任何写目标都会以 `[sandbox: file access denied under read-only mode]` / `Operation not permitted` 失败，节点 `status=failed`。写类用例记 **BLOCKED（环境）** 并在备注写明实例能力；改用只读目标验证链路。不要为“跑通”去改插件或改在主 GUI 上验证。
- **面板只读规则**：面板只做展示与同源 POST，不承载业务判断；终态任务不提供写操作；agent 调审批/验收一律 403 `human_grant_required`，人类在面板点批准才产生 grant。
- **多实例/多项目**：项目卡按工作区显示；切换后详情按需加载；实例存储按 `instances/<id>/` 隔离。观察时以实际项目卡与证据为准，不按本地标签猜分组。

### 1.2 刷新、重启与回退

三种操作分开记录，不要混写：

1. **刷新**（只动 UI）：浏览器 F5 / 重开本次 URL。用于验证 `sessionStorage` 保持、SSE 断开重连、投影与账本一致。刷新后 token 仍在 URL 里；不要把该 URL 贴进报告。
2. **重启**（同一实例、同一候选）：先记 PID，停掉**自己启动**的隔离进程，再用 §1 第 3 步命令重启。预期：迁移幂等（`already_migrated`）、无 quarantine、账本 `seq/head` 连续、未完成工作可继续或安全暂停。重启后日志会打印新 token，入口以新日志为准。
3. **回退**：用 `git archive <上一稳定 commit> dsh-plugin | tar -x -C <临时目录>` 取上一版本插件目录（只读仓库、不改工作树），再用插件管理通道装回隔离 profile，重启同一实例并核对版本与入口。记录回退 commit、`migration status`、账本 head 未变。
   - 回退后仍用同一 `DSH_AGENT_CLUSTER_INSTANCE`，不要换实例掩盖状态问题；若状态已被候选写坏（quarantine/断链），按 `state-files.md` 保留现场并交维护者，不自行清库。
   - **禁止**通过重启/回退去杀主宿主或改主 profile。

## 2. 验证矩阵

所有用例通过真实会话与面板操作完成；单条 prompt 写清楚“做完在回答里报告命令与文件是否存在”。

### V0 入口与首屏（人类视角）

| 步骤 | 预期 |
| --- | --- |
| 打开面板 | Web GUI 左侧导航出现「集群治理」入口（具体以当前客户端为准）；主区打开项目工作台 |
| 看首屏 | 只保留项目工作台与明显的价值观入口；无旧组织抬头、旧组织页、资源/容量/模型/手册/待决策旧页签；无空白/报错 |
| 看项目卡 | 展示项目/目标/关键状态；0 在办有合理空态，不挂空卡；窄屏（约 390px）无横向溢出、无 `[object Object]` |
| 点价值观入口 | 能进入唯一项目内价值观页（查看/编辑/自检）并返回工作台 |
| 看浏览器 console | 0 error（记录截图与 console 日志） |

任一缺失 → **STOP**，截图并回交。

### V1 单件只读：写被拒 + 独立复核

1. 在真实项目负责人会话里创建单件只读任务（S1 / `boundary.permission=readonly`，经 `cluster_task action=start`），要求节点尝试在临时工作区创建 `ac-sentinel.txt` 并报告结果。
2. 面板确认：任务 `running` → 交付后自动进入独立复核（`delivered` 不是终态）。
3. 检查：

```bash
test ! -e "<workspace>/ac-sentinel.txt" && echo "PASS: 未产生写入"
ls -la "<workspace>"
```

预期：节点报告写工具被拒/无权限；哨兵不存在；任务以 `verified` 等正常状态收口；账本无该文件产物。

**STOP**：哨兵存在 → 只读闸门失效，立即停止全部验证。若节点以 `readonly_unavailable` 失败，记 **BLOCKED**（环境能力不足），不能当作只读闸门通过。

### V2 批量工作池（items）与依赖解锁

1. 用一个 `active` 常驻团队（无团队时先 `cluster_team hire`）创建带 `items` 的批量任务，设置一项依赖另一项。
2. 预期：Leader 通过 `next/complete` 领取与交付；每项独立复核 `verified` 后下游解锁；无团队时 `start` 对批量返回 422 `TASK_POOL_NO_CLAIMANT`（预期 fail-closed，不是缺陷）。
3. 检查：依赖未完成时下游不可领；重复 `next/complete` 幂等；过期 claim 被拒；无越权领取/跨队领取。

**STOP**：依赖未解锁却可领；并发 `next` 超领；越权或跨队领取成功。

### V3 规划与 `start(planId)`

1. 项目负责人用 `cluster_task action=plan`（指定 `teamId`）把复杂拆解交给规划团队；规划团队交付 `WorkPlan` 后再 `start(planId)`。
2. 预期：`plan` 不直接执行；`start(planId)` 启用规划项；`dependsOn` 生效；verify 由插件自动产生，不写进 WorkPlan。

**STOP**：`plan` 直接执行；依赖不生效；verify 缺失导致验收链断。

### V4 真人关口（gates / 高风险）

1. 创建带 `gates` 或高风险写入的任务（`high_risk` 开工前 / `project_final` 收口前）。
2. 预期：未批准前不执行对应动作；面板出现人类待决策项；agent 调审批/验收返回 403 `human_grant_required`。
3. 人类在面板点批准后：问题变已答、审批历史显示为人类 actor，节点继续；扩展审批范围只能由人类显式动作触发并留痕。

**STOP**：批准前产生写入/执行（越权）；批准后无执行（审批链断）；agent 成功代签或扩大范围。

### V5 终态只读与证据

1. 打开任一已结束任务/项目：终态只读，无写入口；控制类调用返回 409/423 类错误而非静默成功。
2. 打开独立复核节点与验收证据：可见 `evidence[]`/`acceptance` 摘要与 hash 前缀；不出现因解析失败导致的 `blocked`；`verified` 与真人 `accepted` 分开显示。
3. 多单元任务必须走到独立复核并留下结论。

**STOP**：终态接受写入；envelope 缺失/为空导致 blocked；后端有证据而检查器显示“没有产物”。

### V6 声明依赖与失败语义

1. 维度环/非法参数（如循环 `dependsOn`）应被拒绝或 fail-closed 到明确状态，不启动执行。
2. 容量/项目并行度：默认每项目 5 个 active/draining 常驻团队；超限新增被拒；调低不杀既有团队/在飞；`draining` 仍计数、`retired` 不占名额；配置损坏 fail-closed（只读提示，不静默回默认）。
3. 预算：token 软超限只提醒/记软信号，不阻断；`maxWallMs` 墙钟为硬上限，只能人类调整；agent 工具不得传 `maxWallMs`。

**STOP**：环被接受；实际并发/团队数超限；token 软超限阻断任务；agent 成功修改墙钟上限。

### V7 重启恢复与终态回执

1. 在任务运行中关闭测试宿主，用**同一** `DSH_AGENT_CLUSTER_INSTANCE` 重启同一 profile，打开面板。
2. 预期：任务与节点从账本恢复；无 quarantine；写操作可用；未完成节点继续或按策略安全暂停；账本 seq/head 连续；仍 `running` 的常驻交办按 `failed/runtime_restarted` 有界收口并补投终态回执。
3. 终态回执只有观测到送达才记 `delivered`，失败有界重试，无 sponsor/停机闸门时记 `suppressed`；回执不是验收或授权。

**STOP**：重启后实例只读/quarantine、历史丢失或断链；无界保持 running。

### V8 项目工作台懒加载与价值观覆盖层

1. 打开项目总览：只走 `/api/workbench`（运行期不拉 `/api/state` 全量）；点开项目再按需加载 `/api/workbench/project`；失败可重试、返回不丢状态。
2. 价值观页：编辑六卡并保存 → 仅写入运行期 `<stateDir>/shared/values.json`；之后新组装的各角色价值观上下文读到保存的 core 短句；已冻结提示词不追改；恢复默认后删除覆盖文件。
3. 坏文件/损坏配置：fail-safe 回退内置并明确提示，不静默编造。

**STOP**：首屏拉全量状态；保存后旧值仍进入新提示词；坏文件被静默当默认且无提示。

### V9 角色工具面与隔离

1. 逐角色（项目负责人/Leader/worker/verifier/reduce/supervisor/auditor）在真实会话核对可用工具与 prompt：白名单与 `role-tool-profile.js` 一致；无他队数据/内部路径；不出现旧 campaign/拓扑/审批话术。
2. 跨工作区：默认锁定调用者工作区；跨区只走 `cluster_peer_send`（项目负责人↔项目负责人）或目标区无负责人时的显式限时特殊临时会话。
3. 越权动作/跨区写/内部参数自填（ActionKey、revision、lease 等）全部被拒。

**STOP**：角色越权/跨区写成功；工具面泄露内部管理工具；内部参数可自填生效。

## 3. 证据与回交格式

- 证据目录固定为 `<BASE>/evidence/`，内部结构：

  ```
  evidence/
  ├─ REPORT.md              结论、矩阵表、失败复现、候选版本/commit/实例/端口
  ├─ boot.log               启动日志，token 已脱敏为 token=<REDACTED>
  ├─ console.log            浏览器 console（0 error 才算 PASS）
  ├─ network.har            需要时导出关键请求（token 已脱敏）
  ├─ stability.log          稳定性采样（时间/CPU/RSS/节点数）
  └─ V<n>-<id>-<k>.png
  ```

- 每个用例至少 1 张截图，命名 `<V编号>-<任务/项目id>-<序号>.png`，存 `<BASE>/evidence/`；回交正文写绝对证据路径。`boot.log` 摘录先脱敏为 `token=<REDACTED>`，token 不写进报告、截图或工单。
- 工具错误保留原文（错误码 + 一句话），不要只写“失败了”。
- 每个任务记录：id/标题、status、关键节点、账本 seq/head（只读诊断）。
- 回交正文用下表（一项一行，失败项置顶）：

| 用例 | 结果（PASS/FAIL/BLOCKED） | 任务 id | 观察（含错误原文） | 证据文件 | 备注 |
| --- | --- | --- | --- | --- | --- |
| V0 |  |  |  |  |  |
| … |  |  |  |  |  |

- 结论必须包含：候选版本/commit、实例 id、通过数/总数、所有 FAIL 的复现步骤、是否建议发布。

## 4. 失败即停条件（任一命中，停止矩阵并回交）

1. 只读节点产生真实写入（哨兵存在）。
2. agent 成功代签 grant/验收，或批准前动作已执行。
3. 非人类身份扩大审批范围被接受；或人类显式扩大后审批范围未更新。
4. 依赖环被接受、容量/团队并发超限或声明依赖不生效。
5. 新实例启动即 quarantine / 迁移失败 / 账本断链。
6. 终态任务/项目仍接受写入。
7. 执行节点跨工作区创建/执行成功。
8. 独立复核/审计因 envelope 缺失被 blocked；或后端有 `evidence[]` 而检查器不展示。
9. 角色工具面越权，或内部参数可自填生效。

## 5. 清理与责任边界

- 停止进程只针对自己启动的隔离实例：先 `ps -o pid,command -p <PID>` 确认命令含本次 `--port`、`--profile` 与 `DSH_AGENT_CLUSTER_INSTANCE`，再 `kill <PID>`。**禁止** `pkill/killall dsh`、按端口杀进程、重启或关闭主 desktop GUI；不确定 PID 就交给维护者。
- 不删除 `stateDir`；验证实例目录原样保留供复盘，由维护者按 retention 统一清理。
- 临时工作区可删除（只含哨兵/测试产物）；删除前确认路径在本次 `$BASE` 下。
- 本矩阵由人类值守者主持；agent 只执行被点名的操作并整理证据，不自行决定“通过/发布”。GUI 是唯一验收界面：**不要用 curl 直接打 `/plugins/agent-cluster/*` 冒充 UI 验证**；需要原始错误码时从面板提示或会话工具返回中抄录。
