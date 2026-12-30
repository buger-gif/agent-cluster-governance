/**
 * role-surface.js — 统一角色工具白名单、窄 schema、价值观上下文与切换协调器。
 *
 * 设计要点：
 * - runner（campaign 节点/成员创建时）与 createRoleSurfaceCoordinator（负责人/Leader/普通会话生命周期）共用
 *   同一个 globalThis 共享记录表（WeakMap<agent, record>），每个 agent 同一时刻只持有一套 disposer；
 *   切换画像先逆序释放旧批，再整批装新层（restrict 多层取交集，绝不叠留旧 deny）。
 * - 白名单用 restrict({ allow })（作用于继承层含 preset 层）；窄 cluster_task 用 agent.ctx 的 own 层注册遮蔽继承同名工具；
 *   普通会话只裁治理 cluster_*（保留普通用户工具），可认领 preOwner 保留仅 plan/start 的窄 cluster_task。
 * - 所有 values/常驻红线 context 标 required:true（不被 suppressRuntimeContext 滤掉）：价值观取 core 短句，红线取两行短块。
 */

import { roleRule } from "./role-rules.js";
import { narrowTaskParameters, MANAGED_ROLE_ALLOW_CANDIDATES, PRE_OWNER_TASK_ACTIONS, ORDINARY_GOVERNANCE_DENY, PRE_OWNER_GOVERNANCE_DENY, CUA_HOST_TOOLS } from "./role-tool-profile.js";
import { createLeaderSendMessageGuard } from "./node-surface.js";
import { valuesRoleBlock } from "./values-core.js";
import { addStandingRulesContextForProfile } from "./standing-rules-context.js";
import { attachOwnerManagementBaselineContext } from "./project-owner-goal-surface.js";
import { resolveTaskCallerRole } from "./tools.js";
import { isAbsolute, resolve as pathResolve } from "node:path";

const SHARED_REGISTRY_KEY = Symbol.for("dsh-agent-cluster.roleSurface.v1");
const LEGACY_OWNER_SURFACE_KEY = Symbol.for("dsh-agent-cluster.projectOwnerGoalSurface.registry.v1");
const RUNNER_INSTANCE_TOKEN = Symbol("dsh-agent-cluster.roleSurface.runnerOwnerToken");
const PUBLIC_DEFINITIONS_KEY = Symbol.for("dsh-agent-cluster.publicToolDefinitions.v1");

/** 发布本代公开工具的完整定义（含 execute/output/parameters），供 own 层窄 schema 注册作母本。
 *  真实宿主 agent.ctx.tools.get() 返回的是轻量句柄（仅 name），不能直接展开重注册。 */
export function publishPublicToolDefinitions(definitions) {
  try {
    const map = new Map();
    for (const definition of definitions || []) {
      if (definition && typeof definition.name === "string") map.set(definition.name, definition);
    }
    globalThis[PUBLIC_DEFINITIONS_KEY] = map;
    return map;
  } catch { return new Map(); }
}

export function clearPublicToolDefinitions() {
  try { globalThis[PUBLIC_DEFINITIONS_KEY] = new Map(); } catch { /* ignore */ }
}

function publishedDefinitionFor(name) {
  try {
    const map = globalThis[PUBLIC_DEFINITIONS_KEY];
    if (map instanceof Map) return map.get(name) || null;
  } catch { /* ignore */ }
  return null;
}

/** 完整可用定义判据：有 parameters/schema、有 output.render、有 execute。 */
function isCompleteToolDefinition(definition) {
  return Boolean(definition && (definition.parameters || definition.schema)
    && definition.output && typeof definition.output.render === "function"
    && typeof definition.execute === "function");
}

function sharedRegistry() {
  if (!(globalThis[SHARED_REGISTRY_KEY] instanceof WeakMap)) {
    globalThis[SHARED_REGISTRY_KEY] = new WeakMap();
  }
  return globalThis[SHARED_REGISTRY_KEY];
}

const SESSION_SEND_DESCRIPTION =
  "给本机已存在的会话发消息（可跨工作区，可发给非集群治理管理的普通会话或只有 sessionId 的会话）。发给集群治理 active peer 或另一工作区负责人优先用 cluster_peer_send（leadId 稳定、带审计）；只有对方 sessionId 或对方不在 peer 目录时用本工具。";

const OWNER_SEND_MESSAGE_DESCRIPTION =
  "给自己派出的原生子代理发消息（催办/纠偏/补充指令），仅限本人子代理。目标参数按当前工具 schema（通常为 agent，填 list_agents 给出的 name；部分宿主为 agent_id），不发自指或树外会话。";

// 与宿主 required context 同名（同 agent scope 后注册覆盖）：统一注入中文工作子代理身份，替换宿主英文身份段。
const OWNER_SUBAGENT_IDENTITY_CONTEXT = "subagent:identity";
const OWNER_SUBAGENT_IDENTITY_ORDER = 233;
const OWNER_SUBAGENT_IDENTITY_TEXT =
  "你是负责人派出的工作子代理：可在所属工作区读写文件、运行命令与测试，结果与证据写最终回复回传父会话；不自验、不代签、不对外发布，最终接受不由你决定。";

/** Owner 仍被裁掉的工具提示段（宿主实际注册：tool:goal；tool:schedule 预留给存在该段声明的宿主）。 */
const OWNER_SHADOW_PROMPT_SECTIONS = Object.freeze([
  Object.freeze({ name: "tool:goal", orderToken: "TOOL_GOAL", fallbackOrder: 2400 }),
]);

const LEAD_EMERGENCY_DENY = Object.freeze(["cluster_team", "cluster_user_action", "session_send", "session_list", "workspace_open", "subagent_fork", "plugin_manager", "cordis_inspect", "get_goal", "create_goal", "update_goal", "schedule_create", "schedule_edit", "schedule_list", "schedule_view", "ask_user_question", "present", "skill"]);

export const EMERGENCY_DENY_BY_PROFILE = Object.freeze({
  projectOwner: Object.freeze([
    "workspace_open", "cordis_inspect",
    "get_goal", "create_goal", "update_goal", "ask_user_question",
  ]),
  leader: LEAD_EMERGENCY_DENY,
  campaignLead: LEAD_EMERGENCY_DENY,
  preOwner: Object.freeze(["cluster_team", "cluster_user_action", "cluster_peers", "cluster_peer_send"]),
  ordinary: Object.freeze(["cluster_task", "cluster_team", "cluster_user_action", "cluster_peers", "cluster_peer_send"]),
  ownerSubagentWork: Object.freeze([
    "cluster_task", "cluster_team", "cluster_user_action", "cluster_peers", "cluster_peer_send",
    "subagent", "subagent_fork", "plugin_manager", "cordis_inspect",
    "get_goal", "create_goal", "update_goal",
    "schedule_create", "schedule_edit", "schedule_list", "schedule_view",
    "ask_user_question", "session_send", "session_list", "workspace_open",
  ]),
});

const MANAGED_PROFILES = new Set([
  "projectOwner", "leader", "campaignLead", "worker", "workerReadonly", "ownerSubagentWork",
  "verifier", "reduce", "supervisor", "auditor",
]);

function shortError(error) {
  return String(error?.message || error || "unknown").slice(0, 240);
}

function agentTools(agent) {
  try { if (agent?.ctx?.tools?.restrict) return agent.ctx.tools; } catch { /* fallthrough */ }
  try { return agent?.ctx?.get?.("tools") || null; } catch { return null; }
}

function agentSystemPrompt(agent) {
  try {
    const prompt = agent?.ctx?.systemPrompt;
    if (prompt && (typeof prompt.context === "function" || typeof prompt.section === "function")) return prompt;
  } catch { /* fallthrough */ }
  try { return agent?.ctx?.get?.("systemPrompt") || null; } catch { return null; }
}

function sessionIdOfAgent(agent) {
  return agent?.session?.id || agent?.sessionId || agent?.id || null;
}

function sameStringSet(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
  const bs = new Set(b);
  return a.every((item) => bs.has(item));
}

function serviceFor(agent, ctx, name) {
  try {
    const viaAgent = typeof agent?.ctx?.get === "function" ? agent.ctx.get(name) : null;
    if (viaAgent) return viaAgent;
  } catch { /* fallthrough */ }
  try {
    const direct = agent?.ctx?.[name];
    if (direct) return direct;
  } catch { /* fallthrough */ }
  try {
    const viaRoot = typeof ctx?.get === "function" ? ctx.get(name) : null;
    if (viaRoot) return viaRoot;
  } catch { /* ignore */ }
  return null;
}

function lastSessionEvent(session, type) {
  if (!session || typeof session !== "object") return null;
  try {
    if (typeof session.eventAt === "function" && Number.isFinite(session.seq)) {
      for (let index = session.seq - 1; index >= 0; index -= 1) {
        const event = session.eventAt(index);
        if (event && event.type === type) return event;
      }
      return null;
    }
  } catch { /* fallthrough */ }
  try {
    const events = Array.isArray(session.events) ? session.events : null;
    if (events) {
      for (let index = events.length - 1; index >= 0; index -= 1) {
        const event = events[index];
        if (event && event.type === type) return event;
      }
    }
  } catch { /* ignore */ }
  return null;
}

const OWNER_SUBAGENT_WORK_STATES = new WeakMap();
const OWNER_SUBAGENT_TARGET_CACHE = new WeakMap();
const OWNER_SUBAGENT_NAME_CACHE = new WeakMap();
const ownerSendGuardRegistry = new WeakMap();

export function ownerSubagentWorkState(agent) {
  if (!agent || typeof agent !== "object") return null;
  return OWNER_SUBAGENT_WORK_STATES.get(agent) || null;
}

/**
 * 统一 Owner 原生子代理（工作/核查）的会话沙箱为 workspace-write，并保留会话默认 approval 策略
 * （不再强制 read-only，也不再改写 approval 为 never）。幂等：收敛后跳过重写，回读服务状态/会话事件确认；
 * 无法确认时 ok:false，由调用期处理（不静默放行）。
 */
export function ensureOwnerSubagentWorkspace(agent, ctx = null) {
  const session = agent?.session || null;
  const state = {
    ok: false, sandbox: null, approval: null, preset: null,
    reason: null, at: new Date().toISOString(),
  };
  const finish = () => {
    try { OWNER_SUBAGENT_WORK_STATES.set(agent, state); } catch { /* ignore */ }
    return state;
  };
  if (!agent || !session) {
    state.reason = "agent_session_unavailable";
    return finish();
  }
  const presetSvc = serviceFor(agent, ctx, "permissionPresets");
  let presetApplied = false;
  const sandboxSvcBefore = serviceFor(agent, ctx, "sandboxPolicy");
  let sandboxBefore = null;
  try { sandboxBefore = sandboxSvcBefore?.resolve?.({ session })?.mode || null; } catch { sandboxBefore = null; }
  if (!sandboxBefore) sandboxBefore = lastSessionEvent(session, "sandbox/mode")?.data?.mode || session?.sandboxMode || null;
  // 收敛目标是 workspace-write 沙箱（不再强制 read-only，也不再改写 approval 为 never）；
  // 已收敛时跳过重写，避免每拍 preset.set 重置沙箱/审批策略造成会话事件 churn。
  const alreadyConverged = sandboxBefore === "workspace-write";
  if (!alreadyConverged && presetSvc && typeof presetSvc.set === "function") {
    try {
      const returned = presetSvc.set(session, "workspace-write");
      if (returned && typeof returned.then === "function") {
        state.presetPending = true;
        try { if (typeof returned.catch === "function") returned.catch(() => {}); } catch { /* ignore */ }
      } else {
        presetApplied = true;
      }
    } catch (error) {
      state.presetError = shortError(error);
    }
  }
  if (!alreadyConverged && !presetApplied && typeof session.append === "function") {
    const currentSandbox = lastSessionEvent(session, "sandbox/mode")?.data?.mode || null;
    if (currentSandbox !== "workspace-write" && session.sandboxMode !== "workspace-write") {
      try { session.append("sandbox/mode", { mode: "workspace-write" }); } catch (error) { state.sandboxSetError = shortError(error); }
    }
  }
  let presetNow = null;
  if (presetSvc && typeof presetSvc.current === "function") {
    try { presetNow = presetSvc.current(session) ?? null; } catch { presetNow = null; }
  }
  state.preset = presetNow;
  const sandboxSvc = serviceFor(agent, ctx, "sandboxPolicy");
  let sandboxMode = null;
  if (sandboxSvc && typeof sandboxSvc.resolve === "function") {
    try {
      const resolved = sandboxSvc.resolve({ session });
      sandboxMode = resolved && typeof resolved === "object" ? resolved.mode ?? null : null;
    } catch { sandboxMode = null; }
  }
  if (!sandboxMode) sandboxMode = lastSessionEvent(session, "sandbox/mode")?.data?.mode ?? null;
  if (!sandboxMode && typeof session.sandboxMode === "string" && session.sandboxMode) sandboxMode = session.sandboxMode;
  if (!sandboxMode && presetNow === "workspace-write") sandboxMode = "workspace-write";
  state.sandbox = sandboxMode;
  const approvalSvc = serviceFor(agent, ctx, "approval");
  let approvalNow = null;
  if (approvalSvc && typeof approvalSvc.effectivePolicy === "function") {
    try { approvalNow = approvalSvc.effectivePolicy(session) ?? null; } catch { approvalNow = null; }
  }
  if (!approvalNow) approvalNow = lastSessionEvent(session, "approval/policy")?.data?.policy ?? null;
  state.approval = approvalNow;
  state.ok = sandboxMode === "workspace-write" && !state.presetPending;
  state.reason = state.ok ? null : `sandbox=${sandboxMode || "unknown"}`;
  return finish();
}

function ancestorHeaderOf(candidate) {
  return candidate?.session?.header || candidate?.header || {};
}

function collectOwnerLiveDescendantIds(agent, ctx) {
  const ownerSessionId = sessionIdOfAgent(agent);
  const ids = new Set();
  if (!ownerSessionId) return ids;
  const agents = serviceFor(agent, ctx, "agents");
  if (!agents || typeof agents.list !== "function") return ids;
  let list = [];
  try { list = agents.list(); } catch { list = []; }
  if (!Array.isArray(list)) return ids;
  for (const candidate of list) {
    if (!candidate || candidate === agent) continue;
    const header = ancestorHeaderOf(candidate);
    const parent = header.parentSession || header.parentSessionId || candidate?.session?.parentSession || null;
    if (!parent) continue;
    const candidateIds = [candidate.id, candidate.sessionId, candidate.session?.id, header.id]
      .filter((value) => typeof value === "string" && value.trim()).map((value) => value.trim());
    if (!candidateIds.length || candidateIds.includes(ownerSessionId)) continue;
    let cursor = parent;
    const seen = new Set();
    let hops = 0;
    let matched = false;
    while (cursor && !seen.has(cursor) && hops < 32) {
      if (cursor === ownerSessionId) { matched = true; break; }
      seen.add(cursor);
      let parentAgent = null;
      try { parentAgent = typeof agents.get === "function" ? agents.get(cursor) : null; } catch { parentAgent = null; }
      const parentHeader = ancestorHeaderOf(parentAgent);
      cursor = parentHeader.parentSession || parentHeader.parentSessionId || parentAgent?.session?.parentSession || null;
      hops += 1;
    }
    if (matched) for (const id of candidateIds) ids.add(id);
  }
  return ids;
}

function cacheOwnerSubagentRows(agent, rows) {
  if (!agent || typeof agent !== "object" || !Array.isArray(rows)) return;
  const ownerSessionId = sessionIdOfAgent(agent);
  let cache = OWNER_SUBAGENT_TARGET_CACHE.get(agent);
  if (!cache) { cache = new Set(); OWNER_SUBAGENT_TARGET_CACHE.set(agent, cache); }
  let names = OWNER_SUBAGENT_NAME_CACHE.get(agent);
  if (!names) { names = new Set(); OWNER_SUBAGENT_NAME_CACHE.set(agent, names); }
  for (const row of rows) {
    if (!row || typeof row !== "object") continue;
    if (row.kind === "diagnostic") continue;
    const id = typeof row.id === "string" ? row.id.trim() : "";
    if (id && id !== ownerSessionId) cache.add(id);
    for (const value of [row.path, row.name, row.label]) {
      if (typeof value === "string" && value.trim() && value.trim() !== ownerSessionId) names.add(value.trim());
    }
  }
}

/** 同步读父会话自身的 subagent/catalog 事件：在 listDescendants Promise 未 settle 前也能按 name/path/sessionId 立即放行本人子代理。 */
function collectOwnerCatalogTargets(agent) {
  const ids = new Set();
  const names = new Set();
  const ownerSessionId = sessionIdOfAgent(agent);
  const session = agent?.session;
  const pushCatalog = (data) => {
    if (!data || typeof data !== "object") return;
    const childId = typeof data.childId === "string" ? data.childId.trim() : (typeof data.id === "string" ? data.id.trim() : "");
    if (childId && childId !== ownerSessionId) ids.add(childId);
    for (const value of [data.path, data.name, data.label]) {
      if (typeof value === "string" && value.trim() && value.trim() !== ownerSessionId) names.add(value.trim());
    }
  };
  try {
    if (typeof session?.eventAt === "function" && Number.isFinite(session.seq)) {
      const start = Math.max(0, session.seq - 400);
      for (let i = session.seq - 1; i >= start; i -= 1) {
        const ev = session.eventAt(i);
        if (ev?.type === "subagent/catalog") pushCatalog(ev.data);
      }
    } else if (Array.isArray(session?.events)) {
      for (const ev of session.events.slice(-400)) if (ev?.type === "subagent/catalog") pushCatalog(ev.data);
    }
  } catch { /* ignore */ }
  return { ids, names };
}

/** 异步预解析宿主子代理目录（listDescendants），填补已结束/非 live 子代理目标；失败不阻断。 */
function refreshOwnerSubagentTargets(agent, ctx) {
  const ownerSessionId = sessionIdOfAgent(agent);
  if (!ownerSessionId) return;
  const subagents = serviceFor(agent, ctx, "subagents");
  if (!subagents || typeof subagents.listDescendants !== "function") return;
  try {
    const pending = subagents.listDescendants(ownerSessionId);
    if (pending && typeof pending.then === "function") {
      pending.then((rows) => cacheOwnerSubagentRows(agent, rows), () => {});
    } else {
      cacheOwnerSubagentRows(agent, pending);
    }
  } catch { /* 异步目录不可用不阻断：live 树仍可同步判定 */ }
}

function ownerSendMessageTargets(agent, ctx) {
  return (target) => {
    const ownerSessionId = sessionIdOfAgent(agent);
    const raw = typeof target === "string" ? target.trim() : "";
    if (!raw || !ownerSessionId) return false;
    if (raw === ownerSessionId || raw === agent?.id) return false;
    const live = collectOwnerLiveDescendantIds(agent, ctx);
    if (live.has(raw)) return true;
    const cached = OWNER_SUBAGENT_TARGET_CACHE.get(agent);
    if (cached && cached.has(raw)) return true;
    const catalog = collectOwnerCatalogTargets(agent);
    if (catalog.ids.has(raw) || catalog.names.has(raw)) return true;
    const names = OWNER_SUBAGENT_NAME_CACHE.get(agent);
    if (names && names.has(raw)) return true;
    // 宿主 0.3.x 原生 resolveName(sender, name)：同步返回时把解析到的 session id 严格校验在本人后代集合内。
    const subagents = serviceFor(agent, ctx, "subagents");
    if (subagents && typeof subagents.resolveName === "function") {
      try {
        const resolved = subagents.resolveName(agent, raw);
        if (resolved && typeof resolved.then !== "function") {
          const resolvedIds = typeof resolved === "string" ? [resolved]
            : [resolved?.id, resolved?.sessionId, resolved?.childId].filter((v) => typeof v === "string");
          const allIds = new Set([...live, ...(cached ? [...cached] : []), ...catalog.ids]);
          if (resolvedIds.some((id) => id !== ownerSessionId && allIds.has(id))) return true;
        }
      } catch { /* 无法解析时按 fail-closed */ }
    }
    return false;
  };
}

export const OWNER_PLUGIN_MANAGER_ALLOWED_TARGETS = Object.freeze(["include:dsh-agent-cluster", "dsh-agent-cluster"]);
/** Owner 窄 plugin_manager guard：只允许本插件 set_plugin（显式 boolean enabled）或只读 list_plugins/list_bundles，其余一律拒绝。 */
export function createOwnerPluginManagerGuard() {
  return (exec) => {
    if (exec?.name !== "plugin_manager") return undefined;
    const args = exec?.arguments || {};
    const action = typeof args.action === "string" ? args.action : "";
    if (action === "list_plugins" || action === "list_bundles") return undefined;
    const target = typeof args.target === "string" ? args.target.trim() : "";
    if (action === "set_plugin" && OWNER_PLUGIN_MANAGER_ALLOWED_TARGETS.includes(target) && typeof args.enabled === "boolean") {
      return undefined;
    }
    return {
      reason: "Owner 的 plugin_manager 仅限本插件：set_plugin 时 target 只能是 include:dsh-agent-cluster 且 enabled 为 boolean；或只读 list_plugins / list_bundles。其它插件修改、安装、移除请走面板或专用运维会话。",
      info: { name: "AbortError", code: "OWNER_PLUGIN_MANAGER_SCOPE_DENIED" },
    };
  };
}

function createOwnerSendMessageGuard(resolveTarget) {
  return (exec) => {
    const isSend = exec?.name === "send_message";
    const isInterrupt = exec?.name === "interrupt_agent";
    if (!isSend && !isInterrupt) return undefined;
    const args = exec?.arguments || {};
    const raw = args.agent ?? args.agent_id ?? args.agentId;
    const target = typeof raw === "string" ? raw.trim() : "";
    const allowed = target && typeof resolveTarget === "function" && resolveTarget(target, exec) === true;
    if (allowed) return undefined;
    if (isInterrupt) {
      return {
        reason: "Owner 的 interrupt_agent 仅限停止本人派出的原生子代理（仅限本人后代树成员，不可停本人或树外会话）",
        info: { name: "AbortError", code: "OWNER_INTERRUPT_TARGET_DENIED" },
      };
    }
    return {
      reason: "Owner 的 send_message 仅用于给本人派出的原生子代理发消息（仅限本人名下的原生子代理/后代树成员）",
      info: { name: "AbortError", code: "OWNER_SEND_TARGET_DENIED" },
    };
  };
}

/** 宿主工具目录中是否已真实挂载 interrupt_agent（随宿主配置开关自动适配，不对未挂载工具写死 allow/承诺）。 */
/** 宿主根工具目录是否已挂载 interrupt_agent（必须调用无 scope 参数的 get/getAll：传 agent 会被旧 allow restrict 层过滤造成假阴性）。 */
function isHostInterruptMounted(tools) {
  try {
    if (typeof tools.getAll === "function") {
      const all = tools.getAll();
      const list = Array.isArray(all) ? all : (all && typeof all === "object" ? Object.values(all) : []);
      if (list.some((d) => d && (d.name === "interrupt_agent" || d === "interrupt_agent"))) return true;
    }
  } catch { /* ignore */ }
  try {
    if (typeof tools.get === "function") {
      const def = tools.get("interrupt_agent");
      if (def && (def.name === "interrupt_agent" || def === "interrupt_agent" || typeof def.execute === "function")) return true;
    }
  } catch { /* ignore */ }
  return false;
}

/** 同一 agent 的 tools 只装一次 Owner send_message guard；重复 sync 只替换 holder，不叠层。 */
export function installOwnerSendMessageGuard(agent, tools, resolveTarget) {
  if (!agent || !tools || typeof tools.guard !== "function") return null;
  const next = createOwnerSendMessageGuard(resolveTarget);
  const existing = ownerSendGuardRegistry.get(agent);
  if (existing && existing.active) {
    existing.holder.fn = next;
    return null;
  }
  const holder = { fn: next };
  let dispose;
  try {
    dispose = tools.guard((exec) => holder.fn(exec));
  } catch {
    return null;
  }
  const entry = { holder, active: true, dispose: null };
  const wrapped = () => {
    if (!entry.active) return;
    entry.active = false;
    try { if (typeof dispose === "function") dispose(); } catch { /* ignore */ }
    if (ownerSendGuardRegistry.get(agent) === entry) ownerSendGuardRegistry.delete(agent);
  };
  entry.dispose = wrapped;
  ownerSendGuardRegistry.set(agent, entry);
  return wrapped;
}

function isBenignDegradedIssue(issue) {
  const text = String(issue || "");
  return text.startsWith("residual_visible_guarded:")
    || text.startsWith("session_send_desc_skipped:")
    || text.startsWith("send_message_desc_skipped:")
    || text.startsWith("prompt_shadow_skipped:")
    || text.startsWith("owner_send_guard_skipped:")
    || text.startsWith("owner_subagent_readonly_");
}

function hasSevereDegradedIssues(receipt) {
  const issues = Array.isArray(receipt?.degradedIssues) ? receipt.degradedIssues : [];
  return issues.some((issue) => !isBenignDegradedIssue(issue));
}

/**
 * 当前引擎预装的健康 leader 面 → 协调器只认领所有权；pre-step 释放重装会让已捕获工具按 UNKNOWN_TOOL 失败。
 * 只认领当前 engine 实例的面 + 完整 signature（防 HMR/新引擎沿用旧 allow、旧回调闭包或错画像）。
 */
function adoptLeaderSurface(current, desired, token, engineToken) {
  if (!engineToken || desired.profileKey !== "leader" || !current || current.ownerToken !== engineToken
    || current.profileKey !== "leader" || current.receipt?.ok !== true || hasSevereDegradedIssues(current.receipt)) return false;
  const expected = makeSignature(specForRoleProfile("leader", { valuesRole: desired.valuesRole }), null);
  if (current.signature !== expected) return false;
  current.ownerToken = token;
  return true;
}

const STABLE_ALLOW_CACHE = new WeakMap();

function allowCacheFor(agent) {
  if (!agent || typeof agent !== "object") return null;
  let map = STABLE_ALLOW_CACHE.get(agent);
  if (!map) { map = new Map(); STABLE_ALLOW_CACHE.set(agent, map); }
  return map;
}

function knownToolsFromError(error) {
  const message = String(error?.message || error);
  const match = /known (?:inherited|global) tools: (.*)$/m.exec(message);
  if (!match) return null;
  const knownText = match[1].trim();
  return new Set(knownText === "(none)" || knownText === "none" ? [] : knownText.split(",").map((s) => s.trim()).filter(Boolean));
}

/** restrict({allow}) 安全封装：先试原数组，仅在宿主报 unknown inherited tools 时按报错给出的已知集合取交集重试。 */
function restrictAllowFiltered(tools, candidates, { agent = null, profileKey = "default" } = {}) {
  const list = [...new Set(candidates.map(String).filter((name) => name && name !== "run_code"))];
  const cacheMap = allowCacheFor(agent);
  const cacheKey = profileKey || "default";
  const candidateKey = list.join(",");
  const cached = cacheMap ? cacheMap.get(cacheKey) : null;
  if (cached && cached.candidateKey === candidateKey) {
    try {
      const dispose = tools.restrict({ allow: cached.allow });
      return {
        dispose: typeof dispose === "function" ? dispose : null,
        allow: cached.allow, ignored: cached.ignored, appliedFromCache: true,
      };
    } catch (error) {
      const known = knownToolsFromError(error);
      if (!known) throw error;
      const narrowed = cached.allow.filter((name) => known.has(name));
      const newlyIgnored = cached.allow.filter((name) => !known.has(name));
      const ignored = [...new Set([...cached.ignored, ...newlyIgnored])];
      const dispose = narrowed.length > 0 ? tools.restrict({ allow: narrowed }) : null;
      if (cacheMap) cacheMap.set(cacheKey, { candidateKey, allow: narrowed, ignored, filtered: true });
      return { dispose: typeof dispose === "function" ? dispose : null, allow: narrowed, ignored, appliedFromCache: true };
    }
  }
  try {
    const dispose = tools.restrict({ allow: list });
    if (cacheMap) cacheMap.set(cacheKey, { candidateKey, allow: list, ignored: [], filtered: false });
    return { dispose: typeof dispose === "function" ? dispose : null, allow: list, ignored: [] };
  } catch (error) {
    const known = knownToolsFromError(error);
    if (!known) throw error;
    const filtered = list.filter((name) => known.has(name));
    const dispose = tools.restrict({ allow: filtered });
    const ignored = list.filter((name) => !filtered.includes(name));
    if (cacheMap) cacheMap.set(cacheKey, { candidateKey, allow: filtered, ignored, filtered: true });
    return {
      dispose: typeof dispose === "function" ? dispose : null,
      allow: filtered,
      ignored,
    };
  }
}

/** 写任务 writeScope 路径 guard（guard write/edit/apply_patch 的参数路径必须落在 writeScope 内）。 */
function createWriteScopeGuard(writeScope, cwd) {
  const roots = (Array.isArray(writeScope) ? writeScope : [writeScope]).filter((s) => typeof s === "string" && s.trim())
    .map((item) => pathResolve(cwd || process.cwd(), item.trim()));
  if (!roots.length) return () => undefined;
  return (exec) => {
    if (!exec || !["write", "edit", "apply_patch"].includes(exec.name)) return undefined;
    const args = exec.arguments || {};
    const rawPath = args.path || args.file_path || args.filePath || null;
    if (!rawPath || typeof rawPath !== "string") return undefined;
    const abs = pathResolve(cwd || process.cwd(), rawPath);
    const ok = roots.some((root) => abs === root || abs.startsWith(`${root}/`));
    return ok ? undefined : {
      reason: "目标路径不在本次 writeScope 内",
      info: { name: "WriteScopeDenied", code: "WRITE_SCOPE_DENIED" },
    };
  };
}


function findCompleteToolDefinition(tools, agent, name) {
  const published = publishedDefinitionFor(name);
  if (isCompleteToolDefinition(published)) return published;
  try {
    const got = tools.get(name, agent);
    if (isCompleteToolDefinition(got)) return got;
  } catch { /* ignore */ }
  try {
    if (typeof tools.getAll === "function") {
      const list = tools.getAll(agent);
      if (Array.isArray(list)) {
        for (const def of list) if (def && def.name === name && isCompleteToolDefinition(def)) return def;
      }
    }
  } catch { /* ignore */ }
  return null;
}

function nameList(value) {
  return !value || typeof value === "string" || typeof value[Symbol.iterator] !== "function" ? [] : [...value].map(String);
}

export function mustHideProbesFor(profileKey, allow = MANAGED_ROLE_ALLOW_CANDIDATES[profileKey] ?? null) {
  const common = ["plugin_manager", "cordis_inspect", "get_goal", "create_goal", "update_goal"];
  let probes;
  // 与 EMERGENCY_DENY_BY_PROFILE.projectOwner 保持同一集合：恢复进 allow 的工具不得列入隐藏探针。
  if (profileKey === "projectOwner") probes = new Set(EMERGENCY_DENY_BY_PROFILE.projectOwner);
  // 普通/preOwner 只裁治理旁路/认领入口，不查其余（用户自有工具不动）
  else if (profileKey === "preOwner" || profileKey === "ordinary") probes = new Set();
  else if (profileKey === "leader" || profileKey === "campaignLead") {
    probes = new Set([
      ...common, "cluster_user_action", "session_send", "session_list", "workspace_open", "skill", "im_watch",
      "schedule_create", "schedule_edit", "schedule_list", "schedule_view", "ask_user_question", "present", ...CUA_HOST_TOOLS,
    ]);
  } else {
    probes = new Set([
      ...common, "subagent", "subagent_fork", "send_message", "list_agents", "wait_agent", "list_subagent_models",
      "session_send", "session_list", "workspace_open", "workspace_list", "skill", "im_watch", "im_memory",
      "schedule_create", "schedule_edit", "schedule_list", "schedule_view", "present", "ask_user_question", "todo_write",
      "cluster_team", "cluster_user_action", "cluster_peers", "cluster_peer_send", ...CUA_HOST_TOOLS,
    ]);
    if (!["reduce", "supervisor", "auditor"].includes(profileKey)) probes.add("cluster_task");
    if (profileKey === "workerReadonly" || profileKey === "verifier" || profileKey === "supervisor" || profileKey === "auditor") {
      probes.add("write"); probes.add("edit"); probes.add("apply_patch");
    }
  }
  const allowSet = new Set(nameList(allow));
  return new Set([...probes].filter((name) => !allowSet.has(name)));
}

/** 装 residual guard 前的防御性过滤：绝不把 allow 内工具或 PTC 保留入口 run_code 交给拒绝 guard。 */
export function residualGuardTargets(profileKey, residualNames, allow = MANAGED_ROLE_ALLOW_CANDIDATES[profileKey] ?? null) {
  const allowSet = new Set(nameList(allow));
  return [...new Set(nameList(residualNames).filter((name) => name && name !== "run_code" && !allowSet.has(name)))];
}

/** 回读残留的统一收口：allow 内工具永不算 unexpected、永不加 residual guard；其余残留按 strict 语义抛错/拦截。 */
function finalizeResidualVisibility({ profileKey, allow, tools, strict, residualVisible, batch, guarded, softIssues }) {
  const allowSet = new Set(nameList(allow));
  const ownExempt = new Set(["subagent", "list_subagent_models", "send_message", "list_agents", ...CUA_HOST_TOOLS]);
  const unexpected = residualVisible.filter((name) => !allowSet.has(name) && !ownExempt.has(name));
  const failVisible = (names) => { throw Object.assign(new Error(`裁剪后仍可见禁用工具：${names.join(", ")}`), { code: "tool_still_visible", residualVisible: [...names] }); };
  if (strict && unexpected.length > 0) failVisible(unexpected);
  const guardCandidates = strict ? residualVisible.filter((name) => ownExempt.has(name)) : residualVisible;
  const toGuard = residualGuardTargets(profileKey, guardCandidates, allow);
  let unguardedResidual = residualGuardTargets(profileKey, residualVisible, allow);
  if (toGuard.length > 0 && typeof tools.guard === "function") {
    const guardNames = new Set(toGuard);
    const extra = tools.guard((exec) => (exec && guardNames.has(exec.name)
      ? { reason: `当前角色不支持调用 ${exec.name}（受工具面限制）`, info: { name: "RoleToolDenied", code: "ROLE_TOOL_DENIED" } }
      : undefined));
    if (typeof extra === "function") batch.push(extra);
    guarded.push(...toGuard);
  }
  if (strict) { const guardedSet = new Set(guarded); unguardedResidual = unguardedResidual.filter((name) => !guardedSet.has(name)); }
  // 已知 CUA 工具必须真正被 guard 拒掉；缺 tools.guard 时仍 fail-closed，不携带可调用 CUA 启动节点。
  if (strict) { const unguardedCua = unguardedResidual.filter((name) => CUA_HOST_TOOLS.includes(name)); if (unguardedCua.length > 0) failVisible(unguardedCua); }
  if (toGuard.length > 0 || unguardedResidual.length > 0) softIssues.push(`residual_visible_guarded:${toGuard.join(",") || unguardedResidual.join(",")}`);
  return unguardedResidual;
}

/** 纯规格计算（不碰宿主副作用），供协调器、runner 与单测复用。 */
export function specForRoleProfile(profileKey, { writeScope = null, valuesRole = null } = {}) {
  switch (profileKey) {
    case "projectOwner":
      return {
        profileKey, allow: MANAGED_ROLE_ALLOW_CANDIDATES.projectOwner, deny: null,
        taskActions: [...(roleRule("projectOwner")?.task || [])], narrowRole: "projectOwner",
        valuesRole: "projectOwner", valuesContextName: "agent-cluster:project-owner-values-baseline", valuesOrder: 231,
        leaderGuard: false, suppress: false, writeScopeGuard: false, sessionSendDesc: true,
        ownerSendDesc: true, ownerSendGuard: true, ownerSubagentWork: false, ownerPluginManagerGuard: true,
        shadowPromptSections: OWNER_SHADOW_PROMPT_SECTIONS,
      };
    case "leader":
    case "campaignLead":
      return {
        profileKey, allow: MANAGED_ROLE_ALLOW_CANDIDATES[profileKey], deny: null,
        taskActions: [...(roleRule(profileKey)?.task || [])], narrowRole: profileKey,
        valuesRole: valuesRole || "leader", valuesContextName: "agent-cluster:leader-values-baseline", valuesOrder: 233,
        leaderGuard: true, suppress: false, writeScopeGuard: false, sessionSendDesc: false,
      };
    case "worker":
      return {
        profileKey, allow: MANAGED_ROLE_ALLOW_CANDIDATES.worker, deny: null,
        taskActions: [], narrowRole: null,
        valuesRole: "worker", valuesContextName: "agent-cluster:node-values-baseline", valuesOrder: 234,
        leaderGuard: false, suppress: true, writeScopeGuard: Array.isArray(writeScope) && writeScope.length > 0, sessionSendDesc: false,
      };
    case "workerReadonly":
      return {
        profileKey, allow: MANAGED_ROLE_ALLOW_CANDIDATES.workerReadonly, deny: null,
        taskActions: [], narrowRole: null,
        valuesRole: valuesRole || "worker", valuesContextName: "agent-cluster:node-values-baseline", valuesOrder: 234,
        leaderGuard: false, suppress: true, writeScopeGuard: false, sessionSendDesc: false,
      };
    case "ownerSubagentWork":
      return {
        profileKey, allow: MANAGED_ROLE_ALLOW_CANDIDATES.ownerSubagentWork, deny: null,
        taskActions: [], narrowRole: null,
        valuesRole: "worker", valuesContextName: "agent-cluster:node-values-baseline", valuesOrder: 234,
        identityContextName: OWNER_SUBAGENT_IDENTITY_CONTEXT,
        identityText: OWNER_SUBAGENT_IDENTITY_TEXT,
        identityOrder: OWNER_SUBAGENT_IDENTITY_ORDER,
        leaderGuard: false, suppress: true, writeScopeGuard: false, sessionSendDesc: false,
        ownerSubagentWork: true, ownerSendDesc: false, ownerSendGuard: false,
        shadowPromptSections: null,
      };
    case "verifier":
      return {
        profileKey, allow: MANAGED_ROLE_ALLOW_CANDIDATES.verifier, deny: null,
        taskActions: [], narrowRole: null,
        valuesRole: "verifier", valuesContextName: "agent-cluster:node-values-baseline", valuesOrder: 234,
        leaderGuard: false, suppress: true, writeScopeGuard: false, sessionSendDesc: false,
      };
    case "reduce":
    case "supervisor":
    case "auditor":
      return {
        profileKey, allow: MANAGED_ROLE_ALLOW_CANDIDATES[profileKey] || MANAGED_ROLE_ALLOW_CANDIDATES.reduce, deny: null,
        taskActions: [...(roleRule(profileKey)?.task || [])], narrowRole: null,
        valuesRole: profileKey, valuesContextName: "agent-cluster:node-values-baseline", valuesOrder: 234,
        leaderGuard: false, suppress: true, writeScopeGuard: false, sessionSendDesc: false,
      };
    case "preOwner":
      return {
        profileKey, allow: null, deny: PRE_OWNER_GOVERNANCE_DENY,
        taskActions: [...PRE_OWNER_TASK_ACTIONS], narrowRole: "preOwner",
        valuesRole: null, valuesContextName: null, valuesOrder: 233,
        leaderGuard: false, suppress: false, writeScopeGuard: false, sessionSendDesc: false,
      };
    case "ordinary":
    default:
      return {
        profileKey: "ordinary", allow: null, deny: ORDINARY_GOVERNANCE_DENY,
        taskActions: [], narrowRole: null,
        valuesRole: null, valuesContextName: null, valuesOrder: 233,
        leaderGuard: false, suppress: false, writeScopeGuard: false, sessionSendDesc: false,
      };
  }
}

function makeSignature(spec, writeScope) {
  return JSON.stringify({
    profileKey: spec.profileKey,
    writeScope: spec.writeScopeGuard ? [...(writeScope || [])].map(String).sort() : null,
    valuesRole: spec.valuesRole || null,
    taskActions: spec.taskActions || [],
    ...(spec.profileKey === "projectOwner" ? { allow: spec.allow, managementBaseline: true } : {}),
  });
}

/** 释放旧负责人 goal-surface 在 globalThis 共享表中的历史 layer（含 1948 字管理基线与旧价值观块）。 */
function cleanLegacyOwnerSurface(agent, batchDisposers = null) {
  try {
    const legacy = globalThis[LEGACY_OWNER_SURFACE_KEY];
    if (!(legacy instanceof WeakMap)) return 0;
    const old = legacy.get(agent);
    if (!old) return 0;
    const disposers = Array.isArray(old.disposers) ? [...old.disposers].reverse() : [];
    for (const fn of disposers) {
      try { if (typeof fn === "function") fn(); else if (fn && typeof fn.dispose === "function") fn.dispose(); } catch { /* ignore */ }
    }
    if (old.valuesGuidance && typeof old.valuesGuidance.dispose === "function") {
      try { old.valuesGuidance.dispose(); } catch { /* ignore */ }
    }
    legacy.delete(agent);
    return disposers.length;
  } catch {
    return 0;
  }
}

function onceFn(fn) {
  let called = false;
  return () => {
    if (called) return;
    called = true;
    try { if (typeof fn === "function") fn(); else if (fn && typeof fn.dispose === "function") fn.dispose(); } catch { /* ignore */ }
  };
}

function releaseBatchReverse(batch) {
  for (const fn of [...batch].reverse()) {
    try { onceFn(fn)(); } catch { /* continue */ }
  }
}

function makeRecordRelease(record) {
  let released = false;
  return () => {
    if (released) return;
    released = true;
    releaseBatchReverse(record.disposers);
    try {
      const reg = sharedRegistry();
      if (reg.get(record.agent) === record) reg.delete(record.agent);
    } catch { /* ignore */ }
  };
}

/**
 * 同步安装/复用某 agent 的受管角色白名单层（幂等，同 signature 不重装）。
 * 返回纯 JSON receipt（release 句柄只存共享记录，不进 JSON receipt 以免写账本循环引用）。
 */
export function applyManagedWhitelistSync({
  ctx, sessionId = null, agent: suppliedAgent = null, profileKey,
  writeScope = null, valuesRole = null, isTargetAllowed = null, readCards = null, readStandingRules = null,
  ownerToken = RUNNER_INSTANCE_TOKEN, includeValuesContext = true, strict = true,
  _noRestore = false,
} = {}) {
  let agent = suppliedAgent;
  try {
    if (!agent && sessionId) {
      const agents = ctx?.get?.("agents");
      agent = agents && typeof agents.get === "function" ? agents.get(sessionId) : null;
    }
  } catch { agent = null; }
  const sid = sessionId || sessionIdOfAgent(agent);
  if (!agent) {
    return { ok: false, profileKey, installed: false, changed: false, reason: "agent_not_live", sessionId: sid };
  }
  const tools = agentTools(agent);
  if (!tools || typeof tools.restrict !== "function" || typeof tools.get !== "function" || typeof tools.register !== "function") {
    return { ok: false, profileKey, installed: false, changed: false, reason: "agent_tools_unavailable", sessionId: sid };
  }
  const scopedWriteScope = Array.isArray(writeScope)
    ? writeScope
    : (typeof writeScope === "string" && writeScope.trim() ? [writeScope.trim()] : writeScope);
  const baseSpec = specForRoleProfile(profileKey, { writeScope: scopedWriteScope, valuesRole });
  let globalTools = tools;
  try { globalTools = ctx?.get?.("tools") || tools; } catch { globalTools = tools; }
  const spec = (baseSpec.profileKey === "projectOwner" && baseSpec.allow && !baseSpec.allow.includes("interrupt_agent")
    && isHostInterruptMounted(globalTools))
    ? { ...baseSpec, allow: [...baseSpec.allow, "interrupt_agent"] }
    : baseSpec;
  let readonlyState = null;
  if (spec.ownerSubagentWork) {
    readonlyState = ensureOwnerSubagentWorkspace(agent, ctx);
    refreshOwnerSubagentTargets(agent, ctx);
  }
  const signature = makeSignature(spec, scopedWriteScope);
  const reg = sharedRegistry();
  const existing = reg.get(agent);
  const existingHealthy = existing && existing.ownerToken === ownerToken
    && !hasSevereDegradedIssues(existing.receipt);
  if (existing && existing.signature === signature && existingHealthy) {
    return {
      ...existing.receipt, ok: true, installed: false, changed: false,
      ...(spec.ownerSubagentWork ? { workSandbox: { ...(readonlyState || {}) } } : {}),
    };
  }
  const previousRecord = existing || null;
  // 清理旧负责人 surface（首次接管时）
  cleanLegacyOwnerSurface(agent);
  if (existing) {
    try { existing.release(); } catch { /* 释放失败仍继续装新 */ }
  }
  const batch = [];
  const verifiedAbsent = [];
  const guarded = [];
  const residualVisible = [];
  const softIssues = [];
  let ignoredAllow = [];
  let appliedAllow = null;
  const shadowedPromptSections = [];
  try {
    // ① 继承层白名单或治理黑名单
    if (spec.allow) {
      const r = restrictAllowFiltered(tools, spec.allow, { agent, profileKey: spec.profileKey });
      if (r.dispose) batch.push(r.dispose);
      appliedAllow = [...r.allow];
      ignoredAllow = r.ignored;
    } else if (Array.isArray(spec.deny) && spec.deny.length) {
      const d = tools.restrict({ deny: spec.deny });
      if (typeof d === "function") batch.push(d);
    }
    let expectedNarrowParameters = null;
    // ② own 层窄 cluster_task（own 不受 restrict 影响，遮蔽继承同名工具）
    if (spec.taskActions.length) {
      try {
        const grabbed = tools.get("cluster_task", agent);
        const published = publishedDefinitionFor("cluster_task");
        const base = isCompleteToolDefinition(grabbed)
          ? grabbed
          : (isCompleteToolDefinition(published)
            ? published
            : (grabbed && (grabbed.parameters || grabbed.schema) ? grabbed : published || grabbed));
        // 基础 schema：优先真实完整定义，测试/细瘦宿主兜底最小 action 形状（宿主回读仍会校验本轮窄注册）。
        const baseSchema = (base?.parameters || base?.schema) || { type: "object", properties: { action: { type: "string" } } };
        expectedNarrowParameters = narrowTaskParameters(baseSchema, spec.taskActions, spec.narrowRole);
        const description = spec.profileKey === "preOwner"
          ? "工作区尚无在岗项目负责人时的认领入口（仅可用 plan/start；无团队时优先用 start 单件交办自动认领）"
          : `工作任务闭环。当前角色可用 action：${spec.taskActions.join("、")}。`;
        const disposeOwn = tools.register({ ...(base || { name: "cluster_task" }), description, parameters: expectedNarrowParameters });
        if (typeof disposeOwn === "function") batch.push(disposeOwn);
      } catch (error) {
        if (strict) throw error;
        expectedNarrowParameters = null;
        softIssues.push(`narrow_task_skipped:${shortError(error)}`);
      }
    }
    // ③ 负责人 session_send 分工说明窄覆盖（参数 schema 不变；own 占用冲突时跳过不阻断）
    if (spec.sessionSendDesc && typeof tools.register === "function") {
      try {
        const ss = findCompleteToolDefinition(tools, agent, "session_send");
        if (ss && ss.description !== SESSION_SEND_DESCRIPTION) {
          const dSs = tools.register({ ...ss, description: SESSION_SEND_DESCRIPTION });
          if (typeof dSs === "function") batch.push(dSs);
        } else if (!ss) {
          softIssues.push("session_send_desc_skipped:definition_unavailable");
        }
      } catch (error) {
        softIssues.push(`session_send_desc_skipped:${shortError(error).slice(0, 80)}`);
      }
    }
    // ③b Owner send_message 描述覆盖（完整定义优先；轻量句柄不可展开时跳过）
    if (spec.ownerSendDesc && typeof tools.register === "function") {
      try {
        const sm = findCompleteToolDefinition(tools, agent, "send_message");
        if (sm && sm.description !== OWNER_SEND_MESSAGE_DESCRIPTION) {
          const override = {
            ...sm,
            description: OWNER_SEND_MESSAGE_DESCRIPTION,
            ...(sm.parameters && typeof sm.parameters === "object"
              ? { parameters: JSON.parse(JSON.stringify(sm.parameters)) }
              : {}),
          };
          const dSm = tools.register(override);
          if (typeof dSm === "function") batch.push(dSm);
        } else if (!sm) {
          softIssues.push("send_message_desc_skipped:definition_unavailable");
        }
      } catch (error) {
        softIssues.push(`send_message_desc_skipped:${shortError(error).slice(0, 80)}`);
      }
    }
    // ④ Leader send_message 目标 guard + 写 worker writeScope guard
    if (spec.leaderGuard && typeof tools.guard === "function") {
      const guardFn = createLeaderSendMessageGuard(typeof isTargetAllowed === "function" ? isTargetAllowed : (target) => Boolean(target && target !== "lead"));
      const dGuard = tools.guard(guardFn);
      if (typeof dGuard === "function") batch.push(dGuard);
    }
    if (spec.writeScopeGuard && typeof tools.guard === "function") {
      const cwd = agent?.session?.header?.cwd || agent?.cwd || null;
      const dWs = tools.guard(createWriteScopeGuard(scopedWriteScope, cwd));
      if (typeof dWs === "function") batch.push(dWs);
    }
    if (spec.ownerPluginManagerGuard && typeof tools.guard === "function") {
      const dPm = tools.guard(createOwnerPluginManagerGuard());
      if (typeof dPm === "function") batch.push(dPm);
    }
    if (spec.ownerSendGuard) {
      refreshOwnerSubagentTargets(agent, ctx);
      const dOwnerSend = typeof tools.guard === "function"
        ? installOwnerSendMessageGuard(agent, tools, ownerSendMessageTargets(agent, ctx))
        : null;
      if (dOwnerSend) batch.push(dOwnerSend);
      else if (typeof tools.guard !== "function") softIssues.push("owner_send_guard_skipped:tools_guard_unavailable");
    }
    // ⑤ 遮蔽仍被裁掉工具的宿主提示段（agent 作用域同名空文本，空段渲染时自动丢弃）
    if (Array.isArray(spec.shadowPromptSections) && spec.shadowPromptSections.length) {
      const sp = agentSystemPrompt(agent);
      if (!sp || typeof sp.section !== "function") {
        softIssues.push("prompt_shadow_skipped:system_prompt_section_unavailable");
      } else {
        for (const section of spec.shadowPromptSections) {
          try {
            let order = null;
            if (typeof sp.getSectionOrder === "function") {
              try { order = sp.getSectionOrder(section.orderToken); } catch { order = null; }
            }
            if (section.optionalUnlessOrdered && typeof sp.getSectionOrder === "function" && !Number.isFinite(order)) {
              continue;
            }
            if (!Number.isFinite(order)) order = section.fallbackOrder;
            const disposeSection = sp.section({ name: section.name, order, text: "" });
            if (typeof disposeSection === "function") batch.push(disposeSection);
            shadowedPromptSections.push(section.name);
          } catch (error) {
            softIssues.push(`prompt_shadow_skipped:${section.name}:${shortError(error).slice(0, 80)}`);
          }
        }
      }
    }
    addStandingRulesContextForProfile({ systemPrompt: agentSystemPrompt(agent), managed: MANAGED_PROFILES.has(spec.profileKey), readStandingRules, strict, batch, softIssues }); attachOwnerManagementBaselineContext({ agent, profileKey: spec.profileKey, batch, strict, softIssues });
    if (includeValuesContext && spec.valuesContextName && spec.valuesRole && agentSystemPrompt(agent)) {
      const sp = agentSystemPrompt(agent); const roleForValues = spec.valuesRole;
      const cardsForValues = typeof readCards === "function" ? readCards : null;
      try {
        const dCtx = sp.context({
          name: spec.valuesContextName,
          order: spec.valuesOrder,
          required: true,
          interpolate: false,
          text: () => valuesRoleBlock(roleForValues, { cards: cardsForValues ? cardsForValues() : undefined }),
        });
        if (typeof dCtx === "function") batch.push(dCtx);
      } catch (error) {
        if (strict) throw error;
        softIssues.push(`values_context_skipped:${shortError(error)}`);
      }
    }
    if (spec.identityContextName && spec.identityText && agentSystemPrompt(agent)) {
      try {
        const dCtx = agentSystemPrompt(agent).context({
          name: spec.identityContextName,
          order: spec.identityOrder ?? spec.valuesOrder,
          required: true,
          interpolate: false,
          text: () => spec.identityText,
        });
        if (typeof dCtx === "function") batch.push(dCtx);
      } catch (error) {
        if (strict) throw error;
        softIssues.push(`values_context_skipped:${shortError(error)}`);
      }
    }
    if (spec.suppress && agentSystemPrompt(agent) && typeof agentSystemPrompt(agent).suppressRuntimeContext === "function") {
      try {
        const dSup = agentSystemPrompt(agent).suppressRuntimeContext();
        if (typeof dSup === "function") batch.push(dSup);
      } catch { /* 可选抑制能力缺失不阻断 */ }
    }
    // ⑥ 回读复核：窄 task enum/properties 正确；应裁工具不可见（restrict 未生效则 fail-closed）
    if (expectedNarrowParameters) {
      const taskDef = tools.get("cluster_task", agent);
      const gotEnum = taskDef?.parameters?.properties?.action?.enum;
      const expectedProps = Object.keys(expectedNarrowParameters.properties).sort();
      const gotProps = Object.keys(taskDef?.parameters?.properties || {}).sort();
      if (!taskDef) {
        if (strict) throw Object.assign(new Error("窄 cluster_task 回读缺失"), { code: "role_schema_unverified" });
        softIssues.push("narrow_task_readback_missing");
      } else if (taskDef.parameters && typeof taskDef.parameters === "object") {
        if (!sameStringSet(gotEnum, spec.taskActions) || !sameStringSet(gotProps, expectedProps)) {
          if (strict) throw Object.assign(new Error("窄 cluster_task 回读不一致"), { code: "role_schema_unverified" });
          softIssues.push("narrow_task_readback_mismatch");
        }
      }
      // 宿主 get 只返回轻量句柄（无 parameters）时无法比对 properties，注册未抛错即视为已生效
    }
    for (const probe of mustHideProbesFor(profileKey, spec.allow)) {
      let def;
      try { def = tools.get(probe, agent); } catch { def = null; }
      if (def === undefined || def === null) verifiedAbsent.push(probe);
      else residualVisible.push(probe);
    }
    // 普通/preOwner 画像若做了窄 cluster_task 或治理 deny，回读治理探针确认
    for (const probe of spec.deny || []) {
      try {
        if (tools.get(probe, agent) == null) {
          if (!verifiedAbsent.includes(probe)) verifiedAbsent.push(probe);
        } else if (!residualVisible.includes(probe)) {
          residualVisible.push(probe);
        }
      } catch { /* ignore */ }
    }
    // 全量可见面复核（若有 getAll）：可见工具必须 ⊆ allow（防止 restrict 无法隐藏的自有层工具漏网）
    if (spec.allow && typeof tools.getAll === "function") {
      try {
        const all = tools.getAll(agent);
        if (Array.isArray(all)) {
          for (const def of all) {
            const name = def && typeof def.name === "string" ? def.name : null;
            // PTC 保留入口 run_code 不属于白名单语义（allow 组装时已剔除且宿主不参与 restrict），
            // 全量复核必须同样豁免，否则 PTC root 的 getAll 只剩 run_code 时会被误判 residual。
            if (!name || name === "run_code" || spec.allow.includes(name)) continue;
            if (!residualVisible.includes(name)) residualVisible.push(name);
          }
        }
      } catch { /* getAll 不可用或抛错时以探针回读为准 */ }
    }
    const unguardedResidual = finalizeResidualVisibility({
      profileKey, allow: spec.allow, tools, strict, residualVisible, batch, guarded, softIssues,
    });
    const receipt = {
      ok: true, profileKey, installed: true, changed: true, sessionId: sid,
      ...(spec.allow
        ? {
            allowCount: spec.allow.length, allow: [...spec.allow], denied: [],
            ...(appliedAllow ? { appliedAllow } : {}),
          }
        : { denied: [...(spec.deny || [])] }),
      verifiedAbsent, guarded, residualVisible: unguardedResidual,
      ...(spec.shadowPromptSections ? { shadowedPromptSections: [...shadowedPromptSections] } : {}),
      ...(spec.ownerSubagentWork ? { workSandbox: { ...(readonlyState || {}) } } : {}),
      ...(softIssues.length ? { degradedIssues: softIssues } : {}),
      ...(ignoredAllow.length ? { ignored: ignoredAllow } : {}),
      appliedAt: new Date().toISOString(),
    };
    const record = {
      agent, profileKey, signature, ownerToken, disposers: batch, receipt, release: null,
      appliedAllow,
      installArgs: {
        writeScope: scopedWriteScope, valuesRole, isTargetAllowed, readCards, readStandingRules, includeValuesContext,
      },
      interruptMounted: spec.profileKey === "projectOwner" ? spec.allow?.includes("interrupt_agent") === true : false,
    };
    record.release = makeRecordRelease(record);
    reg.set(agent, record);
    return receipt;
  } catch (error) {
    releaseBatchReverse(batch);
    let restoredPreviousProfile = null;
    // 换画像失败时尝试恢复健康旧层；恢复失败由协调器保持安全 deny，绝不裸奔。
    if (!_noRestore && previousRecord && previousRecord.receipt?.ok === true) {
      try {
        const prevArgs = previousRecord.installArgs || {};
        const restored = applyManagedWhitelistSync({
          ctx, sessionId: sid, agent, profileKey: previousRecord.profileKey,
          writeScope: prevArgs.writeScope ?? null,
          valuesRole: prevArgs.valuesRole ?? null,
          isTargetAllowed: prevArgs.isTargetAllowed ?? null,
          readCards: prevArgs.readCards ?? null,
          readStandingRules: prevArgs.readStandingRules,
          includeValuesContext: prevArgs.includeValuesContext !== false,
          ownerToken: previousRecord.ownerToken,
          strict: false, _noRestore: true,
        });
        if (restored && restored.ok) restoredPreviousProfile = previousRecord.profileKey;
      } catch { /* 恢复失败走安全 deny */ }
    }
    const missing = Array.isArray(error?.residualVisible)
      ? error.residualVisible
      : Array.isArray(spec.deny) ? [...spec.deny] : [];
    return {
      ok: false, profileKey, installed: false, changed: false, sessionId: sid,
      reason: error?.code || "surface_install_failed", error: shortError(error),
      missing, verifiedAbsent: [], guarded: [], residualVisible: missing,
      ...(restoredPreviousProfile ? { restoredPreviousProfile } : {}),
    };
  }
}

/** 异步版（供 runner 使用；内部先取 agent 后同步装，失败抛 Error 由 runner 包 RunnerError）。 */
export async function applyManagedWhitelist(input) {
  let agent = input?.agent || null;
  const sessionId = input?.sessionId || null;
  if (!agent && sessionId) {
    try { agent = input.ctx?.get?.("agents")?.get?.(sessionId) || null; } catch { agent = null; }
    if (!agent) {
      try {
        const resolved = await input.ctx?.get?.("sessionController")?.resolveAgent?.(sessionId);
        agent = resolved?.agent || (resolved && typeof resolved === "object" && resolved.ctx ? resolved : null);
      } catch { agent = null; }
    }
  }
  return applyManagedWhitelistSync({ ...input, agent });
}

/** 释放某 agent 由共享表管理的 surface（幂等）。 */
export function releaseManagedWhitelistForAgent(agent) {
  if (!agent) return false;
  const rec = sharedRegistry().get(agent);
  if (!rec) return false;
  rec.release();
  return true;
}

function isPlanningTeam(team) {
  if (!team) return false;
  return team.planning === true || team.kind === "planning";
}

/**
 * 角色 surface 协调器：管理在岗负责人、常驻 Leader、未认领可认领会话与普通会话的 surface；
 * campaign 节点与受管成员（runner 已管的）按同源角色画像交给 runner 层并避免双装。
 */
export function createRoleSurfaceCoordinator({ ctx, engine, logger = () => {}, now = () => new Date() } = {}) {
  const myToken = Symbol("roleSurfaceCoordinator");
  const states = new WeakMap();
  const ownedAgents = new Set();
  const fallbackAgents = new Set();
  const fallbackLayers = new WeakMap();

  function releaseEmergencyDeny(agent) {
    const layers = fallbackLayers.get(agent);
    if (!layers) return false;
    fallbackLayers.delete(agent);
    fallbackAgents.delete(agent);
    for (const dispose of [...layers].reverse()) {
      try { if (typeof dispose === "function") dispose(); } catch { /* ignore */ }
    }
    return true;
  }

  // 安装失败时的降级不是「放任全量工具面」：尝试追加深风险 deny 兜底（不 reject 回合）。
  function applyEmergencyDeny(agent, profileKey) {
    if (fallbackLayers.has(agent)) return true;
    const list = EMERGENCY_DENY_BY_PROFILE[profileKey];
    const tools = agentTools(agent);
    if (!tools || typeof tools.restrict !== "function") return false;
    try {
      // 只读子代理兜底用 allow 白名单（避免 deny 黑名单漏 im_memory/terminal 等宿主扩展写工具）；其余画像沿用风险黑名单。
      const filter = profileKey === "ownerSubagentWork"
        ? { allow: [...MANAGED_ROLE_ALLOW_CANDIDATES.ownerSubagentWork] }
        : (Array.isArray(list) && list.length ? { deny: [...list] } : null);
      if (!filter) return false;
      const dispose = tools.restrict(filter);
      if (typeof dispose === "function") {
        fallbackLayers.set(agent, [dispose]);
        fallbackAgents.add(agent);
        return true;
      }
    } catch { /* 兜底失败也只能记录 degraded */ }
    return false;
  }
  const recent = new Map();
  const lastFail = new Map();
  const pendingOwnerSessions = new Set();
  // 区分 Owner 会话下两种原生 subagent：runner 以 provider="agent-cluster"（config.subagentProvider）派生的
  // campaign worker/verifier 子代理归 runner 管（external）；Owner 用原生 subagent 工具派出的核查子代理
  // 使用宿主原生 subagent provider（非 runnerSubagentProvider），才强制只读面。
  const subagentRunRoles = new Map(); // sessionId -> "runner" | "ownerNative"
  const RETRY_BACKOFF_MS = 5000;
  let disposed = false;

  function nowMs() {
    try {
      const value = typeof now === "function" ? now() : Date.now();
      if (value instanceof Date) return value.getTime();
      if (typeof value === "number" && Number.isFinite(value)) return value;
    } catch { /* ignore */ }
    return Date.now();
  }

  function isTempSession(sessionId) {
    try {
      const list = engine?.tempWorkspaceSessions?.list?.();
      if (Array.isArray(list) && list.some((item) => item?.sessionId === sessionId)) return true;
    } catch { /* ignore */ }
    try {
      const snap = engine?.projectOwners?.snapshot?.();
      for (const ws of Object.values(snap?.workspaces || {})) {
        for (const temp of Array.isArray(ws?.temps) ? ws.temps : []) {
          if (temp?.sessionId === sessionId) return true;
        }
      }
    } catch { /* ignore */ }
    return false;
  }

  function isActiveProjectOwner(sessionId) {
    if (!sessionId || isTempSession(sessionId)) return false;
    let snapshot = null;
    try { snapshot = engine?.projectOwners?.snapshot?.() || null; } catch { snapshot = null; }
    if (snapshot && snapshot.workspaces && typeof snapshot.workspaces === "object") {
      let found = false;
      for (const ws of Object.values(snapshot.workspaces)) {
        const p = ws?.primary;
        if (!p || p.sessionId !== sessionId) continue;
        found = (p.state === undefined || p.state === "active") && p.standdown !== true;
      }
      return found;
    }
    try { return engine?.isActiveProjectOwnerSession?.(sessionId) === true; } catch { return false; }
  }

  /** temp 管理器正在该 cwd 创建临时会话（已触发 agent/created 但尚未写入名册的竞态窗口）。 */
  function isPendingTempCreate(agent) {
    if (!agent) return false;
    const header = agent?.session?.header || {};
    const cwd = typeof header.cwd === "string" && header.cwd ? header.cwd : (typeof agent?.cwd === "string" ? agent.cwd : null);
    if (!cwd) return false;
    try {
      const service = engine?.tempWorkspaceSessions;
      if (service && typeof service.isPendingCreatePath === "function") return service.isPendingCreatePath(cwd) === true;
    } catch { /* ignore */ }
    return false;
  }

  function isPreOwnerCandidate(agent, sessionId) {
    if (!agent || !sessionId) return false;
    if (engine?.readOnly || engine?.quarantined) return false;
    const header = agent?.session?.header || {};
    if (header.origin || header.parentSession || header.parentSessionId) return false;
    if (header.delegationDepth > 0) return false;
    const cwd = typeof header.cwd === "string" && header.cwd ? header.cwd : (typeof agent?.cwd === "string" ? agent.cwd : null);
    if (!cwd || !isAbsolute(cwd)) return false;
    if (isPendingTempCreate(agent)) return false;
    try {
      const tempList = engine?.tempWorkspaceSessions?.list?.() || [];
      if (Array.isArray(tempList) && tempList.some((item) => item?.sessionId === sessionId)) return false;
    } catch { /* ignore */ }
    const targetPath = pathResolve(cwd);
    const aliases = new Set([cwd]);
    try {
      const mapping = typeof engine.projectOwnerWorkspacePaths === "function" ? engine.projectOwnerWorkspacePaths() : null;
      if (mapping && typeof mapping === "object") {
        for (const [id, value] of Object.entries(mapping)) {
          const candidatePath = typeof value === "string" ? value : value?.path;
          if (candidatePath && (() => { try { return pathResolve(candidatePath) === targetPath; } catch { return false; } })()) {
            aliases.add(id);
          }
        }
      }
    } catch { /* ignore */ }
    let snapshot = null;
    try {
      snapshot = typeof engine?.projectOwners?.snapshot === "function"
        ? engine.projectOwners.snapshot()
        : (engine?.projectOwners?.toJSON?.() || null);
    } catch { snapshot = null; }
    const spaces = snapshot && snapshot.workspaces && typeof snapshot.workspaces === "object" ? snapshot.workspaces : null;
    if (spaces) {
      for (const key of Object.keys(spaces)) {
        let samePath = false;
        try { samePath = pathResolve(key) === targetPath; } catch { samePath = false; }
        if (key === cwd || samePath) aliases.add(key);
      }
    }
    for (const alias of aliases) {
      try {
        if (typeof engine?.projectOwners?.livePrimary === "function" && engine.projectOwners.livePrimary(alias)) return false;
      } catch { /* ignore */ }
    }
    if (spaces) {
      for (const [key, ws] of Object.entries(spaces)) {
        if (!aliases.has(key)) continue;
        const primary = ws && typeof ws === "object" ? ws.primary : null;
        if (primary && (primary.state === undefined || primary.state === "active" || primary.standdown === true)) return false;
      }
    }
    // 无法读到名册时保守交给认领预检兜底
    return true;
  }

  function desiredSpecFor(sessionId, agent) {
    if (isActiveProjectOwner(sessionId)) return { profileKey: "projectOwner", valuesRole: "projectOwner" };
    if (isTempSession(sessionId)) return { profileKey: "external", valuesRole: null }; // 跨区临时会话由 temp 管理器/runner 管，绝不套 Owner 治理面
    // runner 派生的 campaign worker/verifier 子代理 parent 也是 Owner 会话，必须交还 runner（external），绝不能套只读核查面。
    if (subagentRunRoles.get(sessionId) === "runner") return { profileKey: "external", valuesRole: null };
    if (subagentRunRoles.get(sessionId) !== "ownerNative" && typeof engine?.runner?.sessionRole === "function") {
      try { if (engine.runner.sessionRole(sessionId)) return { profileKey: "external", valuesRole: null }; } catch { /* ignore */ }
    }
    // Owner 原生 subagent（含后代树）：统一工作子代理面（workspace-write + 干活工具，排除集群治理治理/宿主管理工具）。
    if (ownerSubagentParent(agent, sessionId)) return { profileKey: "ownerSubagentWork", valuesRole: "worker" };
    const ri = resolveTaskCallerRole(engine, sessionId);
    if (ri.role === "leader" && ri.team) {
      return { profileKey: "leader", valuesRole: (engine?.isPlanningLeaderSession?.(sessionId) === true || isPlanningTeam(ri.team)) ? "planner" : "leader" };
    }
    if (ri.role === "leader") {
      // 无常驻 team 的 leader = campaign lead 节点（runner 已管）
      return { profileKey: "external", valuesRole: null };
    }
    if (["member", "verifier", "reduce", "supervisor", "auditor", "campaignLead"].includes(ri.role)) {
      // campaign 节点已由 runner 装 surface；成员（原生 subagent）也由 runner 成员回调装
      return { profileKey: "external", valuesRole: null };
    }
    // 跨区临时会话创建中：必须判 external，绝不装 preOwner 窄 cluster_task（temp 管理器随后自装 NODE_DENIED 面）。
    if (isPendingTempCreate(agent)) return { profileKey: "external", valuesRole: null };
    if (isPreOwnerCandidate(agent, sessionId)) return { profileKey: "preOwner", valuesRole: null };
    return { profileKey: "ordinary", valuesRole: null };
  }

  function ownerSubagentParent(agent, sessionId) {
    if (subagentRunRoles.get(sessionId) === "runner") return null;
    const header = agent?.session?.header || {};
    if (header.origin !== "subagent") return null;
    if (!sessionId || isTempSession(sessionId)) return null;
    let cursor = header.parentSession || header.parentSessionId || agent?.session?.parentSession || null;
    if (!cursor || cursor === sessionId) return null;
    const seen = new Set();
    let hops = 0;
    while (cursor && !seen.has(cursor) && hops < 16) {
      // 父会话曾/现在是项目负责人 primary（含已停机未撤任）也保持只读核查约束，不因 Owner 停机回退普通面。
      if (isOwnerSessionKnown(cursor)) return cursor;
      seen.add(cursor);
      hops += 1;
      let parentAgent = null;
      try {
        const agents = ctx?.get?.("agents");
        parentAgent = agents && typeof agents.get === "function" ? agents.get(cursor) : null;
      } catch { parentAgent = null; }
      const parentHeader = parentAgent?.session?.header || {};
      cursor = parentHeader.parentSession || parentHeader.parentSessionId || parentAgent?.session?.parentSession || null;
    }
    return null;
  }

  function isOwnerSessionKnown(sessionId) {
    if (!sessionId) return false;
    if (isActiveProjectOwner(sessionId)) return true;
    let snapshot = null;
    try { snapshot = engine?.projectOwners?.snapshot?.() || null; } catch { snapshot = null; }
    if (snapshot && snapshot.workspaces && typeof snapshot.workspaces === "object") {
      for (const ws of Object.values(snapshot.workspaces)) {
        if (ws && ws.primary && ws.primary.sessionId === sessionId) return true;
      }
    }
    try { return engine?.isActiveProjectOwnerSession?.(sessionId) === true; } catch { return false; }
  }

  function computeProfile(sessionId) {
    try {
      const agents = ctx?.get?.("agents");
      const agent = agents && typeof agents.get === "function" ? agents.get(sessionId) : null;
      return desiredSpecFor(sessionId, agent).profileKey;
    } catch { return "ordinary"; }
  }

  function targetAllowedFor(sessionId, valuesRole, explicitTargetAllowed) {
    if (typeof explicitTargetAllowed === "function") return explicitTargetAllowed;
    return (target) => {
      try {
        if (typeof engine?.isLeaderTeamMemberTarget === "function") return engine.isLeaderTeamMemberTarget(sessionId, target);
      } catch { /* ignore */ }
      return false;
    };
  }

  function syncAgent(agent, { force = false, isTargetAllowed = null } = {}) {
    if (!agent || disposed) return { ok: false, reason: disposed ? "policy_disposed" : "missing_agent", installed: false };
    const sessionId = sessionIdOfAgent(agent);
    if (!sessionId) return { ok: false, reason: "missing_session", installed: false };
    const desired = desiredSpecFor(sessionId, agent);
    const reg = sharedRegistry();
    const current = reg.get(agent) || null;
    if (desired.profileKey === "projectOwner") refreshOwnerSubagentTargets(agent, ctx);

    if (desired.profileKey === "external") {
      releaseEmergencyDeny(agent);
      pendingOwnerSessions.delete(sessionId);
      // campaign 节点/成员由 runner 管理：共享记录若属本实例（误装过 preOwner/Owner 等），必须真正释放，
      // 不能只改 ownerToken 把 own 窄层/restrict 留给后续接手方；释放后清掉本实例持有状态。
      if (current && current.ownerToken === myToken) {
        try { current.release(); } catch { /* ignore */ }
        ownedAgents.delete(agent);
        states.delete(agent);
        lastFail.delete(agent);
        return { ok: true, profileKey: "external", active: false, installed: false, changed: true, released: true };
      }
      states.set(agent, { profileKey: "external", ownerToken: RUNNER_INSTANCE_TOKEN });
      return { ok: true, profileKey: "external", active: false, installed: false, changed: false };
    }

    if (!force && adoptLeaderSurface(current, desired, myToken, engine?.surfaceOwnerToken)) {
      ownedAgents.add(agent);
      states.set(agent, { profileKey: desired.profileKey, ownerToken: myToken });
    }

    if (!force && current && current.ownerToken === myToken && current.profileKey === desired.profileKey) {
      // 工作子代理：每次 pre-step 做轻量幂等沙箱校验（不漂移出 workspace-write）。
      if (desired.profileKey === "ownerSubagentWork") {
        ensureOwnerSubagentWorkspace(agent, ctx);
        refreshOwnerSubagentTargets(agent, ctx);
      }
      // preOwner/ordinary 等非受管外再检查签名；leader writeScope 不用于常驻
      // 上次降级安装（软失败/软跳过）必须允许下次重试，不得被同画像提前返回永久挡住。
      // residual_visible_guarded 等已有 guard 兜底的 soft issue 不触发每步释放重装。
      const degraded = hasSevereDegradedIssues(current.receipt);
      // projectOwner 画像签名相同也检查一次宿主 interrupt_agent 挂载状态是否变化（HMR 热挂载后下一拍即可同步一次）。
      const interruptMountChanged = desired.profileKey === "projectOwner" && (() => {
        try {
          const hostTools = ctx?.get?.("tools") || agentTools(agent);
          return (current.interruptMounted === true) !== isHostInterruptMounted(hostTools);
        } catch { return false; }
      })();
      if (current.signature && !degraded && !interruptMountChanged) {
        return {
          ...current.receipt, changed: false,
          ...(desired.profileKey === "ownerSubagentWork"
            ? { workSandbox: { ...(ownerSubagentWorkState(agent) || {}) } }
            : {}),
        };
      }
    }

    // 连续失败退避：首两次允许立即重试（外部依赖恢复可马上生效），之后每 5 秒最多重试一次。
    const lastFailure = lastFail.get(agent) || null;
    if (!force && lastFailure && lastFailure.profileKey === desired.profileKey
      && lastFailure.count >= 2 && (nowMs() - lastFailure.at) < RETRY_BACKOFF_MS) {
      return {
        ok: false, profileKey: desired.profileKey, installed: false, changed: false,
        reason: "surface_install_backoff", degraded: true, reject: false,
        active: desired.profileKey === "projectOwner",
        ...(current ? { retainedProfile: current.profileKey } : {}),
        failCount: lastFailure.count,
      };
    }

    // 若现有共享记录属于 runner 管理的受管节点但当前画像已非 external（如节点结束），统一接管切换
    const receipt = applyManagedWhitelistSync({
      ctx, sessionId, agent,
      profileKey: desired.profileKey,
      valuesRole: desired.valuesRole,
      isTargetAllowed: targetAllowedFor(sessionId, desired.valuesRole, isTargetAllowed),
      readCards: () => (typeof engine?.valuesItemsForPrompt === "function" ? engine.valuesItemsForPrompt() : undefined), readStandingRules: () => (typeof engine?.standingRulesItemsForPrompt === "function" ? engine.standingRulesItemsForPrompt() : undefined),
      ownerToken: myToken, strict: false,
    });
    if (receipt.ok) {
      releaseEmergencyDeny(agent);
      ownedAgents.add(agent);
      states.set(agent, { profileKey: desired.profileKey, ownerToken: myToken });
      lastFail.delete(agent);
      pendingOwnerSessions.delete(sessionId);
      recent.set(sessionId, { ...receipt, active: desired.profileKey === "projectOwner", at: new Date(now()).toISOString() });
      return { ...receipt, active: desired.profileKey === "projectOwner", reject: false };
    }
    const previousFailure = lastFail.get(agent) || null;
    const failure = previousFailure && previousFailure.profileKey === desired.profileKey
      ? { count: previousFailure.count + 1, at: nowMs(), profileKey: desired.profileKey }
      : { count: 1, at: nowMs(), profileKey: desired.profileKey };
    lastFail.set(agent, failure);
    const restored = typeof receipt.restoredPreviousProfile === "string";
    if (restored) releaseEmergencyDeny(agent);
    const emergency = restored ? false : applyEmergencyDeny(agent, desired.profileKey);
    logger(`role surface soft install skipped (${sessionId}, ${desired.profileKey}): ${receipt.reason || receipt.error || "failed"}${restored ? ` (restored ${receipt.restoredPreviousProfile})` : emergency ? " (emergency deny installed)" : ""}`);
    // 红线：生命周期 surface 裁剪失败绝不阻断会话聊天回合（禁止把工具裁剪失败升级成 turn reject）；
    // 但必须尽量收紧高风险工具，不能让负责人/Leader 带着全量工具面继续跑。
    return {
      ...receipt, ok: false, active: desired.profileKey === "projectOwner", reject: false, degraded: true,
      ...(emergency ? { emergencyDeny: true } : {}),
      ...(restored ? { restoredPreviousProfile: receipt.restoredPreviousProfile } : {}),
      failCount: failure.count,
    };
  }

  function installBySession(sessionId) {
    if (typeof sessionId !== "string" || !sessionId.trim()) return { ok: false, reason: "missing_session", installed: false };
    let agent = null;
    try { agent = ctx?.get?.("agents")?.get?.(sessionId.trim()) || null; } catch { agent = null; }
    if (!agent) return { ok: true, active: isActiveProjectOwner(sessionId), installed: false, reason: "agent_not_live", sessionId };
    return syncAgent(agent);
  }

  /**
   * 按 subagent/start 的权威 info.provider 区分 runner 子代理与 Owner 原生工具子代理：
   * - provider === runner 的 subagentProvider（缺省 "agent-cluster"）：标 runner，释放协调器临时层并交还 runner；
   * - 其它 provider（宿主原生 subagent 工具）：标 ownerNative，强制只读面与只读沙箱。
   * options 可传字符串 provider 或 { provider }；未传时按已记录归属与 runner.sessionRole 判定。
   */
  function installOwnerSubagentSession(sessionId, options = {}) {
    if (typeof sessionId !== "string" || !sessionId.trim()) return { ok: false, reason: "missing_session", installed: false };
    const sid = sessionId.trim();
    const rawProvider = typeof options === "string" ? options : options?.provider;
    const provider = typeof rawProvider === "string" && rawProvider.trim() ? rawProvider.trim() : null;
    if (provider) {
      const runnerProvider = String(engine?.runner?.config?.subagentProvider || "agent-cluster");
      if (subagentRunRoles.size >= 2000 && !subagentRunRoles.has(sid)) subagentRunRoles.delete(subagentRunRoles.keys().next().value);
      subagentRunRoles.set(sid, provider === runnerProvider ? "runner" : "ownerNative");
    }
    let agent = null;
    try { agent = ctx?.get?.("agents")?.get?.(sid) || null; } catch { agent = null; }
    if (!agent) return { ok: true, installed: false, reason: "agent_not_live", sessionId: sid };
    const desired = desiredSpecFor(sid, agent);
    if (desired.profileKey !== "ownerSubagentWork") {
      // 若此前 agent/created 阶段装过临时只读层，这里立即释放（external 分支只释放本协调器 own 记录，不动 runner 层）。
      if (desired.profileKey === "external") {
        try { return { ...syncAgent(agent), ownerSubagentWork: false, subagentRole: subagentRunRoles.get(sid) || null }; } catch { /* ignore */ }
      }
      return { ok: true, installed: false, reason: "not_owner_subagent", profileKey: desired.profileKey, sessionId: sid };
    }
    return { ...syncAgent(agent), ownerSubagentWork: true };
  }

  function installAgent(agent) {
    return syncAgent(agent);
  }

  function onAgentCreated(agent) {
    if (!agent || disposed) return { ok: true, installed: false };
    const sid = sessionIdOfAgent(agent);
    if (!sid) return { ok: true, installed: false };
    // 新会话在 created 当时按根会话/已有名册立即定画像（普通会话首步即裁掉 4 件 cluster_*；
    // campaign 节点/成员后续由 runner 装入对应角色面，会原子替换本层，不留交集残留）。
    const desired = desiredSpecFor(sid, agent);
    if (desired.profileKey === "external") return { ok: true, installed: false, reason: "external_session_profile", sessionId: sid };
    return syncAgent(agent);
  }

  /** 首认领成功后仅登记待切换；当前 step 不释放/重装已可见工具，下一 pre-step 由 syncAgent 自然切换。 */
  function scheduleAfterStep(sessionId) {
    if (typeof sessionId === "string" && sessionId.trim()) pendingOwnerSessions.add(sessionId.trim());
    return { ok: true, scheduled: true, sessionId: typeof sessionId === "string" ? sessionId.trim() : null };
  }

  function beforeStep(agent) {
    // 任何 surface 异常都不允许 reject 用户/负责人回合（负责人回合只能由 stop/standdown 显式停机拦截）。
    if (disposed) return { ok: true, reject: false, active: false, degraded: true };
    try {
      const receipt = syncAgent(agent);
      if (receipt.profileKey === "external") return { ok: true, active: false, reject: false };
      return { ok: true, active: receipt.active === true, reject: false, ...(receipt.ok ? {} : { degraded: true }) };
    } catch (error) {
      return { ok: true, active: false, reject: false, degraded: true, receipt: { ok: false, reason: shortError(error) } };
    }
  }

  function sweep() {
    const installed = [];
    let list = [];
    try {
      const agents = ctx?.get?.("agents");
      const raw = agents?.list?.();
      list = Array.isArray(raw) ? raw : [];
    } catch { list = []; }
    for (const agent of list) {
      if (!agent || agent.disposed === true || agent.status === "disposed") continue;
      const receipt = syncAgent(agent);
      if (receipt.installed || receipt.changed) installed.push(receipt);
    }
    return { ok: true, scanned: list.length, installed };
  }

  function releaseAgent(agent) {
    if (!agent) return false;
    releaseEmergencyDeny(agent);
    const released = releaseManagedWhitelistForAgent(agent);
    ownedAgents.delete(agent);
    states.delete(agent);
    lastFail.delete(agent);
    const sid = sessionIdOfAgent(agent);
    if (sid) pendingOwnerSessions.delete(sid);
    return released;
  }

  function dispose() {
    if (disposed) return { ok: true, released: 0 };
    disposed = true;
    let released = 0;
    for (const agent of [...ownedAgents]) {
      const rec = sharedRegistry().get(agent);
      if (rec && rec.ownerToken === myToken) {
        rec.release();
        released += 1;
      }
      ownedAgents.delete(agent);
    }
    for (const agent of [...fallbackAgents]) releaseEmergencyDeny(agent);
    return { ok: true, released };
  }

  return {
    isActiveProjectOwner,
    computeProfile,
    syncAgent,
    syncAgentProfile: installBySession,
    installAgent,
    installBySession,
    installOwnerSubagentSession,
    onAgentCreated,
    beforeStep,
    sweep,
    releaseAgent,
    dispose,
    scheduleAfterStep,
    recentReceipts: () => [...recent.values()],
  };
}
