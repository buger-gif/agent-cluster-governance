/**
 * supervisor-archive.js — 监工归档（人类收纳维度）。
 *
 * 为什么需要：终于量上以后，`GET /api/state` 会同时列出正在跑的监工、已结束的历史监工、
 * 以及非监工创建的历史任务（`__unbound__`）。人类只想看「还在管的事」，但归档**不能删除**
 * campaign / 账本 / 会话，否则失去可复核性；所以这里只持久化一条「人类把哪个监工收起来了」
 * 的事实，读路径默认隐藏、可随时取消归档。
 *
 * 落盘：`<stateDir>/supervisor-archive.json`，`{version:1, archived:{key:{archivedAt,by,note}}}`，
 * 原子写（tmp + rename）、0600。key 与 server.supervisorKeyOf / panel.supervisorKey 同口径：
 * `s:<sessionId>` | `a:<agent>` | `__unbound__`。
 *
 * 同时导出「该监工是否仍有未决人类动作」，归档路由用它提示人类：还有待决策的监工照样能归档
 * （数据不丢），但面板会保留「已归档 · 有待决策」的提示，避免把正在等他审批的监工藏没了却不知道。
 */

import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export const ARCHIVE_FILE = "supervisor-archive.json";
export const ARCHIVE_VERSION = 1;
export const UNBOUND_ARCHIVE_KEY = "__unbound__";
const MAX_KEY_LENGTH = 220;
const MAX_NOTE_LENGTH = 300;
const KEY_PATTERN = /^(?:s|a):[^\r\n]{1,200}$/;

/** 严格收口归档键：面板与服务端都只认三种形态，其他一律 fail-closed。 */
export function normalizeSupervisorArchiveKey(raw) {
  if (typeof raw !== "string") return null;
  const text = raw.trim();
  if (!text || text.length > MAX_KEY_LENGTH) return null;
  if (text === UNBOUND_ARCHIVE_KEY) return text;
  if (KEY_PATTERN.test(text)) return text;
  return null;
}

export function emptySupervisorArchive() {
  return { version: ARCHIVE_VERSION, archived: {} };
}

function normalizeEntry(entry) {
  const source = entry && typeof entry === "object" ? entry : {};
  return {
    archivedAt: typeof source.archivedAt === "string" && source.archivedAt.trim() ? source.archivedAt.trim() : null,
    by: typeof source.by === "string" && source.by.trim() ? source.by.trim().slice(0, 80) : null,
    note: typeof source.note === "string" ? source.note.trim().slice(0, MAX_NOTE_LENGTH) : "",
  };
}

/**
 * 把任意输入归一成合法归档表：非法键与非法字段静默丢弃（读路径不能因为一条坏数据整体失败），
 * 坏 JSON 由 loadSupervisorArchive 标记 corrupt，面板可提示人类重写。
 */
export function normalizeSupervisorArchive(value) {
  const archive = emptySupervisorArchive();
  if (!value || typeof value !== "object" || Array.isArray(value)) return archive;
  const raw = value.archived;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return archive;
  for (const [key, entry] of Object.entries(raw)) {
    const normalizedKey = normalizeSupervisorArchiveKey(key);
    if (!normalizedKey) continue;
    archive.archived[normalizedKey] = normalizeEntry(entry);
  }
  return archive;
}

/** 读归档表；文件不存在返回空表，损坏返回 `corrupt:true` 的空表（不抛、不静默删文件）。 */
export function loadSupervisorArchive(stateDir) {
  const archive = emptySupervisorArchive();
  archive.corrupt = false;
  if (!stateDir) return archive;
  const file = join(stateDir, ARCHIVE_FILE);
  if (!existsSync(file)) return archive;
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8"));
    const normalized = normalizeSupervisorArchive(parsed);
    normalized.corrupt = false;
    return normalized;
  } catch {
    const fallback = emptySupervisorArchive();
    fallback.corrupt = true;
    return fallback;
  }
}

/** 原子写归档表（同目录 tmp + rename），返回最终路径。 */
export function saveSupervisorArchive(stateDir, archive) {
  if (!stateDir) throw new Error("state_dir_unavailable");
  const normalized = normalizeSupervisorArchive(archive);
  mkdirSync(stateDir, { recursive: true });
  const file = join(stateDir, ARCHIVE_FILE);
  const tmp = join(stateDir, `.${ARCHIVE_FILE}.${process.pid}.${Date.now()}.tmp`);
  writeFileSync(tmp, JSON.stringify(normalized) + "\n", { encoding: "utf8", mode: 0o600 });
  try {
    chmodSync(tmp, 0o600);
  } catch {
    /* 某些文件系统不支持 chmod：权限已由 mode 兜底 */
  }
  renameSync(tmp, file);
  return file;
}
