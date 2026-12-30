/**
 * role-consistency-fixes.test.js — 角色面 / 工具描述 / Skill 手册 / 契约文档一致性回归。
 *
 * 覆盖：Leader view 窄 schema 含 teamId 与描述自适应；Owner 窄 schema 预算与实测文档一致；
 * projectOwner taskId 描述含 report；SKILL/lead/supervisor/mapreduce 口径；peer 描述与错误指引；
 * DSH 0.4 下 tool:workflow 提示段与退役 workflow 工具名已清理；README/契约/0045 过期表述清理。
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  ACTION_PARAM_WHITELIST,
  MANAGED_ROLE_ALLOW_CANDIDATES,
  ROLE_ACTION_PARAMS,
  narrowTaskParameters,
} from "../lib/role-tool-profile.js";
import { ROLE_RULES } from "../lib/role-rules.js";
import { compactTaskDescriptions } from "../lib/role-tool-descriptions.js";
import {
  EMERGENCY_DENY_BY_PROFILE,
  mustHideProbesFor,
  specForRoleProfile,
} from "../lib/role-surface.js";
import { createPeerTools } from "../lib/peer-comm.js";
import {
  OWNER_TASK_SCHEMA_CHARS_LIMIT,
  SKILL_BYTES_LIMIT,
  checkSkillHygiene,
  loadRepoHygieneInput,
} from "../scripts/check_skill_hygiene.js";

const PLUGIN_ROOT = fileURLToPath(new URL("../", import.meta.url));
const readBundled = (rel) => readFileSync(new URL(rel, import.meta.url), "utf8");

const SKILL = readBundled("../skill/agent-cluster/SKILL.md");
const MAPREDUCE = readBundled("../skill/agent-cluster/reference/mapreduce.md");
const SKILL_AUTHORING = readBundled("../skill/prompt-craft/reference/project-skill-authoring.md");
const LEAD = readBundled("../skill/manuals/lead.md");
const SUPERVISOR = readBundled("../skill/manuals/supervisor.md");
const CONTRACT_V4 = readBundled("../../docs/specs/contracts/tool-schemas-v4.md");
const SPEC_0045 = readBundled("../../docs/specs/active/0045-native-project-workbench.md");
const PLUGIN_README = readBundled("../README.md");
const PEER_COMM_SOURCE = readBundled("../lib/peer-comm.js") + "\n" + readBundled("../lib/peer-comm-messages.js");
const ROLE_SURFACE_SOURCE = readBundled("../lib/role-surface.js");

/** 构造含全部 action 参数键的最小 base schema；可选省略 teamId 以验证描述自适应。 */
function makeBaseTaskParameters({ includeTeamId = true } = {}) {
  const names = new Set([
    ...Object.values(ACTION_PARAM_WHITELIST).flat(),
    ...Object.values(ROLE_ACTION_PARAMS).flatMap((rule) => Object.values(rule).flat()),
  ]);
  const properties = {
    action: {
      type: "string",
      enum: ["plan", "start", "list", "view", "next", "complete", "report", "stop", "resume"],
      description: "通用 action 描述",
    },
  };
  for (const name of names) {
    if (name === "action") continue;
    properties[name] = { type: "string" };
  }
  if (!includeTeamId) delete properties.teamId;
  return { type: "object", additionalProperties: false, required: ["action"], properties };
}

test("Leader view 窄 schema 含 teamId；taskId 描述仅在确实有 teamId 时提示可只传 teamId；additionalProperties 保留原值", () => {
  assert.ok(ROLE_ACTION_PARAMS.leader.view.includes("teamId"), "leader.view 参数收窄须含 teamId");

  const leader = narrowTaskParameters(makeBaseTaskParameters(), ROLE_RULES.leader.task, "leader");
  assert.equal("teamId" in leader.properties, true, "Leader 窄 schema 应暴露 teamId");
  assert.match(leader.properties.taskId.description, /view 也可只传 teamId/);
  assert.match(leader.properties.teamId.description, /view/);
  assert.match(leader.properties.teamId.description, /不可 start/);
  assert.equal(leader.additionalProperties, false, "additionalProperties 保留 base 原值");

  const baseOpen = makeBaseTaskParameters();
  baseOpen.additionalProperties = true;
  const openNarrow = narrowTaskParameters(baseOpen, ROLE_RULES.leader.task, "leader");
  assert.equal(openNarrow.additionalProperties, true, "additionalProperties 不被覆盖");

  const noTeam = narrowTaskParameters(makeBaseTaskParameters({ includeTeamId: false }), ROLE_RULES.leader.task, "leader");
  assert.equal("teamId" in noTeam.properties, false);
  assert.doesNotMatch(noTeam.properties.taskId.description, /只传 teamId/, "无 teamId 属性时不得宣传只传 teamId");
});

test("Owner 窄 schema 实测 ≤6500、契约写到同一实测值；projectOwner taskId 描述含 report 及文字/非文字区分", () => {
  const hygieneInput = loadRepoHygieneInput(PLUGIN_ROOT);
  const result = checkSkillHygiene(hygieneInput);
  assert.deepEqual(result.findings, [], JSON.stringify(result.findings));
  assert.equal(result.ok, true);
  assert.equal(OWNER_TASK_SCHEMA_CHARS_LIMIT, 6500, "Owner 窄 schema 预算固定 6500，不得上调");
  assert.equal(result.coverage.tools.publicTools, 5);
  const measured = result.coverage.tools.ownerTaskSchemaChars;
  assert.ok(Number.isInteger(measured) && measured > 0, "应读到真实 Owner 窄 schema 字符数");
  assert.ok(measured <= OWNER_TASK_SCHEMA_CHARS_LIMIT, `Owner 窄 schema ${measured} 超过 ${OWNER_TASK_SCHEMA_CHARS_LIMIT}`);

  const base = hygieneInput.tools.find((tool) => tool.name === "cluster_task");
  assert.ok(base?.parameters, "应能从真实定义读到 cluster_task base schema");
  const owner = narrowTaskParameters(base.parameters, ROLE_RULES.projectOwner.task, "projectOwner");
  assert.equal(JSON.stringify(owner).length, measured, "测试实算值与卫生检查覆盖值一致");
  assert.match(owner.properties.taskId.description, /report 文字汇报必填/);
  assert.match(owner.properties.taskId.description, /report metric\/northStars\/northStar\/funnel 不用传/);
  assert.match(owner.properties.taskId.description, /view\/stop/);

  assert.ok(CONTRACT_V4.includes(`${measured}/6500`), `契约 v4 应记录当前 Owner 窄 schema ${measured}/6500`);
  assert.doesNotMatch(CONTRACT_V4, /8352|8500/, "契约 v4 不得残留旧预算数字");
});

test("cluster_task boundary.writeScope 用本地任务写域说明，顶层 writeScope 保留跨区特殊临时会话语义", () => {
  const hygieneInput = loadRepoHygieneInput(PLUGIN_ROOT);
  const base = hygieneInput.tools.find((tool) => tool.name === "cluster_task").parameters;
  const owner = narrowTaskParameters(base, ROLE_RULES.projectOwner.task, "projectOwner");
  const nested = owner.properties.boundary.properties.writeScope;
  assert.ok(nested && typeof nested.description === "string", "Owner schema 应含 boundary.writeScope 描述");
  assert.match(nested.description, /本地|任务/, "boundary.writeScope 应说明本地任务写域");
  assert.match(nested.description, /只读/, "boundary.writeScope 应保留省略即只读语义");
  assert.doesNotMatch(nested.description, /仅跨区特殊临时会话/, "普通本地写任务不得被误标为跨区临时会话");
  assert.match(owner.properties.writeScope.description, /仅跨区特殊临时会话/, "顶层 writeScope 仍是跨区特殊临时会话写域");
  assert.match(owner.properties.writeScope.description, /只读/);
  assert.match(owner.properties.boundary.description, /任务边界/);
  assert.match(owner.properties.boundary.description, /workerLimit/);

  // 递归保持 parentKey：properties 子项继承父键，oneOf/allOf/anyOf/items 保持当前字段上下文。
  const nestedBranches = compactTaskDescriptions({
    type: "object",
    properties: {
      boundary: {
        type: "object",
        properties: {
          writeScope: {
            description: "旧说明",
            oneOf: [{ type: "string", description: "旧说明" }],
            allOf: [{ description: "旧说明" }],
            anyOf: [{ description: "旧说明" }],
            items: { description: "旧说明" },
          },
        },
      },
      writeScope: { description: "旧说明" },
    },
  }, "root");
  const nestedScope = nestedBranches.properties.boundary.properties.writeScope;
  for (const desc of [nestedScope.description, nestedScope.oneOf[0].description, nestedScope.allOf[0].description, nestedScope.anyOf[0].description, nestedScope.items.description]) {
    assert.match(desc, /本地任务写域/);
    assert.doesNotMatch(desc, /仅跨区特殊临时会话/);
  }
  assert.match(nestedBranches.properties.writeScope.description, /仅跨区特殊临时会话/);
});

test("SKILL / mapreduce / lead 的规则引用与 northStar 口径：reduce 只交证据，primary Owner 写 northStar；非 Owner 不加载 skill", () => {
  assert.ok(Buffer.byteLength(SKILL, "utf8") <= SKILL_BYTES_LIMIT, `SKILL 超 ${SKILL_BYTES_LIMIT} bytes`);
  assert.ok(SKILL.includes("规则合并不追加"));
  assert.doesNotMatch(SKILL, /加载 skill/, "SKILL 不再让子代理解读/加载 skill");
  assert.ok(SKILL.includes("派单任务书写规则要点，或给工作区规则文件的路径"));
  assert.match(SKILL, /reduce 只读 verified 结果执行硬门\/去重\/原子合并\/入账并交回证据/);
  assert.ok(SKILL.includes("`report northStars` 只由本项目在岗 primary 项目负责人写"));
  assert.doesNotMatch(SKILL, /reduce[^\n]*→\s*`report northStars`/, "不得再要求 reduce 写 northStars");

  assert.doesNotMatch(MAPREDUCE, /加载 skill/);
  assert.ok(MAPREDUCE.includes("任务书直接写规则要点，或给工作区规则文件路径"));
  assert.doesNotMatch(MAPREDUCE, /reduce[^\n]*`report northStars`/);

  assert.doesNotMatch(SKILL_AUTHORING, /加载 skill/);
  assert.ok(SKILL_AUTHORING.includes("工作区规则文件路径"));

  assert.doesNotMatch(LEAD, /加载(?: agent-cluster)? skill/, "Leader 手册不得要求调用 skill 加载");
  assert.ok(LEAD.includes("没有 `skill` 工具"));
  assert.ok(LEAD.includes("任务书附带的规则文本或工作区规则文件"));
  assert.ok(LEAD.includes("规则文件路径由项目负责人下发任务时给出"));
  assert.doesNotMatch(LEAD, /skill\/manuals\//, "不得引用安装后不存在的 manuals/ 路径");
});

test("supervisor 目标来源：无 cluster_peers 目录，目标 leadId 来自监督任务说明/上下文；peer 描述与错误指引不再一律让 supervisor 查目录", () => {
  assert.ok(SUPERVISOR.includes("没有 `cluster_team`、`cluster_peers` 目录或 `subagent`"));
  assert.ok(SUPERVISOR.includes("目标 `leadId` 取自监督任务/上下文，不自行枚举"));
  assert.doesNotMatch(SUPERVISOR, /请(?:先)?用 `?cluster_peers`?/);

  const [, send] = createPeerTools({ engine: {}, stateDir: null });
  assert.equal(send.name, "cluster_peer_send");
  assert.ok(send.description.includes("监督任务/交办上下文给定的负责人 leadId"));
  assert.ok(send.description.includes("supervisor 无目录权限"));
  assert.doesNotMatch(send.description, /^向 cluster_peers 返回的 leadId/);
  assert.ok(send.parameters.properties.toLeadId.description.includes("supervisor 无目录查询权限"));
  assert.match(PEER_COMM_SOURCE, /const senderIsSupervisor = sender\.role === "supervisor"/);
  assert.ok(PEER_COMM_SOURCE.includes("supervisor 无 cluster_peers 目录查询权限"));
  assert.ok(PEER_COMM_SOURCE.includes("使用监督任务说明/上下文中给定的负责人 leadId"));
  assert.ok(PEER_COMM_SOURCE.includes("使用监督任务说明/上下文中给定的负责人 leadId 重试"));
});

test("契约 v4 / 0045 / README：公开 action 含 resume、verifier 不持 cluster_task、口径与实测数字一致、许可为 MIT", () => {
  assert.match(CONTRACT_V4, /`cluster_task`[^\n]*`plan\/start\/list\/view\/next\/complete\/report\/stop\/resume`/);
  assert.match(CONTRACT_V4, /`action` 枚举：`plan \| start \| list \| view \| next \| complete \| report \| stop \| resume`/);
  assert.doesNotMatch(CONTRACT_V4, /真实工具名/, "不得再把 cluster_team_report 称作真实工具名");
  assert.doesNotMatch(CONTRACT_V4, /workflow/i, "DSH 0.4 下契约不残留 workflow");
  assert.ok(CONTRACT_V4.includes("`cluster_team_report` 未注册为独立工具"));
  assert.ok(CONTRACT_V4.includes("`cluster_task action=report`"));
  assert.ok(CONTRACT_V4.includes("`cluster_task action=view` 读取路径"));
  assert.doesNotMatch(CONTRACT_V4, /cluster_team_report kind=completed/);
  assert.ok(CONTRACT_V4.includes("supervisor 无目录权限"), "契约须写明 supervisor 目标 leadId 来源");
  assert.ok(CONTRACT_V4.includes("跨区只允许项目负责人↔项目负责人"));
  assert.ok(CONTRACT_V4.includes("直发或抄送（CC）"));

  const hygiene = checkSkillHygiene(loadRepoHygieneInput(PLUGIN_ROOT));
  assert.ok(
    CONTRACT_V4.includes(`${hygiene.sizes.skillBytes}/8700`),
    `契约 v4 应记录当前 SKILL ${hygiene.sizes.skillBytes}/8700 bytes`,
  );

  assert.doesNotMatch(SPEC_0045, /verifier[^\n]*view\/report/, "0045 不得再写 verifier 有 view/report");
  assert.match(SPEC_0045, /\| verifier \| 不持 `cluster_task` \|/);
  assert.ok(SPEC_0045.includes("`resume` | 项目负责人 | `taskId`（可选附 `reason` 说明，当前只读取 `taskId`）"));
  assert.doesNotMatch(SPEC_0045, /\| `resume` \|[^\n]*claimId/);
  assert.doesNotMatch(SPEC_0045, /workflow/i);

  assert.ok(PLUGIN_README.includes("MIT（见仓库根 `LICENSE`）"));
  assert.doesNotMatch(PLUGIN_README, /内部工程实现，随仓库约定/);
  assert.match(PLUGIN_README, /\| `cluster_task` \| `plan \/ start \/ list \/ view \/ next \/ complete \/ report \/ stop \/ resume` \|/);
  assert.ok(PLUGIN_README.includes("`plan`、`start(planId)`、`next/complete`、`report`、`stop`、`resume` 有对应接线"));
  assert.doesNotMatch(PLUGIN_README, /workflow/i);
});

test("DSH 0.4 清理：Owner 提示段只遮蔽 tool:goal；角色面不再含已退役 workflow 工具名", () => {
  const ownerSpec = specForRoleProfile("projectOwner");
  assert.deepEqual(ownerSpec.shadowPromptSections.map((section) => section.name), ["tool:goal"]);
  assert.equal(ownerSpec.shadowPromptSections.some((section) => section.orderToken === "TOOL_WORKFLOW"), false);
  assert.doesNotMatch(ROLE_SURFACE_SOURCE, /TOOL_WORKFLOW|tool:workflow/);

  const probes = mustHideProbesFor("projectOwner");
  assert.equal(probes.has("workflow"), false, "Owner 隐藏探针不再列退役 workflow");
  for (const list of Object.values(EMERGENCY_DENY_BY_PROFILE)) {
    assert.equal(list.includes("workflow"), false, "EMERGENCY_DENY_BY_PROFILE 不再列退役 workflow");
  }
  for (const [profileKey, allow] of Object.entries(MANAGED_ROLE_ALLOW_CANDIDATES)) {
    for (const name of allow) {
      assert.equal(probes.has(name), false, `${profileKey} allow 内 ${name} 不得进隐藏探针`);
    }
  }
});
