/**
 * /api/state 的 campaign 行投影：只读派生验收/阻断/归档/观察字段。
 * 从 server.js 抽出，保持 stateCore 可读并让门禁复杂度只降不升。
 */
import { ensureSchemaV2, deriveCampaignState } from "./state-view.js";

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function clipText(value, max = 500) {
  if (value === undefined || value === null || value === "") return null;
  return String(value).slice(0, max);
}

export function projectBlockedHistory(history) {
  const raw = Array.isArray(history) ? history.slice(-20) : [];
  return raw.filter((entry) => isPlainObject(entry)).map((entry) => ({
    blockSeq: Number.isInteger(entry.blockSeq) ? entry.blockSeq : null,
    category: clipText(entry.category, 60),
    code: clipText(entry.code, 120),
    reason: clipText(entry.reason, 300),
    nodeId: clipText(entry.nodeId, 120),
    at: clipText(entry.at, 60),
    clearedAt: clipText(entry.clearedAt, 60),
    clearedCause: clipText(entry.clearedCause, 120),
    clearedReason: clipText(entry.clearedReason, 300),
    retryable: typeof entry.retryable === "boolean" ? entry.retryable : null,
  }));
}

function campaignStateProjection(server, item) {
  try {
    const hasCampaignDetail = item && typeof item === "object"
      && (Object.prototype.hasOwnProperty.call(item, "blockedReason") || Object.prototype.hasOwnProperty.call(item, "blocked"));
    let full = null;
    try { full = server.engine?.store?.getCampaign?.(item.id) || null; } catch { full = null; }
    if (!full && hasCampaignDetail && typeof server.engine.get === "function") {
      try { full = server.engine.get(item.id) || null; } catch { full = null; }
    }
    const copy = JSON.parse(JSON.stringify(full || item));
    ensureSchemaV2(copy);
    return deriveCampaignState(copy);
  } catch {
    return null;
  }
}

export function projectStateRow(server, item) {
  const list = Array.isArray(item.observedSubagentList) ? item.observedSubagentList : null;
  const view = campaignStateProjection(server, item);
  const projected = view ? {
    schemaVersion: view.schemaVersion,
    effectiveSchemaVersion: view.effectiveSchemaVersion,
    blocked: view.blocked,
    blockedReason: view.blockedReason,
    blockSeq: view.blockSeq,
    blockedHistoryCount: view.blockedHistoryCount,
    blockedHistory: projectBlockedHistory(view.blockedHistory),
    blockedAt: view.blocked?.at || null,
    lastBlockedAt: view.blocked?.at || null,
    category: view.category,
    blockedCategory: view.category,
    nextAction: view.nextAction,
    nextActions: view.nextActions,
    retryable: view.retryable,
    acceptance: view.acceptance,
    deliveryGate: view.deliveryGate,
    canary: view.canary,
    plan: view.plan,
    currentError: view.currentError,
    fixRounds: view.fixRounds,
  } : {};
  const archivedMeta = item.archived && typeof item.archived === "object" ? item.archived : null;
  const archived = item.archived === true || Boolean(archivedMeta) || Boolean(item.archivedAt) || item.status === "archived";
  return {
    ...item,
    ...projected,
    // W70-2 归档契约字段：布尔标记 + 元数据；默认列表已排除归档，仅 includeArchived=1 时附带。
    archived,
    archivedAt: archivedMeta?.at || item.archivedAt || null,
    archivedBy: archivedMeta?.by || item.archivedBy || null,
    archivedReason: archivedMeta?.reason || item.archivedReason || null,
    currentDutyCount: server.currentDutyCountOf(item.id),
    // 契约：观察列表恒为数组（spec 0011 §6）；数量走同义字段，旧数字摘要降级为空数组。
    observedSubagents: list || [],
    observedSubagentsCount: list ? list.length : (Number.isFinite(item.observedSubagents) ? item.observedSubagents : 0),
  };
}
