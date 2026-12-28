/**
 * duty-wake-limiter.test.js — DUTY 唤醒限速（每项目负责人独立 60s 间隔、每小时 12 次）。
 *
 * 覆盖：
 * - fresh 在 60 秒内被限速，满 60 秒恢复；1 小时窗口上限（12 次）触发后不再发送，窗口滚动后恢复；
 * - 两个不同 owner 各用独立 limiter，互不压制；
 * - 同一 owner 同一 tick 首次 fresh 优先，fresh 成功后 resend 本窗口不发送且不 markSent，下一窗口可重试；
 * - resend 同样受同一 owner limiter 约束；仅 delivered===true 才 record/markSent，失败不 record 可重试；
 * - owner 级上次成功 kind 交替优先：持续 fresh 下 overdue resend 有限窗口内获得重试/升级，持续 resend 下 fresh 仍获槽位；
 * - 被限速跳过的 fresh/resend 不丢失，条目保留原状态并在后续 tick 重新出现，限速窗口恢复后可继续。
 */
import assert from "node:assert/strict";
import test from "node:test";
import { ClusterEngine } from "../lib/engine.js";
import { LedgerStore } from "../lib/ledger.js";
import { MODEL_CATALOG, withTempDir } from "./fake-runner.mjs";

const AT = Date.parse("2026-12-24T12:00:00.000Z");
const MIN = 60_000;
const HOUR = 60 * MIN;

async function setup(t, { failOwners = new Set() } = {}) {
  const tmp = withTempDir("ac-duty-wake-limiter-");
  t.after(() => tmp.cleanup());
  const clock = { ms: AT };
  const attempts = [];
  const delivered = [];
  const failing = new Set(failOwners);
  const agents = {
    get: (id) => ({
      id,
      status: "active",
      async steer(message) {
        attempts.push({ ownerId: id, message });
        if (failing.has(id)) throw new Error(`steer down: ${id}`);
        delivered.push({ ownerId: id, message, at: clock.ms });
      },
    }),
  };
  const ctx = { get: (name) => (name === "agents" ? agents : null) };
  const engine = new ClusterEngine(ctx, {
    store: new LedgerStore(tmp.dir),
    runner: {},
    config: { modelCatalog: MODEL_CATALOG, now: () => new Date(clock.ms) },
    logger: () => {},
  });
  await engine.init();
  return { engine, clock, attempts, delivered, failing };
}

function enqueue(engine, occurrence, { workspaceId = "ws-a", now = AT, kind = "campaign.blocked" } = {}) {
  const result = engine.duty.enqueue({
    workspaceId,
    kind,
    revision: 1,
    payload: { occurrence },
    subjectKey: "sub",
    occurrenceKey: occurrence,
    now,
  });
  assert.equal(result.created, true, JSON.stringify(result));
  return result.item;
}

test("duty limiter：fresh 60 秒内被限速、满 60 秒恢复；每小时 12 次上限触发后滚动窗口恢复", async (t) => {
  const { engine, delivered } = await setup(t);
  try {
    const d0 = enqueue(engine, "fresh-0", { now: AT });
    const first = await engine.wakeDuty({ now: AT, projectOwnerSessionId: "owner-a" });
    assert.equal(first.woken, 1);
    assert.equal(delivered.length, 1);
    assert.equal(engine.duty.get(d0.id).state, "sent");

    const d1 = enqueue(engine, "fresh-1", { now: AT + 30_000 });
    const throttled = await engine.wakeDuty({ now: AT + 30_000, projectOwnerSessionId: "owner-a" });
    assert.equal(throttled.woken, 0, "60 秒内不得再次唤醒");
    assert.equal(throttled.skipped, "wake_throttled");
    assert.equal(delivered.length, 1);
    assert.equal(engine.duty.get(d1.id).state, "open", "被限速的 fresh 保持 open 供后续重试");

    const recovered = await engine.wakeDuty({ now: AT + MIN, projectOwnerSessionId: "owner-a" });
    assert.equal(recovered.woken, 1, "满 60 秒后恢复投递");
    assert.equal(delivered.length, 2);
    assert.equal(engine.duty.get(d1.id).state, "sent");
    // 本用例只验证 fresh 的小时上限：确认已发送项，避免它们到 5 分钟后进入 resend 干扰窗口计数。
    for (const item of engine.duty.list({ state: "sent" })) {
      engine.duty.ack(item.id, { resolvedBy: "human", at: AT + MIN });
    }

    // 已在 AT、AT+1min 成功 2 次；继续到每分钟共成功 12 次（AT..AT+11min），第 13 次被小时窗口拒绝。
    const sentBefore = delivered.length;
    for (let i = 2; i <= 11; i += 1) {
      enqueue(engine, `hourly-${i}`, { now: AT + i * MIN });
      const res = await engine.wakeDuty({ now: AT + i * MIN, projectOwnerSessionId: "owner-a" });
      assert.equal(res.woken, 1, `第 ${i + 1} 次应允许`);
      for (const item of engine.duty.list({ state: "sent" })) {
        engine.duty.ack(item.id, { resolvedBy: "human", at: AT + i * MIN });
      }
    }
    assert.equal(delivered.length - sentBefore, 10);
    const dLimit = enqueue(engine, "hourly-limit", { now: AT + 12 * MIN });
    const limited = await engine.wakeDuty({ now: AT + 12 * MIN, projectOwnerSessionId: "owner-a" });
    assert.equal(limited.woken, 0);
    assert.equal(limited.skipped, "wake_throttled", "滚动 1 小时窗口达到 12 次上限后限速");
    assert.equal(engine.duty.get(dLimit.id).state, "open");

    const afterHour = await engine.wakeDuty({ now: AT + HOUR, projectOwnerSessionId: "owner-a" });
    assert.equal(afterHour.woken, 1, "窗口滚动滑出旧记录后恢复");
    assert.equal(engine.duty.get(dLimit.id).state, "sent", "被限速的 fresh 最终不会永久卡死");
  } finally {
    engine.dispose();
  }
});

test("duty limiter：两个不同 owner 各自独立限速，互不压制", async (t) => {
  const { engine, delivered } = await setup(t);
  try {
    const da = enqueue(engine, "iso-a", { workspaceId: "ws-a" });
    const a1 = await engine.wakeDuty({ now: AT, projectOwnerSessionId: "owner-a" });
    assert.equal(a1.woken, 1);
    assert.equal(engine.duty.get(da.id).state, "sent");

    const db = enqueue(engine, "iso-b", { workspaceId: "ws-b" });
    const b1 = await engine.wakeDuty({ now: AT + 10_000, projectOwnerSessionId: "owner-b" });
    assert.equal(b1.woken, 1, "owner-b 不受 owner-a 的 60 秒窗口影响");
    assert.equal(engine.duty.get(db.id).state, "sent");
    assert.deepEqual(delivered.map((item) => item.ownerId), ["owner-a", "owner-b"]);

    const da2 = enqueue(engine, "iso-a2", { workspaceId: "ws-a" });
    const a2 = await engine.wakeDuty({ now: AT + 20_000, projectOwnerSessionId: "owner-a" });
    assert.equal(a2.woken, 0);
    assert.equal(a2.skipped, "wake_throttled", "同一 owner 仍被自己的窗口限速");
    assert.equal(engine.duty.get(da2.id).state, "open");
  } finally {
    engine.dispose();
  }
});

test("duty limiter：同一 owner 同 tick fresh 成功后 resend 不再发、不 markSent；下一窗口 resend 可重试", async (t) => {
  const { engine, delivered } = await setup(t);
  try {
    const resend = enqueue(engine, "resend-same-tick", { now: AT });
    const sent = engine.duty.markSent(resend.id, { nonce: resend.nonce, messageId: resend.id, at: AT });
    assert.equal(sent.attempt, 1);
    const dueAt = AT + 5 * MIN;
    const fresh = enqueue(engine, "fresh-same-tick", { now: dueAt });

    const result = await engine.wakeDuty({ now: dueAt, projectOwnerSessionId: "owner-a" });
    assert.equal(result.woken, 1, "fresh 优先投递");
    assert.equal(result.resent, 0, "同一 tick 的 resend 受同一 owner limiter 压制");
    assert.equal(result.skipped, "wake_throttled");
    assert.equal(delivered.length, 1, "同一 owner 同一 tick 合计只发一条");
    assert.equal(engine.duty.get(fresh.id).state, "sent");
    assert.equal(engine.duty.get(resend.id).attempts, 1, "被限速的 resend 不得 markSent 累加 attempts");
    assert.equal(engine.duty.get(resend.id).state, "sent");

    const retry = await engine.wakeDuty({ now: dueAt + MIN, projectOwnerSessionId: "owner-a" });
    assert.equal(retry.resent, 1, "下一限速窗口 resend 重试成功");
    assert.equal(delivered.length, 2);
    assert.equal(engine.duty.get(resend.id).attempts, 2);
    assert.equal(delivered[1].message.source.resend, true);
  } finally {
    engine.dispose();
  }
});

test("duty limiter：resend 送达后才 record/markSent；失败不 record、不丢重试，成功后再限制同一 owner", async (t) => {
  const { engine, clock, attempts, delivered, failing } = await setup(t, { failOwners: new Set(["owner-a"]) });
  try {
    const resend = enqueue(engine, "resend-retry", { now: AT });
    const sent = engine.duty.markSent(resend.id, { nonce: resend.nonce, messageId: resend.id, at: AT - 5 * MIN });
    assert.equal(sent.attempt, 1);
    clock.ms = AT;

    const failed = await engine.wakeDuty({ now: AT, projectOwnerSessionId: "owner-a" });
    assert.equal(failed.resent, 0);
    assert.equal(failed.skipped, "send_failed");
    assert.equal(attempts.length, 1, "尝试过投递");
    assert.equal(delivered.length, 0);
    assert.equal(engine.duty.get(resend.id).attempts, 1, "失败不 markSent");
    assert.equal(engine.duty.get(resend.id).state, "sent");

    // 失败不消耗限速窗口：同一时刻可立即重试。
    failing.delete("owner-a");
    const ok = await engine.wakeDuty({ now: AT + 1, projectOwnerSessionId: "owner-a" });
    assert.equal(ok.resent, 1);
    assert.equal(delivered.length, 1);
    assert.equal(engine.duty.get(resend.id).attempts, 2, "送达后才 markSent");

    const nextFresh = enqueue(engine, "after-resend", { now: AT + 30_000 });
    const throttled = await engine.wakeDuty({ now: AT + 30_000, projectOwnerSessionId: "owner-a" });
    assert.equal(throttled.woken, 0);
    assert.equal(throttled.skipped, "wake_throttled", "resend 送达同样 record 到该 owner 限速窗口");
    assert.equal(engine.duty.get(nextFresh.id).state, "open");
  } finally {
    engine.dispose();
  }
});

test("duty limiter：持续 fresh 下 overdue resend 有限窗口内获得重发并最终升级，限速规则不被破坏", async (t) => {
  const { engine, clock, delivered } = await setup(t);
  try {
    // resend 与 fresh 放在不同 workspace group，但解析到同一 owner，验证公平状态按 owner 而非 workspace。
    const resend = enqueue(engine, "resend-starve", { workspaceId: "ws-b", now: AT });
    const seeded = engine.duty.markSent(resend.id, { nonce: resend.nonce, messageId: resend.id, at: AT });
    assert.equal(seeded.attempt, 1);

    let freshWoken = 0;
    let resendSent = 0;
    for (let i = 0; i <= 180; i += 1) {
      const at = AT + i * MIN;
      clock.ms = at;
      enqueue(engine, `fresh-starve-${i}`, { workspaceId: "ws-a", now: at });
      const result = await engine.wakeDuty({ now: at, projectOwnerSessionId: "owner-a" });
      freshWoken += result.woken;
      resendSent += result.resent;
    }

    const finalResend = engine.duty.get(resend.id);
    assert.ok(resendSent >= 1, `持续 fresh 下 resend 仍应获得重发（实际 resent=${resendSent}）`);
    assert.ok(finalResend.attempts >= 2, "resend attempts 必须增长");
    assert.equal(finalResend.state, "escalated", "resend 达到发送上限后应在后续 overdue sweep 升级，不能无限卡住");
    assert.ok(freshWoken > 0, "fresh 仍持续获得槽位");

    // limiter 规则：相邻成功投递至少 60 秒；任意滚动 1 小时窗口不超过 12 次成功。
    assert.ok(delivered.length > 0);
    for (let i = 1; i < delivered.length; i += 1) {
      assert.ok(delivered[i].at - delivered[i - 1].at >= MIN, "相邻成功投递间隔不得小于 60 秒");
    }
    for (const item of delivered) {
      const count = delivered.filter((other) => other.at > item.at - HOUR && other.at <= item.at).length;
      assert.ok(count <= 12, `滚动 1 小时窗口成功投递不得超过 12 次（实际 ${count}）`);
    }
  } finally {
    engine.dispose();
  }
});

test("duty limiter：持续 resend 下 fresh 仍按 owner 公平获得槽位，不被反向饿死", async (t) => {
  const { engine, clock, delivered } = await setup(t);
  try {
    for (let i = 0; i < 8; i += 1) {
      const item = enqueue(engine, `resend-backlog-${i}`, { now: AT - 5 * MIN });
      engine.duty.markSent(item.id, { nonce: item.nonce, messageId: item.id, at: AT - 5 * MIN });
    }
    let freshWoken = 0;
    let resendSent = 0;
    for (let i = 0; i < 24; i += 1) {
      const at = AT + i * MIN;
      clock.ms = at;
      enqueue(engine, `fresh-vs-resend-${i}`, { now: at });
      const result = await engine.wakeDuty({ now: at, projectOwnerSessionId: "owner-a" });
      freshWoken += result.woken;
      resendSent += result.resent;
    }
    assert.ok(resendSent > 0, "resend backlog 应获得槽位");
    assert.ok(freshWoken > 0, `持续 resend 下 fresh 仍应获得槽位（实际 freshWoken=${freshWoken}）`);
    for (let i = 1; i < delivered.length; i += 1) {
      assert.ok(delivered[i].at - delivered[i - 1].at >= MIN, "同一 owner 相邻成功投递仍遵守 60 秒间隔");
    }
  } finally {
    engine.dispose();
  }
});

test("duty limiter：同一 owner 多 workspace 多条 fresh 同 tick 只投递一条、skipped 非空、剩余 open 下窗口再发", async (t) => {
  const { engine, delivered } = await setup(t);
  try {
    const items = [
      enqueue(engine, "multi-fresh-a", { workspaceId: "ws-a" }),
      enqueue(engine, "multi-fresh-b", { workspaceId: "ws-b" }),
      enqueue(engine, "multi-fresh-c", { workspaceId: "ws-c" }),
    ];
    const first = await engine.wakeDuty({ now: AT, projectOwnerSessionId: "owner-a" });
    assert.equal(first.woken, 1, "同一 owner 每窗口最多成功投递一条");
    assert.equal(first.resent, 0);
    assert.equal(delivered.length, 1);
    assert.equal(first.skipped, "wake_throttled", "仍有同 owner 未投递 fresh 时必须报告 wake_throttled");
    const statesAfterFirst = items.map((item) => engine.duty.get(item.id).state);
    assert.equal(statesAfterFirst.filter((state) => state === "sent").length, 1);
    assert.equal(statesAfterFirst.filter((state) => state === "open").length, 2, "剩余 2 条保持 open");

    const second = await engine.wakeDuty({ now: AT + MIN, projectOwnerSessionId: "owner-a" });
    assert.equal(second.woken, 1, "下一限速窗口再投递一条");
    assert.equal(delivered.length, 2);
    assert.equal(second.skipped, "wake_throttled", "仍剩 1 条未投递 fresh");
    const statesAfterSecond = items.map((item) => engine.duty.get(item.id).state);
    assert.equal(statesAfterSecond.filter((state) => state === "sent").length, 2);
    assert.equal(statesAfterSecond.filter((state) => state === "open").length, 1);
  } finally {
    engine.dispose();
  }
});

test("duty limiter：并发两个 wakeDuty 只有一个进入投递，第二个立即 wake_in_flight 且不写状态", async (t) => {
  const { engine, clock, delivered } = await setup(t);
  try {
    const item = enqueue(engine, "concurrent-wake-item", { now: AT });
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    let calls = 0;
    const originalSteer = engine.steerSession.bind(engine);
    engine.steerSession = async (sessionId, payload) => {
      calls += 1;
      if (calls === 1) await gate;
      return originalSteer(sessionId, payload);
    };

    const p1 = engine.wakeDuty({ now: AT, projectOwnerSessionId: "owner-a" });
    const p2 = engine.wakeDuty({ now: AT, projectOwnerSessionId: "owner-a" });
    await new Promise((resolve) => setTimeout(resolve, 20));
    release();
    const [r1, r2] = await Promise.all([p1, p2]);
    assert.equal(calls, 1, "并发的第二次调用不得再进入投递");
    assert.equal(delivered.length, 1);
    const results = [r1, r2];
    assert.equal(results.filter((result) => result.woken === 1).length, 1);
    const rejected = results.find((result) => result.skipped === "wake_in_flight");
    assert.ok(rejected, "第二个并发调用应返回 wake_in_flight");
    assert.equal(rejected.woken, 0);
    assert.equal(rejected.resent, 0);
    assert.equal(rejected.escalated, 0);
    assert.equal(rejected.workspaces, 0);
    const after = engine.duty.get(item.id);
    assert.equal(after.state, "sent");
    assert.equal(after.attempts, 1, "并发不得把同一 fresh 的 attempts 记为 2");
    assert.equal(engine.dutyWakeInFlight, false, "try/finally 必须在完成后释放 in-flight 守卫");

    // in-flight 释放后，下一限速窗口串行调用可正常再发。
    const next = enqueue(engine, "after-concurrent", { now: AT + MIN });
    clock.ms = AT + MIN;
    const again = await engine.wakeDuty({ now: AT + MIN, projectOwnerSessionId: "owner-a" });
    assert.equal(again.woken, 1, "释放后下一窗口可正常投递");
    assert.notEqual(again.skipped, "wake_in_flight");
    assert.equal(engine.duty.get(next.id).state, "sent");
    assert.equal(delivered.length, 2);
  } finally {
    engine.dispose();
  }
});
