# CapacityScheduler 契约 v3 — 跨 campaign 全局容量预留与可取消队列

来源：`dsh-plugin/lib/capacity.js`（实现）、`dsh-plugin/tests/capacity.test.js`（19 条单测）。
依据：spec 0003 §7.1 P0-6（全局容量不全局）、§8.1 模块表（`lib/capacity.js`）、§8.4 账本事件（`capacity.acquired / released / queued / cancelled`）；`AGENTS.md` 铁律 7（`Σ concurrency ≤ effectiveK`）。
状态：v3 实施单元 A5 冻结接口（2026-12-14）。本文件只描述**已实现的内存调度层**；runner / engine / 账本接线属于后续单元，不在本契约的"已完成"范围内。

## 1. 为什么需要这一层

`profile.concurrency` 只约束单个 campaign，`maxActiveSessions` 是另一套上限；多 campaign 并行时各自放行，合计会超过 `effectiveK`。把"还能不能开新单元"的判断散落在 runner 里，无法保证：

- 两个 campaign 各自没超自己的 `maxParallel`，但总量超了全局有效容量；
- 同一个模型被多个 campaign 同时打满，绕开模型维度上限；
- campaign 被 pause/cancel 后，排队中的预留没人清理，槽位"泄漏"。

因此 v3 收敛为唯一的内存调度器 `CapacityScheduler`：所有"开工前先占槽"的动作都经过 `reserve()`，所有结束路径都必须 `release()`。本模块是纯状态机 + 队列，不做选型、不执行任务、不写磁盘、不产生 timer。

## 2. 数据模型

### 2.1 上限

| 字段 | 语义 | 构造要求 | 运行期可调 |
| --- | --- | --- | --- |
| `effectiveK` | 全局有效容量（由 `contracts.effectiveK` 或 `assertEffectiveK` 算出后传入） | 安全整数 `≥1` | `setLimit` 允许 `≥0` 的有限安全整数 |
| `perCampaign` | 单个 campaign 的并发上限（`campaign.profile.concurrency` / `maxParallel`） | 安全整数 `≥0` 或 `Infinity` | 同左 |
| `perModel` | 单个模型的并发上限 | 安全整数 `≥0` 或 `Infinity` | 同左 |
| `hostSessions` | 宿主 session 上限（`maxActiveSessions`） | 安全整数 `≥0` 或 `Infinity` | 同左 |

- 缺省：`perCampaign = perModel = hostSessions = Infinity`（不设上限）；`effectiveK` 无缺省，必须显式给出。
- **总量上限 = `min(effectiveK, hostSessions)`**：宿主实际能提供的 session 数是最硬的约束，`effectiveK` 再大也不能超过它。
- 一个请求要**同时**满足三个上限才被授予：总量（`min`）、本 campaign、本模型；`count` 按整块占用，不拆分。
- 本模块不自己推导 `effectiveK`，也不读取角色容量；角色容量的合法性由 `contracts.js` 在更上游保证（缺项即 0，fail-closed）。

### 2.2 Reservation

`reserve()` 成功后 resolve 一个**冻结**对象：

```json
{
  "id": "rsv_1",
  "campaignId": "campaign-a",
  "role": "execute",
  "modelKey": "provider/model-a",
  "count": 1,
  "grantedAt": 1765680000000
}
```

| 字段 | 语义 |
| --- | --- |
| `id` | 进程内单调递增的 `rsv_<n>`，只用于 `release(id)` 与审计关联，不跨进程 |
| `campaignId` / `role` | 申请时原样保留，便于账本标注"谁占了槽位" |
| `modelKey` | 申请时的模型键；缺省 `null`，表示该预留不占模型维度额度 |
| `count` | 本次占用的槽位数（安全整数 `≥1`） |
| `grantedAt` | 实际授予时刻，来自构造参数 `now()`，测试可注入假时钟 |
| `release()` | 幂等释放；等价于 `scheduler.release(id)`，返回 `boolean` |

reservation 对象带 `release()` 方法，调用方在 `finally` 中归还即可，不必自己保存 id 与 scheduler 的映射。

### 2.3 snapshot

`snapshot()` / `stats()`（别名）每次返回**新对象**：

```json
{
  "inUse": 2,
  "byCampaign": { "campaign-a": 1, "campaign-b": 1 },
  "byModel": { "provider/model-a": 2 },
  "queued": 1,
  "effectiveK": 3,
  "limits": {
    "effectiveK": 3,
    "perCampaign": 2,
    "perModel": 4,
    "hostSessions": 4
  }
}
```

- `inUse`：已授予预留的 `count` 之和；`byCampaign` / `byModel` 按 key 排序，只列非零项，普通对象（可直接 `deepEqual` / `JSON.stringify`）。
- `queued`：仍在排队、尚未授予的请求数（已 abort / 已 dispose 的不算）。
- `effectiveK` 与 `limits.effectiveK` 始终相同（顶层字段是面板/日志的便捷投影）。

## 3. 生命周期

```
reserve(opts)
   │
   ├── 参数非法 / 已 dispose ──────────────► reject(422 capacity_invalid)
   ├── signal.aborted 已为 true ───────────► reject(409 capacity_aborted)
   │
   └── 入队 ──► 立即 _schedule()
                 │
                 ├── 三维都装得下 ──► 授予：先记账，再 resolve(reservation)
                 │                        │
                 │                        └── release(id) ──► 归还并立即调度下一个
                 │
                 └── 装不下 ──► 排队（未决 Promise，无 timer）
                                 │
                                 ├── 容量释放/上限调高 ──► 授予
                                 ├── signal abort ──────► reject(409)，不占任何计数
                                 └── dispose() ─────────► reject(409)，清空全部状态
```

### 3.1 授予是同步的，Promise 在 microtask 恢复

`reserve()` 在调用栈内完成"判断 + 入队 + 尝试授予 + 更新计数"，被授予的 Promise 在随后 microtask 里 resolve。因此：

- `release()` 之后立刻读 `snapshot()` 就能看到槽位已归还、下一个已授出（`queued` 已减少）；
- 不存在"释放了但还没调度"的窗口，也不存在需要 `setImmediate` / `setTimeout` 才能推进的状态。

### 3.2 排队与公平

- 排队按 `reserve()` 调用顺序 FIFO。
- 每次调度**从队头向后扫描**，授予所有当前可行的请求；暂时不可行的请求**保留原位**，不放宽、不降级、不拆分。
- 跳过不可行项是刻意行为：若队头被 `perCampaign` 卡住，后面的其他 campaign 仍然可以使用空闲槽位；否则一个饱和 campaign 会阻塞所有 campaign 的调度。代价是被卡住的队头可能被后面的请求"超车"，但它一旦重新可行就会在下一轮扫描中被授予，不会饿死。
- 排队 Promise 不持有定时器、不轮询；只有 `release / setLimit / abort / dispose` 会触发重新调度。

### 3.3 中部取消（abort）

- `signal` 只在**排队期**生效：abort 时从队列摘除、`reject(409 capacity_aborted)`、解除监听器，不改变任何计数。
- **授予后 abort 不会自动释放槽位**。决策理由：granted 之后底层 agent session 可能正在启动或收尾，自动回收会让"仍在运行的 session"与 `inUse` 脱节，造成实际并发超限；调用方必须在 `try/finally` 里 `release()`，abort 路径同样走 finally。abort 只负责把"还没开始"的请求取消掉。
- 空位被 abort 请求让出后立即重新调度，不会漏掉后续可行请求。

### 3.4 释放与幂等

`release(id)` / `reservation.release()`：

- 已授予：扣减 `inUse` / `byCampaign` / `byModel`，删除记录，立即 `_schedule()`，返回 `true`；
- 未知 id、已释放、dispose 之后：返回 `false`，不改变任何计数；
- 同一 reservation 重复调用安全（第二次返回 `false`）。

### 3.5 dispose

`dispose()`：

- 拒绝全部排队请求（`409 capacity_aborted`），清空 reservations 与全部计数，返回被拒绝的排队数；
- 不驱逐、不异步通知已授予的 reservation：它们可能正处于 engine 的 teardown 中，`release()` 之后变为 no-op；
- 幂等：重复调用返回 `0`；
- 之后 `reserve()` 一律 `reject(422 capacity_invalid)`，`setLimit()` 同步 `throw(422 capacity_invalid)`。

### 3.6 运行期调整上限（setLimit）

`setLimit(name, value)` 同步校验、改写上限、立即调度，返回新 `snapshot()`。

- `name` 只接受 `effectiveK / perCampaign / perModel / hostSessions`；
- **调低不驱逐**：已授予的 reservation 保持原样（`inUse` 可以暂时高于新上限），只影响新预留与排队者；排队者要等到 `inUse` 回落到界线以下才放行；
- **调高立即生效**：排队者在本调用返回前完成记账（`snapshot().inUse` 已增加），Promise 随后 resolve；
- 恢复 `Infinity` 只影响之后的判断，不清空已占用。

## 4. 错误契约

```js
class CapacityError extends Error {
  name = "CapacityError";
  code = "capacity_aborted" | "capacity_invalid";
  status = 409 | 422;
  details = { field, reason };   // 仅 capacity_invalid
}
```

| code | status | 触发场景 | 同步/异步 |
| --- | --- | --- | --- |
| `capacity_aborted` | 409 | 排队中被 signal abort；dispose 取消排队；reserve 时 signal 已 aborted | `reserve` reject |
| `capacity_invalid` | 422 | 构造参数非法；reserve 参数非法；setLimit 名称/取值非法；dispose 后 reserve / setLimit | `reserve` reject；constructor / setLimit 同步 throw |

参数校验全部**不做类型强转、不做 trim 后接受、不猜默认值**：

| 参数 | 规则 |
| --- | --- |
| `effectiveK`（构造） | 安全整数 `≥1`；`0`、负数、小数、`NaN`、`Infinity`、字符串一律 422 |
| `perCampaign` / `perModel` / `hostSessions` | 安全整数 `≥0` 或 `Infinity` |
| `now` | 必须是函数，供测试注入假时钟 |
| `campaignId` | 非空字符串，长度 1–128，不含控制字符，trim 后非空 |
| `role` | 非空字符串，长度 1–64，同上 |
| `modelKey` | `null`（缺省）或非空字符串，长度 1–200，同上 |
| `count` | 安全整数 `≥1`，缺省 `1` |
| `signal` | `null`/缺省，或 `{aborted: boolean, addEventListener, removeEventListener}`；Node 原生 `AbortSignal` 满足 |
| `setLimit("effectiveK", v)` | 有限安全整数 `≥0`（`0` 表示暂停放行，不允许 `Infinity`） |
| `setLimit(其余, v)` | 同构造规则，允许 `Infinity` |

## 5. 测试覆盖（19 条，`dsh-plugin/tests/capacity.test.js`）

| 组 | 覆盖点 |
| --- | --- |
| 常量/构造 | 导出常量、fetch 默认 limits、snapshot 形状、`stats()` 别名、`now` 注入、构造非法参数 |
| 基本生命周期 | reserve/release 计数、`byCampaign`/`byModel`、reservation 形状与冻结、`release` 幂等（未知/重复） |
| 全局总量 | effectiveK 打满时排队；release 后**同步**记账、microtask resolve |
| FIFO | 1 槽位 3 个排队，逐个释放按 c1→c2→c3 顺序授予 |
| perCampaign | 同 campaign 排队、其他 campaign 不受影响 |
| perModel | 同模型排队、不同模型不受影响、`modelKey=null` 不占模型额度 |
| hostSessions | 与 effectiveK 取 min；抬高 hostSessions 后同步放行排队者 |
| count | `2+2 > effectiveK=3` 时整块排队、不拆分 |
| abort | 排队中取消不泄漏、后续 release 不授予已取消请求；已 aborted signal 立即拒绝；畸形 signal 拒绝；**授予后 abort 不自动释放** |
| 非法参数 | campaignId/role/modelKey/count/options 全部 422；setLimit 未知名称/负数/小数/NaN/字符串拒绝且状态不变 |
| setLimit | 调低不驱逐、新预留排队、释放到界线以下才放行；调高/恢复 Infinity 立即调度 |
| dispose | 拒绝排队并返回数量、清空计数、旧 release 变 no-op、之后 reserve/setLimit 拒绝、重复 dispose 幂等 |
| 排队扫描 | 队头被 perCampaign 卡住时后面的 campaign 仍能获得槽位 |
| 峰值证明 | 10 个 campaign × 4 轮共 40 个请求循环，并发峰值 ≤ `min(effectiveK, hostSessions)`，全部释放后 `inUse/queued/byCampaign/byModel` 归零 |

峰值用例同步启动 40 个 `reserve()` 后立刻断言"3 个已授予、37 个排队"，随后用 `await Promise.resolve()` 制造授予/释放交错，证明任意时刻 `inUse ≤ min(effectiveK, hostSessions)`，且不依赖任何真实等待。

## 6. 接线约定（后续单元）

```js
const capacity = new CapacityScheduler({
  effectiveK: assertEffectiveK(profile.capacity),   // contracts.js 严格版
  perCampaign: campaign.profile.concurrency,        // campaign maxParallel
  perModel: modelLimit,                             // 模型维度上限，无则 Infinity
  hostSessions: config.maxActiveSessions,           // 宿主 session 上限
});

const slot = await capacity.reserve({
  campaignId, role, modelKey, count: 1, signal: campaign.signal,
});
try {
  await runner.execute(...);
} finally {
  slot.release();                                   // 成功、失败、abort 都必须归还
}
```

- campaign pause/cancel：先 abort campaign 的 signal（取消其排队），已授予的由各执行单元在收尾时 `release()`；engine 停摆时 `dispose()` 一次，排队全部取消。
- 账本事件 `capacity.acquired / released / queued / cancelled` 由接线层在 `reserve()` resolve/reject 与 `release()` 返回 `true` 的调用点写入，本模块不直接写账本，避免纯逻辑层依赖 I/O。
- 本模块单进程内存态；跨进程/持久化不在此契约内。

## 7. 接口歧义与取舍记录

| 问题 | 决定 | 理由 |
| --- | --- | --- |
| `hostSessions` 是不是"另一个 effectiveK"？ | 只作为总量上限 `min(effectiveK, hostSessions)`，不单独传 `role` 维度 | 宿主 session 数不区分角色；角色容量已由 `effectiveK` 汇总 |
| `perModel` 的模型键谁归一？ | 调用方传入已归一化的 `modelKey`，模块只做字符串相等 | 选型/模型归一在 `lib/models.js`，调度层不重复解释 |
| `abort` 已授予的预留要不要自动 release？ | 不自动，只由调用方 `release()` | 底层 session 收尾期间自动回收会超卖；abort 的语义是"取消还没开始的" |
| 调低上限要不要驱逐/拒绝已授予？ | 不驱逐，`inUse` 可暂时高于上限 | 驱逐会造成执行中的单元被强行中断；容量只约束"新开工" |
| `setLimit("effectiveK", 0)` 合法吗？ | 合法（暂停放行），构造时仍要求 `≥1` | 运行期允许暂停扩容；启动时 `0` 意味着根本不该建调度器，fail-closed |
| 跳过不可行队头是否破坏公平？ | 接受"超车"，但不可行项保留原位，重新可行即授予 | 避免一个饱和 campaign 把全局空闲槽位锁死；不存在永久饥饿 |
| `dispose()` 要不要异步通知已授予者？ | 不同步通知；`release` 变 no-op | 调用方通常已在 teardown，重复通知会让完成回调与关闭流程竞争 |

## 9. W67/W68 补充（2026-12-18，0021）：权重预留约定，不改调度器算法

- **W67**：自动修复轮不新增调度器参数/配额。重开的 producer 与全新 verifier 走既有节点派发、`reserve`/`release`；父 campaign 仍占原有全局槽位，修复轮不额外超卖。`maxFixRounds` 是引擎轮次额度，不是容量配额。
- **W68 整块权重**：调度器 `reserve({campaignId,role,modelKey,count,signal})` 的 `count` 对 `teamRole==="lead"` 传 `weight=1+teamSize`（普通节点 1）。`effectiveK` 与四项 limits 语义不变；计划期另加 `effectiveK≥1+max(teamSize)` 硬门（见 `plan-v3.md §15`），保证整组可一次获批。整组在同一 `reserve` 中一次性占用 N+1 个槽位，**不拆成 lead+成员多次申请**；释放沿同一 reservation 整块归还。并发计数/perModel/campaign 维度口径不变。
- **资源保护**：受管成员未被调度器单独放行，不允许成员再派生（deny 含 `subagent`）；团队成员不另计 `unit/count`，不扩大真实分母。容量不足时 lead 不先开工（避免先跑 lead 再等不到成员）。无新 API、无配置项。
- **第二轮红队交叉说明（最终）**：P1-3 受管 lead 强制 `session` 不改变 `weight=1+teamSize` 整块预留；被拒绝的 `subagent` 执行体在 plan 期/runner 启动前即挡下，不占容量。P1-4 异常路径经 `finalizeTeamAttempt` 后仍走既有统一释放，容量不泄漏、不重复归还。P2-6 `TeamRegistry` 只增不删是进程内存风险，不属于容量配额/调度器限制，本契约不声称已解决。 **（2026-12-18 后续修复，未发版：TeamRegistry 已按 TEAM_RETENTION_LIMIT=64 有界，仅淘汰最早 finalize 的团队，活跃/closed 未 finalize 团队不淘汰，并清理 memberToLead 与 childParents；projectTeam/projectTeams 已改为 ref-<12hex> 脱敏短引用（同投影内稳定可关联），label/reason/message/error 复用深度净化+截断（≤300/≤120），teamView 第二层保留；回归见 tests/team.test.js、tests/w68-backend.test.js。）**
