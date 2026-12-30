/**
 * w78-skill-repair.test.js — W78 收敛修复回归：
 *  - 定时任务正确口径（见 w77-timer-closure.test.js）之外，钉全员共同行为准则基线注入；
 *  - 六类节点（executor/verifier/integrator/auditor/cell-leader/lead）都收到基线；
 *  - 常驻红线与价值观由角色 prompt.context 注入；lead 手册不要求成员手抄；
 *  - 自验口径不再漂移为「自验通过」。
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { valuesCoreBlock, VALUES_CORE_ITEMS, VALUES_CORE_VERSION } from "../lib/values-core.js";
import { standingRulesBlock, STANDING_RULE_TEXT } from "../lib/standing-rules.js";
import { buildPlan, nodePrompt } from "../lib/planner.js";
import { profileModel } from "../lib/catalog.js";

const SKILL = readFileSync(new URL("../skill/agent-cluster/SKILL.md", import.meta.url), "utf8");
const VALUES = readFileSync(new URL("../skill/manuals/values.md", import.meta.url), "utf8");
const LEAD = readFileSync(new URL("../skill/manuals/lead.md", import.meta.url), "utf8");
const VALUES_CORE_SRC = readFileSync(new URL("../lib/values-core.js", import.meta.url), "utf8");

const SIX = ["实事求是", "第一性原理", "向前一步·当责授权", "诚信守界", "勤俭可持续", "复盘进化"];

test("W78: values-core 是零依赖的六条精简基线（仅 node 内置/无 import、无 env、几百字）", () => {
  assert.equal(VALUES_CORE_VERSION, "6");
  assert.equal(VALUES_CORE_ITEMS.length, 6);
  assert.deepEqual(VALUES_CORE_ITEMS.map((item) => item.name), SIX);
  assert.equal(VALUES_CORE_ITEMS.find((item) => item.id === "ownership").core, "授权内主动补位，授权后不甩责；报告带证据、下一步、负责人与 ETA");
  const block = valuesCoreBlock();
  for (const name of SIX) assert.ok(block.includes(name), `基线缺「${name}」`);
  assert.ok(block.startsWith("【共同行为准则 · 全员基线】"));
  assert.ok(block.length <= 900, `基线应精简（当前 ${block.length} 字符）`);
  assert.ok(!/^import\s/m.test(VALUES_CORE_SRC), "values-core 必须零依赖（不得 import 其他模块）");
  assert.ok(!/process\.env/.test(VALUES_CORE_SRC), "不得新增 env 开关");
  assert.ok(!/ctx\.tools\.register|schedule_|createClusterTools/.test(VALUES_CORE_SRC), "不得新增工具/调度器");
});

test("W78/0046: nodePrompt 对 executor/verifier/integrator/auditor/cell-leader/lead 不再拼红线/长基线，保留任务与统一契约", () => {
  const campaign = { id: "c-w78", objective: "验证全员基线", constraints: [{ source: "human", text: "软约束X" }], nodes: [] };
  const cases = [
    { id: "u1", kind: "unit", title: "executor", taskText: "做A", writeScope: "src/out" },
    { id: "u-lead", kind: "unit", title: "lead", teamRole: "lead", teamSize: 2, taskText: "带人" },
    { id: "v1", kind: "verify", title: "verifier", verifies: ["u1"] },
    { id: "i1", kind: "integrate", title: "integrator" },
    { id: "a1", kind: "audit", title: "auditor" },
    { id: "c1", kind: "cell", title: "cell-leader", verifies: ["u1"] },
  ];
  const standing = standingRulesBlock();
  const core = valuesCoreBlock();
  for (const node of cases) {
    const prompt = nodePrompt({ campaign, node, deps: [] });
    assert.equal(prompt.startsWith(`${standing}\n\n`), false, `${node.title} 不再把红线块拼进 nodePrompt`);
    assert.equal(prompt.includes(STANDING_RULE_TEXT), false, `${node.title} 不再拼红线原文`);
    assert.equal(prompt.includes(core), false, `${node.title} 不再拼共同行为准则长基线`);
    assert.equal(prompt.includes("【共同行为准则 · 全员基线】"), false, `${node.title} 不应出现长基线标题`);
    assert.equal(prompt.includes("【行为准则】"), false, `${node.title} 价值观不写进节点正文`);
    const taskAt = prompt.indexOf(`阶段任务：${node.title}`);
    const constraintAt = prompt.indexOf("软约束X");
    assert.ok(taskAt >= 0 && constraintAt > taskAt, `${node.title} 任务在软约束之前`);
    if (node.writeScope) assert.match(prompt, /写入范围（只许改这里）：src\/out/);
    assert.match(prompt, /```json/);
    assert.match(prompt, /"status":"completed/);
  }
  // 受管 lead 的成员价值观由成员自身 prompt.context 注入，派工 prompt 不再要求手抄基线/红线。
  const leadNode = cases[1];
  const leadPrompt = nodePrompt({ campaign, node: leadNode, deps: [] });
  assert.match(leadPrompt, /你是本单元的受管 lead/);
  assert.match(leadPrompt, /成员 prompt 只写子任务与输入指针/);
  assert.doesNotMatch(leadPrompt, /原样放进每个成员的 prompt|原样传达给每个子代理|共同行为准则 · 全员基线/);
});

test("W78/0046: buildPlan 生成的全部节点 prompt 不含红线/长基线，不改变既有 workspace/约束", () => {
  const catalog = [
    profileModel({ provider: "moonshot", model: "kimi-k3", name: "k3", info: { context: { contextWindow: 256000 }, inputModalities: ["text"] }, override: { tier: 3, costTier: 1, latencyTier: 3 } }),
    profileModel({ provider: "deepseek-official", model: "deepseek-v4.1-flash", name: "flash", info: { context: { contextWindow: 256000 }, inputModalities: ["text"] }, override: { tier: 2, costTier: 2, latencyTier: 2 } }),
    profileModel({ provider: "minimax", model: "minimax-m4", name: "m4", info: { context: { contextWindow: 256000 }, inputModalities: ["text"] }, override: { tier: 2, costTier: 2, latencyTier: 2 } }),
  ];
  const units = [{ title: "A", prompt: "a" }, { title: "B", prompt: "b" }];
  const req = {
    objective: "W78 基线全节点",
    workspace: { path: "/tmp/w78-workspace", title: "w78", sessionId: "sess-w78" },
    owner: { sessionId: "sess-w78", name: "lead" },
    singleInterface: { sessionId: "sess-w78" },
    stage: "S1",
    taskSpec: { uncertainty: "low", coupling: "independent", writeMode: "readOnly", risk: "r1", oracle: "machine", duration: "oneShot", shape: "homogeneous" },
    capacity: { execute: 4, integrate: 4, verify: 4, tool: 4 },
    policy: { maxParallel: 4, canary: true },
    plan: { units, verify: true, integrate: { prompt: "整合" }, defaultsVersion: "2026-12-18.1" },
  };
  const built = buildPlan(req, units, catalog);
  assert.equal(built.ok, true, JSON.stringify(built.errors || []));
  assert.ok(built.campaign.nodes.length >= 4);
  assert.deepEqual(built.campaign.workspace, { path: "/tmp/w78-workspace", title: "w78", sessionId: "sess-w78" });
  for (const node of built.campaign.nodes) {
    assert.equal(node.prompt.includes(valuesCoreBlock()), false, `buildPlan 节点 ${node.id}(${node.kind}) 不再拼长基线`);
    assert.equal(node.prompt.startsWith(`${standingRulesBlock()}\n\n`), false, `buildPlan 节点 ${node.id} 不再拼红线首块`);
    assert.equal(node.prompt.includes(STANDING_RULE_TEXT), false);
    assert.match(node.prompt, /campaign 目标：W78 基线全节点/);
    assert.match(node.prompt, /```json/);
  }
});

test("W78/0046: lead 手册写明价值观由 prompt.context 按角色注入、派工不转抄；SKILL/values/lead 不用错自验口径", () => {
  assert.match(LEAD, /^<!-- manual: id=lead role=lead version=11 -->$/m);
  assert.match(LEAD, /成员与 Leader 的价值观按角色由插件经 `prompt\.context` 注入 core 短句/);
  assert.match(LEAD, /派工 prompt 只写任务、输入、doneWhen、可写范围、证据格式与停止边界，不转抄价值观或红线原文/);
  assert.match(LEAD, /成员看不到上级对话，也不能再分派或调用治理\/团队工具/);
  assert.match(LEAD, /可用原生 `subagent` 派一次性成员，用 `send_message` 给本队成员催办纠偏/);
  assert.ok(LEAD.includes("成员交付只是子任务材料，不是独立验收"));
  // 当前口径：任何自验不构成独立验收；交付后独立 verifier 复核通过才记 verified，不等于真人 accepted。
  for (const [name, text] of [["SKILL.md", SKILL], ["values.md", VALUES], ["lead.md", LEAD]]) {
    assert.ok(!text.includes("自验通过"), `${name} 残留错误口径「自验通过」`);
  }
  assert.ok(LEAD.includes("delivered 只待独立复核，不是 accepted"));
  assert.ok(SKILL.includes("交付后插件自动安排不同执行实体的独立 verifier 对原始证据复核，通过记 verified"));
  assert.ok(!/尚无 verify|不会自动复核/.test(SKILL), "现行 SKILL 不得再把已落地的自动独立复核写成未接通");
  assert.ok(!LEAD.includes("自验完成·非独立验收"), "旧自验退场口径不得继续留在默认提示词");
  // 活跃 SKILL 统一行为纪律术语，不再自相矛盾。
  assert.ok(!SKILL.includes("软纪律"));
  assert.ok(!SKILL.includes("硬性行为纪律"));
});

test("W78/W79: 活跃 prompt 只写现行规则，内部版本元数据一致", () => {
  assert.match(SKILL, /^# 集群治理 · 项目负责人手册$/m);
  assert.equal(/\bW\d+\b|20\d{2}-\d{2}-\d{2}|(?<![A-Za-z0-9_-])v\d+(?:[–-]v?\d+)?(?![A-Za-z0-9_])/.test(SKILL), false, "SKILL 不得写工单号/日期/可见版本");
  assert.equal(/\bW\d+\b|20\d{2}-\d{2}-\d{2}|(?<![A-Za-z0-9_-])v\d+(?:[–-]v?\d+)?(?![A-Za-z0-9_])/.test(LEAD), false, "lead 手册不得写工单号/日期/可见版本");
  assert.equal(/\bW\d+\b|20\d{2}-\d{2}-\d{2}|(?<![A-Za-z0-9_-])v\d+(?:[–-]v?\d+)?(?![A-Za-z0-9_])/.test(VALUES), false, "values 手册不得写工单号/日期/可见版本");
  assert.match(LEAD, /version=11/);
  assert.match(VALUES, /version=10/);
  // 活跃手册不残留「没有暂停／无暂停」旧错话（准确写「只有 update|delete」不算错话）。
  for (const [name, text] of [["SKILL.md", SKILL], ["values.md", VALUES], ["lead.md", LEAD]]) {
    assert.ok(!/没有「暂停」|无暂停/.test(text), `${name} 残留旧暂停口径`);
  }
});
