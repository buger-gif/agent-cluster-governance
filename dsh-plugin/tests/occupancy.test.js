/**
 * occupancy.test.js — 0015 §4.2/§5：在岗项目负责人占用追踪器（纯内存、假时钟）。
 *
 * 覆盖：
 * - unknown → busy → 累计达阈值提醒一次；同一段继续忙不再重复（一段连续忙碌只提醒一次）；
 * - 未 markReminded 前同一段每轮返回同一提醒（供 engine 投递失败重试）；
 * - idle 归零本段（busySince/streak/nudged），保留当日累计；再次忙满阈值再提醒一次；
 * - unknown / unavailable（缺行、非 boolean、list 失败、无 controller）：不计时、不提醒、不重置；
 * - 从未知恢复 busy 不补算盲区，提醒 id 由 (sessionId:busySince) 稳定派生；
 * - Asia/Shanghai 跨日只清当日统计、不结束连续忙碌段（UTC 日期尚未跨过）；
 * - applySample/prune 剪除不在 targets 里的记录；重复 targets 去重；
 * - 阈值/采样间隔/now 可注入；runningById 支持 Map 与普通对象；view 字段齐全。
 */
import assert from "node:assert/strict";
import test from "node:test";
import { createHash } from "node:crypto";
import {
  createOccupancyTracker,
  occupancyDayKey,
  occupancyDayStartMs,
  occupancyReminderId,
  occupancyReminderText,
  OCCUPANCY_THRESHOLD_MS,
  OCCUPANCY_SAMPLE_INTERVAL_MS,
} from "../lib/occupancy.js";

const MIN = 60_000;
const T0 = Date.parse("2026-12-17T02:00:00.000Z"); // 10:00 Asia/Shanghai
const T1 = Date.parse("2026-12-17T02:00:30.000Z");

function sha12(sessionId, busySince) {
  return createHash("sha256").update(`${sessionId}:${busySince}`).digest("hex").slice(0, 12);
}

test("occupancy：默认阈值 5 分钟、采样间隔 60 秒，now 可注入", () => {
  let clock = T0;
  const tracker = createOccupancyTracker({ now: () => clock });
  const v = tracker.view("s-anon", clock);
  assert.deepEqual(v, {
    state: "unknown",
    busyForMs: null,
    busyMsToday: 0,
    nudgesToday: 0,
    busySince: null,
    thresholdMs: OCCUPANCY_THRESHOLD_MS,
    sampleIntervalMs: OCCUPANCY_SAMPLE_INTERVAL_MS,
    lastSampleAt: null,
  });
  assert.equal(OCCUPANCY_THRESHOLD_MS, 5 * MIN);
  assert.equal(OCCUPANCY_SAMPLE_INTERVAL_MS, MIN);
  // nowMs 省略时用注入时钟。
  assert.deepEqual(tracker.applySample(undefined, ["s1"], new Map([["s1", true]])), []);
  assert.equal(tracker.view("s1").state, "busy");
  clock += 4 * MIN;
  const v2 = tracker.view("s1");
  assert.equal(v2.state, "busy");
  assert.equal(v2.busyForMs, 4 * MIN);
  assert.equal(v2.busySince, new Date(T0).toISOString());
  assert.equal(v2.lastSampleAt, new Date(T0).toISOString());
});

test("occupancy：busy 满 5 分钟提醒一次，同一段继续忙不再重复；markReminded 后才计数且幂等", () => {
  const tracker = createOccupancyTracker({ sampleIntervalMs: 30_000 });
  // 第一次 true：unknown → busy，从 t0 起算，不计入更早的未知时间。
  assert.deepEqual(tracker.applySample(T0, ["project-owner-1"], { "project-owner-1": true }), []);
  let v = tracker.view("project-owner-1", T0);
  assert.equal(v.state, "busy");
  assert.equal(v.busyForMs, 0);
  assert.equal(v.busySince, new Date(T0).toISOString());

  // 陆续忙到 4 分 30 秒：未达阈值不提醒。
  assert.deepEqual(tracker.applySample(T0 + 3 * MIN, ["project-owner-1"], { "project-owner-1": true }), []);
  assert.deepEqual(tracker.applySample(T0 + 4.5 * MIN, ["project-owner-1"], { "project-owner-1": true }), []);
  v = tracker.view("project-owner-1", T0 + 4.5 * MIN);
  assert.equal(v.busyForMs, 4.5 * MIN);
  assert.equal(v.nudgesToday, 0);

  // 达到 5 分钟：返回提醒对象（id/分钟/文案/busyMs）。
  const due = tracker.applySample(T0 + 5 * MIN, ["project-owner-1"], { "project-owner-1": true });
  assert.equal(due.length, 1);
  const reminder = due[0];
  assert.equal(reminder.sessionId, "project-owner-1");
  assert.equal(reminder.minutes, 5);
  assert.equal(reminder.busyMs, 5 * MIN);
  assert.equal(reminder.id, `plugin-project-owner-busy:${sha12("project-owner-1", T0)}`);
  assert.equal(reminder.id.length, "plugin-project-owner-busy:".length + 12);
  assert.equal(reminder.id, occupancyReminderId("project-owner-1", T0));
  assert.equal(
    reminder.text,
    "【在岗提醒】已连续忙碌约 5 分钟。请停手核对：若在亲自连续做多轮批量工作，即使不能并行，也按有界交付用 cluster_task 或 subagent 派出去，自己回到方向、派工与验收；若在派工前少量取数、等待子任务返回、用户已明确要求你亲自处理或只做秒级收尾，可继续。",
  );
  assert.equal(reminder.text, occupancyReminderText(5));

  // 还没 markReminded（投递失败/未投递）：同一段下一轮仍返回同一提醒、同一 id（供重试）。
  const retry = tracker.applySample(T0 + 5.5 * MIN, ["project-owner-1"], { "project-owner-1": true });
  assert.equal(retry.length, 1);
  assert.equal(retry[0].id, reminder.id);
  assert.equal(retry[0].busyMs, 5.5 * MIN);
  assert.equal(retry[0].minutes, 6);
  v = tracker.view("project-owner-1", T0 + 5.5 * MIN);
  assert.equal(v.nudgesToday, 0, "未成功投递前不计数");
  assert.equal(v.busyForMs, 5.5 * MIN);

  // 投递成功后 markReminded：计数一次，同一次投递重复标记幂等。
  assert.equal(tracker.markReminded("project-owner-1", T0 + 5.5 * MIN), true);
  assert.equal(tracker.markReminded("project-owner-1", T0 + 5.5 * MIN), false, "同一段幂等");
  v = tracker.view("project-owner-1", T0 + 5.5 * MIN);
  assert.equal(v.state, "busy");
  assert.equal(v.nudgesToday, 1);
  assert.equal(v.busyMsToday, 5.5 * MIN);
  assert.equal(v.busySince, new Date(T0).toISOString());

  // 继续忙：deltas 仍计入 busyMsToday/busyForMs；同一段只提醒一次，继续忙多久都不重复。
  assert.deepEqual(tracker.applySample(T0 + 8 * MIN, ["project-owner-1"], { "project-owner-1": true }), []);
  assert.deepEqual(tracker.applySample(T0 + 9 * MIN, ["project-owner-1"], { "project-owner-1": true }), []);
  v = tracker.view("project-owner-1", T0 + 9 * MIN);
  assert.equal(v.nudgesToday, 1);
  assert.equal(v.busyMsToday, 9 * MIN);
  assert.equal(v.busyForMs, 9 * MIN);

  // 继续忙到 10.5 / 11 / 15 分钟：同一段不再提醒，nudgesToday 保持 1。
  for (const offset of [10.5, 11, 15]) {
    assert.deepEqual(
      tracker.applySample(T0 + offset * MIN, ["project-owner-1"], { "project-owner-1": true }),
      [],
      `同一段连续忙碌 ${offset} 分钟不得再次提醒`,
    );
  }
  v = tracker.view("project-owner-1", T0 + 15 * MIN);
  assert.equal(v.state, "busy");
  assert.equal(v.nudgesToday, 1);
  assert.equal(v.busyMsToday, 15 * MIN);
  assert.equal(v.busyForMs, 15 * MIN);
  // 已送达后同一段重复调用 markReminded 幂等：不再计数。
  assert.equal(tracker.markReminded("project-owner-1", T0 + 15 * MIN), false);
  assert.equal(tracker.view("project-owner-1", T0 + 15 * MIN).nudgesToday, 1);

  // 不存在的 session 或未知 session 的 markReminded 无副作用。
  assert.equal(tracker.markReminded("ghost", T0), false);
});

test("occupancy：idle 重置本段并保留当日累计；再次连续忙满阈值再提醒一次（新 id）", () => {
  const tracker = createOccupancyTracker({ thresholdMs: 120_000, sampleIntervalMs: 30_000 });
  const id = "project-owner-2";
  // 第一段：30s 采样，累计 2 分钟。
  tracker.applySample(T0, [id], { [id]: true });
  tracker.applySample(T0 + 30_000, [id], { [id]: true });
  tracker.applySample(T0 + 60_000, [id], { [id]: true });
  tracker.applySample(T0 + 90_000, [id], { [id]: true });
  let due = tracker.applySample(T0 + 120_000, [id], { [id]: true });
  assert.equal(due.length, 1);
  assert.equal(due[0].minutes, 2);
  assert.equal(due[0].busyMs, 120_000);
  const firstId = due[0].id;
  assert.equal(firstId, occupancyReminderId(id, T0));
  assert.equal(tracker.markReminded(id, T0 + 120_000), true);

  // 一次 idle：本段归零；当日累计（2 分钟）与提醒次数（1）保留。
  assert.deepEqual(tracker.applySample(T0 + 150_000, [id], { [id]: false }), []);
  let v = tracker.view(id, T0 + 150_000);
  assert.equal(v.state, "idle");
  assert.equal(v.busyForMs, null);
  assert.equal(v.busySince, null);
  assert.equal(v.busyMsToday, 120_000);
  assert.equal(v.nudgesToday, 1);
  assert.equal(v.lastSampleAt, new Date(T0 + 150_000).toISOString());

  // 第二段从 0 起算：即使当日累计已 ≥ 阈值，也不得立即提醒。
  const s2 = T0 + 180_000;
  assert.deepEqual(tracker.applySample(s2, [id], { [id]: true }), []);
  v = tracker.view(id, s2);
  assert.equal(v.state, "busy");
  assert.equal(v.busySince, new Date(s2).toISOString());
  assert.equal(v.busyForMs, 0);
  assert.equal(v.nudgesToday, 1);

  assert.deepEqual(tracker.applySample(s2 + 119_000, [id], { [id]: true }), []);
  due = tracker.applySample(s2 + 120_000, [id], { [id]: true });
  assert.equal(due.length, 1, "新的一段重新获得一次提醒");
  assert.equal(due[0].id, occupancyReminderId(id, s2));
  assert.notEqual(due[0].id, firstId, "busySince 变了，id 随之变化");
  assert.equal(tracker.markReminded(id, s2 + 120_000), true);
  v = tracker.view(id, s2 + 150_000);
  assert.equal(v.nudgesToday, 2);
  assert.equal(v.busyMsToday, 240_000);
  assert.equal(v.busyForMs, 150_000);
  // 采样间隔 delta 仍按相邻样本累计。
  assert.deepEqual(tracker.applySample(s2 + 150_000, [id], { [id]: true }), []);
  assert.equal(tracker.view(id, s2 + 150_000).busyForMs, 150_000);
});

test("occupancy：unknown（缺行/非 boolean/undefined）不计时、不提醒、不重置，恢复后连续累计", () => {
  const tracker = createOccupancyTracker({ thresholdMs: 5 * MIN, sampleIntervalMs: MIN });
  const id = "project-owner-unknown";
  // 先忙 3 分钟。
  tracker.applySample(T0, [id], new Map([[id, true]]));
  tracker.applySample(T0 + 3 * MIN, [id], new Map([[id, true]]));
  let v = tracker.view(id, T0 + 3 * MIN);
  assert.equal(v.state, "busy");
  assert.equal(v.busyForMs, 3 * MIN);
  assert.equal(v.busyMsToday, 3 * MIN);

  // 缺行 → unknown；保留 busySince/streak/nudged，但 busyForMs=null。
  const snapBusySince = v.busySince;
  const unknownCases = [
    [new Map(), T0 + 4 * MIN],
    [{ [id]: undefined }, T0 + 6 * MIN],
    [{ [id]: "true" }, T0 + 7 * MIN], // 非 boolean 也是未知
    [{ [id]: 1 }, T0 + 8 * MIN],
    [null, T0 + 9 * MIN], // list 失败/超时语义：全部 unknown
    [undefined, T0 + 10 * MIN],
  ];
  for (const [runningById, at] of unknownCases) {
    assert.deepEqual(tracker.applySample(at, [id], runningById), [], "未知期间绝不提醒");
    v = tracker.view(id, at);
    assert.equal(v.state, "unknown");
    assert.equal(v.busyForMs, null, "unknown 时 busyForMs=null");
    assert.equal(v.busySince, snapBusySince, "unknown 不重置 busySince");
    assert.equal(v.busyMsToday, 3 * MIN, "未知空窗不计入 busyMsToday");
    assert.equal(v.nudgesToday, 0);
    assert.equal(v.lastSampleAt, new Date(at).toISOString());
  }
  // 用独立 tracker 验证长未知空窗后恢复：nudged 保持 false、不补算盲区、跨 unknown 的 id 稳定。
  {
    const t = createOccupancyTracker({ thresholdMs: 5 * MIN });
    t.applySample(T0, [id], new Map([[id, true]]));
    t.applySample(T0 + 3 * MIN, [id], new Map([[id, true]]));
    t.applySample(T0 + 6 * MIN, [id], new Map());
    assert.deepEqual(t.applySample(T0 + 30 * MIN, [id], new Map()), [], "长时间 unknown 不累计出提醒");
    // 恢复 busy：保留 busySince/streak（3 分钟），不补算盲区 27 分钟。
    assert.deepEqual(t.applySample(T0 + 30 * MIN, [id], new Map([[id, true]])), [], "还剩 2 分钟，不提醒");
    const recovered = t.view(id, T0 + 30 * MIN);
    assert.equal(recovered.state, "busy");
    assert.equal(recovered.busyForMs, 3 * MIN, "恢复当次不补算未知空窗");
    assert.equal(recovered.busyMsToday, 3 * MIN);
    assert.equal(recovered.busySince, new Date(T0).toISOString());
    // 再连续忙 1 分钟：3+1=4 未到阈值。
    assert.deepEqual(t.applySample(T0 + 31 * MIN, [id], new Map([[id, true]])), []);
    assert.equal(t.view(id, T0 + 31 * MIN).busyForMs, 4 * MIN);
    // 再忙 1 分钟到 5 分钟：提醒出现，id 仍由原 busySince 派生（跨 unknown 稳定）。
    const due = t.applySample(T0 + 32 * MIN, [id], new Map([[id, true]]));
    assert.equal(due.length, 1);
    assert.equal(due[0].id, occupancyReminderId(id, T0));
    assert.equal(due[0].busyMs, 5 * MIN);
    assert.equal(due[0].minutes, 5);
    assert.equal(t.view(id, T0 + 32 * MIN).busyMsToday, 5 * MIN);
  }
});

test("occupancy：unavailable（无 controller/只读）不计时、不提醒、不重置；已送达的周期不从盲区起算", () => {
  const tracker = createOccupancyTracker({ thresholdMs: 5 * MIN, sampleIntervalMs: MIN });
  const id = "project-owner-unavailable";
  tracker.applySample(T0, [id], { [id]: true });
  tracker.applySample(T0 + 3 * MIN, [id], { [id]: true });
  // 连续 unavailable 20 分钟：markUnavailable 支持 (nowMs, targets[, reason]) / (reason)。
  const marked = tracker.markUnavailable(T0 + 4 * MIN, [id], "no_controller");
  assert.equal(marked.marked, 1);
  assert.equal(marked.reason, "no_controller");
  assert.deepEqual(tracker.applySample(T0 + 20 * MIN, [id], null), [], "unknown 不提醒");
  let v = tracker.view(id, T0 + 20 * MIN);
  assert.equal(v.state, "unknown");
  assert.equal(v.busyForMs, null);
  assert.equal(v.busySince, new Date(T0).toISOString());
  assert.equal(v.busyMsToday, 3 * MIN);

  tracker.markUnavailable(T0 + 21 * MIN, [id]);
  v = tracker.view(id, T0 + 21 * MIN);
  assert.equal(v.state, "unavailable");
  assert.equal(v.busyForMs, null);
  assert.equal(v.busySince, new Date(T0).toISOString());
  assert.equal(v.busyMsToday, 3 * MIN);
  assert.equal(v.lastSampleAt, new Date(T0 + 21 * MIN).toISOString());
  assert.equal(tracker.markReminded(id, T0 + 21 * MIN), false, "未到阈值不能提前记账，也不改状态");
  v = tracker.view(id, T0 + 21 * MIN);
  assert.equal(v.state, "unavailable");
  assert.equal(v.nudgesToday, 0);
  assert.equal(v.busyForMs, null);

  // 从未被观测过的目标直接 unavailable：建记录但不忙、不计时。
  tracker.markUnavailable(T0 + 21 * MIN, ["project-owner-fresh"], "read_only");
  const fresh = tracker.view("project-owner-fresh", T0 + 25 * MIN);
  assert.equal(fresh.state, "unavailable");
  assert.equal(fresh.busyForMs, null);
  assert.equal(fresh.busySince, null);
  assert.equal(fresh.busyMsToday, 0);
  assert.deepEqual(tracker.applySample(T0 + 25 * MIN, ["project-owner-fresh"], null), [], "unavailable→unknown 不提醒");

  // spec 表形状 markUnavailable(reason)：标记全部现有记录。
  const other = createOccupancyTracker({ thresholdMs: 5 * MIN });
  other.applySample(T0, ["a", "b"], { a: true, b: true });
  other.applySample(T0 + 3 * MIN, ["a", "b"], { a: true, b: true });
  // 纯内存假时钟：这里必须显式给 at，否则会用真实当前时间（跨日只清当日统计、保留 busy 状态）。
  other.markUnavailable(T0 + 3 * MIN, "read_only");
  assert.equal(other.view("a", T0 + 3 * MIN).state, "unavailable");
  assert.equal(other.view("b", T0 + 3 * MIN).state, "unavailable");
  assert.equal(other.view("a", T0 + 3 * MIN).busyMsToday, 3 * MIN);
  assert.equal(other.view("a", T0 + 3 * MIN).busyForMs, null);

  // 另一段：unavailable→busy→首次提醒→unavailable→busy：盲区既不累计忙碌，也不触发额外提醒。
  const t = createOccupancyTracker({ thresholdMs: 5 * MIN });
  t.applySample(T0, ["x"], { x: true });
  t.applySample(T0 + 3 * MIN, ["x"], { x: true });
  t.markUnavailable(T0 + 4 * MIN, ["x"], "no_controller");
  t.applySample(T0 + 10 * MIN, ["x"], { x: true });
  const due = t.applySample(T0 + 12 * MIN, ["x"], { x: true });
  assert.equal(due.length, 1, "3 分钟 + 恢复后 2 分钟 = 5 分钟");
  assert.equal(due[0].id, occupancyReminderId("x", T0));
  assert.equal(t.markReminded("x", T0 + 12 * MIN), true);
  t.markUnavailable(T0 + 13 * MIN, ["x"], "read_only");
  assert.deepEqual(t.applySample(T0 + 20 * MIN, ["x"], { x: true }), [], "同一段已提醒过，不重复");
  assert.equal(t.view("x", T0 + 20 * MIN).nudgesToday, 1);
  assert.deepEqual(t.applySample(T0 + 21 * MIN, ["x"], { x: true }), [], "nudged 在 unknown/unavailable 后仍保留");
  // 只有 idle 重置该段后才可能再提醒。
  assert.deepEqual(t.applySample(T0 + 22 * MIN, ["x"], { x: false }), []);
  const idle = t.view("x", T0 + 22 * MIN);
  assert.equal(idle.state, "idle");
  assert.equal(idle.busyForMs, null);
  assert.equal(idle.busySince, null);
  assert.equal(idle.nudgesToday, 1);
  // 实际忙碌累计：0→3 分钟(3) + 恢复后 10→12 分钟(2) + 21 分钟样本(1) = 6 分钟；13→20 的 unavailable 盲区不计。
  assert.equal(idle.busyMsToday, 6 * MIN);
  assert.equal(idle.lastSampleAt, new Date(T0 + 22 * MIN).toISOString());
});

test("occupancy：按 Asia/Shanghai 跨日只清零当日统计，不结束连续忙碌段（UTC 同日）", () => {
  // 2026-12-16T15:50Z = 上海 23:50；2026-12-16T16:00Z = 上海次日 00:00（UTC 仍是 12-16）。
  const before = Date.parse("2026-12-16T15:50:00.000Z");
  const midnight = Date.parse("2026-12-16T16:00:00.000Z");
  assert.equal(occupancyDayKey(before), "2026-12-16");
  assert.equal(occupancyDayKey(midnight), "2026-12-17");
  assert.equal(new Date(midnight).toISOString().slice(0, 10), "2026-12-16", "UTC 日期未变，证明用的是上海本地日");
  assert.equal(occupancyDayStartMs(before), Date.parse("2026-12-15T16:00:00.000Z"));
  assert.equal(occupancyDayStartMs(midnight), midnight);
  assert.equal(occupancyDayStartMs(T0), Date.parse("2026-12-16T16:00:00.000Z"));

  const tracker = createOccupancyTracker({ thresholdMs: 5 * MIN, sampleIntervalMs: 5 * MIN });
  const id = "project-owner-day";
  // 23:50 起忙 5 分钟 → 23:55 提醒并计数。
  tracker.applySample(before, [id], { [id]: true });
  const due = tracker.applySample(before + 5 * MIN, [id], { [id]: true });
  assert.equal(due.length, 1);
  assert.equal(due[0].id, occupancyReminderId(id, before));
  assert.equal(tracker.markReminded(id, before + 5 * MIN), true);
  let v = tracker.view(id, before + 5 * MIN);
  assert.equal(v.busyMsToday, 5 * MIN);
  assert.equal(v.nudgesToday, 1);

  // 23:58 再采一次（仍忙，delta 3 分钟累计到 8 分钟）。
  tracker.applySample(before + 8 * MIN, [id], { [id]: true });
  v = tracker.view(id, before + 8 * MIN);
  assert.equal(v.busyMsToday, 8 * MIN);
  assert.equal(v.busyForMs, 8 * MIN);

  // 跨到上海次日 00:00：只清当日统计；连续忙碌段与已提醒状态保留，不重新提醒。
  assert.deepEqual(tracker.applySample(midnight, [id], { [id]: true }), [], "跨午夜同一段已提醒过，不重复");
  v = tracker.view(id, midnight);
  assert.equal(v.state, "busy");
  assert.equal(v.busyMsToday, 0);
  assert.equal(v.nudgesToday, 0);
  assert.equal(v.busyForMs, 10 * MIN, "streak 按相邻 busy delta 跨午夜累计（23:58→00:00 计 2 分钟）");
  assert.equal(v.busySince, new Date(before).toISOString(), "busySince 跨日保留");
  assert.equal(v.lastSampleAt, new Date(midnight).toISOString());

  // 00:05 仍忙：同一段仍只提醒过一次，0 条新提醒；新一天的 busyMsToday 只算 00:00→00:05。
  assert.deepEqual(tracker.applySample(midnight + 5 * MIN, [id], { [id]: true }), [], "00:05 仍忙只应 0 条新提醒");
  v = tracker.view(id, midnight + 5 * MIN);
  assert.equal(v.busyMsToday, 5 * MIN);
  assert.equal(v.nudgesToday, 0);
  assert.equal(v.busyForMs, 15 * MIN);
  assert.equal(v.state, "busy");
  assert.equal(v.busySince, new Date(before).toISOString());

  // 确认 idle 才结束本段；之后重新连续忙满 5 分钟才可再次提醒且得到新 id。
  assert.deepEqual(tracker.applySample(midnight + 6 * MIN, [id], { [id]: false }), []);
  v = tracker.view(id, midnight + 6 * MIN);
  assert.equal(v.state, "idle");
  assert.equal(v.busyForMs, null);
  assert.equal(v.busySince, null);
  assert.equal(v.busyMsToday, 5 * MIN, "idle 不清当日累计");
  assert.equal(v.nudgesToday, 0);
  const s2 = midnight + 7 * MIN;
  assert.deepEqual(tracker.applySample(s2, [id], { [id]: true }), []);
  assert.deepEqual(tracker.applySample(s2 + 4 * MIN, [id], { [id]: true }), []);
  const due2 = tracker.applySample(s2 + 5 * MIN, [id], { [id]: true });
  assert.equal(due2.length, 1, "idle 后的新一段重新计满 5 分钟才提醒");
  assert.equal(due2[0].id, occupancyReminderId(id, s2));
  assert.notEqual(due2[0].id, due[0].id, "新的一段生成新 id");
  assert.equal(tracker.markReminded(id, s2 + 5 * MIN), true);
  v = tracker.view(id, s2 + 5 * MIN);
  assert.equal(v.busyMsToday, 10 * MIN, "新一天累计 00:00→00:05 + 00:07→00:12");
  assert.equal(v.nudgesToday, 1);
  assert.equal(v.busyForMs, 5 * MIN);
  assert.equal(v.busySince, new Date(s2).toISOString());

  // view 驱动跨日：只清当日统计；原状态 busy 仍保持 busy/busySince/busyForMs（不凭空变 unknown）。
  const viewDay = midnight + 24 * 60 * MIN;
  v = tracker.view(id, viewDay);
  assert.equal(v.state, "busy");
  assert.equal(v.busySince, new Date(s2).toISOString());
  assert.equal(v.busyMsToday, 0);
  assert.equal(v.nudgesToday, 0);
  const lastSample = s2 + 5 * MIN;
  assert.equal(v.busyForMs, 5 * MIN + Math.max(0, viewDay - lastSample));

  // 跨午夜时还没到阈值/还没提醒：跨午夜后连续满 5 分钟应在同一段 id 上提醒一次。
  const t = createOccupancyTracker({ thresholdMs: 5 * MIN });
  const startY = midnight - 2 * MIN; // 23:58 开始忙，跨午夜时仅 2 分钟，未到阈值
  const yid = "y";
  assert.deepEqual(t.applySample(startY, [yid], { [yid]: true }), []);
  assert.deepEqual(t.applySample(midnight, [yid], { [yid]: true }), [], "跨午夜尚未满 5 分钟不提醒");
  let vy = t.view(yid, midnight);
  assert.equal(vy.state, "busy");
  assert.equal(vy.busySince, new Date(startY).toISOString());
  assert.equal(vy.busyMsToday, 0);
  assert.equal(vy.busyForMs, 2 * MIN);
  assert.deepEqual(t.applySample(midnight + 2 * MIN, [yid], { [yid]: true }), [], "跨午夜后累计 4 分钟未满 5 分钟不提醒");
  const dueY = t.applySample(midnight + 3 * MIN, [yid], { [yid]: true });
  assert.equal(dueY.length, 1, "连续满 5 分钟（含跨午夜前的 2 分钟）提醒一次");
  assert.equal(dueY[0].id, occupancyReminderId(yid, startY), "同一段沿用跨午夜前的 busySince/id");
  assert.equal(t.markReminded(yid, midnight + 3 * MIN), true);
  vy = t.view(yid, midnight + 3 * MIN);
  assert.equal(vy.state, "busy");
  assert.equal(vy.nudgesToday, 1);
  assert.equal(vy.busyMsToday, 3 * MIN, "新一天 busyMsToday 只算跨午夜后的 3 分钟");
  assert.equal(vy.busySince, new Date(startY).toISOString());
  assert.deepEqual(t.applySample(midnight + 4 * MIN, [yid], { [yid]: true }), [], "同一段已提醒后继续忙不重复");
  assert.equal(t.view(yid, midnight + 4 * MIN).nudgesToday, 1);
  assert.equal(t.view(yid, midnight + 4 * MIN).busyMsToday, 4 * MIN);

  // idle/unknown 等状态跨日沿用；view 跨日只清统计不改状态。
  const tIdle = createOccupancyTracker({ thresholdMs: 5 * MIN });
  tIdle.applySample(before, ["i"], { i: true });
  tIdle.applySample(before + 1 * MIN, ["i"], { i: false });
  const vIdle = tIdle.view("i", midnight + 24 * 60 * MIN);
  assert.equal(vIdle.state, "idle");
  assert.equal(vIdle.busyForMs, null);
  assert.equal(vIdle.busySince, null);
  assert.equal(vIdle.busyMsToday, 0);
  assert.equal(vIdle.nudgesToday, 0);
  const tUnknown = createOccupancyTracker({ thresholdMs: 5 * MIN });
  tUnknown.applySample(before, ["u"], { u: true });
  tUnknown.applySample(before + 1 * MIN, ["u"], null);
  const vUnknown = tUnknown.view("u", midnight + 24 * 60 * MIN);
  assert.equal(vUnknown.state, "unknown");
  assert.equal(vUnknown.busyForMs, null);
  assert.equal(vUnknown.busySince, new Date(before).toISOString());
  assert.equal(vUnknown.busyMsToday, 0);
  assert.equal(vUnknown.nudgesToday, 0);
});

test("occupancy：applySample/prune 剪除离岗记录；targets 去重；view 不产生新记录", () => {
  const tracker = createOccupancyTracker({ thresholdMs: 5 * MIN });
  // view 不创建记录。
  assert.equal(tracker.view("never-seen", T0).state, "unknown");
  assert.equal(tracker.size, 0);

  tracker.applySample(T0, ["a", "b", "a", "b", ""], { a: true, b: true });
  assert.equal(tracker.size, 2);
  tracker.applySample(T0 + 2 * MIN, ["a", "b"], { a: true, b: true });
  assert.equal(tracker.view("a", T0 + 2 * MIN).busyMsToday, 2 * MIN);

  // b 被 revoke（不在 targets）：applySample 剪掉其记录。
  tracker.applySample(T0 + 3 * MIN, ["a"], { a: true, b: true });
  assert.equal(tracker.size, 1);
  const gone = tracker.view("b", T0 + 3 * MIN);
  assert.equal(gone.state, "unknown");
  assert.equal(gone.busyMsToday, 0);
  assert.equal(gone.busySince, null);
  assert.equal(gone.nudgesToday, 0);
  // 重新出现视为全新一段。
  assert.deepEqual(tracker.applySample(T0 + 4 * MIN, ["a", "b"], { a: true, b: true }), []);
  const back = tracker.view("b", T0 + 4 * MIN);
  assert.equal(back.state, "busy");
  assert.equal(back.busyMsToday, 0);
  assert.equal(back.busySince, new Date(T0 + 4 * MIN).toISOString());

  // prune 显式剪除（空 targets 清空全部）。
  assert.equal(tracker.prune(["a"]), 1);
  assert.equal(tracker.size, 1);
  tracker.applySample(T0 + 5 * MIN, [], { a: true });
  assert.equal(tracker.size, 0);

  // 入参 targets 不被修改；runningById 支持 Map 与普通对象。
  const targets = ["m", "o"];
  const frozen = Object.freeze([...targets]);
  tracker.applySample(T0, frozen, new Map([["m", true], ["o", false]]));
  assert.deepEqual(targets, ["m", "o"]);
  assert.equal(tracker.view("m", T0).state, "busy");
  assert.equal(tracker.view("o", T0).state, "idle");
  // 普通对象缺行 → unknown。
  tracker.applySample(T1, ["m", "o"], { m: true });
  assert.equal(tracker.view("o", T1).state, "unknown");
  assert.equal(tracker.view("m", T1).state, "busy");
});

test("occupancy：时长按相邻样本 delta 累计，提醒文案分钟数四舍五入且至少 1 分钟", () => {
  // 采样密集但真实经过 20 秒：20 秒采样阈值下提醒文案为「约 1 分钟」。
  const tracker = createOccupancyTracker({ thresholdMs: 20_000, sampleIntervalMs: 5_000 });
  tracker.applySample(T0, ["fast"], { fast: true });
  tracker.applySample(T0 + 5_000, ["fast"], { fast: true });
  tracker.applySample(T0 + 10_000, ["fast"], { fast: true });
  tracker.applySample(T0 + 15_000, ["fast"], { fast: true });
  assert.equal(tracker.view("fast", T0 + 15_000).busyForMs, 15_000);
  const due = tracker.applySample(T0 + 20_000, ["fast"], { fast: true });
  assert.equal(due.length, 1);
  assert.equal(due[0].busyMs, 20_000);
  assert.equal(due[0].minutes, 1, "不足 1 分钟按约 1 分钟计");
  assert.match(due[0].text, /约 1 分钟/);
  assert.match(due[0].text, /^【在岗提醒】/);
  assert.match(due[0].text, /停手核对/);
  assert.match(due[0].text, /cluster_task 或 subagent/);
  assert.match(due[0].text, /连续做多轮批量工作/);
  assert.match(due[0].text, /即使不能并行/);
  assert.match(due[0].text, /按有界交付/);
  assert.match(due[0].text, /派出去/);
  assert.match(due[0].text, /回到方向、派工与验收/);
  assert.match(due[0].text, /派工前少量取数/);
  assert.match(due[0].text, /等待子任务返回/);
  assert.match(due[0].text, /用户已明确要求你亲自处理/);
  assert.match(due[0].text, /秒级收尾/);
  assert.equal(due[0].id, occupancyReminderId("fast", T0));
  assert.doesNotMatch(due[0].text, /在岗提示|cluster_task start/);
});
