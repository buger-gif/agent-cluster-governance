/**
 * 0044 S1 — 原生会话桥（只读事实 + 语义标题写入）。
 *
 * 依据（运行中 DSH 安装）：
 * - @deepseek-ai/dsh-session-title：`ctx.get('sessionTitle').rename(session, title)`
 *   是同步方法，必须是 `ctx.get('sessions').get(id)` 返回的那个 live Session 对象；
 *   空标题/非 live 会抛错。改名写宿主持久 `session/title` 日志并 pin 标题，原生侧边栏从
 *   该投影显示名称，不另建侧边栏或副本。
 * - @deepseek-ai/dsh-api-session-controller（0.4）：`list({}, signal)` 返回 `{ items: SessionSummary[] }`
 *   （含 `sessionId, running, agentAvailable, cwd, projections.values.title` 等），冷会话只读持久事实。
 *   这里不调用 `sessionController.rename`（可能 resolve/恢复 Agent，有副作用）；冷会话留给宿主原生入口。
 *
 * 本模块不创建会话、不伪造会话 ID、不改宿主配置。服务缺失/会话不在 live store/
 * 宿主拒绝时逐条返回结构化 skipped/failed，不假定成功。
 */
import path from "node:path";
import fs from "node:fs";
import { workspaceMainDirectory } from "./workspace-path.js";

/** 默认目标标题上限（UTF-8 字节），刻意低于常见 120/200 配置上限；宿主仍会按自身配置归一/截断。 */
export const DEFAULT_NATIVE_TITLE_MAX_BYTES = 120;

function isObj(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}
function arr(value) {
  return Array.isArray(value) ? value : [];
}
function cleanLabel(value) {
  if (typeof value !== "string") return "";
  return value.replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim();
}
function byteLength(text) {
  return Buffer.byteLength(String(text), "utf8");
}
function truncateUtf8(text, maxBytes) {
  const input = String(text);
  if (maxBytes <= 0) return "";
  if (byteLength(input) <= maxBytes) return input;
  let out = "";
  let used = 0;
  for (const ch of input) {
    const n = byteLength(ch);
    if (used + n > maxBytes) break;
    out += ch;
    used += n;
  }
  return out;
}
function nonEmptyString(value) {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}
function shortError(error) {
  const message = error && typeof error.message === "string" ? error.message : String(error);
  return cleanLabel(message).slice(0, 200) || "unknown_error";
}
function getService(ctx, name) {
  if (!ctx) return undefined;
  try {
    if (typeof ctx.get === "function") {
      const value = ctx.get(name);
      if (value !== undefined) return value;
    }
  } catch {
    // Cordis 未注册该服务时会快速失败；继续尝试属性读取后按缺失处理。
  }
  try {
    return ctx[name];
  } catch {
    return undefined;
  }
}
function isManagedSemanticTitle(title) {
  const text = cleanLabel(title);
  return (text.startsWith("项目:") || text.startsWith("项目："))
    && (text.includes("｜工作:") || text.includes("｜工作："))
    && (text.includes("｜角色:") || text.includes("｜角色："));
}

/** 只读比较路径：存在则用宿主真实路径，避免 /tmp 与 /private/tmp 类别名误判；不写盘。 */
function canonicalPath(value) {
  const text = nonEmptyString(value);
  if (!text) return null;
  const resolved = path.resolve(text);
  try {
    return typeof fs.realpathSync.native === "function" ? fs.realpathSync.native(resolved) : fs.realpathSync(resolved);
  } catch {
    return resolved;
  }
}

/**
 * 构造含项目/工作/角色的语义标题。三个字段缺失任一即返回 null（不造半截标题）。
 * 按 UTF-8 字节预算分配，确保角色与项目前缀不会被尾部截断吃掉。
 */
export function buildNativeSessionTitle({
  projectName,
  workName,
  role,
  maxBytes = DEFAULT_NATIVE_TITLE_MAX_BYTES,
} = {}) {
  const project = cleanLabel(projectName);
  const work = cleanLabel(workName);
  const roleText = cleanLabel(role);
  if (!project || !work || !roleText) return null;
  const requestedLimit = maxBytes === undefined ? DEFAULT_NATIVE_TITLE_MAX_BYTES : maxBytes;
  if (!Number.isInteger(requestedLimit) || requestedLimit < 48) return null;
  const limit = requestedLimit;
  const prefix = "项目:";
  const workLabel = "｜工作:";
  const roleLabel = "｜角色:";
  let remaining = limit - byteLength(prefix + workLabel + roleLabel);
  if (remaining < 3) return null;
  const roleBudget = Math.min(byteLength(roleText), Math.max(1, Math.min(36, Math.floor(remaining * 0.32))));
  const roleOut = truncateUtf8(roleText, roleBudget);
  remaining -= byteLength(roleOut);
  const projectBudget = Math.min(byteLength(project), Math.max(1, Math.floor(remaining * 0.45)));
  const projectOut = truncateUtf8(project, projectBudget);
  remaining -= byteLength(projectOut);
  const workOut = truncateUtf8(work, Math.max(1, remaining));
  if (!roleOut || !projectOut || !workOut) return null;
  return `${prefix}${projectOut}${roleLabel}${roleOut}${workLabel}${workOut}`;
}

/**
 * 读取宿主原生会话事实（只读，不激活冷会话、不改标题）。
 * 返回 `{ available, source, readAt, sessions }`；不可用时 available=false、sessions=[]、
 * reason 说明缺失服务/失败，不把不可用伪装成“0 会话”的业务结论。
 */
export async function readNativeSessionFacts(ctx, { signal = null, projects = [] } = {}) {
  const readAt = new Date().toISOString();
  const controller = getService(ctx, "sessionController");
  const sessions = getService(ctx, "sessions");
  const titles = getService(ctx, "sessionTitle");
  const agents = getService(ctx, "agents");
  const registry = getService(ctx, "workspaceRegistry");
  const registryState = { available: false, source: "workspaceRegistry.list", reason: null, workspaces: [] };
  if (registry && typeof registry.list === "function") {
    try {
      const listed = registry.list();
      if (Array.isArray(listed)) {
        registryState.available = true;
        for (const row of listed) {
          if (!isObj(row)) continue;
          const id = nonEmptyString(row.id);
          const wsPath = workspaceMainDirectory(registry, row);
          const status = nonEmptyString(row.status);
          if (!id || !wsPath) continue;
          registryState.workspaces.push({
            id,
            path: wsPath,
            canonicalPath: canonicalPath(wsPath),
            ...(nonEmptyString(row.title) ? { title: row.title.trim() } : {}),
            ...(status ? { status } : {}),
          });
        }
      } else {
        registryState.reason = "workspace_registry_list_not_array";
      }
    } catch (error) {
      registryState.reason = `workspace_registry_list_failed:${shortError(error)}`;
    }
  } else {
    registryState.reason = "workspace_registry_unavailable";
  }
  const projectPaths = new Map();
  for (const project of arr(projects)) {
    if (!isObj(project)) continue;
    const wsPath = nonEmptyString(project.workspacePath);
    if (!wsPath) continue;
    const key = canonicalPath(wsPath);
    if (!projectPaths.has(key)) projectPaths.set(key, []);
    projectPaths.get(key).push({
      projectId: nonEmptyString(project.id),
      workspaceId: nonEmptyString(project.workspaceId),
      projectName: nonEmptyString(project.name),
    });
  }
  const enrich = (fact, raw, liveHeader = null) => {
    const rawCwd = nonEmptyString(raw && raw.cwd);
    const liveCwd = nonEmptyString(liveHeader && liveHeader.cwd);
    const cwd = liveCwd || rawCwd;
    if (cwd) {
      fact.cwd = cwd;
      if (liveCwd && rawCwd && canonicalPath(liveCwd) !== canonicalPath(rawCwd)) fact.cwdConflict = true;
      const resolvedCwd = canonicalPath(cwd);
      const matched = projectPaths.get(resolvedCwd);
      // 同 cwd 对应多个项目时保持不归属，避免猜错。
      if (matched && matched.length === 1) {
        if (matched[0].projectId) fact.projectId = matched[0].projectId;
        if (matched[0].workspaceId) fact.workspaceId = matched[0].workspaceId;
        if (matched[0].projectName) fact.projectName = matched[0].projectName;
      }
      if (registryState.available) {
        const registered = registryState.workspaces.filter((item) => item.canonicalPath === resolvedCwd);
        if (registered.length === 1) {
          fact.registeredWorkspaceId = registered[0].id;
          fact.registeredWorkspacePath = registered[0].path;
          fact.workspaceRegistryMatch = "exact";
        } else {
          fact.workspaceRegistryMatch = registered.length > 1 ? "ambiguous" : "none";
        }
      } else {
        fact.workspaceRegistryMatch = "unknown";
      }
    }
    for (const key of ["origin", "parentSessionId"]) {
      const value = nonEmptyString(raw && raw[key]);
      if (value) fact[key] = value;
    }
    for (const key of ["running", "agentAvailable", "blank"]) {
      if (raw && typeof raw[key] === "boolean") fact[key] = raw[key];
    }
    for (const key of ["updatedAt", "createdAt"]) {
      if (raw && typeof raw[key] === "number" && Number.isFinite(raw[key])) fact[key] = raw[key];
      else if (raw && typeof raw[key] === "string" && raw[key].trim()) fact[key] = raw[key].trim();
    }
    return fact;
  };
  const liveSession = (sessionId) => {
    if (!sessions || typeof sessions.get !== "function") return null;
    try {
      const value = sessions.get(sessionId);
      return value && typeof value.id === "string" && value.id === sessionId ? value : null;
    } catch {
      return null;
    }
  };
  const liveTitle = (session) => {
    if (!session || !titles || typeof titles.get !== "function") return null;
    try {
      const snapshot = titles.get(session);
      return snapshot && typeof snapshot.title === "string" && snapshot.title.trim() ? snapshot.title.trim() : null;
    } catch {
      return null;
    }
  };

  if (controller && typeof controller.list === "function") {
    try {
      const rows = arr((await controller.list({}, signal))?.items);
      const out = [];
      for (const row of rows) {
        if (!isObj(row)) continue;
        const sessionId = nonEmptyString(row.sessionId);
        if (!sessionId) continue;
        const live = liveSession(sessionId);
        const liveHeader = live && isObj(live.header) ? live.header : null;
        const fact = enrich({ sessionId }, row, liveHeader);
        const projectionTitle = row.projections && row.projections.values
          && typeof row.projections.values.title === "string" && row.projections.values.title.trim()
          ? row.projections.values.title.trim()
          : null;
        if (live) fact.live = true;
        else if (sessions && typeof sessions.get === "function") fact.live = false;
        const title = projectionTitle || liveTitle(live);
        if (title) fact.title = title;
        out.push(fact);
      }
      return { available: true, source: "sessionController.list", readAt, sessions: out, workspaceRegistry: registryState };
    } catch (error) {
      return {
        available: false,
        source: "sessionController.list",
        readAt,
        sessions: [],
        reason: `session_controller_list_failed:${shortError(error)}`,
        workspaceRegistry: registryState,
      };
    }
  }

  if (sessions && typeof sessions.list === "function") {
    try {
      const rows = sessions.list();
      const out = [];
      for (const session of arr(rows)) {
        if (!isObj(session) || !nonEmptyString(session.id)) continue;
        const header = isObj(session.header) ? session.header : {};
        const fact = enrich({ sessionId: session.id, live: true }, header);
        const title = liveTitle(session);
        if (title) fact.title = title;
        let status = null;
        if (agents && typeof agents.get === "function") {
          try {
            const agent = agents.get(session.id);
            if (agent && typeof agent.status === "string") status = agent.status;
          } catch {
            status = null;
          }
        }
        if (status === "running") fact.running = true;
        else if (status !== null) fact.running = false;
        out.push(fact);
      }
      return { available: true, source: "sessions.list", readAt, sessions: out, workspaceRegistry: registryState };
    } catch (error) {
      return {
        available: false,
        source: "sessions.list",
        readAt,
        sessions: [],
        reason: `sessions_list_failed:${shortError(error)}`,
        workspaceRegistry: registryState,
      };
    }
  }
  return {
    available: false,
    source: null,
    readAt,
    sessions: [],
    reason: "native_session_services_unavailable",
    workspaceRegistry: registryState,
  };
}

/**
 * 只读核对一个原生会话的 cwd、宿主 workspaceRegistry 归属和项目路径是否一致。
 * 缺 cwd/缺注册表事实时返回 consistent=null + 明确 gap，不猜一致。
 */
export function checkNativeWorkspaceConsistency(fact, { projectPath = null } = {}) {
  if (!isObj(fact)) {
    return { consistent: null, reason: "missing_session_fact", gap: "缺少原生会话事实，无法核对工作区归属" };
  }
  const cwd = nonEmptyString(fact.cwd);
  if (!cwd) {
    return { consistent: null, reason: "missing_session_cwd", gap: `会话 ${fact.sessionId || "?"} 缺少真实 cwd，无法核对宿主工作区归属` };
  }
  if (fact.cwdConflict === true) {
    return { consistent: false, reason: "cwd_summary_conflict", gap: `会话 ${fact.sessionId || "?"} 的 live cwd 与摘要 cwd 不一致，按真实 live cwd 只读标出待核对` };
  }
  const match = fact.workspaceRegistryMatch;
  if (match === "ambiguous") {
    return { consistent: null, reason: "workspace_registry_ambiguous", gap: `会话 ${fact.sessionId || "?"} 的 cwd 命中多个宿主工作区，无法唯一归属` };
  }
  if (match !== "exact") {
    return {
      consistent: match === "none" ? false : null,
      reason: match === "none" ? "workspace_registry_mismatch" : "workspace_registry_unavailable",
      gap: match === "none"
        ? `会话 ${fact.sessionId || "?"} 的 cwd 未精确命中任何 DSH 已注册工作区，按错配只读标出`
        : `会话 ${fact.sessionId || "?"} 缺少宿主 workspaceRegistry 事实，无法确认注册归属`,
    };
  }
  if (projectPath) {
    const expected = canonicalPath(projectPath);
    const actual = canonicalPath(cwd);
    if (expected && actual && expected !== actual) {
      return { consistent: false, reason: "project_workspace_mismatch", gap: `会话 ${fact.sessionId || "?"} 的真实 cwd 与项目路径不一致，按错配只读标出` };
    }
  }
  return { consistent: true, reason: null, gap: null };
}

/**
 * 从统一投影收集可确认会话 ID 的标题目标（只含载体/投影里真实记录的 ID）：
 * - 项目负责人（campaign owner / project.owner）；
 * - 正在 running 的团队交办 → 常驻 Leader（历史 assignment 不回填）；
 * - 项目团队名册里的 Leader（暂无交办时按团队名工作语义）。
 * 独立 worker/verifier/integrator/auditor 的会话 ID 目前不在这套旧投影中：
 * 调用方创建这些角色时应把真实 `{sessionId, projectName, workName, role}` 直接传给
 * `applyNativeSessionTitles`，不在此处编造 ID 或角色。
 */
export function collectNativeTitleTargets(projection) {
  if (!isObj(projection)) return [];
  const projects = arr(projection.projects).filter(isObj);
  const projectByWorkspace = new Map();
  for (const project of projects) {
    const key = nonEmptyString(project.workspaceId);
    if (key && !projectByWorkspace.has(key)) projectByWorkspace.set(key, project);
  }
  const targets = [];
  const seen = new Set();
  const add = (target) => {
    const sessionId = nonEmptyString(target && target.sessionId);
    if (!sessionId || seen.has(sessionId)) return;
    const projectName = cleanLabel(target.projectName);
    const workName = cleanLabel(target.workName);
    const role = cleanLabel(target.role);
    if (!projectName || !workName || !role) return;
    seen.add(sessionId);
    targets.push({ ...target, sessionId, projectName, workName, role });
  };
  for (const card of arr(projection.workCards)) {
    if (!isObj(card)) continue;
    const sessionId = nonEmptyString(card.sessionId);
    if (!sessionId) continue;
    const workspaceId = nonEmptyString(card.workspaceId);
    const project = workspaceId ? projectByWorkspace.get(workspaceId) : null;
    const projectName = (project && nonEmptyString(project.name)) || workspaceId;
    let role = null;
    if (card.source === "campaign") role = "项目负责人";
    else if (card.source === "team_assignment") role = "常驻Leader";
    else if (card.source === "legacy_task") role = "执行会话";
    if (!role) continue;
    add({
      sessionId,
      projectName: projectName || "未归属项目",
      workName: card.title || card.goal || card.taskId,
      role,
      taskId: card.taskId || null,
      workspaceId: workspaceId || null,
      source: card.source,
    });
  }
  for (const project of projects) {
    const projectName = nonEmptyString(project.name) || nonEmptyString(project.workspaceId) || "未归属项目";
    const ownerId = nonEmptyString(project.owner && project.owner.kind === "session" ? project.owner.id : null);
    if (ownerId) {
      add({
        sessionId: ownerId,
        projectName,
        workName: project.goal || project.stage || projectName,
        role: "项目负责人",
        workspaceId: project.workspaceId || null,
        source: "project.owner",
      });
    }
    for (const team of arr(project.teams)) {
      if (!isObj(team)) continue;
      const leaderSessionId = nonEmptyString(team.leaderSessionId);
      if (!leaderSessionId) continue;
      const runningCard = arr(projection.workCards).find((card) => isObj(card)
        && card.source === "team_assignment" && card.teamId === team.id && card.state === "running");
      add({
        sessionId: leaderSessionId,
        projectName,
        workName: (runningCard && (runningCard.title || runningCard.goal))
          || nonEmptyString(team.charter) || nonEmptyString(team.name) || "团队工作",
        role: "常驻Leader",
        workspaceId: project.workspaceId || null,
        source: "project.team",
      });
    }
  }
  return targets;
}

function emptyApplyReport(available, reason = null) {
  return {
    ok: false,
    available,
    ...(reason ? { reason } : {}),
    applied: [],
    unchanged: [],
    preserved: [],
    skipped: [],
    failed: [],
    counts: { targets: 0, applied: 0, unchanged: 0, preserved: 0, skipped: 0, failed: 0 },
  };
}

/**
 * 给真实 live 会话设置语义标题（显式写入，只调用宿主 `sessionTitle.rename`）。
 *
 * @param ctx Cordis 上下文（server 的 webCtx 或插件根 ctx）
 * @param targets [{ sessionId, projectName, workName, role, ...metadata }]
 * @param options.preserveUserTitle 默认 true：宿主投影里已是人工自定义标题（source.kind=user
 *   且不是本 helper 的语义格式）时保留；本 helper 管理过的语义标题可幂等更新/去重。
 * @param options.overwriteUserTitle 显式 true 时允许覆盖人工标题（谨慎）。
 * @param options.maxBytes 生成标题的字节上限（默认 120）。
 * @returns 逐条回执；绝不因单条失败而抛错。写入成功以宿主返回的 snapshot 为据，不伪造成功。
 */
export function applyNativeSessionTitles(ctx, targets, options = {}) {
  const opts = isObj(options) ? options : {};
  const maxBytes = Number.isInteger(opts.maxBytes) ? opts.maxBytes : DEFAULT_NATIVE_TITLE_MAX_BYTES;
  const preserveUserTitle = opts.preserveUserTitle !== false && opts.overwriteUserTitle !== true;
  const titleService = getService(ctx, "sessionTitle");
  const sessions = getService(ctx, "sessions");
  if (!titleService || typeof titleService.rename !== "function" || !sessions || typeof sessions.get !== "function") {
    const report = emptyApplyReport(false, !titleService || typeof titleService.rename !== "function"
      ? "session_title_service_unavailable"
      : "sessions_service_unavailable");
    report.counts.targets = arr(targets).length;
    return report;
  }
  const report = emptyApplyReport(true);
  report.counts.targets = arr(targets).length;
  const prepared = [];
  const bySession = new Map();
  for (const target of arr(targets)) {
    if (!isObj(target)) {
      report.skipped.push({ sessionId: null, status: "skipped", reason: "invalid_target" });
      continue;
    }
    const sessionId = nonEmptyString(target.sessionId);
    const requestedTitle = sessionId ? buildNativeSessionTitle({
      projectName: target.projectName,
      workName: target.workName,
      role: target.role,
      maxBytes,
    }) : null;
    if (!sessionId || !requestedTitle) {
      report.skipped.push({
        sessionId: sessionId || null,
        status: "skipped",
        reason: sessionId ? "invalid_title_target" : "missing_session_id",
      });
      continue;
    }
    if (!bySession.has(sessionId)) bySession.set(sessionId, []);
    bySession.get(sessionId).push({ target, requestedTitle });
  }
  for (const [sessionId, entries] of bySession) {
    if (entries.length > 1) {
      report.skipped.push({ sessionId, status: "skipped", reason: "duplicate_session_target" });
      continue;
    }
    prepared.push({ ...entries[0], sessionId });
  }
  for (const entry of prepared) {
    const { target, sessionId, requestedTitle } = entry;
    let session;
    try {
      session = sessions.get(sessionId);
    } catch (error) {
      report.failed.push({ sessionId, status: "failed", reason: `session_lookup_failed:${shortError(error)}` });
      continue;
    }
    if (!session || typeof session !== "object" || session.id !== sessionId) {
      report.skipped.push({ sessionId, status: "skipped", reason: "session_not_live" });
      continue;
    }
    let existing = null;
    const canRead = typeof titleService.get === "function";
    if (canRead) {
      try {
        existing = titleService.get(session) || null;
      } catch {
        existing = null;
      }
      if (existing === null) {
        // get 返回 null 可能只是尚未有标题；再查一次以区分读取异常（服务存在但 get throw）。
        try {
          titleService.get(session);
        } catch {
          report.failed.push({ sessionId, status: "failed", reason: "existing_title_unreadable" });
          continue;
        }
      }
    } else if (preserveUserTitle) {
      report.skipped.push({ sessionId, status: "skipped", reason: "existing_title_unreadable" });
      continue;
    }
    const existingTitle = existing && typeof existing.title === "string" ? existing.title.trim() : "";
    if (existingTitle === requestedTitle) {
      report.unchanged.push({
        sessionId,
        status: "unchanged",
        title: existingTitle,
        eventSeq: existing.eventSeq,
        taskId: target.taskId || null,
      });
      continue;
    }
    if (preserveUserTitle && existing && existing.source && existing.source.kind === "user"
      && existingTitle && !isManagedSemanticTitle(existingTitle)) {
      report.preserved.push({
        sessionId,
        status: "preserved",
        reason: "human_title_preserved",
        title: existingTitle,
        eventSeq: existing.eventSeq,
        taskId: target.taskId || null,
      });
      continue;
    }
    let snapshot;
    try {
      snapshot = titleService.rename(session, requestedTitle);
    } catch (error) {
      report.failed.push({
        sessionId,
        status: "failed",
        reason: `rename_rejected:${shortError(error)}`,
        requestedTitle,
        taskId: target.taskId || null,
      });
      continue;
    }
    if (!snapshot || typeof snapshot.title !== "string" || !snapshot.title.trim()) {
      report.failed.push({
        sessionId,
        status: "failed",
        reason: "invalid_rename_receipt",
        requestedTitle,
        taskId: target.taskId || null,
      });
      continue;
    }
    let readBack = null;
    if (typeof titleService.get === "function") {
      try {
        readBack = titleService.get(session) || null;
      } catch {
        readBack = null;
      }
    }
    const accepted = {
      sessionId,
      status: "renamed",
      title: snapshot.title,
      requestedTitle,
      eventSeq: snapshot.eventSeq,
      updatedAt: snapshot.updatedAt,
      source: snapshot.source && snapshot.source.kind ? snapshot.source.kind : null,
      verified: Boolean(readBack && readBack.title === snapshot.title
        && (snapshot.eventSeq === undefined || readBack.eventSeq === snapshot.eventSeq)),
      taskId: target.taskId || null,
    };
    report.applied.push(accepted);
  }
  report.counts.applied = report.applied.length;
  report.counts.unchanged = report.unchanged.length;
  report.counts.preserved = report.preserved.length;
  report.counts.skipped = report.skipped.length;
  report.counts.failed = report.failed.length;
  report.ok = report.failed.length === 0;
  return report;
}

/** 读取事实后的状态归类（只按宿主真实布尔值派生，不猜“等待/受阻/完成”等工作流结论）。 */
export function nativeSessionAvailability(fact) {
  if (!isObj(fact)) return "unknown";
  if (fact.running === true) return "running";
  if (fact.running === false && fact.agentAvailable === true) return "idle";
  if (fact.live === false || fact.agentAvailable === false) return "persisted";
  return "unknown";
}
