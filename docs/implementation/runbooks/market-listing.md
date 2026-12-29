# 插件市场收录与索引

> 目标：让用户在 DSH 的「发现」或社区市场里搜到并安装本插件。自托管索引和社区收录是两条不同的路，都做才完整。

## 三个入口

| 入口 | 来源 | 怎么维护 |
| --- | --- | --- |
| DSH 自带「发现」/ 自定义索引 | 本仓库 `dsh-plugin/market/index.json`（format 1） | 发版后重新生成索引并提交 |
| `dsh-market` / `awesome-dsh-plugin` | `awesome-dsh-plugin` 的 `data/plugins/*.yml` | 向 `awesome-dsh-plugin/awesome-dsh-plugin` 提 PR |
| 安装后的插件详情 | `dsh-plugin/locale/*.json` 的 `meta.*`、`docs/DETAIL*.md`、`docs/preview.svg` | 随 npm 包发布 |

DSH 自带「发现」只读取用户手动添加的索引源，没有默认的中央目录；`dsh-market` 读取 `awesome-dsh-plugin` 的社区目录，不读取本仓库的自托管索引。向 `dsh-market` 提 PR 不会改变目录收录。

## 自托管索引（DSH「发现」）

索引由 [make-market-index.mjs](../../../dsh-plugin/scripts/make-market-index.mjs) 生成，输出 `dsh-plugin/market/index.json`。用户需要先在实验性插件中启用「自定义插件索引」，再在「发现」→「添加索引源」粘贴：

```text
https://raw.githubusercontent.com/buger-gif/agent-cluster-governance/main/dsh-plugin/market/index.json
```

发版顺序：

1. 确认 npm 上能查到 `dsh-agent-cluster@<version>`；
2. 在插件目录运行 `node scripts/make-market-index.mjs --source npm`；
3. 检查输出的 format-1 校验结果，提交 `market/index.json` 并推送；
4. 若本机没有 DSH 校验器，至少确认 JSON 合法、版本与 `package.json` 一致。

`--source git` 可在 npm 尚未发布时生成指向当前提交的索引；正式发布后改回 npm 源。不要把索引指向不存在的版本。

## 社区市场（awesome-dsh-plugin / dsh-market）

收录方式是向 `awesome-dsh-plugin/awesome-dsh-plugin` 提一个只增加单个文件的 PR：

```text
data/plugins/buger-gif__agent-cluster-governance--dsh-plugin.yml
```

```yaml
url: https://github.com/buger-gif/agent-cluster-governance/tree/main/dsh-plugin
name: buger-gif/agent-cluster-governance#dsh-plugin
category: workflow
icon: https://raw.githubusercontent.com/buger-gif/agent-cluster-governance/main/dsh-plugin/assets/icon-512.png
description:
  en: 'Multi-agent governance for DeepSeek Harness: in a workspace, an agent registers as the project owner, turns spoken goals and boundaries into tracked tasks, hires teams, and runs independent verification. Evidence and human approvals are recorded in a hash-chained ledger, and the owner reports results back to the human.'
  zh: '给 DeepSeek Harness 用的多 Agent 治理插件：在目标工作区里，agent 登记为项目负责人，把你口述的目标和边界变成可追踪任务，按需组队并做独立复核；证据和真人审批写入 hash 链账本，最后由负责人向你汇报结果。'
```

收录要求（以 `awesome-dsh-plugin` 的 `contributing.md` 为准）：

- 仓库公开且创建满 1 天；
- GitHub 仓库带 `dsh-plugin` topic；
- 包内有 `dsh.bundle`，且 `url` 指向含 `package.json` 的子目录；
- 一个 PR 只加这个文件，不改生成的 README；描述只写功能、不夸大，且与代码一致；
- `name` 用 `owner/repo#subname`，不要写 npm 包名；npm 映射会从 registry 自动采集，不要手写 `npm:` 字段。

仓库新建未满 1 天时，automation 会按当时快照拦住；满一天后重新触发检查即可，不要靠反复推空提交绕过。

## 配图与简介

- **插件卡片的标题 / 简介**：`dsh-plugin/locale/en.json` 与 `zh.json` 的 `meta.title` / `meta.description`。描述里要写清怎么开始、UI 名称、自动选型前提和额外会话/token 消耗。
- **插件详情页的配图**：`meta.detail` 指向 `docs/DETAIL.md` / `docs/DETAIL.zh.md`；文档只放一行有效图片，指向 16:9 的 `docs/preview.svg`。改动后要把 `docs` 放在 npm 包 `files` 白名单内。
- **社区市场截图**：`dsh-plugin/screenshots.json` 声明 1–8 张相对路径图片（相对于该文件，不能以 `/` 开头或含 `..`）。目前使用 `docs/images/overview.png`。
- **市场卡片图标**：`dsh-plugin/assets/icon-512.png`，由 `assets/icon-source.svg` 生成；社区市场只收 GitHub 托管的 PNG/JPG/WebP，不收 SVG。
- **脱敏要求**：市场截图和详情页只用通用启动器、通用流程图或合成夹具，不出现任何真实任务、会话、姓名、账号、内部路径、内部项目名或内部截图。替换真实面板截图前先做同样检查。

## 发布后检查

- `dsh-plugin/market/index.json` 已提交，URL 可直接打开且版本与 npm 一致；
- `screenshots.json` 指向的图片可从 GitHub 访问，尺寸适合 16:9 展示；
- `assets/icon-512.png` 已提交且 URL 可访问；
- 仓库 topic、README、包内 `dsh` 元数据、详情文档和 `meta.description` 已随主线更新；
- 社区 PR 的 CI 结果和评审意见已处理；合并前不要宣称已在社区市场收录。
