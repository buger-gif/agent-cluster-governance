/**
 * role-title-consistency.test.js — 对外可见角色称谓回归。
 *
 * 人类可见的提示词/手册/工具与回执/面板统一称「项目负责人」；
 * 内部 projectOwner 标识、API 字段与工具名保持兼容，不参与本检查。
 */
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import test from "node:test";

const ROOT = fileURLToPath(new URL("../", import.meta.url));
const RETIRED_VISIBLE_TITLE = new RegExp("\\b\\u0043\\u0045\\u004f\\b|\\u9996\\u5e2d\\u6267\\u884c\\u5b98|\\u6267\\u884c\\u957f");

function sourceFiles(dir) {
  return readdirSync(join(ROOT, dir), { withFileTypes: true })
    .filter((entry) => entry.isFile() && /\.(?:js|json)$/.test(entry.name))
    .map((entry) => join(dir, entry.name));
}

function manualFiles() {
  return readdirSync(join(ROOT, "skill/manuals"), { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith(".md"))
    .map((entry) => join("skill/manuals", entry.name));
}

test("角色称谓：提示词、手册、工具/回执与面板可见文案不再暴露旧称谓", () => {
  const files = [
    "skill/agent-cluster/SKILL.md",
    "README.md",
    ...manualFiles(),
    ...sourceFiles("lib"),
    ...sourceFiles("web"),
  ];
  for (const file of files) {
    const text = readFileSync(join(ROOT, file), "utf8");
    assert.doesNotMatch(text, RETIRED_VISIBLE_TITLE, `${file} 仍有旧称谓；仅内部 projectOwner 标识可保留`);
  }
  const skill = readFileSync(join(ROOT, "skill/agent-cluster/SKILL.md"), "utf8");
  assert.match(skill, /^description: 你是项目负责人：/m);
  assert.match(skill, /^# 集群治理 · 项目负责人手册$/m);
  const panel = readFileSync(join(ROOT, "web/panel.js"), "utf8");
  assert.match(panel, /在岗项目负责人/);
  const tools = readFileSync(join(ROOT, "lib/tools.js"), "utf8");
  assert.match(tools, /项目负责人/);
});
