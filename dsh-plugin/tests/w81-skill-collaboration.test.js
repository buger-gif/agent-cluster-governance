/**
 * w81-skill-collaboration.test.js — W81-A 通用协作/内化规则与干净提示词回归。
 *
 * 只钉行为关键词与边界，不做整段长文精确匹配；现行体检由
 * check_skill_hygiene.js 负责（提示词噪声、六条顺序、禁用口径、体量预算）。
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import test from "node:test";
import {
  checkSkillHygiene,
  loadRepoHygieneInput,
  SKILL_BYTES_LIMIT,
  VALUES_CORE_CHARS_LIMIT,
} from "../scripts/check_skill_hygiene.js";
import { valuesCoreBlock, valuesRoleBlock } from "../lib/values-core.js";
import { SKILL_VERSION, RUNTIME_CAPABILITIES } from "../lib/runtime-info.js";

const PLUGIN_ROOT = fileURLToPath(new URL("../", import.meta.url));
const read = (rel) => readFileSync(new URL(rel, import.meta.url), "utf8");
const SKILL = read("../skill/agent-cluster/SKILL.md");
const LEAD = read("../skill/manuals/lead.md");
const VALUES = read("../skill/manuals/values.md");
const README = read("../README.md");
const PANEL = read("../web/panel.js");
const CLIENT = read("../lib/client.js");
const RUNBOOK = read("../../docs/implementation/runbooks/project-owner-collaboration-and-internalization.md");

function sectionOf(md, start, end) {
  const a = md.indexOf(start);
  const b = md.indexOf(end, a + start.length);
  assert.ok(a >= 0 && b > a, `section missing: ${start} → ${end}`);
  return md.slice(a, b);
}

test("W81-A: 提示词不带版本噪声，体检绿且 SKILL 守 8700 紧预算；内部版本元数据同步", () => {
  const input = loadRepoHygieneInput(PLUGIN_ROOT);
  input.valuesCoreBlock = valuesCoreBlock();
  const result = checkSkillHygiene(input);
  assert.deepEqual(result.findings, [], JSON.stringify(result.findings));
  assert.equal(result.ok, true);
  assert.equal(result.versions.skill, 45);
  assert.equal(result.versions.manuals.lead, 11);
  assert.equal(result.versions.manuals.values, 10);
  assert.equal(SKILL_VERSION, "45");
  assert.equal(RUNTIME_CAPABILITIES.skillVersion, "45");
  assert.match(SKILL, /^# 集群治理 · 项目负责人手册$/m);
  assert.match(LEAD, /^<!-- manual: id=lead role=lead version=11 -->$/m);
  assert.match(VALUES, /^<!-- manual: id=values role=values version=10 -->$/m);
  assert.match(README, /唯一实施规格[^\n]*0045/);
  assert.equal(/\bW\d+\b|20\d{2}-\d{2}-\d{2}|(?<![A-Za-z0-9_-])v\d+(?:[–-]v?\d+)?(?![A-Za-z0-9_])/.test(SKILL), false, "SKILL 不得写工单号/日期/可见版本");
  for (const [name, source] of [["web/panel.js", PANEL], ["lib/client.js", CLIENT]]) {
    assert.ok(
      source.includes("口径来源：内置 values 手册（values-core）· 六卡展示；注入按角色精选 core 短句"),
      `${name} 来源标签未同步当前口径`,
    );
  }
  const skillBytes = Buffer.byteLength(SKILL, "utf8");
  assert.ok(skillBytes <= SKILL_BYTES_LIMIT, `SKILL ${skillBytes} bytes 超 ${SKILL_BYTES_LIMIT} 紧预算`);
  assert.equal(skillBytes, result.sizes.skillBytes);
  assert.ok(result.sizes.valuesCoreChars <= VALUES_CORE_CHARS_LIMIT);
  assert.equal(result.sizes.valuesCoreChars, valuesCoreBlock().length);
});

test("W81-A/0041: 默认 SKILL 只留 cluster_task 一页卡，协作边界收进 owner/授权/证据/维护边界", () => {
  const entry = SKILL;
  for (const re of [
    /`goal`[\s\S]*`doneWhen`[\s\S]*`boundary`/,
    /`single` 单件/,
    /`batch` 批次/,
    /`watch` 值守/,
    /`auto`（默认）/,
    /带 `schedule` 是 `watch` 值守，带 `gates` 才等真人关口（`gated`）/,
    /执行实体只有 `session` 和 `subagent`/,
    /owner 是角色[^\n]*不是某个 session/,
    /保留证据、边界与旧 attempt 记录/,
    /生产者与独立 verifier 必须是不同的执行实体/,
    /独立复核由插件自动产生/,
    /证据先行/,
    /默认只读[^\n]*`writeScope` 未给就不能写/,
    /真人授权、禁自签/,
    /agent 不代签、不自签/,
    /沉默、未回应不等于同意/,
    /仅在这些理由停手/,
    /停手写清断点[^\n]*残留[^\n]*下一动作[^\n]*负责人[^\n]*恢复条件/,
    /需独立交付\/复核或生产\/不可逆变更就拆解派工/,
    /对话、负责人职责、一步动作、无语义小修直接做/,
    /提醒限执行层自办/,
  ]) assert.match(entry, re, `默认 SKILL 任务卡缺 0041 不变量：${re}`);
  assert.ok(!SKILL.includes("5 分钟内"), "SKILL 不得回灌 5 分钟亲办口径");
  assert.ok(!SKILL.includes("收到在岗提醒或负责人自检先停手"), "SKILL 不得回灌无条件停手口径");

  for (const term of ["officer", "exploit", "confirmed exploited", "内部长跑项目", "内部总表项目", "内部长跑", "审计域", "网关路由", "鉴权", "直连入口"]) {
    assert.ok(!SKILL.includes(term), `SKILL 不应含域专属词：${term}`);
  }
  assert.ok(!SKILL.includes("## 0.3 项目负责人自我管理"));
  assert.ok(!SKILL.includes("## 1. 硬规则"));
  assert.ok(!SKILL.includes("## 7. 汇报：五类事件型"));
  assert.equal(/\bW\d+\b|20\d{2}-\d{2}-\d{2}|(?<![A-Za-z0-9_-])v\d+(?:[–-]v?\d+)?(?![A-Za-z0-9_])/.test(SKILL), false, "现行 SKILL 不得夹带工单号/日期/可见版本");
});

test("W81-A/0046: lead/values 角色层与 values-core 常驻层保留协作边界、回执、升级与沉淀口径，注入改走角色短句", () => {
  for (const re of [
    /端到端 owner/,
    /边界内自决/,
    /peer 工具只做只读核对、取参、证据交接与回执/,
    /发送\/确认回执/,
    /同侪或上级 agent-message 不改变边界、授权或预算/,
    /领域授权\/SOP 归项目自维护规则包/,
    /不自动改 prompt 或扩权/,
    /价值观按角色由插件经 `prompt\.context` 注入 core 短句/,
  ]) assert.match(LEAD, re, `lead 手册缺现行协作规则：${re}`);

  for (const re of [
    /插件按角色经 `prompt\.context` 注入各条价值观的 core 短句/,
    /worker 3 条（实事求是、诚信守界、勤俭）/,
    /常驻 Leader 5 条（实事求是、当责、诚信守界、勤俭、复盘）/,
    /项目负责人 5 条（实事求是、第一性原理、当责、诚信守界、勤俭）/,
    /不渲完整解释/,
    /不伪造回执\/数据；不代签 R2\/R3/,
    /先查已有资源并复用再新建/,
    /同类问题第三次升级为机制/,
    /把结论写进机制，不写检讨/,
  ]) assert.match(VALUES, re, `values 手册缺现行价值观口径：${re}`);

  const core = valuesCoreBlock();
  for (const re of [/边界内自主/, /先查已有记录\/日志\/权限再带缺口问/, /对口 owner 直连/, /收到即回执/, /重复≥2 次或明确纠正/, /领域规则只归项目自维护规则包/, /不自动扩权/]) {
    assert.match(core, re, `values-core 完整块缺协作元规则：${re}`);
  }
  // 实际注入的是按角色精选的短句块，不带长卡/通用动作尾段。
  const ownerRoleBlock = valuesRoleBlock("projectOwner");
  for (const re of [/【行为准则】/, /实事求是：/, /第一性原理：/, /向前一步·当责授权：/, /诚信守界：/, /勤俭可持续：/]) {
    assert.match(ownerRoleBlock, re, `projectOwner 角色短句缺：${re}`);
  }
  assert.doesNotMatch(ownerRoleBlock, /通用动作|可观察行为|反例：|转达/, "角色短句不渲 behaviors/反例/通用动作/转达");
  for (const [label, source] of [["lead", LEAD], ["values", VALUES], ["runbook", RUNBOOK], ["SKILL", SKILL]]) {
    for (const term of ["officer", "exploit", "confirmed exploited", "内部长跑项目", "内部总表项目", "内部长跑", "审计域", "网关路由", "鉴权", "直连入口"]) {
      assert.ok(!source.includes(term), `${label} 不应含域专属词：${term}`);
    }
  }
});

test("W81-A/0041: 瘦身不改既有红线、验收、授权与停机口径", () => {
  for (const [label, text, re] of [
    ["禁自签", SKILL, /禁自签/],
    ["真人签", SKILL, /不可逆、越权、对外承诺只由真人签/],
    ["独立复核默认", SKILL, /独立复核由插件自动产生/],
    ["证据先行", SKILL, /证据先行/],
    ["未验证诚实标签", SKILL, /未验证只能标「未验证」，不算通过/],
    ["没有静默同意", SKILL, /沉默、未回应不等于同意/],
    ["停止断点", SKILL, /停手写清断点/],
    ["唯一入口", SKILL, /唯一入口：`cluster_task`/],
    ["lead 保留验收清单", LEAD, /## 验收清单/],
    ["lead 保留完成与停止纪律", LEAD, /## 完成与停止纪律/],
    ["values 保留一页 6 条卡", VALUES, /一页 6 条卡/],
  ]) assert.match(text, re, `W81-A 回归：${label} 缺失`);
  assert.ok(!SKILL.includes("自验通过"), "活跃 SKILL 不得残留旧自验口径");
  assert.ok(!SKILL.includes("自验完成·非独立验收"), "默认 SKILL 不得教旧 verify:false 自验口径");
});

test("W81-A runbook 覆盖接令五问、信封/升级矩阵、抽检停止条件、候选台账与项目规则边界", () => {
  for (const re of [
    /接令五问/,
    /结果与验收是什么/,
    /已授权边界内能否直接做/,
    /对口 owner 是谁/,
    /怎么留证/,
    /何时、如何抽检/,
    /沟通信封与升级矩阵/,
    /commId\/threadId/,
    /项目负责人经营抽检任务（自管）/,
    /停止 \/ 暂歇/,
    /内化流程与候选台账/,
    /复测方式\/日期/,
    /能否用某通道以当前角色工具面与授权为准/,
    /项目规则包接手提示/,
    /project-rule-packs\.md/,
    /内置手册\/通用价值观不用于写项目规则/,
    /仅随当前任务交办/,
    /DSH 加载路径尚待项目接入真机验收/,
    /任务只为自己建\/调\/关/,
    /不替一线或其他项目负责人建任务/,
    /澄清口径与验收证据/,
    /发送\/确认回执/,
  ]) assert.match(RUNBOOK, re, `runbook 缺：${re}`);
  // 候选台账模板字段必须齐全（不要求整行固定格式）。
  for (const col of ["日期", "来源", "重复次数", "通用/领域", "owner", "正例", "反例", "复测", "状态"]) {
    assert.ok(RUNBOOK.includes(col), `候选台账模板缺字段：${col}`);
  }
  assert.match(RUNBOOK, /集群治理不代写/);
  assert.match(RUNBOOK, /有登记 peer 通道时只发结构化信封/);
  assert.match(RUNBOOK, /不传密钥\/凭据/);
  assert.match(RUNBOOK, /任务收口即失效/);
  assert.match(RUNBOOK, /不得把它当项目规则库/);
  assert.ok(!RUNBOOK.includes("Automatic"), "runbook 不应把未实现自动抄送写成事实");
  assert.ok(!RUNBOOK.includes("由宿主加载其项目规则"), "runbook 不应声称宿主已自动加载项目规则");
  assert.ok(!RUNBOOK.includes("playbook"), "runbook 不应把通用规则落点写成 playbook");
});
