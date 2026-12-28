/**
 * ledger.js — 证据外置（方案 §4/§9）：状态快照 + 追加式 hash 链账本。
 *
 * - state.json：campaign 索引摘要（超长任务只在这里放一行摘要，不放大快照）；
 * - campaigns/<id>.json：单个 campaign 的完整快照（超长 DAG 的正文都在这里，按需读）；
 * - ledger.jsonl：只追加，逐条带 prevHash，改任何一条都能被 verifyChain 发现。
 *
 * 位置默认 ~/.dsh/storages/agent-cluster/，测试可传自定义目录。
 */
import { createHash } from "node:crypto";
import {
  appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { budgetSummary } from "./budget.js";
import { normalizeLegacyCampaign } from "./legacy-owner-compat.js";

export function canonicalJson(value) {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(",")}}`;
}

export function sha256(text) {
  return createHash("sha256").update(text).digest("hex");
}

export function entryHash(entry) {
  return sha256(canonicalJson({
    seq: entry.seq,
    at: entry.at,
    kind: entry.kind,
    campaignId: entry.campaignId,
    payload: entry.payload,
    prevHash: entry.prevHash,
  }));
}

export function verifyChain(entries) {
  let prevHash = "";
  for (let i = 0; i < entries.length; i += 1) {
    const entry = entries[i];
    if (entry.seq !== i + 1) return { ok: false, index: i, reason: `seq ${entry.seq} != ${i + 1}` };
    if (entry.prevHash !== prevHash) return { ok: false, index: i, reason: "prevHash mismatch" };
    if (entry.hash !== entryHash(entry)) return { ok: false, index: i, reason: "hash mismatch" };
    prevHash = entry.hash;
  }
  return { ok: true, length: entries.length, head: prevHash };
}

export function resolveStateDir(config = {}) {
  if (config.stateDir) return config.stateDir;
  return join(homedir(), ".dsh", "storages", "agent-cluster");
}

/** W67 B1：自动修复轮次的投影上限（旧快照缺字段=0 轮 / []；绝不把原始长文本透出到摘要）。 */
const FIX_ROUNDS_PROJECTION_MAX = 3;
const FIX_REASON_PROJECTION_MAX = 400;
const FIX_REASONS_PROJECTION_MAX = 20;

function projectFixReasonList(value) {
  if (!Array.isArray(value)) return [];
  return value.filter((item) => item && typeof item === "object").slice(0, FIX_REASONS_PROJECTION_MAX).map((item) => {
    const raw = typeof item.reason === "string" ? item.reason : "";
    const truncated = item.truncated === true || raw.length > FIX_REASON_PROJECTION_MAX;
    return {
      unitId: item.unitId == null ? null : String(item.unitId).slice(0, 64),
      reason: raw.slice(0, FIX_REASON_PROJECTION_MAX),
      hash: typeof item.hash === "string" ? item.hash.slice(0, 64) : null,
      truncated,
    };
  });
}

function projectStringMap(value, limit = 64) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  const out = {};
  for (const [key, raw] of Object.entries(value).slice(0, limit)) {
    if (typeof raw === "string") out[String(key).slice(0, 64)] = raw.slice(0, 200);
    else if (typeof raw === "number" && Number.isFinite(raw)) out[String(key).slice(0, 64)] = raw;
  }
  return out;
}

/** 只投影白名单字段；单条 reason ≤400 字、每轮 ≤20 条原因、最多 3 轮。旧数据缺失→[]。 */
export function projectFixRounds(campaign) {
  const raw = Array.isArray(campaign?.fixRounds) ? campaign.fixRounds : [];
  const rounds = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    if (rounds.length >= FIX_ROUNDS_PROJECTION_MAX) break;
    const tokens = item.tokens && typeof item.tokens === "object" ? item.tokens : {};
    const num = (value) => (typeof value === "number" && Number.isFinite(value) ? value : 0);
    const reopened = Array.isArray(item.reopenedUnits) ? item.reopenedUnits.slice(0, 64).map((id) => String(id).slice(0, 64)) : [];
    rounds.push({
      round: Number.isInteger(item.round) ? item.round : rounds.length + 1,
      maxRounds: Number.isInteger(item.maxRounds) ? item.maxRounds : 0,
      status: typeof item.status === "string" ? item.status.slice(0, 24) : "fixing",
      trigger: typeof item.trigger === "string" ? item.trigger.slice(0, 64) : "verification_rejected",
      openedAt: item.openedAt || null,
      closedAt: item.closedAt || null,
      failedReasons: projectFixReasonList(item.failedReasons),
      reasonsHash: typeof item.reasonsHash === "string" ? item.reasonsHash.slice(0, 64) : null,
      feedbackHash: typeof item.feedbackHash === "string" ? item.feedbackHash.slice(0, 64) : null,
      reopenedUnits: reopened,
      producerSessionIds: projectStringMap(item.producerSessionIds),
      producerAttempts: projectStringMap(item.producerAttempts),
      producerAttemptIds: projectStringMap(item.producerAttemptIds),
      verifierSessionId: typeof item.verifierSessionId === "string" ? item.verifierSessionId.slice(0, 200) : null,
      tokens: { input: num(tokens.input), output: num(tokens.output) },
    });
  }
  return rounds;
}

/** 轮次摘要：当前轮/总上限/是否耗尽/进行中轮/重开单元/轮次 token 合计。 */
export function fixRoundSummaryOf(campaign) {
  const rounds = projectFixRounds(campaign);
  const declaredMax = Number.isInteger(campaign?.maxFixRounds) && campaign.maxFixRounds >= 0
    ? Math.min(campaign.maxFixRounds, FIX_ROUNDS_PROJECTION_MAX)
    : 0;
  const usedRounds = rounds.length;
  const active = [...rounds].reverse().find((item) => item.status === "fixing" || item.status === "verifying") || null;
  const last = rounds.length ? rounds[rounds.length - 1] : null;
  const currentRaw = Number.isInteger(campaign?.currentFixRound) && campaign.currentFixRound >= 0 ? campaign.currentFixRound : 0;
  const tokens = rounds.reduce((acc, item) => ({
    input: acc.input + (item.tokens?.input || 0),
    output: acc.output + (item.tokens?.output || 0),
  }), { input: 0, output: 0 });
  return {
    maxFixRounds: declaredMax,
    usedRounds,
    currentRound: currentRaw,
    activeRound: active ? active.round : null,
    status: active ? active.status : (last ? last.status : "idle"),
    exhausted: rounds.some((item) => item.status === "exhausted"),
    remainingRounds: Math.max(0, declaredMax - usedRounds),
    reopenedUnits: active ? active.reopenedUnits : (last ? last.reopenedUnits : []),
    tokens,
  };
}

/** W68：受管团队摘要的白名单投影上限（成员/被拒/违规都截断，原因短摘要）。 */
const TEAM_MEMBERS_PROJECTION_MAX = 16;
const TEAM_VIOLATIONS_PROJECTION_MAX = 20;
const TEAM_REJECTED_PROJECTION_MAX = 16;
const TEAM_TEXT_PROJECTION_MAX = 300;

function projectTeamTokens(value) {
  const num = (v) => (typeof v === "number" && Number.isFinite(v) ? v : 0);
  return { input: num(value?.input), output: num(value?.output), cached: num(value?.cached) };
}

/**
 * W69 P2-7：后端投影不再透出原始会话 ID，只给稳定不可逆的短引用（同一原始 ID 在同一
 * 投影内引用一致，便于关联；无法从引用还原原始 sessionId/subagentId）。
 */
function projectTeamRef(value) {
  if (value == null) return null;
  const raw = String(value).trim();
  if (!raw) return null;
  return `ref-${sha256(raw).slice(0, 12)}`;
}

/** 收集本团队里所有已知的原始会话标识，用于把文本中夹带的同一标识替换成省略号。 */
function collectTeamSecrets(team) {
  const secrets = new Set();
  const add = (value) => {
    if (typeof value === "string" && value.trim().length >= 3) secrets.add(value.trim());
  };
  add(team.leadSessionId);
  add(team.sessionId);
  for (const key of ["members", "rejected", "violations", "recoveries"]) {
    const list = Array.isArray(team[key]) ? team[key] : [];
    for (const item of list) {
      if (!item || typeof item !== "object") continue;
      for (const field of ["subagentId", "parentSessionId", "sessionId", "leadSessionId", "childSessionId"]) add(item[field]);
    }
  }
  return [...secrets].sort((a, b) => b.length - a.length);
}

/**
 * W69 P2-7：团队投影文本的统一净化——只取首行、去控制字符、已知原始会话 ID→"…"、
 * 凭据→"[secret]"、本机路径→"[path]"、堆栈帧→"[frame]"、session-…/UUID→"…"，按码点截断。
 */
function sanitizeTeamText(value, limit = TEAM_TEXT_PROJECTION_MAX, secrets = []) {
  if (value == null) return null;
  let text = String(value).split(/\r?\n/)[0].replace(/[\u0000-\u001f\u007f]/g, " ");
  for (const secret of secrets) {
    const escaped = secret.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    text = text.replace(new RegExp(`(?<![\\w-])${escaped}(?![\\w-])`, "g"), "…");
  }
  text = text
    .replace(/\b(?:bearer|basic)\s+[A-Za-z0-9._~+/=-]{6,}/gi, "[secret]")
    .replace(/\b(?:sk|pk|rk)-[A-Za-z0-9_-]{8,}\b/g, "[secret]")
    .replace(/\bgh[pousr]_[A-Za-z0-9]{10,}\b/g, "[secret]")
    .replace(/\bxox[baprs]-[A-Za-z0-9-]{8,}\b/g, "[secret]")
    .replace(/\bAKIA[0-9A-Z]{12,}\b/g, "[secret]")
    .replace(/\b(?:authorization|api[_-]?key|access[_-]?token|refresh[_-]?token|token|secret|password|passwd|pwd)\b\s*[:=]\s*["']?[^\s"',;]+["']?/gi, "[secret]")
    .replace(/(?:[A-Za-z]:)?(?:\/[\w.@+-]+){2,}/g, "[path]")
    .replace(/\b[a-zA-Z][\w.+-]*\([^)]*\)/g, "[frame]")
    .replace(/\bsession-[A-Za-z0-9_-]{4,}\b/g, "…")
    .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, "…")
    .replace(/`/g, "'");
  return Array.from(text.replace(/\s+/g, " ").trim()).slice(0, limit).join("").trim();
}

function projectTeamText(value, limit = TEAM_TEXT_PROJECTION_MAX, secrets = []) {
  return sanitizeTeamText(value, limit, secrets);
}

/** W68：成员交互面回执的最小安全投影：仅 ok + 去路径/去堆栈/截断≤120 的 error；不投影 denied/verifiedAbsent/ignored/missing 明细。 */
function projectMemberSurface(surface, secrets = []) {
  if (!surface || typeof surface !== "object" || Array.isArray(surface)) return null;
  const ok = surface.ok === true;
  if (ok) return { ok: true };
  const raw = typeof surface.error === "string" ? surface.error : "";
  const text = sanitizeTeamText(raw, 120, secrets);
  return { ok: false, error: text || "surface 回执失败" };
}

/** W68：node.team 精简摘要（成员/被拒/违规/用量），只投影白名单字段并限长。 */
export function projectTeam(team) {
  if (!team || typeof team !== "object" || Array.isArray(team)) return null;
  const list = (v) => (Array.isArray(v) ? v : []);
  const secrets = collectTeamSecrets(team);
  const membersAll = list(team.members);
  const rejectedAll = list(team.rejected);
  const violationsAll = list(team.violations);
  const members = membersAll.slice(0, TEAM_MEMBERS_PROJECTION_MAX).map((m) => {
    if (!m || typeof m !== "object") return null;
    const actual = m.actualModel && typeof m.actualModel === "object"
      ? { provider: projectTeamText(m.actualModel.provider, 80, secrets), model: projectTeamText(m.actualModel.model, 160, secrets) }
      : null;
    return {
      subagentId: projectTeamRef(m.subagentId),
      label: projectTeamText(m.label, 200, secrets),
      order: Number.isInteger(m.order) ? m.order : null,
      activity: projectTeamText(m.activity, 32, secrets),
      governance: projectTeamText(m.governance, 32, secrets),
      startedAt: m.startedAt || null,
      endedAt: m.endedAt || null,
      tokens: projectTeamTokens(m.tokens),
      actualModel: actual,
      // W68：成员交互面回执只投影最小安全形状；缺失（旧数据/未同步）→ null，面板仅在对象存在时显示。
      surface: projectMemberSurface(m.surface, secrets),
    };
  }).filter(Boolean);
  const rejected = rejectedAll.slice(0, TEAM_REJECTED_PROJECTION_MAX).map((r) => {
    if (!r || typeof r !== "object") return null;
    return {
      subagentId: projectTeamRef(r.subagentId),
      code: projectTeamText(r.code, 64, secrets),
      reason: projectTeamText(r.reason, TEAM_TEXT_PROJECTION_MAX, secrets),
      at: r.at || null,
    };
  }).filter(Boolean);
  const violations = violationsAll.slice(0, TEAM_VIOLATIONS_PROJECTION_MAX).map((v) => {
    if (typeof v === "string") return { code: null, subagentId: null, message: projectTeamText(v, TEAM_TEXT_PROJECTION_MAX, secrets), at: null };
    if (!v || typeof v !== "object") return null;
    return {
      code: projectTeamText(v.code ?? v.type, 64, secrets),
      subagentId: projectTeamRef(v.subagentId),
      message: projectTeamText(v.message ?? v.reason ?? v.detail, TEAM_TEXT_PROJECTION_MAX, secrets),
      at: v.at || null,
    };
  }).filter(Boolean);
  return {
    id: projectTeamText(team.id ?? team.teamId, 128, secrets),
    leadSessionId: projectTeamRef(team.leadSessionId),
    campaignId: projectTeamText(team.campaignId, 128, secrets),
    nodeId: projectTeamText(team.nodeId, 128, secrets),
    unitId: projectTeamText(team.unitId, 128, secrets),
    teamSize: Number.isInteger(team.teamSize) ? team.teamSize : null,
    status: projectTeamText(team.status, 32, secrets),
    resultStatus: projectTeamText(team.resultStatus, 32, secrets),
    openedAt: team.openedAt || null,
    closedAt: team.closedAt || null,
    closeReason: projectTeamText(team.closeReason, 64, secrets),
    capacityWeight: typeof team.capacityWeight === "number" && Number.isFinite(team.capacityWeight) ? team.capacityWeight : null,
    memberCount: membersAll.length,
    tokens: projectTeamTokens(team.tokens),
    leadTokens: projectTeamTokens(team.leadTokens),
    memberTokens: projectTeamTokens(team.memberTokens),
    members,
    rejected,
    violations,
    recoveriesCount: list(team.recoveries).length,
    truncated: {
      members: Math.max(0, membersAll.length - TEAM_MEMBERS_PROJECTION_MAX),
      rejected: Math.max(0, rejectedAll.length - TEAM_REJECTED_PROJECTION_MAX),
      violations: Math.max(0, violationsAll.length - TEAM_VIOLATIONS_PROJECTION_MAX),
    },
  };
}

/** W68：campaign 级团队摘要列表（每个带 node.team 的节点一条，最多 32 条）。 */
export function projectTeams(campaign) {
  const nodes = Array.isArray(campaign?.nodes) ? campaign.nodes : [];
  const out = [];
  for (const node of nodes) {
    if (out.length >= 32) break;
    const projected = projectTeam(node?.team);
    if (!projected) continue;
    out.push({ ...projected, nodeId: projected.nodeId || node.id || null, unitId: projected.unitId || node.unitId || null });
  }
  return out;
}

/** campaign 索引摘要：列表/轮询只读这一份，避免把 1000 节点的大快照塞进内存与响应。 */
export function campaignSummary(campaign) {
  const nodes = Array.isArray(campaign?.nodes) ? campaign.nodes : [];
  const counts = {};
  for (const node of nodes) counts[node.status] = (counts[node.status] || 0) + 1;
  const accepted = (Array.isArray(campaign?.units) ? campaign.units : []).filter((u) => u.status === "accepted").length;
  const total = (Array.isArray(campaign?.units) ? campaign.units : []).length;
  const pendingApprovals = (Array.isArray(campaign?.approvals) ? campaign.approvals : []).filter((a) => a.state === "pending").length;
  // 汇报投递健康：failed 与 delivered 必须可区分；老 campaign 没有 reports/deliveryState
  // 时按 0 处理（未产生汇报不等于投递失败），面板/摘要只读这三个计数。
  const reports = Array.isArray(campaign?.reports) ? campaign.reports : [];
  const reportHealth = { pending: 0, failed: 0, total: reports.length };
  for (const report of reports) {
    if (!report || typeof report !== "object") continue;
    const state = typeof report.deliveryState === "string" ? report.deliveryState : "";
    if (state === "failed") reportHealth.failed += 1;
    else if (!state || state === "pending" || state === "retrying") reportHealth.pending += 1;
  }
  // 监工实例：多任务并行时面板按 sessionId 分组任务。创建端写 {sessionId, name}，
  // 索引摘要统一投影成 {sessionId, agent}，两字段都没有时只返回 null（不伪造实例）。
  const supervisor = campaign?.supervisor && (campaign.supervisor.sessionId || campaign.supervisor.agent || campaign.supervisor.name)
    ? { sessionId: campaign.supervisor.sessionId || null, agent: campaign.supervisor.agent || campaign.supervisor.name || null }
    : null;
  return {
    id: campaign?.id || null,
    objective: String(campaign?.objective || "").slice(0, 200),
    status: campaign?.status || "unknown",
    stage: campaign?.stage || null,
    topology: campaign?.topology || null,
    workspace: campaign?.workspace?.path || null,
    // W59：索引摘要也带工作区标识，项目负责人名册可按 workspaceId 反查面板分组路径（旧摘要缺省为 null）。
    workspaceId: campaign?.workspaceId || campaign?.workspace?.id || null,
    owner: campaign?.owner?.sessionId || campaign?.owner?.name || null,
    supervisor,
    singleInterface: campaign?.singleInterface?.sessionId || null,
    createdAt: campaign?.createdAt || null,
    updatedAt: campaign?.updatedAt || null,
    units: `${accepted}/${total}`,
    acceptedUnits: accepted,
    totalUnits: total,
    nodes: nodes.length,
    counts,
    tokens: nodes.reduce((acc, node) => ({
      input: acc.input + (node?.tokens?.input || 0),
      output: acc.output + (node?.tokens?.output || 0),
    }), { input: 0, output: 0 }),
    risk: campaign?.taskSpec?.risk || null,
    // 计划期写 {complete:false}，finalize 写 missionComplete() 的 {ok,missing}；两种形状都要认。
    missionComplete: !!(campaign?.mission?.complete ?? campaign?.mission?.ok),
    blockedReason: campaign?.blockedReason || null,
    // 0007：summary 也带结构化停批原因，面板/工具不用再回读完整 campaign。
    blocked: campaign?.blocked && typeof campaign.blocked === "object" ? {
      code: campaign.blocked.code || null,
      reason: campaign.blocked.reason || campaign.blockedReason || null,
      nodeId: campaign.blocked.nodeId || null,
      at: campaign.blocked.at || null,
    } : null,
    pendingApprovals,
    reports: reportHealth,
    policyVersion: campaign?.policyVersion || null,
    // W67 B1：自动修复轮次（旧快照缺字段→0 轮 / []，不追溯）。只投影白名单+截断后的原因。
    maxFixRounds: Number.isInteger(campaign?.maxFixRounds) && campaign.maxFixRounds >= 0 ? Math.min(campaign.maxFixRounds, FIX_ROUNDS_PROJECTION_MAX) : 0,
    currentFixRound: Number.isInteger(campaign?.currentFixRound) && campaign.currentFixRound >= 0 ? campaign.currentFixRound : 0,
    fixRounds: projectFixRounds(campaign),
    fixRoundSummary: fixRoundSummaryOf(campaign),
    // W68：受管 lead 团队（旧 campaign 无 node.team → []）。只含白名单字段与截断后的原因。
    teams: projectTeams(campaign),
    // W70-3：预算只读投影（旧快照 enabled:false，不追溯启用）。面板/工具/digest 只读此字段。
    budget: budgetSummary(campaign, Date.now()),
    // W70-2：历史出口投影（归档只写元数据，不改 status；默认列表/看板按此字段过滤）。
    archived: !!(campaign?.archived === true || (campaign?.archived && typeof campaign.archived === "object")
      || campaign?.archivedAt || campaign?.status === "archived"),
    archivedAt: (campaign?.archived && typeof campaign.archived === "object" ? campaign.archived.at : null) || campaign?.archivedAt || null,
    archivedBy: (campaign?.archived && typeof campaign.archived === "object" ? campaign.archived.by : null) || null,
    archivedReason: (campaign?.archived && typeof campaign.archived === "object" ? campaign.archived.reason : null) || null,
  };
}

/** 状态目录 + 账本 + campaign 快照。 */
export class LedgerStore {
  constructor(dir, logger = () => {}) {
    this.dir = dir;
    this.statePath = join(dir, "state.json");
    this.ledgerPath = join(dir, "ledger.jsonl");
    this.logger = logger;
    this.campaignsDir = join(dir, "campaigns");
    this.cache = new Map();
    this.cacheLimit = 8;
    this.entries = [];
    this.state = { version: 1, campaigns: {}, updatedAt: null };
    this.ready = false;
  }

  init() {
    if (this.ready) return this;
    mkdirSync(this.dir, { recursive: true });
    if (existsSync(this.ledgerPath)) {
      const raw = readFileSync(this.ledgerPath, "utf8");
      this.entries = raw.split("\n").filter(Boolean).map((line) => JSON.parse(line));
    }
    mkdirSync(this.campaignsDir, { recursive: true });
    if (existsSync(this.statePath)) {
      try {
        this.state = JSON.parse(readFileSync(this.statePath, "utf8"));
      } catch (e) {
        this.logger(`state.json unreadable, starting fresh: ${String(e?.message || e).slice(0, 120)}`);
      }
    }
    if (!this.state || typeof this.state.campaigns !== "object" || !this.state.campaigns) {
      this.state = { version: 2, campaigns: {}, updatedAt: null };
    }
    // 旧格式（state.json 里放完整 campaign）迁移成 per-campaign 快照 + 索引摘要。
    for (const [id, campaign] of Object.entries(this.state.campaigns)) {
      if (campaign && Array.isArray(campaign.nodes)) {
        this.writeCampaignFile(campaign);
        this.state.campaigns[id] = campaignSummary(campaign);
      }
    }
    this.state.version = 2;
    this.saveState();
    this.ready = true;
    return this;
  }

  nextSeq() {
    return this.entries.length + 1;
  }

  head() {
    return this.entries.length ? this.entries[this.entries.length - 1].hash : "";
  }

  append(kind, campaignId, payload, options = {}) {
    this.init();
    const idempotencyKey = typeof options?.idempotencyKey === "string" && options.idempotencyKey
      ? options.idempotencyKey
      : null;
    if (idempotencyKey) {
      const previous = this.entries.find((entry) => entry?.payload?.idempotencyKey === idempotencyKey);
      if (previous) {
        if (previous.campaignId !== (campaignId || null)
          || previous.payload?.receiptHash !== payload?.receiptHash) {
          throw new Error(`late outcome receipt conflict for idempotencyKey ${idempotencyKey}`);
        }
        return previous;
      }
    }
    const storedPayload = idempotencyKey
      ? { ...(payload || {}), idempotencyKey }
      : (payload ?? {});
    const entry = {
      seq: this.nextSeq(),
      at: new Date().toISOString(),
      kind,
      campaignId: campaignId || null,
      payload: storedPayload,
      prevHash: this.head(),
    };
    entry.hash = entryHash(entry);
    appendFileSync(this.ledgerPath, `${JSON.stringify(entry)}\n`, "utf8");
    this.entries.push(entry);
    return entry;
  }

  verify() {
    return verifyChain(this.entries);
  }

  listEntries(campaignId) {
    if (!campaignId) return this.entries.slice();
    return this.entries.filter((e) => e.campaignId === campaignId);
  }

  saveState() {
    const tmp = `${this.statePath}.tmp`;
    this.state.updatedAt = new Date().toISOString();
    writeFileSync(tmp, `${JSON.stringify(this.state, null, 2)}\n`, "utf8");
    renameSync(tmp, this.statePath);
  }

  campaignPath(id) {
    return join(this.campaignsDir, `${id}.json`);
  }

  writeCampaignFile(campaign) {
    mkdirSync(this.campaignsDir, { recursive: true });
    const path = this.campaignPath(campaign.id);
    const tmp = `${path}.tmp`;
    writeFileSync(tmp, `${JSON.stringify(campaign)}\n`, "utf8");
    renameSync(tmp, path);
  }

  cachePut(campaign) {
    this.cache.delete(campaign.id);
    this.cache.set(campaign.id, campaign);
    while (this.cache.size > this.cacheLimit) {
      const oldest = this.cache.keys().next().value;
      if (oldest === undefined) break;
      this.cache.delete(oldest);
    }
  }

  getCampaign(id) {
    this.init();
    if (!id) return null;
    if (this.cache.has(id)) return this.cache.get(id);
    const path = this.campaignPath(id);
    if (!existsSync(path)) return null;
    try {
      // 历史快照的旧字段只在读内存时归一；旧文件不动，写回走当前字段名。
      const campaign = normalizeLegacyCampaign(JSON.parse(readFileSync(path, "utf8")));
      this.cachePut(campaign);
      return campaign;
    } catch (error) {
      this.logger(`campaign ${id} unreadable: ${String(error?.message || error).slice(0, 120)}`);
      return null;
    }
  }

  listCampaigns() {
    this.init();
    return Object.values(this.state.campaigns)
      .filter(Boolean)
      .sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : -1));
  }

  /** 保存 campaign 快照；ledgerKind 可选，用于同时记一条账本。 */
  saveCampaign(campaign, ledgerKind = null, payload = null) {
    this.init();
    campaign.updatedAt = new Date().toISOString();
    this.writeCampaignFile(campaign);
    this.cachePut(campaign);
    this.state.campaigns[campaign.id] = campaignSummary(campaign);
    this.saveState();
    if (ledgerKind) this.append(ledgerKind, campaign.id, payload ?? {});
    return campaign;
  }

  removeCampaign(id) {
    this.init();
    if (this.state.campaigns[id]) {
      delete this.state.campaigns[id];
      this.cache.delete(id);
      try {
        rmSync(this.campaignPath(id), { force: true });
      } catch {
        /* 文件不存在不阻塞删除 */
      }
      this.saveState();
    }
  }
}

/** 结果摘要哈希：节点产出先摘要再入账，正文留在会话里。 */
export function digestResult(text) {
  const summary = String(text || "").replace(/\s+/g, " ").trim().slice(0, 400);
  return { summary, hash: sha256(String(text || "")) };
}

/** 人工在 UI 里配的模型强度档位（运行期状态，不进仓库）。 */
export function modelsPath(dir) {
  return join(dir, "models.json");
}

export function loadModelOverrides(dir) {
  const path = modelsPath(dir);
  if (!existsSync(path)) return { version: 1, models: {}, updatedAt: null };
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8"));
    return {
      version: 1,
      models: parsed && typeof parsed.models === "object" && parsed.models ? parsed.models : {},
      updatedAt: parsed?.updatedAt || null,
    };
  } catch {
    return { version: 1, models: {}, updatedAt: null };
  }
}

export function saveModelOverrides(dir, overrides) {
  mkdirSync(dir, { recursive: true });
  const path = modelsPath(dir);
  const tmp = `${path}.tmp`;
  const next = {
    version: 1,
    models: overrides?.models && typeof overrides.models === "object" ? overrides.models : {},
    updatedAt: new Date().toISOString(),
  };
  writeFileSync(tmp, `${JSON.stringify(next, null, 2)}\n`, "utf8");
  renameSync(tmp, path);
  return next;
}
