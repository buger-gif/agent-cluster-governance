#!/usr/bin/env node
/**
 * 插件清单自检：安装前确认 package.json 与 DSH 约定一致，且声明的文件都在。
 * 只做静态检查，不启动 DSH。
 */
import { readFileSync, existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const problems = [];

function readJson(rel) {
  const path = join(root, rel);
  if (!existsSync(path)) {
    problems.push(`${rel} 不存在`);
    return null;
  }
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    problems.push(`${rel} 不是合法 JSON: ${error.message}`);
    return null;
  }
}

const pkg = readJson("package.json");

if (pkg) {
  const required = ["name", "version", "type", "main", "exports", "files", "engines"];
  for (const key of required) {
    if (!(key in pkg)) problems.push(`package.json 缺字段 ${key}`);
  }
  if (pkg.type !== "module") problems.push('package.json type 必须是 "module"');
  const main = String(pkg.main || "").replace(/^\.\//, "");
  if (main !== "lib/index.js") problems.push('package.json main 必须是 "lib/index.js"');

  const dsh = pkg.dsh;
  if (!dsh) problems.push("package.json 缺 dsh 字段");
  else {
    if (dsh.manifestVersion !== 1) problems.push("dsh.manifestVersion 必须是 1");
    if (!dsh.bundle?.patch) problems.push("dsh.bundle.patch 必须指向 cordis.patch.yml");
    if (dsh.client?.platform !== "web") problems.push('dsh.client.platform 必须是 "web"');
    if (!Array.isArray(dsh.client?.inject) || dsh.client.inject.length === 0) {
      problems.push("dsh.client.inject 必须声明用到的客户端服务");
    }
  }

  const exportKeys = [".", "./client", "./cordis.patch.yml", "./package.json", "./locale/*.json", "./icon"];
  for (const key of exportKeys) {
    if (!pkg.exports || !(key in pkg.exports)) problems.push(`package.json exports 缺 ${key}`);
  }

  const scripts = ["test", "build", "gate"];
  for (const key of scripts) {
    if (!pkg.scripts?.[key]) problems.push(`package.json scripts 缺 ${key}`);
  }
}

const patchPath = join(root, "cordis.patch.yml");
if (!existsSync(patchPath)) problems.push("cordis.patch.yml 不存在");
else {
  const text = readFileSync(patchPath, "utf8");
  const name = pkg?.name || "";
  if (!text.includes(name)) problems.push(`cordis.patch.yml 未引用插件名 ${name}`);
  if (!/name:\s*dsh-agent-cluster/.test(text)) problems.push("cordis.patch.yml 缺 dsh-agent-cluster 行");
}

for (const rel of ["lib/index.js", "lib/client.js", "lib/client.template.js", "locale/zh.json", "locale/en.json", "icon.svg", "README.md"]) {
  if (!existsSync(join(root, rel))) problems.push(`${rel} 不存在`);
}

for (const locale of ["zh", "en"]) {
  const data = readJson(`locale/${locale}.json`);
  if (!data) continue;
  for (const key of ["meta"]) {
    if (!data[key]) problems.push(`locale/${locale}.json 缺 ${key}`);
  }
  if (!data.meta?.title) problems.push(`locale/${locale}.json 缺 meta.title`);
  if (!data.meta?.description) problems.push(`locale/${locale}.json 缺 meta.description`);
}

if (problems.length) {
  console.error("manifest 检查失败：");
  for (const problem of problems) console.error(`  - ${problem}`);
  process.exit(1);
}
console.log(`manifest 检查通过：${pkg.name}@${pkg.version}`);