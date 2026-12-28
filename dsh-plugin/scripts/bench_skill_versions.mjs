#!/usr/bin/env node
// SKILL 版本 bench：硬门（卫生体检+必需不变量+预算）+ 精简度(70) + 可选关键信息覆盖(30)。
// 用法：node scripts/bench_skill_versions.mjs v1.md v2.md v3.md ...   （缺省评当前 SKILL）
import { readFileSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { checkSkillHygiene, loadRepoHygieneInput } from "./check_skill_hygiene.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const BYTE_HARD_LIMIT = 8700;
const HARD = [
  ["标题", /^# 集群治理 · 项目负责人手册$/m],
  ["派单速查", /## 派单速查/],
  ["规则引用", /派单任务书写规则要点/],
  ["规则合并不追加", /规则合并不追加/],
  ["并发上限 10", /subagent 总并发上限 10/],
  ["workerLimit 建议 1～2", /workerLimit 建议 1～2/],
  ["reference 指针", /reference\/mapreduce\.md/],
  ["完成收口文案", /cluster_task action=report kind=completed 收口（带 text\/evidence）/],
  ["无 team_report", /^(?![\s\S]*cluster_team_report)[\s\S]*$/],
];
const OPTIONAL = [
  ["model_default", /deepseek-official\/deepseek-v4\.1-flash/],
  ["cross_workspace_temp", /跨区临时会话/],
  ["auto_claim", /自动认领/],
  ["view_stop_details", /`stop` 传/],
  ["team_list_status", /查 retired|status` 或 `teamId`/],
  ["schedule_edit", /schedule_edit/],
  ["interrupt_agent", /interrupt_agent/],
  ["subagent_fork", /subagent_fork/],
  ["plugin_manager_target", /target="include:dsh-agent-cluster"/],
  ["budget_maxTokens", /maxTokens/],
  ["teamId_boundary", /teamId[\s\S]{0,260}workerLimit/],
  ["gates_values", /high_risk[\s\S]{0,40}project_final/],
  ["schedule_timing_example", /every_seconds|timing/],
];

export function benchSkillVersions(files) {
  const inputBase = loadRepoHygieneInput(ROOT);
  const rows = files.map((file) => {
    const text = readFileSync(file, "utf8");
    const bytes = Buffer.byteLength(text, "utf8");
    const input = { ...inputBase, skill: text };
    const hygiene = checkSkillHygiene(input);
    const hardFailures = [];
    for (const [name, re] of HARD) if (!re.test(text)) hardFailures.push(`硬门缺：${name}`);
    if (bytes > BYTE_HARD_LIMIT) hardFailures.push(`字节 ${bytes} > ${BYTE_HARD_LIMIT}`);
    for (const [name, re] of OPTIONAL) if (!re.test(text)) hardFailures.push(`可选缺：${name}`);
    const hygieneHardFailures = hygiene.findings.filter((f) => f.severity === "P0" || f.severity === "P1");
    const hardOk = hardFailures.filter((x) => x.startsWith("硬门") || x.startsWith("字节")).length === 0
      && hygieneHardFailures.length === 0;
    const optionalPresent = OPTIONAL.filter(([, re]) => re.test(text)).length;
    const optionalRatio = optionalPresent / OPTIONAL.length;
    const compactRatio = Math.max(0, Math.min(1, (BYTE_HARD_LIMIT - bytes) / (BYTE_HARD_LIMIT - 6000)));
    const score = hardOk ? Math.round(70 * compactRatio + 30 * optionalRatio) : 0;
    return {
      file, bytes, hygieneOk: hygiene.ok, hardOk,
      hygieneFindings: hygiene.findings.map((f) => `${f.severity}:${f.code}`),
      hardFailures, optionalPresent, optionalTotal: OPTIONAL.length,
      missingOptional: OPTIONAL.filter(([, re]) => !re.test(text)).map(([n]) => n),
      compactRatio: Number(compactRatio.toFixed(3)), score,
    };
  });
  const ranked = [...rows].sort((a, b) => b.score - a.score || a.bytes - b.bytes);
  const recommended = ranked.find((r) => r.hardOk) || null;
  return { rows, ranked, recommended };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2);
  const files = args.length ? args : [path.join(ROOT, "skill/agent-cluster/SKILL.md")];
  const result = benchSkillVersions(files);
  const base = result.rows[0];
  console.log(`Skill version bench (${result.rows.length} versions)`);
  for (const r of result.rows) {
    const red = base && base.bytes ? ` (−${Math.max(0, ((base.bytes - r.bytes) / base.bytes * 100)).toFixed(1)}%)` : "";
    console.log(`${r.hardOk ? "✓" : "✗"} ${path.basename(r.file)}: ${r.bytes}B${red} hygiene=${r.hygieneOk ? "OK" : "FAIL"} score=${r.score} optional=${r.optionalPresent}/${r.optionalTotal}${r.missingOptional.length ? " missing=" + r.missingOptional.join(",") : ""}`);
    for (const f of r.hardFailures) if (f.startsWith("硬门") || f.startsWith("字节")) console.log(`   ! ${f}`);
    if (!r.hygieneOk) console.log(`   ! hygiene: ${r.hygieneFindings.join(",")}`);
  }
  if (result.recommended) console.log(`recommended: ${path.basename(result.recommended.file)} (${result.recommended.bytes}B, score=${result.recommended.score})`);
  process.exit(result.recommended ? 0 : 1);
}
