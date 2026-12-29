/**
 * server.js — 插件自有的同源 HTTP 面板通道（REST v3）。
 *
 * 不开端口：一律走 DSH webServer 的 prefix 路由 `/plugins/agent-cluster`。
 *
 * 鉴权（P0-1）：
 * - 三层事实：回环 socket + 回环 Host + Origin 同源；长期 token 只走请求头。
 * - 身份归一交给 actor.js：body 里的 by/approver/source 一律不采信；
 *   只有 panel 验证的 human 才能签 grant / 提交约束 / 导出。
 * - SSE 不认长期 token query：先 POST /api/stream-ticket 换一次性、短时 ticket。
 *
 * 投影（P1-2/P2-1）：
 * - summary：列表/卡片/seat 只需要的字段（含 openQuestions/deferred/
 *   attentionReasons/availableActions/autonomy/supervisor）。
 * - detail：完整 questions/reports/deferredUnits/grants/approvalRequests/
 *   constraints/constraintState/revisions；按需 GET，不随 start 返回。
 * - topology 与 topologySummary 分离：节点分页窗口 + 全量计数摘要。
 *
 * 兼容层：`POST /api/constrain` 保留为 `/api/constraints` 的适配器；旧顶层
 * 字段（constraints/approvals/questions/nodes/page/events/ledger）继续返回，
 * 新代码应只消费 summary/detail/topology。
 */
import { randomUUID } from "node:crypto";
import path from "node:path";
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { actorFromBody, actorFromPanel, canSignHumanGrant } from "./actor.js";
import { defaultPermission, normalizePermission } from "./contracts.js";
import { dispatchFacts } from "./dispatch-lint.js";
import { ensureSchemaV2, deriveCampaignState, nodeCurrentError, nodeLastError } from "./state-view.js";
import { economyView } from "./economy.js";
import { campaignSummary, projectTeam } from "./ledger.js";
import {
  ARCHIVE_VERSION,
  loadSupervisorArchive,
  normalizeSupervisorArchiveKey,
  saveSupervisorArchive,
} from "./supervisor-archive.js";
import { loadUiHidden, normalizeHiddenProjectId, normalizeHiddenWorkspaceKey } from "./ui-hidden.js";
import { normalizeProjectParallelismWorkspaceId } from "./project-parallelism.js";
import { buildRuntimeInfo } from "./runtime-info.js";
import { buildWorkProjection, excludeHiddenProjects } from "./work-projection.js";
import { buildWorkbenchLeanPayload, buildWorkbenchSeatPayload } from "./workbench-overview.js";
import { projectBlockedHistory, projectStateRow } from "./state-row.js";
import { readTeamReportJournal, teamReportJournalPath } from "./team-report.js";
import { peerJournalDir } from "./peer-comm.js";
import { workspaceDisplayRows, workspaceMainDirectory, workspaceMatchesCanonicalPath } from "./workspace-path.js";

const TOKEN_HEADER = "x-agent-cluster-token";

/**
 * /api/control 的失败结果也要带 engine 的投递/动作详情：deliveryFailed/delivery/
 * nodeId/attempt/reason 是调用方判断「插话到底送没送到」的唯一依据，不能丢。
 */
const CONTROL_RESULT_FIELDS = Object.freeze([
  "deliveryFailed", "delivery", "nodeId", "attempt", "reason", "revision", "action", "policy",
]);

/**
 * 面板 token 默认落 stateDir/panel-token（0600）：同一实例重启后 token 不变，
 * 避免「宿主重启 → 注入 token 变了 → 旧页面 401」；文件读不到才退回进程内随机。
 * 这是本机插件通道的本地凭据，不写仓库、不进日志；调用方仍必须过回环+同源+token。
 */
export function resolvePanelToken({ token, stateDir } = {}) {
  if (token) return String(token);
  if (!stateDir) return randomUUID();
  const file = path.join(stateDir, "panel-token");
  try {
    const existing = readFileSync(file, "utf8").trim();
    if (existing.length >= 32) return existing;
  } catch {
    /* 首次启动或不可读，下面生成 */
  }
  const next = `${randomUUID().replace(/-/g, "")}${randomUUID().replace(/-/g, "")}`;
  try {
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(file, `${next}\n`, { encoding: "utf8", mode: 0o600 });
    chmodSync(file, 0o600);
  } catch {
    /* 状态目录只读：退回进程内随机；写接口仍可用 */
  }
  return next;
}
const WRITE_MODES = Object.freeze(["readOnly", "partitioned", "shared"]);
const RISKS = Object.freeze(["r1", "r2", "r3"]);
const STAGES = Object.freeze(["S0", "S1", "S2", "S3", "S4"]);
const AUTONOMY_MODES = Object.freeze(["auto", "guided", "strict"]);
const TERMINAL_STATUSES = Object.freeze(["completed", "cancelled"]);
const ACTION_DEFS = Object.freeze({
  view: { id: "view", label: "查看", kind: "read", requiresConfirm: false },
  "view-ledger": { id: "view-ledger", label: "查看账本", kind: "read", requiresConfirm: false },
  "copy-id": { id: "copy-id", label: "复制 ID", kind: "read", requiresConfirm: false },
  "open-session": { id: "open-session", label: "回到会话", kind: "read", requiresConfirm: false },
  answer: { id: "answer", label: "回答", kind: "decision", requiresConfirm: false },
  approve: { id: "approve", label: "批准", kind: "decision", requiresConfirm: false },
  revise: { id: "revise", label: "要求调整", kind: "decision", requiresConfirm: false },
  abandon: { id: "abandon", label: "放弃", kind: "decision", requiresConfirm: false },
  pause: { id: "pause", label: "暂停", kind: "write", requiresConfirm: false },
  resume: { id: "resume", label: "恢复", kind: "write", requiresConfirm: false },
  retry: { id: "retry", label: "重试", kind: "write", requiresConfirm: false },
  "add-constraint": { id: "add-constraint", label: "补充约束", kind: "write", requiresConfirm: false },
  cancel: { id: "cancel", label: "取消", kind: "write", requiresConfirm: true },
  delete: { id: "delete", label: "删除", kind: "write", requiresConfirm: true },
});
const ACTION_ORDER = Object.freeze([
  "view", "view-ledger", "copy-id", "open-session",
  "answer", "approve", "revise", "abandon",
  "pause", "resume", "retry", "add-constraint", "cancel", "delete",
]);

/**
 * 节点硬权限（W25）：readonly/workspace/full 三档，展示用。
 * 显式值经 contracts.normalizePermission 归一；缺失时按任务阶段/写模式推断 readonly/workspace，
 * full 永不推断——未知一律 fail-closed 到只读。
 */
function campaignPermissionOf(campaign) {
  const explicit = normalizePermission(campaign?.permission)
    ?? normalizePermission(campaign?.requestSnapshot?.permission);
  if (explicit) return { permission: explicit, inferred: false };
  const stage = typeof campaign?.stage === "string" ? campaign.stage.trim().toUpperCase() : "";
  const writeMode = campaign?.taskSpec?.writeMode;
  const known = STAGES.includes(stage) && (writeMode === undefined || writeMode === null || WRITE_MODES.includes(writeMode));
  if (!known) return { permission: "readonly", inferred: true };
  return { permission: defaultPermission({ stage, writeMode }) || "readonly", inferred: true };
}

function nodePermissionOf(node) {
  // 验收/审计会话只读看证据，不写工作区；与 planner.resolveNodePermission 同口径。
  if (node?.kind === "verify" || node?.kind === "audit") return { permission: "readonly", inferred: false };
  const explicit = normalizePermission(node?.permission);
  if (explicit) return { permission: explicit, inferred: false };
  return { permission: "readonly", inferred: true };
}

function isLoopbackAddress(address) {
  if (!address) return false;
  return address === "127.0.0.1" || address === "::1" || address === "::ffff:127.0.0.1" || address.startsWith("127.");
}

function isLoopbackHost(hostHeader) {
  if (!hostHeader) return false;
  const host = String(hostHeader).trim().toLowerCase();
  const name = host.startsWith("[") ? host.slice(1, host.indexOf("]")) : host.split(":")[0];
  return name === "localhost" || name === "::1" || name === "127.0.0.1" || name.startsWith("127.");
}

function originAllowed(req) {
  const origin = req.headers.origin;
  if (!origin) return true;
  try {
    const url = new URL(origin);
    const host = String(req.headers.host || "").toLowerCase();
    if (host && url.host.toLowerCase() === host) return true;
    return isLoopbackHost(url.host) && isLoopbackHost(req.headers.host);
  } catch {
    return false;
  }
}

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** 契约化 HTTP 错误：status 决定响应码，code 是稳定机读码。 */
class HttpError extends Error {
  constructor(status, code, message, details) {
    super(message || code || "request failed");
    this.name = "HttpError";
    this.status = status;
    this.code = code;
    if (details !== undefined) this.details = details;
  }
}

function httpError(status, code, message, details) {
  return new HttpError(status, code, message, details);
}

/** /api/answer 只做字段合并：顶层 effect/optionId 与 choice 同名冲突直接 422，不静默覆盖。 */
function answerChoiceFromBody(body = {}) {
  const source = isPlainObject(body) ? body : {};
  const rawChoice = isPlainObject(source.choice) ? source.choice : null;
  const rawAnswer = typeof source.answer === "string"
    ? source.answer
    : typeof source.choice === "string" ? source.choice : "";
  let choice = rawChoice || rawAnswer;
  if (source.effect !== undefined && source.effect !== null) {
    const effect = String(source.effect);
    if (rawChoice && rawChoice.effect !== undefined && rawChoice.effect !== null
      && String(rawChoice.effect) !== effect) {
      throw httpError(422, "answer_conflict", "顶层 effect 与 choice.effect 不一致");
    }
    choice = { ...(rawChoice || {}), effect };
  }
  if (source.optionId !== undefined && source.optionId !== null) {
    const id = String(source.optionId);
    const existing = [rawChoice?.id, rawChoice?.optionId].filter((value) => value !== undefined && value !== null);
    if (existing.some((value) => String(value) !== id)) {
      throw httpError(422, "answer_conflict", "顶层 optionId 与 choice 的选择器不一致");
    }
    choice = { ...(choice && typeof choice === "object" ? choice : {}), id };
  }
  const recordedAnswer = rawAnswer
    || (rawChoice && rawChoice.answer !== undefined && rawChoice.answer !== null ? String(rawChoice.answer) : "");
  return { choice, answer: recordedAnswer || null };
}

function asArray(value) {
  return Array.isArray(value) ? value : [];
}

// ---------------------------------------------------------------- W70 投影辅助 ----
// 只投影可审计摘要：错误消息截断、历史条目只留白名单字段，不搬运原始 evidence/路径/payload。

function clipText(value, max = 500) {
  if (value === undefined || value === null || value === "") return null;
  return String(value).slice(0, max);
}

function projectLastError(value) {
  if (value === undefined || value === null || value === "") return null;
  if (typeof value === "string") return { message: clipText(value, 500) };
  if (isPlainObject(value)) {
    const message = clipText(value.message ?? value.error ?? value.reason, 500);
    if (!message) return null;
    return {
      message,
      attemptId: clipText(value.attemptId, 120),
      at: clipText(value.at, 60),
      reason: clipText(value.reason, 120),
    };
  }
  return { message: clipText(value, 500) };
}

function projectRetryHistory(node) {
  const raw = Array.isArray(node?.retryHistory) ? node.retryHistory.slice(-20) : [];
  return raw.filter((entry) => isPlainObject(entry)).map((entry) => {
    const last = isPlainObject(entry.lastError) ? entry.lastError : null;
    const message = clipText(
      entry.error ?? entry.previousError ?? entry.message ?? last?.message ?? last?.error,
      500,
    );
    return {
      attemptId: clipText(entry.attemptId || last?.attemptId, 120),
      at: clipText(entry.at || last?.at, 60),
      reason: clipText(entry.reason || last?.reason, 120),
      message,
    };
  });
}

function nodeVerdictOf(node, campaign, derivedNode) {
  const acc = derivedNode ? derivedNode.acceptance : null;
  if (typeof acc === "string") {
    const map = {
      accepted: "passed", passed: "passed", rejected: "rejected", failed: "rejected",
      submitted: "pending", running: "pending", pending: "not_run", none: "not_run",
    };
    if (map[acc]) return map[acc];
  }
  if (isPlainObject(acc)) {
    const raw = String(acc.verdict || acc.status || acc.result || "").toLowerCase().replace(/-/g, "_");
    if (raw) return raw;
  }
  // unit 节点兼容：按 campaign.units 对应条目派生（completed ≠ accepted）。
  if (campaign && node && node.kind === "unit") {
    const unitId = node.unitId || node.id;
    const unit = asArray(campaign.units).find((item) => item && item.id === unitId);
    if (unit) {
      if (unit.status === "accepted") return "passed";
      if (unit.status === "rejected" || unit.status === "failed") return "rejected";
      if (unit.status === "submitted") return "pending";
    }
  }
  if (isPlainObject(node?.verification)) {
    if (node.verification.pass === true) return "passed";
    if (node.verification.pass === false) return "rejected";
    if (Array.isArray(node.verification.reasons) && node.verification.reasons.length) return "rejected";
  }
  if (isPlainObject(node?.audit)) {
    if (node.audit.pass === true) return "passed";
    if (node.audit.pass === false) return "rejected";
  }
  return "not_run";
}

function nodeDerivedAcceptanceOf(node, campaign, derivedNode) {
  if (derivedNode && derivedNode.acceptance !== undefined && derivedNode.acceptance !== null) return derivedNode.acceptance;
  if (campaign && node && node.kind === "unit") {
    const unitId = node.unitId || node.id;
    const unit = asArray(campaign.units).find((item) => item && item.id === unitId);
    if (unit) return { id: unit.id ?? unitId, status: unit.status ?? null, accepted: unit.status === "accepted" };
  }
  return null;
}

// ---------------------------------------------------------------------------
// 列表读路径：scope（近期/历史）、监工分组、账本尾部
//
// 口径（contracts/state-files.md §4.2）：
// - 终态 = completed|cancelled（不可逆）；blocked 属**非终态**。
// - recent：非终态，且（status ∈ running/listening/awaiting-human/planned/planning
//   或 updatedAt 在 24h 内）。
// - history：终态，或超过 24h，或时间不可解析（fail-closed 到历史）。
// 两者互斥且并集为全部 campaign。
// ---------------------------------------------------------------------------
const STATE_SCOPES = Object.freeze(["recent", "history", "all"]);
const DEFAULT_STATE_SCOPE = "recent";
const RECENT_WINDOW_MS = 24 * 60 * 60 * 1000;
/** 无论多久没更新都算「近期」的活状态（人正在等/机器正在跑）。 */
const RECENT_ALWAYS_STATUSES = Object.freeze(["running", "listening", "awaiting-human", "planned", "planning"]);
export const UNBOUND_SUPERVISOR_KEY = "__unbound__";
export const LEDGER_TAIL_LIMIT = 100;

/** ISO 时间 → 毫秒；非法/缺失返回 null（不猜「现在」）。 */
function timestampMsOf(value) {
  if (typeof value !== "string" || value.trim() === "") return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

/**
 * campaign 的监工分组键，与 web/panel.js 的 supervisorKey 同口径：
 * sessionId 优先（`s:<sessionId>`），否则 agent（`a:<agent>`），都没有 → `__unbound__`。
 */
export function supervisorKeyOf(campaign) {
  const supervisor = campaign?.supervisor;
  if (!isPlainObject(supervisor)) return UNBOUND_SUPERVISOR_KEY;
  const sessionId = typeof supervisor.sessionId === "string" ? supervisor.sessionId.trim() : "";
  if (sessionId) return `s:${sessionId}`;
  const agent = typeof supervisor.agent === "string" && supervisor.agent.trim()
    ? supervisor.agent.trim()
    : (typeof supervisor.name === "string" ? supervisor.name.trim() : "");
  return agent ? `a:${agent}` : UNBOUND_SUPERVISOR_KEY;
}

/** 终态判定：只有 completed/cancelled 不可逆。 */
export function isTerminalStatus(status) {
  return TERMINAL_STATUSES.includes(String(status || ""));
}

/** scope 判定（单一事实来源）：返回 "recent" 或 "history"。 */
export function campaignScopeOf(campaign, { now = Date.now(), windowMs = RECENT_WINDOW_MS } = {}) {
  const status = String(campaign?.status || "");
  if (isTerminalStatus(status)) return "history";
  const updatedMs = timestampMsOf(campaign?.updatedAt) ?? timestampMsOf(campaign?.createdAt);
  const fresh = updatedMs !== null && Number.isFinite(now) && (now - updatedMs) <= windowMs;
  if (RECENT_ALWAYS_STATUSES.includes(status)) return "recent";
  return fresh ? "recent" : "history";
}

/** 全量 campaign 的 recent/history 计数（scope 过滤器不在其中生效）。 */
export function scopeCountsOf(campaigns, { now = Date.now(), windowMs = RECENT_WINDOW_MS } = {}) {
  const counts = { recent: 0, history: 0 };
  for (const campaign of asArray(campaigns)) {
    if (!campaign || typeof campaign !== "object") continue;
    counts[campaignScopeOf(campaign, { now, windowMs })] += 1;
  }
  return counts;
}

/** 短 session：DSH 会话 ID 都带 `session-` 前缀，取末 8 位才可区分（与面板一致）。 */
function shortSessionOf(sessionId) {
  const text = typeof sessionId === "string" ? sessionId.trim() : "";
  if (!text) return null;
  return text.length <= 8 ? text : text.slice(-8);
}

/**
 * 监工分组视图：每个 key 带 agent/短 session + recent/history/total 计数；
 * 未绑定固定成一组（`__unbound__`），永远排在最后。
 */
export function supervisorsView(campaigns, { now = Date.now(), windowMs = RECENT_WINDOW_MS } = {}) {
  const groups = new Map();
  for (const campaign of asArray(campaigns)) {
    if (!campaign || typeof campaign !== "object") continue;
    const key = supervisorKeyOf(campaign);
    const scope = campaignScopeOf(campaign, { now, windowMs });
    let group = groups.get(key);
    if (!group) {
      const supervisor = isPlainObject(campaign.supervisor) ? campaign.supervisor : null;
      const sessionId = typeof supervisor?.sessionId === "string" && supervisor.sessionId.trim()
        ? supervisor.sessionId.trim()
        : null;
      const agent = typeof supervisor?.agent === "string" && supervisor.agent.trim()
        ? supervisor.agent.trim()
        : (typeof supervisor?.name === "string" && supervisor.name.trim() ? supervisor.name.trim() : null);
      group = {
        key,
        supervisor: key === UNBOUND_SUPERVISOR_KEY ? null : { sessionId, agent },
        sessionId,
        agent,
        shortSession: shortSessionOf(sessionId) || agent || null,
        unbound: key === UNBOUND_SUPERVISOR_KEY,
        total: 0,
        recent: 0,
        history: 0,
      };
      groups.set(key, group);
    }
    if (!group.agent) {
      const agent = typeof campaign?.supervisor?.agent === "string" ? campaign.supervisor.agent.trim() : "";
      if (agent) group.agent = agent;
    }
    group.total += 1;
    group[scope] += 1;
  }
  return [...groups.values()].sort((a, b) => {
    if (a.unbound !== b.unbound) return a.unbound ? 1 : -1;
    if (b.total !== a.total) return b.total - a.total;
    return String(a.key).localeCompare(String(b.key));
  });
}

/**
 * 账本尾部投影：最近 `limit` 条（默认/上限 100），payload 原样返回（不截成只有 kind）。
 */
export function ledgerView(entries, { limit = LEDGER_TAIL_LIMIT } = {}) {
  const rows = asArray(entries);
  const numeric = Number(limit);
  const size = Number.isFinite(numeric) && numeric >= 1
    ? Math.min(LEDGER_TAIL_LIMIT, Math.trunc(numeric))
    : LEDGER_TAIL_LIMIT;
  return rows.slice(-size).map((entry) => ({
    seq: entry?.seq ?? null,
    kind: entry?.kind ?? null,
    at: entry?.at ?? null,
    hash: entry?.hash ?? null,
    campaignId: entry?.campaignId ?? null,
    payload: isPlainObject(entry?.payload) ? entry.payload : (entry?.payload ?? null),
  }));
}

/** scope 参数归一：缺省 recent；未知值 fail-closed 400（不静默当 recent）。 */
function normalizeStateScope(raw) {
  const text = raw === null || raw === undefined ? "" : String(raw).trim().toLowerCase();
  if (!text) return DEFAULT_STATE_SCOPE;
  if (!STATE_SCOPES.includes(text)) {
    throw httpError(400, "invalid_scope", `scope 只支持 ${STATE_SCOPES.join("|")}（缺省 ${DEFAULT_STATE_SCOPE}）`);
  }
  return text;
}

/**
 * supervisor 参数归一：缺省/all → 不过滤；unbound → 未绑定组；
 * 支持 `s:<sessionId>`/`a:<agent>` 组键与裸 sessionId。
 */
function normalizeSupervisorFilter(raw) {
  const text = raw === null || raw === undefined ? "" : String(raw).trim();
  if (!text || text === "all") return null;
  if (text === "unbound" || text === UNBOUND_SUPERVISOR_KEY) return UNBOUND_SUPERVISOR_KEY;
  if (text.startsWith("s:") || text.startsWith("a:")) return text;
  return `s:${text}`;
}

function workbenchNotFound(status, code, error) {
  return { status, payload: { ok: false, code, error } };
}

/**
 * W65B：state.decisionDesk 的保守包装。引擎的 getDecisionDesk 本身 never-throw；
 * 这里再兜一层，旧引擎/测试桩没有该方法时返回 null，绝不让 /api/state 失败。
 */
function decisionDeskView(engine, options) {
  try {
    if (!engine || typeof engine.getDecisionDesk !== "function") return null;
    const desk = engine.getDecisionDesk(options);
    return desk && typeof desk === "object" ? desk : null;
  } catch {
    return null;
  }
}

/** 账本 limit 归一：缺省/非法 → 100，夹在 1..100。 */
function normalizeLedgerLimit(raw) {
  const numeric = Number(raw);
  if (!Number.isFinite(numeric) || numeric < 1) return LEDGER_TAIL_LIMIT;
  return Math.min(LEDGER_TAIL_LIMIT, Math.trunc(numeric));
}

/** 约束投影：新 schema 原样透传，旧字符串/旧 {text} 也给出稳定只读视图。 */
function constraintView(constraint) {
  if (constraint === null || constraint === undefined) return null;
  if (typeof constraint === "string") {
    return {
      id: null, key: null, text: constraint, enforcement: [], validation: null, rule: null,
      blocking: true, scope: { type: "campaign", ids: [] }, timing: null, source: null,
      status: "active", supersedes: null, createdAt: null, note: "", legacy: true,
    };
  }
  if (!isPlainObject(constraint)) return null;
  return {
    id: constraint.id ?? null,
    key: constraint.key ?? null,
    text: String(constraint.text ?? constraint.body ?? ""),
    enforcement: asArray(constraint.enforcement),
    validation: constraint.validation ?? null,
    rule: constraint.rule ?? null,
    blocking: constraint.blocking !== false,
    scope: constraint.scope ?? { type: "campaign", ids: [] },
    timing: constraint.timing ?? null,
    source: constraint.source ?? null,
    status: constraint.status || "active",
    supersedes: constraint.supersedes ?? null,
    createdAt: constraint.createdAt ?? constraint.at ?? null,
    note: constraint.note == null ? "" : String(constraint.note),
    legacy: constraint.id === null || constraint.id === undefined,
  };
}

/** plan/execution/constraint revision 可能是裸字符串，也可能是 {revision,hash,parts}。 */
function revisionValue(value) {
  if (typeof value === "string" && value.trim()) return { revision: value.trim(), hash: null, parts: null };
  if (isPlainObject(value)) {
    const revision = value.revision ?? value.executionRevision ?? value.constraintRevision ?? value.planRevision ?? null;
    if (revision === null && !value.hash && !value.parts) return null;
    return {
      revision: revision === null ? null : String(revision),
      hash: value.hash ?? null,
      parts: isPlainObject(value.parts) ? value.parts : null,
    };
  }
  return null;
}

export class PanelServer {
  constructor({ ctx, engine, config = {}, logger = () => {}, runtimeInfo = null, nativeSubagents = null }) {
    this.ctx = ctx;
    // W71：只读运行时自检（/api/state.runtime）；缺省按 config 现构，测试桩/旧调用不需改签名。
    this.runtimeInfo = runtimeInfo;
    // W72：原生子代理内存树（只读投影 + 同源管理动作）；旧调用缺省为 null → 面板显示「未知」。
    this.nativeSubagents = nativeSubagents;
    this.engine = engine;
    this.config = config;
    this.logger = logger;
    this.path = config.routePath || "/plugins/agent-cluster";
    this.token = resolvePanelToken({ token: config.token, stateDir: config.stateDir });
    this.origin = null;
    this.now = typeof config.now === "function" ? config.now : () => Date.now();
    this.streamTicketTtlMs = Number.isFinite(Number(config.streamTicketTtlMs))
      ? Math.max(0, Number(config.streamTicketTtlMs))
      : 60_000;
    /** ticket -> {campaignId, issuedAt, expiresAt, used}；只存内存，不写日志/磁盘。 */
    this.streamTickets = new Map();
    /**
     * 监工归档表：只存「人类把哪个监工收起来了」，不删 campaign/账本；
     * 落盘 <stateDir>/supervisor-archive.json，读失败按空表降级（写路径会自愈）。
     */
    this.archive = loadSupervisorArchive(this.config.stateDir);
    /**
     * W59：面板「删除事业群」的持久隐藏表（ui-hidden.json），与 project-owners.json 同目录；
     * 只影响面板主列表显示，与 DSH 工作区注册无关。读失败按空表降级并标 corrupt。
     */
    this.uiHidden = loadUiHidden(this.uiHiddenDir());
  }

  /** ui-hidden.json 所在目录：跟引擎的 project-owners.json 同源（旧测试可用 config.stateDir 兜底）。 */
  uiHiddenDir() {
    try {
      if (this.engine && typeof this.engine.uiHiddenDir === "function") {
        const dir = this.engine.uiHiddenDir();
        if (dir) return dir;
      }
    } catch {
      /* 引擎未就绪时退回 config.stateDir */
    }
    return this.config?.stateDir || null;
  }

  reloadUiHidden() {
    this.uiHidden = loadUiHidden(this.uiHiddenDir());
    return this.uiHidden;
  }

  injectionRows() {
    return [
      { kind: "global", name: "AGENT_CLUSTER_API", value: this.path },
      { kind: "global", name: "AGENT_CLUSTER_TOKEN", value: this.token },
    ];
  }

  /** 长期 token：请求头优先；query 只保留给旧 REST 客户端（SSE 不再接受）。 */
  tokenFromRequest(req, { allowQuery = true } = {}) {
    const header = req.headers?.[TOKEN_HEADER];
    if (header) return String(header);
    if (!allowQuery) return null;
    try {
      return new URL(req.url || "/", "http://localhost").searchParams.get("token");
    } catch {
      return null;
    }
  }

  loopbackRequest(req) {
    const socketAddress = req.socket?.remoteAddress;
    return isLoopbackAddress(socketAddress) && isLoopbackHost(req.headers.host) && originAllowed(req);
  }

  /** DSH 连接层兜底：只有回环 + 同源 + Host 都成立时才询问。 */
  connectionAuthorized(req) {
    const connection = this.ctx?.get?.("connection");
    if (!connection || typeof connection.requestRejection !== "function") return false;
    try {
      return connection.requestRejection(req) === undefined;
    } catch {
      return false;
    }
  }

  authorized(req) {
    if (!this.loopbackRequest(req)) return false;
    const token = this.tokenFromRequest(req);
    if (token && String(token) === this.token) return true;
    return this.connectionAuthorized(req);
  }

  /** SSE 专用：只认请求头 token（或连接层兜底），拒绝长期 token 放 query。 */
  authorizedForStream(req) {
    if (!this.loopbackRequest(req)) return false;
    const header = req.headers?.[TOKEN_HEADER];
    if (header && String(header) === this.token) return true;
    return this.connectionAuthorized(req);
  }

  /** 把一次请求的入口事实交给 actor.js；body 不参与身份判断。 */
  authFacts(req) {
    const token = this.tokenFromRequest(req);
    return {
      authorized: this.authorized(req),
      tokenOk: Boolean(token) && String(token) === this.token,
      sameOrigin: originAllowed(req),
      remoteAddress: req.socket?.remoteAddress,
    };
  }

  panelActor(req) {
    return actorFromPanel(this.authFacts(req));
  }

  /** 写路由统一入口：合法身份来自入口事实，body 里的自证字段被 actorFromBody 忽略。 */
  requestActor(req, body) {
    return actorFromBody(body, this.panelActor(req));
  }

  requireVerifiedHuman(actor, code = "human_grant_required") {
    if (!canSignHumanGrant(actor)) {
      throw httpError(403, code, "该操作只能由已鉴权的本地面板人类发起；agent、工具与请求体自证身份都无效");
    }
    return actor;
  }

  routeOf(req) {
    try {
      const url = new URL(req.url || "/", "http://localhost");
      if (!url.pathname.startsWith(this.path)) return { url, route: null };
      return { url, route: url.pathname.slice(this.path.length) };
    } catch {
      return { url: null, route: null };
    }
  }

  async handle(req, res) {
    try {
      const { url, route } = this.routeOf(req);
      if (req.method === "GET" && route === "/api/stream") {
        return this.handleStream(req, res, url);
      }
      // 面板 token 引导：不要求长期 token，但必须是本机回环 + 同源，且宿主
      // 连接层认可（等价于「当前浏览器已经通过 DSH 自己的鉴权」）。这样
      // 桌面宿主、dsh web、远程主机都不再依赖 index-inject 是否及时。
      if (req.method === "GET" && route === "/api/bootstrap") {
        // bootstrap 是 token 的引导入口：页面首次加载时还没有 token，不能反过来
        // 依赖 token/连接层鉴权。只认回环 + 同源 + loopback Host；token 只交给
        // 能发起同源请求的本机页面，长写仍必须带 token。
        if (!this.loopbackRequest(req)) {
          return this.send(res, 403, { ok: false, error: "forbidden" });
        }
        return this.send(res, 200, { ok: true, token: this.token, api: this.path });
      }
      if (!this.authorized(req)) return this.send(res, 403, { ok: false, error: "forbidden" });
      return await this.route(req, res);
    } catch (error) {
      const status = Number.isInteger(error?.status) && error.status >= 400 && error.status <= 599
        ? error.status
        : (error instanceof SyntaxError ? 400 : 500);
      const code = typeof error?.code === "string" && error.code
        ? error.code
        : (status === 400 ? "invalid_request" : (status === 500 ? "internal_error" : "request_failed"));
      if (status >= 500) this.logger(`panel server error: ${String(error?.stack || error).slice(0, 400)}`);
      const payload = { ok: false, code, error: String(error?.message || error) };
      if (error?.details !== undefined) payload.details = error.details;
      return this.send(res, status, payload);
    }
  }

  pathWithoutApi() {
    return `${this.path}/`;
  }

  async route(req, res) {
    const { url, route } = this.routeOf(req);
    if (route === null || !url) return this.send(res, 404, { ok: false, error: "not found" });

    if (req.method === "GET" && (route === "" || route === "/" || route === "/api/state")) {
      // 读路径带 scope/supervisor/limit：默认只返回近期任务，历史按需拉。
      return this.send(res, 200, await this.state(url.searchParams));
    }
    // 工作台首屏瘦身只读端点：只读、同源鉴权，与 /api/state 同源构建但只下发摘要；
    // 旧 /api/state 字段契约不变。完整项目详情走 /api/workbench/project。
    if (req.method === "GET" && route === "/api/workbench") {
      return this.send(res, 200, await this.workbenchLeanPayload());
    }
    if (req.method === "GET" && route === "/api/workbench/seat") {
      return this.send(res, 200, await this.workbenchSeatPayload());
    }
    if (req.method === "GET" && route === "/api/workbench/project") {
      const result = await this.workbenchProjectPayload(url.searchParams);
      return this.send(res, result.status, result.payload);
    }
    if (req.method === "GET" && route === "/api/campaign") {
      const payload = await this.campaignPayload(url.searchParams);
      return this.send(res, payload.code || (payload.ok ? 200 : 404), payload);
    }
    if (req.method === "GET" && route === "/api/models") {
      return this.send(res, 200, await this.modelsPayload());
    }
    // 0012 §6：项目负责人名册投影。同工作区唯一 primary；未登记就是 unclaimed（不猜、不自动建）。
    if (req.method === "GET" && route === "/api/projectOwners") {
      await this.refreshNativeSubagents();
      return this.send(res, 200, { ok: true, ...this.projectOwnersView() });
    }
    // W72：原生子代理管理动作（同源 POST + 已验证人类）。只操作宿主 live 树，不写 campaign/ledger/state。
    if (req.method === "POST" && (route === "/api/native-subagent/message" || route === "/api/native-subagent/interrupt")) {
      const body = await this.readJson(req);
      const actor = this.requestActor(req, body || {});
      this.requireVerifiedHuman(actor, "native_subagent_requires_human");
      const native = this.nativeSubagents;
      const method = route === "/api/native-subagent/message" ? "sendMessage" : "interrupt";
      if (!native || typeof native[method] !== "function") {
        return this.send(res, 503, { ok: false, code: "native_unavailable", error: "原生子代理观测/管理能力未启用" });
      }
      const projectOwnerSessionId = body && typeof body === "object" && !Array.isArray(body) ? body.projectOwnerSessionId : undefined;
      const targetSessionId = body && typeof body === "object" && !Array.isArray(body) ? body.targetSessionId : undefined;
      if (typeof projectOwnerSessionId !== "string" || !projectOwnerSessionId.trim() || typeof targetSessionId !== "string" || !targetSessionId.trim()) {
        throw httpError(400, "invalid_request", "projectOwnerSessionId 与 targetSessionId 必须是非空字符串");
      }
      if (method === "sendMessage") {
        if (typeof body.message !== "string") throw httpError(400, "invalid_request", "message 必须是非空字符串");
        const result = await native.sendMessage({ projectOwnerSessionId, targetSessionId, message: body.message });
        return this.send(res, 200, result);
      }
      const result = await native.interrupt({ projectOwnerSessionId, targetSessionId });
      return this.send(res, 200, result);
    }
    // W59：面板「删除/恢复事业群」——只写 ui-hidden.json 的软隐藏，不动 DSH 工作区注册/账本。
    if (req.method === "POST" && route === "/api/workspaces/hide") {
      const body = await this.readJson(req);
      const result = this.hideWorkspace(req, body || {});
      return this.sendPayload(res, result);
    }
    // 项目工作台「删除/恢复项目卡片」：只记 ui-hidden.json 的 hiddenProjects，不动业务载体。
    if (req.method === "POST" && route === "/api/projects/hide") {
      const body = await this.readJson(req);
      const result = await this.hideProjectCard(req, body || {});
      return this.sendPayload(res, result);
    }
    // 项目工作台「默认并行度限额」：按稳定 workspaceId 写 project-parallelism.json（仅人类）。
    if (req.method === "POST" && route === "/api/projects/parallelism") {
      const body = await this.readJson(req);
      const result = await this.setProjectParallelism(req, body || {});
      return this.sendPayload(res, result);
    }
    // W59：从项目负责人名册移除一个已结束条目（只改名册；活着的 primary 拒绝）。
    if (req.method === "POST" && route === "/api/projectOwners/remove") {
      const body = await this.readJson(req);
      const result = this.removeProjectOwner(req, body || {});
      return this.sendPayload(res, result);
    }
    // W85：人类签字撤销在岗项目负责人名册身份（只释放名册槽位，不动会话/任务/工作区）。
    if (req.method === "POST" && route === "/api/projectOwners/revoke") {
      const body = await this.readJson(req);
      const result = this.revokeProjectOwner(req, body || {});
      return this.sendPayload(res, result);
    }
    // ---- REST v3：约束 / revisions / 导出 / 流 ticket -----------------------
    if (req.method === "GET" && route === "/api/constraints") {
      const payload = await this.constraintsPayload(url.searchParams);
      return this.sendPayload(res, payload);
    }
    if (req.method === "POST" && route === "/api/constraints") {
      const body = await this.readJson(req);
      const result = await this.applyConstraints(req, body, { legacy: false });
      return this.sendPayload(res, result);
    }
    if (req.method === "GET" && route === "/api/revisions") {
      const id = String(url.searchParams.get("id") || "");
      if (!id) return this.send(res, 400, { ok: false, code: "id_required", error: "id required" });
      const campaign = this.engine.get(id);
      if (!campaign) return this.send(res, 404, { ok: false, code: "campaign_not_found", error: "campaign not found" });
      const constraintState = await this.constraintStateOf(id, campaign);
      return this.send(res, 200, { ok: true, id, ...this.revisionsView(campaign, constraintState, id) });
    }
    if (req.method === "POST" && route === "/api/stream-ticket") {
      const body = await this.readJson(req);
      const actor = this.requestActor(req, body || {});
      this.requireVerifiedHuman(actor, "stream_ticket_requires_human");
      const issued = this.issueStreamTicket({ campaignId: body?.campaignId ? String(body.campaignId) : null });
      return this.send(res, 200, { ok: true, ...issued });
    }
    // 监工归档：人类自己的收纳维度；只写归档表，不动 campaign / 账本 / 会话。
    if (req.method === "POST" && route === "/api/supervisors/archive") {
      const body = await this.readJson(req);
      const result = this.setSupervisorArchive(req, body || {});
      return this.sendPayload(res, result);
    }
    if (req.method === "POST" && route === "/api/export") {
      const body = await this.readJson(req);
      const result = await this.exportPayload(req, body);
      return this.sendPayload(res, result);
    }
    // ---- 兼容层：旧 /api/constrain 内部走同一约束提交 + 身份归一 ------------
    if (req.method === "POST" && route === "/api/constrain") {
      const body = await this.readJson(req);
      const result = await this.applyConstraints(req, body, { legacy: true });
      return this.sendPayload(res, result);
    }
    if (req.method === "GET" && route === "/api/manuals") {
      const manuals = (this.engine.manuals?.list() || []).map((item) => ({
        id: item.id, role: item.role, version: item.version, origin: item.origin,
        hash: item.hash, checklist: item.checklist,
      }));
      return this.send(res, 200, { ok: true, manuals, errors: this.engine.manuals?.errors || [] });
    }
    if (req.method === "GET" && route === "/api/manual") {
      const id = String(url.searchParams.get("id") || "");
      const manual = this.engine.manuals?.get(id) || null;
      if (!manual) return this.send(res, 404, { ok: false, code: "manual_not_found", error: `手册不存在：${id}` });
      return this.send(res, 200, {
        ok: true,
        manual: {
          id: manual.id, role: manual.role, version: manual.version, title: manual.title || "",
          origin: manual.origin, hash: manual.hash, checklist: manual.checklist || [], body: manual.body,
        },
      });
    }
    if (req.method === "POST" && route === "/api/manual") {
      const body = await this.readJson(req);
      const actor = this.requestActor(req, body || {});
      const action = String(body?.action || "attach");
      if (action === "save" || action === "delete") {
        this.requireVerifiedHuman(actor, "manual_write_requires_human");
        if (action === "save") {
          const result = this.engine.manuals?.save({
            id: body?.manualId || body?.manual?.id || body?.id,
            role: body?.role,
            version: body?.version,
            body: body?.body,
          }, { actor });
          if (!result) return this.send(res, 503, { ok: false, code: "manuals_unavailable", error: "manuals unavailable" });
          if (result.ok) this.engine.logger?.(`manual saved: ${result.manual?.id} v${result.manual?.version}`);
          return this.send(res, result.ok ? 200 : 422, result);
        }
        const result = this.engine.manuals?.remove(body?.manualId || body?.id, { actor, confirm: body?.confirm === true });
        if (!result) return this.send(res, 503, { ok: false, code: "manuals_unavailable", error: "manuals unavailable" });
        return this.send(res, result.ok ? 200 : (result.needsConfirm ? 409 : 422), result);
      }
      const campaignId = String(body?.campaignId || body?.id || "");
      const ids = Array.isArray(body?.ids) ? body.ids : (body?.manualId ? [String(body.manualId)] : []);
      if (!campaignId || !ids.length) {
        return this.send(res, 400, { ok: false, code: "invalid_request", error: "campaignId + ids required" });
      }
      const result = this.engine.attachManuals(campaignId, ids);
      return this.respond(res, result, 422);
    }
    // 面板「价值观」覆盖层：与手册/模型覆盖一样只写运行期共享区；读走 /api/state。
    // 写入口只接受已验证人类（同源+token 已由 handle authorize 校验）。
    if (req.method === "POST" && route === "/api/values") {
      const body = await this.readJson(req);
      const actor = this.requestActor(req, body && typeof body === "object" ? body : {});
      this.requireVerifiedHuman(actor, "values_write_requires_human");
      const action = body && typeof body === "object" && body.action !== undefined ? body.action : "save";
      let result;
      if (action === "save") {
        if (typeof this.engine.saveValues !== "function") {
          return this.send(res, 503, { ok: false, code: "values_unavailable", error: "价值观覆盖层未启用" });
        }
        const input = body && Object.prototype.hasOwnProperty.call(body, "items") ? body.items : body;
        result = this.engine.saveValues(input, { actor });
      } else if (action === "reset") {
        if (typeof this.engine.resetValues !== "function") {
          return this.send(res, 503, { ok: false, code: "values_unavailable", error: "价值观覆盖层未启用" });
        }
        result = this.engine.resetValues({ actor });
      } else {
        return this.send(res, 400, { ok: false, code: "values_action_invalid", error: "action 只能是 save 或 reset" });
      }
      if (!result || result.ok === false) {
        const payload = {
          ok: false,
          code: result?.code || "values_invalid",
          error: result?.error || "价值观保存被拒绝",
        };
        if (Array.isArray(result?.errors)) payload.errors = result.errors;
        return this.send(res, Number(result?.status) || 422, payload);
      }
      return this.send(res, 200, { ok: true, values: result.values });
    }
    // 面板「常驻红线」覆盖层：只在 values 页编辑，读走 /api/state。
    // 写入口只接受已验证人类（同源+token 已由 handle authorize 校验）。
    if (req.method === "POST" && route === "/api/standing-rules") {
      const body = await this.readJson(req);
      const actor = this.requestActor(req, body && typeof body === "object" ? body : {});
      this.requireVerifiedHuman(actor, "standing_rules_write_requires_human");
      const action = body && typeof body === "object" && body.action !== undefined ? body.action : "save";
      let result;
      if (action === "save") {
        if (typeof this.engine.saveStandingRules !== "function") {
          return this.send(res, 503, { ok: false, code: "standing_rules_unavailable", error: "常驻红线覆盖层未启用" });
        }
        const input = body && Object.prototype.hasOwnProperty.call(body, "items") ? body.items : body;
        result = this.engine.saveStandingRules(input, { actor });
      } else if (action === "reset") {
        if (typeof this.engine.resetStandingRules !== "function") {
          return this.send(res, 503, { ok: false, code: "standing_rules_unavailable", error: "常驻红线覆盖层未启用" });
        }
        result = this.engine.resetStandingRules({ actor });
      } else {
        return this.send(res, 400, { ok: false, code: "standing_rules_action_invalid", error: "action 只能是 save 或 reset" });
      }
      if (!result || result.ok === false) {
        const payload = {
          ok: false,
          code: result?.code || "standing_rules_invalid",
          error: result?.error || "常驻红线保存被拒绝",
        };
        if (Array.isArray(result?.errors)) payload.errors = result.errors;
        return this.send(res, Number(result?.status) || 422, payload);
      }
      return this.send(res, 200, { ok: true, standingRules: result.standingRules });
    }
    if (req.method === "POST" && route === "/api/attach") {
      // W41：事后纳管。身份只来自入口事实（panelActor）；body 里的自证字段不参与鉴权。
      // 人类面板可纳管任意会话；agent 身份通过 cluster_attach 工具进入 engine，不走本路由。
      const body = await this.readJson(req);
      if (!isPlainObject(body)) throw httpError(400, "invalid_json", "invalid json body");
      const actor = this.requestActor(req, body);
      if (typeof this.engine.attachSession !== "function") {
        return this.send(res, 501, {
          ok: false,
          code: "attach_unimplemented",
          error: "engine 未提供 attachSession",
          reason: "当前插件实例的 engine 版本不支持纳管（升级插件后重试）",
          fixHints: ["升级 agent-cluster 插件到包含 attachSession 的版本", "重启插件实例后重试"],
        });
      }
      const result = await this.engine.attachSession(body, actor);
      if (!result || result.ok !== true) {
        // 失败结构沿用 spec §7：code/status/error/reason/fixHints；不写状态、不返回内部对象。
        return this.send(res, Number(result?.status) || 422, {
          ok: false,
          code: (result && typeof result.code === "string" && result.code) || "attach_failed",
          error: (result && result.error) || "纳管失败",
          reason: (result && typeof result.reason === "string") ? result.reason : null,
          fixHints: result && Array.isArray(result.fixHints) ? result.fixHints : [],
        });
      }
      const campaign = result.campaignId ? this.engine.get(result.campaignId) : null;
      const summary = campaign ? this.campaignSummaryView(campaign) : null;
      return this.send(res, 200, {
        ok: true,
        campaignId: result.campaignId ?? null,
        nodeId: result.nodeId ?? null,
        mode: result.mode ?? "attach",
        governedFrom: result.governedFrom ?? null,
        evidenceGrade: result.evidenceGrade ?? null,
        warnings: Array.isArray(result.warnings) ? result.warnings : [],
        // spec 0011 §3.1：campaign 为可选 campaignSummary，面板可直接消费而不必二次 GET。
        campaign: summary,
        summary,
      });
    }
    if (req.method === "POST" && (route === "/api/start" || route === "/api/campaign")) {
      const body = await this.readJson(req);
      if (!isPlainObject(body)) throw httpError(400, "invalid_json", "invalid json body");
      const actor = this.requestActor(req, body);
      this.requireVerifiedHuman(actor, "start_requires_human");
      const request = await this.normalizeStartRequest(body);
      const result = await this.engine.startCampaign(request, { source: "panel", actor });
      if (!result || result.ok !== true) {
        const errors = asArray(result?.errors);
        if (!errors.length && result?.error) errors.push(String(result.error));
        return this.send(res, Number(result?.status) || 422, {
          ok: false,
          code: result?.code || "start_failed",
          error: errors.join("；") || "创建任务失败",
          errors,
        });
      }
      const campaign = result.campaign || (result.id ? this.engine.get(result.id) : null);
      const summary = campaign ? this.campaignSummaryView(campaign) : null;
      return this.send(res, 200, { ok: true, id: summary?.id ?? result.id ?? null, summary });
    }
    // W70-2：历史出口（归档/解档/放弃并归档）只在同源 POST + requireVerifiedHuman 下开放。
    // body 只带业务参数（campaignId/id、reason、confirmed）；身份只来自 requestActor（body 自证被忽略）。
    if (req.method === "POST" && (route === "/api/campaign/archive"
      || route === "/api/campaign/unarchive" || route === "/api/campaign/abandon")) {
      const body = await this.readJson(req);
      const actor = this.requestActor(req, body || {});
      this.requireVerifiedHuman(actor, "archive_requires_human");
      const id = String(body?.campaignId || body?.id || "");
      let result;
      if (route === "/api/campaign/archive") {
        result = this.engine.archiveCampaign(id, { actor, reason: body?.reason });
      } else if (route === "/api/campaign/unarchive") {
        result = this.engine.unarchiveCampaign(id, { actor, reason: body?.reason });
      } else {
        result = this.engine.abandonCampaign(id, {
          actor,
          reason: body?.reason,
          confirmed: body?.confirmed === true,
        });
      }
      return this.respond(res, result, 422, [
        "campaignId", "archived", "unarchived", "abandoned", "archivedAt", "archivedBy",
        "unarchivedAt", "abandonedAt", "status", "reason", "note", "confirmed",
      ]);
    }
    if (req.method === "POST" && route === "/api/control") {
      const body = await this.readJson(req);
      const actor = this.requestActor(req, body || {});
      const id = String(body?.id || "");
      const action = String(body?.action || "");
      // W87：/api/control 不暴露预算调整（人类走专用同源路由 POST /api/campaign/budget/adjust；当前公开工具面不提供预算调整动作）。
      if (["budget_adjust", "adjust_budget", "budget", "budget/adjust", "extend_budget"].includes(action)) {
        return this.send(res, 403, {
          ok: false, code: "budget_adjust_requires_human",
          error: "人类预算调整走同源 POST /api/campaign/budget/adjust；当前公开工具面不提供预算调整动作；/api/control 不暴露预算调整",
        });
      }
      // W70-2：archive/abandon/unarchive 不通过 /api/control 暴露（即便带人类身份也不在此通道）。
      if (action === "archive" || action === "abandon" || action === "unarchive") {
        return this.send(res, 403, {
          ok: false,
          code: "human_only",
          error: "archive/abandon/unarchive 不在 /api/control 开放；只能由已验证人类在面板通过 /api/campaign/archive 或 /api/campaign/abandon 发起",
        });
      }
      let result;
      if (action === "pause") result = this.engine.pause(id, { actor });
      else if (action === "resume") result = this.engine.resume(id, { actor });
      else if (action === "cancel" || action === "stop") result = this.engine.cancel(id, { actor });
      else if (action === "event") result = this.engine.addEvent(id, String(body?.text || ""), { actor });
      else if (action === "steer") result = await this.engine.steerNode(id, String(body?.nodeId || ""), String(body?.text || ""), { actor });
      else if (action === "retry") {
        const nodeId = String(body?.nodeId || "");
        result = nodeId
          ? this.engine.retryNode(id, nodeId, { actor })
          : this.engine.retryCampaign(id, { actor });
      }
      else if (action === "reverify") result = await this.engine.reverifyNode(id, body?.nodeId || body?.unitId || null, { actor });
      else if (action === "reassign") {
        result = await this.engine.rebindSupervisor(id, {
          sessionId: String(body?.sessionId || ""),
          actor,
        });
      }
      else if (action === "pace") {
        result = this.engine.applyPace(id, {
          reportIntervalMs: body?.reportIntervalMs,
          noProgressMs: body?.noProgressMs,
          stallLimit: body?.stallLimit,
        }, { actor });
      }
      else return this.send(res, 422, {
        ok: false,
        code: "invalid_action",
        error: `未知 action：${action || "(缺失)"}（可选 pause/resume/cancel/stop/event/steer/retry/reverify/reassign/pace）`,
      });
      // control 失败时保留 engine 的投递/动作字段（白名单，避免把内部对象整体透出）。
      return this.respond(res, result, 422, CONTROL_RESULT_FIELDS);
    }
    if (req.method === "POST" && route === "/api/campaign/budget/adjust") {
      // W70-3：人类续额/调整预算——同源 + requireVerifiedHuman + actor.kind=human；agent 工具与 /api/control 均无权。
      const body = await this.readJson(req);
      if (!isPlainObject(body)) throw httpError(400, "invalid_json", "invalid json body");
      const actor = this.requestActor(req, body);
      try {
        this.requireVerifiedHuman(actor, "budget_adjust_requires_human");
      } catch (error) {
        return this.send(res, 403, {
          ok: false, code: "budget_adjust_requires_human",
          error: "人类预算调整只允许已鉴权的本地面板人类（requireVerifiedHuman + actor.kind=human）；当前公开工具面不提供预算调整动作",
        });
      }
      if (!actor || actor.kind !== "human") {
        return this.send(res, 403, { ok: false, code: "budget_adjust_requires_human", error: "预算调整只允许人类" });
      }
      const result = this.engine.adjustBudget(String(body?.id || body?.campaignId || ""), body, { actor });
      if (!result || result.ok !== true) {
        return this.send(res, Number(result?.status) || 422, {
          ok: false, code: result?.code || "budget_adjust_failed", error: result?.error || "预算调整失败",
          ...(result?.details ? { details: result.details } : {}),
        });
      }
      return this.send(res, 200, result);
    }
    if (req.method === "POST" && route === "/api/approve") {
      const body = await this.readJson(req);
      const actor = this.requestActor(req, body || {});
      this.requireVerifiedHuman(actor, "approval_requires_human");
      const result = this.engine.approve(String(body?.id || ""), {
        // 已由入口事实验证为 human；approver 保留旧账本语义，actor 供新引擎记账。
        approver: "human",
        actor,
        principalId: actor.principalId,
        scope: body?.scope,
      });
      return this.respond(res, result, 422);
    }
    if (req.method === "POST" && route === "/api/reports/ack") {
      // W28：P0 汇报的人类确认入口。身份只认面板三层鉴权通过的人类；
      // body 里的 id 只是业务参数（campaignId 兼容 id 别名），不是身份来源。
      const body = await this.readJson(req);
      const actor = this.requestActor(req, body || {});
      this.requireVerifiedHuman(actor, "report_ack_requires_human");
      const campaignId = String(body?.campaignId || body?.id || "");
      const reportId = String(body?.reportId || "");
      if (!campaignId || !reportId) {
        return this.send(res, 422, {
          ok: false,
          code: "invalid_request",
          error: "campaignId + reportId required",
        });
      }
      const result = this.engine.ackReport(campaignId, reportId, actor);
      return this.respond(res, result, 422);
    }
    if (req.method === "POST" && route === "/api/answer") {
      const body = await this.readJson(req);
      const actor = this.requestActor(req, body || {});
      this.requireVerifiedHuman(actor, "answer_requires_human");
      const id = String(body?.id || "");
      const campaign = this.engine.get(id);
      if (!campaign) return this.send(res, 404, { ok: false, code: "campaign_not_found", error: "campaign not found" });
      const open = (campaign.questions || []).filter((q) => q.state === "open");
      const questionId = String(body?.questionId || open[open.length - 1]?.id || "");
      if (!questionId) return this.send(res, 422, { ok: false, code: "no_open_question", error: "no open question" });
      const { choice, answer } = answerChoiceFromBody(body);
      const result = this.engine.answerQuestion(id, questionId, {
        answer,
        choice,
        by: actor.principalId,
        actor,
      });
      return this.respond(res, result, 422);
    }
    if (req.method === "POST" && route === "/api/capacity") {
      const body = await this.readJson(req) || {};
      const actor = this.requestActor(req, body);
      this.requireVerifiedHuman(actor, "capacity_requires_human");
      const result = this.engine.setCapacity({ effectiveK: body.effectiveK, actor });
      if (!result || result.ok === false) {
        return this.send(res, Number(result?.status) || 422, {
          ok: false, code: result?.code || "capacity_invalid", error: result?.error || "容量修改被拒绝",
        });
      }
      return this.send(res, 200, { ok: true, capacity: result.capacity });
    }
    if (req.method === "POST" && route === "/api/models") {
      const body = await this.readJson(req);
      if (!body || typeof body.models !== "object") {
        return this.send(res, 400, { ok: false, code: "models_required", error: "models object required" });
      }
      const actor = this.requestActor(req, body);
      const overrides = await this.engine.saveModelOverrides(body, { actor });
      return this.send(res, 200, { ok: true, overrides, models: this.engine.catalog.map((m) => describeForPanel(m)) });
    }
    return this.send(res, 404, { ok: false, error: "not found" });
  }

  // =========================================================================
  // 约束（v3 + 兼容旧 /api/constrain）
  // =========================================================================

  /** 约束状态：优先新 engine API，其次 campaign.constraintState，最后旧 constraints 文本。 */
  async constraintStateOf(id, campaign) {
    let raw = null;
    let source = "legacy";
    if (typeof this.engine.constraintState === "function") {
      try {
        raw = await this.engine.constraintState(id);
        source = "engine";
      } catch (error) {
        if (Number(error?.status) === 409 || Number(error?.status) === 422) throw error;
        raw = null;
      }
    }
    if (!isPlainObject(raw) && isPlainObject(campaign?.constraintState)) {
      raw = campaign.constraintState;
      source = "campaign";
    }
    if (!isPlainObject(raw) && isPlainObject(campaign?.constraintsState)) {
      raw = campaign.constraintsState;
      source = "campaign";
    }
    const legacy = asArray(campaign?.constraints);
    const activeRaw = Array.isArray(raw?.active)
      ? raw.active
      : (Array.isArray(raw?.constraints) ? raw.constraints : legacy);
    const historyRaw = Array.isArray(raw?.history)
      ? raw.history
      : (Array.isArray(campaign?.constraintHistory) ? campaign.constraintHistory : []);
    const nodes = asArray(campaign?.nodes);
    const deliveries = Array.isArray(raw?.deliveries)
      ? raw.deliveries
      : (Array.isArray(campaign?.constraintDeliveries)
        ? campaign.constraintDeliveries
        : nodes.flatMap((node) => asArray(node.constraintDeliveries).map((item) => ({ nodeId: node.id, ...item }))));
    const acks = Array.isArray(raw?.acks)
      ? raw.acks
      : (Array.isArray(campaign?.constraintAcks)
        ? campaign.constraintAcks
        : nodes.flatMap((node) => asArray(node.constraintAcks).map((item) => ({ nodeId: node.id, ...item }))));
    const nodeChecks = nodes.flatMap((node) => asArray(node.constraintChecks).map((item) => ({ nodeId: node.id, ...item })));
    const revision = raw?.revision ?? raw?.constraintRevision ?? campaign?.constraintRevision ?? null;
    const active = activeRaw.map((item) => constraintView(item)).filter(Boolean);
    return {
      revision: revision === null ? null : String(revision),
      hash: raw?.hash ?? null,
      active,
      effective: active,
      history: historyRaw.map((item) => this.constraintStateView(item)),
      deliveries,
      acks,
      nodeChecks,
      source,
    };
  }

  constraintStateView(raw) {
    const activeRaw = Array.isArray(raw?.active)
      ? raw.active
      : (Array.isArray(raw?.constraints) ? raw.constraints : []);
    return {
      revision: raw?.revision ?? raw?.constraintRevision ?? null,
      hash: raw?.hash ?? null,
      active: activeRaw.map((item) => constraintView(item)).filter(Boolean),
      appliedAt: raw?.appliedAt ?? raw?.createdAt ?? null,
      actor: raw?.actor ?? null,
    };
  }

  async constraintsPayload(params) {
    const id = String(params.get("id") || "");
    if (!id) return { ok: false, status: 400, code: "id_required", error: "id required" };
    const campaign = this.engine.get(id);
    if (!campaign) return { ok: false, status: 404, code: "campaign_not_found", error: "campaign not found" };
    const state = await this.constraintStateOf(id, campaign);
    const requested = String(params.get("revision") || "");
    let current = state;
    let isCurrent = true;
    if (requested) {
      if (state.revision === requested) {
        current = state;
      } else {
        const hit = state.history.find((item) => item.revision === requested);
        if (!hit) {
          return {
            ok: false,
            status: 404,
            code: "revision_not_found",
            error: `constraint revision 不存在：${requested}`,
          };
        }
        current = { ...hit, history: state.history, deliveries: state.deliveries, acks: state.acks, nodeChecks: state.nodeChecks, source: state.source };
        isCurrent = false;
      }
    }
    return {
      ok: true,
      id,
      revision: current.revision,
      hash: current.hash,
      requestedRevision: requested || null,
      isCurrent,
      active: current.active,
      constraints: current.active,
      history: state.history.slice(-50),
      deliveries: current.deliveries,
      acks: current.acks,
      nodeChecks: current.nodeChecks,
      revisionSource: current.source,
    };
  }

  /**
   * 提交约束：支持 v3 operation 批量（baseRevision+expectedActiveHash）与旧
   * string[]/{constraint}。actor 只来自入口事实；engine 的新字段原样透传。
   */
  async applyConstraints(req, body, { legacy = false } = {}) {
    if (!isPlainObject(body)) throw httpError(400, "invalid_json", "请求体必须是 JSON 对象");
    const id = String(body.id || body.campaignId || "");
    if (!id) throw httpError(400, "id_required", "缺少 campaign id");
    const actor = this.requestActor(req, body);
    this.requireVerifiedHuman(actor, "constraint_requires_human");

    const legacyInput = Array.isArray(body.constraints)
      ? body.constraints
      : (body.constraint !== undefined ? [body.constraint] : []);
    const rawOperations = Array.isArray(body.operations) ? body.operations : (body.action ? [body] : []);
    if (!legacyInput.length && !rawOperations.length) {
      throw httpError(422, "constraints_required", "至少提供一条约束或一个 operation");
    }
    if (rawOperations.length > 50) {
      throw httpError(422, "too_many_operations", "单次最多提交 50 个约束 operation");
    }

    let input;
    let baseRevision = null;
    let expectedActiveHash = null;
    if (rawOperations.length) {
      if (body.baseRevision !== undefined && typeof body.baseRevision !== "string") {
        throw httpError(422, "invalid_base_revision", "baseRevision 必须是字符串");
      }
      if (body.expectedActiveHash !== undefined && typeof body.expectedActiveHash !== "string") {
        throw httpError(422, "invalid_expected_hash", "expectedActiveHash 必须是字符串");
      }
      const operations = rawOperations.map((operation, index) => {
        if (!isPlainObject(operation)) {
          throw httpError(422, "invalid_operation", `operation[${index}] 必须是对象`);
        }
        const action = String(operation.action || "");
        if (!["add", "supersede", "withdraw"].includes(action)) {
          throw httpError(422, "invalid_operation", `operation[${index}] action 非法：${action || "(缺失)"}`);
        }
        const revision = operation.baseRevision ?? body.baseRevision;
        if (typeof revision !== "string" || !revision) {
          throw httpError(422, "base_revision_required", `operation[${index}] 缺少 baseRevision`);
        }
        const normalized = { ...operation, action, baseRevision: revision };
        if (normalized.constraint == null && normalized.payload != null) normalized.constraint = normalized.payload;
        if (normalized.expectedActiveHash == null && body.expectedActiveHash != null) {
          normalized.expectedActiveHash = body.expectedActiveHash;
        }
        return normalized;
      });
      baseRevision = String(body.baseRevision || operations[0].baseRevision);
      expectedActiveHash = body.expectedActiveHash ?? operations[0].expectedActiveHash ?? null;
      input = { operations, baseRevision, expectedActiveHash, actor };
    } else {
      input = legacyInput;
    }

    if (typeof this.engine.addConstraints !== "function") {
      return { ok: false, status: 501, code: "constraints_unimplemented", error: "engine 未提供 addConstraints" };
    }
    const options = {
      source: "human",
      actor,
      note: body.note == null ? undefined : String(body.note),
    };
    if (baseRevision) options.baseRevision = baseRevision;
    if (expectedActiveHash) options.expectedActiveHash = expectedActiveHash;

    let result;
    try {
      result = await this.engine.addConstraints(id, input, options);
    } catch (error) {
      // ConstraintError 已带 status 409/422 与稳定 code，直接交给 handle 契约化。
      if (Number(error?.status) === 409 || Number(error?.status) === 422) throw error;
      throw error;
    }
    return this.constraintResponse(id, result, { legacy });
  }

  constraintResponse(id, result, { legacy = false } = {}) {
    if (!isPlainObject(result)) {
      throw httpError(502, "engine_invalid_response", "engine.addConstraints 未返回对象");
    }
    if (result.ok !== true) {
      const message = String(result.error || "约束提交失败");
      const status = Number(result.status) || (/not found/i.test(message) ? 404
        : (/conflict|stale|mismatch|superseded|revision/i.test(message) ? 409 : 422));
      const code = typeof result.code === "string" && result.code
        ? result.code
        : (status === 404 ? "campaign_not_found" : (status === 409 ? "constraint_conflict" : "constraint_invalid"));
      const payload = { ok: false, status, code, error: message };
      if (result.details !== undefined) payload.details = result.details;
      return payload;
    }
    const campaign = this.engine.get(id);
    const state = campaign?.constraintState;
    const out = { ...result, ok: true, id };
    const revision = result.revision ?? result.constraintRevision
      ?? (isPlainObject(state) ? (state.revision ?? state.constraintRevision) : null);
    if (revision !== undefined && revision !== null) out.revision = revision;
    if (result.effective === undefined && Array.isArray(result.active)) out.effective = result.active;
    if (result.deliveries === undefined && Array.isArray(result.delivered)) out.deliveries = result.delivered;
    if (result.invalidations === undefined) out.invalidations = [];
    // 面板/人类审计需要一个稳定请求号；commitId 就是本次操作的落账 id。
    if (out.requestId === undefined) out.requestId = result.requestId ?? result.commitId ?? null;
    if (legacy) out.adapter = "/api/constrain";
    if (campaign && out.campaign === undefined) out.campaign = this.campaignSummaryView(campaign);
    return out;
  }

  // =========================================================================
  // revisions
  // =========================================================================

  revisionsView(campaign, constraintState, id) {
    const raw = isPlainObject(campaign?.revisions) ? campaign.revisions : {};
    const plan = revisionValue(campaign?.planRevision) || revisionValue(raw.plan) || null;
    const execution = revisionValue(campaign?.executionRevision) || revisionValue(raw.execution) || null;
    const constraintRevision = revisionValue(campaign?.constraintRevision) || revisionValue(raw.constraint) || null;
    const parts = execution?.parts
      || (isPlainObject(campaign?.executionRevision) ? campaign.executionRevision.parts : null)
      || {};
    const manualSetHash = raw.manualSetHash ?? campaign?.manualSetHash ?? parts.manualSetHash ?? null;
    const policyHash = raw.policyHash ?? campaign?.policyHash ?? parts.policyHash ?? null;
    const workspaceBindingsHash = raw.workspaceBindingsHash ?? campaign?.workspaceBindingsHash ?? parts.workspaceBindingsHash ?? null;
    const currentConstraint = constraintState?.revision
      ? { revision: constraintState.revision, hash: constraintState.hash }
      : constraintRevision;
    const history = [];
    try {
      const entries = asArray(this.engine.ledger(id));
      for (const entry of entries) {
        if (!entry || typeof entry.kind !== "string") continue;
        if (!/revision|constraint\.(added|superseded|withdrawn|delivered|acknowledged|failed)|campaign\.constraint/.test(entry.kind)) continue;
        history.push({
          seq: entry.seq ?? null,
          kind: entry.kind,
          at: entry.at ?? null,
          payload: entry.payload ?? null,
          hash: entry.hash ?? null,
        });
      }
    } catch {
      /* 账本不可读时只返回 campaign 投影，不伪造历史 */
    }
    return {
      planRevision: plan?.revision ?? null,
      executionRevision: execution?.revision ?? null,
      constraintRevision: currentConstraint?.revision ?? null,
      revisions: {
        plan,
        constraint: currentConstraint,
        execution,
        manuals: manualSetHash === null ? null : { hash: manualSetHash },
        policy: policyHash === null ? null : { hash: policyHash },
        workspace: workspaceBindingsHash === null ? null : { hash: workspaceBindingsHash },
      },
      hashes: { manualSetHash, policyHash, workspaceBindingsHash },
      history: history.slice(-40),
      diff: raw.diff ?? campaign?.revisionDiff ?? null,
      available: Boolean(plan || execution || currentConstraint),
      source: ["engine", "campaign", "ledger"],
    };
  }

  // =========================================================================
  // 导出：只做校验与诚实失败；engine 未实现时 501，不伪造成功
  // =========================================================================

  // =========================================================================
  // 监工归档：人类收纳维度（只写归档表；campaign/账本/会话一律不动）
  // =========================================================================

  /**
   * POST /api/supervisors/archive `{key, archived?, note?}`
   * - 只允许已验证的本地面板人类；agent / body 自证身份 → 403（actor.js 归一）。
   * - key 只认 `s:<sessionId>` / `a:<agent>` / `__unbound__`，其他形态 400（fail-closed）。
   * - 归档与取消归档都幂等：重复归档刷新时间戳，重复取消仍返回成功。
   * - 返回全量归档表，面板据此立即重绘，不必再拉 /api/state。
   */
  setSupervisorArchive(req, body) {
    if (!isPlainObject(body)) throw httpError(400, "invalid_json", "请求体必须是 JSON 对象");
    const actor = this.requestActor(req, body);
    this.requireVerifiedHuman(actor, "supervisor_archive_requires_human");
    const key = normalizeSupervisorArchiveKey(body.key);
    if (!key) {
      throw httpError(400, "invalid_supervisor_key", "key 必须是 s:<sessionId>、a:<agent> 或 __unbound__");
    }
    const stateDir = this.config?.stateDir;
    if (!stateDir) throw httpError(503, "state_dir_unavailable", "运行期状态目录不可用，无法持久化归档");
    const archived = body.archived !== false;
    const note = typeof body.note === "string" ? body.note.trim().slice(0, 300) : "";
    const next = { version: ARCHIVE_VERSION, archived: { ...this.archive.archived } };
    if (archived) {
      next.archived[key] = { archivedAt: new Date(this.nowMs()).toISOString(), by: actor.principalId || null, note };
    } else {
      delete next.archived[key];
    }
    try {
      saveSupervisorArchive(stateDir, next);
    } catch (error) {
      throw httpError(500, "supervisor_archive_write_failed", `归档表写入失败：${String(error?.message || error)}`);
    }
    this.archive = next;
    return { ok: true, key, archived, archivedSupervisors: next.archived, at: new Date(this.nowMs()).toISOString() };
  }

  /**
   * POST /api/workspaces/hide `{key, hidden?, note?}`（W59）
   * - 只允许已验证的本地面板人类；agent / body 自证身份 → 403 workspace_hide_requires_human。
   * - key 是面板事业群分组键（campaign.workspace 原串，或 `__unassigned__`），非法 422。
   * - 软隐藏：只写 <instanceDir>/ui-hidden.json，绝不触碰 DSH 工作区注册、campaign 或账本历史。
   * - 幂等：状态未变 changed:false 且不重复记账；账本写失败不回滚隐藏状态，返回 ledgerRecorded:false。
   */
  hideWorkspace(req, body) {
    if (!isPlainObject(body)) throw httpError(400, "invalid_json", "请求体必须是 JSON 对象");
    const actor = this.requestActor(req, body);
    this.requireVerifiedHuman(actor, "workspace_hide_requires_human");
    const key = normalizeHiddenWorkspaceKey(body.key);
    if (!key) throw httpError(422, "workspace_key_invalid", "key 必须是非空的事业群分组键（≤1024 字符、无控制字符）");
    if (typeof this.engine?.setWorkspaceHidden !== "function") {
      throw httpError(503, "state_dir_unavailable", "引擎未提供面板隐藏能力");
    }
    const result = this.engine.setWorkspaceHidden({
      key,
      hidden: body.hidden !== false,
      note: typeof body.note === "string" ? body.note : "",
      actor: { principalId: actor.principalId || null },
    });
    if (!result || result.ok !== true) {
      return result || { ok: false, status: 503, code: "workspace_hide_failed", error: "隐藏事业群失败" };
    }
    this.reloadUiHidden();
    const out = { ...result };
    delete out.status;
    return out;
  }

  /**
   * 「隐藏/恢复项目卡片」按当前面板投影核对目标（scope=all，与面板首屏一致）。
   * 投影不可用返回 null，由调用方 fail-closed，不能拿不完整列表当「不存在」。
   */
  async visibleWorkbenchProjectsForHide() {
    let snapshot = null;
    try {
      snapshot = await this.state(new URLSearchParams("scope=all"));
    } catch (error) {
      this.logger(`project hide workbench projection failed: ${String(error?.message || error).slice(0, 200)}`);
      return null;
    }
    const projects = snapshot && snapshot.workbench && Array.isArray(snapshot.workbench.projects)
      ? snapshot.workbench.projects
      : null;
    return projects;
  }

  /**
   * POST /api/projects/hide `{id, hidden?, expectedName?, confirm?, note?}`
   * - 只允许已验证的本地面板人类；agent / body 自证身份 → 403 project_hide_requires_human。
   * - 隐藏要求 confirm:true，且 expectedName 与当前（未隐藏）workbench.projects 的卡片 name
   *   完全一致；防止同名误删/页面过期。恢复只按 hiddenProjects 里的完整 id，不需要 confirm。
   * - 只调用 engine.setProjectCardHidden 写 ui-hidden.json 的 hiddenProjects；不动 DSH 工作区、
   *   campaign、团队、报告、会话或账本历史。幂等状态未变 changed:false，不重复记账。
   */
  async hideProjectCard(req, body) {
    if (!isPlainObject(body)) throw httpError(400, "invalid_json", "请求体必须是 JSON 对象");
    const actor = this.requestActor(req, body);
    this.requireVerifiedHuman(actor, "project_hide_requires_human");
    const id = normalizeHiddenProjectId(body.id);
    if (!id) throw httpError(422, "project_id_invalid", "项目卡 id 必须是 project: 前缀的非空标识");
    const wantHidden = body.hidden !== false;
    if (wantHidden && body.confirm !== true) {
      throw httpError(422, "project_hide_not_confirmed", "删除项目卡片需要显式确认（confirm:true）");
    }
    if (typeof this.engine?.setProjectCardHidden !== "function") {
      throw httpError(503, "state_dir_unavailable", "引擎未提供项目卡片隐藏能力");
    }
    const current = this.reloadUiHidden();
    const hiddenTable = current && current.hiddenProjects && typeof current.hiddenProjects === "object"
      ? current.hiddenProjects
      : {};
    const alreadyHidden = Object.prototype.hasOwnProperty.call(hiddenTable, id);
    let targetName = "";
    if (wantHidden) {
      if (!alreadyHidden) {
        const projects = await this.visibleWorkbenchProjectsForHide();
        if (!projects) throw httpError(503, "workbench_projection_unavailable", "项目工作台投影暂不可用，未执行删除");
        const project = projects.find((item) => item && String(item.id || "") === id) || null;
        if (!project) throw httpError(404, "project_not_found", "项目卡片不存在（可能已被隐藏或项目已移除）");
        if (typeof body.expectedName !== "string" || body.expectedName !== String(project.name ?? "")) {
          throw httpError(409, "project_name_mismatch", "项目名称与当前卡片不一致，已拒绝删除；请刷新后核对名称");
        }
        targetName = String(project.name ?? "");
      } else {
        targetName = typeof hiddenTable[id]?.name === "string" ? hiddenTable[id].name : "";
      }
    } else if (!alreadyHidden) {
      const projects = await this.visibleWorkbenchProjectsForHide();
      if (!projects) throw httpError(503, "workbench_projection_unavailable", "项目工作台投影暂不可用，未执行恢复");
      if (!projects.some((item) => item && String(item.id || "") === id)) {
        throw httpError(404, "project_not_found", "项目卡片不存在");
      }
    }
    const result = this.engine.setProjectCardHidden({
      id,
      hidden: wantHidden,
      name: targetName,
      note: typeof body.note === "string" ? body.note : "",
      actor: { principalId: actor.principalId || null },
    });
    if (!result || result.ok !== true) {
      return result || { ok: false, status: 503, code: "project_hide_failed", error: "项目卡片隐藏失败" };
    }
    this.reloadUiHidden();
    const out = { ...result };
    delete out.status;
    return out;
  }

  /**
   * POST /api/projects/parallelism `{workspaceId, limit}`
   * - 只允许已验证的本地面板人类；校验稳定 workspaceId（引擎侧再向 workspaceRegistry 核对原生 id）。
   * - limit 为 ≥1 的安全整数；写 project-parallelism.json，仅状态实际变化时落账本
   *   project.parallelism.updated（小写合法 kind）。同值幂等 changed:false，不重复写盘/记账。
   * - 只影响「新增常驻团队」准入，不杀既有团队/在飞工作，也不限制 Session 内 DSH 原生 subagent。
   */
  async setProjectParallelism(req, body) {
    if (!isPlainObject(body)) throw httpError(400, "invalid_json", "请求体必须是 JSON 对象");
    const actor = this.requestActor(req, body);
    this.requireVerifiedHuman(actor, "project_parallelism_requires_human");
    for (const key of Object.keys(body)) {
      if (key !== "workspaceId" && key !== "limit") {
        throw httpError(422, "project_parallelism_invalid_argument", "只接受 workspaceId 与 limit 两个字段");
      }
    }
    if (typeof this.engine?.setProjectParallelism !== "function") {
      throw httpError(503, "project_parallelism_unavailable", "引擎未提供项目并行度配置能力");
    }
    const workspaceId = normalizeProjectParallelismWorkspaceId(body.workspaceId);
    if (!workspaceId) {
      throw httpError(422, "project_parallelism_invalid_workspace", "workspaceId 必须是已注册项目的稳定标识（不能为空或文件路径）");
    }
    const result = await this.engine.setProjectParallelism({
      workspaceId, limit: body.limit, actor: { principalId: actor.principalId || null },
    });
    if (!result || result.ok !== true) {
      return result || { ok: false, status: 503, code: "project_parallelism_failed", error: "项目并行度配置失败" };
    }
    const out = { ...result };
    delete out.status;
    return out;
  }

  /**
   * POST /api/projectOwners/remove `{workspaceId, role, projectOwnerId?, sessionId?, reason?}`（W59）
   * - 只允许已验证的本地面板人类；agent / body 自证 → 403 projectOwner_remove_requires_human。
   * - 只删已结束条目：primary 判 state !== "active"；temp 判 state !== "active" 或已到期。
   *   活体 409 projectOwner_live；不存在 404 projectOwner_not_found；磁盘名册被别的实例推进 409 projectOwner_state_stale。
   * - 真删 project-owners.json 里的条目并落账本 project_owner.removed（不删 DSH 会话、campaign 或工作区）。
   */
  removeProjectOwner(req, body) {
    if (!isPlainObject(body)) throw httpError(400, "invalid_json", "请求体必须是 JSON 对象");
    const actor = this.requestActor(req, body);
    this.requireVerifiedHuman(actor, "projectOwner_remove_requires_human");
    const workspaceId = typeof body.workspaceId === "string" ? body.workspaceId.trim() : "";
    if (!workspaceId) throw httpError(422, "projectOwner_invalid", "workspaceId 必须是非空字符串");
    const role = body.role === undefined ? "primary" : body.role;
    if (role !== "primary" && role !== "temp") throw httpError(422, "projectOwner_invalid", 'role 只能是 "primary" 或 "temp"');
    const projectOwnerId = typeof body.projectOwnerId === "string" && body.projectOwnerId.trim() ? body.projectOwnerId.trim() : null;
    const sessionId = typeof body.sessionId === "string" && body.sessionId.trim() ? body.sessionId.trim() : null;
    if (!projectOwnerId && !sessionId) throw httpError(422, "projectOwner_invalid", "projectOwnerId 或 sessionId 至少给一个");
    if (typeof this.engine?.removeEndedProjectOwner !== "function") {
      throw httpError(503, "projectOwner_remove_unavailable", "当前引擎不支持删除项目负责人名册条目");
    }
    const result = this.engine.removeEndedProjectOwner({
      workspaceId,
      role,
      projectOwnerId,
      sessionId,
      reason: typeof body.reason === "string" ? body.reason : "",
      actor: { principalId: actor.principalId || null },
    });
    if (!result || result.ok !== true) {
      return result || { ok: false, status: 500, code: "projectOwner_remove_failed", error: "删除项目负责人名册条目失败" };
    }
    const out = { ...result };
    delete out.status;
    return out;
  }

  /**
   * POST /api/projectOwners/revoke `{workspaceId, projectOwnerId|sessionId, role?, reason, confirm:true, expectedGeneration?}`（W85）
   * - 只允许已验证的本地面板人类；未鉴权或匿名/非人类入口 403 projectOwner_revoke_requires_human。
   * - 必须显式 confirm:true 且给出非空 reason；参数错误 422 projectOwner_invalid/projectOwner_revoke_not_confirmed。
   * - 调 engine.revokeProjectOwner 撤销在岗 primary/temp，落盘 project-owners.json + 账本 project_owner.revoked；
   *   不删 DSH 会话、campaign、工作区，也不改已有 campaign.supervisor 绑定。
   */
  revokeProjectOwner(req, body) {
    if (!isPlainObject(body)) throw httpError(400, "invalid_json", "请求体必须是 JSON 对象");
    const actor = this.requestActor(req, body);
    this.requireVerifiedHuman(actor, "projectOwner_revoke_requires_human");
    const workspaceId = typeof body.workspaceId === "string" ? body.workspaceId.trim() : "";
    if (!workspaceId) throw httpError(422, "projectOwner_invalid", "workspaceId 必须是非空字符串");
    const projectOwnerId = typeof body.projectOwnerId === "string" && body.projectOwnerId.trim() ? body.projectOwnerId.trim() : null;
    const sessionId = typeof body.sessionId === "string" && body.sessionId.trim() ? body.sessionId.trim() : null;
    if (!projectOwnerId && !sessionId) throw httpError(422, "projectOwner_invalid", "sessionId 或 projectOwnerId 至少给一个");
    const role = body.role === undefined || body.role === null ? null : body.role;
    if (role !== null && role !== "primary" && role !== "temp") {
      throw httpError(422, "projectOwner_invalid", 'role 只能是 "primary" 或 "temp"');
    }
    const reason = typeof body.reason === "string" ? body.reason.trim() : "";
    if (!reason) throw httpError(422, "projectOwner_invalid", "撤销必须填写非空 reason");
    if (reason.length > 300 || /[\u0000-\u001f\u007f]/.test(reason)) {
      throw httpError(422, "projectOwner_invalid", "reason 必须不超过 300 字且不含控制字符");
    }
    if (body.confirm !== true) {
      throw httpError(422, "projectOwner_revoke_not_confirmed", "撤销项目负责人名册身份需要显式确认（confirm:true）；请先完成 HANDOVER 交接");
    }
    let expectedGeneration = null;
    if (body.expectedGeneration !== undefined && body.expectedGeneration !== null) {
      if (!Number.isSafeInteger(body.expectedGeneration) || body.expectedGeneration < 0) {
        throw httpError(422, "projectOwner_invalid", "expectedGeneration 必须是非负安全整数");
      }
      expectedGeneration = body.expectedGeneration;
    }
    if (typeof this.engine?.revokeProjectOwner !== "function") {
      throw httpError(503, "projectOwner_revoke_unavailable", "当前引擎不支持撤销项目负责人名册身份");
    }
    const result = this.engine.revokeProjectOwner({
      workspaceId,
      projectOwnerId,
      sessionId,
      role,
      reason,
      expectedGeneration,
      actor: { principalId: actor.principalId || null },
    });
    if (!result || result.ok !== true) {
      return result || { ok: false, status: 500, code: "projectOwner_revoke_failed", error: "撤销项目负责人名册身份失败" };
    }
    const out = { ...result };
    delete out.status;
    return out;
  }

  async exportPayload(req, body) {
    if (!isPlainObject(body)) throw httpError(400, "invalid_json", "请求体必须是 JSON 对象");
    const id = String(body.id || body.campaignId || "");
    if (!id) throw httpError(400, "id_required", "缺少 campaign id");
    const actor = this.requestActor(req, body);
    this.requireVerifiedHuman(actor, "export_requires_human");
    const campaign = this.engine.get(id);
    if (!campaign) return { ok: false, status: 404, code: "campaign_not_found", error: "campaign not found" };

    const targetDir = String(body.targetDir || body.directory || "").trim();
    if (!targetDir) throw httpError(400, "target_dir_required", "必须显式指定导出目录 targetDir");
    if (targetDir.includes("\u0000")) throw httpError(422, "invalid_target_dir", "导出目录包含非法字符");
    if (!path.isAbsolute(targetDir)) throw httpError(422, "target_dir_must_be_absolute", "导出目录必须是绝对路径");
    if (body.confirm !== true) throw httpError(422, "export_not_confirmed", "导出需要显式确认（confirm:true）");
    const resolved = path.resolve(targetDir);
    const workspaceRoot = campaign?.workspace?.path ? path.resolve(String(campaign.workspace.path)) : null;
    if (workspaceRoot && resolved !== workspaceRoot && !resolved.startsWith(`${workspaceRoot}${path.sep}`)) {
      throw httpError(422, "target_outside_workspace", `导出目录必须位于 campaign 工作区内：${workspaceRoot}`);
    }
    if (typeof this.engine.exportCampaign !== "function") {
      return {
        ok: false,
        status: 501,
        code: "export_unimplemented",
        error: "导出尚未实现：engine 未提供 exportCampaign；本接口不伪造成功",
        id,
        targetDir: resolved,
      };
    }
    try {
      const result = await this.engine.exportCampaign(id, { targetDir: resolved, actor });
      return { ok: true, id, targetDir: resolved, result };
    } catch (error) {
      if (Number.isInteger(error?.status)) throw error;
      throw httpError(500, "export_failed", String(error?.message || error));
    }
  }

  // =========================================================================
  // SSE ticket：短时、一次性、限定 SSE；长期 token 不进 query、不写日志
  // =========================================================================

  issueStreamTicket({ campaignId = null, ttlMs } = {}) {
    this.purgeStreamTickets();
    const ttl = Number.isFinite(Number(ttlMs)) ? Math.max(0, Number(ttlMs)) : this.streamTicketTtlMs;
    const now = this.now();
    const ticket = `st_${randomUUID().replace(/-/g, "")}`;
    const record = { campaignId, issuedAt: now, expiresAt: now + ttl, used: false };
    this.streamTickets.set(ticket, record);
    return {
      ticket,
      expiresAt: new Date(record.expiresAt).toISOString(),
      expiresInMs: ttl,
    };
  }

  consumeStreamTicket(ticket) {
    if (typeof ticket !== "string" || !ticket) return false;
    this.purgeStreamTickets();
    const record = this.streamTickets.get(ticket);
    if (!record || record.used || record.expiresAt <= this.now()) return false;
    record.used = true;
    this.streamTickets.delete(ticket);
    return true;
  }

  purgeStreamTickets() {
    const now = this.now();
    for (const [ticket, record] of this.streamTickets) {
      if (!record || record.used || record.expiresAt <= now) this.streamTickets.delete(ticket);
    }
  }

  handleStream(req, res, url) {
    const ticket = url?.searchParams?.get("ticket") || null;
    if (ticket) {
      if (!this.consumeStreamTicket(ticket)) {
        return this.send(res, 401, {
          ok: false,
          code: "stream_ticket_invalid",
          error: "stream ticket 无效、已使用或已过期；请重新 POST /api/stream-ticket",
        });
      }
      return this.stream(req, res);
    }
    if (this.config.allowLegacyStreamToken === true && this.authorized(req)) {
      return this.stream(req, res);
    }
    if (this.authorizedForStream(req)) return this.stream(req, res);
    const hadQueryToken = (() => {
      try {
        return Boolean(new URL(req.url || "/", "http://localhost").searchParams.get("token"));
      } catch {
        return false;
      }
    })();
    if (hadQueryToken) {
      return this.send(res, 403, {
        ok: false,
        code: "stream_ticket_required",
        error: "SSE 不再接受长期 token 放 query；请先 POST /api/stream-ticket 换取一次性 ticket",
      });
    }
    return this.send(res, 403, { ok: false, error: "forbidden" });
  }

  /** SSE：只发摘要事件，断线由浏览器自动重连；慢客户端主动断开，避免内存无限增长。 */
  stream(req, res) {
    res.writeHead(200, {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-store",
      connection: "keep-alive",
      "x-accel-buffering": "no",
    });
    const send = (event, data, id) => {
      try {
        res.write(`${id === undefined || id === null ? "" : "id: " + id + "\n"}event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
      } catch {
        /* 连接已断，close 钩子会清理 */
      }
    };
    // 可靠投递：SSE 事件带 id（账本 seq）；断线重连时浏览器带 Last-Event-ID，
    // 先补发断线期间漏掉的账本事件，再订阅实时事件——等价于「可重放的消息流」。
    const headSeq = () => {
      try {
        const entries = this.engine && this.engine.store && this.engine.store.entries;
        return Array.isArray(entries) ? entries.length : 0;
      } catch {
        return 0;
      }
    };
    let lastSeq = 0;
    try {
      const sinceRaw = Number(req.headers["last-event-id"]);
      let since = Number.isFinite(sinceRaw) && sinceRaw > 0 ? sinceRaw : 0;
      if (!since) {
        try {
          since = Number(new URL(req.url || "/", "http://localhost").searchParams.get("since")) || 0;
        } catch {
          since = 0;
        }
      }
      if (since > 0 && typeof this.engine.ledger === "function") {
        const all = this.engine.ledger();
        for (const entry of Array.isArray(all) ? all : []) {
          if (!entry || Number(entry.seq) <= since) continue;
          send("campaign", { type: "replay", seq: entry.seq, kind: entry.kind, campaignId: entry.campaignId, at: entry.at }, entry.seq);
          lastSeq = Math.max(lastSeq, Number(entry.seq) || 0);
        }
      }
      lastSeq = Math.max(lastSeq, since, headSeq());
    } catch {
      /* 账本不可读时退化为纯实时流 */
    }
    send("hello", { ok: true, route: this.path, at: new Date().toISOString(), seq: lastSeq });
    const unsubscribe = this.engine.subscribe((event) => {
      if (Number(res.writableLength) > 1024 * 1024) {
        done();
        return;
      }
      const seq = Math.max(lastSeq + 1, headSeq());
      lastSeq = seq;
      send("campaign", event, seq);
    });
    const timer = setInterval(() => {
      try {
        res.write(`: ping ${Date.now()}\n\n`);
      } catch {
        /* ignore */
      }
    }, 15000);
    let closed = false;
    const done = () => {
      if (closed) return;
      closed = true;
      clearInterval(timer);
      try {
        unsubscribe();
      } catch {
        /* engine 已卸载 */
      }
      try {
        res.end();
      } catch {
        /* ignore */
      }
    };
    req.on("close", done);
    req.on("error", done);
  }

  // =========================================================================
  // start 请求归一：显式 workspace / writeMode，manuals 透传
  // =========================================================================

  async normalizeStartRequest(body) {
    if (!isPlainObject(body)) throw httpError(400, "invalid_json", "请求体必须是 JSON 对象");
    const workspacePathRaw = body.workspacePath ? String(body.workspacePath).trim() : "";
    const workspaceIdRaw = body.workspaceId ? String(body.workspaceId).trim() : "";
    if (!workspacePathRaw && !workspaceIdRaw) {
      throw httpError(
        422,
        "workspace_required",
        "创建任务必须显式指定 workspacePath 或 workspaceId（不再默认取第一个注册工作区）",
      );
    }
    let workspacePath = workspacePathRaw || undefined;
    let workspaceId = workspaceIdRaw || undefined;

    // 注册表只做存在性校验，绝不回退到“第一个工作区”。
    let registered = null, workspaceRegistry = null;
    try {
      workspaceRegistry = this.ctx?.get?.("workspaceRegistry");
      if (workspaceRegistry && typeof workspaceRegistry.list === "function") registered = workspaceRegistry.list();
    } catch {
      registered = null;
    }
    if (Array.isArray(registered) && registered.length) {
      const byId = workspaceId ? registered.find((item) => item && String(item.id) === workspaceId) : null;
      if (workspaceId && !byId && !workspacePath) {
        throw httpError(422, "workspace_not_registered", `workspaceId 未注册：${workspaceId}`);
      }
      if (byId && !workspacePath) {
        workspacePath = workspaceMainDirectory(workspaceRegistry, byId) || undefined;
        workspaceId = byId.id === undefined ? workspaceId : String(byId.id);
      }
      if (workspacePath) {
        const resolved = path.resolve(workspacePath);
        const byPath = registered.find((item) => workspaceMatchesCanonicalPath(workspaceRegistry, item, resolved));
        if (!byPath) {
          throw httpError(422, "workspace_not_registered", `workspacePath 未注册：${workspacePath}`);
        }
        if (!workspaceId && byPath.id !== undefined && byPath.id !== null) workspaceId = String(byPath.id);
      }
    }

    const owner = body.owner && typeof body.owner === "object"
      ? body.owner
      : { sessionId: String(body.owner || "panel"), agentName: "panel" };
    const singleInterface = body.singleInterface && typeof body.singleInterface === "object"
      ? body.singleInterface
      : { sessionId: String(body.singleInterface || owner.sessionId || "panel") };

    const stageRaw = String(body.stage || "").toUpperCase();
    if (stageRaw && !STAGES.includes(stageRaw)) {
      throw httpError(422, "invalid_stage", `stage 非法：${stageRaw}（只允许 ${STAGES.join("/")}）`);
    }
    const stage = stageRaw || "S1";

    const autonomyRaw = body.autonomy == null ? undefined : String(body.autonomy);
    if (autonomyRaw !== undefined && !AUTONOMY_MODES.includes(autonomyRaw)) {
      throw httpError(422, "invalid_autonomy", `autonomy 非法：${autonomyRaw}（只允许 ${AUTONOMY_MODES.join("/")}）`);
    }

    const taskSpec = isPlainObject(body.taskSpec) ? { ...body.taskSpec } : {};
    const plan = isPlainObject(body.plan) ? body.plan : {};
    if (body.risk != null) {
      const risk = String(body.risk);
      if (!RISKS.includes(risk)) throw httpError(422, "invalid_risk", `risk 非法：${risk}（只允许 ${RISKS.join("/")}）`);
      taskSpec.risk = risk;
    }
    const planUnits = Array.isArray(plan.units) ? plan.units : [];
    const planHasWrites = planUnits.some((unit) => {
      if (!isPlainObject(unit)) return false;
      const scope = unit.writeScope;
      return (Array.isArray(scope) && scope.length > 0) || (typeof scope === "string" && scope.trim() !== "");
    });
    const explicitWriteMode = body.writeMode ?? taskSpec.writeMode;
    if (explicitWriteMode !== undefined && explicitWriteMode !== null) {
      const writeMode = String(explicitWriteMode);
      if (!WRITE_MODES.includes(writeMode)) {
        throw httpError(422, "invalid_write_mode", `writeMode 非法：${writeMode}（只允许 ${WRITE_MODES.join("/")}）`);
      }
      taskSpec.writeMode = writeMode;
    } else if (planHasWrites) {
      throw httpError(
        422,
        "write_mode_required",
        "写任务必须显式指定 writeMode（readOnly/partitioned/shared），不得由服务端猜测",
      );
    }

    if (body.supervisor !== undefined && body.supervisor !== null && !isPlainObject(body.supervisor)) {
      throw httpError(422, "invalid_supervisor", "supervisor 必须是对象");
    }
    let manuals;
    if (body.manuals !== undefined && body.manuals !== null) {
      if (!Array.isArray(body.manuals)) throw httpError(422, "invalid_manuals", "manuals 必须是数组");
      manuals = [];
      for (const item of body.manuals) {
        const id = typeof item === "string" ? item : item?.id;
        if (typeof id !== "string" || !id.trim()) continue;
        const normalized = id.trim();
        if (!manuals.includes(normalized)) manuals.push(normalized);
      }
    }

    const request = {
      objective: String(body.objective || "").trim(),
      workspacePath,
      workspaceId,
      owner,
      singleInterface,
      stage,
      autonomy: autonomyRaw,
      supervisor: isPlainObject(body.supervisor) ? body.supervisor : undefined,
      taskSpec,
      constraints: Array.isArray(body.constraints) ? body.constraints : [],
      verification: isPlainObject(body.verification) ? body.verification : undefined,
      capacity: isPlainObject(body.capacity) ? body.capacity : {},
      policy: isPlainObject(body.policy) ? body.policy : {},
      plan,
      policyVersion: String(body.policyVersion || "v1"),
    };
    if (manuals !== undefined) request.manuals = manuals;
    return request;
  }

  // =========================================================================
  // 投影：summary / detail / topology 分离
  // =========================================================================

  openQuestionsOf(campaign) {
    // 终态 campaign 上残留的 open 问题只是历史；计数归零，避免旧数据在列表/seat 残留「待决策」。
    if (["completed", "cancelled", "failed"].includes(String(campaign?.status || ""))) return 0;
    return asArray(campaign?.questions).filter((question) => question && question.state === "open").length;
  }

  pendingApprovalsOf(campaign) {
    // 终态 campaign 的 pending 审批已由引擎取消/收口，旧数据残留不计入 summary。
    if (["completed", "cancelled", "failed"].includes(String(campaign?.status || ""))) return 0;
    return asArray(campaign?.approvals).filter((approval) => approval && approval.state === "pending").length;
  }

  deferredUnitsOf(campaign) {
    const explicit = asArray(campaign?.deferredUnits).filter(Boolean).map(String);
    if (explicit.length) return explicit.slice(0, 50);
    return asArray(campaign?.nodes)
      .filter((node) => node && node.status === "deferred")
      .map((node) => String(node.id))
      .slice(0, 50);
  }

  attentionReasonsOf({ status, pendingApprovals, openQuestions, deferredUnits }) {
    const reasons = [];
    if (pendingApprovals > 0) {
      reasons.push({ code: "pending-approval", label: "待审批", severity: "warn", count: pendingApprovals, actionable: true });
    }
    if (openQuestions > 0) {
      reasons.push({ code: "open-question", label: "待回答", severity: "warn", count: openQuestions, actionable: true });
    }
    if (status === "awaiting-human") {
      reasons.push({ code: "awaiting-human", label: "等待人类决定", severity: "warn", count: 1, actionable: false });
    }
    if (status === "blocked") {
      reasons.push({ code: "blocked", label: "受阻", severity: "bad", count: 1, actionable: false });
    }
    if (deferredUnits.length > 0) {
      reasons.push({ code: "deferred", label: "延后等待人类", severity: "info", count: deferredUnits.length, actionable: false });
    }
    return reasons;
  }

  availableActionsOf({ status, sessionTarget, pendingApprovals, openQuestions }) {
    const terminal = TERMINAL_STATUSES.includes(status);
    const ids = ["view", "view-ledger", "copy-id"];
    if (sessionTarget) ids.push("open-session");
    if (!terminal) {
      if (openQuestions > 0) ids.push("answer");
      if (pendingApprovals > 0) ids.push("approve", "revise", "abandon");
      switch (status) {
        case "running":
        case "listening":
          ids.push("pause", "cancel", "add-constraint");
          break;
        case "planning":
          ids.push("cancel");
          break;
        case "planned":
          ids.push("pause", "cancel", "add-constraint", "delete");
          break;
        case "paused":
          ids.push("resume", "cancel", "add-constraint", "delete");
          break;
        case "blocked":
          ids.push("retry", "cancel", "add-constraint", "delete");
          break;
        case "awaiting-human":
        case "deferred":
          ids.push("cancel");
          break;
        default:
          break;
      }
    }
    const seen = new Set();
    const ordered = [];
    for (const id of ids) {
      if (!seen.has(id)) {
        seen.add(id);
        ordered.push(id);
      }
    }
    ordered.sort((a, b) => ACTION_ORDER.indexOf(a) - ACTION_ORDER.indexOf(b));
    return ordered.map((id) => ({ ...ACTION_DEFS[id] }));
  }

  /** W70-1/2 只读派生：读时归一（副本）后取 state-view 视图；不改 campaign，不抛错。 */
  derivedCampaignView(campaign) {
    try {
      const copy = JSON.parse(JSON.stringify(campaign));
      ensureSchemaV2(copy);
      return deriveCampaignState(copy);
    } catch {
      return null;
    }
  }

  /** 当前未闭环 duty 数（open/sent/escalated），与 /api/state duty.items 口径一致。 */
  currentDutyCountOf(campaignId) {
    if (!campaignId) return 0;
    try {
      if (typeof this.engine?.openDutyCountOf === "function") {
        return Number(this.engine.openDutyCountOf(campaignId)) || 0;
      }
      const list = typeof this.engine?.duty?.list === "function"
        ? this.engine.duty.list({ campaignId })
        : [];
      return asArray(list).filter((item) => item && ["open", "sent", "escalated"].includes(item.state)).length;
    } catch {
      return 0;
    }
  }

  /** 单一摘要投影：列表/卡片/seat/start 都消费这一份。 */
  campaignSummaryView(campaign) {
    if (!campaign) return null;
    const summary = campaignSummary(campaign);
    const openQuestions = this.openQuestionsOf(campaign);
    // campaignSummary 的 pendingApprovals 是原始计数；终态白名单统一走本方法，
    // 避免 summary.pendingApprovals 永远有值导致 ?? 右侧不执行、旧数据残留「待审批」。
    const pendingApprovals = this.pendingApprovalsOf(campaign);
    const deferred = this.deferredUnitsOf(campaign);
    const permissionView = campaignPermissionOf(campaign);
    // W70：/api/campaign 详情与 /api/state 行共用同一派生口径（additive，旧字段保留）。
    const derived = this.derivedCampaignView(campaign);
    const archivedMeta = campaign.archived && typeof campaign.archived === "object" ? campaign.archived : null;
    const archived = campaign.archived === true || Boolean(archivedMeta) || Boolean(campaign.archivedAt) || campaign.status === "archived";
    const derivedFields = derived ? {
      schemaVersion: derived.schemaVersion,
      effectiveSchemaVersion: derived.effectiveSchemaVersion,
      blocked: derived.blocked,
      blockedReason: derived.blockedReason,
      category: derived.category,
      blockedCategory: derived.category,
      nextAction: derived.nextAction,
      nextActions: derived.nextActions,
      retryable: derived.retryable,
      blockSeq: derived.blockSeq,
      blockedAt: derived.blocked?.at || null,
      lastBlockedAt: derived.blocked?.at || null,
      blockedHistoryCount: derived.blockedHistoryCount,
      blockedHistory: projectBlockedHistory(derived.blockedHistory),
      acceptance: derived.acceptance,
      deliveryGate: derived.deliveryGate,
      canary: derived.canary,
      plan: derived.plan,
      fixRounds: derived.fixRounds,
      currentError: derived.currentError,
    } : {};
    return {
      ...summary,
      ...derivedFields,
      archived,
      archivedAt: archivedMeta?.at || campaign.archivedAt || null,
      archivedBy: archivedMeta?.by || campaign.archivedBy || null,
      archivedReason: archivedMeta?.reason || campaign.archivedReason || null,
      currentDutyCount: this.currentDutyCountOf(campaign.id),
      // 0007：停批原因结构化透出，面板详情/摘要都能按 code 呈现。
      blocked: derivedFields.blocked !== undefined ? derivedFields.blocked
        : (campaign.blocked && typeof campaign.blocked === "object" ? campaign.blocked : null),
      permission: permissionView.permission,
      permissionInferred: permissionView.inferred,
      pendingApprovals,
      openQuestions,
      deferred,
      deferredCount: deferred.length,
      attentionReasons: this.attentionReasonsOf({
        status: summary.status,
        blocked: campaign.blocked || null,
        pendingApprovals,
        openQuestions,
        deferredUnits: deferred,
      }),
      availableActions: this.availableActionsOf({
        status: summary.status,
        sessionTarget: summary.owner,
        pendingApprovals,
        openQuestions,
      }),
      autonomy: campaign.autonomy || "auto",
      supervisor: campaign.supervisor || null,
      approvalPlan: campaign.approvalPlan || null,
      // W41：纳管与影子子代理观测只读透出；旧 campaign 缺字段给 null/[]。
      adoption: campaign.adoption || null,
      attachVerification: campaign.attachVerification || null,
      observedSubagents: Array.isArray(campaign.observedSubagents) ? campaign.observedSubagents.slice(0, 50) : [],
      observedSubagentsCount: Array.isArray(campaign.observedSubagents) ? campaign.observedSubagents.length : 0,
      // 0015 B3：瞬态派工事实（旧快照缺字段为 null），不写入 campaignSummary。
      dispatch: dispatchFacts(campaign),
    };
  }

  /** 单 campaign 的窗口化读取：summary + detail + 分页拓扑；永不返回整棵树。 */
  async campaignPayload(params) {
    const id = String(params.get("id") || "");
    if (!id) return { ok: false, error: "id required", code: 400 };
    const campaign = this.engine.get(id);
    if (!campaign) return { ok: false, error: "campaign not found", code: 404 };
    const offset = Math.max(0, Number.parseInt(params.get("offset") || "0", 10) || 0);
    const limit = Math.min(200, Math.max(10, Number.parseInt(params.get("limit") || "80", 10) || 80));
    const kind = String(params.get("kind") || "");
    const status = String(params.get("status") || "");
    const q = String(params.get("q") || "").trim().toLowerCase();
    const lean = params.get("lean") === "1";
    const allNodes = asArray(campaign.nodes);
    let nodes = allNodes;
    if (kind) nodes = nodes.filter((node) => node.kind === kind);
    if (status) nodes = nodes.filter((node) => node.status === status);
    if (q) nodes = nodes.filter((node) => `${node.id} ${node.title} ${node.taskText || ""}`.toLowerCase().includes(q));
    const counts = {};
    for (const node of nodes) counts[node.status] = (counts[node.status] || 0) + 1;

    // topologySummary 永远基于全量节点；分页/过滤只影响 topology.nodes。
    const totalCounts = {};
    const kindCounts = {};
    const phaseCounts = {};
    for (const node of allNodes) {
      totalCounts[node.status] = (totalCounts[node.status] || 0) + 1;
      if (node.kind) kindCounts[node.kind] = (kindCounts[node.kind] || 0) + 1;
      const phase = node.phaseId || "unphased";
      phaseCounts[phase] = (phaseCounts[phase] || 0) + 1;
    }
    // W70：节点检查器与 /api/state、工具读同一份派生视图（只读副本，不改 campaign）。
    const derivedForPage = this.derivedCampaignView(campaign);
    const derivedNodeById = new Map(asArray(derivedForPage?.nodes).map((item) => [item.id, item]));
    const nodePage = nodes.slice(offset, offset + limit).map((node) => this.nodeView(node, {
      lean,
      campaign,
      derivedNode: derivedNodeById.get(node.id) || null,
    }));
    const page = { offset, limit, total: nodes.length, counts, hasMore: offset + limit < nodes.length };
    const topologySummary = {
      total: allNodes.length,
      counts: totalCounts,
      kinds: kindCounts,
      phases: phaseCounts,
      filtered: { total: nodes.length, counts, hasMore: page.hasMore, offset, limit },
    };

    const summary = this.campaignSummaryView(campaign);
    const constraintState = await this.constraintStateOf(id, campaign);
    const approvals = asArray(campaign.approvals)
      .filter((approval) => approval && (approval.state === "pending" || approval.state === "grant" || !approval.state));
    const detail = {
      questions: asArray(campaign.questions).slice(-50),
      reports: asArray(campaign.reports).slice(-20),
      deferredUnits: this.deferredUnitsOf(campaign),
      grants: asArray(campaign.approvals).filter((approval) => approval && approval.state === "grant").slice(-20),
      approvalRequests: asArray(campaign.approvals).slice(-50),
      approvals: approvals.slice(-20).map((approval) => ({
        requestId: approval.requestId, action: approval.action, scope: approval.scope, risk: approval.risk,
        state: approval.state || "pending", inputHash: approval.inputHash, policyVersion: approval.policyVersion,
        requestedAt: approval.requestedAt || approval.grantedAt || null,
        decidedAt: approval.decidedAt || approval.grantedAt || null,
        expiresAt: approval.expiresAt ?? null, approver: approval.approver || null,
        // W21e：审批历史归因必须透出，面板才能区分人类/自主决定；缺字段时面板会
        // 把 principalId 形式的 approver 误标成 selfDecided（D3）。
        approverKind: approval.approverKind || null,
        selfDecided: approval.selfDecided === true,
        scopeAdjusted: approval.scopeAdjusted === true,
        approvedScope: approval.approvedScope || null,
        executionRevision: approval.executionRevision || null,
        constraintRevision: approval.constraintRevision || null,
        reason: approval.reason || null,
      })),
      constraints: asArray(campaign.constraints).map((item) => constraintView(item)).filter(Boolean),
      constraintState,
      revisions: this.revisionsView(campaign, constraintState, id),
      manuals: asArray(campaign.manuals),
      manualErrors: asArray(campaign.manualErrors),
      policy: this.policyView(campaign),
      permission: summary.permission,
      permissionInferred: summary.permissionInferred,
      scorecard: campaign.scorecard || null,
      // W41：影子子代理明细（只元数据、≤50 条）供面板详情/节点升级展示。
      observedSubagents: asArray(campaign.observedSubagents).slice(0, 50),
    };

    return {
      ok: true,
      campaign: summary,
      summary,
      permission: summary.permission,
      permissionInferred: summary.permissionInferred,
      detail,
      topology: { nodes: nodePage, page, total: nodes.length },
      topologySummary,
      // ---- 兼容旧面板的顶层字段（新代码请用 summary/detail/topology）-------
      constraints: asArray(campaign.constraints),
      approvals: detail.approvals,
      events: asArray(campaign.events).slice(-40),
      autonomy: campaign.autonomy || "auto",
      supervisor: campaign.supervisor || null,
      approvalPlan: campaign.approvalPlan || null,
      questions: asArray(campaign.questions).slice(-20),
      reports: asArray(campaign.reports).slice(-20),
      deferredUnits: detail.deferredUnits,
      scorecard: campaign.scorecard || null,
      page,
      nodes: nodePage,
      ledger: (() => {
        try {
          // 面板要能读证据，不只看到序号：hash + payload 一并返回（只读、只给最近 60 条）。
          return asArray(this.engine.ledger(id)).slice(-60).map((entry) => ({
            seq: entry.seq,
            kind: entry.kind,
            at: entry.at,
            hash: entry.hash || null,
            campaignId: entry.campaignId || null,
            payload: entry.payload === undefined ? null : entry.payload,
          }));
        } catch {
          return [];
        }
      })(),
    };
  }

  policyView(campaign) {
    const policy = campaign?.policy;
    if (!policy) return null;
    return {
      autonomy: policy.autonomy ?? null,
      reportIntervalMs: policy.reportIntervalMs ?? null,
      noProgressMs: policy.noProgressMs ?? null,
      stallLimit: policy.stallLimit ?? null,
    };
  }

  /** 节点视图：只给面板需要的字段（含手册/证据/产物/实际模型/约束检查）。 */
  nodeView(node, opts = {}) {
    const envelope = node.envelope || node.result?.envelope || null;
    const lean = opts.lean === true;
    const permissionView = nodePermissionOf(node);
    return {
      id: node.id,
      kind: node.kind,
      phaseId: node.phaseId,
      permission: permissionView.permission,
      permissionInferred: permissionView.inferred,
      title: node.title,
      status: node.status,
      sessionId: node.sessionId || null,
      sessionMode: node.sessionMode || null,
      // W41：原生会话纳管节点的只读记录；run 型节点没有这两个字段。
      adoption: node.adoption && typeof node.adoption === "object" ? node.adoption : null,
      adoptedFromShadow: node.adoptedFromShadow === true,
      modeFallbackReason: node.modeFallbackReason || null,
      deps: node.deps || [],
      verifies: node.verifies || [],
      manualIds: node.manualIds || [],
      manualHash: node.manualHash || null,
      // lean=1：面板不展示手册全文，省掉每节点最多 20KB 的解析与驻留。
      ...(lean ? {} : { manualText: node.manualText ? String(node.manualText).slice(0, 20000) : null }),
      model: node.model
        ? {
          provider: node.model.provider,
          model: node.model.model,
          family: node.model.family,
          label: node.model.label || `${node.model.provider}/${node.model.model}`,
          tier: node.model.tier || null,
          roles: node.model.roles || null,
          origin: node.model.origin || null,
        }
        : null,
      provider: node.model?.provider || null,
      modelReason: node.modelReason || null,
      tokens: node.tokens || { input: 0, output: 0 },
      attempts: node.attempts || 0,
      durationMs: node.durationMs ?? null,
      startedAt: node.startedAt || null,
      endedAt: node.endedAt || null,
      writeScope: node.writeScope || null,
      summary: node.result?.summary || null,
      error: node.result?.error || null,
      stopReason: node.result?.stopReason || null,
      resultHash: node.result?.hash || null,
      envelope: this.envelopeView(envelope),
      // 业务证据（verify 的检查报告、audit 的逐项结论）不是工作区产物；
      // 单独投影，面板用「证据（报告）」展示，不与 artifacts 混为一谈。
      evidence: asArray(node.evidence || envelope?.evidence || node.result?.structured?.evidence)
        .slice(0, 20)
        .map((item) => (typeof item === "string"
          ? { title: item.slice(0, 300), hash: null }
          : {
            title: item && (item.title || item.summary || item.name || item.path) ? String(item.title || item.summary || item.name || item.path).slice(0, 300) : "证据",
            hash: item && item.hash ? String(item.hash) : null,
            bytes: Number.isFinite(item && item.bytes) ? item.bytes : null,
          })),
      artifacts: asArray(node.artifacts).map((artifact) => ({
        artifactId: artifact?.artifactId ?? null,
        workspaceId: artifact?.workspaceId ?? null,
        path: artifact?.path ?? null,
        hash: artifact?.hash ?? null,
        bytes: artifact?.bytes ?? null,
        status: artifact?.status || (artifact?.hash ? "available" : "missing"),
      })),
      constraintChecks: asArray(node.constraintChecks),
      verification: node.verification || null,
      audit: node.audit || null,
      // W70-1：旧字段 acceptance 保持原样（兼容）；新增派生验收/结论字段（additive）。
      acceptance: node.acceptance || null,
      derivedAcceptance: nodeDerivedAcceptanceOf(node, opts.campaign || null, opts.derivedNode || null),
      verdict: nodeVerdictOf(node, opts.campaign || null, opts.derivedNode || null),
      // W70-1：currentError 只表当前 failed attempt；非 failed 的旧 error 归入 lastError/retryHistory。
      currentError: nodeCurrentError(node),
      lastError: projectLastError(nodeLastError(node)),
      retryHistory: projectRetryHistory(node),
      acceptedAtVersion: node.acceptedAtVersion ?? node.acceptance?.acceptedAtVersion ?? null,
      // W68：受管 lead 团队（白名单精简投影；旧节点无团队字段→null，不报错）。
      teamRole: node.teamRole || null,
      teamSize: Number.isInteger(node.teamSize) ? node.teamSize : null,
      team: projectTeam(node.team),
    };
  }

  /** ResultEnvelope 只投影可审计字段，绝不回传原始正文。 */
  envelopeView(envelope) {
    if (!envelope || typeof envelope !== "object") return null;
    return {
      schemaVersion: envelope.schemaVersion ?? null,
      status: envelope.status ?? null,
      summary: envelope.summary ? String(envelope.summary).slice(0, 2000) : null,
      textBlob: envelope.textBlob
        ? { hash: envelope.textBlob.hash ?? null, bytes: envelope.textBlob.bytes ?? null }
        : null,
      artifacts: asArray(envelope.artifacts).map((artifact) => ({
        artifactId: artifact?.artifactId ?? null,
        workspaceId: artifact?.workspaceId ?? null,
        path: artifact?.path ?? null,
        hash: artifact?.hash ?? null,
        bytes: artifact?.bytes ?? null,
      })),
      constraintChecks: asArray(envelope.constraintChecks),
      addenda: asArray(envelope.addenda),
      actualModel: envelope.actualModel || null,
      sessionId: envelope.sessionId ?? null,
      startedAt: envelope.startedAt ?? null,
      endedAt: envelope.endedAt ?? null,
    };
  }

  // =========================================================================
  // state / seat
  // =========================================================================

  async withAttentionCounts(campaigns) {
    const out = [];
    for (const item of asArray(campaigns)) {
      if (!item || typeof item !== "object") continue;
      const needsDetail = item.openQuestions === undefined
        || item.deferred === undefined
        || item.pendingApprovals === undefined;
      let full = null;
      if (needsDetail && typeof this.engine.get === "function") {
        try {
          full = this.engine.get(item.id);
        } catch {
          full = null;
        }
      }
      const openQuestions = item.openQuestions ?? (full ? this.openQuestionsOf(full) : 0);
      const pendingApprovals = item.pendingApprovals ?? (full ? this.pendingApprovalsOf(full) : 0);
      const deferred = Array.isArray(item.deferred)
        ? item.deferred
        : (full ? this.deferredUnitsOf(full) : []);
      out.push({ ...item, openQuestions, pendingApprovals, deferred });
    }
    return out;
  }

  /** 面板读路径的「现在」（毫秒）：允许测试用 config.now 固定 24h 边界。 */
  nowMs() {
    const value = typeof this.now === "function" ? this.now() : Date.now();
    const ms = typeof value === "number" ? value : timestampMsOf(value);
    return Number.isFinite(ms) ? ms : Date.now();
  }

  /**
   * GET /api/state 的投影。
   *
   * - `scope=recent|history|all`（缺省 recent）：只过滤 `campaigns` 数组；all 返回全量。
   *   `counts/usage/queue/attention/seat` 仍按**全量**统计（旧面板/seat 徽标兼容），
   *   过滤后的数量用 `count`，全量分母用 `total`，另有 `scopeCounts`。
   * - `supervisor=<sessionId|unbound|s:…>`：按 campaign 顶层 `supervisor` 过滤。
   * - `supervisors`：监工分组（key/agent/短 session/recent+history 计数 + 未绑定组）。
   * - `ledger`：最近 `limit`（缺省/上限 100）条 `{seq,kind,at,hash,campaignId,payload}`，
   *   payload 原样可读；`verified` 来自 `engine.verifyLedger()/store.verify().ok`。
   */
  readRuntimeInfo() {
    try {
      if (typeof this.runtimeInfo === "function") return this.runtimeInfo();
      if (this.runtimeInfo && typeof this.runtimeInfo === "object") return this.runtimeInfo;
      return buildRuntimeInfo({
        version: this.config.version || null,
        home: this.config.home ?? null,
        stateDir: this.config.stateDir ?? null,
        instanceId: this.config.instanceId || "default",
      });
    } catch {
      return buildRuntimeInfo({ version: this.config.version || null });
    }
  }

  async refreshNativeSubagents() {
    try {
      if (this.nativeSubagents && typeof this.nativeSubagents.refresh === "function") await this.nativeSubagents.refresh();
    } catch (error) {
      this.logger(`native subagents refresh failed: ${String(error?.message || error).slice(0, 200)}`);
    }
  }

  /** 每个 active primary 项目负责人的只读原生子代理投影；旧调用无 tracker 时按「未知」降级（不是 0）。 */
  nativeSubagentView(projectOwnerSessionId) {
    try {
      if (this.nativeSubagents && typeof this.nativeSubagents.view === "function") {
        return this.nativeSubagents.view(projectOwnerSessionId);
      }
    } catch (error) {
      this.logger(`native subagents view failed: ${String(error?.message || error).slice(0, 200)}`);
    }
    return {
      status: "unknown", reason: "native_unavailable", observedAt: null, ttlMs: null,
      residentCount: null, executingCount: null, nodes: [],
    };
  }

  /** /api/state 的价值观投影：旧引擎桩没有该方法时返回 null；任何内部异常都降级为 null，不拖垮状态加载。 */
  valuesView() {
    if (typeof this.engine.valuesState !== "function") return null;
    try {
      const snapshot = this.engine.valuesState();
      return snapshot && typeof snapshot === "object" ? snapshot : null;
    } catch {
      return null;
    }
  }

  /** /api/state 的常驻红线投影：旧引擎桩没有该方法时返回 null；异常降级为 null。 */
  standingRulesView() {
    if (typeof this.engine.standingRulesState !== "function") return null;
    try {
      const snapshot = this.engine.standingRulesState();
      return snapshot && typeof snapshot === "object" ? snapshot : null;
    } catch {
      return null;
    }
  }

  async state(searchParams = null) {
    return this.stateCore(searchParams);
  }

  /**
   * /api/state 的完整只读状态构建（兼容旧契约：全部字段原样保留）。
   * 新端点 /api/workbench、/api/workbench/project、/api/workbench/seat 共用这一份构建，
   * 再从中派生瘦身载荷，保证 counts/attention/seats 与 /api/state 永远同源。
   */
  async stateCore(searchParams = null, options = {}) {
    await this.refreshNativeSubagents();
    const params = searchParams instanceof URLSearchParams
      ? searchParams
      : new URLSearchParams(searchParams || "");
    const opts = options && typeof options === "object" ? options : {};
    const scope = typeof opts.scope === "string" ? opts.scope : normalizeStateScope(params.get("scope"));
    const supervisorFilter = Object.prototype.hasOwnProperty.call(opts, "supervisorFilter")
      ? opts.supervisorFilter
      : normalizeSupervisorFilter(params.get("supervisor"));
    const now = this.nowMs();
    // W70-2：归档是纯人类收纳维度。默认 /api/state 只返回未归档；显式 includeArchived=1 才附带归档行。
    // dashboard/attention/counts/usage/queue/supervisors 一律只按未归档活动集合计算。
    const includeArchivedRaw = String(params.get("includeArchived") ?? params.get("archived") ?? "").toLowerCase();
    const includeArchived = typeof opts.includeArchived === "boolean"
      ? opts.includeArchived
      : (includeArchivedRaw === "1" || includeArchivedRaw === "true" || includeArchivedRaw === "yes");
    let listed = [];
    try {
      listed = await this.engine.list({ includeArchived: true });
    } catch {
      listed = await this.engine.list();
    }
    // W41：state 列表也透出影子明细（observedSubagents 为数组；兼容旧字段
    // observedSubagentsUnmanaged 仍表示「有影子」，数量另见 observedSubagentsCount）。
    const allListed = await this.withAttentionCounts(
      (Array.isArray(listed) ? listed : []).map((item) => projectStateRow(this, item)),
    );
    const active = allListed.filter((item) => !item.archived);
    const all = active;
    const archivedCount = allListed.length - active.length;
    const campaignPool = includeArchived ? allListed : active;
    const campaigns = campaignPool.filter((item) => {
      if (!item || typeof item !== "object") return false;
      // 归档行只在显式 includeArchived=1 且 scope/supervisor 过滤命中时出现；默认 scope 的计数不含归档。
      if (item.archived && !includeArchived) return false;
      if (scope !== "all" && campaignScopeOf(item, { now }) !== scope) return false;
      if (supervisorFilter && supervisorKeyOf(item) !== supervisorFilter) return false;
      return true;
    });
    const manuals = (this.engine.manuals?.list() || []).map((item) => ({ id: item.id, role: item.role, version: item.version, origin: item.origin }));
    const usage = all.reduce((acc, item) => ({
      input: acc.input + (item.tokens?.input || 0),
      output: acc.output + (item.tokens?.output || 0),
    }), { input: 0, output: 0 });
    const counts = {};
    for (const item of all) counts[item.status] = (counts[item.status] || 0) + 1;
    const pendingApprovals = all.reduce((sum, item) => sum + (item.pendingApprovals || 0), 0);
    const openQuestions = all.reduce((sum, item) => sum + (item.openQuestions || 0), 0);
    const deferred = all.reduce((sum, item) => sum + asArray(item.deferred).length, 0);
    const attention = {
      pendingApprovals,
      openQuestions,
      deferred,
      actionable: pendingApprovals + openQuestions,
      awaitingHuman: all.filter((item) => item.status === "awaiting-human").length,
      blocked: all.filter((item) => item.status === "blocked").length,
    };
    const scopeCounts = scopeCountsOf(all, { now });
    // 归档是纯人类收纳维度：只影响展示（面板默认隐藏），不参与 counts/attention/queue 分母。
    const archivedSupervisors = this.archive.archived;
    // W59：隐藏表每次现读（文件很小），多实例/手工改动无需重启即可生效；损坏按空表并标 corrupt。
    const uiHiddenNow = this.reloadUiHidden();
    const supervisors = supervisorsView(all, { now }).map((group) => ({
      ...group,
      archived: Boolean(archivedSupervisors[group.key]),
    }));
    const ledgerLimit = normalizeLedgerLimit(params.get("limit"));
    let ledgerEntries = [];
    try {
      ledgerEntries = typeof this.engine.ledger === "function" ? asArray(this.engine.ledger()) : [];
    } catch {
      ledgerEntries = [];
    }
    const ledger = ledgerView(ledgerEntries, { limit: ledgerLimit });
    const projectOwners = this.projectOwnersView();
    const workspaces = await this.listWorkspaces();
    const registeredWorkspaceIds = await this.registeredWorkspaceIdSet();
    // 0044 S1：统一 WorkCard/ProjectCard 投影（纯函数，失败降级为 null，不拖垮旧 /api/state）。
    const workbench = this.workbenchView({
      campaigns, now, projectOwners, workspaces, registeredWorkspaceIds,
      hiddenProjects: uiHiddenNow.hiddenProjects || {},
    });
    // 账本链不需要每个请求重验：按（长度 + 头 hash）缓存 proof，账本不变时零成本。
    const head = ledgerEntries.length ? (ledgerEntries[ledgerEntries.length - 1] || {}).hash || null : null;
    const cacheKey = ledgerEntries.length + ":" + String(head);
    let verified = false;
    try {
      // 账本链含数万条哈希与数百证据文件（全量 verify 约 1 秒同步磁盘/CPU）。相同键直接复用；
      // 账本追加导致键变化时，30 秒 TTL 内的角标校验仍复用最近结果，绝不在每次 6s 轮询里同步全链重算阻塞宿主事件循环。
      if (this._ledgerProof && (this._ledgerProof.key === cacheKey || (now - this._ledgerProof.at < 30_000))) {
        verified = this._ledgerProof.ok === true;
      } else {
        const proof = typeof this.engine.verifyLedger === "function" ? this.engine.verifyLedger() : null;
        verified = Boolean(proof && proof.ok === true);
        this._ledgerProof = { key: cacheKey, ok: verified, at: now };
      }
    } catch {
      verified = false;
    }
    return {
      ok: true,
      version: this.config.version || null,
      route: this.path,
      scope,
      supervisor: supervisorFilter,
      campaigns,
      count: campaigns.length,
      total: includeArchived ? allListed.length : active.length,
      activeTotal: active.length,
      archivedCount,
      includeArchived,
      scopeCounts,
      supervisors,
      archivedSupervisors,
      supervisorArchiveCorrupt: this.archive.corrupt === true,
      // W59：面板事业群软隐藏表（人类在 UI 里「删除/恢复」的事实）；与 DSH 工作区注册无关。
      hiddenWorkspaces: { ...uiHiddenNow.hidden },
      // 项目卡 UI 删除表：仅过滤此 state 的工作台投影，业务载体/团队/账本原样保留。
      hiddenProjects: { ...(uiHiddenNow.hiddenProjects || {}) },
      uiHiddenCorrupt: uiHiddenNow.corrupt === true,
      ledger,
      ledgerTotal: ledgerEntries.length,
      ledgerLimit,
      verified,
      counts,
      usage,
      settings: { policyVersion: "v2" },
      models: this.engine.catalog.length,
      manuals,
      // 六条价值观运行期覆盖层（内置默认或人类保存的自定义卡片）；旧引擎桩没有该投影时为 null。
      values: this.valuesView(),
      // 常驻红线运行期人类覆盖层（内置默认或保存的标题/原文）；旧引擎桩没有该投影时为 null。
      standingRules: this.standingRulesView(),
      queue: all
        .filter((item) => item.status === "awaiting-human"
          || (item.pendingApprovals || 0) > 0
          || (item.openQuestions || 0) > 0)
        .map((item) => ({
          id: item.id,
          objective: item.objective,
          pendingApprovals: item.pendingApprovals || 0,
          openQuestions: item.openQuestions || 0,
          deferred: asArray(item.deferred),
          stage: item.stage,
        })),
      attention,
      // 0015 D：经营口径由 engine.list() 的只读摘要现算（不读全量 campaign、不落盘）。
      // all 就是本轮 list() 的投影（补了 observedSubagents 等只读字段），不重复调用 list()。
      economy: economyView(all),
      seat: {
        pendingApprovals,
        openQuestions,
        actionable: attention.actionable,
        campaigns: all.length,
      },
      defaultModel: await this.defaultModel(),
      workspaces,
      runner: this.engine.runner?.stats ?? null,
      // 0012 §6/§5：项目负责人名册与 duty 队列只读投影（面板红点/分诊用，缺省也不报错）。
      projectOwners,
      duty: this.dutyView(),
      capacity: typeof this.engine.capacitySnapshot === "function" ? this.engine.capacitySnapshot() : null,
      // W71：运行时自检只读投影（版本/defaultsVersion/capabilities/skill 状态）；复用 /api/state，不新增端点。
      runtime: this.readRuntimeInfo(),
      // 0020 W65B：人类委托人决策台只读投影（never-throw；旧引擎/桩没有该方法时为 null，其它字段不变）。
      decisionDesk: decisionDeskView(this.engine, {
        now,
        scope,
        campaignIds: campaigns.filter((item) => !item.archived).map((item) => item.id),
        supervisor: supervisorFilter || null,
      }),
      // 0044 S1：项目工作台统一投影。旧字段全部保留；tasks 是 workCards 的同源别名。
      workbench,
      workCards: workbench ? workbench.workCards : [],
      tasks: workbench ? workbench.tasks : [],
      projects: workbench ? workbench.projects : [],
    };
  }

  /**
   * 工作台首屏只读端点载荷：长跑审计视角只展示项目级事实（项目负责人、
   * 项目目标、北极星、漏斗、过程指标）。数据来自负责人名册/项目种子/指标与
   * 工作区注册表，不调用 stateCore，不逐条加载 campaign，也不构建 workCards；
   * 项目详情与任务证据按需走 /api/workbench/project。
   */
  async workbenchLeanPayload() {
    return buildWorkbenchLeanPayload(this);
  }

  /**
   * 单项目完整详情：id 必须能在本次可见投影里找到；缺失/非法与已隐藏/不存在都不得泄漏业务载荷。
   * 返回值为 {status, payload} 由路由直接 send。
   */
  async workbenchProjectPayload(searchParams = null) {
    const params = searchParams instanceof URLSearchParams
      ? searchParams
      : new URLSearchParams(searchParams || "");
    const rawId = params.get("id");
    const id = typeof rawId === "string" ? rawId.trim() : "";
    if (!id || id.length > 1024 || /[\u0000-\u001f\u007f]/.test(id)) {
      return workbenchNotFound(422, "invalid_project_id", "缺少或非法的项目 id");
    }
    const full = await this.stateCore(null, { scope: "all", supervisorFilter: null, includeArchived: false });
    const projects = full.workbench && Array.isArray(full.workbench.projects) ? full.workbench.projects : [];
    const project = projects.find((item) => item && item.id === id) || null;
    if (!project) {
      return workbenchNotFound(404, "project_not_found", "项目不存在或已隐藏");
    }
    return {
      status: 200,
      payload: {
        ok: true,
        version: full.version || null,
        route: full.route || null,
        generatedAt: full.workbench?.generatedAt || new Date().toISOString(),
        project,
      },
    };
  }

  /** 面板座位角标轮询端点：极小载荷，与 /api/workbench 首屏同源。 */
  async workbenchSeatPayload() {
    return buildWorkbenchSeatPayload(this);
  }

  /**
   * 0044 S1 统一工作投影：合并现有 campaign、常驻团队名册/assignment、团队汇报 journal 与
   * 旧任务只读行。纯只读，不写状态；任一步失败都返回 null 由调用方降级。
   */
  workbenchView({ campaigns = [], now = null, projectOwners = null, workspaces = [], hiddenProjects = {}, registeredWorkspaceIds = null } = {}) {
    try {
      let teams = [];
      try {
        if (this.engine && this.engine.teamRoster && typeof this.engine.teamRoster.list === "function") {
          teams = this.engine.teamRoster.list();
        } else if (this.engine && typeof this.engine.teamList === "function") {
          teams = this.engine.teamList();
        }
      } catch { teams = []; }
      let teamReports = [];
      try {
        const dir = peerJournalDir(this.engine, this.config?.stateDir ?? null);
        if (dir) teamReports = readTeamReportJournal(teamReportJournalPath(dir));
      } catch { teamReports = []; }
      let metrics = [];
      let projectSeeds = [];
      try {
        const rawMetrics = this.engine && typeof this.engine.workMetrics === "function"
          ? this.engine.workMetrics()
          : this.engine?.workMetrics;
        if (Array.isArray(rawMetrics)) metrics = rawMetrics;
        else if (rawMetrics && typeof rawMetrics === "object") {
          if (Array.isArray(rawMetrics.metrics)) metrics = rawMetrics.metrics;
          if (Array.isArray(rawMetrics.projects)) projectSeeds = rawMetrics.projects;
        }
      } catch { metrics = []; projectSeeds = []; }
      const projection = buildWorkProjection({
        campaigns: Array.isArray(campaigns) ? campaigns : [],
        teams: Array.isArray(teams) ? teams : [],
        teamReports: Array.isArray(teamReports) ? teamReports : [],
        metrics: Array.isArray(metrics) ? metrics : [],
        projects: Array.isArray(projectSeeds) ? projectSeeds : [],
        legacyTasks: Array.isArray(this.legacyTaskView) ? this.legacyTaskView : [],
        projectOwners: projectOwners && typeof projectOwners === "object" ? projectOwners : null,
        workspaces: Array.isArray(workspaces) ? workspaces : [],
        now: now ?? this.nowMs(),
      });
      // 0045：三参归一 —— 隐藏表按稳定项目 UUID 生效，避免旧路径 id/同名项目误过滤。
      const filtered = excludeHiddenProjects(projection, hiddenProjects, workspaces);
      // 项目并行度投影只附给真实注册项目（稳定 workspaceId）：旧路径型/未注册/缺失注册表时不伪造可配置。
      if (filtered && typeof this.engine?.projectTeamCapacity === "function") {
        for (const project of (Array.isArray(filtered.projects) ? filtered.projects : [])) {
          if (!project || typeof project !== "object") continue;
          const wsId = typeof project.workspaceId === "string"
            ? normalizeProjectParallelismWorkspaceId(project.workspaceId)
            : null;
          if (!wsId || !(registeredWorkspaceIds instanceof Set) || !registeredWorkspaceIds.has(wsId)) continue;
          try {
            const capacity = this.engine.projectTeamCapacity(wsId);
            if (!capacity || typeof capacity !== "object") continue;
            project.projectCapacity = {
              ...capacity, workspaceId: wsId, editable: capacity.status === "state_invalid" ? false : true,
            };
          } catch { /* 容量投影失败不拖垮工作台；UI 按未提供处理 */ }
        }
      }
      return filtered;
    } catch (error) {
      this.logger(`workbench projection failed: ${String(error?.message || error).slice(0, 200)}`);
      return null;
    }
  }

  /**
   * 项目负责人名册视图（0012 §6）。
   *
   * 名册是运行期状态（`~/.dsh/storages/agent-cluster/project-owners.json`），引擎没加载或
   * 版本过旧时退化为空名册，面板照常渲染（不因为新字段让整页 500）。
   */
  projectOwnersView() {
    try {
      if (typeof this.engine.projectOwnersView !== "function") {
        return { version: 1, epoch: 0, seq: 0, workspaces: [], counters: null };
      }
      const view = this.engine.projectOwnersView();
      if (!view || typeof view !== "object" || !Array.isArray(view.workspaces)) return view;
      // W72：只在 active primary 上附原生子代理只读投影；不改 engine 的 projectOwnersView 口径与旧字段。
      return {
        ...view,
        workspaces: view.workspaces.map((ws) => {
          const primary = ws && typeof ws === "object" ? ws.primary : null;
          if (!primary || typeof primary !== "object" || String(primary.state || "") !== "active") return ws;
          return { ...ws, primary: { ...primary, nativeSubagents: this.nativeSubagentView(primary.sessionId) } };
        }),
      };
    } catch (error) {
      return {
        version: 1,
        epoch: 0,
        seq: 0,
        workspaces: [],
        counters: null,
        error: String(error?.message || error).slice(0, 200),
      };
    }
  }

  /**
   * duty 队列视图（0012 §5）：只透出计数 + 未结案条目的可读摘要。
   * 不带 hash 链接、不带 payload 原文里的敏感字段（payload 只留 kind/revision/优先级）。
   */
  dutyView() {
    try {
      const queue = this.engine?.duty;
      if (!queue || typeof queue.list !== "function") {
        return { counts: null, items: [], closed: [], closedCount: 0, closedLimit: 50, closedTruncated: false, tickSeq: null };
      }
      const all = asArray(queue.list());
      const activeStates = ["open", "sent", "escalated"];
      const closedStates = ["acked", "closed", "resolved", "retracted", "done", "cancelled"];
      const items = all
        .filter((item) => item && activeStates.includes(item.state))
        .slice(0, 200)
        .map((item) => ({
          id: item.id,
          kind: item.kind,
          state: item.state,
          priority: item.priority,
          workspaceId: item.workspaceId || null,
          campaignId: item.campaignId || null,
          revision: item.revision ?? null,
          attempts: item.attempts ?? 0,
          createdAt: item.createdAt || null,
          dueAt: item.dueAt || null,
          payload: item.payload && typeof item.payload === "object" ? item.payload : null,
        }));
      // duty 只存 payloadHash，不存 payload 原文；面板要「一键确认已读」需要 reportId，
      // 这里在投影层按 campaign 现查，不回写队列、不泄露其他敏感字段。
      for (const item of items) {
        if (item.payload && typeof item.payload === "object") continue;
        if (item.kind !== "p0.unacked" || !item.campaignId) continue;
        try {
          const campaign = this.engine.store.getCampaign(item.campaignId);
          const p0 = (campaign?.reports || []).filter((r) => r && r.kind === "p0" && r.ackState === "unacked").pop();
          if (p0) item.payload = { reportId: p0.id || null, ackDeadline: p0.ackDeadline || null };
        } catch (error) { /* 缺 campaign 时保持 null，面板降级为必须进详情 */ }
      }
      // W70-1：显式只读闭环视图（acked/resolved 等），只读摘要字段；不参与 items、
      // 不写队列、不提供任何复活/审批后门；重复读取不改变 duty 状态。
      const timeOf = (item) => {
        const parsed = Date.parse(item.resolvedAt || item.closedAt || item.ackedAt || item.updatedAt || item.createdAt || "");
        return Number.isFinite(parsed) ? parsed : 0;
      };
      const closedRaw = all
        .filter((item) => item && closedStates.includes(item.state))
        .sort((a, b) => timeOf(b) - timeOf(a) || String(b.id || "").localeCompare(String(a.id || "")));
      const closed = closedRaw.slice(0, 50).map((item) => ({
        id: item.id || null,
        kind: item.kind || null,
        state: item.state || null,
        priority: item.priority ?? null,
        workspaceId: item.workspaceId || null,
        campaignId: item.campaignId || null,
        revision: item.revision ?? null,
        attempts: item.attempts ?? 0,
        createdAt: item.createdAt || null,
        updatedAt: item.updatedAt || null,
        dueAt: item.dueAt || null,
        ackDeadline: item.ackDeadline || item.dueAt || null,
        resolvedBy: typeof item.resolvedBy === "string" ? item.resolvedBy : null,
        resolvedAt: item.resolvedAt || item.closedAt || item.ackedAt || null,
        resolvedReason: typeof item.resolvedReason === "string" ? item.resolvedReason : null,
        softAckAt: item.softAckAt || null,
        payload: null,
      }));
      return {
        counts: typeof queue.counts === "function" ? queue.counts() : null,
        tickSeq: queue.tickSeq ?? null,
        items,
        closed,
        closedCount: closedRaw.length,
        closedLimit: 50,
        closedTruncated: closedRaw.length > 50,
      };
    } catch (error) {
      return {
        counts: null, items: [], closed: [], closedCount: 0, closedLimit: 50, closedTruncated: false,
        tickSeq: null, error: String(error?.message || error).slice(0, 200),
      };
    }
  }

  /**
   * 全量已注册工作区 id 集合（供工作台判定「真实项目」能否配置并行度）；不可用返回 null，
   * 调用方不得把不完整/缺失的注册表当作可配置依据。
   */
  async registeredWorkspaceIdSet() {
    try {
      const registry = this.ctx?.get?.("workspaceRegistry");
      if (!registry || typeof registry.list !== "function") return null;
      const list = registry.list();
      if (!Array.isArray(list)) return null;
      const ids = new Set();
      for (const item of list) {
        if (item && typeof item.id === "string" && item.id.trim()) ids.add(item.id);
      }
      return ids;
    } catch {
      return null;
    }
  }

  /** 可选工作区（供面板「新建任务」选目标；只暴露 id/标题/路径/状态）。 */
  async listWorkspaces() {
    try {
      const registry = this.ctx?.get?.("workspaceRegistry");
      if (!registry || typeof registry.list !== "function") return [];
      return workspaceDisplayRows(registry, registry.list());
    } catch {
      return [];
    }
  }

  async defaultModel() {
    const service = this.ctx?.get?.("agentDefaultModel");
    if (!service) return null;
    try {
      const selection = await service.currentSelection();
      return selection ? { provider: selection.provider, model: selection.model, reasoningEffort: selection.reasoningEffort } : null;
    } catch {
      return null;
    }
  }

  async modelsPayload() {
    try {
      await this.engine.refreshCatalog();
    } catch {
      /* 目录不可用时仍返回覆盖表 */
    }
    const llm = this.ctx?.get?.("llm");
    const providers = [];
    if (llm) {
      try {
        for (const provider of await llm.listProviders()) {
          let models = [];
          try {
            models = await llm.listModels(provider.id);
          } catch {
            models = [];
          }
          providers.push({ id: provider.id, name: provider.name, models });
        }
      } catch {
        /* catalog 为空时面板只显示覆盖表 */
      }
    }
    return {
      ok: true,
      catalog: this.engine.catalog.map((model) => describeForPanel(model)),
      overrides: this.engine.overrides,
      sources: this.engine.catalogSources,
      errors: this.engine.catalogErrors,
      dsh: providers,
      defaultModel: await this.defaultModel(),
    };
  }

  // =========================================================================
  // 响应工具
  // =========================================================================

  /** engine 结果映射：ok 原样 200；失败按 error 文本给 404/409/422 与稳定 code。 */
  resultStatus(result, fallback = 422) {
    const explicit = Number(result?.status);
    if (Number.isInteger(explicit) && explicit >= 400 && explicit <= 599) return explicit;
    const message = String(result?.error || "");
    if (/not found/i.test(message)) return 404;
    if (/conflict|stale|mismatch|already|superseded/i.test(message)) return 409;
    return fallback;
  }

  respond(res, result, fallback = 422, passThrough = null) {
    if (result && result.ok === true) return this.send(res, 200, result);
    const status = this.resultStatus(result, fallback);
    const code = (typeof result?.code === "string" && result.code)
      ? result.code
      : (status === 404 ? "not_found" : (status === 409 ? "conflict" : "invalid_request"));
    const payload = { ok: false, code, error: String(result?.error || "操作失败") };
    if (result?.details !== undefined) payload.details = result.details;
    if (Array.isArray(passThrough) && result && typeof result === "object") {
      for (const field of passThrough) {
        if (result[field] !== undefined) payload[field] = result[field];
      }
    }
    return this.send(res, status, payload);
  }

  sendPayload(res, payload) {
    const status = Number.isInteger(payload?.status) ? payload.status : 200;
    const body = { ...payload };
    delete body.status;
    return this.send(res, status, body);
  }

  async readJson(req) {
    try {
      return await this.readBody(req);
    } catch (error) {
      if (error?.message === "body too large") {
        throw httpError(413, "body_too_large", "请求体超过 512KiB");
      }
      throw httpError(400, "invalid_json", "请求体不是合法 JSON");
    }
  }

  readBody(req) {
    return new Promise((resolve, reject) => {
      const chunks = [];
      let size = 0;
      req.on("data", (chunk) => {
        size += chunk.length;
        if (size > 512 * 1024) {
          reject(new Error("body too large"));
          req.destroy();
          return;
        }
        chunks.push(chunk);
      });
      req.on("end", () => {
        try {
          const text = Buffer.concat(chunks).toString("utf8");
          resolve(text ? JSON.parse(text) : null);
        } catch (error) {
          reject(error);
        }
      });
      req.on("error", reject);
    });
  }

  send(res, status, payload) {
    // 失败体带契约字段 status（rest-api.md §5 / tool-schemas.md）：HTTP 码之外
    // body 里也保留稳定数值，客户端/账本回放不依赖 HTTP 语义。成功体不额外注入，
    // 避免与业务 status（如 campaign.status 字符串）混淆。
    const body = JSON.stringify(
      payload && typeof payload === "object" && !Array.isArray(payload)
        && payload.ok === false && payload.status === undefined
        ? { ...payload, status }
        : payload,
    );
    res.writeHead(status, {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
    });
    res.end(body);
  }
}

export function describeForPanel(model) {
  const key = `${model.provider}/${model.model}`;
  return {
    key,
    provider: model.provider,
    id: model.model,
    name: model.name || model.model,
    family: model.family,
    tier: model.tier || null,
    roles: model.roles === "all" ? "all" : model.roles || null,
    origin: model.origin || "platform",
    capabilities: model.capabilities,
    contextLimit: model.contextWindow,
    costPerUnit: model.costTier,
    latencyTier: model.latencyTier,
    maxParallel: model.maxParallel,
    available: model.available,
    toolAllowed: model.toolAllowed,
    dataAllowed: model.dataAllowed,
    evidence: (model.evidence || []).slice(0, 6),
  };
}
