#!/usr/bin/env node
// 圈复杂度棘轮检查（AST/acorn）：新/改函数 CC≤25、行≤120；存量超标函数只降不升；新文件≤800 行、存量文件行数只降不升。
import { readdirSync, readFileSync, writeFileSync, existsSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parse } from "acorn";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "..");
const BASELINE_PATH = path.join(ROOT, "scripts", "complexity-baseline.json");
const SCAN_DIRS = ["lib", "web"];
const EXCLUDE = new Set(["lib/client.js", "lib/client.template.js"]);
const LIMITS = { functionCC: 25, functionLines: 120, fileLines: 800 };

function listJsFiles(dir, out = []) {
  for (const name of readdirSync(dir)) {
    const full = path.join(dir, name);
    const st = statSync(full);
    if (st.isDirectory()) listJsFiles(full, out);
    else if (name.endsWith(".js")) {
      const rel = path.relative(ROOT, full).split(path.sep).join("/");
      if (!EXCLUDE.has(rel)) out.push(rel);
    }
  }
  return out;
}
const isFunctionNode = (node) => node && ["FunctionDeclaration", "FunctionExpression", "ArrowFunctionExpression"].includes(node.type);
function decisionCount(node) {
  if (!node || typeof node !== "object") return 0;
  if (Array.isArray(node)) return node.reduce((sum, item) => sum + decisionCount(item), 0);
  if (!node.type) return 0;
  let n = 0;
  switch (node.type) {
    case "IfStatement": case "ForStatement": case "ForInStatement": case "ForOfStatement":
    case "WhileStatement": case "DoWhileStatement": case "CatchClause": case "ConditionalExpression":
      n = 1; break;
    case "SwitchCase": n = node.consequent && node.consequent.length ? 1 : 0; break;
    case "LogicalExpression": n = ["&&", "||", "??"].includes(node.operator) ? 1 : 0; break;
    default: n = 0;
  }
  for (const key of Object.keys(node)) {
    if (["loc", "start", "end", "type"].includes(key)) continue;
    n += decisionCount(node[key]);
  }
  return n;
}
function functionCC(fnNode) {
  // 不把嵌套函数内部的决策算进外层函数：外层只统计自身分支。
  function count(node, isRoot) {
    if (!node || typeof node !== "object") return 0;
    if (Array.isArray(node)) return node.reduce((sum, item) => sum + count(item, false), 0);
    if (!node.type) return 0;
    if (!isRoot && isFunctionNode(node)) return 0;
    let n = 0;
    switch (node.type) {
      case "IfStatement": case "ForStatement": case "ForInStatement": case "ForOfStatement":
      case "WhileStatement": case "DoWhileStatement": case "CatchClause": case "ConditionalExpression":
        n = 1; break;
      case "SwitchCase": n = node.consequent && node.consequent.length ? 1 : 0; break;
      case "LogicalExpression": n = ["&&", "||", "??"].includes(node.operator) ? 1 : 0; break;
      default: n = 0;
    }
    for (const key of Object.keys(node)) {
      if (["loc", "start", "end", "type"].includes(key)) continue;
      n += count(node[key], node === fnNode);
    }
    return n;
  }
  return 1 + count(fnNode, true);
}
function nameOf(node, parent) {
  if (node.id?.name) return node.id.name;
  if (parent?.type === "VariableDeclarator" && parent.id?.name) return parent.id.name;
  if (parent?.type === "MethodDefinition" && parent.key?.name) return parent.key.name;
  if (parent?.type === "Property" && parent.key) return parent.key.name || parent.key.value || "<computed>";
  if (parent?.type === "PropertyDefinition" && parent.key?.name) return parent.key.name;
  if (parent?.type === "AssignmentExpression") {
    if (parent.left?.name) return parent.left.name;
    if (parent.left?.property?.name) return parent.left.property.name;
  }
  return "<anonymous>";
}
function collectFile(rel) {
  const abs = path.join(ROOT, rel);
  const source = readFileSync(abs, "utf8");
  const lines = source.split(/\r?\n/).length - (source.endsWith("\n") ? 1 : 0);
  const ast = parse(source, { ecmaVersion: "latest", sourceType: "module", locations: true });
  const funcs = [];
  const seen = new Map();
  function walk(node, parent = null) {
    if (!node || typeof node !== "object") return;
    if (Array.isArray(node)) { for (const item of node) walk(item, parent); return; }
    if (!node.type) return;
    if (isFunctionNode(node)) {
      const name = nameOf(node, parent);
      const idx = (seen.get(name) || 0) + 1;
      seen.set(name, idx);
      funcs.push({
        key: `${rel}::${name}${idx > 1 ? `#${idx}` : ""}`,
        name,
        cc: functionCC(node),
        lines: (node.loc?.end?.line ?? 0) - (node.loc?.start?.line ?? 0) + 1,
      });
    }
    for (const key of Object.keys(node)) {
      if (["loc", "start", "end"].includes(key)) continue;
      walk(node[key], node);
    }
  }
  walk(ast);
  return { rel, lines, funcs };
}
const files = SCAN_DIRS.flatMap((dir) => (existsSync(path.join(ROOT, dir)) ? listJsFiles(path.join(ROOT, dir)) : [])).sort();
const data = files.map(collectFile);
const currentFileLines = Object.fromEntries(data.map((f) => [f.rel, f.lines]));
const allFuncs = data.flatMap((f) => f.funcs).sort((a, b) => b.cc - a.cc || b.lines - a.lines);
const violations = [];
if (existsSync(BASELINE_PATH) && !process.argv.includes("--write-baseline")) {
  const baseline = JSON.parse(readFileSync(BASELINE_PATH, "utf8"));
  for (const [rel, oldLines] of Object.entries(baseline.fileLines || {})) {
    const cur = currentFileLines[rel] ?? 0;
    if (cur > oldLines) violations.push(`FILE_LINES_UP ${rel} ${oldLines} -> ${cur}`);
  }
  for (const rel of Object.keys(currentFileLines)) {
    if (!(rel in (baseline.fileLines || {})) && currentFileLines[rel] > LIMITS.fileLines) violations.push(`NEW_FILE_TOO_LONG ${rel} ${currentFileLines[rel]} > ${LIMITS.fileLines}`);
  }
  const baseFuncs = baseline.functions || {};
  for (const fn of allFuncs) {
    const base = baseFuncs[fn.key];
    if (base) {
      if (fn.cc > base.cc) violations.push(`FUNCTION_CC_UP ${fn.key} ${base.cc} -> ${fn.cc}`);
      if (fn.lines > base.lines) violations.push(`FUNCTION_LINES_UP ${fn.key} ${base.lines} -> ${fn.lines}`);
    } else if (fn.cc > LIMITS.functionCC || fn.lines > LIMITS.functionLines) {
      violations.push(`NEW_OR_CHANGED_FUNCTION_OVER_LIMIT ${fn.key} cc=${fn.cc} lines=${fn.lines} (>${LIMITS.functionCC}/${LIMITS.functionLines})`);
    }
  }
  console.log("Top 10 CC:");
  for (const fn of allFuncs.slice(0, 10)) console.log(`  ${fn.cc}\t${fn.lines}L\t${fn.key}`);
  if (violations.length) {
    console.error(`complexity ratchet failed: ${violations.length} violation(s)`);
    for (const v of violations.slice(0, 80)) console.error(`  ${v}`);
    process.exit(1);
  }
  console.log(`complexity ratchet ok: ${data.length} files, ${allFuncs.length} functions`);
} else {
  const functions = {};
  for (const fn of allFuncs) if (fn.cc > LIMITS.functionCC || fn.lines > LIMITS.functionLines) functions[fn.key] = { cc: fn.cc, lines: fn.lines };
  const baseline = {
    version: 1,
    generatedAt: new Date().toISOString(),
    limits: LIMITS,
    fileLines: currentFileLines,
    functions,
  };
  writeFileSync(BASELINE_PATH, JSON.stringify(baseline, null, 2) + "\n");
  console.log(`baseline written: ${data.length} files, ${Object.keys(functions).length} over-limit functions; top ${allFuncs[0]?.key} cc=${allFuncs[0]?.cc} lines=${allFuncs[0]?.lines}`);
}
