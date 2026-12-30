# 插件生命周期与宿主接线契约 v3 — 配置、就绪状态机、卸载释放、技能安装

来源：`dsh-plugin/lib/index.js`（实现）、`dsh-plugin/tests/index-wiring.test.js`（B11 契约测试，24 例）。
依据：spec 0003 P0-1（装配失败不静默）、P0-2（strictEnvelope 默认开启）、P0-6（迁移/隔离可见）、P1-4/P1-5（账本与手册 v3 存储）。
状态：v3 装配单元 B11 冻结（2026-12-14）。本文件描述**宿主入口已实现**的装配与生命周期行为；engine 内部运行态见 `engine-runtime-v3.md`，存储见 `engine-storage-v3.md`/`storage-v3.md`，监管见 `supervisor-v3.md`，REST 路由见 `rest-v3.md`。

## 1. 装配顺序（`apply(ctx, config, deps?)`）

`apply` 是唯一的宿主入口，第三步 `deps` 只供测试/嵌入注入，生产环境不传。

1. `resolveConfig(config)` 归一/校验/深冻结配置（见 §2），解析 `stateDir` 与 `instanceId`。
2. `createRuntime`：安装技能 → 构造/注入 `ManualStore`、`NodeRunner`、`ClusterEngine` → `runner.start()` → 后台 `engine.init()`。
3. 先注册**统一卸载 effect**：`ctx.effect(() => () => disposeRuntime(runtime))`。任何后续注册失败，Cordis 逆序回收时这个 effect 仍在，保证 engine/runner/server/技能都被释放。
4. 通过 `ctx.inject` 按依赖可用性注册（缺服务只降级，不抛错拖死插件）：
   - `llm`：刷新模型目录，失败只记录日志；
   - `tools`：`createClusterTools({engine: guardedEngine, version, manualDirs})`，逐个注册并收集 disposer；
   - `commands`：`createClusterCommand({engine: guardedEngine})`；
   - `webServer`：同源面板路由 + `index` 注入；**不建监听端口**，token 由宿主同源鉴权承载；
   - `subagents`：注册 `agent-cluster` provider（见 §7）。
5. 返回 `runtime.ready`（内部 promise）。`ready.runtime` 是同一 runtime 的非枚举引用，便于嵌入方读取健康态；面板、工具、命令、路由 handler 都 `await runtime.ready` 后再访问 engine。

不变量：

- `apply` 本身**不 reject**（init/quarantine/migration 失败被收敛到 ready 状态与日志），避免宿主把插件加载失败误当成崩溃；失败信号通过 §3 的状态码暴露。
- 同一次 `apply` 只注册一个统一卸载 effect；重复注册由 Cordis effect 作用域负责回收，HMR 双实例按 §6 让渡技能所有权。
- 入口模块**不引用** `node:http`/`net`/`http2`，不开监听端口；HTTP 能力只走宿主同源路由。

## 2. 配置项（`DEFAULT_CONFIG`）

未知键一律 `invalid_config` 拒绝（fail-closed，不静默忽略拼写错误）。

| 键 | 默认 | 校验/说明 |
| --- | --- | --- |
| `version` | `"0.1.1"` | 非空字符串，进快照 |
| `stateDir` | `null` | `null` 时解析为 `<DSH_HOME 或 ~/.dsh>/storages/agent-cluster`；显式值原样作为运行期根 |
| `instanceId` | `"default"` | 优先级：显式 config > 环境变量 `DSH_AGENT_CLUSTER_INSTANCE` > `default`；`^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$` |
| `strictEnvelope` | `true` | 真实宿主默认开启严格 ResultEnvelope + actualModel 回执；关闭只能显式配置 |
| `routePath` | `"/plugins/agent-cluster"` | 必须以 `/` 开头，不得含 `..`、`?`、`#`、空白 |
| `nodeTimeoutMs` | `1200000` | 1000..86400000 |
| `retentionDays` | `30` | 1..3650 |
| `capacity` | `{ effectiveK: 4 }` | `effectiveK/perCampaign/hostSessions/perModel` 1..4096（空对象合法）；`effectiveK` 默认 4 与旧行为一致 |
| `supervisorIntervalMs` | `60000` | 60000..86400000；engine 仍会 clamp 到合法区间 |
| `supervisorAutoStart` | `true` | 扁平键在解析时折算为 `supervisor.autoStart`（engine 只读嵌套键）；嵌套显式值优先 |
| `reportMaxAttempts` | `3` | 1..100；同时作为常驻团队交办终态回执的投递尝试上限（含首次） |
| `teamWatchTimeoutMs` | `3600000` | 1..86400000；常驻团队交办整体等待上限（默认 60 分钟），超时按 failed 收口 |
| `teamFollowUpTimeoutMs` | `600000` | 1..86400000；常驻团队交办追等总时限（默认 10 分钟），只在第一轮设置一次并与初始总等待的剩余期限取较小值，不按轮刷新；最多 8 轮是轮次上限，不是 8 倍时限 |
| `supervisor` | `undefined` | 允许 `intervalMs/maxAttempts/autoStart`，逐项校验；与扁平键并存时嵌套优先 |
| `policy` | `{}` | 深合并到 `DEFAULT_POLICY`（`maxParallel`、`canary`、`retryLimit`、`modelPolicy`、`nodeMode`、`timeoutMs`、`attention`、`verifierIndependentFamily`、`allowCreateWorkspace`） |
| `factory` | `{}` | 必须是普通对象，原样交给 engine 的工厂配置 |
| `modelCatalog` / `modelPriors` | `[]` | 必须是数组；模型能力仍由插件推断并标注证据 |
| `subagentProvider` | `"agent-cluster"` | 非空字符串，runner 用它指定 provider。continuable 的本地 provider（默认 `agent-cluster`、DSH 内置 `spawn`/`fork`）可预留 childId 在首请求前裁剪；非 continuable provider 自动回退旧激活路径（不传 childId） |

兼容透传键（仅当显式配置时进入快照）：`maxActiveSessions`、`effectiveK`、`maxParallel`。出于容量优先级考虑，`maxActiveSessions` 不再出现在默认对象里（否则会顶掉 `capacity.effectiveK`）；默认 `capacity.effectiveK=4` 与 NodeRunner 默认 4 等价，旧行为不变。

v3 起 `lib/index.js` **不再自己 `new LedgerStore(...)` 后传给 engine**：engine 在收到 `store` 时走 legacy 模式，只有不传 `store` 才自建 v3 `CommitWriter`+`CommitStore`，从而真正执行 v3 迁移、隔离与单实例锁。仍注入 `deps.store` 的测试/嵌入方保持 legacy 行为，用于兼容验证。

## 3. 就绪状态机与错误码

`runtimeReadiness(runtime)` 按固定顺序判定，先命中先返回：

| 顺序 | 条件 | `code` | HTTP | 语义 |
| --- | --- | --- | --- | --- |
| 1 | `runtime.disposed` | `plugin_disposed` | 503 | 已卸载，拒绝新写操作 |
| 2 | `initError` / `startupError` | `instance_not_ready` | 503 | 迁移失败、锁冲突、runner 启动失败；`details` 带原始 code/status |
| 3 | `!readySettled` | `instance_initializing` | 503 | init 进行中，稍后重试 |
| 4 | engine 处于 quarantine/readOnly | engine 自己的 code（如 `migration_blocked`） | 423 | 只读降级，读接口可用 |
| 5 | 其余 | `ok` | 200 | 正常 |

读/写边界由 `withReadinessGuard(engine, runtimeReadiness)` 代理实现：

- 仅写名单方法被拦（`GUARDED_ENGINE_METHODS`）：`startCampaign`、`addConstraints`、`addEvent`、`applyPace`、`approve`、`answerQuestion`、`attachManuals`、`applyManuals`、`cancel`、`pause`、`resume`、`steerNode`、`saveModelOverrides`、`expireQuestions`、`applyVerification`、`applyAudit`、`finalize`、`report`、`selfDecide`、`deferForHuman`、`ask`、`abandonByQuestion`、`resumeDeferredNodes`、`applyCellAcceptance`、`runNodeAction`、`recordGrantVerification`、`invalidateGrant`、`ensurePendingRequest`、`saveCampaign`、`removeCampaign`、`reconcile`、`redeliverPending`、`ensureWritable`。
- 读方法（`listCampaigns`/`getCampaign`/`summary`/`ledger`/`verifyLedger`/`constraintState`/`subscribe`/`refreshCatalog`/`exportCampaign` 等）**不拦**，面板在迁移失败/隔离时仍能显示健康态与账本。
- 抛错为 `PluginNotReadyError`：`code`、`status`、`details` 都是结构化字段，工具/命令/路由直接映射为 423/503，不返回空数组或空状态冒充成功。
- 写方法抛错优先用 engine 自身的 `QuarantineError`（code/status 已由 engine 提供），guard 只负责前置状态，不重复包装。

## 4. init 失败/隔离时的可见性

- 面板路由与 index 注入**无条件注册**，即使 init 失败或进入隔离；路由 handler `await runtime.ready` 后交给 server，server 读 engine 的 `quarantine` 状态渲染只读面板。
- `cluster_*` 写工具与命令在失败态返回 `{ok:false,code,status,message}`（工具）或命令错误文本，**不缓存旧数据、不伪报成功**。
- 周期汇报、监管 tick、写账本在隔离态由 engine 自己拒绝（见 engine 契约），插件层不再提供第二条写路径。
- 卸载时正在进行的 init 不产生未处理拒绝：ready 的 catch 分支记录 `init after dispose`，并只补释放一次 engine（`engineReleased` 幂等门）。

## 5. 卸载顺序与失败隔离（`disposeRuntime`）

统一 disposer 由 `ctx.effect` 触发，顺序固定、每步只调用一次、单步失败不阻断后续：

1. `engine.dispose()`（不存在则回退 `engine.close()`）：停监管、停执行、释放 v3 单实例锁；`engineReleased` 保证 init 竞态下不重复释放。
2. `runner.dispose()`：停子代理执行器并等待在途 session 收尾。
3. `server.dispose()`：注销同源路由/注入（宿主无此方法时跳过）。
4. `manuals.dispose()`：释放共享手册目录句柄/缓存。
5. `cleanupInstalledSkill`：按 §6 规则条件清理 `runtime.skills` 中的两个 skill（agent-cluster 与 prompt-craft）；单测兼容旧的 `runtime.skill` 字段。

返回值 `{ok, order, errors}`：`order` 是实际尝试的步骤名（含失败步骤），`errors` 每项 `{step,code,message}`。整体 `disposePromise` 幂等，第二次调用返回同一结果，不重复触发副作用。

## 6. 技能安装与卸载（fail-closed 的所有权）

路径：

- 两个用户可见 skill：`agent-cluster`（治理/角色）与 `prompt-craft`（提示词/技能编写与盲测），各自安装到 `<DSH_HOME 或 ~/.dsh>/skills/<name>/SKILL.md` 与同目录 `reference/*.md`；
- 所有权标记：agent-cluster 沿用 `<stateDir>/skill-owner.json` 兼容升级路径；prompt-craft 使用 `<stateDir>/skill-owner-prompt-craft.json`。标记包含 `instanceId`/`applyId`/`digest`/`claims`，并记录 `files` 中 SKILL 与 reference 的 digest。

安装规则：

1. 目标文件不存在 → 写入并认领标记。
2. 文件内容与当前 SKILL.md 一致 → 幂等，仅刷新标记（新 `applyId` 接管）；reference 同样比较内容并按 digest 更新。
3. 文件存在但内容不同：
   - 有本实例标记且文件 digest 仍等于标记 digest（同实例旧版本）→ 允许升级覆盖；
   - 无标记 / 标记属于其他实例 / 文件已被本地修改 → **拒绝覆盖**，返回 `{ok:false,reason:"skill_modified"|"owned_by_other_instance"}`，日志告警。
4. 安装异常（目录只读等）只记录日志并返回失败，不阻断插件装配（技能是增强，不是核心路径）。

卸载规则：仅当标记仍属于当前 `instanceId + applyId` 且文件 digest 等于标记记录的 digest 时删除 SKILL 与未改 reference，并清理空目录；本地修改、标记缺失、已被 HMR 新实例接管时保留文件/claim（所有权让渡），不误删用户内容。两个 skill 各自清理，互不影响。

## 7. 子代理 provider

```js
{
  name: "agent-cluster",
  inheritsParentContext: false,
  continuable: true,
  capabilities: {
    agentOptions: true,
    agentPreset: false,
    depthLimit: true,
  },
}
```

- `agentPreset: false`：本 provider 只接受 `agentOptions` 与会话参数，不实现命名 preset；宿主 UI 不应展示 preset 选择。
- `continuable: true` 由 DSH 0.4 宿主本地续跑管理器接管，provider 不提供 `prepareContinuable` / `start`；`capabilities` 只声明 `agentOptions`、`agentPreset`、`depthLimit`。
- `inheritsParentContext: false`：子节点不继承父会话消息，只拿显式 prompt/上下文参数。

## 8. 手册目录

- v3 默认：内置手册目录 + `<stateDir>/shared/manuals`（多实例共享）。
- legacy 兼容：注入 `deps.store` 时沿用 `<stateDir>/manuals`（旧测试/嵌入）。
- 手册仍由 engine 的 `attachManuals/applyManuals` 管理，插件入口只决定根目录。

## 9. 相对 v2 的行为变化（需评审确认）

1. 默认 `strictEnvelope=true`：节点结果必须带合法信封与 actualModel 回执；旧 structured 路径只在显式 `strictEnvelope=false` 时保留。
2. 不再注入 `LedgerStore`：运行期走 v3 `CommitWriter/CommitStore`，迁移失败/隔离可通过面板看到，而不是静默 fallback。
3. 配置未知键拒绝；容量改用 `capacity` 对象（默认 `effectiveK=4`）；`supervisorAutoStart` 折算为嵌套键。
4. `apply` 返回 `runtime.ready` 且不 reject；卸载统一释放 engine/runner/server/技能，并保证幂等。
5. 面板路由在 init 失败/隔离时仍存在，写操作按 §3 返回 423/503。

## 10. 验证

```bash
cd dsh-plugin && node --test tests/index-wiring.test.js   # 19/19
cd dsh-plugin && npm test                                 # 全量，基线 536+
```

覆盖：配置默认/优先级/非法值、注册数量与无自建端口、面板 ready 等待、provider 能力、init 失败可见性、隔离 423、初始化中 503、卸载后 503、guard 读写边界、释放顺序/幂等/失败隔离/init 竞态、技能幂等与本地修改保护、HMR 所有权让渡、共享手册根目录。
