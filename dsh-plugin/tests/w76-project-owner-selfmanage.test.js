/**
 * w76-project-owner-selfmanage.test.js — W76：项目负责人自我管理（任务规划、自我调度、价值观培训）。
 *
 * 只钉核心语义/版本/角色与结构，不做整段长文匹配；软纪律不得宣称新硬闸门。
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { SKILL_VERSION, RUNTIME_CAPABILITIES, parseSkillVersion } from "../lib/runtime-info.js";
import { ManualStore, renderManual } from "../lib/manuals.js";

const SKILL = readFileSync(new URL("../skill/agent-cluster/SKILL.md", import.meta.url), "utf8");
const VALUES = readFileSync(new URL("../skill/manuals/values.md", import.meta.url), "utf8");
const BUNDLED = fileURLToPath(new URL("../skill/manuals", import.meta.url));

function sectionOf(text, heading) {
  const start = text.indexOf(heading);
  assert.ok(start >= 0, `缺少小节：${heading}`);
  const next = text.indexOf("\n## ", start + heading.length);
  return text.slice(start, next > 0 ? next : undefined);
}

function bundledStore() {
  return new ManualStore({ dirs: [{ path: BUNDLED, origin: "builtin" }] }).init();
}

test("W76: SKILL 正文只写现行规则（无可见版本/日期/工单），内部 runtime 版本元数据仍同步", () => {
  assert.equal(SKILL_VERSION, "45");
  assert.equal(RUNTIME_CAPABILITIES.skillVersion, "45");
  assert.equal(parseSkillVersion(SKILL), null);
  assert.match(SKILL, /^# 集群治理 · 项目负责人手册$/m);
  assert.ok(!/\bW\d+\b|20\d{2}-\d{2}-\d{2}|(?<![A-Za-z0-9_-])v\d+(?:[–-]v?\d+)?(?![A-Za-z0-9_])/.test(SKILL), "SKILL 不得写工单号/日期/可见版本");
  assert.match(SKILL, /唯一入口：`cluster_task`/);
});

test("W76/0041: 默认 SKILL 收敛为 cluster_task 一页卡，不再承载 §0.3 自我管理/价值观培训长课", () => {
  const section = sectionOf(SKILL, "## 唯一入口：`cluster_task`");
  const lines = section.split(/\r?\n/).filter((line) => line.trim());
  assert.ok(lines.length >= 4 && lines.length <= 12, `任务入口卡应紧凑可执行（当前 ${lines.length} 个非空行）`);
  for (const re of [/cluster_task/, /`goal`/, /`doneWhen`/, /`boundary`/, /`single` 单件/, /`batch` 批次/, /`watch` 值守/, /`gated`/]) {
    assert.match(section, re, `任务入口卡缺少现行字段/模式：${re}`);
  }
  assert.doesNotMatch(SKILL, /`config=single`|`mode=auto`/, "旧 schema 字段不得回灌");
  assert.match(SKILL, /`auto`（默认）/, "当前管理方式卡缺 auto（默认）");
  for (const re of [/执行实体只有\s*`session`\s*和\s*`subagent`/, /owner 是角色.*不是某个 session/, /同一个 task id/, /需独立交付\/复核或生产\/不可逆变更就拆解派工/, /证据先行/, /独立复核由插件自动产生/, /没有独立复核回执与可回读证据，不得称已验收或已交付/, /真人授权、禁自签/, /停手写清断点/, /报错看回执 `code`[^\n]*`field=…`[^\n]*「下一步」[^\n]*改一次再试/, /价值观短句由插件按角色自动注入/, /不灌进本手册或工具 description/]) {
    assert.match(SKILL, re, `默认 SKILL 缺少 0041 不变量：${re}`);
  }
  assert.ok(!SKILL.includes("5 分钟内"), "SKILL 不得回灌 5 分钟亲办口径");
  assert.ok(!SKILL.includes("收到在岗提醒或负责人自检先停手"), "SKILL 不得回灌无条件停手口径");
  assert.ok(!SKILL.includes("## 0.3 项目负责人自我管理"), "旧 §0.3 长课退出默认提示词");
  for (const old of ["任务规划先行", "自我调度", "价值观培训", "5–10 分钟"]) {
    assert.ok(!SKILL.includes(old), `旧自我管理/培训长课残留：${old}`);
  }
});

test("W76/0046: values 手册 role=values 保有六卡/自检/经营审查，价值观按角色经 prompt.context 注入，且与 SKILL 同口径", () => {
  const store = bundledStore();
  assert.deepEqual(store.errors, []);
  const manual = store.get("values");
  assert.ok(manual, "内置手册缺少 values");
  assert.equal(manual.role, "values");
  assert.equal(manual.version, "10");
  assert.equal(manual.origin, "builtin");
  assert.deepEqual(manual.checklist, [], "values 仍是软纪律，不新增验收清单");
  assert.match(VALUES, /^<!-- manual: id=values role=values version=10 -->$/m);
  assert.ok(!store.list("lead").some((item) => item.id === "values"), "values 不再匹配 lead 节点，不被自动拼进 lead");

  const text = renderManual(manual);
  assert.ok(text.startsWith("## 角色手册\n"));
  assert.ok(!text.includes("角色手册（"), "渲染头不得暴露内部手册 id 与版本");
  // 六卡/自检/经营审查保留；旧培训长课与「把培训变成节奏」已按 0046 精简退出。
  for (const re of [/一页 6 条卡/, /自检 6 问/, /经营审查四问/, /实事求是/, /复盘进化/]) {
    assert.match(text, re, `values 手册保留原内容：${re}`);
  }
  assert.ok(!text.includes("## 把培训变成节奏"), "旧培训节奏长课已退出 values 手册");
  assert.match(text, /prompt\.context/);
  assert.match(text, /插件按角色经 `prompt\.context` 注入各条价值观的 core 短句/);
  assert.match(text, /不渲完整解释/);
  assert.match(text, /派工文本不手抄价值观/);
  assert.match(text, /worker 3 条（实事求是、诚信守界、勤俭）/);
  assert.match(text, /verifier 2 条（实事求是、诚信守界）/);
  assert.match(text, /项目负责人 5 条（实事求是、第一性原理、当责、诚信守界、勤俭）/);
  assert.match(text, /常驻 Leader 5 条（实事求是、当责、诚信守界、勤俭、复盘）/);
  // 0046/0047：默认 SKILL 不写 prompt.context 内部术语；价值观短句按角色自动注入，领域规则归项目自己。
  assert.ok(!SKILL.includes("## 0.3 项目负责人自我管理"));
  assert.match(SKILL, /价值观短句由插件按角色自动注入，派工不手抄价值观/);
  assert.doesNotMatch(SKILL, /prompt\.context/);
});

test("W76: 价值观页静态来源标签不暴露版本号且与现行内置手册一致", () => {
  const panel = readFileSync(new URL("../web/panel.js", import.meta.url), "utf8");
  const client = readFileSync(new URL("../lib/client.js", import.meta.url), "utf8");
  for (const [name, source] of [["web/panel.js", panel], ["lib/client.js", client]]) {
    assert.ok(source.includes("口径来源：内置 values 手册（values-core）· 六卡展示；注入按角色精选 core 短句"), `${name} 缺少当前来源标签`);
    assert.ok(!/口径来源：[^"']*v\d+/.test(source), `${name} 来源标签仍暴露版本号`);
  }
});
