/**
 * planner-build-inputs.js — buildPlan 的输入归一化阶段：
 * 默认值/预设展开、policy/capacity/catalog 归位、taskSpec/单元/预算归一化、
 * 受管 lead 容量校验、风险与权限、拓扑与 verify/fix-round 选项、默认值来源审计。
 */
import {
  AUTONOMY_MODES, STAGES, defaultPermission, effectiveK, normalizeAutonomy, normalizePermission, normalizeTaskSpec,
  topologyFor, validateAgentTopology,
} from "./contracts.js";
import { freezeBudget } from "./budget.js";
import { KNOWN_DEFAULTS_VERSIONS } from "./runtime-info.js";
import { PRESET_VERSION, expandPreset } from "./presets.js";
import {
  applyRiskDefault, autonomyError, catalogModels, availableFamilyCount, declaredAutonomy,
  effectiveRiskOf, isKimiModel, isPlainObject, isWriteTaskRequest, newCampaignId,
  LEGACY_DEFAULT_CAPACITY, NEW_DEFAULT_CAPACITY, NEW_DEFAULT_MAX_PARALLEL,
  normalizePlanCapacity, normalizePlanPolicy, resolveCampaignPermission, unitRiskStageError,
  writeModeRequirement,
} from "./planner-core.js";
import { normalizeUnitSpecs } from "./planner-units.js";

export function createBuildPlanState(request, unitSpecs, catalog, options = {}) {
  return { request, unitSpecs, catalog, options, errors: [], warnings: [] };
}

function mergePresetMap(explicit, provided) {
  const merged = {};
  for (const [key, value] of Object.entries(explicit)) if (value !== undefined) merged[key] = value;
  for (const [key, value] of Object.entries(provided)) {
    if (!Object.prototype.hasOwnProperty.call(explicit, key) || explicit[key] === undefined) merged[key] = value;
  }
  return merged;
}

export function preparePlanDefaults(state) {
  const { request, unitSpecs, options } = state;
  const errors = state.errors;
  const warnings = state.warnings;
  // ---- W71 默认值版本 + 预设计算（确定性宏；在 policy/capacity 归一化之前展开）--------
  // defaultsVersion 只由新工具层（cluster_run）盖在新计划上；没有该标记的旧请求重放 /
  // 旧快照重建走 legacy 默认（容量 4/2/2/4、maxParallel 2、旧 canary 语义），哈希不变。
  const planInputRaw = isPlainObject(request.plan) ? request.plan : {};
  const defaultsVersionRaw = planInputRaw.defaultsVersion ?? request.defaultsVersion;
  let defaultsVersion = null;
  if (defaultsVersionRaw !== undefined && defaultsVersionRaw !== null) {
    if (typeof defaultsVersionRaw !== "string" || !KNOWN_DEFAULTS_VERSIONS.includes(defaultsVersionRaw)) {
      errors.push(`defaults_version_unknown: 未知 defaultsVersion ${JSON.stringify(defaultsVersionRaw)}；可用值：${KNOWN_DEFAULTS_VERSIONS.join(" / ")}（旧请求不传该字段即走 legacy 默认）`);
    } else {
      defaultsVersion = defaultsVersionRaw;
    }
  }
  const isNewDefaults = defaultsVersion !== null;
  const presetRaw = planInputRaw.preset;
  const presetRequested = presetRaw !== undefined && presetRaw !== null && presetRaw !== "";
  const newSemantics = isNewDefaults || presetRequested;
  const PRESET_REF = presetRequested && typeof presetRaw === "string" ? `preset:${presetRaw}@${PRESET_VERSION}` : null;
  const explicitCapacity = isPlainObject(request.capacity) ? request.capacity : {};
  const explicitPolicy = isPlainObject(request.policy) ? request.policy : {};
  const rawTaskSpec = isPlainObject(request.taskSpec) ? request.taskSpec : {};
  const explicitCoupling = rawTaskSpec.coupling !== undefined && rawTaskSpec.coupling !== null;
  const explicitDuration = rawTaskSpec.duration !== undefined && rawTaskSpec.duration !== null;
  let presetResult = null;
  if (presetRequested) {
    presetResult = expandPreset({
      preset: presetRaw,
      units: unitSpecs,
      plan: planInputRaw,
      taskSpec: rawTaskSpec,
      policy: explicitPolicy,
      capacity: explicitCapacity,
      request,
      globalEffectiveK: options.globalEffectiveK ?? 10,
    });
    errors.push(...presetResult.errors);
    warnings.push(...presetResult.warnings, ...presetResult.notes);
  }
  const presetOk = Boolean(presetResult && presetResult.ok);
  let policyInput = isPlainObject(request.policy) ? { ...request.policy } : request.policy;
  let capacityInput = isPlainObject(request.capacity) ? { ...request.capacity } : request.capacity;
  if (presetOk) {
    if (presetResult.capacity) capacityInput = mergePresetMap(explicitCapacity, presetResult.capacity);
    if (presetResult.policy) policyInput = mergePresetMap(explicitPolicy, presetResult.policy);
  }
  Object.assign(state, {
    planInputRaw, defaultsVersionRaw, defaultsVersion, isNewDefaults, presetRaw, presetRequested,
    newSemantics, PRESET_REF, explicitCapacity, explicitPolicy, rawTaskSpec, explicitCoupling,
    explicitDuration, presetResult, presetOk, policyInput, capacityInput,
  });
}

export function resolvePlanEnvelope(state) {
  const { request, catalog, options } = state;
  const errors = state.errors;
  // policy/capacity 走契约层的严格归一化：未知字段、越界值在计划期 fail-closed，
  // 不再用 spread 静默接受。归一结果是冻结对象，campaign.policy 存一份可变副本
  // （engine.applyPace 会就地调节奏参数）。
  const policy = normalizePlanPolicy(state.policyInput, errors, state.isNewDefaults ? { maxParallel: NEW_DEFAULT_MAX_PARALLEL } : null);
  const capacity = normalizePlanCapacity(state.capacityInput, errors, state.isNewDefaults ? NEW_DEFAULT_CAPACITY : LEGACY_DEFAULT_CAPACITY);
  const catalogList = catalogModels(catalog);
  // 0047 G9：非负责人（执行/复核）自动选型候选池排除 Kimi 系；候选家族计数与后续
  // selectModel 都基于该池，避免「禁 Kimi」与「强制异 family」互相卡死。
  const autoCandidateModels = catalogList.filter((model) => !isKimiModel(model));
  const availableFamilies = availableFamilyCount(autoCandidateModels);
  const taskRisk = request.taskSpec?.risk ?? request.risk;
  const independentFamilyInput = request.verification?.independentFamily;
  let requiresIndependentFamily;
  let autoFamilyIndependenceDisabled = false;
  if (typeof independentFamilyInput === "boolean") {
    // 显式口径优先：显式 true 但目录里没有第二个家族时计划期 fail-closed，
    // 不把「做不到的独立验收」留到执行期再 blocked。
    requiresIndependentFamily = independentFamilyInput;
    if (independentFamilyInput && availableFamilies < 2) {
      errors.push(
        `verification: 显式要求独立验收家族，但 catalog 只有 ${availableFamilies} 个家族，无法满足独立验收家族（至少需要 2 个；Kimi 系不计入非负责人候选家族）`,
      );
    }
  } else {
    // 自动默认：排除 Kimi 后目录里真有 ≥2 个可用家族才强制独立家族；不足 2 个时
    // 自动降级为独立上下文验收并记原因（不选 Kimi，也不静默卡死非 r1 自动任务）。
    autoFamilyIndependenceDisabled = policy.verifierIndependentFamily !== false
      && taskRisk !== "r1"
      && availableFamilies < 2;
    requiresIndependentFamily = policy.verifierIndependentFamily !== false
      && taskRisk !== "r1"
      && availableFamilies >= 2;
  }
  const verification = {
    independentSession: true,
    requiresIndependentFamily,
  };
  const stage = STAGES.includes(request.stage) ? request.stage : (options.defaultStage || "S1");
  Object.assign(state, {
    policy, capacity, catalogList, autoCandidateModels, availableFamilies, taskRisk,
    requiresIndependentFamily, autoFamilyIndependenceDisabled, verification, stage,
  });
}

export function normalizePlanTaskAndUnits(state) {
  const { request, unitSpecs } = state;
  const errors = state.errors;
  const specInput = { ...(request.taskSpec || {}) };
  // 预设贡献的 coupling/duration 只填空缺，不改写显式 taskSpec 字段（显式 units/role/teamSize/writeScope 从不经手）。
  if (state.presetOk) {
    if (state.presetResult.coupling && specInput.coupling === undefined) specInput.coupling = state.presetResult.coupling;
    if (state.presetResult.duration && specInput.duration === undefined) specInput.duration = state.presetResult.duration;
  }
  if (!Array.isArray(unitSpecs) || unitSpecs.length === 0) {
    errors.push("plan has no units (真实分母不能为 0)");
  }
  if (specInput.units == null && Array.isArray(unitSpecs)) specInput.units = unitSpecs.length;
  if (specInput.independentUnits == null && Array.isArray(unitSpecs)) {
    specInput.independentUnits = specInput.coupling === "producerConsumer" || specInput.coupling === "reciprocal"
      ? 1 : unitSpecs.length;
  }
  const normalized = normalizeTaskSpec(specInput);
  errors.push(...normalized.errors);
  const spec = normalized.spec;
  const unitInput = Array.isArray(unitSpecs) ? unitSpecs : [];
  // 缺省 risk 的 fail-closed 判定（#7）：写任务缺 risk 计划期 blocked；纯只读默认 r1。
  // 用原始 unitSpecs 判定 writeScope，避免单位归一化失败时漏判写任务。
  const provisionalPermission = normalizePermission(request.permission)
    || defaultPermission({ stage: state.stage, writeMode: spec.writeMode });
  const writeModeError = writeModeRequirement({
    writeMode: request.writeMode ?? specInput.writeMode,
    permission: provisionalPermission,
    units: unitInput,
  });
  if (writeModeError) errors.push(writeModeError);
  applyRiskDefault(spec, isWriteTaskRequest({
    writeMode: spec.writeMode,
    stage: state.stage,
    permission: provisionalPermission,
    units: unitInput,
  }), errors);
  // 统一校验单位规格与 DAG；非法 dependsOn 不再被 filter 掉，而是直接进 errors。
  const unitResult = unitInput.length
    ? normalizeUnitSpecs(unitInput, { count: spec.units })
    : { ok: false, errors: [], units: [], notes: [] };
  errors.push(...unitResult.errors);
  // W70-3：预算在计划冻结时一次算定（plan.budget 显式覆盖；缺省按 budgetN 分档）；
  // 只影响新计划，旧快照无 budget 不追溯。非法显式值 fail-closed（errors → G1 拒）。
  const budgetResult = freezeBudget(
    unitResult.units.length ? unitResult.units : unitInput,
    request.plan && Object.prototype.hasOwnProperty.call(request.plan, "budget") ? request.plan.budget : undefined,
  );
  if (!budgetResult.ok) errors.push(...budgetResult.errors);
  Object.assign(state, { specInput, normalized, spec, unitInput, provisionalPermission, unitResult, budgetResult });
}

export function validatePlanLeadCapacity(state) {
  const errors = state.errors;
  // W68 受管 lead 容量：一个 lead 同时占 1+teamSize 个执行槽位，计划期按最大团队校验。
  const leadSizes = state.unitResult.units.filter((unit) => unit.role === "lead" && Number.isInteger(unit.teamSize)).map((unit) => unit.teamSize);
  if (!leadSizes.length) return;
  // W68 P1-3：lead 的登记/裁剪必须早于任何成员事件；subagent 激活后才拿 childId，
  // 存在未裁剪窗口，因此计划期直接拒绝 lead + subagent，强制 session 执行体。
  const badModes = [];
  if (state.policy?.nodeMode && state.policy.nodeMode !== "session") badModes.push(`policy.nodeMode=${JSON.stringify(state.policy.nodeMode)}`);
  if (state.options?.policy?.nodeMode && state.options.policy.nodeMode !== "session") badModes.push(`config policy.nodeMode=${JSON.stringify(state.options.policy.nodeMode)}`);
  if (state.request.plan?.nodeMode && state.request.plan.nodeMode !== "session") badModes.push(`plan.nodeMode=${JSON.stringify(state.request.plan.nodeMode)}`);
  if (state.request.nodeMode && state.request.nodeMode !== "session") badModes.push(`nodeMode=${JSON.stringify(state.request.nodeMode)}`);
  if (badModes.length) {
    errors.push(`受管 lead 不支持 subagent 执行体：${badModes.join("、")}；teamRole="lead" 必须用独立会话（session），请改回 policy.nodeMode="session" 或去掉 nodeMode`);
  }
  const maxTeamSize = Math.max(...leadSizes);
  const need = 1 + maxTeamSize;
  const k = effectiveK(state.capacity);
  if (k < need) {
    errors.push(
      `受管 lead 容量不足：最大 teamSize=${maxTeamSize}，需要 1+teamSize=${need} 个槽位，当前 effectiveK=${k}；请把 capacity 四项（execute/integrate/verify/tool）都调到至少 ${need}（effectiveK=min(四项)），或减小 teamSize`,
    );
  }
}

export function resolvePlanRiskAndPermission(state) {
  const errors = state.errors;
  // 有效风险：单元自己声明的 r3 / 不可逆必须参与启动门控（拓扑、审批、阶段门都按有效风险）。
  // 以前只看 request.taskSpec.risk，单元声明只在 defer 目标里生效，启动门会漏。
  const declaredSpecRisk = state.spec.risk;
  const unitRisk = effectiveRiskOf(declaredSpecRisk, state.unitResult.ok ? state.unitResult.units : []);
  // 缺 risk 的写任务保持 null（已 blocked），不让 effectiveRiskOf 的缺省值把它悄悄补成 r1。
  const riskRaisedByUnits = state.unitResult.ok && declaredSpecRisk !== null && unitRisk.risk !== declaredSpecRisk;
  if (riskRaisedByUnits) state.spec.risk = unitRisk.risk;
  const effectiveRisk = declaredSpecRisk === null ? unitRisk.risk : state.spec.risk;
  if (effectiveRisk === "r3" && state.stage !== "S4" && unitRisk.unitTriggers.length) {
    errors.push(unitRiskStageError(unitRisk, state.stage));
  }
  const permission = resolveCampaignPermission(state.request, state.stage, state.spec.writeMode, errors);
  // 自主模式：显式给出的非法值必须报错（不再静默回退 auto 盖过 policy.autonomy）；
  // 未给出时仍按 policy.autonomy → auto。计划已 blocked，campaign.autonomy 只是安全兜底值。
  const requestAutonomy = declaredAutonomy(state.request);
  const autonomyInvalid = requestAutonomy !== null && !AUTONOMY_MODES.includes(requestAutonomy);
  if (autonomyInvalid) errors.push(autonomyError(requestAutonomy));
  const autonomy = normalizeAutonomy(autonomyInvalid ? null : (requestAutonomy ?? state.policy.autonomy), "auto");
  Object.assign(state, { declaredSpecRisk, unitRisk, riskRaisedByUnits, permission, autonomy });
}

export function resolvePlanTopology(state) {
  const { request, spec, presetOk, presetResult } = state;
  const errors = state.errors;
  const campaignId = request.id || newCampaignId();
  // 决策归属：planner/监工显式给的 topology 是决策本身，优先采用并校验；
  // 未表态（缺失 / null / 空串）才用规则表兜底，并记账 decidedBy。
  // 校验失败只进 errors（→ blocked），不静默换规则拓扑。
  const explicitTopologyRaw = request.plan?.topology;
  const hasExplicitTopology = typeof explicitTopologyRaw === "string"
    ? explicitTopologyRaw.trim() !== ""
    : explicitTopologyRaw !== undefined && explicitTopologyRaw !== null;
  // 预设提供 topology 只在没有显式 topology 时生效（显式且一致时来源仍记 explicit；不一致已在 preset_conflict 报错）。
  const presetProvidesTopology = presetOk && !hasExplicitTopology;
  const agentTopologyRaw = presetProvidesTopology ? presetResult.topology : explicitTopologyRaw;
  const hasAgentTopology = presetProvidesTopology || hasExplicitTopology;
  const topologyDecidedBy = presetProvidesTopology ? "preset" : (hasExplicitTopology ? "agent" : "rule");
  let topology;
  if (hasAgentTopology) {
    const topologyCheck = validateAgentTopology(agentTopologyRaw, state.unitInput.length);
    errors.push(...topologyCheck.errors);
    topology = topologyCheck.topology ?? String(agentTopologyRaw).trim();
  } else {
    topology = topologyFor(spec);
  }
  // 显式矛盾构型 fail-closed（W66）：producerConsumer/reciprocal 在下面的 buildPlan 里会强制
  // u1→u2→… 串链并覆盖显式 dependsOn，而 dynamicDAG/mapReduce/deterministic 都是按 dependsOn
  // 调度的图型 topology；两者同时显式给出会静默把“并行图”变成串行链，必须在计划期拒绝。
  // 规则兜底（topologyFor）对这两种 coupling 返回 serialWorkflow/smallCell，不会触发本检查。
  const graphTopologies = ["dynamicDAG", "mapReduce", "deterministic"];
  const serialCouplings = ["producerConsumer", "reciprocal"];
  if (graphTopologies.includes(topology) && serialCouplings.includes(spec.coupling)) {
    const serialTopology = spec.coupling === "reciprocal" ? "smallCell" : "serialWorkflow";
    errors.push(
      `topology=${topology} 与 coupling=${spec.coupling} 冲突：coupling="${spec.coupling}" 会强制 u1→u2→… 串链并覆盖 dependsOn、并发 1，与 topology="${topology}" 按 dependsOn 调度的图型语义矛盾；要自由 fan-out 请改用 coupling:"independent"（或把 topology 改为 "${serialTopology}" 明示串行）`,
    );
  }
  Object.assign(state, {
    campaignId, explicitTopologyRaw, hasExplicitTopology, presetProvidesTopology,
    hasAgentTopology, topologyDecidedBy, topology,
  });
}

export function resolvePlanVerifyFlags(state) {
  const { request } = state;
  const errors = state.errors;
  // lead 对独立验收的表态先归一：verifyRequested 同时决定是否建 verify 节点与修复轮默认值。
  // W71：预设 verify:true 是默认值（可被显式 verify:false 覆盖）；显式 plan.verify 永远优先。
  const explicitVerifyRaw = request.plan?.verify;
  const verifyExplicit = explicitVerifyRaw !== undefined && explicitVerifyRaw !== null;
  const presetVerify = state.presetOk && state.presetResult.verify === true ? true : undefined;
  const verifyRaw = explicitVerifyRaw !== undefined && explicitVerifyRaw !== null ? explicitVerifyRaw : presetVerify;
  if (verifyRaw !== undefined && verifyRaw !== null && typeof verifyRaw !== "boolean") {
    errors.push("plan.verify 必须是布尔值（true=独立验收；false=仅标记未验证/不得交付验收；不传=待验收）");
  }
  const verifyPromptText = typeof request.plan?.verifyPrompt === "string" ? request.plan.verifyPrompt : "";
  const verifyRequested = verifyRaw === true || (verifyRaw !== false && verifyPromptText.trim() !== "");
  const verifyDeclined = verifyRaw === false;
  Object.assign(state, { verifyExplicit, verifyRaw, verifyPromptText, verifyRequested, verifyDeclined });
}

export function resolvePlanFixRounds(state) {
  const errors = state.errors;
  // W67 B1：验收驱动的有限自动修复轮次。只有 lead 明确要独立验收的计划才默认 1 轮；
  // 未要求 verify 或显式 verify:false 默认 0 轮（不改成所有计划都默认修复），
  // 且此时显式要 >0 轮属于计划矛盾，计划期 fail-closed。旧快照无此字段按 0 读（不追溯）。
  const fixRoundsRaw = state.request.plan?.maxFixRounds;
  let maxFixRounds;
  if (fixRoundsRaw === undefined) {
    maxFixRounds = state.verifyRequested ? 1 : 0;
  } else if (typeof fixRoundsRaw !== "number" || !Number.isInteger(fixRoundsRaw) || fixRoundsRaw < 0 || fixRoundsRaw > 3) {
    errors.push("plan.maxFixRounds 必须是 0..3 的整数（自动修复轮次上限；0=明确不自动修复）");
    maxFixRounds = state.verifyRequested ? 1 : 0;
  } else if (!state.verifyRequested && fixRoundsRaw > 0) {
    errors.push(`plan.maxFixRounds=${fixRoundsRaw} 需要独立验收：只有 plan.verify=true（或非空 verifyPrompt）的独立验收被拒才会自动修复；请同时给 plan.verify:true，或把 maxFixRounds 设为 0`);
    maxFixRounds = fixRoundsRaw;
  } else {
    maxFixRounds = fixRoundsRaw;
  }
  // W71：maxFixRounds 来源始终可见（explicit | preset:<id>@<v> | default:<defaultsVersion> | legacy）。
  let maxFixRoundsSource;
  if (fixRoundsRaw !== undefined) maxFixRoundsSource = "explicit";
  else if (state.verifyDeclined) maxFixRoundsSource = "explicit";
  else if (!state.verifyRequested) maxFixRoundsSource = state.isNewDefaults ? `default:${state.defaultsVersion}` : "legacy";
  else if (state.presetOk && state.presetResult.verify) maxFixRoundsSource = state.PRESET_REF;
  else if (state.isNewDefaults) maxFixRoundsSource = `default:${state.defaultsVersion}`;
  else maxFixRoundsSource = "legacy";
  Object.assign(state, { fixRoundsRaw, maxFixRounds, maxFixRoundsSource });
}

export function buildPlanDefaultsApplied(state) {
  // W71 默认值来源（审计可见）：预设贡献 / 显式覆盖 / 新默认 / legacy / 规则兜底。
  const ownValue = (obj, key) => Boolean(obj && typeof obj === "object" && Object.prototype.hasOwnProperty.call(obj, key) && obj[key] !== undefined);
  const capSource = (key) => {
    if (ownValue(state.explicitCapacity, key)) return "explicit";
    if (state.presetOk && state.presetResult.capacity) return state.PRESET_REF;
    if (state.isNewDefaults) return `default:${state.defaultsVersion}`;
    return "legacy";
  };
  const policySource = (key, presetField) => {
    if (ownValue(state.explicitPolicy, key)) return "explicit";
    if (state.presetOk && state.presetResult.policy && state.presetResult.policy[presetField || key] !== undefined) return state.PRESET_REF;
    if (state.isNewDefaults) return `default:${state.defaultsVersion}`;
    return "legacy";
  };
  const defaultsApplied = {
    topology: state.hasExplicitTopology ? "explicit" : (state.presetProvidesTopology ? state.PRESET_REF : "rule"),
    coupling: state.explicitCoupling ? "explicit" : (state.presetOk && state.presetResult.coupling ? state.PRESET_REF : "rule"),
    duration: state.explicitDuration ? "explicit" : (state.presetOk && state.presetResult.duration ? state.PRESET_REF : "rule"),
    capacity: { execute: capSource("execute"), integrate: capSource("integrate"), verify: capSource("verify"), tool: capSource("tool") },
    maxParallel: policySource("maxParallel"),
    canary: policySource("canary"),
    verify: state.verifyExplicit ? "explicit" : (state.presetOk && state.presetResult.verify ? state.PRESET_REF : (state.isNewDefaults ? `default:${state.defaultsVersion}` : "legacy")),
    maxFixRounds: state.maxFixRoundsSource,
  };
  state.defaultsApplied = defaultsApplied;
}
