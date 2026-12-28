/**
 * tools-runtime.js — 每次 createClusterTools 调用创建一个 runtime：
 * 身份解析、运行时自检、临时会话服务懒取、团队汇报工具缓存与启动/取消执行体。
 */
import { RUNTIME_VERSION, buildRuntimeInfo } from "./runtime-info.js";
import { makeIdentityResolver } from "./tools-common.js";
import { createTeamReportTools } from "./team-report.js";
import { TempWorkspaceSessionService } from "./temp-workspace-session.js";
import { createWorkRuntime } from "./tools-work-runtime.js";

export function createToolRuntime(options = {}) {
  const {
    engine, version = RUNTIME_VERSION, resolveActor = null, runtimeInfo = null,
    onProjectOwnerSessionActivated = null, stateDir = null, now = undefined, randomId = undefined,
    withPublicTeam = false, tempWorkspaceSessions = null,
  } = options;
  const auth = makeIdentityResolver(resolveActor);
  // W71 运行时自检：只读；与 /api/state 共用同一构造。
  const readRuntime = () => {
    try {
      if (typeof runtimeInfo === "function") return runtimeInfo();
      if (runtimeInfo && typeof runtimeInfo === "object") return runtimeInfo;
      return buildRuntimeInfo({ version });
    } catch {
      return buildRuntimeInfo({ version });
    }
  };
  // 0045 §6 跨区特殊临时会话：service 由 public-surface 创建并挂到 engine.tempWorkspaceSessions；
  // 这里懒取（直接 createClusterTools 的调用方也能用显式参/状态目录兜底），未接通时明确拒绝。
  let tempSessionService = tempWorkspaceSessions && typeof tempWorkspaceSessions.create === "function"
    ? tempWorkspaceSessions : null;
  const tempSessionServiceFor = () => {
    if (tempSessionService) return tempSessionService;
    if (engine && engine.tempWorkspaceSessions && typeof engine.tempWorkspaceSessions.create === "function") {
      tempSessionService = engine.tempWorkspaceSessions;
      return tempSessionService;
    }
    const dir = stateDir || engine?.stateDir || engine?.store?.dir || null;
    if (!dir) return null;
    try {
      tempSessionService = new TempWorkspaceSessionService({
        engine, stateDir: dir,
        ...(typeof now === "function" ? { now } : {}),
        ...(typeof randomId === "function" ? { randomId } : {}),
      });
    } catch {
      tempSessionService = null;
    }
    return tempSessionService;
  };
  let teamReportToolsCache = null;
  const teamReportToolsFor = () => {
    if (!teamReportToolsCache) {
      teamReportToolsCache = createTeamReportTools({
        engine: engine || {},
        stateDir: stateDir ?? engine?.stateDir ?? engine?.store?.dir ?? null,
        ...(typeof now === "function" ? { now } : {}),
        ...(typeof randomId === "function" ? { randomId } : {}),
      });
    }
    return teamReportToolsCache;
  };
  const runtime = {
    engine, auth, readRuntime, tempSessionServiceFor, teamReportToolsFor,
    onProjectOwnerSessionActivated, withPublicTeam, now, randomId, stateDir,
  };
  const work = createWorkRuntime({ engine, auth, readRuntime });
  runtime.runStartWork = work.runStartWork;
  runtime.runControlCancel = work.runControlCancel;
  return runtime;
}
