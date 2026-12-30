// 口头临时放宽：负责人管理基线第 10 条与项目负责人 ops 按需示例的语义回归。
import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import {
  PROJECT_OWNER_MANAGEMENT_BASELINE_TEXT,
  PROJECT_OWNER_ROLE_READING_REQUIREMENT,
} from "../lib/project-owner-goal-surface.js";

const OPS_REFERENCE = readFileSync(
  new URL("../skill/agent-cluster/reference/project-owner-ops.md", import.meta.url),
  "utf8",
);
const OPS_SECTION_START = OPS_REFERENCE.indexOf("## 7. 临时放宽");
const OPS_AFTER_START = OPS_SECTION_START === -1 ? "" : OPS_REFERENCE.slice(OPS_SECTION_START);
const OPS_NEXT_HEADING = OPS_AFTER_START.indexOf("\n## ", 1);
const OPS_SECTION = OPS_NEXT_HEADING === -1 ? OPS_AFTER_START : OPS_AFTER_START.slice(0, OPS_NEXT_HEADING);
const OPS_BULLETS = OPS_SECTION.split("\n").filter((line) => line.startsWith("- "));
const bulletWith = (needle) => OPS_BULLETS.find((line) => line.includes(needle)) || "";
const baselineRule = PROJECT_OWNER_MANAGEMENT_BASELINE_TEXT.split("\n")
  .find((line) => line.startsWith("10. 临时放宽")) || "";

test("管理基线第 10 条：临时放宽只作用当前任务/工作段，落到 boundary，不推成长期也不写 AGENTS.md", () => {
  assert.ok(baselineRule, "管理基线应包含第 10 条临时放宽");
  assert.match(baselineRule, /只作用当前任务\/工作段/);
  assert.match(baselineRule, /固定会话同样/);
  assert.match(baselineRule, /能落到本次 `boundary` 就落/);
  assert.match(baselineRule, /不推成长期、不写 `AGENTS\.md`/);
});

test("管理基线第 10 条：到期或新口径恢复常法，旧口径不累加；低风险可逆直接推进但执行边界不放宽", () => {
  assert.match(baselineRule, /任务终态、工作段结束、到期点或新口径覆盖即恢复常法/);
  assert.match(baselineRule, /旧口径不累加/);
  assert.match(baselineRule, /低风险可逆直接推进/);
  assert.match(baselineRule, /小歧义按窄/);
  assert.match(baselineRule, /回执写范围/);
  assert.match(baselineRule, /不打断用户/);
  assert.match(baselineRule, /仍按第 2 条拆解派工/);
  assert.match(baselineRule, /执行边界不放宽/);
  assert.ok(PROJECT_OWNER_ROLE_READING_REQUIREMENT.includes("否且属于对话、负责人保留动作、一步轻量动作或无语义小修就直接做"));
});

test("管理基线第 10 条：高风险仍停下问，别问我不豁免 P0/真人关口，跳过复核不得绕过独立复核或标 verified", () => {
  assert.match(baselineRule, /不可逆\/越权\/对外/);
  assert.match(baselineRule, /改全局默认\/指标口径/);
  assert.match(baselineRule, /真人关口才停下问/);
  assert.match(baselineRule, /“别问我”不豁免 P0\/真人关口提醒/);
  assert.match(baselineRule, /“跳过复核”不绕过已配置的独立复核/);
  assert.match(baselineRule, /不称 verified/);
  assert.match(baselineRule, /仍标未验证/);
});

test("管理基线第 10 条：新目标/新功能/扩范围是正常任务，不是临时放宽", () => {
  assert.match(baselineRule, /新目标\/新功能\/扩范围是正常任务，不是临时放宽/);
});

test("ops 第 7 节：指向基线第 10 条，只给示例与长期化/指标边界，不重复整条规则", () => {
  assert.ok(OPS_SECTION.startsWith("## 7. 临时放宽"), "ops 应有第 7 节临时放宽");
  assert.match(OPS_SECTION, /规则见负责人基线第 10 条/);
  assert.equal(/用户当轮口头放宽规则、限额或关口/.test(OPS_SECTION), false, "不复制基线整条规则");

  const capacity = bulletWith("拉满");
  assert.match(capacity, /boundary/);
  assert.match(capacity, /不改全局默认/);
  assert.match(capacity, /回执/);

  const noAsk = bulletWith("别问我");
  assert.match(noAsk, /常规可逆/);
  assert.match(noAsk, /P0/);
  assert.match(noAsk, /硬阻断/);
  assert.match(noAsk, /真人关口/);

  const fullScope = bulletWith("全量做掉");
  assert.match(fullScope, /正常任务范围/);
  assert.match(fullScope, /指标分子/);
  assert.match(fullScope, /口径归项目方法论/);

  const skipReview = bulletWith("跳过复核先上");
  assert.match(skipReview, /已配置的独立复核/);
  assert.match(skipReview, /不称 verified/);
  assert.match(skipReview, /未验证/);
  assert.match(skipReview, /真人签/);

  const permanent = bulletWith("以后都这样");
  assert.match(permanent, /长期规则变更/);
  assert.match(permanent, /稳定重复/);
  assert.match(permanent, /经用户确认/);
  assert.match(permanent, /`AGENTS\.md`/);
  assert.match(permanent, /`CHANGELOG`\/git/);
  assert.match(permanent, /插件不自动改项目文件/);

  const bounded = bulletWith("固定会话");
  assert.match(bounded, /当前工作段/);
  assert.match(bounded, /到期点/);
  assert.match(bounded, /下一次明确口径/);
  assert.match(bounded, /旧口径不累加/);
  assert.match(bounded, /不确定按窄/);

  const metricBoundary = bulletWith("插件不悄悄");
  assert.match(metricBoundary, /不悄悄改口径/);
  assert.match(metricBoundary, /证据可回读/);
  assert.match(metricBoundary, /`northStars`/);

  const cjk = (OPS_SECTION.match(/[\u4e00-\u9fff]/g) || []).length;
  assert.ok(cjk <= 280, `ops 第 7 节应保持精简（当前 ${cjk} 汉字）`);
});

test("ops 第 8 节承接带人参考详版，基线保留按需指针", () => {
  assert.match(PROJECT_OWNER_MANAGEMENT_BASELINE_TEXT, /带人参考（可选）见 `project-owner-ops\.md`/);
  const start = OPS_REFERENCE.indexOf("## 8. 带人参考");
  assert.ok(start >= 0, "ops 应承接带人参考");
  const onboarding = OPS_REFERENCE.slice(start);
  for (const phrase of [
    "本机面板「价值观」页六张卡与自检 6 问",
    "围绕最近真实工作只讲 1 条主锚点 + 1 条相邻条",
    "约定一条下次可复验的行为承诺",
    "可选，不强制培训",
  ]) assert.ok(onboarding.includes(phrase), "带人参考详版缺少：" + phrase);
});
