/**
 * 0045 §6 — 跨工作区特殊临时会话。只有当前 primary 项目负责人可以显式传 workspaceId 发起；
 * 目标区已有在岗项目负责人时拒绝并指回 cluster_peer_send（由对方本地创建）。目标区确无项目负责人且确实需当地
 * 完成时，才创建一个原生会话（归属目标工作区、显示在目标区侧边栏）：
 *   - 字段 objective/reason/writeScope/expiresAt/sponsor 全部校验；
 *   - 默认只读；writeScope 必须落在目标工作区内（realpath 校验，防 ../ 与符号链接逃逸）；
 *   - 单次任务、限时（到期自动停止并降回只读）、不占常驻团队名额、不写项目负责人 primary 名册；
 *   - 结果回传来源项目负责人（engine.steerSession，失败时退回 sessionController.prompt；按真实回执判定并遵循停机抑制）。
 * 状态独立存 `<实例目录>/temp-workspace-sessions.json`，不触碰 project-owners.json / 团队台账 / campaign 台账；
 * 到期与结果回传由 engine supervisor tick 调用 tick(now) 驱动。
 */
import fs from "node:fs";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";

import { applyNodePermission } from "./runner.js";
import { applyNodeSurface, NODE_DENIED_TOOLS } from "./node-surface.js";
import { readNativeSessionFacts } from "./native-sessions.js";
import { workspaceMainDirectory } from "./workspace-path.js";
import { resolvedAgentOf } from "./host-results.js";
import { promptDeliveryRejected } from "./session-wake.js";

export const TEMP_SESSION_FILE = "temp-workspace-sessions.json";
export const TEMP_SESSION_VERSION = 1;
export const TEMP_SESSION_MAX_TTL_MS = 24 * 60 * 60 * 1000;
/** 临时会话「创建中」pending 标记的最长存活时间：覆盖 controller.create → 权限/工具面 → 落盘整段。 */
export const TEMP_SESSION_PENDING_CREATE_TTL_MS = 30_000;
const MAX_OBJECTIVE = 2000;
const MAX_REASON = 1000;
const MAX_SPONSOR = 200;
const MAX_SCOPE_ENTRIES = 20;
const MAX_SCOPE_TEXT = 500;
const MAX_RESULT_TEXT = 16000;

const ALLOWED_FIELDS = new Set([
  "action", "workspaceId", "objective", "reason", "writeScope", "expiresAt", "sponsor",
]);

function shortError(error) {
  return String((error && error.message) || error || "unknown").slice(0, 300);
}
function sponsorSuppressed(engine, sessionId, sourceKind) {
  if (!String(sourceKind || "").startsWith("plugin-")) return false;
  try { return typeof engine?.isProjectOwnerStoodDown === "function" && engine.isProjectOwnerStoodDown(sessionId) === true; } catch { return false; }
}
async function promptSponsorForResult(controller, sessionId, text) {
  try {
    const response = await controller.prompt({ sessionId, requestId: randomUUID(), content: [{ type: "text", text }], mode: "queue" }, new AbortController().signal);
    if (!promptDeliveryRejected(response)) return { delivered: true, via: "sessionController.prompt" };
    return { delivered: false, reason: `prompt:${String(response.error || response.reason || "rejected").slice(0, 200)}` };
  } catch (error) { return { delivered: false, reason: `prompt:${shortError(error)}` }; }
}
function nonEmptyString(value) {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed || null;
}

function isoNow(ms) {
  return new Date(ms).toISOString();
}

function sha256(text) {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

function tempFailure(code, status, error, { field = null, nextAction = null } = {}) {
  return {
    ok: false,
    code,
    status,
    error,
    ...(field ? { field } : {}),
    nextAction: nextAction || {
      owner: "agent",
      verb: "fix_fields",
      text: "按 error 补齐/修正跨区特殊临时会话字段后再试；被拒时未创建任何会话。",
    },
  };
}

/** 从 exec.agent 取真实调用者会话 id（与 tools.js 同口径；不信参数自述）。 */
export function callerSessionIdOf(agent) {
  if (!agent || typeof agent !== "object") return null;
  for (const candidate of [agent.sessionId, agent.session?.sessionId]) {
    if (typeof candidate === "string" && candidate.trim() && candidate.length <= 200) return candidate.trim();
  }
  if (typeof agent.id === "string" && agent.id.trim() && agent.id.length <= 200) return agent.id.trim();
  const nested = agent.session && typeof agent.session.id === "string" ? agent.session.id.trim() : "";
  return nested && nested.length <= 200 ? nested : null;
}

/**
 * 校验跨区临时会话请求字段（纯函数，无 IO）。
 * 成功返回 {ok:true, value:{action, workspaceId, objective, reason, writeScope, expiresAt, expiresAtMs, sponsor}}。
 */
export function validateTempSessionRequest(rawArgs, { now = Date.now(), maxTtlMs = TEMP_SESSION_MAX_TTL_MS } = {}) {
  const args = rawArgs && typeof rawArgs === "object" && !Array.isArray(rawArgs) ? rawArgs : {};
  const nowMs = typeof now === "number" ? now : Date.now();
  const unknown = Object.keys(args).filter((key) => args[key] !== undefined && !ALLOWED_FIELDS.has(key));
  if (unknown.length) {
    return tempFailure(
      "TEMP_SESSION_INVALID_ARGUMENT", 422,
      `跨区特殊临时会话不接受字段 ${unknown.join("、")}；只接受 workspaceId/objective/reason/writeScope/expiresAt/sponsor。它是单次任务，不接受 goal/doneWhen/boundary/items/teamId/planId 或任何团队/调度参数。`,
      { field: unknown[0], nextAction: {
        owner: "agent", verb: "fix_fields",
        text: "删掉不支持的任务/团队/构型字段。跨区临时会话只传 workspaceId、objective、reason、writeScope、expiresAt、sponsor；要在目标区成立团队或管理工作，先联系该区项目负责人。",
      } },
    );
  }
  const workspaceId = nonEmptyString(args.workspaceId);
  if (!workspaceId || workspaceId.length > 200) {
    return tempFailure("TEMP_SESSION_WORKSPACE_REQUIRED", 422, "workspaceId 必填：显式指定目标工作区 id；不允许隐式跨区或回落本地工作区。", { field: "workspaceId" });
  }
  const objective = nonEmptyString(args.objective);
  if (!objective) return tempFailure("TEMP_SESSION_OBJECTIVE_REQUIRED", 422, "objective 必填：写清这次在当地要达成的结果。", { field: "objective" });
  if (objective.length > MAX_OBJECTIVE) return tempFailure("TEMP_SESSION_OBJECTIVE_TOO_LONG", 422, `objective 过长（≤${MAX_OBJECTIVE} 字）。`, { field: "objective" });
  const reason = nonEmptyString(args.reason);
  if (!reason) return tempFailure("TEMP_SESSION_REASON_REQUIRED", 422, "reason 必填：写清为什么必须在目标工作区当地完成（而不是在来源区做）。", { field: "reason" });
  if (reason.length > MAX_REASON) return tempFailure("TEMP_SESSION_REASON_TOO_LONG", 422, `reason 过长（≤${MAX_REASON} 字）。`, { field: "reason" });
  const sponsor = nonEmptyString(args.sponsor);
  if (!sponsor) return tempFailure("TEMP_SESSION_SPONSOR_REQUIRED", 422, "sponsor 必填：发起这次临时会话的来源项目负责人会话 id，必须等于调用者真实会话。", { field: "sponsor" });
  if (sponsor.length > MAX_SPONSOR) return tempFailure("TEMP_SESSION_SPONSOR_INVALID", 422, `sponsor 过长（≤${MAX_SPONSOR} 字）。`, { field: "sponsor" });
  const rawExpires = args.expiresAt;
  if (rawExpires === undefined || rawExpires === null || (typeof rawExpires === "string" && !rawExpires.trim())) {
    return tempFailure("TEMP_SESSION_EXPIRES_REQUIRED", 422, "expiresAt 必填：限时临时会话必须写明到期时间（ISO-8601）。", { field: "expiresAt" });
  }
  if (typeof rawExpires !== "string") {
    return tempFailure("TEMP_SESSION_EXPIRES_INVALID", 422, "expiresAt 必须是 ISO-8601 时间字符串。", { field: "expiresAt" });
  }
  const expiresAtMs = Date.parse(rawExpires);
  if (!Number.isFinite(expiresAtMs)) {
    return tempFailure("TEMP_SESSION_EXPIRES_INVALID", 422, "expiresAt 不是合法时间（需 ISO-8601 且可解析）。", { field: "expiresAt" });
  }
  if (expiresAtMs <= nowMs) {
    return tempFailure("TEMP_SESSION_EXPIRES_IN_PAST", 422, "expiresAt 必须晚于当前时间；已过期的窗口不能创建临时会话。", { field: "expiresAt" });
  }
  if (expiresAtMs - nowMs > maxTtlMs) {
    return tempFailure("TEMP_SESSION_TTL_TOO_LONG", 422, `expiresAt 超过允许的最长时限（${Math.round(maxTtlMs / 3600000)} 小时）；请缩短时限后重试。`, { field: "expiresAt" });
  }

  let rawScope;
  if (args.writeScope === undefined || args.writeScope === null) rawScope = [];
  else if (typeof args.writeScope === "string") rawScope = args.writeScope.trim() ? [args.writeScope] : [];
  else if (Array.isArray(args.writeScope)) rawScope = args.writeScope;
  else return tempFailure("TEMP_SESSION_WRITE_SCOPE_INVALID", 422, "writeScope 必须是字符串或字符串数组；省略或 [] 表示只读。", { field: "writeScope" });
  if (rawScope.length > MAX_SCOPE_ENTRIES) {
    return tempFailure("TEMP_SESSION_WRITE_SCOPE_INVALID", 422, `writeScope 最多 ${MAX_SCOPE_ENTRIES} 项。`, { field: "writeScope" });
  }
  const writeScope = [];
  for (const entry of rawScope) {
    if (typeof entry !== "string" || !entry.trim()) {
      return tempFailure("TEMP_SESSION_WRITE_SCOPE_INVALID", 422, "writeScope 每项必须是非空路径字符串。", { field: "writeScope" });
    }
    const text = entry.trim();
    if (text.length > MAX_SCOPE_TEXT || text.includes("\u0000")) {
      return tempFailure("TEMP_SESSION_WRITE_SCOPE_INVALID", 422, `writeScope 路径过长或含非法字符（单项 ≤${MAX_SCOPE_TEXT} 字）。`, { field: "writeScope" });
    }
    writeScope.push(text);
  }

  return {
    ok: true,
    value: {
      action: "start",
      workspaceId,
      objective,
      reason,
      writeScope,
      expiresAt: isoNow(expiresAtMs),
      expiresAtMs,
      sponsor,
    },
  };
}

function canonicalPath(value) {
  const abs = path.resolve(String(value || ""));
  try {
    return typeof fs.realpathSync.native === "function" ? fs.realpathSync.native(abs) : fs.realpathSync(abs);
  } catch {
    return abs;
  }
}

function pendingCanonical(value) {
  if (typeof value !== "string" || !value.trim()) return null;
  try { return canonicalPath(value); } catch { return null; }
}

function isWithin(rootCanonical, candidate) {
  const rel = path.relative(rootCanonical, candidate);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

/** 把候选绝对路径里「已存在的最近祖先」真实化，再拼回尚不存在的尾段（不写盘）。 */
function prospectiveCanonicalPath(absCandidate) {
  let current = absCandidate;
  const tail = [];
  for (let index = 0; index < 64; index += 1) {
    if (fs.existsSync(current)) {
      const real = canonicalPath(current);
      return tail.length ? path.join(real, ...tail.reverse()) : real;
    }
    const parent = path.dirname(current);
    if (parent === current) break;
    tail.push(path.basename(current));
    current = parent;
  }
  return absCandidate;
}

/**
 * 把 writeScope 逐项收敛到目标工作区 realpath 以内。只读（空）不需要目标目录已存在；
 * 声明可写时目标根目录必须存在且是目录。符号链接只能指向工作区内部，悬空符号链接拒绝。
 * 返回 {ok:true, value:[相对 POSIX 路径...]} 或结构化失败。
 */
export function normalizeTempWriteScope(rawScope, targetPath) {
  const rootInput = path.resolve(String(targetPath || ""));
  const entries = Array.isArray(rawScope) ? rawScope : [];
  if (!entries.length) return { ok: true, value: [] };
  let rootStat;
  try { rootStat = fs.statSync(rootInput); } catch (error) {
    return tempFailure("TEMP_SESSION_WORKSPACE_UNAVAILABLE", 422, `目标工作区路径不可访问，不能声明 writeScope：${shortError(error)}`, { field: "writeScope" });
  }
  if (!rootStat.isDirectory()) {
    return tempFailure("TEMP_SESSION_WORKSPACE_UNAVAILABLE", 422, "目标工作区路径不是目录，不能声明 writeScope。", { field: "writeScope" });
  }
  const rootCanonical = canonicalPath(rootInput);
  const resolved = [];
  for (const raw of entries) {
    const text = String(raw).trim();
    // 相对路径以工作区 realpath 为根；绝对路径先沿最近已存在祖先真实化，
    // 这样 /var/... 与 /private/var/... 这类同一目录的别名不会误拒，也不放过真逃逸。
    const abs = path.isAbsolute(text)
      ? prospectiveCanonicalPath(path.resolve(text))
      : prospectiveCanonicalPath(path.resolve(rootCanonical, text));
    if (!isWithin(rootCanonical, abs)) {
      return tempFailure("TEMP_SESSION_WRITE_SCOPE_DENIED", 422,
        `writeScope 越权：${JSON.stringify(text)} 不在目标工作区内（只能写目标工作区，不能写来源区或任意绝对路径）。`,
        { field: "writeScope" });
    }
    const rel = path.relative(rootCanonical, abs);
    const parts = rel ? rel.split(path.sep) : [];
    let step = rootCanonical;
    for (const part of parts) {
      step = path.join(step, part);
      let stat;
      try { stat = fs.lstatSync(step); } catch (error) {
        if (error && error.code === "ENOENT") break;
        return tempFailure("TEMP_SESSION_WRITE_SCOPE_DENIED", 422, `writeScope 无法核对路径 ${JSON.stringify(text)}：${shortError(error)}`, { field: "writeScope" });
      }
      if (stat.isSymbolicLink()) {
        let real = null;
        try { real = fs.realpathSync(step); } catch { real = null; }
        if (!real || !isWithin(rootCanonical, real)) {
          return tempFailure("TEMP_SESSION_WRITE_SCOPE_DENIED", 422,
            `writeScope 越权：${JSON.stringify(text)} 经由指向目标工作区之外的符号链接（或悬空链接），拒绝。`,
            { field: "writeScope" });
        }
      }
    }
    const normalized = rel ? rel.split(path.sep).join("/") : ".";
    if (!resolved.includes(normalized)) resolved.push(normalized);
  }
  return { ok: true, value: resolved };
}

function assistantTextOfContent(content) {
  if (typeof content === "string") return content.trim();
  if (!Array.isArray(content)) return "";
  const parts = [];
  for (const block of content) {
    if (!block || typeof block !== "object") continue;
    if (block.type === "text" && typeof block.text === "string") parts.push(block.text);
  }
  return parts.join("\n").trim();
}

function assistantTextOfEvent(event) {
  if (!event || typeof event !== "object" || event.type !== "assistant/message") return "";
  const data = event.data && typeof event.data === "object" ? event.data : {};
  const message = data.message && typeof data.message === "object" ? data.message : null;
  for (const candidate of [message && message.content, data.content, message && message.text, data.text, data.outputText]) {
    const text = assistantTextOfContent(candidate);
    if (text) return text;
  }
  return "";
}

function recordEventOf(record) {
  if (!record || typeof record !== "object") return null;
  if (record.event && typeof record.event === "object") {
    return record.event;
  }
  if (typeof record.type === "string") {
    return record;
  }
  return null;
}

function extractFromRecords(records) {
  let text = "";
  let end = null;
  for (const record of Array.isArray(records) ? records : []) {
    const event = recordEventOf(record);
    if (!event) continue;
    if (event.type === "assistant/message") {
      const piece = assistantTextOfEvent(event);
      if (piece) text = piece;
    } else if (event.type === "turn/end") {
      end = { seq: Number.isFinite(event.seq) ? event.seq : null, reason: event.data?.reason || { kind: "completed" } };
    }
  }
  return { text, end };
}

function clipText(text, limit = MAX_RESULT_TEXT) {
  const value = String(text || "");
  if (value.length <= limit) return value;
  return `${value.slice(0, limit)}\n…（结果过长已截断，完整内容在临时会话中）`;
}

function resultKindText(kind) {
  return kind === "completed" ? "completed" : `ended:${kind || "unknown"}`;
}

/**
 * 特殊临时会话服务。一个 engine 实例一份（engine.tempWorkspaceSessions），独立持久化。
 */
export class TempWorkspaceSessionService {
  constructor({
    engine = null, ctx = null, stateDir = null,
    now = () => Date.now(), randomId = () => randomUUID(), logger = null, maxTtlMs = TEMP_SESSION_MAX_TTL_MS,
  } = {}) {
    this.engine = engine || {};
    this.ctx = ctx || this.engine.ctx || null;
    this.stateDir = stateDir || this.engine.stateDir || this.engine.store?.dir || null;
    this.now = typeof now === "function" ? now : () => Date.now();
    this.randomId = typeof randomId === "function" ? randomId : () => randomUUID();
    this.logger = typeof logger === "function" ? logger : () => {};
    this.maxTtlMs = maxTtlMs;
    this.filePath = this.stateDir ? path.join(this.stateDir, TEMP_SESSION_FILE) : null;
    this.state = { version: TEMP_SESSION_VERSION, updatedAt: null, sessions: {} };
    this.fault = null;
    this.captures = new Map();
    this.watched = new Set();
    this.ticking = null;
    this.listenerDisposers = [];
    // 创建竞态窗口：canonicalPath -> { expiresAtMs, tokens:Set }。会话已触发 agent/created
    // 但尚未写入 state.sessions 时，协调器靠它把新会话判成 external（不装 Owner/preOwner 面）。
    this.pendingCreatePaths = new Map();
    this.loadState();
    this.subscribeEvents();
  }

  get nowMs() {
    const value = this.now();
    if (value instanceof Date) return value.getTime();
    return typeof value === "number" && Number.isFinite(value) ? value : Date.now();
  }

  // ---------- 持久化 ----------

  loadState() {
    if (!this.filePath) {
      this.state = { version: TEMP_SESSION_VERSION, updatedAt: null, sessions: {} };
      return;
    }
    let raw;
    try {
      if (!fs.existsSync(this.filePath)) return;
      raw = fs.readFileSync(this.filePath, "utf8");
    } catch (error) {
      this.fault = `状态文件不可读：${shortError(error)}`;
      return;
    }
    try {
      const parsed = JSON.parse(raw);
      const sessions = parsed && typeof parsed === "object" && !Array.isArray(parsed)
        ? (parsed.sessions && typeof parsed.sessions === "object" && !Array.isArray(parsed.sessions) ? parsed.sessions : null)
        : null;
      if (!sessions) throw new Error("缺少 sessions 对象");
      this.state = { version: TEMP_SESSION_VERSION, updatedAt: parsed.updatedAt || null, sessions };
      for (const [id, record] of Object.entries(sessions)) {
        if (!record || typeof record !== "object" || record.id !== id) throw new Error(`记录 ${id} 无效`);
        if (typeof record.sessionId === "string" && record.sessionId) this.watched.add(record.sessionId);
      }
    } catch (error) {
      this.fault = `状态文件损坏（不会覆盖）：${shortError(error)}`;
    }
  }

  persistState() {
    if (this.fault) return false;
    if (!this.filePath) return false;
    try {
      fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
      const tmp = `${this.filePath}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`;
      fs.writeFileSync(tmp, `${JSON.stringify(this.state, null, 2)}\n`, "utf8");
      fs.renameSync(tmp, this.filePath);
      return true;
    } catch (error) {
      this.lastPersistError = shortError(error);
      try {
        if (this.filePath && fs.existsSync(`${this.filePath}.tmp-${process.pid}`)) fs.rmSync(`${this.filePath}.tmp-${process.pid}`, { force: true });
      } catch { /* ignore */ }
      return false;
    }
  }

  markUpdated(ms = this.nowMs) {
    this.state.updatedAt = isoNow(ms);
  }

  /** 只读投影（不含任何凭据；供诊断/测试；不是公开工具）。 */
  list() {
    return Object.values(this.state.sessions).map((record) => JSON.parse(JSON.stringify(record)));
  }

  get(id) {
    const record = this.state.sessions[id];
    return record ? JSON.parse(JSON.stringify(record)) : null;
  }

  // ---------- 创建中 pending 标记（协调器判画像用，不改名册） ----------

  /** 登记某工作区路径正在创建临时会话；返回本次标记 token（供并发创建各清各的）。 */
  markPendingCreatePath(pathValue) {
    const key = pendingCanonical(pathValue);
    if (!key) return null;
    const token = `pending:${this.randomId()}`;
    const expiresAtMs = this.nowMs + TEMP_SESSION_PENDING_CREATE_TTL_MS;
    const existing = this.pendingCreatePaths.get(key);
    if (existing && existing.expiresAtMs > this.nowMs && existing.tokens) {
      existing.tokens.add(token);
      existing.expiresAtMs = Math.max(existing.expiresAtMs, expiresAtMs);
    } else {
      this.pendingCreatePaths.set(key, { expiresAtMs, tokens: new Set([token]) });
    }
    return token;
  }

  /** 清理 pending 标记；带 token 只清本次，缺省清整条路径。 */
  clearPendingCreatePath(pathValue, token = null) {
    const key = pendingCanonical(pathValue);
    if (!key) return false;
    const entry = this.pendingCreatePaths.get(key);
    if (!entry) return false;
    if (!token) {
      this.pendingCreatePaths.delete(key);
      return true;
    }
    if (entry.tokens) {
      entry.tokens.delete(token);
      if (entry.tokens.size > 0) return true;
    }
    this.pendingCreatePaths.delete(key);
    return true;
  }

  /** 同步查询：该工作区路径是否有 temp 会话正在创建（canonical 比较，过期条目自动失效）。 */
  isPendingCreatePath(pathValue) {
    const key = pendingCanonical(pathValue);
    if (!key) return false;
    const entry = this.pendingCreatePaths.get(key);
    if (!entry) return false;
    if (entry.expiresAtMs <= this.nowMs) {
      this.pendingCreatePaths.delete(key);
      return false;
    }
    return !entry.tokens || entry.tokens.size > 0;
  }

  // ---------- 宿主服务 / 事件 ----------

  service(name) {
    try {
      if (this.ctx && typeof this.ctx.get === "function") return this.ctx.get(name) || null;
    } catch { /* fallthrough */ }
    try { return this.ctx && this.ctx[name] ? this.ctx[name] : null; } catch { return null; }
  }

  subscribeEvents() {
    const owners = [];
    if (this.ctx && typeof this.ctx.on === "function") owners.push(this.ctx);
    let root = null;
    try { root = this.ctx && this.ctx.root ? this.ctx.root : null; } catch { root = null; }
    if (root && root !== this.ctx && typeof root.on === "function") owners.push(root);
    const seen = new WeakSet();
    const listener = (session, maybeEvent) => {
      let event = maybeEvent;
      if (event === undefined && session && typeof session === "object" && typeof session.type === "string") {
        event = session;
        session = null;
      }
      if (!event || typeof event !== "object") return;
      if (seen.has(event)) return;
      seen.add(event);
      const sessionId = (session && (session.id || session.sessionId)) || event.sessionId || null;
      if (!sessionId || !this.watched.has(sessionId)) return;
      try { this.captureEvent(sessionId, event); } catch (error) {
        this.logger(`temp session capture failed: ${shortError(error)}`);
      }
    };
    for (const owner of owners) {
      try {
        const dispose = owner.on("session/event", listener);
        if (typeof dispose === "function") this.listenerDisposers.push(dispose);
      } catch (error) {
        this.logger(`temp session event subscribe failed: ${shortError(error)}`);
      }
    }
  }

  captureEvent(sessionId, event) {
    if (!this.watched.has(sessionId)) return;
    let capture = this.captures.get(sessionId);
    if (!capture) {
      capture = { text: "", turnEnd: null, updatedAt: this.nowMs };
      this.captures.set(sessionId, capture);
    }
    if (event.type === "assistant/message") {
      const text = assistantTextOfEvent(event);
      if (text) capture.text = text;
      capture.updatedAt = this.nowMs;
    } else if (event.type === "turn/end") {
      capture.turnEnd = {
        seq: Number.isFinite(event.seq) ? event.seq : null,
        reason: (event.data && event.data.reason) || { kind: "completed" },
      };
      capture.updatedAt = this.nowMs;
    }
  }

  dispose() {
    for (const dispose of this.listenerDisposers) {
      try { dispose(); } catch { /* ignore */ }
    }
    this.listenerDisposers = [];
    this.pendingCreatePaths.clear();
  }

  // ---------- 身份 / 工作区 ----------

  findPrimaryWorkspace(sessionId) {
    const owners = this.engine && this.engine.projectOwners;
    if (!owners || typeof owners.listWorkspaces !== "function" || typeof owners.livePrimary !== "function") return null;
    let list;
    try { list = owners.listWorkspaces(); } catch { return null; }
    for (const workspaceId of Array.isArray(list) ? list : []) {
      let primary = null;
      try { primary = owners.livePrimary(workspaceId); } catch { primary = null; }
      if (primary && primary.sessionId === sessionId) return { workspaceId, primary };
    }
    return null;
  }

  ownersInWorkspace(workspaceId) {
    const owners = this.engine && this.engine.projectOwners;
    if (!owners) return [];
    const found = [];
    let primary = null;
    try { primary = typeof owners.livePrimary === "function" ? owners.livePrimary(workspaceId) : null; } catch { primary = null; }
    if (primary && primary.sessionId) found.push({ role: "primary", sessionId: primary.sessionId });
    let ws = null;
    try { ws = typeof owners.workspace === "function" ? owners.workspace(workspaceId) : null; } catch { ws = null; }
    for (const temp of Array.isArray(ws && ws.temps) ? ws.temps : []) {
      if (!temp || temp.state !== "active") continue;
      const exp = Date.parse(temp.expiresAt);
      if (Number.isFinite(exp) && exp <= this.nowMs) continue;
      if (found.some((item) => item.sessionId === temp.sessionId)) continue;
      found.push({ role: "temp", sessionId: temp.sessionId, expiresAt: temp.expiresAt || null });
    }
    return found;
  }

  async resolveTargetWorkspace(workspaceId) {
    const registry = this.service("workspaceRegistry");
    if (!registry || typeof registry.list !== "function") {
      return tempFailure("TEMP_SESSION_WORKSPACE_REGISTRY_UNAVAILABLE", 503, "宿主 workspaceRegistry.list 不可用：无法核对目标工作区，未创建任何会话。");
    }
    let rows;
    try { rows = registry.list(); } catch (error) {
      return tempFailure("TEMP_SESSION_WORKSPACE_LOOKUP_FAILED", 503, `读取工作区注册表失败：${shortError(error)}`);
    }
    if (!Array.isArray(rows)) return tempFailure("TEMP_SESSION_WORKSPACE_LOOKUP_FAILED", 503, "工作区注册表返回非数组，无法核对目标工作区。");
    const row = rows.find((item) => item && String(item.id) === workspaceId);
    if (!row) {
      return tempFailure("TEMP_SESSION_WORKSPACE_NOT_FOUND", 404, `目标工作区 ${JSON.stringify(workspaceId)} 未注册；绝不回落到本地工作区。`, { field: "workspaceId" });
    }
    let targetPath = nonEmptyString(workspaceMainDirectory(registry, row));
    if (!targetPath && typeof this.engine.resolveWorkspacePath === "function") {
      try { targetPath = await this.engine.resolveWorkspacePath(workspaceId); } catch { targetPath = null; }
    }
    if (!targetPath || typeof targetPath !== "string") {
      return tempFailure("TEMP_SESSION_WORKSPACE_UNRESOLVED", 422, `目标工作区 ${workspaceId} 无法解析出合法路径，未创建会话。`, { field: "workspaceId" });
    }
    return { ok: true, value: { id: String(row.id), title: nonEmptyString(row.title) || String(row.id), path: path.resolve(targetPath) } };
  }

  async sourceWorkspacePath(source, callerSessionId) {
    try {
      if (typeof this.engine.resolveWorkspacePath === "function") {
        const p = await this.engine.resolveWorkspacePath(source.workspaceId);
        if (nonEmptyString(p)) return p;
      }
    } catch { /* fallback below */ }
    try {
      if (typeof this.engine.resolveSessionWorkspace === "function") {
        const p = await this.engine.resolveSessionWorkspace(callerSessionId);
        if (nonEmptyString(p)) return p;
      }
    } catch { /* unknown */ }
    return null;
  }

  // ---------- 创建 ----------

  receiptOf(record, { replayed = false } = {}) {
    return {
      ok: true,
      code: "TEMP_SESSION_CREATED",
      replayed,
      text: replayed
        ? `跨区特殊临时会话 ${record.id} 已存在（同一请求幂等重放，未重复创建）：原生会话 ${record.sessionId}，目标工作区「${record.workspaceTitle}」(${record.workspaceId})。`
        : `已创建跨区特殊临时会话 ${record.id}：原生会话 ${record.sessionId}，目标工作区「${record.workspaceTitle}」(${record.workspaceId})，到期 ${record.expiresAt}；` +
          `${record.readOnly ? "只读" : `可写范围 ${record.writeScope.join("、")}`}；来源项目负责人 ${record.sponsorSessionId}。` +
          "结果完成后自动回传本会话；到期自动停止；不占团队名额、不写 primary 名册、不在本区另建任务或会话。",
      taskId: record.id,
      state: record.status === "active" ? "active" : record.status,
      tempSessionId: record.id,
      sessionId: record.sessionId,
      workspaceId: record.workspaceId,
      workspaceTitle: record.workspaceTitle,
      sponsorSessionId: record.sponsorSessionId,
      expiresAt: record.expiresAt,
      readOnly: record.readOnly === true,
      writeScope: [...record.writeScope],
      permissionPreset: record.permissionPreset,
      warnings: [...(record.warnings || [])],
      nextAction: {
        owner: "agent", verb: "wait",
        text: "已创建；不要重复交办。结果会自动回传到来源项目负责人会话，到期自动停止。",
      },
    };
  }

  async create(rawArgs, exec = {}) {
    const nowMs = this.nowMs;
    if (this.fault) {
      return tempFailure("TEMP_SESSION_STATE_INVALID", 503, `临时会话状态文件异常，拒绝创建也不覆盖：${this.fault}`);
    }
    if (!this.stateDir) {
      return tempFailure("TEMP_SESSION_STATE_DIR_UNAVAILABLE", 503, "实例状态目录不可用：无法持久记录限时临时会话，拒绝创建。");
    }
    const caller = callerSessionIdOf(exec && exec.agent);
    if (!caller) {
      return tempFailure("TEMP_SESSION_CALLER_REQUIRED", 401, "缺少宿主注入的真实调用者会话身份（exec.agent），不能发起跨区临时会话。");
    }
    const validated = validateTempSessionRequest(rawArgs, { now: nowMs, maxTtlMs: this.maxTtlMs });
    if (!validated.ok) return validated;
    const req = validated.value;
    if (req.sponsor !== caller) {
      return tempFailure("TEMP_SESSION_SPONSOR_MISMATCH", 403,
        `sponsor 必须等于调用者真实会话 ${caller}；不能以别的会话名义发起临时会话。`, { field: "sponsor" });
    }
    const source = this.findPrimaryWorkspace(caller);
    if (!source) {
      return tempFailure("TEMP_SESSION_PROJECT_OWNER_ONLY", 403, "只有当前在岗的 primary 项目负责人才能发起跨区特殊临时会话（按真实会话核对名册）。");
    }
    if (typeof this.engine.isProjectOwnerStoodDown === "function") {
      let stoodDown = false;
      try { stoodDown = this.engine.isProjectOwnerStoodDown(caller) === true; } catch { stoodDown = false; }
      if (stoodDown) {
        return tempFailure("TEMP_SESSION_PROJECT_OWNER_STOOD_DOWN", 409, "项目负责人已被用户停机；停机期间不能发起跨区临时会话。");
      }
    }
    if (req.workspaceId === source.workspaceId) {
      return tempFailure("TEMP_SESSION_SAME_WORKSPACE", 422,
        "显式 workspaceId 等于调用者所在工作区：本区工作用普通 cluster_task，不走跨区特殊临时会话。", { field: "workspaceId" });
    }

    const target = await this.resolveTargetWorkspace(req.workspaceId);
    if (!target.ok) return target;
    const targetWorkspace = target.value;
    const sourcePath = await this.sourceWorkspacePath(source, caller);
    if (sourcePath && canonicalPath(sourcePath) === canonicalPath(targetWorkspace.path)) {
      return tempFailure("TEMP_SESSION_SAME_WORKSPACE", 422,
        "目标工作区与调用者所在工作区是同一路径（workspaceId 别名）：本区工作用普通 cluster_task，不走跨区临时会话。", { field: "workspaceId" });
    }

    const activeOwners = this.ownersInWorkspace(targetWorkspace.id);
    if (activeOwners.length) {
      const primaryOwner = activeOwners.find((item) => item.role === "primary") || activeOwners[0];
      return {
        ok: false,
        code: "TEMP_SESSION_TARGET_HAS_PROJECT_OWNER",
        status: 409,
        error: `目标工作区「${targetWorkspace.title}」(${targetWorkspace.id}) 已有在岗项目负责人（${primaryOwner.sessionId}）：跨区只能由两边项目负责人用 cluster_peer_send 沟通，由目标区项目负责人本地创建和管理工作；本次未创建任何会话。`,
        nextAction: {
          owner: "agent", verb: "peer",
          text: "不要在该区创建临时会话。用 cluster_peers 取目标区项目负责人标识后调用 cluster_peer_send 联系对方，由对方在其本地创建工作。",
        },
        peerPath: {
          tool: "cluster_peer_send",
          afterDirectory: { tool: "cluster_peers", args: { action: "directory" } },
          targetWorkspaceId: targetWorkspace.id,
          targetProjectOwnerSessionId: primaryOwner.sessionId,
          instruction: "两边项目负责人用 cluster_peer_send 沟通，由目标区项目负责人在本地创建和管理工作；不创建跨区临时会话。",
        },
        target: { workspaceId: targetWorkspace.id, title: targetWorkspace.title },
      };
    }

    const scope = normalizeTempWriteScope(req.writeScope, targetWorkspace.path);
    if (!scope.ok) return scope;
    const writeScope = scope.value;
    const readOnly = writeScope.length === 0;
    const permissionPreset = readOnly ? "read-only" : "workspace-write";
    const requestHash = sha256(JSON.stringify({
      workspaceId: req.workspaceId, objective: req.objective, reason: req.reason,
      writeScope, sponsor: req.sponsor,
    }));
    // 请求指纹只由插件内部生成，用于活动会话自动去重（不是公开输入）。
    const requestKey = `auto:${requestHash}`;
    for (const existing of Object.values(this.state.sessions)) {
      const existingKey = existing?.requestKey ?? existing?.actionKey;
      if (!existing || existingKey !== requestKey) continue;
      if (existing.status === "active") return this.receiptOf(existing, { replayed: true });
      // 自动键只对进行中的请求去重；已完成/已到期的同请求可重新发起。
    }
    const id = `temp_${String(this.randomId()).replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 24)}`;

    const controller = this.service("sessionController");
    if (!controller || typeof controller.create !== "function") {
      return tempFailure("TEMP_SESSION_HOST_UNAVAILABLE", 503, "宿主 sessionController.create 不可用：不能创建原生会话，未改任何名册或任务。");
    }
    // 在 controller.create 触发 agent/created 之前登记 pending：此时协调器按 cwd 查不到
    // 本服务名册里的 temp 记录，必须靠标记把新会话判成 external，绝不装 preOwner/Owner 面。
    const pendingToken = this.markPendingCreatePath(targetWorkspace.path);
    let created;
    try {
      created = await controller.create({ workspaceId: targetWorkspace.id });
    } catch (error) {
      this.clearPendingCreatePath(targetWorkspace.path, pendingToken);
      return tempFailure("TEMP_SESSION_CREATE_FAILED", 502, `宿主创建原生会话失败，未重试也不回落本地：${shortError(error)}`);
    }
    const sessionId = nonEmptyString(created && created.sessionId);
    if (!sessionId) {
      this.clearPendingCreatePath(targetWorkspace.path, pendingToken);
      return tempFailure("TEMP_SESSION_CREATE_FAILED", 502, "宿主 sessionController.create 未返回 sessionId，未确认创建成功。");
    }

    // 从这里起已经存在原生会话；任何后续失败必须回收/标记，绝不假装成功。
    this.watched.add(sessionId);
    let baselineSeq = 0;
    try {
      const baselineState = await controller.state({ sessionId }, new AbortController().signal);
      if (baselineState && typeof baselineState.cursor === "number" && Number.isFinite(baselineState.cursor)) baselineSeq = baselineState.cursor;
    } catch { /* 基线拿不到就用 0；事件观察仍在 */ }

    const facts = await readNativeSessionFacts(this.ctx);
    const fact = Array.isArray(facts.sessions) ? facts.sessions.find((item) => item && item.sessionId === sessionId) : null;
    if (!fact || !fact.cwd) {
      this.clearPendingCreatePath(targetWorkspace.path, pendingToken);
      await this.safeCancel(sessionId);
      return tempFailure("TEMP_SESSION_WORKSPACE_UNVERIFIED", 502, "无法从宿主事实核对新会话归属目标工作区；已取消该会话，不按成功返回。");
    }
    if (canonicalPath(fact.cwd) !== canonicalPath(targetWorkspace.path)) {
      this.clearPendingCreatePath(targetWorkspace.path, pendingToken);
      await this.safeCancel(sessionId);
      return tempFailure("TEMP_SESSION_WORKSPACE_MISMATCH", 409, `新会话的 cwd（${fact.cwd}）不属于目标工作区（${targetWorkspace.path}）；已取消，绝不回落本地。`);
    }

    try {
      await applyNodePermission(this.ctx, sessionId, readOnly ? "readonly" : "workspace");
    } catch (error) {
      this.clearPendingCreatePath(targetWorkspace.path, pendingToken);
      await this.safeCancel(sessionId);
      return tempFailure("TEMP_SESSION_PERMISSION_FAILED", 502, `临时会话权限预设写入/复核失败，未发 prompt 已取消：${shortError(error)}`);
    }

    // 审批策略 never：临时会话没有人类通道，需要审批的工具必须直接拒绝而不是挂起。
    try {
      if (typeof controller.resolveAgent === "function") {
        const resolved = await controller.resolveAgent(sessionId); const approval = this.service("approval");
        const resolvedAgent = resolvedAgentOf(resolved);
        if (resolvedAgent && approval && typeof approval.setPolicy === "function") approval.setPolicy(resolvedAgent, "never");
      }
    } catch (error) {
      this.logger(`temp session approval policy: ${shortError(error)}`);
    }

    let surface = null;
    try {
      surface = await applyNodeSurface({ ctx: this.ctx, sessionId, deny: NODE_DENIED_TOOLS });
    } catch (error) {
      this.clearPendingCreatePath(targetWorkspace.path, pendingToken);
      await this.safeCancel(sessionId);
      return tempFailure("TEMP_SESSION_NODE_SURFACE_FAILED", 502, `临时会话工具面裁剪失败（未发 prompt 已取消）：${shortError(error)}`);
    }

    const warnings = [];
    // 语义标题只是显示增强：失败只记 warning，不阻断。
    try {
      const title = `临时会话：${req.objective.replace(/\s+/g, " ").slice(0, 48)}`;
      if (typeof controller.rename === "function") {
        await controller.rename({ sessionId, title });
      } else {
        const titles = this.service("sessionTitle");
        const sessions = this.service("sessions");
        const live = sessions && typeof sessions.get === "function" ? sessions.get(sessionId) : null;
        if (titles && typeof titles.rename === "function" && live) titles.rename(live, title);
      }
    } catch (error) {
      warnings.push(`temp_session_title_skipped:${shortError(error)}`);
    }

    const createdAt = isoNow(this.nowMs);
    const record = {
      id,
      workspaceId: targetWorkspace.id,
      workspaceTitle: targetWorkspace.title,
      workspacePath: targetWorkspace.path,
      sponsorSessionId: caller,
      sponsorWorkspaceId: source.workspaceId,
      objective: req.objective,
      reason: req.reason,
      writeScope,
      readOnly,
      permissionPreset,
      expiresAt: req.expiresAt,
      expiresAtMs: req.expiresAtMs,
      requestKey,
      requestHash,
      sessionId,
      baselineSeq,
      status: "active",
      prompted: false,
      createdAt,
      updatedAt: createdAt,
      warnings,
      nodeSurface: {
        denied: Array.isArray(surface.denied) ? surface.denied : NODE_DENIED_TOOLS,
        guarded: Array.isArray(surface.guarded) ? surface.guarded : [],
      },
      result: null,
      expiry: null,
      failure: null,
    };
    this.state.sessions[id] = record;
    this.captures.set(sessionId, { text: "", turnEnd: null, updatedAt: this.nowMs });
    this.markUpdated();
    if (!this.persistState()) {
      delete this.state.sessions[id];
      this.captures.delete(sessionId);
      this.watched.delete(sessionId);
      this.clearPendingCreatePath(targetWorkspace.path, pendingToken);
      await this.safeCancel(sessionId);
      return tempFailure("TEMP_SESSION_STATE_WRITE_FAILED", 500, `临时会话状态持久化失败，已取消刚创建的会话：${this.lastPersistError || "unknown"}`);
    }
    // 名册记录已落盘：此后 isTempSession 能识别该会话，pending 窗口结束。
    this.clearPendingCreatePath(targetWorkspace.path, pendingToken);

    const prompt = this.buildPrompt(record);
    try {
      await controller.prompt(
        { sessionId, requestId: randomUUID(), content: [{ type: "text", text: prompt }], mode: "queue" },
        new AbortController().signal,
      );
    } catch (error) {
      record.failure = { code: "TEMP_SESSION_PROMPT_FAILED", error: shortError(error), at: isoNow(this.nowMs) };
      record.status = "failed";
      record.updatedAt = isoNow(this.nowMs);
      const canceled = await this.safeCancel(sessionId);
      if (!canceled) record.failure.canceled = false;
      if (!readOnly) await this.ensureReadOnly(record);
      this.markUpdated();
      this.persistState();
      return tempFailure("TEMP_SESSION_PROMPT_FAILED", 502, `临时会话 prompt 发送失败，已记录失败并尝试停止该会话：${shortError(error)}`);
    }
    record.prompted = true;
    record.promptedAt = isoNow(this.nowMs);
    record.updatedAt = record.promptedAt;
    this.markUpdated();
    if (!this.persistState()) {
      // 会话已经收到 prompt，不能撤回；保留内存记录并诚实告知状态未能落盘。
      warnings.push("temp_session_receipt_not_persisted");
      record.warnings = warnings;
      return tempFailure("TEMP_SESSION_STATE_WRITE_FAILED", 500, "临时会话已创建并已发送初始任务，但状态持久化失败；重启后可能无法自动到期停止，请人工跟进。");
    }
    return this.receiptOf(record);
  }

  buildPrompt(record) {
    const scopeText = record.readOnly
      ? "无（只读；不得修改任何文件）"
      : record.writeScope.map((item) => `target-workspace:${item}`).join("、");
    return [
      "你是来源项目负责人派到目标工作区的一次性限时临时执行会话，只完成下面这一件当地工作；这是单次任务，完成后直接给出最终结果即可，不要等待追问，也不要另派任务。",
      `目标工作区：${record.workspaceTitle}（${record.workspaceId}）`,
      `目标：${record.objective}`,
      `为什么必须在当地完成：${record.reason}`,
      `可写范围：${scopeText}`,
      `到期时间：${record.expiresAt}（到期会自动停止并降回只读）`,
      `来源项目负责人会话：${record.sponsorSessionId}`,
      "边界：只在目标工作区内工作；不得跨工作区、不得创建或管理团队/项目、不得派生代理或定时任务、不得向人类或其他会话发消息；遵守当前权限预设，只写上面列出的可写范围。",
      `完成后请把可交付的结果写成最终答复；它会自动回传给来源项目负责人。到期或完成后不要继续这条会话的工作。`,
    ].join("\n");
  }

  async safeCancel(sessionId) {
    const controller = this.service("sessionController");
    if (!controller || typeof controller.cancel !== "function") return false;
    try {
      const result = await controller.cancel({ sessionId });
      if (result && result.accepted === false) return false;
      return true;
    } catch (error) {
      this.logger(`temp session cancel failed: ${shortError(error)}`);
      return false;
    }
  }

  async ensureReadOnly(record) {
    if (record.permissionPreset === "read-only") return true;
    try {
      await applyNodePermission(this.ctx, record.sessionId, "readonly");
      record.permissionPreset = "read-only";
      record.readOnly = true;
      return true;
    } catch (error) {
      record.lastError = `readonly_downgrade_failed:${shortError(error)}`;
      return false;
    }
  }

  // ---------- 结果回传 ----------

  async sendToSponsor(record, text, { idSuffix, sourceKind, sourceDetail = {} } = {}) {
    const messageId = `plugin-temp-session:${record.id}:${idSuffix || "result"}`;
    const source = { kind: sourceKind, tempSessionId: record.id, workspaceId: record.workspaceId, ...sourceDetail };
    let last = null;
    if (typeof this.engine.steerSession === "function") {
      try {
        const sent = await this.engine.steerSession(record.sponsorSessionId, { id: messageId, text, source });
        if (sent && sent.delivered === true) return { delivered: true, via: "engine.steerSession" };
        if (sent && (sent.suppressed === true || sent.reason === "projectOwner_stood_down")) return { delivered: false, suppressed: true, reason: String(sent.reason || "suppressed") };
        last = sent && (sent.reason || sent.error) ? String(sent.reason || sent.error) : "not_delivered";
      } catch (error) { last = shortError(error); }
    }
    // 插件来源通知发给停机负责人一律抑制，回退 prompt 也不能绕过（steerSession 缺失/抛错时同样生效）。
    if (sponsorSuppressed(this.engine, record.sponsorSessionId, sourceKind)) return { delivered: false, suppressed: true, reason: "projectOwner_stood_down" };
    const controller = this.service("sessionController");
    if (!controller || typeof controller.prompt !== "function") return { delivered: false, reason: last || "no_delivery_path" };
    const prompted = await promptSponsorForResult(controller, record.sponsorSessionId, text);
    return prompted.delivered ? prompted : { delivered: false, reason: last ? `${last}; ${prompted.reason}` : prompted.reason };
  }

  resultMessage(record, text, kind) {
    const header = `[跨区临时会话结果] ${record.id}（目标工作区「${record.workspaceTitle}」/${record.workspaceId}，原生会话 ${record.sessionId}）已完成：${record.objective}`;
    if (kind !== "completed") {
      return `${header}\n会话回合结束原因：${resultKindText(kind)}。\n${text ? `最后输出：\n${clipText(text)}` : "没有取得最终文本输出。"}`;
    }
    return `${header}\n${text ? clipText(text) : "（临时会话没有文本输出）"}\n— 该临时会话已完成并降回只读，不会再来第二条结果。`;
  }

  async maybeComplete(record, nowMs) {
    const capture = this.captures.get(record.sessionId) || null;
    let end = capture && capture.turnEnd ? capture.turnEnd : null;
    let text = capture ? capture.text : "";
    const controller = this.service("sessionController");
    let st = null;
    if (controller && typeof controller.state === "function") {
      try {
        st = await controller.state({ sessionId: record.sessionId }, new AbortController().signal);
      } catch (error) {
        if (error && (error.code === "session/not-found" || error.code === "session_not_found")) {
          return this.finishResult(record, {
            text: `临时会话 ${record.sessionId} 已不存在，未取得结果。`,
            kind: "not-found",
          }, nowMs);
        }
        record.lastError = `state_failed:${shortError(error)}`;
        return false;
      }
      if (st && st.running === true) return false;
      if (st && st.active === true && st.running !== false) return false;
    }
    if (!end) {
      if (!controller || typeof controller.wait !== "function") return false;
      let waited = null;
      try {
        waited = await controller.wait(
          { sessionId: record.sessionId, timeoutMs: 200, afterSeq: Number.isFinite(record.baselineSeq) ? record.baselineSeq : 0, maxMessages: 50 },
          new AbortController().signal,
        );
      } catch (error) {
        record.lastError = `wait_failed:${shortError(error)}`;
        return false;
      }
      const parsed = extractFromRecords(waited && waited.output && waited.output.records);
      if (parsed.end || parsed.text) {
        const captureNow = this.captures.get(record.sessionId);
        if (captureNow && parsed.text) captureNow.text = parsed.text;
        end = parsed.end;
        text = parsed.text || text;
        // 只有文本没有 turn/end（例如 wait 被 maxMessages 截断）：留到下一 tick 再等，
        // 不能拿 null end 去读 reason（会把 tick 抛断）。
        if (!end) return false;
      } else {
        return false;
      }
    }
    if (st && st.running === true) return false;
    const kind = (end.reason && end.reason.kind) || (typeof end.reason === "string" ? end.reason : "completed");
    return this.finishResult(record, { text, kind }, nowMs);
  }

  async finishResult(record, { text, kind }, nowMs) {
    const message = this.resultMessage(record, text, kind);
    const delivered = await this.sendToSponsor(record, message, {
      idSuffix: "result",
      sourceKind: "plugin-temp-session-result",
      sourceDetail: { endKind: kind || "completed" },
    });
    const at = isoNow(nowMs);
    if (!delivered.delivered) {
      record.result = { ...(record.result || {}), pendingText: clipText(text), kind: kind || "completed", lastAttemptAt: at, lastError: delivered.reason || null, attempts: ((record.result && record.result.attempts) || 0) + 1 };
      record.lastError = `result_delivery_failed:${delivered.reason || "unknown"}`;
      return false;
    }
    record.status = "completed";
    record.completedAt = at;
    record.updatedAt = at;
    record.result = {
      text: clipText(text),
      kind: kind || "completed",
      deliveredAt: at,
      deliveredVia: delivered.via,
      attempts: ((record.result && record.result.attempts) || 0) + 1,
    };
    record.lastError = null;
    const nowReadOnly = await this.ensureReadOnly(record);
    if (!nowReadOnly) record.result.readOnlyPending = true;
    this.markUpdated(nowMs);
    this.persistState();
    return true;
  }

  // ---------- 到期停止 ----------

  async expireRecord(record, nowMs) {
    const at = isoNow(nowMs);
    record.status = "expired";
    record.expiredAt = at;
    record.updatedAt = at;
    record.expiry = { at, cancelAccepted: false, downgraded: record.permissionPreset === "read-only", noticedAt: null };
    record.expiry.cancelAccepted = await this.safeCancel(record.sessionId);
    record.expiry.downgraded = await this.ensureReadOnly(record);
    const capture = this.captures.get(record.sessionId) || null;
    let notice = `[跨区临时会话到期] ${record.id}（目标工作区「${record.workspaceTitle}」/${record.workspaceId}，原生会话 ${record.sessionId}）已于 ${record.expiresAt} 到期并自动停止；不再接受这项工作。`;
    if (capture && capture.turnEnd && capture.text) {
      notice += `\n到期前最后输出（可能不完整）：\n${clipText(capture.text)}`;
      record.result = { ...(record.result || {}), text: clipText(capture.text), kind: capture.turnEnd.reason?.kind || "completed", viaExpiry: true };
    }
    if (record.lastError) notice += `\n清理备注：${record.lastError}`;
    const delivered = await this.sendToSponsor(record, notice, {
      idSuffix: "expired", sourceKind: "plugin-temp-session-expired", sourceDetail: { expiresAt: record.expiresAt },
    });
    record.expiry.noticedAt = delivered.delivered ? isoNow(this.nowMs) : null;
    if (!delivered.delivered) record.expiry.noticeError = delivered.reason || "not_delivered";
    record.updatedAt = isoNow(this.nowMs);
    this.markUpdated(nowMs);
    this.persistState();
    return true;
  }

  // ---------- tick ----------

  async tick(now = null) {
    if (this.fault) return { skipped: "state_invalid", error: this.fault, expired: 0, delivered: 0 };
    if (this.ticking) return { skipped: "tick-in-flight" };
    const nowMs = typeof now === "number" && Number.isFinite(now)
      ? now
      : (now instanceof Date ? now.getTime() : this.nowMs);
    this.ticking = (async () => {
      let expired = 0;
      let delivered = 0;
      let changed = false;
      for (const record of Object.values(this.state.sessions)) {
        if (!record || record.status === "failed") continue;
        if (record.status === "active") {
          if (nowMs >= record.expiresAtMs) {
            await this.expireRecord(record, nowMs);
            expired += 1;
            changed = true;
            continue;
          }
          const done = await this.maybeComplete(record, nowMs);
          if (done) { delivered += 1; changed = true; }
          continue;
        }
        if (record.status === "expired") {
          // 到期后的再次提醒/补刀：若宿主会话仍在跑或需要重试清理/通知，本 tick 幂等重做。
          if (!record.expiry || !record.expiry.noticedAt || record.expiry.noticeError) {
            const delivered2 = await this.sendToSponsor(record, `[跨区临时会话到期] ${record.id} 已到期停止。`, {
              idSuffix: "expired-again", sourceKind: "plugin-temp-session-expired", sourceDetail: { expiresAt: record.expiresAt },
            });
            if (delivered2.delivered && record.expiry) {
              record.expiry.noticedAt = isoNow(nowMs);
              record.expiry.noticeError = null;
              changed = true;
            }
          }
          continue;
        }
        if (record.status === "completed" && record.result && record.result.readOnlyPending) {
          record.result.readOnlyPending = !(await this.ensureReadOnly(record));
          if (!record.result.readOnlyPending) changed = true;
        }
      }
      if (changed) {
        this.markUpdated(nowMs);
        this.persistState();
      }
      return { expired, delivered, at: isoNow(nowMs) };
    })();
    try {
      return await this.ticking;
    } finally {
      this.ticking = null;
    }
  }
}

/** 为 engine 创建并挂载一份独立服务（由 public-surface 调用；不改 primary/团队名册）。 */
export function attachTempWorkspaceSessions({ engine, stateDir = null, now = undefined, randomId = undefined, logger = undefined } = {}) {
  const existing = engine && engine.tempWorkspaceSessions;
  const dir = stateDir || engine?.stateDir || engine?.store?.dir || null;
  if (existing && typeof existing.create === "function" && existing.tick && existing.stateDir === dir) return existing;
  const service = new TempWorkspaceSessionService({
    engine,
    stateDir: dir,
    ...(typeof now === "function" ? { now } : {}),
    ...(typeof randomId === "function" ? { randomId } : {}),
    ...(typeof logger === "function" ? { logger } : {}),
  });
  try { engine.tempWorkspaceSessions = service; } catch { /* engine 不可写时仍返回服务，由 tools 接线使用 */ }
  return service;
}
