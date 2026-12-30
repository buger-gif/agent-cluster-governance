/**
 * occupancy-delivery.js — 在岗项目负责人提醒的逐条真实投递（由 engine 在 supervisor tick 调用）。
 *
 * 只有宿主投递返回 delivered===true 才 markReminded 并记入 outcome.delivered；失败/抛错不计数、
 * 记日志，下一轮同一间隔以同一 id 重试，成功后推进下一次提醒。零持久化、零定时器。
 */
export async function deliverOccupancyReminders(engine, reminders, { now, tracker, outcome }) {
  for (const reminder of reminders) {
    let delivery = null;
    try {
      delivery = await engine.steerSession(reminder.sessionId, {
        id: reminder.id,
        text: reminder.text,
        source: { kind: "plugin-project-owner-reminder" },
      });
    } catch (error) {
      engine.logger(`occupancy reminder delivery failed: session ${reminder.sessionId} ${String(error?.message || error).slice(0, 200)}`);
      continue;
    }
    if (delivery && delivery.delivered === true) {
      if (tracker.markReminded(reminder.sessionId, now) === true) {
        outcome.delivered.push({ sessionId: reminder.sessionId, id: reminder.id });
      }
    } else {
      engine.logger(`occupancy reminder not delivered: session ${reminder.sessionId} reason ${String(delivery?.reason || "unknown").slice(0, 80)}`);
    }
  }
}
