/**
 * planner.js — 把「一句话目标」变成可执行的 campaign 计划（确定性部分）。
 *
 * 拆任务、写子任务提示词是 agent（orchestrator/planner 会话）的判断；
 * 这里只做：对照 TaskSpec 归一化 → 按拓扑铺节点与依赖 → 选模型 → 校验 Profile
 * → 过 G0/G1/G2 门。任何一条不过就 blocked，不猜、不降级。
 *
 * 本文件保留公开 API 与薄编排；确定性纯 helper 在同目录：
 * - planner-core.js           常量与共享纯 helper（归一化/风险/权限/模型需求/约束）
 * - planner-units.js          单元规格归一化与 DAG 校验
 * - planner-build-inputs.js   buildPlan 输入阶段（默认值/预设/policy/单元/风险/拓扑/verify）
 * - planner-build-campaign.js buildPlan campaign 物化（记录/节点/依赖/审计/revision）
 * - planner-build-models.js   buildPlan 选型、Profile、提示词与验收单元
 * - planner-build-gates.js    buildPlan 门禁与收尾
 */
import {
  AUTONOMY_MODES, CAPABILITIES, PERMISSIONS, STAGES,
  defaultPermission, effectiveK, missionComplete,
  normalizePermission, normalizeTaskSpec,
} from "./contracts.js";
import { campaignResultPromptLines, verifierResultPromptLines } from "./result-prompt-contract.js";
import {
  applyRiskDefault, autonomyError, declaredAutonomy, effectiveRiskOf, isPlainObject, isNonEmptyString,
  isWriteTaskRequest, normalizePlanCapacity, normalizePlanPolicy, normalizeIntegrateSpec, scopePathsOf,
  unitRiskStageError, writeModeRequirement, checkWriteScopeOverlap,
} from "./planner-core.js";
import { normalizeUnitSpecs, validateDag } from "./planner-units.js";
import {
  createBuildPlanState, preparePlanDefaults, resolvePlanEnvelope, normalizePlanTaskAndUnits,
  validatePlanLeadCapacity, resolvePlanRiskAndPermission, resolvePlanTopology, resolvePlanVerifyFlags,
  resolvePlanFixRounds, buildPlanDefaultsApplied,
} from "./planner-build-inputs.js";
import {
  buildCampaignRecord, applyPlanAudit, buildPlanUnitNodes, applyPlanUnitDependencies,
  validatePlanUnitDag, appendIntegrateNode, appendSupportNodes, computePlanRevision,
} from "./planner-build-campaign.js";
import {
  prepareModelSelection, assignProducerModels, assignVerifierModels, applyPlanProfile,
  applyPlanPromptsAndUnits,
} from "./planner-build-models.js";
import { completePlanGates } from "./planner-build-gates.js";

export {
  DEFAULT_POLICY, NEW_DEFAULT_CAPACITY, LEGACY_DEFAULT_CAPACITY, DEFAULT_CAPACITY,
  NEW_DEFAULT_MAX_PARALLEL, MAX_PLAN_UNITS, UNIT_LIMITS,
  newCampaignId, normalizeConstraints, isKimiModel,
} from "./planner-core.js";
export { normalizeUnitSpecs, validateDag } from "./planner-units.js";

/**
 * 启动前置检查：创建任何节点/会话前，把必填项、policy、capacity、taskSpec、
 * 显式 units 的 DAG 与 writeScope 冲突一次性说清楚（不猜、不静默修正）。
 * @returns {{ok:boolean, errors:string[], notes:string[]}}
 */
function addPreflightBasicErrors(request, errors, notes) {
  if (!isNonEmptyString(request.objective)) errors.push("objective 不能为空");
  const workspacePath = isPlainObject(request.workspace) ? request.workspace.path : request.workspacePath;
  if (!isNonEmptyString(workspacePath)) errors.push("workspace.path 不能为空（未指定工作区，fail-closed）");
  if (!isNonEmptyString(request.singleInterface?.sessionId)) {
    errors.push("singleInterface.sessionId 不能为空（只有 S4 单点对话接口能代表人类入口）");
  }
  if (request.stage === undefined || request.stage === null) {
    notes.push("未指定 stage：按 S1（只读影子）处理");
  } else if (!STAGES.includes(request.stage)) {
    errors.push(`未知 stage ${JSON.stringify(request.stage)}（只允许 ${STAGES.join("/")}）`);
  }
  // 显式给出的非法 autonomy 必须报错，不能静默回退 auto（否则会盖过 policy.autonomy:"strict"）。
  const explicitAutonomy = declaredAutonomy(request);
  if (explicitAutonomy !== null && !AUTONOMY_MODES.includes(explicitAutonomy)) {
    errors.push(autonomyError(explicitAutonomy));
  }
}

function preflightPolicyCapacity(request, options, errors, notes) {
  const capacity = normalizePlanCapacity(request.capacity, errors);
  if (effectiveK(capacity) <= 0) {
    errors.push(`capacity 四项不可能同时为 0（effectiveK=0，无可用执行槽位）：${JSON.stringify(capacity)}`);
  }
  if (request.policy === undefined || request.policy === null) {
    notes.push("未指定 policy：使用安全默认值");
  } else {
    const policyErrors = [];
    normalizePlanPolicy(request.policy, policyErrors);
    errors.push(...policyErrors.map((text) => `policy: ${text}`));
  }
  if (options.policy !== undefined && options.policy !== null) {
    const configErrors = [];
    normalizePlanPolicy(options.policy, configErrors);
    errors.push(...configErrors.map((text) => `config policy: ${text}`));
  }
}

function resolvePreflightPermission(request, effectiveStage, specOutcome, errors) {
  const rawPermission = request.permission;
  let explicitPermission = null;
  if (rawPermission !== undefined && rawPermission !== null && rawPermission !== "") {
    explicitPermission = normalizePermission(rawPermission);
    if (!explicitPermission) {
      errors.push(`permission 未知 ${JSON.stringify(rawPermission)}（只允许 ${PERMISSIONS.join("/")}）`);
    } else if (explicitPermission === "full" && !["S3", "S4"].includes(effectiveStage)) {
      errors.push(`permission full 仅允许 S3/S4（当前 ${effectiveStage}）`);
      explicitPermission = null;
    }
  }
  return explicitPermission || defaultPermission({
    stage: effectiveStage,
    writeMode: specOutcome.ok ? specOutcome.spec.writeMode : request.taskSpec?.writeMode,
  });
}

function resolvePreflightUnits(request, specOutcome, errors, notes) {
  const taskUnits = specOutcome.ok ? specOutcome.spec.units : null;
  let units = [];
  if (request.plan && request.plan.units !== undefined && request.plan.units !== null) {
    if (!Array.isArray(request.plan.units)) {
      errors.push("plan.units 必须是数组");
    } else {
      units = request.plan.units;
    }
  }
  let normalizedUnits = [];
  if (units.length) {
    const normalized = normalizeUnitSpecs(units, { count: taskUnits ?? undefined });
    errors.push(...normalized.errors);
    notes.push(...normalized.notes);
    if (normalized.ok && normalized.units.length) {
      normalizedUnits = normalized.units;
      const dag = validateDag(normalized.units);
      errors.push(...dag.errors);
      notes.push(`DAG 拓扑序：${dag.order.join(" → ")}（拓扑层宽 ${dag.independentUnits}）`);
      errors.push(...checkWriteScopeOverlap(
        normalized.units.map((unit) => ({ id: unit.id, deps: unit.dependsOn })),
        normalized.units.map((unit) => unit.writeScopePaths),
        { sharedQueueRoot: request?.taskEntry?.queue === true },
      ));
    }
  } else if (request.plan?.auto !== false) {
    notes.push("未提供显式 units：由规划会话拆解；拆解失败按单单元收敛（不会得到空计划）");
  }
  return { units, normalizedUnits };
}

function preflightRiskErrors(request, { effectiveStage, permission, units, normalizedUnits, spec }, errors) {
  // 缺省 risk 的 fail-closed 判定：写任务（显式写模式/阶梯/permission/writeScope）必须
  // 显式声明风险，服务端不做默认推断；纯只读任务仍默认 r1（不破坏只读用法）。
  // 有效风险：单元自己声明的 r3 / 不可逆同样触发阶段门（不只看 taskSpec.risk）。
  const writeTask = isWriteTaskRequest({ writeMode: spec.writeMode, stage: effectiveStage, permission, units });
  const writeModeError = writeModeRequirement({
    writeMode: request.writeMode ?? request.taskSpec?.writeMode,
    permission,
    units,
  });
  if (writeModeError) errors.push(writeModeError);
  applyRiskDefault(spec, writeTask, errors);
  const effective = effectiveRiskOf(spec.risk, normalizedUnits);
  if (effective.risk === "r3" && effectiveStage !== "S4" && effective.unitTriggers.length) {
    errors.push(unitRiskStageError(effective, effectiveStage));
  }
}

export function preflightRequest(request, options = {}) {
  const errors = [];
  const notes = [];
  if (!isPlainObject(request)) return { ok: false, errors: ["request 必须是普通对象"], notes };
  addPreflightBasicErrors(request, errors, notes);
  preflightPolicyCapacity(request, options, errors, notes);
  const specOutcome = normalizeTaskSpec(request.taskSpec || {});
  if (!specOutcome.ok) errors.push(...specOutcome.errors.map((text) => `taskSpec: ${text}`));
  const effectiveStage = STAGES.includes(request.stage) ? request.stage : "S1";
  const permission = resolvePreflightPermission(request, effectiveStage, specOutcome, errors);
  const { units, normalizedUnits } = resolvePreflightUnits(request, specOutcome, errors, notes);
  if (specOutcome.ok) preflightRiskErrors(request, { effectiveStage, permission, units, normalizedUnits, spec: specOutcome.spec }, errors);
  const uniqueErrors = [...new Set(errors)];
  return { ok: uniqueErrors.length === 0, errors: uniqueErrors, notes, permission };
}

/**
 * 计划的稳定摘要（展示/对比/验收口径）：只含计划语义字段，
 * writeScope 统一成字符串数组，缺省值固定，便于跨来源比较。
 */
export function planContract(plan) {
  const nodes = Array.isArray(plan?.nodes) ? plan.nodes : [];
  const rawUnits = Array.isArray(plan?.units) ? plan.units : [];
  const unitInputs = nodes.length ? nodes.filter((node) => (node?.kind || "unit") === "unit") : rawUnits;
  const units = unitInputs.map((unit, index) => {
    const deps = Array.isArray(unit?.dependsOn) ? unit.dependsOn : (Array.isArray(unit?.deps) ? unit.deps : []);
    return {
      id: String(unit?.id || `u${index + 1}`),
      title: String(unit?.title || ""),
      deps: deps.map(String),
      writeScope: scopePathsOf(unit?.writeScope),
      risk: unit?.risk === undefined || unit?.risk === null ? null : String(unit.risk),
      reversible: unit?.reversible === true ? true : unit?.reversible === false ? false : null,
      capabilities: Array.isArray(unit?.capabilities) ? unit.capabilities.map(String) : [],
    };
  });
  const integrateNode = nodes.find((node) => node?.kind === "integrate");
  const integrate = integrateNode
    ? {
      id: String(integrateNode.id || "integrate"),
      title: String(integrateNode.title || ""),
      deps: Array.isArray(integrateNode.deps) ? integrateNode.deps.map(String) : [],
    }
    : (plan?.integrate ?? null);
  return {
    units,
    integrate,
    verifyPrompt: typeof plan?.verifyPrompt === "string" ? plan.verifyPrompt : "",
    planRevision: plan?.planRevision ?? plan?.plan?.revision ?? null,
  };
}

/**
 * 节点提示词：只给任务、边界、上游证据与唯一结果格式。
 * 价值观改由各角色 prompt.context 分层注入；红线由沙箱与工具硬闸门执行，手册不再全文拼接进正文。
 * manualText/values/standingRules 参数保留签名兼容但不拼入正文。
 */
function nodeLeadLines(node) {
  return [
    "你是本单元的受管 lead：通过原生 subagent 工具直接委派一阶成员（无需注册任何工具，插件自动归属与计量）。",
    `最多直接委派 ${Number.isInteger(node.teamSize) ? node.teamSize : 0} 名一阶成员；成员不能再派或调用治理工具。`,
    "成员交付只是子任务材料，不由成员充当独立验收；你必须亲自核验整合，并产出完整可验收结果与证据；你的单元结果不是最终验收，最终接受只由真人或明确关口决定，不由你自签。",
    "尽量一次并行派完，不要超过上限；成员 prompt 只写子任务与输入指针；本队工作用 cluster_task 的 list/view/report 只读查看与汇报（不领池/交割/停止任务），跨队协调用 cluster_peers/cluster_peer_send。",
  ];
}
function nodeObjectiveAndTitleLines(campaign, node) {
  const lines = [];
  // 0047 G10：同一 goal 不在 campaign 目标/阶段任务/具体工作里重复；taskText 已含完整
  // objective 时省略目标行，title 只是 goal 截断/前 80 字时省略阶段任务行。
  const objectiveText = typeof campaign?.objective === "string" ? campaign.objective.trim() : "";
  const taskText = typeof node.taskText === "string" ? node.taskText : "";
  const titleText = typeof node.title === "string" ? node.title.trim() : "";
  const taskHasObjective = Boolean(objectiveText && taskText && taskText.includes(objectiveText));
  if (objectiveText && !taskHasObjective) lines.push(`campaign 目标：${objectiveText}`);
  const titleCore = titleText.replace(/…$/, "");
  const titleDuplicatesGoal = Boolean(objectiveText && titleCore && (
    titleText === objectiveText
    || titleText === objectiveText.slice(0, 80)
    || (taskHasObjective && objectiveText.startsWith(titleCore))
  ));
  if (titleText && !titleDuplicatesGoal) lines.push(`阶段任务：${titleText}`);
  return lines;
}

function nodeDoneWhenLines(campaign, node) {
  const doneWhenText = node.doneWhen || node.doneWhenText || campaign?.taskEntry?.doneWhen || campaign?.workPlan?.doneWhen || null;
  if (!doneWhenText) return [];
  const text = String(doneWhenText).slice(0, 800);
  const taskText = typeof node.taskText === "string" ? node.taskText : "";
  const alreadyInTask = taskText && (taskText.includes(text) || taskText.includes(text.slice(0, 120)));
  return alreadyInTask ? [] : [`验收标准（doneWhen）：${text}`];
}

function nodeAttemptBoundaryLines(node, attemptRoot) {
  if (!attemptRoot) return [];
  if (node.kind === "verify" || node.kind === "audit") {
    return ["可读边界：只读共享输入 + 上游 producer 当前 attempt 输出 + 自身 attempt 根；只排除同一 unit/producer 已被 superseded 的旧 attempt 产物；跨 attempt 伪造路径一律拒绝。证据可引用上游 producer 当前 attempt 的产物路径，不要求落在自己的 attempt 根。证据路径：文件证据优先写工作区相对路径（工作区内绝对路径会被规范化）；工作区外路径、插件/宿主状态文件与账本不作为证据。"];
  }
  // 0047 G10：删除项目专属硬编码目录（apps/<app>/、work/probes/<app>/ 等），只留通用边界。
  return [
    "attempt 根用途：仅作本次 attempt 的附加工作/交接产物区，不覆盖声明的 writeScope 或任务/项目规则明确指定的路径；声明范围内路径照常使用。",
    "provenance：文件证据必须位于声明 writeScope 或本次 attempt 根/产物 manifest 内；优先写工作区相对路径，工作区外路径与插件/宿主状态文件不作为证据；不得引用自己或其他 unit 已 superseded 的旧 attempt 产物，不得伪造别家 attempt 路径。",
  ];
}

function nodeDepsLines(deps) {
  if (!deps || !deps.length) return [];
  const lines = ["上游节点结果（只读，不要重做）："];
  for (const dep of deps) {
    lines.push(`- ${dep.id}（${dep.title}）：${dep.result?.summary || "无摘要"}`);
    if (dep.result?.evidence?.length) {
      lines.push(`  证据：${dep.result.evidence.map((e) => `${e.type}:${e.ref}`).join("；")}`);
    }
    if (dep.sessionId) lines.push(`  会话：${dep.sessionId}`);
  }
  return lines;
}

function nodeVerifyContextLines(campaign, node) {
  if (node.kind !== "verify" && node.kind !== "audit") return [];
  const units = (Array.isArray(campaign.nodes) ? campaign.nodes : []).filter((item) => item && item.kind === "unit");
  if (!units.length) return [];
  const lines = ["被测/被审单元结果（只读证据，验收必须逐条对照，不能只看 integrate 摘要）："];
  for (const unit of units) {
    const evidence = Array.isArray(unit.result?.evidence) ? unit.result.evidence : [];
    lines.push(`- ${unit.id}（${unit.title}）status=${unit.status}：${unit.result?.summary || "无摘要"}`);
    if (evidence.length) lines.push(`  证据：${evidence.map((e) => `${e.type}:${e.ref}`).join("；")}`);
    if (unit.sessionId) lines.push(`  会话：${unit.sessionId}`);
  }
  return lines;
}

function nodeAuditApprovalLines(campaign, node) {
  if (node.kind !== "audit") return [];
  const approvals = Array.isArray(campaign.approvals) ? campaign.approvals : [];
  if (!approvals.length) return [];
  const lines = ["授权/审批记录（只读；判断人类批复是否留痕时只能依据这里，不能凭猜测）："];
  for (const approval of approvals.slice(-20)) {
    const who = approval.approverKind === "human" || approval.approver === "human"
      ? "人类"
      : (approval.approver || approval.approverKind || "未知");
    lines.push(`- ${approval.requestId || approval.grantId || "?"} action=${approval.action || "?"} state=${approval.state || "?"} approver=${who} scope=${approval.scope || "—"} decidedAt=${approval.decidedAt || "—"}`);
  }
  return lines;
}

function nodeConstraintLines(campaign) {
  if (!Array.isArray(campaign.constraints) || !campaign.constraints.length) return [];
  const lines = ["软约束（人类/监工在运行中补充，逐条对照：不满足要在结论里指出）："];
  for (const constraint of campaign.constraints) lines.push(`- [${constraint.source}] ${constraint.text}`);
  return lines;
}

function nodeKindLines(node) {
  const lines = [];
  if (node.kind === "verify") {
    lines.push("证据 provenance：引用上游文件产物时保留其 producerAttemptId（取上游当前 attempt）；若路径不在上游声明 writeScope 内且不在其产物 manifest 内，则只能来自 attempt 根/只读共享输入，否则判不通过。");
    lines.push("验收效率：若交办 doneWhen 已给出明确可执行的校验命令/断言，优先亲自运行该命令核对退出码与关键产物并写入 checks 证据；不要重做生产探索或扩大无关检查面，开放式标准仍需独立判断。");
    lines.push(`需要判定的单元：${(node.verifies || []).join(", ") || node.deps.join(", ")}`);
  }
  if (node.kind === "audit") {
    lines.push("你是独立审计者：按 MissionComplete 口径检查分母是否全部验收、证据是否齐全。只读核对，不修改产物、不代签；最终接受不由你决定。");
  }
  if (node.kind === "integrate") {
    lines.push("你是集成者：把上游产物合成一个可交付结果，冲突要显式说明；不自行验收、不代签，最终接受不由你决定。");
  }
  if (node.kind === "cell") {
    lines.push("你是小组（cell）组长：汇总组内单元产物产出组结论，核对成员是否真的完成，冲突显式列出。");
    lines.push(`组内单元：${(node.verifies || node.deps || []).join(", ")}`);
    lines.push("小组接受条件：子单元全部验收通过、组结论与证据齐全；任一项不满足输出 groupAccepted=false；组结果不是最终验收，不替代 verifier/真人，不代签。");
  }
  return lines;
}

function nodeResultContractLines(node) {
  if (node.kind === "verify") {
    return [...verifierResultPromptLines({ campaign: true })];
  }
  const lines = [...campaignResultPromptLines(node.kind)];
  if (node.kind === "audit") lines.push("audit 结果 JSON 还须包含布尔字段 pass（审计通过为 true，不通过为 false）。");
  return lines;
}

export function nodePrompt({ campaign, node, deps, manualText: _manualText, values: _values, standingRules: _standingRules }) {
  const lines = [];
  lines.push(`你是 agent-cluster 派出的执行节点 ${node.id}（kind=${node.kind}）。`);
  // W70-1：attemptId 由引擎在构建 prompt 前分配；模板注入同一 attemptId 与 attempt 根边界。
  const attemptId = typeof node.attemptId === "string" && node.attemptId ? node.attemptId : null;
  const campaignId = campaign?.id || "campaign";
  const attemptRoot = attemptId ? `work/attempts/${String(campaignId).replace(/[^a-zA-Z0-9._-]/g, "_")}/${String(node.id).replace(/[^a-zA-Z0-9._-]/g, "_")}/${attemptId}` : null;
  if (attemptId) lines.push(`本次 attemptId：${attemptId}${attemptRoot ? ` · attempt 根：${attemptRoot}/` : ""}。请在结果证据里带 producerAttemptId=${attemptId}。`);
  if (node.kind === "unit" && node.teamRole === "lead") lines.push(...nodeLeadLines(node));
  if (node.kind === "unit" && node.teamRole !== "lead") lines.push("你是受管执行单元：只做本单元并交付真实产物与证据；不自验、不派工、不代签、不对外承诺；结果不是最终验收，由插件或真人按现行流程复核与接受。");
  lines.push(...nodeObjectiveAndTitleLines(campaign, node));
  lines.push(...nodeDoneWhenLines(campaign, node));
  if (node.writeScope) lines.push(`写入范围（只许改这里）：${node.writeScope}`);
  lines.push(...nodeAttemptBoundaryLines(node, attemptRoot));
  if (node.taskText) lines.push(`具体工作：\n${node.taskText}`);
  lines.push(...nodeDepsLines(deps));
  lines.push(...nodeVerifyContextLines(campaign, node));
  lines.push(...nodeAuditApprovalLines(campaign, node));
  lines.push(...nodeConstraintLines(campaign));
  lines.push(...nodeKindLines(node));
  lines.push(...nodeResultContractLines(node));
  return lines.join("\n");
}

/**
 * 从模型输出里抽 JSON（W15 review 严格化）。
 * 只接受两种明确形态：
 * (a) 代码围栏块内的完整 JSON 对象（``` 或 ```json；围栏未闭合的截断输出也认）；
 * (b) 整段文本 trim 后就是纯 JSON 对象（以 { 开始、以 } 结束）。
 * 不再用 indexOf("{")/lastIndexOf("}") 从散文或工具输出里截取，避免把正文中出现的
 * JSON 示例误当节点结果；解析不出返回 null。数组等非对象顶层值同样视为无效。
 */
export function parseNodeResult(text) {
  const raw = String(text || "").trim();
  const fenced = [...raw.matchAll(/```(?:json)?\s*([\s\S]*?)(?:```|$)/gi)].map((m) => m[1]);
  const candidates = [raw, ...fenced];
  for (const candidate of candidates) {
    const body = candidate.trim();
    if (!body.startsWith("{") || !body.endsWith("}")) continue;
    try {
      const parsed = JSON.parse(body);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed;
    } catch {
      // 继续试下一个候选
    }
  }
  return null;
}

/**
 * 由请求 + 单元规格铺出完整 campaign。unitSpecs 由调用方（agent）给出：
 * [{title, prompt, writeScope?, capabilities?, dependsOn?, permission?}]
 */
export function buildPlan(request, unitSpecs, catalog, options = {}) {
  const state = createBuildPlanState(request, unitSpecs, catalog, options);
  preparePlanDefaults(state);
  resolvePlanEnvelope(state);
  normalizePlanTaskAndUnits(state);
  validatePlanLeadCapacity(state);
  resolvePlanRiskAndPermission(state);
  resolvePlanTopology(state);
  resolvePlanVerifyFlags(state);
  resolvePlanFixRounds(state);
  buildPlanDefaultsApplied(state);
  const campaign = buildCampaignRecord(state);
  applyPlanAudit(state, campaign);
  buildPlanUnitNodes(state, campaign);
  applyPlanUnitDependencies(state);
  validatePlanUnitDag(state, campaign);
  appendIntegrateNode(state, campaign);
  appendSupportNodes(state, campaign);
  computePlanRevision(state, campaign);
  prepareModelSelection(state);
  assignProducerModels(state, campaign);
  assignVerifierModels(state, campaign);
  applyPlanProfile(state, campaign);
  applyPlanPromptsAndUnits(state, campaign, nodePrompt);
  return completePlanGates(state, campaign);
}

/** 拆任务提示词（交给 planner 会话；插件不自己拆）。 */
export function decomposePrompt(request) {
  const specHint = request.taskSpec ? `已知任务规格（可修正）：${JSON.stringify(request.taskSpec)}` : "未给任务规格，请自己判断";
  return [
    "你是 agent-cluster 的规划者。把用户目标拆成可独立执行、可独立验收的单元，供集群执行。",
    `用户目标：${request.objective}`,
    ...(request.doneWhen ? [`验收标准（doneWhen）：${String(request.doneWhen).slice(0, 800)}`] : []),
    specHint,
    `工作区：${request.workspace?.path || "(未指定)"}`,
    "约束：",
    "- 单元数就是真实分母，不许为 0；能并行的才拆多个，有先后依赖就用 dependsOn 标明序号（0 起）。",
    "- 每个单元要能独立验收：写清产出物与验收方式；写任务必须给 writeScope（互不重叠）。",
    "- 不要替人类做 R2/R3 决定；需要审批的点写进 risks。",
    "- 构型（topology）由你按任务形态判断后给出；确需指定模型时写 model（\"provider/model\" 或 {\"provider\":\"...\",\"model\":\"...\"}，单元 model 优先、plan.model 为默认；必须在本机目录且角色允许，否则计划被拒，不会替你换模型）。",
    "- 你只输出计划，不执行任务。",
    "输出一个 ```json 代码块（不要别的格式）：",
    '{"summary":"...","topology":"single|mapReduce|serialWorkflow|dynamicDAG|smallCell|deterministic|eventDriven","model":"provider/model（可选）","units":[{"title":"...","prompt":"...","writeScope":"...","capabilities":["reasoning","coding"],"dependsOn":[0],"model":"provider/model（可选）"}],"integrate":{"title":"...","prompt":"..."},"verifyPrompt":"...","risks":["..."]}',
    "topology 只允许以下七个值（都是节点怎么跑，不是组织层级；禁止输出 iterative/replan/lead/rounds 等不存在的 topology 或字段）：",
    "- single：单单元；多单元计划期会被拒。",
    "- mapReduce：静态 dependsOn 依赖图，同质多单元批量并行（不强制无依赖）；不自动建 reduce/汇总节点，要汇总/复核就在计划里显式给 integrate 或加只读/分区复核单元，写域不得与 worker 重叠。",
    "- serialWorkflow：按数组顺序强制 u1→u2→… 串行（忽略 dependsOn），并发 1；r3 只能用它。",
    "- dynamicDAG：静态异质依赖图的层级并行（按 dependsOn 分层）；不会运行中加节点/改边，也不会自动迭代、自动 replan 或让并行度随结果变。",
    "- smallCell：单元同样强制串链 u1→u2→…、并发 1；>1 单元只追加 cell1 聚合节点，cell1 不是 lead、不会派活。",
    "- eventDriven：只用于持续监听（taskSpec.duration:\"continuous\"）；不自动轮询，普通一次性任务别选它。",
    "- deterministic：纯标签（不建固定流水线，节点仍按 dependsOn 调度），是「只读+机检+低不确定度」时的规则兜底；常规并行任务别依赖兜底，显式给 mapReduce/dynamicDAG。",
    "- 构型与耦合必须一致：显式 topology 为 dynamicDAG/mapReduce/deterministic 时，coupling 不能是 producerConsumer 或 reciprocal（它们会强制 u1→u2→… 串链并覆盖 dependsOn、并发 1，计划期会被拒）；要自由 fan-out 请用 coupling:\"independent\"，确需串联请显式选 topology:\"serialWorkflow\"（reciprocal 配 \"smallCell\"）。",
    "大任务按可独立验收边界拆成少量批次，别把每个文件/应用拆成单单元 campaign；也不要企图用多单元 single 或拆单绕过 canary 检查（多单元必须 canary:true，首单元探针完成后自动放量）。",
  ].join("\n");
}

/**
 * 解析 planner 会话的输出并做结构校验。
 * 关键修复（P0-3）：非法 dependsOn 不再被 filter 静默丢弃 —— 越界/自依赖/重复边
 * 一律进 errors（引擎据此退回单单元），不会被悄悄篡改成另一种计划。
 */
export function parsePlanOutput(text) {
  const parsed = parseNodeResult(text);
  if (!parsed) return { ok: false, errors: ["planner output is not JSON"] };
  const errors = [];
  const rawUnits = Array.isArray(parsed.units) ? parsed.units : [];
  const usable = [];
  for (const [rawIndex, unit] of rawUnits.entries()) {
    if (!unit || typeof unit !== "object") continue;
    if (!String(unit.title || "").trim() || !String(unit.prompt || "").trim()) continue;
    usable.push({ rawIndex, unit });
  }
  if (!usable.length) errors.push("planner produced no usable units");
  const positionOfRaw = new Map(usable.map(({ rawIndex }, position) => [rawIndex, position]));
  const units = usable.map(({ rawIndex, unit }, position) => {
    const id = `u${position + 1}`;
    const dependsOn = [];
    if (unit.dependsOn !== undefined && unit.dependsOn !== null) {
      if (!Array.isArray(unit.dependsOn)) {
        errors.push(`${id}: dependsOn 必须是数组`);
      } else {
        const seen = new Set();
        for (const dep of unit.dependsOn) {
          let target = null;
          if (typeof dep === "number") {
            if (!Number.isInteger(dep) || dep < 0 || dep >= rawUnits.length) {
              errors.push(`${id}: dependsOn 下标 ${JSON.stringify(dep)} 越界（允许 0..${rawUnits.length - 1}）`);
              continue;
            }
            const targetPosition = positionOfRaw.get(dep);
            if (targetPosition === undefined) {
              errors.push(`${id}: dependsOn 下标 ${dep} 引用了不可用单元（缺 title/prompt）`);
              continue;
            }
            if (targetPosition === position) {
              errors.push(`${id}: dependsOn 不能依赖自己`);
              continue;
            }
            target = `u${targetPosition + 1}`;
          } else if (typeof dep === "string") {
            const match = /^u([1-9]\d*)$/.exec(dep.trim());
            const targetPosition = match ? positionOfRaw.get(Number(match[1]) - 1) : undefined;
            if (targetPosition === undefined) {
              errors.push(`${id}: dependsOn 引用不存在的单元 ${JSON.stringify(dep)}`);
              continue;
            }
            if (targetPosition === position) {
              errors.push(`${id}: dependsOn 不能依赖自己`);
              continue;
            }
            target = `u${targetPosition + 1}`;
          } else {
            errors.push(`${id}: dependsOn 只接受单元 id 或 0 起下标`);
            continue;
          }
          if (seen.has(target)) {
            errors.push(`${id}: dependsOn 重复依赖 ${target}`);
            continue;
          }
          seen.add(target);
          dependsOn.push(target);
        }
      }
    }
    return {
      title: String(unit.title).trim().slice(0, 160),
      prompt: String(unit.prompt),
      writeScope: unit.writeScope ? String(unit.writeScope) : null,
      capabilities: Array.isArray(unit.capabilities) ? unit.capabilities.filter((c) => CAPABILITIES.includes(c)) : [],
      dependsOn,
      // 显式模型偏好原样保留，交由 buildPlan 做目录/角色校验（不可用 → blocked，不静默换）。
      model: unit.model === undefined ? null : unit.model,
    };
  });
  return {
    ok: errors.length === 0,
    errors,
    topology: typeof parsed.topology === "string" ? parsed.topology : null,
    model: parsed.model === undefined ? null : parsed.model,
    summary: typeof parsed.summary === "string" ? parsed.summary : "",
    units,
    // 规划会话输出对象是常态；字符串（等价 { prompt }）也接受，避免集成要求被静默丢掉。
    integrate: normalizeIntegrateSpec(parsed.integrate),
    verifyPrompt: typeof parsed.verifyPrompt === "string" ? parsed.verifyPrompt : "",
    risks: Array.isArray(parsed.risks) ? parsed.risks.map(String) : [],
  };
}

/** 进度口径：跑到了哪个门、还差什么，面板和工具共用。 */
export function summarizeCampaign(campaign) {
  if (!campaign) return null;
  const mission = missionComplete(campaign);
  const running = campaign.nodes.filter((n) => n.status === "running").map((n) => n.id);
  const pending = campaign.nodes.filter((n) => n.status === "pending").map((n) => n.id);
  const failed = campaign.nodes.filter((n) => n.status === "failed").map((n) => n.id);
  const awaiting = campaign.nodes.filter((n) => n.status === "awaiting-human").map((n) => n.id);
  return {
    id: campaign.id,
    objective: campaign.objective,
    status: campaign.status,
    stage: campaign.stage,
    permission: campaign.permission || defaultPermission({ stage: campaign.stage, writeMode: campaign.taskSpec?.writeMode }),
    topology: campaign.topology,
    workspace: campaign.workspace?.path || null,
    createdAt: campaign.createdAt,
    updatedAt: campaign.updatedAt,
    units: `${campaign.units.filter((u) => u.status === "accepted").length}/${campaign.units.length}`,
    running,
    pending,
    failed,
    awaiting,
    deferred: campaign.nodes.filter((n) => n.status === "deferred").map((n) => n.id),
    autonomy: campaign.autonomy || "auto",
    supervisor: campaign.supervisor?.sessionId || null,
    openQuestions: (campaign.questions || []).filter((q) => q.state === "open").length,
    reports: (campaign.reports || []).length,
    awaitingReason: campaign.awaitingReason || null,
    missionComplete: mission.ok,
    missing: mission.missing || [],
    gates: Object.fromEntries(Object.entries(campaign.gates || {}).map(([k, v]) => [k, v.ok])),
    tokens: campaign.nodes.reduce((acc, n) => ({
      input: acc.input + (n.tokens?.input || 0),
      output: acc.output + (n.tokens?.output || 0),
    }), { input: 0, output: 0 }),
  };
}

export { missionComplete };
