# 插件安装 / 升级 / 回滚 Runbook

> 适用：agent-cluster 0.3.0（npm 公开预览 / 开发中），DSH `0.4.0-rc.1+`（`plugin_manager` 可用的 Web GUI 宿主；旧 DSH 0.2.x 不在支持范围、未验证）。
> 实现依据：`dsh-plugin/package.json`（`dsh.manifestVersion`/`bundle.patch`/`client`）、`dsh-plugin/scripts/gate.sh`、`plugin_manager` 的 bundle 安装语义。
> 一句话原则：**只走 `plugin_manager`、绝对路径安装、`application` 字段为准、升级前备份状态、回滚必须可验证。**

## 0. 硬约束

- 安装/卸载/启停一律走 `plugin_manager`；**禁止**手改 `~/.dsh/profiles/*/package.json`、`cordis.patch.yml`，也**禁止**在插件目录跑 `pnpm install`。
- 本地开发/回滚以**绝对目录**（本仓库的 `dsh-plugin/`）为主；公开发布后的 registry 安装使用 `dsh-agent-cluster@<version>`，以 `plugin_manager` 实际返回为准。不要用相对路径。发布件 tarball 的构建/安装/回滚单独见 `package.md`；被拒时回退绝对目录，不要手拷。
- `plugin_manager` 的 `application` 字段是权威：`applied` = 已生效无需重启；其它值按其 `nextStep` 执行（通常需要重启宿主）。不要凭猜测重启或跳过重启。
- 客户端面板（`web/panel.js`）由 `scripts/build_client.js` 内联进 `lib/client.js`；**改了 `web/` 必须先构建**，否则面板仍是旧产物。`lib/client.js` 不作为手改入口。

## 1. 升级前检查（全满足才继续）

```bash
cd <仓库绝对路径>
git rev-parse HEAD
git status --short
cd dsh-plugin
bash scripts/gate.sh --quick
```

预期：`git rev-parse HEAD` 输出候选 commit（记录到变更单）；`git status --short` 无输出（或只有已声明的改动，需评审）；门禁依次打印「语法检查」「面板产物一致性」「单元测试」「插件元数据」，最后一行 `✓ 门禁通过`，失败数为 0。任一失败 → **STOP**，不要安装。

```text
# 记录当前安装与版本（在 DSH 会话里调用工具，不是 shell）
plugin_manager action=list_plugins
```

预期：列出 `dsh-agent-cluster` 条目，记录其 id、enabled、version、spec。安装 id 与 package 名可能不同，后续 `set_plugin` 用这里返回的精确 id。

```bash
# 先停宿主，再备份运行期状态（静止拷贝，避免抄到半条 append）
STATE_DIR="${DSH_HOME:-$HOME/.dsh}/storages/agent-cluster"
cp -a "$STATE_DIR" "${STATE_DIR}.bak-$(date +%Y%m%d-%H%M%S)"
```

预期：备份目录创建成功；`ls` 可见 `instances/ shared/ migrations/`（v3）或旧根文件（v1）。备份失败 → **STOP**。

## 2. 安装 / 升级

> 本仓库默认以 `link:<仓库>/dsh-plugin` 装入 profile：宿主启动即加载工作树代码，`install_bundle` 负责 profile 依赖/bundle 选择与重组，**不复制代码**。因此顺序是「先备份 → 启动装/重组 → 按 `nextStep` 重启」，不要试图在宿主关闭时调用 `plugin_manager`。

1. 备份完成后启动目标 profile 宿主（用于调用 `plugin_manager`）；若工作树已切到候选 commit，这次启动会直接加载候选代码，属预期。
2. 在 DSH 会话中执行：

```text
plugin_manager action=install_bundle target=<仓库绝对路径>/dsh-plugin
```

预期：返回 `ok: true`，`application` 字段为 `applied` 或带 `nextStep` 的其它值；记录完整返回值。若返回 `already-installed`（同一 spec 重复安装），说明本 profile 已指向该目录：执行下一步强制重组。

```text
plugin_manager action=set_plugin target=<list_plugins 返回的 id> enabled=true
```

预期：即使原本已启用，也会强制重组 bundle；返回 `application` 与 `nextStep`。`nextStep` 要求重启时，关闭并重启宿主（`dsh --profile <profile> web ...`）。

3. 按上一步 `application`/`nextStep` 决定是否重启；需要时关闭并重启宿主（`dsh --profile <profile> web ...`）。
4. 刷新 Web GUI（重启后浏览器地址保持原 URL；若只重组未重启，刷新页面）。Web GUI 左侧导航应出现「集群治理」入口（具体以当前客户端为准）；实例信息可读。
5. 冒烟（最小闭环）：

- 面板 → 「任务」→「在监工会话中创建」→ 发一条 S1 只读任务；
- 观察节点完成、结果进入「节点」/「历史（账本/事件）」；
- 若有 `verifyPrompt`，验收节点必须由不同 family 的会话执行；
- 资源区显示绑定实例与路由前缀，无 503/423。

预期：campaign 进入 `running`/`completed`，账本新增条目；宿主日志无 `plugin failed`/`quarantine`。

## 3. 何时必须重启

| 变更 | 重启？ | 判据 |
| --- | --- | --- |
| `lib/*.js`（宿主入口、引擎、路由、工具） | 必须 | `application !== applied` 且 `nextStep` 要求重启；重启后新代码才加载 |
| `web/panel.js` / `panel-model.js` / 构建后的 `lib/client.js` | 通常不必 | 已接入 Client HMR；刷新页面即加载新 panel 产物。构建未跑则先 `node scripts/build_client.js` |
| `package.json` 的 `exports`/`dsh.manifestVersion`/`dsh.client` | 必须 | 入口与清单在启动时解析 |
| `skill/manuals/*` 内置手册 | 不必 | 启动时加载，重启后刷新版本/hash；不重启只影响新 campaign 的冻结版本 |
| `cordis.patch.yml`（仓库内随 bundle 发布） | 必须 | 仅在 `install_bundle`/重组后由 DSH 读取 |

## 4. 回滚

回滚目标二选一，优先 A；两者都要先导出/备份运行期数据（见 `quarantine-recovery.md` 的导出步骤；当前公开面不提供导出工具时，停宿主后 `cp -a` 实例目录）。

### A. 回退到上一 commit（本机 link 安装，最常用）

```bash
cd <仓库绝对路径>
git checkout <上一稳定 commit>          # 或按团队分支流程 revert 候选 commit
cd dsh-plugin
node scripts/build_client.js
node scripts/build_client.js --check
```

```text
plugin_manager action=set_plugin target=<id> enabled=true
```

预期：`build_client.js` 输出面板产物已更新；`--check` 输出一致（退出码 0）；强制重组后按 `nextStep` 重启。重启后面板页签、版本、冒烟与第 2 节一致。

> 回滚 commit 属于发布权限操作，不是 agent 日常动作；谁回滚谁对 diff 与冒烟负责。回滚后必须重跑 `bash scripts/gate.sh --quick`。

### B. 指回上一 bundle 目录

保留上一版本的完整 checkout（或打包目录）在绝对路径 `<上一版本目录>/dsh-plugin`，然后：

```text
plugin_manager action=install_bundle target=<上一版本目录>/dsh-plugin
```

预期：`application` 按新目标重组；`list_plugins` 的 spec 指回旧目录。不要手工改 profile 的依赖字段来“伪造”回滚。

## 5. v1/v3 状态兼容

- 新插件首次启动会把 v1 根目录自动迁移到 `instances/default/`（Runbook 1）。迁移成功后，旧版插件**只读旧根**，看不到 `instances/` 内的新数据；因此**不要在已迁移的同一 `stateDir` 上直接降级**。
- 若必须回到旧版：先导出/备份需要的任务数据（当前公开面不提供导出工具时，停宿主后 `cp -a` 实例目录）；在**独立 `DSH_HOME`** 中用旧版 + 备份的 v1 目录跑（不要动生产 `stateDir`）；确认后再由人类决定是否切换。
- 迁移失败时插件 `init()` 以 `migration_blocked`（status 409）失败（面板未就绪、写接口 503/`instance_not_ready`）；这是 fail-closed，不是回滚理由。按 Runbook 1 第 6 节处置。
- 升级不会自动删除旧根、备份或 `migrations/` 标记；不要以“清理”为名删除。

## 6. 卸载

```text
plugin_manager action=remove_bundle target=<package 名>
```

预期：bundle 从 profile 移除、插件停用；**运行期状态不删**。需要保留证据时先导出。卸载后不要手工编辑 profile 清理残留；以 `list_plugins`/`list_bundles` 结果为准。

## 7. 失败证据收集（回交维护者）

1. `plugin_manager` 最近一次返回的完整 JSON（`application`、`nextStep`、`ok`、`errors`）。
2. 宿主启动日志：`~/.dsh/logs/startup-<时间戳>.log`，grep 关键字：

```bash
grep -nE 'agent-cluster|migration|quarantine|plugin.*(fail|error)' ~/.dsh/logs/startup-*.log | tail -40
```

3. 面板现象：页签是否出现、实例信息、错误码（503/423/409）、截图。
4. 安装现场：

```bash
ls -l ~/.dsh/profiles/<profile>/node_modules/ | grep agent-cluster
jq '.dependencies["dsh-agent-cluster"], .dsh // empty' ~/.dsh/profiles/<profile>/package.json 2>/dev/null
```

5. 代码现场：`git -C <仓库> rev-parse HEAD`、`git -C <仓库> status --short`。不要把 token/会话内容/真实账单写进问题单。

**STOP 条件**：安装后页签不出现且重启两次仍不出现；或启动日志出现 `migration_blocked`/`quarantine`/重复 `plugin failed`。停止继续升级，保留现场，按 Runbook 1/4 处置并升级给人。

## 8. 验收清单

- [ ] `list_plugins` 中目标 id 的 spec 指向预期绝对目录，enabled=true
- [ ] 宿主重启后页签出现，资源区实例/路由可读
- [ ] 一次 S1 冒烟 campaign 完成，账本新增且 hash 链可校验
- [ ] `bash scripts/gate.sh --quick` 通过（回滚后同样要跑）
- [ ] 备份目录与旧根/旧 bundle 仍在，未删除
- [ ] 若回滚：`build_client.js --check` 通过，面板产物与源码一致

## 9. 责任边界

安装/升级/回滚是**人类发布动作**；agent 可执行工具调用与冒烟，但不得自行决定回滚生产、不得手改 profile、不得删除状态。失败时 agent 的职责是收集证据、给出判据，而不是“再试一次直到成功”。
