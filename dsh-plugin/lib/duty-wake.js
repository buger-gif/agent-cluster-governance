/**
 * duty-wake.js — 按项目负责人 sessionId 隔离的 DUTY 唤醒限速与 fresh/resend 公平调度辅助。
 *
 * 每个 owner 独立持有 DutyWakeLimiter（默认 60s 最小间隔、每小时 12 次）；
 * 限速器 Map 做有界 LRU（512 个 owner），避免显式参数引入无界增长；单 tick 活跃 owner 超过 512 时
 * 会淘汰最久未用 owner，其限速窗口与「上次成功 kind」状态随之重置（当前单机部署假设远低于该规模）。
 * fresh 与 resend 共用同一个 owner limiter，并共用 owner 级“上次成功投递 kind”状态：
 * - 首次两者都有时 fresh 优先；此后每次成功投递切换下一次优先项（fresh→resend→fresh）；
 * - 一方缺席时直接服务另一方并记录成功 kind，新出现的另一方下次优先；
 * - 首选方发送失败（未 record）可继续尝试另一方；首选方被 limiter 限速时本轮直接跳过；
 * - 仅 delivered===true 才 record/markSent；同一窗口每次仅成功投递一条，逐条 resend 各自 markSent。
 * - resend 多条按 duty 全序（priority → createdAt → id）跨 workspace 逐条尝试，成功一条即占槽位并推进其
 *   attempts/ackDeadline，下一次 resend 窗口继续从仍 overdue 的最前条目开始；fresh 各组按最早待发项排序。
 */
import { DutyWakeLimiter, mergeBatch } from "./duty.js";

const DUTY_WAKER_LIMIT = 512;
const lastDeliveredKind = new WeakMap();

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

function recordDutySuccess(limiter, kind, now) {
  limiter.record(now);
  lastDeliveredKind.set(limiter, kind);
}

/** 与 DutyQueue list/sweep 同序：priority → createdAt → id；保证跨 workspace 的 resend/fresh 不因分组顺序饿死。 */
function compareDutyItems(a, b) {
  const pa = Number.isFinite(a?.priority) ? a.priority : Number.MAX_SAFE_INTEGER;
  const pb = Number.isFinite(b?.priority) ? b.priority : Number.MAX_SAFE_INTEGER;
  if (pa !== pb) return pa - pb;
  const ca = String(a?.createdAt || "");
  const cb = String(b?.createdAt || "");
  if (ca !== cb) return ca < cb ? -1 : 1;
  const ia = String(a?.id || "");
  const ib = String(b?.id || "");
  return ia < ib ? -1 : ia > ib ? 1 : 0;
}

async function deliverFreshAction(engine, bucket, now, result) {
  const entries = bucket.entries.filter((entry) => entry.fresh.length > 0)
    .sort((a, b) => compareDutyItems(a.fresh[0], b.fresh[0]));
  for (const entry of entries) {
    const merged = mergeBatch(entry.fresh, { horizonMs: 60_000 });
    const sent = await engine.steerSession(bucket.sessionId, {
      id: `plugin-duty:${merged.ids.join(",")}`,
      text: engine.dutyTextOf(entry.fresh),
      source: {
        kind: "plugin-duty",
        workspaceId: entry.workspaceId === "__unbound__" ? null : entry.workspaceId,
        ids: merged.ids,
      },
    });
    if (!sent?.delivered) {
      result.skipped = sent?.reason || "not_delivered";
      continue;
    }
    recordDutySuccess(bucket.limiter, "fresh", now);
    for (const item of entry.fresh) {
      try {
        engine.duty.markSent(item.id, { nonce: item.nonce, messageId: merged.ids.join(",").slice(0, 200), at: now });
        result.woken += 1;
      } catch (error) {
        engine.logger(`duty markSent failed (${item.id}): ${String(error?.message || error).slice(0, 200)}`);
      }
    }
    return true;
  }
  return false;
}

async function deliverResendAction(engine, bucket, now, result) {
  const resendItems = bucket.entries.flatMap((entry) => entry.resend).sort(compareDutyItems);
  for (const item of resendItems) {
    if (!bucket.limiter.allow(now).ok) {
      result.skipped = "wake_throttled";
      return false;
    }
    const sent = await engine.steerSession(bucket.sessionId, {
      id: `plugin-duty:${item.id}:${item.attempts + 1}`,
      text: engine.dutyTextOf([item]),
      source: { kind: "plugin-duty", workspaceId: item.workspaceId || null, ids: [item.id], resend: true },
    });
    if (!sent?.delivered) {
      result.skipped = sent?.reason || "not_delivered";
      continue;
    }
    recordDutySuccess(bucket.limiter, "resend", now);
    try {
      engine.duty.markSent(item.id, { nonce: item.nonce, messageId: item.id, at: now });
      result.resent += 1;
    } catch (error) {
      engine.logger(`duty resend markSent failed (${item.id}): ${String(error?.message || error).slice(0, 200)}`);
    }
    return true;
  }
  return false;
}

async function deliverOwnerBucket(bucket, engine, now, result) {
  const hasFresh = bucket.entries.some((entry) => entry.fresh.length > 0);
  const hasResend = bucket.entries.some((entry) => entry.resend.length > 0);
  if (!hasFresh && !hasResend) return;
  const preferResend = hasResend && (!hasFresh || lastDeliveredKind.get(bucket.limiter) === "fresh");
  const order = preferResend ? ["resend", "fresh"] : ["fresh", "resend"];
  const freshCount = bucket.entries.reduce((total, entry) => total + entry.fresh.length, 0);
  const resendCount = bucket.entries.reduce((total, entry) => total + entry.resend.length, 0);
  for (const kind of order) {
    if (kind === "fresh" ? !hasFresh : !hasResend) continue;
    if (!bucket.limiter.allow(now).ok) {
      result.skipped = "wake_throttled";
      return;
    }
    const before = result.woken + result.resent;
    const delivered = kind === "fresh"
      ? await deliverFreshAction(engine, bucket, now, result)
      : await deliverResendAction(engine, bucket, now, result);
    if (!delivered) continue;
    const deliveredCount = result.woken + result.resent - before;
    if (deliveredCount < freshCount + resendCount) {
      result.skipped = result.skipped || "wake_throttled";
    }
    return;
  }
}

/** 按 workspace group 解析 owner，再按 owner sessionId 汇总并公平调度 fresh/resend。 */
export async function deliverDutyGroups({ engine, groups, resendIds, projectOwnerSessionId, now, result }) {
  const owners = new Map();
  for (const [workspaceId, items] of groups) {
    const projectOwner = engine.resolveProjectOwnerSession({
      workspaceId: workspaceId === "__unbound__" ? null : workspaceId,
      projectOwnerSessionId,
    });
    if (!projectOwner.sessionId) {
      result.skipped = result.skipped || (projectOwner.source === "projectOwner_stood_down" ? "projectOwner_stood_down" : "projectOwner_absent");
      continue;
    }
    let bucket = owners.get(projectOwner.sessionId);
    if (!bucket) {
      bucket = {
        sessionId: projectOwner.sessionId,
        limiter: dutyWakerFor(engine.dutyWakers, projectOwner.sessionId, () => engine.nowMs()),
        entries: [],
      };
      owners.set(projectOwner.sessionId, bucket);
    }
    bucket.entries.push({
      workspaceId,
      fresh: items.filter((item) => !resendIds.has(item.id)),
      resend: items.filter((item) => resendIds.has(item.id)),
    });
  }
  for (const bucket of owners.values()) await deliverOwnerBucket(bucket, engine, now, result);
}
