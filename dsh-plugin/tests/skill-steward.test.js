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
const HYGIENE = read("../skill/prompt-craft/reference/prompt-hygiene-and-bench.md");
const AUTHORING = read("../skill/prompt-craft/reference/project-skill-authoring.md");
const LEAN_BENCH_RUNBOOK = read("../../docs/implementation/runbooks/skill-prompt-lean-bench.md");
const AUTHORING_RUNBOOK = read("../../docs/implementation/runbooks/skill-authoring-methodology.md");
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

test("prompt-craft C 入口指向决策史与练习/验收分权", () => {
  const at = PROMPT_CRAFT.indexOf("## C ");
  assert.ok(at >= 0, "prompt-craft 缺少 C 跨会话迭代入口");
  const section = PROMPT_CRAFT.slice(at);
  assert.match(section, /跨会话迭代/);
  assert.match(section, /同一可复现 skill 缺陷[\s\S]{0,10}同类失败反复出现/);
  assert.match(section, /skill-steward\.md`? 的规则检索旧记录\/决策史/);
  assert.match(section, /无新证据[\s\S]{0,20}不重做/);
  assert.match(section, /每轮只改一个根因[\s\S]{0,40}可独立回退[\s\S]{0,40}ACCEPT\/REVISE\/REJECT\/DEFER/);
  assert.match(section, /练习集[\s\S]{0,80}验收集[\s\S]{0,80}评估侧/);
  assert.match(section, /prompt-hygiene-and-bench\.md/);
  assert.match(section, /授权维护者/);
  assert.match(section, /不自动合并\/推送/);
  assert.match(section, /不放宽安全边界/);
});

test("skill-steward 决策记录小节覆盖字段、存放与复用边界", () => {
  const start = REFERENCE.indexOf("## 跨会话迭代与决策记录");
  const end = REFERENCE.indexOf("## 运行期可复现缺陷");
  assert.ok(start >= 0 && end > start, "缺少「跨会话迭代与决策记录」小节");
  const section = REFERENCE.slice(start, end);
  assert.match(section, /何时记/);
  assert.match(section, /第二轮修订[\s\S]{0,30}(?:被拒|延后)/);
  assert.match(section, /已排除假设[\s\S]{0,80}候选改动组[\s\S]{0,80}可独立回退/);
  assert.match(section, /正确率[\s\S]{0,30}猜字段[\s\S]{0,30}可读性[\s\S]{0,30}信心[\s\S]{0,30}失败类别/);
  assert.match(section, /ACCEPT\/REVISE\/REJECT\/DEFER[\s\S]{0,20}理由[\s\S]{0,30}残留[^\n]{0,10}重访条件/);
  assert.match(section, /内部台账[\s\S]{0,80}已接受结论/);
  assert.match(section, /不写进[^\n]*(?:可见正文|公开提示词)/);
  assert.match(section, /不得含凭据[^\n]*隐藏答案[^\n]*原始轨迹[^\n]*未脱敏/);
  assert.match(section, /改前[^\n]*查重[\s\S]{0,40}复用已通过方案/);
  assert.match(section, /重评被否方案须有新证据[\s\S]{0,20}旧记录不是永久规则/);
});

test("skill-steward 运行期缺陷入口限定可复现、排除项与授权修复", () => {
  const start = REFERENCE.indexOf("## 运行期可复现缺陷");
  const end = REFERENCE.indexOf("## 角色边界");
  assert.ok(start >= 0 && end > start, "缺少「运行期可复现缺陷」小节");
  const section = REFERENCE.slice(start, end);
  assert.match(section, /只有可复现的 skill 故障/);
  assert.match(section, /最小复现[\s\S]{0,40}实际\/期望[\s\S]{0,40}影响范围/);
  assert.match(section, /排除限流、网络、环境、用户配置[\s\S]{0,20}一次性偶发/);
  assert.match(section, /先查重，同一根因一条/);
  assert.match(section, /证据脱敏[\s\S]{0,40}凭据[\s\S]{0,40}私有提示词[\s\S]{0,40}隐藏验收数据[\s\S]{0,40}原始轨迹[\s\S]{0,40}内部路径/);
  assert.match(section, /报告者不顺手改共享 skill/);
  assert.match(section, /授权维护者\/owner 修复[\s\S]{0,30}独立评估\/复核确认/);
  assert.match(section, /不得自动合并、推送[\s\S]{0,20}绕过安全\/审批\/独立复核\/停止边界/);
  assert.match(section, /不修\/延后写 `DEFER\/REJECT` 及理由/);
});

test("prompt-hygiene 保留 §6 物理隔离硬门并补练习/验收分权与安全边界", () => {
  const h6 = HYGIENE.indexOf("## 6. 盲测方法（共享）");
  const h7 = HYGIENE.indexOf("## 7. ");
  assert.ok(h6 >= 0 && h7 > h6, "缺少 §6 共享盲测或 §7 分权小节");
  const section6 = HYGIENE.slice(h6, h7);
  const section7 = HYGIENE.slice(h7);
  assert.match(section6, /物理隔离与探针/);
  assert.match(section6, /必须在干净窗口实际隐藏/);
  assert.match(section6, /独立探针确认并留证/);
  assert.match(section6, /不得开跑/);
  assert.match(section7, /练习集[\s\S]{0,80}未曝光验收集[\s\S]{0,80}候选冻结/);
  assert.match(section7, /不得用于指导改写/);
  assert.match(section7, /评估侧持[^\n]*答案键[^\n]*验证器/);
  assert.match(section7, /答案键\/验证器不回流/);
  assert.match(section7, /流程分离[^\n]*不等于文件系统隔离/);
  assert.match(section7, /不替代 §6 的物理隔离硬门/);
  assert.match(section7, /缺少物理隔离[^\n]*不得开跑[^\n]*不得称已验证\/通过/);
  assert.match(section7, /不得自动合并\/推送/);
  assert.match(section7, /安全、审批、独立复核、停止边界不因评估结果放宽/);
});

test("笔误/格式/断链窄例外免 e2e 与盲读，不得改变独立复核等边界", () => {
  const common = PROMPT_CRAFT.slice(PROMPT_CRAFT.indexOf("## 共同约束"), PROMPT_CRAFT.indexOf("## A "));
  assert.match(common, /仅限纯笔误[\s\S]{0,40}空白\/标点\/排版[\s\S]{0,60}不改变可执行语义/);
  assert.match(common, /不改变加载目标的断链修复/);
  assert.match(common, /不得改变字段\/权限\/审批\/独立复核\/停止判断/);
  assert.match(common, /只需确定性检查\/门禁[\s\S]{0,30}不建决策记录[\s\S]{0,30}不做行为 e2e[\s\S]{0,20}不做盲读/);
  assert.match(common, /拿不准[\s\S]{0,100}安全\/审批\/独立复核\/停止边界[\s\S]{0,20}按实质改动走三层/);
  const h3 = HYGIENE.slice(HYGIENE.indexOf("## 3. 三层 bench"), HYGIENE.indexOf("## 4. "));
  assert.match(h3, /不做行为 e2e/);
  assert.match(h3, /不得改变字段\/权限\/审批\/独立复核\/停止判断/);
});

test("project-skill-authoring 生命周期接入决策记录与练习/验收分离指针", () => {
  assert.match(AUTHORING, /跨会话续改[\s\S]{0,80}决策记录/);
  assert.match(AUTHORING, /诊断\/候选\/练习证据\/结果/);
  assert.match(AUTHORING, /skill-steward\.md[\s\S]{0,30}prompt-hygiene-and-bench\.md/);
});

test("两份维护者 runbook 同步窄例外范围、强度与治理边界", () => {
  for (const [name, text] of [
    ["skill-prompt-lean-bench.md", LEAN_BENCH_RUNBOOK],
    ["skill-authoring-methodology.md", AUTHORING_RUNBOOK],
  ]) {
    assert.match(text, /纯笔误[\s\S]{0,40}空白\/标点\/排版[\s\S]{0,80}不改变可执行语义/, `${name} 缺少窄例外范围`);
    assert.match(text, /不改变加载目标的断链修复/, `${name} 缺少断链修复边界`);
    assert.match(text, /不得改变字段\/权限\/审批\/独立复核\/停止判断/, `${name} 缺少窄例外边界`);
    assert.match(text, /不做行为 e2e/, `${name} 缺少不做行为 e2e`);
    assert.match(text, /不做盲读/, `${name} 缺少不做盲读`);
    assert.match(text, /按实质改动走三层/, `${name} 缺少语义存疑兜底`);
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

test("根 README 的方法参考注明 SkillHone 论文与开源实现", () => {
  const start = ROOT_README.indexOf("## 方法参考与致谢");
  const end = ROOT_README.indexOf("## 文档", start);
  assert.ok(start >= 0 && end > start, "README 缺少「方法参考与致谢」小节");
  const section = ROOT_README.slice(start, end);
  assert.match(section, /SkillHone/);
  assert.match(section, /Zhiwei Li/);
  assert.match(section, /Yong Hu/);
  assert.match(section, /EMNLP 2026 Industry Track/);
  assert.match(section, /arXiv:2606\.08671/);
  assert.match(section, /https:\/\/arxiv\.org\/abs\/2606\.08671/);
  assert.match(section, /https:\/\/github\.com\/Tencent\/SkillHone/);
  assert.match(section, /未复制其实现代码/);
  assert.match(section, /不代表[\s\S]{0,40}作者[\s\S]{0,10}背书[\s\S]{0,10}合作/);
});
