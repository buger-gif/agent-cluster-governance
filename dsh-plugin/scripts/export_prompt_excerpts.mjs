#!/usr/bin/env node
/**
 * export_prompt_excerpts.mjs — 从真实生产函数导出本轮改动的 prompt 片段与注入位置。
 *
 * 用法（在仓库根或 dsh-plugin 下均可）：
 *   node dsh-plugin/scripts/export_prompt_excerpts.mjs            # 人类可读 JSON
 *   node dsh-plugin/scripts/export_prompt_excerpts.mjs --text     # 分段纯文本
 *
 * 边界：脚本不手写目标提示词。所有片段来自实际生产模块的调用结果：
 *   - lib/role-surface.js#applyManagedWhitelistSync（runner.prepareNodeSurface /
 *     engine.teamAssign / coordinator.syncAgent 共用的 prompt.context 注册入口；active Owner
 *     同批安装管理基线 order 230、常驻红线与 core 价值观）
 *   - lib/role-surface.js#createRoleSurfaceCoordinator（Owner 原生工作子代理）
 *   - lib/node-surface.js#installMemberGuidanceSync（受管成员 / Lead 原生子代理）
 *   - lib/project-owner-goal-surface.js#installProjectOwnerGoalSurface（legacy 兼容路径，仅供旧 comparator 核对文本）
 *   - lib/planner.js#nodePrompt（独立验收节点职责段，供 verifier 提示词切片取用）
 * 这里的最小 fake host 只提供 restrict/context 等宿主接口并记录注册，不生成提示词文本。
 * 真实宿主在每步把各 prompt.context 按 order 合并进 system prompt；脚本按 order 排序展示
 * “本次改动片段”的最终文本，并在每个条目写明注册名、order、required 与调用来源。
 * SKILL 由宿主 skill 加载、交办/普通节点正文由 prompt 消息发送，均不在本脚本的 prompt.context 导出范围；
 * nodePrompt 仅额外导出 kind=verify 的独立验收职责段。
 */
import { applyManagedWhitelistSync, createRoleSurfaceCoordinator } from "../lib/role-surface.js";
import { installMemberGuidanceSync } from "../lib/node-surface.js";
import { installProjectOwnerGoalSurface } from "../lib/project-owner-goal-surface.js";
import { NodeRunner } from "../lib/runner.js";
import { ClusterEngine } from "../lib/engine.js";
import { nodePrompt } from "../lib/planner.js";
import { createPromptCaptureHost } from "./prompt-export-host.mjs";
import {
  STANDING_RULE_TITLE,
  STANDING_RULE_TEXT,
  STANDING_RULE_VERSION,
  standingRulesBlock,
  standingRulesPromptBlock,
} from "../lib/standing-rules.js";
import { valuesCoreBlock, defaultValuesCards, VALUES_CORE_VERSION, VALUES_FOR_ROLE, valuesRoleBlock } from "../lib/values-core.js";

const INHERITED_TOOLS = [
  "bash", "read", "glob", "grep", "write", "edit", "apply_patch", "read_image",
  "subagent", "subagent_fork", "send_message", "list_agents", "workflow", "plugin_manager",
  "cluster_task", "cluster_team", "cluster_user_action", "cluster_peers", "cluster_peer_send",
  "session_send", "session_list", "get_goal", "create_goal", "update_goal",
  "schedule_create", "schedule_edit", "schedule_list", "schedule_view", "ask_user_question",
  "present", "workspace_open", "skill", "im_watch", "todo_write",
];

function makeAgent(id, { parentSession = null, cwd = "/tmp/ac-export-ws", withPrompt = true } = {}) {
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
    checkGuards({ name }) {
      for (const fn of guards) {
        const verdict = fn({ name });
        if (verdict) return verdict;
      }
      return undefined;
    },
  };
  const contexts = new Map();
  const sections = new Map();
  const prompt = withPrompt ? {
    contexts,
    sections,
    context(spec) {
      if (contexts.has(spec.name)) throw new Error(`duplicate context: ${spec.name}`);
      contexts.set(spec.name, spec);
      return () => { if (contexts.get(spec.name) === spec) contexts.delete(spec.name); };
    },
    section(spec) {
      sections.set(spec.name, spec);
      return () => sections.delete(spec.name);
    },
    getContextOrder() { return 145; },
    getSectionOrder(token) { return token === "TOOL_GOAL" ? 2400 : undefined; },
    suppressRuntimeContext() { return () => {}; },
  } : undefined;
  const session = {
    id,
    header: { id, ...(parentSession ? { origin: "subagent", parentSession } : {}), cwd },
    sandboxMode: "workspace-write",
    events: [],
    append(type, data) { session.events.push({ type, data }); },
  };
  const services = {
    permissionPresets: { set() { return undefined; }, current() { return "workspace-write"; } },
    sandboxPolicy: { resolve({ session: target }) { return { mode: target.sandboxMode }; } },
  };
  const agent = {
    id,
    session,
    ctx: {
      tools,
      ...(prompt ? { systemPrompt: prompt } : {}),
      get(name) {
        if (name === "tools") return tools;
        if (name === "systemPrompt") return prompt || null;
        return services[name] || null;
      },
    },
  };
  return { agent, tools, prompt, contexts };
}

function readContexts(contexts) {
  return [...contexts.values()]
    .sort((a, b) => a.order - b.order)
    .map((spec) => ({
      name: spec.name,
      order: spec.order,
      required: spec.required === true,
      interpolate: spec.interpolate === true,
      text: typeof spec.text === "function" ? spec.text({}) : String(spec.text ?? ""),
    }));
}

function entry(id, promptPath, injection, contexts, note = undefined) {
  const list = readContexts(contexts);
  return {
    id,
    promptPath,
    injection,
    ...(note ? { note } : {}),
    contexts: list,
    assembledChangedContexts: list.map((item) => item.text).join("\n\n"),
  };
}

function profileEntry(profileKey, valuesRole, promptPath, extra = {}) {
  const fake = makeAgent(`${profileKey}-export`);
  const receipt = applyManagedWhitelistSync({
    ctx: fake.agent.ctx, agent: fake.agent, ...(valuesRole ? { valuesRole } : {}), profileKey, ...extra,
  });
  if (receipt.ok !== true) throw new Error(`${profileKey} export failed: ${receipt.error || receipt.reason}`);
  return entry(
    `${profileKey}${valuesRole ? `:${valuesRole}` : ""}`,
    promptPath,
    {
      mechanism: "prompt.context",
      source: "lib/role-surface.js#applyManagedWhitelistSync（runner/coordinator 共用入口）",
    },
    fake.contexts,
  );
}

const output = {
  exportedBy: "dsh-plugin/scripts/export_prompt_excerpts.mjs",
  metadata: {
    VALUES_CORE_VERSION,
    valuesRoleMatrix: Object.fromEntries(Object.entries(VALUES_FOR_ROLE).map(([role, ids]) => [role, [...ids]])),
    standingRule: { id: "feishu-human-outreach-consent", title: STANDING_RULE_TITLE, version: STANDING_RULE_VERSION },
  },
  prompts: [],
};

// 1) 项目负责人（在岗 primary Owner）：role-surface coordinator 实际调用的受管画像。
output.prompts.push(profileEntry(
  "projectOwner",
  null,
  "项目负责人（在岗 primary Owner）system prompt / prompt.context",
));

// 2) 常驻/受管 Leader（普通与规划态）与 campaignLead。
output.prompts.push(profileEntry("leader", null, "常驻/受管 Leader（普通）system prompt / prompt.context"));
output.prompts.push(profileEntry("leader", "planner", "规划团队 Leader（规划态）system prompt / prompt.context"));
output.prompts.push(profileEntry("campaignLead", null, "campaign 受管 lead 节点 system prompt / prompt.context"));

// 3) campaign 节点/执行体：runner.prepareNodeSurface 按 role 选择画像。
for (const [profileKey, promptPath] of [
  ["worker", "campaign 节点/执行体（worker 写任务）system prompt / prompt.context"],
  ["workerReadonly", "campaign 节点/执行体（workerReadonly 只读任务）system prompt / prompt.context"],
  ["verifier", "独立 verifier 节点 system prompt / prompt.context"],
  ["reduce", "reduce / integrator / cell 节点 system prompt / prompt.context"],
  ["supervisor", "supervisor 节点 system prompt / prompt.context"],
  ["auditor", "auditor 节点 system prompt / prompt.context"],
]) {
  output.prompts.push(profileEntry(profileKey, null, promptPath));
}

// 3b) 真实自动拆解规划节点：engine.decompose → 真实 NodeRunner session 路径捕获 prompt.context。
{
  const plan = { summary: "prompt export decompose", topology: "single", units: [{ title: "A", prompt: "do a" }] };
  const host = createPromptCaptureHost({
    outputText: `计划\n\`\`\`json\n${JSON.stringify(plan)}\n\`\`\``,
  });
  const runner = new NodeRunner(host.ctx, { config: { nodeTimeoutMs: 60_000 } });
  runner.start();
  const engine = Object.create(ClusterEngine.prototype);
  engine.catalog = [{ provider: "export", model: "export" }];
  engine.runner = runner;
  try {
    const result = await engine.decompose({
      objective: "export real planner decompose path",
      workspacePath: "/tmp/ac-prompt-export-ws",
      owner: { sessionId: "owner-export" },
      plan: {},
    });
    if (result.source !== "agent" || !result.plannerSessionId) {
      throw new Error(`real decompose export failed: ${JSON.stringify({ source: result.source, error: result.error })}`);
    }
    const recorder = host.contexts(result.plannerSessionId);
    output.prompts.push(entry(
      "plannerDecompose",
      "自动拆解规划节点（engine.decompose 真实 NodeRunner session 路径）system prompt / prompt.context",
      {
        mechanism: "prompt.context",
        source: "lib/engine.js#decompose → NodeRunner.runSessionNode → prepareNodeSurface → applyManagedWhitelistSync(valuesRole=planner)",
      },
      recorder.contexts,
      "engine.decompose 生成的 planner 节点带 manualRole=planner；workerReadonly 通过显式 valuesRole 覆盖为 planner 4 条，普通只读节点仍默认 worker。",
    ));
  } finally {
    await runner.dispose();
  }
}

// 4) Owner 原生工作子代理：真实 coordinator 路径 installOwnerSubagentSession(provider=spawn)。
{
  const owner = makeAgent("owner-export", { cwd: "/tmp/ac-export-ws" });
  const child = makeAgent("native-work-export", { parentSession: "owner-export", cwd: "/tmp/ac-export-ws" });
  const agents = [owner.agent, child.agent];
  const engine = {
    tempWorkspaceSessions: { list: () => [] },
    projectOwners: {
      snapshot: () => ({ workspaces: { "/tmp/ac-export-ws": { primary: { sessionId: "owner-export", state: "active" } } } }),
      livePrimary: () => null,
      toJSON: () => ({ workspaces: {} }),
    },
    isActiveProjectOwnerSession: (id) => id === "owner-export",
    teamForLeaderSession: () => null,
    teamList: () => [],
    runner: { config: { subagentProvider: "agent-cluster" }, sessionRole: () => null, teams: { isManagedSession: () => false } },
  };
  const ctx = { get: (name) => (name === "agents" ? { get: (id) => agents.find((a) => a.id === id) || null, list: () => agents } : null) };
  const coordinator = createRoleSurfaceCoordinator({ ctx, engine, logger: () => {} });
  const receipt = coordinator.installOwnerSubagentSession("native-work-export", { provider: "spawn" });
  if (receipt.ok !== true || receipt.profileKey !== "ownerSubagentWork") {
    throw new Error(`owner native subagent export failed: ${JSON.stringify(receipt)}`);
  }
  output.prompts.push(entry(
    "ownerSubagentWork",
    "Owner 原生 subagent/subagent_fork 工作子代理 system prompt / prompt.context",
    {
      mechanism: "prompt.context",
      source: "lib/role-surface.js#createRoleSurfaceCoordinator.installOwnerSubagentSession → syncAgent → applyManagedWhitelistSync",
    },
    child.contexts,
  ));
  coordinator.dispose();
}

// 5) Lead / 受管团队的原生工作成员（成员路径）：worker 画像 + installMemberGuidanceSync。
{
  const member = makeAgent("lead-native-member-export");
  const surface = applyManagedWhitelistSync({
    ctx: member.agent.ctx,
    agent: member.agent,
    sessionId: "lead-native-member-export",
    profileKey: "worker",
    includeValuesContext: false,
  });
  if (surface.ok !== true) throw new Error(`member surface export failed: ${surface.error || surface.reason}`);
  const guidance = installMemberGuidanceSync({
    ctx: member.agent.ctx,
    agent: member.agent,
    sessionId: "lead-native-member-export",
  });
  if (guidance.ok !== true) throw new Error(`member guidance export failed: ${guidance.error || guidance.reason}`);
  output.prompts.push(entry(
    "memberWorker",
    "受管团队成员 / Lead 原生 subagent 工作子代理 system prompt / prompt.context",
    {
      mechanism: "prompt.context",
      source: "runner.handleHostSubagentEvent restrict → applyManagedWhitelistSync(worker, includeValuesContext:false) + lib/node-surface.js#installMemberGuidanceSync",
    },
    member.contexts,
  ));
  guidance.release();
}

// 6) 旧 Owner 管理基线安装路径（legacy 兼容/旧 comparator 核对文本；当前 active Owner 走 role-surface）。
{
  const ownerLegacy = makeAgent("owner-management-export");
  const remembered = [];
  const receipt = installProjectOwnerGoalSurface(ownerLegacy.agent, { remember: (disposer) => remembered.push(disposer) });
  if (receipt.ok !== true) throw new Error(`owner goal-surface export failed: ${receipt.error || receipt.reason}`);
  output.prompts.push(entry(
    "projectOwner:legacyManagementBaseline",
    "项目负责人管理基线（lib/project-owner-goal-surface.js 安装路径）system prompt / prompt.context",
    {
      mechanism: "prompt.context",
      source: "lib/project-owner-goal-surface.js#installProjectOwnerGoalSurface",
    },
    ownerLegacy.contexts,
    "当前 lib/index.js 实际使用 lib/role-surface.js#createRoleSurfaceCoordinator 管理项目负责人画像，不调用此 legacy 整套安装；当前 active Owner 的管理基线由 role-surface 以同一 PROJECT_OWNER_MANAGEMENT_BASELINE_TEXT 注入（order 230）。该条目只保留作旧 comparator/兼容核对文本。",
  ));
  for (const dispose of remembered.reverse()) {
    try { if (typeof dispose === "function") dispose(); } catch { /* ignore */ }
  }
}

// 7) 不进 prompt 的展示/文档参照（便于盲读区分）。
output.notInPromptReferences = {
  standingRulesDisplayBlock: {
    source: "lib/standing-rules.js#standingRulesBlock()",
    usedFor: "面板帮助/覆盖层校验/文档与工具展示；不注入 prompt",
    text: standingRulesBlock(),
  },
  valuesFullCardsBlock: {
    source: "lib/values-core.js#valuesCoreBlock(defaultValuesCards())",
    usedFor: "文档/面板/覆盖层校验；不注入角色提示词",
    text: valuesCoreBlock(defaultValuesCards()),
  },
};

// 8) 真实 nodePrompt(kind=verify)：独立验收节点职责段（供 verifier 提示词切片取用，不手写）。
output.nodePromptExcerpts = {
  verify: {
    source: "lib/planner.js#nodePrompt(kind=verify)",
    usedFor: "独立验收节点职责段；供 B5 verifier 提示词切片取用",
    text: nodePrompt({
      campaign: {
        id: "export-verify",
        objective: "导出独立验收职责段",
        nodes: [{
          id: "u1", kind: "unit", title: "示例单元", status: "completed",
          result: {
            summary: "示例产出",
            evidence: [{ type: "file", ref: "out.txt", note: "示例证据" }],
          },
        }],
      },
      node: { id: "verify-1", kind: "verify", title: "独立验收", verifies: ["u1"], deps: ["u1"] },
      deps: [],
    }),
  },
};

if (process.argv.includes("--text")) {
  const lines = [];
  lines.push(`导出时间: ${new Date().toISOString()}`);
  lines.push(`VALUES_CORE_VERSION=${VALUES_CORE_VERSION} | standing rule title="${STANDING_RULE_TITLE}" version=${STANDING_RULE_VERSION}`);
  for (const prompt of output.prompts) {
    lines.push("", "=".repeat(88), `[${prompt.id}] ${prompt.promptPath}`);
    lines.push(`注入机制: ${prompt.injection.mechanism} | 来源: ${prompt.injection.source}`);
    if (prompt.note) lines.push(`说明: ${prompt.note}`);
    lines.push("--- 各 prompt.context（按 order 排序）---");
    for (const ctx of prompt.contexts) {
      lines.push(`<<${ctx.name} order=${ctx.order} required=${ctx.required}>>`);
      lines.push(ctx.text);
      lines.push(`<<END ${ctx.name}>>`);
    }
    lines.push("--- 本次改动上下文合并后的展示文本（宿主实际按 order 合并）---");
    lines.push(prompt.assembledChangedContexts);
  }
  lines.push("", "=".repeat(88), "[nodePrompt:verify] 独立验收节点职责段（真实 nodePrompt(kind=verify) 全文）");
  lines.push(`来源: ${output.nodePromptExcerpts.verify.source}`);
  lines.push(output.nodePromptExcerpts.verify.text);
  lines.push("", "=".repeat(88), "[不进 prompt 的完整展示块参照（示例）]");
  lines.push(output.notInPromptReferences.standingRulesDisplayBlock.text);
  process.stdout.write(`${lines.join("\n")}\n`);
} else {
  process.stdout.write(`${JSON.stringify(output, null, 2)}\n`);
}
