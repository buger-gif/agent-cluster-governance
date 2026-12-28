/**
 * team-ledger.js — W82-C 真实团队只读底账（纯投影，spike）。
 *
 * 设计边界（W82 报告 §6）：
 * - 零 I/O、零定时器、零持久化、零 engine import：调用方显式喂元数据，模块只做确定性归并；
 * - 只读、pull-only：输出不含任何可执行动作，也不产生建议/评分；不判断「管理差」；
 * - 缺失值语义四态不可混：known / unknown / unavailable / notApplicable；
 * - 只取白名单字段：不复制对话正文、prompt、cwd、token、budget 等敏感/账单字段；
 * - 不把旧 campaign 里的 `node.status === "running"` 当实时在途：只有 campaign.status === "running"
 *   才算执行；其余（含 blocked/paused/awaiting-human/deferred/delivered/终态/状态未知）的 running 节点
 *   分别记为 stale 或状态未知，不进在途、不报异常；
 * - 不把离线(cold)/空闲(idle)/停机(stoodDown)/空白(blank) 当作异常；只是事实字段；
 * - sessionId 全局唯一归属：同一会话跨团队再次被引用 -> 记入 ownershipConflicts，不静默双计；
 * - `subagents.listDescendants()` 的 `activity` 是内存 attach 状态（宿主字段名 "running"），
 *   不是 agent 运行态，本模块不采用；运行态只认 sessionController.list 的 running。
 */

export const TEAM_LEDGER_KIND = "team-ledger.v1";

export const ABSENCE = Object.freeze({
  KNOWN: "known",
  UNKNOWN: "unknown",
  UNAVAILABLE: "unavailable",
  NOT_APPLICABLE: "notApplicable",
});

export const known = (value) => ({ state: ABSENCE.KNOWN, value });
export const unknown = (reason) => ({ state: ABSENCE.UNKNOWN, reason });
export const unavailable = (reason) => ({ state: ABSENCE.UNAVAILABLE, reason });
export const notApplicable = (reason) => ({ state: ABSENCE.NOT_APPLICABLE, reason });

/** 取 known 值，否则 fallback；用于渲染与计数，不用于伪造「否」。 */
export function knownValue(field, fallback = null) {
  return field && field.state === ABSENCE.KNOWN ? field.value : fallback;
}

export const TERMINAL_CAMPAIGN_STATUSES = Object.freeze(["completed", "cancelled", "accepted", "rejected"]);

const TERMINAL = new Set(TERMINAL_CAMPAIGN_STATUSES);
const CAMPAIGN_BUCKET = new Map([
  ["running", "running"],
  ["planned", "planned"],
  ["listening", "listening"],
  ["awaiting-human", "awaitingHuman"],
  ["deferred", "deferred"],
  ["delivered", "awaitingAcceptance"],
  ["blocked", "blocked"],
  ["paused", "paused"],
  ["completed", "terminal"],
  ["cancelled", "terminal"],
  ["accepted", "terminal"],
  ["rejected", "terminal"],
]);
export const CAMPAIGN_BUCKETS = Object.freeze([
  "running", "planned", "listening", "awaitingHuman", "deferred",
  "awaitingAcceptance", "blocked", "paused", "terminal", "statusUnknown",
]);
const ACK_STATES_KNOWN = new Set(["unacked", "acked", "superseded", "gate-blocked"]);

/** 每条团队最多输出的成员行默认值/上限。 */
export const DEFAULT_MAX_MEMBERS_PER_TEAM = 24;
export const MAX_MEMBERS_PER_TEAM_LIMIT = 200;

function toMs(value) {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value) {
    const ms = Date.parse(value);
    if (Number.isFinite(ms)) return ms;
  }
  return null;
}

function isoOf(value) {
  const ms = toMs(value);
  return ms === null ? null : new Date(ms).toISOString();
}

function boolField(value) {
  return typeof value === "boolean" ? value : null;
}

function clampInt(value, fallback, min, max) {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(value)));
}

/** 文本白名单清洗：控制字符（含换行/制表）→ 空格，折叠空白，限长。 */
function cleanText(value, max = 80) {
  if (typeof value !== "string") return null;
  const text = value
    .replace(/[\u0000-\u001f\u007f-\u009f]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!text) return null;
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

/** 绝对/用户路径样式的字符串一律不当 workspaceId（只认显式不透明 id）。 */
function looksLikePath(value) {
  if (typeof value !== "string" || !value) return false;
  return value.startsWith("/") || value.startsWith("~") || value.startsWith(".")
    || /^[A-Za-z]:[\\/]/.test(value) || value.includes("\\");
}

/**
 * 工作区归属与宿主 `engine.workspaceIdOf` 一致：显式顶层 `campaign.workspaceId` 优先，其次 `workspace.id`；
 * 两者都拒绝路径样式值。**绝不回退 workspace.path**；只有路径时归 unbound（workspaceId=null）。
 */
function campaignWorkspaceId(campaign) {
  if (!campaign || typeof campaign !== "object") return null;
  for (const candidate of [campaign.workspaceId, campaign.workspace?.id]) {
    if (typeof candidate === "string" && candidate && !looksLikePath(candidate)) return candidate;
  }
  return null;
}

/** 只保留白名单字段的 session 行；cwd/projections(标题) 等一律不复制。 */
function normalizeSessionRow(raw) {
  if (!raw || typeof raw !== "object" || typeof raw.sessionId !== "string" || !raw.sessionId) return null;
  return {
    sessionId: raw.sessionId,
    updatedAt: toMs(raw.updatedAt),
    agentAvailable: boolField(raw.agentAvailable),
    running: boolField(raw.running),
    blank: boolField(raw.blank),
    parentSessionId: typeof raw.parentSessionId === "string" && raw.parentSessionId ? raw.parentSessionId : null,
    origin: typeof raw.origin === "string" && raw.origin ? raw.origin : null,
  };
}

function sessionPresence(row) {
  if (!row) return unknown("session_not_listed");
  if (row.agentAvailable === true) return known("attached");
  if (row.agentAvailable === false) {
    if (row.running === true) return unknown("running_contradicts_not_attached");
    return known("cold");
  }
  return unknown("agentAvailable_missing");
}

function sessionActivity(row) {
  if (!row) return unknown("session_not_listed");
  if (row.agentAvailable === false) {
    if (row.running === true) return unknown("running_contradicts_not_attached");
    return notApplicable("not_attached");
  }
  if (row.agentAvailable === null) {
    if (row.running === true) return unknown("running_without_agentAvailable");
    return unknown("agentAvailable_missing");
  }
  if (row.running === true) return known("running");
  if (row.running === false) return known("idle");
  return unknown("running_missing");
}

function projectOwnerField(projectOwner, key) {
  return projectOwner && typeof projectOwner === "object" ? projectOwner[key] : undefined;
}

/** 名册条目缺 standdown 字段 -> unknown（不静默取 false）；对象 -> true，显式 false -> false。 */
function standdownField(projectOwner) {
  if (!projectOwner || typeof projectOwner !== "object" || !Object.prototype.hasOwnProperty.call(projectOwner, "standdown")) {
    return unknown("standdown_missing");
  }
  const sd = projectOwner.standdown;
  if (sd && typeof sd === "object") return known(true);
  if (sd === false) return known(false);
  return unknown("standdown_missing");
}

function newCampaignCounts() {
  const counts = {};
  for (const bucket of CAMPAIGN_BUCKETS) counts[bucket] = 0;
  return counts;
}

function newReceiptBucket() {
  return {
    requiredAck: 0,
    unacked: 0,
    overdue: 0,
    unknownAckState: 0,
    unackedDeadlineUnknown: 0,
    deliveryFailed: 0,
    oldestUnackedAt: null,
    oldestUnackedOverdueAt: null,
  };
}

function addReportReceipt(bucket, report, nowMs) {
  if (report.requiresAck === true) {
    bucket.requiredAck += 1;
    if (report.ackState === "unacked") {
      bucket.unacked += 1;
      const at = isoOf(report.at);
      if (at && (!bucket.oldestUnackedAt || at < bucket.oldestUnackedAt)) bucket.oldestUnackedAt = at;
      const rawDeadline = report.ackDeadline;
      if (rawDeadline === undefined || rawDeadline === null) {
        bucket.unackedDeadlineUnknown += 1;
      } else {
        const deadlineMs = toMs(rawDeadline);
        if (deadlineMs === null) bucket.unackedDeadlineUnknown += 1;
        else if (deadlineMs <= nowMs) {
          bucket.overdue += 1;
          const dl = new Date(deadlineMs).toISOString();
          if (!bucket.oldestUnackedOverdueAt || dl < bucket.oldestUnackedOverdueAt) bucket.oldestUnackedOverdueAt = dl;
        }
      }
    } else if (typeof report.ackState !== "string" || !ACK_STATES_KNOWN.has(report.ackState)) {
      bucket.unknownAckState += 1;
    }
  }
  // deliveryFailed 与 requiresAck 无关：所有报告失败都计。
  if (report.deliveryState === "failed") bucket.deliveryFailed += 1;
}

/**
 * @param {object} input
 * @param {number|string} [input.now]
 * @param {Array|{items:Array,readAt?:string|number,reason?:string}} input.sessions sessionController.list 的可见会话行（不含正文）
 * @param {object|null} input.projectOwners  project-owners.json 快照 `{workspaces:{[workspaceId]:{primary,temps}}}`
 * @param {Array} [input.campaigns] 只读 campaign 快照（含 nodes/reports；这里只读白名单）
 * @param {object} [input.subagentTrees] `{[rootSessionId]: {items:[...]} | {error}}`
 * @param {object} [input.readAt] `{sessions,projectOwners,campaigns,subagents}`
 * @param {number} [input.maxMembersPerTeam] 0..MAX_MEMBERS_PER_TEAM_LIMIT（缺省 24；越界钳制）
 */
export function buildTeamLedger(input = {}) {
  const nowMs = toMs(input.now) ?? Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const readAt = input.readAt && typeof input.readAt === "object" ? input.readAt : {};

  // ---- sessions list coverage ----
  const sessionsInput = input.sessions;
  let rawRows = null;
  let sessionsReason = null;
  let sessionsReadAt = readAt.sessions ?? null;
  if (Array.isArray(sessionsInput)) rawRows = sessionsInput;
  else if (sessionsInput && typeof sessionsInput === "object" && Array.isArray(sessionsInput.items)) {
    rawRows = sessionsInput.items;
    sessionsReadAt = sessionsInput.readAt ?? sessionsReadAt;
    sessionsReason = typeof sessionsInput.reason === "string" ? sessionsInput.reason : null;
  }
  const sessionsKnown = rawRows !== null;
  const sessionRows = new Map();
  if (sessionsKnown) {
    for (const raw of rawRows) {
      const row = normalizeSessionRow(raw);
      if (row && !sessionRows.has(row.sessionId)) sessionRows.set(row.sessionId, row);
    }
  }

  const campaignsKnown = Array.isArray(input.campaigns);
  const campaigns = campaignsKnown ? input.campaigns : [];

  // ---- team shells (global ownership) ----
  const UNBOUND = "__unbound__";
  const teams = new Map();
  const ensureTeam = (workspaceId) => {
    const id = typeof workspaceId === "string" && workspaceId && !looksLikePath(workspaceId) ? workspaceId : null;
    const key = id || UNBOUND;
    if (!teams.has(key)) {
      teams.set(key, {
        key,
        workspaceId: id,
        members: [],
        memberIndex: new Map(),
        tasks: [],
        staleNodes: 0,
        unknownStatusRunningNodes: 0,
        conflictingTasks: 0,
        campaigns: newCampaignCounts(),
        receiptAcc: {
          current: newReceiptBucket(),
          history: newReceiptBucket(),
          unscoped: newReceiptBucket(),
          campaignsWithoutReports: 0,
        },
        projectOwnerEntries: [],
      });
    }
    return teams.get(key);
  };

  const globalOwner = new Map(); // sessionId -> { team, kind }
  const ownershipConflicts = [];
  const conflictSeen = new Set();
  const recordConflict = (sessionId, owner, incomingTeam, incomingKind, via) => {
    const key = `${sessionId}|${owner.team.key}|${incomingTeam.key}|${incomingKind}`;
    if (conflictSeen.has(key)) return;
    conflictSeen.add(key);
    ownershipConflicts.push({
      sessionId,
      existingWorkspaceId: owner.team.workspaceId,
      existingKind: owner.kind,
      incomingWorkspaceId: incomingTeam.workspaceId,
      incomingKind,
      via: via || null,
    });
  };

  const addMember = (team, spec, via) => {
    if (!spec || typeof spec.sessionId !== "string" || !spec.sessionId) return null;
    const owner = globalOwner.get(spec.sessionId);
    if (owner && owner.team.key !== team.key) {
      recordConflict(spec.sessionId, owner, team, spec.kind || "referenced", via);
      return null;
    }
    const existing = team.memberIndex.get(spec.sessionId);
    if (existing) {
      // 同一 session 同一团队多来源：合并字段，仍只一行、只计一次。
      if (spec.kind === "projectOwner") existing.kind = "projectOwner";
      if (spec.task && !existing.task) existing.task = spec.task;
      if (spec.role && !existing.role) existing.role = spec.role;
      if (spec.name && !existing.name) existing.name = spec.name;
      if (spec.rosterState && !existing.rosterState) existing.rosterState = spec.rosterState;
      if (spec.stoodDown && spec.kind === "projectOwner") existing.stoodDown = spec.stoodDown;
      if (spec.lastSeenAt && !existing.lastSeenAt) existing.lastSeenAt = spec.lastSeenAt;
      if (spec.lastProgressAt && !existing.lastProgressAt) existing.lastProgressAt = spec.lastProgressAt;
      if (existing.parentSessionId === null && spec.parentSessionId) existing.parentSessionId = spec.parentSessionId;
      if (existing.depth === null && Number.isInteger(spec.depth)) existing.depth = spec.depth;
      if (owner) owner.kind = existing.kind;
      return existing;
    }
    const member = {
      sessionId: spec.sessionId,
      kind: spec.kind || "referenced",
      role: spec.role || null,
      name: spec.name || null,
      parentSessionId: spec.parentSessionId || null,
      depth: Number.isInteger(spec.depth) ? spec.depth : null,
      rosterState: spec.rosterState || null,
      stoodDown: spec.stoodDown || notApplicable("not_roster_projectOwner"),
      lastSeenAt: isoOf(spec.lastSeenAt),
      lastProgressAt: isoOf(spec.lastProgressAt),
      task: spec.task || null,
    };
    team.memberIndex.set(member.sessionId, member);
    team.members.push(member);
    globalOwner.set(member.sessionId, { team, kind: member.kind });
    return member;
  };

  // ---- 项目负责人 / temp members from registry (registered first: 名册身份优先占位) ----
  const projectOwnerRegistry = input.projectOwners && typeof input.projectOwners === "object" ? input.projectOwners : null;
  if (projectOwnerRegistry && projectOwnerRegistry.workspaces && typeof projectOwnerRegistry.workspaces === "object") {
    for (const [workspaceId, entry] of Object.entries(projectOwnerRegistry.workspaces)) {
      const team = ensureTeam(workspaceId);
      if (entry && entry.primary && typeof entry.primary === "object") team.projectOwnerEntries.push({ role: "primary", projectOwner: entry.primary });
      for (const temp of Array.isArray(entry?.temps) ? entry.temps : []) {
        if (temp && typeof temp === "object") team.projectOwnerEntries.push({ role: "temp", projectOwner: temp });
      }
    }
  }
  for (const team of teams.values()) {
    for (const { role, projectOwner } of team.projectOwnerEntries) {
      addMember(team, {
        sessionId: projectOwnerField(projectOwner, "sessionId"),
        kind: "projectOwner",
        role,
        rosterState: typeof projectOwnerField(projectOwner, "state") === "string" ? projectOwnerField(projectOwner, "state") : null,
        stoodDown: standdownField(projectOwner),
        lastSeenAt: projectOwnerField(projectOwner, "lastSeenAt"),
        lastProgressAt: projectOwnerField(projectOwner, "lastProgressAt"),
      }, "projectOwners.registry");
    }
    delete team.projectOwnerEntries;
  }

  // ---- campaigns + node sessions + reports ----
  for (const campaign of campaigns) {
    if (!campaign || typeof campaign !== "object") continue;
    const team = ensureTeam(campaignWorkspaceId(campaign));
    const status = typeof campaign.status === "string" && campaign.status ? campaign.status : null;
    const bucket = status ? CAMPAIGN_BUCKET.get(status) : undefined;
    if (bucket) team.campaigns[bucket] += 1;
    else team.campaigns.statusUnknown += 1;
    const executing = status === "running";

    for (const refKey of ["supervisor", "owner", "singleInterface"]) {
      const ref = campaign[refKey]?.sessionId;
      if (typeof ref === "string" && ref) {
        addMember(team, {
          sessionId: ref,
          kind: refKey === "supervisor" ? "supervisor" : "referenced",
        }, `campaign.${refKey}`);
      }
    }

    const nodes = Array.isArray(campaign.nodes) ? campaign.nodes : [];
    for (const node of nodes) {
      if (!node || typeof node !== "object") continue;
      const nodeStatus = typeof node.status === "string" ? node.status : null;
      const nodeRunning = nodeStatus === "running";
      if (nodeRunning) {
        if (!executing) {
          if (!bucket) team.unknownStatusRunningNodes += 1;
          else team.staleNodes += 1;
        }
      }
      const sessionId = typeof node.sessionId === "string" && node.sessionId ? node.sessionId : null;
      const rawDeadline = node.deadlineAt;
      const deadlineState = rawDeadline === undefined
        ? notApplicable("no_deadline_field")
        : (rawDeadline === null
          ? unknown("deadline_null")
          : (toMs(rawDeadline) === null ? unknown("deadline_unparseable") : known(new Date(toMs(rawDeadline)).toISOString())));
      const task = {
        campaignId: typeof campaign.id === "string" ? campaign.id : null,
        nodeId: typeof node.id === "string" ? node.id : null,
        title: cleanText(node.title, 60),
        nodeStatus,
        campaignStatus: status,
        sessionId,
        startedAt: isoOf(node.startedAt),
        endedAt: isoOf(node.endedAt),
        deadlineAt: isoOf(rawDeadline),
        deadlineState,
      };
      const inFlight = executing && nodeRunning;
      // 有 sessionId 的节点先做全局归属：跨队冲突 -> addMember 返回 null（已记 ownershipConflicts），
      // 该节点不得进入本队 tasks/inFlight，只记 conflictingTasks；同队/无 sessionId 才照常入在途。
      let ownedByThisTeam = true;
      if (sessionId) {
        ownedByThisTeam = Boolean(addMember(team, { sessionId, kind: "managedNode", task: inFlight ? task : null }, "campaign.node"));
      }
      if (inFlight && !ownedByThisTeam) {
        team.conflictingTasks += 1;
      } else if (inFlight) {
        task.deadlineState = deadlineState;
        if (deadlineState.state === ABSENCE.KNOWN) task.overdue = known(toMs(deadlineState.value) <= nowMs);
        else if (deadlineState.state === ABSENCE.UNKNOWN) task.overdue = unknown(deadlineState.reason);
        else task.overdue = notApplicable("no_deadline");
        task.owner = sessionId ? known(sessionId) : unknown("node_session_not_assigned");
        team.tasks.push(task);
      }
    }

    if (!Array.isArray(campaign.reports)) {
      team.receiptAcc.campaignsWithoutReports += 1;
      continue;
    }
    const includeCurrent = bucket && !TERMINAL.has(status);
    const includeUnscoped = !bucket;
    for (const report of campaign.reports) {
      if (!report || typeof report !== "object") continue;
      addReportReceipt(team.receiptAcc.history, report, nowMs);
      if (includeCurrent) addReportReceipt(team.receiptAcc.current, report, nowMs);
      if (includeUnscoped) addReportReceipt(team.receiptAcc.unscoped, report, nowMs);
    }
  }

  // ---- native subagents from session list rows (global ownership, BFS) ----
  const childrenIndex = new Map();
  if (sessionsKnown) {
    for (const row of sessionRows.values()) {
      if (row.origin !== "subagent" || !row.parentSessionId) continue;
      if (!childrenIndex.has(row.parentSessionId)) childrenIndex.set(row.parentSessionId, []);
      childrenIndex.get(row.parentSessionId).push(row);
    }
  }
  const queue = [];
  const visited = new Set();
  for (const team of teams.values()) {
    for (const member of team.members) {
      if (visited.has(member.sessionId)) continue;
      visited.add(member.sessionId);
      queue.push({ team, sessionId: member.sessionId, depth: 0 });
    }
  }
  while (queue.length) {
    const { team, sessionId, depth } = queue.shift();
    const kids = childrenIndex.get(sessionId) || [];
    for (const kid of kids) {
      if (visited.has(kid.sessionId)) {
        const owner = globalOwner.get(kid.sessionId);
        if (owner && owner.team.key !== team.key) {
          recordConflict(kid.sessionId, owner, team, "nativeSubagent", "session.parentSessionId");
        }
        continue;
      }
      visited.add(kid.sessionId);
      const added = addMember(team, {
        sessionId: kid.sessionId,
        kind: "nativeSubagent",
        parentSessionId: sessionId,
        depth: depth + 1,
        lastSeenAt: kid.updatedAt,
      }, "session.parentSessionId");
      // 归属冲突未能入队的会话，其子树也不得被本队继续吞并。
      if (added) queue.push({ team, sessionId: kid.sessionId, depth: depth + 1 });
    }
  }

  // ---- subagentTrees: only valid kind:"child" rows whose parentId chain reaches the root ----
  const trees = input.subagentTrees && typeof input.subagentTrees === "object" && !Array.isArray(input.subagentTrees)
    ? input.subagentTrees
    : null;
  const treeViews = [];
  if (trees) {
    for (const [rootId, tree] of Object.entries(trees)) {
      const owner = globalOwner.get(rootId);
      if (!owner) {
        treeViews.push({ rootSessionId: rootId, state: "unowned_root", accepted: 0, rejected: 0, skippedNonChild: 0 });
        continue;
      }
      if (tree && typeof tree === "object" && tree.error !== undefined) {
        // 只记稳定错误码：不保留/回显 tree.error 原文（可能夹带真实路径或内部信息）。
        treeViews.push({
          rootSessionId: rootId,
          state: "error",
          error: "tree_error",
          accepted: 0, rejected: 0, skippedNonChild: 0,
        });
        continue;
      }
      const items = tree && Array.isArray(tree.items) ? tree.items : null;
      if (!items) {
        treeViews.push({ rootSessionId: rootId, state: "error", error: "items_missing", accepted: 0, rejected: 0, skippedNonChild: 0 });
        continue;
      }
      if (items.length === 0) {
        // 空目录不等于「确认没有子代理」：单独标 empty，不并进 known 完整覆盖。
        treeViews.push({ rootSessionId: rootId, state: "empty", accepted: 0, rejected: 0, skippedNonChild: 0 });
        continue;
      }
      const childById = new Map();
      let skippedNonChild = 0;
      let rejected = 0;
      for (const item of items) {
        if (!item || typeof item !== "object" || item.kind !== "child") { skippedNonChild += 1; continue; }
        if (typeof item.id !== "string" || !item.id || typeof item.parentId !== "string" || !item.parentId) { rejected += 1; continue; }
        if (!childById.has(item.id)) childById.set(item.id, item);
      }
      let accepted = 0;
      for (const item of childById.values()) {
        // parentId 链必须能连回该 tree 的 root；外来 parent / 环 / 断链都不收。
        let cursor = item.parentId;
        let reaches = false;
        const seen = new Set([item.id]);
        for (let steps = 0; cursor && steps < 64; steps += 1) {
          if (cursor === rootId) { reaches = true; break; }
          if (seen.has(cursor)) break;
          seen.add(cursor);
          const parent = childById.get(cursor);
          cursor = parent ? parent.parentId : null;
        }
        if (!reaches) { rejected += 1; continue; }
        const added = addMember(owner.team, {
          sessionId: item.id,
          kind: "nativeSubagent",
          parentSessionId: item.parentId,
          depth: Number.isInteger(item.depth) ? item.depth : null,
          name: cleanText(item.name, 60),
        }, "subagents.listDescendants");
        if (added) accepted += 1;
      }
      treeViews.push({ rootSessionId: rootId, state: "known", accepted, rejected, skippedNonChild });
    }
  }

  // ---- sources (final; subagents depends on tree results) ----
  let subagentsSource;
  if (!trees) subagentsSource = unavailable("subagents.listDescendants not called");
  else if (treeViews.length === 0) subagentsSource = unknown("no_roots_probed");
  else {
    const probedRootIds = new Set(treeViews.map((view) => view.rootSessionId));
    subagentsSource = {
      state: ABSENCE.KNOWN,
      readAt: readAt.subagents ? isoOf(readAt.subagents) : null,
      roots: treeViews.length,
      errors: treeViews.filter((view) => view.state === "error").length,
      empty: treeViews.filter((view) => view.state === "empty").length,
      // 只对「传入的根」声明完整性：error/empty/unowned_root 都不算完整；其他已归属会话未探查另计。
      providedRootsComplete: treeViews.every((view) => view.state === "known"),
      unprobedOwnedSessions: [...globalOwner.keys()].filter((id) => !probedRootIds.has(id)).length,
    };
  }
  const sources = {
    sessions: sessionsKnown
      ? { state: ABSENCE.KNOWN, readAt: sessionsReadAt ? isoOf(sessionsReadAt) : null, rowCount: sessionRows.size }
      : unavailable(sessionsReason || "sessionController.list not provided"),
    projectOwners: projectOwnerRegistry
      ? { state: ABSENCE.KNOWN, readAt: readAt.projectOwners ? isoOf(readAt.projectOwners) : null }
      : unavailable("projectOwners registry snapshot not provided"),
    campaigns: campaignsKnown
      ? { state: ABSENCE.KNOWN, readAt: readAt.campaigns ? isoOf(readAt.campaigns) : null, count: campaigns.length }
      : unavailable("campaign snapshots not provided"),
    subagents: subagentsSource,
  };

  // ---- project each member to a value-semantic row ----
  const maxMembers = clampInt(input.maxMembersPerTeam, DEFAULT_MAX_MEMBERS_PER_TEAM, 0, MAX_MEMBERS_PER_TEAM_LIMIT);
  const teamViews = [];
  const unattached = [];
  for (const team of teams.values()) {
    team.members.sort((a, b) => {
      const order = { projectOwner: 0, supervisor: 1, managedNode: 2, nativeSubagent: 3, referenced: 4 };
      return (order[a.kind] ?? 9) - (order[b.kind] ?? 9);
    });
    const counts = {
      members: team.members.length,
      attachedRunning: 0, attachedIdle: 0, cold: 0, presenceUnknown: 0, contradictoryStates: 0,
      subagents: 0, managedNodes: 0, projectOwner: 0, stoodDown: 0, stoodDownUnknown: 0,
      inFlight: campaignsKnown ? team.tasks.length : null,
      staleRunningNodes: campaignsKnown ? team.staleNodes : null,
      runningNodesUnknownStatus: campaignsKnown ? team.unknownStatusRunningNodes : null,
      conflictingTasks: campaignsKnown ? team.conflictingTasks : null,
    };
    const rows = [];
    for (const member of team.members) {
      const row = sessionsKnown ? sessionRows.get(member.sessionId) : null;
      const presence = sessionsKnown ? sessionPresence(row) : unknown("sessions_list_unavailable");
      const activity = sessionsKnown ? sessionActivity(row) : unknown("sessions_list_unavailable");
      const contradictory = presence.state === ABSENCE.UNKNOWN
        && (presence.reason === "running_contradicts_not_attached" || presence.reason === "agentAvailable_missing" && row?.running === true);
      if (contradictory) counts.contradictoryStates += 1;
      else if (presence.state === ABSENCE.KNOWN) {
        if (presence.value === "cold") counts.cold += 1;
        else if (activity.state === ABSENCE.KNOWN && activity.value === "running") counts.attachedRunning += 1;
        else if (activity.state === ABSENCE.KNOWN && activity.value === "idle") counts.attachedIdle += 1;
        else counts.presenceUnknown += 1;
      } else counts.presenceUnknown += 1;
      if (member.kind === "nativeSubagent") counts.subagents += 1;
      if (member.kind === "managedNode") counts.managedNodes += 1;
      if (member.kind === "projectOwner") counts.projectOwner += 1;
      if (member.kind === "projectOwner") {
        if (member.stoodDown.state === ABSENCE.KNOWN && member.stoodDown.value === true) counts.stoodDown += 1;
        else if (member.stoodDown.state === ABSENCE.UNKNOWN) counts.stoodDownUnknown += 1;
      }

      if (sessionsKnown && !row && !unattached.some((item) => item.sessionId === member.sessionId)) {
        unattached.push({ sessionId: member.sessionId, kind: member.kind, reason: "not_listed_by_host" });
      }
      rows.push({
        sessionId: member.sessionId,
        kind: member.kind,
        role: member.role,
        name: member.name,
        parentSessionId: member.parentSessionId,
        depth: member.depth,
        rosterState: member.rosterState,
        stoodDown: member.stoodDown,
        lastSeenAt: member.lastSeenAt,
        lastProgressAt: member.lastProgressAt,
        presence,
        activity,
        blank: row ? (row.blank === null ? unknown("blank_missing") : known(row.blank)) : unknown("session_not_listed"),
        lastActivityAt: row && row.updatedAt !== null ? new Date(row.updatedAt).toISOString() : null,
        task: member.task || null,
      });
    }
    const campaignsView = campaignsKnown
      ? { state: ABSENCE.KNOWN, ...team.campaigns }
      : unavailable("campaigns_snapshot_unavailable");
    const receiptsView = campaignsKnown
      ? {
        state: ABSENCE.KNOWN,
        current: team.receiptAcc.current,
        history: team.receiptAcc.history,
        unscoped: team.receiptAcc.unscoped,
        campaignsWithoutReports: team.receiptAcc.campaignsWithoutReports,
      }
      : unavailable("campaigns_snapshot_unavailable");
    teamViews.push({
      workspaceId: team.workspaceId,
      campaigns: campaignsView,
      receipts: receiptsView,
      counts,
      members: rows.slice(0, maxMembers),
      membersTruncated: Math.max(0, rows.length - maxMembers),
      tasks: team.tasks.slice(0, 20),
    });
  }

  // 未归属：主机侧 subagent 行的 parent 不在任何团队里 —— 只计数量，不暴露 cwd/标题
  let unattachedSubagents = 0;
  if (sessionsKnown) {
    const knownMembers = new Set(globalOwner.keys());
    for (const row of sessionRows.values()) {
      if (row.origin !== "subagent" || !row.parentSessionId) continue;
      let cursor = row.parentSessionId;
      let steps = 0;
      let rooted = false;
      while (cursor && steps < 32) {
        if (knownMembers.has(cursor)) { rooted = true; break; }
        const parentRow = sessionRows.get(cursor);
        cursor = parentRow ? parentRow.parentSessionId : null;
        steps += 1;
      }
      if (!rooted) unattachedSubagents += 1;
    }
  }

  return {
    kind: TEAM_LEDGER_KIND,
    generatedAt: nowIso,
    readOnly: true,
    sources,
    capabilities: {
      claims: unavailable("no_cross_session_claim_or_lease_registry"),
      unroutedMessages: unavailable("no_teamwide_message_receipt_registry"),
      queueAndPendingInput: unavailable("not_sampled_in_this_pull"),
    },
    teams: teamViews,
    ownershipConflicts: ownershipConflicts.slice(0, 40),
    ownershipConflictCount: ownershipConflicts.length,
    subagentTrees: treeViews,
    unattached: {
      referencedButNotListed: unattached.slice(0, 40),
      referencedButNotListedCount: unattached.length,
      subagentRowsWithoutKnownRoot: unattachedSubagents,
    },
    notes: [
      "只读快照；不评估管理好坏，不推断异常。",
      "在途只认 campaign.status===\"running\" 且 node.status===\"running\"；其余 running 节点按 stale/状态未知分桶。",
      "receipts.current = 非终态 campaign 的报告；receipts.history = 全部累计；receipts.unscoped = campaign 状态未知。",
      "subagents.listDescendants().activity 是 attach 状态，不作为运行态。",
    ],
  };
}

function fmtField(field) {
  if (!field || typeof field !== "object") return "-";
  if (field.state === ABSENCE.KNOWN) return String(field.value);
  return `${field.state}(${field.reason || ""})`;
}

function fmtSource(source) {
  if (!source || typeof source !== "object") return "unavailable";
  if (source.state !== ABSENCE.KNOWN) return `${source.state}(${source.reason || ""})`;
  const parts = [source.state];
  if (source.rowCount !== undefined) parts.push(`${source.rowCount} 行`);
  if (source.count !== undefined) parts.push(`${source.count} 单`);
  if (source.roots !== undefined) parts.push(`${source.roots} 根`);
  if (source.errors) parts.push(`错误 ${source.errors}`);
  if (source.empty) parts.push(`空目录 ${source.empty}`);
  if (source.readAt) parts.push(source.readAt);
  return parts.join("/");
}

function shortId(id) {
  const text = cleanText(typeof id === "string" ? id : "", 40) || "?";
  return text.length > 14 ? `${text.slice(0, 10)}…` : text;
}

function renderCampaignCounts(camp) {
  if (!camp || typeof camp !== "object" || camp.state !== ABSENCE.KNOWN) {
    return `campaign：${fmtField(camp || unavailable("campaigns_snapshot_unavailable"))}`;
  }
  return `campaign：running ${camp.running} · planned ${camp.planned} · listening ${camp.listening} · awaiting-human ${camp.awaitingHuman} · deferred ${camp.deferred} · 待验收 ${camp.awaitingAcceptance} · blocked ${camp.blocked} · paused ${camp.paused} · 终态 ${camp.terminal} · 状态未知 ${camp.statusUnknown}`;
}

function renderReceipts(rec) {
  if (!rec || typeof rec !== "object" || rec.state !== ABSENCE.KNOWN) {
    return `未收回归执：${fmtField(rec || unavailable("campaigns_snapshot_unavailable"))}`;
  }
  const c = rec.current || {};
  const h = rec.history || {};
  const u = rec.unscoped || {};
  const line1 = `  未收回执（当前未结）：requiredAck ${c.requiredAck} · unacked ${c.unacked} · 已过 ackDeadline ${c.overdue} · unknownAckState ${c.unknownAckState} · deadline未知 ${c.unackedDeadlineUnknown} · deliveryFailed ${c.deliveryFailed}${c.oldestUnackedAt ? ` · 最早 ${c.oldestUnackedAt}` : ""}`;
  const line2 = `  历史累计：requiredAck ${h.requiredAck} · unacked ${h.unacked} · overdue ${h.overdue} · unknownAckState ${h.unknownAckState} · deliveryFailed ${h.deliveryFailed} · 无 reports 的 campaign ${rec.campaignsWithoutReports || 0}${u.unacked ? ` · 状态未知单 unacked ${u.unacked}` : ""}`;
  return `${line1}\n${line2}`;
}

/** 一屏可读文本（无 DOM/无 HTML）。opts 越界会被钳制。 */
export function renderTeamLedger(ledger, options = {}) {
  if (!ledger || typeof ledger !== "object" || ledger.kind !== TEAM_LEDGER_KIND) return "（无团队底账）";
  const opts = options && typeof options === "object" ? options : {};
  const maxTeams = clampInt(opts.maxTeams, 6, 0, 50);
  const maxMembers = clampInt(opts.maxMembers, 8, 0, 100);
  const maxTasks = clampInt(opts.maxTasks, 5, 0, 50);
  const lines = [];
  lines.push(`团队只读底账 · ${ledger.generatedAt} · 只读快照`);
  const src = ledger.sources || {};
  lines.push(`来源：sessions=${fmtSource(src.sessions)} · projectOwners=${fmtSource(src.projectOwners)} · campaigns=${fmtSource(src.campaigns)} · subagents=${fmtSource(src.subagents)}`);
  lines.push("缺口：claims=unavailable · 未归口消息=unavailable · 队列/待输入=unavailable（本拉取未采样）");
  const teams = Array.isArray(ledger.teams) ? ledger.teams : [];
  if (!teams.length) lines.push("（无团队：名册为空或不可得）");
  for (const team of teams.slice(0, maxTeams)) {
    const c = team.counts || {};
    lines.push("");
    const wsLabel = cleanText(team.workspaceId, 80) || "未绑定工作区";
    lines.push(`[${wsLabel}] 成员 ${c.members}（projectOwner ${c.projectOwner} / 受管节点 ${c.managedNodes} / 原生子代理 ${c.subagents}）· 在岗运行 ${c.attachedRunning} · 空闲 ${c.attachedIdle} · cold ${c.cold} · 未知 ${c.presenceUnknown} · 矛盾态 ${c.contradictoryStates ?? 0} · 停机 ${c.stoodDown} · 停机未知 ${c.stoodDownUnknown ?? 0}`);
    lines.push(`  ${renderCampaignCounts(team.campaigns)} · 在途节点 ${c.inFlight === null ? "unknown" : c.inFlight} · 旧单残留 running ${c.staleRunningNodes === null ? "unknown" : c.staleRunningNodes} · 状态未知单 running 节点 ${c.runningNodesUnknownStatus === null ? "unknown" : c.runningNodesUnknownStatus} · 归属冲突未计入在途 ${c.conflictingTasks === null ? "unknown" : c.conflictingTasks}`);
    lines.push(renderReceipts(team.receipts));
    const shownMembers = (team.members || []).slice(0, maxMembers);
    for (const m of shownMembers) {
      const task = m.task ? ` · task=${m.task.campaignId}/${m.task.nodeId} · overdue=${fmtField(m.task.overdue)}` : "";
      const name = m.name ? ` name=${m.name}` : "";
      const sd = m.stoodDown?.state === ABSENCE.KNOWN && m.stoodDown.value === true ? " · 已停机" : "";
      lines.push(`  - ${shortId(m.sessionId)} ${m.kind}${m.role ? `/${m.role}` : ""}${name} · presence=${fmtField(m.presence)} · activity=${fmtField(m.activity)}${sd} · stoodDown=${fmtField(m.stoodDown)}${task}${m.lastActivityAt ? ` · 最近活动 ${m.lastActivityAt}` : ""}`);
    }
    const remainingMembers = Math.max(0, (c.members || 0) - shownMembers.length);
    if (remainingMembers > 0) lines.push(`  … 其余 ${remainingMembers} 名成员未展开`);
    const shownTasks = (team.tasks || []).slice(0, maxTasks);
    for (const task of shownTasks) {
      lines.push(`  · 在途 ${task.campaignId}/${task.nodeId} ${task.title || ""} owner=${fmtField(task.owner)} deadline=${fmtField(task.deadlineState)} overdue=${fmtField(task.overdue)}`);
    }
    const totalTasks = typeof c.inFlight === "number" ? c.inFlight : null;
    const remainingTasks = totalTasks === null ? 0 : Math.max(0, totalTasks - shownTasks.length);
    if (remainingTasks > 0) lines.push(`  … 其余 ${remainingTasks} 个在途任务未展开`);
  }
  if (teams.length > maxTeams) lines.push(`… 以及 ${teams.length - maxTeams} 个团队未展开`);
  const conflictCount = ledger.ownershipConflictCount || 0;
  if (conflictCount > 0) lines.push(`\n归属冲突：${conflictCount} 条（同一 sessionId 被多个团队引用；不双计，见 ownershipConflicts）`);
  const treeStates = Array.isArray(ledger.subagentTrees) ? ledger.subagentTrees : [];
  const treeProblems = treeStates.filter((t) => t.state === "error" || t.state === "empty" || t.state === "unowned_root");
  if (treeProblems.length) {
    lines.push(`subagent 目录：${treeStates.length} 根，其中 error/empty/unownedRoot ${treeProblems.length} 根（不视为完整覆盖）`);
  }
  const un = ledger.unattached || {};
  if (un.referencedButNotListedCount > 0 || un.subagentRowsWithoutKnownRoot > 0) {
    lines.push("");
    lines.push(`未归属：被引用但宿主未列出的会话 ${un.referencedButNotListedCount || 0} · 父根不在团队集合的原生子代理行 ${un.subagentRowsWithoutKnownRoot || 0}`);
  }
  return lines.join("\n");
}
