import assert from "node:assert/strict";
import {
  existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync,
} from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { CommitWriter } from "../lib/commit-writer.js";
import { entryHash } from "../lib/ledger.js";
import { MIGRATION_DONE, MIGRATION_FAILED, migrateLegacyState } from "../lib/migrations.js";
import { makeTmpState } from "./helpers/tmp-state.mjs";

const FIXED = "2026-01-01T00:00:00.000Z";
const NOW = () => new Date(FIXED);

async function withState(fn) {
  const tmp = makeTmpState({ prefix: "agent-cluster-migrations-" });
  try {
    await fn(tmp.dir);
  } finally {
    tmp.cleanup();
  }
}

function legacyEntry(seq, prevHash, payload = {}) {
  const entry = {
    seq,
    at: `2026-01-0${seq}T00:00:00.000Z`,
    kind: "campaign.updated",
    campaignId: "c1",
    payload,
    prevHash,
  };
  entry.hash = entryHash(entry);
  return entry;
}

function writeLegacyLedger(dir, entries) {
  writeFileSync(join(dir, "ledger.jsonl"), entries.map((entry) => `${JSON.stringify(entry)}\n`).join(""));
}

/**
 * 旧版根目录夹具：ledger + state.json + campaigns/{c1.json,c1/revisions,c1/results}
 * + models.json + manuals/role/guide.md。
 */
function seedLegacy(dir, options = {}) {
  const {
    ledger = true, state = true, campaign = true, models = true, manuals = true,
  } = options;
  mkdirSync(dir, { recursive: true });
  const entries = [];
  if (ledger) {
    const first = legacyEntry(1, "", { note: "one" });
    const second = legacyEntry(2, first.hash, { note: "two" });
    entries.push(first, second);
    writeLegacyLedger(dir, entries);
  }
  if (campaign) {
    mkdirSync(join(dir, "campaigns", "c1", "revisions"), { recursive: true });
    mkdirSync(join(dir, "campaigns", "c1", "results", "n1"), { recursive: true });
    writeFileSync(join(dir, "campaigns", "c1.json"), `${JSON.stringify({
      id: "c1",
      objective: "legacy objective",
      status: "done",
      nodes: [{ id: "n1", status: "done" }],
      units: [{ id: "u1", status: "accepted" }],
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-02T00:00:00.000Z",
    }, null, 2)}\n`);
    writeFileSync(join(dir, "campaigns", "c1", "revisions", "er_abc.json"), `${JSON.stringify({ id: "er_abc", campaignId: "c1" })}\n`);
    writeFileSync(join(dir, "campaigns", "c1", "results", "n1", "a1.json"), `${JSON.stringify({ ok: true })}\n`);
  }
  if (state) {
    writeFileSync(join(dir, "state.json"), `${JSON.stringify({
      version: 2,
      head: entries.at(-1)?.hash || "",
      campaigns: { c1: { id: "c1", status: "done" } },
    }, null, 2)}\n`);
  }
  if (models) {
    writeFileSync(join(dir, "models.json"), `${JSON.stringify([{ provider: "p", model: "m" }], null, 2)}\n`);
  }
  if (manuals) {
    mkdirSync(join(dir, "manuals", "role"), { recursive: true });
    writeFileSync(join(dir, "manuals", "role", "guide.md"), "# guide\n");
  }
  return { entries, head: entries.at(-1)?.hash || "" };
}

function destDir(dir) {
  return join(dir, "instances", "default");
}

function readJson(path) {
  return JSON.parse(readFileSync(path, "utf8"));
}

test("migrations: 无旧版文件 → no_legacy 且不创建 instances/migrations", async () => {
  await withState((dir) => {
    const result = migrateLegacyState({ stateDir: dir, now: NOW });
    assert.equal(result.ok, true);
    assert.equal(result.migrated, false);
    assert.equal(result.alreadyMigrated, false);
    assert.equal(result.reason, "no_legacy");
    assert.equal(result.instanceDir, null);
    assert.equal(existsSync(join(dir, "instances")), false);
    assert.equal(existsSync(join(dir, "migrations")), false);
  });
});

test("migrations: 成功迁移后 ledger 逐字节一致、head 不变、state/投影/共享资源齐全", async () => {
  await withState((dir) => {
    const seed = seedLegacy(dir);
    const legacyLedger = readFileSync(join(dir, "ledger.jsonl"), "utf8");
    const legacyCampaign = readFileSync(join(dir, "campaigns", "c1.json"), "utf8");

    const result = migrateLegacyState({ stateDir: dir, now: NOW });
    assert.equal(result.ok, true);
    assert.equal(result.migrated, true);
    assert.equal(result.alreadyMigrated, false);
    assert.equal(result.head, seed.head);
    assert.equal(result.seq, 2);
    assert.deepEqual(result.counts, {
      entries: 2, campaigns: 1, revisions: 1, results: 1, blobs: 0, models: 1, manuals: 1,
    });

    const dest = destDir(dir);
    assert.equal(readFileSync(join(dest, "ledger.jsonl"), "utf8"), legacyLedger);
    assert.equal(readFileSync(join(dest, "campaigns", "c1.json"), "utf8"), legacyCampaign);
    assert.ok(existsSync(join(dest, "campaigns", "c1", "revisions", "er_abc.json")));
    assert.ok(existsSync(join(dest, "campaigns", "c1", "results", "n1", "a1.json")));
    assert.ok(existsSync(join(dest, "state.json")));
    assert.ok(existsSync(join(dir, "shared", "models.json")));
    assert.equal(readFileSync(join(dir, "shared", "manuals", "role", "guide.md"), "utf8"), "# guide\n");

    const state = readJson(join(dest, "state.json"));
    assert.equal(state.version, 3);
    assert.equal(state.instanceId, "default");
    assert.equal(state.head, seed.head);
    assert.equal(state.seq, 2);
    assert.equal(state.campaigns.c1.id, "c1");
    assert.equal(state.campaigns.c1.status, "done");
    assert.equal(state.campaigns.c1.units, "1/1");

    assert.ok(existsSync(join(dir, "migrations", MIGRATION_DONE)));
    const marker = readJson(join(dir, "migrations", MIGRATION_DONE));
    assert.equal(marker.head, seed.head);
    assert.equal(marker.counts.campaigns, 1);

    // 旧目录只读：源文件一个字节都没变。
    assert.equal(readFileSync(join(dir, "ledger.jsonl"), "utf8"), legacyLedger);
    assert.equal(readFileSync(join(dir, "campaigns", "c1.json"), "utf8"), legacyCampaign);

    // 迁移产物可直接被 CommitWriter 打开并继续写。
    const writer = new CommitWriter({ stateDir: dir });
    writer.init();
    assert.equal(writer.head(), seed.head);
    assert.equal(writer.listEntries().length, 2);
    assert.equal(writer.status().readOnly, false);
    writer.close();
  });
});

test("migrations: 成功后重复调用返回 alreadyMigrated，head/counts 一致", async () => {
  await withState((dir) => {
    const seed = seedLegacy(dir);
    const first = migrateLegacyState({ stateDir: dir, now: NOW });
    const second = migrateLegacyState({ stateDir: dir, now: NOW });
    assert.equal(first.migrated, true);
    assert.equal(second.ok, true);
    assert.equal(second.migrated, false);
    assert.equal(second.alreadyMigrated, true);
    assert.equal(second.reason, "already_migrated");
    assert.equal(second.head, seed.head);
    assert.equal(second.seq, 2);
    assert.deepEqual(second.counts, first.counts);
    assert.equal(readdirSync(join(dir, "instances")).length, 1);
  });
});

test("migrations: 旧 ledger 损坏 → legacy_ledger_corrupt，失败 marker + 不创建目标", async () => {
  await withState((dir) => {
    writeFileSync(join(dir, "ledger.jsonl"), "{bad json\n");
    const result = migrateLegacyState({ stateDir: dir, now: NOW });
    assert.equal(result.ok, false);
    assert.equal(result.migrated, false);
    assert.equal(result.reason, "legacy_ledger_corrupt");
    assert.equal(existsSync(destDir(dir)), false);
    assert.equal(readFileSync(join(dir, "ledger.jsonl"), "utf8"), "{bad json\n");
    assert.ok(existsSync(join(dir, "migrations", MIGRATION_FAILED)));
    assert.equal(readJson(join(dir, "migrations", MIGRATION_FAILED)).reason, "legacy_ledger_corrupt");
  });
});

test("migrations: 旧链 hash 不符 → legacy_chain_invalid，旧文件与目标都不动", async () => {
  await withState((dir) => {
    const entry = legacyEntry(1, "", { n: 1 });
    const forged = `${JSON.stringify({ ...entry, hash: "0".repeat(64) })}\n`;
    writeFileSync(join(dir, "ledger.jsonl"), forged);
    const result = migrateLegacyState({ stateDir: dir, now: NOW });
    assert.equal(result.ok, false);
    assert.equal(result.reason, "legacy_chain_invalid");
    assert.equal(readFileSync(join(dir, "ledger.jsonl"), "utf8"), forged);
    assert.equal(existsSync(destDir(dir)), false);
  });
});

test("migrations: 目标 ledger 非空 → destination_not_empty，绝不覆盖", async () => {
  await withState((dir) => {
    seedLegacy(dir);
    const dest = destDir(dir);
    mkdirSync(dest, { recursive: true });
    writeFileSync(join(dest, "ledger.jsonl"), "keep me\n");
    const result = migrateLegacyState({ stateDir: dir, now: NOW });
    assert.equal(result.ok, false);
    assert.equal(result.reason, "destination_not_empty");
    assert.equal(readFileSync(join(dest, "ledger.jsonl"), "utf8"), "keep me\n");
    assert.equal(existsSync(join(dir, "migrations", MIGRATION_DONE)), false);
  });
});

test("migrations: 目标只有空脚手架 state.json 时允许迁移", async () => {
  await withState((dir) => {
    const seed = seedLegacy(dir);
    const dest = destDir(dir);
    mkdirSync(dest, { recursive: true });
    writeFileSync(join(dest, "state.json"), `${JSON.stringify({
      version: 3, instanceId: "default", campaigns: {}, head: "", seq: 0,
    })}\n`);
    const result = migrateLegacyState({ stateDir: dir, now: NOW });
    assert.equal(result.ok, true);
    assert.equal(result.migrated, true);
    assert.equal(readJson(join(dest, "state.json")).head, seed.head);
  });
});

test("migrations: shared/models.json 已存在且内容不同 → shared_conflict", async () => {
  await withState((dir) => {
    seedLegacy(dir);
    mkdirSync(join(dir, "shared"), { recursive: true });
    writeFileSync(join(dir, "shared", "models.json"), "{\"other\":true}\n");
    const result = migrateLegacyState({ stateDir: dir, now: NOW });
    assert.equal(result.ok, false);
    assert.equal(result.reason, "shared_conflict");
    assert.equal(existsSync(destDir(dir)), false);
    assert.equal(readFileSync(join(dir, "shared", "models.json"), "utf8"), "{\"other\":true}\n");
  });
});

test("migrations: campaign 文件 id 与文件名不符 → legacy_campaign_id_mismatch", async () => {
  await withState((dir) => {
    seedLegacy(dir);
    writeFileSync(join(dir, "campaigns", "c1.json"), `${JSON.stringify({ id: "other", status: "done" })}\n`);
    const result = migrateLegacyState({ stateDir: dir, now: NOW });
    assert.equal(result.ok, false);
    assert.equal(result.reason, "legacy_campaign_id_mismatch");
    assert.equal(existsSync(destDir(dir)), false);
  });
});

test("migrations: 非法 campaign 文件名 → legacy_id_invalid（失败关闭）", async () => {
  await withState((dir) => {
    seedLegacy(dir);
    writeFileSync(join(dir, "campaigns", "bad name.json"), "{}\n");
    const result = migrateLegacyState({ stateDir: dir, now: NOW });
    assert.equal(result.ok, false);
    assert.equal(result.reason, "legacy_id_invalid");
    assert.equal(existsSync(destDir(dir)), false);
  });
});

test("migrations: 内容寻址 blob 校验失败 → legacy_blob_hash_mismatch", async () => {
  await withState((dir) => {
    seedLegacy(dir);
    mkdirSync(join(dir, "blobs", "sha256"), { recursive: true });
    writeFileSync(join(dir, "blobs", "sha256", `${"a".repeat(64)}.json`), "not the hash\n");
    const result = migrateLegacyState({ stateDir: dir, now: NOW });
    assert.equal(result.ok, false);
    assert.equal(result.reason, "legacy_blob_hash_mismatch");
    assert.equal(existsSync(destDir(dir)), false);
  });
});

test("migrations: 复制中途失败 → copy_failed，目标不落半成品且临时目录清理", async () => {
  await withState((dir) => {
    seedLegacy(dir);
    const io = {
      writeFileSync(path, ...rest) {
        if (String(path).includes(".migration-") && String(path).includes("state.json")) {
          throw Object.assign(new Error("injected copy failure"), { code: "EIO" });
        }
        return writeFileSync(path, ...rest);
      },
    };
    const result = migrateLegacyState({ stateDir: dir, io, now: NOW });
    assert.equal(result.ok, false);
    assert.equal(result.reason, "copy_failed");
    assert.equal(existsSync(destDir(dir)), false);
    const instances = existsSync(join(dir, "instances")) ? readdirSync(join(dir, "instances")) : [];
    assert.equal(instances.filter((name) => name.startsWith(".migration-")).length, 0);
    assert.ok(existsSync(join(dir, "migrations", MIGRATION_FAILED)));
  });
});

test("migrations: done marker 写入失败 → migrated=true + marker_write_failed，重跑可自愈", async () => {
  await withState((dir) => {
    const seed = seedLegacy(dir);
    const io = {
      writeFileSync(path, ...rest) {
        if (String(path).includes(MIGRATION_DONE)) {
          throw Object.assign(new Error("injected marker failure"), { code: "EIO" });
        }
        return writeFileSync(path, ...rest);
      },
    };
    const result = migrateLegacyState({ stateDir: dir, io, now: NOW });
    assert.equal(result.ok, false);
    assert.equal(result.migrated, true);
    assert.equal(result.reason, "marker_write_failed");
    assert.equal(existsSync(destDir(dir)), true);
    assert.equal(existsSync(join(dir, "migrations", MIGRATION_DONE)), false);

    const healed = migrateLegacyState({ stateDir: dir, now: NOW });
    assert.equal(healed.ok, true);
    assert.equal(healed.alreadyMigrated, true);
    assert.equal(healed.reason, "already_migrated");
    assert.equal(healed.head, seed.head);
    assert.ok(existsSync(join(dir, "migrations", MIGRATION_DONE)));
  });
});

test("migrations: 删除 done marker 后重跑，按目标内容识别已迁移并补回 marker", async () => {
  await withState((dir) => {
    const seed = seedLegacy(dir);
    assert.equal(migrateLegacyState({ stateDir: dir, now: NOW }).migrated, true);
    rmSync(join(dir, "migrations", MIGRATION_DONE));
    const again = migrateLegacyState({ stateDir: dir, now: NOW });
    assert.equal(again.ok, true);
    assert.equal(again.alreadyMigrated, true);
    assert.equal(again.head, seed.head);
    assert.ok(existsSync(join(dir, "migrations", MIGRATION_DONE)));
  });
});

test("migrations: 旧端无 ledger 也能迁移，head 为空且 campaign 摘要可读", async () => {
  await withState((dir) => {
    seedLegacy(dir, { ledger: false });
    const result = migrateLegacyState({ stateDir: dir, now: NOW });
    assert.equal(result.ok, true);
    assert.equal(result.migrated, true);
    assert.equal(result.head, "");
    assert.equal(result.seq, 0);
    assert.equal(result.counts.entries, 0);
    assert.equal(result.counts.campaigns, 1);
    assert.equal(existsSync(join(destDir(dir), "ledger.jsonl")), false);
    const writer = new CommitWriter({ stateDir: dir });
    writer.init();
    assert.equal(writer.listEntries().length, 0);
    assert.equal(writer.listCampaigns().length, 1);
    writer.close();
  });
});
