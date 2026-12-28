/**
 * supervisor.js — 可销毁的 tick 环 + 汇报投递状态机（spec 0002 §2/§6，spec 0003 §7.1 P0-5）。
 *
 * 为什么需要它：过去的无进度守卫挂在节点 Promise 返回上，真正挂起（等模型/等会话）时
 * 根本到不了；reportIntervalMs 只是节流，投递失败也没有可恢复的状态。本模块用注入的
 * 时钟/定时器独立驱动 heartbeat，由 engine 在 onTick 回调里做 digest/stall/deadline 判断；
 * ReportDelivery 把每次投递的 attempts/deliveryState/error 记成可查询记录，失败重试可见。
 *
 * 边界（评审口径）：
 * - 只使用 node: 内置；不 import engine/server/runner/panel；
 * - 无 I/O、无真实等待：now/setTimer/clearTimer 全部可注入，测试用假时钟推进；
 * - 不直接改 campaign：所有副作用经 onTick/onError/send 回调；
 * - dispose 后不残留 timer；start/tick 一律 fail-closed（抛 SupervisorError）。
 *
 * 用法：
 *   const supervisor = new Supervisor({ now, setTimer, clearTimer, onTick, onError });
 *   supervisor.start({ intervalMs: 30 * 60 * 1000 });
 *   supervisor.tick(now());              // 手动/测试驱动
 *   supervisor.stop();                   // 可重复、可再 start
 *   supervisor.dispose();                // 生命周期终点，timer 清空
 *
 *   const delivery = new ReportDelivery({ now, send: async (report) => {...} });
 *   const report = delivery.enqueue({ id, kind: "digest", text, campaignId });
 *   await delivery.attempt(report);      // 成功 delivered；失败 retrying/failed
 *   delivery.pending();                  // pending + retrying，供下一次 tick 重试
 */

export const MIN_INTERVAL_MS = 60 * 1000;
export const MAX_INTERVAL_MS = 24 * 60 * 60 * 1000;
export const MAX_ERROR_LENGTH = 500;
export const DEFAULT_MAX_ATTEMPTS = 3;
export const MAX_ATTEMPTS_LIMIT = 100;

/** Supervisor 的输入/生命周期错误：422=参数非法，409=已 dispose。 */
export class SupervisorError extends Error {
  constructor(code, message, status = 422) {
    super(message || code || "supervisor error");
    this.name = "SupervisorError";
    this.code = code || "supervisor_error";
    this.status = status === 409 ? 409 : 422;
  }
}

/** ReportDelivery 的输入/状态错误：404=记录不存在，409=状态冲突，422=参数非法。 */
export class ReportDeliveryError extends Error {
  constructor(code, message, status = 422) {
    super(message || code || "report delivery error");
    this.name = "ReportDeliveryError";
    this.code = code || "report_delivery_error";
    this.status = status === 404 || status === 409 ? status : 422;
  }
}

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function assertFunction(value, label) {
  if (typeof value !== "function") {
    throw new TypeError(`${label} 必须是函数`);
  }
  return value;
}

function hasControlChars(value) {
  return /[\u0000-\u001F\u007F]/.test(value);
}

function normalizeInterval(intervalMs) {
  if (typeof intervalMs !== "number" || !Number.isFinite(intervalMs) || !Number.isInteger(intervalMs)) {
    throw new SupervisorError(
      "invalid_interval",
      `intervalMs 必须是整数毫秒，收到 ${JSON.stringify(intervalMs)}`,
      422,
    );
  }
  if (intervalMs < MIN_INTERVAL_MS || intervalMs > MAX_INTERVAL_MS) {
    throw new SupervisorError(
      "invalid_interval",
      `intervalMs 必须在 ${MIN_INTERVAL_MS}..${MAX_INTERVAL_MS}（60s..24h）之间，收到 ${intervalMs}`,
      422,
    );
  }
  return intervalMs;
}

function assertEventTime(value) {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new SupervisorError(
      "invalid_tick_time",
      `tick(now) 需要有限数字毫秒时间，收到 ${JSON.stringify(value)}`,
      422,
    );
  }
  return value;
}

function truncateError(error) {
  let raw;
  if (error !== null && typeof error === "object" && "message" in error) {
    raw = error.message;
  } else {
    raw = error;
  }
  let text;
  if (typeof raw === "string") text = raw;
  else if (raw === null || raw === undefined) text = "unknown error";
  else text = String(raw);
  if (!text) text = "unknown error";
  return text.length > MAX_ERROR_LENGTH ? text.slice(0, MAX_ERROR_LENGTH) : text;
}

/**
 * 归一 send 回执：只有显式 `{ delivered: true }` 才算送达。
 *
 * 兼容：旧 send 回调不返回值（undefined）时仍按成功处理——既有宿主/测试的
 * `async () => {}` 依赖该契约；但一旦返回对象，就必须显式声明 delivered:true，
 * `{ skipped }` / `{ delivered:false }` / `{}` / null / 非对象一律按失败计入重试。
 * 这条规则是 W28 的核心：禁止再用「没抛错 = 送达」推断监工真的看到了汇报。
 */
function normalizeSendReceipt(receipt) {
  if (receipt === undefined) return { delivered: true, reason: null, legacy: true };
  if (receipt === null || typeof receipt !== "object" || Array.isArray(receipt)) {
    return {
      delivered: false,
      reason: "invalid_receipt",
      detail: `send 回执必须是对象，收到 ${receipt === null ? "null" : typeof receipt}`,
      legacy: false,
    };
  }
  if (receipt.delivered === true) return { delivered: true, reason: null, legacy: false };
  if (receipt.suppressed === true) {
    return { delivered: false, suppressed: true, reason: "projectOwner_stood_down", legacy: false };
  }
  const rawReason = typeof receipt.reason === "string" && receipt.reason.trim()
    ? receipt.reason
    : (typeof receipt.skipped === "string" && receipt.skipped.trim() ? receipt.skipped : "not_delivered");
  return {
    delivered: false,
    reason: rawReason.length > MAX_ERROR_LENGTH ? rawReason.slice(0, MAX_ERROR_LENGTH) : rawReason,
    legacy: false,
  };
}

/**
 * 可销毁 tick 环。
 *
 * tick 契约：每次 tick 只调用一次 onTick({now})，同步返回 {ticked:true, at}；
 * onTick 抛错（或返回 rejected Promise）交给 onError(error, {now})，循环不中断。
 * onError 自身抛错会被吞掉（记录在内部），以保证定时器链不会被错误处理器杀死。
 *
 * 调度语义：固定延迟 setTimeout（不是 setInterval），每次触发后按 intervalMs 再排。
 * start 重复调用幂等：已运行时不改变 intervalMs、不重复排 timer。
 * immediate=true 时 start 内同步 tick 一次，再排下一次。
 */
export class Supervisor {
  #now;
  #setTimer;
  #clearTimer;
  #onTick;
  #onError;
  #running = false;
  #intervalMs = null;
  #timer = null;
  #ticks = 0;
  #lastTickAt = null;
  #disposed = false;
  #lastError = null;
  #lastHandlerError = null;

  constructor({ now = () => Date.now(), setTimer = setTimeout, clearTimer = clearTimeout, onTick, onError } = {}) {
    this.#now = assertFunction(now, "Supervisor({ now })");
    this.#setTimer = assertFunction(setTimer, "Supervisor({ setTimer })");
    this.#clearTimer = assertFunction(clearTimer, "Supervisor({ clearTimer })");
    this.#onTick = onTick === undefined || onTick === null
      ? null
      : assertFunction(onTick, "Supervisor({ onTick })");
    this.#onError = onError === undefined || onError === null
      ? null
      : assertFunction(onError, "Supervisor({ onError })");
  }

  /**
   * 启动 tick 环。重复调用幂等；intervalMs 严格限制 60s..24h。
   * 返回启动后的 state() 快照。
   */
  start({ intervalMs, immediate = false } = {}) {
    if (this.#disposed) {
      throw new SupervisorError("supervisor_disposed", "Supervisor 已 dispose，不能再 start", 409);
    }
    // 幂等优先：已运行时重复 start 不重新配置、不重复排 timer（含无参 start()）。
    if (this.#running) return this.state();
    if (typeof immediate !== "boolean") {
      throw new SupervisorError("invalid_immediate", "immediate 必须是布尔值", 422);
    }
    const ms = normalizeInterval(intervalMs);

    const at = this.#now();
    if (typeof at !== "number" || !Number.isFinite(at)) {
      throw new SupervisorError("invalid_tick_time", "now() 必须返回有限数字毫秒时间", 422);
    }

    this.#running = true;
    this.#intervalMs = ms;
    if (immediate) {
      try {
        this.tick(at);
      } catch (error) {
        this.#running = false;
        this.#intervalMs = null;
        throw error;
      }
    }
    if (this.#running) {
      try {
        this.#schedule();
      } catch (error) {
        this.#running = false;
        throw error;
      }
    }
    return this.state();
  }

  /** 停止并清除当前 timer；幂等，可再次 start。dispose 后调用也安全。 */
  stop() {
    this.#running = false;
    const timer = this.#timer;
    this.#timer = null;
    if (timer !== null) {
      this.#clearTimer(timer);
    }
    return this.state();
  }

  /**
   * 执行一次 tick。at 缺省取注入的 now()。
   * 未 start 也可手动 tick（测试/补跑）；dispose 后抛 SupervisorError(409)。
   */
  tick(at = this.#now()) {
    if (this.#disposed) {
      throw new SupervisorError("supervisor_disposed", "Supervisor 已 dispose，不能再 tick", 409);
    }
    const when = assertEventTime(at);
    try {
      const result = this.#onTick ? this.#onTick({ now: when }) : undefined;
      if (result && typeof result.then === "function") {
        // onTick 允许 async：不 await（不依赖节点 Promise），但拒绝必须交给 onError，
        // 不能让 unhandledRejection 逃逸。
        Promise.resolve(result).catch((error) => {
          this.#lastError = error;
          this.#reportError(error, when);
        });
      }
    } catch (error) {
      this.#lastError = error;
      this.#reportError(error, when);
    } finally {
      this.#ticks += 1;
      this.#lastTickAt = when;
    }
    return { ticked: true, at: when };
  }

  /** 生命周期终点：stop + disposed 标记；重复调用幂等。 */
  dispose() {
    if (this.#disposed) return this.state();
    this.stop();
    this.#disposed = true;
    return this.state();
  }

  /** 对外只读快照（字段固定，供 engine/测试断言）。 */
  state() {
    return {
      running: this.#running,
      intervalMs: this.#intervalMs,
      ticks: this.#ticks,
      lastTickAt: this.#lastTickAt,
      disposed: this.#disposed,
    };
  }

  /** 最近一次 onTick/tick 的异常（只读调试用；不参与 state 契约）。 */
  lastError() {
    return this.#lastError;
  }

  /** 最近一次 onError 自身抛出的异常（只读调试用）。 */
  lastHandlerError() {
    return this.#lastHandlerError;
  }

  #schedule() {
    this.#timer = this.#setTimer(() => this.#onTimer(), this.#intervalMs);
  }

  #onTimer() {
    this.#timer = null;
    if (!this.#running) return;
    try {
      this.tick(this.#now());
    } catch (error) {
      this.#lastError = error;
      this.#reportError(error, null);
    }
    if (!this.#running) return;
    try {
      this.#schedule();
    } catch (error) {
      this.#lastError = error;
      this.#running = false;
      this.#reportError(error, null);
    }
  }

  #reportError(error, at) {
    if (!this.#onError) return;
    try {
      this.#onError(error, { now: at });
    } catch (handlerError) {
      // 错误处理器自身失败不得杀死心跳；记录以便调试，不向定时器回调外抛。
      this.#lastHandlerError = handlerError;
    }
  }
}

/**
 * 汇报投递状态机（campaign.reports 的 deliveryState/attempts/error 来源）。
 *
 * 状态迁移：
 *   enqueue → pending
 *   attempt 成功 → delivered（终止，不再 send）
 *   attempt 失败 → attempts+1；attempts>=maxAttempts → failed（终止）
 *                             否则 → retrying（pending() 可见，等下一次 attempt）
 *
 * 注意：attempts 只在失败时递增（按 P0-5 口径记录“失败次数”）；首次即成功为 0。
 * error 存异常文本并截断到 500 字符，绝不吞掉 send 的异常而不记录。
 * 同一 id 重复 enqueue 幂等返回已有记录（不覆盖），避免重放时重复建卡。
 */
export class ReportDelivery {
  #now;
  #maxAttempts;
  #send;
  #reports = new Map();
  #inflight = new Map();

  constructor({ now = () => Date.now(), maxAttempts = DEFAULT_MAX_ATTEMPTS, send } = {}) {
    this.#now = assertFunction(now, "ReportDelivery({ now })");
    this.#send = assertFunction(send, "ReportDelivery({ send })");
    if (!Number.isInteger(maxAttempts) || maxAttempts < 1 || maxAttempts > MAX_ATTEMPTS_LIMIT) {
      throw new ReportDeliveryError(
        "invalid_max_attempts",
        `maxAttempts 必须是 1..${MAX_ATTEMPTS_LIMIT} 的整数，收到 ${JSON.stringify(maxAttempts)}`,
        422,
      );
    }
    this.#maxAttempts = maxAttempts;
  }

  /** 登记一条待投递汇报；返回内部记录（attempt 会原地更新其状态）。 */
  enqueue({ id, kind, text, campaignId = null } = {}) {
    if (typeof id !== "string" || !id || id !== id.trim() || id.length > 200 || hasControlChars(id)) {
      throw new ReportDeliveryError("invalid_report_id", "report.id 必须是 1..200 位、无控制字符且首尾无空白的字符串", 422);
    }
    if (typeof kind !== "string" || !kind.trim() || kind.length > 64 || hasControlChars(kind)) {
      throw new ReportDeliveryError("invalid_report_kind", "report.kind 必须是 1..64 位非空字符串", 422);
    }
    if (typeof text !== "string" || !text.trim() || text.length > 4000) {
      throw new ReportDeliveryError("invalid_report_text", "report.text 必须是 1..4000 位非空字符串", 422);
    }
    if (campaignId !== null && campaignId !== undefined) {
      if (typeof campaignId !== "string" || !campaignId.trim() || campaignId.length > 200 || hasControlChars(campaignId)) {
        throw new ReportDeliveryError("invalid_campaign_id", "report.campaignId 必须是 null 或 1..200 位非空字符串", 422);
      }
    }
    const reportId = id;
    const existing = this.#reports.get(reportId);
    if (existing) return existing;

    const at = this.#isoNow();
    const report = {
      id: reportId,
      kind,
      text,
      campaignId: campaignId ?? null,
      attempts: 0,
      deliveryState: "pending",
      error: null,
      createdAt: at,
      updatedAt: at,
      deliveredAt: null,
    };
    this.#reports.set(reportId, report);
    return report;
  }

  /**
   * 重启恢复（a3 P1-1）：用持久化的 campaign.reports 重建未终态记录。
   * 只接受 pending/retrying；保留失败次数与最近错误，避免重启重置重试预算。
   * 同 id 已存在时返回原记录，绝不覆盖内存状态机；updatedAt 取当前时间，
   * 让恢复的 retrying 条目先经过一个退避窗口再重投。
   */
  restore({
    id, kind, text, campaignId = null,
    deliveryState, deliveryAttempts = 0, deliveryError = null,
  } = {}) {
    if (deliveryState !== "pending" && deliveryState !== "retrying") return null;
    const existing = this.get(id);
    if (existing) return existing;
    const report = this.enqueue({ id, kind, text, campaignId });
    report.deliveryState = deliveryState;
    report.attempts = Number.isInteger(deliveryAttempts) && deliveryAttempts >= 0 ? deliveryAttempts : 0;
    report.error = typeof deliveryError === "string" && deliveryError
      ? deliveryError.slice(0, MAX_ERROR_LENGTH)
      : null;
    if (report.error) report.deliveryReason = report.error;
    return report;
  }

  /** 按 id / 记录查询。 */
  get(reportOrId) {
    const id = typeof reportOrId === "string" ? reportOrId : reportOrId?.id;
    return typeof id === "string" ? this.#reports.get(id) ?? null : null;
  }

  /** 全部记录（按登记顺序）；返回内部记录，供 state 投影直接读取。 */
  list() {
    return [...this.#reports.values()];
  }

  /** 待重试集合：pending + retrying（failed/delivered 不在此列）。 */
  pending() {
    return this.list().filter((report) => report.deliveryState === "pending" || report.deliveryState === "retrying");
  }

  /**
   * W80：把一条待投递报告永久置为 suppressed（非失败终止态）。
   * 不改 attempts/退避；保留正文；delivered/failed 已是终态不覆盖。幂等。
   */
  suppress(reportOrId, reason = "projectOwner_stood_down") {
    const report = this.get(reportOrId);
    if (!report) return null;
    if (report.deliveryState === "delivered" || report.deliveryState === "failed") return report;
    if (report.deliveryState === "suppressed") return report;
    const at = this.#isoNow();
    report.deliveryState = "suppressed";
    report.deliveryReason = reason === null || reason === undefined ? "projectOwner_stood_down" : String(reason).slice(0, MAX_ERROR_LENGTH);
    report.updatedAt = at;
    return report;
  }

  /**
   * 尝试投递一次。send 抛错/reject 不向外抛，而是落成 retrying/failed + error 文本。
   * 已 delivered/failed 的记录是终止态：直接返回结果，不再调用 send。
   * 同一记录并发 attempt 会共享同一个 in-flight Promise，避免重复投递。
   */
  async attempt(reportOrId) {
    const report = this.get(reportOrId);
    if (!report) {
      const id = typeof reportOrId === "string" ? reportOrId : reportOrId?.id;
      throw new ReportDeliveryError("unknown_report", `未登记的汇报: ${String(id)}`, 404);
    }
    if (report.deliveryState === "delivered") {
      return {
        ok: true,
        delivered: true,
        state: "delivered",
        attempts: report.attempts,
        error: null,
        reason: null,
        report,
      };
    }
    if (report.deliveryState === "failed") {
      return {
        ok: false,
        delivered: false,
        state: "failed",
        attempts: report.attempts,
        error: report.error,
        reason: report.deliveryReason ?? null,
        report,
      };
    }
    if (report.deliveryState === "suppressed") {
      return {
        ok: false,
        delivered: false,
        state: "suppressed",
        attempts: report.attempts,
        error: null,
        reason: report.deliveryReason ?? "projectOwner_stood_down",
        report,
      };
    }
    const inflight = this.#inflight.get(report.id);
    if (inflight) return inflight;

    const task = this.#deliver(report).finally(() => {
      if (this.#inflight.get(report.id) === task) this.#inflight.delete(report.id);
    });
    this.#inflight.set(report.id, task);
    return task;
  }

  async #deliver(report) {
    let receipt;
    try {
      receipt = normalizeSendReceipt(
        await this.#send(report, { attempt: report.attempts + 1, maxAttempts: this.#maxAttempts }),
      );
    } catch (error) {
      return this.#fail(report, truncateError(error), null);
    }
    if (receipt.suppressed) {
      // W80：停机闸门返回的 suppressed 是终止态（不是投递失败）：不增 attempts、不排退避、不重试。
      const at = this.#isoNow();
      report.deliveryState = "suppressed";
      report.error = null;
      report.deliveryReason = "projectOwner_stood_down";
      report.updatedAt = at;
      return { ok: false, delivered: false, state: "suppressed", attempts: report.attempts, error: null, reason: "projectOwner_stood_down", report };
    }
    if (!receipt.delivered) {
      // 结构化“未送达”回执（no_supervisor / 非 delivered 等）按失败记账：
      // error 保留 reason，engine 据此区分“没监工”与“会话异常”。
      return this.#fail(report, receipt.reason, receipt.reason);
    }
    const at = this.#isoNow();
    report.deliveryState = "delivered";
    report.error = null;
    report.deliveryReason = null;
    report.deliveredAt = at;
    report.updatedAt = at;
    return {
      ok: true,
      delivered: true,
      state: "delivered",
      attempts: report.attempts,
      error: null,
      reason: null,
      report,
    };
  }

  /** 统一失败落账：只统计失败次数；attempts>=maxAttempts 转 failed，否则 retrying。 */
  #fail(report, error, reason) {
    const at = this.#isoNow();
    report.attempts += 1;
    report.error = truncateError(error);
    report.deliveryReason = reason === null || reason === undefined
      ? null
      : String(reason).slice(0, MAX_ERROR_LENGTH);
    report.deliveryState = report.attempts >= this.#maxAttempts ? "failed" : "retrying";
    report.updatedAt = at;
    return {
      ok: false,
      delivered: false,
      state: report.deliveryState,
      attempts: report.attempts,
      error: report.error,
      reason: report.deliveryReason,
      report,
    };
  }

  #isoNow() {
    const at = this.#now();
    if (typeof at !== "number" || !Number.isFinite(at)) {
      throw new ReportDeliveryError("invalid_clock", "now() 必须返回有限数字毫秒时间", 422);
    }
    return new Date(at).toISOString();
  }
}
