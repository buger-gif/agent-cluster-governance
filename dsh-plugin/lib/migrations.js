/**
 * migrations.js — 旧版（v2 根目录 LedgerStore）到 v3 实例布局的一次性迁移。
 *
 * 依据：docs/specs/proposed/0003 §5.2 / §12、docs/specs/contracts/storage-v3.md。
 *
 * 约束：
 * - 旧目录只读：迁移只 copy，不 rename / 不删除 / 不改写旧文件；
 * - 先校验后复制：旧 ledger 链、campaign/revision/result JSON 全部通过才动目标目录；
 * - 失败 fail-closed：旧目录原样保留，目标目录不落半成品，写 `migrations/legacy-v1.failed.json`；
 * - 幂等：成功后写 `migrations/legacy-v1.done.json`，重复调用返回 alreadyMigrated；
 * - 迁移不追加 ledger：ledger 逐字节复制，保证迁移前后 `head` 完全一致；
 * - 全同步、可注入 io/时钟，零第三方依赖，测试用真实临时目录 + 故障注入。
 */
import { randomBytes } from "node:crypto";
import { dirname, join, posix, resolve } from "node:path";
import {
  assertRevisionId, assertSafeId, assertSafeRelativePath, defaultIo,
} from "./commit-writer.js";
import { campaignSummary, sha256, verifyChain } from "./ledger.js";

export const MIGRATION_VERSION = 1;
export const MIGRATION_DONE = "legacy-v1.done.json";
export const MIGRATION_FAILED = "legacy-v1.failed.json";
export const LEGACY_INSTANCE_ID = "default";

/** 旧版 v2 根目录布局（只读）。 */
export function legacyLayout(stateDir) {
  const root = resolve(stateDir);
  return {
    root,
    ledgerPath: join(root, "ledger.jsonl"),
    statePath: join(root, "state.json"),
    campaignsDir: join(root, "campaigns"),
    blobsDir: join(root, "blobs", "sha256"),
    modelsPath: join(root, "models.json"),
    manualsDir: join(root, "manuals"),
    instancesDir: join(root, "instances"),
    sharedDir: join(root, "shared"),
    markerDir: join(root, "migrations"),
    donePath: join(root, "migrations", MIGRATION_DONE),
    failedPath: join(root, "migrations", MIGRATION_FAILED),
    destinationDir: join(root, "instances", LEGACY_INSTANCE_ID),
  };
}

function zeroCounts() {
  return { entries: 0, campaigns: 0, revisions: 0, results: 0, blobs: 0, models: 0, manuals: 0 };
}

function normalizeLogger(logger) {
  if (typeof logger === "function") return logger;
  if (logger && typeof logger === "object") {
    return (line) => {
      try {
        if (typeof logger.warn === "function") logger.warn(line);
        else if (typeof logger.info === "function") logger.info(line);
        else if (typeof logger.log === "function") logger.log(line);
      } catch {
        /* 日志失败不影响迁移 */
      }
    };
  }
  return () => {};
}

function isoFromNow(now) {
  if (typeof now !== "function") return new Date().toISOString();
  const value = now();
  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) throw new TypeError("now() 返回非法 Date");
    return value.toISOString();
  }
  if (typeof value === "number" && Number.isFinite(value)) return new Date(value).toISOString();
  if (typeof value === "string" && !Number.isNaN(new Date(value).getTime())) return new Date(value).toISOString();
  throw new TypeError("now() 必须返回 Date / 毫秒数 / ISO-8601 字符串");
}

function isPlainObject(value) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function ensureDir(io, dir, mode = 0o700) {
  io.mkdirSync(dir, { recursive: true, mode });
}

function writeAtomic(io, path, text, mode = 0o600) {
  ensureDir(io, dirname(path));
  const tmp = `${path}.tmp-${process.pid}-${randomBytes(4).toString("hex")}`;
  try {
    io.writeFileSync(tmp, text, { encoding: "utf8", mode });
    if (typeof io.chmodSync === "function") io.chmodSync(tmp, mode);
    io.renameSync(tmp, path);
  } catch (error) {
    try {
      io.rmSync(tmp, { force: true });
    } catch {
      /* 孤立 tmp 不掩盖原始错误 */
    }
    throw error;
  }
}

function readText(io, path) {
  try {
    return { ok: true, text: io.readFileSync(path, "utf8") };
  } catch (error) {
    return { ok: false, error: String(error?.message || error) };
  }
}

function readJson(io, path) {
  const read = readText(io, path);
  if (!read.ok) return read;
  try {
    return { ok: true, text: read.text, value: JSON.parse(read.text) };
  } catch (error) {
    return { ok: false, text: read.text, error: `JSON 解析失败：${String(error?.message || error)}` };
  }
}

function listDir(io, dir) {
  try {
    return { ok: true, entries: io.readdirSync(dir, { withFileTypes: true }) };
  } catch (error) {
    return { ok: false, error: String(error?.message || error) };
  }
}

function readStrictLedger(text) {
  if (text === "") return { ok: true, entries: [] };
  const parts = text.split("\n");
  if (text.endsWith("\n")) parts.pop();
  const entries = [];
  for (let i = 0; i < parts.length; i += 1) {
    const line = parts[i];
    if (line.trim() === "") return { ok: false, reason: "账本存在空行", line: i + 1 };
    let entry;
    try {
      entry = JSON.parse(line);
    } catch {
      return { ok: false, reason: "账本行不是合法 JSON", line: i + 1 };
    }
    if (!isPlainObject(entry)) return { ok: false, reason: "账本行必须是 JSON 对象", line: i + 1 };
    entries.push(entry);
  }
  return { ok: true, entries };
}

function readMarker(io, path) {
  if (!io.existsSync(path)) return { exists: false, ok: false, value: null };
  const read = readJson(io, path);
  if (!read.ok || !isPlainObject(read.value)) return { exists: true, ok: false, value: null };
  return { exists: true, ok: true, value: read.value };
}

function normalizeCounts(value) {
  const counts = zeroCounts();
  if (!isPlainObject(value)) return counts;
  for (const key of Object.keys(counts)) {
    const number = value[key];
    if (Number.isInteger(number) && number >= 0) counts[key] = number;
  }
  return counts;
}

/** 递归列出普通文件（相对 posix 路径）；遇到符号链接/设备文件直接报错。 */
function walkRegularFiles(io, baseDir, prefix = "") {
  const dir = prefix === "" ? baseDir : join(baseDir, ...prefix.split("/"));
  const listed = listDir(io, dir);
  if (!listed.ok) throw new Error(`目录不可读 ${dir}：${listed.error}`);
  const files = [];
  for (const entry of listed.entries) {
    const rel = prefix === "" ? entry.name : posix.join(prefix, entry.name);
    if (entry.isSymbolicLink()) throw new Error(`不接受符号链接：${rel}`);
    if (entry.isDirectory()) {
      files.push(...walkRegularFiles(io, baseDir, rel));
    } else if (entry.isFile()) {
      files.push(rel);
    } else {
      throw new Error(`不是普通文件：${rel}`);
    }
  }
  return files;
}

function destinationOccupied(io, destinationDir) {
  const ledgerPath = join(destinationDir, "ledger.jsonl");
  if (io.existsSync(ledgerPath)) {
    const read = readText(io, ledgerPath);
    if (!read.ok || read.text.length > 0) return "ledger.jsonl 非空";
  }
  if (io.existsSync(join(destinationDir, "quarantine.json"))) return "quarantine.json 存在";
  for (const sub of ["campaigns", "blobs/sha256", "leases"]) {
    const dir = join(destinationDir, ...sub.split("/"));
    if (!io.existsSync(dir)) continue;
    try {
      if (walkRegularFiles(io, dir).length > 0) return `${sub} 非空`;
    } catch {
      return `${sub} 不可读`;
    }
  }
  const statePath = join(destinationDir, "state.json");
  if (io.existsSync(statePath)) {
    const read = readJson(io, statePath);
    if (!read.ok) return "state.json 损坏";
    if (isPlainObject(read.value) && isPlainObject(read.value.campaigns) && Object.keys(read.value.campaigns).length > 0) {
      return "state.json 已有 campaign";
    }
  }
  return null;
}

function readLegacyCampaigns(io, layout) {
  const campaigns = [];
  const revisions = [];
  const results = [];
  if (!io.existsSync(layout.campaignsDir)) return { ok: true, campaigns, revisions, results };
  const listed = listDir(io, layout.campaignsDir);
  if (!listed.ok) return { ok: false, reason: "legacy_campaigns_unreadable", detail: listed.error };

  for (const entry of listed.entries) {
    const name = entry.name;
    if (name.startsWith(".")) continue; // .DS_Store 等隐藏文件忽略
    const full = join(layout.campaignsDir, name);
    if (entry.isSymbolicLink()) return { ok: false, reason: "legacy_symlink", detail: name };
    if (entry.isDirectory()) {
      let campaignId;
      try {
        campaignId = assertSafeId(name, "campaignId");
      } catch (error) {
        return { ok: false, reason: "legacy_id_invalid", detail: String(error?.message || error) };
      }
      const revisionsDir = join(full, "revisions");
      if (io.existsSync(revisionsDir)) {
        const files = listDir(io, revisionsDir);
        if (!files.ok) return { ok: false, reason: "legacy_revisions_unreadable", detail: campaignId };
        for (const file of files.entries) {
          if (!file.isFile() || !file.name.endsWith(".json")) {
            return { ok: false, reason: "legacy_revisions_unexpected_entry", detail: `${campaignId}/${file.name}` };
          }
          const executionRevision = file.name.slice(0, -5);
          try {
            assertRevisionId(executionRevision, "executionRevision");
          } catch (error) {
            return { ok: false, reason: "legacy_id_invalid", detail: String(error?.message || error) };
          }
          const read = readJson(io, join(revisionsDir, file.name));
          if (!read.ok) return { ok: false, reason: "legacy_revision_corrupt", detail: `${campaignId}/${file.name}` };
          revisions.push({
            campaignId,
            executionRevision,
            rel: posix.join("campaigns", campaignId, "revisions", file.name),
            text: read.text,
            value: read.value,
          });
        }
      }
      const resultsDir = join(full, "results");
      if (io.existsSync(resultsDir)) {
        const nodes = listDir(io, resultsDir);
        if (!nodes.ok) return { ok: false, reason: "legacy_results_unreadable", detail: campaignId };
        for (const node of nodes.entries) {
          if (!node.isDirectory()) {
            return { ok: false, reason: "legacy_results_unexpected_entry", detail: `${campaignId}/${node.name}` };
          }
          let nodeId;
          try {
            nodeId = assertSafeId(node.name, "nodeId");
          } catch (error) {
            return { ok: false, reason: "legacy_id_invalid", detail: String(error?.message || error) };
          }
          const attempts = listDir(io, join(resultsDir, node.name));
          if (!attempts.ok) return { ok: false, reason: "legacy_results_unreadable", detail: `${campaignId}/${nodeId}` };
          for (const attempt of attempts.entries) {
            if (!attempt.isFile() || !attempt.name.endsWith(".json")) {
              return { ok: false, reason: "legacy_results_unexpected_entry", detail: `${campaignId}/${nodeId}/${attempt.name}` };
            }
            const attemptId = attempt.name.slice(0, -5);
            try {
              assertSafeId(attemptId, "attemptId");
            } catch (error) {
              return { ok: false, reason: "legacy_id_invalid", detail: String(error?.message || error) };
            }
            const read = readJson(io, join(resultsDir, nodeId, attempt.name));
            if (!read.ok) return { ok: false, reason: "legacy_result_corrupt", detail: `${campaignId}/${nodeId}/${attempt.name}` };
            results.push({
              campaignId,
              nodeId,
              attemptId,
              rel: posix.join("campaigns", campaignId, "results", nodeId, attempt.name),
              text: read.text,
              value: read.value,
            });
          }
        }
      }
    } else if (entry.isFile() && name.endsWith(".json")) {
      let campaignId;
      try {
        campaignId = assertSafeId(name.slice(0, -5), "campaignId");
      } catch (error) {
        return { ok: false, reason: "legacy_id_invalid", detail: String(error?.message || error) };
      }
      const read = readJson(io, join(layout.campaignsDir, name));
      if (!read.ok || !isPlainObject(read.value)) {
        return { ok: false, reason: "legacy_campaign_corrupt", detail: name };
      }
      if (read.value.id !== undefined && read.value.id !== null && read.value.id !== campaignId) {
        return { ok: false, reason: "legacy_campaign_id_mismatch", detail: `${name}: ${read.value.id}` };
      }
      campaigns.push({
        campaignId,
        rel: posix.join("campaigns", name),
        text: read.text,
        value: { ...read.value, id: campaignId },
      });
    } else {
      return { ok: false, reason: "legacy_campaigns_unexpected_file", detail: name };
    }
  }
  return { ok: true, campaigns, revisions, results };
}

function readLegacyBlobs(io, layout) {
  const blobs = [];
  if (!io.existsSync(layout.blobsDir)) return { ok: true, blobs };
  const listed = listDir(io, layout.blobsDir);
  if (!listed.ok) return { ok: false, reason: "legacy_blobs_unreadable", detail: listed.error };
  for (const entry of listed.entries) {
    if (entry.name.startsWith(".")) continue;
    if (!entry.isFile() || !/^[0-9a-f]{64}\.json$/.test(entry.name)) {
      return { ok: false, reason: "legacy_blob_invalid", detail: entry.name };
    }
    const read = readText(io, join(layout.blobsDir, entry.name));
    if (!read.ok) return { ok: false, reason: "legacy_blob_unreadable", detail: entry.name };
    const hash = entry.name.slice(0, -5);
    if (sha256(read.text) !== hash) {
      return { ok: false, reason: "legacy_blob_hash_mismatch", detail: entry.name };
    }
    blobs.push({ hash, rel: posix.join("blobs", "sha256", entry.name), text: read.text });
  }
  return { ok: true, blobs };
}

function readLegacyManuals(io, layout) {
  if (!io.existsSync(layout.manualsDir)) return { ok: true, manuals: [] };
  try {
    const rels = walkRegularFiles(io, layout.manualsDir);
    const manuals = [];
    for (const rel of rels) {
      if (rel.startsWith(".")) continue;
      const read = readText(io, join(layout.manualsDir, ...rel.split("/")));
      if (!read.ok) return { ok: false, reason: "legacy_manual_unreadable", detail: rel };
      manuals.push({ rel: posix.join("shared", "manuals", rel), text: read.text });
    }
    return { ok: true, manuals };
  } catch (error) {
    return { ok: false, reason: "legacy_manuals_invalid", detail: String(error?.message || error) };
  }
}

function sharedConflict(io, stateDir, models, manuals) {
  if (models) {
    const dest = join(stateDir, "shared", "models.json");
    if (io.existsSync(dest)) {
      const read = readText(io, dest);
      if (!read.ok || read.text !== models.text) return "shared/models.json 已存在且内容不同";
    }
  }
  for (const manual of manuals || []) {
    const dest = join(stateDir, ...manual.rel.split("/"));
    if (io.existsSync(dest)) {
      const read = readText(io, dest);
      if (!read.ok || read.text !== manual.text) return `${manual.rel} 已存在且内容不同`;
    }
  }
  return null;
}

function looksAlreadyMigrated(io, layout, legacyLedgerText, legacyHead, campaignCount, entryCount) {
  if (legacyLedgerText === null) return false;
  const destLedger = join(layout.destinationDir, "ledger.jsonl");
  if (!io.existsSync(destLedger)) return false;
  const read = readText(io, destLedger);
  if (!read.ok || read.text !== legacyLedgerText) return false;
  const destState = readJson(io, join(layout.destinationDir, "state.json"));
  if (!destState.ok || !isPlainObject(destState.value)) return false;
  if (destState.value.head !== legacyHead || destState.value.seq !== entryCount) return false;
  const destCampaigns = isPlainObject(destState.value.campaigns) ? Object.keys(destState.value.campaigns).length : -1;
  if (destCampaigns !== campaignCount) return false;
  const campaignsDir = join(layout.destinationDir, "campaigns");
  if (!io.existsSync(campaignsDir)) return campaignCount === 0;
  try {
    const files = io.readdirSync(campaignsDir, { withFileTypes: true })
      .filter((entry) => entry.isFile() && entry.name.endsWith(".json")).length;
    return files === campaignCount;
  } catch {
    return false;
  }
}

/**
 * 执行（或确认）旧版布局 → v3 `instances/default` 的迁移。
 *
 * @param {object} options
 * @param {string} options.stateDir 根目录（旧文件在其下，新实例在其 `instances/default`）
 * @param {object} [options.io] node:fs 兼容方法集合，可只覆盖部分方法
 * @param {() => (Date|number|string)} [options.now]
 * @param {Function|object} [options.logger]
 * @returns {object} `{ok, migrated, alreadyMigrated, reason, instanceDir, head, seq, counts, legacy, detail}`
 */
export function migrateLegacyState(options = {}) {
  const { stateDir, io: injectedIo, now, logger } = options;
  if (typeof stateDir !== "string" || stateDir.trim() === "") {
    throw new TypeError("migrateLegacyState({ stateDir }) 必须是非空字符串");
  }
  if (injectedIo !== undefined && (injectedIo === null || typeof injectedIo !== "object")) {
    throw new TypeError("migrateLegacyState({ io }) 必须是对象");
  }
  if (now !== undefined && typeof now !== "function") {
    throw new TypeError("migrateLegacyState({ now }) 必须是函数");
  }
  const io = { ...defaultIo(), ...(injectedIo || {}) };
  const log = normalizeLogger(logger);
  const layout = legacyLayout(stateDir);
  const at = isoFromNow(now);
  const empty = () => ({
    ok: true,
    migrated: false,
    alreadyMigrated: false,
    reason: null,
    instanceDir: null,
    head: null,
    seq: 0,
    counts: zeroCounts(),
    legacy: null,
    detail: null,
  });

  const done = readMarker(io, layout.donePath);
  if (done.exists && !done.ok) {
    return {
      ...empty(),
      ok: false,
      reason: "migration_marker_corrupt",
      detail: layout.donePath,
      instanceDir: layout.destinationDir,
    };
  }
  if (done.ok) {
    const marker = done.value;
    return {
      ...empty(),
      ok: true,
      alreadyMigrated: true,
      reason: "already_migrated",
      instanceDir: layout.destinationDir,
      head: typeof marker.head === "string" ? marker.head : null,
      seq: Number.isInteger(marker.seq) ? marker.seq : 0,
      counts: normalizeCounts(marker.counts),
      legacy: isPlainObject(marker.legacy) ? marker.legacy : null,
    };
  }

  if (!io.existsSync(layout.root)) {
    return { ...empty(), ok: false, reason: "state_dir_missing", instanceDir: null };
  }

  const legacy = {
    ledger: io.existsSync(layout.ledgerPath),
    state: io.existsSync(layout.statePath),
    campaigns: io.existsSync(layout.campaignsDir),
    blobs: io.existsSync(layout.blobsDir),
    models: io.existsSync(layout.modelsPath),
    manuals: io.existsSync(layout.manualsDir),
  };

  const fail = (reason, detail = null, extra = {}) => {
    const payload = {
      version: MIGRATION_VERSION,
      kind: "legacy-v1",
      ok: false,
      reason,
      at,
      detail,
      legacy,
    };
    try {
      ensureDir(io, layout.markerDir);
      writeAtomic(io, layout.failedPath, `${JSON.stringify(payload, null, 2)}\n`);
    } catch (error) {
      log(`[migrations] 写失败 marker 失败：${String(error?.message || error)}`);
    }
    return { ...empty(), ok: false, reason, detail, legacy, ...extra };
  };

  if (!Object.values(legacy).some(Boolean)) {
    return { ...empty(), ok: true, reason: "no_legacy", legacy };
  }

  // 1) 只读校验旧 ledger：坏链/损坏只写失败 marker，不动旧目录与目标目录。
  let entries = [];
  let legacyLedgerText = null;
  let legacyHead = "";
  if (legacy.ledger) {
    const read = readText(io, layout.ledgerPath);
    if (!read.ok) return fail("legacy_ledger_unreadable", read.error, { instanceDir: null });
    legacyLedgerText = read.text;
    const parsed = readStrictLedger(legacyLedgerText);
    if (!parsed.ok) return fail("legacy_ledger_corrupt", parsed, { instanceDir: null });
    const chain = verifyChain(parsed.entries);
    if (!chain.ok) return fail("legacy_chain_invalid", chain, { instanceDir: null });
    entries = parsed.entries;
    legacyHead = chain.head;
  }

  // 2) 只读校验旧 state / campaigns / revisions / results / blobs / manuals / models。
  let legacyState = null;
  if (legacy.state) {
    const read = readJson(io, layout.statePath);
    if (!read.ok || !isPlainObject(read.value)) {
      return fail("legacy_state_corrupt", read.error || "state.json 必须是 JSON 对象", { instanceDir: null });
    }
    legacyState = read.value;
  }

  const campaigns = readLegacyCampaigns(io, layout);
  if (!campaigns.ok) return fail(campaigns.reason, campaigns.detail, { instanceDir: null });
  const blobs = readLegacyBlobs(io, layout);
  if (!blobs.ok) return fail(blobs.reason, blobs.detail, { instanceDir: null });
  const manuals = readLegacyManuals(io, layout);
  if (!manuals.ok) return fail(manuals.reason, manuals.detail, { instanceDir: null });

  let models = null;
  if (legacy.models) {
    const read = readJson(io, layout.modelsPath);
    if (!read.ok) return fail("legacy_models_corrupt", read.error || "models.json 不是合法 JSON", { instanceDir: null });
    models = { rel: posix.join("shared", "models.json"), text: read.text, value: read.value };
  }

  // 3) 目标目录占用检查；若内容与旧端完全一致，视为“已完成但 marker 丢失”。
  const campaignsMap = {};
  for (const campaign of campaigns.campaigns) {
    campaignsMap[campaign.campaignId] = campaignSummary(campaign.value);
  }
  if (isPlainObject(legacyState?.campaigns)) {
    for (const [campaignId, summary] of Object.entries(legacyState.campaigns)) {
      if (campaignsMap[campaignId]) continue;
      try {
        assertSafeId(campaignId, "campaignId");
      } catch (error) {
        return fail("legacy_id_invalid", String(error?.message || error), { instanceDir: null });
      }
      if (!isPlainObject(summary)) {
        return fail("legacy_state_corrupt", `campaign ${campaignId} 摘要不是对象`, { instanceDir: null });
      }
      campaignsMap[campaignId] = summary;
    }
  }
  const stateDoc = {
    version: 3,
    instanceId: LEGACY_INSTANCE_ID,
    campaigns: campaignsMap,
    updatedAt: at,
    head: legacyHead,
    seq: entries.length,
  };

  if (io.existsSync(layout.destinationDir)) {
    const occupied = destinationOccupied(io, layout.destinationDir);
    if (occupied) {
      if (looksAlreadyMigrated(io, layout, legacyLedgerText, legacyHead, campaigns.campaigns.length, entries.length)) {
        const marker = {
          version: MIGRATION_VERSION,
          kind: "legacy-v1",
          ok: true,
          at,
          instanceId: LEGACY_INSTANCE_ID,
          head: legacyHead,
          seq: entries.length,
          counts: {
            entries: entries.length,
            campaigns: campaigns.campaigns.length,
            revisions: campaigns.revisions.length,
            results: campaigns.results.length,
            blobs: blobs.blobs.length,
            models: models ? 1 : 0,
            manuals: manuals.manuals.length,
          },
          legacy,
          recoveredFrom: "destination_matches_legacy",
        };
        try {
          ensureDir(io, layout.markerDir);
          writeAtomic(io, layout.donePath, `${JSON.stringify(marker, null, 2)}\n`);
        } catch (error) {
          log(`[migrations] 补写 done marker 失败：${String(error?.message || error)}`);
        }
        return {
          ...empty(),
          ok: true,
          alreadyMigrated: true,
          reason: "already_migrated",
          instanceDir: layout.destinationDir,
          head: legacyHead,
          seq: entries.length,
          counts: marker.counts,
          legacy,
        };
      }
      return fail("destination_not_empty", occupied, { instanceDir: layout.destinationDir });
    }
  }

  const sharedIssue = sharedConflict(io, layout.root, models, manuals.manuals);
  if (sharedIssue) {
    return fail("shared_conflict", sharedIssue, { instanceDir: layout.destinationDir });
  }

  // 4) 先复制到临时目录，成功后再整体 rename，避免目标目录落半成品。
  const tempDir = join(layout.instancesDir, `.migration-${process.pid}-${randomBytes(4).toString("hex")}`);
  const cleanupTemp = () => {
    try {
      io.rmSync(tempDir, { recursive: true, force: true });
    } catch (error) {
      log(`[migrations] 清理临时目录失败 ${tempDir}：${String(error?.message || error)}`);
    }
  };

  const counts = {
    entries: entries.length,
    campaigns: campaigns.campaigns.length,
    revisions: campaigns.revisions.length,
    results: campaigns.results.length,
    blobs: blobs.blobs.length,
    models: models ? 1 : 0,
    manuals: manuals.manuals.length,
  };

  try {
    ensureDir(io, layout.instancesDir);
    ensureDir(io, tempDir);
    // 顺序与 commit-writer 一致：不可变 revision/result/blob → campaign 投影 → ledger → state。
    for (const revision of campaigns.revisions) {
      assertSafeRelativePath(revision.rel, "revision.path");
      writeAtomic(io, join(tempDir, ...revision.rel.split("/")), revision.text);
    }
    for (const result of campaigns.results) {
      assertSafeRelativePath(result.rel, "result.path");
      writeAtomic(io, join(tempDir, ...result.rel.split("/")), result.text);
    }
    for (const blob of blobs.blobs) {
      assertSafeRelativePath(blob.rel, "blob.path");
      writeAtomic(io, join(tempDir, ...blob.rel.split("/")), blob.text);
    }
    for (const campaign of campaigns.campaigns) {
      assertSafeRelativePath(campaign.rel, "campaign.path");
      writeAtomic(io, join(tempDir, ...campaign.rel.split("/")), campaign.text);
    }
    if (legacyLedgerText !== null) {
      writeAtomic(io, join(tempDir, "ledger.jsonl"), legacyLedgerText);
    }
    writeAtomic(io, join(tempDir, "state.json"), `${JSON.stringify(stateDoc, null, 2)}\n`);

    // 5) 目标目录若只是空脚手架，先清掉再整体落位；绝不动非空目标。
    if (io.existsSync(layout.destinationDir)) {
      const occupied = destinationOccupied(io, layout.destinationDir);
      if (occupied) {
        cleanupTemp();
        return fail("destination_not_empty", occupied, { instanceDir: layout.destinationDir });
      }
      io.rmSync(layout.destinationDir, { recursive: true, force: true });
    }
    try {
      io.renameSync(tempDir, layout.destinationDir);
    } catch (error) {
      cleanupTemp();
      return fail("destination_rename_failed", String(error?.message || error), { instanceDir: layout.destinationDir });
    }

    // 6) 共享只读资源（models/manuals）复制到 <stateDir>/shared；实例目录不含这些。
    try {
      if (models) {
        const dest = join(layout.root, ...models.rel.split("/"));
        if (!io.existsSync(dest)) {
          ensureDir(io, dirname(dest));
          writeAtomic(io, dest, models.text);
        }
      }
      for (const manual of manuals.manuals) {
        const dest = join(layout.root, ...manual.rel.split("/"));
        if (!io.existsSync(dest)) {
          ensureDir(io, dirname(dest));
          writeAtomic(io, dest, manual.text);
        }
      }
    } catch (error) {
      // 实例目录已经落位且 ledger 完整；共享资源缺失不破坏事实源，记日志并让下次补。
      log(`[migrations] 共享资源复制失败：${String(error?.message || error)}`);
    }

    const marker = {
      version: MIGRATION_VERSION,
      kind: "legacy-v1",
      ok: true,
      at,
      instanceId: LEGACY_INSTANCE_ID,
      head: legacyHead,
      seq: entries.length,
      counts,
      legacy,
    };
    try {
      ensureDir(io, layout.markerDir);
      writeAtomic(io, layout.donePath, `${JSON.stringify(marker, null, 2)}\n`);
    } catch (error) {
      log(`[migrations] 写 done marker 失败：${String(error?.message || error)}`);
      return {
        ...empty(),
        ok: false,
        migrated: true,
        reason: "marker_write_failed",
        instanceDir: layout.destinationDir,
        head: legacyHead,
        seq: entries.length,
        counts,
        legacy,
        detail: String(error?.message || error),
      };
    }

    return {
      ...empty(),
      ok: true,
      migrated: true,
      alreadyMigrated: false,
      reason: null,
      instanceDir: layout.destinationDir,
      head: legacyHead,
      seq: entries.length,
      counts,
      legacy,
    };
  } catch (error) {
    cleanupTemp();
    return fail("copy_failed", String(error?.message || error), { instanceDir: layout.destinationDir });
  }
}
