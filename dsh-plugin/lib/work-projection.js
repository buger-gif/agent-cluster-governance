/**
 * 0044 S1 — 统一工作投影（WorkCard / ProjectCard / workbench）。
 *
 * 纯函数、零 I/O：输入是现有 campaign 状态、常驻团队名册与 assignment、团队汇报
 * journal（已读取）、工作区列表、项目负责人名册与旧任务只读行。不改写任何载体，
 * 不建第二套存储；旧状态通过 `legacyState` 原样保留供审计。
 *
 * 对外形状（契约见 docs/specs/active/0045-native-project-workbench.md）：
 *   buildWorkProjection(input) -> {
 *     version, generatedAt,
 *     workCards: WorkCard[], tasks: WorkCard[] (同源别名), projects: ProjectCard[],
 *     counts: { total, active, byState, bySource, teams, projects },
 *     sources: { campaigns, teamAssignments, legacyTasks, teamReports, metrics }
 *   }
 *
 * WorkCard:
 *   { taskId, itemId, claimId, source, state, legacyState, kind,
 *     goal, doneWhen, owner:{kind,id,name,state}, boundary:{writeScope,maxTokens,maxWallMs,workerLimit},
 *     evidence:[{kind,ref,asOf}], gaps:[], humanDecision, humanDecisions, nextAction:{owner,verb,text?,entry},
 *     workspaceId, title, text, updatedAt, verifiedAt?, verifiedBy?, acceptedBy?, acceptedAt? }
 *
 * ProjectCard:
 *   { id, workspaceId, workspacePath, name, goal, doneWhen, owner, stage,
 *     northStars (1..5), northStar (派生首项，兼容旧读端), outcomeMetrics (<=3), funnel, finalResult, humanDecisions,
 *     activeWork, allWork, latestEvidence, counts, teams, nextAction, updatedAt }
 *
 * 0045 收口口径：verified = 独立复核通过的小项，已经完成并解锁下游；不是 accepted。
 * accepted 只认真人最终结果/明确关口（真实签出记录），delivered/verified 不生成
 * humanDecision、P0 或“等待真人验收”的 nextAction。原生工作池优先逐项投影。
 */
import { projectTaskCard } from "./task-entry.js";
import { summarizeWorkQueue } from "./work-queue.js";

export const WORK_PROJECTION_VERSION = 1;
export const WORKCARD_STATES = Object.freeze([
  "open", "running", "delivered", "verified", "accepted", "closed", "blocked", "released", "stopped",
]);
const TERMINAL_STATES = new Set(["verified", "accepted", "closed", "stopped", "released"]);
const ACTIVE_WORK_STATES = new Set(["open", "running", "delivered", "blocked"]);

function isObj(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}
function str(value, max = 4000) {
  if (typeof value !== "string") return null;
  const clean = value.trim();
  if (!clean) return null;
  return clean.length > max ? clean.slice(0, max) + "…" : clean;
}
function iso(value, fallback = null) {
  if (typeof value === "string" && value.trim()) return value.trim();
  if (typeof value === "number" && Number.isFinite(value)) return new Date(value).toISOString();
  return fallback;
}
function intOrNull(value) {
  return Number.isInteger(value) && value >= 0 ? value : null;
}
function arr(value) {
  return Array.isArray(value) ? value : [];
}

/**
 * 工作区身份归一（0045 项目工作台切片）：只做注册表路径的精确匹配。
 * 规范化仅 trim + 去尾部斜杠；不做前缀/相对路径/大小写归并，也不猜同名工作区。
 */
export function normalizeWorkspaceIdentityKey(raw) {
  if (typeof raw !== "string") return null;
  const clean = raw.trim();
  if (!clean) return null;
  if (clean === "/") return "/";
  const trimmed = clean.replace(/\/+$/, "");
  return trimmed || "/";
}

/** 从工作区注册表/工作区列表构建 path→id 的精确别名表；同一路径多个不同 id 视为冲突不映射。 */
export function buildWorkspaceAliasMap(workspaces = []) {
  const rows = Array.isArray(workspaces)
    ? workspaces
    : (isObj(workspaces)
      ? Object.entries(workspaces).map(([id, ws]) => (isObj(ws) ? { ...ws, id: ws.id || ws.workspaceId || ws.key || id } : null))
      : []);
  const aliases = new Map();
  const conflicted = new Set();
  for (const ws of rows) {
    if (!isObj(ws)) continue;
    const id = normalizeWorkspaceIdentityKey(ws.id || ws.workspaceId || ws.key);
    const path = normalizeWorkspaceIdentityKey(ws.path || ws.workspacePath || ws.rootPath);
    if (!id || !path || id === path || conflicted.has(path)) continue;
    const existing = aliases.get(path);
    if (existing && existing !== id) {
      aliases.delete(path);
      conflicted.add(path);
      continue;
    }
    aliases.set(path, id);
  }
  return aliases;
}

/** 把路径/工作区身份按别名表归一到规范 id；无精确映射时只返回规范化后的原 key。 */
export function canonicalWorkspaceIdentity(raw, aliases = null) {
  const key = normalizeWorkspaceIdentityKey(raw);
  if (!key) return null;
  let map = null;
  if (aliases instanceof Map) map = aliases;
  else if (Array.isArray(aliases) || isObj(aliases)) map = buildWorkspaceAliasMap(aliases);
  return map && map.has(key) ? map.get(key) : key;
}

/**
 * 旧 campaign 状态 → 统一 state。保留原始状态由调用方写入 legacyState。
 * accepted 只认载体里真实的真人最终接受记录（delivery.state=accepted 且有 acceptedBy）；
 * QA verdict=passed + 独立复核通过只把工作项收口为 verified（小项完成），不能升级 accepted。
 * 旧 status=accepted 但没有 delivery 签收记录时保守落 delivered，由 gaps 标出待核。
 */
export function mapCampaignWorkState(campaign, _acceptance = null) {
  const c = isObj(campaign) ? campaign : {};
  const status = String(c.status || "unknown");
  if (campaignHumanAccepted(c)) return "accepted";
  if (status === "cancelled") return "stopped";
  if (status === "rejected" || status === "failed") return "blocked";
  if (status === "blocked" || status === "awaiting-human" || status === "paused") return "blocked";
  const independent = independentVerificationPassed(c, _acceptance);
  if (status === "verified") return "verified";
  if (status === "completed" || status === "delivered" || status === "accepted") {
    return independent ? "verified" : "delivered";
  }
  if (status === "verifying" || status === "verifying-units") return independent ? "verified" : "delivered";
  if (status === "running" || status === "listening") return "running";
  if (["planned", "planning", "queued", "deferred", "created", "draft", "pending", "open"].includes(status)) return "open";
  return "open";
}

/** 独立复核结论：只认 verdict=passed 且明确 independent=true（旧载体必须自证独立）。 */
function independentVerificationPassed(carrier, acceptance = null) {
  const c = isObj(carrier) ? carrier : {};
  const a = isObj(acceptance) ? acceptance : (isObj(c.acceptance) ? c.acceptance : null);
  if (!a || a.verdict !== "passed" || a.independent !== true) return false;
  if (a.verifyPending === true) return false;
  return true;
}

/** 载体里是否有真人最终接受记录：只有 delivery.state=accepted 且带 acceptedBy 的签收才认。 */
function campaignHumanAccepted(c) {
  const d = isObj(c.delivery) ? c.delivery : null;
  const state = d && typeof d.state === "string" ? d.state : String(c.deliveryState || "");
  const by = d && typeof d.acceptedBy === "string" ? d.acceptedBy.trim() : "";
  return state === "accepted" && by !== "" && Boolean(c && (isObj(c.delivery) || c.deliveryState));
}

function itemHumanAccepted(item) {
  if (!isObj(item)) return null;
  const a = isObj(item.acceptance) ? item.acceptance : null;
  const by = str(a?.acceptedBy ?? item.acceptedBy, 200);
  if (!by) return null;
  const acceptedAt = iso(a?.acceptedAt ?? item.acceptedAt, null);
  return { acceptedBy: by, ...(acceptedAt ? { acceptedAt } : {}) };
}

/**
 * 常驻团队 assignment 旧状态 → 统一 state。
 * completed 只代表 Leader 回合结束：没有持久 claim、交付证据或独立复核，不映射 delivered/verified；
 * 用中性的 closed（已结束，未进入独立复核）表示正常收口，避免误报为受阻/失败；failed 仍落 blocked。
 */
export function mapAssignmentWorkState(assignment) {
  const state = String((isObj(assignment) ? assignment : {}).state || "");
  if (state === "completed") return "closed";
  if (state === "failed") return "blocked";
  if (state === "running") return "running";
  return "open";
}

/** 旧任务/未知旧载体的只读状态映射（fail-closed：未知状态留在 open 并保留 legacyState）。 */
export function mapLegacyTaskState(raw) {
  const r = isObj(raw) ? raw : {};
  const state = String(r.status || r.state || "").toLowerCase();
  if (["open", "pending", "todo", "queued", "planned"].includes(state)) return "open";
  if (["leased", "claimed"].includes(state)) return "running";
  if (["running", "in_progress", "active", "executing"].includes(state)) return "running";
  if (["delivered", "completed", "done"].includes(state)) return "delivered";
  if (["verifying", "reviewing"].includes(state)) return "delivered";
  if (["accepted"].includes(state)) return str(r.acceptedBy, 200) || str(r.acceptance?.acceptedBy, 200) ? "accepted" : "verified";
  // approved/verified/qa_passed 是独立复核/QA 后的小项完成结论，不等于真人 accepted。
  if (["approved", "verified", "qa_passed"].includes(state)) return "verified";
  if (["blocked", "failed", "error", "awaiting-human"].includes(state)) return "blocked";
  if (["released", "paused"].includes(state)) return "released";
  if (["stopped", "cancelled", "canceled", "archived"].includes(state)) return "stopped";
  return "open";
}

function normalizeBoundary(raw) {
  const b = isObj(raw) ? raw : {};
  const ws = Array.isArray(b.writeScope)
    ? b.writeScope.filter((item) => typeof item === "string" && item.trim()).map((item) => item.trim())
    : (typeof b.writeScope === "string" && b.writeScope.trim() ? [b.writeScope.trim()] : []);
  return {
    writeScope: ws,
    maxTokens: intOrNull(b.maxTokens ?? b.maxTotalTokens),
    maxWallMs: intOrNull(b.maxWallMs),
    workerLimit: intOrNull(b.workerLimit),
  };
}

function normalizeHumanDecision(item, index = 0) {
  if (typeof item === "string" && item.trim()) return { kind: "human_decision", id: null, text: item.trim().slice(0, 300) };
  if (!isObj(item)) return null;
  const text = str(item.text || item.reason || item.title, 300);
  if (!text) return null;
  return {
    kind: typeof item.kind === "string" ? item.kind : "human_decision",
    id: typeof item.id === "string" || typeof item.id === "number" ? String(item.id) : (item.id ?? null),
    text,
  };
}

function normalizeHumanDecisions(list) {
  const raw = Array.isArray(list) ? list : (list ? [list] : []);
  const out = [];
  const seen = new Set();
  for (const item of raw) {
    const normalized = normalizeHumanDecision(item);
    if (!normalized) continue;
    const key = normalized.kind + ":" + String(normalized.id ?? normalized.text);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(normalized);
    if (out.length >= 8) break;
  }
  return out;
}

function normalizeReport(raw, fallback = {}) {
  if (!isObj(raw)) return null;
  const text = str(raw.text || raw.summary || raw.body || raw.message, 800);
  if (!text) return null;
  return {
    id: str(raw.id || raw.reportId, 200) || null,
    kind: str(raw.kind || raw.type, 40) || "report",
    text,
    at: iso(raw.at || raw.createdAt || raw.updatedAt || raw.time, iso(fallback.at)),
    source: str(raw.source, 40) || str(fallback.source, 40) || "report",
    taskId: str(raw.taskId || raw.campaignId, 200) || str(fallback.taskId, 200) || null,
    teamId: str(raw.teamId, 200) || str(fallback.teamId, 200) || null,
    teamName: str(raw.teamName || raw.name, 160) || str(fallback.teamName, 160) || null,
  };
}

function reportKey(report) {
  return [
    report.source,
    report.id || "",
    report.taskId || "",
    report.teamId || "",
    report.at || "",
    report.text,
  ].join("\u0000");
}

/**
 * 0045 注意力约束：delivered/verified 不是真人关口，绝不从这些状态生成
 * “等待真人验收/接受”的 humanDecision。只保留载体里真实存在的 pending approval、
 * open question，或 status=awaiting-human 的明确人工决定。
 */
function realHumanDecisions(list, carrier, state) {
  const c = isObj(carrier) ? carrier : {};
  const awaiting = c.status === "awaiting-human" || Boolean(c.awaitingReason || c.blocked?.awaitingReason);
  return normalizeHumanDecisions(list).filter((item) => {
    if (item.kind === "approval" || item.kind === "question") return true;
    if (["delivery_decision", "acceptance", "accepted", "verified"].includes(item.kind)) return false;
    if (state === "verified" || state === "accepted") return false;
    return awaiting;
  });
}

function mapOwner(raw, kindDefault = "session") {
  if (!isObj(raw)) return { kind: kindDefault, id: null, name: "未绑定负责人", state: "unknown" };
  const id = str(raw.sessionId ?? raw.id ?? raw.name, 200);
  return {
    kind: typeof raw.kind === "string" && ["session", "team", "verifier", "human"].includes(raw.kind)
      ? raw.kind
      : (inferOwnerKind(raw, kindDefault)),
    id,
    name: str(raw.name ?? raw.agentName ?? raw.sessionId ?? raw.id, 200) || "未绑定负责人",
    state: str(raw.state, 40) || "unknown",
  };
}

function inferOwnerKind(raw, fallback) {
  if (typeof raw.role === "string" && raw.role.trim()) return fallback;
  return fallback;
}

function normalizeNextAction(raw, fallbackTaskId, entryTool = "cluster_task") {
  const n = isObj(raw) ? raw : {};
  const owner = ["agent", "human", "none"].includes(n.owner) ? n.owner : "agent";
  const verb = str(n.verb, 60) || (owner === "none" ? "none" : "view");
  const entry = isObj(n.entry) && typeof n.entry.tool === "string"
    ? { tool: n.entry.tool, args: isObj(n.entry.args) ? n.entry.args : {} }
    : (fallbackTaskId ? { tool: entryTool, args: { action: "view", taskId: fallbackTaskId } } : null);
  const out = { owner, verb, ...(str(n.text, 300) ? { text: str(n.text, 300) } : {}) };
  if (entry) out.entry = entry;
  return out;
}

function projectOwnerForWorkspace(workspaceId, projectOwners, aliases = null) {
  const target = canonicalWorkspaceIdentity(workspaceId, aliases);
  if (!target || !isObj(projectOwners)) return null;
  for (const ws of arr(projectOwners.workspaces)) {
    if (!isObj(ws)) continue;
    if (canonicalWorkspaceIdentity(ws.workspaceId || ws.key || ws.id || null, aliases) !== target) continue;
    const primary = isObj(ws.primary) ? ws.primary : null;
    if (primary && (primary.sessionId || primary.name || primary.agentName)) {
      return {
        role: primary.role || "primary",
        sessionId: primary.sessionId || null,
        name: primary.name || primary.agentName || null,
        state: primary.state || "unknown",
        source: "projectOwnersView",
      };
    }
  }
  return null;
}

function campaignWorkspaceKey(campaign, aliases = null) {
  const c = isObj(campaign) ? campaign : {};
  const raw = str(c.workspaceId, 300) || str(typeof c.workspace === "string" ? c.workspace : (isObj(c.workspace) ? c.workspace.id || c.workspace.path : null), 300) || null;
  return canonicalWorkspaceIdentity(raw, aliases);
}

function dedupeEvidence(list, limit = 8) {
  const out = [];
  const seen = new Set();
  for (const item of arr(list)) {
    if (!isObj(item) || typeof item.ref !== "string" || !item.ref) continue;
    const key = String(item.kind || "file") + ":" + item.ref;
    if (seen.has(key)) continue;
    seen.add(key);
    const ev = { kind: str(item.kind, 30) || "file", ref: item.ref.slice(0, 240), asOf: iso(item.asOf) };
    if (item.title) ev.title = String(item.title).slice(0, 200);
    out.push(ev);
    if (out.length >= limit) break;
  }
  return out;
}

function campaignEvidence(campaign, fallbackAt) {
  const c = isObj(campaign) ? campaign : {};
  const out = [];
  const asOf = iso(c.updatedAt || c.finishedAt || c.createdAt, iso(fallbackAt));
  const delivery = isObj(c.delivery) ? c.delivery : null;
  if (delivery && delivery.evidenceHash) {
    out.push({ kind: "hash", ref: `delivery.evidenceHash=${String(delivery.evidenceHash).slice(0, 160)}`, asOf: iso(delivery.at || delivery.deliveredAt, asOf) });
  }
  for (const source of ["evidence", "artifacts"]) {
    for (const item of arr(c[source])) {
      if (typeof item === "string" && item.trim()) out.push({ kind: "file", ref: item.trim().slice(0, 240), asOf });
      else if (isObj(item)) {
        const ref = item.ref || item.path || item.url || item.file || item.hash || item.title;
        if (ref) out.push({ kind: str(item.kind || item.type, 30) || "file", ref: String(ref).slice(0, 240), asOf: iso(item.asOf || item.at, asOf) });
      }
    }
  }
  for (const node of arr(c.nodes)) {
    if (!isObj(node)) continue;
    if (isObj(node.verification)) {
      const accepted = arr(node.verification.acceptedUnitIds).length;
      const checksOk = node.verification.checksOk;
      out.push({
        kind: "verification",
        ref: `node:${String(node.id || node.nodeId || "?")}.verification（accepted=${accepted}，checksOk=${checksOk === undefined ? "-" : String(checksOk)}）`,
        asOf: iso(node.updatedAt || node.finishedAt, asOf),
      });
    }
    for (const holder of [node.evidence, isObj(node.result) ? node.result.evidence : null]) {
      for (const item of arr(holder)) {
        if (typeof item === "string" && item.trim()) {
          out.push({ kind: "file", ref: `node:${String(node.id || node.nodeId || "?")}.evidence=${item.trim().slice(0, 160)}`, asOf });
        } else if (isObj(item)) {
          const ref = item.ref || item.path || item.url || item.file || item.hash || item.title;
          if (ref) out.push({ kind: str(item.type, 30) || "file", ref: `node:${String(node.id || node.nodeId || "?")}.evidence=${String(ref).slice(0, 160)}`, asOf: iso(item.asOf || item.at, asOf) });
        }
      }
    }
  }
  for (const report of arr(c.reports)) {
    if (!isObj(report)) continue;
    out.push({ kind: "report", ref: `report:${String(report.id || report.reportId || "?")}`, asOf: iso(report.at || report.createdAt, asOf) });
  }
  for (const node of arr(c.nodes)) {
    if (!isObj(node)) continue;
    const refs = arr(node.artifacts).length;
    if (refs > 0) out.push({ kind: "file", ref: `node:${String(node.id || node.nodeId || "?")}.artifacts×${refs}`, asOf });
  }
  return dedupeEvidence(out, 8);
}

function projectCampaignCard(raw, ctx) {
  const c = isObj(raw) ? raw : {};
  const workspaceId = campaignWorkspaceKey(c, ctx.workspaceAliases);
  const projectOwner = projectOwnerForWorkspace(workspaceId, ctx.projectOwners, ctx.workspaceAliases) || (isObj(c.projectOwner) ? c.projectOwner : null)
    || (isObj(c.supervisor) ? c.supervisor : null) || (isObj(c.owner) ? c.owner : null);
  const view = {
    acceptance: isObj(c.acceptance) ? c.acceptance : null,
    category: c.category || c.blockedCategory || null,
    blockedReason: c.blockedReason || null,
    status: c.status || null,
  };
  let base = null;
  try {
    base = projectTaskCard(c, { view, projectOwner });
  } catch {
    base = null;
  }
  const legacyState = String(c.status || "unknown");
  const state = mapCampaignWorkState(c, view.acceptance);
  const humanDecisions = realHumanDecisions(base ? base.humanDecision : null, c, state);
  const evidence = campaignEvidence(c, ctx.nowIso);
  // 旧 task-entry 仍会为 delivered/completed 生成“待真人验收”的缺口；0045 不再采信这些
  // 过渡结论，由下面按最终状态重新给出口径。只保留结构/证据等非人工关口缺口。
  const gaps = arr(base && base.gaps).map((item) => String(item))
    .filter((gap) => !/^(?:执行已结束但未通过独立验收|已交付待验收|有待真人决定)/.test(gap))
    .filter((gap) => !/等待真人|待真人|真人最终接受|真人签收/.test(gap))
    .slice(0, 8);
  if (!base) gaps.push("投影回退：任务卡派生失败，仅保留只读载体现状");
  if (state === "delivered" && !evidence.length) gaps.push("交付/完成尚无证据指针");
  if (state === "delivered") gaps.push("已交付，尚无独立复核回执；verified 即收口并解锁下游，无需真人接受");
  if (legacyState === "accepted" && state !== "accepted") gaps.push("载体旧状态 accepted 缺少真人最终接受签收回执，不能记为 accepted；仅按独立复核结论收口");
  const deliveryObj = isObj(c.delivery) ? c.delivery : null;
  const deliveryState = str(deliveryObj ? deliveryObj.state : c.deliveryState, 40);
  const acceptedBy = state === "accepted" ? str(deliveryObj?.acceptedBy, 200) : null;
  const acceptedAt = state === "accepted" ? iso(deliveryObj?.acceptedAt || deliveryObj?.accepted_at || deliveryObj?.at || c.acceptedAt, null) : null;
  if (state === "delivered" && view.acceptance && view.acceptance.verdict === "passed") {
    gaps.push(view.acceptance.independent === true && view.acceptance.verificationMode !== "lead-self"
      ? "复核通过但尚非自动独立 verified 回执；确认独立执行实体与证据后再收口"
      : "当前通过只是 lead-self/非独立结论，需独立 verifier 复核后才记 verified");
  }
  if (state === "verified" && deliveryState && !["delivered", "accepted"].includes(deliveryState)) {
    gaps.push(`独立复核已通过并已收口；delivery.state=${deliveryState} 仅留作字段一致性诊断，不改变 verified`);
  }
  const ownerRaw = base && base.owner ? base.owner : null;
  const owner = mapOwner(ownerRaw ? { ...ownerRaw, kind: "session" } : null, "session");
  const boundary = normalizeBoundary(c.boundary || (isObj(c.taskEntry) ? c.taskEntry.boundary : null));
  if (!boundary.writeScope.length && !boundary.maxTokens && !boundary.maxWallMs && boundary.workerLimit === null && !isObj(c.taskEntry)) {
    // 旧载体没有结构边界：不伪装已声明，交给 gaps 体现。
    if (!gaps.includes("旧任务未记录结构边界（writeScope/预算/时限）")) gaps.push("旧任务未记录结构边界（writeScope/预算/时限）");
  }
  const taskId = String(base?.taskId || c.id || "");
  // 只认载体里真实记录的会话标识（supervisor/projectOwner/owner 或项目负责人名册），绝不从 taskId 造 sessionId。
  const sessionId = str(c.supervisor?.sessionId, 200) || str(c.projectOwner?.sessionId, 200)
    || str(c.owner?.sessionId, 200) || str(base?.owner?.sessionId, 200) || null;
  const viewEntry = taskId ? { tool: "cluster_task", args: { action: "view", taskId } } : null;
  let nextAction = normalizeNextAction(base && base.nextAction, base && base.taskId, "cluster_task");
  if (state === "accepted") {
    // 项目/阶段最终结果已由真实人类签收：不要再提示重复验收。
    nextAction = {
      owner: "agent", verb: "closeout",
      text: "真人已接受并签收；无需重复验收，按已接受事实做项目收口与回读，不改写已接受证据。",
      ...(viewEntry || nextAction.entry ? { entry: viewEntry || nextAction.entry } : {}),
    };
  } else if (state === "verified") {
    nextAction = {
      owner: "none", verb: "done",
      text: "独立复核通过，工作项已 verified 收口并解锁下游；无需真人接受。",
      ...(viewEntry ? { entry: viewEntry } : {}),
    };
  } else if (state === "delivered") {
    nextAction = {
      owner: "agent", verb: "inspect",
      text: "已交付，尚无独立复核回执；查看交付证据与现有复核状态，verified 即收口并解锁下游，无需真人接受。",
      ...(viewEntry ? { entry: viewEntry } : {}),
    };
  } else if (state === "blocked" && humanDecisions.length) {
    nextAction = normalizeNextAction(base && base.nextAction, taskId, "cluster_task");
  } else if (state === "blocked") {
    nextAction = {
      owner: "agent", verb: "inspect",
      text: "工作受阻；先查看原因与证据，不把 blocked 当作真人验收请求。",
      ...(viewEntry ? { entry: viewEntry } : {}),
    };
  } else if (!humanDecisions.length && nextAction.owner === "human") {
    // 没有真实 pending approval / open question / awaiting-human 时，不把缺 owner 等
    // 控制面异常投射成“等真人决定”。由项目负责人/Leader 继续调度。
    nextAction = {
      owner: "agent", verb: state === "running" ? "monitor" : "inspect",
      text: state === "running" ? "工作执行中；由项目负责人/Leader 查看进度与证据。" : "工作尚待调度；由项目负责人/Leader 按现有工作继续推进。",
      ...(viewEntry ? { entry: viewEntry } : {}),
    };
  }
  const goal = str(c.objective || c.goal || c.title, 1000) || "未填写目标";
  const card = {
    taskId,
    itemId: taskId,
    claimId: str(c.claimId || c.assignmentId, 200),
    source: "campaign",
    state,
    legacyState,
    goal,
    doneWhen: str(c.doneWhen || (isObj(c.taskSpec) ? c.taskSpec.doneWhen : null) || c.acceptanceCriteria, 2000),
    owner,
    boundary,
    evidence,
    gaps: gaps.slice(0, 8),
    humanDecision: humanDecisions[0] || null,
    humanDecisions,
    nextAction,
    workspaceId,
    ...(sessionId ? { sessionId } : {}),
    ...(acceptedBy ? { acceptedBy } : {}),
    ...(acceptedAt ? { acceptedAt } : {}),
    title: str(c.title || c.objective, 160) || taskId || "未命名工作",
    // 不直接透传旧 task-entry 的 text：它仍含 config/mode 与旧“待真人验收”措辞。
    // 这里只用当前最终状态和下一动作重写一段干净摘要。
    text: str(`[${state}] ${goal}${nextAction.text ? ` · 下一步（${nextAction.owner}）：${nextAction.text}` : ""}`, 2000) || "",
    updatedAt: iso(c.updatedAt || c.finishedAt || c.createdAt, ctx.nowIso),
    createdAt: iso(c.createdAt),
  };
  return card;
}

function assignmentEvidence(team, assignment, reports, nowIso) {
  const out = [];
  const asOf = iso(assignment.endedAt || assignment.startedAt || team.updatedAt, iso(nowIso));
  if (assignment.summary) {
    out.push({ kind: "report", ref: `team-assignment:${team.id}/${assignment.id}.summary`, asOf, title: String(assignment.summary).slice(0, 200) });
  }
  if (assignment.stopReason) {
    out.push({ kind: "report", ref: `team-assignment:${team.id}/${assignment.id}.stopReason`, asOf, title: String(assignment.stopReason).slice(0, 120) });
  }
  for (const report of reports) {
    if (!isObj(report)) continue;
    const reportAt = iso(report.at, asOf);
    out.push({
      kind: "report",
      ref: `team-report:${String(report.id || report.reportId || "?")}`,
      asOf: reportAt,
      title: `[${String(report.kind || "report")}] ${String(report.text || "").slice(0, 140)}`,
    });
  }
  return dedupeEvidence(out, 8);
}

function assignmentCloseoutView(raw, nowIso) {
  if (!isObj(raw)) return null;
  const receiptRaw = isObj(raw.receipt) ? raw.receipt : null;
  const receipt = receiptRaw
    ? {
      deliveryState: str(receiptRaw.deliveryState, 40) || "unknown",
      attempts: Number.isInteger(receiptRaw.attempts) ? receiptRaw.attempts : 0,
      retryable: receiptRaw.retryable === true,
      lastAttemptAt: iso(receiptRaw.lastAttemptAt, null),
      deliveredAt: iso(receiptRaw.deliveredAt, null),
      error: str(receiptRaw.error, 300) || null,
    }
    : null;
  return {
    phase: str(raw.phase, 60) || "unknown",
    reason: str(raw.reason, 160) || null,
    rounds: Number.isInteger(raw.rounds) ? raw.rounds : null,
    maxRounds: Number.isInteger(raw.maxRounds) ? raw.maxRounds : null,
    waitStartedAt: iso(raw.waitStartedAt, null),
    waitDeadlineAt: iso(raw.waitDeadlineAt, null),
    reportId: str(raw.reportId, 200) || null,
    reportAt: iso(raw.reportAt, null),
    // 落盘 closeout 的 reportEvidenceCount 是截断前总数；缺失时按投影保留数组长度回退。
    reportEvidenceCount: Number.isInteger(raw.reportEvidenceCount) && raw.reportEvidenceCount >= 0
      ? raw.reportEvidenceCount
      : (Array.isArray(raw.reportEvidence) ? raw.reportEvidence.length : 0),
    followUpSkippedReason: str(raw.followUpSkippedReason, 160) || null,
    settledState: str(raw.settledState, 40) || null,
    settledAt: iso(raw.settledAt, null),
    ...(receipt ? { receipt } : {}),
  };
}

function projectAssignmentCard(team, assignment, reports, ctx) {
  const t = isObj(team) ? team : {};
  const a = isObj(assignment) ? assignment : {};
  const legacyCompleted = String(a.state || "") === "completed";
  const state = mapAssignmentWorkState(a);
  const legacyState = String(a.state || "unknown");
  const teamId = String(t.id || "");
  const taskId = `team:${teamId}`;
  // 旧 assignment 没有持久 claim/lease 字段：claimId 只读显式持久字段，绝不拿 assignment.id 冒充。
  const claimId = str(a.claimId, 200) || null;
  // assignment 持久记录没有每条交办的 sessionId；只有仍 running 的当前交办可由真实的团队 Leader 会话关联。
  // 已结束的旧交办绝不回填会话，避免把同一个 Leader 当前会话错挂到历史 assignment。
  const leaderSessionId = str(t.leader?.sessionId, 200) || str(t.leaderSessionId, 200) || str(a.sessionId, 200) || null;
  const sessionId = state === "running" && leaderSessionId ? leaderSessionId : null;
  const boundary = normalizeBoundary(a.boundary || null);
  const evidence = assignmentEvidence(t, a, reports, ctx.nowIso);
  const closeout = assignmentCloseoutView(a.closeout, ctx.nowIso);
  const gaps = [];
  if (!(a.boundary && typeof a.boundary === "object")) gaps.push("旧 assignment 未记录结构边界（writeScope/预算/workerLimit）");
  if (legacyCompleted) gaps.push("团队交办已结束：Leader completed 报告/终态回执已归档，但未进入独立复核，不映射为 verified 或 accepted；保留 legacyState 供核对");
  if (state === "blocked") gaps.push(`团队交办失败/受阻：${String(a.stopReason || a.summary || "原因见原始 assignment").slice(0, 160)}`);
  if (state === "running" && closeout) {
    if (closeout.phase === "reported_waiting_closeout") {
      gaps.push(`已收到终局报告${closeout.reportId ? `（${closeout.reportId}）` : ""}但交办仍 running、尚未收口；等待原因 ${closeout.reason || "unknown"}${closeout.rounds !== null ? `，追等轮次 ${closeout.rounds}/${closeout.maxRounds ?? "?"}` : ""}${closeout.waitDeadlineAt ? `，截止 ${closeout.waitDeadlineAt}` : ""}；报告不等于完成/验收`);
    } else {
      gaps.push(`交办仍 running，等待终局报告；原因 ${closeout.reason || "unknown"}${closeout.rounds !== null ? `，追等轮次 ${closeout.rounds}/${closeout.maxRounds ?? "?"}` : ""}${closeout.waitDeadlineAt ? `，截止 ${closeout.waitDeadlineAt}` : ""}`);
    }
  }
  if (state !== "running" && closeout?.receipt) {
    if (closeout.receipt.deliveryState === "delivered") {
      // 已送达是正常终态，不增加缺口。
    } else if (closeout.receipt.deliveryState === "suppressed") {
      gaps.push(`终态回执被抑制（${closeout.receipt.error || "projectOwner_stood_down"}），未送达 sponsor`);
    } else {
      gaps.push(`终态回执未送达（${closeout.receipt.deliveryState}，attempts=${closeout.receipt.attempts}${closeout.receipt.error ? `，${closeout.receipt.error}` : ""}）；不冒充已通知 sponsor`);
    }
  }
  if (!evidence.length) gaps.push("尚无交付/汇报证据指针");
  // blocked 是 agent 可处理的异常，不是真人验收请求；只有真实 pending approval/question 才算 decision。
  const humanDecisions = [];
  let nextAction;
  if (state === "running") {
    nextAction = {
      owner: "agent", verb: "monitor",
      text: closeout?.phase === "reported_waiting_closeout"
        ? "已收到终局报告但交办仍 running，等待 Leader 回合/成员收口与插件终态回执；报告不等于完成或验收，不重复交办。"
        : "团队正在执行本轮交办；查看等待原因与截止，不重复交办同一 team。",
      entry: { tool: "cluster_team", args: { action: "list", teamId } },
    };
  } else if (legacyCompleted) {
    nextAction = { owner: "agent", verb: "inspect", text: "团队交办已结束但不等于独立复核或验收；先核对汇报与证据，由负责人决定是否重新组织交付/验收，不自动送复核。", entry: { tool: "cluster_team", args: { action: "list", teamId } } };
  } else if (state === "blocked") {
    nextAction = { owner: "agent", verb: "inspect", text: "查看失败原因与证据；按现有团队管理动作修复或停止，不要重复创建。", entry: { tool: "cluster_team", args: { action: "list", teamId } } };
  } else {
    nextAction = { owner: "agent", verb: "view", text: "核对当前团队交办状态。", entry: { tool: "cluster_team", args: { action: "list", teamId } } };
  }
  const card = {
    taskId,
    itemId: String(a.id || ""),
    claimId,
    source: "team_assignment",
    state,
    legacyState,
    goal: str(a.goal, 1000) || "未填写交办目标",
    doneWhen: str(a.doneWhen, 2000),
    owner: mapOwner({ kind: "team", id: teamId, name: t.name || teamId, state: t.status || "unknown" }, "team"),
    boundary,
    evidence,
    gaps: gaps.slice(0, 8),
    ...(closeout ? { closeout } : {}),
    humanDecision: humanDecisions[0] || null,
    humanDecisions,
    nextAction,
    workspaceId: canonicalWorkspaceIdentity(t.workspaceId, ctx.workspaceAliases) || null,
    ...(sessionId ? { sessionId } : {}),
    teamId,
    teamName: str(t.name, 160),
    title: str(a.goal, 160) || `${t.name || "团队"}交办`,
    text: `[${state}] ${taskId} · item=${a.id || "?"} · team=${t.name || teamId}（${t.status || "?"}） · 证据=${evidence.length} · 缺口=${gaps.length}`,
    updatedAt: iso(a.endedAt || a.startedAt || t.updatedAt, ctx.nowIso),
    createdAt: iso(a.startedAt),
  };
  return card;
}

function projectLegacyCard(raw, ctx) {
  const r = isObj(raw) ? raw : {};
  const id = String(r.id || r.taskId || r.task_id || "");
  if (!id) return null;
  const state = mapLegacyTaskState(r);
  const legacyState = String(r.status || r.state || "unknown");
  const humanDecisions = realHumanDecisions(r.humanDecision || r.humanDecisions || r.pendingHumanDecision || null, r, state);
  const evidence = dedupeEvidence(arr(r.evidence).map((item) => {
    if (typeof item === "string") return { kind: "file", ref: item, asOf: iso(r.updatedAt, ctx.nowIso) };
    if (isObj(item)) return { kind: str(item.kind || item.type, 30) || "file", ref: String(item.ref || item.path || item.url || item.hash || ""), asOf: iso(item.asOf || item.at, iso(r.updatedAt, ctx.nowIso)) };
    return null;
  }), 8);
  const gaps = [];
  if (state === "delivered") gaps.push("旧任务 completed/delivered 只代表执行结束，没有独立验收证据");
  if (!evidence.length) gaps.push("旧任务没有可回读证据指针");
  const owner = mapOwner(isObj(r.owner) ? r.owner : (r.ownerName || r.assignee ? { name: r.ownerName || r.assignee, state: "unknown" } : null), "session");
  const boundary = normalizeBoundary(r.boundary);
  let nextAction;
  if (state === "verified" || state === "accepted") {
    nextAction = { owner: "none", verb: "done", text: state === "verified" ? "旧任务复核通过，已收口；无需真人接受。" : "旧任务有真实接受回执；无需重复验收。", entry: { tool: "cluster_task", args: { action: "list" } } };
  } else if (state === "delivered") {
    nextAction = { owner: "agent", verb: "view", text: "旧任务只读兼容：尚无独立复核回执；查看原始记录与证据，不重复创建，无需真人接受。", entry: { tool: "cluster_task", args: { action: "list" } } };
  } else {
    nextAction = { owner: "agent", verb: "view", text: "旧任务只读兼容：查看原始记录与证据，不重复创建。", entry: { tool: "cluster_task", args: { action: "list" } } };
  }
  const sessionId = str(r.sessionId, 200) || str(r.owner?.sessionId, 200)
    || str(r.owner?.kind === "session" ? r.owner.id : null, 200) || null;
  const acceptedBy = state === "accepted" ? (str(r.acceptedBy, 200) || str(r.acceptance?.acceptedBy, 200)) : null;
  const acceptedAt = state === "accepted" ? iso(r.acceptedAt || r.acceptance?.acceptedAt, null) : null;
  const card = {
    taskId: id,
    itemId: id,
    claimId: str(r.claimId, 200),
    source: "legacy_task",
    state,
    legacyState,
    goal: str(r.goal || r.title || r.name || r.objective, 1000) || "未填写目标",
    doneWhen: str(r.doneWhen || r.done_when, 2000),
    owner,
    boundary,
    evidence,
    gaps: gaps.slice(0, 8),
    humanDecision: humanDecisions[0] || null,
    humanDecisions,
    nextAction,
    workspaceId: canonicalWorkspaceIdentity(r.workspaceId || r.workspace, ctx.workspaceAliases) || null,
    ...(sessionId ? { sessionId } : {}),
    ...(acceptedBy ? { acceptedBy } : {}),
    ...(acceptedAt ? { acceptedAt } : {}),
    title: str(r.title || r.name || r.goal || r.objective, 160) || id,
    text: `[${state}] ${id} · 旧任务只读投影（原始状态 ${legacyState}）`,
    updatedAt: iso(r.updatedAt || r.updated_at || r.createdAt, ctx.nowIso),
    createdAt: iso(r.createdAt),
  };
  return card;
}

function evidenceFromRawList(rawList, fallbackAt, limit = 8) {
  const fallback = iso(fallbackAt, null);
  return dedupeEvidence(arr(rawList).map((item) => {
    if (typeof item === "string") {
      const ref = item.trim();
      return ref ? { kind: "file", ref: ref.slice(0, 240), asOf: fallback } : null;
    }
    if (!isObj(item)) return null;
    const ref = str(item.ref || item.url || item.href || item.path || item.file || item.hash || item.title, 2000);
    if (!ref) return null;
    const out = {
      kind: str(item.kind || item.type, 30) || "file",
      ref: ref.slice(0, 240),
      asOf: iso(item.asOf || item.as_of || item.at, fallback),
    };
    const title = str(item.title, 200);
    if (title) out.title = title;
    return out;
  }).filter(Boolean), limit);
}

function queueItemEvidence(item, queue, ctx) {
  const deliveredAt = iso(item.deliveredAt || queue.updatedAt || ctx.nowIso, ctx.nowIso);
  const verification = isObj(item.verification) ? item.verification : null;
  const verifiedAt = iso(item.verifiedAt || verification?.verifiedAt, deliveredAt);
  const out = [
    ...evidenceFromRawList(item.evidence, deliveredAt, 8),
    ...evidenceFromRawList(verification?.evidence, verifiedAt, 8),
    ...arr(item.changedFiles).map((file) => {
      const ref = str(file, 240);
      return ref ? { kind: "file", ref, asOf: deliveredAt } : null;
    }).filter(Boolean),
  ];
  return dedupeEvidence(out, 8);
}

function queueAutoReviewState(verification) {
  const state = str(verification?.state, 60) || null;
  const nodeId = str(verification?.nodeId, 200) || null;
  const failed = ["failed", "dispatch_failed", "rejected"].includes(state);
  const running = !failed && (state === "dispatching" || state === "running");
  return { state, nodeId, failed, running };
}

/**
 * 0045 原生工作池逐项 WorkCard：只有 open → running → delivered → verified 是常规路径。
 * verified 即小项完成并解锁下游；delivered/verified 不产生人类验收请求。accepted 只在
 * 载体有真实真人接受回执时保留（项目/阶段终局或明确 gate）。
 * 过渡字段（priority/readyWhen/eligibleTeamIds/leaseUntil/...）不进入公开卡片。
 */
function projectQueueItemCard(raw, queue, item, ctx) {
  const c = isObj(raw) ? raw : {};
  const itemState = String(item.state || "open");
  const humanAcceptance = itemState === "accepted" ? itemHumanAccepted(item) : null;
  let state = "open";
  if (itemState === "leased" || itemState === "running") state = "running";
  else if (itemState === "delivered") state = "delivered";
  else if (itemState === "verified") state = "verified";
  else if (itemState === "accepted") state = humanAcceptance ? "accepted" : "verified";
  else if (itemState === "blocked") state = "blocked";
  else if (itemState === "released" || itemState === "stopped") state = itemState;
  const taskId = String(c.id || item.taskId || "");
  if (!taskId) return null;
  const verification = isObj(item.verification) ? item.verification : null;
  const autoReview = queueAutoReviewState(verification);
  const autoReviewNode = autoReview.nodeId ? `（节点 ${autoReview.nodeId}）` : "";
  const evidence = queueItemEvidence(item, queue, ctx);
  const gaps = [];
  if (state === "delivered" && autoReview.failed) {
    gaps.push(`已交付，但自动独立复核未通过或未能派发（${autoReview.state || "failed"}）；先查看复核证据与原因，不把 delivered 当作真人验收请求`);
  } else if (state === "delivered" && autoReview.running) {
    gaps.push(`已交付，插件已自动派出独立 verifier${autoReviewNode} 复核中（${autoReview.state}）；通过后自动记 verified 并解锁下游，无需真人接受`);
  } else if (state === "delivered") {
    gaps.push("已交付，插件自动派出独立 verifier 复核；通过后自动记 verified 并解锁下游，无需真人接受");
  }
  if (state === "blocked") gaps.push(`工作项受阻：${String(item.summary || "原因见原始交付记录").slice(0, 160)}`);
  if (state === "verified" && (!verification || !arr(verification.evidence).length)) {
    gaps.push("verified 回执缺少独立复核证据（仅保留载体状态，需 verifier 补证）");
  }
  if (itemState === "accepted" && !humanAcceptance) {
    gaps.push("载体记 accepted 但缺真人接受回执；仅按 verified 收口，不记为 accepted");
  }
  if (state === "delivered" && !evidence.length) gaps.push("交付尚无证据指针");

  const projectOwner = projectOwnerForWorkspace(campaignWorkspaceKey(c, ctx.workspaceAliases), ctx.projectOwners, ctx.workspaceAliases)
    || (isObj(c.projectOwner) ? c.projectOwner : null)
    || (isObj(c.supervisor) ? c.supervisor : null);
  let base = null;
  try {
    base = projectTaskCard(c, {
      view: {
        acceptance: isObj(c.acceptance) ? c.acceptance : null,
        category: c.category || c.blockedCategory || null,
        blockedReason: c.blockedReason || null,
        status: c.status || null,
      },
      projectOwner,
    });
  } catch {
    base = null;
  }
  // 只保留真实 pending approval/open question 或显式 awaiting-human；自动 delivery_decision 被过滤。
  const humanDecisions = realHumanDecisions(base ? base.humanDecision : null, c, state);

  const activeOwner = isObj(item.owner) ? item.owner : null;
  const fallbackOwner = isObj(base?.owner) ? { ...base.owner, kind: "session" } : (isObj(c.owner) ? c.owner : projectOwner);
  const owner = mapOwner(activeOwner ? { ...activeOwner, state: activeOwner.state || "active" } : fallbackOwner, "session");
  const sessionId = str(activeOwner?.sessionId, 200)
    || str(activeOwner?.kind === "session" ? activeOwner.id : null, 200)
    || str(c.supervisor?.sessionId, 200) || str(c.projectOwner?.sessionId, 200)
    || str(base?.owner?.sessionId, 200) || null;

  const queueBoundary = isObj(queue.boundary) ? queue.boundary : {};
  const boundary = normalizeBoundary({
    ...queueBoundary,
    writeScope: Array.isArray(item.writeScope) ? item.writeScope : queueBoundary.writeScope,
  });
  const taskEntry = taskId ? { tool: "cluster_task", args: { action: "view", taskId } } : null;
  const baseNext = normalizeNextAction(base && base.nextAction, taskId, "cluster_task");
  let nextAction;
  if (state === "accepted") {
    nextAction = {
      owner: "none", verb: "done",
      text: "真人最终接受已记录；无需重复验收。",
      ...(taskEntry ? { entry: taskEntry } : {}),
    };
  } else if (state === "verified") {
    nextAction = {
      owner: "none", verb: "done",
      text: "独立复核通过，工作项已 verified 收口并解锁下游；无需真人接受。",
      ...(taskEntry ? { entry: taskEntry } : {}),
    };
  } else if (state === "delivered") {
    nextAction = autoReview.failed
      ? {
          owner: "agent", verb: "inspect",
          text: `交付已记录（delivered），但自动独立复核未通过或未能派发（${autoReview.state || "failed"}）；先查看复核证据与原因，不把 delivered 当作真人验收请求。`,
          ...(taskEntry ? { entry: taskEntry } : {}),
        }
      : {
          owner: "agent", verb: "auto_verify",
          text: autoReview.running
            ? `交付已记录（delivered）；插件已自动派出不同于生产会话的独立 verifier${autoReviewNode} 复核中，通过后自动记 verified 并解锁下游。调用者无需手动 verify，也无需等待真人 accepted。`
            : "交付已记录（delivered）；插件会自动派出不同于生产会话的独立 verifier 复核，通过后自动记 verified 并解锁下游。调用者无需手动 verify，也无需等待真人 accepted。",
          ...(taskEntry ? { entry: taskEntry } : {}),
        };
  } else if (state === "blocked") {
    nextAction = humanDecisions.length
      ? baseNext
      : {
          owner: "agent", verb: "inspect",
          text: "工作受阻；先查看原因与证据，不把 blocked 当作真人验收请求。",
          ...(taskEntry ? { entry: taskEntry } : {}),
        };
  } else {
    nextAction = !humanDecisions.length && baseNext.owner === "human"
      ? { owner: "agent", verb: state === "running" ? "monitor" : "view", text: state === "running" ? "工作项执行中；查看成果与证据，不把自动复核当作真人决定。" : "工作项待领取；由项目负责人/Leader 按当前工作池继续调度。", ...(taskEntry ? { entry: taskEntry } : {}) }
      : baseNext;
  }

  const goal = str(item.goal, 1000) || str(c.objective || c.goal, 1000) || "未填写工作目标";
  const kind = str(item.kind, 40) || "map";
  const card = {
    taskId,
    itemId: str(item.itemId, 200) || null,
    claimId: str(item.claimId, 200) || null,
    source: "campaign",
    state,
    legacyState: itemState,
    goal,
    doneWhen: str(item.doneWhen || queue.doneWhen || c.doneWhen, 2000),
    owner,
    boundary,
    evidence,
    gaps: gaps.slice(0, 8),
    humanDecision: humanDecisions[0] || null,
    humanDecisions,
    nextAction,
    workspaceId: campaignWorkspaceKey(c, ctx.workspaceAliases),
    ...(sessionId ? { sessionId } : {}),
    title: str(item.title || item.goal || c.title || c.objective, 200) || taskId,
    text: str(item.summary || verification?.summary || "", 2000) || "",
    kind,
    ...(queue.planId ? { planId: str(queue.planId, 200) } : {}),
    ...(humanAcceptance ? { acceptedBy: humanAcceptance.acceptedBy, ...(humanAcceptance.acceptedAt ? { acceptedAt: humanAcceptance.acceptedAt } : {}) } : {}),
    ...(item.deliveredAt ? { deliveredAt: iso(item.deliveredAt, null) } : {}),
    ...(item.verifiedAt ? { verifiedAt: iso(item.verifiedAt, null) } : {}),
    ...(item.verifiedBy ? { verifiedBy: str(item.verifiedBy, 200) } : {}),
    updatedAt: iso(item.verifiedAt || item.deliveredAt || queue.updatedAt || c.updatedAt || c.finishedAt || c.createdAt, ctx.nowIso),
    createdAt: iso(c.createdAt),
  };
  return card;
}

function emptyStateCounts() {
  const byState = {};
  for (const state of WORKCARD_STATES) byState[state] = 0;
  return byState;
}

function normalizeMetric(raw) {
  if (!isObj(raw)) return null;
  const label = str(raw.label || raw.name || raw.title || raw.key, 120);
  if (!label) return null;
  const key = str(raw.key, 80) || label;
  const value = raw.value;
  if (value === undefined || value === null) return null;
  if (typeof value === "number" && !Number.isFinite(value)) return null;
  if (typeof value === "string" && !value.trim()) return null;
  if (typeof value !== "string" && typeof value !== "number") return null;
  const out = {
    key,
    label,
    value,
    unit: str(raw.unit, 30),
    asOf: iso(raw.asOf || raw.as_of || raw.at, null),
    evidence: str(raw.evidence, 240),
  };
  if (raw.workspaceId) out.workspaceId = String(raw.workspaceId);
  if (raw.projectId) out.projectId = String(raw.projectId);
  if (raw.source) out.source = str(raw.source, 60);
  return out;
}

function normalizeNorthStar(raw) {
  if (typeof raw === "string") {
    const label = str(raw, 160);
    return label ? { key: label, label, value: null, unit: null, asOf: null, evidence: null } : null;
  }
  if (!isObj(raw)) return null;
  const metric = normalizeMetric(raw);
  if (metric) return metric;
  const label = str(raw.label || raw.name || raw.title || raw.key, 160);
  if (!label) return null;
  return {
    key: str(raw.key, 80) || label,
    label,
    value: raw.value !== undefined && raw.value !== null ? raw.value : null,
    unit: str(raw.unit, 30) || null,
    asOf: iso(raw.asOf || raw.as_of || raw.at, null),
    evidence: str(raw.evidence, 240) || null,
  };
}

/** 项目卡主目标：canonical 为 1..5 项数组；旧 northStar 单值（字符串/对象）读取时迁移为 1 项。 */
function normalizeNorthStars(raw, legacy) {
  const source = raw !== undefined ? raw : legacy;
  if (Array.isArray(source)) {
    return source.map(normalizeNorthStar).filter(Boolean).slice(0, 5);
  }
  const one = normalizeNorthStar(source);
  return one ? [one] : [];
}

function normalizeFunnel(raw) {
  const top = isObj(raw) ? raw : {};
  const rawStages = Array.isArray(raw) ? raw : arr(top.stages || top.layers || top.steps || top.items);
  const topAsOf = iso(top.asOf || top.as_of || top.at, null);
  const topEvidence = str(top.evidence || top.source, 240) || null;
  const stages = [];
  for (const entry of rawStages) {
    const s = isObj(entry) ? entry : (typeof entry === "string" ? { label: entry } : null);
    if (!s) continue;
    const label = str(s.label || s.name || s.title || s.key, 120);
    if (!label) continue;
    const rawValue = s.value ?? s.count ?? s.n ?? null;
    let value = null;
    if (typeof rawValue === "number" && Number.isFinite(rawValue)) value = rawValue;
    else if (typeof rawValue === "string" && rawValue.trim()) value = rawValue.trim().slice(0, 80);
    stages.push({
      key: str(s.key || s.id || s.name, 80) || label,
      label,
      value,
      unit: str(s.unit, 30) || "",
      asOf: iso(s.asOf || s.as_of || s.at, topAsOf),
      evidence: str(s.evidence || s.source, 240) || topEvidence || "",
    });
    if (stages.length >= 12) break;
  }
  if (!stages.length) return null;
  return {
    key: str(top.key, 80) || null,
    title: str(top.title || top.name || top.label, 160) || null,
    asOf: topAsOf,
    evidence: topEvidence,
    stages,
  };
}

function normalizeFinalResult(raw, ctx) {
  if (!isObj(raw)) return null;
  const reachedRaw = raw.goalReached ?? raw.goal_reached ?? raw.reached;
  const goalReached = typeof reachedRaw === "boolean" ? reachedRaw : null;
  const outcomeMetrics = arr(raw.outcomeMetrics || raw.outcome_metrics || raw.metrics || raw.results)
    .map(normalizeMetric).filter(Boolean).slice(0, 3);
  const acceptedAt = iso(raw.acceptedAt || raw.accepted_at, null);
  // 显式结果证据若没有自己的 asOf，不拿“现在”冒充采集时间；有接受时间时才借用。
  const evidence = evidenceFromRawList(raw.evidence || raw.keyEvidence || raw.key_evidence, acceptedAt || null, 8);
  const residualRisks = arr(raw.residualRisks || raw.residual_risks || raw.risks)
    .map((item) => str(item, 300)).filter(Boolean).slice(0, 6);
  const summary = str(raw.summary, 800) || null;
  let nextAction = null;
  if (isObj(raw.nextAction)) nextAction = normalizeNextAction(raw.nextAction, null, "cluster_task");
  else if (str(raw.nextAction, 300)) nextAction = { owner: "agent", verb: "next", text: str(raw.nextAction, 300) };
  const acceptedBy = str(raw.acceptedBy || raw.accepted_by, 200) || null;
  if (goalReached === null && !outcomeMetrics.length && !evidence.length && !residualRisks.length
      && !summary && !nextAction && !acceptedBy) return null;
  return {
    goalReached,
    outcomeMetrics,
    evidence,
    residualRisks,
    ...(summary ? { summary } : {}),
    ...(nextAction ? { nextAction } : {}),
    ...(acceptedBy ? { acceptedBy } : {}),
    ...(acceptedAt ? { acceptedAt } : {}),
  };
}

export function normalizeProjectSeed(raw, ctx) {
  const p = isObj(raw) ? raw : {};
  const workspaceId = str(p.workspaceId || p.id || p.key, 300);
  const legacyNorthStar = p.northStar !== undefined ? p.northStar : p.north_star;
  return {
    workspaceId,
    workspacePath: str(p.workspacePath || p.path, 500),
    name: str(p.name || p.title, 160),
    goal: str(p.goal || p.objective, 2000),
    doneWhen: str(p.doneWhen, 2000),
    owner: isObj(p.owner) ? p.owner : null,
    stage: str(p.stage, 40),
    northStars: normalizeNorthStars(p.northStars, legacyNorthStar),
    outcomeMetrics: arr(p.outcomeMetrics || p.outcome_metrics).map(normalizeMetric).filter(Boolean).slice(0, 3),
    funnel: normalizeFunnel(p.funnel),
    finalResult: normalizeFinalResult(p.finalResult || p.final_result, ctx),
    humanDecisions: normalizeHumanDecisions(p.humanDecision || p.humanDecisions || null),
    reports: arr(p.reports).map((report) => normalizeReport(report, { source: "report" })).filter(Boolean).slice(0, 20),
  };
}

/**
 * 项目/阶段结束的简单结果卡。只认显式 finalResult，或本项目的全部工作均已
 * verified（AI 独立复核）或 accepted（真实人类最终接受）。绝不从工作数量/完成率
 * 猜“目标达成”；goalReached 只有明确布尔事实才给 true/false，否则为 null。
 */
function composeProjectFinalResult(seed, ownCards, project) {
  const acceptedCards = ownCards.filter((card) => card.state === "accepted")
    .slice().sort((a, b) => String(a.updatedAt || "").localeCompare(String(b.updatedAt || "")));
  const latestAccepted = acceptedCards[acceptedCards.length - 1] || null;
  const closed = ownCards.length > 0 && ownCards.every((card) => card.state === "verified" || card.state === "accepted");
  if (!seed && !closed && !latestAccepted) return null;
  const metrics = (arr(seed?.outcomeMetrics).length ? seed.outcomeMetrics : project.outcomeMetrics).slice(0, 3);
  const evidence = (arr(seed?.evidence).length
    ? seed.evidence
    : (latestAccepted ? latestAccepted.evidence : project.latestEvidence)).slice(0, 5);
  const acceptedBy = str(seed?.acceptedBy, 200) || str(latestAccepted?.acceptedBy, 200) || null;
  const acceptedAt = iso(seed?.acceptedAt || latestAccepted?.acceptedAt, null);
  let nextAction = seed?.nextAction || latestAccepted?.nextAction || null;
  if (!nextAction && closed) {
    nextAction = {
      owner: "agent", verb: "done",
      text: "所有工作项已独立复核收口；由项目负责人汇总结果并决定是否继续下一阶段。",
    };
  }
  return {
    goalReached: seed ? seed.goalReached : null,
    outcomeMetrics: metrics,
    evidence,
    residualRisks: arr(seed?.residualRisks).slice(0, 6),
    ...(str(seed?.summary, 800) ? { summary: str(seed.summary, 800) } : {}),
    ...(nextAction ? { nextAction } : {}),
    ...(acceptedBy ? { acceptedBy } : {}),
    ...(acceptedAt ? { acceptedAt } : {}),
  };
}

/**
 * 构建统一工作投影。永不抛错：畸形输入按空集合处理并保留原始来源计数。
 */
export function buildWorkProjection(input = {}) {
  const src = isObj(input) ? input : {};
  const nowIso = iso(src.now, new Date().toISOString());
  const parsedNow = Date.parse(nowIso);
  const workspaceAliases = buildWorkspaceAliasMap(arr(src.workspaces));
  const ctx = {
    nowIso,
    nowMs: Number.isFinite(parsedNow) ? parsedNow : Date.now(),
    projectOwners: isObj(src.projectOwners) ? src.projectOwners : null,
    workspaceAliases,
  };
  const workCards = [];
  const seenCardKeys = new Set();

  for (const raw of arr(src.campaigns)) {
    if (!isObj(raw) || !raw.id) continue;
    // 0045 原生工作池：有 workQueue 的 campaign 逐项投影，不再用一张 campaign 聚合卡
    // 掩盖每项的 delivered/verified 事实。没有工作池的旧载体才走聚合卡兼容路径。
    const queue = summarizeWorkQueue(raw);
    if (queue) {
      for (const item of queue.items) {
        const card = projectQueueItemCard(raw, queue, item, ctx);
        if (!card || !card.taskId) continue;
        const key = `${card.taskId}\u0000${card.itemId || ""}`;
        if (seenCardKeys.has(key)) continue;
        seenCardKeys.add(key);
        workCards.push(card);
      }
      continue;
    }
    const card = projectCampaignCard(raw, ctx);
    if (!card || !card.taskId) continue;
    const key = `${card.taskId}\u0000${card.itemId || ""}`;
    if (seenCardKeys.has(key)) continue;
    seenCardKeys.add(key);
    workCards.push(card);
  }

  let teamAssignments = 0;
  let reportCount = 0;
  const reportsByAssignment = new Map();
  const reportsByTeam = new Map();
  for (const report of arr(src.teamReports)) {
    if (!isObj(report)) continue;
    reportCount += 1;
    if (report.assignmentId) {
      const key = String(report.teamId || "") + "\u0000" + String(report.assignmentId);
      if (!reportsByAssignment.has(key)) reportsByAssignment.set(key, []);
      reportsByAssignment.get(key).push(report);
    } else if (report.teamId) {
      const key = String(report.teamId);
      if (!reportsByTeam.has(key)) reportsByTeam.set(key, []);
      reportsByTeam.get(key).push(report);
    }
  }
  for (const team of arr(src.teams)) {
    if (!isObj(team) || !team.id) continue;
    // 退役团队的旧 assignment 仍保留在 team state/账本里，但不进入当前工作台的在办工作计数。
    if (team.status === "retired") continue;
    const assignments = arr(team.assignments);
    assignments.forEach((assignment, index) => {
      if (!isObj(assignment) || !assignment.id) return;
      teamAssignments += 1;
      const related = reportsByAssignment.get(String(team.id) + "\u0000" + String(assignment.id)) || [];
      const isLast = index === assignments.length - 1;
      const extra = isLast ? (reportsByTeam.get(String(team.id)) || []) : [];
      const card = projectAssignmentCard(team, assignment, related.concat(extra), ctx);
      // taskId 按团队聚合（一团队一工作流），itemId 才是交办项：避免同 team 同 taskId 去重时丢项。
      workCards.push(card);
    });
  }

  let legacyCount = 0;
  for (const raw of arr(src.legacyTasks || src.legacy)) {
    if (!isObj(raw)) continue;
    legacyCount += 1;
    const card = projectLegacyCard(raw, ctx);
    if (card) workCards.push(card);
  }

  const byState = emptyStateCounts();
  const bySource = { campaign: 0, team_assignment: 0, legacy_task: 0 };
  for (const card of workCards) {
    if (!(card.state in byState)) byState[card.state] = 0;
    byState[card.state] += 1;
    bySource[card.source] = (bySource[card.source] || 0) + 1;
  }
  const activeCount = workCards.filter((card) => ACTIVE_WORK_STATES.has(card.state)).length;

  // ---------- 项目卡 ----------
  const projectMap = new Map();
  const registryById = new Map();
  for (const ws of arr(src.workspaces)) {
    if (!isObj(ws)) continue;
    const pathVal = normalizeWorkspaceIdentityKey(ws.path || ws.workspacePath || ws.rootPath);
    const id = canonicalWorkspaceIdentity(str(ws.id || ws.workspaceId || ws.key, 300) || pathVal, workspaceAliases);
    if (!id) continue;
    const title = str(ws.title || ws.name, 160);
    if (!registryById.has(id)) {
      registryById.set(id, { id, path: pathVal || null, title: title || null });
    } else {
      const record = registryById.get(id);
      if (!record.path && pathVal) record.path = pathVal;
      if (!record.title && title) record.title = title;
    }
  }
  const ensureProject = (workspaceId, workspacePath, seed = {}) => {
    const explicitId = canonicalWorkspaceIdentity(workspaceId, workspaceAliases) || null;
    const normalizedPath = normalizeWorkspaceIdentityKey(workspacePath);
    const id = explicitId || canonicalWorkspaceIdentity(normalizedPath, workspaceAliases) || "unassigned";
    const wsRecord = registryById.get(id) || null;
    if (!projectMap.has(id)) {
      const wsPath = (wsRecord && wsRecord.path) || normalizedPath || null;
      const wsTitle = wsRecord ? wsRecord.title : null;
      projectMap.set(id, {
        id: `project:${id}`,
        workspaceId: id === "unassigned" ? null : id,
        workspacePath: wsPath,
        name: seed.name || wsTitle || (wsPath ? wsPath.split("/").filter(Boolean).pop() : null) || id || "未归属工作区",
        goal: seed.goal || null,
        doneWhen: seed.doneWhen || null,
        owner: seed.owner || null,
        stage: seed.stage || null,
        northStars: [],
        // 只读派生首项，兼容旧读端；持久化只写 canonical northStars。
        northStar: null,
        outcomeMetrics: [],
        funnel: null,
        finalResult: null,
        humanDecisions: [],
        reports: [],
        activeWork: [],
        allWork: [],
        latestEvidence: [],
        counts: { total: 0, active: 0, byState: {} },
        teams: [],
        nextAction: null,
        updatedAt: null,
      });
    }
    const p = projectMap.get(id);
    if (seed.name && !p.name) p.name = seed.name;
    if (seed.goal && !p.goal) p.goal = seed.goal;
    if (seed.doneWhen && !p.doneWhen) p.doneWhen = seed.doneWhen;
    if (seed.owner && !p.owner) p.owner = seed.owner;
    if (seed.stage && !p.stage) p.stage = seed.stage;
    if (seed.workspacePath && !p.workspacePath) p.workspacePath = normalizeWorkspaceIdentityKey(seed.workspacePath);
    if (!p.workspacePath && wsRecord && wsRecord.path) p.workspacePath = wsRecord.path;
    if (arr(seed.northStars).length && !p.northStars.length) p.northStars = seed.northStars.slice(0, 5);
    p.northStar = p.northStars[0] || null; // 只读派生，不写盘
    if (arr(seed.outcomeMetrics).length && !p.outcomeMetrics.length) p.outcomeMetrics = seed.outcomeMetrics.slice(0, 3);
    if (seed.funnel && !p.funnel) p.funnel = seed.funnel;
    if (seed.finalResult && !p.finalResult) p.finalResult = seed.finalResult;
    if (arr(seed.humanDecisions).length) p.humanDecisions = normalizeHumanDecisions([...p.humanDecisions, ...seed.humanDecisions]).slice(0, 12);
    for (const report of arr(seed.reports)) {
      if (!p.reports.some((existing) => reportKey(existing) === reportKey(report))) p.reports.push(report);
    }
    return p;
  };

  for (const seedRaw of arr(src.projects)) {
    const seed = normalizeProjectSeed(seedRaw, ctx);
    if (!seed.workspaceId && !seed.workspacePath) continue;
    ensureProject(seed.workspaceId, seed.workspacePath, seed);
  }
  for (const ws of arr(src.workspaces)) {
    if (!isObj(ws)) continue;
    const pathVal = normalizeWorkspaceIdentityKey(ws.path);
    const id = canonicalWorkspaceIdentity(str(ws.id || ws.workspaceId || ws.key, 300), workspaceAliases)
      || (pathVal ? canonicalWorkspaceIdentity(pathVal, workspaceAliases) : null);
    if (!id && !pathVal) continue;
    // 只对已有项目负责人/活跃数据的项目建卡；纯空注册工作区不占首页。
    const hasPrimary = ws.primary || ws.mode === "primary";
    const hasWork = workCards.some((card) => card.workspaceId === id || (!id && pathVal));
    if (!hasPrimary && !hasWork) continue;
    const p = ensureProject(id || pathVal, pathVal, { name: str(ws.title || ws.name, 160), workspacePath: pathVal });
    if (!p.goal && isObj(ws.primary)) p.goal = str(ws.primary.objective, 2000) || p.goal;
  }
  for (const ws of arr(isObj(src.projectOwners) ? src.projectOwners.workspaces : null)) {
    if (!isObj(ws)) continue;
    const id = canonicalWorkspaceIdentity(ws.workspaceId || ws.key || ws.id, workspaceAliases);
    if (!id) continue;
    const primary = isObj(ws.primary) ? ws.primary : null;
    const seed = {
      workspacePath: str(ws.workspacePath || ws.path, 500),
      name: str(ws.name || ws.title, 160),
      goal: primary ? str(primary.objective, 2000) : null,
      // 名册里的 primary 常只有 sessionId，没有可读姓名；项目卡沿用旧的职责标签，
      // 不把 sessionId 当负责人显示名（归并路径/UUID 后曾吞掉 sponsor fallback 的“项目负责人”）。
      owner: primary ? mapOwner({
        kind: "session",
        id: primary.sessionId,
        name: primary.name || primary.agentName || "项目负责人",
        state: primary.state,
      }, "session") : null,
    };
    const hasAny = Boolean(primary) || workCards.some((card) => card.workspaceId === id);
    const teamsHere = arr(src.teams).some((team) => isObj(team)
      && canonicalWorkspaceIdentity(team.workspaceId, workspaceAliases) === id
      && team.status !== "retired");
    if (!hasAny && !teamsHere) continue;
    ensureProject(id, seed.workspacePath, seed);
  }
  for (const card of workCards) {
    const p = ensureProject(card.workspaceId, null, {});
    p.counts.total += 1;
    if (ACTIVE_WORK_STATES.has(card.state)) p.counts.active += 1;
    p.counts.byState[card.state] = (p.counts.byState[card.state] || 0) + 1;
    if (ACTIVE_WORK_STATES.has(card.state) && p.activeWork.length < 24) p.activeWork.push(card);
    p.allWork.push(card);
    for (const decision of card.humanDecisions) {
      if (p.humanDecisions.length >= 12) break;
      if (p.humanDecisions.some((item) => item.kind === decision.kind && item.id === decision.id && item.text === decision.text)) continue;
      p.humanDecisions.push({ ...decision, taskId: card.taskId, itemId: card.itemId });
    }
    for (const ev of card.evidence) {
      p.latestEvidence.push({ ...ev, taskId: card.taskId, itemId: card.itemId });
    }
    if (!p.updatedAt || String(card.updatedAt || "") > String(p.updatedAt)) p.updatedAt = card.updatedAt;
    // 项目目标只能来自项目/项目负责人声明（projectOwners.primary.objective 或 seed）；不得拿单个任务的目标冒充项目目标。
  }

  // 报告是正文列表（默认在工作台折叠区按需回读），不是指标别名。
  // 只接受有界字段：id/kind/简短正文/时间/归属，不把整份报告对象透传到面板。
  const addProjectReport = (workspaceId, raw, fallback) => {
    const ws = canonicalWorkspaceIdentity(workspaceId, workspaceAliases);
    if (!ws) return;
    const report = normalizeReport(raw, fallback);
    if (!report) return;
    const p = ensureProject(ws, null, {});
    if (p.reports.some((existing) => reportKey(existing) === reportKey(report))) return;
    p.reports.push(report);
  };
  for (const campaign of arr(src.campaigns)) {
    if (!isObj(campaign)) continue;
    for (const report of arr(campaign.reports)) {
      addProjectReport(campaignWorkspaceKey(campaign, workspaceAliases), report, {
        source: "campaign", taskId: str(campaign.id, 200), at: campaign.updatedAt,
      });
    }
  }
  const teamInfo = new Map(arr(src.teams).filter(isObj)
    .map((team) => [String(team.id || ""), team]));
  for (const report of arr(src.teamReports)) {
    if (!isObj(report)) continue;
    const team = teamInfo.get(String(report.teamId || "")) || null;
    const ws = str(report.workspaceId, 300) || str(team && team.workspaceId, 300) || "";
    addProjectReport(ws, report, {
      source: "team_report", teamId: str(report.teamId, 200),
      teamName: str(report.teamName, 160) || str(team && team.name, 160), at: report.at,
    });
  }
  for (const report of arr(src.reports)) {
    if (!isObj(report)) continue;
    const rawProjectId = str(report.projectId, 300);
    addProjectReport(str(report.workspaceId, 300) || (rawProjectId ? rawProjectId.replace(/^project:/, "") : null), report, { source: "report" });
  }

  const metrics = arr(src.metrics || src.projectMetrics).map(normalizeMetric).filter(Boolean);
  const assignedMetrics = new Map();
  for (const metric of metrics) {
    let project = null;
    if (metric.workspaceId) {
      const wsKey = canonicalWorkspaceIdentity(String(metric.workspaceId).replace(/^project:/, ""), workspaceAliases);
      project = projectMap.get(wsKey) || null;
    }
    if (!project && metric.projectId) {
      const projectKey = canonicalWorkspaceIdentity(String(metric.projectId).replace(/^project:/, ""), workspaceAliases);
      project = projectMap.get(projectKey) || null;
    }
    if (!project && projectMap.size === 1) project = [...projectMap.values()][0];
    if (!project) continue;
    if (!assignedMetrics.has(project.id)) assignedMetrics.set(project.id, []);
    const list = assignedMetrics.get(project.id);
    if (list.length < 3) list.push(metric);
  }
  for (const p of projectMap.values()) {
    // 项目初始固化的关键指标优先；工作汇报/引擎指标只在剩余名额中补充，永不覆盖 or 构造。
    const mergedMetrics = [];
    const seenMetricKeys = new Set();
    for (const metric of [...arr(p.outcomeMetrics), ...(assignedMetrics.get(p.id) || [])]) {
      const key = String(metric.key || metric.label || "");
      if (!key || seenMetricKeys.has(key)) continue;
      seenMetricKeys.add(key);
      mergedMetrics.push(metric);
      if (mergedMetrics.length >= 3) break;
    }
    p.outcomeMetrics = mergedMetrics.slice(0, 3);
    p.reports = p.reports.slice().sort((a, b) => String(b.at || "").localeCompare(String(a.at || ""))).slice(0, 20);
    p.latestEvidence = dedupeEvidence(p.latestEvidence, 5);
    p.latestEvidence.sort((a, b) => String(b.asOf || "").localeCompare(String(a.asOf || "")));
    for (const team of arr(src.teams)) {
      if (!isObj(team)) continue;
      const teamWorkspaceId = canonicalWorkspaceIdentity(team.workspaceId, workspaceAliases);
      const projectWorkspaceId = p.id === "project:unassigned" ? "" : p.workspaceId;
      if (String(teamWorkspaceId || "") !== String(projectWorkspaceId || "")) continue;
      if (team.status === "retired") continue;
      const running = arr(team.assignments).find((a) => isObj(a) && a.state === "running") || null;
      p.teams.push({
        id: team.id,
        name: team.name,
        charter: team.charter,
        status: team.status,
        maxWorkers: team.maxWorkers,
        leaderName: team.leader?.name || null,
        leaderSessionId: team.leader?.sessionId || null,
        runningAssignmentId: running ? running.id : null,
        assignmentCount: arr(team.assignments).length,
        updatedAt: iso(team.updatedAt),
      });
    }
    if (!p.owner && p.teams.length) {
      const team = arr(src.teams).find((t) => isObj(t) && t.id === p.teams[0].id);
      const sponsor = team && team.sponsorSessionId ? str(team.sponsorSessionId, 200) : null;
      if (sponsor) p.owner = { kind: "session", id: sponsor, name: "项目负责人", state: "active" };
    }
    if (!p.updatedAt) {
      const latest = p.latestEvidence.map((ev) => ev.asOf).filter(Boolean).sort().pop();
      p.updatedAt = latest || null;
    }
    const closed = p.allWork.length > 0 && p.allWork.every((card) => card.state === "verified" || card.state === "accepted");
    p.finalResult = composeProjectFinalResult(p.finalResult, p.allWork, p);
    const blockedCards = p.activeWork.filter((w) => w.state === "blocked");
    const deliveredCards = p.activeWork.filter((w) => w.state === "delivered");
    if (p.humanDecisions.length) {
      p.stage = p.stage || "待真人决定";
      p.nextAction = { owner: "human", verb: "decide", text: p.humanDecisions[0].text, entry: p.humanDecisions[0].taskId ? { tool: "cluster_task", args: { action: "view", taskId: p.humanDecisions[0].taskId } } : null };
    } else if (blockedCards.length) {
      p.stage = p.stage || "有受阻工作";
      p.nextAction = { owner: "agent", verb: "inspect", text: blockedCards[0].gaps[0] || "查看受阻原因与证据。", entry: blockedCards[0].nextAction?.entry || null };
    } else if (deliveredCards.length) {
      const autoVerifyCard = deliveredCards.find((card) => card.nextAction?.verb === "auto_verify") || null;
      if (autoVerifyCard) {
        p.stage = p.stage || "自动复核中";
        p.nextAction = { owner: "agent", verb: "auto_verify", text: autoVerifyCard.nextAction.text, entry: autoVerifyCard.nextAction.entry || null };
      } else {
        p.stage = p.stage || "待独立复核";
        p.nextAction = { owner: "agent", verb: "inspect", text: "有交付尚无独立复核回执；查看交付证据与现有复核状态，不把 delivered 当作真人验收请求。", entry: deliveredCards[0].nextAction?.entry || null };
      }
    } else if (p.activeWork.length) {
      p.stage = p.stage || "进行中";
      const first = p.activeWork[0];
      p.nextAction = { owner: first.nextAction?.owner || "agent", verb: first.nextAction?.verb || "view", text: first.nextAction?.text || "查看进行中工作。", entry: first.nextAction?.entry || null };
    } else if (closed) {
      p.stage = p.stage || "已完成";
      p.nextAction = p.finalResult?.nextAction || { owner: "agent", verb: "done", text: "工作项均已独立复核收口；由项目负责人汇总结果并决定是否继续下一阶段。" };
    } else {
      p.stage = p.stage || "空闲";
      p.nextAction = { owner: "agent", verb: "harden", text: "暂无进行中工作；由项目负责人确定下一目标或补充有界工作。", entry: { tool: "cluster_task", args: { action: "start" } } };
    }
  }

  const projects = [...projectMap.values()];
  const stateCounts = { ...byState };
  return {
    version: WORK_PROJECTION_VERSION,
    generatedAt: nowIso,
    workCards,
    tasks: workCards,
    projects,
    counts: {
      total: workCards.length,
      active: activeCount,
      byState: stateCounts,
      bySource,
      teams: arr(src.teams).filter((t) => isObj(t) && t.status !== "retired").length,
      projects: projects.length,
      humanDecisions: workCards.reduce((sum, card) => sum + card.humanDecisions.length, 0),
    },
    sources: {
      campaigns: arr(src.campaigns).filter((item) => isObj(item) && item.id).length,
      teamAssignments,
      legacyTasks: legacyCount,
      teamReports: reportCount,
      metrics: metrics.length,
    },
  };
}

/**
 * 项目工作台专用的展示过滤：按面板隐藏表剔除项目卡及其归属 workCards，并把卡片上
 * 可见汇总重算到与列表一致。只复制返回新的投影，不触碰输入或任何业务载体。
 * 调用前已校验隐藏键；空隐藏表按引用原样返回，保证默认输出不变。
 */
export function excludeHiddenProjects(projection, hiddenProjects, workspaces = null) {
  if (!isObj(projection) || !Array.isArray(projection.projects)) return projection;
  const hidden = isObj(hiddenProjects) ? hiddenProjects : {};
  const rawHiddenIds = Object.keys(hidden);
  if (rawHiddenIds.length === 0) return projection;
  let aliasMap = null;
  if (workspaces instanceof Map) aliasMap = workspaces;
  else if (Array.isArray(workspaces) || isObj(workspaces)) aliasMap = buildWorkspaceAliasMap(workspaces);
  const hiddenIds = new Set();
  for (const key of rawHiddenIds) {
    if (aliasMap && key.startsWith("project:")) {
      const suffix = key.slice("project:".length);
      const canonical = canonicalWorkspaceIdentity(suffix, aliasMap);
      hiddenIds.add(`project:${canonical !== null ? canonical : suffix}`);
    } else {
      hiddenIds.add(key);
    }
  }
  if (hiddenIds.size === 0) return projection;
  const projectIdentityKey = (rawId) => {
    const raw = String(rawId || "");
    if (!aliasMap || !raw.startsWith("project:")) return raw;
    const suffix = raw.slice("project:".length);
    const canonical = canonicalWorkspaceIdentity(suffix, aliasMap);
    return `project:${canonical !== null ? canonical : suffix}`;
  };
  const hiddenProjectCards = projection.projects.filter((project) => hiddenIds.has(projectIdentityKey(project.id)));
  const projects = projection.projects.filter((project) => !hiddenIds.has(projectIdentityKey(project.id)));
  const workCards = arr(projection.workCards).filter((card) => {
    if (!isObj(card)) return false;
    const rawKey = String(card.workspaceId || "").trim() || "unassigned";
    const canonicalKey = aliasMap ? (canonicalWorkspaceIdentity(rawKey, aliasMap) || rawKey) : rawKey;
    const key = canonicalKey;
    return !hiddenIds.has(`project:${key}`);
  });
  const byState = emptyStateCounts();
  const bySource = { campaign: 0, team_assignment: 0, legacy_task: 0 };
  let active = 0;
  let humanDecisions = 0;
  for (const card of workCards) {
    const state = String(card.state || "");
    const source = String(card.source || "");
    byState[state] = (byState[state] || 0) + 1;
    bySource[source] = (bySource[source] || 0) + 1;
    if (ACTIVE_WORK_STATES.has(state)) active += 1;
    humanDecisions += arr(card.humanDecisions).length;
  }
  const teams = Math.max(0, (Number(projection.counts?.teams) || 0)
    - hiddenProjectCards.reduce((sum, project) => sum + arr(project.teams).length, 0));
  return {
    ...projection,
    workCards,
    tasks: workCards,
    projects,
    counts: {
      ...projection.counts,
      total: workCards.length,
      active,
      byState,
      bySource,
      teams,
      projects: projects.length,
      humanDecisions,
    },
  };
}

/**
 * 统一 surface 选择器：`cluster_task list/view`、S2 与其它只读 surface 应直接
 * 消费 `/api/state.workbench.workCards` 同源数组，不再从旧 carrier 二次拼字段。
 * - 默认过滤终态（verified/accepted/stopped/released），列表只保留在办与待复核；view 内部强制包含终态。
 * - 过滤只做字段匹配；调用方仍负责自身的工作区/负责人可见范围。
 */
export function selectWorkCards(projection, filter = {}) {
  if (!isObj(projection) || !Array.isArray(projection.workCards)) return [];
  const f = isObj(filter) ? filter : {};
  const includeTerminal = f.includeTerminal === true;
  return projection.workCards.filter((card) => {
    if (!isObj(card)) return false;
    if (!includeTerminal && TERMINAL_STATES.has(card.state)) return false;
    if (f.workspaceId !== undefined && f.workspaceId !== null && String(card.workspaceId || "") !== String(f.workspaceId)) return false;
    if (f.taskId !== undefined && f.taskId !== null && String(card.taskId || "") !== String(f.taskId)) return false;
    if (f.itemId !== undefined && f.itemId !== null && String(card.itemId || "") !== String(f.itemId)) return false;
    if (f.claimId !== undefined && f.claimId !== null && String(card.claimId || "") !== String(f.claimId)) return false;
    if (f.source !== undefined && f.source !== null && String(card.source || "") !== String(f.source)) return false;
    if (f.state !== undefined && f.state !== null && String(card.state || "") !== String(f.state)) return false;
    return true;
  });
}

/**
 * 单条/同 taskId 多条 WorkCard 的只读视图。返回的 workCards/tasks 与 /api/state
 * 中的卡片是同一对象形状（同一投影结果）；没有匹配时 found=false、card=null，不造占位卡。
 */
export function workCardView(projection, locator = {}) {
  if (!isObj(projection)) return null;
  const loc = isObj(locator) ? locator : {};
  const workCards = selectWorkCards(projection, {
    ...loc,
    includeTerminal: true,
  });
  return {
    version: projection.version || WORK_PROJECTION_VERSION,
    generatedAt: projection.generatedAt || null,
    found: workCards.length > 0,
    unique: workCards.length === 1,
    card: workCards.length === 1 ? workCards[0] : null,
    workCards,
    tasks: workCards,
    counts: { total: workCards.length },
  };
}
