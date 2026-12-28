/**
 * planner-core.js — planner 共享的确定性纯 helper 与常量（从 planner.js 下沉）。
 *
 * 供 planner.js 与其 build 阶段模块复用，不反向 import planner.js。
 * 行为与原 planner.js 内定义逐字一致。
 */
import {
  AUTONOMY_MODES, CAPABILITIES, PERMISSIONS, RISKS, STAGES,
  defaultPermission, normalizeModelNeed, normalizePermission, normalizePolicy,
} from "./contracts.js";
import { sha256 } from "./ledger.js";

export const DEFAULT_POLICY = {
  maxParallel: 2,
  canary: true,
  retryLimit: 1,
  modelPolicy: "balanced",
  nodeMode: "session",
  timeoutMs: 20 * 60 * 1000,
  attention: "dashboard",
  verifierIndependentFamily: true,
  allowCreateWorkspace: false,
  // 自主推进（用户 2026-12-13 口径）：任务确定后集群自决策推进，人类可一两天不回应。
  autonomy: "auto",
  questionTimeoutMs: 48 * 60 * 60 * 1000,
  noProgressMs: 10 * 60 * 1000,
  reportIntervalMs: 10 * 60 * 1000,
  queueTimeoutMs: 10 * 60 * 1000,
  stallLimit: 2,
};

/** W71：新计划（带 plan.defaultsVersion）的默认容量：四项对称 4；旧请求/旧快照仍用 legacy 默认。 */
export const NEW_DEFAULT_CAPACITY = Object.freeze({ execute: 4, integrate: 4, verify: 4, tool: 4 });
/** 旧默认（无 defaultsVersion 标记的旧请求重放）：execute 4 / integrate 2 / verify 2 / tool 4，maxParallel 2。 */
export const LEGACY_DEFAULT_CAPACITY = Object.freeze({ execute: 4, integrate: 2, verify: 2, tool: 4 });
/** 兼容别名：契约默认容量指向新默认；legacy 路径显式用 LEGACY_DEFAULT_CAPACITY。 */
export const DEFAULT_CAPACITY = NEW_DEFAULT_CAPACITY;
export const NEW_DEFAULT_MAX_PARALLEL = 4;

/**
 * 一个 campaign 的计划层单元上限：1000（tests/scale.test.js 的 1000 单元压测计划
 * 必须继续合法）。150 是面板 DAG 单页节点上限（P1-9），属于展示层，不在这里收紧。
 */
export const MAX_PLAN_UNITS = 1000;
export const UNIT_LIMITS = Object.freeze({ min: 1, max: MAX_PLAN_UNITS });

export function isPlainObject(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

export function isNonEmptyString(value) {
  return typeof value === "string" && value.trim().length > 0;
}

export function newCampaignId() {
  const stamp = new Date().toISOString().replace(/[-:TZ.]/g, "").slice(0, 14);
  return `c${stamp}-${sha256(String(Math.random())).slice(0, 6)}`;
}

export function errorText(error) {
  if (error && Array.isArray(error.details) && error.details.length) {
    return error.details.map((item) => `${item.field} ${item.reason}`).join("；");
  }
  return String(error?.message || error);
}

/** policy 严格归一化：未知字段/错类型/越界一律记错（fail-closed），不静默回退。 */
export function normalizePlanPolicy(input, errors, defaults = null) {
  const raw = {};
  if (input !== undefined && input !== null && !isPlainObject(input)) {
    errors.push("policy 必须是普通对象");
  } else if (isPlainObject(input)) {
    for (const [key, value] of Object.entries(input)) {
      if (value !== undefined) raw[key] = value;
    }
  }
  // 兼容旧默认：没有显式超时字段时沿用默认 20 分钟节点超时。
  if (raw.timeoutMs === undefined && raw.nodeTimeoutMs === undefined) raw.timeoutMs = DEFAULT_POLICY.timeoutMs;
  // W71：新计划 raw 默认 maxParallel=4；未注入时 normalizePolicy 回落到 legacy 默认 2。
  if (raw.maxParallel === undefined && defaults && defaults.maxParallel !== undefined) raw.maxParallel = defaults.maxParallel;
  try {
    return { ...normalizePolicy(raw) };
  } catch (error) {
    errors.push(errorText(error));
    return { ...DEFAULT_POLICY };
  }
}

/** capacity 归一化：未知字段/非负整数校验；effectiveK 由门禁判。 */
export function normalizePlanCapacity(input, errors, defaults = NEW_DEFAULT_CAPACITY) {
  const out = { ...defaults };
  if (input === undefined || input === null) return out;
  if (!isPlainObject(input)) {
    errors.push("capacity 必须是普通对象");
    return out;
  }
  for (const [key, value] of Object.entries(input)) {
    if (!Object.prototype.hasOwnProperty.call(DEFAULT_CAPACITY, key)) {
      errors.push(`capacity.${key} 不是有效容量字段（只允许 execute/integrate/verify/tool）`);
      continue;
    }
    if (!Number.isInteger(value) || value < 0) {
      errors.push(`capacity.${key} 必须是非负整数`);
      continue;
    }
    out[key] = value;
  }
  return out;
}

export function normalizeWriteScope(value, id, errors) {
  if (value === undefined || value === null) return { writeScope: null, writeScopePaths: [] };
  if (typeof value === "string") {
    const text = value.trim();
    return text ? { writeScope: text, writeScopePaths: [text] } : { writeScope: null, writeScopePaths: [] };
  }
  if (!Array.isArray(value)) {
    errors.push(`${id}: writeScope 必须是字符串、字符串数组或 null`);
    return { writeScope: null, writeScopePaths: [] };
  }
  const paths = [];
  for (const item of value) {
    if (typeof item !== "string") {
      errors.push(`${id}: writeScope 数组只能包含字符串`);
      continue;
    }
    const text = item.trim();
    if (!text) {
      errors.push(`${id}: writeScope 不能包含空字符串`);
      continue;
    }
    if (!paths.includes(text)) paths.push(text);
  }
  if (!paths.length) return { writeScope: null, writeScopePaths: [] };
  return { writeScope: paths, writeScopePaths: paths };
}

export function normalizeUnitCapabilities(value, id, errors) {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) {
    errors.push(`${id}: capabilities 必须是数组`);
    return [];
  }
  const out = [];
  for (const item of value) {
    const text = typeof item === "string" ? item.trim() : "";
    if (!text || !CAPABILITIES.includes(text)) {
      errors.push(`${id}: 未知能力 ${JSON.stringify(item)}（只允许 ${CAPABILITIES.join("/")}）`);
      continue;
    }
    if (!out.includes(text)) out.push(text);
  }
  return out;
}

export function normalizeUnitRisk(value, id, errors) {
  if (value === undefined || value === null) return null;
  const risk = String(value).trim();
  if (!RISKS.includes(risk)) {
    errors.push(`${id}: 未知风险 ${JSON.stringify(value)}（只允许 ${RISKS.join("/")}）`);
    return null;
  }
  return risk;
}

export function normalizeUnitReversible(value, id, errors) {
  if (value === undefined || value === null) return null;
  if (typeof value !== "boolean") {
    errors.push(`${id}: reversible 必须是布尔值或 null`);
    return null;
  }
  return value;
}

export function normalizeUnitPermission(value, id, errors) {
  if (value === undefined || value === null || value === "") return null;
  const permission = normalizePermission(value);
  if (!permission) {
    errors.push(`${id}: 未知权限 ${JSON.stringify(value)}（只允许 ${PERMISSIONS.join("/")}）`);
    return null;
  }
  return permission;
}

/** dependsOn 只接受已存在单元 id（u1..uN）或 0 起下标；越界/自依赖/重复边一律报错。 */
export function resolveUnitDependsOn(value, { id, index, total, errors }) {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) {
    errors.push(`${id}: dependsOn 必须是数组`);
    return [];
  }
  const out = [];
  const seen = new Set();
  for (const dep of value) {
    let target = null;
    if (typeof dep === "number") {
      if (!Number.isInteger(dep) || dep < 0 || dep >= total) {
        errors.push(`${id}: dependsOn 下标 ${JSON.stringify(dep)} 越界（允许 0..${total - 1}）`);
        continue;
      }
      if (dep === index) {
        errors.push(`${id}: dependsOn 不能依赖自己`);
        continue;
      }
      target = `u${dep + 1}`;
    } else if (typeof dep === "string") {
      const match = /^u([1-9]\d*)$/.exec(dep.trim());
      if (!match || Number(match[1]) > total) {
        errors.push(`${id}: dependsOn 引用不存在的单元 ${JSON.stringify(dep)}`);
        continue;
      }
      if (Number(match[1]) === index + 1) {
        errors.push(`${id}: dependsOn 不能依赖自己`);
        continue;
      }
      target = `u${Number(match[1])}`;
    } else {
      errors.push(`${id}: dependsOn 只接受单元 id 或 0 起下标`);
      continue;
    }
    if (seen.has(target)) {
      errors.push(`${id}: dependsOn 重复依赖 ${target}`);
      continue;
    }
    seen.add(target);
    out.push(target);
  }
  return out;
}

export function findDagCycle(ids, dependencies) {
  const visiting = new Set();
  const done = new Set();
  const stack = [];
  const visit = (id) => {
    if (done.has(id)) return null;
    if (visiting.has(id)) {
      const start = stack.indexOf(id);
      return [...stack.slice(start), id];
    }
    visiting.add(id);
    stack.push(id);
    for (const dep of dependencies.get(id) || []) {
      const cycle = visit(dep);
      if (cycle) return cycle;
    }
    stack.pop();
    visiting.delete(id);
    done.add(id);
    return null;
  };
  for (const id of ids) {
    const cycle = visit(id);
    if (cycle) return cycle;
  }
  return null;
}

export function scopeSegments(path) {
  return String(path).replace(/^\.\//, "").replace(/\/+$/, "").split("/").filter(Boolean);
}

export function scopesOverlap(left, right) {
  const a = scopeSegments(left);
  const b = scopeSegments(right);
  if (!a.length || !b.length) return false;
  const min = Math.min(a.length, b.length);
  for (let i = 0; i < min; i += 1) if (a[i] !== b[i]) return false;
  return true;
}

export function reachableFrom(id, target, depsById) {
  const queue = [id];
  const seen = new Set([id]);
  while (queue.length) {
    const current = queue.shift();
    for (const dep of depsById.get(current) || []) {
      if (dep === target) return true;
      if (!seen.has(dep)) {
        seen.add(dep);
        queue.push(dep);
      }
    }
  }
  return false;
}

/** 并行单元写范围重叠 = 计划期错误；有依赖先后关系的重叠视为串行，允许。 */
export function checkWriteScopeOverlap(nodes, scopePaths, { sharedQueueRoot = false } = {}) {
  const errors = [];
  // 工作池（items/batch）共享的 boundary.writeScope 是授权根边界而非独占分区；每个 item 另有隔离 outputDir 与写域 guard，
  // 不把同一根目录复制给各 item 后判成并行写冲突。
  if (sharedQueueRoot) return errors;
  const depsById = new Map(nodes.map((node) => [node.id, node.deps || []]));
  for (let i = 0; i < nodes.length; i += 1) {
    for (let j = i + 1; j < nodes.length; j += 1) {
      const left = scopePaths[i] || [];
      const right = scopePaths[j] || [];
      if (!left.length || !right.length) continue;
      const overlap = left.some((a) => right.some((b) => scopesOverlap(a, b)));
      if (!overlap) continue;
      const a = nodes[i];
      const b = nodes[j];
      if (reachableFrom(a.id, b.id, depsById) || reachableFrom(b.id, a.id, depsById)) continue;
      errors.push(`writeScope 冲突：${a.id}（${left.join(",")}）与 ${b.id}（${right.join(",")}）并行且路径重叠（fail-closed：共享写必须串行）`);
    }
  }
  return errors;
}

/**
 * plan.integrate 归一化：对象 `{ title?, prompt }` 或字符串（等价 `{ prompt }`）。
 * 监工传的字符串集成要求以前会被 buildPlan 静默丢掉（节点只剩默认标题、taskText 为空）；
 * 这里统一成对象，两条路径都不丢内容。非法类型计划期报错，不猜。
 */
export function normalizeIntegrateSpec(value, errors = []) {
  if (value === undefined || value === null || value === "") return null;
  if (typeof value === "string") {
    const prompt = value.trim();
    return prompt ? { prompt } : null;
  }
  if (!isPlainObject(value)) {
    errors.push("plan.integrate 必须是字符串或 { title?, prompt } 对象");
    return null;
  }
  const title = value.title === undefined || value.title === null ? "" : String(value.title).trim();
  const prompt = value.prompt === undefined || value.prompt === null ? "" : String(value.prompt);
  if (!prompt.trim()) errors.push("plan.integrate.prompt 不能为空（集成节点需要明确的集成要求）");
  return { ...(title ? { title } : {}), prompt };
}

/** 显式给出的 autonomy（未给/null/空串返回 null；其余原样返回交校验，不静默回退）。 */
export function declaredAutonomy(request) {
  const value = request?.autonomy;
  if (value === undefined || value === null) return null;
  if (typeof value === "string" && value.trim() === "") return null;
  return value;
}

export function autonomyError(value) {
  return `unknown autonomy ${JSON.stringify(value)}（只允许 ${AUTONOMY_MODES.join("/")}；`
    + "未指定时按 policy.autonomy → auto）";
}

/**
 * campaign 有效风险 = max(taskSpec.risk, 所有 unit.risk)；任何 reversible===false 的
 * 单元视为 r3。单元自己声明的 r3/不可逆必须参与启动门控，不能只看 taskSpec.risk。
 * specRisk 为 null（缺省、由 planner 按写/只读判定）时只按 units 计算，不替它默认 r1。
 * @returns {{risk:string|null, unitTriggers:string[], unitReasons:string[]}}
 */
export function effectiveRiskOf(specRisk, units) {
  const rank = { r0: 0, r1: 1, r2: 2, r3: 3 };
  const rankOf = (value) => (RISKS.includes(value) ? rank[value] : -1);
  let risk = RISKS.includes(specRisk) ? specRisk : null;
  const unitTriggers = [];
  const unitReasons = [];
  for (const unit of Array.isArray(units) ? units : []) {
    const declared = RISKS.includes(unit?.risk) ? unit.risk : null;
    if (declared && rank[declared] > rankOf(risk)) {
      risk = declared;
      unitTriggers.push(unit.id);
      unitReasons.push(`${unit.id} 声明 risk=${declared}`);
    }
    if (unit?.reversible === false) {
      // 即使风险已被别的单元抬到 r3，也要把这个不可逆单元列进门禁错误里。
      if (rankOf(risk) < rank.r3) risk = "r3";
      unitTriggers.push(unit.id);
      unitReasons.push(`${unit.id} 声明 reversible=false`);
    }
  }
  return { risk, unitTriggers: [...new Set(unitTriggers)], unitReasons };
}

/** 缺 risk 的写任务统一 fail-closed 文案：服务端不做默认推断。 */
export const MISSING_RISK_ERROR =
  "缺少 risk：写任务必须显式声明风险等级 r0–r3（fail-closed，服务端不做默认推断）";

/**
 * 计划期判定「写任务」：显式写模式、S2+ 阶梯、非只读 permission，或任一单元声明 writeScope。
 * 四者全无 = 纯只读任务，缺 risk 时仍可按 r1 运行（记 riskSource="default-readonly"）。
 */
export function isWriteTaskRequest({ writeMode, stage, permission, units } = {}) {
  if (writeMode !== "readOnly") return true;
  if (stage === "S2" || stage === "S3" || stage === "S4") return true;
  if (permission && permission !== "readonly") return true;
  return (Array.isArray(units) ? units : []).some((unit) => {
    if (!unit || typeof unit !== "object") return false;
    const scope = unit.writeScope;
    if (typeof scope === "string") return scope.trim() !== "";
    if (Array.isArray(scope)) return scope.length > 0;
    if (isPlainObject(scope)) return true;
    return false;
  });
}

/**
 * 写模式收口（a4 P0-1）：单元声明 writeScope 或显式非只读 permission = 写任务，
 * 调用方必须显式给 writeMode；否则缺省 readOnly 会把写任务静默降级成只读。
 */
export function writeModeRequirement({ writeMode, permission, units } = {}) {
  const scopeDeclared = (Array.isArray(units) ? units : []).some((unit) => {
    const scope = unit?.writeScope;
    return (typeof scope === "string" && scope.trim() !== "")
      || (Array.isArray(scope) && scope.length > 0);
  });
  const writeIntent = scopeDeclared || (permission && permission !== "readonly");
  if (!writeIntent) return null;
  if (writeMode === undefined || writeMode === null || writeMode === "") {
    return "write_mode_required：检测到写任务（units[].writeScope 或 permission 非只读），必须显式指定 writeMode（readOnly/partitioned/shared），不得由服务端猜测";
  }
  return null;
}

/**
 * 应用 risk 缺省规则（#7，人类已拍板）：
 * - 写任务缺 risk → 计划期 blocked，错误写明必须显式声明；
 * - 纯只读任务缺 risk → 默认 r1 并记 riskSource="default-readonly"；
 * - 非法值（非 null/undefined）已由 normalizeTaskSpec 报 unknown risk，这里不覆盖。
 */
export function applyRiskDefault(spec, writeTask, errors = []) {
  if (spec.risk !== null && spec.risk !== undefined) return;
  if (writeTask) {
    errors.push(MISSING_RISK_ERROR);
    return;
  }
  spec.risk = "r1";
  spec.riskSource = "default-readonly";
}

/** 单元把有效风险抬到 r3 时的统一门禁错误（计划期 fail-closed，不留给执行期）。 */
export function unitRiskStageError(info, stage) {
  return `单元 ${info.unitTriggers.join("、")} 声明 r3/不可逆（${info.unitReasons.join("；")}），`
    + `有效风险按 r3 处理，需 S4 + 人类审批（当前 ${stage}）`;
}

export function scopePathsOf(value) {
  if (typeof value === "string") return value.trim() ? [value.trim()] : [];
  if (!Array.isArray(value)) return [];
  return value.filter((item) => typeof item === "string" && item.trim()).map((item) => item.trim());
}

export function check(name, ok, detail) {
  return { name, ok: !!ok, detail: detail ?? "" };
}

export function gate(id, checks) {
  return { id, ok: checks.every((c) => c.ok), checks };
}

/**
 * 节点任务的默认模型需求：强弱用 need.tier 表达（2=标准档），能力门槛只保留
 * Agent/单元显式给出的 unit.capabilities —— 插件不再按任务类型自动加 reasoning/coding
 * 要求（能力等级只来自人工标记与平台声明，不靠推断满足）。
 * 写任务要工具；验收/审计要自己跑命令核对证据，
 * 即使 campaign 是 readOnly 也必须要求工具（否则会选中 toolAllowed:false 的模型）。
 */
export function needsForKind(kind, spec, unit = {}, { autoSelect = true } = {}) {
  const declared = Array.isArray(unit.capabilities) ? unit.capabilities : [];
  const requirements = declared
    .filter((capability) => CAPABILITIES.includes(capability))
    .map((capability) => ({ capability, level: 2 }));
  const context = kind === "verify" || kind === "integrate" || kind === "cell" ? 64000 : 32000;
  const verifier = kind === "verify" || kind === "audit";
  return normalizeModelNeed({
    // tier 只属于「插件自己到 catalog 自动选型」的门槛；宿主已显式选好模型时
    // 沿用该选择与它的真实能力，不拿人工 tier 标注否掉当前会话正在用的模型。
    ...(autoSelect ? { tier: 2 } : {}),
    requirements,
    context,
    requiresTools: verifier ? true : spec.writeMode !== "readOnly",
    requiresIndependentFamily: false,
  }).need;
}

/**
 * 软约束归一化：人类/监工 agent 在运行中补充的约束（代码风格、口径、禁改范围…）。
 * 它们是「软线」：注入节点提示词与验收清单，不改变 TaskSpec 硬条件；去重保序。
 */
export function normalizeConstraints(input, defaults = {}) {
  const out = [];
  const seen = new Set();
  for (const item of Array.isArray(input) ? input : []) {
    const text = String(typeof item === "string" ? item : (item?.text || "")).trim();
    if (!text) continue;
    const key = text.replace(/\s+/g, " ").toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({
      text,
      source: String((typeof item === "object" && item?.source) || defaults.source || "human"),
      scope: String((typeof item === "object" && item?.scope) || defaults.scope || "campaign"),
      at: String((typeof item === "object" && item?.at) || new Date().toISOString()),
    });
  }
  return out;
}

/** catalog 兼容数组与 {models: []}：engine 传数组，路由/测试也可能传对象。 */
export function catalogModels(catalog) {
  if (Array.isArray(catalog)) return catalog;
  if (catalog && Array.isArray(catalog.models)) return catalog.models;
  return [];
}

/**
 * 0047 G9：Kimi 系模型（provider=kimi-coding 或 family=kimi/moonshot）不作为
 * 非负责人执行/复核自动选型候选；显式 plan.model/unit.model 与宿主当前模型不走此过滤。
 */
export function isKimiModel(model) {
  if (!model || typeof model !== "object") return false;
  const provider = typeof model.provider === "string" ? model.provider.trim().toLowerCase() : "";
  const modelId = typeof model.model === "string" ? model.model.trim().toLowerCase()
    : (typeof model.id === "string" ? model.id.trim().toLowerCase() : "");
  const family = typeof model.family === "string" ? model.family.trim().toLowerCase() : "";
  if (provider.includes("kimi") || modelId.includes("kimi")) return true;
  return family === "kimi" || family === "moonshot";
}

/** 可用模型族数：只算 available 的模型；family 去重，空/unknown 不计。 */
export function availableFamilyCount(models) {
  const families = new Set();
  for (const model of models) {
    if (!model || typeof model !== "object" || model.available === false) continue;
    const family = typeof model.family === "string" ? model.family.trim().toLowerCase() : "";
    if (!family || family === "unknown") continue;
    families.add(family);
  }
  return families.size;
}

export const PERMISSION_RANK = Object.freeze({ readonly: 0, workspace: 1, full: 2 });

/** campaign 级权限：显式值优先，缺省按 stage/writeMode 推断；非法值 fail-closed。 */
export function resolveCampaignPermission(request, stage, writeMode, errors) {
  const raw = request?.permission;
  let permission;
  if (raw === undefined || raw === null || raw === "") {
    permission = defaultPermission({ stage, writeMode });
  } else {
    permission = normalizePermission(raw);
    if (!permission) {
      errors.push(`permission 未知 ${JSON.stringify(raw)}（只允许 ${PERMISSIONS.join("/")}）`);
      permission = defaultPermission({ stage, writeMode });
    }
  }
  if (permission === "full" && stage !== "S3" && stage !== "S4") {
    errors.push(`permission full 仅允许 S3/S4（当前 ${stage}）`);
    permission = defaultPermission({ stage, writeMode });
  }
  return permission;
}

/** 节点权限：verify/audit 只读；integrate 用 campaign；unit 可降级但不得越权。 */
export function resolveNodePermission(kind, unit, campaignPermission, errors) {
  if (kind === "verify" || kind === "audit") return "readonly";
  if (kind === "integrate" || !unit) return campaignPermission;
  const requested = unit.permission || null;
  if (!requested) return campaignPermission;
  if (PERMISSION_RANK[requested] > PERMISSION_RANK[campaignPermission]) {
    errors.push(`${unit.id}: permission ${requested} 高于 campaign ${campaignPermission}（fail-closed）`);
    return campaignPermission;
  }
  return requested;
}
