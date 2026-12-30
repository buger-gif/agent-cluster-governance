/**
 * w79-skill-hygiene.test.js — W79 技能/提示词防劣化自动闸门自测。
 *
 * 0041 收敛后默认 SKILL 是一页 cluster_task 卡：真实仓库体检必须通过；对拷贝/纯函数输入做篡改
 * （提示词噪声、错话、预算、旧长手册/旧编排词汇回灌、关键语义缺失）必须能抓到，确保闸门本身不会坏；
 * 旧长手册只留非默认参考；并回归 renderManual 不再重复渲染验收清单。
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import test from "node:test";
import {
  checkSkillHygiene,
  extractBlockNames,
  extractValuesManualNames,
  loadRepoHygieneInput,
  VALUES_CORE_CHARS_LIMIT,
  VALUES_CORE_ORDER,
  SKILL_BYTES_LIMIT,
  STANDING_RULES_PROMPT_CHARS_LIMIT,
  MANUAL_BYTES_LIMITS,
} from "../scripts/check_skill_hygiene.js";
import { ManualStore, parseManual, renderManual } from "../lib/manuals.js";
import { valuesRoleBlock } from "../lib/values-core.js";

const PLUGIN_ROOT = fileURLToPath(new URL("../", import.meta.url));
const MANUAL_DIR = fileURLToPath(new URL("../skill/manuals/", import.meta.url));
const SCRIPT = fileURLToPath(new URL("../scripts/check_skill_hygiene.js", import.meta.url));
const SKILL = readFileSync(new URL("../skill/agent-cluster/SKILL.md", import.meta.url), "utf8");
const REFERENCE = readFileSync(new URL("../skill/agent-cluster/reference/full-manual.md", import.meta.url), "utf8");
const README = readFileSync(new URL("../README.md", import.meta.url), "utf8");
const ANCHOR = "## 唯一入口：`cluster_task`";

/** 从真实仓库读一份新的体检输入（每次调用都重新读，避免测试间相互污染）。 */
function repoInput() {
  return loadRepoHygieneInput(PLUGIN_ROOT);
}

function codes(result) {
  return result.findings.map((f) => f.code);
}

test("W79: 真实仓库技能卫生体检通过，CLI 输出体检表且 exit 0；默认 SKILL 紧预算", () => {
  const result = checkSkillHygiene(repoInput());
  assert.deepEqual(result.findings, [], JSON.stringify(result.findings));
  assert.equal(result.ok, true);
  assert.equal(result.versions.skill, 45);
  assert.equal(result.versions.valuesCore, "6");
  assert.equal(result.versions.manuals.values, 10);
  assert.equal(result.versions.manuals.lead, 11);
  assert.equal(SKILL_BYTES_LIMIT, 8700, "默认 SKILL 紧预算 8700 bytes（不随文案上调）");
  assert.ok(result.sizes.skillBytes <= SKILL_BYTES_LIMIT, `SKILL 超 ${SKILL_BYTES_LIMIT} bytes`);
  assert.ok(result.sizes.valuesCoreChars <= VALUES_CORE_CHARS_LIMIT, "valuesCoreBlock 超 900 字符");
  assert.ok(result.sizes.valuesCoreCustomChars > 0 && result.sizes.valuesCoreCustomChars <= 4000, "自定义价值观完整渲染超 4000 字符");
  assert.equal(result.coverage.tools.publicTools, 5, "应装载当前真实五件公开工具，不再按旧 31 件内部工具计数");
  assert.deepEqual(repoInput().publicTools.map((tool) => tool.name), ["cluster_task", "cluster_team", "cluster_user_action", "cluster_peers", "cluster_peer_send"]);
  assert.equal(result.coverage.referenceBytes > 0, true);
  assert.ok(result.sizes.toolParamDescriptions > 0 && result.sizes.toolDescriptionChars > 0, "工具 description 体积未报告");
  assert.equal(result.coverage.tools.count, result.sizes.toolCount);
  for (const [id, limit] of Object.entries(MANUAL_BYTES_LIMITS)) {
    assert.ok(result.sizes.manuals[id] <= limit, `${id}.md 超 ${limit} bytes`);
  }
  const summaryLine = /^skill hygiene ok: skill v45, manuals .*SKILL \d+\/8700 bytes, baseline \d+\/900 chars$/;
  assert.match(result.summary, summaryLine);
  assert.ok(result.sizes.standingRulesPromptChars > 0 && result.sizes.standingRulesPromptChars <= STANDING_RULES_PROMPT_CHARS_LIMIT);
  // 真 CLI 也必须 exit 0 并输出同样形态的体检表（零依赖 / 不依赖 cwd）。
  const out = execFileSync(process.execPath, [SCRIPT], { encoding: "utf8" });
  assert.match(out.trim(), summaryLine);
  // gate.sh 确实把卫生检查放在单测之前（阻断步骤，不是 advisory）。
  const gate = readFileSync(new URL("../scripts/gate.sh", import.meta.url), "utf8");
  const hygieneAt = gate.indexOf("check_skill_hygiene.js");
  const testsAt = gate.indexOf("tests/*.test.js");
  assert.ok(hygieneAt > 0 && testsAt > 0 && hygieneAt < testsAt, "gate.sh 必须在单测前运行技能卫生检查");
});

test("W79: 旧长手册只留非默认短归档说明；默认 SKILL 不再承载旧长文/价值观课程", () => {
  assert.match(REFERENCE, /^> 非默认参考：旧版完整长手册已归档删除[^\n]*不随技能自动加载/);
  assert.ok(REFERENCE.length < 2000, "非默认参考不得重新夹带旧完整长手册正文");
  assert.doesNotMatch(REFERENCE, /## 0\.2 价值观|cluster_spawn|cluster_run|campaign|七拓扑|四预设|受管 lead/);
  // 默认 SKILL 是重写后的一页卡，只引用 cluster_task 与现行组织无关的规则。
  assert.match(SKILL, /^# 集群治理 · 项目负责人手册$/m);
  assert.match(SKILL, /唯一入口：`cluster_task`/);
  assert.ok(!SKILL.includes("## 0.2 价值观"), "默认 SKILL 不得承载旧 §0.2 价值观长课");
  assert.ok(!SKILL.includes("## 0.3 项目负责人自我管理"), "默认 SKILL 不得承载旧 §0.3 自我管理长文");
  assert.ok(SKILL.length > REFERENCE.length, "旧长手册正文应从参考中消失，SKILL 是当前主提示");
  const input = repoInput();
  assert.equal(input.skill, SKILL, "体检读取默认 SKILL.md，不读参考文件");
  assert.equal(input.reference, REFERENCE, "体检同时单独读非默认参考，以验证旧正文没有回灌");
});

test("W79/W87: 给项目负责人的现行提示词不得夹带工单号/日期/可见版本/热加载状态；内部版本元数据仍在", () => {
  // 现行正文不带任何维护者流水账标记。
  assert.equal(/\bW\d+\b|20\d{2}-\d{2}-\d{2}|(?<![A-Za-z0-9_-])v\d+(?:[–-]v?\d+)?(?![A-Za-z0-9_])/.test(SKILL), false, "SKILL 仍含工单号/日期/可见版本");
  const noiseCases = [
    ["W90\n", "PROMPT_NOISE_WORKSHOP"],
    ["2026-12-21\n", "PROMPT_NOISE_DATE"],
    ["v19\n", "PROMPT_NOISE_VERSION"],
    ["尚未热加载\n", "PROMPT_NOISE_RELEASE_STATUS"],
  ];
  for (const [snippet, code] of noiseCases) {
    const bad = repoInput();
    bad.skill = bad.skill.replace(ANCHOR, `${snippet}\n${ANCHOR}`);
    const result = checkSkillHygiene(bad);
    assert.equal(result.ok, false, `${code} 篡改应阻断`);
    assert.ok(codes(result).includes(code), `${code} 应被抓；实际 ${codes(result).join(",")}`);
  }
  let bad = repoInput();
  bad.runtimeInfo = bad.runtimeInfo.replace(/export const SKILL_VERSION = "\d+";/, 'export const SKILL_VERSION = "16";');
  let result = checkSkillHygiene(bad);
  assert.equal(result.ok, true, "内部版本号不要求出现在提示词，也不与正文比对");
  bad = repoInput();
  bad.runtimeInfo = bad.runtimeInfo.replace(/export const SKILL_VERSION = "\d+";/, "// version removed");
  result = checkSkillHygiene(bad);
  assert.ok(codes(result).includes("VERSION_RUNTIME_MISSING"));
  // 手册头：id 与文件名不符 / role 非法 / version 缺失都必须报（这是内部元数据，不是展示版本）。
  bad = repoInput();
  bad.manuals.lead = bad.manuals.lead.replace("id=lead role=lead version=11", "id=other role=nope version=");
  const badHeader = checkSkillHygiene(bad);
  assert.ok(codes(badHeader).includes("MANUAL_ID_MISMATCH"));
  assert.ok(codes(badHeader).includes("MANUAL_ROLE_INVALID"));
  assert.ok(codes(badHeader).includes("MANUAL_VERSION_MISSING"));
});

test("W79: 现行正文的已知错话/术语漂移会被抓，不得靠历史/更正标记豁免", () => {
  let retired = repoInput();
  const retiredTitle = String.fromCharCode(0x43, 0x45, 0x4f);
  retired.skill = retired.skill.replace(ANCHOR, `## ${retiredTitle} 先判断：自己做，还是交办\n\n${ANCHOR}`);
  let retiredResult = checkSkillHygiene(retired);
  assert.equal(retiredResult.ok, false);
  assert.ok(codes(retiredResult).includes("TERM_RETIRED_ROLE_TITLE"), `旧称谓应被抓；实际 ${codes(retiredResult).join(",")}`);

  // 当前正文插入错话：软纪律/硬性行为纪律/自验通过（非独立验收）/schedule 错事实（无暂停）。
  let bad = repoInput();
  bad.skill = bad.skill.replace(ANCHOR,
    `软纪律；硬性行为纪律；自验通过（非独立验收）；schedule_edit 只有 update/delete，无暂停动作。\n\n${ANCHOR}`);
  let result = checkSkillHygiene(bad);
  assert.equal(result.ok, false);
  for (const code of ["TERM_SOFT_DISCIPLINE", "TERM_HARD_DISCIPLINE", "TERM_SELF_VERIFY_PASS", "FACT_SCHEDULE_NO_PAUSE"]) {
    assert.ok(codes(result).includes(code), `应抓到 ${code}；实际 ${codes(result).join(",")}`);
  }
  // 「只有 update|delete」是准确口径，不得当禁语；「无暂停/支持 pause/resume action」才阻断。
  let accurate = repoInput();
  accurate.skill = accurate.skill.replace(ANCHOR,
    `\`schedule_edit\` 的 action 只有 update|delete（调频用 update，暂歇 \`active:false\`、恢复 \`active:true\`）。\n\n${ANCHOR}`);
  result = checkSkillHygiene(accurate);
  assert.ok(!codes(result).some((c) => c.startsWith("FACT_SCHEDULE_")), `准确写「只有 update|delete」不得被误报：${codes(result).join(",")}`);

  let wrongAction = repoInput();
  wrongAction.skill = wrongAction.skill.replace(ANCHOR,
    `宿主 schedule_edit 支持 update/pause/resume/delete。\n\n${ANCHOR}`);
  result = checkSkillHygiene(wrongAction);
  assert.ok(codes(result).includes("FACT_SCHEDULE_PAUSE_RESUME_ACTION"), `错误的 pause/resume action 应被抓；实际 ${codes(result).join(",")}`);

  // 现行正文即使自称「有误/已更正」也不豁免（更正标记只用于已归档的历史条目）。
  let fakeCorrection = repoInput();
  fakeCorrection.skill = fakeCorrection.skill.replace("## 停止与预算",
    `这是有误的旧说法（已更正）：schedule_edit 只有 update/delete，无暂停动作，软纪律必须遵守。\n\n## 停止与预算`);
  result = checkSkillHygiene(fakeCorrection);
  assert.ok(codes(result).includes("TERM_SOFT_DISCIPLINE") && codes(result).includes("FACT_SCHEDULE_NO_PAUSE"), `更正标记不豁免现行错话：${codes(result).join(",")}`);

  let history = repoInput();
  history.skill = history.skill.replace(ANCHOR, `- **v0（历史测试）**：历史 §18 条款。\n\n${ANCHOR}`);
  result = checkSkillHygiene(history);
  assert.ok(codes(result).includes("PROMPT_NOISE_VERSION"), `历史版本行写入现行提示词应被抓：${codes(result).join(",")}`);

  // 误报边界：带否定限定（`不会自动催办`）的正确口吻不得被当成「会催办」。
  let negated = repoInput();
  negated.skill = negated.skill.replace(ANCHOR, `条件补丁：不会自动催办。\n\n${ANCHOR}`);
  result = checkSkillHygiene(negated);
  assert.ok(!codes(result).some((c) => c.startsWith("FACT_")), `否定句不应被误判：${codes(result).join(",")}`);
});

test("W79: 默认 SKILL 不得回灌旧编排/名册词汇、旧长手册章节与软纪律说教", () => {
  const cases = [
    ["campaign", "SKILL_CARRIER_VOCABULARY"],
    ["verify:false", "SKILL_CARRIER_VOCABULARY"],
    ["teamSize", "SKILL_CARRIER_VOCABULARY"],
    ["cluster_accept", "SKILL_CARRIER_VOCABULARY"],
    ["七拓扑", "SKILL_CARRIER_VOCABULARY"],
    ["## 0.2 价值观：六条行为准则\n", "SKILL_OLD_MANUAL_SECTIONS"],
    ["## 0.3 项目负责人自我管理\n", "SKILL_OLD_MANUAL_SECTIONS"],
    ["经营审查（大规模同构长跑）", "SKILL_OLD_MANUAL_SECTIONS"],
    ["自验完成·非独立验收", "SKILL_OLD_MANUAL_SECTIONS"],
  ];
  for (const [snippet, code] of cases) {
    const bad = repoInput();
    bad.skill = bad.skill.replace(ANCHOR, `${snippet}\n\n${ANCHOR}`);
    const result = checkSkillHygiene(bad);
    assert.equal(result.ok, false, `${snippet} 注入应阻断`);
    assert.ok(codes(result).includes(code), `${code} 应抓到注入 ${snippet}；实际 ${codes(result).join(",")}`);
  }
  // 软纪律说教（只倡导、无硬规则的口气）同时命中术语与旧长文检查。
  const lecture = repoInput();
  lecture.skill = lecture.skill.replace(ANCHOR, `以下只是软纪律倡导，做不到也没关系，不必写证据。\n\n${ANCHOR}`);
  const lectureResult = checkSkillHygiene(lecture);
  assert.equal(lectureResult.ok, false);
  assert.ok(codes(lectureResult).includes("TERM_SOFT_DISCIPLINE"));
  assert.ok(codes(lectureResult).includes("SKILL_OLD_MANUAL_SECTIONS"));
});

test("W79: 预算硬闸——SKILL 超过 8700 bytes 阻断；values-core 默认基线仍限 900 字符", () => {
  let bad = repoInput();
  bad.skill = bad.skill.replace(ANCHOR, `${"冗余说明。".repeat(400)}\n\n${ANCHOR}`);
  let result = checkSkillHygiene(bad);
  assert.equal(result.ok, false);
  assert.ok(codes(result).includes("BUDGET_SKILL"));
  assert.ok(result.sizes.skillBytes > SKILL_BYTES_LIMIT);

  bad = repoInput();
  bad.valuesCoreBlock = `${bad.valuesCoreBlock}\n${"价值观长文".repeat(100)}`;
  result = checkSkillHygiene(bad);
  assert.ok(codes(result).includes("BUDGET_VALUES_CORE"), `默认基线超 900 字符应阻断；实际 ${codes(result).join(",")}`);

  bad = repoInput();
  bad.valuesCoreCustomBlock = `${bad.valuesCoreCustomBlock}\n${"自定义长文".repeat(600)}`;
  result = checkSkillHygiene(bad);
  assert.ok(codes(result).includes("BUDGET_VALUES_CORE_CUSTOM"), `自定义六卡渲染超 4000 字符应阻断；实际 ${codes(result).join(",")}`);
});

test("W79: values 六条顺序/覆盖——valuesCoreBlock / values 手册 / 自定义六卡一致", () => {
  const input = repoInput();
  let result = checkSkillHygiene(input);
  assert.deepEqual(extractBlockNames(input.valuesCoreBlock), VALUES_CORE_ORDER);
  assert.deepEqual(extractValuesManualNames(input.manuals.values), VALUES_CORE_ORDER);
  assert.deepEqual(extractBlockNames(input.valuesCoreCustomBlock), VALUES_CORE_ORDER);
  for (const name of VALUES_CORE_ORDER) assert.ok(input.valuesCoreBlock.includes(name), `基线缺 ${name}`);
  for (const name of VALUES_CORE_ORDER) assert.ok(input.manuals.values.includes(name), `values 手册缺 ${name}`);
  // 默认 SKILL 不再承载六条长表（否则老课程会重新常驻）；顺序由 values 手册域与 values-core 守。
  assert.ok(!SKILL.includes("六条行为准则"));
  assert.ok(!codes(result).some((code) => code.startsWith("VALUES_")));

  let bad = repoInput();
  bad.valuesCoreBlock = bad.valuesCoreBlock.replace("实事求是", "务实求是");
  result = checkSkillHygiene(bad);
  assert.ok(codes(result).includes("VALUES_CORE_ORDER"), `基线六条名称错误应报 VALUES_CORE_ORDER；实际 ${codes(result).join(",")}`);

  // 自定义完整渲染没有独立的顺序闸门；真实默认六卡与手册必须同序（上面 deepEqual 已守）。

  bad = repoInput();
  const reordered = bad.valuesCoreBlock.replace(/^(\d+)\. 实事求是.*$/m, "");
  bad.valuesCoreBlock = `${reordered}\n7. 实事求是——错位`;
  result = checkSkillHygiene(bad);
  assert.ok(codes(result).includes("VALUES_CORE_ORDER"), `六条错序/缺条应报 VALUES_CORE_ORDER；实际 ${codes(result).join(",")}`);

  bad = repoInput();
  bad.manuals.values = bad.manuals.values.replace("一页 6 条卡", "一页卡");
  result = checkSkillHygiene(bad);
  assert.ok(codes(result).includes("VALUES_MANUAL_ORDER"), `values 手册六条表缺失应报；实际 ${codes(result).join(",")}`);
});

test("W79: lead 手册关键语义回归——非自动推进、自验口径、行为纪律术语", () => {
  let bad = repoInput();
  bad.manuals.lead = bad.manuals.lead.replace("插件只对验收/交付闸门硬拒绝，不会自动催办或替你恢复", "插件会自动催办");
  let result = checkSkillHygiene(bad);
  assert.ok(codes(result).includes("SEMANTIC_LEAD_NON_AUTO"), `lead 口径被改应被抓；实际 ${codes(result).join(",")}`);

  bad = repoInput();
  bad.manuals.lead = bad.manuals.lead.split("delivered 只待独立复核，不是 accepted").join("delivered 即 accepted");
  result = checkSkillHygiene(bad);
  assert.ok(codes(result).includes("SEMANTIC_LEAD_DELIVERED_NOT_ACCEPTED"), `lead 交付/验收口径被改应被抓；实际 ${codes(result).join(",")}`);

  bad = repoInput();
  bad.manuals.lead = bad.manuals.lead.split("行为纪律").join("工作纪律");
  result = checkSkillHygiene(bad);
  assert.ok(codes(result).includes("SEMANTIC_LEAD_DISCIPLINE"), `lead 行为纪律口径被改应被抓；实际 ${codes(result).join(",")}`);
});

test("W79: cluster_task 一页卡的关键语义缺失/被否定会被抓", () => {
  const cases = [
    ["SEMANTIC_SINGLE_TASK_ENTRY", (s) => s.split("唯一入口：`cluster_task`").join("入口：`cluster_task`")],
    ["SEMANTIC_TASK_THREE_INPUTS", (s) => s.split("`doneWhen`").join("`done`")],
    ["SEMANTIC_TASK_ACTIONS", (s) => s.split("（Leader 另有 `next`、`complete`）").join("")],
    ["SEMANTIC_TEAM_ACTIONS", (s) => s.split("`action` 为 `hire`、`list`、`resize`、`fire`").join("`action` 为 `hire`")],
    ["SEMANTIC_CONFIG_SINGLE", (s) => s.split("`single` 单件").join("`single` 一件")],
    ["SEMANTIC_MODE_AUTO", (s) => s.split("`auto`（默认）").join("`auto`")],
    ["SEMANTIC_WORKFLOW_FIELDS", (s) => s.split("带 `gates` 才等真人关口").join("带 `gates` 即跳过真人关口")],
    ["SEMANTIC_QUEUE_CLAIM", (s) => s.split("Leader 用 `next` 原子领取并回 `claimId`").join("Leader 用 `next` 原子领取但不回 claimId")],
    ["SEMANTIC_EXECUTION_ENTITIES", (s) => s.split("执行实体只有 `session` 和 `subagent`").join("执行实体只有 session 和 worker")],
    ["SEMANTIC_OWNER_IS_ROLE", (s) => s.split("owner 是角色，不是某个 session").join("owner session")],
    ["SEMANTIC_ATTEMPT_CONTINUES_SAME_TASK", (s) => s.split("换 attempt 或会话接续").join("换 attempt 或会话另建")],
    ["SEMANTIC_SELF_SERVICE_BY_DELIVERY", (s) => s.split("需独立交付/复核或生产/不可逆变更就拆解派工").join("所有工作都可自办")],
    ["SEMANTIC_INDEPENDENT_VERIFY_DEFAULT", (s) => s.split("独立复核由插件自动产生").join("独立复核由执行者自验").split("插件自动安排").join("执行者自验")],
    ["SEMANTIC_VERIFIER_DISTINCT_ENTITY", (s) => s.split("生产者与独立 verifier 必须是不同的执行实体").join("生产者可兼独立 verifier")],
    ["SEMANTIC_NO_ACCEPTANCE_WITHOUT_EVIDENCE", (s) => s.split("没有独立复核回执与可回读证据，不得称已验收或已交付").join("自报完成即可称已验收并交付")],
    ["SEMANTIC_AUTO_VERIFICATION", (s) => s.split("交付后插件自动安排不同执行实体的独立 verifier 对原始证据复核").join("交付后由 owner 自己复核")],
    ["SEMANTIC_VERIFIED_ACCEPTED_SEPARATION", (s) => s.split("通过记 verified 并解锁下游").join("视为完成")],
    ["SEMANTIC_NO_MANUAL_VERIFY_ACTION", (s) => s.split("不存在手工 `verify` action").join("可以手工 verify")],
    ["SEMANTIC_PLAN_START", (s) => s.split("复核后启用").join("无需复核直接启用规划")],
    ["SEMANTIC_METRIC_REPORT", (s) => s.split("项目指标用 `report(metric)` 提交").join("项目指标手工另存")],
    ["SEMANTIC_PROJECT_CARD_FIRST_REPORT", (s) => s.split("仅当前工作区在岗 primary 项目负责人可写").join("所有项目负责人可写")],
    ["SEMANTIC_TEAM_HARD_LIMITS", (s) => s.split("团队默认最多 5 支（项目可调，retired 不占）").join("团队不限数量")],
    ["SEMANTIC_EVIDENCE_FIRST", (s) => s.split("证据先行").join("先写结论")],
    ["SEMANTIC_UNVERIFIED_LABEL", (s) => s.split("未验证只能标「未验证」，不算通过").join("未验证也可算通过")],
    ["SEMANTIC_READONLY_DEFAULT", (s) => s.split("默认只读").join("写入显式")],
    ["SEMANTIC_EXPLICIT_WRITE_SCOPE", (s) => s.split("`writeScope`").join("`范围`")],
    ["SEMANTIC_HUMAN_ONLY_SIGNING", (s) => s.split("agent 不代签、不自签").join("agent 可代签、可自签")],
    ["SEMANTIC_SILENCE_NOT_CONSENT", (s) => s.split("沉默、未回应不等于同意").join("沉默即同意")],
    ["SEMANTIC_STOP_REASONS", (s) => s.split("仅在这些理由停手").join("随时可停手")],
    ["SEMANTIC_STOP_HANDOFF", (s) => s.split("停手写清断点").join("停手即可")],
    ["SEMANTIC_HARD_STOP_NO_DISPATCH", (s) => s.split("后不再派发").join("后仍可派发")],
    ["SEMANTIC_VIEW_LIST_ALL_NONTERMINAL", (s) => s.split("看本工作区未终态任务").join("看活跃任务")],
    ["SEMANTIC_RECEIPT_FIELDS", (s) => s.split("`start` 回执给任务标识、owner、状态与 `nextAction`").join("`start` 回执只给结果")],
    ["SEMANTIC_LEADER_LIMITS", (s) => s.split("不能 `start`、`plan` 或管理团队").join("可以 `start`、`plan` 或管理团队")],
    ["SEMANTIC_TEAM_ONLY_OWNER", (s) => s.split("`cluster_team` 只有项目负责人可用").join("`cluster_team` 所有角色可用")],
    ["SEMANTIC_VALUES_ROLE_CONTEXT", (s) => s.split("价值观短句由插件按角色自动注入，派工不手抄价值观").join("价值观由各角色手抄")],
    ["SEMANTIC_ERROR_FIELDS", (s) => s.split("报错看回执 `code`/`field=…`（有值时）与「下一步」").join("报错先读 `error.code` 与 `error.field`")],
    ["SEMANTIC_OWNER_NATIVE_SUBAGENT", (s) => s.split("（默认工作区可写、只带干活工具").join("（只读沙箱")],
    ["SEMANTIC_OWNER_SESSION_SEND", (s) => s.split("`session_send`（配 `session_list`）").join("`session_send`（无需找会话）")],
    ["SEMANTIC_OWNER_PEER_PRIORITY", (s) => s.split("优先 `cluster_peer_send`（`cluster_peers` 查目录）").join("改用 `cluster_peer_send`")],
  ];
  for (const [code, mutate] of cases) {
    const bad = repoInput();
    const mutated = mutate(bad.skill);
    assert.notEqual(mutated, bad.skill, `${code} 的篡改未生效（锚点文本丢失）`);
    bad.skill = mutated;
    const result = checkSkillHygiene(bad);
    assert.equal(result.ok, false, `${code} 语义缺失应阻断`);
    assert.ok(codes(result).includes(code), `${code} 应被抓；实际 ${codes(result).join(",")}`);
  }
  // 0047：不再强制「价值观·方法论」「基建 skill」两句旧分类口号；
  // 但把价值观注入写回 prompt.context 或把回执写回 nextAction.text 仍会被禁词抓住。
  {
    const oldSlogans = repoInput();
    oldSlogans.skill = oldSlogans.skill.replace(ANCHOR, `**价值观·方法论**与**基建 skill** 是协调产出。\n\n${ANCHOR}`);
    const oldResult = checkSkillHygiene(oldSlogans);
    assert.ok(
      !codes(oldResult).some((code) => code === "SEMANTIC_COORDINATION_VALUES_METHOD" || code === "SEMANTIC_COORDINATION_INFRA_SKILL"),
      `旧分类口号不应再被强制：${codes(oldResult).join(",")}`,
    );
  }
  {
    const internal = repoInput();
    internal.skill = internal.skill.replace(ANCHOR, "价值观由插件经 `prompt.context` 按角色注入精选短句。\n\n" + ANCHOR);
    const internalResult = checkSkillHygiene(internal);
    assert.ok(codes(internalResult).includes("SKILL_INTERNAL_INJECTION_TERM"), `SKILL 写回 prompt.context 应被禁词抓住：${codes(internalResult).join(",")}`);
  }
  {
    const receipt = repoInput();
    receipt.skill = receipt.skill.replace(ANCHOR, "回执下一步看 `nextAction.text`。\n\n" + ANCHOR);
    const receiptResult = checkSkillHygiene(receipt);
    assert.ok(codes(receiptResult).includes("SKILL_RECEIPT_FIELD_FORBIDDEN"), `SKILL 写回 nextAction.text 应被禁词抓住：${codes(receiptResult).join(",")}`);
  }
});

test("W79: 在岗项目负责人 values 角色上下文与窄 cluster_task description 进入提示词卫生扫描，缺输入、夹带噪声或超长均阻断", () => {
  const input = repoInput();
  assert.equal(input.valuesRoleBlocks.projectOwner, valuesRoleBlock("projectOwner"), "loader 必须提供真实负责人 values 角色上下文块");
  const result = checkSkillHygiene(input);
  assert.equal(result.ok, true, JSON.stringify(result.findings));

  let bad = repoInput();
  bad.valuesRoleBlocks.projectOwner = bad.valuesRoleBlocks.projectOwner.replace("【行为准则】", "2026-12-22 【行为准则】");
  bad.valuesRoleBlocks.projectOwner += "\n软纪律";
  let got = checkSkillHygiene(bad);
  assert.equal(got.ok, false);
  assert.ok(codes(got).includes("PROMPT_NOISE_DATE"), `角色上下文日期噪声应被抓；实际 ${codes(got).join(",")}`);
  assert.ok(codes(got).includes("TERM_SOFT_DISCIPLINE"), `角色上下文禁用词应被抓；实际 ${codes(got).join(",")}`);

  bad = repoInput();
  bad.valuesRoleBlocks.projectOwner += `\n${"价值观长文".repeat(80)}`;
  got = checkSkillHygiene(bad);
  assert.equal(got.ok, false);
  assert.ok(codes(got).includes("BUDGET_VALUES_ROLE_CONTEXT"), `角色上下文超硬预算应被抓；实际 ${codes(got).join(",")}`);

  bad = repoInput();
  delete bad.valuesRoleBlocks;
  got = checkSkillHygiene(bad);
  assert.equal(got.ok, false);
  assert.ok(codes(got).includes("COVERAGE_VALUES_ROLE_CONTEXTS_MISSING"), `缺失角色上下文覆盖输入应被抓；实际 ${codes(got).join(",")}`);

  bad = repoInput();
  bad.publicTools = bad.publicTools.map((tool) => (
    tool.name === "cluster_task" ? { ...tool, description: `${tool.description}\n软纪律` } : tool
  ));
  got = checkSkillHygiene(bad);
  assert.ok(codes(got).includes("TERM_SOFT_DISCIPLINE"), `窄 cluster_task description 注入禁用词应被抓；实际 ${codes(got).join(",")}`);
});

test("W79: 已修正的旧字段/旧口径回流到现行提示词面会被抓（boundary、项目卡前置、团队容量、report 角色、auditor 面）", () => {
  let bad = repoInput();
  bad.valuesRoleBlocks.projectOwner += "\n`deadlineAt` 写成 `maxWallMs`";
  let got = checkSkillHygiene(bad);
  assert.ok(codes(got).includes("STALE_BOUNDARY_MAXWALLMS"), `负责人上下文 maxWallMs 旧字段应被抓；实际 ${codes(got).join(",")}`);

  bad = repoInput();
  bad.skill += "\n简单且预计 5 分钟内能做完的活可自己直接做完";
  got = checkSkillHygiene(bad);
  assert.ok(codes(got).includes("STALE_OWNER_FIVE_MINUTE_SELF_SERVICE"), `旧 5 分钟亲办口径回流应被抓；实际 ${codes(got).join(",")}`);

  bad = repoInput();
  bad.skill = bad.skill.replace("不猜不编造", "");
  got = checkSkillHygiene(bad);
  assert.ok(codes(got).includes("SEMANTIC_PROJECT_CARD_FIRST_REPORT"), `SKILL 项目卡规则缺不猜不编造应被抓；实际 ${codes(got).join(",")}`);

  bad = repoInput();
  bad.skill = bad.skill.replace("上岗/接手或目标/范围/阶段变化时", "交接或新阶段先查项目卡");
  got = checkSkillHygiene(bad);
  assert.ok(codes(got).includes("STALE_PROJECT_CARD_PRECHECK"), `SKILL 旧项目卡前置应被抓；实际 ${codes(got).join(",")}`);
  assert.ok(codes(got).includes("SEMANTIC_PROJECT_CARD_FIRST_REPORT"), `SKILL 缺新项目卡规则应被抓；实际 ${codes(got).join(",")}`);

  bad = repoInput();
  bad.manuals.planner = bad.manuals.planner.replace(
    "团队数不超项目当前限额（默认最多 5 支 active/draining，项目可在工作台调整，retired 不占），每队 `maxWorkers` 1..64 是结构上限而非并行配额；",
    "不超过项目 5 队、每队 4 worker。",
  );
  got = checkSkillHygiene(bad);
  assert.ok(codes(got).includes("STALE_TEAM_SIZE_OLD"), `planner 旧容量口径应被抓；实际 ${codes(got).join(",")}`);

  bad = repoInput();
  bad.manuals.lead += "\nverifier/auditor 只有 `view/report`";
  got = checkSkillHygiene(bad);
  assert.ok(codes(got).includes("STALE_LEAD_AUDITOR_VIEW_ONLY"), `lead 旧 auditor 口径应被抓；实际 ${codes(got).join(",")}`);

  bad = repoInput();
  bad.publicTools = bad.publicTools.map((tool) => tool.name === "cluster_task"
    ? {
      ...tool,
      parameters: {
        ...tool.parameters,
        properties: {
          ...tool.parameters.properties,
          kind: { ...tool.parameters.properties.kind, description: "report 的团队汇报类型（常驻团队 Leader 使用；缺省 progress）" },
        },
      },
    }
    : tool);
  got = checkSkillHygiene(bad);
  assert.ok(codes(got).includes("STALE_REPORT_LEADER_ONLY"), `report 仅 Leader 旧文案应被抓；实际 ${codes(got).join(",")}`);
});

test("W79: renderManual 验收清单只渲染一次，正文完整回读（保留结构化 checklist 兼容）", () => {
  const store = new ManualStore({ dirs: [{ path: MANUAL_DIR, origin: "builtin" }] }).init();
  assert.deepEqual(store.errors, []);
  for (const manual of store.list()) {
    const rendered = renderManual(manual);
    assert.ok(rendered.includes(manual.body), `${manual.id} 渲染应完整包含正文`);
    assert.ok(rendered.startsWith("## 角色手册\n"), `${manual.id} 渲染头只留人类可读标题`);
    assert.ok(!rendered.split("\n")[0].includes(manual.id), `${manual.id} 渲染头不得回显内部 id`);
    const headings = rendered.split("## 验收清单").length - 1;
    const bodyHeadings = manual.body.split("## 验收清单").length - 1;
    assert.equal(headings, bodyHeadings, `${manual.id} 不应在正文之后重复追加验收清单`);
    assert.ok(!rendered.includes("本手册的验收清单（验收时逐条核对）："), `${manual.id} 残留重复清单提示`);
  }
  // 兼容：只有结构化 checklist、正文无该小节的手册，仍补充一次清单。
  const compat = renderManual({ id: "legacy", version: "1", body: "正文", checklist: ["一条"] });
  assert.match(compat, /## 验收清单|本手册的验收清单（验收时逐条核对）：/);
  assert.equal(compat.split("- 一条").length - 1, 1);

  // 自定义标题（含「验收清单」）与 extractChecklist 同判定：已被抽出的小节绝不追加第二份。
  const customParsed = parseManual("<!-- manual: id=custom role=executor version=1 -->\n# 自定义\n\n## 关键验收清单\n- 自定义核对项\n");
  assert.equal(customParsed.ok, true, JSON.stringify(customParsed.errors));
  assert.deepEqual(customParsed.manual.checklist, ["自定义核对项"]);
  const customRendered = renderManual(customParsed.manual);
  assert.ok(!customRendered.includes("本手册的验收清单（验收时逐条核对）："), "自定义验收清单标题不应再追加重复清单");
  assert.equal(customRendered.split("- 自定义核对项").length - 1, 1);

  // 空清单小节（标题在、无条目）也不追加第二份清单。
  const emptyParsed = parseManual("<!-- manual: id=empty role=executor version=1 -->\n# 空清单\n\n## 验收清单\n");
  assert.equal(emptyParsed.ok, true, JSON.stringify(emptyParsed.errors));
  assert.deepEqual(emptyParsed.manual.checklist, []);
  const emptyRendered = renderManual(emptyParsed.manual);
  assert.ok(!emptyRendered.includes("本手册的验收清单（验收时逐条核对）："), "空验收清单小节不应触发追加");
  assert.equal(emptyRendered.split("## 验收清单").length - 1, 1);
});

test("W79: N-P2 语义回归注入可被卫生体检抓到（角色范围、complete 证据、planner 输入、plan 等待、teamId 可见范围）", () => {
  let bad = repoInput();
  bad.skill += "\nreport 需要 kind/text（常驻 Leader）或 metric{key,label,value}（项目负责人提交的项目指标）。\n";
  let result = checkSkillHygiene(bad);
  assert.ok(codes(result).includes("STALE_REPORT_LEADER_ONLY"), `应抓到旧角色口径：${codes(result).join(",")}`);

  bad = repoInput();
  bad.skill += "\n规划接口不可用时等引擎接通规划交付后再调用 plan。\n";
  result = checkSkillHygiene(bad);
  assert.ok(codes(result).includes("STALE_PLAN_WAITING"), `应抓到等待未来接通：${codes(result).join(",")}`);

  bad = repoInput();
  bad.manuals.lead = bad.manuals.lead.replace(
    "`complete` 必须带 claimId 与 `delivered|blocked|released`：`delivered` 必带至少一条可回读 evidence；`blocked` 必带非空 summary 写原因与断点；`released` 说明原因。",
    "`complete` 必须带 claimId、`delivered|blocked|released` 与证据；",
  );
  result = checkSkillHygiene(bad);
  assert.ok(codes(result).includes("STALE_COMPLETE_EVIDENCE_ALWAYS"), `应抓到 complete 证据误写：${codes(result).join(",")}`);

  bad = repoInput();
  bad.manuals.planner = bad.manuals.planner.replace(
    "- northStars、关键指标和漏斗：只从本次交办输入取；未提供向项目负责人要，不猜、不读项目卡。",
    "- 人类真正关心的 northStar、关键指标和漏斗。",
  );
  result = checkSkillHygiene(bad);
  assert.ok(codes(result).includes("STALE_PLANNER_NORTHSTAR_READ"), `应抓到 planner 无条件读项目卡：${codes(result).join(",")}`);

  bad = repoInput();
  bad.tools.find((tool) => tool.name === "cluster_task").parameters.properties.teamId.description = "可选：按团队过滤 view 拉取的团队汇报（report 不接受 teamId）";
  result = checkSkillHygiene(bad);
  assert.ok(codes(result).includes("SEMANTIC_TEAM_REPORT_SPONSOR_SCOPE"), `应抓到 teamId 未写 sponsor 范围：${codes(result).join(",")}`);
});

test("W79: 两个 skill 拆分后的卫生锚点：缺 prompt-craft、双权威、缺共享盲测节都必须抓", () => {
  let bad = repoInput();
  delete bad.promptCraftSkill;
  assert.ok(codes(checkSkillHygiene(bad)).includes("COVERAGE_PROMPT_CRAFT_SKILL_MISSING"));

  bad = repoInput();
  bad.referenceFiles["skill-steward.md"] = "旧位置残留";
  assert.ok(codes(checkSkillHygiene(bad)).includes("AGENT_CLUSTER_MOVED_REFERENCE"));

  bad = repoInput();
  bad.skill = bad.skill.replace(/[^\n]*prompt-craft[^\n]*\n/, "");
  assert.ok(codes(checkSkillHygiene(bad)).includes("SEMANTIC_AGENT_CLUSTER_PROMPT_CRAFT_POINTER"));

  bad = repoInput();
  delete bad.promptCraftReferences["project-skill-authoring.md"];
  assert.ok(codes(checkSkillHygiene(bad)).includes("SEMANTIC_PROMPT_CRAFT_REFERENCE_MISSING"));

  bad = repoInput();
  bad.promptCraftReferences["prompt-hygiene-and-bench.md"] = bad.promptCraftReferences["prompt-hygiene-and-bench.md"]
    .replace("## 6. 盲测方法（共享）", "## 6. 盲测");
  const got = checkSkillHygiene(bad);
  assert.ok(codes(got).includes("SEMANTIC_PROMPT_CRAFT_SHARED_BENCH"), `应抓到共享盲测节缺失：${codes(got).join(",")}`);
});
