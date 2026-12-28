/**
 * commit-writer.js — 实例单写者锁、不可变对象写入顺序、quarantine 与投影重建。
 *
 * 依据：docs/specs/proposed/0003 §5.2（目录结构）/ §5.4（写入顺序与崩溃恢复）。
 *
 * 设计要点：
 * - 所有控制面写入只走一个 `CommitWriter`：单写者锁 → 不可变 revision/result/blob
 *   → append ledger → 原子投影与 state.json → 才允许节点启动（onCommitted）。
 * - 账本是唯一事实源；campaign 投影与 state.json 是可重建缓存。第 4 步失败时
 *   ledger 已提交，重启从 ledger + 不可变对象重建索引，绝不从空状态重新开始。
 * - 坏链、缺 revision/result、对象 hash 不符一律只读 quarantine：写独立
 *   `quarantine.json` marker，禁止 commit / 新 campaign / 任何账本 append，
 *   且不向坏链追加 `campaign.quarantined`。
 * - 路径只能由通过白名单的 id 拼成；显式相对路径还要拒绝绝对路径、`..`、
 *   反斜杠、控制字符与 Windows 保留名。
 * - `campaign-tombstones.json`（若存在）是只读墓碑清单：init 时先校验（缺失=空，
 *   非法 fail-closed，发生在抢锁/读写 ledger/state 之前）；reconcileState /
 *   refreshIndex / rebuildProjections / getCampaign / listCampaigns / commit 按
 *   精确 id 过滤，不删除账本、campaign 快照或历史 projection。
 * - fs/时钟/logger 全部可注入，测试用真实临时目录 + 故障注入，不 mock 全局。
 *
 * 零第三方依赖，ESM，只依赖 node: 内置与 `lib/ledger.js` 的 canonicalJson/sha256/
 * verifyChain/campaignSummary。
 */
import { randomBytes } from "node:crypto";
import {
  appendFileSync, chmodSync, copyFileSync, existsSync, mkdirSync, readdirSync,
  readFileSync, renameSync, rmSync, statSync, truncateSync, writeFileSync,
} from "node:fs";
import { dirname, isAbsolute, join, posix, relative, resolve } from "node:path";
import { campaignSummary, canonicalJson, sha256, verifyChain } from "./ledger.js";
import { normalizeLegacyCampaign } from "./legacy-owner-compat.js";
import {
  CAMPAIGN_TOMBSTONES_FILE, CampaignTombstoneError, parseCampaignTombstones,
} from "./campaign-tombstones.js";

/** state.json 的 v3 形状；v2 是旧根目录 LedgerStore 的格式。 */
export const STATE_VERSION = 3;
/**
 * 索引投影版本（state.json.indexVersion）。v2 起每条 campaignSummary 都必须由
 * campaigns/<id>.json 快照重算：supervisor{SessionID,Agent}/status/updatedAt/
 * units/tokens 缺一即视为旧索引，启动/读取时回填（存量数据不能只补缺失 id）。
 */
export const STATE_INDEX_VERSION = 2;
export const WRITER_LOCK = "writer.lock";
export const QUARANTINE_FILE = "quarantine.json";
export const COMMIT_WRITER_VERSION = 1;

/** 旧锁持有者进程已消失时，按代次 +1 接管；takeover guard 超过该时长视为崩溃残留。 */
const LOCK_TAKEOVER_STALE_MS = 30 * 1000;

const ID_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/;
const REVISION_RE = /^[a-z][a-z0-9]{1,9}_[A-Za-z0-9._-]{1,128}$/;
const KIND_RE = /^[a-z][a-z0-9_.-]{0,63}$/;
const HASH_RE = /^[0-9a-f]{64}$/;
const CONTROL_RE = /[\u0000-\u001F\u007F]/;

/** Windows 保留设备名（大小写不敏感，带扩展名同样保留）。 */
const RESERVED_NAMES = new Set([
  "con", "prn", "aux", "nul",
  "com1", "com2", "com3", "com4", "com5", "com6", "com7", "com8", "com9",
  "lpt1", "lpt2", "lpt3", "lpt4", "lpt5", "lpt6", "lpt7", "lpt8", "lpt9",
  "conin$", "conout$",
]);

const OBJECT_KINDS = new Set(["revision", "result", "blob"]);

export class CommitError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = "CommitError";
    Object.assign(this, details);
    this.code = code;
    this.details = details;
  }
}

export class LockError extends CommitError {
  constructor(code, message, details = {}) {
    super(code, message, { step: "lock", ...details });
    this.name = "LockError";
  }
}

export class QuarantineError extends CommitError {
  constructor(quarantine, action = "write") {
    super(
      "quarantined",
      `实例 ${quarantine?.instanceId || ""} 处于只读 quarantine（${quarantine?.code || "unknown"}），禁止 ${action}`,
      { step: "guard", quarantine },
    );
    this.name = "QuarantineError";
  }
}

/** 默认可注入 io：方法签名与 node:fs 同名；测试可 spread 后覆盖单个方法做故障注入。 */
export function defaultIo() {
  return {
    mkdirSync,
    existsSync,
    readFileSync,
    writeFileSync,
    appendFileSync,
    renameSync,
    rmSync,
    readdirSync,
    statSync,
    chmodSync,
    copyFileSync,
    truncateSync,
    isProcessAlive(pid) {
      if (!Number.isInteger(pid) || pid <= 0) return false;
      try {
        process.kill(pid, 0);
        return true;
      } catch (error) {
        // EPERM = 进程存在但无权限发信号；其余（ESRCH/EINVAL）按不存在处理。
        return error?.code === "EPERM";
      }
    },
  };
}

/** id 白名单：拒绝 `/`、`\`、`..`、控制字符、保留名与尾随点/空格。 */
export function assertSafeId(value, field = "id") {
  if (typeof value !== "string" || value.length === 0) {
    throw new CommitError("invalid_id", `${field} 必须是非空字符串`, { field });
  }
  if (value.length > 128) {
    throw new CommitError("invalid_id", `${field} 超过 128 字符`, { field, value });
  }
  if (value === "." || value === ".." || value.includes("/") || value.includes("\\")) {
    throw new CommitError("invalid_id", `${field} 不能包含路径分隔符或 ..`, { field, value });
  }
  if (CONTROL_RE.test(value)) {
    throw new CommitError("invalid_id", `${field} 不能包含控制字符`, { field });
  }
  if (!ID_RE.test(value)) {
    throw new CommitError("invalid_id", `${field} 只允许 [A-Za-z0-9_.-] 且以字母数字开头`, { field, value });
  }
  if (value.endsWith(".") || value.endsWith(" ")) {
    throw new CommitError("invalid_id", `${field} 不能以点或空格结尾`, { field, value });
  }
  const stem = value.split(".")[0].toLowerCase();
  if (RESERVED_NAMES.has(stem)) {
    throw new CommitError("invalid_id", `${field} 命中系统保留名 ${stem}`, { field, value });
  }
  return value;
}

/** revision id 形状与 revisions.js 契约一致：`er_<suffix>` / `cr_<suffix>`。 */
export function assertRevisionId(value, field = "executionRevision") {
  if (typeof value !== "string" || !REVISION_RE.test(value)) {
    throw new CommitError("invalid_id", `${field} 必须形如 <prefix>_<suffix>`, { field, value });
  }
  return value;
}

/** 显式相对路径白名单：POSIX 相对路径，逐段过 id 校验。 */
export function assertSafeRelativePath(value, field = "path") {
  if (typeof value !== "string" || value.length === 0) {
    throw new CommitError("invalid_path", `${field} 必须是非空字符串`, { field });
  }
  if (value.length > 1024) {
    throw new CommitError("invalid_path", `${field} 超过 1024 字符`, { field });
  }
  if (CONTROL_RE.test(value)) {
    throw new CommitError("invalid_path", `${field} 不能包含控制字符`, { field });
  }
  if (value.includes("\\")) {
    throw new CommitError("invalid_path", `${field} 不能包含反斜杠`, { field });
  }
  if (value.startsWith("/") || isAbsolute(value) || /^[A-Za-z]:/.test(value)) {
    throw new CommitError("invalid_path", `${field} 必须是相对路径`, { field });
  }
  if (value.startsWith("~")) {
    throw new CommitError("invalid_path", `${field} 不做家目录展开`, { field });
  }
  const segments = value.split("/");
  for (let i = 0; i < segments.length; i += 1) {
    const segment = segments[i];
    if (!segment) {
      throw new CommitError("invalid_path", `${field} 不能含空段`, { field });
    }
    if (segment === "." || segment === "..") {
      throw new CommitError("invalid_path", `${field} 不能含 . 或 .. 段`, { field });
    }
    assertSafeId(segment, `${field}[${i}]`);
  }
  return segments.join("/");
}

function isPlainObject(value) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function emptyState(instanceId) {
  return {
    version: STATE_VERSION,
    indexVersion: STATE_INDEX_VERSION,
    instanceId,
    campaigns: {},
    updatedAt: null,
    head: "",
    seq: 0,
  };
}

/**
 * 旧索引摘要是否缺 indexVersion=2 必填字段（缺一即回填）。
 * `supervisor: null` 是合法形状（未绑定监工），只有「键不存在」才需要回填。
 */
function indexNeedsBackfill(summary) {
  if (!isPlainObject(summary)) return true;
  if (summary.supervisor === undefined) return true;
  if (typeof summary.status !== "string" || summary.status === "") return true;
  if (typeof summary.updatedAt !== "string" || summary.updatedAt === "") return true;
  if (summary.units === undefined || summary.tokens === undefined) return true;
  return false;
}

/** 快照重算后的索引是否与旧索引不同（逐条比较，避免整份 JSON 反复序列化）。 */
function previousIndexChanged(previous, next) {
  const previousIds = Object.keys(previous);
  const nextIds = Object.keys(next);
  if (previousIds.length !== nextIds.length) return true;
  for (const campaignId of nextIds) {
    if (!Object.prototype.hasOwnProperty.call(previous, campaignId)) return true;
    if (JSON.stringify(previous[campaignId]) !== JSON.stringify(next[campaignId])) return true;
  }
  return false;
}

function entryHashOf(entry) {
  // 与 lib/ledger.js 的 entryHash 完全相同：字段固定、payload 走 canonicalJson。
  return sha256(canonicalJson({
    seq: entry.seq,
    at: entry.at,
    kind: entry.kind,
    campaignId: entry.campaignId,
    payload: entry.payload,
    prevHash: entry.prevHash,
  }));
}

function cloneJsonValue(value, field, { requireObject = false } = {}) {
  if (value === null || typeof value !== "object") {
    throw new CommitError("invalid_json", `${field} 必须是 JSON 对象`, { field });
  }
  let text;
  try {
    text = JSON.stringify(value);
  } catch (error) {
    throw new CommitError("invalid_json", `${field} 不是可序列化 JSON：${String(error?.message || error)}`, { field });
  }
  if (text === undefined) throw new CommitError("invalid_json", `${field} 不是可序列化 JSON`, { field });
  const parsed = JSON.parse(text);
  if (requireObject && !isPlainObject(parsed)) {
    throw new CommitError("invalid_json", `${field} 必须是 JSON 对象`, { field });
  }
  return parsed;
}

function contentText(content, field) {
  if (typeof content === "string") return content;
  if (isPlainObject(content)) {
    const cloned = cloneJsonValue(content, field, { requireObject: true });
    return canonicalJson(cloned);
  }
  throw new CommitError("invalid_content", `${field} 必须是字符串或纯 JSON 对象`, { field });
}

function isoFromNow(now, field = "now") {
  let value;
  try {
    value = now();
  } catch (error) {
    throw new CommitError("invalid_clock", `${field}() 抛错：${String(error?.message || error)}`, { field });
  }
  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) throw new CommitError("invalid_clock", `${field}() 返回非法 Date`, { field });
    return value.toISOString();
  }
  if (typeof value === "number" && Number.isFinite(value)) return new Date(value).toISOString();
  if (typeof value === "string") {
    const date = new Date(value);
    if (!Number.isNaN(date.getTime())) return date.toISOString();
  }
  throw new CommitError("invalid_clock", `${field}() 必须返回 Date / 毫秒数 / ISO-8601 字符串`, { field });
}

function normalizeLogger(logger) {
  if (typeof logger === "function") return logger;
  if (logger && typeof logger === "object") {
    return (line) => {
      try {
        if (typeof logger.warn === "function") logger.warn(line);
        else if (typeof logger.info === "function") logger.info(line);
        else if (typeof logger.log === "function") logger.log(line);
      } catch {
        /* 日志失败不影响主流程 */
      }
    };
  }
  return () => {};
}

function assertHash(value, field) {
  if (typeof value !== "string" || !HASH_RE.test(value)) {
    throw new CommitError("invalid_hash", `${field} 必须是 64 位小写 sha256 hex`, { field, value });
  }
  return value;
}

/**
 * 实例存储的单写者。所有写操作都必须经过 `commit()`。
 *
 * @param {object} options
 * @param {string} options.stateDir 根目录（默认由调用方传入 `resolveStateDir()`）
 * @param {string} [options.instanceId="default"]
 * @param {() => (Date|number|string)} [options.now] 可注入时钟
 * @param {object} [options.io] node:fs 兼容方法集合，可只覆盖部分方法
 * @param {Function|object} [options.logger]
 * @param {Function|Function[]} [options.onCommitted] 提交成功后的回调（也可用 writer.onCommitted()）
 */
export class CommitWriter {
  constructor(options = {}) {
    const { stateDir, instanceId = "default", now, io, logger, onCommitted } = options;
    if (typeof stateDir !== "string" || stateDir.trim() === "") {
      throw new TypeError("CommitWriter({ stateDir }) 必须是非空字符串");
    }
    assertSafeId(instanceId, "instanceId");
    if (now !== undefined && typeof now !== "function") {
      throw new TypeError("CommitWriter({ now }) 必须是函数");
    }
    if (io !== undefined && (io === null || typeof io !== "object")) {
      throw new TypeError("CommitWriter({ io }) 必须是对象");
    }
    this.stateDir = resolve(stateDir);
    this.instanceId = instanceId;
    this.now = typeof now === "function" ? now : () => new Date();
    this.io = { ...defaultIo(), ...(io || {}) };
    this.logger = normalizeLogger(logger);

    this.instanceDir = join(this.stateDir, "instances", instanceId);
    this.campaignsDir = join(this.instanceDir, "campaigns");
    this.blobsDir = join(this.instanceDir, "blobs", "sha256");
    this.leasesDir = join(this.instanceDir, "leases");
    this.ledgerPath = join(this.instanceDir, "ledger.jsonl");
    this.statePath = join(this.instanceDir, "state.json");
    this.lockPath = join(this.instanceDir, WRITER_LOCK);
    this.quarantinePath = join(this.instanceDir, QUARANTINE_FILE);
    this.tombstonesPath = join(this.instanceDir, CAMPAIGN_TOMBSTONES_FILE);

    this.entries = [];
    this.state = emptyState(instanceId);
    this.index = null;
    this.tombstones = null;
    this.tombstoneIds = new Set();
    this.tombstonesLoaded = false;
    this.tombstonesFileExists = false;
    this.lock = null;
    this.initialized = false;
    this.closed = false;
    this.readOnly = false;
    this.quarantine = null;
    this.stateCorrupt = false;
    this.corruptStateBackedUp = false;
    this.projectionDirty = false;
    this.recovered = { partialTail: false, partialTailBytes: 0, bytesMismatch: false };
    this.integrity = { chain: { ok: true, length: 0, head: "" }, checkedObjects: 0, failures: [], staleProjections: [], missingCampaigns: [] };
    this.listeners = new Set();

    if (typeof onCommitted === "function") this.listeners.add(onCommitted);
    else if (Array.isArray(onCommitted)) {
      for (const listener of onCommitted) {
        if (typeof listener === "function") this.listeners.add(listener);
      }
    }
  }

  // ------------------------------------------------------------------ 生命周期

  /** 建目录 → 抢锁 → 校验账本与不可变对象 → 重建/校正 state 索引。 */
  init() {
    if (this.closed) {
      throw new CommitError("writer_closed", "CommitWriter 已 close()，不能重新 init()", { step: "init" });
    }
    if (this.initialized) return this;
    // 墓碑文件必须先于抢锁、账本与 state 读取：非法即 fail-closed，不产生任何写入。
    this.loadTombstones();
    this.ensureLayout();
    this.acquireLock();
    this.loadLedger();
    if (!this.readOnly) {
      this.reconcileState();
      // 账本只能证明「提交过哪些摘要」；supervisor/status/updatedAt/units/tokens
      // 以 campaigns/<id>.json 快照为准，这里按快照重算并回填旧索引。
      this.index = this.refreshIndex();
      this.archiveResolvedQuarantine();
    } else {
      // 只读 quarantine 下仍然允许查询既有投影；只是不再写回任何索引。
      const loaded = this.readStateDoc();
      this.state = loaded.ok ? loaded.state : emptyState(this.instanceId);
      this.index = this.refreshIndex({ persist: false });
    }
    this.initialized = true;
    return this;
  }

  /**
   * 读取 `<instanceDir>/campaign-tombstones.json` 并建立精确 campaign id 集合。
   *
   * - 文件缺失 = 空清单，与原版行为完全一致；
   * - 存在但不可读 / JSON 坏 / schema 坏 / instanceId 不匹配 → 抛 CommitError
   *   （fail-closed），此时尚未抢锁、未读/写 ledger 与 state；
   * - 墓碑文件只读：不自动修复、不自动删除、不自动重写；每次 init 只加载一次，
   *   不做热更新。
   */
  loadTombstones() {
    const path = this.tombstonesPath;
    let exists;
    try {
      exists = Boolean(this.io.existsSync(path));
    } catch (error) {
      throw new CommitError(
        "campaign_tombstones_unreadable",
        `检查墓碑文件失败（${path}）：${String(error?.message || error)}`,
        { step: "init", path, cause: String(error?.message || error) },
      );
    }
    if (!exists) {
      this.tombstones = null;
      this.tombstoneIds = new Set();
      this.tombstonesLoaded = true;
      this.tombstonesFileExists = false;
      return null;
    }
    let raw;
    try {
      raw = this.io.readFileSync(path, "utf8");
    } catch (error) {
      throw new CommitError(
        "campaign_tombstones_unreadable",
        `墓碑文件不可读（${path}）：${String(error?.message || error)}`,
        { step: "init", path, cause: String(error?.message || error) },
      );
    }
    let doc;
    try {
      doc = parseCampaignTombstones(raw, { instanceId: this.instanceId });
    } catch (error) {
      const reasonCode = error instanceof CampaignTombstoneError ? error.code : null;
      const field = error instanceof CampaignTombstoneError ? error.field : null;
      throw new CommitError(
        "campaign_tombstones_invalid",
        `墓碑文件非法（${path}）：${reasonCode ? `${reasonCode} ` : ""}${String(error?.message || error)}`,
        {
          step: "init",
          path,
          field,
          reasonCode,
          cause: String(error?.message || error),
        },
      );
    }
    this.tombstones = doc;
    this.tombstoneIds = new Set(doc.campaignIds);
    this.tombstonesLoaded = true;
    this.tombstonesFileExists = true;
    if (doc.campaignIds.length > 0) {
      this.logger(`[commit-writer] ${this.instanceId} 加载 campaign 墓碑 ${doc.campaignIds.length} 个（planDigest=${doc.planDigest}）`);
    }
    return doc;
  }

  /** 释放单写者锁；幂等。锁已被别人接管时不会误删。 */
  close() {
    if (this.closed) return { released: false, reason: "already_closed", generation: this.lock?.generation ?? null };
    let released = false;
    let reason = null;
    if (!this.lock) {
      reason = "not_locked";
    } else {
      try {
        const current = JSON.parse(this.io.readFileSync(this.lockPath, "utf8"));
        if (
          current?.token === this.lock.token
          && current?.instanceId === this.instanceId
          && current?.pid === process.pid
          && current?.generation === this.lock.generation
        ) {
          this.io.rmSync(this.lockPath, { force: true });
          released = true;
        } else {
          reason = "lock_replaced";
        }
      } catch {
        reason = "lock_unreadable";
      }
    }
    this.closed = true;
    return { released, reason, generation: this.lock?.generation ?? null };
  }

  /**
   * 只读健康快照：面板/健康检查用它判断 writer、ledger、quarantine 与投影状态。
   */
  status() {
    return {
      version: COMMIT_WRITER_VERSION,
      instanceId: this.instanceId,
      stateDir: this.stateDir,
      instanceDir: this.instanceDir,
      initialized: this.initialized,
      closed: this.closed,
      readOnly: this.readOnly,
      head: this.head(),
      seq: this.entries.length,
      generation: this.lock?.generation ?? null,
      fencingToken: this.lock?.fencingToken ?? null,
      lockPath: this.lockPath,
      ledgerPath: this.ledgerPath,
      statePath: this.statePath,
      index: this.index ? {
        version: this.index.indexVersion,
        campaigns: this.index.campaigns,
        scanned: this.index.scanned,
        backfilled: this.index.backfilled,
        missingSnapshots: [...this.index.missingSnapshots],
        persisted: this.index.persisted,
      } : { version: this.state?.indexVersion ?? null, campaigns: Object.keys(this.state?.campaigns || {}).length },
      projectionDirty: this.projectionDirty,
      stateCorrupt: this.stateCorrupt,
      recovered: { ...this.recovered },
      quarantine: this.quarantine ? { ...this.quarantine, details: { ...this.quarantine.details } } : null,
      campaignTombstones: {
        file: this.tombstonesPath,
        exists: this.tombstonesFileExists,
        loaded: this.tombstonesLoaded,
        count: this.tombstoneIds.size,
        planDigest: this.tombstones?.planDigest ?? null,
        updatedAt: this.tombstones?.updatedAt ?? null,
      },
      integrity: {
        chainOk: this.integrity.chain.ok,
        checkedObjects: this.integrity.checkedObjects,
        failures: this.integrity.failures.length,
        staleProjections: this.integrity.staleProjections.length,
        missingCampaigns: this.integrity.missingCampaigns.length,
      },
    };
  }

  /** 注册提交成功回调；返回取消函数。回调异常只记日志，不回滚已提交事务。 */
  onCommitted(listener) {
    if (typeof listener !== "function") throw new TypeError("onCommitted(listener) 必须是函数");
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  // ------------------------------------------------------------------ 读

  head() {
    return this.entries.length ? this.entries[this.entries.length - 1].hash : "";
  }

  listEntries(campaignId) {
    if (!campaignId) return this.entries.slice();
    return this.entries.filter((entry) => entry.campaignId === campaignId);
  }

  getCampaign(campaignId) {
    assertSafeId(campaignId, "campaignId");
    // 墓碑 id 在读盘前过滤：快照/账本证据原样保留，仅不再作为活动 campaign 暴露。
    if (this.tombstoneIds.has(campaignId)) return null;
    // 历史快照的旧字段只在读内存时归一；下次真实保存才按当前形状落盘。
    return normalizeLegacyCampaign(this.readJsonObject(join(this.campaignsDir, `${campaignId}.json`)));
  }

  listCampaigns() {
    return Object.entries(this.state.campaigns)
      .filter(([campaignId, summary]) => Boolean(summary)
        && !this.tombstoneIds.has(campaignId)
        && !(typeof summary.id === "string" && this.tombstoneIds.has(summary.id)))
      .map(([, summary]) => summary)
      .sort((a, b) => String(b?.updatedAt || "").localeCompare(String(a?.updatedAt || "")));
  }

  getRevision(campaignId, executionRevision) {
    assertSafeId(campaignId, "campaignId");
    assertRevisionId(executionRevision, "executionRevision");
    return this.readJsonObject(join(this.campaignsDir, campaignId, "revisions", `${executionRevision}.json`));
  }

  getResult(campaignId, nodeId, attemptId) {
    assertSafeId(campaignId, "campaignId");
    assertSafeId(nodeId, "nodeId");
    assertSafeId(attemptId, "attemptId");
    return this.readJsonObject(join(this.campaignsDir, campaignId, "results", nodeId, `${attemptId}.json`));
  }

  /**
   * 全量复核账本链与不可变对象引用；返回结构供健康检查/面板使用。
   * 只读，不修复、不写 marker。
   */
  verify() {
    const chain = verifyChain(this.entries);
    const failures = [];
    let checked = 0;
    for (const entry of this.entries) {
      const objects = entry?.payload?.objects;
      if (!Array.isArray(objects)) continue;
      for (const object of objects) {
        checked += 1;
        try {
          const rel = assertSafeRelativePath(object?.path, "objects[].path");
          const abs = this.resolveObjectPath(rel);
          if (!this.io.existsSync(abs)) {
            failures.push({ seq: entry.seq, path: rel, reason: "missing" });
            continue;
          }
          const raw = this.io.readFileSync(abs, "utf8");
          const actual = sha256(raw);
          if (actual !== object.hash) failures.push({ seq: entry.seq, path: rel, reason: "hash_mismatch", expected: object.hash, actual });
          else if (Number.isInteger(object.bytes) && Buffer.byteLength(raw, "utf8") !== object.bytes) {
            failures.push({ seq: entry.seq, path: rel, reason: "bytes_mismatch", expected: object.bytes, actual: Buffer.byteLength(raw, "utf8") });
          }
        } catch (error) {
          failures.push({ seq: entry.seq, path: object?.path ?? null, reason: "unsafe_path", message: String(error?.message || error) });
        }
      }
    }
    return {
      ok: chain.ok && failures.length === 0,
      chain,
      objects: { ok: failures.length === 0, checked, failures },
      head: this.head(),
      seq: this.entries.length,
    };
  }

  // ------------------------------------------------------------------ 提交

  /**
   * 一次原子提交：不可变对象 → ledger → 投影/索引 → onCommitted。
   *
   * @param {object} input
   * @param {string} input.campaignId
   * @param {string} [input.kind="commit.applied"] 账本事件名
   * @param {object} [input.payload] 额外账本字段（不放 token/secret）
   * @param {Array} [input.objects] `{kind:"revision"|"result"|"blob", ...}`
   * @param {object} [input.projection] `{campaign, state}`，campaign 写 `campaigns/<id>.json`
   * @param {string} [input.idempotencyKey] 相同 key 的重复提交直接返回原提交
   * @returns {object} `{committed, replayed, campaignId, seq, head, committedAt, objects, projection, entry}`
   */
  commit(input) {
    this.requireWritable("commit");
    const plan = this.prepareCommit(input);
    if (plan.replayed) return plan.result;

    const created = [];
    this.writeObjects(plan, created);
    const entry = this.appendEntry(plan);
    try {
      this.writeProjection(plan, entry);
    } catch (error) {
      this.projectionDirty = true;
      this.logger(`[commit-writer] ${this.instanceId} projection 写入失败，ledger 已提交 seq=${entry.seq}：${String(error?.message || error)}`);
      throw new CommitError(
        "projection_failed",
        `不可变对象与账本已提交，但投影/索引写入失败（seq=${entry.seq}）。重启或 rebuildProjections() 可从 ledger 重建：${String(error?.message || error)}`,
        {
          step: 4,
          ledgerCommitted: true,
          seq: entry.seq,
          head: entry.hash,
          campaignId: plan.campaignId,
          cause: String(error?.message || error),
        },
      );
    }
    const result = this.buildResult(plan, entry, false);
    this.emitCommitted(result);
    return result;
  }

  /**
   * 从 ledger 重建 state.json 索引。默认与现有索引合并（不丢旧 campaign）；
   * `force:true` 时只保留 ledger 能证明的 campaign。
   */
  rebuildProjections({ force = false } = {}) {
    this.requireWritable("rebuildProjections");
    const rebuilt = new Map();
    for (const entry of this.entries) {
      const projection = entry?.payload?.projection;
      if (!projection || !projection.campaignId || !isPlainObject(projection.state)) continue;
      // 墓碑 campaign 的 ledger projection 不参与重建；账本行本身保留（审计/verify 不受影响）。
      if (this.tombstoneIds.has(projection.campaignId)) continue;
      rebuilt.set(projection.campaignId, projection.state);
    }
    const campaigns = force ? {} : { ...this.state.campaigns };
    // non-force 合并旧索引时也不得保留墓碑项（防御 state.json 残留墓碑 id）。
    for (const campaignId of Object.keys(campaigns)) {
      if (this.tombstoneIds.has(campaignId)) delete campaigns[campaignId];
    }
    for (const [campaignId, summary] of rebuilt) campaigns[campaignId] = summary;
    // 账本里的 projection.state 是提交当时的摘要；快照文件更完整（含 supervisor 等），
    // 重建时用快照覆盖，避免旧账本把索引回退成缺字段的形状。
    let fromSnapshots = 0;
    for (const fileName of this.listCampaignFiles()) {
      const fileNameId = fileName.slice(0, -".json".length);
      if (this.tombstoneIds.has(fileNameId)) continue;
      const campaign = this.readJsonObject(join(this.campaignsDir, fileName));
      if (!isPlainObject(campaign) || typeof campaign.id !== "string") continue;
      if (this.tombstoneIds.has(campaign.id)) continue;
      campaigns[campaign.id] = campaignSummary(campaign);
      fromSnapshots += 1;
    }
    const missingCampaigns = Object.keys(campaigns).filter((campaignId) => (
      !this.io.existsSync(join(this.campaignsDir, `${campaignId}.json`))
    ));
    this.saveState({
      version: STATE_VERSION,
      indexVersion: STATE_INDEX_VERSION,
      instanceId: this.instanceId,
      campaigns,
      updatedAt: isoFromNow(this.now),
      head: this.head(),
      seq: this.entries.length,
    });
    this.projectionDirty = false;
    const index = this.refreshIndex();
    return {
      ok: true,
      rebuilt: force,
      campaigns: Object.keys(campaigns).length,
      fromLedger: rebuilt.size,
      fromSnapshots,
      indexVersion: index.indexVersion,
      missingCampaigns,
      head: this.head(),
      seq: this.entries.length,
    };
  }

  // ------------------------------------------------------------------ 锁

  ensureLayout() {
    this.mkdirp(this.stateDir);
    this.mkdirp(join(this.stateDir, "shared"));
    this.mkdirp(join(this.stateDir, "shared", "manuals"));
    this.mkdirp(join(this.stateDir, "migrations"));
    this.mkdirp(this.instanceDir);
    for (const sub of ["campaigns", "blobs", "blobs/sha256", "leases"]) {
      this.mkdirp(join(this.instanceDir, ...sub.split("/")));
    }
  }

  mkdirp(dir) {
    try {
      this.io.mkdirSync(dir, { recursive: true, mode: 0o700 });
    } catch (error) {
      throw new CommitError("mkdir_failed", `创建目录失败 ${dir}：${String(error?.message || error)}`, { step: "init", path: dir });
    }
  }

  acquireLock() {
    const at = isoFromNow(this.now);
    const fresh = {
      version: 1,
      instanceId: this.instanceId,
      pid: process.pid,
      startedAt: at,
      updatedAt: at,
      generation: 1,
      fencingToken: 1,
      token: randomBytes(16).toString("hex"),
    };
    try {
      this.io.writeFileSync(this.lockPath, `${JSON.stringify(fresh)}\n`, { encoding: "utf8", flag: "wx", mode: 0o600 });
      this.lock = fresh;
      return fresh;
    } catch (error) {
      if (error?.code !== "EEXIST") {
        throw new LockError("lock_create_failed", `创建 writer.lock 失败：${String(error?.message || error)}`);
      }
    }
    const existing = this.readLockFile();
    if (this.isLockAlive(existing)) {
      throw new LockError(
        "lock_held",
        `实例 ${this.instanceId} 的 writer.lock 仍被 pid ${existing.pid}（instanceId=${existing.instanceId}）持有`,
        { lock: existing },
      );
    }
    const acquired = this.takeoverLock(existing);
    this.lock = acquired;
    return acquired;
  }

  readLockFile() {
    let raw;
    try {
      raw = this.io.readFileSync(this.lockPath, "utf8");
    } catch (error) {
      throw new LockError("lock_unreadable", `writer.lock 不可读：${String(error?.message || error)}`);
    }
    let lock;
    try {
      lock = JSON.parse(raw);
    } catch {
      throw new LockError("lock_corrupt", "writer.lock 不是合法 JSON，不能证明持有者已消失，拒绝接管");
    }
    if (!isPlainObject(lock)) throw new LockError("lock_corrupt", "writer.lock 必须是 JSON 对象");
    if (typeof lock.instanceId !== "string" || lock.instanceId === "") {
      throw new LockError("lock_corrupt", "writer.lock 缺 instanceId");
    }
    if (!Number.isInteger(lock.pid) || lock.pid <= 0) {
      throw new LockError("lock_corrupt", "writer.lock 的 pid 非法，不能证明原进程已消失");
    }
    if (!Number.isInteger(lock.generation) || lock.generation < 1) {
      throw new LockError("lock_corrupt", "writer.lock 的 generation 非法");
    }
    if (!Number.isInteger(lock.fencingToken) || lock.fencingToken < 1) {
      throw new LockError("lock_corrupt", "writer.lock 的 fencingToken 非法");
    }
    if (typeof lock.token !== "string" || lock.token === "") {
      throw new LockError("lock_corrupt", "writer.lock 缺 token");
    }
    return lock;
  }

  isLockAlive(lock) {
    if (!lock) return false;
    if (lock.pid === process.pid) return true;
    try {
      return this.io.isProcessAlive(lock.pid) === true;
    } catch {
      return false;
    }
  }

  /**
   * 陈旧锁接管：
   * 1) 用 `writer.lock.takeover` 目录（mkdir 原子）串行化所有接管者；
   * 2) 在临界区内重读锁，确认原 pid 仍不存在；
   * 3) generation/fencingToken 取已有最大值 +1，原子重写 writer.lock。
   * 因此两个并发接管者只有一个能进入临界区；后来者会看到新锁仍活跃而拒绝。
   */
  takeoverLock(existing) {
    const guardDir = `${this.lockPath}.takeover`;
    let guardHeld = false;
    try {
      this.io.mkdirSync(guardDir, { mode: 0o700 });
      guardHeld = true;
    } catch (error) {
      if (error?.code !== "EEXIST") {
        throw new LockError("lock_create_failed", `创建 takeover guard 失败：${String(error?.message || error)}`);
      }
      let age = Number.POSITIVE_INFINITY;
      try {
        age = Date.now() - this.io.statSync(guardDir).mtimeMs;
      } catch {
        /* 目录刚消失：按陈旧处理，下面重试一次 */
      }
      if (age > LOCK_TAKEOVER_STALE_MS) {
        try {
          this.io.rmSync(guardDir, { recursive: true, force: true });
          this.io.mkdirSync(guardDir, { mode: 0o700 });
          guardHeld = true;
        } catch (retryError) {
          throw new LockError("lock_contended", `接管 writer.lock 竞争失败：${String(retryError?.message || retryError)}`);
        }
      } else {
        throw new LockError("lock_contended", "另一个进程正在接管 writer.lock，稍后重试");
      }
    }

    try {
      let current = null;
      try {
        current = JSON.parse(this.io.readFileSync(this.lockPath, "utf8"));
      } catch {
        current = null;
      }
      if (current && this.isLockAlive(current)) {
        throw new LockError("lock_held", `接管前发现锁仍被 pid ${current.pid} 持有`, { lock: current });
      }
      const previous = Math.max(
        Number.isInteger(current?.generation) ? current.generation : 0,
        Number.isInteger(current?.fencingToken) ? current.fencingToken : 0,
        existing?.generation ?? 0,
        existing?.fencingToken ?? 0,
      );
      const generation = previous + 1;
      const at = isoFromNow(this.now);
      const next = {
        version: 1,
        instanceId: this.instanceId,
        pid: process.pid,
        startedAt: at,
        updatedAt: at,
        generation,
        fencingToken: generation,
        token: randomBytes(16).toString("hex"),
        takeoverFrom: {
          instanceId: existing?.instanceId ?? null,
          pid: existing?.pid ?? null,
          generation: existing?.generation ?? null,
        },
      };
      this.atomicWriteText(this.lockPath, `${JSON.stringify(next)}\n`, 0o600);
      return next;
    } finally {
      if (guardHeld) {
        try {
          this.io.rmSync(guardDir, { recursive: true, force: true });
        } catch {
          /* guard 清不掉只会让后来者等待 stale 超时，不影响本次接管 */
        }
      }
    }
  }

  // ------------------------------------------------------------------ 账本加载/校验

  loadLedger() {
    if (!this.io.existsSync(this.ledgerPath)) {
      this.entries = [];
      this.integrity.chain = { ok: true, length: 0, head: "" };
      return;
    }
    let raw;
    try {
      raw = this.io.readFileSync(this.ledgerPath, "utf8");
    } catch (error) {
      this.enterQuarantine("ledger_unreadable", `ledger.jsonl 不可读：${String(error?.message || error)}`, {});
      return;
    }
    const parsed = this.parseLedgerText(raw);
    if (!parsed.ok) {
      this.entries = [];
      this.enterQuarantine("ledger_corrupt", parsed.reason, { line: parsed.line });
      return;
    }
    if (parsed.recoveredPartialTail) {
      this.recovered.partialTail = true;
      this.recovered.partialTailBytes = parsed.partialBytes;
      this.logger(`[commit-writer] ${this.instanceId} 截断未完成的账本尾 ${parsed.partialBytes} bytes`);
    }
    this.entries = parsed.entries;
    const chain = verifyChain(this.entries);
    this.integrity.chain = chain;
    if (!chain.ok) {
      this.entries = [];
      this.enterQuarantine("ledger_chain_invalid", chain.reason, {
        index: chain.index,
        chainLength: parsed.entries.length,
      });
      return;
    }
    this.verifyLedgerObjects();
  }

  /**
   * 解析 JSONL。只容忍“最后一次 append 写了一半”的尾部：没有换行且不是完整 JSON
   * 时截断到最后一条完整记录；中段损坏/空行一律视为坏链（quarantine）。
   */
  parseLedgerText(raw) {
    if (raw === "") return { ok: true, entries: [], recoveredPartialTail: false, partialBytes: 0 };
    const parts = raw.split("\n");
    let recoveredPartialTail = false;
    let partialBytes = 0;
    if (raw.endsWith("\n")) {
      parts.pop();
    } else {
      const tail = parts[parts.length - 1];
      let tailParses = false;
      try {
        const value = JSON.parse(tail);
        tailParses = isPlainObject(value);
      } catch {
        tailParses = false;
      }
      if (!tailParses) {
        const keep = raw.lastIndexOf("\n") + 1;
        partialBytes = Buffer.byteLength(raw, "utf8") - Buffer.byteLength(raw.slice(0, keep), "utf8");
        try {
          if (typeof this.io.truncateSync !== "function") throw new Error("io 未提供 truncateSync");
          this.io.truncateSync(this.ledgerPath, keep);
        } catch (error) {
          return { ok: false, reason: `账本尾部不完整且无法截断：${String(error?.message || error)}`, line: parts.length };
        }
        parts.pop();
        recoveredPartialTail = true;
      } else {
        // 完整记录但缺结尾换行：补一个换行，避免下一次 append 拼接。
        try {
          this.io.appendFileSync(this.ledgerPath, "\n", { encoding: "utf8" });
        } catch {
          /* 补换行失败时下一次 append 会暴露为坏链，交由启动 quarantine */
        }
      }
    }
    const entries = [];
    for (let i = 0; i < parts.length; i += 1) {
      const line = parts[i];
      if (line.trim() === "") return { ok: false, reason: "账本存在空行", line: i + 1 };
      let entry;
      try {
        entry = JSON.parse(line);
      } catch {
        return { ok: false, reason: "账本行不是合法 JSON", line: i + 1 };
      }
      if (!isPlainObject(entry)) return { ok: false, reason: "账本行必须是 JSON 对象", line: i + 1 };
      entries.push(entry);
    }
    return { ok: true, entries, recoveredPartialTail, partialBytes };
  }

  /** 校验 ledger 引用的每个不可变对象（存在、hash、bytes）；投影问题只标 stale，不 quarantine。 */
  verifyLedgerObjects() {
    const failures = [];
    const staleProjections = [];
    const missingCampaigns = [];
    let checkedObjects = 0;
    for (const entry of this.entries) {
      const payload = entry?.payload;
      if (!isPlainObject(payload)) {
        failures.push({ seq: entry?.seq ?? null, reason: "payload_invalid" });
        continue;
      }
      if (payload.objects !== undefined) {
        if (!Array.isArray(payload.objects)) {
          failures.push({ seq: entry.seq, reason: "objects_not_array" });
          continue;
        }
        for (const object of payload.objects) {
          checkedObjects += 1;
          try {
            if (!isPlainObject(object)) throw new Error("object 不是对象");
            const rel = assertSafeRelativePath(object.path, "objects[].path");
            const expected = assertHash(object.hash, "objects[].hash");
            if (!Number.isInteger(object.bytes) || object.bytes < 0) throw new Error("objects[].bytes 非法");
            const abs = this.resolveObjectPath(rel);
            if (!this.io.existsSync(abs)) {
              failures.push({ seq: entry.seq, path: rel, reason: "missing_object" });
              continue;
            }
            const raw = this.io.readFileSync(abs, "utf8");
            const actual = sha256(raw);
            if (actual !== expected) {
              failures.push({ seq: entry.seq, path: rel, reason: "object_hash_mismatch", expected, actual });
              continue;
            }
            const bytes = Buffer.byteLength(raw, "utf8");
            if (bytes !== object.bytes) {
              failures.push({ seq: entry.seq, path: rel, reason: "object_bytes_mismatch", expected: object.bytes, actual: bytes });
            }
          } catch (error) {
            failures.push({
              seq: entry?.seq ?? null,
              path: object?.path ?? null,
              reason: "object_invalid",
              message: String(error?.message || error),
            });
          }
        }
      }
      const projection = payload.projection;
      if (projection !== undefined && projection !== null) {
        if (!isPlainObject(projection)) {
          failures.push({ seq: entry.seq, reason: "projection_invalid" });
          continue;
        }
        if (projection.state !== null && projection.state !== undefined && !isPlainObject(projection.state)) {
          failures.push({ seq: entry.seq, reason: "projection_state_invalid" });
        }
        const campaignFile = projection.campaign;
        if (campaignFile && campaignFile.path) {
          try {
            const rel = assertSafeRelativePath(campaignFile.path, "projection.campaign.path");
            const abs = this.resolveObjectPath(rel);
            if (!this.io.existsSync(abs)) {
              missingCampaigns.push({ seq: entry.seq, campaignId: projection.campaignId || entry.campaignId || null, path: rel });
            } else if (campaignFile.hash) {
              const raw = this.io.readFileSync(abs, "utf8");
              const actual = sha256(raw);
              if (actual !== campaignFile.hash) {
                staleProjections.push({
                  seq: entry.seq,
                  campaignId: projection.campaignId || entry.campaignId || null,
                  path: rel,
                  reason: "projection_hash_mismatch",
                  expected: campaignFile.hash,
                  actual,
                });
              }
            }
          } catch (error) {
            failures.push({ seq: entry.seq, reason: "projection_path_invalid", message: String(error?.message || error) });
          }
        }
      }
    }
    this.integrity.checkedObjects = checkedObjects;
    this.integrity.failures = failures;
    this.integrity.staleProjections = staleProjections;
    this.integrity.missingCampaigns = missingCampaigns;
    if (staleProjections.length) {
      this.logger(`[commit-writer] ${this.instanceId} 有 ${staleProjections.length} 个 campaign 投影 hash 不符（可重建/需重放）`);
    }
    if (!failures.length) return;
    const first = failures[0];
    const code = first.reason === "missing_object"
      ? "missing_object"
      : first.reason === "object_hash_mismatch"
        ? "object_hash_mismatch"
        : "ledger_corrupt";
    this.entries = []; // 坏链/坏证据下不保留可 append 的内存账本
    this.enterQuarantine(code, `账本引用的不可变对象不完整或不一致：${first.reason}`, {
      failures: failures.slice(0, 20),
      checkedObjects,
    });
  }

  // ------------------------------------------------------------------ 状态索引

  reconcileState() {
    const loaded = this.readStateDoc();
    let changed = false;
    let state;
    if (loaded.ok) {
      state = loaded.state;
    } else {
      state = emptyState(this.instanceId);
      changed = true;
      if (loaded.exists) {
        this.stateCorrupt = true;
        this.logger(`[commit-writer] ${this.instanceId} state.json 不可读，将先从 ledger 重建索引（原文件先备份）`);
      }
    }

    // 合并 ledger 里能证明的 campaign 摘要；不删除现有条目（旧格式/迁移数据可能没有 projection）。
    const rebuilt = new Map();
    for (const entry of this.entries) {
      const projection = entry?.payload?.projection;
      if (projection && projection.campaignId && isPlainObject(projection.state)) {
        // 墓碑 campaign 不参与索引回填；账本行保留（不删不改）。
        if (this.tombstoneIds.has(projection.campaignId)) continue;
        rebuilt.set(projection.campaignId, projection.state);
      }
    }
    // state 里已有的墓碑项直接移除（清理脚本可能只改了索引，或快照仍在）。
    for (const campaignId of Object.keys(state.campaigns)) {
      if (this.tombstoneIds.has(campaignId)) {
        delete state.campaigns[campaignId];
        changed = true;
      }
    }
    for (const [campaignId, summary] of rebuilt) {
      if (!state.campaigns[campaignId]) {
        state.campaigns[campaignId] = summary;
        changed = true;
      }
    }
    const head = this.head();
    if (state.head !== head || state.seq !== this.entries.length) {
      state.head = head;
      state.seq = this.entries.length;
      changed = true;
    }
    this.state = state;
    if (!changed) return;
    if (this.stateCorrupt) this.backupCorruptState();
    this.saveState({
      ...state,
      version: STATE_VERSION,
      instanceId: this.instanceId,
      updatedAt: isoFromNow(this.now),
    });
  }

  readStateDoc() {
    if (!this.io.existsSync(this.statePath)) {
      return { ok: false, exists: false, state: null };
    }
    try {
      const parsed = JSON.parse(this.io.readFileSync(this.statePath, "utf8"));
      if (!isPlainObject(parsed) || !isPlainObject(parsed.campaigns)) {
        return { ok: false, exists: true, state: null };
      }
      return {
        ok: true,
        exists: true,
        state: {
          ...parsed,
          version: parsed.version ?? STATE_VERSION,
          indexVersion: parsed.indexVersion ?? null,
          instanceId: parsed.instanceId || this.instanceId,
          campaigns: parsed.campaigns,
          head: parsed.head || "",
          seq: parsed.seq || 0,
        },
      };
    } catch {
      return { ok: false, exists: true, state: null };
    }
  }

  /**
   * 用 campaigns/<id>.json 快照重建索引摘要（state.json indexVersion=2）。
   *
   * - 每条摘要都走 `campaignSummary` 全量重算，所以旧索引缺 supervisor/status/
   *   updatedAt/units/tokens 时会被补齐，而不是只补缺失 id；
   * - 快照文件缺失的旧条目保留原摘要（fail-closed：不删已有索引），并在返回值
   *   `missingSnapshots` 里报出；
   * - 只读实例（quarantine/锁被占）只更新内存投影，不写盘。
   */
  refreshIndex({ persist = true } = {}) {
    const previous = isPlainObject(this.state?.campaigns) ? this.state.campaigns : {};
    const next = {};
    const missingSnapshots = [];
    let scanned = 0;
    let backfilled = 0;
    for (const fileName of this.listCampaignFiles()) {
      const campaignId = fileName.slice(0, -".json".length);
      // 墓碑快照不扫描、不计入 scanned，也不写入 next；快照文件本身保留。
      if (this.tombstoneIds.has(campaignId)) continue;
      const campaign = this.readJsonObject(join(this.campaignsDir, fileName));
      if (!isPlainObject(campaign)) {
        missingSnapshots.push(campaignId);
        continue;
      }
      scanned += 1;
      const summary = campaignSummary(campaign);
      const existing = previous[campaignId];
      if (existing) {
        // 保留旧索引里快照推导不出的附加字段（不覆盖、不删除）。
        for (const [key, value] of Object.entries(existing)) {
          if (summary[key] === undefined) summary[key] = value;
        }
        if (indexNeedsBackfill(existing)) backfilled += 1;
      }
      next[campaignId] = summary;
    }
    for (const [campaignId, summary] of Object.entries(previous)) {
      if (next[campaignId] === undefined) {
        // 墓碑 id 不得从旧索引保留，也不报 missingSnapshots（尤其只读 quarantine 分支）。
        if (this.tombstoneIds.has(campaignId)) continue;
        next[campaignId] = summary;
        if (!missingSnapshots.includes(campaignId)) missingSnapshots.push(campaignId);
      }
    }
    const changed = previousIndexChanged(previous, next) || this.state?.indexVersion !== STATE_INDEX_VERSION;
    this.state = { ...this.state, campaigns: next, indexVersion: STATE_INDEX_VERSION };
    let persisted = false;
    if (changed && persist && !this.readOnly) {
      this.saveState({ ...this.state, updatedAt: isoFromNow(this.now) });
      persisted = true;
    }
    if (backfilled > 0) {
      this.logger(`[commit-writer] ${this.instanceId} 索引回填 ${backfilled} 条（快照 ${scanned} 份，indexVersion=${STATE_INDEX_VERSION}，persisted=${persisted}）`);
    }
    return {
      indexVersion: STATE_INDEX_VERSION,
      campaigns: Object.keys(next).length,
      scanned,
      backfilled,
      missingSnapshots,
      changed,
      persisted,
    };
  }

  /** campaigns/ 下的快照文件名（只要 `<id>.json`，跳过临时/隐藏文件）。 */
  listCampaignFiles() {
    let names = [];
    try {
      names = this.io.readdirSync(this.campaignsDir) || [];
    } catch {
      return [];
    }
    return names
      .filter((name) => typeof name === "string" && name.endsWith(".json") && !name.startsWith(".") && !name.includes(".tmp-"))
      .sort();
  }

  saveState(state) {
    const doc = {
      version: STATE_VERSION,
      indexVersion: STATE_INDEX_VERSION,
      instanceId: this.instanceId,
      campaigns: state.campaigns ?? this.state.campaigns,
      updatedAt: state.updatedAt ?? this.state.updatedAt ?? isoFromNow(this.now),
      head: state.head ?? this.head(),
      seq: state.seq ?? this.entries.length,
    };
    this.atomicWriteText(this.statePath, `${JSON.stringify(doc, null, 2)}\n`, 0o600);
    this.state = doc;
    return doc;
  }

  backupCorruptState() {
    if (this.corruptStateBackedUp) return;
    this.corruptStateBackedUp = true;
    try {
      if (!this.io.existsSync(this.statePath)) return;
      const target = join(this.instanceDir, `state.corrupt-${Date.now()}.json`);
      this.io.copyFileSync(this.statePath, target);
      if (typeof this.io.chmodSync === "function") this.io.chmodSync(target, 0o600);
      this.logger(`[commit-writer] 已备份损坏的 state.json 到 ${target}`);
    } catch (error) {
      this.logger(`[commit-writer] 备份损坏 state.json 失败：${String(error?.message || error)}`);
    }
  }

  archiveResolvedQuarantine() {
    if (!this.io.existsSync(this.quarantinePath)) return;
    const target = join(this.instanceDir, `quarantine.resolved-${Date.now()}.json`);
    try {
      this.io.renameSync(this.quarantinePath, target);
      this.logger(`[commit-writer] ${this.instanceId} 账本已恢复，旧 quarantine marker 归档到 ${target}`);
    } catch (error) {
      this.logger(`[commit-writer] 归档 quarantine marker 失败：${String(error?.message || error)}`);
    }
  }

  // ------------------------------------------------------------------ 提交实现

  requireWritable(action) {
    if (this.closed) {
      throw new CommitError("writer_closed", `CommitWriter 已 close()，禁止 ${action}`, { step: "guard" });
    }
    if (!this.initialized) {
      throw new CommitError("writer_not_initialized", `CommitWriter 尚未 init()，禁止 ${action}`, { step: "guard" });
    }
    if (this.readOnly) {
      throw new QuarantineError({ ...this.quarantine, instanceId: this.instanceId }, action);
    }
  }

  prepareCommit(input) {
    if (!isPlainObject(input)) {
      throw new CommitError("invalid_options", "commit(input) 的 input 必须是对象", { step: "validate" });
    }
    const campaignId = input.campaignId;
    assertSafeId(campaignId, "campaignId");
    // 墓碑 campaign 一律拒绝新提交与幂等重放（必须在写不可变对象/ledger 之前失败）。
    if (this.tombstoneIds.has(campaignId)) {
      throw new CommitError("campaign_tombstoned", `campaign ${campaignId} 已在墓碑清单中，禁止提交`, {
        step: "validate",
        field: "campaignId",
        campaignId,
        tombstonesPath: this.tombstonesPath,
      });
    }
    const kind = input.kind === undefined ? "commit.applied" : input.kind;
    if (typeof kind !== "string" || !KIND_RE.test(kind)) {
      throw new CommitError("invalid_kind", "kind 必须形如 [a-z][a-z0-9_.-]{0,63}", { step: "validate", field: "kind", value: kind });
    }
    let idempotencyKey = null;
    if (input.idempotencyKey !== undefined && input.idempotencyKey !== null) {
      idempotencyKey = assertSafeId(input.idempotencyKey, "idempotencyKey");
    }

    let payload = {};
    if (input.payload !== undefined && input.payload !== null) {
      payload = cloneJsonValue(input.payload, "payload", { requireObject: true });
    }
    for (const reserved of ["objects", "projection", "commitId", "idempotencyKey"]) {
      if (Object.prototype.hasOwnProperty.call(payload, reserved)) {
        throw new CommitError("invalid_payload", `payload 不能包含保留字段 ${reserved}`, { step: "validate", field: reserved });
      }
    }

    if (idempotencyKey) {
      const previous = this.entries.find((entry) => entry?.payload?.idempotencyKey === idempotencyKey) || null;
      if (previous) {
        if (previous.campaignId !== campaignId) {
          throw new CommitError("idempotency_conflict", `idempotencyKey ${idempotencyKey} 已用于 campaign ${previous.campaignId}`, {
            step: "validate",
            idempotencyKey,
            existingCampaignId: previous.campaignId,
          });
        }
        return { replayed: true, campaignId, idempotencyKey, result: this.buildReplayResult(previous) };
      }
    }

    const at = isoFromNow(this.now);
    const specs = input.objects === undefined || input.objects === null ? [] : input.objects;
    if (!Array.isArray(specs)) {
      throw new CommitError("invalid_options", "objects 必须是数组", { step: "validate", field: "objects" });
    }
    const seen = new Set();
    const objects = specs.map((spec, index) => {
      const field = `objects[${index}]`;
      if (!isPlainObject(spec)) throw new CommitError("invalid_object", `${field} 必须是对象`, { step: "validate", field });
      const objectKind = spec.kind;
      if (!OBJECT_KINDS.has(objectKind)) {
        throw new CommitError("invalid_kind", `${field}.kind 只允许 revision/result/blob`, { step: "validate", field: `${field}.kind`, value: objectKind });
      }
      let path = null;
      if (objectKind === "revision") {
        assertRevisionId(spec.executionRevision, `${field}.executionRevision`);
        path = posix.join("campaigns", campaignId, "revisions", `${spec.executionRevision}.json`);
      } else if (objectKind === "result") {
        assertSafeId(spec.nodeId, `${field}.nodeId`);
        assertSafeId(spec.attemptId, `${field}.attemptId`);
        path = posix.join("campaigns", campaignId, "results", spec.nodeId, `${spec.attemptId}.json`);
      }

      const text = contentText(spec.content, `${field}.content`);
      const hash = sha256(text);
      if (spec.hash !== undefined && spec.hash !== null) {
        assertHash(spec.hash, `${field}.hash`);
        if (spec.hash !== hash) {
          throw new CommitError("hash_mismatch", `${field}.hash 与内容 sha256 不符`, {
            step: "validate",
            field: `${field}.hash`,
            claimed: spec.hash,
            actual: hash,
          });
        }
      }
      if (objectKind === "blob") path = posix.join("blobs", "sha256", `${hash}.json`);
      if (spec.path !== undefined && spec.path !== null) {
        const given = assertSafeRelativePath(spec.path, `${field}.path`);
        if (path !== null && given !== path) {
          throw new CommitError("path_mismatch", `${field}.path 与派生路径不一致`, {
            step: "validate",
            field: `${field}.path`,
            expected: path,
            actual: given,
          });
        }
        path = given;
      }
      if (!path) throw new CommitError("invalid_path", `${field} 缺 path`, { step: "validate", field: `${field}.path` });
      if (seen.has(path)) {
        throw new CommitError("duplicate_object", `同一次提交里出现重复对象路径 ${path}`, { step: "validate", field: `${field}.path`, path });
      }
      seen.add(path);
      return {
        kind: objectKind,
        path,
        abs: this.resolveObjectPath(path),
        text,
        hash,
        bytes: Buffer.byteLength(text, "utf8"),
        existing: false,
        created: false,
      };
    });

    let projection = null;
    if (input.projection !== undefined && input.projection !== null) {
      if (!isPlainObject(input.projection)) {
        throw new CommitError("invalid_projection", "projection 必须是对象", { step: "validate", field: "projection" });
      }
      const hasCampaign = input.projection.campaign !== undefined && input.projection.campaign !== null;
      const hasState = input.projection.state !== undefined && input.projection.state !== null;
      if (!hasCampaign && !hasState) {
        throw new CommitError("invalid_projection", "projection 至少要提供 campaign 或 state", { step: "validate", field: "projection" });
      }
      let campaign = null;
      let campaignText = null;
      let campaignHash = null;
      if (hasCampaign) {
        campaign = cloneJsonValue(input.projection.campaign, "projection.campaign", { requireObject: true });
        if (campaign.id !== undefined && campaign.id !== null && campaign.id !== campaignId) {
          throw new CommitError("projection_mismatch", `projection.campaign.id (${campaign.id}) 与 campaignId (${campaignId}) 不一致`, {
            step: "validate",
            field: "projection.campaign.id",
          });
        }
        campaign.id = campaignId;
        campaign.updatedAt = at;
        campaignText = `${JSON.stringify(campaign, null, 2)}\n`;
        campaignHash = sha256(campaignText);
      }
      let stateEntry = null;
      if (hasState) {
        stateEntry = cloneJsonValue(input.projection.state, "projection.state", { requireObject: true });
      } else {
        stateEntry = campaignSummary(campaign);
      }
      const campaignPath = posix.join("campaigns", `${campaignId}.json`);
      projection = {
        campaign,
        campaignPath,
        campaignText,
        campaignHash,
        campaignBytes: campaignText === null ? 0 : Buffer.byteLength(campaignText, "utf8"),
        stateEntry,
      };
    }

    const commitId = `cm_${randomBytes(8).toString("hex")}`;
    const ledgerPayload = {
      ...payload,
      commitId,
      objects: objects.map(({ kind: objectKind, path, hash, bytes }) => ({ kind: objectKind, path, hash, bytes })),
      projection: projection
        ? {
          campaignId,
          campaign: projection.campaign
            ? { path: projection.campaignPath, hash: projection.campaignHash, bytes: projection.campaignBytes }
            : null,
          state: projection.stateEntry,
        }
        : null,
      ...(idempotencyKey ? { idempotencyKey } : {}),
    };

    return {
      replayed: false,
      campaignId,
      kind,
      at,
      idempotencyKey,
      commitId,
      objects,
      projection,
      payload: ledgerPayload,
    };
  }

  writeObjects(plan, created) {
    // 预检已有对象：相同视为幂等重试；不同则不可变冲突，绝不覆盖。
    for (const object of plan.objects) {
      if (!this.io.existsSync(object.abs)) continue;
      let existing;
      try {
        existing = this.io.readFileSync(object.abs, "utf8");
      } catch (error) {
        throw new CommitError("object_read_failed", `读取已有对象失败 ${object.path}：${String(error?.message || error)}`, {
          step: 2,
          path: object.path,
        });
      }
      const actual = sha256(existing);
      if (actual !== object.hash || Buffer.byteLength(existing, "utf8") !== object.bytes) {
        if (object.kind === "blob") {
          this.enterQuarantine("object_hash_mismatch", `内容寻址 blob 损坏：${object.path}`, {
            path: object.path,
            expected: object.hash,
            actual,
          });
          throw new QuarantineError({ ...this.quarantine, instanceId: this.instanceId }, "commit");
        }
        throw new CommitError("object_conflict", `不可变对象已存在且内容不同：${object.path}`, {
          step: 2,
          path: object.path,
          expected: object.hash,
          actual,
        });
      }
      object.existing = true;
    }

    try {
      for (const object of plan.objects) {
        if (object.existing) continue;
        this.atomicWriteText(object.abs, object.text, 0o600);
        object.created = true;
        created.push(object.abs);
      }
    } catch (error) {
      this.rollbackCreated(created);
      throw new CommitError(
        "object_write_failed",
        `第 2 步写不可变对象失败：${String(error?.message || error)}`,
        { step: 2, createdRolledBack: created.length, cause: String(error?.message || error) },
      );
    }
  }

  rollbackCreated(created) {
    for (const path of created.reverse()) {
      try {
        this.io.rmSync(path, { force: true });
      } catch (error) {
        this.logger(`[commit-writer] 回滚未提交对象失败 ${path}：${String(error?.message || error)}`);
      }
    }
  }

  appendEntry(plan) {
    const entry = {
      seq: this.entries.length + 1,
      at: plan.at,
      kind: plan.kind,
      campaignId: plan.campaignId,
      payload: plan.payload,
      prevHash: this.head(),
    };
    entry.hash = entryHashOf(entry);
    const line = `${JSON.stringify(entry)}\n`;
    let before = 0;
    const existed = this.io.existsSync(this.ledgerPath);
    try {
      if (existed) before = this.io.statSync(this.ledgerPath).size;
      else this.io.writeFileSync(this.ledgerPath, "", { encoding: "utf8", mode: 0o600 });
      this.io.appendFileSync(this.ledgerPath, line, { encoding: "utf8" });
      const after = this.io.statSync(this.ledgerPath).size;
      const expectedAfter = before + Buffer.byteLength(line, "utf8");
      if (after !== expectedAfter) {
        throw new Error(`账本大小不符：期望 ${expectedAfter}，实际 ${after}`);
      }
      if (typeof this.io.chmodSync === "function") this.io.chmodSync(this.ledgerPath, 0o600);
    } catch (error) {
      let truncated = false;
      try {
        if (typeof this.io.truncateSync === "function") {
          this.io.truncateSync(this.ledgerPath, before);
          truncated = true;
        }
      } catch (truncateError) {
        this.logger(`[commit-writer] 账本 append 失败后截断也失败：${String(truncateError?.message || truncateError)}`);
      }
      if (!truncated) {
        this.enterQuarantine("ledger_write_failed", `账本 append 失败且无法回滚：${String(error?.message || error)}`, {
          seq: entry.seq,
        });
      }
      throw new CommitError(
        "ledger_append_failed",
        `第 3 步 append ledger 失败，提交未完成：${String(error?.message || error)}`,
        {
          step: 3,
          seq: entry.seq,
          truncated,
          uncommitted: plan.objects.filter((object) => object.created).map((object) => object.path),
          cause: String(error?.message || error),
        },
      );
    }
    this.entries.push(entry);
    return entry;
  }

  writeProjection(plan, entry) {
    if (this.stateCorrupt) this.backupCorruptState();
    const nextCampaigns = { ...this.state.campaigns };
    let campaignPath = null;
    if (plan.projection) {
      campaignPath = plan.projection.campaignPath;
      // 先写可变 campaign 投影，再写 state.json 索引：任何一步失败都可由 ledger 重建。
      if (plan.projection.campaignText !== null) {
        this.atomicWriteText(this.resolveObjectPath(campaignPath), plan.projection.campaignText, 0o600);
      }
      // 摘要以写入的 campaign 快照为准：supervisor/status/updatedAt/units/tokens
      // 一律从快照重算，调用方给的 stateEntry 只用来补充快照推导不出的字段。
      const stateEntry = plan.projection.campaign
        ? { ...(plan.projection.stateEntry || {}), ...campaignSummary(plan.projection.campaign) }
        : plan.projection.stateEntry;
      nextCampaigns[plan.campaignId] = stateEntry;
    }
    const doc = {
      version: STATE_VERSION,
      indexVersion: STATE_INDEX_VERSION,
      instanceId: this.instanceId,
      campaigns: nextCampaigns,
      updatedAt: plan.at,
      head: entry.hash,
      seq: entry.seq,
    };
    this.atomicWriteText(this.statePath, `${JSON.stringify(doc, null, 2)}\n`, 0o600);
    this.state = doc;
    this.projectionDirty = false;
    return { campaignPath, statePath: this.statePath };
  }

  buildResult(plan, entry, replayed) {
    return {
      committed: true,
      replayed,
      campaignId: plan.campaignId,
      seq: entry.seq,
      head: entry.hash,
      committedAt: entry.at,
      objects: plan.objects.map(({ kind, path, hash, bytes }) => ({ kind, path, hash, bytes })),
      projection: plan.projection
        ? { campaignPath: plan.projection.campaignPath, statePath: this.statePath }
        : null,
      entry,
    };
  }

  buildReplayResult(entry) {
    const objects = Array.isArray(entry.payload?.objects) ? entry.payload.objects.map((object) => ({ ...object })) : [];
    const projection = entry.payload?.projection
      ? {
        campaignPath: entry.payload.projection.campaign?.path || posix.join("campaigns", `${entry.campaignId}.json`),
        statePath: this.statePath,
      }
      : null;
    return {
      committed: true,
      replayed: true,
      campaignId: entry.campaignId,
      seq: entry.seq,
      head: entry.hash,
      committedAt: entry.at,
      objects,
      projection,
      entry,
    };
  }

  emitCommitted(result) {
    for (const listener of [...this.listeners]) {
      try {
        listener(result);
      } catch (error) {
        this.logger(`[commit-writer] onCommitted 回调失败（已提交事务不回滚）：${String(error?.message || error)}`);
      }
    }
  }

  // ------------------------------------------------------------------ quarantine

  enterQuarantine(code, reason, details = {}) {
    if (this.quarantine) return this.quarantine;
    this.readOnly = true;
    let at;
    try {
      at = isoFromNow(this.now);
    } catch {
      at = new Date().toISOString();
    }
    const marker = {
      version: COMMIT_WRITER_VERSION,
      instanceId: this.instanceId,
      code,
      reason: String(reason || code),
      at,
      head: this.head(),
      seq: this.entries.length,
      details: details || {},
    };
    this.quarantine = marker;
    this.logger(`[commit-writer] ${this.instanceId} 进入只读 quarantine：${code} — ${marker.reason}`);
    try {
      this.atomicWriteText(this.quarantinePath, `${JSON.stringify(marker, null, 2)}\n`, 0o600);
    } catch (error) {
      this.logger(`[commit-writer] 写 quarantine marker 失败：${String(error?.message || error)}`);
    }
    return marker;
  }

  // ------------------------------------------------------------------ 路径/IO

  resolveObjectPath(relPath) {
    const rel = assertSafeRelativePath(relPath, "path");
    const abs = resolve(this.instanceDir, ...rel.split("/"));
    const back = relative(this.instanceDir, abs);
    if (!back || back.startsWith("..") || isAbsolute(back) || back.split(/[\\/]/).includes("..")) {
      throw new CommitError("invalid_path", `路径逃出实例目录：${relPath}`, { field: "path", path: relPath });
    }
    return abs;
  }

  atomicWriteText(path, text, mode = 0o600) {
    const dir = dirname(path);
    this.mkdirp(dir);
    const tmp = `${path}.tmp-${process.pid}-${randomBytes(4).toString("hex")}`;
    try {
      this.io.writeFileSync(tmp, text, { encoding: "utf8", mode });
      if (typeof this.io.chmodSync === "function") this.io.chmodSync(tmp, mode);
      this.io.renameSync(tmp, path);
    } catch (error) {
      try {
        this.io.rmSync(tmp, { force: true });
      } catch {
        /* 孤立 tmp 可清理，不掩盖原始错误 */
      }
      throw error;
    }
  }

  readJsonObject(path) {
    if (!this.io.existsSync(path)) return null;
    try {
      return JSON.parse(this.io.readFileSync(path, "utf8"));
    } catch (error) {
      this.logger(`[commit-writer] 读取 ${path} 失败：${String(error?.message || error)}`);
      return null;
    }
  }
}
