// lib/runtime-info.js — W71 运行时自检信息单源。
//
// 本文件是 runtime / defaultsVersion / capabilities / skillVersion 的唯一来源：
//   - package.json version、index.js VERSION、/api/state.runtime、cluster_capacity.runtime、
//     cluster_run 回执里的运行时行、以及 SKILL 头部版本断言都从这里取（或由同步测试钉死）；
//   - 这里只做只读自检：不安装/刷新技能（installSkill 的安全刷新规则在 index.js，保持不动）。
import { TOPOLOGIES } from "./contracts.js";
import { PRESET_IDS, PRESET_VERSION } from "./presets.js";
import { CLUSTER_SKILL_NAME, PROMPT_CRAFT_SKILL_NAME, bundledSkillPath } from "./skill-install.js";
import { SKILL_STATUSES, inspectSkill as inspectSkillBase, parseSkillVersion, readBundledSkill } from "./skill-status.js";

export { SKILL_STATUSES, bundledSkillPath, parseSkillVersion, readBundledSkill };

/** 运行时版本（与 package.json version 同步，由测试钉死）。 */
export const RUNTIME_VERSION = "0.2.0";
/** 默认值版本：首次冻结「2026-12-18.1」，此后只增不改。 */
export const DEFAULTS_VERSION = "2026-12-18.1";
/** 已知 defaultsVersion 列表（只增不改；未知值 fail-closed）。 */
export const KNOWN_DEFAULTS_VERSIONS = Object.freeze([DEFAULTS_VERSION]);
/** 本插件携带的 SKILL 内部版本号；不写进给项目负责人的提示词正文。 */
export const SKILL_VERSION = "44";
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

/** 只读自检当前安装副本（agent-cluster 缺省 current 回退内部 SKILL_VERSION）。 */
export function inspectSkill(options = {}) {
  return inspectSkillBase({ ...options, currentVersion: SKILL_VERSION });
}

/**
 * 构造只读运行时信息（/api/state.runtime、cluster_capacity get 的 runtime、回执运行时行共用）。
 * skillVersion：旧副本头部可解析时用其版本，否则回退到本插件携带的 SKILL_VERSION（不向项目负责人提示词暴露）。
 * 附加只读自检块 skill:{status,installedVersion}；不改变 installSkill 的安全刷新规则。
 */
export function buildRuntimeInfo({
  version = RUNTIME_VERSION,
  home = null,
  stateDir = null,
  instanceId = "default",
  sourceText = null,
  skill = null,
  promptCraftSkill = null,
  promptCraftSourceText = null,
} = {}) {
  const inspected = skill || inspectSkill({ home, stateDir, instanceId, sourceText });
  const inspectedPromptCraft = promptCraftSkill || inspectSkill({
    home,
    stateDir,
    instanceId,
    sourceText: promptCraftSourceText,
    skill: PROMPT_CRAFT_SKILL_NAME,
  });
  const status = SKILL_STATUSES.includes(inspected?.status) ? inspected.status : "missing";
  const installedVersion = Number.isInteger(inspected?.installedVersion) ? inspected.installedVersion : null;
  const promptCraftStatus = SKILL_STATUSES.includes(inspectedPromptCraft?.status)
    ? inspectedPromptCraft.status
    : "missing";
  const promptCraftInstalledVersion = Number.isInteger(inspectedPromptCraft?.installedVersion)
    ? inspectedPromptCraft.installedVersion
    : null;
  const agentClusterSkill = { status, installedVersion };
  const promptCraftSkillInfo = { status: promptCraftStatus, installedVersion: promptCraftInstalledVersion };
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
    skill: agentClusterSkill,
    skills: {
      [CLUSTER_SKILL_NAME]: agentClusterSkill,
      [PROMPT_CRAFT_SKILL_NAME]: promptCraftSkillInfo,
    },
  };
  return info;
}

/** 回执/工具输出用的一行运行时摘要。 */
export function formatRuntimeLine(runtime) {
  if (!runtime || typeof runtime !== "object") return null;
  const skills = runtime.skills && typeof runtime.skills === "object" && !Array.isArray(runtime.skills)
    ? runtime.skills
    : (runtime.skill && typeof runtime.skill === "object" ? { [CLUSTER_SKILL_NAME]: runtime.skill } : null);
  const statuses = skills
    ? Object.entries(skills)
      .filter(([, item]) => item && typeof item.status === "string")
      .map(([name, item]) => `${name}:${item.status}`)
      .join(" · ")
    : "";
  const skill = statuses ? `（${statuses}）` : "";
  return `运行时：v${runtime.version} · defaultsVersion ${runtime.defaultsVersion} · skill v${runtime.skillVersion}${skill} · 预设 v${PRESET_VERSION}`;
}
