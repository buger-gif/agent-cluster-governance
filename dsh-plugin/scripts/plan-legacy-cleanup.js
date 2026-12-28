#!/usr/bin/env node
/**
 * 工作台旧数据记录级清理：只读规划、副本演练、可回滚隔离。
 *
 * 目标不是永久擦除：把活动索引中的旧负责人/退役团队记录移入隔离区（保留原文），
 * 对终态且无 active 引用的旧 campaign，从 state.json 的 campaigns 索引条目中移除
 * （campaign 快照、附件、ledger 与证据一律保留），从 duty.json 的 items 移除归属
 * 旧项目的 live duty（其余 duty 一律保留），把已迁移的旧根目录载体移入隔离区；
 * 同一次 apply 把全部 candidate campaign id 精确写入实例级 campaign tombstone，
 * 让 runtime 在启动/重建时按墓碑过滤，防止旧索引复活。默认只读；
 * apply 前先完整备份并逐文件校验 SHA-256；rollback 按 manifest
 * 恢复全部文件（新建的墓碑文件删除、既有墓碑文件恢复原文）。生产 stateDir 只有在
 * --confirm-production（canonical stateDir）与 --confirm-plan（当前 planDigest）同时匹配、
 * 且根与各实例目录下的 writer.lock 均不存在时才允许写入。扫描不会读取 writer.lock 的内容。
 * 墓碑文件只记录精确 campaign id 与来源元数据；何时让 runtime 读取由部署顺序保证
 * （必须先部署带墓碑过滤的 runtime，再在停写窗口 apply；限制见 runbook）。
 */
import { createHash, randomBytes } from "node:crypto";
import {
  chmodSync, copyFileSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync,
  readlinkSync, realpathSync, renameSync, statSync, unlinkSync, writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import {
  CAMPAIGN_TOMBSTONES_FILE, buildCampaignTombstones, parseCampaignTombstones,
  serializeCampaignTombstones, validateCampaignTombstones,
} from "../lib/campaign-tombstones.js";

export const CLEANUP_VERSION = 2;
export const PRODUCTION_STATE_DIR = join(homedir(), ".dsh", "storages", "agent-cluster");
const TERMINAL = new Set(["completed", "cancelled"]);
const LIVE_DUTY = new Set(["open", "sent", "running"]);
const BACKUP_KIND = "legacy-cleanup-backup";
const RECORD_FILES = ["owners.json", "teams.json", "campaigns.json", "duty.json", "manifest.json"];

function sha256(buffer) { return createHash("sha256").update(buffer).digest("hex"); }
function isObj(value) { return Boolean(value) && typeof value === "object" && !Array.isArray(value); }
function compareNames(a, b) { return a < b ? -1 : a > b ? 1 : 0; }

function readJson(file, errors) {
  if (!existsSync(file)) return null;
  try { return JSON.parse(readFileSync(file, "utf8")); }
  catch (error) {
    errors.push({ file, message: String(error?.message || error) });
    return null;
  }
}

function canonical(path) {
  try { return realpathSync(path); } catch { return resolve(path); }
}

/** 解析尚不存在的目标，尽量把已存在的父目录真实化，避免 symlink 绕过目录包含检查。 */
function canonicalPotential(path) {
  let abs = resolve(path);
  const tail = [];
  for (;;) {
    try {
      const real = realpathSync(abs);
      return tail.length ? join(real, ...tail.reverse()) : real;
    } catch {
      const parent = dirname(abs);
      if (parent === abs) return resolve(path);
      tail.push(relative(parent, abs));
      abs = parent;
    }
  }
}

function within(root, candidate) {
  const rel = relative(root, candidate);
  return rel === "" || (!rel.startsWith("..") && !rel.startsWith(sep) && !isAbsolute(rel));
}

function countBy(rows) {
  const counts = { keep: 0, candidate: 0, unknown: 0 };
  for (const row of rows) counts[row.disposition] += 1;
  return counts;
}

/**
 * campaign 身份只认顶层 workspaceId；campaign.workspace 的历史路径字符串只做信息字段，
 * 不参与 active 判定（也不能替代 workspaceId）。
 */
function campaignIdentity(campaign) {
  const rawId = campaign?.workspaceId;
  const workspaceId = typeof rawId === "string" && rawId.length > 0 ? rawId : null;
  const workspace = typeof campaign?.workspace === "string" && campaign.workspace.length > 0
    ? campaign.workspace
    : null;
  return { workspace, workspaceId };
}

function serializeLike(raw, value) {
  const trailingNewline = raw.endsWith("\n");
  let indent = 2;
  const match = raw.match(/\n([ \t]+)"/);
  if (match) indent = match[1].includes("\t") ? "\t" : match[1].length;
  else if (!raw.includes("\n")) indent = 0;
  const text = indent === 0 ? JSON.stringify(value) : JSON.stringify(value, null, indent);
  return trailingNewline ? `${text}\n` : text;
}

function privateJsonText(value) { return `${JSON.stringify(value, null, 2)}\n`; }

function ensurePrivateDir(path) {
  mkdirSync(path, { recursive: true, mode: 0o700 });
  chmodSync(path, 0o700);
}

function writePrivateJson(path, value) {
  writeFileSync(path, privateJsonText(value), { mode: 0o600 });
  chmodSync(path, 0o600);
}

function writeFileAtomic(path, buffer, mode) {
  const tmp = join(dirname(path), `.legacy-cleanup-${process.pid}-${randomBytes(6).toString("hex")}.tmp`);
  try {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(tmp, buffer, { mode: 0o600 });
    chmodSync(tmp, mode);
    renameSync(tmp, path);
  } catch (error) {
    try { unlinkSync(tmp); } catch { /* ignore */ }
    throw error;
  }
}

function assertSafeRelPath(relPath, label = "path") {
  if (typeof relPath !== "string" || relPath.length === 0 || relPath.startsWith("/") || relPath.includes("\0")) {
    throw new Error(`refuse_unsafe_${label}:${String(relPath)}`);
  }
  if (relPath.split("/").some((part) => part === "" || part === ".." || part === ".")) {
    throw new Error(`refuse_unsafe_${label}:${relPath}`);
  }
  return relPath;
}

function assertNoSymlinkElements(root, relPath) {
  let current = root;
  for (const part of relPath.split("/")) {
    current = join(current, part);
    let stat;
    try { stat = lstatSync(current); } catch { return; }
    if (stat.isSymbolicLink()) throw new Error(`refuse_symlink_source:${relPath}`);
  }
}

function writerLockPaths(target) {
  const locks = [];
  const rootLock = join(target, "writer.lock");
  if (existsSync(rootLock)) locks.push("writer.lock");
  const instancesDir = join(target, "instances");
  if (existsSync(instancesDir)) {
    let names = [];
    try { names = readdirSync(instancesDir).sort(compareNames); } catch { names = []; }
    for (const name of names) {
      const lock = join(instancesDir, name, "writer.lock");
      if (existsSync(lock)) locks.push(`instances/${name}/writer.lock`);
    }
  }
  return locks;
}

/**
 * 写入前的目标与生产 guard。读取 writer.lock 只检查存在性，不读取内容。
 * 非生产副本（静态快照）不要求确认，也不因副本内带 writer.lock 拒绝。
 */
function assertWritableTarget(target, { confirmProduction, confirmPlan, planDigest, mode }) {
  const production = canonical(PRODUCTION_STATE_DIR);
  const productionTarget = production === target || within(production, target);
  if (!productionTarget) return { production: false };
  const confirmedTarget = confirmProduction ? canonicalPotential(confirmProduction) : null;
  const confirmedPlan = typeof confirmPlan === "string" && confirmPlan.length > 0;
  if (confirmedTarget !== target || !confirmedPlan || confirmPlan !== planDigest) {
    throw new Error(`refuse_production_write: ${mode} 生产目录 ${target} 需要同时提供 --confirm-production=${target} 与 --confirm-plan=<当前 planDigest>`);
  }
  const locks = writerLockPaths(target);
  if (locks.length > 0) {
    throw new Error(`refuse_writer_lock_present: ${locks.join(", ")}；生产 ${mode} 需要停机窗口且无 writer.lock（只检查文件存在，不读取 token）`);
  }
  return { production: true };
}

function resolveExistingTarget(stateDir) {
  if (!stateDir) throw new Error("missing_arg:stateDir");
  const target = canonical(stateDir);
  if (!existsSync(target) || !statSync(target).isDirectory()) throw new Error("refuse_unresolved_target");
  return target;
}

function resolveOutsideDirs(target, backupDir, quarantineDir) {
  if (!backupDir) throw new Error("missing_arg:backupDir");
  if (!quarantineDir) throw new Error("missing_arg:quarantineDir");
  const backupRoot = canonicalPotential(backupDir);
  const quarantineRoot = canonicalPotential(quarantineDir);
  if (within(target, backupRoot) || within(target, quarantineRoot) || within(backupRoot, target) || within(quarantineRoot, target)) {
    throw new Error("refuse_backup_or_quarantine_inside_state_dir");
  }
  if (backupRoot === quarantineRoot || within(backupRoot, quarantineRoot) || within(quarantineRoot, backupRoot)) {
    throw new Error("refuse_backup_quarantine_overlap");
  }
  return { backupRoot, quarantineRoot };
}

export function hashTree(stateDir) {
  const root = resolve(stateDir);
  const files = {};
  const walk = (directory, rel) => {
    let entries = [];
    try { entries = readdirSync(directory, { withFileTypes: true }).sort((a, b) => compareNames(a.name, b.name)); } catch { return; }
    for (const entry of entries) {
      const abs = join(directory, entry.name);
      const relPath = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isSymbolicLink()) {
        files[relPath] = sha256(Buffer.from(`symlink:${readlinkSync(abs)}`));
      } else if (entry.isDirectory()) {
        walk(abs, relPath);
      } else if (entry.isFile()) {
        files[relPath] = sha256(readFileSync(abs));
      }
    }
  };
  if (existsSync(root)) walk(root, "");
  const sorted = Object.fromEntries(Object.keys(files).sort(compareNames).map((key) => [key, files[key]]));
  return {
    fileCount: Object.keys(sorted).length,
    files: sorted,
    treeDigest: sha256(Buffer.from(JSON.stringify(sorted))),
  };
}

/**
 * 只读扫描：分类 + 动作计划。不创建/修改任何文件。
 */
export function scanLegacyState(stateDir, { instanceId = "default" } = {}) {
  const root = resolve(stateDir);
  const instanceDir = join(root, "instances", instanceId);
  const errors = [];
  const ownersDoc = readJson(join(instanceDir, "project-owners.json"), errors);
  const teamsDoc = readJson(join(instanceDir, "teams.json"), errors);
  const stateDoc = readJson(join(instanceDir, "state.json"), errors);
  const dutyDoc = readJson(join(instanceDir, "duty.json"), errors);
  const marker = readJson(join(root, "migrations", "legacy-v1.done.json"), errors);
  const rootStatePresent = existsSync(join(root, "state.json"));
  const rootState = readJson(join(root, "state.json"), errors);
  const owners = isObj(ownersDoc?.workspaces) ? ownersDoc.workspaces : null;

  if (ownersDoc !== null && !isObj(ownersDoc?.workspaces)) errors.push({ file: join(instanceDir, "project-owners.json"), message: "workspaces_not_object" });
  if (teamsDoc !== null && !Array.isArray(teamsDoc?.teams)) errors.push({ file: join(instanceDir, "teams.json"), message: "teams_not_array" });
  if (stateDoc !== null && !isObj(stateDoc?.campaigns)) errors.push({ file: join(instanceDir, "state.json"), message: "campaigns_not_object" });
  if (dutyDoc !== null && !Array.isArray(dutyDoc?.items)) errors.push({ file: join(instanceDir, "duty.json"), message: "items_not_array" });

  const ownerRows = Object.entries(owners || {});
  const ownersWithPrimary = ownerRows.filter(([, value]) => isObj(value) && Boolean(value.primary));
  const ownersWithoutPrimary = ownerRows.filter(([, value]) => isObj(value) && (value.primary === null || value.primary === undefined));
  const activeOwnerPaths = new Set(ownersWithPrimary.map(([path]) => path));
  const legacyOwnerPaths = new Set(ownersWithoutPrimary.map(([path]) => path));
  const activeOwnerCampaignIds = new Set(ownersWithPrimary
    .map(([, value]) => value.activeCampaignId)
    .filter((id) => typeof id === "string" && id.length > 0));

  const ownerDispositions = ownerRows.map(([path, value]) => {
    const revoked = Array.isArray(value?.revokedSessions) ? value.revokedSessions.length : 0;
    if (!isObj(value)) {
      return { workspace: path, disposition: "unknown", reason: "unrecognized_owner_record", revokedSessions: revoked };
    }
    if (value.primary) {
      return {
        workspace: path, disposition: "keep", reason: "active_project_owner", revokedSessions: revoked,
        activeCampaignId: value.activeCampaignId || null,
      };
    }
    if (value.primary === null || value.primary === undefined) {
      return { workspace: path, disposition: "candidate", reason: "legacy_project_without_primary_owner", revokedSessions: revoked };
    }
    return { workspace: path, disposition: "unknown", reason: "owner_primary_unrecognized", revokedSessions: revoked };
  });

  const teamRows = Array.isArray(teamsDoc?.teams) ? teamsDoc.teams : [];
  const isRunningAssignment = (assignment) => assignment?.state === "running" || assignment?.status === "running";
  const runningAssignmentsOf = (team) => (Array.isArray(team?.assignments) ? team.assignments.filter(isRunningAssignment).length : 0);
  const activeTeams = teamRows.filter((team) => isObj(team) && team.status === "active");
  const activeTeamPaths = new Set(activeTeams
    .filter((team) => typeof team.workspacePath === "string" && team.workspacePath)
    .map((team) => team.workspacePath));
  const activeTeamIds = new Set(activeTeams
    .filter((team) => typeof team.workspaceId === "string" && team.workspaceId)
    .map((team) => team.workspaceId));

  const teamDispositions = teamRows.map((team) => {
    if (!isObj(team)) return { id: null, disposition: "unknown", reason: "unrecognized_team_record" };
    const running = runningAssignmentsOf(team);
    const base = {
      id: team.id || null, name: team.name || null, status: team.status || null,
      workspaceId: team.workspaceId || null, workspacePath: team.workspacePath || null,
      assignments: Array.isArray(team.assignments) ? team.assignments.length : 0,
      runningAssignments: running,
    };
    if (team.status === "active") return { ...base, disposition: "keep", reason: "active_team" };
    if (team.status === "retired") {
      if (!team.id) return { ...base, disposition: "unknown", reason: "retired_team_missing_id" };
      if (running > 0) return { ...base, disposition: "unknown", reason: "retired_but_running_assignment" };
      return { ...base, disposition: "candidate", reason: "retired_team_card_evidence_preserved" };
    }
    return { ...base, disposition: "unknown", reason: "unrecognized_team_status" };
  });

  const dutyRows = Array.isArray(dutyDoc?.items) ? dutyDoc.items : [];
  const liveDutyRows = dutyRows.filter((item) => isObj(item) && LIVE_DUTY.has(item.state));
  const liveCampaignIds = new Set(liveDutyRows.map((item) => item.campaignId).filter((id) => typeof id === "string" && id));
  const liveDutyStates = {};
  for (const item of liveDutyRows) liveDutyStates[item.state] = (liveDutyStates[item.state] || 0) + 1;

  const campaignRows = isObj(stateDoc?.campaigns) ? Object.entries(stateDoc.campaigns) : [];
  const campaignDispositions = [];
  const candidateCampaignIds = [];
  for (const [id, campaign] of campaignRows) {
    if (!isObj(campaign)) {
      campaignDispositions.push({
        id, status: null, workspace: null, workspaceId: null,
        referencedByLiveDuty: false, referencedByActiveOwner: false,
        pathActive: false, idActive: false, identityConflict: false,
        disposition: "unknown", reason: "non_object_campaign_record",
      });
      continue;
    }
    const { workspace, workspaceId } = campaignIdentity(campaign);
    const terminal = TERMINAL.has(campaign.status);
    const referencedByLiveDuty = liveCampaignIds.has(id);
    const referencedByActiveOwner = activeOwnerCampaignIds.has(id);
    const pathActive = Boolean(workspace
      && (activeOwnerPaths.has(workspace) || activeTeamPaths.has(workspace)));
    const idActive = Boolean(workspaceId
      && (activeTeamIds.has(workspaceId) || activeTeamPaths.has(workspaceId) || activeOwnerPaths.has(workspaceId)));
    const identityConflict = Boolean(workspace && workspaceId && pathActive !== idActive);
    const base = {
      id, status: campaign.status || null, workspace, workspaceId,
      referencedByLiveDuty, referencedByActiveOwner, pathActive, idActive, identityConflict,
    };
    if (legacyOwnerPaths.has(workspace)) {
      candidateCampaignIds.push(id);
      campaignDispositions.push({ ...base, disposition: "candidate", reason: "legacy_project_whole_group" });
      continue;
    }
    if (!terminal) {
      campaignDispositions.push({ ...base, disposition: "keep", reason: "non_terminal_campaign" });
      continue;
    }
    if (identityConflict && !referencedByLiveDuty && !referencedByActiveOwner) {
      campaignDispositions.push({ ...base, disposition: "unknown", reason: "terminal_active_identity_conflict" });
      continue;
    }
    if ((pathActive || idActive) && !identityConflict) {
      campaignDispositions.push({ ...base, disposition: "keep", reason: "active_project_exact_identity" });
      continue;
    }
    if (referencedByLiveDuty || referencedByActiveOwner) {
      campaignDispositions.push({ ...base, disposition: "keep", reason: "terminal_referenced_by_active_work" });
      continue;
    }
    if (!workspace && !workspaceId) {
      campaignDispositions.push({ ...base, disposition: "unknown", reason: "terminal_without_workspace_identity" });
      continue;
    }
    if (workspaceId) {
      campaignDispositions.push({ ...base, disposition: "unknown", reason: "terminal_workspace_id_unresolved" });
      continue;
    }
    if (workspace === "/tmp" || workspace.startsWith("/tmp/")) {
      candidateCampaignIds.push(id);
      campaignDispositions.push({ ...base, disposition: "candidate", reason: "tmp_terminal_unreferenced" });
      continue;
    }
    campaignDispositions.push({ ...base, disposition: "unknown", reason: "terminal_active_project_subpath_not_exact" });
  }

  const candidateCampaignIdSet = new Set(candidateCampaignIds);
  const dutyDispositions = dutyRows.map((item) => {
    if (!isObj(item)) return { id: null, disposition: "unknown", reason: "unrecognized_duty_record" };
    const base = {
      id: item.id || null, kind: item.kind || null, state: item.state || null,
      campaignId: item.campaignId || null, workspaceId: item.workspaceId || null,
    };
    if (!LIVE_DUTY.has(item.state)) {
      return { ...base, disposition: "keep", reason: "non_live_historical_never_isolated" };
    }
    if (legacyOwnerPaths.has(item.workspaceId) || candidateCampaignIdSet.has(item.campaignId)) {
      return { ...base, disposition: "candidate", reason: "live_duty_of_legacy_project" };
    }
    return { ...base, disposition: "keep", reason: "live_duty_of_preserved_work" };
  });

  const migrated = Boolean(marker && marker.ok === true && marker.instanceId === instanceId);
  const legacyCampaignFiles = existsSync(join(root, "campaigns"))
    ? readdirSync(join(root, "campaigns")).filter((name) => name.endsWith(".json")).sort(compareNames)
    : [];
  const instanceCampaignIds = new Set(campaignRows.map(([id]) => id));
  const legacyCampaignIds = legacyCampaignFiles.map((name) => name.slice(0, -".json".length));
  const rootStateIds = rootStatePresent && isObj(rootState?.campaigns) ? Object.keys(rootState.campaigns) : [];
  const rootStateReadable = !rootStatePresent || isObj(rootState);
  const legacyCovered = rootStateReadable
    && rootStateIds.every((id) => instanceCampaignIds.has(id))
    && legacyCampaignIds.every((id) => instanceCampaignIds.has(id));
  const legacyCarriers = [];
  if (rootStatePresent) {
    legacyCarriers.push({
      relPath: "state.json",
      disposition: migrated && legacyCovered ? "candidate" : "unknown",
      reason: migrated && legacyCovered ? "migrated_legacy_index_covered_by_instance" : "migration_marker_missing_or_uncovered",
      size: statSync(join(root, "state.json")).size,
    });
  }
  for (const name of legacyCampaignFiles) {
    legacyCarriers.push({
      relPath: `campaigns/${name}`,
      disposition: migrated && legacyCovered ? "candidate" : "unknown",
      reason: migrated && legacyCovered ? "migrated_legacy_campaign_covered_by_instance" : "migration_marker_missing_or_uncovered",
      size: statSync(join(root, "campaigns", name)).size,
    });
  }

  const ownerCounts = countBy(ownerDispositions);
  const teamCounts = countBy(teamDispositions);
  const campaignCounts = countBy(campaignDispositions);
  const dutyCounts = countBy(dutyDispositions);
  const legacyCarrierCounts = countBy(legacyCarriers);
  const revokedSessions = ownerRows.reduce((total, [, value]) => total + (Array.isArray(value?.revokedSessions) ? value.revokedSessions.length : 0), 0);
  const activeOwnerRevokedSessions = ownerRows
    .filter(([, value]) => isObj(value) && Boolean(value.primary))
    .reduce((total, [, value]) => total + (Array.isArray(value.revokedSessions) ? value.revokedSessions.length : 0), 0);
  const isolatedRevokedSessions = ownersWithoutPrimary
    .reduce((total, [, value]) => total + (Array.isArray(value.revokedSessions) ? value.revokedSessions.length : 0), 0);

  const plan = {
    ownerWorkspaces: [...new Set(ownerDispositions.filter((row) => row.disposition === "candidate").map((row) => row.workspace))].sort(compareNames),
    teamIds: [...new Set(teamDispositions.filter((row) => row.disposition === "candidate").map((row) => row.id).filter(Boolean))].sort(compareNames),
    campaignIds: [...new Set(campaignDispositions.filter((row) => row.disposition === "candidate").map((row) => row.id))].sort(compareNames),
    dutyIds: [...new Set(dutyDispositions.filter((row) => row.disposition === "candidate").map((row) => row.id).filter(Boolean))].sort(compareNames),
    legacyRootCarriers: legacyCarriers.filter((row) => row.disposition === "candidate").map((row) => row.relPath).sort(compareNames),
  };
  const planDigest = sha256(Buffer.from(JSON.stringify(plan)));
  const actionCounts = Object.fromEntries(Object.entries(plan).map(([key, value]) => [key, value.length]));
  actionCounts.total = Object.values(actionCounts).reduce((a, b) => a + b, 0);

  const liveKeep = dutyDispositions.filter((row) => row.state && LIVE_DUTY.has(row.state) && row.disposition === "keep").length;
  const liveIsolate = dutyDispositions.filter((row) => row.state && LIVE_DUTY.has(row.state) && row.disposition === "candidate").length;

  return {
    version: CLEANUP_VERSION,
    generatedAt: new Date().toISOString(),
    stateDir: root,
    instanceId,
    production: canonical(root) === canonical(PRODUCTION_STATE_DIR),
    classificationBasis: {
      projectOwner: "primary 非空 => keep；primary 为 null/缺省 => candidate（旧项目整体）；否则 unknown",
      team: "status=active => keep；retired 且无 state/status=running 的 assignment => candidate；retired 但有 running => unknown；其它 unknown",
      campaign: "精确 legacy owner 路径 => candidate（整组最优先）；非终态（legacy 组外，含无 workspace/workspaceId）=> keep；终态且 path 与 workspaceId 均存在但 active 判定不一致（path 精确命中 active 负责人路径/active 团队 workspacePath 或 workspaceId 精确命中 active team workspaceId/active 路径；一真一假）且无引用 => unknown（terminal_active_identity_conflict）；pathActive 或 idActive 且无冲突 => keep（active 项目历史）；被 live duty 或 active owner.activeCampaignId 引用的终态（legacy 例外）=> keep；/tmp 终态且无引用 => candidate；其余终态无身份/active 项目子路径/未解析 UUID => unknown",
      duty: "live(open/sent/running) 归属 legacy project（workspaceId 命中 legacy 路径或 campaignId 命中 candidate campaign）=> candidate；其它 live => keep；非 live（含 acked）永不隔离",
      legacyRootCarriers: "仅根 state.json 与根 campaigns/*.json；migrations/legacy-v1.done.json ok 且根 campaign ids 全部被实例覆盖 => candidate；否则 unknown",
      evidenceBoundary: "ledger/验收证据/campaign 附件/team reports/receipts/comm-journal/manuals/shared 永不删除、永不改写",
    },
    counts: {
      projectOwners: ownerCounts,
      teams: teamCounts,
      campaigns: campaignCounts,
      duty: dutyCounts,
      legacyRootCarriers: legacyCarrierCounts,
      liveDutyItems: liveDutyRows.length,
      liveDuty: { total: liveDutyRows.length, keep: liveKeep, isolate: liveIsolate, states: liveDutyStates },
      dutyItems: dutyRows.length,
      revokedSessions,
      activeOwnerRevokedSessions,
      isolatedRevokedSessions,
      activeTeamRunningAssignments: teamRows
        .filter((team) => isObj(team) && team.status === "active")
        .reduce((total, team) => total + runningAssignmentsOf(team), 0),
      retiredTeamRunningAssignments: teamRows
        .filter((team) => isObj(team) && team.status === "retired" && team.id)
        .reduce((total, team) => total + runningAssignmentsOf(team), 0),
      actions: actionCounts,
      rootLedgerPresent: existsSync(join(root, "ledger.jsonl")),
      instanceLedgerPresent: existsSync(join(instanceDir, "ledger.jsonl")),
    },
    migration: {
      markerPresent: Boolean(marker), ok: migrated,
      legacyCampaignIds: legacyCampaignIds.length, rootStateCampaignIds: rootStateIds.length,
      legacyCovered,
    },
    plan,
    planDigest,
    promotions: [],
    owners: ownerDispositions,
    teams: teamDispositions,
    campaigns: campaignDispositions,
    duty: dutyDispositions,
    legacyRootCarriers: legacyCarriers,
    preservedAlways: [
      "ledger.jsonl", "instances/*/ledger.jsonl",
      "instances/*/campaigns/*",
      "instances/*/team-reports.jsonl", "instances/*/team-assignment-receipts.jsonl",
      "instances/*/comm-journal.jsonl", "manuals/*", "shared/*", "migrations/*",
    ],
    errors,
  };
}

function readIndexJson(target, relPath) {
  const source = join(target, ...relPath.split("/"));
  if (!existsSync(source)) throw new Error(`refuse_source_missing:${relPath}`);
  assertNoSymlinkElements(target, relPath);
  const stat = statSync(source);
  if (!stat.isFile()) throw new Error(`refuse_source_not_file:${relPath}`);
  const raw = readFileSync(source);
  let parsed;
  try { parsed = JSON.parse(raw.toString("utf8")); }
  catch { throw new Error(`refuse_invalid_json:${relPath}`); }
  return { relPath, source, raw, parsed, mode: stat.mode & 0o777 };
}

function collectRemovals(target, instanceId, plan, failures) {
  const removed = { owners: {}, teams: [], campaigns: {}, duty: [] };
  const record = { modified: [], moved: [] };

  if (plan.ownerWorkspaces.length > 0) {
    const relPath = `instances/${instanceId}/project-owners.json`;
    const doc = readIndexJson(target, relPath);
    if (!isObj(doc.parsed?.workspaces)) throw new Error(`refuse_invalid_shape:${relPath}`);
    for (const workspace of plan.ownerWorkspaces) {
      if (!Object.prototype.hasOwnProperty.call(doc.parsed.workspaces, workspace)) {
        failures.push({ kind: "owner_missing", workspace });
        continue;
      }
      removed.owners[workspace] = doc.parsed.workspaces[workspace];
      delete doc.parsed.workspaces[workspace];
    }
    const after = Buffer.from(serializeLike(doc.raw.toString("utf8"), doc.parsed));
    record.modified.push({ ...doc, after, beforeSha256: sha256(doc.raw), afterSha256: sha256(after), removedKind: "owners" });
  }

  if (plan.teamIds.length > 0) {
    const relPath = `instances/${instanceId}/teams.json`;
    const doc = readIndexJson(target, relPath);
    if (!Array.isArray(doc.parsed?.teams)) throw new Error(`refuse_invalid_shape:${relPath}`);
    const ids = new Set(plan.teamIds);
    const kept = [];
    for (const team of doc.parsed.teams) {
      if (isObj(team) && ids.has(team.id)) { removed.teams.push(team); ids.delete(team.id); }
      else kept.push(team);
    }
    for (const id of ids) failures.push({ kind: "team_missing", id });
    doc.parsed.teams = kept;
    const after = Buffer.from(serializeLike(doc.raw.toString("utf8"), doc.parsed));
    record.modified.push({ ...doc, after, beforeSha256: sha256(doc.raw), afterSha256: sha256(after), removedKind: "teams" });
  }

  if (plan.campaignIds.length > 0) {
    const relPath = `instances/${instanceId}/state.json`;
    const doc = readIndexJson(target, relPath);
    if (!isObj(doc.parsed?.campaigns)) throw new Error(`refuse_invalid_shape:${relPath}`);
    for (const id of plan.campaignIds) {
      if (!Object.prototype.hasOwnProperty.call(doc.parsed.campaigns, id)) {
        failures.push({ kind: "campaign_missing", id });
        continue;
      }
      const original = doc.parsed.campaigns[id];
      if (!isObj(original)) {
        failures.push({ kind: "campaign_not_object", id });
        continue;
      }
      // 只从活动索引删除整条记录；campaign 快照、附件、ledger、报告/回执一律不改。
      removed.campaigns[id] = original;
      delete doc.parsed.campaigns[id];
    }
    const after = Buffer.from(serializeLike(doc.raw.toString("utf8"), doc.parsed));
    record.modified.push({ ...doc, after, beforeSha256: sha256(doc.raw), afterSha256: sha256(after), removedKind: "campaigns" });
  }

  if (plan.dutyIds.length > 0) {
    const relPath = `instances/${instanceId}/duty.json`;
    const doc = readIndexJson(target, relPath);
    if (!Array.isArray(doc.parsed?.items)) throw new Error(`refuse_invalid_shape:${relPath}`);
    const ids = new Set(plan.dutyIds);
    const kept = [];
    for (const item of doc.parsed.items) {
      if (isObj(item) && ids.has(item.id)) {
        if (!LIVE_DUTY.has(item.state)) {
          failures.push({ kind: "duty_not_live", id: item.id });
          kept.push(item);
          continue;
        }
        removed.duty.push(item);
        ids.delete(item.id);
      } else {
        kept.push(item);
      }
    }
    for (const id of ids) failures.push({ kind: "duty_missing", id });
    doc.parsed.items = kept;
    const after = Buffer.from(serializeLike(doc.raw.toString("utf8"), doc.parsed));
    record.modified.push({ ...doc, after, beforeSha256: sha256(doc.raw), afterSha256: sha256(after), removedKind: "duty" });
  }

  for (const relPath of plan.legacyRootCarriers) {
    assertSafeRelPath(relPath, "carrier_path");
    const source = join(target, ...relPath.split("/"));
    if (!existsSync(source)) throw new Error(`refuse_source_missing:${relPath}`);
    assertNoSymlinkElements(target, relPath);
    const stat = statSync(source);
    if (!stat.isFile()) throw new Error(`refuse_source_not_file:${relPath}`);
    const raw = readFileSync(source);
    record.moved.push({ relPath, source, raw, beforeSha256: sha256(raw), size: raw.length, mode: stat.mode & 0o777 });
  }

  if (failures.length > 0) throw new Error(`refuse_plan_stale:${JSON.stringify(failures)}`);
  return { removed, ...record };
}

function tombstonePaths(target, instanceId) {
  const relPath = assertSafeRelPath(`instances/${instanceId}/${CAMPAIGN_TOMBSTONES_FILE}`, "tombstone_path");
  return { relPath, source: join(target, ...relPath.split("/")) };
}

/**
 * 读取已存在的 tombstone 并完整校验。文件缺失 => 空清单；存在但不是普通文件/
 * 不可读/schema 非法 => 直接拒绝 apply（零写入）。不在这里创建/修改任何文件。
 */
function readExistingTombstone(target, instanceId) {
  const { relPath, source } = tombstonePaths(target, instanceId);
  try {
    assertNoSymlinkElements(target, relPath);
  } catch {
    throw new Error(`refuse_tombstone_symlink:${relPath}`);
  }
  let stat;
  try {
    stat = lstatSync(source);
  } catch (error) {
    if (error?.code === "ENOENT") return { relPath, source, exists: false };
    throw new Error(`refuse_tombstone_unreadable:${relPath}:${error?.code || error?.message || error}`);
  }
  if (stat.isSymbolicLink()) throw new Error(`refuse_tombstone_symlink:${relPath}`);
  if (!stat.isFile()) throw new Error(`refuse_tombstone_not_regular_file:${relPath}`);
  let raw;
  try {
    raw = readFileSync(source);
  } catch (error) {
    throw new Error(`refuse_tombstone_unreadable:${relPath}:${error?.code || error?.message || error}`);
  }
  try {
    const doc = parseCampaignTombstones(raw.toString("utf8"), { instanceId });
    return { relPath, source, exists: true, raw, doc, mode: stat.mode & 0o777, sha256: sha256(raw) };
  } catch (error) {
    throw new Error(`refuse_tombstone_invalid:${relPath}:${error?.code || "invalid"}:${error?.message || error}`);
  }
}

function buildTombstoneUpdate({ target, instanceId, planDigest, now, existing, ids, addedIds }) {
  const { relPath, source } = tombstonePaths(target, instanceId);
  const built = buildCampaignTombstones({
    instanceId, planDigest, campaignIds: ids, updatedAt: now.toISOString(),
  });
  const doc = validateCampaignTombstones(built, { instanceId });
  const text = serializeCampaignTombstones(doc);
  const after = Buffer.from(text, "utf8");
  return {
    relPath, source, existing,
    action: existing.exists ? "modified" : "created",
    addedIds: [...addedIds],
    ids: [...doc.campaignIds],
    doc, text, after,
    sha256: sha256(after),
    mode: 0o600,
  };
}

/**
 * apply 预检：合并已有墓碑与当前 candidate campaign。规则：
 * - 已有 id 全部保留；消失的旧 id 允许保留；
 * - 只追加当前 candidate 精确 id；当前 active/keep/unknown id 不得加入；
 * - 已有 id 若仍在 state 里且当前分类不是 candidate => fail-closed 拒绝；
 * - 无新增 id 时不重写（字节/mtime/updatedAt/planDigest 均不变）；
 * - 无候选且无文件时不创建。
 */
function preflightTombstones({ target, instanceId, scan, plan, planDigest, now }) {
  const existing = readExistingTombstone(target, instanceId);
  const { relPath, source } = tombstonePaths(target, instanceId);
  const rowsById = new Map((scan.campaigns || []).map((row) => [row.id, row]));
  for (const id of plan.campaignIds) {
    const row = rowsById.get(id);
    if (!row || row.disposition !== "candidate") {
      throw new Error(`refuse_tombstone_candidate_mismatch:${id}`);
    }
  }
  const existingIds = existing.exists ? existing.doc.campaignIds : [];
  for (const id of existingIds) {
    const row = rowsById.get(id);
    if (!row) continue;
    if (row.disposition !== "candidate") {
      throw new Error(`refuse_tombstone_conflict:${id}: 当前分类 ${row.disposition}（${row.reason}）；既有墓碑不得隐藏当前 active/keep/unknown 数据，且不会删除旧 id`);
    }
  }
  const existingSet = new Set(existingIds);
  const addedIds = plan.campaignIds.filter((id) => !existingSet.has(id));
  if (!existing.exists && plan.campaignIds.length === 0) {
    return {
      relPath, source, existing, action: null, addedIds: [], ids: [],
      doc: null, text: null, after: null, sha256: null, mode: null,
    };
  }
  if (addedIds.length === 0) {
    return {
      relPath, source, existing, action: null, addedIds: [], ids: existingIds,
      doc: existing.doc, text: null, after: null, sha256: existing.sha256, mode: existing.mode,
    };
  }
  const ids = [...new Set([...existingIds, ...addedIds])].sort(compareNames);
  return buildTombstoneUpdate({ target, instanceId, planDigest, now, existing, ids, addedIds });
}

function tombstoneDescriptor(plan, written) {
  return {
    path: plan.source,
    relPath: plan.relPath,
    existingBefore: Boolean(plan.existing?.exists),
    created: plan.action === "created",
    modified: plan.action === "modified",
    addedIds: [...plan.addedIds],
    ids: [...plan.ids],
    sha256: plan.sha256,
    mode: plan.mode,
    written: Boolean(written),
    actuallyWritten: Boolean(written),
  };
}

function validateApplyTargets(target, backupRoot, quarantineRoot, actions, tombstonePlan) {
  if (existsSync(backupRoot) && !statSync(backupRoot).isDirectory()) throw new Error("refuse_backup_target_not_directory");
  if (existsSync(quarantineRoot) && !statSync(quarantineRoot).isDirectory()) throw new Error("refuse_quarantine_target_not_directory");
  if (existsSync(join(backupRoot, "manifest.json"))) throw new Error("refuse_backup_exists");
  const backupRelPaths = [
    ...actions.modified.map((descriptor) => descriptor.relPath),
    ...actions.moved.map((descriptor) => descriptor.relPath),
    ...(tombstonePlan?.action === "modified" ? [tombstonePlan.relPath] : []),
  ];
  for (const relPath of backupRelPaths) {
    const backupTarget = join(backupRoot, "files", ...relPath.split("/"));
    if (existsSync(backupTarget)) throw new Error(`refuse_backup_target_exists:${relPath}`);
  }
  for (const descriptor of actions.moved) {
    const quarantineTarget = join(quarantineRoot, "legacy-root", ...descriptor.relPath.split("/"));
    if (existsSync(quarantineTarget)) throw new Error(`refuse_quarantine_target_exists:${descriptor.relPath}`);
  }
  for (const name of RECORD_FILES) {
    const quarantineTarget = join(quarantineRoot, "records", name);
    if (existsSync(quarantineTarget)) throw new Error(`refuse_quarantine_target_exists:records/${name}`);
  }
}

function emptyRemoved() {
  return { owners: [], teams: [], campaigns: [], duty: [], legacyRootCarriers: [] };
}

function removedIds(plan) {
  return {
    owners: [...plan.ownerWorkspaces],
    teams: [...plan.teamIds],
    campaigns: [...plan.campaignIds],
    duty: [...plan.dutyIds],
    legacyRootCarriers: [...plan.legacyRootCarriers],
  };
}

function writeQuarantineRecords(quarantineRoot, { target, instanceId, planDigest, now, actions }) {
  const recordsDir = join(quarantineRoot, "records");
  ensurePrivateDir(recordsDir);
  const meta = { stateDir: target, instanceId, planDigest, quarantinedAt: now.toISOString() };
  writePrivateJson(join(recordsDir, "owners.json"), { kind: "legacy-cleanup-quarantine-owners", ...meta, records: actions.removed.owners });
  writePrivateJson(join(recordsDir, "teams.json"), { kind: "legacy-cleanup-quarantine-teams", ...meta, records: actions.removed.teams });
  writePrivateJson(join(recordsDir, "campaigns.json"), {
    kind: "legacy-cleanup-quarantine-campaigns",
    ...meta,
    records: actions.removed.campaigns,
  });
  writePrivateJson(join(recordsDir, "duty.json"), {
    kind: "legacy-cleanup-quarantine-duty",
    ...meta,
    records: actions.removed.duty,
  });
  writePrivateJson(join(recordsDir, "manifest.json"), {
    kind: "legacy-cleanup-quarantine-records",
    ...meta,
    removed: removedIds({
      ownerWorkspaces: Object.keys(actions.removed.owners),
      teamIds: actions.removed.teams.map((team) => team.id),
      campaignIds: Object.keys(actions.removed.campaigns),
      dutyIds: actions.removed.duty.map((item) => item.id),
      legacyRootCarriers: actions.moved.map((item) => item.relPath),
    }),
    counts: {
      owners: Object.keys(actions.removed.owners).length,
      teams: actions.removed.teams.length,
      campaigns: Object.keys(actions.removed.campaigns).length,
      duty: actions.removed.duty.length,
      legacyRootCarriers: actions.moved.length,
    },
    legacyRootDir: "legacy-root/",
  });
}

/**
 * 记录级 + 旧根载体清理。副本默认可用；生产需要双确认且无 writer.lock。
 * 无动作时是严格 no-op：不创建/覆盖备份、隔离文件，不写 stateDir。
 */
export function applyLegacyCleanup({
  stateDir, instanceId = "default", backupDir, quarantineDir,
  confirmProduction, confirmPlan, now = new Date(),
} = {}) {
  const target = resolveExistingTarget(stateDir);
  const beforePlan = scanLegacyState(target, { instanceId });
  assertWritableTarget(target, { confirmProduction, confirmPlan, planDigest: beforePlan.planDigest, mode: "apply" });
  const { backupRoot, quarantineRoot } = resolveOutsideDirs(target, backupDir, quarantineDir);
  const tombstonePlan = preflightTombstones({
    target, instanceId, scan: beforePlan, plan: beforePlan.plan,
    planDigest: beforePlan.planDigest, now,
  });
  const actions = collectRemovals(target, instanceId, beforePlan.plan, []);
  const createdPaths = tombstonePlan.action === "created" ? [tombstonePlan.relPath] : [];
  const modifiedPaths = [
    ...actions.modified.map((item) => item.relPath),
    ...(tombstonePlan.action === "modified" ? [tombstonePlan.relPath] : []),
  ].sort(compareNames);
  const movedPaths = actions.moved.map((item) => item.relPath).sort(compareNames);
  const actionTotal = modifiedPaths.length + movedPaths.length + createdPaths.length;
  if (actionTotal === 0) {
    const tombstones = tombstonePlan.existing.exists
      ? [tombstoneDescriptor(tombstonePlan, false)]
      : [];
    return {
      ok: true, applied: false, changed: false, actions: 0,
      stateDir: target, instanceId, planDigest: beforePlan.planDigest,
      changedFiles: [], modified: [], moved: [], created: [], fileChanges: [],
      removed: emptyRemoved(), isolated: emptyRemoved(),
      tombstones,
      removedCounts: { owners: 0, teams: 0, campaigns: 0, duty: 0, legacyRootCarriers: 0 },
      recordActions: { owners: 0, teams: 0, campaigns: 0, duty: 0, legacyRootCarriers: 0, total: 0 },
      backupDir: backupRoot, quarantineDir: quarantineRoot,
      manifestPath: null, backupIntegrity: { entries: 0, verified: true },
      counts: { before: beforePlan.counts, after: beforePlan.counts },
    };
  }
  validateApplyTargets(target, backupRoot, quarantineRoot, actions, tombstonePlan);

  ensurePrivateDir(backupRoot);
  ensurePrivateDir(join(backupRoot, "files"));
  ensurePrivateDir(quarantineRoot);

  const preimages = [
    ...actions.modified.map((descriptor) => ({ descriptor, action: "modified" })),
    ...actions.moved.map((descriptor) => ({ descriptor, action: "moved" })),
    ...(tombstonePlan.action === "modified" ? [{
      descriptor: {
        relPath: tombstonePlan.relPath,
        source: tombstonePlan.source,
        beforeSha256: tombstonePlan.existing.sha256,
        mode: tombstonePlan.existing.mode,
      },
      action: "modified",
    }] : []),
  ].sort((a, b) => compareNames(a.descriptor.relPath, b.descriptor.relPath));
  const manifestEntries = [];
  for (const { descriptor, action } of preimages) {
    const current = readFileSync(descriptor.source);
    if (sha256(current) !== descriptor.beforeSha256) throw new Error(`refuse_source_changed:${descriptor.relPath}`);
    const backupPath = `files/${descriptor.relPath}`;
    const backupTarget = join(backupRoot, ...backupPath.split("/"));
    mkdirSync(dirname(backupTarget), { recursive: true, mode: 0o700 });
    if (existsSync(backupTarget)) throw new Error(`refuse_backup_target_exists:${descriptor.relPath}`);
    writeFileSync(backupTarget, current, { mode: 0o600 });
    chmodSync(backupTarget, 0o600);
    if (sha256(readFileSync(backupTarget)) !== descriptor.beforeSha256) throw new Error(`backup_hash_mismatch:${descriptor.relPath}`);
    const entry = {
      relPath: descriptor.relPath,
      action,
      sha256: descriptor.beforeSha256,
      size: current.length,
      mode: descriptor.mode,
      backupPath,
    };
    manifestEntries.push(entry);
  }
  for (const relPath of createdPaths) {
    manifestEntries.push({
      relPath,
      action: "created",
      sha256: tombstonePlan.sha256,
      size: tombstonePlan.after.length,
      mode: 0o600,
      backupPath: null,
    });
  }
  manifestEntries.sort((a, b) => compareNames(a.relPath, b.relPath));
  const changedFiles = [...new Set([...modifiedPaths, ...movedPaths, ...createdPaths])].sort(compareNames);
  const manifestPath = join(backupRoot, "manifest.json");
  const manifest = {
    version: CLEANUP_VERSION,
    kind: BACKUP_KIND,
    createdAt: now.toISOString(),
    stateDir: target,
    instanceId,
    planDigest: beforePlan.planDigest,
    changedFiles,
    modified: modifiedPaths,
    moved: movedPaths,
    created: createdPaths,
    entries: manifestEntries,
    quarantineDir: quarantineRoot,
  };
  writePrivateJson(manifestPath, manifest);
  const manifestReadBack = JSON.parse(readFileSync(manifestPath, "utf8"));
  if (!Array.isArray(manifestReadBack.entries)
    || manifestReadBack.entries.length !== manifestEntries.length
    || JSON.stringify(manifestReadBack.changedFiles) !== JSON.stringify(changedFiles)
    || JSON.stringify(manifestReadBack.created || []) !== JSON.stringify(createdPaths)) {
    throw new Error("backup_manifest_unreadable");
  }

  writeQuarantineRecords(quarantineRoot, {
    target, instanceId, planDigest: beforePlan.planDigest, now, actions,
  });

  const fileChanges = [];
  // 先写墓碑，再改 4 个索引：即使索引写入中途失败，也不会产生新的可见复活。
  if (tombstonePlan.action) {
    assertNoSymlinkElements(target, tombstonePlan.relPath);
    if (tombstonePlan.action === "modified") {
      let current;
      try { current = readFileSync(tombstonePlan.source); } catch (error) {
        throw new Error(`refuse_tombstone_unreadable:${tombstonePlan.relPath}:${error?.code || error?.message || error}`);
      }
      if (sha256(current) !== tombstonePlan.existing.sha256) {
        throw new Error(`refuse_tombstone_changed:${tombstonePlan.relPath}`);
      }
    } else if (existsSync(tombstonePlan.source)) {
      throw new Error(`refuse_tombstone_target_exists:${tombstonePlan.relPath}`);
    }
    writeFileAtomic(tombstonePlan.source, tombstonePlan.after, 0o600);
    chmodSync(tombstonePlan.source, 0o600);
    const written = readFileSync(tombstonePlan.source);
    if (sha256(written) !== tombstonePlan.sha256) throw new Error(`apply_hash_mismatch:${tombstonePlan.relPath}`);
    parseCampaignTombstones(written.toString("utf8"), { instanceId });
    fileChanges.push({
      relPath: tombstonePlan.relPath,
      action: tombstonePlan.action,
      beforeSha256: tombstonePlan.action === "modified" ? tombstonePlan.existing.sha256 : null,
      afterSha256: tombstonePlan.sha256,
      mode: 0o600,
    });
  }
  for (const descriptor of actions.modified) {
    assertNoSymlinkElements(target, descriptor.relPath);
    writeFileAtomic(descriptor.source, descriptor.after, descriptor.mode);
    const written = readFileSync(descriptor.source);
    if (sha256(written) !== descriptor.afterSha256) throw new Error(`apply_hash_mismatch:${descriptor.relPath}`);
    try { JSON.parse(written.toString("utf8")); } catch { throw new Error(`apply_invalid_json:${descriptor.relPath}`); }
    fileChanges.push({
      relPath: descriptor.relPath, action: "modified",
      beforeSha256: descriptor.beforeSha256, afterSha256: descriptor.afterSha256, mode: descriptor.mode,
    });
  }

  for (const descriptor of actions.moved) {
    assertNoSymlinkElements(target, descriptor.relPath);
    const destination = join(quarantineRoot, "legacy-root", ...descriptor.relPath.split("/"));
    if (existsSync(destination)) throw new Error(`quarantine_target_exists:${descriptor.relPath}`);
    mkdirSync(dirname(destination), { recursive: true, mode: 0o700 });
    try {
      renameSync(descriptor.source, destination);
    } catch {
      copyFileSync(descriptor.source, destination);
      chmodSync(destination, descriptor.mode);
      if (sha256(readFileSync(destination)) !== descriptor.beforeSha256) throw new Error(`quarantine_copy_mismatch:${descriptor.relPath}`);
      unlinkSync(descriptor.source);
    }
    if (existsSync(descriptor.source)) throw new Error(`source_still_present:${descriptor.relPath}`);
    const afterSha256 = sha256(readFileSync(destination));
    if (afterSha256 !== descriptor.beforeSha256) throw new Error(`quarantine_hash_mismatch:${descriptor.relPath}`);
    fileChanges.push({
      relPath: descriptor.relPath, action: "moved", beforeSha256: descriptor.beforeSha256,
      afterSha256, mode: descriptor.mode, quarantinePath: `legacy-root/${descriptor.relPath}`,
    });
  }

  const afterPlan = scanLegacyState(target, { instanceId });
  const removed = {
    owners: Object.keys(actions.removed.owners).sort(compareNames),
    teams: actions.removed.teams.map((team) => team.id).filter(Boolean).sort(compareNames),
    campaigns: Object.keys(actions.removed.campaigns).sort(compareNames),
    duty: actions.removed.duty.map((item) => item.id).filter(Boolean).sort(compareNames),
    legacyRootCarriers: movedPaths,
  };
  const removedCounts = {
    owners: Object.keys(actions.removed.owners).length,
    teams: actions.removed.teams.length,
    campaigns: Object.keys(actions.removed.campaigns).length,
    duty: actions.removed.duty.length,
    legacyRootCarriers: actions.moved.length,
  };
  const recordActions = { ...removedCounts, total: Object.values(removedCounts).reduce((a, b) => a + b, 0) };
  const tombstones = (tombstonePlan.existing.exists || tombstonePlan.action)
    ? [tombstoneDescriptor(tombstonePlan, Boolean(tombstonePlan.action))]
    : [];
  const result = {
    version: CLEANUP_VERSION,
    kind: "legacy-cleanup-apply-result",
    appliedAt: new Date().toISOString(),
    stateDir: target,
    instanceId,
    planDigest: beforePlan.planDigest,
    ok: true,
    applied: true,
    changed: true,
    actions: actionTotal,
    counts: { before: beforePlan.counts, after: afterPlan.counts },
    removed,
    isolated: removed,
    modified: modifiedPaths,
    moved: movedPaths,
    created: createdPaths,
    changedFiles,
    fileChanges,
    removedCounts,
    recordActions,
    tombstones,
    backupDir: backupRoot,
    quarantineDir: quarantineRoot,
    manifestPath,
    quarantineRecords: join(quarantineRoot, "records"),
    backupIntegrity: { entries: manifestEntries.length, verified: true, manifestPath },
  };
  writePrivateJson(join(backupRoot, "apply-result.json"), result);
  return result;
}

/** 兼容旧名：语义已升级为记录级 + 旧根载体清理。 */
export const applyCopyQuarantine = applyLegacyCleanup;

export function rollbackFromBackup({ stateDir, backupDir, confirmProduction, confirmPlan } = {}) {
  const target = resolveExistingTarget(stateDir);
  if (!backupDir) throw new Error("missing_arg:backupDir");
  const backupRoot = canonicalPotential(backupDir);
  if (within(target, backupRoot) || within(backupRoot, target)) {
    throw new Error("refuse_backup_or_quarantine_inside_state_dir");
  }
  const manifestPath = join(backupRoot, "manifest.json");
  if (!existsSync(manifestPath)) throw new Error("refuse_manifest_missing");
  let manifest;
  try { manifest = JSON.parse(readFileSync(manifestPath, "utf8")); }
  catch { throw new Error("refuse_manifest_invalid"); }
  if (manifest.kind !== BACKUP_KIND) throw new Error("refuse_manifest_kind_mismatch");
  if (canonicalPotential(manifest.stateDir) !== target) throw new Error("refuse_rollback_manifest_state_dir_mismatch");
  if (typeof manifest.planDigest !== "string") throw new Error("refuse_manifest_missing_plan_digest");
  assertWritableTarget(target, { confirmProduction, confirmPlan, planDigest: manifest.planDigest, mode: "rollback" });
  if (!Array.isArray(manifest.entries) || manifest.entries.length === 0) throw new Error("refuse_manifest_no_entries");

  const assertManifestList = (value, expected, label, required) => {
    if (value === undefined) {
      if (required) throw new Error(`refuse_manifest_missing_${label}`);
      return;
    }
    if (!Array.isArray(value)) throw new Error(`refuse_manifest_bad_${label}`);
    for (const item of value) assertSafeRelPath(item, `manifest_${label}`);
    const expectedSorted = [...expected].sort(compareNames);
    if (JSON.stringify(value) !== JSON.stringify(expectedSorted)) {
      throw new Error(`refuse_manifest_${label}_mismatch`);
    }
  };

  const seen = new Set();
  const validated = [];
  const createdEntries = [];
  for (const entry of manifest.entries) {
    assertSafeRelPath(entry?.relPath, "rel_path");
    if (seen.has(entry.relPath)) throw new Error(`refuse_manifest_duplicate_entry:${entry.relPath}`);
    seen.add(entry.relPath);
    if (!["modified", "moved", "created"].includes(entry.action)) throw new Error(`refuse_manifest_bad_action:${entry.relPath}`);
    if (typeof entry.sha256 !== "string" || !/^[0-9a-f]{64}$/.test(entry.sha256)) {
      throw new Error(`refuse_manifest_bad_entry:${entry.relPath}`);
    }
    if (!Number.isInteger(entry.mode) || entry.mode < 0 || entry.mode > 0o777) {
      throw new Error(`refuse_manifest_bad_entry:${entry.relPath}`);
    }
    if (!Number.isInteger(entry.size) || entry.size < 0) throw new Error(`refuse_manifest_bad_entry:${entry.relPath}`);
    assertNoSymlinkElements(target, entry.relPath);
    const destination = join(target, ...entry.relPath.split("/"));
    if (entry.action === "created") {
      if (entry.backupPath !== null && entry.backupPath !== undefined) {
        throw new Error(`refuse_manifest_created_backup_present:${entry.relPath}`);
      }
      try {
        const currentStat = lstatSync(destination);
        if (currentStat.isSymbolicLink() || !currentStat.isFile()) {
          throw new Error(`refuse_rollback_created_not_file:${entry.relPath}`);
        }
        if (sha256(readFileSync(destination)) !== entry.sha256) {
          throw new Error(`refuse_rollback_created_changed:${entry.relPath}`);
        }
      } catch (error) {
        if (error?.code !== "ENOENT") throw error;
      }
      createdEntries.push({ entry });
      continue;
    }
    assertSafeRelPath(entry?.backupPath, "backup_path");
    assertNoSymlinkElements(backupRoot, entry.backupPath);
    const backupFile = join(backupRoot, ...entry.backupPath.split("/"));
    if (!existsSync(backupFile)) throw new Error(`backup_missing:${entry.relPath}`);
    const backupStat = lstatSync(backupFile);
    if (backupStat.isSymbolicLink()) throw new Error(`refuse_symlink_backup:${entry.relPath}`);
    if (!backupStat.isFile()) throw new Error(`refuse_manifest_bad_backup:${entry.relPath}`);
    const buffer = readFileSync(backupFile);
    if (buffer.length !== entry.size) throw new Error(`backup_size_mismatch:${entry.relPath}`);
    if (sha256(buffer) !== entry.sha256) throw new Error(`backup_corrupt:${entry.relPath}`);
    validated.push({ entry, buffer, backupFile });
  }
  assertManifestList(manifest.changedFiles, manifest.entries.map((entry) => entry.relPath), "changed_files", true);
  assertManifestList(
    manifest.modified,
    manifest.entries.filter((entry) => entry.action === "modified").map((entry) => entry.relPath),
    "modified",
    true,
  );
  assertManifestList(
    manifest.moved,
    manifest.entries.filter((entry) => entry.action === "moved").map((entry) => entry.relPath),
    "moved",
    true,
  );
  assertManifestList(
    manifest.created,
    manifest.entries.filter((entry) => entry.action === "created").map((entry) => entry.relPath),
    "created",
    manifest.entries.some((entry) => entry.action === "created"),
  );

  const restored = [];
  for (const { entry, buffer } of validated.sort((a, b) => compareNames(a.entry.relPath, b.entry.relPath))) {
    const destination = join(target, ...entry.relPath.split("/"));
    assertNoSymlinkElements(target, entry.relPath);
    mkdirSync(dirname(destination), { recursive: true });
    writeFileAtomic(destination, buffer, entry.mode);
    if (sha256(readFileSync(destination)) !== entry.sha256) throw new Error(`restore_hash_mismatch:${entry.relPath}`);
    restored.push(entry.relPath);
  }

  // 最后删除本次 apply 新建的 tombstone；删除前再次核对当前内容仍是 apply 产物。
  const deleted = [];
  const createdAlreadyAbsent = [];
  for (const { entry } of createdEntries.sort((a, b) => compareNames(a.entry.relPath, b.entry.relPath))) {
    const destination = join(target, ...entry.relPath.split("/"));
    assertNoSymlinkElements(target, entry.relPath);
    let stat;
    try {
      stat = lstatSync(destination);
    } catch (error) {
      if (error?.code === "ENOENT") {
        createdAlreadyAbsent.push(entry.relPath);
        continue;
      }
      throw error;
    }
    if (stat.isSymbolicLink() || !stat.isFile()) throw new Error(`refuse_rollback_created_not_file:${entry.relPath}`);
    if (sha256(readFileSync(destination)) !== entry.sha256) {
      throw new Error(`refuse_rollback_created_changed:${entry.relPath}`);
    }
    unlinkSync(destination);
    if (existsSync(destination)) throw new Error(`rollback_delete_failed:${entry.relPath}`);
    deleted.push(entry.relPath);
  }
  const result = {
    version: CLEANUP_VERSION,
    kind: "legacy-cleanup-rollback-result",
    rolledBackAt: new Date().toISOString(),
    stateDir: target,
    planDigest: manifest.planDigest,
    backupDir: backupRoot,
    manifestPath,
    restored,
    restoredCount: restored.length,
    deleted,
    deletedCount: deleted.length,
    createdDeleted: deleted,
    createdAlreadyAbsent,
    counts: {
      modified: validated.filter((item) => item.entry.action === "modified").length,
      moved: validated.filter((item) => item.entry.action === "moved").length,
      created: createdEntries.length,
      restored: restored.length,
      deleted: deleted.length,
    },
    backupIntegrity: { entries: manifest.entries.length, verified: true, backupFiles: validated.length },
    ok: true,
  };
  writePrivateJson(join(backupRoot, "rollback-result.json"), result);
  return result;
}

function parseArgs(argv) {
  const args = { mode: "plan" };
  let sawApply = false;
  let sawRollback = false;
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    const needValue = () => {
      if (i + 1 >= argv.length) throw new Error(`missing_arg_value:${token}`);
      i += 1;
      return argv[i];
    };
    if (token === "--state-dir") args.stateDir = needValue();
    else if (token === "--instance") args.instanceId = needValue();
    else if (token === "--out") args.out = needValue();
    else if (token === "--apply" || token === "--apply-copy") { args.mode = "apply"; sawApply = true; }
    else if (token === "--rollback") { args.mode = "rollback"; sawRollback = true; }
    else if (token === "--backup-dir") args.backupDir = needValue();
    else if (token === "--quarantine-dir") args.quarantineDir = needValue();
    else if (token === "--confirm-production") args.confirmProduction = needValue();
    else if (token === "--confirm-plan") args.confirmPlan = needValue();
    else if (token === "--yes-copy-only") args.copyOnly = true;
    else if (token === "--help" || token === "-h") args.help = true;
    else throw new Error(`unknown_arg:${token}`);
  }
  if (sawApply && sawRollback) throw new Error("conflicting_mode:apply_and_rollback");
  return args;
}

const USAGE = `用法：
  node plan-legacy-cleanup.js --state-dir <dir> [--instance default] [--out <file>]    只读规划（默认）
  node plan-legacy-cleanup.js --state-dir <副本> --apply --backup-dir <dir> --quarantine-dir <dir>
  node plan-legacy-cleanup.js --state-dir <副本> --rollback --backup-dir <dir>
  # apply 先完成备份、隔离记录与 manifest（含 created 条目），再创建/更新
  #   instances/<instance>/campaign-tombstones.json，随后改索引并移动旧根载体；
  #   文件级动作数（含墓碑）与记录级 removals 数分别报告，不要混算。
  # 生产写入（本轮未执行）：还需
  #   --confirm-production <canonical state-dir> --confirm-plan <当前 planDigest>
  #   且 stateDir 根与 instances/*/writer.lock 均不存在
  # --apply-copy 是 --apply 的兼容别名；--yes-copy-only 仅兼容，不再作为安全依据。
  # scan 只读，不创建/修改 stateDir 内任何文件。`;

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) { console.log(USAGE); return; }
  if (!args.stateDir) throw new Error("missing_arg:stateDir");
  if (args.mode !== "plan" && args.out) throw new Error("refuse_out_with_write_mode:--out 仅支持只读扫描");
  let result;
  if (args.mode === "apply") {
    if (!args.backupDir || !args.quarantineDir) throw new Error("apply 需要 --backup-dir 与 --quarantine-dir");
    result = applyLegacyCleanup({
      stateDir: args.stateDir, instanceId: args.instanceId || "default",
      backupDir: args.backupDir, quarantineDir: args.quarantineDir,
      confirmProduction: args.confirmProduction, confirmPlan: args.confirmPlan,
    });
  } else if (args.mode === "rollback") {
    if (!args.backupDir) throw new Error("rollback 需要 --backup-dir");
    result = rollbackFromBackup({
      stateDir: args.stateDir, backupDir: args.backupDir,
      confirmProduction: args.confirmProduction, confirmPlan: args.confirmPlan,
    });
  } else {
    result = scanLegacyState(args.stateDir, { instanceId: args.instanceId || "default" });
  }
  const text = `${JSON.stringify(result, null, 2)}\n`;
  if (args.out) {
    const output = resolve(args.out);
    if (args.mode === "plan" && within(resolve(args.stateDir), output)) throw new Error("refuse_out_inside_state_dir");
    mkdirSync(dirname(output), { recursive: true });
    writeFileSync(output, text, { mode: 0o600 });
    chmodSync(output, 0o600);
  }
  console.log(text);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => { console.error(String(error?.message || error)); process.exitCode = 1; });
}
