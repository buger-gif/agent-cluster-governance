/**
 * contracts.js — 《Agent 集群治理最终方案》里可直接执行的那部分规则。
 *
 * 这里只有确定性判断：字段归一化、TaskSpecValid / ModelNeedValid /
 * ProfileValid 校验、拓扑选择、有效容量、验收单元与任务完成口径。
 * 任何「哪个模型更好」「怎么拆任务」的判断都不在这里，由 agent 产出、这里对照规则验。
 */

export const RISKS = ["r0", "r1", "r2", "r3"];
export const UNCERTAINTY = ["low", "high"];
export const COUPLING = ["independent", "producerConsumer", "reciprocal"];
export const WRITE_MODES = ["readOnly", "partitioned", "shared"];
export const ORACLES = ["machine", "semantic", "human"];
export const DURATIONS = ["oneShot", "campaign", "continuous"];
export const SHAPES = ["homogeneous", "heterogeneous"];
export const STAGES = ["S0", "S1", "S2", "S3", "S4"];

/**
 * 节点硬权限：一次设定，只决定宿主给执行会话多大文件/命令范围。
 * readonly=只读；workspace=可写受管工作区；full=不受限（仅 S3/S4 显式开启）。
 */
export const PERMISSIONS = ["readonly", "workspace", "full"];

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

/** 权限归一：未知值返回 null（调用方 fail-closed），不做大小写/别名猜测之外的推断。 */
export function normalizePermission(value) {
  if (typeof value !== "string") return null;
  const key = value.trim().toLowerCase();
  return Object.prototype.hasOwnProperty.call(PERMISSION_ALIASES, key) ? PERMISSION_ALIASES[key] : null;
}

/**
 * 默认权限：S0/S1 只读；显式 readOnly 任务只读；其余写任务给 workspace。
 * full 永不默认，必须显式声明且通过 S3/S4 校验。
 */
export function defaultPermission({ stage, writeMode } = {}) {
  if (stage === "S0" || stage === "S1" || writeMode === "readOnly") return "readonly";
  return "workspace";
}

/** 自主模式：auto=任务确定后自决策推进（默认）；guided=可逆问题自动推进、不可逆问题问人；strict=每个 r2/r3 都等人类。 */
export const AUTONOMY_MODES = ["auto", "guided", "strict"];

/**
 * 人类注意力优先级（0012 §4）。数值越小越优先；0 是人类委托人本人，8 是 goal 续跑。
 * 与 duty.js 的 DUTY_PRIORITY 同源，放在契约层是因为工具/面板/REST 都要按它排序。
 */
export const PRIORITIES = Object.freeze([
  "human", "approval", "p0", "recovery", "replan", "verify", "report", "cadence", "goal",
]);

export const PRIORITY_RANK = Object.freeze({
  human: 0,
  approval: 1,
  p0: 2,
  recovery: 3,
  replan: 4,
  verify: 5,
  report: 6,
  cadence: 7,
  goal: 8,
});

/** 未知优先级不猜：返回 -1，由调用方 fail-closed。 */
export function priorityRank(priority) {
  return Object.prototype.hasOwnProperty.call(PRIORITY_RANK, priority) ? PRIORITY_RANK[priority] : -1;
}

/** 归一优先级：缺失时用 report（唯一的“可丢”优先级）；非法值返回 null，由调用方拒绝。 */
export function normalizePriority(value, fallback = "report") {
  if (value === undefined || value === null || value === "") return fallback;
  return PRIORITIES.includes(value) ? value : null;
}

export function normalizeAutonomy(value, fallback = "auto") {
  return AUTONOMY_MODES.includes(value) ? value : fallback;
}

/** 人类项目负责人：人类只跟这个 DSH 原生会话交互（汇报、问询、回答都在会话里）。 */
export function normalizeSupervisor(raw) {
  if (!raw || typeof raw !== "object") return null;
  const sessionId = typeof raw.sessionId === "string" && raw.sessionId.trim() ? raw.sessionId.trim() : null;
  if (!sessionId) return null;
  return { sessionId, name: typeof raw.name === "string" ? raw.name : null };
}

/**
 * r2/r3 在给定自主模式下怎么处理：ask=问人但可逆问题默认推进；defer=延后等人类。
 * 0012 §7：r2（对外发布/生产写入/删档等不可逆动作）缺省也是 defer，项目负责人不得自签；
 * 只有 strict 的显式询问语义保留为 ask。r2/r3 不再有 self。
 */
export function riskDisposition(risk, autonomy = "auto") {
  if (risk !== "r2" && risk !== "r3") return "none";
  if (autonomy === "strict") return "ask";
  return "defer";
}
export const CAPABILITIES = [
  "reasoning", "coding", "research", "vision", "formal", "longContext", "toolUse",
];
/** 自动选型遇到「强度未标记」时的统一口径：面板、账本、工具回执共用这一句。 */
export const TIER_UNMARKED_REASON = "强度未标记（请在「集群治理」面板的「资源 → 模型强度」手动标记）";
export const TOPOLOGIES = [
  "deterministic", "single", "serialWorkflow", "mapReduce",
  "dynamicDAG", "smallCell", "eventDriven",
];

const RISK_RANK = { r0: 0, r1: 1, r2: 2, r3: 3 };

export function isInt(n) {
  return typeof n === "number" && Number.isInteger(n);
}

export function clampLevel(n, fallback = 0) {
  if (typeof n !== "number" || !Number.isFinite(n)) return fallback;
  return Math.max(0, Math.min(3, Math.round(n)));
}

function pick(value, allowed, fallback) {
  return allowed.includes(value) ? value : fallback;
}

/** 把用户/agent 给的 taskSpec 归一化；非法值不猜，进 errors。 */
export function normalizeTaskSpec(raw = {}) {
  const errors = [];
  const spec = {
    uncertainty: raw.uncertainty ?? "low",
    coupling: raw.coupling ?? "independent",
    writeMode: raw.writeMode ?? "readOnly",
    // 缺省 risk 不再默认 r1（fail-closed）：保留 null，由 planner 按「写任务/纯只读任务」
    // 判定——写任务缺 risk 计划期 blocked，纯只读任务仍按 r1 运行并记 riskSource。
    // 非法值（如 "r9"）仍走下面的 unknown risk 校验，不在这里被当成缺省。
    risk: raw.risk ?? null,
    oracle: raw.oracle ?? "machine",
    duration: raw.duration ?? "oneShot",
    shape: raw.shape ?? "homogeneous",
    units: raw.units ?? 1,
    independentUnits: raw.independentUnits ?? raw.units ?? 1,
    hardDeadline: raw.hardDeadline ?? null,
  };

  for (const [key, allowed] of [
    ["uncertainty", UNCERTAINTY], ["coupling", COUPLING], ["writeMode", WRITE_MODES],
    ["risk", RISKS], ["oracle", ORACLES], ["duration", DURATIONS], ["shape", SHAPES],
  ]) {
    // risk 缺省（null）由 planner 决定默认/拒绝，不在这里报 unknown risk。
    if (key === "risk" && spec[key] === null) continue;
    if (!allowed.includes(spec[key])) {
      errors.push(`unknown ${key}: ${JSON.stringify(spec[key])}`);
    }
  }
  if (!isInt(spec.units) || spec.units < 1) {
    errors.push("units must be a positive integer (真实分母不能是 0)");
  }
  if (!isInt(spec.independentUnits) || spec.independentUnits < 0) {
    errors.push("independentUnits must be a non-negative integer");
  } else if (isInt(spec.units) && spec.independentUnits > spec.units) {
    errors.push("independentUnits must not exceed units");
  }
  if (spec.hardDeadline != null) {
    const at = parseDeadline(spec.hardDeadline);
    if (at == null) errors.push("hardDeadline must be an ISO-8601 time or epoch ms");
    else if (at <= Date.now()) errors.push("hardDeadline is already in the past");
  }
  if (spec.writeMode === "shared" && spec.coupling === "independent") {
    // 共享写与独立并行矛盾：共享写的并发只能是 1，由 ProfileValid 再判一次。
    spec.concurrencyCap = 1;
  }
  return { ok: errors.length === 0, spec, errors };
}

export function parseDeadline(value) {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string") {
    const at = Date.parse(value);
    return Number.isFinite(at) ? at : null;
  }
  return null;
}

/** ModelNeed 归一化：强度门槛 + 能力需求数组 + 上下文 + 工具 + 数据/并行约束。 */
export function normalizeModelNeed(raw = {}) {
  const errors = [];
  const reqs = [];
  const listed = Array.isArray(raw.requirements) ? raw.requirements : [];
  for (const item of listed) {
    const capability = item && item.capability;
    if (!CAPABILITIES.includes(capability)) {
      errors.push(`unknown capability requirement: ${JSON.stringify(capability)}`);
      continue;
    }
    const level = clampLevel(item.level, 1);
    if (level < 1) errors.push(`capability ${capability} requires level >= 1`);
    reqs.push({ capability, level });
  }
  let tier = null;
  if (raw.tier != null) {
    if (isInt(raw.tier) && raw.tier >= 1 && raw.tier <= 3) tier = raw.tier;
    else errors.push(`model need tier must be 1-3, got ${JSON.stringify(raw.tier)}`);
  }
  const need = {
    tier,
    requirements: reqs,
    context: isInt(raw.context) && raw.context >= 0 ? raw.context : 0,
    requiresTools: raw.requiresTools !== false,
    requiresIndependentFamily: raw.requiresIndependentFamily === true,
    dataAllowed: raw.dataAllowed ?? "default",
    maxParallel: isInt(raw.maxParallel) && raw.maxParallel > 0 ? raw.maxParallel : null,
    costPerUnit: typeof raw.costPerUnit === "number" ? raw.costPerUnit : null,
    latencyTier: isInt(raw.latencyTier) ? raw.latencyTier : null,
  };
  return { ok: errors.length === 0, need, errors };
}

/** ModelEligible（方案 §6）：任一硬条件不满足都不可选。 */
export function modelEligible(model, need) {
  const reasons = [];
  if (!model || model.available === false) reasons.push("model unavailable");
  if (need.tier != null) {
    if (!model || model.tier == null) reasons.push(TIER_UNMARKED_REASON);
    else if (model.tier < need.tier) reasons.push(`强度 ${model.tier} < 要求 ${need.tier}`);
  }
  if (model && model.contextWindow != null && model.contextWindow < (need.context || 0)) {
    reasons.push(`context ${model.contextWindow} < need ${need.context}`);
  }
  if (need.requiresTools && model && model.toolAllowed === false) {
    reasons.push("model has no tool access");
  }
  if (need.dataAllowed && model && model.dataAllowed === false && need.dataAllowed !== "default") {
    reasons.push("data policy forbids this model");
  }
  if (need.maxParallel != null && model && model.maxParallel != null && model.maxParallel < need.maxParallel) {
    reasons.push(`maxParallel ${model.maxParallel} < need ${need.maxParallel}`);
  }
  for (const req of need.requirements || []) {
    const level = model && model.capabilities ? model.capabilities[req.capability] ?? 0 : 0;
    if (level < req.level) {
      reasons.push(`${req.capability} ${level} < required ${req.level}`);
    }
  }
  return { ok: reasons.length === 0, reasons };
}

/** effectiveK = min(execute, integrate, verify, tool)，必须为正整数。 */
export function effectiveK(capacity = {}) {
  const keys = ["execute", "integrate", "verify", "tool"];
  const values = keys.map((k) => (isInt(capacity[k]) && capacity[k] > 0 ? capacity[k] : 0));
  if (values.some((v) => v === 0)) return 0;
  return Math.min(...values);
}

/** 拓扑选择（方案 §5 的判定顺序，顺序本身就是规则）。 */
export function topologyFor(spec) {
  const s = spec || {};
  if (s.risk === "r3") return "serialWorkflow";
  if (s.duration === "continuous") {
    return s.risk === "r3" ? "serialWorkflow" : "eventDriven";
  }
  if (s.writeMode === "shared") return "smallCell";
  if (s.coupling === "reciprocal") return "smallCell";
  if (s.coupling === "producerConsumer") return "serialWorkflow";
  // 超长任务（≥8 个独立单元）优先走扇出拓扑：千级单元必须当成 MapReduce/DAG 调度，
  // 而不是“确定性流水线”（后者语义是同一确定性流程的小规模重复）。
  if ((s.independentUnits || 0) >= 8) {
    return s.shape === "homogeneous" ? "mapReduce" : "dynamicDAG";
  }
  if (s.oracle === "machine" && s.uncertainty === "low") return "deterministic";
  if (s.shape === "homogeneous" && (s.independentUnits || 0) > 1) return "mapReduce";
  if ((s.independentUnits || 0) > 1) return "dynamicDAG";
  return "single";
}

/**
 * 校验 Agent 显式给出的 topology（判断归 Agent，代码只做枚举与一致性校验）。
 * 只返回结论，不替换、不纠正：不合法就交给调用方 fail-closed。
 */
export function validateAgentTopology(topology, unitCount) {
  const errors = [];
  const value = typeof topology === "string" ? topology.trim() : "";
  if (!value) {
    return {
      ok: false,
      topology: null,
      errors: [`topology 非法：${JSON.stringify(topology ?? null)}（只允许 ${TOPOLOGIES.join("/")}）`],
    };
  }
  if (!TOPOLOGIES.includes(value)) {
    errors.push(`topology 非法：${JSON.stringify(value)}（只允许 ${TOPOLOGIES.join("/")}）`);
  }
  if (Number.isInteger(unitCount) && unitCount > 1 && value === "single") {
    errors.push(`topology 与单元不一致：${unitCount} 个单元不能是 single`);
  }
  return { ok: errors.length === 0, topology: value, errors };
}

/** 由 spec + 容量 + agent 计划生成 Profile，并给出 ProfileValid 结论。 */
export function buildProfile(spec, capacity, plan = {}) {
  const k = effectiveK(capacity);
  // 有显式 topology（Agent 表态）就以它为准；规则拓扑只在未表态时兜底。
  const explicitTopology = typeof plan.topology === "string" && plan.topology.trim() !== "";
  const topology = explicitTopology ? plan.topology.trim() : topologyFor(spec);
  const concurrency = Math.max(1, Math.min(
    k || 1,
    spec.independentUnits > 0 ? spec.independentUnits : 1,
    plan.maxParallel || Infinity,
  ));
  const profile = {
    topology,
    concurrency,
    singleHumanInterface: true,
    independentVerify: true,
    requiresPersistence: false,
    persistentState: false,
    writeProtection: true,
    humanValidation: false,
    approval: "automatic",
    verifierFamily: null,
    effectiveK: k,
  };
  const units = spec.independentUnits > 0 ? spec.independentUnits : 0;
  if (spec.duration === "continuous") {
    profile.concurrency = 1;
    profile.requiresPersistence = true;
    profile.persistentState = true;
  }
  if (spec.oracle === "human") {
    profile.humanValidation = true;
    profile.approval = "human";
  }
  if (spec.writeMode === "shared") {
    profile.concurrency = 1;
    profile.writeProtection = true;
    if (units > 1 && !plan.partitionedWrite) {
      profile.writeProtection = false;
      profile.error = "shared write with multiple units needs fencing + partitioned scope";
    }
  }
  if (spec.risk === "r2") profile.approval = plan.approval || "officer";
  if (spec.risk === "r3") {
    profile.approval = "human";
    profile.concurrency = 1;
    // r3 的拓扑门由 validateProfile 把守：Agent 显式选了别的合法拓扑 → 报错 blocked，而不是静默改写。
    if (!explicitTopology) profile.topology = "serialWorkflow";
  }
  if (["single", "smallCell", "serialWorkflow"].includes(profile.topology)) {
    profile.concurrency = 1;
  }
  if (spec.duration === "continuous" && spec.risk !== "r3") {
    if (!explicitTopology) profile.topology = "eventDriven";
    profile.concurrency = 1;
  }
  const errors = validateProfile(profile, spec, capacity);
  return { profile, errors, ok: errors.length === 0 };
}

/** ProfileValid（方案 §7 的逐条判定）。 */
export function validateProfile(profile, spec, capacity = {}) {
  const errors = [];
  const p = profile || {};
  const s = spec || {};
  const k = effectiveK(capacity);
  if (!(isInt(p.concurrency) && p.concurrency > 0)) errors.push("concurrency must be > 0");
  if (k > 0 && p.concurrency > k) errors.push(`concurrency ${p.concurrency} exceeds effectiveK ${k}`);
  if (p.concurrency > (s.independentUnits || 1)) {
    errors.push("concurrency exceeds independentUnits");
  }
  if (s.writeMode === "shared" && p.concurrency !== 1) {
    errors.push("shared write must run with concurrency 1");
  }
  if (s.writeMode === "shared" && !p.writeProtection) {
    errors.push("shared write needs owner + fencingToken + ActionKey protection");
  }
  if (s.coupling === "reciprocal" && p.concurrency !== 1) {
    errors.push("reciprocal coupling must run with concurrency 1");
  }
  if (s.risk === "r2" && p.approval === "automatic") {
    errors.push("r2 requires officer or human approval");
  }
  if (s.risk === "r3") {
    if (p.approval !== "human") errors.push("r3 requires human approval");
    if (p.concurrency !== 1) errors.push("r3 requires concurrency 1");
    if (p.topology !== "serialWorkflow") errors.push("r3 requires serialWorkflow");
  }
  if (s.oracle === "human" && !p.humanValidation) {
    errors.push("human oracle requires humanValidation");
  }
  if (s.duration === "continuous") {
    if (p.concurrency !== 1) errors.push("continuous work needs a single persistent consumer");
    if (!p.persistentState) errors.push("continuous work needs persistentState");
  }
  if (["single", "smallCell", "serialWorkflow"].includes(p.topology) && p.concurrency !== 1) {
    errors.push(`${p.topology} requires concurrency 1`);
  }
  if (!p.singleHumanInterface) errors.push("singleHumanInterface required");
  if (!p.independentVerify) errors.push("independent verification required");
  if (s.duration === "continuous" && p.topology !== "eventDriven" && s.risk !== "r3") {
    errors.push("continuous normal risk should use eventDriven");
  }
  if (p.error) errors.push(p.error);
  return errors;
}

/**
 * AssignmentValid（方案 §8）：验收会话必须独立，必要时模型族也必须独立。
 * 输入是节点与验收节点的模型/会话归属，不是「模型自己说自己独立」。
 */
export function assignmentValid({ producer, verifier, requiresIndependentFamily = false }) {
  const errors = [];
  if (!producer || !producer.sessionId) errors.push("producer session missing");
  if (!verifier || !verifier.sessionId) errors.push("verifier session missing");
  if (producer && verifier && producer.sessionId === verifier.sessionId) {
    errors.push("verifier must run in an independent session");
  }
  if (requiresIndependentFamily && producer && verifier) {
    if (!producer.family || !verifier.family) errors.push("model family unknown for independence check");
    else if (producer.family === verifier.family) {
      errors.push("verifier must use an independent model family");
    }
  }
  return { ok: errors.length === 0, errors };
}

/** AcceptedUnit（方案 §9）：五个条件同时成立才算通过。 */
export function acceptedUnit(unit) {
  if (!unit) return { ok: false, errors: ["unit missing"] };
  const errors = [];
  if (unit.status !== "accepted") errors.push("status is not accepted");
  if (!unit.producerEnded) errors.push("producer session has not ended");
  if (!unit.verified) errors.push("not verified by an independent verifier");
  if (!unit.validated) errors.push("verification result not validated");
  if (!unit.evidenceComplete) errors.push("evidence incomplete");
  return { ok: errors.length === 0, errors };
}

/** MissionComplete（方案 §9）：真实分母全部通过，或人类显式接受延期。 */
export function acceptedCell(campaign, cell) {
  if (!cell) return { ok: false, errors: ["cell missing"] };
  const errors = [];
  if (cell.status !== "completed") errors.push("cell is not completed");
  const childIds = Array.isArray(cell.deps) && cell.deps.length ? cell.deps : (cell.verifies || []);
  const units = campaign && Array.isArray(campaign.units) ? campaign.units : [];
  for (const childId of childIds) {
    const unit = units.find((u) => u.nodeId === childId || u.id === childId);
    if (!unit) {
      errors.push(`cell child ${childId} has no unit`);
      continue;
    }
    if (!acceptedUnit(unit).ok) errors.push(`cell child ${childId} not accepted`);
  }
  if (cell.result && cell.result.structured && cell.result.structured.groupAccepted === false) {
    errors.push("cell leader reported groupAccepted=false");
  }
  return { ok: errors.length === 0, errors };
}

/**
 * MissionComplete：全部分母被独立验收接受 + 全部 cell（SmallCell 小组）被接受；
 * deferred 仅人类可例外。verify:false / lead-self 自验（含旧快照无 verification.mode）
 * 只是「未验证」，绝不构成通过：即使快照被伪造成 accepted，也不得据此收口。
 */
export function missionComplete(campaign) {
  const units = (campaign && Array.isArray(campaign.units) ? campaign.units : []).filter((unit) => !(unit && (unit.supervision === true || unit.production === false)));
  if (units.length === 0) return { ok: false, reason: "requirements is empty" };
  const mode = campaign?.verification?.mode;
  const selfDeclared = mode === "lead-self"
    || (mode !== "independent" && (campaign?.plan?.verify === false || campaign?.verify === false));
  if (selfDeclared) {
    const missing = units
      .filter((unit) => !(unit.deferred && unit.deferredBy === "human"))
      .map((unit) => unit.id);
    return {
      ok: false,
      missing,
      reason: "verification_lead_self_unverified",
      verificationMode: "lead-self",
      independent: false,
    };
  }
  const missing = [];
  for (const unit of units) {
    if (unit.deferred && unit.deferredBy === "human") continue;
    if (acceptedUnit(unit).ok) continue;
    missing.push(unit.id);
  }
  const cells = (campaign && Array.isArray(campaign.nodes) ? campaign.nodes : []).filter((n) => n.kind === "cell");
  for (const cell of cells) {
    if (!acceptedCell(campaign, cell).ok) missing.push(cell.id);
  }
  return { ok: missing.length === 0, missing };
}

/** 验收证据是否齐全：结果摘要、会话、结束时间、模型标注都要有。 */
export function evidenceComplete(node) {
  if (!node) return false;
  const result = node.result || {};
  if (!node.sessionId) return false;
  if (!node.endedAt) return false;
  if (typeof result.summary !== "string" || result.summary.trim() === "") return false;
  if (!result.hash) return false;
  return true;
}

/** 采用阶梯门（方案 §10）：写操作按风险与阶段放行。 */
export function assessStageGate(stage, spec, policy = {}) {
  const s = STAGES.includes(stage) ? stage : "S1";
  const errors = [];
  if (spec.writeMode !== "readOnly") {
    if (s === "S0" || s === "S1") errors.push(`${s} 只允许只读任务，当前 writeMode=${spec.writeMode}`);
    if (spec.risk === "r2" && !["S3", "S4"].includes(s)) errors.push("r2 write requires S3+");
  }
  // r3 是不可逆动作，无论写模式都必须 S4 + 人类审批；只读不能绕过不可逆门。
  if (spec.risk === "r3" && s !== "S4") errors.push("r3 requires S4 and human approval");
  if (!policy.approvalForR3 && spec.risk === "r3") errors.push("r3 needs an explicit human approver");
  return { ok: errors.length === 0, stage: s, errors };
}

/** 风险比较辅助：是否高风险（r2/r3）。 */
export function isHighRisk(risk) {
  // 防御：risk 可能是 null（缺省待 planner 判定），不能再被当成字符串比较。
  return (RISK_RANK[risk] ?? 0) >= 2;
}

/** 审批 grant 是否覆盖本次动作（动作/范围/输入哈希/策略版本/风险/到期）。 */
export function grantCovers(grant, request, policyVersion) {
  if (!grant || !request) return false;
  if (grant.action !== request.action) return false;
  if (grant.scope !== request.scope) return false;
  if (grant.inputHash !== request.inputHash) return false;
  if ((grant.policyVersion || "") !== (policyVersion || "")) return false;
  if (grant.risk !== request.risk) return false;
  if (!(grant.expiresAt > Date.now())) return false;
  return true;
}

/* ==========================================================================
 * v3 PolicySchema（spec 0003 §7 P1-7）
 *
 * 旧的 normalizeAutonomy(value, fallback) 语义保持不变：非法值回退 fallback。
 * v3 的 normalizePolicy 是另一条严格路径：非法值一律抛 PolicyError，绝不
 * 静默回退 auto。B 层把请求里的 policy 送进 normalizePolicy 后再落库。
 * ======================================================================== */

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

function deepFreeze(value) {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    for (const key of Object.keys(value)) deepFreeze(value[key]);
    Object.freeze(value);
  }
  return value;
}

function safeDescribe(value) {
  try {
    const text = JSON.stringify(value);
    return text === undefined ? String(value) : text;
  } catch {
    return String(value);
  }
}

/**
 * 每个 policy 字段的硬边界：数字字段是闭区间 [min, max]，枚举字段列出全部合法值。
 * `timeoutMs` 是旧字段，只作为 `nodeTimeoutMs` 的输入别名接受，输出镜像同值。
 */
export const POLICY_LIMITS = deepFreeze({
  // —— v3 规范字段 ——
  maxParallel: { min: 1, max: 64 },
  concurrency: { min: 1, max: 64 },
  retryLimit: { min: 0, max: 10 },
  nodeTimeoutMs: { min: 0, max: DAY_MS },
  noProgressMs: { min: 60 * 1000, max: DAY_MS },
  reportIntervalMs: { min: 60 * 1000, max: DAY_MS },
  stallLimit: { min: 1, max: 10 },
  retentionDays: { min: 0, max: 3650 },
  questionTimeoutMs: { min: 60 * 1000, max: 7 * DAY_MS },
  queueTimeoutMs: { min: 1, max: DAY_MS },
  maxGoalRounds: { min: 1, max: 100 },
  canary: { type: "boolean" },
  autonomy: { type: "enum", values: [...AUTONOMY_MODES] },
  // —— 既有 policy 表面（B 层可直接用归一结果替换 campaign.policy）——
  modelPolicy: { type: "enum", values: ["balanced", "quality-first", "cost-first"] },
  nodeMode: { type: "enum", values: ["session", "subagent"] },
  attention: { type: "enum", values: ["dashboard", "digest", "decision", "p0"] },
  verifierIndependentFamily: { type: "boolean" },
  allowCreateWorkspace: { type: "boolean" },
  /** @deprecated 旧字段；与 nodeTimeoutMs 同时出现时必须相等，否则拒绝。 */
  timeoutMs: { min: 0, max: DAY_MS, legacyAlias: "nodeTimeoutMs" },
});

/**
 * 安全默认值。`nodeTimeoutMs: 0` 表示不做单节点超时（由 deadline 与 supervisor 兜底）；
 * 其余值都是 spec 0003 约定的安全下限，不做「越大越宽松」的回退。
 */
export const POLICY_DEFAULTS = deepFreeze({
  maxParallel: 2,
  concurrency: 2,
  retryLimit: 1,
  nodeTimeoutMs: 0,
  noProgressMs: 10 * 60 * 1000,
  reportIntervalMs: 10 * 60 * 1000,
  stallLimit: 2,
  retentionDays: 30,
  questionTimeoutMs: 48 * HOUR_MS,
  queueTimeoutMs: 10 * 60 * 1000,
  maxGoalRounds: 10,
  canary: true,
  autonomy: "auto",
  modelPolicy: "balanced",
  nodeMode: "session",
  attention: "dashboard",
  verifierIndependentFamily: true,
  allowCreateWorkspace: false,
  timeoutMs: 0,
});

/** policy 校验失败：422 + 逐字段 details，不允许静默回退。 */
export class PolicyError extends Error {
  constructor(details = [], message) {
    const list = Array.isArray(details) ? details : [{ field: "policy", reason: String(details) }];
    const normalized = list.map((item) => Object.freeze({
      field: typeof item?.field === "string" ? item.field : "policy",
      reason: typeof item?.reason === "string" ? item.reason : String(item?.reason ?? "invalid"),
    }));
    const fallback = normalized.length
      ? `invalid policy: ${normalized.map((item) => `${item.field} ${item.reason}`).join("; ")}`
      : "invalid policy";
    super(message || fallback);
    this.name = "PolicyError";
    this.code = "invalid_policy";
    this.status = 422;
    this.details = Object.freeze(normalized);
  }
}

function validatePolicyNumber(value, limit) {
  if (typeof value !== "number") return `must be a number (got ${safeDescribe(value)})`;
  if (Number.isNaN(value)) return "must not be NaN";
  if (!Number.isFinite(value)) return "must be finite";
  if (!Number.isInteger(value)) return `must be an integer (got ${safeDescribe(value)})`;
  if (value < limit.min || value > limit.max) {
    return `must be within ${limit.min}..${limit.max} (got ${value})`;
  }
  return null;
}

function validatePolicyEnum(value, limit) {
  if (typeof value !== "string") return `must be a string (got ${safeDescribe(value)})`;
  if (!limit.values.includes(value)) {
    return `must be one of: ${limit.values.join(", ")} (got ${safeDescribe(value)})`;
  }
  return null;
}

function validatePolicyBoolean(value) {
  return typeof value === "boolean" ? null : `must be a boolean (got ${safeDescribe(value)})`;
}

function validatePolicyField(value, limit) {
  if (limit.type === "boolean") return validatePolicyBoolean(value);
  if (limit.type === "enum") return validatePolicyEnum(value, limit);
  return validatePolicyNumber(value, limit);
}

/**
 * 严格归一 policy：未知字段、错类型、NaN、Infinity、小数、负数、越界、非法枚举
 * 全部收集进一个 PolicyError；`autonomy` 非法时绝不回退 auto。返回深度冻结对象。
 */
export function normalizePolicy(input = {}) {
  if (input === null || input === undefined) input = {};
  if (typeof input !== "object" || Array.isArray(input)) {
    throw new PolicyError([{
      field: "policy",
      reason: `must be a plain object (got ${Array.isArray(input) ? "array" : typeof input})`,
    }]);
  }
  const proto = Object.getPrototypeOf(input);
  if (proto !== Object.prototype && proto !== null) {
    throw new PolicyError([{ field: "policy", reason: "must be a plain object" }]);
  }

  const has = (name) => Object.prototype.hasOwnProperty.call(input, name);
  const allowed = new Set(Object.keys(POLICY_LIMITS));
  const details = [];

  for (const name of Object.keys(input)) {
    if (!allowed.has(name)) details.push({ field: name, reason: "unknown policy field" });
  }

  // 旧 timeoutMs 是 nodeTimeoutMs 的输入别名：只会归一成一个值，输出时再镜像回去。
  const raw = {};
  for (const name of Object.keys(POLICY_LIMITS)) {
    if (name !== "timeoutMs" && has(name)) raw[name] = input[name];
  }
  let nodeTimeoutValue = has("nodeTimeoutMs") ? input.nodeTimeoutMs : POLICY_DEFAULTS.nodeTimeoutMs;
  let nodeTimeoutField = "nodeTimeoutMs";
  if (has("timeoutMs") && has("nodeTimeoutMs")) {
    const aliasReason = validatePolicyNumber(input.timeoutMs, POLICY_LIMITS.timeoutMs);
    if (aliasReason) details.push({ field: "timeoutMs", reason: aliasReason });
    const nodeReason = validatePolicyNumber(input.nodeTimeoutMs, POLICY_LIMITS.nodeTimeoutMs);
    if (!aliasReason && !nodeReason && input.timeoutMs !== input.nodeTimeoutMs) {
      details.push({
        field: "timeoutMs",
        reason: `must equal nodeTimeoutMs when both are provided (got ${input.timeoutMs} vs ${input.nodeTimeoutMs})`,
      });
    }
  } else if (has("timeoutMs")) {
    nodeTimeoutValue = input.timeoutMs;
    nodeTimeoutField = "timeoutMs";
  }
  raw.nodeTimeoutMs = nodeTimeoutValue;

  const policy = {};
  for (const [name, limit] of Object.entries(POLICY_LIMITS)) {
    if (name === "timeoutMs") continue;
    // raw 已包含所有显式字段，且一定包含 nodeTimeoutMs（默认值或旧 timeoutMs 别名）。
    const value = Object.prototype.hasOwnProperty.call(raw, name) ? raw[name] : POLICY_DEFAULTS[name];
    const reason = validatePolicyField(value, limit);
    if (reason) {
      details.push({ field: name === "nodeTimeoutMs" ? nodeTimeoutField : name, reason });
      continue;
    }
    policy[name] = value;
  }
  // 旧读取方（runner/engine 里的 policy.timeoutMs）仍拿到同一个值；缺省时给 0（不限）。
  policy.timeoutMs = policy.nodeTimeoutMs;

  if (details.length > 0) throw new PolicyError(details);
  return Object.freeze(policy);
}

/** campaign 终态：不可逆。completed 与 cancelled 之外都不是终态。 */
export const TERMINAL_STATUSES = Object.freeze(["completed", "cancelled"]);

/** campaign 状态全集（state-files.md 契约 + engine 实际写入的 deferred/planning）。 */
export const CAMPAIGN_STATUSES = Object.freeze([
  "planning", "planned", "running", "listening", "awaiting-human",
  "paused", "blocked", "deferred", "delivered", "completed", "cancelled",
]);

/** 节点状态全集（state-files.md 契约 + engine 实际写入的 completed/deferred）。 */
export const NODE_STATUSES = Object.freeze([
  "pending", "queued", "running", "submitted", "accepted", "rejected",
  "failed", "awaiting-human", "deferred", "completed",
]);

export function isTerminalStatus(status) {
  return TERMINAL_STATUSES.includes(status);
}

export function isKnownCampaignStatus(status) {
  return CAMPAIGN_STATUSES.includes(status);
}

export function isKnownNodeStatus(status) {
  return NODE_STATUSES.includes(status);
}

/**
 * usage 归一：只有非负整数才算真实值；缺失/负数/NaN/小数/非数字一律记 0，
 * 同时用 `unknown:true` + `unknownFields` 明确标注「这不是真实的 0」。
 */
export function normalizeUsage(usage = {}) {
  const source = usage && typeof usage === "object" && !Array.isArray(usage) ? usage : {};
  const unknownFields = [];
  const pick = (field) => {
    const value = source[field];
    if (typeof value === "number" && Number.isFinite(value) && Number.isInteger(value) && value >= 0) {
      return value;
    }
    unknownFields.push(field);
    return 0;
  };
  const input = pick("input");
  const output = pick("output");
  return Object.freeze({
    input,
    output,
    unknown: unknownFields.length > 0,
    unknownFields: Object.freeze(unknownFields),
  });
}

/**
 * effectiveK 的严格版本：四项容量必须都是正整数，否则抛 PolicyError。
 * 旧的 effectiveK() 语义不变（缺项返回 0），本函数只给需要 fail-closed 的入口用。
 */
export function assertEffectiveK(capacity = {}) {
  if (!capacity || typeof capacity !== "object" || Array.isArray(capacity)) {
    throw new PolicyError([{ field: "capacity", reason: "must be an object with execute/integrate/verify/tool" }]);
  }
  const keys = ["execute", "integrate", "verify", "tool"];
  const details = [];
  const values = [];
  for (const key of keys) {
    const value = capacity[key];
    if (typeof value !== "number" || Number.isNaN(value) || !Number.isFinite(value)
      || !Number.isInteger(value) || value <= 0) {
      details.push({ field: key, reason: "must be a positive integer" });
      values.push(0);
    } else {
      values.push(value);
    }
  }
  if (details.length > 0) throw new PolicyError(details, "effectiveK requires four positive integers");
  return Math.min(...values);
}

/**
 * campaign 停批原因码（0007 §2）。所有 `campaign.status="blocked"` 必须从这里取码，
 * 并把结构化原因写进 `campaign.blocked = {code, reason, nodeId, evidence}`；
 * 只写一句 blockedReason 的裸赋值会让面板/项目负责人无法按码判断是否需要人工。
 */
export const BLOCK_CODES = Object.freeze({
  PREFLIGHT_FAILED: "preflight_failed",
  DECOMPOSE_FAILED: "decompose_failed",
  PLAN_INVALID: "plan_invalid",
  WRITE_MODE_REQUIRED: "write_mode_required",
  RUNTIME_CONFIG_INVALID: "runtime_config_invalid",
  DRIVE_ERROR: "drive_error",
  DEPENDENCY_UNSATISFIABLE: "dependency_unsatisfiable",
  REPORT_GATE: "report_gate",
  REPORT_UNDELIVERED: "report_undelivered",
  NO_PROGRESS: "no_progress",
  HARD_DEADLINE: "hard_deadline",
  CAPACITY_INVALID: "capacity_invalid",
  ENVELOPE_GATE: "envelope_gate",
  NODE_FAILED: "node_failed",
  NODE_TASK_ERROR: "node_task_error",
  CANARY_REJECTED: "canary_rejected",
  CANARY_DEFERRED: "canary_deferred",
  CELL_REJECTED: "cell_rejected",
  VERIFICATION_REJECTED: "verification_rejected",
  VERIFICATION_UNVERIFIED: "verification_unverified",
  AUDIT_FAILED: "audit_failed",
  ARTIFACT_CHANGED: "artifact_changed",
  LIFECYCLE_BLOCKED: "lifecycle_blocked",
  FINALIZE_BLOCKED: "finalize_blocked",
  OWNER_UNAVAILABLE: "owner_unavailable",
});

/** 已知停批码集合：未知码一律保留原字符串（fail-open 只在展示，不在判定）。 */
export const BLOCK_CODE_SET = Object.freeze(new Set(Object.values(BLOCK_CODES)));

/**
 * 把任意 blocked 快照归一成 {code, reason, nodeId, evidence}；缺失字段为 null。
 * 只做形状归一，不改既有 normalizer 的默认值语义。
 */
export function normalizeBlocked(blocked) {
  if (!blocked || typeof blocked !== "object" || Array.isArray(blocked)) return null;
  const code = typeof blocked.code === "string" && blocked.code ? blocked.code : null;
  const reason = typeof blocked.reason === "string" && blocked.reason ? blocked.reason : null;
  const nodeId = typeof blocked.nodeId === "string" && blocked.nodeId ? blocked.nodeId : null;
  const evidence = blocked.evidence === undefined ? null : blocked.evidence;
  return { code, reason, nodeId, evidence };
}
