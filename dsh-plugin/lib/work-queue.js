/**
 * work-queue.js — 原生项目工作池（纯状态机）。
 *
 * 队列只存在现有 campaign 文档上（workQueue），不建立第二套数据库：
 * - WorkPlan 只收 planId/goal/doneWhen/items；item 只收公开字段，其余内部生成；
 * - next 在单写者/store 提交路径中原子领取一项，领取顺序即 items 数组顺序（可显式 itemId）；
 * - complete 只写 delivered|blocked|released；相同结果重放无需 Agent ActionKey/revision，
 *   delivered 只进入待独立复核；独立 verifier 留证后记 verified，不冒充真人 accepted。
 *   accepted 只在项目/阶段最终结果或明确真人关口由真实人类入口产生（本纯函数层不铸造）。
 * - 写域只校验提交者申报的 changedFiles 与声明的 writeScope，不是 OS 级文件沙箱。
 *
 * 本模块导出纯函数，engine 负责 store/persist；projection/server 可只读复用 summarizeWorkQueue。
 */
import { randomUUID } from "node:crypto";
import {
  existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, readlinkSync, realpathSync,
  rmSync, statSync, writeFileSync,
} from "node:fs";
import { dirname, isAbsolute, join, relative, resolve as resolvePath, sep } from "node:path";
import { canonicalJson, sha256 } from "./ledger.js";

export const WORK_QUEUE_VERSION = 1;
export const WORK_QUEUE_ITEM_STATES = Object.freeze(["open", "running", "delivered", "verified", "accepted", "blocked", "stopped"]);
export const WORK_QUEUE_OUTCOMES = Object.freeze(["delivered", "blocked", "released"]);
export const WORK_QUEUE_CLAIM_STATES = Object.freeze(["active", "expired", "delivered", "blocked", "released", "stopped"]);
export const WORK_QUEUE_MAX_ITEMS = 1000;
// 结构安全上限：仅防止把团队编制/本轮领取写成异常大值，不是 subagent 并发配额。
// 常驻团队 maxWorkers 与单轮 workerLimit 都必须在 1..64（本轮可为 0=仅 Leader）；
// Session 内实际可同时活跃的原生 subagent 由 DSH 原生 maxActiveSubagents/容量控制，
// 插件不在这里另设 4 个的更低上限（与 TeamRegistry 的 maxTeamSize 结构上限对齐）。
export const WORK_QUEUE_MAX_WORKER_LIMIT = 64;
export const WORK_QUEUE_DEFAULT_LEASE_MS = 15 * 60 * 1000;
export const WORK_QUEUE_MIN_LEASE_MS = 30 * 1000;
export const WORK_QUEUE_MAX_LEASE_MS = 4 * 60 * 60 * 1000;
export const WORK_QUEUE_MAX_EVIDENCE = 50;
export const WORK_QUEUE_MAX_CHANGED_FILES = 200;
export const WORK_QUEUE_CLAIM_HISTORY_LIMIT = 500;
export const WORK_QUEUE_AUDIT_MAX_FILES = 50000;
export const WORK_QUEUE_AUDIT_MAX_DEPTH = 64;
export const WORK_PLAN_KINDS = Object.freeze(["map", "reduce", "supervise"]);
export const WORK_PLAN_MAX_ITEMS = WORK_QUEUE_MAX_ITEMS;

const BOUNDARY_KEYS = ["writeScope", "maxTokens", "deadlineAt", "workerLimit", "permission"];

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function fail(code, status, error, extra = {}) {
  return { ok: false, code, status, error, ...extra };
}

function cloneJson(value) {
  return JSON.parse(JSON.stringify(value));
}

/** 统一结构化 boundary 校验；task-entry 与 team_assign 共用同一口径。 */
export function normalizeWorkBoundary(raw, { allowWorkerLimit = true, maxWorkerLimit = WORK_QUEUE_MAX_WORKER_LIMIT } = {}) {
  if (raw === undefined || raw === null) return { ok: true, value: {} };
  if (!isPlainObject(raw)) {
    return fail("TASK_BOUNDARY_INVALID", 422, "boundary 必须是对象：可含 writeScope、permission、maxTokens、deadlineAt、workerLimit。", { field: "boundary" });
  }
  const allowed = allowWorkerLimit ? BOUNDARY_KEYS : ["writeScope", "maxTokens", "deadlineAt", "permission"];
  const unknown = Object.keys(raw).filter((key) => !allowed.includes(key) && raw[key] !== undefined);
  if (unknown.length) {
    return fail("TASK_BOUNDARY_INVALID", 422, `boundary 不支持的字段：${unknown.join("、")}。`, { field: "boundary", unknown });
  }
  const value = {};
  if (raw.writeScope !== undefined && raw.writeScope !== null) {
    if (typeof raw.writeScope === "string") {
      const scope = raw.writeScope.trim();
      if (!scope) return fail("TASK_BOUNDARY_INVALID", 422, "writeScope 不能是空字符串；只读任务省略 writeScope。", { field: "boundary.writeScope" });
      value.writeScope = [scope];
    } else if (Array.isArray(raw.writeScope)) {
      if (raw.writeScope.some((item) => typeof item !== "string" || !item.trim())) {
        return fail("TASK_BOUNDARY_INVALID", 422, "writeScope 必须是非空字符串或非空字符串数组。", { field: "boundary.writeScope" });
      }
      value.writeScope = raw.writeScope.map((item) => item.trim());
    } else {
      return fail("TASK_BOUNDARY_INVALID", 422, "writeScope 必须是非空字符串或非空字符串数组。", { field: "boundary.writeScope" });
    }
  }
  if (raw.maxTokens !== undefined && raw.maxTokens !== null) {
    if (!Number.isInteger(raw.maxTokens) || raw.maxTokens <= 0) {
      return fail("TASK_BOUNDARY_INVALID", 422, "maxTokens 必须是正整数。", { field: "boundary.maxTokens" });
    }
    value.maxTokens = raw.maxTokens;
  }
  if (raw.deadlineAt !== undefined && raw.deadlineAt !== null) {
    const ms = typeof raw.deadlineAt === "number" ? raw.deadlineAt : (typeof raw.deadlineAt === "string" ? Date.parse(raw.deadlineAt) : NaN);
    if (!Number.isFinite(ms)) return fail("TASK_BOUNDARY_INVALID", 422, "deadlineAt 必须是合法 ISO 时间。", { field: "boundary.deadlineAt" });
    value.deadlineAt = new Date(ms).toISOString();
  }
  if (raw.permission !== undefined && raw.permission !== null) {
    const perm = typeof raw.permission === "string" ? raw.permission.trim().toLowerCase() : "";
    if (!["readonly", "workspace", "full"].includes(perm)) {
      return fail("TASK_BOUNDARY_INVALID", 422, "permission 只接受 readonly、workspace、full（full 仅普通单件 S3 显式开启）。", { field: "boundary.permission" });
    }
    value.permission = perm;
  }
  if (raw.workerLimit !== undefined && raw.workerLimit !== null) {
    if (!allowWorkerLimit) {
      return fail("TASK_BOUNDARY_INVALID", 422, "boundary.workerLimit 只由 batch 任务与 team_assign 使用。", { field: "boundary.workerLimit" });
    }
    if (!Number.isInteger(raw.workerLimit) || raw.workerLimit < 0 || raw.workerLimit > maxWorkerLimit) {
      return fail("TASK_BOUNDARY_INVALID", 422, `workerLimit 必须是 0..${maxWorkerLimit} 的整数（0 表示仅 Leader 本人执行）。`, { field: "boundary.workerLimit" });
    }
    value.workerLimit = raw.workerLimit;
  }
  return { ok: true, value };
}

/** 可由 boundary 推导的预算面（不把 workerLimit 当预算）。 */
export function boundaryLimits(boundary) {
  const out = {};
  if (isPlainObject(boundary)) {
    if (Number.isInteger(boundary.maxTokens)) out.maxTotalTokens = boundary.maxTokens;
    if (typeof boundary.deadlineAt === "string") {
      const remaining = Date.parse(boundary.deadlineAt) - Date.now();
      if (Number.isFinite(remaining)) out.maxWallMs = Math.max(1, remaining);
    }
  }
  return out;
}

/** boundary 里的 workerLimit 折算为“本轮最多活动 claim/worker 数”：0 仅 Leader（1 个 claim）。 */
export function effectiveWorkerSlots(workerLimit) {
  if (workerLimit === undefined || workerLimit === null) return null;
  if (!Number.isInteger(workerLimit) || workerLimit < 0) return null;
  return workerLimit === 0 ? 1 : workerLimit;
}

function itemInputFor(item, { doneWhen, boundary }) {
  const input = {
    itemId: item.id, goal: item.goal, doneWhen,
    boundary: { ...(boundary || {}), ...(Array.isArray(item.writeScope) && item.writeScope.length ? { writeScope: item.writeScope } : {}) },
  };
  // WorkPlan item 的输入只由公开字段与内部隔离写域构成；哈希防止领取后被改写。
  for (const key of ["kind", "dependsOn", "owner", "title", "plannedWriteScope"]) {
    if (item?.[key] !== undefined) input[key] = item[key];
  }
  return input;
}

export function queueItemHash(item, { doneWhen, boundary }) {
  return sha256(canonicalJson(itemInputFor(item, { doneWhen, boundary })));
}

function queueDoneWhen(campaign) {
  return typeof campaign?.taskEntry?.doneWhen === "string" ? campaign.taskEntry.doneWhen : "";
}

function queueBoundary(campaign) {
  return isPlainObject(campaign?.taskEntry?.boundary) ? campaign.taskEntry.boundary : {};
}

function currentInputHash(campaign, item) {
  if (item?.kind) return queueItemHash(item, { doneWhen: item.doneWhen, boundary: itemBoundary(campaign.workQueue, item) });
  return queueItemHash(item, { doneWhen: queueDoneWhen(campaign), boundary: queueBoundary(campaign) });
}

export function isWorkQueueCampaign(campaign) {
  return Boolean(campaign && isPlainObject(campaign.workQueue) && Array.isArray(campaign.workQueue.order) && campaign.workQueue.planBookOnly !== true);
}

function validIdPart(value) {
  return typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(value);
}

/**
 * 0044 统一任务入口的形状只从请求事实推导，不接受 topology/preset/config/mode 选择：
 * - items => batch（拓扑 mapReduce，使用原生工作池）；
 * - schedule => watch（使用宿主 schedule，本切片未接通，调用方必须按 wired=false fail-closed）；
 * - gates => gated（只允许真人关口，本切片未接通，调用方必须按 wired=false fail-closed）；
 * - 都没有 => single。
 * 多种形状同时出现视为冲突，不猜优先级。返回 config 供工具层展示，wired 表示当前引擎可执行。
 */
export function deriveQueueConfig(input = {}) {
  const items = input?.items;
  const hasItems = Array.isArray(items) ? items.length > 0 : false;
  const hasSchedule = input?.schedule !== undefined && input?.schedule !== null;
  const hasGates = input?.gates !== undefined && input?.gates !== null
    && (!Array.isArray(input.gates) || input.gates.length > 0);
  const signals = [hasItems && "items", hasSchedule && "schedule", hasGates && "gates"].filter(Boolean);
  if (signals.length > 1) {
    return fail("TASK_CONFIG_CONFLICT", 422, `不能同时用 ${signals.join(" + ")} 指定多种任务形状；一次只选一种。`, { field: "taskEntry" });
  }
  if (hasSchedule) return { ok: true, config: "watch", topology: null, wired: false, code: "TASK_CONFIG_UNWIRED", status: 501, error: "watch 需要宿主 schedule 产生后续任务，当前切片未接通。", field: "schedule" };
  if (hasGates) return { ok: true, config: "gated", topology: null, wired: false, code: "TASK_CONFIG_UNWIRED", status: 501, error: "gated 只使用真人关口；当前切片未接通。", field: "gates" };
  if (hasItems) return { ok: true, config: "batch", topology: "mapReduce", wired: true };
  return { ok: true, config: "single", topology: "single", wired: true };
}

/** batch item 的隔离写域（工作区相对路径，目录语义）。 */
export function queueItemWriteScopeRel(campaign, itemId) {
  const campaignId = String(campaign?.id || "");
  if (!validIdPart(campaignId) || !validIdPart(itemId)) return null;
  return `.cluster-work/${campaignId}/${itemId}/`;
}

export function queueItemWriteScope(campaign, itemId) {
  const rel = queueItemWriteScopeRel(campaign, itemId);
  return rel ? [rel] : [];
}

export function queueOutputDir(campaign, itemId, claimId) {
  const root = typeof campaign?.workspace?.path === "string" ? campaign.workspace.path.trim() : "";
  const campaignId = String(campaign?.id || "");
  if (!root || !validIdPart(campaignId) || !validIdPart(itemId) || !validIdPart(claimId)) return null;
  return resolvePath(root, ".cluster-work", campaignId, itemId, claimId);
}

/**
 * 在现有 campaign/unit 上建立 batch 队列（不新建文件/数据库）。
 * campaign.nodes 必须已由 planner 建好单位节点，items 与之按顺序一一对应。
 */
export function applyWorkQueue(campaign, { items, doneWhen, boundary, now = new Date().toISOString() } = {}) {
  if (!campaign || typeof campaign !== "object") return fail("QUEUE_INVALID", 422, "campaign 缺失，不能建立工作池。");
  if (!Array.isArray(items) || items.length === 0) return fail("QUEUE_ITEMS_REQUIRED", 422, "batch 至少需要 1 个 item。", { field: "items" });
  if (items.length > WORK_QUEUE_MAX_ITEMS) return fail("QUEUE_ITEMS_TOO_MANY", 422, `batch 最多 ${WORK_QUEUE_MAX_ITEMS} 个 item。`, { field: "items" });
  const cleanItems = [];
  for (let i = 0; i < items.length; i += 1) {
    if (typeof items[i] !== "string" || !items[i].trim() || items[i].trim().length > 8000) {
      return fail("QUEUE_ITEM_INVALID", 422, `items[${i}] 必须是非空字符串（≤8000 字）。`, { field: `items[${i}]` });
    }
    cleanItems.push(items[i].trim());
  }
  if (typeof doneWhen !== "string" || !doneWhen.trim()) return fail("QUEUE_DONEWHEN_REQUIRED", 422, "batch 需要非空 doneWhen。", { field: "doneWhen" });
  const checked = normalizeWorkBoundary(boundary);
  if (!checked.ok) return checked;
  if (isWorkQueueCampaign(campaign)) return fail("QUEUE_ALREADY_INITIALIZED", 409, "该 campaign 已有工作池，不能重复初始化。");
  const nodes = (Array.isArray(campaign.nodes) ? campaign.nodes : []).filter((node) => node && node.kind === "unit");
  if (nodes.length !== cleanItems.length) {
    return fail("QUEUE_ITEMS_MISMATCH", 422, `工作池初始化失败：items 有 ${cleanItems.length} 项，但计划有 ${nodes.length} 个单位节点。`);
  }
  const seenItems = new Set();
  for (let i = 0; i < cleanItems.length; i += 1) {
    if (seenItems.has(cleanItems[i])) {
      return fail("QUEUE_ITEM_DUPLICATE", 422, `工作池 items 存在重复项：同一分片可能被重复领取，请先去重（一片一单位、语义化唯一）。`, { field: `items[${i}]` });
    }
    seenItems.add(cleanItems[i]);
  }
  const cleanBoundary = checked.value;
  const queue = {
    version: WORK_QUEUE_VERSION,
    campaignId: campaign.id,
    createdAt: now,
    updatedAt: now,
    revision: 0,
    fenceSeq: 0,
    boundary: cloneJson(cleanBoundary),
    doneWhen: doneWhen.trim(),
    order: [],
    items: {},
    claims: {},
    actionKeys: {},
  };
  cleanItems.forEach((goal, index) => {
    const node = nodes[index];
    const id = typeof node.id === "string" && node.id ? node.id : `u${index + 1}`;
    const writeScope = queueItemWriteScope(campaign, id);
    if (!writeScope.length) return fail("QUEUE_INPUT_INVALID", 422, `无法为 item ${id} 生成隔离写域。`);
    const item = { id, title: typeof node.title === "string" ? node.title : "", goal, doneWhen: doneWhen.trim(),
      writeScope, inputHash: "", state: "open", attempt: 0, currentClaimId: null, createdAt: now, updatedAt: now, result: null };
    node.writeScope = [...writeScope];
    const unit = (campaign.units || []).find((entry) => entry && entry.id === id);
    if (unit) unit.writeScope = [...writeScope];
    item.inputHash = queueItemHash(item, { doneWhen: queue.doneWhen, boundary: cleanBoundary });
    queue.order.push(id);
    queue.items[id] = item;
  });
  campaign.workQueue = queue;
  campaign.taskEntry = {
    version: WORK_QUEUE_VERSION, config: "batch", mode: "auto", queue: true,
    boundary: cloneJson(cleanBoundary), doneWhen: doneWhen.trim(), createdAt: now,
  };
  return { ok: true, queue };
}

function planFailure(code, status, error, field = null, extra = {}) {
  return fail(code, status, error, { ...(field ? { field } : {}), ...extra });
}

function cleanPlanString(value, max = 8000) {
  return typeof value === "string" && value.trim() && value.trim().length <= max ? value.trim() : null;
}

function normalizePlanOwner(raw, field) {
  if (raw === undefined || raw === null) return { ok: true, value: "any" };
  if (typeof raw !== "string" || !cleanPlanString(raw, 200)) {
    return planFailure("PLAN_ITEM_INVALID", 422, `${field} 必须是 team id 或 "any"。`, field);
  }
  const owner = raw.trim();
  return { ok: true, value: owner === "any" ? "any" : owner };
}

function planDependenciesAreAcyclic(items) {
  const state = new Map();
  const ids = new Set(items.map((item) => item.id));
  const visit = (id) => {
    if (!ids.has(id)) return true;
    if (state.get(id) === 1) return false;
    if (state.get(id) === 2) return true;
    state.set(id, 1);
    for (const dep of (items.find((item) => item.id === id)?.dependsOn || [])) {
      if (!visit(dep)) return false;
    }
    state.set(id, 2);
    return true;
  };
  return items.every((item) => visit(item.id));
}

/**
 * WorkPlan 纯校验/归一化。计划团队产出的异构 item 只有通过这里才进入队列；
 * 不在 next 时临时猜字段，也不把错误输入当成“不可领”静默吞掉。
 *
 * 只接受最终精简 WorkPlan；planId 可内部生成，执行顺序就是 items 数组顺序。
 */
export function normalizeWorkPlan(raw, { now = new Date().toISOString() } = {}) {
  if (!isPlainObject(raw)) return planFailure("PLAN_INVALID", 422, "WorkPlan 必须是对象。", "plan");
  const unknownPlan = Object.keys(raw).filter((key) => !["planId", "goal", "doneWhen", "items"].includes(key) && raw[key] !== undefined);
  if (unknownPlan.length) return planFailure("PLAN_INVALID", 422, `WorkPlan 只接受 planId/goal/doneWhen/items，不支持 ${unknownPlan.join("、")}。`, unknownPlan[0]);
  const planId = raw.planId === undefined || raw.planId === null || raw.planId === ""
    ? `plan_${randomUUID().replace(/-/g, "").slice(0, 16)}` : cleanPlanString(raw.planId, 128);
  if (!planId || !validIdPart(planId)) return planFailure("PLAN_INVALID", 422, "WorkPlan.planId 必须是 1..128 的稳定 ID。", "planId");
  if (raw.goal !== undefined && raw.goal !== null && !cleanPlanString(raw.goal, 8000)) return planFailure("PLAN_INVALID", 422, "WorkPlan.goal 必须是非空字符串（≤8000 字）。", "goal");
  if (raw.doneWhen !== undefined && raw.doneWhen !== null && !cleanPlanString(raw.doneWhen, 8000)) return planFailure("PLAN_INVALID", 422, "WorkPlan.doneWhen 必须是非空字符串（≤8000 字）。", "doneWhen");
  if (!Array.isArray(raw.items) || raw.items.length === 0) return planFailure("PLAN_ITEMS_REQUIRED", 422, "WorkPlan 至少需要 1 个 item。", "items");
  if (raw.items.length > WORK_PLAN_MAX_ITEMS) return planFailure("PLAN_ITEMS_TOO_MANY", 422, `WorkPlan 最多 ${WORK_PLAN_MAX_ITEMS} 个 item。`, "items");
  const defaultDoneWhen = cleanPlanString(raw.doneWhen, 8000);
  const normalized = [];
  const ids = new Set();
  for (let i = 0; i < raw.items.length; i += 1) {
    const input = raw.items[i];
    const field = `items[${i}]`;
    if (!isPlainObject(input)) return planFailure("PLAN_ITEM_INVALID", 422, `${field} 必须是对象。`, field);
    const unknownItem = Object.keys(input).filter((key) => !["id", "goal", "doneWhen", "owner", "kind", "dependsOn", "boundary"].includes(key) && input[key] !== undefined);
    if (unknownItem.length) return planFailure("PLAN_ITEM_INVALID", 422, `${field} 只接受 id/goal/doneWhen/owner/kind/dependsOn/boundary，不支持 ${unknownItem.join("、")}。`, `${field}.${unknownItem[0]}`);
    const id = cleanPlanString(input.id, 128);
    if (!id || !validIdPart(id)) return planFailure("PLAN_ITEM_INVALID", 422, `${field}.id 必须是稳定 ID（字母数字开头，可含 _.-）。`, `${field}.id`);
    if (ids.has(id)) return planFailure("PLAN_ITEM_ID_DUPLICATE", 422, `WorkPlan item id 重复：${id}。`, `${field}.id`);
    ids.add(id);
    const kind = input.kind === undefined ? "map" : String(input.kind);
    if (!WORK_PLAN_KINDS.includes(kind)) return planFailure("PLAN_ITEM_INVALID", 422, `${field}.kind 只支持 ${WORK_PLAN_KINDS.join("|")}。`, `${field}.kind`);
    const goal = cleanPlanString(input.goal, 8000);
    if (!goal) return planFailure("PLAN_ITEM_INVALID", 422, `${field}.goal 必须是非空字符串（≤8000 字）。`, `${field}.goal`);
    const doneWhen = cleanPlanString(input.doneWhen, 8000) || defaultDoneWhen;
    if (!doneWhen) return planFailure("PLAN_ITEM_INVALID", 422, `${field}.doneWhen 必填（或由 WorkPlan.doneWhen 提供）。`, `${field}.doneWhen`);
    const checkedBoundary = normalizeWorkBoundary(input.boundary, { allowWorkerLimit: true });
    if (!checkedBoundary.ok) return planFailure(checkedBoundary.code, checkedBoundary.status, `${field}.boundary：${checkedBoundary.error}`, checkedBoundary.field);
    if (kind === "supervise" && Array.isArray(checkedBoundary.value.writeScope) && checkedBoundary.value.writeScope.length) {
      return planFailure("PLAN_SUPERVISION_READONLY", 422, `${field} 是 supervise 监督节点，只读观察，不能声明 writeScope。`, `${field}.boundary.writeScope`);
    }
    if (Array.isArray(checkedBoundary.value.writeScope)) {
      for (const scope of checkedBoundary.value.writeScope) {
        const bare = scope.replace(/\\/g, "/");
        if (isAbsolute(scope) || bare.split("/").includes("..") || bare === "." || bare.startsWith(".cluster-work/") || bare === ".cluster-work") {
          return planFailure("PLAN_WRITE_SCOPE_INVALID", 422, `${field}.boundary.writeScope 必须是工作区内的相对声明范围（不得绝对路径/.. 或 .cluster-work）。`, `${field}.boundary.writeScope`);
        }
      }
    }
    const rawDeps = input.dependsOn === undefined ? [] : input.dependsOn;
    if (!Array.isArray(rawDeps) || rawDeps.some((dep) => typeof dep !== "string" || !dep.trim())) {
      return planFailure("PLAN_ITEM_INVALID", 422, `${field}.dependsOn 必须是 item id 字符串数组。`, `${field}.dependsOn`);
    }
    const dependsOn = [...new Set(rawDeps.map((dep) => dep.trim()))];
    if (dependsOn.includes(id)) return planFailure("PLAN_DEPENDENCY_CYCLE", 422, `${field} 不能依赖自身。`, `${field}.dependsOn`);
    const ownerChecked = normalizePlanOwner(input.owner, `${field}.owner`);
    if (!ownerChecked.ok) return ownerChecked;
    const item = {
      id, title: goal.length > 60 ? `${goal.slice(0, 60)}…` : goal,
      kind, goal, doneWhen,
      boundary: checkedBoundary.value,
      writeScope: kind === "supervise" ? [] : (Array.isArray(checkedBoundary.value.writeScope) ? [...checkedBoundary.value.writeScope] : []),
      dependsOn,
      owner: ownerChecked.value,
      inputHash: "",
      state: "open", attempt: 0, currentClaimId: null, createdAt: now, updatedAt: now, result: null,
      ...(kind === "supervise" ? { readOnly: true, production: false, supervision: true } : {}),
    };
    // 证据/自报 inputHash 必须与本地规范哈希一致，防止“带一个看起来像哈希的字符串”绕过篡改检测。
    const effectiveBoundary = kind === "supervise" ? { ...checkedBoundary.value, writeScope: [] } : { ...checkedBoundary.value };
    if (kind === "supervise") delete effectiveBoundary.writeScope;
    item.inputHash = queueItemHash(item, { doneWhen: item.doneWhen, boundary: effectiveBoundary });
    if (kind === "supervise") delete item.boundary.writeScope;
    normalized.push(item);
  }
  for (const item of normalized) {
    for (const dep of item.dependsOn) {
      if (!ids.has(dep)) return planFailure("PLAN_DEPENDENCY_MISSING", 422, `item ${item.id} 依赖不存在的工作项 ${dep}。`, "items");
    }
  }
  if (!planDependenciesAreAcyclic(normalized)) return planFailure("PLAN_DEPENDENCY_CYCLE", 422, "WorkPlan.dependsOn 存在环。", "items");
  const cleanPlan = {
    planId,
    ...(cleanPlanString(raw.goal, 8000) ? { goal: cleanPlanString(raw.goal, 8000) } : {}),
    ...(defaultDoneWhen ? { doneWhen: defaultDoneWhen } : {}),
    items: normalized,
  };
  return { ok: true, value: cleanPlan };
}

function ensurePlanBook(queue, campaign, now) {
  queue.version = queue.version || WORK_QUEUE_VERSION;
  queue.boundary = isPlainObject(queue.boundary) ? queue.boundary : {};
  queue.doneWhen = typeof queue.doneWhen === "string" ? queue.doneWhen : "";
  queue.order = Array.isArray(queue.order) ? queue.order : [];
  queue.items = isPlainObject(queue.items) ? queue.items : {};
  queue.claims = isPlainObject(queue.claims) ? queue.claims : {};
  queue.actionKeys = isPlainObject(queue.actionKeys) ? queue.actionKeys : {};
  queue.revision = Number.isInteger(queue.revision) ? queue.revision : 0;
  queue.fenceSeq = Number.isInteger(queue.fenceSeq) ? queue.fenceSeq : 0;
  queue.createdAt = queue.createdAt || now;
  queue.updatedAt = now;
  queue.workPlans = isPlainObject(queue.workPlans) ? queue.workPlans : {};
  queue.workPlanHistory = isPlainObject(queue.workPlanHistory) ? queue.workPlanHistory : {};
  queue.campaignId = queue.campaignId || campaign.id || null;
  return queue;
}

/** 规划交付登记：同一文档保存 WorkPlan；planId 可由 normalizeWorkPlan 内部生成，不再有修订/复核层。 */
export function workQueueIngestPlan(campaign, { plan, now = new Date().toISOString() } = {}) {
  if (!campaign || typeof campaign !== "object") return planFailure("QUEUE_INVALID", 422, "campaign 缺失，不能接收 WorkPlan。");
  const normalized = normalizeWorkPlan(plan, { now });
  if (!normalized.ok) return normalized;
  const clean = normalized.value;
  if (!campaign.workQueue) {
    campaign.workQueue = {
      version: WORK_QUEUE_VERSION, campaignId: campaign.id || null, createdAt: now, updatedAt: now,
      revision: 0, fenceSeq: 0, boundary: {}, doneWhen: "", order: [], items: {}, claims: {}, actionKeys: {},
      planBookOnly: true,
    };
  }
  const queue = ensurePlanBook(campaign.workQueue, campaign, now);
  if (queue.workPlans[clean.planId]) return { ok: true, plan: cloneJson(queue.workPlans[clean.planId]), duplicate: true };
  queue.workPlans[clean.planId] = { ...cloneJson(clean), status: "ready", createdAt: now, updatedAt: now };
  bumpQueueRevision(queue);
  queue.updatedAt = now;
  return { ok: true, plan: cloneJson(queue.workPlans[clean.planId]), planId: clean.planId };
}

/** 在已建立 nodes 的 campaign 上激活 WorkPlan；verify 由插件自动产生，不写进 WorkPlan。 */
export function applyWorkPlan(campaign, { plan, now = new Date().toISOString() } = {}) {
  if (!campaign || typeof campaign !== "object") return planFailure("QUEUE_INVALID", 422, "campaign 缺失，不能激活 WorkPlan。");
  if (isWorkQueueCampaign(campaign)) return planFailure("QUEUE_ALREADY_INITIALIZED", 409, "该 campaign 已有工作池，不能重复激活 WorkPlan。");
  const normalized = normalizeWorkPlan(plan, { now });
  if (!normalized.ok) return normalized;
  const clean = normalized.value;
  const nodes = (Array.isArray(campaign.nodes) ? campaign.nodes : []).filter((node) => node && node.kind === "unit");
  if (nodes.length !== clean.items.length) {
    return planFailure("PLAN_ITEMS_MISMATCH", 422, `WorkPlan 有 ${clean.items.length} 个 item，但计划单位节点为 ${nodes.length} 个，不是一一对应。`);
  }
  if (new Set(nodes.map((node) => node.id)).size !== nodes.length) return planFailure("PLAN_ITEMS_MISMATCH", 422, "WorkPlan 对应节点 id 重复，不能一一对应。");
  const byId = new Map(nodes.map((node) => [node.id, node]));
  const exactIds = clean.items.every((item) => byId.has(item.id));
  const queue = {
    version: WORK_QUEUE_VERSION, campaignId: campaign.id, createdAt: now, updatedAt: now,
    revision: 0, fenceSeq: 0, boundary: {},
    goal: clean.goal || campaign.objective || "",
    doneWhen: clean.doneWhen || clean.goal || campaign.taskEntry?.doneWhen || campaign.objective || "",
    planId: clean.planId,
    order: [], items: {}, claims: {}, actionKeys: {},
    workPlans: {}, workPlanHistory: {},
  };
  for (const [index, source] of clean.items.entries()) {
    const node = exactIds ? byId.get(source.id) : nodes[index];
    const item = {
      id: source.id, title: source.title, kind: source.kind || "map", goal: source.goal, doneWhen: source.doneWhen,
      boundary: cloneJson(source.boundary || {}), dependsOn: [...(source.dependsOn || [])], owner: source.owner ?? "any",
      state: "open", attempt: 0, currentClaimId: null, createdAt: now, updatedAt: now, result: null, inputHash: "",
    };
    if (node.id !== item.id) item.nodeId = node.id;
    if (item.kind === "supervise") { item.readOnly = true; item.production = false; item.supervision = true; node.supervision = true; node.readOnly = true; node.production = false; }
    const plannedWriteScope = item.kind === "supervise" ? [] : [...(source.writeScope || [])];
    const isolatedScope = item.kind === "supervise" ? [] : queueItemWriteScope(campaign, item.id);
    if (item.kind !== "supervise" && !isolatedScope.length) return planFailure("QUEUE_INPUT_INVALID", 422, `无法为 WorkPlan item ${item.id} 生成隔离写域。`);
    item.plannedWriteScope = plannedWriteScope;
    if (isPlainObject(item.boundary)) delete item.boundary.writeScope;
    item.writeScope = [...isolatedScope];
    item.inputHash = queueItemHash(item, { doneWhen: item.doneWhen, boundary: itemBoundary(queue, item) });
    node.writeScope = [...isolatedScope];
    node.title = node.title || item.title;
    const unit = (campaign.units || []).find((entry) => entry && entry.id === node.id);
    if (unit) { unit.writeScope = [...node.writeScope]; unit.supervision = item.kind === "supervise"; unit.readOnly = item.kind === "supervise"; unit.production = item.kind !== "supervise"; }
    queue.order.push(item.id);
    queue.items[item.id] = item;
  }
  queue.workPlans[clean.planId] = { ...cloneJson(clean), status: "active", updatedAt: now };
  campaign.workQueue = queue;
  campaign.taskEntry = {
    version: WORK_QUEUE_VERSION, config: "batch", mode: "auto", queue: true,
    boundary: {}, doneWhen: queue.doneWhen, goal: queue.goal, planId: clean.planId, createdAt: now,
  };
  return { ok: true, queue };
}

function cleanLeaseMs(leaseMs) {
  if (leaseMs === undefined || leaseMs === null) return WORK_QUEUE_DEFAULT_LEASE_MS;
  if (!Number.isInteger(leaseMs) || leaseMs < WORK_QUEUE_MIN_LEASE_MS || leaseMs > WORK_QUEUE_MAX_LEASE_MS) return null;
  return leaseMs;
}

function pruneClaims(queue) {
  const ids = Object.keys(queue.claims || {});
  if (ids.length <= WORK_QUEUE_CLAIM_HISTORY_LIMIT) return;
  const removable = ids
    .filter((id) => queue.claims[id]?.state !== "active")
    .sort((a, b) => String(queue.claims[a].claimedAt || "").localeCompare(String(queue.claims[b].claimedAt || "")));
  let extra = ids.length - WORK_QUEUE_CLAIM_HISTORY_LIMIT;
  for (const id of removable) {
    if (extra <= 0) break;
    delete queue.claims[id];
    extra -= 1;
  }
}

function expireStaleClaims(queue, nowMs, nowIso) {
  const expired = [];
  if (!isPlainObject(queue.claims)) return expired;
  for (const claim of Object.values(queue.claims)) {
    if (!claim || claim.state !== "active") continue;
    const until = Date.parse(claim.leaseUntil || "");
    if (!Number.isFinite(until) || until > nowMs) continue;
    claim.state = "expired";
    claim.expiredAt = nowIso;
    const item = queue.items?.[claim.itemId];
    if (item && item.state === "running" && item.currentClaimId === claim.id) {
      item.state = "open";
      item.currentClaimId = null;
      item.updatedAt = nowIso;
    }
    expired.push(claim.id);
  }
  if (expired.length) {
    queue.updatedAt = nowIso;
    bumpQueueRevision(queue);
  }
  return expired;
}

function bumpQueueRevision(queue) {
  queue.revision = Number.isInteger(queue.revision) ? queue.revision + 1 : 1;
  return queue.revision;
}

function itemBoundary(queue, item) {
  // WorkPlan item 自带 boundary（可与任务级边界不同）；逐项覆盖任务级默认。
  // supervise 节点只读观察：即使任务级/规划级给了 writeScope，也强制清空。
  let boundary = cloneJson(queue.boundary || {});
  if (item && isPlainObject(item.boundary)) boundary = { ...boundary, ...cloneJson(item.boundary) };
  if (item?.kind === "supervise") {
    delete boundary.writeScope;
    return boundary;
  }
  if (Array.isArray(item?.writeScope) && item.writeScope.length) boundary.writeScope = [...item.writeScope];
  return boundary;
}

function activeClaimsOf(queue, ownerKey) {
  return Object.values(queue.claims || {}).filter((claim) => claim && claim.state === "active" && claim.ownerKey === ownerKey && Date.parse(claim.leaseUntil || "") > 0);
}

function claimReceipt(campaign, queue, claim, { replayed = false, expired = [] } = {}) {
  const item = queue.items?.[claim.itemId] || {};
  const active = claim.state === "active";
  const effectiveBoundary = itemBoundary(queue, item);
  return {
    ok: true,
    taskId: campaign.id,
    itemId: claim.itemId,
    ...(item.nodeId ? { nodeId: item.nodeId } : {}),
    claimId: claim.id,
    state: active ? "running" : claim.state,
    itemState: item.state || null,
    owner: claim.owner,
    leaseUntil: claim.leaseUntil,
    leaseMs: claim.leaseMs,
    attempt: claim.attempt,
    revision: queue.revision || 0,
    fencingToken: claim.fencingToken ?? null,
    inputHash: claim.inputHash,
    outputDir: claim.outputDir,
    goal: item.goal || "",
    doneWhen: item.doneWhen || "",
    kind: item.kind || "map",
    dependsOn: Array.isArray(item.dependsOn) ? [...item.dependsOn] : [],
    plannedOwner: item.owner ?? "any",
    ...(item.kind === "supervise" ? { readOnly: true, production: false, supervision: true } : {}),
    boundary: effectiveBoundary,
    writeScope: Array.isArray(effectiveBoundary.writeScope) ? [...effectiveBoundary.writeScope] : [],
    ...(Array.isArray(item.plannedWriteScope) ? { plannedWriteScope: [...item.plannedWriteScope] } : {}),
    evidence: claim.result?.evidence || [],
    changedFiles: claim.result?.changedFiles || [],
    replayed,
    ...(expired.length ? { expiredClaims: expired } : {}),
    ...(claim.result ? { result: cloneJson(claim.result) } : {}),
    nextAction: active
      ? {
          owner: "agent", verb: "complete",
          text: "在当前 outputDir 内按 writeScope 执行；完成后调用 cluster_task action=complete 并附 evidence。delivered 待独立复核；通过后记 verified，不等于真人 accepted。",
          entry: { tool: "cluster_task", args: { action: "complete", taskId: campaign.id, claimId: claim.id, result: "delivered" } },
        }
      : {
          owner: "agent", verb: "next",
          text: "当前 claim 已结束；可再次 cluster_task action=next 领取下一项。",
          entry: { tool: "cluster_task", args: { action: "next", taskId: campaign.id } },
        },
  };
}

function poolCounts(queue) {
  const counts = { total: 0, open: 0, running: 0, delivered: 0, verified: 0, accepted: 0, blocked: 0, stopped: 0 };
  for (const id of queue.order || []) {
    const item = queue.items?.[id];
    if (!item) continue;
    counts.total += 1;
    if (item.state in counts) counts[item.state] += 1;
  }
  return counts;
}

function ownerTeamId(owner) {
  if (typeof owner === "string") return owner === "any" ? null : owner;
  if (!isPlainObject(owner)) return null;
  if (owner.kind === "team" || owner.kind === "team-member") return owner.id || owner.teamId || null;
  return null;
}

/**
 * 只读计算一个 item 为什么不可领。next/list 用同一组原因，避免 list 说可领而 next 拒绝。
 * 返回顺序固定：状态 → 依赖 → 时限 → owner 资格。
 */
function workQueueItemReasons(queue, item, { owner = null, teamId = null, sessionId = null, nowMs = Date.now() } = {}) {
  const reasons = [];
  if (item.state !== "open") {
    if (item.state === "running") reasons.push({ code: "CLAIM_ACTIVE", state: item.state });
    else if (item.state === "delivered") reasons.push({ code: "AWAITING_VERIFICATION", state: item.state });
    else if (item.state === "verified") reasons.push({ code: "ALREADY_VERIFIED", state: item.state });
    else if (item.state === "accepted") reasons.push({ code: "ALREADY_ACCEPTED", state: item.state });
    else if (item.state === "blocked") reasons.push({ code: "ITEM_BLOCKED", state: item.state });
    else if (item.state === "stopped") reasons.push({ code: "ITEM_STOPPED", state: item.state });
    else reasons.push({ code: "ITEM_NOT_OPEN", state: item.state });
  }
  for (const depId of Array.isArray(item.dependsOn) ? item.dependsOn : []) {
    const upstream = queue.items?.[depId];
    const upstreamState = upstream?.state || "missing";
    const ready = ["verified", "accepted"].includes(upstreamState);
    if (!ready) reasons.push({
      code: "DEPENDENCY_NOT_READY", dependencyId: depId, required: "verified", upstreamState,
    });
  }
  const deadlineAt = itemBoundary(queue, item).deadlineAt || null;
  if (deadlineAt) {
    const until = Date.parse(deadlineAt);
    if (!Number.isFinite(until) || nowMs >= until) reasons.push({ code: "WINDOW_CLOSED", deadlineAt });
  }
  const plannedOwner = typeof item.owner === "string" ? item.owner : "any";
  if (plannedOwner !== "any" && (!teamId || plannedOwner !== teamId)) {
    reasons.push({ code: "OWNER_MISMATCH", owner: plannedOwner, teamId: teamId || null });
  }
  return reasons;
}

function listItemProjection(campaign, queue, item, reasons) {
  return {
    taskId: campaign.id, itemId: item.id, ...(item.nodeId ? { nodeId: item.nodeId } : {}), kind: item.kind || "map",
    title: item.title || "", goal: item.goal, doneWhen: item.doneWhen,
    state: item.state,
    dependsOn: Array.isArray(item.dependsOn) ? [...item.dependsOn] : [],
    owner: item.owner ?? "any", deadlineAt: itemBoundary(queue, item).deadlineAt || null,
    claimable: reasons.length === 0, reasons,
    ...(item.kind === "supervise" ? { readOnly: true, production: false, supervision: true } : {}),
    ...(Array.isArray(item.plannedWriteScope) ? { plannedWriteScope: [...item.plannedWriteScope] } : {}),
    writeScope: Array.isArray(item.writeScope) ? [...item.writeScope] : [],
  };
}

/**
 * 工作清单（含不可领原因）。teamId 非空时按 §5.3 只暴露本队可领/已领 WorkPlan 项：
 * 其它队 owner 不符的项不列出；依赖未就绪、过期项仍列出并明确标注 held。
 * 无 teamId（项目负责人）时可看全量；领取顺序就是 items 数组的 order。
 */
export function workQueueList(campaign, {
  owner = null, teamId = null, sessionId = null, scope = "all", nowMs = Date.now(),
} = {}) {
  if (!isWorkQueueCampaign(campaign)) return fail("QUEUE_NOT_FOUND", 409, "该任务不是原生工作池任务。");
  const queue = campaign.workQueue;
  const effectiveTeam = teamId || ownerTeamId(owner);
  const ids = [...(queue.order || [])];
  if (!queue.planId && queue.items && Object.keys(queue.items).length) {
    if (!ids.length) ids.push(...Object.keys(queue.items));
  }
  const entries = ids.filter((id) => queue.items?.[id]).map((id) => {
    const item = queue.items[id];
    const reasons = workQueueItemReasons(queue, item, { owner, teamId: effectiveTeam, sessionId, nowMs });
    const visible = queue.planId && scope === "team" && effectiveTeam
      ? !reasons.some((reason) => reason.code === "OWNER_MISMATCH")
      : true;
    return { item, reasons, visible };
  }).filter((entry) => entry.visible);
  const items = entries.map(({ item, reasons }) => listItemProjection(campaign, queue, item, reasons));
  return {
    ok: true, taskId: campaign.id, planId: queue.planId || null,
    revision: queue.revision || 0, items,
    claimable: items.filter((item) => item.claimable).map((item) => item.itemId),
    held: items.filter((item) => !item.claimable).map((item) => ({ itemId: item.itemId, reasons: item.reasons })),
    count: items.length, claimableCount: items.filter((item) => item.claimable).length,
    heldCount: items.filter((item) => !item.claimable).length,
    deliveredIsAccepted: false,
  };
}

/**
 * 原子领取一项。调用方（engine）必须持有单写者路径并在返回 ok 后 persist；
 * 若返回 expiredClaims 而 ok=false，也必须 persist 过期回收。
 */
export function workQueueNext(campaign, {
  owner, ownerKey, limit = 1, sessionId = null, actionKey = null, leaseMs = null, claimId = null,
  itemId = null, teamId = null, nowMs = Date.now(), nowIso = new Date(nowMs).toISOString(),
} = {}) {
  if (!isWorkQueueCampaign(campaign)) return fail("QUEUE_NOT_FOUND", 409, "该任务不是原生工作池任务。");
  const queue = campaign.workQueue;
  if (!isPlainObject(queue.items) || !isPlainObject(queue.claims)) return fail("QUEUE_STATE_INVALID", 422, "工作池状态损坏，拒绝领取。");
  if (!isPlainObject(owner) || typeof ownerKey !== "string" || !ownerKey) return fail("QUEUE_OWNER_REQUIRED", 422, "缺少调用者归属，不能领取。");
  const maxLease = cleanLeaseMs(leaseMs);
  if (maxLease === null) return fail("QUEUE_LEASE_INVALID", 422, `leaseMs 必须是 ${WORK_QUEUE_MIN_LEASE_MS}..${WORK_QUEUE_MAX_LEASE_MS} 的整数毫秒。`, { field: "leaseMs" });
  const expired = expireStaleClaims(queue, nowMs, nowIso);

  if (claimId !== null && claimId !== undefined) {
    const claim = queue.claims[String(claimId)];
    if (!claim) return fail("CLAIM_NOT_FOUND", 404, `未找到 claim ${claimId}。`, { expiredClaims: expired });
    if (claim.ownerKey !== ownerKey || (sessionId && claim.sessionId && claim.sessionId !== sessionId)) {
      return fail("CLAIM_OWNER_MISMATCH", 403, "该 claim 不属于当前调用者（仅原 owner 可读取/续用）。", { expiredClaims: expired });
    }
    if (claim.state === "active") return claimReceipt(campaign, queue, claim, { replayed: true, expired });
    return fail(claim.state === "expired" ? "LEASE_EXPIRED" : "CLAIM_ALREADY_FINISHED", 409, `claim ${claimId} 已是 ${claim.state}，不能再续用。`, { expiredClaims: expired });
  }

  if (actionKey !== null && actionKey !== undefined) {
    if (typeof actionKey !== "string" || !actionKey.trim() || actionKey.length > 200) return fail("ACTION_KEY_INVALID", 422, "actionKey 必须是非空字符串（≤200 字）。", { expiredClaims: expired });
    const used = queue.actionKeys?.[actionKey];
    if (used) {
      if (used.kind !== "next" || used.ownerKey !== ownerKey) return fail("ACTION_KEY_CONFLICT", 409, `actionKey ${actionKey} 已被其它操作/其它 owner 使用。`, { expiredClaims: expired });
      const claim = queue.claims?.[used.claimId];
      if (!claim) return fail("ACTION_KEY_CONFLICT", 409, `actionKey ${actionKey} 指向的 claim 已不可回读。`, { expiredClaims: expired });
      return claimReceipt(campaign, queue, claim, { replayed: true, expired });
    }
  }

  const active = activeClaimsOf(queue, ownerKey);
  if (active.length > 0) {
    if (!actionKey) return claimReceipt(campaign, queue, active[0], { replayed: true, expired });
    if (active.length >= limit) {
    return fail("ACTIVE_CLAIM_LIMIT", 409, `当前 owner 已有 ${active.length} 个活动 claim，达到本轮上限 ${limit}；先 complete 再领取。`, {
      expiredClaims: expired, activeClaimIds: active.map((claim) => claim.id), claimLimit: limit,
    });
    }
  }

  const effectiveTeam = teamId || ownerTeamId(owner);
  const reasonFor = (entry) => workQueueItemReasons(queue, entry, { owner, teamId: effectiveTeam, sessionId, nowMs });
  let nextId = null;
  if (itemId !== null && itemId !== undefined) {
    const wanted = String(itemId);
    const explicit = queue.items?.[wanted];
    if (!explicit) return fail("ITEM_NOT_FOUND", 404, `未找到 item ${wanted}。`, { expiredClaims: expired, itemId: wanted, availableItemIds: [...(queue.order || [])] });
    const reasons = reasonFor(explicit);
    if (reasons.length) {
      const code = reasons.some((reason) => reason.code === "WINDOW_CLOSED") ? "WINDOW_CLOSED" : "ITEM_NOT_CLAIMABLE";
      return fail(code, 409, code === "WINDOW_CLOSED" ? `item ${wanted} 的 deadlineAt 已到期，不能再领取（已在飞 claim 不受影响）。` : `item ${wanted} 当前不可领，原因见 reasons。`, {
        expiredClaims: expired, itemId: wanted, reasons, ...(reasons.find((r) => r.code === "WINDOW_CLOSED")?.deadlineAt ? { deadlineAt: reasons.find((r) => r.code === "WINDOW_CLOSED").deadlineAt } : {}),
      });
    }
    nextId = wanted;
  } else {
    let candidates = (queue.order || []).filter((id) => queue.items?.[id]?.state === "open");
    const held = [];
    for (const candidate of candidates) {
      const reasons = reasonFor(queue.items[candidate]);
      if (reasons.length === 0) { nextId = candidate; break; }
      held.push({ itemId: candidate, reasons });
    }
    if (!nextId) {
      const counts = poolCounts(queue);
      if (held.length) {
        const windowOnly = held.every((entry) => entry.reasons.some((reason) => reason.code === "WINDOW_CLOSED"));
        return fail(windowOnly ? "WINDOW_CLOSED" : "QUEUE_HELD", 409,
          windowOnly ? "当前可领 item 的 deadlineAt 都已到期（不中断在飞 claim）。" : "当前没有可领 item：就绪项被依赖/owner/时限挡住，原因见 held。",
          { expiredClaims: expired, counts, held, ...(windowOnly ? { reasons: held.flatMap((entry) => entry.reasons) } : {}) });
      }
      const reason = counts.total === 0 ? "no_items" : counts.running > 0 ? "all_running" : counts.open === 0 && counts.total > 0 ? "all_terminal" : "no_open_items";
      return fail("QUEUE_EMPTY", 409, "当前没有可领取的 item（空池或全部已在飞/终态）。", { expiredClaims: expired, counts, reason });
    }
  }
  const item = queue.items[nextId];
  const expectedHash = currentInputHash(campaign, item);
  if (item.inputHash !== expectedHash) {
    return fail("INPUT_HASH_MISMATCH", 409, `item ${nextId} 的输入已变化或哈希不符，拒绝按旧输入领取。`, { expiredClaims: expired, itemId: nextId });
  }
  const newClaimId = `claim_${randomUUID()}`;
  const outputDir = queueOutputDir(campaign, item.id, newClaimId);
  if (!outputDir) return fail("QUEUE_INPUT_INVALID", 422, `无法为 item ${nextId} 生成工作区内的安全 outputDir。`, { expiredClaims: expired });
  const effectiveLease = maxLease;
  const leaseUntil = new Date(nowMs + effectiveLease).toISOString();
  const attempt = (Number.isInteger(item.attempt) ? item.attempt : 0) + 1;
  const fence = (Number.isInteger(queue.fenceSeq) ? queue.fenceSeq : 0) + 1;
  queue.fenceSeq = fence;
  const claim = {
    id: newClaimId, itemId: item.id, owner: cloneJson(owner), ownerKey, sessionId,
    claimedAt: nowIso, leaseUntil, leaseMs: effectiveLease, attempt, inputHash: item.inputHash, outputDir,
    fence, fencingToken: fence,
    writeScope: Array.isArray(item.writeScope) ? [...item.writeScope] : [],
    boundary: itemBoundary(queue, item),
    state: "active", actionKey: actionKey || null, result: null,
  };
  queue.claims[newClaimId] = claim;
  item.state = "running";
  item.currentClaimId = newClaimId;
  item.attempt = attempt;
  item.updatedAt = nowIso;
  queue.updatedAt = nowIso;
  bumpQueueRevision(queue);
  if (actionKey) {
    queue.actionKeys = isPlainObject(queue.actionKeys) ? queue.actionKeys : {};
    queue.actionKeys[actionKey] = { kind: "next", ownerKey, claimId: newClaimId, at: nowIso };
  }
  pruneClaims(queue);
  const node = (campaign.nodes || []).find((entry) => entry && entry.id === item.id);
  if (node) { node.status = "running"; node.error = null; }
  const unit = (campaign.units || []).find((entry) => entry && entry.id === item.id);
  if (unit) unit.status = "running";
  if (campaign.status === "planned") campaign.status = "running";
  return claimReceipt(campaign, queue, claim, { replayed: false, expired });
}

function normalizeEvidence(input) {
  if (input === undefined || input === null) return { ok: true, value: [] };
  if (!Array.isArray(input)) return { ok: false, error: "evidence 必须是数组（字符串或 {kind,ref,asOf}）。" };
  if (input.length > WORK_QUEUE_MAX_EVIDENCE) return { ok: false, error: `evidence 最多 ${WORK_QUEUE_MAX_EVIDENCE} 条。` };
  const out = [];
  for (let i = 0; i < input.length; i += 1) {
    const entry = input[i];
    if (typeof entry === "string") {
      const text = entry.trim();
      if (!text || text.length > 2000) return { ok: false, error: `evidence[${i}] 必须是非空字符串（≤2000 字）。` };
      out.push(text);
    } else if (isPlainObject(entry) && typeof entry.ref === "string" && entry.ref.trim()) {
      out.push({ kind: typeof entry.kind === "string" && entry.kind.trim() ? entry.kind.trim().slice(0, 40) : "ref",
        ref: entry.ref.trim().slice(0, 2000), ...(typeof entry.asOf === "string" && entry.asOf.trim() ? { asOf: entry.asOf.trim().slice(0, 80) } : {}) });
    } else {
      return { ok: false, error: `evidence[${i}] 必须是非空字符串或带非空 ref 的对象。` };
    }
  }
  return { ok: true, value: out };
}

function normalizeChangedFiles(input) {
  if (input === undefined || input === null) return { ok: true, value: [] };
  if (!Array.isArray(input)) return { ok: false, error: "changedFiles 必须是字符串数组。" };
  if (input.length > WORK_QUEUE_MAX_CHANGED_FILES) return { ok: false, error: `changedFiles 最多 ${WORK_QUEUE_MAX_CHANGED_FILES} 条。` };
  const out = [];
  for (let i = 0; i < input.length; i += 1) {
    if (typeof input[i] !== "string" || !input[i].trim() || input[i].trim().length > 1000) {
      return { ok: false, error: `changedFiles[${i}] 必须是非空路径字符串（≤1000 字）。` };
    }
    out.push(input[i].trim());
  }
  return { ok: true, value: out };
}

function scopeEntry(entry) {
  let text = String(entry || "").trim().replace(/\\/g, "/");
  if (text.startsWith("./")) text = text.slice(2);
  let dir = false;
  if (text.endsWith("/**")) { text = text.slice(0, -3); dir = true; }
  if (text.endsWith("/")) { text = text.slice(0, -1); dir = true; }
  return { text, dir };
}

/**
 * 校验提交者申报的 changedFiles 落在声明 writeScope 内且在 workspace 根内。
 * 只有词法校验（拒绝绝对越界、.. 逃逸、与 scope 不匹配）；不替代 OS 级权限隔离。
 */
export function checkChangedFiles(campaign, changedFiles, { writeScope = null } = {}) {
  const files = Array.isArray(changedFiles) ? changedFiles : [];
  const root = typeof campaign?.workspace?.path === "string" && campaign.workspace.path.trim()
    ? resolvePath(campaign.workspace.path.trim()) : null;
  const boundary = queueBoundary(campaign);
  const scopes = Array.isArray(writeScope) ? writeScope : (Array.isArray(boundary.writeScope) ? boundary.writeScope : []);
  const violations = [];
  const normalized = [];
  for (const raw of files) {
    let rel = null;
    let candidate = null;
    try {
      candidate = isAbsolute(raw) ? resolvePath(raw) : resolvePath(root || "/", raw);
      if (!root) { violations.push({ file: raw, reason: "workspace_unknown" }); continue; }
      const relRaw = isAbsolute(raw) ? candidate.slice(root.length) : raw;
      const relNormalized = resolvePath(candidate).slice(root.length).replace(/^([/\\])+/, "").replace(/\\/g, "/");
      if (!candidate.startsWith(root + "/") && candidate !== root) { violations.push({ file: raw, reason: "outside_workspace" }); continue; }
      if (candidate === root) { violations.push({ file: raw, reason: "not_a_file" }); continue; }
      rel = relNormalized;
      if (!rel || rel.split("/").includes("..") || rel.startsWith("/")) { violations.push({ file: raw, reason: "outside_workspace" }); continue; }
      void relRaw;
    } catch {
      violations.push({ file: raw, reason: "invalid_path" }); continue;
    }
    if (scopes.length === 0) { violations.push({ file: raw, reason: "readonly_task" }); continue; }
    const hit = scopes.some((entry) => {
      const scope = scopeEntry(entry);
      if (!scope.text) return false;
      if (scope.dir) return rel === scope.text || rel.startsWith(`${scope.text}/`);
      return rel === scope.text;
    });
    if (!hit) { violations.push({ file: raw, reason: "outside_write_scope", relative: rel }); continue; }
    normalized.push(rel);
  }
  return { ok: violations.length === 0, files: [...new Set(normalized)], violations };
}

/**
 * 完成当前 claim：delivered 进入“待独立复核”（不是 accepted）；blocked 保留原因；released 放回 open。
 * 幂等：同 claim 同 outcome 重复提交返回原 receipt；不同则 409。
 */
export function workQueueComplete(campaign, {
  claimId, outcome, summary = null, evidence = null, changedFiles = null, actionKey = null,
  ownerKey = null, sessionId = null, fencingToken = null,
  nowMs = Date.now(), nowIso = new Date(nowMs).toISOString(),
} = {}) {
  if (!isWorkQueueCampaign(campaign)) return fail("QUEUE_NOT_FOUND", 409, "该任务不是原生工作池任务。");
  const queue = campaign.workQueue;
  if (!WORK_QUEUE_OUTCOMES.includes(outcome)) {
    return fail("QUEUE_OUTCOME_INVALID", 422, `result 只接受 ${WORK_QUEUE_OUTCOMES.join("、")}。`, { field: "result" });
  }
  const id = typeof claimId === "string" ? claimId.trim() : "";
  if (!id) return fail("CLAIM_ID_REQUIRED", 422, "complete 需要 claimId（从 next 回执取得）。", { field: "claimId" });
  const expired = expireStaleClaims(queue, nowMs, nowIso);
  const claim = queue.claims?.[id];
  if (!claim) return fail("CLAIM_NOT_FOUND", 404, `未找到 claim ${id}。`, { expiredClaims: expired });
  if (ownerKey === null || claim.ownerKey !== ownerKey || (sessionId && claim.sessionId && claim.sessionId !== sessionId)) {
    return fail("CLAIM_OWNER_MISMATCH", 403, "该 claim 不属于当前调用者，不能 complete。", { expiredClaims: expired });
  }
  if (fencingToken !== null && fencingToken !== undefined && Number(fencingToken) !== Number(claim.fencingToken ?? 0)) {
    return fail("QUEUE_FENCING_CONFLICT", 409, "fencingToken 已过期（该 item 已由新 attempt 接管），拒绝旧 attempt 的完成。", {
      expectedFencingToken: Number(fencingToken), fencingToken: claim.fencingToken ?? null, claimId: id,
    });
  }
  if (actionKey !== null && actionKey !== undefined) {
    const used = queue.actionKeys?.[actionKey];
    if (used) {
      if (used.kind !== "complete" || used.ownerKey !== ownerKey || used.claimId !== id || used.outcome !== outcome) {
        return fail("ACTION_KEY_CONFLICT", 409, `actionKey ${actionKey} 已被其它操作/claim/outcome 使用。`, { expiredClaims: expired });
      }
      return completeReceipt(campaign, queue, claim, { replayed: true, expired });
    }
  }
  if (claim.state !== "active") {
    if (claim.state === outcome && claim.result) {
      const sameEvidence = canonicalJson(claim.result.evidence || []) === canonicalJson(Array.isArray(evidence) ? evidence : []);
      const sameFiles = canonicalJson(claim.result.changedFiles || []) === canonicalJson(Array.isArray(changedFiles) ? changedFiles : []);
      const sameSummary = String(claim.result.summary || "") === String(summary ?? "");
      if (sameEvidence && sameFiles && sameSummary) return completeReceipt(campaign, queue, claim, { replayed: true, expired });
    }
    if (claim.state === "expired") return fail("LEASE_EXPIRED", 409, "claim 租约已过期，不能 complete；如仍需执行请重新 next。", { expiredClaims: expired, claimId: id });
    return fail("CLAIM_ALREADY_FINISHED", 409, `claim ${id} 已结束为 ${claim.state}，不能改写为 ${outcome}。`, { expiredClaims: expired });
  }
  // 输入绑定：claim 期间输入/边界若被改动，旧 claim 不能继续交付。
  if (claim.inputHash !== currentInputHash(campaign, queue.items[claim.itemId])) {
    return fail("INPUT_HASH_MISMATCH", 409, "claim 的 inputHash 已过期（任务输入/边界被改动），拒绝交付。", { expiredClaims: expired, claimId: id });
  }
  const cleanEvidence = normalizeEvidence(evidence);
  if (!cleanEvidence.ok) return fail("QUEUE_EVIDENCE_INVALID", 422, cleanEvidence.error, { expiredClaims: expired, field: "evidence" });
  const cleanFiles = normalizeChangedFiles(changedFiles);
  if (!cleanFiles.ok) return fail("QUEUE_CHANGED_FILES_INVALID", 422, cleanFiles.error, { expiredClaims: expired, field: "changedFiles" });
  const text = summary === null || summary === undefined ? "" : typeof summary === "string" ? summary.trim() : null;
  if (text === null) return fail("QUEUE_SUMMARY_INVALID", 422, "summary 必须是字符串。", { expiredClaims: expired, field: "summary" });
  if (text.length > 8000) return fail("QUEUE_SUMMARY_INVALID", 422, "summary 过长（≤8000 字）。", { expiredClaims: expired, field: "summary" });
  if (outcome === "blocked" && !text) return fail("QUEUE_BLOCK_REASON_REQUIRED", 422, "blocked 必须给出非空 summary（原因与断点）。", { expiredClaims: expired, field: "summary" });
  if (outcome === "delivered" && cleanEvidence.value.length === 0) return fail("QUEUE_EVIDENCE_REQUIRED", 422, "delivered 必须附至少一条可回读 evidence。", { expiredClaims: expired, field: "evidence" });
  const item = queue.items?.[claim.itemId];
  const itemScope = Array.isArray(item?.writeScope) ? item.writeScope : null;
  const scopeCheck = checkChangedFiles(campaign, cleanFiles.value, { writeScope: itemScope });
  if (!scopeCheck.ok) {
    return fail("WRITE_SCOPE_VIOLATION", 422, "changedFiles 越出当前任务的 writeScope/工作区或只读任务声明了写入，拒绝交付。", { expiredClaims: expired, field: "changedFiles", violations: scopeCheck.violations });
  }
  // WorkPlan 的声明 writeScope 是隔离 outputDir 内的相对范围；这里去掉隔离前缀后再按声明范围
  // 核对一次，防止“实际写到 outputDir 了但不在规划的专业写域内”也算交付。
  if (Array.isArray(item?.plannedWriteScope)) {
    const plannedRoot = claim.outputDir ? resolvePath(claim.outputDir) : null;
    const planned = [];
    for (const file of scopeCheck.files) {
      const abs = resolvePath(campaign.workspace.path, file);
      const relInOutput = plannedRoot ? relative(plannedRoot, abs).replace(/\\/g, "/") : null;
      if (!relInOutput || relInOutput === ".." || relInOutput.startsWith("../") || relInOutput.startsWith("/")) {
        planned.push({ file, reason: "outside_claim_output" });
        continue;
      }
      const covered = item.plannedWriteScope.some((entry) => {
        const scope = scopeEntry(entry);
        if (!scope.text || relInOutput === scope.text) return true;
        return scope.dir && relInOutput.startsWith(`${scope.text}/`);
      });
      if (!covered) planned.push({ file, relative: relInOutput, reason: "outside_planned_write_scope" });
    }
    if (planned.length) {
      return fail("WRITE_SCOPE_VIOLATION", 422, "changedFiles 超出 WorkPlan item 声明的 plannedWriteScope，拒绝交付。", {
        expiredClaims: expired, field: "changedFiles", violations: planned,
      });
    }
  }
  const result = {
    outcome, summary: text || null, evidence: cleanEvidence.value, changedFiles: scopeCheck.files,
    at: nowIso, claimId: id, itemId: claim.itemId,
    sessionId: sessionId || claim.sessionId || null, ownerKey,
  };
  claim.state = outcome;
  claim.result = result;
  claim.completedAt = nowIso;
  item.updatedAt = nowIso;
  item.result = result;
  if (outcome === "released") {
    item.state = "open"; item.currentClaimId = null; item.releasedClaimId = id;
  } else if (outcome === "delivered") {
    item.state = "delivered"; item.currentClaimId = id; item.deliveredClaimId = id; item.deliveredAt = nowIso;
    if (item.kind && item.kind !== "supervise") {
      // 每个生产类 item（map/reduce）交付即进入独立待复核，delivered 不等于 verified。
      item.verification = {
        required: true, state: "pending", producerSessionId: sessionId || claim.sessionId || result.sessionId || null,
        producerOwnerKey: ownerKey, producerClaimId: id, requestedAt: nowIso,
      };
    } else if (item.kind === "supervise") {
      item.supervision = { ...(isPlainObject(item.supervision) ? item.supervision : {}), readOnly: true, production: false, observedAt: nowIso, producerSessionId: sessionId || claim.sessionId || null };
    }
  } else {
    item.state = "blocked"; item.currentClaimId = id; item.blockedClaimId = id; item.blockedAt = nowIso;
  }
  queue.updatedAt = nowIso;
  const node = (campaign.nodes || []).find((entry) => entry && entry.id === item.id);
  if (node) {
    if (outcome === "delivered") {
      // 只用现有调度词汇 submitted 表示“已交，待独立复核”；绝不写 accepted/completed。
      node.status = "submitted"; node.error = null;
      node.queueResult = { claimId: id, outcome, summary: text || null, evidence: cleanEvidence.value, changedFiles: scopeCheck.files, at: nowIso };
    } else if (outcome === "blocked") {
      node.status = "failed"; node.error = text;
      node.queueResult = { claimId: id, outcome, summary: text, evidence: cleanEvidence.value, changedFiles: scopeCheck.files, at: nowIso };
    } else {
      node.status = "pending"; node.error = null; node.queueResult = { claimId: id, outcome, summary: text || null, at: nowIso };
    }
  }
  const unit = (campaign.units || []).find((entry) => entry && entry.id === item.id);
  if (unit) {
    if (outcome === "delivered") unit.status = "submitted";
    else if (outcome === "blocked") unit.status = "failed";
    else unit.status = "pending";
  }
  if (actionKey) {
    queue.actionKeys = isPlainObject(queue.actionKeys) ? queue.actionKeys : {};
    queue.actionKeys[actionKey] = { kind: "complete", ownerKey, claimId: id, outcome, at: nowIso };
  }
  if (item) {
    item.result = { ...item.result, changedFiles: scopeCheck.files };
  }
  bumpQueueRevision(queue);
  return completeReceipt(campaign, queue, claim, { replayed: false, expired });
}

function stopReceipt(campaign, queue, claim, { replayed = false, expired = [] } = {}) {
  const item = queue.items?.[claim.itemId] || {};
  const result = claim.result || {};
  const effectiveBoundary = itemBoundary(queue, item);
  return {
    ok: true, taskId: campaign.id, itemId: claim.itemId, claimId: claim.id,
    result: "stopped", state: "stopped", itemState: item.state,
    owner: claim.owner, leaseUntil: claim.leaseUntil, revision: queue.revision || 0,
    fencingToken: claim.fencingToken ?? null, inputHash: claim.inputHash, outputDir: claim.outputDir,
    boundary: effectiveBoundary,
    writeScope: Array.isArray(effectiveBoundary.writeScope) ? [...effectiveBoundary.writeScope] : [],
    reason: claim.stopReason || result.reason || null,
    summary: result.summary || null,
    evidence: result.evidence || [], changedFiles: result.changedFiles || [],
    stoppedAt: claim.stoppedAt || result.at || null,
    replayed,
    ...(expired.length ? { expiredClaims: expired } : {}),
    nextAction: {
      owner: "agent", verb: "inspect",
      text: "claim 已 stopped，断点原因已保留；该项不再可领、不会自动续跑。需要继续时由项目负责人按断点另行交办或重开。",
      entry: { tool: "cluster_task", args: { action: "view", taskId: campaign.id } },
    },
  };
}

/**
 * 停止 active claim：item/claim 都记为 stopped（不是 released），保留原因、断点与证据。
 * 同 claim 同 reason 重复调用返回原 receipt；不同 reason 或已结束的其它状态 409。
 */
export function workQueueStop(campaign, {
  claimId, reason = null, ownerKey = null, sessionId = null, actionKey = null,
  nowMs = Date.now(), nowIso = new Date(nowMs).toISOString(),
} = {}) {
  if (!isWorkQueueCampaign(campaign)) return fail("QUEUE_NOT_FOUND", 409, "该任务不是原生工作池任务。");
  const queue = campaign.workQueue;
  const id = typeof claimId === "string" ? claimId.trim() : "";
  if (!id) return fail("CLAIM_ID_REQUIRED", 422, "stop 需要 claimId（从 next 回执取得）。", { field: "claimId" });
  const reasonText = typeof reason === "string" ? reason.trim() : "";
  if (!reasonText) return fail("TASK_REASON_REQUIRED", 422, "stop 需要非空 reason：写清为什么停、断点与后续去向。", { field: "reason" });
  if (reasonText.length > 500) return fail("TASK_REASON_TOO_LONG", 422, "stop 的 reason 最多 500 字。", { field: "reason" });
  const expired = expireStaleClaims(queue, nowMs, nowIso);
  const claim = queue.claims?.[id];
  if (!claim) return fail("CLAIM_NOT_FOUND", 404, `未找到 claim ${id}。`, { expiredClaims: expired });
  if (ownerKey !== null && claim.ownerKey !== ownerKey) {
    return fail("CLAIM_OWNER_MISMATCH", 403, "该 claim 不属于当前调用者，不能 stop。", { expiredClaims: expired });
  }
  if (sessionId !== null && claim.sessionId && claim.sessionId !== sessionId) {
    return fail("CLAIM_OWNER_MISMATCH", 403, "该 claim 不属于当前调用者，不能 stop。", { expiredClaims: expired });
  }
  const reasonHash = sha256(reasonText);
  if (actionKey !== null && actionKey !== undefined) {
    if (typeof actionKey !== "string" || !actionKey.trim() || actionKey.length > 200) {
      return fail("ACTION_KEY_INVALID", 422, "actionKey 必须是非空字符串（≤200 字）。", { expiredClaims: expired });
    }
    const used = queue.actionKeys?.[actionKey];
    if (used) {
      if (used.kind !== "stop" || used.claimId !== id || used.reasonHash !== reasonHash) {
        return fail("ACTION_KEY_CONFLICT", 409, `actionKey ${actionKey} 已被其它操作或另一断点原因使用。`, { expiredClaims: expired });
      }
      return stopReceipt(campaign, queue, claim, { replayed: true, expired });
    }
  }
  if (claim.state === "stopped") {
    if (claim.stopReason === reasonText) return stopReceipt(campaign, queue, claim, { replayed: true, expired });
    return fail("CLAIM_ALREADY_STOPPED", 409, `claim ${id} 已停止，原断点原因为 ${JSON.stringify(claim.stopReason || "")}；重复 stop 要带同一原因。`, {
      expiredClaims: expired, reason: claim.stopReason || null,
    });
  }
  if (claim.state !== "active") {
    return fail("CLAIM_ALREADY_FINISHED", 409, `claim ${id} 已结束为 ${claim.state}，不能再 stop。`, { expiredClaims: expired });
  }
  const result = {
    outcome: "stopped", summary: reasonText, reason: reasonText, evidence: [], changedFiles: [],
    at: nowIso, claimId: id, itemId: claim.itemId,
    sessionId: claim.sessionId || null, ownerKey: claim.ownerKey || null,
  };
  claim.state = "stopped";
  claim.result = result;
  claim.stopReason = reasonText;
  claim.stoppedAt = nowIso;
  claim.completedAt = nowIso;
  const item = queue.items?.[claim.itemId];
  if (item) {
    item.state = "stopped";
    item.currentClaimId = id;
    item.stoppedClaimId = id;
    item.stoppedAt = nowIso;
    item.stopReason = reasonText;
    item.result = result;
    item.updatedAt = nowIso;
    const node = (campaign.nodes || []).find((entry) => entry && entry.id === item.id);
    if (node) {
      node.status = "cancelled";
      node.error = null;
      node.queueResult = { claimId: id, outcome: "stopped", summary: reasonText, at: nowIso };
    }
    const unit = (campaign.units || []).find((entry) => entry && entry.id === item.id);
    if (unit) unit.status = "cancelled";
  }
  queue.updatedAt = nowIso;
  if (actionKey) {
    queue.actionKeys = isPlainObject(queue.actionKeys) ? queue.actionKeys : {};
    queue.actionKeys[actionKey] = { kind: "stop", ownerKey: ownerKey || claim.ownerKey || null, claimId: id, reasonHash, at: nowIso };
  }
  bumpQueueRevision(queue);
  return stopReceipt(campaign, queue, claim, { replayed: false, expired });
}

function completeReceipt(campaign, queue, claim, { replayed = false, expired = [] } = {}) {
  const item = queue.items?.[claim.itemId] || {};
  const result = claim.result || {};
  const effectiveBoundary = itemBoundary(queue, item);
  const nextAction = claim.state === "delivered"
    ? {
        owner: "agent", verb: "auto_verify",
        text: "交付已记录（delivered）；插件会自动派出不同于生产会话的独立 verifier 复核，通过后自动记 verified 并解锁允许的下游。调用者无需手动 verify，也无需等待真人 accepted。",
        entry: { tool: "cluster_task", args: { action: "next", taskId: campaign.id } },
      }
    : claim.state === "blocked"
      ? {
          owner: "agent", verb: "inspect",
          text: "交付被 blocked，原因与断点已留证；先核对 blocked 原因再决定重试、释放或由项目负责人处理，不产生默认真人验收。",
          entry: { tool: "cluster_task", args: { action: "view", taskId: campaign.id } },
        }
      : {
          owner: "agent", verb: "next",
          text: "已释放当前 claim；可再次领取下一项。",
          entry: { tool: "cluster_task", args: { action: "next", taskId: campaign.id } },
        };
  return {
    ok: true,
    taskId: campaign.id,
    itemId: claim.itemId,
    claimId: claim.id,
    result: claim.state,
    state: item.state,
    itemState: item.state,
    owner: claim.owner,
    leaseUntil: claim.leaseUntil,
    revision: queue.revision || 0,
    fencingToken: claim.fencingToken ?? null,
    inputHash: claim.inputHash,
    outputDir: claim.outputDir,
    boundary: effectiveBoundary,
    writeScope: Array.isArray(effectiveBoundary.writeScope) ? [...effectiveBoundary.writeScope] : [],
    summary: result.summary || null,
    evidence: result.evidence || [],
    changedFiles: result.changedFiles || [],
    completedAt: result.at || claim.completedAt || null,
    replayed,
    ...(expired.length ? { expiredClaims: expired } : {}),
    nextAction,
  };
}

/**
 * 独立复核通过：仅 delivered 的生产类 item 可以 verified。delivered→verified 必须由
 * 与生产者 session 不同的 verifier 提交 evidence；supervise 只读不参与验收/生产计数。
 * verified 不是真人 accepted：后者只在项目/阶段最终结果或明确真人关口由真实人类入口产生。
 * 该纯函数只动工作池自身状态；上层 engine 在取得单写者锁后再持久化。
 */
export function workQueueVerify(campaign, {
  itemId, verifierSessionId, evidence, summary = "",
  now = new Date().toISOString(),
} = {}) {
  if (!isWorkQueueCampaign(campaign)) return fail("QUEUE_NOT_FOUND", 409, "该任务不是原生工作池任务。");
  const queue = campaign.workQueue;
  const item = queue.items?.[String(itemId || "")];
  if (!item) return fail("ITEM_NOT_FOUND", 404, `未找到 item ${itemId || "(缺失)"}。`, { itemId: itemId || null });
  if (item.kind === "supervise") return fail("SUPERVISION_NOT_VERIFIED", 422, "supervise 只读监督，不参与生产/验收计数，不能走 verified。", { itemId: item.id });
  if (item.state !== "delivered") return fail("ITEM_NOT_DELIVERED", 409, `item ${item.id} 当前 ${item.state}，只有 delivered 可复核。`, { itemId: item.id, state: item.state });
  if (typeof verifierSessionId !== "string" || !verifierSessionId.trim()) return fail("VERIFIER_REQUIRED", 422, "复核通过必须有独立 verifierSessionId。", { field: "verifierSessionId" });
  const verifier = verifierSessionId.trim();
  const producer = item.verification?.producerSessionId || item.result?.sessionId || null;
  if (producer && producer === verifier) return fail("VERIFIER_NOT_INDEPENDENT", 403, "生产者不能复核自己的交付；需要独立的复核会话。", { itemId: item.id, producerSessionId: producer, verifierSessionId: verifier });
  if (!producer) return fail("VERIFIER_INDEPENDENCE_UNKNOWN", 409, "交付未记录生产者会话，无法证明独立复核；拒绝 verified。", { itemId: item.id });
  const cleanEvidence = normalizeEvidence(evidence);
  if (!cleanEvidence.ok) return fail("QUEUE_EVIDENCE_INVALID", 422, cleanEvidence.error, { itemId: item.id, field: "evidence" });
  if (cleanEvidence.value.length === 0) return fail("VERIFICATION_EVIDENCE_REQUIRED", 422, "复核通过必须附至少一条可回读 evidence。", { itemId: item.id, field: "evidence" });
  if (summary !== null && summary !== undefined && typeof summary !== "string") return fail("VERIFICATION_SUMMARY_INVALID", 422, "复核 summary 必须是字符串。", { itemId: item.id });
  const note = typeof summary === "string" ? summary.trim() : "";
  if (note.length > 8000) return fail("VERIFICATION_SUMMARY_INVALID", 422, "复核 summary 过长（≤8000 字）。", { itemId: item.id });
  const verifiedAt = now;
  item.state = "verified";
  item.verifiedAt = verifiedAt;
  item.verifiedBy = verifier;
  item.verification = {
    ...(item.verification || { required: true }), state: "verified", verifierSessionId: verifier,
    evidence: cloneJson(cleanEvidence.value), summary: note || null, independentFrom: producer, verifiedAt,
  };
  item.updatedAt = verifiedAt;
  const targetId = item.nodeId || item.id;
  const node = (campaign.nodes || []).find((entry) => entry && entry.id === targetId);
  if (node) { node.status = "verified"; node.error = null; }
  const unit = (campaign.units || []).find((entry) => entry && entry.id === targetId);
  if (unit) unit.status = "verified";
  queue.updatedAt = verifiedAt;
  bumpQueueRevision(queue);
  return {
    ok: true, taskId: campaign.id, itemId: item.id, state: "verified", verified: true,
    verifierSessionId: verifier, producerSessionId: producer, verifiedAt,
    evidence: cleanEvidence.value, summary: note || null, revision: queue.revision || 0,
    nextAction: {
      owner: "agent", verb: "next",
      text: "独立复核通过，工作项已 verified 并收口，允许 verified 的下游已解锁；可继续领取下一项，无需等待真人 accepted。",
      entry: { tool: "cluster_task", args: { action: "next", taskId: campaign.id } },
    },
  };
}

/** 只读投影：工作卡/计数/队列状态（server 与 tools 共用同一数据源）。 */
export function summarizeWorkQueue(campaign) {
  if (!isWorkQueueCampaign(campaign)) return null;
  const queue = campaign.workQueue;
  const counts = poolCounts(queue);
  const nowMs = Date.now();
  const items = [];
  const active = [];
  for (const id of queue.order || []) {
    const item = queue.items?.[id];
    if (!item) continue;
    const claim = item.currentClaimId ? queue.claims?.[item.currentClaimId] : null;
    const current = claim || (item.deliveredClaimId ? queue.claims?.[item.deliveredClaimId] : null)
      || (item.blockedClaimId ? queue.claims?.[item.blockedClaimId] : null) || null;
    const activeLease = item.state === "running" && current?.state === "active";
    const leaseUntil = activeLease ? current.leaseUntil : null;
    const expired = activeLease && leaseUntil && Date.parse(leaseUntil) <= nowMs;
    if (activeLease) active.push({ itemId: item.id, claimId: current.id, owner: current.owner, leaseUntil });
    items.push({
      taskId: campaign.id, itemId: item.id, ...(item.nodeId ? { nodeId: item.nodeId } : {}), claimId: item.currentClaimId || null, state: expired ? "open" : item.state,
      claimState: current?.state || null, expired: Boolean(expired), attempt: item.attempt || 0,
      goal: item.goal, doneWhen: item.doneWhen, title: item.title || "", inputHash: item.inputHash,
      kind: item.kind || "map",
      dependsOn: Array.isArray(item.dependsOn) ? [...item.dependsOn] : [],
      plannedOwner: item.owner || "any",
      ...(item.boundary?.deadlineAt ? { deadlineAt: item.boundary.deadlineAt } : {}),
      ...(item.kind === "supervise" ? { readOnly: true, production: false, supervision: true } : {}),
      ...(item.verification ? { verification: cloneJson(item.verification) } : {}),
      ...(item.acceptance ? { acceptance: cloneJson(item.acceptance) } : {}),
      writeScope: Array.isArray(item.writeScope) ? [...item.writeScope]
        : (Array.isArray(queue.boundary?.writeScope) ? [...queue.boundary.writeScope] : []),
      ...(Array.isArray(item.plannedWriteScope) ? { plannedWriteScope: [...item.plannedWriteScope] } : {}),
      owner: activeLease ? current.owner : (item.result?.ownerKey ? (current?.owner || null) : null),
      leaseUntil, outputDir: current?.outputDir || null,
      evidence: item.result?.evidence || [], changedFiles: item.result?.changedFiles || [],
      summary: item.result?.summary || null, deliveredAt: item.deliveredAt || null,
      ...(item.verifiedAt ? { verifiedAt: item.verifiedAt } : {}),
      ...(item.verifiedBy ? { verifiedBy: item.verifiedBy } : {}),
      blockedAt: item.blockedAt || null, releasedClaimId: item.releasedClaimId || null,
      ...(item.stoppedAt ? { stoppedAt: item.stoppedAt } : {}),
      ...(item.stopReason ? { stopReason: item.stopReason } : {}),
    });
  }
  let state = "open";
  if (counts.total === 0) state = "empty";
  else if (counts.open > 0 && counts.running === 0 && counts.delivered === 0 && counts.blocked === 0) state = "open";
  else if (counts.open > 0) state = "open";
  else if (counts.running > 0) state = "running";
  else if (counts.blocked > 0 && counts.delivered === 0) state = "blocked";
  else if (counts.delivered > 0) state = "delivered";
  else if (counts.verified > 0) state = "verified";
  else if (counts.accepted > 0) state = "accepted";
  else if (counts.stopped > 0) state = "stopped";
  const oldestLeaseUntil = active.map((item) => item.leaseUntil).filter(Boolean).sort()[0] || null;
  return {
    version: queue.version, revision: queue.revision || 0, state, counts, items, activeClaims: active, activeClaimCount: active.length,
    oldestLeaseUntil, boundary: cloneJson(queue.boundary || {}), doneWhen: queue.doneWhen || "",
    updatedAt: queue.updatedAt || null, deliveredIsAccepted: false, deliveredIsVerified: false,
    ...(queue.planId ? {
      planId: queue.planId,
      productionCounts: (() => {
        const production = { total: 0, open: 0, running: 0, delivered: 0, verified: 0, accepted: 0, blocked: 0, stopped: 0 };
        let supervision = 0;
        for (const id of queue.order || []) {
          const item = queue.items?.[id];
          if (!item) continue;
          if (item.kind === "supervise") { supervision += 1; continue; }
          production.total += 1;
          if (item.state in production) production[item.state] += 1;
        }
        return { ...production, supervision };
      })(),
    } : {}),
  };
}

export function queueCounts(campaign) {
  const summary = summarizeWorkQueue(campaign);
  return summary ? summary.counts : null;
}

/* ------------------------------------------------------------------------- *
 * 真实文件边界审计（S2 P1）：
 * - 队列 item 只写自己的 .cluster-work/<campaign>/<item>/<claim>/ 隔离区；
 * - next 在 claim 前对工作区、item 根和 outputDir 做 lstat 清单快照，落盘到 .audit；
 * - complete(delivered) 用当前清单对账：未申报的改动、申报不存在的改动、写域外改动、
 *   符号链接一律拒绝；不再只相信调用者自报的 changedFiles。
 * 这是真实文件变化审计，不是 OS 级强制沙箱；未审计的并发进程写仍由单写者锁与后续复核兜底。
 * ------------------------------------------------------------------------- */

export function queueAuditDir(campaign) {
  const root = typeof campaign?.workspace?.path === "string" ? campaign.workspace.path.trim() : "";
  const campaignId = String(campaign?.id || "");
  if (!root || !validIdPart(campaignId)) return null;
  return resolvePath(root, ".cluster-work", campaignId, ".audit");
}

function queueItemRoot(campaign, itemId) {
  const root = typeof campaign?.workspace?.path === "string" ? campaign.workspace.path.trim() : "";
  const campaignId = String(campaign?.id || "");
  if (!root || !validIdPart(campaignId) || !validIdPart(itemId)) return null;
  return resolvePath(root, ".cluster-work", campaignId, itemId);
}

function snapshotSignature(st, abs) {
  if (st.isSymbolicLink()) {
    try { return `l:${readlinkSync(abs)}`; } catch { return "l:unreadable"; }
  }
  if (st.isFile()) {
    return `f:${st.size}:${st.mtimeMs}:${st.ctimeMs}:${st.ino}:${st.mode}`;
  }
  return null;
}

function snapshotTree(root, { skipTop = [] } = {}) {
  if (!root) return fail("QUEUE_AUDIT_UNAVAILABLE", 409, "工作区路径未知，不能审计真实写域。");
  let rootStat;
  try { rootStat = lstatSync(root); } catch (error) {
    return fail("QUEUE_AUDIT_UNAVAILABLE", 409, `无法读取审计根 ${root}：${String(error?.message || error).slice(0, 160)}`);
  }
  if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) {
    return fail("QUEUE_AUDIT_UNAVAILABLE", 409, "审计根必须是真实目录（不接受 symlink）。");
  }
  const skip = new Set(skipTop);
  const entries = {};
  let files = 0;
  let overflow = false;
  const walk = (absDir, relBase, depth) => {
    if (overflow) return;
    if (depth > WORK_QUEUE_AUDIT_MAX_DEPTH) {
      overflow = true;
      return;
    }
    let names;
    try { names = readdirSync(absDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name)); }
    catch { overflow = true; return; }
    for (const dirent of names) {
      if (overflow) return;
      const name = dirent.name;
      const rel = relBase ? `${relBase}/${name}` : name;
      if (!relBase && skip.has(name)) continue;
      const abs = join(absDir, name);
      let st;
      try { st = lstatSync(abs); } catch { overflow = true; return; }
      if (st.isDirectory() && !st.isSymbolicLink()) {
        walk(abs, rel, depth + 1);
        continue;
      }
      files += 1;
      if (files > WORK_QUEUE_AUDIT_MAX_FILES) { overflow = true; return; }
      const signature = snapshotSignature(st, abs);
      if (signature) entries[rel] = signature;
    }
  };
  walk(root, "", 0);
  if (overflow) return fail("QUEUE_AUDIT_UNAVAILABLE", 409, `工作区超过真实写域审计上限（${WORK_QUEUE_AUDIT_MAX_FILES} 文件或目录不可读），拒绝无审计地交付。`);
  return { ok: true, entries, files };
}

/**
 * 证明目标路径从 workspace 根往下没有 symlink 组件，且真实路径仍在 workspace 真实根内。
 * leaf 可以尚不存在（next 新建 outputDir 前调用）。
 */
export function assertQueuePathSafe(campaign, target) {
  const root = typeof campaign?.workspace?.path === "string" && campaign.workspace.path.trim()
    ? resolvePath(campaign.workspace.path.trim()) : null;
  if (!root || typeof target !== "string") return fail("QUEUE_PATH_UNSAFE", 422, "缺少 workspace 或目标路径。");
  const abs = resolvePath(target);
  let realRoot;
  try { realRoot = realpathSync(root); } catch (error) {
    return fail("QUEUE_AUDIT_UNAVAILABLE", 409, `workspace 不存在或不可读：${String(error?.message || error).slice(0, 160)}`);
  }
  const rel = relative(root, abs);
  if (!rel || rel.startsWith("..") || isAbsolute(rel)) return fail("QUEUE_PATH_UNSAFE", 422, "目标路径不在 workspace 内。");
  const parts = rel.split(sep).filter(Boolean);
  let cursor = root;
  for (let i = 0; i < parts.length; i += 1) {
    cursor = join(cursor, parts[i]);
    if (!existsSync(cursor)) break;
    let st;
    try { st = lstatSync(cursor); } catch { return fail("QUEUE_PATH_UNSAFE", 422, "目标路径不可读。"); }
    if (st.isSymbolicLink()) return fail("QUEUE_PATH_UNSAFE", 422, "目标路径包含符号链接，拒绝越界写。", { path: relative(root, cursor) });
    if (i < parts.length - 1 && !st.isDirectory()) return fail("QUEUE_PATH_UNSAFE", 422, "目标路径的祖先不是目录。", { path: relative(root, cursor) });
  }
  try {
    const probe = existsSync(abs) ? abs : (() => {
      let p = abs;
      while (!existsSync(p) && p !== dirname(p)) p = dirname(p);
      return p;
    })();
    const realProbe = realpathSync(probe);
    if (realProbe !== realRoot && !realProbe.startsWith(`${realRoot}${sep}`)) {
      return fail("QUEUE_PATH_UNSAFE", 422, "真实路径逃出 workspace。", { path: abs });
    }
  } catch {
    return fail("QUEUE_PATH_UNSAFE", 422, "目标路径真实化失败。", { path: abs });
  }
  return { ok: true, path: abs, root: realRoot };
}

/** next：claim 前抓三份清单并落盘；outputDir 尚空（若存在旧内容则纳入基线，不可能因此洗白）。 */
export function writeQueueAuditBaseline(campaign, claimId) {
  const itemId = campaign?.workQueue?.claims?.[claimId]?.itemId;
  const outputDir = campaign?.workQueue?.claims?.[claimId]?.outputDir;
  const itemRoot = queueItemRoot(campaign, itemId);
  if (!itemId || !itemRoot || !outputDir) return fail("QUEUE_AUDIT_UNAVAILABLE", 409, "claim 缺少可审计的 item/outputDir。");
  const ws = snapshotTree(resolvePath(campaign.workspace.path), { skipTop: [".cluster-work"] });
  if (!ws.ok) return ws;
  const itemSnap = snapshotTree(itemRoot, { skipTop: [claimId] });
  if (!itemSnap.ok) return itemSnap;
  const outSnap = snapshotTree(outputDir);
  if (!outSnap.ok) return outSnap;
  const dir = queueAuditDir(campaign);
  try {
    mkdirSync(dir, { recursive: true });
    const file = join(dir, `${claimId}.json`);
    writeFileSync(file, JSON.stringify({
      version: 1, campaignId: campaign.id, claimId, itemId, createdAt: new Date().toISOString(),
      workspace: ws.entries, item: itemSnap.entries, output: outSnap.entries,
    }));
    return { ok: true, file };
  } catch (error) {
    return fail("QUEUE_AUDIT_UNAVAILABLE", 503, `写域审计基线落盘失败：${String(error?.message || error).slice(0, 160)}`);
  }
}

export function readQueueAuditBaseline(campaign, claimId) {
  const dir = queueAuditDir(campaign);
  if (!dir) return fail("QUEUE_AUDIT_UNAVAILABLE", 409, "无法定位写域审计基线。");
  try {
    const parsed = JSON.parse(readFileSync(join(dir, `${claimId}.json`), "utf8"));
    if (!parsed || parsed.claimId !== claimId || typeof parsed.workspace !== "object" || typeof parsed.output !== "object") {
      return fail("QUEUE_AUDIT_UNAVAILABLE", 409, "写域审计基线损坏，拒绝交付。");
    }
    return { ok: true, baseline: parsed };
  } catch {
    return fail("QUEUE_AUDIT_UNAVAILABLE", 409, "找不到 claim 的写域审计基线（可能已过期清理），拒绝仅凭自报 changedFiles 交付。");
  }
}

function snapshotDiff(base, current) {
  const out = [];
  for (const [rel, sig] of Object.entries(current || {})) {
    if (base?.[rel] !== sig) out.push({ path: rel, kind: base?.[rel] === undefined ? "created" : "changed", signature: sig });
  }
  for (const rel of Object.keys(base || {})) {
    if (!Object.prototype.hasOwnProperty.call(current || {}, rel)) out.push({ path: rel, kind: "deleted" });
  }
  return out;
}

function normalizeDeclaredQueuePath(raw, wsRoot, outputDir, actualAliases) {
  const text = String(raw || "").trim().replace(/\\/g, "/");
  const stripped = text.startsWith("./") ? text.slice(2) : text;
  if (isAbsolute(text)) {
    const abs = resolvePath(text);
    const relOut = relative(outputDir, abs).replace(/\\/g, "/");
    const relWs = relative(wsRoot, abs).replace(/\\/g, "/");
    return actualAliases.get(relOut) || actualAliases.get(relWs) || null;
  }
  if (stripped.split("/").includes("..")) return null;
  return actualAliases.get(stripped) || null;
}

/**
 * complete(delivered) 前的真实对账。只有实际文件变化与申报完全一致、且全在 claim 隔离区时才通过。
 * 返回的 changedFiles 是工作区相对路径（由文件系统对账得出），调用方应写回归一化结果。
 */
export function auditQueueDelivery(campaign, claim, declaredFiles = []) {
  if (!isWorkQueueCampaign(campaign) || !claim) return fail("QUEUE_AUDIT_UNAVAILABLE", 409, "缺少 campaign/claim，不能审计。");
  const item = campaign.workQueue.items?.[claim.itemId];
  if (!item) return fail("QUEUE_AUDIT_UNAVAILABLE", 409, "claim 指向的 item 不存在，不能审计。");
  const loaded = readQueueAuditBaseline(campaign, claim.id);
  if (!loaded.ok) return loaded;
  const baseline = loaded.baseline;
  const wsRoot = resolvePath(campaign.workspace.path);
  const outputDir = resolvePath(claim.outputDir);
  const itemRoot = queueItemRoot(campaign, claim.itemId);
  const guardOut = assertQueuePathSafe(campaign, outputDir);
  if (!guardOut.ok) return guardOut;
  const guardItem = assertQueuePathSafe(campaign, itemRoot);
  if (!guardItem.ok) return guardItem;
  const wsNow = snapshotTree(wsRoot, { skipTop: [".cluster-work"] });
  if (!wsNow.ok) return wsNow;
  const itemNow = snapshotTree(itemRoot, { skipTop: [claim.id] });
  if (!itemNow.ok) return itemNow;
  const outNow = snapshotTree(outputDir);
  if (!outNow.ok) return outNow;
  const outsideWs = snapshotDiff(baseline.workspace, wsNow.entries);
  const outsideItem = snapshotDiff(baseline.item, itemNow.entries);
  const outputChanges = snapshotDiff(baseline.output, outNow.entries);
  const violations = [
    ...outsideWs.map((entry) => ({ ...entry, reason: "outside_item_scope", relative: entry.path })),
    ...outsideItem.map((entry) => ({ ...entry, reason: "outside_claim_output", relative: entry.path })),
  ];
  const symlinks = outputChanges.filter((entry) => String(entry.signature || "").startsWith("l:"));
  if (symlinks.length) {
    return fail("QUEUE_SYMLINK_FORBIDDEN", 422, "claim 的输出区出现符号链接变更，拒绝交付（防 symlink 越界）。", {
      violations: symlinks.map((entry) => ({ ...entry, reason: "symlink_changed" })),
    });
  }
  if (violations.length) {
    return fail("WRITE_SCOPE_VIOLATION", 422, "检测到 claim 写域外的真实文件变化，拒绝交付。", { violations });
  }
  const prefix = relative(wsRoot, outputDir).replace(/\\/g, "/");
  const actual = [];
  const actualAliases = new Map();
  for (const entry of outputChanges) {
    const relWs = prefix ? `${prefix}/${entry.path}` : entry.path;
    actual.push(relWs);
    actualAliases.set(relWs, relWs);
    actualAliases.set(entry.path, relWs);
    const relItem = relative(itemRoot, join(outputDir, entry.path)).replace(/\\/g, "/");
    actualAliases.set(relItem, relWs);
  }
  actual.sort();
  const declared = Array.isArray(declaredFiles) ? declaredFiles : [];
  const declaredNorm = new Set();
  const unexpected = [];
  for (const raw of declared) {
    const hit = normalizeDeclaredQueuePath(raw, wsRoot, outputDir, actualAliases);
    if (!hit) unexpected.push(String(raw));
    else declaredNorm.add(hit);
  }
  const missing = actual.filter((rel) => !declaredNorm.has(rel));
  if (unexpected.length || missing.length) {
    return fail("QUEUE_CHANGED_FILES_MISMATCH", 422, "changedFiles 与文件系统实际变化不一致：必须申报 claim 输出区的全部真实改动，且不得虚报。", {
      actual, declared: declared.map(String), unexpected, missing,
    });
  }
  const checked = checkChangedFiles(campaign, actual, { writeScope: item.writeScope });
  if (!checked.ok) {
    return fail("WRITE_SCOPE_VIOLATION", 422, "文件系统对账出的改动越出 item 隔离写域。", { violations: checked.violations });
  }
  return { ok: true, changedFiles: actual, actual, declared: declared.map(String) };
}

export default {
  normalizeWorkBoundary, boundaryLimits, effectiveWorkerSlots, applyWorkQueue, workQueueNext, workQueueComplete,
  summarizeWorkQueue, isWorkQueueCampaign, checkChangedFiles, queueOutputDir, queueItemHash,
  deriveQueueConfig, queueItemWriteScope, queueItemWriteScopeRel, assertQueuePathSafe, writeQueueAuditBaseline,
  readQueueAuditBaseline, auditQueueDelivery, queueAuditDir,
};
