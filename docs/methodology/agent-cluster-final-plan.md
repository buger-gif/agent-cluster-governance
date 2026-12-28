# Agent 集群治理最终方案

> 版本：v3.0 · 2026-12-13
>
> 适用形态：人类打开一个 DSH 根会话并派发任务，当前配置中已有多个模型及其能力等级。
>
> 核心架构：**人类最终负责、S4 单一接口、稳定治理宪法、分阶段自适应 ProfileTree、按模型能力分工**。
>
> 当前证据状态：`conditional + pilot + B`。Lean 已检查模型内不变量，但现实分类、执行绑定、真实性能和非作者评审尚未完成。只允许离线/只读试点，不据此直接接管生产任务。

## 0. 最终结论

以后使用 Agent 集群，不再让每个长会话各自发明组织，也不再给所有任务套同一种“监工—lead—worker”模板。统一使用下面的生成过程：

```text
人类只向 S4 说明目标
→ S4 读取任务、模型目录、工具权限、容量和历史状态
→ 按阶段形成 TaskSpec / ModelNeed / Deadline
→ 生成候选 profile 和模型分配
→ 硬约束过滤：TaskSpecValid + ProfileValid + AssignmentValid + CellValid
→ 在合格解中比较验收工期、全成本和人类注意力
→ 小样本 canary → 分层执行 → 独立验收 → 检查点重分类
```

不变的是治理宪法：人类单点对话、最小权限、真实分母、独立保证、证据外置、共享写互斥、全局容量、失败关闭、决策/P0 才主动打断。

可变的是运行方案：拓扑、任务粒度、worker 数、模型选择、同步/异步、验收抽样、检查点密度和摘要频率。

### 0.1 一句话回答几个关键问题

- **同类任务怎么提速**：共享准备一次，独立单元有界 MapReduce，完成即进入集成/验收；优化 `T_first_accept` 和 `T_all_accept`，不看生成量。
- **不同任务怎么治理**：根据耦合、写模式、风险、验收 oracle、持续时间和不确定性选择不同拓扑。
- **能否套娃**：可以，但管理细胞默认最多两层；全树共享容量，父子分别验收，不允许每层各自拿满资源。
- **不同模型怎么分工**：按任务所需能力和验证独立性分配，不是最强模型做全部，也不是便宜模型做全部。
- **人类是否要跟很多 Agent 沟通**：不需要，只与 S4 一个根会话沟通；其他角色通过任务、证据和异常账本协作。
- **模型能否替代人类批准**：不能。R3 始终需要人类批准，模型更强也不能替代。
- **同一模型能否冒充独立验证**：普通验证至少要求不同会话；高风险语义验证要求不同模型族或独立证据/方法。

## 1. 第一性约束：先定义什么不能被优化掉

### 1.1 四层优先级

| 层级 | 内容 | 违反时的动作 |
|---|---|---|
| L0 责任与真实性 | 人类责任、权限、范围、原始证据、最低质量、诚信 | 拒绝或停止，不能被其他收益补偿 |
| L1 可执行性 | 合法任务分母、依赖、容量、写互斥、状态、止损与补偿控制 | 不派发、隔离或安全暂停 |
| L2 交付目标 | 验收工期、全生命周期成本、模型成本、人类注意力 | 只在 L0/L1 合格解中优化 |
| L3 方案偏好 | 简单性、可解释性、可回退性、模型使用偏好 | 用于同等级方案比较 |

硬 deadline 属于 L1：预计无法满足时返回 `none` 或升级，不能称“合格但较慢”。软时延目标才属于 L2。

动作不可逆不等于控制面不可恢复。R3 可以经人类批准执行，但必须有审批记录、幂等/副作用核查、停止条件和补偿控制。

### 1.2 优化目标

```text
在 L0/L1 全部满足的解集合中，最大化已验证价值 / 全生命周期成本

全生命周期成本 = 执行 + 协调 + 验收 + 返工 + 监控
               + 预期事故损失 + 人类注意力 + 模型差异成本
```

速度、低成本、少提醒和更高模型等级都不能抵消 L0/L1 失败。

## 2. 日常 DSH 使用场景

### 2.1 你实际怎么使用

你打开一个 DSH 根会话，说：

> 处理 30 个仓库迁移，做截图核对和 Lean 检查，最后有 2 个生产变更需要处理。

当前 DSH 配置中能看到多个模型及能力描述。S4 读取的是**当前模型目录和运行状态**，而不是假设“某个模型永远适合当 lead”。目录 schema 示例见 `cases/agent-cluster-governance/evidence/dsh-models.example.yaml:1`，混合任务示例见 `cases/agent-cluster-governance/evidence/dsh-task-request.example.yaml:1`。

### 2.2 S4 生成的方案示例

| 阶段 | 任务结构 | 执行拓扑 | 模型分配 | 验证/审批 |
|---|---|---|---|---|
| 资产与输入整理 | 低不确定、机器可验收、30 个独立单元 | deterministic pipeline | 脚本优先；fast-general 处理残差 | schema、哈希、回放 |
| 24 个独立仓库迁移 | 高不确定、同类、分区写 | MapReduce，k≤4 | code-specialist 生产；deep-reasoning 独立复核 | 不同会话、不同模型族；每仓独立证据 |
| 4 个截图核对 | 独立、视觉语义 | MapReduce，k≤2 | vision-specialist | 原图与界面状态复核 |
| Lean 检查 | 生产者—消费者依赖、机器验收 | dynamic DAG | formal-specialist；必要时 deep-reasoning 综合 | Lean 构建、公理审计、负例 |
| 2 个生产变更 | 共享写、R3、不可逆 | serialWorkflow，k=1 | 强模型只辅助分析 | 人类逐项批准；超时安全暂停 |

你只会看到 S4 的一张方案摘要和必要决策卡，不会收到这些执行角色的分别提问。

### 2.3 执行期间

- 迁移单元完成即进入验证，不等 24 个仓库全部完成。
- 验证模型与生产模型不同族，验证会话也不同。
- 截图和 Lean 可以与其他单元并行，但共享写生产变更保持串行。
- 如果某模型不可用，S4 只能选择另一个**同样合格**的模型、降低并发或安全暂停，不能静默换弱模型。
- 模型配置在批次内冻结；确需调整只能在检查点重新编译并重新过门。

## 3. 任务输入：`TaskSpec` 与 `ModelNeed`

### 3.1 任务结构字段

| 字段 | 取值 | 用途 |
|---|---|---|
| `uncertainty` | low / high | 确定性工艺或语义探索 |
| `coupling` | independent / producerConsumer / reciprocal | 独立、DAG、强相互依赖 |
| `writeMode` | readOnly / partitioned / shared | 读、分区写、共享写 |
| `risk` | r0 / r1 / r2 / r3 | 自动、局部可逆、officer、人类审批 |
| `oracle` | machine / semantic / human | 机器、独立语义或人类价值验收 |
| `duration` | oneShot / campaign / continuous | 单次、战役、连续值守 |
| `shape` | homogeneous / heterogeneous | 同类或异质任务 |
| `units` | 正整数 | 权威工作分母 |
| `independentUnits` | `0..units` | 当前真正可并行单元数 |
| `hardDeadline` | 可选时间 | 无法满足即拒绝或升级 |

`TaskSpecValid` 至少要求：

```text
units > 0
independentUnits ≤ units
范围、风险所有者、写模式和验收方式已知
关键分类缺失时不能按确定任务派发
```

以下输入直接拒绝：`units=0`、`independentUnits>units`、未知风险级、未知写模式、未知审批所有者、硬 deadline 必然无法满足。

### 3.2 模型需求字段

| 字段 | 含义 |
|---|---|
| `requirements` | reasoning/coding/research/vision/formal/longContext/toolUse 及最低等级 |
| `context` | 本任务所需上下文容量 |
| `requiresTools` | 是否必须可靠调用工具 |
| `requiresIndependentFamily` | 高风险验证是否必须换模型族 |
| `dataAllowed` | 数据分类是否允许该模型处理 |
| `maxParallel` | 该模型自身的并发限额 |
| `costPerUnit` / `latencyTier` | 成本与时延偏好，只在合格模型中比较 |

能力等级 `0–3` 只表示不适合、基础、标准、强。它们来自 DSH 配置时是 `declared`，必须用真实任务结果校准，不能当成客观能力证明。

## 4. 七种组织拓扑及其选择规则

| 拓扑 | 适用条件 | 默认并发 | 典型场景 |
|---|---|---|---|
| `deterministic` | machine oracle + low uncertainty | 受工具/全局容量限制 | 总表、结构化数据管线 |
| `single` | 单工作单元、非连续任务 | 1 | 长单线任务、微任务 |
| `serialWorkflow` | R3，或需要串行的任务 | 1 | 生产变更、不可逆动作 |
| `mapReduce` | independent、units>1、非共享写、非 R3 | `min(independentUnits,effectiveK)` | 同类审计、独立调研、独立代码单元 |
| `dynamicDAG` | producerConsumer、非共享写、非 R3 | 按就绪依赖和全局容量 | 示例项目、动态搜索、流水线 |
| `smallCell` | high uncertainty 且 shared/reciprocal | 1 个管理细胞 | 强耦合工程、复杂排障 |
| `eventDriven` | continuous 且非 R3 | 单消费者，持久状态 | IM 值守、连续事件处理 |

`topologyFor` 的保守优先级：

```text
R3
→ continuous
→ shared / reciprocal（高不确定 smallCell，否则 serialWorkflow）
→ producerConsumer
→ machine + low uncertainty
→ homogeneous independent units>1
→ independent units>1
→ single
```

连续任务与 R3 同时出现时，R3 优先，使用 serialWorkflow；连续普通任务使用 eventDriven。连续任务统一要求单消费者和持久化。

### 4.1 `ProfileValid` 必须通过的检查

一个候选不能通过改标签或调大数字蒙混过关：

```text
TaskSpecValid
0 < concurrency ≤ min(independentUnits, effectiveK)
TopologyCompatible
singleHumanInterface = true
independentVerify = true
requiresPersistence → persistentState = true
shared → concurrency = 1 且有写保护
reciprocal → concurrency = 1
r2 → approval ≠ automatic
r3 → human + concurrency = 1 + serialWorkflow
oracle = human → humanValidation
continuous → concurrency = 1 + persistentState
single / smallCell / serialWorkflow → concurrency = 1
```

`effectiveK = min(execute, integrate, verify, tool)` 是**编译期保守派发上限**，不是流水线稳态的唯一速率模型。实际运行可分别观察各阶段速率，用有界 WIP 控制队列，但不能突破该上限。

## 5. 自适应策略编译

### 5.1 按阶段编译，不给混合任务贴一个总标签

“只读侦察可并行、实际利用需 R3”不能被一个总 TaskSpec 正确表达。先拆成阶段或细胞，再分别编译：

```text
recon：readOnly + independent → MapReduce
exploit：shared + R3 → serialWorkflow + 人类批准
report：producerConsumer + machine/semantic → dynamicDAG 或单一综合者
```

这既避免把 exploit 错误放行，也避免把 recon 无谓串行化。

### 5.2 候选方案

- **O0 固定模板**：现有流程，作为回退基线。
- **O1 静态规则**：有限拓扑和固定映射，适合任务稳定、重可解释性的场景。
- **O2 受约束自适应**：按阶段生成拓扑、并发和模型分配，适合混合和动态任务。

候选不是任意组合。先过滤，再比较：

```text
价值/质量/安全不合格 → 淘汰
容量或模型不合格 → none
剩余方案 → 比较 T_accept、全成本、人类决策需求、可回退性
```

### 5.3 分类失败与模型失败

- 分类不明：`k=1`、只读、独立复核；缺关键字段则 `none`，只通过 S4 请求决定。
- 无容量：返回 `none`，记录原因、恢复条件和负责人，不能永久沉默等待。
- 无合格模型：返回 `none`，不得降低能力要求、数据政策或独立验证标准。
- 执行偏离 profile：冻结相关范围，保留版本和证据，回退 O0/O1。

## 6. ProfileTree：可以套娃，但全树共同受控

### 6.1 合法递归

```text
根细胞：MapReduce
├─ 子细胞 A：Small Cell
│  ├─ 路由组 1：MapReduce
│  └─ 高风险动作：serialWorkflow
├─ 子细胞 B：Deterministic Pipeline
└─ 子细胞 C：Single
```

### 6.2 全树硬约束

```text
Cell.depth ≤ 2（仅管理细胞，不限制普通任务 DAG 深度）
Σ 全树 concurrency ≤ effectiveK（全局唯一预算）
每个节点分别满足 ProfileValid
每个共享资源由唯一 owner 持有写锁
节点验收 = 本节点 AcceptedUnit + 本节点 integrationValidated + 所有子节点 CellAccepted
```

子节点全绿不会自动推出父节点完成。父节点仍要做集成验证和父级目标 validation。

### 6.3 资源互斥与结构化幂等

每次写入至少绑定：

```text
resource + owner + currentOwner
fencingToken + currentToken
campaign / task / action / inputHash 组成的 ActionKey
completedKeys
```

以下全部拒绝：当前资源已有其他 owner、token 过期、ActionKey 已完成。不能只把 worker 标成 k=1 就宣称全局共享写安全。

### 6.4 DAG 边界

当前 Lean 证明的是 ProfileTree 的容量和父子验收，不是完整动态 DAG 调度器。真实运行必须另外保证：节点与边有版本、依赖 rank 向前、无环、动态节点经授权、父节点不会提前完成。未完成这些实现级检查前，不能宣称 DAG 已被 Lean 验证。

## 7. 按模型能力分配任务

### 7.1 合格模型判定

```text
ModelEligible =
  available
  ∧ dataAllowed
  ∧ maxParallel > 0
  ∧ contextLimit ≥ need.context
  ∧ (requiresTools → toolAllowed)
  ∧ 对每个 required capability：model.level ≥ required.level
```

`chooseModel` 从当前目录中按**政策排序**选择第一个合格模型。默认排序是“足够能力下的较低总成本”，不是“最强优先”。没有合格模型时返回 `none`。

### 7.2 角色与模型建议

| 角色 | 优先能力 | 选择原则 |
|---|---|---|
| 分类、路由、结构化摘要 | toolUse、research、低成本 | 快模型/脚本优先，避免浪费强模型 |
| 确定性执行 | toolUse、规则稳定性 | 工具优先，模型只解残差 |
| 代码生产 | coding、reasoning、toolUse | 编码模型，按独立写区并行 |
| 调研检索 | research、toolUse | 可并行，保留原始引文 |
| 大上下文综合 | longContext、reasoning | 长上下文模型，单一综合 owner |
| 截图/界面核对 | vision、toolUse | 视觉模型，原始图像复核 |
| Lean/形式化 | formal、reasoning、toolUse | 形式化模型，机器复核证明 |
| 高风险语义验证 | reasoning + 独立模型族/方法 | 不因便宜或同族而降低独立性 |
| R3 风险接受 | 不属于模型能力 | 只能由人类承担 |

### 7.3 生产与验证需求分别计算

Lean 中使用 `AssignmentValid producerNeed verifierNeed assignment`：

```text
ModelEligible producerNeed producer
∧ ModelEligible verifierNeed verifier
∧ producerSession ≠ verifierSession
∧ (verifierNeed.requiresIndependentFamily → producer.family ≠ verifier.family)
```

这意味着生产者和验证者可以有不同的能力门槛、成本和上下文要求。高风险验证不能只换角色名，也不能只换会话。

### 7.4 能力目录校准

- `declared`：DSH 配置中的能力描述，只作为先验。
- `benchmarked`：代表性小任务上的验证结果。
- `observed`：真实运行的一次通过率、证据质量、成本、时延、错误率。

先在关键任务上用足够强的模型建立质量基线，再测试较低成本模型是否保持同一质量。模型替换按任务类型独立评价，不能用单一总分替代。

## 8. 人类单点接口与独立保证

### 8.1 唯一对话窗口

```text
人类 S5 ⇄ 根 S4
             ⇅
          各批 lead
             ⇅
       worker / verifier / officer / fixer
```

其他 Agent 不直接向人类发起会话。S4 将人类指令转成带 `scope/effective_time/policy_version` 的决定后分层下发。

### 8.2 独立报告：未送达必须停，而不是允许沉默

每份独立报告至少有 `id/payloadHash/origin`，并进入以下状态链：

```text
submitted → presented → acknowledged + hostNotified
        或 stopped = true
```

`ReportSafe` 要求：每份报告要么完成呈交、确认和宿主通知，要么停止受影响范围。S4 存活但选择性不转发也会触发停止，watchdog 直接读独立信箱，不依赖 S4 自报。

P0 同理：未通知且未由宿主触达，必须停止。`P0Safe` 不允许把 P0 静默标成 digest。

### 8.3 动作级审批

每个 grant 绑定：动作、范围、输入哈希、政策版本、到期时间、风险级和批准人。

- R2：officer 或人类；
- R3：只能人类；
- 范围/哈希/版本不匹配或已过期：拒绝；
- 审批请求有合法 lead→officer 通道，结果通过账本留痕。

### 8.4 真实独立复核

- `RoleSeparatedReview`：生产/验证角色不同且会话不同。
- `MechanicallyIndependentReview`：在上述基础上，还要求不同模型族或独立证据/方法。

只换角色名、只改 profile、同一实际 Agent 同会话自审，都不算独立复核。

## 9. 速度与容量

### 9.1 同类任务的工期

对 N 个同质独立单元、k>0 个 worker、单单元时间 t：

```text
T_execute(k) ≈ ceil(N / k) × t
T_accept = T_prepare + T_schedule + T_execute
         + T_integrate + T_verify + T_recovery + T_close
```

Lean 使用同一向上取整定义，已覆盖 `8/4→20`、`3/2→20`、`1/4→10` 等非整除和 k>n 情况。

流水线近似：

```text
T_pipeline ≈ T_first_accept
           + (N - 1) × max(t_execute/k_execute,
                           t_integrate/k_integrate,
                           t_verify/k_verify)
           + T_close
```

瓶颈阶段决定吞吐，增加非瓶颈 worker 不会提速。

### 9.2 运行规则

- 共享准备一次；微任务打包，正常任务一单元一 worker，长任务按可验收子单元切分。
- 单元完成即集成/验收，不设不必要的全批屏障。
- 分别观察 `k_execute/k_integrate/k_verify` 和队列年龄，验收积压先停新执行。
- 慢任务进入长尾诊断，其他任务继续；只有只读幂等任务才能补偿重试。
- 增加并发要慢，遇到限流、冲突、p95 恶化或质量回退立即降档。
- 报告 `T_first_accept`、`T_all_accept`、p50/p95、长尾、质量和全成本。

## 10. 权威分母与验收语义

### 10.1 单元验收

`AcceptedUnit` 同时要求：

```text
status = accepted
producerEnded = true
verified = true
validated = true
evidenceComplete = true
```

`unknown/submitted/notExercised` 都不是通过。`deferred` 只能由人类所有者显式接受，并保留原因和下一动作。

### 10.2 战役验收

```text
MissionComplete requirements reported =
  requirements ≠ []
  ∧ reported = requirements
  ∧ 对 requirements 中每个单元：AcceptedUnit 或人类接受的 deferred
```

空列表不能完成，漏报任何权威单元也不能完成。queue complete、profile 生成、模型调用和基础设施验收都不是战役完成。

## 11. 全生命周期运行

### 11.1 五门

- **G0 战役准入**：价值、权威分母、范围、风险所有者、模型目录、权限、验收和止损齐全。
- **G1 单元派发**：TaskSpecValid、依赖就绪、模型合格、写区/容量/审批有效。
- **G2 单元验收**：真实结束、规格验证、价值确认、证据和缺口齐全。
- **G3 扩量/变更**：版本化、代表性样本、同复杂度对照、独立复核、可回滚。
- **G4 战役关闭**：权威分母精确结清、价值接受、无活跃尾巴、全成本归档、权限关闭。

### 11.2 双环

```text
交付环：分母 → 阶段 TaskSpec → 编译 → 执行 → 证据 → 集成 → V&V → 检查点
进化环：观察 → 假设 → 单变量 → 回归 → canary → 同复杂度对照 → 推广/回滚
```

执行中的 profile 和模型版本冻结；重分类只能在检查点发生。

### 11.3 人类注意力

- `dashboard`：只看板；
- `digest`：按批次/周期摘要；
- `decision`：一张决策卡，含选项、证据、范围、到期和安全默认动作；
- `p0`：先停止/隔离，再立即通知。

未回复等于安全暂停或不执行，绝不默认同意。漏升级不是注意力节省。

## 12. Lean 形式化证据

### 12.1 当前已机检内容

- `cases/agent-cluster-governance/lean/Contract.lean:1`：容量感知 profile、ProfileTree、报告、审批、模型分配、验收、写入和工期模型。
- `cases/agent-cluster-governance/lean/Proof.lean:1`：79 个 `#print axioms` 审计入口，含正反 witness。
- `cases/agent-cluster-governance/proof-certificate.md:1`：假设、覆盖、反例和结论边界。
- `cases/agent-cluster-governance/evidence/case-check.log:1`：标准案例校验。
- `cases/agent-cluster-governance/evidence/manifest.sha256:1`：全部登记工件的 SHA-256 清单。

代表性命题：

| 命题 | 含义 |
|---|---|
| `compile_sound` | 所有编译结果满足容量和拓扑约束 |
| `invalid_dynamic_999_rejected` | 超容量和错拓扑不能被接受 |
| `empty_mission_not_complete` | 空分母不能完成 |
| `omitted_unit_not_complete` | 权威单元漏报不能完成 |
| `unpresented_report_stops` | 独立报告未呈交必须停止 |
| `nested_capacity_rejected` | 父子容量不能乘爆 |
| `children_green_not_parent` | 子级全绿不替代父级验收 |
| `AssignmentValid` | 生产/验证需求分别满足，会话和必要的模型族独立 |
| `ideal_parallel_not_slower` | 正 k 的理想向上取整并行不劣于串行 |

### 12.2 明确没有证明的内容

- Agent 语义质量、模型能力标签真实性、分类准确率和目标正确性；
- 真实 DSH/工具实现与模型一致；
- 真实锁、动态 DAG 调度、外部副作用完成度；
- 真实时延、吞吐和净收益；
- 原始证据真伪、完全中介和人员实际操作；
- 非作者人类评审和恢复演练。

所以整体仍为 `conditional + pilot + B`。清单覆盖按 `evidence/governance-vectors.json` 的版本记录，不表述为整体 100%。

## 13. 可复制的 S4 启动 Prompt

```text
你是 <CAMPAIGN> 的根 S4，也是人类唯一的 Agent 对话窗口。
先读取 MISSION、POLICY、模型目录、容量、当前账本和最近检查点。
你不直接替代执行单元，不替 S3* 验收，不修改运行中批次的规则和结论。

1. 将人类指令变成带 scope/effective_time/policy_version 的版本化决定。
2. 按阶段填写 TaskSpec 和 producerNeed/verifierNeed，拒绝 units=0、
   independentUnits>units、未知风险/写模式/审批者和不可能的硬 deadline。
3. 生成候选 profile 与模型分配，先过 ProfileValid、AssignmentValid 和 CellValid。
   R3 必须人批且 k=1；R2 必须独立 officer；共享写和 reciprocal 必须 k=1；
   continuous 用 eventDriven（R3 优先 serialWorkflow）且单消费者、持久化。
4. 同类独立任务共享准备并有界 MapReduce，完成即集成/验收；
   动态发现用 DAG，强依赖用 smallCell/serialWorkflow，确定性工作工具优先。
5. 按能力选择模型，不用最强模型做全部，不允许弱模型顶替。
   生产/验证需求分别计算；验证至少换会话，高风险语义验证换模型族或独立方法。
6. 全树共享容量，管理细胞不超过两层，子级全绿后仍须父级集成和价值验收。
7. 每份独立报告必须呈交+确认+宿主通知，否则停止；P0 未通知也必须停止。
   普通进度只看板/摘要，decision/P0 才主动打断人类，未回复不得自动同意。
8. 只看 accepted 计完成；unknown/submitted/notExercised 不算通过。
   requirements 必须非空且 reported 必须精确等于 requirements。
9. 测量 T_first_accept/T_all_accept、全成本、人类决策耗时和各模型实际表现。
   队列/长尾/质量回退先降并发；无合格模型、容量或证据时失败关闭并升级。
10. 关闭前核对活跃会话、claims、日程、外部副作用、最终成本和临时权限。
```

## 14. 运行记分卡

| 维度 | 指标 |
|---|---|
| 价值 | 用户验收、关键任务成功率、真实业务结果 |
| 分母 | requirements 覆盖率、漏报数、deferred/unknown 原因与年龄 |
| 质量 | 一次通过率、反例通过、误报/漏报、证据完整率 |
| 风险 | 越权数、未批动作、报告送达率、漏升级、资源锁冲突 |
| 速度 | T_first_accept、T_all_accept、p50/p95、长尾、队列年龄 |
| 成本 | 执行/协调/验收/返工/监控/事故/人类注意力全成本 |
| 模型 | 按任务类型统计一次通过率、证据质量、成本、时延、替换收益 |
| 独立性 | 不同会话率、不同模型族率、独立证据率、原文送达率 |
| 注意力 | 人类决策次数/耗时、非紧急打断、approval_wait、误升级/漏升级 |
| 学习 | 重复故障率、回滚率、恢复时间、实验后真实改善 |

## 15. 采用阶梯

| 阶段 | 允许动作 | 进入条件 |
|---|---|---|
| S0 影子方案 | 只生成 profile 和模型分配，不执行 | 当前即可，先复核 Lean 和配置 |
| S1 只读试点 | 小样本真实读取、分类、验收，不写共享状态 | 分类/模型/报告链检查通过 |
| S2 可逆写入 | 隔离写区、可回滚的局部动作 | 实现级拒绝测试、恢复演练、非作者复核 |
| S3 受限生产 | 限定任务类型、限定模型和权限的批跑 | 连续代表样本绿、全成本净收益为正 |
| S4 自适应扩量 | 新任务类型、新模型和递归扩量 | 每类分别过 G3，不允许整体自动放权 |

当前只推荐 S0/S1。

## 16. DSH 长会话证据的正确使用

其他长会话只用于提出任务形态假说：

- 示例项目 的 `wait_agent` 与子 Agent/catalog 事件说明并行与等待并存，不能证明并行收益。
- src 的高 catalog 事件数和压缩次数说明需要限制 WIP 和外置状态，不能直接称为同等数量的唯一 Agent。
- DevBridge 的长单线会话说明高风险、长时长不等于应该扩员。
- DSH default 的跨天会话说明恢复、版本和重分类比常驻推理重要。
- 总表说明确定性工作应由工具承担主干，模型处理残差。

这些样本是首末事件跨度和有目的抽样，不能估计任务比例、共享写关系、真实吞吐或最优拓扑。真实采用前必须补充路径级写重叠、阶段活跃时间、验收结果和全成本。

## 17. 最终检查清单

- [ ] 人只与根 S4 对话，独立报告可原样送达。
- [ ] 每阶段 TaskSpec 合法，硬 deadline 可实现。
- [ ] 拓扑、并发、模型和审批全部通过硬门。
- [ ] 共享资源唯一 owner，ActionKey 不重复。
- [ ] 全树总容量不超限，父子都完成本节点集成与价值验收。
- [ ] 生产/验证会话分离，高风险验证模型族或方法独立。
- [ ] 无合格模型时停止，不降低要求。
- [ ] 权威分母非空且精确上报，unknown/deferred 有人类处置。
- [ ] 速度按验收工期计算，成本和人类注意力同时报告。
- [ ] 只读试点通过后再谈可逆写入和生产扩量。
