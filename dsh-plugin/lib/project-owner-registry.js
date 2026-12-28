/**
 * project-owner-registry.js — 项目负责人名册（spec 0013 §6；2026-12-16 起取消主项目负责人租约/心跳）。
 *
 * 持久文件 `project-owners.json`（示例见 0013 §13），**不进 campaign 快照**：
 *
 *   { version: 1, epoch: 12, seq: 40, counters: {...},
 *     workspaces: { "<workspaceId>": {
 *       generation: 7, epoch: 11, activeCampaignId: null,
 *       primary: { projectOwnerId, sessionId, agentName, generation, epoch, state,
 *                  charterId, objective, createdAt, lastSeenAt, lastProgressAt,
 *                  lastWakeAt, wakeMisses, tokenSpent, budget, surface },
 *       temps: [{ projectOwnerId, sessionId, parentProjectOwnerId, scope, objective, createdAt,
 *                 lastSeenAt, expiresAt, generation, epoch, state }]
 *     } } }
 *
 * 在岗语义（0013 §6，人类委托人 2026-12-16 拍板）：
 * - 同工作区同时最多 1 个 primary；已有在岗 primary（state==="active"）时再
 *   ensurePrimary → 409；primary 一经认领一直在岗，直到被 revoke、被替换或工作区
 *   被删除——没有任何时间到期/续租计时，长时间不调工具仍是在岗 primary；
 * - 旧版 project-owners.json 里的 `leaseUntil` 字段读入时忽略（既不参与在岗判定，也不再写出）；
 * - temp 仍保留显式 TTL（默认/上限 2h）：到期由 tick 移出并记 `projectOwner.temp_expired`，
 *   只记过期/计数，不会自动升为 primary；
 * - 不再产生 `projectOwner.lease_expired` / `projectOwner.promoted` / 由时间触发的 `projectOwner.absent`；
 * - ensurePrimary/claim 是 CAS：调用方可带 expectedGeneration，和当前 generation
 *   不一致即 409（两个项目负责人并发认领只有一个成功）；
 * - heartbeat 仅更新时间戳（lastSeenAt / lastProgressAt），不再续租，也不需要先调。
 *
 * 幂等：
 * - 同一 sessionId 重复 ensurePrimary → 更新 lastSeenAt 并返回 created:false（不新建、不报 409）；
 * - 同一 sessionId 重复 createTemp → 返回原临时项目负责人（created:false）；
 * - heartbeat 可重复调用，只更新时间戳；
 * - tick 可重复调用：已过期的 temp 不会二次记账。
 *
 * 时钟：构造参数 `now: () => number|Date`；文件里时间字段为 ISO，内部比较用毫秒。
 *
 * 导出（签名）：
 *   projectOwnerIdFor(sessionId) -> "projectOwner_<12hex>"
 *   new ProjectOwnerRegistry({now?, epoch?, seq?, counters?, workspaces?}) -> registry
 *   registry.ensurePrimary({workspaceId, sessionId, agentName?, projectOwnerId?, charterId?,
 *                           objective?, budget?, surface?, expectedGeneration?})
 *     -> {created, duplicate, primary, workspace, events}
 *   registry.createTemp({workspaceId, sessionId, parentProjectOwnerId?, scope?, ttlMs?,
 *                        objective?, projectOwnerId?}) -> {created, temp, events}
 *   registry.heartbeat({workspaceId, sessionId, generation?, epoch?, progress?})
 *     -> {ok, role, projectOwnerId, expiresAt?, epoch, generation}   // 只更新时间戳，不续租
 *   registry.claim({workspaceId, sessionId, expectedGeneration?, ...}) -> 同 ensurePrimary
 *   registry.tick(now?) -> {events, promoted, expired}        // promoted 恒为空数组（兼容保留）
 *   registry.revoke({workspaceId, sessionId, reason?})
 *     -> {revoked, events, generation, epoch, seq}  // primary generation+1；primary/temp 都 epoch+seq+1
 *   registry.remove({workspaceId, role, projectOwnerId?, sessionId?, now?})
 *     -> {removed, workspaceId, emptied, events}   // 只删已结束（非 active）的条目；活体 409 projectOwner_live
 *   registry.route(workspaceId) -> {mode: "primary"|"unclaimed", ...}
 *   registry.livePrimary(workspaceId) / primaryOf(workspaceId) / listWorkspaces()
 *   registry.snapshot() / toJSON() / ProjectOwnerRegistry.fromJSON(raw, {now?})
 *
 * 不负责：创建/唤醒 DSH 会话、发消息、选型（由 engine 接线）。
 */
import { canonicalJson, sha256 } from "./ledger.js";
import { normalizeLegacyRoster } from "./legacy-owner-compat.js";

/** project-owners.json 版本。 */
export const PROJECT_OWNERS_VERSION = 1;

/** 临时项目负责人的 TTL 上限：2h（0012 §6）。 */
export const TEMP_TTL_MS = 2 * 60 * 60 * 1000;

/** 名册条目状态；active 才参与唯一性判定（保留 expired 以兼容旧文件读取）。 */
export const PROJECT_OWNER_STATES = Object.freeze(["active", "expired", "revoked"]);

const PROJECT_OWNER_ERROR_STATUS = Object.freeze({
  projectOwner_invalid: 422,
  projectOwner_primary_exists: 409,
  projectOwner_fenced: 409,
  projectOwner_not_found: 404,
  projectOwner_expired: 410,
  projectOwner_live: 409,
  projectOwner_session_revoked: 403,
});

const COUNTER_KEYS = Object.freeze(["primaryCreated", "tempCreated", "promoted", "expired", "revoked", "removed"]);

/** 名册操作错误；status 与 REST 语义对齐。 */
export class ProjectOwnerRegistryError extends Error {
  constructor(code, message, details = null) {
    const status = PROJECT_OWNER_ERROR_STATUS[code];
    if (!status) throw new TypeError(`unknown ProjectOwnerRegistryError code: ${code}`);
    super(message || code);
    this.name = "ProjectOwnerRegistryError";
    this.code = code;
    this.status = status;
    if (details !== null) this.details = details;
  }
}

function invalid(field, reason) {
  return new ProjectOwnerRegistryError("projectOwner_invalid", `invalid ${field}: ${reason}`, { field, reason });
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

function parseIso(field, value, { nullable = false } = {}) {
  if (nullable && (value === null || value === undefined)) return null;
  if (typeof value !== "string" || Number.isNaN(Date.parse(value))) {
    throw invalid(field, "must be an ISO timestamp");
  }
  return new Date(Date.parse(value)).toISOString();
}

function assertNonEmptyString(field, value, maxLength = 256) {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw invalid(field, "must be a non-empty string");
  }
  if (value.length > maxLength) throw invalid(field, `must be at most ${maxLength} characters`);
  if (/[\u0000-\u001f\u007f]/.test(value)) throw invalid(field, "must not contain control characters");
  return value;
}

function optionalString(field, value, maxLength = 512) {
  if (value === null || value === undefined || value === "") return null;
  return assertNonEmptyString(field, value, maxLength);
}

function assertCount(field, value, { min = 0 } = {}) {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min) {
    throw invalid(field, `must be a safe integer >= ${min}`);
  }
  return value;
}

function assertScope(value) {
  if (value === null || value === undefined) return null;
  if (typeof value === "string") return assertNonEmptyString("scope", value, 1024);
  if (Array.isArray(value)) {
    if (value.length === 0) throw invalid("scope", "must not be empty");
    return value.map((item, index) => assertNonEmptyString(`scope[${index}]`, item, 200));
  }
  throw invalid("scope", "must be a string, string[], or null");
}

/** 会话 ID → 稳定 projectOwnerId；同一个 session 重建名册时 id 不变。 */
export function projectOwnerIdFor(sessionId) {
  const id = assertNonEmptyString("sessionId", sessionId, 200);
  return `projectOwner_${sha256(id).slice(0, 12)}`;
}

function clonePrimary(primary) {
  if (!primary) return null;
  const out = { ...primary };
  if (out.standdown) out.standdown = cloneStanddown(out.standdown);
  return out;
}

function cloneTemp(temp) {
  const out = { ...temp };
  if (out.standdown) out.standdown = cloneStanddown(out.standdown);
  return out;
}

/**
 * 项目负责人名册。单进程内存态；持久化由调用方把 snapshot() 写进 project-owners.json。
 * 所有变更同步完成，不持有 timer。
 */
export class ProjectOwnerRegistry {
  constructor({
    now = () => Date.now(),
    epoch = 0,
    seq = 0,
    counters = {},
    workspaces = {},
    logger = () => {},
  } = {}) {
    if (typeof now !== "function") throw invalid("now", "must be a function");
    this._now = now;
    this._epoch = assertCount("epoch", epoch);
    this._seq = assertCount("seq", seq);
    this._logger = logger;
    /** @type {{primaryCreated:number,tempCreated:number,promoted:number,expired:number,revoked:number,removed:number}} */
    this._counters = {};
    for (const key of COUNTER_KEYS) {
      this._counters[key] = typeof counters[key] === "number" && Number.isSafeInteger(counters[key]) && counters[key] >= 0
        ? counters[key]
        : 0;
    }
    /** @type {Map<string, object>} */
    this._workspaces = new Map();
    if (!isPlainObject(workspaces)) throw invalid("workspaces", "must be an object");
    for (const [workspaceId, raw] of Object.entries(workspaces)) {
      this._workspaces.set(assertNonEmptyString("workspaceId", workspaceId, 200), normalizeWorkspace(raw, workspaceId));
    }
    // 顶层 epoch/seq 至少覆盖已有条目的最大值，避免恢复后发出重复的 fencing 序号。
    for (const ws of this._workspaces.values()) {
      if (ws.epoch > this._epoch) this._epoch = ws.epoch;
      if (ws.primary && ws.primary.epoch > this._epoch) this._epoch = ws.primary.epoch;
      for (const temp of ws.temps) if (temp.epoch > this._epoch) this._epoch = temp.epoch;
    }
  }

  get epoch() {
    return this._epoch;
  }

  get seq() {
    return this._seq;
  }

  /** 该工作区是否已有该 session 的撤销墓碑（永久拒绝再认领 primary/temp）。 */
  isSessionRevoked(workspaceId, sessionId) {
    if (typeof workspaceId !== "string" || !workspaceId || typeof sessionId !== "string" || !sessionId) return false;
    const ws = this._workspaces.get(workspaceId);
    return Boolean(ws && Array.isArray(ws.revokedSessions) && ws.revokedSessions.some((item) => item.sessionId === sessionId));
  }

  /** 工作区记录（只读拷贝）；不存在返回 null。 */
  workspace(workspaceId) {
    const ws = this._workspaces.get(workspaceId);
    return ws ? cloneWorkspace(ws) : null;
  }

  listWorkspaces() {
    return [...this._workspaces.keys()].sort();
  }

  /** 名册里的 primary（不管 state）；没有返回 null。 */
  primaryOf(workspaceId) {
    const ws = this._workspaces.get(workspaceId);
    return ws && ws.primary ? clonePrimary(ws.primary) : null;
  }

  /**
   * 在岗 primary：只看 state==="active"（在岗直到被 revoke/替换/删除）。
   * 不读取任何时间字段：旧数据里遗留的已过期 leaseUntil、长时间没有工具调用都不影响。
   * now 参数仅为向后兼容保留，不参与判定。
   */
  livePrimary(workspaceId, _now = this._now) {
    const ws = this._workspaces.get(workspaceId);
    if (!ws || !ws.primary) return null;
    if (ws.primary.state !== "active") return null;
    return clonePrimary(ws.primary);
  }

  /**
   * 认领 primary。已有在岗 primary 且 sessionId 不同 → 409。
   * 同一 sessionId 重复调用 = 幂等确认（created:false, duplicate:true，仅刷新 lastSeenAt）。
   * 带 expectedGeneration 时做 CAS：与工作区当前 generation 不一致 → 409 fenced。
   */
  ensurePrimary({
    workspaceId,
    sessionId,
    agentName = null,
    projectOwnerId = null,
    charterId = null,
    objective = null,
    budget = null,
    surface = null,
    expectedGeneration = null,
  } = {}) {
    const wsId = assertNonEmptyString("workspaceId", workspaceId, 200);
    const sid = assertNonEmptyString("sessionId", sessionId, 200);
    const nowMs = toMs(this._now);
    const ws = this._workspaceFor(wsId);
    if (this.isSessionRevoked(wsId, sid)) {
      throw new ProjectOwnerRegistryError("projectOwner_session_revoked", `session ${sid} was revoked in workspace ${wsId}; use another session`, {
        workspaceId: wsId,
        sessionId: sid,
      });
    }
    const events = this._processWorkspace(ws, nowMs);

    if (ws.primary && ws.primary.state === "active") {
      if (ws.primary.sessionId === sid) {
        this._renew(ws.primary, nowMs);
        return {
          created: false,
          duplicate: true,
          primary: clonePrimary(ws.primary),
          workspace: wsView(ws, nowMs),
          events,
        };
      }
      throw new ProjectOwnerRegistryError(
        "projectOwner_primary_exists",
        `workspace ${wsId} already has a live primary 项目负责人`,
        {
          workspaceId: wsId,
          sessionId: ws.primary.sessionId,
          generation: ws.generation,
        },
      );
    }

    if (expectedGeneration !== null && expectedGeneration !== undefined) {
      const expected = assertCount("expectedGeneration", expectedGeneration);
      if (expected !== ws.generation) {
        throw new ProjectOwnerRegistryError("projectOwner_fenced", "primary CAS failed: generation moved", {
          workspaceId: wsId,
          expectedGeneration: expected,
          generation: ws.generation,
        });
      }
    }

    const generation = ws.generation + 1;
    const epoch = this._nextEpoch(ws);
    const primary = {
      projectOwnerId: projectOwnerId === null || projectOwnerId === undefined ? projectOwnerIdFor(sid) : assertNonEmptyString("projectOwnerId", projectOwnerId, 100),
      sessionId: sid,
      agentName: optionalString("agentName", agentName, 200),
      generation,
      epoch,
      state: "active",
      charterId: optionalString("charterId", charterId, 100),
      objective: optionalString("objective", objective, 2000),
      createdAt: iso(nowMs),
      lastSeenAt: iso(nowMs),
      lastProgressAt: iso(nowMs),
      lastWakeAt: null,
      wakeMisses: 0,
      tokenSpent: 0,
      budget: budget === null || budget === undefined ? null : assertCount("budget", budget),
      surface: optionalString("surface", surface, 100),
    };
    ws.primary = primary;
    ws.generation = generation;
    ws.epoch = epoch;
    this._counters.primaryCreated += 1;
    this._seq += 1;
    events.push({
      type: "projectOwner.primary_created",
      workspaceId: wsId,
      projectOwnerId: primary.projectOwnerId,
      sessionId: sid,
      generation,
      epoch,
      at: iso(nowMs),
    });
    return { created: true, duplicate: false, primary: clonePrimary(primary), workspace: wsView(ws, nowMs), events };
  }

  /**
   * 创建临时项目负责人：TTL 上限 2h，限 scope，只能派本区任务（scope 校验在调用方）。
   * 同一 sessionId 重复创建幂等返回原条目。
   */
  createTemp({
    workspaceId,
    sessionId,
    parentProjectOwnerId = null,
    scope = null,
    ttlMs = TEMP_TTL_MS,
    objective = null,
    projectOwnerId = null,
  } = {}) {
    const wsId = assertNonEmptyString("workspaceId", workspaceId, 200);
    const sid = assertNonEmptyString("sessionId", sessionId, 200);
    const nowMs = toMs(this._now);
    const ws = this._workspaceFor(wsId);
    if (this.isSessionRevoked(wsId, sid)) {
      throw new ProjectOwnerRegistryError("projectOwner_session_revoked", `session ${sid} was revoked in workspace ${wsId}; use another session`, {
        workspaceId: wsId,
        sessionId: sid,
      });
    }
    const events = this._processWorkspace(ws, nowMs);

    const existing = ws.temps.find((temp) => temp.sessionId === sid && temp.state === "active");
    if (existing) {
      return { created: false, duplicate: true, temp: cloneTemp(existing), workspace: wsView(ws, nowMs), events };
    }
    if (typeof ttlMs !== "number" || !Number.isSafeInteger(ttlMs) || ttlMs < 1000) {
      throw invalid("ttlMs", "must be a safe integer >= 1000");
    }
    if (ttlMs > TEMP_TTL_MS) {
      throw invalid("ttlMs", `must be <= ${TEMP_TTL_MS} (temp 项目负责人 TTL is capped at 2h)`);
    }
    const normalizedScope = assertScope(scope);
    if (parentProjectOwnerId !== null && parentProjectOwnerId !== undefined) {
      const known = (ws.primary && ws.primary.projectOwnerId === parentProjectOwnerId)
        || ws.temps.some((temp) => temp.projectOwnerId === parentProjectOwnerId);
      if (!known) throw invalid("parentProjectOwnerId", `unknown parent 项目负责人 ${parentProjectOwnerId} in workspace ${wsId}`);
    }
    const epoch = this._nextEpoch(ws);
    const temp = {
      projectOwnerId: projectOwnerId === null || projectOwnerId === undefined ? projectOwnerIdFor(sid) : assertNonEmptyString("projectOwnerId", projectOwnerId, 100),
      sessionId: sid,
      parentProjectOwnerId: optionalString("parentProjectOwnerId", parentProjectOwnerId, 100),
      scope: normalizedScope,
      objective: optionalString("objective", objective, 2000),
      createdAt: iso(nowMs),
      lastSeenAt: iso(nowMs),
      expiresAt: iso(nowMs + ttlMs),
      generation: ws.generation,
      epoch,
      state: "active",
    };
    ws.temps.push(temp);
    ws.epoch = epoch;
    this._counters.tempCreated += 1;
    this._seq += 1;
    events.push({
      type: "projectOwner.temp_created",
      workspaceId: wsId,
      projectOwnerId: temp.projectOwnerId,
      sessionId: sid,
      parentProjectOwnerId: temp.parentProjectOwnerId,
      expiresAt: temp.expiresAt,
      epoch,
      at: iso(nowMs),
    });
    return { created: true, duplicate: false, temp: cloneTemp(temp), workspace: wsView(ws, nowMs), events };
  }

  /**
   * 进度心跳：只更新 lastSeenAt（progress=true 时再更新 lastProgressAt），不再续租、
   * 不再因时间返回 410；可调可不调，不调用也一直是在岗 primary。
   * generation/epoch 不匹配 → 409 fenced（fencing 仍生效）。
   * temp 仍按 TTL：未过期但已到 expiresAt → 410 projectOwner_expired；过期被 tick 移出后 → 404。
   */
  heartbeat({ workspaceId, sessionId, generation = null, epoch = null, progress = false } = {}) {
    const wsId = assertNonEmptyString("workspaceId", workspaceId, 200);
    const sid = assertNonEmptyString("sessionId", sessionId, 200);
    const nowMs = toMs(this._now);
    const ws = this._workspaces.get(wsId);
    if (!ws) throw new ProjectOwnerRegistryError("projectOwner_not_found", `workspace ${wsId} has no 项目负责人 registry`, { workspaceId: wsId });
    const events = this._processWorkspace(ws, nowMs);

    const primary = ws.primary;
    if (primary && primary.sessionId === sid) {
      if (primary.state !== "active") {
        throw new ProjectOwnerRegistryError("projectOwner_not_found", `session ${sid} is not an active 项目负责人 of ${wsId}`, {
          workspaceId: wsId,
          sessionId: sid,
        });
      }
      this._assertFence(primary, { generation, epoch });
      this._renew(primary, nowMs, { progress });
      return {
        ok: true,
        role: "primary",
        projectOwnerId: primary.projectOwnerId,
        generation: primary.generation,
        epoch: primary.epoch,
        lastSeenAt: primary.lastSeenAt,
        events,
      };
    }
    const temp = ws.temps.find((entry) => entry.sessionId === sid && entry.state === "active");
    if (temp) {
      this._assertFence(temp, { generation, epoch });
      if (Date.parse(temp.expiresAt) <= nowMs) {
        throw new ProjectOwnerRegistryError("projectOwner_expired", "temp 项目负责人 expired; recreate", {
          workspaceId: wsId,
          expiresAt: temp.expiresAt,
        });
      }
      temp.lastSeenAt = iso(nowMs);
      return {
        ok: true,
        role: "temp",
        projectOwnerId: temp.projectOwnerId,
        generation: temp.generation,
        epoch: temp.epoch,
        expiresAt: temp.expiresAt,
        events,
      };
    }
    throw new ProjectOwnerRegistryError("projectOwner_not_found", `session ${sid} is not a 项目负责人 of ${wsId}`, {
      workspaceId: wsId,
      sessionId: sid,
    });
  }

  /** 记录一次「120s 无 tool/call」的唤醒未响应（0012 §8）。 */
  recordWakeMiss({ workspaceId, sessionId } = {}) {
    const wsId = assertNonEmptyString("workspaceId", workspaceId, 200);
    const sid = assertNonEmptyString("sessionId", sessionId, 200);
    const ws = this._workspaces.get(wsId);
    if (!ws || !ws.primary || ws.primary.sessionId !== sid) {
      throw new ProjectOwnerRegistryError("projectOwner_not_found", `session ${sid} is not the primary of ${wsId}`);
    }
    ws.primary.wakeMisses += 1;
    ws.primary.lastWakeAt = ws.primary.lastWakeAt || iso(toMs(this._now));
    return { ok: true, wakeMisses: ws.primary.wakeMisses };
  }

  /** 名册里所有 state==="active" 的条目（不判断 temp 的 expiresAt，由调用方按现有语义处理）。 */
  activeEntries() {
    const out = [];
    for (const [workspaceId, ws] of this._workspaces) {
      if (ws.primary && ws.primary.state === "active") out.push({ workspaceId, role: "primary", entry: ws.primary });
      for (const temp of ws.temps) {
        if (temp.state === "active") out.push({ workspaceId, role: "temp", entry: temp });
      }
    }
    return out;
  }

  /** W80：按精确 sessionId 找在岗项目负责人（可能多区同 session，全部返回）。 */
  findActiveBySession(sessionId) {
    const sid = assertNonEmptyString("sessionId", sessionId, 200);
    return this.activeEntries().filter(({ entry }) => entry.sessionId === sid);
  }

  /** W80：该 sessionId 是否有 active 项目负责人处于持久停机态。只读，不看 campaign。 */
  isStoodDown(sessionId) {
    if (typeof sessionId !== "string" || !sessionId) return false;
    return this.activeEntries().some(({ entry }) => entry.sessionId === sessionId && entry.standdown !== null && entry.standdown !== undefined);
  }

  /**
   * W80：给 active 项目负责人置持久 standdown（不改 state/不删 evidence）。幂等：已有
   * standdown 时原样返回，不覆盖原始证据；epoch 每次重新停机递增。
   */
  standdown({ sessionId, at = this._now, reason = null, by = {} } = {}) {
    const sid = assertNonEmptyString("sessionId", sessionId, 200);
    const hits = this.findActiveBySession(sid);
    if (hits.length === 0) throw new ProjectOwnerRegistryError("projectOwner_not_found", `session ${sid} is not an active 项目负责人`);
    const nowMs = toMs(at);
    const why = reason === null || reason === undefined || reason === "" ? null : assertNonEmptyString("standdown.reason", reason, 500);
    if (!isPlainObject(by) || by.kind !== "chairman-message") {
      throw invalid("standdown.by.kind", 'must be "chairman-message"');
    }
    const bySideSession = assertNonEmptyString("standdown.by.sessionId", by.sessionId, 200);
    if (bySideSession !== sid) throw invalid("standdown.by.sessionId", "must match the stopped 项目负责人 sessionId");
    const messageId = optionalString("standdown.by.messageId", by.messageId, 200);
    const rpcId = optionalString("standdown.by.rpcId", by.rpcId, 200);
    const textDigest = optionalString("standdown.by.textDigest", by.textDigest, 128);
    let changedAny = false;
    const entries = [];
    for (const hit of hits) {
      const entry = hit.entry;
      if (entry.standdown) {
        entries.push({ workspaceId: hit.workspaceId, role: hit.role, entry: cloneStanddownCarrier(entry), changed: false });
        continue;
      }
      const epoch = assertCount("standdownEpoch", entry.standdownEpoch ?? 0) + 1;
      entry.standdownEpoch = epoch;
      entry.standdown = {
        at: iso(nowMs),
        reason: why,
        by: { kind: "chairman-message", sessionId: by.sessionId, messageId, rpcId, textDigest },
        epoch,
        pausedCampaignIds: [],
        alreadyPausedIds: [],
        // W80 P0 纠偏：DSH schedule 没有暂停 API；不删除/不改写宿主任务，只读观察 active 相关任务。
        schedulePause: "unsupported_by_host",
        hostSchedulesRemainActive: true,
        activeHostScheduleIds: [],
        scheduleErrors: [],
        pauseErrors: [],
        suppressedReportIds: [],
      };
      changedAny = true;
      entries.push({ workspaceId: hit.workspaceId, role: hit.role, entry: cloneStanddownCarrier(entry), changed: true });
    }
    return { changed: changedAny, entries, entry: entries[0]?.entry ?? null };
  }

  /** W80：清除 standdown（恢复只清标记，不触碰 campaign/日程/报告）。幂等。 */
  clearStanddown({ sessionId } = {}) {
    const sid = assertNonEmptyString("sessionId", sessionId, 200);
    const hits = this.findActiveBySession(sid);
    const entries = [];
    let changed = false;
    for (const hit of hits) {
      if (!hit.entry.standdown) continue;
      const previous = hit.entry.standdown;
      delete hit.entry.standdown;
      changed = true;
      entries.push({ workspaceId: hit.workspaceId, role: hit.role, entry: cloneStanddownCarrier(hit.entry), previous: cloneStanddown(previous) });
    }
    return { changed, entries };
  }

  /** W80：把自动暂停/宿主日程只读观察效果并回 standdown（幂等去重，不覆盖原始证据）。 */
  recordStanddownEffects({ sessionId, pausedCampaignIds = [], alreadyPausedIds = [], activeHostScheduleIds = [], scheduleErrors = [], pauseErrors = [], suppressedReportIds = [] } = {}) {
    const sid = assertNonEmptyString("sessionId", sessionId, 200);
    const hits = this.findActiveBySession(sid);
    let changed = false;
    const entries = [];
    const pushUnique = (arr, values) => {
      let changedHere = false;
      for (const value of values) {
        if (value === null || value === undefined || arr.includes(value)) continue;
        arr.push(value);
        changedHere = true;
      }
      return changedHere;
    };
    for (const hit of hits) {
      const sd = hit.entry.standdown;
      if (!sd) continue;
      let changedHere = false;
      changedHere = pushUnique(sd.pausedCampaignIds, pausedCampaignIds) || changedHere;
      changedHere = pushUnique(sd.alreadyPausedIds, alreadyPausedIds) || changedHere;
      changedHere = pushUnique(sd.activeHostScheduleIds, activeHostScheduleIds) || changedHere;
      changedHere = pushUnique(sd.suppressedReportIds, suppressedReportIds) || changedHere;
      for (const err of Array.isArray(scheduleErrors) ? scheduleErrors : []) {
        if (!isPlainObject(err)) continue;
        const key = `${err.taskId ?? err.id ?? ""}\0${err.error ?? ""}`;
        if ((sd.scheduleErrors || []).some((e) => `${e.taskId ?? e.id ?? ""}\0${e.error ?? ""}` === key)) continue;
        sd.scheduleErrors = [...(sd.scheduleErrors || []), { taskId: optionalString("scheduleErrors.taskId", err.taskId ?? err.id, 200), error: optionalString("scheduleErrors.error", err.error, 500) || "error" }];
        changedHere = true;
      }
      for (const err of Array.isArray(pauseErrors) ? pauseErrors : []) {
        if (!isPlainObject(err)) continue;
        const key = `${err.campaignId ?? ""}\0${err.error ?? ""}`;
        if ((sd.pauseErrors || []).some((e) => `${e.campaignId ?? ""}\0${e.error ?? ""}` === key)) continue;
        sd.pauseErrors = [...(sd.pauseErrors || []), { campaignId: optionalString("pauseErrors.campaignId", err.campaignId, 200), error: optionalString("pauseErrors.error", err.error, 500) || "error" }];
        changedHere = true;
      }
      if (changedHere) {
        sd.updatedAt = iso(toMs(this._now));
        changed = true;
      }
      entries.push({ workspaceId: hit.workspaceId, role: hit.role, entry: cloneStanddownCarrier(hit.entry), changed: changedHere });
    }
    return { changed, entries };
  }

  /**
   * 到期处理：只清理 TTL 到期的 temp（移出并记 projectOwner.temp_expired）。
   * primary 不再随 tick 过期、不会被 temp 顶替：没有 projectOwner.lease_expired / projectOwner.promoted /
   * 由时间触发的 projectOwner.absent。`promoted` 字段仅为返回结构兼容恒为空数组。
   * 幂等：重复 tick 不会二次记账。
   */
  tick(now = this._now) {
    const nowMs = toMs(now);
    const events = [];
    const promoted = [];
    const expired = [];
    for (const workspaceId of this.listWorkspaces()) {
      const ws = this._workspaces.get(workspaceId);
      const wsEvents = this._processWorkspace(ws, nowMs);
      events.push(...wsEvents);
      for (const event of wsEvents) {
        if (event.type === "projectOwner.temp_expired") expired.push(event);
      }
    }
    return { events, promoted, expired };
  }

  /**
   * 显式认领：CAS 校验 generation，无在岗 primary 时创建（已有在岗 primary 且
   * sessionId 不同 → 409）。claim 给 engine 重启后重新绑定会话、或 revoke 后重新认领用。
   */
  claim({ workspaceId, sessionId, expectedGeneration = null, ...rest } = {}) {
    return this.ensurePrimary({ workspaceId, sessionId, expectedGeneration, ...rest });
  }

  /**
   * 撤销一个 primary/temp（永久停用项目负责人由人类签字触发，插件只执行）。
   * 成功必须推进本工作区 epoch 与 registry seq（primary/temp 都推进），并让事件携带
   * epoch/seq；否则两个持同一旧快照的实例可重复撤销同一名册条目并重复记 ledger。
   */
  revoke({ workspaceId, sessionId, reason = "revoked" } = {}) {
    const wsId = assertNonEmptyString("workspaceId", workspaceId, 200);
    const sid = assertNonEmptyString("sessionId", sessionId, 200);
    const nowMs = toMs(this._now);
    const ws = this._workspaces.get(wsId);
    if (!ws) throw new ProjectOwnerRegistryError("projectOwner_not_found", `workspace ${wsId} has no 项目负责人 registry`);
    const events = [];
    const why = assertNonEmptyString("reason", reason, 300);
    const recordRevoked = (removed, role) => {
      ws.revokedSessions.push({
        sessionId: sid,
        projectOwnerId: removed.projectOwnerId ?? null,
        role,
        reason: why,
        at: iso(nowMs),
        generation: ws.generation,
      });
      const epoch = this._nextEpoch(ws);
      this._seq += 1;
      events.push({
        type: "projectOwner.revoked", workspaceId: wsId, projectOwnerId: removed.projectOwnerId, sessionId: sid,
        reason: why, generation: ws.generation, epoch, seq: this._seq, at: iso(nowMs),
      });
      return { generation: ws.generation, epoch, seq: this._seq };
    };
    if (ws.primary && ws.primary.sessionId === sid) {
      const removed = { ...ws.primary, state: "revoked" };
      ws.primary = null;
      ws.generation += 1;
      this._counters.revoked += 1;
      const advanced = recordRevoked(removed, "primary");
      return { revoked: removed, events, ...advanced };
    }
    const index = ws.temps.findIndex((temp) => temp.sessionId === sid && temp.state === "active");
    if (index === -1) {
      throw new ProjectOwnerRegistryError("projectOwner_not_found", `session ${sid} is not an active 项目负责人 of ${wsId}`);
    }
    const [removed] = ws.temps.splice(index, 1);
    this._counters.revoked += 1;
    const advanced = recordRevoked(removed, "temp");
    return { revoked: { ...removed, state: "revoked" }, events, ...advanced };
  }

  /**
   * 从名册永久移除一个**已结束**的项目负责人条目（W59，人类委托人 2026-12-16 批准）：
   * - primary：只允许 state !== "active"（旧文件里遗留的 expired/revoked 记录）；活体 409 projectOwner_live；
   * - temp：state !== "active" 或 expiresAt <= now；活体 409 projectOwner_live；
   * - 命中后从 ws.primary / ws.temps 删掉，generation + 1，counters.removed + 1；
   * - 工作区删到一条记录都不剩时，整条 workspace 从名册移除（emptied:true），
   *   route() 对该区回到 unclaimed/空名册；
   * - 不触碰任何 DSH 会话、campaign 或工作区；只改名册。projectOwnerId/sessionId 至少给一个，
   *   给了哪个就按哪个精确匹配。
   */
  remove({ workspaceId, role, projectOwnerId = null, sessionId = null, now = this._now } = {}) {
    const wsId = assertNonEmptyString("workspaceId", workspaceId, 200);
    if (role !== "primary" && role !== "temp") throw invalid("role", 'must be "primary" or "temp"');
    if ((projectOwnerId === null || projectOwnerId === undefined || projectOwnerId === "") && (sessionId === null || sessionId === undefined || sessionId === "")) {
      throw invalid("projectOwnerId", "projectOwnerId or sessionId is required");
    }
    const wantProjectOwnerId = projectOwnerId === null || projectOwnerId === undefined || projectOwnerId === "" ? null : assertNonEmptyString("projectOwnerId", projectOwnerId, 200);
    const wantSessionId = sessionId === null || sessionId === undefined || sessionId === "" ? null : assertNonEmptyString("sessionId", sessionId, 200);
    const matches = (entry) => (wantProjectOwnerId === null || entry.projectOwnerId === wantProjectOwnerId)
      && (wantSessionId === null || entry.sessionId === wantSessionId);
    const nowMs = toMs(now);
    const ws = this._workspaces.get(wsId);
    if (!ws) throw new ProjectOwnerRegistryError("projectOwner_not_found", `workspace ${wsId} has no 项目负责人 registry`);
    const events = [];
    if (role === "primary") {
      if (!ws.primary || !matches(ws.primary)) {
        throw new ProjectOwnerRegistryError("projectOwner_not_found", `no matching primary 项目负责人 in ${wsId}`);
      }
      if (ws.primary.state === "active") {
        throw new ProjectOwnerRegistryError("projectOwner_live", "该项目负责人仍在岗（active），不能删除；先撤销或替换后再删");
      }
      const entry = ws.primary;
      ws.primary = null;
      ws.generation += 1;
      this._counters.removed += 1;
      const removed = { role: "primary", projectOwnerId: entry.projectOwnerId ?? null, sessionId: entry.sessionId, name: entry.agentName || entry.name || null, state: entry.state || null };
      events.push({ type: "projectOwner.removed", workspaceId: wsId, ...removed, generation: ws.generation, at: iso(nowMs) });
      const emptied = ws.primary === null && ws.temps.length === 0 && ws.revokedSessions.length === 0;
      if (emptied) this._workspaces.delete(wsId);
      return { removed, workspaceId: wsId, emptied, events };
    }
    const index = ws.temps.findIndex(matches);
    if (index === -1) throw new ProjectOwnerRegistryError("projectOwner_not_found", `no matching temp 项目负责人 in ${wsId}`);
    const entry = ws.temps[index];
    const live = entry.state === "active" && Date.parse(entry.expiresAt) > nowMs;
    if (live) throw new ProjectOwnerRegistryError("projectOwner_live", "该临时项目负责人仍在岗（未到期），不能删除；等到期或先撤销后再删");
    const [temp] = ws.temps.splice(index, 1);
    this._counters.removed += 1;
    const removed = { role: "temp", projectOwnerId: temp.projectOwnerId ?? null, sessionId: temp.sessionId, name: temp.agentName || temp.name || null, state: temp.state || null };
    events.push({ type: "projectOwner.removed", workspaceId: wsId, ...removed, generation: ws.generation, at: iso(nowMs) });
    const emptied = ws.primary === null && ws.temps.length === 0 && ws.revokedSessions.length === 0;
    if (emptied) this._workspaces.delete(wsId);
    return { removed, workspaceId: wsId, emptied, events };
  }

  /**
   * 跨区路由判定（0013 §6）：有在岗 primary（state==="active"，不看任何时间字段）
   * → 项目负责人↔项目负责人（mode:"primary"）；否则 → 待认领（mode:"unclaimed"，活着的
   * tempCandidates 仍一并列出供参考，但 temp 永不自动升为 primary）。
   * 纯查询，不改状态；不再有 "promote" 模式。
   */
  route(workspaceId) {
    const wsId = assertNonEmptyString("workspaceId", workspaceId, 200);
    const ws = this._workspaces.get(wsId);
    if (!ws) {
      return { workspaceId: wsId, mode: "unclaimed", primary: null, tempCandidates: [], generation: 0, epoch: 0 };
    }
    const nowMs = toMs(this._now);
    const live = this.livePrimary(wsId, nowMs);
    const temps = ws.temps
      .filter((temp) => temp.state === "active" && Date.parse(temp.expiresAt) > nowMs)
      .sort(compareTemps)
      .map(cloneTemp);
    if (live) {
      return { workspaceId: wsId, mode: "primary", primary: live, tempCandidates: temps, generation: ws.generation, epoch: live.epoch };
    }
    return { workspaceId: wsId, mode: "unclaimed", primary: null, tempCandidates: temps, generation: ws.generation, epoch: ws.epoch };
  }

  snapshot() {
    const workspaces = {};
    for (const workspaceId of this.listWorkspaces()) {
      const ws = this._workspaces.get(workspaceId);
      const snap = {
        generation: ws.generation,
        epoch: ws.epoch,
        activeCampaignId: ws.activeCampaignId,
        primary: clonePrimary(ws.primary),
        temps: ws.temps.map(cloneTemp),
      };
      if (Array.isArray(ws.revokedSessions) && ws.revokedSessions.length) {
        snap.revokedSessions = ws.revokedSessions.map((item) => ({ ...item }));
      }
      workspaces[workspaceId] = snap;
    }
    return {
      version: PROJECT_OWNERS_VERSION,
      epoch: this._epoch,
      seq: this._seq,
      counters: { ...this._counters },
      workspaces,
    };
  }

  toJSON() {
    return this.snapshot();
  }

  /** 从 project-owners.json 恢复；version 不支持直接拒绝，条目非法抛 projectOwner_invalid（fail-closed）。 */
  static fromJSON(raw, { now = () => Date.now(), logger = () => {} } = {}) {
    if (!isPlainObject(raw)) throw invalid("projectOwners", "must be an object");
    // 历史名册（旧字段名/旧 id 前缀）只在内存中归一；旧文件不改，写出走当前形状。
    const normalizedRaw = normalizeLegacyRoster(raw);
    const version = normalizedRaw.version ?? PROJECT_OWNERS_VERSION;
    if (version !== PROJECT_OWNERS_VERSION) throw invalid("version", `unsupported projectOwners version ${version}`);
    return new ProjectOwnerRegistry({
      now,
      logger,
      epoch: normalizedRaw.epoch ?? 0,
      seq: normalizedRaw.seq ?? 0,
      counters: normalizedRaw.counters ?? {},
      workspaces: normalizedRaw.workspaces ?? {},
    });
  }

  // ---------------------------------------------------------------------------
  // 内部：工作区处理
  // ---------------------------------------------------------------------------

  _workspaceFor(workspaceId) {
    let ws = this._workspaces.get(workspaceId);
    if (!ws) {
      ws = { generation: 0, epoch: 0, activeCampaignId: null, primary: null, temps: [], revokedSessions: [] };
      this._workspaces.set(workspaceId, ws);
    }
    return ws;
  }

  /** 分配下一个全局 fencing epoch；同步更新工作区自己的 epoch 计数。 */
  _nextEpoch(ws) {
    this._epoch += 1;
    ws.epoch = Math.max(ws.epoch, this._epoch);
    return this._epoch;
  }

  _assertFence(record, { generation = null, epoch = null }) {
    if (generation !== null && generation !== undefined && generation !== record.generation) {
      throw new ProjectOwnerRegistryError("projectOwner_fenced", "stale generation", {
        expectedGeneration: record.generation,
        gotGeneration: generation,
      });
    }
    if (epoch !== null && epoch !== undefined && epoch !== record.epoch) {
      throw new ProjectOwnerRegistryError("projectOwner_fenced", "stale epoch", {
        expectedEpoch: record.epoch,
        gotEpoch: epoch,
      });
    }
  }

  /** 只更新时间戳：不再写 leaseUntil，也不延长任何「在岗期限」。 */
  _renew(primary, nowMs, { progress = false } = {}) {
    primary.lastSeenAt = iso(nowMs);
    if (progress) primary.lastProgressAt = iso(nowMs);
  }

  /**
   * 单工作区的到期清理：只处理 temp TTL 到期（移出并记 projectOwner.temp_expired）。
   * primary 一直在岗直到被 revoke/替换/删除，不在这里因时间发生任何状态迁移。
   * 返回事件列表；调用方负责汇总。
   */
  _processWorkspace(ws, nowMs) {
    const events = [];
    const workspaceId = this._workspaceIdOf(ws);
    if (ws.temps.length > 0) {
      const alive = [];
      for (const temp of ws.temps) {
        if (temp.state !== "active") continue;
        if (Date.parse(temp.expiresAt) <= nowMs) {
          this._counters.expired += 1;
          events.push({
            type: "projectOwner.temp_expired",
            workspaceId,
            projectOwnerId: temp.projectOwnerId,
            sessionId: temp.sessionId,
            expiresAt: temp.expiresAt,
            at: iso(nowMs),
          });
          continue;
        }
        alive.push(temp);
      }
      ws.temps = alive;
    }
    return events;
  }

  _workspaceIdOf(target) {
    for (const [workspaceId, ws] of this._workspaces) {
      if (ws === target) return workspaceId;
    }
    return null;
  }
}

function compareTemps(a, b) {
  if (a.createdAt !== b.createdAt) return a.createdAt < b.createdAt ? -1 : 1;
  return a.projectOwnerId < b.projectOwnerId ? -1 : a.projectOwnerId > b.projectOwnerId ? 1 : 0;
}

function cloneWorkspace(ws) {
  const out = {
    generation: ws.generation,
    epoch: ws.epoch,
    activeCampaignId: ws.activeCampaignId,
    primary: clonePrimary(ws.primary),
    temps: ws.temps.map(cloneTemp),
  };
  if (Array.isArray(ws.revokedSessions) && ws.revokedSessions.length) {
    out.revokedSessions = ws.revokedSessions.map((item) => ({ ...item }));
  }
  return out;
}

function wsView(ws, _nowMs) {
  const out = {
    generation: ws.generation,
    epoch: ws.epoch,
    primary: clonePrimary(ws.primary),
    live: !!(ws.primary && ws.primary.state === "active"),
    temps: ws.temps.map(cloneTemp),
  };
  if (Array.isArray(ws.revokedSessions) && ws.revokedSessions.length) {
    out.revokedSessions = ws.revokedSessions.map((item) => ({ ...item }));
  }
  return out;
}

/**
 * 读盘归一：接受历史别名 `temporaries`，缺省字段补 null/0，非法结构 fail-closed。
 * 旧版 primary 可以带（已过期的）`leaseUntil`，这里忽略它，state==="active" 仍是在岗 primary。
 */
function normalizeWorkspace(raw, workspaceId) {
  if (!isPlainObject(raw)) throw invalid(`workspaces.${workspaceId}`, "must be an object");
  const generation = raw.generation === undefined ? 0 : assertCount("generation", raw.generation);
  const epoch = raw.epoch === undefined ? 0 : assertCount("epoch", raw.epoch);
  const primary = raw.primary === null || raw.primary === undefined ? null : normalizePrimary(raw.primary, `workspaces.${workspaceId}.primary`);
  const tempsRaw = raw.temps ?? raw.temporaries ?? [];
  if (!Array.isArray(tempsRaw)) throw invalid(`workspaces.${workspaceId}.temps`, "must be an array");
  const temps = tempsRaw.map((temp, index) => normalizeTemp(temp, `workspaces.${workspaceId}.temps[${index}]`));
  const activeCampaignId = optionalString("activeCampaignId", raw.activeCampaignId, 200);
  const revokedSessions = normalizeRevokedSessions(raw.revokedSessions, `workspaces.${workspaceId}.revokedSessions`);
  const maxEpoch = Math.max(epoch, primary ? primary.epoch : 0, ...temps.map((temp) => temp.epoch), 0);
  return { generation, epoch: maxEpoch, activeCampaignId, primary, temps, revokedSessions };
}

function normalizeRevokedSessions(raw, field) {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) throw invalid(field, "must be an array");
  return raw.map((entry, index) => {
    const itemField = `${field}[${index}]`;
    if (!isPlainObject(entry)) throw invalid(itemField, "must be an object");
    const role = entry.role;
    if (role !== "primary" && role !== "temp") throw invalid(`${itemField}.role`, 'must be "primary" or "temp"');
    return {
      sessionId: assertNonEmptyString(`${itemField}.sessionId`, entry.sessionId, 200),
      projectOwnerId: optionalString(`${itemField}.projectOwnerId`, entry.projectOwnerId, 100),
      role,
      reason: assertNonEmptyString(`${itemField}.reason`, entry.reason, 300),
      at: parseIso(`${itemField}.at`, entry.at),
      generation: assertCount(`${itemField}.generation`, entry.generation ?? 0),
    };
  });
}

function normalizePrimary(raw, field) {
  if (!isPlainObject(raw)) throw invalid(field, "must be an object");
  const out = {
    projectOwnerId: assertNonEmptyString(`${field}.projectOwnerId`, raw.projectOwnerId, 100),
    sessionId: assertNonEmptyString(`${field}.sessionId`, raw.sessionId, 200),
    agentName: optionalString(`${field}.agentName`, raw.agentName, 200),
    generation: assertCount(`${field}.generation`, raw.generation ?? 0),
    epoch: assertCount(`${field}.epoch`, raw.epoch ?? 0),
    state: PROJECT_OWNER_STATES.includes(raw.state) ? raw.state : "active",
    charterId: optionalString(`${field}.charterId`, raw.charterId, 100),
    objective: optionalString(`${field}.objective`, raw.objective, 2000),
    createdAt: parseIso(`${field}.createdAt`, raw.createdAt),
    lastSeenAt: parseIso(`${field}.lastSeenAt`, raw.lastSeenAt),
    lastProgressAt: parseIso(`${field}.lastProgressAt`, raw.lastProgressAt, { nullable: true }),
    lastWakeAt: parseIso(`${field}.lastWakeAt`, raw.lastWakeAt, { nullable: true }),
    wakeMisses: assertCount(`${field}.wakeMisses`, raw.wakeMisses ?? 0),
    tokenSpent: assertCount(`${field}.tokenSpent`, raw.tokenSpent ?? 0),
    budget: raw.budget === null || raw.budget === undefined ? null : assertCount(`${field}.budget`, raw.budget),
    surface: optionalString(`${field}.surface`, raw.surface, 100),
    // 旧版 `leaseUntil` 字段读入时直接忽略：既不当错误也不保留（不再参与在岗判定）。
  };
  // W80 字段只在确实停机过/有 epoch 时出现，保持旧名册快照形状与往返 digest 不变。
  if (raw.standdown !== undefined && raw.standdown !== null) out.standdown = normalizeStanddown(raw.standdown, `${field}.standdown`);
  if ((raw.standdownEpoch ?? 0) > 0) out.standdownEpoch = assertCount(`${field}.standdownEpoch`, raw.standdownEpoch);
  return out;
}

function normalizeTemp(raw, field) {
  if (!isPlainObject(raw)) throw invalid(field, "must be an object");
  const out = {
    projectOwnerId: assertNonEmptyString(`${field}.projectOwnerId`, raw.projectOwnerId, 100),
    sessionId: assertNonEmptyString(`${field}.sessionId`, raw.sessionId, 200),
    parentProjectOwnerId: optionalString(`${field}.parentProjectOwnerId`, raw.parentProjectOwnerId, 100),
    scope: raw.scope === null || raw.scope === undefined ? null : assertScope(raw.scope),
    objective: optionalString(`${field}.objective`, raw.objective, 2000),
    createdAt: parseIso(`${field}.createdAt`, raw.createdAt),
    lastSeenAt: parseIso(`${field}.lastSeenAt`, raw.lastSeenAt),
    expiresAt: parseIso(`${field}.expiresAt`, raw.expiresAt),
    generation: assertCount(`${field}.generation`, raw.generation ?? 0),
    epoch: assertCount(`${field}.epoch`, raw.epoch ?? 0),
    state: PROJECT_OWNER_STATES.includes(raw.state) ? raw.state : "active",
  };
  if (raw.standdown !== undefined && raw.standdown !== null) out.standdown = normalizeStanddown(raw.standdown, `${field}.standdown`);
  if ((raw.standdownEpoch ?? 0) > 0) out.standdownEpoch = assertCount(`${field}.standdownEpoch`, raw.standdownEpoch);
  return out;
}

function cloneStanddown(sd) {
  if (!sd || typeof sd !== "object") return null;
  return {
    ...sd,
    by: sd.by && typeof sd.by === "object" ? { ...sd.by } : sd.by,
    pausedCampaignIds: Array.isArray(sd.pausedCampaignIds) ? [...sd.pausedCampaignIds] : [],
    alreadyPausedIds: Array.isArray(sd.alreadyPausedIds) ? [...sd.alreadyPausedIds] : [],
    schedulePause: sd.schedulePause || "unsupported_by_host",
    hostSchedulesRemainActive: true,
    activeHostScheduleIds: Array.isArray(sd.activeHostScheduleIds) ? [...sd.activeHostScheduleIds] : [],
    scheduleErrors: Array.isArray(sd.scheduleErrors) ? sd.scheduleErrors.map((e) => ({ ...e })) : [],
    pauseErrors: Array.isArray(sd.pauseErrors) ? sd.pauseErrors.map((e) => ({ ...e })) : [],
    suppressedReportIds: Array.isArray(sd.suppressedReportIds) ? [...sd.suppressedReportIds] : [],
  };
}

/** 深拷贝含 standdown，避免调用方直接改到名册内部对象。 */
function cloneStanddownCarrier(entry) {
  const out = { ...entry };
  if (entry.standdown) out.standdown = cloneStanddown(entry.standdown);
  else delete out.standdown;
  return out;
}

function normalizeStanddown(raw, field) {
  if (raw === null || raw === undefined) return null;
  if (!isPlainObject(raw)) throw invalid(field, "must be an object or null");
  const byRaw = isPlainObject(raw.by) ? raw.by : {};
  if (byRaw.kind !== "chairman-message") throw invalid(`${field}.by.kind`, 'must be "chairman-message"');
  const ids = (value, name) => {
    if (value === undefined) return [];
    if (!Array.isArray(value)) throw invalid(`${field}.${name}`, "must be an array");
    return value.map((item, i) => assertNonEmptyString(`${field}.${name}[${i}]`, item, 200));
  };
  const errors = raw.scheduleErrors === undefined ? [] : raw.scheduleErrors;
  if (!Array.isArray(errors)) throw invalid(`${field}.scheduleErrors`, "must be an array");
  const pauseErrorsRaw = raw.pauseErrors === undefined ? [] : raw.pauseErrors;
  if (!Array.isArray(pauseErrorsRaw)) throw invalid(`${field}.pauseErrors`, "must be an array");
  return {
    at: parseIso(`${field}.at`, raw.at),
    reason: optionalString(`${field}.reason`, raw.reason, 500),
    by: {
      kind: "chairman-message",
      sessionId: assertNonEmptyString(`${field}.by.sessionId`, byRaw.sessionId, 200),
      messageId: optionalString(`${field}.by.messageId`, byRaw.messageId, 200),
      rpcId: optionalString(`${field}.by.rpcId`, byRaw.rpcId, 200),
      textDigest: optionalString(`${field}.by.textDigest`, byRaw.textDigest, 128),
    },
    epoch: assertCount(`${field}.epoch`, raw.epoch ?? 1, { min: 1 }),
    pausedCampaignIds: ids(raw.pausedCampaignIds, "pausedCampaignIds"),
    alreadyPausedIds: ids(raw.alreadyPausedIds, "alreadyPausedIds"),
    // 旧版不实字段 pausedScheduleIds 不再读入：W80 纠偏后不存在「插件暂停宿主日程」语义。
    schedulePause: "unsupported_by_host",
    hostSchedulesRemainActive: true,
    activeHostScheduleIds: ids(raw.activeHostScheduleIds, "activeHostScheduleIds"),
    scheduleErrors: errors.map((e, i) => ({
      taskId: optionalString(`${field}.scheduleErrors[${i}].taskId`, e?.taskId, 200),
      error: optionalString(`${field}.scheduleErrors[${i}].error`, e?.error, 500),
    })),
    pauseErrors: pauseErrorsRaw.map((e, i) => ({
      campaignId: optionalString(`${field}.pauseErrors[${i}].campaignId`, e?.campaignId, 200),
      error: optionalString(`${field}.pauseErrors[${i}].error`, e?.error, 500),
    })),
    suppressedReportIds: ids(raw.suppressedReportIds, "suppressedReportIds"),
    updatedAt: raw.updatedAt === undefined ? null : parseIso(`${field}.updatedAt`, raw.updatedAt),
  };
}

/** 规范 JSON（给账本/契约比对复用；字段排序由 canonicalJson 保证）。 */
export function projectOwnerRegistryDigest(registry) {
  const snapshot = registry && typeof registry.snapshot === "function" ? registry.snapshot() : registry;
  return sha256(canonicalJson(snapshot));
}
