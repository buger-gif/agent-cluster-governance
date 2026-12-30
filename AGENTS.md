# agent-cluster-governance — 项目指引（给 AI 会话）

> 这是公开开源仓库（MIT）。用户视角在 [README.md](README.md)，文档导航在
> [docs/INDEX.md](docs/INDEX.md)，协作与提交规则在 [CONTRIBUTING.md](CONTRIBUTING.md)。

## 项目目标

给 DeepSeek Harness（DSH）提供可安装、可审计的多 Agent 治理插件：人类只给目标、
边界与关键审批；项目负责人调度，常驻团队与独立执行体交付，证据与账本留痕。

- 公开工具面：`cluster_task`、`cluster_team`、`cluster_user_action`、`cluster_peers`、`cluster_peer_send`。
- 独立复核：生产执行体与复核执行体分离；`verified` 不等于真人 `accepted`。
- 做对的标准：确定性状态机、可回读证据、fail-closed 边界、低打扰的人类关口。
- 非目标：不做通用工作流引擎，不做群发/营销，不替代 DSH 宿主本身的安全边界。

## 开源仓库红线（每次 commit 前自查）

公开仓库里**一律不得出现**：

- **真实业务数据**：真实项目/工作区名、业务数字、真实任务/消息、联系人、账号、
  真实截图、内部验收与运行日志。
- **公司/个人痕迹**：公司名、内网域名、个人邮箱、手机号、真实姓名；
  本机路径写成 `~/agent-cluster-governance` 或示例路径。
- **凭据**：任何 API key、token、Cookie、私钥、账号配置原文。
- **本地运行数据**：`~/.dsh/storages/agent-cluster/`、日志、数据库、`node_modules/`、
  `.workbuddy/`、`.zcode/` 等（已在 `.gitignore`，禁止 `git add -f` 绕过）。

示例数据只使用 `example.com` 等虚构值；截图与演示数据必须由合成夹具生成。
误提交凭据：**先去吊销那个 key**，再考虑清理历史；只删 commit 不够。

## 设计铁律

1. **人类最终负责**：审批、验收与不可逆动作只能由真人签；agent 不代签。
2. **证据外置**：结果、独立复核、报告与变更写入证据和 hash 链账本。
3. **独立复核**：`producer != verifier`；`verified` 不等于 `accepted`。
4. **fail-closed**：未知角色、越权、跨区、越界写入、非法参数一律结构化拒绝。
5. **单写者**：共享写与队列领取/提交走单一写者路径，不靠提示词互斥。
6. **默认本地**：工作区、团队、执行体与证据默认锁定在项目工作区。
7. **不新增暗开关**：能力按当前角色直接可用，不增加默认关闭的功能开关。

## 开发与提交

- 先读 [docs/INDEX.md](docs/INDEX.md)；行为变化先改 spec，再改代码与契约。
- 改 `dsh-plugin/web/panel.js` 后在仓库根运行 `cd dsh-plugin && npm run build` 重建 `lib/client.js`。
- 提交前运行：
  ```bash
  bash dsh-plugin/scripts/gate.sh --quick
  ```
  发布对外快照前按本文件「开源仓库红线」人工核对敏感标识/凭据；当前门禁未内置专门敏感扫描。
- 提交消息用 Conventional Commits（如 `fix(peer): 离线负责人 peer 消息唤醒`），一个提交做一件事，
  正文写清现象 → 根因 → 改法；不要复述 diff。
- 公开提交身份固定为 `Agent Cluster contributors <noreply@users.noreply.github.com>`；
  不使用个人姓名、个人邮箱或公司邮箱。
- 公开仓库可以按版本发布重建初始快照；详细历史与内部运行记录留在私有维护仓。
- 改提醒/催办机制前先读 [reminder-mechanisms.md](docs/implementation/runbooks/reminder-mechanisms.md)；改在岗提醒保持“按连续忙碌进度每 5 分钟持续提醒直到确认 idle、只看连续忙碌时长、成功送达才计数、已有 subagent/常驻团队不停止、跨日只清当日统计、不硬停不拦截工具”；其他机制按 runbook 逐项登记（有尝试计数和不同重试/上限，勿一刀切）；不得静默停投或加暗开关；同步测试与文档。

## 文档地图

| 想知道什么 | 去哪里 |
| --- | --- |
| 用户怎么装、怎么用 | [README.md](README.md)、[dsh-plugin/README.md](dsh-plugin/README.md) |
| 文档导航与方法论 | [docs/INDEX.md](docs/INDEX.md)、[docs/methodology/agent-cluster-final-plan.md](docs/methodology/agent-cluster-final-plan.md) |
| 稳定接口 | [docs/specs/contracts/](docs/specs/contracts/) |
| 当前实施规格 | [docs/specs/active/](docs/specs/active/) |
| 提醒与催办机制 | [reminder-mechanisms.md](docs/implementation/runbooks/reminder-mechanisms.md) |
| 工作沉淀与提示词 bench | [dsh-plugin/README.md](dsh-plugin/README.md)（随 skill 安装的 `prompt-craft` skill 及其 `reference/skill-steward.md`） |
| 开发与运维流程 | [docs/implementation/runbooks/](docs/implementation/runbooks/) |
| 贡献、行为与安全 | [CONTRIBUTING.md](CONTRIBUTING.md)、[CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md)、[SECURITY.md](SECURITY.md) |
