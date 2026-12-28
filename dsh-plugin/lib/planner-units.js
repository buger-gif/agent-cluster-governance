/**
 * planner-units.js — 单元规格归一化与 DAG 校验（从 planner.js 拆出，保持行为不变）。
 */
import {
  isPlainObject, isNonEmptyString, UNIT_LIMITS, findDagCycle,
  normalizeWriteScope, normalizeUnitCapabilities, normalizeUnitRisk,
  normalizeUnitReversible, normalizeUnitPermission, resolveUnitDependsOn,
} from "./planner-core.js";

function unitRoleError(unit, id, errors) {
  if (unit.role === undefined) return;
  if (unit.role !== "lead") errors.push(`${id}: role 只允许字符串 "lead"（实际 ${JSON.stringify(unit.role)}）；普通叶子单元不要给 role`);
}

function normalizeUnitRole(unit, id, errors) {
  if (unit.nodeMode !== undefined && unit.nodeMode !== null && unit.nodeMode !== "session") {
    errors.push(`${id}: 受管 lead 不支持 subagent 执行体：teamRole="lead" 必须用独立会话（session），unit.nodeMode 只允许 "session"（实际 ${JSON.stringify(unit.nodeMode)}）`);
  }
  unitRoleError(unit, id, errors);
  let role = unit.role === "lead" ? "lead" : null;
  let teamSize = null;
  if (role === "lead") {
    if (typeof unit.teamSize !== "number" || !Number.isInteger(unit.teamSize) || unit.teamSize < 1 || unit.teamSize > 8) {
      errors.push(`${id}: role="lead" 必须显式给整数 teamSize（1..8），实际 ${JSON.stringify(unit.teamSize)}`);
    } else {
      teamSize = unit.teamSize;
    }
  } else if (unit.teamSize !== undefined && unit.teamSize !== null) {
    errors.push(`${id}: 普通叶子单元不能带 teamSize（只有 role="lead" 可以）；实际 ${JSON.stringify(unit.teamSize)}`);
  }
  return { role, teamSize };
}

function emptyUnitSpec(id, index) {
  return {
    id, title: `单元 ${index + 1}`, prompt: "", writeScope: null, writeScopePaths: [],
    capabilities: [], risk: null, reversible: null, dependsOn: [], permission: null, model: null,
    role: null, teamSize: null,
  };
}

function normalizeUnitEntry(unit, index, total, errors, notes) {
  const id = `u${index + 1}`;
  if (!isPlainObject(unit)) {
    errors.push(`${id}: 单元规格必须是普通对象`);
    return emptyUnitSpec(id, index);
  }
  const rawTitle = unit.title === undefined || unit.title === null ? `单元 ${index + 1}` : String(unit.title).trim();
  if (!rawTitle) errors.push(`${id}: title 必须是非空字符串`);
  const prompt = unit.prompt === undefined || unit.prompt === null ? "" : String(unit.prompt);
  if (!prompt.trim()) notes.push(`${id}: prompt 为空（单元提示词缺失，执行前需补）`);
  const { writeScope, writeScopePaths } = normalizeWriteScope(unit.writeScope, id, errors);
  // W68 受管 lead：role 只允许显式字符串 "lead"；普通 unit 是叶子，不得携带 teamSize。
  const { role, teamSize } = normalizeUnitRole(unit, id, errors);
  return {
    id,
    title: rawTitle || `单元 ${index + 1}`,
    prompt,
    writeScope,
    writeScopePaths,
    capabilities: normalizeUnitCapabilities(unit.capabilities, id, errors),
    risk: normalizeUnitRisk(unit.risk, id, errors),
    reversible: normalizeUnitReversible(unit.reversible, id, errors),
    dependsOn: resolveUnitDependsOn(unit.dependsOn, { id, index, total, errors }),
    permission: normalizeUnitPermission(unit.permission, id, errors),
    // Agent 显式给出的模型偏好原样带着（字符串 "provider/model" 或 {provider, model}）；
    // 不在归一化阶段猜或换，交给 buildPlan 做目录/角色校验并 fail-closed。
    model: unit.model === undefined ? null : unit.model,
    role,
    teamSize,
  };
}

/**
 * 单元规格归一化。每个单元固定得到 u1..uN 的 id；非法字段收集进 errors，
 * 不静默过滤（P0-3：非法 dependsOn 必须报错，而不是被 filter 掉）。
 * @returns {{ok:boolean, errors:string[], units:object[], notes:string[]}}
 */
export function normalizeUnitSpecs(units, options = {}) {
  const errors = [];
  const notes = [];
  if (!Array.isArray(units)) {
    return { ok: false, errors: ["units 必须是数组"], units: [], notes };
  }
  if (units.length < UNIT_LIMITS.min) {
    errors.push("units 至少 1 个（真实分母不能为 0）");
  } else if (units.length > UNIT_LIMITS.max) {
    errors.push(`units ${units.length} 超过计划上限 ${UNIT_LIMITS.max}（fail-closed）`);
  }
  const count = Number.isInteger(options.count) ? options.count : null;
  if (count !== null && units.length > count) {
    errors.push(`plan units ${units.length} exceed spec.units ${count}`);
  }
  const normalized = [];
  for (const [index, unit] of units.entries()) {
    normalized.push(normalizeUnitEntry(unit, index, units.length, errors, notes));
  }
  notes.sort();
  return { ok: errors.length === 0, errors, units: normalized, notes };
}

function collectDagIds(units, errors) {
  const ids = [];
  const idAt = [];
  const seenIds = new Set();
  for (const [index, unit] of units.entries()) {
    const id = isNonEmptyString(unit?.id) ? unit.id.trim() : `u${index + 1}`;
    idAt.push(id);
    if (seenIds.has(id)) {
      errors.push(`DAG 单元 id 重复：${id}`);
      continue;
    }
    seenIds.add(id);
    ids.push(id);
  }
  return { ids, idAt, seenIds };
}

function dagDepTarget(dep, seenIds, idAt, total) {
  if (typeof dep === "string" && seenIds.has(dep.trim())) return dep.trim();
  if (Number.isInteger(dep) && dep >= 0 && dep < total) return idAt[dep];
  return null;
}

function collectDagDependencies(units, idAt, seenIds, errors) {
  const dependencies = new Map();
  for (const [index, unit] of units.entries()) {
    const id = idAt[index];
    const raw = unit?.dependsOn ?? unit?.deps ?? [];
    const list = [];
    if (!Array.isArray(raw)) {
      errors.push(`${id}: dependsOn 必须是数组`);
    } else {
      for (const dep of raw) {
        const target = dagDepTarget(dep, seenIds, idAt, units.length);
        if (!target) {
          errors.push(`${id}: dependsOn 引用不存在的单元 ${JSON.stringify(dep)}`);
          continue;
        }
        if (target === id) {
          errors.push(`${id}: dependsOn 不能依赖自己`);
          continue;
        }
        if (list.includes(target)) {
          errors.push(`${id}: dependsOn 重复依赖 ${target}`);
          continue;
        }
        list.push(target);
      }
    }
    dependencies.set(id, list);
  }
  return dependencies;
}

function computeDagOrder(ids, dependencies) {
  const children = new Map(ids.map((id) => [id, []]));
  const indegree = new Map(ids.map((id) => [id, 0]));
  for (const [id, deps] of dependencies.entries()) {
    for (const dep of deps) {
      if (!children.has(dep)) continue; // 重复 id 已在上面报错
      children.get(dep).push(id);
      indegree.set(id, (indegree.get(id) || 0) + 1);
    }
  }
  let layer = ids.filter((id) => (indegree.get(id) || 0) === 0);
  const order = [];
  let independentUnits = 0;
  while (layer.length) {
    independentUnits = Math.max(independentUnits, layer.length);
    order.push(...layer);
    const next = [];
    for (const id of layer) {
      for (const child of children.get(id) || []) {
        indegree.set(child, indegree.get(child) - 1);
        if (indegree.get(child) === 0) next.push(child);
      }
    }
    layer = next;
  }
  return { order, independentUnits };
}

/**
 * DAG 校验：id 唯一、依赖存在、无自依赖/重复边/环；返回拓扑序与拓扑层宽。
 * `independentUnits` = 最大层宽（不超过单元数），是「真实并行度」的确定性口径。
 */
export function validateDag(units) {
  if (!Array.isArray(units)) {
    return { ok: false, errors: ["units 必须是数组"], order: [], independentUnits: 0, cycles: [] };
  }
  if (!units.length) {
    return { ok: false, errors: ["units 至少 1 个（真实分母不能为 0）"], order: [], independentUnits: 0, cycles: [] };
  }
  const errors = [];
  const { ids, idAt, seenIds } = collectDagIds(units, errors);
  const dependencies = collectDagDependencies(units, idAt, seenIds, errors);
  const { order, independentUnits } = computeDagOrder(ids, dependencies);
  const cycles = [];
  if (order.length < ids.length) {
    const cycle = findDagCycle(ids.filter((id) => !order.includes(id)), dependencies);
    if (cycle) {
      cycles.push(cycle);
      errors.push(`检测到依赖环：${cycle.join(" → ")}`);
    } else {
      errors.push("检测到依赖环（无法确定拓扑序）");
    }
  }
  return { ok: errors.length === 0 && order.length === ids.length, errors, order, independentUnits, cycles };
}
