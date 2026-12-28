#!/usr/bin/env node
// 文档死链检查（CI/M0 用）：扫描仓库 Markdown 相对链接；外部链接、锚点与绝对路径跳过。
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, "..", "..");
const IGNORE_DIRS = new Set([".git", "node_modules", ".tmpdbg", "coverage", "dist"]);
const files = [];
function walk(dir) {
  for (const name of readdirSync(dir)) {
    if (IGNORE_DIRS.has(name)) continue;
    const full = path.join(dir, name);
    const st = statSync(full);
    if (st.isDirectory()) walk(full);
    else if (name.endsWith(".md")) files.push(full);
  }
}
walk(REPO_ROOT);
const broken = [];
for (const file of files) {
  const text = readFileSync(file, "utf8");
  const re = /\[[^\]]*\]\(([^)\s]+)\)/g;
  let m;
  while ((m = re.exec(text))) {
    let target = m[1];
    if (/^(https?:|mailto:|#)/i.test(target)) continue;
    const hashAt = target.indexOf("#");
    target = hashAt >= 0 ? target.slice(0, hashAt) : target;
    if (!target || target.startsWith("/")) continue;
    try { target = decodeURIComponent(target); } catch { /* keep */ }
    const resolved = path.resolve(path.dirname(file), target);
    if (!existsSync(resolved)) broken.push(`${path.relative(REPO_ROOT, file)} -> ${m[1]}`);
  }
}
if (broken.length) {
  console.error(`dead links: ${broken.length}`);
  for (const line of broken) console.error(`  ${line}`);
  process.exit(1);
}
console.log(`docs links ok: ${files.length} markdown files, 0 broken`);
