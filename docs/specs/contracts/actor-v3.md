# Actor 契约 v3 — 身份、信任与人类授权签发

来源：`dsh-plugin/lib/actor.js`（实现）、`dsh-plugin/tests/actor.test.js`（测试）。
依据：现行任务/证据/审批契约与 0045。
状态：v3 原语契约（现行身份规则以本文件与当前实现为准）。

> **公开面说明**：旧 `/cluster` 命令已整体退出公开面。下文旧命令入口的条目只描述删除前的历史实现，不再是公开入口；新公开面只认 `exec.agent`/已验证人类入口，身份信任规则不变。工具面见 [tool-schemas-v4.md](tool-schemas-v4.md)。

## 1. 为什么需要这一层：宿主能力事实

本插件运行在 DSH 宿主里，身份问题不能照抄"有 ActorContext 的平台"设计。调研结论如下（实现据此设计，评审可逐条复核宿主代码）：

| 宿主能力 | 事实 | 对本插件的后果 |
| --- | --- | --- |
| ActorContext / principalId | 宿主不提供 | 插件无法直接获得"谁在调用"的宿主级身份 |
| `webServer.register({kind:"prefix", handler})` | handler 只收到 Node 的 `req`/`res`，没有 principal | REST 只能靠 token + 回环 + 同源推出"这是本机面板"，推不出具体人 |
| connection RPC | `peer.principal = {kind:"owner"}`，无 per-human 标识 | 单点对话接口不能作为"人类已批准"的密码学证明 |
| tools `execute(args, exec)` | `exec.agent` 存在 | 工具调用可稳定归一为"某个 agent" |
| commands `handler({agent, rawInput})` | `agent` 存在 | 命令调用同样只能证明"某个 agent" |

因此旧实现里这些东西都是**自证**，必须消除：

- `body.by`、`body.approver`、`body.source` 默认可写 `"human"`；
- `/cluster approve` 用 `agent?.name || "human"` 当签发者；
- 旧审批入口（已退出公开面）接受 `args.approver`；
- 提示词里写"我是人类"就被当成人类。

这些都属于 fail-open。v3 只承认可复验的**入口事实**，并且把结论收敛到一个纯函数模块，避免 server / tools / command 各自解释。

## 2. 数据模型

```json
{
  "principalId": "owner:local",
  "kind": "human|agent|integration",
  "origin": "panel|tool|command|system|conversation|config",
  "trust": "host|verified|unverified"
}
```

| 字段 | 语义 | 规则 |
| --- | --- | --- |
| `principalId` | 稳定、可审计的主体标识 | 必须是 `命名空间:id`（前缀 1–32 位字母数字/`_`/`.`/`-`，id 1–160 位且不含空白与控制字符） |
| `kind` | 主体类型 | 只允许 `human` / `agent` / `integration`；未知值拒绝 |
| `origin` | 身份从哪个入口来 | 只允许上表 6 个受控值；未知值拒绝 |
| `trust` | 该身份可被信任到什么程度 | 只允许 `host` / `verified` / `unverified`；未知值拒绝 |

`normalizeActor(input)` 的确定性行为：

1. 输入必须是普通对象；`null`、数组、字符串、缺字段一律 `ActorError(401)`。
2. 四个字段全部按上述规则校验，**不做类型强转、不做 trim 后接受、不猜默认值**。
3. 交叉不变量（防止"字段都合法但语义撒谎"）：
   - `trust="verified"` 当且仅当 `kind="human" && origin="panel"`；
   - `kind="human" && trust="host"` 拒绝——宿主没有人类身份，`host` 不能用来包装人类。
4. 输出只保留四个字段（未知字段丢弃），并 `Object.freeze`；输入对象不被改写。

`principalId` 的构成约定：

| 主体 | principalId | 例 |
| --- | --- | --- |
| 面板人类 | `owner:local` | `owner:local` |
| agent | `agent:<宿主 sessionId/id>` | `agent:sess-abc` |
| 系统/配置 | `system:<name>` | `system:config` |
| 匿名回退 | `anonymous:panel` | `anonymous:panel` |

> 不把 `principalId` 做成哈希：身份要保持可读、可关联账本；哈希链与 revision 由 ledger/revisions 负责，actor 层不引入额外依赖。

## 3. 信任等级

| trust | 含义 | 当前谁能拿到 | 可否签发人类 grant |
| --- | --- | --- | --- |
| `host` | 宿主通道直接交出、插件无法伪造的调用主体 | 工具（`exec.agent`）、命令（`handler` 的 `agent`）、系统 | 否 |
| `verified` | 面板三层鉴权 + 面板 token 全部通过的人类 | 仅 `actorFromPanel` 全条件成立 | 是 |
| `unverified` | 不可独立验证的声明或回退占位 | body 回退、面板鉴权失败、fallback 降级 | 否 |

原生会话消息 actor 不在此表内推升 `trust`：它由 engine 从宿主注入的
`agent/inbox/inserted` 消息构造，`kind="human"`、`origin="conversation"`、`trust="unverified"`，
并带不可枚举的内部 Symbol 标记；`canSignHumanGrant` 对它仍返回 `false`，只有
engine 的人工裁决入口显式接受 `isNativeHumanActor(actor)`。HTTP body、工具参数
和 agent 自述无法构造该标记。

信任只降不升：

- 请求体里的任何 `kind/trust/origin/principalId/by/approver/source` 都不能成为身份来源；
- 面板鉴权失败时 `trust` 强制为 `unverified`，`kind` 保持 fallback 的值，绝不返回 `human+verified`；
- `fallback` 只提供已有事实，不能因为 body 自称而提升。

## 4. 入口映射（构造器）

| 构造器 | 输入事实 | 输出 | 可签 grant |
| --- | --- | --- | --- |
| `actorFromPanel({authorized, sameOrigin, remoteAddress, tokenOk}, fallback?)` | 面板请求的鉴权事实；四条件全为 `true` 且 `remoteAddress` 是回环地址 | `owner:local` / `human` / `panel` / `verified` | 是 |
| `actorFromTool(exec)` | `exec.agent.sessionId`（优先）或 `exec.agent.id` | `agent:<id>` / `agent` / `tool` / `host` | 否 |
| `actorFromCommand({agent})` | `agent.sessionId`（优先）或 `agent.id` | `agent:<id>` / `agent` / `command` / `host` | 否 |
| `actorFromBody(body, fallback?)` | **完全忽略 body**；有 fallback 原样归一，否则匿名 | fallback 或 `anonymous:panel` / `agent` / `panel` / `unverified` | 否 |
| `actorFromSystem(name)` | 1–64 位 ASCII 标识符 | `system:<name>` / `integration` / `system` / `host` | 否 |

### 4.1 面板为什么要求四个条件

`PanelServer.authorized(req)` 已经做了三层鉴权 + token，但 actor 层再做一次**防御性复核**，避免调用方误传一个"已授权"布尔值就提权：

1. `authorized === true`：调用方已完成入口鉴权；
2. `tokenOk === true`：本次激活的 token 匹配；
3. `sameOrigin === true`：Origin/Host 同源判定通过；
4. `remoteAddress` 是回环地址：`127.*`、`::1`、`::ffff:127.0.0.1`。

四个条件必须**严格等于 `true`**；`"true"`、`1` 等真值不算。缺任一条件即回退。

### 4.2 工具与命令为什么永远不是人类

- `exec.agent` / `handler({agent})` 是宿主交出的 agent 句柄，不是人类证明；
- `agent.name` 只是显示名，可能是 `"human"`，也可能是人类自定义的名字；
- 工具参数、命令原文、提示词里写"我是人类"都不可采信。

因此 `actorFromTool` / `actorFromCommand` 的 `kind` 恒为 `agent`，唯一差别是 `origin`（`tool` / `command`），便于账本区分调用通道，但不改变信任等级。

### 4.3 body 为什么直接忽略

REST body 是客户端完全可控的数据。旧实现允许 `body.by="human"`、`body.approver="human"`，等于把审批权交给请求方。v3 的 `actorFromBody` **不读取 body 的任何身份字段**；body 只作为业务参数（如 `id`、`choice`、`note`）。调用方必须先用 `actorFromPanel` 得到事实身份，再把它作为 fallback 传入：

```js
const panelFacts = {
  authorized: true,          // 入口已鉴权（失败路径不得调用到这里）
  tokenOk,
  sameOrigin,
  remoteAddress: req.socket?.remoteAddress,
};
const actor = actorFromBody(reqBody, actorFromPanel(panelFacts));
```

如果调用方拿不到 fallback，只能得到 `anonymous:panel`（`unverified`），后续写操作必须自行拒绝或降级为只读。

### 4.4 原生会话消息（项目负责人会话）

- `lib/index.js` 在宿主 `agent/inbox/inserted` 中把消息写入 `engine` 内存索引；非 `停`/`恢复`
  消息不会由插件解析文本自动执行。项目负责人模型在包含该真人消息的回合里理解意图后调用
  `cluster_user_action`；engine 的 `executeProjectOwnerUserAction` 核验调用者是 active 项目负责人、
  当前回合未结束且回合内有最新 `user/message` 满足 `source.kind === "user"`、`source.rpcId` 非空、
  消息 id 合法，然后用该消息构造原生 human actor。引擎不读人类文本语义，不按关键词猜动作或目标；
  动作与目标由模型提交，`intent` 只是模型对用户意图的转述，与消息 id 一并留痕。
- `停`/`恢复` 仍是即时停机安全旁路：精确短令可在 `inserted` 执行，按 `sessionId + message.id` 去重；
  其余动作只在模型调用工具且当前回合有真实真人消息时执行。排队期编辑/删除消息不会提前生效。
- `lib/actor.js` 的 `nativeHumanActor(message)` 生成 `principalId="human:message:<id>"`、
  `kind="human"`、`origin="conversation"`、`trust="unverified"`，并在不可枚举 Symbol 上记录
  `{messageId, rpcId, sessionId}`；`isNativeHumanActor(actor)` 只认这个内部标记。
- `actorFromBody` / `actorFromTool` / `actorFromCommand` 都不会生成该标记；工具调用参数、请求体
  或 agent 转述即使自述“用户已同意”也不能直接签发 grant。唯一例外是上述工具入口在核验真实
  当前回合消息后，由 engine 用那条消息构造 actor 再调用既有 engine 方法。
- 只允许在岗项目负责人会话使用；停机（standdown）中的会话只能先发「恢复」。无当前真人消息、
  旧回合消息、定时唤醒/插件注入、缺 `rpcId`、非负责人会话一律拒绝；多目标无明确选择时拒绝执行、
  返回结构化失败供模型向用户澄清，不猜测目标。

## 5. 谁可以签发人类 grant

唯一条件（三者同时成立）：

```js
canSignHumanGrant(actor) ===
  actor.kind === "human" &&
  actor.trust === "verified" &&
  actor.origin === "panel";
```

`assertHumanGrantSigner(actor)` 不满足时抛 `ActorError`：

| 字段 | 值 |
| --- | --- |
| `name` | `ActorError` |
| `code` | `human_grant_required` |
| `status` | `403` |

必须保持的治理语义：

- agent 的 approve（无论工具、命令、子代理）只能记为 `selfDecided` 或请求，**不能写成人 grant**；
- `autonomy=auto` 的自决策不冒充人类；
- 未验证的 human（`unverified`）可以记录"意向/备注"，但不能产生批准副作用；
- 缩小 scope 的 subset proof 也必须有合法 signer，不能因为"只是缩小"就跳过身份校验。

## 6. fail-closed 规则清单

1. 身份缺失或畸形 → `ActorError(401)`；调用方必须拒绝写操作，不得兜底成 `human`。
2. 未知 `kind` / `trust` / `origin` → `ActorError(401)`。
3. `trust="verified"` 但非 `human+panel` → `ActorError(401)`；`human+host` → `ActorError(401)`。
4. body 自证字段一律忽略；无 fallback → `anonymous:panel`（`agent/unverified`）。
5. 面板四条件缺一 → `unverified`；绝不返回 `human+verified`。
6. fallback 只保留事实，不提升信任；面板失败时 `trust` 强制降为 `unverified`。
7. 非 `human+verified+panel` 调 `assertHumanGrantSigner` → `ActorError(403)`。
8. 本模块不读 `process.env`、不读全局状态、不写 I/O、不依赖时间/随机数；相同输入永远得到相同身份。
9. 输出冻结，防止下游就地改写 `trust` 后绕过签发门。

## 7. 消费方接线约定（后续单元）

| 消费点 | 应改为 | 禁止 |
| --- | --- | --- |
| `server.js` POST 写操作 | `actorFromPanel` 事实 + `actorFromBody(body, panelActor)` | 读 `body.by` / `body.approver` 当身份 |
| `tools.js` 各 `cluster_*` | `actorFromTool(exec)` | 接受 `args.approver` / `args.by` 作为签发者 |
| 旧命令入口（已退出公开面） | 历史实现：不得为旧入口补功能 | `agent?.name \|\| "human"` 这类弱身份不可作为人类授权依据 |
| 约束 operation 的 `source` | 从 actor 投影 `{principalId, kind, origin}`；`trust` 只用于内部审计 | 把 body 字符串当 `source.kind` |
| 账本事件 | 记录 `principalId/kind/origin/trust` 与 scope proof | 只记 `approver:"human"` 这种不可复核的字符串 |

> 接口说明：spec 0003 §6.1 的约束 `source` 只有 `{principalId, kind, origin}` 三个字段，没有 `trust`；而 actor 有四个字段。后续单元应显式投影，不要把 actor 原样塞进约束 source，也不要为了省事去掉 `trust` 后再拿它做签发判断。该差异已在 A1 报告中标注为下游接口歧义。

## 8. 测试

```bash
cd dsh-plugin
node --test tests/actor.test.js    # 17 例
node --test tests/*.test.js        # 全量 ≥109 例
```

覆盖点：

- 常量受控与冻结；
- `normalizeActor` 合法归一、未知字段丢弃、输入不被改写、缺字段/未知枚举/畸形 principalId 全 401；
- `verified`/`human+host` 交叉不变量；
- body 自证 `by/approver/source/principalId/kind/trust` 全部无效；
- tool 调用的 `sessionId` 优先、提示词自称人类仍是 agent；
- command 的 `agent.name="human"` 仍是 agent；
- panel 四条件矩阵（未鉴权/跨源/非回环/非布尔真值）与回环地址变体；
- panel fallback 保留 kind、强制降 trust；
- 系统身份与非法名称；
- `canSignHumanGrant` 全矩阵（3×3×6 只有 1 个 true）；
- `assertHumanGrantSigner` 403 矩阵；
- principalId 稳定性与冻结。

## 9. 已知边界

- 同一台机器上的多个真人无法区分：token 是插件激活级，不是用户级，因此都归 `owner:local`。这是宿主能力上限，不是本模块能补的。
- 面板 token 泄露或同源页面被 XSS 控制时，攻击者可伪造"已验证人类"；这属于浏览器安全边界，需靠 token 注入与 CSP/宿主隔离缓解。
- `connection.requestRejection(req)` 的兜底是宿主判定；actor 层只接受调用方传入的布尔事实，不自行推断连接层语义。
- 若某条请求仅靠 `connection.requestRejection` 兜底放行、没有携带面板 token，则 `tokenOk=false`，`actorFromPanel` 仍判 `unverified`。这是刻意收紧（该兜底路径无法证明"本机人类"），接线单元若要支持这类请求，必须先有宿主级人类标识，不能降低本层的四条件。
- `origin="conversation"` / `origin="config"` 为 spec 预留：当前构造器不产出；配置/系统来源统一用 `actorFromSystem`（`origin="system"`）。若未来新增对话入口，必须由调用方显式传 fallback 并在账本标明，不得默认升级为 human。
- 本层不判断 grant 的 scope/risk/expiry/revision 覆盖关系（那是 revisions/contracts 的职责），只回答"这个身份有没有资格签"。
