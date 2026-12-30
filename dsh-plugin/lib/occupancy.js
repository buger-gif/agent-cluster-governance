/**
 * occupancy.js — W60 在岗项目负责人占用观测（纯内存状态机）。
 *
 * 设计约束（0015 §3/§4.2）：
 * - 零 I/O、零定时器、零持久化：不读文件、不写文件、不注册任何 timer；
 * - 只消费调用方喂进来的样本：targets（去重后的在岗项目负责人 sessionId）与
 *   runningById（Map 或普通对象，值为 true / false / 其它）；
 * - 时钟可注入（now），单测用假时钟直接推进 nowMs，不真实等待；
 * - 连续忙碌每累计满一个阈值周期（默认 5 分钟）提醒一次：首次达到 thresholdMs 返回提醒；
 *   成功送达时把当时的连续忙碌进度记为基线，之后每再累计满 thresholdMs 重复，直到确认
 *   idle。是否已有 subagent 或常驻团队不影响提醒；只要负责人仍连续忙碌，就继续提醒。
 *   投递成功才由调用方 markReminded 计数并推进下一次间隔；投递失败下一轮以同一提醒 id
 *   重试。unknown/unavailable 的观测盲区不计入忙碌时长。这里只负责「该不该提醒、提醒什么」。
 *
 * 状态机（每位在岗项目负责人一条记录）：
 *   { state, day, busySince, streakMs, busyMsToday, nudgeSeq, nudgesToday,
 *     lastRemindedBusyMs, lastSampleAt }
 * - true  → busy：首次（或 idle 后）采样记 busySince=now, streakMs=0；连续 busy 采样
 *           累加 now-lastSampleAt 到 streakMs，busyMsToday 只累加属于当日本地日的部分；
 *           streakMs >= thresholdMs 且距上次成功送达时的忙碌进度已再满 thresholdMs →
 *           返回一条提醒对象（未 markReminded 前每轮都返回同一
 *           提醒与同一 id，便于重试）；markReminded 后进入下一个提醒间隔。
 * - false → idle：busySince=null, streakMs=0, nudgeSeq=0, lastRemindedBusyMs=null；
 *           busyMsToday/nudgesToday 保留。
 * - 其它（缺行/非 boolean）→ unknown；markUnavailable → unavailable：
 *           不计时、不提醒、不重置 busySince/streakMs/nudgeSeq/lastRemindedBusyMs；
 *           恢复 busy 后从原 streakMs 继续累计（恢复当次不补算未知空窗，
 *           避免把观测盲区算成忙碌）。
 * - 日期（Asia/Shanghai）变化：只清零 busyMsToday/nudgesToday；连续忙碌段
 *   （state/busySince/streakMs/nudgeSeq/lastRemindedBusyMs）跨日延续，不结束本段。
 * - 不在 targets 里的记录：applySample/prune 时剪除（Map 大小 ≤ 在岗项目负责人数）。
 */
import { createHash } from "node:crypto";
import { occupancyDayKey, occupancyDayStartMs } from "./occupancy-time.js";
import { occupancyReminderText } from "./occupancy-prompt.js";
export { occupancyDayKey, occupancyDayStartMs, occupancyReminderText };

export const OCCUPANCY_THRESHOLD_MS = 5 * 60 * 1000;
export const OCCUPANCY_SAMPLE_INTERVAL_MS = 60 * 1000;
export function occupancyReminderId(sessionId, busySince, nudgeSeq = 1) {
  const base = `plugin-project-owner-busy:${createHash("sha256").update(`${sessionId}:${busySince}`).digest("hex").slice(0, 12)}`;
  return Number.isInteger(nudgeSeq) && nudgeSeq > 1 ? `${base}:${nudgeSeq}` : base;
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

function freshRecord(day) {
  return {
    state: "unknown",
    day,
    busySince: null,
    streakMs: 0,
    busyMsToday: 0,
    nudgeSeq: 0,
    nudgesToday: 0,
    lastRemindedBusyMs: null,
    lastSampleAt: null,
  };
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

  const records = new Map();

  /** 跨日（Asia/Shanghai）：只清零当日统计；保留连续忙碌段与提醒进度。 */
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

  /** 当前记录是否到了该返一条提醒的时刻（只看已观测到的连续忙碌时长）。 */
  function reminderDue(record) {
    return Boolean(
      record
      && record.busySince != null
      && record.streakMs >= threshold
      && (record.lastRemindedBusyMs == null || record.streakMs - record.lastRemindedBusyMs >= threshold),
    );
  }

  function reminderOf(sessionId, record) {
    const busyMs = record.streakMs;
    const minutes = Math.max(1, Math.round(busyMs / 60_000));
    return {
      sessionId,
      id: occupancyReminderId(sessionId, record.busySince, record.nudgeSeq + 1),
      minutes,
      busyMs,
      text: occupancyReminderText(minutes),
    };
  }

  /** 压缩等场景取本段仍未处理的强提醒正文；不改变提醒进度、不产生新间隔。 */
  function pendingReminder(sessionId, nowMs) {
    if (typeof sessionId !== "string" || !sessionId) return null;
    const at = resolveNow(nowMs);
    const record = records.get(sessionId);
    if (!record || record.busySince == null) return null;
    const busyMs = record.streakMs + (record.state === "busy" && Number.isFinite(record.lastSampleAt) ? Math.max(0, at - record.lastSampleAt) : 0);
    if (busyMs < threshold) return null;
    const minutes = Math.max(1, Math.round(busyMs / 60_000));
    return { sessionId, minutes, busyMs, text: occupancyReminderText(minutes) };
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

  /** 应用一轮批量样本，返回本轮应投递的提醒数组。 */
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
          record.nudgeSeq = 0;
          record.lastRemindedBusyMs = null;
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
        record.nudgeSeq = 0;
        record.lastRemindedBusyMs = null;
        record.lastSampleAt = at;
      } else {
        // 缺行 / 非 boolean / 抛错 / 超时：不计时、不提醒、不重置。
        record.state = "unknown";
        record.lastSampleAt = at;
      }
    }
    return reminders;
  }

  /** 投递成功后推进提醒进度；同一间隔内幂等，未到阈值不接受。 */
  function markReminded(sessionId, nowMs) {
    if (typeof sessionId !== "string" || !sessionId) return false;
    const at = resolveNow(nowMs);
    const record = records.get(sessionId);
    if (!record) return false;
    if (Number.isFinite(nowMs)) rollover(record, at);
    if (!reminderDue(record)) return false;
    record.lastRemindedBusyMs = record.streakMs;
    record.nudgeSeq += 1;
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
    pendingReminder,
    view,
    get size() { return records.size; },
  };
}
