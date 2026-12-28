/**
 * peer-comm.js — 受限 active peer 之间的最小受控直连（项目负责人 / lead / supervisor）。
 *
 * 边界（宁可 fail-closed）：
 * - campaign lead 实时从 `campaign.nodes[]` 里 `teamRole === "lead"` 且当前活跃的节点派生：
 *   只有 campaign 处于 running/listening、未归档/未结束，且 node.status === "running" 并持有
 *   sessionId 的 lead 才可联系；retry 后 sessionId 换了，目录自然取新值。
 * - 常驻团队 leader 由 `engine.listPersistentTeamLeaders()` 提供（仅 active，形状须符合
 *   `leadId === "team:<teamId>"` 等约定）；peer-comm 只接受校验通过的记录，按 leadId 去重并忽略
 *   与 campaign lead 的 sessionId 冲突/歧义行；同样不建第二份名册、不缓存。
 * - 调用者身份只来自 `exec.agent`（sessionId/id/session.id），从不相信参数自述；
 *   `cluster_peer_send` 只接收 `toLeadId`（cluster_peers 返回的稳定标识 `campaignId:nodeId`
 *   或 `team:<teamId>`），不接受任意 sessionId/from/to。普通节点、原生子代理、非 lead、自己、
 *   已结束、跨 workspace 均拒绝。
 * - 只做只读核对 / 取参 / 取证复现请求与回执的协调通道；kind 仅 ask|handoff|receipt|notice，
 *   不带 escalation，不承载动作执行权；不是人类委托人/user 授权、审批、验收、续额或恢复停机。
 * - 投递复用 engine.steerSession（不自己复制 agent.steer），source.kind = "plugin-peer-send"
 *   （明确的 agent/plugin peer 来源，不用 plugin-duty）；目标会话不在运行态时经
 *   sessionController.prompt(queue) 唤醒，唤醒/投递失败仍如实记 failed 并返回失败。
 * - 独立追加日志 `<instanceDir>/comm-journal.jsonl`：不写 hash ledger、不写 campaign.reports、
 *   不调用 engine.persist（不触碰 campaign.updatedAt/revision），不 steer/report/wake 项目负责人。
 *   成功受理时同一记录自动写 cc = 双方 campaign 的 supervisor.sessionId（去重；常驻团队无
 *   supervisorSessionId，无 supervisor 不猜 primary、不额外抄送项目负责人）。
 *   cluster_peer_inbox 只读返回 cc 包含调用者 sessionId 的条目（pull，不推送）。
 * - 正文 ≤2000 字（完整正文随受控记录落盘，总量 ≤2000 条 / ≤2MB，压缩只留最近）；明显 PEM 私钥、
 *   Bearer/Cookie 密钥行、原始 HTTP 请求块、常见密钥赋值/令牌会被拒绝——规则有限，不声称语义完备。
 *   idempotencyKey 同样过载荷扫描，journal 只存其 sha256 哈希（不落原文）。
 * - 发送前先过实例写就绪/quarantine 闸门（guardedEngine.ensureWritable，并由 index 的
 *   GUARDED_ENGINE_METHODS 把 steerSession 也列入兜底）：未就绪/隔离时 423/503 拒绝，
 *   不写 journal、不 steer。
 * - 同一发送会话按实例 journal 限流：10 分钟最多 20 条（重启后仍生效）。
 */
import { createHash, randomUUID } from "node:crypto";
import {
  appendFileSync, chmodSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync,
} from "node:fs";
import { dirname, join, resolve as resolvePath } from "node:path";
import { fenceNodeContent } from "./messages.js";
import { roleForNode, roleRule } from "./role-rules.js";
import { workspaceMainDirectory } from "./workspace-path.js";
import { peerTargetUnavailableText } from "./peer-comm-messages.js";

export const PEER_KINDS = Object.freeze(["ask", "handoff", "receipt", "notice"]); const LEAD_NODE_ROLES = new Set(["leader", "campaignLead"]);
export const PEER_DELIVERY_STATES = Object.freeze(["pending", "delivered", "failed"]);
export const PEER_JOURNAL_FILENAME = "comm-journal.jsonl";
export const PEER_TEXT_MAX = 4000;
export const PEER_TASK_REF_MAX = 200;
export const PEER_REPLY_BY_MAX = 64;
export const PEER_IDEMPOTENCY_KEY_MAX = 128;
export const PEER_RATE_LIMIT = Object.freeze({ max: 20, windowMs: 10 * 60 * 1000 });
export const PEER_JOURNAL_MAX_RECORDS = 2000;
export const PEER_JOURNAL_MAX_BYTES = 2 * 1024 * 1024;
export const PEER_INBOX_DEFAULT_LIMIT = 20;
export const PEER_INBOX_MAX_LIMIT = 50;

/** 只有真正在跑的 campaign 状态才进入 peer 目录（paused/blocked/终态/已交付/已取消/归档都不算）。 */
const ACTIVE_CAMPAIGN_STATUSES = new Set(["running", "listening"]);
const LEAD_WORKSPACE_KEYS = new WeakMap();

/**
 * 明显凭据/攻击载荷基线规则（有意的保守规则，误报按拒绝处理；不是语义审查，不保证完备）。
 * 导出供测试与文档引用；不支持通过环境变量关闭。
 */
export const PEER_PAYLOAD_RULES = Object.freeze([
  Object.freeze({ id: "pem_private_key", pattern: /-----BEGIN[^-\r\n]*PRIVATE KEY-----/i }),
  Object.freeze({ id: "bearer_token", pattern: /\bBearer\s+[A-Za-z0-9._~+/-]{8,}=*/i }),
  Object.freeze({ id: "cookie_header", pattern: /(?:^|\r?\n)\s*(?:set-)?cookie\s*:\s*[^\r\n]{4,}/i }),
  Object.freeze({ id: "authorization_header", pattern: /(?:^|\r?\n)\s*authorization\s*:\s*[^\r\n]{8,}/i }),
  Object.freeze({
    id: "http_raw_request",
    pattern: /(?:^|\r?\n)\s*(?:GET|POST|PUT|PATCH|DELETE|OPTIONS|HEAD|TRACE|CONNECT)\s+\S+\s+HTTP\/\d(?:\.\d)?\s*(?:\r?\n|$)/i,
  }),
  Object.freeze({
    id: "secret_assignment",
    pattern: /(?:^|\r?\n)\s*(?:password|passwd|secret|api[_-]?key|access[_-]?token|refresh[_-]?token|private[_-]?key|client[_-]?secret)\s*[:=]\s*\S{6,}/i,
  }),
  Object.freeze({
    id: "common_credential_token",
    pattern: /\b(?:sk-[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{20,}|AKIA[0-9A-Z]{16})\b/,
  }),
]);

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** 会话标识：非空字符串、≤200、无空白/控制字符；否则 null（fail-closed）。 */
function normalizeSessionId(value) {
  if (typeof value !== "string") return null;
  const sid = value.trim();
  if (!sid || sid.length > 200) return null;
  if (/[\s\u0000-\u001f\u007f]/.test(sid)) return null;
  return sid;
}

/** 与 tools.js 的 agentSessionId / projectOwnerToolCallerSessionId 同口径：只认宿主注入的 exec.agent。 */
export function peerCallerSessionId(exec) {
  const agent = exec && typeof exec === "object" ? exec.agent : null;
  if (!agent || typeof agent !== "object") return null;
  for (const candidate of [agent.sessionId, agent.id, agent.session?.id]) {
    const sid = normalizeSessionId(candidate);
    if (sid) return sid;
  }
  return null;
}

function cleanTitle(value, max = 120) {
  if (typeof value !== "string") return null;
  const text = value.replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim();
  if (!text) return null;
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

function cleanInline(value, max) {
  if (typeof value !== "string") return null;
  const text = value.replace(/[\r\n\t]+/g, " ").replace(/[\u0000-\u001f\u007f]/g, "").trim();
  if (!text || text.length > max) return null;
  if (/[\u0000-\u001f\u007f]/.test(text)) return null;
  return text;
}

function isArchivedCampaign(campaign) {
  if (!isPlainObject(campaign)) return false;
  const flag = campaign.archived;
  if (flag && typeof flag === "object") return true;
  return flag === true || Boolean(campaign.archivedAt) || campaign.status === "archived";
}

function workspaceIdOf(engine, campaign) {
  let ws = null;
  if (typeof engine?.workspaceIdOf === "function") {
    try {
      ws = engine.workspaceIdOf(campaign);
    } catch {
      ws = null;
    }
  }
  if (typeof ws !== "string" || !ws.trim()) {
    ws = campaign?.workspaceId ?? campaign?.workspace?.id ?? campaign?.workspace?.path ?? null;
  }
  if (typeof ws !== "string") return null;
  const trimmed = ws.trim();
  return trimmed || null;
}

/** 把工作区标识/路径归一为可比较的 canonical key（路径取绝对路径；非路径 id 原样保留）。 */
export function workspaceCanonicalKey(value) {
  if (typeof value !== "string") return null;
  const raw = value.trim();
  if (!raw) return null;
  if (/^(?:[A-Za-z]:[\\/]|\/)/.test(raw)) {
    try { return resolvePath(raw); } catch { return raw; }
  }
  return raw;
}

/**
 * 构造 canonical 工作区映射：复用 engine.projectOwnerWorkspacePaths()、campaign 的
 * workspaceId/workspace.path 与 engine.teamList() 的 team.workspaceId/workspacePath，
 * 把 UUID 与路径两种身份归一到同一路径 key；解析不到再退回原 workspaceId。
 */
function createWorkspaceCanonicalizer(engine, pairs = []) {
  const byId = new Map();
  const add = (id, path) => {
    const pathKey = workspaceCanonicalKey(path);
    if (!pathKey) return;
    if (typeof id === "string" && id.trim()) {
      const rawId = id.trim();
      byId.set(rawId, pathKey);
      const idKey = workspaceCanonicalKey(rawId);
      if (idKey) byId.set(idKey, pathKey);
    }
    byId.set(pathKey, pathKey);
  };
  for (const pair of pairs) {
    if (!pair || typeof pair !== "object") continue;
    add(pair.id, pair.path);
  }
  try {
    const mapping = typeof engine?.projectOwnerWorkspacePaths === "function" ? engine.projectOwnerWorkspacePaths() : null;
    if (mapping instanceof Map) {
      for (const [id, value] of mapping) add(id, typeof value === "string" ? value : value?.path ?? null);
    } else if (mapping && typeof mapping === "object") {
      for (const [id, value] of Object.entries(mapping)) add(id, typeof value === "string" ? value : value?.path ?? null);
    }
  } catch { /* mapping 不可用退回 raw workspaceId */ }
  try {
    const teams = typeof engine?.teamList === "function" ? engine.teamList() : [];
    if (Array.isArray(teams)) {
      for (const team of teams) {
        if (!team || typeof team !== "object") continue;
        const path = team.workspacePath || team.workspace?.path || (typeof team.workspace === "string" ? team.workspace : null) || null;
        add(team.workspaceId, path);
      }
    }
  } catch { /* teamList 不可用 */ }
  // 宿主 workspaceRegistry（DSH 0.4 同步 list/get 实体，主目录经 environments.mainDirectory）补 UUID→path 映射。
  try {
    let registry = null;
    try { registry = typeof engine?.ctx?.get === "function" ? engine.ctx.get("workspaceRegistry") : null; } catch { registry = null; }
    if (!registry) registry = engine?.workspaceRegistry || null;
    const addEntity = (entity) => {
      if (!entity || typeof entity !== "object") return;
      const id = typeof entity.id === "string" ? entity.id : null;
      const path = workspaceMainDirectory(registry, entity) || null;
      if (id && path) add(id, path);
      if (!id && path) add(null, path);
    };
    if (registry && typeof registry.list === "function") {
      const listed = registry.list();
      if (Array.isArray(listed)) for (const entity of listed) addEntity(entity);
    }
    if (registry && typeof registry.get === "function") {
      for (const id of [...byId.keys()]) {
        const entity = registry.get(id);
        if (entity) addEntity(entity);
      }
    }
  } catch { /* workspaceRegistry 同步接口不可用 */ }
  return (value) => {
    if (typeof value !== "string") return null;
    const raw = value.trim();
    if (!raw) return null;
    if (byId.has(raw)) return byId.get(raw);
    const key = workspaceCanonicalKey(raw);
    return (key && byId.get(key)) || key || raw;
  };
}

/** 常驻团队 leader：只接受 engine.listPersistentTeamLeaders() 约定形状的 active 记录，畸形行忽略。 */
function persistentLeadFromRow(row) {
  if (!isPlainObject(row)) return null;
  if (row.role !== "lead" || row.status !== "active") return null;
  if (row.campaignId !== null || row.nodeId !== null || row.supervisorSessionId !== null) return null;
  if (typeof row.teamId !== "string") return null;
  const teamId = row.teamId.trim();
  if (!teamId || teamId.length > 200 || /[\s\u0000-\u001f\u007f]/.test(teamId)) return null;
  if (row.leadId !== `team:${teamId}`) return null;
  if (!Number.isInteger(row.teamSize) || row.teamSize <= 0) return null;
  if (typeof row.workspaceId !== "string") return null;
  const workspaceId = row.workspaceId.trim();
  if (!workspaceId) return null;
  const title = cleanTitle(row.title);
  if (!title) return null;
  const sessionId = normalizeSessionId(row.sessionId);
  if (!sessionId) return null;
  return {
    leadId: `team:${teamId}`,
    teamId,
    campaignId: null,
    nodeId: null,
    title,
    role: "lead",
    teamSize: row.teamSize,
    status: "active",
    workspaceId,
    sessionId,
    supervisorSessionId: null,
  };
}

function isPersistentLead(record) {
  return isPlainObject(record)
    && typeof record.teamId === "string"
    && record.campaignId === null
    && record.nodeId === null;
}

function ownerWorkspaceKey(workspaceId) {
  return createHash("sha256").update(String(workspaceId)).digest("hex").slice(0, 12);
}

/**
 * 0045：在岗项目负责人（primary + 未过期 temp，排除 standdown）也进入受限目录。
 * leadId 带工作区摘要，render/read 时同 session 多区仍由调用方按既定歧义规则 fail-closed。
 */
function activeProjectOwners(engine, now) {
  const out = [];
  let rows = [];
  try {
    rows = typeof engine?.projectOwners?.activeEntries === "function" ? engine.projectOwners.activeEntries() : [];
  } catch { rows = []; }
  if (!Array.isArray(rows)) rows = [];
  for (const row of rows) {
    if (!isPlainObject(row) || !isPlainObject(row.entry)) continue;
    const entry = row.entry;
    const workspaceId = typeof row.workspaceId === "string" ? row.workspaceId.trim() : "";
    const projectOwnerId = typeof entry.projectOwnerId === "string" ? entry.projectOwnerId.trim() : "";
    if (!workspaceId || !projectOwnerId || entry.state !== "active" || entry.standdown) continue;
    if (row.role !== "primary" && row.role !== "temp") continue;
    if (row.role === "temp") {
      const expiresAt = Date.parse(entry.expiresAt);
      if (!Number.isFinite(expiresAt) || expiresAt <= now) continue;
    }
    const sessionId = normalizeSessionId(entry.sessionId);
    if (!sessionId) continue;
    const title = cleanTitle(entry.agentName || entry.name || entry.projectOwnerId) || "项目负责人";
    out.push({
      leadId: `projectOwner:${projectOwnerId}:${ownerWorkspaceKey(workspaceId)}`,
      campaignId: null,
      nodeId: null,
      title,
      role: "projectOwner",
      ownerKind: row.role,
      teamSize: null,
      status: "active",
      workspaceId,
      sessionId,
      supervisorSessionId: null,
    });
  }
  out.sort((a, b) => a.leadId.localeCompare(b.leadId));
  return out;
}

/**
 * 实时派生 active peer 目录（内部记录含 sessionId，仅用于投递/CC；对外经 publicPeer 裁剪）。
 * 每次调用都重新读 engine.list()/get()、engine.listPersistentTeamLeaders() 与项目负责人名册，
 * 不缓存。campaign 工作节点只取真实角色为 lead / supervisor 的运行中节点；不纳入 worker、
 * verifier、reduce、auditor、成员或任意 session。项目负责人可跨区联系其他项目负责人；
 * 其余角色只能联系同工作区在目录中的成员。
 */
export function resolveActiveLeads(engine, now = Date.now()) {
  let rows = [];
  try {
    rows = typeof engine?.list === "function" ? engine.list() : [];
  } catch {
    rows = [];
  }
  if (!Array.isArray(rows)) rows = [];
  const leads = [];
  const seen = new Set();
  const workspacePairs = [];
  for (const row of rows) {
    if (!isPlainObject(row) || typeof row.id !== "string" || !row.id) continue;
    let campaign = row;
    if (typeof engine?.get === "function") {
      try {
        campaign = engine.get(row.id);
      } catch {
        campaign = null;
      }
      if (!campaign) continue;
    }
    if (!isPlainObject(campaign)) continue;
    if (isArchivedCampaign(campaign) || isArchivedCampaign(row)) continue;
    if (!ACTIVE_CAMPAIGN_STATUSES.has(campaign.status)) continue;
    const campaignWorkspaceId = workspaceIdOf(engine, campaign) || workspaceIdOf(engine, row);
    const workspaceId = campaignWorkspaceId;
    if (!workspaceId) continue;
    const campaignPath = campaign?.workspace?.path
      || (typeof campaign?.workspace === "string" ? campaign.workspace : null)
      || campaign?.workspacePath
      || row?.workspace?.path
      || (typeof row?.workspace === "string" ? row.workspace : null)
      || row?.workspacePath
      || null;
    if (campaignPath) workspacePairs.push({ id: campaignWorkspaceId, path: campaignPath });
    const supervisorSessionId = normalizeSessionId(campaign.supervisor?.sessionId);
    const nodes = Array.isArray(campaign.nodes) ? campaign.nodes : [];
    for (const node of nodes) {
      if (!isPlainObject(node) || node.status !== "running") continue;
      const role = roleForNode(node);
      if (!LEAD_NODE_ROLES.has(role) && role !== "supervisor") continue;
      const sessionId = normalizeSessionId(node.sessionId);
      if (!sessionId) continue;
      const nodeId = typeof node.id === "string" && node.id.trim() ? node.id.trim() : null;
      if (!nodeId) continue;
      const leadId = `${campaign.id}:${nodeId}`;
      if (seen.has(leadId)) continue;
      seen.add(leadId);
      leads.push({
        leadId,
        campaignId: campaign.id,
        nodeId,
        title: cleanTitle(node.title) || cleanTitle(node.name) || nodeId,
        role: role === "supervisor" ? "supervisor" : "lead",
        teamSize: LEAD_NODE_ROLES.has(role) && Number.isInteger(node.teamSize) && node.teamSize > 0 ? node.teamSize : null,
        status: "running",
        workspaceId,
        sessionId,
        supervisorSessionId,
      });
    }
  }
  leads.sort((a, b) => (a.campaignId === b.campaignId
    ? a.nodeId.localeCompare(b.nodeId)
    : a.campaignId.localeCompare(b.campaignId)));

  let teamRows = [];
  try {
    teamRows = typeof engine?.listPersistentTeamLeaders === "function"
      ? engine.listPersistentTeamLeaders()
      : [];
  } catch {
    teamRows = [];
  }
  if (Array.isArray(teamRows)) {
    const seenSessions = new Set(leads.map((lead) => lead.sessionId));
    const persistent = [];
    for (const row of teamRows) {
      if (row && typeof row.workspaceId === "string" && typeof row.workspacePath === "string") {
        workspacePairs.push({ id: row.workspaceId, path: row.workspacePath });
      }
      const record = persistentLeadFromRow(row);
      if (!record) continue;
      if (seen.has(record.leadId) || seenSessions.has(record.sessionId)) continue;
      seen.add(record.leadId);
      seenSessions.add(record.sessionId);
      persistent.push(record);
    }
    persistent.sort((a, b) => a.leadId.localeCompare(b.leadId));
    leads.push(...persistent);
  }
  const owners = activeProjectOwners(engine, now).filter((owner) => {
    if (seen.has(owner.leadId)) return false;
    seen.add(owner.leadId);
    return true;
  });
  leads.push(...owners);
  const canonicalize = createWorkspaceCanonicalizer(engine, workspacePairs);
  for (const lead of leads) {
    if (lead && typeof lead === "object") LEAD_WORKSPACE_KEYS.set(lead, canonicalize(lead.workspaceId) || lead.workspaceId || null);
  }
  return leads;
}

/** 对外目录项：最小字段；绝不暴露 sessionId。leadId 即"可联系标识"。 */
export function publicPeer(record) {
  if (record?.role === "projectOwner") {
    return {
      leadId: record.leadId,
      title: record.title,
      role: "projectOwner",
      ownerKind: record.ownerKind,
      status: "active",
      workspaceId: record.workspaceId,
    };
  }
  if (record?.role === "supervisor") {
    return {
      leadId: record.leadId,
      title: record.title,
      role: "supervisor",
      status: "running",
      campaignId: record.campaignId,
      nodeId: record.nodeId,
    };
  }
  if (isPersistentLead(record)) {
    return {
      leadId: record.leadId,
      teamId: record.teamId,
      title: record.title,
      role: "lead",
      teamSize: record.teamSize ?? null,
      status: "active",
    };
  }
  return {
    leadId: record.leadId,
    title: record.title,
    role: "lead",
    teamSize: record.teamSize ?? null,
    status: "running",
    campaignId: record.campaignId,
    nodeId: record.nodeId,
  };
}

/** 0045 目录边界：同工作区可协调；跨区只允许项目负责人↔项目负责人。 */
function peerReachable(from, to) {
  if (!from || !to) return false;
  const keyOf = (lead) => LEAD_WORKSPACE_KEYS.get(lead) || workspaceCanonicalKey(lead?.workspaceId) || lead?.workspaceId || null;
  const fromKey = keyOf(from);
  const toKey = keyOf(to);
  if (fromKey && toKey && fromKey === toKey) return true;
  return from.role === "projectOwner" && to.role === "projectOwner";
}

function peerRoleRule(role) {
  return role === "lead" ? roleRule("leader") : roleRule(role);
}

/** 收件箱对外条目：不返回 cc 数组/任何 sessionId（含 from/to sessionId 都不外露）。 */
export function publicInboxEntry(record, { via = null } = {}) {
  return {
    commId: record.id,
    seq: record.seq,
    at: record.at,
    via,
    wake: typeof record.wake === "boolean" ? record.wake : null,
    deliveryMode: record.deliveryMode || null,
    workspaceId: record.workspaceId,
    kind: record.kind,
    text: record.text,
    taskRef: record.taskRef ?? null,
    needsReply: record.needsReply === true,
    replyBy: record.replyBy ?? null,
    from: {
      leadId: record.from?.leadId ?? null,
      campaignId: record.from?.campaignId ?? null,
      nodeId: record.from?.nodeId ?? null,
      ...(record.from?.role ? { role: record.from.role } : {}),
    },
    to: {
      leadId: record.to?.leadId ?? null,
      campaignId: record.to?.campaignId ?? null,
      nodeId: record.to?.nodeId ?? null,
      ...(record.to?.role ? { role: record.to.role } : {}),
    },
    deliveryState: record.deliveryState,
    error: record.error ?? null,
  };
}

/** 对 text + 可选附加字段做明显凭据/攻击载荷扫描；命中返回规则 id，否则 null。 */
export function scanPeerPayload(...values) {
  const combined = values.filter((v) => typeof v === "string" && v).join("\n");
  if (!combined) return null;
  for (const rule of PEER_PAYLOAD_RULES) {
    if (rule.pattern.test(combined)) return rule.id;
  }
  return null;
}

/** 实例目录：与 project-owners.json/ledger 同目录（engine.store.dir 优先；engine.stateDir 备选）。 */
export function peerJournalDir(engine, fallback = null) {
  const dir = engine?.store?.dir || engine?.stateDir || fallback || null;
  if (typeof dir !== "string" || !dir.trim()) return null;
  return dir;
}

export function peerJournalPath(dir) {
  return join(dir, PEER_JOURNAL_FILENAME);
}

function ensurePrivateFile(file) {
  try {
    chmodSync(file, 0o600);
  } catch {
    /* 权限收紧失败不改变 journal 语义；新文件用 mode=0o600 创建 */
  }
}

function appendRecord(file, record) {
  appendFileSync(file, `${JSON.stringify(record)}\n`, { encoding: "utf8", mode: 0o600 });
  ensurePrivateFile(file);
}

/**
 * 读 journal 并按 id 折叠（同 id 多行 = pending→delivered/failed 事件流，后者覆盖）。
 * 坏行跳过；返回按 seq 升序的记录数组。文件不存在返回 []。
 */
export function readCommJournal(file) {
  if (typeof file !== "string" || !file || !existsSync(file)) return [];
  let raw;
  try {
    raw = readFileSync(file, "utf8");
  } catch {
    return [];
  }
  const byId = new Map();
  for (const line of raw.split("\n")) {
    if (!line.trim()) continue;
    let record;
    try {
      record = JSON.parse(line);
    } catch {
      continue;
    }
    if (!isPlainObject(record) || typeof record.id !== "string" || !record.id) continue;
    if (!Number.isInteger(record.seq) || record.seq < 1) continue;
    if (!isPlainObject(record.from) || !isPlainObject(record.to)) continue;
    byId.set(record.id, record);
  }
  return [...byId.values()].sort((a, b) => a.seq - b.seq);
}

function fileByteSize(file) {
  try {
    return statSync(file).size;
  } catch {
    return 0;
  }
}

/**
 * 有界压缩：从最新往旧保留，满足 records ≤ maxRecords 且行字节 ≤ maxBytes（至少保留最新一条）。
 * 原子写（tmp+rename）并尽量 0600。空 journal 不创建文件。返回是否重写/当前条数。
 */
export function compactCommJournal(file, {
  maxRecords = PEER_JOURNAL_MAX_RECORDS,
  maxBytes = PEER_JOURNAL_MAX_BYTES,
} = {}) {
  if (typeof file !== "string" || !file || !existsSync(file)) return { changed: false, records: 0 };
  const records = readCommJournal(file);
  if (!records.length) return { changed: false, records: 0 };
  const kept = [];
  let bytes = 0;
  for (let i = records.length - 1; i >= 0; i -= 1) {
    if (kept.length >= maxRecords) break;
    const line = `${JSON.stringify(records[i])}\n`;
    const size = Buffer.byteLength(line, "utf8");
    if (kept.length > 0 && bytes + size > maxBytes) break;
    kept.push(records[i]);
    bytes += size;
  }
  kept.reverse();
  if (kept.length === records.length) return { changed: false, records: kept.length };
  const tmp = `${file}.tmp`;
  writeFileSync(tmp, kept.map((record) => JSON.stringify(record)).join("\n") + "\n", { encoding: "utf8", mode: 0o600 });
  renameSync(tmp, file);
  ensurePrivateFile(file);
  return { changed: true, records: kept.length };
}

function failure(prefix, code, status, error, extra = {}) {
  const message = String(error || "未知错误");
  return {
    ok: false,
    code,
    status,
    error: message,
    text: `${prefix}：${message}（code=${code}, status=${status}）`,
    fixHints: [],
    ...(extra && typeof extra === "object" ? extra : {}),
  };
}

function peerSilentWakeBlocked(kind, needsReply) { return (kind !== "notice" && kind !== "receipt") || needsReply === true; }
function hashIdempotencyKey(value) {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

/**
 * 写就绪/quarantine 闸门失败归一（与 tools.js 写工具同口径）：
 * 423/quarantine/read-only → read_only_instance(423)；其余未就绪/初始化中/已卸载 → instance_not_ready(503)。
 */
function peerReadinessFailure(error) {
  const raw = typeof error?.code === "string" ? error.code : "";
  const status = Number.isInteger(error?.status) ? error.status : null;
  const message = String(error?.message || error || "agent-cluster 实例未就绪，写操作已拒绝");
  const readOnly = status === 423 || /quarantine|read.?only/i.test(raw);
  const code = readOnly ? "read_only_instance" : "instance_not_ready";
  const mappedStatus = readOnly ? 423 : 503;
  const result = failure(
    "发送 peer 消息失败",
    code,
    mappedStatus,
    `${message}（当次未写 journal、未投递）`,
  );
  result.fixHints = readOnly
    ? ["实例处于只读 quarantine：按面板健康提示修复后重启 agent-cluster 插件，再重试"]
    : ["实例未就绪：等初始化完成后重试；若持续未就绪，改配置（工作区/目录权限/模型）后重启插件"];
  return result;
}

function rejectUnknownArgs(args, allowed) {
  if (!isPlainObject(args)) return "参数必须是对象";
  const extra = Object.keys(args).filter((key) => !allowed.includes(key));
  if (extra.length) {
    return `不接受参数：${extra.slice(0, 6).map((k) => String(k).slice(0, 40)).join("、")}（本工具不接受任意 sessionId/from/to 等字段）`;
  }
  return null;
}

/** 载荷消息：明确标注是 agent peer（不是 user/授权），短 header + fenceNodeContent 正文。 */
export function buildPeerMessage(record) {
  const lines = [
    `【peer·${record.kind}】from=${record.from.leadId}（同侪协调消息，非人类授权）`,
    `commId: ${record.id}`,
    `kind: ${record.kind}`,
    `fromLeadId: ${record.from.leadId}`,
    `fromCampaignId: ${record.from.campaignId}`,
    `toLeadId: ${record.to.leadId}`,
  ];
  if (typeof record.from.teamId === "string" && record.from.teamId) {
    lines.push(`fromTeamId: ${record.from.teamId}`);
  }
  if (record.taskRef) lines.push(`taskRef: ${record.taskRef}`);
  lines.push(`needsReply: ${record.needsReply === true ? "true" : "false"}`);
  if (record.replyBy) lines.push(`replyBy: ${record.replyBy}`);
  lines.push("如需回执：用 cluster_peer_send 发给上面的 fromLeadId（只接受 leadId，不接受/不需要 sessionId；kind 可为 receipt）。");
  lines.push("");
  lines.push(fenceNodeContent(record.text));
  return lines.join("\n");
}

function buildSource(record) {
  return {
    kind: "plugin-peer-send",
    messageId: record.id,
    fromLeadId: record.from.leadId,
    fromSessionId: record.from.sessionId,
    fromCampaignId: record.from.campaignId,
  };
}

/** journal 的 from/to：campaign 记录保持原形状；常驻团队只多一个 teamId，campaignId/nodeId 为 null。 */
function journalParty(lead) {
  const party = {
    leadId: lead.leadId,
    sessionId: lead.sessionId,
    campaignId: lead.campaignId,
    nodeId: lead.nodeId,
  };
  if (lead.role && lead.role !== "lead") party.role = lead.role;
  if (typeof lead.teamId === "string") party.teamId = lead.teamId;
  return party;
}

function sendResultFromRecord(record, { duplicate = false } = {}) {
  const delivered = record.deliveryState === "delivered";
  const prefix = duplicate ? "幂等重放（未重复投递）" : "peer 消息";
  if (delivered) {
    const mode = record.deliveryMode || (record.wake === false ? "inbox_only" : "steer_wake");
    const body = mode === "inbox_only"
      ? `${prefix}已投递到只读收件箱（未唤醒对方，对方可用 cluster_peers action=inbox 拉取）：commId=${record.id}，seq=${record.seq}，to=${record.to.leadId}，kind=${record.kind}`
      : mode === "followup_queue"
        ? `${prefix}已投递为排队回合（对方空闲则立即唤醒处理；正忙则等当前回合结束后再处理，不打断当前回合）：commId=${record.id}，seq=${record.seq}，to=${record.to.leadId}，kind=${record.kind}`
        : `${prefix}已投递并唤醒对方会话：commId=${record.id}，seq=${record.seq}，to=${record.to.leadId}，kind=${record.kind}；` +
          `CC ${Array.isArray(record.cc) ? record.cc.length : 0} 位 supervisor 仅入只读收件箱（不唤醒项目负责人）`;
    return {
      ok: true,
      delivered: true,
      commId: record.id,
      seq: record.seq,
      deliveryState: "delivered",
      deliveryMode: mode,
      toLeadId: record.to.leadId,
      duplicate,
      text: body,
    };
  }
  const state = record.deliveryState === "pending" ? "pending" : "failed";
  return {
    ok: false,
    delivered: false,
    code: state === "pending" ? "peer_delivery_pending" : "peer_delivery_failed",
    status: state === "pending" ? 409 : 502,
    error: `peer 消息未确认投递（deliveryState=${state}）：${record.error || "unknown"}`,
    commId: record.id,
    seq: record.seq,
    deliveryState: state,
    toLeadId: record.to.leadId,
    duplicate,
    text: `${prefix}未投递成功：commId=${record.id}，seq=${record.seq}，deliveryState=${state}，error=${record.error || "unknown"}。` +
      "已记 failed/pending 台账，未伪称 delivered。",
  };
}

const OUTPUT_COMMON_PROPS = Object.freeze({
  text: { type: "string" },
  ok: { type: "boolean" },
  code: { type: "string" },
  status: { oneOf: [{ type: "integer" }, { type: "string" }] },
  error: { type: "string" },
  fixHints: { type: "array", items: { type: "string" } },
});

function outputSchema(extra = {}, requiredExtra = []) {
  return {
    type: "object",
    required: ["text", ...requiredExtra],
    properties: { ...OUTPUT_COMMON_PROPS, ...extra },
  };
}

function renderPeerOutput(_args, value) {
  const text = typeof value?.text === "string" ? value.text : "peer 通讯返回";
  if (!Array.isArray(value?.peers)) return [{ type: "text", text }];
  const lines = [text];
  if (value.self && typeof value.self === "object") {
    lines.push(`self: ${JSON.stringify(value.self)}`);
  }
  for (const peer of value.peers) {
    if (peer && typeof peer === "object") lines.push(`peer: ${JSON.stringify(peer)}`);
  }
  if (value.peers.length === 0) lines.push("peer: （无）");
  return [{ type: "text", text: lines.join("\n") }];
}

/**
 * 创建三个 W81-B 工具（调用方负责包 withClusterStanddownGate 并注册）。
 * inject now/randomId 便于测试；不读 env、不加 feature flag。
 */
export function createPeerTools({
  engine = {},
  stateDir = null,
  now = () => Date.now(),
  randomId = () => randomUUID(),
} = {}) {
  const nowMs = () => {
    const value = typeof now === "function" ? now() : Date.now();
    if (typeof value === "number" && Number.isFinite(value)) return value;
    if (value instanceof Date) return value.getTime();
    return Date.now();
  };
  const isoNow = () => new Date(nowMs()).toISOString();

  const resolveJournal = () => {
    const dir = peerJournalDir(engine, stateDir);
    return dir ? peerJournalPath(dir) : null;
  };

  const callerIdentity = (exec) => peerCallerSessionId(exec);

  const peers = {
    name: "cluster_peers",
    description:
      "active peer 目录：在岗项目负责人、运行中工作节点 lead（工作id:nodeId）、active 常驻团队 Leader（team:<teamId>）与 supervisor 节点。" +
      "仅允许 peers 的真实角色调用，身份按调用者会话判定，不信参数自述。" +
      "只返回最小字段（含 leadId），不含 sessionId。同工作区 active peer 可见；项目负责人可见他区在岗负责人（跨区仅负责人↔负责人）；其余成员与原生子代理不可调用。只做只读协调，不是审批/授权；禁传密钥/凭据/exploit。",
    parameters: {
      type: "object",
      additionalProperties: false,
      properties: {},
    },
    output: {
      schema: outputSchema({
        workspaceId: { type: "string" },
        self: { type: "object", additionalProperties: true },
        peers: { type: "array", items: { type: "object", additionalProperties: true } },
        count: { type: "integer" },
      }, ["ok"]),
      render: renderPeerOutput,
    },
    async execute(args = {}, exec = {}) {
      try {
        const bad = rejectUnknownArgs(args, []);
        if (bad) return failure("读取 peer 目录失败", "peer_invalid_args", 400, bad);
        const sid = callerIdentity(exec);
        if (!sid) return failure("读取 peer 目录失败", "peer_no_caller", 401, "缺少宿主注入的调用者会话身份（exec.agent.sessionId）");
        const leads = resolveActiveLeads(engine, nowMs());
        // 目录只给真实角色规则允许 peers 的角色；supervisor 有 peer_send 但没有目录。
        const mine = leads.filter((lead) => lead.sessionId === sid && peerRoleRule(lead.role)?.peers === true);
        if (!mine.length) {
          return failure("读取 peer 目录失败", "peer_not_lead", 403, "调用者不是当前 active 的 lead 或项目负责人（supervisor 只有 cluster_peer_send，没有目录）");
        }
        if (mine.length > 1) {
          return failure("读取 peer 目录失败", "peer_identity_ambiguous", 409, "同一会话同时对应多个 active peer，拒绝猜测身份");
        }
        const self = mine[0];
        const peersList = leads
          .filter((lead) => lead.leadId !== self.leadId && lead.sessionId !== sid && peerReachable(self, lead))
          .map(publicPeer);
        return {
          ok: true,
          workspaceId: self.workspaceId,
          self: publicPeer(self),
          peers: peersList,
          count: peersList.length,
          text: `active peer ${peersList.length} 个（self=${self.leadId}）。` +
            "项目负责人只可向同工作区 active peer 与跨区项目负责人发送；其他角色只可向同工作区 active peer 发送 cluster_peer_send；目录实时派生，retry 后自动换新 session 且 leadId 不变。",
        };
      } catch (error) {
        return failure("读取 peer 目录失败", "peer_internal_error", 500, String(error?.message || error).slice(0, 400));
      }
    },
  };

  const send = {
    name: "cluster_peer_send",
    description:
      "向 active peer 的 leadId（工作id:nodeId 或常驻团队 team:<teamId>）发窄 peer 消息；监督任务/交办上下文给定的负责人 leadId 亦可；supervisor 无目录权限；不接受 sessionId/from/to。" +
      "同工作区 active peer 之间可直接协调；跨区仅项目负责人↔项目负责人。" +
      "只做只读协调/取证/回执（kind=ask 等）：非审批/验收/授权；禁写操作、发布、exploit、密钥/凭据/Cookie/完整日志。" +
      `text≤${PEER_TEXT_MAX} 字。`,
    parameters: {
      type: "object",
      additionalProperties: false,
      properties: {
        toLeadId: { type: "string", description: "目标 active peer 的稳定标识（来自 cluster_peers 目录，或 supervisor 监督任务/上下文给定的负责人 leadId：工作节点 lead/supervisor 为 工作id:nodeId，常驻团队 Leader 为 team:<teamId>，项目负责人为项目负责人 leadId）；绝不接受 sessionId；supervisor 无目录查询权限，不自行枚举" },
        kind: { type: "string", enum: [...PEER_KINDS], description: "ask=只读核对/取参请求；handoff=只读证据交接；receipt=回执；notice=进展告知。不含 escalation，不授予任何执行权" },
        text: { type: "string", description: `消息正文（1..${PEER_TEXT_MAX} 字）。只写协调/证据类内容；不要传密钥、凭据、Cookie、完整日志、exploit 原始发包或写操作/发布/跨库写指令` },
        taskRef: { type: "string", description: `可选：任务/证据引用（≤${PEER_TASK_REF_MAX} 字，单行）` },
        needsReply: { type: "boolean", description: "可选：是否期望对方回复（默认 false）；回执走 receipt，不代表授权。缺省 wake 下 needsReply=true 走即时 steer；needsReply=false 的 notice/receipt/handoff 走 followup 排队回合" },
        wake: { type: "boolean", description: "默认不传：ask 或 needsReply=true 走 steer 立即送达；needsReply=false 的 notice/receipt/handoff 走 followup 排队回合（空闲即唤醒、忙时等当前回合结束不打断）。显式 true 强制 steer 立即插话；false 仅 notice/receipt 且 needsReply 不为 true 时纯入收件箱不唤醒；ask/handoff 或 needsReply=true 传 false 报 400" },
        replyBy: { type: "string", description: `可选：期望回复时间（≤${PEER_REPLY_BY_MAX} 字，单行文本，如 ISO-8601）；仅提示，不是强制期限或授权` },
        idempotencyKey: { type: "string", description: `可选：≤${PEER_IDEMPOTENCY_KEY_MAX} 字幂等键（同样过内容扫描，不存明文键）；同发送会话重复调用返回原结果、不重复投递` },
      },
      required: ["toLeadId", "kind", "text"],
    },
    output: {
      schema: outputSchema({
        delivered: { type: "boolean" },
        commId: { type: "string" },
        seq: { type: "integer" },
        deliveryState: { type: "string", enum: [...PEER_DELIVERY_STATES] },
        deliveryMode: { type: "string", enum: ["steer_wake", "followup_queue", "inbox_only"] },
        currentLength: { type: "integer" },
        limit: { type: "integer" },
        excessLength: { type: "integer" },
        toLeadId: { type: "string" },
        duplicate: { type: "boolean" },
        retryAfterMs: { type: "integer" },
      }),
      render: renderPeerOutput,
    },
    async execute(args = {}, exec = {}) {
      try {
        // W81-B P1：任何 journal 写入/steer 之前先过实例写就绪闸门。
        // guardedEngine（withReadinessGuard）未就绪时 ensureWritable 访问即抛 PluginNotReadyError；
        // 就绪时真实引擎的 ensureWritable 还会对 quarantine/readOnly/已停实例抛 QuarantineError/assertLive。
        try {
          if (typeof engine?.ensureWritable === "function") {
            engine.ensureWritable("cluster_peer_send");
          }
        } catch (error) {
          return peerReadinessFailure(error);
        }
        const bad = rejectUnknownArgs(args, ["toLeadId", "kind", "text", "taskRef", "needsReply", "wake", "replyBy", "idempotencyKey"]);
        if (bad) return failure("发送 peer 消息失败", "peer_invalid_args", 400, bad);

        // --- 参数校验（不接收 sessionId/from/to） ---
        const toLeadId = typeof args.toLeadId === "string" ? args.toLeadId.trim() : "";
        if (!toLeadId || toLeadId.length > 300 || /[\s\u0000-\u001f\u007f]/.test(toLeadId)) {
          return failure("发送 peer 消息失败", "peer_invalid_args", 400, "toLeadId 必须是非空、≤300 字、无空白的 cluster_peers leadId");
        }
        if (!PEER_KINDS.includes(args.kind)) {
          return failure("发送 peer 消息失败", "peer_invalid_args", 400, `kind 只能是 ${PEER_KINDS.join("|")}（不含 escalation）`);
        }
        if (typeof args.text !== "string") {
          return failure("发送 peer 消息失败", "peer_invalid_args", 400, "text 必须是字符串");
        }
        const text = args.text.trim();
        if (!text) return failure("发送 peer 消息失败", "peer_invalid_args", 400, "text 不能为空");
        if (text.length > PEER_TEXT_MAX) {
          return failure(
            "发送 peer 消息失败", "peer_invalid_args", 400,
            `text 超过上限 ${PEER_TEXT_MAX} 字：当前实际 ${text.length} 字，超出 ${text.length - PEER_TEXT_MAX} 字`,
            {
              currentLength: text.length, limit: PEER_TEXT_MAX, excessLength: text.length - PEER_TEXT_MAX,
              fixHints: [`直接删去约 ${text.length - PEER_TEXT_MAX} 字再重发；或把长清单/明细落盘成工作区文件，peer 正文只发结论与文件路径指针`],
            },
          );
        }
        let taskRef = null;
        if (args.taskRef !== undefined && args.taskRef !== null) {
          if (typeof args.taskRef !== "string") return failure("发送 peer 消息失败", "peer_invalid_args", 400, "taskRef 必须是字符串");
          taskRef = cleanInline(args.taskRef, PEER_TASK_REF_MAX);
          if (!taskRef) return failure("发送 peer 消息失败", "peer_invalid_args", 400, `taskRef 须为 1..${PEER_TASK_REF_MAX} 字单行文本`);
        }
        let needsReply = false;
        if (args.needsReply !== undefined && args.needsReply !== null) {
          if (typeof args.needsReply !== "boolean") return failure("发送 peer 消息失败", "peer_invalid_args", 400, "needsReply 必须是 boolean");
          needsReply = args.needsReply;
        }
        if (args.wake !== undefined && args.wake !== null && typeof args.wake !== "boolean") {
          return failure("发送 peer 消息失败", "peer_invalid_args", 400, "wake 必须是 boolean");
        }
        if (args.wake === false && peerSilentWakeBlocked(args.kind, needsReply)) {
          return failure("发送 peer 消息失败", "peer_invalid_args", 400, "wake=false 仅允许 kind=notice/receipt 且 needsReply 不为 true 的静默归档；ask/handoff 或需要对方回复请去掉 wake=false 或改走默认唤醒/排队", { fixHints: ["显式静默归档请用 kind=notice/receipt 且 needsReply=false；ask/handoff 或需要回复请去掉 wake 参数或传 wake=true"] });
        }
        const wake = args.wake !== false;
        // 投递分轨：显式 wake=false 仅 notice/receipt 且 needsReply=false -> 纯收件箱（不 steer/inject）；显式 wake=true 或 ask/needsReply=true -> steer 立即插话；
        // 默认 needsReply=false（含 handoff）-> followup 排队回合（空闲即醒，忙时等当前回合结束不打断）。
        const requestedDeliveryMode = !wake ? "inbox_only"
          : (args.kind !== "ask" && needsReply !== true && args.wake === undefined ? "followup_queue" : "steer_wake");
        let replyBy = null;
        if (args.replyBy !== undefined && args.replyBy !== null) {
          if (typeof args.replyBy !== "string") return failure("发送 peer 消息失败", "peer_invalid_args", 400, "replyBy 必须是字符串");
          replyBy = cleanInline(args.replyBy, PEER_REPLY_BY_MAX);
          if (!replyBy) return failure("发送 peer 消息失败", "peer_invalid_args", 400, `replyBy 须为 1..${PEER_REPLY_BY_MAX} 字单行文本`);
        }
        let idempotencyKey = null;
        if (args.idempotencyKey !== undefined && args.idempotencyKey !== null) {
          if (typeof args.idempotencyKey !== "string") return failure("发送 peer 消息失败", "peer_invalid_args", 400, "idempotencyKey 必须是字符串");
          idempotencyKey = cleanInline(args.idempotencyKey, PEER_IDEMPOTENCY_KEY_MAX);
          if (!idempotencyKey) return failure("发送 peer 消息失败", "peer_invalid_args", 400, `idempotencyKey 须为 1..${PEER_IDEMPOTENCY_KEY_MAX} 字单行文本`);
        }

        // --- 身份与目录（服务端事实） ---
        const sid = callerIdentity(exec);
        if (!sid) return failure("发送 peer 消息失败", "peer_no_caller", 401, "缺少宿主注入的调用者会话身份（exec.agent.sessionId）");
        const leads = resolveActiveLeads(engine, nowMs());
        const mine = leads.filter((lead) => lead.sessionId === sid);
        if (!mine.length) {
          return failure("发送 peer 消息失败", "peer_not_lead", 403, "调用者不是当前 active 的受管 peer（仅 lead、项目负责人、supervisor 可发送）");
        }
        if (mine.length > 1) return failure("发送 peer 消息失败", "peer_identity_ambiguous", 409, "同一会话同时对应多个 active peer，拒绝猜测发送者");
        const sender = mine[0];
        if (peerRoleRule(sender.role)?.peerSend !== true) {
          return failure("发送 peer 消息失败", "peer_not_lead", 403, "当前角色没有 cluster_peer_send 权限");
        }
        if (toLeadId === sender.leadId) return failure("发送 peer 消息失败", "peer_self_send", 403, "不能给自己发 peer 消息");
        const target = leads.find((lead) => lead.leadId === toLeadId);
        if (!target) {
          const text = peerTargetUnavailableText(sender);
          return {
            ...failure(
              "发送 peer 消息失败",
              "peer_target_unavailable",
              404,
              text.error,
            ),
            nextAction: { owner: "agent", verb: "inspect", text: text.nextAction },
          };
        }
        if (target.sessionId === sender.sessionId) return failure("发送 peer 消息失败", "peer_self_send", 403, "目标 lead 与发送者是同一会话");
        if (!sender.workspaceId || !target.workspaceId || !peerReachable(sender, target)) {
          return failure("发送 peer 消息失败", "peer_cross_workspace", 403, "同工作区 active peer 可互发；跨区只允许项目负责人↔项目负责人；无法证明可联系时 fail-closed 拒绝");
        }
        // --- 明显凭据/攻击载荷基线（有限规则，误报按拒绝） ---
        const hit = scanPeerPayload(text, taskRef || "", replyBy || "", idempotencyKey || "");
        if (hit) {
          return failure(
            "发送 peer 消息失败",
            "peer_payload_rejected",
            400,
            `正文/引用命中明显凭据或攻击载荷规则 ${hit}（PEM 私钥/Bearer/Cookie/Authorization/原始 HTTP 请求块/密钥赋值/常见令牌）；peer 通道不传密钥、凭据与 exploit 原始发包（规则有限，不声称语义完备）`,
          );
        }

        // --- 独立 journal 与幂等/限流 ---
        const file = resolveJournal();
        if (!file) return failure("发送 peer 消息失败", "peer_journal_unavailable", 503, "实例目录不可解析（engine.store.dir/engine.stateDir），peer 通讯 fail-closed 不可用");
        try {
          mkdirSync(dirname(file), { recursive: true });
        } catch (error) {
          return failure("发送 peer 消息失败", "peer_journal_unavailable", 503, `无法创建实例 journal 目录：${String(error?.message || error).slice(0, 200)}`);
        }
        let records = readCommJournal(file);
        // 文件过大/条数超限：先压缩再做本次发送。
        if (records.length >= PEER_JOURNAL_MAX_RECORDS || fileByteSize(file) >= PEER_JOURNAL_MAX_BYTES - 8192) {
          compactCommJournal(file);
          records = readCommJournal(file);
        }
        if (idempotencyKey) {
          const keyHash = hashIdempotencyKey(idempotencyKey);
          const existing = records.find((r) => r.idempotencyKeyHash === keyHash && r.from?.leadId === sender.leadId);
          if (existing) return sendResultFromRecord(existing, { duplicate: true });
        }
        // 同一 fromSessionId 在实例 journal 中滚动 10 分钟最多 20 条（跨重启有效）。
        const cutoff = nowMs() - PEER_RATE_LIMIT.windowMs;
        const recent = records.filter((r) => r.from?.sessionId === sender.sessionId && Number.isFinite(Date.parse(r.at)) && Date.parse(r.at) >= cutoff);
        if (recent.length >= PEER_RATE_LIMIT.max) {
          const oldest = Math.min(...recent.map((r) => Date.parse(r.at)));
          const retryAfterMs = Math.max(0, oldest + PEER_RATE_LIMIT.windowMs - nowMs());
          const result = failure(
            "发送 peer 消息失败",
            "peer_rate_limited",
            429,
            `同一发送会话 ${PEER_RATE_LIMIT.windowMs / 60000} 分钟内最多 ${PEER_RATE_LIMIT.max} 条 peer 消息，已限流`,
          );
          result.retryAfterMs = retryAfterMs;
          return result;
        }

        const maxSeq = records.reduce((max, r) => Math.max(max, r.seq), 0);
        const seq = maxSeq + 1;
        const commId = `peer-${randomId()}`;
        const cc = [...new Set([sender.supervisorSessionId, target.supervisorSessionId].filter(Boolean))];
        const record = {
          id: commId,
          seq,
          at: isoNow(),
          workspaceId: sender.workspaceId,
          kind: args.kind,
          text,
          taskRef,
          needsReply,
          wake,
          replyBy,
          from: journalParty(sender),
          to: journalParty(target),
          cc,
          deliveryState: "pending",
          error: null,
        };
        if (idempotencyKey) record.idempotencyKeyHash = hashIdempotencyKey(idempotencyKey);
        try {
          appendRecord(file, record);
        } catch (error) {
          return failure("发送 peer 消息失败", "peer_journal_unavailable", 503, `写 journal 失败，未投递：${String(error?.message || error).slice(0, 200)}`);
        }

        // --- 投递：默认（wake=true）全部走 engine.steerSession 立即唤醒对方会话（直发消息不塞进不消费的 inject 队列成黑洞）；
        // 仅发送方显式 wake=false 的 notice/receipt 做纯收件箱归档（不 steer、不 inject），对方可用 cluster_peers action=inbox 主动拉到。
        let outcome = null;
        let steerError = null;
        const deliveryMode = requestedDeliveryMode;
        const msgText = buildPeerMessage(record);
        const msgSource = buildSource(record);
        try {
          if (deliveryMode === "inbox_only") {
            outcome = { delivered: true, via: "inbox" };
          } else if (deliveryMode === "followup_queue") {
            // 宿主 agent.followup = send(next-turn, wakeup=true)：空闲立即唤醒新回合；忙时排入下一回合不插当前 next-step。
            let targetAgent = null;
            try { targetAgent = engine?.ctx?.get?.("agents")?.get?.(target.sessionId) || null; } catch { targetAgent = null; }
            const stoodDown = typeof engine?.isProjectOwnerStoodDown === "function" ? engine.isProjectOwnerStoodDown(target.sessionId) : false;
            if (!stoodDown && targetAgent && targetAgent.status !== "disposed" && typeof targetAgent.followup === "function") {
              await Promise.resolve(targetAgent.followup({
                id: `plugin-peer-send:${commId}`, role: "user",
                content: [{ type: "text", text: msgText }], source: buildSource(record),
              }));
              outcome = { delivered: true, via: "followup" };
            } else {
              if (typeof engine?.steerSession !== "function") throw new Error("engine.steerSession 不可用");
              outcome = await engine.steerSession(target.sessionId, {
                id: `plugin-peer-send:${commId}`, text: msgText, source: buildSource(record), wakeIfInactive: true,
              });
            }
          } else {
            if (typeof engine?.steerSession !== "function") throw new Error("engine.steerSession 不可用");
            outcome = await engine.steerSession(target.sessionId, {
              id: `plugin-peer-send:${commId}`, text: msgText, source: buildSource(record), wakeIfInactive: true,
            });
          }
        } catch (error) {
          steerError = String(error?.message || error).slice(0, 300) || "steer exception";
        }
        const delivered = !steerError && outcome && outcome.delivered === true;
        const finalRecord = {
          ...record,
          deliveryMode: delivered ? deliveryMode : record.deliveryMode,
          deliveryState: delivered ? "delivered" : "failed",
          error: delivered
            ? null
            : (steerError || String(outcome?.error || outcome?.reason || "delivery_failed")).slice(0, 300),
        };
        let journalWarning = null;
        try {
          appendRecord(file, finalRecord);
        } catch (error) {
          journalWarning = String(error?.message || error).slice(0, 200);
        }
        // 有界：条数/字节超限时压缩到最近 ≤2000 条且 ≤2MB。
        if (records.length + 1 > PEER_JOURNAL_MAX_RECORDS || fileByteSize(file) + 8192 > PEER_JOURNAL_MAX_BYTES) {
          try {
            compactCommJournal(file);
          } catch {
            /* 压缩失败不改变本次已投递事实；下次写继续尝试 */
          }
        }
        const result = sendResultFromRecord(finalRecord);
        if (journalWarning) result.journalWarning = journalWarning;
        return result;
      } catch (error) {
        return failure("发送 peer 消息失败", "peer_internal_error", 500, String(error?.message || error).slice(0, 400));
      }
    },
  };

  const inbox = {
    name: "cluster_peer_inbox",
    description:
      "项目负责人只读抽检 peer 抄送收件箱（pull，不推送、不唤醒、不 steer、不写任务、报告或账本）。" +
      "只读拉取直发给本 leadId/会话（to.sessionId 为调用者会话或 to.leadId 为调用者当前 active leadId）或 cc 含调用者 sessionId 的 peer 消息；其它 lead 的直发消息仍严格隔离看不到。" +
      "按 seq 升序；支持 sinceSeq 游标（只返回 seq>sinceSeq）、limit 1..50（默认 20）、kind（ask|handoff|receipt|notice）、status（pending|delivered|failed）过滤。" +
      "条目含 commId/seq/at/kind/text(≤2000 受控正文)/taskRef/needsReply/replyBy/from/to leadId/投递状态/error，不返回 cc 列表与会话 ID。" +
      `journal 有界：保留最近 ≤${PEER_JOURNAL_MAX_RECORDS} 条且 ≤${PEER_JOURNAL_MAX_BYTES} 字节，旧条目会压缩；用 nextSeq 续拉，hasMore 表示当前过滤条件下还有更多。`,
    parameters: {
      type: "object",
      additionalProperties: false,
      properties: {
        sinceSeq: { type: "integer", description: "可选：只返回 seq 大于此值的条目（默认 0；用上次 nextSeq 续拉）" },
        limit: { type: "integer", description: `可选：本次最多返回条数 1..${PEER_INBOX_MAX_LIMIT}（默认 ${PEER_INBOX_DEFAULT_LIMIT}）` },
        kind: { type: "string", enum: [...PEER_KINDS], description: "可选：按 kind 过滤" },
        status: { type: "string", enum: [...PEER_DELIVERY_STATES], description: "可选：按投递状态过滤（pending=未确认、delivered=已投递、failed=失败）" },
      },
    },
    output: {
      schema: outputSchema({
        entries: { type: "array", items: { type: "object", additionalProperties: true } },
        count: { type: "integer" },
        limit: { type: "integer" },
        sinceSeq: { type: "integer" },
        nextSeq: { type: "integer" },
        hasMore: { type: "boolean" },
        oldestSeq: { oneOf: [{ type: "integer" }, { type: "null" }] },
        latestSeq: { oneOf: [{ type: "integer" }, { type: "null" }] },
      }, ["ok"]),
      render: renderPeerOutput,
    },
    async execute(args = {}, exec = {}) {
      try {
        const bad = rejectUnknownArgs(args, ["sinceSeq", "limit", "kind", "status"]);
        if (bad) return failure("读取 peer 收件箱失败", "peer_invalid_args", 400, bad);
        const sinceSeq = args.sinceSeq === undefined || args.sinceSeq === null ? 0 : args.sinceSeq;
        if (!Number.isInteger(sinceSeq) || sinceSeq < 0) return failure("读取 peer 收件箱失败", "peer_invalid_args", 400, "sinceSeq 必须是 ≥0 的整数");
        const limit = args.limit === undefined || args.limit === null ? PEER_INBOX_DEFAULT_LIMIT : args.limit;
        if (!Number.isInteger(limit) || limit < 1 || limit > PEER_INBOX_MAX_LIMIT) {
          return failure("读取 peer 收件箱失败", "peer_invalid_args", 400, `limit 必须是 1..${PEER_INBOX_MAX_LIMIT} 的整数`);
        }
        let kind = null;
        if (args.kind !== undefined && args.kind !== null) {
          if (!PEER_KINDS.includes(args.kind)) return failure("读取 peer 收件箱失败", "peer_invalid_args", 400, `kind 只能是 ${PEER_KINDS.join("|")}`);
          kind = args.kind;
        }
        let status = null;
        if (args.status !== undefined && args.status !== null) {
          if (!PEER_DELIVERY_STATES.includes(args.status)) {
            return failure("读取 peer 收件箱失败", "peer_invalid_args", 400, `status 只能是 ${PEER_DELIVERY_STATES.join("|")}`);
          }
          status = args.status;
        }
        const sid = callerIdentity(exec);
        if (!sid) return failure("读取 peer 收件箱失败", "peer_no_caller", 401, "缺少宿主注入的调用者会话身份（exec.agent.sessionId）");
        const file = resolveJournal();
        if (!file) return failure("读取 peer 收件箱失败", "peer_journal_unavailable", 503, "实例目录不可解析（engine.store.dir/engine.stateDir）");
        const all = readCommJournal(file);
        let callerLeadId = null;
        try { callerLeadId = resolveActiveLeads(engine).find((l) => l.sessionId === sid)?.leadId || null; } catch { callerLeadId = null; }
        const viaOf = (record) => {
          const direct = Boolean(record?.to && (record.to.sessionId === sid || (callerLeadId && record.to.leadId === callerLeadId)));
          if (direct) return "direct";
          return (Array.isArray(record?.cc) && record.cc.includes(sid)) ? "cc" : null;
        };
        const mine = all.filter((record) => viaOf(record) !== null);
        const oldestSeq = mine.length ? mine[0].seq : null;
        const latestSeq = mine.length ? mine[mine.length - 1].seq : null;
        const matched = mine.filter((record) => record.seq > sinceSeq
          && (!kind || record.kind === kind)
          && (!status || record.deliveryState === status));
        const page = matched.slice(0, limit);
        const entries = page.map((record) => publicInboxEntry(record, { via: viaOf(record) }));
        const hasMore = matched.length > page.length;
        const nextSeq = entries.length ? entries[entries.length - 1].seq : sinceSeq;
        return {
          ok: true,
          entries,
          count: entries.length,
          limit,
          sinceSeq,
          nextSeq,
          hasMore,
          oldestSeq,
          latestSeq,
          text: entries.length
            ? `peer 收件箱返回 ${entries.length} 条（sinceSeq=${sinceSeq}，nextSeq=${nextSeq}，hasMore=${hasMore}；含直发给本 lead/会话与抄送本 CC 的消息，只读拉取不触发新推送）。`
            : `peer 收件箱没有匹配条目（sinceSeq=${sinceSeq}；查询范围含直发给本 lead/会话与 CC 含本会话的消息）。`,
        };
      } catch (error) {
        return failure("读取 peer 收件箱失败", "peer_internal_error", 500, String(error?.message || error).slice(0, 400));
      }
    },
  };

  return [peers, send, inbox];
}
