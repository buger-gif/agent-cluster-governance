/**
 * occupancy.js — W60 在岗项目负责人占用观测（纯内存状态机）。
 *
 * 设计约束（0015 §3/§4.2）：
 * - 零 I/O、零定时器、零持久化：不读文件、不写文件、不注册任何 timer；
 * - 只消费调用方喂进来的样本：targets（去重后的在岗项目负责人 sessionId）与
 *   runningById（Map 或普通对象，值为 true / false / 其它）；
 * - 时钟可注入（now），单测用假时钟直接推进 nowMs，不真实等待；
 * - 一段连续忙碌只提醒一次：首次累计忙碌达到 thresholdMs（默认 5 分钟）时
 *   返回一条提醒；同一段继续忙多久都不再重复。只有确认 idle 才结束本段，
 *   下次忙碌重新计时并产生新的提醒 id。投递成功才由调用方 markReminded 计数；
 *   这里只负责「该不该提醒、提醒什么」。
 *
 * 状态机（每位在岗项目负责人一条记录）：
 *   { state, day, busySince, streakMs, busyMsToday, nudged, nudgesToday,
 *     lastSampleAt }
 * - true  → busy：首次（或 idle 后）采样记 busySince=now, streakMs=0；连续 busy 采样
 *           累加 now-lastSampleAt 到 streakMs，busyMsToday 只累加属于当日本地日的部分；
 *           streakMs >= thresholdMs
 *           且本段尚未 nudged → 返回一条提醒对象（未 markReminded 前每轮都返回同一
 *           提醒与同一 id，便于重试）；nudged 后本段不再提醒。
 * - false → idle：busySince=null, streakMs=0, nudged=false；busyMsToday/nudgesToday 保留。
 * - 其它（缺行/非 boolean）→ unknown；markUnavailable → unavailable：
 *           不计时、不提醒、不重置 busySince/streakMs/nudged；恢复 busy 后从原
 *           streakMs 继续累计（恢复当次不补算未知空窗，避免把观测盲区算成忙碌）。
 * - 日期（Asia/Shanghai）变化：只清零 busyMsToday/nudgesToday；连续忙碌段
 *   （state/busySince/streakMs/nudged）跨日延续，不结束本段。
 * - 不在 targets 里的记录：applySample/prune 时剪除（Map 大小 ≤ 在岗项目负责人数）。
 */
import { createHash } from "node:crypto";

export const OCCUPANCY_THRESHOLD_MS = 5 * 60 * 1000;
export const OCCUPANCY_SAMPLE_INTERVAL_MS = 60 * 1000;
const DAY_FORMATTER = new Intl.DateTimeFormat("en-CA", {
  timeZone: "Asia/Shanghai",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});

/** 本地日期键（Asia/Shanghai，YYYY-MM-DD）；用于跨日清零。 */
export function occupancyDayKey(nowMs) {
  return DAY_FORMATTER.format(new Date(nowMs));
}

/** 当日本地零点（Asia/Shanghai 固定 UTC+8、无 DST），与 occupancyDayKey 同一时区口径。 */
export function occupancyDayStartMs(nowMs) {
  const offsetMs = 8 * 60 * 60 * 1000;
  const dayMs = 24 * 60 * 60 * 1000;
  return Math.floor((nowMs + offsetMs) / dayMs) * dayMs - offsetMs;
}

/**
 * 提醒 id：同一段连续忙碌（sessionId + busySince）稳定不变，便于宿主去重与失败重试；
 * idle 后再进入新的连续忙碌会得到新的 busySince，从而生成新 id。
 */
export function occupancyReminderId(sessionId, busySince) {
  return `plugin-project-owner-busy:${createHash("sha256").update(`${sessionId}:${busySince}`).digest("hex").slice(0, 12)}`;
}

/** 提醒文案：只提示长时间自干可分派，不附带参数模板（参数由工具 schema 与报错 nextAction 教）。 */
export function occupancyReminderText(minutes) {
  return `【在岗提醒】已连续忙碌约 ${minutes} 分钟。请停手核对：若在亲自连续做多轮批量工作，即使不能并行，也按有界交付用 cluster_task 或 subagent 派出去，自己回到方向、派工与验收；若在派工前少量取数、等待子任务返回、用户已明确要求你亲自处理或只做秒级收尾，可继续。`;
}

function normalizeTargets(targets) {
  const out = [];
  const seen = new Set();
  if (!Array.isArray(targets)) return out;
  for (const id of targets) {
    if (typeof id !== "string" || !id || seen.has(id)) continue;
    seen.add(id);
    out.push(id);
  }
  return out;
}

function runningOf(runningById, sessionId) {
  if (runningById instanceof Map) return runningById.has(sessionId) ? runningById.get(sessionId) : undefined;
  if (runningById && typeof runningById === "object" && Object.prototype.hasOwnProperty.call(runningById, sessionId)) {
    return runningById[sessionId];
  }
  return undefined;
}

function positiveMs(value, fallback, { allowZero = false } = {}) {
  if (!Number.isFinite(value)) return fallback;
  if (value < 0 || (!allowZero && value === 0)) return fallback;
  return value;
}

export function createOccupancyTracker({ thresholdMs, sampleIntervalMs, now } = {}) {
  const threshold = positiveMs(thresholdMs, OCCUPANCY_THRESHOLD_MS);
  const interval = positiveMs(sampleIntervalMs, OCCUPANCY_SAMPLE_INTERVAL_MS);
  const clock = typeof now === "function" ? now : () => Date.now();
  const currentNow = () => {
    const value = Number(clock());
    return Number.isFinite(value) ? value : Date.now();
  };
  const resolveNow = (nowMs) => (Number.isFinite(nowMs) ? nowMs : currentNow());

  /** @type {Map<string, object>} */
  const records = new Map();

  function freshRecord(day) {
    return {
      state: "unknown",
      day,
      busySince: null,
      streakMs: 0,
      busyMsToday: 0,
      nudged: false,
      nudgesToday: 0,
      lastSampleAt: null,
    };
  }

  /** 跨日（Asia/Shanghai）：只清零当日统计；保留连续忙碌段与已提醒状态。 */
  function rollover(record, nowMs) {
    const day = occupancyDayKey(nowMs);
    if (record.day === day) return;
    record.day = day;
    record.busyMsToday = 0;
    record.nudgesToday = 0;
  }

  function ensureRecord(sessionId, nowMs) {
    let record = records.get(sessionId);
    if (!record) {
      record = freshRecord(occupancyDayKey(nowMs));
      records.set(sessionId, record);
      return record;
    }
    rollover(record, nowMs);
    return record;
  }

  /** 当前记录是否到了该返一条提醒的时刻（只按已观测到的连续忙碌时长判定）。 */
  function reminderDue(record) {
    return Boolean(record && !record.nudged && record.busySince != null && record.streakMs >= threshold);
  }

  function reminderOf(sessionId, record) {
    const busyMs = record.streakMs;
    const minutes = Math.max(1, Math.round(busyMs / 60_000));
    return {
      sessionId,
      id: occupancyReminderId(sessionId, record.busySince),
      minutes,
      busyMs,
      text: occupancyReminderText(minutes),
    };
  }

  /** 只保留 targets 里的记录；返回剪除条数。 */
  function prune(targets) {
    const keep = new Set(normalizeTargets(targets));
    let removed = 0;
    for (const sessionId of [...records.keys()]) {
      if (keep.has(sessionId)) continue;
      records.delete(sessionId);
      removed += 1;
    }
    return removed;
  }

  /**
   * 应用一轮批量样本。返回本轮应投递的提醒数组（可能为空）。
   * @param {number} nowMs
   * @param {string[]} targets 去重后的在岗项目负责人 sessionId
   * @param {Map<string, boolean|undefined>|Record<string, boolean|undefined>} runningById
   */
  function applySample(nowMs, targets, runningById) {
    const at = resolveNow(nowMs);
    const ids = normalizeTargets(targets);
    prune(ids);
    const reminders = [];
    for (const sessionId of ids) {
      const record = ensureRecord(sessionId, at);
      const running = runningOf(runningById, sessionId);
      if (running === true) {
        if (record.state === "busy" && record.busySince != null) {
          // 连续 busy：streak 按相邻样本 delta 累计（跨午夜延续），
          // busyMsToday 只累计属于当日本地日的部分。
          const last = Number.isFinite(record.lastSampleAt) ? record.lastSampleAt : at;
          const delta = Math.max(0, at - last);
          record.streakMs += delta;
          record.busyMsToday += Math.max(0, at - Math.max(last, occupancyDayStartMs(at)));
        } else if (record.busySince == null) {
          // 新的一段忙碌（首次观测或 idle 之后）：从现在起算。
          record.busySince = at;
          record.streakMs = 0;
          record.nudged = false;
        }
        // 从 unknown/unavailable 恢复到 busy：保留本段 streak 与已送达的提醒进度，
        // 本次不补算盲区时长（未知期间不计时），后续连续 busy 样本继续累计。
        record.state = "busy";
        record.lastSampleAt = at;
        if (reminderDue(record)) reminders.push(reminderOf(sessionId, record));
      } else if (running === false) {
        // 确认空闲：本段状态归零；当日累计与提醒次数保留到跨日。
        record.state = "idle";
        record.busySince = null;
        record.streakMs = 0;
        record.nudged = false;
        record.lastSampleAt = at;
      } else {
        // 缺行 / 非 boolean / 抛错 / 超时：不计时、不提醒、不重置。
        record.state = "unknown";
        record.lastSampleAt = at;
      }
    }
    return reminders;
  }

  /**
   * 投递成功后标记本段提醒已送达：nudged=true、nudgesToday++（同一段重复调用幂等；
   * 未到期的提前调用不接受；同一段后续不再产生提醒）。
   * 兼容 markReminded(sessionId) 与 markReminded(sessionId, nowMs)。
   */
  function markReminded(sessionId, nowMs) {
    if (typeof sessionId !== "string" || !sessionId) return false;
    const record = records.get(sessionId);
    if (!record) return false;
    if (Number.isFinite(nowMs)) rollover(record, nowMs);
    if (!reminderDue(record)) return false;
    record.nudged = true;
    record.nudgesToday += 1;
    return true;
  }

  /**
   * 标记为不可用（无 sessionController / 只读实例等）：不计时、不提醒、不重置。
   * 兼容三种调用形状：
   *   markUnavailable(reason)
   *   markUnavailable(nowMs, targets[, reason])
   *   markUnavailable(reason, targets)
   */
  function markUnavailable(a, b, c) {
    let at;
    let targets = null;
    let reason = "unavailable";
    if (typeof a === "number" && Number.isFinite(a)) {
      at = a;
      if (Array.isArray(b)) targets = b;
      else if (typeof b === "string") reason = b;
      if (typeof c === "string") reason = c;
    } else {
      at = currentNow();
      if (typeof a === "string" && a) reason = a;
      if (Array.isArray(b)) targets = b;
      else if (Array.isArray(a)) targets = a;
    }
    const ids = targets === null ? [...records.keys()] : normalizeTargets(targets);
    let marked = 0;
    for (const sessionId of ids) {
      const record = ensureRecord(sessionId, at);
      record.state = "unavailable";
      record.lastSampleAt = at;
      marked += 1;
    }
    return { marked, reason };
  }

  /** 面板/投影视图（纯读；跨日时顺手归一，不产生新记录）。 */
  function view(sessionId, nowMs) {
    const at = resolveNow(nowMs);
    const record = typeof sessionId === "string" && sessionId ? records.get(sessionId) : null;
    if (!record) {
      return {
        state: "unknown",
        busyForMs: null,
        busyMsToday: 0,
        nudgesToday: 0,
        busySince: null,
        thresholdMs: threshold,
        sampleIntervalMs: interval,
        lastSampleAt: null,
      };
    }
    rollover(record, at);
    const busy = record.state === "busy" && record.busySince != null;
    // 只从最近一次 busy 样本起外推（streakMs 已包含截至 lastSampleAt 的连续忙碌；
    // unknown/unavailable 盲区不计入，因此不能用 at - busySince，否则会把盲区算成忙碌）。
    const busyForMs = busy
      ? record.streakMs + (Number.isFinite(record.lastSampleAt) ? Math.max(0, at - record.lastSampleAt) : 0)
      : null;
    return {
      state: record.state,
      busyForMs,
      busyMsToday: record.busyMsToday,
      nudgesToday: record.nudgesToday,
      busySince: record.busySince == null ? null : new Date(record.busySince).toISOString(),
      thresholdMs: threshold,
      sampleIntervalMs: interval,
      lastSampleAt: record.lastSampleAt == null ? null : new Date(record.lastSampleAt).toISOString(),
    };
  }

  return {
    applySample,
    markReminded,
    markUnavailable,
    prune,
    view,
    get size() { return records.size; },
  };
}
