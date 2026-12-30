/**
 * skill-steward.test.js — 「工作沉淀与提示词 bench 指南」入口可达与关键语义回归。
 *
 * 只钉入口与宽松语义，不做全文精确匹配；卫生扫描、字节预算与参考索引完整性由
 * check_skill_hygiene.js 与 bench_mapreduce.mjs 负责。
 */
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { PROJECT_OWNER_MANAGEMENT_BASELINE_TEXT } from "../lib/project-owner-goal-surface.js";

const read = (rel) => readFileSync(new URL(rel, import.meta.url), "utf8");
const REFERENCE_PATH = fileURLToPath(new URL("../skill/prompt-craft/reference/skill-steward.md", import.meta.url));
const REFERENCE = readFileSync(REFERENCE_PATH, "utf8");
const SKILL = read("../skill/agent-cluster/SKILL.md");
const FULL_MANUAL = read("../skill/agent-cluster/reference/full-manual.md");
const PROMPT_CRAFT = read("../skill/prompt-craft/SKILL.md");
const LEAD = read("../skill/manuals/lead.md");
const README = read("../README.md");
const ROOT_README = read("../../README.md");

test("skill-steward 参考存在且覆盖沉淀、分层、盲读与授权边界", () => {
  assert.equal(existsSync(REFERENCE_PATH), true, "缺少 reference/skill-steward.md");
  assert.ok(REFERENCE.length > 1500, "参考正文过短，疑似空壳");
  for (const re of [
    /何时值得沉淀/,
    /沉淀到哪一层/,
    /三层 bench/,
    /盲读/,
    /适用边界/,
    /凭据|客户数据|内部链接/,
    /放宽硬门[\s\S]{0,40}真人授权/,
    /未经维护者授权不改共享插件提示词/,
  ]) assert.match(REFERENCE, re, `参考缺少关键语义：${re}`);
});

test("agent-cluster 只指向 prompt-craft skill；prompt-craft 才索引三份写作与盲测参考", () => {
  assert.match(SKILL, /提示词\/技能编写与盲测用 `prompt-craft` skill/);
  assert.match(FULL_MANUAL, /加载 `prompt-craft` skill/);
  for (const name of ["project-skill-authoring.md", "prompt-hygiene-and-bench.md", "skill-steward.md"]) {
    assert.doesNotMatch(SKILL, new RegExp(name.replace(".", "\\.")), `agent-cluster SKILL 不应再列出 ${name}`);
    assert.doesNotMatch(FULL_MANUAL, new RegExp(name.replace(".", "\\.")), `full-manual 不应再列出 ${name}`);
    assert.match(PROMPT_CRAFT, new RegExp(name.replace(".", "\\.")), `prompt-craft SKILL 缺少 ${name} 指针`);
  }
});

test("Lead 手册有自包含的沉淀与提示词边界小节", () => {
  const at = LEAD.indexOf("## 沉淀与提示词边界");
  assert.ok(at >= 0, "lead 手册缺少「沉淀与提示词边界」小节");
  const section = LEAD.slice(at);
  for (const re of [
    /[^\n]*现象[^\n]*根因[^\n]*候选[^\n]*适用边界[^\n]*证据/,
    /不自动改 prompt[^\n]*不扩权/,
    /不自行修改共享插件提示词/,
    /经项目负责人授权/,
    /自动门禁[^\n]*真实任务验证[^\n]*盲读/,
    /负例[^\n]*猜/,
    /放宽硬门须真人授权/,
  ]) assert.match(section, re, `lead 沉淀小节缺少关键语义：${re}`);
  assert.doesNotMatch(section, /skill-steward\.md|reference\//, "Lead 没有 skill 工具，小节必须自包含");
});

test("项目负责人管理基线在复盘时指向内置沉淀指南与 bench", () => {
  assert.match(
    PROJECT_OWNER_MANAGEMENT_BASELINE_TEXT,
    /复盘中把有效做法写回角色方法或项目 skill，按内置沉淀指南过 bench/,
    "管理基线缺少复盘沉淀触发",
  );
  assert.ok(PROJECT_OWNER_MANAGEMENT_BASELINE_TEXT.includes("不新建第二套任务系统"));
});

test("两份 README 的运行期参考清单列出 prompt-craft skill 与其参考", () => {
  assert.match(README, /prompt-craft/);
  assert.match(README, /`skill-steward\.md`/);
  assert.match(ROOT_README, /skill-steward\.md/);
  assert.match(ROOT_README, /prompt-craft/);
});
