import assert from "node:assert/strict";
import test from "node:test";
import {
  CAPACITY_ERROR_STATUS,
  CAPACITY_LIMIT_NAMES,
  CapacityError,
  CapacityScheduler,
} from "../lib/capacity.js";

const UNLIMITED_LIMITS = Object.freeze({
  effectiveK: 2,
  perCampaign: Infinity,
  perModel: Infinity,
  hostSessions: Infinity,
});

/** 断言同步抛 CapacityError（constructor / setLimit 用）。 */
function throwsCapacity(fn, code = "capacity_invalid") {
  assert.throws(fn, (error) => {
    assert.ok(error instanceof CapacityError, `期望 CapacityError，实际 ${error}`);
    assert.equal(error.name, "CapacityError");
    assert.equal(error.code, code);
    assert.equal(error.status, CAPACITY_ERROR_STATUS[code]);
    assert.ok(error.message && error.message.length > 0);
    return true;
  });
}

/** 断言 Promise reject 为指定 code 的 CapacityError（reserve 用）。 */
async function rejectsCapacity(promise, code) {
  await assert.rejects(promise, (error) => {
    assert.ok(error instanceof CapacityError, `期望 CapacityError，实际 ${error}`);
    assert.equal(error.name, "CapacityError");
    assert.equal(error.code, code);
    assert.equal(error.status, CAPACITY_ERROR_STATUS[code]);
    assert.ok(error.message && error.message.length > 0);
    return true;
  });
}

test("常量与构造：默认 limits、snapshot 形状、stats 别名与 now 注入", () => {
  assert.deepEqual([...CAPACITY_LIMIT_NAMES], ["effectiveK", "perCampaign", "perModel", "hostSessions"]);
  assert.equal(CAPACITY_ERROR_STATUS.capacity_aborted, 409);
  assert.equal(CAPACITY_ERROR_STATUS.capacity_invalid, 422);

  const scheduler = new CapacityScheduler({ effectiveK: 2 });
  const snapshot = scheduler.snapshot();
  assert.deepEqual(snapshot, {
    inUse: 0,
    byCampaign: {},
    byModel: {},
    queued: 0,
    effectiveK: 2,
    limits: { ...UNLIMITED_LIMITS },
  });
  assert.deepEqual(scheduler.stats(), snapshot);
  assert.notEqual(scheduler.stats(), scheduler.snapshot(), "每次返回独立对象");

  const clock = { value: 5000 };
  const custom = new CapacityScheduler({
    effectiveK: 5,
    perCampaign: 2,
    perModel: 3,
    hostSessions: 4,
    now: () => clock.value,
  });
  assert.deepEqual(custom.snapshot().limits, {
    effectiveK: 5,
    perCampaign: 2,
    perModel: 3,
    hostSessions: 4,
  });
});

test("构造非法参数：effectiveK 必须 ≥1 整数，其余 limit 必须非负整数或 Infinity", () => {
  for (const effectiveK of [undefined, null, 0, -1, 1.5, NaN, Infinity, "2", {}, []]) {
    throwsCapacity(() => new CapacityScheduler({ effectiveK }));
  }
  throwsCapacity(() => new CapacityScheduler());
  for (const [key, value] of [
    ["perCampaign", -1],
    ["perModel", 1.5],
    ["hostSessions", NaN],
    ["hostSessions", "2"],
    ["perCampaign", -Infinity],
  ]) {
    throwsCapacity(() => new CapacityScheduler({ effectiveK: 2, [key]: value }));
  }
  throwsCapacity(() => new CapacityScheduler({ effectiveK: 2, now: 123 }));
});

test("reserve/release：计数、byCampaign/byModel、reservation 形状与幂等释放", async () => {
  const clock = { value: 1000 };
  const scheduler = new CapacityScheduler({ effectiveK: 4, now: () => clock.value });

  const first = await scheduler.reserve({
    campaignId: "c1",
    role: "execute",
    modelKey: "provider/model-a",
    count: 2,
  });
  assert.deepEqual(Object.keys(first).sort(), [
    "campaignId",
    "count",
    "grantedAt",
    "id",
    "modelKey",
    "release",
    "role",
  ]);
  assert.equal(Object.isFrozen(first), true);
  assert.equal(first.campaignId, "c1");
  assert.equal(first.role, "execute");
  assert.equal(first.modelKey, "provider/model-a");
  assert.equal(first.count, 2);
  assert.equal(first.grantedAt, 1000, "now 必须可注入");
  assert.deepEqual(scheduler.snapshot(), {
    inUse: 2,
    byCampaign: { c1: 2 },
    byModel: { "provider/model-a": 2 },
    queued: 0,
    effectiveK: 4,
    limits: { effectiveK: 4, perCampaign: Infinity, perModel: Infinity, hostSessions: Infinity },
  });

  clock.value = 2000;
  const second = await scheduler.reserve({ campaignId: "c2", role: "verify" });
  assert.equal(second.grantedAt, 2000);
  assert.equal(second.modelKey, null, "缺省 modelKey 为 null");
  assert.equal(scheduler.snapshot().inUse, 3);
  assert.deepEqual(scheduler.snapshot().byModel, { "provider/model-a": 2 }, "null 模型不进入 byModel");

  assert.equal(scheduler.release(first.id), true);
  assert.equal(scheduler.release(first.id), false, "重复 release 幂等");
  assert.equal(scheduler.release("rsv_does_not_exist"), false, "未知 id 不改变状态");
  assert.equal(first.release(), false, "reservation.release 同样幂等");
  assert.deepEqual(scheduler.snapshot(), {
    inUse: 1,
    byCampaign: { c2: 1 },
    byModel: {},
    queued: 0,
    effectiveK: 4,
    limits: { effectiveK: 4, perCampaign: Infinity, perModel: Infinity, hostSessions: Infinity },
  });

  clock.value = 3000;
  const third = await scheduler.reserve({ campaignId: "c3", role: "integrate" });
  assert.equal(third.grantedAt, 3000);
  assert.equal(second.release(), true);
  assert.equal(third.release(), true);
  assert.equal(scheduler.snapshot().inUse, 0);
});

test("effectiveK 是全局总量：第三个跨 campaign 预留排队，release 后立即授予", async () => {
  const scheduler = new CapacityScheduler({ effectiveK: 2 });
  const first = await scheduler.reserve({ campaignId: "a", role: "execute" });
  const second = await scheduler.reserve({ campaignId: "b", role: "verify" });
  assert.equal(scheduler.snapshot().inUse, 2);

  let thirdReservation = null;
  const pending = scheduler.reserve({ campaignId: "c", role: "integrate" }).then((reservation) => {
    thirdReservation = reservation;
    return reservation;
  });
  assert.equal(scheduler.snapshot().queued, 1);
  assert.equal(scheduler.snapshot().inUse, 2);
  assert.equal(thirdReservation, null, "容量不足时不得授予");

  assert.equal(first.release(), true);
  // release 同步调度：记账已切到 c，Promise 在随后的 microtask resolve。
  assert.equal(scheduler.snapshot().inUse, 2);
  assert.equal(scheduler.snapshot().queued, 0);
  assert.deepEqual(scheduler.snapshot().byCampaign, { b: 1, c: 1 });

  const third = await pending;
  assert.equal(third.campaignId, "c");
  assert.equal(thirdReservation, third);
  assert.equal(second.release(), true);
  assert.equal(third.release(), true);
  assert.equal(scheduler.snapshot().inUse, 0);
});

test("FIFO：按 reserve 顺序排队，释放一个进一个", async () => {
  const scheduler = new CapacityScheduler({ effectiveK: 1 });
  const running = await scheduler.reserve({ campaignId: "c0", role: "execute" });
  const order = [];
  const waiters = [
    scheduler.reserve({ campaignId: "c1", role: "execute" }).then((r) => { order.push("c1"); return r; }),
    scheduler.reserve({ campaignId: "c2", role: "execute" }).then((r) => { order.push("c2"); return r; }),
    scheduler.reserve({ campaignId: "c3", role: "execute" }).then((r) => { order.push("c3"); return r; }),
  ];
  assert.equal(scheduler.snapshot().queued, 3);

  running.release();
  const r1 = await waiters[0];
  assert.deepEqual(order, ["c1"]);
  r1.release();
  const r2 = await waiters[1];
  assert.deepEqual(order, ["c1", "c2"]);
  r2.release();
  const r3 = await waiters[2];
  assert.deepEqual(order, ["c1", "c2", "c3"]);
  r3.release();
  assert.deepEqual(scheduler.snapshot(), {
    inUse: 0,
    byCampaign: {},
    byModel: {},
    queued: 0,
    effectiveK: 1,
    limits: { effectiveK: 1, perCampaign: Infinity, perModel: Infinity, hostSessions: Infinity },
  });
});

test("perCampaign：同一 campaign 受并发上限，其他 campaign 不受影响", async () => {
  const scheduler = new CapacityScheduler({ effectiveK: 10, perCampaign: 2 });
  const a1 = await scheduler.reserve({ campaignId: "a", role: "execute" });
  const a2 = await scheduler.reserve({ campaignId: "a", role: "verify" });
  const a3Pending = scheduler.reserve({ campaignId: "a", role: "integrate" });
  assert.equal(scheduler.snapshot().queued, 1);
  assert.deepEqual(scheduler.snapshot().byCampaign, { a: 2 });

  const b1 = await scheduler.reserve({ campaignId: "b", role: "execute" });
  assert.equal(scheduler.snapshot().inUse, 3, "b 不受 a 的 perCampaign 限制");
  assert.equal(scheduler.snapshot().queued, 1);

  a1.release();
  const a3 = await a3Pending;
  assert.equal(a3.campaignId, "a");
  assert.deepEqual(scheduler.snapshot().byCampaign, { a: 2, b: 1 });
  assert.equal(scheduler.snapshot().queued, 0);

  for (const reservation of [a2, a3, b1]) reservation.release();
  assert.equal(scheduler.snapshot().inUse, 0);
});

test("perModel：模型维度独立限流，modelKey=null 不占模型额度", async () => {
  const scheduler = new CapacityScheduler({ effectiveK: 10, perModel: 2 });
  const m1 = await scheduler.reserve({ campaignId: "a", role: "execute", modelKey: "provider/one" });
  const m2 = await scheduler.reserve({ campaignId: "b", role: "execute", modelKey: "provider/one" });
  const m3Pending = scheduler.reserve({ campaignId: "c", role: "execute", modelKey: "provider/one" });
  assert.equal(scheduler.snapshot().queued, 1);
  assert.deepEqual(scheduler.snapshot().byModel, { "provider/one": 2 });

  const other = await scheduler.reserve({ campaignId: "d", role: "execute", modelKey: "provider/two" });
  const noModel = await scheduler.reserve({ campaignId: "e", role: "execute" });
  assert.equal(scheduler.snapshot().inUse, 4);
  assert.deepEqual(scheduler.snapshot().byModel, { "provider/one": 2, "provider/two": 1 });
  assert.equal(scheduler.snapshot().queued, 1, "null 模型不占 provider/one 的额度");

  m1.release();
  const m3 = await m3Pending;
  assert.equal(m3.modelKey, "provider/one");
  assert.deepEqual(scheduler.snapshot().byModel, { "provider/one": 2, "provider/two": 1 });

  for (const reservation of [m2, m3, other, noModel]) reservation.release();
  assert.equal(scheduler.snapshot().inUse, 0);
});

test("hostSessions 与 effectiveK 取 min：宿主上限更小时按宿主上限排队", async () => {
  const scheduler = new CapacityScheduler({ effectiveK: 5, hostSessions: 2 });
  const first = await scheduler.reserve({ campaignId: "a", role: "execute", count: 2 });
  assert.equal(scheduler.snapshot().inUse, 2);

  let secondReservation = null;
  const secondPending = scheduler.reserve({ campaignId: "b", role: "execute" }).then((reservation) => {
    secondReservation = reservation;
    return reservation;
  });
  assert.equal(scheduler.snapshot().queued, 1, "effectiveK=5 但 hostSessions=2，总量只能 2");
  assert.equal(secondReservation, null);

  first.release();
  const second = await secondPending;
  assert.equal(second.campaignId, "b");
  assert.equal(scheduler.snapshot().inUse, 1);

  const filler = await scheduler.reserve({ campaignId: "e", role: "execute" });
  assert.equal(scheduler.snapshot().inUse, 2, "hostSessions=2 已打满");
  const p2 = scheduler.reserve({ campaignId: "c", role: "execute" });
  const p3 = scheduler.reserve({ campaignId: "d", role: "execute" });
  assert.equal(scheduler.snapshot().queued, 2);
  const after = scheduler.setLimit("hostSessions", 4);
  assert.equal(after.inUse, 4, "抬高 hostSessions 后同步放行两个排队者");
  assert.equal(after.queued, 0);
  const [r3, r4] = await Promise.all([p2, p3]);
  assert.equal(scheduler.snapshot().inUse, 4);
  for (const reservation of [second, filler, r3, r4]) reservation.release();
  assert.equal(scheduler.snapshot().inUse, 0);
});

test("count 按整块占用：2+2 超过 effectiveK=3 时整体排队，不拆分", async () => {
  const scheduler = new CapacityScheduler({ effectiveK: 3 });
  const first = await scheduler.reserve({ campaignId: "a", role: "execute", count: 2 });
  const pending = scheduler.reserve({ campaignId: "b", role: "execute", count: 2 });
  assert.equal(scheduler.snapshot().inUse, 2);
  assert.equal(scheduler.snapshot().queued, 1);

  const small = await scheduler.reserve({ campaignId: "c", role: "execute", count: 1 });
  assert.equal(scheduler.snapshot().inUse, 3);
  assert.equal(scheduler.snapshot().queued, 1, "只剩 0 个槽位，count=2 的请求不能进入");

  first.release();
  const second = await pending;
  assert.equal(second.count, 2);
  assert.equal(scheduler.snapshot().inUse, 3);
  assert.deepEqual(scheduler.snapshot().byCampaign, { b: 2, c: 1 });
  second.release();
  small.release();
  assert.equal(scheduler.snapshot().inUse, 0);
});

test("abort：排队中的预留被取消、不泄漏占用，后续 release 不会授予已取消请求", async () => {
  const scheduler = new CapacityScheduler({ effectiveK: 1 });
  const running = await scheduler.reserve({ campaignId: "a", role: "execute" });
  const controller = new AbortController();
  const abortedPending = scheduler.reserve({
    campaignId: "b",
    role: "execute",
    signal: controller.signal,
  });
  const nextPending = scheduler.reserve({ campaignId: "c", role: "execute" });
  assert.equal(scheduler.snapshot().queued, 2);

  controller.abort();
  await rejectsCapacity(abortedPending, "capacity_aborted");
  assert.equal(scheduler.snapshot().queued, 1);
  assert.equal(scheduler.snapshot().inUse, 1);
  assert.deepEqual(scheduler.snapshot().byCampaign, { a: 1 }, "abort 不产生任何占用");

  running.release();
  const next = await nextPending;
  assert.equal(next.campaignId, "c");
  assert.equal(scheduler.snapshot().inUse, 1);
  assert.deepEqual(scheduler.snapshot().byCampaign, { c: 1 });
  next.release();
  assert.equal(scheduler.snapshot().inUse, 0);
});

test("abort：已 aborted 的 signal 立即拒绝且不改变状态；畸形 signal 拒绝", async () => {
  const scheduler = new CapacityScheduler({ effectiveK: 1 });
  const before = scheduler.snapshot();

  const controller = new AbortController();
  controller.abort();
  await rejectsCapacity(
    scheduler.reserve({ campaignId: "a", role: "execute", signal: controller.signal }),
    "capacity_aborted",
  );
  assert.deepEqual(scheduler.snapshot(), before);

  for (const signal of [{}, { aborted: true }, "abort", 42, () => {}]) {
    await rejectsCapacity(
      scheduler.reserve({ campaignId: "a", role: "execute", signal }),
      "capacity_invalid",
    );
  }
  assert.deepEqual(scheduler.snapshot(), before);
});

test("授予后 abort 不自动释放：容量归还只由 release() 决定", async () => {
  const scheduler = new CapacityScheduler({ effectiveK: 1 });
  const controller = new AbortController();
  const running = await scheduler.reserve({
    campaignId: "a",
    role: "execute",
    signal: controller.signal,
  });

  const pending = scheduler.reserve({ campaignId: "b", role: "execute" });
  controller.abort();
  assert.equal(scheduler.snapshot().inUse, 1, "授予后 abort 不能自动归还槽位");
  assert.equal(scheduler.snapshot().queued, 1);
  assert.equal(running.id, (await Promise.resolve(running)).id, "reservation 保持有效");

  running.release();
  const next = await pending;
  assert.equal(next.campaignId, "b");
  next.release();
  assert.equal(scheduler.snapshot().inUse, 0);
});

test("reserve 非法参数：campaignId/role/modelKey/count/options 一律 capacity_invalid", async () => {
  const scheduler = new CapacityScheduler({ effectiveK: 2 });
  const cases = [
    undefined,
    null,
    [],
    "a",
    {},
    { campaignId: "", role: "execute" },
    { campaignId: 42, role: "execute" },
    { campaignId: "a" },
    { campaignId: "a", role: "" },
    { campaignId: "a", role: 5 },
    { campaignId: "a", role: "execute", modelKey: "" },
    { campaignId: "a", role: "execute", modelKey: 5 },
    { campaignId: "a", role: "execute", count: 0 },
    { campaignId: "a", role: "execute", count: -1 },
    { campaignId: "a", role: "execute", count: 1.5 },
    { campaignId: "a", role: "execute", count: Number.NaN },
    { campaignId: "a", role: "execute", count: "1" },
    { campaignId: "a", role: "execute", count: Number.MAX_SAFE_INTEGER + 1 },
    { campaignId: "a", role: "execute", count: Infinity },
  ];
  for (const options of cases) {
    await rejectsCapacity(scheduler.reserve(options), "capacity_invalid");
  }
  assert.deepEqual(scheduler.snapshot(), {
    inUse: 0,
    byCampaign: {},
    byModel: {},
    queued: 0,
    effectiveK: 2,
    limits: { effectiveK: 2, perCampaign: Infinity, perModel: Infinity, hostSessions: Infinity },
  });
});

test("setLimit 调低：不驱逐已占用，新预留排队，释放到界线以下才放行", async () => {
  const scheduler = new CapacityScheduler({ effectiveK: 3 });
  const r1 = await scheduler.reserve({ campaignId: "a", role: "execute" });
  const r2 = await scheduler.reserve({ campaignId: "b", role: "execute" });
  const r3 = await scheduler.reserve({ campaignId: "c", role: "execute" });
  assert.equal(scheduler.snapshot().inUse, 3);

  const afterLower = scheduler.setLimit("effectiveK", 1);
  assert.equal(afterLower.inUse, 3, "调低不驱逐已占用");
  assert.equal(afterLower.effectiveK, 1);
  assert.deepEqual(afterLower.byCampaign, { a: 1, b: 1, c: 1 });

  const pending = scheduler.reserve({ campaignId: "d", role: "execute" });
  assert.equal(scheduler.snapshot().queued, 1);
  r1.release();
  assert.equal(scheduler.snapshot().queued, 1, "inUse=2 仍高于新上限 1");
  r2.release();
  assert.equal(scheduler.snapshot().queued, 1, "inUse=1 已达上限，不能再放行");
  r3.release();
  const granted = await pending;
  assert.equal(granted.campaignId, "d");
  assert.equal(scheduler.snapshot().inUse, 1);
  assert.equal(scheduler.snapshot().queued, 0);
  granted.release();
});

test("setLimit 调高 / 恢复 Infinity：立即调度排队者", async () => {
  const scheduler = new CapacityScheduler({ effectiveK: 4, perCampaign: 1 });
  const first = await scheduler.reserve({ campaignId: "a", role: "execute" });
  const pending = scheduler.reserve({ campaignId: "a", role: "execute" });
  assert.equal(scheduler.snapshot().queued, 1);

  const raised = scheduler.setLimit("perCampaign", 2);
  assert.equal(raised.inUse, 2, "抬高上限后同步授予排队者");
  assert.equal(raised.queued, 0);
  const second = await pending;
  assert.deepEqual(scheduler.snapshot().byCampaign, { a: 2 });

  scheduler.setLimit("perCampaign", Infinity);
  assert.equal(scheduler.snapshot().limits.perCampaign, Infinity);
  assert.equal(scheduler.snapshot().inUse, 2, "恢复 Infinity 不改变已占用");

  first.release();
  second.release();
  assert.equal(scheduler.snapshot().inUse, 0);
});

test("setLimit 非法参数：未知名称/负数/小数/非数字/敏感提升拒绝且状态不变", () => {
  const scheduler = new CapacityScheduler({ effectiveK: 2, perCampaign: 1 });
  const before = scheduler.snapshot();
  for (const [name, value] of [
    ["maxParallel", 2],
    ["", 2],
    ["effectiveK", -1],
    ["effectiveK", 1.5],
    ["effectiveK", NaN],
    ["effectiveK", "2"],
    ["effectiveK", Infinity],
    ["perCampaign", -2],
    ["perModel", NaN],
    ["hostSessions", "3"],
    ["hostSessions", 2.5],
  ]) {
    throwsCapacity(() => scheduler.setLimit(name, value));
  }
  assert.deepEqual(scheduler.snapshot(), before);
});

test("dispose：拒绝排队者、清空占用、之后 reserve/setLimit 拒绝，重复 dispose 幂等", async () => {
  const scheduler = new CapacityScheduler({ effectiveK: 2 });
  const running = await scheduler.reserve({ campaignId: "a", role: "execute", count: 2 });
  const p1 = scheduler.reserve({ campaignId: "b", role: "execute" });
  const p2 = scheduler.reserve({ campaignId: "c", role: "execute" });
  assert.equal(scheduler.snapshot().queued, 2);

  assert.equal(scheduler.dispose(), 2);
  await rejectsCapacity(p1, "capacity_aborted");
  await rejectsCapacity(p2, "capacity_aborted");
  assert.deepEqual(scheduler.snapshot(), {
    inUse: 0,
    byCampaign: {},
    byModel: {},
    queued: 0,
    effectiveK: 2,
    limits: { effectiveK: 2, perCampaign: Infinity, perModel: Infinity, hostSessions: Infinity },
  });
  assert.equal(running.release(), false, "dispose 后旧 reservation 的 release 是 no-op");
  assert.equal(scheduler.release(running.id), false);

  await rejectsCapacity(
    scheduler.reserve({ campaignId: "d", role: "execute" }),
    "capacity_invalid",
  );
  throwsCapacity(() => scheduler.setLimit("effectiveK", 3));
  assert.equal(scheduler.dispose(), 0, "重复 dispose 幂等");
  assert.equal(scheduler.snapshot().inUse, 0);
});

test("排队扫描：跳过当前不可行请求，不让队头 campaign 上限阻塞其他 campaign", async () => {
  const scheduler = new CapacityScheduler({ effectiveK: 2, perCampaign: 1 });
  const a1 = await scheduler.reserve({ campaignId: "a", role: "execute" });
  const b1 = await scheduler.reserve({ campaignId: "b", role: "execute" });
  const a2Pending = scheduler.reserve({ campaignId: "a", role: "execute" });
  const c1Pending = scheduler.reserve({ campaignId: "c", role: "execute" });
  assert.equal(scheduler.snapshot().queued, 2);

  b1.release();
  const c1 = await c1Pending;
  assert.equal(c1.campaignId, "c", "c1 跳过被 perCampaign 卡住的 a2 获得槽位");
  assert.equal(scheduler.snapshot().queued, 1);

  a1.release();
  const a2 = await a2Pending;
  assert.equal(a2.campaignId, "a");
  assert.equal(scheduler.snapshot().inUse, 2);
  c1.release();
  a2.release();
  assert.equal(scheduler.snapshot().inUse, 0);
});

test("峰值证明：10 个 campaign 循环预留，并发峰值不超过 min(effectiveK, hostSessions)", async () => {
  const effectiveK = 3;
  const scheduler = new CapacityScheduler({
    effectiveK,
    perCampaign: 2,
    perModel: 2,
    hostSessions: 4,
  });
  const totalCap = Math.min(effectiveK, 4);
  let peak = 0;
  const violations = [];
  const tasks = [];

  for (let campaign = 0; campaign < 10; campaign += 1) {
    for (let round = 0; round < 4; round += 1) {
      tasks.push((async () => {
        const reservation = await scheduler.reserve({
          campaignId: `campaign-${campaign}`,
          role: round % 2 === 0 ? "execute" : "verify",
          modelKey: `model-${(campaign + round) % 2}`,
        });
        const current = scheduler.snapshot();
        peak = Math.max(peak, current.inUse);
        if (current.inUse > totalCap) violations.push(current.inUse);
        assert.equal(scheduler.snapshot().byCampaign[`campaign-${campaign}`] <= 2, true);
        await Promise.resolve(); // 制造交错：让多个 campaign 的授予/释放交替发生
        reservation.release();
      })());
    }
  }

  // 同步启动 40 个请求后：3 个已授予，其余全部排队（没有真等待、没有 timer）。
  assert.equal(scheduler.snapshot().inUse, 3);
  assert.equal(scheduler.snapshot().queued, 37);

  await Promise.all(tasks);

  assert.deepEqual(violations, [], `出现超过 ${totalCap} 的并发`);
  assert.ok(peak <= totalCap, `峰值 ${peak} 超过 min(effectiveK, hostSessions)=${totalCap}`);
  assert.equal(peak, totalCap, "40 个请求足以把容量打满");
  assert.equal(scheduler.snapshot().inUse, 0);
  assert.equal(scheduler.snapshot().queued, 0);
  assert.deepEqual(scheduler.snapshot().byCampaign, {});
  assert.deepEqual(scheduler.snapshot().byModel, {});
  assert.equal(scheduler.release("rsv_1"), false, "全部释放后不会重复归还");
});
