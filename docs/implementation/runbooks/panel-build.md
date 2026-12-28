# 面板构建 runbook（panel-model 注入 + client.js 重建）

适用：修改 `dsh-plugin/web/panel.js`、`dsh-plugin/web/panel-model.js`、
`dsh-plugin/lib/client.template.js` 或 `dsh-plugin/scripts/build_client.js` 之后。
本文只描述构建流程；面板行为契约见 `docs/specs/contracts/panel-v3.md` 与
`docs/specs/contracts/panel-projection-v3.md`。

## 1. 构建契约

- `web/panel-model.js` 是零依赖的 ESM 纯函数投影层，是投影规则的唯一事实来源。
- `web/panel.js` 是单文件原生 DOM IIFE；每个模型调用点都写成
  `PM.fn ? PM.fn(...) : fallback(...)`，未内联时仍可渲染。
- `scripts/build_client.js` 解析 panel-model 行首的 `export const/function/class NAME`，
  去掉 `export ` 前缀后包成 IIFE 命名空间，并插在 panel.js 之前：

  ```js
  const __AC_PANEL_MODEL = (function () {
  "use strict";
  /* panel-model.js 源码（已去掉 export 前缀） */
  return {
    PANEL_PROJECTION_VERSION,
    normalizeCampaign,
    /* ...全部导出名，声明顺序... */
  };
  })();
  ```

- panel.js 通过 `const PM = (typeof __AC_PANEL_MODEL !== "undefined" ? __AC_PANEL_MODEL : {});`
  访问命名空间。
- 产物 `lib/client.js` 是单文件 IIFE（`window.__ModuleLoader__.load(...)`），
  **不得出现行首 `import` / `export`**；任何 `export` 残留都会让 DSH 客户端加载失败。

## 2. 模板占位符

新模板 `lib/client.template.js` 使用双占位符，各出现一次、顺序固定：

| 占位符 | 替换内容 |
| --- | --- |
| `/*__PANEL_MODEL_JS__*/` | panel-model 的 IIFE 命名空间 |
| `/*__PANEL_JS__*/` | `web/panel.js` 源码 |

- 模型占位符必须在面板占位符之前；顺序颠倒、重复或缺失都会构建失败（fail-closed）。
- 向后兼容：模板只有 `/*__PANEL_JS__*/` 时（旧模板），构建自动把模型命名空间
  插在面板之前。新模板请使用双占位符，便于定位问题。

## 3. 标准流程（改 panel 后必须 build 再提交）

```bash
cd dsh-plugin
node scripts/build_client.js            # 重新生成 lib/client.js
node --check lib/client.js              # 语法检查（单文件 IIFE）
node scripts/build_client.js --check    # 产物与源逐字节一致
node --test tests/*.test.js             # 全量单测（含 tests/build-client.test.js）
```

- `lib/client.js` 是生成物，**禁止手改**；所有修改先落到 `web/panel.js`、
  `web/panel-model.js` 或 `lib/client.template.js`，再构建。
- 只改 `web/panel-model.js` 也必须重建：模型命名空间已内联进产物。
- `--stdout` 只把生成结果写到 stdout，不落盘（调试/比对用）。
- `--root <dir>` 指定插件根目录，用于临时目录构建与测试，不影响仓库默认路径。
- 提交前门禁（集成节点执行）：`bash scripts/gate.sh --quick`。

## 4. 产物检查清单

- `node scripts/build_client.js --check` 输出 `[build_client] 面板产物与源一致`，退出码 0。
- `node --check lib/client.js` 退出码 0。
- 产物包含 `const __AC_PANEL_MODEL`，且 panel.js 内的 `const PM = ...` 位于命名空间之后。
- 产物不含行首 `import` / `export`；除内联 SVG 使用的 `http://www.w3.org/...` 命名空间外，
  没有外部 URL、CDN、外链脚本/样式。
- 构建确定性：同一份源连续构建两次，产物逐字节相同。
- `[object Object]` 次数不因构建新增（等于 panel 与 model 源码中的出现次数之和）。

## 5. 回滚

- **只回滚产物**（源已正确、产物落后或损坏）：

  ```bash
  cd dsh-plugin
  git restore lib/client.js
  node scripts/build_client.js
  node scripts/build_client.js --check
  ```

- **源与产物一起回滚**：按同一提交恢复 `web/panel.js`、`web/panel-model.js`、
  `lib/client.template.js`、`scripts/build_client.js`，然后重新构建。
- 若只回滚 `lib/client.js` 而源码仍是新版本，`--check` 会报不一致，这是预期行为；
  必须让源与产物保持同一版本后再提交。
- 回滚后至少重跑 `node --test tests/build-client.test.js` 与全量单测。

## 6. 常见错误

| 现象 | 原因 | 处理 |
| --- | --- | --- |
| `lib/client.js 与 web/panel-model.js / web/panel.js 不一致` | 改了源但未重建 | `node scripts/build_client.js` |
| `缺少面板占位符` | 模板丢了 `/*__PANEL_JS__*/` | 恢复占位符 |
| `占位符重复` | 模板中同一标记出现多次 | 只保留一处 |
| `模型占位符必须在面板占位符之前` | 双占位符顺序颠倒 | 调整模板顺序 |
| `export 形式不受支持` | panel-model 用了 `export {}`、`export default` 等 | 改为行首 `export const/function/class NAME`，或扩展 builder |
| `含 import 语句` | panel-model 引入了依赖 | 保持零依赖纯函数 |
| `没有 export const/function/class 声明` | panel-model 没有可注入导出 | 检查文件是否为空或导出被删 |
| `仍有残留 export 语法` | 存在缩进的 export 等未覆盖写法 | 改为行首声明形式或扩展 builder |

## 7. 责任边界

- 构建单元维护 `scripts/build_client.js`、`lib/client.template.js`、生成物
  `lib/client.js` 与 `tests/build-client.test.js`。
- 面板功能单元只改 `web/panel.js` / `web/panel-model.js`；改完必须在同一提交内
  按第 3 节重建产物，或通知构建单元重建。
- `web/panel.js`、`web/panel-model.js` 的投影规则与信息架构不在本 runbook 范围内。
