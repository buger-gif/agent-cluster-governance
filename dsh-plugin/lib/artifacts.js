/**
 * artifacts.js — ResultEnvelope 校验、artifact 路径安全与内容 hash 复核（spec 0003 §5.3/§5.5、P0-4）。
 *
 * 职责边界：
 * - 只做纯函数：校验、归一、投影、hash 计算。文件读取/哈希由调用方以回调注入
 *   （`checkArtifactPath({ realpath, lstat })`），模块本身不落盘、不读文件、不读全局。
 * - 不 import engine/server/runner/panel；只 import `node:path`（宿主路径包含判断）
 *   与 `./ledger.js` 的 canonicalJson/sha256（全仓统一 hash 口径）。
 *
 * 关键设计：
 * 1. **两种路径口径刻意分开**：artifact 里的 `path` 是与平台无关的 POSIX 相对路径
 *    （'/' 分隔），因此路径清洗不用 `node:path`（Windows 上 `path.normalize` 会改写 '/'）；
 *    workspace 根、realpath、writeScope 落在宿主文件系统上，才用 `node:path` 做包含判断。
 * 2. **fail-closed**：缺字段、类型错、绝对路径、`..`、反斜杠、空段、控制字符、
 *    未注册 workspace、越界 writeScope、hash 不符、过期内容一律拒绝；未知字段保留在
 *    归一 envelope 顶层的目的是可审计，但它们**不能**替代任何必填校验。
 * 3. **不重复定义他人的 hash 公式**：executionRevision/constraintRevision 的格式属于
 *    revisions.js（A3），本模块只做「非空 + 前缀式 revision 形状」的轻校验与 expected 比对，
 *    避免两处实现分叉。artifact 的 content hash 是裸 sha256 hex（与 ledger 一致）。
 * 4. **artifactId 缺省可复现**：`af_<sha256(workspaceId,path,hash,bytes) 前 12 hex>`，
 *    同一产物重复归一得到同一 id（纯函数不允许随机数）。
 */

import { isAbsolute, relative, resolve } from "node:path";
import { canonicalJson, sha256 } from "./ledger.js";

/** envelope 契约版本；与 fake-runner/fixture 的 schemaVersion 一致。 */
export const RESULT_ENVELOPE_VERSION = 1;

/** 节点结果状态（§5.3；与 contracts.js 的 NODE_STATUSES 不同，后者是调度态）。 */
export const ENVELOPE_STATUSES = Object.freeze(["completed", "failed", "blocked", "awaiting-human"]);

/** 产物新鲜度状态（§5.5；contentExpired 表示证据内容按策略过期，不能再声称完整重放）。 */
export const ARTIFACT_STATUSES = Object.freeze(["available", "changed", "missing", "contentExpired"]);

/** 小写裸 sha256 hex：录制值只接受规范形式，避免“大小写不同即同一产物”的歧义。 */
const HASH_HEX = /^[0-9a-f]{64}$/;
const STATUS_SET = new Set(ENVELOPE_STATUSES);

/** id 段：字母数字开头，允许 `_ . -`；用于 campaignId/nodeId/attemptId/workspaceId/artifactId。 */
const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/;
/** revision：`前缀_载荷`（pr_/er_/cr_…），只校验形状，不绑定具体 hash 公式。 */
const REVISION_PATTERN = /^[a-z][a-z0-9]{1,9}_[A-Za-z0-9._-]{1,128}$/;
/** ISO-8601：必须带时区（Z 或 ±hh:mm），不带时区的时间无法跨机器审计。 */
const ISO_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;
const CONTROL_PATTERN = /[\u0000-\u001F\u007F]/;

const MAX_PATH_LENGTH = 1024;
const MAX_SUMMARY_LENGTH = 8000;
const MAX_TOKEN_LENGTH = 256;

/** envelope / artifact 契约错误：统一 422（请求语义不可接受），绝不 500。 */
export class ArtifactError extends Error {
  /**
   * @param {string} code 稳定错误码（测试与 REST 映射依赖它）
   * @param {string} message 人读说明
   * @param {unknown[]} [details] 细项（validateEnvelope 会把全部错误挂在这里）
   * @param {string|null} [field] 出问题的字段路径，如 `artifacts[0].path`
   */
  constructor(code, message, details, field = null) {
    super(message || code || "artifact error");
    this.name = "ArtifactError";
    this.code = typeof code === "string" && code ? code : "invalid_artifact";
    this.status = 422;
    this.details = Array.isArray(details) ? details : [];
    this.field = typeof field === "string" && field ? field : null;
  }
}

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function invalid(code, message, field = null) {
  throw new ArtifactError(code, message, undefined, field);
}

/** 裸 sha256 hex（小写 64 位）。供 B 层在落盘/复核前复用同一判定。 */
export function isSha256Hex(value) {
  return typeof value === "string" && HASH_HEX.test(value);
}

// ---------------------------------------------------------------------------
// 路径清洗：artifact 路径是平台无关的 POSIX 相对路径
// ---------------------------------------------------------------------------

/**
 * 把 artifact 路径归一为 POSIX 相对路径；任何逃逸/歧义一律抛 ArtifactError。
 *
 * 接受：`docs/a.md`、`./docs/a.md`（去掉 `.` 段）。
 * 拒绝：绝对路径、盘符、`~`、反斜杠、空段（`a//b`、`/a`、`a/`）、`..` 段、
 *       控制字符、超长路径。不做「先 normalize 再判断」——先判断再拼，
 *       避免 `a/../../b` 被 normalize 成 `../b` 后才被发现（判断顺序即安全边界）。
 *
 * @param {unknown} raw
 * @param {string} [field] 报错用字段名
 * @returns {string} 归一后的 `a/b/c` 形式
 */
export function normalizeArtifactPath(raw, field = "path") {
  if (typeof raw !== "string") invalid("path_invalid", `${field} 必须是字符串`, field);
  if (raw.length === 0) invalid("path_empty", `${field} 不能为空`, field);
  if (raw.trim().length === 0) invalid("path_empty", `${field} 不能只包含空白`, field);
  if (raw.length > MAX_PATH_LENGTH) invalid("path_too_long", `${field} 超出 ${MAX_PATH_LENGTH} 字符`, field);
  if (CONTROL_PATTERN.test(raw)) invalid("path_control", `${field} 不能包含控制字符`, field);
  if (raw.includes("\\")) invalid("path_backslash", `${field} 必须是 / 分隔的相对路径，不允许反斜杠`, field);
  if (raw.startsWith("//")) invalid("path_absolute", `${field} 不能是绝对路径（UNC）`, field);
  if (raw.startsWith("/")) invalid("path_absolute", `${field} 不能是绝对路径`, field);
  if (/^[A-Za-z]:/.test(raw)) invalid("path_absolute", `${field} 不能是盘符路径`, field);
  if (raw.startsWith("~")) invalid("path_tilde", `${field} 不能以 ~ 开头（不允许家目录展开）`, field);

  const segments = [];
  for (const segment of raw.split("/")) {
    if (segment.trim() === "") invalid("path_empty_segment", `${field} 不能包含空段：${raw}`, field);
    if (segment === ".") continue;
    if (segment === "..") invalid("path_escape", `${field} 不能包含 .. 段（越界）：${raw}`, field);
    segments.push(segment);
  }
  if (segments.length === 0) invalid("path_empty", `${field} 在归一后为空`, field);
  return segments.join("/");
}

// ---------------------------------------------------------------------------
// workspace 注册表：三种历史形状都要能读，避免调用方为了本模块改数据
// ---------------------------------------------------------------------------

/**
 * 归一 workspace 注册表 → Map<workspaceId, {workspaceId, root}>。
 *
 * 接受：
 * - `["ws-main"]`（只声明注册，无根）
 * - `[{ workspaceId: "ws-main", root: "/abs/path" }]`（也兼容 `id`/`path`）
 * - `{ "ws-main": "/abs/path" }` 或 `{ "ws-main": { root: "/abs/path" } }`
 *
 * 非法条目抛 `invalid_workspaces`；root 是否为绝对路径在 checkArtifactPath 里另行要求
 * （normalizeArtifact 只需要“已注册”这一事实）。
 */
function workspaceMap(workspaces) {
  const map = new Map();
  if (workspaces === undefined || workspaces === null) return map;
  const add = (id, holder) => {
    if (typeof id !== "string" || !ID_PATTERN.test(id)) {
      invalid("invalid_workspaces", `workspace 注册表包含非法 workspaceId：${JSON.stringify(id)}`, "workspaces");
    }
    let root = null;
    if (typeof holder === "string") root = holder;
    else if (isPlainObject(holder)) {
      const candidate = holder.root ?? holder.path ?? holder.dir;
      root = typeof candidate === "string" ? candidate : null;
    }
    map.set(id, { workspaceId: id, root });
  };

  if (Array.isArray(workspaces)) {
    for (const entry of workspaces) {
      if (typeof entry === "string") add(entry, null);
      else if (isPlainObject(entry)) add(entry.workspaceId ?? entry.id, entry);
      else invalid("invalid_workspaces", "workspace 注册表数组元素必须是字符串或对象", "workspaces");
    }
    return map;
  }
  if (isPlainObject(workspaces)) {
    for (const [id, holder] of Object.entries(workspaces)) add(id, holder);
    return map;
  }
  invalid("invalid_workspaces", "workspaces 必须是数组或对象映射", "workspaces");
  return map;
}

// ---------------------------------------------------------------------------
// 字段级校验小工具
// ---------------------------------------------------------------------------

function identifierValue(value, field, code = "invalid_identifier") {
  if (typeof value !== "string" || !ID_PATTERN.test(value)) {
    invalid(code, `${field} 必须是 1-128 位字母数字/_.- 且以字母数字开头`, field);
  }
  return value;
}

/** revision id：只校验形状（A3 拥有 hash 公式），允许 pr_/er_/cr_ 等前缀。 */
function revisionValue(value, field) {
  if (typeof value !== "string" || !REVISION_PATTERN.test(value)) {
    invalid("invalid_revision", `${field} 必须是 <前缀>_<载荷> 形式的 revision id`, field);
  }
  return value;
}

/** 非空 token：约束 id、operationId、deliveryId、evidenceId 等由其他模块定义格式的值。 */
function tokenValue(value, field, max = MAX_TOKEN_LENGTH) {
  if (typeof value !== "string" || value.length === 0) invalid("invalid_value", `${field} 必须是非空字符串`, field);
  if (value.length > max) invalid("invalid_value", `${field} 超出 ${max} 字符`, field);
  if (CONTROL_PATTERN.test(value)) invalid("invalid_value", `${field} 不能包含控制字符`, field);
  return value;
}

function sha256Value(value, field) {
  if (!isSha256Hex(value)) invalid("invalid_hash", `${field} 必须是 64 位小写 sha256 hex`, field);
  return value;
}

function byteValue(value, field) {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    invalid("invalid_bytes", `${field} 必须是非负安全整数`, field);
  }
  return value;
}

function booleanValue(value, field) {
  if (typeof value !== "boolean") invalid("invalid_boolean", `${field} 必须是布尔值`, field);
  return value;
}

function tokenArray(value, field) {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) invalid("invalid_array", `${field} 必须是数组`, field);
  return value.map((entry, index) => tokenValue(entry, `${field}[${index}]`));
}

function timestampValue(value, field) {
  if (typeof value !== "string" || !ISO_PATTERN.test(value)) {
    invalid("invalid_timestamp", `${field} 必须是带时区的 ISO-8601 时间戳`, field);
  }
  const ms = Date.parse(value);
  if (!Number.isFinite(ms)) invalid("invalid_timestamp", `${field} 不是可解析的时间戳`, field);
  return { value, ms };
}

// ---------------------------------------------------------------------------
// ResultEnvelope
// ---------------------------------------------------------------------------

function normalizeTextBlob(value) {
  if (value === undefined || value === null) return null;
  if (!isPlainObject(value)) invalid("invalid_text_blob", "textBlob 必须是对象或 null", "textBlob");
  // 只保留 hash/bytes：原始内容（哪怕误传 content/text）不得进入 envelope 或 digest。
  return {
    hash: sha256Value(value.hash, "textBlob.hash"),
    bytes: byteValue(value.bytes, "textBlob.bytes"),
  };
}

function normalizeAddenda(value) {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) invalid("invalid_addenda", "addenda 必须是数组", "addenda");
  return value.map((raw, index) => {
    const field = `addenda[${index}]`;
    if (!isPlainObject(raw)) invalid("invalid_addenda", `${field} 必须是对象`, field);
    return {
      constraintRevision: revisionValue(raw.constraintRevision, `${field}.constraintRevision`),
      operationIds: tokenArray(raw.operationIds, `${field}.operationIds`),
      deliveryId: tokenValue(raw.deliveryId, `${field}.deliveryId`),
      acknowledged: booleanValue(raw.acknowledged, `${field}.acknowledged`),
    };
  });
}

function normalizeConstraintChecks(value) {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) invalid("invalid_constraint_checks", "constraintChecks 必须是数组", "constraintChecks");
  return value.map((raw, index) => {
    const field = `constraintChecks[${index}]`;
    if (!isPlainObject(raw)) invalid("invalid_constraint_checks", `${field} 必须是对象`, field);
    return {
      constraintId: tokenValue(raw.constraintId, `${field}.constraintId`),
      ok: booleanValue(raw.ok, `${field}.ok`),
      evidenceIds: tokenArray(raw.evidenceIds, `${field}.evidenceIds`),
    };
  });
}

function normalizeActualModel(value) {
  if (value === undefined || value === null) return null;
  if (!isPlainObject(value)) invalid("invalid_actual_model", "actualModel 必须是对象或 null", "actualModel");
  return {
    provider: tokenValue(value.provider, "actualModel.provider"),
    model: tokenValue(value.model, "actualModel.model"),
    // family 允许 null：宿主未必上报模型家族，P0-4 由 verify 另行判断独立族是否满足。
    family: value.family === undefined || value.family === null ? null : tokenValue(value.family, "actualModel.family"),
  };
}

/** artifacts 校验错误自解释（W66）：规则不变，只在每条 artifacts 错误后追加契约提示。 */
const ARTIFACT_CONTRACT_HINT = "artifacts 可省略或 []；若填写，每项必须为 {artifactId,workspaceId,path,hash,bytes}（真实产物元数据对象：artifactId/workspaceId 为标识符，path 为规范化相对路径，hash 为 64 位小写 sha256 hex，bytes 为非负整数；不要自造 {type,ref,note}）";

function normalizeEnvelopeArtifacts(value) {
  try {
    if (value === undefined || value === null) return [];
    if (!Array.isArray(value)) invalid("invalid_artifacts", "artifacts 必须是数组", "artifacts");
    return value.map((raw, index) => {
      const field = `artifacts[${index}]`;
      if (!isPlainObject(raw)) invalid("invalid_artifacts", `${field} 必须是对象`, field);
      return {
        artifactId: identifierValue(raw.artifactId, `${field}.artifactId`),
        workspaceId: identifierValue(raw.workspaceId, `${field}.workspaceId`, "invalid_workspace_id"),
        path: normalizeArtifactPath(raw.path, `${field}.path`),
        hash: sha256Value(raw.hash, `${field}.hash`),
        bytes: byteValue(raw.bytes, `${field}.bytes`),
      };
    });
  } catch (error) {
    // 保留原 code/field 与原字段短语（如 `artifacts[0].artifactId 必须是 ...`），只增强 message。
    if (error instanceof ArtifactError) {
      throw new ArtifactError(error.code, `${error.message}；${ARTIFACT_CONTRACT_HINT}`, error.details, error.field);
    }
    throw error;
  }
}

/**
 * 收集 envelope 的全部错误（不抛），供 normalize 抛首错、validate 返回全量。
 * 每个错误是 `{ code, field, message }`。
 */
function collectEnvelope(input, expected) {
  if (!isPlainObject(input)) {
    return {
      envelope: null,
      errors: [{ code: "invalid_envelope", field: null, message: "ResultEnvelope 必须是普通对象" }],
    };
  }
  const expectedInput = expected === undefined || expected === null ? {} : expected;
  if (!isPlainObject(expectedInput)) {
    return {
      envelope: null,
      errors: [{ code: "invalid_expected", field: null, message: "expected 必须是普通对象" }],
    };
  }

  const errors = [];
  /** 跑一段校验；ArtifactError 转成错误项并返回 fallback，其他异常照常抛出。 */
  const attempt = (fn, fallback) => {
    try {
      return fn();
    } catch (error) {
      if (error instanceof ArtifactError) {
        errors.push({ code: error.code, field: error.field, message: error.message });
        return fallback;
      }
      throw error;
    }
  };

  const schemaVersion = attempt(() => {
    if (!Object.prototype.hasOwnProperty.call(input, "schemaVersion")) {
      invalid("schema_version_missing", "ResultEnvelope 缺 schemaVersion", "schemaVersion");
    }
    if (input.schemaVersion !== RESULT_ENVELOPE_VERSION) {
      invalid(
        "schema_version_unsupported",
        `schemaVersion 必须为 ${RESULT_ENVELOPE_VERSION}，实际 ${JSON.stringify(input.schemaVersion)}`,
        "schemaVersion",
      );
    }
    return RESULT_ENVELOPE_VERSION;
  }, RESULT_ENVELOPE_VERSION);

  /** 身份字段：先自证合法，再与 expected 比对（expected 缺省/为 null 表示不比对该项）。 */
  const identityValue = (key) => attempt(() => {
    const value = input[key];
    if (value === undefined || value === null || value === "") {
      invalid("identity_missing", `${key} 不能为空`, key);
    }
    identifierValue(value, key, "identity_invalid");
    const wanted = expectedInput[key];
    if (wanted !== undefined && wanted !== null) {
      if (typeof wanted !== "string" || wanted.length === 0) {
        invalid("invalid_expected", `expected.${key} 必须是非空字符串`, "expected");
      }
      if (value !== wanted) {
        invalid("identity_mismatch", `${key} 与 expected 不一致：期望 ${wanted}，实际 ${value}`, key);
      }
    }
    return value;
  }, null);

  const campaignId = identityValue("campaignId");
  const nodeId = identityValue("nodeId");
  const attemptId = identityValue("attemptId");
  const executionRevision = attempt(() => {
    const value = input.executionRevision;
    if (value === undefined || value === null || value === "") {
      invalid("identity_missing", "executionRevision 不能为空", "executionRevision");
    }
    revisionValue(value, "executionRevision");
    const wanted = expectedInput.executionRevision;
    if (wanted !== undefined && wanted !== null) {
      revisionValue(wanted, "expected.executionRevision");
      if (value !== wanted) {
        invalid(
          "identity_mismatch",
          `executionRevision 与 expected 不一致：期望 ${wanted}，实际 ${value}`,
          "executionRevision",
        );
      }
    }
    return value;
  }, null);

  const constraintRevision = attempt(() => {
    if (input.constraintRevision === undefined || input.constraintRevision === null) return null;
    return revisionValue(input.constraintRevision, "constraintRevision");
  }, null);

  const status = attempt(() => {
    if (!STATUS_SET.has(input.status)) {
      invalid(
        "invalid_status",
        `status 必须是 ${ENVELOPE_STATUSES.join("|")} 之一，实际 ${JSON.stringify(input.status)}`,
        "status",
      );
    }
    return input.status;
  }, null);

  const summary = attempt(() => {
    if (typeof input.summary !== "string") invalid("invalid_summary", "summary 必须是字符串", "summary");
    if (input.summary.length > MAX_SUMMARY_LENGTH) {
      invalid("invalid_summary", `summary 超出 ${MAX_SUMMARY_LENGTH} 字符`, "summary");
    }
    return input.summary;
  }, "");

  const sessionId = attempt(() => {
    if (input.sessionId === undefined || input.sessionId === null) return null;
    return tokenValue(input.sessionId, "sessionId");
  }, null);

  const textBlob = attempt(() => normalizeTextBlob(input.textBlob), null);
  const artifacts = attempt(() => normalizeEnvelopeArtifacts(input.artifacts), []);
  const constraintChecks = attempt(() => normalizeConstraintChecks(input.constraintChecks), []);
  const addenda = attempt(() => normalizeAddenda(input.addenda), []);
  const actualModel = attempt(() => normalizeActualModel(input.actualModel), null);

  const times = attempt(() => {
    const started = timestampValue(input.startedAt, "startedAt");
    const ended = timestampValue(input.endedAt, "endedAt");
    if (ended.ms < started.ms) {
      invalid("invalid_timestamp_order", "endedAt 不能早于 startedAt", "endedAt");
    }
    return { startedAt: started.value, endedAt: ended.value };
  }, { startedAt: null, endedAt: null });

  // 未知字段保留（审计需要），但显式校验过的字段永远覆盖同名未知值；
  // digest 是派生字段，丢弃调用方传入值，避免旧 digest 被透传后自我改写。
  const { digest: _discardedDigest, ...rest } = input;
  const envelope = {
    ...rest,
    schemaVersion,
    campaignId,
    nodeId,
    attemptId,
    executionRevision,
    constraintRevision,
    addenda,
    actualModel,
    sessionId,
    status,
    summary,
    textBlob,
    artifacts,
    constraintChecks,
    startedAt: times.startedAt,
    endedAt: times.endedAt,
  };

  return { envelope, errors };
}

/**
 * 校验并归一 ResultEnvelope。
 *
 * @param {object} input 生产者的原始 envelope（可含未知字段，会被保留）
 * @param {{campaignId?: string, nodeId?: string, attemptId?: string, executionRevision?: string}} [expected]
 *        attempt 启动时的基线；传入的每一项必须与 envelope 完全一致（防串 attempt/串节点）。
 * @returns {object} 归一 envelope（固定字段 + 未知字段）
 * @throws {ArtifactError} 首错；`details` 携带全部错误项
 */
export function normalizeEnvelope(input, expected) {
  const { envelope, errors } = collectEnvelope(input, expected);
  if (errors.length > 0) {
    const first = errors[0];
    throw new ArtifactError(first.code, first.message, errors, first.field);
  }
  return envelope;
}

/**
 * 不抛版本：返回 `{ok, errors, envelope}`。REST/verify 需要一次展示全部问题时用它。
 */
export function validateEnvelope(input, expected) {
  const { envelope, errors } = collectEnvelope(input, expected);
  return {
    ok: errors.length === 0,
    errors,
    envelope: errors.length === 0 ? envelope : null,
  };
}

/**
 * envelope 内容摘要：sha256(canonicalJson(归一 envelope))，裸 hex。
 * 同一 envelope（键顺序不同）得到同一 digest；未知字段也进入 digest（不可被静默篡改）。
 */
export function envelopeDigest(envelope, expected) {
  return sha256(canonicalJson(normalizeEnvelope(envelope, expected)));
}

/**
 * 对外/入账投影：只含稳定字段，**不含原始结果文本**（只保留 textBlob 的 hash/bytes）。
 * 未知字段（如 runner 附带的 `text`/`raw`/`content`）一律丢弃；`digest` 用于审计比对。
 */
export function publicEnvelope(envelope, expected) {
  const normalized = normalizeEnvelope(envelope, expected);
  return {
    schemaVersion: normalized.schemaVersion,
    campaignId: normalized.campaignId,
    nodeId: normalized.nodeId,
    attemptId: normalized.attemptId,
    executionRevision: normalized.executionRevision,
    constraintRevision: normalized.constraintRevision,
    status: normalized.status,
    summary: normalized.summary,
    textBlob: normalized.textBlob === null
      ? null
      : { hash: normalized.textBlob.hash, bytes: normalized.textBlob.bytes },
    artifacts: normalized.artifacts.map((artifact) => ({
      artifactId: artifact.artifactId,
      workspaceId: artifact.workspaceId,
      path: artifact.path,
      hash: artifact.hash,
      bytes: artifact.bytes,
    })),
    constraintChecks: normalized.constraintChecks.map((check) => ({
      constraintId: check.constraintId,
      ok: check.ok,
      evidenceIds: [...check.evidenceIds],
    })),
    addenda: normalized.addenda.map((addendum) => ({
      constraintRevision: addendum.constraintRevision,
      operationIds: [...addendum.operationIds],
      deliveryId: addendum.deliveryId,
      acknowledged: addendum.acknowledged,
    })),
    actualModel: normalized.actualModel === null
      ? null
      : {
        provider: normalized.actualModel.provider,
        model: normalized.actualModel.model,
        family: normalized.actualModel.family,
      },
    sessionId: normalized.sessionId,
    startedAt: normalized.startedAt,
    endedAt: normalized.endedAt,
    digest: envelopeDigest(normalized),
  };
}

// ---------------------------------------------------------------------------
// artifact manifest
// ---------------------------------------------------------------------------

/**
 * 归一单条 artifact manifest 并以注册表校验 workspaceId 已注册。
 *
 * @param {object} input {artifactId?, workspaceId, path, hash, bytes}
 * @param {{workspaces?: unknown}} [options] workspace 注册表（缺省=未注册任何 workspace，fail-closed）
 * @returns {{artifactId: string, workspaceId: string, path: string, hash: string, bytes: number}}
 */
export function normalizeArtifact(input, { workspaces } = {}) {
  if (!isPlainObject(input)) invalid("invalid_artifact", "artifact 必须是普通对象");
  const workspaceId = identifierValue(input.workspaceId, "workspaceId", "invalid_workspace_id");
  const registry = workspaceMap(workspaces);
  if (!registry.has(workspaceId)) {
    invalid("workspace_unregistered", `workspaceId 未注册：${workspaceId}`, "workspaceId");
  }
  const artifactPath = normalizeArtifactPath(input.path);
  const hash = sha256Value(input.hash, "hash");
  const bytes = byteValue(input.bytes, "bytes");
  const artifactId = input.artifactId === undefined || input.artifactId === null
    ? `af_${sha256(canonicalJson({ workspaceId, path: artifactPath, hash, bytes })).slice(0, 12)}`
    : identifierValue(input.artifactId, "artifactId", "invalid_artifact_id");
  return { artifactId, workspaceId, path: artifactPath, hash, bytes };
}

// ---------------------------------------------------------------------------
// 路径安全检查（lexical → 根内 → symlink → writeScope → realpath）
// ---------------------------------------------------------------------------

function scopeReference(scope) {
  if (typeof scope === "string") return scope;
  if (isPlainObject(scope)) {
    for (const key of ["path", "ref", "scope", "writeScope", "pattern"]) {
      if (typeof scope[key] === "string") return scope[key];
    }
  }
  return null;
}

/**
 * 归一 writeScope 条目：目录前缀可写 `docs/` 或 `docs/**`；不支持通配符。
 * 含 `*`/`?` 的 scope 视为非字面量（无法安全判定），归一为 null → 不授予任何写权限。
 */
function normalizeScope(scope) {
  const reference = scopeReference(scope);
  if (reference === null) return null;
  let text = reference.trim();
  if (text.length === 0) return null;
  if (text.endsWith("/**")) text = `${text.slice(0, -3)}/`;
  const directory = text.endsWith("/");
  if (directory) text = text.replace(/\/+$/, "");
  if (text.length === 0) return null;
  if (/[*?]/.test(text)) return null;
  try {
    const normalized = normalizeArtifactPath(text, "writeScope");
    return directory ? `${normalized}/` : normalized;
  } catch {
    return null;
  }
}

function scopeMatches(scope, normalizedPath) {
  const core = scope.endsWith("/") ? scope.slice(0, -1) : scope;
  return normalizedPath === core || normalizedPath.startsWith(`${core}/`);
}

function insideWorkspace(root, target) {
  const rel = relative(resolve(root), resolve(target));
  if (rel === "" || isAbsolute(rel)) return false;
  return !rel.startsWith("..");
}

function safeCall(fn, value) {
  try {
    return fn(value);
  } catch {
    return null;
  }
}

/**
 * artifact 路径安全检查（纯函数；文件系统事实由实参回调提供）。
 *
 * 顺序即安全边界：
 * 1. lexical 清洗（拒绝 `..`/绝对/反斜杠/空段/控制字符）；
 * 2. workspaceId 已注册且注册表带绝对 root；
 * 3. 拼出的宿主绝对路径仍在 root 内；
 * 4. lstat 发现符号链接 → 默认拒绝；`allowSymlink:true` 时必须再用 realpath 证明仍在根内；
 * 5. writeScopes（若提供）必须命中某个 scope；显式空数组表示“不给任何写权限”；
 * 6. realpath（若提供）解析结果仍须在（realpath 后的）根内——防中间目录符号链接逃逸。
 *
 * 返回 `{ok, normalized, reason}`；任何失败都返回 ok:false，不抛异常（除非法参数
 * 触发内部 bug）。`realpath` 对不存在的文件返回 null 时不视为逃逸（freshness 由
 * verifyArtifactHash 判定为 missing）。
 *
 * @param {object} input
 * @param {string} input.workspaceId
 * @param {string} input.path POSIX 相对路径
 * @param {unknown} [input.workspaces] 注册表（见 workspaceMap）
 * @param {unknown} [input.writeScopes] 节点 writeScope 列表（字符串或含 path/ref 的对象）
 * @param {(abs: string) => (string|null)} [input.realpath] 宿主 realpath 回调；不存在返回 null
 * @param {(abs: string) => ({isSymbolicLink: boolean|(() => boolean)}|null)} [input.lstat] 宿主 lstat 回调
 * @param {boolean} [input.allowSymlink=false]
 * @returns {{ok: boolean, normalized: string|null, reason: string|null, message?: string,
 *            absolute?: string, workspaceId?: string, matchedScope?: string|null, realpath?: string|null}}
 */
export function checkArtifactPath(input = {}) {
  if (!isPlainObject(input)) {
    return { ok: false, normalized: null, reason: "invalid_input", message: "checkArtifactPath 需要对象参数" };
  }
  const {
    workspaceId, path: rawPath, workspaces, writeScopes, realpath, lstat, allowSymlink = false,
  } = input;

  let registry;
  try {
    registry = workspaceMap(workspaces);
  } catch (error) {
    if (error instanceof ArtifactError) {
      return { ok: false, normalized: null, reason: error.code, message: error.message };
    }
    throw error;
  }

  if (typeof workspaceId !== "string" || !ID_PATTERN.test(workspaceId)) {
    return { ok: false, normalized: null, reason: "invalid_workspace_id", message: "workspaceId 非法" };
  }
  const workspace = registry.get(workspaceId);
  if (!workspace) {
    return { ok: false, normalized: null, reason: "workspace_unregistered", message: `workspaceId 未注册：${workspaceId}` };
  }

  let normalized;
  try {
    normalized = normalizeArtifactPath(rawPath);
  } catch (error) {
    if (error instanceof ArtifactError) {
      return { ok: false, normalized: null, reason: error.code, message: error.message };
    }
    throw error;
  }

  if (typeof workspace.root !== "string" || workspace.root.length === 0 || !isAbsolute(workspace.root)) {
    return {
      ok: false,
      normalized: null,
      reason: "workspace_root_invalid",
      message: `workspace ${workspaceId} 的 root 必须是绝对路径`,
    };
  }
  const root = resolve(workspace.root);
  const absolute = resolve(root, normalized);
  if (!insideWorkspace(root, absolute)) {
    return { ok: false, normalized: null, reason: "path_outside_workspace", message: "路径越出 workspace 根目录" };
  }

  if (typeof lstat === "function") {
    const stats = safeCall(lstat, absolute);
    const isLink = stats !== null && stats !== undefined && (
      stats.isSymbolicLink === true
      || (typeof stats.isSymbolicLink === "function" && stats.isSymbolicLink() === true)
    );
    if (isLink) {
      if (!allowSymlink) {
        return { ok: false, normalized, reason: "symlink_denied", message: "默认拒绝符号链接产物" };
      }
      if (typeof realpath !== "function") {
        return {
          ok: false,
          normalized,
          reason: "symlink_unverifiable",
          message: "allowSymlink 需要同时提供 realpath 才能证明链接目标仍在根内",
        };
      }
    }
  }

  let matchedScope = null;
  if (writeScopes !== undefined && writeScopes !== null) {
    if (!Array.isArray(writeScopes)) {
      return { ok: false, normalized, reason: "invalid_write_scopes", message: "writeScopes 必须是数组" };
    }
    const scopes = writeScopes.map(normalizeScope).filter((scope) => scope !== null);
    matchedScope = scopes.find((scope) => scopeMatches(scope, normalized)) ?? null;
    if (matchedScope === null) {
      return {
        ok: false,
        normalized,
        reason: "write_scope_denied",
        message: `路径 ${normalized} 不在允许的 writeScope 内`,
      };
    }
  }

  let resolved = null;
  if (typeof realpath === "function") {
    const realRoot = safeCall(realpath, root);
    const target = safeCall(realpath, absolute);
    const effectiveRoot = typeof realRoot === "string" && realRoot.length > 0 ? realRoot : root;
    if (typeof target === "string" && target.length > 0) {
      if (!insideWorkspace(effectiveRoot, target)) {
        return {
          ok: false,
          normalized,
          reason: "realpath_escape",
          message: `realpath 解析后越出 workspace 根：${target}`,
        };
      }
      resolved = target;
    }
  }

  return {
    ok: true,
    normalized,
    reason: null,
    absolute,
    workspaceId,
    matchedScope,
    realpath: resolved,
  };
}

// ---------------------------------------------------------------------------
// hash / 新鲜度复核
// ---------------------------------------------------------------------------

/**
 * 复核产物 hash。
 *
 * @param {object} input
 * @param {{hash: string, bytes?: number}} input.artifact 录制值（manifest）
 * @param {string|null|undefined} input.actualHash 当前内容 hash；null/undefined 表示文件缺失
 * @returns {{ok: boolean, status: "available"|"changed"|"missing", expected: string,
 *            actual: string|null, reason: string|null}}
 */
export function verifyArtifactHash({ artifact, actualHash } = {}) {
  if (!isPlainObject(artifact)) invalid("invalid_artifact", "verifyArtifactHash 需要 artifact 对象");
  const expected = sha256Value(artifact.hash, "artifact.hash");
  if (actualHash === undefined || actualHash === null) {
    return { ok: false, status: "missing", expected, actual: null, reason: "missing" };
  }
  if (typeof actualHash !== "string" || !isSha256Hex(actualHash.toLowerCase())) {
    // 拿不到合法 hash 时永远不能判定“同一版本已验收”。
    return { ok: false, status: "changed", expected, actual: null, reason: "invalid_actual_hash" };
  }
  const actual = actualHash.toLowerCase();
  if (actual === expected) {
    return { ok: true, status: "available", expected, actual, reason: null };
  }
  return { ok: false, status: "changed", expected, actual, reason: "hash_mismatch" };
}

/**
 * 产物状态四态：available / changed / missing / contentExpired。
 * `current` 为 hash 或 null；`recorded.expired === true` 且当前内容不可得时才是 contentExpired。
 *
 * @param {{hash: string, expired?: boolean}} recorded
 * @param {string|null|undefined} current
 * @returns {"available"|"changed"|"missing"|"contentExpired"}
 */
export function artifactStatus(recorded, current) {
  if (!isPlainObject(recorded)) invalid("invalid_artifact", "artifactStatus 需要 recorded 对象");
  const expected = sha256Value(recorded.hash, "recorded.hash");
  if (current === undefined || current === null) {
    return recorded.expired === true ? "contentExpired" : "missing";
  }
  if (typeof current !== "string" || !isSha256Hex(current.toLowerCase())) return "changed";
  return current.toLowerCase() === expected ? "available" : "changed";
}
