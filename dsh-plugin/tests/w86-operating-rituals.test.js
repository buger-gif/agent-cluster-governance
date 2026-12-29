/**
 * w86-operating-rituals.test.js — W86 经营仪式最小回归：
 *  - SKILL v22 五段式经营报告 / 首小时六槽对账 / 口径与固化候选，仅等量替换、不涨预算；
 *  - cluster_projectOwner_ensure 成功回执新增只读 operatingChecklist（created/duplicate 都有）；
 *  - project-owner-handover runbook 存在且 ≤70 行；体检绿；无新工具/定时器。
 */
import assert from "node:assert/strict";
import test from "node:test";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { createPublicTools, PUBLIC_TOOL_NAMES } from "../lib/public-surface.js";
import { RUNTIME_CAPABILITIES, SKILL_VERSION, parseSkillVersion } from "../lib/runtime-info.js";

const PLUGIN_ROOT = fileURLToPath(new URL("..", import.meta.url));
const REPO_ROOT = fileURLToPath(new URL("../..", import.meta.url));
const SKILL = readFileSync(new URL("../skill/agent-cluster/SKILL.md", import.meta.url), "utf8");
const RUNBOOK = readFileSync(new URL("../../docs/implementation/runbooks/project-owner-handover.md", import.meta.url), "utf8");
const EXEC = { agent: { id: "sess-agent", name: "lead", cwd: "/tmp/agent-ws" } };

test("W86/0041: 默认 SKILL 只留一页任务卡，提示词无噪声、体检绿且体量紧预算；旧经营仪式长课退出默认", () => {
  assert.equal(SKILL_VERSION, "39");
  assert.equal(RUNTIME_CAPABILITIES.skillVersion, "39");
  assert.equal(parseSkillVersion(SKILL), null);
  assert.match(SKILL, /^# 集群治理 · 项目负责人手册$/m);
  for (const re of [/唯一入口：`cluster_task`/, /`single` 单件/, /`batch` 批次/, /`watch` 值守/, /`auto`（默认）/, /带 `gates` 才等真人关口（`gated`）/, /执行实体只有 `session` 和 `subagent`/, /owner 是角色[^\n]*不是某个 session/, /独立复核由插件自动产生/, /证据先行/, /默认只读[^\n]*`writeScope` 未给就不能写/, /真人授权、禁自签/, /停手写清断点/, /报错看回执 `code`[^\n]*`field=…`[^\n]*「下一步」[^\n]*改一次再试/, /不灌进本手册或工具 description/]) {
    assert.match(SKILL, re, `默认 SKILL 任务卡缺 0041 不变量：${re}`);
  }
  for (const old of ["对用户/阶段/收口经营汇报默认", "上岗 15 分钟内六槽对账", "【项目负责人名册身份管理】", "project-owner-handover.md", "同型重复≥2次或明确纠正→入固化候选"]) {
    assert.ok(!SKILL.includes(old), `旧经营仪式长课退出默认提示词：${old}`);
  }
  const bytes = Buffer.byteLength(SKILL, "utf8");
  assert.ok(bytes <= 9000, `SKILL ${bytes} bytes 超 9000 紧预算`);
  assert.ok(bytes <= 8700, `SKILL ${bytes} bytes 未留出 w81 断言的 300 bytes 余量`);
  const out = execFileSync(process.execPath, ["scripts/check_skill_hygiene.js"], { cwd: PLUGIN_ROOT, encoding: "utf8" });
  assert.match(out.trim(), /^skill hygiene ok: skill v39, manuals .*SKILL \d+\/9000 bytes, baseline \d+\/900 chars$/m);
});

test("W86: project-owner-handover runbook ≤70 行，含六槽/五段式/默认路由/固化候选四列/三段自检", () => {
  const lines = RUNBOOK.split("\n").filter((line, i, all) => !(i === all.length - 1 && line === ""));
  assert.ok(lines.length <= 70, `runbook ${lines.length} 行超 70`);
  for (const re of [/上岗 15 分钟六槽对账/, /身份/, /冻结口径/, /授权与停工边界/, /owner 通讯录/, /top3 风险\/逾期/, /下次节拍/, /经营五段式报告/, /动作量/, /执行阻断单列/, /默认路由/, /固化候选四列/, /开工 \/ 长跑 \/ 收口自检/, /不是.*自动扩权、硬闸门/, /留档并标「已交接\/被取代」，不删/, /【项目负责人名册身份管理】/, /未核\/未知 \+ 原因 \+ 预计补齐/, /未发，或把未知写成已核 = 交接未完成/, /短问\/前句先回一句/]) {
    assert.match(RUNBOOK, re);
  }
});

test("W86/0044: 旧 cluster_projectOwner_ensure 运营清单不再暴露；公开面只保留当前五工具且不新增定时器", () => {
  const tools = createPublicTools({ engine: {}, stateDir: null });
  assert.deepEqual(tools.map((tool) => tool.name), [...PUBLIC_TOOL_NAMES]);
  assert.deepEqual(tools.map((tool) => tool.name), ["cluster_task", "cluster_team", "cluster_user_action", "cluster_peers", "cluster_peer_send"]);
  assert.equal(tools.some((tool) => tool.name === "cluster_projectOwner_ensure"), false, "已退场的旧工具不得回到默认面");
  assert.equal(tools.some((tool) => tool.name.startsWith("schedule_")), false, "不新增定时器工具");
  const visible = JSON.stringify(tools.map((tool) => ({ description: tool.description, parameters: tool.parameters })));
  assert.doesNotMatch(visible, /经营清单（只读）|firstHourBrief|五段式报告/, "旧经营仪式长课不得回灌公开工具说明");
  // 正常入口仍是项目负责人用五工具推进有界交付（非仅做工具清单断言）。
  const task = tools.find((tool) => tool.name === "cluster_task");
  assert.ok(task.parameters.properties.goal && task.parameters.properties.doneWhen && task.parameters.properties.boundary);
  assert.ok(PUBLIC_TOOL_NAMES.includes("cluster_team") && PUBLIC_TOOL_NAMES.includes("cluster_peers"));
});
