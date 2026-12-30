import test from "node:test";
import assert from "node:assert/strict";

import { persistentTeamAssignmentPrompt } from "../lib/engine.js";
import { memberIdentityGuidanceText } from "../lib/node-surface.js";
import { nodePrompt } from "../lib/planner.js";
import { PROJECT_OWNER_MANAGEMENT_BASELINE_TEXT } from "../lib/project-owner-goal-surface.js";
import { STANDING_RULE_TEXT } from "../lib/standing-rules.js";
import { failure } from "../lib/tools-common.js";

const campaign = { id: "c-responsibility", objective: "完成并留证", nodes: [], constraints: [] };

function promptFor(node) {
  return nodePrompt({ campaign, node, deps: [] });
}

test("任务责任：各层节点收到短角色责任与最终接受边界，不恢复整本手册", () => {
  const unit = promptFor({ id: "u1", kind: "unit", title: "执行", taskText: "做本单元", writeScope: ["work/out"] });
  assert.match(unit, /你是受管执行单元/);
  assert.match(unit, /不自验、不派工、不代签/);
  assert.match(unit, /结果不是最终验收/);
  assert.match(unit, /由插件或真人按现行流程复核与接受/);

  const lead = promptFor({ id: "l1", kind: "unit", teamRole: "lead", title: "带队", teamSize: 2, taskText: "组织交付" });
  assert.match(lead, /你是本单元的受管 lead/);
  assert.match(lead, /你的单元结果不是最终验收/);
  assert.match(lead, /最终接受只由真人或明确关口决定/);
  assert.doesNotMatch(lead, /你是受管执行单元/);

  const verify = promptFor({ id: "v1", kind: "verify", title: "复核", deps: ["u1"], verifies: ["u1"], taskText: "按 doneWhen 复核" });
  assert.match(verify, /你的通过只产生 verified，不等于 accepted/);
  assert.match(verify, /最终接受只由真人或明确关口决定/);

  const cell = promptFor({ id: "c1", kind: "cell", title: "小组", verifies: ["u1"], taskText: "汇总组内证据" });
  assert.match(cell, /组结果不是最终验收/);
  assert.match(cell, /不替代 verifier\/真人/);

  const integrate = promptFor({ id: "i1", kind: "integrate", title: "整合", deps: ["u1"], taskText: "整合上游产物" });
  assert.match(integrate, /不自行验收、不代签/);
  assert.match(integrate, /最终接受不由你决定/);

  const audit = promptFor({ id: "a1", kind: "audit", title: "审计", deps: ["u1"], taskText: "只读核对" });
  assert.match(audit, /不修改产物、不代签/);
  assert.match(audit, /最终接受不由你决定/);

  for (const prompt of [unit, lead, verify, cell, integrate, audit]) {
    assert.doesNotMatch(prompt, /## 角色手册/, "节点只拿短责任句，不恢复整本手册");
  }
});

test("任务责任：常驻 Leader 与受管成员收到边界同步，最终接受不归执行层", () => {
  const leaderPrompt = persistentTeamAssignmentPrompt(
    { name: "证据组", charter: "核查代码证据", maxWorkers: 2 },
    { goal: "核查 diff", doneWhen: "逐条给证据", boundary: { workerLimit: 1 } },
  );
  assert.match(leaderPrompt, /成员产出由你逐项核验/);
  assert.match(leaderPrompt, /成员交付不等于独立验收/);
  assert.match(leaderPrompt, /最终接受只归真人或明确关口/);

  const member = memberIdentityGuidanceText({ self: "worker-a" });
  assert.match(member, /最终结果直接写在最终回复里，会自动交回给派活的上级/);
  assert.match(member, /只做上级交给你的子任务/);
  assert.match(member, /不派工、不自验、不代签/);
  assert.match(member, /最终接受不由你决定/);
});

test("人类注意力：Owner 管理基线明确常规进展不主动刷人类，仅保留要害即时", () => {
  assert.match(PROJECT_OWNER_MANAGEMENT_BASELINE_TEXT, /不是给人类的即时通知/);
  assert.match(PROJECT_OWNER_MANAGEMENT_BASELINE_TEXT, /常规进展、开工\/派活\/排队\/预算提示留在 digest\/inbox/);
  assert.match(PROJECT_OWNER_MANAGEMENT_BASELINE_TEXT, /不主动逐条转述给人类/);
  assert.match(PROJECT_OWNER_MANAGEMENT_BASELINE_TEXT, /P0（含线上红线、新确认高危实证）、待决策、硬阻断/);
  assert.match(PROJECT_OWNER_MANAGEMENT_BASELINE_TEXT, /即时通知渠道/);
  assert.match(PROJECT_OWNER_MANAGEMENT_BASELINE_TEXT, /若用户未指定，项目开始时问其希望从哪里接收即时提醒/);
  assert.match(PROJECT_OWNER_MANAGEMENT_BASELINE_TEXT, /用户本人在当前会话中明确要求将某类通知（如发现新情况）通过指定 IM 渠道发给其本人的/);
  assert.match(PROJECT_OWNER_MANAGEMENT_BASELINE_TEXT, /由你按事件触发、无需每次重问/);
  assert.match(PROJECT_OWNER_MANAGEMENT_BASELINE_TEXT, /未指定或未配置时留在本会话\/工作台/);
});

test("用户明确指定的本人 IM 通知可作为窄例外，但不得扩至他人或群组", () => {
  assert.match(STANDING_RULE_TEXT, /逐次明确同意/);
  assert.match(STANDING_RULE_TEXT, /用户本人在当前会话明确要求将某类通知经指定渠道发给本人的/);
  assert.match(STANDING_RULE_TEXT, /无需逐次重问/);
  assert.match(STANDING_RULE_TEXT, /仅限本人、不接回复、不构成审批/);
  assert.match(STANDING_RULE_TEXT, /不得扩至他人\/群组\/代发/);
  assert.match(PROJECT_OWNER_MANAGEMENT_BASELINE_TEXT, /由你按事件触发、无需每次重问/);
  assert.match(PROJECT_OWNER_MANAGEMENT_BASELINE_TEXT, /仅限用户本人、单向通知/);
  assert.doesNotMatch(PROJECT_OWNER_MANAGEMENT_BASELINE_TEXT, /每次通过飞书或其他 IM CLI 发送前，仍须用户在本轮当场明确同意/);
});

test("审批错误提示：本会话对话是主路径，面板只是替代入口", () => {
  const denied = failure("测试", { code: "human_grant_required", status: 403 });
  assert.ok(denied.fixHints.some((hint) => hint.includes("本会话") && hint.includes("cluster_user_action")));
  assert.equal(denied.fixHints.some((hint) => hint.includes("请人类在面板「待决策」")), false);
});

test("非审批类 403 不误报为人类授权", () => {
  const forbidden = failure("测试", { code: "forbidden", status: 403 });
  assert.ok(forbidden.fixHints.length > 0);
  assert.equal(forbidden.fixHints.some((hint) => hint.includes("需要人类授权")), false);
  assert.ok(forbidden.fixHints.some((hint) => hint.includes("权限")));
});
