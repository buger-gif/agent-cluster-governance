// lib/presets.js — W71 工作预设（四预设确定性参数宏）。
//
// preset 只是「把一组规范字段按版本化规则一次性展开」的纯函数：
//   - 不改引擎、不新增 topology、不建子代理；
//   - 七 topology 仍是规范字段的合法值，preset 只写 topology/coupling/duration/
//     capacity/policy.maxParallel/policy.canary/plan.verify/maxFixRounds；
//   - 显式 capacity/policy 逐字段覆盖预设；显式 units/role/teamSize/writeScope 永不改写；
//   - 权限/审批字段（permission/stage/risk/writeMode/redlines/autonomy/nodeMode）不设预设默认；
//   - 与预设不变量冲突的显式值 fail-closed：返回 errors（plan_invalid / preset_conflict），
//     绝不静默降级到别的 topology 或别的容量。
//
// 版本冻结：PRESET_CATALOG 的内容一旦发布只增不改；要改语义 → 新增版本号，不动 v1。

export const PRESET_VERSION = 1;
export const PRESET_IDS = Object.freeze(["batch", "dag", "serial", "continuous"]);
export const MAX_PRESET_PARALLEL = 64;
export const PRESET_DEFAULT_GLOBAL_K = 10;

function deepFreeze(value) {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const key of Object.keys(value)) deepFreeze(value[key]);
  }
  return value;
}

/** 四预设的冻结目录（给工具 description / SKILL 文案做一致性来源）。 */
export const PRESET_CATALOG = deepFreeze({
  batch: {
    id: "batch",
    version: PRESET_VERSION,
    label: "批量并行",
    topology: "mapReduce",
    coupling: "independent",
    duration: null,
    parallelism: "units",
    canary: true,
    verify: true,
    maxFixRounds: 1,
  },
  dag: {
    id: "dag",
    version: PRESET_VERSION,
    label: "依赖图并行",
    topology: "dynamicDAG",
    coupling: null,
    duration: null,
    parallelism: "units",
    canary: true,
    verify: true,
    maxFixRounds: 1,
  },
  serial: {
    id: "serial",
    version: PRESET_VERSION,
    label: "串行流水",
    topology: "serialWorkflow",
    coupling: null,
    duration: null,
    parallelism: "one",
    canary: true,
    verify: true,
    maxFixRounds: 1,
  },
  continuous: {
    id: "continuous",
    version: PRESET_VERSION,
    label: "持续值守",
    topology: "eventDriven",
    coupling: null,
    duration: "continuous",
    parallelism: "one",
    canary: true,
    verify: true,
    maxFixRounds: 1,
  },
});

function presetListText() {
  return PRESET_IDS.map((id) => `${id}（${PRESET_CATALOG[id].label}）`).join(" / ");
}

/** 未知 preset：可读 plan_invalid，列可用值与迁移提示。 */
export function unknownPresetError(value) {
  const shown = typeof value === "string" ? JSON.stringify(value) : JSON.stringify(value ?? null);
  return `preset_invalid: 未知 preset ${shown}；可用值：${presetListText()}。迁移提示：旧 topology 七值仍可直接显式传——mapReduce→batch、dynamicDAG→dag、serialWorkflow→serial、eventDriven→continuous（配 duration:"continuous"）；deterministic / single / smallCell 是进阶 topology，不传 preset 直接写 topology 即可（不建预设的事故/值班轻量场景可用 continuous 配 verify:false 或显式 single/deterministic）。`;
}

function hasValue(value) {
  return value !== undefined && value !== null && value !== "";
}

function own(obj, key) {
  return Boolean(obj && typeof obj === "object" && Object.prototype.hasOwnProperty.call(obj, key) && obj[key] !== undefined);
}

function toPositiveInt(value) {
  const n = Number(value);
  return Number.isFinite(n) && n >= 1 ? Math.floor(n) : null;
}

/**
 * 展开预设（纯函数，不写任何状态）。
 *
 * @param {object} input
 * @param {unknown} input.preset             调用方显式 preset
 * @param {unknown[]} input.units            显式 units 数组（只读其 length 与单元风险）
 * @param {object} input.plan                调用方 plan 输入（topology/verify/coupling/duration...）
 * @param {object} input.taskSpec            调用方 taskSpec 输入
 * @param {object} input.policy              显式 policy 输入（请求级）
 * @param {object} input.capacity            显式 capacity 输入
 * @param {object} input.request             顶层请求（risk/writeMode/coupling 可作冲突判据）
 * @param {number} input.globalEffectiveK    全局 effectiveK（缺省 10；预设并行度受其钳制）
 * @returns {{
 *   ok: boolean, id: string|null, version: number, errors: string[], warnings: string[],
 *   topology: string|null, coupling: string|null, duration: string|null, verify: boolean|null,
 *   capacity: {execute:number,integrate:number,verify:number,tool:number}|null,
 *   policy: {maxParallel:number, canary:boolean}|null,
 *   requestedN: number, n: number, notes: string[],
 *   sources: { topology:string, coupling:string|null, duration:string|null, verify:string|null,
 *              maxFixRounds:string|null, capacity:Record<string,string>, policy:Record<string,string> },
 * }}
 */
export function expandPreset(input = {}) {
  const { preset, plan = {}, taskSpec = {}, policy = {}, capacity = {}, request = {}, globalEffectiveK = PRESET_DEFAULT_GLOBAL_K } = input;
  const empty = {
    ok: false, id: null, version: PRESET_VERSION, errors: [], warnings: [], topology: null, coupling: null, duration: null,
    verify: null, capacity: null, policy: null, requestedN: 0, n: 0, notes: [],
    sources: { topology: null, coupling: null, duration: null, verify: null, maxFixRounds: null, capacity: {}, policy: {} },
  };
  if (typeof preset !== "string" || !Object.keys(PRESET_CATALOG).includes(preset)) {
    return { ...empty, errors: [unknownPresetError(preset)] };
  }
  const catalog = PRESET_CATALOG[preset];
  const p = plan && typeof plan === "object" ? plan : {};
  const ts = taskSpec && typeof taskSpec === "object" ? taskSpec : {};
  const pol = policy && typeof policy === "object" ? policy : {};
  const cap = capacity && typeof capacity === "object" ? capacity : {};
  const req = request && typeof request === "object" ? request : {};
  const errors = [];
  const warnings = [];
  const notes = [];
  const unitCount = Array.isArray(input.units) ? input.units.length : (Array.isArray(p.units) ? p.units.length : 0);
  const presetRef = `${preset}@${PRESET_VERSION}`;
  const conflict = (message) => {
    errors.push(`preset_conflict: ${message}`);
  };

  // 1) 显式 topology 与预设不一致：冲突，不静默改写（也不允许把 preset 当别名悄悄降级）。
  const explicitTopology = hasValue(p.topology) ? String(p.topology) : null;
  if (explicitTopology && explicitTopology !== catalog.topology) {
    conflict(`preset "${preset}" 固定 topology=${catalog.topology}，但显式传了 topology=${JSON.stringify(p.topology)}；请去掉其中之一（要保留显式 topology 就不传 preset；mapReduce→batch、dynamicDAG→dag、serialWorkflow→serial、eventDriven→continuous）。`);
  }
  // 2) duration 冲突。
  const explicitDuration = hasValue(ts.duration) ? ts.duration : (hasValue(req.duration) ? req.duration : null);
  if (catalog.duration === "continuous") {
    if (explicitDuration !== null && explicitDuration !== "continuous") {
      conflict(`preset "continuous" 固定 duration="continuous"，但显式传了 duration=${JSON.stringify(explicitDuration)}；请改用 preset:"serial" 或显式 topology。`);
    }
  } else if (explicitDuration === "continuous") {
    conflict(`preset "${preset}" 是一次性任务，但显式传了 duration="continuous"；持续值守请用 preset:"continuous"，或显式 topology（如 eventDriven）。`);
  }
  // 3) batch 专属不变量：≥2 个同质独立单元、允许并发。
  if (preset === "batch") {
    if (unitCount < 2) {
      conflict(`preset "batch" 要求 ≥2 个同质独立单元（当前 ${unitCount} 个）；单单元不需要探针也不该开 batch——直接不传 preset，或用 preset:"serial"。`);
    }
    if (hasValue(ts.coupling)) {
      if (ts.coupling !== "independent") {
        conflict(`preset "batch" 要求 taskSpec.coupling="independent"，但显式传了 coupling=${JSON.stringify(ts.coupling)}；请改用 preset:"serial" 或显式 topology。`);
      }
    } else if (hasValue(req.coupling) && req.coupling !== "independent") {
      conflict(`preset "batch" 要求 coupling="independent"，但请求顶层显式传了 coupling=${JSON.stringify(req.coupling)}；请改用 preset:"serial" 或显式 topology。`);
    }
    if (ts.independentUnits !== undefined && ts.independentUnits !== null) {
      const n = Number(ts.independentUnits);
      if (!Number.isFinite(n) || n < 2 || n > unitCount) {
        conflict(`preset "batch" 要求显式 taskSpec.independentUnits 在 2..${unitCount}（当前 ${JSON.stringify(ts.independentUnits)}）；独立单元数不足请改用 preset:"serial" 或显式 topology。`);
      }
    }
  }
  // 4) 并行预设（batch/dag）：r3 不可逆 / shared 共享写域 不允许并行。
  if (catalog.parallelism === "units") {
    const rawWriteMode = hasValue(req.writeMode) ? req.writeMode : (hasValue(ts.writeMode) ? ts.writeMode : null);
    const writeMode = typeof rawWriteMode === "string" ? rawWriteMode.toLowerCase() : rawWriteMode;
    if (writeMode === "shared") {
      conflict(`preset "${preset}" 是并行写入，要求非 shared 写模式，但显式传了 writeMode:"shared"；请改用 preset:"serial" 或显式 topology（如 smallCell）。`);
    }
    const riskValues = [req.risk, ts.risk, ...(Array.isArray(input.units) ? input.units.map((u) => u?.risk) : [])]
      .filter((v) => v !== undefined && v !== null)
      .map((v) => String(v).toLowerCase());
    if (riskValues.includes("r3")) {
      conflict(`preset "${preset}" 并发执行不可逆步骤，但请求含 risk:"r3"；r3 只能串行/人类前置审批——请改用 preset:"serial"、显式 topology，或把 r3 步骤拆成单独串行 campaign。`);
    }
  }

  // 5) 计算容量 / 并发（受全局 effectiveK 钳制，但不改写显式字段）。
  let requestedN = 0;
  let n = 0;
  let capacityOut = null;
  let policyOut = null;
  if (catalog.parallelism === "units") {
    requestedN = Math.max(0, Math.min(unitCount, MAX_PRESET_PARALLEL));
    const globalK = toPositiveInt(globalEffectiveK);
    const globalAllowed = globalK === null ? requestedN : Math.max(1, Math.min(requestedN, globalK));
    n = requestedN > 0 ? globalAllowed : 0;
    if (requestedN > n) {
      notes.push(`全局有效并行度 effectiveK=${globalK ?? "?"} 低于预设目标 ${requestedN}：预设 capacity/maxParallel 被钳制为 ${n}（全局容量本身不变；不改写用户显式值）。`);
    }
    if (requestedN > MAX_PRESET_PARALLEL) {
      notes.push(`预设并行度封顶 ${MAX_PRESET_PARALLEL}（当前 ${requestedN} 个单元）。`);
    }
    if (n < 1) {
      // 0 单元：让规划器的 units 校验给出原文错误，这里不制造第二套报错。
      capacityOut = null;
      policyOut = null;
    } else {
      capacityOut = { execute: n, integrate: n, verify: n, tool: n };
      policyOut = { maxParallel: n, canary: true };
    }
  } else {
    requestedN = 1;
    n = 1;
    capacityOut = { execute: 1, integrate: 1, verify: 1, tool: 1 };
    policyOut = { maxParallel: 1, canary: true };
  }

  // 6) 推进信息（不新增上限字段；maxFixRounds 仍是唯一上限）。
  const sources = {
    topology: explicitTopology === catalog.topology ? "explicit" : `preset:${presetRef}`,
    coupling: catalog.coupling ? `preset:${presetRef}` : null,
    duration: catalog.duration ? `preset:${presetRef}` : null,
    verify: own(p, "verify") ? "explicit" : `preset:${presetRef}`,
    maxFixRounds: own(p, "maxFixRounds") || (own(p, "verify") && p.verify === false) ? "explicit" : `preset:${presetRef}`,
    capacity: {},
    policy: {},
  };
  if (capacityOut) {
    for (const key of Object.keys(capacityOut)) {
      sources.capacity[key] = own(cap, key) ? "explicit" : `preset:${presetRef}`;
    }
  }
  if (policyOut) {
    for (const key of Object.keys(policyOut)) {
      sources.policy[key] = own(pol, key) ? "explicit" : `preset:${presetRef}`;
    }
  }
  // verify:false 显式覆盖预设 → 允许，但必须回执标注「未独立验收 / 不自动修复」。
  if (own(p, "verify") && p.verify === false) {
    sources.verify = "explicit";
    sources.maxFixRounds = "explicit";
    warnings.push(`已显式 verify:false 覆盖预设 "${preset}" 的独立验收默认：本案标为「未独立验收 / 不自动修复」（lead-self，不建验收节点、maxFixRounds=0）。`);
  }
  // 显式 capacity/policy 把并行度压到低于预设 N：允许（逐字段覆盖），但提示实际并发。
  if (catalog.parallelism === "units" && capacityOut) {
    const explicitLower = [];
    if (own(cap, "execute") && Number(cap.execute) < n) explicitLower.push(`capacity.execute=${cap.execute}`);
    if (own(pol, "maxParallel") && Number(pol.maxParallel) < n) explicitLower.push(`policy.maxParallel=${pol.maxParallel}`);
    if (explicitLower.length) {
      notes.push(`显式 ${explicitLower.join(" / ")} 低于预设 ${preset} 目标并发 ${n}：按显式值运行（不静默改写显式覆盖），实际 effectiveK 可能小于 ${n}。`);
    }
  }

  const applied = {
    topology: catalog.topology,
    ...(catalog.coupling ? { coupling: catalog.coupling } : {}),
    ...(catalog.duration ? { duration: catalog.duration } : {}),
    ...(capacityOut ? { capacity: { ...capacityOut } } : {}),
    ...(policyOut ? { maxParallel: policyOut.maxParallel, canary: policyOut.canary } : {}),
    verify: true,
    maxFixRounds: 1,
    ...(pol.canary === false && policyOut ? { canaryExplicit: false } : {}),
  };
  return {
    ok: errors.length === 0,
    id: preset,
    version: PRESET_VERSION,
    errors,
    warnings,
    topology: catalog.topology,
    coupling: catalog.coupling,
    duration: catalog.duration,
    verify: true,
    capacity: capacityOut,
    policy: policyOut,
    requestedN,
    n,
    notes,
    sources,
    applied,
  };
}
