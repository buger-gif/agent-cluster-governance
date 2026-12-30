/**
 * tools-pool-notify.js — 工作池首次创建后的 Leader 唤醒与下一步文案。
 * 首次通知也必须过统一准入（活动状态 / pending high_risk / 未批关口）；被挡时不投递、不记冷却。
 */

export async function notifyPoolLeader(runtime, normalized, taskId, full, poolActiveTeams) {
  const engine = runtime.engine;
  if (!(normalized.config === "batch" && Array.isArray(poolActiveTeams) && poolActiveTeams.length > 0
    && typeof engine?.notifyPoolLeaderForBatch === "function")) return null;
  const targetCampaign = full || { id: taskId };
  if (typeof engine.queueAdmissionBlock === "function") {
    const blocked = engine.queueAdmissionBlock(targetCampaign);
    if (blocked) {
      const team = poolActiveTeams[0];
      return {
        ok: false, delivered: false, skipped: true,
        notifiedTeamId: team?.id || null, leaderSessionId: team?.leader?.sessionId || null,
        code: blocked.code, status: blocked.status, error: blocked.error,
      };
    }
  }
  try { return await engine.notifyPoolLeaderForBatch(targetCampaign, poolActiveTeams[0]); }
  catch (error) { return { delivered: false, error: String(error?.message || error).slice(0, 200) }; }
}

export function poolBatchNextAction(poolDispatch, taskId) {
  if (!poolDispatch) return null;
  const entry = { tool: "cluster_task", args: { action: "view", taskId } };
  if (poolDispatch.skipped) {
    return {
      owner: "agent", verb: "view",
      text: poolDispatch.code === "QUEUE_HUMAN_GATE_PENDING"
        ? "工作池已创建但 high_risk 真人关口尚未获批，未唤醒 Leader、不记冷却；先用 view 核对关口，获批后再领取，不要在批准前拉人开工。"
        : "工作池已创建但当前状态不可领取，未唤醒 Leader、不记冷却；先用 view 核对状态，满足准入后再推进。",
      entry,
    };
  }
  return {
    owner: "agent", verb: "view",
    text: poolDispatch.delivered
      ? `已通知团队 ${poolDispatch.notifiedTeamId} 的 Leader 用 next 领取；用 action=view 或 list 观察领取与独立复核进度。`
      : "工作池已创建但自动唤醒 Leader 未确认送达；请用团队交办或消息提醒常驻 Leader 用 action=next 领取本池，并用 action=view 观察进度。",
    entry,
  };
}
