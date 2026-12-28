/**
 * workspace-path.js — DSH 0.4 工作区路径归一。
 *
 * 0.4 的 workspaceRegistry 实体（Workspace.list/get/resolveByPath 返回值）没有 `.path`，
 * 主目录只能通过 `registry.environments.mainDirectory(entity.defaultEnvironmentId)` 读取；
 * 只有明确的工作区视图（WorkspaceView，如宿主 list_workspace 输出，带 `.path`）才读 `.path`。
 * 这里只做 0.4 单一契约，不保留旧版实体字段回退；异常实体不抛错（由调用方跳过或降级）。
 */
import fs from "node:fs";
import path from "node:path";

function nonEmptyString(value) {
  return typeof value === "string" && value.trim() ? value.trim() : "";
}

/**
 * 读取 workspaceRegistry 实体的主目录（唯一 0.4 入口）。
 * @param {object} registry workspaceRegistry（可空）
 * @param {object} entity Workspace 实体（需带 defaultEnvironmentId）
 * @returns {string} 主目录路径；环境缺失/异常/无 id 时返回 ""
 */
export function workspaceMainDirectory(registry, entity) {
  if (!entity || typeof entity !== "object") return "";
  const environmentId = nonEmptyString(entity.defaultEnvironmentId);
  const environments = registry && typeof registry === "object" ? registry.environments : null;
  if (!environmentId || !environments || typeof environments.mainDirectory !== "function") return "";
  try {
    return nonEmptyString(environments.mainDirectory(environmentId));
  } catch {
    return "";
  }
}

/** 读取明确的工作区视图（WorkspaceView）路径：只有 `.path`。 */
export function workspaceViewPath(view) {
  if (!view || typeof view !== "object") return "";
  return nonEmptyString(view.path);
}

/** 只读规范化路径（存在则 realpath，否则 resolve）；不写盘。 */
export function canonicalWorkspacePath(value) {
  const text = nonEmptyString(value);
  if (!text) return "";
  try {
    return typeof fs.realpathSync.native === "function" ? fs.realpathSync.native(text) : fs.realpathSync(text);
  } catch {
    return path.resolve(text);
  }
}

/** 两个路径是否指向同一目录；空路径不算相等。 */
export function sameWorkspacePath(left, right) {
  const canonical = canonicalWorkspacePath(left);
  return Boolean(canonical) && canonical === canonicalWorkspacePath(right);
}

/** 实体主目录是否与给定工作区路径指向同一目录（0.4 实体无 .path）。 */
export function workspaceMatchesCanonicalPath(registry, entity, targetPath) {
  const directory = workspaceMainDirectory(registry, entity);
  return Boolean(directory) && path.resolve(directory) === path.resolve(String(targetPath || ""));
}

/** 引擎/工具用的注册表实体行：单个异常实体跳过，不炸掉整个列表。 */
export function workspaceToolRows(registry) {
  if (!registry || typeof registry.list !== "function") return null;
  try {
    const listed = registry.list();
    if (!Array.isArray(listed)) return null;
    const rows = [];
    for (const ws of listed) {
      if (!ws || typeof ws !== "object") continue;
      const wsPath = workspaceMainDirectory(registry, ws);
      if (!wsPath) continue;
      rows.push({
        id: String(ws.id || ""),
        title: String(ws.title || ""),
        path: wsPath,
        exists: true,
        sessions: Array.isArray(ws.sessionIds) ? ws.sessionIds.length : 0,
      });
    }
    return rows;
  } catch {
    return null;
  }
}

/** 面板可选工作区行（只暴露 id/标题/路径/状态）；limit 截断。 */
export function workspaceDisplayRows(registry, items, limit = 20) {
  const rows = [];
  for (const item of Array.isArray(items) ? items : []) {
    if (!item || item.status === "missing-dir") continue;
    const directory = workspaceMainDirectory(registry, item);
    if (!directory) continue;
    rows.push({
      id: item.id,
      title: item.title || directory.split("/").pop(),
      path: directory,
      status: item.status || null,
    });
    if (rows.length >= limit) break;
  }
  return rows;
}
