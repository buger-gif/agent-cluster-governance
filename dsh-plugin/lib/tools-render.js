/**
 * tools-render.js — cluster_task/list/view/start 回执的 campaign 渲染。
 *
 * 从 tools.js 下沉；renderCampaign 由若干按段落拆开的纯渲染 helper 组成，
 * 输出行序/文案与原实现逐字一致。外部仍从 tools.js 导入 renderCampaign。
 */
import { ensureSchemaV2, deriveCampaignState, nodeCurrentError } from "./state-view.js";
import { budgetSummary } from "./budget.js";
import { capacityLine } from "./dispatch-lint.js";
import {
  renderCheckpoint, campaignUnitProgress, reportDeliveryCounts, renderReportDetails, REPORT_READ_MAX,
} from "./tools-common.js";

/** 渲染完整 campaign 或 campaignSummary；两种投影都不能让 filter/数组假设崩溃。 */
export function renderCampaign(rawCampaign, readOptions = {}) {
  if (!rawCampaign || typeof rawCampaign !== "object") return "（campaign 详情不可用）";
  // W70-1：渲染用读时归一的副本——只用当前 block/currentError；旧数据残留字段归入 history 后再投影，不改动权威快照。
  const { campaign, view } = normalizeCampaignForRender(rawCampaign);
  const progress = campaignUnitProgress(campaign);
  const planView = campaign.plan && typeof campaign.plan === "object" ? campaign.plan : null;
  const lines = [
    ...campaignHeaderLines(campaign, view),
    ...campaignViewLines(view),
    ...campaignBudgetLines(campaign),
    ...campaignTopologyLines(campaign),
    ...campaignPresetAuditLines(planView),
    ...campaignDefaultsLines(campaign, planView),
    ...campaignPlanAuditLines(campaign, planView),
    ...campaignAdoptionLines(campaign),
    ...campaignProgressLines(campaign, progress),
    ...campaignNodeLines(campaign),
    ...campaignObservedLines(campaign),
    ...campaignGateLines(campaign),
    ...campaignScorecardLines(campaign, progress),
    ...campaignReportLines(campaign, readOptions),
  ];
  if (campaign.awaitingReason) lines.push(`等待原因：${campaign.awaitingReason}`);
  return lines.join("\n");
}

function normalizeCampaignForRender(rawCampaign) {
  let campaign = rawCampaign;
  let view = null;
  try {
    const normalized = JSON.parse(JSON.stringify(rawCampaign));
    ensureSchemaV2(normalized);
    view = deriveCampaignState(normalized);
    campaign = normalized;
  } catch { view = null; }
  return { campaign, view };
}

function campaignHeaderLines(campaign, view) {
  const lines = [];
  lines.push(`campaign ${campaign.id ?? "-"}`);
  lines.push(`目标：${campaign.objective ?? "-"}`);
  const blocked = view ? view.blocked : (campaign.blocked && typeof campaign.blocked === "object" ? campaign.blocked : null);
  const blockedText = blocked
    ? `（blocked:${blocked.code || "unknown"}${view?.category ? ` · category=${view.category}` : ""} · ${blocked.reason || campaign.blockedReason || "-"}${blocked.nodeId ? ` · node=${blocked.nodeId}` : ""}）`
    : "";
  lines.push(`状态：${campaign.status ?? "-"}${blockedText}`);
  if (campaign.checkpoint && typeof campaign.checkpoint === "object") {
    const checkpointLine = renderCheckpoint(campaign.checkpoint);
    if (checkpointLine) lines.push(checkpointLine);
  }
  return lines;
}

function campaignViewLines(view) {
  if (!view) return [];
  const lines = [];
  if (view.nextAction) lines.push(`下一步：${view.nextAction}${view.nextActions?.length > 1 ? `（可选 ${view.nextActions.join("/")}）` : ""}`);
  lines.push(campaignViewAcceptanceLine(view));
  if (view.canary?.status && view.canary.status !== "none") lines.push(`canary：${view.canary.status}${view.canary.rejected ? "（拒收，不计 node failed）" : ""}`);
  if (view.blockedHistoryCount) lines.push(`历史阻断：${view.blockedHistoryCount} 次 · 最近 cause=${view.blockedHistory[view.blockedHistory.length - 1]?.clearedCause || view.blockedHistory[view.blockedHistory.length - 1]?.cause || "-"}`);
  return lines;
}

function campaignViewAcceptanceLine(view) {
  const acceptance = view.acceptance && typeof view.acceptance === "object" ? view.acceptance : {};
  const acceptanceUnits = acceptance.units && typeof acceptance.units === "object" ? acceptance.units : {};
  const acceptedCount = Number.isFinite(acceptanceUnits.accepted) ? acceptanceUnits.accepted : (Number.isFinite(acceptance.acceptedUnits) ? acceptance.acceptedUnits : 0);
  const totalCount = Number.isFinite(acceptanceUnits.total) ? acceptanceUnits.total : (Number.isFinite(acceptance.totalUnits) ? acceptance.totalUnits : 0);
  const rejectedCount = Array.isArray(acceptanceUnits.rejectedIds) ? acceptanceUnits.rejectedIds.length : (Number.isFinite(acceptance.rejectedUnits) ? acceptance.rejectedUnits : 0);
  const pendingCount = Array.isArray(acceptanceUnits.submittedIds) ? acceptanceUnits.submittedIds.length : (Number.isFinite(acceptance.pendingVerification) ? acceptance.pendingVerification : 0);
  const failedCount = Array.isArray(acceptanceUnits.failedIds) ? acceptanceUnits.failedIds.length : 0;
  let acceptanceLine = `验收（派生）：${acceptedCount}/${totalCount} accepted`;
  if (acceptance.verdict) acceptanceLine += ` · verdict ${acceptance.verdict}`;
  if (acceptedCount !== totalCount) {
    const completedPart = Number.isFinite(acceptance.completedUnits) ? `completed ${acceptance.completedUnits} · ` : "";
    acceptanceLine += ` · completed≠accepted：${completedPart}待验收 ${pendingCount} / 被拒 ${rejectedCount}${failedCount ? ` / 失败 ${failedCount}` : ""}`;
  }
  acceptanceLine += acceptanceVerificationSuffix(acceptance);
  if (view.deliveryGate && view.deliveryGate.ok === false) acceptanceLine += ` · 不可交付（${view.deliveryGate.code}）`;
  acceptanceLine += fixRoundsSuffix(view.fixRounds);
  return acceptanceLine;
}

function acceptanceVerificationSuffix(acceptance) {
  if (acceptance.verificationMode === "lead-self") return " · 独立验收：否（自验完成·非独立验收）";
  if (acceptance.verificationMode === "independent") {
    return acceptance.independent === true && acceptance.verifyPending === false && acceptance.verdict === "passed"
      ? " · 独立验收：已通过"
      : (acceptance.verifyPending ? " · 独立验收：待验证" : " · 独立验收：未通过/未收口");
  }
  if (acceptance.verificationMode === "unspecified") return " · 独立验收：未声明（待验收）";
  return "";
}

function fixRoundsSuffix(fixRounds) {
  if (Number.isFinite(fixRounds)) return ` · 修复轮次 ${fixRounds}`;
  if (fixRounds && typeof fixRounds === "object") return ` · 修复轮次 ${fixRounds.used ?? 0}/${fixRounds.max ?? 0}${fixRounds.exhausted ? "（已耗尽）" : ""}`;
  return "";
}

function campaignBudgetLines(campaign) {
  // W87：token 软预算与 maxWallMs 硬墙分开展示；口径明确区分实时累计与触顶时点快照。
  const rawBudget = campaign.budget && typeof campaign.budget === "object" ? campaign.budget : null;
  const budgetView = rawBudget ? (rawBudget.enabled !== undefined ? rawBudget : budgetSummary(campaign, Date.now())) : null;
  if (!budgetView) return [];
  if (budgetView.enabled === false) return ["预算：未启用（旧快照不追溯；budget_not_enabled）"];
  return [budgetMainLine(budgetView), ...budgetEventLines(budgetView)];
}

function budgetMainLine(budgetView) {
  const spent = budgetView.spent || {};
  const limits = budgetView.limits || {};
  const cov = budgetView.coverage || {};
  const activeSec = Math.max(0, Math.round((spent.activeWallMs || 0) / 1000));
  const limitSec = Math.max(0, Math.round((limits.maxWallMs || 0) / 1000));
  const tokenLimitLabel = limits.maxTotalTokens === null || limits.maxTotalTokens === undefined ? "已取消（仅墙钟硬上限）" : `${limits.maxTotalTokens}（软上限）`;
  return `预算：${budgetView.status || "ok"} · 实时累计毛耗(含 cacheRead；uncachedInput+cacheRead+cacheWrite+output)=${spent.tokens ?? 0} tokens` +
    `（unknown ${spent.unknownReceipts ?? 0} 笔 · 收据覆盖 ${cov.status || "unknown"}）· token 软上限 ${tokenLimitLabel}` +
    ` · 已运行墙钟 ${activeSec}s/${limitSec}s（墙钟硬上限）· 来源 ${budgetView.source || "-"}`;
}

function budgetEventLines(budgetView) {
  const lines = [];
  if (budgetView.hardTrip) {
    const snap = budgetView.hardTrip.spentAtTrip || {};
    lines.push(`预算硬墙：墙钟触发 ${(budgetView.hardTrip.dims || ["wall"]).join("+")}@${budgetView.hardTrip.at}；触顶时点快照 tokens=${snap.tokens ?? "未记录"}（仅历史留证，非当前累计）；硬墙需人类调整（人类可在负责人会话说明，由模型调用 cluster_user_action；或面板）`);
  }
  if (budgetView.softExceeded) {
    const soft = budgetView.softExceeded;
    lines.push(`预算软超限：软超预算·继续中；软上限=${soft.limit ?? "-"}；超限时点快照 tokens=${soft.spentAtTrip?.tokens ?? "未记录"}（非当前累计）；需调整额度请找人类决定（人类可在负责人会话说明，由模型调用 cluster_user_action；或面板）；墙钟硬上限仍会停批`);
  }
  if (budgetView.status === "legacy_blocked") {
    lines.push("历史预算阻断：blocked(budget_exceeded) 未自动恢复；当前公开工具不提供预算恢复/调整动作，需人类复核/决定（墙钟硬阻断不可由 agent 恢复）");
  }
  return lines;
}

function campaignTopologyLines(campaign) {
  const workspace = typeof campaign.workspace === "string"
    ? campaign.workspace
    : campaign.workspace?.path || campaign.workspace?.cwd || "默认";
  // 构型不能只报名字：谁定的（项目负责人/规则）必须一起给人看，否则人类无法判断选型是否合理。
  const decidedBy = campaign.plan?.topologyDecidedBy ?? campaign.topologyDecidedBy;
  const planView = campaign.plan && typeof campaign.plan === "object" ? campaign.plan : null;
  const presetView = planView?.preset && typeof planView.preset === "object" ? planView.preset : null;
  const topologyOwner = decidedBy === "preset" ? `预设 ${presetView?.id || ""}`.trim() : decidedBy === "agent" ? "项目负责人指定" : decidedBy === "rule" ? "规则兜底" : "归属未知";
  const nodeModeLabel = (campaign.policy?.nodeMode || "session") === "subagent" ? "子代理" : "独立会话";
  // W51：宿主无 sessionController 时 session 模式会显式降级 subagent；头部必须如实标注，
  // 不能只报计划执行体，让人误以为节点在独立会话里跑。
  const fallbackCount = (Array.isArray(campaign.nodes) ? campaign.nodes : []).filter((node) => node.executionFallback).length;
  const modeSuffix = fallbackCount
    ? `（宿主无会话服务，${fallbackCount} 个节点已降级子代理）`
    : "";
  const lines = [`拓扑：${campaign.topology ?? "-"}（${topologyOwner}） / 执行体：${nodeModeLabel}${modeSuffix} / 阶段：${campaign.stage ?? "-"} / 工作区：${workspace}`];
  const capacity = capacityLine(campaign);
  if (capacity) lines.push(capacity);
  return lines;
}

function campaignPresetAuditLines(planView) {
  const presetView = planView?.preset && typeof planView.preset === "object" ? planView.preset : null;
  if (presetView) {
    const sources = presetView.applied?.sources && typeof presetView.applied.sources === "object" ? presetView.applied.sources : {};
    const appliedKeys = ["topology", "coupling", "duration", "capacity", "maxParallel", "canary", "verify", "maxFixRounds"];
    const appliedText = appliedKeys.map((key) => presetSourceText(sources, key)).filter(Boolean).join(" · ") || "（无）";
    return [`预设：${presetView.id ?? "-"}@v${presetView.version ?? "-"} · 应用：${appliedText}`];
  }
  if (planView) return ["预设：未使用（显式/默认参数）"];
  return [];
}

function presetSourceText(sources, key) {
  const value = sources[key];
  if (typeof value === "string") return `${key}=${value}`;
  if (value && typeof value === "object") {
    const parts = Object.entries(value).filter(([, item]) => typeof item === "string").map(([name, item]) => `${name}:${item}`);
    return parts.length ? `${key}{${parts.join(", ")}}` : null;
  }
  return null;
}

function campaignDefaultsLines(campaign, planView) {
  if (!planView) return [];
  const lines = [];
  const dv = planView.defaultsVersion;
  lines.push(dv
    ? `默认值：defaultsVersion ${dv}${planView.defaultsVersion !== "legacy" ? "（新默认：capacity 4/4/4/4 · maxParallel 4 · canary true）" : ""}`
    : "默认值：legacy（按快照/旧默认）");
  const canary = planView.canary && typeof planView.canary === "object" ? planView.canary : null;
  if (canary) {
    if (canary.effective) {
      lines.push(`首单元探针：启用（requested=${canary.requested === true} · reason=${canary.reason || "multi_unit"} · u1 先探针，轻验收通过后按有效并发放量）`);
    } else {
      const why = canary.reason === "single_unit"
        ? "单单元：不适用探针，也不做完成时轻验收"
        : canary.reason === "disabled_by_policy" ? "显式关闭（多单元会被告警/拒绝）" : String(canary.reason || "-");
      lines.push(`首单元探针：不适用（requested=${canary.requested === true} · effective=false · reason=${canary.reason || "-"} · ${why}）`);
    }
  } else {
    lines.push(`首单元探针：按旧快照语义（无 plan.canary；policy.canary=${campaign.policy?.canary !== false}）`);
  }
  return lines;
}

function campaignPlanAuditLines(campaign, planView) {
  // 独立验收 + maxFixRounds 来源：max=0 也必须可见，不能静默省略。
  if (!(planView || Number.isInteger(campaign.maxFixRounds))) return [];
  const lines = [];
  const roundsMax = Number.isInteger(planView?.maxFixRounds) ? planView.maxFixRounds
    : (Number.isInteger(campaign.maxFixRounds) ? campaign.maxFixRounds : (planView ? 0 : null));
  const rawSource = planView?.maxFixRoundsSource;
  const sourceLabel = rawSource === "explicit" ? "explicit（显式）"
    : typeof rawSource === "string" && rawSource.startsWith("preset:") ? `${rawSource}（预设默认）`
      : typeof rawSource === "string" && rawSource.startsWith("default:") ? `${rawSource}（默认值）`
        : "legacy（按快照/旧默认）";
  const independent = planView ? (planView.verify === true || (typeof planView.verifyPrompt === "string" && planView.verifyPrompt.trim().length > 0)) : null;
  if (roundsMax !== null) lines.push(`自动修复轮次上限：${roundsMax}（来源：${sourceLabel}）${independent === false || roundsMax === 0 ? " · 不自动修复" : ""}`);
  if (independent === false || roundsMax === 0) {
    lines.push("⚠ 未独立验收 / 不自动修复：本计划 verify 未开启或无独立验收节点，maxFixRounds=0 时不自动重开 producer；如需独立验收+自动修复请显式 verify:true（或使用预设）并给 maxFixRounds>0。");
  } else if (independent === true) {
    lines.push(`独立验收：是（验收被拒时自动修复轮次上限 ${roundsMax}）`);
  } else if (planView) {
    lines.push("独立验收：未要求（不建验收节点；如需独立验收请显式 verify:true 或使用预设）");
  }
  return lines;
}

function campaignAdoptionLines(campaign) {
  const adoption = campaign.adoption && typeof campaign.adoption === "object" ? campaign.adoption : null;
  if (!adoption) return [];
  const by = adoption.attachedBy
    ? `${adoption.attachedBy.kind || "-"}:${adoption.attachedBy.sessionId || "-"}`
    : "-";
  return [`纳管：mode=${adoption.mode || "-"} · 治理起点=${adoption.governedFrom || "-"} · 证据=${adoption.evidenceGrade || "-"} · 纳管前无治理=${adoption.preAttachUngoverned === true} · 纳管人=${by}`];
}

function campaignProgressLines(campaign, progress) {
  const lines = [`单元：${progress.accepted}/${progress.total} accepted`];
  // W67 B1：自动修复轮次投影（旧快照缺字段=0 轮，不额外占一行噪音）。
  const fixSummary = campaign.fixRoundSummary && typeof campaign.fixRoundSummary === "object"
    ? campaign.fixRoundSummary
    : fixRoundSummaryOf(campaign);
  if (fixSummary.maxFixRounds > 0 || fixSummary.usedRounds > 0) lines.push(fixSummaryLine(fixSummary));
  return lines;
}

function fixRoundSummaryOf(campaign) {
  const rounds = Array.isArray(campaign.fixRounds) ? campaign.fixRounds : [];
  const max = Number.isInteger(campaign.maxFixRounds) && campaign.maxFixRounds >= 0 ? campaign.maxFixRounds : 0;
  const last = rounds.length ? rounds[rounds.length - 1] : null;
  return {
    maxFixRounds: max,
    usedRounds: rounds.length,
    activeRound: last && ["fixing", "verifying"].includes(last.status) ? last.round : null,
    status: last ? last.status : "idle",
    exhausted: rounds.some((round) => round?.status === "exhausted"),
    remainingRounds: Math.max(0, max - rounds.length),
    reopenedUnits: Array.isArray(last?.reopenedUnits) ? last.reopenedUnits : [],
  };
}

function fixSummaryLine(fixSummary) {
  const stateLabel = {
    fixing: "修复中", verifying: "复验中", passed: "已通过", rejected: "本轮被拒", exhausted: "已耗尽", idle: "未开启",
  }[fixSummary.status] || fixSummary.status || "未开启";
  const active = fixSummary.activeRound ? ` · 进行中第 ${fixSummary.activeRound} 轮` : "";
  const reopened = Array.isArray(fixSummary.reopenedUnits) && fixSummary.reopenedUnits.length
    ? ` · 重开单元 ${fixSummary.reopenedUnits.join(",")}` : "";
  const exhausted = fixSummary.exhausted ? " · 修复轮次已耗尽（需人工 retry/reverify/cancel）" : "";
  return `自动修复轮次：${fixSummary.usedRounds}/${fixSummary.maxFixRounds}（${stateLabel}${active}${reopened}${exhausted}）`;
}

function campaignNodeLines(campaign) {
  if (Array.isArray(campaign.nodes)) {
    const lines = [];
    for (const node of campaign.nodes) {
      if (!node || typeof node !== "object") continue;
      lines.push(...renderNodeLines(node));
    }
    return lines;
  }
  if (Number.isFinite(campaign.nodes)) return [`节点：${campaign.nodes} 个（摘要投影，不含节点明细）`];
  return [];
}

function renderNodeLines(node) {
  const lines = [];
  const modelName = typeof node.model === "string" ? node.model : node.model?.model || node.model?.id;
  const model = modelName ? `${modelName}${node.model?.tier ? `(tier${node.model.tier})` : ""}` : "未选型";
  const deps = Array.isArray(node.deps) && node.deps.length ? ` deps=${node.deps.join(",")}` : "";
  lines.push(`- [${node.kind || "-"}] ${node.id || "-"} ${node.status || "-"} · ${model}${deps}${node.sessionId ? ` · session=${node.sessionId}` : ""}`);
  const mode = node.actualMode || node.modeUsed || node.sessionMode;
  if (mode) lines.push(`    ↳ 执行体：${node.expectedMode && node.expectedMode !== mode ? `${node.expectedMode}→` : ""}${mode}`);
  // W68：受管 lead 团队（旧节点无这些字段时不输出，保持旧文案不变）。
  const team = node.team && typeof node.team === "object" ? node.team : null;
  lines.push(...renderNodeTeamLines(node, team));
  if (node.result?.summary) lines.push(`    └ ${node.result.summary}`);
  const currentError = nodeCurrentError(node);
  if (currentError) lines.push(`    ! ${currentError}`);
  return lines;
}

function renderNodeTeamLines(node, team) {
  if (!(node.teamRole === "lead" || team)) return [];
  const teamMembers = Array.isArray(team?.members) ? team.members : [];
  const teamViolations = Array.isArray(team?.violations) ? team.violations : [];
  const teamRejected = Array.isArray(team?.rejected) ? team.rejected : [];
  const declared = Number.isInteger(node.teamSize) ? node.teamSize : (team?.teamSize ?? "-");
  const lines = [`    ↳ 受管团队：lead=${node.teamRole === "lead"} · 容量名额 ${teamMembers.length}/${declared} · 状态 ${team?.status || (node.sessionId ? "running" : "-")}${team?.resultStatus ? ` · 结果 ${team.resultStatus}` : ""}${teamViolations.length ? ` · 违规 ${teamViolations.length}` : ""}`];
  if (teamMembers.length) {
    const names = teamMembers.slice(0, 8).map((m) => {
      const used = (m?.tokens?.input || 0) + (m?.tokens?.output || 0);
      return `${m?.subagentId || "-"}(${m?.activity || m?.governance || "-"}${used ? `,${used}tok` : ""})`;
    }).join(" ");
    lines.push(`      成员：${names}${teamMembers.length > 8 ? ` …+${teamMembers.length - 8}` : ""}`);
  }
  if (team?.tokens) {
    const tick = (t) => (Number(t?.input) || 0) + (Number(t?.output) || 0);
    lines.push(`      用量：团队 ${tick(team.tokens)} tok（lead ${tick(team.leadTokens)} + 成员 ${tick(team.memberTokens)}）`);
  }
  if (teamRejected.length) lines.push(`      被拒子代理 ${teamRejected.length} 个：${teamRejected.slice(0, 3).map((r) => `${r?.subagentId || "-"}${r?.code ? `:${r.code}` : ""}`).join(" ")}`);
  if (teamViolations.length) {
    const detail = teamViolations.slice(0, 3).map(teamViolationDetail).join("；");
    lines.push(`      ! 违规：${String(detail).slice(0, 300)}${teamViolations.length > 3 ? ` …+${teamViolations.length - 3}` : ""}`);
  }
  return lines;
}

function teamViolationDetail(v) {
  return typeof v === "string" ? v : `${v?.code || v?.type || "-"}${v?.subagentId ? `@${v.subagentId}` : ""}${v?.message || v?.reason || v?.detail ? `:${v.message || v.reason || v.detail}` : ""}`;
}

function campaignObservedLines(campaign) {
  const observed = Array.isArray(campaign.observedSubagents) ? campaign.observedSubagents : [];
  if (!observed.length) return [];
  const running = observed.filter((item) => item && item.activity === "running").length;
  const governed = observed.filter((item) => item && item.governance === "governed").length;
  const names = observed.slice(0, 5).map((item) => `${item.subagentId || item.id || "-"}:${item.activity || "-"}`).join(" ");
  return [`影子子代理：${observed.length} 个 · 运行中 ${running} · 已升级 ${governed}${names ? ` · ${names}${observed.length > 5 ? " …" : ""}` : ""}`];
}

function campaignGateLines(campaign) {
  const gates = campaign.gates && !Array.isArray(campaign.gates)
    ? Object.values(campaign.gates)
    : (Array.isArray(campaign.gates) ? campaign.gates : []);
  const gateItems = gates.filter((g) => g && typeof g === "object");
  if (!gateItems.length) return [];
  return [`门：${gateItems.map((g) => `${g.id || g.gate}:${g.status || (g.ok === false ? "fail" : g.ok === true ? "ok" : "-")}`).join(" ")}`];
}

function campaignScorecardLines(campaign, progress) {
  const lines = [];
  const scorecard = campaign.scorecard && typeof campaign.scorecard === "object" ? campaign.scorecard : null;
  const tokens = scorecard?.tokens || campaign.tokens;
  const pendingApprovals = Number(campaign.pendingApprovals || 0);
  const openQuestions = Number(campaign.openQuestions || 0);
  if (scorecard) {
    const totalTokens = Number(tokens?.input || 0) + Number(tokens?.output || 0);
    lines.push(`scorecard：${scorecard.acceptedUnits ?? progress.accepted}/${scorecard.totalUnits ?? progress.total} 单元 · token ${totalTokens} · 每通过单元 ${scorecard.tokensPerAcceptedUnit ?? "-"} · 重试 ${scorecard.retries ?? 0}`);
  } else if (tokens) {
    const totalTokens = Number(tokens.input || 0) + Number(tokens.output || 0);
    lines.push(`token：${totalTokens}`);
  }
  if (pendingApprovals > 0 || openQuestions > 0) {
    lines.push(`待人工：待批准 ${pendingApprovals} · 未决问题 ${openQuestions}（真人可在负责人会话说明批准/回答，由项目负责人模型调用 cluster_user_action；或到面板处理；agent 不得代签）`);
  }
  return lines;
}

function campaignReportLines(campaign, readOptions) {
  const lines = [];
  const reportLimit = Number.isInteger(readOptions?.reports) && readOptions.reports > 0
    ? Math.min(REPORT_READ_MAX, readOptions.reports)
    : 0;
  const reportsForView = Array.isArray(campaign.reports) ? campaign.reports : [];
  if (reportsForView.length) {
    const rc = reportDeliveryCounts(reportsForView);
    let reportLine = `汇报：${rc.total} 条 · 已送达 ${rc.delivered} · inbox ${rc.inbox} · 待投递 ${rc.pending} · 失败 ${rc.failed} · 已抑制 ${rc.suppressed}`;
    if (rc.other) reportLine += ` · 其他 ${rc.other}`;
    if (rc.failed) reportLine += "（投递通道异常，agent 未收到）";
    lines.push(reportLine);
    if (!reportLimit) {
      const latest = [...reportsForView].reverse().find((item) => item && item.text);
      if (latest) lines.push(`最近汇报（${latest.at || "-"}）：${String(latest.text).replace(/\s+/g, " ").slice(0, 160)}`);
    }
  }
  if (reportLimit) lines.push(renderReportDetails(reportsForView, reportLimit));
  return lines;
}
