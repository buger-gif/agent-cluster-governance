#!/usr/bin/env node
/**
 * build_client.js — 把 web/panel-model.js 与 web/panel.js 内联进 lib/client.template.js，
 * 生成单文件 lib/client.js（DSH 客户端 IIFE，不允许残留 import/export 语法）。
 *
 * 构建契约（C3，见 docs/specs/contracts/panel-v3.md）：
 * 1. 解析 web/panel-model.js 顶层的 export const/function/class NAME 声明，
 *    去掉 export 前缀后包成 IIFE 命名空间：
 *      const __AC_PANEL_MODEL = (function () { ...源码...; return { NAME, ... }; })();
 * 2. 命名空间必须插在 web/panel.js 之前；panel.js 通过
 *    `const PM = (typeof __AC_PANEL_MODEL !== "undefined" ? __AC_PANEL_MODEL : {})`
 *    访问，未内联时仍可回退到本地兜底投影。
 * 3. 模板占位符：
 *    - 新模板双占位符：PANEL_MODEL_JS（模型命名空间）+ PANEL_JS（面板源码）；
 *    - 旧模板只有 PANEL_JS 时，模型命名空间自动插在面板之前（向后兼容）。
 * 4. 生成物逐字节可复现；--check 只比对、不写入。
 *
 * 用法：
 *   node scripts/build_client.js               生成 lib/client.js
 *   node scripts/build_client.js --check       逐字节校验产物与源一致（门禁用）
 *   node scripts/build_client.js --stdout      只把生成结果写到 stdout，不落盘
 *   node scripts/build_client.js --root <dir>  指定插件根目录（测试 / 多目录构建）
 */
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

/** 新模板：panel-model 命名空间占位符。 */
export const PANEL_MODEL_MARKER = "/*__PANEL_MODEL_JS__*/";
/** 模板：panel.js 面板占位符（旧模板只有它，仍兼容）。 */
export const PANEL_MARKER = "/*__PANEL_JS__*/";

const DEFAULT_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

const EXPORT_DECL_RE =
  /^export\s+(?:async\s+)?(?:function\s*\*?|class|const|let|var)\s+([A-Za-z_$][\w$]*)(?![A-Za-z0-9_$])/;
const STRIP_EXPORT_RE =
  /^export\s+(?=(?:async\s+)?(?:function\s*\*?|class|const|let|var)\b)/;

function countOccurrences(haystack, needle) {
  return haystack.split(needle).length - 1;
}

function lineNumbersMatching(source, pattern) {
  const hits = [];
  source.split("\n").forEach((line, index) => {
    if (pattern.test(line)) hits.push(index + 1);
  });
  return hits;
}

/**
 * 解析 panel-model 源码顶层的 export const/function/class NAME，返回导出名（声明顺序）。
 * 只认行首声明；重复导出直接失败关闭。
 */
export function discoverModelExports(source) {
  const text = String(source);
  const names = [];
  const seen = new Set();
  text.split("\n").forEach((line, index) => {
    const match = EXPORT_DECL_RE.exec(line);
    if (!match) return;
    const name = match[1];
    if (seen.has(name)) {
      throw new Error(`web/panel-model.js 第 ${index + 1} 行重复导出 ${name}`);
    }
    seen.add(name);
    names.push(name);
  });
  return names;
}

/**
 * 把 panel-model 源码包成 IIFE 命名空间。
 * 返回形如 `const __AC_PANEL_MODEL = (function () { ... return { A, B }; })();` 的字符串。
 */
export function buildPanelModelNamespace(source) {
  const text = String(source);
  if (text.trim().length === 0) {
    throw new Error("web/panel-model.js 为空，无法注入面板模型");
  }
  const importLines = lineNumbersMatching(text, /^\s*import\b/);
  if (importLines.length > 0) {
    throw new Error(
      `web/panel-model.js 含 import 语句（第 ${importLines.join("、")} 行），无法包成 IIFE 命名空间`,
    );
  }

  const unsupported = [];
  const strippedLines = text.split("\n").map((line, index) => {
    if (!/^export\s+/.test(line)) return line;
    if (!EXPORT_DECL_RE.test(line)) {
      unsupported.push(index + 1);
      return line;
    }
    return line.replace(STRIP_EXPORT_RE, "");
  });
  if (unsupported.length > 0) {
    throw new Error(
      `web/panel-model.js 第 ${unsupported.join("、")} 行的 export 形式不受支持；` +
        "只支持行首 export const/function/class NAME（每行一个导出），或扩展 build_client.js",
    );
  }

  const names = discoverModelExports(text);
  if (names.length === 0) {
    throw new Error("web/panel-model.js 没有 export const/function/class 声明，无法注入面板模型");
  }

  const body = strippedLines.join("\n").trimEnd();
  const residualExport = lineNumbersMatching(body, /^\s*export\b/);
  if (residualExport.length > 0) {
    throw new Error(
      `web/panel-model.js 仍有残留 export 语法（第 ${residualExport.join("、")} 行），` +
        "生成物会破坏单文件 IIFE；请改为行首 export const/function/class 声明",
    );
  }

  const bindings = names.map((name) => `  ${name},`).join("\n");
  return [
    "const __AC_PANEL_MODEL = (function () {",
    '"use strict";',
    body,
    "",
    "return {",
    bindings,
    "};",
    "})();",
  ].join("\n");
}

/**
 * 组装 lib/client.js：模型命名空间在面板之前，模板占位符被替换。
 * 纯函数：相同输入必然得到相同输出。
 */
export function composeClientSource({ template, model, panel } = {}) {
  if (typeof template !== "string" || typeof model !== "string" || typeof panel !== "string") {
    throw new Error("composeClientSource 需要 template / model / panel 三个字符串");
  }
  const panelSource = panel.trimEnd();
  if (panelSource.length === 0) {
    throw new Error("web/panel.js 为空，无法内联");
  }

  const modelSlots = countOccurrences(template, PANEL_MODEL_MARKER);
  const panelSlots = countOccurrences(template, PANEL_MARKER);
  if (modelSlots > 1) {
    throw new Error(`lib/client.template.js 的 ${PANEL_MODEL_MARKER} 占位符重复`);
  }
  if (panelSlots > 1) {
    throw new Error(`lib/client.template.js 的 ${PANEL_MARKER} 占位符重复`);
  }
  if (panelSlots === 0) {
    throw new Error(`lib/client.template.js 缺少面板占位符 ${PANEL_MARKER}`);
  }
  if (modelSlots === 1 && template.indexOf(PANEL_MODEL_MARKER) > template.indexOf(PANEL_MARKER)) {
    throw new Error("lib/client.template.js 中模型占位符必须在面板占位符之前");
  }

  const namespace = buildPanelModelNamespace(model);
  let generated;
  if (modelSlots === 1) {
    generated = template
      .replace(PANEL_MODEL_MARKER, () => namespace)
      .replace(PANEL_MARKER, () => panelSource);
  } else {
    // 向后兼容：旧模板只有面板占位符，模型命名空间插在面板之前。
    generated = template.replace(PANEL_MARKER, () => `${namespace}\n\n${panelSource}`);
  }

  if (!generated.includes("const __AC_PANEL_MODEL")) {
    throw new Error("构建产物缺少 __AC_PANEL_MODEL 命名空间");
  }
  const moduleLines = lineNumbersMatching(generated, /^\s*(?:import|export)\b/);
  if (moduleLines.length > 0) {
    throw new Error(
      `构建产物出现模块语法（第 ${moduleLines.join("、")} 行）；lib/client.js 必须是单文件 IIFE`,
    );
  }
  try {
    // 只编译不执行：语法自检，避免把坏产物写盘。
    new Function(generated);
  } catch (error) {
    throw new Error(`构建产物语法错误：${error && error.message ? error.message : error}`);
  }
  return generated;
}

/** 读取构建输入（模板 + 模型 + 面板）。 */
export function readSources(root = DEFAULT_ROOT) {
  return {
    template: readFileSync(join(root, "lib", "client.template.js"), "utf8"),
    model: readFileSync(join(root, "web", "panel-model.js"), "utf8"),
    panel: readFileSync(join(root, "web", "panel.js"), "utf8"),
  };
}

/** 从磁盘输入生成产物文本。 */
export function generateClient(root = DEFAULT_ROOT) {
  const sources = readSources(root);
  return { generated: composeClientSource(sources), names: discoverModelExports(sources.model) };
}

/** 命令行参数解析。 */
export function parseArgs(argv = []) {
  const args = { check: false, stdout: false, help: false, root: null };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--check") args.check = true;
    else if (arg === "--stdout") args.stdout = true;
    else if (arg === "--help" || arg === "-h") args.help = true;
    else if (arg === "--root") {
      const value = argv[i + 1];
      if (!value || value.startsWith("--")) throw new Error("--root 需要一个目录参数");
      args.root = value;
      i += 1;
    } else {
      throw new Error(`未知参数：${arg}（可用：--check / --stdout / --root <dir> / --help）`);
    }
  }
  if (args.check && args.stdout) throw new Error("--check 与 --stdout 不能同时使用");
  return args;
}

const USAGE = `用法：
  node scripts/build_client.js               生成 lib/client.js
  node scripts/build_client.js --check       校验产物与源逐字节一致
  node scripts/build_client.js --stdout      只输出到 stdout，不落盘
  node scripts/build_client.js --root <dir>  指定插件根目录
`;

/**
 * CLI 入口。返回退出码，便于测试。
 * @param {string[]} argv
 * @param {{ cwd?: string, stdout?: NodeJS.WritableStream, stderr?: NodeJS.WritableStream }} options
 */
export function main(argv = process.argv.slice(2), options = {}) {
  const cwd = options.cwd || process.cwd();
  const stdout = options.stdout || process.stdout;
  const stderr = options.stderr || process.stderr;

  let args;
  try {
    args = parseArgs(argv);
  } catch (error) {
    stderr.write(`[build_client] ${error.message}\n`);
    return 2;
  }
  if (args.help) {
    stdout.write(USAGE);
    return 0;
  }

  const root = args.root ? resolve(cwd, args.root) : DEFAULT_ROOT;
  try {
    const { generated } = generateClient(root);
    const outputPath = join(root, "lib", "client.js");

    if (args.stdout) {
      stdout.write(generated);
      return 0;
    }

    if (args.check) {
      let current;
      try {
        current = readFileSync(outputPath);
      } catch {
        stderr.write("[build_client] lib/client.js 不存在：先运行 node scripts/build_client.js\n");
        return 1;
      }
      const expected = Buffer.from(generated, "utf8");
      if (!current.equals(expected)) {
        stderr.write(
          "[build_client] lib/client.js 与 web/panel-model.js / web/panel.js 不一致：" +
            "运行 node scripts/build_client.js 重新生成\n",
        );
        return 1;
      }
      stdout.write("[build_client] 面板产物与源一致\n");
      return 0;
    }

    writeFileSync(outputPath, generated);
    stdout.write(`[build_client] 已生成 ${outputPath}（${Buffer.byteLength(generated, "utf8")} bytes）\n`);
    return 0;
  } catch (error) {
    stderr.write(`[build_client] ${error.message}\n`);
    return 1;
  }
}

const directRun =
  process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url;
if (directRun) {
  process.exitCode = main();
}
