/**
 * manuals.js — 角色手册/方法论仓库。
 *
 * 设计铁律 2：插件只做确定性搬运；「怎么写、怎么判」这类判断知识放在手册文件里，
 * 随节点 prompt 下发给对应角色，并在账本里留下 id/version/hash，可追溯可复核。
 *
 * 维护位置：
 * 1) 插件内置：`<plugin>/skill/manuals/<id>.md`，随版本发布、可 code review；
 * 2) 本机热加：`<stateDir>/manuals/<id>.md`，人类/监工可改，不进 git；
 * 3) 任务级：campaign 的 constraints 与单元 taskText（由监工作者按案件撰写）。
 *
 * 手册文件头部注释约定：
 *   <!-- manual: id=executor role=executor version=1 -->
 * 其中 role ∈ executor | verifier | integrator | cell-leader | lead | auditor | planner | supervisor；
 * 可选字段 status=active|superseded|detached、supersedes=<id>（运行期状态优先看
 * `<userDir>/.manual-meta.json`，见下）。
 * 正文可含 `## 验收清单` 小节，该小节下的 `- ` 条目会作为验收节点的核对清单。
 *
 * v3（spec 0003 §6.6 / P1-11）：
 * - 手册集有 revision：`manualSetRevision(manuals)` 直接复用 revisions.manualSetHash，
 *   不维护第二套公式；单份手册另有 `revision`（`mr_` + canonical 元数据 hash）。
 * - 保存/删除支持 expectedHash 乐观并发：集合 revision（`mh_...`）、单份内容 hash
 *   （64 hex）或单份 revision（`mr_...`）任一匹配即可；不匹配 → 409 manual_conflict。
 * - supersede/detach 用元数据（status/supersedes/supersededBy）表达，不物理删除历史；
 *   运行期状态存 `<userDir>/.manual-meta.json`，内置目录保持只读。
 * - 内置手册锁定（不可 remove/detach）；用户手册删除的二次确认由调用方（面板）负责，
 *   store 在传 options 且 confirm!==true 时返回 needsConfirm。
 * - resolve 返回 {manuals, missing, revision, errors}；显式 id 缺失或已停用进入 missing，
 *   声明 required 时 ok=false。在跑 attempt 的旧 manual hash 由 engine 冻结，
 *   本模块只保证 hash/revision 稳定。
 */

import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { canonicalJson, sha256 } from "./ledger.js";
import { manualSetHash } from "./revisions.js";

export const MANUAL_ROLES = ["executor", "verifier", "integrator", "cell-leader", "lead", "auditor", "planner", "supervisor", "values"];

/** 手册生命周期状态：active 参与下发；superseded/detached 只保留历史与审计。 */
export const MANUAL_STATUSES = Object.freeze(["active", "superseded", "detached"]);

/** 稳定的错误码（HTTP 语义由调用方映射，status 字段给出建议值）。 */
export const MANUAL_ERROR_CODES = Object.freeze({
  conflict: "manual_conflict",
  builtinLocked: "manual_builtin_locked",
  confirmRequired: "manual_confirm_required",
  notFound: "manual_not_found",
  notActive: "manual_not_active",
  invalidExpectedHash: "invalid_expected_hash",
  invalidManual: "invalid_manual",
  invalidSupersedes: "invalid_supersedes",
  readOnly: "manual_read_only",
  writeFailed: "manual_write_failed",
  deleteFailed: "manual_delete_failed",
  metadataWriteFailed: "manual_metadata_write_failed",
});

export const ROLE_FOR_KIND = {
  unit: "executor",
  verify: "verifier",
  integrate: "integrator",
  cell: "cell-leader",
  audit: "auditor",
  lead: "lead",
  planner: "planner",
  supervisor: "supervisor",
};

const HEADER_RE = /<!--\s*manual:\s*([^>]*)-->/;
const SECTION_RE = /^##\s+(.+)$/gm;
const META_FILE = ".manual-meta.json";
const META_VERSION = 1;
const SET_REVISION_RE = /^mh_[0-9a-f]{64}$/;
const MANUAL_REVISION_RE = /^mr_[0-9a-f]{64}$/;
const HASH64_RE = /^[0-9a-f]{64}$/;
const MANUAL_ID_RE = /^[a-z0-9][a-z0-9-]*$/;

function isPlainObject(value) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/** 手册 id 归一化：小写、非 [a-z0-9-] 变连字符（与 save 的旧行为一致）。 */
function normalizeManualId(value) {
  return String(value || "").trim().toLowerCase().replace(/[^a-z0-9-]/g, "-");
}

export function manualRoleForKind(kind) {
  return ROLE_FOR_KIND[kind] || "executor";
}

/** 单份手册的内容 hash（id@version + 正文；元数据不参与，保证内容 hash 稳定）。 */
export function manualHash(manual) {
  return sha256(`${manual.id}@${manual.version}\n${manual.body}`);
}

/** 参与 revision 计算的固定元数据投影；未知字段一律忽略。 */
export function normalizeManualMeta(manual) {
  if (!isPlainObject(manual)) throw new TypeError("manual 必须是普通对象");
  const id = typeof manual.id === "string" ? manual.id.trim() : "";
  if (!id) throw new TypeError("manual.id 必须是非空字符串");
  const status = MANUAL_STATUSES.includes(manual.status) ? manual.status : "active";
  const supersedes = typeof manual.supersedes === "string" && manual.supersedes.trim()
    ? manual.supersedes.trim()
    : null;
  return {
    id,
    role: typeof manual.role === "string" ? manual.role.trim() : "",
    version: manual.version === null || manual.version === undefined ? "1" : String(manual.version),
    hash: typeof manual.hash === "string" ? manual.hash : "",
    origin: typeof manual.origin === "string" && manual.origin ? manual.origin : "unknown",
    status,
    supersedes,
  };
}

/**
 * 单份手册 revision：`mr_` + sha256(canonicalJson(固定元数据投影))。
 * 内容变化（hash）或生命周期变化（status/supersedes/origin）都会换 revision。
 */
export function manualRevision(manual) {
  return `mr_${sha256(canonicalJson(normalizeManualMeta(manual)))}`;
}

/**
 * 手册集 revision：与 revisions.manualSetHash 完全同一公式（直接复用，避免两套）。
 * - 集合语义：顺序/重复不影响结果；
 * - 输入可以是手册对象，也可以是 {id,role,version,hash,...} 投影；
 * - 返回 `mh_` + 完整 sha256；空集合也有确定 revision。
 */
export function manualSetRevision(manuals) {
  const list = manuals === null || manuals === undefined ? [] : manuals;
  if (!Array.isArray(list)) throw new TypeError("manualSetRevision: manuals 必须是数组");
  return manualSetHash(list.map(normalizeManualMeta));
}

export function parseManualHeader(text) {
  const match = String(text).match(HEADER_RE);
  const fields = {};
  if (match) {
    for (const part of match[1].split(/\s+/)) {
      const at = part.indexOf("=");
      if (at > 0) fields[part.slice(0, at)] = part.slice(at + 1);
    }
  }
  return fields;
}

/**
 * 统一判定「验收清单小节」：标题含 `验收清单`（如 `## 验收清单`、`## 关键验收清单`）即命中。
 * extractChecklist 与 renderManual 共用此函数，避免一边抽出清单、一边又追加第二份。
 */
function findChecklistSection(body) {
  const text = String(body || "");
  const headings = [...text.matchAll(SECTION_RE)];
  const index = headings.findIndex((item) => /验收清单/.test(item[1]));
  if (index < 0) return null;
  const start = headings[index].index + headings[index][0].length;
  const end = index + 1 < headings.length ? headings[index + 1].index : text.length;
  return { start, end };
}

/** 抽取清单小节下的条目（标题判定与 renderManual 共用 findChecklistSection）。找不到返回 []。 */
export function extractChecklist(body) {
  const text = String(body || "");
  const section = findChecklistSection(text);
  if (!section) return [];
  return text
    .slice(section.start, section.end)
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => /^[-*]\s+/.test(line))
    .map((line) => line.replace(/^[-*]\s+/, "").trim())
    .filter(Boolean);
}

export function parseManual(raw, { id, origin = "builtin" } = {}) {
  const text = String(raw || "");
  const fields = parseManualHeader(text);
  const manualId = String(fields.id || id || "").trim();
  const role = String(fields.role || "").trim();
  const errors = [];
  if (!manualId) errors.push("manual: id 缺失");
  if (!MANUAL_ROLES.includes(role)) errors.push(`manual ${manualId || "?"}: role 非法（${role || "空"}）`);
  const body = text.replace(HEADER_RE, "").trim();
  if (!body) errors.push(`manual ${manualId || "?"}: 正文为空`);
  const version = String(fields.version || "1").trim();
  const status = String(fields.status || "active").trim() || "active";
  if (!MANUAL_STATUSES.includes(status)) {
    errors.push(`manual ${manualId || "?"}: status 非法（${status}；可选 ${MANUAL_STATUSES.join("/")}）`);
  }
  const supersedes = String(fields.supersedes || "").trim() || null;
  const manual = errors.length
    ? null
    : { id: manualId, role, version, body, origin, status, supersedes, checklist: extractChecklist(body) };
  if (manual) manual.hash = manualHash(manual);
  return { ok: errors.length === 0, manual, errors };
}

export function renderManual(manual) {
  const head = "## 角色手册";
  // W79：正文已有验收清单小节（与 extractChecklist 同一判定：标题含「验收清单」即可，含空小节）
  // 时完整回读即可，不再追加第二份清单（避免提示词重复）；
  // 仅对"结构化 checklist 有内容、正文却没有该小节"的手册保留补充清单的兼容行为。
  const body = String(manual.body ?? "");
  const bodyHasChecklist = findChecklistSection(body) !== null;
  const tail = manual.checklist?.length && !bodyHasChecklist
    ? ["", "本手册的验收清单（验收时逐条核对）：", ...manual.checklist.map((line) => `- ${line}`)]
    : [];
  return [head, body, ...tail].join("\n");
}

export function resolveManualDirs(config = {}) {
  const dirs = [];
  if (config.bundledDir) dirs.push({ path: config.bundledDir, origin: "builtin" });
  if (config.userDir) dirs.push({ path: config.userDir, origin: "user" });
  return dirs;
}

/** 读取 `<userDir>/.manual-meta.json` 的单条记录；非法值回退为默认值。 */
function sanitizeMetaEntry(id, entry) {
  const status = MANUAL_STATUSES.includes(entry?.status) ? entry.status : "active";
  const supersedes = typeof entry?.supersedes === "string" && entry.supersedes.trim()
    ? entry.supersedes.trim()
    : null;
  const supersededBy = typeof entry?.supersededBy === "string" && entry.supersededBy.trim()
    ? entry.supersededBy.trim()
    : null;
  return {
    id,
    status,
    supersedes,
    supersededBy,
    updatedAt: typeof entry?.updatedAt === "string" && entry.updatedAt ? entry.updatedAt : null,
    actor: typeof entry?.actor === "string" && entry.actor ? entry.actor : null,
  };
}

function metaIsDefault(entry) {
  return entry.status === "active" && !entry.supersedes && !entry.supersededBy;
}

export class ManualStore {
  constructor({ dirs = [] } = {}) {
    this.dirs = dirs;
    this.manuals = new Map();
    this.errors = [];
    this._meta = new Map();
    this._metaKey = null;
  }

  init() {
    this._stats = new Map();
    this._metaKey = null;
    return this.refresh();
  }

  /** 热加载：按 mtime+size 判断，变化的手册即时生效（长跑期间改手册不必重启插件）。 */
  refresh() {
    const next = new Map();
    const errors = [];
    const stats = new Map();
    this._loadMeta(errors);
    for (const dir of this.dirs) {
      if (!dir?.path || !existsSync(dir.path)) continue;
      let files = [];
      try {
        files = readdirSync(dir.path).filter((name) => /\.md$/i.test(name));
      } catch (error) {
        errors.push(`读取手册目录失败 ${dir.path}: ${error.message}`);
        continue;
      }
      for (const file of files.sort()) {
        const full = join(dir.path, file);
        let info;
        try {
          info = statSync(full);
        } catch {
          continue;
        }
        const key = `${info.mtimeMs}:${info.size}`;
        const cached = this._stats?.get(full);
        if (cached && cached.key === key) {
          stats.set(full, cached);
          next.set(cached.manual.id, cached.manual);
          continue;
        }
        try {
          const raw = readFileSync(full, "utf8");
          const parsed = parseManual(raw, { id: file.replace(/\.md$/i, ""), origin: dir.origin });
          if (!parsed.ok) {
            errors.push(...parsed.errors);
            continue;
          }
          // 同名后读覆盖（user 目录在 builtin 之后，因此热加优先）。
          stats.set(full, { key, manual: parsed.manual });
          next.set(parsed.manual.id, parsed.manual);
        } catch (error) {
          errors.push(`读取手册失败 ${full}: ${error.message}`);
        }
      }
    }
    this._stats = stats;
    this.manuals = next;
    this.errors = errors;
    return this;
  }

  /** 读取运行期元数据 overlay；文件不存在/无用户目录时为空。解析失败保留旧值（fail-closed）。 */
  _loadMeta(errors = []) {
    const dir = this.userDir();
    if (!dir) {
      this._meta = new Map();
      this._metaKey = "no-user-dir";
      return;
    }
    const file = join(dir, META_FILE);
    let info;
    try {
      info = statSync(file);
    } catch {
      this._meta = new Map();
      this._metaKey = "absent";
      return;
    }
    const key = `${info.mtimeMs}:${info.size}`;
    if (this._metaKey === key) return;
    try {
      const parsed = JSON.parse(readFileSync(file, "utf8"));
      const entries = isPlainObject(parsed?.entries) ? parsed.entries : {};
      const meta = new Map();
      for (const [id, entry] of Object.entries(entries)) {
        if (!id || !isPlainObject(entry)) continue;
        const clean = sanitizeMetaEntry(id, entry);
        if (!metaIsDefault(clean)) meta.set(id, clean);
      }
      this._meta = meta;
      this._metaKey = key;
    } catch (error) {
      errors.push(`读取手册元数据失败 ${file}: ${error.message}`);
    }
  }

  /** 原子写 overlay；成功后下次 refresh 会重新读取。 */
  _writeMeta(entries) {
    const dir = this.userDir();
    if (!dir) return { ok: false, errors: ["未配置用户手册目录"] };
    const file = join(dir, META_FILE);
    const payload = {
      version: META_VERSION,
      updatedAt: new Date().toISOString(),
      entries,
    };
    try {
      mkdirSync(dir, { recursive: true });
      const temp = `${file}.${process.pid}.${Date.now()}.tmp`;
      writeFileSync(temp, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
      renameSync(temp, file);
    } catch (error) {
      return { ok: false, errors: [`写手册元数据失败：${error.message}`] };
    }
    this._metaKey = null;
    return { ok: true, file };
  }

  /**
   * 原子应用一组元数据变更：值为对象则合并，为 null 则删除该条。
   * 只保留非默认状态（非 active 或有 supersedes/supersededBy），避免 overlay 无限膨胀。
   */
  _applyMeta(patch = {}) {
    const entries = {};
    for (const [id, entry] of this._meta || []) entries[id] = { ...entry, id };
    for (const [id, entry] of Object.entries(patch)) {
      if (entry === null) {
        delete entries[id];
      } else {
        entries[id] = { ...(entries[id] || {}), ...entry, id };
      }
    }
    const kept = new Map();
    for (const [id, entry] of Object.entries(entries)) {
      const clean = sanitizeMetaEntry(id, entry);
      if (!metaIsDefault(clean)) kept.set(id, clean);
    }
    const written = this._writeMeta(Object.fromEntries(kept));
    if (written.ok) this._meta = kept;
    return written;
  }

  /** 合并文件解析结果 + 运行期元数据，得到对外视图（含 hash/revision/locked/status）。 */
  _view(manual) {
    const meta = this._meta?.get(manual.id) || null;
    const status = meta && MANUAL_STATUSES.includes(meta.status)
      ? meta.status
      : (MANUAL_STATUSES.includes(manual.status) ? manual.status : "active");
    const supersedes = meta && meta.supersedes ? meta.supersedes : (manual.supersedes || null);
    const view = {
      ...manual,
      status,
      supersedes,
      supersededBy: meta?.supersededBy || null,
      statusUpdatedAt: meta?.updatedAt || null,
      locked: manual.origin === "builtin",
    };
    if (!view.hash) view.hash = manualHash(view);
    view.revision = manualRevision(view);
    return view;
  }

  /**
   * 校验乐观并发 token：
   * - `mh_` + 64hex → 与当前手册集 revision 比较；
   * - 64hex → 与当前同名手册内容 hash 比较（手册不存在 → 冲突）；
   * - `mr_` + 64hex → 与当前同名手册 revision 比较；
   * - undefined/null → 不校验（旧调用兼容）。
   * 返回 null 表示通过；否则返回可直接透传的错误结果对象。
   */
  _checkExpectedHash(id, expectedHash) {
    if (expectedHash === null || expectedHash === undefined) return null;
    if (typeof expectedHash !== "string" || !expectedHash.trim()) {
      return this._invalidExpectedHash(expectedHash);
    }
    const text = expectedHash.trim();
    if (SET_REVISION_RE.test(text)) {
      const current = this.revision();
      return current === text ? null : this._conflictResult(text, current);
    }
    if (MANUAL_REVISION_RE.test(text)) {
      const manual = this.manuals.get(id);
      const current = manual ? this._view(manual).revision : null;
      return current === text ? null : this._conflictResult(text, current);
    }
    if (HASH64_RE.test(text)) {
      const manual = this.manuals.get(id);
      const current = manual ? manual.hash : null;
      return current === text ? null : this._conflictResult(text, current);
    }
    return this._invalidExpectedHash(text);
  }

  _invalidExpectedHash(value) {
    const message = "expectedHash 必须是 mh_/mr_ + 64 位小写十六进制，或 64 位小写十六进制内容 hash";
    return {
      ok: false,
      code: MANUAL_ERROR_CODES.invalidExpectedHash,
      status: 422,
      error: message,
      errors: [message],
      expectedHash: typeof value === "string" ? value : null,
    };
  }

  _conflictResult(expectedHash, currentHash) {
    const current = currentHash || "（不存在）";
    const message = `手册已变化：expectedHash=${expectedHash}，当前=${current}`;
    return {
      ok: false,
      code: MANUAL_ERROR_CODES.conflict,
      status: 409,
      error: message,
      errors: [message],
      expectedHash,
      currentHash: currentHash || null,
      revision: this.revision(),
    };
  }

  userDir() {
    const user = this.dirs.find((dir) => dir?.origin === "user" && dir.path);
    return user ? user.path : null;
  }

  /** 当前手册集 revision（含 superseded/detached 历史；任何状态变化都会换 revision）。 */
  revision() {
    return manualSetRevision(this.list(undefined, { includeInactive: true }));
  }

  /**
   * 保存/覆盖一份用户手册（写 <stateDir>/manuals/<id>.md，不进 git）。
   * 旧签名 `save({id,role,version,body,text})` 保持不变；第二个参数可选：
   * `{expectedHash, actor, supersedes}`（supersedes 也可放在第一个参数里）。
   * 返回 {ok, manual, revision, previousHash, previousRevision, superseded, errors?}。
   */
  save(input = {}, options = {}) {
    this.refresh();
    const dir = this.userDir();
    if (!dir) {
      return { ok: false, code: MANUAL_ERROR_CODES.readOnly, status: 409, errors: ["未配置用户手册目录"] };
    }
    const manualId = normalizeManualId(input?.id);
    if (!manualId || !MANUAL_ID_RE.test(manualId)) {
      return {
        ok: false, code: MANUAL_ERROR_CODES.invalidManual, status: 422,
        errors: ["手册 id 非法（需小写字母/数字/连字符）"],
      };
    }
    const role = String(input?.role || "");
    if (!MANUAL_ROLES.includes(role)) {
      return {
        ok: false, code: MANUAL_ERROR_CODES.invalidManual, status: 422,
        errors: [`role 非法：${role || "空"}`],
      };
    }
    const versionText = String(input?.version || "1").trim() || "1";
    const raw = String(input?.text ?? input?.body ?? "").trim();
    if (!raw) {
      return { ok: false, code: MANUAL_ERROR_CODES.invalidManual, status: 422, errors: ["正文为空"] };
    }

    const stale = this._checkExpectedHash(manualId, options?.expectedHash);
    if (stale) return stale;

    const supersedes = normalizeManualId(input?.supersedes) || null;
    const previous = this.manuals.get(manualId) ? this._view(this.manuals.get(manualId)) : null;
    if (supersedes) {
      if (supersedes === manualId) {
        return {
          ok: false, code: MANUAL_ERROR_CODES.invalidSupersedes, status: 422,
          errors: ["手册不能 supersede 自身"],
        };
      }
      const target = this.manuals.get(supersedes);
      if (!target) {
        return {
          ok: false, code: MANUAL_ERROR_CODES.notFound, status: 422,
          errors: [`要取代的手册不存在：${supersedes}`],
        };
      }
      const targetView = this._view(target);
      if (targetView.status !== "active") {
        return {
          ok: false, code: MANUAL_ERROR_CODES.notActive, status: 409,
          errors: [`手册 ${supersedes} 已 ${targetView.status}，不能再被取代`],
        };
      }
    }

    const headerFields = [`id=${manualId}`, `role=${role}`, `version=${versionText}`];
    if (supersedes) headerFields.push(`supersedes=${supersedes}`);
    const header = `<!-- manual: ${headerFields.join(" ")} -->`;
    const content = /^<!--\s*manual:/.test(raw) ? raw : `${header}\n\n${raw}`;
    const parsed = parseManual(content, { id: manualId, origin: "user" });
    if (!parsed.ok) {
      return { ok: false, code: MANUAL_ERROR_CODES.invalidManual, status: 422, errors: parsed.errors };
    }
    try {
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, `${manualId}.md`), content.endsWith("\n") ? content : `${content}\n`, "utf8");
    } catch (error) {
      return {
        ok: false, code: MANUAL_ERROR_CODES.writeFailed, status: 500,
        errors: [`写手册失败：${error.message}`],
      };
    }

    const now = new Date().toISOString();
    const actor = options?.actor ?? input?.actor ?? null;
    const patch = {};
    if (supersedes) {
      patch[supersedes] = {
        status: "superseded", supersedes: null, supersededBy: manualId, updatedAt: now, actor,
      };
      patch[manualId] = {
        status: "active", supersedes, supersededBy: null, updatedAt: now, actor,
      };
    } else {
      // 同名重新保存 = 复活为 active，清掉历史 overlay。
      patch[manualId] = null;
    }
    const written = this._applyMeta(patch);
    this.refresh();
    const manual = this.get(manualId);
    if (!written.ok) {
      return {
        ok: false, code: MANUAL_ERROR_CODES.metadataWriteFailed, status: 500,
        errors: written.errors, manual,
      };
    }
    return {
      ok: true,
      manual,
      revision: this.revision(),
      previousHash: previous?.hash || null,
      previousRevision: previous?.revision || null,
      superseded: supersedes,
      actor,
    };
  }

  /**
   * 删除用户手册；内置手册不可删除（可保存同名 user 版本覆盖）。
   * 旧签名 `remove(id)` 保持立即删除（兼容）；传 options 时必须 `confirm:true`：
   * - options 未确认 → {ok:false, needsConfirm:true, code:"manual_confirm_required"}；
   * - options.expectedHash 冲突 → 409 manual_conflict；
   * - 删除成功返回 {ok:true, id, removed, revision}。
   */
  remove(id, options = null) {
    this.refresh();
    const manualId = String(id || "").trim();
    const entry = this.manuals.get(manualId);
    if (!entry) {
      const message = `手册不存在：${manualId}`;
      return { ok: false, code: MANUAL_ERROR_CODES.notFound, status: 404, error: message, errors: [message] };
    }
    const view = this._view(entry);
    if (view.locked) {
      const message = "内置手册不可删除（可新建同名用户版本覆盖）";
      return {
        ok: false, code: MANUAL_ERROR_CODES.builtinLocked, status: 409,
        error: message, errors: [message], manual: view,
      };
    }
    if (options && typeof options === "object" && options.confirm !== true) {
      const message = `删除用户手册 ${manualId} 需二次确认（confirm:true）`;
      return {
        ok: false, needsConfirm: true, code: MANUAL_ERROR_CODES.confirmRequired, status: 409,
        error: message, errors: [message], manual: view,
      };
    }
    const stale = this._checkExpectedHash(manualId, options?.expectedHash);
    if (stale) return stale;

    const dir = this.userDir();
    const file = dir ? join(dir, `${manualId}.md`) : null;
    if (!file || !existsSync(file)) {
      const message = `手册文件不存在：${manualId}`;
      return { ok: false, code: MANUAL_ERROR_CODES.notFound, status: 404, error: message, errors: [message] };
    }
    try {
      rmSync(file);
    } catch (error) {
      const message = `删除失败：${error.message}`;
      return { ok: false, code: MANUAL_ERROR_CODES.deleteFailed, status: 500, error: message, errors: [message] };
    }
    const result = { ok: true, id: manualId, removed: view, actor: options?.actor ?? null };
    if (this._meta?.has(manualId)) {
      const written = this._applyMeta({ [manualId]: null });
      if (!written.ok) result.warnings = written.errors;
    }
    this.refresh();
    result.revision = this.revision();
    return result;
  }

  /**
   * 停用一份手册（不删文件、不动内容 hash）：status=detached，resolve 不再注入。
   * detach 幂等；superseded/detached 由 supersede 流程或本方法产生。
   * 内置手册锁定（不可 detach）；expectedHash 冲突语义同 save/remove。
   */
  detach(id, options = {}) {
    this.refresh();
    const manualId = String(id || "").trim();
    const entry = this.manuals.get(manualId);
    if (!entry) {
      const message = `手册不存在：${manualId}`;
      return { ok: false, code: MANUAL_ERROR_CODES.notFound, status: 404, error: message, errors: [message] };
    }
    const view = this._view(entry);
    if (view.locked) {
      const message = "内置手册不可停用（可新建同名用户版本覆盖后停用）";
      return {
        ok: false, code: MANUAL_ERROR_CODES.builtinLocked, status: 409,
        error: message, errors: [message], manual: view,
      };
    }
    const stale = this._checkExpectedHash(manualId, options?.expectedHash);
    if (stale) return stale;
    if (view.status === "detached") {
      return {
        ok: true, unchanged: true, id: manualId, status: "detached",
        manual: view, revision: this.revision(), actor: options?.actor ?? null,
      };
    }
    if (view.status === "superseded") {
      const message = `手册 ${manualId} 已被取代（${view.supersededBy || "新版本"}），不能 detach`;
      return {
        ok: false, code: MANUAL_ERROR_CODES.notActive, status: 409,
        error: message, errors: [message], manual: view,
      };
    }
    const written = this._applyMeta({
      [manualId]: {
        status: "detached", supersedes: view.supersedes, supersededBy: null,
        updatedAt: new Date().toISOString(), actor: options?.actor ?? null,
      },
    });
    if (!written.ok) {
      return {
        ok: false, code: MANUAL_ERROR_CODES.metadataWriteFailed, status: 500,
        errors: written.errors,
      };
    }
    this.refresh();
    return {
      ok: true, id: manualId, status: "detached",
      manual: this.get(manualId), revision: this.revision(), actor: options?.actor ?? null,
    };
  }

  /**
   * 列表：默认只返回 active 手册（保持旧行为，引擎默认下发不受历史影响）。
   * `list(role)` / `list({role, includeInactive})` / `list(role, {includeInactive})` 均可。
   * 每项带 origin/hash/revision/locked/status/supersedes/supersededBy。
   */
  list(role, options = {}) {
    if (role && typeof role === "object") {
      options = role;
      role = options.role;
    }
    const includeInactive = Boolean(options?.includeInactive);
    this.refresh();
    let items = [...this.manuals.values()].map((manual) => this._view(manual));
    if (!includeInactive) items = items.filter((item) => item.status === "active");
    if (role) items = items.filter((item) => item.role === role);
    return items.sort((a, b) => a.id.localeCompare(b.id));
  }

  /** 含 superseded/detached 的完整历史视图（面板历史 tab 用）。 */
  history() {
    return this.list(undefined, { includeInactive: true });
  }

  /** 读取单份手册（含历史状态；是否下发由 resolve 决定）。 */
  get(id) {
    this.refresh();
    const manual = this.manuals.get(String(id || "").trim());
    return manual ? this._view(manual) : null;
  }

  /**
   * 解析要下发的手册。
   * 旧签名 `resolve({ids, role})` 保持兼容；新签名 `resolve(ids, {required, role})`。
   * 返回 {manuals, missing, inactive, revision, errors, required, ok, requiredMissing}：
   * - 显式 id 不存在 → missing[{reason:"missing"}] + errors（旧行为）；
   * - 显式 id 已停用/被取代 → missing[{reason:"inactive",status}]，不注入；
   * - required=true 时 ok=false（调用方据此让计划期失败）；缺省 required=false 只报 errors。
   */
  resolve(idsOrOptions, options = {}) {
    let ids = null;
    let role = null;
    let required = false;
    if (Array.isArray(idsOrOptions)) {
      ids = idsOrOptions;
      role = options?.role ?? null;
      required = options?.required === true;
    } else if (idsOrOptions && typeof idsOrOptions === "object") {
      ids = Array.isArray(idsOrOptions.ids) ? idsOrOptions.ids : null;
      role = idsOrOptions.role ?? options?.role ?? null;
      required = idsOrOptions.required === true || options?.required === true;
    } else if (typeof idsOrOptions === "string" && idsOrOptions.trim()) {
      ids = [idsOrOptions];
      role = options?.role ?? null;
      required = options?.required === true;
    }
    this.refresh();
    const errors = [];
    const missing = [];
    const inactive = [];
    if (ids && ids.length) {
      const picked = [];
      const seen = new Set();
      for (const raw of ids) {
        const id = String(raw ?? "").trim();
        if (!id || seen.has(id)) continue;
        seen.add(id);
        const manual = this.manuals.get(id);
        if (!manual) {
          missing.push({ id, reason: "missing" });
          errors.push(`未知手册：${id}`);
          continue;
        }
        const view = this._view(manual);
        if (view.status !== "active") {
          missing.push({ id, reason: "inactive", status: view.status });
          inactive.push({ id, status: view.status });
          errors.push(`手册已停用：${id}（status=${view.status}）`);
          continue;
        }
        picked.push(view);
      }
      return {
        manuals: picked,
        missing,
        inactive,
        revision: manualSetRevision(picked),
        errors,
        required,
        requiredMissing: required && missing.length > 0,
        ok: !required || missing.length === 0,
      };
    }
    const picked = role ? this.list(role) : this.list();
    return {
      manuals: picked,
      missing: [],
      inactive: [],
      revision: manualSetRevision(picked),
      errors,
      required,
      requiredMissing: false,
      ok: true,
    };
  }
}
