/**
 * persistent-teams.js — 持久团队名册的纯状态机。
 *
 * 职责边界：本模块不依赖宿主、不读写文件、不调度会话。名册由调用方通过
 * toJSON() 持久化，再经 PersistentTeamRegistry.fromJSON() 恢复；所有返回值都是
 * 深拷贝，调用方拿到的对象无法反向污染内部状态。
 *
 * 生命周期：
 *   active --(fire 且无 running assignment)--> retired
 *   active --(fire 且有 running assignment)--> draining --(最后一个 assignment 终结)--> retired
 *
 * assignment 同一时间只允许一个 running。名册默认只保留最近 50 个历史，淘汰最旧的
 * 可淘汰 assignment；running 与带证据/续接字段的 assignment 永不淘汰。v2 起
 * 证据记录可以超过 50 条，但有硬上限并在满时拒绝新派，绝不静默删除证据。
 * retired 是幂等的终态。
 */

import { randomUUID } from "node:crypto";
import { normalizeWorkBoundary } from "./work-queue.js";
import { normalizeExplicitModel } from "./task-entry.js";

/** 持久团队名册格式版本（toJSON 总是写当前版本）。 */
export const PERSISTENT_TEAMS_VERSION = 2;

/** 可读的持久名册版本；v1 只读迁移，未知/未来版本 fail-closed。 */
export const PERSISTENT_TEAMS_SUPPORTED_VERSIONS = Object.freeze([1, 2]);

/** 团队状态；active 接受新 assignment，draining 等运行中的 assignment 收尾，retired 终态。 */
export const PERSISTENT_TEAM_STATUSES = Object.freeze(["active", "draining", "retired"]);

/** 单团队 maxWorkers 结构安全上限（与 TeamRegistry.maxTeamSize / WORK_QUEUE_MAX_WORKER_LIMIT 对齐）。 */
export const TEAM_MAX_WORKERS_LIMIT = 64;

/** 不含证据的可淘汰历史软上限；证据/续接记录不受此限制。 */
export const PERSISTENT_TEAM_ASSIGNMENT_LIMIT = 50;
/** 含证据的 assignment 总数硬上限；达到后拒绝新派而不是删除证据。 */
export const PERSISTENT_TEAM_ASSIGNMENT_HARD_LIMIT = 500;
const ASSIGNMENT_LIMIT = PERSISTENT_TEAM_ASSIGNMENT_LIMIT;
const ASSIGNMENT_HARD_LIMIT = PERSISTENT_TEAM_ASSIGNMENT_HARD_LIMIT;
const ASSIGNMENT_STATES = Object.freeze(["running", "completed", "failed"]);

const PERSISTENT_TEAM_ERROR_STATUS = Object.freeze({
  team_invalid: 422,
  team_state_invalid: 422,
  team_name_conflict: 409,
  team_not_found: 404,
  team_not_active: 409,
  team_busy: 409,
  team_assignment_not_found: 404,
  team_assignment_finished: 409,
  team_history_full: 409,
});

const TEAM_KEYS = Object.freeze([
  "id",
  "workspaceId",
  "workspacePath",
  "name",
  "charter",
  "status",
  "maxWorkers",
  "leader",
  "sponsorSessionId",
  "revision",
  "createdAt",
  "updatedAt",
  "retiredAt",
  "retireReason",
  "firingRequestedAt",
  "usage",
  "assignments",
]);

/** v2 可选团队字段；v1 文件里出现一律 fail-closed。 */
const TEAM_V2_OPTIONAL_KEYS = Object.freeze(["violations", "model"]);
const TEAM_VIOLATION_KEYS = Object.freeze(["code", "at", "subagentId", "tool", "callId"]);
const TEAM_VIOLATIONS_MAX_ITEMS = 200;

const LEADER_KEYS = Object.freeze(["sessionId", "name"]);

const ASSIGNMENT_KEYS = Object.freeze([
  "id",
  "state",
  "startedAt",
  "endedAt",
  "stopReason",
  "summary",
  "usage",
  "goal",
  "doneWhen",
]);

/**
 * v2 的 assignment 续接/证据字段。旧 v1 只允许 boundary（S2 已在 v1 上加了
 * 可选 boundary），其余字段在 v1 文件里出现一律 fail-closed。
 *
 * 嵌套的 attempts/evidence/delivery/verification/acceptance 由上层写入与解释；
 * 这里只保证 JSON 对象/数组形状与有界体积，避免状态机替上层编造语义或丢字段。
 */
const ASSIGNMENT_V2_OPTIONAL_KEYS = Object.freeze([
  "boundary",
  "taskId",
  "itemId",
  "claimId",
  "leaseUntil",
  "inputHash",
  "outputDir",
  "attempt",
  "attemptKey",
  "attempts",
  "fencingToken",
  "evidence",
  "result",
  "delivery",
  "verification",
  "acceptance",
  "closeout",
  // 0047 G9：团队交办本轮成员模型（"provider/model" 字符串，可选）。
  "model",
]);
const ASSIGNMENT_JSON_MAX_BYTES = 128 * 1024;
const ASSIGNMENT_ATTEMPTS_MAX_ITEMS = 200;
const ASSIGNMENT_EVIDENCE_MAX_ITEMS = 100;

const TEAM_USAGE_KEYS = Object.freeze(["input", "output", "cached", "known", "updatedAt"]);
const ASSIGNMENT_USAGE_KEYS = Object.freeze(["input", "output", "cached", "known"]);

/** 持久团队操作错误；status 与 REST 语义对齐。 */
export class PersistentTeamError extends Error {
  constructor(code, message = code, details = {}) {
    const status = PERSISTENT_TEAM_ERROR_STATUS[code];
    if (!status) throw new TypeError(`unknown PersistentTeamError code: ${code}`);
    super(message);
    this.name = "PersistentTeamError";
    this.code = code;
    this.status = status;
    this.details = details && typeof details === "object" ? details : {};
  }
}

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function invalid(field, reason, extra = {}) {
  return new PersistentTeamError("team_invalid", `invalid ${field}: ${reason}`, {
    field,
    reason,
    ...extra,
  });
}

function stateInvalid(field, reason, extra = {}) {
  return new PersistentTeamError("team_state_invalid", `invalid persistent team state at ${field}: ${reason}`, {
    field,
    reason,
    ...extra,
  });
}

function cloneJson(value) {
  return JSON.parse(JSON.stringify(value));
}

function cloneTeam(team) {
  return cloneJson(team);
}

function assertStateKeys(value, keys, field, optionalKeys = []) {
  for (const key of keys) {
    if (!(key in value)) throw stateInvalid(`${field}.${key}`, "missing field");
  }
  for (const key of Object.keys(value)) {
    if (!keys.includes(key) && !optionalKeys.includes(key)) throw stateInvalid(`${field}.${key}`, "unexpected field");
  }
}

function inputText(field, value, { max = 200 } = {}) {
  if (typeof value !== "string") throw invalid(field, "must be a string");
  const text = value.trim();
  if (text.length === 0) throw invalid(field, "must be non-empty");
  if (text.length > max) throw invalid(field, `must be at most ${max} characters`);
  return text;
}

function optionalInputText(field, value, { max = 200 } = {}) {
  if (value === null || value === undefined) return null;
  if (typeof value !== "string") throw invalid(field, "must be a string or null");
  const text = value.trim();
  if (text.length === 0) return null;
  if (text.length > max) throw invalid(field, `must be at most ${max} characters`);
  return text;
}

/** 0047 G9：可选模型（"provider/model" 字符串或 {provider, model}）；返回规范字符串或 null（不写键）。 */
function optionalInputModel(value) {
  if (value === undefined || value === null) return null;
  const checked = normalizeExplicitModel(value);
  if (!checked.ok) throw invalid("model", checked.error || "must be provider/model", { field: "model" });
  return checked.value.text;
}

function inputPath(value) {
  if (value === null || value === undefined || value === "") return null;
  if (typeof value !== "string" || value.trim().length === 0) {
    throw invalid("workspacePath", "must be a non-empty string or null");
  }
  if (value.length > 4096) throw invalid("workspacePath", "must be at most 4096 characters");
  return value;
}

function inputWorkerLimit(value) {
  if (!Number.isInteger(value) || value < 1 || value > TEAM_MAX_WORKERS_LIMIT) {
    throw invalid("maxWorkers", `must be an integer 1..${TEAM_MAX_WORKERS_LIMIT}`);
  }
  return value;
}

function stateText(field, value, { max = 200 } = {}) {
  if (typeof value !== "string") throw stateInvalid(field, "must be a string");
  const text = value.trim();
  if (text.length === 0) throw stateInvalid(field, "must be non-empty");
  if (text.length > max) throw stateInvalid(field, `must be at most ${max} characters`);
  return text;
}

function stateOptionalText(field, value, { max = null } = {}) {
  if (value === null || value === undefined) return null;
  if (typeof value !== "string") throw stateInvalid(field, "must be a string or null");
  const text = value.trim();
  if (text.length === 0) return null;
  if (max !== null && text.length > max) throw stateInvalid(field, `must be at most ${max} characters`);
  return text;
}

function statePath(field, value) {
  if (value === null) return null;
  if (typeof value !== "string" || value.trim().length === 0) {
    throw stateInvalid(field, "must be a non-empty string or null");
  }
  if (value.length > 4096) throw stateInvalid(field, "must be at most 4096 characters");
  return value;
}

function stateInt(field, value, { min = 0 } = {}) {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min) {
    throw stateInvalid(field, `must be a safe integer >= ${min}`);
  }
  return value;
}

function stateBoolean(field, value) {
  if (value !== true && value !== false) throw stateInvalid(field, "must be a boolean");
  return value;
}

function stateIso(field, value, { nullable = false } = {}) {
  if (nullable && value === null) return null;
  if (typeof value !== "string") throw stateInvalid(field, "must be an ISO timestamp");
  const ms = Date.parse(value);
  if (!Number.isFinite(ms)) throw stateInvalid(field, "must be an ISO timestamp");
  return new Date(ms).toISOString();
}

function hasOwnField(value, key) {
  return Object.prototype.hasOwnProperty.call(value, key);
}

function stateJsonClone(field, value, maxBytes = ASSIGNMENT_JSON_MAX_BYTES) {
  let text;
  try {
    text = JSON.stringify(value);
  } catch {
    throw stateInvalid(field, "must be JSON-serializable");
  }
  if (typeof text !== "string") throw stateInvalid(field, "must be JSON-serializable");
  if (Buffer.byteLength(text, "utf8") > maxBytes) {
    throw stateInvalid(field, `must be at most ${maxBytes} bytes of JSON`);
  }
  return JSON.parse(text);
}

function stateJsonObject(field, value, { nullable = false, maxBytes = ASSIGNMENT_JSON_MAX_BYTES } = {}) {
  if (value === null && nullable) return null;
  if (!isPlainObject(value)) throw stateInvalid(field, nullable ? "must be an object or null" : "must be an object");
  return stateJsonClone(field, value, maxBytes);
}

function stateJsonRecordArray(field, value, {
  maxItems,
  allowStrings = false,
  maxBytes = ASSIGNMENT_JSON_MAX_BYTES,
} = {}) {
  if (!Array.isArray(value)) throw stateInvalid(field, "must be an array");
  if (value.length > maxItems) throw stateInvalid(field, `must contain at most ${maxItems} entries`);
  for (let i = 0; i < value.length; i += 1) {
    const item = value[i];
    if (isPlainObject(item)) continue;
    if (allowStrings && typeof item === "string" && item.trim().length > 0 && item.length <= 2000) continue;
    throw stateInvalid(`${field}[${i}]`, allowStrings ? "must be an object or a non-empty string (<=2000 chars)" : "must be an object");
  }
  return stateJsonClone(field, value, maxBytes);
}

function resolveAt(at, now) {
  const value = at === undefined || at === null ? now() : at;
  let ms;
  if (value instanceof Date) ms = value.getTime();
  else if (typeof value === "number") ms = value;
  else if (typeof value === "string") ms = Date.parse(value);
  else throw invalid("at", "must be milliseconds, a Date, or an ISO timestamp");
  if (!Number.isFinite(ms) || Math.abs(ms) > 8.64e15) {
    throw invalid("at", "must be milliseconds, a Date, or an ISO timestamp");
  }
  const date = new Date(ms);
  if (Number.isNaN(date.getTime())) {
    throw invalid("at", "must be milliseconds, a Date, or an ISO timestamp");
  }
  return date.toISOString();
}

function normalizeUsageInput(raw, field, { requireKnown = true } = {}) {
  if (!isPlainObject(raw)) {
    throw invalid(field, "must be an object with input, output, cached, known");
  }
  const counts = {};
  for (const key of ["input", "output", "cached"]) {
    const value = raw[key];
    if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
      throw invalid(`${field}.${key}`, "must be a non-negative safe integer");
    }
    counts[key] = value;
  }
  let known;
  if (raw.known === undefined && !requireKnown) {
    known = false;
  } else {
    if (typeof raw.known !== "boolean") throw invalid(`${field}.known`, "must be a boolean");
    known = raw.known;
  }
  return { input: counts.input, output: counts.output, cached: counts.cached, known };
}

function normalizeTeamUsageState(raw, field) {
  if (!isPlainObject(raw)) throw stateInvalid(field, "must be an object");
  assertStateKeys(raw, TEAM_USAGE_KEYS, field);
  return {
    input: stateInt(`${field}.input`, raw.input),
    output: stateInt(`${field}.output`, raw.output),
    cached: stateInt(`${field}.cached`, raw.cached),
    known: stateBoolean(`${field}.known`, raw.known),
    updatedAt: stateIso(`${field}.updatedAt`, raw.updatedAt, { nullable: true }),
  };
}

function normalizeAssignmentUsageState(raw, field) {
  if (!isPlainObject(raw)) throw stateInvalid(field, "must be an object");
  assertStateKeys(raw, ASSIGNMENT_USAGE_KEYS, field);
  return {
    input: stateInt(`${field}.input`, raw.input),
    output: stateInt(`${field}.output`, raw.output),
    cached: stateInt(`${field}.cached`, raw.cached),
    known: stateBoolean(`${field}.known`, raw.known),
  };
}

function normalizeViolationInput(field, raw, now, fallbackAt) {
  if (!isPlainObject(raw)) throw invalid(field, "must be an object");
  const unknown = Object.keys(raw).filter((key) => !TEAM_VIOLATION_KEYS.includes(key));
  if (unknown.length) throw invalid(`${field}.${unknown[0]}`, "unexpected field");
  const code = inputText(`${field}.code`, raw.code, { max: 100 });
  const at = resolveAt(raw.at === undefined || raw.at === null ? fallbackAt : raw.at, now);
  const subagentId = optionalInputText(`${field}.subagentId`, raw.subagentId, { max: 200 });
  const tool = optionalInputText(`${field}.tool`, raw.tool, { max: 100 });
  const callId = optionalInputText(`${field}.callId`, raw.callId, { max: 200 });
  return {
    code,
    at,
    subagentId,
    ...(tool ? { tool } : {}),
    ...(callId ? { callId } : {}),
  };
}

function normalizeViolationState(raw, field) {
  if (!isPlainObject(raw)) throw stateInvalid(field, "must be an object");
  const unknown = Object.keys(raw).filter((key) => !TEAM_VIOLATION_KEYS.includes(key));
  if (unknown.length) throw stateInvalid(`${field}.${unknown[0]}`, "unexpected field");
  if (!hasOwnField(raw, "code")) throw stateInvalid(`${field}.code`, "missing field");
  if (!hasOwnField(raw, "at")) throw stateInvalid(`${field}.at`, "missing field");
  const code = stateText(`${field}.code`, raw.code, { max: 100 });
  const at = stateIso(`${field}.at`, raw.at);
  const subagentId = hasOwnField(raw, "subagentId")
    ? stateOptionalText(`${field}.subagentId`, raw.subagentId, { max: 200 }) : null;
  const tool = hasOwnField(raw, "tool")
    ? stateOptionalText(`${field}.tool`, raw.tool, { max: 100 }) : null;
  const callId = hasOwnField(raw, "callId")
    ? stateOptionalText(`${field}.callId`, raw.callId, { max: 200 }) : null;
  return {
    code,
    at,
    subagentId,
    ...(tool ? { tool } : {}),
    ...(callId ? { callId } : {}),
  };
}

function violationDedupeKey(violation) {
  return JSON.stringify([
    violation?.code ?? null,
    violation?.subagentId ?? null,
    violation?.tool ?? null,
    violation?.callId ?? null,
  ]);
}

function normalizeAssignmentState(raw, field, { maxWorkers = null, version = PERSISTENT_TEAMS_VERSION } = {}) {
  if (!isPlainObject(raw)) throw stateInvalid(field, "must be an object");
  const optionalKeys = version === 1 ? ["boundary"] : ASSIGNMENT_V2_OPTIONAL_KEYS;
  assertStateKeys(raw, ASSIGNMENT_KEYS, field, optionalKeys);
  const id = stateText(`${field}.id`, raw.id);
  const state = raw.state;
  if (!ASSIGNMENT_STATES.includes(state)) {
    throw stateInvalid(`${field}.state`, `must be one of ${ASSIGNMENT_STATES.join(", ")}`);
  }
  const startedAt = stateIso(`${field}.startedAt`, raw.startedAt);
  const endedAt = stateIso(`${field}.endedAt`, raw.endedAt, { nullable: true });
  const summary = stateOptionalText(`${field}.summary`, raw.summary, { max: 1200 });
  const stopReason = stateOptionalText(`${field}.stopReason`, raw.stopReason);
  const usage = normalizeAssignmentUsageState(raw.usage, `${field}.usage`);
  const goal = stateText(`${field}.goal`, raw.goal, { max: 8000 });
  const doneWhen = stateText(`${field}.doneWhen`, raw.doneWhen, { max: 8000 });
  if (state === "running") {
    if (endedAt !== null || summary !== null || stopReason !== null) {
      throw stateInvalid(field, "running assignment must not have endedAt, summary, or stopReason");
    }
  } else if (endedAt === null) {
    throw stateInvalid(`${field}.endedAt`, "terminal assignment must have endedAt");
  }
  const out = { id, state, startedAt, endedAt, stopReason, summary, usage, goal, doneWhen };
  // 0047 G9：assignment 可选 model（"provider/model" 字符串）；无该字段保持旧形状。
  if (version >= 2 && hasOwnField(raw, "model")) {
    const checked = normalizeExplicitModel(raw.model);
    if (!checked.ok) throw stateInvalid(`${field}.model`, checked.error || "must be provider/model");
    out.model = checked.value.text;
  }
  if (Object.prototype.hasOwnProperty.call(raw, "boundary")) {
    const normalized = normalizeWorkBoundary(raw.boundary, { allowWorkerLimit: true });
    if (!normalized.ok) throw stateInvalid(`${field}.boundary`, normalized.error);
    if (normalized.value.workerLimit !== undefined && maxWorkers !== null && normalized.value.workerLimit > maxWorkers) {
      throw stateInvalid(`${field}.boundary.workerLimit`, `must be <= team.maxWorkers (${maxWorkers})`);
    }
    out.boundary = normalized.value;
  }
  if (version >= 2) {
    for (const key of ["taskId", "itemId", "claimId"]) {
      if (hasOwnField(raw, key)) out[key] = stateText(`${field}.${key}`, raw[key], { max: 200 });
    }
    if (hasOwnField(raw, "leaseUntil")) {
      out.leaseUntil = stateIso(`${field}.leaseUntil`, raw.leaseUntil, { nullable: true });
    }
    if (hasOwnField(raw, "inputHash")) {
      if (typeof raw.inputHash !== "string" || !/^[0-9a-f]{64}$/.test(raw.inputHash)) {
        throw stateInvalid(`${field}.inputHash`, "must be a 64-character lowercase sha256 hex digest");
      }
      out.inputHash = raw.inputHash;
    }
    if (hasOwnField(raw, "outputDir")) out.outputDir = statePath(`${field}.outputDir`, raw.outputDir);
    if (hasOwnField(raw, "attempt")) out.attempt = stateInt(`${field}.attempt`, raw.attempt, { min: 0 });
    if (hasOwnField(raw, "attemptKey")) out.attemptKey = stateText(`${field}.attemptKey`, raw.attemptKey, { max: 200 });
    if (hasOwnField(raw, "fencingToken")) out.fencingToken = stateInt(`${field}.fencingToken`, raw.fencingToken, { min: 0 });
    if (hasOwnField(raw, "attempts")) {
      out.attempts = stateJsonRecordArray(`${field}.attempts`, raw.attempts, {
        maxItems: ASSIGNMENT_ATTEMPTS_MAX_ITEMS,
        maxBytes: ASSIGNMENT_JSON_MAX_BYTES,
      });
    }
    if (hasOwnField(raw, "evidence")) {
      out.evidence = stateJsonRecordArray(`${field}.evidence`, raw.evidence, {
        maxItems: ASSIGNMENT_EVIDENCE_MAX_ITEMS,
        allowStrings: true,
        maxBytes: ASSIGNMENT_JSON_MAX_BYTES,
      });
    }
    for (const key of ["result", "delivery", "verification", "acceptance"]) {
      if (hasOwnField(raw, key)) out[key] = stateJsonObject(`${field}.${key}`, raw[key], { nullable: true });
    }
    // 交办终态等待/报告/回执的持久投影：只保证 JSON 形状与体积，语义由 engine 解释。
    if (hasOwnField(raw, "closeout")) {
      out.closeout = stateJsonObject(`${field}.closeout`, raw.closeout, { nullable: true, maxBytes: 32 * 1024 });
    }
  }
  return out;
}

const ASSIGNMENT_PROTECTED_KEYS = Object.freeze([
  "taskId",
  "itemId",
  "claimId",
  "leaseUntil",
  "inputHash",
  "outputDir",
  "attempt",
  "attemptKey",
  "attempts",
  "fencingToken",
  "evidence",
  "result",
  "delivery",
  "verification",
  "acceptance",
  "closeout",
]);

/**
 * 是否属于“不能因 50 条名册上限被静默删除”的记录。
 * running 一直受保护；v2 的 claim/attempt/lease/evidence/复核字段任一存在也受保护。
 * 只有历史 summary/stopReason/boundary 不算可回读证据，仍按旧规则可淘汰。
 */
function isEvidenceProtectedAssignment(assignment) {
  if (!isPlainObject(assignment)) return false;
  if (assignment.state === "running") return true;
  return ASSIGNMENT_PROTECTED_KEYS.some((key) => hasOwnField(assignment, key));
}

function normalizeTeamState(raw, index, { version = PERSISTENT_TEAMS_VERSION } = {}) {
  const field = `teams[${index}]`;
  if (!isPlainObject(raw)) throw stateInvalid(field, "must be an object");
  assertStateKeys(raw, TEAM_KEYS, field, version >= 2 ? TEAM_V2_OPTIONAL_KEYS : []);

  const id = stateText(`${field}.id`, raw.id);
  const workspaceId = stateText(`${field}.workspaceId`, raw.workspaceId);
  const workspacePath = statePath(`${field}.workspacePath`, raw.workspacePath);
  const name = stateText(`${field}.name`, raw.name, { max: 80 });
  const charter = stateText(`${field}.charter`, raw.charter, { max: 2000 });
  const status = raw.status;
  if (!PERSISTENT_TEAM_STATUSES.includes(status)) {
    throw stateInvalid(`${field}.status`, `must be one of ${PERSISTENT_TEAM_STATUSES.join(", ")}`);
  }
  if (!Number.isInteger(raw.maxWorkers) || raw.maxWorkers < 1 || raw.maxWorkers > TEAM_MAX_WORKERS_LIMIT) {
    throw stateInvalid(`${field}.maxWorkers`, `must be an integer 1..${TEAM_MAX_WORKERS_LIMIT}`);
  }

  if (!isPlainObject(raw.leader)) throw stateInvalid(`${field}.leader`, "must be an object");
  assertStateKeys(raw.leader, LEADER_KEYS, `${field}.leader`);
  const leader = {
    sessionId: stateText(`${field}.leader.sessionId`, raw.leader.sessionId),
    name: stateOptionalText(`${field}.leader.name`, raw.leader.name, { max: 200 }),
  };
  const sponsorSessionId = stateOptionalText(`${field}.sponsorSessionId`, raw.sponsorSessionId, { max: 200 });
  const revision = stateInt(`${field}.revision`, raw.revision, { min: 1 });
  const createdAt = stateIso(`${field}.createdAt`, raw.createdAt);
  const updatedAt = stateIso(`${field}.updatedAt`, raw.updatedAt);
  const retiredAt = stateIso(`${field}.retiredAt`, raw.retiredAt, { nullable: true });
  const retireReason = stateOptionalText(`${field}.retireReason`, raw.retireReason, { max: 300 });
  const firingRequestedAt = stateIso(`${field}.firingRequestedAt`, raw.firingRequestedAt, { nullable: true });
  const usage = normalizeTeamUsageState(raw.usage, `${field}.usage`);

  if (!Array.isArray(raw.assignments)) throw stateInvalid(`${field}.assignments`, "must be an array");
  if (raw.assignments.length > ASSIGNMENT_HARD_LIMIT) {
    throw stateInvalid(`${field}.assignments`, `must contain at most ${ASSIGNMENT_HARD_LIMIT} assignments`);
  }
  // v1 文件保持旧契约：最多 50 条。v2 允许保住证据记录而超过 50 条，但可淘汰
  // （无证据/续接语义）的条目仍最多 50 条。
  if (version === 1 && raw.assignments.length > ASSIGNMENT_LIMIT) {
    throw stateInvalid(`${field}.assignments`, `must contain at most ${ASSIGNMENT_LIMIT} assignments`);
  }
  const assignments = raw.assignments.map((item, i) => normalizeAssignmentState(item, `${field}.assignments[${i}]`, { maxWorkers: raw.maxWorkers, version }));
  if (version >= 2) {
    const evictable = assignments.filter((assignment) => !isEvidenceProtectedAssignment(assignment)).length;
    if (evictable > ASSIGNMENT_LIMIT) {
      throw stateInvalid(`${field}.assignments`, `must contain at most ${ASSIGNMENT_LIMIT} evictable assignments`);
    }
  }
  const assignmentIds = new Set();
  let running = 0;
  for (let i = 0; i < assignments.length; i += 1) {
    const assignment = assignments[i];
    if (assignmentIds.has(assignment.id)) {
      throw stateInvalid(`${field}.assignments[${i}].id`, "duplicate assignment id");
    }
    assignmentIds.add(assignment.id);
    if (assignment.state === "running") running += 1;
  }
  if (running > 1) throw stateInvalid(`${field}.assignments`, "at most one assignment may be running");

  let violations;
  let model;
  if (version >= 2 && hasOwnField(raw, "model")) {
    const checked = normalizeExplicitModel(raw.model);
    if (!checked.ok) throw stateInvalid(`${field}.model`, checked.error || "must be provider/model");
    model = checked.value.text;
  }
  if (version >= 2 && hasOwnField(raw, "violations")) {
    if (!Array.isArray(raw.violations)) throw stateInvalid(`${field}.violations`, "must be an array");
    if (raw.violations.length > TEAM_VIOLATIONS_MAX_ITEMS) {
      throw stateInvalid(`${field}.violations`, `must contain at most ${TEAM_VIOLATIONS_MAX_ITEMS} entries`);
    }
    violations = raw.violations.map((item, i) => normalizeViolationState(item, `${field}.violations[${i}]`));
  }

  if (status === "active") {
    if (retiredAt !== null || retireReason !== null || firingRequestedAt !== null) {
      throw stateInvalid(field, "active team must not have retirement fields");
    }
  } else if (status === "draining") {
    if (retiredAt !== null) throw stateInvalid(`${field}.retiredAt`, "draining team must not have retiredAt");
    if (retireReason === null) throw stateInvalid(`${field}.retireReason`, "draining team must have retireReason");
    if (firingRequestedAt === null) {
      throw stateInvalid(`${field}.firingRequestedAt`, "draining team must have firingRequestedAt");
    }
  } else {
    if (retiredAt === null) throw stateInvalid(`${field}.retiredAt`, "retired team must have retiredAt");
    if (retireReason === null) throw stateInvalid(`${field}.retireReason`, "retired team must have retireReason");
    if (running > 0) throw stateInvalid(`${field}.assignments`, "retired team must not have a running assignment");
  }

  return {
    id,
    workspaceId,
    workspacePath,
    name,
    charter,
    status,
    maxWorkers: raw.maxWorkers,
    leader,
    sponsorSessionId,
    revision,
    createdAt,
    updatedAt,
    retiredAt,
    retireReason,
    firingRequestedAt,
    usage,
    assignments,
    ...(model ? { model } : {}),
    ...(violations ? { violations } : {}),
  };
}

/**
 * 持久团队名册。单进程内存态；持久化由调用方将 toJSON() 写入状态文件。
 * 所有变更同步完成，不持有 timer。
 */
export class PersistentTeamRegistry {
  constructor({
    teams = [],
    now = () => Date.now(),
    makeId = () => `team_${randomUUID()}`,
    sourceVersion = PERSISTENT_TEAMS_VERSION,
  } = {}) {
    if (typeof now !== "function") throw invalid("now", "must be a function");
    if (typeof makeId !== "function") throw invalid("makeId", "must be a function");
    if (!PERSISTENT_TEAMS_SUPPORTED_VERSIONS.includes(sourceVersion)) {
      throw stateInvalid("version", `unsupported persistent team state version ${String(sourceVersion)}`);
    }
    this._now = now;
    this._makeId = makeId;
    /** @type {Map<string, object>} */
    this._teams = new Map();
    if (!Array.isArray(teams)) throw stateInvalid("teams", "must be an array");
    const liveNames = new Set();
    for (let i = 0; i < teams.length; i += 1) {
      const team = normalizeTeamState(teams[i], i, { version: sourceVersion });
      if (this._teams.has(team.id)) {
        throw stateInvalid(`teams[${i}].id`, "duplicate team id");
      }
      if (team.status !== "retired") {
        const nameKey = `${team.workspaceId}\u0000${team.name.toLowerCase()}`;
        if (liveNames.has(nameKey)) {
          throw stateInvalid(`teams[${i}].name`, "duplicate active/draining team name in workspace");
        }
        liveNames.add(nameKey);
      }
      this._teams.set(team.id, team);
    }
  }

  /** 全量快照（深拷贝）；可直接 JSON.stringify 持久化。 */
  toJSON() {
    return {
      version: PERSISTENT_TEAMS_VERSION,
      teams: this.list(),
    };
  }

  /** 从持久状态恢复；形状非法或版本不支持时抛 team_state_invalid（fail-closed）。 */
  static fromJSON(raw, options = {}) {
    if (!isPlainObject(raw)) throw stateInvalid("state", "must be an object");
    assertStateKeys(raw, ["version", "teams"], "state");
    if (!PERSISTENT_TEAMS_SUPPORTED_VERSIONS.includes(raw.version)) {
      throw stateInvalid("version", `unsupported persistent team state version ${String(raw.version)}`);
    }
    if (!Array.isArray(raw.teams)) throw stateInvalid("teams", "must be an array");
    const init = { teams: raw.teams, sourceVersion: raw.version };
    if (isPlainObject(options)) {
      if (options.now !== undefined) init.now = options.now;
      if (options.makeId !== undefined) init.makeId = options.makeId;
    }
    return new PersistentTeamRegistry(init);
  }

  /** 全部团队深拷贝，按 hire 插入顺序。 */
  list() {
    return [...this._teams.values()].map(cloneTeam);
  }

  /** 单团队深拷贝；不存在返回 null。 */
  get(id) {
    const team = this._teams.get(id);
    return team ? cloneTeam(team) : null;
  }

  /**
   * 建队。同工作区内 active/draining 团队名称（trim 后忽略大小写）唯一；
   * retired 名称可复用。校验失败一律 422 team_invalid。
   * @returns {object} 团队深拷贝
   */
  hire({
    workspaceId,
    workspacePath = null,
    name,
    charter,
    maxWorkers,
  leaderSessionId,
  leaderName = null,
  sponsorSessionId = null,
  model = null,
  at,
} = {}) {
    const wsId = inputText("workspaceId", workspaceId);
    const wsPath = inputPath(workspacePath);
    const teamName = inputText("name", name, { max: 80 });
    const teamCharter = inputText("charter", charter, { max: 2000 });
    const limit = inputWorkerLimit(maxWorkers);
    const leaderId = inputText("leaderSessionId", leaderSessionId);
    const leaderDisplayName = optionalInputText("leaderName", leaderName, { max: 200 });
    const sponsor = optionalInputText("sponsorSessionId", sponsorSessionId, { max: 200 });
    const teamModel = optionalInputModel(model);
    const atIso = resolveAt(at, this._now);

    const nameKey = teamName.toLowerCase();
    const conflict = [...this._teams.values()].find((team) => team.workspaceId === wsId
      && team.name.toLowerCase() === nameKey
      && (team.status === "active" || team.status === "draining"));
    if (conflict) {
      throw new PersistentTeamError(
        "team_name_conflict",
        `workspace ${wsId} already has a live team named ${teamName}`,
        { workspaceId: wsId, name: teamName, teamId: conflict.id, status: conflict.status },
      );
    }

    let generated = this._makeId();
    if (typeof generated !== "string" || generated.trim().length === 0) {
      throw invalid("makeId", "must return a non-empty string");
    }
    generated = generated.trim();
    if (this._teams.has(generated)) {
      throw invalid("makeId", `returned duplicate team id ${generated}`, { teamId: generated });
    }

    const team = {
      id: generated,
      workspaceId: wsId,
      workspacePath: wsPath,
      name: teamName,
      charter: teamCharter,
      status: "active",
      maxWorkers: limit,
      leader: { sessionId: leaderId, name: leaderDisplayName },
      sponsorSessionId: sponsor,
      revision: 1,
      createdAt: atIso,
      updatedAt: atIso,
      retiredAt: null,
      retireReason: null,
      firingRequestedAt: null,
      usage: { input: 0, output: 0, cached: 0, known: true, updatedAt: null },
      assignments: [],
      ...(teamModel ? { model: teamModel } : {}),
    };
    this._teams.set(team.id, team);
    return cloneTeam(team);
  }

  /**
   * 调整 active 团队的 worker 上限。即使数值未变也递增 revision。
   * @returns {object} 团队深拷贝
   */
  resize({ teamId, maxWorkers, at } = {}) {
    const team = this._requireTeam(teamId);
    if (team.status !== "active") {
      throw new PersistentTeamError("team_not_active", `team ${teamId} is not active`, {
        teamId,
        status: team.status,
      });
    }
    const limit = inputWorkerLimit(maxWorkers);
    const atIso = resolveAt(at, this._now);
    team.maxWorkers = limit;
    team.updatedAt = atIso;
    team.revision += 1;
    return cloneTeam(team);
  }

  /**
   * 开始一项 assignment。仅 active 且没有 running assignment 时允许。
   * 超过 50 条时只淘汰最旧的无证据/续接历史；带 claim/attempt/lease/evidence/
   * verification 等字段的记录绝不在这里被淘汰。证据记录达到硬上限时拒绝新派
   * （team_history_full），由上层先归档，不静默删证。
   * @returns {{team: object, assignment: object}}
   */
  beginAssignment({ teamId, goal, doneWhen, boundary, model = null, taskId = null, at } = {}) {
    const team = this._requireTeam(teamId);
    if (team.status !== "active") {
      throw new PersistentTeamError("team_not_active", `team ${teamId} is not active`, {
        teamId,
        status: team.status,
      });
    }
    const goalText = inputText("goal", goal, { max: 8000 });
    const doneWhenText = inputText("doneWhen", doneWhen, { max: 8000 }); const assignmentTaskId = optionalInputText("taskId", taskId, { max: 200 });
    const running = team.assignments.find((assignment) => assignment.state === "running");
    if (running) {
      throw new PersistentTeamError("team_busy", `team ${teamId} already has a running assignment`, {
        teamId,
        assignmentId: running.id,
      });
    }
    let normalizedBoundary;
    if (boundary !== undefined && boundary !== null) {
      const checked = normalizeWorkBoundary(boundary, { allowWorkerLimit: true });
      if (!checked.ok) throw invalid("boundary", checked.error || "invalid boundary", { field: "boundary" });
      if (checked.value.workerLimit !== undefined && checked.value.workerLimit > team.maxWorkers) {
        throw invalid("boundary.workerLimit", `must be <= team.maxWorkers (${team.maxWorkers})`, { field: "boundary.workerLimit" });
      }
      if (Object.keys(checked.value).length > 0) normalizedBoundary = checked.value;
    }
    const atIso = resolveAt(at, this._now);
    const assignmentModel = optionalInputModel(model);
    const assignment = {
      id: `asg_${randomUUID()}`,
      state: "running",
      startedAt: atIso,
      endedAt: null,
      stopReason: null,
      summary: null,
      usage: { input: 0, output: 0, cached: 0, known: false },
      goal: goalText,
      doneWhen: doneWhenText, ...(assignmentTaskId ? { taskId: assignmentTaskId } : {}),
      ...(normalizedBoundary ? { boundary: normalizedBoundary } : {}),
      ...(assignmentModel ? { model: assignmentModel } : {}),
    };
    const retained = [...team.assignments, assignment];
    while (retained.length > ASSIGNMENT_LIMIT) {
      const oldestEvictable = retained.findIndex((item) => !isEvidenceProtectedAssignment(item));
      if (oldestEvictable === -1) break;
      retained.splice(oldestEvictable, 1);
    }
    if (retained.length > ASSIGNMENT_HARD_LIMIT) {
      throw new PersistentTeamError(
        "team_history_full",
        `team ${teamId} already retains ${team.assignments.length} evidence-bearing assignments (limit ${ASSIGNMENT_HARD_LIMIT}); archive evidence before assigning more`,
        { teamId, limit: ASSIGNMENT_HARD_LIMIT, retained: team.assignments.length },
      );
    }
    team.assignments = retained;
    team.updatedAt = atIso;
    team.revision += 1;
    return { team: cloneTeam(team), assignment: cloneJson(assignment) };
  }

  /**
   * 结束 assignment。同一终态重复调用幂等（不重复变更、不递增 revision）；
   * 不同终态抛 409。draining 团队在 assignment 终结时自动转 retired。
   * @returns {{team: object, assignment: object, retiredNow: boolean}}
   */
  finishAssignment({
    teamId,
    assignmentId,
    state,
    summary = null,
    stopReason = null,
    usage = null,
    closeout = undefined,
    at,
  } = {}) {
    const team = this._requireTeam(teamId);
    if (state !== "completed" && state !== "failed") {
      throw invalid("state", "must be completed or failed");
    }
    const summaryText = optionalInputText("summary", summary, { max: 1200 });
    const stopReasonText = optionalInputText("stopReason", stopReason, { max: Number.MAX_SAFE_INTEGER });
    let usageValue = null;
    if (usage !== null && usage !== undefined) {
      usageValue = normalizeUsageInput(usage, "usage", { requireKnown: false });
    }
    const closeoutValue = closeout === undefined || closeout === null
      ? undefined
      : stateJsonObject("closeout", closeout, { maxBytes: 32 * 1024 });
    const atIso = resolveAt(at, this._now);

    const assignment = team.assignments.find((item) => item.id === assignmentId);
    if (!assignment) {
      throw new PersistentTeamError(
        "team_assignment_not_found",
        `team ${teamId} has no assignment ${String(assignmentId)}`,
        { teamId, assignmentId },
      );
    }
    if (assignment.state !== "running") {
      if (assignment.state !== state) {
        throw new PersistentTeamError(
          "team_assignment_finished",
          `assignment ${assignmentId} already finished as ${assignment.state}`,
          { teamId, assignmentId, state: assignment.state, requestedState: state },
        );
      }
      return { team: cloneTeam(team), assignment: cloneJson(assignment), retiredNow: false };
    }
    if (team.status === "retired") {
      throw new PersistentTeamError("team_not_active", `team ${teamId} is retired`, {
        teamId,
        status: team.status,
      });
    }

    assignment.state = state;
    assignment.endedAt = atIso;
    assignment.summary = summaryText;
    assignment.stopReason = stopReasonText;
    if (usageValue !== null) assignment.usage = usageValue;
    if (closeoutValue !== undefined) assignment.closeout = closeoutValue;
    team.updatedAt = atIso;
    team.revision += 1;

    let retiredNow = false;
    if (team.status === "draining") {
      team.status = "retired";
      team.retiredAt = atIso;
      team.updatedAt = atIso;
      team.revision += 1;
      retiredNow = true;
    }
    return { team: cloneTeam(team), assignment: cloneJson(assignment), retiredNow };
  }

  /**
   * 写入交办的持久收口/回执投影。默认只允许 running 时记录“已报待收口/等待原因”；
   * 回执投递需要更新终态 assignment 的 closeout.receipt 时显式传 allowTerminal=true。
   * 不改变 assignment.state，不把等待写成 completed，也不递增其他语义状态。
   * @returns {{team: object, assignment: object}}
   */
  setAssignmentCloseout({
    teamId,
    assignmentId,
    closeout,
    allowTerminal = false,
    at,
  } = {}) {
    const team = this._requireTeam(teamId);
    const assignment = team.assignments.find((item) => item.id === assignmentId);
    if (!assignment) {
      throw new PersistentTeamError(
        "team_assignment_not_found",
        `team ${teamId} has no assignment ${String(assignmentId)}`,
        { teamId, assignmentId },
      );
    }
    if (assignment.state !== "running" && allowTerminal !== true) {
      throw new PersistentTeamError(
        "team_assignment_finished",
        `assignment ${assignmentId} already finished as ${assignment.state}`,
        { teamId, assignmentId, state: assignment.state },
      );
    }
    const value = stateJsonObject("closeout", closeout, { maxBytes: 32 * 1024 });
    const atIso = resolveAt(at, this._now);
    assignment.closeout = value;
    team.updatedAt = atIso;
    team.revision += 1;
    return { team: cloneTeam(team), assignment: cloneJson(assignment) };
  }

  /**
   * 累加团队用量。known 只会从 true 降为 false（prior known && incoming known）。
   * @returns {object} 团队深拷贝
   */
  recordUsage({ teamId, usage, at } = {}) {
    const team = this._requireTeam(teamId);
    const incoming = normalizeUsageInput(usage, "usage", { requireKnown: true });
    const atIso = resolveAt(at, this._now);
    const input = team.usage.input + incoming.input;
    const output = team.usage.output + incoming.output;
    const cached = team.usage.cached + incoming.cached;
    if (!Number.isSafeInteger(input) || !Number.isSafeInteger(output) || !Number.isSafeInteger(cached)) {
      throw invalid("usage", "accumulated token counts exceed Number.MAX_SAFE_INTEGER");
    }
    team.usage = {
      input,
      output,
      cached,
      known: team.usage.known === true && incoming.known === true,
      updatedAt: atIso,
    };
    team.updatedAt = atIso;
    team.revision += 1;
    return cloneTeam(team);
  }

  /**
   * 持久记录安全字段的治理违规历史；按 code/subagentId/tool/callId 去重。
   * 不保存 message 或原始参数/正文。无新增时不递增 revision。
   * 上限 200，超出时丢弃最旧审计记录而非拒绝写入（保留最新 200 条）。
   * @returns {object} 团队深拷贝
   */
  recordViolations({ teamId, violations, at } = {}) {
    const team = this._requireTeam(teamId);
    if (!Array.isArray(violations)) throw invalid("violations", "must be an array");
    const atIso = resolveAt(at, this._now);
    const existing = Array.isArray(team.violations) ? team.violations : [];
    const seen = new Set(existing.map((item) => violationDedupeKey(item)));
    const added = [];
    for (let i = 0; i < violations.length; i += 1) {
      const row = normalizeViolationInput(`violations[${i}]`, violations[i], this._now, atIso);
      const key = violationDedupeKey(row);
      if (seen.has(key)) continue;
      seen.add(key);
      added.push(row);
    }
    if (added.length === 0 && existing.length <= TEAM_VIOLATIONS_MAX_ITEMS) return cloneTeam(team);
    const merged = [...existing, ...added];
    team.violations = merged.length > TEAM_VIOLATIONS_MAX_ITEMS
      ? merged.slice(-TEAM_VIOLATIONS_MAX_ITEMS)
      : merged;
    team.updatedAt = atIso;
    team.revision += 1;
    return cloneTeam(team);
  }

  /**
   * 申请停止团队。有 running assignment 时转 draining，等其终结自动转 retired；
   * 否则立即 retired。retired 上重复调用幂等，不递增 revision。
   * @returns {{team: object, retiredNow: boolean, alreadyRetired?: true}}
   */
  fire({ teamId, reason, at } = {}) {
    const team = this._requireTeam(teamId);
    const reasonText = inputText("reason", reason, { max: 300 });
    const atIso = resolveAt(at, this._now);

    if (team.status === "retired") {
      return { team: cloneTeam(team), retiredNow: true, alreadyRetired: true };
    }

    const running = team.assignments.some((assignment) => assignment.state === "running");
    if (running) {
      team.status = "draining";
      if (team.firingRequestedAt === null) team.firingRequestedAt = atIso;
      team.retireReason = reasonText;
      team.updatedAt = atIso;
      team.revision += 1;
      return { team: cloneTeam(team), retiredNow: false };
    }

    team.status = "retired";
    team.retiredAt = atIso;
    team.retireReason = reasonText;
    team.updatedAt = atIso;
    team.revision += 1;
    return { team: cloneTeam(team), retiredNow: true };
  }

  _requireTeam(teamId) {
    const team = this._teams.get(teamId);
    if (!team) {
      throw new PersistentTeamError("team_not_found", `persistent team not found: ${String(teamId)}`, { teamId });
    }
    return team;
  }
}
