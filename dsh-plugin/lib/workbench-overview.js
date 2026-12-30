/**
 * 项目总览（/api/workbench）与座位角标（/api/workbench/seat）的快速只读投影。
 *
 * 首屏只取项目负责人名册、项目种子、业务指标与工作区注册表，不构建
 * stateCore、不扫描全量 campaign、不生成 workCards；完整项目详情仍按需
 * 走 /api/workbench/project。
 */
import { buildWorkProjection, excludeHiddenProjects } from "./work-projection.js";

/** 总览项目卡：只保留项目级事实；summary:true 表示工作/团队/证据需点开另取。 */
function summarizeAuditProject(project, stage) {
  if (!project || typeof project !== "object" || Array.isArray(project)) return null;
  const id = typeof project.id === "string" ? project.id : "";
  if (!id) return null;
  const owner = project.owner && typeof project.owner === "object" ? {
    kind: project.owner.kind || "session",
    id: project.owner.id || null,
    name: project.owner.name || "未绑定负责人",
    state: project.owner.state || "unknown",
  } : null;
  const northStars = Array.isArray(project.northStars)
    ? project.northStars.slice(0, 5)
    : (project.northStar ? [project.northStar] : []);
  return {
    id,
    workspaceId: project.workspaceId ?? null,
    workspacePath: project.workspacePath ?? null,
    name: project.name ?? null,
    goal: project.goal ?? null,
    stage: stage ?? project.stage ?? null,
    owner,
    northStars,
    northStar: northStars[0] ?? null, // 只读派生首项，兼容旧读端
    outcomeMetrics: (Array.isArray(project.outcomeMetrics) ? project.outcomeMetrics : []).slice(0, 3),
    funnel: project.funnel ?? null,
    summary: true,
  };
}

function readCampaignSummaries(server) {
  try {
    const list = server.engine?.store?.listCampaigns?.();
    return Array.isArray(list) ? list : null;
  } catch {
    return null;
  }
}

function workspaceKeysOf(item) {
  const keys = [];
  for (const value of [item?.workspaceId, item?.workspace, item?.workspacePath]) {
    const text = typeof value === "string" ? value.trim() : "";
    if (text && !keys.includes(text)) keys.push(text);
  }
  return keys;
}

/** 只按 campaign 摘要索引汇总各工作区状态，不读取完整 campaign。 */
function ensureStageFlags(flagsByKey, keys) {
  if (!keys.length) return null;
  let flags = null;
  for (const key of keys) {
    if (flagsByKey.has(key)) { flags = flagsByKey.get(key); break; }
  }
  if (!flags) flags = { seen: false, human: false, blocked: false, delivered: false, active: false };
  for (const key of keys) flagsByKey.set(key, flags);
  return flags;
}

function collectWorkspaceStageFlags(summaries) {
  const flagsByKey = new Map();
  for (const item of summaries) {
    if (!item || typeof item !== "object" || item.archived === true) continue;
    const status = String(item.status || "").trim().toLowerCase();
    if (status === "archived") continue;
    const flags = ensureStageFlags(flagsByKey, workspaceKeysOf(item));
    if (!flags) continue;
    flags.seen = true;
    if (status === "awaiting-human" || (Number(item.pendingApprovals) || 0) > 0) flags.human = true;
    if (status === "blocked" || item.blocked) flags.blocked = true;
    if (status === "delivered") flags.delivered = true;
    if (status === "running" || status === "listening" || status === "planned" || status === "planning" || status === "paused") flags.active = true;
  }
  return flagsByKey;
}

function stageForProject(project, flagsByKey) {
  if (!flagsByKey) return null;
  const keys = workspaceKeysOf(project);
  let flags = null;
  for (const key of keys) {
    const found = flagsByKey.get(key);
    if (found) { flags = found; break; }
  }
  if (!flags || !flags.seen) return null;
  if (flags.human) return "待真人决定";
  if (flags.blocked) return "有受阻工作";
  if (flags.delivered) return "待独立复核";
  if (flags.active) return "进行中";
  return "空闲";
}

function projectStageMap(summaries) {
  const flagsByKey = collectWorkspaceStageFlags(summaries);
  return {
    flagsByKey,
    stageFor(project) { return stageForProject(project, flagsByKey); },
  };
}

/**
 * 座位口径：未归档活动 campaign 池；running 仅 status=running|listening；
 * attention 只累计非终态（completed/cancelled）的待审批+待回答。摘要存储
 * 不可用时返回 null，由调用方退回旧 engine.list 路径。
 */
async function campaignSummaryFacts(server, summaries) {
  let campaigns = 0;
  let running = 0;
  const attentionItems = [];
  for (const item of summaries) {
    if (!item || typeof item !== "object") continue;
    if (item.archived === true) continue;
    const status = String(item.status || "").trim().toLowerCase();
    if (status === "archived") continue;
    campaigns += 1;
    if (status === "running" || status === "listening") running += 1;
    if (status === "completed" || status === "cancelled") continue;
    attentionItems.push(item);
  }
  let detailed = attentionItems;
  try { detailed = await server.withAttentionCounts(attentionItems); } catch { detailed = attentionItems; }
  const stage = projectStageMap(summaries);
  let attention = 0;
  for (const item of detailed) {
    const count = (Number(item.pendingApprovals) || 0) + (Number(item.openQuestions) || 0);
    attention += count;
    if (count > 0) {
      for (const key of workspaceKeysOf(item)) {
        const flags = stage.flagsByKey.get(key);
        if (flags) flags.human = true;
      }
    }
  }
  return { seat: { attention, running, campaigns }, stage };
}

export async function buildCampaignSummarySeat(server) {
  const summaries = readCampaignSummaries(server);
  if (!Array.isArray(summaries)) return null;
  return (await campaignSummaryFacts(server, summaries)).seat;
}

/** /api/workbench：项目级总览载荷。 */
export async function buildWorkbenchLeanPayload(server) {
  const now = server.nowMs();
  const generatedAt = new Date(now).toISOString();
  let projectOwners = null;
  try { projectOwners = server.projectOwnersView(); } catch { projectOwners = null; }
  let metrics = [];
  let projectSeeds = [];
  try {
    const rawMetrics = server.engine && typeof server.engine.workMetrics === "function"
      ? server.engine.workMetrics()
      : server.engine?.workMetrics;
    if (Array.isArray(rawMetrics)) metrics = rawMetrics;
    else if (rawMetrics && typeof rawMetrics === "object") {
      if (Array.isArray(rawMetrics.metrics)) metrics = rawMetrics.metrics;
      if (Array.isArray(rawMetrics.projects)) projectSeeds = rawMetrics.projects;
    }
  } catch {
    metrics = [];
    projectSeeds = [];
  }
  let workspaces = [];
  try { workspaces = await server.listWorkspaces(); } catch { workspaces = []; }
  const uiHiddenNow = server.reloadUiHidden();
  const summaries = readCampaignSummaries(server);
  let facts = null;
  if (Array.isArray(summaries)) {
    try { facts = await campaignSummaryFacts(server, summaries); } catch { facts = null; }
  }
  let projection = null;
  try {
    projection = buildWorkProjection({
      campaigns: [],
      teams: [],
      teamReports: [],
      legacyTasks: [],
      metrics,
      projects: projectSeeds,
      projectOwners,
      workspaces,
      now: generatedAt,
    });
    projection = excludeHiddenProjects(projection, uiHiddenNow.hiddenProjects || {}, workspaces);
  } catch (error) {
    server.logger(`workbench overview failed: ${String(error?.message || error).slice(0, 200)}`);
    projection = null;
  }
  const projects = (Array.isArray(projection?.projects) ? projection.projects : [])
    .map((project) => summarizeAuditProject(project, facts ? facts.stage.stageFor(project) : null))
    .filter(Boolean);
  const seat = facts ? facts.seat : null;
  return {
    ok: true,
    version: server.config.version || null,
    route: server.path,
    generatedAt,
    workbench: projection ? {
      version: projection.version ?? 1,
      generatedAt,
      projects,
      counts: { projects: projects.length },
      sources: projection.sources ?? null,
    } : null,
    hiddenProjects: { ...(uiHiddenNow.hiddenProjects || {}) },
    uiHiddenCorrupt: uiHiddenNow.corrupt === true,
    projectOwners,
    values: server.valuesView(),
    standingRules: server.standingRulesView(),
    runtime: server.readRuntimeInfo(),
    seat,
    includeArchived: false,
  };
}

/** /api/workbench/seat：极小角标载荷；正常生产实例走摘要快路径。 */
export async function buildWorkbenchSeatPayload(server) {
  const fast = await buildCampaignSummarySeat(server);
  if (fast) {
    return {
      ok: true,
      version: server.config.version || null,
      route: server.path,
      generatedAt: new Date().toISOString(),
      seat: fast,
    };
  }
  // 旧引擎/测试桩没有摘要存储时的兼容路径。
  let listed = [];
  try {
    const list = await server.engine.list({ includeArchived: false });
    listed = Array.isArray(list) ? list : [];
  } catch {
    try {
      const list = await server.engine.list();
      listed = Array.isArray(list) ? list : [];
    } catch {
      listed = [];
    }
  }
  const active = listed.filter((item) => item && item.archived !== true && item.status !== "archived");
  const detailed = await server.withAttentionCounts(active);
  let attention = 0;
  let running = 0;
  for (const item of detailed) {
    const status = String(item.status || "").trim().toLowerCase();
    if (status === "running" || status === "listening") running += 1;
    if (status === "completed" || status === "cancelled") continue;
    attention += (Number(item.pendingApprovals) || 0) + (Number(item.openQuestions) || 0);
  }
  return {
    ok: true,
    version: server.config.version || null,
    route: server.path,
    generatedAt: new Date().toISOString(),
    seat: { attention, running, campaigns: active.length },
  };
}
