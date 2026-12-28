import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import vm from "node:vm";
import {
  appendFileSync,
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import {
  PANEL_MARKER,
  PANEL_MODEL_MARKER,
  buildPanelModelNamespace,
  composeClientSource,
  discoverModelExports,
} from "../scripts/build_client.js";

// 构建契约（C3）：panel-model 以 IIFE 命名空间注入 panel.js 之前，
// lib/client.js 必须是可复现的单文件 IIFE（无 import/export），--check 逐字节校验。
const pluginRoot = fileURLToPath(new URL("../", import.meta.url));
const buildScript = join(pluginRoot, "scripts", "build_client.js");
const outputPath = join(pluginRoot, "lib", "client.js");
const templateSource = readFileSync(join(pluginRoot, "lib", "client.template.js"), "utf8");
const modelSource = readFileSync(join(pluginRoot, "web", "panel-model.js"), "utf8");
const panelSource = readFileSync(join(pluginRoot, "web", "panel.js"), "utf8");
const clientSource = readFileSync(outputPath, "utf8");

const countOf = (haystack, needle) => haystack.split(needle).length - 1;
const generated = () =>
  composeClientSource({ template: templateSource, model: modelSource, panel: panelSource });

function runBuild(args, cwd = pluginRoot) {
  // 面板产物已超过 1 MiB，--stdout 会被 spawnSync 的默认 maxBuffer 截断（status=null）。
  // 这是测试进程的缓冲上限，不是构建/产物契约；显式放宽以便读完整份 stdout。
  return spawnSync(process.execPath, [buildScript, ...args], { cwd, encoding: "utf8", maxBuffer: 16 * 1024 * 1024 });
}

/** 临时插件根目录：复制真实模板/模型/面板，用于 CLI 行为测试。 */
function makeTempRoot() {
  const root = mkdtempSync(join(tmpdir(), "ac-build-"));
  mkdirSync(join(root, "lib"), { recursive: true });
  mkdirSync(join(root, "web"), { recursive: true });
  copyFileSync(join(pluginRoot, "lib", "client.template.js"), join(root, "lib", "client.template.js"));
  copyFileSync(join(pluginRoot, "web", "panel-model.js"), join(root, "web", "panel-model.js"));
  copyFileSync(join(pluginRoot, "web", "panel.js"), join(root, "web", "panel.js"));
  return root;
}

describe("构建契约：panel-model 命名空间", () => {
  test("discoverModelExports 与 ESM 模块的真实导出集合一致", async () => {
    const mod = await import("../web/panel-model.js");
    const names = discoverModelExports(modelSource);
    assert.deepEqual([...names].sort(), Object.keys(mod).sort());
    for (const expected of [
      "PANEL_PROJECTION_VERSION",
      "normalizeCampaign",
      "normalizeNode",
      "questionView",
      "approvalView",
      "attentionCount",
      "campaignList",
      "formatModel",
      "formatTokens",
      "groupTopology",
      "filterNodes",
    ]) {
      assert.ok(names.includes(expected), `缺少导出 ${expected}`);
    }
  });

  test("命名空间 IIFE 含全部导出，且源码内无残留 export/import", () => {
    const names = discoverModelExports(modelSource);
    const namespace = buildPanelModelNamespace(modelSource);
    assert.match(namespace, /^const __AC_PANEL_MODEL = \(function \(\) \{/);
    assert.ok(namespace.trimEnd().endsWith("})();"));
    assert.doesNotMatch(namespace, /^\s*export\b/m);
    assert.doesNotMatch(namespace, /^\s*import\b/m);
    for (const name of names) {
      assert.match(namespace, new RegExp(`^  ${name},$`, "m"), `return 缺少 ${name}`);
    }
  });

  test("注入顺序：模型命名空间在 panel.js 之前，PM 读取它在面板之后", () => {
    const source = generated();
    const modelIndex = source.indexOf("const __AC_PANEL_MODEL = (function () {");
    const panelIndex = source.indexOf("inline web/panel.js");
    const pmIndex = source.indexOf("const PM = (typeof __AC_PANEL_MODEL");
    assert.ok(modelIndex >= 0, "缺少模型命名空间");
    assert.ok(panelIndex > modelIndex, "模型必须插在 panel.js 之前");
    assert.ok(pmIndex > modelIndex, "panel.js 的 PM 必须能看到已注入的命名空间");
    assert.equal(source.includes(PANEL_MODEL_MARKER), false, "模型占位符未被替换");
    assert.equal(source.includes(PANEL_MARKER), false, "面板占位符未被替换");
  });

  test("命名空间可执行：返回对象含全部导出，函数行为与 ESM 模块一致", async () => {
    const namespace = buildPanelModelNamespace(modelSource);
    const context = vm.createContext({ result: null });
    new vm.Script(`${namespace}\nresult = __AC_PANEL_MODEL;`).runInContext(context);
    const ns = context.result;
    const mod = await import("../web/panel-model.js");
    for (const name of Object.keys(mod)) {
      if (typeof mod[name] === "function") {
        assert.equal(typeof ns[name], "function", `${name} 未导出为函数`);
      } else {
        // W69：panel-model 也导出冻结数据常量（如资源页签清单）；跨 realm 不能比原型，按序列化值逐项对齐。
        assert.equal(JSON.stringify(ns[name]), JSON.stringify(mod[name]), `${name} 常量值与 ESM 模块不一致`);
      }
    }
    assert.equal(ns.PANEL_PROJECTION_VERSION, 1);
    assert.equal(ns.formatTokens(1234), mod.formatTokens(1234));
    assert.equal(
      JSON.stringify(ns.groupTopology([], { limit: 3 })),
      JSON.stringify(mod.groupTopology([], { limit: 3 })),
    );
  });
});

describe("构建产物：单文件 IIFE 与无外部依赖", () => {
  test("生成物无 import/export 模块语法，且 node --check 通过", () => {
    const source = generated();
    assert.doesNotMatch(source, /^\s*(?:import|export)\b/m);
    assert.match(source, /^window\.__ModuleLoader__\.load\(/);
    assert.ok(source.trimEnd().endsWith("});"));

    const root = mkdtempSync(join(tmpdir(), "ac-build-syntax-"));
    try {
      const file = join(root, "client.js");
      writeFileSync(file, source);
      const syntax = spawnSync(process.execPath, ["--check", file], { encoding: "utf8" });
      assert.equal(syntax.status, 0, syntax.stderr);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
    const realSyntax = spawnSync(process.execPath, ["--check", outputPath], { encoding: "utf8" });
    assert.equal(realSyntax.status, 0, realSyntax.stderr);
  });

  test("产物语法自检：坏源码让构建失败关闭，不产出坏产物", () => {
    assert.throws(
      () =>
        composeClientSource({
          template: `factory(() => {\n${PANEL_MARKER}\n});\n`,
          model: "export const broken = 1;\n",
          panel: "function broken( {\n",
        }),
      /构建产物语法错误/,
    );
  });

  test("外部 URL 只有内联 SVG 命名空间，无脚本/样式外链", () => {
    const source = generated();
    const urls = [...source.matchAll(/https?:\/\/[^\s"'<>)]+/g)].map((match) => match[0]);
    for (const url of urls) {
      assert.ok(url.startsWith("http://www.w3.org/"), `出现外部依赖 URL：${url}`);
    }
    assert.doesNotMatch(source, /<(?:script|link)[^>]+(?:src|href)\s*=/i);
    assert.doesNotMatch(source, /\bimport\s*\(/);
  });

  test("[object Object] 不新增：生成物出现次数等于两处源码之和", () => {
    const source = generated();
    assert.equal(
      countOf(source, "[object Object]"),
      countOf(panelSource, "[object Object]") + countOf(modelSource, "[object Object]"),
    );
    assert.equal(countOf(templateSource, "[object Object]"), 0);
  });

  test("确定性：两次组装、两次落盘产物逐字节一致", () => {
    assert.equal(generated(), generated());

    const root = makeTempRoot();
    try {
      const first = runBuild(["--root", root]);
      assert.equal(first.status, 0, first.stderr);
      const firstBytes = readFileSync(join(root, "lib", "client.js"));
      const second = runBuild(["--root", root]);
      assert.equal(second.status, 0, second.stderr);
      const secondBytes = readFileSync(join(root, "lib", "client.js"));
      assert.ok(firstBytes.equals(secondBytes), "两次构建产物不一致");
      assert.ok(firstBytes.equals(Buffer.from(generated(), "utf8")), "临时目录产物与纯函数结果不一致");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("CLI：--check / --stdout / 模板兼容", () => {
  test("--check 对已提交产物退出 0", () => {
    const result = runBuild(["--check"]);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /面板产物与源一致/);
  });

  test("--check 在产物被篡改后逐字节失败", () => {
    const root = makeTempRoot();
    try {
      assert.equal(runBuild(["--root", root]).status, 0);
      assert.equal(runBuild(["--check", "--root", root]).status, 0);
      appendFileSync(join(root, "lib", "client.js"), "// tampered\n");
      const tampered = runBuild(["--check", "--root", root]);
      assert.equal(tampered.status, 1);
      assert.match(tampered.stderr, /不一致/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("--check 在产物缺失时失败并提示先构建", () => {
    const root = makeTempRoot();
    try {
      const result = runBuild(["--check", "--root", root]);
      assert.equal(result.status, 1);
      assert.match(result.stderr, /lib\/client\.js 不存在/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("--stdout 输出生成结果且不写盘", () => {
    const root = makeTempRoot();
    try {
      writeFileSync(join(root, "lib", "client.js"), "SENTINEL\n");
      const result = runBuild(["--stdout", "--root", root]);
      assert.equal(result.status, 0, result.stderr);
      assert.equal(result.stdout, generated());
      assert.equal(readFileSync(join(root, "lib", "client.js"), "utf8"), "SENTINEL\n");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("模板兼容：旧单占位符自动前置模型；双占位符按位替换", () => {
    const tinyModel = "export const A = 1;\nexport function b() { return A + 1; }\n";
    const tinyPanel = "(function () { window.__tiny = true; })();\n";

    const legacy = `factory(() => {\n${PANEL_MARKER}\n});\n`;
    const legacyOut = composeClientSource({ template: legacy, model: tinyModel, panel: tinyPanel });
    const legacyModelIndex = legacyOut.indexOf("const __AC_PANEL_MODEL");
    const legacyPanelIndex = legacyOut.indexOf("window.__tiny");
    assert.ok(legacyModelIndex >= 0 && legacyPanelIndex > legacyModelIndex);
    assert.equal(legacyOut.includes(PANEL_MARKER), false);

    const dual = `factory(() => {\n${PANEL_MODEL_MARKER}\n\n${PANEL_MARKER}\n});\n`;
    const dualOut = composeClientSource({ template: dual, model: tinyModel, panel: tinyPanel });
    assert.ok(dualOut.indexOf("const __AC_PANEL_MODEL") < dualOut.indexOf("window.__tiny"));
    assert.equal(dualOut.includes(PANEL_MODEL_MARKER), false);
    assert.equal(dualOut.includes(PANEL_MARKER), false);
  });

  test("模板错误：缺面板占位符 / 占位符重复 / 顺序颠倒都失败关闭", () => {
    const tinyModel = "export const A = 1;\n";
    const tinyPanel = "(function () {})();\n";

    assert.throws(
      () => composeClientSource({ template: "no markers", model: tinyModel, panel: tinyPanel }),
      /缺少面板占位符/,
    );
    assert.throws(
      () =>
        composeClientSource({
          template: `${PANEL_MARKER}\n${PANEL_MARKER}\n`,
          model: tinyModel,
          panel: tinyPanel,
        }),
      /占位符重复/,
    );
    assert.throws(
      () =>
        composeClientSource({
          template: `${PANEL_MARKER}\n${PANEL_MODEL_MARKER}\n`,
          model: tinyModel,
          panel: tinyPanel,
        }),
      /模型占位符必须在面板占位符之前/,
    );
  });

  test("模型错误：无导出 / 不支持的 export 形式 / import 语句都失败关闭", () => {
    const tinyPanel = "(function () {})();\n";
    const template = `${PANEL_MARKER}\n`;

    assert.throws(
      () => composeClientSource({ template, model: "const A = 1;\n", panel: tinyPanel }),
      /没有 export const\/function\/class 声明/,
    );
    assert.throws(
      () =>
        composeClientSource({
          template,
          model: "export default 1;\n",
          panel: tinyPanel,
        }),
      /export 形式不受支持/,
    );
    assert.throws(
      () =>
        composeClientSource({
          template,
          model: 'import x from "./x.js";\nexport const A = 1;\n',
          panel: tinyPanel,
        }),
      /含 import 语句/,
    );
  });
});
