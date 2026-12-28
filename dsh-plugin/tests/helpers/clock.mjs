/**
 * clock.mjs — 可注入假时钟（测试专用，不真等待、不依赖真实 timer）。
 *
 * 用法：
 *   import { createClock } from "./helpers/clock.mjs";
 *
 *   const clock = createClock({ start: 0 });
 *   const id = clock.setTimeout(() => ticks.push(clock.now()), 60_000);
 *   clock.advance(59_999);        // now=59999，回调未执行
 *   clock.advance(1);             // now=60000，回调执行
 *   clock.clearTimeout(id);       // 幂等；返回是否存在
 *   clock.pendingCount();         // 尚未执行的 timer 数
 *   clock.runPending();           // 立即跑完“当前已排队”的 timer（按到期时间），并把 now 推到各自 due
 *
 * 语义（冻结）：
 * - `now()` 返回当前虚拟时间（number，毫秒）；`advance(ms)` 只前进，负值抛 RangeError。
 * - `advance(ms)` 执行所有到期时间 <= 目标时间的 timer，按 (due, 注册顺序) 排序；
 *   回调里新注册且到期时间落在窗口内的 timer 也会在本次 advance 中执行。
 * - `runPending()` 只针对调用瞬间已排队的 timer 快照：逐个把 now 推到其 due 后执行；
 *   执行期间新注册的 timer 留给下一次 advance/runPending。
 * - 回调抛错时：该 timer 已从队列移除，now 停在该 timer 的 due，错误向上抛；
 *   其余 timer 留在队列。
 * - `setTimeout(fn, ms)` 的 ms 默认 0；非有限数抛 TypeError；负数按 0 处理（同 Node）。
 * - 只有已注册且未执行的 timer 才计入 pendingCount；timer 触发前即从表中移除，
 *   因此完成后 pendingCount 不会残留。
 */

export function createClock({ start = 0 } = {}) {
  if (!Number.isFinite(start)) throw new TypeError("createClock({ start }) 必须是有限数字");
  let current = start;
  let nextId = 1;
  let sequence = 0;
  const timers = new Map();

  function schedule(fn, ms = 0) {
    if (typeof fn !== "function") throw new TypeError("clock.setTimeout(fn, ms) 的 fn 必须是函数");
    const delay = Number(ms);
    if (!Number.isFinite(delay)) throw new TypeError("clock.setTimeout 的 ms 必须是有限数字");
    const id = nextId++;
    timers.set(id, {
      id,
      due: current + Math.max(0, delay),
      seq: sequence++,
      fn,
    });
    return id;
  }

  function ordered() {
    return [...timers.values()].sort((a, b) => (a.due - b.due) || (a.seq - b.seq));
  }

  function fire(timer) {
    timers.delete(timer.id);
    if (timer.due > current) current = timer.due;
    timer.fn();
  }

  return Object.freeze({
    now() {
      return current;
    },

    /** 前进 ms 毫秒并执行窗口内到期 timer；返回前进后的 now。 */
    advance(ms) {
      const delta = Number(ms);
      if (!Number.isFinite(delta)) throw new TypeError("clock.advance(ms) 的 ms 必须是有限数字");
      if (delta < 0) throw new RangeError("clock.advance(ms) 不允许负数");
      const target = current + delta;
      for (;;) {
        const due = ordered();
        if (!due.length || due[0].due > target) break;
        fire(due[0]);
      }
      current = target;
      return current;
    },

    setTimeout(fn, ms = 0) {
      return schedule(fn, ms);
    },

    /** 清除 timer；幂等，返回该 id 当时是否存在。 */
    clearTimeout(id) {
      return timers.delete(id);
    },

    /** 跑完调用瞬间已排队的 timer 快照；返回实际执行数量。 */
    runPending() {
      const snapshot = ordered().map((timer) => timer.id);
      let ran = 0;
      for (const id of snapshot) {
        const timer = timers.get(id);
        if (!timer) continue; // 已被前面的回调 clear 掉
        fire(timer);
        ran += 1;
      }
      return ran;
    },

    pendingCount() {
      return timers.size;
    },
  });
}
