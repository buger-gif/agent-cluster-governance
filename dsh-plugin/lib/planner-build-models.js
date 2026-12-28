/**
 * planner-build-models.js — buildPlan 的选型阶段：生产者/验收者模型、Profile、
 * 节点提示词与验收单元真实分母。
 */
import { buildProfile } from "./contracts.js";
import { resolveModelChoice, selectModel } from "./catalog.js";
import { needsForKind } from "./planner-core.js";

export function prepareModelSelection(state) {
  const { request, options } = state;
  const selectedFamilies = new Set();
  // 0047 G9：被验生产单元（unit/cell）的家族，用于 verifier 退让时仍保持与被验节点的家族独立。
  const unitProducerFamilies = new Set();
  const planModel = request.plan?.model ?? null;
  const hostSelection = (() => {
    const raw = request.hostModel;
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
    const provider = typeof raw.provider === "string" ? raw.provider.trim() : "";
    const model = typeof raw.model === "string" ? raw.model.trim() : "";
    if (!provider || !model) return null;
    return {
      provider,
      model,
      ...(typeof raw.reasoningEffort === "string" && raw.reasoningEffort.trim()
        ? { reasoningEffort: raw.reasoningEffort.trim() } : {}),
    };
  })();
  // 宿主选择是「显式选择」：只校验在本机目录且可用，不拿人工 roles/tier 标注再设门槛。
  const hostResolved = hostSelection ? resolveModelChoice(state.catalogList, hostSelection, null) : null;
  const hostModel = hostResolved?.ok ? hostResolved.model : null;
  Object.assign(state, { selectedFamilies, unitProducerFamilies, planModel, hostSelection, hostResolved, hostModel, hostErrorReported: false });
  return options;
}

function reportHostModelError(state) {
  if (state.hostErrorReported) return;
  state.hostErrorReported = true;
  state.errors.push(`hostModel: ${state.hostResolved?.error || "模型不可用"}`);
}

function applyNodeModel(state, node, model, { reason, source, origin, autoSelect, showReason }) {
  node.model = {
    provider: model.provider,
    model: model.model,
    family: model.family,
    label: model.label,
    tier: model.tier ?? null,
    roles: model.roles ?? null,
    origin: model.origin || origin,
  };
  node.modelReason = reason;
  node.need = needsForKind(node.kind, state.spec, { capabilities: node.capabilities }, { autoSelect });
  node.modelSource = source;
  if (model.family) state.selectedFamilies.add(model.family);
  if (model.family && (node.kind === "unit" || node.kind === "cell")) state.unitProducerFamilies.add(model.family);
  if (showReason === false) node.modelReason = reason;
}

function assignCatalogProducerModel(state, node) {
  const need = needsForKind(node.kind, state.spec, { capabilities: node.capabilities });
  let picked = selectModel(state.autoCandidateModels, need, {
    policy: state.policy.modelPolicy,
    excludeFamilies: [...state.selectedFamilies],
    role: node.kind,
  });
  if (!picked.model && state.selectedFamilies.size > 0) {
    // 同族多样性是软约束：全目录只有一个家族时退回不排除，并在原因里注明。
    const relaxed = selectModel(state.autoCandidateModels, need, { policy: state.policy.modelPolicy, role: node.kind });
    if (relaxed.model) {
      picked = {
        ...relaxed,
        reasons: [...relaxed.reasons, "目录内模型族单一：同族执行（已标注）"],
      };
    }
  }
  if (!picked.model) {
    const detail = picked.rejected && picked.rejected.length
      ? `（排除：${picked.rejected.slice(0, 3).map((r) => `${r.model} ${r.reasons.join("/")}`).join("；")}${picked.rejected.length > 3 ? "；…" : ""}）`
      : "";
    state.errors.push(`node ${node.id}: ${picked.reasons.join("；")}${detail}`);
    return;
  }
  applyNodeModel(state, node, picked.model, { reason: picked.reasons.join("；"), source: "catalog", origin: "platform", autoSelect: true });
}

function assignProducerNodeModel(state, node) {
  let explicit = null;
  if (node.kind === "unit") {
    // unit.model 优先；单元未指定时 plan.model 作为单元默认模型；都没给才看宿主/兜底。
    explicit = resolveModelChoice(state.catalogList, node.modelPreference ?? state.planModel, node.kind);
  }
  if (explicit?.provided) {
    if (!explicit.ok) {
      state.errors.push(`node ${node.id}: ${explicit.error}`);
      return;
    }
    applyNodeModel(state, node, explicit.model, {
      reason: `Agent 显式指定 ${explicit.model.label || `${explicit.model.provider}/${explicit.model.model}`}：已校验在目录且角色允许（不走 catalog 打分/降级）`,
      source: "agent", origin: "config", autoSelect: false,
    });
    return;
  }
  if (state.hostModel) {
    applyNodeModel(state, node, state.hostModel, {
      reason: `宿主当前会话显式选择 ${state.hostModel.label || `${state.hostModel.provider}/${state.hostModel.model}`}：目录中可用，沿用宿主选择与真实能力（不要求人工 tier 标注）`,
      source: "host", origin: "host", autoSelect: false,
    });
    return;
  }
  if (state.hostSelection && state.hostResolved && !state.hostResolved.ok) {
    reportHostModelError(state);
    return;
  }
  assignCatalogProducerModel(state, node);
}

export function assignProducerModels(state, campaign) {
  // ---- 选型：先生产者后验收者（验收要 independent family） ----------------
  for (const node of campaign.nodes) {
    if (node.kind === "verify" || node.kind === "audit") continue;
    assignProducerNodeModel(state, node);
  }
}

function pickVerifierModelCandidate(state, node, verifyNeed) {
  let verifierPick = selectModel(state.autoCandidateModels, verifyNeed, {
    policy: state.policy.modelPolicy,
    excludeFamilies: state.policy.verifierIndependentFamily ? [...state.selectedFamilies] : [],
    role: node.kind,
  });
  if (!verifierPick.model && state.policy.verifierIndependentFamily && state.unitProducerFamilies.size > 0) {
    // 集成/cell 等非被验节点占用了家族时，再退一步只排除被验生产单元的家族，
    // 保持「验收与被验单元异族」机制，不因集成族让验收被迫同族。
    const unitScoped = selectModel(state.autoCandidateModels, verifyNeed, {
      policy: state.policy.modelPolicy,
      excludeFamilies: [...state.unitProducerFamilies],
      role: node.kind,
    });
    if (unitScoped.model) {
      verifierPick = {
        ...unitScoped,
        reasons: [...unitScoped.reasons, "非被验节点已占用首选族：仅排除被验生产单元家族"],
      };
    }
  }
  return verifierPick;
}

function assignCatalogVerifierModel(state, node) {
  const verifyNeed = needsForKind("verify", state.spec);
  let verifierPick = pickVerifierModelCandidate(state, node, verifyNeed);
  if (!verifierPick.model) {
    // 族不够就退一步：仍要求独立会话，族无法独立时把事实写进原因，交 G1 判。
    const fallback = selectModel(state.autoCandidateModels, verifyNeed, {
      policy: state.policy.modelPolicy,
      role: node.kind,
    });
    if (fallback.model) {
      verifierPick.model = fallback.model;
      verifierPick.reasons = [...fallback.reasons, "独立模型族不足：验收会话独立，族不独立（已标注）"];
      verifierPick.familyIndependent = false;
    } else {
      // 同时给出不限族 fallback 的真实排除原因（如 tier 未标/能力门槛），避免只展示第一轮 family 排除误导排查。
      const reasonsSource = (fallback.rejected && fallback.rejected.length ? fallback.rejected : verifierPick.rejected) || [];
      const detail = reasonsSource.length
        ? `（排除：${reasonsSource.slice(0, 3).map((r) => `${r.model} ${r.reasons.join("/")}`).join("；")}）`
        : "";
      state.errors.push(`${node.kind}: 没有可用模型（人工角色配置可能排除了它）${detail}`);
      return;
    }
  }
  node.model = {
    provider: verifierPick.model.provider,
    model: verifierPick.model.model,
    family: verifierPick.model.family,
    label: verifierPick.model.label,
    tier: verifierPick.model.tier ?? null,
    roles: verifierPick.model.roles ?? null,
    origin: verifierPick.model.origin || "platform",
  };
  node.modelReason = verifierPick.reasons.join("；");
  node.need = verifyNeed;
  node.modelSource = "catalog";
  node.familyIndependent = verifierPick.familyIndependent !== false;
}

function assignVerifierNodeModel(state, node) {
  // 自动复核同样沿用宿主显式模型（仍是独立验收会话/执行实体）。只有机制要求的
  // 模型族独立与宿主选择冲突时，才回 catalog 自动选另一族（此时 tier 门槛照旧）。
  const hostFamilyConflict = Boolean(state.hostModel && state.requiresIndependentFamily
    && (!state.hostModel.family || state.selectedFamilies.has(state.hostModel.family)));
  if (state.hostModel && !hostFamilyConflict) {
    node.model = {
      provider: state.hostModel.provider,
      model: state.hostModel.model,
      family: state.hostModel.family,
      label: state.hostModel.label,
      tier: state.hostModel.tier ?? null,
      roles: state.hostModel.roles ?? null,
      origin: "host",
    };
    node.modelReason = `宿主当前会话显式选择 ${state.hostModel.label || `${state.hostModel.provider}/${state.hostModel.model}`}：目录中可用，自动复核沿用宿主选择（独立验收会话不变；不要求人工 tier 标注）`;
    node.modelSource = "host";
    node.need = needsForKind("verify", state.spec, {}, { autoSelect: false });
    node.familyIndependent = true;
    return;
  }
  if (state.hostSelection && state.hostResolved && !state.hostResolved.ok) {
    reportHostModelError(state);
    return;
  }
  assignCatalogVerifierModel(state, node);
}

export function assignVerifierModels(state, campaign) {
  const verifierNodes = campaign.nodes.filter((n) => n.kind === "verify" || n.kind === "audit");
  for (const node of verifierNodes) assignVerifierNodeModel(state, node);
}

export function applyPlanProfile(state, campaign) {
  // ---- Profile -----------------------------------------------------------
  const profileResult = buildProfile(state.spec, state.capacity, {
    topology: state.topology,
    maxParallel: state.policy.maxParallel,
    approval: state.spec.risk === "r3" ? "human" : state.spec.risk === "r2" ? "officer" : "automatic",
    partitionedWrite: state.unitNodes.every((n) => !n.writeScope) ? state.spec.writeMode !== "shared" : true,
  });
  campaign.profile = profileResult.profile;
  state.profileErrors = profileResult.errors;
}

export function applyPlanPromptsAndUnits(state, campaign, nodePrompt) {
  // ---- 提示词与依赖快照 ---------------------------------------------------
  for (const node of campaign.nodes) node.prompt = nodePrompt({ campaign, node, deps: [], values: state.options.values, standingRules: state.options.standingRules });
  // ---- 验收单元（真实分母就在这里，不依赖 agent 自报） --------------------
  campaign.units = state.unitNodes.map((node) => ({
    id: node.id,
    title: node.title,
    nodeId: node.id,
    permission: node.permission,
    status: "pending",
    producerEnded: false,
    verified: false,
    validated: false,
    evidenceComplete: false,
    deferred: false,
    deferredBy: null,
    acceptedAt: null,
    role: node.teamRole || null,
    teamSize: node.teamSize ?? null,
  }));
}
