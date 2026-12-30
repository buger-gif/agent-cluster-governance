/**
 * manuals-lead.test.js — 常驻团队 Leader 角色手册注册、内置清单与现行边界。
 *
 * 覆盖：MANUAL_ROLES/ROLE_FOR_KIND 注册 lead/planner；lead.md 可解析并随内置清单下发；
 * 固定 Leader 的本人 claim 动作、原生 subagent 转达、成员不能再派、独立复核与验证口径；
 * 用户可保存自定义 lead 手册。
 */
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import {
  MANUAL_ROLES,
  ROLE_FOR_KIND,
  ManualStore,
  manualRoleForKind,
  renderManual,
} from "../lib/manuals.js";

const BUNDLED = fileURLToPath(new URL("../skill/manuals", import.meta.url));

function bundledStore(extraDir) {
  const dirs = [{ path: BUNDLED, origin: "builtin" }];
  if (extraDir) dirs.push({ path: extraDir, origin: "user" });
  return new ManualStore({ dirs }).init();
}

test("manuals W68: MANUAL_ROLES 注册 lead，kind/role 映射不破坏既有角色", () => {
  assert.deepEqual(MANUAL_ROLES, ["executor", "verifier", "integrator", "cell-leader", "lead", "auditor", "planner", "supervisor", "values"]);
  assert.equal(ROLE_FOR_KIND.lead, "lead");
  assert.equal(manualRoleForKind("lead"), "lead");
  assert.equal(manualRoleForKind("unit"), "executor");
  assert.equal(manualRoleForKind("verify"), "verifier");
  assert.equal(manualRoleForKind("integrate"), "integrator");
  assert.equal(manualRoleForKind("cell"), "cell-leader");
  assert.equal(manualRoleForKind("audit"), "auditor");
  assert.equal(manualRoleForKind("unknown-kind"), "executor");
});

test("manuals W68: lead.md 是内置手册，清单/解析/hash 齐全", () => {
  assert.ok(existsSync(join(BUNDLED, "lead.md")), "缺少内置 skill/manuals/lead.md");
  const store = bundledStore();
  assert.deepEqual(store.errors, []);
  const byId = new Map(store.list().map((item) => [item.id, item]));
  for (const id of ["executor", "verifier", "integrator", "cell-leader", "auditor", "lead"]) {
    const manual = byId.get(id);
    assert.ok(manual, `内置清单缺少 ${id}`);
    assert.equal(manual.origin, "builtin");
    assert.equal(manual.role, id);
    assert.equal(manual.version, id === "lead" ? "11" : id === "cell-leader" ? "2" : id === "executor" ? "2" : "1");
    assert.match(manual.hash, /^[a-f0-9]{64}$/);
    assert.ok(manual.checklist.length >= 2, `${id} 验收清单应保持`);
    assert.ok(renderManual(manual).includes("## 验收清单"), `${id} 渲染应包含验收清单`);
  }
  const lead = store.get("lead");
  assert.ok(lead.id === "lead" && lead.role === "lead");
  assert.equal(lead.version, "11");
  assert.equal(lead.origin, "builtin");
  assert.ok(lead.checklist.length >= 3, "lead 手册应保留至少 3 条验收清单");
});

test("manuals W74/W76: values.md 是 values 角色内置手册，含六条卡/自检/经营审查，且不新增硬验收清单", () => {
  assert.ok(existsSync(join(BUNDLED, "values.md")), "缺少内置 skill/manuals/values.md");
  const store = bundledStore();
  assert.deepEqual(store.errors, []);
  const manual = store.get("values");
  assert.ok(manual, "内置清单缺少 values");
  assert.equal(manual.origin, "builtin");
  assert.equal(manual.role, "values");
  assert.equal(manual.version, "10");
  assert.match(manual.hash, /^[a-f0-9]{64}$/);
  assert.deepEqual(manual.checklist, [], "values 是软纪律，不新增验收清单硬核对项");
  assert.ok(store.list("values").some((item) => item.id === "values"), "values 角色应自动发现 values");
  const text = renderManual(manual);
  assert.ok(text.startsWith("## 角色手册\n"));
  assert.ok(!text.includes("角色手册（"), "渲染头不得暴露内部手册 id 与版本");
  for (const pattern of [/六条统一版/, /行为纪律（必须遵守；非工具自动硬闸门）/, /实事求是——有据才说，错了就改/, /第一性原理——从目标和约束推导，不照抄惯例/, /向前一步·当责授权——授权内主动补位，授权后不甩责；报告带证据、下一步、负责人与 ETA/, /诚信守界——红线不交易，签字不代劳/, /勤俭可持续——最小够用，用完即清/, /复盘进化——把教训变成机制/, /一页 6 条卡/, /自检 6 问/, /经营审查四问/, /每可验收结果真实成本/, /单任务方法/, /同口径前后对比或证据/, /没有证据的「继续观察」不算完成/, /completed 只是执行结束/, /delivered 只待独立复核/, /verified 须独立复核通过/, /accepted 只由真人/, /prompt\.context/ , /不渲完整解释/, /派工文本不手抄价值观/, /core 短句/]) {
    assert.match(text, pattern, `values 手册缺少：${pattern}`);
  }
  assert.doesNotMatch(text, /## 验收清单/);
  // values 独立成 role=values，不再随 lead 角色自动下发。
  assert.equal(store.list("lead").length, 1, "lead 角色只下发 lead 一本");
  assert.ok(!store.list("lead").some((item) => item.id === "values"), "values 不再挂在 lead 角色下");
  assert.ok(!text.includes("5–10 分钟带人培训"), "values 手册不再要求对 agent 做带人培训节奏");
  assert.ok(!text.includes("原样转达"), "values 手册不再要求手抄/转达");
});

test("manuals W68/0045: lead 手册明确固定 Leader 的本人动作、成员边界与自动独立复核", () => {
  const store = bundledStore();
  const text = renderManual(store.get("lead"));
  assert.ok(text.startsWith("## 角色手册\n"));
  assert.ok(!text.includes("角色手册（"), "渲染头不得暴露内部手册 id 与版本");
  const expected = [
    ["固定 Leader 身份", /你是项目中的常驻团队固定 Leader/],
    ["本人 claim 可用动作", /可用 `cluster_task` 的 `list`、`view`、`next`、`complete`、`report`、`stop`/],
    ["不能 start/plan/管理团队", /不能 `start`、不能 `plan`、不能管理团队/],
    ["原生 subagent 组织成员", /可用原生 `subagent` 派一次性成员/],
    ["send_message 催办纠偏", /用 `send_message` 给本队成员催办纠偏/],
    ["成员不能再派/调治理工具", /成员看不到上级对话，也不能再分派或调用治理\/团队工具/],
    ["成员最终回复自动回传", /成员最终回复自动回传给你/],
    ["价值观走 prompt.context 不转抄", /按角色由插件经 `prompt\.context` 注入 core 短句[^\n]*不转抄价值观/],
    ["不自动催办", /不会自动催办/],
    ["状态口径 verified/accepted", /verified 须独立复核通过；accepted 只由真人最终或明确关口接受/],
    ["delivered 只待独立复核", /`delivered` 只是待独立复核，不是 accepted/],
    ["不代签 verified/accepted", /只交证据并说明验证范围，不自报 verified\/accepted/],
    ["被拒按点修复", /被拒后按拒绝点逐条修复再交/],
    ["停手写清四件断点", /停手写清断点：残留、下一动作、负责人、恢复条件/],
    ["验收清单", /## 验收清单/],
  ];
  for (const [label, pattern] of expected) assert.match(text, pattern, `lead 手册缺少约束：${label}`);
  assert.doesNotMatch(text, /受管一阶|≤`teamSize`|自动关闭团队并保留成员摘要|带围栏的拒绝原因/, "旧受管团队/自动回收口径不得回灌");
  assert.doesNotMatch(text, /原样带上「共同行为准则|每个成员 prompt 必须原样|5–10 分钟|带人短训/, "lead 手册不再要求成员手抄价值观基线或做短训");
});

test("manuals W68: 用户可保存 role=lead 的自定义手册热加（不影响内置）", () => {
  const dir = mkdtempSync(join(tmpdir(), "ac-manuals-lead-"));
  try {
    const store = bundledStore(dir);
    const saved = store.save({
      id: "custom-lead",
      role: "lead",
      version: "2",
      body: "# 本地 lead 补充\n\n## 验收清单\n- 按本地模板交付证据\n",
    });
    assert.equal(saved.ok, true, String(saved.errors));
    assert.equal(saved.manual.role, "lead");
    assert.equal(saved.manual.version, "2");
    assert.equal(saved.manual.origin, "user");
    assert.match(saved.manual.hash, /^[a-f0-9]{64}$/);
    assert.deepEqual(saved.manual.checklist, ["按本地模板交付证据"]);
    assert.equal(store.get("lead").origin, "builtin", "自定义 lead 手册不改内置 lead.md");
    assert.equal(store.list("lead").length, 2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("manuals W68/W71/0041: SKILL 只留预算/证据/验收口径，旧修复轮与成本明细表退出默认", () => {
  const skill = readFileSync(new URL("../skill/agent-cluster/SKILL.md", import.meta.url), "utf8");
  assert.equal(/^# 集群治理 · 项目负责人手册（agent-cluster v\d+）$/m.test(skill), false, "现行 SKILL 不展示版本号");
  for (const pattern of [
    /预算与时限是边界/,
    /`boundary\.maxTokens` 软上限只告警/,
    /硬墙或显式\s*`?stop`?\s*后不再派发/,
    /仅在这些理由停手/,
    /证据先行/,
    /独立复核由插件自动产生/,
    /没有独立复核回执与可回读证据，不得称已验收或已交付/,
    /未验证只能标「未验证」，不算通过/,
    /停手写清断点/,
  ]) assert.match(skill, pattern, `默认 SKILL 缺 0041 预算/证据口径：${pattern}`);
  assert.ok(!skill.includes("### 5.7"), "旧成本/修复轮明细小节退出默认一页卡");
  assert.equal(/fixRoundSummary|maxFixRounds|fixRounds|usedRounds|tokens\{input,output\}|blocked\(verification_rejected\)/.test(skill), false, "默认 SKILL 不再教旧修复轮字段");
});
