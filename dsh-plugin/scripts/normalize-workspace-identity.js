#!/usr/bin/env node
/**
 * 工作区身份离线归一（0045 项目工作台切片）。
 *
 * 只迁移可由 workspace 注册表精确映射的路径身份：project-owners keys、
 * ui-hidden hiddenProjects keys、teams workspaceId、campaign 的 workspaceId/
 * workspace.id/workspace.workspaceId、state 索引中的 workspaceId。
 *
 * 默认只读 dry-run。--apply 必须先停实例（writer.lock 存在则拒绝），并强制
 * --backup；写入前备份全部原文件，写入后校验。--rollback 从备份逐字节恢复并校验。
 * 不做前缀/同名/相对路径归并，不修改 ledger.jsonl 与追加式 journal，不启动宿主。
 */
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { isDeepStrictEqual } from "node:util";
import {
  buildWorkspaceAliasMap,
  normalizeWorkspaceIdentityKey,
} from "../lib/work-projection.js";

export const WORKSPACE_IDENTITY_MIGRATION_VERSION = 1;

const FILE = Object.freeze({
  projectOwners: "project-owners.json",
  uiHidden: "ui-hidden.json",
  teams: "teams.json",
  state: "state.json",
});
const CAMPAIGNS_DIR = "campaigns";

function isObj(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function sha256(value) {
  return createHash("sha256").update(value).digest("hex");
}

function timestamp(now) {
  if (now instanceof Date && Number.isFinite(now.getTime())) return now.toISOString();
  if (typeof now === "string" && now) return now;
  return new Date().toISOString();
}

/** 从 workspace.json / 注册表对象提取 {id,path,title} 行；只读，不猜派生。 */
export function workspaceRowsFromRegistry(doc) {
  const table = isObj(doc) && isObj(doc.tables) && doc.tables.workspaces !== undefined
    ? doc.tables.workspaces
    : (isObj(doc) && doc.workspaces !== undefined ? doc.workspaces : null);
  const rows = [];
  const push = (ws, id) => {
    if (!isObj(ws)) return;
    rows.push({
      id: id || ws.id || ws.workspaceId || ws.key || null,
      path: ws.path || ws.workspacePath || ws.rootPath || null,
      title: ws.title || ws.name || null,
    });
  };
  if (Array.isArray(table)) {
    for (const ws of table) push(ws, null);
  } else if (isObj(table)) {
    for (const [id, ws] of Object.entries(table)) push(ws, id);
  } else if (Array.isArray(doc)) {
    for (const ws of doc) push(ws, null);
  }
  return rows.filter((row) => normalizeWorkspaceIdentityKey(row.id) && normalizeWorkspaceIdentityKey(row.path));
}

function detectStyle(text, parsed) {
  const body = text.endsWith("\n") ? text.slice(0, -1) : text;
  const pretty = body === JSON.stringify(parsed, null, 2);
  const compact = body === JSON.stringify(parsed);
  return {
    pretty: pretty ? true : (compact ? false : text.includes("\n")),
    newline: text.endsWith("\n"),
  };
}

function serializeLike(value, style) {
  return `${style.pretty ? JSON.stringify(value, null, 2) : JSON.stringify(value)}${style.newline ? "\n" : ""}`;
}

function readJsonPlanFile(instanceDir, relPath) {
  const absPath = join(instanceDir, ...relPath.split("/"));
  if (!existsSync(absPath)) return { relPath, absPath, missing: true };
  const originalBuffer = readFileSync(absPath);
  const originalText = originalBuffer.toString("utf8");
  let value;
  try {
    value = JSON.parse(originalText);
  } catch (error) {
    return {
      relPath,
      absPath,
      originalBuffer,
      originalText,
      error: { code: "invalid_json", file: relPath, message: String(error?.message || error) },
    };
  }
  return {
    relPath,
    absPath,
    originalBuffer,
    originalText,
    mode: statSync(absPath).mode & 0o777,
    value,
    style: detectStyle(originalText, value),
  };
}

function ensurePrivateDir(path) {
  mkdirSync(path, { recursive: true, mode: 0o700 });
  chmodSync(path, 0o700);
}

export function atomicWrite(absPath, buffer, mode = null, operations = null) {
  mkdirSync(dirname(absPath), { recursive: true });
  const tmp = join(dirname(absPath), `.normalize-workspace-identity-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}.tmp`);
  // 测试可注入失败点；生产调用只走默认 fs 操作。失败时只删临时文件，绝不把半截内容覆盖到目标。
  const write = operations && typeof operations.writeFileSync === "function" ? operations.writeFileSync : writeFileSync;
  const chmodFile = operations && typeof operations.chmodSync === "function" ? operations.chmodSync : chmodSync;
  const rename = operations && typeof operations.renameSync === "function" ? operations.renameSync : renameSync;
  const remove = operations && typeof operations.rmSync === "function" ? operations.rmSync : rmSync;
  try {
    write(tmp, buffer, mode === null ? undefined : { mode });
    if (mode !== null) chmodFile(tmp, mode);
    rename(tmp, absPath);
  } catch (error) {
    try { remove(tmp, { force: true }); } catch { /* 清理失败，交给上层报告 */ }
    throw error;
  }
}

function classifyIdentity(raw, aliasMap, canonicalIds) {
  if (typeof raw !== "string") return { kind: "none" };
  const normalized = normalizeWorkspaceIdentityKey(raw);
  if (!normalized) return { kind: "none" };
  if (aliasMap.has(normalized)) {
    return { kind: "mapped", normalized, from: raw, to: aliasMap.get(normalized) };
  }
  if (canonicalIds.has(normalized)) return { kind: "canonical", normalized, from: raw };
  return { kind: "unmapped", normalized, from: raw };
}

function newTracker() {
  return {
    details: [],
    unmapped: new Map(),
    counts: { renamed: 0, merged: 0, conflicts: 0, alreadyCanonical: 0 },
  };
}

function noteIdentity(tracker, classified) {
  if (classified.kind === "canonical") tracker.counts.alreadyCanonical += 1;
  if (classified.kind === "unmapped") tracker.unmapped.set(classified.from, (tracker.unmapped.get(classified.from) || 0) + 1);
}

function summarizeTracker(tracker) {
  const unmapped = [...tracker.unmapped.entries()]
    .sort((a, b) => String(a[0]).localeCompare(String(b[0])))
    .map(([value, count]) => ({ value, count }));
  return {
    counts: {
      ...tracker.counts,
      fieldsChanged: tracker.counts.renamed + tracker.counts.merged,
    },
    details: tracker.details,
    unmapped,
    unmappedCount: unmapped.reduce((sum, item) => sum + item.count, 0),
  };
}

function finalizeFilePlan(file, tracker, extra = {}) {
  const summary = summarizeTracker(tracker);
  const changed = summary.counts.fieldsChanged > 0;
  if (changed) {
    file.nextText = serializeLike(file.value, file.style);
    file.nextBuffer = Buffer.from(file.nextText, "utf8");
  }
  return {
    ...extra,
    ...summary,
    changed,
    missing: false,
    pending: changed && file.nextText !== file.originalText ? file : null,
  };
}

function planProjectOwners(file, aliasMap, canonicalIds) {
  const tracker = newTracker();
  const obj = file.value;
  if (isObj(obj.workspaces)) {
    const source = obj.workspaces;
    const keys = Object.keys(source);
    const occupied = new Set(keys);
    const targetValues = new Map();
    const decisions = new Map();
    for (const key of keys) {
      const classified = classifyIdentity(key, aliasMap, canonicalIds);
      if (classified.kind === "mapped") {
        const target = classified.to;
        if (occupied.has(target)) {
          const existing = targetValues.has(target) ? targetValues.get(target) : source[target];
          if (isDeepStrictEqual(existing, source[key])) {
            decisions.set(key, { action: "merge", target });
            tracker.counts.merged += 1;
            tracker.details.push({ action: "merge", field: "workspaces", from: key, to: target, reason: "identical_entry" });
          } else {
            decisions.set(key, { action: "conflict", target });
            tracker.counts.conflicts += 1;
            tracker.details.push({ action: "conflict", field: "workspaces", from: key, to: target, reason: "target_exists_content_differs" });
          }
        } else {
          decisions.set(key, { action: "move", target });
          occupied.add(target);
          targetValues.set(target, source[key]);
          tracker.counts.renamed += 1;
          tracker.details.push({ action: "rename", field: "workspaces", from: key, to: target });
        }
      } else {
        decisions.set(key, { action: "keep" });
        noteIdentity(tracker, classified);
      }
    }
    const nextWorkspaces = {};
    for (const key of keys) {
      const decision = decisions.get(key);
      if (decision.action === "move") nextWorkspaces[decision.target] = source[key];
      else if (decision.action === "keep" || decision.action === "conflict") nextWorkspaces[key] = source[key];
      // merge：同内容别名键删除，保留目标键。
    }
    if (tracker.counts.renamed + tracker.counts.merged > 0) obj.workspaces = nextWorkspaces;
  }
  return finalizeFilePlan(file, tracker);
}

function planUiHidden(file, aliasMap, canonicalIds) {
  const tracker = newTracker();
  const obj = file.value;
  if (isObj(obj.hiddenProjects)) {
    const source = obj.hiddenProjects;
    const keys = Object.keys(source);
    const occupied = new Set(keys);
    const targetValues = new Map();
    const decisions = new Map();
    for (const key of keys) {
      if (!key.startsWith("project:")) {
        decisions.set(key, { action: "keep" });
        continue;
      }
      const classified = classifyIdentity(key.slice("project:".length), aliasMap, canonicalIds);
      if (classified.kind === "mapped") {
        const target = `project:${classified.to}`;
        if (target === key) {
          decisions.set(key, { action: "keep" });
        } else if (occupied.has(target)) {
          const existing = targetValues.has(target) ? targetValues.get(target) : source[target];
          const entriesDiffer = !isDeepStrictEqual(existing, source[key]);
          decisions.set(key, { action: "merge", target });
          tracker.counts.merged += 1;
          tracker.details.push({
            action: "merge", field: "hiddenProjects", from: key, to: target, kept: target,
            ...(entriesDiffer ? { entriesDiffer: true } : {}),
          });
        } else {
          decisions.set(key, { action: "move", target });
          occupied.add(target);
          targetValues.set(target, source[key]);
          tracker.counts.renamed += 1;
          tracker.details.push({ action: "rename", field: "hiddenProjects", from: key, to: target });
        }
      } else {
        decisions.set(key, { action: "keep" });
        noteIdentity(tracker, classified);
      }
    }
    const nextHidden = {};
    for (const key of keys) {
      const decision = decisions.get(key);
      if (decision.action === "move") nextHidden[decision.target] = source[key];
      else if (decision.action === "keep") nextHidden[key] = source[key];
      // merge：保留已存在/先写入的 UUID 条目，删别名键。
    }
    if (tracker.counts.renamed + tracker.counts.merged > 0) obj.hiddenProjects = nextHidden;
  }
  return finalizeFilePlan(file, tracker);
}

function planTeams(file, aliasMap, canonicalIds) {
  const tracker = newTracker();
  const obj = file.value;
  if (Array.isArray(obj.teams)) {
    obj.teams.forEach((team, index) => {
      if (!isObj(team) || typeof team.workspaceId !== "string") return;
      const classified = classifyIdentity(team.workspaceId, aliasMap, canonicalIds);
      if (classified.kind === "mapped") {
        const from = team.workspaceId;
        team.workspaceId = classified.to;
        tracker.counts.renamed += 1;
        tracker.details.push({
          action: "rename", field: `teams[${index}].workspaceId`, from, to: classified.to,
          ...(team.id ? { teamId: team.id } : {}),
        });
      } else {
        noteIdentity(tracker, classified);
      }
    });
  }
  return finalizeFilePlan(file, tracker);
}

function planCampaigns(instanceDir, aliasMap, canonicalIds) {
  const tracker = newTracker();
  const dir = join(instanceDir, CAMPAIGNS_DIR);
  const files = [];
  const pending = [];
  const errors = [];
  const campaignEffective = new Map();
  if (existsSync(dir)) {
    for (const name of readdirSync(dir).filter((entry) => entry.endsWith(".json")).sort()) {
      const file = readJsonPlanFile(instanceDir, `${CAMPAIGNS_DIR}/${name}`);
      if (file.missing) continue;
      if (file.error) {
        errors.push(file.error);
        continue;
      }
      files.push(file);
      const campaignId = basename(name, ".json");
      const campaignRelPath = `${CAMPAIGNS_DIR}/${name}`;
      let fileChanged = false;
      if (isObj(file.value)) {
        const campaign = file.value;
        const changeValue = (holder, field, label) => {
          if (typeof holder[field] !== "string") return;
          const raw = holder[field];
          const classified = classifyIdentity(raw, aliasMap, canonicalIds);
          if (classified.kind === "mapped") {
            holder[field] = classified.to;
            tracker.counts.renamed += 1;
            tracker.details.push({
              action: "rename", file: campaignRelPath, campaignId, field: label, from: raw, to: classified.to,
            });
            fileChanged = true;
          } else {
            noteIdentity(tracker, classified);
          }
        };
        changeValue(campaign, "workspaceId", "workspaceId");
        if (isObj(campaign.workspace)) {
          changeValue(campaign.workspace, "id", "workspace.id");
          changeValue(campaign.workspace, "workspaceId", "workspace.workspaceId");
        }
        const rawDerived = campaign.workspaceId || (isObj(campaign.workspace) ? campaign.workspace.id || null : null);
        campaignEffective.set(campaignId, { rawDerived: typeof rawDerived === "string" ? rawDerived : null });
      }
      if (fileChanged) {
        const nextText = serializeLike(file.value, file.style);
        if (nextText !== file.originalText) {
          file.nextText = nextText;
          file.nextBuffer = Buffer.from(nextText, "utf8");
          pending.push(file);
        }
      }
    }
  }
  const summary = summarizeTracker(tracker);
  const result = {
    ...summary,
    missing: false,
    changed: summary.counts.fieldsChanged > 0,
    scanned: files.length,
    changedFiles: pending.map((file) => file.relPath),
    pending,
    errors,
    campaignEffective,
  };
  return result;
}

function planState(file, campaignEffective, aliasMap, canonicalIds) {
  const tracker = newTracker();
  const obj = file.value;
  if (isObj(obj.campaigns)) {
    for (const [campaignId, summary] of Object.entries(obj.campaigns)) {
      if (!isObj(summary)) continue;
      const full = campaignEffective.get(campaignId) || null;
      const rawDerived = full && typeof full.rawDerived === "string" ? full.rawDerived : null;
      const current = typeof summary.workspaceId === "string" && summary.workspaceId ? summary.workspaceId : null;
      let desired = null;
      if (rawDerived) {
        const classified = classifyIdentity(rawDerived, aliasMap, canonicalIds);
        if (classified.kind === "mapped") desired = classified.to;
        else if (classified.kind === "canonical") desired = classified.normalized;
      }
      if (!desired && current) {
        const classified = classifyIdentity(current, aliasMap, canonicalIds);
        if (classified.kind === "mapped") desired = classified.to;
      }
      const reportedValue = rawDerived || current;
      if (reportedValue) noteIdentity(tracker, classifyIdentity(reportedValue, aliasMap, canonicalIds));
      if (desired && current !== desired) {
        summary.workspaceId = desired;
        tracker.counts.renamed += 1;
        tracker.details.push({
          action: "rename", campaignId, field: "workspaceId", from: current, to: desired,
        });
      }
    }
  }
  return finalizeFilePlan(file, tracker);
}

function resolveSafeRelative(baseDir, relPath) {
  if (typeof relPath !== "string" || !relPath || isAbsolute(relPath)) {
    throw new Error("路径必须是备份清单内的相对路径");
  }
  const base = resolve(baseDir);
  const target = resolve(base, relPath);
  const rel = relative(base, target);
  if (!rel || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    throw new Error(`路径越界：${relPath}`);
  }
  return target;
}

function emptyReport({ mode, now, instanceDir = null, workspacesFile = null, errors, error }) {
  return {
    version: WORKSPACE_IDENTITY_MIGRATION_VERSION,
    mode,
    ok: false,
    generatedAt: timestamp(now),
    instanceDir,
    workspacesFile,
    errors: errors || [],
    ...(error ? { error } : {}),
    writtenFiles: [],
    readOnly: mode === "dry-run",
  };
}

function emptyFilePlan(missing, error = false) {
  return {
    missing,
    changed: false,
    counts: { renamed: 0, merged: 0, conflicts: 0, alreadyCanonical: 0, fieldsChanged: 0 },
    details: [],
    unmapped: [],
    unmappedCount: 0,
    ...(error ? { error: true } : {}),
  };
}

function buildReport({ mode, instanceDir, workspacesFile, now, aliasMap, aliasRows, canonicalIds, files, errors, pending, conflicts }) {
  // 报告是公开回执，绝不携带待写文件的内存 Buffer；写入路径只使用
  // createMigrationPlan 返回的独立 pending 列表。
  const publicFiles = {};
  for (const [key, plan] of Object.entries(files)) {
    if (!isObj(plan)) {
      publicFiles[key] = plan;
      continue;
    }
    const { pending: _pending, ...rest } = plan;
    publicFiles[key] = rest;
  }
  const report = {
    version: WORKSPACE_IDENTITY_MIGRATION_VERSION,
    mode,
    ok: errors.length === 0,
    generatedAt: timestamp(now),
    instanceDir,
    workspacesFile,
    readOnly: mode === "dry-run",
    writerLockPresent: existsSync(join(instanceDir, "writer.lock")),
    errors,
    notes: [
      "只迁移可由 workspace 注册表精确匹配的路径身份；未映射值原样保留并列入 unmapped，不做前缀/同名归并。",
      "不修改 ledger.jsonl、comm-journal.jsonl、team-reports.jsonl、team-assignment-receipts.jsonl、duty.json；读时投影按同一规则归一，审计事实保留旧身份。",
      "campaign 文件改写会让 ledger 中旧 projection.campaign 哈希成为 stale（非阻断）；state.json 索引可由 ledger 重建，重建可能带回旧 workspaceId，需重新执行本迁移。",
      "运行期写入入口仍可能产生路径身份（新认领/新任务/团队写入），生产 apply 前须合入对应的写时或运行期归一修复，或接受后续重跑与验收。",
      "state.json 的 workspace 是显示路径，保持不变；只更新可由目录/完整 campaign 派生的 workspaceId。",
    ],
    aliases: {
      mappedPaths: aliasMap.size,
      registryRows: aliasRows.length,
      canonicalIds: canonicalIds.size,
      entries: [...aliasMap.entries()]
        .sort((a, b) => String(a[1]).localeCompare(String(b[1])))
        .map(([path, id]) => ({ path, id })),
    },
    files: publicFiles,
    totals: {
      filesChanged: pending.length,
      fieldsChanged: Object.values(files).reduce((sum, plan) => sum + (plan.counts?.fieldsChanged || 0), 0),
      renamed: Object.values(files).reduce((sum, plan) => sum + (plan.counts?.renamed || 0), 0),
      merged: Object.values(files).reduce((sum, plan) => sum + (plan.counts?.merged || 0), 0),
      conflicts: Object.values(files).reduce((sum, plan) => sum + (plan.counts?.conflicts || 0), 0),
      alreadyCanonical: Object.values(files).reduce((sum, plan) => sum + (plan.counts?.alreadyCanonical || 0), 0),
      unmappedCount: Object.values(files).reduce((sum, plan) => sum + (plan.unmappedCount || 0), 0),
      campaignsScanned: files.campaigns?.scanned || 0,
      campaignsChanged: files.campaigns?.changedFiles?.length || 0,
    },
    conflicts,
    pendingFiles: pending.map((file) => file.relPath),
    wouldWrite: mode === "dry-run" ? pending.map((file) => file.relPath) : [],
    writtenFiles: [],
    backup: null,
    applied: false,
  };
  return report;
}

/**
 * 只读规划：读实例文件、算出变更清单与报告，不写任何文件。
 * 返回 { report, pending }，pending 内含原文件与 next 二进制，供 apply 使用。
 */
function createMigrationPlan({ instanceDir, workspacesFile, now = new Date().toISOString() } = {}) {
  const mode = "dry-run";
  const resolvedInstance = typeof instanceDir === "string" && instanceDir.trim() ? resolve(instanceDir) : null;
  const resolvedWorkspaces = typeof workspacesFile === "string" && workspacesFile.trim() ? resolve(workspacesFile) : null;
  if (!resolvedInstance || !existsSync(resolvedInstance) || !statSync(resolvedInstance).isDirectory()) {
    return {
      report: emptyReport({
        mode, now, instanceDir: resolvedInstance, workspacesFile: resolvedWorkspaces,
        errors: [{ code: "instance_missing", message: "实例目录不存在或不是目录" }],
      }),
      pending: [],
    };
  }
  if (!resolvedWorkspaces || !existsSync(resolvedWorkspaces)) {
    return {
      report: emptyReport({
        mode, now, instanceDir: resolvedInstance, workspacesFile: resolvedWorkspaces,
        errors: [{ code: "workspaces_missing", message: "workspace.json 不存在" }],
      }),
      pending: [],
    };
  }
  let registryDoc;
  try {
    registryDoc = JSON.parse(readFileSync(resolvedWorkspaces, "utf8"));
  } catch (error) {
    return {
      report: emptyReport({
        mode, now, instanceDir: resolvedInstance, workspacesFile: resolvedWorkspaces,
        errors: [{ code: "workspaces_invalid_json", message: String(error?.message || error) }],
      }),
      pending: [],
    };
  }
  const aliasRows = workspaceRowsFromRegistry(registryDoc);
  const aliasMap = buildWorkspaceAliasMap(aliasRows);
  const canonicalIds = new Set();
  for (const row of aliasRows) {
    const id = normalizeWorkspaceIdentityKey(row.id);
    if (id) canonicalIds.add(id);
  }

  const errors = [];
  const files = {};
  const pending = [];
  const planTopLevel = (key, relPath, planner) => {
    const file = readJsonPlanFile(resolvedInstance, relPath);
    if (file.missing) {
      files[key] = { ...emptyFilePlan(true), relPath };
      return;
    }
    if (file.error) {
      errors.push(file.error);
      files[key] = { ...emptyFilePlan(false, true), relPath };
      return;
    }
    const plan = planner(file);
    files[key] = { ...plan, relPath };
    if (plan.pending) pending.push(plan.pending);
  };

  planTopLevel("projectOwners", FILE.projectOwners, (file) => planProjectOwners(file, aliasMap, canonicalIds));
  planTopLevel("uiHidden", FILE.uiHidden, (file) => planUiHidden(file, aliasMap, canonicalIds));
  planTopLevel("teams", FILE.teams, (file) => planTeams(file, aliasMap, canonicalIds));

  const campaigns = planCampaigns(resolvedInstance, aliasMap, canonicalIds);
  errors.push(...campaigns.errors);
  pending.push(...campaigns.pending);
  files.campaigns = {
    relPath: CAMPAIGNS_DIR,
    missing: false,
    changed: campaigns.changed,
    counts: campaigns.counts,
    details: campaigns.details,
    unmapped: campaigns.unmapped,
    unmappedCount: campaigns.unmappedCount,
    scanned: campaigns.scanned,
    changedFiles: campaigns.changedFiles,
  };

  planTopLevel("state", FILE.state, (file) => planState(file, campaigns.campaignEffective, aliasMap, canonicalIds));

  // 固定写顺序：名册/隐藏优先，campaign 其次，state 最后。
  const order = (rel) => {
    if (rel === FILE.projectOwners) return 0;
    if (rel === FILE.uiHidden) return 1;
    if (rel === FILE.teams) return 2;
    if (rel.startsWith(`${CAMPAIGNS_DIR}/`)) return 3;
    if (rel === FILE.state) return 4;
    return 9;
  };
  pending.sort((a, b) => order(a.relPath) - order(b.relPath) || a.relPath.localeCompare(b.relPath));

  const conflicts = [];
  for (const plan of Object.values(files)) {
    for (const detail of plan.details || []) {
      if (detail.action === "conflict") conflicts.push({ ...detail, file: detail.file || plan.relPath });
    }
  }
  const report = buildReport({
    mode, instanceDir: resolvedInstance, workspacesFile: resolvedWorkspaces, now,
    aliasMap, aliasRows, canonicalIds, files, errors, pending, conflicts,
  });
  // 顶层文件的 details 补上文件名，便于回执定位。
  for (const [key, plan] of Object.entries(files)) {
    if (key === "campaigns") continue;
    for (const detail of plan.details || []) {
      if (!detail.file) detail.file = plan.relPath;
    }
  }
  return { report, pending };
}

/** 只读规划，返回 dry-run 报告。 */
export function planWorkspaceIdentityMigration(options = {}) {
  return createMigrationPlan(options).report;
}

function validateBackupDirForApply(backupDir, instanceDir) {
  if (typeof backupDir !== "string" || !backupDir.trim()) {
    return { ok: false, code: "backup_required", message: "--apply 必须同时提供 --backup <目录>" };
  }
  const resolvedBackup = resolve(backupDir);
  const resolvedInstance = resolve(instanceDir);
  if (resolvedBackup === resolvedInstance || resolvedBackup.startsWith(`${resolvedInstance}${sep}`)) {
    return { ok: false, code: "backup_inside_instance", message: "备份目录不能位于实例目录内" };
  }
  if (existsSync(resolvedBackup)) {
    const backupStat = lstatSync(resolvedBackup);
    if (backupStat.isSymbolicLink()) {
      return { ok: false, code: "backup_path_symlink", message: "备份路径不能是符号链接" };
    }
    if (!backupStat.isDirectory()) {
      return { ok: false, code: "backup_not_directory", message: "备份路径已存在但不是目录" };
    }
    if (readdirSync(resolvedBackup).length > 0) {
      return { ok: false, code: "backup_dir_not_empty", message: "备份目录必须不存在或为空，避免覆盖旧备份" };
    }
  }
  return { ok: true, path: resolvedBackup };
}

function makeBackup({ backupDir, instanceDir, pending, report }) {
  ensurePrivateDir(join(backupDir, "files"));
  const backupFiles = [];
  for (const file of pending) {
    const backupFile = join(backupDir, "files", ...file.relPath.split("/"));
    ensurePrivateDir(dirname(backupFile));
    // 备份是完整状态副本，必须保持源文件权限位（如 state/ui-hidden 的 600），不能因默认 umask 放宽。
    writeFileSync(backupFile, file.originalBuffer, { mode: file.mode });
    chmodSync(backupFile, file.mode);
    backupFiles.push({
      path: file.relPath,
      sha256: sha256(file.originalBuffer),
      bytes: file.originalBuffer.length,
      mode: file.mode,
      appliedSha256: sha256(file.nextBuffer),
      appliedBytes: file.nextBuffer.length,
    });
  }
  const manifestPath = join(backupDir, "manifest.json");
  const manifest = {
    version: WORKSPACE_IDENTITY_MIGRATION_VERSION,
    kind: "workspace-identity-migration-backup",
    createdAt: timestamp(report.generatedAt),
    instanceDir: resolve(instanceDir),
    workspacesFile: report.workspacesFile || null,
    totals: report.totals,
    files: backupFiles,
  };
  writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, { mode: 0o600 });
  chmodSync(manifestPath, 0o600);
  return manifestPath;
}

/**
 * dry-run 或 apply。apply 失败（锁/规划错误/备份参数）时零写入；
 * 成功时先备份全部变更文件，再原子替换，最后逐文件 sha256 校验。
 */
export function runWorkspaceIdentityMigration({
  instanceDir,
  workspacesFile,
  apply = false,
  backupDir = null,
  now = new Date().toISOString(),
} = {}) {
  const { report, pending } = createMigrationPlan({ instanceDir, workspacesFile, now });
  if (!report.totals) {
    return { ...report, mode: apply ? "apply" : "dry-run", readOnly: !apply, applied: false };
  }
  report.mode = apply ? "apply" : "dry-run";
  report.readOnly = !apply;
  if (!apply) {
    report.backup = null;
    return report;
  }
  const resolvedInstance = resolve(instanceDir);
  const fail = (code, message) => {
    report.ok = false;
    report.error = { code, message };
    return report;
  };
  if (report.writerLockPresent || existsSync(join(resolvedInstance, "writer.lock"))) {
    report.writerLockPresent = true;
    return fail("writer_lock_present", "检测到 writer.lock：请先正常停止实例，不要手工删锁文件");
  }
  if (report.errors.length) return fail("plan_errors", "规划存在读取错误，拒绝任何写入");
  const backupCheck = validateBackupDirForApply(backupDir, resolvedInstance);
  if (!backupCheck.ok) return fail(backupCheck.code, backupCheck.message);
  if (!pending.length) {
    report.ok = true;
    report.applied = false;
    report.backup = { created: false, dir: null };
    return report;
  }
  try {
    ensurePrivateDir(backupCheck.path);
  } catch (error) {
    return fail("backup_create_failed", String(error?.message || error));
  }
  if (existsSync(backupCheck.path) && readdirSync(backupCheck.path).length > 0) {
    return fail("backup_dir_not_empty", "备份目录在写入前被占用，拒绝覆盖");
  }
  let manifestPath;
  try {
    manifestPath = makeBackup({ backupDir: backupCheck.path, instanceDir: resolvedInstance, pending, report });
  } catch (error) {
    return fail("backup_failed", String(error?.message || error));
  }
  report.backup = {
    created: true,
    dir: backupCheck.path,
    manifestPath,
    files: pending.map((file) => ({
      path: file.relPath, sha256: sha256(file.originalBuffer), bytes: file.originalBuffer.length,
    })),
  };
  try {
    for (const file of pending) {
      atomicWrite(join(resolvedInstance, ...file.relPath.split("/")), file.nextBuffer, file.mode);
    }
    for (const file of pending) {
      const written = readFileSync(join(resolvedInstance, ...file.relPath.split("/")));
      if (sha256(written) !== sha256(file.nextBuffer)) {
        throw new Error(`写入后校验失败：${file.relPath}`);
      }
    }
  } catch (error) {
    return {
      ...fail("apply_failed", String(error?.message || error)),
      backup: { ...report.backup, rollbackRequired: true },
    };
  }
  report.writtenFiles = pending.map((file) => file.relPath);
  report.applied = true;
  report.ok = true;
  report.verification = {
    ok: true,
    checked: pending.length,
    files: pending.map((file) => ({
      path: file.relPath, sha256: sha256(file.nextBuffer), bytes: file.nextBuffer.length,
    })),
  };
  return report;
}

/** 从备份清单逐字节恢复文件，先验证全部备份文件，再原子写入并复核 sha256。 */
export function rollbackWorkspaceIdentityMigration({
  backupDir,
  instanceDir = null,
  now = new Date().toISOString(),
} = {}) {
  const report = {
    version: WORKSPACE_IDENTITY_MIGRATION_VERSION,
    mode: "rollback",
    ok: false,
    generatedAt: timestamp(now),
    backupDir: typeof backupDir === "string" && backupDir.trim() ? resolve(backupDir) : null,
    instanceDir: typeof instanceDir === "string" && instanceDir.trim() ? resolve(instanceDir) : null,
    errors: [],
    restoredFiles: [],
    verifiedFiles: [],
    drift: [],
  };
  if (!report.backupDir) {
    report.errors.push({ code: "backup_required", message: "--rollback 需要备份目录" });
    return report;
  }
  const manifestPath = join(report.backupDir, "manifest.json");
  if (!existsSync(manifestPath)) {
    report.errors.push({ code: "manifest_missing", message: "备份清单不存在" });
    return report;
  }
  let manifest;
  try {
    manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  } catch (error) {
    report.errors.push({ code: "manifest_invalid", message: String(error?.message || error) });
    return report;
  }
  if (!isObj(manifest) || !Array.isArray(manifest.files) || typeof manifest.instanceDir !== "string" || !manifest.instanceDir) {
    report.errors.push({ code: "manifest_invalid", message: "备份清单缺少 files/instanceDir" });
    return report;
  }
  const manifestInstance = resolve(manifest.instanceDir);
  if (report.instanceDir && report.instanceDir !== manifestInstance) {
    report.errors.push({ code: "instance_mismatch", message: "提供的实例目录与清单记录不一致" });
    return report;
  }
  report.instanceDir = manifestInstance;
  report.manifestPath = manifestPath;
  report.writerLockPresent = existsSync(join(manifestInstance, "writer.lock"));
  if (report.writerLockPresent) {
    report.errors.push({ code: "writer_lock_present", message: "检测到 writer.lock：请先正常停止实例" });
    return report;
  }
  const prepared = [];
  for (const entry of manifest.files) {
    if (!isObj(entry) || typeof entry.path !== "string") {
      report.errors.push({ code: "manifest_invalid", message: "备份条目缺少 path" });
      return report;
    }
    let target;
    let backupFile;
    try {
      target = resolveSafeRelative(manifestInstance, entry.path);
      backupFile = resolveSafeRelative(join(report.backupDir, "files"), entry.path);
    } catch (error) {
      report.errors.push({ code: "unsafe_path", path: entry.path, message: String(error?.message || error) });
      return report;
    }
    if (!existsSync(backupFile) || !statSync(backupFile).isFile()) {
      report.errors.push({ code: "backup_file_missing", path: entry.path });
      return report;
    }
    const bytes = readFileSync(backupFile);
    const actualSha = sha256(bytes);
    if (typeof entry.sha256 !== "string" || actualSha !== entry.sha256 || (Number.isInteger(entry.bytes) && bytes.length !== entry.bytes)) {
      report.errors.push({
        code: "backup_file_corrupt", path: entry.path, expected: entry.sha256 || null, actual: actualSha,
      });
      return report;
    }
    if (existsSync(target)) {
      const currentSha = sha256(readFileSync(target));
      if (typeof entry.appliedSha256 === "string" && currentSha !== entry.appliedSha256) {
        report.drift.push({ path: entry.path, expected: entry.appliedSha256, actual: currentSha });
      }
    }
    prepared.push({ entry, target, bytes, mode: Number.isInteger(entry.mode) ? entry.mode : null });
  }
  for (const item of prepared) {
    try {
      atomicWrite(item.target, item.bytes, item.mode);
      const restored = readFileSync(item.target);
      if (sha256(restored) !== item.entry.sha256 || (Number.isInteger(item.entry.bytes) && restored.length !== item.entry.bytes)) {
        throw new Error(`恢复后校验失败：${item.entry.path}`);
      }
    } catch (error) {
      report.errors.push({ code: "restore_failed", path: item.entry.path, message: String(error?.message || error) });
      return report;
    }
    report.restoredFiles.push(item.entry.path);
    report.verifiedFiles.push(item.entry.path);
  }
  report.ok = true;
  report.verified = true;
  report.restoredCount = report.restoredFiles.length;
  report.verifiedCount = report.verifiedFiles.length;
  return report;
}

function usageText() {
  return [
    "用法：",
    "  node scripts/normalize-workspace-identity.js --instance <dir> --workspaces <workspace.json> [--apply --backup <dir>]",
    "  node scripts/normalize-workspace-identity.js --rollback <backup-dir> [--instance <dir>]",
    "默认 dry-run（只读）；--apply 前必须停止实例且不得有 writer.lock；--rollback 逐字节恢复并校验。",
    "",
  ].join("\n");
}

export function parseArgs(argv = []) {
  const opts = { apply: false, instance: null, workspaces: null, backup: null, rollback: null, help: false };
  const errors = [];
  const readValue = (index, name) => {
    const value = argv[index + 1];
    if (value === undefined || value.startsWith("--")) {
      errors.push({ code: "missing_value", message: `${name} 需要参数` });
      return { value: null, nextIndex: index };
    }
    return { value, nextIndex: index + 1 };
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--apply") opts.apply = true;
    else if (arg === "--help" || arg === "-h") opts.help = true;
    else if (arg.startsWith("--instance=")) opts.instance = arg.slice("--instance=".length);
    else if (arg.startsWith("--workspaces=")) opts.workspaces = arg.slice("--workspaces=".length);
    else if (arg.startsWith("--backup=")) opts.backup = arg.slice("--backup=".length);
    else if (arg.startsWith("--rollback=")) opts.rollback = arg.slice("--rollback=".length);
    else if (arg === "--instance" || arg === "--workspaces" || arg === "--backup" || arg === "--rollback") {
      const { value, nextIndex } = readValue(i, arg);
      if (arg === "--instance") opts.instance = value;
      else if (arg === "--workspaces") opts.workspaces = value;
      else if (arg === "--backup") opts.backup = value;
      else opts.rollback = value;
      i = nextIndex;
    } else {
      errors.push({ code: "unknown_argument", message: `不认识的参数：${arg}` });
    }
  }
  if (!opts.rollback && !opts.help) {
    if (!opts.instance) errors.push({ code: "instance_required", message: "需要 --instance <实例目录>" });
    if (!opts.workspaces) errors.push({ code: "workspaces_required", message: "需要 --workspaces <workspace.json>" });
    if (opts.apply && !opts.backup) errors.push({ code: "backup_required", message: "--apply 必须同时提供 --backup <目录>" });
  }
  if (opts.rollback && opts.apply) errors.push({ code: "mode_conflict", message: "--apply 与 --rollback 不能同时使用" });
  return { opts, errors };
}

export function main(argv = process.argv.slice(2), io = { stdout: process.stdout, stderr: process.stderr }) {
  const { opts, errors } = parseArgs(argv);
  if (opts.help && !errors.length) {
    io.stdout.write(usageText());
    return 0;
  }
  if (errors.length) {
    io.stderr.write(usageText());
    io.stdout.write(`${JSON.stringify({
      version: WORKSPACE_IDENTITY_MIGRATION_VERSION,
      mode: opts.rollback ? "rollback" : (opts.apply ? "apply" : "dry-run"),
      ok: false,
      errors,
    }, null, 2)}\n`);
    return 2;
  }
  const report = opts.rollback
    ? rollbackWorkspaceIdentityMigration({ backupDir: opts.rollback, instanceDir: opts.instance || null })
    : runWorkspaceIdentityMigration({
      instanceDir: opts.instance,
      workspacesFile: opts.workspaces,
      apply: opts.apply,
      backupDir: opts.backup,
    });
  io.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  return report.ok ? 0 : 1;
}

const directRun = Boolean(process.argv[1]) && pathToFileURL(resolve(process.argv[1])).href === import.meta.url;
if (directRun) {
  process.exitCode = main();
}
