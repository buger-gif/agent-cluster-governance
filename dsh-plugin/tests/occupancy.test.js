/**
 * occupancy.test.js — 在岗项目负责人占用追踪器（纯内存、假时钟）。
 *
 * 覆盖：
 * - unknown → busy → 累计满 5 分钟首条提醒；之后按连续忙碌进度每 5 分钟重复；
 * - 未 markReminded 前同一间隔每轮返回同一提醒与同一 id（失败重试）；送达后推进下一间隔；
 * - idle 结束本段（清零 nudgeSeq/进度），新段重新计时并生成新 id；
 * - unknown / unavailable（缺行、非 boolean、list 失败、无 controller）：不计时、不提醒、不重置；
 * - unknown 盲区不计入忙碌时长，也不触发重复提醒；
 * - Asia/Shanghai 跨日只清当日统计，不结束连续忙碌段，重复提醒继续；
 * - 同段后续提醒 id 追加序号，首条 id 仍由 (sessionId:busySince) 稳定派生；
 * - 提醒文案是“拆解—构型—团队—复核”检查卡，已有 subagent/团队仍继续提醒；
 * - pendingReminder 给压缩兜底取当前检查卡，不改提醒进度；
 * - applySample/prune 剪除不在 targets 里的记录；targets 去重；view 不产生记录；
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

function baseId(sessionId, busySince) {
  return `plugin-project-owner-busy:${sha12(sessionId, busySince)}`;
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
  assert.deepEqual(tracker.applySample(undefined, ["s1"], new Map([["s1", true]])), []);
  assert.equal(tracker.view("s1").state, "busy");
  clock += 4 * MIN;
  const v2 = tracker.view("s1");
  assert.equal(v2.state, "busy");
  assert.equal(v2.busyForMs, 4 * MIN);
  assert.equal(v2.busySince, new Date(T0).toISOString());
  assert.equal(v2.lastSampleAt, new Date(T0).toISOString());
});

test("occupancy：连续忙碌满 5 分钟首条提醒，之后每 5 分钟重复；同间隔失败同 id 重试，送达后才推进", () => {
  const tracker = createOccupancyTracker({ sampleIntervalMs: 30_000 });
  const id = "project-owner-1";
  assert.deepEqual(tracker.applySample(T0, [id], { [id]: true }), []);
  assert.deepEqual(tracker.applySample(T0 + 3 * MIN, [id], { [id]: true }), []);
  assert.deepEqual(tracker.applySample(T0 + 4.5 * MIN, [id], { [id]: true }), []);
  assert.equal(tracker.markReminded(id, T0 + 4.9 * MIN), false, "未到阈值不能提前记账");
  let v = tracker.view(id, T0 + 4.5 * MIN);
  assert.equal(v.nudgesToday, 0);
  assert.equal(v.busyForMs, 4.5 * MIN);

  // 第一轮：满 5 分钟。
  const due = tracker.applySample(T0 + 5 * MIN, [id], { [id]: true });
  assert.equal(due.length, 1);
  const first = due[0];
  assert.equal(first.sessionId, id);
  assert.equal(first.minutes, 5);
  assert.equal(first.busyMs, 5 * MIN);
  assert.equal(first.id, baseId(id, T0));
  assert.equal(first.id, occupancyReminderId(id, T0));
  assert.equal(first.text, occupancyReminderText(5));
  assert.match(first.text, /^【在岗提醒】已连续忙碌约 5 分钟/);
  assert.match(first.text, /拆解—构型—团队—复核/);
  assert.match(first.text, /goal\/doneWhen\/boundary\/items/);
  assert.match(first.text, /batch\(items\)/);
  assert.match(first.text, /teamId\+workerLimit/);
  assert.match(first.text, /plan→start\(planId\)/);
  assert.match(first.text, /subagent\/subagent_fork/);
  assert.match(first.text, /即使已有 subagent 或常驻团队/);
  assert.match(first.text, /需独立交付或复核的执行成果，或属于生产\/不可逆变更/);
  assert.match(first.text, /对话、负责人保留动作、一步轻量动作、无语义小修直接做/);
  assert.match(first.text, /安全\/授权不清停下问/);
  assert.match(first.text, /单条例外只限用户本轮明确授权/);
  assert.match(first.text, /对本人通知按第 9 条/);
  assert.match(first.text, /已明确收件方和内容的批量发送仍按交付派工、不再重复请示，不得扩群或改文/);
  assert.match(first.text, /直接改完发\/不用问”只免确认/);
  assert.match(first.text, /reference\/agent-scheduling\.md/);
  assert.match(first.text, /reference\/mapreduce\.md/);
  assert.doesNotMatch(first.text, /用户明确要求你亲自处理|派工前少量取数|等待子任务返回|若正在亲自做多轮批量工作/);
  assert.doesNotMatch(first.text, /5 分钟内|都不是例外|自办窗口|先停手/);

  // 投递失败/未确认：下一轮同一提醒 id，分钟数随连续忙碌更新。
  const retry = tracker.applySample(T0 + 5.5 * MIN, [id], { [id]: true });
  assert.equal(retry.length, 1);
  assert.equal(retry[0].id, first.id);
  assert.equal(retry[0].minutes, 6);
  assert.equal(retry[0].busyMs, 5.5 * MIN);
  v = tracker.view(id, T0 + 5.5 * MIN);
  assert.equal(v.nudgesToday, 0, "未成功投递前不计数");

  // 成功送达：幂等；下一次要再累计满 5 分钟的连续忙碌。
  assert.equal(tracker.markReminded(id, T0 + 5.5 * MIN), true);
  assert.equal(tracker.markReminded(id, T0 + 5.5 * MIN), false, "同一间隔内重复标记幂等");
  v = tracker.view(id, T0 + 5.5 * MIN);
  assert.equal(v.state, "busy");
  assert.equal(v.nudgesToday, 1);
  assert.equal(v.busyMsToday, 5.5 * MIN);
  assert.deepEqual(tracker.applySample(T0 + 8 * MIN, [id], { [id]: true }), []);
  assert.deepEqual(tracker.applySample(T0 + 9 * MIN, [id], { [id]: true }), []);
  assert.deepEqual(tracker.applySample(T0 + 10 * MIN, [id], { [id]: true }), []);

  // 第二轮（10.5 分钟）：同段 id 追加 :2；继续忙就继续重复。
  const due2 = tracker.applySample(T0 + 10.5 * MIN, [id], { [id]: true });
  assert.equal(due2.length, 1);
  assert.equal(due2[0].id, occupancyReminderId(id, T0, 2));
  assert.equal(due2[0].id, `${baseId(id, T0)}:2`);
  assert.equal(due2[0].minutes, 11);
  assert.equal(tracker.markReminded(id, T0 + 10.5 * MIN), true);
  assert.equal(tracker.view(id, T0 + 10.5 * MIN).nudgesToday, 2);

  // 第三轮（15.5 分钟）。
  const due3 = tracker.applySample(T0 + 15.5 * MIN, [id], { [id]: true });
  assert.equal(due3.length, 1);
  assert.equal(due3[0].id, occupancyReminderId(id, T0, 3));
  assert.equal(due3[0].id, `${baseId(id, T0)}:3`);
  assert.equal(due3[0].minutes, 16);
  assert.equal(tracker.markReminded(id, T0 + 15.5 * MIN), true);
  v = tracker.view(id, T0 + 15.5 * MIN);
  assert.equal(v.nudgesToday, 3);
  assert.equal(v.busyMsToday, 15.5 * MIN);
  assert.equal(v.busyForMs, 15.5 * MIN);

  // 继续忙：到下一个 5 分钟周期仍然提醒（不因已有执行体或已送达而停止）。
  assert.deepEqual(tracker.applySample(T0 + 16 * MIN, [id], { [id]: true }), []);
  assert.deepEqual(tracker.applySample(T0 + 20 * MIN, [id], { [id]: true }), []);
  const due4 = tracker.applySample(T0 + 20.5 * MIN, [id], { [id]: true });
  assert.equal(due4.length, 1);
  assert.equal(due4[0].id, occupancyReminderId(id, T0, 4));
  assert.equal(due4[0].id, `${baseId(id, T0)}:4`);

  // 不存在的 session 无副作用。
  assert.equal(tracker.markReminded("ghost", T0 + 15.5 * MIN), false);
});

test("occupancy：idle 结束本段，新段重新计时并生成新 id；当日累计保留", () => {
  const tracker = createOccupancyTracker({ thresholdMs: 120_000, sampleIntervalMs: 30_000 });
  const id = "project-owner-2";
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

  // 一次 idle：本段归零；当日累计与提醒次数保留。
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
  assert.equal(due.length, 1, "新的一段重新计满阈值才提醒");
  assert.equal(due[0].id, occupancyReminderId(id, s2));
  assert.notEqual(due[0].id, firstId, "busySince 变了，id 随之变化");
  assert.equal(tracker.markReminded(id, s2 + 120_000), true);
  v = tracker.view(id, s2 + 150_000);
  assert.equal(v.nudgesToday, 2);
  assert.equal(v.busyMsToday, 240_000);
  assert.equal(v.busyForMs, 150_000);
  assert.deepEqual(tracker.applySample(s2 + 150_000, [id], { [id]: true }), []);
});

test("occupancy：unknown（缺行/非 boolean/None）不计时、不提醒、不重置，恢复后连续累计", () => {
  const tracker = createOccupancyTracker({ thresholdMs: 5 * MIN, sampleIntervalMs: MIN });
  const id = "project-owner-unknown";
  tracker.applySample(T0, [id], new Map([[id, true]]));
  tracker.applySample(T0 + 3 * MIN, [id], new Map([[id, true]]));
  let v = tracker.view(id, T0 + 3 * MIN);
  assert.equal(v.state, "busy");
  assert.equal(v.busyForMs, 3 * MIN);
  assert.equal(v.busyMsToday, 3 * MIN);

  const snapBusySince = v.busySince;
  const unknownCases = [
    [new Map(), T0 + 4 * MIN],
    [{ [id]: undefined }, T0 + 6 * MIN],
    [{ [id]: "true" }, T0 + 7 * MIN],
    [{ [id]: 1 }, T0 + 8 * MIN],
    [null, T0 + 9 * MIN],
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

  // 长未知空窗后恢复：不补算盲区，先累计到 5 分钟再提醒。
  {
    const t = createOccupancyTracker({ thresholdMs: 5 * MIN });
    t.applySample(T0, [id], new Map([[id, true]]));
    t.applySample(T0 + 3 * MIN, [id], new Map([[id, true]]));
    t.applySample(T0 + 6 * MIN, [id], new Map());
    assert.deepEqual(t.applySample(T0 + 30 * MIN, [id], new Map()), [], "长时间 unknown 不累计出提醒");
    assert.deepEqual(t.applySample(T0 + 30 * MIN, [id], new Map([[id, true]])), [], "还剩 2 分钟，不提醒");
    const recovered = t.view(id, T0 + 30 * MIN);
    assert.equal(recovered.state, "busy");
    assert.equal(recovered.busyForMs, 3 * MIN, "恢复当次不补算未知空窗");
    assert.equal(recovered.busyMsToday, 3 * MIN);
    assert.equal(recovered.busySince, new Date(T0).toISOString());
    assert.deepEqual(t.applySample(T0 + 31 * MIN, [id], new Map([[id, true]])), []);
    assert.equal(t.view(id, T0 + 31 * MIN).busyForMs, 4 * MIN);
    const due = t.applySample(T0 + 32 * MIN, [id], new Map([[id, true]]));
    assert.equal(due.length, 1);
    assert.equal(due[0].id, occupancyReminderId(id, T0));
    assert.equal(due[0].busyMs, 5 * MIN);
    assert.equal(due[0].minutes, 5);
    assert.equal(t.view(id, T0 + 32 * MIN).busyMsToday, 5 * MIN);
  }
});

test("occupancy：unavailable 不计时、不提醒、不重置；未知盲区不推进重复间隔", () => {
  const tracker = createOccupancyTracker({ thresholdMs: 5 * MIN, sampleIntervalMs: MIN });
  const id = "project-owner-unavailable";
  tracker.applySample(T0, [id], { [id]: true });
  tracker.applySample(T0 + 3 * MIN, [id], { [id]: true });
  const marked = tracker.markUnavailable(T0 + 4 * MIN, [id], "no_controller");
  assert.equal(marked.marked, 1);
  assert.equal(marked.reason, "no_controller");

  // unavailable 期间不提醒、不推进；view 仍保留段进度。
  assert.deepEqual(tracker.applySample(T0 + 10 * MIN, [id], null), [], "unknown 不提醒");
  let v = tracker.view(id, T0 + 10 * MIN);
  assert.equal(v.state, "unknown");
  assert.equal(v.busyForMs, null);
  assert.equal(v.busySince, new Date(T0).toISOString());
  assert.equal(v.busyMsToday, 3 * MIN);
  tracker.markUnavailable(T0 + 11 * MIN, [id]);
  v = tracker.view(id, T0 + 11 * MIN);
  assert.equal(v.state, "unavailable");
  assert.equal(v.busySince, new Date(T0).toISOString());
  assert.equal(v.busyMsToday, 3 * MIN);
  assert.equal(v.nudgesToday, 0);
  assert.equal(tracker.markReminded(id, T0 + 11 * MIN), false, "未到阈值不能提前记账");

  // 恢复 busy：盲区不补算，再累计 2 分钟才满 5 分钟。
  assert.deepEqual(tracker.applySample(T0 + 12 * MIN, [id], { [id]: true }), []);
  let due = tracker.applySample(T0 + 14 * MIN, [id], { [id]: true });
  assert.equal(due.length, 1);
  assert.equal(due[0].id, occupancyReminderId(id, T0));
  assert.equal(due[0].minutes, 5);
  assert.equal(tracker.markReminded(id, T0 + 14 * MIN), true);

  // 再次 unavailable + 长盲区：重复间隔不靠墙上时钟，仍要再累计满 5 分钟。
  tracker.markUnavailable(T0 + 15 * MIN, [id], "read_only");
  assert.deepEqual(tracker.applySample(T0 + 20 * MIN, [id], { [id]: true }), [], "盲区不推进重复间隔");
  assert.deepEqual(tracker.applySample(T0 + 21 * MIN, [id], { [id]: true }), []);
  assert.deepEqual(tracker.applySample(T0 + 24 * MIN, [id], { [id]: true }), []);
  due = tracker.applySample(T0 + 25 * MIN, [id], { [id]: true });
  assert.equal(due.length, 1, "再累计满 5 分钟才重复提醒");
  assert.equal(due[0].id, occupancyReminderId(id, T0, 2));
  assert.equal(tracker.markReminded(id, T0 + 25 * MIN), true);
  assert.equal(tracker.view(id, T0 + 25 * MIN).nudgesToday, 2);
  assert.equal(tracker.view(id, T0 + 25 * MIN).busyMsToday, 10 * MIN);

  // 确认 idle：结束本段，保留当日统计。
  assert.deepEqual(tracker.applySample(T0 + 27 * MIN, [id], { [id]: false }), []);
  const idle = tracker.view(id, T0 + 27 * MIN);
  assert.equal(idle.state, "idle");
  assert.equal(idle.busyForMs, null);
  assert.equal(idle.busySince, null);
  assert.equal(idle.nudgesToday, 2);
  assert.equal(idle.busyMsToday, 10 * MIN);

  // 从未被观测的目标直接 unavailable：建记录但不忙、不计时；spec 表形状 markUnavailable(reason) 标全部记录。
  const other = createOccupancyTracker({ thresholdMs: 5 * MIN });
  other.applySample(T0, ["a", "b"], { a: true, b: true });
  other.applySample(T0 + 3 * MIN, ["a", "b"], { a: true, b: true });
  other.markUnavailable(T0 + 3 * MIN, "read_only");
  assert.equal(other.view("a", T0 + 3 * MIN).state, "unavailable");
  assert.equal(other.view("b", T0 + 3 * MIN).state, "unavailable");
  assert.equal(other.view("a", T0 + 3 * MIN).busyMsToday, 3 * MIN);
  assert.equal(other.view("a", T0 + 3 * MIN).busyForMs, null);
  other.markUnavailable(T0 + 4 * MIN, ["fresh"], "read_only");
  const fresh = other.view("fresh", T0 + 5 * MIN);
  assert.equal(fresh.state, "unavailable");
  assert.equal(fresh.busyForMs, null);
  assert.equal(fresh.busySince, null);
  assert.equal(fresh.busyMsToday, 0);
  assert.deepEqual(other.applySample(T0 + 5 * MIN, ["fresh"], null), [], "unavailable→unknown 不提醒");
});

test("occupancy：按 Asia/Shanghai 跨日只清零当日统计，不结束连续忙碌段，重复提醒继续", () => {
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
  // 23:50 起忙；23:55 首条提醒并送达。
  tracker.applySample(before, [id], { [id]: true });
  const due = tracker.applySample(before + 5 * MIN, [id], { [id]: true });
  assert.equal(due.length, 1);
  assert.equal(due[0].id, occupancyReminderId(id, before));
  assert.equal(tracker.markReminded(id, before + 5 * MIN), true);
  let v = tracker.view(id, before + 5 * MIN);
  assert.equal(v.busyMsToday, 5 * MIN);
  assert.equal(v.nudgesToday, 1);

  // 23:58 再采一次（仍忙，累计 8 分钟），未满下一个 5 分钟。
  assert.deepEqual(tracker.applySample(before + 8 * MIN, [id], { [id]: true }), []);

  // 上海次日 00:00：连续忙碌累计到 10 分钟，跨日仍给出第二条提醒；只清当日统计，不清段。
  const dueMid = tracker.applySample(midnight, [id], { [id]: true });
  assert.equal(dueMid.length, 1, "跨午夜继续累计，第二条提醒不丢");
  assert.equal(dueMid[0].id, occupancyReminderId(id, before, 2));
  assert.equal(dueMid[0].minutes, 10);
  v = tracker.view(id, midnight);
  assert.equal(v.state, "busy");
  assert.equal(v.busyMsToday, 0);
  assert.equal(v.nudgesToday, 0);
  assert.equal(v.busyForMs, 10 * MIN, "streak 按相邻 busy delta 跨午夜累计");
  assert.equal(v.busySince, new Date(before).toISOString(), "busySince 跨日保留");
  assert.equal(tracker.markReminded(id, midnight), true);
  v = tracker.view(id, midnight);
  assert.equal(v.nudgesToday, 1);

  // 00:05：同一段累计到 15 分钟，第三条提醒；新一天当日统计只算 00:00→00:05。
  const due3 = tracker.applySample(midnight + 5 * MIN, [id], { [id]: true });
  assert.equal(due3.length, 1);
  assert.equal(due3[0].id, occupancyReminderId(id, before, 3));
  assert.equal(due3[0].minutes, 15);
  assert.equal(tracker.markReminded(id, midnight + 5 * MIN), true);
  v = tracker.view(id, midnight + 5 * MIN);
  assert.equal(v.busyMsToday, 5 * MIN);
  assert.equal(v.nudgesToday, 2);
  assert.equal(v.busyForMs, 15 * MIN);

  // 确认 idle 才结束本段；之后新段重新计时且得到新 id。
  assert.deepEqual(tracker.applySample(midnight + 6 * MIN, [id], { [id]: false }), []);
  v = tracker.view(id, midnight + 6 * MIN);
  assert.equal(v.state, "idle");
  assert.equal(v.busyForMs, null);
  assert.equal(v.busySince, null);
  assert.equal(v.busyMsToday, 5 * MIN);
  assert.equal(v.nudgesToday, 2);
  const s2 = midnight + 7 * MIN;
  assert.deepEqual(tracker.applySample(s2, [id], { [id]: true }), []);
  assert.deepEqual(tracker.applySample(s2 + 4 * MIN, [id], { [id]: true }), []);
  const dueNew = tracker.applySample(s2 + 5 * MIN, [id], { [id]: true });
  assert.equal(dueNew.length, 1, "idle 后的新一段重新计满 5 分钟才提醒");
  assert.equal(dueNew[0].id, occupancyReminderId(id, s2));
  assert.notEqual(dueNew[0].id, dueMid[0].id);
  assert.equal(tracker.markReminded(id, s2 + 5 * MIN), true);
  v = tracker.view(id, s2 + 5 * MIN);
  assert.equal(v.busyMsToday, 10 * MIN);
  assert.equal(v.nudgesToday, 3);
  assert.equal(v.busyForMs, 5 * MIN);
  assert.equal(v.busySince, new Date(s2).toISOString());

  // 跨午夜但尚未满阈值：不提前提醒。
  const t = createOccupancyTracker({ thresholdMs: 5 * MIN });
  const yid = "y";
  const startY = midnight - 2 * MIN; // 23:58
  assert.deepEqual(t.applySample(startY, [yid], { [yid]: true }), []);
  assert.deepEqual(t.applySample(midnight, [yid], { [yid]: true }), []);
  let vy = t.view(yid, midnight);
  assert.equal(vy.state, "busy");
  assert.equal(vy.busySince, new Date(startY).toISOString());
  assert.equal(vy.busyMsToday, 0);
  assert.equal(vy.busyForMs, 2 * MIN);
  assert.deepEqual(t.applySample(midnight + 2 * MIN, [yid], { [yid]: true }), []);
  const dueY = t.applySample(midnight + 3 * MIN, [yid], { [yid]: true });
  assert.equal(dueY.length, 1, "连续满 5 分钟（含跨午夜前的 2 分钟）提醒一次");
  assert.equal(dueY[0].id, occupancyReminderId(yid, startY));
});

test("occupancy：applySample/prune 剪除离岗记录；targets 去重；view 不产生新记录", () => {
  const tracker = createOccupancyTracker({ thresholdMs: 5 * MIN });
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

  assert.equal(tracker.prune(["a"]), 1);
  assert.equal(tracker.size, 1);
  tracker.applySample(T0 + 5 * MIN, [], { a: true });
  assert.equal(tracker.size, 0);

  const targets = ["m", "o"];
  const frozen = Object.freeze([...targets]);
  tracker.applySample(T0, frozen, new Map([["m", true], ["o", false]]));
  assert.deepEqual(targets, ["m", "o"]);
  assert.equal(tracker.view("m", T0).state, "busy");
  assert.equal(tracker.view("o", T0).state, "idle");
  tracker.applySample(T1, ["m", "o"], { m: true });
  assert.equal(tracker.view("o", T1).state, "unknown");
  assert.equal(tracker.view("m", T1).state, "busy");
});

test("occupancy：提醒文案是强检查卡，分钟数四舍五入且至少 1 分钟", () => {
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
  assert.match(due[0].text, /拆解—构型—团队—复核/);
  assert.match(due[0].text, /simple|single/);
  assert.match(due[0].text, /subagent\/subagent_fork/);
  assert.match(due[0].text, /即使已有 subagent 或常驻团队/);
  assert.doesNotMatch(due[0].text, /只提醒不拦截|确定性提醒|即使不能并行|秒级收尾|若正在亲自做多轮批量工作/);
  assert.equal(due[0].id, occupancyReminderId("fast", T0));
});

test("occupancy：pendingReminder 给压缩兜底返回当前检查卡；不改变提醒进度，idle 后清除", () => {
  const tracker = createOccupancyTracker({ thresholdMs: 5 * MIN });
  const id = "project-owner-pending";
  assert.equal(tracker.pendingReminder(id, T0), null, "没有记录不返回");
  tracker.applySample(T0, [id], { [id]: true });
  tracker.applySample(T0 + 4 * MIN, [id], { [id]: true });
  assert.equal(tracker.pendingReminder(id, T0 + 4 * MIN), null, "未满阈值不返回");
  const due = tracker.applySample(T0 + 5 * MIN, [id], { [id]: true });
  assert.equal(due.length, 1);
  const pending = tracker.pendingReminder(id, T0 + 5 * MIN);
  assert.ok(pending, "满阈值后返回");
  assert.equal(pending.sessionId, id);
  assert.equal(pending.minutes, 5);
  assert.equal(pending.text, occupancyReminderText(5));
  assert.equal(tracker.view(id, T0 + 5 * MIN).nudgesToday, 0, "pendingReminder 不改提醒进度");
  assert.equal(tracker.markReminded(id, T0 + 5 * MIN), true);
  assert.ok(tracker.pendingReminder(id, T0 + 6 * MIN), "已送达但本段仍未 idle，压缩时仍可补发");
  // 后续重复提醒不受 pendingReminder 影响。
  assert.deepEqual(tracker.applySample(T0 + 9 * MIN, [id], { [id]: true }), []);
  const due2 = tracker.applySample(T0 + 10 * MIN, [id], { [id]: true });
  assert.equal(due2.length, 1);
  assert.equal(due2[0].id, occupancyReminderId(id, T0, 2));
  tracker.applySample(T0 + 11 * MIN, [id], { [id]: false });
  assert.equal(tracker.pendingReminder(id, T0 + 11 * MIN), null, "idle 后清除");
});
