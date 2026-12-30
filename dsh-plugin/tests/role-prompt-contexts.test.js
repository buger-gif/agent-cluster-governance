/**
 * role-prompt-contexts.test.js — 角色 prompt.context 实际注入回归。
 *
 * 锁定：受管角色经 prompt.context 拿到按角色精选的 core 价值观短句与两行常驻红线短块；
 * Owner 原生工作子代理走 worker、独立 verifier 仍走 verifier；成员路径红线只出现一次；
 * 自定义覆盖层在下一次组装现读，不把完整 display block 灌进 prompt。
 */
import assert from "node:assert/strict";
import test from "node:test";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { applyManagedWhitelistSync, createRoleSurfaceCoordinator } from "../lib/role-surface.js";
import { installMemberGuidanceSync } from "../lib/node-surface.js";
import { valuesRoleBlock, VALUES_CORE_ITEMS } from "../lib/values-core.js";
import {
  STANDING_RULE_ID,
  STANDING_RULES_CONTEXT_NAME,
  standingRulesBlock,
  standingRulesPromptBlock,
} from "../lib/standing-rules.js";
import {
  PROJECT_OWNER_MANAGEMENT_BASELINE_CONTEXT,
  PROJECT_OWNER_MANAGEMENT_BASELINE_ORDER,
  PROJECT_OWNER_MANAGEMENT_BASELINE_TEXT,
} from "../lib/project-owner-goal-surface.js";
import { checkSkillHygiene, loadRepoHygieneInput } from "../scripts/check_skill_hygiene.js";

const PLUGIN_ROOT = fileURLToPath(new URL("../", import.meta.url));

const INHERITED_TOOLS = [
  "bash", "read", "glob", "grep", "write", "edit", "apply_patch", "read_image",
  "subagent", "subagent_fork", "send_message", "list_agents", "workflow", "plugin_manager",
  "cluster_task", "cluster_team", "cluster_user_action", "cluster_peers", "cluster_peer_send",
  "session_send", "session_list", "get_goal", "create_goal", "update_goal",
  "schedule_create", "schedule_edit", "schedule_list", "schedule_view", "ask_user_question",
  "present", "workspace_open", "skill", "im_watch", "todo_write",
];

function makeFakeAgent(id, { parentSession = null, cwd = "/tmp/values-role-ws" } = {}) {
  const inherited = new Map(INHERITED_TOOLS.map((name) => [name, { name, description: name }]));
  const own = new Map();
  const layers = [];
  const guards = [];
  const tools = {
    restrict(filter) {
      const layer = { allow: filter?.allow ? new Set(filter.allow) : null, deny: new Set(filter?.deny || []) };
      layers.push(layer);
      return () => { const i = layers.indexOf(layer); if (i >= 0) layers.splice(i, 1); };
    },
    register(def) {
      own.set(def.name, def);
      return () => { if (own.get(def.name) === def) own.delete(def.name); };
    },
    guard(fn) {
      guards.push(fn);
      return () => { const i = guards.indexOf(fn); if (i >= 0) guards.splice(i, 1); };
    },
    get(name) {
      if (own.has(name)) return own.get(name);
      if (!inherited.has(name)) return undefined;
      for (const layer of layers) {
        if (layer.deny.has(name)) return undefined;
        if (layer.allow && !layer.allow.has(name)) return undefined;
      }
      return inherited.get(name);
    },
    getAll() {
      return [...new Set([...inherited.keys(), ...own.keys()])]
        .filter((name) => this.get(name) !== undefined)
        .map((name) => ({ name }));
    },
  };
  const sp = {
    contexts: new Map(),
    suppressed: false,
    context(spec) {
      if (sp.contexts.has(spec.name)) throw new Error(`duplicate context: ${spec.name}`);
      sp.contexts.set(spec.name, spec);
      return () => { if (sp.contexts.get(spec.name) === spec) sp.contexts.delete(spec.name); };
    },
    getContextOrder() { return 120; },
    suppressRuntimeContext() { sp.suppressed = true; return () => { sp.suppressed = false; }; },
    refresh() {
      return [...sp.contexts.values()]
        .filter((ctx) => !sp.suppressed || ctx.required === true)
        .sort((a, b) => a.order - b.order)
        .map((ctx) => ({
          name: ctx.name,
          text: typeof ctx.text === "function" ? ctx.text({}) : ctx.text,
          required: ctx.required === true,
        }));
    },
  };
  const session = {
    id,
    header: { id, ...(parentSession ? { origin: "subagent", parentSession } : {}), cwd },
    sandboxMode: "workspace-write",
    events: [],
    append(type, data) { session.events.push({ type, data }); },
  };
  const services = {
    permissionPresets: {
      set() { return undefined; },
      current() { return "workspace-write"; },
    },
    sandboxPolicy: { resolve({ session: target }) { return { mode: target.sandboxMode }; } },
  };
  const agent = {
    id,
    session,
    ctx: { tools, systemPrompt: sp, get(name) { return services[name] || null; } },
  };
  return { agent, tools, sp };
}

function contextOf(sp, name) {
  const contexts = sp.refresh();
  return { contexts, item: contexts.find((ctx) => ctx.name === name) };
}

test("受管角色 prompt.context：Owner 原生工作子代理按 worker 注入 core 短句，独立 verifier 仍走 verifier", () => {
  const owner = makeFakeAgent("owner-role", { cwd: "/tmp/values-role-ws" });
  const nativeChild = makeFakeAgent("native-child-role", { parentSession: "owner-role", cwd: "/tmp/values-role-ws" });
  const agents = [owner.agent, nativeChild.agent];
  const engine = {
    tempWorkspaceSessions: { list: () => [] },
    projectOwners: {
      snapshot: () => ({ workspaces: { "/tmp/values-role-ws": { primary: { sessionId: "owner-role", state: "active" } } } }),
      livePrimary: () => null,
      toJSON: () => ({ workspaces: {} }),
    },
    isActiveProjectOwnerSession: (id) => id === "owner-role",
    teamForLeaderSession: () => null,
    teamList: () => [],
    runner: { config: { subagentProvider: "agent-cluster" }, sessionRole: () => null, teams: { isManagedSession: () => false } },
  };
  const ctx = { get: (name) => (name === "agents" ? { get: (id) => agents.find((a) => a.id === id) || null, list: () => agents } : null) };
  const coordinator = createRoleSurfaceCoordinator({ ctx, engine, logger: () => {} });
  const installed = coordinator.installOwnerSubagentSession("native-child-role", { provider: "spawn" });
  assert.equal(installed.ok, true, JSON.stringify(installed));
  assert.equal(installed.profileKey, "ownerSubagentWork");
  assert.equal(installed.ownerSubagentWork, true);

  const { contexts, item } = contextOf(nativeChild.sp, "agent-cluster:node-values-baseline");
  assert.ok(item, "Owner 原生工作子代理必须有价值观 context");
  assert.equal(item.text, valuesRoleBlock("worker"), "原生工作子代理按 worker 注入 core 短句");
  assert.match(item.text, /- 实事求是：有据才说，错了就改/);
  assert.match(item.text, /- 诚信守界：红线不交易，签字不代劳/);
  assert.match(item.text, /- 勤俭可持续：最小够用，用完即清；长跑定期查单位经济/);
  assert.doesNotMatch(item.text, /可观察行为|反例：|第一性原理/);
  const standing = contexts.filter((ctxItem) => ctxItem.name === STANDING_RULES_CONTEXT_NAME);
  assert.equal(standing.length, 1, "原生工作子代理 prompt 中红线只注入一次");
  assert.equal(standing[0].required, true, "suppress 后红线仍在");
  assert.equal(standing[0].text, standingRulesPromptBlock());
  const identity = contexts.find((ctxItem) => ctxItem.name === "subagent:identity");
  assert.ok(identity, "工作子代理身份 context 仍在");
  assert.equal(identity.text.includes("【行为准则】"), false, "身份段不重复堆价值观");
  const ownerReceipt = coordinator.syncAgent(owner.agent);
  assert.equal(ownerReceipt.ok, true, JSON.stringify(ownerReceipt));
  const ownerContexts = owner.sp.refresh();
  assert.deepEqual(ownerContexts.map((item) => item.name), [
    STANDING_RULES_CONTEXT_NAME,
    PROJECT_OWNER_MANAGEMENT_BASELINE_CONTEXT,
    "agent-cluster:project-owner-values-baseline",
  ]);
  assert.equal(ownerContexts.length, 3, "Owner prompt.context：红线 + 管理基线 + 价值观各一条");
  const ownerManagement = owner.sp.contexts.get(PROJECT_OWNER_MANAGEMENT_BASELINE_CONTEXT);
  assert.equal(ownerManagement.order, PROJECT_OWNER_MANAGEMENT_BASELINE_ORDER);
  assert.equal(ownerManagement.required, true);
  assert.equal(ownerManagement.interpolate, false);
  assert.equal(ownerManagement.text, PROJECT_OWNER_MANAGEMENT_BASELINE_TEXT);
  assert.match(ownerManagement.text, /生产\/不可逆变更任务书写清风险、回滚\/止损、负责人、ETA\/恢复条件/);
  assert.match(ownerManagement.text, /不手抄价值观/);
  assert.equal(ownerContexts[1].text, PROJECT_OWNER_MANAGEMENT_BASELINE_TEXT);
  assert.equal(owner.sp.contexts.size, 3);
  coordinator.dispose();
  assert.equal(owner.sp.contexts.size, 0, "Owner 卸任/dispose 一并释放管理基线、红线与价值观");

  const verifier = makeFakeAgent("verifier-role");
  const receipt = applyManagedWhitelistSync({
    ctx: verifier.agent.ctx, agent: verifier.agent, sessionId: "verifier-role", profileKey: "verifier",
    readStandingRules: () => undefined,
  });
  assert.equal(receipt.ok, true, receipt.error);
  const v = contextOf(verifier.sp, "agent-cluster:node-values-baseline");
  assert.ok(v.item);
  assert.equal(v.item.text, valuesRoleBlock("verifier"), "独立 verifier 仍走 verifier 2 条");
  assert.match(v.item.text, /- 实事求是：有据才说，错了就改/);
  assert.match(v.item.text, /- 诚信守界：红线不交易，签字不代劳/);
  assert.equal(v.item.text.includes("勤俭可持续"), false, "verifier 不套 worker 的勤俭条");
  assert.equal(v.contexts.filter((ctxItem) => ctxItem.name === STANDING_RULES_CONTEXT_NAME).length, 1);
});

test("受管角色 prompt.context：Owner / Leader / planner / worker 分别拿到矩阵内 core 短句与红线短块", () => {
  for (const [profileKey, valuesRole, expectedRole] of [
    ["projectOwner", null, "projectOwner"],
    ["leader", null, "leader"],
    ["leader", "planner", "planner"],
    ["worker", null, "worker"],
    ["workerReadonly", null, "worker"],
    ["reduce", null, "reduce"],
    ["supervisor", null, "supervisor"],
    ["auditor", null, "auditor"],
  ]) {
    const fake = makeFakeAgent(`profile-${profileKey}-${valuesRole || "default"}`);
    const receipt = applyManagedWhitelistSync({
      ctx: fake.agent.ctx, agent: fake.agent, profileKey, valuesRole,
    });
    assert.equal(receipt.ok, true, `${profileKey}/${valuesRole}: ${receipt.error}`);
    const contexts = fake.sp.refresh();
    assert.equal(contexts.filter((item) => item.name === STANDING_RULES_CONTEXT_NAME).length, 1, `${profileKey}/${valuesRole} 红线只注入一次`);
    const standing = contexts.find((item) => item.name === STANDING_RULES_CONTEXT_NAME);
    assert.equal(standing.text.split("\n").length, 2, "prompt 红线块固定两行");
    assert.equal(standing.text.includes("效力："), false);
    assert.equal(standing.text.includes("不是技术拦截"), false);
    const values = contexts.find((item) => item.name.includes("values-baseline"));
    assert.ok(values, `${profileKey}/${valuesRole} 缺价值观 context`);
    assert.equal(values.text, valuesRoleBlock(expectedRole), `${profileKey}/${valuesRole} 价值观角色不符`);
    assert.ok(values.text.startsWith("【行为准则】"));
    assert.doesNotMatch(values.text, /可观察行为|反例：|通用动作|【共同行为准则 · 全员基线】/);
    if (profileKey === "projectOwner") {
      const management = fake.sp.contexts.get(PROJECT_OWNER_MANAGEMENT_BASELINE_CONTEXT);
      assert.ok(management, "Owner 必须拿到管理基线 context");
      assert.equal(management.order, PROJECT_OWNER_MANAGEMENT_BASELINE_ORDER);
      assert.equal(management.required, true);
      assert.equal(management.interpolate, false);
      assert.equal(management.text, PROJECT_OWNER_MANAGEMENT_BASELINE_TEXT);
      assert.equal(contexts.length, 3, "Owner context 数为红线 + 管理基线 + 价值观");
    }
  }
});

test("成员路径 prompt.context：worker 价值观随身份段注入，红线独立 context 且只一次（Lead 原生子代理走 worker）", () => {
  const member = makeFakeAgent("lead-native-member");
  const surface = applyManagedWhitelistSync({
    ctx: member.agent.ctx,
    agent: member.agent,
    sessionId: "lead-native-member",
    profileKey: "worker",
    includeValuesContext: false,
  });
  assert.equal(surface.ok, true, surface.error);
  const guidance = installMemberGuidanceSync({ ctx: member.agent.ctx, agent: member.agent, sessionId: "lead-native-member" });
  assert.equal(guidance.ok, true, JSON.stringify(guidance));
  const contexts = member.sp.refresh();
  assert.equal(contexts.filter((item) => item.name === STANDING_RULES_CONTEXT_NAME).length, 1, "成员红线只注入一次");
  assert.equal(contexts.find((item) => item.name === STANDING_RULES_CONTEXT_NAME).text, standingRulesPromptBlock());
  const identity = contexts.find((item) => item.name === "subagent:identity");
  assert.ok(identity, "成员身份 context 存在");
  assert.match(identity.text, /你是受管执行成员/);
  assert.ok(identity.text.includes(valuesRoleBlock("worker")), "成员身份段含 worker core 短句");
  assert.equal(identity.text.includes("【常驻红线"), false, "红线不重复写进身份段");
  assert.equal(contexts.filter((item) => item.name === "agent-cluster:node-values-baseline").length, 0, "成员不另开重复价值观 context");
  guidance.release();
});

test("常驻红线 prompt.context：自定义覆盖下一次组装现读，display block 不进入 prompt", () => {
  const fake = makeFakeAgent("standing-custom-role");
  const custom = [{ id: STANDING_RULE_ID, title: "自定义红线", text: "对外发消息前先让人工确认" }];
  let current = custom;
  const receipt = applyManagedWhitelistSync({
    ctx: fake.agent.ctx,
    agent: fake.agent,
    sessionId: "standing-custom-role",
    profileKey: "worker",
    readStandingRules: () => current,
  });
  assert.equal(receipt.ok, true, receipt.error);
  const standingSpec = fake.sp.contexts.get(STANDING_RULES_CONTEXT_NAME);
  assert.ok(standingSpec);
  assert.equal(typeof standingSpec.text, "function", "红线 context 每次组装现读覆盖层");
  assert.equal(standingSpec.text(), standingRulesPromptBlock(custom));
  assert.equal(standingSpec.text(), "【常驻红线 · 最高优先级】自定义红线\n对外发消息前先让人工确认");
  assert.equal(standingSpec.text().includes(standingRulesBlock(custom)), false, "完整 display block 不进 prompt");
  current = undefined;
  assert.equal(standingSpec.text(), standingRulesPromptBlock(), "恢复默认后现读内置短块");
});

test("卫生门禁：红线两行短块、角色 core 短句与负责人带人参考的语义/覆盖锚点可负向触发", () => {
  const clean = loadRepoHygieneInput(PLUGIN_ROOT);
  const cleanResult = checkSkillHygiene(clean);
  assert.equal(cleanResult.ok, true, JSON.stringify(cleanResult.findings));
  const codes = (input) => checkSkillHygiene(input).findings.map((finding) => finding.code);

  const fullText = badClone(clean);
  fullText.valuesRoleBlocks.worker += `\n${VALUES_CORE_ITEMS.find((item) => item.id === "facts").text}`;
  assert.ok(codes(fullText).includes("SEMANTIC_VALUES_ROLE_FULL_TEXT"), "把完整解释塞回角色短句必须被抓");

  const staleCore = badClone(clean);
  staleCore.valuesRoleBlocks.projectOwner = staleCore.valuesRoleBlocks.projectOwner.replace(
    "授权内主动补位，授权后不甩责；报告带证据、下一步、负责人与 ETA",
    "授权内主动补位，授权后不甩责",
  );
  assert.ok(codes(staleCore).includes("SEMANTIC_VALUES_ROLE_CORE"), "角色短句退回旧 core 必须被卫生门禁抓到");

  const tail = badClone(clean);
  tail.standingRulesPromptBlock += "\n定位：不是技术拦截";
  assert.ok(codes(tail).includes("SEMANTIC_STANDING_RULES_PROMPT_TAIL"), "红线 prompt 带说明长尾必须被抓");

  const tooLong = badClone(clean);
  tooLong.standingRulesPromptBlock += `\n${"红线长尾".repeat(60)}`;
  assert.ok(codes(tooLong).includes("BUDGET_STANDING_RULES_PROMPT"), "红线 prompt 短块超预算必须被抓");

  const missingPrompt = badClone(clean);
  missingPrompt.standingRulesPromptBlock = "";
  assert.ok(codes(missingPrompt).includes("COVERAGE_STANDING_RULES_PROMPT_MISSING"));

  const ownerStale = badClone(clean);
  ownerStale.ownerManagementBaseline += "\n每次派工把共同行为准则原文原样带上，并做带人短训与宣贯。";
  const staleCodes = codes(ownerStale);
  assert.ok(staleCodes.includes("STALE_VALUES_TRANSMIT"), "负责人管理基线回退手抄/短训口径必须被抓");

  const missingOwner = badClone(clean);
  missingOwner.ownerManagementBaseline = "";
  assert.ok(codes(missingOwner).includes("COVERAGE_OWNER_BASELINE_MISSING"));

  const missingChangeSafety = badClone(clean);
  missingChangeSafety.ownerManagementBaseline = missingChangeSafety.ownerManagementBaseline.replace(
    "生产/不可逆变更任务书写清风险、回滚/止损、负责人、ETA/恢复条件。",
    "",
  );
  assert.ok(codes(missingChangeSafety).includes("SEMANTIC_OWNER_BASELINE_CHANGE_SAFETY"), "管理基线缺生产/不可逆变更任务书要求必须被卫生门禁抓到");
});

function badClone(input) {
  return JSON.parse(JSON.stringify({
    ...input,
    tools: undefined,
    publicTools: undefined,
    teamReportTools: undefined,
    workspaceTools: undefined,
    peerTools: undefined,
  }));
}

test("导出脚本：从生产组装函数可复跑导出受管角色 prompt.context 文本与注入位置", () => {
  const script = fileURLToPath(new URL("../scripts/export_prompt_excerpts.mjs", import.meta.url));
  const out = execFileSync(process.execPath, [script, "--text"], {
    cwd: PLUGIN_ROOT,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
  for (const header of [
    "[projectOwner]",
    "[leader]",
    "[leader:planner]",
    "[campaignLead]",
    "[worker]",
    "[verifier]",
    "[plannerDecompose]",
    "[ownerSubagentWork]",
    "[memberWorker]",
    "[projectOwner:legacyManagementBaseline]",
  ]) {
    assert.ok(out.includes(header), `导出缺条目 ${header}`);
  }
  assert.ok(out.includes("【常驻红线 · 最高优先级】对外发 IM 消息红线"));
  assert.ok(out.includes("- 实事求是：有据才说，错了就改"));
  assert.ok(out.includes("<<agent-cluster:standing-rules order=228 required=true>>"));
  assert.ok(out.includes("[不进 prompt 的完整展示块参照（示例）]"), "展示块只作不进 prompt 的参照导出");
  assert.match(out, /\[plannerDecompose\][\s\S]*?- 第一性原理：从目标和约束推导，不照抄惯例[\s\S]*?- 向前一步·当责授权：授权内主动补位，授权后不甩责；报告带证据、下一步、负责人与 ETA/);
  const ownerSection = out.slice(out.indexOf("[projectOwner]"), out.indexOf("[leader]"));
  assert.equal((ownerSection.match(/<<END /g) || []).length, 3, "真实 Owner runtime 应导出红线、管理基线、价值观 3 个 context");
  assert.match(ownerSection, /<<agent-cluster:project-owner-management-baseline order=230 required=true>>/);
  assert.match(ownerSection, /## 项目负责人管理基线/);
  assert.match(ownerSection, /生产\/不可逆变更任务书写清风险、回滚\/止损、负责人、ETA\/恢复条件/);
  assert.match(ownerSection, /不手抄价值观/);
  assert.match(out, /\[nodePrompt:verify\][\s\S]*?你是独立验收者/);
  assert.match(out, /\[ownerSubagentWork\][\s\S]*?- 勤俭可持续：最小够用，用完即清；长跑定期查单位经济/);
  assert.match(out, /\[verifier\][\s\S]*?- 诚信守界：红线不交易，签字不代劳/);
});
