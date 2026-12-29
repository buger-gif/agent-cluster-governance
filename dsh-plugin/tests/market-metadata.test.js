import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { dirname, isAbsolute, join, normalize, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, "..");
const readJson = (rel) => JSON.parse(readFileSync(join(ROOT, rel), "utf8"));

test("插件市场索引与包版本、npm 来源和 format-1 图标一致", () => {
  const pkg = readJson("package.json");
  const index = readJson("market/index.json");
  const plugin = index.plugins[0];
  const version = plugin.versions[0];
  assert.equal(index.format, 1);
  assert.equal(plugin.name, pkg.name);
  assert.equal(version.version, pkg.version);
  assert.equal(version.source.type, "npm");
  assert.equal(version.engines.dsh, pkg.engines.dsh);
  assert.equal(plugin.repository.url, "https://github.com/buger-gif/agent-cluster-governance");
  assert.equal(plugin.repository.directory, "dsh-plugin");
  assert.ok(plugin.icon.startsWith("data:image/svg+xml;base64,"));
  const iconBytes = Buffer.from(plugin.icon.split(",")[1], "base64");
  assert.ok(iconBytes.length > 0 && iconBytes.length < 32 * 1024);
});

test("插件市场截图、图标与 locale 详情文档都能在包内找到", () => {
  const pkg = readJson("package.json");
  const screenshots = readJson("screenshots.json");
  assert.ok(Array.isArray(screenshots) && screenshots.length >= 1 && screenshots.length <= 8);
  for (const rel of screenshots) {
    assert.equal(isAbsolute(rel), false);
    assert.equal(normalize(rel).startsWith(".."), false);
    assert.ok(existsSync(join(ROOT, rel)), `缺少市场截图：${rel}`);
  }
  assert.ok(existsSync(join(ROOT, "assets/icon-512.png")));
  assert.ok(pkg.files.includes("docs"));
  for (const locale of ["en", "zh"]) {
    const meta = readJson(`locale/${locale}.json`).meta;
    assert.ok(meta.title && meta.description && meta.detail);
    assert.ok(existsSync(join(ROOT, meta.detail)), `缺少详情文档：${meta.detail}`);
  }
});
