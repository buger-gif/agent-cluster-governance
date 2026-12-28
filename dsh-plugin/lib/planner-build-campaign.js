/**
 * planner-build-campaign.js — buildPlan 的 campaign 物化阶段：
 * campaign 记录、审计字段、单元节点与 DAG、集成/细胞/验收/审计节点、plan revision。
 */
import { normalizeSupervisor, riskDisposition } from "./contracts.js";
import { PRESET_VERSION } from "./presets.js";
import { PLAN_SCHEMA_VERSION } from "./runtime-info.js";
import { planAuditFields, planRevisionOf } from "./revisions.js";
import {
  checkWriteScopeOverlap, errorText, normalizeConstraints, normalizeIntegrateSpec, resolveNodePermission,
} from "./planner-core.js";
import { validateDag } from "./planner-units.js";

export function buildCampaignRecord(state) {
  const { request, options, policy, capacity, spec, topology, campaignId, budgetResult, maxFixRounds, autonomy, topologyDecidedBy, permission, stage } = state;
  return {
    id: campaignId,
    version: 1,
    objective: String(request.objective || "").trim(),
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    status: "planning",
    stage,
    permission,
    owner: request.owner || null,
    singleInterface: request.singleInterface || request.owner || null,
    workspace: request.workspace || null,
    policy,
    budget: budgetResult.budget,
    capacity,
    constraints: normalizeConstraints(request.constraints, { source: request.constraintSource || "human" }),
    taskSpec: spec,
    topology,
    profile: null,
    nodes: [],
    units: [],
    approvals: [],
    gates: {},
    ledger: { head: null },
    scorecard: null,
    plan: {
      source: request.planSource || "explicit",
      unitCount: Array.isArray(state.unitSpecs) ? state.unitSpecs.length : 0,
      revision: null,
      independentUnits: 0,
      order: [],
      // Agent 表态（含被校验拒绝的）记 "agent"；规则兜底记 "rule"。topologySource 同义别名。
      topologyDecidedBy,
      topologySource: topologyDecidedBy,
    },
    notes: [],
    requestSnapshot: {
      objective: String(request.objective || ""),
      workspace: request.workspace || null,
      stage,
      permission,
      taskSpec: spec,
      policy,
      plan: { unitCount: Array.isArray(state.unitSpecs) ? state.unitSpecs.length : 0 },
    },
    canaryDone: false,
    humanApproved: false,
    approvals: [],
    policyVersion: options.policyVersion || "v2",
    // W67 B1：有限自动修复轮次。旧快照缺这两个字段时引擎/投影按 0 / [] 处理（不追溯）。
    maxFixRounds,
    fixRounds: [],
    currentFixRound: 0,
    // ---- 自主推进 + 监工交互（用户 2026-12-13 口径） ----------------------
    autonomy,
    supervisor: normalizeSupervisor(request.supervisor),
    approvalPlan: (() => {
      const risk = spec.risk;
      // r2/r3 不再有 self：auto/guided 一律 defer 等人类，strict 保留 ask；绝不预置自决放行。
      return { r2: riskDisposition("r2", autonomy), r3: riskDisposition("r3", autonomy), risk };
    })(),
    questions: [],
    reports: [],
    deferredUnits: [],
    lastProgressAt: Date.now(),
    stallReports: 0,
    awaitingReason: null,
    errors: [],
  };
}

export function applyPlanAudit(state, campaign) {
  if (state.autoFamilyIndependenceDisabled) {
    campaign.notes.push(
      `catalog 只有 ${state.availableFamilies} 个可用模型家族（已排除 Kimi）：不足 2 个非 Kimi family，自动降级为独立上下文验收并关闭 requiresIndependentFamily`,
    );
  }
  if (state.riskRaisedByUnits) {
    campaign.notes.push(
      `有效风险 ${state.unitRisk.risk} 来自单元声明（${state.unitRisk.unitReasons.join("；")}）：`
      + `taskSpec.risk ${state.declaredSpecRisk} → ${state.unitRisk.risk}，拓扑/审批/阶段门按 ${state.unitRisk.risk} 处理`,
    );
  }
  // ---- W71 审计物化（只在新计划或带 preset 的计划上出现；旧快照/旧请求哈希不受影响）------
  if (state.presetRequested) {
    campaign.plan.preset = {
      id: state.presetResult && state.presetResult.id != null ? state.presetResult.id : (typeof state.presetRaw === "string" ? state.presetRaw : String(state.presetRaw)),
      version: PRESET_VERSION,
      applied: state.presetOk ? { ...state.presetResult.applied, sources: { ...state.presetResult.sources } } : {},
      ...(state.presetOk ? {} : { valid: false }),
      ...(state.presetOk ? { requestedN: state.presetResult.requestedN, plannedN: state.presetResult.n } : {}),
    };
  }
  if (state.defaultsVersion) campaign.plan.defaultsVersion = state.defaultsVersion;
  if (state.newSemantics) {
    // 规范字段落进 plan（additive）：plan.topology/capacity/policy/verify/verifyPrompt/maxFixRounds
    // 与 campaign.topology/capacity/policy/maxFixRounds 同值；旧快照不补写，哈希/语义不变。
    campaign.plan.topology = state.topology;
    campaign.plan.capacity = { ...state.capacity };
    campaign.plan.policy = { ...state.policy };
    campaign.plan.verify = state.verifyRaw === true ? true : (state.verifyRaw === false ? false : undefined);
    campaign.plan.verifyPrompt = state.verifyPromptText;
    campaign.plan.maxFixRounds = state.maxFixRounds;
    campaign.verify = state.verifyRequested ? true : (state.verifyDeclined ? false : null);
    const canaryRequested = state.policy.canary !== false;
    const canaryUnitCount = state.unitResult.units.slice(0, state.spec.units).length || state.unitInput.length;
    campaign.plan.canary = {
      requested: canaryRequested,
      effective: canaryRequested && canaryUnitCount > 1,
      reason: !canaryRequested ? "disabled_by_policy" : (canaryUnitCount > 1 ? "multi_unit" : "single_unit"),
    };
    campaign.plan.defaultsApplied = state.defaultsApplied;
    campaign.plan.maxFixRoundsSource = state.maxFixRoundsSource;
    campaign.plan.schemaVersion = PLAN_SCHEMA_VERSION;
  }
  if (state.warnings.length) campaign.plan.warnings = [...state.warnings];
  // 预算由 W70-3 freezeBudget 在计划期一次校验并冻结到 campaign.budget；
  // 不再保留 W71 早期 WIP 的 raw plan.budget 透传覆盖，避免绕过正数校验/硬护栏。
  // W71 审计字段：只把已校验的冻结结果独立快照进 plan.budget（参与 plan revision），
  // 非法输入不落 plan.budget；独立副本避免运行期 campaign.budget.frozenAt 推进污染 revision。
  if (state.budgetResult.ok && state.budgetResult.budget) campaign.plan.budget = { ...state.budgetResult.budget };
}

export function buildPlanUnitNodes(state, campaign) {
  const unitNodes = [];
  const unitIds = [];
  const unitScopePaths = [];
  state.unitResult.units.slice(0, state.spec.units).forEach((unit, index) => {
    const id = unit.id || `u${index + 1}`;
    unitIds.push(id);
    unitScopePaths.push(unit.writeScopePaths || []);
    unitNodes.push({
      id,
      kind: "unit",
      phaseId: "p1",
      title: unit.title || `单元 ${index + 1}`,
      taskText: unit.prompt || "",
      writeScope: unit.writeScope,
      risk: unit.risk ?? null,
      reversible: unit.reversible ?? null,
      capabilities: Array.isArray(unit.capabilities) ? unit.capabilities : [],
      prompt: "",
      deps: [],
      status: "pending",
      sessionId: null,
      sessionMode: state.policy.nodeMode,
      model: null,
      modelReason: null,
      modelSource: null,
      // Agent 的显式模型偏好（unit.model；缺省回落 plan.model，见选型段）。null = 未指定。
      modelPreference: unit.model ?? null,
      tokens: { input: 0, output: 0 },
      attempts: 0,
      result: null,
      evidence: [],
      acceptance: null,
      writeMode: state.spec.writeMode,
      permission: resolveNodePermission("unit", unit, state.permission, state.errors),
      teamRole: unit.role === "lead" ? "lead" : null,
      teamSize: unit.role === "lead" && Number.isInteger(unit.teamSize) ? unit.teamSize : null,
    });
  });
  campaign.nodes.push(...unitNodes);
  state.unitNodes = unitNodes;
  state.unitIds = unitIds;
  state.unitScopePaths = unitScopePaths;
}

export function applyPlanUnitDependencies(state) {
  const { unitNodes, unitResult, spec, topology } = state;
  const sequential = ["serialWorkflow", "smallCell"].includes(topology)
    || spec.coupling === "producerConsumer" || spec.coupling === "reciprocal";
  if (sequential) {
    for (let i = 1; i < unitNodes.length; i += 1) unitNodes[i].deps = [unitNodes[i - 1].id];
    unitNodes[0].deps = [];
  } else {
    unitNodes.forEach((node, i) => {
      node.deps = (unitResult.units[i]?.dependsOn || []).slice();
    });
  }
}

export function validatePlanUnitDag(state, campaign) {
  // DAG 校验以「最终写入节点的 deps」为准（sequential 链也一起验），
  // 任何非法依赖、环、越界都在计划期报错，让 campaign 进入 blocked。
  const unitNodes = state.unitNodes;
  const unitDag = unitNodes.length
    ? validateDag(unitNodes)
    : { ok: false, errors: [], order: [], independentUnits: 0, cycles: [] };
  state.errors.push(...unitDag.errors);
  state.errors.push(...checkWriteScopeOverlap(unitNodes, state.unitScopePaths, { sharedQueueRoot: state.request?.taskEntry?.queue === true }));
  campaign.plan.independentUnits = unitDag.independentUnits;
  campaign.plan.order = unitDag.order.slice();
  if (unitDag.ok && unitDag.independentUnits < state.spec.independentUnits) {
    campaign.notes.push(
      `taskSpec.independentUnits=${state.spec.independentUnits} 大于 DAG 拓扑层宽 ${unitDag.independentUnits}；`
      + "并行度按实际依赖计算，拓扑选择仍按声明的 TaskSpec。",
    );
  }
  state.unitDag = unitDag;
}

export function appendIntegrateNode(state, campaign) {
  // 集成阶段由 lead（监工）显式决定：只有 plan.integrate 给了要求才建节点，
  // 不再按单元数/拓扑自动加（「不管什么任务都固定加集成」不是治理口径）。
  const integrateSpec = normalizeIntegrateSpec(state.request.plan?.integrate, state.errors);
  const needsIntegrate = Boolean(integrateSpec);
  if (needsIntegrate) {
    campaign.nodes.push({
      id: "integrate",
      kind: "integrate",
      phaseId: "p2",
      title: integrateSpec?.title || "集成上游产物",
      taskText: integrateSpec?.prompt || "",
      deps: state.unitIds.slice(),
      status: "pending",
      permission: resolveNodePermission("integrate", null, state.permission, state.errors),
      sessionId: null,
      sessionMode: state.policy.nodeMode,
      model: null,
      modelReason: null,
      modelSource: null,
      tokens: { input: 0, output: 0 },
      attempts: 0,
      result: null,
      evidence: [],
    });
  }
  const integrateNode = campaign.nodes.find((n) => n.kind === "integrate");
  state.integrateSpec = integrateSpec;
  state.integrateNode = integrateNode;
}

function appendCellNode(state, campaign) {
  let verifyDeps = state.integrateNode ? ["integrate"] : state.unitIds.slice();
  const verifyVerifies = state.unitIds.slice();
  // SmallCell（L3 小组 / 细胞机制）：组长节点汇总子单元 → 组接受后才能进入独立验收。
  if (state.topology === "smallCell" && state.unitNodes.length > 1) {
    campaign.nodes.push({
      id: "cell1",
      kind: "cell",
      phaseId: "p1b",
      title: "小组结论（细胞聚合）",
      taskText: "汇总组内单元产物，给出组结论与证据；核对每个成员是否真的完成。",
      deps: state.unitIds.slice(),
      verifies: state.unitIds.slice(),
      status: "pending",
      permission: state.permission,
      sessionId: null,
      sessionMode: state.policy.nodeMode,
      model: null,
      modelReason: null,
      tokens: { input: 0, output: 0 },
      attempts: 0,
      result: null,
      evidence: [],
    });
    verifyDeps = ["cell1"];
  }
  return { verifyDeps, verifyVerifies };
}

function appendVerifyNodes(state, campaign, verifyDeps, verifyVerifies) {
  // 只有 lead 明确要验收才建验收节点（见上方 verifyRequested/verifyDeclined 说明）。
  if (state.verifyRequested) campaign.nodes.push({
    id: "verify",
    kind: "verify",
    phaseId: "p3",
    title: "独立验收",
    taskText: [
      state.request.plan?.verifyPrompt || "",
      ...(normalizeConstraints(state.request.constraints).length
        ? ["软约束核对清单（逐条判定，任一 not-ok 即 pass=false）：", ...normalizeConstraints(state.request.constraints).map((c, i) => `- C${i + 1} ${c.text}`)]
        : []),
    ].filter(Boolean).join("\n"),
    deps: verifyDeps,
    verifies: verifyVerifies,
    status: "pending",
    permission: "readonly",
    sessionId: null,
    sessionMode: "session",
    model: null,
    modelReason: null,
    tokens: { input: 0, output: 0 },
    attempts: 0,
    result: null,
    evidence: [],
  });
  if (state.verifyRequested && (state.policy.attention === "decision" || state.spec.risk === "r2" || state.spec.risk === "r3")) {
    campaign.nodes.push({
      id: "audit",
      kind: "audit",
      phaseId: "p4",
      title: "独立审计（MissionComplete 口径）",
      taskText: "",
      deps: ["verify"],
      verifies: verifyVerifies,
      status: "pending",
      permission: "readonly",
      sessionId: null,
      sessionMode: "session",
      model: null,
      modelReason: null,
      tokens: { input: 0, output: 0 },
      attempts: 0,
      result: null,
      evidence: [],
    });
  }
}

export function appendSupportNodes(state, campaign) {
  const { verifyDeps, verifyVerifies } = appendCellNode(state, campaign);
  appendVerifyNodes(state, campaign, verifyDeps, verifyVerifies);
}

export function computePlanRevision(state, campaign) {
  // ---- 计划 revision（复用 revisions.planRevisionOf，不复制公式） ----------
  if (!state.unitNodes.length) {
    campaign.plan.revision = null;
    campaign.planRevision = null;
    return;
  }
  try {
    campaign.plan.revision = planRevisionOf({
      units: state.unitNodes.map((node, index) => ({
        id: node.id,
        title: node.title,
        prompt: node.taskText,
        dependsOn: node.deps.slice(),
        writeScope: state.unitScopePaths[index] || [],
        risk: node.risk ?? null,
        reversible: node.reversible ?? null,
        capabilities: node.capabilities || [],
      })),
      integrate: state.integrateSpec,
      verifyPrompt: typeof state.request.plan?.verifyPrompt === "string" ? state.request.plan.verifyPrompt : "",
      topology: state.topology,
      policyVersion: campaign.policyVersion,
      // W71：审计物化字段（preset/defaultsVersion/canary/defaultsApplied/maxFixRoundsSource/
      // schemaVersion/budget + 规范 capacity/policy/verify/maxFixRounds）纳入 plan revision；
      // 旧计划这些字段都不存在 → 不产生任何键，哈希与旧版一致。
      ...planAuditFields(campaign.plan),
    });
    campaign.planRevision = campaign.plan.revision;
  } catch (error) {
    state.errors.push(`planRevision: ${errorText(error)}`);
    campaign.plan.revision = null;
    campaign.planRevision = null;
  }
}
