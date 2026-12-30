/**
 * skill-install.js — 随插件安装/清理用户可见 skill，各自拥有独立目录、reference 与所有权标记。
 *
 * 两个 skill：
 *   - agent-cluster：项目负责人治理/角色手册；沿用 `<stateDir>/skill-owner.json` 兼容旧升级路径；
 *   - prompt-craft：提示词/技能编写与盲测；使用 `<stateDir>/skill-owner-prompt-craft.json`。
 *
 * 所有权规则（防 DSH HMR 双实例互删，且不覆盖本地修改）：
 *   - SKILL.md 与 reference 文件分别记 digest；相同内容共享 claim，不抢主归属；
 *   - 同实例/共享 claim 且有旧 digest 的旧版本文件可升级覆盖；本地手改或其它实例管理时拒绝/保留；
 *   - 旧版 marker 没有逐文件 digest 时，先备份再接管，保留用户手改；
 *   - 卸载只移除未改副本；本地修改的 SKILL.md 或 reference 保留原样。
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const CLUSTER_SKILL_NAME = "agent-cluster";
export const PROMPT_CRAFT_SKILL_NAME = "prompt-craft";
export const SKILL_NAMES = Object.freeze([CLUSTER_SKILL_NAME, PROMPT_CRAFT_SKILL_NAME]);
const PLUGIN_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function normalizeSkillName(skill) {
  const name = typeof skill === "string" && skill ? skill : CLUSTER_SKILL_NAME;
  if (!SKILL_NAMES.includes(name)) throw new Error(`未知 skill：${name}`);
  return name;
}

export function bundledSkillPath(skill = CLUSTER_SKILL_NAME) {
  return path.join(PLUGIN_ROOT, "skill", normalizeSkillName(skill), "SKILL.md");
}

function markerFileName(name) {
  return name === CLUSTER_SKILL_NAME ? "skill-owner.json" : `skill-owner-${name}.json`;
}

/** 稳定的技能安装路径；marker 落在实例状态目录，用于判断「这次安装是否仍归本次 apply 所有」。 */
export function skillPaths({ home = null, stateDir = null, skill = CLUSTER_SKILL_NAME } = {}) {
  const name = normalizeSkillName(skill);
  const root = home || process.env.DSH_HOME || path.join(homedir(), ".dsh");
  const state = stateDir || path.join(root, "storages", "agent-cluster");
  const dir = path.join(root, "skills", name);
  return {
    skill: name,
    file: path.join(dir, "SKILL.md"),
    dir,
    referenceDir: path.join(dir, "reference"),
    marker: path.join(state, markerFileName(name)),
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

function readSkillSource(name) {
  const sourceDir = path.join(PLUGIN_ROOT, "skill", name);
  const mainPath = path.join(sourceDir, "SKILL.md");
  if (!existsSync(mainPath)) return null;
  const content = readFileSync(mainPath, "utf8");
  const references = [];
  const refDir = path.join(sourceDir, "reference");
  if (existsSync(refDir)) {
    for (const refName of readdirSync(refDir).sort()) {
      if (!refName.endsWith(".md")) continue;
      const rel = `reference/${refName}`;
      const refContent = readFileSync(path.join(refDir, refName), "utf8");
      references.push({ rel, content: refContent, digest: sha256(refContent) });
    }
  }
  return { content, digest: sha256(content), references };
}

function installMainFile({
  paths, content, previous, markerPresent, corruptMarker, previousOwner, claims, instanceId, log,
}) {
  if (!existsSync(paths.file)) {
    writeFileSync(paths.file, content, "utf8");
    return { ok: true, wroteFile: true };
  }
  const current = readFileSync(paths.file, "utf8");
  if (current === content) return { ok: true, wroteFile: false };
  const currentDigest = sha256(current);
  const sameInstance = previousOwner === instanceId
    || claims.some((claim) => claim.instanceId === instanceId);
  const previousDigest = typeof previous?.digest === "string" ? previous.digest : null;
  // 无归属标记 = 早期版本装下的副本（没有 marker）：无法证明被本地改过，先备份再接管。
  const unowned = previousOwner === null && (!markerPresent || corruptMarker);
  const untouchedSinceInstall = sameInstance && previousDigest !== null && currentDigest === previousDigest;
  if (!untouchedSinceInstall && !unowned) {
    const reason = previousOwner && !sameInstance
      ? `skill 由另一个实例（${previousOwner}）管理，未覆盖`
      : "skill 已被本地修改，未覆盖";
    log(`技能 ${paths.skill}：${reason}`);
    return { ok: false, reason, path: paths.file, markerPath: paths.marker };
  }
  if (unowned) {
    const backup = `${paths.file}.bak-${Date.now()}`;
    writeFileSync(backup, current, "utf8");
    log(`技能 ${paths.skill}：旧副本无归属标记，已备份到 ${backup} 并接管`);
  }
  writeFileSync(paths.file, content, "utf8");
  return { ok: true, wroteFile: true };
}

function syncReferenceFiles({ paths, references, previous, log }) {
  const previousFiles = previous && typeof previous.files === "object" && previous.files ? previous.files : null;
  const files = previousFiles ? { ...previousFiles } : {};
  const skipped = [];
  let wrote = false;
  for (const ref of references) {
    const target = path.join(paths.dir, ref.rel);
    mkdirSync(path.dirname(target), { recursive: true });
    if (!existsSync(target)) {
      writeFileSync(target, ref.content, "utf8");
      files[ref.rel] = ref.digest;
      wrote = true;
      continue;
    }
    const current = readFileSync(target, "utf8");
    if (current === ref.content) {
      files[ref.rel] = ref.digest;
      continue;
    }
    const previousDigest = previousFiles && typeof previousFiles[ref.rel] === "string"
      ? previousFiles[ref.rel]
      : null;
    if (previousDigest !== null) {
      if (sha256(current) === previousDigest) {
        writeFileSync(target, ref.content, "utf8");
        files[ref.rel] = ref.digest;
        wrote = true;
      } else {
        log(`技能 ${paths.skill} reference 已被本地修改，未覆盖：${ref.rel}`);
        files[ref.rel] = previousDigest;
        skipped.push(ref.rel);
      }
      continue;
    }
    // 旧版 marker 没有逐文件 digest，或目标来自无主旧副本：先备份再接管，保留用户手改。
    const backup = `${target}.bak-${Date.now()}`;
    writeFileSync(backup, current, "utf8");
    log(`技能 ${paths.skill} reference 无旧 digest，已备份到 ${backup} 并接管：${ref.rel}`);
    writeFileSync(target, ref.content, "utf8");
    files[ref.rel] = ref.digest;
    wrote = true;
  }
  return { files, wrote, skipped };
}

function pruneStaleReferences({ paths, sourceRels, previous, files, log }) {
  const previousFiles = previous && typeof previous.files === "object" && previous.files ? previous.files : null;
  if (!previousFiles) return { files, removed: 0 };
  const keep = new Set(sourceRels);
  let removed = 0;
  for (const rel of Object.keys(previousFiles)) {
    if (rel === "SKILL.md" || keep.has(rel) || !rel.startsWith("reference/")) continue;
    const target = path.join(paths.dir, rel);
    if (!existsSync(target)) {
      delete files[rel];
      continue;
    }
    if (sha256(readFileSync(target, "utf8")) !== previousFiles[rel]) continue;
    rmSync(target, { force: true });
    delete files[rel];
    removed += 1;
    log(`技能 ${paths.skill}：已清理源中移除且未改的 ${rel}`);
  }
  return { files, removed };
}

function installOneSkill({
  log = () => {},
  home = null,
  stateDir = null,
  instanceId = "default",
  applyId = null,
  skill = CLUSTER_SKILL_NAME,
} = {}) {
  const name = normalizeSkillName(skill);
  const source = readSkillSource(name);
  if (!source) return { ok: false, reason: "skill 源文件不存在" };
  const paths = skillPaths({ home, stateDir, skill: name });
  mkdirSync(paths.dir, { recursive: true });

  const markerPresent = existsSync(paths.marker);
  const previous = readJson(paths.marker);
  const corruptMarker = markerPresent && !previous;
  const previousOwner = typeof previous?.instanceId === "string" ? previous.instanceId : null;
  const previousApplyId = typeof previous?.applyId === "string" ? previous.applyId : null;
  let claims = skillClaimsOf(previous);

  const main = installMainFile({
    paths, content: source.content, previous, markerPresent, corruptMarker, previousOwner, claims, instanceId, log,
  });
  if (!main.ok) return main;

  const synced = syncReferenceFiles({ paths, references: source.references, previous, log });
  const pruned = pruneStaleReferences({
    paths,
    sourceRels: source.references.map((ref) => ref.rel),
    previous,
    files: synced.files,
    log,
  });

  const now = new Date().toISOString();
  claims = claims.filter((claim) => claim.instanceId !== instanceId);
  claims.push({ instanceId, applyId: typeof applyId === "string" ? applyId : null, installedAt: now });
  const primary = claims.find((claim) => claim.instanceId === previousOwner && claim.applyId === previousApplyId)
    || claims.find((claim) => claim.instanceId === instanceId)
    || claims[0];
  const files = { ...pruned.files, "SKILL.md": source.digest };
  writeJson(paths.marker, {
    version: 2,
    skill: name,
    instanceId: primary.instanceId,
    applyId: primary.applyId,
    digest: source.digest,
    path: paths.file,
    installedAt: primary.installedAt || now,
    claims,
    files,
  });
  const references = Object.fromEntries(Object.entries(pruned.files).filter(([rel]) => rel !== "SKILL.md"));
  return {
    ok: true,
    skill: name,
    name,
    path: paths.file,
    markerPath: paths.marker,
    digest: source.digest,
    installed: main.wroteFile || synced.wrote,
    references,
    skippedReferences: synced.skipped,
    removedReferences: pruned.removed,
  };
}

/** 安装单个 skill（缺省 agent-cluster，保持旧调用兼容）。 */
export function installSkill(input = {}) {
  try {
    return installOneSkill(input);
  } catch (error) {
    const log = typeof input?.log === "function" ? input.log : () => {};
    log(`skill 安装失败：${String(error?.message || error)}`);
    return { ok: false, reason: String(error?.message || error) };
  }
}

/** 安装插件携带的全部用户可见 skill；同时返回 agent-cluster 兼容字段与 skills 列表。 */
export function installSkills({
  log = () => {},
  home = null,
  stateDir = null,
  instanceId = "default",
  applyId = null,
  skills = SKILL_NAMES,
} = {}) {
  const results = [...skills].map((skill) => installSkill({
    log, home, stateDir, instanceId, applyId, skill,
  }));
  const primary = results.find((result) => result.skill === CLUSTER_SKILL_NAME) || results[0] || null;
  return { ok: results.every((result) => result.ok), skill: primary, skills: results };
}

function cleanupExpectedDigests({ name, marker }) {
  const tracked = marker && typeof marker.files === "object" && marker.files ? { ...marker.files } : {};
  const source = readSkillSource(name);
  if (source) {
    for (const ref of source.references) {
      if (!(ref.rel in tracked)) tracked[ref.rel] = ref.digest;
    }
  }
  return tracked;
}

function cleanupReferences({ dir, tracked }) {
  const preserved = [];
  let removed = 0;
  for (const [rel, expected] of Object.entries(tracked)) {
    if (rel === "SKILL.md" || !rel.startsWith("reference/")) continue;
    const target = path.join(dir, rel);
    if (!existsSync(target)) continue;
    if (typeof expected === "string" && sha256(readFileSync(target, "utf8")) === expected) {
      rmSync(target, { force: true });
      removed += 1;
    } else {
      preserved.push(rel);
    }
  }
  const refDir = path.join(dir, "reference");
  try {
    if (existsSync(refDir) && readdirSync(refDir).length === 0) rmdirSync(refDir);
  } catch {
    /* 目录非空或已被删除都不影响 */
  }
  return { preserved, removed };
}

function removeEmptyDir(dir) {
  try {
    if (existsSync(dir) && readdirSync(dir).length === 0) rmdirSync(dir);
  } catch {
    /* 目录非空或已被删除都不影响 */
  }
}

/**
 * 卸载时清理本次 apply 的 claim：文件未改且无其它实例 claim 才删；共享时只移除自己的 claim。
 * 返回结构化结果，绝不抛错（由调用方做失败隔离）。
 */
export function cleanupInstalledSkill({
  skill = null, stateDir = null, instanceId = "default", applyId = null, log = () => {},
} = {}) {
  if (!skill?.ok || !skill.path || !skill.markerPath) {
    return { ok: true, removed: false, reason: "not_installed_by_this_apply" };
  }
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
        log("技能已被本地修改，卸载时保留");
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
      log("技能仍被其它实例共用，卸载只移除本次 claim");
      return { ok: true, removed: false, reason: "shared_by_other_instance" };
    }

    const dir = path.dirname(skill.path);
    const skillName = typeof marker.skill === "string"
      ? marker.skill
      : (typeof skill.skill === "string" ? skill.skill : path.basename(dir));
    const tracked = cleanupExpectedDigests({ name: skillName, marker });
    if (existsSync(skill.path)) rmSync(skill.path, { force: true });
    const refCleanup = cleanupReferences({ dir, tracked });
    removeEmptyDir(dir);
    if (refCleanup.preserved.length > 0) {
      const leftoverFiles = {};
      for (const rel of refCleanup.preserved) if (tracked[rel]) leftoverFiles[rel] = tracked[rel];
      writeJson(skill.markerPath, {
        ...marker,
        version: 2,
        instanceId: null,
        applyId: null,
        digest: null,
        path: skill.path,
        claims: [],
        files: leftoverFiles,
      });
      log("技能部分 reference 已被本地修改，卸载时保留");
      return { ok: true, removed: false, reason: "locally_modified", preserved: refCleanup.preserved };
    }
    rmSync(skill.markerPath, { force: true });
    log("技能已随插件卸载清理");
    return { ok: true, removed: true, removedReferences: refCleanup.removed };
  } catch (error) {
    log(`skill 清理失败：${String(error?.message || error)}`);
    return { ok: false, removed: false, reason: String(error?.message || error) };
  }
}
