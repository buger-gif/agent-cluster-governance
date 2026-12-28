/**
 * revisions.js — 计划 / 执行 revision 与授权覆盖证明（spec 0003 §5.3、§6.5）。
 *
 * 设计原则：
 * 1. revision 只由结构化字段计算，同一输入必须得到同一 hash；字段顺序不参与语义
 *    （canonicalJson 会排序对象键）。
 * 2. 与授权相关的每个边界都必须进入 hash：计划、约束、策略、手册集、工作区绑定。
 * 3. 授权覆盖证明（grantScopeProof）只做纯计算，不读当前时间以外的环境；
 *    `current.now` 可注入，测试不需要 sleep。
 * 4. fail-closed：缺字段、类型错误、过期、scope 扩大、grant 被篡改一律拒绝。
 *
 * scope 形状兼容三种历史写法：
 * - string：旧 grant 的 objective 摘要，只能全等匹配，无法表达子集；
 * - string[]：writeScope 路径列表，按路径前缀判断包含；
 * - object：按维度（如 {writeScope:[...], tools:[...]}），路径类维度前缀匹配，
 *   其他维度全等匹配。
 */
import { canonicalJson, sha256 } from "./ledger.js";

/** revision / proof 计算的输入错误；业务上的「不覆盖」不抛错，返回 ok:false。 */
export class RevisionError extends Error {
  /**
   * @param {string} message
   * @param {{code?: string, status?: 422, details?: unknown[]}} [options]
   */
  constructor(message, options = {}) {
    super(message);
    this.name = "RevisionError";
    this.code = typeof options.code === "string" && options.code ? options.code : "invalid_revision";
    this.status = 422;
    if (options.details === undefined || options.details === null) this.details = [];
    else if (Array.isArray(options.details)) this.details = options.details;
    else this.details = [options.details];
  }
}

const RISK_RANK = Object.freeze({ r0: 0, r1: 1, r2: 2, r3: 3 });
const ON_CHANGE_INVALIDATIONS = Object.freeze({
  reverify: "stale",
  retry: "retry",
  reapprove: "reapprove",
});
const PATH_DIMENSION_KEYS = new Set([
  "path", "paths", "file", "files", "dir", "dirs", "directory", "directories",
  "writescope", "writescopes", "root", "roots", "workspace", "workspaces",
]);

function fail(code, message, details) {
  throw new RevisionError(message, { code, details });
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

/** 把任意 JSON 值规范化：拒绝函数/undefined/循环/非有限数字，Date 转 ISO。 */
function normalizeJson(value, label, seen = new WeakSet()) {
  if (value === null) return null;
  const type = typeof value;
  if (type === "string" || type === "boolean") return value;
  if (type === "number") {
    if (!Number.isFinite(value)) fail("unhashable_value", `${label} 含非有限数字`, { label });
    return value;
  }
  if (type === "undefined" || type === "function" || type === "symbol" || type === "bigint") {
    fail("unhashable_value", `${label} 只能是 JSON 值`, { label });
  }
  if (type !== "object") fail("unhashable_value", `${label} 只能是 JSON 值`, { label });
  if (seen.has(value)) fail("unhashable_value", `${label} 存在循环引用`, { label });
  seen.add(value);
  try {
    if (value instanceof Date) {
      if (!Number.isFinite(value.getTime())) fail("unhashable_value", `${label} 是非法 Date`, { label });
      return value.toISOString();
    }
    if (Array.isArray(value)) {
      return value.map((item, index) => (
        item === undefined ? null : normalizeJson(item, `${label}[${index}]`, seen)
      ));
    }
    if (!isPlainObject(value)) {
      fail("unhashable_value", `${label} 只能是普通对象/数组`, { label });
    }
    const out = {};
    for (const key of Object.keys(value)) {
      if (value[key] === undefined) continue;
      Object.defineProperty(out, key, {
        value: normalizeJson(value[key], `${label}.${key}`, seen),
        enumerable: true,
        configurable: true,
        writable: true,
      });
    }
    return out;
  } finally {
    seen.delete(value);
  }
}

/** canonical hash；任何不可序列化输入都转成 RevisionError。 */
function hashJson(value, label) {
  try {
    return sha256(canonicalJson(value));
  } catch (error) {
    fail("unhashable_value", `${label} 无法 canonical 序列化：${error.message}`, { label });
  }
}

function optionalString(value, field, { max = 512 } = {}) {
  if (value === null || value === undefined) return null;
  if (typeof value !== "string") fail("invalid_field", `${field} 必须是字符串或 null`, { field });
  const text = value.trim();
  if (!text) fail("invalid_field", `${field} 不能是空字符串`, { field });
  if (text.length > max) fail("invalid_field", `${field} 超过 ${max} 字符`, { field });
  return text;
}

function stringList(value, field) {
  if (value === null || value === undefined) return [];
  if (!Array.isArray(value)) fail("invalid_field", `${field} 必须是字符串数组`, { field });
  const out = [];
  for (const item of value) {
    if (typeof item !== "string") fail("invalid_field", `${field} 只能包含字符串`, { field });
    const text = item.trim();
    if (!text) fail("invalid_field", `${field} 不能包含空字符串`, { field });
    if (text.length > 512) fail("invalid_field", `${field} 单项超过 512 字符`, { field });
    out.push(text);
  }
  return out;
}

function normalizePlanUnit(unit, index) {
  const prefix = `plan.units[${index}]`;
  if (!isPlainObject(unit)) fail("invalid_plan_unit", `${prefix} 必须是对象`, { index });
  if (!isNonEmptyString(unit.id)) fail("invalid_plan_unit", `${prefix}.id 不能为空`, { index });
  const id = unit.id.trim();
  if (id.length > 256) fail("invalid_plan_unit", `${prefix}.id 超过 256 字符`, { index });

  const title = unit.title === null || unit.title === undefined ? "" : unit.title;
  if (typeof title !== "string") fail("invalid_plan_unit", `${prefix}.title 必须是字符串`, { index });

  const prompt = unit.prompt === null || unit.prompt === undefined ? "" : unit.prompt;
  if (typeof prompt !== "string") fail("invalid_plan_unit", `${prefix}.prompt 必须是字符串`, { index });

  const risk = unit.risk === null || unit.risk === undefined ? null : unit.risk;
  if (risk !== null && (typeof risk !== "string" || !risk.trim())) {
    fail("invalid_plan_unit", `${prefix}.risk 必须是非空字符串或 null`, { index });
  }

  const reversible = unit.reversible === null || unit.reversible === undefined
    ? null
    : unit.reversible;
  if (reversible !== null && typeof reversible !== "boolean") {
    fail("invalid_plan_unit", `${prefix}.reversible 必须是布尔值或 null`, { index });
  }

  return {
    id,
    title,
    prompt,
    dependsOn: stringList(unit.dependsOn, `${prefix}.dependsOn`),
    writeScope: stringList(unit.writeScope, `${prefix}.writeScope`),
    risk: risk === null ? null : risk.trim(),
    reversible,
    capabilities: stringList(unit.capabilities, `${prefix}.capabilities`),
  };
}

/**
 * 计划 revision。
 *
 * `pr_` + sha256(canonicalJson({
 *   units: [{id,title,prompt,dependsOn,writeScope,risk,reversible,capabilities}],
 *   integrate, verifyPrompt, topology, policyVersion, manualSetHash, workspaceBindingsHash
 * })).slice(0,16)
 *
 * 未知字段忽略；缺省值固定（空串 / 空数组 / null），保证同一个计划对象
 * 无论来自 HTTP 还是磁盘快照都得到同一 revision。
 */
/**
 * W71 审计物化 / 规范字段（additive）：只在字段出现时返回，缺省的旧快照/旧计划不产生任何键，
 * 因此旧计划哈希保持不变。planner 初次计算与 engine.refreshRevisions 必须用同一份提取逻辑，
 * 否则同一计划在启动后会被重算成另一个 revision。
 */
export function planAuditFields(plan) {
  const out = {};
  if (!isPlainObject(plan)) return out;
  const optionalJson = (value, label) => {
    if (value === undefined || value === null) return undefined;
    const normalized = normalizeJson(value, label);
    return normalized === undefined ? undefined : normalized;
  };
  if (plan.schemaVersion !== undefined && plan.schemaVersion !== null) {
    if (!Number.isInteger(plan.schemaVersion) || plan.schemaVersion < 1) fail("invalid_plan", "plan.schemaVersion 必须是正整数");
    out.schemaVersion = plan.schemaVersion;
  }
  const preset = optionalJson(plan.preset, "plan.preset");
  if (preset !== undefined) out.preset = preset;
  const defaultsVersion = optionalString(plan.defaultsVersion, "plan.defaultsVersion");
  if (defaultsVersion !== null && defaultsVersion !== undefined) out.defaultsVersion = defaultsVersion;
  const canary = optionalJson(plan.canary, "plan.canary");
  if (canary !== undefined) out.canary = canary;
  const defaultsApplied = optionalJson(plan.defaultsApplied, "plan.defaultsApplied");
  if (defaultsApplied !== undefined) out.defaultsApplied = defaultsApplied;
  const maxFixRoundsSource = optionalString(plan.maxFixRoundsSource, "plan.maxFixRoundsSource");
  if (maxFixRoundsSource !== null && maxFixRoundsSource !== undefined) out.maxFixRoundsSource = maxFixRoundsSource;
  // W71×W70-3：纳入已由 planner.freezeBudget 校验并冻结的预算审计快照（plan.budget）；旧计划无此键则不入哈希。
  const budget = optionalJson(plan.budget, "plan.budget");
  if (budget !== undefined) out.budget = budget;
  // W71 规范字段（additive，仅新计划带）：最终生效的 capacity/policy/verify/maxFixRounds 进 revision，
  // 旧快照没有这些字段，payload 不变、哈希不变。
  const capacity = optionalJson(plan.capacity, "plan.capacity");
  if (capacity !== undefined) out.capacity = capacity;
  const policy = optionalJson(plan.policy, "plan.policy");
  if (policy !== undefined) out.policy = policy;
  if (typeof plan.verify === "boolean") out.verify = plan.verify;
  if (Number.isInteger(plan.maxFixRounds)) out.maxFixRounds = plan.maxFixRounds;
  return out;
}

export function planRevisionOf(plan) {
  if (!isPlainObject(plan)) fail("invalid_plan", "plan 必须是普通对象");
  if (!Array.isArray(plan.units)) fail("invalid_plan", "plan.units 必须是数组");
  const units = plan.units.map(normalizePlanUnit);
  const seen = new Set();
  for (const unit of units) {
    if (seen.has(unit.id)) fail("invalid_plan", `plan.units 中 id 重复：${unit.id}`, { id: unit.id });
    seen.add(unit.id);
  }

  const integrate = plan.integrate === null || plan.integrate === undefined
    ? null
    : normalizeJson(plan.integrate, "plan.integrate");

  const verifyPrompt = plan.verifyPrompt === null || plan.verifyPrompt === undefined
    ? ""
    : plan.verifyPrompt;
  if (typeof verifyPrompt !== "string") fail("invalid_plan", "plan.verifyPrompt 必须是字符串");

  const topology = optionalString(plan.topology, "plan.topology");
  const policyVersion = optionalString(plan.policyVersion, "plan.policyVersion");
  const manualSetHash = optionalString(plan.manualSetHash, "plan.manualSetHash");
  const workspaceBindingsHash = optionalString(plan.workspaceBindingsHash, "plan.workspaceBindingsHash");

  const payload = {
    units,
    integrate,
    verifyPrompt,
    topology,
    policyVersion,
    manualSetHash,
    workspaceBindingsHash,
  };
  // W71 审计物化字段（additive）：仅在出现时纳入 payload，缺省的旧快照/旧计划哈希保持不变。
  Object.assign(payload, planAuditFields(plan));
  const digest = hashJson(payload, "planRevision");
  return `pr_${digest.slice(0, 16)}`;
}

/**
 * 执行 revision，严格按 spec 0003 §5.3 的字段集合计算：
 * sha256(canonicalJson({planRevision, constraintRevision, manualSetHash,
 *                        policyHash, workspaceBindingsHash}))。
 * 返回 `er_` + 前 16 位。五个字段缺失或非字符串一律抛 RevisionError。
 */
export function executionRevisionOf(parts) {
  if (!isPlainObject(parts)) fail("invalid_execution_parts", "executionRevision 参数必须是对象");
  const fields = [
    "planRevision",
    "constraintRevision",
    "manualSetHash",
    "policyHash",
    "workspaceBindingsHash",
  ];
  const payload = {};
  for (const field of fields) {
    const value = parts[field];
    if (!isNonEmptyString(value)) {
      fail("invalid_execution_parts", `executionRevision.${field} 必须是非空字符串`, { field });
    }
    payload[field] = value;
  }
  const digest = hashJson(payload, "executionRevision");
  return `er_${digest.slice(0, 16)}`;
}

/**
 * 策略配置 hash，`pol_` + 完整 sha256。
 * 缺省（undefined/null）与空对象 `{}` 等价。
 */
export function policyHash(policy) {
  const value = policy === null || policy === undefined ? {} : policy;
  if (!isPlainObject(value)) fail("invalid_policy", "policy 必须是普通对象");
  const digest = hashJson(normalizeJson(value, "policy"), "policyHash");
  return `pol_${digest}`;
}

/**
 * 手册集 hash，`mh_` + 完整 sha256。
 * 集合语义：元素顺序与重复不影响结果；元素按 canonical JSON 排序后再 hash。
 * 缺省为空数组。
 */
export function manualSetHash(manuals) {
  const value = manuals === null || manuals === undefined ? [] : manuals;
  if (!Array.isArray(value)) fail("invalid_manuals", "manuals 必须是数组");
  const canonicalItems = value.map((item, index) => {
    const normalized = normalizeJson(item, `manuals[${index}]`);
    if (normalized === undefined) fail("invalid_manuals", `manuals[${index}] 不能是 undefined`, { index });
    return canonicalJson(normalized);
  });
  const unique = [...new Set(canonicalItems)].sort(compareStrings);
  return `mh_${sha256(canonicalJson(unique))}`;
}

/**
 * 工作区绑定 hash，`wb_` + 完整 sha256。
 * - 对象：canonical 键序；
 * - 数组：集合语义（排序 + 去重）；
 * - 缺省为空对象 `{}`（与数组空集不同，二者含义不同，不互相等价）。
 */
export function workspaceBindingsHash(bindings) {
  const value = bindings === null || bindings === undefined ? {} : bindings;
  if (Array.isArray(value)) {
    const canonicalItems = value.map((item, index) => {
      const normalized = normalizeJson(item, `workspaceBindings[${index}]`);
      if (normalized === undefined) {
        fail("invalid_workspace_bindings", `workspaceBindings[${index}] 不能是 undefined`, { index });
      }
      return canonicalJson(normalized);
    });
    const unique = [...new Set(canonicalItems)].sort(compareStrings);
    return `wb_${sha256(canonicalJson(unique))}`;
  }
  if (isPlainObject(value)) {
    const digest = hashJson(normalizeJson(value, "workspaceBindings"), "workspaceBindingsHash");
    return `wb_${digest}`;
  }
  fail("invalid_workspace_bindings", "workspaceBindings 必须是对象或数组");
}

/* ------------------------------------------------------------------ *
 * scope 归一化与包含判断
 * ------------------------------------------------------------------ */

function normalizeScopePath(value, field) {
  if (typeof value !== "string") fail("invalid_scope", `${field} 只能包含字符串`, { field });
  const text = value.trim();
  if (!text) fail("invalid_scope", `${field} 不能包含空字符串`, { field });
  if (text.length > 1024) fail("invalid_scope", `${field} 单项超过 1024 字符`, { field });
  let normalized = text.replace(/\\/g, "/");
  while (normalized.length > 1 && normalized.endsWith("/")) normalized = normalized.slice(0, -1);
  return normalized;
}

function normalizeScopeValueList(value, field) {
  if (!Array.isArray(value)) fail("invalid_scope", `${field} 必须是字符串数组`, { field });
  const seen = new Set();
  const out = [];
  for (const item of value) {
    const normalized = normalizeScopePath(item, field);
    if (!seen.has(normalized)) {
      seen.add(normalized);
      out.push(normalized);
    }
  }
  return out;
}

/**
 * 把 scope 归一化成三种内部形状之一：
 * {kind:'string', value} / {kind:'paths', values} / {kind:'object', dimensions}。
 */
function normalizeScope(scope) {
  if (typeof scope === "string") {
    const value = scope.trim();
    if (!value) fail("invalid_scope", "scope 字符串不能为空");
    if (value.length > 2048) fail("invalid_scope", "scope 字符串超过 2048 字符");
    return { kind: "string", value };
  }
  if (Array.isArray(scope)) {
    return { kind: "paths", values: normalizeScopeValueList(scope, "scope") };
  }
  if (isPlainObject(scope)) {
    const dimensions = Object.create(null);
    for (const key of Object.keys(scope)) {
      if (!key.trim()) fail("invalid_scope", "scope 维度名不能为空");
      const value = scope[key];
      if (value === null || value === undefined) continue;
      const dimension = key.trim();
      if (Object.hasOwn(dimensions, dimension)) {
        fail("invalid_scope", `scope 维度名重复：${dimension}`, { dimension });
      }
      if (typeof value === "string") {
        dimensions[dimension] = [normalizeScopePath(value, `scope.${dimension}`)];
        continue;
      }
      if (Array.isArray(value)) {
        dimensions[dimension] = normalizeScopeValueList(value, `scope.${dimension}`);
        continue;
      }
      fail("invalid_scope", `scope.${dimension} 必须是字符串或字符串数组`);
    }
    return { kind: "object", dimensions };
  }
  fail("invalid_scope", "scope 必须是字符串、字符串数组或维度对象");
}

function dimensionUsesPathSemantics(key) {
  return PATH_DIMENSION_KEYS.has(key.toLowerCase());
}

function fingerprint(scope) {
  if (scope.kind === "string") return canonicalJson({ kind: "string", value: scope.value });
  if (scope.kind === "paths") {
    return canonicalJson({ kind: "paths", values: [...scope.values].sort(compareStrings) });
  }
  const dimensions = {};
  for (const key of Object.keys(scope.dimensions).sort(compareStrings)) {
    dimensions[key] = [...scope.dimensions[key]].sort(compareStrings);
  }
  return canonicalJson({ kind: "object", dimensions });
}

function scopeEqual(left, right) {
  return fingerprint(left) === fingerprint(right);
}

/** 批准路径 a 是否覆盖请求路径 r：相等、根、或 r 位于 a 的目录前缀下。 */
function pathCovers(approved, requested) {
  const a = approved.replace(/\\/g, "/");
  const r = requested.replace(/\\/g, "/");
  if (a === r) return true;
  if (a === "/" || a === "." || a === "") return true;
  return r.startsWith(a.endsWith("/") ? a : `${a}/`);
}

function valueCovered(key, approvedValue, requestedValue) {
  if (dimensionUsesPathSemantics(key)) return pathCovers(approvedValue, requestedValue);
  return approvedValue === requestedValue;
}

function scopeSubset(requested, approved) {
  if (requested.kind !== approved.kind) return false;
  if (requested.kind === "string") return requested.value === approved.value;
  if (requested.kind === "paths") {
    return requested.values.every((value) => approved.values.some((item) => pathCovers(item, value)));
  }
  for (const key of Object.keys(requested.dimensions)) {
    if (!Object.hasOwn(approved.dimensions, key)) return false;
    const approvedValues = approved.dimensions[key];
    const requestedValues = requested.dimensions[key];
    for (const value of requestedValues) {
      if (!approvedValues.some((item) => valueCovered(key, item, value))) return false;
    }
  }
  return true;
}

/* ------------------------------------------------------------------ *
 * grant 覆盖证明
 * ------------------------------------------------------------------ */

function emptyProof(reason) {
  return { ok: false, reason, proof: null };
}

/** 时间戳统一成毫秒：数字、数字字符串、ISO 字符串、Date；非法返回 null。 */
function parseTimestamp(value) {
  if (value === null || value === undefined) return null;
  if (value instanceof Date) {
    const ms = value.getTime();
    return Number.isFinite(ms) ? ms : null;
  }
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value === "string") {
    const text = value.trim();
    if (!text) return null;
    if (/^-?\d+$/.test(text)) {
      const ms = Number(text);
      return Number.isFinite(ms) ? ms : null;
    }
    const ms = Date.parse(text);
    return Number.isFinite(ms) ? ms : null;
  }
  return null;
}

function readRevision(value) {
  return isNonEmptyString(value) ? value : null;
}

/**
 * 授权覆盖证明。
 *
 * 成功返回：
 * {
 *   ok: true,
 *   reason: "covered" | "covered_subset",
 *   proof: {
 *     revision, scope, hash,
 *     constraintRevision, subset, equal, revisionsMatch
 *   }
 * }
 *
 * 失败返回 {ok:false, reason, proof:null}，不抛业务错误。reason 枚举：
 * missing_grant / missing_action / action_mismatch / missing_risk / unknown_risk /
 * risk_exceeds_grant / missing_policy_version / policy_version_mismatch /
 * missing_expiry / invalid_expiry / expired / invalid_now / missing_scope /
 * invalid_scope / scope_expanded / missing_grant_revision / missing_current_revision /
 * inconsistent_revision_binding / revision_mismatch / missing_input_hash /
 * input_hash_mismatch / grant_tampered。
 *
 * 语义：
 * - 双方 revision 完全一致：scope 是子集（含相等）即通过；
 * - revision 不一致：仅当 current scope 是 approvedScope 的「严格真子集」时通过，
 *   防止计划/约束内容变化但 scope 不变时绕过重新授权；扩大一律 scope_expanded；
 * - grant.scopeAdjusted===true（仅 engine 对可信人类的显式范围调整生成）跳过
 *   scope 子集检查，其余 action/risk/policy/expiry/revision/inputHash 仍全部复核。
 *
 * @param {{grant?: object, request?: object, current?: object}} context
 */
export function grantScopeProof(context = {}) {
  if (!isPlainObject(context)) fail("invalid_grant_context", "grantScopeProof 参数必须是对象");
  const grant = context.grant;
  if (!isPlainObject(grant)) return emptyProof("missing_grant");
  const request = isPlainObject(context.request) ? context.request : {};
  let current = context.current;
  if (typeof current === "string") current = { executionRevision: current };
  if (!isPlainObject(current)) current = {};

  const requestedAction = request.action;
  if (!isNonEmptyString(requestedAction)) return emptyProof("missing_action");
  const grantedAction = grant.action;
  const actionMatches = Array.isArray(grantedAction)
    ? grantedAction.includes(requestedAction)
    : grantedAction === requestedAction;
  if (!actionMatches) return emptyProof("action_mismatch");

  const grantRisk = grant.risk;
  if (!isNonEmptyString(grantRisk) || !Object.hasOwn(RISK_RANK, grantRisk)) {
    return emptyProof("missing_risk");
  }
  const requestedRisk = request.risk ?? current.risk;
  if (!isNonEmptyString(requestedRisk)) return emptyProof("missing_risk");
  if (!Object.hasOwn(RISK_RANK, requestedRisk)) return emptyProof("unknown_risk");
  if (RISK_RANK[requestedRisk] > RISK_RANK[grantRisk]) return emptyProof("risk_exceeds_grant");

  if (!isNonEmptyString(grant.policyVersion)) return emptyProof("missing_policy_version");
  const requestedPolicyVersion = request.policyVersion ?? current.policyVersion;
  if (!isNonEmptyString(requestedPolicyVersion)) return emptyProof("missing_policy_version");
  if (String(requestedPolicyVersion) !== String(grant.policyVersion)) {
    return emptyProof("policy_version_mismatch");
  }

  const rawExpiresAt = grant.expiresAt;
  if (rawExpiresAt === null || rawExpiresAt === undefined) return emptyProof("missing_expiry");
  const expiresAt = parseTimestamp(rawExpiresAt);
  if (expiresAt === null || expiresAt <= 0) return emptyProof("invalid_expiry");
  const now = parseTimestamp(current.now ?? request.now ?? grant.now);
  const nowMs = now === null ? Date.now() : now;
  if (expiresAt <= nowMs) return emptyProof("expired");

  const approvedRaw = grant.approvedScope ?? grant.scope;
  if (approvedRaw === null || approvedRaw === undefined) return emptyProof("missing_scope");
  const requestedRaw = request.scope ?? current.scope;
  if (requestedRaw === null || requestedRaw === undefined) return emptyProof("missing_scope");

  let approvedScope;
  let requestedScope;
  try {
    approvedScope = normalizeScope(approvedRaw);
    requestedScope = normalizeScope(requestedRaw);
  } catch (error) {
    if (error instanceof RevisionError) return emptyProof("invalid_scope");
    throw error;
  }

  // scopeAdjusted 只由 buildHumanGrant 在可信人类显式调整范围时写入；
  // 普通 grant 仍必须证明请求 scope 被批准 scope 覆盖。
  if (!grant.scopeAdjusted && !scopeSubset(requestedScope, approvedScope)) return emptyProof("scope_expanded");
  const equal = scopeEqual(requestedScope, approvedScope);

  const grantExecutionRevision = readRevision(grant.executionRevision);
  const currentExecutionRevision = readRevision(current.executionRevision ?? request.executionRevision);
  if (!grantExecutionRevision) return emptyProof("missing_grant_revision");
  if (!currentExecutionRevision) return emptyProof("missing_current_revision");

  const grantConstraintRevision = readRevision(grant.constraintRevision);
  const currentConstraintRevision = readRevision(current.constraintRevision ?? request.constraintRevision);
  if (!grantConstraintRevision) return emptyProof("missing_grant_revision");
  if (!currentConstraintRevision) return emptyProof("missing_current_revision");

  const executionMatches = grantExecutionRevision === currentExecutionRevision;
  const constraintMatches = grantConstraintRevision === currentConstraintRevision;
  const revisionsMatch = executionMatches && constraintMatches;

  // execution revision 与 constraint revision 必须同进同退；只变一个说明绑定被篡改。
  if (executionMatches !== constraintMatches) return emptyProof("inconsistent_revision_binding");

  if (!revisionsMatch && equal) return emptyProof("revision_mismatch");

  if (grant.inputHash !== null && grant.inputHash !== undefined) {
    const requestedInputHash = request.inputHash;
    if (!isNonEmptyString(requestedInputHash)) return emptyProof("missing_input_hash");
    if (String(requestedInputHash) !== String(grant.inputHash)) return emptyProof("input_hash_mismatch");
  }

  const proofPayload = {
    schemaVersion: 1,
    grantId: grant.grantId ?? grant.requestId ?? null,
    action: grant.action,
    approvedScope: normalizeJson(approvedRaw, "grant.approvedScope"),
    risk: grantRisk,
    policyVersion: String(grant.policyVersion),
    actor: normalizeJson(grant.actor ?? grant.approver ?? null, "grant.actor"),
    expiresAt,
    executionRevision: String(grantExecutionRevision),
    constraintRevision: String(grantConstraintRevision),
    inputHash: grant.inputHash ?? null,
  };
  const proofHash = hashJson(proofPayload, "grantScopeProof");

  const storedProofHash = grant.proofHash ?? grant.hash;
  if (storedProofHash !== null && storedProofHash !== undefined) {
    if (typeof storedProofHash !== "string" || storedProofHash !== proofHash) {
      return emptyProof("grant_tampered");
    }
  }

  return {
    ok: true,
    reason: revisionsMatch ? "covered" : "covered_subset",
    proof: {
      revision: String(currentExecutionRevision),
      scope: normalizeJson(requestedRaw, "request.scope"),
      hash: proofHash,
      constraintRevision: String(currentConstraintRevision),
      subset: true,
      equal,
      revisionsMatch,
    },
  };
}

/**
 * 约束变化对已完成节点的失效动作。
 * - none / 未知 onChange → "none"（只影响未来 attempt）；
 * - reverify + completed → "stale"（重开 verify/audit）；
 * - retry + completed → "retry"（新 attempt）；
 * - reapprove + completed → "reapprove"（等新 grant）。
 * 非 completed 节点不触发历史结果失效。
 */
export function invalidationFor(onChange, nodeStatus) {
  if (nodeStatus !== "completed") return "none";
  return ON_CHANGE_INVALIDATIONS[onChange] || "none";
}
