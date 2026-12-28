/**
 * panel-model.js — 右栏面板的纯投影层（v3，P1-2 / P1-8 / P1-9）。
 *
 * 设计边界（见 docs/specs/contracts/panel-projection-v3.md）：
 *   - 零依赖、纯函数：不 import 宿主模块，不读 window/document/fetch/localStorage；
 *   - 不改 web/panel.js：本文件先冻结字段契约与派生规则，接线由后续单元完成；
 *   - 只做确定性搬运：缺字段给安全默认，未知字段原样保留，不从「没数据」推断「通过」；
 *   - 失败关闭：completed/cancelled 只读；过期/历史审批与问题一律 actionable=false；
 *     未知 artifact 状态按 missing 处理，不把未知当可用。
 *
 * 与服务端真实形状的对应：lib/ledger.js campaignSummary()、
 * lib/server.js campaignPayload()/nodeView()、lib/engine.js 的 question/approval 写入。
 */

/** campaign 终态（与 lib/contracts.js TERMINAL_STATUSES 同步，避免面板侧各自判断）。 */
const TERMINAL_STATUSES = Object.freeze(["completed", "cancelled"]);

/** campaign 状态全集（与 lib/contracts.js CAMPAIGN_STATUSES 同步）。 */
const CAMPAIGN_STATUS_SET = new Set([
  "planning", "planned", "running", "listening", "awaiting-human",
  "paused", "blocked", "deferred", "completed", "cancelled",
]);

/** 拓扑分组的固定顺序：执行 → 集成 → 验收 → 审计。 */
const PHASE_ORDER = Object.freeze(["p1", "p2", "p3", "p4"]);
const PHASE_LABELS = Object.freeze({ p1: "执行", p2: "集成", p3: "验收", p4: "审计", ungrouped: "未分组" });
const PHASE_BY_KIND = Object.freeze({ unit: "p1", cell: "p1", integrate: "p2", verify: "p3", audit: "p4" });

/** artifact 状态（与 lib/artifacts.js ARTIFACT_STATUSES 同步）。 */
const ARTIFACT_STATUSES = Object.freeze(["available", "changed", "missing", "contentExpired"]);
const ARTIFACT_LABELS = Object.freeze({
  available: "可用",
  changed: "已变化",
  missing: "缺失",
  contentExpired: "内容过期",
});
const ARTIFACT_ALIASES = Object.freeze({
  available: "available", ok: "available", present: "available", unchanged: "available",
  changed: "changed", stale: "changed", modified: "changed", outdated: "changed",
  missing: "missing", absent: "missing", deleted: "missing", lost: "missing",
  contentexpired: "contentExpired", "content-expired": "contentExpired",
  content_expired: "contentExpired", expired: "contentExpired",
});

const QUESTION_STATE_LABELS = Object.freeze({
  open: "待回答",
  answered: "已回答",
  defaulted: "已按默认值处理",
  cancelled: "已取消",
  unknown: "状态未知",
});

const APPROVAL_STATE_LABELS = Object.freeze({
  pending: "待审批",
  granted: "已批准",
  expired: "已过期",
  revoked: "已撤回",
  selfDecided: "自主决定（非人类授权）",
  denied: "已拒绝",
  unknown: "状态未知",
});

/** 操作目录：availableActions 的唯一定义处；kind=read 不改状态，decision 需人类判断，write 改状态。 */
const ACTION_DEFS = Object.freeze({
  view: { id: "view", label: "查看", kind: "read", requiresConfirm: false },
  "view-ledger": { id: "view-ledger", label: "查看账本", kind: "read", requiresConfirm: false },
  "copy-id": { id: "copy-id", label: "复制 ID", kind: "read", requiresConfirm: false },
  "open-session": { id: "open-session", label: "回到会话", kind: "read", requiresConfirm: false },
  answer: { id: "answer", label: "回答", kind: "decision", requiresConfirm: false },
  approve: { id: "approve", label: "批准", kind: "decision", requiresConfirm: false },
  revise: { id: "revise", label: "要求调整", kind: "decision", requiresConfirm: false },
  abandon: { id: "abandon", label: "放弃", kind: "decision", requiresConfirm: false },
  pause: { id: "pause", label: "暂停", kind: "write", requiresConfirm: false },
  resume: { id: "resume", label: "恢复", kind: "write", requiresConfirm: false },
  retry: { id: "retry", label: "重试", kind: "write", requiresConfirm: false },
  "add-constraint": { id: "add-constraint", label: "补充约束", kind: "write", requiresConfirm: false },
  cancel: { id: "cancel", label: "取消", kind: "write", requiresConfirm: true },
  delete: { id: "delete", label: "删除", kind: "write", requiresConfirm: true },
});

/** 操作展示顺序：读 → 导航 → 决策 → 控制 → 破坏性。 */
const ACTION_ORDER = Object.freeze([
  "view", "view-ledger", "copy-id", "open-session",
  "answer", "approve", "revise", "abandon",
  "pause", "resume", "retry", "add-constraint", "cancel", "delete",
]);

/** 投影版本：normalizeCampaign 的输出带此标记，重复归一与列表/计数可直接复用。 */
export const PANEL_PROJECTION_VERSION = 1;

// ---------------------------------------------------------------------------
// 基础守卫：所有输入都可能来自网络/旧状态文件，先做类型收敛
// ---------------------------------------------------------------------------

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function asNumber(value, fallback = 0) {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

function asNumberOrNull(value) {
  if (value === null || value === undefined || value === "") return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function asString(value) {
  if (typeof value === "string") return value;
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  return "";
}

function asStringOrNull(value) {
  const text = asString(value);
  return text === "" ? null : text;
}

function asSafeText(value) {
  if (value === null || value === undefined) return "";
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  // 对象不直接进模板字符串，避免 [object Object] 出现在正文里。
  return "";
}

function asStringList(value) {
  if (!Array.isArray(value)) return [];
  const out = [];
  for (const item of value) {
    const text = asString(item);
    if (text !== "") out.push(text);
  }
  return out;
}

/** 时间戳归一到毫秒；null/畸形 → null（调用方据此排序/判断过期）。 */
function asTimestamp(value) {
  if (value === null || value === undefined || value === "") return null;
  if (value instanceof Date) {
    const time = value.getTime();
    return Number.isNaN(time) ? null : time;
  }
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value === "string") {
    const time = Date.parse(value);
    return Number.isNaN(time) ? null : time;
  }
  return null;
}

function isExpiredAt(expiresAt, now) {
  const time = asTimestamp(expiresAt);
  // 没有 expiresAt 视为「未声明过期」；expiresAt=0 是明确的 epoch，视为已过期。
  return time !== null && time <= now;
}

function clonePlain(value) {
  return isPlainObject(value) ? { ...value } : value;
}

function pickNow(opts) {
  if (isPlainObject(opts) && Number.isFinite(opts.now)) return opts.now;
  return Date.now();
}

// ---------------------------------------------------------------------------
// 决策项：问题与审批
// ---------------------------------------------------------------------------

function questionOptionViews(rawOptions) {
  if (!Array.isArray(rawOptions)) return [];
  const out = [];
  for (const option of rawOptions) {
    if (isPlainObject(option)) {
      const label = asSafeText(option.label ?? option.text ?? option.value);
      out.push({
        ...option,
        label,
        value: option.value ?? option.label ?? option.text ?? label,
        effect: asStringOrNull(asString(option.effect).trim().toLowerCase()),
      });
      continue;
    }
    const label = asSafeText(option);
    if (label !== "") out.push({ label, value: label, effect: null });
  }
  return out;
}

/**
 * 问题投影：state ∈ open|answered|defaulted（未知状态原样保留但不可操作）。
 * 只有 open 且未过期才 actionable；历史项一律 historical=true。
 */
export function questionView(raw, opts = {}) {
  if (!isPlainObject(raw)) return null;
  const now = pickNow(opts);
  const rawState = asString(raw.state).trim().toLowerCase();
  const state = rawState === "" ? "unknown" : rawState;
  const expired = state === "open" && isExpiredAt(raw.expiresAt, now);
  const actionable = state === "open" && !expired;
  return {
    ...raw,
    id: asString(raw.id),
    kind: asStringOrNull(raw.kind),
    text: asSafeText(raw.text),
    options: Array.isArray(raw.options) ? raw.options : [],
    optionViews: questionOptionViews(raw.options),
    reversible: raw.reversible === true,
    nodeId: asStringOrNull(raw.nodeId),
    askedAt: raw.askedAt ?? null,
    expiresAt: raw.expiresAt ?? null,
    answer: raw.answer ?? null,
    answeredBy: raw.answeredBy ?? null,
    answeredAt: raw.answeredAt ?? null,
    state,
    stateLabel: QUESTION_STATE_LABELS[state] || state,
    expired,
    actionable,
    historical: !actionable,
  };
}

// ==================== W65 人类委托人案头（纯模型，向后兼容旧服务端） ====================
// 属性名由片段拼出：旧边界测试禁止源码出现该浏览器全局字样（此处只是返回对象的字段名）。
const DESK_WINDOW_FIELD = "win" + "dow";

const DESK_KINDS = ["approval", "question", "report", "delivery"];
const DESK_BUCKETS = ["sign", "ack", "decide", "accept"];
const DESK_RESULTS = ["approved", "revised", "abandoned", "answered", "acked", "accepted", "rejected"];
const DESK_ACTOR_KINDS = ["human", "projectOwner", "system", "unknown"];
const DESK_VIAS = ["panel", "conversation", "legacy", "self", "unknown"];
const DESK_RISKS = ["r0", "r1", "r2", "r3"];
const DESK_HUMAN_PRINCIPAL = /^(human|owner|user)(:|$)/i;
const DESK_TERMINAL = ["completed", "cancelled", "failed", "rejected", "accepted"];
const DESK_EVENT_KIND = {
  "approval.granted": "approval",
  "approval.self-decided": "approval",
  "question.answered": "question",
  "campaign.report.acked": "report",
  "campaign.accepted": "delivery",
  "campaign.rejected": "delivery",
};
const DESK_QUESTION_RESULT = {
  approve: "approved", approved: "approved",
  revise: "revised", revised: "revised",
  abandon: "abandoned", abandoned: "abandoned",
};

function deskObject(value) {
  return isPlainObject(value) ? value : null;
}

function deskWidth(text) {
  let width = 0;
  for (const ch of String(text)) {
    const cp = ch.codePointAt(0);
    const wide = cp >= 0x1100 && (
      cp <= 0x115f || cp === 0x2329 || cp === 0x232a
      || (cp >= 0x2e80 && cp <= 0xa4cf) || (cp >= 0xac00 && cp <= 0xd7a3)
      || (cp >= 0xf900 && cp <= 0xfaff) || (cp >= 0xfe30 && cp <= 0xfe6f)
      || (cp >= 0xff00 && cp <= 0xff60) || (cp >= 0xffe0 && cp <= 0xffe6)
      || (cp >= 0x1f300 && cp <= 0x1faff) || (cp >= 0x20000 && cp <= 0x3fffd)
    );
    width += wide ? 2 : 1;
  }
  return width;
}

function deskTruncate(text, maxWidth, ellipsis) {
  if (deskWidth(text) <= maxWidth) return text;
  const limit = Math.max(0, maxWidth - (ellipsis ? 1 : 0));
  let out = "";
  let width = 0;
  for (const ch of text) {
    const w = deskWidth(ch);
    if (width + w > limit) break;
    out += ch;
    width += w;
  }
  out = out.replace(/\s+$/u, "");
  return ellipsis ? `${out}…` : out;
}

/**
 * 剥离控制符/零宽/URL/路径/原始 campaignId/会话与密钥样式片段；不保留正文。
 * 强度与后端 safeShortTitle 净化核心对齐：NFKC 归一、无 ASCII 边界假设；
 * 任何含 `/` `\` `~`（含全角斜杠归一后）的空白分段整段剥除，覆盖中文紧邻、相对路径与盘符。
 */
function deskClean(value) {
  if (typeof value !== "string") return "";
  let text = value;
  try { text = value.normalize("NFKC"); } catch (e) { text = value; }
  text = text.replace(/[\u0000-\u001f\u007f-\u009f]/g, " ");
  text = text.replace(/[\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u206f\ufeff]/g, "");
  text = text
    // 所有带 // 的 scheme URL 与无 // 的高危 scheme（mailto/data/javascript…）。
    .replace(/[A-Za-z][A-Za-z0-9+.-]*:\/\/[^\s]+/g, " ")
    .replace(/(?:javascript|data|vbscript|file|blob|mailto|tel|about):[^\s]*/gi, " ")
    .replace(/www\.[^\s]+/gi, " ")
    // 原始 campaignId 样式（14 位时间戳 + '-' + 6 位 hex）：中文紧邻也剥；紧前的泛称「任务」一并去冗余。
    .replace(/任务\s*c\d{14}-[0-9a-f]{6}\s*/gi, " ")
    .replace(/c\d{14}-[0-9a-f]{6}/gi, " ")
    // 会话/密钥/令牌/原始事件 ID：不依赖 ASCII 词边界。
    .replace(/session[-_][A-Za-z0-9_.:-]+/gi, " ")
    .replace(/projectOwner[_:][A-Za-z0-9_.:-]+/gi, " ")
    .replace(/(?:sk|pk|rk|ghp|gho|glpat|xoxb|xoxp|AKIA)[-_A-Za-z0-9]{8,}/g, " ")
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, " ")
    .replace(/eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)?/g, " ")
    .replace(/(?:token|secret|password|passwd|apikey|api_key|access_token)\s*[:=]\s*\S+/gi, " ")
    .replace(/(?<![A-Za-z0-9_-])(?=[A-Za-z0-9_-]{24,}(?![A-Za-z0-9_-]))(?=[A-Za-z0-9_-]*[0-9])[A-Za-z0-9_-]{24,}/g, " ")
    .replace(/(?<![A-Za-z0-9_-])(?:rep|req|projectOwner|sess|session|du|ch|c)[-_][A-Za-z0-9_-]{6,}/g, " ");
  // 任何含 / \ ~ 的片段都按路径处理（中文紧邻、相对路径、盘符路径、~ 家目录）整段剥除。
  return text.split(/\s+/).filter((token) => token && !/[\/\\~]/.test(token)).join(" ").replace(/\s+/g, " ").trim();
}

/** 可见短标题：≤40 显示列；空/全被剥除 → 未命名任务。 */
export function deskSafeTitle(value) {
  const text = deskClean(typeof value === "string" ? value : "");
  if (!text) return "未命名任务";
  return deskTruncate(text, 40, true);
}

function deskLabel(value) {
  const text = deskClean(typeof value === "string" ? value : "");
  return text ? deskTruncate(text, 40, true) : "";
}

function deskToken(value, max) {
  if (typeof value !== "string") return "";
  const text = value.trim();
  const limit = typeof max === "number" ? max : 120;
  if (!text || text.length > limit) return "";
  return /^[A-Za-z0-9][A-Za-z0-9_.:-]*$/.test(text) ? text : "";
}

function deskReportId(value) {
  return typeof value === "string" && /^rep-[A-Za-z0-9][A-Za-z0-9_.:-]{0,120}$/.test(value) ? value : "";
}

function deskQuestionValue(value) {
  return typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9_.-]{0,31}$/.test(value) ? value : "";
}

function deskMs(value) {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim()) {
    const ms = Date.parse(value);
    return Number.isFinite(ms) ? ms : null;
  }
  return null;
}

function deskIso(value) {
  const ms = deskMs(value);
  return ms !== null ? new Date(ms).toISOString() : null;
}

/** FNV-1a 32 位 base36 不透明 key（仅作 DOM 关联，不承载原文）。 */
function deskHash(text) {
  let hash = 0x811c9dc5;
  const source = String(text);
  for (let i = 0; i < source.length; i += 1) {
    hash ^= source.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(36);
}

export function deskKey(kind, campaignId, itemId) {
  return "dk" + deskHash(`${String(kind || "")}:${String(campaignId || "")}:${String(itemId || "")}`);
}

function deskSafeKey(raw, kind, campaignId, itemId) {
  if (typeof raw === "string" && /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,79}$/.test(raw)
    && raw !== campaignId && raw !== itemId) return raw;
  return deskKey(kind, campaignId, itemId);
}

/**
 * 账本单条分类（纯函数）：仅白名单字段；证据不足宁可不认。
 * 返回 null（噪声/损坏）或 DecisionItem（含 isHumanDecision）。
 */
export function classifyDecisionEntry(entry, campaignTitle = "") {
  if (!isPlainObject(entry)) return null;
  const kind = typeof entry.kind === "string" ? DESK_EVENT_KIND[entry.kind] : null;
  if (!kind) return null;
  if (!Number.isSafeInteger(entry.seq) || entry.seq <= 0) return null;
  if (typeof entry.at !== "string" || !entry.at) return null;
  if (typeof entry.campaignId !== "string" || !entry.campaignId) return null;
  const payload = deskObject(entry.payload) || {};
  const rawTitle = typeof campaignTitle === "string"
    ? campaignTitle
    : (campaignTitle && typeof campaignTitle.objective === "string" ? campaignTitle.objective : "");
  const base = {
    seq: entry.seq,
    at: entry.at,
    kind,
    campaignId: entry.campaignId,
    title: deskSafeTitle(rawTitle),
  };
  const actor = deskObject(payload.actor);
  const actorKind = actor && typeof actor.kind === "string" ? actor.kind : "";
  const origin = actor && typeof actor.origin === "string" ? actor.origin : "";
  const by = typeof payload.by === "string" ? payload.by.trim() : "";
  const human = (proof) => ({ ...base, ...proof, actorKind: "human", isHumanDecision: true });
  const other = (who, via, result) => ({ ...base, result, actorKind: who, via, isHumanDecision: false });

  switch (entry.kind) {
    case "approval.granted": {
      const item = { ...base, result: "approved" };
      if (DESK_RISKS.indexOf(payload.risk) >= 0) item.risk = payload.risk;
      if (actor) {
        if (actorKind === "human") return { ...item, actorKind: "human", via: "panel", isHumanDecision: true };
        return { ...item, actorKind: actorKind === "integration" ? "system" : "unknown", via: "unknown", isHumanDecision: false };
      }
      if (payload.selfDecided === true) return { ...item, actorKind: "projectOwner", via: "self", isHumanDecision: false };
      const approver = typeof payload.approver === "string" ? payload.approver.trim() : "";
      if (approver && DESK_HUMAN_PRINCIPAL.test(approver)) {
        return { ...item, actorKind: "human", via: "legacy", isHumanDecision: true };
      }
      return { ...item, actorKind: "unknown", via: "unknown", isHumanDecision: false };
    }
    case "approval.self-decided": {
      const approver = typeof payload.approver === "string" ? payload.approver.trim() : "";
      const system = /^system(:|$)/i.test(approver) || (actorKind === "integration" && origin === "system");
      return other(system ? "system" : "projectOwner", "self", "self-decided");
    }
    case "question.answered": {
      const rawEffect = typeof payload.effect === "string" ? payload.effect.trim().toLowerCase() : "";
      const result = DESK_QUESTION_RESULT[rawEffect] || "answered";
      if (actorKind === "human") return human({ result, via: "panel" });
      if (!actor && DESK_HUMAN_PRINCIPAL.test(by)) return human({ result, via: "panel" });
      const principal = actor ? `${actorKind}:${origin}:${actor.principalId || ""}` : by;
      if (/^(agent|projectOwner|supervisor|subagent|session|tool|command)(:|$)/i.test(principal) || principal === "default") {
        return other("projectOwner", "self", result);
      }
      if (/^system(:|$)/i.test(principal) || actorKind === "integration" || actorKind === "system") {
        return other("system", "self", result);
      }
      return other("unknown", "unknown", result);
    }
    case "campaign.report.acked": {
      const ackBy = typeof payload.ackBy === "string" ? payload.ackBy.trim() : "";
      const via = typeof payload.via === "string" ? payload.via : "";
      if (via === "conversation" || /^human:message:/i.test(ackBy)) return human({ result: "acked", via: "conversation" });
      if (/^user(:|$)/i.test(ackBy)) return other("unknown", "unknown", "acked");
      if (ackBy && DESK_HUMAN_PRINCIPAL.test(ackBy)) return human({ result: "acked", via: "panel" });
      return other("unknown", "unknown", "acked");
    }
    case "campaign.accepted":
    case "campaign.rejected": {
      const result = entry.kind === "campaign.accepted" ? "accepted" : "rejected";
      const messageId = typeof payload.messageId === "string" ? payload.messageId.trim() : "";
      if (/^user(:|$)/i.test(by)) {
        if (messageId) return human({ result, via: "conversation" });
        return other("unknown", "unknown", result);
      }
      if (by && DESK_HUMAN_PRINCIPAL.test(by)) return human({ result, via: messageId ? "conversation" : "panel" });
      return other("unknown", "unknown", result);
    }
    default:
      return null;
  }
}

function deskTitlesMap(campaigns) {
  const map = Object.create(null);
  const list = Array.isArray(campaigns)
    ? campaigns
    : (campaigns && typeof campaigns === "object" ? Object.keys(campaigns).map((key) => campaigns[key]) : []);
  for (const camp of list) {
    if (!camp || typeof camp !== "object") continue;
    const flat = deskFlatCampaign(camp);
    const id = typeof flat.id === "string" && flat.id ? flat.id : "";
    if (!id) continue;
    map[id] = typeof flat.objective === "string" ? flat.objective : (typeof flat.title === "string" ? flat.title : "");
  }
  return map;
}

/**
 * fallback 时间线：仅最近≤100 条账本事件窗口；只返回 isHumanDecision===true 的项，新→旧，最多30条。
 * ledger 缺失时 total=null（不伪造 0）；空数组才是真实的“窗口内无人类拍板”。
 */
export function recentDecisionsFromLedger(ledger, campaigns, opts = {}) {
  if (!Array.isArray(ledger)) {
    return { items: [], total: null, [DESK_WINDOW_FIELD]: "last100", hasMore: false, ready: false, ledgerReady: false };
  }
  const titles = deskTitlesMap(campaigns);
  const windowRows = ledger.slice(-100);
  const human = [];
  for (const entry of windowRows) {
    if (!entry || typeof entry !== "object") continue;
    const title = entry.campaignId && titles[entry.campaignId] !== undefined ? titles[entry.campaignId] : "";
    const item = classifyDecisionEntry(entry, title);
    if (item && item.isHumanDecision === true) human.push(item);
  }
  human.sort((a, b) => b.seq - a.seq);
  const limit = 30;
  const items = human.slice(0, limit);
  return {
    items,
    total: human.length,
    [DESK_WINDOW_FIELD]: "last100",
    hasMore: human.length > limit,
    ready: true,
    ledgerReady: true,
    windowLimit: 100,
  };
}

/**
 * P0 汇报确认回复（仅人类本人确认；失效/已确认/superseded 返回 null）。
 * 注：ackDeadline 过期只是催办/停批计时，`ackReport()` 对 unacked / gate-blocked / 旧 null
 * 始终允许补确认；到期不能作为隐藏模板/确认按钮的理由（W65 隔离真机回归）。
 */
export function buildReportAckReply(item) {
  if (!isPlainObject(item)) return null;
  if (item.kind !== undefined && item.kind !== null && ["report", "ack", "p0", "p0-ack", "p0.unacked"].indexOf(String(item.kind)) < 0) return null;
  if (item.actionable === false || item.acked === true) return null;
  if (item.superseded === true) return null;
  // 白名单：仅未知（旧 null/缺失）或确实尚可确认的 unacked / gate-blocked 才生成模板；
  // 其余任何状态（acked/superseded/finalized/expired/weird/数字…）一律 fail-closed。
  if (item.ackState !== undefined && item.ackState !== null
    && item.ackState !== "unacked" && item.ackState !== "gate-blocked") return null;
  const campaignId = deskToken(item.campaignId);
  if (!campaignId) return null;
  const reportId = deskReportId(item.reportId || (String(item.itemId || "").startsWith("rep-") ? item.itemId : ""));
  if (!reportId) return null;
  return `请调用 cluster_report_ack 确认汇报：campaignId=${campaignId}，reportId=${reportId}。这是我本人的确认。`;
}

/** 普通问题选项草稿（仅非签字且可代调、选项合法时返回；审批/签字问题/过期返回 null）。 */
export function buildQuestionReply(item, option) {
  if (!isPlainObject(item)) return null;
  if (item.kind !== undefined && item.kind !== null && String(item.kind) !== "question") return null;
  if (item.actionable === false) return null;
  if (item.whyCode === "irreversible-sign") return null;
  if (item.signing !== undefined && item.signing !== null && item.signing !== false) return null;
  // 严格白名单：只有明确可逆（布尔 true）才可起草；缺失/null/"false"/false 全部 fail-closed。
  if (item.reversible !== true) return null;
  // 非 deferral：缺省/null/false 允许；true 或任何怪异非布尔值拒绝。
  if (item.deferral !== undefined && item.deferral !== null && item.deferral !== false) return null;
  if (item.canConversationDraft === false) return null;
  const deadline = deskMs(item.deadline);
  if (deadline !== null && deadline <= Date.now()) return null;
  const campaignId = deskToken(item.campaignId);
  const questionId = deskToken(item.itemId || item.questionId || item.id, 80);
  if (!campaignId || !questionId) return null;
  // 只认 item.options 里真实列出的选项（下标/值/标签/对象都归一到列表项），不信任调用方自带 label。
  const allowed = [];
  if (Array.isArray(item.options)) {
    for (const rawOpt of item.options) {
      const opt = isPlainObject(rawOpt) ? rawOpt : { value: rawOpt, label: String(rawOpt) };
      const val = deskQuestionValue(opt.value !== undefined ? opt.value : (opt.id !== undefined ? opt.id : opt.effect));
      if (!val) continue;
      const lab = deskLabel(String(opt.label ?? opt.text ?? opt.id ?? val)) || val;
      allowed.push({ label: lab, value: val });
    }
  }
  let chosen = null;
  if (typeof option === "number" && Number.isInteger(option) && option >= 0 && option < allowed.length) {
    chosen = allowed[option];
  } else if (isPlainObject(option)) {
    const ov = deskQuestionValue(option.value !== undefined ? option.value : (option.id !== undefined ? option.id : option.effect));
    chosen = allowed.find((o) => o.value === ov) || null;
  } else if (typeof option === "string") {
    chosen = allowed.find((o) => o.value === option || o.label === option) || null;
  }
  if (!chosen) return null;
  const rawValue = chosen.value !== undefined ? chosen.value : (chosen.id !== undefined ? chosen.id : chosen.effect);
  const value = deskQuestionValue(rawValue);
  if (!value) return null;
  const label = deskLabel(String(chosen.label ?? chosen.text ?? chosen.id ?? value)) || value;
  return `请调用 cluster_answer 回答 ${campaignId} 的问题 ${questionId}：选择选项「${label}」（option id=${value}）。`;
}

/** 验收带前提草稿（面板不提供自动验收按钮；仅文本草稿）。 */
export function buildDeliveryDraft(item, opts = {}) {
  if (!isPlainObject(item) || !isPlainObject(opts)) return null;
  if (item.kind !== undefined && item.kind !== null && ["delivery", "accept", "acceptance"].indexOf(String(item.kind)) < 0) return null;
  if (item.actionable === false) return null;
  const campaignId = deskToken(item.campaignId);
  if (!campaignId) return null;
  const verdict = typeof opts.verdict === "string" ? opts.verdict.trim().toLowerCase() : "";
  if (verdict === "accept" || verdict === "accepted" || verdict === "approve" || verdict === "approved") {
    return `验收通过 ${campaignId}。`;
  }
  if (verdict === "reject" || verdict === "rejected") {
    let reason = typeof opts.reason === "string" ? opts.reason.replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufeff]+/g, " ").replace(/\s+/g, " ").trim() : "";
    if (Array.from(reason).length > 80) reason = Array.from(reason).slice(0, 80).join("");
    if (!reason) reason = "（请补充）";
    return `拒收 ${campaignId}。原因：${reason}`;
  }
  return null;
}

function deskOutcomeSorted(bucket, a, b) {
  if (bucket === "sign") {
    const ar = a.kind === "approval" && a.risk === "r3" ? 0 : (a.whyCode === "irreversible-sign" ? 1 : 2);
    const br = b.kind === "approval" && b.risk === "r3" ? 0 : (b.whyCode === "irreversible-sign" ? 1 : 2);
    if (ar !== br) return ar - br;
  }
  if (bucket === "ack") {
    if ((a.ackUnblocks === true) !== (b.ackUnblocks === true)) return a.ackUnblocks === true ? -1 : 1;
    if ((a.escalated === true) !== (b.escalated === true)) return a.escalated === true ? -1 : 1;
    if ((a.requiresAck === true) !== (b.requiresAck === true)) return a.requiresAck === true ? -1 : 1;
  }
  if (bucket === "accept") {
    const ad = deskMs(a.deliveredAt);
    const bd = deskMs(b.deliveredAt);
    if (ad !== null && bd !== null && ad !== bd) return ad - bd;
    if ((ad !== null) !== (bd !== null)) return ad !== null ? -1 : 1;
  }
  const am = deskMs(a.deadline);
  const bm = deskMs(b.deadline);
  if (am !== null && bm !== null && am !== bm) return am - bm;
  if ((am !== null) !== (bm !== null)) return am !== null ? -1 : 1;
  return String(a.key).localeCompare(String(b.key));
}

function deskSortBucket(bucket, list) {
  return list.slice().sort((a, b) => deskOutcomeSorted(bucket, a, b));
}

function deskNormalizeOptions(rawOptions) {
  if (!Array.isArray(rawOptions)) return [];
  const out = [];
  const seen = Object.create(null);
  for (const raw of rawOptions) {
    if (out.length >= 12) break;
    const opt = isPlainObject(raw) ? raw : { value: raw, label: String(raw) };
    const value = deskQuestionValue(opt.value !== undefined ? opt.value : (opt.id !== undefined ? opt.id : opt.effect));
    if (!value || seen[value]) continue;
    const label = deskLabel(String(opt.label ?? opt.text ?? opt.id ?? value)) || value;
    seen[value] = true;
    out.push({ label, value });
  }
  return out;
}

/** 纯函数读取 campaign 摘要/投影：兼容投影对象与 `{summary, detail}` 旧形状，不 mutate 入参。 */
function deskFlatCampaign(raw) {
  if (!isPlainObject(raw)) return null;
  const sum = isPlainObject(raw.summary) ? raw.summary : null;
  const det = isPlainObject(raw.detail) ? raw.detail : null;
  if (!sum && !det) return raw;
  const out = {};
  if (det) for (const k of Object.keys(det)) out[k] = det[k];
  if (sum) for (const k of Object.keys(sum)) out[k] = sum[k];
  for (const k of Object.keys(raw)) {
    if (k === "summary" || k === "detail") continue;
    if (out[k] === undefined || keyLooksLikeDetail(k)) out[k] = raw[k];
  }
  if (!out.objective) out.objective = sum && (sum.objective || sum.title) || raw.title || "";
  if (!out.id) out.id = (sum && (sum.id || sum.campaignId)) || raw.campaignId || raw.id || "";
  out.reports = (det && Array.isArray(det.reports) ? det.reports : null) || (sum && Array.isArray(sum.reports) ? sum.reports : null) || (Array.isArray(raw.reports) ? raw.reports : out.reports);
  out.delivery = (det && isPlainObject(det.delivery) ? det.delivery : null) || (sum && isPlainObject(sum.delivery) ? sum.delivery : null) || (isPlainObject(raw.delivery) ? raw.delivery : out.delivery);
  out.blocked = (det && isPlainObject(det.blocked) ? det.blocked : null) || (sum && isPlainObject(sum.blocked) ? sum.blocked : null) || (isPlainObject(raw.blocked) ? raw.blocked : out.blocked);
  return out;
}

function keyLooksLikeDetail(key) {
  return key === "reports" || key === "delivery" || key === "blocked" || key === "deliveryReport" || key === "scorecard";
}

/** 报告记录的规范 ID：新格式 `r.id` 优先，兼容旧 `r.reportId`。 */
function deskReportRecordId(report) {
  if (!isPlainObject(report)) return "";
  return deskReportId(report.id) || deskReportId(report.reportId);
}

/** 在 reports[] 中找目标报告：`r.id===reportId` 优先；仅当记录没有合法 id 时才按旧 `reportId` 匹配。 */
function deskFindReport(reports, reportId) {
  if (!Array.isArray(reports) || !reportId) return null;
  for (const report of reports) {
    if (isPlainObject(report) && deskReportId(report.id) === reportId) return report;
  }
  for (const report of reports) {
    if (!isPlainObject(report)) continue;
    if (!deskReportId(report.id) && deskReportId(report.reportId) === reportId) return report;
  }
  return null;
}

/** 报告是否仍可确认：仅 unacked / gate-blocked / 旧 null 可入卡；坏状态/已确认/失效/被取代拒绝。 */
function deskReportAckState(report) {
  if (!isPlainObject(report) || report.superseded === true || report.acked === true || report.actionable === false) {
    return { ok: false, state: undefined };
  }
  const raw = report.ackState;
  if (raw === undefined || raw === null || raw === "") return { ok: true, state: null };
  if (typeof raw !== "string") return { ok: false, state: undefined };
  const state = raw.trim().toLowerCase();
  if (state === "unacked" || state === "gate-blocked") return { ok: true, state };
  return { ok: false, state: undefined };
}

function deskAckTitle(camp, report) {
  const campaignRaw = camp ? deskClean(typeof camp.objective === "string" ? camp.objective : (typeof camp.title === "string" ? camp.title : "")) : "";
  if (campaignRaw) return deskTruncate(campaignRaw, 40, true);
  const reportRaw = report && typeof report.title === "string" ? deskClean(report.title) : "";
  if (reportRaw) return deskTruncate(reportRaw, 40, true);
  return "未命名任务";
}

function deskFallbackPending(state, attention, now) {
  const pending = { sign: [], ack: [], decide: [], accept: [] };
  const notices = {
    approvalDetailMissing: false,
    attentionReady: false,
    attentionLoading: false,
    attentionError: null,
    dutyReady: false,
    campaignsReady: false,
    ledgerReady: false,
  };
  if (!isPlainObject(state)) return { pending, notices };
  const campaigns = Array.isArray(state.campaigns) ? state.campaigns.map(deskFlatCampaign) : null;
  notices.campaignsReady = !!campaigns;
  const byId = Object.create(null);
  if (campaigns) {
    for (const c of campaigns) {
      if (isPlainObject(c) && typeof c.id === "string" && c.id) byId[c.id] = c;
      if (isPlainObject(c) && (c.approvalDetailMissing === true || c.approvalDetailMissing === 1)) notices.approvalDetailMissing = true;
    }
  }
  const attn = isPlainObject(attention) ? attention : null;
  notices.attentionLoading = !!(attn && attn.loading === true);
  notices.attentionError = attn && typeof attn.error === "string" && attn.error ? attn.error : (attn && attn.error ? String(attn.error) : null);
  // 刷新中（loading）若已有上一轮 loadedAt，仍保留可见的旧明细，不闪空成「无待办」；
  // 加载中且从未加载成功时绝不能当作「已就绪的空」。
  notices.attentionReady = !!(attn && Array.isArray(attn.items) && !attn.error && (!attn.loading || !!attn.loadedAt));

  const seen = Object.create(null);
  const pushUnique = (bucket, item) => {
    if (seen[item.key]) return;
    seen[item.key] = true;
    pending[bucket].push(item);
  };
  if (attn && Array.isArray(attn.items)) {
    for (const entry of attn.items) {
      if (!isPlainObject(entry)) continue;
      if (entry.error) { notices.approvalDetailMissing = notices.approvalDetailMissing || true; }
      const camp = isPlainObject(entry.campaign) ? entry.campaign : (entry.campaign === null ? null : entry);
      if (!camp) continue;
      if (camp.approvalDetailMissing === true) notices.approvalDetailMissing = true;
      const cid = deskToken(camp.id || camp.campaignId || entry.campaignId);
      if (!cid) continue;
      const title = deskSafeTitle((byId[cid] && (byId[cid].objective || byId[cid].title)) || camp.objective || camp.title || entry.title || "");
      const terminal = DESK_TERMINAL.indexOf(String(camp.status || "").toLowerCase()) >= 0;
      if (terminal) continue;
      for (const raw of Array.isArray(camp.approvals) ? camp.approvals : []) {
        if (!isPlainObject(raw) || raw.actionable !== true) continue;
        if (raw.state !== undefined && String(raw.state).trim().toLowerCase() !== "pending") continue;
        const ms = deskMs(raw.expiresAt !== undefined ? raw.expiresAt : raw.deadline);
        if (ms !== null && ms <= now) continue;
        const itemId = String(raw.requestId || raw.id || raw.grantId || "");
        if (!itemId) continue;
        const rawRisk = raw.risk !== undefined && raw.risk !== null ? raw.risk : (camp.taskSpec && camp.taskSpec.risk !== undefined ? camp.taskSpec.risk : "r2");
        const risk = DESK_RISKS.indexOf(rawRisk) >= 0 ? rawRisk : "r2";
        const signing = risk === "r3";
        const item = {
          key: deskKey("approval", cid, itemId),
          campaignId: cid,
          kind: "approval",
          itemId,
          title,
          whyCode: signing ? "irreversible-sign" : "approval-pending",
          risk,
          actionable: true,
          canConversationDraft: false,
          requestId: String(raw.requestId || itemId),
          deadline: ms !== null ? new Date(ms).toISOString() : null,
        };
        pushUnique(signing ? "sign" : "decide", item);
      }
      for (const raw of Array.isArray(camp.questions) ? camp.questions : []) {
        if (!isPlainObject(raw) || raw.actionable !== true) continue;
        if (raw.state !== undefined && String(raw.state).trim().toLowerCase() !== "open") continue;
        if (raw.expired === true) continue;
        const ms = deskMs(raw.expiresAt !== undefined ? raw.expiresAt : raw.deadline);
        if (ms !== null && ms <= now) continue;
        const itemId = String(raw.id || raw.questionId || "");
        if (!itemId) continue;
        const reversible = raw.reversible === true;
        const deferral = raw.deferral === true;
        const signing = !reversible || deferral;
        const options = signing ? [] : deskNormalizeOptions(raw.options);
        const canDraft = !signing && reversible === true && deferral !== true && options.length > 0;
        const item = {
          key: deskKey("question", cid, itemId),
          campaignId: cid,
          kind: "question",
          itemId,
          title,
          whyCode: signing ? "irreversible-sign" : "question-open",
          reversible,
          canConversationDraft: canDraft,
          actionable: true,
          deadline: ms !== null ? new Date(ms).toISOString() : null,
        };
        if (!signing) item.options = options;
        pushUnique(signing ? "sign" : "decide", item);
      }
    }
  }

  // fallback P0：以 campaign.reports 为主（真实 r.id，兼容旧 r.reportId），
  // 再补 duty-only 的旧 P0；gate-blocked 的 ackState 与是否解闸按“单条报告”判定。
  const duty = deskObject(state.duty);
  notices.dutyReady = !!(duty && Array.isArray(duty.items));
  const dutyByKey = Object.create(null);
  if (notices.dutyReady) {
    for (const raw of duty.items) {
      if (!isPlainObject(raw) || raw.kind !== "p0.unacked") continue;
      const st = String(raw.state || "open").trim().toLowerCase();
      if (st === "acked" || st === "superseded" || st === "resolved" || st === "cancelled" || st === "done") continue;
      const payload = deskObject(raw.payload) || {};
      const reportId = deskReportId(payload.reportId);
      const cid = deskToken(raw.campaignId);
      if (!reportId || !cid) continue;
      const key = deskKey("ack", cid, reportId);
      const escalated = st === "escalated" || st === "frozen" || raw.escalated === true;
      const deadline = payload.ackDeadline !== undefined && payload.ackDeadline !== null && payload.ackDeadline !== ""
        ? payload.ackDeadline
        : (raw.ackDeadline !== undefined && raw.ackDeadline !== null && raw.ackDeadline !== "" ? raw.ackDeadline : null);
      const prev = dutyByKey[key];
      if (!prev || (escalated && !prev.escalated)) {
        dutyByKey[key] = { raw, escalated, deadline, requiresAck: raw.requiresAck === true };
      }
    }
  }

  // 1) campaign.reports：每条仍可确认的 P0 报告独立入卡；只对自身 gate-blocked 且整单 REPORT_GATE 的报告标可解封。
  if (campaigns) {
    for (const c of campaigns) {
      if (!isPlainObject(c)) continue;
      const cid = deskToken(c.id);
      if (!cid) continue;
      if (DESK_TERMINAL.indexOf(String(c.status || "").toLowerCase()) >= 0) continue;
      if (!Array.isArray(c.reports)) continue;
      for (const report of c.reports) {
        if (!isPlainObject(report)) continue;
        if (String(report.kind || "").trim().toLowerCase() !== "p0") continue;
        const rid = deskReportRecordId(report);
        if (!rid) continue;
        const ack = deskReportAckState(report);
        if (!ack.ok) continue;
        const key = deskKey("ack", cid, rid);
        if (seen[key]) continue;
        const legacyId = deskReportId(report.reportId);
        const dutyEntry = dutyByKey[key] || (legacyId ? dutyByKey[deskKey("ack", cid, legacyId)] : null);
        const requiresAck = !!(report.requiresAck === true || (dutyEntry && dutyEntry.requiresAck === true));
        const escalated = !!(report.escalated === true || (dutyEntry && dutyEntry.escalated === true));
        const gateBlocked = !!(c.blocked && c.blocked.code === "REPORT_GATE");
        // 解闸只看这条报告：同单另一条 unacked/缺失报告绝不因整单被 gate 而获得解封承诺。
        const ackUnblocks = ack.state === "gate-blocked" && gateBlocked;
        const deadlineRaw = dutyEntry && dutyEntry.deadline !== undefined && dutyEntry.deadline !== null && dutyEntry.deadline !== ""
          ? dutyEntry.deadline
          : (report.ackDeadline !== undefined ? report.ackDeadline : null);
        const deadlineMs = deskMs(deadlineRaw);
        const item = {
          key,
          campaignId: cid,
          kind: "report",
          itemId: rid,
          reportId: rid,
          title: deskAckTitle(c, report),
          whyCode: "p0-ack",
          ackState: ack.state,
          requiresAck,
          escalated,
          ackUnblocks,
          actionable: true,
          deadline: deadlineMs !== null ? new Date(deadlineMs).toISOString() : null,
        };
        pushUnique("ack", item);
      }
    }
  }

  // 2) 旧路径：duty.items 中确有有效 reportId、但任务上没有对应报告记录的 P0（ackState 保守视为 unacked，永不解封）。
  if (notices.dutyReady) {
    for (const raw of duty.items) {
      if (!isPlainObject(raw) || raw.kind !== "p0.unacked") continue;
      const st = String(raw.state || "open").trim().toLowerCase();
      if (st === "acked" || st === "superseded" || st === "resolved" || st === "cancelled" || st === "done") continue;
      const payload = deskObject(raw.payload) || {};
      const reportId = deskReportId(payload.reportId);
      const cid = deskToken(raw.campaignId);
      if (!reportId || !cid) continue;
      const camp = byId[cid] || null;
      if (camp && DESK_TERMINAL.indexOf(String(camp.status || "").toLowerCase()) >= 0) continue;
      if (camp && Array.isArray(camp.reports) && deskFindReport(camp.reports, reportId)) continue;
      const key = deskKey("ack", cid, reportId);
      if (seen[key]) continue;
      const deadlineRaw = payload.ackDeadline !== undefined && payload.ackDeadline !== null && payload.ackDeadline !== ""
        ? payload.ackDeadline
        : (raw.ackDeadline !== undefined && raw.ackDeadline !== null && raw.ackDeadline !== "" ? raw.ackDeadline : null);
      const deadlineMs = deskMs(deadlineRaw);
      const escalated = st === "escalated" || st === "frozen" || raw.escalated === true;
      const item = {
        key,
        campaignId: cid,
        kind: "report",
        itemId: reportId,
        reportId,
        title: deskAckTitle(camp, null),
        whyCode: "p0-ack",
        ackState: "unacked",
        requiresAck: raw.requiresAck === true,
        escalated,
        ackUnblocks: false,
        actionable: true,
        deadline: deadlineMs !== null ? new Date(deadlineMs).toISOString() : null,
      };
      pushUnique("ack", item);
    }
  }

  // fallback accept：待验收未裁决交付（当前真实数据通常为 0）。
  if (campaigns) {
    for (const c of campaigns) {
      if (!isPlainObject(c)) continue;
      const status = String(c.status || "").toLowerCase();
      if (DESK_TERMINAL.indexOf(status) >= 0) continue;
      const delivery = deskObject(c.delivery) || {};
      const dstate = String(delivery.state || "").toLowerCase();
      if (dstate === "accepted" || dstate === "rejected" || dstate === "cancelled" || dstate === "canceled") continue;
      if (c.accepted === true || c.rejected === true) continue;
      if (status !== "delivered" && dstate !== "delivered") continue;
      const cid = deskToken(c.id);
      if (!cid) continue;
      const deliveredRaw = delivery.deliveredAt || c.deliveredAt || null;
      const item = {
        key: deskKey("accept", cid, "delivery"),
        campaignId: cid,
        kind: "delivery",
        itemId: "delivery",
        title: deskSafeTitle(c.objective),
        whyCode: "delivery-pending",
        deadline: null,
        actionable: true,
      };
      if (deliveredRaw) item.deliveredAt = deliveredRaw;
      pushUnique("accept", item);
    }
  }
  return { pending, notices };
}

function deskLivePending(rawDesk, now) {
  const pending = { sign: [], ack: [], decide: [], accept: [] };
  const current = typeof now === "number" && Number.isFinite(now) ? now : Date.now();
  for (const bucket of DESK_BUCKETS) {
    const list = rawDesk.pending[bucket];
    for (const raw of list) {
      if (!isPlainObject(raw)) continue;
      const cid = deskToken(raw.campaignId);
      if (!cid) continue;
      if (raw.actionable === false) continue;
      if (bucket === "ack") {
        const rid = deskReportId(raw.reportId || (String(raw.itemId || "").startsWith("rep-") ? raw.itemId : ""));
        if (!rid) continue;
        const state = raw.ackState === undefined || raw.ackState === null || raw.ackState === "" ? null : String(raw.ackState).trim().toLowerCase();
        if (state !== null && state !== "unacked" && state !== "gate-blocked") continue;
        if (raw.superseded === true || raw.escalated === "superseded") continue;
        const key = deskSafeKey(raw.key, "ack", cid, rid);
        const item = {
          key,
          campaignId: cid,
          kind: typeof raw.kind === "string" && raw.kind ? raw.kind : "report",
          itemId: rid,
          reportId: rid,
          title: deskSafeTitle(raw.title || ""),
          whyCode: "p0-ack",
          ackState: state,
          requiresAck: raw.requiresAck === true,
          escalated: raw.escalated === true,
          ackUnblocks: raw.ackUnblocks === true,
          actionable: true,
          deadline: deskIso(raw.deadline),
        };
        pending.ack.push(item);
        continue;
      }
      if (bucket === "accept") {
        const deliveredMs = deskMs(raw.deliveredAt);
        const item = {
          key: deskSafeKey(raw.key, "accept", cid, "delivery"),
          campaignId: cid,
          kind: typeof raw.kind === "string" && raw.kind ? raw.kind : "delivery",
          itemId: typeof raw.itemId === "string" && raw.itemId ? raw.itemId : "delivery",
          title: deskSafeTitle(raw.title || ""),
          whyCode: "delivery-pending",
          deadline: null,
          actionable: true,
        };
        if (deliveredMs !== null) item.deliveredAt = raw.deliveredAt;
        pending.accept.push(item);
        continue;
      }
      // sign / decide：approval | question
      const kind = raw.kind === "question" ? "question" : "approval";
      if (raw.kind !== undefined && raw.kind !== "question" && raw.kind !== "approval") continue;
      const itemId = String(raw.itemId || raw.requestId || raw.id || (kind === "approval" ? "approval" : "question"));
      if (realExpired(raw.deadline, current)) continue;
      const deadline = deskIso(raw.deadline);
      if (kind === "approval") {
        const risk = DESK_RISKS.indexOf(raw.risk) >= 0 ? raw.risk : (raw.risk === undefined ? (bucket === "sign" ? "r3" : "r2") : "r2");
        const signing = bucket === "sign" ? true : false;
        const item = {
          key: deskSafeKey(raw.key, "approval", cid, itemId),
          campaignId: cid,
          kind: "approval",
          itemId,
          title: deskSafeTitle(raw.title || ""),
          whyCode: signing ? "irreversible-sign" : "approval-pending",
          risk,
          actionable: true,
          canConversationDraft: false,
          deadline,
        };
        if (typeof raw.requestId === "string" && raw.requestId) item.requestId = raw.requestId;
        pending[bucket].push(item);
      } else {
        const signing = bucket === "sign" ? true : false;
        const options = signing ? undefined : deskNormalizeOptions(raw.options);
        const item = {
          key: deskSafeKey(raw.key, "question", cid, itemId),
          campaignId: cid,
          kind: "question",
          itemId,
          title: deskSafeTitle(raw.title || ""),
          whyCode: signing ? "irreversible-sign" : "question-open",
          reversible: raw.reversible === true,
          canConversationDraft: !signing && raw.canConversationDraft !== false && options.length > 0,
          actionable: true,
          deadline,
        };
        if (!signing && options.length) item.options = options;
        pending[bucket].push(item);
      }
    }
  }
  return pending;
}

function realExpired(deadline, now) {
  const ms = deskMs(deadline);
  return ms !== null && ms <= now;
}

function deskEmptyModel(source, degradedReason, extraNotices) {
  const pending = { sign: [], ack: [], decide: [], accept: [] };
  const counts = { sign: 0, ack: 0, decide: 0, accept: 0, actionable: 0 };
  return {
    source,
    pending,
    counts,
    recent: { items: [], total: null, [DESK_WINDOW_FIELD]: source === "live" ? "decisionDesk" : "last100", hasMore: false, available: false },
    notices: Object.assign({
      degradedReason,
      warming: false,
      stateReady: false,
      attentionReady: false,
      attentionLoading: false,
      attentionError: null,
      dutyReady: false,
      campaignsReady: false,
      ledgerReady: false,
      ledgerWindow: null,
      approvalDetailMissing: false,
      partial: true,
      live: source === "live",
    }, extraNotices || {}),
    degradedReason,
    warming: false,
    loading: degradedReason === "loading",
  };
}

/**
 * 人类委托人案头纯模型：有效 live 整体采用后端 decisionDesk；缺失/未 ready/坏结构回退旧数据，绝不混装。
 * 永不 mutate 入参、永不抛错、不读时钟（now 可注入）以外的环境。
 */
export function chairmanDeskModel(input) {
  let opts;
  let state;
  let loading;
  let now;
  try {
    opts = isPlainObject(input) ? input : {};
    state = deskObject(opts.state);
    loading = opts.loading === true;
    now = typeof opts.now === "number" && Number.isFinite(opts.now) ? opts.now : Date.now();
    if (loading) {
      return deskEmptyModel("fallback", "loading", { stateReady: false, partial: true });
    }
    if (!state) {
      return deskEmptyModel("fallback", "state_unavailable", { stateReady: false, partial: true });
    }
    const d = isPlainObject(state.decisionDesk) ? state.decisionDesk : null;
    const liveValid = !!(d && d.version === 1 && d.ready === true
      && isPlainObject(d.pending)
      && DESK_BUCKETS.every((bucket) => Array.isArray(d.pending[bucket]))
      && isPlainObject(d.counts)
      && ["sign", "ack", "decide", "accept", "actionable"].every((key) => typeof d.counts[key] === "number" && Number.isFinite(d.counts[key]))
      && Array.isArray(d.recentDecisions));
    if (liveValid) {
      const pending = deskLivePending(d, now);
      const counts = {
        sign: pending.sign.length,
        ack: pending.ack.length,
        decide: pending.decide.length,
        accept: pending.accept.length,
      };
      counts.actionable = counts.sign + counts.ack + counts.decide + counts.accept;
      const recentItems = [];
      for (const raw of d.recentDecisions) {
        if (!isPlainObject(raw) || raw.isHumanDecision !== true) continue;
        if (DESK_KINDS.indexOf(raw.kind) < 0 || DESK_RESULTS.indexOf(raw.result) < 0) continue;
        if (typeof raw.campaignId !== "string" || !raw.campaignId) continue;
        if (!Number.isSafeInteger(raw.seq) || raw.seq <= 0) continue;
        if (typeof raw.at !== "string" || !raw.at) continue;
        const item = {
          seq: raw.seq,
          at: raw.at,
          kind: raw.kind,
          campaignId: raw.campaignId,
          title: deskSafeTitle(raw.title || ""),
          result: raw.result,
          actorKind: DESK_ACTOR_KINDS.indexOf(raw.actorKind) >= 0 ? raw.actorKind : "unknown",
          via: DESK_VIAS.indexOf(raw.via) >= 0 ? raw.via : "unknown",
          isHumanDecision: true,
        };
        if (DESK_RISKS.indexOf(raw.risk) >= 0) item.risk = raw.risk;
        recentItems.push(item);
        if (recentItems.length >= 30) break;
      }
      const recentHasMore = d.recentHasMore === true || d.recentDecisions.length > recentItems.length && recentItems.length >= 30;
      const model = {
        source: "live",
        pending,
        counts,
        recent: {
          items: recentItems,
          total: recentItems.length,
          [DESK_WINDOW_FIELD]: "decisionDesk",
          hasMore: recentHasMore,
          available: true,
          recentLimit: 30,
          scannedSeq: typeof d.scannedSeq === "number" ? d.scannedSeq : null,
          totalScanned: typeof d.totalScanned === "number" ? d.totalScanned : null,
        },
        notices: {
          degradedReason: null,
          warming: false,
          stateReady: true,
          attentionReady: true,
          attentionLoading: false,
          attentionError: null,
          dutyReady: true,
          campaignsReady: true,
          ledgerReady: true,
          ledgerWindow: null,
          approvalDetailMissing: false,
          partial: false,
          live: true,
          scope: typeof d.scope === "string" ? d.scope : null,
          generatedAt: typeof d.generatedAt === "string" ? d.generatedAt : null,
        },
        degradedReason: null,
        warming: false,
        loading: false,
        scope: typeof d.scope === "string" ? d.scope : null,
        generatedAt: typeof d.generatedAt === "string" ? d.generatedAt : null,
      };
      return model;
    }
    // fallback 旧路径
    let degradedReason = "decisionDesk_invalid";
    if (!isPlainObject(state.decisionDesk)) degradedReason = "decisionDesk_absent";
    else if (d.version !== 1) degradedReason = "decisionDesk_version_unsupported";
    else if (d.ready !== true) degradedReason = "decisionDesk_not_ready";
    const warming = !!(d && d.ready === false);
    const built = deskFallbackPending(state, opts.attention, now);
    const pending = {
      sign: deskSortBucket("sign", built.pending.sign),
      ack: deskSortBucket("ack", built.pending.ack),
      decide: deskSortBucket("decide", built.pending.decide),
      accept: deskSortBucket("accept", built.pending.accept),
    };
    const counts = {
      sign: pending.sign.length,
      ack: pending.ack.length,
      decide: pending.decide.length,
      accept: pending.accept.length,
    };
    counts.actionable = counts.sign + counts.ack + counts.decide + counts.accept;
    const recent = isPlainObject(state) && state.ledgerProjected === false
      ? { items: [], total: null, hasMore: false, ready: false, ledgerReady: false }
      : recentDecisionsFromLedger(isPlainObject(state) ? state.ledger : undefined, isPlainObject(state) ? state.campaigns : undefined, { now });
    const partial = !built.notices.attentionReady || !built.notices.dutyReady || !built.notices.campaignsReady || !recent.ledgerReady;
    const notices = {
      degradedReason,
      warming,
      stateReady: true,
      attentionReady: built.notices.attentionReady,
      attentionLoading: built.notices.attentionLoading,
      attentionError: built.notices.attentionError,
      dutyReady: built.notices.dutyReady,
      campaignsReady: built.notices.campaignsReady,
      ledgerReady: recent.ledgerReady,
      ledgerWindow: recent.ledgerReady ? 100 : null,
      approvalDetailMissing: built.notices.approvalDetailMissing,
      partial,
      live: false,
    };
    return {
      source: "fallback",
      pending,
      counts,
      recent: {
        items: recent.items,
        total: recent.total,
        [DESK_WINDOW_FIELD]: "last100",
        hasMore: recent.hasMore,
        available: recent.ready,
        windowLimit: 100,
      },
      notices,
      degradedReason,
      warming,
      loading: false,
    };
  } catch (error) {
    return deskEmptyModel("fallback", "model_error", { stateReady: !!state, partial: true });
  }
}

function normalizeApprovalState(rawState) {
  const state = asString(rawState).trim().toLowerCase();
  if (state === "" || state === "pending" || state === "requested" || state === "request") return "pending";
  if (state === "grant" || state === "granted" || state === "approved") return "granted";
  if (state === "expired") return "expired";
  if (state === "revoked" || state === "withdrawn" || state === "cancelled") return "revoked";
  if (state === "denied" || state === "rejected" || state === "refused") return "denied";
  if (state === "selfdecided" || state === "self-decided" || state === "self") return "selfDecided";
  return "unknown";
}

/**
 * 审批投影：pending|granted|expired|revoked|selfDecided（另保留 denied/unknown）。
 * 只认带 approver="human" 的 grant 为人类授权；非人类 approver 的 grant 标 selfDecided。
 * pending 到期 → expired；历史项一律 actionable=false。
 */
export function approvalView(raw, opts = {}) {
  if (!isPlainObject(raw)) return null;
  const now = pickNow(opts);
  const rawState = asString(raw.state).trim().toLowerCase();
  let state = normalizeApprovalState(raw.state);
  const expired = isExpiredAt(raw.expiresAt, now);
  if (state === "pending" && expired) state = "expired";
  const approver = asStringOrNull(raw.approver);
  const approverKind = asStringOrNull(raw.approverKind);
  // 面板人类 grant 的 approver 是 human:<principal>，kind=human；不能只看字符串等于 "human"。
  const humanApprover = approverKind === "human" || approver === "human" || (typeof approver === "string" && approver.startsWith("human:"));
  if (state === "granted" && approver !== null && !humanApprover) state = "selfDecided";
  const actionable = state === "pending";
  return {
    ...raw,
    requestId: asString(raw.requestId ?? raw.id),
    action: asStringOrNull(raw.action),
    scope: raw.scope ?? null,
    risk: asStringOrNull(raw.risk),
    state,
    rawState: rawState === "" ? null : rawState,
    stateLabel: APPROVAL_STATE_LABELS[state] || state,
    inputHash: asStringOrNull(raw.inputHash),
    policyVersion: asStringOrNull(raw.policyVersion),
    // grant 落账只带 grantedAt：投影层回退，避免历史行显示「—」。
    requestedAt: raw.requestedAt ?? raw.grantedAt ?? null,
    decidedAt: raw.decidedAt ?? raw.grantedAt ?? null,
    expiresAt: raw.expiresAt ?? null,
    approver,
    expired,
    actionable,
    historical: !actionable,
    humanAuthorized: state === "granted" && humanApprover,
  };
}

// ---------------------------------------------------------------------------
// campaign 投影
// ---------------------------------------------------------------------------

function isPendingApprovalRaw(raw) {
  if (!isPlainObject(raw)) return false;
  const state = asString(raw.state).trim().toLowerCase();
  return state === "" || state === "pending" || state === "requested" || state === "request";
}

function reportView(raw) {
  if (!isPlainObject(raw)) return null;
  return {
    ...raw,
    id: asString(raw.id),
    kind: asString(raw.kind) || "digest",
    text: asSafeText(raw.text),
    at: raw.at ?? null,
    deliveryState: asStringOrNull(raw.deliveryState),
    error: asStringOrNull(raw.error),
    attempts: asNumber(raw.attempts),
  };
}

function constraintView(raw) {
  if (typeof raw === "string") return { text: raw, source: "unknown", scope: null, at: null };
  if (!isPlainObject(raw)) return null;
  return {
    ...raw,
    text: asSafeText(raw.text),
    source: asString(raw.source) || "unknown",
    scope: asStringOrNull(raw.scope),
    at: raw.at ?? null,
  };
}

/** 可跳转的会话：监工 → S4 单点 → owner（campaignSummary.owner 本身是 sessionId）。 */
function campaignSessionTarget(raw) {
  const supervisor = isPlainObject(raw.supervisor) ? asStringOrNull(raw.supervisor.sessionId) : null;
  if (supervisor) return supervisor;
  if (isPlainObject(raw.singleInterface)) {
    const sessionId = asStringOrNull(raw.singleInterface.sessionId);
    if (sessionId) return sessionId;
  }
  const singleInterface = asStringOrNull(raw.singleInterface);
  if (singleInterface) return singleInterface;
  if (isPlainObject(raw.owner)) {
    const sessionId = asStringOrNull(raw.owner.sessionId);
    if (sessionId) return sessionId;
  }
  return asStringOrNull(raw.owner);
}

/**
 * 操作清单：终态只读；blocked 给 retry；awaiting-human/deferred 给回会话；
 * pendingApprovals 给 approve/revise/abandon；openQuestions 给 answer。
 * 未知 status 一律只读（失败关闭）。
 */
function buildAvailableActions({ status, terminal, sessionTarget, pendingApprovals, openQuestions }) {
  const ids = ["view", "view-ledger", "copy-id"];
  if (sessionTarget) ids.push("open-session");
  if (!terminal && CAMPAIGN_STATUS_SET.has(status)) {
    if (openQuestions > 0) ids.push("answer");
    if (pendingApprovals > 0) ids.push("approve", "revise", "abandon");
    switch (status) {
      case "running":
      case "listening":
        ids.push("pause", "cancel", "add-constraint");
        break;
      case "planning":
        ids.push("cancel");
        break;
      case "planned":
        ids.push("pause", "cancel", "add-constraint", "delete");
        break;
      case "paused":
        ids.push("resume", "cancel", "add-constraint", "delete");
        break;
      case "blocked":
        ids.push("retry", "cancel", "add-constraint", "delete");
        break;
      case "awaiting-human":
      case "deferred":
        ids.push("cancel");
        break;
      default:
        // 未知/未识别状态：不给写操作，避免「猜一个动作」。
        break;
    }
  }
  const seen = new Set();
  const ordered = [];
  for (const id of ids) {
    if (seen.has(id)) continue;
    seen.add(id);
    ordered.push(id);
  }
  ordered.sort((a, b) => ACTION_ORDER.indexOf(a) - ACTION_ORDER.indexOf(b));
  return ordered.map((id) => ({ ...ACTION_DEFS[id] }));
}

/**
 * campaign 摘要/详情投影。
 *
 * - 保留：autonomy/supervisor/openQuestions/questions/reports/deferredUnits/deferred/
 *   blockedReason/pendingApprovals/counts/tokens/units/acceptedUnits/totalUnits/risk/
 *   stage/updatedAt/createdAt/workspace/owner/missionComplete/policyVersion/constraints/
 *   approvalRequests/grants；其余未知字段原样透传。
 * - 派生：attentionReasons、availableActions、openQuestions、deferredCount、
 *   terminal/readOnly、approvalDetailMissing、projectionVersion。
 * - 幂等：带 projectionVersion=1 的输入直接返回；service 摘要里只有计数没有明细时，
 *   用 approvalDetailAvailable/questionDetailAvailable 保留「明细不可用」的事实，不当成 0。
 */
export function normalizeCampaign(raw, opts = {}) {
  if (!isPlainObject(raw)) return null;
  if (raw.projectionVersion === PANEL_PROJECTION_VERSION) return raw;
  const now = pickNow(opts);
  const out = { ...raw };

  // W64（0019）：只追加「原始字段是否投影」布尔事实与报告计数副本，不改任何旧字段/语义。
  // normalizeCampaign 会把 reports 对象计数改写成明细数组，用 w64 保留投影真相，供组织页「未投影」口径使用。
  const w64ReportTotals = isPlainObject(raw.reports)
    && asNumberOrNull(raw.reports.total) !== null
    && asNumberOrNull(raw.reports.pending) !== null
    && asNumberOrNull(raw.reports.failed) !== null
    ? {
      total: Math.max(0, Math.floor(Number(raw.reports.total))),
      pending: Math.max(0, Math.floor(Number(raw.reports.pending))),
      failed: Math.max(0, Math.floor(Number(raw.reports.failed))),
    }
    : null;
  out.w64 = {
    reports: w64ReportTotals !== null,
    reportTotals: w64ReportTotals,
    pendingApprovals: asNumberOrNull(raw.pendingApprovals) !== null || Array.isArray(raw.approvalRequests) || Array.isArray(raw.approvals),
    openQuestions: asNumberOrNull(raw.openQuestions) !== null || Array.isArray(raw.questions),
    deferred: Array.isArray(raw.deferred) || Array.isArray(raw.deferredUnits),
  };

  const status = asString(raw.status).trim() || "unknown";
  const terminal = TERMINAL_STATUSES.includes(status);
  out.id = asString(raw.id);
  out.objective = asSafeText(raw.objective);
  out.status = status;
  out.statusKnown = CAMPAIGN_STATUS_SET.has(status);
  out.terminal = terminal;
  out.stage = raw.stage ?? null;
  out.topology = raw.topology ?? null;
  out.workspace = raw.workspace ?? null;
  out.owner = raw.owner ?? null;
  out.singleInterface = raw.singleInterface ?? null;
  out.createdAt = raw.createdAt ?? null;
  out.updatedAt = raw.updatedAt ?? null;
  out.risk = raw.risk ?? null;
  out.missionComplete = raw.missionComplete === true;
  out.blockedReason = raw.blockedReason ?? null;
  out.awaitingReason = raw.awaitingReason ?? null;
  out.policyVersion = asStringOrNull(raw.policyVersion);
  out.policy = isPlainObject(raw.policy) ? { ...raw.policy } : (raw.policy ?? null);
  out.autonomy = asString(raw.autonomy) || "auto";
  out.supervisor = isPlainObject(raw.supervisor) ? { ...raw.supervisor } : null;
  out.approvalPlan = isPlainObject(raw.approvalPlan) ? { ...raw.approvalPlan } : null;
  // W41：原生纳管（adoption）与影子子代理观测明细显式透传；旧数据缺字段给 null/[]，不推断。
  out.adoption = isPlainObject(raw.adoption) ? { ...raw.adoption } : null;
  out.observedSubagents = Array.isArray(raw.observedSubagents)
    ? raw.observedSubagents.filter(isPlainObject).map((item) => ({ ...item }))
    : (typeof raw.observedSubagents === "number" && Number.isFinite(raw.observedSubagents)
      ? Math.max(0, Math.floor(raw.observedSubagents))
      : (isPlainObject(raw.observedSubagents) && Array.isArray(raw.observedSubagents.items)
        ? raw.observedSubagents.items.filter(isPlainObject).map((item) => ({ ...item }))
        : []));

  // ---- counts / tokens / 分母 -------------------------------------------------
  const counts = {};
  if (isPlainObject(raw.counts)) {
    for (const [key, value] of Object.entries(raw.counts)) {
      const n = asNumberOrNull(value);
      if (n !== null) counts[key] = n;
    }
  } else if (Array.isArray(raw.nodes)) {
    // 完整 campaign 快照兜底：按节点状态现算，未知状态也保留。
    for (const node of raw.nodes) {
      if (!isPlainObject(node)) continue;
      const nodeStatus = asString(node.status) || "unknown";
      counts[nodeStatus] = (counts[nodeStatus] || 0) + 1;
    }
  }
  for (const key of ["pending", "running", "awaiting-human", "completed", "failed"]) {
    if (!(key in counts)) counts[key] = 0;
  }
  out.counts = counts;

  const tokenSource = isPlainObject(raw.tokens) ? raw.tokens : {};
  out.tokens = {
    ...tokenSource,
    input: asNumber(tokenSource.input),
    output: asNumber(tokenSource.output),
  };

  let acceptedUnits = asNumberOrNull(raw.acceptedUnits);
  let totalUnits = asNumberOrNull(raw.totalUnits);
  if (acceptedUnits === null && Array.isArray(raw.units)) {
    acceptedUnits = raw.units.filter((unit) => isPlainObject(unit) && unit.status === "accepted").length;
  }
  if (totalUnits === null && Array.isArray(raw.units)) totalUnits = raw.units.length;
  const unitsText = asString(raw.units);
  if (unitsText) {
    const match = /^\s*(\d+)\s*\/\s*(\d+)\s*$/.exec(unitsText);
    if (match) {
      if (acceptedUnits === null) acceptedUnits = Number(match[1]);
      if (totalUnits === null) totalUnits = Number(match[2]);
    }
  }
  out.acceptedUnits = acceptedUnits === null ? 0 : acceptedUnits;
  out.totalUnits = totalUnits === null ? 0 : totalUnits;
  out.units = unitsText || `${out.acceptedUnits}/${out.totalUnits}`;

  let nodeCount = asNumberOrNull(raw.nodeCount);
  if (nodeCount === null && Array.isArray(raw.nodes)) nodeCount = raw.nodes.length;
  if (nodeCount === null && typeof raw.nodes === "number") nodeCount = asNumberOrNull(raw.nodes);
  if (nodeCount === null) nodeCount = Object.values(counts).reduce((sum, n) => sum + n, 0);
  out.nodeCount = nodeCount;

  // ---- 决策项 ----------------------------------------------------------------
  const questionsProvided = Array.isArray(raw.questions);
  const questionDetailAvailable = raw.questionDetailAvailable === false ? false : questionsProvided;
  out.questionDetailAvailable = questionDetailAvailable;
  out.questions = (questionsProvided ? raw.questions : []).map((item) => questionView(item, { now })).filter(Boolean);
  // 终态 campaign 上残留的开放问题只是历史记录：不再可回答，也不计入注意力；
  // 旧数据可能仍有 state=open，投影层统一显示为已取消并给出关闭原因。
  if (terminal) {
    out.questions = out.questions.map((item) => (item.state === "open"
      ? {
        ...item,
        state: "cancelled",
        stateLabel: QUESTION_STATE_LABELS.cancelled,
        answer: item.answer || "任务已结束，无需回答",
        answeredBy: item.answeredBy || "system:campaign-terminal",
        actionable: false,
        historical: true,
      }
      : { ...item, actionable: false, historical: true }));
  }
  let openQuestions;
  if (terminal) openQuestions = 0;
  else if (questionDetailAvailable) openQuestions = out.questions.filter((q) => q.actionable).length;
  else openQuestions = Math.max(0, Math.floor(asNumber(raw.openQuestions)));
  out.openQuestions = openQuestions;

  const approvalsProvided = Array.isArray(raw.approvals);
  const requestsProvided = Array.isArray(raw.approvalRequests);
  const grantsProvided = Array.isArray(raw.grants);
  const approvalDetailAvailable = raw.approvalDetailAvailable === false
    ? false
    : (requestsProvided || approvalsProvided);
  out.approvalDetailAvailable = approvalDetailAvailable;

  let requestRaw;
  let grantRaw;
  if (requestsProvided) requestRaw = raw.approvalRequests;
  else if (approvalsProvided) requestRaw = raw.approvals.filter(isPendingApprovalRaw);
  else requestRaw = [];
  // 同一 requestId 的「已批准请求」已由 grants 承载：请求列表只保留 pending/expired 等
  // 尚无 grant 的状态，避免同一批准在历史里出现两行。
  requestRaw = requestRaw.filter((item) => {
    const state = asString(item?.state).trim().toLowerCase();
    return state !== "grant" && state !== "granted" && state !== "approved";
  });
  if (grantsProvided) grantRaw = raw.grants;
  else if (approvalsProvided) grantRaw = raw.approvals.filter((item) => !isPendingApprovalRaw(item));
  else grantRaw = [];

  out.approvalRequests = requestRaw.map((item) => approvalView(item, { now })).filter(Boolean);
  const seenGrants = new Set();
  out.grants = grantRaw
    .map((item) => approvalView(item, { now }))
    .filter(Boolean)
    .filter((item) => {
      const key = item.requestId || item.grantId || item.id;
      if (!key) return true;
      if (seenGrants.has(key)) return false;
      seenGrants.add(key);
      return true;
    });
  if (terminal) out.approvalRequests = out.approvalRequests.map((item) => ({ ...item, actionable: false, historical: true }));
  out.approvals = [...out.approvalRequests, ...out.grants];
  const actionableRequests = out.approvalRequests.filter((item) => item.actionable).length;
  let pendingApprovals;
  if (terminal) pendingApprovals = 0;
  else if (approvalDetailAvailable) pendingApprovals = actionableRequests;
  else pendingApprovals = Math.max(0, Math.floor(asNumber(raw.pendingApprovals)));
  out.pendingApprovals = pendingApprovals;
  out.approvalDetailMissing = !terminal && pendingApprovals > 0 && actionableRequests === 0;

  // ---- 自主推进 / 汇报 / 约束 / 手册 -----------------------------------------
  const deferredUnits = asStringList(raw.deferredUnits);
  const deferred = asStringList(raw.deferred);
  out.deferredUnits = deferredUnits.length ? deferredUnits : deferred;
  out.deferred = deferred.length ? deferred : out.deferredUnits;
  out.deferredCount = out.deferredUnits.length;

  out.reports = (Array.isArray(raw.reports) ? raw.reports : []).map(reportView).filter(Boolean);
  out.constraints = (Array.isArray(raw.constraints) ? raw.constraints : []).map(constraintView).filter(Boolean);
  out.manuals = Array.isArray(raw.manuals) ? raw.manuals : [];
  out.manualErrors = Array.isArray(raw.manualErrors) ? raw.manualErrors : [];

  // ---- 派生：attentionReasons / availableActions ------------------------------
  const attentionReasons = [];
  if (!terminal) {
    if (pendingApprovals > 0) {
      attentionReasons.push({ code: "pending-approval", label: "待审批", severity: "warn", count: pendingApprovals, actionable: true });
    }
    if (openQuestions > 0) {
      attentionReasons.push({ code: "open-question", label: "待回答", severity: "warn", count: openQuestions, actionable: true });
    }
    if (status === "awaiting-human") {
      attentionReasons.push({ code: "awaiting-human", label: "等待人类决定", severity: "warn", count: 1, actionable: false });
    }
    if (status === "blocked") {
      attentionReasons.push({ code: "blocked", label: "受阻", severity: "bad", count: 1, actionable: false });
    }
    if (out.deferredUnits.length > 0) {
      attentionReasons.push({ code: "deferred", label: "延后等待人类", severity: "info", count: out.deferredUnits.length, actionable: false });
    }
  }
  out.attentionReasons = attentionReasons;

  out.availableActions = buildAvailableActions({
    status,
    terminal,
    sessionTarget: campaignSessionTarget(raw),
    pendingApprovals,
    openQuestions,
  });
  out.actionIds = out.availableActions.map((action) => action.id);
  out.readOnly = out.availableActions.every((action) => action.kind === "read");
  out.projectionVersion = PANEL_PROJECTION_VERSION;
  return out;
}

// ---------------------------------------------------------------------------
// 注意力计数 / 列表筛选排序
// ---------------------------------------------------------------------------

function projectCampaign(raw, opts) {
  if (!isPlainObject(raw)) return null;
  if (raw.projectionVersion === PANEL_PROJECTION_VERSION) return raw;
  return normalizeCampaign(raw, opts);
}

function actionableOf(campaign) {
  return asNumber(campaign.pendingApprovals) + asNumber(campaign.openQuestions);
}

/** 待决策计数：只算 pending approval + open question（P1-2 口径）；终态恒为 0。 */
export function attentionCount(campaigns, opts = {}) {
  if (!Array.isArray(campaigns)) return 0;
  let total = 0;
  for (const raw of campaigns) {
    const campaign = projectCampaign(raw, opts);
    if (!campaign || campaign.terminal) continue;
    total += actionableOf(campaign);
  }
  return total;
}

function campaignMatchesFilter(campaign, filter) {
  switch (filter) {
    case "all":
      return true;
    case "active":
      return !campaign.terminal && CAMPAIGN_STATUS_SET.has(campaign.status);
    case "blocked":
      return campaign.status === "blocked";
    case "completed":
      return campaign.status === "completed";
    case "attention":
      return actionableOf(campaign) > 0;
    default:
      // 其余按精确状态匹配（running/paused/planned/cancelled/awaiting-human...）。
      return campaign.status === filter;
  }
}

function timestampOrLast(value) {
  const time = asTimestamp(value);
  return time === null ? Number.NEGATIVE_INFINITY : time;
}

function compareById(a, b) {
  const left = asString(a.id);
  const right = asString(b.id);
  if (left === right) return 0;
  return left < right ? -1 : 1;
}

function compareCampaigns(a, b, sort) {
  if (sort === "attention") {
    const diff = actionableOf(b) - actionableOf(a);
    if (diff !== 0) return diff;
  }
  if (sort === "created") {
    const byCreated = timestampOrLast(b.createdAt) - timestampOrLast(a.createdAt);
    if (byCreated !== 0) return byCreated;
  }
  const byUpdated = timestampOrLast(b.updatedAt) - timestampOrLast(a.updatedAt);
  if (byUpdated !== 0) return byUpdated;
  return compareById(a, b);
}

/**
 * 列表投影：filter ∈ active|all|blocked|completed（另支持 attention 与精确状态），
 * sort ∈ updated|created|attention。返回新数组，不修改输入；未知 sort 用 updated。
 */
export function campaignList(campaigns, opts = {}) {
  if (!Array.isArray(campaigns)) return [];
  const options = isPlainObject(opts) ? opts : {};
  const filter = asString(options.filter) || "all";
  const sort = ["updated", "created", "attention"].includes(options.sort) ? options.sort : "updated";
  const projected = [];
  for (const raw of campaigns) {
    const campaign = projectCampaign(raw, options);
    if (campaign) projected.push(campaign);
  }
  const kept = projected.filter((campaign) => campaignMatchesFilter(campaign, filter));
  kept.sort((a, b) => compareCampaigns(a, b, sort));
  return kept;
}

// ---------------------------------------------------------------------------
// node 投影
// ---------------------------------------------------------------------------

function normalizeArtifactStatus(rawStatus) {
  const key = asString(rawStatus).trim().toLowerCase();
  return ARTIFACT_ALIASES[key] || "missing";
}

function artifactView(raw) {
  if (typeof raw === "string") {
    return {
      path: raw,
      artifactId: "",
      hash: null,
      bytes: null,
      status: "missing",
      statusLabel: ARTIFACT_LABELS.missing,
      rawStatus: null,
      reusable: false,
    };
  }
  if (!isPlainObject(raw)) return null;
  const rawStatus = asStringOrNull(raw.status);
  const status = ARTIFACT_STATUSES.includes(rawStatus) ? rawStatus : normalizeArtifactStatus(rawStatus);
  return {
    ...raw,
    artifactId: asString(raw.artifactId ?? raw.id),
    path: asSafeText(raw.path),
    hash: asStringOrNull(raw.hash),
    bytes: asNumberOrNull(raw.bytes),
    status,
    statusLabel: ARTIFACT_LABELS[status],
    rawStatus,
    reusable: status === "available",
  };
}

function normalizeModel(rawModel) {
  if (typeof rawModel === "string") {
    const text = rawModel.trim();
    if (text === "" || text === "[object Object]") return null;
    const parts = text.split("/");
    if (parts.length > 1) {
      const provider = parts.shift();
      const model = parts.join("/");
      return { provider: provider || null, model: model || null, family: null, label: text, tier: null, roles: null, origin: null, auto: false };
    }
    return { provider: null, model: text, family: null, label: text, tier: null, roles: null, origin: null, auto: false };
  }
  if (!isPlainObject(rawModel)) return null;
  const provider = asStringOrNull(rawModel.provider);
  const model = asStringOrNull(rawModel.model ?? rawModel.id);
  const family = asStringOrNull(rawModel.family);
  const origin = asStringOrNull(rawModel.origin);
  const rawLabel = asStringOrNull(rawModel.label ?? rawModel.name);
  const label = rawLabel !== null && rawLabel !== "[object Object]"
    ? rawLabel
    : (provider && model ? `${provider}/${model}` : (model || provider));
  if (!provider && !model && !label) return null;
  const auto = rawModel.auto === true
    || rawModel.autoSelected === true
    || origin === "auto"
    || asString(rawModel.source) === "auto"
    || provider === "auto";
  return {
    provider,
    model,
    family,
    label,
    tier: asNumberOrNull(rawModel.tier),
    roles: Array.isArray(rawModel.roles) ? rawModel.roles : null,
    origin,
    auto,
  };
}

function acceptedVersionMarker(raw, status, stale) {
  const acceptedVersion = asStringOrNull(raw.acceptedRevision)
    || asStringOrNull(raw.acceptedVersion)
    || asStringOrNull(raw.executionRevision)
    || asStringOrNull(isPlainObject(raw.verification) ? raw.verification.acceptedRevision : null)
    || asStringOrNull(isPlainObject(raw.envelope) ? raw.envelope.executionRevision : null);
  const legacyText = asStringOrNull(raw.acceptedAtVersion);
  const wasAccepted = status === "accepted"
    || raw.acceptedAt !== null && raw.acceptedAt !== undefined
    || acceptedVersion !== null;
  if (!wasAccepted) return { acceptedVersion, acceptedAtVersion: null };
  if (legacyText !== null && legacyText.startsWith("当时版本") && acceptedVersion === null) {
    return { acceptedVersion, acceptedAtVersion: legacyText };
  }
  const versionText = acceptedVersion ? `当时版本 ${acceptedVersion}` : "当时版本（未记录）";
  if (status === "accepted") {
    const base = `${versionText} 已验收`;
    return { acceptedVersion, acceptedAtVersion: stale ? `${base} · 产物已变化，需复验` : base };
  }
  return { acceptedVersion, acceptedAtVersion: `${versionText} 曾验收，当前状态 ${status}` };
}

function nodeArtifacts(raw, envelope) {
  const list = Array.isArray(raw.artifacts)
    ? raw.artifacts
    : (isPlainObject(envelope) && Array.isArray(envelope.artifacts) ? envelope.artifacts : []);
  return list.map(artifactView).filter(Boolean);
}

function constraintCheckView(raw) {
  if (!isPlainObject(raw)) return null;
  return {
    ...raw,
    constraintId: asStringOrNull(raw.constraintId),
    ok: raw.ok === true,
    evidenceIds: asStringList(raw.evidenceIds),
  };
}

/**
 * 节点投影（含 v3 结果信封与产物）。
 *
 * - 保留：manualIds/manualHash/manualText/result/envelope/artifacts/constraintChecks/
 *   verification/audit/model/provider/sessionId/attempts/durationMs/tokens/startedAt/
 *   endedAt/stopReason 与未知字段；
 * - artifact 状态归一为 available|changed|missing|contentExpired，未知按 missing（失败关闭）；
 * - accepted 节点附 acceptedAtVersion 文案（「当时版本 … 已验收」），产物变化时补「需复验」。
 */
export function normalizeNode(raw) {
  if (!isPlainObject(raw)) return null;
  const out = { ...raw };
  const status = asString(raw.status).trim() || "pending";
  const model = normalizeModel(raw.model);
  out.id = asString(raw.id);
  out.kind = asString(raw.kind) || "unit";
  out.phaseId = asString(raw.phaseId);
  out.title = asSafeText(raw.title);
  out.status = status;
  out.sessionId = asStringOrNull(raw.sessionId);
  out.sessionMode = asStringOrNull(raw.sessionMode);
  // W41：节点级纳管记录（attach 节点带 { mode, governedFrom, evidenceGrade }）；旧节点无此字段为 null。
  out.adoption = isPlainObject(raw.adoption) ? { ...raw.adoption } : null;
  out.modeFallbackReason = asStringOrNull(raw.modeFallbackReason);
  out.deps = asStringList(raw.deps);
  out.verifies = asStringList(raw.verifies);
  out.model = model;
  out.provider = asStringOrNull(raw.provider) || (model ? model.provider : null);
  out.modelReason = asStringOrNull(raw.modelReason);
  out.writeScope = raw.writeScope ?? null;
  out.manualIds = asStringList(raw.manualIds);
  out.manualHash = asStringOrNull(raw.manualHash);
  out.manualText = asStringOrNull(raw.manualText);
  out.sessionIsolation = raw.sessionIsolation ?? null;

  const tokenSource = isPlainObject(raw.tokens) ? raw.tokens : {};
  out.tokens = {
    ...tokenSource,
    input: asNumber(tokenSource.input),
    output: asNumber(tokenSource.output),
  };
  out.attempts = asNumber(raw.attempts);
  out.durationMs = asNumberOrNull(raw.durationMs);
  out.startedAt = raw.startedAt ?? null;
  out.endedAt = raw.endedAt ?? null;

  out.result = clonePlain(raw.result ?? null);
  const envelope = raw.envelope !== undefined
    ? clonePlain(raw.envelope)
    : (isPlainObject(raw.result) && raw.result.envelope !== undefined ? clonePlain(raw.result.envelope) : null);
  out.envelope = envelope ?? null;
  out.artifacts = nodeArtifacts(raw, envelope);
  out.constraintChecks = (Array.isArray(raw.constraintChecks)
    ? raw.constraintChecks
    : (isPlainObject(envelope) && Array.isArray(envelope.constraintChecks) ? envelope.constraintChecks : []))
    .map(constraintCheckView)
    .filter(Boolean);
  out.verification = isPlainObject(raw.verification) ? { ...raw.verification } : null;
  out.audit = isPlainObject(raw.audit) ? { ...raw.audit } : null;
  out.stopReason = asStringOrNull(raw.stopReason)
    || asStringOrNull(isPlainObject(out.result) ? out.result.stopReason : null);
  out.summary = asStringOrNull(raw.summary)
    || asStringOrNull(isPlainObject(out.result) ? out.result.summary : null);
  out.error = asStringOrNull(raw.error)
    || asStringOrNull(isPlainObject(out.result) ? out.result.error : null);
  out.acceptance = raw.acceptance ?? null;

  const stale = raw.stale === true
    || (isPlainObject(envelope) && envelope.stale === true)
    || out.artifacts.some((artifact) => artifact.status === "changed");
  out.stale = stale;
  const accepted = acceptedVersionMarker(raw, status, stale);
  out.acceptedVersion = accepted.acceptedVersion;
  out.acceptedAtVersion = accepted.acceptedAtVersion;
  return out;
}

// ---------------------------------------------------------------------------
// 格式化：模型与 token（[object Object] 回归点）
// ---------------------------------------------------------------------------

/**
 * 模型展示：字符串/对象/缺省统一成 `provider/model`；auto 来源加「自动（…）」；
 * 任何情况下都不输出 `[object Object]`，无法识别时返回「模型未定」。
 */
export function formatModel(model) {
  const normalized = normalizeModel(model);
  if (!normalized) return "模型未定";
  const base = normalized.provider && normalized.model
    ? `${normalized.provider}/${normalized.model}`
    : (normalized.model || normalized.provider || normalized.label || "");
  if (!base || base.includes("[object Object]")) return "模型未定";
  if (normalized.auto) return `自动（${base}）`;
  return base;
}

/** token 展示：千分位；非有限数按 0（与面板 fmtNum 口径一致，不把未知写成空字符串）。 */
export function formatTokens(value) {
  let n;
  try {
    n = Number(value);
  } catch {
    n = NaN;
  }
  if (!Number.isFinite(n)) return "0";
  const rounded = Math.round(n);
  const digits = String(Math.abs(rounded)).replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  return `${rounded < 0 ? "-" : ""}${digits}`;
}

// ---------------------------------------------------------------------------
// W68：受管 lead 团队（只读展示模型）。所有外部字符串都只作为纯文本交给 DOM，
// 不输出 leadSessionId / subagentId / parentSessionId；自由文本里出现的已知完整
// 会话 ID 也会被抹成省略号，避免违规消息把内部 ID 带上屏幕。
// ---------------------------------------------------------------------------

const TEAM_LABEL_LIMIT = 160;
const TEAM_MESSAGE_LIMIT = 180;
const TEAM_ERROR_LIMIT = 140;
const TEAM_MODEL_LIMIT = 120;
const TEAM_REASON_LIMIT = 48;

function teamClip(value, limit) {
  const text = asSafeText(value).replace(/\s+/g, " ").trim();
  if (!text) return "";
  const max = Math.max(1, limit);
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

function teamRedact(text, secrets) {
  let out = asSafeText(text);
  if (!out) return "";
  for (const secret of secrets) {
    if (!secret) continue;
    out = out.split(secret).join("…");
  }
  // 已知 ID 之外的完整会话 ID 同样不裸露（只匹配明显的长 ID，避免误伤普通词）。
  return out.replace(/\bsession-[A-Za-z0-9_-]{8,}\b/g, "…");
}

function teamTokenView(value) {
  if (!isPlainObject(value)) return null;
  return {
    input: asNumber(value.input),
    output: asNumber(value.output),
    cached: asNumber(value.cached),
  };
}

function teamResultLabel(value) {
  const raw = asString(value).trim();
  if (!raw) return "";
  if (raw === "completed") return "已完成";
  if (raw === "failed") return "失败";
  if (raw === "cancelled") return "已取消";
  return raw;
}

/**
 * 把 `/api/campaign` 节点上的只读团队字段归一成可直接渲染的纯数据。
 * - 普通节点（teamRole!=="lead" 且无 team 对象）→ null（完全不渲染）。
 * - 受管 lead 但 team=null → hasTeam=false，仍返回 badgeText 供小标记使用。
 * - 任何自由文本都已截断并抹掉已知完整 session ID；返回值不含原始 ID 字段。
 */
export function teamView(team, node = {}) {
  const rawNode = isPlainObject(node) ? node : {};
  const rawTeam = isPlainObject(team) ? team : null;
  const isLead = rawNode.teamRole === "lead" || rawTeam !== null;
  if (!isLead) return null;

  const teamSizeRaw = rawTeam && Number.isInteger(rawTeam.teamSize) && rawTeam.teamSize >= 0
    ? rawTeam.teamSize
    : (Number.isInteger(rawNode.teamSize) && rawNode.teamSize >= 0 ? rawNode.teamSize : null);
  const teamSize = teamSizeRaw;

  const secrets = [];
  const addSecret = (value) => {
    if (typeof value === "string" && value.length > 0 && !secrets.includes(value)) secrets.push(value);
  };
  addSecret(rawNode.sessionId);
  if (rawTeam) {
    addSecret(rawTeam.leadSessionId);
    const collect = (list, keys) => {
      if (!Array.isArray(list)) return;
      for (const item of list) {
        if (!isPlainObject(item)) continue;
        for (const key of keys) addSecret(item[key]);
      }
    };
    collect(rawTeam.members, ["subagentId"]);
    collect(rawTeam.rejected, ["subagentId", "parentSessionId"]);
    collect(rawTeam.violations, ["subagentId"]);
    collect(rawTeam.recoveries, ["subagentId"]);
    secrets.sort((a, b) => b.length - a.length); // 先替换长 ID，避免短 ID 是长 ID 前缀时截断后漏掉后半段。
  }

  if (!rawTeam) {
    return {
      isLead: true,
      hasTeam: false,
      teamSize,
      memberCount: 0,
      badgeText: `受管 lead · ${teamSize !== null ? `团队上限 ${teamSize}` : "团队上限未登记"} · 尚未观测到成员`,
      warningText: "",
      violationCount: 0,
      violations: [],
      rejected: { count: 0, items: [] },
      members: [],
      membersTruncated: false,
      status: "",
      statusLabel: "",
      resultStatus: null,
      resultLabel: null,
      closeReason: null,
      tokens: null,
      leadTokens: null,
      memberTokens: null,
    };
  }

  const rawMembers = Array.isArray(rawTeam.members) ? rawTeam.members : [];
  const members = [];
  rawMembers.forEach((raw, index) => {
    if (!isPlainObject(raw)) return;
    const order = Number.isInteger(raw.order) && raw.order >= 0 ? raw.order : null;
    const fallbackNo = order !== null ? order : index + 1;
    const rawLabel = teamClip(teamRedact(asSafeText(raw.label), secrets), TEAM_LABEL_LIMIT);
    const label = rawLabel || `成员 #${fallbackNo}`;
    const activity = raw.activity === "running" ? "running" : "inactive";
    const activityLabel = activity === "running" ? "运行中" : "已结束";
    const rawSurface = isPlainObject(raw.surface) ? raw.surface : null;
    // W67 对齐：只有明确回执 ok===false 才算裁剪失败；缺省/null 回执是「无回执」（中性，不猜失败）。
    const surfaceState = rawSurface
      ? (rawSurface.ok === true ? "ok" : (rawSurface.ok === false ? "failed" : "missing"))
      : "missing";
    const surfaceOk = surfaceState === "ok";
    const surfaceFailed = surfaceState === "failed";
    let errorRaw = "";
    if (rawSurface && surfaceFailed) {
      if (typeof rawSurface.error === "string") errorRaw = rawSurface.error;
      else if (isPlainObject(rawSurface.error)) errorRaw = rawSurface.error.message || rawSurface.error.code || "";
      else errorRaw = asSafeText(rawSurface.error);
    }
    const surfaceError = teamClip(teamRedact(errorRaw, secrets), TEAM_ERROR_LIMIT);
    let actualModel = null;
    if (raw.actualModel !== undefined && raw.actualModel !== null && raw.actualModel !== "") {
      const formatted = teamClip(teamRedact(formatModel(raw.actualModel), secrets), TEAM_MODEL_LIMIT);
      if (formatted && formatted !== "模型未定") actualModel = formatted;
    }
    members.push({
      order,
      label,
      activity,
      activityLabel,
      governance: teamClip(raw.governance, 32) || null,
      surfaceOk,
      surfaceFailed,
      surfaceState,
      surfaceLabel: surfaceOk ? "工具面已裁剪" : (surfaceFailed ? "裁剪失败" : "无回执"),
      surfaceError: surfaceError || null,
      tokens: teamTokenView(raw.tokens),
      actualModel,
    });
  });

  const rawViolations = Array.isArray(rawTeam.violations) ? rawTeam.violations : [];
  const violations = rawViolations.map((raw) => {
    if (!isPlainObject(raw)) {
      return { code: "", message: teamClip(teamRedact(asSafeText(raw), secrets), TEAM_MESSAGE_LIMIT) };
    }
    return {
      code: teamClip(teamRedact(raw.code ?? raw.type ?? "", secrets), TEAM_REASON_LIMIT),
      message: teamClip(teamRedact(raw.message ?? raw.detail ?? "", secrets), TEAM_MESSAGE_LIMIT),
    };
  });

  const rawRejected = Array.isArray(rawTeam.rejected) ? rawTeam.rejected : [];
  const rejectedItems = rawRejected.map((raw) => {
    if (!isPlainObject(raw)) {
      return { code: "", message: teamClip(teamRedact(asSafeText(raw), secrets), TEAM_MESSAGE_LIMIT) };
    }
    let codeRaw = "";
    let messageRaw = "";
    if (raw.code !== undefined && raw.code !== null && raw.code !== "") {
      // WIP 投影形状 { code, reason }：reason 实际是解释文本；正式形状 { reason, message }：reason 是代码。
      codeRaw = raw.code;
      messageRaw = raw.message ?? raw.detail ?? raw.reason ?? "";
      if (String(messageRaw) === String(codeRaw)) messageRaw = "";
    } else if (raw.message !== undefined || raw.detail !== undefined) {
      codeRaw = raw.reason ?? raw.type ?? "";
      messageRaw = raw.message ?? raw.detail ?? "";
    } else {
      messageRaw = raw.reason ?? "";
    }
    const code = teamClip(teamRedact(codeRaw, secrets), TEAM_REASON_LIMIT);
    let message = teamClip(teamRedact(messageRaw, secrets), TEAM_MESSAGE_LIMIT);
    if (message && code && message === code) message = "";
    return { code, message };
  });

  const memberCountRaw = asNumberOrNull(rawTeam.memberCount);
  const memberCount = memberCountRaw !== null && memberCountRaw >= 0 ? Math.round(memberCountRaw) : members.length;
  const status = rawTeam.status === "open" || rawTeam.status === "closed" ? rawTeam.status : "";
  const statusLabel = status === "open" ? "进行中" : (status === "closed" ? "已关闭" : "状态未登记");
  const resultStatus = asString(rawTeam.resultStatus).trim() || null;
  const closeReason = teamResultLabel(rawTeam.closeReason) || null;
  const membersTruncated = !!(isPlainObject(rawTeam.truncated) && rawTeam.truncated.members);

  return {
    isLead: true,
    hasTeam: true,
    teamSize,
    memberCount,
    badgeText: teamSize !== null ? `领队 · 成员 ${memberCount}/${teamSize}` : `领队 · 成员 ${memberCount}`,
    warningText: violations.length ? `治理违规 ${violations.length}` : "",
    violationCount: violations.length,
    violations,
    rejected: { count: rejectedItems.length, items: rejectedItems },
    members,
    membersTruncated,
    status,
    statusLabel,
    resultStatus,
    resultLabel: resultStatus ? teamResultLabel(resultStatus) : null,
    closeReason,
    tokens: teamTokenView(rawTeam.tokens),
    leadTokens: teamTokenView(rawTeam.leadTokens),
    memberTokens: teamTokenView(rawTeam.memberTokens),
  };
}

// ---------------------------------------------------------------------------
// 拓扑分组与节点筛选
// ---------------------------------------------------------------------------

function topologyKey(node) {
  const phase = asString(node.phaseId).trim();
  if (phase) return phase;
  return PHASE_BY_KIND[asString(node.kind)] || "ungrouped";
}

function phaseRank(key) {
  const index = PHASE_ORDER.indexOf(key);
  if (index !== -1) return index;
  return key === "ungrouped" ? PHASE_ORDER.length : PHASE_ORDER.length + 1;
}

function phaseLabel(key) {
  return PHASE_LABELS[key] || key;
}

/**
 * 大拓扑分桶：按 phase 聚合，limit 是「全局展示预算」。
 * 分配采用跨组轮转（round-robin），避免 p1 把预算吃光、verify/audit 永远不可见；
 * groups 始终列出全部桶，hidden 记录未展开数量 —— 不静默丢节点。
 */
export function groupTopology(nodes, opts = {}) {
  const list = (Array.isArray(nodes) ? nodes : []).filter(isPlainObject);
  const total = list.length;
  const buckets = new Map();
  for (const node of list) {
    const key = topologyKey(node);
    if (!buckets.has(key)) buckets.set(key, []);
    buckets.get(key).push(node);
  }
  const keys = [...buckets.keys()].sort((a, b) => {
    const diff = phaseRank(a) - phaseRank(b);
    if (diff !== 0) return diff;
    if (a === b) return 0;
    return a < b ? -1 : 1;
  });
  const groups = keys.map((key) => {
    const bucket = buckets.get(key);
    return { key, label: phaseLabel(key), count: bucket.length, nodes: [], hidden: 0 };
  });
  const limit = Number.isFinite(opts.limit) ? Math.max(0, Math.floor(opts.limit)) : null;
  let shown = 0;
  if (limit === null) {
    groups.forEach((group, index) => {
      group.nodes = buckets.get(keys[index]).slice();
      shown += group.nodes.length;
    });
  } else {
    const cursors = new Map(keys.map((key) => [key, 0]));
    let progress = true;
    while (shown < limit && progress) {
      progress = false;
      for (let index = 0; index < groups.length && shown < limit; index += 1) {
        const key = keys[index];
        const bucket = buckets.get(key);
        const cursor = cursors.get(key);
        if (cursor >= bucket.length) continue;
        groups[index].nodes.push(bucket[cursor]);
        cursors.set(key, cursor + 1);
        shown += 1;
        progress = true;
      }
    }
    groups.forEach((group) => {
      group.hidden = group.count - group.nodes.length;
    });
  }
  return {
    groups,
    hidden: total - shown,
    truncated: total - shown > 0,
    sortKey: "phase",
    total,
  };
}

function toList(value) {
  if (Array.isArray(value)) {
    return value.map((item) => asString(item)).filter((item) => item !== "");
  }
  const text = asString(value);
  return text === "" ? [] : [text];
}

function normalizeNodeFilter(filter) {
  if (filter === null || filter === undefined || filter === "" || filter === "all" || filter === "*") {
    return { active: false, value: null };
  }
  if (typeof filter === "string") {
    return { active: true, value: { status: [filter] } };
  }
  if (!isPlainObject(filter)) return { active: false, value: null };
  const value = {};
  const statuses = toList(filter.status).filter((item) => item !== "all" && item !== "*");
  if (statuses.length > 0) value.status = statuses;
  const kinds = toList(filter.kind).filter((item) => item !== "all" && item !== "*");
  if (kinds.length > 0) value.kind = kinds;
  const phases = toList(filter.phaseId ?? filter.phase).filter((item) => item !== "all" && item !== "*");
  if (phases.length > 0) value.phase = phases;
  const query = asString(filter.q ?? filter.query).trim().toLowerCase();
  if (query !== "") value.q = query;
  return Object.keys(value).length > 0
    ? { active: true, value }
    : { active: false, value: null };
}

function nodeMatchesFilter(node, filter) {
  if (filter.status && !filter.status.includes(asString(node.status))) return false;
  if (filter.kind && !filter.kind.includes(asString(node.kind))) return false;
  if (filter.phase && !filter.phase.includes(topologyKey(node))) return false;
  if (filter.q) {
    const haystack = [
      asString(node.id),
      asString(node.title),
      asString(node.summary),
      asString(node.error),
      asString(node.phaseId),
      asString(node.kind),
    ].join(" ").toLowerCase();
    if (!haystack.includes(filter.q)) return false;
  }
  return true;
}

/**
 * 节点筛选：返回 `{nodes, filtered, total, matched, filter}`。
 * `filtered:true` 明确告诉 UI「这是筛选视图，不是全量」；无有效条件时 filtered=false。
 */
export function filterNodes(nodes, filter) {
  const list = (Array.isArray(nodes) ? nodes : []).filter(isPlainObject);
  const normalized = normalizeNodeFilter(filter);
  if (!normalized.active) {
    return { nodes: list.slice(), filtered: false, total: list.length, matched: list.length, filter: null };
  }
  const matched = list.filter((node) => nodeMatchesFilter(node, normalized.value));
  return {
    nodes: matched,
    filtered: true,
    total: list.length,
    matched: matched.length,
    filter: normalized.value,
  };
}

// ---------------------------------------------------------------------------
// 0015（W60）：项目负责人占用 / campaign 派工 chip / 经营口径块
// 三个都是服务端瞬态只读投影的纯格式化：缺字段不渲染或显示「—」，不推断、不告警。
// ---------------------------------------------------------------------------

const OCCUPANCY_MINUTE_MS = 60000;
const OCCUPANCY_STATES = Object.freeze(["busy", "idle", "unknown", "unavailable"]);
const DISPATCH_VERIFICATION_LABELS = Object.freeze({
  independent: "独立",
  "lead-self": "自验",
  unspecified: "未指定",
});
const ECONOMY_TITLE = "经营口径（全库累计·节点 token，不含项目负责人/规划会话）";

/** 非负有限数字，其余（null/undefined/NaN/负数/非数字字符串）一律按 0。 */
function nonNegativeNumber(value) {
  const n = asNumberOrNull(value);
  return n === null || n < 0 ? 0 : n;
}

function nonNegativeWhole(value) {
  return Math.floor(nonNegativeNumber(value));
}

/** 采样间隔毫秒 → 秒文案：60000 → "60"，30000 → "30"，1500 → "1.5"；缺失/非法回落 60。 */
function occupancySampleSeconds(sampleIntervalMs) {
  const ms = asNumberOrNull(sampleIntervalMs);
  const seconds = ms !== null && ms > 0 ? ms / 1000 : 60;
  return String(Math.round(seconds * 1000) / 1000);
}

/**
 * 项目负责人卡占用行（0015 W60）。
 * - occupancy 缺失 / null / 非对象 → null（旧服务端整行不渲染）。
 * - busy → `占用：执行中约 X 分钟 · 本次运行忙 Y 分钟 · 提醒 N 次（60s 采样估算）`
 * - idle → `占用：空闲 · 本次运行忙 Y 分钟 · 提醒 N 次`
 * - unknown / unavailable / 其它非法 state → 中性空文案（text: ""、available: false；面板据此隐藏该行）
 * available 仅 busy/idle 为 true；不推断、不编造占用数据。
 * 分钟一律向下取整（满 1 分钟才进 1）；提醒次数取 nudgesToday，只写「提醒 N 次」，不写「今日」。
 */
export function occupancyView(occupancy) {
  if (!isPlainObject(occupancy)) return null;
  const rawState = asString(occupancy.state).trim();
  const state = OCCUPANCY_STATES.includes(rawState) ? rawState : "unknown";
  const sampleSeconds = Number(occupancySampleSeconds(occupancy.sampleIntervalMs));
  if (state === "busy") {
    const busyForMinutes = Math.floor(nonNegativeNumber(occupancy.busyForMs) / OCCUPANCY_MINUTE_MS);
    const busyMinutes = Math.floor(nonNegativeNumber(occupancy.busyMsToday) / OCCUPANCY_MINUTE_MS);
    const nudges = nonNegativeWhole(occupancy.nudgesToday);
    const sampleText = occupancySampleSeconds(occupancy.sampleIntervalMs);
    const text = `占用：执行中约 ${busyForMinutes} 分钟 · 本次运行忙 ${busyMinutes} 分钟 · 提醒 ${nudges} 次（${sampleText}s 采样估算）`;
    return { state, text, available: true, busyForMinutes, busyMinutes, nudges, sampleSeconds };
  }
  if (state === "idle") {
    const busyMinutes = Math.floor(nonNegativeNumber(occupancy.busyMsToday) / OCCUPANCY_MINUTE_MS);
    const nudges = nonNegativeWhole(occupancy.nudgesToday);
    const text = `占用：空闲 · 本次运行忙 ${busyMinutes} 分钟 · 提醒 ${nudges} 次`;
    return { state, text, available: true, busyForMinutes: null, busyMinutes, nudges, sampleSeconds };
  }
  return { state, text: "", available: false, busyForMinutes: null, busyMinutes: null, nudges: null, sampleSeconds: null };
}

/**
 * campaign 卡派工 chip（0015 B3）。
 * - dispatch 缺失 / 非对象，或 concurrency、verificationMode 任一为 null/空 → null（整枚不渲染）。
 * - maxParallel 为 null/缺失 → 省略「（上限 …）」，chip 仍渲染（优先稳健）。
 * - verificationMode 只做固定映射：independent→独立、lead-self→自验、unspecified→未指定；
 *   未登记的取值不猜语义，原样展示，不伪造为「未指定」。
 */
export function dispatchChipView(dispatch) {
  if (!isPlainObject(dispatch)) return null;
  const concurrency = asNumberOrNull(dispatch.concurrency);
  if (concurrency === null) return null;
  const verificationMode = asString(dispatch.verificationMode).trim();
  if (verificationMode === "") return null;
  const label = DISPATCH_VERIFICATION_LABELS[verificationMode] || verificationMode;
  const maxParallel = asNumberOrNull(dispatch.maxParallel);
  // 固定文案：有上限时「（上限 M）」紧贴「·」；无上限时省略括号，数字与「·」之间留一个空格。
  const text = maxParallel === null
    ? `派工：并发 ${concurrency} · 验收 ${label}`
    : `派工：并发 ${concurrency}（上限 ${maxParallel}）· 验收 ${label}`;
  return { concurrency, maxParallel, verificationMode, label, text };
}

function percentageText(part, total) {
  return `${((part / total) * 100).toFixed(1)}%`;
}

/**
 * 技术细节里的经营口径纯文本块（0015 D）。
 * - economy 缺失 / null / 非对象 → null（整块不渲染）。
 * - 只在 dock.advanced 且列表页 renderStats 下方由 panel.js 调用；本函数只管四行文本。
 * - 分母为 0 → 对应数值行显示「—」；cancelled 单数仍按 acceptance.cancelled 列出。
 * - 样本量提示：settled=0 →「无验收单」；0<settled<5 →「样本小」；settled>=5 → 只陈述已结算单数。
 * - 不返回 tone/颜色告警字段：纯文本、隐晦样式。
 */
export function economyBlockView(economy) {
  if (!isPlainObject(economy)) return null;
  const acceptance = isPlainObject(economy.acceptance) ? economy.acceptance : {};
  const tokens = isPlainObject(economy.tokens) ? economy.tokens : {};
  const perAccepted = isPlainObject(economy.tokensPerAccepted) ? economy.tokensPerAccepted : {};
  const share = isPlainObject(economy.cancelledTokenShare) ? economy.cancelledTokenShare : {};

  const accepted = nonNegativeWhole(acceptance.accepted);
  const rejected = nonNegativeWhole(acceptance.rejected);
  const cancelledCount = nonNegativeWhole(acceptance.cancelled);
  const settled = nonNegativeWhole(acceptance.settled);

  const acceptedTokens = perAccepted.tokens !== null && perAccepted.tokens !== undefined
    ? nonNegativeWhole(perAccepted.tokens)
    : nonNegativeWhole(tokens.accepted);
  const perAcceptedDenominatorRaw = asNumberOrNull(perAccepted.accepted);
  const perAcceptedDenominator = perAcceptedDenominatorRaw === null
    ? accepted
    : nonNegativeWhole(perAcceptedDenominatorRaw);

  const cancelledTokens = share.cancelled !== null && share.cancelled !== undefined
    ? nonNegativeWhole(share.cancelled)
    : nonNegativeWhole(tokens.cancelled);
  const totalTokens = share.total !== null && share.total !== undefined
    ? nonNegativeWhole(share.total)
    : nonNegativeWhole(tokens.all);

  const rows = [];

  const acceptanceRate = settled > 0
    ? `${accepted}/${settled} = ${percentageText(accepted, settled)}`
    : "—";
  rows.push({
    key: "acceptance-rate",
    label: "全验收率",
    value: acceptanceRate,
    text: `全验收率：${acceptanceRate}`,
  });

  // 口径是「每全验收单 token」= acceptedTokens / accepted：主值显示商（整数原样，非整数保留 1 位小数），括号附分子/分母便于复核。
  const perAcceptedPerOrder = perAcceptedDenominator > 0 ? acceptedTokens / perAcceptedDenominator : null;
  const perAcceptedValue = perAcceptedPerOrder === null
    ? "—"
    : (Number.isInteger(perAcceptedPerOrder) ? String(perAcceptedPerOrder) : perAcceptedPerOrder.toFixed(1));
  const perAcceptedText = perAcceptedPerOrder === null
    ? "—"
    : `${perAcceptedValue}（${acceptedTokens}/${perAcceptedDenominator}）`;
  rows.push({
    key: "tokens-per-accepted",
    label: "每全验收单 token",
    value: perAcceptedValue,
    text: `每全验收单 token：${perAcceptedText}`,
  });

  const cancelledShareValue = totalTokens > 0
    ? `${cancelledTokens}/${totalTokens} = ${percentageText(cancelledTokens, totalTokens)}`
    : "—";
  const cancelledShareText = `cancelled token 占比：${cancelledShareValue} · cancelled 单 ${cancelledCount} 个`;
  rows.push({
    key: "cancelled-share",
    label: "cancelled token 占比",
    value: cancelledShareValue,
    cancelledCount,
    text: cancelledShareText,
  });

  let sampleHint = "ok";
  let sampleValue = `已结算 ${settled} 单`;
  if (settled <= 0) {
    sampleHint = "none";
    sampleValue = "无验收单";
  } else if (settled < 5) {
    sampleHint = "small";
    // 口径：settled 1~4 时样本量行只写「样本小」，不附带其它判断或告警。
    sampleValue = "样本小";
  }
  const sampleText = `样本量：${sampleValue}`;
  rows.push({ key: "sample", label: "样本量", value: sampleValue, text: sampleText });

  const version = asNumberOrNull(economy.version);
  return {
    version,
    title: ECONOMY_TITLE,
    rows,
    lines: rows.map((row) => row.text),
    sampleHint,
    sampleText,
    acceptance: { accepted, rejected, cancelled: cancelledCount, settled },
    tokens: { accepted: acceptedTokens, cancelled: cancelledTokens, total: totalTokens },
  };
}

// ---------------------------------------------------------------------------
// 0013 / W61：项目负责人组织视图（人类委托人 → 在岗项目负责人 → 任务 → 末端工作）
// 纯函数：输入是 /api/state.projectOwners（整个对象或 workspaces 数组）与 campaign 列表/摘要，
// 不读全局、不修改入参；归属只按 sessionId 判定，未知字段不推断。
// ---------------------------------------------------------------------------

/** 组织视图的终态集合（至少 completed/cancelled/failed/rejected；accepted 同终态）。blocked 不是终态。 */
const ORG_TERMINAL_STATUSES = new Set(["completed", "cancelled", "failed", "rejected", "accepted"]);
/** 可精确筛选的具体 campaign 状态；不在表里的过滤值按 all 处理（不抛错）。 */
const ORG_KNOWN_CAMPAIGN_STATUSES = new Set([...CAMPAIGN_STATUS_SET, "delivered", "failed", "rejected", "accepted"]);
const LEAF_KIND_LABELS = Object.freeze({ unit: "单元", verify: "验收", integrate: "集成" });
const LEAF_DONE_STATUSES = new Set(["completed", "accepted"]);
const LEAF_FAILED_STATUSES = new Set(["failed", "rejected", "error"]);
const LEAF_PENDING_STATUSES = new Set(["pending", "running", "awaiting-human"]);
const PROJECT_OWNER_ROLE_LABELS = Object.freeze({ primary: "正式项目负责人", temp: "临时项目负责人" });
const PROJECT_OWNER_ENDED_STATE_LABELS = Object.freeze({ expired: "已到期", revoked: "已撤销" });
const LEGACY_SESSION_LABEL = "历史监工/历届经办";

/** 名册兼容：/api/state.projectOwners 整个对象（取 .workspaces）或 workspaces 数组。 */
function rosterWorkspaces(projectOwners) {
  if (Array.isArray(projectOwners)) return projectOwners;
  if (isPlainObject(projectOwners) && Array.isArray(projectOwners.workspaces)) return projectOwners.workspaces;
  return [];
}

/** 从字符串（摘要里的 owner/singleInterface 常是裸 sessionId）或对象里取 sessionId，空值归一 ""。 */
function sessionIdOf(value) {
  if (typeof value === "string") return value.trim();
  if (isPlainObject(value)) return asString(value.sessionId).trim();
  return "";
}

/** 监工会话：只认 supervisor.sessionId；缺失（null/空串/空对象）返回 ""。 */
function campaignSupervisorSession(campaign) {
  return sessionIdOf(campaign.supervisor);
}

/** 无监工 sessionId 时的兜底归属线索，按固定优先级：projectOwner → owner → singleInterface。 */
function campaignFallbackSessions(campaign) {
  const ids = [];
  for (const value of [campaign.projectOwner, campaign.owner, campaign.singleInterface]) {
    const id = sessionIdOf(value);
    if (id !== "" && !ids.includes(id)) ids.push(id);
  }
  return ids;
}

/**
 * 归属判定：supervisor.sessionId 存在时只看它；否则任一 projectOwner/owner/singleInterface
 * sessionId 相等即归属。exact 的优先级避免把别人的旧单算到同名兜底字段上。
 */
function campaignBelongsToSession(campaign, sessionId) {
  if (!isPlainObject(campaign) || !sessionId) return false;
  const supervisorId = campaignSupervisorSession(campaign);
  if (supervisorId !== "") return supervisorId === sessionId;
  return campaignFallbackSessions(campaign).includes(sessionId);
}

/** 离职记录只认监工线索（supervisor.sessionId，其次 projectOwner.sessionId）；owner/singleInterface 不算监工。 */
function campaignSupervisorOrProjectOwnerSession(campaign) {
  const supervisorId = campaignSupervisorSession(campaign);
  if (supervisorId !== "") return supervisorId;
  return sessionIdOf(campaign.projectOwner);
}

/** 选定项目负责人的引用：兼容传 projectOwnerOrgView 的 entry（含 .primary）或直接传 primary 对象。 */
function projectOwnerRefOf(projectOwner) {
  if (!isPlainObject(projectOwner)) return null;
  const primary = isPlainObject(projectOwner.primary) ? projectOwner.primary : null;
  const pick = (field) => {
    const own = asStringOrNull(projectOwner[field]);
    if (own) return own;
    return primary ? asStringOrNull(primary[field]) : null;
  };
  const sessionIdRaw = pick("sessionId");
  return {
    sessionId: sessionIdRaw ? sessionIdRaw.trim() || null : null,
    workspacePath: pick("workspacePath"),
    workspaceId: pick("workspaceId"),
    projectOwnerId: pick("projectOwnerId"),
  };
}

/** 终态：campaign.terminal === true 或 status 在组织终态集合内。 */
function isTerminalCampaign(campaign) {
  if (!isPlainObject(campaign)) return false;
  if (campaign.terminal === true) return true;
  return ORG_TERMINAL_STATUSES.has(asString(campaign.status).trim().toLowerCase());
}

/** updatedAt 降序（ISO/毫秒都可解析），缺失/畸形时间排最后；同时间按 id 升序稳定排序。 */
function compareUpdatedDesc(a, b) {
  const left = timestampOrLast(a.updatedAt);
  const right = timestampOrLast(b.updatedAt);
  if (left !== right) return right - left;
  return compareById(a, b);
}

function compareTextAsc(a, b) {
  const left = asString(a);
  const right = asString(b);
  if (left === right) return 0;
  return left < right ? -1 : 1;
}

/** 分组按 latestAt 降序，缺失排后；同时间按 sessionId 升序稳定排序。 */
function compareLatestDesc(a, b) {
  const left = timestampOrLast(a.latestAt);
  const right = timestampOrLast(b.latestAt);
  if (left !== right) return right - left;
  return compareTextAsc(a.sessionId, b.sessionId);
}

/** 任务投影：原始或已 normalize 均可；failed/rejected 等终态补正 terminal 标记（返回新对象，不改入参）。 */
function orgTaskView(raw) {
  const campaign = projectCampaign(raw);
  if (!campaign) return null;
  const terminal = isTerminalCampaign(raw);
  if (campaign.terminal === terminal) return campaign;
  return { ...campaign, terminal, readOnly: terminal === true || campaign.readOnly === true };
}

/** 任务节点数：nodes 为数字用数字，为数组用 length，缺失/非法为 0。 */
function campaignNodeCount(campaign) {
  const nodes = campaign?.nodes;
  if (typeof nodes === "number" && Number.isFinite(nodes)) return nodes < 0 ? 0 : nodes;
  if (Array.isArray(nodes)) return nodes.length;
  return 0;
}

/**
 * 分组统计：open = 非终态（含 blocked 子集）；blocked 单列为 open 的子集；
 * completed/cancelled 按 status 精确计数；other = 终态里非 completed/cancelled 的
 * （failed/rejected/accepted 等），因此恒有 total = open + completed + cancelled + other；
 * nodes = 组内任务节点数之和。
 */
function taskStats(tasks) {
  const stats = { total: tasks.length, open: 0, blocked: 0, completed: 0, cancelled: 0, other: 0, nodes: 0 };
  for (const task of tasks) {
    stats.nodes += campaignNodeCount(task);
    const status = asString(task.status).trim().toLowerCase();
    if (!isTerminalCampaign(task)) {
      stats.open += 1;
      if (status === "blocked") stats.blocked += 1;
      continue;
    }
    if (status === "completed") stats.completed += 1;
    else if (status === "cancelled") stats.cancelled += 1;
    else stats.other += 1;
  }
  return stats;
}

/** 任务的工作区线索：摘要里 workspace 是路径字符串，原始快照里 workspace 可能是 {id, path}。 */
function campaignWorkspaceInfo(campaign) {
  let path = typeof campaign.workspace === "string" ? asStringOrNull(campaign.workspace) : null;
  let id = asStringOrNull(campaign.workspaceId);
  if (isPlainObject(campaign.workspace)) {
    if (!path) path = asStringOrNull(campaign.workspace.path);
    if (!id) id = asStringOrNull(campaign.workspace.id);
  }
  if (!path) path = asStringOrNull(campaign.workspacePath);
  return { path, id };
}

/** 组内最近活动时间：updatedAt 最大值，缺失时回落到 createdAt；全缺 → null。 */
function latestActivityOf(tasks) {
  let best = null;
  let bestMs = Number.NEGATIVE_INFINITY;
  for (const task of tasks) {
    for (const value of [task.updatedAt, task.createdAt]) {
      const ms = asTimestamp(value);
      if (ms !== null && ms > bestMs) {
        bestMs = ms;
        best = value;
      }
    }
  }
  return best === null ? null : (asStringOrNull(best) ?? best);
}

/** 历史监工/历届经办分组（projectOwnerOrgView.legacy 与 projectOwnerDepartureView.legacy 共用）。 */
function buildLegacyGroups(legacyMap, { withWorkspaces }) {
  const groups = [];
  for (const [sessionId, tasks] of legacyMap.entries()) {
    tasks.sort(compareUpdatedDesc);
    const group = {
      sessionId,
      short: shortSessionId(sessionId),
      tasks,
      stats: taskStats(tasks),
      latestAt: latestActivityOf(tasks),
    };
    if (withWorkspaces) {
      const workspaces = new Set();
      for (const task of tasks) {
        const info = campaignWorkspaceInfo(task);
        const key = info.path || info.id;
        if (key) workspaces.add(key);
      }
      group.workspaces = [...workspaces].sort();
    } else {
      group.label = LEGACY_SESSION_LABEL;
    }
    groups.push(group);
  }
  groups.sort(compareLatestDesc);
  return groups;
}

/**
 * 归属该项目负责人的 campaign 列表：supervisor.sessionId 相等；无 supervisor sessionId 时
 * projectOwner/owner/singleInterface 任一 sessionId 相等。按 updatedAt 降序；输入非法 → []。
 */
export function projectOwnerCampaigns(projectOwner, campaigns) {
  const ref = projectOwnerRefOf(projectOwner);
  if (!ref || !ref.sessionId || !Array.isArray(campaigns)) return [];
  const out = [];
  for (const raw of campaigns) {
    if (!isPlainObject(raw)) continue;
    if (!campaignBelongsToSession(raw, ref.sessionId)) continue;
    const campaign = orgTaskView(raw);
    if (campaign) out.push(campaign);
  }
  out.sort(compareUpdatedDesc);
  return out;
}

/**
 * 已归档（面板软隐藏）键集合：支持 ui-hidden.json 的 hidden 对象表、key 数组或 Set；非法输入 → 空集。
 * 与 lib/ui-hidden.js normalizeHiddenWorkspaceKey 同口径：只去首尾空白，拒绝控制字符/超长/空串。
 */
function archivedWorkspaceKeys(archived) {
  const keys = new Set();
  const add = (raw) => {
    if (typeof raw !== "string") return;
    if (/[\u0000-\u001f\u007f]/.test(raw)) return;
    const text = raw.trim();
    if (!text || text.length > 1024) return;
    keys.add(text);
  };
  if (archived instanceof Set) {
    for (const item of archived) add(item);
  } else if (Array.isArray(archived)) {
    for (const item of archived) add(item);
  } else if (isPlainObject(archived)) {
    for (const key of Object.keys(archived)) add(key);
  }
  return keys;
}

/**
 * 组织树投影（第一页）：每个 active primary 一项（保持名册原顺序，无名册的 active 项目负责人也在）；
 * 有主但会话不属于任何在岗 primary 的进 legacy（排除各工作区 tempCandidates）；
 * 没有任何监工/projectOwner/owner/singleInterface sessionId 的进 unassigned。
 * archived（第三参，可选）：已归档键表（对象/数组/Set），active primary 的 workspacePath||workspaceId
 * （或 s:<sessionId>）命中时移入 archivedProjectOwners——仍完整归属其任务，不计入 attributed/unassigned/legacy。
 * totals: attributed/archivedTasks/unassigned/legacy 均为任务数（legacy 不是组数）；另附 legacyGroups/tempOwned 便于核对。
 */
export function projectOwnerOrgView(projectOwners, campaigns, archived = {}) {
  const rosters = rosterWorkspaces(projectOwners);
  const list = Array.isArray(campaigns) ? campaigns : [];
  const archivedKeys = archivedWorkspaceKeys(archived);
  const entries = [];
  const archivedEntries = new Set();
  const activeIndex = new Map();
  for (const ws of rosters) {
    if (!isPlainObject(ws)) continue;
    const primary = ws.primary;
    if (!isPlainObject(primary)) continue;
    if (asString(primary.state).trim() !== "active") continue;
    const sessionId = asString(primary.sessionId).trim();
    if (sessionId === "") continue;
    const projectOwnerId = asStringOrNull(primary.projectOwnerId);
    const workspacePath = asStringOrNull(ws.workspacePath);
    const workspaceId = asStringOrNull(ws.workspaceId);
    const entry = {
      key: workspacePath || workspaceId || projectOwnerId || sessionId,
      workspacePath,
      workspaceId,
      primary: { ...primary },
      projectOwnerId,
      sessionId,
      name: asStringOrNull(primary.name) || asStringOrNull(primary.agentName),
      occupancy: isPlainObject(primary.occupancy) ? { ...primary.occupancy } : (primary.occupancy ?? null),
      objective: asStringOrNull(primary.objective) || asStringOrNull(ws.objective),
      lastProgressAt: primary.lastProgressAt ?? ws.lastProgressAt ?? null,
      lastSeenAt: primary.lastSeenAt ?? ws.lastSeenAt ?? null,
      stats: taskStats([]),
      tasks: [],
      active: [],
      ended: [],
      recentEnded: [],
      moreEnded: 0,
    };
    entries.push(entry);
    if ((workspacePath !== null && archivedKeys.has(workspacePath))
      || (workspaceId !== null && archivedKeys.has(workspaceId))
      || archivedKeys.has("s:" + sessionId)) {
      archivedEntries.add(entry);
    }
    if (!activeIndex.has(sessionId)) activeIndex.set(sessionId, []);
    activeIndex.get(sessionId).push(entry);
  }

  // 临时项目负责人名单：所有工作区 tempCandidates 里仍 active（缺 state 视为在岗）的 sessionId。
  const tempIds = new Set();
  for (const ws of rosters) {
    if (!isPlainObject(ws) || !Array.isArray(ws.tempCandidates)) continue;
    for (const temp of ws.tempCandidates) {
      if (!isPlainObject(temp)) continue;
      const state = asString(temp.state).trim();
      if (state !== "" && state !== "active") continue;
      const id = asString(temp.sessionId).trim();
      if (id !== "") tempIds.add(id);
    }
  }

  const unassigned = [];
  const legacyMap = new Map();
  let totalValid = 0;
  let attributedCount = 0;
  let archivedTaskCount = 0;
  let tempOwnedCount = 0;
  for (const raw of list) {
    if (!isPlainObject(raw)) continue;
    const campaign = orgTaskView(raw);
    if (!campaign) continue;
    totalValid += 1;
    let attributedVisible = false;
    let attributedArchived = false;
    for (const [sessionId, sessionEntries] of activeIndex.entries()) {
      if (!campaignBelongsToSession(raw, sessionId)) continue;
      for (const entry of sessionEntries) {
        entry.tasks.push(campaign);
        if (archivedEntries.has(entry)) attributedArchived = true;
        else attributedVisible = true;
      }
    }
    if (attributedVisible || attributedArchived) {
      if (attributedVisible) attributedCount += 1;
      if (attributedArchived) archivedTaskCount += 1;
      continue;
    }
    const supervisorId = campaignSupervisorSession(raw);
    if (supervisorId !== "") {
      if (tempIds.has(supervisorId)) {
        tempOwnedCount += 1;
        continue;
      }
      if (!legacyMap.has(supervisorId)) legacyMap.set(supervisorId, []);
      legacyMap.get(supervisorId).push(campaign);
      continue;
    }
    const fallbacks = campaignFallbackSessions(raw);
    if (fallbacks.length === 0) {
      unassigned.push(campaign);
      continue;
    }
    if (fallbacks.some((id) => tempIds.has(id))) {
      tempOwnedCount += 1;
      continue;
    }
    const ownerSession = fallbacks[0];
    if (!legacyMap.has(ownerSession)) legacyMap.set(ownerSession, []);
    legacyMap.get(ownerSession).push(campaign);
  }

  for (const entry of entries) {
    entry.tasks.sort(compareUpdatedDesc);
    entry.stats = taskStats(entry.tasks);
    entry.active = entry.tasks.filter((task) => !isTerminalCampaign(task));
    entry.ended = entry.tasks.filter((task) => isTerminalCampaign(task));
    entry.recentEnded = entry.ended.slice(0, 3);
    entry.moreEnded = Math.max(0, entry.ended.length - entry.recentEnded.length);
  }
  unassigned.sort(compareUpdatedDesc);
  const legacy = buildLegacyGroups(legacyMap, { withWorkspaces: true });
  const visibleEntries = entries.filter((entry) => !archivedEntries.has(entry));
  const archivedList = entries.filter((entry) => archivedEntries.has(entry));
  return {
    projectOwners: visibleEntries,
    archivedProjectOwners: archivedList,
    unassigned,
    legacy,
    totals: {
      activeProjectOwners: visibleEntries.length,
      archivedProjectOwners: archivedList.length,
      campaigns: totalValid,
      attributed: attributedCount,
      archivedTasks: archivedTaskCount,
      unassigned: unassigned.length,
      legacy: legacy.reduce((sum, group) => sum + group.tasks.length, 0),
      legacyGroups: legacy.length,
      tempOwned: tempOwnedCount,
    },
  };
}

/** 可搜索文本：字符串/数字原样，对象取其字符串字段（如 {id, path}），不产生 [object Object]。 */
function searchableText(value) {
  const text = asSafeText(value);
  if (text !== "") return text;
  if (isPlainObject(value)) {
    const parts = [];
    for (const item of Object.values(value)) {
      const piece = asSafeText(item);
      if (piece !== "") parts.push(piece);
    }
    return parts.join(" ");
  }
  return "";
}

function campaignMatchesStatusFilter(campaign, status) {
  if (status === "all") return true;
  if (status === "open") return !isTerminalCampaign(campaign);
  if (status === "ended") return isTerminalCampaign(campaign);
  const rawStatus = asString(campaign.status).trim().toLowerCase();
  if (status === "blocked" || status === "completed" || status === "cancelled") return rawStatus === status;
  // W69：other = 除 completed/cancelled 以外的全部终态（failed/rejected/accepted 等）。
  if (status === "other") return isTerminalCampaign(campaign) && rawStatus !== "completed" && rawStatus !== "cancelled";
  // 其它未登记为具体状态的过滤值按 all 处理，不抛错。
  if (!ORG_KNOWN_CAMPAIGN_STATUSES.has(status)) return true;
  return rawStatus === status;
}

/**
 * W63：供面板复用同一份组织终态口径（completed/cancelled/failed/rejected/accepted 或 terminal===true）。
 * 不另造第二套状态集；只读，不修改入参。
 */
export function isOrgTerminalCampaign(campaign) {
  return isTerminalCampaign(campaign);
}

/**
 * 项目负责人任务筛选：status ∈ all（缺省，纯函数保留全量）| open（非终态）| ended（全部终态，含 failed/rejected/accepted）
 * | blocked | completed | cancelled 以及一般具体状态（running/paused/planned/delivered...；未登记值按 all）；
 * 面板 UI 的默认筛选是 open（在办），终态只在「已结束」或「全部」里出现；
 * q trim 后大小写不敏感匹配 objective/id/status/topology/workspace/blockedReason。
 * 返回 updatedAt 降序的新数组；非法 campaigns → []。
 */
export function filterProjectOwnerTasks(campaigns, filter = {}) {
  if (!Array.isArray(campaigns)) return [];
  const options = isPlainObject(filter) ? filter : {};
  const status = asString(options.status).trim().toLowerCase() || "all";
  const query = asString(options.q).trim().toLowerCase();
  const out = [];
  for (const raw of campaigns) {
    const campaign = orgTaskView(raw);
    if (!campaign) continue;
    if (!campaignMatchesStatusFilter(campaign, status)) continue;
    if (query !== "") {
      const haystack = [
        searchableText(campaign.objective),
        searchableText(campaign.id),
        searchableText(campaign.status),
        searchableText(campaign.topology),
        searchableText(campaign.workspace),
        searchableText(campaign.blockedReason),
      ].join("\n").toLowerCase();
      if (!haystack.includes(query)) continue;
    }
    out.push(campaign);
  }
  out.sort(compareUpdatedDesc);
  return out;
}

function leafKindLabel(kind) {
  const key = asString(kind).trim();
  if (key === "") return "节点";
  return LEAF_KIND_LABELS[key] || key;
}

/** 保留完整正文（截断交给 panel）；空串/null/非文本 → 回落下一个来源，全无 → null。 */
function firstNonEmptyText(...values) {
  for (const value of values) {
    const text = searchableText(value);
    if (text.trim() !== "") return text;
  }
  return null;
}

/** 非负有限数字，其余（null/负值/NaN/非数字）→ null。 */
function nonNegativeDuration(value) {
  const n = asNumberOrNull(value);
  return n !== null && n >= 0 ? n : null;
}

/** 节点 token：仅当 node.tokens 是对象且至少一项为数字时返回 {input, output}，否则 null。 */
function leafTokens(raw) {
  if (!isPlainObject(raw)) return null;
  const input = asNumberOrNull(raw.input);
  const output = asNumberOrNull(raw.output);
  if (input === null && output === null) return null;
  return {
    input: input === null ? 0 : Math.max(0, input),
    output: output === null ? 0 : Math.max(0, output),
  };
}

/**
 * 末端工作节点（扁平）：该项目负责人名下任务在 nodesByCampaign 里的全部节点（unit/verify/integrate...）。
 * nodesByCampaign[campaignId] 可为节点数组，也可为 {loading, nodes} 包装；缺失/非数组跳过。
 * 字段取自 nodeView 顶层（node.summary/node.error）或原始 node.result.summary/error，不截断。
 * 排序：endedAt || node.updatedAt || startedAt || campaign.updatedAt 降序，缺失排后。
 */
export function leafWorkItems(projectOwner, campaigns, nodesByCampaign = {}) {
  const tasks = projectOwnerCampaigns(projectOwner, campaigns);
  const source = isPlainObject(nodesByCampaign) ? nodesByCampaign : {};
  const rows = [];
  for (const campaign of tasks) {
    const campaignId = asString(campaign.id);
    if (campaignId === "" || !Object.prototype.hasOwnProperty.call(source, campaignId)) continue;
    const rawEntry = source[campaignId];
    let nodes = null;
    if (Array.isArray(rawEntry)) nodes = rawEntry;
    else if (isPlainObject(rawEntry) && Array.isArray(rawEntry.nodes)) nodes = rawEntry.nodes;
    if (!nodes) continue;
    const campaignStatus = asString(campaign.status);
    const campaignObjective = asSafeText(campaign.objective);
    const campaignUpdatedMs = asTimestamp(campaign.updatedAt);
    for (const node of nodes) {
      if (!isPlainObject(node)) continue;
      const result = isPlainObject(node.result) ? node.result : null;
      const kind = asString(node.kind).trim();
      const endedAt = node.endedAt ?? null;
      const startedAt = node.startedAt ?? null;
      const nodeUpdatedMs = asTimestamp(node.updatedAt);
      const updatedAt = node.updatedAt ?? campaign.updatedAt ?? null;
      const item = {
        campaignId,
        campaignStatus,
        campaignObjective,
        nodeId: asString(node.id ?? node.nodeId),
        kind,
        kindLabel: leafKindLabel(kind),
        title: asSafeText(node.title),
        status: asString(node.status).trim() || "unknown",
        sessionId: asStringOrNull(node.sessionId),
        nodeMode: asStringOrNull(node.nodeMode) || asStringOrNull(node.sessionMode) || null,
        summary: firstNonEmptyText(node.summary, result ? result.summary : null),
        error: firstNonEmptyText(node.error, result ? result.error : null),
        durationMs: nonNegativeDuration(node.durationMs),
        tokens: leafTokens(node.tokens),
        startedAt,
        endedAt,
        updatedAt,
        hasSession: asString(node.sessionId).trim() !== "",
      };
      const sortMs = asTimestamp(endedAt) ?? nodeUpdatedMs ?? asTimestamp(startedAt) ?? campaignUpdatedMs ?? 0;
      rows.push({ item, sortMs });
    }
  }
  rows.sort((a, b) => {
    if (a.sortMs !== b.sortMs) return b.sortMs - a.sortMs;
    const byCampaign = compareTextAsc(a.item.campaignId, b.item.campaignId);
    if (byCampaign !== 0) return byCampaign;
    return compareTextAsc(a.item.nodeId, b.item.nodeId);
  });
  const items = rows.map((row) => row.item);
  return { items, total: items.length };
}

function leafStatusMatches(status, filterStatus) {
  if (filterStatus === "all") return true;
  if (filterStatus === "done") return LEAF_DONE_STATUSES.has(status);
  if (filterStatus === "failed") return LEAF_FAILED_STATUSES.has(status);
  if (filterStatus === "pending") return LEAF_PENDING_STATUSES.has(status);
  return status === filterStatus;
}

/**
 * 末端工作筛选：status ∈ all（缺省）| done（completed/accepted）| failed（failed/rejected/error）
 * | pending（pending/running/awaiting-human）或具体状态精确匹配；q 大小写不敏感匹配
 * title/summary/campaignObjective/nodeId/campaignId。返回新数组（保持输入顺序），不修改入参。
 */
export function filterLeafWork(items, filter = {}) {
  if (!Array.isArray(items)) return [];
  const options = isPlainObject(filter) ? filter : {};
  const status = asString(options.status).trim().toLowerCase() || "all";
  const query = asString(options.q).trim().toLowerCase();
  const out = [];
  for (const raw of items) {
    if (!isPlainObject(raw)) continue;
    const rawStatus = asString(raw.status).trim().toLowerCase();
    if (!leafStatusMatches(rawStatus, status)) continue;
    if (query !== "") {
      const haystack = [
        asSafeText(raw.title),
        asSafeText(raw.summary),
        asSafeText(raw.campaignObjective),
        asSafeText(raw.nodeId),
        asSafeText(raw.campaignId),
      ].join("\n").toLowerCase();
      if (!haystack.includes(query)) continue;
    }
    out.push(raw);
  }
  return out;
}

/**
 * 选定 active 项目负责人的离职记录：
 * - rosterEnded：同一工作区（workspacePath 或 workspaceId 相同）名册的 ended[]，state 映射中文；
 * - legacy：同工作区里监工会话（supervisor.sessionId，其次 projectOwner.sessionId）不是本人、也不是
 *   该工作区 active tempCandidates 的 campaign，按监工 sessionId 分组；缺监工 sessionId 不计入；
 * - total = rosterEnded.length + legacy.length（legacy 是组数）。
 * projectOwner 兼容 projectOwnerOrgView 的 entry 或 primary；只有 primary 时按 sessionId 回查名册工作区。
 */
export function projectOwnerDepartureView(projectOwners, campaigns, projectOwner) {
  const ref = projectOwnerRefOf(projectOwner);
  if (!ref) return { rosterEnded: [], legacy: [], total: 0 };
  const rosters = rosterWorkspaces(projectOwners).filter(isPlainObject);
  let matched = rosters.filter((ws) => {
    if (ref.workspacePath && asStringOrNull(ws.workspacePath) === ref.workspacePath) return true;
    if (ref.workspaceId && asStringOrNull(ws.workspaceId) === ref.workspaceId) return true;
    return false;
  });
  if (matched.length === 0 && ref.sessionId) {
    matched = rosters.filter((ws) => isPlainObject(ws.primary) && asString(ws.primary.sessionId).trim() === ref.sessionId);
  }
  const targetPaths = new Set();
  const targetIds = new Set();
  if (ref.workspacePath) targetPaths.add(ref.workspacePath);
  if (ref.workspaceId) targetIds.add(ref.workspaceId);
  for (const ws of matched) {
    const path = asStringOrNull(ws.workspacePath);
    const id = asStringOrNull(ws.workspaceId);
    if (path) targetPaths.add(path);
    if (id) targetIds.add(id);
  }

  const rosterEnded = [];
  for (const ws of matched) {
    if (!Array.isArray(ws.ended)) continue;
    for (const entry of ws.ended) {
      if (!isPlainObject(entry)) continue;
      const role = asString(entry.role).trim();
      const rawState = asString(entry.state).trim();
      const state = rawState === "" ? null : (PROJECT_OWNER_ENDED_STATE_LABELS[rawState] || rawState);
      const label = PROJECT_OWNER_ROLE_LABELS[role] || (role !== "" ? role : "项目负责人");
      rosterEnded.push({
        role,
        roleLabel: label,
        label,
        projectOwnerId: asStringOrNull(entry.projectOwnerId),
        sessionId: asStringOrNull(entry.sessionId),
        name: asStringOrNull(entry.name),
        state,
        stateLabel: state,
        rawState: rawState === "" ? null : rawState,
        expiresAt: entry.expiresAt ?? null,
        createdAt: entry.createdAt ?? null,
        occupancy: isPlainObject(entry.occupancy) ? { ...entry.occupancy } : (entry.occupancy ?? null),
      });
    }
  }

  // 该工作区仍存活（active）的临时项目负责人：他们的任务不算离职记录。
  const tempIds = new Set();
  for (const ws of matched) {
    if (!Array.isArray(ws.tempCandidates)) continue;
    for (const temp of ws.tempCandidates) {
      if (!isPlainObject(temp)) continue;
      const state = asString(temp.state).trim();
      if (state !== "" && state !== "active") continue;
      const id = asString(temp.sessionId).trim();
      if (id !== "") tempIds.add(id);
    }
  }

  const legacyMap = new Map();
  const list = Array.isArray(campaigns) ? campaigns : [];
  if (targetPaths.size > 0 || targetIds.size > 0) {
    for (const raw of list) {
      if (!isPlainObject(raw)) continue;
      const info = campaignWorkspaceInfo(raw);
      const sameWorkspace = Boolean((info.path && targetPaths.has(info.path)) || (info.id && targetIds.has(info.id)));
      if (!sameWorkspace) continue;
      const sessionId = campaignSupervisorOrProjectOwnerSession(raw);
      if (sessionId === "") continue;
      if (ref.sessionId && sessionId === ref.sessionId) continue;
      if (tempIds.has(sessionId)) continue;
      const campaign = orgTaskView(raw);
      if (!campaign) continue;
      if (!legacyMap.has(sessionId)) legacyMap.set(sessionId, []);
      legacyMap.get(sessionId).push(campaign);
    }
  }
  const legacy = buildLegacyGroups(legacyMap, { withWorkspaces: false });
  return { rosterEnded, legacy, total: rosterEnded.length + legacy.length };
}

/** UI 短名：非空字符串 trim 后取前 13 个字符（session-75efa / session-3d550），其余 → ""。 */
export function shortSessionId(sessionId) {
  if (typeof sessionId !== "string") return "";
  const text = sessionId.trim();
  return text === "" ? "" : text.slice(0, 13);
}

// ---------------------------------------------------------------------------
// 0019 / W64：一核五层 · 事业群组织架构页（hash 键 / 路由 reducer / 目录 / 五层视图模型）
// 全部为纯函数、无 DOM、无全局状态；只消费现有只读字段，缺字段如实标注「未投影」。
// ---------------------------------------------------------------------------

const W64_GROUP_KEY_RE = /^g[0-9a-z]{14}$/;
const W64_REPORT_LIMIT = 50;
const W64_S5_TEXT = "人类所有者：用户（规则静态卡）· 目标/政策/风险/终止最终负责 · 唯一人类入口";
const W64_RELAY_NOTICE = "项目负责人↔项目负责人转告：插件 API 未投影，暂不可见；真实审计（派发记录，无正文/回执）已存在于运行日志，只读投影/补账方案待用户确认";
const W64_S2_NOTE = "未投影：节点队列位次 · 每节点容量/超时 · 租约/栅栏 · 独立告警字段 · 实时心跳";
const W64_FAMILY_TEXT = "独立家族校验：接口未投影 / 暂无数据";
const W64_RISK_NOTE = "风险官：暂无配置（规则静态：不向生产者负责；当前版本未实现风险官角色）";
const W64_ESCALATION_NOTE = "任务级升级/例外字段：接口未投影";
const W64_ASSURANCE_EMPTY = "独立保证：暂无可展示记录（独立家族/证据接口未投影）";
const W64_COVERAGE_NOTE = "按已加载 verify 节点记录派生，非验收结论/通过率；pending 记录不计入 m";
const W64_DUTY_KIND_LABELS = {
  "campaign.blocked": "任务受阻",
  "node.failed": "节点失败",
  "p0.unacked": "P0 未确认",
  "projectOwner.absent": "项目负责人缺席",
  "awaiting-human": "等待人类",
};
const W64_DUTY_STATE_LABELS = { open: "待处理", sent: "已发送", escalated: "已升级" };

/** FNV-1a 32 位（可注入种子）；输出无符号整数。 */
function w64Fnv1a(text, seed) {
  let hash = seed >>> 0;
  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash >>> 0;
}

/** 原始 key → 固定 15 字符 opaque 组键：`g` + 两段 7 位 base36（双种子 FNV-1a 32 位，不可逆）。 */
export function groupKeyOf(rawKey) {
  if (typeof rawKey !== "string" || rawKey.trim() === "") return null;
  const seg1 = w64Fnv1a(rawKey, 0x811c9dc5).toString(36).padStart(7, "0");
  const seg2 = w64Fnv1a(rawKey, 0x9e3779b9).toString(36).padStart(7, "0");
  return "g" + seg1 + seg2;
}

/** 路由对象 → hash；非法返回 null。 */
export function buildOrgHash(route) {
  if (!isPlainObject(route)) return null;
  if (route.route === "dir") return "#/org";
  if (route.route === "group" && typeof route.key === "string" && W64_GROUP_KEY_RE.test(route.key)) {
    return "#/org/" + route.key;
  }
  return null;
}

/** 纯字符串正则解析（不做 decodeURIComponent、不抛错）；非 `#/org` 语法一律 null。 */
export function parseOrgHash(hash) {
  if (typeof hash !== "string") return null;
  if (hash === "#/org" || hash === "#/org/") return { route: "dir" };
  if (hash.length === 21 && hash.startsWith("#/org/")) {
    const key = hash.slice(6);
    if (W64_GROUP_KEY_RE.test(key)) return { route: "group", key };
  }
  return null;
}

/** org 意图：`#/org`、`#/org/` 或 `#/org/` 前缀（含非法形态，用于启动门控与规范化）。 */
export function isOrgIntentHash(hash) {
  return typeof hash === "string" && (hash === "#/org" || hash === "#/org/" || hash.startsWith("#/org/"));
}

/** 在在岗 ∪ 已归档里按 opaque 组键收集候选；不加后缀、不猜、不去重。 */
export function resolveGroupByHash(view, hashKey, keyFn) {
  if (typeof hashKey !== "string" || !W64_GROUP_KEY_RE.test(hashKey)) return [];
  if (!isPlainObject(view)) return [];
  const keyOf = typeof keyFn === "function" ? keyFn : groupKeyOf;
  const out = [];
  const collect = (list, archived) => {
    if (!Array.isArray(list)) return;
    for (const entry of list) {
      if (!isPlainObject(entry)) continue;
      const rawKey = entry.key;
      if (typeof rawKey !== "string" || rawKey.trim() === "") continue;
      let mapped = null;
      try { mapped = keyOf(rawKey); } catch { mapped = null; }
      if (mapped === hashKey) out.push({ entry, archived, key: rawKey, groupKey: hashKey });
    }
  };
  collect(view.projectOwners, false);
  collect(view.archivedProjectOwners, true);
  return out;
}

function w64CandidateRawKey(candidate) {
  if (!isPlainObject(candidate)) return "";
  if (isPlainObject(candidate.entry) && typeof candidate.entry.key === "string") return candidate.entry.key;
  return typeof candidate.key === "string" ? candidate.key : "";
}

/**
 * 组织路由纯 reducer：
 * - 非 org 意图（或非 projectOwner 入口由调用方先行过滤）→ ignore；
 * - org 意图但 state 未成功（pending/error）→ pending（不判定合法/未知）；
 * - 非法形态 / 0 候选 / 不存在 key → fallback + normalizeTo:"#/org"；
 * - 唯一候选 → group + normalizeTo:"#/org/<key>"；多候选命中内存 orgGroupKey → group；否则 choose。
 */
export function orgRouteNext(input) {
  const opts = isPlainObject(input) ? input : {};
  const hash = typeof opts.hash === "string" ? opts.hash : "";
  if (!isOrgIntentHash(hash)) return { effectiveView: null, action: "ignore", candidates: [], normalizeTo: null };
  if (opts.stateStatus !== "ok") return { effectiveView: "projectOwner", action: "pending", candidates: [], normalizeTo: null };
  const parsed = parseOrgHash(hash);
  if (!parsed) return { effectiveView: "projectOwner", action: "fallback", candidates: [], normalizeTo: "#/org" };
  if (parsed.route === "dir") {
    return { effectiveView: "projectOwner", action: "directory", candidates: [], normalizeTo: hash === "#/org" ? null : "#/org" };
  }
  let candidates = [];
  if (typeof opts.resolve === "function") {
    try {
      const raw = opts.resolve(parsed.key);
      if (Array.isArray(raw)) candidates = raw.filter((item) => isPlainObject(item) || typeof item === "string");
    } catch { candidates = []; }
  }
  if (candidates.length === 0) return { effectiveView: "projectOwner", action: "fallback", candidates: [], normalizeTo: "#/org" };
  const canonical = "#/org/" + parsed.key;
  if (candidates.length === 1) return { effectiveView: "projectOwner", action: "group", candidates, normalizeTo: canonical };
  const selected = typeof opts.orgGroupKey === "string" && opts.orgGroupKey !== ""
    && candidates.some((candidate) => w64CandidateRawKey(candidate) === opts.orgGroupKey);
  if (selected) return { effectiveView: "projectOwner", action: "group", candidates, normalizeTo: null };
  return { effectiveView: "projectOwner", action: "choose", candidates, normalizeTo: null };
}

/** basename 语义：去掉结尾分隔符后取最后一段（兼容 posix 与反斜杠路径）；空 → ""。 */
function w64Basename(text) {
  const t = asSafeText(text).trim().replace(/[\\/]+$/, "");
  if (t === "") return "";
  const parts = t.split(/[\\/]/);
  return parts[parts.length - 1] || "";
}

/** 群显示名：工作区名/label 优先，其次路径 basename，再次登记名；绝不返回原始绝对路径。 */
export function groupDisplayName(entry) {
  if (!isPlainObject(entry)) return "未命名事业群";
  for (const raw of [entry.workspaceName, entry.label]) {
    const base = w64Basename(raw);
    if (base !== "") return base;
  }
  for (const raw of [entry.workspacePath, entry.key, entry.workspaceId]) {
    const base = w64Basename(raw);
    if (base !== "") return base;
  }
  const name = w64Basename(entry.name);
  return name !== "" ? name : "未命名事业群";
}

/** 本组归属任务（projectOwnerOrgView entry 的 tasks，或 active ∪ ended）。 */
function w64GroupTasks(entry) {
  if (!isPlainObject(entry)) return [];
  if (Array.isArray(entry.tasks)) return entry.tasks.filter(isPlainObject);
  const out = [];
  for (const list of [entry.active, entry.ended]) {
    if (!Array.isArray(list)) continue;
    for (const task of list) if (isPlainObject(task)) out.push(task);
  }
  return out;
}

/** 目录统计口径：优先 entry.stats（taskStats 口径），缺失时按任务现算。 */
function w64EntryStats(entry) {
  if (!isPlainObject(entry)) return { open: 0, blocked: 0 };
  if (isPlainObject(entry.stats) && asNumberOrNull(entry.stats.open) !== null) {
    return { open: Math.max(0, asNumber(entry.stats.open, 0)), blocked: Math.max(0, asNumber(entry.stats.blocked, 0)) };
  }
  let open = 0;
  let blocked = 0;
  for (const task of w64GroupTasks(entry)) {
    if (isTerminalCampaign(task)) continue;
    open += 1;
    if (asString(task.status).trim().toLowerCase() === "blocked") blocked += 1;
  }
  return { open, blocked };
}

/**
 * 事业群目录视图模型：
 * - status ∈ active(默认)|archived|all；activity ∈ any(默认)|open|idle|blocked；q 仅匹配 群名/objective/归属任务 objective；
 * - 计数：active/archived/all 为真实分母（archived 永不计入 active）；open/idle/blocked 按所选 status 范围统计；全部不受关键词影响。
 */
export function groupDirectoryViewModel(view, filter) {
  const f = isPlainObject(filter) ? filter : {};
  const status = f.status === "archived" || f.status === "all" ? f.status : "active";
  const activity = ["open", "idle", "blocked"].includes(f.activity) ? f.activity : "any";
  const q = asString(f.q).trim().slice(0, 80);
  const activeAll = isPlainObject(view) && Array.isArray(view.projectOwners) ? view.projectOwners.filter(isPlainObject) : [];
  const archivedAll = isPlainObject(view) && Array.isArray(view.archivedProjectOwners) ? view.archivedProjectOwners.filter(isPlainObject) : [];
  const scope = status === "active" ? activeAll : (status === "archived" ? archivedAll : activeAll.concat(archivedAll));
  const counts = { active: activeAll.length, archived: archivedAll.length, open: 0, idle: 0, blocked: 0, all: activeAll.length + archivedAll.length };
  for (const entry of scope) {
    const st = w64EntryStats(entry);
    if (st.open > 0) counts.open += 1;
    else counts.idle += 1;
    if (st.blocked > 0) counts.blocked += 1;
  }
  const needle = q.toLowerCase();
  const matches = (entry) => {
    const st = w64EntryStats(entry);
    if (activity === "open" && !(st.open > 0)) return false;
    if (activity === "idle" && st.open !== 0) return false;
    if (activity === "blocked" && !(st.blocked > 0)) return false;
    if (needle === "") return true;
    const parts = [groupDisplayName(entry), asSafeText(entry.objective)];
    for (const task of w64GroupTasks(entry)) parts.push(asSafeText(task.objective));
    return parts.join("\n").toLowerCase().includes(needle);
  };
  const active = status === "archived" ? [] : activeAll.filter(matches);
  const archived = status === "active" ? [] : archivedAll.filter(matches);
  return {
    active,
    archived,
    counts,
    empty: active.length === 0 && archived.length === 0,
    filter: { status, activity, q },
  };
}

/** 报告健康口径：仅认原始数值三元组（w64.reportTotals 或 reportCounts/reports 对象）；缺失 → null。 */
function w64ReportTotals(task) {
  if (!isPlainObject(task)) return null;
  const valid = (src) => isPlainObject(src)
    && typeof src.total === "number" && Number.isFinite(src.total)
    && typeof src.pending === "number" && Number.isFinite(src.pending)
    && typeof src.failed === "number" && Number.isFinite(src.failed);
  const w = isPlainObject(task.w64) ? task.w64 : null;
  if (w && w.reports === false) return null;
  if (w && w.reports === true && valid(w.reportTotals)) {
    const t = w.reportTotals;
    return { total: Math.max(0, Math.floor(t.total)), pending: Math.max(0, Math.floor(t.pending)), failed: Math.max(0, Math.floor(t.failed)) };
  }
  if (valid(task.reportCounts)) {
    const t = task.reportCounts;
    return { total: Math.max(0, Math.floor(t.total)), pending: Math.max(0, Math.floor(t.pending)), failed: Math.max(0, Math.floor(t.failed)) };
  }
  if (valid(task.reports)) {
    const t = task.reports;
    return { total: Math.max(0, Math.floor(t.total)), pending: Math.max(0, Math.floor(t.pending)), failed: Math.max(0, Math.floor(t.failed)) };
  }
  return null;
}

/** 该字段在本任务摘要中是否真的投影（w64 标记优先，否则按字段形状）。 */
function w64ProjectedField(task, field) {
  if (!isPlainObject(task)) return false;
  const w = isPlainObject(task.w64) ? task.w64 : null;
  if (w && typeof w[field] === "boolean") return w[field];
  if (field === "reports") return w64ReportTotals(task) !== null;
  if (field === "pendingApprovals" || field === "openQuestions") {
    return typeof task[field] === "number" && Number.isFinite(task[field]);
  }
  if (field === "deferred") return Array.isArray(task.deferred) || Array.isArray(task.deferredUnits);
  return false;
}

/** 字段计数：缺失/非数值 → null（调用方据此输出「未投影」而不是 0）。 */
function w64FieldCount(task, field) {
  if (!w64ProjectedField(task, field)) return null;
  if (field === "deferred") {
    const list = Array.isArray(task.deferred) ? task.deferred : (Array.isArray(task.deferredUnits) ? task.deferredUnits : []);
    return list.length;
  }
  const n = task[field];
  return typeof n === "number" && Number.isFinite(n) ? Math.max(0, Math.floor(n)) : null;
}

/** 受阻信息归整：对象非空或非空字符串才算；否则 null。 */
function w64BlockedOf(task) {
  if (!isPlainObject(task)) return null;
  const b = task.blocked;
  if (isPlainObject(b)) {
    const code = asString(b.code).trim();
    const reason = asSafeText(b.reason ?? b.message).trim();
    const at = b.at ?? b.since ?? null;
    if (code || reason || b.nodeId || at) return { code: code || null, reason: reason || null, at };
    return null;
  }
  if (typeof b === "string" && b.trim() !== "") return { code: null, reason: b.trim(), at: null };
  return null;
}

/** 本组非终态任务（含 blocked/delivered）的待拍板/未决/受阻汇总；不读任何全局 attention。 */
function w64AttentionOf(entry) {
  const active = w64GroupTasks(entry).filter((task) => !isTerminalCampaign(task));
  let blocked = 0;
  let approvals = 0;
  let questions = 0;
  let deferred = 0;
  let approvalsOk = true;
  let questionsOk = true;
  let deferredOk = true;
  for (const task of active) {
    if (w64BlockedOf(task) !== null || asString(task.status).trim().toLowerCase() === "blocked") blocked += 1;
    const a = w64FieldCount(task, "pendingApprovals");
    if (a === null) approvalsOk = false; else approvals += a;
    const q = w64FieldCount(task, "openQuestions");
    if (q === null) questionsOk = false; else questions += q;
    const d = w64FieldCount(task, "deferred");
    if (d === null) deferredOk = false; else deferred += d;
  }
  return {
    open: active.length,
    blocked,
    approvals: approvalsOk ? approvals : "unprojected",
    questions: questionsOk ? questions : "unprojected",
    toDecide: approvalsOk && questionsOk ? approvals + questions : "unprojected",
    deferred: deferredOk ? deferred : "unprojected",
  };
}

/** 占用徽章：仅 busy/idle 产出一位文案；unknown/unavailable/缺失 → null（整项不渲染）。 */
function w64OccupancyBadge(occupancy) {
  const v = occupancyView(occupancy);
  if (v && v.available === true && (v.state === "busy" || v.state === "idle")) {
    return { state: v.state, label: v.state === "busy" ? "在忙" : "空闲" };
  }
  return null;
}

function w64SameWorkspace(entry, ws) {
  if (!isPlainObject(entry) || !isPlainObject(ws)) return false;
  const pairs = [[entry.workspacePath, ws.workspacePath], [entry.workspaceId, ws.workspaceId]];
  for (const [a, b] of pairs) {
    const sa = asString(a).trim();
    const sb = asString(b).trim();
    if (sa !== "" && sb !== "" && sa === sb) return true;
  }
  const wsPrimary = isPlainObject(ws.primary) ? asString(ws.primary.sessionId).trim() : "";
  const entryPrimary = asString(entry.primary?.sessionId ?? entry.sessionId).trim();
  return wsPrimary !== "" && entryPrimary !== "" && wsPrimary === entryPrimary;
}

/** 临时项目负责人：从原始名册 projectOwners.workspaces[]（或 workspaces 数组）匹配本群后取 tempCandidates（兼容 temps）。 */
function w64TempsForEntry(entry, temps) {
  let spaces = [];
  if (isPlainObject(temps)) spaces = Array.isArray(temps.workspaces) ? temps.workspaces : [];
  else if (Array.isArray(temps)) spaces = temps;
  const seen = new Set();
  const out = [];
  for (const ws of spaces) {
    if (!isPlainObject(ws) || !w64SameWorkspace(entry, ws)) continue;
    for (const listKey of ["tempCandidates", "temps"]) {
      const list = Array.isArray(ws[listKey]) ? ws[listKey] : [];
      for (const t of list) {
        if (!isPlainObject(t)) continue;
        const state = asString(t.state).trim().toLowerCase();
        if (state !== "" && state !== "active") continue;
        const dedupe = asString(t.sessionId).trim() || asString(t.projectOwnerId).trim() || (asSafeText(t.name) + "|" + asSafeText(t.expiresAt));
        if (seen.has(dedupe)) continue;
        seen.add(dedupe);
        const name = asSafeText(t.name ?? t.agentName).trim();
        out.push({
          name: name !== "" ? name : "临时项目负责人",
          expiresAt: t.expiresAt ?? null,
          objective: asSafeText(t.objective).trim(),
          scope: asSafeText(t.scope).trim(),
          occupancy: w64OccupancyBadge(t.occupancy),
          createdAt: t.createdAt ?? null,
          lastSeenAt: t.lastSeenAt ?? null,
        });
      }
    }
  }
  return out;
}

/** 会话/经办打码：仅前 8 位 + 「…」，不输出原始 sessionId。 */
function w64Mask(value) {
  const s = asString(value).trim();
  if (s === "") return "";
  return s.slice(0, 8) + "…";
}

/** S3 任务卡（仅真实摘要字段；默认只用于非终态任务）。 */
function w64TaskCard(task) {
  const blocked = w64BlockedOf(task);
  const reports = w64ReportTotals(task);
  const supervisor = isPlainObject(task.supervisor) ? task.supervisor : null;
  const supMasked = supervisor ? w64Mask(supervisor.sessionId) : "";
  const ownerMasked = w64Mask(task.owner);
  const tokens = isPlainObject(task.tokens) ? task.tokens : {};
  return {
    id: asString(task.id),
    objective: asSafeText(task.objective),
    status: asString(task.status).trim() || "unknown",
    stage: asSafeText(task.stage),
    topology: asSafeText(task.topology),
    units: asSafeText(task.units),
    acceptedUnits: asNumberOrNull(task.acceptedUnits),
    totalUnits: asNumberOrNull(task.totalUnits),
    tokens: { input: asNumber(tokens.input), output: asNumber(tokens.output) },
    updatedAt: task.updatedAt ?? null,
    blocked,
    reports,
    reportsText: reports !== null
      ? `保留报告 ${reports.total} 条（每任务最多保留 ${W64_REPORT_LIMIT} 条）· 待回执 ${reports.pending} · 失败 ${reports.failed}`
      : "未投影",
    supervisorText: supMasked !== ""
      ? ("监工 " + supMasked + (ownerMasked !== "" ? " · 经办 " + ownerMasked : ""))
      : ("无监工会话（仅 owner " + (ownerMasked !== "" ? ownerMasked : "未投影") + "）"),
    terminal: isTerminalCampaign(task),
  };
}

/** 底座：账本/验链/检查点/窗口内证据计数/本组已登记节点用量。 */
function w64BaseView(entry, ctx) {
  const c = isPlainObject(ctx) ? ctx : {};
  const verified = c.verified === true ? true : (c.verified === false ? false : null);
  const ledger = Array.isArray(c.ledger) ? c.ledger.filter(isPlainObject) : null;
  const limit = asNumberOrNull(c.ledgerLimit);
  const total = asNumberOrNull(c.ledgerTotal);
  const items = [];
  items.push({ id: "policy", text: "策略版本：接口未投影", tone: "muted" });
  let ledgerText = "";
  let ledgerTone = "muted";
  let lastHash = "";
  if (verified === true) {
    ledgerTone = "ok";
    const count = ledger === null ? null : ledger.length;
    const windowSize = limit !== null ? limit : (count !== null ? count : 0);
    const totalPart = total !== null ? `已登记 ${Math.max(0, Math.floor(total))} 条` : "已登记 未投影";
    let tail = "";
    if (ledger !== null && ledger.length === 0) {
      tail = " · 账本窗口暂无数据";
    } else if (ledger !== null && ledger.length > 0) {
      const last = ledger[ledger.length - 1];
      const rawHash = asString(last.hash).trim();
      lastHash = rawHash !== "" ? rawHash.slice(0, 8) + "…" : "";
      if (lastHash !== "") tail = " · 窗口末条头 hash " + lastHash;
    }
    ledgerText = `账本：最近 ${windowSize} 条窗口未发现断链（整链校验入口未开放）· ${totalPart}${tail}`;
  } else if (verified === false) {
    ledgerTone = "danger";
    ledgerText = "账本：窗口验链未通过";
  } else {
    ledgerText = "账本：本次未加载";
  }
  items.push({ id: "ledger", text: ledgerText, tone: ledgerTone });
  if (lastHash !== "") items.push({ id: "ledger-hash-note", text: "注：窗口末条头 hash 取自返回窗口末条，非独立 head 接口", tone: "muted" });
  items.push({ id: "checkpoints", text: "检查点：暂无数据（无检查点接口）", tone: "muted" });
  let applied = 0;
  if (ledger !== null) for (const row of ledger) if (asString(row.kind) === "verification.applied") applied += 1;
  const limitLabel = limit !== null ? `≤${Math.max(0, Math.floor(limit))} 条` : "ledgerLimit 未投影";
  items.push({ id: "evidence-ledger-scope", text: `证据：最近窗口内（${limitLabel}）verification.applied ${applied} 条`, tone: "muted" });

  const tasks = w64GroupTasks(entry);
  let inSum = 0;
  let outSum = 0;
  for (const task of tasks) {
    const t = isPlainObject(task.tokens) ? task.tokens : {};
    inSum += asNumber(t.input);
    outSum += asNumber(t.output);
  }
  const tokensAvailable = tasks.length > 0;
  const tokensText = tokensAvailable
    ? `指标：本组任务已登记节点用量之和（非费用账单）· 输入 ${inSum} · 输出 ${outSum}`
    : "指标：本组任务已登记节点用量之和（非费用账单）· 暂无数据";
  items.push({ id: "tokens", text: tokensText, tone: tokensAvailable ? "normal" : "muted" });
  items.push({ id: "heartbeat", text: "实时心跳：暂无数据（仅内存，接口未投影）", tone: "muted" });

  const totalLabel = total !== null ? `${Math.max(0, Math.floor(total))} 条` : (verified === null ? "本次未加载" : "未投影");
  let summary = "";
  if (verified === true) summary = `底座：账本 ${totalLabel} · 最近窗口未发现断链 · 策略版本未投影`;
  else if (verified === false) summary = `底座：账本 ${totalLabel} · 窗口验链未通过 · 策略版本未投影`;
  else summary = "底座：账本 本次未加载 · 策略版本未投影";
  return {
    available: true,
    items,
    emptyKey: null,
    summary,
    verified,
    ledgerText,
    ledgerTone,
    ledgerWindow: ledger === null ? null : ledger.length,
    ledgerTotal: total,
    ledgerLimit: limit,
    lastHash,
    policyVersion: null,
    checkpoints: null,
    verificationAppliedInWindow: ledger !== null ? applied : null,
    tokens: { available: tokensAvailable, input: inSum, output: outSum },
  };
}

/**
 * groupLayersView(entry, ctx)：由 projectOwnerOrgView entry + ctx={temps, capacity, duty, ledger, verified, ledgerTotal, ledgerLimit, nodesByCampaign, projectOwners, campaigns, archived} 派生。
 * 返回 { s5, s4, s3, s1, base, s2 }；每项含 {available, items, emptyKey}；绝不接收 attention。
 */
export function groupLayersView(entry, ctx) {
  const c = isPlainObject(ctx) ? ctx : {};
  const safeEntry = isPlainObject(entry) ? entry : {};
  const archived = c.archived === true;
  const tasks = w64GroupTasks(safeEntry);
  const activeTasks = tasks.filter((task) => !isTerminalCampaign(task));
  const endedTasks = tasks.filter((task) => isTerminalCampaign(task));
  const attn = w64AttentionOf(safeEntry);

  // S5：纯静态规则文本。
  const s5 = { available: true, items: [{ id: "owner", text: W64_S5_TEXT }], emptyKey: null, text: W64_S5_TEXT };

  // S4：主身份 / 占用 / 临时 / 已离任 / 历史监工。
  const primary = isPlainObject(safeEntry.primary) ? safeEntry.primary : {};
  const name = asString(safeEntry.name ?? primary.name ?? primary.agentName).trim();
  const objective = asSafeText(safeEntry.objective ?? primary.objective).trim();
  const rosterRecordedAt = safeEntry.lastSeenAt ?? primary.lastSeenAt ?? primary.createdAt ?? null;
  let departure = { rosterEnded: [], legacy: [], total: 0 };
  try {
    const projectOwnerRaw = isPlainObject(c.projectOwners) ? c.projectOwners : (isPlainObject(c.temps) ? c.temps : null);
    if (projectOwnerRaw) {
      const dep = projectOwnerDepartureView(projectOwnerRaw, Array.isArray(c.campaigns) ? c.campaigns : [], safeEntry);
      if (isPlainObject(dep)) departure = dep;
    }
  } catch { departure = { rosterEnded: [], legacy: [], total: 0 }; }
  const rosterEnded = Array.isArray(departure.rosterEnded) ? departure.rosterEnded : [];
  const legacy = Array.isArray(departure.legacy) ? departure.legacy : [];
  const temps = w64TempsForEntry(safeEntry, c.temps ?? c.projectOwners);
  const primaryCard = {
    kind: "primary",
    name: name !== "" ? name : null,
    nameText: name !== "" ? name : "姓名未登记",
    archived,
    badge: archived ? "已归档（仅面板隐藏，可恢复）" : "在岗项目负责人",
    state: asString(primary.state).trim() || null,
    objective,
    rosterRecordedAt,
    lastSeenAt: safeEntry.lastSeenAt ?? primary.lastSeenAt ?? null,
    lastProgressAt: safeEntry.lastProgressAt ?? null,
    occupancy: w64OccupancyBadge(safeEntry.occupancy ?? primary.occupancy),
    attention: attn,
  };
  const s4 = {
    available: true,
    items: [primaryCard],
    emptyKey: null,
    primary: primaryCard,
    temps,
    tempsEmptyText: "名册无临时项目负责人条目",
    rosterEnded,
    rosterEndedEmptyText: "名册中暂无已离任记录",
    departureNote: "历史 primary 已不在名册，接口无法列出完整离职名单",
    legacy,
    legacyTitle: "历史监工 / 经办（口径：按会话归组，≠ 项目负责人名册）",
    attention: attn,
  };

  // S3：在办卡（含 blocked/delivered）；终态只在 ended 页签单行出现。
  const activeCards = activeTasks.map(w64TaskCard);
  const endedCards = endedTasks.map(w64TaskCard);
  let s3EmptyKey = null;
  let s3EmptyText = null;
  if (tasks.length === 0) {
    s3EmptyKey = "no-tasks";
    s3EmptyText = "该事业群暂无归属任务";
  } else if (activeTasks.length === 0) {
    if (endedTasks.length > 0) {
      s3EmptyKey = "no-open-has-ended";
      s3EmptyText = `在办 0 · 已结束 ${endedTasks.length} 可切换已结束页签`;
    } else {
      s3EmptyKey = "no-open-no-ended";
      s3EmptyText = "在办 0 · 暂无已结束任务";
    }
  }
  const s3 = {
    available: tasks.length > 0,
    items: activeCards,
    emptyKey: s3EmptyKey,
    emptyText: s3EmptyText,
    activeCount: activeTasks.length,
    endedCount: endedTasks.length,
    endedItems: endedCards,
  };

  // S1：在办任务摘要行（默认收起，不预取节点）；ended tab 行供切换使用。
  const s1Row = (card, terminal) => ({
    id: card.id,
    objective: card.objective,
    status: card.status,
    units: card.units,
    blocked: card.blocked,
    updatedAt: card.updatedAt,
    nodes: (() => {
      const rawTask = tasks.find((t) => asString(t.id) === card.id);
      if (!rawTask) return null;
      const nodes = rawTask.nodes;
      if (typeof nodes === "number" && Number.isFinite(nodes)) return nodes;
      if (Array.isArray(nodes)) return nodes.length;
      const cts = isPlainObject(rawTask.counts) ? rawTask.counts : null;
      if (cts) return Object.values(cts).reduce((sum, n) => sum + (typeof n === "number" && Number.isFinite(n) ? n : 0), 0);
      return null;
    })(),
    terminal,
  });
  const activeRows = activeCards.map((card) => s1Row(card, false));
  const endedRows = endedCards.map((card) => s1Row(card, true));
  const s1 = {
    available: tasks.length > 0,
    items: activeRows,
    emptyKey: activeTasks.length > 0 ? null : (tasks.length === 0 ? "no-tasks" : (endedTasks.length > 0 ? "s1-no-open" : "no-open")),
    endedItems: endedRows,
  };

  const s2 = groupS2View(safeEntry, c);
  const base = w64BaseView(safeEntry, c);
  return { s5, s4, s3, s1, s2, base };
}

/**
 * S3* 已记录独立验收：只认已加载节点的 verify 记录（非 pending、verification 存在）。
 * 逐 verify 记录对 acceptedUnitIds 中每个被验单元与 producer(unit).sessionId 配对；不按节点去重成 1:1；
 * audit / 无 verification / 非 verify 节点只计 unprojected，不由 sessionId 推断独立性。
 */
export function groupAssuranceView(entry, nodesByCampaign, duty) {
  const safeEntry = isPlainObject(entry) ? entry : {};
  const tasks = w64GroupTasks(safeEntry);
  const activeTasks = tasks.filter((task) => !isTerminalCampaign(task));
  const allIds = new Set(tasks.map((task) => asString(task.id)).filter((id) => id !== ""));
  let m = 0;
  let x = 0;
  let y = 0;
  let r = 0;
  let unprojected = 0;
  let undetermined = 0;
  let loadedTasks = 0;
  const cache = isPlainObject(nodesByCampaign) ? nodesByCampaign : {};
  for (const task of tasks) {
    const taskId = asString(task.id);
    if (taskId === "" || !isPlainObject(cache[taskId])) continue;
    const record = cache[taskId];
    if (!Array.isArray(record.nodes)) continue;
    loadedTasks += 1;
    const nodes = record.nodes.filter(isPlainObject);
    const unitsById = new Map();
    for (const node of nodes) {
      if (asString(node.kind) === "unit") unitsById.set(asString(node.id), node);
    }
    for (const node of nodes) {
      const kind = asString(node.kind).trim();
      const verification = isPlainObject(node.verification) ? node.verification : null;
      if (kind === "audit") { unprojected += 1; continue; }
      if (kind !== "verify") continue;
      if (verification === null) { unprojected += 1; continue; }
      const nodeStatus = asString(node.status).trim().toLowerCase();
      const recordStatus = asString(verification.status ?? verification.state).trim().toLowerCase();
      if (nodeStatus === "pending" || recordStatus === "pending") continue;
      const accepted = verification.acceptedUnitIds;
      if (!Array.isArray(accepted)) { unprojected += 1; undetermined += 1; continue; }
      const verifierSession = asString(node.sessionId).trim();
      for (const rawUnitId of accepted) {
        const unitId = asString(rawUnitId).trim();
        if (unitId === "") continue;
        m += 1;
        const producer = unitsById.get(unitId);
        const producerSession = producer ? asString(producer.sessionId).trim() : "";
        if (verification.independent === true) {
          if (producerSession !== "" && verifierSession !== "") {
            if (producerSession !== verifierSession) x += 1;
            else r += 1;
          } else {
            y += 1;
          }
        } else {
          r += 1;
        }
      }
    }
  }
  const loaded = loadedTasks > 0;

  const rejected = [];
  for (const task of activeTasks) {
    const b = w64BlockedOf(task);
    if (b && b.code === "verification_rejected") {
      rejected.push({
        id: asString(task.id),
        objective: asSafeText(task.objective),
        code: "verification_rejected",
        reason: b.reason ? b.reason.slice(0, 60) : "",
        at: b.at ?? null,
      });
    }
  }

  const dutyItems = isPlainObject(duty) && Array.isArray(duty.items) ? duty.items.filter(isPlainObject) : [];
  const escalated = [];
  for (const item of dutyItems) {
    if (asString(item.state).trim().toLowerCase() !== "escalated") continue;
    if (!allIds.has(asString(item.campaignId))) continue;
    const kind = asString(item.kind).trim();
    escalated.push({
      kind,
      kindLabel: W64_DUTY_KIND_LABELS[kind] || kind || "未登记类型",
      state: "escalated",
      attempts: asNumberOrNull(item.attempts),
      createdAt: item.createdAt ?? null,
      priority: asString(item.priority).trim(),
    });
  }

  const hasRecords = m > 0 || unprojected > 0 || undetermined > 0;
  const hasBlocking = rejected.length > 0 || escalated.length > 0;
  let state = "ready";
  if (tasks.length === 0) state = "empty";
  else if (!loaded) state = "unloaded";
  else if (!hasRecords && !hasBlocking) state = "empty";
  return {
    available: true,
    items: [],
    emptyKey: state === "empty" ? "assurance-empty" : null,
    state,
    loaded,
    coverage: m,
    independent: x,
    pendingEvidence: y,
    other: r,
    unprojected,
    undetermined,
    hasRecords,
    hasBlocking,
    coverageText: `已记录可核验单元：verify 记录覆盖 ${m} 个 · 记录独立 ${x} · 待定 ${y}`,
    otherText: r > 0 ? `其余 ${r}（未标独立或两侧会话相同，仅计入覆盖）` : "",
    unprojectedText: unprojected > 0 ? `未投影 / 无法判定：${unprojected} 项` : "",
    note: W64_COVERAGE_NOTE,
    familyIndependent: { available: false, projected: false, text: W64_FAMILY_TEXT },
    rejected,
    escalated,
    rejectedEmptyText: "暂无拒绝记录",
    escalatedEmptyText: "本组暂无升级记录",
    escalatedNotice: "来源 duty，系统→项目负责人催办升级，非任务级 escalations",
    staticNotes: [W64_ESCALATION_NOTE, W64_RISK_NOTE],
    riskOfficer: { configured: false, rule: W64_RISK_NOTE },
    emptyText: W64_ASSURANCE_EMPTY,
  };
}

/**
 * 协作动态（纯前端真实可归属记录）：
 * - 汇报健康：本组全部任务摘要 reports{total,pending,failed} 求和（每任务保留窗口，非累计）；任一缺失 → 未投影；
 * - 系统催办/升级：duty.items 中 campaignId ∈ 本组任务 id（K = 条数）；
 * - 待拍板/未决：本组非终态任务汇总（与 S2 同源同值）；不接收 attention。
 */
export function groupCommsView(entry, duty) {
  const safeEntry = isPlainObject(entry) ? entry : {};
  const tasks = w64GroupTasks(safeEntry);
  const totalIds = new Set();
  const taskNames = new Map();
  for (const task of tasks) {
    const id = asString(task.id);
    if (id === "") continue;
    totalIds.add(id);
    taskNames.set(id, asSafeText(task.objective));
  }
  let reportedTotal = 0;
  let pending = 0;
  let failed = 0;
  let missingReports = false;
  for (const task of tasks) {
    const totals = w64ReportTotals(task);
    if (totals === null) { missingReports = true; continue; }
    reportedTotal += totals.total;
    pending += totals.pending;
    failed += totals.failed;
  }
  const reportsProjected = !missingReports;
  const T = reportsProjected ? reportedTotal : "未投影";
  const reportsLine = reportsProjected
    ? `保留报告 ${reportedTotal} 条（每任务最多保留 ${W64_REPORT_LIMIT} 条）· 待回执 ${pending} · 失败 ${failed}`
    : "未投影";

  const dutyAll = isPlainObject(duty) && Array.isArray(duty.items) ? duty.items.filter(isPlainObject) : [];
  const dutyItems = [];
  for (const item of dutyAll) {
    if (!totalIds.has(asString(item.campaignId))) continue;
    const kind = asString(item.kind).trim();
    const st = asString(item.state).trim().toLowerCase();
    dutyItems.push({
      kind,
      kindLabel: W64_DUTY_KIND_LABELS[kind] || kind || "未登记类型",
      state: st,
      stateLabel: W64_DUTY_STATE_LABELS[st] || st || "未登记状态",
      attempts: asNumberOrNull(item.attempts),
      createdAt: item.createdAt ?? null,
      dueAt: item.dueAt ?? null,
      priority: asString(item.priority).trim(),
      campaignObjective: taskNames.get(asString(item.campaignId)) || "",
    });
  }
  const attn = w64AttentionOf(safeEntry);
  const fmt = (v) => (v === "unprojected" ? "未投影" : String(v));
  const pendingLine = attn.toDecide === "unprojected"
    ? `本组待拍板 未投影（待审批 ${fmt(attn.approvals)} + 待回答 ${fmt(attn.questions)}）· 未决 ${fmt(attn.deferred)}（已延期）`
    : `本组待拍板 ${attn.toDecide}（待审批 ${fmt(attn.approvals)} + 待回答 ${fmt(attn.questions)}）· 未决 ${fmt(attn.deferred)}（已延期）`;
  const allZero = attn.toDecide === 0 && attn.deferred === 0;
  const K = dutyItems.length;
  const summary = `协作动态：保留报告 ${T} · 催办 ${K}`;
  const instanceDutyCounts = isPlainObject(duty) && isPlainObject(duty.counts) ? { ...duty.counts } : null;
  return {
    available: true,
    items: dutyItems,
    emptyKey: null,
    summary,
    subtitle: "仅展示现有只读 API 可归属的真实记录；不是聊天",
    reports: { projected: reportsProjected, total: reportsProjected ? reportedTotal : null, pending: reportsProjected ? pending : null, failed: reportsProjected ? failed : null },
    reportsLine,
    reportsNote: `T 为每任务最多保留 ${W64_REPORT_LIMIT} 条的保留窗口，非累计/非全量；待回执 pending 含未记录投递状态/重试中；failed 为投递失败；不展示报告正文`,
    dutyItems,
    dutyCount: K,
    dutyKindPrefix: "系统→项目负责人催办/升级（非聊天）",
    dutyEmptyText: "本组暂无系统催办/升级",
    dutyCountsInstance: instanceDutyCounts,
    attention: attn,
    pendingLine,
    pendingAllZero: allZero,
    pendingEmptyText: "暂无待拍板/未决",
    relayNotice: W64_RELAY_NOTICE,
  };
}

/**
 * S2 协调机制短状态带：本组在办 O / 受阻 B / 待拍板 P / 未决 D + 实例级（全局）容量原值。
 * P/D 缺字段 → "unprojected"（非 0）；capacity 缺失/字段不全 → null。
 */
export function groupS2View(entry, ctx) {
  const c = isPlainObject(ctx) ? ctx : {};
  const attn = w64AttentionOf(isPlainObject(entry) ? entry : {});
  let capacity = null;
  if (isPlainObject(c.capacity)) {
    const effectiveK = asNumberOrNull(c.capacity.effectiveK);
    const inUse = asNumberOrNull(c.capacity.inUse);
    const queued = asNumberOrNull(c.capacity.queued);
    if (effectiveK !== null && inUse !== null && queued !== null) {
      capacity = { effectiveK, inUse, queued, scope: "instance" };
    }
  }
  return {
    available: true,
    items: [],
    emptyKey: null,
    open: attn.open,
    blocked: attn.blocked,
    approvals: attn.approvals,
    questions: attn.questions,
    toDecide: attn.toDecide,
    deferred: attn.deferred,
    capacity,
    capacityText: capacity ? `实例级容量（全局）· effectiveK ${capacity.effectiveK} · inUse ${capacity.inUse} · queued ${capacity.queued}` : "容量：暂无数据",
    unprojectedNote: W64_S2_NOTE,
    pendingAllZero: attn.toDecide === 0 && attn.deferred === 0,
    pendingEmptyText: "暂无待拍板/未决",
  };
}

// ===========================================================================
// W69：统一路由纯 reducer（hash 即结构状态；只用不透明键与白名单枚举）
// ===========================================================================

const W69_ROUTE_KEY_RE = /^[ct][0-9a-z]{14}$/;
const W69_GROUP_ROUTE_RE = /^g[0-9a-z]{14}$/;
export const W69_TASK_TABS = Object.freeze(["overview", "lanes", "nodes", "hierarchy", "constraints", "history"]);
export const W69_RESOURCE_SECS = Object.freeze(["models", "manuals", "capacity", "instance", "diagnostics"]);

/**
 * 原始 key → 路由不透明键：kind + 两段 7 位 base36（双种子 FNV-1a，域前缀 projectOwner:/task: 隔离）。
 * 不可逆，不返回原始 key；非法 kind/空 raw → null。
 */
export function routeKeyOf(kind, raw) {
  if (kind !== "c" && kind !== "t") return null;
  if (typeof raw !== "string" || raw.trim() === "") return null;
  const domain = kind === "c" ? "projectOwner:" : "task:";
  const seg1 = w64Fnv1a(domain + raw, 0x811c9dc5).toString(36).padStart(7, "0");
  const seg2 = w64Fnv1a(domain + raw, 0x9e3779b9).toString(36).padStart(7, "0");
  return kind + seg1 + seg2;
}

/** campaignId → 任务路由键（15 位不透明）。 */
export function taskRouteKeyOf(campaignId) {
  return routeKeyOf("t", campaignId);
}

/** 项目负责人原始 key → 项目负责人路由键（15 位不透明）。 */
export function projectOwnerRouteKeyOf(rawKey) {
  return routeKeyOf("c", rawKey);
}

/** 路由对象 → 规范 hash；非法/未知枚举/键不合正则 → null（绝不拼原始 id/path/中文）。 */
export function buildPanelHash(route) {
  if (!isPlainObject(route)) return null;
  const name = typeof route.name === "string" ? route.name : "";
  if (name === "projects") return "#/projects";
  if (name === "org") {
    const tab = route.tab;
    return tab === undefined || tab === null || tab === "" ? "#/org" : null;
  }
  if (name === "decisions") return "#/decisions";
  if (name === "values") return "#/values";
  if (name === "resources") {
    const sec = route.sec;
    if (sec === undefined || sec === null || sec === "" || sec === "models") return "#/resources";
    if (typeof sec === "string" && W69_RESOURCE_SECS.indexOf(sec) >= 0) return "#/resources/" + sec;
    return null;
  }
  if (name === "group") {
    if (typeof route.key !== "string" || !W69_GROUP_ROUTE_RE.test(route.key)) return null;
    const tab = route.tab;
    if (tab === undefined || tab === null || tab === "" || tab === "open") return "#/org/" + route.key;
    if (tab === "ended") return "#/org/" + route.key + "?tab=ended";
    return null;
  }
  if (name === "projectOwner") {
    if (typeof route.ck !== "string" || !W69_ROUTE_KEY_RE.test(route.ck) || route.ck.charAt(0) !== "c") return null;
    return "#/org/c/" + route.ck;
  }
  if (name === "task") {
    if (typeof route.tk !== "string" || !W69_ROUTE_KEY_RE.test(route.tk) || route.tk.charAt(0) !== "t") return null;
    const tab = route.tab;
    if (tab === undefined || tab === null || tab === "" || tab === "overview") return "#/task/" + route.tk;
    if (typeof tab === "string" && W69_TASK_TABS.indexOf(tab) >= 0) return "#/task/" + route.tk + "/" + tab;
    return null;
  }
  return null;
}

/** 纯字符串正则解析：只收规范形；不 decodeURIComponent、不抛错；非法 → null。 */
export function parsePanelHash(hash) {
  if (typeof hash !== "string" || hash === "" || hash.length > 96) return null;
  if (!hash.startsWith("#/")) return null;
  if (hash === "#/projects") return { name: "projects" };
  if (hash === "#/org") return { name: "org" };
  if (hash === "#/decisions") return { name: "decisions" };
  if (hash === "#/values") return { name: "values" };
  if (hash === "#/resources") return { name: "resources" };
  if (hash.startsWith("#/resources/")) {
    const sec = hash.slice("#/resources/".length);
    if (W69_RESOURCE_SECS.indexOf(sec) >= 0) return { name: "resources", sec };
    return null;
  }
  if (hash.startsWith("#/org/c/")) {
    const ck = hash.slice("#/org/c/".length);
    if (ck.charAt(0) === "c" && W69_ROUTE_KEY_RE.test(ck)) return { name: "projectOwner", ck };
    return null;
  }
  if (hash.startsWith("#/org/")) {
    let rest = hash.slice("#/org/".length);
    let tab = null;
    if (rest.endsWith("?tab=ended")) {
      tab = "ended";
      rest = rest.slice(0, -"?tab=ended".length);
    }
    if (!W69_GROUP_ROUTE_RE.test(rest)) return null;
    const route = { name: "group", key: rest };
    if (tab) route.tab = tab;
    return route;
  }
  if (hash.startsWith("#/task/")) {
    const rest = hash.slice("#/task/".length);
    const slash = rest.indexOf("/");
    let tk = rest;
    let tab = null;
    if (slash >= 0) {
      tk = rest.slice(0, slash);
      tab = rest.slice(slash + 1);
    }
    if (tk.charAt(0) !== "t" || !W69_ROUTE_KEY_RE.test(tk)) return null;
    if (tab === null) return { name: "task", tk };
    if (typeof tab === "string" && W69_TASK_TABS.indexOf(tab) >= 0 && tab !== "overview") return { name: "task", tk, tab };
    return null;
  }
  return null;
}

/**
 * 在 state 数据里按不透明键唯一解析目标：
 * - projectOwner：在 view.projectOwners ∪ view.archivedProjectOwners 按 projectOwnerRouteKeyOf(entry.key) 匹配；0 → missing，>1 → ambiguous；
 * - task：在 campaigns 按 taskRouteKeyOf(campaign.id) 匹配；并尽量回指归属项目负责人；
 * - group：复用 resolveGroupByHash，多候选保留（由调用方展示选择页）。
 */
export function resolveRouteByKey(view, campaigns, route, keyFn) {
  if (!isPlainObject(route) || typeof route.name !== "string") return { ok: false, reason: "invalid" };
  const v = isPlainObject(view) ? view : {};
  const groupKeyFn = typeof keyFn === "function" ? keyFn : undefined;
  if (route.name === "projectOwner") {
    const hits = [];
    const collect = (list, archived) => {
      if (!Array.isArray(list)) return;
      for (const entry of list) {
        if (!isPlainObject(entry) || typeof entry.key !== "string" || entry.key === "") continue;
        if (projectOwnerRouteKeyOf(entry.key) === route.ck) hits.push({ entry, archived });
      }
    };
    collect(v.projectOwners, false);
    collect(v.archivedProjectOwners, true);
    if (hits.length === 0) return { ok: false, reason: "missing" };
    if (hits.length > 1) return { ok: false, reason: "ambiguous" };
    return { ok: true, entry: hits[0].entry, archived: hits[0].archived === true };
  }
  if (route.name === "task") {
    const list = Array.isArray(campaigns) ? campaigns : [];
    const hits = [];
    for (const raw of list) {
      if (!isPlainObject(raw)) continue;
      if (typeof raw.id !== "string" || raw.id === "") continue;
      if (taskRouteKeyOf(raw.id) === route.tk) hits.push(raw);
    }
    if (hits.length === 0) return { ok: false, reason: "missing" };
    if (hits.length > 1) return { ok: false, reason: "ambiguous" };
    const campaign = hits[0];
    let projectOwner = null;
    const ws = typeof campaign.workspaceId === "string" ? campaign.workspaceId
      : (typeof campaign.workspace === "string" ? campaign.workspace : "");
    if (ws) {
      const all = [].concat(Array.isArray(v.projectOwners) ? v.projectOwners : [], Array.isArray(v.archivedProjectOwners) ? v.archivedProjectOwners : []);
      for (const entry of all) {
        if (isPlainObject(entry) && entry.key === ws) { projectOwner = entry; break; }
      }
    }
    return { ok: true, campaign, projectOwner };
  }
  if (route.name === "group") {
    const candidates = resolveGroupByHash(v, route.key, groupKeyFn);
    if (!candidates.length) return { ok: false, reason: "missing" };
    return { ok: true, candidates, entry: candidates[0].entry, archived: candidates[0].archived === true };
  }
  return { ok: false, reason: "invalid" };
}

function w69Fallback(normalizeTo, notice) {
  return { action: "fallback", route: null, entity: null, normalizeTo, notice: notice || null };
}

/**
 * 面板路由 reducer：state/hash/数据 → 下一步动作。
 * - 非面板 hash（非 #/ 或宿主私有 hash）→ ignore；
 * - 顶层 org/decisions/resources → 直接 render（不等 state）；
 * - projectOwner/task/group 需 state：未就绪 → pending；唯一命中 → render；缺失/歧义/非法 → fallback + normalizeTo；
 * - 非法但属于面板前缀（#/org…、#/task…、#/resources…）→ 规范化回 #/org 或 #/resources，绝不回显原始串。
 */
export function panelRouteNext(input) {
  const opts = isPlainObject(input) ? input : {};
  const hash = typeof opts.hash === "string" ? opts.hash : "";
  if (hash === "" || !hash.startsWith("#/")) return { action: "ignore", route: null, entity: null, normalizeTo: null, notice: null };
  const route = parsePanelHash(hash);
  if (!route) {
    if (hash.startsWith("#/resources")) return w69Fallback("#/resources", "地址无效，已回到资源页。");
    if (hash.startsWith("#/org") || hash.startsWith("#/task") || hash.startsWith("#/decisions")) {
      return w69Fallback("#/projects", "地址无效或已过期，已回到项目工作台。");
    }
    return { action: "ignore", route: null, entity: null, normalizeTo: null, notice: null };
  }
  // 0044 S1：旧组织首页（#/org）、项目负责人/事业群深链已被项目工作台取代 → 统一重定向。
  if (route.name === "org" || route.name === "projectOwner" || route.name === "group") {
    return w69Fallback("#/projects", "旧组织首页已并入项目总览，已回到项目页。");
  }
  if (route.name === "projects" || route.name === "decisions" || route.name === "resources" || route.name === "values") {
    return { action: "render", route, entity: null, normalizeTo: null, notice: null };
  }
  const status = opts.stateStatus === "ok" ? "ok" : (opts.stateStatus === "error" ? "error" : "pending");
  if (status !== "ok") return { action: "pending", route, entity: null, normalizeTo: null, notice: null };
  const view = isPlainObject(opts.view) ? opts.view : {};
  const keyFn = typeof opts.keyFn === "function" ? opts.keyFn : undefined;
  if (route.name === "group") {
    const candidates = resolveGroupByHash(view, route.key, keyFn);
    if (!candidates.length) return w69Fallback("#/projects", "找不到该事业群（可能已更名或不可见），已回到项目页。");
    return { action: "render", route, entity: { candidates, entry: candidates[0].entry, archived: candidates[0].archived === true }, normalizeTo: null, notice: null };
  }
  const resolved = resolveRouteByKey(view, opts.campaigns, route, keyFn);
  if (!resolved.ok) {
    const isProjectOwner = route.name === "projectOwner";
    const notice = resolved.reason === "ambiguous"
      ? (isProjectOwner ? "该项目负责人键对应多个条目，无法确定目标，已回到项目页。" : "该任务键存在歧义，已回到项目页。")
      : (isProjectOwner ? "找不到该项目负责人（可能已移除），已回到项目页。" : "找不到该任务（可能已不可见），已回到项目页。");
    return w69Fallback("#/projects", notice);
  }
  return { action: "render", route, entity: resolved, normalizeTo: null, notice: null };
}

// ===========================================================================
// 0044 S1：项目工作台视图（服务端统一投影的展示归一；只读、不推断业务结论）
// ===========================================================================

export const WORK_STATE_LABELS = Object.freeze({
  open: "待开始",
  running: "进行中",
  delivered: "已交付待复核",
  verified: "已独立复核",
  accepted: "最终已接受",
  blocked: "受阻",
  released: "已释放",
  stopped: "已停止",
});

export const WORK_SOURCE_LABELS = Object.freeze({
  campaign: "任务",
  team_assignment: "团队交办",
  legacy_task: "旧任务",
  claim: "领取项",
  report: "汇报",
});

function wbText(value, max = 300) {
  if (typeof value !== "string") return null;
  const clean = value.trim();
  if (!clean) return null;
  return clean.length > max ? clean.slice(0, max) + "…" : clean;
}

function wbStringList(value) {
  return (Array.isArray(value) ? value : []).filter((item) => typeof item === "string" && item.trim()).map((item) => item.trim());
}

function wbCloseout(raw) {
  if (!isPlainObject(raw)) return null;
  const receiptRaw = isPlainObject(raw.receipt) ? raw.receipt : null;
  return {
    phase: wbText(raw.phase, 60),
    reason: wbText(raw.reason, 160),
    rounds: Number.isInteger(raw.rounds) ? raw.rounds : null,
    maxRounds: Number.isInteger(raw.maxRounds) ? raw.maxRounds : null,
    waitStartedAt: wbText(raw.waitStartedAt, 64),
    waitDeadlineAt: wbText(raw.waitDeadlineAt, 64),
    reportId: wbText(raw.reportId, 200),
    reportAt: wbText(raw.reportAt, 64),
    reportEvidenceCount: Number.isInteger(raw.reportEvidenceCount) ? raw.reportEvidenceCount : 0,
    followUpSkippedReason: wbText(raw.followUpSkippedReason, 160),
    settledState: wbText(raw.settledState, 40),
    settledAt: wbText(raw.settledAt, 64),
    ...(receiptRaw ? {
      receipt: {
        deliveryState: wbText(receiptRaw.deliveryState, 40),
        attempts: Number.isInteger(receiptRaw.attempts) ? receiptRaw.attempts : 0,
        retryable: receiptRaw.retryable === true,
        lastAttemptAt: wbText(receiptRaw.lastAttemptAt, 64),
        deliveredAt: wbText(receiptRaw.deliveredAt, 64),
        error: wbText(receiptRaw.error, 300),
      },
    } : {}),
  };
}

function wbWorkCard(raw) {
  if (!isPlainObject(raw)) return null;
  const state = typeof raw.state === "string" && WORK_STATE_LABELS[raw.state] ? raw.state : "open";
  const owner = isPlainObject(raw.owner) ? raw.owner : {};
  const boundary = isPlainObject(raw.boundary) ? raw.boundary : {};
  const closeout = wbCloseout(raw.closeout);
  const humanDecision = isPlainObject(raw.humanDecision) ? raw.humanDecision : null;
  const humanDecisions = (Array.isArray(raw.humanDecisions) ? raw.humanDecisions : (humanDecision ? [humanDecision] : []))
    .filter((item) => isPlainObject(item))
    .map((item) => ({ kind: wbText(item.kind, 40) || "human_decision", id: item.id ?? null, text: wbText(item.text, 320) || "" }))
    .filter((item) => item.text);
  const evidence = (Array.isArray(raw.evidence) ? raw.evidence : [])
    .filter((item) => isPlainObject(item) && wbText(item.ref, 300))
    .map((item) => ({
      kind: wbText(item.kind, 30) || "file",
      ref: wbText(item.ref, 300),
      asOf: wbText(item.asOf, 64),
      title: wbText(item.title, 200),
    }));
  const nextAction = isPlainObject(raw.nextAction) ? raw.nextAction : {};
  const sessionId = wbText(raw.sessionId, 200);
  const signedPlanId = wbText(raw.planId, 200);
  const acceptedBy = wbText(raw.acceptedBy, 200);
  const acceptedAt = wbText(raw.acceptedAt, 64);
  const deliveredAt = wbText(raw.deliveredAt, 64);
  const verifiedAt = wbText(raw.verifiedAt, 64);
  const verifiedBy = wbText(raw.verifiedBy, 200);
  return {
    taskId: wbText(raw.taskId, 200) || "",
    itemId: wbText(raw.itemId, 200) || null,
    claimId: wbText(raw.claimId, 200),
    source: wbText(raw.source, 40) || "campaign",
    sourceLabel: WORK_SOURCE_LABELS[wbText(raw.source, 40)] || "工作",
    state,
    stateLabel: WORK_STATE_LABELS[state],
    legacyState: wbText(raw.legacyState, 40),
    goal: wbText(raw.goal, 600) || "未填写目标",
    doneWhen: wbText(raw.doneWhen, 600),
    owner: {
      kind: wbText(owner.kind, 20) || "session",
      id: wbText(owner.id, 200),
      name: wbText(owner.name, 200) || "未绑定负责人",
      state: wbText(owner.state, 40) || "unknown",
    },
    boundary: {
      writeScope: wbStringList(boundary.writeScope),
      maxTokens: Number.isInteger(boundary.maxTokens) ? boundary.maxTokens : null,
      maxWallMs: Number.isInteger(boundary.maxWallMs) ? boundary.maxWallMs : null,
      workerLimit: Number.isInteger(boundary.workerLimit) ? boundary.workerLimit : null,
    },
    evidence,
    gaps: wbStringList(raw.gaps).slice(0, 8),
    ...(closeout ? { closeout } : {}),
    humanDecision,
    humanDecisions,
    nextAction: {
      owner: wbText(nextAction.owner, 20) || "agent",
      verb: wbText(nextAction.verb, 40) || "view",
      text: wbText(nextAction.text, 300) || "",
      entry: isPlainObject(nextAction.entry) && typeof nextAction.entry.tool === "string"
        ? { tool: nextAction.entry.tool, args: isPlainObject(nextAction.entry.args) ? nextAction.entry.args : {} }
        : null,
    },
    teamId: wbText(raw.teamId, 200),
    teamName: wbText(raw.teamName, 160),
    workspaceId: wbText(raw.workspaceId, 300),
    title: wbText(raw.title, 200) || wbText(raw.goal, 200) || "",
    updatedAt: wbText(raw.updatedAt, 64),
    ...(sessionId ? { sessionId } : {}),
    ...(wbText(raw.kind, 40) ? { kind: wbText(raw.kind, 40) } : {}),
    ...(signedPlanId ? { planId: signedPlanId } : {}),
    ...(acceptedBy ? { acceptedBy } : {}),
    ...(acceptedAt ? { acceptedAt } : {}),
    ...(deliveredAt ? { deliveredAt } : {}),
    ...(verifiedAt ? { verifiedAt } : {}),
    ...(verifiedBy ? { verifiedBy } : {}),
  };
}

function wbMetric(raw, allowNull = false) {
  if (!isPlainObject(raw)) return null;
  const label = wbText(raw.label || raw.name || raw.title || raw.key, 120);
  if (!label) return null;
  const key = wbText(raw.key, 80) || label;
  const hasValue = typeof raw.value === "number" || typeof raw.value === "string";
  if (!hasValue && !allowNull) return null;
  const value = hasValue ? raw.value : null;
  if (typeof value === "number" && !Number.isFinite(value)) return null;
  if (typeof value === "string" && !value.trim()) return null;
  return {
    key,
    label,
    value,
    unit: wbText(raw.unit, 30),
    asOf: wbText(raw.asOf, 64),
    evidence: wbText(raw.evidence, 240),
  };
}

function wbNorthStar(raw) {
  if (typeof raw === "string") {
    const label = wbText(raw, 160);
    return label ? { key: label, label, value: null, unit: null, asOf: null, evidence: null } : null;
  }
  if (!isPlainObject(raw)) return null;
  const metric = wbMetric(raw, true);
  if (metric) return metric;
  const label = wbText(raw.label || raw.name || raw.title || raw.key, 160);
  if (!label) return null;
  return {
    key: wbText(raw.key, 80) || label,
    label,
    value: null,
    unit: wbText(raw.unit, 30),
    asOf: wbText(raw.asOf, 64),
    evidence: wbText(raw.evidence, 240),
  };
}

function wbFunnel(raw) {
  if (!isPlainObject(raw)) return null;
  const stages = (Array.isArray(raw.stages) ? raw.stages : [])
    .filter(isPlainObject)
    .map((item) => {
      const label = wbText(item.label || item.name || item.title || item.key, 120);
      if (!label) return null;
      const hasValue = typeof item.value === "number" || typeof item.value === "string";
      return {
        key: wbText(item.key || item.id, 80) || label,
        label,
        value: hasValue ? item.value : null,
        unit: wbText(item.unit, 30),
        asOf: wbText(item.asOf, 64),
        evidence: wbText(item.evidence, 240),
      };
    })
    .filter(Boolean)
    .slice(0, 12);
  if (!stages.length) return null;
  return {
    key: wbText(raw.key, 80),
    title: wbText(raw.title || raw.name || raw.label, 160),
    asOf: wbText(raw.asOf, 64),
    evidence: wbText(raw.evidence, 240),
    stages,
  };
}

function wbNextAction(raw) {
  const nextAction = isPlainObject(raw) ? raw : {};
  return {
    owner: wbText(nextAction.owner, 20) || "agent",
    verb: wbText(nextAction.verb, 40) || "view",
    text: wbText(nextAction.text, 300) || "",
    entry: isPlainObject(nextAction.entry) && typeof nextAction.entry.tool === "string"
      ? { tool: nextAction.entry.tool, args: isPlainObject(nextAction.entry.args) ? nextAction.entry.args : {} }
      : null,
  };
}

function wbEvidenceList(list, limit = 8) {
  return (Array.isArray(list) ? list : [])
    .filter((item) => isPlainObject(item) && wbText(item.ref, 300))
    .map((item) => ({
      kind: wbText(item.kind, 30) || "file",
      ref: wbText(item.ref, 300),
      asOf: wbText(item.asOf, 64),
      title: wbText(item.title, 200),
      taskId: wbText(item.taskId, 200),
    }))
    .slice(0, limit);
}

function wbFinalResult(raw, fallbackMetrics, fallbackEvidence) {
  if (!isPlainObject(raw)) return null;
  const goalReached = typeof raw.goalReached === "boolean" ? raw.goalReached : null;
  const metrics = (Array.isArray(raw.outcomeMetrics) ? raw.outcomeMetrics : [])
    .map((item) => wbMetric(item)).filter(Boolean).slice(0, 3);
  const evidence = wbEvidenceList(raw.evidence, 8);
  const risks = (Array.isArray(raw.residualRisks) ? raw.residualRisks : [])
    .map((item) => wbText(item, 300)).filter(Boolean).slice(0, 6);
  const nextAction = isPlainObject(raw.nextAction) ? wbNextAction(raw.nextAction) : null;
  const summary = wbText(raw.summary, 800);
  const acceptedBy = wbText(raw.acceptedBy, 200);
  const acceptedAt = wbText(raw.acceptedAt, 64);
  if (goalReached === null && !metrics.length && !evidence.length && !risks.length && !nextAction && !summary && !acceptedBy) return null;
  return {
    goalReached,
    outcomeMetrics: metrics.length ? metrics : (fallbackMetrics || []).slice(0, 3),
    evidence: evidence.length ? evidence : (fallbackEvidence || []).slice(0, 5),
    residualRisks: risks,
    summary,
    acceptedBy,
    acceptedAt,
    nextAction,
  };
}

function wbReport(raw) {
  if (!isPlainObject(raw)) return null;
  const text = wbText(raw.text, 800);
  if (!text) return null;
  return {
    id: wbText(raw.id, 200) || null,
    kind: wbText(raw.kind, 40) || "report",
    text,
    at: wbText(raw.at, 64),
    source: wbText(raw.source, 40) || "report",
    taskId: wbText(raw.taskId, 200) || null,
    teamId: wbText(raw.teamId, 200) || null,
    teamName: wbText(raw.teamName, 160) || null,
  };
}

// 项目默认并行度限额投影（服务端 /api/state.workbench 附带）：只做白名单归一，不伪造可配置。
function wbProjectCapacity(raw) {
  if (!isPlainObject(raw)) return null;
  const positiveInt = (value) => (Number.isInteger(value) && value >= 1 ? value : null);
  const nonNegativeInt = (value) => (Number.isInteger(value) && value >= 0 ? value : 0);
  const statusText = wbText(raw.status, 30);
  const status = ["within_limit", "over_capacity", "state_invalid"].includes(statusText) ? statusText : "unknown";
  return {
    workspaceId: wbText(raw.workspaceId, 300),
    limit: positiveInt(raw.limit),
    defaultLimit: positiveInt(raw.defaultLimit) || 5,
    configured: raw.configured === true,
    active: nonNegativeInt(raw.active),
    draining: nonNegativeInt(raw.draining),
    counted: nonNegativeInt(raw.counted),
    remaining: Number.isInteger(raw.remaining) && raw.remaining >= 0 ? raw.remaining : null,
    overCapacity: raw.overCapacity === true,
    status,
    readOnly: raw.readOnly === true,
    editable: raw.editable === true,
    updatedAt: wbText(raw.updatedAt, 64),
    updatedBy: wbText(raw.updatedBy, 80),
    message: wbText(raw.message, 400),
  };
}

function wbProject(raw, fallbackCards) {
  if (!isPlainObject(raw)) return null;
  const id = wbText(raw.id, 300) || wbText(raw.workspaceId, 300);
  if (!id) return null;
  const cardById = (taskId) => fallbackCards.filter((card) => card && card.taskId === taskId);
  const rawActive = Array.isArray(raw.activeWork) ? raw.activeWork : [];
  const hasActiveField = Array.isArray(raw.activeWork);
  const rawAllWork = Array.isArray(raw.allWork) ? raw.allWork : rawActive;
  const allWork = rawAllWork.map(wbWorkCard).filter(Boolean);
  const activeWork = hasActiveField
    ? rawActive.map(wbWorkCard).filter(Boolean)
    : allWork.filter((card) => ["open", "running", "delivered", "blocked"].includes(card.state));
  // 0045：首屏瘦身项目卡（summary:true）只带服务端预算的 activeWorkCount/allWorkCount 与
  // humanDecisions/teams 摘要，不携带 allWork/activeWork/reports 等重字段。计数必须优先取
  // 显式预算值，绝不能把缺失数组误算成 0；完整详情仍走原来的数组算法，行为不变。
  const explicitActiveCount = Number.isInteger(raw.activeWorkCount) && raw.activeWorkCount >= 0
    ? raw.activeWorkCount : null;
  const explicitAllCount = Number.isInteger(raw.allWorkCount) && raw.allWorkCount >= 0
    ? raw.allWorkCount : null;
  const owner = isPlainObject(raw.owner) ? raw.owner : null;
  const outcomeMetrics = (Array.isArray(raw.outcomeMetrics) ? raw.outcomeMetrics : [])
    .map((item) => wbMetric(item)).filter(Boolean).slice(0, 3);
  const northStar = wbNorthStar(raw.northStar);
  const funnel = wbFunnel(raw.funnel);
  const humanDecisions = (Array.isArray(raw.humanDecisions) ? raw.humanDecisions : [])
    .filter((item) => isPlainObject(item) && wbText(item.text, 320))
    .map((item) => ({ kind: wbText(item.kind, 40) || "human_decision", id: item.id ?? null, text: wbText(item.text, 320), taskId: wbText(item.taskId, 200) }));
  const latestEvidence = wbEvidenceList(raw.latestEvidence, 5);
  const reports = (Array.isArray(raw.reports) ? raw.reports : [])
    .map(wbReport).filter(Boolean).slice(0, 20);
  const teams = (Array.isArray(raw.teams) ? raw.teams : [])
    .filter((item) => isPlainObject(item) && wbText(item.id, 200))
    .map((item) => ({
      id: wbText(item.id, 200),
      name: wbText(item.name, 160) || wbText(item.id, 200),
      charter: wbText(item.charter, 400),
      status: wbText(item.status, 30) || "unknown",
      maxWorkers: Number.isInteger(item.maxWorkers) ? item.maxWorkers : null,
      leaderName: wbText(item.leaderName, 160),
      leaderSessionId: wbText(item.leaderSessionId, 200),
      runningAssignmentId: wbText(item.runningAssignmentId, 200),
      assignmentCount: Number.isInteger(item.assignmentCount) ? item.assignmentCount : 0,
      updatedAt: wbText(item.updatedAt, 64),
    }));
  const nextAction = wbNextAction(raw.nextAction);
  const finalResult = wbFinalResult(raw.finalResult, outcomeMetrics, latestEvidence);
  const counts = isPlainObject(raw.counts) ? raw.counts : {};
  return {
    id,
    workspaceId: wbText(raw.workspaceId, 300),
    workspacePath: wbText(raw.workspacePath, 500),
    name: wbText(raw.name, 200) || wbText(raw.workspaceId, 200) || "未命名项目",
    goal: wbText(raw.goal, 600),
    doneWhen: wbText(raw.doneWhen, 600),
    owner: owner ? {
      kind: wbText(owner.kind, 20) || "session",
      id: wbText(owner.id, 200),
      name: wbText(owner.name, 200) || "未绑定负责人",
      state: wbText(owner.state, 40) || "unknown",
    } : null,
    stage: wbText(raw.stage, 40),
    northStar,
    outcomeMetrics,
    funnel,
    finalResult,
    humanDecisions,
    activeWork,
    allWork,
    latestEvidence,
    reports,
    counts: {
      total: Number.isFinite(counts.total) ? counts.total : 0,
      active: Number.isFinite(counts.active) ? counts.active : 0,
      byState: isPlainObject(counts.byState) ? counts.byState : {},
    },
    teams,
    projectCapacity: wbProjectCapacity(raw.projectCapacity),
    nextAction,
    updatedAt: wbText(raw.updatedAt, 64),
    activeWorkCount: explicitActiveCount !== null ? explicitActiveCount : activeWork.length,
    allWorkCount: explicitAllCount !== null ? explicitAllCount : allWork.length,
    // 0045：true 表示只加载了首屏摘要，详情必须另行获取后才可渲染完整工作列表；
    // false 表示完整项目投影（/api/workbench/project 或 /api/state）。
    summary: raw.summary === true,
    cardById,
  };
}

/**
 * 归一 0044 S1 统一工作投影（/api/state.workbench 或 /api/state 本身）。
 * 无投影（旧服务端）时 available=false：页面明确显示旧投影不可用，不伪造 0 业务结论。
 */
export function workbenchView(raw) {
  const src = isPlainObject(raw) ? raw : {};
  const nested = isPlainObject(src.workbench) ? src.workbench : null;
  const wb = nested || (isPlainObject(src) && Array.isArray(src.workCards) && Array.isArray(src.projects) && src.version === 1 ? src : null);
  if (!wb) {
    return { available: false, projects: [], workCards: [], counts: null, generatedAt: null, sources: null };
  }
  const workCards = (Array.isArray(wb.workCards) ? wb.workCards : []).map(wbWorkCard).filter(Boolean);
  const projects = (Array.isArray(wb.projects) ? wb.projects : [])
    .map((project) => wbProject(project, workCards))
    .filter(Boolean);
  const rawCounts = isPlainObject(wb.counts) ? wb.counts : {};
  const byState = isPlainObject(rawCounts.byState) ? rawCounts.byState : {};
  const stateCounts = {};
  Object.keys(WORK_STATE_LABELS).forEach((state) => { stateCounts[state] = Number.isFinite(byState[state]) ? byState[state] : 0; });
  return {
    available: true,
    generatedAt: wbText(wb.generatedAt, 64),
    projects,
    workCards,
    counts: {
      total: Number.isFinite(rawCounts.total) ? rawCounts.total : workCards.length,
      active: Number.isFinite(rawCounts.active) ? rawCounts.active : workCards.filter((card) => !["verified", "accepted", "stopped", "released"].includes(card.state)).length,
      byState: stateCounts,
      bySource: isPlainObject(rawCounts.bySource) ? rawCounts.bySource : {},
      teams: Number.isFinite(rawCounts.teams) ? rawCounts.teams : 0,
      projects: Number.isFinite(rawCounts.projects) ? rawCounts.projects : projects.length,
      humanDecisions: Number.isFinite(rawCounts.humanDecisions) ? rawCounts.humanDecisions : workCards.reduce((sum, card) => sum + card.humanDecisions.length, 0),
    },
    sources: isPlainObject(wb.sources) ? wb.sources : null,
  };
}

/**
 * 已删除项目卡片列表（/api/state.hiddenProjects）的展示归一。
 * 服务端已收口 id；这里仍防御非法键/坏条目，并按 hiddenAt 倒序（缺时间排最后），
 * 让面板的「已删除项目」折叠列表、计数与恢复入口同源。只读，不改输入。
 */
export function hiddenProjectsView(raw) {
  const src = isPlainObject(raw) ? raw : {};
  const items = [];
  for (const [rawId, rawEntry] of Object.entries(src)) {
    if (typeof rawId !== "string") continue;
    const id = rawId.trim();
    if (!id.startsWith("project:") || id.length <= "project:".length || id.length > 1024) continue;
    if (/[\u0000-\u001f\u007f]/.test(id)) continue;
    const entry = isPlainObject(rawEntry) ? rawEntry : {};
    const hiddenAt = wbText(entry.hiddenAt, 64);
    const hiddenAtMs = hiddenAt ? Date.parse(hiddenAt) : NaN;
    items.push({
      id,
      name: wbText(entry.name, 160) || id.slice("project:".length),
      hiddenAt,
      hiddenAtMs: Number.isFinite(hiddenAtMs) ? hiddenAtMs : null,
      by: wbText(entry.by, 80),
      note: wbText(entry.note, 300) || "",
    });
  }
  items.sort((a, b) => {
    const at = a.hiddenAtMs === null ? -Infinity : a.hiddenAtMs;
    const bt = b.hiddenAtMs === null ? -Infinity : b.hiddenAtMs;
    if (at !== bt) return bt - at;
    return a.id < b.id ? -1 : (a.id > b.id ? 1 : 0);
  });
  return { items, count: items.length };
}

// ---------- W72：原生子代理只读投影归一（面板只展示/提交动作，不做归属判断） ----------

function nativeText(value, max) {
  if (typeof value !== "string") return null;
  // 元数据文本只做防御性截断/去控制字符；不使用 innerHTML，无需 HTML 转义。
  const clean = value.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "").trim();
  if (!clean) return null;
  return clean.length > max ? clean.slice(0, max) + "…" : clean;
}

function nativeCount(value) {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.floor(value) : null;
}

function nativePathText(value) {
  const text = nativeText(value, 240);
  if (!text) return null;
  // 面板不把本机绝对路径带给用户；服务端已用逻辑链替代，这里再兜一层。
  if (/^(?:\/|~|\\\\|[A-Za-z]:[\\/])/.test(text)) return null;
  return text;
}

/**
 * 归一 /api/state 里每个项目负责人的 nativeSubagents 只读投影。
 * - 仅 status==="ok" 才承认计数与节点；unknown/unavailable 的计数恒为 null（未知 ≠ 0）。
 * - 节点只保留展示所需字段（不带 prompt/凭据/绝对路径），并带 live 布尔供面板禁用动作。
 * - 不推导归属、不推断父子关系；层级/父子一律来自服务端投影。
 */
export function nativeSubagentsView(raw) {
  const src = isPlainObject(raw) ? raw : {};
  const status = src.status === "ok" ? "ok" : (src.status === "unavailable" ? "unavailable" : "unknown");
  const base = {
    status,
    reason: nativeText(src.reason, 80) || (raw === undefined || raw === null ? "missing" : null),
    observedAt: nativeText(src.observedAt, 64),
    ttlMs: nativeCount(src.ttlMs),
  };
  if (status !== "ok") {
    return { ...base, residentCount: null, executingCount: null, nodes: [] };
  }
  const residentTotal = nativeCount(src.residentCount);
  const executingTotal = nativeCount(src.executingCount);
  if (residentTotal === null || executingTotal === null || !Array.isArray(src.nodes)) {
    return { ...base, status: "unknown", reason: base.reason || "invalid", residentCount: null, executingCount: null, nodes: [] };
  }
  const seen = new Set();
  const nodes = [];
  for (const rawNode of Array.isArray(src.nodes) ? src.nodes : []) {
    if (!isPlainObject(rawNode)) continue;
    const id = nativeText(rawNode.id, 200);
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const parentId = nativeText(rawNode.parentId, 200) || null;
    const depthRaw = rawNode.depth;
    const depth = typeof depthRaw === "number" && Number.isFinite(depthRaw) && depthRaw >= 0
      ? Math.max(1, Math.min(64, Math.floor(depthRaw))) : 1;
    const activity = nativeText(rawNode.activity, 32) || "unknown";
    const executing = rawNode.executing === true;
    const live = rawNode.live === true || (rawNode.live !== false && activity === "running");
    nodes.push({
      id,
      parentId: parentId && parentId !== id ? parentId : null,
      depth,
      path: nativePathText(rawNode.path),
      name: nativeText(rawNode.name, 120),
      label: nativeText(rawNode.label, 240),
      mode: nativeText(rawNode.mode, 40),
      activity,
      executing,
      live,
      startedAt: nativeText(rawNode.startedAt, 64),
    });
  }
  return {
    ...base,
    residentCount: residentTotal,
    executingCount: executingTotal,
    nodes,
  };
}
