/**
 * economy.js — 经营口径投影（0015 §4.2 D）。
 *
 * 纯函数、零存储：只遍历 campaignSummary[]（或 engine.list() 的只读摘要投影），
 * 现算三个数的整数分子分母；不读取全量 campaign 快照、不落盘、不缓存。
 *
 * - 全验收率 = accepted / settled（settled = accepted + rejected + cancelled）
 * - delivered 待人类委托人验收，不进 settled；completed/blocked/running/paused 等同样不进
 * - 每全验收单节点 token = 已验收单节点 token / accepted
 * - cancelled token 占比 = cancelled 单节点 token / 全部单节点 token
 * token 只算摘要 tokens.input + tokens.output；缺失/非法/负数按 0 累加。
 */

function nonNegativeNumber(value) {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0;
}

function nodeTokens(summary) {
  const tokens = summary?.tokens;
  if (tokens === null || typeof tokens !== "object") return 0;
  return nonNegativeNumber(tokens.input) + nonNegativeNumber(tokens.output);
}

/**
 * 验收归属：摘要的规范字段是 status；真实 engine.list() 的 campaign.status 在验收后
 * 会落到 completed（delivery.state=accepted）/ 驳回后落回 planned（delivery.state=rejected），
 * 因此同时认 deliveryState / delivery.state 这两个只读摘要投影字段，避免漏算。
 * 都不命中时返回 null（未结算）。
 */
function settlementOf(summary) {
  const status = summary?.status;
  if (status === "accepted" || status === "rejected" || status === "cancelled") return status;
  const delivery = typeof summary?.deliveryState === "string"
    ? summary.deliveryState
    : (typeof summary?.delivery?.state === "string" ? summary.delivery.state : null);
  if (delivery === "accepted" || delivery === "rejected" || delivery === "cancelled") return delivery;
  return null;
}

/**
 * @param {Array<{status?: string, tokens?: {input?: number, output?: number},
 *   deliveryState?: string, delivery?: {state?: string}}>} summaries
 * @returns {{version: 1,
 *   acceptance: {accepted: number, rejected: number, cancelled: number, settled: number},
 *   tokens: {accepted: number, cancelled: number, all: number},
 *   tokensPerAccepted: {tokens: number, accepted: number},
 *   cancelledTokenShare: {cancelled: number, total: number}}}
 */
export function economyView(summaries) {
  const list = Array.isArray(summaries) ? summaries : [];
  let accepted = 0;
  let rejected = 0;
  let cancelled = 0;
  let acceptedTokens = 0;
  let cancelledTokens = 0;
  let allTokens = 0;
  for (const summary of list) {
    if (summary === null || typeof summary !== "object") continue;
    const tokens = nodeTokens(summary);
    allTokens += tokens;
    const settlement = settlementOf(summary);
    if (settlement === "accepted") {
      accepted += 1;
      acceptedTokens += tokens;
    } else if (settlement === "rejected") {
      rejected += 1;
    } else if (settlement === "cancelled") {
      cancelled += 1;
      cancelledTokens += tokens;
    }
  }
  return {
    version: 1,
    acceptance: {
      accepted,
      rejected,
      cancelled,
      settled: accepted + rejected + cancelled,
    },
    tokens: {
      accepted: acceptedTokens,
      cancelled: cancelledTokens,
      all: allTokens,
    },
    tokensPerAccepted: { tokens: acceptedTokens, accepted },
    cancelledTokenShare: { cancelled: cancelledTokens, total: allTokens },
  };
}
