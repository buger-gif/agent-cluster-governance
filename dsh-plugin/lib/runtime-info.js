// lib/runtime-info.js — W71 运行时自检信息单源。
//
// 本文件是 runtime / defaultsVersion / capabilities / skillVersion 的唯一来源：
//   - package.json version、index.js VERSION、/api/state.runtime、cluster_capacity.runtime、
//     cluster_run 回执里的运行时行、以及 SKILL 头部版本断言都从这里取（或由同步测试钉死）；
//   - 这里只做只读自检：不安装/刷新技能（installSkill 的安全刷新规则在 index.js，保持不动）。
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { TOPOLOGIES } from "./contracts.js";
import { PRESET_IDS, PRESET_VERSION } from "./presets.js";

/** 运行时版本（与 package.json version 同步，由测试钉死）。 */
export const RUNTIME_VERSION = "0.2.0";
/** 默认值版本：首次冻结「2026-12-18.1」，此后只增不改。 */
export const DEFAULTS_VERSION = "2026-12-18.1";
/** 已知 defaultsVersion 列表（只增不改；未知值 fail-closed）。 */
export const KNOWN_DEFAULTS_VERSIONS = Object.freeze([DEFAULTS_VERSION]);
/** 本插件携带的 SKILL 内部版本号；不写进给项目负责人的提示词正文。 */
export const SKILL_VERSION = "39";
/** 计划契约 additive v4。 */
export const PLAN_SCHEMA_VERSION = 4;

/** cluster_run 的顶层字段（含 W71 新增 preset / budget）；与工具 schema 同步测试钉死。 */
export const CLUSTER_RUN_FIELDS = Object.freeze([
  "objective", "workspacePath", "workspaceId", "risk", "writeMode", "redlines", "coupling", "uncertainty",
  "taskSpec", "units", "verifyPrompt", "verify", "maxFixRounds", "topology", "preset", "model", "integrate",
  "autonomy", "constraints", "capacity", "budget", "stage", "permission", "nodeMode", "supersedes", "residuals",
  "manuals", "policy",
]);

/** cluster_run 的 policy 字段（含保留但 deprecated no-op 的 concurrency）；与工具 schema 同步测试钉死。 */
export const POLICY_FIELDS = Object.freeze([
  "maxParallel", "concurrency", "canary", "retryLimit", "nodeMode", "timeoutMs", "allowCreateWorkspace", "autonomy",
  "noProgressMs", "reportIntervalMs", "queueTimeoutMs", "modelPolicy", "verifierIndependentFamily", "attention",
  "stallLimit",
]);

/** 已废弃（保留接受）的 policy 字段说明。 */
export const POLICY_DEPRECATIONS = Object.freeze({
  concurrency: "deprecated no-op：为兼容旧请求保留接受并原样归一化记录，不参与调度/并发计算；真正调度字段 = capacity 四项 + maxParallel（有效并行 effectiveK = min(capacity.execute, integrate, verify, tool, maxParallel, 全局 effectiveK)）。",
});

export const RUNTIME_CAPABILITIES = Object.freeze({
  topologies: Object.freeze([...TOPOLOGIES]),
  presets: Object.freeze(Object.fromEntries(PRESET_IDS.map((id) => [id, PRESET_VERSION]))),
  clusterRunFields: CLUSTER_RUN_FIELDS,
  policyFields: POLICY_FIELDS,
  deprecatedPolicyFields: Object.freeze(Object.keys(POLICY_DEPRECATIONS)),
  planSchemaVersion: PLAN_SCHEMA_VERSION,
  skillVersion: SKILL_VERSION,
});

export const SKILL_STATUSES = Object.freeze(["current", "stale", "locally_modified", "other_instance", "missing"]);

/** 兼容解析旧 SKILL 头部 `agent-cluster vN`；现行提示词不写版本号，解析不到返回 null。 */
export function parseSkillVersion(text) {
  const match = /agent-cluster\s+v(\d+)/.exec(String(text || ""));
  return match ? Number(match[1]) : null;
}

export function bundledSkillPath() {
  return path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "skill", "agent-cluster", "SKILL.md");
}

export function readBundledSkill() {
  const file = bundledSkillPath();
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
export function inspectSkill({ home = null, stateDir = null, instanceId = "default", sourceText = null } = {}) {
  const root = home || process.env.DSH_HOME || path.join(homedir(), ".dsh");
  const state = stateDir || path.join(root, "storages", "agent-cluster");
  const file = path.join(root, "skills", "agent-cluster", "SKILL.md");
  const markerPath = path.join(state, "skill-owner.json");
  const source = sourceText !== null ? String(sourceText) : readBundledSkill();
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
  // 现行手册不在正文暴露版本号。current 副本用随包内部版本；旧副本仍可从头解析便于诊断。
  const installedVersion = parseSkillVersion(installed) ?? (installed === source ? Number(SKILL_VERSION) : null);
  let status;
  if (owner !== null && owner !== instanceId && !claimedByThisInstance) status = "other_instance";
  else if (markerDigest !== null && installedDigest !== markerDigest) status = "locally_modified";
  else if (installed === source) status = "current";
  else status = "stale";
  return { status, installedVersion, installedDigest, markerDigest };
}

/**
 * 构造只读运行时信息（/api/state.runtime、cluster_capacity get 的 runtime、回执运行时行共用）。
 * skillVersion：旧副本头部可解析时用其版本，否则回退到本插件携带的 SKILL_VERSION（不向项目负责人提示词暴露）。
 * 附加只读自检块 skill:{status,installedVersion}；不改变 installSkill 的安全刷新规则。
 */
export function buildRuntimeInfo({ version = RUNTIME_VERSION, home = null, stateDir = null, instanceId = "default", sourceText = null, skill = null } = {}) {
  const inspected = skill || inspectSkill({ home, stateDir, instanceId, sourceText });
  const status = SKILL_STATUSES.includes(inspected?.status) ? inspected.status : "missing";
  const installedVersion = Number.isInteger(inspected?.installedVersion) ? inspected.installedVersion : null;
  const info = {
    version: String(version || RUNTIME_VERSION),
    defaultsVersion: DEFAULTS_VERSION,
    skillVersion: installedVersion !== null ? installedVersion : Number(SKILL_VERSION),
    capabilities: {
      topologies: [...RUNTIME_CAPABILITIES.topologies],
      presets: { ...RUNTIME_CAPABILITIES.presets },
      clusterRunFields: [...RUNTIME_CAPABILITIES.clusterRunFields],
      policyFields: [...RUNTIME_CAPABILITIES.policyFields],
      deprecatedPolicyFields: [...RUNTIME_CAPABILITIES.deprecatedPolicyFields],
      planSchemaVersion: RUNTIME_CAPABILITIES.planSchemaVersion,
      skillVersion: RUNTIME_CAPABILITIES.skillVersion,
    },
    skill: { status, installedVersion },
  };
  return info;
}

/** 回执/工具输出用的一行运行时摘要。 */
export function formatRuntimeLine(runtime) {
  if (!runtime || typeof runtime !== "object") return null;
  const skill = runtime.skill && typeof runtime.skill === "object" ? `（${runtime.skill.status}）` : "";
  return `运行时：v${runtime.version} · defaultsVersion ${runtime.defaultsVersion} · skill v${runtime.skillVersion}${skill} · 预设 v${PRESET_VERSION}`;
}
