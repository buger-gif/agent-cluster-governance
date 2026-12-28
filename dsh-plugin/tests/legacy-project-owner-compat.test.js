/**
 * legacy-project-owner-compat.test.js — 改名前的项目负责人名册 / campaign / duty / ledger
 * 读时兼容：旧文件只读、只在内存归一，新文件只写当前字段名；fencing 序号不回退。
 * 所有历史拼写从适配器常量取，测试源码不出现旧称谓字面量。
 */
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { CommitWriter } from "../lib/commit-writer.js";
import { DutyQueue, dedupeKeyOf, dedupeKeyOfV2, dutyId, dutyIdOfV2 } from "../lib/duty.js";
import { ClusterEngine } from "../lib/engine.js";
import {
  LEGACY_ABSENT_DUTY_KIND, LEGACY_OWNER_FIELDS, LEGACY_OWNER_FILE, LEGACY_OWNER_ID_PREFIX,
  LEGACY_OWNER_TERM, normalizeLegacyCampaign, normalizeLegacyRoster,
} from "../lib/legacy-owner-compat.js";
import { LedgerStore } from "../lib/ledger.js";
import { ProjectOwnerRegistry } from "../lib/project-owner-registry.js";
import { MODEL_CATALOG, fakeCtx, makeEngine, makeRunner, withTempDir } from "./fake-runner.mjs";

const STAMP = "2026-12-20T00:00:00.000Z";
const WS = "ws-legacy-roster";
const PRIMARY_SESSION = "sess-legacy-primary";
const PRIMARY_OLD_ID = `${LEGACY_OWNER_ID_PREFIX}aaaaaaaaaaaa`;
const PRIMARY_NEW_ID = "projectOwner_aaaaaaaaaaaa";
const TEMP_OLD_ID = `${LEGACY_OWNER_ID_PREFIX}bbbbbbbbbbbb`;
const REVOKED_OLD_ID = `${LEGACY_OWNER_ID_PREFIX}cccccccccccc`;

function legacyOwnerRecord(overrides = {}) {
  return {
    [LEGACY_OWNER_FIELDS.ownerId]: PRIMARY_OLD_ID,
    sessionId: PRIMARY_SESSION,
    agentName: "legacy owner",
    generation: 3,
    epoch: 21,
    state: "active",
    createdAt: STAMP,
    lastSeenAt: STAMP,
    lastProgressAt: null,
    lastWakeAt: null,
    wakeMisses: 0,
    tokenSpent: 0,
    budget: null,
    ...overrides,
  };
}

function legacyRoster() {
  return {
    version: 1,
    epoch: 22,
    seq: 22,
    counters: { expired: 10, primaryCreated: 13, promoted: 0, removed: 0, revoked: 4, tempCreated: 5 },
    challenges: [],
    usedMessages: [],
    workspaces: {
      [WS]: {
        generation: 3,
        epoch: 21,
        activeCampaignId: null,
        primary: legacyOwnerRecord(),
        temps: [{
          [LEGACY_OWNER_FIELDS.ownerId]: TEMP_OLD_ID,
          sessionId: "sess-legacy-temp",
          [LEGACY_OWNER_FIELDS.parentOwnerId]: PRIMARY_OLD_ID,
          scope: null,
          objective: null,
          createdAt: STAMP,
          lastSeenAt: STAMP,
          expiresAt: "2026-12-20T02:00:00.000Z",
          generation: 1,
          epoch: 20,
          state: "active",
        }],
        revokedSessions: [{
          [LEGACY_OWNER_FIELDS.ownerId]: REVOKED_OLD_ID,
          sessionId: "sess-revoked-before",
          role: "primary",
          reason: "replaced",
          at: STAMP,
          generation: 2,
        }],
      },
    },
  };
}

function legacyCampaign() {
  return {
    id: "c-legacy-1",
    objective: "legacy snapshot",
    status: "running",
    workspaceId: WS,
    nodes: [],
    units: [],
    reports: [
      { id: "rep-1", kind: "digest", text: "historical report body", at: STAMP, [LEGACY_OWNER_FIELDS.ownerId]: PRIMARY_OLD_ID },
      { id: "rep-2", kind: "digest", text: "report without owner", at: STAMP, [LEGACY_OWNER_FIELDS.ownerId]: null },
    ],
    events: [
      { kind: `campaign.${LEGACY_OWNER_TERM}.nudged`, at: STAMP, payload: { minutes: 50 } },
      { kind: "campaign.created", at: STAMP, payload: {} },
    ],
    [LEGACY_OWNER_FIELDS.nudgeAt]: "2026-12-18T06:44:09.502Z",
  };
}

test("legacy roster: registry.fromJSON 归一旧字段/旧 id 前缀，fencing 计数原样保留", () => {
  const raw = legacyRoster();
  const registry = ProjectOwnerRegistry.fromJSON(raw);
  const primary = registry.livePrimary(WS);
  assert.ok(primary);
  assert.equal(primary.projectOwnerId, PRIMARY_NEW_ID);
  assert.equal(primary.sessionId, PRIMARY_SESSION);
  assert.equal(primary.agentName, "legacy owner");
  const temp = registry.workspace(WS).temps[0];
  assert.equal(temp.projectOwnerId, "projectOwner_bbbbbbbbbbbb");
  assert.equal(temp.parentProjectOwnerId, PRIMARY_NEW_ID);
  assert.equal(registry.workspace(WS).revokedSessions[0].projectOwnerId, "projectOwner_cccccccccccc");
  const snapshot = registry.snapshot();
  assert.equal(snapshot.epoch, 22);
  assert.equal(snapshot.seq, 22);
  assert.equal(snapshot.workspaces[WS].generation, 3);
  assert.equal(snapshot.counters.revoked, 4);
  assert.equal(snapshot.workspaces[WS].primary.projectOwnerId, PRIMARY_NEW_ID);
  const text = JSON.stringify(snapshot);
  assert.equal(text.includes(LEGACY_OWNER_TERM), false, "snapshot 不得再写出旧称谓");
  assert.equal(text.includes(LEGACY_OWNER_FIELDS.ownerId), false);
  // 输入对象未被就地改写。
  assert.ok(Object.hasOwn(raw.workspaces[WS].primary, LEGACY_OWNER_FIELDS.ownerId));
  assert.equal(raw.workspaces[WS].primary.projectOwnerId, undefined);
  // 归一后的名册可继续做正常动作。
  const revoked = registry.revoke({ workspaceId: WS, sessionId: PRIMARY_SESSION, reason: "test revoke" });
  assert.ok(revoked.revoked);
  assert.equal(registry.livePrimary(WS), null);
  assert.ok(registry.workspace(WS).generation > 3);
  assert.ok(registry.snapshot().epoch > 22);
});

test("legacy roster: 引擎从历史文件加载并只写回 project-owners.json，旧文件字节不变", () => {
  const { dir, cleanup } = withTempDir("ac-legacy-roster-");
  try {
    const legacyPath = join(dir, LEGACY_OWNER_FILE);
    const legacyBytes = `${JSON.stringify(legacyRoster(), null, 2)}\n`;
    writeFileSync(legacyPath, legacyBytes, "utf8");
    const before = readFileSync(legacyPath);
    const { engine } = makeEngine(dir);
    const loaded = engine.loadProjectOwnerState();
    assert.equal(loaded.loaded, true);
    assert.equal(loaded.migrated, true);
    assert.equal(loaded.persisted, true);
    assert.equal(loaded.workspaces, 1);
    const currentPath = join(dir, "project-owners.json");
    assert.equal(existsSync(currentPath), true);
    assert.equal(readFileSync(legacyPath).equals(before), true, "旧名册文件不得被改写");
    const current = JSON.parse(readFileSync(currentPath, "utf8"));
    assert.equal(current.epoch, 22);
    assert.equal(current.seq, 22);
    assert.equal(current.workspaces[WS].primary.projectOwnerId, PRIMARY_NEW_ID);
    assert.equal(current.workspaces[WS].primary.state, "active");
    assert.equal(current.workspaces[WS].temps[0].parentProjectOwnerId, PRIMARY_NEW_ID);
    const text = readFileSync(currentPath, "utf8");
    assert.equal(text.includes(LEGACY_OWNER_TERM), false);
    assert.equal(text.includes(LEGACY_OWNER_FIELDS.ownerId), false);
    assert.equal(engine.projectOwners.livePrimary(WS).sessionId, PRIMARY_SESSION);
    // 第二次加载读新文件，不再标记迁移，内容不回退。
    const again = engine.loadProjectOwnerState();
    assert.equal(again.loaded, true);
    assert.equal(again.migrated, undefined);
    assert.equal(engine.projectOwners.snapshot().epoch, 22);
    assert.equal(engine.projectOwners.snapshot().seq, 22);
    assert.equal(readFileSync(legacyPath).equals(before), true);
  } finally {
    cleanup();
  }
});

test("legacy roster: 加载后可 ensure / revoke（按新 id 匹配）/ 重新 ensure，快照持续只含新名", async () => {
  const { dir, cleanup } = withTempDir("ac-legacy-roster-actions-");
  try {
    writeFileSync(join(dir, LEGACY_OWNER_FILE), JSON.stringify(legacyRoster()), "utf8");
    const { engine } = makeEngine(dir, makeRunner());
    assert.equal(engine.loadProjectOwnerState().loaded, true);
    const same = await engine.projectOwnerEnsure({ workspaceId: WS, sessionId: PRIMARY_SESSION });
    assert.equal(same.ok, true);
    assert.equal(same.duplicate, true);
    const other = await engine.projectOwnerEnsure({ workspaceId: WS, sessionId: "sess-new-owner" });
    assert.equal(other.ok, false, "在岗 primary 不得被第二人顶替");
    const revoked = engine.revokeProjectOwner({ workspaceId: WS, projectOwnerId: PRIMARY_NEW_ID, reason: "legacy migration test" });
    assert.equal(revoked.ok, true, JSON.stringify(revoked).slice(0, 300));
    assert.equal(engine.projectOwners.livePrimary(WS), null);
    const snapshot = engine.projectOwners.snapshot();
    assert.equal(snapshot.epoch, 22 + 1);
    assert.ok(snapshot.seq >= 23);
    assert.ok(snapshot.workspaces[WS].generation > 3);
    const reclaimed = await engine.projectOwnerEnsure({ workspaceId: WS, sessionId: "sess-new-owner" });
    assert.equal(reclaimed.ok, true);
    assert.ok(reclaimed.projectOwner.projectOwnerId.startsWith("projectOwner_"));
    const disk = JSON.parse(readFileSync(join(dir, "project-owners.json"), "utf8"));
    assert.equal(disk.workspaces[WS].primary.sessionId, "sess-new-owner");
    assert.equal(readFileSync(join(dir, "project-owners.json"), "utf8").includes(LEGACY_OWNER_TERM), false);
  } finally {
    cleanup();
  }
});

test("legacy roster: 当前文件损坏时不回退旧名册，不覆盖当前文件", () => {
  const { dir, cleanup } = withTempDir("ac-legacy-roster-corrupt-");
  try {
    const legacyPath = join(dir, LEGACY_OWNER_FILE);
    writeFileSync(legacyPath, JSON.stringify(legacyRoster()), "utf8");
    const currentPath = join(dir, "project-owners.json");
    writeFileSync(currentPath, "{ not-json", "utf8");
    const { engine } = makeEngine(dir);
    const result = engine.loadProjectOwnerState();
    assert.equal(result.loaded, false);
    assert.equal(readFileSync(currentPath, "utf8"), "{ not-json");
    assert.equal(engine.projectOwners.livePrimary(WS), null);
  } finally {
    cleanup();
  }
});

test("legacy roster: writer 实例目录（instances/<id>）同样读历史文件并写当前文件", () => {
  const { dir, cleanup } = withTempDir("ac-legacy-roster-writer-");
  try {
    const engine = new ClusterEngine(fakeCtx(), {
      runner: makeRunner(),
      config: { stateDir: dir, modelCatalog: MODEL_CATALOG },
      logger: () => {},
    });
    const instanceDir = join(dir, "instances", "default");
    mkdirSync(instanceDir, { recursive: true });
    writeFileSync(join(instanceDir, LEGACY_OWNER_FILE), JSON.stringify(legacyRoster()), "utf8");
    const loaded = engine.loadProjectOwnerState();
    assert.equal(loaded.loaded, true);
    assert.equal(loaded.migrated, true);
    assert.equal(engine.projectOwners.livePrimary(WS).projectOwnerId, PRIMARY_NEW_ID);
    assert.equal(existsSync(join(instanceDir, "project-owners.json")), true);
    assert.equal(existsSync(join(dir, "project-owners.json")), false, "不得写到根目录");
  } finally {
    cleanup();
  }
});

test("legacy campaign: 读归一旧字段，不改输入；报告 owner id 换新前缀、事件 kind 换新词", () => {
  const raw = legacyCampaign();
  const normalized = normalizeLegacyCampaign(raw);
  assert.notEqual(normalized, raw);
  assert.equal(normalized.projectOwnerNudgeAt, "2026-12-18T06:44:09.502Z");
  assert.equal(normalized.reports[0].projectOwnerId, PRIMARY_NEW_ID);
  assert.equal(normalized.reports[1].projectOwnerId, null);
  assert.equal(normalized.events[0].kind, "campaign.projectOwner.nudged");
  assert.equal(normalized.events[1].kind, "campaign.created");
  const text = JSON.stringify(normalized);
  assert.equal(text.includes(LEGACY_OWNER_TERM), false);
  assert.equal(text.includes(LEGACY_OWNER_FIELDS.ownerId), false);
  assert.equal(text.includes(LEGACY_OWNER_FIELDS.nudgeAt), false);
  // 输入对象未被就地改写。
  assert.ok(Object.hasOwn(raw, LEGACY_OWNER_FIELDS.nudgeAt));
  assert.ok(Object.hasOwn(raw.reports[0], LEGACY_OWNER_FIELDS.ownerId));
  assert.equal(raw.reports[0].projectOwnerId, undefined);
  assert.equal(raw.events[0].kind, `campaign.${LEGACY_OWNER_TERM}.nudged`);
  // 已归一的快照再归一应返回同一引用（幂等，零额外拷贝）。
  assert.equal(normalizeLegacyCampaign(normalized), normalized);
  // 纯新形状快照不受影响。
  const fresh = { id: "fresh", projectOwnerNudgeAt: STAMP, reports: [{ projectOwnerId: PRIMARY_NEW_ID }], events: [{ kind: "campaign.project_owner.nudged" }] };
  assert.equal(normalizeLegacyCampaign(fresh), fresh);
});

test("legacy campaign: LedgerStore 与 CommitWriter 读路径归一；保存后磁盘只剩新字段", () => {
  const { dir, cleanup } = withTempDir("ac-legacy-campaign-read-");
  try {
    const storeDir = join(dir, "ledger");
    mkdirSync(join(storeDir, "campaigns"), { recursive: true });
    writeFileSync(join(storeDir, "campaigns", "c-legacy-1.json"), JSON.stringify(legacyCampaign()), "utf8");
    const store = new LedgerStore(storeDir);
    const viaStore = store.getCampaign("c-legacy-1");
    assert.equal(viaStore.projectOwnerNudgeAt, "2026-12-18T06:44:09.502Z");
    assert.equal(viaStore.reports[0].projectOwnerId, PRIMARY_NEW_ID);
    assert.equal(viaStore.events[0].kind, "campaign.projectOwner.nudged");
    assert.equal(JSON.stringify(viaStore).includes(LEGACY_OWNER_TERM), false);
    // 未保存前磁盘快照保持历史原样（不偷偷回写）。
    const diskBefore = readFileSync(join(storeDir, "campaigns", "c-legacy-1.json"), "utf8");
    assert.ok(diskBefore.includes(LEGACY_OWNER_FIELDS.nudgeAt));
    store.saveCampaign(viaStore);
    const diskAfter = readFileSync(join(storeDir, "campaigns", "c-legacy-1.json"), "utf8");
    assert.equal(diskAfter.includes(LEGACY_OWNER_TERM), false);
    assert.equal(diskAfter.includes(LEGACY_OWNER_FIELDS.nudgeAt), false);
    assert.equal(JSON.parse(diskAfter).reports[0].projectOwnerId, PRIMARY_NEW_ID);

    const writerDir = join(dir, "writer");
    const writer = new CommitWriter({ stateDir: writerDir, now: () => new Date(STAMP) });
    mkdirSync(join(writerDir, "instances", "default", "campaigns"), { recursive: true });
    writeFileSync(join(writerDir, "instances", "default", "campaigns", "c-legacy-1.json"), JSON.stringify(legacyCampaign()), "utf8");
    const viaWriter = writer.getCampaign("c-legacy-1");
    assert.equal(viaWriter.projectOwnerNudgeAt, "2026-12-18T06:44:09.502Z");
    assert.equal(viaWriter.reports[0].projectOwnerId, PRIMARY_NEW_ID);
    assert.equal(viaWriter.events[0].kind, "campaign.projectOwner.nudged");
    assert.equal(JSON.stringify(viaWriter).includes(LEGACY_OWNER_TERM), false);
  } finally {
    cleanup();
  }
});

test("legacy duty: 旧 kind 别名加载后按当前 kind 重算身份，并立即写回当前 kind", () => {
  const { dir, cleanup } = withTempDir("ac-legacy-duty-");
  try {
    const payloadHash = "a".repeat(64);
    const currentKind = "projectOwner.absent";
    const v2Id = dutyIdOfV2({ campaignId: "c-legacy-duty-2", kind: currentKind, subjectKey: "ws-duty-2", occurrenceKey: "3" });
    const v2Dedupe = dedupeKeyOfV2({
      kind: currentKind, campaignId: "c-legacy-duty-2", revision: 1,
      subjectKey: "ws-duty-2", occurrenceKey: "3", payloadHash,
    });
    const v1Id = dutyId({ campaignId: "c-legacy-duty-1", kind: currentKind, revision: 1 });
    const v1Dedupe = dedupeKeyOf({ kind: currentKind, campaignId: "c-legacy-duty-1", revision: 1, payloadHash });
    const legacyItems = [
      {
        id: "du_0000000000000001", dedupeKey: "0".repeat(64),
        workspaceId: "ws-duty-2", campaignId: "c-legacy-duty-2", kind: LEGACY_ABSENT_DUTY_KIND,
        priority: 3, state: "acked", revision: 1, attempts: 0, createdAt: STAMP, updatedAt: STAMP,
        subjectKey: "ws-duty-2", occurrenceKey: "3", dutyVersion: 2, payloadHash,
      },
      {
        id: "du_0000000000000002", dedupeKey: "1".repeat(64),
        workspaceId: "ws-duty-1", campaignId: "c-legacy-duty-1", kind: LEGACY_ABSENT_DUTY_KIND,
        priority: 3, state: "acked", revision: 1, attempts: 0, createdAt: STAMP, updatedAt: STAMP,
        payloadHash,
      },
    ];
    writeFileSync(join(dir, "duty.json"), JSON.stringify({ version: 2, tickSeq: 7, items: legacyItems }), "utf8");
    const { engine } = makeEngine(dir);
    const loaded = engine.loadDutyState();
    assert.equal(loaded.loaded, true);
    assert.equal(loaded.items, 2, "两个历史 kind 条目都必须保留，不能因未知 kind 被跳过");
    const items = engine.duty.snapshot().items;
    assert.equal(items.length, 2);
    const byCampaign = new Map(items.map((item) => [item.campaignId, item]));
    assert.equal(byCampaign.get("c-legacy-duty-2").kind, currentKind);
    assert.equal(byCampaign.get("c-legacy-duty-2").id, v2Id);
    assert.equal(byCampaign.get("c-legacy-duty-2").dedupeKey, v2Dedupe);
    assert.equal(byCampaign.get("c-legacy-duty-2").state, "acked");
    assert.equal(byCampaign.get("c-legacy-duty-1").kind, currentKind);
    assert.equal(byCampaign.get("c-legacy-duty-1").id, v1Id);
    assert.equal(byCampaign.get("c-legacy-duty-1").dedupeKey, v1Dedupe);
    assert.equal(byCampaign.get("c-legacy-duty-1").dutyVersion, 1);
    // 加载后立即写回当前 kind（旧 kind 不再留在磁盘）。
    const disk = JSON.parse(readFileSync(join(dir, "duty.json"), "utf8"));
    assert.equal(disk.items.every((item) => item.kind === currentKind), true);
    assert.equal(readFileSync(join(dir, "duty.json"), "utf8").includes(LEGACY_OWNER_TERM), false);
    assert.equal(disk.tickSeq, 7);
    // 直接 fromJSON / normalizeDutyItem 也接受旧 kind。
    const direct = DutyQueue.fromJSON({ version: 2, items: legacyItems });
    assert.equal(direct.size, 2);
    assert.equal(direct.snapshot().items.every((item) => item.kind === currentKind), true);
  } finally {
    cleanup();
  }
});

test("legacy ledger: engine.ledger() 只归一返回视图，原始账本行与 hash 链不动", () => {
  const { dir, cleanup } = withTempDir("ac-legacy-ledger-");
  try {
    const { engine, store } = makeEngine(dir);
    store.init();
    const legacyKind = `campaign.${LEGACY_OWNER_TERM}.nudged`;
    store.append(legacyKind, "c-ledger-1", { minutes: 50, [LEGACY_OWNER_FIELDS.ownerId]: PRIMARY_OLD_ID });
    const rawPath = join(dir, "ledger.jsonl");
    const rawBefore = readFileSync(rawPath, "utf8");
    const view = engine.ledger();
    assert.equal(view.length, 1);
    assert.equal(view[0].kind, "campaign.projectOwner.nudged");
    assert.equal(view[0].payload.projectOwnerId, PRIMARY_NEW_ID);
    assert.equal(JSON.stringify(view).includes(LEGACY_OWNER_TERM), false);
    assert.equal(readFileSync(rawPath, "utf8"), rawBefore, "账本文件必须逐字节不变");
    assert.equal(engine.verifyLedger().ok, true, "旧 hash 链仍应校验通过");
  } finally {
    cleanup();
  }
});
