/**
 * W70-1 状态真相纯视图模块（state-view）。
 *
 * 只做确定性派生与规范化，不 I/O、不读全局：
 *  - 执行相位 campaign.status 与当前阻断 campaign.blocked 分离；
 *  - 验收结论由 units[] + verification + fixRounds 派生（completed ≠ accepted）；
 *  - node.error 只表当前 failed attempt；历史错误进 attempt.lastError / retryHistory；
 *  - attempt 级 provenance 校验（声明 writeScope/manifest/当前 producer attempt 产物）。
 *
 * 旧快照读时归一（deriveCampaignState 为纯函数、不改入参），写入前经 ensureSchemaV2
 * 落 schemaVersion:2；不做批量迁移。
 */

export const SCHEMA_VERSION = 2;

export const BLOCK_HISTORY_MAX = 20;
export const BLOCK_CATEGORIES = Object.freeze([
  "waiting_retry",
  "verification_exhausted",
  "awaiting_human",
  "plan_failed",
  "legacy",
]);
export const CATEGORY_NEXT_ACTIONS = Object.freeze({
  waiting_retry: Object.freeze(["retry", "reassign"]),
  verification_exhausted: Object.freeze(["retry", "reopen_canary", "new_campaign", "cancel"]),
  awaiting_human: Object.freeze(["human"]),
  plan_failed: Object.freeze(["fix_plan", "cancel"]),
  legacy: Object.freeze(["inspect"]),
});

/** 系统可自动闭环的 resolvedBy 白名单（duty.ack 只接受这些或 human）。 */
export const SYSTEM_RESOLVERS = Object.freeze([
  "system:retracted", "system:cancelled", "system:paused", "system:report_superseded",
  "system:report_closed", "system:completed", "system:accepted", "system:delivered",
  "system:rejected", "system:reconciled", "system:report_acknowledged",
  // 0047 G6：p0.unacked 需人类在面板/报告确认，不再向 AI/项目负责人会话投递 [DUTY]；
  // 投递入口按策略幂等关闭并留审计原因（不删历史报告/账本/证据）。
  "policy:no_agent_p0_delivery",
]);

export const TERMINAL_STATUSES = Object.freeze(["completed", "cancelled", "accepted", "rejected", "delivered"]);

const WAITING_RETRY_CODES = new Set(["node_failed", "node_task_error", "drive_error", "owner_unavailable", "budget_queue_timeout", "queue_timeout", "attempt_timeout", "node_timeout"]);
const VERIFICATION_CODES = new Set(["verification_rejected", "canary_rejected", "cell_rejected", "audit_failed", "artifact_changed", "verification_exhausted"]);
const AWAITING_HUMAN_CODES = new Set(["report_gate", "report_undelivered", "report_ack_pending", "report_ack_timeout", "finalize_blocked", "verification_unverified", "lifecycle_blocked", "no_progress", "hard_deadline", "envelope_gate", "capacity_invalid", "runtime_config_invalid", "team_governance_failed", "budget_exceeded", "approval_required", "awaiting_human"]);
const PLAN_FAILED_CODES = new Set(["preflight_failed", "decompose_failed", "plan_invalid", "write_mode_required", "dependency_unsatisfiable", "canary_deferred"]);

function isObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function text(value) {
  return typeof value === "string" && value ? value : null;
}

function isoAt(value, fallback = null) {
  if (typeof value === "string" && value) return value;
  if (typeof value === "number" && Number.isFinite(value)) return new Date(value).toISOString();
  return fallback;
}

/**
 * 当前阻断分类（五类+legacy）。只看当前 block 的 code/evidence 与 campaign 事实，paused 不入。
 */
export function blockCategoryOf(block, campaign = null) {
  if (!isObject(block)) return "legacy";
  const code = text(block.code);
  const evidence = isObject(block.evidence) ? block.evidence : {};
  if (text(block.category) && BLOCK_CATEGORIES.includes(block.category) && code === "legacy") return block.category;
  if (!code || code === "legacy") return "legacy";
  if (code === "owner_unavailable") {
    // 可重试的 owner_unavailable → waiting_retry；明确 noAutoRetry → awaiting_human
    return evidence.noAutoRetry === true ? "awaiting_human" : (block.retryable === false ? "awaiting_human" : "waiting_retry");
  }
  if (code === "team_governance_failed") {
    return evidence.noAutoRetry === true ? "awaiting_human" : "waiting_retry";
  }
  if (VERIFICATION_CODES.has(code)) return "verification_exhausted";
  if (WAITING_RETRY_CODES.has(code)) {
    // 修复轮耗尽或明确不可自动重试 → awaiting_human / verification_exhausted
    if (evidence.noAutoRetry === true || block.retryable === false) return "awaiting_human";
    if (evidence.fixRoundsExhausted === true) return "verification_exhausted";
    return "waiting_retry";
  }
  if (PLAN_FAILED_CODES.has(code)) {
    if (code === "canary_deferred" && evidence?.rejectKind === "verification") return "verification_exhausted";
    return "plan_failed";
  }
  if (AWAITING_HUMAN_CODES.has(code)) return "awaiting_human";
  return "legacy";
}

export function nextActionOfCategory(category) {
  const list = CATEGORY_NEXT_ACTIONS[category] || CATEGORY_NEXT_ACTIONS.legacy;
  return list[0];
}

export function nextActionsOfCategory(category) {
  return [...(CATEGORY_NEXT_ACTIONS[category] || CATEGORY_NEXT_ACTIONS.legacy)];
}

export function isRetryableCategory(category) {
  return category === "waiting_retry" || category === "verification_exhausted";
}

/** 把任意 block 形状归一为完整快照（不改入参）。 */
export function normalizeBlock(block, { at = null, blockSeq = null } = {}) {
  if (!isObject(block)) return null;
  const code = text(block.code) || "legacy";
  const category = blockCategoryOf({ ...block, code });
  const seq = Number.isInteger(block.blockSeq) && block.blockSeq > 0 ? block.blockSeq : (Number.isInteger(blockSeq) && blockSeq > 0 ? blockSeq : null);
  const normalized = {
    code,
    reason: text(block.reason) || text(block.message) || "",
    nodeId: text(block.nodeId),
    at: isoAt(block.at, isoAt(at)) || new Date(0).toISOString(),
    category,
    fixHints: Array.isArray(block.fixHints) ? [...block.fixHints] : undefined,
  };
  if (isObject(block.evidence)) normalized.evidence = { ...block.evidence };
  if (block.fixRound !== undefined) normalized.fixRound = block.fixRound;
  if (block.attempt !== undefined) normalized.attempt = block.attempt;
  if (block.attemptId !== undefined) normalized.attemptId = block.attemptId;
  if (block.retryable !== undefined) normalized.retryable = block.retryable;
  // W70-3 兼容：预算触顶等停批可携带确定性下一步动作与只读预算摘要（不改变 category 派生真源）。
  if (text(block.nextAction)) normalized.nextAction = text(block.nextAction);
  if (isObject(block.budget)) normalized.budget = { ...block.budget };
  if (seq) normalized.blockSeq = seq;
  return normalized;
}

/**
 * 当前阻断：只有 status==="blocked" 才有当前阻断；旧数据 status=blocked 无 blocked 对象时
 * 从 blockedReason 派生 legacy。status!=="blocked" 的残留 blocked 永不作为当前阻断。
 */
export function currentBlockedOf(campaign) {
  if (!isObject(campaign) || campaign.status !== "blocked") return null;
  if (isObject(campaign.blocked)) {
    return normalizeBlock(campaign.blocked, { at: campaign.blocked.at, blockSeq: campaign.blockSeq });
  }
  const reason = text(campaign.blockedReason) || "";
  return normalizeBlock({ code: "legacy", reason, at: campaign.updatedAt || campaign.blockedAt || campaign.blocked?.at }, { blockSeq: campaign.blockSeq });
}

/** 当前 node.error：只表节点的当前 failed attempt。 */
export function nodeCurrentError(node) {
  if (!isObject(node)) return null;
  if (node.status !== "failed") return null;
  if (node.error === undefined || node.error === null || node.error === "") return null;
  return node.error;
}

/** 节点历史错误：最近一次非当前错误。 */
export function nodeLastError(node) {
  if (!isObject(node)) return null;
  const last = node.attempt?.lastError ?? node.lastError ?? null;
  if (last !== null && last !== undefined && last !== "") return last;
  return null;
}

function fixRoundSummaryOf(campaign) {
  if (isObject(campaign?.fixRoundSummary)) return { ...campaign.fixRoundSummary };
  const rounds = Array.isArray(campaign?.fixRounds) ? campaign.fixRounds : [];
  const max = Number.isInteger(campaign?.maxFixRounds) ? campaign.maxFixRounds : 0;
  const used = rounds.length;
  const last = rounds.length ? rounds[rounds.length - 1] : null;
  return {
    max,
    used,
    remaining: Math.max(0, max - used),
    exhausted: max > 0 && used >= max && last && last.status !== "passed" && last.outcome !== "passed" && last.outcome !== "accepted",
    lastOutcome: last ? (last.outcome || last.status || null) : null,
  };
}

/**
 * 验收由 units[] + verification + fixRounds 派生；completed ≠ accepted。
 * node.result.structured.pass/groupAccepted 只是回执原文，不是验收结论。
 */
export function deriveAcceptance(campaign) {
  const units = Array.isArray(campaign?.units) ? campaign.units.filter(isObject) : [];
  const total = units.length;
  const acceptedIds = [];
  const rejectedIds = [];
  const submittedIds = [];
  const failedIds = [];
  for (const unit of units) {
    const id = unit.id;
    const unitStatus = unit.status;
    if (unitStatus === "accepted") acceptedIds.push(id);
    else if (unitStatus === "rejected") rejectedIds.push(id);
    if (unitStatus === "submitted") submittedIds.push(id);
    if (unitStatus === "failed") failedIds.push(id);
    // 有 node 失败事实的 unit 也计入 failedIds（即便 unit.status 还是 pending/submitted）
    if (unitStatus !== "accepted" && unitStatus !== "rejected") {
      const node = (campaign?.nodes || []).find((n) => n && n.kind === "unit" && (n.unitId === id || n.id === id));
      if (node && node.status === "failed") failedIds.push(id);
    }
  }
  const nodes = Array.isArray(campaign?.nodes) ? campaign.nodes : [];
  const verifyNodes = nodes.filter((n) => n && n.kind === "verify");
  const auditNodes = nodes.filter((n) => n && n.kind === "audit");
  const fixRounds = fixRoundSummaryOf(campaign);
  const declaredMode = campaign?.verification?.mode;
  // 旧快照可能只有 plan.verify=false/verify=false 而没有 verification.mode：一律按未独立验证处理。
  const verificationMode = declaredMode === "independent" || declaredMode === "lead-self"
    ? declaredMode
    : (declaredMode === "unspecified"
      ? "unspecified"
      : ((campaign?.plan?.verify === false || campaign?.verify === false) ? "lead-self" : "legacy"));
  let verdict = "not_run";
  const verifiedAny = verifyNodes.some((n) => isObject(n.verification)) || nodes.some((n) => n && n.kind === "cell" && n.status === "completed" && n.result);
  const verifyNodeRejected = (n) => {
    const v = n?.verification;
    if (!isObject(v)) return false;
    if (Array.isArray(v.reasons) && v.reasons.length > 0) return true;
    return v.pass === false || v.checksOk === false;
  };
  const verifyNodeOk = (n) => n.status === "completed" && isObject(n.verification) && !verifyNodeRejected(n);
  // 待验证的 verify 节点（pending/running/failed/awaiting-human，或 completed 但无 verification 回执）不得算通过。
  const verifyPendingIds = verifyNodes
    .filter((n) => !["cancelled", "skipped"].includes(n.status) && !verifyNodeOk(n))
    .map((n) => n.id || "verify");
  const verifyPending = verifyPendingIds.length > 0;
  const anyRejected = verifyNodes.some((n) => verifyNodeRejected(n) || (n.status === "failed" && !isObject(n.verification)))
    || auditNodes.some((n) => isObject(n.audit) && n.audit.pass === false)
    || nodes.some((n) => n && n.kind === "cell" && n.status === "completed" && n.result?.structured?.groupAccepted === false);
  const acceptedAll = total > 0 && acceptedIds.length === total && rejectedIds.length === 0;
  const auditOk = auditNodes.length === 0 || auditNodes.every((n) => n.status === "completed" && isObject(n.audit) && n.audit.pass === true);
  // lead-self 是显式非独立验收：即使全部 accepted 也不能声称 verdict passed。
  if (verificationMode !== "lead-self" && acceptedAll && auditOk && !verifyPending && (verifiedAny || auditNodes.length > 0)) {
    verdict = "passed";
  } else if (anyRejected || rejectedIds.length > 0) {
    verdict = fixRounds.exhausted ? "exhausted" : "rejected";
  } else if (verifiedAny && !acceptedAll) {
    verdict = "rejected";
  } else {
    verdict = "not_run";
  }
  return {
    units: {
      accepted: acceptedIds.length,
      total,
      rejectedIds,
      submittedIds: submittedIds.filter((id) => !failedIds.includes(id)),
      failedIds: [...new Set(failedIds)],
    },
    verdict,
    verificationMode,
    independent: verificationMode === "independent",
    verifyPending,
    verifyPendingIds,
    fixRounds,
  };
}

/**
 * 交付/验收门限（纯函数，与 deriveAcceptance 同源）：required verification 未收口、
 * verify pending/failed、unit failed/rejected/unaccepted 时一律不得交付或验收通过。
 * lead 显式 verify:false（verification.mode=lead-self）只表示未验证：不得交付/验收为通过，
 * 投影必须标 independent:false、verdict 不得为 passed，门限用明确未验证码拒绝。
 */
export function deliveryGate(campaign) {
  const c = isObject(campaign) ? campaign : {};
  const acceptance = deriveAcceptance(c);
  const mode = acceptance.verificationMode;
  const { accepted, total, rejectedIds, failedIds } = acceptance.units;
  const base = { acceptance, mode, independent: acceptance.independent };
  if (failedIds.length) {
    return { ...base, ok: false, code: "units_failed", error: `有失败单元（${failedIds.join(",")}），不能交付/验收` };
  }
  if (rejectedIds.length || acceptance.verdict === "rejected" || acceptance.verdict === "exhausted") {
    return { ...base, ok: false, code: "verification_rejected", error: `验收未通过（verdict=${acceptance.verdict}${rejectedIds.length ? `；被拒单元 ${rejectedIds.join(",")}` : ""}），不能交付/验收` };
  }
  if (acceptance.verifyPending) {
    return { ...base, ok: false, code: "verification_pending", error: `待验收：verify 节点未完成/未通过（${acceptance.verifyPendingIds.join(",")}），不能交付/验收` };
  }
  if (mode === "lead-self") {
    return {
      ...base,
      ok: false,
      code: "lead_self_unverified",
      error: "未验证：lead 显式 verify:false（lead-self 自验）不构成独立验收，不能交付或验收通过；请由独立 verifier 验收",
    };
  }
  if (mode === "independent") {
    if (total === 0) return { ...base, ok: false, code: "requirements_empty", error: "待验收：requirements 为空，不能交付/验收" };
    if (acceptance.verdict !== "passed") {
      return { ...base, ok: false, code: "verification_incomplete", error: `待验收：独立验收未通过/未收口（accepted ${accepted}/${total}，verdict ${acceptance.verdict}），不能交付/验收` };
    }
    return { ...base, ok: true, code: "independent_passed" };
  }
  if (mode === "unspecified") {
    if (total === 0 || acceptance.verdict !== "passed") {
      return { ...base, ok: false, code: "verification_required", error: `待验收：未声明独立验收（accepted ${accepted}/${total}，verdict ${acceptance.verdict}）；请补 plan.verify=true 由独立 verifier 验收（verify:false 仅标未验证，不可交付/验收）` };
    }
    return { ...base, ok: true, code: "independent_passed" };
  }
  // legacy（旧快照无 verification.mode）：有分母时必须全部 accepted；空分母旧单保持原兼容语义。
  if (total > 0 && accepted < total) {
    return { ...base, ok: false, code: "acceptance_incomplete", error: `待验收：${total - accepted} 个单元未 accepted（accepted ${accepted}/${total}），不能交付/验收` };
  }
  return { ...base, ok: true, code: total > 0 ? "independent_passed" : "legacy_empty" };
}

/** canary 视图：来自 campaign.canaryDone/canaryBlocked/node.canary，不持久化。 */
export function deriveCanary(campaign) {
  const reasons = [];
  const nodes = Array.isArray(campaign?.nodes) ? campaign.nodes : [];
  const canaryNodes = nodes.filter((n) => n && (n.canary === true || n.role === "canary" || n.kind === "canary"));
  if (campaign?.canaryRejected === true || campaign?.blocked?.code === "canary_rejected") {
    if (isObject(campaign?.blocked) && Array.isArray(campaign.blocked.evidence?.reasons)) reasons.push(...campaign.blocked.evidence.reasons.map(String));
    return { state: "rejected", reasons };
  }
  for (const n of canaryNodes) {
    const c = n.canary;
    if (isObject(c) && c.rejected === true) {
      if (Array.isArray(c.reasons)) reasons.push(...c.reasons.map(String));
      return { state: "rejected", reasons };
    }
    if (c && (c.state === "rejected" || c.pass === false)) return { state: "rejected", reasons: Array.isArray(c.reasons) ? c.reasons.map(String) : reasons };
  }
  if (campaign?.canaryDone === true) return { state: "passed", reasons };
  if (canaryNodes.some((n) => (isObject(n.canary) ? n.canary.state === "passed" || n.canary.pass === true : false))) return { state: "passed", reasons };
  if (campaign?.canaryBlocked === true) return { state: "pending", reasons: Array.isArray(campaign?.blocked?.evidence?.reasons) ? campaign.blocked.evidence.reasons.map(String) : reasons };
  if (canaryNodes.length === 0) return { state: "skipped", reasons };
  return { state: "pending", reasons };
}

function planPreset(value) {
  if (typeof value === "string" && value.trim()) return value;
  if (!isObject(value)) return null;
  const id = text(value.id) || text(value.name);
  if (!id) return null;
  const version = Number.isInteger(value.version) ? value.version : null;
  return version === null ? { id } : { id, version };
}

function planCanary(value) {
  if (typeof value === "boolean") return value;
  if (!isObject(value)) return null;
  const out = {};
  if (typeof value.requested === "boolean") out.requested = value.requested;
  if (typeof value.effective === "boolean") out.effective = value.effective;
  if (typeof value.reason === "string" && value.reason.trim()) out.reason = value.reason;
  return Object.keys(out).length ? out : null;
}

/**
 * W71 计划投影（白名单，纯派生）：详情与 /api/state 行同源消费的 preset/defaultsVersion/
 * plan.canary/maxFixRounds(+来源)/verify。不覆盖顶层派生 canary（节点态 {state,reasons}）；
 * 旧快照无 plan 时返回 null，不伪造新默认；旧 plan 无来源时按 legacy 来源标注。
 */
export function derivePlanView(campaign) {
  const c = isObject(campaign) ? campaign : {};
  const plan = isObject(c.plan) ? c.plan : null;
  if (!plan) return null;
  const out = {};
  const preset = planPreset(plan.preset);
  if (preset !== null) out.preset = preset;
  if (typeof plan.defaultsVersion === "string" && plan.defaultsVersion.trim()) out.defaultsVersion = plan.defaultsVersion;
  const canary = planCanary(plan.canary);
  if (canary !== null) out.canary = canary;
  const maxFixRounds = Number.isInteger(plan.maxFixRounds) ? plan.maxFixRounds
    : (Number.isInteger(c.maxFixRounds) ? c.maxFixRounds : null);
  if (maxFixRounds !== null) {
    out.maxFixRounds = maxFixRounds;
    out.maxFixRoundsSource = text(plan.maxFixRoundsSource) || text(c.maxFixRoundsSource) || "legacy";
  }
  if (typeof plan.verify === "boolean") out.verify = plan.verify;
  return Object.keys(out).length ? out : null;
}

function nodeViewOf(node) {
  return {
    id: node.id,
    kind: node.kind,
    execution: node.status,
    currentError: nodeCurrentError(node),
    lastError: nodeLastError(node),
    attempts: Number.isInteger(node.attempts) ? node.attempts : 0,
    attemptId: node.attemptId ?? null,
    retryHistory: Array.isArray(node.retryHistory) ? node.retryHistory.slice(-20) : [],
    acceptance: node.unitId ? ((node.unitStatus || node.acceptance) ?? null) : null,
    verification: isObject(node.verification) ? { ...node.verification } : null,
    audit: isObject(node.audit) ? { ...node.audit } : null,
  };
}

/**
 * 纯函数读时派生：不修改 campaign。旧数据（无 schemaVersion、残留 blocked、error 粘滞）
 * 一律按新语义归一出视图。
 */
export function deriveCampaignState(campaign) {
  const c = isObject(campaign) ? campaign : {};
  const status = typeof c.status === "string" ? c.status : "planned";
  const blocked = currentBlockedOf(c);
  const history = Array.isArray(c.blockedHistory) ? c.blockedHistory.filter(isObject).slice(-BLOCK_HISTORY_MAX) : [];
  const acceptance = deriveAcceptance(c);
  const gate = deliveryGate(c);
  const canary = deriveCanary(c);
  const category = blocked ? blockCategoryOf(blocked, c) : null;
  const nextAction = category ? nextActionOfCategory(category) : null;
  const nextActions = category ? nextActionsOfCategory(category) : [];
  const nodes = (Array.isArray(c.nodes) ? c.nodes : []).filter(isObject).map(nodeViewOf);
  const currentErrors = nodes.filter((n) => n.currentError);
  const retryable = blocked ? isRetryableCategory(category) : false;
  return {
    schemaVersion: Number.isInteger(c.schemaVersion) ? c.schemaVersion : 1,
    effectiveSchemaVersion: SCHEMA_VERSION,
    status,
    paused: status === "paused",
    blocked,
    blockedReason: blocked ? blocked.reason : null,
    blockedHistory: history,
    blockedHistoryCount: history.length,
    blockSeq: Number.isInteger(c.blockSeq) ? c.blockSeq : (blocked?.blockSeq || 0),
    category,
    nextAction,
    nextActions,
    retryable,
    acceptance,
    deliveryGate: { ok: gate.ok, code: gate.code, error: gate.error || null, independent: gate.independent, mode: gate.mode },
    canary,
    plan: derivePlanView(c),
    nodes,
    currentError: currentErrors.length ? currentErrors[0].currentError : null,
    fixRounds: acceptance.fixRounds,
  };
}

/**
 * 写入前归一（就地修改，幂等）：落 schemaVersion:2；离开 blocked 的残留移入 history；
 * failed 之外的节点 error 移入 attempt.lastError/retryHistory 并清空。
 */
export function ensureSchemaV2(campaign, { at = null } = {}) {
  if (!isObject(campaign)) return campaign;
  const now = isoAt(at) || new Date().toISOString();
  if (!Array.isArray(campaign.blockedHistory)) campaign.blockedHistory = [];
  if (!Number.isInteger(campaign.blockSeq) || campaign.blockSeq < 0) {
    campaign.blockSeq = Number.isInteger(campaign.blocked?.blockSeq) && campaign.blocked.blockSeq > 0 ? campaign.blocked.blockSeq : 0;
  }
  if (!Number.isInteger(campaign.schemaVersion) || campaign.schemaVersion < SCHEMA_VERSION) campaign.schemaVersion = SCHEMA_VERSION;
  if (campaign.status === "blocked") {
    if (!isObject(campaign.blocked)) {
      const reason = text(campaign.blockedReason) || "";
      campaign.blocked = { code: "legacy", reason, nodeId: null, at: campaign.updatedAt || now, category: "legacy" };
    }
    if (!Number.isInteger(campaign.blocked.blockSeq) || campaign.blocked.blockSeq <= 0) {
      campaign.blockSeq = (Number.isInteger(campaign.blockSeq) ? campaign.blockSeq : 0) + 1;
      campaign.blocked.blockSeq = campaign.blockSeq;
    } else if (campaign.blocked.blockSeq > campaign.blockSeq) {
      campaign.blockSeq = campaign.blocked.blockSeq;
    }
    const category = blockCategoryOf(campaign.blocked, campaign);
    campaign.blocked.category = category;
    campaign.blockedReason = campaign.blocked.reason || "";
  } else {
    // 非 blocked：任何残留 blocked/blockedReason 移入 history（首见时），并清空当前字段
    const hadResidual = isObject(campaign.blocked) || (campaign.blockedReason !== undefined && campaign.blockedReason !== null && campaign.blockedReason !== "");
    if (hadResidual) {
      const legacyReason = !isObject(campaign.blocked) && typeof campaign.blockedReason === "string" ? campaign.blockedReason : null;
      const residual = isObject(campaign.blocked)
        ? normalizeBlock(campaign.blocked, { at: campaign.blocked.at, blockSeq: campaign.blocked.blockSeq || campaign.blockSeq })
        : (legacyReason && legacyReason.trim()
          ? normalizeBlock({ code: "legacy_reason", reason: legacyReason, at: campaign.updatedAt || now }, { at: campaign.updatedAt || now, blockSeq: campaign.blockSeq })
          : null);
      if (residual) {
        campaign.blockedHistory.push({
          ...residual,
          clearedAt: now,
          clearedBy: null,
          clearedReason: "遗留残留阻断（status 非 blocked），读时归一",
          clearedCause: "legacy_residual",
        });
        if (campaign.blockedHistory.length > BLOCK_HISTORY_MAX) campaign.blockedHistory = campaign.blockedHistory.slice(-BLOCK_HISTORY_MAX);
      }
    }
    // 从未有过阻断的新快照不强制物化 blocked:null（undefined 与 null 同表“无当前阻断”）；
    // 确有残留阻断/原因时清空为 null，保持旧快照归一断言。
    if (hadResidual || Object.prototype.hasOwnProperty.call(campaign, "blocked")) campaign.blocked = null;
    campaign.blockedReason = null;
  }
  for (const node of Array.isArray(campaign.nodes) ? campaign.nodes : []) {
    if (!isObject(node)) continue;
    if (node.status !== "failed" && node.error !== undefined && node.error !== null && node.error !== "") {
      archiveNodeError(node, { at: now, reason: `attempt_${node.status || "settled"}` });
    }
    if (node.status !== "failed") node.error = null;
  }
  return campaign;
}

function archiveNodeError(node, { at = null, reason = "cleared" } = {}) {
  const now = isoAt(at) || new Date().toISOString();
  if (node.error === undefined || node.error === null || node.error === "") return false;
  const attemptId = node.attemptId || `a${String(Math.max(1, node.attempts || 1)).padStart(4, "0")}`;
  const record = { message: String(node.error).slice(0, 500), attemptId, at: now, reason };
  if (!isObject(node.attempt)) node.attempt = {};
  node.attempt.lastError = record;
  if (!Array.isArray(node.retryHistory)) node.retryHistory = [];
  node.retryHistory = [...node.retryHistory, { error: record.message, previousError: record.message, attemptId, at: now, lastError: record, reason, actor: null }].slice(-20);
  node.error = null;
  return true;
}

/**
 * 进入 blocked：已 blocked 时幂等 no-op（不增 blockSeq、不追加 history、不换 occurrence）。
 * 返回 { raised, block, previous }。
 */
export function raiseBlock(campaign, block, { at = null } = {}) {
  if (!isObject(campaign)) return { raised: false, block: null, previous: null };
  const now = isoAt(at) || new Date().toISOString();
  if (campaign.status === "blocked" && isObject(campaign.blocked)) {
    return { raised: false, block: campaign.blocked, previous: null };
  }
  // 非 blocked 状态的残留阻断先入 history
  if (isObject(campaign.blocked) || campaign.blockedReason) {
    clearBlockState(campaign, { cause: "superseded", by: null, reason: "被新阻断取代", at: now });
  }
  const seq = (Number.isInteger(campaign.blockSeq) ? campaign.blockSeq : 0) + 1;
  const normalized = normalizeBlock({ ...block, at: isoAt(block?.at) || now }, { blockSeq: seq });
  normalized.blockSeq = seq;
  normalized.at = isoAt(normalized.at) || now;
  normalized.category = blockCategoryOf(normalized, campaign);
  campaign.schemaVersion = SCHEMA_VERSION;
  campaign.blockSeq = seq;
  campaign.blocked = normalized;
  campaign.blockedReason = normalized.reason || normalized.code;
  campaign.status = "blocked"; campaign.awaitingRedeliveries = 0; campaign.awaitingReportAt = null;
  if (!Array.isArray(campaign.blockedHistory)) campaign.blockedHistory = [];
  return { raised: true, block: normalized, previous: null };
}

/**
 * 清除当前阻断：把旧值快照进 blockedHistory（上限 20）并清空 blocked/blockedReason。
 * 不修改 status（调用方决定目标相位）；幂等。
 */
export function clearBlockState(campaign, { cause = "cleared", by = null, reason = null, at = null } = {}) {
  if (!isObject(campaign)) return null;
  const now = isoAt(at) || new Date().toISOString();
  if (!Array.isArray(campaign.blockedHistory)) campaign.blockedHistory = [];
  let cleared = null;
  if (isObject(campaign.blocked)) {
    const snapshot = normalizeBlock(campaign.blocked, { at: campaign.blocked.at, blockSeq: campaign.blocked.blockSeq || campaign.blockSeq });
    cleared = {
      ...snapshot,
      clearedAt: now,
      clearedBy: by ?? null,
      clearedReason: reason,
      clearedCause: cause,
    };
    campaign.blockedHistory.push(cleared);
    if (campaign.blockedHistory.length > BLOCK_HISTORY_MAX) campaign.blockedHistory = campaign.blockedHistory.slice(-BLOCK_HISTORY_MAX);
  }
  campaign.blocked = null;
  campaign.blockedReason = null;
  return cleared;
}

/** 节点错误当前值清算：任何 attempt 终态变化时调用；成功/完成/重试清 current error，旧错入历史。 */
export function settleAttempt(node, outcome = {}, { at = null } = {}) {
  if (!isObject(node)) return node;
  const now = isoAt(at) || new Date().toISOString();
  const status = typeof outcome.status === "string" ? outcome.status : node.status;
  const attemptId = outcome.attemptId || node.attemptId || `a${String(Math.max(1, node.attempts || 1)).padStart(4, "0")}`;
  if (status === "failed") {
    if (outcome.error !== undefined && outcome.error !== null && outcome.error !== "") {
      node.error = String(outcome.error).slice(0, 500);
    }
    // failed 且没有新 error：保留当前 error（同一 attempt 尾部写入），但补齐 attempt 记录
    if (!isObject(node.attempt)) node.attempt = {};
    node.attempt.attemptId = attemptId;
    node.attempt.status = "failed";
    node.attempt.endedAt = now;
  } else {
    // 非 failed：当前 error 必为 null；旧错进 attempt.lastError / retryHistory
    if (node.error !== undefined && node.error !== null && node.error !== "") {
      archiveNodeError(node, { at: now, reason: `settled_${status}` });
    } else {
      node.error = null;
    }
    if (!isObject(node.attempt)) node.attempt = {};
    node.attempt.attemptId = attemptId;
    node.attempt.status = status;
    node.attempt.endedAt = now;
  }
  if (outcome.result !== undefined) node.result = outcome.result;
  node.status = status;
  return node;
}

// ---------------------------------------------------------------- attempt provenance ----

export const ATTEMPT_ROOT_PREFIX = "work/attempts";

/** 由 campaign/unit/attempt 三元组得到该 attempt 的附加工作/交接根（workspace 相对路径）。 */
export function attemptRootOf({ campaignId, unitId, attemptId }) {
  const safe = (v) => String(v || "unknown").replace(/[^a-zA-Z0-9._-]/g, "_");
  return `${ATTEMPT_ROOT_PREFIX}/${safe(campaignId)}/${safe(unitId)}/${safe(attemptId)}`;
}

/** 规范化 workspace 相对路径；返回 null 表示非法（绝对路径/盘符/.. 逃逸/反斜杠）。 */
export function normalizeRelPath(raw) {
  if (typeof raw !== "string") return null;
  let p = raw.trim().replace(/\\/g, "/");
  if (!p || p.startsWith("/") || /^[a-zA-Z]:/.test(p) || p.startsWith("~")) return null;
  p = p.replace(/^\.\//, "").replace(/\/+/g, "/");
  const parts = [];
  for (const seg of p.split("/")) {
    if (!seg || seg === ".") continue;
    if (seg === "..") return null;
    parts.push(seg);
  }
  if (!parts.length) return null;
  return parts.join("/");
}

function pathWithin(root, path) {
  const r = root.endsWith("/") ? root : `${root}/`;
  return path === root || path.startsWith(r);
}

function scopePathOf(scope) {
  if (typeof scope === "string") return scope;
  if (isObject(scope)) return scope.path || scope.root || scope.dir || null;
  return null;
}

/** 从 evidence 条目取 producer attemptId（provenance 优先，旧字段兼容）。 */
export function evidenceAttemptId(ref) {
  if (!isObject(ref)) return null;
  const p = isObject(ref.provenance) ? ref.provenance : null;
  return text(ref.producerAttemptId) || text(ref.attemptId) || text(p?.attemptId) || text(p?.producerAttemptId) || null;
}

/**
 * 校验 verifier/auditor 引用的证据（路径/哈希/provenance）。
 * - 不要求证据落在 verifier 自己 attempt 根下；共享只读输入（仓库 KB/evidence、源码）与
 *   上游 producer 当前 attempt 产物可接受；
 * - 只排除同一 unit/producer 已被取代（superseded）的旧 attempt 产物；
 * - 拒绝跨 attempt 伪造（evidence 声明的 attemptId 既非当前 producer attemptId 也非 verifier 自身 attemptId）、
 *   不在声明 writeScope/manifest 内的路径、哈希与 manifest 不一致。
 * 纯函数；不是 OS 沙箱，只是交接清单/证据契约校验。
 */
export function validateEvidenceProvenance({
  evidence = [],
  producer = null,
  verifier = null,
  writeScopes = [],
  manifest = null,
  readOnlyRoots = [],
} = {}) {
  const problems = [];
  const accepted = [];
  const producerId = text(producer?.unitId) || text(producer?.id) || "producer";
  const producerAttemptId = text(producer?.attemptId);
  const verifierAttemptId = text(verifier?.attemptId);
  const campaignId = text(producer?.campaignId) || text(verifier?.campaignId) || "campaign";
  const superseded = new Set([
    ...(Array.isArray(producer?.supersededAttemptIds) ? producer.supersededAttemptIds : []),
    ...(Array.isArray(producer?.retryHistory) ? producer.retryHistory.map((h) => h?.attemptId).filter(Boolean) : []),
  ].filter((id) => id && id !== producerAttemptId));
  const producerCurrentRoot = producerAttemptId ? attemptRootOf({ campaignId, unitId: producerId, attemptId: producerAttemptId }) : null;
  const verifierOwnRoot = verifierAttemptId ? attemptRootOf({ campaignId, unitId: text(verifier?.unitId) || text(verifier?.id) || "verifier", attemptId: verifierAttemptId }) : null;
  const supersededRoots = [...superseded].map((id) => attemptRootOf({ campaignId, unitId: producerId, attemptId: id }));
  // 0047 G5：writeScopes 允许字符串、数组或嵌套字符串数组；递归扁平化后只保留非空字符串。
  const flattenScopes = (value) => (Array.isArray(value) ? value.flatMap(flattenScopes) : [value]);
  const scopes = flattenScopes(writeScopes)
    .map(scopePathOf)
    .filter((p) => typeof p === "string" && p.trim().length > 0)
    .map((p) => normalizeRelPath(p.trim().replace(/\/\*\*?$/, ""))).filter(Boolean);
  const manifestMap = new Map();
  if (manifest) {
    const list = Array.isArray(manifest) ? manifest : (Array.isArray(manifest.artifacts) ? manifest.artifacts : []);
    for (const item of list) {
      if (!isObject(item)) continue;
      const p = normalizeRelPath(item.path);
      if (p) manifestMap.set(p, { hash: text(item.hash) || null, attemptId: text(item.attemptId) || text(item.producerAttemptId) || null });
    }
  }
  const rawReadRoots = (Array.isArray(readOnlyRoots) ? readOnlyRoots : [readOnlyRoots]).map((p) => normalizeRelPath(String(p || "").replace(/\/\*\*?$/, ""))).filter(Boolean);
  // W70-1：上游 producer 当前 attempt 根与 verifier 自身 attempt 根天然可读（不要求证据落 verifier 根）。
  const readRoots = [...new Set([...rawReadRoots, ...(producerCurrentRoot ? [producerCurrentRoot] : []), ...(verifierOwnRoot ? [verifierOwnRoot] : [])])];

  const warnings = [];
  const inScopePath = (p) => scopes.some((scope) => pathWithin(scope, p));
  for (const ref of Array.isArray(evidence) ? evidence : []) {
    if (!isObject(ref)) continue;
    const type = text(ref.type) || "file";
    if (type !== "file") { accepted.push(ref); continue; }
    const rawRef = text(ref.ref) || text(ref.path) || "";
    const path = normalizeRelPath(rawRef);
    if (!path) {
      problems.push({ ref: rawRef, reason: "invalid_path", message: "证据路径非法（绝对路径/.. 逃逸/空路径）" });
      continue;
    }
    const declaredAttempt = evidenceAttemptId(ref);
    if (declaredAttempt && superseded.has(declaredAttempt)) {
      problems.push({ ref: rawRef, path, reason: "superseded_attempt", message: `证据引用了已 superseded 的旧 attempt ${declaredAttempt}` });
      continue;
    }
    const inSupersededRoot = supersededRoots.some((root) => pathWithin(root, path));
    if (inSupersededRoot) {
      problems.push({ ref: rawRef, path, reason: "superseded_attempt", message: "证据位于已 superseded 旧 attempt 根" });
      continue;
    }
    const inProducerCurrent = producerCurrentRoot ? pathWithin(producerCurrentRoot, path) : false;
    const inVerifierOwn = verifierOwnRoot ? pathWithin(verifierOwnRoot, path) : false;
    const inAnyAttemptRoot = path.startsWith(`${ATTEMPT_ROOT_PREFIX}/`) || inProducerCurrent || inVerifierOwn;
    if (inAnyAttemptRoot && !inProducerCurrent && !inVerifierOwn) {
      // 指向别的 unit/attempt 的根：跨 attempt 伪造
      problems.push({ ref: rawRef, path, reason: "cross_attempt_forgery", message: "证据位于非当前 producer/自身 attempt 根" });
      continue;
    }
    if (declaredAttempt) {
      // producer 证据的 producerAttemptId 声明与当前 producer attempt 一致即可（路径可在 writeScope/manifest 内）；
      // verifier 自身 attempt 的文件则声明自己的 attemptId。
      const allowed = (producerAttemptId && declaredAttempt === producerAttemptId)
        || (verifierAttemptId && declaredAttempt === verifierAttemptId && (inVerifierOwn || inScopePath(path)));
      if (!allowed) {
        problems.push({ ref: rawRef, path, reason: "cross_attempt_forgery", message: `证据声明 attemptId=${declaredAttempt} 与产出位置不匹配` });
        continue;
      }
    } else if (inAnyAttemptRoot && (inProducerCurrent || inVerifierOwn)) {
      // 未声明 provenance 但落在当前 attempt 根：归属可确定，接受（记录实际归属）
    }
    const inScope = scopes.some((scope) => pathWithin(scope, path));
    const manifestEntry = manifestMap.get(path) || null;
    const inReadOnly = readRoots.some((root) => pathWithin(root, path));
    if (!inScope && !manifestEntry && !inReadOnly) {
      warnings.push({ ref: rawRef, path, reason: "outside_write_scope", message: "证据路径不在声明 writeScope/manifest/只读共享输入内（仅记录警告不阻断；写权限仍由 writeScope 限制）" });
      continue;
    }
    if (manifestEntry && text(ref.hash) && manifestEntry.hash && ref.hash !== manifestEntry.hash) {
      problems.push({ ref: rawRef, path, reason: "hash_mismatch", message: "证据哈希与 manifest 不一致" });
      continue;
    }
    if (manifestEntry && !inScope && !inReadOnly && declaredAttempt && manifestEntry.attemptId && declaredAttempt !== manifestEntry.attemptId) {
      problems.push({ ref: rawRef, path, reason: "cross_attempt_forgery", message: "manifest 记录的产出 attempt 与证据声明不一致" });
      continue;
    }
    accepted.push(ref);
  }
  return { ok: problems.length === 0, problems, accepted, warnings };
}
