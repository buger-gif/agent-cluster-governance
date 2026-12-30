/**
 * owner-reminder-events.js — 负责人提醒的事件接线与压缩复习注入。
 * 只负责读取事件、配对工具回执与合成静默注入内容；不新增定时器/持久化。
 */

function ownerToolResultText(event) {
  const content = event?.data?.message?.content;
  if (Array.isArray(content)) {
    return content.map((part) => (part && typeof part.text === "string" ? part.text : "")).join("\n");
  }
  const text = event?.data?.message?.text;
  return typeof text === "string" ? text : "";
}

/** 把 tool/call、tool/result 交给负责人行为观测；返回是否处理了该事件。 */
export function observeOwnerReminderToolEvent(engine, sessionId, event) {
  if (!engine || !sessionId || !event) return false;
  if (event.type === "tool/call" && typeof engine.recordOwnerToolCallBehavior === "function") {
    engine.recordOwnerToolCallBehavior({
      sessionId,
      toolName: event.data?.name,
      args: event.data?.arguments,
      callId: event.data?.callId,
    });
    return true;
  }
  if (event.type === "tool/result" && typeof engine.recordOwnerToolResult === "function") {
    engine.recordOwnerToolResult({
      sessionId,
      callId: event.data?.message?.toolCallId || event.data?.callId,
      isError: event.data?.message?.isError === true,
      text: ownerToolResultText(event),
    });
    return true;
  }
  return false;
}

function compactionReviewOwner(engine, session, event) {
  if (event?.type !== "compaction/end" || !engine || engine.disposed || engine.readOnly || engine.quarantined) return null;
  const sid = session?.id || session?.header?.id || null;
  if (!sid || session?.header?.parentSession || session?.parentSession) return null;
  const hits = typeof engine.projectOwners?.findActiveBySession === "function" ? engine.projectOwners.findActiveBySession(sid) : null;
  const active = Array.isArray(hits) ? hits.filter(Boolean) : (hits ? [hits] : []);
  if (!active.length) return null;
  if (typeof engine.isProjectOwnerStoodDown === "function" && engine.isProjectOwnerStoodDown(sid)) return null;
  return sid;
}

function compactionReviewText(engine, sid) {
  const base = "【上下文压缩后提醒】摘要可能遗漏现行规则。你是项目负责人，先重新理解管理方法论：定方向、派工协调、独立复核、核验收口；有界工作用 cluster_task 或 subagent 下放。等待真人决策不等于停工：可问，但只挂依赖分支，其余继续，不轮询。问答与沉默不等于签字；high_risk/project_final/不可逆仍须用户本轮明示。做派工、验收、停手或真人关口判断前，先用 skill 工具加载 agent-cluster（或读取已安装的 SKILL.md）核对现行规则。";
  let pendingBusy = null;
  try { pendingBusy = engine.occupancy?.pendingReminder?.(sid) || null; } catch { pendingBusy = null; }
  return pendingBusy ? `${base}\n\n未处理的在岗提醒继续有效：\n${pendingBusy.text}` : base;
}

/** 上下文压缩完成后给在岗 Owner 静默 inject 一条 SKILL 复习提示；必要时追加在岗检查卡。 */
export function injectCompactionReview({ ctx = null, engine = null, session = null, event = null } = {}) {
  const sid = compactionReviewOwner(engine, session, event);
  if (!sid) return false;
  let agent = null;
  try { agent = ctx?.get?.("agents")?.get?.(sid) || null; } catch { agent = null; }
  if (!agent || agent.status === "disposed" || typeof agent.inject !== "function") return false;
  agent.inject({
    id: `skill-review-compaction:${sid}:${event.seq ?? event.time ?? 0}`,
    role: "user",
    content: [{ type: "text", text: compactionReviewText(engine, sid) }],
    source: { kind: "plugin-compaction-skill-review" },
  });
  return true;
}
