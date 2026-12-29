import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { normalizeTaskStart } from "../lib/task-entry.js";

function bundled(path) {
  return readFileSync(new URL(path, import.meta.url), "utf8");
}

test("task-entry：teamId 交办只接 workerLimit，拒绝 writeScope/maxTokens/deadlineAt 且不假装执行", () => {
  const accepted = normalizeTaskStart({ goal: "g", doneWhen: "d", teamId: "team_1", boundary: { workerLimit: 0 } });
  assert.equal(accepted.ok, true, JSON.stringify(accepted));
  assert.deepEqual(accepted.value.boundary, { workerLimit: 0 });
  for (const field of ["writeScope", "maxTokens", "deadlineAt"]) {
    const value = field === "writeScope" ? ["src/"] : field === "maxTokens" ? 100 : "2026-12-31T00:00:00Z";
    const rejected = normalizeTaskStart({
      goal: "g", doneWhen: "d", teamId: "team_1", boundary: { workerLimit: 1, [field]: value },
    });
    assert.equal(rejected.ok, false, field);
    assert.equal(rejected.code, "TEAM_BOUNDARY_UNENFORCEABLE");
    assert.equal(rejected.status, 422);
    assert.equal(rejected.field, `boundary.${field}`);
    assert.match(rejected.nextAction.text, /只保留 workerLimit/);
  }
  const plan = normalizeTaskStart({ action: "plan", goal: "g", doneWhen: "d", teamId: "team_1", boundary: { maxTokens: 5 } });
  assert.equal(plan.ok, false);
  assert.equal(plan.code, "TEAM_BOUNDARY_UNENFORCEABLE");
});

test("用户手册与契约：团队交办只接 workerLimit；普通任务用 deadlineAt；执行者不承诺 maxWallMs，人类经项目负责人工具授权调整除外", () => {
  const skill = bundled("../skill/agent-cluster/SKILL.md");
  const lead = bundled("../skill/manuals/lead.md");
  const planner = bundled("../skill/manuals/planner.md");
  const executor = bundled("../skill/manuals/executor.md");
  const contract = bundled("../../docs/specs/contracts/tool-schemas-v4.md");
  for (const text of [skill, lead, planner, executor]) {
    assert.doesNotMatch(text, /maxWallMs/, "面向执行者的现行口径不得再出现内部 maxWallMs");
    assert.doesNotMatch(text, /teamId[^\n]{0,60}(?:writeScope|maxTokens)[^\n]{0,60}(?:强执行|限制|上限)/,
      "不得承诺 teamId 交办强执行写域/token");
  }
  assert.match(skill, /deadlineAt/);
  assert.match(skill, /teamId[^\n]{0,120}只接 `workerLimit`/);
  assert.match(lead, /2 次有界补催/);
  assert.match(lead, /至少一条非空 evidence|至少 1 条非空 evidence/);
  assert.match(lead, /failed\/final_report_missing/);
  assert.match(planner, /团队交办当前只接 `workerLimit`/);
  assert.match(planner, /项目 WorkPlan 各 item 的 boundary/);
  assert.match(executor, /deadlineAt/);
  assert.match(contract, /TEAM_BOUNDARY_UNENFORCEABLE/);
  assert.match(contract, /teamId[^\n]{0,120}只接 `workerLimit`/);
  const taskSection = contract.slice(contract.indexOf("## 2. `cluster_task`"), contract.indexOf("## 3. `cluster_team`"));
  assert.doesNotMatch(taskSection, /maxWallMs/, "普通 cluster_task 仍不得把内部 maxWallMs 当执行者输入");
  const userActionSection = contract.slice(contract.indexOf("## 4.1 `cluster_user_action`"), contract.indexOf("## 5. 回执与失败"));
  assert.match(userActionSection, /adjust_budget[^\n]*maxWallMs|maxWallMs/, "maxWallMs 只在人类当前消息授权的项目负责人人工动作里可用");
});
