import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  LedgerStore,
  canonicalJson,
  digestResult,
  entryHash,
  loadModelOverrides,
  saveModelOverrides,
  sha256,
  verifyChain,
} from "../lib/ledger.js";

function freshDir() {
  return mkdtempSync(join(tmpdir(), "agent-cluster-ledger-"));
}

test("canonicalJson/sha256/entryHash: 稳定序列化与哈希链", () => {
  assert.equal(canonicalJson({ b: 1, a: [2, { d: 3, c: 4 }] }), '{"a":[2,{"c":4,"d":3}],"b":1}');
  assert.equal(sha256("abc").length, 64);
  const entry = { seq: 1, at: "t", kind: "k", campaignId: "c", payload: { x: 1 }, prevHash: "" };
  entry.hash = entryHash(entry);
  assert.equal(verifyChain([entry]).ok, true);
  assert.equal(verifyChain([{ ...entry, payload: { x: 2 } }]).ok, false);
  assert.equal(verifyChain([{ ...entry, seq: 2 }]).ok, false);
});

test("LedgerStore: 追加成链、重载后仍可校验", () => {
  const dir = freshDir();
  try {
    const store = new LedgerStore(dir);
    store.init();
    const first = store.append("campaign.planned", "c1", { status: "planned" });
    const second = store.append("node.completed", "c1", { nodeId: "u1" });
    assert.equal(first.seq, 1);
    assert.equal(second.seq, 2);
    assert.equal(second.prevHash, first.hash);
    assert.equal(store.head(), second.hash);
    assert.equal(store.verify().ok, true);
    assert.equal(store.listEntries("c1").length, 2);
    assert.equal(store.listEntries("c2").length, 0);

    const reloaded = new LedgerStore(dir).init();
    assert.equal(reloaded.entries.length, 2);
    assert.equal(reloaded.verify().ok, true);
    assert.equal(reloaded.head(), second.hash);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("LedgerStore: 账本被篡改时 verify 失败并指出位置", () => {
  const dir = freshDir();
  try {
    const store = new LedgerStore(dir).init();
    store.append("a", "c1", { n: 1 });
    store.append("b", "c1", { n: 2 });
    const raw = readFileSync(store.ledgerPath, "utf8").trimEnd().split("\n");
    const tampered = JSON.parse(raw[0]);
    tampered.payload.n = 99;
    writeFileSync(store.ledgerPath, `${JSON.stringify(tampered)}\n${raw[1]}\n`, "utf8");
    const reloaded = new LedgerStore(dir).init();
    const result = reloaded.verify();
    assert.equal(result.ok, false);
    assert.equal(result.index, 0);
    assert.ok(result.reason);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("LedgerStore: campaign 快照与账本一起落盘，可列出/删除", () => {
  const dir = freshDir();
  try {
    const store = new LedgerStore(dir).init();
    store.saveCampaign({ id: "c1", createdAt: "2026-01-01T00:00:00Z", status: "planned" }, "campaign.planned", { status: "planned" });
    store.saveCampaign({ id: "c2", createdAt: "2026-01-02T00:00:00Z", status: "running" });
    assert.equal(store.getCampaign("c1").status, "planned");
    assert.deepEqual(store.listCampaigns().map((c) => c.id), ["c2", "c1"]);
    assert.equal(store.listEntries("c1").length, 1);
    store.removeCampaign("c1");
    assert.equal(store.getCampaign("c1"), null);
    assert.equal(store.verify().ok, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("digestResult: 摘要压缩空白并截断 400，哈希覆盖全文", () => {
  const text = `  结论   完成\n${"x".repeat(600)}`;
  const { summary, hash } = digestResult(text);
  assert.equal(summary.length, 400);
  assert.ok(!summary.includes("\n"));
  assert.equal(hash.length, 64);
  assert.notEqual(digestResult("a").hash, digestResult("b").hash);
});

test("模型强度覆盖表: 缺文件返回空表，写入后可读回", () => {
  const dir = freshDir();
  try {
    assert.deepEqual(loadModelOverrides(dir).models, {});
    const saved = saveModelOverrides(dir, {
      models: { "moonshot/kimi-k3": { tier: 3, roles: ["planner", "unit"] } },
    });
    assert.equal(saved.version, 1);
    const loaded = loadModelOverrides(dir);
    assert.equal(loaded.models["moonshot/kimi-k3"].tier, 3);
    assert.deepEqual(loaded.models["moonshot/kimi-k3"].roles, ["planner", "unit"]);
    assert.ok(loaded.updatedAt);

    writeFileSync(join(dir, "models.json"), "{ not json", "utf8");
    assert.deepEqual(loadModelOverrides(dir).models, {});
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});