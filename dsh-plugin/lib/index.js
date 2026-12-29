/**
 * index.js — DSH 宿主入口：把治理引擎接到 DSH 的三条通道上。
 *   1) 对话入口：五件公开工具 cluster_task、cluster_team、cluster_user_action、cluster_peers、cluster_peer_send
 *   2) 面板入口：同源 prefix 路由 /plugins/agent-cluster
 *   3) 执行入口：sessionController 建会话、agents 发消息、subagents 可选激活
 *
 * 生命周期（v3，契约见 docs/specs/contracts/plugin-lifecycle-v3.md）：
 *   - 配置先规范化/校验（fail-closed），再安装技能、建 runner/engine、异步 init；
 *   - 所有副作用都由 `ctx.effect` 注册，宿主卸载时按 projectOwnerGoalPolicy → engine →
 *     runner → nativeSubagents → server → manuals → skill 的顺序释放，单个 disposer 失败不影响后续；
 *   - init 失败/quarantine 时读接口照常注册（面板可显示健康与 quarantine），写工具/
 *     命令/REST 由 readiness 闸门在调用时返回结构化 503/423，不静默空态；
 *   - 不开监听端口、零第三方依赖；可选服务一律 scoped inject + 判空降级。
 */
import { createHash, randomUUID } from "node:crypto";
import {
  existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmdirSync, rmSync, writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ArtifactError, normalizeArtifactPath } from "./artifacts.js";
import { ClusterEngine, normalizeReportAckTtlMs } from "./engine.js";
import { ManualStore } from "./manuals.js";
import { DEFAULT_LIFECYCLE_CONFIG, NodeRunner, normalizeLifecycleConfig } from "./runner.js";
import { createPublicTools } from "./public-surface.js";
import { flushPublicToolKeepaliveNow } from "./public-tool-keepalive.js";
import { clearPublicToolDefinitions, createRoleSurfaceCoordinator, publishPublicToolDefinitions } from "./role-surface.js";
import { PanelServer } from "./server.js";
import { createNativeSubagentManager } from "./native-subagents.js";
import { RUNTIME_VERSION, DEFAULTS_VERSION, SKILL_VERSION, PLAN_SCHEMA_VERSION, RUNTIME_CAPABILITIES, buildRuntimeInfo } from "./runtime-info.js";

// W71：版本号单源在 lib/runtime-info.js（与 package.json / SKILL 头 / 工具 description 同步测试）。
const VERSION = RUNTIME_VERSION;
export { RUNTIME_VERSION, DEFAULTS_VERSION, SKILL_VERSION, PLAN_SCHEMA_VERSION, RUNTIME_CAPABILITIES };
const SKILL_NAME = "agent-cluster";
const ENV_INSTANCE = "DSH_AGENT_CLUSTER_INSTANCE";

/** 配置默认值：功能默认开启（strictEnvelope），不写默认关闭的人工开关。 */
export const DEFAULT_CONFIG = Object.freeze({
  version: VERSION,
  stateDir: null,
  instanceId: "default",
  strictEnvelope: true,
  routePath: "/plugins/agent-cluster",
  nodeTimeoutMs: 20 * 60 * 1000,
  // 排队超时：节点拿不到全局容量槽位时最多等 10 分钟，超时记 failed 并汇报，
  // 不再无限挂在 pending（2026-12-15 三个 campaign 因无限排队挂 8 小时）。
  queueTimeoutMs: 10 * 60 * 1000,
  retentionDays: 30,
  // 全局并发默认 10：人类要求「并行可以到 10」，单 campaign 仍受 policy.maxParallel 约束。
  capacity: Object.freeze({ effectiveK: 10 }),
  supervisorIntervalMs: 60_000,
  supervisorAutoStart: true,
  // 在岗提醒（「你已连续处理 X 分钟，停手派活」）：默认 5 分钟；测试/短窗口可调小。
  supervisorBusyNudgeMs: 5 * 60 * 1000,
  reportMaxAttempts: 3,
  reportAckTtlMs: 30 * 60 * 1000,
  // 常驻团队交办等待有界：初始/追等最长等待；到期按显式失败收口并发终态回执。
  teamWatchTimeoutMs: 60 * 60 * 1000,
  teamFollowUpTimeoutMs: 10 * 60 * 1000,
  // W29：节点会话/工作区收尾默认开启（fail-closed：不留下排队会话与残留工作区）。
  lifecycle: Object.freeze({ ...DEFAULT_LIFECYCLE_CONFIG }),
  policy: Object.freeze({}),
  factory: Object.freeze({}),
  subagentProvider: "agent-cluster",
  modelCatalog: Object.freeze([]),
  modelPriors: Object.freeze([]),
});

export const DEFAULT_POLICY = Object.freeze({
  maxParallel: 2,
  canary: true,
  retryLimit: 1,
  modelPolicy: "balanced",
  nodeMode: "session",
  timeoutMs: 20 * 60 * 1000,
  attention: "dashboard",
  verifierIndependentFamily: true,
  allowCreateWorkspace: false,
});

/** 允许出现在插件配置里的键；未知键入 fail-closed，避免拼错后静默失效。 */
export const RUNTIME_CONFIG_KEYS = Object.freeze([
  "version",
  "stateDir",
  "instanceId",
  "strictEnvelope",
  "routePath",
  "nodeTimeoutMs",
  "queueTimeoutMs",
  "retentionDays",
  "capacity",
  "supervisorIntervalMs",
  "supervisorAutoStart",
  "supervisorBusyNudgeMs",
  "reportMaxAttempts",
  "reportAckTtlMs",
  "teamWatchTimeoutMs",
  "teamFollowUpTimeoutMs",
  "lifecycle",
  "supervisor",
  "policy",
  "factory",
  "modelCatalog",
  "modelPriors",
  "subagentProvider",
  // 旧版兼容别名：由 engine 读取，优先级高于 capacity.effectiveK（见契约）。
  "maxActiveSessions",
  "effectiveK",
  "maxParallel",
]);

export const name = "agent-cluster";

/**
 * 写接口 readiness 闸门（quarantine / init 失败 / 初始化中 / 已卸载）。
 * 由 `withReadinessGuard` 包在 engine 外，读接口不经过闸门；index 不复制业务判断，
 * 只把「实例能不能写」这一个事实翻译成结构化错误。
 */
export class PluginNotReadyError extends Error {
  constructor(state = {}) {
    super(state.message || "agent-cluster 实例未就绪，写操作已拒绝");
    this.name = "PluginNotReadyError";
    this.code = state.code || "instance_not_ready";
    this.status = Number.isInteger(state.status) ? state.status : 503;
    if (state.details !== undefined) this.details = state.details;
  }
}

/** 写方法白名单：只有这些方法在未就绪/quarantine 时被拒绝；读方法保持可用。 */
export const GUARDED_ENGINE_METHODS = Object.freeze([
  "startCampaign",
  "addConstraints",
  "addEvent",
  "applyPace",
  "approve",
  "ackReport",
  "answerQuestion",
  "attachManuals",
  "applyManuals",
  "cancel",
  "pause",
  "resume",
  "steerNode",
  "steerSession",
  "saveModelOverrides",
  "expireQuestions",
  "applyVerification",
  "applyAudit",
  "finalize",
  "report",
  "selfDecide",
  "deferForHuman",
  "ask",
  "abandonByQuestion",
  "resumeDeferredNodes",
  "applyCellAcceptance",
  "executeProjectOwnerUserAction",
  "runNodeAction",
  "recordGrantVerification",
  "invalidateGrant",
  "ensurePendingRequest",
  "attachSession",
  "observeSubagent",
  "saveCampaign",
  "removeCampaign",
  "reconcile",
  "redeliverPending",
  "ensureWritable",
]);

const GUARDED_METHOD_SET = new Set(GUARDED_ENGINE_METHODS);

function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function invalidConfig(message, details = null) {
  const error = new Error(`agent-cluster 配置非法：${message}`);
  error.name = "ConfigError";
  error.code = "invalid_config";
  if (details !== null) error.details = details;
  return error;
}

function assertInteger(value, field, { min = 0, max = Number.MAX_SAFE_INTEGER, nullable = false } = {}) {
  if (value === null || value === undefined) {
    if (nullable) return null;
    throw invalidConfig(`${field} 必须是整数`, { field });
  }
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw invalidConfig(`${field} 必须是 ${min}..${max} 的安全整数`, { field, value });
  }
  return value;
}

function assertBoolean(value, field) {
  if (typeof value !== "boolean") throw invalidConfig(`${field} 必须是布尔值`, { field, value });
  return value;
}

function assertString(value, field, { max = 4096, pattern = null, allowEmpty = false } = {}) {
  if (typeof value !== "string" || (!allowEmpty && value.trim().length === 0) || value.length > max) {
    throw invalidConfig(`${field} 必须是长度 1..${max} 的字符串`, { field });
  }
  if (pattern && !pattern.test(value)) throw invalidConfig(`${field} 格式非法`, { field, value });
  return value;
}

function resolveInstanceId(config, env) {
  const fromConfig = typeof config.instanceId === "string" && config.instanceId.trim() ? config.instanceId.trim() : null;
  const fromEnv = typeof env?.[ENV_INSTANCE] === "string" && env[ENV_INSTANCE].trim() ? env[ENV_INSTANCE].trim() : null;
  return fromConfig || fromEnv || "default";
}

/**
 * 规范化并校验配置：默认值 → 用户值 → 交叉校验；结果深冻结，后续模块只读。
 * 非法配置直接抛出 `invalid_config`（apply 阶段整体失败），不静默降级。
 */
export function resolveConfig(raw = {}, env = process.env) {
  if (raw !== undefined && raw !== null && !isPlainObject(raw)) {
    throw invalidConfig("config 必须是普通对象");
  }
  const config = raw || {};
  for (const key of Object.keys(config)) {
    if (!RUNTIME_CONFIG_KEYS.includes(key)) throw invalidConfig(`未知配置项 ${key}`, { field: key });
  }

  const instanceId = resolveInstanceId(config, env);
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(instanceId)) {
    throw invalidConfig(`${ENV_INSTANCE}/instanceId 只能由字母、数字、点、下划线、连字符组成（1..64 字符）`, {
      field: "instanceId",
      value: instanceId,
    });
  }

  const strictEnvelope = config.strictEnvelope === undefined ? true : assertBoolean(config.strictEnvelope, "strictEnvelope");
  const routePath = config.routePath === undefined ? DEFAULT_CONFIG.routePath : assertString(config.routePath, "routePath", { max: 128 });
  if (!routePath.startsWith("/") || routePath === "/" || routePath.includes("..") || /[?#\s]/.test(routePath)) {
    throw invalidConfig("routePath 必须是以 / 开头、不含 .. / 空白 / ? / # 的同源路径", { field: "routePath", value: routePath });
  }

  const version = config.version === undefined ? DEFAULT_CONFIG.version : assertString(config.version, "version", { max: 64 });
  const stateDir = config.stateDir === undefined || config.stateDir === null ? null : assertString(config.stateDir, "stateDir", { max: 4096 });
  const subagentProvider = config.subagentProvider === undefined
    ? DEFAULT_CONFIG.subagentProvider
    : assertString(config.subagentProvider, "subagentProvider", { max: 64 });
  const nodeTimeoutMs = config.nodeTimeoutMs === undefined
    ? DEFAULT_CONFIG.nodeTimeoutMs
    : assertInteger(config.nodeTimeoutMs, "nodeTimeoutMs", { min: 1000, max: 24 * 60 * 60 * 1000 });
  const retentionDays = config.retentionDays === undefined
    ? DEFAULT_CONFIG.retentionDays
    : assertInteger(config.retentionDays, "retentionDays", { min: 1, max: 3650 });
  const queueTimeoutMs = config.queueTimeoutMs === undefined
    ? DEFAULT_CONFIG.queueTimeoutMs
    : assertInteger(config.queueTimeoutMs, "queueTimeoutMs", { min: 1, max: 24 * 60 * 60 * 1000 });

  const supervisorBusyNudgeMs = config.supervisorBusyNudgeMs === undefined
    ? DEFAULT_CONFIG.supervisorBusyNudgeMs
    : assertInteger(config.supervisorBusyNudgeMs, "supervisorBusyNudgeMs", { min: 1000, max: 24 * 60 * 60 * 1000 });

  if (config.capacity !== undefined && !isPlainObject(config.capacity)) {
    throw invalidConfig("capacity 必须是普通对象", { field: "capacity" });
  }
  const capacity = { ...DEFAULT_CONFIG.capacity, ...(config.capacity || {}) };
  for (const field of ["effectiveK", "perCampaign", "perModel", "hostSessions"]) {
    if (capacity[field] != null) assertInteger(capacity[field], `capacity.${field}`, { min: 1, max: 4096 });
  }

  if (config.policy !== undefined && !isPlainObject(config.policy)) {
    throw invalidConfig("policy 必须是普通对象", { field: "policy" });
  }
  const policy = { ...DEFAULT_POLICY, ...(config.policy || {}) };
  if (policy.maxParallel != null) assertInteger(policy.maxParallel, "policy.maxParallel", { min: 1, max: 32 });
  if (policy.retryLimit != null) assertInteger(policy.retryLimit, "policy.retryLimit", { min: 0, max: 10 });
  if (policy.timeoutMs != null) assertInteger(policy.timeoutMs, "policy.timeoutMs", { min: 1000, max: 24 * 60 * 60 * 1000 });
  if (policy.canary !== undefined) assertBoolean(policy.canary, "policy.canary");

  if (config.factory !== undefined && config.factory !== null && !isPlainObject(config.factory)) {
    throw invalidConfig("factory 必须是普通对象", { field: "factory" });
  }
  const factory = { ...(config.factory || {}) };

  const supervisorIntervalMs = config.supervisorIntervalMs === undefined
    ? DEFAULT_CONFIG.supervisorIntervalMs
    : assertInteger(config.supervisorIntervalMs, "supervisorIntervalMs", { min: 60_000, max: 86_400_000 });
  const supervisorAutoStart = config.supervisorAutoStart === undefined
    ? DEFAULT_CONFIG.supervisorAutoStart
    : assertBoolean(config.supervisorAutoStart, "supervisorAutoStart");
  const reportMaxAttempts = config.reportMaxAttempts === undefined
    ? DEFAULT_CONFIG.reportMaxAttempts
    : assertInteger(config.reportMaxAttempts, "reportMaxAttempts", { min: 1, max: 100 });
  // W28：P0 汇报确认窗口。未配置或非法一律回落默认 30min（契约要求非法 → 默认，不因配置失败）。
  const reportAckTtlMs = config.reportAckTtlMs === undefined
    ? DEFAULT_CONFIG.reportAckTtlMs
    : normalizeReportAckTtlMs(config.reportAckTtlMs);
  const teamWatchTimeoutMs = config.teamWatchTimeoutMs === undefined
    ? DEFAULT_CONFIG.teamWatchTimeoutMs
    : assertInteger(config.teamWatchTimeoutMs, "teamWatchTimeoutMs", { min: 1, max: 24 * 60 * 60 * 1000 });
  const teamFollowUpTimeoutMs = config.teamFollowUpTimeoutMs === undefined
    ? DEFAULT_CONFIG.teamFollowUpTimeoutMs
    : assertInteger(config.teamFollowUpTimeoutMs, "teamFollowUpTimeoutMs", { min: 1, max: 24 * 60 * 60 * 1000 });

  // W29：节点生命周期收尾配置。类型 fail-closed；未知子键直接拒绝，避免拼错静默失效。
  let lifecycle = { ...DEFAULT_LIFECYCLE_CONFIG };
  if (config.lifecycle !== undefined) {
    if (!isPlainObject(config.lifecycle)) throw invalidConfig("lifecycle 必须是普通对象", { field: "lifecycle" });
    const allowed = new Set(["enabled", ...Object.keys(DEFAULT_LIFECYCLE_CONFIG)]);
    for (const key of Object.keys(config.lifecycle)) {
      if (!allowed.has(key)) throw invalidConfig(`未知配置项 lifecycle.${key}`, { field: `lifecycle.${key}` });
    }
    const input = config.lifecycle;
    for (const field of ["enforceNoTail", "archiveNodeSessions", "deleteCreatedWorkspace", "keepNodePermission"]) {
      if (input[field] !== undefined) assertBoolean(input[field], `lifecycle.${field}`);
    }
    if (input.enabled !== undefined) assertBoolean(input.enabled, "lifecycle.enabled");
    if (input.restoreNodePermission !== undefined && input.restoreNodePermission !== "read-only") {
      throw invalidConfig('lifecycle.restoreNodePermission 只支持 "read-only"', { field: "lifecycle.restoreNodePermission" });
    }
    if (input.retireTimeoutMs !== undefined) {
      // 与 lib/runner.js normalizeLifecycleConfig 统一：500..600000。
      assertInteger(input.retireTimeoutMs, "lifecycle.retireTimeoutMs", { min: 500, max: 600_000 });
    }
    lifecycle = {
      ...normalizeLifecycleConfig(input),
      ...(input.enabled !== undefined ? { enabled: input.enabled } : {}),
    };
  }

  if (config.supervisor !== undefined) {
    if (!isPlainObject(config.supervisor)) throw invalidConfig("supervisor 必须是普通对象", { field: "supervisor" });
    if (config.supervisor.intervalMs !== undefined) {
      assertInteger(config.supervisor.intervalMs, "supervisor.intervalMs", { min: 60_000, max: 86_400_000 });
    }
    if (config.supervisor.autoStart !== undefined) assertBoolean(config.supervisor.autoStart, "supervisor.autoStart");
    if (config.supervisor.maxAttempts !== undefined) {
      assertInteger(config.supervisor.maxAttempts, "supervisor.maxAttempts", { min: 1, max: 100 });
    }
  }
  // engine 只读嵌套 supervisor.autoStart；把扁平 supervisorAutoStart 归一成嵌套键，
  // 嵌套显式值优先（扁平键仍保留在配置快照里供文档/测试断言）。
  const supervisor = config.supervisor ? { ...config.supervisor } : {};
  if (supervisor.autoStart === undefined && config.supervisorAutoStart !== undefined) {
    supervisor.autoStart = supervisorAutoStart;
  }

  // 旧版别名：显式传入时保持透传，由 engine 按自身优先级读取（capacity.effectiveK 会被其覆盖）。
  if (config.maxActiveSessions !== undefined) {
    assertInteger(config.maxActiveSessions, "maxActiveSessions", { min: 1, max: 4096 });
  }
  if (config.effectiveK !== undefined) assertInteger(config.effectiveK, "effectiveK", { min: 1, max: 4096 });
  if (config.maxParallel !== undefined) assertInteger(config.maxParallel, "maxParallel", { min: 1, max: 4096 });

  if (config.modelCatalog !== undefined && !Array.isArray(config.modelCatalog)) {
    throw invalidConfig("modelCatalog 必须是数组", { field: "modelCatalog" });
  }
  if (config.modelPriors !== undefined && !Array.isArray(config.modelPriors)) {
    throw invalidConfig("modelPriors 必须是数组", { field: "modelPriors" });
  }

  return deepFreeze({
    ...DEFAULT_CONFIG,
    ...config,
    version,
    stateDir,
    instanceId,
    strictEnvelope,
    routePath,
    nodeTimeoutMs,
    queueTimeoutMs,
    retentionDays,
    capacity,
    supervisorIntervalMs,
    supervisorAutoStart,
    supervisorBusyNudgeMs,
    reportMaxAttempts,
    reportAckTtlMs,
    teamWatchTimeoutMs,
    teamFollowUpTimeoutMs,
    lifecycle,
    policy,
    factory,
    modelCatalog: config.modelCatalog || [],
    modelPriors: config.modelPriors || [],
    subagentProvider,
    supervisor: Object.keys(supervisor).length > 0 ? supervisor : undefined,
    // 旧版别名只保留显式传入的键。
    ...(config.maxActiveSessions !== undefined ? { maxActiveSessions: config.maxActiveSessions } : {}),
    ...(config.effectiveK !== undefined ? { effectiveK: config.effectiveK } : {}),
    ...(config.maxParallel !== undefined ? { maxParallel: config.maxParallel } : {}),
  });
}

function deepFreeze(value) {
  if (!value || typeof value !== "object" || Object.isFrozen(value)) return value;
  for (const key of Object.keys(value)) deepFreeze(value[key]);
  return Object.freeze(value);
}

/** 运行期状态目录：显式 stateDir 优先，否则 <DSH_HOME>/storages/agent-cluster。 */
export function resolveStateDir(config = {}, env = process.env) {
  if (config.stateDir) return config.stateDir;
  const home = env?.DSH_HOME || path.join(homedir(), ".dsh");
  return path.join(home, "storages", "agent-cluster");
}

/** 实例是否可写：disposed / init 失败 / 初始化中 / quarantine 分别给出结构化状态。 */
export function runtimeReadiness(runtime) {
  if (!runtime) return { ok: false, code: "instance_not_ready", status: 503, message: "agent-cluster 实例不存在" };
  if (runtime.disposed) {
    return {
      ok: false,
      code: "plugin_disposed",
      status: 503,
      message: "agent-cluster 插件实例已卸载，写操作已拒绝",
      details: { instanceId: runtime.config?.instanceId || "default" },
    };
  }
  const initError = runtime.initError || runtime.startupError;
  if (initError) {
    const stage = runtime.initError ? "init" : "startup";
    return {
      ok: false,
      code: "instance_not_ready",
      status: 503,
      message: `agent-cluster 实例未就绪（${stage}${initError.code ? `/${initError.code}` : ""}）：${String(initError.message || initError).slice(0, 160)}；读接口可用，写操作已拒绝`,
      details: {
        stage,
        errorCode: initError.code || null,
        error: String(initError.message || initError).slice(0, 300),
        instanceId: runtime.config?.instanceId || "default",
      },
    };
  }
  if (!runtime.readySettled) {
    return {
      ok: false,
      code: "instance_initializing",
      status: 503,
      message: "agent-cluster 实例正在初始化，写操作暂缓（读接口可用）",
      details: { instanceId: runtime.config?.instanceId || "default" },
    };
  }
  const engine = runtime.engine;
  const quarantine = engine?.quarantine || null;
  if (engine?.quarantined === true || engine?.readOnly === true || (quarantine && quarantine.code)) {
    const code = String(quarantine?.code || "read_only");
    return {
      ok: false,
      code,
      status: 423,
      message: `agent-cluster 实例处于只读 quarantine（${code}），写操作已拒绝；请按面板健康提示修复后重启`,
      details: { instanceId: engine?.instanceId || runtime.config?.instanceId || "default", quarantine },
    };
  }
  return { ok: true };
}

/**
 * 给 engine 套一个只拦截写方法的 Proxy：读方法/属性原样透传，写方法在不可写时同步抛
 * `PluginNotReadyError`（tools / command / REST 共用同一错误语义）。
 */
export function withReadinessGuard(engine, describe = () => ({ ok: true })) {
  if (!engine || typeof engine !== "object") return engine;
  const read = typeof describe === "function" ? describe : () => ({ ok: true });
  return new Proxy(engine, {
    get(target, property, receiver) {
      if (typeof property === "string" && GUARDED_METHOD_SET.has(property)) {
        let state;
        try {
          state = read();
        } catch (error) {
          state = {
            ok: false,
            code: "instance_not_ready",
            status: 503,
            message: `agent-cluster readiness 检查失败：${String(error?.message || error)}`,
          };
        }
        if (state && state.ok === false) {
          return function blockedWrite() {
            throw new PluginNotReadyError(state);
          };
        }
      }
      return Reflect.get(target, property, receiver);
    },
  });
}

/** 稳定的技能安装路径；marker 落在实例状态目录，用于判断「这次安装是否仍归本次 apply 所有」。 */
export function skillPaths({ home = null, stateDir = null } = {}) {
  const root = home || process.env.DSH_HOME || path.join(homedir(), ".dsh");
  const state = stateDir || path.join(root, "storages", "agent-cluster");
  return {
    file: path.join(root, "skills", SKILL_NAME, "SKILL.md"),
    dir: path.join(root, "skills", SKILL_NAME),
    marker: path.join(state, "skill-owner.json"),
  };
}

function sha256(text) {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

function readJson(file) {
  try {
    if (!existsSync(file)) return null;
    return JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

function writeJson(file, value) {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`, "utf8");
}

/** 生产 artifact 复核的单文件上限：10MB（超出不读进内存，直接 fail-closed）。 */
export const MAX_ARTIFACT_BYTES = 10 * 1024 * 1024;

/** artifact 复核的稳定错误：统一 422 + 稳定 code，调用方（engine/REST）不用猜。 */
function artifactHashError(code, message, field = null) {
  return new ArtifactError(code, message, undefined, field);
}

/**
 * 计算 workspace 内产物的真实内容 hash（P1-3 的生产接线点）。
 *
 * engine 的 `currentArtifactStatus` 只认注入的 `artifactHash` 回调；生产 runner 没有
 * path checker 时 manifest 是 `checked:false`，若没有本回调，verify 会按 unchecked 放行。
 * 这里用「真实文件字节」补上唯一可信来源：sha256(小写裸 hex) 与录制值比较。
 *
 * 安全边界（全部 fail-closed，绝不退化成「读不到就算通过」）：
 * - workspace 根必须存在且为绝对路径（`workspace_root_invalid`）；
 * - artifact 路径走 artifacts.js 的 `normalizeArtifactPath`：绝对路径 / `..` / `~`
 *   一律 `path_outside_workspace`（不先 normalize 再判断，避免越界被抹平）；
 * - 默认拒绝符号链接（`symlink_denied`），缺失 `artifact_missing`；
 * - `realpath(root)` 与 `realpath(abs)` 真实路径仍须包含（`realpath_escape`）：
 *   父目录被换成链接时 lstat 看不到，只有 realpath 能证明；
 * - 单文件 >10MB `artifact_too_large`（不把大文件读进内存）。
 *
 * 只读文件、只算 hash；不复制正文、不写 stateDir（正文证据留在 workspace）。
 *
 * @param {{campaign?: object, artifact?: {path?: string}}} [input]
 * @returns {Promise<string>} 小写裸 sha256 hex（64 字符）
 */
export async function hashWorkspaceArtifact({ campaign, artifact } = {}) {
  // 1) workspace 根：非绝对路径无法证明包含关系，直接拒绝。
  const rawRoot = campaign?.workspace?.path ?? campaign?.workspacePath ?? null;
  if (typeof rawRoot !== "string" || rawRoot.trim().length === 0 || !path.isAbsolute(rawRoot)) {
    throw artifactHashError(
      "workspace_root_invalid",
      "campaign.workspace.path 必须是已存在的绝对路径",
      "campaign.workspace.path",
    );
  }
  const root = path.resolve(rawRoot);
  let realRoot;
  try {
    realRoot = realpathSync(root);
  } catch {
    throw artifactHashError("workspace_root_invalid", `workspace 根不可解析：${root}`, "campaign.workspace.path");
  }

  // 2) artifact 路径：POSIX 相对路径；绝对 / .. / ~ 都算越界。
  let normalized;
  try {
    normalized = normalizeArtifactPath(artifact?.path);
  } catch (error) {
    const code = ["path_absolute", "path_escape", "path_tilde"].includes(error?.code)
      ? "path_outside_workspace"
      : "path_invalid";
    throw artifactHashError(code, String(error?.message || error), "artifact.path");
  }
  const absolute = path.resolve(root, normalized);
  const lexicalRelative = path.relative(root, absolute);
  if (lexicalRelative.startsWith("..") || path.isAbsolute(lexicalRelative)) {
    throw artifactHashError("path_outside_workspace", `产物路径越出 workspace 根：${normalized}`, "artifact.path");
  }

  // 3) lstat：缺失即 missing；默认拒绝符号链接（链接目标不可审计）。
  let stats;
  try {
    stats = lstatSync(absolute);
  } catch {
    throw artifactHashError("artifact_missing", `产物不存在：${normalized}`, "artifact.path");
  }
  if (stats.isSymbolicLink()) {
    throw artifactHashError("symlink_denied", `默认拒绝符号链接产物：${normalized}`, "artifact.path");
  }
  if (!stats.isFile()) {
    throw artifactHashError("artifact_not_file", `产物不是普通文件：${normalized}`, "artifact.path");
  }
  if (stats.size > MAX_ARTIFACT_BYTES) {
    throw artifactHashError(
      "artifact_too_large",
      `产物超过 ${MAX_ARTIFACT_BYTES} 字节上限：${normalized}`,
      "artifact.path",
    );
  }

  // 4) realpath 包含：父目录被换成链接时只有真实路径能证明仍在根内。
  let realTarget;
  try {
    realTarget = realpathSync(absolute);
  } catch {
    throw artifactHashError("artifact_missing", `产物无法解析真实路径：${normalized}`, "artifact.path");
  }
  const realRelative = path.relative(realRoot, realTarget);
  if (realRelative.startsWith("..") || path.isAbsolute(realRelative)) {
    throw artifactHashError("realpath_escape", `realpath 解析后越出 workspace 根：${realTarget}`, "artifact.path");
  }

  // 5) 读 bytes 算 hash；返回小写裸 hex（与账本/artifacts.js 同口径）。
  let bytes;
  try {
    bytes = readFileSync(absolute);
  } catch {
    throw artifactHashError("artifact_missing", `产物不可读：${normalized}`, "artifact.path");
  }
  if (bytes.length > MAX_ARTIFACT_BYTES) {
    throw artifactHashError(
      "artifact_too_large",
      `产物超过 ${MAX_ARTIFACT_BYTES} 字节上限：${normalized}`,
      "artifact.path",
    );
  }
  return createHash("sha256").update(bytes).digest("hex");
}

/**
 * 把监工手册安装到本机技能目录（~/.dsh/skills/agent-cluster/SKILL.md）。
 *
 * 覆盖规则（防 DSH HMR 双实例互删）：
 *   - 文件不存在：写入并记录当前实例的 claim；
 *   - 文件内容与源一致：共享副本，保留其它实例 claim 并登记本实例 claim（不抢主归属）；
 *   - 文件内容与「本实例有 claim 的旧 marker.digest」一致：视为版本升级/上次安装，安全覆盖并保留其他实例 claim；
 *   - 文件被本地修改或由其它 instance 管理：绝不覆盖，返回 ok:false（工具/面板不受影响）。
 */
function skillClaimsOf(marker) {
  if (!marker || typeof marker !== "object") return [];
  const raw = Array.isArray(marker.claims) ? marker.claims : [];
  const claims = [];
  for (const item of raw) {
    if (!item || typeof item.instanceId !== "string") continue;
    claims.push({
      instanceId: item.instanceId,
      applyId: typeof item.applyId === "string" ? item.applyId : null,
      installedAt: typeof item.installedAt === "string" ? item.installedAt : null,
    });
  }
  if (claims.length === 0 && typeof marker.instanceId === "string") {
    claims.push({
      instanceId: marker.instanceId,
      applyId: typeof marker.applyId === "string" ? marker.applyId : null,
      installedAt: typeof marker.installedAt === "string" ? marker.installedAt : null,
    });
  }
  // 同实例的旧 claim 由最后一次安装取代。
  const byInstance = new Map();
  for (const claim of claims) byInstance.set(claim.instanceId, claim);
  return [...byInstance.values()];
}

export function installSkill({
  log = () => {},
  home = null,
  stateDir = null,
  instanceId = "default",
  applyId = null,
} = {}) {
  try {
    const source = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "skill", "agent-cluster", "SKILL.md");
    if (!existsSync(source)) return { ok: false, reason: "skill 源文件不存在" };
    const content = readFileSync(source, "utf8");
    const digest = sha256(content);
    const paths = skillPaths({ home, stateDir });
    mkdirSync(paths.dir, { recursive: true });

    const markerPresent = existsSync(paths.marker);
    const previous = readJson(paths.marker);
    const corruptMarker = markerPresent && !previous;
    const previousOwner = typeof previous?.instanceId === "string" ? previous.instanceId : null;
    const previousApplyId = typeof previous?.applyId === "string" ? previous.applyId : null;
    let claims = skillClaimsOf(previous);
    let wroteFile = false;
    if (!existsSync(paths.file)) {
      writeFileSync(paths.file, content, "utf8");
      wroteFile = true;
    } else {
      const current = readFileSync(paths.file, "utf8");
      if (current === content) {
        // 同源同内容可共享：保留已有 claim，本实例随后登记自己的 claim。
        // 无 marker/损坏 marker 时文件内容既然与源一致，也可安全重建归属。
      } else {
        const currentDigest = sha256(current);
        const sameInstance = previousOwner === instanceId
          || claims.some((claim) => claim.instanceId === instanceId);
        const previousDigest = typeof previous?.digest === "string" ? previous.digest : null;
        // 无归属标记 = 早期版本装下的副本（没有 .marker.json）：无法证明被本地改过，
        // 但这份技能本来就归插件管；先备份再接管，既不丢用户手改也不让旧版永远卡住。
        const unowned = previousOwner === null && (!markerPresent || corruptMarker);
        const untouchedSinceInstall = sameInstance && previousDigest !== null && currentDigest === previousDigest;
        if (!untouchedSinceInstall && !unowned) {
          const reason = previousOwner && !sameInstance
            ? `skill 由另一个实例（${previousOwner}）管理，未覆盖`
            : "skill 已被本地修改，未覆盖";
          log(`监工技能：${reason}`);
          return { ok: false, reason, path: paths.file, markerPath: paths.marker };
        }
        if (unowned) {
          const backup = `${paths.file}.bak-${Date.now()}`;
          writeFileSync(backup, current, "utf8");
          log(`监工技能：旧副本无归属标记，已备份到 ${backup} 并接管`);
        }
        writeFileSync(paths.file, content, "utf8");
        wroteFile = true;
      }
    }

    // 渐进披露：reference/*.md 随技能安装到同目录 reference/，供按需读取，不注入角色提示词。
    try {
      const refSourceDir = path.join(path.dirname(source), "reference");
      if (existsSync(refSourceDir)) {
        const refTargetDir = path.join(paths.dir, "reference");
        mkdirSync(refTargetDir, { recursive: true });
        for (const name of readdirSync(refSourceDir)) {
          if (!name.endsWith(".md")) continue;
          const refContent = readFileSync(path.join(refSourceDir, name), "utf8");
          const refTarget = path.join(refTargetDir, name);
          if (!existsSync(refTarget) || readFileSync(refTarget, "utf8") !== refContent) writeFileSync(refTarget, refContent, "utf8");
        }
      }
    } catch (error) {
      log(`监工技能 reference 安装失败：${String(error?.message || error)}`);
    }
    const now = new Date().toISOString();
    claims = claims.filter((claim) => claim.instanceId !== instanceId);
    claims.push({ instanceId, applyId: typeof applyId === "string" ? applyId : null, installedAt: now });
    const primary = claims.find((claim) => claim.instanceId === previousOwner && claim.applyId === previousApplyId)
      || claims.find((claim) => claim.instanceId === instanceId)
      || claims[0];
    writeJson(paths.marker, {
      version: 2,
      instanceId: primary.instanceId,
      applyId: primary.applyId,
      digest,
      path: paths.file,
      installedAt: primary.installedAt || now,
      claims,
    });
    return { ok: true, path: paths.file, markerPath: paths.marker, digest, installed: wroteFile };
  } catch (error) {
    log(`skill 安装失败：${String(error?.message || error)}`);
    return { ok: false, reason: String(error?.message || error) };
  }
}

/**
 * 卸载时清理本次 apply 的 claim：文件未改且无其它实例 claim 才删；共享时只移除自己的 claim。
 * 返回结构化结果，绝不抛错（由调用方做失败隔离）。
 */
export function cleanupInstalledSkill({ skill = null, stateDir = null, instanceId = "default", applyId = null, log = () => {} } = {}) {
  if (!skill?.ok || !skill.path || !skill.markerPath) return { ok: true, removed: false, reason: "not_installed_by_this_apply" };
  try {
    const marker = readJson(skill.markerPath);
    if (!marker) return { ok: true, removed: false, reason: "marker_missing" };
    const claims = skillClaimsOf(marker);
    const own = claims.find((claim) => claim.instanceId === instanceId
      && (!applyId || !claim.applyId || claim.applyId === applyId));
    if (!own) {
      if (claims.some((claim) => claim.instanceId === instanceId)) {
        return { ok: true, removed: false, reason: "superseded_by_newer_apply" };
      }
      return { ok: true, removed: false, reason: "owned_by_other_instance" };
    }
    if (existsSync(skill.path)) {
      const digest = sha256(readFileSync(skill.path, "utf8"));
      if (marker.digest && digest !== marker.digest) {
        log("监工技能已被本地修改，卸载时保留");
        return { ok: true, removed: false, reason: "locally_modified" };
      }
    }
    const remaining = claims.filter((claim) => claim !== own);
    if (remaining.length > 0) {
      const primary = remaining[0];
      writeJson(skill.markerPath, {
        ...marker,
        version: 2,
        instanceId: primary.instanceId,
        applyId: primary.applyId,
        installedAt: primary.installedAt || marker.installedAt,
        claims: remaining,
      });
      log("监工技能仍被其它实例共用，卸载只移除本次 claim");
      return { ok: true, removed: false, reason: "shared_by_other_instance" };
    }
    if (existsSync(skill.path)) rmSync(skill.path, { force: true });
    try {
      const left = readdirSync(path.dirname(skill.path));
      if (left.length === 0) rmdirSync(path.dirname(skill.path));
    } catch {
      /* 目录非空或已被删除都不影响 */
    }
    rmSync(skill.markerPath, { force: true });
    log("监工技能已随插件卸载清理");
    return { ok: true, removed: true };
  } catch (error) {
    log(`skill 清理失败：${String(error?.message || error)}`);
    return { ok: false, removed: false, reason: String(error?.message || error) };
  }
}

function releaseEngine(engine) {
  if (!engine) return undefined;
  if (typeof engine.dispose === "function") return engine.dispose();
  if (typeof engine.close === "function") return engine.close();
  return undefined;
}

/** engine 只释放一次：init 与卸载竞态下，后到的一方不再重复 close/dispose。 */
function releaseRuntimeEngine(runtime) {
  if (runtime.engineReleased) return undefined;
  runtime.engineReleased = true;
  return releaseEngine(runtime.engine);
}

/**
 * 统一卸载：projectOwnerGoalPolicy → engine → runner → nativeSubagents → server → manuals → skill；
 * 幂等、失败隔离。先释放策略装在活 agent 作用域上的 effects（HMR 后新实例才能干净重装）。
 * 重复调用返回同一个 Promise，不会重复释放。
 */
export function disposeRuntime(runtime) {
  if (!runtime) return Promise.resolve({ ok: true, order: [], errors: [] });
  if (runtime.disposePromise) return runtime.disposePromise;
  runtime.disposed = true;
  runtime.disposePromise = (async () => {
    const order = [];
    const errors = [];
    const log = runtime.logger || (() => {});
    const steps = [
      ["projectOwnerGoalPolicy", () => (typeof runtime.projectOwnerGoalPolicy?.dispose === "function" ? runtime.projectOwnerGoalPolicy.dispose() : undefined)],
      ["engine", () => releaseRuntimeEngine(runtime)],
      ["runner", () => (typeof runtime.runner?.dispose === "function" ? runtime.runner.dispose() : undefined)],
      ["nativeSubagents", () => (typeof runtime.nativeSubagents?.dispose === "function" ? runtime.nativeSubagents.dispose() : undefined)],
      ["server", () => (typeof runtime.server?.dispose === "function" ? runtime.server.dispose() : undefined)],
      ["manuals", () => (typeof runtime.manuals?.dispose === "function" ? runtime.manuals.dispose() : undefined)],
      ["skill", () => cleanupInstalledSkill({
        skill: runtime.skill,
        stateDir: runtime.stateDir,
        instanceId: runtime.config?.instanceId || "default",
        applyId: runtime.applyId,
        log,
      })],
    ];
    for (const [step, run] of steps) {
      try {
        await run();
      } catch (error) {
        errors.push({
          step,
          code: error?.code || null,
          message: String(error?.message || error).slice(0, 300),
        });
        log(`dispose ${step} 失败：${String(error?.message || error).slice(0, 300)}`);
      } finally {
        order.push(step);
      }
    }
    runtime.disposeResult = { ok: errors.length === 0, order, errors };
    return runtime.disposeResult;
  })();
  return runtime.disposePromise;
}

function makeLogger(ctx) {
  return (message) => {
    try {
      const logger = ctx?.logger;
      const text = `[agent-cluster] ${message}`;
      if (logger && typeof logger.info === "function") logger.info(text);
      else if (typeof logger === "function") logger(text);
      else console.error(text);
    } catch {
      /* 日志失败不影响主流程 */
    }
  };
}

/**
 * 构造一次插件运行时的全部对象（不做 ctx 注册；注册由 apply 完成）。
 * 测试通过 deps 注入假 engine/runner/manuals/server，避免启动真实插件。
 */
export function createRuntime({ ctx, config = {}, deps = {} } = {}) {
  const env = deps.env || process.env;
  const resolved = resolveConfig(config, env);
  const applyId = deps.applyId || randomUUID();
  const log = deps.logger || makeLogger(ctx);
  const pluginRoot = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
  const stateDir = deps.stateDir || resolveStateDir(resolved, env);
  // 生产 artifact 复核（P1-3）：engine 的 verify 用真实文件 hash 重算，不依赖 runner 的
  // path checker。只注入内部 engineConfig（不进入 RUNTIME_CONFIG_KEYS 的用户校验路径），
  // 也不改 runner 的 `checked:false` 语义——engine 侧 `currentArtifactStatus` 优先用本回调。
  const engineConfig = Object.freeze({
    ...resolved,
    stateDir,
    // 冷启动顺序（a2 P0-3）：init 早于 agents/sessionController 注入，
    // 监管 tick 延后到宿主就绪（见 apply 里的 onHostReady）。
    deferSupervisorStart: true,
    artifactHash: (input) => hashWorkspaceArtifact(input),
  });
  const legacyStore = deps.store || null;

  const skill = deps.skipSkill
    ? { ok: false, reason: "skipped" }
    : installSkill({
      log,
      home: deps.home || null,
      stateDir,
      instanceId: engineConfig.instanceId,
      applyId,
    });
  if (skill.ok) log(`监工技能：${skill.path}`);
  else if (skill.reason && skill.reason !== "skipped") log(`监工技能未安装：${skill.reason}`);

  const manuals = deps.manuals || new ManualStore({
    dirs: [
      { path: path.join(pluginRoot, "skill", "manuals"), origin: "builtin" },
      // v3：实例共享的手册目录；旧 LedgerStore 注入（仅测试/旧宿主）沿用根目录 manuals。
      { path: path.join(stateDir, legacyStore ? "manuals" : "shared/manuals"), origin: "user" },
    ],
  });
  const runner = deps.runner || (deps.engine ? null : new NodeRunner(ctx, { config: engineConfig, logger: log }));
  const engine = deps.engine || new ClusterEngine(ctx, {
    store: legacyStore,
    runner,
    manuals,
    config: engineConfig,
    logger: log,
  });
  // 节点与成员的价值观上下文共用 engine 的自定义价值观卡覆盖（面板保存后仅影响之后新组装的上下文）
  try {
    if (runner && typeof runner === "object" && typeof engine?.valuesItemsForPrompt === "function") {
      runner.valuesItemsForPrompt = () => {
        try { return engine.valuesItemsForPrompt(); } catch { return undefined; }
      };
    }
  } catch { /* ignore */ }


  const runtime = {
    applyId,
    config: engineConfig,
    ctx,
    engine,
    engineReleased: false,
    guardedEngine: null,
    nativeSubagents: deps.nativeSubagents || null,
    stateDir,
    logger: log,
    manuals,
    runner,
    server: deps.server || null,
    skill,
    disposePromise: null,
    disposeResult: null,
    disposed: false,
    initError: null,
    startupError: null,
    ready: null,
    readyAt: null,
    readySettled: false,
  };
  runtime.guardedEngine = withReadinessGuard(engine, () => runtimeReadiness(runtime));
  // W72：存活原生子代理自动归到派生它的 active primary 项目负责人名下（只在内存，只读宿主树 + 根事件）。
  if (!runtime.nativeSubagents) {
    runtime.nativeSubagents = createNativeSubagentManager({ ctx, engine: runtime.guardedEngine, logger: log });
  }
  // W71 运行时自检（只读）：/api/state 与（未来）诊断共用同一构造；
  // 每次调用现读 SKILL 安装副本与 bundled 源对比 status，不写文件、不改 installSkill 安全刷新规则。
  runtime.runtimeInfo = (options = {}) => buildRuntimeInfo({
    version: resolved.version,
    home: deps.home || null,
    stateDir,
    instanceId: engineConfig.instanceId,
    ...options,
  });

  // runner 先订阅会话事件，再 init：init 失败也要能收到节点结果/token。
  try {
    runtime.runner?.start?.();
  } catch (error) {
    runtime.startupError = error;
    log(`runner.start 失败：${String(error?.message || error).slice(0, 300)}`);
  }

  runtime.ready = (async () => {
    try {
      await runtime.engine?.init?.();
    } catch (error) {
      runtime.initError = error;
      log(`init failed（读接口可用，写接口已拒绝）：${String(error?.stack || error).slice(0, 400)}`);
    } finally {
      runtime.readySettled = true;
      runtime.readyAt = Date.now();
    }
    if (runtime.disposed) {
      // init 与卸载竞态：init 结束时实例已被卸载，补一次释放。
      try {
        await releaseRuntimeEngine(runtime);
      } catch (error) {
        log(`卸载竞态清理失败：${String(error?.message || error).slice(0, 300)}`);
      }
    } else if (!runtime.initError) {
      // 宿主早期可能还没挂好事件总线：runner.start 失败不该让实例永久只读。
      // init 成功后重试一次；仍失败则保留 startupError，让写接口继续 fail-closed。
      if (runtime.startupError && runtime.runner && runtime.runner.started !== true) {
        try {
          runtime.runner.start();
          runtime.startupError = null;
          log("runner.start 重试成功，写接口恢复");
        } catch (error) {
          runtime.startupError = error;
          log(`runner.start 重试仍失败：${String(error?.message || error).slice(0, 200)}`);
        }
      }
      if (runtime.engine?.quarantined || runtime.engine?.readOnly) {
        log(`instance ${engineConfig.instanceId} read-only：${runtime.engine?.quarantine?.code || "read_only"}（写接口已拒绝）`);
      } else {
        const catalogSize = Array.isArray(runtime.engine?.catalog) ? runtime.engine.catalog.length : 0;
        log(`ready：${catalogSize} 个模型，账本 ${stateDir}`);
      }
    }
    return runtime.engine;
  })();
  // 失败已在内部消化；这里只防止宿主把 ready 当普通 Promise 时出现未处理拒绝。
  runtime.ready.catch(() => {});
  Object.defineProperty(runtime.ready, "runtime", { value: runtime, enumerable: false, configurable: true });

  return runtime;
}

/**
 * W80 P0：agent/pre-step waterfall 的纯决策。停机项目负责人返回 {kind:"reject"}（不调模型），
 * 否则返回 null 让调用方 next()。单独导出便于聚焦测试真实 listener 分支。
 */
export function projectOwnerPreStepRejection(engine, agent) {
  let blocked = false;
  try { blocked = engine?.shouldBlockAgentStep?.(agent) === true; } catch { blocked = false; }
  return blocked ? { kind: "reject" } : null;
}

/** 按 session.seq/snapshotEvents 游标拉取本 Owner 根会话新增事件，驱动提醒回调（不依赖 session/event 推送总线）。 */
export function pullSessionEventsForOwnerReminders(engine, agent) {
  const session = agent?.session || null;
  if (!engine || engine.disposed || engine.readOnly || engine.quarantined || !session) return 0;
  if (session.header?.parentSession || session.parentSession) return 0;
  const sid = session.id || session.header?.id || null;
  if (!sid || typeof session.snapshotEvents !== "function") return 0;
  if (typeof engine.isActiveProjectOwnerSession !== "function" || !engine.isActiveProjectOwnerSession(sid)) return 0;
  const endSeq = typeof session.seq === "number" ? session.seq : session.snapshotEvents().length;
  if (!engine._ownerPreStepSeqCursor) engine._ownerPreStepSeqCursor = new Map();
  const cursors = engine._ownerPreStepSeqCursor;
  if (!cursors.has(sid)) {
    // 首次见到该会话只把游标放到当前末尾（上线基线从当前起算，不回放历史事件）。
    if (cursors.size >= 128) cursors.delete(cursors.keys().next().value);
    cursors.set(sid, endSeq);
    return 0;
  }
  const fromSeq = cursors.get(sid);
  if (endSeq <= fromSeq) return 0;
  const batch = session.snapshotEvents(fromSeq, endSeq) || [];
  for (const ev of batch) {
    if (!ev) continue;
    try { maybeInjectSkillReviewOnCompaction({ ctx: engine.ctx, engine, session, event: ev }); } catch { /* 忽略单项失败 */ }
    try { maybeInjectObjectiveAlignmentOnScheduleWake({ ctx: engine.ctx, engine, session, event: ev }); } catch { /* 忽略单项失败 */ }
    if (ev.type === "tool/call" && typeof engine.recordOwnerToolCallBehavior === "function") {
      try {
        engine.recordOwnerToolCallBehavior({ sessionId: sid, toolName: ev.data?.name, args: ev.data?.arguments });
      } catch { /* 单项计数失败不阻断游标前进 */ }
    }
  }
  cursors.set(sid, endSeq);
  return batch.length;
}

export async function runProjectOwnerPreStep(engine, payload, next, projectOwnerGoalPolicy = null) {
  try { pullSessionEventsForOwnerReminders(engine, payload && payload.agent); } catch { /* 拉取失败不影响 pre-step 决策 */ }
  const rejection = projectOwnerPreStepRejection(engine, payload && payload.agent);
  if (rejection) return rejection;
  if (projectOwnerGoalPolicy && typeof projectOwnerGoalPolicy.beforeStep === "function") {
    let gate;
    try {
      gate = projectOwnerGoalPolicy.beforeStep(payload && payload.agent);
    } catch (error) {
      gate = { ok: false, reject: true, error: String(error?.message || error) };
    }
    if (gate && gate.ok === false && gate.reject === true) return { kind: "reject" };
  }
  return next();
}

/** DSH 宿主入口。返回 ready Promise；apply 完成后实例已注册所有入口，init 异步收敛。 */
export function apply(ctx, config = {}, deps = {}) {
  const runtime = createRuntime({ ctx, config, deps });
  const { config: resolved, logger: log, guardedEngine } = runtime;
  const projectOwnerGoalPolicy = createRoleSurfaceCoordinator({ ctx, engine: runtime.engine, logger: log });
  runtime.projectOwnerGoalPolicy = projectOwnerGoalPolicy;

  // 统一 disposer 必须最先注册：即使后续某个 inject 失败，宿主也能回收已建资源。
  ctx.effect(() => () => disposeRuntime(runtime));

  // W80 P0 纠偏：DSH `agent/pre-step` waterfall 根监听。停机项目负责人的任何下一步（原生用户、
  // 插件 duty/report、宿主 schedule 定时投递）都在模型调用前被 reject；不消耗模型、不删宿主日程。
  // 返回 {kind:"reject"} 与宿主 archival gate 同款；未停机/非项目负责人原样 next()。
  ctx.effect(() => {
    let off = null;
    let offCreated = null;
    try {
      off = ctx.on("agent/pre-step", (payload, next) => runProjectOwnerPreStep(runtime.engine, payload, next, projectOwnerGoalPolicy));
    } catch (error) {
      log(`pre-step listener registration failed: ${String(error?.message || error).slice(0, 200)}`);
    }
    try {
      // 新 Agent 已在名册注册（含 resume/reset 重建）时，在宿主释放输入之前装裁剪切面。
      offCreated = ctx.on("agent/created", async (payload) => {
        const agent = payload && typeof payload === "object" ? payload.agent : null;
        if (!agent) return;
        try {
          const receipt = projectOwnerGoalPolicy.onAgentCreated(agent);
          if (receipt && receipt.ok === false) {
            log(`projectOwner goal surface creation gate failed (${receipt.sessionId || "?"}): ${receipt.reason || "unknown"}`);
          }
        } catch (error) {
          log(`projectOwner goal surface agent/created failed: ${String(error?.message || error).slice(0, 200)}`);
        }
        try {
          // runner 预保留 childId 的节点：在宿主驱动首条请求前先装准确工具面（如 workerReadonly 4 件），消除全量→角色的时序窗口。
          const surface = await runtime.runner?.prepareReservedNodeSurface?.(agent);
          if (surface && surface.handled === true && surface.ok === false) {
            log(`runner reserved node surface creation gate failed (${agent.id || "?"})`);
          }
        } catch (error) {
          log(`runner reserved node surface agent/created failed: ${String(error?.message || error).slice(0, 200)}`);
          throw error;
        }
      });
    } catch (error) {
      log(`agent/created goal-surface listener registration failed: ${String(error?.message || error).slice(0, 200)}`);
    }
    return () => {
      if (typeof off === "function") off();
      if (typeof offCreated === "function") offCreated();
    };
  });
  // 插件热载/启动：引擎 init 完成后扫描现有活 Agent；只处理当前在岗项目负责人。
  runtime.ready.then(() => {
    if (runtime.disposed) return;
    try { projectOwnerGoalPolicy.sweep(); } catch (error) {
      log(`projectOwner goal surface sweep failed: ${String(error?.message || error).slice(0, 200)}`);
    }
  }, () => {});

  // 宿主原生消息 → engine.inbox：只认这里记录的 source.kind=user；
  // agent 参数里自述身份一律不采信（伪造来源 403）。
  ctx.effect(() => {
    const listeners = [];
    const onInbox = (phase) => (payload) => {
      const message = payload && typeof payload === "object" ? (payload.message || payload) : null;
      try {
        runtime.engine?.recordInboxMessage?.(message);
      } catch {}
      // W80：原生项目负责人输入 → 持久停机/恢复短令。用 payload.agent.session.id 精确映射项目负责人；
      // 非停/恢复不在此解析执行，由项目负责人模型在真实回合内调用 cluster_user_action。
      const agent = payload && typeof payload === "object" ? payload.agent : null;
      const sessionId = agent && agent.session && typeof agent.session.id === "string"
        ? agent.session.id
        : (agent && typeof agent.sessionId === "string" ? agent.sessionId : null);
      if (!sessionId || !runtime.engine || typeof runtime.engine.handleProjectOwnerInbound !== "function") return;
      try {
        const pending = runtime.engine.handleProjectOwnerInbound({ sessionId, message, phase });
        if (pending && typeof pending.catch === "function") {
          pending.catch((error) => log(`projectOwner inbound failed: ${String(error?.message || error).slice(0, 200)}`));
        }
      } catch (error) {
        log(`projectOwner inbound failed: ${String(error?.message || error).slice(0, 200)}`);
      }
    };
    for (const event of ["agent/inbox/inserted", "agent/inbox/claimed"]) {
      try {
        const off = ctx.on(event, onInbox(event.endsWith("/claimed") ? "claimed" : "inserted"));
        if (typeof off === "function") listeners.push(off);
      } catch (error) {
        log(`projectOwner inbox listener ${event} failed: ${String(error?.message || error).slice(0, 200)}`);
      }
    }
    return () => {
      for (const off of listeners) {
        try { off(); } catch {}
      }
    };
  });

  // 模型目录依赖 llm 服务：它可能在 apply 时还没挂载；等挂载后刷一次（失败只记日志）。
  ctx.inject(["llm"], (llmCtx) => {
    llmCtx.effect(() => {
      runtime.engine
        .refreshCatalog()
        .then(() => log(`模型目录就绪：${Array.isArray(runtime.engine?.catalog) ? runtime.engine.catalog.length : 0} 个`))
        .catch((error) => log(`模型目录刷新失败：${String(error?.message || error)}`));
    });
  });

  // 1) 工具：写工具经 readiness 闸门；读工具不受影响。
  // 标准作用域注册：绑定当前 toolCtx fiber 生命周期，热载 disable→enable 时由新 fiber 重新注册，
  // 不再使用跨 fiber 的 state.registered 缓存（曾因 Cordis 卸载 fiber 回收工具但缓存仍标 true 导致工具丢失）。
  ctx.inject(["tools"], (toolCtx) => {
    toolCtx.effect(() => {
      try { flushPublicToolKeepaliveNow(ctx.root || ctx); } catch { /* 清理历史残留缓存 */ }
      const definitions = [
        ...createPublicTools({
          engine: guardedEngine,
          version: resolved.version,
          runtimeInfo: runtime.runtimeInfo,
          onProjectOwnerSessionActivated: (sessionId) => projectOwnerGoalPolicy.scheduleAfterStep(sessionId),
          stateDir: runtime.stateDir,
        }),
      ];
      // 发布完整定义（含 execute/output/parameters）供 own 层窄 schema 注册作母本；
      // 宿主 ctx.tools.get 只返回轻量句柄，不能直接展开重注册。
      publishPublicToolDefinitions(definitions);
      const disposers = definitions.map((definition) => toolCtx.tools.register(definition));
      return () => {
        clearPublicToolDefinitions();
        for (const dispose of [...disposers].reverse()) {
          try {
            if (typeof dispose === "function") dispose();
            else if (dispose && typeof dispose.dispose === "function") dispose.dispose();
          } catch { /* 继续释放其余工具 */ }
        }
      };
    });
  });

  // 3) 面板：同源路由 + index 注入（token 与 API 前缀给客户端）。
  //    init 失败/quarantine 也注册路由：面板要能显示健康与 quarantine；写操作由 server
  //    内的鉴权/引擎闸门拒绝，index 不复制业务判断。
  //    注入事件在宿主根上下文 emit；必须在根 ctx 监听，注册到 webCtx 子上下文收不到。
  ctx.effect(() => {
    const off = ctx.on("webserver/index-inject", (table) => {
      const server = runtime.server;
      if (!server) return;
      try {
        for (const row of server.injectionRows()) table.push(row);
      } catch (error) {
        log(`面板 index 注入失败：${String(error?.message || error)}`);
      }
    });
    return () => {
      try {
        if (typeof off === "function") off();
      } catch {
        /* ignore */
      }
    };
  });
  ctx.inject(["webServer"], (webCtx) => {
    let server;
    try {
      server = deps.server || new PanelServer({ ctx: webCtx, engine: guardedEngine, config: { ...resolved, stateDir: runtime.stateDir }, logger: log, runtimeInfo: runtime.runtimeInfo, nativeSubagents: runtime.nativeSubagents });
    } catch (error) {
      log(`面板初始化失败（工具/命令仍可用）：${String(error?.message || error).slice(0, 300)}`);
      return;
    }
    runtime.server = server;
    webCtx.effect(() => webCtx.webServer.register({
      kind: "prefix",
      path: server.path,
      handler: async (req, res) => {
        await runtime.ready;
        return server.handle(req, res);
      },
    }));
    log(`panel route ${server.path}`);
    // 宿主服务（agents/sessionController）已就绪：启动延后的监管 tick。
    runtime.engine?.onHostReady?.();
  });

  // 4) 子代理 provider（可选；执行默认走独立会话，不依赖父 agent 存活）。
  //    capabilities 与宿主实际能力一致：agentPreset 不支持（不伪造），continuable 由
  //    宿主本地续跑管理器接管（0.4 起宿主不再调用 provider.prepareContinuable）。
  ctx.inject(["subagents"], (subCtx) => {
    subCtx.effect(() => subCtx.subagents.registerProvider({
      name: "agent-cluster",
      inheritsParentContext: false,
      continuable: true,
      capabilities: { agentOptions: true, agentPreset: false, depthLimit: true },
    }));
  });

  // 5) W68 根监听：先同步喂 runner 的 TeamRegistry（受管 lead 的直接子代理自动准入 + 启动即
  //    restrict；超员/裁剪失败/已关闭 lead 的额外子代理尽力回收），得到 {managed, accepted,...}；
  //    再把它作为第 4 参交给 engine.observeSubagent 做影子观测（旧签名忽略额外参数；由 lead
  //    适配 engine 区分 managed 成员与普通影子）。任何异常分别吞掉并记日志，绝不影响宿主循环。
  //    必须在根 ctx 监听（子上下文监听不到宿主根事件；见 index-wiring 假 ctx 的约束）。
  ctx.effect(() => {
    const observe = (info, parent, phase) => {
      let teamResult = null;
      try {
        const activeRunner = runtime.runner || runner;
        teamResult = activeRunner?.handleHostSubagentEvent?.(info, phase, parent) ?? null;
      } catch (error) {
        log(`受管团队事件处理失败（${phase}）：${String(error?.message || error).slice(0, 200)}`);
      }
      try {
        guardedEngine.observeSubagent?.(info, phase, parent, teamResult);
      } catch (error) {
        log(`影子子代理观测失败（${phase}）：${String(error?.message || error).slice(0, 200)}`);
      }
      // W72：同步更新原生子代理内存树（只增删缓存，不写任何持久状态；异常吞掉不影响宿主循环）。
      try {
        runtime.nativeSubagents?.handleHostEvent?.(info, phase);
      } catch (error) {
        log(`原生子代理事件处理失败（${phase}）：${String(error?.message || error).slice(0, 200)}`);
      }
      // Owner 原生 subagent 只读核查：宿主可能在 agent/created 之后才投递 prompt，这里同步再装一次白名单/沙箱。
      try {
        if (phase === "start" && info && typeof info === "object") {
          const childId = typeof info.id === "string" && info.id.trim()
            ? info.id.trim()
            : (typeof info.sessionId === "string" && info.sessionId.trim() ? info.sessionId.trim() : null);
          if (childId) projectOwnerGoalPolicy.installOwnerSubagentSession(childId, { provider: typeof info.provider === "string" ? info.provider : null });
        }
      } catch (error) {
        log(`owner subagent readonly surface install failed: ${String(error?.message || error).slice(0, 200)}`);
      }
    };
    const offStart = ctx.on("subagent/start", (info, parent) => observe(info, parent, "start"));
    const offEnd = ctx.on("subagent/end", (info, parent) => observe(info, parent, "end"));
    return () => {
      for (const off of [offStart, offEnd]) {
        try {
          if (typeof off === "function") off();
        } catch {
          /* 单个监听注销失败不阻断另一个 */
        }
      }
    };
  });

  return runtime.ready;
}

/**
 * 宿主定时器唤醒 Owner 根会话时，在第一拍注入「主目标对齐自检」（主目标 goal/doneWhen 与 northStar 进度来自持久项目卡，确定性搬运）。
 * 与 inject 空闲黑洞的区别：宿主 schedule 消息（source.kind==="schedule"）本身已经触发该会话进入新模型回合，
 * 此时 agent.inject 写入 next-step 会在本回合第一个 step 被消费，不会闲置在队列里。
 */
/** 构建 mapreduce 运行中团队/批次的分片进度摘要（确定性只读现有状态，不猜业务规则，不拦截任何动作）。 */
export function buildMapReduceProgressLines(engine, wsIds) {
  const lines = [];
  try {
    const wsSet = wsIds instanceof Set ? wsIds : new Set(Array.isArray(wsIds) ? wsIds : []);
    const teams = typeof engine?.teamRoster?.list === "function" ? engine.teamRoster.list() : [];
    for (const team of Array.isArray(teams) ? teams : []) {
      if (!team || team.status !== "active") continue;
      const inWs = wsSet.size === 0 || wsSet.has(team.workspaceId) || wsSet.has(team.workspacePath);
      if (!inWs) continue;
      const asg = Array.isArray(team.assignments) ? team.assignments : [];
      const completed = asg.filter((a) => a?.state === "completed").length;
      const running = asg.filter((a) => a?.state === "running").length;
      const failed = asg.filter((a) => a?.state === "failed").length;
      const maxW = Number(team.maxWorkers) || 0;
      const idle = Math.max(0, maxW - running);
      lines.push(`团队「${String(team.name || team.id || "").slice(0, 28)}」：累计交办 completed=${completed} / running=${running} / failed=${failed}，maxWorkers=${maxW}，空闲可补派估算≈${idle}（受宿主全局 subagent 并发上限 10 钳制）`);
      if (lines.length >= 6) break;
    }
    let summaries = [];
    try { summaries = typeof engine?.store?.listCampaigns === "function" ? engine.store.listCampaigns() : []; } catch { summaries = []; }
    let campaignLines = 0;
    let hasMapReduce = false;
    for (const summary of Array.isArray(summaries) ? summaries : []) {
      if (!summary || summary.status !== "running") continue;
      const inWs = wsSet.size === 0 || wsSet.has(summary.workspaceId) || wsSet.has(summary.workspace);
      if (!inWs) continue;
      if (campaignLines >= 4) break;
      let full = summary;
      try { full = engine?.store?.getCampaign?.(summary.id) || summary; } catch { full = summary; }
      const items = Array.isArray(full?.taskEntry?.items) ? full.taskEntry.items : (Array.isArray(full?.taskSpec?.items) ? full.taskSpec.items : null);
      const nodes = full?.nodes ? (Array.isArray(full.nodes) ? full.nodes : Object.values(full.nodes)) : [];
      const nodeStates = nodes.reduce((m, n) => { const s = String(n?.state || n?.status || "unknown"); m[s] = (m[s] || 0) + 1; return m; }, {});
      const queue = full?.workQueue && typeof full.workQueue === "object" ? full.workQueue : null;
      const queueItems = queue && queue.items && typeof queue.items === "object" ? Object.values(queue.items) : null;
      const cfg = full?.taskEntry?.config || full?.config || ((items || queueItems) ? "batch" : "single");
      const totalShards = items ? items.length : (queueItems ? queueItems.length : null);
      const parts = Object.entries(nodeStates).slice(0, 5).map(([k, v]) => `${k}=${v}`).join(" / ") || "无节点";
      lines.push(`任务 ${String(summary.id || "").slice(0, 24)}（${cfg}）：节点 ${parts}${totalShards !== null ? `，分片条目 total=${totalShards}` : ""}`);
      if (queueItems) {
        const qStates = queueItems.reduce((m, it) => { const st = String(it?.state || "unknown"); m[st] = (m[st] || 0) + 1; return m; }, {});
        const qClaims = queue.claims && typeof queue.claims === "object"
          ? Object.values(queue.claims).filter((c) => c?.state === "active").length : 0;
        const qParts = Object.entries(qStates).slice(0, 6).map(([k, v]) => `${k}=${v}`).join(" / ");
        lines.push(`工作池 ${String(summary.id || "").slice(0, 24)}：分片 total=${queueItems.length}，${qParts || "无状态"}，活动 claims=${qClaims}（原子领片进度）`);
      }
      if (cfg === "batch" || queueItems) hasMapReduce = true;
      campaignLines += 1;
    }
    if (lines.length && hasMapReduce) {
      lines.push("reduce 时机：若已完成分片（verified/按项目约定的验收）达到阈值或距上次合并超过项目周期（建议约 20～30 分钟），安排一次 reduce：只读 verified 分片输出 → 过项目闭环硬门入账 → report 更新 northStar/项目卡；不要把分片一直堆着不合并。");
    }
    if (lines.length) {
      lines.push("时间盒/收口：在跑交办约 20 分钟无新进展或卡 reported_waiting_closeout 时，让 Leader 用 cluster_task action=report kind=completed 带 text/evidence 收口（可带 abandonPendingMembers:true），或 owner stop 释放后补派；不代签真人审批。");
    }
  } catch { /* 进度摘要失败不影响自检卡 */ }
  return lines;
}

export function maybeInjectObjectiveAlignmentOnScheduleWake({ ctx = null, engine = null, session = null, event = null } = {}) {
  if (event?.type !== "user/message" || !engine || engine.disposed || engine.readOnly || engine.quarantined) return false;
  const msg = event?.message || event?.data?.message || event?.data || event;
  const src = msg?.source || event?.source || null;
  if (src?.kind !== "schedule") return false;
  const sid = session?.id || session?.header?.id || null;
  if (!sid || session?.header?.parentSession || session?.parentSession) return false;
  let ownerEntries = [];
  try { ownerEntries = typeof engine.projectOwners?.findActiveBySession === "function" ? engine.projectOwners.findActiveBySession(sid) : []; } catch { ownerEntries = []; }
  const entryList = Array.isArray(ownerEntries) ? ownerEntries.filter(Boolean) : (ownerEntries ? [ownerEntries] : []);
  if (!entryList.length) return false;
  if (typeof engine.isProjectOwnerStoodDown === "function" && engine.isProjectOwnerStoodDown(sid)) return false;
  let agent = null;
  try { agent = ctx?.get?.("agents")?.get?.(sid) || null; } catch { agent = null; }
  if (!agent || agent.status === "disposed" || typeof agent.inject !== "function") return false;

  const wsIds = new Set(entryList.map((e) => e?.workspaceId).filter((v) => typeof v === "string" && v.trim()));
  let project = null;
  try {
    const wm = typeof engine.workMetrics === "function" ? engine.workMetrics() : null;
    const projects = Array.isArray(wm?.projects) ? wm.projects : [];
    project = projects.find((p) => p && wsIds.has(p.workspaceId) && (p.goal || p.doneWhen || p.northStar)) || null;
  } catch { project = null; }

  // goal 解析顺序：项目卡 seed.goal -> 名册该工作区 activeCampaignId 对应主任务的持久 goal/objective（与工作台 activeCampaign 同源）。
  let resolvedGoal = typeof project?.goal === "string" && project.goal.trim() ? project.goal.trim() : "";
  let resolvedDone = typeof project?.doneWhen === "string" && project.doneWhen.trim() ? project.doneWhen.trim() : "";
  let goalSource = resolvedGoal ? "项目卡 goal" : null;
  if (!resolvedGoal) {
    try {
      const snap = typeof engine.projectOwners?.snapshot === "function" ? engine.projectOwners.snapshot() : null;
      const wsMap = snap?.workspaces && typeof snap.workspaces === "object" ? snap.workspaces : {};
      for (const wsId of wsIds) {
        const activeId = wsMap[wsId]?.activeCampaignId || null;
        if (!activeId) continue;
        const camp = typeof engine.store?.getCampaign === "function" ? engine.store.getCampaign(activeId) : (typeof engine.get === "function" ? engine.get(activeId) : null);
        if (!camp) continue;
        const g = String(camp.taskEntry?.goal || camp.taskSpec?.goal || (typeof camp.objective === "string" ? camp.objective : "") || "").trim();
        if (g) {
          resolvedGoal = g;
          resolvedDone = String(camp.taskEntry?.doneWhen || camp.taskSpec?.doneWhen || "").trim();
          goalSource = `主任务卡 ${activeId}`;
          break;
        }
      }
    } catch { /* 回退失败不影响 northStar 展示 */ }
  }
  const northStarSummaryForGate = project?.northStar || resolvedGoal || resolvedDone;
  if (!northStarSummaryForGate) return false;

  const goalText = resolvedGoal ? `${resolvedGoal.slice(0, 300)}${goalSource ? `（来源：${goalSource}）` : ""}` : "（项目卡未填写 goal，请先确认主目标 goal）";
  const doneText = resolvedDone ? resolvedDone.slice(0, 180) : null;
  let starText = "尚未上报 northStar";
  if (project?.northStar && typeof project.northStar === "object") {
    starText = `${project.northStar.label || "northStar"}=${project.northStar.value ?? "未上报"}${project.northStar.unit || ""}`;
  } else if (typeof project?.northStar === "string" && project.northStar.trim()) starText = project.northStar.trim().slice(0, 120);

  let progressLines = [];
  try { progressLines = buildMapReduceProgressLines(engine, wsIds); } catch { progressLines = []; }
  const lines = [
    "【主目标对齐提醒】本次为定时唤醒。先对照本工作区主目标再执行本轮任务：",
    `主目标：${goalText}`,
    ...(doneText ? [`完成标准：${doneText}`] : []),
    `当前 northStar：${starText}`,
    "请核对：本轮拟做的工作是否直接推进上述目标与完成度？若 northStar 填的是过程指标而非目标完成度，请用 cluster_task action=report 更正为主目标进度，过程指标改用 metric 上报。",
    ...(progressLines.length ? ["【当前进度】", ...progressLines] : []),
  ];
  agent.inject({
    id: `objective-align-schedule:${sid}:${event.seq ?? event.time ?? Date.now()}`,
    role: "user",
    content: [{ type: "text", text: lines.join("\n") }],
    source: { kind: "plugin-objective-align" },
  });
  return true;
}

/** session/event 根总线回调（抽出纯函数便于直接测试事件接线；异常各自记日志不互相阻断）。 */
export function handleSessionEventForOwnerReminders({ ctx = null, engine = null, session = null, event = null } = {}) {
  try { maybeInjectSkillReviewOnCompaction({ ctx, engine, session, event }); } catch { /* 复习提示失败不影响其它 */ }
  try { maybeInjectObjectiveAlignmentOnScheduleWake({ ctx, engine, session, event }); } catch { /* 目标自检提示失败不影响其它 */ }
  try {
    if (event?.type === "tool/call" && !(session?.header?.parentSession || session?.parentSession)) {
      const sid = session?.id || session?.header?.id || null;
      if (sid && engine && typeof engine.recordOwnerToolCallBehavior === "function") {
        engine.recordOwnerToolCallBehavior({ sessionId: sid, toolName: event?.data?.name, args: event?.data?.arguments });
      }
    }
  } catch { /* 负责人行为统计失败不影响会话 */ }
}

/** 上下文压缩完成后给在岗 Owner 静默 inject 一条 SKILL 复习提示（只入下一拍上下文，不唤醒模型回合、不影响其它角色）。 */
export function maybeInjectSkillReviewOnCompaction({ ctx = null, engine = null, session = null, event = null } = {}) {
  if (event?.type !== "compaction/end" || !engine || engine.disposed || engine.readOnly || engine.quarantined) return false;
  const sid = session?.id || session?.header?.id || null;
  if (!sid || session?.header?.parentSession || session?.parentSession) return false;
  const hits = typeof engine.projectOwners?.findActiveBySession === "function" ? engine.projectOwners.findActiveBySession(sid) : null; const active = Array.isArray(hits) ? hits.filter(Boolean) : (hits ? [hits] : []); if (!active.length) return false;
  if (typeof engine.isProjectOwnerStoodDown === "function" && engine.isProjectOwnerStoodDown(sid)) return false;
  let agent = null;
  try { agent = ctx?.get?.("agents")?.get?.(sid) || null; } catch { agent = null; }
  if (!agent || agent.status === "disposed" || typeof agent.inject !== "function") return false;
  agent.inject({
    id: `skill-review-compaction:${sid}:${event.seq ?? event.time ?? 0}`,
    role: "user",
    content: [{ type: "text", text: "【上下文压缩后提醒】摘要可能遗漏现行规则。你是项目负责人，先重新理解管理方法论：定方向、派工协调、独立复核、核验收口；有界工作用 cluster_task 或 subagent 下放。做派工、验收、停手或真人关口判断前，先用 skill 工具加载 agent-cluster（或读取已安装的 SKILL.md）核对现行规则。" }],
    source: { kind: "plugin-compaction-skill-review" },
  });
  return true;
}
