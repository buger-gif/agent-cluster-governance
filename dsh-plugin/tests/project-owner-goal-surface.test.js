import assert from "node:assert/strict";
import test from "node:test";

import { runProjectOwnerPreStep } from "../lib/index.js";
import {
  PROJECT_OWNER_BLOCKING_TOOL_NAMES,
  PROJECT_OWNER_GOAL_DENIED_TOOLS,
  PROJECT_OWNER_GOAL_PROMPT_SECTION,
  PROJECT_OWNER_MANAGEMENT_BASELINE_CONTEXT,
  PROJECT_OWNER_MANAGEMENT_BASELINE_ORDER,
  PROJECT_OWNER_MANAGEMENT_BASELINE_TEXT,
  PROJECT_OWNER_ROLE_READING_REQUIREMENT,
  PROJECT_OWNER_VALUES_BASELINE_CONTEXT,
  PROJECT_OWNER_VALUES_BASELINE_ORDER,
  PROJECT_OWNER_VALUES_REFERENCE,
  projectOwnerBlockingToolDeniedReason,
  projectOwnerGoalDeniedReason,
  createProjectOwnerGoalPolicy,
  installProjectOwnerGoalSurface,
} from "../lib/project-owner-goal-surface.js";
import { defaultValuesCards, valuesRoleBlock } from "../lib/values-core.js";
import {
  STANDING_RULES_CONTEXT_NAME,
  STANDING_RULES_CONTEXT_ORDER,
  standingRulesPromptBlock,
} from "../lib/standing-rules.js";

const ALL_DENIED = [...PROJECT_OWNER_GOAL_DENIED_TOOLS, ...PROJECT_OWNER_BLOCKING_TOOL_NAMES];
const PROJECT_OWNER_SURFACE_REGISTRY = Symbol.for("dsh-agent-cluster.projectOwnerGoalSurface.registry.v1");

// 0044 公开面五工具：不属于默认面收起的对象，必须保持可见。
const ENTRY_AND_TRANSPORT_TOOLS = [
  "cluster_task",
  "cluster_team",
  "cluster_user_action",
  "cluster_peers",
  "cluster_peer_send",
];

/**
 * 极简真性工具面：restrict 藏掉当前作用域里的 inherited 工具；guard 可拒但不会让 get 消失。
 * initialTools 为 null 时默认除已隐藏者外任意名字都可见（旧测试桩）；给数组时只可见该清单。
 */
function makeAgent(sessionId, {
  restrictWorks = true,
  guardWorks = true,
  checkWorks = true,
  withPrompt = true,
  initialTools = null,
  restrictOnly = null,
  strictContext = false,
  failContextRegistrations = 0,
  failContexts = [],
} = {}) {
  const seen = {
    restrict: [], guard: [], sections: [], contexts: [], releases: [],
    hidden: new Set(), guards: new Map(),
    available: initialTools ? new Set(initialTools) : null,
    failContextRegistrations,
    failContexts: [...failContexts],
  };
  const tools = {
    restrict({ deny }) {
      seen.restrict.push([...deny]);
      const added = [];
      if (restrictWorks) {
        for (const name of deny) {
          if (restrictOnly && !restrictOnly.includes(name)) continue;
          if (seen.available && !seen.available.has(name)) continue;
          if (!seen.hidden.has(name)) { seen.hidden.add(name); added.push(name); }
        }
      }
      const dispose = () => {
        for (const name of added) seen.hidden.delete(name);
        seen.releases.push("restrict");
      };
      return dispose;
    },
    get(name, viewer) {
      if (viewer !== agent) throw new Error("viewer required");
      if (seen.hidden.has(name)) return undefined;
      if (seen.available && !seen.available.has(name)) return undefined;
      return { name };
    },
    guard(fn) {
      const id = seen.guard.length;
      seen.guard.push(fn);
      seen.guards.set(id, fn);
      return () => { seen.guards.delete(id); seen.releases.push(`guard:${id}`); };
    },
    checkGuards({ name }) {
      if (!checkWorks) return undefined;
      for (const fn of seen.guards.values()) {
        const verdict = fn({ name });
        if (verdict) return verdict;
      }
      return undefined;
    },
  };
  if (!guardWorks) delete tools.guard;
  const prompt = {
    getSectionOrder(token) { assert.equal(token, "TOOL_GOAL"); return 2400; },
    section(definition) {
      seen.sections.push(definition);
      return () => { seen.releases.push("prompt"); };
    },
    context(definition) {
      if (seen.failContextRegistrations > 0) {
        seen.failContextRegistrations -= 1;
        throw new Error("transient prompt context failure");
      }
      if (seen.failContexts.length && seen.failContexts[0] === definition.name) {
        seen.failContexts.shift();
        throw new Error("transient named prompt context failure");
      }
      if (strictContext && seen.contexts.some((item) => item.name === definition.name)) {
        throw new Error(`prompt context "${definition.name}" is already registered in this scope`);
      }
      seen.contexts.push(definition);
      return () => {
        const index = seen.contexts.indexOf(definition);
        if (index >= 0) seen.contexts.splice(index, 1);
        seen.releases.push("context");
      };
    },
  };
  const agent = {
    id: sessionId,
    session: { id: sessionId },
    ctx: { tools, ...(withPrompt ? { systemPrompt: prompt } : {}) },
  };
  return { agent, seen };
}

function guardVerdictFor(seen, name) {
  for (const fn of seen.guards.values()) {
    const verdict = fn({ name });
    if (verdict) return verdict;
  }
  return undefined;
}

function makePolicy(agentState, agent, seen, enginePatch = {}) {
  const active = new Set(agentState.active || []);
  const agents = {
    list: () => [...(agentState.live || []), agent],
    get: (sessionId) => (sessionId === agent.id || (agentState.bySession || {})[sessionId] === agent ? agent : undefined),
  };
  const engine = { isActiveProjectOwnerSession: (sessionId) => active.has(sessionId), ...(enginePatch || {}) };
  const logs = [];
  const policy = createProjectOwnerGoalPolicy({
    ctx: { agents }, engine, logger: (line) => logs.push(line), now: () => new Date("2026-12-21T15:00:00Z"),
  });
  return { policy, active, agents, logs, engine };
}

function removeContext(seen, name) {
  const index = seen.contexts.findIndex((item) => item.name === name);
  if (index >= 0) seen.contexts.splice(index, 1);
}

function withoutValuesReferenceRule(text) {
  return String(text).split("\n").filter((line) => !line.startsWith("8. 价值观与带人参考（可选）：")).join("\n");
}

function withoutRoleReadingRequirement(text) {
  return String(text).split("\n").filter((line) => line !== PROJECT_OWNER_ROLE_READING_REQUIREMENT).join("\n");
}

test("goal deny list is unchanged and the surface only hides goal + blocking tools", () => {
  assert.ok(Object.isFrozen(PROJECT_OWNER_GOAL_DENIED_TOOLS));
  assert.deepEqual(PROJECT_OWNER_GOAL_DENIED_TOOLS, ["get_goal", "create_goal", "update_goal"]);
  assert.equal(PROJECT_OWNER_GOAL_PROMPT_SECTION, "tool:goal");

  assert.deepEqual(ALL_DENIED.filter((name) => PROJECT_OWNER_GOAL_DENIED_TOOLS.includes(name)), [...PROJECT_OWNER_GOAL_DENIED_TOOLS]);
  assert.deepEqual(PROJECT_OWNER_BLOCKING_TOOL_NAMES, ["ask_user_question"], "长跑负责人不能有阻塞式提问工具");
});

test("installProjectOwnerGoalSurface hides goal + blocking tools on the agent scope and shadows only its goal prompt", () => {
  const { agent, seen } = makeAgent("project-owner-1");
  const receipt = installProjectOwnerGoalSurface(agent);
  assert.equal(receipt.ok, true);
  assert.equal(receipt.scope, "project-owner-agent");
  assert.equal(receipt.method, "tools.restrict");
  assert.equal(receipt.mechanism, "tools.restrict");
  assert.deepEqual(seen.restrict, [ALL_DENIED]);
  assert.deepEqual(receipt.denied, ALL_DENIED);
  assert.deepEqual(receipt.verifiedAbsent, ALL_DENIED);
  assert.deepEqual(receipt.guarded, []);
  assert.equal(receipt.promptShadow.ok, true);
  assert.equal(seen.sections.length, 1);
  assert.deepEqual(seen.sections[0], { name: "tool:goal", order: 2400, text: "" });
  assert.equal(Object.keys(receipt).includes("disposers"), false, "receipt 可序列化，不夹带 disposer");
});

test("active 项目负责人 get the always-on management baseline as a required agent-scoped context", () => {
  const { agent, seen } = makeAgent("project-owner-management-baseline");
  const receipt = installProjectOwnerGoalSurface(agent);
  assert.equal(receipt.ok, true);
  assert.deepEqual(receipt.managementGuidance, {
    ok: true, applied: true, reason: null, context: PROJECT_OWNER_MANAGEMENT_BASELINE_CONTEXT,
    order: PROJECT_OWNER_MANAGEMENT_BASELINE_ORDER, chars: PROJECT_OWNER_MANAGEMENT_BASELINE_TEXT.length,
  });
  assert.deepEqual(receipt.valuesGuidance, {
    ok: true, applied: true, reason: null, context: PROJECT_OWNER_VALUES_BASELINE_CONTEXT,
    order: PROJECT_OWNER_VALUES_BASELINE_ORDER, dynamic: true,
  });
  assert.equal(seen.contexts.length, 3);
  assert.deepEqual(seen.contexts[0], {
    name: PROJECT_OWNER_MANAGEMENT_BASELINE_CONTEXT,
    order: PROJECT_OWNER_MANAGEMENT_BASELINE_ORDER,
    text: PROJECT_OWNER_MANAGEMENT_BASELINE_TEXT,
    interpolate: false,
    required: true,
  });
  assert.equal(seen.contexts[1].name, PROJECT_OWNER_VALUES_BASELINE_CONTEXT);
  assert.equal(seen.contexts[1].order, PROJECT_OWNER_VALUES_BASELINE_ORDER);
  assert.equal(seen.contexts[1].interpolate, false);
  assert.equal(seen.contexts[1].required, true);
  assert.equal(typeof seen.contexts[1].text, "function", "价值观常驻 context 必须每次组装现读");
  assert.equal(seen.contexts[1].text(), valuesRoleBlock("projectOwner"));
  assert.ok(seen.contexts[1].text().includes("- 第一性原理：从目标和约束推导，不照抄惯例"));
  assert.equal(seen.contexts[1].text().includes("可观察行为"), false, "角色价值观默认只注入 core 短句");
  assert.equal(seen.contexts[1].text().includes(PROJECT_OWNER_VALUES_REFERENCE), false,
    "带人参考归管理基线/旧 surface 补装，新装价值观 context 不重复堆");
  assert.equal(seen.contexts[1].text().includes(PROJECT_OWNER_ROLE_READING_REQUIREMENT), false,
    "先读 skill/不埋头执行的要求归管理基线，新装的价值观 context 不重复堆");
  const roleIndex = PROJECT_OWNER_MANAGEMENT_BASELINE_TEXT.indexOf(PROJECT_OWNER_ROLE_READING_REQUIREMENT);
  const firstRuleIndex = PROJECT_OWNER_MANAGEMENT_BASELINE_TEXT.indexOf("1. 观察再定向");
  assert.ok(roleIndex > 0 && roleIndex < firstRuleIndex, "先读配套 skill 的要求必须在管理基线开头显眼位置，不在末尾");
  assert.equal(PROJECT_OWNER_MANAGEMENT_BASELINE_TEXT.split(PROJECT_OWNER_ROLE_READING_REQUIREMENT).length - 1, 1,
    "先读 skill 要求只出现一次");
  for (const phrase of [
    "开始项目/任务管理前", "配套的 `agent-cluster` skill（角色手册）", "按手册使用治理工具推进",
    "项目负责人", "负责目标、边界、拆解、交办、复核、收口",
    "是否派工只看一条：这项工作是否形成需独立交付或复核的执行成果，或属于生产/不可逆变更",
    "否且属于对话、负责人保留动作、一步轻量动作或无语义小修就直接做",
    "安全/授权不清直接停问",
  ]) assert.ok(PROJECT_OWNER_ROLE_READING_REQUIREMENT.includes(phrase), "负责人先读 skill 要求缺少关键语义：" + phrase);
  assert.equal(PROJECT_OWNER_ROLE_READING_REQUIREMENT.includes("普通只读快查"), false, "旧快查边界文案已移除");
  for (const stale of ["5 分钟内", "没有亲办例外", "其他一律派工"]) {
    assert.equal(PROJECT_OWNER_ROLE_READING_REQUIREMENT.includes(stale), false, `旧亲办口径不应回流：${stale}`);
  }
  assert.equal(seen.contexts[2].name, STANDING_RULES_CONTEXT_NAME);
  assert.equal(seen.contexts[2].order, STANDING_RULES_CONTEXT_ORDER);
  assert.equal(seen.contexts[2].required, true);
  assert.equal(seen.contexts[2].text(), standingRulesPromptBlock());
  assert.equal(seen.contexts[2].text().split("\n").length, 2, "常驻红线 prompt 块固定两行");
  assert.equal(seen.contexts[2].text().includes("不是技术拦截"), false, "定位说明不进 prompt");
  assert.equal(seen.contexts[2].text().includes("效力："), false, "效力说明不进 prompt");
  for (const phrase of [
    "公开治理工具只有五件",
    "`cluster_user_action` 让你理解用户本轮意图后提交人工裁决/控制",
    "用 `cluster_task list/view` 读项目目标",
    "生产者交付的 delivered、completed、自报与忙碌都不是验收",
    "复杂异构规划先用 `plan` 交给项目内团队，再 `start(planId)` 启用已复核规划",
    "verified 才使小项完成并解锁下游",
    "accepted 只用于项目/阶段最终结果或明确真人关口",
    "常驻团队只用 `cluster_team` 的 hire/list/resize/fire",
    "项目卡 northStars/funnel：上岗、接手或目标/范围/阶段变化时",
    "无既有种子首报创建，未提供字段保留",
    "成功回执给出当前值供核对",
    "仅当前工作区在岗 primary 项目负责人可写，其他角色与常驻 Leader 不写",
    "`boundary`（普通单件/工作池用 `writeScope`/`maxTokens`/`deadlineAt`",
    "`workerLimit`",
    "**判据：是否形成需独立交付或复核的执行成果，或属于生产/不可逆变更？**",
    "是 → 拆解派工（代码/报告/分析、多步/跨文件、批量、独立复核、生产/不可逆变更）",
    "对话、负责人保留动作、一步轻量动作、无语义小修直接做",
    "回复/澄清/汇报/请求审批/验收或拒收/传达停止或转向",
    "定界/派工/收口、项目卡/指标、团队 hire/resize/fire、`cluster_user_action` 关口提交、独立复核后的验收决定",
    "用户本轮明确授权、收件方和内容确定的单条 IM 发送或回复、内部单条协调/纠偏、单次状态/字段查询、任务/子代理/定时器单次启停取消、派工/汇报前的一两步清单核对",
    "仅改笔误/格式/断链，不改字段/权限/审批/独立复核/停止判断",
    "安全/授权不清 → 停下问，不猜、不代签；拿不准是否需独立交付 → 按派工",
    "可直接做的例外只限用户本轮明确授权、收件方和内容确定的一条",
    "对本人通知按第 9 条",
    "单条授权不产生额外联系权",
    "用户本轮已明确收件方和内容的批量发送，仍按执行工作派工，不再重复请示，也不得扩群或改文",
    "直接改完发/不用问”只免确认，不免拆解、派工和独立复核",
    "生产/不可逆变更任务书写清风险、回滚/止损、负责人、ETA/恢复条件",
    "需要真人决策时可以问，但提问不停止其他工作",
    "只挂起依赖该决定的分支，其余已授权且可独立推进的工作照常派工/执行",
    "不暂停整个任务、不轮询等回复",
    "只有所有可推进分支完成或受阻、仅剩该决定时才整体等待",
    "`high_risk`/`project_final` 等关口只在需要的任务/分支上挂，不把无关工作一起挂住",
    "复盘中把有效做法写回角色方法或项目 skill，按内置沉淀指南过 bench",
    "9. 汇报与人类注意力",
    "不是给人类的即时通知",
    "常规进展、开工/派活/排队/预算提示留在 digest/inbox",
    "不主动逐条转述给人类",
    "P0（含线上红线、新确认高危实证）、待决策、硬阻断",
    "即时通知渠道",
    "用户本人在当前会话中明确要求将某类通知（如发现新情况）通过指定 IM 渠道发给其本人的",
    "由你按事件触发、无需每次重问",
    "未指定或未配置时留在本会话/工作台",
    "池项自动独立复核",
    "campaign 按 verify/verifyPrompt",
  ]) assert.ok(PROJECT_OWNER_MANAGEMENT_BASELINE_TEXT.includes(phrase), phrase);
  const stopLine = PROJECT_OWNER_MANAGEMENT_BASELINE_TEXT.split("\n").find((line) => line.startsWith("7. "));
  assert.ok(stopLine?.includes("生产/不可逆变更任务书写清风险、回滚/止损、负责人、ETA/恢复条件"),
    "生产/不可逆变更任务书要求应放在第 7 条边界与停止");
  assert.ok(stopLine?.includes("需要真人决策时可以问，但提问不停止其他工作"), "可问但非阻塞规则应放在第 7 条边界与停止");
  assert.ok(stopLine?.includes("只挂起依赖该决定的分支"), "第 7 条应写明只挂起依赖该决定的分支");
  assert.equal(PROJECT_OWNER_MANAGEMENT_BASELINE_TEXT.includes("普通只读快查"), false, "基线旧快查边界文案已移除");
  assert.ok(PROJECT_OWNER_MANAGEMENT_BASELINE_TEXT.includes("8. 价值观与带人参考（可选）：" + PROJECT_OWNER_VALUES_REFERENCE));
  for (const phrase of ["派工任务书只写任务、输入、doneWhen、写域、证据格式与停止边界", "不手抄价值观", "project-owner-ops.md"]) {
    assert.ok(PROJECT_OWNER_VALUES_REFERENCE.includes(phrase), "负责人带人参考缺少：" + phrase);
  }
  for (const stale of ["原样带上", "宣贯", "带人短训", "5–10 分钟", "原文原样"]) {
    assert.equal(PROJECT_OWNER_VALUES_REFERENCE.includes(stale), false, `带人参考不应残留：${stale}`);
  }
  for (const stale of [
    "最终接受只认真人",
    "当前未接通",
    "当前交付后不会自动触发独立复核",
    "当前未完整强制时靠你守住",
    "maxWallMs",
    "先查项目卡",
    "回读项目首页/工作台",
    "每队 4 worker",
    "5 分钟内",
    "没有亲办例外",
    "都不是例外",
    "先停手",
    "自办窗口",
    "用户说“直接改完发/不用问”只表示不用等确认",
  ]) assert.equal(PROJECT_OWNER_MANAGEMENT_BASELINE_TEXT.includes(stale), false, `不应残留旧话术：${stale}`);
});

test("a missing systemPrompt context fails the owner surface closed instead of silently skipping the management baseline", () => {
  const { agent } = makeAgent("project-owner-no-management-baseline", { withPrompt: false });
  const receipt = installProjectOwnerGoalSurface(agent);
  assert.equal(receipt.ok, false);
  assert.equal(receipt.reason, "management_baseline_unavailable");
  assert.equal(receipt.managementGuidance.ok, false);
  assert.equal(receipt.managementGuidance.applied, false);
  assert.equal(receipt.managementGuidance.reason, "system_prompt_unavailable");
  assert.equal(receipt.valuesGuidance.ok, false);
  assert.equal(receipt.valuesGuidance.reason, "system_prompt_unavailable");
});

test("active owner registry hides goal + blocking tools while all five public tools stay visible", () => {
  const initialTools = [
    ...new Set([
      ...ENTRY_AND_TRANSPORT_TOOLS,
      ...PROJECT_OWNER_GOAL_DENIED_TOOLS,
      ...PROJECT_OWNER_BLOCKING_TOOL_NAMES,
    ]),
  ];
  const { agent, seen } = makeAgent("project-owner-visible-surface", { initialTools });
  const receipt = installProjectOwnerGoalSurface(agent);
  assert.equal(receipt.ok, true);
  assert.deepEqual(receipt.verifiedAbsent, ALL_DENIED);

  for (const name of ALL_DENIED) {
    assert.equal(seen.hidden.has(name), true, `${name} must be restricted on the owner scope`);
    assert.equal(agent.ctx.tools.get(name, agent), undefined, `${name} must not resolve for the owner`);
  }
  for (const name of ENTRY_AND_TRANSPORT_TOOLS.filter((item) => initialTools.includes(item))) {
    assert.equal(seen.hidden.has(name), false, `${name} must not be restricted`);
    assert.deepEqual(agent.ctx.tools.get(name, agent), { name }, `${name} must stay visible`);
  }
});

test("guard fallback uses a distinct blocking-tool denial reason", () => {
  const { agent, seen } = makeAgent("project-owner-owner", { restrictWorks: false });
  const receipt = installProjectOwnerGoalSurface(agent);
  assert.equal(receipt.ok, true);
  assert.equal(receipt.method, "tools.restrict+guard");
  assert.equal(receipt.mechanism, "tools.restrict+guard");
  assert.deepEqual(receipt.verifiedAbsent, []);
  assert.deepEqual(receipt.guarded, ALL_DENIED);
  assert.equal(seen.restrict.length, 1);
  assert.equal(seen.guard.length, ALL_DENIED.length);
  assert.equal(receipt.promptShadow.ok, true);

  for (const name of PROJECT_OWNER_GOAL_DENIED_TOOLS) {
    const verdict = guardVerdictFor(seen, name);
    assert.equal(verdict && verdict.reason, projectOwnerGoalDeniedReason(name));
  }
  for (const name of PROJECT_OWNER_BLOCKING_TOOL_NAMES) {
    const verdict = guardVerdictFor(seen, name);
    assert.equal(verdict && verdict.reason, projectOwnerBlockingToolDeniedReason(name));
    assert.notEqual(verdict.reason, projectOwnerGoalDeniedReason(name));
  }
  for (const name of ENTRY_AND_TRANSPORT_TOOLS) {
    assert.equal(guardVerdictFor(seen, name), undefined, `${name} must not be guarded`);
  }
});

test("installProjectOwnerGoalSurface fails closed when a still-visible blocking tool cannot be guard-verified", () => {
  const { agent, seen } = makeAgent("project-owner-legacy-unverified", {
    restrictOnly: PROJECT_OWNER_GOAL_DENIED_TOOLS,
    guardWorks: false,
  });
  const receipt = installProjectOwnerGoalSurface(agent);
  assert.equal(receipt.ok, false);
  assert.equal(receipt.reason, "goal_surface_unverified");
  assert.equal(receipt.method, "none");
  assert.equal(receipt.mechanism, "none");
  assert.deepEqual(receipt.verifiedAbsent, PROJECT_OWNER_GOAL_DENIED_TOOLS);
  assert.deepEqual(receipt.stillVisible, [...PROJECT_OWNER_BLOCKING_TOOL_NAMES]);
  assert.deepEqual(receipt.guarded, []);
  assert.deepEqual(receipt.unguarded, [...PROJECT_OWNER_BLOCKING_TOOL_NAMES]);
  assert.equal(seen.hidden.has("ask_user_question"), false);
});

test("installProjectOwnerGoalSurface fails closed when no denied tool can be guard-verified", () => {
  const { agent } = makeAgent("project-owner-no-guard", { restrictWorks: false, guardWorks: false });
  const receipt = installProjectOwnerGoalSurface(agent);
  assert.equal(receipt.ok, false);
  assert.equal(receipt.reason, "goal_surface_unverified");
  assert.equal(receipt.method, "none");
  assert.equal(receipt.mechanism, "none");
  assert.deepEqual(receipt.unguarded, ALL_DENIED);
  assert.deepEqual(receipt.guarded, []);
});

test("policy installs once per live agent, ignores ordinary agents, and release restores tools when the owner is no longer active", () => {
  const { agent, seen } = makeAgent("project-owner-2");
  const state = { active: ["project-owner-2"], live: [agent] };
  const { policy, active } = makePolicy(state, agent, seen);
  const first = policy.installAgent(agent);
  assert.equal(first.ok, true);
  assert.equal(first.installed, true);
  assert.equal(first.method, "tools.restrict");
  assert.equal(seen.restrict.length, 1);
  assert.deepEqual(seen.restrict[0], ALL_DENIED);
  const again = policy.installAgent(agent);
  assert.equal(again, first, "same live agent must not stack another restrict layer");
  assert.equal(seen.restrict.length, 1);
  assert.equal(policy.beforeStep(agent).ok, true);
  assert.equal(seen.restrict.length, 1, "pre-step is a backstop, not a re-install loop");
  assert.deepEqual(agent.ctx.tools.get("cluster_task", agent), { name: "cluster_task" });
  assert.equal(agent.ctx.tools.get("get_goal", agent), undefined);

  active.clear();
  const released = policy.beforeStep(agent);
  assert.deepEqual(released, { ok: true, active: false });
  assert.ok(seen.releases.includes("restrict"));
  assert.ok(seen.releases.includes("prompt"));
  assert.ok(seen.releases.includes("context"));
  assert.equal(seen.hidden.size, 0);
  assert.deepEqual(agent.ctx.tools.get("ask_user_question", agent), { name: "ask_user_question" });
  assert.deepEqual(agent.ctx.tools.get("get_goal", agent), { name: "get_goal" });
  assert.equal(policy.installAgent(agent).installed, false, "a non-owner agent is not restricted again");
});

test("policy installs only active owners during sweep; ordinary agents stay untouched and agent/created is idempotent", () => {
  const ordinary = makeAgent("ordinary", {
    initialTools: [...ALL_DENIED, ...ENTRY_AND_TRANSPORT_TOOLS],
  });
  const active = makeAgent("project-owner-new");
  const state = { active: ["project-owner-new"], live: [ordinary.agent] };
  const { policy } = makePolicy(state, active.agent, active.seen);
  const swept = policy.sweep();
  assert.equal(swept.scanned, 2);
  assert.equal(ordinary.seen.restrict.length, 0);
  assert.equal(ordinary.seen.guard.length, 0);
  assert.deepEqual(ordinary.agent.ctx.tools.get("cluster_task", ordinary.agent), { name: "cluster_task" });
  assert.deepEqual(ordinary.agent.ctx.tools.get("get_goal", ordinary.agent), { name: "get_goal" });
  assert.equal(active.seen.restrict.length, 1);
  assert.equal(active.seen.restrict.length, 1);
  const created = policy.onAgentCreated(active.agent);
  assert.ok(created);
  assert.equal(active.seen.restrict.length, 1, "created + sweep are idempotent on same agent object");
});

test("a failed restriction makes pre-step reject that owner instead of silently allowing the old surface", () => {
  const { agent } = makeAgent("project-owner-bad", { restrictWorks: false, guardWorks: false });
  const state = { active: ["project-owner-bad"], live: [agent] };
  const { policy } = makePolicy(state, agent);
  const gate = policy.beforeStep(agent);
  assert.equal(gate.ok, false);
  assert.equal(gate.reject, true);
  assert.equal(gate.receipt.ok, false);
  assert.equal(gate.receipt.reason, "goal_surface_unverified");
});

test("installBySession resolves a live agent through the agents service", () => {
  const { agent, seen } = makeAgent("project-owner-session");
  const state = { active: ["project-owner-session"], live: [] };
  const { policy } = makePolicy(state, agent);
  const receipt = policy.installBySession("project-owner-session");
  assert.equal(receipt.installed, true);
  assert.equal(seen.restrict.length, 1);
  assert.deepEqual(seen.restrict[0], ALL_DENIED);
  assert.equal(policy.installBySession("missing").reason, "agent_not_live");
});


// ---------------------------------------------------------------------------
// 2026-12-22 热重载回归：旧实例 effects 残留 / 新实例 install 幂等 / 失败可重试
// ---------------------------------------------------------------------------

test("reload: dispose releases live-agent effects, so the next policy installs cleanly and pre-step enters", async () => {
  const { agent, seen } = makeAgent("project-owner-hot-reload", { strictContext: true });
  const state = { active: ["project-owner-hot-reload"], live: [agent] };
  const first = makePolicy(state, agent, seen);
  const installed = first.policy.installAgent(agent);
  assert.equal(installed.ok, true);
  assert.equal(seen.hidden.size, ALL_DENIED.length);
  assert.equal(seen.contexts.length, 3);
  assert.equal(seen.sections.length, 1);

  const disposed = first.policy.dispose();
  assert.deepEqual(disposed, { ok: true, released: 1 });
  assert.equal(seen.hidden.size, 0);
  assert.ok(seen.releases.includes("restrict"));
  assert.ok(seen.releases.includes("context"));
  assert.ok(seen.releases.includes("prompt"));
  assert.deepEqual(first.policy.dispose(), { ok: true, released: 0 }, "dispose is idempotent");

  const second = makePolicy(state, agent, seen);
  let nextCalls = 0;
  const decision = await runProjectOwnerPreStep({}, { agent, messages: [] }, async () => {
    nextCalls += 1;
    return { kind: "enter" };
  }, second.policy);
  assert.deepEqual(decision, { kind: "enter" });
  assert.equal(nextCalls, 1, "pre-step must enter the model step after reload, not reject");
  assert.equal(seen.restrict.length, 2);
  assert.equal(seen.contexts.length, 3, "disposed contexts were released and the new policy registered each baseline exactly once");
  assert.equal(seen.hidden.size, ALL_DENIED.length);
  second.policy.dispose();
  assert.equal(seen.hidden.size, 0);
});

test("reload: a new policy adopts a live surface when the old instance never released it", () => {
  const { agent, seen } = makeAgent("project-owner-adopt", { strictContext: true });
  const state = { active: ["project-owner-adopt"], live: [agent] };
  const first = makePolicy(state, agent, seen);
  assert.equal(first.policy.installAgent(agent).ok, true);

  const second = makePolicy(state, agent, seen);
  const gate = second.policy.beforeStep(agent);
  assert.equal(gate.ok, true);
  assert.equal(gate.reject, undefined);
  assert.equal(gate.receipt.installed, true);
  assert.equal(seen.restrict.length, 1, "adoption must not stack a second restrict layer");
  assert.equal(seen.sections.length, 1, "adoption must not shadow the goal prompt twice");
  assert.equal(seen.contexts.length, 3, "adoption must not attempt duplicate baseline contexts");
  assert.equal(seen.contexts.filter((item) => item.name === PROJECT_OWNER_MANAGEMENT_BASELINE_CONTEXT).length, 1);
  assert.equal(seen.contexts.filter((item) => item.name === PROJECT_OWNER_VALUES_BASELINE_CONTEXT).length, 1);
  assert.equal(seen.contexts.filter((item) => item.name === STANDING_RULES_CONTEXT_NAME).length, 1);

  // 旧实例迟到的 dispose 不得拆掉新实例接管的 surface。
  assert.deepEqual(first.policy.dispose(), { ok: true, released: 0 });
  assert.equal(seen.hidden.size, ALL_DENIED.length);
  assert.equal(second.policy.beforeStep(agent).ok, true);

  assert.deepEqual(second.policy.dispose(), { ok: true, released: 1 });
  assert.equal(seen.hidden.size, 0);
  assert.ok(seen.releases.includes("context"));
});

test("reload: pre-fix surface (management only) is adopted, gets the current values short block and standing rules, and pre-step enters", () => {
  // 修复前的插件在 HMR 后没有交出旧 disposer；模拟活 agent 上只剩已生效的旧 surface。
  const { agent, seen } = makeAgent("project-owner-legacy", { strictContext: true });
  const oldDisposers = [];
  const legacy = installProjectOwnerGoalSurface(agent, { remember: (disposer) => oldDisposers.push(disposer) });
  assert.equal(legacy.ok, true);
  assert.equal(seen.contexts.length, 3);
  // 去掉旧版没有的价值观/红线 context，并把管理基线还原成不含先读 skill/带人参考第 8 条的旧文本。
  removeContext(seen, PROJECT_OWNER_VALUES_BASELINE_CONTEXT);
  removeContext(seen, STANDING_RULES_CONTEXT_NAME);
  assert.equal(seen.contexts.length, 1);
  const legacyManagement = seen.contexts.find((item) => item.name === PROJECT_OWNER_MANAGEMENT_BASELINE_CONTEXT);
  assert.ok(legacyManagement);
  legacyManagement.text = withoutValuesReferenceRule(withoutRoleReadingRequirement(legacyManagement.text));
  assert.equal(legacyManagement.text.includes(PROJECT_OWNER_ROLE_READING_REQUIREMENT), false, "模拟旧管理基线没有先读 skill 要求");

  const state = { active: ["project-owner-legacy"], live: [agent] };
  const { policy } = makePolicy(state, agent, seen);
  const gate = policy.beforeStep(agent);
  assert.equal(gate.ok, true, JSON.stringify(gate.receipt || gate));
  assert.equal(gate.reject, undefined);
  assert.equal(gate.receipt.managementGuidance.adopted, true);
  assert.equal(gate.receipt.managementGuidance.ok, true);
  assert.equal(gate.receipt.valuesGuidance.ok, true);
  assert.equal(gate.receipt.valuesGuidance.applied, true);
  assert.equal(gate.receipt.valuesGuidance.adopted, undefined, "旧 surface 没有 values context，必须真正补装");
  assert.equal(gate.receipt.standingRulesGuidance.ok, true);
  assert.equal(gate.receipt.standingRulesGuidance.applied, true);
  assert.equal(gate.receipt.standingRulesGuidance.adopted, undefined, "旧 surface 没有红线 context，必须真正补装");
  assert.equal(gate.receipt.ok, true);
  assert.equal(seen.contexts.length, 3);
  assert.equal(seen.contexts.filter((item) => item.name === PROJECT_OWNER_MANAGEMENT_BASELINE_CONTEXT).length, 1);
  assert.equal(seen.contexts.filter((item) => item.name === PROJECT_OWNER_VALUES_BASELINE_CONTEXT).length, 1);
  assert.equal(seen.contexts.filter((item) => item.name === STANDING_RULES_CONTEXT_NAME).length, 1);
  const valuesContext = seen.contexts.find((item) => item.name === PROJECT_OWNER_VALUES_BASELINE_CONTEXT);
  const valuesText = valuesContext.text();
  assert.ok(valuesText.includes(valuesRoleBlock("projectOwner")), "补装 context 正文应含当前角色 core 短句");
  assert.equal(valuesText.includes("【共同行为准则 · 全员基线】"), false, "不再注入完整六条基线");
  assert.ok(valuesText.includes(PROJECT_OWNER_ROLE_READING_REQUIREMENT), "旧 surface 的在岗负责人补拿先读 skill/不埋头执行要求");
  assert.equal(valuesText.split(PROJECT_OWNER_ROLE_READING_REQUIREMENT).length - 1, 1, "先读 skill 要求只出现一次");
  assert.ok(valuesText.indexOf(PROJECT_OWNER_ROLE_READING_REQUIREMENT) < valuesText.indexOf("【行为准则】"),
    "补装的先读 skill 要求放在该 context 开头，不埋在末尾");
  assert.ok(valuesText.includes(PROJECT_OWNER_VALUES_REFERENCE), "旧 surface 的在岗负责人补拿可选带人参考");
  assert.equal(valuesText.split(PROJECT_OWNER_VALUES_REFERENCE).length - 1, 1, "带人参考只出现一次");
  const standingContext = seen.contexts.find((item) => item.name === STANDING_RULES_CONTEXT_NAME);
  assert.equal(standingContext.text(), standingRulesPromptBlock(), "补装红线 context 使用两行短块");
  assert.equal(seen.hidden.size, ALL_DENIED.length, "the strict pre-existing restriction remains in force");

  // 新策略接管后，后续 pre-step 走缓存，不重复注册/报错。
  const again = policy.beforeStep(agent);
  assert.equal(again.ok, true);
  assert.equal(again.receipt, gate.receipt);
  policy.dispose();
  // 旧实例遗留的 effects 由测试清理（生产上随宿主重启或 agent 销毁回收）。
  for (const dispose of oldDisposers.reverse()) if (typeof dispose === "function") dispose();
  assert.equal(seen.contexts.length, 0);
  assert.equal(seen.hidden.size, 0);
});

test("owner values baseline context reads default then saved custom cards on the next assembly without reinstalling", () => {
  const { agent, seen } = makeAgent("project-owner-values-live", { strictContext: true });
  const state = { active: ["project-owner-values-live"], live: [agent] };
  let current;
  const { policy, engine } = makePolicy(state, agent, seen, {
    valuesItemsForPrompt: () => current,
  });
  const receipt = policy.installAgent(agent);
  assert.equal(receipt.ok, true);
  assert.equal(receipt.valuesGuidance.dynamic, true);
  const valuesContext = seen.contexts.find((item) => item.name === PROJECT_OWNER_VALUES_BASELINE_CONTEXT);
  assert.ok(valuesContext);
  assert.equal(valuesContext.text(), valuesRoleBlock("projectOwner"), "默认覆盖层为空时现读内置 core 短句");

  const firstCustom = defaultValuesCards();
  firstCustom[0].name = "实事求证";
  firstCustom[0].core = "证据完备再下结论";
  firstCustom[0].behaviors = ["先列回读证据，再给结论"];
  firstCustom[0].counter = "先下结论再补依据";
  current = firstCustom;
  assert.equal(valuesContext.text(), valuesRoleBlock("projectOwner", { cards: firstCustom }), "保存自定义六卡后下一次组装现读新值");

  const secondCustom = JSON.parse(JSON.stringify(firstCustom));
  secondCustom[1].name = "追源求证";
  current = secondCustom;
  assert.equal(valuesContext.text(), valuesRoleBlock("projectOwner", { cards: secondCustom }), "再次保存后同一 context 继续现读，不靠重装");
  assert.equal(seen.contexts.length, 3, "刷新只换文本，不重复注册 context");
  assert.equal(seen.restrict.length, 1, "刷新不叠 restrict 层");

  engine.valuesItemsForPrompt = () => { throw new Error("overrides unavailable"); };
  assert.equal(valuesContext.text(), valuesRoleBlock("projectOwner"), "覆盖层读取失败时回退内置 core 短句，不返回空提示");
  policy.dispose();
});

test("values baseline registration failure fails the owner step closed, releases partial effects, and succeeds on retry", () => {
  const { agent, seen } = makeAgent("project-owner-values-retry", {
    strictContext: true,
    failContexts: [PROJECT_OWNER_VALUES_BASELINE_CONTEXT],
  });
  const state = { active: ["project-owner-values-retry"], live: [agent] };
  const { policy, logs } = makePolicy(state, agent, seen);
  const failed = policy.beforeStep(agent);
  assert.equal(failed.ok, false);
  assert.equal(failed.reject, true);
  assert.equal(failed.receipt.ok, false);
  assert.equal(failed.receipt.reason, "values_baseline_unavailable");
  assert.equal(failed.receipt.managementGuidance.ok, true);
  assert.equal(failed.receipt.valuesGuidance.ok, false);
  assert.equal(failed.receipt.installed, false);
  assert.equal(seen.contexts.length, 0, "management context must be released with the half-installed surface");
  assert.equal(seen.hidden.size, 0, "restrict must be released with the half-installed surface");
  assert.ok(logs.some((line) => line.includes("projectOwner values baseline unavailable")), "values failure must be logged");

  const retried = policy.beforeStep(agent);
  assert.equal(retried.ok, true, JSON.stringify(retried.receipt || retried));
  assert.equal(retried.receipt.installed, true);
  assert.equal(seen.contexts.length, 3);
  assert.equal(seen.hidden.size, ALL_DENIED.length);
  assert.ok(seen.contexts.some((item) => item.name === PROJECT_OWNER_VALUES_BASELINE_CONTEXT));
  policy.dispose();
  assert.equal(seen.contexts.length, 0);
  assert.equal(seen.hidden.size, 0);
});

test("reload: a shared legacy surface without values guidance gets the live values context added without ownership churn", () => {
  const { agent, seen } = makeAgent("project-owner-shared-legacy-values", { strictContext: true });
  const state = { active: ["project-owner-shared-legacy-values"], live: [agent] };
  const first = makePolicy(state, agent, seen);
  const installed = first.policy.installAgent(agent);
  assert.equal(installed.ok, true);
  assert.equal(seen.contexts.length, 3);

  // 模拟旧策略留下的共享登记、旧管理基线和缺失的价值观 context。
  const registry = globalThis[PROJECT_OWNER_SURFACE_REGISTRY];
  assert.ok(registry instanceof WeakMap);
  const shared = registry.get(agent);
  assert.ok(shared, "policy must keep its shared live registration");
  removeContext(seen, PROJECT_OWNER_VALUES_BASELINE_CONTEXT);
  delete shared.receipt.valuesGuidance;
  removeContext(seen, STANDING_RULES_CONTEXT_NAME);
  delete shared.receipt.standingRulesGuidance;
  const management = seen.contexts.find((item) => item.name === PROJECT_OWNER_MANAGEMENT_BASELINE_CONTEXT);
  assert.ok(management);
  management.text = withoutValuesReferenceRule(withoutRoleReadingRequirement(management.text));
  assert.equal(management.text.includes(PROJECT_OWNER_ROLE_READING_REQUIREMENT), false, "模拟旧共享登记没有先读 skill 要求");

  const custom = defaultValuesCards();
  custom[4].name = "勤俭有度";
  custom[4].core = "算清单位经济再续跑";
  custom[4].behaviors = ["每批先看单位经济与边际收益"];
  custom[4].counter = "跑完才看总量";
  const second = makePolicy(state, agent, seen, { valuesItemsForPrompt: () => custom });
  const gate = second.policy.beforeStep(agent);
  assert.equal(gate.ok, true, JSON.stringify(gate.receipt || gate));
  assert.equal(gate.reject, undefined);
  assert.equal(gate.receipt.ok, true);
  assert.equal(gate.receipt.valuesGuidance.ok, true);
  assert.equal(gate.receipt.valuesGuidance.applied, true);
  assert.equal(gate.receipt.valuesGuidance.adopted, undefined, "missing values context must be installed, not assumed");
  assert.equal(gate.receipt.standingRulesGuidance.ok, true);
  assert.equal(gate.receipt.standingRulesGuidance.applied, true);
  assert.equal(gate.receipt.standingRulesGuidance.adopted, undefined, "missing standing rules context must be installed, not assumed");
  assert.equal(seen.restrict.length, 1, "adopting old effects must not add another restrict layer");
  assert.equal(seen.sections.length, 1, "adopting old effects must not shadow the goal prompt twice");
  assert.equal(seen.contexts.length, 3);
  assert.equal(seen.contexts.filter((item) => item.name === PROJECT_OWNER_MANAGEMENT_BASELINE_CONTEXT).length, 1);
  assert.equal(seen.contexts.filter((item) => item.name === PROJECT_OWNER_VALUES_BASELINE_CONTEXT).length, 1);
  assert.equal(seen.contexts.filter((item) => item.name === STANDING_RULES_CONTEXT_NAME).length, 1);
  const valuesContext = seen.contexts.find((item) => item.name === PROJECT_OWNER_VALUES_BASELINE_CONTEXT);
  const valuesText = valuesContext.text();
  assert.ok(valuesText.includes(valuesRoleBlock("projectOwner", { cards: custom })), "补装时用当前自定义六卡 core 短句，不是历史旧值");
  assert.ok(valuesText.includes(PROJECT_OWNER_VALUES_REFERENCE), "旧管理基线缺第 8 条时由补装 context 带上可选带人参考");
  assert.equal(valuesText.includes("【共同行为准则 · 全员基线】"), false);
  assert.ok(valuesText.includes(PROJECT_OWNER_ROLE_READING_REQUIREMENT), "旧共享登记的管理基线缺先读 skill 要求时由补装 context 带上");
  assert.equal((management.text + "\n" + valuesText).split(PROJECT_OWNER_ROLE_READING_REQUIREMENT).length - 1, 1,
    "旧 surface 整份负责人提示中先读 skill 要求只补一次");

  const again = second.policy.beforeStep(agent);
  assert.equal(again.ok, true);
  assert.equal(again.receipt, gate.receipt);
  assert.deepEqual(first.policy.dispose(), { ok: true, released: 0 }, "old owner must not release the adopted surface");
  assert.equal(seen.contexts.length, 3);
  assert.deepEqual(second.policy.dispose(), { ok: true, released: 1 });
  assert.equal(seen.contexts.length, 0);
  assert.equal(seen.hidden.size, 0);
});

test("beforeStep failure is retried and not cached: partial effects are released and a later step succeeds", () => {
  const { agent, seen } = makeAgent("project-owner-retry", {
    strictContext: true,
    failContextRegistrations: 1,
  });
  const state = { active: ["project-owner-retry"], live: [agent] };
  const { policy, logs } = makePolicy(state, agent, seen);

  const failed = policy.beforeStep(agent);
  assert.equal(failed.ok, false);
  assert.equal(failed.reject, true);
  assert.equal(failed.receipt.ok, false);
  assert.equal(failed.receipt.reason, "management_baseline_unavailable");
  assert.equal(failed.receipt.installed, false);
  assert.equal(seen.hidden.size, 0, "half-installed restrict must be released on failure");
  assert.equal(seen.sections.length, 1);
  assert.ok(seen.releases.includes("restrict"));
  assert.ok(seen.releases.includes("prompt"));
  assert.ok(logs.some((line) => line.includes("partial effects released, retry on next step") && line.includes("management_baseline_unavailable")),
    "the failure must be reported visibly in logs");

  const retried = policy.beforeStep(agent);
  assert.equal(retried.ok, true, JSON.stringify(retried.receipt || retried));
  assert.equal(retried.receipt.installed, true);
  assert.equal(seen.hidden.size, ALL_DENIED.length);
  assert.equal(seen.contexts.length, 3, "a successful retry installs management/values/standing rules contexts exactly once");
  assert.equal(policy.beforeStep(agent).ok, true);
  assert.equal(seen.contexts.length, 3, "the successful receipt is cached after retry");
  policy.dispose();
  assert.equal(seen.hidden.size, 0);
});
