// skill-status.js — 只读 skill 安装状态探测（不写文件、不刷新安装）。
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { CLUSTER_SKILL_NAME, bundledSkillPath, skillPaths } from "./skill-install.js";

export const SKILL_STATUSES = Object.freeze(["current", "stale", "locally_modified", "other_instance", "missing"]);

/** 兼容解析旧 SKILL 头部 `agent-cluster vN`；现行提示词不写版本号，解析不到返回 null。 */
export function parseSkillVersion(text) {
  const match = /agent-cluster\s+v(\d+)/.exec(String(text || ""));
  return match ? Number(match[1]) : null;
}

export function readBundledSkill(skill = CLUSTER_SKILL_NAME) {
  const file = bundledSkillPath(skill);
  try {
    return readFileSync(file, "utf8");
  } catch {
    return "";
  }
}

function sha256(text) {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

function readJsonSafe(file) {
  try {
    if (!existsSync(file)) return null;
    return JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

/**
 * 只读探测本机安装的技能副本状态（绝不写文件、绝不刷新/覆盖安装）：
 *   - missing          安装副本不存在；
 *   - other_instance   marker 属于另一个 instance（不碰它）；
 *   - locally_modified marker 记录的 digest 与安装副本当前内容不一致（本地手改）；
 *   - current          安装副本内容与插件携带的源一致；
 *   - stale            其它情况（同实例管理的旧版本、或较早无 marker 的不同版本副本）。
 * 返回 { status, installedVersion, installedDigest, markerDigest }。
 */
export function inspectSkill({
  home = null,
  stateDir = null,
  instanceId = "default",
  sourceText = null,
  skill = CLUSTER_SKILL_NAME,
  currentVersion = null,
} = {}) {
  const paths = skillPaths({ home, stateDir, skill });
  const file = paths.file;
  const markerPath = paths.marker;
  const source = sourceText !== null ? String(sourceText) : readBundledSkill(skill);
  let installed = null;
  try {
    if (existsSync(file)) installed = readFileSync(file, "utf8");
  } catch {
    installed = null;
  }
  if (installed === null) {
    return { status: "missing", installedVersion: null, installedDigest: null, markerDigest: null };
  }
  const marker = readJsonSafe(markerPath);
  const owner = typeof marker?.instanceId === "string" ? marker.instanceId : null;
  const claimedByThisInstance = Array.isArray(marker?.claims)
    && marker.claims.some((claim) => claim && claim.instanceId === instanceId);
  const installedDigest = sha256(installed);
  const markerDigest = typeof marker?.digest === "string" ? marker.digest : null;
  // 现行手册不在正文暴露版本号。agent-cluster current 副本用随包内部版本；旧副本仍可从头解析便于诊断。
  const installedVersion = parseSkillVersion(installed)
    ?? (installed === source && skill === CLUSTER_SKILL_NAME && currentVersion !== null
      ? Number(currentVersion)
      : null);
  let status;
  if (owner !== null && owner !== instanceId && !claimedByThisInstance) status = "other_instance";
  else if (markerDigest !== null && installedDigest !== markerDigest) status = "locally_modified";
  else if (installed === source) status = "current";
  else status = "stale";
  return { status, installedVersion, installedDigest, markerDigest };
}
