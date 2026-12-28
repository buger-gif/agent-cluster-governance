/**
 * engine-artifact-freshness.test.js — W8-F 产物新鲜度（task-35）
 *
 * 覆盖 spec 0003 §5.3：
 * - verify 必须按需重算 producer 产物 hash，producer 完成之后被改/删的产物不得被接受；
 * - finalize 收口前复核已验收单元，验收后产物变化一律 blocked，不得完成；
 * - 失效证据写 unit.artifactStatus/artifactStale，账本 result.artifact.changed 只记
 *   unitId/path/status/hash（不带文件正文）；
 * - reverify 重新通过后清除 stale；未注入 artifactHash 的旧路径行为不变。
 *
 * 全部使用本地临时目录与真文件，不触碰真实 ~/.dsh/storages。
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";

import { ClusterEngine } from "../lib/engine.js";
import { LedgerStore, digestResult } from "../lib/ledger.js";

const MODEL_CATALOG = [
  { provider: "moonshot", model: "kimi-k3", name: "Kimi K3", tier: 3, family: "moonshot", capabilities: { reasoning: 3, coding: 3, research: 2, vision: 1, formal: 1, longContext: 3, toolUse: 3 } },
  { provider: "deepseek-official", model: "deepseek-v4.1-flash", name: "DeepSeek V4.1 Flash", tier: 2, family: "deepseek", capabilities: { reasoning: 2, coding: 3, research: 2, vision: 0, formal: 1, longContext: 3, toolUse: 3 } },
];

function withTempDir(prefix = "agent-cluster-freshness-") {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

function fakeCtx() {
  return { get: () => null };
}

function hashFile(root, relativePath) {
  try {
    return createHash("sha256").update(readFileSync(join(root, relativePath))).digest("hex");
  } catch {
    return null;
  }
}

/** 写真实产物并返回 manifest artifact 记录（hash 是写入时的版本）。 */
function writeArtifact(root, relativePath, bytes) {
  const file = join(root, relativePath);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, bytes);
  return {
    artifactId: `artifact-${relativePath}`,
    path: relativePath,
    hash: createHash("sha256").update(bytes).digest("hex"),
    bytes: Buffer.byteLength(bytes),
    checked: true,
  };
}

function tamper(root, relativePath, bytes) {
  writeFileSync(join(root, relativePath), bytes);
}

function makeEngine(root, over = {}) {
  return new ClusterEngine(fakeCtx(), {
    store: new LedgerStore(root),
    config: {
      modelCatalog: MODEL_CATALOG,
      strictEnvelope: false,
      artifactHash: async ({ artifact }) => hashFile(root, artifact.path),
      ...over,
    },
    logger: () => {},
  });
}

/** 直接构造 campaign/节点：verify 只经 applyVerification，finalize 只经 finalize。 */
function fixture({ root, artifacts = [], unitOver = {}, campaignOver = {} } = {}) {
  return {
    id: "camp-fresh-1",
    objective: "产物新鲜度自测",
    status: "running",
    workspace: { path: root },
    taskSpec: { duration: "oneShot" },
    verification: { requiresIndependentFamily: false },
    units: [{
      id: "u1",
      nodeId: "u1",
      title: "单元一",
      status: "submitted",
      producerEnded: true,
      evidenceComplete: true,
      verified: false,
      validated: false,
      ...unitOver,
    }],
    nodes: [
      {
        id: "u1",
        kind: "unit",
        status: "completed",
        sessionId: "sess-u1",
        model: { provider: "moonshot", model: "kimi-k3", family: "moonshot" },
        startedAt: "2026-01-01T00:00:00.000Z",
        endedAt: "2026-01-01T00:00:01.000Z",
        result: { summary: "单元一完成", hash: digestResult("u1 out").hash },
        artifactManifest: { checked: true, artifacts, rejected: [] },
      },
      {
        id: "v1",
        kind: "verify",
        status: "completed",
        sessionId: "sess-v1",
        model: { provider: "deepseek-official", model: "deepseek-v4.1-flash", family: "deepseek" },
        verifies: ["u1"],
        result: {
          structured: {
            status: "completed",
            pass: true,
            summary: "验收通过",
            acceptedUnitIds: ["u1"],
            checks: [{ name: "证据齐全", ok: true }],
          },
          summary: "验收通过",
          hash: digestResult("verify out").hash,
        },
      },
    ],
    events: [],
    usage: { entries: [] },
    ...campaignOver,
  };
}

function verifyNode(campaign) {
  return campaign.nodes.find((node) => node.kind === "verify");
}

function unitOf(campaign) {
  return campaign.units[0];
}

function ledgerEntries(engine, campaignId) {
  return engine.store.listEntries(campaignId);
}

// ---------------------------------------------------------------------------
// 1-4. verify 按需重算
// ---------------------------------------------------------------------------
test("verify：产物 hash 一致才接受，且不写失效证据", async () => {
  const { dir, cleanup } = withTempDir();
  try {
    const artifact = writeArtifact(dir, "out/u1.txt", "stable content");
    const campaign = fixture({ root: dir, artifacts: [artifact] });
    const engine = makeEngine(dir);
    await engine.applyVerification(campaign, verifyNode(campaign));
    const unit = unitOf(campaign);
    assert.equal(unit.status, "accepted");
    assert.equal(unit.verified, true);
    assert.equal(unit.stale, false);
    assert.equal(unit.artifactStale, undefined);
    assert.notEqual(campaign.status, "blocked");
    assert.equal(ledgerEntries(engine, campaign.id).some((entry) => entry.kind === "result.artifact.changed"), false);
  } finally {
    cleanup();
  }
});

test("verify：生产完成后篡改产物 → 拒绝 + blocked + 账本只含 unitId/path/status/hash", async () => {
  const { dir, cleanup } = withTempDir();
  try {
    const artifact = writeArtifact(dir, "out/u1.txt", "original content");
    const campaign = fixture({ root: dir, artifacts: [artifact] });
    tamper(dir, "out/u1.txt", "tampered content");
    const engine = makeEngine(dir);
    await engine.applyVerification(campaign, verifyNode(campaign));
    const unit = unitOf(campaign);
    assert.equal(unit.status, "rejected");
    assert.equal(unit.verified, false);
    assert.equal(unit.artifactStale, true);
    assert.deepEqual(unit.artifactStatus, { "out/u1.txt": "changed" });
    assert.match(unit.staleReason, /产物已变化/);
    assert.equal(campaign.status, "blocked");
    assert.match(campaign.blockedReason, /产物已变化：out\/u1\.txt \(changed\)/);

    const changed = ledgerEntries(engine, campaign.id).filter((entry) => entry.kind === "result.artifact.changed");
    assert.equal(changed.length, 1);
    assert.deepEqual(Object.keys(changed[0].payload).sort(), ["hash", "path", "status", "unitId"]);
    assert.equal(changed[0].payload.unitId, "u1");
    assert.equal(changed[0].payload.path, "out/u1.txt");
    assert.equal(changed[0].payload.status, "changed");
    assert.equal(changed[0].payload.hash, hashFile(dir, "out/u1.txt"), "账本记的是当前实际 hash");
    assert.equal(JSON.stringify(changed[0].payload).includes("tampered content"), false, "账本不带文件正文");
  } finally {
    cleanup();
  }
});

test("verify：产物被删除 → missing 拒绝", async () => {
  const { dir, cleanup } = withTempDir();
  try {
    const artifact = writeArtifact(dir, "out/u1.txt", "will be removed");
    const campaign = fixture({ root: dir, artifacts: [artifact] });
    unlinkSync(join(dir, "out/u1.txt"));
    const engine = makeEngine(dir);
    await engine.applyVerification(campaign, verifyNode(campaign));
    const unit = unitOf(campaign);
    assert.equal(unit.status, "rejected");
    assert.deepEqual(unit.artifactStatus, { "out/u1.txt": "missing" });
    assert.match(campaign.blockedReason, /\(missing\)/);
  } finally {
    cleanup();
  }
});

test("verify：多产物只改一个也整单元拒绝", async () => {
  const { dir, cleanup } = withTempDir();
  try {
    const a1 = writeArtifact(dir, "out/a1.txt", "a1 stable");
    const a2 = writeArtifact(dir, "out/a2.txt", "a2 original");
    const campaign = fixture({ root: dir, artifacts: [a1, a2] });
    tamper(dir, "out/a2.txt", "a2 tampered");
    const engine = makeEngine(dir);
    await engine.applyVerification(campaign, verifyNode(campaign));
    const unit = unitOf(campaign);
    assert.equal(unit.status, "rejected");
    assert.deepEqual(unit.artifactStatus, { "out/a2.txt": "changed" });
    assert.match(campaign.blockedReason, /out\/a2\.txt/);
    assert.doesNotMatch(campaign.blockedReason, /out\/a1\.txt/);
  } finally {
    cleanup();
  }
});

// ---------------------------------------------------------------------------
// 5-7. finalize 收口前复核
// ---------------------------------------------------------------------------
test("finalize：验收后篡改 → 不完成、unit 回 stale、清 accepted/verified、blocked 持久化", async () => {
  const { dir, cleanup } = withTempDir();
  try {
    const artifact = writeArtifact(dir, "out/u1.txt", "accepted content");
    const campaign = fixture({
      root: dir,
      artifacts: [artifact],
      unitOver: { status: "accepted", verified: true, validated: true, acceptedAt: "2026-01-01T00:00:02.000Z", verifierSessionId: "sess-v1" },
    });
    tamper(dir, "out/u1.txt", "changed after acceptance");
    const engine = makeEngine(dir);
    const result = await engine.finalize(campaign);
    const unit = unitOf(campaign);
    assert.equal(result.ok, true);
    assert.equal(result.status, "blocked");
    assert.equal(result.blocked === true, true);
    assert.equal(unit.status, "stale");
    assert.equal(unit.verified, false);
    assert.equal(unit.validated, false);
    assert.equal(unit.acceptedAt, null);
    assert.equal(unit.stale, true);
    assert.equal(unit.artifactStale, true);
    assert.deepEqual(unit.artifactStatus, { "out/u1.txt": "changed" });
    assert.match(campaign.blockedReason, /验收后产物变化/);
    assert.equal(campaign.completedAt, undefined, "不得完成");
    assert.equal(campaign.status, "blocked");

    const persisted = engine.store.getCampaign(campaign.id);
    assert.equal(persisted.status, "blocked");
    assert.equal(persisted.units[0].status, "stale");
    assert.equal(persisted.units[0].artifactStale, true);

    const kinds = ledgerEntries(engine, campaign.id).map((entry) => entry.kind);
    assert.equal(kinds.includes("result.artifact.changed"), true);
    assert.equal(kinds.includes("campaign.blocked"), true);
    const changed = ledgerEntries(engine, campaign.id).find((entry) => entry.kind === "result.artifact.changed");
    assert.deepEqual(Object.keys(changed.payload).sort(), ["hash", "path", "status", "unitId"]);
  } finally {
    cleanup();
  }
});

test("finalize：产物未变 → 正常完成，unit 保持 accepted", async () => {
  const { dir, cleanup } = withTempDir();
  try {
    const artifact = writeArtifact(dir, "out/u1.txt", "still the same");
    const campaign = fixture({
      root: dir,
      artifacts: [artifact],
      unitOver: { status: "accepted", verified: true, validated: true, acceptedAt: "2026-01-01T00:00:02.000Z", verifierSessionId: "sess-v1" },
    });
    const engine = makeEngine(dir);
    const result = await engine.finalize(campaign);
    const unit = unitOf(campaign);
    assert.equal(result.status, "completed");
    assert.equal(campaign.status, "completed");
    assert.ok(campaign.completedAt);
    assert.equal(unit.status, "accepted");
    assert.equal(unit.verified, true);
    assert.equal(unit.stale, undefined);
  } finally {
    cleanup();
  }
});

test("finalize：artifactHash 注入但 producer 无 manifest → 保持旧行为完成", async () => {
  const { dir, cleanup } = withTempDir();
  try {
    const campaign = fixture({
      root: dir,
      unitOver: { status: "accepted", verified: true, validated: true, acceptedAt: "2026-01-01T00:00:02.000Z", verifierSessionId: "sess-v1" },
    });
    campaign.nodes[0].artifactManifest = null;
    const engine = makeEngine(dir);
    const result = await engine.finalize(campaign);
    assert.equal(result.status, "completed");
    assert.equal(unitOf(campaign).status, "accepted");
  } finally {
    cleanup();
  }
});

// ---------------------------------------------------------------------------
// 8-9. 旧路径与 reverify
// ---------------------------------------------------------------------------
test("未注入 artifactHash：篡改不触发重算，verify/finalize 保持旧契约（finalize 同步返回）", async () => {
  const { dir, cleanup } = withTempDir();
  try {
    const artifact = writeArtifact(dir, "out/u1.txt", "original legacy");
    const campaign = fixture({
      root: dir,
      artifacts: [artifact],
      unitOver: { status: "accepted", verified: true, validated: true, acceptedAt: "2026-01-01T00:00:02.000Z", verifierSessionId: "sess-v1" },
    });
    tamper(dir, "out/u1.txt", "tampered legacy");
    const engine = makeEngine(dir, { artifactHash: null });
    const verifyCampaign = fixture({ root: dir, artifacts: [artifact] });
    await engine.applyVerification(verifyCampaign, verifyNode(verifyCampaign));
    assert.equal(unitOf(verifyCampaign).status, "accepted", "无 artifactHash 不读文件");

    const result = engine.finalize(campaign);
    assert.equal(typeof result?.then, "undefined", "无 artifactHash 时 finalize 必须仍是同步返回");
    assert.equal(result.status, "completed");
    assert.equal(campaign.units[0].status, "accepted");
  } finally {
    cleanup();
  }
});

test("reverify 重新通过验收：清除 unit.stale/staleReason 并恢复 accepted", async () => {
  const { dir, cleanup } = withTempDir();
  try {
    const artifact = writeArtifact(dir, "out/u1.txt", "same version");
    const campaign = fixture({
      root: dir,
      artifacts: [artifact],
      unitOver: {
        status: "pending",
        verified: false,
        validated: false,
        stale: true,
        staleReason: "reverify:2026-01-01T00:00:03.000Z",
        reverifyRequestedAt: "2026-01-01T00:00:03.000Z",
      },
    });
    const engine = makeEngine(dir);
    await engine.applyVerification(campaign, verifyNode(campaign));
    const unit = unitOf(campaign);
    assert.equal(unit.status, "accepted");
    assert.equal(unit.verified, true);
    assert.equal(unit.stale, false);
    assert.equal(unit.staleReason, null);
  } finally {
    cleanup();
  }
});

// ---------------------------------------------------------------------------
// 5. 证据完整性（W15 review）：验收接受但 producer 证据不全，不得残留 verified
// ---------------------------------------------------------------------------
test("verify：producer 证据不全 → rejected，verified=false、validated=false、acceptedAt=null", async () => {
  const { dir, cleanup } = withTempDir();
  try {
    // 模拟一次「曾经的 verified 状态」：即使旧字段残留 true，本次拒收也必须清掉。
    const campaign = fixture({
      root: dir,
      unitOver: {
        evidenceComplete: false,
        verified: true,
        reason: "reverify:2026-01-01T00:00:03.000Z",
      },
    });
    const engine = makeEngine(dir);
    await engine.applyVerification(campaign, verifyNode(campaign));
    const unit = unitOf(campaign);
    assert.equal(unit.status, "rejected");
    assert.equal(unit.verified, false, "证据不全的 unit 绝不能被标 verified");
    assert.equal(unit.validated, false);
    assert.equal(unit.acceptedAt, null);
    assert.equal(unit.verifierSessionId, "sess-v1", "拒收也要保留验收会话证据");
    assert.match(campaign.blockedReason, /验收未通过：u1: 证据不完整（需要 sessionId\/endedAt\/summary\/hash）/);
    assert.equal(campaign.status, "blocked");

    const applied = ledgerEntries(engine, campaign.id).find((entry) => entry.kind === "verification.applied");
    assert.ok(applied, "验收结论必须进账本");
    assert.deepEqual(applied.payload.acceptedUnitIds, ["u1"]);
    assert.match(applied.payload.reasons.join("；"), /证据不完整/);
  } finally {
    cleanup();
  }
});
