/**
 * tools-task-reports.js — report 的载荷校验、项目卡片（northStars/northStar/funnel/projectGoal）更新、
 * 项目指标体系读取。全部从 tools.js 下沉并拆成小函数，行为与原实现逐字/逐分支一致。
 */
import { resolve as resolvePath } from "node:path";
import { normalizeProjectSeed } from "./work-projection.js";
import { taskFailure, taskListRows, resolveTaskWorkspace, taskPathMatches, taskWorkspaceInfo, taskMatchesWorkspace, reportNowIso } from "./tools-task-helpers.js";

const METRIC_FLAT_KEYS = ["key", "label", "value", "unit", "asOf", "evidence"];
const PROJECT_CARD_FIELDS = ["name", "goal", "doneWhen", "stage", "northStars", "northStar", "funnel", "finalResult", "humanDecisions", "reports"];

function unknownFieldsError(raw, allowed, label) {
  const unknown = Object.keys(raw).filter((key) => !allowed.includes(key) && raw[key] !== undefined);
  return unknown.length ? `${label} 不接受字段：${unknown.join("、")}。` : null;
}

function validateMetricValue(value) {
  if ((typeof value !== "string" || !value.trim()) && (typeof value !== "number" || !Number.isFinite(value))) {
    return "metric.value 必须是字符串或有限数字。";
  }
  return null;
}

function metricUnitError(raw) {
  if (raw.unit === undefined || raw.unit === null) return null;
  if (typeof raw.unit !== "string" || raw.unit.trim().length > 30) return "metric.unit 必须 ≤30 字。";
  return null;
}

function metricAsOf(raw, nowIso) {
  let asOf = resolveNowIso(nowIso);
  if (raw.asOf !== undefined && raw.asOf !== null) {
    if (typeof raw.asOf !== "string" || !raw.asOf.trim() || Number.isNaN(Date.parse(raw.asOf))) {
      return { ok: false, error: "metric.asOf 必须是 ISO-8601 时间字符串。" };
    }
    asOf = new Date(raw.asOf).toISOString();
  }
  return { ok: true, value: asOf };
}

function resolveNowIso(now) {
  return typeof now === "string" ? now : reportNowIso(now);
}

function metricEvidenceError(raw) {
  const evidence = typeof raw.evidence === "string" ? raw.evidence.trim() : "";
  if (!evidence || evidence.length > 240) return "metric.evidence 必填，1..240 字的可回读证据指针。";
  return null;
}

function validateMetricObject(raw, nowIso) {
  const unknownError = unknownFieldsError(raw, METRIC_FLAT_KEYS, "metric");
  if (unknownError) return { ok: false, code: "TASK_METRIC_INVALID", status: 422, field: "metric", error: unknownError };
  const key = typeof raw.key === "string" ? raw.key.trim() : "";
  const label = typeof raw.label === "string" ? raw.label.trim() : "";
  if (!key || key.length > 80) return { ok: false, code: "TASK_METRIC_INVALID", status: 422, field: "metric.key", error: "metric.key 必填，1..80 字。" };
  if (!label || label.length > 120) return { ok: false, code: "TASK_METRIC_INVALID", status: 422, field: "metric.label", error: "metric.label 必填，1..120 字。" };
  const valueError = validateMetricValue(raw.value);
  if (valueError) return { ok: false, code: "TASK_METRIC_INVALID", status: 422, field: "metric.value", error: valueError };
  const unitError = metricUnitError(raw);
  if (unitError) return { ok: false, code: "TASK_METRIC_INVALID", status: 422, field: "metric.unit", error: unitError };
  const unit = raw.unit === undefined || raw.unit === null ? "" : raw.unit.trim();
  const asOf = metricAsOf(raw, nowIso);
  if (!asOf.ok) return { ok: false, code: "TASK_METRIC_INVALID", status: 422, field: "metric.asOf", error: asOf.error };
  const evidenceError = metricEvidenceError(raw);
  if (evidenceError) return { ok: false, code: "TASK_METRIC_INVALID", status: 422, field: "metric.evidence", error: evidenceError };
  const evidence = typeof raw.evidence === "string" ? raw.evidence.trim() : "";
  return { ok: true, value: { key, label, value: raw.value, unit, asOf: asOf.value, evidence } };
}

export function metricFromReportInput(input, nowIso) {
  const hasFlat = METRIC_FLAT_KEYS.some((key) => input[key] !== undefined);
  let raw = input.metric;
  if (raw !== undefined && raw !== null && hasFlat) {
    return { ok: false, code: "TASK_METRIC_CONFLICT", status: 422, field: "metric", error: "metric 对象与平铺的 key/label/value 不能同时传。" };
  }
  if (raw === undefined || raw === null) {
    if (!hasFlat) return { ok: false, code: "TASK_REPORT_PAYLOAD_REQUIRED", status: 422, field: "metric", error: "report 需要 kind/text（项目负责人、常驻 Leader、reduce、supervisor、auditor 可提交）或 metric{key,label,value,unit?,asOf,evidence}（仅当前工作区在岗 primary 项目负责人提交）。" };
    raw = {};
    for (const key of METRIC_FLAT_KEYS) if (input[key] !== undefined) raw[key] = input[key];
  }
  if (typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, code: "TASK_METRIC_INVALID", status: 422, field: "metric", error: "metric 必须是对象 {key,label,value,unit?,asOf,evidence}。" };
  }
  return validateMetricObject(raw, nowIso);
}

export function projectCardTimeError(value, field) {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string" || !value.trim() || Number.isNaN(Date.parse(value))) {
    return `${field} 必须是非空 ISO-8601 时间字符串或 null。`;
  }
  return null;
}

export function coerceNorthStarInput(raw) {
  if (typeof raw !== "string") return raw;
  const s = raw.trim();
  if (!s) return raw;
  if (s.startsWith("{")) {
    try {
      const parsed = JSON.parse(s);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed;
    } catch { /* 非 JSON 走普通字符串 value */ }
  }
  // 数字字符串按 value 更新（修 "23" 被当成 label 显示 23=未记录）；非数字文本字符串保留原 label 语义。
  if (/^-?\d+(?:\.\d+)?$/.test(s)) return { key: "northStar", label: "northStar", value: s };
  return raw;
}

function northStarShapeError(raw, field = "northStar") {
  const allowed = ["key", "label", "value", "unit", "asOf", "evidence"];
  const unknownError = unknownFieldsError(raw, allowed, field);
  if (unknownError) return unknownError;
  for (const name of ["key", "label"]) {
    if (raw[name] !== undefined && raw[name] !== null && typeof raw[name] !== "string") {
      return `${field}.${name} 必须是字符串。`;
    }
  }
  const key = typeof raw.key === "string" ? raw.key.trim() : "";
  const label = typeof raw.label === "string" ? raw.label.trim() : "";
  if (!key && !label) return `${field} 至少需要 label 或 key。`;
  if (key.length > 80) return `${field}.key 最多 80 字。`;
  if (label.length > 160) return `${field}.label 最多 160 字。`;
  return null;
}

function northStarValueError(raw, field = "northStar") {
  if (raw.value !== undefined && raw.value !== null) {
    if (typeof raw.value === "string") {
      if (!raw.value.trim()) return `${field}.value 必须是非空字符串、有限数字或 null。`;
    } else if (typeof raw.value === "number") {
      if (!Number.isFinite(raw.value)) return `${field}.value 必须是非空字符串、有限数字或 null。`;
    } else {
      return `${field}.value 必须是非空字符串、有限数字或 null。`;
    }
  }
  if (raw.unit !== undefined && raw.unit !== null) {
    if (typeof raw.unit !== "string" || raw.unit.trim().length > 30) {
      return `${field}.unit 必须是 ≤30 字的字符串或 null。`;
    }
  }
  const timeError = projectCardTimeError(raw.asOf, `${field}.asOf`);
  if (timeError) return timeError;
  if (raw.evidence !== undefined && raw.evidence !== null) {
    if (typeof raw.evidence !== "string" || raw.evidence.trim().length > 240) {
      return `${field}.evidence 必须是 ≤240 字的字符串或 null。`;
    }
  }
  return null;
}

function northStarItemError(rawInput, field = "northStar") {
  const raw = coerceNorthStarInput(rawInput);
  if (typeof raw === "string") {
    const label = raw.trim();
    if (!label) return `${field} 字符串不能为空。`;
    if (label.length > 160) return `${field} 字符串作为目标描述最多 160 字；若是指标请传 {label,value} 对象。`;
    return null;
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return `${field} 必须是字符串或 {key,label,value,unit,asOf,evidence} 对象。`;
  }
  return northStarShapeError(raw, field) || northStarValueError(raw, field);
}

export function projectNorthStarInputError(rawInput) {
  return northStarItemError(rawInput, "northStar");
}

export function projectNorthStarsInputError(raw) {
  if (!Array.isArray(raw)) {
    return "northStars 必须是 1..5 项数组（每项为字符串或 {key,label,value,unit,asOf,evidence} 对象）。";
  }
  if (!raw.length) return "northStars 至少需要 1 项；不支持用空数组清空。";
  if (raw.length > 5) return "northStars 最多 5 项。";
  for (let index = 0; index < raw.length; index += 1) {
    const error = northStarItemError(raw[index], `northStars[${index}]`);
    if (error) return error;
  }
  return null;
}

function funnelStageShapeError(stage, field) {
  const allowed = ["key", "label", "value", "unit", "asOf", "evidence"];
  const unknown = Object.keys(stage).filter((key) => !allowed.includes(key) && stage[key] !== undefined);
  if (unknown.length) return `${field} 不接受字段：${unknown.join("、")}。`;
  for (const name of ["key", "label"]) {
    if (stage[name] !== undefined && stage[name] !== null && typeof stage[name] !== "string") {
      return `${field}.${name} 必须是字符串。`;
    }
  }
  const key = typeof stage.key === "string" ? stage.key.trim() : "";
  const label = typeof stage.label === "string" ? stage.label.trim() : "";
  if (!key && !label) return `${field} 至少需要 label 或 key。`;
  if (key.length > 80) return `${field}.key 最多 80 字。`;
  if (label.length > 120) return `${field}.label 最多 120 字。`;
  return null;
}

function funnelStageValueError(stage, field) {
  if (stage.value !== undefined && stage.value !== null) {
    if (typeof stage.value === "string") {
      if (!stage.value.trim()) return `${field}.value 必须是非空字符串、有限数字或 null。`;
      if (stage.value.trim().length > 80) return `${field}.value 字符串最多 80 字。`;
    } else if (typeof stage.value === "number") {
      if (!Number.isFinite(stage.value)) return `${field}.value 必须是非空字符串、有限数字或 null。`;
    } else {
      return `${field}.value 必须是非空字符串、有限数字或 null。`;
    }
  }
  if (stage.unit !== undefined && stage.unit !== null) {
    if (typeof stage.unit !== "string" || stage.unit.trim().length > 30) {
      return `${field}.unit 必须是 ≤30 字的字符串或 null。`;
    }
  }
  const timeError = projectCardTimeError(stage.asOf, `${field}.asOf`);
  if (timeError) return timeError;
  if (stage.evidence !== undefined && stage.evidence !== null) {
    if (typeof stage.evidence !== "string" || stage.evidence.trim().length > 240) {
      return `${field}.evidence 必须是 ≤240 字的字符串或 null。`;
    }
  }
  return null;
}

export function projectFunnelStageInputError(stage, index) {
  const field = `funnel.stages[${index}]`;
  if (typeof stage === "string") {
    const label = stage.trim();
    if (!label) return `${field} 字符串不能为空。`;
    if (label.length > 120) return `${field} 字符串最多 120 字。`;
    return null;
  }
  if (!stage || typeof stage !== "object" || Array.isArray(stage)) {
    return `${field} 必须是字符串或 {key,label,value,unit,asOf,evidence} 对象。`;
  }
  return funnelStageShapeError(stage, field) || funnelStageValueError(stage, field);
}

function projectFunnelObjectError(raw) {
  const allowed = ["key", "title", "asOf", "evidence", "stages"];
  const unknown = Object.keys(raw).filter((key) => !allowed.includes(key) && raw[key] !== undefined);
  if (unknown.length) return `funnel 不接受字段：${unknown.join("、")}。`;
  if (raw.key !== undefined && raw.key !== null && (typeof raw.key !== "string" || raw.key.trim().length > 80)) {
    return "funnel.key 必须是 ≤80 字的字符串或 null。";
  }
  if (raw.title !== undefined && raw.title !== null && (typeof raw.title !== "string" || raw.title.trim().length > 160)) {
    return "funnel.title 必须是 ≤160 字的字符串或 null。";
  }
  const timeError = projectCardTimeError(raw.asOf, "funnel.asOf");
  if (timeError) return timeError;
  if (raw.evidence !== undefined && raw.evidence !== null && (typeof raw.evidence !== "string" || raw.evidence.trim().length > 240)) {
    return "funnel.evidence 必须是 ≤240 字的字符串或 null。";
  }
  if (!Array.isArray(raw.stages)) return "funnel.stages 必须是 1..12 层数组。";
  return null;
}

export function projectFunnelInputError(raw) {
  let stages;
  if (Array.isArray(raw)) {
    stages = raw;
  } else if (raw && typeof raw === "object") {
    const objectError = projectFunnelObjectError(raw);
    if (objectError) return objectError;
    stages = raw.stages;
  } else {
    return "funnel 必须是数组或 {title,asOf,evidence,stages:[...]} 对象。";
  }
  if (!stages.length) return "funnel 至少需要 1 层。";
  if (stages.length > 12) return "funnel 最多 12 层。";
  for (let index = 0; index < stages.length; index += 1) {
    const error = projectFunnelStageInputError(stages[index], index);
    if (error) return error;
  }
  return null;
}

function projectGoalShapeError(pg) {
  if (!pg || typeof pg !== "object" || Array.isArray(pg)) return "projectGoal 必须是 {goal, doneWhen?} 对象。";
  const pgKeys = Object.keys(pg).filter((k) => pg[k] !== undefined && !["goal", "doneWhen"].includes(k));
  if (pgKeys.length) return `projectGoal 只接受 goal 与 doneWhen 两个键，不支持：${pgKeys.join("、")}`;
  if (typeof pg.goal !== "string" || !pg.goal.trim() || pg.goal.trim().length > 2000) return "projectGoal.goal 必须是 1..2000 字的非空主目标字符串。";
  if (pg.doneWhen !== undefined && pg.doneWhen !== null && (typeof pg.doneWhen !== "string" || !pg.doneWhen.trim() || pg.doneWhen.trim().length > 2000)) {
    return "projectGoal.doneWhen 若提供必须是 1..2000 字非空字符串。";
  }
  return null;
}

function projectSeedInput(input) {
  return {
    ...(input.northStars !== undefined ? { northStars: input.northStars } : {}),
    ...(input.northStar !== undefined ? { northStar: coerceNorthStarInput(input.northStar) } : {}),
    ...(input.funnel !== undefined ? { funnel: input.funnel } : {}),
    ...(input.projectGoal !== undefined ? {
      goal: input.projectGoal.goal.trim(),
      ...(input.projectGoal.doneWhen !== undefined && input.projectGoal.doneWhen !== null ? { doneWhen: input.projectGoal.doneWhen.trim() } : {}),
    } : {}),
  };
}

function projectSeedPatchFinalize(input, fields, normalized) {
  const value = {};
  if (fields.includes("northStar") || fields.includes("northStars")) {
    if (!Array.isArray(normalized.northStars) || !normalized.northStars.length) {
      const field = fields.includes("northStar") ? "northStar" : "northStars";
      return { ok: false, code: "TASK_REPORT_INVALID", status: 422, field, error: `${field} 形状无法被项目卡片 normalizer 接受。` };
    }
    value.northStars = normalized.northStars;
  }
  if (fields.includes("funnel")) {
    if (!normalized.funnel) {
      return { ok: false, code: "TASK_REPORT_INVALID", status: 422, field: "funnel", error: "funnel 形状无法被项目卡片 normalizer 接受。" };
    }
    value.funnel = normalized.funnel;
  }
  if (fields.includes("projectGoal")) {
    value.goal = input.projectGoal.goal.trim();
    if (input.projectGoal.doneWhen !== undefined && input.projectGoal.doneWhen !== null) value.doneWhen = input.projectGoal.doneWhen.trim();
  }
  return { ok: true, fields, value };
}

function projectCardFieldValidationError(input) {
  if (input.northStar !== undefined && input.northStars !== undefined) {
    return {
      code: "TASK_REPORT_PAYLOAD_CONFLICT", status: 422, field: "northStars",
      error: "同一次 report 不能同时传 northStar（旧单值别名）与 northStars（数组）；请只保留 northStars 数组（本次未保存）。",
    };
  }
  if (input.projectGoal !== undefined) {
    const goalError = projectGoalShapeError(input.projectGoal);
    if (goalError) return { code: "TASK_REPORT_INVALID", status: 422, field: "projectGoal", error: goalError };
  }
  if (input.northStar !== undefined) {
    const error = projectNorthStarInputError(coerceNorthStarInput(input.northStar));
    if (error) return { code: "TASK_REPORT_INVALID", status: 422, field: "northStar", error };
  }
  if (input.northStars !== undefined) {
    const error = projectNorthStarsInputError(input.northStars);
    if (error) return { code: "TASK_REPORT_INVALID", status: 422, field: "northStars", error };
  }
  if (input.funnel !== undefined) {
    const error = projectFunnelInputError(input.funnel);
    if (error) return { code: "TASK_REPORT_INVALID", status: 422, field: "funnel", error };
  }
  return null;
}

export function projectCardPatchFromReportInput(input, now) {
  const fields = [];
  if (input.northStar !== undefined) fields.push("northStar");
  if (input.northStars !== undefined) fields.push("northStars");
  if (input.funnel !== undefined) fields.push("funnel");
  if (input.projectGoal !== undefined) fields.push("projectGoal");
  const validationError = projectCardFieldValidationError(input);
  if (validationError) return { ok: false, ...validationError };
  let normalized;
  try {
    normalized = normalizeProjectSeed(projectSeedInput(input), { nowIso: resolveNowIso(now) });
  } catch (error) {
    return { ok: false, code: "TASK_REPORT_INVALID", status: 422, field: fields[0] || "northStar", error: `项目卡片归一化失败：${String(error?.message || error).slice(0, 240)}` };
  }
  return projectSeedPatchFinalize(input, fields, normalized);
}

export function projectNorthStarsSummary(value) {
  if (Array.isArray(value)) {
    if (!value.length) return "未设置";
    return value.map((item) => projectNorthStarSummary(item)).join("；");
  }
  return projectNorthStarSummary(value);
}

export function projectNorthStarSummary(value) {
  if (!value) return "未设置";
  if (typeof value === "string") return value;
  const label = typeof value.label === "string" && value.label.trim()
    ? value.label.trim()
    : (typeof value.key === "string" && value.key.trim() ? value.key.trim() : "未命名");
  const shownValue = value.value === null || value.value === undefined ? "未记录" : String(value.value);
  const unit = typeof value.unit === "string" && value.unit.trim() ? ` ${value.unit.trim()}` : "";
  const asOf = typeof value.asOf === "string" && value.asOf.trim() ? `（asOf=${value.asOf.trim()}）` : "";
  const evidence = typeof value.evidence === "string" && value.evidence.trim() ? `，evidence=${value.evidence.trim()}` : "";
  return `${label}=${shownValue}${unit}${asOf}${evidence}`;
}

export function projectFunnelSummary(value) {
  if (!value) return "未设置";
  const title = typeof value.title === "string" && value.title.trim() ? value.title.trim() : "漏斗";
  const stages = Array.isArray(value.stages) ? value.stages : [];
  if (!stages.length) return `${title}：无阶段`;
  const parts = stages.map((stage) => {
    const label = stage && typeof stage === "object"
      ? (stage.label || stage.key || "未命名")
      : String(stage ?? "未命名");
    const stageValue = stage && typeof stage === "object" && stage.value !== null && stage.value !== undefined
      ? String(stage.value)
      : "未记录";
    const unit = stage && typeof stage === "object" && typeof stage.unit === "string" && stage.unit.trim() ? ` ${stage.unit.trim()}` : "";
    return `${label}=${stageValue}${unit}`;
  });
  return `${title}：${parts.join(" → ")}`;
}

function textReportEvidenceItem(item, index) {
  if (typeof item === "string") {
    if (!item.trim() || item.trim().length > 1000) {
      return { ok: false, code: "TASK_REPORT_INVALID", status: 422, field: `evidence[${index}]`, error: "evidence 字符串必须非空且 ≤1000 字。" };
    }
    return { ok: true, value: item.trim() };
  }
  if (!item || typeof item !== "object" || Array.isArray(item) || typeof item.ref !== "string" || !item.ref.trim() || item.ref.trim().length > 1000) {
    return { ok: false, code: "TASK_REPORT_INVALID", status: 422, field: `evidence[${index}]`, error: "evidence 对象必须带非空 ref（≤1000 字）。" };
  }
  const entry = { kind: typeof item.kind === "string" && item.kind.trim() ? item.kind.trim().slice(0, 40) : "ref", ref: item.ref.trim() };
  if (typeof item.asOf === "string" && item.asOf.trim()) entry.asOf = item.asOf.trim().slice(0, 80);
  return { ok: true, value: entry };
}

/**
 * 0045 report：项目负责人/Leader/verifier/supervisor/auditor 及 reduce 可以提交
 * 有界的文字结论或异常（kind/text/evidence）。只收这三种 kind；evidence 统一存成
 * 字符串或 {kind,ref,asOf} 数组并原样落入同一条 campaign.reports，不新建第二份账。
 */
export function textReportFromInput(input) {
  const kind = input.kind === undefined ? "progress" : input.kind;
  if (!["progress", "blocked", "completed"].includes(kind)) {
    return { ok: false, code: "TASK_REPORT_INVALID", status: 422, field: "kind", error: "report.kind 只能是 progress、blocked 或 completed。" };
  }
  if (typeof input.text !== "string" || !input.text.trim() || input.text.trim().length > 2000) {
    return { ok: false, code: "TASK_REPORT_INVALID", status: 422, field: "text", error: "report.text 必填，1..2000 字。" };
  }
  const raw = input.evidence === undefined || input.evidence === null ? [] : input.evidence;
  const items = typeof raw === "string" ? [raw] : raw;
  if (!Array.isArray(items) || items.length > 50) {
    return { ok: false, code: "TASK_REPORT_INVALID", status: 422, field: "evidence", error: "report.evidence 必须是字符串、字符串数组或 {kind,ref,asOf} 对象数组（最多 50 条）。" };
  }
  const evidence = [];
  for (let index = 0; index < items.length; index += 1) {
    const checked = textReportEvidenceItem(items[index], index);
    if (!checked.ok) return checked;
    evidence.push(checked.value);
  }
  return { ok: true, value: { kind, text: input.text.trim(), evidence } };
}

function metricListFromRaw(raw) {
  if (Array.isArray(raw)) return raw;
  if (raw && typeof raw === "object") {
    if (Array.isArray(raw.metrics)) return raw.metrics;
    if (Array.isArray(raw.projects)) {
      const list = [];
      for (const project of raw.projects) if (Array.isArray(project?.outcomeMetrics)) list.push(...project.outcomeMetrics);
      return list;
    }
  }
  return [];
}

function addMetricAlias(scope, value) {
  if (typeof value !== "string" || !value.trim()) return;
  scope.aliases.add(value.trim());
}

function addMetricPath(scope, value) {
  if (typeof value !== "string" || !value.trim()) return;
  const rawValue = value.trim();
  let normalized = rawValue;
  try { normalized = resolvePath(rawValue); } catch { normalized = rawValue; }
  scope.aliases.add(rawValue);
  scope.aliases.add(normalized);
  scope.paths.add(normalized);
}

function applyOwnerWorkspacePaths(engine, scope) {
  try {
    const mapping = typeof engine?.projectOwnerWorkspacePaths === "function"
      ? engine.projectOwnerWorkspacePaths() : null;
    if (mapping instanceof Map) {
      for (const [id, path] of mapping) {
        const idValue = typeof id === "string" ? id.trim() : "";
        let pathKnown = false;
        if (typeof path === "string" && path.trim()) {
          try { pathKnown = scope.paths.has(resolvePath(path.trim())); } catch { pathKnown = false; }
        }
        if (!(idValue && scope.aliases.has(idValue)) && !pathKnown) continue;
        if (idValue) addMetricAlias(scope, idValue);
        if (path) addMetricPath(scope, path);
      }
    }
  } catch { /* 名册映射不可用时只用当前任务行与上下文身份 */ }
}

async function expandMetricScopePaths(engine, scope, ids) {
  if (typeof engine?.resolveWorkspacePath !== "function") return;
  for (const id of ids || []) {
    try {
      const resolved = await engine.resolveWorkspacePath(id);
      if (resolved) addMetricPath(scope, resolved);
    } catch { /* 单个 id 解析失败不扩权 */ }
  }
}

async function metricWorkspaceScope(engine, context, rows) {
  const scope = { aliases: new Set(), paths: new Set() };
  addMetricPath(scope, context.path);
  for (const id of context.ids || []) addMetricAlias(scope, id);
  for (const row of Array.isArray(rows) ? rows : []) {
    if (!taskMatchesWorkspace([row], context)) continue;
    const info = taskWorkspaceInfo([row]);
    for (const value of info.paths) addMetricPath(scope, value);
    for (const id of info.ids) addMetricAlias(scope, id);
  }
  applyOwnerWorkspacePaths(engine, scope);
  await expandMetricScopePaths(engine, scope, context.ids);
  return scope;
}

function isAbsoluteWorkspacePath(value) {
  return Boolean(value && (/^(?:[A-Za-z]:[\\/]|\/)/).test(value));
}

function metricInScope(metric, scope) {
  const ws = typeof metric.workspaceId === "string" ? metric.workspaceId.trim() : "";
  if (!ws) return false;
  if (scope.aliases.has(ws)) return true;
  if (!isAbsoluteWorkspacePath(ws)) return false;
  try { return scope.paths.has(resolvePath(ws)); } catch { return false; }
}

export async function readProjectMetrics(engine, context, rows = []) {
  if (typeof engine?.workMetrics !== "function") return { available: false, metrics: [] };
  try {
    let raw = engine.workMetrics();
    if (raw && typeof raw.then === "function") raw = await raw;
    const list = metricListFromRaw(raw).filter((metric) => metric && typeof metric === "object");
    if (!context || (!context.path && !context.ids?.size)) {
      return { available: true, metrics: [] };
    }
    const scope = await metricWorkspaceScope(engine, context, rows);
    const scoped = list.filter((metric) => metricInScope(metric, scope));
    return { available: true, metrics: scoped.slice(0, 3) };
  } catch (error) {
    return { available: true, metrics: [], error: String(error?.message || error).slice(0, 240) };
  }
}

function projectCardUnavailableError(engine) {
  if (typeof engine?.saveProjectSeed !== "function") {
    return {
      code: "PROJECT_SEED_UNAVAILABLE", status: 501,
      error: "当前环境无法保存项目卡片，本次未落盘（未保存）northStars/funnel；不要写本地项目文件或另建真相源。",
      nextAction: { owner: "agent", verb: "inspect", text: "当前环境无法保存，本次未落盘；不要写本地项目文件或另建真相源。" },
    };
  }
  if (typeof engine?.workMetrics !== "function") {
    return {
      code: "PROJECT_CARD_READ_UNAVAILABLE", status: 501,
      error: "当前环境无法读取项目卡片与已有指标，本次未保存；不要写本地项目文件或另建真相源。",
    };
  }
  return null;
}

async function readWorkMetricsRaw(engine) {
  try {
    let rawMetrics = engine.workMetrics();
    if (rawMetrics && typeof rawMetrics.then === "function") rawMetrics = await rawMetrics;
    return { ok: true, value: rawMetrics };
  } catch (error) {
    return {
      ok: false,
      error: {
        code: "PROJECT_CARD_READ_FAILED", status: 500,
        error: `读取当前项目卡片失败，本次未保存：${String(error?.message || error).slice(0, 240)}`,
      },
    };
  }
}

function projectMatchesContext(project, contextIds, context) {
  const projectId = typeof project.workspaceId === "string" ? project.workspaceId.trim() : "";
  if (projectId && contextIds.has(projectId)) return true;
  const projectPath = typeof project.workspacePath === "string" ? project.workspacePath : "";
  return Boolean(projectPath && context.path && taskPathMatches(projectPath, context.path));
}

function resolveOwnerEntries(engine, callerSessionId, contextIds) {
  try {
    if (typeof engine?.projectOwners?.findActiveBySession === "function") {
      return engine.projectOwners.findActiveBySession(callerSessionId);
    }
    if (typeof engine?.projectOwners?.livePrimary === "function") {
      const ownerEntries = [];
      for (const workspaceId of contextIds) {
        const primary = engine.projectOwners.livePrimary(workspaceId);
        if (primary && primary.sessionId === callerSessionId) {
          ownerEntries.push({ workspaceId, role: "primary", entry: primary });
        }
      }
      return ownerEntries;
    }
  } catch { /* fall through */ }
  return null;
}

function primaryWorkspaceIdsOf(ownerEntries) {
  return new Set(ownerEntries
    .filter((entry) => entry?.role === "primary"
      && entry?.entry
      && (entry.entry.state === undefined || entry.entry.state === "active")
      && typeof entry.workspaceId === "string"
      && entry.workspaceId.trim())
    .map((entry) => entry.workspaceId.trim()));
}

function currentOwnedWorkspaceIds(primaryWorkspaceIds, contextIds, context) {
  return [...primaryWorkspaceIds].filter((id) =>
    contextIds.has(id) || Boolean(context.path && taskPathMatches(id, context.path)));
}

function selectProjectCardTarget(matching, primaryWorkspaceIds, currentOwnedIds) {
  if (matching.length === 1) {
    const project = matching[0];
    const projectId = typeof project.workspaceId === "string" ? project.workspaceId.trim() : "";
    if (!projectId || !primaryWorkspaceIds.has(projectId)) {
      return {
        ok: false,
        error: {
          code: "TASK_PROJECT_OWNER_REQUIRED", status: 403,
          error: "当前工作区项目不属于当前在岗项目负责人（primary），本次未保存 northStars/funnel。",
          nextAction: { owner: "agent", verb: "inspect", text: "只在本人负责的当前工作区创建或更新项目卡片；不要跨区或借用他人会话。" },
        },
      };
    }
    const existingSeed = {};
    for (const field of PROJECT_CARD_FIELDS) {
      if (project[field] !== undefined) existingSeed[field] = project[field];
    }
    // 旧 northStar 只是读投影派生字段；有 canonical northStars 时不再带入写路径，避免双源。
    if (existingSeed.northStars !== undefined) delete existingSeed.northStar;
    return { ok: true, workspaceId: projectId, existingSeed, creating: Object.keys(existingSeed).length === 0 };
  }
  if (currentOwnedIds.length === 1) {
    return { ok: true, workspaceId: currentOwnedIds[0], existingSeed: {}, creating: true };
  }
  return {
    ok: false,
    error: {
      code: "TASK_PROJECT_OWNER_REQUIRED", status: 403,
      error: "当前工作区项目不属于当前在岗项目负责人（primary），本次未保存 northStars/funnel。",
      nextAction: { owner: "agent", verb: "inspect", text: "只在本人负责的当前工作区创建或更新项目卡片；不要跨区或借用他人会话。" },
    },
  };
}

async function resolveProjectCardTarget(engine, exec, callerSessionId) {
  let rows = [];
  try { rows = taskListRows(engine) || []; } catch { rows = []; }
  const context = await resolveTaskWorkspace(engine, exec, rows);
  if (!context) {
    return {
      ok: false,
      error: {
        code: "TASK_WORKSPACE_UNRESOLVED", status: 409,
        error: "无法确定当前会话工作区：不能安全创建或更新项目 northStars/funnel，本次未保存。",
        nextAction: { owner: "agent", verb: "fix_fields", text: "回到有工作区的项目负责人会话后重试；不要猜工作区。" },
      },
    };
  }
  const rawMetrics = await readWorkMetricsRaw(engine);
  if (!rawMetrics.ok) return { ok: false, error: rawMetrics.error };
  const projects = Array.isArray(rawMetrics.value?.projects)
    ? rawMetrics.value.projects.filter((item) => item && typeof item === "object" && !Array.isArray(item))
    : [];
  const contextIds = new Set(context.ids ? [...context.ids] : []);
  const matching = projects.filter((project) => projectMatchesContext(project, contextIds, context));
  const ownerEntries = resolveOwnerEntries(engine, callerSessionId, contextIds);
  if (!Array.isArray(ownerEntries)) {
    return {
      ok: false,
      error: {
        code: "TASK_PROJECT_OWNER_REQUIRED", status: 403,
        error: "无法确认当前会话是本项目在岗 primary 项目负责人，本次未保存 northStars/funnel。",
      },
    };
  }
  const primaryWorkspaceIds = primaryWorkspaceIdsOf(ownerEntries);
  const currentOwnedIds = currentOwnedWorkspaceIds(primaryWorkspaceIds, contextIds, context);
  if (currentOwnedIds.length > 1) {
    return {
      ok: false,
      error: {
        code: "PROJECT_CARD_AMBIGUOUS", status: 409,
        error: "当前会话在本工作区匹配到多个在岗 primary 项目卡片身份，无法确定更新目标；本次未保存。",
        nextAction: { owner: "agent", verb: "inspect", text: "先核对本项目在岗 primary 名册与工作区身份；不要猜工作区或另建第二张项目卡片。" },
      },
    };
  }
  if (matching.length > 1) {
    return {
      ok: false,
      error: {
        code: "PROJECT_CARD_AMBIGUOUS", status: 409,
        error: "当前会话匹配到多个项目卡片，无法确定更新目标；本次未保存。",
        nextAction: { owner: "agent", verb: "inspect", text: "先核对本项目在岗项目卡片；不要猜工作区或另建第二张项目卡片。" },
      },
    };
  }
  const selected = selectProjectCardTarget(matching, primaryWorkspaceIds, currentOwnedIds);
  if (!selected.ok) return { ok: false, error: selected.error };
  return { ok: true, workspaceId: selected.workspaceId, existingSeed: selected.existingSeed, creating: selected.creating };
}

function projectSaveFailure(saved) {
  if (!saved || typeof saved !== "object" || Array.isArray(saved) || saved.ok !== true) {
    if (saved && typeof saved === "object" && !Array.isArray(saved)) return saved;
    return {
      code: "PROJECT_SEED_SAVE_FAILED", status: 500,
      error: "引擎未返回成功保存回执；本次不能确认 northStars/funnel 已保存。",
    };
  }
  return null;
}

function projectCardSavedResponse(saved, target, checked, mergedSeed) {
  const savedCard = saved.project && typeof saved.project === "object" && !Array.isArray(saved.project)
    ? saved.project
    : (saved.seed && typeof saved.seed === "object" && !Array.isArray(saved.seed) ? saved.seed : mergedSeed);
  const currentNorthStars = Array.isArray(savedCard.northStars)
    ? savedCard.northStars
    : (savedCard.northStar !== undefined && savedCard.northStar !== null ? [savedCard.northStar] : []);
  // 只读派生首项，兼容旧读端；写入与持久化只走 canonical northStars。
  const currentNorthStar = currentNorthStars[0] || null;
  const currentFunnel = savedCard.funnel !== undefined ? savedCard.funnel : null;
  const fieldsText = checked.fields.join("、");
  const createdText = target.creating
    ? `首次创建项目卡片种子并写入字段 ${fieldsText}（workspaceId=${target.workspaceId}）`
    : `已更新项目卡片字段 ${fieldsText}（workspaceId=${target.workspaceId}）`;
  return {
    ...saved,
    ok: true,
    workspaceId: target.workspaceId,
    updatedFields: checked.fields,
    northStars: currentNorthStars,
    northStar: currentNorthStar,
    funnel: currentFunnel,
    projectGoal: savedCard.goal ?? null,
    projectDoneWhen: savedCard.doneWhen ?? null,
    text: `${createdText}；当前 northStars：${projectNorthStarsSummary(currentNorthStars)}；当前 funnel：${projectFunnelSummary(currentFunnel)}` +
      `${checked.fields.includes("projectGoal") ? `；项目卡持久主目标 goal 已更新为：${String(savedCard.goal || "").slice(0, 120)}` : ""}。仅本次提供的字段已写入，未提供的种子字段与已有指标保持原值。`,
    nextAction: { owner: "agent", verb: "inspect", text: "核对本次成功回执给出的当前 northStars/funnel；本次只更新项目卡片，不产生通知、验收或待决策。" },
  };
}

export async function reportProjectCardFields(engine, exec, input, callerSessionId, now) {
  const checked = projectCardPatchFromReportInput(input, now);
  if (!checked.ok) return taskFailure("提交项目卡片失败", checked);
  const unavailable = projectCardUnavailableError(engine);
  if (unavailable) return taskFailure("提交项目卡片失败", unavailable);
  const target = await resolveProjectCardTarget(engine, exec, callerSessionId);
  if (!target.ok) return taskFailure("提交项目卡片失败", target.error);
  const existingStars = Array.isArray(target.existingSeed.northStars)
    ? target.existingSeed.northStars
    : (target.existingSeed.northStar ? [target.existingSeed.northStar] : []);
  if (input.northStar !== undefined && input.northStars === undefined && existingStars.length >= 2) {
    return taskFailure("提交项目卡片失败", {
      code: "TASK_REPORT_INVALID", status: 422, field: "northStar",
      error: `已有 ${existingStars.length} 个 northStars；旧字段 northStar 单值写入不能在多项时替换整组（本次未保存）。`,
      nextAction: { owner: "agent", verb: "fix_fields", text: "更新多个主目标请传 northStars 数组（1..5 项）；确需缩减为 1 项时显式传 northStars 单项数组。" },
    });
  }
  const mergedSeed = { ...target.existingSeed, ...checked.value };
  let saved;
  try {
    saved = await engine.saveProjectSeed({ workspaceId: target.workspaceId, sessionId: callerSessionId, seed: mergedSeed });
  } catch (error) {
    return taskFailure("提交项目卡片失败", {
      code: error?.code || "PROJECT_SEED_SAVE_FAILED",
      status: Number.isInteger(error?.status) ? error.status : 500,
      error: String(error?.message || error).slice(0, 400),
    });
  }
  const savedFailure = projectSaveFailure(saved);
  if (savedFailure) return taskFailure("提交项目卡片失败", savedFailure);
  return projectCardSavedResponse(saved, target, checked, mergedSeed);
}
