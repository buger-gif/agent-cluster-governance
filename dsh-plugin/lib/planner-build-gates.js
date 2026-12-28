/**
 * planner-build-gates.js — buildPlan 的收尾门禁：G0/G1/G2、verification 模式、状态与返回。
 */
import { STAGES, assessStageGate, effectiveK } from "./contracts.js";
import { check, gate } from "./planner-core.js";

export function completePlanGates(state, campaign) {
  // ---- G0 / G1 / G2 ------------------------------------------------------
  const g0 = gate("G0", [
    check("objective", campaign.objective.length > 0, campaign.objective),
    check("workspace", !!campaign.workspace?.path, campaign.workspace?.path || "missing"),
    check("single interface", !!campaign.singleInterface?.sessionId, campaign.singleInterface?.sessionId || "missing"),
    check("stage", STAGES.includes(state.stage), state.stage),
    check("capacity", effectiveK(state.capacity) > 0, JSON.stringify(state.capacity)),
  ]);
  // R3 的人类审批是「启动时强制门」（engine.launch 生成 approval request），
  // 计划阶段只校验阶段阶梯与审批机制存在，不要求此刻已经拿到 grant。
  const stageGate = assessStageGate(state.stage, state.spec, { approvalForR3: true });
  const allModels = campaign.nodes.every((n) => n.model && n.model.model);
  const g1 = gate("G1", [
    check("taskSpec", state.normalized.ok, state.normalized.errors.join("；")),
    check("models selected", allModels, allModels ? `${campaign.nodes.length} nodes` : "some node has no eligible model"),
    check("profile", state.profileErrors.length === 0, state.profileErrors.join("；")),
    check("units denominator", campaign.units.length === state.spec.units, `${campaign.units.length}/${state.spec.units}`),
    check("DAG", state.unitNodes.length > 0 && state.unitDag.ok, state.unitDag.errors.join("；") || state.unitDag.order.join(" → ")),
    check(
      "plan revision",
      typeof campaign.plan.revision === "string" && campaign.plan.revision.startsWith("pr_"),
      campaign.plan.revision || "missing",
    ),
    check("stage gate", stageGate.ok, stageGate.errors.join("；")),
    check("errors empty", state.errors.length === 0, state.errors.join("；")),
  ]);
  const g2 = gate("G2", [
    check(
      "canary",
      state.unitNodes.length > 1 ? state.policy.canary === true : true,
      state.unitNodes.length > 1 && state.policy.canary !== true
        ? `${String(state.policy.canary)}（多单元必须 policy.canary:true：首单元探针完成后自动放量；不要拆单绕过——拆成多个单单元 campaign 只会失去批量并行与统一验收）`
        : String(state.policy.canary),
    ),
    check("capacity reserved", state.capacity.execute > 0 && state.capacity.verify > 0, JSON.stringify(state.capacity)),
    check("human attention", ["dashboard", "digest", "decision", "p0"].includes(state.policy.attention), state.policy.attention),
  ]);
  campaign.verification = {
    ...state.verification,
    // 验收归属：independent=lead 要了独立验收节点；lead-self=仅声明未验证（不得交付/验收）；
    // unspecified=lead 未表态，收口停在「待验收」，插件不静默替 lead 决定。
    mode: state.verifyRequested ? "independent" : (state.verifyDeclined ? "lead-self" : "unspecified"),
    decidedBy: "lead",
  };
  campaign.gates = { G0: g0, G1: g1, G2: g2 };
  const gateErrors = [g0, g1, g2]
    .flatMap((g) => g.checks.filter((c) => !c.ok).map((c) => `${c.name}: ${c.detail}`));
  campaign.errors = [...state.errors, ...state.profileErrors, ...gateErrors];
  campaign.status = g0.ok && g1.ok && g2.ok ? "planned" : "blocked"; campaign.awaitingRedeliveries = 0; campaign.awaitingReportAt = null;
  if (!campaign.status || campaign.status === "blocked") {
    campaign.blockedReason = campaign.errors.join("；") || "plan gate failed";
  }
  campaign.mission = { complete: false };
  return { campaign, ok: campaign.status === "planned", errors: campaign.errors, warnings: state.warnings };
}
