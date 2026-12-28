/**
 * project-owner-conversation.js — 项目负责人原生会话里的真人指令解析与执行。
 *
 * 身份边界：只有 engine 从宿主注入的 source.kind=user + rpcId 消息构造的
 * native actor 才能进入这里；工具参数与 HTTP body 无法伪造。解析只做确定性
 * 全句/前缀匹配，不做语义推断；有歧义时拒绝执行并返回可核对原因。
 *
 * 纯解析与调度（无独立状态、无 I/O），测试可直接驱动真实 engine。
 */

const EDGE_PUNCT = /^[\s，,。.!！?？、…；;：:"'“”‘’]+|[\s，,。.!！?？、…；;：:"'“”‘’]+$/g;

const TARGET_ALIASES = new Set([
  "", "当前", "当前任务", "这个任务", "该任务", "它", "这个", "当前待批", "当前范围", "当前交付",
  "current", "this", "this task", "current task", "current approval",
]);

const ID_LIKE = /^(c\d|c[-_]|ch_|q-|rep-|req-|sess-)/i;

const RULES = [
  // 长词/易混词先于短词。
  { action: "unarchive", keywords: ["解档", "取消归档", "unarchive"], allowNoRest: true, mode: "raw" },
  { action: "abandon", keywords: ["放弃任务", "放弃并归档", "abandon"], allowNoRest: true, mode: "raw" },
  { action: "reject_challenge", keywords: ["拒绝", "否决"], allowNoRest: false, mode: "challenge" },
  { action: "reject_delivery", keywords: ["验收不通过", "拒绝验收", "驳回验收", "拒收", "reject delivery", "reject"], allowNoRest: true, mode: "raw" },
  { action: "accept_delivery", keywords: ["验收通过", "通过验收", "验收合格", "接受交付", "accept delivery"], allowNoRest: true, mode: "target" },
  { action: "ack_report", keywords: ["确认收到", "确认已读", "已读", "ack report", "ack"], allowNoRest: true, mode: "target" },
  { action: "approve", keywords: ["批准", "同意", "放行", "approve"], allowNoRest: true, mode: "target" },
  { action: "approve_scope", keywords: ["调整范围", "批准范围", "按范围批准"], allowNoRest: false, mode: "target_text" },
  { action: "answer", keywords: ["回答", "答复", "选择", "answer", "choose"], allowNoRest: false, mode: "answer" },
  { action: "resume_campaign", keywords: ["恢复任务", "继续任务", "resume task"], allowNoRest: true, mode: "raw" },
  { action: "pause", keywords: ["暂停", "pause"], allowNoRest: true, mode: "raw" },
  { action: "cancel", keywords: ["取消", "终止", "cancel"], allowNoRest: true, mode: "raw" },
  { action: "retry", keywords: ["重试", "retry"], allowNoRest: true, mode: "raw" },
  { action: "archive", keywords: ["归档", "archive"], allowNoRest: true, mode: "raw" },
  { action: "add_constraint", keywords: ["新增约束", "补充约束", "加约束"], allowNoRest: false, mode: "target_text" },
  { action: "adjust_budget", keywords: ["调整预算", "加预算", "调预算"], allowNoRest: false, mode: "budget" },
  { action: "capacity", keywords: ["全局并行度", "设置并行度", "并行度"], allowNoRest: false, mode: "number" },
  { action: "project_parallelism", keywords: ["项目并行度"], allowNoRest: false, mode: "pair" },
  { action: "model_clear", keywords: ["清除模型", "取消模型", "删除模型"], allowNoRest: false, mode: "target" },
  { action: "model_tier", keywords: ["模型强度", "设置模型", "模型"], allowNoRest: false, mode: "model" },
  { action: "reset_values", keywords: ["恢复默认价值观", "重置价值观"], allowNoRest: true, mode: "exact" },
  { action: "reset_rules", keywords: ["恢复默认规则", "恢复默认常驻红线", "重置常驻红线"], allowNoRest: true, mode: "exact" },
];

/** 去掉首尾空白/常见标点，折叠内部连续空白；大小写保留，匹配时按关键字忽略英文大小写。 */
export function normalizeProjectOwnerConversationText(text) {
  if (typeof text !== "string") return "";
  return text.replace(EDGE_PUNCT, "").replace(/\s+/g, " ").trim();
}

function stripLeadingSeparator(rest) {
  return rest.replace(/^[\s:：]+/, "").trim();
}

function normalizedTarget(rest) {
  const value = String(rest || "").trim();
  if (!value) return null;
  return TARGET_ALIASES.has(value.toLowerCase()) || TARGET_ALIASES.has(value) ? null : value;
}

function parseBudgetFields(rest) {
  const parts = String(rest || "").trim().split(/\s+/).filter(Boolean);
  if (parts.length < 2) return null;
  const target = parts[0];
  if (!target || TARGET_ALIASES.has(target.toLowerCase())) return null;
  const fields = {};
  for (const token of parts.slice(1)) {
    const matched = token.match(/^(token|tokens|maxtokens|maxtotaltokens|wall|wallms|maxwallms|墙钟|时间)=(.*)$/i);
    if (!matched) return null;
    const key = matched[1].toLowerCase();
    const raw = matched[2];
    if (key === "token" || key === "tokens" || key === "maxtokens" || key === "maxtotaltokens") {
      if (/^(取消|off|null|none|delete|-)$/i.test(raw)) fields.maxTotalTokens = null;
      else if (/^\d+$/.test(raw) && Number(raw) > 0) fields.maxTotalTokens = Number(raw);
      else return null;
    } else {
      const wall = raw.match(/^(\d+)(s|秒|m|分)?$/i);
      if (!wall || Number(wall[1]) <= 0) return null;
      const unit = String(wall[2] || "s").toLowerCase();
      fields.maxWallMs = Number(wall[1]) * (unit === "m" || unit === "分" ? 60000 : 1000);
    }
  }
  return Object.keys(fields).length ? { target, fields } : null;
}

/**
 * 解析一条项目负责人原生会话文本。不是完整指令（普通聊天、问句、带额外条件的长句）
 * 返回 null；返回对象只描述要试的动作与目标，目标不存在/有歧义由执行层 fail-closed。
 */
export function parseProjectOwnerConversationCommand(text) {
  const normalized = normalizeProjectOwnerConversationText(text);
  if (!normalized) return null;
  const matched = matchRule(normalized);
  return matched ? parseMatchedRule(matched.rule, matched.rest) : null;
}

function matchRule(normalized) {
  const lower = normalized.toLowerCase();
  for (const rule of RULES) {
    for (const keyword of rule.keywords) {
      const kw = keyword.toLowerCase();
      if (!lower.startsWith(kw)) continue;
      // 英文关键字后面必须是空白/冒号/结束；中文关键字允许直接跟冒号。
      if (lower.length > kw.length && !/[\s:：]/.test(lower[kw.length])) continue;
      const rest = stripLeadingSeparator(normalized.slice(keyword.length));
      if (!rule.allowNoRest && !rest) continue;
      return { rule, rest };
    }
  }
  return null;
}

function parseAnswerRest(rest) {
  // 只有问题 ID、没有答案内容时不构成指令，避免把 ID 本身当作答案。
  if (/^q-[0-9a-f]{6,}$/i.test(rest)) return null;
  const q = rest.match(/^(q-[0-9a-f]{6,})\s+(.+)$/i);
  return q
    ? { action: "answer", target: q[1], answer: q[2].trim() }
    : { action: "answer", target: null, answer: rest };
}

function parseTargetTextRest(rule, rest) {
  const parts = rest.split(/\s+/);
  if (parts.length < 2) return null;
  const target = parts.shift();
  if (!target || TARGET_ALIASES.has(target.toLowerCase())) return null;
  return { action: rule.action, target, text: parts.join(" ").trim() };
}

function parseBudgetRest(rule, rest) {
  const parsed = parseBudgetFields(rest);
  return parsed ? { action: rule.action, target: parsed.target, fields: parsed.fields } : null;
}

function parsePairRest(rule, rest, key) {
  const pair = rest.split(/\s+/);
  if (pair.length !== 2 || !/^\d+$/.test(pair[1])) return null;
  return { action: rule.action, [key]: pair[0], [key === "workspaceId" ? "limit" : "tier"]: Number(pair[1]) };
}

function parseMatchedRule(rule, rest) {
  if (rule.mode === "exact") return rest ? null : { action: rule.action };
  if (rule.mode === "challenge") {
    // 变更单回执只接受 ch_<16hex>，避免把普通“拒绝某项”误当回执。
    return /^ch_[0-9a-f]{16}$/i.test(rest) ? { action: rule.action, target: rest } : null;
  }
  if (rule.mode === "raw") return { action: rule.action, raw: rest };
  if (rule.mode === "target") return { action: rule.action, target: normalizedTarget(rest) };
  if (rule.mode === "answer") return parseAnswerRest(rest);
  if (rule.mode === "target_text") return parseTargetTextRest(rule, rest);
  if (rule.mode === "budget") return parseBudgetRest(rule, rest);
  if (rule.mode === "number") {
    return /^\d+$/.test(rest) ? { action: rule.action, effectiveK: Number(rest) } : null;
  }
  if (rule.mode === "pair") return parsePairRest(rule, rest, "workspaceId");
  if (rule.mode === "model") {
    const parts = rest.split(/\s+/);
    return parts.length === 2 && /^[1-3]$/.test(parts[1])
      ? { action: rule.action, target: parts[0], tier: Number(parts[1]) }
      : null;
  }
  return null;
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

function splitTarget(raw) {
  const text = String(raw || "").trim();
  if (!text) return { target: null, remainder: "" };
  const parts = text.split(/\s+/);
  const first = parts.shift();
  return { target: first, remainder: parts.join(" ").trim() };
}

function resolveFromRaw(raw, candidates, { allowUnique = true } = {}) {
  const text = String(raw || "").trim();
  if (!text) {
    if (!allowUnique) return { error: "target_required" };
    if (candidates.length === 1) return { item: candidates[0], remainder: "" };
    return { error: candidates.length ? "target_ambiguous" : "not_found" };
  }
  const { target, remainder } = splitTarget(text);
  const lower = target.toLowerCase();
  if (TARGET_ALIASES.has(lower)) {
    if (!allowUnique) return { error: "target_required" };
    if (candidates.length === 1) return { item: candidates[0], remainder };
    return { error: candidates.length ? "target_ambiguous" : "not_found" };
  }
  const exact = candidates.filter((item) => item?.id === target);
  if (exact.length === 1) return { item: exact[0], remainder };
  if (exact.length > 1) return { error: "target_ambiguous" };
  if (ID_LIKE.test(target)) return { error: "target_not_found" };
  if (!allowUnique) return { error: "target_required" };
  if (candidates.length === 1) return { item: candidates[0], remainder: text };
  return { error: candidates.length ? "target_ambiguous" : "not_found" };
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

function resolveApproval(candidates, target) {
  if (!target) return candidates.length === 1 ? { item: candidates[0] } : { error: candidates.length ? "target_ambiguous" : "not_found" };
  const matches = candidates.filter(({ campaign, approval }) => (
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
  const chosen = resolveApproval(pending, command.target);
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
  const campaign = ctx.campaigns.find((item) => item.id === command.target);
  if (!campaign) return campaignError("approve_scope", "target_not_found");
  const pending = (campaign.approvals || []).find((item) => item?.state === "pending");
  const result = engine.approve(campaign.id, { actor: ctx.actor, scope: command.text });
  return replayResult(result, {
    campaignId: campaign.id, scope: command.text, ...(pending?.gate ? { gate: pending.gate } : {}),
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
  const resolved = resolveFromRaw(command.raw, delivered);
  if (!resolved.item) return campaignError("reject_delivery", resolved.error);
  const reason = resolved.remainder || null;
  const result = await engine.rejectDelivery({ campaignId: resolved.item.id, actor: ctx.actor, reason });
  return replayResult(result, { campaignId: resolved.item.id, ...(reason ? { reason } : {}) });
}

function handlePause(engine, command, ctx) {
  const candidates = ctx.active.filter((campaign) => campaign.status !== "paused");
  const resolved = resolveFromRaw(command.raw, candidates);
  if (!resolved.item) return campaignError("pause", resolved.error);
  return replayResult(engine.pause(resolved.item.id, { actor: ctx.actor }), { campaignId: resolved.item.id });
}

function handleResumeCampaign(engine, command, ctx) {
  const candidates = ctx.active.filter((campaign) => campaign.status === "paused");
  const resolved = resolveFromRaw(command.raw, candidates);
  if (!resolved.item) return campaignError("resume_campaign", resolved.error);
  return replayResult(engine.resume(resolved.item.id, { actor: ctx.actor }), { campaignId: resolved.item.id });
}

function handleCancel(engine, command, ctx) {
  const resolved = resolveFromRaw(command.raw, ctx.nonTerminal);
  if (!resolved.item) return campaignError("cancel", resolved.error);
  const reason = resolved.remainder || null;
  return replayResult(engine.cancel(resolved.item.id, { actor: ctx.actor, reason }), { campaignId: resolved.item.id, reason });
}

function handleRetry(engine, command, ctx) {
  const resolved = resolveFromRaw(command.raw, ctx.nonTerminal);
  if (!resolved.item) return campaignError("retry", resolved.error);
  return replayResult(engine.retryCampaign(resolved.item.id, { actor: ctx.actor }), { campaignId: resolved.item.id });
}

function handleArchive(engine, command, ctx) {
  const resolved = resolveFromRaw(command.raw, ctx.archivable);
  if (!resolved.item) return campaignError("archive", resolved.error);
  const reason = resolved.remainder || "";
  return replayResult(
    engine.archiveCampaign(resolved.item.id, { actor: ctx.actor, reason }),
    { campaignId: resolved.item.id },
  );
}

function handleUnarchive(engine, command, ctx) {
  const resolved = resolveFromRaw(command.raw, ctx.archived);
  if (!resolved.item) return campaignError("unarchive", resolved.error);
  const reason = resolved.remainder || "";
  return replayResult(
    engine.unarchiveCampaign(resolved.item.id, { actor: ctx.actor, reason }),
    { campaignId: resolved.item.id },
  );
}

function handleAbandon(engine, command, ctx) {
  const resolved = resolveFromRaw(command.raw, ctx.nonTerminal);
  if (!resolved.item) return campaignError("abandon", resolved.error);
  const reason = resolved.remainder || "";
  return replayResult(
    engine.abandonCampaign(resolved.item.id, { actor: ctx.actor, reason, confirmed: false }),
    { campaignId: resolved.item.id },
  );
}

async function handleAddConstraint(engine, command, ctx) {
  const target = ctx.active.find((campaign) => campaign.id === command.target);
  if (!target) return campaignError("add_constraint", "target_not_found");
  const result = await engine.addConstraints(target.id, [command.text], { actor: ctx.actor, source: "human" });
  return replayResult(result, { campaignId: target.id });
}

function handleAdjustBudget(engine, command, ctx) {
  const target = ctx.active.find((campaign) => campaign.id === command.target);
  if (!target) return campaignError("adjust_budget", "target_not_found");
  const result = engine.adjustBudget(
    target.id,
    { ...command.fields, reason: "人类在项目负责人会话口述调整预算" },
    { actor: ctx.actor },
  );
  return replayResult(result, { campaignId: target.id });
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
