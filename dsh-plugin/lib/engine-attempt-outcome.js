/**
 * engine-attempt-outcome.js — runOneAttempt 的结果阶段：栅栏、信封校验、失败分类与完成收口。
 * 所有宿主/引擎能力通过首参 engine 显式调用，保持与原实现相同的分支顺序与账本事件。
 */
import { settleAttempt } from "./state-view.js";
import { digestResult, projectTeam } from "./ledger.js";
import { BLOCK_CODES, evidenceComplete } from "./contracts.js";
import { lateOutcomeGuardReason, envelopeRepresentationOnly } from "./engine-attempt-helpers.js";

/** runner 返回后的统一结果处理入口。 */
export async function handleAttemptOutcome(engine, campaign, node, outcome, ctx, started, signal) {
  if (!handlePostGate(engine, campaign, node, outcome, ctx, started, signal)) return;
  if (!handleAttemptSessionOwnership(engine, campaign, node, outcome, started)) return;
  recordOutcomeOnNode(engine, node, outcome, started);
  recordProgressAndFixRoundUsage(engine, campaign, node, outcome, ctx, started, signal);
  const classified = classifyAttemptOutcome(engine, outcome);
  outcome = classified.outcome;
  if (!passPreEnvelopeGate(engine, campaign, node, outcome, ctx, started, signal)) return;
  // 信封闸门（B7）：表示校验失败只隔离当前节点；同 attempt 的有限修复已在 NodeRunner 内完成。
  if (outcome.status === "completed" && !classified.nonExecutedOutcome && !classified.teamGovernanceFailed) {
    if (!(await handleEnvelopePhase(engine, campaign, node, outcome, ctx, started, signal))) return;
  }
  // task-29：producer 自己 envelope 里回执的 addenda 视为已确认，写回 deliveryState
  // 供验收侧引用；未确认的 addenda 保持 acknowledged:false。
  acknowledgeDeliveryAddenda(engine, node);
  if (enforceHardDeadline(engine, campaign, node, ctx.budget)) return;
  if (applyResultAndProvenance(engine, campaign, node, outcome, started, classified)) return;
  if (outcome.status === "awaiting-human") {
    handleAwaitingHumanOutcome(engine, campaign, node, outcome);
    return;
  }
  if (outcome.status !== "completed") {
    handleFailedOutcome(engine, campaign, node, outcome, classified);
    return;
  }
  await handleCompletedOutcome(engine, campaign, node, outcome, started);
}

/** W66 P0：runner 返回后的统一栅栏——取消/冻结/陈旧对象/旧世代/暂停在这里截断。 */
function handlePostGate(engine, campaign, node, outcome, ctx, started, signal) {
  const { attemptIdAtStart, attemptRecord } = started;
  const postGate = engine.driveGate(campaign, signal, { pauseEpochAtStart: ctx.pauseEpochAtStart });
  const postGateDiscard = lateOutcomeGuardReason(postGate, node, attemptIdAtStart);
  if (postGateDiscard) {
    engine.recordDiscardedOutcome(campaign, node, outcome, attemptRecord, {
      guardReason: postGateDiscard,
      detail: {
        source: "post_gate",
        freshStatus: postGate.status || null,
        staleObject: postGate.staleObject === true,
        attemptIdMatches: node.attemptId === attemptIdAtStart,
      },
    });
  }
  if (postGate.staleObject || postGate.frozen || postGate.cancelled) return false;
  if (postGate.paused) {
    if (node.attemptId !== attemptIdAtStart) return false;
    // 回执已入账；pause 的既有语义只把节点退回 pending（不应用迟到结果），resume 后重新调度。
    node.status = "pending";
    node.error = null;
    engine.persist(campaign, "node.paused", { nodeId: node.id });
    return false;
  }
  if (postGate.epochChanged || !postGate.settleable) return false;
  if (postGate.aborted) {
    if (node.attemptId !== attemptIdAtStart) return false;
    settleAttempt(node, { status: "failed", error: "campaign cancelled", at: engine.isoNow() });
    return false;
  }
  return node.attemptId === attemptIdAtStart;
}

/** 会话归属核对：记录与 outcome 报回的 sessionId 冲突时终止 attempt 并保留证据。 */
function handleAttemptSessionOwnership(engine, campaign, node, outcome, started) {
  const { attemptIdAtStart, attemptKeyAtStart, attemptRecord } = started;
  const outcomeSessionId = typeof outcome.sessionId === "string" && outcome.sessionId ? outcome.sessionId : null;
  const recordedSessionId = typeof attemptRecord.sessionId === "string" && attemptRecord.sessionId
    ? attemptRecord.sessionId
    : null;
  const sessionConflict = attemptRecord.sessionConflict
    || (outcomeSessionId && recordedSessionId && outcomeSessionId !== recordedSessionId
      ? {
        at: engine.isoNow(),
        existingSessionId: recordedSessionId,
        reportedSessionId: outcomeSessionId,
        source: "outcome",
        attemptKey: attemptKeyAtStart,
        attemptId: attemptIdAtStart,
      }
      : null);
  if (sessionConflict) {
    const endedAt = engine.isoNow();
    const conflictError = `attempt 会话归属冲突：记录 ${sessionConflict.existingSessionId || "none"}，收到 ${sessionConflict.reportedSessionId || "none"}`;
    attemptRecord.sessionConflict = sessionConflict;
    attemptRecord.endedAt = endedAt;
    attemptRecord.status = "failed";
    attemptRecord.outcomeStatus = "failed";
    attemptRecord.failureCode = "attempt_session_conflict";
    node.sessionConflict = sessionConflict;
    node.failureCode = "attempt_session_conflict";
    node.result = { status: "failed", error: conflictError, attemptKey: attemptKeyAtStart };
    settleAttempt(node, { status: "failed", error: conflictError, at: endedAt });
    if (node.kind === "unit") {
      const unit = campaign.units?.find((item) => item.id === node.id);
      if (unit) {
        unit.status = "failed";
        unit.producerEnded = true;
        unit.evidenceComplete = false;
      }
    }
    engine.persist(campaign, "node.session_conflict", {
      nodeId: node.id,
      attemptKey: attemptKeyAtStart,
      attemptId: attemptIdAtStart,
      ...sessionConflict,
    });
    return false;
  }
  if (!recordedSessionId && outcomeSessionId) {
    attemptRecord.sessionId = outcomeSessionId;
    attemptRecord.sessionSource = "outcome";
  }
  return true;
}

/** 把 outcome 的运行事实写回 node 与 attempt 台账。 */
function recordOutcomeOnNode(engine, node, outcome, started) {
  const { attemptRecord } = started;
  const outcomeSessionId = typeof outcome.sessionId === "string" && outcome.sessionId ? outcome.sessionId : null;
  const recordedSessionId = typeof attemptRecord.sessionId === "string" && attemptRecord.sessionId
    ? attemptRecord.sessionId
    : null;
  node.endedAt = engine.isoNow();
  node.sessionId = recordedSessionId || outcomeSessionId || null;
  attemptRecord.endedAt = node.endedAt;
  attemptRecord.status = typeof outcome.status === "string" ? outcome.status : "unknown";
  attemptRecord.outcomeStatus = attemptRecord.status;
  attemptRecord.failureCode = outcome.failureCode || null;
  copyOutcomeModeAndTeam(node, outcome, attemptRecord);
  accumulateNodeUsageAndEvidence(node, outcome);
  recordNodeSurface(engine, node, outcome);
}

/** 标题/模式/修复回执/团队回执写回节点与 attempt 记录。 */
function copyOutcomeModeAndTeam(node, outcome, attemptRecord) {
  if (outcome.nativeSessionTitle && typeof outcome.nativeSessionTitle === "object") {
    node.nativeSessionTitle = outcome.nativeSessionTitle;
    attemptRecord.nativeSessionTitle = outcome.nativeSessionTitle;
  }
  node.sessionMode = outcome.modeUsed || node.sessionMode;
  node.modeFallbackReason = outcome.modeFallbackReason || null;
  node.executionFallback = outcome.executionFallback || null;
  node.stopReason = outcome.stopReason || null;
  if (outcome.envelopeRepair && typeof outcome.envelopeRepair === "object") {
    node.envelopeRepair = outcome.envelopeRepair;
    attemptRecord.envelopeRepair = outcome.envelopeRepair;
  }
  // W68：受管 lead 团队回执（成员/违规/用量）。放在失败分支之前写入，团队治理违规导致
  // runner 返回 failed 时也保留证据；outcome.tokens 已含 lead+成员合计，下方仍只入账一次。
  if (outcome.team && typeof outcome.team === "object") node.team = outcome.team;
}

/** tokens/duration/证据清单累计，并给 producer 文件证据记 attemptId 锚点。 */
function accumulateNodeUsageAndEvidence(node, outcome) {
  node.tokens = {
    input: (node.tokens?.input || 0) + (outcome.tokens?.input || 0),
    output: (node.tokens?.output || 0) + (outcome.tokens?.output || 0),
  };
  node.durationMs = outcome.durationMs || null;
  node.evidence = Array.isArray(outcome.structured?.evidence) ? outcome.structured.evidence.slice(0, 20) : [];
  // W70-1：producer 的文件证据记 producer attemptId（边界/哈希/清单 provenance 的锚点）。
  if (node.attemptId && !["verify", "audit"].includes(node.kind)) {
    node.evidence = node.evidence.map((ref) => (
      ref && typeof ref === "object" && ref.type === "file" && !ref.producerAttemptId && !ref.attemptId
        ? { ...ref, producerAttemptId: node.attemptId }
        : ref
    ));
  }
}

/** W44：节点人机交互面裁剪证据外置（runner outcome → node → 账本）。 */
function recordNodeSurface(engine, node, outcome) {
  if (outcome.nodeSurface) node.nodeSurface = outcome.nodeSurface;
  if (outcome.nodeSurfaceWindow) node.nodeSurfaceWindow = outcome.nodeSurfaceWindow;
  if (outcome.nodeSurfaceFailure) {
    node.nodeSurfaceFailure = {
      code: outcome.nodeSurfaceFailure,
      reason: outcome.nodeSurfaceFailureDetail?.reason || null,
      sessionId: outcome.nodeSurfaceFailureDetail?.sessionId || null,
      at: engine.isoNow(),
    };
  }
}

/** W67 B1：轮次用量分摊 + 进度刷新（只读同一 outcome.tokens，不重复入账）。 */
function recordProgressAndFixRoundUsage(engine, campaign, node, outcome, ctx, started, signal) {
  const roundGate = engine.driveGate(campaign, signal, { pauseEpochAtStart: ctx.pauseEpochAtStart });
  if (!roundGate.staleObject && !roundGate.aborted && !roundGate.frozen && !roundGate.cancelled
    && !roundGate.paused && !roundGate.epochChanged && roundGate.status === "running") {
    engine.attributeFixRoundUsage(campaign, node, outcome);
  }
  campaign.lastProgressAt = Date.now();
  campaign.stallReports = 0;
}

/** 归一非执行 outcome 的错误文本，并算出后续分支共用的分类标记。 */
function classifyAttemptOutcome(engine, outcome) {
  // W66 P1：队列超时/未实际执行的 outcome 没有 envelope 与模型回执；保留 queue_timeout
  // 分类走既有失败/重试路径，不得拼成 "envelope 闸门失败" 的 ENVELOPE_GATE 假 P0。
  const queueTimeoutOutcome = engine.isQueueTimeoutOutcome(outcome);
  const nonExecutedOutcome = engine.isNonExecutedOutcome(outcome);
  // W68 D2：团队治理失败不是信封/产物失败。runner 已用 failureCode 明确标注时，必须跳过
  // 信封闸门、走下方 teamGovernanceFailed 专用出口。
  const teamGovernanceFailed = outcome.failureCode === "team_governance_failed";
  if (nonExecutedOutcome && !outcome.error) {
    outcome = {
      ...outcome,
      error: outcome.code
        ? `${outcome.code}${outcome.reason ? `: ${outcome.reason}` : "：节点未实际执行"}`
        : (outcome.reason || "节点未实际执行"),
    };
  }
  return { outcome, queueTimeoutOutcome, nonExecutedOutcome, teamGovernanceFailed };
}

/** 信封闸门前的栅栏：迟到结果只记 discard，不继续写节点。 */
function passPreEnvelopeGate(engine, campaign, node, outcome, ctx, started, signal) {
  const preEnvelopeGate = engine.driveGate(campaign, signal, { pauseEpochAtStart: ctx.pauseEpochAtStart });
  const preEnvelopeDiscard = lateOutcomeGuardReason(preEnvelopeGate, node, started.attemptIdAtStart);
  if (preEnvelopeDiscard) {
    engine.recordDiscardedOutcome(campaign, node, outcome, started.attemptRecord, {
      guardReason: preEnvelopeDiscard,
      detail: { source: "pre_envelope_gate", freshStatus: preEnvelopeGate.status || null },
    });
  }
  return !(preEnvelopeGate.staleObject || preEnvelopeGate.aborted || preEnvelopeGate.frozen || preEnvelopeGate.cancelled
    || preEnvelopeGate.epochChanged || !preEnvelopeGate.settleable);
}

/** 执行信封闸门并处理其前后的栅栏；返回 false 表示本 attempt 已在此收束。 */
async function handleEnvelopePhase(engine, campaign, node, outcome, ctx, started, signal) {
  const gate = await engine.envelopeGate(campaign, node, outcome);
  const afterEnvelopeGate = engine.driveGate(campaign, signal, { pauseEpochAtStart: ctx.pauseEpochAtStart });
  const afterEnvelopeDiscard = lateOutcomeGuardReason(afterEnvelopeGate, node, started.attemptIdAtStart);
  if (afterEnvelopeDiscard) {
    engine.recordDiscardedOutcome(campaign, node, outcome, started.attemptRecord, {
      guardReason: afterEnvelopeDiscard,
      detail: { source: "after_envelope_gate", freshStatus: afterEnvelopeGate.status || null },
    });
  }
  if (afterEnvelopeGate.staleObject || afterEnvelopeGate.frozen || afterEnvelopeGate.cancelled) return false;
  if (afterEnvelopeGate.paused) {
    if (node.attemptId === started.attemptIdAtStart) {
      node.status = "pending";
      node.error = null;
      engine.persist(campaign, "node.paused", { nodeId: node.id });
    }
    return false;
  }
  if (afterEnvelopeGate.aborted || afterEnvelopeGate.epochChanged || !afterEnvelopeGate.settleable) return false;
  if (!gate.ok) {
    handleEnvelopeGateFailure(engine, campaign, node, outcome, gate, started);
    return false;
  }
  started.attemptRecord.envelopeAccepted = true;
  return true;
}

/** 信封闸门失败：表示错误只隔离当前节点；其它证据失败整单 ENVELOPE_GATE。 */
function handleEnvelopeGateFailure(engine, campaign, node, outcome, gate, started) {
  const { attemptIdAtStart, attemptKeyAtStart, attemptRecord } = started;
  const cause = outcome.error ? String(outcome.error).slice(0, 400) : null;
  const envelopeError = `envelope 闸门失败：${gate.errors.join("；")}`;
  if (!envelopeRepresentationOnly(gate.errors, { envelopeAbsent: gate.envelope === null })) {
    const blockedAt = engine.isoNow();
    node.envelopeAccepted = false;
    node.result = {
      status: "failed",
      error: cause,
      envelopeErrors: gate.errors.slice(0, 20),
    };
    attemptRecord.endedAt = blockedAt;
    attemptRecord.status = "failed";
    attemptRecord.failureCode = BLOCK_CODES.ENVELOPE_GATE;
    attemptRecord.resultHash = digestResult(outcome.text || outcome.allText || "").hash;
    attemptRecord.envelopeAccepted = false;
    settleAttempt(node, {
      status: "failed",
      error: cause ? `${envelopeError}；runner: ${cause}` : envelopeError,
      at: blockedAt,
    });
    engine.blockCampaign(campaign, {
      code: BLOCK_CODES.ENVELOPE_GATE,
      reason: `节点 ${node.id} ${node.error}`,
      nodeId: node.id,
      evidence: { errors: gate.errors.slice(0, 20), digest: gate.digest, cause },
      kind: "node.failed",
      payload: {
        nodeId: node.id,
        error: node.error,
        cause,
        envelopeErrors: gate.errors.slice(0, 20),
        envelopeDigest: gate.digest,
      },
    });
    return;
  }
  const invalidAt = engine.isoNow();
  const errors = gate.errors.slice(0, 20);
  const repair = outcome.envelopeRepair && typeof outcome.envelopeRepair === "object"
    ? outcome.envelopeRepair
    : null;
  // W70-1：settleAttempt 终态单写（failed → error 只代表当前失败 attempt）。
  node.failureCode = "envelope_invalid";
  node.envelopeAccepted = false;
  node.result = {
    status: "failed",
    error: cause,
    failureCode: "envelope_invalid",
    envelopeErrors: errors,
    attemptKey: attemptKeyAtStart,
    ...(repair ? { envelopeRepair: repair } : {}),
  };
  attemptRecord.endedAt = invalidAt;
  attemptRecord.status = "failed";
  attemptRecord.failureCode = "envelope_invalid";
  attemptRecord.envelopeAccepted = false;
  attemptRecord.resultHash = digestResult(outcome.text || outcome.allText || "").hash;
  if (repair) attemptRecord.envelopeRepairAttempts = Number.isInteger(repair.attempts) ? repair.attempts : null;
  settleAttempt(node, {
    status: "failed",
    error: cause ? `${envelopeError}；runner: ${cause}` : envelopeError,
    at: invalidAt,
  });
  if (node.kind === "unit") {
    const unit = campaign.units?.find((item) => item.id === node.id);
    if (unit) {
      unit.status = "failed";
      unit.producerEnded = true;
      unit.evidenceComplete = false;
    }
  }
  // 不调用 blockCampaign：本节点 failed（可 retry），兄弟节点/已满足条件的分支继续跑。
  engine.persist(campaign, "node.envelope_invalid", {
    nodeId: node.id,
    attemptKey: attemptKeyAtStart,
    attemptId: attemptIdAtStart,
    error: node.error,
    cause,
    envelopeErrors: errors,
    envelopeDigest: gate.digest,
    ...(repair ? { envelopeRepair: repair } : {}),
    retryable: true,
  });
}

/** task-29：producer envelope 回执的 addenda 写回 deliveryState 确认。 */
function acknowledgeDeliveryAddenda(engine, node) {
  if (!(Array.isArray(node.deliveryState?.addenda) && node.deliveryState.addenda.length
    && Array.isArray(node.envelope?.addenda) && node.envelope.addenda.length)) return;
  const acks = node.envelope.addenda;
  const proved = new Set(node.deliveryState.addenda
    .filter((addendum) => engine.addendumProven(addendum, acks))
    .map((addendum) => String(addendum.deliveryId)));
  node.deliveryState.addenda = node.deliveryState.addenda.map((addendum) => (
    proved.has(String(addendum.deliveryId))
      ? { ...addendum, acknowledged: true, acknowledgedAt: engine.isoNow() }
      : addendum
  ));
}

/** 硬截止超时：settle failed 并整单停批。 */
function enforceHardDeadline(engine, campaign, node, budget) {
  if (budget.deadlineAt == null || engine.nowMs() < budget.deadlineAt) return false;
  settleAttempt(node, { status: "failed", error: `hardDeadline 超时：${new Date(budget.deadlineAt).toISOString()}`, at: engine.isoNow() });
  campaign.runtime = campaign.runtime || {};
  campaign.runtime.deadline = campaign.runtime.deadline || engine.resolveDeadline(campaign);
  if (campaign.runtime.deadline) campaign.runtime.deadline.exceededAt = engine.isoNow();
  engine.blockCampaign(campaign, {
    code: BLOCK_CODES.HARD_DEADLINE,
    reason: `节点 ${node.id} ${node.error}`,
    nodeId: node.id,
    evidence: { deadlineAt: budget.deadlineAt, timeoutMs: budget.timeoutMs },
    kind: "node.failed",
    payload: { nodeId: node.id, error: node.error, deadline: true },
  });
  return true;
}

/** 写 node.result、缓存结果正文，并在 verify/audit 完成时校验证据 provenance。 */
function applyResultAndProvenance(engine, campaign, node, outcome, started, classified) {
  const { attemptKeyAtStart, attemptRecord } = started;
  const { nonExecutedOutcome, queueTimeoutOutcome } = classified;
  const digest = digestResult(outcome.text || outcome.allText || "");
  node.result = {
    status: outcome.status,
    summary: (outcome.structured?.summary || digest.summary || "").trim().slice(0, 400),
    hash: digest.hash,
    structured: outcome.structured || null,
    stopReason: outcome.stopReason || null,
    error: outcome.error || null,
    ...(outcome.envelopeRepair ? { envelopeRepair: outcome.envelopeRepair } : {}),
    ...(outcome.code && nonExecutedOutcome ? { code: outcome.code } : {}),
    ...(outcome.nativeSessionTitle ? { nativeSessionTitle: outcome.nativeSessionTitle } : {}),
    ...(queueTimeoutOutcome ? { queueTimeout: true, code: "queue_timeout" } : {}),
  };
  attemptRecord.resultHash = digest.hash;
  // 导出用：completed 且原文 hash 对得上时才缓存，避免把未校验文本带进归档。
  engine.cacheResultBlob(outcome, node);
  // W70-1：verifier/auditor 证据 provenance 契约校验（路径/哈希/manifest/attempt 归属）。
  if (outcome.status === "completed" && (node.kind === "verify" || node.kind === "audit")) {
    const prov = engine.checkVerifyEvidenceProvenance(campaign, node);
    if (!prov.ok) {
      const detail = prov.problems.slice(0, 6).map((p) => `${p.ref || p.path || "?"}:${p.reason}`).join("；");
      const provError = `证据 provenance 校验失败：${detail}`;
      settleAttempt(node, { status: "failed", error: provError, at: engine.isoNow() });
      node.result = { status: "failed", error: provError, provenanceProblems: prov.problems.slice(0, 20) };
      engine.blockCampaign(campaign, {
        code: BLOCK_CODES.NODE_FAILED,
        reason: `节点 ${node.id} ${provError}`,
        nodeId: node.id,
        evidence: { provenanceProblems: prov.problems.slice(0, 20) },
        kind: "node.failed",
        payload: { nodeId: node.id, error: provError, provenanceProblems: prov.problems.slice(0, 20) },
      });
      return true;
    }
  }
  return false;
}

/** awaiting-human：挂起节点并确保存在可回答的 deferred 问题。 */
function handleAwaitingHumanOutcome(engine, campaign, node, outcome) {
  node.status = "awaiting-human";
  if (campaign.status !== "awaiting-human") { campaign.awaitingRedeliveries = 0; campaign.awaitingReportAt = null; } campaign.status = "awaiting-human";
  campaign.awaitingReason = `节点 ${node.id} 请求人工决定`;
  campaign.deferredUnits = campaign.nodes
    .filter((item) => item.status === "deferred" || item.status === "awaiting-human")
    .map((item) => item.id);
  // C：awaiting-human 必须有可回答的问题（并显式记 deferredTargets），否则会掉进
  // 「approve 只清 deferred / resume 只回 running」的终态陷阱：状态在等，却没有入口。
  const summary = node.result.summary || "";
  const existing = (campaign.questions || []).find((question) => question?.state === "open"
    && question.deferral === true
    && (question.nodeId === node.id || (question.deferredTargets || []).includes(node.id)));
  let questionId = existing?.id || null;
  if (!questionId) {
    const asked = engine.ask(campaign.id, {
      text: `节点 ${node.id} 请求人工决定：${summary || "（无摘要）"}。可在本会话说明批准放行并重试该节点，或说明调整，由项目负责人模型调用 cluster_user_action 提交。`,
      kind: "decision",
      options: [
        { id: "approve", label: "批准并继续", effect: "approve" },
        { id: "revise", label: "调整后重试", effect: "revise" },
        { id: "abandon", label: "放弃", effect: "abandon" },
      ],
      defaultAnswer: null,
      reversible: true,
      nodeId: node.id,
      deferredTargets: [node.id],
      deferral: true,
    });
    questionId = asked?.question?.id || null;
    if (!asked?.ok) engine.logger(`campaign ${campaign.id} node ${node.id} awaiting-human 问题创建失败：${asked?.error || "unknown"}`);
  }
  engine.persist(campaign, "node.awaiting-human", { nodeId: node.id, summary, questionId });
}

/** 失败出口分发：团队治理违规 > owner 失活 > 可重试 > 终态失败。 */
function handleFailedOutcome(engine, campaign, node, outcome, classified) {
  const retryLimit = campaign.policy?.retryLimit ?? 1;
  node.error = outcome.error || node.result.error || "node failed";
  if (classified.teamGovernanceFailed) {
    handleTeamGovernanceFailure(engine, campaign, node, outcome);
    return;
  }
  if (engine.ownerUnavailableOutcome(outcome)) {
    handleOwnerUnavailableFailure(engine, campaign, node, outcome);
    return;
  }
  if (node.attempts <= retryLimit) {
    handleRetryableFailure(engine, campaign, node);
    return;
  }
  handleTerminalFailure(engine, campaign, node, retryLimit);
}

/** 团队治理违规：不自动重试，直接 failed + NODE_FAILED 进人工出口。 */
function handleTeamGovernanceFailure(engine, campaign, node, outcome) {
  // W68：受管 lead 团队治理违规（超员 / 成员裁剪失败 / lead 已关闭仍派生等）不可自动重试：
  // 普通 retry 会用新会话、新团队把同一违规反复放大。
  if (!String(node.error).includes("team_governance_failed")) {
    node.error = node.error ? `${node.error}; team_governance_failed` : "team_governance_failed";
  }
  const violationCodes = [...new Set((Array.isArray(outcome.teamViolationCodes) ? outcome.teamViolationCodes : [])
    .map((item) => String(item || "").trim()).filter(Boolean))];
  const teamSummary = projectTeam(node.team) || (outcome.team ? projectTeam(outcome.team) : null);
  node.failureCode = "team_governance_failed";
  if (node.result) node.result.failureCode = "team_governance_failed";
  settleAttempt(node, { status: "failed", error: node.error, at: engine.isoNow() });
  if (node.kind === "unit") {
    const unit = campaign.units.find((u) => u.id === node.id);
    if (unit) {
      unit.status = "failed";
      unit.producerEnded = true;
    }
  }
  engine.blockCampaign(campaign, {
    code: BLOCK_CODES.NODE_FAILED,
    reason: `节点 ${node.id} 团队治理违规（team_governance_failed，不自动重试）：${node.error}`,
    nodeId: node.id,
    evidence: {
      attempts: node.attempts,
      failureCode: "team_governance_failed",
      teamViolationCodes: violationCodes,
      retryable: false,
      noAutoRetry: true,
      ...(teamSummary ? { team: teamSummary } : {}),
    },
    kind: "node.failed",
    payload: {
      nodeId: node.id,
      error: node.error,
      failureCode: "team_governance_failed",
      teamViolationCodes: violationCodes,
      retryable: false,
      noAutoRetry: true,
      ...(teamSummary ? { team: teamSummary } : {}),
      ...(node.nodeSurfaceFailure ? { nodeSurfaceFailure: node.nodeSurfaceFailure } : {}),
    },
  });
}

/** owner 失活：结构性缺人，不消耗重试额度，直接停批并指路 reassign。 */
function handleOwnerUnavailableFailure(engine, campaign, node, outcome) {
  // 0007 §3 P1：owner 失活属于结构性缺人，不是节点内容失败；重试只会再次命中
  // 同一空目标，因此不消耗重试额度，直接停批并指路 reassign。
  const hints = [...new Set([
    "在面板把监工/owner 换到仍存活的会话",
    ...(Array.isArray(outcome.fixHints) ? outcome.fixHints.map(String) : []),
    "换绑成功后由接手的项目负责人继续该节点",
  ])].slice(0, 8);
  settleAttempt(node, { status: "failed", error: node.error, at: engine.isoNow() });
  if (node.kind === "unit") {
    const unit = campaign.units.find((u) => u.id === node.id);
    if (unit) {
      unit.status = "failed";
      unit.producerEnded = true;
    }
  }
  engine.blockCampaign(campaign, {
    code: BLOCK_CODES.OWNER_UNAVAILABLE,
    reason: `节点 ${node.id} 派发失败（owner_unavailable）：${node.error}`,
    nodeId: node.id,
    evidence: {
      code: outcome.code || "owner_unavailable",
      attempts: node.attempts,
      retryable: outcome.retryable === true,
      fatal: outcome.fatal === true,
      hints,
    },
    kind: "node.failed",
    payload: { nodeId: node.id, error: node.error, code: outcome.code || "owner_unavailable", retryable: false },
    fixHints: hints,
  });
}

/** 可重试失败：退回 pending 并记 node.retry。 */
function handleRetryableFailure(engine, campaign, node) {
  const attemptError = node.error;
  // W70-1：本次 failed attempt 的旧错入 attempt.lastError/retryHistory，当前 error 清空。
  settleAttempt(node, { status: "pending", at: engine.isoNow() });
  node.retryPending = true;
  engine.persist(campaign, "node.retry", {
    nodeId: node.id,
    attempts: node.attempts,
    error: attemptError,
  });
}

/** 终态失败：settle failed、同步 unit 状态并整单停批。 */
function handleTerminalFailure(engine, campaign, node, retryLimit) {
  settleAttempt(node, { status: "failed", error: node.error, at: engine.isoNow() });
  if (node.kind === "unit") {
    const unit = campaign.units.find((u) => u.id === node.id);
    if (unit) {
      unit.status = "failed";
      unit.producerEnded = true;
    }
  }
  engine.blockCampaign(campaign, {
    code: BLOCK_CODES.NODE_FAILED,
    reason: `节点 ${node.id} 失败：${node.error}`,
    nodeId: node.id,
    evidence: {
      attempts: node.attempts,
      retryLimit,
    },
    kind: "node.failed",
    payload: {
      nodeId: node.id,
      error: node.error,
      cause: node.error,
      ...(node.team ? { team: node.team } : {}),
      ...(node.nodeSurfaceFailure ? { nodeSurfaceFailure: node.nodeSurfaceFailure } : {}),
    },
  });
}

/** 完成路径：取消后的迟到结果单独处理；否则写 completed 并触发 kind 专属后续。 */
async function handleCompletedOutcome(engine, campaign, node, outcome, started) {
  // J：cancel/abandon 之后 runner 才返回的迟到结果不得再写 node.completed。
  if (campaign.status === "cancelled" || campaign.cancelledAt || campaign.abandoning) {
    engine.recordDiscardedOutcome(campaign, node, outcome, started.attemptRecord, {
      guardReason: "cancelled",
      detail: { source: "final_cancel_guard", freshStatus: campaign.status || null },
    });
    if (engine.canTransition("node", node.status, "cancelled")) {
      if (node.attemptId === started.attemptIdAtStart) {
        settleAttempt(node, { status: "cancelled", at: engine.isoNow() });
      }
      node.cancelledAt = engine.isoNow();
      node.cancelledReason = campaign.cancelReason || "campaign cancelled";
      engine.persist(campaign, "node.cancelled", { nodeId: node.id, late: true });
    }
    return;
  }
  // W70-1：成功终态单写——当前 error 清空，旧错入 lastError/retryHistory。
  settleAttempt(node, { status: "completed", at: engine.isoNow() });
  if (node.kind === "unit") {
    markUnitSubmitted(engine, campaign, node);
    const firstUnitId = campaign.nodes.find((n) => n.kind === "unit")?.id;
    if (maybeApplyCanary(engine, campaign, node, outcome, firstUnitId)) return;
  }
  engine.persist(campaign, "node.completed", {
    nodeId: node.id,
    kind: node.kind,
    summary: node.result.summary,
    hash: node.result.hash,
    sessionId: node.sessionId,
    tokens: node.tokens,
    nodeSurface: node.nodeSurface || null,
    ...(node.nodeSurfaceWindow ? { nodeSurfaceWindow: node.nodeSurfaceWindow } : {}),
    ...(node.team ? { team: node.team } : {}),
    ...(node.nativeSessionTitle ? { nativeSessionTitle: node.nativeSessionTitle } : {}),
  });
  // W67 B1：修复反馈只作用于本轮重开的 producer；完成后清掉，后续 retry/人工操作不重复注入。
  if (node.kind === "unit") node.fixFeedback = null;
  if (node.kind === "cell") engine.applyCellAcceptance(campaign, node);
  if (node.kind === "verify") await engine.applyVerification(campaign, node);
  if (node.kind === "audit") engine.applyAudit(campaign, node);
}

/** unit 完成：标记 submitted 与证据完整度。 */
function markUnitSubmitted(engine, campaign, node) {
  const unit = campaign.units.find((u) => u.id === node.id);
  if (!unit) return;
  unit.status = "submitted";
  unit.producerEnded = true;
  unit.evidenceComplete = evidenceComplete(node);
  unit.submittedAt = engine.isoNow();
}

/** canary 轻量验收：通过则继续，拒绝则整单停批并返回 true。 */
function maybeApplyCanary(engine, campaign, node, outcome, firstUnitId) {
  if (!engine.canaryActive(campaign) || campaign.canaryDone || node.id !== firstUnitId) return false;
  const canary = engine.canaryLightAcceptance(campaign, node, outcome);
  node.canary = canary;
  if (canary.ok) {
    campaign.canaryDone = true;
    engine.persist(campaign, "canary.passed", { nodeId: node.id, tokens: node.tokens, canary });
    return false;
  }
  campaign.canaryBlocked = true;
  engine.blockCampaign(campaign, {
    code: BLOCK_CODES.CANARY_REJECTED,
    reason: `canary 轻量验收未通过：${canary.reasons.join("；")}`,
    nodeId: node.id,
    evidence: { canary },
    kind: "canary.blocked",
    payload: { nodeId: node.id, canary },
  });
  return true;
}
