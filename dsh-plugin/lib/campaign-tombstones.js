/**
 * campaign-tombstones.js — 工作台旧 campaign 清理墓碑的严格 schema 与纯函数校验。
 *
 * 文件位置：`<stateDir>/instances/<instanceId>/campaign-tombstones.json`
 * （由 CommitWriter.init 读取；本模块不读写文件）。
 *
 * 语义：墓碑列出「清理脚本已从工作台索引/投影过滤、但账本与快照证据必须保留」的
 * 精确 campaign id。CommitWriter 只在 reconcileState / refreshIndex /
 * rebuildProjections / getCampaign / listCampaigns / commit 处按精确 id 过滤；
 * 不删除账本、campaign 快照或 ledger 历史 projection。缺失墓碑文件 = 空清单（旧行为）。
 *
 * 文档严格顶层键（不允许多余键）：
 * {
 *   "version": 1,
 *   "kind": "campaign-tombstones",
 *   "instanceId": "<与加载 writer 完全一致的安全 id>",
 *   "planDigest": "<64 位小写 sha256 hex>",
 *   "updatedAt": "<带时区且 Date.parse 可解析的 ISO-8601 时间字符串>",
 *   "campaignIds": ["<安全 campaign id>", "..."]   // 唯一、升序；空数组合法
 * }
 *
 * 零第三方依赖、纯 node: 内置、ESM；不 import 其他项目模块。
 */

export const CAMPAIGN_TOMBSTONES_VERSION = 1;
export const CAMPAIGN_TOMBSTONES_KIND = "campaign-tombstones";
export const CAMPAIGN_TOMBSTONES_FILE = "campaign-tombstones.json";

/** 严格顶层键，顺序固定用于规范化输出。 */
const DOCUMENT_KEYS = ["version", "kind", "instanceId", "planDigest", "updatedAt", "campaignIds"];

/** 与 commit-writer.js 的 assertSafeId 同口径（不 import 以避免循环依赖）。 */
const ID_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/;
const CONTROL_RE = /[\u0000-\u001F\u007F]/;
const DIGEST_RE = /^[0-9a-f]{64}$/;

/** Windows 保留设备名（大小写不敏感，带扩展名同样保留）。 */
const RESERVED_NAMES = new Set([
  "con", "prn", "aux", "nul",
  "com1", "com2", "com3", "com4", "com5", "com6", "com7", "com8", "com9",
  "lpt1", "lpt2", "lpt3", "lpt4", "lpt5", "lpt6", "lpt7", "lpt8", "lpt9",
  "conin$", "conout$",
]);

/**
 * 带时区的 ISO-8601 时间（`2026-01-01T00:00:00Z`、`...00.123+08:00`）。
 * 不接受 date-only 或没有时区的本地时间：无法无歧义确定时刻。
 */
const ISO_TIMESTAMP_RE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,3}))?(Z|([+-])(\d{2}):(\d{2}))$/;

export class CampaignTombstoneError extends Error {
  /**
   * @param {string} code 机器可读错误码
   * @param {string} message 失败信息（含字段/原因）
   * @param {{field?: string|null, value?: string}} [details]
   */
  constructor(code, message, { field = null, value } = {}) {
    super(message);
    this.name = "CampaignTombstoneError";
    this.code = code;
    this.field = field;
    this.details = {};
    if (typeof value === "string") {
      this.value = value;
      this.details.value = value;
    }
  }
}

function isPlainObject(value) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/** 返回不安全原因；合法返回 null。与 commit-writer.js assertSafeId 逐条一致。 */
function safeIdProblem(value) {
  if (typeof value !== "string" || value.length === 0) return "必须是非空字符串";
  if (value.length > 128) return "超过 128 字符";
  if (value === "." || value === ".." || value.includes("/") || value.includes("\\")) {
    return "不能包含路径分隔符或 ..";
  }
  if (CONTROL_RE.test(value)) return "不能包含控制字符";
  if (!ID_RE.test(value)) return "只允许 [A-Za-z0-9_.-] 且以字母数字开头";
  if (value.endsWith(".") || value.endsWith(" ")) return "不能以点或空格结尾";
  const stem = value.split(".")[0].toLowerCase();
  if (RESERVED_NAMES.has(stem)) return `命中系统保留名 ${stem}`;
  return null;
}

function assertSafeId(value, field, code) {
  const problem = safeIdProblem(value);
  if (problem) {
    throw new CampaignTombstoneError(code, `${field} ${problem}`, {
      field,
      value: typeof value === "string" ? value : undefined,
    });
  }
  return value;
}

/** 严格校验 ISO 字符串（含时区、月日/时分秒/毫秒不回卷、偏移合法）。 */
function isValidIsoTimestamp(value) {
  if (typeof value !== "string") return false;
  const match = ISO_TIMESTAMP_RE.exec(value);
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);
  const fractionMs = match[7] ? Number(match[7].padEnd(3, "0")) : 0;
  const zone = match[8];
  let offsetMinutes = 0;
  if (zone !== "Z") {
    const offsetHour = Number(match[10]);
    const offsetMinute = Number(match[11]);
    if (offsetHour > 23 || offsetMinute > 59) return false;
    offsetMinutes = (match[9] === "+" ? 1 : -1) * (offsetHour * 60 + offsetMinute);
  }
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed)) return false;
  // 部分实现会把 2026-02-30 / 24:00:00 滚动到下一天；按文档声明的偏移还原
  // 本地时间并逐字段比对，拒绝滚动与闰秒。
  const local = new Date(parsed + offsetMinutes * 60000);
  if (
    local.getUTCFullYear() !== year
    || local.getUTCMonth() + 1 !== month
    || local.getUTCDate() !== day
    || local.getUTCHours() !== hour
    || local.getUTCMinutes() !== minute
    || local.getUTCSeconds() !== second
    || local.getUTCMilliseconds() !== fractionMs
  ) {
    return false;
  }
  return true;
}

function compareIds(left, right) {
  return left < right ? -1 : left > right ? 1 : 0;
}

/**
 * 校验墓碑文档并返回规范化副本（固定键顺序、复制 campaignIds），不改入参。
 *
 * @param {unknown} value 已 JSON.parse 的文档
 * @param {{instanceId?: string}} [options] 传入时要求文档 instanceId 与之完全一致
 * @returns {{version: 1, kind: "campaign-tombstones", instanceId: string, planDigest: string, updatedAt: string, campaignIds: string[]}}
 */
export function validateCampaignTombstones(value, options = {}) {
  const expectedInstanceId = options?.instanceId;
  if (!isPlainObject(value)) {
    throw new CampaignTombstoneError("invalid_document", "墓碑文档必须是纯 JSON 对象", { field: null });
  }
  for (const key of Object.keys(value)) {
    if (!DOCUMENT_KEYS.includes(key)) {
      throw new CampaignTombstoneError("unexpected_field", `墓碑文档不允许顶层字段 ${key}`, { field: key });
    }
  }
  for (const key of DOCUMENT_KEYS) {
    if (!Object.prototype.hasOwnProperty.call(value, key)) {
      throw new CampaignTombstoneError("missing_field", `墓碑文档缺顶层字段 ${key}`, { field: key });
    }
  }
  if (value.version !== CAMPAIGN_TOMBSTONES_VERSION) {
    throw new CampaignTombstoneError(
      "invalid_version",
      `墓碑文档 version 必须是 ${CAMPAIGN_TOMBSTONES_VERSION}`,
      { field: "version", value: typeof value.version === "string" ? value.version : undefined },
    );
  }
  if (value.kind !== CAMPAIGN_TOMBSTONES_KIND) {
    throw new CampaignTombstoneError(
      "invalid_kind",
      `墓碑文档 kind 必须是 ${CAMPAIGN_TOMBSTONES_KIND}`,
      { field: "kind", value: typeof value.kind === "string" ? value.kind : undefined },
    );
  }
  assertSafeId(value.instanceId, "instanceId", "invalid_instance");
  if (expectedInstanceId !== undefined) {
    assertSafeId(expectedInstanceId, "options.instanceId", "invalid_instance");
    if (value.instanceId !== expectedInstanceId) {
      throw new CampaignTombstoneError(
        "instance_mismatch",
        `墓碑文档 instanceId (${value.instanceId}) 与当前实例 (${expectedInstanceId}) 不一致`,
        { field: "instanceId", value: value.instanceId },
      );
    }
  }
  if (typeof value.planDigest !== "string" || !DIGEST_RE.test(value.planDigest)) {
    throw new CampaignTombstoneError("invalid_digest", "planDigest 必须是 64 位小写 sha256 hex", {
      field: "planDigest",
      value: typeof value.planDigest === "string" ? value.planDigest : undefined,
    });
  }
  if (!isValidIsoTimestamp(value.updatedAt)) {
    throw new CampaignTombstoneError(
      "invalid_updated_at",
      "updatedAt 必须是带时区且 Date.parse 可解析的 ISO-8601 时间字符串",
      { field: "updatedAt", value: typeof value.updatedAt === "string" ? value.updatedAt : undefined },
    );
  }
  if (!Array.isArray(value.campaignIds)) {
    throw new CampaignTombstoneError("invalid_campaign_ids", "campaignIds 必须是字符串数组", { field: "campaignIds" });
  }
  const campaignIds = [];
  const seen = new Set();
  let previous = null;
  for (let index = 0; index < value.campaignIds.length; index += 1) {
    const field = `campaignIds[${index}]`;
    const campaignId = value.campaignIds[index];
    if (typeof campaignId !== "string") {
      throw new CampaignTombstoneError("invalid_campaign_id", `${field} 必须是字符串`, { field });
    }
    assertSafeId(campaignId, field, "invalid_campaign_id");
    if (seen.has(campaignId)) {
      throw new CampaignTombstoneError("duplicate_campaign_id", `${field} 重复 campaign id ${campaignId}`, {
        field,
        value: campaignId,
      });
    }
    if (previous !== null && previous > campaignId) {
      throw new CampaignTombstoneError(
        "unsorted_campaign_ids",
        `${field} 必须按升序排列（${previous} 在 ${campaignId} 之前）`,
        { field, value: campaignId },
      );
    }
    seen.add(campaignId);
    previous = campaignId;
    campaignIds.push(campaignId);
  }
  return {
    version: CAMPAIGN_TOMBSTONES_VERSION,
    kind: CAMPAIGN_TOMBSTONES_KIND,
    instanceId: value.instanceId,
    planDigest: value.planDigest,
    updatedAt: value.updatedAt,
    campaignIds,
  };
}

/**
 * 解析墓碑文件文本并校验；失败一律抛 CampaignTombstoneError。
 *
 * @param {string} raw 文件全文（UTF-8）
 * @param {{instanceId?: string}} [options]
 */
export function parseCampaignTombstones(raw, options = {}) {
  if (typeof raw !== "string") {
    throw new CampaignTombstoneError("invalid_json", "墓碑内容必须是 UTF-8 字符串", { field: null });
  }
  let value;
  try {
    value = JSON.parse(raw);
  } catch (error) {
    throw new CampaignTombstoneError("invalid_json", `墓碑内容不是合法 JSON：${String(error?.message || error)}`, {
      field: null,
    });
  }
  return validateCampaignTombstones(value, options);
}

/**
 * 校验后序列化为确定格式：2 空格缩进 + 末尾换行（固定键顺序）。
 *
 * @param {object} doc 墓碑文档
 * @returns {string}
 */
export function serializeCampaignTombstones(doc) {
  const normalized = validateCampaignTombstones(doc);
  return `${JSON.stringify(normalized, null, 2)}\n`;
}

/**
 * 从清理计划字段构造墓碑文档。
 *
 * 策略（明确）：逐项校验 campaign id（与 assertSafeId 同口径）；重复项直接拒绝
 * （不静默去重）；输入可以不预先排序，这里按 code point 升序排序生成规范顺序。
 * planDigest / updatedAt / instanceId 按严格 schema 校验。
 *
 * @param {{instanceId: string, planDigest: string, campaignIds: string[], updatedAt: string}} input
 */
export function buildCampaignTombstones(input = {}) {
  if (!isPlainObject(input)) {
    throw new CampaignTombstoneError("invalid_document", "buildCampaignTombstones 入参必须是对象", { field: null });
  }
  const { instanceId, planDigest, campaignIds, updatedAt } = input;
  if (!Array.isArray(campaignIds)) {
    throw new CampaignTombstoneError("invalid_campaign_ids", "campaignIds 必须是字符串数组", { field: "campaignIds" });
  }
  const seen = new Set();
  for (let index = 0; index < campaignIds.length; index += 1) {
    const field = `campaignIds[${index}]`;
    const campaignId = campaignIds[index];
    assertSafeId(campaignId, field, "invalid_campaign_id");
    if (seen.has(campaignId)) {
      throw new CampaignTombstoneError("duplicate_campaign_id", `${field} 重复 campaign id ${campaignId}`, {
        field,
        value: campaignId,
      });
    }
    seen.add(campaignId);
  }
  return validateCampaignTombstones({
    version: CAMPAIGN_TOMBSTONES_VERSION,
    kind: CAMPAIGN_TOMBSTONES_KIND,
    instanceId,
    planDigest,
    updatedAt,
    campaignIds: [...seen].sort(compareIds),
  });
}