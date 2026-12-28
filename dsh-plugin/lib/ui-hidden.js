/**
 * ui-hidden.js — 事业群「面板删除」（软隐藏，W59）。
 *
 * 为什么需要：面板的「事业群」是按 campaign.workspace 字符串分组的纯投影，冒烟残留与
 * 临时目录会把列表撑爆。人类委托人要求能在 UI 里删掉事业群——**只从面板主列表移除**，
 * 与 DSH 工作区注册无关：绝不删改工作区注册、campaign、账本历史或会话。
 *
 * 落盘：`<stateDir>/ui-hidden.json`，`{version:1, hidden:{"<workspace key>":{hiddenAt,by,note}}}`，
 * 原子写（tmp + rename）、0600。key 就是面板分组键：`campaign.workspace` 原串；
 * 空路径分组用哨兵 `__unassigned__`。读路径对非法键静默丢弃、坏 JSON 标 `corrupt:true`
 * 并返回空表（不抛、不删文件）。
 *
 * 自动收起（无项目负责人记录且无非终态 campaign）不需要写这里，是面板的默认显示规则；
 * 本文件只记「人类显式删掉/恢复」的事实。
 *
 * 项目卡片删除另存 `hiddenProjects`：项目卡是从 campaign/团队/报告/指标/名册等现算的投影，
 * 没有可删的单一「项目表」。删除卡片只把完整项目投影 id 记在这里，同样绝不改工作、会话、
 * 文件或账本历史；`hidden` 是旧事业群分组键，两表独立，互不替删。
 */

import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export const UI_HIDDEN_FILE = "ui-hidden.json";
export const UI_HIDDEN_VERSION = 1;
export const UNASSIGNED_WORKSPACE_KEY = "__unassigned__";
const MAX_KEY_LENGTH = 1024;
const MAX_NOTE_LENGTH = 300;
const MAX_BY_LENGTH = 80;
const DANGEROUS_KEYS = new Set(["__proto__", "constructor", "prototype", "toString", "hasOwnProperty"]);

/** 严格收口隐藏键：非空、无控制字符、≤1024 字符；路径按原串保存（只去首尾空白）。 */
export function normalizeHiddenWorkspaceKey(raw) {
  if (typeof raw !== "string") return null;
  if (/[\u0000-\u001f\u007f]/.test(raw)) return null;
  const text = raw.trim();
  if (!text || text.length > MAX_KEY_LENGTH) return null;
  if (DANGEROUS_KEYS.has(text)) return null;
  return text;
}

/** 项目卡投影 id：`project:` 前缀；只做存储键收口，存在性由服务端按当前投影核对。 */
export function normalizeHiddenProjectId(raw) {
  const text = normalizeHiddenWorkspaceKey(raw);
  if (!text || !text.startsWith("project:") || text.length <= "project:".length) return null;
  return text;
}

export function emptyUiHidden() {
  return { version: UI_HIDDEN_VERSION, hidden: {}, hiddenProjects: {} };
}

function normalizeEntry(entry, fallbackAt) {
  const source = entry && typeof entry === "object" && !Array.isArray(entry) ? entry : {};
  const at = typeof source.hiddenAt === "string" && source.hiddenAt.trim() ? source.hiddenAt.trim().slice(0, 40) : fallbackAt;
  return {
    hiddenAt: at,
    by: typeof source.by === "string" && source.by.trim() ? source.by.trim().slice(0, MAX_BY_LENGTH) : null,
    note: typeof source.note === "string" ? source.note.trim().slice(0, MAX_NOTE_LENGTH) : "",
  };
}

function normalizeProjectEntry(entry, fallbackAt) {
  const source = entry && typeof entry === "object" && !Array.isArray(entry) ? entry : {};
  const at = typeof source.hiddenAt === "string" && source.hiddenAt.trim() ? source.hiddenAt.trim().slice(0, 40) : fallbackAt;
  return {
    hiddenAt: at,
    by: typeof source.by === "string" && source.by.trim() ? source.by.trim().slice(0, MAX_BY_LENGTH) : null,
    name: typeof source.name === "string" ? source.name.trim().slice(0, 160) : "",
    note: typeof source.note === "string" ? source.note.trim().slice(0, MAX_NOTE_LENGTH) : "",
  };
}

/**
 * 把任意输入归一成合法隐藏表：非法键与非法字段静默丢弃（读路径不能因一条坏数据整体失败）。
 */
export function normalizeUiHidden(value) {
  const table = emptyUiHidden();
  if (!value || typeof value !== "object" || Array.isArray(value)) return table;
  const raw = value.hidden;
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    for (const [key, entry] of Object.entries(raw)) {
      const normalizedKey = normalizeHiddenWorkspaceKey(key);
      if (!normalizedKey) continue;
      table.hidden[normalizedKey] = normalizeEntry(entry, null);
    }
  }
  const rawProjects = value.hiddenProjects;
  if (rawProjects && typeof rawProjects === "object" && !Array.isArray(rawProjects)) {
    for (const [key, entry] of Object.entries(rawProjects)) {
      const normalizedKey = normalizeHiddenProjectId(key);
      if (!normalizedKey) continue;
      table.hiddenProjects[normalizedKey] = normalizeProjectEntry(entry, null);
    }
  }
  return table;
}

/** 读隐藏表；文件不存在返回空表，损坏返回 `corrupt:true` 的空表（不抛、不静默删文件）。 */
export function loadUiHidden(stateDir) {
  const table = emptyUiHidden();
  table.corrupt = false;
  if (!stateDir) return table;
  const file = join(stateDir, UI_HIDDEN_FILE);
  if (!existsSync(file)) return table;
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      const bad = emptyUiHidden();
      bad.corrupt = true;
      return bad;
    }
    const normalized = normalizeUiHidden(parsed);
    normalized.corrupt = false;
    return normalized;
  } catch {
    const fallback = emptyUiHidden();
    fallback.corrupt = true;
    return fallback;
  }
}

/** 原子写隐藏表（同目录 tmp + rename），返回最终路径。 */
export function saveUiHidden(stateDir, table) {
  if (!stateDir) throw new Error("state_dir_unavailable");
  const normalized = normalizeUiHidden(table);
  mkdirSync(stateDir, { recursive: true });
  const file = join(stateDir, UI_HIDDEN_FILE);
  const tmp = join(stateDir, `.${UI_HIDDEN_FILE}.${process.pid}.${Date.now()}.tmp`);
  writeFileSync(tmp, JSON.stringify(normalized) + "\n", { encoding: "utf8", mode: 0o600 });
  try {
    chmodSync(tmp, 0o600);
  } catch {
    /* 某些文件系统不支持 chmod：权限已由 mode 兜底 */
  }
  renameSync(tmp, file);
  return file;
}
