/**
 * cluster-topology.js — 管理层级（flat / dualLayer / recursive）的纯校验与投影。
 *
 * 与 contracts.js 的调度拓扑（single/mapReduce/dynamicDAG/...，contracts.js:78-85、
 * contracts.js:213-236）是两件事：调度拓扑决定「节点怎么跑」，本模块决定「campaign 怎么分层」。
 * 现状 campaign 没有 parent/child（见 docs/architecture/agent-communication.md），本模块只提供
 * 未来 engine 建子 campaign 前的 fail-closed 校验与有界上卷，不接线、不落盘、无 I/O。
 *
 * 依赖：ledger.js 的 canonicalJson（与 messages/delivery 同一套确定性序列化）。
 * 零第三方依赖；所有非法输入返回 {ok:false,errors[]} 或抛 TopologyError（带 code/status）。
 */

import { canonicalJson } from "./ledger.js";

export const MANAGEMENT_TOPOLOGIES = Object.freeze(["flat", "dualLayer", "recursive"]);

export const DEFAULT_CLUSTER_LIMITS = Object.freeze({
  maxDepth: 3,
  maxCampaigns: 50,
  maxChildrenPerSupervisor: 8,
});

/** 每个 limit 的合法区间：越界直接拒绝，不做“取最近值”的猜测。 */
export const CLUSTER_LIMIT_BOUNDS = Object.freeze({
  maxDepth: Object.freeze([1, 8]),
  maxCampaigns: Object.freeze([1, 1000]),
  maxChildrenPerSupervisor: Object.freeze([1, 64]),
});

/** 权限三档：readonly < workspace < full（与 contracts.PERMISSIONS 同义，本模块不 import contracts，避免并行改动耦合）。 */
export const PERMISSIONS = Object.freeze(["readonly", "workspace", "full"]);
export const PERMISSION_RANK = Object.freeze({ readonly: 0, workspace: 1, full: 2 });

/** 采用阶梯 S0..S4：子 campaign 不允许比父更高。 */
export const STAGES = Object.freeze(["S0", "S1", "S2", "S3", "S4"]);
export const STAGE_RANK = Object.freeze({ S0: 0, S1: 1, S2: 2, S3: 3, S4: 4 });

export const TOPOLOGY_ERROR_STATUS = Object.freeze({
  config_invalid: 422,
  unknown_topology: 422,
  limit_invalid: 422,
  workspace_root_invalid: 422,
  workspace_root_not_absolute: 422,
  workspace_root_escape: 422,
  hierarchy_invalid: 422,
  rollup_invalid: 422,
  rollup_parent_mismatch: 409,
  rollup_budget_exceeded: 422,
});

const PERMISSION_ALIASES = Object.freeze({
  readonly: "readonly",
  "read-only": "readonly",
  read_only: "readonly",
  workspace: "workspace",
  "workspace-write": "workspace",
  workspace_write: "workspace",
  write: "workspace",
  full: "full",
  "danger-full-access": "full",
  danger_full_access: "full",
  all: "full",
});

export class TopologyError extends Error {
  constructor(code, message, status = TOPOLOGY_ERROR_STATUS[code] ?? 422, details = null) {
    super(message);
    this.name = "TopologyError";
    this.code = code;
    this.status = status;
    this.details = details;
  }
}

function typeOf(value) {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  return typeof value;
}

function isPlainObject(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function hasControlChars(text) {
  return /[\u0000-\u001f\u007f]/.test(text);
}

function deepFreeze(value) {
  if (value === null || typeof value !== "object") return value;
  for (const item of Object.values(value)) {
    if (item && typeof item === "object" && !Object.isFrozen(item)) deepFreeze(item);
  }
  return Object.freeze(value);
}

/** 权限别名归一；未知值返回 null，由调用方 fail-closed。 */
export function normalizePermissionValue(value) {
  if (typeof value !== "string") return null;
  const key = value.trim().toLowerCase();
  return Object.prototype.hasOwnProperty.call(PERMISSION_ALIASES, key) ? PERMISSION_ALIASES[key] : null;
}

/**
 * 工作区根归一：只接受绝对路径（POSIX `/...` 或 Windows 盘符 `C:\`），
 * 解析 `.`/`..`（不允许越出根），统一成 `/` 分隔、无尾斜杠。
 * 返回 {ok:true,root} 或 {ok:false,code,message}。
 */
export function normalizeWorkspaceRoot(value) {
  if (typeof value !== "string" || !value.trim()) {
    return { ok: false, code: "workspace_root_invalid", message: `workspaceRoot 必须是非空字符串，收到 ${typeOf(value)}` };
  }
  const text = value.trim();
  if (hasControlChars(text)) {
    return { ok: false, code: "workspace_root_invalid", message: "workspaceRoot 含控制字符" };
  }
  if (!/^([A-Za-z]:[\\/]|\/)/.test(text)) {
    return { ok: false, code: "workspace_root_not_absolute", message: `workspaceRoot 必须是绝对路径，收到 ${JSON.stringify(text)}` };
  }
  const drive = /^([A-Za-z]):/.exec(text)?.[1]?.toUpperCase() ?? null;
  const rest = drive ? text.slice(2) : text;
  const segments = [];
  for (const segment of rest.split(/[\\/]+/)) {
    if (!segment || segment === ".") continue;
    if (segment === "..") {
      if (!segments.length) {
        return { ok: false, code: "workspace_root_escape", message: `workspaceRoot 越出根：${JSON.stringify(text)}` };
      }
      segments.pop();
      continue;
    }
    segments.push(segment);
  }
  const prefix = drive ? `${drive}:` : "";
  return { ok: true, root: segments.length ? `${prefix}/${segments.join("/")}` : `${prefix}/` };
}

/**
 * 子工作区必须严格位于父工作区内部（等于父根也拒绝：两个 campaign 同根写会互相踩）。
 * 返回 {ok,child,parent} 或 {ok:false,code,message}；大小写按字面比较（宁可拒绝不误放）。
 */
export function isWithinWorkspace(childRoot, parentRoot) {
  const child = normalizeWorkspaceRoot(childRoot);
  if (!child.ok) return child;
  const parent = normalizeWorkspaceRoot(parentRoot);
  if (!parent.ok) return parent;
  if (child.root === parent.root) {
    return { ok: false, code: "workspace_equal_parent", message: `子工作区不能等于父工作区：${child.root}` };
  }
  const prefix = parent.root.endsWith("/") ? parent.root : `${parent.root}/`;
  if (!child.root.startsWith(prefix)) {
    return {
      ok: false,
      code: "workspace_outside_parent",
      message: `子工作区 ${child.root} 不在父工作区 ${parent.root} 内`,
    };
  }
  return { ok: true, child: child.root, parent: parent.root };
}

/** 各管理拓扑允许的最大 campaign 深度（顶层=0）。dualLayer 只允许一层子 campaign。 */
export function depthLimitFor(topology, limits = DEFAULT_CLUSTER_LIMITS) {
  if (topology === "flat") return 0;
  if (topology === "dualLayer") return 1;
  if (topology === "recursive") {
    return Number.isInteger(limits?.maxDepth) ? limits.maxDepth : DEFAULT_CLUSTER_LIMITS.maxDepth;
  }
  throw new TopologyError("unknown_topology", `未知管理拓扑：${JSON.stringify(topology)}`);
}

/**
 * 配置归一：topology 默认 flat（当前现实形态，不擅自开层级）；limits 与默认值合并后逐项校验；
 * 未知字段 fail-closed。返回 {ok,config,errors[]}，config 失败时为 null。
 */
export function normalizeClusterConfig(raw = {}) {
  const errors = [];
  const push = (code, field, message) => errors.push({ code, field, message });
  if (raw === undefined || raw === null) raw = {};
  if (!isPlainObject(raw)) {
    push("config_invalid", "config", `配置必须是对象，收到 ${typeOf(raw)}`);
    return { ok: false, config: null, errors };
  }
  const allowed = new Set(["topology", "limits", "workspaceRoot"]);
  for (const key of Object.keys(raw)) {
    if (!allowed.has(key)) push("unknown_field", key, `未知配置字段：${key}`);
  }
  const topology = raw.topology === undefined || raw.topology === null ? "flat" : raw.topology;
  if (!MANAGEMENT_TOPOLOGIES.includes(topology)) {
    push("unknown_topology", "topology", `topology 非法：${JSON.stringify(topology)}，允许 ${MANAGEMENT_TOPOLOGIES.join("/")}`);
  }
  const limits = { ...DEFAULT_CLUSTER_LIMITS };
  if (raw.limits !== undefined && raw.limits !== null) {
    if (!isPlainObject(raw.limits)) {
      push("limit_invalid", "limits", `limits 必须是对象，收到 ${typeOf(raw.limits)}`);
    } else {
      for (const key of Object.keys(raw.limits)) {
        if (!Object.hasOwn(DEFAULT_CLUSTER_LIMITS, key)) {
          push("unknown_limit", `limits.${key}`, `未知 limit：${key}`);
          continue;
        }
        const [min, max] = CLUSTER_LIMIT_BOUNDS[key];
        const value = raw.limits[key];
        if (!Number.isInteger(value) || value < min || value > max) {
          push("limit_invalid", `limits.${key}`, `${key} 必须是 ${min}..${max} 的整数，收到 ${JSON.stringify(value)}`);
        } else {
          limits[key] = value;
        }
      }
    }
  }
  let workspaceRoot = null;
  if (raw.workspaceRoot !== undefined && raw.workspaceRoot !== null) {
    const normalized = normalizeWorkspaceRoot(raw.workspaceRoot);
    if (!normalized.ok) push(normalized.code, "workspaceRoot", normalized.message);
    else workspaceRoot = normalized.root;
  }
  if (errors.length) return { ok: false, config: null, errors };
  return {
    ok: true,
    config: Object.freeze({ topology, limits: Object.freeze(limits), workspaceRoot }),
    errors: [],
  };
}

/* ------------------------------------------------------------------ *
 * campaign 描述归一（只读父/子对象，不落盘）
 * ------------------------------------------------------------------ */

function readCampaign(raw, field) {
  const errors = [];
  const push = (code, name, message) => errors.push({ code, field: `${field}.${name}`, message });
  if (!isPlainObject(raw)) {
    push("campaign_invalid", "", `campaign 描述必须是对象，收到 ${typeOf(raw)}`);
    return { ok: false, campaign: null, errors };
  }
  const idRaw = raw.campaignId ?? raw.id;
  let campaignId = null;
  if (typeof idRaw !== "string" || !idRaw.trim()) {
    push("campaign_id_missing", "campaignId", "campaign 缺少 campaignId/id");
  } else {
    const text = idRaw.trim();
    if (text !== idRaw || hasControlChars(text) || text.length > 200) {
      push("campaign_id_invalid", "campaignId", `campaignId 非法：${JSON.stringify(idRaw)}`);
    } else {
      campaignId = text;
    }
  }
  let stage = null;
  if (typeof raw.stage !== "string" || !Object.hasOwn(STAGE_RANK, raw.stage)) {
    push("stage_invalid", "stage", `stage 必须是 ${STAGES.join("/")} 之一，收到 ${JSON.stringify(raw.stage)}`);
  } else {
    stage = raw.stage;
  }
  let permission = "readonly"; // 缺失按最保守值处理：不会造成权限升级。
  if (raw.permission !== undefined && raw.permission !== null) {
    const normalized = normalizePermissionValue(raw.permission);
    if (!normalized) {
      push("permission_invalid", "permission", `permission 非法：${JSON.stringify(raw.permission)}，允许 ${PERMISSIONS.join("/")}`);
    } else {
      permission = normalized;
    }
  }
  const supervisor = isPlainObject(raw.supervisor) ? raw.supervisor : null;
  const sessionRaw = raw.supervisorSessionId ?? supervisor?.sessionId ?? null;
  let sessionId = null;
  if (typeof sessionRaw !== "string" || !sessionRaw.trim()) {
    push("supervisor_session_missing", "supervisor.sessionId", "campaign 缺少非空 supervisor.sessionId");
  } else if (sessionRaw !== sessionRaw.trim() || hasControlChars(sessionRaw) || sessionRaw.length > 200) {
    push("supervisor_session_invalid", "supervisor.sessionId", `supervisor.sessionId 非法：${JSON.stringify(sessionRaw)}`);
  } else {
    sessionId = sessionRaw;
  }
  const workspaceRaw = raw.workspaceRoot
    ?? (isPlainObject(raw.workspace) ? raw.workspace.path : raw.workspacePath)
    ?? null;
  let workspaceRoot = null;
  if (workspaceRaw === null || workspaceRaw === undefined) {
    push("workspace_missing", "workspace.path", "campaign 缺少 workspace.path/workspaceRoot");
  } else {
    const normalized = normalizeWorkspaceRoot(workspaceRaw);
    if (!normalized.ok) push(normalized.code, "workspace.path", normalized.message);
    else workspaceRoot = normalized.root;
  }
  let childCount = 0;
  if (Array.isArray(raw.children)) childCount = raw.children.length;
  else if (raw.childCount !== undefined) childCount = raw.childCount;
  if (!Number.isInteger(childCount) || childCount < 0) {
    push("child_count_invalid", "childCount", `childCount 必须是非负整数，收到 ${JSON.stringify(childCount)}`);
    childCount = 0;
  }
  if (errors.length) return { ok: false, campaign: null, errors };
  return {
    ok: true,
    campaign: { campaignId, stage, permission, sessionId, workspaceRoot, childCount },
    errors: [],
  };
}

function readParentChain(parentChain, parentId, childId) {
  const errors = [];
  let chain;
  if (parentChain === undefined || parentChain === null) {
    chain = [parentId];
  } else if (!Array.isArray(parentChain) || parentChain.length === 0) {
    errors.push({ code: "parent_chain_invalid", field: "parentChain", message: "parentChain 必须是非空数组（从根到 parent，含 parent）" });
    chain = [parentId];
  } else {
    chain = [];
    for (const item of parentChain) {
      if (typeof item !== "string" || !item.trim() || item !== item.trim() || hasControlChars(item)) {
        errors.push({ code: "parent_chain_invalid", field: "parentChain", message: `parentChain 含非法 id：${JSON.stringify(item)}` });
        continue;
      }
      chain.push(item);
    }
  }
  if (new Set(chain).size !== chain.length) {
    errors.push({ code: "parent_chain_duplicate", field: "parentChain", message: "parentChain 含重复 campaign id" });
  }
  if (chain.length && chain[chain.length - 1] !== parentId) {
    errors.push({ code: "parent_chain_incomplete", field: "parentChain", message: "parentChain 最后一项必须是 parent.campaignId" });
  }
  if (chain.includes(childId)) {
    errors.push({ code: "parent_chain_cycle", field: "parentChain", message: `parentChain 已包含 child ${childId}，父子链成环` });
  }
  return { chain, errors };
}

/**
 * 父子层级校验（fail-closed，纯函数）：
 * 拓扑允许子级 / 父链无环 / 深度 / 总量 / 每监工子数 / 子工作区严格在父内 /
 * supervisor 会话非空且不相同 / 权限不升级 / 阶段不升级 / id 冲突。
 * 返回 `{ok,errors[],topology,limits,depth,parentChain,parent,child}`；
 * errors 是 `{code,field,message}`，测试与调用方按 code 判定。
 */
export function validateHierarchy({ config, parent, child, depth, parentChain, totalCampaigns } = {}) {
  const errors = [];
  const push = (code, field, message) => errors.push({ code, field, message });
  const cfg = normalizeClusterConfig(config === undefined || config === null ? {} : config);
  if (!cfg.ok) return { ok: false, errors: cfg.errors, topology: null, limits: null, depth: null, parentChain: null, parent: null, child: null };
  const { topology, limits } = cfg.config;
  if (topology === "flat") {
    push("flat_no_hierarchy", "topology", "flat 拓扑不支持子 campaign；需要层级请显式选 dualLayer/recursive");
    return { ok: false, errors, topology, limits, depth: null, parentChain: null, parent: null, child: null };
  }
  const parentRead = readCampaign(parent, "parent");
  const childRead = readCampaign(child, "child");
  errors.push(...parentRead.errors, ...childRead.errors);
  if (!parentRead.ok || !childRead.ok) {
    return { ok: false, errors, topology, limits, depth: null, parentChain: null, parent: null, child: null };
  }
  const parentNode = parentRead.campaign;
  const childNode = childRead.campaign;
  if (parentNode.campaignId === childNode.campaignId) {
    push("campaign_id_conflict", "child.campaignId", "子 campaign 不能与父同名");
  }
  const childDeclaredParent = child?.parentCampaignId;
  if (childDeclaredParent !== undefined && childDeclaredParent !== null && childDeclaredParent !== parentNode.campaignId) {
    push("parent_mismatch", "child.parentCampaignId", `child.parentCampaignId=${JSON.stringify(childDeclaredParent)} 与 parent=${parentNode.campaignId} 不一致`);
  }
  const chainRead = readParentChain(parentChain, parentNode.campaignId, childNode.campaignId);
  errors.push(...chainRead.errors);
  const chain = chainRead.chain;
  const expectedDepth = chain.length;
  let childDepth = depth;
  if (childDepth === undefined || childDepth === null) {
    childDepth = expectedDepth;
  } else if (!Number.isInteger(childDepth) || childDepth < 1) {
    push("depth_invalid", "depth", `depth 必须是正整数，收到 ${JSON.stringify(childDepth)}`);
    childDepth = null;
  } else if (childDepth !== expectedDepth) {
    push("depth_chain_mismatch", "depth", `depth=${childDepth} 与 parentChain 长度 ${expectedDepth} 不一致`);
  }
  const limit = depthLimitFor(topology, limits);
  if (Number.isInteger(childDepth) && childDepth > limit) {
    push("depth_exceeded", "depth", `${topology} 允许深度 ≤ ${limit}，收到 ${childDepth}`);
  }
  const total = totalCampaigns === undefined || totalCampaigns === null ? 0 : totalCampaigns;
  if (!Number.isInteger(total) || total < 0) {
    push("total_campaigns_invalid", "totalCampaigns", `totalCampaigns 必须是非负整数，收到 ${JSON.stringify(total)}`);
  } else if (total + 1 > limits.maxCampaigns) {
    push("max_campaigns_exceeded", "totalCampaigns", `已有 ${total} 个 campaign，再加 1 个超过上限 ${limits.maxCampaigns}`);
  }
  if (parentNode.childCount >= limits.maxChildrenPerSupervisor) {
    push(
      "max_children_exceeded",
      "parent.childCount",
      `parent 已有 ${parentNode.childCount} 个子 campaign，达到上限 ${limits.maxChildrenPerSupervisor}`,
    );
  }
  const workspace = isWithinWorkspace(childNode.workspaceRoot, parentNode.workspaceRoot);
  if (!workspace.ok) push(workspace.code, "child.workspace.path", workspace.message);
  if (childNode.sessionId === parentNode.sessionId) {
    push("supervisor_session_conflict", "child.supervisor.sessionId", "子监工不能复用父监工会话（避免自审）");
  }
  if (PERMISSION_RANK[childNode.permission] > PERMISSION_RANK[parentNode.permission]) {
    push(
      "permission_escalation",
      "child.permission",
      `子权限 ${childNode.permission} 高于父权限 ${parentNode.permission}，不允许升级`,
    );
  }
  if (STAGE_RANK[childNode.stage] > STAGE_RANK[parentNode.stage]) {
    push("stage_escalation", "child.stage", `子阶段 ${childNode.stage} 高于父阶段 ${parentNode.stage}，不允许升级`);
  }
  return {
    ok: errors.length === 0,
    errors,
    topology,
    limits,
    depth: Number.isInteger(childDepth) ? childDepth : null,
    parentChain: chain,
    parent: parentNode,
    child: childNode,
  };
}

/**
 * 建子 campaign 前的计划：校验通过后输出归一描述（含 parentChain 追加 child 自身）。
 * 返回 `{ok,plan,errors}`；plan 字段固定，供 engine 落账本/建 campaign 使用，不在这里落盘。
 */
export function planChild({ parent, child, depth, parentChain, totalCampaigns, config } = {}) {
  const verdict = validateHierarchy({ config, parent, child, depth, parentChain, totalCampaigns });
  if (!verdict.ok) return { ok: false, plan: null, errors: verdict.errors };
  const plan = {
    campaignId: verdict.child.campaignId,
    parentCampaignId: verdict.parent.campaignId,
    depth: verdict.depth,
    topology: verdict.topology,
    permission: verdict.child.permission,
    stage: verdict.child.stage,
    workspaceRoot: verdict.child.workspaceRoot,
    supervisor: { sessionId: verdict.child.sessionId },
    parentChain: [...verdict.parentChain, verdict.child.campaignId],
  };
  return { ok: true, plan: deepFreeze(plan), errors: [] };
}

/* ------------------------------------------------------------------ *
 * 上卷（rollup）
 * ------------------------------------------------------------------ */

function nonNegativeInt(value) {
  return Number.isInteger(value) && value >= 0 ? value : 0;
}

function unitsOf(units) {
  if (Array.isArray(units)) {
    const total = units.length;
    const accepted = units.filter((item) => item && (item.status === "accepted" || item.accepted === true)).length;
    return `${accepted}/${total}`;
  }
  if (isPlainObject(units)) {
    const total = units.total;
    const accepted = units.accepted ?? units.acceptedUnits;
    if (Number.isInteger(total) && Number.isInteger(accepted) && total >= 0 && accepted >= 0 && accepted <= total) {
      return `${accepted}/${total}`;
    }
    return "?";
  }
  if (typeof units === "string" && /^\d+\/\d+$/.test(units)) return units;
  if (Number.isInteger(units) && units >= 0) return `${units}/${units}`;
  return "?"; // 未知不等于 0：上卷里用 ? 表示，避免伪造真实分母。
}

function reportOf(child) {
  if (typeof child?.lastReport === "string") return child.lastReport;
  if (Array.isArray(child?.reports) && child.reports.length) {
    const last = child.reports[child.reports.length - 1];
    if (typeof last === "string") return last;
    if (isPlainObject(last) && typeof last.text === "string") return last.text;
  }
  if (typeof child?.summary === "string") return child.summary;
  if (typeof child?.blockedReason === "string") return child.blockedReason;
  return "";
}

function makeChildSummary(child, id, status, cap) {
  const units = unitsOf(child?.units);
  const tokens = {
    input: nonNegativeInt(child?.tokens?.input),
    output: nonNegativeInt(child?.tokens?.output),
  };
  const fullReport = reportOf(child).replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim();
  const summary = {
    id: id.slice(0, 80),
    status: status.slice(0, 40),
    units,
    tokens,
    lastReport: fullReport.slice(0, Math.max(0, cap)),
  };
  let limit = summary.lastReport.length;
  while (canonicalJson(summary).length > cap && limit > 0) {
    limit = Math.floor(limit / 2);
    summary.lastReport = fullReport.slice(0, limit);
  }
  if (canonicalJson(summary).length > cap) {
    summary.id = summary.id.slice(0, 32);
    summary.status = summary.status.slice(0, 20);
  }
  if (canonicalJson(summary).length > cap) summary.lastReport = "";
  if (canonicalJson(summary).length > cap) {
    summary.tokens = { input: 0, output: 0 };
    summary.units = "?";
    summary.id = summary.id.slice(0, 16);
    summary.status = summary.status.slice(0, 12);
  }
  if (canonicalJson(summary).length > cap) {
    throw new TopologyError("rollup_budget_exceeded", `maxChildChars=${cap} 放不下单条 child 摘要`, 422);
  }
  return summary;
}

function fitRollup(view, maxChars) {
  while (canonicalJson(view).length > maxChars) {
    const shrinkable = view.childSummaries.filter((item) => item.lastReport.length > 0);
    if (shrinkable.length) {
      for (const item of shrinkable) {
        item.lastReport = item.lastReport.slice(0, Math.floor(item.lastReport.length / 2));
      }
      continue;
    }
    if (view.childSummaries.length > 0) {
      view.childSummaries.pop();
      continue;
    }
    if (view.needsHuman.length > 0) {
      view.needsHuman.pop();
      continue;
    }
    throw new TopologyError("rollup_budget_exceeded", `计数骨架超过 maxChars=${maxChars}`, 422);
  }
  return view;
}

/**
 * 有界上卷：只给父监工看「计数 + 每个 child 一行摘要 + 需要人类介入的 id」。
 * - 每 child 摘要（JSON）≤ maxChildChars（默认 300）；
 * - 整个视图 ≤ maxChars（默认 2000）；
 * - 绝不把 child 的节点消息/报告全文搬上来：只取最后一条汇报并截断。
 * 返回固定 7 个键：{total,completed,failed,blocked,awaitingHuman,childSummaries,needsHuman}。
 * children 超过预算时只保留计数、截断 childSummaries（父监工按 needsHuman 拉详情）。
 */
export function rollupView(parent, children, { maxChildChars = 300, maxChars = 2000 } = {}) {
  if (!isPlainObject(parent)) throw new TopologyError("rollup_invalid", `parent 必须是对象，收到 ${typeOf(parent)}`);
  const parentId = parent.campaignId ?? parent.id;
  if (typeof parentId !== "string" || !parentId.trim()) {
    throw new TopologyError("rollup_invalid", "parent 缺少 campaignId/id");
  }
  if (!Array.isArray(children)) throw new TopologyError("rollup_invalid", `children 必须是数组，收到 ${typeOf(children)}`);
  if (!Number.isInteger(maxChildChars) || maxChildChars < 120 || maxChildChars > 1200) {
    throw new TopologyError("rollup_invalid", `maxChildChars 必须是 120..1200 的整数，收到 ${JSON.stringify(maxChildChars)}`);
  }
  if (!Number.isInteger(maxChars) || maxChars < maxChildChars || maxChars > 20000) {
    throw new TopologyError("rollup_invalid", `maxChars 必须是 ${maxChildChars}..20000 的整数，收到 ${JSON.stringify(maxChars)}`);
  }
  const view = {
    total: children.length,
    completed: 0,
    failed: 0,
    blocked: 0,
    awaitingHuman: 0,
    childSummaries: [],
    needsHuman: [],
  };
  const needsHuman = [];
  for (const child of children) {
    if (!isPlainObject(child)) throw new TopologyError("rollup_invalid", `child 必须是对象，收到 ${typeOf(child)}`);
    const id = String(child.campaignId ?? child.id ?? "").trim();
    if (!id) throw new TopologyError("rollup_invalid", "child 缺少 campaignId/id");
    if (child.parentCampaignId !== undefined && child.parentCampaignId !== null && child.parentCampaignId !== parentId) {
      throw new TopologyError(
        "rollup_parent_mismatch",
        `child ${id} 的 parentCampaignId=${JSON.stringify(child.parentCampaignId)} 与 parent=${parentId} 不一致`,
        409,
      );
    }
    const status = typeof child.status === "string" && child.status ? child.status : "unknown";
    if (status === "completed") view.completed += 1;
    else if (status === "failed") view.failed += 1;
    else if (status === "blocked") view.blocked += 1;
    else if (status === "awaiting-human" || status === "awaitingHuman" || status === "deferred") view.awaitingHuman += 1;
    if (status === "blocked" || status === "awaiting-human" || status === "awaitingHuman" || status === "deferred" || child.needsHuman === true) {
      needsHuman.push(id.slice(0, 80));
    }
    view.childSummaries.push(makeChildSummary(child, id, status, maxChildChars));
  }
  view.needsHuman = [...new Set(needsHuman)];
  fitRollup(view, maxChars);
  return deepFreeze(view);
}

/* ------------------------------------------------------------------ *
 * 流转规则（给文档/面板/engine 接线使用的声明式描述）
 * ------------------------------------------------------------------ */

/**
 * 返回该管理拓扑允许的消息路径说明：
 * {up,down,human,lateral,notes}。lateral 固定 "forbidden"（recursive 的监工↔监工父子链
 * 在信封上表现为 lateral，需 engine 用 parentChain 复核，见 messages.routeAllowed）。
 */
export function routePlan(topology) {
  if (!MANAGEMENT_TOPOLOGIES.includes(topology)) {
    throw new TopologyError("unknown_topology", `未知管理拓扑：${JSON.stringify(topology)}`);
  }
  if (topology === "flat") {
    return deepFreeze({
      up: ["node->supervisor"],
      down: ["supervisor->node"],
      human: ["human<->supervisor"],
      lateral: "forbidden",
      notes: [
        "单层：所有节点直属唯一顶层监工；深度上限 0。",
        "节点之间不直接通信；依赖只通过 deps 摘要（planner.js:637-648）。",
        "人类只出现在 supervisor 这一侧，节点不得直接找人类。",
      ],
    });
  }
  if (topology === "dualLayer") {
    return deepFreeze({
      up: ["childSupervisor->parentSupervisor", "node->childSupervisor"],
      down: ["parentSupervisor->childSupervisor", "childSupervisor->node"],
      human: ["human<->topSupervisor"],
      lateral: "forbidden",
      notes: [
        "双层：顶层监工 → 子监工 → worker；深度上限 1（顶层=0）。",
        "子监工只对父监工负责；worker 不直连顶层，也不跨层找别的子监工。",
        "人类只与顶层监工交互（human<->topSupervisor）。",
        "同一父下的兄弟子监工之间禁止横向通信。",
      ],
    });
  }
  return deepFreeze({
    up: ["supervisor->parentSupervisor", "node->supervisor", "childSupervisor->parentSupervisor"],
    down: ["parentSupervisor->childSupervisor", "supervisor->node"],
    human: ["human<->topSupervisor"],
    lateral: "forbidden",
    notes: [
      `递归：每层都可能是「顶层监工 / 子监工 / 节点」，深度上限由 config.limits.maxDepth（默认 ${DEFAULT_CLUSTER_LIMITS.maxDepth}）收紧。`,
      "每一层只对自己的直接父监工汇报，只对自己的直接子节点下指令。",
      "监工↔监工的消息在信封上表现为 childSupervisor↔childSupervisor（direction=lateral），必须由 engine 用 parentChain 复核父子关系后才可放行。",
      "兄弟监工/兄弟节点之间一律禁止横向通信。",
      "人类只与顶层监工交互；越级上报只能走 escalation，不能绕过父监工。",
    ],
  });
}
