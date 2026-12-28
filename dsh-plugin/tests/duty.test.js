import assert from "node:assert/strict";
import test from "node:test";
import {
  DUTY_KINDS,
  DUTY_PRIORITY,
  DUTY_STATES,
  DutyError,
  DutyQueue,
  DutyWakeLimiter,
  ESCALATION_MINUTES,
  MAX_SEND_ATTEMPTS,
  WAKE_MIN_INTERVAL_MS,
  dedupeKeyOf,
  dutyId,
  escalationDelayMs,
  mergeBatch,
  normalizeDutyItem,
  priorityOf,
} from "../lib/duty.js";
import { sha256 } from "../lib/ledger.js";

const BASE = Date.parse("2026-01-01T00:00:00.000Z");
const MINUTE = 60_000;

function clock(start = BASE) {
  let current = start;
  return {
    now: () => current,
    set(ms) {
      current = ms;
    },
    advance(ms) {
      current += ms;
    },
  };
}

let nonceSeq = 0;
function nonceFactory() {
  nonceSeq += 1;
  return nonceSeq.toString(16).padStart(16, "0");
}

function makeQueue(overrides = {}) {
  const c = overrides.clock || clock();
  const queue = new DutyQueue({
    now: c.now,
    nonceFactory,
    ...overrides,
  });
  return { queue, clock: c };
}

function enqueue(queue, options = {}) {
  return queue.enqueue({
    workspaceId: "ws-1",
    campaignId: "c-1",
    kind: "campaign.blocked",
    revision: 0,
    ...options,
  });
}

test("dutyId: 同 campaign/kind/revision 稳定，revision 或 kind 变化换 id", () => {
  const a = dutyId({ campaignId: "c-1", kind: "campaign.blocked", revision: 0 });
  const b = dutyId({ campaignId: "c-1", kind: "campaign.blocked", revision: 0 });
  const c = dutyId({ campaignId: "c-1", kind: "campaign.blocked", revision: 1 });
  const d = dutyId({ campaignId: "c-1", kind: "node.failed", revision: 0 });
  assert.match(a, /^du_[0-9a-f]{16}$/);
  assert.equal(a, b);
  assert.notEqual(a, c);
  assert.notEqual(a, d);
  assert.equal(dutyId({ kind: "campaign.blocked", revision: 0 }).length, a.length);
  assert.throws(() => dutyId({ kind: "nope", revision: 0 }), (error) => {
    assert.equal(error.code, "duty_invalid");
    assert.equal(error.status, 422);
    return true;
  });
  assert.throws(() => dutyId({ kind: "campaign.blocked", revision: -1 }), DutyError);
  assert.throws(() => dutyId({ kind: "campaign.blocked", revision: 1.5 }), DutyError);
});

test("dedupeKeyOf: 同 payload 幂等，payloadHash 变化换 key", () => {
  const payloadHash = sha256("payload-1");
  const a = dedupeKeyOf({ kind: "campaign.blocked", campaignId: "c-1", revision: 2, payloadHash });
  const b = dedupeKeyOf({ kind: "campaign.blocked", campaignId: "c-1", revision: 2, payloadHash });
  const c = dedupeKeyOf({ kind: "campaign.blocked", campaignId: "c-1", revision: 2, payloadHash: sha256("payload-2") });
  const d = dedupeKeyOf({ kind: "campaign.blocked", campaignId: "c-1", revision: 3, payloadHash });
  assert.match(a, /^[0-9a-f]{64}$/);
  assert.equal(a, b);
  assert.notEqual(a, c);
  assert.notEqual(a, d);
  assert.throws(() => dedupeKeyOf({ kind: "campaign.blocked", payloadHash: "short" }), DutyError);
});

test("priorityOf: 枚举与 0012 §8 一致，未知 kind 返回 null", () => {
  assert.deepEqual(DUTY_PRIORITY, {
    human: 0, approval: 1, p0: 2, recovery: 3, replan: 4, verify: 5, report: 6, cadence: 7, goal: 8,
  });
  assert.equal(priorityOf("awaiting-human"), 0);
  assert.equal(priorityOf("charter.deviation"), 1);
  assert.equal(priorityOf("p0.unacked"), 2);
  assert.equal(priorityOf("campaign.blocked"), 3);
  assert.equal(priorityOf("planned.unscheduled"), 4);
  assert.equal(priorityOf("goal.premature_complete"), 8);
  assert.equal(priorityOf("unknown.kind"), null);
  for (const kind of DUTY_KINDS) assert.equal(typeof priorityOf(kind), "number");
});

test("escalationDelayMs: 5/15/45 分钟退避，越界按最后一档", () => {
  assert.deepEqual(ESCALATION_MINUTES, [5, 15, 45]);
  assert.equal(MAX_SEND_ATTEMPTS, 3);
  assert.equal(escalationDelayMs(1), 5 * MINUTE);
  assert.equal(escalationDelayMs(2), 15 * MINUTE);
  assert.equal(escalationDelayMs(3), 45 * MINUTE);
  assert.equal(escalationDelayMs(9), 45 * MINUTE);
  assert.throws(() => escalationDelayMs(0), DutyError);
  assert.throws(() => escalationDelayMs(1.5), DutyError);
});

test("DutyQueue.enqueue: 创建 + 同 dedupeKey 幂等 + acked 不复活", () => {
  const { queue } = makeQueue();
  const first = enqueue(queue);
  assert.equal(first.created, true);
  assert.equal(first.duplicate, false);
  assert.equal(first.item.state, "open");
  assert.equal(first.item.priority, DUTY_PRIORITY.recovery);
  assert.equal(first.item.attempts, 0);
  assert.equal(first.item.nextWakeAt, first.item.createdAt);
  assert.match(first.item.dedupeKey, /^[0-9a-f]{64}$/);

  const again = enqueue(queue);
  assert.equal(again.created, false);
  assert.equal(again.duplicate, true);
  assert.equal(again.item.id, first.item.id);
  assert.equal(queue.size, 1);

  queue.ack(first.item.id);
  const afterAck = enqueue(queue);
  assert.equal(afterAck.created, false);
  assert.equal(afterAck.item.state, "acked");
  assert.equal(queue.size, 1);
});

test("DutyQueue.enqueue: 同 id 的 payload 变化只更新去重标识，保留状态", () => {
  const { queue } = makeQueue();
  const first = enqueue(queue, { payload: { reason: "a" } });
  const sent = queue.markSent(first.item.id);
  assert.equal(sent.item.state, "sent");
  const second = enqueue(queue, { payload: { reason: "b" } });
  assert.equal(second.created, false);
  assert.equal(second.updated, true);
  assert.equal(second.duplicate, true);
  assert.equal(second.item.id, first.item.id);
  assert.equal(second.item.state, "sent");
  assert.notEqual(second.item.payloadHash, first.item.payloadHash);
  assert.equal(queue.size, 1);
  assert.equal(queue.list({ kind: "campaign.blocked" }).length, 1);
});

test("DutyQueue.enqueue: 非法输入 fail-closed", () => {
  const { queue } = makeQueue();
  assert.throws(() => queue.enqueue({ kind: "campaign.blocked" }), DutyError);
  assert.throws(() => enqueue(queue, { kind: "bogus" }), DutyError);
  assert.throws(() => enqueue(queue, { revision: -2 }), DutyError);
  assert.throws(() => enqueue(queue, { payloadHash: "xyz" }), DutyError);
  assert.throws(() => enqueue(queue, { priority: -1 }), DutyError);
  assert.equal(queue.size, 0);
});

test("DutyQueue.sweep: 5/15/45 三次未 ack 后升级，重复 sweep 幂等", () => {
  const { queue, clock: c } = makeQueue();
  const { item } = enqueue(queue);

  const firstSend = queue.markSent(item.id);
  assert.equal(firstSend.attempt, 1);
  assert.equal(firstSend.item.state, "sent");
  assert.equal(firstSend.item.ackDeadline, new Date(BASE + 5 * MINUTE).toISOString());

  c.advance(4 * MINUTE);
  assert.deepEqual(queue.sweep(c.now()).resend, []);
  c.advance(1 * MINUTE);
  const firstSweep = queue.sweep(c.now());
  assert.equal(firstSweep.resend.length, 1);
  assert.equal(firstSweep.escalated.length, 0);
  assert.equal(firstSweep.wake.length, 0);

  queue.markSent(item.id);
  const second = queue.get(item.id);
  assert.equal(second.attempts, 2);
  assert.equal(second.ackDeadline, new Date(BASE + 5 * MINUTE + 15 * MINUTE).toISOString());

  c.advance(15 * MINUTE);
  const secondSweep = queue.sweep(c.now());
  assert.equal(secondSweep.resend.length, 1);
  assert.equal(secondSweep.escalated.length, 0);

  queue.markSent(item.id);
  const third = queue.get(item.id);
  assert.equal(third.attempts, 3);
  assert.equal(third.ackDeadline, new Date(BASE + 5 * MINUTE + 15 * MINUTE + 45 * MINUTE).toISOString());

  c.advance(44 * MINUTE);
  assert.equal(queue.sweep(c.now()).escalated.length, 0);
  c.advance(1 * MINUTE);
  const escalated = queue.sweep(c.now());
  assert.equal(escalated.escalated.length, 1);
  const final = queue.get(item.id);
  assert.equal(final.state, "escalated");
  assert.equal(final.escalationReason, "ack_missed");
  assert.equal(final.escalatedAt, new Date(c.now()).toISOString());

  // 重复 tick 不会二次迁移
  const repeated = queue.sweep(c.now());
  assert.equal(repeated.escalated.length, 0);
  assert.equal(queue.counts().escalated, 1);
  // 第 4 次发送被拒绝
  assert.throws(() => queue.markSent(item.id), (error) => {
    assert.equal(error.code, "duty_conflict");
    assert.equal(error.status, 409);
    return true;
  });
});

test("DutyQueue: due 只看 open 且受 horizon 限制，earliestWakeAt 找最早", () => {
  const { queue, clock: c } = makeQueue();
  const a = enqueue(queue, { kind: "p0.unacked", campaignId: "c-1" });
  const b = enqueue(queue, { kind: "node.failed", campaignId: "c-2" });
  assert.equal(queue.due(c.now()).length, 2);
  c.advance(1);
  const sent = queue.markSent(b.item.id);
  assert.equal(sent.item.state, "sent");
  assert.equal(queue.due(c.now(), { horizonMs: WAKE_MIN_INTERVAL_MS }).length, 1);
  assert.equal(queue.due(c.now())[0].id, a.item.id);
  assert.equal(queue.earliestWakeAt(), Date.parse(a.item.nextWakeAt));
  assert.throws(() => queue.due(c.now(), { horizonMs: -1 }), DutyError);
  // 列表按优先级排序：p0 在 recovery 前
  assert.deepEqual(queue.list({ state: "open" }).map((item) => item.id), [a.item.id]);
  assert.deepEqual(queue.list().map((item) => item.priority), [2, 3]);
});

test("DutyQueue.markSent/ack: 状态迁移与幂等确认", () => {
  const { queue } = makeQueue();
  const { item } = enqueue(queue);
  assert.throws(() => queue.markSent("du_0000000000000000"), (error) => {
    assert.equal(error.code, "duty_not_found");
    assert.equal(error.status, 404);
    return true;
  });
  queue.markSent(item.id, { messageId: "msg-1" });
  assert.equal(queue.get(item.id).messageId, "msg-1");
  const firstAck = queue.ack(item.id, { resolvedBy: "human", messageId: "msg-2" });
  assert.equal(firstAck.ok, true);
  assert.equal(firstAck.duplicate, false);
  assert.equal(firstAck.item.state, "acked");
  assert.equal(firstAck.item.resolvedBy, "human");
  const again = queue.ack(item.id);
  assert.equal(again.duplicate, true);
  assert.equal(again.item.state, "acked");
  // acked 不可再发送/冻结
  assert.throws(() => queue.markSent(item.id), DutyError);
  assert.throws(() => queue.freeze(item.id), DutyError);
});

test("DutyQueue.ack: open 条目可直接解决（人类先回复）", () => {
  const { queue } = makeQueue();
  const { item } = enqueue(queue);
  const result = queue.ack(item.id);
  assert.equal(result.item.state, "acked");
  assert.equal(queue.counts().acked, 1);
  assert.equal(queue.nextTickSeq(), 1);
  assert.equal(queue.nextTickSeq(), 2);
});

test("DutyQueue.freeze/revive: 冻结不 due、不升级、不接受 ack", () => {
  const { queue, clock: c } = makeQueue();
  const { item } = enqueue(queue);
  queue.markSent(item.id);
  const frozen = queue.freeze(item.id, { reason: "campaign.cancelled" });
  assert.equal(frozen.item.state, "frozen");
  assert.equal(frozen.item.frozenReason, "campaign.cancelled");
  assert.equal(queue.due(c.now()).length, 0);
  c.advance(120 * MINUTE);
  assert.deepEqual(queue.sweep(c.now()), { wake: [], resend: [], escalated: [] });
  assert.throws(() => queue.ack(item.id), (error) => {
    assert.equal(error.code, "duty_frozen");
    assert.equal(error.status, 409);
    return true;
  });
  // 重复 freeze 幂等
  assert.equal(queue.freeze(item.id).duplicate, true);

  const revived = queue.revive(item.id, { reason: "human replied" });
  assert.equal(revived.item.state, "open");
  assert.equal(revived.item.attempts, 0);
  assert.equal(revived.item.ackDeadline, null);
  assert.equal(revived.item.frozenReason, null);
  assert.equal(revived.renamedFrom, null);
  assert.equal(queue.due(c.now()).length, 1);
});

test("DutyQueue.revive: revision 变化时按 id 规则换 id 并更新 dedupeKey", () => {
  const { queue } = makeQueue();
  const { item } = enqueue(queue, { revision: 1 });
  queue.markSent(item.id);
  queue.markSent(item.id);
  queue.freeze(item.id);
  const revived = queue.revive(item.id, { revision: 2 });
  const expectedId = dutyId({ campaignId: "c-1", kind: "campaign.blocked", revision: 2 });
  assert.equal(revived.renamedFrom, item.id);
  assert.equal(revived.item.id, expectedId);
  assert.equal(revived.item.revision, 2);
  assert.equal(queue.get(item.id), null);
  assert.equal(queue.get(expectedId).state, "open");
  assert.equal(
    revived.item.dedupeKey,
    dedupeKeyOf({ kind: "campaign.blocked", campaignId: "c-1", revision: 2, payloadHash: "" }),
  );
  assert.throws(() => queue.revive(expectedId), DutyError);
});

test("DutyQueue.revive: escalated 可重开；id 冲突时拒绝", () => {
  const { queue, clock: c } = makeQueue();
  const { item } = enqueue(queue);
  for (let attempt = 0; attempt < 3; attempt += 1) {
    queue.markSent(item.id);
    c.advance(escalationDelayMs(attempt + 1));
    queue.sweep(c.now());
  }
  assert.equal(queue.get(item.id).state, "escalated");
  const revived = queue.revive(item.id, { revision: 0 });
  assert.equal(revived.item.state, "open");
  assert.equal(revived.item.escalatedAt, null);
  assert.equal(revived.item.escalationReason, null);
});

test("DutyQueue.freezeCampaign: 只冻结该 campaign 的未决条目", () => {
  const { queue } = makeQueue();
  const a = enqueue(queue, { campaignId: "c-1", kind: "p0.unacked" }).item;
  const b = enqueue(queue, { campaignId: "c-1", kind: "node.failed" }).item;
  const c = enqueue(queue, { campaignId: "c-2", kind: "node.failed" }).item;
  queue.ack(c.id);
  const count = queue.freezeCampaign("c-1");
  assert.equal(count, 2);
  assert.equal(queue.get(a.id).state, "frozen");
  assert.equal(queue.get(b.id).state, "frozen");
  assert.equal(queue.get(c.id).state, "acked");
  assert.equal(queue.freezeCampaign("c-1"), 0);
  assert.throws(() => queue.freezeCampaign(""), DutyError);
});

test("DutyQueue: snapshot/fromJSON 往返一致，坏条目跳过并记日志", () => {
  const { queue, clock: c } = makeQueue();
  const a = enqueue(queue, { kind: "p0.unacked", campaignId: "c-1" }).item;
  const b = enqueue(queue, { kind: "node.failed", campaignId: "c-1" }).item;
  queue.markSent(a.id);
  queue.ack(b.id);
  const snap = queue.snapshot();
  // W70-1：落盘版本升到 2；旧 v1 文件仍可读（见下）
  assert.equal(snap.version, 2);
  assert.deepEqual(snap.items.map((item) => item.id), [a.id, b.id].sort());
  assert.equal(snap.tickSeq, 0);

  const reloaded = DutyQueue.fromJSON(JSON.parse(JSON.stringify(snap)), { now: c.now, nonceFactory });
  assert.equal(reloaded.size, 2);
  assert.equal(reloaded.get(a.id).state, "sent");
  assert.equal(reloaded.get(b.id).state, "acked");
  assert.equal(reloaded.tickSeq, 0);

  const logs = [];
  const partial = DutyQueue.fromJSON({
    version: 1,
    tickSeq: 7,
    items: [
      ...snap.items,
      { id: "du_aaaaaaaaaaaaaaaa", kind: "bogus", workspaceId: "ws-1", createdAt: new Date(BASE).toISOString() },
      snap.items[0],
    ],
  }, { now: c.now, nonceFactory, logger: (line) => logs.push(line) });
  assert.equal(partial.size, 2);
  assert.equal(partial.skipped.length, 2);
  assert.equal(partial.tickSeq, 7);
  assert.equal(logs.length, 2);

  // W70-1：v1 快照读兼容并归一到 v2 身份（subjectKey=null / occurrenceKey="legacy"）
  const legacy = DutyQueue.fromJSON({ version: 1, tickSeq: 0, items: [{ ...snap.items[0], dutyVersion: undefined, subjectKey: undefined, occurrenceKey: undefined, resolvedReason: undefined, lastSeenAt: undefined, softAckAt: undefined, softAckBy: undefined, softAck: undefined }] }, { now: c.now, nonceFactory });
  assert.equal(legacy.size, 1);
  const legacyItem = legacy.list()[0];
  assert.equal(legacyItem.dutyVersion, 1);
  assert.equal(legacyItem.subjectKey, null);
  assert.equal(legacyItem.occurrenceKey, "legacy");
  assert.equal(legacyItem.id, snap.items[0].id, "v1 旧 id 保留");
  assert.throws(() => DutyQueue.fromJSON({ version: 3, items: [] }, { now: c.now }), DutyError);
});

test("DutyQueue: normalizeDutyItem 拒绝非法形状", () => {
  const base = {
    id: "du_0123456789abcdef",
    kind: "node.failed",
    workspaceId: "ws-1",
    campaignId: "c-1",
    revision: 0,
    state: "open",
    attempts: 0,
    createdAt: new Date(BASE).toISOString(),
    updatedAt: new Date(BASE).toISOString(),
  };
  const item = normalizeDutyItem(base);
  assert.equal(item.state, "open");
  assert.equal(item.priority, DUTY_PRIORITY.recovery);
  assert.throws(() => normalizeDutyItem({ ...base, id: "xx" }), DutyError);
  assert.throws(() => normalizeDutyItem({ ...base, kind: "bogus" }), DutyError);
  assert.throws(() => normalizeDutyItem({ ...base, state: "bogus" }), DutyError);
  assert.throws(() => normalizeDutyItem({ ...base, state: "sent", attempts: 0 }), DutyError);
  assert.throws(() => normalizeDutyItem({ ...base, attempts: 4 }), DutyError);
  assert.throws(() => normalizeDutyItem({ ...base, createdAt: "not-a-time" }), DutyError);
});

test("mergeBatch: 合并成一条 [DUTY] ids，按优先级/创建时间排序", () => {
  const { queue } = makeQueue();
  const human = enqueue(queue, { kind: "awaiting-human", campaignId: "c-1" }).item;
  const recovery = enqueue(queue, { kind: "node.failed", campaignId: "c-1" }).item;
  const replan = enqueue(queue, { kind: "planned.unscheduled", campaignId: "c-1" }).item;
  const batch = mergeBatch([recovery, replan, human]);
  assert.deepEqual(batch.ids, [human.id, recovery.id, replan.id]);
  assert.equal(batch.priority, DUTY_PRIORITY.human);
  assert.equal(batch.count, 3);
  assert.equal(batch.text, `[DUTY] ids=${human.id},${recovery.id},${replan.id}`);
  assert.deepEqual(mergeBatch([]), { ids: [], count: 0, priority: null, horizonMs: 60_000, text: "" });
  assert.throws(() => mergeBatch("nope"), DutyError);
  assert.throws(() => mergeBatch([], { horizonMs: 1.5 }), DutyError);
});

test("DutyWakeLimiter: 60s 最小间隔与每小时 12 次上限", () => {
  const c = clock();
  const limiter = new DutyWakeLimiter({ now: c.now });
  assert.equal(limiter.allow(c.now()).ok, true);
  limiter.record(c.now());
  const blocked = limiter.allow(c.now());
  assert.equal(blocked.ok, false);
  assert.equal(blocked.reason, "interval");
  assert.equal(blocked.retryAtMs, BASE + WAKE_MIN_INTERVAL_MS);

  assert.equal(limiter.allow(c.now() + WAKE_MIN_INTERVAL_MS).ok, true);
  // 每 61s 一次，第 12 次后触发小时上限（窗口内已有 12 条）
  for (let index = 0; index < 11; index += 1) {
    c.advance(61_000);
    limiter.record(c.now());
  }
  const hourly = limiter.allow(c.now() + 61_000);
  assert.equal(hourly.ok, false);
  assert.equal(hourly.reason, "hourly");
  assert.equal(hourly.retryAtMs, BASE + 3_600_000);
  // 滑出窗口后恢复
  assert.equal(limiter.allow(BASE + 3_600_000 + 1).ok, true);
  assert.throws(() => new DutyWakeLimiter({ minIntervalMs: -1 }), DutyError);
  assert.throws(() => new DutyWakeLimiter({ maxPerHour: 0 }), DutyError);
});

test("DutyQueue: 状态表导出完整，非法迁移拒绝", () => {
  assert.deepEqual([...DUTY_STATES], ["open", "sent", "acked", "escalated", "frozen"]);
  const { queue } = makeQueue();
  const { item } = enqueue(queue);
  queue.ack(item.id);
  assert.throws(() => queue.freeze(item.id), (error) => {
    assert.equal(error.code, "duty_conflict");
    return true;
  });
  assert.equal(queue.remove(item.id), true);
  assert.equal(queue.remove(item.id), false);
  assert.equal(queue.size, 0);
  assert.equal(queue.get(item.id), null);
});
