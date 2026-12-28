/**
 * project-parallelism.js — 项目默认并行度限额（项目工作台可配置）的纯校验与持久化。
 *
 * 口径：逐项目按稳定 workspaceId 配置「默认并行度限额」，缺省 5。限额只数本项目的
 * active/draining 常驻团队（每队 1 个独立 Leader 会话）；Session 内 DSH 原生 subagent、
 * 临时会话与 retired 团队不占这个名额，它们的并发由 DSH 原生容量控制。调低不杀在飞或
 * 既有团队，只有新增常驻团队在数量达到/超过限额时被拒，回落到限额内才恢复。
 *
 * 落盘：`<instanceDir>/project-parallelism.json`，`{version:1, projects:{ "<workspaceId>":
 * {limit, updatedAt, updatedBy} }}`；原子写（tmp + rename）+ 0600。本模块严格校验：
 * 未知字段、非法 limit、路径型键、version 不符、空文件、坏 JSON 一律判损坏（fail-closed），
 * 由调用方明确上报，绝不静默当默认值或删除文件。
 *
 * 纯函数 + 可注入 stateDir；本模块不缓存、不写账本、不改工作区注册。
 */
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { join } from "node:path";

export const PROJECT_PARALLELISM_FILE = "project-parallelism.json";
export const PROJECT_PARALLELISM_VERSION = 1;
export const DEFAULT_PROJECT_PARALLEL_LIMIT = 5;
export const PROJECT_PARALLELISM_WORKSPACE_ID_MAX = 300;

const UPDATED_AT_MAX = 64;
const UPDATED_BY_MAX = 80;
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;
const DANGEROUS_KEYS = new Set(["__proto__", "constructor", "prototype", "toString", "hasOwnProperty"]);
const ROOT_KEYS = new Set(["version", "projects"]);
const ENTRY_KEYS = new Set(["limit", "updatedAt", "updatedBy"]);

function isPlainObject(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/** 路径型字符串不是稳定 workspaceId（防止把旧 workspacePath 当键写盘）。 */
export function looksLikeFilesystemPath(value) {
  if (typeof value !== "string") return false;
  const text = value.trim();
  if (!text) return false;
  return text.startsWith("/") || text.startsWith("~") || text.startsWith("\\")
    || text.includes("\\") || /^[A-Za-z]:\//.test(text);
}

/** 项目键：非空、trim 后 ≤300、无控制字符、非原型污染键、非路径型字符串。 */
export function normalizeProjectParallelismWorkspaceId(raw) {
  if (typeof raw !== "string") return null;
  const text = raw.trim();
  if (!text || text.length > PROJECT_PARALLELISM_WORKSPACE_ID_MAX) return null;
  if (CONTROL_CHARS.test(text) || DANGEROUS_KEYS.has(text)) return null;
  if (looksLikeFilesystemPath(text)) return null;
  return text;
}

/** 单项目限额：≥1 的安全整数（不设人为小上限；实际会话数由宿主与 DSH 原生容量约束）。 */
export function validateProjectParallelLimit(value) {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) {
    return { ok: false, error: "必须是 ≥1 的安全整数（整数数字）" };
  }
  return { ok: true, limit: value };
}

export function emptyProjectParallelismTable() {
  return { version: PROJECT_PARALLELISM_VERSION, projects: {} };
}

/**
 * 严格解析整张表（不丢坏条目）：任何未知顶层/条目字段、非法键或坏 limit 都返回 ok:false。
 * 返回归一后的新对象（条目字段顺序固定）。
 */
export function normalizeProjectParallelismValue(value) {
  if (!isPlainObject(value)) return { ok: false, error: "根必须是对象" };
  for (const key of Object.keys(value)) {
    if (!ROOT_KEYS.has(key)) return { ok: false, error: `未知顶层字段 ${JSON.stringify(key)}` };
  }
  if (value.version !== PROJECT_PARALLELISM_VERSION) {
    return { ok: false, error: `version 必须为 ${PROJECT_PARALLELISM_VERSION}` };
  }
  if (!isPlainObject(value.projects)) return { ok: false, error: "projects 必须是对象" };
  const projects = {};
  for (const rawId of Object.keys(value.projects)) {
    if (rawId !== rawId.trim()) return { ok: false, error: `项目键不能带首尾空白：${JSON.stringify(rawId)}` };
    const id = normalizeProjectParallelismWorkspaceId(rawId);
    if (!id) return { ok: false, error: `项目键非法：${JSON.stringify(rawId).slice(0, 120)}` };
    const rawEntry = value.projects[rawId];
    if (!isPlainObject(rawEntry)) return { ok: false, error: `项目 ${id} 的配置必须是对象` };
    for (const key of Object.keys(rawEntry)) {
      if (!ENTRY_KEYS.has(key)) return { ok: false, error: `项目 ${id} 含未知字段 ${JSON.stringify(key)}` };
    }
    const checkedLimit = validateProjectParallelLimit(rawEntry.limit);
    if (!checkedLimit.ok) return { ok: false, error: `项目 ${id} 的 limit ${checkedLimit.error}` };
    let updatedAt = null;
    if (rawEntry.updatedAt !== undefined && rawEntry.updatedAt !== null) {
      if (typeof rawEntry.updatedAt !== "string" || !rawEntry.updatedAt.trim()
        || rawEntry.updatedAt.length > UPDATED_AT_MAX || Number.isNaN(Date.parse(rawEntry.updatedAt))) {
        return { ok: false, error: `项目 ${id} 的 updatedAt 必须是合法时间字符串（≤${UPDATED_AT_MAX} 字）或 null` };
      }
      updatedAt = rawEntry.updatedAt;
    }
    let updatedBy = null;
    if (rawEntry.updatedBy !== undefined && rawEntry.updatedBy !== null) {
      if (typeof rawEntry.updatedBy !== "string") return { ok: false, error: `项目 ${id} 的 updatedBy 必须是字符串或 null` };
      const by = rawEntry.updatedBy.trim();
      if (!by || by.length > UPDATED_BY_MAX || CONTROL_CHARS.test(by)) {
        return { ok: false, error: `项目 ${id} 的 updatedBy 必须是非空、≤${UPDATED_BY_MAX} 字且无控制字符` };
      }
      updatedBy = by;
    }
    projects[id] = { limit: checkedLimit.limit, updatedAt, updatedBy };
  }
  return { ok: true, value: { version: PROJECT_PARALLELISM_VERSION, projects } };
}

/**
 * 读配置：文件不存在返回空表（默认 5）；空文件/不可读/坏 JSON/schema 不符返回 ok:false
 * （corrupt），不抛异常、不删除/改写坏文件。
 */
export function loadProjectParallelism(stateDir) {
  const empty = emptyProjectParallelismTable();
  if (typeof stateDir !== "string" || !stateDir.trim()) {
    return { ok: true, exists: false, table: empty, error: null };
  }
  const file = join(stateDir, PROJECT_PARALLELISM_FILE);
  if (!existsSync(file)) return { ok: true, exists: false, table: empty, error: null };
  let text;
  try {
    text = readFileSync(file, "utf8");
  } catch (error) {
    return { ok: false, exists: true, error: `无法读取: ${String(error?.code || error?.message || error).slice(0, 120)}` };
  }
  if (!text.trim()) return { ok: false, exists: true, error: "文件为空" };
  let raw;
  try {
    raw = JSON.parse(text);
  } catch {
    return { ok: false, exists: true, error: "不是合法 JSON" };
  }
  const checked = normalizeProjectParallelismValue(raw);
  if (!checked.ok) return { ok: false, exists: true, error: checked.error };
  return { ok: true, exists: true, table: checked.value, error: null };
}

/** 原子写配置：tmp + chmod 0600 + rename；任何失败清掉临时文件并抛出，调用方不得声称已保存。 */
export function saveProjectParallelism(stateDir, table) {
  if (typeof stateDir !== "string" || !stateDir.trim()) throw new Error("state_dir_unavailable");
  const checked = normalizeProjectParallelismValue(table);
  if (!checked.ok) throw new Error(`项目并行度表非法：${checked.error}`);
  mkdirSync(stateDir, { recursive: true });
  const file = join(stateDir, PROJECT_PARALLELISM_FILE);
  const tmp = join(stateDir, `.${PROJECT_PARALLELISM_FILE}.${process.pid}.${Date.now()}.${randomBytes(4).toString("hex")}.tmp`);
  const projects = {};
  for (const id of Object.keys(checked.value.projects).sort()) projects[id] = checked.value.projects[id];
  const text = JSON.stringify({ version: PROJECT_PARALLELISM_VERSION, projects }, null, 2) + "\n";
  try {
    writeFileSync(tmp, text, { encoding: "utf8", mode: 0o600 });
    try { chmodSync(tmp, 0o600); } catch { /* 宿主不支持 chmod 时保留已创建模式 */ }
    renameSync(tmp, file);
  } catch (error) {
    try { unlinkSync(tmp); } catch { /* 清理失败不掩盖原始错误 */ }
    throw error;
  }
  return file;
}

/**
 * 计算新表（纯函数）：
 * - workspaceId 与 limit 必须合法；表本身必须通过严格校验；
 * - 已存在同 limit → changed:false（不写盘、不记账；即使 at/by 不同）；
 * - 否则写入 {limit, updatedAt: at, updatedBy: by}。
 */
export function applyProjectParallelismLimit(table, { workspaceId, limit, at, by = null } = {}) {
  const checkedTable = normalizeProjectParallelismValue(table);
  if (!checkedTable.ok) return { ok: false, error: checkedTable.error };
  const id = normalizeProjectParallelismWorkspaceId(workspaceId);
  if (!id) return { ok: false, error: "workspaceId 必须是稳定项目标识（非空、≤300、无控制字符、非路径）" };
  const checkedLimit = validateProjectParallelLimit(limit);
  if (!checkedLimit.ok) return { ok: false, error: `limit ${checkedLimit.error}` };
  if (typeof at !== "string" || !at.trim() || at.length > UPDATED_AT_MAX || Number.isNaN(Date.parse(at))) {
    return { ok: false, error: "at 必须是合法时间字符串" };
  }
  let byText = null;
  if (by !== undefined && by !== null) {
    if (typeof by !== "string") return { ok: false, error: "by 必须是字符串或 null" };
    byText = by.trim().replace(/[\u0000-\u001f\u007f]/g, "").slice(0, UPDATED_BY_MAX) || null;
  }
  const projects = checkedTable.value.projects;
  const existing = Object.prototype.hasOwnProperty.call(projects, id) ? projects[id] : null;
  const previousLimit = existing ? existing.limit : DEFAULT_PROJECT_PARALLEL_LIMIT;
  const previousConfigured = Boolean(existing);
  if (existing && existing.limit === checkedLimit.limit) {
    return {
      ok: true, changed: false, table: { version: PROJECT_PARALLELISM_VERSION, projects: { ...projects } },
      entry: existing, previousLimit, previousConfigured, limit: checkedLimit.limit,
    };
  }
  const entry = { limit: checkedLimit.limit, updatedAt: at, updatedBy: byText };
  const nextProjects = { ...projects, [id]: entry };
  return {
    ok: true, changed: true, table: { version: PROJECT_PARALLELISM_VERSION, projects: nextProjects },
    entry, previousLimit, previousConfigured, limit: checkedLimit.limit,
  };
}

/** 读一个项目的生效配置：无显式配置时返回 limit=默认值、configured=false。 */
export function projectParallelismEntryFor(table, workspaceId) {
  const id = normalizeProjectParallelismWorkspaceId(workspaceId);
  const projects = table && typeof table === "object" && isPlainObject(table.projects) ? table.projects : null;
  if (!id || !projects) return null;
  if (!Object.prototype.hasOwnProperty.call(projects, id)) return null;
  const entry = projects[id];
  if (!isPlainObject(entry)) return null;
  const checked = validateProjectParallelLimit(entry.limit);
  if (!checked.ok) return null;
  return {
    limit: checked.limit,
    updatedAt: typeof entry.updatedAt === "string" ? entry.updatedAt : null,
    updatedBy: typeof entry.updatedBy === "string" ? entry.updatedBy : null,
  };
}
