/**
 * duty.js — 持久 duty 队列（spec 0012 §5；投递/合并规则见 §8）。
 *
 * duty 是「唯一真相 + 唤醒 + 升级」的 owner：watchdog 每 60s 确定性 tick 一次，
 * 零模型调用；本模块只做纯状态机，不持有 timer、不真等待、不发消息、不读文件。
 *
 * 状态机（0012 §5）：
 *
 *   open ──markSent()──▶ sent ──ack()──▶ acked
 *    │                    │
 *    │                    ├─sweep(): attempts < 3 ─▶ 重发（markSent 第 2/3 次）
 *    │                    └─sweep(): attempts = 3 ─▶ escalated
 *    ├──freeze()──▶ frozen ──revive()──▶ open
 *    └──ack()──▶ acked（人类先回复、来不及唤醒也算解决）
 *
 * escalated 语义：三次发送（5/15/45 分钟退避）仍未 ack → 升级为一条摘要 +
 * 面板红点 + 冻结调度，直到人类回复（ack）或 revision 变化（revive）。
 * frozen 语义：被显式冻结的条目不再 due、不参与 sweep、不被升级，也不接受
 * ack；只能在原因消失后 revive 或删除。campaign 被 cancel 时用
 * freezeCampaign() 把该 campaign 的未决条目整体冻结（0012 §2：「cancel 不清理 P0」）。
 *
 * 去重与幂等：
 * - `id = hash(campaignId + kind + revision)`，同一 campaign/kind/revision 只有一条；
 * - `dedupeKey = sha256(kind|campaignId|revision|payloadHash)`，enqueue 幂等：
 *   已存在同 dedupeKey 的条目时返回原条目（created:false），acked 的条目不会被复活；
 * - `markSent` / `ack` / `freeze` / `revive` 都幂等或显式报冲突，重复 tick 不会
 *   重复升级（sweep 只读判定 resend，escalate 是状态迁移）。
 *
 * 时钟：构造参数 `now: () => number|Date`；所有对外存的时间字段是 ISO 字符串，
 * 内部比较用毫秒。测试不需要 sleep。
 *
 * 导出（签名）：
 *   dutyId({campaignId, kind, revision}) -> "du_<16hex>"
 *   dedupeKeyOf({kind, campaignId, revision, payloadHash}) -> 64hex
 *   priorityOf(kind) -> 0..8
 *   escalationDelayMs(attempt) -> ms
 *   new DutyQueue({now?, nonceFactory?, tickSeq?, items?}) -> queue
 *   queue.enqueue(spec) -> {item, created, updated, duplicate}
 *   queue.markSent(id, {nonce?, messageId?, at?}) -> {ok, item, attempt}
 *   queue.ack(id, {resolvedBy?, messageId?, at?}) -> {ok, duplicate, item}
 *   queue.sweep(now?) -> {wake, resend, escalated}
 *   queue.due(now?, {horizonMs?}) -> items
 *   queue.freeze(id, {reason?, at?}) / queue.revive(id, {revision?, reason?, at?})
 *   queue.snapshot() / queue.toJSON() / DutyQueue.fromJSON(raw, {now?})
 *   mergeBatch(items, {horizonMs?}) -> {ids, text, priority, count}
 *   new DutyWakeLimiter({now?, minIntervalMs?, maxPerHour?})
 *
 * 不负责：发消息、选择项目负责人、读 campaign（由 engine/watchdog 接线）。
 */
import { randomBytes } from "node:crypto";
import { SYSTEM_RESOLVERS } from "./state-view.js";
import { canonicalJson, sha256 } from "./ledger.js";
import { normalizeLegacyDutyKind } from "./legacy-owner-compat.js";

/** duty.json 版本（0012 §5）。 */
export const DUTY_VERSION = 2;
export const DUTY_IDENTITY_VERSION = 2;

/** 状态全集。 */
export const DUTY_STATES = Object.freeze(["open", "sent", "acked", "escalated", "frozen"]);

/** duty 类型全集（0012 §5 kind 枚举）。 */
export const DUTY_KINDS = Object.freeze([
  "campaign.blocked",
  "p0.unacked",
  "awaiting-human",
  "restart.interrupted",
  "node.failed",
  "planned.unscheduled",
  "projectOwner.absent",
  "goal.premature_complete",
  "charter.deviation",
]);

/** 优先级枚举（0012 §8：human0 > approval1 > p0 2 > recovery3 > replan4 > verify5 > report6 > cadence7 > goal8）。 */
export const DUTY_PRIORITY = Object.freeze({
  human: 0,
  approval: 1,
  p0: 2,
  recovery: 3,
  replan: 4,
  verify: 5,
  report: 6,
  cadence: 7,
  goal: 8,
});

/** kind → 优先级。未知 kind 在 enqueue 时就被拒绝，不做启发式猜测。 */
export const DUTY_PRIORITY_BY_KIND = Object.freeze({
  "awaiting-human": DUTY_PRIORITY.human,
  "charter.deviation": DUTY_PRIORITY.approval,
  "p0.unacked": DUTY_PRIORITY.p0,
  "campaign.blocked": DUTY_PRIORITY.recovery,
  "restart.interrupted": DUTY_PRIORITY.recovery,
  "node.failed": DUTY_PRIORITY.recovery,
  "projectOwner.absent": DUTY_PRIORITY.recovery,
  "planned.unscheduled": DUTY_PRIORITY.replan,
  "goal.premature_complete": DUTY_PRIORITY.goal,
});

/** 三次未 ack 的退避阶梯（分钟）：5 → 15 → 45，第 3 次仍未 ack 即升级。 */
export const ESCALATION_MINUTES = Object.freeze([5, 15, 45]);

/** 最多发送次数；第 MAX_SEND_ATTEMPTS 次超时后升级。 */
export const MAX_SEND_ATTEMPTS = ESCALATION_MINUTES.length;

/** §8：每项目负责人 60 秒最多 1 次 steer，把 due ≤ now+60s 的合并成 `[DUTY] ids=…`。 */
export const WAKE_MIN_INTERVAL_MS = 60_000;
export const WAKE_HORIZON_MS = 60_000;
export const WAKE_MAX_PER_HOUR = 12;

/** 状态迁移表：只允许这里的边，非法迁移抛 duty_conflict。 */
export const DUTY_TRANSITIONS = Object.freeze({
  open: Object.freeze(["sent", "acked", "frozen"]),
  sent: Object.freeze(["sent", "acked", "escalated", "frozen"]),
  acked: Object.freeze([]),
  escalated: Object.freeze(["open", "acked"]),
  frozen: Object.freeze(["open"]),
});

const DUTY_ERROR_STATUS = Object.freeze({
  duty_invalid: 422,
  duty_conflict: 409,
  duty_not_found: 404,
  duty_frozen: 409,
});

const ID_PREFIX = "du_";

/** duty 操作错误；`status` 与 REST 语义对齐。 */
export class DutyError extends Error {
  constructor(code, message, details = null) {
    const status = DUTY_ERROR_STATUS[code];
    if (!status) throw new TypeError(`unknown DutyError code: ${code}`);
    super(message || code);
    this.name = "DutyError";
    this.code = code;
    this.status = status;
    if (details !== null) this.details = details;
  }
}

function invalid(field, reason) {
  return new DutyError("duty_invalid", `invalid ${field}: ${reason}`, { field, reason });
}

function conflict(message, details = null) {
  return new DutyError("duty_conflict", message, details);
}

/** 毫秒时钟归一：number、Date 或返回 number/Date 的函数。 */
function toMs(value) {
  if (typeof value === "function") return toMs(value());
  if (value instanceof Date) return value.getTime();
  if (typeof value === "number" && Number.isFinite(value)) return value;
  throw invalid("now", "must be a number, Date, or a function returning one");
}

function iso(ms) {
  return new Date(ms).toISOString();
}

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function assertNonEmptyString(field, value, maxLength = 256) {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw invalid(field, "must be a non-empty string");
  }
  if (value.length > maxLength) throw invalid(field, `must be at most ${maxLength} characters`);
  if (/[\u0000-\u001f\u007f]/.test(value)) throw invalid(field, "must not contain control characters");
  return value;
}

function assertOptionalIdentifier(field, value, maxLength = 256) {
  if (value === null || value === undefined || value === "") return null;
  return assertNonEmptyString(field, value, maxLength);
}

function assertRevision(value) {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    throw invalid("revision", "must be a safe integer >= 0");
  }
  return value;
}

function assertSha256Hex(field, value) {
  if (typeof value !== "string" || !/^[0-9a-f]{64}$/.test(value)) {
    throw invalid(field, "must be 64 lowercase hex characters");
  }
  return value;
}

/** `id = hash(campaignId + kind + revision)`（0012 §5），固定前缀便于面板识别。 */
export function dutyId({ campaignId = null, kind, revision = 0 } = {}) {
  if (!DUTY_KINDS.includes(kind)) throw invalid("kind", `unknown duty kind ${JSON.stringify(String(kind))}`);
  assertRevision(revision);
  const campaign = campaignId === null || campaignId === undefined ? "" : assertNonEmptyString("campaignId", campaignId, 200);
  return `${ID_PREFIX}${sha256(`${campaign}\u0000${kind}\u0000${revision}`).slice(0, 16)}`;
}

/** `dedupeKey = sha256(kind|campaignId|revision|payloadHash)`（0012 §8）。 */
/** W70-1 duty v2 身份：subjectKey + occurrenceKey（同一主体的新发生即新 duty，旧 closed 不复活）。 */
export function dutyIdOfV2({ campaignId = null, kind, subjectKey = "", occurrenceKey = "" } = {}) {
  if (!DUTY_KINDS.includes(kind)) throw invalid("kind", `unknown duty kind ${JSON.stringify(String(kind))}`);
  const campaign = campaignId === null || campaignId === undefined ? "" : assertNonEmptyString("campaignId", campaignId, 200);
  const subject = assertOptionalIdentifier("subjectKey", subjectKey, 200) ?? "";
  const occurrence = assertOptionalIdentifier("occurrenceKey", occurrenceKey, 200) ?? "";
  return `${ID_PREFIX}${sha256(`${campaign}\u0000${kind}\u0000${subject}\u0000${occurrence}`).slice(0, 16)}`;
}

/** W70-1 duty v2 dedupeKey：kind|campaignId|revision|subjectKey|occurrenceKey|payloadHash。 */
export function dedupeKeyOfV2({ kind, campaignId = null, revision = 0, subjectKey = "", occurrenceKey = "", payloadHash = "" } = {}) {
  if (!DUTY_KINDS.includes(kind)) throw invalid("kind", `unknown duty kind ${JSON.stringify(String(kind))}`);
  assertRevision(revision);
  const campaign = campaignId === null || campaignId === undefined ? "" : assertNonEmptyString("campaignId", campaignId, 200);
  const payload = payloadHash === null || payloadHash === undefined || payloadHash === ""
    ? ""
    : assertSha256Hex("payloadHash", payloadHash);
  return sha256(`${kind}|${campaign}|${revision}|${subjectKey || ""}|${occurrenceKey || ""}|${payload}`);
}

export function dedupeKeyOf({ kind, campaignId = null, revision = 0, payloadHash = "" } = {}) {
  if (!DUTY_KINDS.includes(kind)) throw invalid("kind", `unknown duty kind ${JSON.stringify(String(kind))}`);
  assertRevision(revision);
  const campaign = campaignId === null || campaignId === undefined ? "" : assertNonEmptyString("campaignId", campaignId, 200);
  const payload = payloadHash === null || payloadHash === undefined || payloadHash === ""
    ? ""
    : assertSha256Hex("payloadHash", payloadHash);
  return sha256(`${kind}|${campaign}|${revision}|${payload}`);
}

/** kind 对应的优先级；未知 kind 返回 null（调用方 fail-closed）。 */
export function priorityOf(kind) {
  return Object.prototype.hasOwnProperty.call(DUTY_PRIORITY_BY_KIND, kind) ? DUTY_PRIORITY_BY_KIND[kind] : null;
}

/** 第 attempt 次发送后的 ack 等待时长（毫秒）；越界按最后一档处理。 */
export function escalationDelayMs(attempt) {
  if (typeof attempt !== "number" || !Number.isSafeInteger(attempt) || attempt < 1) {
    throw invalid("attempt", "must be a positive integer");
  }
  const index = Math.min(attempt, ESCALATION_MINUTES.length) - 1;
  return ESCALATION_MINUTES[index] * 60_000;
}

/** 深拷贝一个条目：条目是扁平对象，浅拷贝即可保证调用方改不到内部状态。 */
function cloneItem(item) {
  return { ...item };
}

function compareItems(a, b) {
  if (a.priority !== b.priority) return a.priority - b.priority;
  if (a.createdAt !== b.createdAt) return a.createdAt < b.createdAt ? -1 : 1;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

/**
 * 归一化从磁盘读回的条目：缺字段/类型错抛 duty_invalid。
 * 允许缺省 state（按 open）与 attempts（按 0），其余必填字段必须存在。
 */
function normalizeCurrentDutyItem(raw) {
  if (!isPlainObject(raw)) throw invalid("item", "must be an object");
  const id = assertNonEmptyString("id", raw.id, 64);
  if (!id.startsWith(ID_PREFIX)) throw invalid("id", `must start with ${ID_PREFIX}`);
  if (!DUTY_KINDS.includes(raw.kind)) throw invalid("kind", `unknown duty kind ${JSON.stringify(String(raw.kind))}`);
  const workspaceId = assertNonEmptyString("workspaceId", raw.workspaceId, 200);
  const campaignId = assertOptionalIdentifier("campaignId", raw.campaignId, 200);
  const revision = assertRevision(raw.revision ?? 0);
  const state = raw.state ?? "open";
  if (!DUTY_STATES.includes(state)) throw invalid("state", `unknown state ${JSON.stringify(String(state))}`);
  const attempts = raw.attempts ?? 0;
  if (typeof attempts !== "number" || !Number.isSafeInteger(attempts) || attempts < 0 || attempts > MAX_SEND_ATTEMPTS) {
    throw invalid("attempts", `must be an integer 0..${MAX_SEND_ATTEMPTS}`);
  }
  if (state === "sent" && attempts === 0) throw invalid("attempts", "sent item must have attempts >= 1");
  const createdAt = assertTimestamp("createdAt", raw.createdAt);
  const updatedAt = assertTimestamp("updatedAt", raw.updatedAt ?? createdAt);
  const priority = raw.priority ?? priorityOf(raw.kind);
  if (typeof priority !== "number" || !Number.isSafeInteger(priority) || priority < 0) {
    throw invalid("priority", "must be a non-negative integer");
  }
  const dedupe = raw.dedupeKey ?? dedupeKeyOf({
    kind: raw.kind, campaignId, revision, payloadHash: raw.payloadHash || "",
  });
  assertSha256Hex("dedupeKey", dedupe);
  const payloadHash = raw.payloadHash === null || raw.payloadHash === undefined || raw.payloadHash === ""
    ? null
    : assertSha256Hex("payloadHash", raw.payloadHash);
  const nextWakeAt = raw.nextWakeAt === null || raw.nextWakeAt === undefined
    ? (state === "open" ? createdAt : null)
    : assertTimestamp("nextWakeAt", raw.nextWakeAt);
  const ackDeadline = raw.ackDeadline === null || raw.ackDeadline === undefined
    ? null
    : assertTimestamp("ackDeadline", raw.ackDeadline);
  const lastWakeAt = raw.lastWakeAt === null || raw.lastWakeAt === undefined
    ? null
    : assertTimestamp("lastWakeAt", raw.lastWakeAt);
  return {
    id,
    dedupeKey: dedupe,
    workspaceId,
    campaignId,
    kind: raw.kind,
    priority,
    state,
    revision,
    attempts,
    createdAt,
    updatedAt,
    lastWakeAt,
    nextWakeAt,
    ackDeadline,
    nonce: assertOptionalIdentifier("nonce", raw.nonce, 64),
    messageId: assertOptionalIdentifier("messageId", raw.messageId, 200),
    resolvedBy: assertOptionalIdentifier("resolvedBy", raw.resolvedBy, 100),
    resolvedAt: raw.resolvedAt === null || raw.resolvedAt === undefined ? null : assertTimestamp("resolvedAt", raw.resolvedAt),
    frozenReason: assertOptionalIdentifier("frozenReason", raw.frozenReason, 300),
    escalatedAt: raw.escalatedAt === null || raw.escalatedAt === undefined ? null : assertTimestamp("escalatedAt", raw.escalatedAt),
    escalationReason: assertOptionalIdentifier("escalationReason", raw.escalationReason, 300),
    payloadHash,
    // W70-1：v2 身份；v1 旧条目读时归一（subjectKey=null, occurrenceKey="legacy"，id 不变，不复活已闭环）
    subjectKey: assertOptionalIdentifier("subjectKey", raw.subjectKey, 200),
    occurrenceKey: assertOptionalIdentifier("occurrenceKey", raw.occurrenceKey, 200) ?? "legacy",
    dutyVersion: raw.dutyVersion === 2 ? 2 : 1,
    resolvedReason: assertOptionalIdentifier("resolvedReason", raw.resolvedReason, 300),
    lastSeenAt: raw.lastSeenAt === null || raw.lastSeenAt === undefined ? null : assertTimestamp("lastSeenAt", raw.lastSeenAt),
    softAckAt: raw.softAckAt === null || raw.softAckAt === undefined ? null : assertTimestamp("softAckAt", raw.softAckAt),
    softAckBy: assertOptionalIdentifier("softAckBy", raw.softAckBy, 200),
    softAck: isPlainObject(raw.softAck) ? { ...raw.softAck } : null,
  };
}

/**
 * 历史 duty kind 别名 → 当前 kind。kind 参与身份 hash，因此同时把 v1/v2
 * 的 id/dedupeKey 按原公式重算为新 kind（其余状态、payloadHash、时间线不动）。
 */
function upgradeLegacyDutyItem(raw) {
  if (!isPlainObject(raw)) return raw;
  const nextKind = normalizeLegacyDutyKind(raw.kind);
  if (nextKind === raw.kind) return raw;
  const campaignId = raw.campaignId ?? null;
  const revision = raw.revision ?? 0;
  const payloadHash = raw.payloadHash || "";
  const out = { ...raw, kind: nextKind };
  if (raw.dutyVersion === DUTY_IDENTITY_VERSION) {
    const subjectKey = raw.subjectKey || "";
    const occurrenceKey = raw.occurrenceKey || "legacy";
    out.id = dutyIdOfV2({ campaignId, kind: nextKind, subjectKey, occurrenceKey });
    out.dedupeKey = dedupeKeyOfV2({ kind: nextKind, campaignId, revision, subjectKey, occurrenceKey, payloadHash });
  } else {
    out.id = dutyId({ campaignId, kind: nextKind, revision });
    out.dedupeKey = dedupeKeyOf({ kind: nextKind, campaignId, revision, payloadHash });
  }
  return out;
}

export function normalizeDutyItem(raw) {
  return normalizeCurrentDutyItem(upgradeLegacyDutyItem(raw));
}

function assertTimestamp(field, value) {
  if (typeof value !== "string" || Number.isNaN(Date.parse(value))) {
    throw invalid(field, "must be an ISO timestamp");
  }
  return new Date(Date.parse(value)).toISOString();
}

/**
 * 持久 duty 队列。单进程内存态；持久化由调用方把 snapshot() 写进 duty.json。
 * 所有变更同步完成，没有 await/timer。
 */
export class DutyQueue {
  constructor({
    now = () => Date.now(),
    nonceFactory = () => randomBytes(8).toString("hex"),
    version = DUTY_VERSION,
    tickSeq = 0,
    items = [],
    logger = () => {},
  } = {}) {
    if (typeof now !== "function") throw invalid("now", "must be a function");
    if (typeof nonceFactory !== "function") throw invalid("nonceFactory", "must be a function");
    if (version !== DUTY_VERSION) throw invalid("version", `unsupported duty version ${version}`);
    if (typeof tickSeq !== "number" || !Number.isSafeInteger(tickSeq) || tickSeq < 0) {
      throw invalid("tickSeq", "must be a safe integer >= 0");
    }
    if (!Array.isArray(items)) throw invalid("items", "must be an array");
    this._now = now;
    this._nonce = nonceFactory;
    this._version = version;
    this._tickSeq = tickSeq;
    this._items = new Map();
    this._byDedupe = new Map();
    this._skipped = [];
    for (const raw of items) {
      try {
        const item = normalizeDutyItem(raw);
        if (this._items.has(item.id)) throw invalid("id", `duplicate id ${item.id}`);
        this._items.set(item.id, item);
        this._byDedupe.set(item.dedupeKey, item);
      } catch (error) {
        this._skipped.push({ reason: String(error?.message || error), raw });
        logger(`duty item skipped: ${String(error?.message || error)}`);
      }
    }
  }

  get tickSeq() {
    return this._tickSeq;
  }

  get size() {
    return this._items.size;
  }

  /** 从磁盘恢复时被跳过的条目（形状非法/重复 id），供 engine 记日志与告警。 */
  get skipped() {
    return this._skipped.slice();
  }

  /**
   * 入队/更新一个 duty。幂等：同 dedupeKey 已存在时返回原条目。
   * 同 id 但 payload 变了且尚未 acked 时只更新 payloadHash/dedupeKey（不算新建）。
   */
  enqueue(options = {}) {
    if (!isPlainObject(options)) throw invalid("options", "must be an object");
    const workspaceId = assertNonEmptyString("workspaceId", options.workspaceId, 200);
    const campaignId = assertOptionalIdentifier("campaignId", options.campaignId, 200);
    const kind = options.kind;
    if (!DUTY_KINDS.includes(kind)) throw invalid("kind", `unknown duty kind ${JSON.stringify(String(options.kind))}`);
    const revision = options.revision === undefined ? 0 : assertRevision(options.revision);
    const nowMs = toMs(options.now === undefined ? this._now : options.now);
    const at = iso(nowMs);

    let payloadHash = null;
    if (options.payloadHash !== undefined && options.payloadHash !== null && options.payloadHash !== "") {
      payloadHash = assertSha256Hex("payloadHash", options.payloadHash);
    } else if (options.payload !== undefined && options.payload !== null) {
      payloadHash = sha256(canonicalJson(options.payload));
    }
    // W70-1 v2：传入 subjectKey/occurrenceKey 即按发生实例取身份；缺省退回 v1 兼容身份。
    const v2Identity = options.subjectKey !== undefined && options.subjectKey !== null && options.subjectKey !== ""
      || options.occurrenceKey !== undefined && options.occurrenceKey !== null && options.occurrenceKey !== "";
    const subjectKey = assertOptionalIdentifier("subjectKey", options.subjectKey, 200);
    const occurrenceKey = v2Identity
      ? (assertOptionalIdentifier("occurrenceKey", options.occurrenceKey, 200) ?? "default")
      : "legacy";
    const key = options.dedupeKey === undefined || options.dedupeKey === null || options.dedupeKey === ""
      ? (v2Identity
        ? dedupeKeyOfV2({ kind, campaignId, revision, subjectKey: subjectKey || "", occurrenceKey, payloadHash: payloadHash || "" })
        : dedupeKeyOf({ kind, campaignId, revision, payloadHash: payloadHash || "" }))
      : assertSha256Hex("dedupeKey", options.dedupeKey);
    const id = options.id === undefined || options.id === null || options.id === ""
      ? (v2Identity ? dutyIdOfV2({ campaignId, kind, subjectKey: subjectKey || "", occurrenceKey }) : dutyId({ campaignId, kind, revision }))
      : assertNonEmptyString("id", options.id, 64);

    const existing = this._items.get(id) || this._byDedupe.get(key);
    if (existing) {
      // 已闭环（acked）或冻结（frozen）的同一 occurrence 绝不复活：即使 payload/身份漂移也只报 duplicate。
      // 新发生必须换 occurrenceKey（得到新 id）才允许新建。
      if (existing.state === "acked" || existing.state === "frozen") {
        return { item: cloneItem(existing), created: false, updated: false, duplicate: true };
      }
      if (existing.dedupeKey === key) {
        existing.lastSeenAt = at;
        return { item: cloneItem(existing), created: false, updated: false, duplicate: true };
      }
      // 同一身份下 payload 变化：更新负载标识，保留状态与时间线。
      this._byDedupe.delete(existing.dedupeKey);
      existing.dedupeKey = key;
      existing.payloadHash = payloadHash;
      existing.updatedAt = at;
      existing.lastSeenAt = at;
      this._byDedupe.set(key, existing);
      return { item: cloneItem(existing), created: false, updated: true, duplicate: true };
    }

    const priority = options.priority === undefined || options.priority === null ? priorityOf(kind) : options.priority;
    if (typeof priority !== "number" || !Number.isSafeInteger(priority) || priority < 0) {
      throw invalid("priority", "must be a non-negative integer");
    }
    const item = {
      id,
      dedupeKey: key,
      workspaceId,
      campaignId,
      kind,
      priority,
      state: "open",
      revision,
      attempts: 0,
      createdAt: at,
      updatedAt: at,
      lastWakeAt: null,
      nextWakeAt: at,
      ackDeadline: null,
      nonce: this._makeNonce(),
      messageId: null,
      resolvedBy: null,
      resolvedAt: null,
      frozenReason: null,
      escalatedAt: null,
      escalationReason: null,
      payloadHash,
      subjectKey,
      occurrenceKey,
      dutyVersion: v2Identity ? DUTY_IDENTITY_VERSION : 1,
      resolvedReason: null,
      lastSeenAt: at,
      softAckAt: null,
      softAckBy: null,
      softAck: null,
    };
    this._items.set(id, item);
    this._byDedupe.set(key, item);
    return { item: cloneItem(item), created: true, updated: false, duplicate: false };
  }

  get(id) {
    const item = this._items.get(id);
    return item ? cloneItem(item) : null;
  }

  /** 按状态/workspace/campaign/kind 过滤；结果按优先级 + createdAt + id 排序。 */
  list({ state, workspaceId, campaignId, kind } = {}) {
    const out = [];
    for (const item of this._items.values()) {
      if (state !== undefined && item.state !== state) continue;
      if (workspaceId !== undefined && item.workspaceId !== workspaceId) continue;
      if (campaignId !== undefined && item.campaignId !== campaignId) continue;
      if (kind !== undefined && item.kind !== kind) continue;
      out.push(cloneItem(item));
    }
    return out.sort(compareItems);
  }

  /**
   * 到期待唤醒：只返回 open 且 nextWakeAt <= now+horizonMs 的条目。
   * frozen/escalated/sent/acked 一律不返回；纯查询，不改状态。
   */
  due(now = this._now, { horizonMs = 0 } = {}) {
    if (typeof horizonMs !== "number" || !Number.isSafeInteger(horizonMs) || horizonMs < 0) {
      throw invalid("horizonMs", "must be a safe integer >= 0");
    }
    const limit = toMs(now) + horizonMs;
    return this.list({ state: "open" })
      .filter((item) => item.nextWakeAt !== null && Date.parse(item.nextWakeAt) <= limit);
  }

  /** 已过 ackDeadline 但还没升级的 sent 条目（纯查询，sweep 用它生成 resend）。 */
  overdue(now = this._now) {
    const limit = toMs(now);
    return this.list({ state: "sent" })
      .filter((item) => item.ackDeadline !== null && Date.parse(item.ackDeadline) <= limit);
  }

  /**
   * 一次 tick 的判定：open 到期唤醒 + sent 超时重发/升级。
   * 幂等：重复调用同一时刻不会重复升级（escalate 迁移状态），
   * resend 只是查询结果，真正的 attempts++ 发生在 markSent。
   */
  sweep(now = this._now) {
    const nowMs = toMs(now);
    const at = iso(nowMs);
    const wake = this.due(nowMs);
    const resend = [];
    const escalated = [];
    for (const view of this.overdue(nowMs)) {
      const item = this._items.get(view.id);
      if (!item) continue;
      if (item.attempts >= MAX_SEND_ATTEMPTS) {
        this._transition(item, "escalated");
        item.escalatedAt = at;
        item.escalationReason = "ack_missed";
        item.updatedAt = at;
        escalated.push(cloneItem(item));
      } else {
        resend.push(cloneItem(item));
      }
    }
    return { wake, resend, escalated };
  }

  /**
   * 标记已发送（一次唤醒一条/一批）。open|sent → sent。
   * attempts 每次 +1，ackDeadline = at + 退避阶梯；第 4 次直接拒绝（应先 sweep 升级）。
   */
  markSent(id, { nonce, messageId = null, at } = {}) {
    const item = this._require(id);
    if (item.state !== "open" && item.state !== "sent") {
      throw conflict(`cannot markSent from state ${item.state}`, { id, state: item.state });
    }
    if (item.attempts >= MAX_SEND_ATTEMPTS) {
      throw conflict("send attempts exhausted; sweep must escalate", { id, attempts: item.attempts });
    }
    const nowMs = toMs(at === undefined ? this._now : at);
    this._transition(item, "sent");
    const attempt = item.attempts + 1;
    item.attempts = attempt;
    item.lastWakeAt = iso(nowMs);
    item.ackDeadline = iso(nowMs + escalationDelayMs(attempt));
    item.nextWakeAt = item.ackDeadline;
    item.nonce = nonce === undefined || nonce === null ? this._makeNonce() : assertNonEmptyString("nonce", nonce, 64);
    item.messageId = assertOptionalIdentifier("messageId", messageId, 200);
    item.updatedAt = iso(nowMs);
    return { ok: true, item: cloneItem(item), attempt };
  }

  /**
   * 确认/解决。open|sent|escalated → acked；acked 再 ack 返回 duplicate:true。
   * frozen 拒绝（409 duty_frozen）：冻结条目必须先 revive。
   */
  ack(id, { resolvedBy = "human", messageId = null, reason = null, resolvedReason = null, at } = {}) {
    const item = this._require(id);
    if (item.state === "frozen") throw new DutyError("duty_frozen", `duty ${id} is frozen`, { id });
    const by = assertNonEmptyString("resolvedBy", resolvedBy, 100);
    // W70-1：resolvedBy 白名单。p0.unacked 只能由人类强回执（human）、报告被 supersede/终态系统关闭，
    // 或 0047 G6 的投递策略关闭（policy:no_agent_p0_delivery，不再对 AI 会话空转投递）；
    // 系统软态/口语留痕不得走 ack；其它 kind 允许白名单内的 system:* 自动闭环。
    const systemOk = SYSTEM_RESOLVERS.includes(by);
    if (by !== "human") {
      const systemPrefix = by.startsWith("system:") || by.startsWith("policy:");
      if (!systemPrefix || !systemOk) {
        throw invalid("resolvedBy", `resolvedBy ${JSON.stringify(by)} not allowed`);
      }
      if (item.kind === "p0.unacked"
        && !["system:report_superseded", "system:report_closed", "policy:no_agent_p0_delivery"].includes(by)) {
        throw invalid("resolvedBy", `p0.unacked can only be resolved by human or report closure, got ${by}`);
      }
    }
    if (item.kind === "p0.unacked" && by === "human" && item.ackChannel === "chairman_chat") {
      throw invalid("resolvedBy", "soft chairman_chat record cannot ack p0.unacked");
    }
    if (item.state === "acked") return { ok: true, duplicate: true, item: cloneItem(item) };
    const nowMs = toMs(at === undefined ? this._now : at);
    this._transition(item, "acked");
    item.resolvedBy = by;
    item.resolvedAt = iso(nowMs);
    item.resolvedReason = assertOptionalIdentifier("resolvedReason", resolvedReason ?? reason, 300);
    item.messageId = assertOptionalIdentifier("messageId", messageId, 200) ?? item.messageId;
    item.updatedAt = iso(nowMs);
    return { ok: true, duplicate: false, item: cloneItem(item) };
  }

  /** W70-1 自动 retract：系统派生事实消失时闭环 duty（resolvedBy 必须系统白名单）。 */
  retract(id, { resolvedBy = "system:retracted", reason = null, at } = {}) {
    if (resolvedBy === "human") throw invalid("resolvedBy", "retract must be a system resolver");
    return this.ack(id, { resolvedBy, reason: reason || resolvedBy, at });
  }

  /**
   * W70-1 通道②（项目负责人口语转述留痕）：只记 softAck（verifiedHumanAck:false），
   * 不改变 state（不写 acked/closed），只抑制该 occurrence 对项目负责人的重复催办。
   */
  recordSoftAck(id, { by = "agent", quoteSummary = "", at } = {}) {
    const item = this._require(id);
    if (item.state === "acked" || item.state === "frozen") return { ok: true, duplicate: true, item: cloneItem(item) };
    const nowMs = toMs(at === undefined ? this._now : at);
    const atIso = iso(nowMs);
    item.softAckAt = atIso;
    item.softAckBy = assertNonEmptyString("by", String(by), 200);
    item.softAck = {
      verifiedHumanAck: false,
      ackVia: "chairman_chat",
      reportedByAgentId: item.softAckBy,
      recordedAt: atIso,
      quoteSummary: String(quoteSummary || "").slice(0, 300),
    };
    item.lastSeenAt = atIso;
    // 注意：不改 state/resolvedBy/resolvedAt，条目仍是 open/sent/escalated，P0 指标与筛选不降。
    return { ok: true, duplicate: false, item: cloneItem(item) };
  }

  /** 冻结：open|sent|escalated → frozen。已 acked 拒绝（历史已解决，不再冷冻）。 */
  freeze(id, { reason = "frozen", at } = {}) {
    const item = this._require(id);
    if (item.state === "acked") throw conflict(`duty ${id} already acked`, { id });
    if (item.state === "frozen") return { ok: true, duplicate: true, item: cloneItem(item) };
    const nowMs = toMs(at === undefined ? this._now : at);
    this._transition(item, "frozen");
    item.frozenReason = assertNonEmptyString("reason", reason, 300);
    item.updatedAt = iso(nowMs);
    return { ok: true, duplicate: false, item: cloneItem(item) };
  }

  /** 冻结某个 campaign 的全部未决条目（cancel 清理用）；返回冻结条数。 */
  freezeCampaign(campaignId, { reason = "campaign.cancelled", at } = {}) {
    const target = assertNonEmptyString("campaignId", campaignId, 200);
    let count = 0;
    for (const item of this._items.values()) {
      if (item.campaignId !== target) continue;
      if (item.state === "acked" || item.state === "frozen") continue;
      this.freeze(item.id, { reason, at });
      count += 1;
    }
    return count;
  }

  /**
   * 解冻/降级后重开：frozen|escalated → open，attempts 归零、nonce 轮换。
   * revision 变化时按 0012 的 id 规则换 id（旧 id 删除，返回 renamedFrom）。
   */
  revive(id, { revision, reason = null, at } = {}) {
    const item = this._require(id);
    if (item.state !== "frozen" && item.state !== "escalated") {
      throw conflict(`cannot revive from state ${item.state}`, { id, state: item.state });
    }
    const nowMs = toMs(at === undefined ? this._now : at);
    const atIso = iso(nowMs);
    const nextRevision = revision === undefined ? item.revision : assertRevision(revision);
    const nextId = item.dutyVersion === DUTY_IDENTITY_VERSION
      ? dutyIdOfV2({ campaignId: item.campaignId, kind: item.kind, subjectKey: item.subjectKey || "", occurrenceKey: item.occurrenceKey || "legacy" })
      : dutyId({ campaignId: item.campaignId, kind: item.kind, revision: nextRevision });
    if (nextId !== item.id && this._items.has(nextId)) {
      throw conflict(`revived duty id ${nextId} already exists`, { id, nextId });
    }
    this._transition(item, "open");
    item.state = "open";
    item.revision = nextRevision;
    item.attempts = 0;
    item.ackDeadline = null;
    item.lastWakeAt = null;
    item.nextWakeAt = atIso;
    item.nonce = this._makeNonce();
    item.messageId = null;
    item.resolvedBy = null;
    item.resolvedAt = null;
    item.frozenReason = null;
    item.escalatedAt = null;
    item.escalationReason = null;
    item.updatedAt = atIso;
    item.dedupeKey = item.dutyVersion === DUTY_IDENTITY_VERSION
      ? dedupeKeyOfV2({
        kind: item.kind, campaignId: item.campaignId, revision: nextRevision,
        subjectKey: item.subjectKey || "", occurrenceKey: item.occurrenceKey || "legacy", payloadHash: item.payloadHash || "",
      })
      : dedupeKeyOf({
        kind: item.kind, campaignId: item.campaignId, revision: nextRevision, payloadHash: item.payloadHash || "",
      });
    item.resolvedReason = null;
    item.softAckAt = null;
    item.softAckBy = null;
    item.softAck = null;
    item.id = nextId;
    this._items.delete(id);
    this._items.set(nextId, item);
    this._byDedupe.set(item.dedupeKey, item);
    return { ok: true, item: cloneItem(item), renamedFrom: id === nextId ? null : id };
  }

  /**
   * W70-1：把旧 v1 条目原地升级为 v2 发生实例身份（id/dedupeKey 按 subjectKey+occurrenceKey 重算），
   * 保留状态/attempts/时间线；目标 id 已存在或条目非 v1 时返回 null（由调用方按已有项对账）。
   */
  upgradeLegacyItem(id, { subjectKey = "", occurrenceKey = "default" } = {}) {
    const item = this._items.get(id);
    if (!item || item.dutyVersion === DUTY_IDENTITY_VERSION) return null;
    const subject = assertOptionalIdentifier("subjectKey", subjectKey, 200) || "";
    const occurrence = assertOptionalIdentifier("occurrenceKey", occurrenceKey, 200) || "default";
    const nextId = dutyIdOfV2({ campaignId: item.campaignId, kind: item.kind, subjectKey: subject, occurrenceKey: occurrence });
    if (nextId !== id && this._items.has(nextId)) return null;
    this._items.delete(id);
    item.subjectKey = subject || null;
    item.occurrenceKey = occurrence;
    item.dutyVersion = DUTY_IDENTITY_VERSION;
    item.id = nextId;
    item.dedupeKey = dedupeKeyOfV2({
      kind: item.kind, campaignId: item.campaignId, revision: item.revision,
      subjectKey: subject, occurrenceKey: occurrence, payloadHash: item.payloadHash || "",
    });
    this._items.set(nextId, item);
    this._byDedupe.set(item.dedupeKey, item);
    return nextId;
  }

  /** 删除（只有测试/人工清理用；正式流程用 ack/freeze）。 */
  remove(id) {
    const item = this._items.get(id);
    if (!item) return false;
    this._items.delete(id);
    if (this._byDedupe.get(item.dedupeKey)?.id === id) this._byDedupe.delete(item.dedupeKey);
    return true;
  }

  /** single-flight tick 的持久序号：先自增再执行，重启后序号不回退。 */
  nextTickSeq() {
    this._tickSeq += 1;
    return this._tickSeq;
  }

  /** 最早一条 open 的 nextWakeAt（毫秒）；watchdog 用它决定下次 tick 间隔。 */
  earliestWakeAt() {
    let earliest = null;
    for (const item of this._items.values()) {
      if (item.state !== "open" || item.nextWakeAt === null) continue;
      const ms = Date.parse(item.nextWakeAt);
      if (earliest === null || ms < earliest) earliest = ms;
    }
    return earliest;
  }

  counts() {
    const out = { total: this._items.size };
    for (const state of DUTY_STATES) out[state] = 0;
    for (const item of this._items.values()) out[item.state] += 1;
    return out;
  }

  /** 确定性快照：条目按 id 排序，保证同状态写盘/比对稳定。 */
  snapshot() {
    const items = [...this._items.values()].map(cloneItem).sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    return { version: this._version, tickSeq: this._tickSeq, items };
  }

  toJSON() {
    return this.snapshot();
  }

  /** 从 duty.json 恢复；version 不支持直接拒绝，坏条目跳过并记入 skipped。 */
  static fromJSON(raw, { now = () => Date.now(), nonceFactory, logger } = {}) {
    if (!isPlainObject(raw)) throw invalid("duty", "must be an object");
    const version = raw.version ?? DUTY_VERSION;
    // W70-1：读兼容 v1（旧条目 id/dedupeKey 保留、subjectKey=null/occurrenceKey="legacy"），
    // 落盘一律升到 DUTY_VERSION=2；不认识的版本 fail-closed。
    if (version !== 1 && version !== DUTY_VERSION) throw invalid("version", `unsupported duty version ${version}`);
    return new DutyQueue({
      now,
      nonceFactory,
      logger,
      version: DUTY_VERSION,
      tickSeq: raw.tickSeq ?? 0,
      items: Array.isArray(raw.items) ? raw.items : [],
    });
  }

  _require(id) {
    const item = this._items.get(id);
    if (!item) throw new DutyError("duty_not_found", `duty ${id} not found`, { id });
    return item;
  }

  _transition(item, next) {
    const allowed = DUTY_TRANSITIONS[item.state] || [];
    if (!allowed.includes(next)) {
      throw conflict(`illegal transition ${item.state} -> ${next}`, {
        id: item.id, from: item.state, to: next,
      });
    }
    item.state = next;
  }

  _makeNonce() {
    const nonce = this._nonce();
    return assertNonEmptyString("nonce", String(nonce), 64);
  }
}

/**
 * 合并唤醒批次（0012 §8）：把一组 due 条目压成一条 `[DUTY] ids=…` steer。
 * 纯函数：不读时钟、不改队列；ids 按优先级/创建时间排序。
 */
export function mergeBatch(items, { horizonMs = WAKE_HORIZON_MS } = {}) {
  if (!Array.isArray(items)) throw invalid("items", "must be an array");
  if (typeof horizonMs !== "number" || !Number.isSafeInteger(horizonMs) || horizonMs < 0) {
    throw invalid("horizonMs", "must be a safe integer >= 0");
  }
  const sorted = items
    .filter((item) => item && typeof item.id === "string")
    .slice()
    .sort(compareItems);
  const ids = sorted.map((item) => item.id);
  return {
    ids,
    count: ids.length,
    priority: sorted.length > 0 ? sorted[0].priority : null,
    horizonMs,
    text: ids.length === 0 ? "" : `[DUTY] ids=${ids.join(",")}`,
  };
}

/**
 * 唤醒节流：每项目负责人 60 秒最多 1 次 steer，滚动 1 小时最多 12 次（0012 §8）。
 * 空闲批量唤醒若想用 §5 的「≤1 次/5min」，构造时传 minIntervalMs=300000。
 */
export class DutyWakeLimiter {
  constructor({
    now = () => Date.now(),
    minIntervalMs = WAKE_MIN_INTERVAL_MS,
    maxPerHour = WAKE_MAX_PER_HOUR,
  } = {}) {
    if (typeof now !== "function") throw invalid("now", "must be a function");
    if (typeof minIntervalMs !== "number" || !Number.isSafeInteger(minIntervalMs) || minIntervalMs < 0) {
      throw invalid("minIntervalMs", "must be a safe integer >= 0");
    }
    if (typeof maxPerHour !== "number" || !Number.isSafeInteger(maxPerHour) || maxPerHour < 1) {
      throw invalid("maxPerHour", "must be a safe integer >= 1");
    }
    this._now = now;
    this.minIntervalMs = minIntervalMs;
    this.maxPerHour = maxPerHour;
    this._lastAt = null;
    this._window = [];
  }

  /** 是否允许现在发一次唤醒；不允许时给 retryAt（毫秒）。 */
  allow(now = this._now) {
    const nowMs = toMs(now);
    this._prune(nowMs);
    if (this._lastAt !== null && nowMs - this._lastAt < this.minIntervalMs) {
      return {
        ok: false,
        reason: "interval",
        retryAtMs: this._lastAt + this.minIntervalMs,
        retryAt: iso(this._lastAt + this.minIntervalMs),
      };
    }
    if (this._window.length >= this.maxPerHour) {
      const oldest = this._window[0];
      return {
        ok: false,
        reason: "hourly",
        retryAtMs: oldest + 3_600_000,
        retryAt: iso(oldest + 3_600_000),
      };
    }
    return { ok: true, reason: null, retryAtMs: null, retryAt: null };
  }

  /** 记录一次已发出的唤醒；无论 allow 结果如何都记录，由调用方决定是否发。 */
  record(now = this._now) {
    const nowMs = toMs(now);
    this._lastAt = nowMs;
    this._window.push(nowMs);
    this._prune(nowMs);
    return this.snapshot();
  }

  snapshot() {
    return {
      lastAt: this._lastAt === null ? null : iso(this._lastAt),
      windowCount: this._window.length,
      minIntervalMs: this.minIntervalMs,
      maxPerHour: this.maxPerHour,
    };
  }

  _prune(nowMs) {
    const floor = nowMs - 3_600_000;
    while (this._window.length > 0 && this._window[0] <= floor) this._window.shift();
  }
}
