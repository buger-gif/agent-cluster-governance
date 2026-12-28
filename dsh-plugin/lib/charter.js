/**
 * charter.js — 工作区宪章与历史决策基线（spec 0012 §7）。
 *
 * 项目负责人上任第一步：读 `AGENTS.md`、`GOVERNANCE.md`、`docs/decisions/*.md` 与历史
 * campaign 的 accepted 结论，生成 `charter.json`（条目 + 来源 + hash），计划必须引用。
 *
 * 宪章对象：
 *   { version: 1, workspaceId, generatedAt, generator, charterId: "charter_<12hex>",
 *     hash: <64hex>,
 *     sources: [{path, hash, bytes}],
 *     entries: [{id: "ce_<12hex>", kind, path, line, heading, text, hash, tags}],
 *     decisions: [{id, title, summary, campaignId, acceptedAt, evidenceHash}] }
 *
 * - `hash` 只覆盖内容（entries 的 id/kind/path/heading/text/hash + decisions），
 *   不覆盖 generatedAt/line，避免「重跑一次宪章就全部计划失效」；行号仍写进
 *   entry 供面板定位。
 * - `kind`：redline（仓库红线/铁律，不可逆）、decision（历史决策）、
 *   convention（约定）、acceptance（验收口径）。只根据文件与标题做确定性归类，
 *   不做语义猜测。
 *
 * 偏离与变更单（0012 §7）：
 * - 计划必须带 `charterHash` 与 `charterRefs`；不引用 / 引用旧 hash / 引用不存在
 *   条目 → `detectDeviation` 返回 blocking（engine 据此 `charter.deviation` 停批）；
 * - 任何对宪章条目的改动（plan.changes[]）都必须绑定一张 **approved** 变更单；
 *   未批准前不执行；
 * - 变更单 `ChangeOrder {id, decisionRef, current, proposed, impact, rollback,
 *   costOfNoAction, dueAt, state}`；id 由内容确定性哈希得到（幂等）；
 * - 人类委托人只回复 `批准|同意|拒绝|否决 ch_<16hex>`（原生 DSH 消息，source.kind=user），
 *   challenge 绑定 scope（charter hash）+ policyVersion，60 分钟过期；同一 messageId
 *   只能生效一次（重复回执 → duplicate，跨单重放 → 409）。
 *
 * 纯逻辑：不读时钟文件，`now` 可注入；读盘只有 readCharterSources() 一处，
 * io 可注入，测试不需要真实文件系统。
 *
 * 导出（签名）：
 *   parseCharterFile({path, content, kindHint?}) -> entries[]
 *   buildCharter({workspaceId, files, decisions?, now?}) -> charter
 *   buildCharterFromWorkspace({rootDir, workspaceId, decisions?, now?, io?}) -> charter
 *   readCharterSources(rootDir, {readFileSync?, readdirSync?, existsSync?}) -> {files, missing}
 *   charterHashOf(charter) -> 64hex / verifyCharter(charter) -> {ok, expected, actual}
 *   diffCharters(before, after) -> {added, removed, changed}
 *   detectDeviation({charter, plan}) -> {ok, deviations, dutyKind}
 *   generateChangeOrder({charter, entryId, current, proposed, impact, rollback,
 *                        costOfNoAction, dueAt, now?, nonceFactory?, policyVersion?}) -> order
 *   new ChangeOrderBook({now?, nonceFactory?, seq?, orders?, usedMessages?})
 *     .propose(input) / .resolveAck({challengeId, messageId, verdict, ...})
 *     .approve(...) / .reject(...) / .expire(now?) / .markApplied(id, ...)
 *     .approvedFor(entryId) / .pending() / .snapshot() / .toJSON()
 *   parseApprovalReply(text) -> {verdict:"approve"|"reject", challengeId, orderId?} | null
 *   changeOrderDuty(order, {workspaceId, revision?}) -> enqueue 规格（kind=charter.deviation）
 *
 * 不负责：写账本、发挑战消息、监听宿主 inbox（engine/tools 单元接线）。
 */
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { canonicalJson, sha256 } from "./ledger.js";

/** charter.json 版本。 */
export const CHARTER_VERSION = 1;

/** 宪章生成器标识（写进文件，便于将来对比不同生成规则）。 */
export const CHARTER_GENERATOR = "charter-v1";

/** 条目类型全集。 */
export const CHARTER_ENTRY_KINDS = Object.freeze(["redline", "decision", "convention", "acceptance"]);

/** 变更单状态全集。 */
export const CHANGE_ORDER_STATES = Object.freeze(["proposed", "approved", "rejected", "expired", "applied"]);

/** 人类签字 challenge 的有效期：60 分钟（0012 §7）。 */
export const CHALLENGE_TTL_MS = 60 * 60 * 1000;

/** 人类委托人回执格式（0012 §7）：只认中文裁决 + ch_<16hex>。 */
export const APPROVAL_REPLY_PATTERN = /^(批准|同意|拒绝|否决)\s+(ch_[0-9a-f]{16})$/;

const CHARTER_ERROR_STATUS = Object.freeze({
  charter_invalid: 422,
  charter_conflict: 409,
  charter_not_found: 404,
  charter_expired: 410,
  charter_scope_mismatch: 409,
  charter_replay: 409,
});

const ID_PREFIXES = Object.freeze({ entry: "ce_", order: "co_", challenge: "ch_", charter: "charter_" });

/** 宪章/变更单错误。 */
export class CharterError extends Error {
  constructor(code, message, details = null) {
    const status = CHARTER_ERROR_STATUS[code];
    if (!status) throw new TypeError(`unknown CharterError code: ${code}`);
    super(message || code);
    this.name = "CharterError";
    this.code = code;
    this.status = status;
    if (details !== null) this.details = details;
  }
}

function invalid(field, reason) {
  return new CharterError("charter_invalid", `invalid ${field}: ${reason}`, { field, reason });
}

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function toMs(value) {
  if (typeof value === "function") return toMs(value());
  if (value instanceof Date) return value.getTime();
  if (typeof value === "number" && Number.isFinite(value)) return value;
  throw invalid("now", "must be a number, Date, or a function returning one");
}

function iso(ms) {
  return new Date(ms).toISOString();
}

function assertNonEmptyString(field, value, maxLength = 2000) {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw invalid(field, "must be a non-empty string");
  }
  if (value.length > maxLength) throw invalid(field, `must be at most ${maxLength} characters`);
  if (/[\u0000-\u001f\u007f]/.test(value)) throw invalid(field, "must not contain control characters");
  return value;
}

function optionalTimestamp(field, value) {
  if (value === null || value === undefined || value === "") return null;
  if (typeof value !== "string" || Number.isNaN(Date.parse(value))) {
    throw invalid(field, "must be an ISO timestamp");
  }
  return new Date(Date.parse(value)).toISOString();
}

function assertTimestamp(field, value) {
  const normalized = optionalTimestamp(field, value);
  if (normalized === null) throw invalid(field, "is required");
  return normalized;
}

function assertSha256Hex(field, value) {
  if (typeof value !== "string" || !/^[0-9a-f]{64}$/.test(value)) {
    throw invalid(field, "must be 64 lowercase hex characters");
  }
  return value;
}

function normalizeNewlines(content) {
  return String(content).replace(/\r\n?/g, "\n");
}

/** 来源路径必须是工作区内相对路径（0012 仓库红线：不落个人本机绝对路径）。 */
function assertSourcePath(path) {
  const raw = assertNonEmptyString("path", path, 300);
  if (raw.startsWith("/") || /^[A-Za-z]:[\\/]/.test(raw)) {
    throw invalid("path", "must be relative to the workspace");
  }
  const normalized = raw.replace(/\\/g, "/").replace(/^\.\//, "");
  if (normalized.split("/").includes("..")) throw invalid("path", "must not contain ..");
  return normalized;
}

/** 标题/正文归类：确定性规则，不做语义猜测。 */
export function inferEntryKind({ path = "", heading = "", text = "" } = {}) {
  const p = String(path);
  const h = String(heading);
  const t = String(text);
  if (/docs\/decisions\//i.test(p)) return "decision";
  if (/redline|红线|铁律|硬约束|hard-?rule/i.test(h)) return "redline";
  if (/决策|decision/i.test(h)) return "decision";
  if (/验收|acceptance|\bdod\b/i.test(h)) return "acceptance";
  if (/AGENTS\.md$/i.test(p) && /禁止|不得|不允许|must\s+not|never/i.test(t)) return "redline";
  return "convention";
}

/**
 * 解析一个 Markdown 来源为宪章条目：标题栈 + 列表项（- / * / + / 1.)。
 * 代码块内的内容不算条目；行号 1-based，供面板定位。
 */
export function parseCharterFile({ path, content, kindHint = null } = {}) {
  const sourcePath = assertSourcePath(path);
  if (typeof content !== "string") throw invalid("content", "must be a string");
  if (kindHint !== null && !CHARTER_ENTRY_KINDS.includes(kindHint)) {
    throw invalid("kindHint", `must be one of ${CHARTER_ENTRY_KINDS.join(", ")}`);
  }
  const lines = normalizeNewlines(content).split("\n");
  const stack = [];
  let heading = "";
  let inFence = false;
  const ordinals = new Map();
  const entries = [];
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    if (/^\s*(```|~~~)/.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    const headingMatch = /^(#{1,6})\s+(.+?)\s*#*\s*$/.exec(line);
    if (headingMatch) {
      const level = headingMatch[1].length;
      stack.length = level - 1;
      stack[level - 1] = headingMatch[2].trim();
      heading = stack.filter((part) => typeof part === "string" && part.length > 0).join(" / ");
      continue;
    }
    const bullet = /^\s*(?:[-*+]|\d+[.)])\s+(.+?)\s*$/.exec(line);
    if (!bullet) continue;
    const text = bullet[1].replace(/\s+/g, " ").trim();
    if (text.length === 0) continue;
    const kind = kindHint || inferEntryKind({ path: sourcePath, heading, text });
    const base = `${sourcePath}\u0000${heading}\u0000${text}`;
    const ordinal = ordinals.get(base) || 0;
    ordinals.set(base, ordinal + 1);
    const tags = [];
    if (kind === "redline") tags.push("immutable");
    if (/必须|禁止|不得|不允许|must|never/i.test(text)) tags.push("hard");
    entries.push({
      id: `${ID_PREFIXES.entry}${sha256(`${base}\u0000${ordinal}`).slice(0, 12)}`,
      kind,
      path: sourcePath,
      line: index + 1,
      heading,
      text,
      hash: sha256(text),
      tags,
    });
  }
  return entries;
}

/** 决策归一：来自历史 campaign 的 accepted 结论；id 可由内容确定性生成。 */
function normalizeDecisions(decisions) {
  if (decisions === undefined || decisions === null) return [];
  if (!Array.isArray(decisions)) throw invalid("decisions", "must be an array");
  return decisions.map((raw, index) => {
    if (!isPlainObject(raw)) throw invalid(`decisions[${index}]`, "must be an object");
    const title = assertNonEmptyString(`decisions[${index}].title`, raw.title, 500);
    const summary = typeof raw.summary === "string" ? raw.summary : "";
    const campaignId = raw.campaignId === null || raw.campaignId === undefined
      ? null
      : assertNonEmptyString(`decisions[${index}].campaignId`, raw.campaignId, 200);
    const acceptedAt = optionalTimestamp(`decisions[${index}].acceptedAt`, raw.acceptedAt);
    const evidenceHash = raw.evidenceHash === null || raw.evidenceHash === undefined || raw.evidenceHash === ""
      ? null
      : assertSha256Hex(`decisions[${index}].evidenceHash`, raw.evidenceHash);
    const id = raw.id === undefined || raw.id === null || raw.id === ""
      ? `de_${sha256(canonicalJson({ title, campaignId, acceptedAt })).slice(0, 12)}`
      : assertNonEmptyString(`decisions[${index}].id`, raw.id, 64);
    return { id, title, summary, campaignId, acceptedAt, evidenceHash };
  }).sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

/** 参与 hash 的宪章投影：排除 generatedAt / 行号 / 时间。 */
function charterPayload({ workspaceId, entries, decisions }) {
  return {
    version: CHARTER_VERSION,
    workspaceId,
    entries: entries.map((entry) => ({
      id: entry.id,
      kind: entry.kind,
      path: entry.path,
      heading: entry.heading,
      text: entry.text,
      hash: entry.hash,
    })),
    decisions: decisions.map((decision) => ({
      id: decision.id,
      title: decision.title,
      summary: decision.summary,
      campaignId: decision.campaignId,
      acceptedAt: decision.acceptedAt,
      evidenceHash: decision.evidenceHash,
    })),
  };
}

/**
 * 由来源文件 + 已验收决策生成宪章。同一输入（含文件顺序无关）必得同一 hash。
 */
export function buildCharter({ workspaceId, files, decisions = [], now = Date.now() } = {}) {
  const wsId = assertNonEmptyString("workspaceId", workspaceId, 200);
  if (!Array.isArray(files)) throw invalid("files", "must be an array");
  const seen = new Set();
  const entries = [];
  const sources = [];
  for (const [index, file] of files.entries()) {
    if (!isPlainObject(file)) throw invalid(`files[${index}]`, "must be an object");
    const path = assertSourcePath(file.path);
    if (seen.has(path)) throw invalid(`files[${index}].path`, `duplicate source ${path}`);
    seen.add(path);
    if (typeof file.content !== "string") throw invalid(`files[${index}].content`, "must be a string");
    const content = normalizeNewlines(file.content);
    entries.push(...parseCharterFile({ path, content, kindHint: file.kindHint ?? null }));
    sources.push({ path, hash: sha256(content), bytes: Buffer.byteLength(content, "utf8") });
  }
  entries.sort((a, b) => {
    if (a.path !== b.path) return a.path < b.path ? -1 : 1;
    if (a.line !== b.line) return a.line - b.line;
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  });
  sources.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const normalizedDecisions = normalizeDecisions(decisions);
  const hash = sha256(canonicalJson(charterPayload({ workspaceId: wsId, entries, decisions: normalizedDecisions })));
  return {
    version: CHARTER_VERSION,
    workspaceId: wsId,
    generatedAt: iso(toMs(now)),
    generator: CHARTER_GENERATOR,
    charterId: `${ID_PREFIXES.charter}${hash.slice(0, 12)}`,
    hash,
    sources,
    entries,
    decisions: normalizedDecisions,
  };
}

/** 重新计算宪章 hash（用于 verifyCharter / 计划引用校验）。 */
export function charterHashOf(charter) {
  if (!isPlainObject(charter)) throw invalid("charter", "must be an object");
  const entries = Array.isArray(charter.entries) ? charter.entries : [];
  const decisions = Array.isArray(charter.decisions) ? charter.decisions : [];
  for (const entry of entries) {
    if (!isPlainObject(entry)) throw invalid("charter.entries", "entries must be objects");
    assertNonEmptyString("charter.entries[].id", entry.id, 64);
    assertNonEmptyString("charter.entries[].path", entry.path, 300);
    assertNonEmptyString("charter.entries[].text", entry.text, 8000);
  }
  return sha256(canonicalJson(charterPayload({
    workspaceId: assertNonEmptyString("charter.workspaceId", charter.workspaceId, 200),
    entries,
    decisions: normalizeDecisions(decisions),
  })));
}

/** 校验宪章是否被篡改；返回 {ok, expected, actual}。 */
export function verifyCharter(charter) {
  if (!isPlainObject(charter)) return { ok: false, expected: null, actual: null, reason: "charter must be an object" };
  let expected;
  try {
    expected = charterHashOf(charter);
  } catch (error) {
    return { ok: false, expected: null, actual: charter.hash ?? null, reason: String(error?.message || error) };
  }
  const actual = typeof charter.hash === "string" ? charter.hash : null;
  return {
    ok: expected === actual,
    expected,
    actual,
    reason: expected === actual ? null : "hash mismatch",
  };
}

/** 两份宪章的差异（按条目 id / 来源路径比较）。 */
export function diffCharters(before, after) {
  const beforeEntries = new Map((before?.entries || []).map((entry) => [entry.id, entry]));
  const afterEntries = new Map((after?.entries || []).map((entry) => [entry.id, entry]));
  const added = [];
  const removed = [];
  const changed = [];
  for (const [id, entry] of afterEntries) {
    if (!beforeEntries.has(id)) {
      added.push({ id, path: entry.path, heading: entry.heading, text: entry.text });
      continue;
    }
    const previous = beforeEntries.get(id);
    if (previous.text !== entry.text || previous.kind !== entry.kind || previous.heading !== entry.heading) {
      changed.push({ id, path: entry.path, before: previous.text, after: entry.text });
    }
  }
  for (const [id, entry] of beforeEntries) {
    if (!afterEntries.has(id)) removed.push({ id, path: entry.path, heading: entry.heading, text: entry.text });
  }
  const sourceChanges = [];
  const beforeSources = new Map((before?.sources || []).map((source) => [source.path, source.hash]));
  const afterSources = new Map((after?.sources || []).map((source) => [source.path, source.hash]));
  for (const [path, hash] of afterSources) {
    if (!beforeSources.has(path)) sourceChanges.push({ path, change: "added", hash });
    else if (beforeSources.get(path) !== hash) sourceChanges.push({ path, change: "changed", hash });
  }
  for (const [path] of beforeSources) {
    if (!afterSources.has(path)) sourceChanges.push({ path, change: "removed", hash: null });
  }
  return { added, removed, changed, sourceChanges };
}

/** 条目 id 解析：accept "ce_..." 或完整 entry 对象。 */
function findEntry(charter, entryId) {
  if (!isPlainObject(charter) || !Array.isArray(charter.entries)) return null;
  return charter.entries.find((entry) => entry && entry.id === entryId) || null;
}

/**
 * 偏离检测（0012 §7 条款 9）。返回 blocking 结果，不抛错：
 *   {ok, dutyKind:"charter.deviation", deviations:[{code, message, entryId?, severity}]}
 */
export function detectDeviation({ charter, plan } = {}) {
  if (!isPlainObject(charter)) throw invalid("charter", "must be an object");
  if (!isPlainObject(plan)) throw invalid("plan", "must be an object");
  const deviations = [];
  const charterHash = typeof charter.hash === "string" ? charter.hash : null;
  const refs = Array.isArray(plan.charterRefs) ? plan.charterRefs : [];
  const changes = Array.isArray(plan.changes) ? plan.changes : [];
  const orders = Array.isArray(plan.changeOrders) ? plan.changeOrders : [];

  if (!charterHash) {
    deviations.push({ code: "charter.invalid", message: "charter has no hash", severity: "blocking" });
  }
  if (typeof plan.charterHash !== "string" || plan.charterHash.length === 0) {
    deviations.push({ code: "charter.unreferenced", message: "plan must cite charterHash", severity: "blocking" });
  } else if (charterHash && plan.charterHash !== charterHash) {
    deviations.push({
      code: "charter.stale",
      message: "plan cites a different charter hash",
      expected: charterHash,
      actual: plan.charterHash,
      severity: "blocking",
    });
  }
  if (refs.length === 0 && changes.length === 0) {
    deviations.push({ code: "charter.unreferenced", message: "plan must cite charter entries", severity: "blocking" });
  }
  for (const [index, ref] of refs.entries()) {
    if (typeof ref !== "string" || ref.length === 0) {
      deviations.push({ code: "charter.unknown_reference", message: `charterRefs[${index}] must be an entry id`, severity: "blocking" });
      continue;
    }
    if (!findEntry(charter, ref)) {
      deviations.push({ code: "charter.unknown_reference", entryId: ref, message: `unknown charter entry ${ref}`, severity: "blocking" });
    }
  }
  for (const [index, change] of changes.entries()) {
    if (!isPlainObject(change)) {
      deviations.push({ code: "charter.change_unknown_ref", message: `changes[${index}] must be an object`, severity: "blocking" });
      continue;
    }
    const entryId = typeof change.entryId === "string" && change.entryId
      ? change.entryId
      : typeof change.decisionRef === "string" ? change.decisionRef : null;
    if (!entryId) {
      deviations.push({ code: "charter.change_unknown_ref", message: `changes[${index}] must name an entryId`, severity: "blocking" });
      continue;
    }
    const entry = findEntry(charter, entryId);
    if (!entry) {
      deviations.push({
        code: "charter.change_unknown_ref",
        entryId,
        message: `change ${index} targets unknown charter entry ${entryId}`,
        severity: "blocking",
      });
      continue;
    }
    const approved = orders.find((order) => order
      && order.state === "approved"
      && order.decisionRef === entryId
      && (typeof order.scopeHash !== "string" || order.scopeHash === charterHash));
    if (!approved) {
      deviations.push({
        code: "charter.change_order_required",
        entryId,
        message: `changing ${entry.kind} entry ${entryId} requires an approved change order`,
        severity: "blocking",
      });
    }
  }
  return {
    ok: deviations.length === 0,
    dutyKind: "charter.deviation",
    deviations,
  };
}

/**
 * 生成变更单。id 由内容确定性哈希得到：同一条目/同一改法重复生成得到同一 id。
 * `challenge` 绑定 scopeHash（宪章 hash）+ policyVersion，60 分钟过期，等待人类签字。
 */
export function generateChangeOrder({
  charter,
  entryId,
  current,
  proposed,
  impact,
  rollback,
  costOfNoAction,
  dueAt,
  now = Date.now(),
  nonceFactory = () => randomBytes(8).toString("hex"),
  policyVersion = null,
  requestedBy = null,
  seq = 0,
} = {}) {
  if (!isPlainObject(charter)) throw invalid("charter", "must be an object");
  const entry = findEntry(charter, entryId);
  if (!entry) throw new CharterError("charter_not_found", `charter entry ${entryId} not found`, { entryId });
  const charterHash = assertSha256Hex("charter.hash", charter.hash);
  const fields = { current, proposed, impact, rollback, costOfNoAction };
  for (const [field, value] of Object.entries(fields)) {
    assertNonEmptyString(`changeOrder.${field}`, value, 4000);
  }
  const nowMs = toMs(now);
  const dueIso = assertTimestamp("dueAt", dueAt);
  if (Date.parse(dueIso) <= nowMs) throw invalid("dueAt", "must be in the future");
  const id = `${ID_PREFIXES.order}${sha256(canonicalJson({
    charterHash, decisionRef: entryId, current, proposed,
  })).slice(0, 12)}`;
  const issuedAt = iso(nowMs);
  const challengeNonce = typeof nonceFactory === "function" ? nonceFactory() : randomBytes(8).toString("hex");
  const challengeIdValue = `${ID_PREFIXES.challenge}${String(challengeNonce).slice(0, 16).padEnd(16, "0").toLowerCase()}`;
  if (!APPROVAL_REPLY_PATTERN.test(`批准 ${challengeIdValue}`)) {
    throw invalid("challenge", "challenge id must be ch_ plus 16 hex characters");
  }
  const order = {
    version: 1,
    id,
    workspaceId: assertNonEmptyString("charter.workspaceId", charter.workspaceId, 200),
    charterId: typeof charter.charterId === "string" ? charter.charterId : null,
    charterHash,
    scopeHash: charterHash,
    decisionRef: entryId,
    entryKind: entry.kind,
    entryPath: entry.path,
    entryText: entry.text,
    current: String(current),
    proposed: String(proposed),
    impact: String(impact),
    rollback: String(rollback),
    costOfNoAction: String(costOfNoAction),
    dueAt: dueIso,
    state: "proposed",
    createdAt: issuedAt,
    issuedSeq: typeof seq === "number" && Number.isSafeInteger(seq) && seq >= 0 ? seq : 0,
    policyVersion: policyVersion === null || policyVersion === undefined
      ? null
      : assertNonEmptyString("policyVersion", policyVersion, 100),
    requestedBy: requestedBy === null || requestedBy === undefined
      ? null
      : assertNonEmptyString("requestedBy", requestedBy, 200),
    challenge: {
      id: challengeIdValue,
      scopeHash: charterHash,
      policyVersion: policyVersion === null || policyVersion === undefined ? null : String(policyVersion),
      issuedAt,
      expiresAt: iso(nowMs + CHALLENGE_TTL_MS),
      state: "pending",
    },
    approval: null,
    rejection: null,
    appliedAt: null,
    appliedBy: null,
    appliedCampaignId: null,
    hash: null,
  };
  order.hash = sha256(canonicalJson(changeOrderPayload(order)));
  return order;
}

/** 变更单参与 hash 的投影（排除 hash/approval/rejection/applied 等执行态）。 */
function changeOrderPayload(order) {
  return {
    version: order.version,
    id: order.id,
    workspaceId: order.workspaceId,
    charterId: order.charterId,
    charterHash: order.charterHash,
    scopeHash: order.scopeHash,
    decisionRef: order.decisionRef,
    entryKind: order.entryKind,
    current: order.current,
    proposed: order.proposed,
    impact: order.impact,
    rollback: order.rollback,
    costOfNoAction: order.costOfNoAction,
    dueAt: order.dueAt,
    createdAt: order.createdAt,
    issuedSeq: order.issuedSeq,
    policyVersion: order.policyVersion,
    challenge: {
      id: order.challenge?.id ?? null,
      scopeHash: order.challenge?.scopeHash ?? null,
      policyVersion: order.challenge?.policyVersion ?? null,
      issuedAt: order.challenge?.issuedAt ?? null,
      expiresAt: order.challenge?.expiresAt ?? null,
    },
  };
}

function cloneOrder(order) {
  return JSON.parse(JSON.stringify(order));
}

function normalizeOrder(raw, index) {
  const field = `orders[${index}]`;
  if (!isPlainObject(raw)) throw invalid(field, "must be an object");
  if (!CHANGE_ORDER_STATES.includes(raw.state)) throw invalid(`${field}.state`, `unknown state ${raw.state}`);
  const challenge = raw.challenge;
  if (!isPlainObject(challenge) || !/^ch_[0-9a-f]{16}$/.test(String(challenge.id))) {
    throw invalid(`${field}.challenge.id`, "must be ch_ + 16 hex characters");
  }
  if (!["pending", "used", "expired"].includes(challenge.state)) {
    throw invalid(`${field}.challenge.state`, "must be pending|used|expired");
  }
  const normalized = {
    ...raw,
    version: raw.version ?? 1,
    id: assertNonEmptyString(`${field}.id`, raw.id, 64),
    workspaceId: assertNonEmptyString(`${field}.workspaceId`, raw.workspaceId, 200),
    charterHash: assertSha256Hex(`${field}.charterHash`, raw.charterHash),
    scopeHash: assertSha256Hex(`${field}.scopeHash`, raw.scopeHash ?? raw.charterHash),
    decisionRef: assertNonEmptyString(`${field}.decisionRef`, raw.decisionRef, 64),
    current: String(raw.current ?? ""),
    proposed: String(raw.proposed ?? ""),
    impact: String(raw.impact ?? ""),
    rollback: String(raw.rollback ?? ""),
    costOfNoAction: String(raw.costOfNoAction ?? ""),
    dueAt: assertTimestamp(`${field}.dueAt`, raw.dueAt),
    createdAt: assertTimestamp(`${field}.createdAt`, raw.createdAt),
    issuedSeq: Number.isSafeInteger(raw.issuedSeq) && raw.issuedSeq >= 0 ? raw.issuedSeq : 0,
    policyVersion: raw.policyVersion ?? null,
    challenge: {
      ...challenge,
      scopeHash: assertSha256Hex(`${field}.challenge.scopeHash`, challenge.scopeHash ?? raw.charterHash),
      issuedAt: assertTimestamp(`${field}.challenge.issuedAt`, challenge.issuedAt),
      expiresAt: assertTimestamp(`${field}.challenge.expiresAt`, challenge.expiresAt),
    },
  };
  return normalized;
}

/**
 * 变更单簿：纯内存状态机 + 回执幂等（0012 §7）。
 * 持久化由 engine 把 snapshot() 写进 project-owners.json 的 challenges/orders 或独立文件。
 */
export class ChangeOrderBook {
  constructor({
    now = () => Date.now(),
    nonceFactory = () => randomBytes(8).toString("hex"),
    seq = 0,
    orders = [],
    usedMessages = [],
    logger = () => {},
  } = {}) {
    if (typeof now !== "function") throw invalid("now", "must be a function");
    if (typeof nonceFactory !== "function") throw invalid("nonceFactory", "must be a function");
    if (!Array.isArray(orders)) throw invalid("orders", "must be an array");
    if (!Array.isArray(usedMessages)) throw invalid("usedMessages", "must be an array");
    this._now = now;
    this._nonce = nonceFactory;
    this._logger = logger;
    this._seq = typeof seq === "number" && Number.isSafeInteger(seq) && seq >= 0 ? seq : 0;
    this._orders = new Map();
    for (const [index, raw] of orders.entries()) {
      const order = normalizeOrder(raw, index);
      if (this._orders.has(order.id)) throw invalid(`orders[${index}].id`, `duplicate order id ${order.id}`);
      this._orders.set(order.id, order);
      if (order.issuedSeq > this._seq) this._seq = order.issuedSeq;
    }
    this._usedMessages = usedMessages.map((entry, index) => {
      if (!isPlainObject(entry)) throw invalid(`usedMessages[${index}]`, "must be an object");
      return {
        messageId: assertNonEmptyString(`usedMessages[${index}].messageId`, entry.messageId, 200),
        orderId: assertNonEmptyString(`usedMessages[${index}].orderId`, entry.orderId, 64),
        verdict: entry.verdict === "reject" ? "reject" : "approve",
        at: assertTimestamp(`usedMessages[${index}].at`, entry.at),
      };
    });
  }

  get size() {
    return this._orders.size;
  }

  get(id) {
    const order = this._orders.get(id);
    return order ? cloneOrder(order) : null;
  }

  list({ state } = {}) {
    const out = [...this._orders.values()].filter((order) => state === undefined || order.state === state);
    return out.map(cloneOrder).sort((a, b) => (a.createdAt < b.createdAt ? 1 : a.createdAt > b.createdAt ? -1 : 0));
  }

  pending() {
    return this.list({ state: "proposed" });
  }

  approvedFor(entryId) {
    return this.list({ state: "approved" }).find((order) => order.decisionRef === entryId) || null;
  }

  /** 提案；同一内容重复提案返回原单（created:false），不换 challenge。 */
  propose(input = {}) {
    if (!isPlainObject(input)) throw invalid("input", "must be an object");
    const nowMs = toMs(this._now);
    this._seq += 1;
    const order = generateChangeOrder({ ...input, now: nowMs, nonceFactory: this._nonce, seq: this._seq });
    const existing = this._orders.get(order.id);
    if (existing) return { created: false, duplicate: true, order: cloneOrder(existing) };
    this._orders.set(order.id, order);
    return { created: true, duplicate: false, order: cloneOrder(order) };
  }

  /**
   * 处理人类委托人回执（原生消息）：challenge 匹配、未过期、scope/policyVersion 一致、
   * messageId 只生效一次。重复回执 → duplicate；跨单重放 → 409；过期 → 410。
   */
  resolveAck({
    challengeId,
    messageId,
    verdict,
    now = this._now,
    proof = null,
    scopeHash = null,
    policyVersion = null,
  } = {}) {
    if (typeof challengeId !== "string" || !/^ch_[0-9a-f]{16}$/.test(challengeId)) {
      throw invalid("challengeId", "must be ch_ + 16 hex characters");
    }
    if (typeof messageId !== "string" || messageId.trim().length === 0) {
      throw invalid("messageId", "must be a non-empty string");
    }
    if (verdict !== "approve" && verdict !== "reject") {
      throw invalid("verdict", "must be approve|reject");
    }
    const order = [...this._orders.values()].find((entry) => entry.challenge?.id === challengeId);
    if (!order) throw new CharterError("charter_not_found", `challenge ${challengeId} not found`, { challengeId });

    const seen = this._usedMessages.find((entry) => entry.messageId === messageId);
    if (seen) {
      if (seen.orderId === order.id) return { ok: true, duplicate: true, order: cloneOrder(order) };
      throw new CharterError("charter_replay", "messageId already used by another change order", {
        messageId, orderId: seen.orderId, challengeId,
      });
    }
    if (order.state !== "proposed" || order.challenge?.state !== "pending") {
      if (order.state === "approved" || order.state === "rejected") {
        return { ok: true, duplicate: true, order: cloneOrder(order) };
      }
      throw new CharterError("charter_expired", `change order ${order.id} is ${order.state}`, { orderId: order.id });
    }
    const nowMs = toMs(now);
    if (nowMs >= Date.parse(order.challenge.expiresAt)) {
      order.challenge.state = "expired";
      throw new CharterError("charter_expired", "approval challenge expired", {
        orderId: order.id, expiresAt: order.challenge.expiresAt,
      });
    }
    if (scopeHash !== null && scopeHash !== undefined && scopeHash !== order.challenge.scopeHash) {
      throw new CharterError("charter_scope_mismatch", "approval scope does not match challenge", {
        expected: order.challenge.scopeHash, got: scopeHash,
      });
    }
    if (policyVersion !== null && policyVersion !== undefined
      && order.challenge.policyVersion !== null
      && String(policyVersion) !== String(order.challenge.policyVersion)) {
      throw new CharterError("charter_scope_mismatch", "policyVersion does not match challenge", {
        expected: order.challenge.policyVersion, got: policyVersion,
      });
    }
    const at = iso(nowMs);
    order.challenge.state = "used";
    this._usedMessages.push({ messageId, orderId: order.id, verdict, at });
    if (verdict === "approve") {
      order.state = "approved";
      order.approval = {
        messageId,
        at,
        proof: proof === null || proof === undefined ? null : String(proof),
        scopeHash: order.challenge.scopeHash,
        policyVersion: order.challenge.policyVersion,
      };
    } else {
      order.state = "rejected";
      order.rejection = { messageId, at };
    }
    return { ok: true, duplicate: false, order: cloneOrder(order) };
  }

  /** 语义化包装：只允许 chat（原生会话）签字；panel 签名走各自通道。 */
  approve(args = {}) {
    return this.resolveAck({ ...args, verdict: "approve" });
  }

  reject(args = {}) {
    return this.resolveAck({ ...args, verdict: "reject" });
  }

  /** 过了 dueAt 仍未裁决的变更单标记 expired；返回本次过期条数。 */
  expire(now = this._now) {
    const nowMs = toMs(now);
    let count = 0;
    for (const order of this._orders.values()) {
      if (order.state !== "proposed") continue;
      if (Date.parse(order.dueAt) > nowMs) continue;
      order.state = "expired";
      if (order.challenge?.state === "pending") order.challenge.state = "expired";
      count += 1;
    }
    return count;
  }

  /** 执行后标记 applied（幂等）；只有 approved 能 applied。 */
  markApplied(id, { at = this._now, appliedBy = null, campaignId = null } = {}) {
    const order = this._orders.get(id);
    if (!order) throw new CharterError("charter_not_found", `change order ${id} not found`, { id });
    if (order.state === "applied") return { ok: true, duplicate: true, order: cloneOrder(order) };
    if (order.state !== "approved") {
      throw new CharterError("charter_conflict", `cannot apply change order in state ${order.state}`, {
        id, state: order.state,
      });
    }
    const atIso = iso(toMs(at));
    order.state = "applied";
    order.appliedAt = atIso;
    order.appliedBy = appliedBy === null || appliedBy === undefined
      ? null
      : assertNonEmptyString("appliedBy", appliedBy, 200);
    order.appliedCampaignId = campaignId === null || campaignId === undefined
      ? null
      : assertNonEmptyString("campaignId", campaignId, 200);
    return { ok: true, duplicate: false, order: cloneOrder(order) };
  }

  snapshot() {
    const orders = [...this._orders.values()]
      .map(cloneOrder)
      .sort((a, b) => (a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : a.id < b.id ? -1 : 1));
    return {
      version: 1,
      seq: this._seq,
      orders,
      usedMessages: this._usedMessages.map((entry) => ({ ...entry })),
    };
  }

  toJSON() {
    return this.snapshot();
  }

  /** 恢复：orders 非法直接拒绝（fail-closed），不回退到空簿。 */
  static fromJSON(raw, { now = () => Date.now(), nonceFactory, logger } = {}) {
    if (!isPlainObject(raw)) throw invalid("charterBook", "must be an object");
    if ((raw.version ?? 1) !== 1) throw invalid("version", `unsupported charter book version ${raw.version}`);
    return new ChangeOrderBook({
      now,
      nonceFactory,
      logger,
      seq: raw.seq ?? 0,
      orders: raw.orders ?? [],
      usedMessages: raw.usedMessages ?? [],
    });
  }
}

/**
 * 解析人类委托人回执：只认 `批准|同意|拒绝|否决 ch_<16hex>` 整行。
 * 返回 null 表示不是回执（engine 应忽略，不能当伪造证据）。
 */
export function parseApprovalReply(text) {
  if (typeof text !== "string") return null;
  const match = APPROVAL_REPLY_PATTERN.exec(text.trim());
  if (!match) return null;
  return {
    verdict: match[1] === "批准" || match[1] === "同意" ? "approve" : "reject",
    challengeId: match[2],
  };
}

/** 变更单 → duty 入队规格（0012 §7：未确认前 `charter.deviation` 停批）。 */
export function changeOrderDuty(order, { workspaceId, revision } = {}) {
  if (!isPlainObject(order) || typeof order.id !== "string") throw invalid("order", "must be a change order");
  return {
    workspaceId: workspaceId || order.workspaceId,
    campaignId: null,
    kind: "charter.deviation",
    revision: revision === undefined ? (order.issuedSeq ?? 0) : revision,
    payloadHash: assertSha256Hex("order.hash", order.hash),
    payload: { orderId: order.id },
  };
}

/**
 * 从工作区读取宪章来源。默认用 node:fs，测试可注入 io。
 * 缺失文件不算错误（返回 missing），由项目负责人决定是否降级；读取失败直接抛。
 */
export function readCharterSources(rootDir, {
  readFileSync: readFile = readFileSync,
  readdirSync: readdir = readdirSync,
  existsSync: exists = existsSync,
} = {}) {
  const root = assertNonEmptyString("rootDir", rootDir, 4096);
  const files = [];
  const missing = [];
  for (const relative of ["AGENTS.md", "GOVERNANCE.md"]) {
    const absolute = join(root, relative);
    if (!exists(absolute)) {
      missing.push(relative);
      continue;
    }
    files.push({ path: relative, content: normalizeNewlines(readFile(absolute, "utf8")) });
  }
  const decisionsDir = join(root, "docs", "decisions");
  if (!exists(decisionsDir)) {
    missing.push("docs/decisions");
  } else {
    const names = readdir(decisionsDir)
      .filter((name) => name.endsWith(".md"))
      .sort();
    for (const name of names) {
      const relative = `docs/decisions/${name}`;
      files.push({ path: relative, content: normalizeNewlines(readFile(join(decisionsDir, name), "utf8")) });
    }
  }
  return { files, missing };
}

/** 读盘 + 生成宪章的一站式入口；engine 在 boot/reconcile 时调用。 */
export function buildCharterFromWorkspace({
  rootDir,
  workspaceId,
  decisions = [],
  now = Date.now(),
  io = {},
} = {}) {
  const { files, missing } = readCharterSources(rootDir, io);
  const charter = buildCharter({ workspaceId, files, decisions, now });
  return { charter, missing };
}
