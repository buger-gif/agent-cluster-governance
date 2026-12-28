// W68 真机探针的纯逻辑：session header 归一化（v4 顶层字段 / v3 data 嵌套）与
// subagent 持久层自检。抽出来是为了用合成的 v4/v3 session 记录做回归测试，不依赖真机。

/**
 * 归一化 session 事件的 header。
 * - DSH 0.2.1-rc.5（v4）：id / parentSession / delegationDepth 等直接在 session 事件顶层；
 * - 旧形状（v3）：这些字段在 header.data 里。
 * 两种形状都返回同一份扁平对象（顶层字段优先）；没有 header 返回 null。
 */
export function normalizeSessionHeader(headerEvent) {
  if (!headerEvent || typeof headerEvent !== "object" || Array.isArray(headerEvent)) return null;
  if (typeof headerEvent.type === "string" && headerEvent.type !== "session") return null;
  const nested = headerEvent.data && typeof headerEvent.data === "object" && !Array.isArray(headerEvent.data)
    ? headerEvent.data
    : {};
  const { type: _type, data: _data, ...top } = headerEvent;
  return { ...nested, ...top };
}

function isUsage(u) {
  return u && typeof u === "object" && (typeof u.inputTokens === "number" || typeof u.outputTokens === "number");
}

function summarizeUsage(usage) {
  if (!usage) return null;
  const out = {};
  for (const k of ["inputTokens", "outputTokens", "cached_tokens", "cacheWriteTokens", "totalTokens"]) {
    if (typeof usage[k] === "number") out[k] = usage[k];
  }
  return out;
}

/**
 * 从已读出的 sessions（Map<id, {events, header}>，header 已归一化）汇总子会话归属、catalog、
 * 用量与 6 项自检。纯函数，不碰文件系统。
 */
export function evaluateSubagentSessions(sessions, { hostTurnCompleted = false } = {}) {
  const starts = [];
  const ends = [];
  const childSessions = [];
  const catalogByParent = new Map();
  const usageBySession = new Map();
  const usageSamples = [];
  for (const [sessionId, { events, header }] of sessions) {
    const parentSessionId = typeof header?.parentSession === "string" && header.parentSession ? header.parentSession : null;
    if (parentSessionId) {
      childSessions.push({ sessionId, parentSessionId, delegationDepth: header?.delegationDepth ?? null });
    }
    let sessionUsageEvents = 0;
    let hasInputOutput = false;
    for (const e of events) {
      if (e?.type === "subagent/start" && e.data && typeof e.data === "object") starts.push({ sessionId, ...e.data });
      if (e?.type === "subagent/end" && e.data && typeof e.data === "object") ends.push({ sessionId, ...e.data });
      if (e?.type === "subagent/catalog" && e.data && typeof e.data === "object" && typeof e.data.childId === "string") {
        if (!catalogByParent.has(sessionId)) catalogByParent.set(sessionId, new Set());
        catalogByParent.get(sessionId).add(e.data.childId);
      }
      if (e?.type === "assistant/message") {
        const u = e.data?.message?.usage ?? e.data?.usage;
        if (isUsage(u)) {
          sessionUsageEvents += 1;
          if (typeof u.inputTokens === "number" && typeof u.outputTokens === "number") hasInputOutput = true;
          if (usageSamples.length < 6) usageSamples.push({ sessionId, usage: summarizeUsage(u) });
        }
      }
    }
    if (sessionUsageEvents > 0) usageBySession.set(sessionId, { events: sessionUsageEvents, hasInputOutput });
  }
  const catalogMatchedChildren = childSessions.filter((child) => catalogByParent.get(child.parentSessionId)?.has(child.sessionId));
  const memberUsageSessions = childSessions.filter((child) => usageBySession.has(child.sessionId));
  const memberUsageHasInputOutput = memberUsageSessions.length >= 2
    && memberUsageSessions.every((child) => usageBySession.get(child.sessionId)?.hasInputOutput === true);
  const catalogChildIds = [...new Set([...catalogByParent.values()].flatMap((set) => [...set]))];
  const checks = {
    host_turn_completed: hostTurnCompleted,
    member_sessions_persisted: childSessions.length >= 2,
    parent_catalog_records_children: catalogChildIds.length >= 2,
    child_headers_match_parent_catalog: catalogMatchedChildren.length >= 2
      && childSessions.every((child) => catalogByParent.get(child.parentSessionId)?.has(child.sessionId) === true),
    member_usage_present: memberUsageSessions.length >= 2,
    member_usage_has_input_output_tokens: memberUsageHasInputOutput,
  };
  return { starts, ends, childSessions, catalogByParent, usageBySession, usageSamples, checks };
}
