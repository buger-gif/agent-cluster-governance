/**
 * team.js — 受管一阶 team lead 的纯状态机（W68）。
 *
 * 职责边界：本模块不依赖宿主、不读写文件、不发起取消或裁剪；由 runner 注入同步 restrict
 * 回调与尽力回收回调，宿主事件在 runner 根监听器里喂进来。这样团队准入、容量计数（成员
 * 上限）、治理违规、usage 汇总都可以用纯单测验证。
 *
 * 生命周期：
 *   registerLead → onHostEvent(start)* → onHostEvent(end)* → finalizeLead
 *                                        ↘ closeForLead（取消/超时/异常/dispose）
 * closeForLead 幂等；先 close 后 finalize 仍会补全 usage 并保留首次关闭时间与原因。
 * 返回的 team 原始对象仅供本模块修改，调用方只读；finalizeLead/closeForLead 返回纯 JSON 深拷贝。
 */

import { randomUUID } from "node:crypto";

/** 会令 lead 最终失败的治理违规码（未知违规也按治理违规处理，fail-closed）。 */
export const TEAM_GOVERNANCE_VIOLATIONS = Object.freeze([
  "team_size_exceeded",
  "member_surface_failed",
  "lead_closed",
  "member_id_missing",
  "member_event_missing",
  "member_roster_unavailable",
  "member_forbidden_tool",
]);

// W69 P2-6：注册表只保留有限的团队记录，超出时按插入顺序淘汰最早的「已 finalize」团队。
// 活跃（open/running）与已关闭但尚未 finalize 的团队绝不淘汰，避免破坏仍在进行的归属/收尾。
export const TEAM_RETENTION_LIMIT = 64;

export class TeamError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = "TeamError";
    this.code = code;
    this.details = details && typeof details === "object" ? details : {};
  }
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function nonEmptyString(value) {
  return typeof value === "string" && value.trim().length > 0;
}

function toIsoAt(at) {
  if (at === undefined || at === null) return new Date().toISOString();
  const date = at instanceof Date ? at : new Date(at);
  if (Number.isNaN(date.getTime())) {
    throw new TeamError("invalid_time", `非法时间戳：${String(at)}`);
  }
  return date.toISOString();
}

function tokenCount(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Math.trunc(n);
}

function zeroTokens() {
  return { input: 0, output: 0, cached: 0 };
}

/** W70-3.0 兼容：宿主四桶原始用量（uncachedInput/cacheRead/cacheWrite/output）的零值。 */
function zeroRawBuckets() {
  return { uncachedInput: 0, cacheRead: 0, cacheWrite: 0, output: 0 };
}

function addRawBuckets(a, b) {
  return {
    uncachedInput: tokenCount(a?.uncachedInput) + tokenCount(b?.uncachedInput),
    cacheRead: tokenCount(a?.cacheRead) + tokenCount(b?.cacheRead),
    cacheWrite: tokenCount(a?.cacheWrite) + tokenCount(b?.cacheWrite),
    output: tokenCount(a?.output) + tokenCount(b?.output),
  };
}

/**
 * 从 tracker snapshot 取一条会话的原始用量腿（lead 或单个成员）。
 * 只有 snapshot 带 usageRaw 且所有 assistant/message 收据均 known 时才标 known:true；
 * 旧 tracker / 注入的假 tracker 没有 usageRaw 时显式 known:false（不把未知伪装成已知）。
 */
function rawUsageLeg(snap) {
  const raw = isPlainObject(snap?.usageRaw) ? snap.usageRaw : null;
  const source = isPlainObject(raw?.buckets) ? raw.buckets : {};
  const buckets = {
    uncachedInput: tokenCount(source.uncachedInput),
    cacheRead: tokenCount(source.cacheRead),
    cacheWrite: tokenCount(source.cacheWrite),
    output: tokenCount(source.output),
  };
  const receiptCount = tokenCount(raw?.receiptCount);
  const knownCount = tokenCount(raw?.knownCount);
  const unknownCount = tokenCount(raw?.unknownCount);
  const receipts = Array.isArray(snap?.usageReceipts) ? cloneJson(snap.usageReceipts) : [];
  return {
    known: Boolean(raw) && raw.known === true && unknownCount === 0,
    buckets,
    receiptCount,
    knownCount,
    unknownCount,
    receipts,
  };
}

function sumRawUsageLegs(legs, includeReceipts = true) {
  const total = {
    known: legs.every((leg) => leg.known === true),
    buckets: zeroRawBuckets(),
    receiptCount: 0,
    knownCount: 0,
    unknownCount: 0,
    receipts: [],
  };
  for (const leg of legs) {
    total.buckets = addRawBuckets(total.buckets, leg.buckets);
    total.receiptCount += tokenCount(leg.receiptCount);
    total.knownCount += tokenCount(leg.knownCount);
    total.unknownCount += tokenCount(leg.unknownCount);
    if (includeReceipts && Array.isArray(leg.receipts)) total.receipts.push(...leg.receipts);
  }
  // 一条收据都没有时 known 只表示「没有未知收据」，不代表有模型调用被计量。
  total.known = total.unknownCount === 0 && legs.every((leg) => leg.known === true);
  return total;
}

function publicUsageLeg(leg, { withReceipts = false } = {}) {
  const out = {
    known: leg.known === true,
    buckets: { ...leg.buckets },
    receiptCount: leg.receiptCount,
    knownCount: leg.knownCount,
    unknownCount: leg.unknownCount,
  };
  if (withReceipts) out.receipts = cloneJson(leg.receipts || []);
  return out;
}

/**
 * 有仍在运行的「已接纳」成员时为 true：lead 的首个 turn/end 不能结算节点。
 * 被拒/裁剪失败/已 end 的成员不算（它们由治理违规与回收路径处理）。
 */
export function hasRunningTeamMembers(team) {
  if (!team || !Array.isArray(team.members)) return false;
  return team.members.some((member) => member
    && member.surface?.ok === true
    && member.activity === "running"
    && !member.endedAt);
}

function normalizeUsage(usage) {
  return {
    input: tokenCount(usage?.input ?? usage?.inputTokens ?? usage?.prompt_tokens),
    output: tokenCount(usage?.output ?? usage?.outputTokens ?? usage?.completion_tokens),
    cached: tokenCount(
      usage?.cached ?? usage?.cachedTokens ?? usage?.cached_tokens
      ?? usage?.cacheRead ?? usage?.cache_read_input_tokens,
    ),
  };
}

function addTokens(a, b) {
  return {
    input: tokenCount(a?.input) + tokenCount(b?.input),
    output: tokenCount(a?.output) + tokenCount(b?.output),
    cached: tokenCount(a?.cached) + tokenCount(b?.cached),
  };
}

function stringList(value) {
  return Array.isArray(value) ? value.map(String) : [];
}

function cloneJson(value) {
  return JSON.parse(JSON.stringify(value));
}

function shortError(error, max = 400) {
  return String(error?.message || error || "unknown error").slice(0, max);
}

/** 成员身份提示替换的证据（agent scope 的 systemPrompt.context）；只保留可公开展示的字段。 */
function normalizeGuidanceReceipt(receipt) {
  if (!receipt || typeof receipt !== "object") return undefined;
  const guidance = {
    ok: receipt.ok === true,
    context: typeof receipt.context === "string" && receipt.context ? receipt.context.slice(0, 80) : "subagent:identity",
  };
  if (typeof receipt.mechanism === "string" && receipt.mechanism) guidance.mechanism = receipt.mechanism.slice(0, 120);
  if (typeof receipt.reason === "string" && receipt.reason) guidance.reason = receipt.reason.slice(0, 120);
  if (typeof receipt.error === "string" && receipt.error) guidance.error = receipt.error.slice(0, 400);
  if (Number.isFinite(receipt.order)) guidance.order = receipt.order;
  return guidance;
}

function normalizeSurfaceReceipt(receipt) {
  if (!receipt || typeof receipt !== "object") {
    return { ok: false, denied: [], verifiedAbsent: [], ignored: [], error: "restrict returned no receipt" };
  }
  const surface = {
    ok: receipt.ok === true,
    denied: stringList(receipt.denied),
    verifiedAbsent: stringList(receipt.verifiedAbsent),
    guarded: stringList(receipt.guarded),
    ignored: stringList(receipt.ignored),
  };
  const guidance = normalizeGuidanceReceipt(receipt.guidance);
  if (guidance) {
    surface.guidance = guidance;
    // 身份提示替换失败和工具裁剪失败同级：不能宣称成员已受管。
    if (!guidance.ok) surface.ok = false;
  }
  if (typeof receipt.error === "string" && receipt.error) surface.error = receipt.error.slice(0, 400);
  else if (!surface.ok) surface.error = "restrict_failed";
  if (Array.isArray(receipt.missing)) surface.missing = stringList(receipt.missing);
  return surface;
}

function failedSurface(error) {
  const surface = {
    ok: false,
    denied: stringList(error?.details?.denied),
    verifiedAbsent: [],
    guarded: stringList(error?.details?.guarded),
    ignored: stringList(error?.details?.ignored),
    error: shortError(error),
  };
  if (Array.isArray(error?.details?.missing)) surface.missing = stringList(error.details.missing);
  const guidance = normalizeGuidanceReceipt(error?.details?.guidance);
  if (guidance) surface.guidance = guidance;
  return surface;
}

function childSessionId(info) {
  const raw = info?.id ?? info?.subagentId ?? info?.childSessionId ?? info?.sessionId ?? null;
  return nonEmptyString(raw) ? raw : null;
}

/** 查询是否存在违规审计记录（不参与结果成败判定；导出给 runner 与测试复用，避免各处猜）。 */
export function hasTeamGovernanceViolations(team) {
  const violations = team?.violations;
  if (!Array.isArray(violations) || violations.length === 0) return false;
  // 未知违规码也按治理违规处理（fail-closed）；已知码见 TEAM_GOVERNANCE_VIOLATIONS。
  return violations.some((v) => typeof v?.code !== "string" || v.code.length > 0);
}

export class TeamRegistry {
  /**
   * @param {{maxTeamSize?: number, cancelMember?: (subagentId: string, meta: {leadSessionId:string,reason:string,at:string}) => unknown}} options
   */
  constructor({ maxTeamSize = 8, cancelMember = null } = {}) {
    if (!Number.isInteger(maxTeamSize) || maxTeamSize < 1 || maxTeamSize > 64) {
      throw new TeamError("invalid_max_team_size", `maxTeamSize 必须是 1..64 的整数，收到 ${String(maxTeamSize)}`);
    }
    this.maxTeamSize = maxTeamSize;
    this.cancelMember = typeof cancelMember === "function" ? cancelMember : null;
    this.teams = new Map();
    this.memberToLead = new Map();
    // 真实宿主 subagent/start|end 的 info 只有 {runId,provider,id,local}，不带父会话。
    // 由 runner 从 session/event（子会话 header.parentSession / 父会话 subagent/catalog）
    // 喂入 childId → 直接父会话；有界并在 end/finalize/dispose 时清理，防止泄漏或串 lead。
    this.childParents = new Map();
    this.maxChildParents = 4096;
    this._internals = new WeakMap();
  }

  /**
   * 缓存真实宿主观测到的直接父子关系。只信子会话 header 或父会话自己落下的 catalog，
   * 不按时间/最近 lead 猜测；同一 child 已绑定不同 parent 时拒绝改绑（fail-closed）。
   * @returns {boolean} 是否已记录（或已存在同一绑定）。
   */
  rememberChildParent(childId, parentSessionId) {
    if (!nonEmptyString(childId) || !nonEmptyString(parentSessionId) || childId === parentSessionId) return false;
    const existing = this.childParents.get(childId);
    if (existing !== undefined) return existing === parentSessionId;
    this.childParents.set(childId, parentSessionId);
    while (this.childParents.size > this.maxChildParents) {
      const oldest = this.childParents.keys().next().value;
      this.childParents.delete(oldest);
    }
    return true;
  }

  parentForChild(childId) {
    return nonEmptyString(childId) ? (this.childParents.get(childId) || null) : null;
  }

  forgetChildParent(childId) {
    return nonEmptyString(childId) ? this.childParents.delete(childId) : false;
  }

  clearChildParents() {
    this.childParents.clear();
  }

  /**
   * 为 lead 会话建档。teamSize 必填整数 1..maxTeamSize；重复 lead、同会话重入一律 fail-closed。
   * @returns {object} 原始 team 对象（调用方只读）
   */
  registerLead({ leadSessionId, campaignId, nodeId, unitId, teamSize, at } = {}) {
    if (!nonEmptyString(leadSessionId)) {
      throw new TeamError("invalid_team_registration", "registerLead 需要非空 leadSessionId");
    }
    if (!nonEmptyString(campaignId) || !nonEmptyString(nodeId) || !nonEmptyString(unitId)) {
      throw new TeamError("invalid_team_registration", "registerLead 需要 campaignId、nodeId、unitId", { leadSessionId });
    }
    if (!Number.isInteger(teamSize) || teamSize < 1 || teamSize > this.maxTeamSize) {
      throw new TeamError("invalid_team_size", `teamSize 必须是 1..${this.maxTeamSize} 的整数，收到 ${String(teamSize)}`, {
        leadSessionId, teamSize,
      });
    }
    if (this.teams.has(leadSessionId)) {
      throw new TeamError("lead_already_registered", `lead 会话已注册团队：${leadSessionId}`, { leadSessionId });
    }
    const openedAt = toIsoAt(at);
    const team = {
      id: `team_${randomUUID()}`,
      leadSessionId,
      campaignId,
      nodeId,
      unitId,
      teamSize,
      status: "open",
      resultStatus: null,
      openedAt,
      closedAt: null,
      closeReason: null,
      members: [],
      rejected: [],
      violations: [],
      recoveries: [],
      tokens: zeroTokens(),
      leadTokens: zeroTokens(),
      memberTokens: zeroTokens(),
      capacityWeight: 1 + teamSize,
      memberCount: 0,
      workerLimit: null,
    };
    this.teams.set(leadSessionId, team);
    this._internals.set(team, {
      finalized: false,
      finalSummary: null,
      cancelRequested: new Set(),
      cancelMember: null,
      // 宿主 listDescendants 是会话生命周期内的后代清单；续单后常驻 Leader 不换会话，
      // 上轮已结束的子代理仍会出现在清单里。这份"见过的孩子"集合跨轮保留，只用于
      // 对账去重，不占名册/编制名额，也不恢复 memberToLead 归属。
      seenSubagentIds: new Set(),
    });
    this._evictFinalizedTeams();
    return team;
  }

  /**
   * W69 P2-6：把 teams/memberToLead/childParents 收敛到有界规模。只淘汰已 finalize 的团队
   * （最旧的先走）；仍活跃或已关闭但尚未 finalize 的团队保留，保证归属与收尾不被打断。
   * 若同时活跃的团队本身超过上限，允许暂时超出，待其 finalize 后再回落。
   */
  _evictFinalizedTeams() {
    while (this.teams.size > TEAM_RETENTION_LIMIT) {
      let victim = null;
      for (const [leadId, team] of this.teams) {
        if (this._internals.get(team)?.finalized === true) {
          victim = { leadId, team };
          break;
        }
      }
      if (!victim) break;
      this.teams.delete(victim.leadId);
      for (const member of victim.team.members) {
        const subagentId = member?.subagentId;
        if (subagentId && this.memberToLead.get(subagentId) === victim.leadId) {
          this.memberToLead.delete(subagentId);
        }
      }
      for (const [childId, parentId] of this.childParents) {
        if (parentId === victim.leadId) this.childParents.delete(childId);
      }
      this._internals.delete(victim.team);
    }
  }

  /** 非抛查询：未知 lead 返回 null。 */
  peek(leadSessionId) {
    return this.teams.get(leadSessionId) || null;
  }

  /** 严格查询：未知 lead 抛 TeamError(team_not_found)。 */
  get(leadSessionId) {
    const team = this.teams.get(leadSessionId);
    if (!team) throw new TeamError("team_not_found", `未找到 lead 团队：${String(leadSessionId)}`, { leadSessionId });
    return team;
  }

  /** lead 会话或已接纳成员会话均为受管会话；被拒绝/未接纳的 child 不算。 */
  isManagedSession(sessionId) {
    if (!nonEmptyString(sessionId)) return false;
    return this.teams.has(sessionId) || this.memberToLead.has(sessionId);
  }

  /**
   * 这个子代理是否曾是本队任一交办轮次中真实收到过 subagent/start 的成员（含已被拒绝者）。
   * 仅供应对账时识别宿主跨轮保留的旧后代；不代表当前在岗/受管，也不重置失败治理。
   */
  hasSeenChild(leadSessionId, subagentId) {
    if (!nonEmptyString(leadSessionId) || !nonEmptyString(subagentId)) return false;
    const team = this.teams.get(leadSessionId);
    if (!team) return false;
    return this._internals.get(team)?.seenSubagentIds?.has(subagentId) === true;
  }

  /**
   * 在常驻团队开新一轮派活前，把宿主后代树里已有的孩子记作历史基线。
   * 真实宿主热重载/重启后本内存集合会变空，而会话的 listDescendants 仍是终身清单；
   * 不先把旧的已存在孩子收为基线，收口会把它们误报成从未收到 start 的幽灵。
   */
  noteSeenChild(leadSessionId, subagentId) {
    if (!nonEmptyString(leadSessionId) || !nonEmptyString(subagentId)) return false;
    const team = this.teams.get(leadSessionId);
    if (!team) return false;
    const seen = this._internals.get(team)?.seenSubagentIds;
    if (!(seen instanceof Set)) return false;
    seen.add(subagentId);
    return true;
  }

  list() {
    return [...this.teams.values()];
  }

  /**
   * 同步处理宿主 subagent/start|end。
   * - start：优先 info.parentSessionId（旧 fake/旧宿主兼容）；真实 runtime 的 info 只有
   *   {runId,provider,id,local}，改用 runner 从 session/event 缓存的 childId→直接父会话。
   *   非 lead 父 → {managed:false}（留给旧影子观测）；父映射未到 → {managed:false,pending:true}。
   *   lead 已关闭/超限/缺 childId → 记录 rejected+violation，返回 accepted:false,cancel:true。
   *   有名额 → 先接纳（members.length 不超 teamSize），再同步 restrict(subagentId)；失败记
   *   member_surface_failed 并 cancel:true，仍留在 members 以保留失败回执与已耗 tokens。
   * - end：已知 lead 的已接纳 child → endedAt/activity:"inactive"；未知 child 忽略。
   * 本方法不 await 任何 Promise；restrict 返回 thenable 按失败处理（同步裁剪契约）。
   * @returns {{managed:boolean, accepted?:boolean, cancel?:boolean, violation?:object, duplicate?:boolean, matched?:boolean, ignored?:boolean, subagentId?:string}}
   */
  onHostEvent({ info = null, phase = "start", parent = null, at, restrict } = {}) {
    void parent; // 真实 emitter 只回调 info；parent 参数即使存在也不能代替直接父会话。
    if (phase !== "start" && phase !== "end") return { managed: false };
    const subagentId = childSessionId(info);
    // 兼容旧 fake/旧宿主显式 parentSessionId；真实宿主缺该字段时用 session/event 缓存的
    // 直接父会话（子 header / 父 catalog），绝不拿回调第二参或「最近 lead」兜底。
    const parentSessionId = nonEmptyString(info?.parentSessionId)
      ? info.parentSessionId
      : (subagentId ? this.childParents.get(subagentId) || null : null);
    if (phase === "end") {
      try {
        let team = parentSessionId ? this.teams.get(parentSessionId) : null;
        if (!team && subagentId) {
          const leadId = this.memberToLead.get(subagentId);
          if (leadId) team = this.teams.get(leadId) || null;
        }
        if (!team) return { managed: false };
        const member = subagentId ? team.members.find((item) => item.subagentId === subagentId) : null;
        if (!member) {
          // 热重载换了一个 runtime，旧 runtime 见过并已正常收口的历史 child 收不到
          // 新的 start（start 发生在重载前），但宿主仍可能在新 runtime 里送一次迟到的 end。
          // 它不在本 runtime 的在岗名册里、也不进 memberToLead；若在重载/派活基线中
          // 已确认是历史 child，就只能忽略这次 end，不能把历史生命周期的收尾当成本轮 ghost。
          if (subagentId && typeof this.hasSeenChild === "function"
            && this.hasSeenChild(team.leadSessionId, subagentId)) {
            return { managed: true, matched: false, ignored: true, historical: true };
          }
          // 收到 end 却从未见过 start：拒绝静默忽略（缺事件 → 显式治理违规，lead 不得宣称受管完成）。
          // 已在 start 阶段被拒/裁剪失败的 child 已有各自的违规记录，这里只做匹配不重复记账。
          const rejectedAtStart = subagentId && (team.rejected || []).some((item) => item?.subagentId === subagentId);
          if (!subagentId || rejectedAtStart) return { managed: true, matched: false, ignored: true };
          const violation = this.recordMissingMemberEvent(team.leadSessionId, subagentId, {
            at,
            message: `收到 subagent/end 但从未收到 ${subagentId} 的 subagent/start 事件：归属与裁剪不可验证，不宣称受管`,
          });
          return violation
            ? { managed: true, matched: false, ignored: true, violation }
            : { managed: true, matched: false, ignored: true };
        }
        const endedAt = toIsoAt(at);
        if (!member.endedAt) member.endedAt = endedAt;
        member.activity = "inactive";
        return { managed: true, matched: true, subagentId, activity: "inactive" };
      } finally {
        if (subagentId) this.childParents.delete(subagentId);
      }
    }

    // 真实宿主 start 先于父会话 catalog；若此时还拿不到直接父，先交给 runner 暂存，
    // 等 session/event 的 header/catalog 到达后重放，避免漏掉同步 restrict。
    if (!parentSessionId) return subagentId ? { managed: false, pending: true } : { managed: false };
    const team = parentSessionId ? this.teams.get(parentSessionId) : null;
    if (!team) return { managed: false };
    const stamp = toIsoAt(at);
    const reject = (code, message, extra = {}) => {
      const violation = {
        code,
        ...(subagentId ? { subagentId } : {}),
        at: stamp,
        message,
        ...extra,
      };
      team.violations.push(violation);
      team.rejected.push({
        subagentId: subagentId || null,
        parentSessionId: team.leadSessionId,
        at: stamp,
        reason: code,
        message,
        ...extra,
      });
      return { managed: true, accepted: false, cancel: true, violation, leadSessionId: team.leadSessionId };
    };
    if (!subagentId) return reject("member_id_missing", "宿主子代理启动事件缺少 child session id，无法裁剪或回收");
    const internal = this._internals.get(team);
    internal?.seenSubagentIds?.add(subagentId);
    if (team.status === "closed") {
      return reject("lead_closed", `lead 团队已关闭（${team.closeReason || "closed"}），拒绝新成员 ${subagentId}`);
    }
    const existing = team.members.find((item) => item.subagentId === subagentId);
    if (existing) {
      const ok = existing.surface?.ok === true;
      return { managed: true, accepted: ok, cancel: !ok, duplicate: true };
    }
    const roundLimit = Number.isInteger(team.workerLimit) ? team.workerLimit : null;
    if (roundLimit !== null && team.members.length >= roundLimit) {
      const code = roundLimit === 0 ? "leader_only_round" : "worker_limit_exceeded";
      const message = roundLimit === 0
        ? "本轮 workerLimit=0：只允许 Leader 本人执行，拒绝派生 worker"
        : `本轮 workerLimit=${roundLimit} 已满，拒绝额外成员 ${subagentId}`;
      return reject(code, message, roundLimit === 0 ? { workerLimit: 0 } : { workerLimit: roundLimit, teamSize: team.teamSize });
    }
    if (team.members.length >= team.teamSize) {
      return reject("team_size_exceeded", `团队已达上限 ${team.teamSize}，拒绝额外成员 ${subagentId}`, {
        teamSize: team.teamSize,
      });
    }

    const order = team.members.length + 1;
    const rawLabel = typeof info?.label === "string" && info.label.trim()
      ? info.label.trim()
      : (typeof info?.name === "string" && info.name.trim() ? info.name.trim() : null);
    const member = {
      subagentId,
      label: rawLabel || `member-${order}`,
      order,
      startedAt: stamp,
      endedAt: null,
      activity: "running",
      governance: "managed",
      surface: null,
      tokens: zeroTokens(),
      actualModel: null,
    };
    // 先接纳（占用 teamSize 名额），再做同步裁剪；失败不回滚名额，违规令 lead 最终 failed。
    team.members.push(member);
    team.memberCount = team.members.length;

    let surface;
    try {
      if (typeof restrict !== "function") throw new Error("restrict callback unavailable");
      const receipt = restrict(subagentId);
      if (receipt && typeof receipt.then === "function") {
        try { receipt.then(() => {}, () => {}); } catch { /* 吞掉异步回调的迟到拒绝 */ }
        throw new Error("restrict must be synchronous");
      }
      surface = normalizeSurfaceReceipt(receipt);
    } catch (error) {
      surface = failedSurface(error);
    }
    member.surface = surface;
    if (!surface.ok) {
      const violation = {
        code: "member_surface_failed",
        subagentId,
        at: stamp,
        message: `成员 ${subagentId} 交互面同步裁剪失败：${surface.error || "restrict_failed"}`,
      };
      team.violations.push(violation);
      return { managed: true, accepted: false, cancel: true, violation };
    }
    // 只有裁剪回读通过、真正接纳的成员才是受管会话；失败成员保留证据但不进 memberToLead。
    this.memberToLead.set(subagentId, team.leadSessionId);
    return { managed: true, accepted: true, cancel: false, surface };
  }

  /**
   * 记录宿主树里存在、但从未收到 subagent/start 事件的子会话（缺事件 → 治理违规）。
   * 不修改成员名单、不计 tokens、不把该会话标成受管；调用方负责尽力回收。
   * @returns {object|null} 新增的 violation；重复上报/未知 lead/已 finalize 返回 null。
   */
  recordMissingMemberEvent(leadSessionId, subagentId, { at, message } = {}) {
    const team = this.teams.get(leadSessionId);
    if (!team) return null;
    const internal = this._internals.get(team);
    if (internal?.finalized) return null;
    const id = nonEmptyString(subagentId) ? subagentId : null;
    if (!id) return null;
    const existing = team.violations.find((v) => v.code === "member_event_missing" && v.subagentId === id);
    if (existing) return existing;
    const violation = {
      code: "member_event_missing",
      subagentId: id,
      leadSessionId,
      at: toIsoAt(at),
      message: nonEmptyString(message)
        ? message
        : `宿主子代理树里发现未收到 subagent/start 事件的子会话 ${id}：无法确认裁剪与归属，不宣称受管`,
    };
    team.violations.push(violation);
    return violation;
  }

  /** 宿主提供了 listDescendants 却无法复核成员名单：不可验证 → fail-closed 治理违规。 */
  recordRosterUnavailable(leadSessionId, { at, error } = {}) {
    const team = this.teams.get(leadSessionId);
    if (!team) return null;
    const internal = this._internals.get(team);
    if (internal?.finalized) return null;
    const existing = team.violations.find((v) => v.code === "member_roster_unavailable");
    if (existing) return existing;
    const violation = {
      code: "member_roster_unavailable",
      subagentId: null,
      leadSessionId,
      at: toIsoAt(at),
      message: `无法从宿主子代理树复核成员名单，受管团队不可验证：${shortError(error)}`,
    };
    team.violations.push(violation);
    return violation;
  }

  /**
   * 成员尝试调用被裁剪的治理/越权工具（来自成员会话的 tool/call 观测）。
   * 仅已接纳成员有效；同一 callId 幂等。调用方负责回收该成员。
   * @returns {{violation:object, leadSessionId:string, subagentId:string}|null}
   */
  recordMemberToolViolation(subagentId, { toolName, callId = null, at, message } = {}) {
    const leadSessionId = this.memberToLead.get(subagentId);
    if (!leadSessionId) return null;
    const team = this.teams.get(leadSessionId);
    if (!team) return null;
    const internal = this._internals.get(team);
    if (internal?.finalized) return null;
    const member = team.members.find((m) => m.subagentId === subagentId && m.surface?.ok === true);
    if (!member) return null;
    const name = nonEmptyString(toolName) ? toolName : "unknown";
    const callKey = nonEmptyString(callId) ? callId : null;
    const existing = callKey
      ? team.violations.find((v) => v.code === "member_forbidden_tool" && v.subagentId === subagentId && v.callId === callKey)
      : null;
    if (existing) return { violation: existing, leadSessionId, subagentId, created: false };
    const violation = {
      code: "member_forbidden_tool",
      subagentId,
      leadSessionId,
      tool: name,
      callId: callKey,
      at: toIsoAt(at),
      message: nonEmptyString(message)
        ? message
        : `受管成员 ${subagentId} 尝试调用被禁止的工具 ${name}：治理违规`,
    };
    team.violations.push(violation);
    return { violation, leadSessionId, subagentId, created: true };
  }

  _snapshot(tracker, sessionId) {
    if (!tracker || typeof tracker.snapshot !== "function") return null;
    try {
      return tracker.snapshot(sessionId, { seq: 0, end: null }) || null;
    } catch {
      return null;
    }
  }

  _summary(team) {
    const copyMember = (member) => {
      const surface = {
        ok: member.surface?.ok === true,
        denied: stringList(member.surface?.denied),
        verifiedAbsent: stringList(member.surface?.verifiedAbsent),
        guarded: stringList(member.surface?.guarded),
        ignored: stringList(member.surface?.ignored),
      };
      if (typeof member.surface?.error === "string" && member.surface.error) surface.error = member.surface.error;
      if (Array.isArray(member.surface?.missing)) surface.missing = stringList(member.surface.missing);
      const guidance = normalizeGuidanceReceipt(member.surface?.guidance);
      if (guidance) surface.guidance = guidance;
      return {
        subagentId: member.subagentId,
        label: member.label,
        order: member.order,
        startedAt: member.startedAt,
        endedAt: member.endedAt || null,
        activity: member.activity,
        governance: member.governance,
        surface,
        tokens: { ...member.tokens },
        usage: publicUsageLeg(member.usage || {
          known: false, buckets: zeroRawBuckets(), receiptCount: 0, knownCount: 0, unknownCount: 0, receipts: [],
        }),
        actualModel: isPlainObject(member.actualModel) ? { ...member.actualModel } : null,
      };
    };
    return cloneJson({
      id: team.id,
      leadSessionId: team.leadSessionId,
      campaignId: team.campaignId,
      nodeId: team.nodeId,
      unitId: team.unitId,
      teamSize: team.teamSize,
      status: team.status,
      resultStatus: team.resultStatus || null,
      openedAt: team.openedAt,
      closedAt: team.closedAt || null,
      closeReason: team.closeReason || null,
      members: team.members.map(copyMember),
      rejected: team.rejected || [],
      violations: team.violations || [],
      recoveries: team.recoveries || [],
      tokens: { ...team.tokens },
      leadTokens: { ...team.leadTokens },
      memberTokens: { ...team.memberTokens },
      usage: isPlainObject(team.usage) ? cloneJson(team.usage) : {
        known: false,
        buckets: zeroRawBuckets(),
        receiptCount: 0,
        knownCount: 0,
        unknownCount: 0,
        legs: {
          lead: publicUsageLeg({ known: false, buckets: zeroRawBuckets(), receiptCount: 0, knownCount: 0, unknownCount: 0 }),
          members: publicUsageLeg({ known: false, buckets: zeroRawBuckets(), receiptCount: 0, knownCount: 0, unknownCount: 0 }),
        },
        receipts: [],
      },
      capacityWeight: Number.isInteger(team.capacityWeight) ? team.capacityWeight : 1 + team.teamSize,
      ...(Number.isInteger(team.workerLimit) ? { workerLimit: team.workerLimit } : {}),
      memberCount: team.members.length,
    });
  }

  _requestCancellations(team, at, reason, memberCancel) {
    const internal = this._internals.get(team);
    if (!internal) return;
    if (typeof memberCancel === "function") internal.cancelMember = memberCancel;
    const callback = internal.cancelMember || this.cancelMember;
    for (const member of team.members) {
      // 残留 = 宿主尚未报告 end 的成员；已 end 的正常完成成员不重复取消。
      if (member.endedAt || member.activity === "inactive") continue;
      if (internal.cancelRequested.has(member.subagentId)) continue;
      internal.cancelRequested.add(member.subagentId);
      const record = { subagentId: member.subagentId, reason: reason || "closed", at, status: "requested" };
      team.recoveries.push(record);
      if (typeof callback !== "function") {
        record.status = "unavailable";
        continue;
      }
      try {
        const pending = callback(member.subagentId, { leadSessionId: team.leadSessionId, reason: record.reason, at });
        if (pending && typeof pending.then === "function") {
          pending.then(
            () => { record.status = "completed"; },
            (error) => { record.status = "failed"; record.error = shortError(error, 200); },
          );
        } else {
          record.status = "completed";
        }
      } catch (error) {
        record.status = "failed";
        record.error = shortError(error, 200);
      }
    }
  }

  /**
   * 正常收口：逐成员取 tracker.snapshot(childId,{seq:0,end:null}) 的 usage/actualModel，再取
   * lead 自己会话的 snapshot；team.tokens = leadTokens + memberTokens（每项 input/output/cached）。
   * 摘要 status 固定 "closed"（延续 status closed 契约）；resultStatus 取本轮实际结算状态
   * （传入 status，缺省 completed）。治理违规仅作审计字段保留在 _summary 的 violations 中，
   * 不改写结果状态；closeReason 同样按 normalizedStatus 记录。
   * 幂等：已 finalize 直接返回首次摘要深拷贝；先 close 后 finalize 补全 usage 并保留首次 close。
   */
  finalizeLead(leadId, { tracker, status, at } = {}) {
    const team = this.teams.get(leadId);
    if (!team) return null;
    const internal = this._internals.get(team);
    if (internal.finalized) return cloneJson(internal.finalSummary);
    const stamp = toIsoAt(at);
    this._applyUsage(team, tracker);

    const normalizedStatus = nonEmptyString(status) ? status.trim() : "completed";
    team.resultStatus = normalizedStatus;
    if (team.status !== "closed") {
      team.status = "closed";
      team.closedAt = stamp;
      team.closeReason = normalizedStatus;
    }
    this._requestCancellations(team, stamp, `finalize:${team.closeReason || team.resultStatus}`, undefined);
    for (const [childId, parentId] of this.childParents) {
      if (parentId === team.leadSessionId) this.childParents.delete(childId);
    }
    const summary = this._summary(team);
    internal.finalized = true;
    internal.finalSummary = summary;
    this._evictFinalizedTeams();
    return cloneJson(summary);
  }

  /**
   * 关闭团队并尽力回收未结束成员（不 await；Promise 的 settle 只更新 team.recoveries）。
   * memberCancel(subagentId,{leadSessionId,reason,at}) 可覆盖构造注入；幂等：重复调用不重写
   * closedAt/closeReason、不重复回收。未知 lead 返回 null。已 finalize 返回首次摘要深拷贝。
   */
  closeForLead(leadId, { reason, at, memberCancel } = {}) {
    const team = this.teams.get(leadId);
    if (!team) return null;
    const internal = this._internals.get(team);
    const stamp = toIsoAt(at);
    if (internal.finalized) return cloneJson(internal.finalSummary);
    if (team.status !== "closed") {
      team.status = "closed";
      team.closedAt = stamp;
      team.closeReason = nonEmptyString(reason) ? reason : "closed";
      team.resultStatus = team.resultStatus || team.closeReason;
    }
    this._requestCancellations(team, stamp, team.closeReason || reason || "closed", memberCancel);
    return this._summary(team);
  }

  /**
   * 调整团队名额上限（仅在 open 状态）：不得低于当前已接纳成员数，
   * 同步 capacityWeight = 1 + teamSize，不改变结果/关闭状态。
   */
  resizeTeam(leadSessionId, teamSize, { at } = {}) {
    void at;
    const team = this.get(leadSessionId);
    if (!Number.isInteger(teamSize) || teamSize < 1 || teamSize > this.maxTeamSize) {
      throw new TeamError("invalid_team_size", `teamSize 必须是 1..${this.maxTeamSize} 的整数，收到 ${String(teamSize)}`, {
        leadSessionId, teamSize,
      });
    }
    if (team.status !== "open") {
      throw new TeamError("team_closed", `团队已关闭（${team.closeReason || team.status}），不能调整 teamSize：${leadSessionId}`, {
        leadSessionId,
      });
    }
    if (team.members.length > teamSize) {
      throw new TeamError("team_size_below_roster", `teamSize ${teamSize} 低于当前成员数 ${team.members.length}：${leadSessionId}`, {
        leadSessionId, teamSize, memberCount: team.members.length,
      });
    }
    team.teamSize = teamSize;
    if (Number.isInteger(team.workerLimit) && team.workerLimit > teamSize) team.workerLimit = teamSize;
    team.capacityWeight = 1 + (Number.isInteger(team.workerLimit) ? team.workerLimit : teamSize);
    return this._summary(team);
  }

  /**
   * 为同一个持久 lead 会话开启新一轮任务周期：仅当没有仍在运行的已接纳成员时，
   * 清空上一轮的成员/拒绝/回收名册、运行态违规记录与归属缓存；累计 tokens 与持久审计历史保留。
   * 不关闭 lead、不改 status/resultStatus/closedAt。
   */
  beginTeamAssignment(leadSessionId, { teamSize = null, workerLimit = undefined, at } = {}) {
    void at;
    const team = this.get(leadSessionId);
    if (team.status !== "open") {
      throw new TeamError("team_closed", `团队已关闭（${team.closeReason || team.status}），不能开启新任务周期：${leadSessionId}`, {
        leadSessionId,
      });
    }
    if (hasRunningTeamMembers(team)) {
      throw new TeamError("team_members_running", `仍有运行中的团队成员，不能开启新任务周期：${leadSessionId}`, {
        leadSessionId,
      });
    }
    if (teamSize !== null && teamSize !== undefined) {
      if (!Number.isInteger(teamSize) || teamSize < 1 || teamSize > this.maxTeamSize) {
        throw new TeamError("invalid_team_size", `teamSize 必须是 1..${this.maxTeamSize} 的整数，收到 ${String(teamSize)}`, {
          leadSessionId, teamSize,
        });
      }
      team.teamSize = teamSize;
    }
    if (workerLimit !== undefined) {
      if (workerLimit === null) {
        team.workerLimit = null;
      } else if (!Number.isInteger(workerLimit) || workerLimit < 0 || workerLimit > team.teamSize) {
        throw new TeamError("invalid_worker_limit", `workerLimit 必须是 0..${team.teamSize} 的整数或 null（0 仅 Leader 本人）`, {
          leadSessionId, workerLimit,
        });
      } else {
        team.workerLimit = workerLimit;
      }
    }
    for (const member of team.members) {
      const subagentId = member?.subagentId;
      if (subagentId && this.memberToLead.get(subagentId) === leadSessionId) {
        this.memberToLead.delete(subagentId);
      }
    }
    for (const [childId, parentId] of this.childParents) {
      if (parentId === leadSessionId) this.childParents.delete(childId);
    }
    const internal = this._internals.get(team);
    if (internal?.cancelRequested) internal.cancelRequested.clear();
    team.members = [];
    team.rejected = [];
    team.recoveries = [];
    team.violations = [];
    team.memberCount = 0;
    team.capacityWeight = 1 + (Number.isInteger(team.workerLimit) ? Math.min(team.workerLimit, team.teamSize) : team.teamSize);
    return this._summary(team);
  }

  /**
   * 只读式刷新 usage 账目（非关闭）：与 finalizeLead 同样的成员+lead snapshot 汇总，
   * 不标 closed/finalized、不写 resultStatus/closedAt、不发起任何取消。
   */
  snapshotTeamUsage(leadSessionId, { tracker, at } = {}) {
    void at;
    const team = this.get(leadSessionId);
    this._applyUsage(team, tracker);
    return this._summary(team);
  }

  /** finalizeLead 与 snapshotTeamUsage 共用的 usage/token 汇总（仅记账，不改生命周期字段）。 */
  _applyUsage(team, tracker) {
    const memberTokens = zeroTokens();
    const memberLegs = [];
    for (const member of team.members) {
      const snap = this._snapshot(tracker, member.subagentId);
      const usage = normalizeUsage(snap?.usage);
      member.tokens = usage;
      member.usage = rawUsageLeg(snap);
      memberLegs.push(member.usage);
      const total = addTokens(memberTokens, usage);
      memberTokens.input = total.input;
      memberTokens.output = total.output;
      memberTokens.cached = total.cached;
      member.actualModel = isPlainObject(snap?.actualModel) ? cloneJson(snap.actualModel) : null;
    }
    const leadSnap = this._snapshot(tracker, team.leadSessionId);
    const leadTokens = normalizeUsage(leadSnap?.usage);
    const leadLeg = rawUsageLeg(leadSnap);
    const membersLeg = sumRawUsageLegs(memberLegs, false);
    const teamLeg = sumRawUsageLegs([leadLeg, ...memberLegs], true);
    team.usage = {
      known: teamLeg.known === true,
      buckets: { ...teamLeg.buckets },
      receiptCount: teamLeg.receiptCount,
      knownCount: teamLeg.knownCount,
      unknownCount: teamLeg.unknownCount,
      // 与 W70-3 收据底座对接：combined receipts 带 receiptId/sessionId/seq/buckets/known，
      // 供收据收集器按 receiptId 幂等入账（本模块不写账本、不选择权威来源）。
      legs: {
        lead: publicUsageLeg(leadLeg, { withReceipts: false }),
        members: publicUsageLeg(membersLeg, { withReceipts: false }),
      },
      receipts: cloneJson(teamLeg.receipts),
    };
    team.leadTokens = leadTokens;
    team.memberTokens = memberTokens;
    team.tokens = addTokens(leadTokens, memberTokens);
    team.memberCount = team.members.length;
    team.capacityWeight = 1 + (Number.isInteger(team.workerLimit) ? Math.min(team.workerLimit, team.teamSize) : team.teamSize);
  }
}
