/**
 * engine-attempt-helpers.js — runOneAttempt 拆出的纯辅助函数（无 this 依赖）。
 * 保持与原 engine.js 顶层实现相同的判定、错误字段与 JSON 形状。
 */

/** 有界的真实 attempt 台账：旧记录保留给审计/重试归属，不随 retry 清空。 */
export const ATTEMPT_RECORD_LIMIT = 32;

export function findAttemptRecord(node, attemptKey) {
  if (!node || typeof attemptKey !== "string" || !attemptKey) return null;
  return (Array.isArray(node.attemptRecords) ? node.attemptRecords : [])
    .find((record) => record && record.attemptKey === attemptKey) || null;
}

export function lateOutcomeGuardReason(gate, node, attemptIdAtStart) {
  if (!gate || typeof gate !== "object") return "not_settleable";
  if (gate.staleObject) return "stale";
  if (gate.frozen) return "frozen";
  if (gate.cancelled) return "cancelled";
  if (gate.paused) return "paused";
  if (gate.epochChanged) return "epoch_changed";
  if (!gate.settleable) return "not_settleable";
  if (node?.attemptId !== attemptIdAtStart) return "stale";
  return null;
}

/**
 * envelope 闸门里只有“结果表示”失败才允许收成节点级 awaiting-human。
 * 模型证据（actualModel/modelNeed/独立性）和产物证据（只读拒绝/目录/hash 漂移）
 * 不是表示错误；未知错误同样 fail-closed，继续整单 ENVELOPE_GATE。
 */
export function envelopeRepresentationOnly(errors, { envelopeAbsent = false } = {}) {
  if (!Array.isArray(errors) || errors.length === 0) return false;
  const fieldPath = String.raw`(?:schemaVersion|campaignId|nodeId|attemptId|executionRevision|constraintRevision|status|summary|sessionId|startedAt|endedAt|textBlob|constraintChecks|addenda)(?:\[[0-9]+\])?(?:\.[A-Za-z0-9_]+(?:\[[0-9]+\])?)*`;
  const fieldPrefix = new RegExp(`^${fieldPath}:\\s*`);
  const fieldMessage = new RegExp(`^${fieldPath} (?:必须|不能|与 expected 不一致|超出|不是可解析)`);
  const topLevelMessage = /^(?:ResultEnvelope 必须是普通对象|ResultEnvelope 缺 schemaVersion)$/;
  return errors.every((error) => {
    let text = String(error || "").trim();
    if (!text) return false;
    if (/^strictEnvelope：结果缺少 ?(?:envelope|可解析的 ResultEnvelope)(?:；.*)?$/.test(text)) return true;
    // envelope 本身不存在时，strict 的“缺 actualModel”只是同一缺失的派生症状；
    // envelope 存在却缺 actualModel 才是独立的模型证据失败，必须继续 ENVELOPE_GATE。
    if (envelopeAbsent && text === "strictEnvelope：缺少 actualModel 回执") return true;
    if (text.startsWith("envelope.textBlob.hash 与 result hash 不一致")) return true;
    if (/^envelopeDigest (?:与重算值不一致|计算失败：)/.test(text)) return true;
    if (/^envelope\.status=.* 与运行结果 .* 不一致$/.test(text)) return true;
    if (topLevelMessage.test(text)) return true;
    if (fieldPrefix.test(text)) text = text.replace(fieldPrefix, "");
    if (topLevelMessage.test(text)) return true;
    return fieldMessage.test(text);
  });
}

/** runner.execute 抛出的异常归一成 outcome 形状（保留 code/reason/fixHints/收据与团队证据）。 */
export function normalizeRunnerErrorOutcome(error) {
  const message = String(error?.message || error).slice(0, 400);
  return {
    status: "failed",
    sessionId: error?.sessionId || error?.team?.leadSessionId || null,
    text: "",
    // W68 P1-4：runner 异常路径已在 tracker.forget 前 finalize 团队；这里接住合计 tokens 与违规标记。
    tokens: error?.tokens && typeof error.tokens === "object"
      ? { input: error.tokens.input || 0, output: error.tokens.output || 0 }
      : { input: 0, output: 0 },
    ...(error?.team && typeof error.team === "object" ? { team: error.team } : {}),
    ...(error?.failureCode ? { failureCode: error.failureCode } : {}),
    // W70-3：抛出型失败/取消若已带回逐次收据，必须一并入账（迟到记账不复活节点）。
    ...(Array.isArray(error?.receipts) ? { receipts: error.receipts } : {}),
    // W70-3 D1b：团队异常收口时成员 usage 收据在 error.usageReceipts，同样必须入账。
    ...(Array.isArray(error?.usageReceipts) ? { usageReceipts: error.usageReceipts } : {}),
    ...(error?.noAutoRetry === true ? { noAutoRetry: true } : {}),
    ...(Array.isArray(error?.teamViolationCodes) && error.teamViolationCodes.length
      ? { teamViolationCodes: error.teamViolationCodes } : {}),
    error: error?.code ? `${error.code} ${message}`.slice(0, 400) : message,
    // dispatchFailure 的结构化原因（code/reason/fixHints）不能被丢掉：owner 失活
    // 的停批与 fixHints 指路都依赖这些字段，不能只留一句可读文本。
    ...(error?.code ? { code: error.code } : {}),
    ...(error?.reason ? { reason: error.reason } : {}),
    ...(Array.isArray(error?.fixHints) && error.fixHints.length ? { fixHints: error.fixHints } : {}),
    ...(error?.retryable === true ? { retryable: true } : {}),
    ...(error?.fatal === false ? { fatal: false } : {}),
    // W44：节点人机交互面裁剪失败的结构化原因（reason / sessionId / 仍可见工具）随 outcome 进账。
    ...(error?.code === "node_surface_unavailable"
      ? { nodeSurfaceFailure: error.code, nodeSurfaceFailureDetail: error.details || null }
      : {}),
  };
}
