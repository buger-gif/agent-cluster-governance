/**
 * spec0046-hygiene-regression.test.js — Spec 0046 提示词卫生门禁与角色手册正向回归。
 *
 * 覆盖：真实仓库门禁 exit 0；门禁对 SEMANTIC_PLAN_START 关键规则的真篡改仍能变红；
 * MANUAL_ROLES 含 values 且 values.md 可被 ManualStore 正常加载；lead.md 不再要求手抄价值观/短训节奏。
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { checkSkillHygiene, loadRepoHygieneInput } from "../scripts/check_skill_hygiene.js";
import { MANUAL_ROLES, ManualStore } from "../lib/manuals.js";

const PLUGIN_ROOT = fileURLToPath(new URL("../", import.meta.url));
const SCRIPT = fileURLToPath(new URL("../scripts/check_skill_hygiene.js", import.meta.url));
const MANUAL_DIR = fileURLToPath(new URL("../skill/manuals/", import.meta.url));

test("Spec 0046: 干净仓库运行卫生门禁 exit 0，告警不是 advisory", () => {
  const out = execFileSync(process.execPath, [SCRIPT], {
    cwd: PLUGIN_ROOT,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
  assert.match(out.trim(), /^skill hygiene ok:/);
  const result = checkSkillHygiene(loadRepoHygieneInput(PLUGIN_ROOT));
  assert.equal(result.ok, true, JSON.stringify(result.findings));
  assert.deepEqual(result.findings, []);
});

test("Spec 0046: 破坏 SEMANTIC_PLAN_START 对应现行规则，门禁在内存副本上仍真实变红", () => {
  const clean = loadRepoHygieneInput(PLUGIN_ROOT);
  const anchor = "复核后启用";
  assert.ok(clean.skill.includes(anchor), "锚点必须指向当前 SKILL 真实存在的现行规则");
  const bad = loadRepoHygieneInput(PLUGIN_ROOT);
  bad.skill = bad.skill.split(anchor).join("无需复核直接启用规划");
  assert.notEqual(bad.skill, clean.skill, "篡改必须真实生效，不能空跑");
  const result = checkSkillHygiene(bad);
  assert.equal(result.ok, false, "篡改后门禁必须失败");
  assert.ok(result.findings.some((finding) => finding.code === "SEMANTIC_PLAN_START"), JSON.stringify(result.findings));

  // 角色 values 上下文块进入扫描：注入噪声/超长也必须被抓，缺覆盖输入要阻断。
  const noisy = loadRepoHygieneInput(PLUGIN_ROOT);
  noisy.valuesRoleBlocks.projectOwner += "\n软纪律";
  const noisyResult = checkSkillHygiene(noisy);
  assert.equal(noisyResult.ok, false);
  assert.ok(noisyResult.findings.some((finding) => finding.code === "TERM_SOFT_DISCIPLINE"), JSON.stringify(noisyResult.findings));
  const missing = loadRepoHygieneInput(PLUGIN_ROOT);
  delete missing.valuesRoleBlocks;
  const missingResult = checkSkillHygiene(missing);
  assert.equal(missingResult.ok, false);
  assert.ok(missingResult.findings.some((finding) => finding.code === "COVERAGE_VALUES_ROLE_CONTEXTS_MISSING"));
});

test("Spec 0046: MANUAL_ROLES 含 values，values.md 可被 ManualStore 正常加载", () => {
  assert.equal(MANUAL_ROLES.includes("values"), true);
  const store = new ManualStore({ dirs: [{ path: MANUAL_DIR, origin: "builtin" }] }).init();
  assert.deepEqual(store.errors, []);
  const manual = store.get("values");
  assert.ok(manual, "内置清单缺少 values.md");
  assert.equal(manual.id, "values");
  assert.equal(manual.role, "values");
  assert.equal(manual.origin, "builtin");
  assert.match(manual.hash, /^[a-f0-9]{64}$/);
  assert.ok(store.list("values").some((item) => item.id === "values"));
});

test("Spec 0046: lead.md 不含旧「手抄价值观 / 5–10 分钟短训 / 培训节奏」要求", () => {
  const lead = readFileSync(new URL("../skill/manuals/lead.md", import.meta.url), "utf8");
  for (const stale of [/手抄价值观/, /5–10 分钟/, /带人短训/, /把培训变成节奏/, /原样转达/]) {
    assert.doesNotMatch(lead, stale, `lead.md 仍含旧培训/转达要求：${stale}`);
  }
  for (const current of [/prompt\.context/, /按角色[^\n]*注入 core 短句/, /常驻红线以两行短块/, /不转抄价值观或红线原文/]) {
    assert.match(lead, current, `lead.md 缺少现行价值观注入口径：${current}`);
  }
});
