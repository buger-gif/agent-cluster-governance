/**
 * occupancy-time.js — 在岗提醒的日界线工具（Asia/Shanghai）。
 * 从 occupancy.js 拆出，避免占用追踪器文件继续增长。
 */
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
