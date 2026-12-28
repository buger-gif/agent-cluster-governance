/**
 * 0045 首会话项目负责人入口（只负责“未认领工作区的首个真实用户根会话”自举）。
 *
 * 边界：
 * - 只读宿主身份、engine 的团队/记录投影与 projectOwners 名册；唯一写操作是调用现有的
 *   engine.claimProjectOwner（由它负责持久化和账本），本模块不直接改名册文件。
 * - 根身份不靠调用参数自述，也不只看 origin 缺省：必须有宿主 live 会话来源，
 *   且 origin/parent/delegationDepth 三项同时为空/零；任何一项不可核验就 fail-closed。
 * - CAS 由 projectOwners.ensurePrimary 的同步事务保证；这里只做认领前的可审计预检，
 *   并把预检时的 generation 交给 claimProjectOwner 复核。
 */
import { isAbsolute, resolve as resolvePath } from "node:path";
import { workspaceMainDirectory } from "./workspace-path.js";
import { resolveAgentHeader } from "./host-results.js";

const FAIL = Object.freeze({
  invalid: { reason: "invalid_request", status: 422 },
  unverified: { reason: "session_unverified", status: 403 },
  identityConflict: { reason: "session_identity_conflict", status: 403 },
  notRoot: { reason: "not_root_user", status: 403 },
  managedUnverified: { reason: "managed_membership_unverified", status: 403 },
  managedMember: { reason: "managed_member", status: 403 },
  teamLeader: { reason: "team_leader", status: 403 },
  teamRecordsUnverified: { reason: "team_records_unverified", status: 403 },
  workerRecordsUnverified: { reason: "worker_records_unverified", status: 403 },
  recordedWorker: { reason: "recorded_worker", status: 403 },
  workspaceUnverified: { reason: "session_workspace_unverified", status: 403 },
  workspaceConflict: { reason: "session_workspace_conflict", status: 409 },
  workspaceInvalid: { reason: "session_workspace_invalid", status: 422 },
  registryUnverified: { reason: "project_owner_registry_unverified", status: 503 },
  primaryExists: { reason: "primary_exists", status: 409 },
  generationConflict: { reason: "claim_generation_conflict", status: 409 },
  sessionRevoked: { reason: "session_revoked", status: 403 },
  readOnly: { reason: "instance_read_only", status: 423 },
});

function nonEmptyString(value) {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function canonicalPath(value) {
  try {
    return resolvePath(value);
  } catch {
    return null;
  }
}

function parentOfHeader(header) {
  if (!isPlainObject(header)) return null;
  const direct = header.parentSession;
  if (typeof direct === "string") return nonEmptyString(direct);
  if (isPlainObject(direct)) {
    const nested = nonEmptyString(direct.id) || nonEmptyString(direct.sessionId);
    if (nested) return nested;
    if (Object.keys(direct).length > 0) return "[parent-session]";
  } else if (direct !== undefined && direct !== null && direct !== "") {
    return "[parent-session]";
  }
  const legacy = nonEmptyString(header.parentSessionId);
  return legacy || null;
}

function depthOfHeader(header) {
  const raw = header?.delegationDepth;
  if (raw === undefined || raw === null || raw === "") return { ok: true, depth: 0 };
  const depth = Number(raw);
  if (!Number.isFinite(depth) || depth < 0) return { ok: false, depth: null };
  return { ok: true, depth };
}

function recordHeader(headers, source, header) {
  if (!isPlainObject(header)) return;
  headers.push({
    source,
    header,
    id: nonEmptyString(header.id),
  });
}

/**
 * 读取宿主 live 会话元数据。只有宿主服务（agents/sessions/sessionController）返回的
 * session.header 才算“已核验”；工具执行上下文里的 exec.agent 仅用于交叉核对，不单独作为证据。
 */
async function readHostEvidence(engine, sessionId, execAgent) {
  const headers = [];
  const hostSources = [];
  const unavailable = [];
  const ctx = engine?.ctx;
  const getService = (name) => {
    try {
      return typeof ctx?.get === "function" ? ctx.get(name) || null : null;
    } catch {
      return null;
    }
  };

  const agents = getService("agents");
  if (agents && typeof agents.get === "function") {
    try {
      const agent = agents.get(sessionId);
      if (agent) {
        const header = agent.session?.header;
        if (isPlainObject(header)) {
          hostSources.push("agents.get");
          recordHeader(headers, "agents.get", header);
        } else {
          unavailable.push("agents.get:header_missing");
        }
      }
    } catch {
      unavailable.push("agents.get:error");
    }
  } else {
    unavailable.push("agents.get:unavailable");
  }

  const sessions = getService("sessions");
  if (sessions && typeof sessions.get === "function") {
    try {
      const session = sessions.get(sessionId);
      if (session) {
        const header = session.header;
        if (isPlainObject(header)) {
          hostSources.push("sessions.get");
          recordHeader(headers, "sessions.get", header);
        } else {
          unavailable.push("sessions.get:header_missing");
        }
      }
    } catch {
      unavailable.push("sessions.get:error");
    }
  } else {
    unavailable.push("sessions.get:unavailable");
  }

  const controller = getService("sessionController");
  if (headers.every((item) => item.source !== "agents.get" && item.source !== "sessions.get")
    && controller && typeof controller.resolveAgent === "function") {
    try {
      const resolved = await controller.resolveAgent(sessionId);
      const outcome = resolveAgentHeader(resolved);
      if (outcome.header) {
        hostSources.push("sessionController.resolveAgent");
        recordHeader(headers, "sessionController.resolveAgent", outcome.header);
      } else if (outcome.error) {
        unavailable.push("sessionController.resolveAgent:error");
      } else {
        unavailable.push("sessionController.resolveAgent:header_missing");
      }
    } catch {
      unavailable.push("sessionController.resolveAgent:error");
    }
  } else if (!(controller && typeof controller.resolveAgent === "function")) {
    unavailable.push("sessionController.resolveAgent:unavailable");
  }

  // exec.agent 只能补强证据：要求其与宿主来源的 id 对齐，不能把工具参数里的“自述”当根身份。
  let execHeader = null;
  if (isPlainObject(execAgent)) {
    const header = execAgent.session?.header;
    // 与 actor.resolveCallerIdentity 同序：sessionId 优先，其次 id。另一个字段可能是 agent id，不参与冲突判断。
    const actorSessionId = nonEmptyString(execAgent.sessionId) || nonEmptyString(execAgent.id);
    if (actorSessionId !== sessionId) {
      return { ok: false, ...FAIL.identityConflict, headers, hostSources, unavailable,
        error: "调用者 agent 的会话 id 与宿主注入的 sessionId 不一致，拒绝认领。" };
    }
    if (isPlainObject(header)) {
      execHeader = header;
      recordHeader(headers, "exec.agent", header);
    }
  }
  return { ok: true, headers, hostSources, unavailable, execHeader };
}

function inspectHeaderSet({ headers, hostSources, sessionId }) {
  const checks = {
    hostLive: hostSources.length > 0,
    identityMatched: true,
    headerIdPresent: false,
    originAbsent: true,
    parentSessionAbsent: true,
    delegationDepthZero: true,
    cwdPresent: true,
  };
  const cwds = [];
  let failure = null;
  for (const { source, header, id } of headers) {
    if (!id) {
      checks.headerIdPresent = false;
      failure = failure || { ...FAIL.unverified, error: "宿主会话 header 缺少 id，无法核验会话归属。" };
      continue;
    }
    checks.headerIdPresent = true;
    if (id !== sessionId) {
      checks.identityMatched = false;
      failure = failure || { ...FAIL.identityConflict, error: "宿主会话 header 的 id 与调用者 sessionId 不一致。" };
      continue;
    }
    // 根/用户会话：origin 必须缺省或空；显式 subagent/side/rewind 一律不认。
    const origin = nonEmptyString(header.origin);
    if (origin) {
      checks.originAbsent = false;
      failure = failure || { ...FAIL.notRoot, error: `会话带有宿主 origin=${origin}，不是顶层用户根会话。` };
    }
    if (parentOfHeader(header)) {
      checks.parentSessionAbsent = false;
      failure = failure || { ...FAIL.notRoot, error: "会话带有 parentSession，不是顶层用户根会话。" };
    }
    const depth = depthOfHeader(header);
    if (!depth.ok || depth.depth > 0) {
      checks.delegationDepthZero = false;
      failure = failure || { ...FAIL.notRoot, error: "会话带有非零/非法的 delegationDepth，不是顶层用户根会话。" };
    }
    const cwd = nonEmptyString(header.cwd);
    if (cwd) cwds.push({ source, cwd });
  }
  if (!checks.hostLive) {
    return { ok: false, ...FAIL.unverified, checks, cwds,
      error: "宿主 agents/sessions/sessionController 未返回可核验的 live 会话 header，无法确认根会话身份。" };
  }
  if (!checks.headerIdPresent) {
    return { ok: false, ...FAIL.unverified, checks, cwds,
      error: "宿主会话 header 缺少 id，无法核验会话归属。" };
  }
  if (failure) return { ok: false, ...failure, checks, cwds };
  const canonical = new Set();
  for (const item of cwds) {
    if (!isAbsolute(item.cwd)) {
      return { ok: false, ...FAIL.workspaceInvalid, checks, cwds,
        error: "宿主会话 header.cwd 不是绝对路径，不能据它认领工作区。" };
    }
    canonical.add(canonicalPath(item.cwd));
  }
  if (canonical.size > 1) {
    return { ok: false, ...FAIL.workspaceConflict, checks, cwds,
      error: "多个宿主来源给出的会话工作区不一致，拒绝认领。" };
  }
  return { ok: true, checks, cwds, origin: "root" };
}

/** 团队归属：leader 与受管成员都不得借首会话入口自举。 */
function inspectTeamMembership(engine, sessionId) {
  const checks = { teamLeader: false, managedMember: false, leaderRegistryChecked: false, runtimeTeamsChecked: false };
  let leaderChecked = false;
  let leaderError = null;
  if (typeof engine?.teamForLeaderSession === "function") {
    try {
      leaderChecked = true;
      if (engine.teamForLeaderSession(sessionId)) {
        checks.teamLeader = true;
        return { ok: false, ...FAIL.teamLeader, checks, error: "常驻团队 Leader 会话不能走首会话项目负责人认领。" };
      }
    } catch (error) {
      leaderError = error;
    }
  }
  if (typeof engine?.teamList === "function") {
    try {
      leaderChecked = true;
      const rows = engine.teamList();
      if (!Array.isArray(rows)) throw new Error("teamList 非数组");
      if (rows.some((team) => team?.leader?.sessionId === sessionId)) {
        checks.teamLeader = true;
        return { ok: false, ...FAIL.teamLeader, checks, error: "常驻团队 Leader 会话不能走首会话项目负责人认领。" };
      }
    } catch (error) {
      leaderError = leaderError || error;
    }
  }
  checks.leaderRegistryChecked = leaderChecked && !leaderError;
  if (!checks.leaderRegistryChecked) {
    return { ok: false, ...FAIL.teamRecordsUnverified, checks, error: "无法核验常驻团队 Leader 名册，拒绝认领。" };
  }
  const teams = engine?.runner?.teams;
  if (!teams || typeof teams.isManagedSession !== "function") {
    return { ok: false, ...FAIL.managedUnverified, checks,
      error: "无法读取运行时团队名册（isManagedSession），不能确认调用者不是受管成员，拒绝认领。" };
  }
  let managed;
  try {
    managed = teams.isManagedSession(sessionId) === true;
    checks.runtimeTeamsChecked = true;
  } catch {
    return { ok: false, ...FAIL.managedUnverified, checks, error: "运行时团队名册读取失败，拒绝认领。" };
  }
  if (managed) {
    checks.managedMember = true;
    return { ok: false, ...FAIL.managedMember, checks, error: "受管团队成员会话不能走首会话项目负责人认领。" };
  }
  return { ok: true, checks };
}

function sameSession(value, sessionId) {
  return typeof value === "string" && value === sessionId;
}

/** 在一份 campaign 文档里找 sessionId 作为 worker/verifier/子代理/队列领取者的记录。 */
function findWorkerReferenceInCampaign(campaign, sessionId) {
  if (!isPlainObject(campaign)) return null;
  const cid = String(campaign.id || "?");
  const hit = (ref) => `campaign ${cid}: ${ref}`;
  const nodes = Array.isArray(campaign.nodes) ? campaign.nodes : [];
  for (const node of nodes) {
    if (!isPlainObject(node)) continue;
    if (sameSession(node.sessionId, sessionId)) return hit(`node ${node.id} sessionId`);
    for (const attempt of Array.isArray(node.attemptRecords) ? node.attemptRecords : []) {
      if (isPlainObject(attempt) && sameSession(attempt.sessionId, sessionId)) {
        return hit(`node ${node.id} attemptRecord sessionId`);
      }
    }
    const team = isPlainObject(node.team) ? node.team : null;
    if (team) {
      if (sameSession(team.leadSessionId, sessionId)) return hit(`node ${node.id} team.leadSessionId`);
      for (const field of ["members", "rejected", "violations"]) {
        for (const member of Array.isArray(team[field]) ? team[field] : []) {
          if (!isPlainObject(member)) continue;
          if (sameSession(member.subagentId, sessionId) || sameSession(member.sessionId, sessionId)) {
            return hit(`node ${node.id} team.${field} subagentId`);
          }
        }
      }
    }
  }
  for (const round of Array.isArray(campaign.fixRounds) ? campaign.fixRounds : []) {
    if (!isPlainObject(round)) continue;
    if (sameSession(round.verifierSessionId, sessionId)) return hit(`fixRound ${round.round ?? "?"} verifierSessionId`);
    const producers = isPlainObject(round.producerSessionIds) ? Object.values(round.producerSessionIds) : [];
    if (producers.some((value) => sameSession(value, sessionId))) return hit(`fixRound ${round.round ?? "?"} producerSessionIds`);
  }
  for (const unit of Array.isArray(campaign.units) ? campaign.units : []) {
    if (isPlainObject(unit) && sameSession(unit.verifierSessionId, sessionId)) {
      return hit(`unit ${unit.id} verifierSessionId`);
    }
  }
  for (const observed of Array.isArray(campaign.observedSubagents) ? campaign.observedSubagents : []) {
    if (!isPlainObject(observed)) continue;
    if (sameSession(observed.subagentId, sessionId)
      || sameSession(observed.id, sessionId)
      || sameSession(observed.sessionId, sessionId)) {
      return hit("observedSubagents worker");
    }
  }
  const queue = isPlainObject(campaign.workQueue) ? campaign.workQueue : null;
  if (queue) {
    for (const claim of Object.values(isPlainObject(queue.claims) ? queue.claims : {})) {
      if (!isPlainObject(claim)) continue;
      if (sameSession(claim.sessionId, sessionId) || sameSession(claim.owner?.sessionId, sessionId)) {
        return hit(`workQueue claim ${claim.id || "?"} sessionId`);
      }
    }
    for (const item of Object.values(isPlainObject(queue.items) ? queue.items : {})) {
      if (!isPlainObject(item)) continue;
      if (sameSession(item?.result?.sessionId, sessionId)
        || sameSession(item?.verification?.producerSessionId, sessionId)
        || sameSession(item?.verification?.verifierSessionId, sessionId)
        || sameSession(item?.supervision?.producerSessionId, sessionId)) {
        return hit(`workQueue item ${item.id || "?"} worker sessionId`);
      }
    }
  }
  return null;
}

/**
 * 扫描所有 campaign（含终态/历史 attempt）与运行时团队记录。
 * 返回 checked=false 时调用方必须 fail-closed。
 */
function scanWorkerRecords(engine, sessionId) {
  let rows;
  try {
    if (typeof engine?.list !== "function" || typeof engine?.get !== "function") {
      return { ok: false, ...FAIL.workerRecordsUnverified, error: "engine 未提供 campaign 记录读取能力，无法排除 records worker。" };
    }
    rows = engine.list();
    if (!Array.isArray(rows)) throw new Error("list 非数组");
  } catch {
    return { ok: false, ...FAIL.workerRecordsUnverified, error: "campaign 记录读取失败，无法排除 records worker。" };
  }
  let scanned = 0;
  for (const row of rows) {
    const id = typeof row === "string" ? row : row?.id;
    if (!id) continue;
    let campaign;
    try {
      campaign = engine.get(id);
    } catch {
      return { ok: false, ...FAIL.workerRecordsUnverified, error: "campaign 文档读取失败，无法排除 records worker。" };
    }
    if (!campaign) continue;
    scanned += 1;
    const ref = findWorkerReferenceInCampaign(campaign, sessionId);
    if (ref) {
      return { ok: false, ...FAIL.recordedWorker, scanned, records: [ref],
        error: `调用者已有 worker 记录（${ref}），不能借首会话入口认领项目负责人。` };
    }
  }
  return { ok: true, scanned };
}

async function collectWorkspaceAliases(engine, workspacePath) {
  const canonical = canonicalPath(workspacePath);
  const aliases = new Set([workspacePath, canonical].filter(Boolean));
  try {
    const registry = typeof engine?.ctx?.get === "function" ? engine.ctx.get("workspaceRegistry") : null;
    if (registry && typeof registry.list === "function") {
      const listed = registry.list();
      for (const row of Array.isArray(listed) ? listed : []) {
        if (!isPlainObject(row) || !nonEmptyString(row.id)) continue;
        const candidate = nonEmptyString(workspaceMainDirectory(registry, row));
        if (candidate && canonicalPath(candidate) === canonical) aliases.add(row.id.trim());
      }
    }
  } catch { /* registry 只是补充别名；拿不到不影响已知路径别名的检查 */ }
  // 既有 campaign 使用的 workspaceId/id，以及 projectOwnerWorkspacePaths 映射。
  try {
    for (const row of engine.list() || []) {
      const id = typeof row === "string" ? row : row?.id;
      const campaign = id ? engine.get(id) : null;
      if (!isPlainObject(campaign)) continue;
      const ws = campaign.workspace;
      const campaignPath = typeof ws === "string" ? ws : (nonEmptyString(ws?.path) || nonEmptyString(campaign.workspacePath));
      if (!campaignPath || canonicalPath(campaignPath) !== canonical) continue;
      for (const value of [campaign.workspaceId, ws?.id]) {
        if (nonEmptyString(value)) aliases.add(value.trim());
      }
    }
  } catch { /* 同上，别名检查是保守增强；engine.list 的失败交给 records 检查报告 */ }
  try {
    if (typeof engine.projectOwnerWorkspacePaths === "function") {
      const mapping = engine.projectOwnerWorkspacePaths();
      if (mapping && typeof mapping === "object") {
        for (const [id, pathValue] of Object.entries(mapping)) {
          const candidate = typeof pathValue === "string" ? pathValue : pathValue?.path;
          if (nonEmptyString(id) && nonEmptyString(candidate) && canonicalPath(candidate) === canonical) aliases.add(id.trim());
        }
      }
    }
  } catch { /* 映射缺失不阻断，registry 原始 key 另行检查 */ }
  return [...aliases];
}

function safeOwner(entry) {
  if (!isPlainObject(entry)) return null;
  return {
    projectOwnerId: entry.projectOwnerId || null,
    sessionId: entry.sessionId || null,
    name: entry.name || null,
    role: "primary",
    state: entry.state || "active",
    stoodDown: Boolean(entry.standdown),
    lastSeenAt: entry.lastSeenAt || null,
  };
}

async function inspectEligibility(engine, sessionId, execAgent) {
  const host = await readHostEvidence(engine, sessionId, execAgent);
  if (!host.ok) return host;
  const identity = inspectHeaderSet({ headers: host.headers, hostSources: host.hostSources, sessionId });
  const audit = {
    hostSources: [...new Set(host.hostSources)],
    sources: [...new Set(host.headers.map((item) => item.source))],
    identity: identity.checks || null,
    team: null,
    workerRecordsScanned: null,
  };
  if (!identity.ok) return { ...identity, audit, unavailable: host.unavailable };

  const team = inspectTeamMembership(engine, sessionId);
  audit.team = team.checks || null;
  if (!team.ok) return { ...team, audit };

  const records = scanWorkerRecords(engine, sessionId);
  audit.workerRecordsScanned = records.scanned ?? null;
  if (!records.ok) return { ...records, audit };

  // 工作区：宿主 header.cwd 与 engine.resolveSessionWorkspace 必须一致（两者都来自宿主 header）。
  let engineResolved = null;
  if (typeof engine.resolveSessionWorkspace === "function") {
    try {
      engineResolved = nonEmptyString(await engine.resolveSessionWorkspace(sessionId));
    } catch {
      engineResolved = null;
    }
  }
  let headerCwd = identity.cwds?.[0]?.cwd || null;
  if (headerCwd && engineResolved && canonicalPath(headerCwd) !== canonicalPath(engineResolved)) {
    return { ...FAIL.workspaceConflict, audit, error: "会话 header.cwd 与 engine.resolveSessionWorkspace 不一致，拒绝认领。" };
  }
  const workspacePath = headerCwd || engineResolved;
  if (!workspacePath || !isAbsolute(workspacePath)) {
    return { ...FAIL.workspaceUnverified, audit, error: "无法从宿主会话 header 核验调用者自己的工作区，拒绝认领。" };
  }
  const workspaceCanonical = canonicalPath(workspacePath);
  audit.workspacePath = workspacePath;

  const registry = engine.projectOwners;
  if (!registry || typeof registry.livePrimary !== "function" || typeof registry.listWorkspaces !== "function"
    || typeof engine.claimProjectOwner !== "function") {
    return { ...FAIL.registryUnverified, audit, error: "engine 未提供可用的 projectOwners 名册/claimProjectOwner，拒绝认领。" };
  }
  const aliases = await collectWorkspaceAliases(engine, workspacePath);
  let existing = null;
  for (const alias of aliases) {
    let primary;
    try {
      primary = registry.livePrimary(alias);
    } catch {
      return { ...FAIL.registryUnverified, audit, error: "projectOwners.livePrimary 读取失败，拒绝认领。" };
    }
    if (!primary) continue;
    // livePrimary 只返回 state=active；standdown 仍占 primary 槽，不得新建或复活。
    if (isPlainObject(primary) && primary.state === "active") {
      if (existing && existing.sessionId !== primary.sessionId) {
        return { ...FAIL.primaryExists, status: 409, audit, reason: "workspace_alias_conflict",
          error: "同一工作区别名上存在不同的 active primary，状态不一致，拒绝认领。" };
      }
      existing = existing || { ...primary, matchedWorkspaceId: alias };
    }
  }
  let generation = 0;
  try {
    const route = typeof registry.route === "function" ? registry.route(workspacePath) : null;
    if (route && Number.isInteger(route.generation)) generation = route.generation;
  } catch {
    return { ...FAIL.registryUnverified, audit, error: "projectOwners.route 读取失败，拒绝认领。" };
  }
  if (existing) {
    const existingOwner = safeOwner(existing);
    if (existing.sessionId === sessionId && !existing.standdown) {
      return { ok: true, readyToClaim: false, alreadyPrimary: true, reason: "already_primary", status: 200,
        workspaceId: workspacePath, workspacePath, workspaceCanonical, aliases,
        projectOwner: existingOwner, audit };
    }
    return { ...FAIL.primaryExists, audit, workspaceId: workspacePath, workspacePath, workspaceCanonical, aliases,
      existingPrimary: existingOwner,
      error: existing.sessionId === sessionId
        ? "当前会话的 primary 已处于 standdown，不能通过自动认领重新激活；需人类处理。"
        : "该工作区已有 active primary（含 standdown 中的 primary），首会话入口不得新建或顶替；409 拒绝。" };
  }
  return { ok: true, readyToClaim: true, alreadyPrimary: false, reason: "ready", status: 200,
    workspaceId: workspacePath, workspacePath, workspaceCanonical, generation, aliases, audit };
}

/**
 * 只读预检：当前会话此刻是否具备“首个项目负责人”认领资格。
 * ok=true 且 readyToClaim=true 才可交给 claimFirstProjectOwner；本函数不写任何状态。
 */
export async function inspectFirstProjectOwnerClaim({ engine, sessionId, execAgent = null } = {}) {
  const sid = nonEmptyString(sessionId);
  if (!sid) {
    return { ok: false, ...FAIL.invalid, readyToClaim: false,
      error: "缺少可核验的调用者 sessionId（必须来自宿主注入的 exec.agent）。" };
  }
  if (!engine || typeof engine !== "object") {
    return { ok: false, ...FAIL.registryUnverified, readyToClaim: false, error: "缺少真实 ClusterEngine 实例。" };
  }
  const result = await inspectEligibility(engine, sid, execAgent);
  // reason 在所有返回上都可读；未显式给 readyToClaim 的失败分支统一为 false。
  return { ...result, readyToClaim: result.readyToClaim === true };
}

function mapClaimFailure(result) {
  const code = nonEmptyString(result?.code) || nonEmptyString(result?.error);
  if (code === "projectOwner_primary_exists") return { ...FAIL.primaryExists };
  if (code === "projectOwner_fenced") return { ...FAIL.generationConflict };
  if (code === "projectOwner_session_revoked") return { ...FAIL.sessionRevoked };
  if (code === "instance_read_only" || code === "read_only" || code === "quarantined") return { ...FAIL.readOnly };
  if (code === "projectOwner_invalid") return { reason: "claim_invalid", status: 422 };
  return { reason: "claim_failed", status: Number.isInteger(result?.status) ? result.status : 500 };
}

/**
 * 首会话自动认领：同一段同步临界区内由 registry.ensurePrimary 完成 CAS 唯一性检查与落盘。
 * 并发方只允许一个 created=true；其余拿 409 primary_exists（不新建名册、不启动 campaign）。
 * 返回顶层 readyToClaim/claimed/reason 以及结构化 projectOwnerClaim（供 tools 透出）。
 */
export async function claimFirstProjectOwner({ engine, sessionId, agentName = null, execAgent = null } = {}) {
  const sid = nonEmptyString(sessionId);
  const inspection = await inspectFirstProjectOwnerClaim({ engine, sessionId: sid, execAgent });
  if (!inspection.ok) {
    const refusal = {
      ok: false,
      reason: inspection.reason || "claim_refused",
      status: inspection.status ?? null,
      error: inspection.error || null,
      ...(inspection.workspaceId ? { workspaceId: inspection.workspaceId } : {}),
    };
    return { ...inspection, ok: false, claimed: false, readyToClaim: false, projectOwnerClaim: refusal };
  }
  if (inspection.alreadyPrimary) {
    const owner = inspection.projectOwner;
    const claim = { ok: true, created: false, duplicate: true, workspaceId: inspection.workspaceId,
      sessionId: sid, role: "primary", projectOwnerId: owner?.projectOwnerId || null, projectOwner: owner,
      reason: "already_primary" };
    return { ...inspection, ok: true, claimed: false, readyToClaim: false, reason: "already_primary", projectOwnerClaim: claim };
  }
  const name = nonEmptyString(agentName) || null;
  let claimed;
  try {
    claimed = engine.claimProjectOwner({
      workspaceId: inspection.workspaceId,
      sessionId: sid,
      agentName: name,
      expectedGeneration: inspection.generation,
      objective: null,
    });
  } catch (error) {
    claimed = { ok: false, code: "claim_exception", status: 500, error: String(error?.message || error).slice(0, 300) };
  }
  if (!claimed || claimed.ok !== true) {
    const mapped = mapClaimFailure(claimed);
    const error = nonEmptyString(claimed?.error) || "项目负责人认领失败。";
    let existingPrimary = null;
    if (mapped.reason === "primary_exists" && typeof engine?.projectOwners?.livePrimary === "function") {
      try {
        const current = engine.projectOwners.livePrimary(inspection.workspaceId);
        if (isPlainObject(current)) existingPrimary = safeOwner(current);
      } catch { existingPrimary = null; }
    }
    const claim = { ok: false, ...mapped, workspaceId: inspection.workspaceId, sessionId: sid,
      error, code: nonEmptyString(claimed?.code) || mapped.reason };
    return { ...inspection, ...mapped, ok: false, claimed: false, readyToClaim: false, error, projectOwnerClaim: claim,
      ...(existingPrimary ? { existingPrimary } : {}) };
  }
  const owner = safeOwner(claimed.projectOwner);
  const created = claimed.created === true;
  const duplicate = claimed.duplicate === true;
  const claim = {
    ok: true, created, duplicate, workspaceId: inspection.workspaceId, sessionId: sid, role: "primary",
    projectOwnerId: owner?.projectOwnerId || null, projectOwner: owner,
    reason: created ? "claimed" : "already_primary",
  };
  return {
    ...inspection,
    ok: true,
    readyToClaim: true,
    claimed: true,
    created,
    duplicate,
    reason: created ? "claimed" : "already_primary",
    projectOwner: owner,
    projectOwnerClaim: claim,
  };
}
