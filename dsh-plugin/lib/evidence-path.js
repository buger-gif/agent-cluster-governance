/**
 * evidence-path.js — 工作区路径规范化与 provenance 绝对路径归属（只读、无写盘）。
 *
 * 相对路径按 workspace 归一；绝对路径必须落在 workspaceRoot 内（realpath 规范化，
 * 防 symlink/.. 逃逸），否则返回 null，由上层记为 invalid_path。
 */
import nodeFs from "node:fs";
import nodePath from "node:path";

/** 规范化 workspace 相对路径；返回 null 表示非法（绝对路径/盘符/.. 逃逸/反斜杠）。 */
export function normalizeRelPath(raw) {
  if (typeof raw !== "string") return null;
  let p = raw.trim().replace(/\\/g, "/");
  if (!p || p.startsWith("/") || /^[a-zA-Z]:/.test(p) || p.startsWith("~")) return null;
  p = p.replace(/^\.\//, "").replace(/\/+/g, "/");
  const parts = [];
  for (const seg of p.split("/")) {
    if (!seg || seg === ".") continue;
    if (seg === "..") return null;
    parts.push(seg);
  }
  if (!parts.length) return null;
  return parts.join("/");
}

function looksAbsolutePath(raw) {
  return raw.startsWith("/") || raw.startsWith("\\")
    || /^[a-zA-Z]:[\\/]/.test(raw) || nodePath.isAbsolute(raw);
}

/** 取真实路径（存在则 realpath；不存在则解析最近存在祖先再拼回余段）。 */
function realPathForContainment(target) {
  const absolute = nodePath.resolve(target);
  let current = absolute;
  const suffix = [];
  for (;;) {
    try {
      const real = typeof nodeFs.realpathSync.native === "function"
        ? nodeFs.realpathSync.native(current)
        : nodeFs.realpathSync(current);
      return suffix.length ? nodePath.join(real, ...suffix.reverse()) : real;
    } catch {
      const parent = nodePath.dirname(current);
      if (parent === current) return absolute;
      suffix.push(nodePath.basename(current));
      current = parent;
    }
  }
}

/** 工作区内绝对路径 → 工作区相对路径；工作区外或无法归属返回 null。 */
function normalizeAbsoluteUnderWorkspace(raw, workspaceRoot) {
  if (typeof workspaceRoot !== "string" || !workspaceRoot.trim()) return null;
  const rootReal = realPathForContainment(workspaceRoot.trim());
  const candidateReal = realPathForContainment(raw);
  const rel = nodePath.relative(rootReal, candidateReal).replace(/\\/g, "/");
  if (!rel || rel === "." || rel === ".." || rel.startsWith("../") || nodePath.isAbsolute(rel)) return null;
  return normalizeRelPath(rel);
}

/** evidence/scope 路径规范化：相对路径按 workspace 归一；绝对路径必须落在 workspaceRoot 内。 */
export function normalizeEvidencePath(raw, workspaceRoot) {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (looksAbsolutePath(trimmed.replace(/\\/g, "/"))) return normalizeAbsoluteUnderWorkspace(trimmed, workspaceRoot);
  return normalizeRelPath(trimmed);
}

/** campaign 工作区根（只接受非空字符串；缺失时返回 null，绝对证据一律拒绝）。 */
export function workspaceRootOfCampaign(campaign) {
  const raw = campaign?.workspace?.path ?? campaign?.workspacePath;
  return typeof raw === "string" && raw.trim() ? raw.trim() : null;
}

/** 供其它工作区比较复用的 canonical 路径（存在则 realpath，不存在则取最近存在祖先 realpath 拼回）。 */
export function canonicalPath(target) {
  if (typeof target !== "string" || !target.trim()) return null;
  try { return realPathForContainment(target); } catch { return null; }
}
