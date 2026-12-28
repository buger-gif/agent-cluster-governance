/**
 * constraints.js — 运行时约束的权威生命周期（spec 0003 §6）。
 *
 * 本模块只做确定性计算：不读写文件、不访问网络、不依赖全局可变状态。
 * 约束是「结构化字段」而不是提示词：enforcement / validation / rule 决定
 * 它由谁、以什么方式执行；scope / timing 决定它作用于哪些节点、何时生效。
 *
 * 术语：
 * - active：当前有效约束集合；`active` 数组的顺序即 revision 的输入顺序。
 * - operation：一次 add / supersede / withdraw；batch 原子应用，失败不产生部分状态。
 * - revision：`cr_` + sha256(canonicalJson({schemaVersion:1, constraints}))
 *   的前 16 位；空集合也有确定 revision。
 *
 * 失败一律抛 `ConstraintError`（fail-closed），调用方不得吞掉后继续。
 */
import { randomBytes } from "node:crypto";
import { canonicalJson, sha256 } from "./ledger.js";

/** enforcement 的固定枚举与输出顺序（去重后按此顺序排列）。 */
export const ENFORCEMENTS = Object.freeze(["prompt", "checklist", "machine", "tool", "approval"]);
/** validation 的固定枚举。 */
export const VALIDATIONS = Object.freeze(["machine", "semantic", "human"]);
/** scope 的五种类型；未知类型拒绝。 */
export const SCOPE_TYPES = Object.freeze(["campaign", "node", "role", "phase", "descendants"]);
/** timing.from 的固定枚举。 */
export const TIMINGS = Object.freeze(["nextNode", "nextTurn", "immediate"]);
/** timing.onChange 的固定枚举。 */
export const ON_CHANGES = Object.freeze(["none", "reverify", "retry", "reapprove"]);
/** 约束状态；新建时只允许 active。 */
export const CONSTRAINT_STATUSES = Object.freeze(["active", "superseded", "withdrawn"]);

/** 约束错误：code 稳定可测，status 只取 409 / 422。 */
export class ConstraintError extends Error {
  /**
   * @param {string} message 人类可读的中文说明
   * @param {{code?: string, status?: 409|422, details?: unknown[]|object}} [options]
   */
  constructor(message, options = {}) {
    super(message);
    this.name = "ConstraintError";
    this.code = typeof options.code === "string" && options.code ? options.code : "invalid_constraint";
    this.status = options.status === 409 ? 409 : 422;
    if (options.details === undefined || options.details === null) this.details = [];
    else if (Array.isArray(options.details)) this.details = options.details;
    else this.details = [options.details];
  }
}

const OPERATION_ACTIONS = Object.freeze(["add", "supersede", "withdraw"]);
const SOURCE_KINDS = Object.freeze(["human", "agent", "integration"]);
const PHASES = Object.freeze(["plan", "execute", "integrate", "verify", "audit"]);
const ROLE_IDS = Object.freeze(["executor", "verifier", "integrator", "cell-leader", "auditor", "planner"]);
const CONSTRAINT_ID_RE = /^ct_[0-9a-f]{12}$/;
const OPERATION_ID_RE = /^co_[0-9a-f]{12}$/;
const REVISION_RE = /^cr_[0-9a-f]{16}$/;
const HASH64_RE = /^[0-9a-f]{64}$/;
const KEY_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const RULE_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const MAX_TEXT = 4000;
const MAX_NOTE = 2000;
const MAX_LIST = 200;

function fail(code, message, details, status = 422) {
  throw new ConstraintError(message, { code, status, details });
}

function isPlainObject(value) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function isNonEmptyString(value) {
  return typeof value === "string" && value.trim().length > 0;
}

function compareStrings(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

function codePointLength(text) {
  return [...text].length;
}

/** now 支持毫秒数、ISO 字符串、Date、返回它们的函数；其余一律 422。 */
function resolveNow(now) {
  if (now === null || now === undefined) return Date.now();
  if (typeof now === "function") return resolveNow(now());
  if (now instanceof Date) {
    const ms = now.getTime();
    if (Number.isFinite(ms)) return ms;
    fail("invalid_now", "now 不是合法 Date");
  }
  if (typeof now === "number" && Number.isFinite(now)) return now;
  if (typeof now === "string") {
    const ms = Date.parse(now);
    if (Number.isFinite(ms)) return ms;
  }
  fail("invalid_now", "now 必须是毫秒时间戳、ISO 字符串、Date 或返回它们的函数");
}

/** 生成 ct_/co_ 的 12 位十六进制 id。 */
function randomId(prefix) {
  return `${prefix}_${randomBytes(6).toString("hex")}`;
}

function assertIdShape(value, pattern, field, prefix) {
  if (typeof value !== "string" || !pattern.test(value)) {
    fail("invalid_id", `${field} 必须是 ${prefix}_ 加 12 位小写十六进制`, { field, value });
  }
  return value;
}

/**
 * 读入已有 id 或生成新 id。factory 只允许返回与本字段同前缀的 id，
 * 防止把 operationId 误用成 constraintId（或反向）。
 */
function readId(value, prefix, factory, field) {
  const pattern = prefix === "ct" ? CONSTRAINT_ID_RE : OPERATION_ID_RE;
  if (value !== null && value !== undefined) return assertIdShape(value, pattern, field, prefix);
  if (typeof factory === "function") {
    const generated = factory(prefix);
    if (generated !== null && generated !== undefined) {
      return assertIdShape(generated, pattern, field, prefix);
    }
  }
  return randomId(prefix);
}

function normalizeStringList(value, field, { required = false, max = MAX_LIST } = {}) {
  if (value === null || value === undefined) {
    if (required) fail("invalid_field", `${field} 不能为空`, { field });
    return [];
  }
  if (!Array.isArray(value)) fail("invalid_field", `${field} 必须是字符串数组`, { field });
  if (value.length > max) fail("invalid_field", `${field} 超过 ${max} 项`, { field });
  const seen = new Set();
  const out = [];
  for (const item of value) {
    if (typeof item !== "string") {
      fail("invalid_field", `${field} 只能包含字符串`, { field });
    }
    const text = item.trim();
    if (!text) fail("invalid_field", `${field} 不能包含空字符串`, { field });
    if (text.length > 512) fail("invalid_field", `${field} 单项超过 512 字符`, { field });
    if (!seen.has(text)) {
      seen.add(text);
      out.push(text);
    }
  }
  if (required && out.length === 0) fail("invalid_field", `${field} 不能为空`, { field });
  return out;
}

function normalizeEnforcement(input) {
  let raw;
  if (typeof input === "string") raw = [input];
  else if (Array.isArray(input)) raw = input;
  else fail("invalid_enforcement", "enforcement 必须是枚举字符串或非空数组");
  if (raw.length === 0) fail("invalid_enforcement", "enforcement 不能为空");
  if (raw.length > ENFORCEMENTS.length * 2) {
    fail("invalid_enforcement", "enforcement 含过多重复项");
  }
  const seen = new Set();
  for (const item of raw) {
    if (typeof item !== "string" || !ENFORCEMENTS.includes(item)) {
      fail("invalid_enforcement", `未知 enforcement：${String(item)}`, { value: item });
    }
    seen.add(item);
  }
  return ENFORCEMENTS.filter((item) => seen.has(item));
}

/** registry 支持函数、Set、Map、数组、普通对象；默认空集，未知 rule 一律拒绝。 */
function toRegistry(registry) {
  if (registry === null || registry === undefined) return () => false;
  if (typeof registry === "function") return (name) => Boolean(registry(name));
  if (registry instanceof Set || registry instanceof Map) return (name) => registry.has(name);
  if (Array.isArray(registry)) {
    const names = new Set();
    for (const item of registry) {
      if (typeof item === "string" && item) names.add(item);
      else if (item && typeof item === "object" && typeof item.name === "string") names.add(item.name);
    }
    return (name) => names.has(name);
  }
  if (isPlainObject(registry)) return (name) => Object.hasOwn(registry, name) && Boolean(registry[name]);
  fail("invalid_registry", "registry 必须是函数、Set、Map、数组或普通对象");
}

/** 只接受 JSON 值，深拷贝并拒绝函数/undefined/循环引用。 */
function cloneJsonValue(value, field, seen = new WeakSet()) {
  if (value === null) return null;
  const type = typeof value;
  if (type === "string" || type === "boolean") return value;
  if (type === "number") {
    if (!Number.isFinite(value)) fail("invalid_json_value", `${field} 含非有限数字`, { field });
    return value;
  }
  if (type === "undefined" || type === "function" || type === "symbol" || type === "bigint") {
    fail("invalid_json_value", `${field} 只能是 JSON 值`, { field });
  }
  if (type !== "object") fail("invalid_json_value", `${field} 只能是 JSON 值`, { field });
  if (seen.has(value)) fail("invalid_json_value", `${field} 存在循环引用`, { field });
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      return value.map((item, index) => cloneJsonValue(item, `${field}[${index}]`, seen));
    }
    if (value instanceof Date) {
      if (!Number.isFinite(value.getTime())) fail("invalid_json_value", `${field} 是非法 Date`);
      return value.toISOString();
    }
    if (!isPlainObject(value)) fail("invalid_json_value", `${field} 只能是普通对象/数组`, { field });
    return Object.fromEntries(
      Object.keys(value).map((key) => [key, cloneJsonValue(value[key], `${field}.${key}`, seen)]),
    );
  } finally {
    seen.delete(value);
  }
}

function normalizeRule(rule, registry) {
  if (!isPlainObject(rule)) fail("invalid_rule", "rule 必须是对象或 null");
  const name = typeof rule.name === "string" ? rule.name.trim() : "";
  if (!name) fail("invalid_rule", "rule.name 不能为空");
  if (!RULE_NAME_RE.test(name)) fail("invalid_rule", "rule.name 含非法字符", { name });
  if (!registry(name)) fail("unknown_rule", `未注册的 rule：${name}`, { name });
  const params = rule.params === null || rule.params === undefined ? {} : rule.params;
  if (!isPlainObject(params)) fail("invalid_rule_params", "rule.params 必须是普通对象", { name });
  return { name, params: cloneJsonValue(params, `rule(${name}).params`) };
}

function normalizeScope(scope) {
  let type;
  let ids;
  if (scope === null || scope === undefined) {
    type = "campaign";
    ids = [];
  } else if (typeof scope === "string") {
    type = scope.trim();
    ids = [];
  } else if (isPlainObject(scope)) {
    type = scope.type;
    if (!isNonEmptyString(type)) fail("invalid_scope", "scope.type 不能为空");
    type = type.trim();
    ids = scope.ids;
  } else {
    fail("invalid_scope", "scope 必须是类型字符串或 {type, ids} 对象");
  }
  if (!SCOPE_TYPES.includes(type)) fail("invalid_scope", `未知 scope 类型：${String(type)}`, { type });
  if (type === "campaign") {
    if (ids !== null && ids !== undefined) {
      if (!Array.isArray(ids)) fail("invalid_scope", "campaign scope.ids 必须是空数组");
      if (ids.length > 0) fail("invalid_scope", "campaign scope 不允许 ids");
    }
    return { type: "campaign", ids: [] };
  }
  if (ids === null || ids === undefined) fail("invalid_scope", `${type} scope 必须提供非空 ids`);
  if (!Array.isArray(ids)) fail("invalid_scope", "scope.ids 必须是字符串数组");
  const list = normalizeStringList(ids, "scope.ids", { required: true });
  if (type === "phase") {
    for (const id of list) {
      if (!PHASES.includes(id)) fail("invalid_scope", `未知 phase：${id}`, { id });
    }
  }
  if (type === "role") {
    for (const id of list) {
      if (!ROLE_IDS.includes(id)) fail("invalid_scope", `未知 role：${id}`, { id });
    }
  }
  return { type, ids: list };
}

function normalizeTiming(timing) {
  let from = "nextNode";
  let onChange = "none";
  if (timing !== null && timing !== undefined) {
    if (typeof timing === "string") {
      from = timing;
    } else if (isPlainObject(timing)) {
      if (timing.from !== null && timing.from !== undefined) from = timing.from;
      if (timing.onChange !== null && timing.onChange !== undefined) onChange = timing.onChange;
    } else {
      fail("invalid_timing", "timing 必须是枚举字符串或 {from, onChange} 对象");
    }
  }
  if (!TIMINGS.includes(from)) fail("invalid_timing", `未知 timing.from：${String(from)}`, { from });
  if (!ON_CHANGES.includes(onChange)) {
    fail("invalid_timing", `未知 timing.onChange：${String(onChange)}`, { onChange });
  }
  return { from, onChange };
}

function normalizeSource(source) {
  if (!isPlainObject(source)) fail("missing_source", "缺少可信的 source（必须由宿主服务端注入）");
  const principalId = typeof source.principalId === "string" ? source.principalId.trim() : "";
  if (!principalId) fail("invalid_source", "source.principalId 不能为空");
  if (principalId.length > 256) fail("invalid_source", "source.principalId 超过 256 字符");
  if (!SOURCE_KINDS.includes(source.kind)) {
    fail("invalid_source", `source.kind 必须是 ${SOURCE_KINDS.join("/")}`);
  }
  const origin = typeof source.origin === "string" ? source.origin.trim() : "";
  if (!origin) fail("invalid_source", "source.origin 不能为空");
  if (origin.length > 512) fail("invalid_source", "source.origin 超过 512 字符");
  return { principalId, kind: source.kind, origin };
}

/** operation 的 actor 比约束 source 多一个 trust；缺省为 null。 */
function normalizeActor(actor) {
  if (!isPlainObject(actor)) fail("missing_actor", "缺少可信的 actor（必须由宿主服务端注入）");
  const source = normalizeSource(actor);
  let trust = null;
  if (actor.trust !== null && actor.trust !== undefined) {
    if (typeof actor.trust !== "string" || !actor.trust.trim()) {
      fail("invalid_actor", "actor.trust 必须是非空字符串或 null");
    }
    trust = actor.trust.trim();
    if (trust.length > 64) fail("invalid_actor", "actor.trust 超过 64 字符");
  }
  return { ...source, trust };
}

/** 由正文派生稳定 slug；纯 ASCII 时可读，中文等回退为 c-<hash12>。 */
function slugFromText(text) {
  const normalized = text.normalize("NFKC").toLowerCase();
  const slug = normalized
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64)
    .replace(/-+$/g, "");
  // 非 ASCII 正文（中文等）整体回退 hash，避免同一英文词出现在不同中文句子里
  // 生成相同 key，也避免 key 与正文语义脱节。
  if (slug && !/[^\x00-\x7F]/.test(normalized)) return slug;
  return `c-${sha256(text).slice(0, 12)}`;
}

/**
 * 规范化一条约束。
 *
 * @param {object} input 约束草稿
 * @param {{now?: number|string|Date|Function, source?: object, idFactory?: Function, registry?: object|Set|Map|Array|Function}} [options]
 *   source 必须由宿主注入；input.source 一律忽略（防止客户端自证人类来源）。
 * @returns {object} 字段固定的约束对象
 */
export function normalizeConstraint(input, options = {}) {
  if (!isPlainObject(input)) fail("invalid_constraint", "约束必须是普通对象");
  if (!isPlainObject(options)) fail("invalid_options", "normalizeConstraint options 必须是对象");
  const nowMs = resolveNow(options.now);
  const source = normalizeSource(options.source);
  const registry = toRegistry(options.registry);
  const id = readId(input.id, "ct", options.idFactory, "constraint.id");

  if (typeof input.text !== "string") fail("invalid_text", "约束 text 必须是字符串");
  const text = input.text.trim();
  if (!text) fail("invalid_text", "约束 text 不能为空");
  if (codePointLength(text) > MAX_TEXT) fail("invalid_text", `约束 text 超过 ${MAX_TEXT} 字符`);

  let key;
  if (input.key !== null && input.key !== undefined) {
    if (typeof input.key !== "string") fail("invalid_key", "约束 key 必须是字符串");
    key = input.key.trim();
    if (!KEY_RE.test(key)) fail("invalid_key", "约束 key 必须是 1-128 位字母数字与 ._:-", { key });
  } else {
    key = slugFromText(text);
  }

  const enforcement = normalizeEnforcement(input.enforcement);
  const validation = input.validation === null || input.validation === undefined
    ? "semantic"
    : input.validation;
  if (!VALIDATIONS.includes(validation)) {
    fail("invalid_validation", `未知 validation：${String(validation)}`, { validation });
  }

  const machineRequired = enforcement.includes("machine")
    || enforcement.includes("tool")
    || validation === "machine";
  let rule = null;
  if (input.rule === null || input.rule === undefined) {
    if (machineRequired) {
      fail("rule_required", "machine/tool 约束必须提供已注册的 rule");
    }
  } else if (validation === "semantic") {
    fail("semantic_rule_forbidden", "semantic 约束不允许携带 machine rule");
  } else {
    rule = normalizeRule(input.rule, registry);
  }

  let blocking = true;
  if (input.blocking !== null && input.blocking !== undefined) {
    if (typeof input.blocking !== "boolean") fail("invalid_blocking", "blocking 必须是布尔值");
    blocking = input.blocking;
  }

  const scope = normalizeScope(input.scope);
  const timing = normalizeTiming(input.timing);

  if (input.status !== null && input.status !== undefined && input.status !== "active") {
    fail("invalid_status", "新建约束状态只能是 active；终止旧约束请用 supersede/withdraw", {
      status: input.status,
    });
  }

  let supersedes = null;
  if (input.supersedes !== null && input.supersedes !== undefined) {
    supersedes = assertIdShape(input.supersedes, CONSTRAINT_ID_RE, "constraint.supersedes", "ct");
  }

  let note = "";
  if (input.note !== null && input.note !== undefined) {
    if (typeof input.note !== "string") fail("invalid_note", "note 必须是字符串");
    note = input.note.trim();
    if (codePointLength(note) > MAX_NOTE) fail("invalid_note", `note 超过 ${MAX_NOTE} 字符`);
  }

  let createdAt;
  if (input.createdAt !== null && input.createdAt !== undefined) {
    if (typeof input.createdAt !== "string") fail("invalid_created_at", "createdAt 必须是 ISO 字符串");
    const parsed = Date.parse(input.createdAt);
    if (!Number.isFinite(parsed)) fail("invalid_created_at", "createdAt 不是合法时间");
    createdAt = new Date(parsed).toISOString();
  } else {
    createdAt = new Date(nowMs).toISOString();
  }

  return {
    id,
    key,
    text,
    enforcement,
    validation,
    rule,
    blocking,
    scope,
    timing,
    source,
    status: "active",
    supersedes,
    createdAt,
    note,
  };
}

/**
 * 规范化一次修订操作。
 *
 * `actor` 只从 options 读取；input.actor 一律忽略。operation 的 constraint
 * 若未显式给 id，则由 operationId 确定性派生，保证重放时 id 稳定。
 *
 * @param {object} input
 * @param {{actor?: object, now?: number|string|Date|Function, idFactory?: Function, registry?: object}} [options]
 * @returns {object}
 */
export function normalizeOperation(input, options = {}) {
  if (!isPlainObject(input)) fail("invalid_operation", "operation 必须是普通对象");
  if (!isPlainObject(options)) fail("invalid_options", "normalizeOperation options 必须是对象");
  const nowMs = resolveNow(options.now);
  const actor = normalizeActor(options.actor);
  const operationId = readId(input.operationId, "co", options.idFactory, "operation.operationId");

  const { baseRevision } = input;
  if (typeof baseRevision !== "string" || !REVISION_RE.test(baseRevision)) {
    fail("invalid_base_revision", "baseRevision 必须是 cr_ 加 16 位小写十六进制", { baseRevision });
  }

  if (!OPERATION_ACTIONS.includes(input.action)) {
    fail("invalid_action", `未知 operation.action：${String(input.action)}`, { action: input.action });
  }
  const { action } = input;

  let targetId = null;
  if (input.targetId !== null && input.targetId !== undefined) {
    if (action === "add") fail("invalid_target", "add 操作不允许 targetId");
    targetId = assertIdShape(input.targetId, CONSTRAINT_ID_RE, "operation.targetId", "ct");
  } else if (action !== "add") {
    fail("missing_target", `${action} 操作必须提供 targetId`);
  }

  let constraint = null;
  if (action === "add" || action === "supersede") {
    if (!isPlainObject(input.constraint)) {
      fail("missing_constraint", `${action} 操作必须提供 constraint 对象`);
    }
    const explicitId = input.constraint.id !== null && input.constraint.id !== undefined
      ? input.constraint.id
      : null;
    const derivedId = `ct_${sha256(`${operationId}:${action}:${targetId || ""}`).slice(0, 12)}`;
    constraint = normalizeConstraint(input.constraint, {
      now: nowMs,
      source: actor,
      registry: options.registry,
      idFactory: () => explicitId || derivedId,
    });
    if (action === "add") {
      if (constraint.supersedes !== null) {
        fail("add_must_not_supersede", "add 操作的约束不能自带 supersedes；请使用 supersede 操作");
      }
    } else {
      if (constraint.id === targetId) fail("invalid_target", "约束不能 supersede 自身");
      // supersede 的语义由操作决定，不允许正文自行指定另一个目标。
      constraint = { ...constraint, status: "active", supersedes: targetId };
    }
  } else if (input.constraint !== null && input.constraint !== undefined) {
    fail("invalid_constraint", "withdraw 操作不允许携带 constraint");
  }

  let expectedActiveHash = null;
  if (input.expectedActiveHash !== null && input.expectedActiveHash !== undefined) {
    if (typeof input.expectedActiveHash !== "string" || !HASH64_RE.test(input.expectedActiveHash)) {
      fail("invalid_expected_hash", "expectedActiveHash 必须是 64 位小写十六进制", {
        expectedActiveHash: input.expectedActiveHash,
      });
    }
    expectedActiveHash = input.expectedActiveHash;
  }

  return {
    operationId,
    baseRevision,
    action,
    constraint,
    targetId,
    expectedActiveHash,
    actor,
  };
}

/**
 * 约束的稳定公开投影：只保留契约字段，深拷贝可变部分。
 * 该函数也是 revision hash 的唯一序列化入口，任何字段顺序变化都会改变 hash。
 */
export function publicConstraint(constraint) {
  if (!isPlainObject(constraint)) fail("invalid_constraint", "publicConstraint 需要普通对象");
  const field = (name) => `constraint.${name}`;
  const id = assertIdShape(constraint.id, CONSTRAINT_ID_RE, field("id"), "ct");
  if (typeof constraint.key !== "string" || !KEY_RE.test(constraint.key)) {
    fail("invalid_constraint", "publicConstraint 的 key 非法", { field: "key" });
  }
  if (typeof constraint.text !== "string" || !constraint.text) {
    fail("invalid_constraint", "publicConstraint 的 text 非法", { field: "text" });
  }
  if (!Array.isArray(constraint.enforcement) || constraint.enforcement.length === 0) {
    fail("invalid_constraint", "publicConstraint 的 enforcement 非法", { field: "enforcement" });
  }
  const enforcement = constraint.enforcement.map((item) => {
    if (!ENFORCEMENTS.includes(item)) {
      fail("invalid_constraint", "publicConstraint 的 enforcement 枚举非法", { field: "enforcement" });
    }
    return item;
  });
  if (!VALIDATIONS.includes(constraint.validation)) {
    fail("invalid_constraint", "publicConstraint 的 validation 非法", { field: "validation" });
  }
  if (typeof constraint.blocking !== "boolean") {
    fail("invalid_constraint", "publicConstraint 的 blocking 非法", { field: "blocking" });
  }
  if (!isPlainObject(constraint.scope) || !SCOPE_TYPES.includes(constraint.scope.type)) {
    fail("invalid_constraint", "publicConstraint 的 scope 非法", { field: "scope" });
  }
  const scopeIds = constraint.scope.ids;
  if (!Array.isArray(scopeIds) || scopeIds.some((item) => typeof item !== "string")) {
    fail("invalid_constraint", "publicConstraint 的 scope.ids 非法", { field: "scope.ids" });
  }
  if (!isPlainObject(constraint.timing)
    || !TIMINGS.includes(constraint.timing.from)
    || !ON_CHANGES.includes(constraint.timing.onChange)) {
    fail("invalid_constraint", "publicConstraint 的 timing 非法", { field: "timing" });
  }
  const source = normalizeSource(constraint.source);
  if (!CONSTRAINT_STATUSES.includes(constraint.status)) {
    fail("invalid_constraint", "publicConstraint 的 status 非法", { field: "status" });
  }
  let supersedes = null;
  if (constraint.supersedes !== null && constraint.supersedes !== undefined) {
    supersedes = assertIdShape(constraint.supersedes, CONSTRAINT_ID_RE, field("supersedes"), "ct");
  }
  if (typeof constraint.createdAt !== "string" || !constraint.createdAt) {
    fail("invalid_constraint", "publicConstraint 的 createdAt 非法", { field: "createdAt" });
  }
  const note = constraint.note === null || constraint.note === undefined ? "" : constraint.note;
  if (typeof note !== "string") fail("invalid_constraint", "publicConstraint 的 note 非法", { field: "note" });

  let rule = null;
  if (constraint.rule !== null && constraint.rule !== undefined) {
    if (!isPlainObject(constraint.rule) || typeof constraint.rule.name !== "string") {
      fail("invalid_constraint", "publicConstraint 的 rule 非法", { field: "rule" });
    }
    const params = constraint.rule.params === null || constraint.rule.params === undefined
      ? {}
      : constraint.rule.params;
    if (!isPlainObject(params)) {
      fail("invalid_constraint", "publicConstraint 的 rule.params 非法", { field: "rule.params" });
    }
    rule = {
      name: constraint.rule.name,
      params: cloneJsonValue(params, "constraint.rule.params"),
    };
  }

  return {
    id,
    key: constraint.key,
    text: constraint.text,
    enforcement,
    validation: constraint.validation,
    rule,
    blocking: constraint.blocking,
    scope: { type: constraint.scope.type, ids: [...scopeIds] },
    timing: { from: constraint.timing.from, onChange: constraint.timing.onChange },
    source,
    status: constraint.status,
    supersedes,
    createdAt: constraint.createdAt,
    note,
  };
}

/**
 * 有效集合的 hash：sha256(canonicalJson({schemaVersion:1, constraints: active.map(publicConstraint)}))。
 * 严格按数组顺序计算；materialize 返回的 active 顺序即调用方应持久化的顺序。
 *
 * @param {object[]} active
 * @returns {string} 64 位小写十六进制
 */
export function activeHash(active) {
  if (!Array.isArray(active)) fail("invalid_active", "active 必须是约束数组");
  const constraints = active.map(publicConstraint);
  return sha256(canonicalJson({ schemaVersion: 1, constraints }));
}

/**
 * 约束 revision：`cr_` + activeHash 前 16 位。
 * 空集合也有确定 revision，作为 Operation.baseRevision 的起点。
 */
export function constraintRevisionOf(active) {
  return `cr_${activeHash(active).slice(0, 16)}`;
}

/**
 * 原子应用一批操作。
 *
 * - 先校验 expectedActiveHash（options 与每个 operation 各一次），不匹配 → 409；
 * - 按 operations 顺序应用：add 追加，supersede 原位替换，withdraw 删除；
 * - 任何一个操作失败都抛 ConstraintError，baseActive 不被修改，不返回部分状态；
 * - baseRevision 由调用方保证对应 baseActive，这里只校验它与每个 operation 一致。
 *
 * @param {string} baseRevision
 * @param {object[]} operations
 * @param {{baseActive?: object[], expectedActiveHash?: string, now?: *, registry?: *, }} [options]
 * @returns {{ok: true, constraintRevision: string, active: object[], byKey: object, hash: string, applied: object[]}}
 */
export function materializeConstraints(baseRevision, operations, options = {}) {
  if (typeof baseRevision !== "string" || !REVISION_RE.test(baseRevision)) {
    fail("invalid_base_revision", "baseRevision 必须是 cr_ 加 16 位小写十六进制", { baseRevision });
  }
  if (!Array.isArray(operations)) fail("invalid_operations", "operations 必须是数组");
  if (!isPlainObject(options)) fail("invalid_options", "materializeConstraints options 必须是对象");
  const nowMs = resolveNow(options.now);
  const registry = toRegistry(options.registry);

  let rawBaseActive = [];
  if (options.baseActive !== null && options.baseActive !== undefined) {
    if (!Array.isArray(options.baseActive)) fail("invalid_base_active", "baseActive 必须是数组");
    rawBaseActive = options.baseActive;
  }
  const state = rawBaseActive.map((item) => publicConstraint(item));
  const seenIds = new Set();
  const seenKeys = new Set();
  for (const constraint of state) {
    if (constraint.status !== "active") {
      fail("invalid_base_active", "baseActive 只能包含 active 约束", { id: constraint.id });
    }
    if (seenIds.has(constraint.id)) {
      fail("invalid_base_active", `baseActive 中约束 id 重复：${constraint.id}`, { id: constraint.id });
    }
    if (seenKeys.has(constraint.key)) {
      fail("invalid_base_active", `baseActive 中约束 key 重复：${constraint.key}`, { key: constraint.key });
    }
    seenIds.add(constraint.id);
    seenKeys.add(constraint.key);
  }

  const baseHash = activeHash(state);
  if (options.expectedActiveHash !== null && options.expectedActiveHash !== undefined) {
    const expected = options.expectedActiveHash;
    if (typeof expected !== "string" || !HASH64_RE.test(expected)) {
      fail("invalid_expected_hash", "expectedActiveHash 必须是 64 位小写十六进制");
    }
    if (expected !== baseHash) {
      fail("stale_revision", "expectedActiveHash 与 baseActive 不匹配，拒绝写入", {
        expected,
        actual: baseHash,
      }, 409);
    }
  }

  const normalizedOperations = operations.map((raw) => {
    if (!isPlainObject(raw)) fail("invalid_operation", "operation 必须是普通对象");
    return normalizeOperation(raw, {
      actor: raw.actor,
      now: nowMs,
      registry,
      // 保留已有 operationId；缺失时返回 undefined 让 readId 回退随机生成。
      idFactory: () => raw.operationId,
    });
  });

  for (const operation of normalizedOperations) {
    if (operation.baseRevision !== baseRevision) {
      fail("base_revision_mismatch", "operation.baseRevision 与本批次 baseRevision 不一致", {
        operationId: operation.operationId,
        expected: baseRevision,
        actual: operation.baseRevision,
      }, 409);
    }
    if (operation.expectedActiveHash !== null && operation.expectedActiveHash !== baseHash) {
      fail("stale_revision", "operation.expectedActiveHash 与 baseActive 不匹配，拒绝写入", {
        operationId: operation.operationId,
        expected: operation.expectedActiveHash,
        actual: baseHash,
      }, 409);
    }
  }

  const applied = [];
  for (const operation of normalizedOperations) {
    if (operation.action === "add") {
      if (state.some((item) => item.key === operation.constraint.key)) {
        fail("key_conflict", `约束 key 已存在：${operation.constraint.key}`, {
          key: operation.constraint.key,
        }, 409);
      }
      if (state.some((item) => item.id === operation.constraint.id)) {
        fail("duplicate_constraint_id", `约束 id 已存在：${operation.constraint.id}`, {
          id: operation.constraint.id,
        }, 409);
      }
      state.push(operation.constraint);
      applied.push({
        operationId: operation.operationId,
        action: "add",
        targetId: null,
      });
      continue;
    }

    const index = state.findIndex((item) => item.id === operation.targetId);
    if (index === -1) {
      fail("target_not_active", `目标约束不在 active 集合：${operation.targetId}`, {
        targetId: operation.targetId,
      }, 409);
    }

    if (operation.action === "supersede") {
      if (state[index].key !== operation.constraint.key) {
        fail("key_mismatch", "supersede 必须保持同一 key", {
          targetId: operation.targetId,
          targetKey: state[index].key,
          nextKey: operation.constraint.key,
        }, 409);
      }
      if (state.some((item, itemIndex) => itemIndex !== index && item.id === operation.constraint.id)) {
        fail("duplicate_constraint_id", `约束 id 已存在：${operation.constraint.id}`, {
          id: operation.constraint.id,
        }, 409);
      }
      state[index] = operation.constraint;
      applied.push({
        operationId: operation.operationId,
        action: "supersede",
        targetId: operation.targetId,
      });
      continue;
    }

    state.splice(index, 1);
    applied.push({
      operationId: operation.operationId,
      action: "withdraw",
      targetId: operation.targetId,
    });
  }

  const hash = activeHash(state);
  const byKey = Object.fromEntries(state.map((item) => [item.key, item]));
  return {
    ok: true,
    constraintRevision: `cr_${hash.slice(0, 16)}`,
    active: state,
    byKey,
    hash,
    applied,
  };
}

/** 把 ctx.parents（Map / 普通对象 / 函数 / 节点数组 / 边数组）统一成查询函数。 */
function createParentLookup(parents) {
  if (parents === null || parents === undefined) return () => [];
  if (typeof parents === "function") {
    return (id) => normalizeEdgeList(parents(id));
  }
  if (parents instanceof Map) {
    return (id) => normalizeEdgeList(parents.get(id));
  }
  if (Array.isArray(parents)) {
    const map = new Map();
    const add = (child, parent) => {
      const key = String(child);
      const list = map.get(key) || [];
      list.push(String(parent));
      map.set(key, list);
    };
    for (const item of parents) {
      if (!item || typeof item !== "object") continue;
      if (Array.isArray(item)) {
        if (item.length >= 2) add(item[0], item[1]);
        continue;
      }
      if (item.id !== null && item.id !== undefined && (item.dependsOn || item.deps || item.parents)) {
        for (const parent of normalizeEdgeList(item.dependsOn || item.deps || item.parents)) {
          add(item.id, parent);
        }
        continue;
      }
      const child = item.child ?? item.nodeId ?? null;
      const parent = item.parent ?? item.parentId ?? null;
      if (child !== null && parent !== null) add(child, parent);
    }
    return (id) => map.get(String(id)) || [];
  }
  if (isPlainObject(parents)) {
    return (id) => normalizeEdgeList(
      Object.hasOwn(parents, id) ? parents[id] : undefined,
    );
  }
  return () => [];
}

/** 依赖边可能是 string 或 {id} 对象；统一成去重后的 id 字符串数组。 */
function normalizeEdgeList(value) {
  if (value === null || value === undefined) return [];
  const list = Array.isArray(value) ? value : [value];
  const out = [];
  const seen = new Set();
  for (const item of list) {
    let id = null;
    if (typeof item === "string") id = item.trim();
    else if (item && typeof item === "object") {
      if (typeof item.id === "string") id = item.id.trim();
      else if (typeof item.nodeId === "string") id = item.nodeId.trim();
    }
    if (id && !seen.has(id)) {
      seen.add(id);
      out.push(id);
    }
  }
  return out;
}

function directParents(node) {
  if (!node || typeof node !== "object") return [];
  return normalizeEdgeList(node.dependsOn ?? node.deps ?? node.parents);
}

/**
 * scope 是否覆盖某个节点。
 *
 * - campaign：恒真；
 * - node：node.id ∈ ids；
 * - role：node.role ?? node.kind ∈ ids；
 * - phase：node.phase ∈ ids；
 * - descendants：node 本身或任一祖先 ∈ ids（沿 dependsOn/deps/parents 传递闭包）。
 *
 * @param {object} scope
 * @param {object} node
 * @param {{parents?: *}} [ctx]
 */
export function scopeMatches(scope, node, ctx = {}) {
  if (!isPlainObject(scope) || !SCOPE_TYPES.includes(scope.type)) return false;
  const ids = Array.isArray(scope.ids) ? scope.ids.map(String) : [];
  if (scope.type === "campaign") return true;
  if (!node || typeof node !== "object" || node.id === null || node.id === undefined) return false;
  const nodeId = String(node.id);
  if (scope.type === "node") return ids.includes(nodeId);
  if (scope.type === "role") {
    const role = node.role ?? node.kind;
    return role !== null && role !== undefined && ids.includes(String(role));
  }
  if (scope.type === "phase") {
    return node.phase !== null && node.phase !== undefined && ids.includes(String(node.phase));
  }
  if (scope.type === "descendants") {
    if (ids.length === 0) return false;
    if (ids.includes(nodeId)) return true;
    const lookup = createParentLookup(ctx.parents);
    const seen = new Set([nodeId]);
    const stack = directParents(node);
    while (stack.length > 0) {
      const current = String(stack.pop());
      if (seen.has(current)) continue;
      seen.add(current);
      if (ids.includes(current)) return true;
      for (const parent of lookup(current)) stack.push(String(parent));
    }
    return false;
  }
  return false;
}

/**
 * 某节点当前必须满足的约束 id（按 key 稳定排序）。
 * 是否只取 blocking=true 由调用方决定（verify 审计需要看到全部）。
 */
export function requiredConstraintIds(active, node, ctx = {}) {
  if (!Array.isArray(active)) return [];
  return active
    .filter((item) => isPlainObject(item)
      && item.status === "active"
      && scopeMatches(item.scope, node, ctx))
    .slice()
    .sort((a, b) => compareStrings(String(a.key), String(b.key)))
    .map((item) => String(item.id));
}

/**
 * timing.onChange 对已完成节点的影响集。
 * - none / 未知 → []；
 * - reverify/retry/reapprove → scope 命中的 completed 节点。
 * 只返回节点 id，具体重开动作由调用方执行。
 *
 * @param {object[]} active
 * @param {{onChange?: string}} timing
 * @param {object[]} nodes
 */
export function affectedNodeIds(active, timing = {}, nodes) {
  const onChange = isPlainObject(timing) ? timing.onChange : undefined;
  if (!["reverify", "retry", "reapprove"].includes(onChange)) return [];
  if (!Array.isArray(active) || !Array.isArray(nodes)) return [];
  const parentLookup = createParentLookup(nodes);
  const hit = new Set();
  const completed = nodes.filter((node) => isPlainObject(node) && node.status === "completed");
  for (const constraint of active) {
    if (!isPlainObject(constraint) || constraint.status !== "active") continue;
    for (const node of completed) {
      if (scopeMatches(constraint.scope, node, { parents: parentLookup })) hit.add(String(node.id));
    }
  }
  return [...hit].sort(compareStrings);
}

/** legacy 来源字符串绝不提升为 human：未知来源一律 integration。 */
function normalizeLegacyActor(source) {
  if (isPlainObject(source)) return normalizeActor(source);
  if (source === null || source === undefined) {
    return { principalId: "legacy:unknown", kind: "integration", origin: "legacy", trust: null };
  }
  if (typeof source !== "string") fail("invalid_source", "legacy source 必须是字符串或 source 对象");
  const raw = source.trim() || "unknown";
  return {
    principalId: `legacy:${raw}`.slice(0, 256),
    kind: raw === "agent" ? "agent" : "integration",
    origin: "legacy",
    trust: null,
  };
}

/**
 * 把旧版 `constraints: string[]` 迁移成一串 add 操作。
 *
 * 兼容旧 planner 的行为：跳过空白、按「空白折叠 + 小写」去重。
 * 旧数据没有结构化来源，一律降级为 integration（禁止伪造 human）。
 * 返回操作的 baseRevision 是空集合 revision；只能在 baseActive=[] 时 materialize。
 *
 * @param {Array<string|{text?: string}>} strings
 * @param {{source?: string|object, now?: *, idFactory?: Function, registry?: *}} [options]
 */
export function legacyConstraintsToOperations(strings, options = {}) {
  if (!Array.isArray(strings)) fail("invalid_legacy", "legacy constraints 必须是数组");
  if (!isPlainObject(options)) fail("invalid_options", "legacyConstraintsToOperations options 必须是对象");
  const nowMs = resolveNow(options.now);
  const actor = normalizeLegacyActor(options.source);
  const baseRevision = constraintRevisionOf([]);
  const operations = [];
  const seen = new Set();

  for (const item of strings) {
    let rawText;
    if (typeof item === "string") rawText = item;
    else if (isPlainObject(item) && typeof item.text === "string") rawText = item.text;
    else fail("invalid_legacy", "legacy constraints 只能包含字符串或 {text} 对象");

    const text = rawText.replace(/\s+/g, " ").trim();
    if (!text) continue;
    const dedupeKey = text.toLowerCase();
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);

    operations.push(normalizeOperation({
      baseRevision,
      action: "add",
      constraint: {
        text,
        enforcement: ["prompt", "checklist"],
        validation: "semantic",
        rule: null,
        blocking: true,
        scope: { type: "campaign", ids: [] },
        timing: { from: "nextNode", onChange: "none" },
      },
    }, {
      actor,
      now: nowMs,
      registry: options.registry,
      idFactory: options.idFactory,
    }));
  }

  return operations;
}
