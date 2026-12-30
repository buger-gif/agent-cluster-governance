# 本地打包 / 安装 / 回滚 Runbook（npm pack + plugin_manager）

> 适用：当前 `dsh-agent-cluster@0.2.0`（npm 公开预览 / 开发中）与提供 `plugin_manager` 的 DSH Web GUI 宿主（支持基线 DSH `0.4.0-rc.1+`；旧 DSH 0.2.x 不在支持范围、未验证）。Node 与 npm 版本以各自机器实际输出为准；插件要求 Node `>=22.5`（开发/测试），DSH `0.4.0-rc.1+`（其中 DSH `0.4.0-rc.1` 自身要求 Node `^24.22.3` 或 `>=26.13.1`）。
> 目标：把仓库里的 `dsh-plugin/` 打成可复现的本地 tarball，通过插件管理通道安装，刷新后能看到「集群治理」入口；失败时能按记录回滚，不手改 profile、不手改构建产物。
> 本文与 `plugin-upgrade-rollback.md` 分工：日常本地目录安装/升级/状态兼容以该文为准；本文补**发布件（tarball）的构建、校验与安装链路**。两者冲突时，以 `plugin_manager` 的实际返回为准。
> 插件已发布 npm 包 `dsh-agent-cluster@0.2.0`；本地目录安装仍用于开发和回滚（见 §6）。

## 0. 硬约束

- 安装/卸载/启停一律走插件管理入口；**禁止**手改 `~/.dsh/profiles/*/package.json`、`cordis.patch.yml`、`node_modules/`，也**禁止**在插件目录用 `npm install` 安装插件依赖。开发期为跑门禁在 `dsh-plugin/` 下 `npm install` 仅安装 `acorn` 这个 devDependency，不改 profile。
- `lib/client.js` 是 `web/panel.js` + `web/panel-model.js` 的构建产物，**禁止手改**；改面板必须先 `node scripts/build_client.js`，再用 `--check` 确认一致。
- tarball 只从**干净工作树 + 已记录 commit** 构建；dirty 树的包只能做本地调试，不能当发布候选。
- 包内**不得**出现 `tests/`、`docs/`、`node_modules/`、运行期状态、token 或真实会话内容（以 `package.json` 的 `files` 白名单为准）。
- 本文所有路径都用绝对路径；示例中的 `<仓库绝对路径>`、`<PACK_OUT>`、`<TARBALL>`、`<id>` 必须替换成实际值。

## 1. 预检（全绿才继续）

```bash
REPO_ROOT="${REPO_ROOT:?请先设置仓库绝对路径}"
PLUGIN_DIR="$REPO_ROOT/dsh-plugin"
cd "$PLUGIN_DIR"

node --version          # 要求 >= v22.5（package.json engines.node）
git rev-parse HEAD      # 记录候选 commit
git status --short      # 应为空；非空需评审后再打包
npm install             # 仅装开发依赖 acorn，供 gate 复杂度检查；不改 profile
node scripts/check_manifest.js
node scripts/build_client.js --check
node --check lib/client.js
bash scripts/gate.sh --quick
```

预期：`check_manifest.js` 输出当前版本的 `manifest 检查通过：dsh-agent-cluster@<当前版本>`；`build_client` 输出一致；门禁 exit 0。具体版本号以 `dsh-plugin/package.json` 与当次输出为准，不在本文固化。

- `check_manifest.js` 校验 `dsh.manifestVersion=1`、`dsh.bundle.patch`、`dsh.client` 与 `main`/`exports`；失败会直接给出缺项，**不要绕过**。
- `gate.sh --quick` 依次跑 ESM 语法、面板一致性、技能卫生体检、全量单测与 manifest；任一步失败 → **STOP**。
- 记录 `git rev-parse HEAD` 与 `git status --short` 到发布/变更记录；回滚时以这份记录为准。

## 2. 构建面板产物

只有改了 `web/panel.js`、`web/panel-model.js`、`lib/client.template.js` 或 `scripts/build_client.js` 才需要重建；发布前无论是否改过都跑一次 `--check`。

```bash
cd "$PLUGIN_DIR"
node scripts/build_client.js
node scripts/build_client.js --check
node --check lib/client.js
```

预期：`[build_client] 已生成 lib/client.js` 与 `[build_client] 面板产物与源一致`。

构建规则与占位符细节见 `panel-build.md`；`--check` 不一致时**不要**手改产物，按该文重建。

## 3. 打包（npm pack）

```bash
cd "$PLUGIN_DIR"
PACK_OUT="$(mktemp -d)"
npm pack --pack-destination "$PACK_OUT"
VERSION="$(node -p "require('./package.json').version")"
TARBALL="$PACK_OUT/dsh-agent-cluster-$VERSION.tgz"
shasum -a 256 "$TARBALL"
```

- `npm pack` 会按 `package.json` 的 `files` 白名单取文件；仓库根目录不参与打包。
- 当前没有 `prepack`/`postpack` 脚本，打包不会隐式构建；所以第 2 步必须先做。
- 把 `$TARBALL` 文件与当次 `sha256` 一起归档到发布目录；同一 commit 重新打包应得到相同文件清单（npm 版本差异可能改变压缩字节，以实际 `sha256` 记录发布件）。
- 具体文件数、解包/压缩大小与 `sha256` **以当次 `npm pack --dry-run --json` 与 `shasum` 输出为准**，不在本文固化旧版本数字；旧版实测值不作为当前发布判据。

## 4. tarball 清单核验

`tar -tzf` 的条目带 `package/` 前缀；`npm pack --dry-run --json` 的 `files[].path` 不带。

```bash
npm pack --dry-run --json > "$PACK_OUT/pack-dry-run.json"
node -e '
const fs = require("node:fs");
const data = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
const files = (data[0]?.files ?? []).map((f) => f.path).sort();
console.log(files.join("\n"));
if (files.length === 0) { console.error("FAIL: 空包"); process.exit(1); }
for (const need of ["README.md", "LICENSE", "NOTICE", "package.json", "cordis.patch.yml", "icon.svg", "lib/index.js", "lib/client.js", "web/panel.js"]) {
  if (!files.includes(need)) { console.error("FAIL: 缺少 " + need); process.exit(1); }
}
const banned = files.filter((f) => /^(tests|docs|node_modules)\//.test(f) || /(^|\/)\.env$|id_rsa|token/i.test(f));
if (banned.length) { console.error("FAIL: 包内出现禁止内容: " + banned.join(", ")); process.exit(1); }
console.log("ok: " + files.length + " files, no tests/docs/node_modules/credentials");
' "$PACK_OUT/pack-dry-run.json"

tar -tzf "$TARBALL" | sort > "$PACK_OUT/tar-list.txt"
tar -tzf "$TARBALL" | grep -x 'package/icon.svg'
```

- 新增/删除模块时无需在本文手工维护清单，以上命令直接给出当次权威清单；若缺少 `files` 白名单内应有的文件，说明打包范围变了，先修 `package.json`。
- `lib/client.js` 必须在包内且与 `web/` 源一致；只在仓库有、包里没有，安装后面板会空白。
- `LICENSE`、`NOTICE` 必须在包内（`package.json` 的 `files` 已声明）；`icon.svg` 必须在包内且 `exports["./icon"]` 可解析；缺失时先修 `package.json` 的 `files`。
- 若包内出现 `tests/`、`docs/`、`node_modules/`、凭据或运行期状态：**STOP**，不发布。

## 5. 包内 manifest 与入口核验

```bash
PKG_JSON="$PACK_OUT/package.json"
tar -xOf "$TARBALL" package/package.json > "$PKG_JSON"
EXPECTED_VERSION="$VERSION" node -e '
const fs = require("node:fs");
const p = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
const fail = (m) => { console.error("FAIL: " + m); process.exit(1); };
if (p.name !== "dsh-agent-cluster") fail("name");
if (p.version !== process.env.EXPECTED_VERSION) fail("version " + p.version);
if (p.main !== "./lib/index.js") fail("main");
if (p.type !== "module") fail("type");
if (p.dsh?.manifestVersion !== 1) fail("dsh.manifestVersion");
if (p.dsh?.bundle?.patch !== "./cordis.patch.yml") fail("dsh.bundle.patch");
if (p.dsh?.client?.platform !== "web") fail("dsh.client.platform");
const need = [".", "./client", "./cordis.patch.yml", "./package.json", "./locale/*.json", "./icon"];
for (const k of need) if (!p.exports?.[k]) fail("exports 缺 " + k);
console.log("manifest ok: dsh-agent-cluster@" + p.version);
' "$PKG_JSON"
```

预期：`manifest ok: dsh-agent-cluster@<当前版本>`（与 `dsh-plugin/package.json` 一致）。

- 另外可直接确认 icon 在包内：`tar -tzf "$TARBALL" | grep -x 'package/icon.svg'` 应输出该行。
- `dsh.manifestVersion` 不是 `1`、`bundle.patch` 为空、`client.platform` 不是 `web`：**STOP**，宿主不会把包当插件加载。
- `exports` 必须覆盖宿主入口、客户端入口、patch、`package.json`、locale 与 icon；少一个都可能在安装/加载阶段报模块解析错误。

## 6. 用插件管理通道安装

插件已发布 npm 包 `dsh-agent-cluster@0.2.0`；优先用插件管理通道安装（registry spec 的解析以宿主 `plugin_manager` 为准）：

- 在 DSH 中：`plugin_manager action=install_bundle target=dsh-agent-cluster@0.2.0`；
- 非 Desktop 的 CLI profile：`dsh plugin --profile <name> add dsh-agent-cluster@0.2.0`；
- 也可安装本地目录（开发/回滚，与 `plugin-upgrade-rollback.md` 一致）：
  - 桌面端：**Plugins → Add plugin**，选 `<仓库绝对路径>/dsh-plugin` 目录；
  - DSH 内：`plugin_manager action=install_bundle target=<仓库绝对路径>/dsh-plugin`；
  - 非 Desktop CLI：`dsh plugin --profile <name> add <仓库绝对路径>/dsh-plugin`。
- **不要**把 `dsh plugin --profile <name> install` 当作安装插件的命令（它会透传 pnpm install，不会新增插件依赖；Desktop profile 也不能用）。

发布件验证也可直接指向 tarball 的绝对路径（能否接受取决于宿主 `plugin_manager` 的安装 spec）：

```text
plugin_manager action=install_bundle target=<TARBALL 绝对路径>
```

在 DSH 会话里记录现状：

```text
plugin_manager action=list_plugins
plugin_manager action=list_bundles
```

记录 `dsh-agent-cluster` 的精确 id、enabled、version、spec；后续 `set_plugin` 用这个 id，不猜 package 名。

```text
plugin_manager action=set_plugin target=<list_plugins 返回的 id> enabled=true
```

预期与判据：

- 返回 `ok:true`，`application` 字段为 `applied`（已生效）或带 `nextStep`（按提示重启）。
- 同一 spec 重复安装可能返回 `already-installed`；这是幂等，不是失败，继续 `set_plugin` 强制重组。
- tarball 路线返回 `unsupported target`、`invalid spec`、`ENOENT` 时：**不要**手拷 `node_modules`、**不要**改 profile；改用绝对目录路线安装，并记录该宿主的 tarball 支持情况。
- 安装失败不得靠“再装一次”掩盖；保留完整返回 JSON（见第 9 节）。

## 7. 刷新、入口与冒烟

1. 按 `application`/`nextStep` 决定是否重启宿主；需要重启时关闭并重启目标 profile 宿主。
2. 重启后浏览器**保持原 URL** 重新打开/刷新；只重组未重启时直接刷新页面。
3. 入口检查：Web GUI 左侧导航出现「集群治理」入口（具体以当前客户端为准）。
   - 若入口不出现：先看 `list_plugins` 是否 enabled、`application` 是否 `applied`，再看启动日志与页面 console；**不要**手改 profile 制造入口。
4. 冒烟（最小闭环，不跑写类高风险任务）：

```text
面板 → 项目工作台 → 建一个只读的小任务（或发一条无需审批的单件 start）
```

预期：工作台可打开、项目/实例信息可读、任务能完成、账本新增；无 503/423、无白屏、无 `[object Object]`、console 错误 0。

- 只验证“装上了、能打开、能跑只读任务”；完整真机矩阵见 `desktop-validation.md`，不能拿一次冒烟代替发布验收。

## 8. 回滚

回滚是**人类发布动作**；agent 只准备证据与命令，不自行决定回滚生产。
两条路线都先导出需要的任务/证据（或停宿主后 `cp -a` 实例目录），再动手。

### A. 回滚到上一个本地 tarball（发布件最直接）

保留上一版 `dsh-agent-cluster-<old>.tgz` 与它的 `sha256`：

```text
plugin_manager action=install_bundle target=<上一版 tarball 绝对路径>
plugin_manager action=set_plugin target=<id> enabled=true
```

按返回的 `application`/`nextStep` 重启或刷新，然后重跑第 7 节冒烟。不要把旧 tarball 解压后手拷进 profile；安装语义只认插件管理通道。

### B. 回滚到上一 commit（本机目录安装）

```bash
cd "$REPO_ROOT"
git checkout <上一稳定 commit>
cd dsh-plugin
npm install
node scripts/build_client.js
node scripts/build_client.js --check
bash scripts/gate.sh --quick
```

```text
plugin_manager action=install_bundle target=<仓库绝对路径>/dsh-plugin
plugin_manager action=set_plugin target=<id> enabled=true
```

回滚后必须：

- `list_plugins` 的 version/spec 指向旧版本，enabled=true；
- 入口出现、只读冒烟通过、`build_client --check` 通过；
- 记录回滚前后 commit、tarball `sha256`、失败现象与证据路径。

### C. 状态兼容

- v2→v3 迁移是**一次性只复制**；已迁移的 `stateDir` 不要直接给旧版插件读（旧版看不到 `instances/`）。
- 跨大版本回滚前先导出/备份；需要旧版读旧数据时，用**独立 `DSH_HOME`** + 旧数据副本，不要动生产 `stateDir`。
- 回滚不删除 `instances/`、账本、备份或 `migrations/` 标记；失败态（`quarantine`、`migration_blocked`）按 `quarantine-recovery.md`/`storage-migration.md` 处理，不能靠重装掩盖。

## 9. 失败证据（回交维护者）

1. `plugin_manager` 最近一次完整返回 JSON：`ok`、`application`、`nextStep`、`errors`、`target`。
2. 本次包的来源：`git rev-parse HEAD`、`git status --short`、tarball `sha256`、`tar -tzf` 文件数。
3. 宿主启动日志：

```bash
grep -nE 'agent-cluster|migration|quarantine|plugin.*(fail|error)' ~/.dsh/logs/startup-*.log | tail -40
```

4. 页面现场：入口是否存在、面板错误码（503/423/409）、console 错误、截图。
5. 安装现场（只读检查，不修改）：

```bash
ls -l ~/.dsh/profiles/<profile>/node_modules/ | grep agent-cluster
node -e 'const p=require(process.env.HOME+"/.dsh/profiles/<profile>/package.json"); console.log(p.dependencies?.["dsh-agent-cluster"])'
```

**STOP 条件**：入口不出现且重启两次仍不出现；或启动日志出现 `migration_blocked`、`quarantine`、重复 `plugin failed`；或包内 manifest/入口校验失败。停止继续安装，保留现场并升级给人。

## 10. 验收清单

- [ ] 工作树干净，记录候选 commit；`npm install && npm test && bash scripts/gate.sh --quick` 全绿
- [ ] `build_client.js --check` 一致；`lib/client.js` 已重建且未被手改
- [ ] tarball 无 `tests/`、`docs/`、`node_modules/`、凭据/运行状态；清单由当次命令生成并核对
- [ ] 包内含 `LICENSE`、`NOTICE`、`icon.svg`，且 `exports["./icon"]` 可解析
- [ ] 包内 `package.json` 的 `dsh.manifestVersion=1`、`main`、`exports`、`dsh.client` 通过脚本校验
- [ ] `plugin_manager` 返回 `ok:true`，`application` 已处理（applied 或按 nextStep 重启）
- [ ] 刷新后入口出现；一次只读冒烟通过，账本新增
- [ ] 回滚件（旧 tarball/旧 commit）与 `sha256` 已归档，未删除状态与备份

## 11. 责任边界

打包/安装/回滚是**人类发布动作**；agent 可以执行构建、打包、调用 `plugin_manager` 与只读冒烟，但不得自行决定回滚生产、不得手改 profile/产物、不得删除运行期状态。失败时 agent 的职责是收集证据、给出判据与下一步，而不是“再试一次直到成功”。
