/**
 * dispatch-lint.js — 派工提示 / 瞬态派工事实 / 容量事实行（纯派生，零 I/O、零状态）。
 *
 * 0015 §4.2 B1/B2/B3：
 * - dispatchLint(campaign)：最多两条纯提示（verify_unspecified / parallel_clamped），缺字段静默。
 * - dispatchFacts(campaign)：列表摘要的瞬态 dispatch 视图（不写摘要、不进 state.json）。
 * - capacityLine(campaign)：cluster_run 回执 / renderCampaign / 开工汇报共用的容量事实行。
 * 这里只读建成后的 campaign/profile/policy/capacity/runtime，不做任何判断改写。
 */

const CAPACITY_KEYS = ["execute", "integrate", "verify", "tool"];
const DESIGN_SERIAL_TOPOLOGIES = new Set(["single", "smallCell", "serialWorkflow"]);
const DESIGN_SERIAL_COUPLINGS = new Set(["reciprocal", "producerConsumer"]);
const VERIFICATION_MODES = new Set(["independent", "lead-self", "unspecified"]);
const DEFAULT_MAX_PARALLEL = 2;

const VERIFY_UNSPECIFIED_MESSAGE =
  "没传 verify：跑完会停在待验收，不建验收节点；要独立验收传 verify:true，打算自己验收传 verify:false。";

function isObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function finiteNumber(value) {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function maxParallelOf(campaign) {
  return finiteNumber(campaign?.policy?.maxParallel) ?? DEFAULT_MAX_PARALLEL;
}

/**
 * 独立单元数：优先计划期 DAG 实测层宽（campaign.plan.independentUnits），
 * 其次 taskSpec / campaign 上的 independentUnits，最后回落到 campaign.units 长度。
 * 运行期快照里 campaign.units 是全部单元记录（=真实分母），并非「独立」单元数。
 */
function independentUnitsOf(campaign) {
  if (!isObject(campaign)) return null;
  for (const value of [
    campaign.plan?.independentUnits,
    campaign.taskSpec?.independentUnits,
    campaign.independentUnits,
  ]) {
    const n = finiteNumber(value);
    if (n !== null) return n;
  }
  if (Array.isArray(campaign.units)) return campaign.units.length;
  return null;
}

/** 设计性串行：这些形状本来就该串行，不提示并行被夹。字段可能落在顶层 / taskSpec / policy，任一命中即静默。 */
function isDesignSerial(campaign) {
  const profile = isObject(campaign.profile) ? campaign.profile : {};
  const policy = isObject(campaign.policy) ? campaign.policy : {};
  const spec = isObject(campaign.taskSpec) ? campaign.taskSpec : {};
  const values = (key) => [profile[key], campaign[key], spec[key], policy[key]];
  if (values("topology").some((value) => DESIGN_SERIAL_TOPOLOGIES.has(value))) return true;
  if (values("writeMode").includes("shared")) return true;
  if (values("coupling").some((value) => DESIGN_SERIAL_COUPLINGS.has(value))) return true;
  if (values("duration").includes("continuous")) return true;
  if (values("risk").includes("r3")) return true;
  return false;
}

function capacityLimits(campaign) {
  const source = isObject(campaign?.capacity)
    ? campaign.capacity
    : (isObject(campaign?.profile?.capacity) ? campaign.profile.capacity : null);
  if (!source) return null;
  const limits = {};
  for (const key of CAPACITY_KEYS) {
    const value = finiteNumber(source[key]);
    if (value === null) return null;
    limits[key] = value;
  }
  const min = Math.min(...CAPACITY_KEYS.map((key) => limits[key]));
  const bottleneckKey = CAPACITY_KEYS.find((key) => limits[key] === min);
  return { ...limits, min, bottleneckKey, bottleneckValue: limits[bottleneckKey] };
}

function limitsExpr(limits) {
  return `min(${CAPACITY_KEYS.map((key) => `${key} ${limits[key]}`).join(", ")})`;
}

/**
 * 派工提示：最多两条，缺字段静默（不抛错）。纯提示，不落账本/不写 campaign。
 * @returns {{code: "verify_unspecified" | "parallel_clamped", message: string}[]}
 */
export function dispatchLint(campaign) {
  const advisories = [];
  if (!isObject(campaign)) return advisories;
  const independentUnits = independentUnitsOf(campaign);
  if (campaign.verification?.mode === "unspecified"
    && independentUnits !== null && independentUnits > 1) {
    advisories.push({ code: "verify_unspecified", message: VERIFY_UNSPECIFIED_MESSAGE });
  }

  const concurrency = finiteNumber(campaign.profile?.concurrency);
  const maxParallel = maxParallelOf(campaign);
  if (concurrency !== null
    && independentUnits !== null && independentUnits > 1
    && maxParallel > 1
    && maxParallel > concurrency
    && !isDesignSerial(campaign)) {
    const limits = capacityLimits(campaign);
    const plannedK = finiteNumber(campaign.profile?.effectiveK);
    let cause;
    if (limits) {
      // 计划并发 = min(effectiveK, independentUnits, maxParallel) 截到至少 1。
      // 并列时优先报容量瓶颈（effectiveK 的可命名瓶颈更有指导性）。
      if (limits.min <= independentUnits) {
        cause = `effectiveK=${limitsExpr(limits)} 的瓶颈是 ${limits.bottleneckKey}`;
      } else {
        cause = `独立单元只有 ${independentUnits}`;
      }
    } else if (plannedK !== null && plannedK <= independentUnits) {
      cause = `计划 effectiveK=${plannedK}`;
    } else if (independentUnits <= maxParallel) {
      cause = `独立单元只有 ${independentUnits}`;
    } else {
      cause = `计划并发只有 ${concurrency}`;
    }
    advisories.push({
      code: "parallel_clamped",
      message: `你要求最多 ${maxParallel} 路，实际并发只有 ${concurrency}（${cause}）。`,
    });
  }
  return advisories.slice(0, 2);
}

/**
 * 瞬态派工事实（列表摘要附 dispatch）：缺字段为 null，确保 JSON 序列化不含 undefined。
 * @returns {{concurrency: number|null, maxParallel: number, effectiveK: number|null,
 *   verificationMode: "independent"|"lead-self"|"unspecified"|null} | null}
 */
export function dispatchFacts(campaign) {
  if (!isObject(campaign)) return null;
  const mode = campaign.verification?.mode;
  return {
    concurrency: finiteNumber(campaign.profile?.concurrency),
    maxParallel: maxParallelOf(campaign),
    effectiveK: finiteNumber(campaign.profile?.effectiveK),
    verificationMode: typeof mode === "string" && VERIFICATION_MODES.has(mode) ? mode : null,
  };
}

/**
 * 容量事实行：
 * `并行：并发 c · 计划 effectiveK k=min(execute a, integrate b, verify d, tool e)（瓶颈 X）· maxParallel m · canary 开/关`
 * 仅当全局调度 effectiveK 有限且 !== k 时追加 ` · 全局调度 effectiveK g`。
 * @returns {string|null}
 */
export function capacityLine(campaign) {
  if (!isObject(campaign)) return null;
  const concurrency = finiteNumber(campaign.profile?.concurrency);
  const effectiveK = finiteNumber(campaign.profile?.effectiveK);
  if (concurrency === null || effectiveK === null) return null;
  const limits = capacityLimits(campaign);
  if (!limits) return null;
  const maxParallel = maxParallelOf(campaign);
  // W71：新计划以物化的 plan.canary.effective 为准（单单元为不适用，不做探针/轻验收）；旧快照无 plan.canary 走 legacy。
  const canaryPlan = campaign.plan?.canary && typeof campaign.plan.canary === "object" ? campaign.plan.canary : null;
  const canary = canaryPlan ? canaryPlan.effective === true : campaign.policy?.canary !== false;
  const canaryLabel = canaryPlan && !canary ? `不适用(${canaryPlan.reason || "inactive"})` : (canary ? "开" : "关");
  const parts = [
    `并行：并发 ${concurrency}`,
    `计划 effectiveK ${effectiveK}=${limitsExpr(limits)}（瓶颈 ${limits.bottleneckKey}）`,
    `maxParallel ${maxParallel}`,
    `canary ${canaryLabel}`,
  ];
  const globalK = finiteNumber(campaign.runtime?.capacity?.effectiveK);
  if (globalK !== null && globalK !== effectiveK) {
    parts.push(`全局调度 effectiveK ${globalK}`);
  }
  return parts.join(" · ");
}
