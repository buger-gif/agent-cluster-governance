/**
 * capacity.js — 跨 campaign 的全局容量调度器（CapacityScheduler）。
 *
 * 设计目标（spec 0003 §7.1 P0-6）：profile.concurrency 只约束单个 campaign，
 * maxActiveSessions 是另一套上限，多 campaign 并行时会各自放行、总量超过
 * effectiveK。本模块提供唯一的内存调度器，把「全局有效容量」收敛到一个地方：
 *
 *   - 总量上限：min(effectiveK, hostSessions)
 *   - 每 campaign 上限：perCampaign
 *   - 每模型上限：perModel（modelKey === null 时不计入模型维度）
 *   - count 表示一次预留占用的槽位数（≥1 的安全整数），三个维度都按 count 累加
 *
 * 约束：
 * - 零第三方依赖、ESM；本文件甚至不需要任何 node: 内置模块；
 * - 不持有 timer、不真等待：排队只是一个未决 Promise，所有调度都在调用栈
 *   或 microtask 内完成；release/setLimit 是同步调度，授予的 Promise 随后 resolve；
 * - 不自动释放：reserve 成功后必须由调用方 release()；abort 只取消「排队中」
 *   的请求，已授予的 reservation 不会因为 signal abort 而自动归还槽位
 *   （否则底层 session 还在收尾时就会超额放行）；
 * - 单进程、单实例内存态：不做持久化，不跨进程协调（由 engine 的实例隔离保证）。
 *
 * 典型接线（runner/engine 在后续单元接入）：
 *
 *   const capacity = new CapacityScheduler({
 *     effectiveK: assertEffectiveK(capacity),       // 或 effectiveK(capacity)
 *     perCampaign: campaign.profile.concurrency,    // campaign maxParallel
 *     perModel: model.maxParallel ?? Infinity,      // 模型维度上限
 *     hostSessions: config.maxActiveSessions,       // DSH 宿主 session 上限
 *   });
 *
 *   const slot = await capacity.reserve({
 *     campaignId, role, modelKey, count: 1, signal: campaign.signal,
 *   });
 *   try {
 *     await runner.execute(...);
 *   } finally {
 *     slot.release();                               // 幂等；abort 路径也必须归还
 *   }
 */

/** setLimit 接受的 limit 名称（与 constructor 的 limit 字段一致）。 */
export const CAPACITY_LIMIT_NAMES = Object.freeze([
  "effectiveK",
  "perCampaign",
  "perModel",
  "hostSessions",
]);

/** 错误码到 HTTP 语义状态的映射：aborted=409，invalid=422。 */
export const CAPACITY_ERROR_STATUS = Object.freeze({
  capacity_aborted: 409,
  capacity_invalid: 422,
});

/**
 * 容量调度错误。
 * - code='capacity_aborted'（status 409）：排队请求被 AbortSignal 或 dispose 取消；
 * - code='capacity_invalid'（status 422）：构造参数、reserve 参数或 setLimit 参数非法，
 *   或调度器已 dispose 后仍尝试新建预留。
 */
export class CapacityError extends Error {
  constructor(code, message, details = null) {
    const status = CAPACITY_ERROR_STATUS[code];
    if (!status) throw new TypeError(`unknown CapacityError code: ${code}`);
    super(message || code);
    this.name = "CapacityError";
    this.code = code;
    this.status = status;
    if (details !== null) this.details = details;
  }
}

/** 非法参数统一构造器：422 + 字段定位。 */
function invalid(field, reason) {
  return new CapacityError("capacity_invalid", `invalid ${field}: ${reason}`, { field, reason });
}

function aborted(message) {
  return new CapacityError("capacity_aborted", message);
}

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/**
 * limit 校验：effectiveK 必须是有限非负整数（constructor 另要求 ≥1）；
 * 其余三个维度允许 Infinity 表示「不设上限」。
 */
function assertLimit(name, value, { allowInfinity = true, min = 0 } = {}) {
  if (allowInfinity && value === Infinity) return Infinity;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min) {
    throw invalid(name, `must be a safe integer >= ${min}${allowInfinity ? " or Infinity" : ""}`);
  }
  return value;
}

/** campaignId / role / modelKey 的标识符校验：非空字符串，不带控制字符，长度受限。 */
function assertIdentifier(field, value, maxLength) {
  if (typeof value !== "string" || value.length === 0) {
    throw invalid(field, "must be a non-empty string");
  }
  if (value.length > maxLength) {
    throw invalid(field, `must be at most ${maxLength} characters`);
  }
  if (/[\u0000-\u001f\u007f]/.test(value)) {
    throw invalid(field, "must not contain control characters");
  }
  if (value.trim().length === 0) {
    throw invalid(field, "must not be blank");
  }
  return value;
}

/** AbortSignal 的最小结构校验（Node 原生信号满足；只要求 aborted + 监听器方法）。 */
function assertSignal(signal) {
  if (signal === undefined || signal === null) return null;
  if (typeof signal !== "object"
    || typeof signal.aborted !== "boolean"
    || typeof signal.addEventListener !== "function"
    || typeof signal.removeEventListener !== "function") {
    throw invalid("signal", "must be an AbortSignal");
  }
  return signal;
}

/**
 * 跨 campaign 全局容量调度器。
 *
 * 排队语义：
 * - 请求按 reserve 调用顺序进入 FIFO 队列；每次调度从队头向后扫描，
 *   授予所有当前「装得下」的请求，暂时装不下的请求保留原位（不会饿死，
 *   也绝不会让一个被 perCampaign 卡住的队头阻塞其他 campaign 的空闲槽位）。
 * - 一个请求要同时满足：总量（min(effectiveK, hostSessions)）、本 campaign
 *   用量、本模型用量三个上限，才被授予；count 按整块占用，不拆分。
 * - 授予是「先更新计数，再 resolve」；因此 await 返回后 snapshot 一致。
 * - release 同步归还槽位并立即重新扫描队列；排队 Promise 在随后的 microtask
 *   resolve，不依赖任何 timer。
 */
export class CapacityScheduler {
  constructor({
    effectiveK,
    perCampaign = Infinity,
    perModel = Infinity,
    hostSessions = Infinity,
    now = () => Date.now(),
  } = {}) {
    if (typeof now !== "function") throw invalid("now", "must be a function");
    if (typeof effectiveK !== "number" || !Number.isSafeInteger(effectiveK) || effectiveK < 1) {
      throw invalid("effectiveK", "must be a safe integer >= 1");
    }
    this._limits = Object.freeze({
      effectiveK,
      perCampaign: assertLimit("perCampaign", perCampaign),
      perModel: assertLimit("perModel", perModel),
      hostSessions: assertLimit("hostSessions", hostSessions),
    });
    this._now = now;
    this._disposed = false;

    /** @type {Map<string, {id:string,campaignId:string,role:string,modelKey:string|null,count:number,grantedAt:number}>} */
    this._reservations = new Map();
    /** @type {Array<object>} 尚未授予的排队请求（FIFO）。 */
    this._queue = [];
    this._inUse = 0;
    this._byCampaign = new Map();
    this._byModel = new Map();
    this._nextId = 1;
  }

  /**
   * 申请 count 个槽位；容量不足时返回一个排队中的 Promise，直到被授予、
   * 被 signal abort（reject capacity_aborted）或 dispose（同前）。
   *
   * 成功时 resolve {id, campaignId, role, modelKey, count, grantedAt, release()}；
   * release() 幂等，可安全重复调用。signal 只覆盖「排队期」，授予后不会再
   * 自动释放（调用方必须在 finally 中 release，abort 路径也一样）。
   */
  async reserve(options = {}) {
    if (this._disposed) throw invalid("scheduler", "disposed; no new reservations");
    if (!isPlainObject(options)) throw invalid("options", "must be an object");

    const { campaignId, role, modelKey = null, count = 1, signal = null } = options;
    const campaign = assertIdentifier("campaignId", campaignId, 128);
    const roleId = assertIdentifier("role", role, 64);
    const model = modelKey === null ? null : assertIdentifier("modelKey", modelKey, 200);
    if (typeof count !== "number" || !Number.isSafeInteger(count) || count < 1) {
      throw invalid("count", "must be a safe integer >= 1");
    }
    const abortSignal = assertSignal(signal);
    if (abortSignal?.aborted) throw aborted("signal already aborted; reservation not created");

    return new Promise((resolve, reject) => {
      const entry = {
        id: `rsv_${this._nextId++}`,
        campaignId: campaign,
        role: roleId,
        modelKey: model,
        count,
        signal: abortSignal,
        onAbort: null,
        settled: false,
        queuedAt: this._now(),
        resolve,
        reject,
      };
      if (abortSignal) {
        entry.onAbort = () => this._abortQueued(entry);
        abortSignal.addEventListener("abort", entry.onAbort, { once: true });
      }
      this._queue.push(entry);
      this._schedule();
    });
  }

  /** 归还一个预留；幂等：未知/已释放的 id 返回 false，重复调用不改变任何计数。 */
  release(id) {
    const record = this._reservations.get(id);
    if (!record) return false;
    this._reservations.delete(id);
    this._inUse = Math.max(0, this._inUse - record.count);
    this._decrement(this._byCampaign, record.campaignId, record.count);
    if (record.modelKey !== null) this._decrement(this._byModel, record.modelKey, record.count);
    this._schedule();
    return true;
  }

  /**
   * 调整单个上限。校验非负整数（effectiveK 必须有限；其余允许 Infinity）。
   * 调低不驱逐已占用：只影响之后的新预留和排队者，已授予的 reservation 保持原样。
   * 返回调整后的 snapshot。
   */
  setLimit(name, value) {
    if (this._disposed) throw invalid("scheduler", "disposed; limits are frozen");
    if (!CAPACITY_LIMIT_NAMES.includes(name)) {
      throw invalid("limit", `unknown limit ${JSON.stringify(String(name))}`);
    }
    if (name === "effectiveK") {
      if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
        throw invalid("effectiveK", "must be a safe integer >= 0");
      }
    } else {
      assertLimit(name, value);
    }
    this._limits = Object.freeze({ ...this._limits, [name]: value });
    this._schedule();
    return this.snapshot();
  }

  /** 只读投影：计数、排队数、当前上限；byCampaign/byModel 只列非零项。 */
  snapshot() {
    return {
      inUse: this._inUse,
      byCampaign: this._record(this._byCampaign),
      byModel: this._record(this._byModel),
      queued: this._queue.length,
      effectiveK: this._limits.effectiveK,
      limits: {
        effectiveK: this._limits.effectiveK,
        perCampaign: this._limits.perCampaign,
        perModel: this._limits.perModel,
        hostSessions: this._limits.hostSessions,
      },
    };
  }

  /** UI 兼容别名。 */
  stats() {
    return this.snapshot();
  }

  /**
   * 关闭调度器：拒绝所有排队请求（capacity_aborted），清空全部占用与内部表。
   * 之后 reserve 一律 capacity_invalid，setLimit 拒绝；release 变为幂等 no-op。
   * 已授予的 reservation 不会被异步通知（调用方可能已经在 teardown 中），
   * 但它们的 release() 不会再改变状态。返回被拒绝的排队请求数。
   */
  dispose() {
    if (this._disposed) return 0;
    this._disposed = true;

    const queued = this._queue.splice(0);
    for (const entry of queued) {
      this._rejectEntry(entry, aborted("scheduler disposed; queued reservation cancelled"));
    }
    this._reservations.clear();
    this._inUse = 0;
    this._byCampaign.clear();
    this._byModel.clear();
    return queued.length;
  }

  // ---------------------------------------------------------------------------
  // 内部：调度与账目
  // ---------------------------------------------------------------------------

  /** 当前总量上限：effectiveK 与 hostSessions 取 min（P0-6 的「宿主 session 上限」）。 */
  _totalCap() {
    return Math.min(this._limits.effectiveK, this._limits.hostSessions);
  }

  /** 该请求是否同时满足总量 / campaign / model 三个上限（按整块 count 判断）。 */
  _fits(entry) {
    if (this._inUse + entry.count > this._totalCap()) return false;
    const campaignUse = this._byCampaign.get(entry.campaignId) || 0;
    if (campaignUse + entry.count > this._limits.perCampaign) return false;
    if (entry.modelKey !== null) {
      const modelUse = this._byModel.get(entry.modelKey) || 0;
      if (modelUse + entry.count > this._limits.perModel) return false;
    }
    return true;
  }

  /**
   * 同步调度：从队头向后扫描，授予所有当前可行的请求，暂时不可行的留在原位。
   * 授予 = 先记账、再 detach abort 监听、最后 resolve（调用方在 microtask 恢复）。
   */
  _schedule() {
    if (this._disposed) return;
    let index = 0;
    while (index < this._queue.length) {
      const entry = this._queue[index];
      if (entry.settled) {
        this._queue.splice(index, 1);
        continue;
      }
      if (entry.signal?.aborted) {
        this._queue.splice(index, 1);
        this._rejectEntry(entry, aborted("signal aborted while queued"));
        continue;
      }
      if (!this._fits(entry)) {
        index += 1;
        continue;
      }
      this._queue.splice(index, 1);
      this._grant(entry);
    }
  }

  _grant(entry) {
    entry.settled = true;
    this._detachAbort(entry);
    this._inUse += entry.count;
    this._add(this._byCampaign, entry.campaignId, entry.count);
    if (entry.modelKey !== null) this._add(this._byModel, entry.modelKey, entry.count);

    const record = {
      id: entry.id,
      campaignId: entry.campaignId,
      role: entry.role,
      modelKey: entry.modelKey,
      count: entry.count,
      grantedAt: this._now(),
    };
    this._reservations.set(entry.id, record);

    const reservation = Object.freeze({
      id: record.id,
      campaignId: record.campaignId,
      role: record.role,
      modelKey: record.modelKey,
      count: record.count,
      grantedAt: record.grantedAt,
      release: () => this.release(record.id),
    });
    entry.resolve(reservation);
  }

  _abortQueued(entry) {
    if (entry.settled) return;
    const index = this._queue.indexOf(entry);
    if (index === -1) return;
    this._queue.splice(index, 1);
    this._rejectEntry(entry, aborted("queued reservation aborted"));
    // 取消不释放任何槽位；重新扫一遍队列，避免极端情况下有可行请求被漏掉。
    this._schedule();
  }

  _rejectEntry(entry, error) {
    if (entry.settled) return;
    entry.settled = true;
    this._detachAbort(entry);
    entry.reject(error);
  }

  /** 授予后必须解除 abort 监听，避免调用方长期持有 signal 导致监听器泄漏。 */
  _detachAbort(entry) {
    if (entry.signal && entry.onAbort) {
      entry.signal.removeEventListener("abort", entry.onAbort);
      entry.onAbort = null;
    }
  }

  _add(map, key, amount) {
    map.set(key, (map.get(key) || 0) + amount);
  }

  _decrement(map, key, amount) {
    const next = (map.get(key) || 0) - amount;
    if (next > 0) map.set(key, next);
    else map.delete(key);
  }

  /** Map → 排序后的普通对象，保证 snapshot 可做确定性断言/JSON。 */
  _record(map) {
    const out = {};
    for (const key of [...map.keys()].sort()) out[key] = map.get(key);
    return out;
  }
}
