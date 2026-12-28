import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

// 依赖政策（零第三方依赖）：只读文件做静态断言，不联网、不加载插件、不执行浏览器代码。
// 用户硬约束：除 DSH 本体默认能力外，本插件不依赖任何第三方插件/包。
// 允许的唯一例外是 DSH 客户端运行时注入的 react（factory 形参 require，非 npm 依赖）。
const PLUGIN_ROOT = fileURLToPath(new URL("../", import.meta.url));
const read = (rel) => readFileSync(join(PLUGIN_ROOT, rel), "utf8");
const pkg = JSON.parse(read("package.json"));

const CODE_DIRS = ["lib", "web", "scripts"];
const listCodeFiles = (dir) =>
  readdirSync(join(PLUGIN_ROOT, dir), { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith(".js"))
    .map((entry) => `${dir}/${entry.name}`)
    .sort();
const CODE_FILES = CODE_DIRS.flatMap(listCodeFiles);
const LIB_FILES = listCodeFiles("lib");

const THIRD_PARTY = ["dsh-market", "mnemon", "cyber-im", "billion-context"];

// 逐字符去掉行注释与块注释：保留字符串内的 URL、保留换行（行号不变）。
// 只用于静态扫描，不追求成为完整 JS 词法分析器。
function stripComments(source) {
  const text = String(source);
  const out = [];
  let state = "code";
  for (let i = 0; i < text.length; i += 1) {
    const char = text[i];
    const next = text[i + 1];
    if (state === "line") {
      if (char === "\n") {
        state = "code";
        out.push(char);
      } else {
        out.push(" ");
      }
      continue;
    }
    if (state === "block") {
      if (char === "*" && next === "/") {
        state = "code";
        out.push("  ");
        i += 1;
        continue;
      }
      out.push(char === "\n" ? "\n" : " ");
      continue;
    }
    if (state === "single" || state === "double" || state === "template") {
      if (char === "\\") {
        out.push(char + (next ?? ""));
        i += 1;
        continue;
      }
      const closing = state === "single" ? "'" : state === "double" ? '"' : "`";
      if (char === closing) state = "code";
      out.push(char);
      continue;
    }
    if (char === "/" && next === "/") {
      state = "line";
      out.push("  ");
      i += 1;
      continue;
    }
    if (char === "/" && next === "*") {
      state = "block";
      out.push("  ");
      i += 1;
      continue;
    }
    if (char === "'") state = "single";
    else if (char === '"') state = "double";
    else if (char === "`") state = "template";
    out.push(char);
  }
  return out.join("");
}

const isNodeBuiltin = (spec) => spec.startsWith("node:");
const isRelative = (spec) =>
  spec === "." || spec === ".." || spec.startsWith("./") || spec.startsWith("../");
const isBare = (spec) => !isNodeBuiltin(spec) && !isRelative(spec);

/** 提取静态 import、动态 import() 与 require() 的模块说明符（已去注释）。 */
function extractSpecifiers(source) {
  const code = stripComments(source);
  const found = [];
  const lineAt = (index) => code.slice(0, index).split("\n").length;

  const importRe = /(^|\n)[ \t]*import\b/g;
  let match;
  while ((match = importRe.exec(code)) !== null) {
    const start = match.index + match[1].length;
    const rest = code.slice(start);
    const end = rest.indexOf(";");
    const statement = end === -1 ? rest.slice(0, 500) : rest.slice(0, end + 1);
    const from = /\bfrom\s*(["'])([^"'\n]+)\1/.exec(statement);
    const sideEffect = /^import\s*(["'])([^"'\n]+)\1/.exec(statement);
    const spec = from ? from[2] : sideEffect ? sideEffect[2] : null;
    if (spec) found.push({ spec, kind: "import", line: lineAt(start) });
  }

  const requireRe = /\brequire\s*\(\s*(["'])([^"'\n]+)\1\s*\)/g;
  while ((match = requireRe.exec(code)) !== null) {
    found.push({ spec: match[2], kind: "require", line: lineAt(match.index) });
  }

  const dynamicRe = /\bimport\s*\(\s*(["'])([^"'\n]+)\1\s*\)/g;
  while ((match = dynamicRe.exec(code)) !== null) {
    found.push({ spec: match[2], kind: "import()", line: lineAt(match.index) });
  }

  return found;
}

const specifiersOf = (file) => extractSpecifiers(read(file));
const describeHits = (hits) => hits.map((hit) => `${hit.file}:${hit.line} -> ${hit.spec}`).join("\n  ");

describe("依赖政策：零第三方依赖（静态契约）", () => {
  test("package.json 的生产依赖/peerDependencies 为空；devDependencies 仅允许开发工具 acorn", () => {
    for (const field of ["dependencies", "peerDependencies"]) {
      const value = pkg[field];
      assert.ok(
        value === undefined || (typeof value === "object" && value !== null && !Array.isArray(value)),
        `${field} 必须是对象或缺省，实际为 ${typeof value}`,
      );
      assert.deepEqual(Object.keys(value ?? {}), [], `${field} 必须为空：${JSON.stringify(value)}`);
    }
    const dev = pkg.devDependencies;
    assert.ok(dev === undefined || (typeof dev === "object" && dev !== null && !Array.isArray(dev)), `devDependencies 必须是对象或缺省，实际为 ${typeof dev}`);
    assert.deepEqual(Object.keys(dev ?? {}).filter((name) => name !== "acorn"), [], `devDependencies 仅允许 acorn 开发工具：${JSON.stringify(dev)}`);
    // 打包依赖也算第三方依赖，一并锁住。
    assert.equal(pkg.optionalDependencies, undefined, "optionalDependencies 必须缺省");
    assert.equal(pkg.bundledDependencies, undefined, "bundledDependencies 必须缺省");
  });

  test("lib/*.js 的 import/require 只有 node:* 与相对路径", () => {
    const hits = [];
    for (const file of LIB_FILES) {
      for (const { spec, line, kind } of specifiersOf(file)) {
        if (isNodeBuiltin(spec) || isRelative(spec)) continue;
        // react 是 DSH 客户端运行时注入（factory 形参 require），非 npm 依赖；
        // 只允许出现在客户端工厂两个文件里，细节由下一条测试锁定。
        if (spec === "react" && ["lib/client.js", "lib/client.template.js"].includes(file)) continue;
        hits.push({ file, line, spec, kind });
      }
    }
    assert.equal(hits.length, 0, `发现裸包导入：\n  ${describeHits(hits)}`);
  });

  test('require("react") 只出现在模板 factory 内，面板源码不依赖 react', () => {
    const template = read("lib/client.template.js");
    const client = read("lib/client.js");
    const panel = read("web/panel.js");

    // 模板：唯一一次 require 就是 factory 内的 react。
    const templateRequires = extractSpecifiers(template).filter((item) => item.kind === "require");
    assert.deepEqual(templateRequires.map((item) => item.spec), ["react"]);
    const factoryAt = template.search(/factory\s*:\s*\(\s*require\s*\)\s*=>\s*\{/);
    const requireAt = template.indexOf('require("react")');
    const panelModelSlotAt = template.indexOf("/*__PANEL_MODEL_JS__*/");
    const panelSlotAt = template.indexOf("/*__PANEL_JS__*/");
    assert.ok(factoryAt >= 0, "模板缺少 factory: (require) => { 入口");
    assert.ok(requireAt > factoryAt, "react 必须取自 factory 形参");
    assert.ok(requireAt < panelModelSlotAt, "react 注入点必须在内联面板代码之前");
    assert.ok(panelModelSlotAt < panelSlotAt, "面板占位符顺序异常");
    // factory 形参 1 次 + 取用 1 次，说明 require 没有其它用途。
    assert.equal((template.match(/\brequire\b/g) ?? []).length, 2);

    // 生成物：同样是唯一一次 require。
    const clientRequires = extractSpecifiers(client).filter((item) => item.kind === "require");
    assert.deepEqual(clientRequires.map((item) => item.spec), ["react"]);
    assert.equal((client.match(/\brequire\b/g) ?? []).length, 2);

    // 面板源码：没有 import/export 语句，也没有 require("react")。
    const panelCode = stripComments(panel);
    assert.doesNotMatch(panelCode, /(^|\n)\s*(?:import|export)\b/);
    assert.doesNotMatch(panelCode, /\brequire\s*\(/);
    assert.doesNotMatch(panelCode, /\bfrom\s+["']react["']/);
  });

  test("lib/client.js 无外部脚本/样式 URL（只允许 w3.org SVG 命名空间）", () => {
    const code = stripComments(read("lib/client.js"));
    const urls = [...code.matchAll(/https?:\/\/[^\s"'`)]+/g)].map((match) => match[0]);
    assert.ok(urls.length > 0, "应保留 SVG 命名空间常量");
    for (const url of urls) {
      assert.ok(
        url === "http://www.w3.org/2000/svg",
        `出现外部 URL（仅注释内允许说明性 URL）：${url}`,
      );
    }
    // 不拼接 <script>/<link>，不引外部 CSS。
    assert.doesNotMatch(code, /createElement\s*\(\s*["'](?:script|link)["']/i);
    assert.doesNotMatch(code, /<script\b|<link\b/i);
    assert.doesNotMatch(code, /@import\b/);
    assert.doesNotMatch(code, /url\s*\(\s*["']?https?:\/\//i);
  });

  test("lib/client.js 的 fetch 只走同源路由：无硬编码外部域名与 CDN", () => {
    const code = stripComments(read("lib/client.js"));
    assert.doesNotMatch(code, /fetch\s*\(\s*["'`]https?:\/\//i, "fetch 不得直接接收绝对 URL");

    const args = [...code.matchAll(/\bfetch\s*\(\s*([^,)]+)/g)].map((match) => match[1].trim());
    assert.ok(args.length > 0, "应存在面板同源请求");
    for (const arg of args) {
      assert.equal(arg, "url", `fetch 实参必须来自同源 apiUrl，发现 ${arg}`);
    }
    assert.match(code, /var url = apiUrl\(rel\);/, "fetch 目标必须由 apiUrl 计算");
    assert.match(code, /function apiUrl\(rel\)/);

    // 兜底路由必须是同源相对路径。
    const fallback = /var FALLBACK_BASE = "([^"]+)"/.exec(code);
    assert.ok(fallback, "缺少 FALLBACK_BASE 兜底路由");
    assert.ok(fallback[1].startsWith("/"), `FALLBACK_BASE 必须是相对路径，实际 ${fallback[1]}`);

    assert.doesNotMatch(code, /unpkg|jsdelivr|cdnjs|cdn\.|googleapis|fonts\.g|esm\.sh|skypack|jspm/i);
    assert.doesNotMatch(code, /new WebSocket|importScripts|sendBeacon\(/);
  });

  test("lib|web|scripts 的 import/require 不含第三方插件/包", () => {
    const hits = [];
    for (const file of CODE_FILES) {
      for (const { spec, line, kind } of specifiersOf(file)) {
        const name = THIRD_PARTY.find((candidate) => spec.toLowerCase().includes(candidate));
        if (name) hits.push({ file, line, spec: `${spec} (命中 ${name}, ${kind})` });
      }
    }
    assert.equal(hits.length, 0, `发现第三方插件依赖：\n  ${describeHits(hits)}`);
  });

  test("去注释后的代码字符串也不含第三方插件标识（防 services/inject 字符串耦合）", () => {
    const hits = [];
    for (const file of CODE_FILES) {
      stripComments(read(file))
        .split("\n")
        .forEach((line, index) => {
          const lower = line.toLowerCase();
          for (const name of THIRD_PARTY) {
            if (lower.includes(name)) hits.push({ file, line: index + 1, spec: name });
          }
        });
    }
    assert.equal(hits.length, 0, `代码字符串出现第三方插件标识：\n  ${describeHits(hits)}`);
  });

  test("裸包导入只允许 @deepseek-ai/* 与显式豁免的 react，并记录 DSH 本体包清单", (t) => {
    const bare = [];
    for (const file of CODE_FILES) {
      for (const item of specifiersOf(file)) {
        if (isBare(item.spec)) bare.push({ file, ...item });
      }
    }

    const unexpected = bare.filter(
      ({ spec }) => !spec.startsWith("@deepseek-ai/") && spec !== "react",
    );
    assert.equal(
      unexpected.length,
      0,
      `出现 @deepseek-ai/* 之外的 npm 包导入：\n  ${describeHits(unexpected)}`,
    );

    // react 白名单只限客户端工厂两个文件（DSH 运行时注入，非 npm 依赖）。
    const reactHits = bare.filter(({ spec }) => spec === "react");
    for (const hit of reactHits) {
      assert.ok(
        ["lib/client.js", "lib/client.template.js"].includes(hit.file),
        `${hit.file} 不允许 require("react")`,
      );
    }

    const dshPackages = [...new Set(bare.map(({ spec }) => spec).filter((spec) => spec.startsWith("@deepseek-ai/")))].sort();
    const inject = pkg.dsh?.client?.inject ?? [];
    for (const name of inject) {
      assert.ok(name.startsWith("@deepseek-ai/"), `manifest inject 只允许 DSH 本体包：${name}`);
    }

    t.diagnostic(`DSH 本体包（代码裸导入）：${dshPackages.length > 0 ? dshPackages.join(", ") : "无"}`);
    t.diagnostic(`DSH 本体包（manifest inject）：${inject.join(", ")}`);
    t.diagnostic(`豁免的运行时注入：${[...new Set(reactHits.map(({ spec }) => spec))].join(", ") || "无"}`);
  });
});
