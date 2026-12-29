/**
 * project-owner-conversation.js — 项目负责人理解用户意图后执行人工动作的调度层。
 *
 * 不再从人类文本猜关键字：由项目负责人模型在工具调用里提交结构化 action 与
 * intent（对用户本轮消息的转述），engine 只核验“本轮确有宿主原生用户消息”
 * 并记录消息 id / rpcId；目标歧义、缺参数一律拒绝。
 *
 * 纯 schema 归一与调度（无独立状态、无 I/O），测试可直接驱动真实 engine。
 */

/** cluster_user_action 的 action 枚举；顺序固定，便于 schema 与测试一致。 */
export const PROJECT_OWNER_USER_ACTION_NAMES = Object.freeze([
  "approve", "approve_scope", "answer", "ack_report",
  "accept_delivery", "reject_delivery",
  "pause", "resume_campaign", "cancel", "retry", "archive", "unarchive", "abandon",
  "reject_challenge", "add_constraint", "adjust_budget", "capacity", "project_parallelism",
  "model_tier", "model_clear", "reset_values", "reset_rules",
]);

const USER_ACTION_NAME_SET = new Set(PROJECT_OWNER_USER_ACTION_NAMES);
const USER_ACTION_TEXT_LIMITS = Object.freeze({
  intent: 1000, taskId: 200, gate: 200, requestId: 200, reportId: 200, questionId: 200,
  challengeId: 200, answer: 4000, scope: 4000, reason: 2000, text: 8000, model: 300, workspaceId: 300,
});

function cleanUserActionString(value, max) {
  return typeof value === "string" ? value.trim().slice(0, max) : "";
}

function stringArg(args, name, { required = false } = {}) {
  const raw = args?.[name];
  if (raw !== undefined && raw !== null && typeof raw !== "string") {
    return { error: `${name}_invalid` };
  }
  const value = cleanUserActionString(raw, USER_ACTION_TEXT_LIMITS[name] || 1000);
  if (!value && required) return { error: `${name}_required` };
  return { value: value || null };
}

function integerArg(args, name, { required = false, min = 0, max = Number.MAX_SAFE_INTEGER } = {}) {
  const raw = args?.[name];
  if (raw === undefined || raw === null || raw === "") {
    return required ? { error: `${name}_required` } : { value: null };
  }
  if (!Number.isSafeInteger(raw) || raw < min || raw > max) return { error: `${name}_invalid` };
  return { value: raw };
}

function userActionError(code, detail = null) {
  return {
    ok: false, code, status: 422,
    error: detail || `用户动作参数无效：${code}`,
  };
}

function actionFail(code, detail = null) {
  const error = new Error(code);
  error.actionError = true;
  error.detail = detail;
  throw error;
}

function userActionReader(args) {
  const take = (name, options) => {
    const result = stringArg(args, name, options);
    if (result.error) actionFail(result.error);
    return result.value;
  };
  const takeInt = (name, options) => {
    const result = integerArg(args, name, options);
    if (result.error) actionFail(result.error);
    return result.value;
  };
  return { take, takeInt };
}

function buildApprovalCommand(action, { take }) {
  const taskId = take("taskId");
  const gate = take("gate");
  const requestId = take("requestId");
  const scope = take("scope") || (action === "approve_scope" ? take("text") : null);
  const target = taskId || requestId || gate || null;
  if (action === "approve_scope" && !scope) actionFail("scope_required", "approve_scope 必须提供 scope（批准范围）");
  if (action === "approve_scope" && !target) {
    actionFail("target_required", "approve_scope 需要 taskId、requestId 或 gate 指定待批目标");
  }
  return {
    action: scope ? "approve_scope" : "approve",
    target, gate,
    ...(scope ? { text: scope } : {}),
  };
}

function buildQuestionCommand(action, { take }) {
  if (action === "answer") {
    return { action, target: take("questionId"), answer: take("answer", { required: true }) };
  }
  if (action === "ack_report") return { action, target: take("reportId") };
  if (action === "accept_delivery") return { action, target: take("taskId") };
  const reason = take("reason");
  return { action, target: take("taskId"), ...(reason ? { reason } : {}) };
}

function buildCampaignControlCommand(action, { take }) {
  if (action === "reject_challenge") {
    const target = take("challengeId") || take("requestId") || null;
    if (!target) actionFail("challengeId_required", "reject_challenge 需要 challengeId（变更单 id）");
    return { action, target };
  }
  if (action === "add_constraint") {
    return { action, target: take("taskId"), text: take("text", { required: true }) };
  }
  const reason = take("reason");
  return { action, target: take("taskId"), ...(reason ? { reason } : {}) };
}

function buildConfigCommand(action, { take, takeInt }) {
  if (action === "adjust_budget") {
    const maxTotalTokens = takeInt("maxTotalTokens", { min: 0 });
    const maxWallMs = takeInt("maxWallMs", { min: 1 });
    if (maxTotalTokens === null && maxWallMs === null) {
      actionFail("budget_fields_required", "adjust_budget 需要 maxTotalTokens 或 maxWallMs");
    }
    const reason = take("reason");
    return {
      action, target: take("taskId"),
      fields: {
        ...(maxTotalTokens !== null ? { maxTotalTokens: maxTotalTokens === 0 ? null : maxTotalTokens } : {}),
        ...(maxWallMs !== null ? { maxWallMs } : {}),
      },
      ...(reason ? { reason } : {}),
    };
  }
  if (action === "capacity") {
    return { action, effectiveK: takeInt("effectiveK", { required: true, min: 1, max: 4096 }) };
  }
  if (action === "project_parallelism") {
    return {
      action, workspaceId: take("workspaceId", { required: true }),
      limit: takeInt("limit", { required: true, min: 1 }),
    };
  }
  if (action === "model_tier") {
    const model = take("model", { required: true });
    return { action, target: model, tier: takeInt("tier", { required: true, min: 1, max: 3 }) };
  }
  return { action, target: take("model", { required: true }) };
}

function buildResetCommand(action) {
  return { action };
}

const ACTION_BUILDERS = {
  approve: buildApprovalCommand,
  approve_scope: buildApprovalCommand,
  answer: buildQuestionCommand,
  ack_report: buildQuestionCommand,
  accept_delivery: buildQuestionCommand,
  reject_delivery: buildQuestionCommand,
  pause: buildCampaignControlCommand,
  resume_campaign: buildCampaignControlCommand,
  cancel: buildCampaignControlCommand,
  retry: buildCampaignControlCommand,
  archive: buildCampaignControlCommand,
  unarchive: buildCampaignControlCommand,
  abandon: buildCampaignControlCommand,
  reject_challenge: buildCampaignControlCommand,
  add_constraint: buildCampaignControlCommand,
  adjust_budget: buildConfigCommand,
  capacity: buildConfigCommand,
  project_parallelism: buildConfigCommand,
  model_tier: buildConfigCommand,
  model_clear: buildConfigCommand,
  reset_values: buildResetCommand,
  reset_rules: buildResetCommand,
};

/**
 * 将模型提交的结构化工具参数归一为 dispatcher 可执行的 command。
 * 不解释自由文本；intent 只作为审计转述，不参与目标/动作推断。
 */
export function buildProjectOwnerUserAction(args) {
  if (!args || typeof args !== "object" || Array.isArray(args)) {
    return userActionError("action_args_invalid");
  }
  const action = cleanUserActionString(args.action, 64);
  if (!USER_ACTION_NAME_SET.has(action)) {
    return userActionError(action ? "unsupported_user_action" : "action_required", action ? `不支持的用户动作：${action}` : null);
  }
  const intent = stringArg(args, "intent", { required: true });
  if (intent.error) return userActionError(intent.error, "intent 必填：请用一句话转述你理解到的用户本轮意图");
  const builder = ACTION_BUILDERS[action];
  try {
    return { ok: true, command: builder(action, userActionReader(args)) };
  } catch (error) {
    if (error && error.actionError) return userActionError(error.message, error.detail || null);
    throw error;
  }
}

// ---------------------------------------------------------------------------
// 执行层：只调用真实 engine 方法；所有选中目标都限定在本项目负责人会话范围内。
// ---------------------------------------------------------------------------

function workspaceIdOf(engine, campaign) {
  try {
    if (typeof engine.workspaceIdOf === "function") return engine.workspaceIdOf(campaign) || null;
  } catch {}
  return campaign?.workspaceId || campaign?.workspace?.id || null;
}

function ownerCampaigns(engine, sessionId, activeProjectOwners) {
  const primaryWorkspaces = new Set();
  const activeWorkspaces = new Set();
  for (const owner of Array.isArray(activeProjectOwners) ? activeProjectOwners : []) {
    const ws = typeof owner?.workspaceId === "string" ? owner.workspaceId : "";
    if (!ws) continue;
    activeWorkspaces.add(ws);
    if (owner?.role !== "temp") primaryWorkspaces.add(ws);
  }
  let summaries = [];
  try { summaries = engine.store?.listCampaigns?.() || []; } catch { summaries = []; }
  const out = [];
  const seen = new Set();
  for (const summary of Array.isArray(summaries) ? summaries : []) {
    const id = summary?.id;
    if (typeof id !== "string" || !id || seen.has(id)) continue;
    seen.add(id);
    let campaign = null;
    try { campaign = engine.store.getCampaign(id); } catch { campaign = null; }
    if (!campaign) campaign = summary;
    if (!campaign) continue;
    const ownerSessions = [
      campaign.supervisor?.sessionId, campaign.owner?.sessionId, campaign.singleInterface?.sessionId,
    ].filter((value) => typeof value === "string" && value);
    const ws = workspaceIdOf(engine, campaign);
    const ownedBySession = ownerSessions.includes(sessionId);
    const ownedByWorkspace = Boolean(ws && primaryWorkspaces.has(ws));
    const activeWorkspace = Boolean(ws && activeWorkspaces.has(ws));
    if (ownedBySession || ownedByWorkspace || (activeWorkspace && ownerSessions.length === 0)) out.push(campaign);
  }
  return out;
}

function campaignError(action, code, extra = {}) {
  return {
    ok: false,
    code,
    status: code.endsWith("ambiguous") ? 409 : code.endsWith("not_found") || code === "not_found" ? 404 : 422,
    error: `无法执行 ${action}：${code}`,
    ...extra,
  };
}

function resolveApproval(candidates, target, gate = null) {
  const scoped = gate
    ? candidates.filter(({ approval }) => approval.gate === gate || approval.action === `gate.${gate}`)
    : candidates;
  if (!target) return scoped.length === 1 ? { item: scoped[0] } : { error: scoped.length ? "target_ambiguous" : "not_found" };
  const matches = scoped.filter(({ campaign, approval }) => (
    campaign.id === target
    || approval.requestId === target
    || approval.grantId === target
    || approval.gate === target
    || approval.action === target
    || approval.action === `gate.${target}`
  ));
  if (matches.length === 1) return { item: matches[0] };
  return { error: matches.length ? "target_ambiguous" : "target_not_found" };
}

function replayResult(result, extra = {}) {
  return { ...(result && typeof result === "object" ? result : {}), ...extra };
}

function buildConversationContext(engine, { sessionId, message, activeProjectOwners, actor }) {
  const campaigns = ownerCampaigns(engine, sessionId, activeProjectOwners);
  const active = campaigns.filter((campaign) => !campaign.archived && campaign.status !== "archived");
  const nonTerminal = active.filter((campaign) => !["completed", "cancelled"].includes(campaign.status));
  const archivable = active.filter((campaign) => (
    ["blocked", "paused", "completed", "cancelled", "delivered", "accepted", "rejected"].includes(campaign.status)
    && !campaign.archived
  ));
  const archived = campaigns.filter((campaign) => Boolean(campaign.archived) || campaign.status === "archived");
  return {
    sessionId, message, activeProjectOwners, actor,
    messageId: message?.id || null,
    campaigns, active, nonTerminal, archivable, archived,
  };
}

function pickOne(items, target, keyOf) {
  if (!target) {
    if (items.length === 1) return { item: items[0] };
    return { error: items.length ? "target_ambiguous" : "not_found" };
  }
  const matches = items.filter((item) => keyOf(item) === target);
  if (matches.length === 1) return { item: matches[0] };
  return { error: matches.length ? "target_ambiguous" : "target_not_found" };
}

function collectPendingApprovals(engine, campaigns) {
  const pending = [];
  for (const campaign of campaigns) {
    for (const approval of Array.isArray(campaign.approvals) ? campaign.approvals : []) {
      if (approval?.state !== "pending") continue;
      if (Number.isFinite(approval.expiresAt) && approval.expiresAt <= engine.nowMs()) continue;
      pending.push({ campaign, approval });
    }
  }
  return pending;
}

function findChallenge(engine, target) {
  if (!target || typeof engine.ackChallenge !== "function") return null;
  if (/^ch_[0-9a-f]{16}$/i.test(target)) return { id: target };
  try {
    const item = (engine.challenges?.list?.() || []).find((challenge) => challenge.requestId === target);
    return item ? { id: item.id } : null;
  } catch {
    return null;
  }
}

async function acknowledgeChallenge(engine, targetId, ctx) {
  const result = await engine.ackChallenge({ orderId: targetId, messageId: ctx.messageId, actor: ctx.actor });
  return replayResult(result, { challengeId: targetId });
}

async function handleApprove(engine, command, ctx) {
  if (command.action === "reject_challenge") {
    const challenge = findChallenge(engine, command.target);
    return challenge ? acknowledgeChallenge(engine, challenge.id, ctx) : campaignError("challenge_reject", "target_not_found");
  }
  const pending = collectPendingApprovals(engine, ctx.campaigns);
  const chosen = resolveApproval(pending, command.target, command.gate || null);
  if (chosen.item) {
    const { campaign, approval } = chosen.item;
    const result = engine.approve(campaign.id, { actor: ctx.actor });
    return replayResult(result, { campaignId: campaign.id, requestId: approval.requestId, gate: approval.gate || null });
  }
  if (chosen.error === "target_not_found" && command.target) {
    const challenge = findChallenge(engine, command.target);
    if (challenge) return acknowledgeChallenge(engine, challenge.id, ctx);
  }
  return campaignError("approve", chosen.error);
}

function collectAckReports(campaigns) {
  const reports = [];
  for (const campaign of campaigns) {
    for (const report of Array.isArray(campaign.reports) ? campaign.reports : []) {
      if (!report) continue;
      const actionable = report.ackState === "unacked" || report.ackState === "gate-blocked" || report.ackState == null;
      if (!actionable) continue;
      if (!(report.requiresAck === true || report.kind === "p0" || report.kind === "decision")) continue;
      reports.push({ campaign, report });
    }
  }
  return reports;
}

function handleAckReport(engine, command, ctx) {
  if (command.target) {
    for (const campaign of ctx.campaigns) {
      const report = (campaign.reports || []).find((item) => item?.id === command.target);
      if (!report || report.ackState !== "acked") continue;
      const result = engine.ackReport(campaign.id, report.id, ctx.actor, { via: "conversation", messageId: ctx.messageId });
      return replayResult(result, { campaignId: campaign.id, reportId: report.id, alreadyAcked: true });
    }
  }
  const reports = collectAckReports(ctx.campaigns);
  const chosen = pickOne(reports, command.target, (item) => item.report.id);
  if (!chosen.item) return campaignError("ack_report", chosen.error);
  const { campaign, report } = chosen.item;
  const result = engine.ackReport(campaign.id, report.id, ctx.actor, { via: "conversation", messageId: ctx.messageId });
  return replayResult(result, { campaignId: campaign.id, reportId: report.id });
}

function collectOpenQuestions(campaigns) {
  const questions = [];
  for (const campaign of campaigns) {
    for (const question of Array.isArray(campaign.questions) ? campaign.questions : []) {
      if (question?.state === "open") questions.push({ campaign, question });
    }
  }
  return questions;
}

function handleAnswer(engine, command, ctx) {
  const questions = collectOpenQuestions(ctx.campaigns);
  const chosen = pickOne(questions, command.target, (item) => item.question.id);
  if (!chosen.item) return campaignError("answer", chosen.error);
  const { campaign, question } = chosen.item;
  const result = engine.answerQuestion(campaign.id, question.id, {
    answer: command.answer, by: ctx.actor.principalId, actor: ctx.actor,
  });
  return replayResult(result, { campaignId: campaign.id, questionId: question.id });
}

function handleApproveScope(engine, command, ctx) {
  const pending = collectPendingApprovals(engine, ctx.campaigns);
  const chosen = resolveApproval(pending, command.target, command.gate || null);
  if (!chosen.item) return campaignError("approve_scope", chosen.error);
  const { campaign, approval } = chosen.item;
  const result = engine.approve(campaign.id, { actor: ctx.actor, scope: command.text });
  return replayResult(result, {
    campaignId: campaign.id, requestId: approval.requestId, scope: command.text,
    ...(approval.gate ? { gate: approval.gate } : {}),
  });
}

async function handleDelivery(engine, command, ctx) {
  const delivered = ctx.campaigns.filter((campaign) => campaign.delivery?.state === "delivered");
  if (command.action === "accept_delivery") {
    const chosen = pickOne(delivered, command.target, (campaign) => campaign.id);
    if (!chosen.item) return campaignError("accept_delivery", chosen.error);
    const result = await engine.acceptDelivery({ campaignId: chosen.item.id, actor: ctx.actor });
    return replayResult(result, { campaignId: chosen.item.id });
  }
  const chosen = pickOne(delivered, command.target, (campaign) => campaign.id);
  if (!chosen.item) return campaignError("reject_delivery", chosen.error);
  const reason = command.reason || null;
  const result = await engine.rejectDelivery({ campaignId: chosen.item.id, actor: ctx.actor, reason });
  return replayResult(result, { campaignId: chosen.item.id, ...(reason ? { reason } : {}) });
}

function handlePause(engine, command, ctx) {
  const candidates = ctx.active.filter((campaign) => campaign.status !== "paused");
  const chosen = pickOne(candidates, command.target, (campaign) => campaign.id);
  if (!chosen.item) return campaignError("pause", chosen.error);
  return replayResult(engine.pause(chosen.item.id, { actor: ctx.actor }), { campaignId: chosen.item.id });
}

function handleResumeCampaign(engine, command, ctx) {
  const candidates = ctx.active.filter((campaign) => campaign.status === "paused");
  const chosen = pickOne(candidates, command.target, (campaign) => campaign.id);
  if (!chosen.item) return campaignError("resume_campaign", chosen.error);
  return replayResult(engine.resume(chosen.item.id, { actor: ctx.actor }), { campaignId: chosen.item.id });
}

function handleCancel(engine, command, ctx) {
  const chosen = pickOne(ctx.nonTerminal, command.target, (campaign) => campaign.id);
  if (!chosen.item) return campaignError("cancel", chosen.error);
  const reason = command.reason || null;
  return replayResult(engine.cancel(chosen.item.id, { actor: ctx.actor, reason }), { campaignId: chosen.item.id, reason });
}

function handleRetry(engine, command, ctx) {
  const chosen = pickOne(ctx.nonTerminal, command.target, (campaign) => campaign.id);
  if (!chosen.item) return campaignError("retry", chosen.error);
  return replayResult(engine.retryCampaign(chosen.item.id, { actor: ctx.actor }), { campaignId: chosen.item.id });
}

function handleArchive(engine, command, ctx) {
  const chosen = pickOne(ctx.archivable, command.target, (campaign) => campaign.id);
  if (!chosen.item) return campaignError("archive", chosen.error);
  const reason = command.reason || "";
  return replayResult(
    engine.archiveCampaign(chosen.item.id, { actor: ctx.actor, reason }),
    { campaignId: chosen.item.id },
  );
}

function handleUnarchive(engine, command, ctx) {
  const chosen = pickOne(ctx.archived, command.target, (campaign) => campaign.id);
  if (!chosen.item) return campaignError("unarchive", chosen.error);
  const reason = command.reason || "";
  return replayResult(
    engine.unarchiveCampaign(chosen.item.id, { actor: ctx.actor, reason }),
    { campaignId: chosen.item.id },
  );
}

function handleAbandon(engine, command, ctx) {
  const chosen = pickOne(ctx.nonTerminal, command.target, (campaign) => campaign.id);
  if (!chosen.item) return campaignError("abandon", chosen.error);
  const reason = command.reason || "";
  return replayResult(
    engine.abandonCampaign(chosen.item.id, { actor: ctx.actor, reason, confirmed: false }),
    { campaignId: chosen.item.id },
  );
}

async function handleAddConstraint(engine, command, ctx) {
  const chosen = pickOne(ctx.active, command.target, (campaign) => campaign.id);
  if (!chosen.item) return campaignError("add_constraint", chosen.error);
  const result = await engine.addConstraints(chosen.item.id, [command.text], { actor: ctx.actor, source: "human" });
  return replayResult(result, { campaignId: chosen.item.id });
}

function handleAdjustBudget(engine, command, ctx) {
  const chosen = pickOne(ctx.active, command.target, (campaign) => campaign.id);
  if (!chosen.item) return campaignError("adjust_budget", chosen.error);
  const result = engine.adjustBudget(
    chosen.item.id,
    { ...command.fields, reason: command.reason || "人类在项目负责人会话确认调整预算" },
    { actor: ctx.actor },
  );
  return replayResult(result, { campaignId: chosen.item.id });
}

function handleCapacity(engine, command, ctx) {
  return replayResult(engine.setCapacity({ effectiveK: command.effectiveK, actor: ctx.actor }));
}

async function handleProjectParallelism(engine, command, ctx) {
  const result = await engine.setProjectParallelism({
    workspaceId: command.workspaceId, limit: command.limit, actor: ctx.actor,
  });
  return replayResult(result);
}

function findCatalogModel(engine, input) {
  return (engine.catalog || []).find((item) => item?.label === input || item?.model === input) || null;
}

async function handleModelTier(engine, command, ctx) {
  const model = findCatalogModel(engine, command.target);
  if (!model) return campaignError("model_tier", "target_not_found", { detail: `模型不在当前目录：${command.target}` });
  const existing = engine.overrides?.models?.[model.label] || {};
  const result = await engine.saveModelOverrides({ models: { [model.label]: { ...existing, tier: command.tier } } });
  return { ok: true, action: "model_tier", model: model.label, tier: command.tier, overrides: result };
}

async function handleModelClear(engine, command, ctx) {
  if (!command.target) return campaignError("model_clear", "target_required");
  const model = findCatalogModel(engine, command.target);
  const key = model?.label || command.target;
  const known = Boolean(model) || Object.prototype.hasOwnProperty.call(engine.overrides?.models || {}, key);
  if (!known) return campaignError("model_clear", "target_not_found", { detail: `模型不在当前目录或覆盖表中：${key}` });
  const result = await engine.saveModelOverrides({ models: { [key]: null } });
  return { ok: true, action: "model_clear", model: key, overrides: result };
}

function handleResetValues(engine, command, ctx) {
  return replayResult(engine.resetValues({ actor: ctx.actor }));
}

function handleResetRules(engine, command, ctx) {
  return replayResult(engine.resetStandingRules({ actor: ctx.actor }));
}

const ACTION_HANDLERS = {
  approve: handleApprove,
  reject_challenge: handleApprove,
  ack_report: handleAckReport,
  answer: handleAnswer,
  approve_scope: handleApproveScope,
  accept_delivery: handleDelivery,
  reject_delivery: handleDelivery,
  pause: handlePause,
  resume_campaign: handleResumeCampaign,
  cancel: handleCancel,
  retry: handleRetry,
  archive: handleArchive,
  unarchive: handleUnarchive,
  abandon: handleAbandon,
  add_constraint: handleAddConstraint,
  adjust_budget: handleAdjustBudget,
  capacity: handleCapacity,
  project_parallelism: handleProjectParallelism,
  model_tier: handleModelTier,
  model_clear: handleModelClear,
  reset_values: handleResetValues,
  reset_rules: handleResetRules,
};

/**
 * 执行已解析指令。抛错不外泄：调用方据返回的 ok 判断，状态方法自身仍 fail-closed。
 * `actor` 必须来自 engine 校验过的原生 user 消息。
 */
export async function executeProjectOwnerConversationCommand(engine, context = {}) {
  const { command, actor } = context;
  if (!command || !actor) return { ok: false, code: "invalid_conversation_command", status: 422, error: "缺少已鉴权的会话消息" };
  if (engine.readOnly || engine.quarantined || engine.disposed) {
    return { ok: false, code: "instance_read_only", status: 503, error: "实例处于只读/隔离/销毁态，拒绝执行会话指令" };
  }
  const handler = ACTION_HANDLERS[command.action];
  if (!handler) return campaignError(command.action, "unsupported_command");
  try {
    const ctx = buildConversationContext(engine, context);
    return await handler(engine, command, ctx);
  } catch (error) {
    engine.logger?.(`project-owner conversation command failed: ${String(error?.message || error).slice(0, 200)}`);
    return { ok: false, code: "command_failed", status: 500, error: String(error?.message || error).slice(0, 200) };
  }
}
