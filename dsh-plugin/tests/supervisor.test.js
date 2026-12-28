/**
 * supervisor.test.js — 可销毁 tick 环 + 汇报投递状态机的单测（P0-5）。
 *
 * 运行：cd dsh-plugin && node --test tests/supervisor.test.js
 * 全部用 tests/helpers/clock.mjs 的假时钟驱动：不 sleep、不依赖真实 timer。
 * 覆盖：start/stop/dispose 幂等、tick 异常不中断、interval 边界、无 timer 残留、
 * 投递成功/重试/失败三态、attempts/error/deliveryState、并发去重。
 */
import assert from "node:assert/strict";
import test from "node:test";
import {
  MAX_ERROR_LENGTH,
  MAX_INTERVAL_MS,
  MIN_INTERVAL_MS,
  ReportDelivery,
  ReportDeliveryError,
  Supervisor,
  SupervisorError,
} from "../lib/supervisor.js";
import { createClock } from "./helpers/clock.mjs";

/** 构造注入假时钟的 Supervisor，并收集 tick/error 调用。 */
function makeRig({ onTick, onError, now } = {}) {
  const clock = createClock({ start: 0 });
  const calls = { ticks: [], errors: [] };
  const supervisor = new Supervisor({
    now: now ?? (() => clock.now()),
    setTimer: (fn, ms) => clock.setTimeout(fn, ms),
    clearTimer: (id) => clock.clearTimeout(id),
    onTick: onTick ?? (({ now: at }) => calls.ticks.push(at)),
    onError: onError ?? ((error) => calls.errors.push(error)),
  });
  return { clock, supervisor, calls };
}

function expectSupervisorError(fn, code, status) {
  assert.throws(fn, (error) => {
    assert.ok(error instanceof SupervisorError, `期望 SupervisorError，实际 ${error}`);
    assert.equal(error.name, "SupervisorError");
    assert.equal(error.code, code);
    assert.equal(error.status, status);
    assert.ok(error.message.length > 0);
    return true;
  });
}

async function expectDeliveryError(fn, code, status) {
  await assert.rejects(fn, (error) => {
    assert.ok(error instanceof ReportDeliveryError, `期望 ReportDeliveryError，实际 ${error}`);
    assert.equal(error.name, "ReportDeliveryError");
    assert.equal(error.code, code);
    assert.equal(error.status, status);
    assert.ok(error.message.length > 0);
    return true;
  });
}

// ---------------------------------------------------------------- Supervisor

test("Supervisor: 初始 state 字段固定，未启动不排 timer", () => {
  const { clock, supervisor } = makeRig();
  assert.deepEqual(supervisor.state(), {
    running: false,
    intervalMs: null,
    ticks: 0,
    lastTickAt: null,
    disposed: false,
  });
  assert.equal(clock.pendingCount(), 0);
});

test("Supervisor: intervalMs 边界 60s..24h 接受，越界/非整数 fail-closed", () => {
  for (const intervalMs of [MIN_INTERVAL_MS, MAX_INTERVAL_MS]) {
    const { clock, supervisor } = makeRig();
    const state = supervisor.start({ intervalMs });
    assert.equal(state.running, true);
    assert.equal(state.intervalMs, intervalMs);
    assert.equal(clock.pendingCount(), 1);
    supervisor.stop();
    assert.equal(clock.pendingCount(), 0);
  }
  for (const intervalMs of [MIN_INTERVAL_MS - 1, MAX_INTERVAL_MS + 1, NaN, 1.5, "60000", null, undefined]) {
    const { supervisor } = makeRig();
    expectSupervisorError(() => supervisor.start({ intervalMs }), "invalid_interval", 422);
    assert.equal(supervisor.state().running, false);
  }
});

test("Supervisor: start 后 advance 精确触发 tick，state 计数同步", () => {
  const { clock, supervisor, calls } = makeRig();
  supervisor.start({ intervalMs: 60_000 });
  assert.equal(clock.pendingCount(), 1);

  clock.advance(59_999);
  assert.equal(supervisor.state().ticks, 0);
  assert.deepEqual(calls.ticks, []);

  clock.advance(1);
  assert.equal(supervisor.state().ticks, 1);
  assert.equal(supervisor.state().lastTickAt, 60_000);
  assert.deepEqual(calls.ticks, [60_000]);

  clock.advance(120_000); // 120s、180s 两次（固定延迟，逐次重排）
  assert.equal(supervisor.state().ticks, 3);
  assert.deepEqual(calls.ticks, [60_000, 120_000, 180_000]);
  assert.equal(clock.pendingCount(), 1);
  supervisor.dispose();
});

test("Supervisor: 重复 start 幂等——不重复排 timer、不改 interval", () => {
  const { clock, supervisor } = makeRig();
  supervisor.start({ intervalMs: 60_000 });
  const first = supervisor.start({ intervalMs: 120_000 });
  assert.equal(first.intervalMs, 60_000);
  assert.equal(clock.pendingCount(), 1);
  clock.advance(60_000);
  assert.equal(supervisor.state().ticks, 1);
  assert.equal(clock.pendingCount(), 1);
  supervisor.dispose();
});

test("Supervisor: stop 幂等清 timer，可再次 start；无残留 timer", () => {
  const { clock, supervisor } = makeRig();
  supervisor.start({ intervalMs: 60_000 });
  clock.advance(60_000);
  assert.equal(supervisor.state().ticks, 1);

  supervisor.stop();
  supervisor.stop();
  assert.equal(clock.pendingCount(), 0);
  assert.equal(supervisor.state().running, false);
  clock.advance(600_000);
  assert.equal(supervisor.state().ticks, 1);

  // stop 后可再次 start，计数连续
  supervisor.start({ intervalMs: 60_000 });
  clock.advance(60_000);
  assert.equal(supervisor.state().ticks, 2);
  supervisor.dispose();
});

test("Supervisor: dispose 运行中清 timer，之后 start/tick 抛 409 且幂等", () => {
  const { clock, supervisor } = makeRig();
  supervisor.start({ intervalMs: 60_000 });
  assert.equal(clock.pendingCount(), 1);

  const state = supervisor.dispose();
  assert.equal(state.running, false);
  assert.equal(state.disposed, true);
  assert.equal(clock.pendingCount(), 0);
  clock.advance(600_000);
  assert.equal(supervisor.state().ticks, 0);

  expectSupervisorError(() => supervisor.start({ intervalMs: 60_000 }), "supervisor_disposed", 409);
  expectSupervisorError(() => supervisor.tick(1), "supervisor_disposed", 409);

  // 重复 dispose / stop 幂等，不再抛
  assert.equal(supervisor.dispose().disposed, true);
  assert.equal(supervisor.stop().running, false);
});

test("Supervisor: 手动 tick 可不 start，默认取注入 now()", () => {
  const { clock, supervisor, calls } = makeRig();
  const result = supervisor.tick();
  assert.deepEqual(result, { ticked: true, at: 0 });
  assert.deepEqual(calls.ticks, [0]);
  clock.advance(42_000);
  assert.deepEqual(supervisor.tick(), { ticked: true, at: 42_000 });
  assert.equal(supervisor.state().ticks, 2);
  assert.equal(supervisor.state().lastTickAt, 42_000);
});

test("Supervisor: tick 时间非法 fail-closed，且不计数", () => {
  const { supervisor } = makeRig();
  for (const at of [NaN, Infinity, -Infinity, "100"]) {
    expectSupervisorError(() => supervisor.tick(at), "invalid_tick_time", 422);
  }
  assert.equal(supervisor.state().ticks, 0);
  assert.equal(supervisor.state().lastTickAt, null);
});

test("Supervisor: onTick 抛错交 onError，循环不断并继续排 timer", () => {
  let n = 0;
  const { clock, supervisor, calls } = makeRig({
    onTick: ({ now: at }) => {
      n += 1;
      calls.ticks.push(at);
      if (n === 1) throw new Error("tick boom");
    },
  });
  supervisor.start({ intervalMs: 60_000 });

  clock.advance(60_000); // 第 1 次抛错
  assert.equal(calls.errors.length, 1);
  assert.equal(calls.errors[0].message, "tick boom");
  assert.equal(supervisor.state().ticks, 1);
  assert.equal(clock.pendingCount(), 1);

  clock.advance(60_000); // 第 2 次正常
  assert.equal(calls.errors.length, 1);
  assert.equal(supervisor.state().ticks, 2);
  clock.advance(60_000);
  assert.equal(supervisor.state().ticks, 3);
  supervisor.dispose();
});

test("Supervisor: onError 自身抛错也不会杀死心跳", () => {
  const { clock, supervisor, calls } = makeRig({
    onTick: () => {
      throw new Error("tick boom");
    },
    onError: (error) => {
      calls.errors.push(error);
      throw new Error("handler boom");
    },
  });
  supervisor.start({ intervalMs: 60_000 });
  clock.advance(60_000);
  clock.advance(60_000);
  assert.equal(calls.errors.length, 2);
  assert.equal(supervisor.state().ticks, 2);
  assert.equal(supervisor.state().running, true);
  assert.equal(supervisor.lastHandlerError().message, "handler boom");
  supervisor.dispose();
});

test("Supervisor: onTick 内 stop 后不再重排 timer", () => {
  const { clock, supervisor, calls } = makeRig({
    onTick: () => {
      calls.ticks.push("tick");
      supervisor.stop();
    },
  });
  supervisor.start({ intervalMs: 60_000 });
  clock.advance(60_000);
  assert.equal(calls.ticks.length, 1);
  assert.equal(clock.pendingCount(), 0);
  assert.equal(supervisor.state().running, false);
  clock.advance(600_000);
  assert.equal(calls.ticks.length, 1);
});

test("Supervisor: onTick 内 dispose 后循环终止且无残留 timer", () => {
  const { clock, supervisor, calls } = makeRig({
    onTick: () => {
      calls.ticks.push("tick");
      supervisor.dispose();
    },
  });
  supervisor.start({ intervalMs: 60_000 });
  clock.advance(60_000);
  assert.equal(calls.ticks.length, 1);
  assert.equal(clock.pendingCount(), 0);
  assert.equal(supervisor.state().disposed, true);
  expectSupervisorError(() => supervisor.start({ intervalMs: 60_000 }), "supervisor_disposed", 409);
});

test("Supervisor: immediate=true 先同步 tick，再按 interval 调度", () => {
  const { clock, supervisor, calls } = makeRig();
  const state = supervisor.start({ intervalMs: 60_000, immediate: true });
  assert.equal(state.ticks, 1);
  assert.equal(state.lastTickAt, 0);
  assert.deepEqual(calls.ticks, [0]);
  assert.equal(clock.pendingCount(), 1);

  clock.advance(60_000);
  assert.equal(supervisor.state().ticks, 2);
  assert.deepEqual(calls.ticks, [0, 60_000]);
  supervisor.dispose();
});

test("Supervisor: async onTick 的 rejection 交 onError，不产生 unhandledRejection", async () => {
  const { clock, supervisor, calls } = makeRig({
    onTick: async () => {
      throw new Error("async tick boom");
    },
  });
  supervisor.start({ intervalMs: 60_000 });
  clock.advance(60_000);
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(calls.errors.length, 1);
  assert.equal(calls.errors[0].message, "async tick boom");
  assert.equal(supervisor.lastError().message, "async tick boom");

  clock.advance(60_000);
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(calls.errors.length, 2);
  assert.equal(supervisor.state().ticks, 2);
  assert.equal(clock.pendingCount(), 1);
  supervisor.dispose();
});

test("Supervisor: 注入项非法直接 TypeError（不静默降级）", () => {
  assert.throws(() => new Supervisor({ now: 1 }), TypeError);
  assert.throws(() => new Supervisor({ setTimer: "x" }), TypeError);
  assert.throws(() => new Supervisor({ clearTimer: null }), TypeError);
  assert.throws(() => new Supervisor({ onTick: 1 }), TypeError);
  assert.throws(() => new Supervisor({ onError: 1 }), TypeError);
});

// ---------------------------------------------------------------- ReportDelivery

function makeDelivery({ send, maxAttempts, now } = {}) {
  const calls = [];
  const delivery = new ReportDelivery({
    now: now ?? (() => 1_000),
    maxAttempts,
    send: send ?? (async (report, meta) => {
      calls.push({ id: report.id, text: report.text, meta });
    }),
  });
  return { delivery, calls };
}

test("ReportDelivery: enqueue 归一 pending 记录；同 id 重复入队幂等", () => {
  const { delivery } = makeDelivery();
  const report = delivery.enqueue({
    id: "rep-1",
    kind: "digest",
    text: "无进度汇报",
    campaignId: "c-1",
  });
  assert.equal(report.id, "rep-1");
  assert.equal(report.kind, "digest");
  assert.equal(report.text, "无进度汇报");
  assert.equal(report.campaignId, "c-1");
  assert.equal(report.attempts, 0);
  assert.equal(report.deliveryState, "pending");
  assert.equal(report.error, null);
  assert.equal(report.createdAt, new Date(1_000).toISOString());
  assert.equal(report.deliveredAt, null);
  assert.deepEqual(delivery.pending(), [report]);
  assert.deepEqual(delivery.list(), [report]);

  const duplicate = delivery.enqueue({ id: "rep-1", kind: "p0", text: "另一条" });
  assert.equal(duplicate, report, "重复 id 应返回已有记录，不覆盖");
  assert.equal(delivery.list().length, 1);
});

test("ReportDelivery: 输入校验 fail-closed（send/maxAttempts/字段）", () => {
  assert.throws(() => new ReportDelivery({}), TypeError);
  assert.throws(() => new ReportDelivery({ send: "x" }), TypeError);
  for (const maxAttempts of [0, 101, 1.5, NaN]) {
    assert.throws(
      () => new ReportDelivery({ maxAttempts, send: async () => {} }),
      (error) => error instanceof ReportDeliveryError
        && error.code === "invalid_max_attempts"
        && error.status === 422,
    );
  }

  const { delivery } = makeDelivery();
  assert.throws(() => delivery.enqueue(), (error) => error.code === "invalid_report_id" && error.status === 422);
  assert.throws(() => delivery.enqueue({ id: " rep-1", kind: "digest", text: "x" }), (error) => error.code === "invalid_report_id");
  assert.throws(() => delivery.enqueue({ id: "rep-1", kind: " ", text: "x" }), (error) => error.code === "invalid_report_kind");
  assert.throws(() => delivery.enqueue({ id: "rep-1", kind: "digest", text: "" }), (error) => error.code === "invalid_report_text");
  assert.throws(() => delivery.enqueue({ id: "rep-1", kind: "digest", text: "x", campaignId: "" }), (error) => error.code === "invalid_campaign_id");
  assert.throws(() => delivery.enqueue({ id: "rep-1", kind: "digest", text: "x", campaignId: "bad\u0000id" }), (error) => error.code === "invalid_campaign_id");
  assert.equal(delivery.list().length, 0);
});

test("ReportDelivery: 首次成功 delivered，attempts 保持 0 且不再重复 send", async () => {
  const { delivery, calls } = makeDelivery();
  const report = delivery.enqueue({ id: "rep-1", kind: "digest", text: "hi", campaignId: "c-1" });
  const result = await delivery.attempt(report);

  assert.equal(result.ok, true);
  assert.equal(result.state, "delivered");
  assert.equal(result.attempts, 0);
  assert.equal(result.error, null);
  assert.equal(report.deliveryState, "delivered");
  assert.equal(report.error, null);
  assert.equal(typeof report.deliveredAt, "string");
  assert.deepEqual(delivery.pending(), []);
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0], {
    id: "rep-1",
    text: "hi",
    meta: { attempt: 1, maxAttempts: 3 },
  });

  const again = await delivery.attempt(report);
  assert.equal(again.ok, true);
  assert.equal(again.state, "delivered");
  assert.equal(calls.length, 1, "终止态不得重复调用 send");
});

test("ReportDelivery: 失败→retrying 可见，后续成功转 delivered", async () => {
  let n = 0;
  const { delivery, calls } = makeDelivery({
    send: async () => {
      calls.push(n += 1);
      if (n < 3) throw new Error(`fail-${n}`);
    },
  });
  const report = delivery.enqueue({ id: "rep-1", kind: "decision", text: "请决定" });

  const first = await delivery.attempt(report);
  assert.equal(first.ok, false);
  assert.equal(first.state, "retrying");
  assert.equal(first.attempts, 1);
  assert.equal(first.error, "fail-1");
  assert.equal(report.deliveryState, "retrying");
  assert.equal(report.error, "fail-1");
  assert.deepEqual(delivery.pending(), [report], "retrying 必须留在 pending() 可见");

  const second = await delivery.attempt(report);
  assert.equal(second.state, "retrying");
  assert.equal(second.attempts, 2);
  assert.equal(second.error, "fail-2");

  const third = await delivery.attempt(report);
  assert.equal(third.ok, true);
  assert.equal(third.state, "delivered");
  assert.equal(third.attempts, 2, "attempts 只统计失败次数");
  assert.equal(third.error, null);
  assert.equal(report.deliveryState, "delivered");
  assert.equal(report.error, null);
  assert.deepEqual(delivery.pending(), []);
  assert.equal(calls.length, 3);
});

test("ReportDelivery: 达到 maxAttempts 转 failed，error 截断 ≤500 且终止", async () => {
  const longMessage = "E".repeat(600);
  const { delivery, calls } = makeDelivery({
    send: async () => {
      calls.push(1);
      throw new Error(longMessage);
    },
  });
  const report = delivery.enqueue({ id: "rep-1", kind: "p0", text: "停批" });

  for (let failure = 1; failure <= 3; failure += 1) {
    const result = await delivery.attempt(report);
    assert.equal(result.attempts, failure);
    assert.equal(result.state, failure < 3 ? "retrying" : "failed");
    assert.equal(result.error.length, MAX_ERROR_LENGTH);
  }
  assert.equal(report.deliveryState, "failed");
  assert.equal(report.error.length, MAX_ERROR_LENGTH);
  assert.deepEqual(delivery.pending(), []);
  assert.equal(delivery.list().length, 1);

  const terminal = await delivery.attempt(report);
  assert.equal(terminal.state, "failed");
  assert.equal(terminal.attempts, 3);
  assert.equal(calls.length, 3, "failed 终止后不得再 send");
});

test("ReportDelivery: maxAttempts=1 首次失败即 failed", async () => {
  const { delivery } = makeDelivery({
    maxAttempts: 1,
    send: async () => {
      throw new Error("one shot");
    },
  });
  const report = delivery.enqueue({ id: "rep-1", kind: "digest", text: "x" });
  const result = await delivery.attempt(report);
  assert.equal(result.state, "failed");
  assert.equal(result.attempts, 1);
  assert.equal(result.error, "one shot");
  assert.deepEqual(delivery.pending(), []);
});

test("ReportDelivery: 非 Error 抛出与 async reject 都记录 error 文本", async () => {
  const { delivery } = makeDelivery({
    send: async (report) => {
      if (report.id === "rep-string") throw "plain failure";
      if (report.id === "rep-null") throw null;
      throw new Error("async reject");
    },
  });

  const stringReport = delivery.enqueue({ id: "rep-string", kind: "digest", text: "x" });
  assert.equal((await delivery.attempt(stringReport)).error, "plain failure");

  const nullReport = delivery.enqueue({ id: "rep-null", kind: "digest", text: "x" });
  assert.equal((await delivery.attempt(nullReport)).error, "unknown error");

  const rejectReport = delivery.enqueue({ id: "rep-reject", kind: "digest", text: "x" });
  assert.equal((await delivery.attempt(rejectReport)).error, "async reject");
});

test("ReportDelivery: 同一记录并发 attempt 共享一次 send（去重）", async () => {
  let resolveSend;
  const gate = new Promise((resolve) => {
    resolveSend = resolve;
  });
  let sendCount = 0;
  const { delivery } = makeDelivery({
    send: async () => {
      sendCount += 1;
      await gate;
    },
  });
  const report = delivery.enqueue({ id: "rep-1", kind: "digest", text: "x" });

  const first = delivery.attempt(report);
  const second = delivery.attempt(report);
  assert.equal(sendCount, 1, "in-flight 期间不得重复 send");
  resolveSend();
  const [a, b] = await Promise.all([first, second]);
  assert.equal(a.ok, true);
  assert.equal(b.ok, true);
  assert.equal(a.state, "delivered");
  assert.equal(sendCount, 1);
  assert.equal(report.deliveryState, "delivered");
});

test("ReportDelivery: 未知记录 attempt fail-closed（404），支持 id 或记录对象", async () => {
  const { delivery } = makeDelivery();
  await expectDeliveryError(() => delivery.attempt("nope"), "unknown_report", 404);
  await expectDeliveryError(() => delivery.attempt({ id: "nope" }), "unknown_report", 404);

  const report = delivery.enqueue({ id: "rep-1", kind: "digest", text: "x" });
  assert.equal(delivery.get("rep-1"), report);
  assert.equal(delivery.get("nope"), null);
  const byId = await delivery.attempt("rep-1");
  assert.equal(byId.ok, true);
  assert.equal(byId.report, report);
});

test("ReportDelivery: 时钟非法 fail-closed（不静默用真实时间）", () => {
  const delivery = new ReportDelivery({
    now: () => NaN,
    send: async () => {},
  });
  assert.throws(
    () => delivery.enqueue({ id: "rep-1", kind: "digest", text: "x" }),
    (error) => error instanceof ReportDeliveryError && error.code === "invalid_clock" && error.status === 422,
  );
  assert.equal(delivery.list().length, 0);
});
