/**
 * runner.js — 节点执行器（方案 §7 执行环）。
 *
 * 每个节点是一次真实会话（默认：在目标工作区新建独立会话并注入任务），
 * 或一条 subagent activation（可选，要求父 agent 仍存活；失败即节点失败，不自动回退会话模式）。
 * 节点结果、token、停止原因都从会话事件里取，不靠提示词自报；结构化结果再解析。
 *
 * 安全边界（task-16 / W9-1 真实 API）：
 * - 只读阶段（S0/S1）或 writeMode=readOnly 的节点，必须有可用的只读能力：
 *   宿主 permissionPresets 能用 resolve('read-only') 解析出只读预设、提供
 *   set(session, preset) 写入口与 current(session) 复核口，且 sessionController
 *   能 create/prompt；任一缺失即抛 RunnerError(code=readonly_unavailable)，绝不启动。
 *   sandbox.describe()/enforcement 不是 DSH 0.4 的必需 API，仅作旁路观测，不参与放行。
 * - 节点权限三档（W25-B）：node.permission ∈ readonly|workspace|full（缺省按 readonly）。
 *   会话创建后先用 applyNodePermission 做 resolve → set → current 三步复核，把会话切到
 *   read-only / workspace-write / danger-full-access；成功才发 prompt，失败节点失败、不发 prompt。
 *   结束时按 permission 断言预设没有漂移（readonly 再写一次只读并复核；workspace/full 核对 current）。
 * - 硬超时和 abort 会真正停止会话/子代理（cancel + AbortController + activation.dispose），
 *   并把 outcome 标成 failed/timeout 或 cancelled/aborted，绝不伪装成 completed。
 * - 只读沙箱的 timer 可注入（options.clock），测试不真等待。
 */
import { createHash, randomUUID } from "node:crypto";
import { RESULT_ENVELOPE_VERSION, envelopeDigest, validateEnvelope } from "./artifacts.js";
import { applyNativeSessionTitles } from "./native-sessions.js";
import { parseNodeResult, nodePrompt } from "./planner.js";
import {
  installMemberGuidanceSync,
  NODE_DENIED_TOOLS,
  nodeSurfaceDeniedReason,
  nodeSurfaceDenyFor,
} from "./node-surface.js";
import { roleForNode } from "./role-rules.js";
import { applyManagedWhitelist, applyManagedWhitelistSync, releaseManagedWhitelistForAgent } from "./role-surface.js";
import { TeamRegistry, hasRunningTeamMembers } from "./team.js";
import { sameWorkspacePath, workspaceMainDirectory, workspaceViewPath } from "./workspace-path.js";
import { agentFromResolvedResult, buildSubagentActivationSpec, startSubagentActivation } from "./runner-subagent-activation.js";
export { agentFromResolvedResult, buildSubagentActivationSpec, startSubagentActivation };

const READ_ONLY_PRESET = "read-only";
const WORKSPACE_WRITE_PRESET = "workspace-write";
const FULL_ACCESS_PRESET = "danger-full-access";
// W25-B：节点权限三档 → 宿主 preset。三档都走真实的 resolve/set/current 三步复核。
const NODE_PERMISSION_PRESETS = Object.freeze({
  readonly: READ_ONLY_PRESET,
  workspace: WORKSPACE_WRITE_PRESET,
  full: FULL_ACCESS_PRESET,
});
const DEFAULT_NODE_PERMISSION = "readonly";
const NODE_PERMISSION_NAMES = Object.keys(NODE_PERMISSION_PRESETS);
// 结束时需要“断言”而不是“重写”的档位：除 readonly 外只核对 current，不回写。
const SUBAGENT_SESSION_GONE = new Set([
  "session_resolver_unavailable",
  "session_object_unavailable",
  "session_resolve_failed",
  "agent_unresolved",
]);

const VERIFY_ONLY_PERMISSIONS = new Set(["workspace", "full"]);
const DEFAULT_NODE_TIMEOUT_MS = 20 * 60 * 1000;
const STAGE_NAMES = new Set(["S0", "S1", "S2", "S3", "S4"]);
const WRITE_MODE_NAMES = new Set(["readOnly", "partitioned", "shared"]);
// 执行体 mode：只有真跑过的分支才能写 modeUsed。inline 是 spec 0004 的下一波形态，
// 现在必须被明确拒绝（见 resolveNodeMode），不能静默落成 session。
const SUPPORTED_NODE_MODES = new Set(["session", "subagent"]);
const KNOWN_NODE_MODES = new Set(["session", "subagent", "inline"]);

/**
 * W29 节点生命周期收尾（task-101）：
 * 节点跑完（完成/失败/取消/超时）后由插件确定性收尾，避免“每个节点留一个常驻会话 +
 * 一个临时工作区”长期堆积。DSH 0.4 宿主事实：
 * - `sessionController.cancel({sessionId})` 只中断当前回合，不归档、不释放会话；
 * - `sessionController.state(sessionId)` 只读、不唤醒会话；
 * - `workspaceRegistry.archiveSession(sessionId,{stopActivity:true})` 才是“停活动 + 归档”；
 * - `workspaceRegistry.delete(workspaceId)` 只允许删除**本插件创建**的工作区；
 * - `permissionPresets.set(session,preset)` 可重复降权，但升级会被宿主拒绝。
 * 所有字段非法时 fail-closed 回落安全默认并记 notes（随 campaign 快照持久，不静默）。
 */
export const DEFAULT_LIFECYCLE_CONFIG = Object.freeze({
  // 收口/取消时断言没有“跑着/排队/等输入”的残留会话；读不到状态按未验证处理，不猜已静止。
  enforceNoTail: true,
  // 节点结束后归档会话（archiveSession），否则运行期常驻会话会一直堆积。
  archiveNodeSessions: true,
  // 只删除插件自己 create 出来、且没有共享写历史的工作区；回收站只在 shell 层存在，这里直接删。
  deleteCreatedWorkspace: true,
  // 复位失败不阻断归档，但要留 residual 让收口/审计看见。
  keepNodePermission: false,
  restoreNodePermission: READ_ONLY_PRESET,
  // wait/state 复核的总预算；超时只记 residual，不 throw。
  retireTimeoutMs: 5000,
});

/**
 * 归一化 lifecycle 配置：缺省取安全默认；显式非法值回落安全默认并写 notes。
 * 幂等：对已归一化（含 notes）的配置再调用不会重复记 notes。
 */
export function normalizeLifecycleConfig(raw, { defaults = DEFAULT_LIFECYCLE_CONFIG } = {}) {
  const notes = [];
  let source = raw;
  if (source === undefined || source === null) {
    source = {};
  } else if (!isPlainObject(source)) {
    notes.push({ code: "invalid_lifecycle_config", field: "lifecycle", message: "lifecycle 必须是普通对象" });
    source = {};
  }
  const priorNotes = Array.isArray(source.notes) ? source.notes.filter((note) => isPlainObject(note)).slice(0, 20) : [];
  const readBoolean = (field, fallback, invalidFallback) => {
    const value = source[field];
    if (value === undefined) return fallback;
    if (typeof value === "boolean") return value;
    notes.push({
      code: "invalid_lifecycle_value",
      field,
      message: `${field} 必须是布尔值`,
      value: value === null ? null : typeof value,
      fallback: invalidFallback,
    });
    return invalidFallback;
  };
  const retireTimeoutMs = (() => {
    const value = source.retireTimeoutMs;
    if (value === undefined) return defaults.retireTimeoutMs;
    const numeric = Number(value);
    // 边界与 lib/index.js 保持一致：500..600000 的整数；非法值回落默认 5000 并记 note。
    if (Number.isInteger(numeric) && numeric >= 500 && numeric <= 600_000) return numeric;
    notes.push({
      code: "invalid_lifecycle_value",
      field: "retireTimeoutMs",
      message: "retireTimeoutMs 必须是 500..600000 的整数",
      fallback: defaults.retireTimeoutMs,
    });
    return defaults.retireTimeoutMs;
  })();
  const restoreNodePermission = (() => {
    const value = source.restoreNodePermission;
    if (value === undefined) return defaults.restoreNodePermission || READ_ONLY_PRESET;
    if (value === READ_ONLY_PRESET) return READ_ONLY_PRESET;
    // 只允许降到只读：把节点会话复位成 workspace/full 等于放大权限，直接 fail-closed。
    notes.push({
      code: "invalid_lifecycle_value",
      field: "restoreNodePermission",
      message: "restoreNodePermission 只允许 read-only",
      value: typeof value === "string" ? value : typeof value,
      fallback: READ_ONLY_PRESET,
    });
    return READ_ONLY_PRESET;
  })();
  return {
    enforceNoTail: readBoolean("enforceNoTail", defaults.enforceNoTail, true),
    archiveNodeSessions: readBoolean("archiveNodeSessions", defaults.archiveNodeSessions, false),
    deleteCreatedWorkspace: readBoolean("deleteCreatedWorkspace", defaults.deleteCreatedWorkspace, false),
    keepNodePermission: readBoolean("keepNodePermission", defaults.keepNodePermission, false),
    restoreNodePermission,
    retireTimeoutMs,
    notes: [...priorNotes, ...notes].slice(0, 20),
  };
}

/** 写进 campaign 的不可变快照：配置 + 归一化时间 + 非法项 notes。 */
export function snapshotLifecycleConfig(raw, at) {
  const normalized = normalizeLifecycleConfig(raw);
  return { ...normalized, capturedAt: at || new Date().toISOString() };
}

// TurnTracker 保留上限（W18b-R）：tracker 监听整个宿主的所有 session/event，
// 不加界限时会把“每会话 40 条大文本”无限放大成插件自己的内存泄漏。
const TRACKER_SESSIONS_LIMIT = 32;
const TRACKER_MESSAGES_PER_SESSION = 8;
const TRACKER_TEXT_CHARS = 16000;
const TRACKER_SESSION_TEXT_CHARS = 48000;
// W21b：单回合完整文本。结果 envelope 可能被宿主拆成多条 assistant 消息，
// 8 条/16K 的窗口只够看尾部；这里按回合累计（有界），解析器拿完整 span。
const TRACKER_TURN_TEXT_CHARS = 262144;
const TRACKER_ELLIPSIS = "…";
// W68-hardening / W70-3.0：每会话保留的原始 usage 收据上限（持久身份 = sessionId + seq）。
const TRACKER_USAGE_RECEIPTS_PER_SESSION = 64;
const USAGE_RECEIPT_ID_MAX = 200;
const RAW_USAGE_ZERO = Object.freeze({ uncachedInput: 0, cacheRead: 0, cacheWrite: 0, output: 0 });
const RAW_USAGE_KEYS = Object.freeze(["uncachedInput", "cacheRead", "cacheWrite", "output"]);
// W70-3 D1：宿主 usage 字段名 → 内部四桶。首项是规范桶名，其余是已观测到的宿主别名。
// 真实宿主形状 `{inputTokens,outputTokens,cacheReadTokens,totalTokens}` 的 inputTokens 是未命中
// 缓存输入（与 cacheReadTokens 可加总为 totalTokens），因此 inputTokens 只映射 uncachedInput，
// 不做“inputTokens - cacheReadTokens”推算，避免对已含缓存的其它 provider 双计。
const RAW_USAGE_ALIASES = Object.freeze({
  uncachedInput: Object.freeze(["uncachedInput", "uncachedInputTokens", "inputTokens", "uncached_input_tokens", "input", "promptTokens", "prompt_tokens"]),
  cacheRead: Object.freeze(["cacheRead", "cacheReadTokens", "cachedInputTokens", "cached_tokens", "cache_read_input_tokens", "cachedTokens", "cached"]),
  cacheWrite: Object.freeze(["cacheWrite", "cacheWriteTokens", "cacheWriteInputTokens", "cache_write_tokens", "cache_creation_input_tokens"]),
  output: Object.freeze(["output", "outputTokens", "completionTokens", "completion_tokens"]),
});

function rawUsageZero() {
  return { uncachedInput: 0, cacheRead: 0, cacheWrite: 0, output: 0 };
}

function rawUsageNumber(value) {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return null;
  return Math.trunc(value);
}

function pickRawUsageField(usage, keys) {
  for (const key of keys) {
    if (!Object.prototype.hasOwnProperty.call(usage, key)) continue;
    const value = usage[key];
    if (value === undefined || value === null) continue;
    return { present: true, value: rawUsageNumber(value) };
  }
  return { present: false, value: null };
}

/**
 * W70-3 D1：把一次调用的 usage 统一归一成内部四桶。收据适配层（`extractUsageReceipt` 与
 * `TurnTracker.collectReceipt`）共用此函数，保证 assistant/message、stream、attempt 同一口径。
 * - 规范四桶形状（出现任一规范桶名且没有宿主别名）：四桶必须齐全合法，缺任一桶 → known:false
 *   （保持真缺桶 fail-closed；`buckets` 保留已合法解析的桶，便于诊断且绝不会被误判为完整收据）。
 * - 宿主别名形状：沿用 extractUsageReceipt 约定，input/output 必填，缺失的 cacheRead/cacheWrite
 *   视为 0（无缓存调用的宿主不输出这两个字段）；任一出现字段非法或 input/output 缺失 → known:false。
 * 返回的 `buckets` 在 known:false 时可能是部分桶，调用方不得把它补零成完整收据。
 */
function canonicalizeUsageBuckets(usage) {
  if (!isPlainObject(usage)) return { known: false, buckets: {}, reason: "usage_missing" };
  const hasOwn = (key) => Object.prototype.hasOwnProperty.call(usage, key);
  const hasCanonicalKey = RAW_USAGE_KEYS.some((key) => hasOwn(key));
  const hasAliasKey = RAW_USAGE_KEYS.some((bucket) => RAW_USAGE_ALIASES[bucket].some((key) => key !== bucket && hasOwn(key)));
  const strictCanonical = hasCanonicalKey && !hasAliasKey;
  const buckets = {};
  let missing = false;
  let invalid = false;
  for (const bucket of RAW_USAGE_KEYS) {
    const picked = pickRawUsageField(usage, RAW_USAGE_ALIASES[bucket]);
    if (picked.present) {
      if (picked.value === null) invalid = true;
      else buckets[bucket] = picked.value;
      continue;
    }
    if (strictCanonical || bucket === "uncachedInput" || bucket === "output") missing = true;
    else buckets[bucket] = 0;
  }
  if (missing || invalid) return { known: false, buckets, reason: "usage_invalid" };
  return { known: true, buckets };
}

/**
 * W70-3.0 兼容 helper：从宿主持久 session 事件 `assistant/message` 提取一次模型调用的
 * 原始四桶用量收据。`receiptId = "usage:<sessionId>:<seq>"` 只用宿主稳定身份；拿不到
 * sessionId 或 seq 时不编造身份（receiptId:null, known:false）。`known:true` 仅当
 * inputTokens/outputTokens 是有限非负数且缓存桶（若出现）合法。
 * 同一 `assistant/message` 只产生一条收据，团队汇总按 receiptId 幂等（不读流式 chunk，
 * 不与 `llm/stream` 双计；失败/取消但已持久化的消息同样有一条收据）。
 * 返回 null 表示事件不是 assistant/message，不是“零用量收据”。
 * @returns {null|{receiptId:string|null,sessionId:string|null,seq:number|null,source:"assistant/message",known:boolean,buckets:{uncachedInput:number,cacheRead:number,cacheWrite:number,output:number},reason?:string}}
 */
export function extractUsageReceipt(sessionId, event) {
  if (!event || event.type !== "assistant/message") return null;
  const sid = typeof sessionId === "string" && sessionId
    ? sessionId
    : (typeof event.sessionId === "string" && event.sessionId ? event.sessionId : null);
  const seq = typeof event.seq === "number" && Number.isFinite(event.seq) ? event.seq : null;
  const receiptId = sid && seq !== null ? `usage:${sid}:${seq}` : null;
  const base = { receiptId, sessionId: sid, seq, source: "assistant/message" };
  const usage = assistantMessageUsage(event);
  if (!isPlainObject(usage)) {
    return { ...base, known: false, buckets: rawUsageZero(), reason: "usage_missing" };
  }
  const canonical = canonicalizeUsageBuckets(usage);
  if (!canonical.known) {
    return { ...base, known: false, buckets: rawUsageZero(), reason: "usage_invalid" };
  }
  const buckets = canonical.buckets;
  if (!receiptId) {
    return { ...base, known: false, buckets, reason: "receipt_identity_unavailable" };
  }
  return { ...base, known: true, buckets };
}

/**
 * W70-3 P2：宿主 `assistant/message` 的 usage 读取口径统一在这里——DSH 0.4 的
 * SessionEventMap 把可选用量放在 `event.data.usage`。提取收据与
 * TurnTracker.collectReceipt（host 收据）必须读同一份 usage，不能一边 known 一边 usage_missing。
 */
function assistantMessageUsage(event) {
  const data = event?.data;
  if (!data || typeof data !== "object") return null;
  return data.usage ?? null;
}

/**
 * W70-3 P1：每会话 usageRaw 明细窗口（64 条）有界时的 fail-closed 溢出标记。
 * 一旦 dropped>0，snapshot.usageReceipts/team.usage.receipts 末尾追加这一条稳定 receiptId
 * 的合成收据：known:false、零占位桶（不会因 normalizer 把零桶洗成 known 0）、显式 reason。
 * 它不计入 usageRaw.receiptCount/knownCount/unknownCount，也不携带任何真实桶数——
 * 只声明“还有 dropped 条真实收据未列明”，让 engine 预算把覆盖降级为 lower_bound_only/unknown。
 */
function usageOverflowMarker(sid, dropped) {
  const full = `usage:${sid}:overflow`;
  const receiptId = full.length <= USAGE_RECEIPT_ID_MAX
    ? full
    : `usage:${sha256Hex(sid).slice(0, 32)}:overflow`;
  return {
    receiptId,
    sessionId: sid,
    seq: null,
    source: "usage:overflow",
    known: false,
    buckets: rawUsageZero(),
    reason: "receipt_window_truncated",
    dropped,
  };
}

/** 归一化 usage：不同适配器字段名可能不同，能拿到多少记多少。 */
export function normalizeUsage(usage) {
  if (!usage || typeof usage !== "object") return { input: 0, output: 0, cached: 0 };
  const pick = (...keys) => {
    for (const key of keys) if (typeof usage[key] === "number") return usage[key];
    return 0;
  };
  return {
    input: pick("inputTokens", "input", "promptTokens", "prompt_tokens"),
    output: pick("outputTokens", "output", "completionTokens", "completion_tokens"),
    cached: pick("cacheReadTokens", "cachedInputTokens", "cached_tokens", "cacheRead"),
  };
}

function textOfContent(content) {
  if (!Array.isArray(content)) return "";
  return content
    .filter((block) => block && block.type === "text")
    .map((block) => String(block.text || ""))
    .join("\n")
    .trim();
}

/** 把一段文本打包成 user/message，来源标明是编排者转交。 */
export function buildUserMessage(text, senderSessionId) {
  return {
    id: randomUUID(),
    role: "user",
    content: [{ type: "text", text: String(text) }],
    source: {
      kind: "agent-message",
      form: "relay",
      ...(senderSessionId ? { senderSessionId } : {}),
    },
  };
}

/** runner 的可判别错误：调用方/engine 依据 code 决定是否 fail-closed。 */
export class RunnerError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = "RunnerError";
    this.code = code;
    this.details = details && typeof details === "object" ? details : {};
  }
}

function getService(ctx, name) {
  if (!ctx) return undefined;
  try {
    if (typeof ctx.get === "function") {
      const value = ctx.get(name);
      if (value) return value;
    }
  } catch {
    // 可选服务：探测失败按缺失处理，不把整个 runner 拖垮。
  }
  try {
    // Cordis 上下文代理对未 inject 的服务做属性访问会同步抛
    // `cannot get property "X" without inject`（W47 真机事故）；属性回落只给假宿主用，
    // 必须同样吞掉，绝不让「探测能力」变成节点失败。
    return ctx[name] || undefined;
  } catch {
    return undefined;
  }
}

/** 兼容宿主对象/ctx 两种形状：{ctx:{get,on}} 或直接 {get,on}。 */
function asHostContext(value) {
  if (!value) return value;
  if (typeof value.get === "function") return value;
  if (value.ctx && typeof value.ctx.get === "function") return value.ctx;
  return value;
}

function normalizeStage(stage) {
  const value = String(stage || "").trim().toUpperCase();
  return STAGE_NAMES.has(value) ? value : null;
}

/** 真实只读预设写入口：DSH 0.4 为 permissionPresets.set(session, preset)。 */
function detectPresetWriter(permissionPresets) {
  if (!permissionPresets || typeof permissionPresets !== "object") return null;
  return typeof permissionPresets.set === "function" ? "set" : null;
}

function realClock() {
  return {
    now: () => Date.now(),
    setTimeout: (fn, ms) => setTimeout(fn, ms),
    clearTimeout: (id) => clearTimeout(id),
  };
}

function shortError(error, max = 200) {
  return String(error?.message || error || "unknown error").slice(0, max);
}

/** mode 字段归一：只把字符串去空白；其它类型原样转字符串以便 fail-closed 拒绝。 */
function normalizeModeValue(value) {
  if (value === undefined || value === null) return "";
  return typeof value === "string" ? value.trim() : String(value).trim();
}

/**
 * 归一化执行体 mode（node.sessionMode 优先，其次 campaign.policy.nodeMode，缺省 session）。
 * 未知值/未实现值一律 valid=false，由 execute 在拿槽位、建会话之前直接给结构化失败：
 * 绝不把传入值当 modeUsed 回显，也不静默按 session 跑（spec 0007 §1.6）。
 */
function resolveNodeMode(node, campaign) {
  const configured = normalizeModeValue(node?.sessionMode)
    || normalizeModeValue(campaign?.policy?.nodeMode)
    || "session";
  if (SUPPORTED_NODE_MODES.has(configured)) {
    return { configured, expectedMode: configured, mode: configured, valid: true, reason: null, fixHints: [] };
  }
  const known = KNOWN_NODE_MODES.has(configured);
  return {
    configured,
    expectedMode: configured,
    mode: null,
    valid: false,
    code: "invalid_mode",
    reason: known ? `${configured}_mode_not_implemented` : `unknown_mode:${configured}`,
    fixHints: known
      ? ["inline 执行体属 spec 0004（下一波），当前只支持 session/subagent；改回 session 或 subagent 后 retry"]
      : ["node.sessionMode / policy.nodeMode 只接受 session 或 subagent；修正计划/约束后 retry"],
  };
}

/**
 * 派发前的结构化失败（非 RunnerError）：performAttempt 捕获后转成 status=failed 的
 * outcome，error 带 `code:` 前缀，让 engine 不必改也能从节点错误里看出真实原因。
 */
function dispatchFailure(code, reason, fixHints = [], details = {}) {
  const error = new Error(`${code}: ${reason}`);
  error.name = "RunnerDispatchError";
  error.code = code;
  error.reason = reason;
  error.fixHints = Array.isArray(fixHints) ? fixHints.slice(0, 5) : [];
  error.details = details && typeof details === "object" ? details : {};
  error.runnerDispatchFailure = true;
  return error;
}

/** campaign.owner 的会话引用：sessionId 优先、缺省回退 id（与 resolveCallerIdentity 同源）。 */
function ownerSessionRef(owner) {
  if (!owner || typeof owner !== "object") return null;
  const sessionId = normalizeModeValue(owner.sessionId);
  if (sessionId) return sessionId;
  const id = normalizeModeValue(owner.id);
  return id || null;
}

/**
 * 管理节点（lead / 有下级）不设闲时阈值：其空闲由团队和上级管理，不能当叶任务砍掉。
 * 兼容受管 lead（planner 的 teamRole）、显式下级列表与父子节点引用三种表示。
 */
export function isManagerNode(node, campaign = null) {
  if (!node || typeof node !== "object") return false;
  if (node.teamRole === "lead" || node.kind === "lead" || node.role === "lead" || node.lead === true) return true;
  if (Number(node.teamSize) > 0 || Number(node.memberCount) > 0) return true;
  if (Array.isArray(node.children) && node.children.length > 0) return true;
  if (Array.isArray(node.subordinates) && node.subordinates.length > 0) return true;
  const nodes = Array.isArray(campaign?.nodes) ? campaign.nodes : [];
  return nodes.some((child) => child && child !== node
    && [child.parentNodeId, child.parentId, child.leadNodeId, child.supervisorNodeId].some((id) => id === node.id));
}

/** 末端叶任务节点（无下级的单件执行节点）才有一个闲时提醒阈值。 */
export function isLeafTaskNode(node, campaign = null) {
  return Boolean(node && typeof node === "object") && !isManagerNode(node, campaign);
}

/** 会话已冷/不存在：不同宿主用 code 或文案表达，统一按“已经不存在”处理。 */
function isMissingSessionError(error) {
  const code = String(error?.code || "");
  if (code === "session/not-found" || code === "session_not_found") return true;
  return /not.?found/i.test(shortError(error, 400));
}

/**
 * 归一化 workspaceRegistry 返回的 Workspace 实体（DSH 0.4）：实体无 `.path`，
 * 主目录经 registry.environments.mainDirectory(entity.defaultEnvironmentId) 读取。
 * 纯数据视图（campaign.workspace 等）请直接用 workspaceViewPath。
 */
function workspaceIdentity(entity, fallbackPath, registry = null) {
  if (!entity || typeof entity !== "object") return { id: null, path: fallbackPath };
  const title = [entity.title, entity.name]
    .find((value) => typeof value === "string" && value.trim());
  return {
    id: entity.id || null,
    path: workspaceMainDirectory(registry, entity) || fallbackPath,
    ...(title ? { title: title.trim() } : {}),
  };
}

/**
 * 0045 §6：runner 独立会话的语义标题三段，只是显示增强。角色从节点已声明的
 * kind/teamRole 映射；生成不了或宿主改名失败只记 nativeSessionTitle degraded。
 */
const NODE_NATIVE_SESSION_ROLES = Object.freeze({
  unit: "worker",
  verify: "verifier",
  integrate: "integrator",
  audit: "auditor",
  cell: "reduce",
  reduce: "reduce",
  supplier: "supplier",
  supervisor: "supervisor",
});

function cleanNativeTitlePart(value) {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function pathBasename(value) {
  const parts = String(value || "").replace(/[\\/]+$/, "").split(/[\\/]/).filter(Boolean);
  return parts.length ? parts[parts.length - 1] : null;
}

function nativeSessionRoleForNode(node) {
  if (node?.teamRole === "lead" || node?.kind === "lead" || node?.role === "lead" || node?.lead === true) {
    return "Leader";
  }
  const kind = cleanNativeTitlePart(node?.kind);
  return kind ? (NODE_NATIVE_SESSION_ROLES[kind] || "unit") : "unit";
}

function nativeSessionTitleTarget({ campaign, node, target, sessionId }) {
  const projectName = [
    campaign?.projectName,
    campaign?.project?.name,
    campaign?.workspace?.title,
    campaign?.workspace?.name,
    target?.title,
    target?.name,
    pathBasename(campaign?.workspace?.path),
    pathBasename(target?.path),
    campaign?.workspaceId,
    target?.workspaceId,
    campaign?.workspace?.id,
  ].map(cleanNativeTitlePart).filter(Boolean)[0] || null;
  const workName =
    cleanNativeTitlePart(node?.title)
    || cleanNativeTitlePart(node?.name)
    || cleanNativeTitlePart(campaign?.title)
    || cleanNativeTitlePart(campaign?.objective)
    || cleanNativeTitlePart(node?.id)
    || null;
  return {
    sessionId: sessionId || null,
    projectName,
    workName,
    role: nativeSessionRoleForNode(node),
    taskId: cleanNativeTitlePart(campaign?.id),
    workspaceId: cleanNativeTitlePart(target?.workspaceId)
      || cleanNativeTitlePart(campaign?.workspace?.id)
      || cleanNativeTitlePart(campaign?.workspaceId)
      || null,
  };
}

/** 把原生标题回执压成 outcome/账本可读的状态；任何失败只降级显示，不改变执行结果。 */
function nativeSessionTitleOutcome(report) {
  if (!report || typeof report !== "object") {
    return {
      ok: false,
      available: false,
      status: "degraded",
      reason: "title_report_unavailable",
      applied: [],
      unchanged: [],
      preserved: [],
      skipped: [],
      failed: [],
      counts: { targets: 0, applied: 0, unchanged: 0, preserved: 0, skipped: 0, failed: 0 },
    };
  }
  const applied = Array.isArray(report.applied) ? report.applied : [];
  const unchanged = Array.isArray(report.unchanged) ? report.unchanged : [];
  const preserved = Array.isArray(report.preserved) ? report.preserved : [];
  const skipped = Array.isArray(report.skipped) ? report.skipped : [];
  const failed = Array.isArray(report.failed) ? report.failed : [];
  const first = applied[0] || preserved[0] || unchanged[0] || failed[0] || skipped[0] || null;
  let status;
  let reason = null;
  if (applied.length && applied[0].verified === true) {
    status = "applied";
  } else if (applied.length) {
    status = "degraded";
    reason = "title_readback_unverified";
  } else if (preserved.length) {
    status = "preserved";
    reason = preserved[0].reason || "human_title_preserved";
  } else if (unchanged.length) {
    status = "unchanged";
    reason = "title_already_current";
  } else {
    status = "degraded";
    reason = failed[0]?.reason || skipped[0]?.reason || report.reason || "title_not_applied";
  }
  return {
    ...report,
    ok: report.ok === true && (status === "applied" || status === "preserved" || status === "unchanged"),
    status,
    ...(reason ? { reason } : {}),
    ...(first?.title ? { title: first.title } : {}),
  };
}

/**
 * 会话是否还有“尾巴”：仍跑着、还有排队消息、或还有待输入。
 * 宿主字段命名不完全统一，这里只读已知安全字段，读不到按“没尾巴”处理；
 * 真正 fail-closed 的判定在收口/取消闸门侧（会先记 residual 再决定）。
 */
export function sessionTailActive(state) {
  if (!state || typeof state !== "object") return false;
  const value = state.state && typeof state.state === "object" ? state.state : state;
  // 宿主语义（SessionState.type）：active=true 只表示「会话挂着 live Agent」，
  // 回合结束后只要 Agent 还在，active 就仍是 true；真正的尾巴是 running、
  // 非空 queue 或 pendingInput。把 active 当尾巴会让每个已完成节点永远收不干净。
  if (value.running === true) return true;
  // 宿主真实 shape 是数组（queue: SessionQueuedItem[] | null、pendingInput: SessionPendingInput[]），
  // Number([])=0、Number([x])=NaN，纯数值判断会把非空数组误判成没尾巴（fail-open）。
  const hasQueue = Array.isArray(value.queue) ? value.queue.length > 0 : Number(value.queue) > 0;
  const pending = value.pendingInput !== undefined ? value.pendingInput : value.pendingInputs;
  const hasPending = Array.isArray(pending) ? pending.length > 0 : Number(pending) > 0;
  if (hasQueue || hasPending) return true;
  if (Array.isArray(value.queuedMessages) && value.queuedMessages.length > 0) return true;
  if (Array.isArray(value.pendingInputs) && value.pendingInputs.length > 0) return true;
  return false;
}

/** 只把可判定的尾巴字段带进 residual，避免把整个会话状态抄进账本。 */
export function compactSessionState(state) {
  if (!state || typeof state !== "object") return null;
  const value = state.state && typeof state.state === "object" ? state.state : state;
  const compact = {};
  for (const key of ["running", "active", "queue", "pendingInput", "archived", "idle"]) {
    if (value[key] !== undefined) compact[key] = value[key];
  }
  return Object.keys(compact).length > 0 ? compact : null;
}

/**
 * 探测宿主能力并给出只读判定矩阵（DSH 0.4 真实 API）。
 *
 * 只读可用 = permissionPresets.resolve('read-only') 解析出只读预设
 *          && permissionPresets.set(session, preset) 可写
 *          && permissionPresets.current(session) 可复核
 *          && sessionController.create/prompt 可用。
 * sandbox 服务只作旁路观测（0.4 不要求 sandbox.describe）：缺失、describe 抛错或
 * enforcement=partial 都不再阻断只读执行；真正写预设/复核失败时才 fail-closed。
 */
export async function detectHostCapabilities(ctx, { signal } = {}) {
  ctx = asHostContext(ctx);
  const sessionController = getService(ctx, "sessionController");
  const permissionPresets = getService(ctx, "permissionPresets");
  const sandbox = getService(ctx, "sandbox");
  const subagents = getService(ctx, "subagents");
  const tools = getService(ctx, "tools");
  const approval = getService(ctx, "approval");
  const llm = getService(ctx, "llm");

  const reasons = [];
  const writer = detectPresetWriter(permissionPresets);
  const hasCurrent = typeof permissionPresets?.current === "function";
  let presetName = null;
  let presetSpec = null;

  if (!permissionPresets) {
    reasons.push("permission_presets_unavailable");
  } else {
    if (!writer) reasons.push("preset_writer_unavailable");
    if (!hasCurrent) reasons.push("preset_current_unavailable");
    if (typeof permissionPresets.resolve === "function") {
      try {
        const resolved = permissionPresets.resolve(READ_ONLY_PRESET);
        if (resolved && resolved.sandbox === READ_ONLY_PRESET) {
          presetName = READ_ONLY_PRESET;
          presetSpec = resolved;
        } else {
          reasons.push("readonly_preset_resolves_writable");
        }
      } catch {
        reasons.push("readonly_preset_unresolvable");
      }
    } else {
      reasons.push("preset_resolve_unavailable");
    }
  }

  // sandbox 服务只记录不判定：DSH 0.4 不要求 sandbox.describe，缺它不是只读不可用的理由。
  let enforcement = "unavailable";
  let enforcementError = null;
  if (sandbox && typeof sandbox.describe === "function") {
    try {
      const described = await sandbox.describe(signal);
      enforcement = described?.enforcement || "unknown";
    } catch (error) {
      enforcement = "unknown";
      enforcementError = shortError(error);
    }
  }

  const session = {
    available: Boolean(sessionController),
    create: typeof sessionController?.create === "function",
    prompt: typeof sessionController?.prompt === "function",
    cancel: typeof sessionController?.cancel === "function",
    resolveAgent: typeof sessionController?.resolveAgent === "function",
    selectModel: typeof sessionController?.selectModel === "function",
  };
  if (!session.available || !session.create || !session.prompt) reasons.push("session_controller_unavailable");

  const readOnly = {
    available:
      Boolean(presetName) &&
      Boolean(writer) &&
      hasCurrent &&
      session.create &&
      session.prompt,
    presetName,
    presetSpec,
    presetWriter: writer,
    presetWritable: Boolean(writer),
    presetCurrent: hasCurrent,
    enforcement,
    enforcementError,
    reasons: [...new Set(reasons)],
    checkedAt: new Date().toISOString(),
  };

  return {
    sessionController: session,
    permissionPresets: {
      available: Boolean(permissionPresets),
      writer,
      readOnlyPreset: presetName,
      readOnlySpec: presetSpec,
      resolve: typeof permissionPresets?.resolve === "function",
      setPreset: typeof permissionPresets?.setPreset === "function",
      set: typeof permissionPresets?.set === "function",
      current: typeof permissionPresets?.current === "function",
    },
    sandbox: {
      available: Boolean(sandbox),
      describe: typeof sandbox?.describe === "function",
      enforcement,
      enforcementError,
    },
    subagents: {
      available: Boolean(subagents),
      startActivation: typeof subagents?.startActivation === "function",
    },
    tools: {
      available: Boolean(tools),
      guard: typeof tools?.guard === "function",
    },
    approval: {
      available: Boolean(approval),
      setPolicy: typeof approval?.setPolicy === "function",
    },
    llm: {
      available: Boolean(llm),
      listProviders: typeof llm?.listProviders === "function",
      listModels: typeof llm?.listModels === "function",
      // DSH 的模型目录只有 id/context/模态等，没有 family；runner 只用它判断回执来源是否可用。
      resolveModelInfo: typeof llm?.resolveModelInfo === "function",
      hasFamily: false,
    },
    readOnly,
  };
}

/**
 * W51 宿主能力归一：session 模式依赖 sessionController.create/prompt。宿主没有该服务
 * （dsh-headless 只注册 subagents）时，降级到 subagent 执行体并在结果里记
 * executionFallback；绝不静默把 session 换成 subagent，也不因此让整条 campaign 失败。
 * sessionController 可用时保持原样（desktop / web）。
 */
export function resolveExecutionMode(caps, desiredMode) {
  const mode = desiredMode?.mode ?? null;
  if (!mode) return { mode, fallbackReason: null };
  const sessionUsable = Boolean(
    caps?.sessionController?.available && caps.sessionController.create && caps.sessionController.prompt,
  );
  const subagentUsable = Boolean(caps?.subagents?.available && caps.subagents.startActivation);
  if (mode === "session" && !sessionUsable && subagentUsable) {
    return { mode: "subagent", fallbackReason: "session_controller_unavailable" };
  }
  return { mode, fallbackReason: null };
}

/**
 * 只读需求判定矩阵（fail-closed）：
 * | stage          | writeMode                  | required |
 * | S0/S1          | 任意                       | 是       |
 * | S2/S3/S4       | readOnly                   | 是       |
 * | S2/S3/S4       | partitioned / shared       | 否       |
 * | 缺失/未知 stage | 任意                       | 是       |
 * | 任意            | 缺失/未知 writeMode        | 是       |
 *
 * 说明（W25-B）：这里只做**静态**判定——只看 campaign.stage 与 node.writeMode。
 * 执行路径已改为「节点权限就是 gate」（node.permission → applyNodePermission），
 * 不再用本函数决定是否切只读；保留导出只为兼容既有调用方（engine/旧测试/面板摘要）。
 * 对调用方的语义不变：required=true 表示该节点历史上属于只读档，仍需先通过
 * assertReadOnlyExecutable 的宿主能力预检（它只检查宿主能否提供真实只读 API）。
 */
export function readOnlyRequirement({ campaign, node } = {}) {
  const stage = normalizeStage(campaign?.stage);
  const nodeWriteMode = typeof node?.writeMode === "string" ? node.writeMode : null;
  const campaignWriteMode = typeof campaign?.taskSpec?.writeMode === "string" ? campaign.taskSpec.writeMode : null;
  const writeMode = nodeWriteMode ?? campaignWriteMode;
  const missingStage = stage === null;
  const missingWriteMode = writeMode === null;
  const unknownWriteMode = writeMode !== null && !WRITE_MODE_NAMES.has(writeMode);
  const stageRequires = stage === "S0" || stage === "S1";
  const required = missingStage || missingWriteMode || unknownWriteMode || stageRequires || writeMode === "readOnly";
  return { required, stage, writeMode, stageRequires, missingStage, missingWriteMode, unknownWriteMode };
}

/** 只读能力不可用时的统一异常；details 带完整矩阵证据，便于落账与排障。 */
function readonlyUnavailable(message, details) {
  return new RunnerError("readonly_unavailable", message, details);
}

/**
 * 只读不可用的 reason 列表按执行体归一（W47）：
 * 子代理执行体不走 sessionController.create/prompt，只读仍由 permissionPresets 在
 * agents.get(childId).session 上写后复核保障；因此剔除 session_controller_unavailable，
 * 改要求 startActivation 可用。session 模式保持原样。
 */
function readOnlyReasonsForMode(caps, mode) {
  const reasons = [...(caps?.readOnly?.reasons || [])];
  if (mode !== "subagent") return reasons;
  const filtered = reasons.filter((reason) => reason !== "session_controller_unavailable");
  if (!caps?.subagents?.startActivation) filtered.push("subagents_start_activation_unavailable");
  return filtered;
}

/**
 * 只读节点启动前的 fail-closed 闸门。
 * 不满足只读能力时抛 RunnerError(code=readonly_unavailable)，调用方必须先拒绝执行。
 */
export async function assertReadOnlyExecutable({
  ctx,
  host,
  campaign,
  node,
  stage,
  writeMode,
  signal,
  capabilities,
  mode,
} = {}) {
  // 兼容两种入口：engine 侧传 {ctx, campaign, node}；单测/脚本可传 {host, stage, writeMode}。
  const target = asHostContext(ctx || host);
  let targetCampaign = campaign;
  let targetNode = node;
  if (stage !== undefined || writeMode !== undefined) {
    targetCampaign = { ...(campaign || {}), stage: stage !== undefined ? stage : campaign?.stage };
    targetNode = { ...(node || {}), writeMode: writeMode !== undefined ? writeMode : node?.writeMode };
  }
  const requirement = readOnlyRequirement({ campaign: targetCampaign, node: targetNode });
  if (!requirement.required) {
    return { required: false, ok: true, requirement, capabilities: capabilities || null };
  }
  if (requirement.missingWriteMode) {
    // 缺失 writeMode 无法判断是否可写，一律拒绝（fail-closed）。
    throw readonlyUnavailable("缺失 writeMode，无法判定只读要求", {
      reason: "missing_write_mode",
      requirement,
    });
  }
  if (requirement.unknownWriteMode) {
    throw readonlyUnavailable(`未知 writeMode：${requirement.writeMode}`, {
      reason: "invalid_write_mode",
      requirement,
    });
  }
  if (requirement.stage === null) {
    // 未知/缺失 stage 无法判断采用阶梯，即使是 partitioned 也拒绝（fail-closed）。
    throw readonlyUnavailable(`未知或缺失 stage：${targetCampaign?.stage ?? "undefined"}`, {
      reason: "unknown_stage",
      requirement,
    });
  }
  if (signal?.aborted) {
    throw new RunnerError("aborted", "执行已中止，未启动只读节点", { reason: "aborted", requirement });
  }
  const caps = capabilities || (await detectHostCapabilities(target, { signal }));
  const execMode = mode || targetNode?.sessionMode || targetCampaign?.policy?.nodeMode || null;
  if (!caps.readOnly.available) {
    const reasons = readOnlyReasonsForMode(caps, execMode);
    if (reasons.length > 0) {
      throw readonlyUnavailable(`只读执行不可用：${reasons.join("；") || "unknown"}`, {
        reason: "readonly_unavailable",
        reasons,
        stage: requirement.stage,
        writeMode: requirement.writeMode,
        requirement,
        readOnly: caps.readOnly,
        mode: execMode,
      });
    }
  }
  return { required: true, ok: true, requirement, capabilities: caps, mode: execMode };
}

/**
 * 解析 permissionPresets.set/current 的目标：
 * 优先取活 Agent 的 session 对象（agents.get(sessionId).session）：独立会话与子代理 childId
 * 都由宿主 agents 注册表托管，这个入口对两者都成立。
 * 子代理原先走 sessionController.resolveAgent(childId) 会拿不到 agent.session（child 不在
 * sessionController 的可见表里），导致节点在权限前置就 fail-closed（W47 修）。
 * 活注册表拿不到时才回落 sessionController；都没有即 fail-closed，不退回 sessionId 字符串去猜签名。
 */
async function resolvePresetSession(ctx, sessionId) {
  const agents = getService(ctx, "agents");
  if (agents && typeof agents.get === "function") {
    let agent = null;
    try {
      agent = agents.get(sessionId);
    } catch {
      agent = null;
    }
    const session = agent?.session || null;
    if (session && typeof session === "object") return session;
  }
  const sessionController = getService(ctx, "sessionController");
  if (!sessionController || typeof sessionController.resolveAgent !== "function") {
    throw readonlyUnavailable("sessionController.resolveAgent 不可用，无法解析只读预设目标会话", {
      reason: "session_resolver_unavailable",
      sessionId,
    });
  }
  let resolved;
  try {
    resolved = await sessionController.resolveAgent(sessionId);
  } catch (error) {
    throw readonlyUnavailable(`解析只读预设目标会话失败：${shortError(error)}`, {
      reason: "session_resolve_failed",
      sessionId,
    });
  }
  const agent = agentFromResolvedResult(resolved);
  const session = agent?.session || null;
  if (!session || typeof session !== "object") {
    throw readonlyUnavailable("目标会话没有可用的 agent.session，无法写入并复核只读预设", {
      reason: "session_object_unavailable",
      sessionId,
    });
  }
  return session;
}

/** 用真实 current(session) 复核仍是 read-only；读失败或值不符都 fail-closed。 */
async function verifyReadOnlyPreset(ctx, session, sessionId) {
  const permissionPresets = getService(ctx, "permissionPresets");
  if (!permissionPresets || typeof permissionPresets.current !== "function") {
    throw readonlyUnavailable("permissionPresets.current 不可用，无法复核只读预设", {
      reason: "preset_current_unavailable",
      sessionId,
    });
  }
  let observed;
  try {
    observed = await permissionPresets.current(session);
  } catch (error) {
    throw readonlyUnavailable(`无法复核只读预设：${shortError(error)}`, {
      reason: "preset_current_failed",
      sessionId,
    });
  }
  if (observed !== READ_ONLY_PRESET) {
    throw readonlyUnavailable(`只读预设复核失败，当前预设为 ${JSON.stringify(observed ?? null)}`, {
      reason: "preset_not_readonly",
      observed: observed ?? null,
      sessionId,
    });
  }
  return true;
}

/**
 * 会话创建后立即写入只读预设并复核：
 * resolveAgent(sessionId) → { agent } → agent.session → permissionPresets.set(session, 'read-only')
 * → current(session) === 'read-only'。任一步失败都抛 readonly_unavailable。
 */
async function applyReadOnlyPreset(ctx, sessionId) {
  const permissionPresets = getService(ctx, "permissionPresets");
  const writer = detectPresetWriter(permissionPresets);
  if (!writer) {
    throw readonlyUnavailable("permissionPresets.set 不可用，无法写入只读预设", {
      reason: "preset_writer_unavailable",
      sessionId,
    });
  }
  const session = await resolvePresetSession(ctx, sessionId);
  try {
    await permissionPresets.set(session, READ_ONLY_PRESET);
  } catch (error) {
    throw readonlyUnavailable(`写入只读预设失败：${shortError(error)}`, {
      reason: "preset_write_failed",
      sessionId,
    });
  }
  return verifyReadOnlyPreset(ctx, session, sessionId);
}

function permissionPresetUnavailable(message, details) {
  return new RunnerError("permission_preset_unavailable", message, details);
}

function permissionPresetWriteFailed(message, details) {
  return new RunnerError("permission_preset_write_failed", message, details);
}

/**
 * 归一化节点权限（W25-B 契约）：只认 readonly|workspace|full 三个字面值。
 * - 缺省（undefined/null/空串）→ readonly：默认最小权限；
 * - 其它任何值都不猜：unknown=true，由 applyNodePermission 直接失败，不静默降级成只读。
 */
export function resolveNodePermission(node) {
  const raw = node?.permission;
  if (raw === undefined || raw === null || (typeof raw === "string" && !raw.trim())) {
    return { permission: DEFAULT_NODE_PERMISSION, presetName: READ_ONLY_PRESET, defaulted: true, unknown: false };
  }
  const name = typeof raw === "string" ? raw.trim() : raw;
  if (typeof name === "string" && Object.prototype.hasOwnProperty.call(NODE_PERMISSION_PRESETS, name)) {
    return { permission: name, presetName: NODE_PERMISSION_PRESETS[name], defaulted: false, unknown: false };
  }
  return { permission: name, presetName: null, defaulted: false, unknown: true };
}

/**
 * 权限需求投影（W25-B）：不执行节点也能拿到档位与目标 preset，供 engine/面板/账本展示。
 * 未知权限返回 {valid:false, unknown:true, presetName:null}，调用方自行拒绝（不在这里抛）。
 */
export function permissionRequirement(node) {
  const resolved = resolveNodePermission(node);
  return {
    permission: resolved.permission,
    presetName: resolved.presetName,
    defaulted: resolved.defaulted,
    unknown: resolved.unknown,
    valid: !resolved.unknown,
    known: [...NODE_PERMISSION_NAMES],
  };
}

/**
 * 节点权限落地（W25-B）。
 *
 * 三档 → 宿主 preset：readonly→read-only、workspace→workspace-write、full→danger-full-access。
 * 对 workspace/full 固定三步：resolve(preset) → set(session, preset) → current(session)，
 * current 必须等于目标 preset，否则视为写入未生效。任一步不成立都抛 RunnerError：
 * - 服务/方法/会话缺失、resolve 抛错、解析出的 sandbox 与目标 preset 不一致、
 *   未知 permission → permission_preset_unavailable（fail-closed，未执行）；
 * - set 抛错或 current 复核值不等于目标 preset → permission_preset_write_failed（未生效）。
 * readonly 档复用既有 applyReadOnlyPreset（同样 set+current，错误码仍是 readonly_unavailable，
 * 与 engine/日志既有文案兼容；其 resolve 由 assertReadOnlyExecutable 预检完成）。
 * 绝不静默返回成功。
 */
export async function applyNodePermission(ctx, sessionId, permission) {
  const target = asHostContext(ctx);
  const resolved = resolveNodePermission({ permission });
  if (resolved.unknown) {
    throw permissionPresetUnavailable(`未知的节点权限：${JSON.stringify(resolved.permission ?? null)}`, {
      reason: "unknown_permission",
      permission: resolved.permission ?? null,
      sessionId,
    });
  }
  const presetName = resolved.presetName;
  if (resolved.permission === DEFAULT_NODE_PERMISSION) {
    await applyReadOnlyPreset(target, sessionId);
    return { permission: resolved.permission, presetName, observed: READ_ONLY_PRESET, sessionId };
  }
  const details = { permission: resolved.permission, presetName, sessionId };
  const permissionPresets = getService(target, "permissionPresets");
  if (!permissionPresets || typeof permissionPresets !== "object") {
    throw permissionPresetUnavailable(`宿主没有 permissionPresets，无法切换到 ${presetName}`, {
      ...details,
      reason: "permission_presets_unavailable",
    });
  }
  if (typeof permissionPresets.resolve !== "function") {
    throw permissionPresetUnavailable(`permissionPresets.resolve 不可用，无法校验 ${presetName}`, {
      ...details,
      reason: "preset_resolve_unavailable",
    });
  }
  let resolvedPreset;
  try {
    resolvedPreset = permissionPresets.resolve(presetName);
  } catch (error) {
    throw permissionPresetUnavailable(`无法解析 ${presetName} 预设：${shortError(error)}`, {
      ...details,
      reason: "preset_resolve_failed",
    });
  }
  if (!resolvedPreset || resolvedPreset.sandbox !== presetName) {
    throw permissionPresetUnavailable(
      `${presetName} 预设解析结果不是目标沙箱：${JSON.stringify(resolvedPreset?.sandbox ?? null)}`,
      { ...details, reason: "preset_sandbox_mismatch", observed: resolvedPreset?.sandbox ?? null },
    );
  }
  if (!detectPresetWriter(permissionPresets)) {
    throw permissionPresetUnavailable(`permissionPresets.set 不可用，无法写入 ${presetName}`, {
      ...details,
      reason: "preset_writer_unavailable",
    });
  }
  if (typeof permissionPresets.current !== "function") {
    throw permissionPresetUnavailable(`permissionPresets.current 不可用，无法复核 ${presetName}`, {
      ...details,
      reason: "preset_current_unavailable",
    });
  }
  let session;
  try {
    session = await resolvePresetSession(target, sessionId);
  } catch (error) {
    throw permissionPresetUnavailable(`无法解析权限预设目标会话：${shortError(error)}`, {
      ...details,
      reason: error?.details?.reason || "session_resolve_failed",
      cause: error?.code || null,
    });
  }
  try {
    await permissionPresets.set(session, presetName);
  } catch (error) {
    throw permissionPresetWriteFailed(`写入 ${presetName} 预设失败：${shortError(error)}`, {
      ...details,
      reason: "permission_preset_write_failed",
    });
  }
  let observed;
  try {
    observed = await permissionPresets.current(session);
  } catch (error) {
    throw permissionPresetUnavailable(`无法复核 ${presetName} 预设：${shortError(error)}`, {
      ...details,
      reason: "preset_current_failed",
    });
  }
  if (observed !== presetName) {
    throw permissionPresetWriteFailed(`${presetName} 预设复核失败，当前预设为 ${JSON.stringify(observed ?? null)}`, {
      ...details,
      reason: "preset_not_applied",
      observed: observed ?? null,
    });
  }
  return { permission: resolved.permission, presetName, observed, sessionId };
}

/**
 * 结束前按 permission 断言预设没有漂移（W25-B）：
 * - readonly：再写一次 read-only 并复核（沿用 assertSandbox，防运行中被改回可写）；
 * - workspace/full：只核对 current(session) 是否仍是目标 preset，不重写。
 * 读不到或值不符都抛 RunnerError（readonly 沿用 readonly_unavailable；其余用 permission_drift）。
 */
export async function verifyNodePermission(ctx, sessionId, permission, { signal, capabilities, mode } = {}) {
  const target = asHostContext(ctx);
  const resolved = resolveNodePermission({ permission });
  if (resolved.unknown) {
    throw permissionPresetUnavailable(`未知的节点权限：${JSON.stringify(resolved.permission ?? null)}`, {
      reason: "unknown_permission",
      permission: resolved.permission ?? null,
      sessionId,
    });
  }
  const presetName = resolved.presetName;
  if (VERIFY_ONLY_PERMISSIONS.has(resolved.permission) === false) {
    await assertSandbox(target, sessionId, { signal, capabilities, mode });
    return { permission: resolved.permission, presetName, observed: READ_ONLY_PRESET };
  }
  const details = { permission: resolved.permission, presetName, sessionId };
  const permissionPresets = getService(target, "permissionPresets");
  if (!permissionPresets || typeof permissionPresets.current !== "function") {
    throw permissionPresetUnavailable(`permissionPresets.current 不可用，无法在结束前断言 ${presetName}`, {
      ...details,
      reason: "preset_current_unavailable",
    });
  }
  let session;
  try {
    session = await resolvePresetSession(target, sessionId);
  } catch (error) {
    throw permissionPresetUnavailable(`无法解析会话以断言 ${presetName}：${shortError(error)}`, {
      ...details,
      reason: error?.details?.reason || "session_resolve_failed",
      cause: error?.code || null,
    });
  }
  let observed;
  try {
    observed = await permissionPresets.current(session);
  } catch (error) {
    throw permissionPresetUnavailable(`无法读取当前预设以断言 ${presetName}：${shortError(error)}`, {
      ...details,
      reason: "preset_current_failed",
    });
  }
  if (observed !== presetName) {
    // 节点会话在回合开始后会被 approval.setPolicy(..., "never") 改掉审批策略，
    // 宿主的 current() 会因此把预设判成 "custom"。这里不是权限被降级，
    // 而是我们自己的审批策略改了 preset 的匹配条件：重新落地同名 preset 再复核，
    // 不升级、不猜未知状态；若复核结果仍不是目标 preset，下面照旧 fail-closed。
    if (observed === "custom") {
      const receipt = await applyNodePermission(target, sessionId, resolved.permission);
      return {
        permission: resolved.permission,
        presetName,
        observed: receipt.observed,
      };
    }
    throw new RunnerError("permission_drift", `节点权限漂移：期望 ${presetName}，当前 ${JSON.stringify(observed ?? null)}`, {
      ...details,
      reason: "preset_drift",
      observed: observed ?? null,
    });
  }
  return { permission: resolved.permission, presetName, observed };
}

/**
 * 结束前复核只读沙箱：再写一次预设（防止运行中被改回可写），
 * 并用 current(session) 确认当前值仍是 read-only。任一不成立即 fail-closed。
 */
export async function assertSandbox(ctx, sessionId, { signal, capabilities, mode } = {}) {
  if (!sessionId) {
    throw readonlyUnavailable("缺少 sessionId，无法复核只读沙箱", { reason: "missing_session" });
  }
  const caps = capabilities || (await detectHostCapabilities(ctx, { signal }));
  if (!caps.readOnly.available) {
    const reasons = readOnlyReasonsForMode(caps, mode);
    if (reasons.length > 0) {
      throw readonlyUnavailable(`只读执行不可用：${reasons.join("；") || "unknown"}`, {
        reason: "readonly_unavailable",
        reasons,
        readOnly: caps.readOnly,
        mode: mode || null,
      });
    }
  }
  return applyReadOnlyPreset(ctx, sessionId);
}

function hasHighSurrogateAt(text, index) {
  if (index < 0 || index >= text.length) return false;
  const code = text.charCodeAt(index);
  return code >= 0xd800 && code <= 0xdbff;
}

/**
 * V8 对 trim/slice/substring 常返回引用父串的 SlicedString；即使窗口只有 4000 字符，
 * 父串（可能是一次 10MB 的工具输出）仍会被钉在堆上。逐码点重建是无条件“去父串”的做法，
 * 保证 tracker 持有的每个字符串都只占自身长度。
 */
function flattenTrackerString(value) {
  return Array.from(value).join("");
}

/**
 * 截断单条消息文本：结果不超过 max 个 UTF-16 码元（含末尾省略号），且不切断代理对。
 * 注意 V8 的 slice 可能返回引用父串的 SlicedString；截断后必须复制成独立平坦字符串，
 * 否则 4000 字符的“窗口”仍会把原始大文本整段钉在堆上，内存上限形同虚设。
 */
function truncateTrackerText(text, max = TRACKER_TEXT_CHARS) {
  const value = String(text);
  if (value.length <= max) return flattenTrackerString(value);
  let cut = Math.max(0, max - TRACKER_ELLIPSIS.length);
  if (hasHighSurrogateAt(value, cut - 1)) cut -= 1;
  return `${flattenTrackerString(value.slice(0, cut))}${TRACKER_ELLIPSIS}`;
}

/** 每会话消息总字符超限时从最旧丢（至少保留最新一条）。 */
function trimTrackerMessages(messages) {
  let total = 0;
  for (const text of messages) total += text.length;
  while (messages.length > 1 && total > TRACKER_SESSION_TEXT_CHARS) {
    total -= messages.shift().length;
  }
  return messages;
}

/**
 * 会话轮次跟踪。只保留有界的对话文本（供结果解析）与 usage/actualModel/end 计数；
 * 默认最多 32 个会话、每会话 8 条消息、每条 16000 字符、每会话合计 48000 字符。
 * 导出仅用于测试边界（生产只经 NodeRunner 使用）。
 */
export class TurnTracker {
  constructor(limit = TRACKER_SESSIONS_LIMIT) {
    const wanted = Number(limit);
    this.limit = Number.isFinite(wanted) && wanted > 0 ? Math.floor(wanted) : TRACKER_SESSIONS_LIMIT;
    this.sessions = new Map();
    this.waiters = new Set();
  }

  entries(sid) {
    let entry = this.sessions.get(sid);
    if (!entry) {
      entry = {
        messages: [],
        usage: { input: 0, output: 0, cached: 0 },
        usageRaw: {
          knownCount: 0,
          unknownCount: 0,
          receiptCount: 0,
          dropped: 0,
          // 明细窗口有界后按会话 seq 水位防重（见 observeUsageReceipt）。
          maxReceiptSeq: null,
          buckets: rawUsageZero(),
          receipts: [],
        },
        actualModel: null,
        end: null,
        lastSeq: 0,
        turnText: "",
        // W70-3：逐次模型调用收据（按稳定身份 receiptId 归并；流式 chunk 与聚合消息同一调用只留一份）。
        receipts: new Map(),
        turnClosed: false,
        createdAt: Date.now(),
      };
      this.sessions.set(sid, entry);
      this.evict();
    }
    return entry;
  }

  hasWaiter(sid) {
    for (const waiter of this.waiters) if (waiter.sid === sid) return true;
    return false;
  }

  /** 超限时淘汰最旧会话；等待中的回合一概不淘汰，避免把 end 事件丢掉造成悬挂。 */
  evict() {
    while (this.sessions.size > this.limit) {
      let oldest = null;
      for (const [sid, entry] of this.sessions) {
        if (this.hasWaiter(sid)) continue;
        if (!oldest || entry.createdAt < oldest.entry.createdAt) oldest = { sid, entry };
      }
      if (!oldest) return;
      this.sessions.delete(oldest.sid);
    }
  }

  /** 删除一个会话的文本/计数缓存；用在 attempt 收尾且 usage/actualModel/stopReason 已读出之后。 */
  forget(sid) {
    if (!sid) return false;
    return this.sessions.delete(sid);
  }

  /** W70-3 receipt collector：把宿主 llm/stream usage chunk 或 assistant/message|attempt 聚合成逐次调用收据。 */
  collectReceipt(sid, event) {
    const type = String(event?.type || "");
    const data = event?.data || {};
    let usage = null;
    let kind = null;
    let stableId = null;
    if (type === "llm/stream" || type === "llm/stream/chunk" || type === "llm/stream/usage") {
      usage = data.usage || data.chunk?.usage || data.delta?.usage || null;
      if (!usage || typeof usage !== "object") return;
      kind = "stream";
      stableId = data.callId || data.llmCallId || data.streamId || data.requestId || data.id || data.chunk?.id || data.metadata?.callId || null;
    } else if (type === "assistant/message") {
      usage = assistantMessageUsage(event);
      if (!usage || typeof usage !== "object") return;
      kind = "message";
      stableId = data.callId || data.llmCallId || data.requestId || data.id || data.message?.id || data.messageId || null;
    } else if (type === "assistant/attempt") {
      usage = data.usage || data.attempt?.usage || data.message?.usage || null;
      if (!usage || typeof usage !== "object") return;
      kind = "attempt";
      stableId = data.callId || data.llmCallId || data.requestId || data.attemptId || data.id || data.attempt?.id || null;
    } else {
      return;
    }
    // 同一调用在流式 chunk 与聚合消息都出现时用同一个 receiptId，后到的不重复计；流式来源优先。
    const stable = typeof stableId === "string" && stableId.trim() ? stableId.trim().slice(0, 120) : null;
    const receiptId = stable ? `host:${sid}:call:${stable}` : `host:${sid}:${kind}:seq:${event.seq ?? "none"}`;
    const identityTier = stable ? "call_id" : "event_seq";
    const entry = this.entries(sid);
    const existing = entry.receipts.get(receiptId);
    if (existing && existing._kind === "stream" && kind !== "stream") return;
    const canonical = canonicalizeUsageBuckets(usage);
    entry.receipts.set(receiptId, {
      receiptId,
      known: canonical.known,
      buckets: { ...canonical.buckets },
      rawBuckets: { ...usage },
      ...(canonical.known ? {} : { reason: canonical.reason }),
      source: `host:${type}`,
      _kind: kind,
      identityTier,
      hostSeq: typeof event.seq === "number" ? event.seq : null,
      observedAt: new Date().toISOString(),
    });
  }

  /** 读取会话已收集的逐次模型调用收据（拷贝）。 */
  getReceipts(sid) {
    const entry = this.sessions.get(sid);
    if (!entry || !entry.receipts) return [];
    return [...entry.receipts.values()].map((item) => ({
      ...item,
      buckets: { ...item.buckets },
      ...(item.rawBuckets && typeof item.rawBuckets === "object" ? { rawBuckets: { ...item.rawBuckets } } : {}),
    }));
  }

  mark(sid) {
    const entry = this.entries(sid);
    // 新回合开始：清空累计文本，但保留 usage/actualModel/end（它们跨回合累计）。
    entry.turnText = "";
    entry.turnClosed = false;
    return { seq: entry.lastSeq, end: entry.end };
  }

  /** 只在“没有比 processedEndSeq 更新的 turn/end”时清空当前回合文本；已有新回合结束则保留。 */
  clearTurnIfIdle(sid, processedEndSeq = 0) {
    const entry = this.entries(sid);
    if (!entry.end || entry.end.seq <= processedEndSeq) entry.turnText = "";
  }

  observe(session, event) {
    if (!event || typeof event.type !== "string") return;
    const sid = session?.id || event?.sessionId;
    if (!sid) return;
    if (typeof event.seq === "number") {
      const entry = this.entries(sid);
      entry.lastSeq = Math.max(entry.lastSeq, event.seq);
    }
    try { this.collectReceipt(sid, event); } catch { /* collector 永不拖垮宿主事件流 */ }
    if (event.type === "assistant/message") {
      const data = event.data || {};
      const text = textOfContent(data.message?.content);
      if (text) {
        const entry = this.entries(sid);
        // 新回合的第一条 assistant 文本从空开始累计：turnText 始终只描述“最新回合”。
        if (entry.turnClosed) {
          entry.turnText = "";
          entry.turnClosed = false;
        }
        entry.messages.push(truncateTrackerText(text));
        entry.turnText = `${entry.turnText}${entry.turnText ? "\n\n" : ""}${truncateTrackerText(text)}`;
        if (entry.turnText.length > TRACKER_TURN_TEXT_CHARS) {
          entry.turnText = entry.turnText.slice(entry.turnText.length - TRACKER_TURN_TEXT_CHARS);
        }
        if (entry.messages.length > TRACKER_MESSAGES_PER_SESSION) {
          entry.messages.splice(0, entry.messages.length - TRACKER_MESSAGES_PER_SESSION);
        }
        trimTrackerMessages(entry.messages);
      }
      const usage = normalizeUsage(data.usage);
      if (usage.input || usage.output) {
        const entry = this.entries(sid);
        entry.usage.input += usage.input;
        entry.usage.output += usage.output;
        entry.usage.cached += usage.cached;
      }
      this.observeUsageReceipt(sid, event);
      const source = data.message?.source || data.source;
      if (source && typeof source === "object" && typeof source.provider === "string" && typeof source.model === "string") {
        const entry = this.entries(sid);
        entry.actualModel = { provider: source.provider, model: source.model };
      }
    } else if (event.type === "turn/end") {
      const entry = this.entries(sid);
      entry.end = { seq: event.seq, reason: event.data?.reason || { kind: "completed" } };
      entry.turnClosed = true;
      this.flush(sid);
    }
  }

  /** W70-3.0：逐 assistant/message 收据累计原始四桶；按 receiptId 幂等，有界保留明细。 */
  observeUsageReceipt(sid, event) {
    const receipt = extractUsageReceipt(sid, event);
    if (!receipt) return;
    const entry = this.entries(sid);
    const raw = entry.usageRaw;
    if (receipt.receiptId && typeof receipt.seq === "number") {
      // 明细只留前 64 条，不能再靠 receipts.some 判重（已淘汰区域的重复事件会再次累计）。
      // assistant/message 的 receiptId 由会话内单调递增的 seq 构成：用每会话 seq 水位
      // 拒绝同 seq 的重复/重放事件，不依赖会增长的无界 seen 集合。
      // 没有 seq 身份的事件不适用水位（否则 null <= 水位 会被误判为重复）。
      if (raw.maxReceiptSeq !== null && receipt.seq <= raw.maxReceiptSeq) return;
      raw.maxReceiptSeq = receipt.seq;
    }
    raw.receiptCount += 1;
    if (receipt.known) {
      raw.knownCount += 1;
      for (const key of Object.keys(RAW_USAGE_ZERO)) raw.buckets[key] += receipt.buckets[key];
    } else {
      raw.unknownCount += 1;
    }
    if (raw.receipts.length < TRACKER_USAGE_RECEIPTS_PER_SESSION) raw.receipts.push(receipt);
    else raw.dropped += 1;
  }

  flush(sid) {
    for (const waiter of [...this.waiters]) {
      if (waiter.sid !== sid) continue;
      if (!this.isReady(waiter)) continue;
      waiter.finish();
    }
  }

  isReady(waiter) {
    const entry = this.entries(waiter.sid);
    if (waiter.signal?.aborted) return true;
    return !!(entry.end && (!waiter.baseline || entry.end.seq > (waiter.baseline.seq ?? 0)));
  }

  snapshot(sid, baseline) {
    const entry = this.entries(sid);
    const messages = baseline ? entry.messages.slice(-3) : entry.messages;
    // 优先用本回合累计文本；没有累计（例如未经过 mark 的旧路径）时退回消息窗口。
    const turnText = entry.turnText || "";
    const usageReceipts = entry.usageRaw.receipts.map((receipt) => ({
      ...receipt,
      buckets: { ...receipt.buckets },
    }));
    // 明细被截断时补一条 known:false 溢出 marker（不计入 usageRaw 的真实调用计数）。
    if (entry.usageRaw.dropped > 0) usageReceipts.push(usageOverflowMarker(sid, entry.usageRaw.dropped));
    return {
      text: messages[messages.length - 1] || "",
      allText: baseline && turnText ? turnText : messages.join("\n\n"),
      usage: { ...entry.usage },
      usageRaw: {
        // known：所有真实收据都带完整可信分桶，且明细未被上限截断（截断时另有 known:false 溢出 marker）。
        known: entry.usageRaw.unknownCount === 0 && entry.usageRaw.dropped === 0,
        buckets: { ...entry.usageRaw.buckets },
        receiptCount: entry.usageRaw.receiptCount,
        knownCount: entry.usageRaw.knownCount,
        unknownCount: entry.usageRaw.unknownCount,
        dropped: entry.usageRaw.dropped,
      },
      usageReceipts,
      actualModel: entry.actualModel ? { ...entry.actualModel } : null,
      end: entry.end,
    };
  }

  /** 只负责等待“本回合结束或 abort”；超时由 runner 的注入时钟统一负责。 */
  waitTurn(sid, baseline, { signal } = {}) {
    return new Promise((resolve) => {
      if (signal?.aborted) {
        resolve(this.snapshot(sid, baseline));
        return;
      }
      let settled = false;
      let onAbort = null;
      const waiter = {
        sid,
        baseline,
        signal,
        finish: () => {
          if (settled) return;
          settled = true;
          this.waiters.delete(waiter);
          if (signal?.removeEventListener && onAbort) signal.removeEventListener("abort", onAbort);
          resolve(this.snapshot(sid, baseline));
        },
      };
      if (signal?.addEventListener) {
        onAbort = () => waiter.finish();
        signal.addEventListener("abort", onAbort, { once: true });
      }
      this.waiters.add(waiter);
      this.flush(sid);
    });
  }

  dispose() {
    for (const waiter of [...this.waiters]) waiter.finish();
    this.waiters.clear();
    this.sessions.clear();
  }
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function sha256Hex(text) {
  return createHash("sha256").update(String(text ?? ""), "utf8").digest("hex");
}

/** 宿主时钟（毫秒）→ ISO-8601；非法值返回 null，交给 envelope 校验显式失败而不是抛。 */
function isoFromClock(ms) {
  const value = ms instanceof Date ? ms.getTime() : Number(ms);
  if (!Number.isFinite(value)) return null;
  try {
    return new Date(value).toISOString();
  } catch {
    return null;
  }
}

function isEnvelopeLike(value) {
  if (!isPlainObject(value)) return false;
  if (Object.prototype.hasOwnProperty.call(value, "schemaVersion")) return true;
  return (
    typeof value.campaignId === "string" &&
    typeof value.nodeId === "string" &&
    typeof value.attemptId === "string" &&
    typeof value.status === "string"
  );
}

/**
 * W11-50：真实单元只在末尾给业务结论（status + summary/evidence/acceptedUnitIds/checks），
 * 不带宿主身份字段。这里只把“像结果 envelope”的候选认出来，其余垃圾 JSON 仍不补。
 */
function isResultEnvelopeLike(value) {
  if (!isPlainObject(value)) return false;
  if (typeof value.status !== "string") return false;
  return (
    Object.prototype.hasOwnProperty.call(value, "summary") ||
    Array.isArray(value.evidence) ||
    Array.isArray(value.acceptedUnitIds) ||
    Array.isArray(value.checks)
  );
}

function hostFieldMissing(value) {
  // 只把“没写”当作缺失；显式的空字符串/假值一律保留，交给 validateEnvelope
  // 按 identity_invalid / invalid_value 失败（fail-closed，不静默盖章）。
  return value === undefined || value === null;
}

/**
 * 用宿主已知事实补齐结果 envelope（身份、回执、时间戳）。
 *
 * 防伪造边界：候选自带的非空身份字段一律保留，交给 validateEnvelope 与 expected 对账
 * （identity_mismatch），绝不静默覆盖成 expected；只有缺失/空值才由宿主盖章。
 * 只补“看起来像结果”的候选；status 缺失或没有业务字段的 JSON 原样返回，仍会校验失败。
 */
function fillHostEnvelopeFields(candidate, host = {}) {
  if (!isResultEnvelopeLike(candidate)) return candidate;
  const filled = { ...candidate };
  if (!Object.prototype.hasOwnProperty.call(filled, "schemaVersion")) {
    filled.schemaVersion = RESULT_ENVELOPE_VERSION;
  }
  for (const key of ["campaignId", "nodeId", "attemptId", "executionRevision"]) {
    if (!hostFieldMissing(filled[key])) continue;
    const wanted = host.expected?.[key];
    if (typeof wanted === "string" && wanted.length > 0) filled[key] = wanted;
  }
  if (hostFieldMissing(filled.actualModel) && isPlainObject(host.actualModel)) {
    filled.actualModel = { ...host.actualModel };
  }
  if (hostFieldMissing(filled.sessionId) && typeof host.sessionId === "string" && host.sessionId) {
    filled.sessionId = host.sessionId;
  }
  if (hostFieldMissing(filled.textBlob) && typeof host.text === "string" && host.text.length > 0) {
    filled.textBlob = { hash: sha256Hex(host.text), bytes: Buffer.byteLength(host.text, "utf8") };
  }
  if (hostFieldMissing(filled.startedAt) && typeof host.startedAt === "string" && host.startedAt) {
    filled.startedAt = host.startedAt;
  }
  if (hostFieldMissing(filled.endedAt) && typeof host.endedAt === "string" && host.endedAt) {
    filled.endedAt = host.endedAt;
  }
  return filled;
}

function envelopeCandidates(text) {
  const raw = String(text || "");
  const fenced = [...raw.matchAll(/```(?:json)?\s*([\s\S]*?)(?:```|$)/gi)].map((match) => match[1]);
  // 真实回合里模型常把 envelope 夹在推理/说明文字中间，或一个回合输出多个 JSON 片段
  // （W47 真机：allText 是两段 envelope 用空行拼接）。逐个提取顶层花括号片段作为候选，
  // 倒序优先（最后一段最像最终答案）；合法性仍由 validateEnvelope 严格把关。
  const segments = [];
  let depth = 0;
  let start = -1;
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i];
    if (ch === "{") {
      if (depth === 0) start = i;
      depth += 1;
    } else if (ch === "}" && depth > 0) {
      depth -= 1;
      if (depth === 0 && start >= 0) {
        segments.push(raw.slice(start, i + 1));
        start = -1;
      }
    }
  }
  const candidates = [];
  for (const candidateText of [raw, ...fenced, ...[...segments].reverse()]) {
    const parsed = parseNodeResult(candidateText);
    if (!isPlainObject(parsed)) continue;
    if (isPlainObject(parsed.envelope)) candidates.push(parsed.envelope);
    candidates.push(parsed);
  }
  return candidates;
}

/** 与 engine 的 attempt 口径一致：a0001、a0002…；executionRevision 缺省时从 node 读。 */
function buildEnvelopeExpectation(campaign, node) {
  const expected = {};
  if (typeof campaign?.id === "string" && campaign.id) expected.campaignId = campaign.id;
  if (typeof node?.id === "string" && node.id) expected.nodeId = node.id;
  const attemptNumber = Number(node?.attempts);
  expected.attemptId = `a${String(Number.isInteger(attemptNumber) && attemptNumber > 0 ? attemptNumber : 1).padStart(4, "0")}`;
  const revision =
    node?.executionRevision ||
    campaign?.executionRevision ||
    node?.revisions?.executionRevision ||
    campaign?.revisions?.executionRevision;
  if (typeof revision === "string" && revision) expected.executionRevision = revision;
  return expected;
}

function parseEnvelope(text, campaign, node, host = {}) {
  const expected = buildEnvelopeExpectation(campaign, node);
  const candidates = envelopeCandidates(text);
  const blobText = typeof host.text === "string" && host.text.length > 0 ? host.text : text;
  let firstErrors = null;
  for (const candidate of candidates) {
    const prepared = fillHostEnvelopeFields(candidate, { ...host, expected, text: blobText });
    const result = validateEnvelope(prepared, expected);
    if (result.ok) {
      if (result.envelope.textBlob && result.envelope.textBlob.hash !== sha256Hex(blobText)) {
        if (!firstErrors) {
          firstErrors = [{
            code: "text_blob_mismatch",
            field: "textBlob",
            message: "envelope.textBlob.hash 与 result hash 不一致；修正时请省略 textBlob 或按本轮完整正文重算",
          }];
        }
        continue;
      }
      let digest = null;
      try {
        digest = envelopeDigest(result.envelope, expected);
      } catch {
        digest = null;
      }
      return { envelope: result.envelope, errors: [], digest, expected };
    }
    if (!firstErrors && (isEnvelopeLike(candidate) || isResultEnvelopeLike(candidate))) {
      firstErrors = result.errors;
    }
  }
  return { envelope: null, errors: firstErrors || [], digest: null, expected };
}

/**
 * W70-3 D1b：从 team.usage.receipts（lead+member 合并明细，receiptId=`usage:<sid>:<seq>`）中选出
 * 应交 engine 预算账本的收据（outcome.usageReceipts）。
 * - 成员会话（team.members[].subagentId）的收据全部保留（known 与 unknown 都保留，口径与 team.usage 一致）；
 * - lead 自身的 assistant/message 收据已由 outcome.receipts 的 host 收据（`host:<sid>:...`，含同 callId
 *   的 stream/message 去重与 stream-only 调用）覆盖；两种前缀不同，engine 的 receiptId 去重无法识别同一
 *   lead 调用，故默认不再交 lead 的 usage: 收据，避免双计。仅当 lead 没有任何 host 收据时回退交 lead
 *   的 team usage 收据，避免漏计；
 * - 按 receiptId 去重；receiptId 为空的未知收据无法定键，全部保留交由 engine 记 unidentified。
 * rawBuckets 仅诊断，随收据原样传递，不参与任何加总。
 */
export function selectTeamUsageReceipts(team, { leadSessionId = null, hostReceipts = [] } = {}) {
  const memberIds = new Set(
    (Array.isArray(team?.members) ? team.members : [])
      .map((member) => member?.subagentId)
      .filter((sid) => typeof sid === "string" && sid),
  );
  const teamReceipts = Array.isArray(team?.usage?.receipts) ? team.usage.receipts : [];
  const hasHostReceipts = Array.isArray(hostReceipts) && hostReceipts.length > 0;
  const seenReceiptIds = new Set();
  const selected = [];
  for (const receipt of teamReceipts) {
    if (!receipt || typeof receipt !== "object") continue;
    const isMember = memberIds.has(receipt.sessionId);
    const isLeadFallback = !isMember && !hasHostReceipts && leadSessionId !== null && receipt.sessionId === leadSessionId;
    if (!isMember && !isLeadFallback) continue;
    const rid = typeof receipt.receiptId === "string" && receipt.receiptId ? receipt.receiptId : null;
    if (rid && seenReceiptIds.has(rid)) continue;
    if (rid) seenReceiptIds.add(rid);
    selected.push(JSON.parse(JSON.stringify(receipt)));
  }
  return selected;
}

const PRE_DISPATCH_MEMBER_TOOL_CODES = new Set(["ABORTED_BEFORE_DISPATCH", "UNKNOWN_TOOL"]);
const MAX_PENDING_MEMBER_TOOL_CALLS = 2048;

function memberToolCallKey(sessionId, callId) {
  return `${sessionId}\u0000${callId}`;
}

/**
 * 判定一条已配对的受管成员被禁工具 tool/result：
 * - isError!==true（实际执行成功/有结果）→ 违规；
 * - 明确的派发前拒绝证据 → 未执行，不违规：
 *   data.error.code=ABORTED_BEFORE_DISPATCH（含插件结构化 guard）、UNKNOWN_TOOL /
 *   ToolNotFoundError（工具不可见），或旧字符串 guard 的完整精确文案；
 * - 其它错误/未知形态 → 保守按违规（调用已进入可能执行的路径，不能当良性）。
 * 注意：tool/call 单独不在这里判定；没有 result 或 callId 不配对不调用本函数。
 */
function classifyForbiddenMemberToolResult(toolName, data) {
  const message = data?.message && typeof data.message === "object" ? data.message : null;
  if (message?.isError !== true) return { violation: true, reason: "result_not_error" };
  const info = data?.error && typeof data.error === "object" ? data.error : null;
  const code = typeof info?.code === "string" ? info.code : "";
  if (PRE_DISPATCH_MEMBER_TOOL_CODES.has(code)) return { violation: false, reason: `pre_dispatch:${code}` };
  if (info?.name === "ToolNotFoundError") return { violation: false, reason: "pre_dispatch:ToolNotFoundError" };
  const denied = nodeSurfaceDeniedReason(toolName);
  const content = Array.isArray(message?.content) ? message.content : [];
  const exactGuardText = content.some((block) => {
    if (!block || block.type !== "text" || typeof block.text !== "string") return false;
    const text = block.text.trim();
    return text === `Error: ${denied}` || text === denied;
  });
  if (exactGuardText) return { violation: false, reason: "pre_dispatch:node_surface_guard" };
  return { violation: true, reason: code ? `unrecognized_error:${code}` : "unrecognized_error" };
}

function nodeSurfaceProfileForRole(effectiveRole, attempt) {
  if (effectiveRole === "verifier") return "verifier";
  if (effectiveRole === "leader") return "leader";
  if (effectiveRole === "campaignLead") return "campaignLead";
  if (["reduce", "supervisor", "auditor"].includes(effectiveRole)) return effectiveRole;
  return attempt?.permission === "readonly" || attempt?.readOnly === true ? "workerReadonly" : "worker";
}

export class NodeRunner {
  constructor(ctx, { logger = () => {}, config = {}, clock, checkArtifactPath, teams: injectedTeams = null } = {}) {
    this.ctx = ctx;
    this.logger = typeof logger === "function" ? logger : () => {};
    this.config = config;
    this.clock = clock || config.clock || realClock();
    this.checkArtifactPath = typeof checkArtifactPath === "function" ? checkArtifactPath : config.checkArtifactPath || null;
    this.tracker = new TurnTracker(config.trackerLimit);
    this.active = 0;
    this.maxActive = Math.max(1, Number(config.maxActiveSessions) || 4);
    this.slotWaiters = [];
    this.listenerDisposers = [];
    this.attempts = new Map();
    // W68 受管一阶团队：按 leadSessionId 建表，成员由宿主 subagent/start 同步准入并裁剪。
    this.teams = injectedTeams || new TeamRegistry({
      maxTeamSize: 64,
      cancelMember: (subagentId, meta) => this.cancelTeamMember(subagentId, meta),
    });
    // 真实宿主 subagent/start 可能早于父会话 catalog / 子会话 header 事件；先暂存未归属
    // 的 start，待 session/event 给出直接父会话后同步重放（有界，dispose/end 清理）。
    this.pendingTeamStarts = new Map();
    // 预留 childId → 节点画像：宿主在 agent/created 等待期先裁剪，避免首请求带全量工具。
    this.reservedNodeSurfaces = new Map();
    // 已接纳成员的身份提示替换（agent scope 的 systemPrompt.context 释放句柄）。
    // 键为 subagentId；end / 拒绝 / 团队关闭 / finalize / dispose 都幂等释放，防泄漏。
    this.memberGuidance = new Map();
    // 0047 G4：受管成员解析出的写域/只读画像（键 subagentId），供沙箱降档与清理使用。
    this.memberAccessPolicies = new Map();
    // 受管成员被禁工具的待配对 tool/call（callId 配对；只登记不判罪，结果到达才判定）。
    // 无 result（流中断/取消）或 callId 缺失不凭猜测定罪；有界清理，防内存膨胀。
    this.pendingMemberToolCalls = new Map();
    // 真实 DSH 中 ctx 与 ctx.root 可能都收到同一个 session/event（同一冻结事件对象）；
    // 用对象身份幂等去重，避免 tracker 的 legacy usage 等累加器双计。
    this.seenSessionEvents = new WeakSet();
    this.started = false;
    this.disposed = false;
    this.disposePromise = null;
    this.stats = { events: 0, byType: {}, children: 0, root: 0, threw: 0 };
  }

  start() {
    if (this.started) return this;
    if (this.disposed) throw new RunnerError("runner_disposed", "runner 已 dispose，不能重新 start");
    const count = (where, event) => {
      this.stats.events++;
      if (where === "root") this.stats.root++;
      else this.stats.children++;
      const type = event?.type || "?";
      this.stats.byType[type] = (this.stats.byType[type] || 0) + 1;
    };
    const listener = (where) => (session, event) => {
      try {
        if (event && typeof event === "object") {
          if (this.seenSessionEvents.has(event)) return;
          this.seenSessionEvents.add(event);
        }
        count(where, event);
        this.tracker.observe(session, event);
        this.observeTeamSessionEvent(session, event);
        this.observeTeamToolCall(session, event);
      } catch (error) {
        this.stats.threw += 1;
        this.logger(`turn tracker: ${shortError(error)}`);
      }
    };
    // 宿主兼容：桌面宿主在插件加载早期可能给出没有 `on` 的 root/ctx（或 ctx 是
    // 只读投影）。缺事件总线时不能把整个 runner 判死——子会话事件是增强能力，
    // 不是启动前置；分别订阅，缺失的一侧记日志后跳过。
    const disposers = [];
    const subscribe = (owner, where) => {
      if (!owner || typeof owner.on !== "function") {
        this.logger(`runner.start: ${where}.on 不可用，跳过事件订阅`);
        return;
      }
      try {
        const disposer = owner.on("session/event", listener(where));
        if (typeof disposer === "function") disposers.push(disposer);
      } catch (error) {
        // 事件总线是增强能力，不是启动前置；订阅失败只降级，不把 runner 判死。
        this.logger(`runner.start: ${where}.on(session/event) 失败，跳过：${shortError(error)}`);
      }
    };
    subscribe(this.ctx, "children");
    let root = null;
    try {
      root = this.ctx?.root;
    } catch (error) {
      // 某些宿主把 ctx 做成只读代理，读 root 也可能抛；事件总线是增强能力，不能把 runner 判死。
      this.logger(`runner.start: 读取 ctx.root 失败，跳过 root 订阅：${shortError(error)}`);
    }
    if (root && root !== this.ctx) subscribe(root, "root");
    this.listenerDisposers = disposers;
    this.started = true;
    return this;
  }

  /**
   * 清 timer/监听器/在跑 attempt（幂等）。在跑的会话会 cancel，子代理 activation 会 dispose，
   * 等待中的 execute 会以 runner_disposed 结束，不会留下悬挂资源。
   */
  dispose() {
    if (this.disposePromise) return this.disposePromise;
    this.disposed = true;
    this.started = false;
    this.pendingTeamStarts.clear();
    this.releaseAllMemberGuidance();
    this.pendingMemberToolCalls.clear();
    this.memberAccessPolicies.clear();
    try {
      this.teams?.clearChildParents?.();
    } catch {
      /* 注入的旧 TeamRegistry 可能没有该清理方法 */
    }
    const listenerCount = this.listenerDisposers.length;
    for (const dispose of this.listenerDisposers.splice(0)) {
      try {
        dispose();
      } catch (error) {
        this.logger(`listener dispose failed: ${shortError(error)}`);
      }
    }
    for (const waiter of this.slotWaiters.splice(0)) {
      // 排队中的 execute 也要有确定结果：dispose 时按结构化失败结束，不悬挂 waiter。
      waiter.fail?.("runner_disposed", "runner 已 dispose", ["插件已卸载/重启：重建 runner 后重新调度"]);
    }
    const pending = [...this.attempts.values()];
    this.disposePromise = (async () => {
      await Promise.all(pending.map((attempt) => this.stopAttempt(attempt, "disposed")));
      this.attempts.clear();
      this.tracker.dispose();
      return { attempts: pending.length, listeners: listenerCount };
    })();
    return this.disposePromise;
  }

  stop() {
    return this.dispose();
  }

  /** 对运行中的节点会话插话（steer）：失败不抛，返回可落账的 deliveryState。 */
  async steerNode(sessionId, text) {
    const failed = (error) => ({ delivery: "failed", deliveryState: "failed", queued: false, accepted: false, error });
    if (!sessionId) return failed("missing sessionId");
    // 与 engine.transportReport 同一条通道：优先 agents.get(sessionId).steer（真正「下一步直达」）；
    // 目标 Agent 解析不到时退回 DSH 0.4 sessionController.prompt({mode:"steer"})，并记日志。
    let agent = null;
    try {
      const agents = this.ctx.get("agents");
      agent = agents?.get?.(sessionId) || null;
    } catch {
      agent = null;
    }
    if (agent && typeof agent.steer === "function" && agent.status !== "disposed") {
      try {
        await agent.steer({
          id: `plugin-steer:${sessionId}:${randomUUID()}`,
          role: "user",
          content: [{ type: "text", text: String(text) }],
          source: { kind: "plugin-steer", sessionId },
        });
        return { delivery: "steered", deliveryState: "accepted", queued: false, accepted: true, via: "agents.steer" };
      } catch (error) {
        return failed(String(error?.message || error).slice(0, 200));
      }
    }
    const sessionController = this.ctx.get("sessionController");
    if (!sessionController || typeof sessionController.prompt !== "function") {
      const error = "steer unavailable: agents.steer 与 sessionController.prompt 都不可用";
      this.logger(`steer failed: ${error}`);
      return failed(error);
    }
    this.logger(`steer fallback: session ${sessionId} 走 sessionController.prompt`);
    try {
      const response = await sessionController.prompt({
        sessionId,
        requestId: randomUUID(),
        content: [{ type: "text", text: String(text) }],
        mode: "steer",
      });
      if (response?.accepted === false) return failed("steer rejected by host");
      return {
        delivery: response?.delivery || "steered",
        deliveryState: "accepted",
        queued: Boolean(response?.queued),
        accepted: true,
        via: "sessionController.prompt",
      };
    } catch (error) {
      const message = shortError(error);
      this.logger(`steer failed: ${message}`);
      return failed(message);
    }
  }

  /** 找到（或按需注册）目标工作区；拿不到注册表就退回 cwd。 */
  async resolveTargetWorkspace(path, allowCreate) {
    const registry = this.ctx.get("workspaceRegistry");
    if (!path) return { cwd: undefined, workspaceId: undefined };
    if (registry) {
      try {
        if (typeof registry.resolveByPath === "function") {
          const entity = await registry.resolveByPath(path);
          const ref = workspaceIdentity(entity, path, registry);
          if (ref.id) return { workspaceId: ref.id, path: ref.path, ...(ref.title ? { title: ref.title } : {}) };
        }
        if (typeof registry.list === "function") {
          // DSH 0.4 registry.list() 同步返回 Workspace 实体数组。
          const list = registry.list();
          const match = (Array.isArray(list) ? list : []).find((item) => {
            const candidate = workspaceIdentity(item, null, registry);
            return candidate.path && sameWorkspacePath(candidate.path, path);
          });
          const ref = workspaceIdentity(match, path, registry);
          if (ref.id) return { workspaceId: ref.id, path: ref.path, ...(ref.title ? { title: ref.title } : {}) };
        }
      } catch (error) {
        this.logger(`workspace resolve failed: ${shortError(error, 160)}`);
      }
      if (allowCreate && typeof registry.create === "function") {
        try {
          const entity = await registry.create(path, `cluster:${path.split("/").filter(Boolean).pop()}`);
          const ref = workspaceIdentity(entity, path, registry);
          if (ref.id) return { workspaceId: ref.id, path: ref.path, ...(ref.title ? { title: ref.title } : {}), created: true };
          this.logger(`workspace create returned no id; falling back to cwd: ${path}`);
        } catch (error) {
          this.logger(`workspace create failed: ${shortError(error, 160)}`);
        }
      }
    }
    return { cwd: path };
  }

  /**
   * W29 节点收尾（task-101）：确定性关闭一个节点会话。
   *
   * 顺序（DSH 0.4）：
   * 1. state(sessionId) 读状态：missing/not-found 视为 already-cold，不 cancel；
   *    状态不可读时退化为“stopAttempt 语义”（cancel）再归档，不假装已验证静止。
   * 2. 仅当 running/queue/pendingInput 为真（或状态不可读）时 cancel({sessionId})；
   *    子代理节点若带 sessionId 优先 subagents.interrupt。
   * 3. wait({sessionId,timeoutMs}) 有界等待；超时只记 residual，不 throw。
   * 4. 节点非 readonly 且未 keepNodePermission 时降权到 read-only（宿主 set，可重复降权）；
   *    失败记 residual，不阻断归档。
   * 5. workspaceRegistry.archiveSession(sessionId,{stopActivity:true}) 归档；
   *    不可用/失败记 residual。
   * 6. 归档后二次读 state 复核；仍有尾巴、读不到、或某步失败都进 residual，最终不 throw。
   *
   * 幂等：node.lifecycle 记录同一 sessionId 的 retiredAt 后直接返回 already。
   * 可传 attempt（runner 内部）、{node, attempt} 或 node（引擎侧）。
   */
  async retireAttempt(target, options = {}) {
    const { attempt, node } = this.resolveRetireTarget(target);
    if (!attempt && !node) {
      return { ok: false, skipped: true, reason: "no_target", errors: [{ code: "no_target" }], residual: [] };
    }
    const campaign = options.campaign || attempt?.campaign || null;
    const policy = this.retirePolicy(campaign);
    const reason = String(options.reason || attempt?.stopReason || "retired");
    const sessionId = attempt?.sessionId || node?.sessionId || null;
    const retiredAt = isoFromClock(this.clock.now());
    const record = {
      sessionId,
      retiredAt,
      reason,
      quiescent: false,
      presetRestored: null,
      archived: null,
      errors: [],
      residual: [],
    };
    const withTarget = (extra = {}) => {
      const value = { ...record, ...extra };
      this.writeNodeLifecycle(node, attempt, value);
      return value;
    };
    if (!sessionId) {
      return withTarget({ skipped: true, skippedReason: "no_session", quiescent: true });
    }
    // 曾在本会话干净退役过才幂等返回 already；失败/残留的退役必须允许重试，
    // 否则 blocked 后清掉尾巴也永远收口不了（task-104）。
    if (
      node?.lifecycle?.ok === true
      && node.lifecycle.quiescent === true
      && node.lifecycle.retiredAt
      && node.lifecycle.sessionId === sessionId
    ) {
      return { ...node.lifecycle, already: true };
    }

    // 子代理执行体的子会话不在 sessionController/workspaceRegistry 名下：退役走 provider
    // 自己的 activation.dispose()，abort 语义等价；不要拿会话生命周期 API 硬套，否则
    // 真机上会被判成“收尾不干净”而停批（W47 真机）。
    const subagentAttempt = node?.sessionMode === "subagent" || attempt?.actualMode === "subagent";
    if (subagentAttempt && attempt?.activation) {
      try {
        // 宿主正式退役入口是 activation.dispose()（SubagentActivation 契约）；它停实例、
        // 释放 child，幂等。宿主没有 drainChildren（真机 W48 冒烟证伪），不要探测错名字。
        await attempt.activation.dispose();
        const after = await this.subagentActivity(campaign, sessionId);
        const stillActive = after.available === true && after.active === true;
        return withTarget({
          ok: !stillActive,
          quiescent: !stillActive,
          presetRestored: true,
          archived: true,
          retirementVia: "subagents.dispose",
          ...(stillActive ? { residual: [{ code: "tail_active", sessionId }] } : {}),
        });
      } catch (error) {
        record.errors.push({ code: "subagent_dispose_failed", message: shortError(error) });
        record.residual.push({ code: "subagent_dispose_failed", sessionId });
        record.ok = false;
        return withTarget(record);
      }
    }

    // 引擎侧退役（如 campaign 收尾时 attempt 已释放）没有 activation 句柄，但子代理
    // 的真实归属仍在宿主 subagents 树里：用 drainChildren + listDescendants 复核，
    // 子会话已不在父会话名下即视为 provider 确认退役（W48 真机：headless 宿主没有
    // sessionController.state / workspaceRegistry.archiveSession，旧路径会误判不干净）。
    if (subagentAttempt && !attempt?.activation) {
      const verified = await this.retireSubagentByProvider(campaign, sessionId);
      if (verified) return withTarget(verified);
    }

    const stateInfo = await this.readSessionState(sessionId, policy.retireTimeoutMs);
    const cold = stateInfo.available && (stateInfo.cold === true || stateInfo.state === null);
    const active = sessionTailActive(stateInfo.state);
    // 没有 activation 句柄的子代理无法用 provider 退役，也不能凭 session_not_found
    // 判成「干净退役」（a1 P1-2）：子会话可能根本没挂到 sessionController，
    // 此时 cold 只是「查不到」，必须记 residual 让闸门拦住。
    if (subagentAttempt && !attempt?.activation && cold) {
      record.residual.push({ code: "child_unverified", sessionId });
      record.quiescent = false;
    }
    // W50：宿主没有 sessionController.state（dsh web / headless profile）时，退役回执
    // 记为 degraded 而不是失败：服务缺失不等于会话还活着，若按 fail-closed 记 residual，
    // 所有 web/headless 宿主的 campaign 都会永久 blocked（真机冒烟实测）。
    record.degraded = Array.isArray(record.degraded) ? record.degraded : [];
    if (!stateInfo.available) {
      record.degraded.push("state_unavailable");
    } else if (stateInfo.error) {
      record.errors.push({ code: "state_read_failed", message: stateInfo.error });
    }
    if (cold) record.skippedCancel = "session_not_found";

    // 1) 中断尾巴（状态不可读也 cancel，退化为 stopAttempt）。
    if (!cold && (!stateInfo.available || active)) {
      const cancelled = await this.cancelNodeSession(sessionId, node);
      if (!cancelled.ok) record.errors.push({ code: "cancel_failed", message: cancelled.error });
      else record.cancelledVia = cancelled.via;
    }

    // 2) 有界等待静止；超时记 residual，不 throw。
    if (!cold && stateInfo.available && (active || stateInfo.error)) {
      const waited = await this.waitSessionIdle(sessionId, policy.retireTimeoutMs);
      if (waited.error) record.errors.push({ code: "wait_failed", message: waited.error });
      if (waited.timedOut) record.residual.push({ code: "tail_wait_timeout", sessionId });
    }

    // 3) 权限复位：只降权，不升级；readonly 节点在启动时已写入，无需重复写。
    const permission = String(attempt?.permission || node?.permission || DEFAULT_NODE_PERMISSION);
    if (!cold && permission !== DEFAULT_NODE_PERMISSION && !policy.keepNodePermission) {
      try {
        // 只降权：把节点权限复位到只读预设（绝不把只读会话升级成可写）。
        await applyReadOnlyPreset(this.ctx, sessionId);
        record.presetRestored = true;
      } catch (error) {
        record.presetRestored = false;
        record.errors.push({ code: "preset_not_restored", message: shortError(error) });
        record.residual.push({ code: "preset_not_restored", sessionId });
      }
    }

    // 4) 归档（停活动 + 归档是一个宿主动作；不可用不阻断收尾，但必须记下来）。
    if (policy.archiveNodeSessions !== false) {
      const registry = getService(this.ctx, "workspaceRegistry");
      if (registry && typeof registry.archiveSession === "function") {
        try {
          await registry.archiveSession(sessionId, { stopActivity: true });
          record.archived = true;
        } catch (error) {
          if (isMissingSessionError(error)) {
            // 会话已经不存在：归档目标已达成，不算失败。
            record.archived = true;
            record.archivedAlreadyGone = true;
          } else {
            record.archived = false;
            record.errors.push({ code: "archive_failed", message: shortError(error) });
            record.residual.push({ code: "archive_failed", sessionId });
          }
        }
      } else {
        record.archived = false;
        record.degraded = Array.isArray(record.degraded) ? record.degraded : [];
        record.degraded.push("archive_session_unavailable");
      }
    }

    // 5) 归档后二次读 state 复核（读不到记 residual；不 throw）。
    if (cold) {
      // child_unverified 时 cold 不代表静止，保持 quiescent=false（fail-closed）。
      if (!record.residual.some((item) => item?.code === "child_unverified")) record.quiescent = true;
    } else if (stateInfo.available) {
      const after = await this.readSessionState(sessionId, policy.retireTimeoutMs);
      if (!after.available) {
        record.degraded = Array.isArray(record.degraded) ? record.degraded : [];
        record.degraded.push("state_unavailable_after_archive");
      } else if (after.cold === true || after.state === null) {
        record.quiescent = true;
      } else if (after.error) {
        record.errors.push({ code: "state_verify_failed", message: after.error });
        record.residual.push({ code: "tail_unknown", sessionId });
      } else if (!sessionTailActive(after.state)) {
        record.quiescent = true;
      } else {
        record.residual.push({ code: "tail_active", sessionId, state: compactSessionState(after.state) });
      }
    } else {
      record.degraded = Array.isArray(record.degraded) ? record.degraded : [];
      record.degraded.push("state_unavailable");
    }

    // 服务缺失（degraded）时：cancel + archive 已完成即视为已静止；真实 tail 仍走
    // residual 分支拦截。degraded 只说明「无法复核」，不是「有尾巴」。
    if ((record.degraded || []).includes("state_unavailable") || (record.degraded || []).includes("state_unavailable_after_archive")) {
      record.quiescent = record.residual.length === 0;
    }

    record.ok = record.errors.length === 0 && record.residual.length === 0 && record.quiescent === true;
    const value = withTarget(record);
    attempt && (attempt.retirement = value);
    return value;
  }

  /**
   * 引擎侧子代理退役复核（无 activation 句柄时）：drainChildren + listDescendants。
   * 返回 null 表示宿主不支持该信号（继续走旧会话路径并 fail-closed）。
   */
  async retireSubagentByProvider(campaign, sessionId) {
    if (!sessionId) return null;
    const subagents = getService(this.ctx, "subagents");
    if (!subagents || typeof subagents.listDescendants !== "function") return null;
    const ownerRef = ownerSessionRef(campaign?.owner);
    if (!ownerRef) return null;
    try {
      const first = await this.subagentActivity(campaign, sessionId);
      if (!first.available) return null;
      if (first.active === false) {
        return {
          ok: true,
          quiescent: true,
          retiredVia: "subagents.listDescendants",
          presetRestored: true,
          archived: true,
          residual: [],
        };
      }
      // 子会话仍显示 running：用 ancestor authority 打断当前执行，再在 retireTimeoutMs
      // 内有界轮询 activity；停机后 activity=inactive 即 provider 确认静止。
      const agents = getService(this.ctx, "agents");
      const parent = agents && typeof agents.get === "function" ? agents.get(ownerRef) : null;
      if (parent && typeof subagents.interrupt === "function") {
        subagents.interrupt(sessionId, { kind: "ancestor", agent: parent });
      }
      const deadline = Date.now() + Math.max(500, this.retirePolicy(campaign).retireTimeoutMs || 5000);
      while (Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 100));
        const next = await this.subagentActivity(campaign, sessionId);
        if (!next.available) return null;
        if (next.active !== true) {
          return {
            ok: true,
            quiescent: true,
            retiredVia: "subagents.interrupt",
            presetRestored: true,
            archived: true,
            residual: [],
          };
        }
      }
      return { ok: false, quiescent: false, retiredVia: "subagents.interrupt", residual: [{ code: "tail_active", sessionId }] };
    } catch {
      return null;
    }
  }

  /**
   * 子代理会话在宿主树里的当前活动态。返回 {available, active}：
   * - 不在列举结果里 → 已退役（active=false，available=true）
   * - kind=diagnostic（corrupt/unsupported/unavailable）→ 不可判断（available=false）
   * - activity=running → 仍在跑；activity=inactive → 静止
   */
  async subagentActivity(campaign, sessionId) {
    const subagents = getService(this.ctx, "subagents");
    const ownerRef = ownerSessionRef(campaign?.owner);
    if (!subagents || typeof subagents.listDescendants !== "function" || !ownerRef) {
      return { available: false };
    }
    const list = await subagents.listDescendants(ownerRef);
    if (!Array.isArray(list)) return { available: false };
    const match = list.find((item) => item && typeof item === "object" && String(item.id ?? item.sessionId ?? "") === sessionId);
    if (!match) return { available: true, active: false };
    if (match.kind === "diagnostic") return { available: false };
    return { available: true, active: match.activity === "running" };
  }

  /** 统一入口形状：attempt / {node,attempt} / node。 */
  resolveRetireTarget(target) {
    if (!target || typeof target !== "object") return { attempt: null, node: null };
    if (target.controller && typeof target.controller.abort === "function") {
      return { attempt: target, node: target.node || null };
    }
    if (target.attempt && typeof target.attempt === "object") {
      return { attempt: target.attempt, node: target.attempt.node || target.node || null };
    }
    return { attempt: null, node: target.node && typeof target.node === "object" ? target.node : target };
  }

  /** execute 收尾时自动退役本次节点会话；未配置 lifecycle 或没有 sessionId 时不动。 */
  async autoRetireAttempt({ attempt, campaign, node }) {
    if (!attempt || !attempt.sessionId || attempt.retirement) return null;
    if (!this.lifecycleEnabled(campaign)) return null;
    try {
      return await this.retireAttempt(attempt, { campaign, reason: attempt.stopReason || "completed" });
    } catch (error) {
      const failure = {
        ok: false,
        sessionId: attempt.sessionId,
        retiredAt: isoFromClock(this.clock.now()),
        reason: "retire_failed",
        quiescent: false,
        presetRestored: null,
        archived: null,
        errors: [{ code: "retire_failed", message: shortError(error) }],
        residual: [],
      };
      attempt.retirement = failure;
      this.writeNodeLifecycle(node, attempt, failure);
      return failure;
    }
  }

  /** 只有 campaign/config 显式带 lifecycle 才启用自动收尾（旧测试/旧调用方保持原契约）。 */
  lifecycleEnabled(campaign) {
    const explicit = (value) => isPlainObject(value) && value.enabled !== false && value.disabled !== true;
    if (isPlainObject(campaign?.lifecycle)) return explicit(campaign.lifecycle);
    if (isPlainObject(this.config?.lifecycle)) return explicit(this.config.lifecycle);
    return false;
  }

  retirePolicy(campaign) {
    const source = isPlainObject(campaign?.lifecycle) ? campaign.lifecycle : this.config?.lifecycle;
    return normalizeLifecycleConfig(source);
  }

  /** 读会话状态：available=false 表示宿主没有 state API；cold 表示会话已不存在。 */
  async readSessionState(sessionId, timeoutMs) {
    const sessionController = getService(this.ctx, "sessionController");
    if (!sessionController || typeof sessionController.state !== "function") {
      return { available: false, state: null, error: "sessionController.state unavailable" };
    }
    const budget = Math.max(1, Number(timeoutMs) || DEFAULT_LIFECYCLE_CONFIG.retireTimeoutMs);
    try {
      // 宿主签名：state({sessionId}, signal)；裸字符串会让 StateController 读 signal 时 TypeError。
      const state = await sessionController.state({ sessionId }, AbortSignal.timeout(budget));
      return { available: true, state: state === undefined ? null : state, error: null };
    } catch (error) {
      if (isMissingSessionError(error)) {
        return { available: true, state: null, cold: true, error: null };
      }
      return { available: true, state: null, error: shortError(error) };
    }
  }

  /**
   * 有界等会话静止：宿主 wait 由本方法自己的 clock 计时兜底（宿主 wait 卡住也不会拖死收尾）。
   * 返回 timedOut=true 表示预算用尽，调用方只记 residual。
   */
  async waitSessionIdle(sessionId, timeoutMs) {
    const sessionController = getService(this.ctx, "sessionController");
    if (!sessionController || typeof sessionController.wait !== "function") {
      return { ok: true, available: false, timedOut: false, error: null };
    }
    const budget = Math.max(1, Number(timeoutMs) || DEFAULT_LIFECYCLE_CONFIG.retireTimeoutMs);
    return new Promise((resolve) => {
      let settled = false;
      let timer = null;
      const controller = new AbortController();
      // 自己计时到点后主动 abort 宿主 wait，避免宿主 ignore timeout 时永久挂住。
      timer = this.clock.setTimeout(() => {
        if (settled) return;
        settled = true;
        controller.abort(new Error("wait timeout"));
        resolve({ ok: false, available: true, timedOut: true, reason: "timeout", error: "wait timeout" });
      }, budget);
      Promise.resolve()
        .then(() => sessionController.wait({ sessionId, timeoutMs: budget }, controller.signal))
        .then(
          (result) => {
            if (settled) return;
            settled = true;
            this.clock.clearTimeout(timer);
            // 宿主真实返回 {reason:'idle'|'input-required'|'timeout', state, output}；
            // 旧的 timedOut/idle 字段只在测试假宿主里出现过，保留兼容但不再作为唯一依据。
            const reason = result?.reason || null;
            const timedOut = reason === "timeout" || result?.timedOut === true || result?.idle === false;
            resolve({
              ok: !timedOut,
              available: true,
              timedOut,
              reason,
              result: result || null,
              error: null,
            });
          },
          (error) => {
            if (settled) return;
            settled = true;
            this.clock.clearTimeout(timer);
            resolve({ ok: false, available: true, timedOut: false, error: shortError(error) });
          },
        );
    });
  }

  /** 子代理优先 interrupt；会话走 sessionController.cancel。失败只回结构化错误。 */
  async cancelNodeSession(sessionId, node) {
    const mode = node?.sessionMode || node?.modeUsed || "session";
    const errors = [];
    let via = null;
    if (mode === "subagent") {
      const subagents = getService(this.ctx, "subagents");
      if (subagents && typeof subagents.interrupt === "function") {
        try {
          await subagents.interrupt(sessionId);
          return { ok: true, via: "subagents.interrupt" };
        } catch (error) {
          errors.push(shortError(error));
        }
      } else {
        errors.push("subagents.interrupt unavailable");
      }
    }
    const sessionController = getService(this.ctx, "sessionController");
    if (!sessionController || typeof sessionController.cancel !== "function") {
      errors.push("sessionController.cancel unavailable");
      return { ok: false, via, error: errors.join("; ") };
    }
    try {
      await sessionController.cancel({ sessionId });
      return { ok: true, via: via ? `${via}+sessionController.cancel` : "sessionController.cancel" };
    } catch (error) {
      errors.push(shortError(error));
      return { ok: false, via, error: errors.join("; ") };
    }
  }

  /** 把收尾回执写回节点（幂等键是 sessionId）；node 不存在时静默跳过。 */
  writeNodeLifecycle(node, attempt, record) {
    if (!node || typeof node !== "object") return;
    const target = node.lifecycle && typeof node.lifecycle === "object" ? node.lifecycle : {};
    node.lifecycle = {
      ...target,
      ...record,
      verified: record.quiescent === true,
    };
  }

  /**
   * 会话创建后的权限落地（W25-B，两条执行路径共用）：
   * node.permission（缺省 readonly）→ applyNodePermission 三步复核。
   * 成功记 attempt.permissionEvidence 并返回回执；失败停会话并抛错，
   * 调用方在发 prompt 之前中断——绝不带着没复核过的权限跑回合。
   */
  async prepareNodePermission({ attempt, node, sessionId }) {
    const resolved = resolveNodePermission(node);
    attempt.permission = resolved.permission;
    attempt.readOnly = resolved.permission === DEFAULT_NODE_PERMISSION;
    try {
      const receipt = await applyNodePermission(this.ctx, sessionId, resolved.permission);
      // 宿主预设 workspace-write 会把会话 approval 重置成 "ask"（预设表绑定 approval:"ask"），
      // 而 subagent/session 节点都没有人类审批回答器：若不在预设写入后重设 never，模型一旦带
      // sandbox_permissions 重试就会产生无人应答的 approval/asked 把整单永久挂死。
      await this.ensureNodeApprovalNever(sessionId);
      attempt.permissionEvidence = {
        permission: receipt.permission,
        presetName: receipt.presetName,
        observed: receipt.observed,
        appliedAt: isoFromClock(this.clock.now()),
      };
      return receipt;
    } catch (error) {
      const failure =
        error instanceof RunnerError
          ? error
          : permissionPresetUnavailable(`切换节点权限失败：${shortError(error)}`, {
              reason: "permission_preset_failed",
              permission: resolved.permission,
              sessionId,
            });
      attempt.permissionError = failure;
      // 复用只读闸门的收尾通道：runAttempt 的 abort 竞速分支要靠它原样抛出 fail-closed 原因。
      attempt.readonlyError = failure;
      await this.stopAttempt(attempt, "permission");
      throw failure;
    }
  }

  /** 节点无人值守审批策略强制 never 并回读确认：读回仍非 never（或写不进）时抛错走权限 fail-closed 收尾。 */
  async ensureNodeApprovalNever(sessionId) {
    const ctx = asHostContext(this.ctx);
    const approval = getService(ctx, "approval");
    const agents = getService(ctx, "agents");
    const session = await resolvePresetSession(this.ctx, sessionId);
    let wrote = false;
    if (session && typeof session.append === "function") {
      session.append("approval/policy", { policy: "never" });
      wrote = true;
    } else if (approval && typeof approval.setPolicy === "function") {
      let agent = null;
      try { agent = agents?.get?.(sessionId) || null; } catch { agent = null; }
      if (!agent) {
        try {
          const sc = getService(ctx, "sessionController");
          if (sc && typeof sc.resolveAgent === "function") {
            const resolved = await sc.resolveAgent(sessionId);
            agent = agentFromResolvedResult(resolved);
          }
        } catch { agent = null; }
      }
      if (agent) {
        try { await approval.setPolicy(agent, "never"); wrote = true; } catch { wrote = false; }
      }
    }
    if (!wrote) {
      // 真实 DSH Session 必有 append；无 append 的假会话 mock 无法写事件也不声称已验证。
      if (!session || typeof session.append !== "function") return { approvalPolicy: null, verified: false, reason: "session_append_unavailable_mock" };
      throw permissionPresetWriteFailed("无法写入节点 approval=never 审批策略", { reason: "approval_policy_writer_unavailable", sessionId });
    }
    let observed = null;
    let canRead = false;
    if (approval && typeof approval.effectivePolicy === "function") {
      try {
        observed = approval.effectivePolicy(session);
        canRead = observed !== undefined && observed !== null;
      } catch { canRead = false; }
    }
    if (observed !== "never" && !canRead) {
      try {
        if (typeof session.eventAt === "function" && Number.isFinite(session.seq)) {
          for (let i = session.seq - 1; i >= 0; i -= 1) {
            const ev = session.eventAt(i);
            if (ev && ev.type === "approval/policy") { observed = ev.data?.policy ?? null; canRead = true; break; }
          }
        } else if (Array.isArray(session.events)) {
          for (let i = session.events.length - 1; i >= 0; i -= 1) {
            const ev = session.events[i];
            if (ev && ev.type === "approval/policy") { observed = ev.data?.policy ?? null; canRead = true; break; }
          }
        }
      } catch { canRead = false; }
    }
    if (canRead && observed !== "never") {
      throw permissionPresetWriteFailed(`节点审批策略回读不是 never（observed=${observed || "unknown"}）`, {
        reason: "approval_never_unverified", observed, sessionId,
      });
    }
    return { approvalPolicy: "never", verified: canRead };
  }

  /** 结束前按 permission 断言预设未漂移（readonly 重写+复核；workspace/full 只核对 current）。 */
  async verifyAttemptPermission({ attempt, node, sessionId, gate, mode }) {
    const resolved = resolveNodePermission(node);
    try {
      return await verifyNodePermission(this.ctx, sessionId, resolved.permission, {
        signal: attempt?.controller?.signal,
        capabilities: gate?.capabilities,
        mode: mode || node?.sessionMode || null,
      });
    } catch (error) {
      // 子代理结束即销毁：activation.result resolve 后 childId 可能已从 agents /
      // sessionController 摘除，不能再回读预设。启动端已用 activation 参数或激活后
      // 写+复核落地过权限；结束后“回读不到”不等于运行期权限漂移，记 unavailable
      // 证据，而不是把已完成的节点误判失败（W47 真机）。
      const goneReason = error?.details?.reason;
      if ((mode || node?.sessionMode) === "subagent" && SUBAGENT_SESSION_GONE.has(goneReason)) {
        return {
          permission: resolved.permission,
          presetName: resolved.presetName,
          observed: null,
          driftCheck: "unavailable",
          driftReason: goneReason,
        };
      }
      throw error;
    }
  }

  /**
   * 节点人机交互面裁剪（W44，spec 0002「节点无人类通道」）：解析节点 agent → 在它的作用域上
   * restrict 交互类工具 → 回读复核。失败一律 fail-closed（停会话、抛 RunnerError），绝不带着
   * 仍可提问 / 弹卡的工具开跑。证据写 attempt.nodeSurface，经 withPermissionEvidence 进 outcome。
   * window：仅旧宿主忽略预留 childId 时的已知窗口；支持预留时在 agent/created 前置裁剪。
   */
  readValuesCardsSafe(name = "valuesItemsForPrompt") {
    try {
      if (typeof this[name] === "function") return this[name]();
    } catch { /* ignore */ }
    return undefined;
  }

  releaseMemberSurfaceSafe(subagentId) {
    try {
      if (!subagentId) return false;
      const agents = getService(this.ctx, "agents");
      const agent = agents && typeof agents.get === "function" ? agents.get(subagentId) : null;
      if (!agent) return false;
      return releaseManagedWhitelistForAgent(agent);
    } catch { return false; }
  }

  isLeaderTeamMemberTargetSync(leadSessionId, target) {
    const name = typeof target === "string" ? target.trim() : "";
    if (!name || name === "lead" || name === leadSessionId) return false;
    const shortName = name.includes("/") ? name.split("/").filter(Boolean).pop() : name;
    let runtime = null;
    try { runtime = this.teams?.peek?.(leadSessionId) || null; } catch { runtime = null; }
    const members = Array.isArray(runtime?.members) ? runtime.members : [];
    return members.some((member) => member && (
      (typeof member.subagentId === "string" && member.subagentId === name)
      || (typeof member.label === "string" && member.label && (member.label === name || member.label === shortName))
    ));
  }

  async prepareNodeSurface({ attempt, sessionId, agent = null, window = null, deny = NODE_DENIED_TOOLS, role = null, node = null }) {
    if (window) attempt.nodeSurfaceWindow = { ...window, at: isoFromClock(this.clock.now()) };
    try {
      const effectiveRole = role || roleForNode(node);
      const profileKey = nodeSurfaceProfileForRole(effectiveRole, attempt);
      const writeScope = Array.isArray(node?.writeScope) && node.writeScope.length
        ? node.writeScope
        : (typeof node?.writeScope === "string" && node.writeScope.trim() ? [node.writeScope.trim()] : []);
      const isTargetAllowed = effectiveRole === "leader" || effectiveRole === "campaignLead"
        ? (target) => this.isLeaderTeamMemberTargetSync(sessionId, target)
        : null;
      const receipt = await applyManagedWhitelist({
        ctx: this.ctx, sessionId, profileKey, writeScope, isTargetAllowed, valuesRole: node?.manualRole === "planner" ? "planner" : null, ownerToken: this.surfaceOwnerToken || undefined,
        ...(agent ? { agent } : {}),
        readCards: () => this.readValuesCardsSafe(), readStandingRules: () => this.readValuesCardsSafe("standingRulesItemsForPrompt"),
      });
      if (!receipt || receipt.ok !== true) {
        throw new RunnerError(
          receipt?.reason || "node_surface_unavailable",
          `节点白名单工具面安装失败：${receipt?.error || receipt?.reason || "unknown"}`,
          { sessionId, profileKey },
        );
      }
      attempt.nodeSurface = receipt;
      return receipt;
    } catch (error) {
      const failure =
        error instanceof RunnerError
          ? error
          : new RunnerError(
              error?.code || "node_surface_unavailable",
              `节点人机交互面裁剪失败：${shortError(error)}`,
              { ...(error?.details || {}), sessionId },
            );
      attempt.nodeSurfaceError = failure;
      await this.stopAttempt(attempt, "surface");
      throw failure;
    }
  }

  /**
   * 预留子代理 childId 的节点画像：宿主 agent/created 阶段可据此先裁剪，
   * 不必等 startActivation 返回；有界保存，失败/结束立即清理。
   */
  reserveNodeChildSurface(childId, { attempt, node, role, deny }) {
    if (!childId || !attempt || !node) return false;
    if (this.reservedNodeSurfaces.size >= 2000 && !this.reservedNodeSurfaces.has(childId)) {
      this.reservedNodeSurfaces.delete(this.reservedNodeSurfaces.keys().next().value);
    }
    this.reservedNodeSurfaces.set(childId, { attempt, node, role, deny });
    return true;
  }

  /** agent/created 监听器调用：在宿主驱动首条请求前安装预留节点的准确工具面。 */
  async prepareReservedNodeSurface(agent, sessionId = null) {
    const sid = sessionId || agent?.session?.id || agent?.id || null;
    if (!sid) return { handled: false };
    const pending = this.reservedNodeSurfaces.get(sid);
    if (!pending) return { handled: false };
    this.reservedNodeSurfaces.delete(sid);
    const receipt = await this.prepareNodeSurface({
      attempt: pending.attempt,
      sessionId: sid,
      agent: agent || null,
      deny: pending.deny,
      role: pending.role,
      node: pending.node,
    });
    pending.attempt.preSurfaceInstalled = true;
    return { handled: true, ok: true, receipt };
  }

  /** 只有本地 continuable provider 才接受预留 childId；非 continuable 回退旧激活路径。 */
  providerSupportsReservedChild(subagents, provider) {
    if (typeof subagents?.getProvider !== "function") return true;
    const found = subagents.getProvider(provider);
    return !found || found.continuable === true;
  }

  /** 预留 childId 并启动子代理；agent/created 可趁宿主等待期先装节点工具面。 */
  async startReservedNodeActivation({ subagents, attempt, node, role, deny, spec }) {
    if (!this.providerSupportsReservedChild(subagents, spec.provider)) {
      return startSubagentActivation(subagents, buildSubagentActivationSpec(spec));
    }
    const childId = randomUUID();
    this.reserveNodeChildSurface(childId, { attempt, node, role, deny });
    try {
      return await startSubagentActivation(subagents, buildSubagentActivationSpec({ ...spec, childId }));
    } finally {
      this.reservedNodeSurfaces.delete(childId);
    }
  }

  /** W68：为 lead 节点登记受管一阶团队；非 lead 不产生任何注册。 */
  registerTeamLead(attempt, campaign, node) {
    if (node?.teamRole !== "lead") return null;
    const team = this.teams.registerLead({
      leadSessionId: attempt.sessionId,
      campaignId: campaign?.id,
      nodeId: node.id,
      unitId: node.unitId ?? node.id,
      teamSize: node.teamSize,
      at: this.clock.now(),
    });
    attempt.teamId = team.id;
    return team;
  }

  /** 原生成员沙箱降到 workspace-write（不继承 Leader 的 danger-full-access）；显式只读成员用 read-only；并设 approval=never。失败只记日志。 */
  applyMemberSandboxSafe(subagentId, { readonly = false } = {}) {
    try {
      const permission = readonly ? "readonly" : "workspace";
      Promise.resolve(applyNodePermission(this.ctx, subagentId, permission)).catch((error) => {
        this.logger(`member ${permission} permission apply failed (${subagentId}): ${shortError(error, 120)}`);
      });
      const agents = getService(this.ctx, "agents");
      const agent = agents && typeof agents.get === "function" ? agents.get(subagentId) : null;
      const approval = getService(this.ctx, "approval");
      if (agent && approval && typeof approval.setPolicy === "function") {
        try { approval.setPolicy(agent, "never"); } catch { /* ignore */ }
      }
    } catch (error) {
      this.logger(`member sandbox safe apply failed (${subagentId}): ${shortError(error, 120)}`);
    }
  }

  /**
   * 0047 G4：从成员宿主事件 info / 其 Leader 的 campaign 节点或常驻团队交办边界解析
   * 结构化写域与只读画像（只认明确字段，不靠字符串猜）。
   * @returns {{writeScopes: string[], readonly: boolean}}
   */
  resolveMemberAccessPolicy(info = null, subagentId = null) {
    const writeScopes = [];
    const seen = new Set();
    const addScopes = (value) => {
      const flatten = (item) => {
        if (Array.isArray(item)) { item.forEach(flatten); return; }
        if (typeof item === "string" && item.trim()) {
          const scope = item.trim();
          if (!seen.has(scope)) { seen.add(scope); writeScopes.push(scope); }
        }
      };
      flatten(value);
    };
    const hasReadonlyMark = (obj) => Boolean(obj && typeof obj === "object" && (
      obj.permission === "readonly"
      || obj.readonly === true
      || obj.readOnly === true
      || obj.profileKey === "workerReadonly"
    ));
    let readonly = hasReadonlyMark(info) || hasReadonlyMark(info?.task) || hasReadonlyMark(info?.goal) || hasReadonlyMark(info?.meta);
    for (const container of [info, info?.task, info?.goal, info?.meta]) {
      if (!container || typeof container !== "object") continue;
      addScopes(container.writeScope);
      addScopes(container.writeScopes);
      addScopes(container.boundary?.writeScope);
    }
    const leadSessionId = (typeof info?.parentSessionId === "string" && info.parentSessionId.trim())
      ? info.parentSessionId.trim()
      : (subagentId && typeof this.teams?.parentForChild === "function" ? this.teams.parentForChild(subagentId) : null);
    if (leadSessionId) {
      // campaign 受管 lead：节点声明 writeScope 与权限即本轮成员边界。
      for (const attempt of this.attempts.values()) {
        if (!attempt || attempt.sessionId !== leadSessionId) continue;
        const node = attempt.node && typeof attempt.node === "object" ? attempt.node : null;
        if (node) addScopes(node.writeScope);
        // 只取节点声明的写域；lead 节点自身 permission 只是 Leader 会话沙箱档，
        // 不等于每个成员任务声明为只读（成员只读只认 info 的明确字段）。
        break;
      }
      // 常驻团队：由 engine 注入 hook 读取运行中交办的 boundary.writeScope 等结构化字段。
      try {
        if (typeof this.teamMemberAccessForLead === "function") {
          const fromTeam = this.teamMemberAccessForLead(leadSessionId);
          if (fromTeam && typeof fromTeam === "object") {
            addScopes(fromTeam.writeScopes);
            addScopes(fromTeam.writeScope);
            if (fromTeam.readonly === true || fromTeam.readOnly === true) readonly = true;
          }
        }
      } catch (error) {
        this.logger(`team member access resolve failed (${leadSessionId}): ${shortError(error, 120)}`);
      }
    }
    return { writeScopes, readonly };
  }

  /** 尽力回收一个成员：优先宿主 interrupt（需 lead 活 Agent），否则退回会话 cancel。永不抛给同步事件。 */
  async cancelTeamMember(subagentId, meta = {}) {
    if (!subagentId) return false;
    let interruptError = null;
    try {
      const agents = getService(this.ctx, "agents");
      const subagents = getService(this.ctx, "subagents");
      const leadAgent = meta.leadSessionId && agents && typeof agents.get === "function"
        ? agents.get(meta.leadSessionId)
        : null;
      if (leadAgent && typeof subagents?.interrupt === "function") {
        const result = await subagents.interrupt(subagentId, { kind: "ancestor", agent: leadAgent });
        if (result !== false && result?.accepted !== false && result?.ok !== false) return result;
      }
    } catch (error) {
      interruptError = error;
    }
    try {
      const sessionController = getService(this.ctx, "sessionController");
      if (typeof sessionController?.cancel === "function") {
        return await sessionController.cancel({ sessionId: subagentId });
      }
    } catch (error) {
      this.logger(`team member cancel failed (${subagentId}): ${shortError(error, 120)}`);
    }
    if (interruptError) this.logger(`team member interrupt failed (${subagentId}): ${shortError(interruptError, 120)}`);
    return false;
  }

  /**
   * 从真实 session/event 缓存直接父子关系：
   * - 子会话自己的事件带 session.header.parentSession（runtime 在 subagent/start 之前先落
   *   descriptor，因此通常 start 到达时映射已就绪）；
   * - 父会话的 subagent/catalog 在 start 之后落盘，是迟到/恢复场景的补充来源。
   * 两者都按精确 childId → parentSessionId 记录；到达后立即重放暂存的 start。
   */
  observeTeamSessionEvent(session, event) {
    const teams = this.teams;
    if (!teams || typeof teams.rememberChildParent !== "function") return;
    const sessionId = typeof session?.id === "string" && session.id.trim() ? session.id : null;
    if (!sessionId) return;
    let childId = null;
    let parentSessionId = null;
    if (event?.type === "subagent/catalog") {
      const catalogChild = event?.data?.childId;
      if (typeof catalogChild === "string" && catalogChild.trim()) {
        childId = catalogChild;
        parentSessionId = sessionId;
      }
    } else {
      const headerParent = session?.header?.parentSession;
      if (typeof headerParent === "string" && headerParent.trim()) {
        childId = sessionId;
        parentSessionId = headerParent;
      }
    }
    if (!childId || !parentSessionId || childId === parentSessionId) return;
    let stored = false;
    try {
      stored = teams.rememberChildParent(childId, parentSessionId) === true;
    } catch (error) {
      this.logger(`team child parent cache failed (${childId}): ${shortError(error, 120)}`);
      return;
    }
    if (stored) this.flushPendingTeamStart(childId);
  }

  /** 暂存的未归属 start 在父会话映射到达后同步重放；重放仍走同一 handleHostSubagentEvent。 */
  flushPendingTeamStart(subagentId) {
    if (!subagentId || !this.pendingTeamStarts?.has(subagentId)) return null;
    const pending = this.pendingTeamStarts.get(subagentId);
    this.pendingTeamStarts.delete(subagentId);
    return this.handleHostSubagentEvent(pending.info, "start", pending.parent ?? null);
  }

  /** 释放一个受管成员的身份提示替换；幂等，释放异常只记日志。 */
  releaseMemberGuidance(subagentId) {
    if (!subagentId) return false;
    const entry = this.memberGuidance?.get(subagentId);
    if (!entry) return false;
    this.memberGuidance.delete(subagentId);
    try {
      entry.release();
      return true;
    } catch (error) {
      this.logger(`team member guidance release failed (${subagentId}): ${shortError(error, 120)}`);
      return false;
    }
  }

  /** 团队关闭/finalize/finalize失败路径：按 lead 或成员名单释放全部身份提示替换。 */
  releaseTeamMemberGuidance(teamOrLead) {
    if (!this.memberGuidance || this.memberGuidance.size === 0) return 0;
    const leadSessionId = typeof teamOrLead === "string" ? teamOrLead : teamOrLead?.leadSessionId || null;
    const memberIds = new Set(
      Array.isArray(teamOrLead?.members)
        ? teamOrLead.members.map((member) => member?.subagentId).filter(Boolean)
        : [],
    );
    let released = 0;
    for (const [subagentId, entry] of [...this.memberGuidance]) {
      if (memberIds.has(subagentId) || (leadSessionId && entry.leadSessionId === leadSessionId)) {
        if (this.releaseMemberGuidance(subagentId)) released += 1;
      }
    }
    return released;
  }

  /** 成员结束/关闭：丢弃尚未配对的 tool/call；没有 result 的调用不凭猜测定罪。 */
  releasePendingMemberToolCalls(subagentId) {
    if (!subagentId || !this.pendingMemberToolCalls) return 0;
    let dropped = 0;
    for (const [key, pending] of [...this.pendingMemberToolCalls]) {
      if (pending.subagentId === subagentId) {
        this.pendingMemberToolCalls.delete(key);
        dropped += 1;
      }
    }
    return dropped;
  }

  releaseAllMemberGuidance() {
    if (!this.memberGuidance) return 0;
    let released = 0;
    for (const subagentId of [...this.memberGuidance.keys()]) {
      if (this.releaseMemberGuidance(subagentId)) released += 1;
    }
    return released;
  }

  /** 真实宿主在 agents 服务里保留活 Agent；其 session.header.parentSession 是同步权威值。 */
  resolveTeamParentFromHost(subagentId) {
    if (!subagentId) return null;
    try {
      const agents = getService(this.ctx, "agents");
      const agent = agents && typeof agents.get === "function" ? agents.get(subagentId) : null;
      const parentSessionId = agent?.session?.header?.parentSession;
      return typeof parentSessionId === "string" && parentSessionId.trim() ? parentSessionId : null;
    } catch {
      return null;
    }
  }

  /**
   * W68 根监听器入口（必须保持同步到返回）：按宿主直接父会话解析 lead，onHostEvent 内同步
   * restrict 成员（全量 NODE_DENIED_TOOLS，含 subagent，成员不能再扇出）。被拒绝/裁剪失败的
   * child 异步尽力 interrupt → cancel；不 await，Promise 拒绝只记日志。
   * @returns {{managed:boolean, accepted?:boolean, cancel?:boolean, violation?:object, ...}}
   *   非受管父会话 → {managed:false}；已接纳 → accepted:true；拒绝/失败 → accepted:false,cancel:true。
   */
  handleHostSubagentEvent(info, phase, parent = null) {
    const teams = this.teams;
    if (!teams || typeof teams.onHostEvent !== "function") return { managed: false };
    const subagentId = typeof info?.id === "string" && info.id.trim() ? info.id : null;
    // 真实 emitter 只回调 info（无第二参 parentSessionId）。若 session/event 映射尚未到，
    // 尝试从宿主活 Agent 的官方 session.header 同步取直接父；取不到则暂存待重放。
    if (subagentId && !(typeof info?.parentSessionId === "string" && info.parentSessionId.trim())) {
      const hostParent = this.resolveTeamParentFromHost(subagentId);
      if (hostParent) {
        try {
          teams.rememberChildParent?.(subagentId, hostParent);
        } catch {
          /* 缓存失败不阻断事件处理，后续 pending/直接父路径仍会决定归属 */
        }
      }
    }
    let result;
    let installedGuidance = null;
    try {
      result = teams.onHostEvent({
        info,
        phase,
        parent,
        at: this.clock.now(),
        restrict: (subagentId) => {
          // 0047 G4：成员写域 guard 与只读画像必须传入；此前只传 profileKey:"worker"
          // 导致写域 guard 永不安装、只读成员拿到可写面。
          const access = this.resolveMemberAccessPolicy(info, subagentId);
          try { this.memberAccessPolicies.set(subagentId, access); } catch { /* ignore */ }
          const surface = applyManagedWhitelistSync({
            ctx: this.ctx,
            sessionId: subagentId,
            profileKey: access.readonly ? "workerReadonly" : "worker",
            ...(access.writeScopes.length ? { writeScope: access.writeScopes } : {}),
            includeValuesContext: false, readStandingRules: () => this.readValuesCardsSafe("standingRulesItemsForPrompt"),
            ownerToken: this.surfaceOwnerToken || undefined,
          });
          if (!surface.ok) return surface;
          // 工具面裁剪通过后，同一次同步接纳里替换成员身份提示；失败则整个 surface
          // 判失败，TeamRegistry 会记 member_surface_failed 并取消该成员（不宣称受管）。
          const guidance = installMemberGuidanceSync({ ctx: this.ctx, sessionId: subagentId, cards: this.readValuesCardsSafe() });
          if (!guidance.ok) {
            // guidance 失败时回滚刚装好的成员白名单/价值观层，避免残留失效成员面
            this.releaseMemberSurfaceSafe(subagentId);
            return {
              ...surface,
              ok: false,
              error: `member_guidance_unavailable: ${guidance.error || guidance.reason}`.slice(0, 400),
              guidance: {
                ok: false,
                context: guidance.context,
                reason: guidance.reason,
                error: guidance.error,
              },
            };
          }
          installedGuidance = guidance;
          return {
            ...surface,
            guidance: {
              ok: true,
              context: guidance.context,
              mechanism: guidance.mechanism,
              order: guidance.order,
            },
          };
        },
      });
    } catch (error) {
      if (installedGuidance) {
        try {
          installedGuidance.release();
        } catch {
          /* 释放失败不掩盖原始异常 */
        }
      }
      this.logger(`team host event failed (${phase}): ${shortError(error, 160)}`);
      return { managed: false, error: shortError(error, 160) };
    }
    if (installedGuidance) {
      if (result?.accepted === true && subagentId) {
        const leadSessionId = this.teams.memberToLead?.get?.(subagentId) || null;
        this.memberGuidance.set(subagentId, { release: installedGuidance.release, leadSessionId });
        const access = this.memberAccessPolicies?.get?.(subagentId) || null;
        this.applyMemberSandboxSafe(subagentId, { readonly: access?.readonly === true });
      } else {
        try {
          installedGuidance.release();
        } catch (error) {
          this.logger(`team member guidance release failed (${subagentId || "?"}): ${shortError(error, 120)}`);
        }
        this.releaseMemberSurfaceSafe(subagentId);
        try { this.memberAccessPolicies?.delete?.(subagentId); } catch { /* ignore */ }
      }
      installedGuidance = null;
    }
    if (phase === "end" && subagentId) {
      this.pendingTeamStarts.delete(subagentId);
      this.releaseMemberGuidance(subagentId);
      this.releaseMemberSurfaceSafe(subagentId);
      this.releasePendingMemberToolCalls(subagentId);
      try { this.memberAccessPolicies?.delete?.(subagentId); } catch { /* ignore */ }
      try {
        teams.forgetChildParent?.(subagentId);
      } catch {
        /* 清理失败不影响 end 结果；缓存本身有界 */
      }
    } else if (subagentId) {
      if (result?.pending === true) {
        if (this.pendingTeamStarts.size >= 1024) {
          const oldest = this.pendingTeamStarts.keys().next().value;
          this.pendingTeamStarts.delete(oldest);
        }
        this.pendingTeamStarts.set(subagentId, { info: { ...info }, parent });
      } else {
        this.pendingTeamStarts.delete(subagentId);
      }
    }
    if (result?.cancel === true) {
      if (subagentId) {
        try { this.memberAccessPolicies?.delete?.(subagentId); } catch { /* ignore */ }
        const leadSessionId = result?.leadSessionId
          || (typeof info?.parentSessionId === "string" && info.parentSessionId ? info.parentSessionId : null)
          || teams.parentForChild?.(subagentId)
          || null;
        try {
          Promise.resolve(this.cancelTeamMember(subagentId, {
            leadSessionId,
            reason: result.violation?.code || "team_not_admitted",
          })).catch((error) => this.logger(`team reject cancel failed (${subagentId}): ${shortError(error, 120)}`));
        } catch (error) {
          this.logger(`team reject cancel failed (${subagentId}): ${shortError(error, 120)}`);
        }
      }
    }
    return result;
  }

  /** 宿主 SessionState 的 queue/pendingInput 是否还有待处理输入：数量或数组任一为非空。 */
  static hasPendingLeadInput(state) {
    if (!state || typeof state !== "object") return false;
    for (const field of ["queue", "pendingInput"]) {
      const value = state[field];
      if (Array.isArray(value) ? value.length > 0 : (typeof value === "number" && value > 0)) return true;
    }
    return false;
  }

  /** 只读宿主 lead 会话状态；服务缺失/报错返回 null（不猜）。 */
  async readLeadSessionState(sessionId) {
    try {
      const sessionController = getService(this.ctx, "sessionController");
      if (!sessionController || typeof sessionController.state !== "function") return null;
      const state = await sessionController.state({ sessionId });
      return state && typeof state === "object" ? state : null;
    } catch (error) {
      this.logger(`team lead state unavailable (${sessionId}): ${shortError(error, 120)}`);
      return null;
    }
  }

  /**
   * lead 回合结束后的收口判定（W68-hardening）：
   * - 仍有已接纳成员在跑（surface.ok && activity=running && !endedAt）→ 不结算；
   * - 否则让出一个宏任务，再读宿主 SessionState：有排队/待处理输入或有后续回合在跑 → 不结算。
   *   （宿主 turn/end 在 turn() 返回后才把 agent phase 置 idle、并立刻消费 inbox 跑下一回合；
   *   让出宏任务避免把刚 turn/end 的瞬态 running=true 误判为还要等下一回合。）
   * - 无团队/团队已关闭/状态不可读且无运行成员 → 可结算。
   * @returns {Promise<{hold:boolean, reason?:string}>}
   */
  async leadFollowUpPending(attempt) {
    const teams = this.teams;
    const team = teams && typeof teams.peek === "function" ? teams.peek(attempt?.sessionId) : null;
    if (!team || team.status !== "open") return { hold: false };
    if (hasRunningTeamMembers(team)) return { hold: true, reason: "members_running" };
    await new Promise((resolve) => setImmediate(resolve));
    // 再读一次团队：让出宏任务期间可能有新成员被接纳，或团队被取消关闭。
    const latest = this.teams.peek(attempt.sessionId);
    if (!latest || latest.status !== "open") return { hold: false };
    if (hasRunningTeamMembers(latest)) return { hold: true, reason: "members_running" };
    const state = await this.readLeadSessionState(attempt.sessionId);
    if (state) {
      if (NodeRunner.hasPendingLeadInput(state)) return { hold: true, reason: "lead_pending_input" };
      if (state.running === true) return { hold: true, reason: "lead_turn_running" };
    }
    return { hold: false };
  }

  /**
   * 受管成员被禁工具的 tool/call + tool/result 配对观测。
   * tool/call 只入待配对 map，绝不提前定罪或 cancel（真实 DSH 被取消后 pipeline 会补发
   * ABORTED_BEFORE_DISPATCH 的合成 tool/result，并不能证明工具执行过）。
   * tool/result 与 pending 的 callId 配对后，仅对已执行/未知错误记违规并回收该成员；
   * 派发前拒绝（Abort/UNKNOWN_TOOL/本插件 guard）不记违规；无 result 或 callId 缺失不猜。
   * 只在 session/event 监听线程里同步调用；异步取消的拒绝只记日志。
   */
  observeTeamToolCall(session, event) {
    if (!event || (event.type !== "tool/call" && event.type !== "tool/result")) return null;
    const subagentId = typeof session?.id === "string" && session.id
      ? session.id
      : (typeof event?.sessionId === "string" ? event.sessionId : null);
    if (!subagentId || !this.teams || typeof this.teams.memberToLead?.has !== "function") return null;
    if (!this.teams.memberToLead.has(subagentId)) return null;
    const data = event.data && typeof event.data === "object" ? event.data : {};

    if (event.type === "tool/call") {
      if (!this.pendingMemberToolCalls) return null;
      const callId = typeof data.callId === "string" && data.callId.trim() ? data.callId : null;
      if (!callId) return null;
      const key = memberToolCallKey(subagentId, callId);
      const toolName = typeof data.name === "string" ? data.name : "";
      if (!toolName || !NODE_DENIED_TOOLS.includes(toolName)) {
        // 同 callId 的新非禁具调用覆盖旧 pending，避免迟到 result 误配到更早的禁具调用。
        this.pendingMemberToolCalls.delete(key);
        return null;
      }
      if (this.pendingMemberToolCalls.has(key)) return null;
      while (this.pendingMemberToolCalls.size >= MAX_PENDING_MEMBER_TOOL_CALLS) {
        const oldestKey = this.pendingMemberToolCalls.keys().next().value;
        if (oldestKey === undefined) break;
        this.pendingMemberToolCalls.delete(oldestKey);
      }
      this.pendingMemberToolCalls.set(key, { subagentId, toolName, callId });
      return null;
    }

    const message = data.message && typeof data.message === "object" ? data.message : null;
    const callId = typeof message?.toolCallId === "string" && message.toolCallId.trim()
      ? message.toolCallId
      : (typeof data.toolCallId === "string" && data.toolCallId.trim() ? data.toolCallId : null);
    if (!this.pendingMemberToolCalls || !callId) return null;
    const key = memberToolCallKey(subagentId, callId);
    const pending = this.pendingMemberToolCalls.get(key);
    if (!pending) return null;
    this.pendingMemberToolCalls.delete(key);
    const verdict = classifyForbiddenMemberToolResult(pending.toolName, data);
    if (!verdict.violation) return null;
    if (typeof this.teams.recordMemberToolViolation !== "function") return null;
    let recorded;
    try {
      recorded = this.teams.recordMemberToolViolation(subagentId, {
        toolName: pending.toolName,
        callId: pending.callId,
        at: this.clock.now(),
        message: `受管成员 ${subagentId} 的被禁工具 ${pending.toolName} 已产生 tool/result（${verdict.reason}）：确认执行，治理违规`,
      });
    } catch (error) {
      this.logger(`team member tool violation failed (${subagentId}): ${shortError(error, 120)}`);
      return null;
    }
    // 审计记录已落内存；不再自动杀掉成员或判整单失败（主防线是工具白名单不可见）。
    return recorded;
  }

  /**
   * 收口前用宿主子代理树复核成员名单（若宿主提供 listDescendants）：
   * - 树里有、但从未收到 subagent/start 的子会话 → member_event_missing 违规 + 尽力回收；
   * - listDescendants 抛错/返回非数组 → member_roster_unavailable 违规（不可验证 → fail-closed）；
   * - 宿主没有该 API → {checked:false}（可选能力缺失，不因此失败）。
   * @returns {Promise<{checked:boolean, missing?:string[], total?:number, error?:string}>}
   */
  async reconcileTeamRoster(attempt) {
    const teams = this.teams;
    const team = teams && typeof teams.peek === "function" ? teams.peek(attempt?.sessionId) : null;
    if (!team || team.status !== "open") return { checked: false };
    let subagents = getService(this.ctx, "subagents");
    if (!subagents || typeof subagents.listDescendants !== "function") {
      // 兼容 ctx.root 上的服务（runner 根上下文可能不直接注入子服务）。
      try {
        subagents = this.ctx?.root ? getService(this.ctx.root, "subagents") : subagents;
      } catch {
        // 探测失败按缺失处理
      }
    }
    if (!subagents || typeof subagents.listDescendants !== "function") return { checked: false };
    let entries;
    try {
      entries = await subagents.listDescendants(attempt.sessionId);
    } catch (error) {
      teams.recordRosterUnavailable?.(attempt.sessionId, { at: this.clock.now(), error });
      return { checked: false, error: shortError(error, 160) };
    }
    if (!Array.isArray(entries)) {
      teams.recordRosterUnavailable?.(attempt.sessionId, {
        at: this.clock.now(),
        error: new Error("listDescendants returned non-array"),
      });
      return { checked: false, error: "listDescendants returned non-array" };
    }
    const fresh = teams.peek(attempt.sessionId);
    if (!fresh || fresh.status !== "open") return { checked: false };
    const known = new Set();
    for (const member of fresh.members) known.add(member.subagentId);
    for (const rejected of fresh.rejected || []) if (rejected?.subagentId) known.add(rejected.subagentId);
    const missing = [];
    for (const entry of entries) {
      if (!entry || entry.kind !== "child") continue;
      const childId = typeof entry.id === "string" && entry.id.trim() ? entry.id.trim() : null;
      if (!childId || known.has(childId)) continue;
      // 常驻 Leader 跨轮复用同一会话：宿主 listDescendants 仍会列出上一轮已经正常
      // 收口、并已按契约在本轮 beginTeamAssignment 清出名册的孩子。它们曾经真实
      // 收到 subagent/start，不能因轮间清名册而误记为 missing 并污染治理违规。
      if (typeof teams.hasSeenChild === "function" && teams.hasSeenChild(attempt.sessionId, childId)) continue;
      known.add(childId);
      missing.push(childId);
      const violation = teams.recordMissingMemberEvent?.(attempt.sessionId, childId, { at: this.clock.now() });
      try {
        Promise.resolve(this.cancelTeamMember(childId, {
          leadSessionId: attempt.sessionId,
          reason: violation?.code || "member_event_missing",
        })).catch((error) => this.logger(`team missing-member cancel failed (${childId}): ${shortError(error, 120)}`));
      } catch (error) {
        this.logger(`team missing-member cancel failed (${childId}): ${shortError(error, 120)}`);
      }
    }
    attempt.teamReconcile = { checked: true, total: entries.length, missing };
    return { checked: true, total: entries.length, missing };
  }

  /**
   * 常驻团队跨轮/跨热重载派活前记录当前宿主后代树为历史基线（见 TeamRegistry.noteSeenChild）。
   * 新派活后产生的孩子不由这里记；它们仍走 subagent/start 正常登记与缺失违规对账。
   * 仅写内存，不把宿主后代 id 写入团队账本；失败不影响既有对账（调用方只记日志）。
   */
  async seedTeamDescendants(leadSessionId) {
    const teams = this.teams;
    if (!teams || typeof teams.peek !== "function" || !teams.peek(leadSessionId)) {
      return { seeded: false, count: 0 };
    }
    if (typeof teams.noteSeenChild !== "function") return { seeded: false, count: 0 };
    let subagents = getService(this.ctx, "subagents");
    if (!subagents || typeof subagents.listDescendants !== "function") {
      try {
        subagents = this.ctx?.root ? getService(this.ctx.root, "subagents") : subagents;
      } catch { /* 探测失败按缺失处理 */ }
    }
    if (!subagents || typeof subagents.listDescendants !== "function") return { seeded: false, count: 0 };
    let entries;
    try {
      entries = await subagents.listDescendants(leadSessionId);
    } catch {
      return { seeded: false, count: 0 };
    }
    if (!Array.isArray(entries)) return { seeded: false, count: 0 };
    let count = 0;
    for (const entry of entries) {
      if (!entry || entry.kind !== "child") continue;
      const childId = typeof entry.id === "string" && entry.id.trim() ? entry.id.trim() : null;
      if (childId && teams.noteSeenChild(leadSessionId, childId)) count += 1;
    }
    return { seeded: true, count };
  }

  /** 关闭 lead 团队并登记残留成员回收；不抛，未知/非 lead 为 no-op。 */
  closeTeamForAttempt(attempt, reason) {
    if (!attempt?.teamId || !attempt.sessionId || typeof this.teams?.closeForLead !== "function") return null;
    try {
      const closed = this.teams.closeForLead(attempt.sessionId, {
        reason: reason || attempt.stopReason || "runner_closed",
        at: this.clock.now(),
      });
      this.releaseTeamMemberGuidance(closed?.leadSessionId || attempt.sessionId);
      return closed;
    } catch (error) {
      this.logger(`team close failed (${attempt.sessionId}): ${shortError(error, 120)}`);
      return null;
    }
  }

  /**
   * W68 收口（在 tracker.forget 之前）：lead 团队汇总自身 + 成员的 usage/actualModel，outcome
   * 只保留一份 tokens（= team.tokens，已相加，不再重复加 lead），另附 leadTokens/memberTokens。
   * 治理违规（超员/成员裁剪失败/lead 已关闭仍派生等）→ status failed、failureCode team_governance_failed。
   */
  finalizeTeamAttempt(attempt, outcome) {
    if (!attempt?.teamId || !attempt.sessionId || typeof this.teams?.finalizeLead !== "function") return outcome;
    let team;
    try {
      team = this.teams.finalizeLead(attempt.sessionId, {
        tracker: this.tracker,
        status: outcome?.status,
        at: this.clock.now(),
      });
    } catch (error) {
      this.logger(`team finalize failed (${attempt.sessionId}): ${shortError(error, 120)}`);
      team = null;
    }
    if (!team) return outcome;
    // 正常收口路径下 closeTeamForAttempt 已在 finally 释放；这里再幂等兜底一次
    // （例如最终团队汇总已生成但 close 主路径曾抛错）。
    this.releaseTeamMemberGuidance(team);
    // W70-3 D1b：team.usage.receipts 是 lead+member 合并明细（receiptId=`usage:<sid>:<seq>`）。
    // engine 会合并 outcome.receipts（本 attempt 的 host 收据）与 outcome.usageReceipts 并按
    // receiptId 去重，但 host 与 usage 两套前缀不同；lead 的 assistant/message 同时产生两种
    // 收据，若把 lead 的 usage: 收据也交出去会被重复计费。故只交成员会话的收据；lead 由
    // outcome.receipts（host 收据，含 stream/message 同 callId 去重）覆盖。只有 lead 没有
    // 任何 host 收据时才回退使用 team.usage.receipts 里的 lead 收据（“必要时 lead”）。
    const hostReceipts = attempt?.sessionId ? this.tracker.getReceipts(attempt.sessionId) : [];
    const usageReceipts = selectTeamUsageReceipts(team, {
      leadSessionId: attempt?.sessionId || null,
      hostReceipts,
    });
    const next = {
      ...outcome,
      team,
      tokens: { ...team.tokens },
      leadTokens: { ...team.leadTokens },
      memberTokens: { ...team.memberTokens },
      // W70-3 收据底座集成点：team.usage 含 lead/member 原始四桶（uncachedInput/cacheRead/
      // cacheWrite/output）、known 标志与带 receiptId 的合并 receipts 明细；legacy tokens 保留。
      usage: team.usage ? JSON.parse(JSON.stringify(team.usage)) : null,
      // 成员收据交 engine 预算账本（与 host 收据 session 不重叠，按 receiptId 去重）。
      ...(usageReceipts.length ? { usageReceipts } : {}),
    };
    // 违规仅作审计信息附挂，不再覆盖任务/lead 的实际结果状态与重试判定。
    if (Array.isArray(team.violations) && team.violations.length > 0) {
      next.teamViolationCodes = [...new Set(team.violations.map((item) => item.code).filter(Boolean))];
    }
    return next;
  }

  /** 把 attempt 上的权限与交互面证据并进 outcome（engine/账本需要的显式字段，不靠日志）。 */
  withPermissionEvidence(attempt, outcome) {
    const extra = {};
    if (attempt?.permissionEvidence) extra.permissionEvidence = { ...attempt.permissionEvidence };
    if (attempt?.permissionError) {
      extra.permissionFailure = attempt.permissionError.code || "permission_preset_unavailable";
      extra.permissionFailureDetail = attempt.permissionError.details || null;
    }
    // subagent 的 preset 只能在 activation 拿到 childId 之后写（宿主 startActivation 无
    // 前置权限参数）：把这段“已启动但尚未复核权限”的窗口显式外置，不静默。
    if (attempt?.runnerPermissionDeferred) {
      extra.runnerPermissionDeferred = { ...attempt.runnerPermissionDeferred };
    }
    // W44：节点人机交互面裁剪回执（deny 清单 + 回读复核结果 + 解析途径），以及子代理模式的
    // 「激活后、裁剪前」窗口。失败时 error 已带 code/message，这里补结构化原因。
    if (attempt?.nodeSurface) extra.nodeSurface = { ...attempt.nodeSurface, denied: Array.isArray(attempt.nodeSurface.denied) ? [...attempt.nodeSurface.denied] : [] };
    if (attempt?.nodeSurfaceWindow) extra.nodeSurfaceWindow = { ...attempt.nodeSurfaceWindow };
    if (attempt?.nodeSurfaceError) {
      extra.nodeSurfaceFailure = attempt.nodeSurfaceError.code || "node_surface_unavailable";
      extra.nodeSurfaceFailureDetail = attempt.nodeSurfaceError.details || null;
    }
    // 0045 §6：native-sessions 的逐条回执（available=false 表示宿主没有 services 或写入被拒，
    // 不等于“已设标题”；不把它藏起来，也不把 skipped/failed 改写成成功）。
    if (attempt?.nativeSessionTitle) extra.nativeSessionTitle = { ...attempt.nativeSessionTitle };
    return Object.keys(extra).length > 0 ? { ...outcome, ...extra } : outcome;
  }

  /** 把权限失败写进 outcome：readonly 档同时回填旧字段 readonlyFailure（engine/日志沿用）。 */
  permissionFailureOutcome(outcome, permission, failure) {
    const code = failure?.code || "permission_preset_unavailable";
    const detail = failure instanceof RunnerError ? failure.message : shortError(failure);
    const failed = {
      ...outcome,
      status: "failed",
      error: outcome.error ? `${outcome.error}; ${detail}` : detail,
      permissionFailure: code,
      permissionFailureDetail: failure?.details || null,
    };
    if (permission === DEFAULT_NODE_PERMISSION) {
      failed.readonlyFailure = code;
      failed.readonlyFailureDetail = failure?.details || null;
    }
    return failed;
  }

  /**
   * 0045 §6：语义标题只是显示增强。会话创建后最多回填一次，宿主服务缺失、会话不在
   * live store、用户标题不可读、rename/回读失败都只记 degraded，继续原执行链。
   */
  applyNativeNodeSessionTitle({ attempt, campaign, node, target, sessionId }) {
    const titleTarget = nativeSessionTitleTarget({ campaign, node, target, sessionId });
    let result;
    try {
      result = nativeSessionTitleOutcome(
        applyNativeSessionTitles(this.ctx, [titleTarget], { preserveUserTitle: true }),
      );
    } catch (error) {
      result = nativeSessionTitleOutcome(null);
      result.reason = `title_apply_threw:${shortError(error)}`;
    }
    attempt.nativeSessionTitle = result;
    if (result.status === "degraded") {
      this.logger(`native session title degraded for ${sessionId}: ${result.reason}`);
    }
    return result;
  }

  /** campaign.workspace 是插件持久化的纯视图（.path）；缺 path 时按 workspaceId 回查 0.4 实体主目录。 */
  async campaignWorkspacePath(campaign) {
    const ref = campaign?.workspace;
    const direct = typeof ref === "string" ? ref.trim() : workspaceViewPath(ref);
    if (direct) return direct;
    const workspaceId = (ref && typeof ref === "object" ? (ref.id || ref.workspaceId) : null)
      || campaign?.workspaceId || null;
    if (!workspaceId) return null;
    const registry = getService(this.ctx, "workspaceRegistry");
    if (!registry || typeof registry.get !== "function") return null;
    try {
      const entity = await registry.get(workspaceId);
      return workspaceIdentity(entity, null, registry).path || null;
    } catch {
      return null;
    }
  }

  async runSessionNode({ campaign, node, prompt, attempt, gate, onSession, onWorkspace }) {
    const sessionController = this.ctx.get("sessionController");
    if (!sessionController) throw new Error("sessionController service unavailable: cannot create node session");
    const signal = attempt.controller.signal;
    if (signal.aborted) return this.stoppedOutcome(attempt, "aborted");
    const workspacePath = await this.campaignWorkspacePath(campaign);
    const target = await this.resolveTargetWorkspace(workspacePath, campaign.policy?.allowCreateWorkspace === true);
    attempt.workspace = target.workspaceId || target.cwd
      ? { workspaceId: target.workspaceId || null, path: target.path || null, created: target.created === true }
      : null;
    // 引擎只持久化“插件自己创建”的工作区：宿主已有工作区不在节点收尾时删除。
    if (target.created === true && target.workspaceId) {
      onWorkspace?.({
        workspaceId: target.workspaceId,
        path: target.path || workspacePath || null,
        created: true,
      });
    }
    const created = await sessionController.create(
      target.workspaceId ? { workspaceId: target.workspaceId } : target.cwd ? { cwd: target.cwd } : {},
    );
    const sessionId = created.sessionId;
    if (!sessionId) throw new Error("sessionController.create returned no sessionId");
    attempt.sessionId = sessionId;
    // 早回填：运行中插话/软约束需要立刻知道自己跑在哪个会话（engine 侧持久化 node.session）。
    onSession?.(sessionId);
    // 0045 §6：语义标题只做显示增强，写入或回读失败只留 degraded 证据，绝不阻断后续执行。
    this.applyNativeNodeSessionTitle({ attempt, campaign, node, target, sessionId });
    // W68：prompt 之前建档；此后宿主同步 subagent/start 进来即可按本 lead 会话自动准入成员。
    if (node?.teamRole === "lead") this.registerTeamLead(attempt, campaign, node);

    // W25-B：节点权限先落地（resolve → set → current 三步复核），成功之后才允许发 prompt。
    const permission = await this.prepareNodePermission({ attempt, node, sessionId });
    if (signal.aborted) return this.stoppedOutcome(attempt, "aborted");

    if (node.model?.provider && node.model?.model && typeof sessionController.selectModel === "function") {
      try {
        const selected = await sessionController.selectModel({
          sessionId,
          provider: node.model.provider,
          model: node.model.model,
        });
        attempt.selectedModel = selected?.selected || { provider: node.model.provider, model: node.model.model };
      } catch (error) {
        // W15：模型选择不是可选项。宿主拒绝/报错时不能悄悄退回默认模型继续跑（实际用
        // 没用到指定模型将无人知晓），记录证据后 fail-closed 抛错：本节点按失败处理，
        // 由调用方走失败/重试路径；此后的 turn/prompt 一律不发送。
        node.modelSelectError = shortError(error);
        throw new RunnerError(
          "model_select_failed",
          `模型选择失败：${node.modelSelectError}`,
          { sessionId, provider: node.model.provider, model: node.model.model },
        );
      }
    }
    if (signal.aborted) return this.stoppedOutcome(attempt, "aborted");

    // 节点会话没有人类审批通道：策略设为 never，需审批的工具直接 fail-closed 拒绝，
    // 而不是把回合挂起等待（否则 campaign 会被一个 approval/asked 永久卡住）。
    try {
      if (typeof sessionController.resolveAgent === "function") {
        const agent = agentFromResolvedResult(await sessionController.resolveAgent(sessionId));
        const approval = this.ctx.get("approval");
        if (agent && approval && typeof approval.setPolicy === "function") approval.setPolicy(agent, "never");
      }
    } catch (error) {
      this.logger(`approval policy: ${shortError(error)}`);
    }
    // W44：节点是执行体，不是汇报人——人类交互类工具在发 prompt 之前就从该 agent 作用域裁掉；
    // 裁不掉（宿主无 restrict / 解析不到 agent / 回读仍可见）即 fail-closed，不让节点带人类通道开跑。
    await this.prepareNodeSurface({ attempt, sessionId, deny: nodeSurfaceDenyFor(node), role: roleForNode(node), node });
    if (signal.aborted) return this.stoppedOutcome(attempt, "aborted");

    const baseline = this.tracker.mark(sessionId);
    attempt.baseline = baseline;
    if (typeof sessionController.prompt !== "function") {
      throw new Error("sessionController.prompt unavailable: cannot start node session turn");
    }
    await sessionController.prompt(
      {
        sessionId,
        requestId: randomUUID(),
        content: [{ type: "text", text: prompt }],
        mode: "queue",
      },
      signal,
    );
    if (signal.aborted) return this.stoppedOutcome(attempt, "aborted");
    let waited = await this.tracker.waitTurn(sessionId, baseline, { signal });
    // W68-hardening：原生 subagent 工具立即返回，成员完成后再唤醒 lead 起后续回合。
    // lead 首个 turn/end 时只要还有已接纳成员在跑（或有排队输入/后续 lead 回合在运行），
    // 就绝不把 lead attempt 结算成完成；等下一个 lead turn/end 再判定。
    // 取消/超时由 runAttempt 的 abort/timeout race 调 stopAttempt（abort controller +
    // closeTeamForAttempt 回收成员），这里只处理信号。
    if (node?.teamRole === "lead") {
      const waitState = { rounds: 0, reasons: [] };
      attempt.teamWait = waitState;
      // lead 自己回合以 error/aborted 结束时是失败/取消，不是“等成员完成”；立即进入收尾
      // （finalizeTeamAttempt / stopAttempt 会回收仍在运行的成员）。只有正常完成的回合才进入
      // “是否还有后续回合”的判定。
      let turnKind = waited.end?.reason?.kind || "completed";
      while (!signal.aborted && turnKind === "completed") {
        const hold = await this.leadFollowUpPending(attempt);
        if (!hold.hold) break;
        waitState.rounds += 1;
        waitState.reasons.push(hold.reason || "follow_up");
        if (waitState.reasons.length > 8) waitState.reasons.shift();
        // 只在还没有新 turn/end 到达时清空上回合文本；基线用“刚处理完的 turn/end 的 seq”，
        // 这样即使后续回合的 turn/end 在本次检查期间已经到达也能立即命中（mark() 返回的
        // lastSeq 可能已包含新 end，拿它当基线会漏掉那个 end 而空等下一回合）。
        this.tracker.clearTurnIfIdle(sessionId, waited.end?.seq ?? 0);
        const nextBaseline = { seq: waited.end?.seq ?? 0, end: waited.end };
        waited = await this.tracker.waitTurn(sessionId, nextBaseline, { signal });
        turnKind = waited.end?.reason?.kind || "completed";
      }
    }
    if (node?.teamRole === "lead" && !signal.aborted) await this.reconcileTeamRoster(attempt);

    // 结束前按 permission 断言预设没有漂移（readonly 重写+复核，workspace/full 只核对 current）。
    let permissionFailure = null;
    if (!signal.aborted) {
      try {
        // 会话执行体必须按 session 复核：传 subagent 会让「会话已消失」走子代理容错集，
        // 把只读收尾的漂移静默降级成 completed（a1 P1-4）。
        await this.verifyAttemptPermission({ attempt, node, sessionId, gate, mode: "session" });
      } catch (error) {
        permissionFailure = error;
      }
    }

    const finish = (outcome) => {
      const withEvidence = this.withPermissionEvidence(attempt, outcome);
      if (!permissionFailure) return withEvidence;
      return this.permissionFailureOutcome(withEvidence, permission.permission, permissionFailure);
    };

    if (signal.aborted) return finish(this.stoppedOutcome(attempt, "aborted"));
    const endReason = waited.end?.reason || { kind: "completed" };
    if (endReason.kind === "error") {
      return finish({
        status: "failed",
        sessionId,
        text: waited.text,
        allText: waited.allText,
        tokens: waited.usage,
        actualModel: waited.actualModel || null,
        error: String(endReason.error?.message || endReason.failure?.message || "model call failed"),
        stopReason: "error",
      });
    }
    if (endReason.kind === "aborted") {
      return finish({
        status: "cancelled",
        sessionId,
        text: waited.text,
        allText: waited.allText,
        tokens: waited.usage,
        actualModel: waited.actualModel || null,
        error: "turn aborted",
        stopReason: "aborted",
      });
    }
    return finish({
      status: "completed",
      sessionId,
      text: waited.text,
      allText: waited.allText,
      tokens: waited.usage,
      actualModel: waited.actualModel || null,
      stopReason: String(endReason.kind || "completed"),
    });
  }

  async runSubagentNode({ campaign, node, prompt, attempt, gate, onSession }) {
    // W68 P1-3：受管 lead 必须走 session（create → 裁剪 → prompt），subagent 在 startActivation
    // 之后才拿到 childId，存在成员事件先到/未裁剪窗口；这里 fail-closed，绝不启动激活。
    if (node?.teamRole === "lead") {
      throw dispatchFailure("lead_requires_session", "受管 lead 不支持 subagent 执行体：teamRole=lead 必须用独立会话（session）", [
        "把 policy.nodeMode 改回 session（或去掉 nodeMode），再 retry",
      ]);
    }
    const subagents = this.ctx.get("subagents");
    if (!subagents || typeof subagents.startActivation !== "function") {
      throw dispatchFailure("subagent_unavailable", "subagents.startActivation 不可用", [
        "宿主没有 subagent 服务：改用 session 模式或升级宿主后 retry",
      ]);
    }
    // 派发前先校验 owner/parent 存活：父会话不在时重试多少次都不会成功，
    // 直接给结构化原因，别把 engine 拖进盲重试/失败重试循环。
    const agents = this.ctx.get("agents");
    const ownerRef = ownerSessionRef(campaign.owner);
    if (!ownerRef) {
      throw dispatchFailure("owner_unavailable", "campaign.owner 没有 sessionId/id，无法解析父会话", [
        "重新绑定监工会话或重建 campaign",
        "检查 engine 落账的 campaign.owner.sessionId",
      ]);
    }
    if (!agents || typeof agents.get !== "function") {
      throw dispatchFailure("subagent_unavailable", "宿主没有 agents.get，无法解析父会话", [
        "宿主未提供 agents 服务：改用 session 模式或升级宿主后 retry",
      ]);
    }
    const parent = agents.get(ownerRef);
    if (!parent) {
      throw dispatchFailure("owner_unavailable", `父会话 ${ownerRef} 不在运行（agents.get 返回空）`, [
        "重新绑定监工会话或重建 campaign",
        "确认监工会话仍存活；subagent 模式不会自动回退 session",
      ]);
    }

    // DSH 0.4 的 startActivation 没有激活前权限参数：权限只能在拿到 childId 后写入并复核
    // （prepareNodePermission）。这段「已激活、未复核权限」的窗口显式标记
    // runnerPermissionDeferred，绝不把“已经用默认权限跑过”悄悄降权。
    const resolvedPermission = resolveNodePermission(node);
    attempt.permission = resolvedPermission.permission;
    attempt.readOnly = resolvedPermission.permission === DEFAULT_NODE_PERMISSION;
    if (resolvedPermission.unknown) {
      throw permissionPresetUnavailable(`未知节点权限：${resolvedPermission.permission}`, {
        reason: "unknown_permission",
        permission: resolvedPermission.permission,
        sessionId: null,
      });
    }
    const strictPreStart = campaign?.policy?.permissionBeforeStart === "strict"
      || campaign?.policy?.requirePermissionBeforeStart === true;
    if (strictPreStart) {
      throw dispatchFailure(
        "permission_before_start_unsupported",
        "DSH 0.4 的 startActivation 不接受激活前权限参数，campaign 要求权限先于启动",
        [
          "把 policy.permissionBeforeStart 置为 deferred（显式接受 runnerPermissionDeferred 窗口）",
          "改用 session 模式：create → set → current → prompt，没有该窗口",
        ],
      );
    }
    attempt.runnerPermissionDeferred = {
      reason: "activation_has_no_permission_param",
      permission: resolvedPermission.permission,
      presetName: resolvedPermission.presetName,
      at: isoFromClock(this.clock.now()),
    };
    // 名字规则：1-32 位小写字母/数字/连字符，首字符为字母；descriptor 要求 label 为可 JSON 化的字符串。
    const label = `ac-${String(campaign.id).replace(/[^a-z0-9]/gi, "").slice(-10)}-${String(node.id).replace(/[^a-z0-9]/gi, "")}`.slice(0, 32);
    // DSH 0.4 SubagentActivationSpec 为平铺顶层字段：parent/prompt/agentOptions 直接传，
    // 没有 request 包装；parent 必须是 agents 服务里的 live Agent（上面 agents.get 取得）。
    // 先预留 childId 并登记节点画像：宿主在 agent/created 等待期会先裁剪，首请求即准确工具面。
    const nodeRole = roleForNode(node);
    const nodeDeny = nodeSurfaceDenyFor(node);
    const activation = await this.startReservedNodeActivation({
      subagents, attempt, node, role: nodeRole, deny: nodeDeny,
      spec: {
        provider: this.config.subagentProvider || "agent-cluster",
        delivery: "caller",
        label,
        signal: attempt.controller.signal,
        prompt: [{ type: "text", text: prompt }],
        parent,
        model: node.model || null,
      },
    });
    attempt.activation = activation;
    const sessionId = activation.childId;
    attempt.sessionId = sessionId;
    if (sessionId) onSession?.(sessionId);

    // W25-B：与 session 模式同一套权限落地（见 prepareNodePermission）：这里完成
    // 写预设 + current 复核，失败即节点失败并 dispose，绝不会带着未复核权限继续跑。
    const permission = await this.prepareNodePermission({ attempt, node, sessionId });
    // W44：子代理模式同样裁剪人机交互面。宿主支持预留 childId 时，agent/created 已先裁剪，
    // 这里复核即可；仅旧宿主忽略预留 id、存在「已激活、未裁剪」窗口时才显式记入 outcome。
    // 裁剪失败同样 fail-closed（stopAttempt → dispose，不 await 结果）。
    await this.prepareNodeSurface({
      attempt, sessionId, deny: nodeDeny, role: nodeRole, node,
      ...(attempt.preSurfaceInstalled === true
        ? {}
        : { window: { reason: "activation_has_no_surface_param", mode: "subagent", sessionId } }),
    });

    const baseline = { seq: 0, end: null };
    attempt.baseline = baseline;
    const result = await activation.result;
    const snapshot = this.tracker.snapshot(sessionId, baseline);
    // DSH 0.4 SubagentResult：output 是最后一条非空 assistant 消息的 ContentBlock[]，
    // stopReason 为结束原因，diagnostic 为可选诊断；没有旧 structured/outputSchema 字段。
    const text = textOfContent(result?.output) || snapshot.text || "";
    const actualModel = snapshot.actualModel || null;
    const diagnostic = typeof result?.diagnostic === "string" && result.diagnostic.trim()
      ? result.diagnostic.trim()
      : null;

    // 结束前按 permission 断言预设没有漂移（与 session 模式同一套）。
    let permissionFailure = null;
    if (!attempt.controller?.signal?.aborted) {
      try {
        await this.verifyAttemptPermission({ attempt, node, sessionId, gate, mode: "subagent" });
      } catch (error) {
        permissionFailure = error;
      }
    }
    const finish = (outcome) => {
      const withEvidence = this.withPermissionEvidence(attempt, outcome);
      if (!permissionFailure) return withEvidence;
      return this.permissionFailureOutcome(withEvidence, permission.permission, permissionFailure);
    };

    const stopReason = String(result?.stopReason || snapshot.end?.reason?.kind || "completed");
    const allText = snapshot.allText || text;
    const withDiagnostic = (outcome) => (diagnostic ? { ...outcome, diagnostic } : outcome);
    if (stopReason === "aborted") {
      return finish(withDiagnostic({
        status: "cancelled",
        sessionId,
        text,
        allText,
        tokens: snapshot.usage,
        actualModel,
        error: "subagent aborted",
        stopReason,
      }));
    }
    if (stopReason !== "completed") {
      return finish(withDiagnostic({
        status: "failed",
        sessionId,
        text,
        allText,
        tokens: snapshot.usage,
        actualModel,
        error: `subagent stopped: ${stopReason}${diagnostic ? `: ${diagnostic}` : ""}`,
        stopReason,
      }));
    }
    return finish(withDiagnostic({
      status: "completed",
      sessionId,
      text,
      allText,
      tokens: snapshot.usage,
      actualModel,
      stopReason,
    }));
  }

  /**
   * 执行一个节点。返回 {status:'completed'|'failed'|'cancelled'|'awaiting-human', ...}。
   * 只读能力不足时在启动前抛 RunnerError(code=readonly_unavailable)。
   * mode 未知/未实现时立即返回结构化失败（code=invalid_mode，不占槽位、不建会话）。
   */
  async execute({ campaign, node, signal, prompt, onSession, onWorkspace, checkArtifactPath }) {
    if (this.disposed) throw new RunnerError("runner_disposed", "runner 已 dispose，不能执行节点");
    const desiredMode = resolveNodeMode(node, campaign);
    if (!desiredMode.valid) {
      return this.earlyFailureResult({
        code: desiredMode.code,
        reason: desiredMode.reason,
        fixHints: desiredMode.fixHints,
        expectedMode: desiredMode.expectedMode,
        actualMode: null,
        startedAt: this.clock.now(),
      });
    }
    // 排队超时只来自 campaign.policy.queueTimeoutMs / runner config；未配置时保持旧行为（无限等）。
    const queueTimeoutMs = campaign?.policy?.queueTimeoutMs ?? this.config.queueTimeoutMs ?? null;
    const slot = await this.acquireSlot({ signal, queueTimeoutMs });
    if (slot && slot.ok === false) {
      return this.earlyFailureResult({
        status: slot.code === "aborted" ? "cancelled" : "failed",
        code: slot.code,
        reason: slot.reason,
        fixHints: slot.fixHints,
        expectedMode: desiredMode.expectedMode,
        actualMode: null,
        startedAt: this.clock.now(),
      });
    }
    try {
      if (this.disposed) throw new RunnerError("runner_disposed", "runner 已 dispose，不能执行节点");
      return await this.executeUnlocked({ campaign, node, signal, prompt, onSession, onWorkspace, checkArtifactPath });
    } finally {
      this.releaseSlot();
    }
  }

  /**
   * 排队期失败/立即拒绝的统一返回形态：字段与正常 outcome 对齐，engine 无需特判。
   * actualMode=null 表示一个执行分支都没起来（不是“跑了 session 但没记住”）。
   */
  earlyFailureResult({ status = "failed", code, reason, fixHints = [], expectedMode = null, actualMode = null, startedAt }) {
    const at = typeof startedAt === "number" ? startedAt : this.clock.now();
    return {
      status,
      sessionId: null,
      text: "",
      allText: "",
      tokens: { input: 0, output: 0, cached: 0 },
      actualModel: null,
      actualModelEvidence: { source: "unavailable", reason: "no_model_receipt" },
      error: `${code}: ${reason}`,
      stopReason: code,
      code,
      reason,
      fixHints: Array.isArray(fixHints) ? fixHints.slice(0, 5) : [],
      // 派发前失败不产生会话/信封；显式给空值，避免 engine 把“缺字段”误读成可重试的完成态。
      structured: null,
      envelope: null,
      envelopeErrors: [],
      envelopeDigest: null,
      artifactManifest: null,
      modeUsed: null,
      expectedMode,
      actualMode,
      modeFallbackReason: null,
      retryable: code === "queue_timeout",
      fatal: code !== "queue_timeout" && code !== "aborted",
      startedAt: at,
      durationMs: Math.max(0, this.clock.now() - at),
    };
  }

  /**
   * 全局并发闸门：跨 campaign 的常驻会话数不超过 maxActiveSessions（DSH 默认上限）。
   * 排队支持 AbortSignal 与 queueTimeoutMs：两者都产生可落账的结果，绝不静默丢 waiter。
   * resolve: {ok:true, waited} | {ok:false, code:"queue_timeout"|"aborted", reason, fixHints}
   */
  acquireSlot({ signal, queueTimeoutMs } = {}) {
    if (this.disposed) return Promise.reject(new RunnerError("runner_disposed", "runner 已 dispose"));
    if (this.active < this.maxActive) {
      this.active += 1;
      return Promise.resolve({ ok: true, waited: false });
    }
    const timeoutMs = Number(queueTimeoutMs);
    const hasTimeout = Number.isFinite(timeoutMs) && timeoutMs > 0;
    return new Promise((resolve) => {
      const waiter = { settled: false, timer: null, detach: null };
      const clearResources = () => {
        if (waiter.timer !== null) {
          this.clock.clearTimeout(waiter.timer);
          waiter.timer = null;
        }
        if (waiter.detach) {
          waiter.detach();
          waiter.detach = null;
        }
      };
      const settleFailure = (code, reason, fixHints) => {
        if (waiter.settled) return;
        waiter.settled = true;
        clearResources();
        const index = this.slotWaiters.indexOf(waiter);
        if (index >= 0) this.slotWaiters.splice(index, 1);
        resolve({ ok: false, code, reason, fixHints, waited: true });
      };
      waiter.fail = settleFailure;
      waiter.grant = () => {
        if (waiter.settled) return false;
        waiter.settled = true;
        clearResources();
        resolve({ ok: true, waited: true });
        return true;
      };
      this.slotWaiters.push(waiter);
      if (signal) {
        if (signal.aborted) {
          settleFailure("aborted", "排队等待槽位时 campaign 已取消", ["campaign 已取消/暂停：恢复后重新调度节点"]);
          return;
        }
        if (typeof signal.addEventListener === "function") {
          const onAbort = () => settleFailure("aborted", "排队等待槽位时被 abort signal 取消", [
            "campaign 已取消/暂停：恢复后重新调度节点",
          ]);
          signal.addEventListener("abort", onAbort, { once: true });
          waiter.detach = () => signal.removeEventListener("abort", onAbort);
        }
      }
      if (hasTimeout) {
        waiter.timer = this.clock.setTimeout(() => {
          waiter.timer = null;
          settleFailure("queue_timeout", `排队等待执行槽位超过 ${timeoutMs}ms 仍无空闲容量`, [
            "等待容量释放或调大 capacity（maxActiveSessions）后 retry",
          ]);
        }, timeoutMs);
      }
    });
  }

  releaseSlot() {
    this.active = Math.max(0, this.active - 1);
    while (this.slotWaiters.length > 0) {
      const next = this.slotWaiters.shift();
      if (!next || next.settled) continue;
      this.active += 1;
      next.grant();
      return;
    }
  }

  createAttempt(signal, node = null) {
    const controller = new AbortController();
    let detach = null;
    if (signal) {
      if (signal.aborted) {
        controller.abort(signal.reason);
      } else if (typeof signal.addEventListener === "function") {
        const onAbort = () => controller.abort(signal.reason);
        signal.addEventListener("abort", onAbort, { once: true });
        detach = () => signal.removeEventListener("abort", onAbort);
      }
    }
    const attempt = {
      id: randomUUID(),
      node: node && typeof node === "object" ? node : null,
      controller,
      sessionId: null,
      workspace: null,
      baseline: null,
      activation: null,
      selectedModel: null,
      readOnly: false,
      permission: null,
      permissionEvidence: null,
      permissionError: null,
      runnerPermissionDeferred: null,
      nodeSurface: null,
      nodeSurfaceWindow: null,
      nodeSurfaceError: null,
      teamId: null,
      expectedMode: null,
      actualMode: null,
      stopped: false,
      stopReason: null,
      stopPromise: null,
      retirement: null,
      detach,
    };
    this.attempts.set(attempt.id, attempt);
    return attempt;
  }

  /**
   * 只从活跃 attempt 的真实 sessionId 解析节点角色（ROLE_RULES）；未知返回 null。
   * 工具层用它做 action/工具权限校验，不信调用参数自述。
   */
  sessionRole(sessionId) {
    if (typeof sessionId !== "string" || !sessionId) return null;
    for (const attempt of this.attempts.values()) {
      if (!attempt || attempt.sessionId !== sessionId) continue;
      const node = attempt.node && typeof attempt.node === "object" ? attempt.node : {};
      return {
        role: roleForNode(node),
        nodeId: typeof node.id === "string" ? node.id : null,
        attemptId: typeof attempt.id === "string" ? attempt.id : null,
        ...(typeof attempt.campaignId === "string" ? { campaignId: attempt.campaignId } : {}),
      };
    }
    return null;
  }

  finishAttempt(attempt) {
    attempt?.detach?.();
    if (attempt) this.attempts.delete(attempt.id);
  }

  /** 真正停掉会话/子代理：AbortController → activation.dispose → sessionController.cancel。 */
  stopAttempt(attempt, reason) {
    if (!attempt) return Promise.resolve();
    if (attempt.stopPromise) return attempt.stopPromise;
    attempt.stopped = true;
    attempt.stopReason = reason;
    // W68：同步关闭并登记残留成员回收（异步 interrupt/cancel 由 TeamRegistry 尽力驱动，不阻塞这里）。
    this.closeTeamForAttempt(attempt, reason);
    attempt.stopPromise = (async () => {
      try {
        attempt.controller.abort(new Error(reason));
      } catch {
        // AbortController.abort 不会因 reason 抛错，这里只做保险。
      }
      if (attempt.activation && typeof attempt.activation.dispose === "function") {
        try {
          // 宿主 dispose 卡住会让 runNode 永不 settle、容量槽位永久泄漏（a1 P1-3）。
          const disposed = await this.withTimeout(attempt.activation.dispose(), this.stopTimeoutMs(), "activation.dispose");
          if (disposed.timedOut) this.logger(`activation dispose 超时（${disposed.label}），放弃等待`);
          if (disposed.error) throw disposed.error;
        } catch (error) {
          this.logger(`activation dispose failed: ${shortError(error)}`);
        }
      }
      const sessionController = this.ctx.get("sessionController");
      if (attempt.sessionId && sessionController && typeof sessionController.cancel === "function") {
        try {
          const cancelled = await this.withTimeout(sessionController.cancel({ sessionId: attempt.sessionId }), this.stopTimeoutMs(), "sessionController.cancel");
          if (cancelled.timedOut) this.logger(`node cancel 超时（${cancelled.label}），放弃等待`);
          if (cancelled.error) throw cancelled.error;
        } catch (error) {
          this.logger(`node cancel failed: ${shortError(error, 120)}`);
        }
      }
    })();
    return attempt.stopPromise;
  }

  /** 有界等待：超时返回 {timedOut:true}，不抛；用于宿主回调的兜底。 */
  withTimeout(promise, ms, label) {
    const timeout = Number.isFinite(ms) && ms > 0 ? ms : 30_000;
    return new Promise((resolve) => {
      const timer = setTimeout(() => resolve({ timedOut: true, label }), timeout);
      Promise.resolve(promise).then(
        (value) => { clearTimeout(timer); resolve({ value }); },
        (error) => { clearTimeout(timer); resolve({ error }); },
      );
    });
  }

  stopTimeoutMs() {
    return Number.isFinite(this.config?.stopTimeoutMs) && this.config.stopTimeoutMs > 0
      ? this.config.stopTimeoutMs
      : 30_000;
  }

  stoppedOutcome(attempt, reason) {
    const baseline = attempt.baseline || { seq: 0, end: null };
    const snapshot = attempt.sessionId
      ? this.tracker.snapshot(attempt.sessionId, baseline)
      : { text: "", allText: "", usage: { input: 0, output: 0, cached: 0 }, actualModel: null };
    return this.withPermissionEvidence(attempt, {
      status: reason === "aborted" ? "cancelled" : "failed",
      sessionId: attempt.sessionId || null,
      text: snapshot.text || "",
      allText: snapshot.allText || "",
      tokens: snapshot.usage || { input: 0, output: 0, cached: 0 },
      actualModel: snapshot.actualModel || null,
      error: reason === "timeout" ? "node timed out" : reason === "aborted" ? "campaign aborted" : `node ${reason}`,
      stopReason: reason,
      timedOut: reason === "timeout",
    });
  }

  resolveTimeout(campaign, node = null) {
    // D6：lead / 有下级的管理节点没有闲时阈值；只有末端叶任务节点可设提醒阈值。
    if (!isLeafTaskNode(node, campaign)) return Infinity;
    const configured = campaign?.policy?.timeoutMs
      ?? campaign?.policy?.nodeTimeoutMs
      ?? node?.timeoutMs
      ?? this.config.nodeTimeoutMs
      ?? DEFAULT_NODE_TIMEOUT_MS;
    if (configured === Infinity) return Infinity;
    if (configured === null || configured === undefined || configured === "") return DEFAULT_NODE_TIMEOUT_MS;
    const value = Number(configured);
    if (Number.isFinite(value) && value === 0) return Infinity;
    return Number.isFinite(value) && value > 0 ? value : DEFAULT_NODE_TIMEOUT_MS;
  }

  /** 叶节点的催办向上找最近的显式父会话 → 父节点 session → supervisor → owner。 */
  idleReminderTarget(campaign, node) {
    for (const key of ["parentSessionId", "parentLeadSessionId", "teamLeadSessionId", "ownerSessionId", "reportToSessionId"]) {
      const direct = normalizeModeValue(node?.[key]);
      if (direct) return direct;
    }
    for (const key of ["parentNodeId", "parentId", "leadNodeId", "supervisorNodeId"]) {
      const parentId = normalizeModeValue(node?.[key]);
      if (!parentId) continue;
      const parent = (campaign?.nodes || []).find((item) => item?.id === parentId);
      if (normalizeModeValue(parent?.sessionId)) return normalizeModeValue(parent.sessionId);
    }
    return normalizeModeValue(campaign?.supervisor?.sessionId)
      || ownerSessionRef(campaign?.owner)
      || normalizeModeValue(campaign?.singleInterface?.sessionId)
      || null;
  }

  /** 固定的催办文案：不按轮次改写措辞，避免模型/面板把提醒误读成第二次失败。 */
  idleReminderText(campaign, node, timeoutMs) {
    return `【闲时催办】节点 ${node?.id || "?"}（campaign ${campaign?.id || "?"}）已超过 ${Math.round(timeoutMs / 1000)} 秒未见新进展。请上级催办该叶节点，或判断是否已卡死（确认卡死可按规则取消/重试或处置）。`;
  }

  /**
   * 只在阈值窗口边界发固定催办；同一 attempt 最多 2 个窗口即停止重排（信封修复再次调用也不得续发第 3 次），
   * 不无限循环催上级。不 resolve race、不 abort、不清会话：被提醒的叶节点继续运行，后续显式 cancel/真实错误照旧。
   */
  startIdleReminderTimer(attempt, campaign, node, timeoutMs) {
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0 || !isLeafTaskNode(node, campaign)) return null;
    const prior = attempt.idleReminder && Array.isArray(attempt.idleReminder.windows) ? attempt.idleReminder : null;
    const state = {
      timeoutMs,
      targetSessionId: this.idleReminderTarget(campaign, node) || null,
      windows: prior ? [...prior.windows] : [],
      timerId: null,
      stopped: false,
    };
    const exhausted = Boolean(prior && prior.windows.length >= 2); attempt.idleReminder = state;
    const arm = () => {
      if (state.stopped || attempt.controller.signal.aborted) return;
      state.timerId = this.clock.setTimeout(() => {
        state.timerId = null;
        if (state.stopped || attempt.controller.signal.aborted) return;
        const window = state.windows.length + 1;
        state.windows.push(window);
        const target = state.targetSessionId;
        const text = this.idleReminderText(campaign, node, timeoutMs);
        if (!target) {
          this.logger(`idle reminder skipped: ${campaign?.id || "?"}/${node?.id || "?"} has no upper session`);
          if (window < 2) arm();
        } else {
          Promise.resolve(this.steerNode(target, text)).then((delivery) => {
            this.logger(`idle reminder ${campaign?.id || "?"}/${node?.id || "?"} window=${window} to=${target}: ${delivery?.deliveryState || "unknown"}`);
            if (typeof this.idleReminderSink === "function") {
              try {
                this.idleReminderSink({
                  campaign, node, timeoutMs, window, targetSessionId: target, delivery, text,
                  attemptKey: attempt.attemptKey || attempt.node?.attemptKey || attempt.id || null,
                  attemptId: node?.attemptId || null,
                });
              } catch (error) {
                this.logger(`idle reminder sink failed: ${shortError(error, 160)}`);
              }
            }
          }).catch((error) => this.logger(`idle reminder delivery failed: ${shortError(error, 160)}`))
            .finally(() => { if (window < 2) arm(); });
        }
      }, timeoutMs);
    };
    if (!exhausted) arm();
    return {
      state,
      clear: () => {
        state.stopped = true;
        if (state.timerId !== null) {
          this.clock.clearTimeout(state.timerId);
          state.timerId = null;
        }
      },
    };
  }

  /** 把派发期结构化失败转成与正常 outcome 同形的对象（error 带 code 前缀）。 */
  failureOutcome(attempt, { code, reason, fixHints = [], errorText, expectedMode = null, actualMode = null, fatal = false }) {
    return this.withPermissionEvidence(attempt, {
      status: "failed",
      sessionId: attempt?.sessionId || null,
      text: "",
      allText: "",
      tokens: { input: 0, output: 0, cached: 0 },
      actualModel: null,
      error: errorText || `${code}: ${reason}`,
      stopReason: code,
      code,
      reason,
      fixHints: Array.isArray(fixHints) ? fixHints.slice(0, 5) : [],
      expectedMode,
      actualMode,
      retryable: false,
      // 不可恢复的派发期原因（owner 失活/子代理服务缺失/权限无法前置）交给 engine 判定
      // 是否值得重试；engine 本轮尚未读取该字段，但账本/日志先外置，避免下一波再猜。
      fatal: fatal === true,
    });
  }

  async performAttempt(attempt, { campaign, node, prompt, gate, onSession, onWorkspace, desiredMode }) {
    const desired = desiredMode || resolveNodeMode(node, campaign);
    const mode = desired.valid ? desired.mode : null;
    // 防御：execute 已在拿槽位前拒绝非法 mode；这里再兜底，绝不让未知值落成 session。
    if (!mode) {
      return {
        outcome: this.failureOutcome(attempt, {
          code: "invalid_mode",
          reason: desired.reason || `unknown_mode:${desired.configured || "?"}`,
          fixHints: desired.fixHints || [],
          expectedMode: desired.expectedMode || null,
        }),
        modeUsed: null,
        actualMode: null,
        expectedMode: desired.expectedMode || null,
        modeFallbackReason: null,
      };
    }
    if (mode === "subagent") {
      try {
        const outcome = await this.runSubagentNode({ campaign, node, prompt, attempt, gate, onSession });
        return { outcome, modeUsed: "subagent", actualMode: "subagent", expectedMode: desired.expectedMode, modeFallbackReason: null };
      } catch (error) {
        // 子代理模式失败一律 fail-closed：不再静默改用会话模式。
        // 静默回退会让监工以为子代理在跑（并发/成本/隔离全变），且账本记不出差异。
        // abort / 只读闸门失败保持原样上抛，避免把 fail-closed 变成 fail-open。
        if (attempt.controller.signal.aborted || error instanceof RunnerError) throw error;
        const structured = error?.runnerDispatchFailure === true;
        const code = structured ? error.code : "subagent_unavailable";
        const reason = structured ? error.reason : shortError(error);
        const fixHints = structured
          ? error.fixHints || []
          : ["检查宿主 subagents.startActivation/父会话后 retry；不会自动回退 session 模式"];
        this.logger(`subagent mode failed for ${node.id}: ${reason.slice(0, 160)}`);
        const outcome = this.failureOutcome(attempt, {
          code,
          reason,
          fixHints,
          errorText: `${code}: 子代理模式启动失败（不自动回退会话模式）：${reason}`,
          expectedMode: "subagent",
          actualMode: "subagent",
          fatal: structured,
        });
        return { outcome, modeUsed: "subagent", actualMode: "subagent", expectedMode: "subagent", modeFallbackReason: null };
      }
    }
    const outcome = await this.runSessionNode({ campaign, node, prompt, attempt, gate, onSession, onWorkspace });
    return { outcome, modeUsed: "session", actualMode: "session", expectedMode: desired.expectedMode, modeFallbackReason: null };
  }

  async runAttempt(attempt, args) {
    const desiredMode = args.desiredMode || resolveNodeMode(args.node, args.campaign);
    // W68 P1-3：即便调用方绕过 executeUnlocked 直接进 runAttempt，也不允许 lead 进入 subagent 路径。
    if (args.node?.teamRole === "lead" && desiredMode?.valid && desiredMode.mode !== "session") {
      throw dispatchFailure("lead_requires_session", "受管 lead 不支持 subagent 执行体：teamRole=lead 必须用独立会话（session）", [
        "把 policy.nodeMode 改回 session（或去掉 nodeMode），再 retry",
      ]);
    }
    const attemptedMode = desiredMode?.valid ? desiredMode.mode : null;
    attempt.expectedMode = desiredMode?.expectedMode || null;
    attempt.actualMode = attemptedMode;
    const timeoutMs = this.resolveTimeout(args.campaign, args.node);
    // 叶节点阈值只启动催办计时，绝不能成为 race 的失败结果；管理节点 timeoutMs=Infinity，无计时器。
    const idleTimer = this.startIdleReminderTimer(attempt, args.campaign, args.node, timeoutMs);
    // 全局 hardDeadline 仍是硬墙：与叶节点闲时阈值分离，任何节点/lead 都不能逃过它。
    const runtimeDeadlineAt = Number(args.campaign?.runtime?.deadline?.at);
    const suppliedDeadlineMs = Number(args.campaign?.policy?.hardDeadlineMs);
    const hardDeadlineMs = Number.isFinite(suppliedDeadlineMs)
      ? Math.max(0, suppliedDeadlineMs)
      : (Number.isFinite(runtimeDeadlineAt) ? Math.max(0, runtimeDeadlineAt - this.clock.now()) : null);
    let deadlineTimerId = null;
    const hardDeadlinePromise = new Promise((resolve) => {
      if (hardDeadlineMs === null) return;
      deadlineTimerId = this.clock.setTimeout(() => resolve({ hardDeadline: true }), Math.max(1, hardDeadlineMs));
    });
    let detachAbort = null;
    const abortPromise = new Promise((resolve) => {
      const signal = attempt.controller.signal;
      if (signal.aborted) {
        resolve({ aborted: true });
        return;
      }
      const onAbort = () => resolve({ aborted: true });
      signal.addEventListener("abort", onAbort, { once: true });
      detachAbort = () => signal.removeEventListener("abort", onAbort);
    });
    const operation = this.performAttempt(attempt, args).then(
      (value) => ({ value }),
      (error) => ({ error }),
    );
    try {
      const raced = await Promise.race([operation, hardDeadlinePromise, abortPromise]);
      if (raced.hardDeadline) {
        await this.stopAttempt(attempt, "timeout");
        return {
          outcome: this.stoppedOutcome(attempt, "timeout"),
          modeUsed: attemptedMode,
          actualMode: attemptedMode,
          expectedMode: attempt.expectedMode,
          modeFallbackReason: null,
        };
      }
      if (raced.aborted) {
        await this.stopAttempt(attempt, "aborted");
        // abort 可能先于权限预设 / 交互面裁剪失败被 race 命中；把明确的 fail-closed 原因原样抛出。
        if (attempt.permissionError || attempt.readonlyError || attempt.nodeSurfaceError) {
          throw this.annotateErrorMode(attempt.permissionError || attempt.readonlyError || attempt.nodeSurfaceError, {
            expectedMode: attempt.expectedMode,
            actualMode: attemptedMode,
          });
        }
        return {
          outcome: this.stoppedOutcome(attempt, "aborted"),
          modeUsed: attemptedMode,
          actualMode: attemptedMode,
          expectedMode: attempt.expectedMode,
          modeFallbackReason: null,
        };
      }
      if (Object.prototype.hasOwnProperty.call(raced, "error")) {
        // 超时/异常也必须留下“实际尝试的执行体”，否则 engine 只能看到 null 并保留旧 sessionMode。
        this.annotateErrorMode(raced.error, { expectedMode: attempt.expectedMode, actualMode: attemptedMode });
        // 只读闸门/预设失败会先 stopAttempt（abort signal），不能因此把明确的
        // RunnerError 变成“cancelled”吞掉 fail-closed 证据；先原样抛出。
        if (raced.error instanceof RunnerError && raced.error.code !== "aborted") {
          await this.stopAttempt(attempt, "error");
          throw raced.error;
        }
        if (attempt.controller.signal.aborted) {
          await this.stopAttempt(attempt, "aborted");
          return {
            outcome: this.stoppedOutcome(attempt, "aborted"),
            modeUsed: attemptedMode,
            actualMode: attemptedMode,
            expectedMode: attempt.expectedMode,
            modeFallbackReason: null,
          };
        }
        await this.stopAttempt(attempt, "error");
        throw raced.error;
      }
      return raced.value;
    } finally {
      idleTimer?.clear();
      if (deadlineTimerId !== null) this.clock.clearTimeout(deadlineTimerId);
      if (detachAbort) detachAbort();
    }
  }

  /** 抛出的错误也带上 mode 维度：engine 暂不落账，但调用方/日志能区分“哪个分支失败”。 */
  annotateErrorMode(error, { expectedMode, actualMode }) {
    if (!error || typeof error !== "object") return error;
    try {
      if (error.expectedMode === undefined) error.expectedMode = expectedMode;
      if (error.actualMode === undefined) error.actualMode = actualMode;
    } catch {
      // 冻结错误对象只读；不影响抛出。
    }
    return error;
  }

  resolveActualModel(outcome, attempt, node) {
    const observed = outcome.actualModel || null;
    const selected = attempt.selectedModel || null;
    let provider = null;
    let model = null;
    let source = "unavailable";
    if (typeof observed?.provider === "string" && typeof observed?.model === "string") {
      provider = observed.provider;
      model = observed.model;
      source = "session_assistant_message";
    } else if (typeof selected?.provider === "string" && typeof selected?.model === "string") {
      provider = selected.provider;
      model = selected.model;
      source = "session_select_model_receipt";
    } else if (typeof node?.model?.provider === "string" && typeof node?.model?.model === "string") {
      provider = node.model.provider;
      model = node.model.model;
      source = "requested_selection";
    }
    if (!provider || !model) {
      return {
        actualModel: null,
        actualModelEvidence: { source: "unavailable", reason: "no_model_receipt" },
      };
    }
    return {
      actualModel: { provider, model, family: null },
      actualModelEvidence: {
        source,
        family: null,
        reason: "host_llm_metadata_has_no_family",
      },
    };
  }

  buildArtifactManifest(envelope, { node, checkArtifactPath }) {
    if (!envelope) return null;
    const checker = checkArtifactPath || this.checkArtifactPath;
    const artifacts = [];
    const rejected = [];
    for (const artifact of envelope.artifacts || []) {
      if (typeof checker !== "function") {
        artifacts.push({ ...artifact, checked: false });
        continue;
      }
      try {
        const result = checker({
          workspaceId: artifact.workspaceId,
          path: artifact.path,
          writeScopes: node?.writeScope || node?.writeScopes || [],
        });
        if (result?.ok) {
          artifacts.push({
            ...artifact,
            path: result.normalized || artifact.path,
            absolute: result.absolute || null,
            matchedScope: result.matchedScope ?? null,
            checked: true,
          });
        } else {
          rejected.push({
            artifactId: artifact.artifactId,
            path: artifact.path,
            reason: result?.reason || "artifact_rejected",
            message: result?.message || "",
          });
        }
      } catch (error) {
        rejected.push({
          artifactId: artifact.artifactId,
          path: artifact.path,
          reason: "artifact_check_failed",
          message: shortError(error),
        });
      }
    }
    return { checked: typeof checker === "function", artifacts, rejected };
  }

  /**
   * strictEnvelope 的有限同会话修复：只在完成回合、同一实际 attempt 内修正结果“表示”。
   * 不重跑业务、不重新 selectModel、不调用工具；最多两轮，token 取会话累计快照（替换不累加）。
   */
  async maybeRepairEnvelope({ campaign, node, attempt, executed, startedAt }) {
    const initialOutcome = executed?.outcome;
    if (!initialOutcome || initialOutcome.status !== "completed") return null;
    if (executed?.modeUsed !== "session" || !attempt?.sessionId) return null;
    const strictEnvelope = this.config?.strictEnvelope === true;
    // 修复回复只追加在原业务正文之后：原文本始终保留，最终 textBlob 以拼接正文为准。
    const initialText = typeof initialOutcome.text === "string" && initialOutcome.text
      ? initialOutcome.text
      : (typeof initialOutcome.allText === "string" ? initialOutcome.allText : "");
    const initialAllText = typeof initialOutcome.allText === "string" && initialOutcome.allText
      ? initialOutcome.allText
      : initialText;
    const inspect = (outcome, parseText = outcome.allText || outcome.text || "") => {
      const hostText = outcome.text || outcome.allText || "";
      const model = this.resolveActualModel(outcome, attempt, node);
      const endedAt = Math.max(this.clock.now(), startedAt);
      const parsed = parseEnvelope(parseText, campaign, node, {
        actualModel: model.actualModel,
        sessionId: attempt.sessionId,
        text: hostText,
        startedAt: isoFromClock(startedAt),
        endedAt: isoFromClock(endedAt),
      });
      const errors = (Array.isArray(parsed.errors) ? parsed.errors : []).map((item) => ({
        code: String(item?.code || "invalid_envelope").slice(0, 80),
        field: String(item?.field || "envelope").slice(0, 80),
        message: String(item?.message || item || "invalid envelope").slice(0, 400),
      }));
      if (!parsed.envelope && errors.length === 0) {
        if (!strictEnvelope) return { ok: true, parsed, errors };
        errors.push({
          code: "missing_envelope",
          field: "envelope",
          message: "strictEnvelope：结果缺少可解析的 ResultEnvelope；请只输出一个修正后的 ResultEnvelope JSON",
        });
      }
      return { ok: Boolean(parsed.envelope) && errors.length === 0, parsed, errors };
    };
    const initial = inspect(initialOutcome);
    if (initial.ok) return null;
    const repair = {
      version: 1,
      requested: true,
      maxAttempts: 2,
      attempts: 0,
      status: "pending",
      reason: null,
      initialErrors: initial.errors.slice(0, 12),
      errors: initial.errors.slice(0, 12),
      modelSelectCalled: false,
      rounds: [],
    };
    let outcome = { ...initialOutcome, text: initialText, allText: initialAllText };
    let current = initial;
    const sessionController = this.ctx.get("sessionController");
    if (!sessionController || typeof sessionController.prompt !== "function" || !attempt.sessionId) {
      repair.status = "unavailable";
      repair.reason = "session_controller_unavailable";
      outcome.envelopeRepair = repair;
      return { outcome, repair };
    }
    // runAttempt 已在其收口时清掉首轮计时；修复等待属于同一 attempt 的继续，必须接着按阈值催办。
    const repairIdleTimer = this.startIdleReminderTimer(attempt, campaign, node, this.resolveTimeout(campaign, node));
    try {
    const signal = attempt.controller.signal;
    for (let round = 1; round <= 2; round += 1) {
      if (signal.aborted) {
        repair.status = "aborted";
        repair.reason = "attempt_aborted";
        break;
      }
      const errorLines = current.errors.slice(0, 12)
        .map((item) => `- ${item.field}: ${item.message}`).join("\n");
      const repairPrompt = [
        "上一条结果没有通过 ResultEnvelope 校验。请只修正结果表示，不要重做任务或改变已完成的业务事实。",
        `校验错误：\n${errorLines}`,
        "要求：",
        "1. 只输出一个修正后的 ResultEnvelope JSON；不要解释、不要 Markdown 代码围栏、不要输出多个候选 JSON。",
        "2. 不要调用任何工具，不要重新执行任务、修改文件或重跑命令；只根据刚才同一份已完成结果修正字段。",
        "3. 保留原有 status/summary/evidence 等业务结果，不得伪造宿主事实。候选里的 actualModel/sessionId/startedAt/endedAt/textBlob 等宿主可补字段不确定时可以省略，由宿主按同一 attempt 补齐；若上一轮 textBlob 校验不一致，请直接省略 textBlob。",
        "4. 宿主会保留原业务正文，并在其后追加本轮修复回复；textBlob 按拼接后的完整正文校验，不确定时请直接省略 textBlob，由宿主按最终正文补齐。",
        `5. 这是第 ${round}/2 次修正${round === 2 ? "，也是最后一次" : ""}。`,
      ].join("\n");
      const roundRecord = {
        round,
        errorsBefore: current.errors.slice(0, 12),
      };
      const roundStart = this.clock.now();
      const repairBaseline = this.tracker.mark(attempt.sessionId);
      const operation = (async () => {
        await sessionController.prompt({
          sessionId: attempt.sessionId,
          requestId: randomUUID(),
          content: [{ type: "text", text: repairPrompt }],
          mode: "queue",
        }, signal);
        if (signal.aborted) return { aborted: true };
        const awaited = await this.tracker.waitTurn(
          attempt.sessionId,
          repairBaseline,
          { signal },
        );
        return { waited: awaited };
      })();
      // 阈值只催办，不打断修复等待；真正的中止仍由 attempt 的 signal 驱动。
      let detachRepairAbort = null;
      const repairAbort = new Promise((resolve) => {
        if (signal.aborted) {
          resolve({ aborted: true });
          return;
        }
        const onAbort = () => resolve({ aborted: true });
        signal.addEventListener("abort", onAbort, { once: true });
        detachRepairAbort = () => signal.removeEventListener("abort", onAbort);
      });
      let raced;
      try {
        raced = await Promise.race([
          operation.then((value) => ({ value }), (error) => ({ error })),
          repairAbort,
        ]);
      } finally {
        detachRepairAbort?.();
      }
      repair.attempts = round;
      if (raced.error) {
        roundRecord.outcome = "prompt_error";
        roundRecord.error = shortError(raced.error, 240);
        repair.rounds.push(roundRecord);
        repair.status = "unavailable";
        repair.reason = "prompt_failed";
        break;
      }
      if (raced.value?.aborted || signal.aborted) {
        roundRecord.outcome = "aborted";
        repair.rounds.push(roundRecord);
        repair.status = "aborted";
        repair.reason = "prompt_aborted";
        break;
      }
      const waited = raced.value?.waited;
      if (!waited) {
        roundRecord.outcome = "unavailable";
        repair.rounds.push(roundRecord);
        repair.status = "unavailable";
        repair.reason = "missing_turn_snapshot";
        break;
      }
      // 原业务正文保留并把本轮回复追加在后；拼接只影响文本，不重新计首轮或已有修复轮的 token。
      const priorModel = outcome.actualModel || null;
      const replyText = typeof waited.text === "string" && waited.text
        ? waited.text
        : (typeof waited.allText === "string" ? waited.allText : "");
      const replyAllText = typeof waited.allText === "string" && waited.allText
        ? waited.allText
        : replyText;
      const appendReply = (original, reply) => (reply
        ? (original ? `${original}\n\n${reply}` : reply)
        : original);
      // 同会话累计 usage：用最新快照整体替换 tokens，receipts 也整体替换，避免首轮+修复轮重复计。
      outcome = {
        ...outcome,
        sessionId: attempt.sessionId,
        text: appendReply(outcome.text || "", replyText),
        allText: appendReply(outcome.allText || "", replyAllText),
        tokens: { ...(waited.usage || outcome.tokens || {}) },
        actualModel: waited.actualModel || priorModel,
        receipts: this.tracker.getReceipts(attempt.sessionId),
      };
      roundRecord.modelChanged = Boolean(priorModel && waited.actualModel
        && (priorModel.provider !== waited.actualModel.provider || priorModel.model !== waited.actualModel.model));
      roundRecord.durationMs = Math.max(0, this.clock.now() - roundStart);
      roundRecord.usageTokens = {
        input: Number(outcome.tokens?.input) || 0,
        output: Number(outcome.tokens?.output) || 0,
      };
      const endKind = waited.end?.reason?.kind || "completed";
      if (endKind !== "completed") {
        roundRecord.outcome = `turn_${endKind}`;
        roundRecord.endReason = String(waited.end?.reason?.error?.message || waited.end?.reason?.failure?.message || endKind).slice(0, 240);
        repair.rounds.push(roundRecord);
        repair.status = endKind === "aborted" ? "aborted" : "unavailable";
        repair.reason = endKind === "aborted" ? "turn_aborted" : "turn_ended_without_completion";
        break;
      }
      // 解析本轮回复的候选 envelope，但宿主 textBlob 以原正文 + 已追加回复的拼接正文为准。
      current = inspect(outcome, replyAllText);
      roundRecord.errorsAfter = current.errors.slice(0, 12);
      if (current.ok) {
        roundRecord.outcome = "valid";
        repair.rounds.push(roundRecord);
        repair.status = "succeeded";
        repair.reason = null;
        repair.errors = [];
        repair.resolvedAtRound = round;
        break;
      }
      roundRecord.outcome = "invalid";
      repair.rounds.push(roundRecord);
      repair.errors = current.errors.slice(0, 12);
    }
    if (repair.status === "pending") {
      repair.status = "exhausted";
      repair.reason = "max_repair_attempts";
    }
    if (repair.status === "aborted" || signal.aborted) {
      // 显式 cancel 仍必须取消：runAttempt 已返回后 abort 监听不再 race，修复段自己收口会话。
      await this.stopAttempt(attempt, "aborted");
      outcome = this.stoppedOutcome(attempt, "aborted");
    }
    outcome.envelopeRepair = repair;
    return { outcome, repair };
    } finally {
      repairIdleTimer?.clear();
    }
  }

  async executeUnlocked({ campaign, node, signal, prompt, onSession, onWorkspace, checkArtifactPath }) {
    const startedAt = this.clock.now();
    // execute 已在拿槽位前拒绝非法 mode；这里保留同一判定，executeUnlocked 被直接调用时也不猜。
    const desiredMode = resolveNodeMode(node, campaign);
    if (!desiredMode.valid) {
      return this.earlyFailureResult({
        code: desiredMode.code,
        reason: desiredMode.reason,
        fixHints: desiredMode.fixHints,
        expectedMode: desiredMode.expectedMode,
        actualMode: null,
        startedAt,
      });
    }
    // W68 P1-3：lead 计划期已禁止 subagent；执行期再兜底一次（旧快照/直接 runner 调用）。
    if (node?.teamRole === "lead" && desiredMode.mode !== "session") {
      return this.earlyFailureResult({
        code: "lead_requires_session",
        reason: "受管 lead 不支持 subagent 执行体：teamRole=lead 必须用独立会话（session）",
        fixHints: ["把 policy.nodeMode 改回 session（或去掉 nodeMode），再 retry"],
        expectedMode: desiredMode.expectedMode,
        actualMode: null,
        startedAt,
      });
    }
    const finalPrompt = prompt || node.prompt || nodePrompt({ campaign, node, deps: [] });
    // W51：宿主能力归一。session 模式本应走 sessionController.create/prompt；宿主没有该服务
    // （dsh-headless 只提供 subagents）时，静默失败会让整条 campaign 在桌面能跑、在无会话宿主
    // 必然 blocked。这里显式降级到 subagent 执行体，并把降级证据写进节点结果，绝不藏着。
    // 只做服务存在性判断，不额外探测 read-only 预设（那会多一次 permissionPresets.resolve）。
    let effectiveMode = desiredMode.mode;
    let modeFallbackReason = null;
    if (desiredMode.mode === "session") {
      const sessionController = getService(this.ctx, "sessionController");
      const subagents = getService(this.ctx, "subagents");
      const resolvedMode = resolveExecutionMode(
        {
          sessionController: {
            available: Boolean(sessionController),
            create: typeof sessionController?.create === "function",
            prompt: typeof sessionController?.prompt === "function",
          },
          subagents: {
            available: Boolean(subagents),
            startActivation: typeof subagents?.startActivation === "function",
          },
        },
        desiredMode,
      );
      effectiveMode = resolvedMode.mode;
      modeFallbackReason = resolvedMode.fallbackReason;
      // sessionController 不可用时 resolveExecutionMode 会降级到 subagent；受管 lead 绝不降级。
      if (node?.teamRole === "lead" && effectiveMode !== "session") {
        return this.earlyFailureResult({
          code: "lead_requires_session",
          reason: "受管 lead 不支持 subagent 执行体：teamRole=lead 必须用独立会话（session），且宿主 sessionController 不可用，拒绝降级为 subagent",
          fixHints: ["恢复宿主 sessionController 服务后 retry；受管 lead 不接受 subagent 降级"],
          expectedMode: desiredMode.expectedMode,
          actualMode: effectiveMode,
          startedAt,
        });
      }
      if (modeFallbackReason) {
        this.logger(`session->subagent fallback for ${node.id}: 宿主无 sessionController.create/prompt`);
      }
    }
    const gate = await assertReadOnlyExecutable({
      ctx: this.ctx,
      campaign,
      node,
      signal,
      mode: effectiveMode,
    });
    const attempt = this.createAttempt(signal, node);
    // 0045：工具层按真实活跃 attempt 归属任务（role report 无 taskId 时的安全默认），
    // 仅活体 attempt 可读，结束即随 attempt 删除，不进入节点/持久投影。
    attempt.campaignId = typeof campaign?.id === "string" ? campaign.id : null;
    let executed;
    try {
      executed = await this.runAttempt(attempt, {
        campaign,
        node,
        prompt: finalPrompt,
        gate,
        onSession,
        onWorkspace,
        desiredMode: { ...desiredMode, mode: effectiveMode },
      });
      // W68：正常/取消/权限失败等返回型 outcome 统一在此收口；tracker 尚未 forget，可读成员 usage。
      executed = { ...executed, outcome: this.finalizeTeamAttempt(attempt, executed.outcome) };
      // W70-3：把本 attempt 收集到的逐次模型调用收据挂到 outcome（含 failed/cancelled 返回型结果）。
      if (attempt.sessionId) {
        const hostReceipts = this.tracker.getReceipts(attempt.sessionId);
        if (hostReceipts.length) {
          executed = { ...executed, outcome: { ...executed.outcome, receipts: hostReceipts } };
        }
      }
      // strictEnvelope：在同一个实际 attempt/同一个会话里、autoRetire 前只修结果表示。
      try {
        const repaired = await this.maybeRepairEnvelope({ campaign, node, attempt, executed, startedAt });
        if (repaired?.outcome) executed = { ...executed, outcome: repaired.outcome };
      } catch (repairError) {
        this.logger(`envelope repair failed closed (${attempt.sessionId}): ${shortError(repairError, 200)}`);
      }
    } catch (error) {
      // W15：模型选择失败属于「本次节点执行失败」，不是 runner 基础设施故障。
      // 统一收敛成 status=failed 的 outcome，交给 engine.runOne 的失败/重试分支记账；
      // 其它错误保持原样上抛。
      if (error?.code === "model_select_failed") {
        const base = {
          status: "failed",
          sessionId: attempt.sessionId || null,
          text: "",
          allText: "",
          tokens: { input: 0, output: 0, cached: 0 },
          actualModel: null,
          error: error.message,
          stopReason: "model_select_failed",
          code: error.code,
          modeUsed: "session",
          expectedMode: attempt.expectedMode || desiredMode.expectedMode,
          actualMode: attempt.actualMode || "session",
          modeFallbackReason: null,
          receipts: attempt.sessionId ? this.tracker.getReceipts(attempt.sessionId) : [],
        };
        return this.finalizeTeamAttempt(attempt, base);
      }
      // W68 P1-4：异常/超时/取消等抛出路径也要在 tracker.forget 之前收口一次团队：
      // 违规 → team_governance_failed/noAutoRetry；成员+lead usage 挂到 error 上交给 engine 入账。
      // finalizeTeamAttempt 幂等（team.js 已 finalized 直接返回首次摘要），不会重复计 tokens。
      try {
        const finalized = this.finalizeTeamAttempt(attempt, {
          status: "failed",
          sessionId: attempt.sessionId || null,
          error: shortError(error),
        });
        if (finalized && finalized !== undefined && error && typeof error === "object") {
          try {
            if (finalized.team) {
              error.team = finalized.team;
              error.tokens = finalized.tokens;
              error.leadTokens = finalized.leadTokens;
              error.memberTokens = finalized.memberTokens;
            }
            if (attempt.sessionId) error.sessionId = attempt.sessionId;
            if (attempt.sessionId) error.receipts = this.tracker.getReceipts(attempt.sessionId);
            if (Array.isArray(finalized.usageReceipts) && finalized.usageReceipts.length) {
              error.usageReceipts = finalized.usageReceipts;
            }
            if (finalized.failureCode === "team_governance_failed") {
              error.failureCode = "team_governance_failed";
              error.noAutoRetry = true;
              error.teamViolationCodes = finalized.teamViolationCodes || [];
              if (!String(error.message || "").includes("team_governance_failed")) {
                error.message = error.message ? `${error.message}; team_governance_failed` : "team_governance_failed";
              }
            }
            error.team = error.team || finalized.team;
          } catch {
            // 冻结错误对象不可写：下面抛出的仍保留原始异常信息。
          }
        }
      } catch (finalizeError) {
        this.logger(`team finalize on error failed (${attempt?.sessionId || "?"}): ${shortError(finalizeError, 120)}`);
      }
      throw error;
    } finally {
      this.closeTeamForAttempt(attempt, attempt.stopReason || "runner_finalized");
      this.finishAttempt(attempt);
      // W18b-R：usage/actualModel/stopReason 已随 outcome/snapshot 拷出；会话收尾后
      // 继续保留消息文本只会让插件自己成为内存放大器。
      this.tracker.forget(attempt.sessionId);
      await this.autoRetireAttempt({ attempt, campaign, node });
    }

    const { outcome } = executed;
    const text = outcome.allText || outcome.text || "";
    const structured = parseNodeResult(text);
    const model = this.resolveActualModel(outcome, attempt, node);
    // 与 engine.envelopeGate 的 textBlob 口径一致（outcome.text 优先），避免多消息回合
    // 宿主补的 hash 与 engine 重算值不一致。
    const endedAt = Math.max(this.clock.now(), startedAt);
    const envelope = parseEnvelope(text, campaign, node, {
      actualModel: model.actualModel,
      sessionId: outcome.sessionId,
      text: outcome.text || outcome.allText || "",
      startedAt: isoFromClock(startedAt),
      endedAt: isoFromClock(endedAt),
    });
    // 多片段回合里 parseNodeResult 解不动整段文本，但 envelope 已按片段解析成功：
    // 用 envelope 兜底 structured，canary 的 pass / awaiting-human 判定不至于落空（W47）。
    const effectiveStructured = structured || envelope.envelope || null;
    const awaiting = effectiveStructured?.status === "awaiting-human" || effectiveStructured?.status === "blocked";
    let status = outcome.status;
    if (status === "completed" && effectiveStructured && effectiveStructured.status === "failed") status = "failed";
    return {
      ...outcome,
      status: awaiting && status === "completed" ? "awaiting-human" : status,
      structured: effectiveStructured,
      envelope: envelope.envelope,
      envelopeErrors: envelope.errors,
      envelopeDigest: envelope.digest,
      actualModel: model.actualModel,
      actualModelEvidence: model.actualModelEvidence,
      artifactManifest: this.buildArtifactManifest(envelope.envelope, { node, checkArtifactPath }),
      modeUsed: executed.modeUsed,
      expectedMode: executed.expectedMode ?? desiredMode.expectedMode,
      actualMode: executed.actualMode ?? null,
      modeFallbackReason: executed.modeFallbackReason || modeFallbackReason,
      // W51：宿主能力降级证据（session→subagent），engine 账本原样收录。
      executionFallback: executed.modeFallbackReason || modeFallbackReason
        ? { via: "subagent", reason: executed.modeFallbackReason || modeFallbackReason }
        : null,
      startedAt,
      durationMs: this.clock.now() - startedAt,
      ...(attempt.retirement ? { lifecycle: attempt.retirement } : {}),
    };
  }
}
