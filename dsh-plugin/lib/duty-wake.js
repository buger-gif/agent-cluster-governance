/**
 * duty-wake.js — 按项目负责人 sessionId 隔离的 DUTY 唤醒限速辅助。
 *
 * 每个 owner 独立持有 DutyWakeLimiter（默认 60s 最小间隔、每小时 12 次）；
 * 限速器 Map 做有界 LRU（512 个 owner），避免显式参数引入无界增长。
 * fresh 与 resend 共用同一个 owner limiter：仅 delivered===true 才 record；
 * resend 未送达或被限速时不 markSent，保留给后续 sweep/续 tick 重试。
 */
import { DutyWakeLimiter } from "./duty.js";

const DUTY_WAKER_LIMIT = 512;

/** 取/建某个 owner 会话的限速器（不改 owner 路由语义）。 */
export function dutyWakerFor(map, sessionId, nowFn) {
  if (!sessionId) return null;
  let limiter = map.get(sessionId);
  if (limiter) {
    map.delete(sessionId);
    map.set(sessionId, limiter);
    return limiter;
  }
  if (map.size >= DUTY_WAKER_LIMIT) map.delete(map.keys().next().value);
  limiter = new DutyWakeLimiter({ now: nowFn });
  map.set(sessionId, limiter);
  return limiter;
}

/** 逐条发送 resend；每条发送前检查同一 owner limiter。 */
export async function deliverDutyResends({ engine, items, sessionId, limiter, now, result }) {
  for (const item of items) {
    if (!limiter.allow(now).ok) {
      result.skipped = "wake_throttled";
      break;
    }
    const sent = await engine.steerSession(sessionId, {
      id: `plugin-duty:${item.id}:${item.attempts + 1}`,
      text: engine.dutyTextOf([item]),
      source: { kind: "plugin-duty", workspaceId: item.workspaceId || null, ids: [item.id], resend: true },
    });
    if (!sent.delivered) {
      result.skipped = sent.reason || "not_delivered";
      continue;
    }
    limiter.record(now);
    try {
      engine.duty.markSent(item.id, { nonce: item.nonce, messageId: item.id, at: now });
      result.resent += 1;
    } catch (error) {
      engine.logger(`duty resend markSent failed (${item.id}): ${String(error?.message || error).slice(0, 200)}`);
    }
  }
}
