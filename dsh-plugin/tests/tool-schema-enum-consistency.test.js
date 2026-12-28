import test from "node:test";
import assert from "node:assert/strict";
import { createClusterTools } from "../lib/tools.js";
import { TASK_ACTIONS } from "../lib/task-entry.js";
import { narrowTaskParameters } from "../lib/role-tool-profile.js";
import { ROLE_RULES } from "../lib/role-rules.js";
import { OWNER_TASK_SCHEMA_CHARS_LIMIT } from "../scripts/check_skill_hygiene.js";

test("M0: cluster_task action.enum 由 TASK_ACTIONS 生成，各角色窄 schema enum 与 ROLE_RULES 一致且含 resume", () => {
  const defs = createClusterTools({ engine: {} });
  const task = defs.find((tool) => tool.name === "cluster_task");
  assert.ok(task?.parameters, "cluster_task parameters 必须存在");
  assert.deepEqual(task.parameters.properties.action.enum, [...TASK_ACTIONS], "基础 schema enum 必须与 TASK_ACTIONS 深相等");
  assert.ok(TASK_ACTIONS.includes("resume"), "TASK_ACTIONS 必须包含 resume");
  for (const [role, rule] of Object.entries(ROLE_RULES)) {
    const narrow = narrowTaskParameters(task.parameters, rule.task, role);
    assert.deepEqual(narrow.properties.action.enum, [...rule.task], `${role} 窄 schema enum 必须与 ROLE_RULES 一致`);
  }
  const owner = narrowTaskParameters(task.parameters, ROLE_RULES.projectOwner.task, "projectOwner");
  assert.ok(owner.properties.action.enum.includes("resume"), "Owner 窄 schema 必须含 resume");
  assert.ok(JSON.stringify(owner).length <= OWNER_TASK_SCHEMA_CHARS_LIMIT, `Owner 窄 schema ${JSON.stringify(owner).length} 超过 ${OWNER_TASK_SCHEMA_CHARS_LIMIT}`);
  assert.equal(OWNER_TASK_SCHEMA_CHARS_LIMIT, 6500, "owner 窄 schema 预算应固定为 6500，不得上调");
});
