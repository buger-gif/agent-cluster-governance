/**
 * budget.js — W70-3 预算硬护栏与收据投影的纯函数底座。
 *
 * 设计要点（对应 0022 v5 §2.4 / §5 W70-3）：
 * - 预算只在新计划冻结（buildPlan 调用 freezeBudget）；旧快照没有 campaign.budget 时视为未启用，不追溯。
 * - 默认按 budgetN = units.length + Σ(lead.teamSize) 分档；显式正整数覆盖记 source=explicit，非法/未知键 fail-closed。
 * - 毛耗四桶 = uncachedInput + cacheRead + cacheWrite + output（reasoning 已在 output；totalTokens 不重复加）。
 * - 收据按持久 receiptId 幂等归并到投影；不用 slice(200) 的 usage.entries，也不依赖内存 seen set。
 * - 逐路径 coverage（reliable/lower_bound_only/unknown）：只有被观测派发（expectation）且全部被可靠收据结算的路径
 *   才能标 reliable；未 reliable 时不得称全覆盖硬上限（token 下界不触发硬护栏，unknown 计数如实投影）。
 * - active 墙钟单相位：进入 active 记 activeSince；tick 只更新 lastObservedAt；离开 active 才结算 activeMs；
 *   重启把活跃段结算到最后持久 lastObservedAt，之后的空窗记 unobservedGapMs。
 *
 * 纯函数、无 I/O、无第三方依赖。所有时间均由调用方传入（可注入时钟）。
 */

export const BUDGET_FORMULA_VERSION = "w70-3.budgetN.v1";
export const BUDGET_DEFAULTS_VERSION = "w70-3.defaults.v1";
export const BUCKET_KEYS = Object.freeze(["uncachedInput", "cacheRead", "cacheWrite", "output"]);
export const USAGE_PATHS = Object.freeze(["planner", "unit", "cell", "integrate", "verify", "audit", "fix", "retry", "report"]);
export const WARNING_NUM = 4;
export const WARNING_DEN = 5;
export const BUDGET_ERROR_CODES = Object.freeze({
  INVALID: "budget_invalid",
  NOT_ENABLED: "budget_not_enabled",
  STILL_EXCEEDED: "budget_still_exceeded",
  TERMINAL: "campaign_terminal",
  LOWER_CONFIRM: "budget_lower_confirm_required",
  HUMAN_ONLY: "budget_adjust_requires_human",
});

const BUDGET_KEYS = Object.freeze(["maxTotalTokens", "maxWallMs"]);
const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;

function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function isPositiveInteger(value) {
  return typeof value === "number" && Number.isInteger(value) && value > 0;
}

function isNonNegativeInteger(value) {
  return typeof value === "number" && Number.isInteger(value) && value >= 0;
}

function hasOwn(obj, key) {
  return Object.prototype.hasOwnProperty.call(obj, key);
}

function cloneJson(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

// ---------------------------------------------------------------------------
// 1. budgetN / 默认值 / 显式覆盖（冻结）
// ---------------------------------------------------------------------------

/** budgetN = units.length + Σ(role:"lead" 的 unit 声明的 teamSize)。 */
export function computeBudgetScale(units) {
  const list = Array.isArray(units) ? units : [];
  let teamMembersAtFreeze = 0;
  for (const unit of list) {
    if (unit && unit.role === "lead" && Number.isInteger(unit.teamSize) && unit.teamSize > 0) {
      teamMembersAtFreeze += unit.teamSize;
    }
  }
  return {
    unitsAtFreeze: list.length,
    teamMembersAtFreeze,
    budgetN: list.length + teamMembersAtFreeze,
  };
}

/** 默认上限：budgetN=1 → 2M / 24h active；budgetN≥2 → max(5M, 750k×N) / 72h active。 */
export function defaultBudgetLimits(budgetN) {
  const n = Number.isInteger(budgetN) && budgetN > 0 ? budgetN : 0;
  if (n <= 1) {
    return { maxTotalTokens: 2_000_000, maxWallMs: 24 * HOUR_MS };
  }
  return { maxTotalTokens: Math.max(5_000_000, 750_000 * n), maxWallMs: 72 * HOUR_MS };
}

/**
 * 冻结计划预算。
 * @param {Array} units 声明 units（含 role/teamSize）
 * @param {*} input plan.budget（undefined/null = 未显式给，用默认）
 * @returns {{ok:boolean, errors:string[], budget:object|null}}
 */
export function freezeBudget(units, input) {
  const errors = [];
  const provided = {};
  if (input !== undefined) {
    if (!isPlainObject(input)) {
      errors.push("plan.budget 必须是对象（只允许 maxTotalTokens/maxWallMs）");
    } else {
      for (const key of Object.keys(input)) {
        if (!BUDGET_KEYS.includes(key)) errors.push(`plan.budget.${key} 是未知键（fail-closed）`);
      }
      for (const key of BUDGET_KEYS) {
        if (!hasOwn(input, key)) continue;
        if (!isPositiveInteger(input[key])) {
          errors.push(`plan.budget.${key} 必须是正整数（收到 ${JSON.stringify(input[key])}）`);
        } else {
          provided[key] = input[key];
        }
      }
    }
  }
  const scale = computeBudgetScale(units);
  if (errors.length) return { ok: false, errors, budget: null };
  const defaults = defaultBudgetLimits(scale.budgetN);
  const explicit = Object.keys(provided).length > 0;
  return {
    ok: true,
    errors: [],
    budget: {
      maxTotalTokens: explicit && provided.maxTotalTokens !== undefined ? provided.maxTotalTokens : defaults.maxTotalTokens,
      maxWallMs: explicit && provided.maxWallMs !== undefined ? provided.maxWallMs : defaults.maxWallMs,
      unitsAtFreeze: scale.unitsAtFreeze,
      budgetN: scale.budgetN,
      teamMembersAtFreeze: scale.teamMembersAtFreeze,
      formulaVersion: BUDGET_FORMULA_VERSION,
      defaultsVersion: BUDGET_DEFAULTS_VERSION,
      source: explicit ? "explicit" : "default",
      frozenAt: null,
    },
  };
}

/** 预算触顶后的建议档位（后端字段；面板一键提交由 UI 单元消费）。 */
export function suggestionTiers(limits) {
  const token = isPositiveInteger(limits?.maxTotalTokens) ? limits.maxTotalTokens : 0;
  const wall = isPositiveInteger(limits?.maxWallMs) ? limits.maxWallMs : 0;
  return {
    tokens: [
      { id: "token_plus_50pct", label: "+50%", maxTotalTokens: token + Math.ceil(token * 0.5) },
      { id: "token_x2", label: "×2", maxTotalTokens: token * 2 },
      { id: "token_plus_5m", label: "+5,000,000", maxTotalTokens: token + 5_000_000 },
    ],
    wall: [
      { id: "wall_plus_24h", label: "+24h", maxWallMs: wall + 24 * HOUR_MS },
      { id: "wall_plus_72h", label: "+72h", maxWallMs: wall + 72 * HOUR_MS },
      { id: "wall_x2", label: "×2", maxWallMs: wall * 2 },
    ],
  };
}

// ---------------------------------------------------------------------------
// 2. 收据归一（四桶毛耗）
// ---------------------------------------------------------------------------

const BUCKET_ALIASES = Object.freeze({
  uncachedInput: ["uncachedInputTokens", "uncachedInput", "uncached_input_tokens"],
  cacheRead: ["cacheReadTokens", "cacheRead", "cache_read_input_tokens", "cachedInputTokens"],
  cacheWrite: ["cacheWriteTokens", "cacheWrite", "cache_creation_input_tokens"],
  output: ["outputTokens", "output", "completion_tokens"],
});

export function stageToPath(stage) {
  if (stage === "planner") return "planner";
  if (stage === "verify") return "verify";
  if (stage === "report") return "report";
  return "unit";
}

export function normalizePath(path) {
  return USAGE_PATHS.includes(path) ? path : null;
}

/**
 * 把一次模型调用的宿主 usage 归一成收据。
 * 只有四桶齐全（非负整数）才 known=true；缺任一桶无法确定性归并时 known=false、grossTokens=null（unknown ≠ 0）。
 * reasoningTokens 已含在 output、totalTokens 为聚合值，二者不参与相加。
 */
export function normalizeReceipt(raw, ctx = {}) {
  const source = isPlainObject(raw) ? raw : {};
  const rawId = source.receiptId ?? ctx.receiptId ?? null;
  const receiptId = typeof rawId === "string" && rawId.trim() && rawId.length <= 200 ? rawId.trim() : null;
  const stage = typeof source.stage === "string" && source.stage ? source.stage : (ctx.stage || "unit");
  const path = normalizePath(source.path) || normalizePath(ctx.path) || stageToPath(stage);
  const usage = isPlainObject(source.buckets) ? source.buckets
    : (isPlainObject(source.raw) ? source.raw
      : (isPlainObject(source.usage) ? source.usage : source));
  const buckets = {};
  let complete = true;
  for (const key of BUCKET_KEYS) {
    let value;
    for (const alias of BUCKET_ALIASES[key]) {
      if (hasOwn(usage, alias)) {
        value = usage[alias];
        break;
      }
    }
    if (isNonNegativeInteger(value)) buckets[key] = value;
    else complete = false;
  }
  // W70-3 D1b：canonical 收据（extractUsageReceipt）对真正未知的 usage 用 known:false + 全零占位四桶
  // 表达“未知”，四桶齐全并不代表可确定归并；必须尊重显式 known:false，否则未知会被洗成 known 0。
  const explicitUnknown = source.known === false;
  const known = complete && !explicitUnknown;
  const grossTokens = known ? BUCKET_KEYS.reduce((sum, key) => sum + buckets[key], 0) : null;
  return {
    ok: Boolean(receiptId),
    error: receiptId ? null : "receipt_id_required",
    receipt: {
      receiptId,
      campaignId: source.campaignId ?? ctx.campaignId ?? null,
      nodeId: source.nodeId ?? ctx.nodeId ?? null,
      attemptId: source.attemptId ?? ctx.attemptId ?? null,
      stage,
      path,
      known,
      buckets: known ? buckets : null,
      rawBuckets: known ? buckets : BUCKET_KEYS.reduce((acc, key) => {
        for (const alias of BUCKET_ALIASES[key]) {
          if (hasOwn(usage, alias) && isNonNegativeInteger(usage[alias])) {
            acc[key] = usage[alias];
            break;
          }
        }
        return acc;
      }, {}),
      grossTokens,
      source: source.source ?? ctx.source ?? "runner",
      reason: known ? null : (complete && explicitUnknown
        ? (typeof source.reason === "string" && source.reason ? source.reason : "usage_unknown")
        : "missing_bucket"),
      recordedAt: source.recordedAt ?? ctx.recordedAt ?? null,
    },
  };
}

// ---------------------------------------------------------------------------
// 3. 收据投影（按 receiptId 幂等；可由账本 usage.receipt 重放）
// ---------------------------------------------------------------------------

export function createReceiptProjection() {
  const proj = {
    version: 1,
    byId: {},
    totals: { calls: 0, known: 0, unknown: 0, grossTokens: 0, buckets: { uncachedInput: 0, cacheRead: 0, cacheWrite: 0, output: 0 } },
    paths: {},
    expectations: {},
    unidentified: 0,
    coverage: { reliable: false, status: "unknown", paths: {} },
    updatedAt: null,
  };
  for (const path of USAGE_PATHS) {
    proj.paths[path] = { path, receipts: 0, known: 0, unknown: 0, grossTokens: 0 };
  }
  return proj;
}

function ensureProjection(proj) {
  if (!isPlainObject(proj)) proj = createReceiptProjection();
  if (!isPlainObject(proj.byId)) proj.byId = {};
  if (!isPlainObject(proj.paths)) proj.paths = {};
  for (const path of USAGE_PATHS) {
    if (!isPlainObject(proj.paths[path])) proj.paths[path] = { path, receipts: 0, known: 0, unknown: 0, grossTokens: 0 };
  }
  if (!isPlainObject(proj.expectations)) proj.expectations = {};
  if (!isPlainObject(proj.totals)) proj.totals = { calls: 0, known: 0, unknown: 0, grossTokens: 0, buckets: { uncachedInput: 0, cacheRead: 0, cacheWrite: 0, output: 0 } };
  if (!isPlainObject(proj.totals.buckets)) proj.totals.buckets = { uncachedInput: 0, cacheRead: 0, cacheWrite: 0, output: 0 };
  if (!Number.isInteger(proj.unidentified)) proj.unidentified = 0;
  return proj;
}

/** 重新计算逐路径 coverage 与总体 reliability（纯派生，可随时调用）。 */
export function refreshReceiptCoverage(proj) {
  const p = ensureProjection(proj);
  const perPath = {};
  let anyExpected = false;
  let anyUnreliableWithActivity = false;
  let missingTotal = 0;
  let pendingTotal = 0;
  for (const path of USAGE_PATHS) {
    const expList = Object.values(p.expectations).filter((item) => item && item.path === path);
    const expTotal = expList.length;
    const expSettled = expList.filter((item) => item.settledBy).length;
    const expMissing = expList.filter((item) => item.missing === true).length;
    const expPending = expTotal - expSettled - expMissing;
    const counts = p.paths[path] || { receipts: 0, known: 0, unknown: 0, grossTokens: 0 };
    if (expTotal > 0) anyExpected = true;
    missingTotal += expMissing;
    pendingTotal += expPending;
    let status;
    if (counts.unknown > 0) status = counts.known > 0 ? "lower_bound_only" : "unknown";
    else if (expMissing > 0) status = counts.known > 0 ? "lower_bound_only" : "unknown";
    else if (counts.known > 0 && expTotal > 0) status = "reliable";
    else if (counts.known > 0) status = "lower_bound_only";
    else status = "unknown";
    const hasActivity = expTotal > 0 || counts.receipts > 0;
    if (hasActivity && status !== "reliable") anyUnreliableWithActivity = true;
    perPath[path] = {
      status,
      receipts: counts.receipts,
      known: counts.known,
      unknown: counts.unknown,
      grossTokens: counts.grossTokens,
      expected: expTotal,
      settled: expSettled,
      missing: expMissing,
      pending: expPending,
    };
  }
  // markUnidentifiedReceipt 同时计入 totals.unknown/paths.unknown；unidentified 只是细分计数，不能重复相加。
  const unknownReceipts = p.totals.unknown;
  const reliable = anyExpected && !anyUnreliableWithActivity && unknownReceipts === 0 && missingTotal === 0 && p.unidentified === 0;
  p.coverage = {
    reliable,
    status: reliable ? "reliable" : (p.totals.known > 0 ? "lower_bound_only" : "unknown"),
    paths: perPath,
    unknownReceipts,
    missingExpectations: missingTotal,
    pendingExpectations: pendingTotal,
  };
  return p;
}

/** 登记一次“即将发生的模型调用”预期（key 由引擎生成，稳定且唯一）。 */
export function expectReceipt(proj, { key, path, nodeId = null, attemptId = null, stage = null, expectedAt = null } = {}) {
  const p = ensureProjection(proj);
  if (!key) return p;
  if (p.expectations[key]) return refreshReceiptCoverage(p);
  p.expectations[key] = {
    key,
    path: normalizePath(path) || "unit",
    nodeId: nodeId ?? null,
    attemptId: attemptId ?? null,
    stage: stage || null,
    expectedAt: expectedAt ?? null,
    settledBy: null,
    missing: false,
  };
  return refreshReceiptCoverage(p);
}

/** 派发结束仍没有收据 → 该预期记 missing（coverage 降为 lower_bound_only/unknown，不把缺数当 0）。 */
export function closeExpectation(proj, key) {
  const p = ensureProjection(proj);
  const item = p.expectations[key];
  if (item && !item.settledBy && item.missing !== true) {
    item.missing = true;
  }
  return refreshReceiptCoverage(p);
}

/** 收到一张未带稳定 receiptId 的用量：不能幂等入账，只能计 unknown 并破坏 overall reliability。 */
export function markUnidentifiedReceipt(proj, path = null) {
  const p = ensureProjection(proj);
  p.unidentified += 1;
  p.totals.unknown += 1;
  const target = normalizePath(path) || "unit";
  const counts = p.paths[target];
  if (counts) {
    counts.receipts += 1;
    counts.unknown += 1;
  }
  return refreshReceiptCoverage(p);
}

/**
 * 幂等归并一张已归一收据。重复 receiptId 直接返回 duplicate=true（不改计数）。
 * 只按投影里持久化的 byId 判断重复（不依赖引擎内存 Set）。
 */
export function applyReceipt(proj, receipt) {
  const p = ensureProjection(proj);
  if (!receipt || !receipt.receiptId) {
    return { duplicate: false, applied: false, projection: p };
  }
  if (hasOwn(p.byId, receipt.receiptId)) {
    return { duplicate: true, applied: false, projection: p };
  }
  const path = normalizePath(receipt.path) || "unit";
  const known = receipt.known === true && isNonNegativeInteger(receipt.grossTokens);
  const grossTokens = known ? receipt.grossTokens : null;
  p.byId[receipt.receiptId] = {
    receiptId: receipt.receiptId,
    path,
    stage: receipt.stage || null,
    nodeId: receipt.nodeId ?? null,
    attemptId: receipt.attemptId ?? null,
    known,
    grossTokens,
    buckets: known ? cloneJson(receipt.buckets) : null,
    source: receipt.source || null,
    recordedAt: receipt.recordedAt || null,
  };
  p.totals.calls += 1;
  const counts = p.paths[path];
  counts.receipts += 1;
  if (known) {
    p.totals.known += 1;
    p.totals.grossTokens += grossTokens;
    counts.known += 1;
    counts.grossTokens += grossTokens;
    for (const key of BUCKET_KEYS) p.totals.buckets[key] += receipt.buckets[key] || 0;
  } else {
    p.totals.unknown += 1;
    counts.unknown += 1;
  }
  // 结算期望：同路径、优先匹配同 nodeId/attemptId 的未结算期望，否则第一条未结算。
  const candidates = Object.values(p.expectations)
    .filter((item) => item && item.path === path && !item.settledBy)
    .sort((a, b) => {
      const am = (a.nodeId ?? null) === (receipt.nodeId ?? null) && (a.attemptId ?? null) === (receipt.attemptId ?? null) ? 0 : 1;
      const bm = (b.nodeId ?? null) === (receipt.nodeId ?? null) && (b.attemptId ?? null) === (receipt.attemptId ?? null) ? 0 : 1;
      return am - bm;
    });
  if (candidates.length) {
    // 迟到收据同样结算原预期（含已判 missing 的）：有收据就不是缺数，coverage 随之恢复。
    candidates[0].settledBy = receipt.receiptId;
    candidates[0].missing = false;
  }
  p.updatedAt = receipt.recordedAt || p.updatedAt;
  return { duplicate: false, applied: true, projection: refreshReceiptCoverage(p) };
}

/**
 * 账本重放：只认 usage.receipt 条目，按 seq 升序幂等归并；raw 收据字段在 payload.receipt 里。
 * @param {object} proj 现有投影（或 null）
 * @param {Array} ledgerEntries 账本条目（全量或该 campaign 的）
 * @param {object} opts {campaignId}
 */
export function replayReceipts(proj, ledgerEntries, { campaignId = null } = {}) {
  const p = ensureProjection(proj ? cloneJson(proj) : createReceiptProjection());
  const list = Array.isArray(ledgerEntries) ? ledgerEntries.slice().sort((a, b) => (a?.seq || 0) - (b?.seq || 0)) : [];
  let applied = 0;
  let duplicates = 0;
  for (const entry of list) {
    if (!entry || entry.kind !== "usage.receipt") continue;
    if (campaignId && entry.campaignId && entry.campaignId !== campaignId) continue;
    const payload = entry.payload && typeof entry.payload === "object" ? entry.payload : null;
    const rec = payload?.receipt;
    if (!rec || typeof rec !== "object" || !rec.receiptId) continue;
    if (campaignId && rec.campaignId && rec.campaignId !== campaignId) continue;
    const normalized = normalizeReceipt(rec, { campaignId: rec.campaignId || entry.campaignId || campaignId });
    if (!normalized.ok) continue;
    const result = applyReceipt(p, normalized.receipt);
    if (result.applied) applied += 1;
    else if (result.duplicate) duplicates += 1;
  }
  refreshReceiptCoverage(p);
  return { projection: p, applied, duplicates };
}

// ---------------------------------------------------------------------------
// 4. active 墙钟单相位
// ---------------------------------------------------------------------------

/** 初始化/补齐预算时钟字段（旧预算对象缺字段时安全补 0，不重算上限）。 */
export function ensureBudgetClock(budget) {
  if (!isPlainObject(budget)) return budget;
  if (!Number.isFinite(budget.activeMs) || budget.activeMs < 0) budget.activeMs = 0;
  if (!Number.isFinite(budget.unobservedGapMs) || budget.unobservedGapMs < 0) budget.unobservedGapMs = 0;
  if (!Number.isFinite(budget.activeSince)) budget.activeSince = null;
  if (!Number.isFinite(budget.lastObservedAt)) budget.lastObservedAt = null;
  if (!isPlainObject(budget.warnings)) budget.warnings = { tokens: null, wall: null };
  if (budget.trippedAt === undefined) budget.trippedAt = null;
  if (!Number.isInteger(budget.adjustRevision) || budget.adjustRevision < 0) budget.adjustRevision = 0;
  normalizeLegacyBudgetState(budget);
  return budget;
}

/**
 * W87：旧 W70-3 把 token-only 触顶也写进 trippedAt/trigger。读到这种旧快照时，
 * 只把「触顶」迁成 token 软超限信号；绝不自动改 campaign.status/blocked（历史 blocked 单仍等项目负责人显式恢复）。
 * dimensions 缺失的旧 latch 保守视为墙钟硬 latch（不擅自解封）。
 */
export function normalizeLegacyBudgetState(budget) {
  if (!isPlainObject(budget) || !budget.trippedAt) return budget;
  const dims = Array.isArray(budget.trigger?.dims) ? budget.trigger.dims : null;
  if (!dims || dims.length === 0 || dims.includes("wall")) return budget;
  if (!budget.softExceededAt) {
    budget.softExceededAt = budget.trippedAt;
    budget.softReason = budget.trippedReason || "legacy_token_latch";
    const t = budget.trigger?.tokens;
    if (t && typeof t === "object") {
      budget.softTrigger = {
        tokens: {
          spentAtTrip: t.spentAtTrip ?? t.spent ?? null,
          limit: t.limit ?? null,
          overLimit: t.overLimit === true,
        },
      };
      budget.softOverrunTokens = Math.max(0, (t.spentAtTrip ?? t.spent ?? 0) - (t.limit ?? 0));
    } else {
      budget.softOverrunTokens = Math.max(0, budget.overrunAtTrip?.tokens || 0);
    }
    budget.softRevision = budget.trippedRevision ?? budget.adjustRevision ?? 0;
  }
  budget.trippedAt = null;
  budget.trippedReason = null;
  budget.trigger = null;
  budget.inFlightAtTrip = null;
  budget.overrunAtTrip = null;
  return budget;
}

/** 当前 active 墙钟（毫秒）：已结算 activeMs + 活跃段已流逝（只读派生，不改状态）。 */
export function activeWallMs(budget, nowMs) {
  if (!isPlainObject(budget)) return 0;
  const settled = Number.isFinite(budget.activeMs) && budget.activeMs > 0 ? budget.activeMs : 0;
  if (!Number.isFinite(budget.activeSince)) return settled;
  const now = Number.isFinite(nowMs) ? nowMs : budget.activeSince;
  return settled + Math.max(0, now - budget.activeSince);
}

/** 进入 active 相位（planned/running）：从 startAtMs 起算（startCampaign 在 planner 前取的时钟）。 */
export function enterActivePhase(budget, startAtMs, nowMs) {
  if (!isPlainObject(budget)) return budget;
  ensureBudgetClock(budget);
  if (Number.isFinite(budget.activeSince)) {
    budget.lastObservedAt = Number.isFinite(nowMs) ? nowMs : budget.lastObservedAt;
    return budget;
  }
  budget.activeSince = Number.isFinite(startAtMs) ? startAtMs : (Number.isFinite(nowMs) ? nowMs : null);
  budget.lastObservedAt = Number.isFinite(nowMs) ? nowMs : budget.activeSince;
  return budget;
}

/** 离开 active 相位（paused/blocked/awaiting-human/delivered/终态）：在 nowMs 原子结算。 */
export function leaveActivePhase(budget, nowMs) {
  if (!isPlainObject(budget)) return budget;
  ensureBudgetClock(budget);
  if (!Number.isFinite(budget.activeSince)) return budget;
  const now = Number.isFinite(nowMs) ? nowMs : budget.activeSince;
  if (now > budget.activeSince) budget.activeMs += now - budget.activeSince;
  budget.activeSince = null;
  budget.lastObservedAt = now;
  return budget;
}

/** tick 观测：active 时只更新 lastObservedAt（真实观测心跳），不累加 activeMs。 */
export function observeTick(budget, nowMs) {
  if (!isPlainObject(budget)) return budget;
  ensureBudgetClock(budget);
  if (Number.isFinite(budget.activeSince) && Number.isFinite(nowMs)) {
    budget.lastObservedAt = nowMs;
  }
  return budget;
}

/**
 * 重启恢复：把活跃段只结算到最后持久 lastObservedAt；之后到 now 的停机/崩溃空窗记 unobservedGapMs，
 * 不计入 active；随后从 now 重新开始一个活跃段。
 */
export function restartSettle(budget, nowMs) {
  if (!isPlainObject(budget)) return budget;
  ensureBudgetClock(budget);
  if (!Number.isFinite(budget.activeSince)) return budget;
  const last = Number.isFinite(budget.lastObservedAt) ? budget.lastObservedAt : budget.activeSince;
  const now = Number.isFinite(nowMs) ? nowMs : last;
  const observedEnd = Math.max(budget.activeSince, Math.min(last, now));
  if (observedEnd > budget.activeSince) budget.activeMs += observedEnd - budget.activeSince;
  if (now > observedEnd) budget.unobservedGapMs += now - observedEnd;
  budget.activeSince = now;
  budget.lastObservedAt = now;
  return budget;
}

// ---------------------------------------------------------------------------
// 5. 评估 / warning / latch 状态
// ---------------------------------------------------------------------------

function receiptTotals(campaign) {
  const r = isPlainObject(campaign?.receipts) ? campaign.receipts : null;
  return {
    calls: r?.totals?.calls || 0,
    known: r?.totals?.known || 0,
    unknown: r?.totals?.unknown || 0,
    grossTokens: r?.totals?.grossTokens || 0,
    buckets: r?.totals?.buckets || { uncachedInput: 0, cacheRead: 0, cacheWrite: 0, output: 0 },
    reliable: r?.coverage?.reliable === true,
    unidentified: r?.unidentified || 0,
  };
}

export function budgetEnabled(campaign) {
  const b = campaign?.budget;
  // W87：墙钟硬上限始终是骨架；token 软上限可被项目负责人取消（maxTotalTokens:null），不能因此把墙钟一起关掉。
  return isPlainObject(b) && isPositiveInteger(b.maxWallMs)
    && (b.maxTotalTokens === null || b.maxTotalTokens === undefined || isPositiveInteger(b.maxTotalTokens));
}

/**
 * 只读评估当前状态（不改 campaign）。
 * tokens 是软信号（仅 coverage reliable 时）；dims 仍列出越线维度；exhausted 只由 wall 或已有硬 latch 决定。
 */
export function evaluateBudget(campaign, nowMs) {
  const budget = campaign?.budget;
  if (!budgetEnabled(campaign)) return { enabled: false, exhausted: false, dims: [], spent: null, limits: null };
  const totals = receiptTotals(campaign);
  const wallMs = activeWallMs(budget, nowMs);
  const dims = [];
  // W87：token 达/超软上限只是软信号；80% 与 100% 都按实时累计四桶毛耗（含 cacheRead）计算。
  const tokenLimit = isPositiveInteger(budget.maxTotalTokens) ? budget.maxTotalTokens : null;
  if (tokenLimit !== null && totals.reliable && totals.grossTokens >= tokenLimit) dims.push("tokens");
  if (wallMs >= budget.maxWallMs) dims.push("wall");
  const hardDims = dims.filter((d) => d === "wall");
  return {
    enabled: true,
    exhausted: hardDims.length > 0 || Boolean(budget.trippedAt),
    dims,
    softExceeded: dims.includes("tokens"),
    hardExhausted: hardDims.length > 0,
    spent: { tokens: totals.grossTokens, activeWallMs: wallMs, unknownReceipts: totals.unknown, receiptsKnown: totals.known, calls: totals.calls },
    limits: { maxTotalTokens: budget.maxTotalTokens, maxWallMs: budget.maxWallMs },
    coverageReliable: totals.reliable,
    trippedAt: budget.trippedAt || null,
  };
}

function warningCrossed(spent, limit) {
  return limit > 0 && spent > 0 && spent * WARNING_DEN >= limit * WARNING_NUM;
}

/**
 * 观测用量/active 墙后的统一评估：置 warning（每冻结上限首次越 80% 一次）、token 软超限信号（每基线一次）
 * 与墙钟硬 latch（trippedAt）。只改 campaign.budget；返回应追加账本的事件列表。不直接 block。
 */
export function observeBudgetState(campaign, nowMs, { reason = "usage", inFlight = 0, iso = null } = {}) {
  const events = [];
  if (!budgetEnabled(campaign)) return { events, tripped: false, newlyTripped: false, softExceeded: false, newlySoftExceeded: false, warning: false };
  const budget = ensureBudgetClock(campaign.budget);
  const totals = receiptTotals(campaign);
  const wallMs = activeWallMs(budget, nowMs);
  const at = iso || (Number.isFinite(nowMs) ? new Date(nowMs).toISOString() : new Date().toISOString());
  const tokenLimit = isPositiveInteger(budget.maxTotalTokens) ? budget.maxTotalTokens : null;
  if (!isPlainObject(budget.warnings)) budget.warnings = { tokens: null, wall: null };
  // 80% warning：每个冻结上限每个维度只写一次；调整上限后由 adjustBudget 复位该维度。
  if (tokenLimit !== null && totals.reliable && !budget.warnings.tokens && warningCrossed(totals.grossTokens, tokenLimit)) {
    const info = { dimension: "tokens", at, spent: totals.grossTokens, limit: tokenLimit, percent: Math.floor((totals.grossTokens / tokenLimit) * 100), threshold: "80%" };
    budget.warnings.tokens = info;
    events.push({ kind: "campaign.budget.warning", payload: info });
  }
  if (!budget.warnings.wall && warningCrossed(wallMs, budget.maxWallMs)) {
    const info = { dimension: "wall", at, spentMs: wallMs, limitMs: budget.maxWallMs, percent: Math.floor((wallMs / budget.maxWallMs) * 100), threshold: "80%" };
    budget.warnings.wall = info;
    events.push({ kind: "campaign.budget.warning", payload: info });
  }
  // W87 token 软超限：不置 trippedAt、不参与 drain/block/P0；每个冻结 token 上限基线只写一次 soft_exceeded。
  let newlySoftExceeded = false;
  if (tokenLimit !== null && totals.reliable && totals.grossTokens >= tokenLimit && !budget.softExceededAt) {
    newlySoftExceeded = true;
    budget.softExceededAt = at;
    budget.softReason = reason;
    budget.softTrigger = { tokens: { spentAtTrip: totals.grossTokens, limit: tokenLimit, overLimit: totals.grossTokens > tokenLimit } };
    budget.softOverrunTokens = Math.max(0, totals.grossTokens - tokenLimit);
    budget.softRevision = budget.adjustRevision || 0;
    events.push({
      kind: "campaign.budget.soft_exceeded",
      payload: {
        at,
        reason,
        dimension: "tokens",
        spentAtTrip: {
          tokens: totals.grossTokens,
          unknownReceipts: totals.unknown,
          activeWallMs: wallMs,
          buckets: totals.buckets,
        },
        limit: tokenLimit,
        overrunTokens: budget.softOverrunTokens,
        revision: budget.softRevision,
        limits: { maxTotalTokens: tokenLimit, maxWallMs: budget.maxWallMs },
        coverage: { reliable: totals.reliable, status: campaign.receipts?.coverage?.status || "unknown" },
      },
    });
  }
  // W87 墙钟硬 latch：只有 wall 参与。token 不再进入 trippedAt/trigger。
  let newlyTripped = false;
  if (!budget.trippedAt && wallMs >= budget.maxWallMs) {
    newlyTripped = true;
    budget.trippedAt = at;
    budget.trippedReason = reason;
    budget.trigger = {
      dims: ["wall"],
      wall: { spentMs: wallMs, limitMs: budget.maxWallMs, overLimit: wallMs > budget.maxWallMs },
      spentAtTrip: { tokens: totals.grossTokens, unknownReceipts: totals.unknown, activeWallMs: wallMs },
    };
    budget.inFlightAtTrip = Number.isInteger(inFlight) ? inFlight : 0;
    budget.overrunAtTrip = { tokens: 0, wallMs: Math.max(0, wallMs - budget.maxWallMs) };
    budget.trippedRevision = budget.adjustRevision || 0;
    events.push({
      kind: "campaign.budget.exceeded",
      payload: {
        at,
        reason,
        dims: ["wall"],
        trigger: budget.trigger,
        inFlight: budget.inFlightAtTrip,
        overrun: budget.overrunAtTrip,
        spentAtTrip: { tokens: totals.grossTokens, unknownReceipts: totals.unknown, activeWallMs: wallMs },
        limits: { maxTotalTokens: tokenLimit, maxWallMs: budget.maxWallMs },
        coverage: { reliable: totals.reliable, status: campaign.receipts?.coverage?.status || "unknown" },
      },
    });
  }
  return {
    events,
    tripped: Boolean(budget.trippedAt),
    newlyTripped,
    softExceeded: Boolean(budget.softExceededAt),
    newlySoftExceeded,
    warning: events.some((e) => e.kind === "campaign.budget.warning"),
  };
}

/** 人类调整后的上限复位 warning 基线：上限变了，新上限的 80% 需要重新观测一次。 */
export function resetWarningForDimension(budget, dimension) {
  if (!isPlainObject(budget)) return;
  if (!isPlainObject(budget.warnings)) budget.warnings = { tokens: null, wall: null };
  if (dimension === "tokens" || dimension === "wall") budget.warnings[dimension] = null;
}

// ---------------------------------------------------------------------------
// 6. 投影（只读摘要）/ 停批文案
// ---------------------------------------------------------------------------

export function budgetSummary(campaign, nowMs) {
  if (!budgetEnabled(campaign)) {
    return {
      enabled: false,
      status: "not_enabled",
      hardLimitEnforced: { tokens: false, wall: false },
      coverage: { reliable: false, status: "unknown", paths: {} },
    };
  }
  const b = campaign.budget;
  const totals = receiptTotals(campaign);
  const wallMs = activeWallMs(b, nowMs);
  const triggerDimsRaw = Array.isArray(b.trigger?.dims) ? b.trigger.dims : null;
  // 只有墙钟触发（或旧 latch 没有维度信息、保守按硬墙处理）才算硬 latch；旧 token-only latch 仅作软信号。
  const tripped = Boolean(b.trippedAt) && (!triggerDimsRaw || triggerDimsRaw.length === 0 || triggerDimsRaw.includes("wall"));
  const legacyLatch = Boolean(b.trippedAt) && !tripped;
  const blockedByBudget = campaign.status === "blocked" && campaign.blocked?.code === "budget_exceeded";
  const tokenLimit = isPositiveInteger(b.maxTotalTokens) ? b.maxTotalTokens : null;
  const liveSoftOver = tokenLimit !== null && totals.reliable && totals.grossTokens >= tokenLimit;
  const softAt = b.softExceededAt || (legacyLatch ? b.trippedAt : null);
  const softPresent = tokenLimit !== null && (liveSoftOver || Boolean(softAt));
  const legacyBlocked = !tripped && blockedByBudget;
  const dims = [];
  if (liveSoftOver) dims.push("tokens");
  if (wallMs >= b.maxWallMs) dims.push("wall");
  const coverage = campaign.receipts?.coverage || { reliable: false, status: "unknown", paths: {} };
  const warning = Boolean(b.warnings?.tokens || b.warnings?.wall);
  const limits = { maxTotalTokens: tokenLimit, maxWallMs: b.maxWallMs };
  let status = "ok";
  if (tripped) status = blockedByBudget ? "exceeded_blocked" : "exceeded_latched";
  else if (legacyBlocked) status = "legacy_blocked";
  else if (softPresent) status = "soft_exceeded";
  else if (warning) status = "warning";
  let hardTrip = null;
  if (tripped) {
    const t = isPlainObject(b.trigger) ? b.trigger : {};
    const wallDetail = isPlainObject(t.wall) ? t.wall : {};
    const snap = isPlainObject(t.spentAtTrip) ? t.spentAtTrip : {};
    const oldToken = isPlainObject(t.tokens) ? t.tokens : {};
    hardTrip = {
      at: b.trippedAt,
      reason: b.trippedReason || null,
      dims: triggerDimsRaw && triggerDimsRaw.length ? triggerDimsRaw : ["wall"],
      spentAtTrip: {
        tokens: snap.tokens ?? oldToken.spentAtTrip ?? oldToken.spent ?? null,
        unknownReceipts: snap.unknownReceipts ?? null,
        activeWallMs: snap.activeWallMs ?? wallDetail.spentMs ?? null,
      },
      limitsAtTrip: { maxTotalTokens: b.maxTotalTokens ?? null, maxWallMs: b.maxWallMs },
      inFlightAtTrip: b.inFlightAtTrip ?? null,
      overrunAtTrip: b.overrunAtTrip || { tokens: 0, wallMs: 0 },
    };
  }
  let softExceeded = null;
  if (softPresent) {
    const st = isPlainObject(b.softTrigger?.tokens) ? b.softTrigger.tokens : {};
    softExceeded = {
      at: softAt || null,
      reason: b.softReason || (legacyLatch ? b.trippedReason : null) || null,
      limit: st.limit ?? tokenLimit,
      spentAtTrip: st.spentAtTrip !== undefined && st.spentAtTrip !== null ? {
        tokens: st.spentAtTrip,
        unknownReceipts: null,
        activeWallMs: null,
      } : null,
      overrunTokens: b.softOverrunTokens ?? (legacyLatch ? b.overrunAtTrip?.tokens : null) ?? null,
      revision: b.softRevision ?? b.adjustRevision ?? 0,
      liveSpentTokens: totals.grossTokens,
      liveOverrunTokens: Math.max(0, totals.grossTokens - tokenLimit),
      legacy: legacyLatch,
    };
  }
  const tiers = suggestionTiers(limits);
  if (tokenLimit === null) tiers.tokens = [];
  return {
    enabled: true,
    status,
    source: b.source || null,
    formulaVersion: b.formulaVersion || null,
    defaultsVersion: b.defaultsVersion || null,
    frozenAt: b.frozenAt || null,
    budgetN: b.budgetN ?? null,
    unitsAtFreeze: b.unitsAtFreeze ?? null,
    teamMembersAtFreeze: b.teamMembersAtFreeze ?? null,
    limits,
    spent: {
      tokens: totals.grossTokens,
      knownTokens: totals.grossTokens,
      buckets: totals.buckets,
      calls: totals.calls,
      knownReceipts: totals.known,
      unknownReceipts: totals.unknown,
      activeWallMs: wallMs,
      activeMs: Number.isFinite(b.activeMs) ? b.activeMs : 0,
      unobservedGapMs: Number.isFinite(b.unobservedGapMs) ? b.unobservedGapMs : 0,
    },
    triggerDims: tripped ? (triggerDimsRaw || ["wall"]) : (softPresent ? ["tokens"] : dims),
    trippedAt: b.trippedAt || null,
    trippedReason: b.trippedReason || null,
    // W87：不再投影裸 trigger.spent 快照；实时累计在 spent，硬触顶时点快照只在 hardTrip.spentAtTrip。
    hardTrip,
    softExceeded,
    tokenBudget: {
      soft: true,
      enabled: tokenLimit !== null,
      limit: tokenLimit,
      spentTokens: totals.grossTokens,
      basis: "gross_tokens_incl_cache_read",
      formula: "uncachedInput+cacheRead+cacheWrite+output",
      reliable: totals.reliable,
      exceeded: liveSoftOver,
      exceededAt: softAt || null,
      overrunTokens: tokenLimit !== null ? Math.max(0, totals.grossTokens - tokenLimit) : 0,
    },
    inFlightAtTrip: b.inFlightAtTrip ?? null,
    overrunAtTrip: b.overrunAtTrip || null,
    warnings: { tokens: b.warnings?.tokens || null, wall: b.warnings?.wall || null },
    warning80: warning,
    coverage: {
      reliable: coverage.reliable === true,
      status: coverage.reliable === true ? "reliable" : (totals.known > 0 ? "lower_bound_only" : "unknown"),
      unknownReceipts: coverage.unknownReceipts ?? totals.unknown,
      missingExpectations: coverage.missingExpectations ?? 0,
      pendingExpectations: coverage.pendingExpectations ?? 0,
      paths: cloneJson(coverage.paths || {}),
    },
    hardLimitEnforced: { tokens: false, wall: true },
    suggestions: tripped || softPresent ? tiers : null,
    adjustRevision: Number.isInteger(b.adjustRevision) ? b.adjustRevision : 0,
  };
}

/**
 * W87 墙钟硬触发 P0 文案：只描述 maxWallMs 硬墙（token 软超限永不进入这里）。
 * 明确区分实时累计毛耗与触顶时点快照，避免旧 trigger.spent 与 spent 并存的无标签歧义。
 */
export function budgetTripReport(campaign, nowMs) {
  if (!budgetEnabled(campaign)) return "";
  const b = campaign.budget;
  const totals = receiptTotals(campaign);
  const wallMs = activeWallMs(b, nowMs);
  const current = budgetSummary(campaign, nowMs);
  if (!b.trippedAt) {
    if (!(current.status === "soft_exceeded" || current.softExceeded)) return "";
    const soft = current.softExceeded || {};
    const tokenLimitNow = current.limits?.maxTotalTokens ?? null;
    return [
      "【软超预算·继续中｜不阻断】token 软预算超限只提醒本项目负责人；不阻断派发/claim、不置 blocked/paused、不产生 awaiting_human/P0、不等待用户。maxWallMs 硬墙仍有效。",
      `实时累计毛耗：tokens=${totals.grossTokens}（四桶合计 uncachedInput+cacheRead+cacheWrite+output，含 cacheRead；known 收据 ${totals.known} 笔；unknown ${totals.unknown} 笔，lower bound）；active 墙钟=${wallMs}ms`,
      `token 软上限=${tokenLimitNow === null ? "已取消" : tokenLimitNow}（软信号，不参与停批）；超限时点快照（非当前累计）tokens=${soft.spentAtTrip?.tokens ?? "未记录"}；当前超出=${Math.max(0, totals.grossTokens - (tokenLimitNow ?? totals.grossTokens))}`,
      "本项目负责人自决入口：cluster_budget action=set 提高 / clear 取消 token 软预算 / cancel 停止；无需人类点击或签字。",
    ].join("\n");
  }
  const dims = b.trigger?.dims || [];
  const dimText = dims.length ? dims.join("+") : "(latch)";
  const snap = b.trigger?.spentAtTrip || {};
  const tokenLimit = isPositiveInteger(b.maxTotalTokens) ? b.maxTotalTokens : null;
  const lines = [];
  lines.push("【停批·budget_exceeded｜墙钟硬上限】maxWallMs 硬墙已触发，已停止新派发并等待人类决定（不自动续墙、不重试失败节点）。token 软超限单独提醒、不阻断。");
  lines.push(`触发维度：${dimText}｜实时累计毛耗：tokens=${totals.grossTokens}（四桶合计 uncachedInput+cacheRead+cacheWrite+output，含 cacheRead；known 收据 ${totals.known} 笔；unknown ${totals.unknown} 笔，lower bound）`
    + `；active 墙钟=${wallMs}ms（上限 ${b.maxWallMs}ms，已结算 activeMs=${b.activeMs || 0}ms，未观测空窗 ${b.unobservedGapMs || 0}ms）`);
  lines.push(`上限：token 软上限=${tokenLimit === null ? "已取消（仅墙钟）" : tokenLimit}（软信号，不参与停批）；maxWallMs=${b.maxWallMs}ms（硬上限）；收据覆盖：${campaign.receipts?.coverage?.status || "unknown"}`
    + `（reliable=${totals.reliable === true}）；触顶时在飞 ${b.inFlightAtTrip ?? 0} 个，硬墙超支 wallMs=${b.overrunAtTrip?.wallMs ?? 0}`);
  lines.push(`触顶时点快照（非当前累计）：tokens=${snap.tokens ?? "未记录"}（unknown 收据 ${snap.unknownReceipts ?? "未记录"} 笔；active 墙钟=${snap.activeWallMs ?? "未记录"}ms）；`
    + `token 软超限时点快照另见 softExceeded.spentAtTrip`);
  const tiers = suggestionTiers({ maxTotalTokens: tokenLimit, maxWallMs: b.maxWallMs });
  if (tokenLimit === null) tiers.tokens = [];
  lines.push(`建议档位（仅建议）：token 软预算可由本项目负责人用 cluster_budget set/clear 自决，无需人类点击；`
    + `wall 硬上限须人类在面板提交绝对新上限：${tiers.wall.map((t) => `${t.label}→${t.maxWallMs}`).join(" / ")}`
    + (tiers.tokens.length ? `；token ${tiers.tokens.map((t) => `${t.label}→${t.maxTotalTokens}`).join(" / ")}` : ""));
  return lines.join("\n");
}

// ---------------------------------------------------------------------------
// 7. 预算调整（绝对新上限/取消 token 软预算 + 必填 reason；人类面板或本项目负责人工具）
// ---------------------------------------------------------------------------

const ADJUST_ALLOWED_KEYS = Object.freeze(["id", "campaignId", "maxTotalTokens", "maxWallMs", "reason", "confirmLower"]);

/**
 * 校验调整请求（纯函数；不验证 actor 身份，身份由引擎/路由负责）。
 * W87：token 上限是软预算，降低到已耗以下不再拒绝/不需 confirmLower；仅墙钟硬上限保留 stillWall/confirmLower。
 * maxTotalTokens:null 表示取消 token 软预算（仅保留墙钟硬上限）。
 * @returns {{ok:boolean, code?:string, status?:number, error?:string, next?:object, lowered:boolean, raised:boolean, cleared:boolean}}
 */
export function planBudgetAdjustment(campaign, input, nowMs) {
  if (!campaign || typeof campaign !== "object") {
    return { ok: false, code: "campaign_not_found", status: 404, error: "campaign not found" };
  }
  if (!budgetEnabled(campaign)) {
    return { ok: false, code: BUDGET_ERROR_CODES.NOT_ENABLED, status: 422, error: "该 campaign 无预算上限（旧快照不追溯启用预算）" };
  }
  const status = campaign.status;
  if (campaign.archived === true || campaign.archivedAt || status === "archived") {
    return { ok: false, code: "campaign_archived", status: 409, error: "campaign 已归档：请先解档再调整预算（不口语续额/不追溯）" };
  }
  if (["completed", "cancelled", "delivered", "accepted", "rejected", "failed"].includes(status)) {
    return { ok: false, code: BUDGET_ERROR_CODES.TERMINAL, status: 409, error: `campaign 已处于终态或交付冻结态（${status}），不能调整预算` };
  }
  if (!isPlainObject(input)) {
    return { ok: false, code: BUDGET_ERROR_CODES.INVALID, status: 422, error: "请求体必须是对象" };
  }
  for (const key of Object.keys(input)) {
    if (!ADJUST_ALLOWED_KEYS.includes(key)) {
      return { ok: false, code: BUDGET_ERROR_CODES.INVALID, status: 422, error: `未知字段 ${key}（fail-closed）` };
    }
  }
  const reason = typeof input.reason === "string" ? input.reason.trim() : "";
  if (!reason) return { ok: false, code: BUDGET_ERROR_CODES.INVALID, status: 422, error: "reason 必填：调整/取消必须写明理由" };
  if (reason.length > 500) return { ok: false, code: BUDGET_ERROR_CODES.INVALID, status: 422, error: "reason 过长（≤500 字符）" };
  const present = ["maxTotalTokens", "maxWallMs"].filter((key) => hasOwn(input, key) && input[key] !== undefined);
  if (!present.length) {
    return { ok: false, code: BUDGET_ERROR_CODES.INVALID, status: 422, error: "至少提交 maxTotalTokens 或 maxWallMs 之一（绝对新上限）" };
  }
  const next = { maxTotalTokens: campaign.budget.maxTotalTokens, maxWallMs: campaign.budget.maxWallMs };
  for (const key of present) {
    if (key === "maxTotalTokens" && input[key] === null) {
      next[key] = null;
      continue;
    }
    if (!isPositiveInteger(input[key])) {
      return { ok: false, code: BUDGET_ERROR_CODES.INVALID, status: 422, error: `${key} 必须是正整数（收到 ${JSON.stringify(input[key])}）` };
    }
    next[key] = input[key];
  }
  const currentToken = isPositiveInteger(campaign.budget.maxTotalTokens) ? campaign.budget.maxTotalTokens : null;
  const nextToken = isPositiveInteger(next.maxTotalTokens) ? next.maxTotalTokens : null;
  const cleared = currentToken !== null && nextToken === null;
  const lowered = (currentToken !== null && nextToken !== null && nextToken < currentToken) || next.maxWallMs < campaign.budget.maxWallMs;
  const raised = (nextToken !== null && (currentToken === null || nextToken > currentToken)) || next.maxWallMs > campaign.budget.maxWallMs;
  const totals = receiptTotals(campaign);
  const wallMs = activeWallMs(campaign.budget, nowMs);
  // token 是软预算：即使新上限 ≤ 当前累计毛耗也接受，并在下一次 observe 重新标记软超限；不影响墙钟硬校验。
  const stillWall = wallMs > 0 && next.maxWallMs <= wallMs;
  const confirmLower = input.confirmLower === true;
  if (stillWall && !confirmLower) {
    if (lowered) {
      return {
        ok: false,
        code: BUDGET_ERROR_CODES.LOWER_CONFIRM,
        status: 409,
        error: "新上限不高于当前已耗/已耗时：降低上限需带 confirmLower:true 明确确认",
        details: { next, spent: { tokens: totals.grossTokens, activeWallMs: wallMs } },
      };
    }
    return {
      ok: false,
      code: BUDGET_ERROR_CODES.STILL_EXCEEDED,
      status: 409,
      error: "调整后的上限仍不高于当前已耗/已耗时，预算仍处于超限状态（提高须严格高于当前消耗）",
      details: { next, spent: { tokens: totals.grossTokens, activeWallMs: wallMs } },
    };
  }
  return {
    ok: true,
    next: { ...next, reason, confirmLower, lowered, raised, cleared },
    lowered,
    raised,
    cleared,
    spent: { tokens: totals.grossTokens, activeWallMs: wallMs },
  };
}
