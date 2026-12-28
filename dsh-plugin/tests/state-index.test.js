/**
 * state-index.test.js — state.json 索引 v2（U1）。
 *
 * 契约（docs/specs/contracts/state-files.md §4）：
 * - `indexVersion=2`：每条 campaignSummary 都必须由 `campaigns/<id>.json` 快照重算，
 *   至少含 `supervisor{SessionID→sessionId, Agent→agent}`、`status`、`updatedAt`、
 *   `units`、`tokens`。
 * - 启动（init）时发现旧索引缺字段 → 按快照回填，且**不是只补缺失 id**：
 *   已有条目缺 supervisor 也要重算；回填只写一次，二次启动幂等。
 * - 快照缺失的旧条目保留（fail-closed，不删索引）并在 status.index.missingSnapshots 报出。
 * - commit() 写索引时同样以快照为准，调用方给的 `projection.state` 不能覆盖快照字段。
 */
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { CommitWriter, STATE_INDEX_VERSION } from "../lib/commit-writer.js";
import { makeTmpState } from "./helpers/tmp-state.mjs";

const FIXED = "2026-12-15T12:00:00.000Z";
const NOW = () => new Date(FIXED);
const SESSION_A = "session-7b1d21e1-09d7-4665-8a2d-ac84b7778981";
const SESSION_B = "session-aa1dcc46-6e6c-4b56-8244-b391be91757a";

async function withState(fn, prefix = "agent-cluster-state-index-") {
  const tmp = makeTmpState({ prefix });
  try {
    await fn(tmp.dir);
  } finally {
    tmp.cleanup();
  }
}

function makeWriter(dir, options = {}) {
  return new CommitWriter({
    stateDir: dir,
    instanceId: options.instanceId || "default",
    now: options.now || NOW,
    logger: options.logger || (() => {}),
  });
}

function instanceDir(dir, instanceId = "default") {
  return join(dir, "instances", instanceId);
}

function statePath(dir, instanceId = "default") {
  return join(instanceDir(dir, instanceId), "state.json");
}

function readState(dir, instanceId = "default") {
  return JSON.parse(readFileSync(statePath(dir, instanceId), "utf8"));
}

/** 一份完整 campaign 快照（supervisor 用 command.js 的 {sessionId, name} 形状）。 */
function snapshot(overrides = {}) {
  return {
    id: "c1",
    objective: "整理 47 个历史任务",
    status: "blocked",
    stage: "S2",
    createdAt: "2026-12-13T10:00:00.000Z",
    updatedAt: "2026-12-14T07:48:03.998Z",
    supervisor: { sessionId: SESSION_A, name: "监工 A" },
    units: [{ id: "u1", status: "accepted" }, { id: "u2", status: "pending" }],
    nodes: [
      { id: "u1", kind: "unit", status: "completed", tokens: { input: 3, output: 4 } },
      { id: "u2", kind: "unit", status: "pending", tokens: { input: 1, output: 2 } },
    ],
    ...overrides,
  };
}

/**
 * 直接铺一份「旧版」实例目录：state.json 是旧索引，campaigns/*.json 是完整快照。
 * 不走 CommitWriter 写路径，模拟升级前遗留的数据。
 */
function seedLegacy(dir, { state, snapshots = [] }) {
  const inst = instanceDir(dir);
  mkdirSync(join(inst, "campaigns"), { recursive: true });
  writeFileSync(statePath(dir), `${JSON.stringify(state, null, 2)}\n`, "utf8");
  for (const campaign of snapshots) {
    writeFileSync(join(inst, "campaigns", `${campaign.id}.json`), `${JSON.stringify(campaign, null, 2)}\n`, "utf8");
  }
}

function legacyState(entries, extra = {}) {
  return {
    version: 3,
    instanceId: "default",
    campaigns: entries,
    updatedAt: "2026-12-14T00:00:00.000Z",
    head: "",
    seq: 0,
    ...extra,
  };
}

const INDEX_FIELDS = ["status", "updatedAt", "units", "tokens", "supervisor"];

test("索引 v2：旧索引缺 supervisor/units/tokens 时按快照全量回填并落盘", async () => {
  await withState(async (dir) => {
    seedLegacy(dir, {
      state: legacyState({
        // 旧索引：status/updatedAt 与快照不一致，supervisor/units/tokens 完全没有。
        c1: { id: "c1", objective: "旧目标", status: "planned", updatedAt: "2026-12-13T00:00:00.000Z" },
        c2: { id: "c2", objective: "旧目标 2", status: "running" },
      }),
      snapshots: [
        snapshot(),
        snapshot({
          id: "c2",
          objective: "旧目标 2",
          status: "completed",
          supervisor: null,
          units: [{ id: "u1", status: "accepted" }],
          nodes: [{ id: "u1", kind: "unit", status: "completed", tokens: { input: 5, output: 6 } }],
        }),
      ],
    });
    assert.equal(existsSync(statePath(dir)), true);
    assert.equal(readState(dir).indexVersion, undefined, "先确认种子是旧索引（无 indexVersion）");

    const writer = makeWriter(dir);
    writer.init();
    const status = writer.status();
    assert.equal(status.index.version, STATE_INDEX_VERSION);
    assert.equal(STATE_INDEX_VERSION, 2);
    assert.equal(status.index.scanned, 2);
    assert.equal(status.index.backfilled, 2, "已有条目缺字段也要重算，不是只补缺失 id");
    assert.equal(status.index.persisted, true);
    assert.deepEqual(status.index.missingSnapshots, []);

    const disk = readState(dir);
    assert.equal(disk.indexVersion, 2, "state.json 必须带 indexVersion=2");
    assert.equal(disk.version, 3, "外层 version 仍是 3（索引投影版本另立）");

    const c1 = disk.campaigns.c1;
    for (const field of INDEX_FIELDS) {
      assert.ok(Object.prototype.hasOwnProperty.call(c1, field), `摘要必须含 ${field}`);
    }
    assert.deepEqual(c1.supervisor, { sessionId: SESSION_A, agent: "监工 A" }, "快照 {sessionId,name} → 索引 {sessionId,agent}");
    assert.equal(c1.status, "blocked", "status 以快照为准，旧索引 planned 被覆盖");
    assert.equal(c1.updatedAt, "2026-12-14T07:48:03.998Z");
    assert.equal(c1.units, "1/2");
    assert.deepEqual(c1.tokens, { input: 4, output: 6 });

    const c2 = disk.campaigns.c2;
    assert.equal(c2.supervisor, null, "快照没有 supervisor 时索引为 null，不伪造监工");
    assert.equal(c2.status, "completed");
    assert.equal(c2.units, "1/1");
    assert.deepEqual(c2.tokens, { input: 5, output: 6 });
    writer.close();
  });
});

test("索引 v2：indexVersion=2 但摘要缺 supervisor 的「半升级」索引同样回填", async () => {
  await withState(async (dir) => {
    seedLegacy(dir, {
      state: legacyState({
        c1: { id: "c1", objective: "半升级", status: "blocked", updatedAt: "2026-12-14T07:48:03.998Z", units: "1/2", tokens: { input: 4, output: 6 } },
      }, { indexVersion: 2 }),
      snapshots: [snapshot(), snapshot({ id: "c2", objective: "未绑定监工", supervisor: null })],
    });
    const writer = makeWriter(dir);
    writer.init();
    assert.equal(writer.status().index.backfilled, 1, "缺 supervisor 即视为旧索引");
    assert.deepEqual(readState(dir).campaigns.c1.supervisor, { sessionId: SESSION_A, agent: "监工 A" });
    writer.close();
  });
});

test("索引 v2：回填幂等——二次启动 backfilled=0、persisted=false、磁盘内容不变", async () => {
  await withState(async (dir) => {
    seedLegacy(dir, {
      state: legacyState({
        c1: { id: "c1", objective: "旧目标", status: "planned", updatedAt: "2026-12-13T00:00:00.000Z" },
        c2: { id: "c2", objective: "未绑定监工" },
      }),
      snapshots: [snapshot(), snapshot({ id: "c2", objective: "未绑定监工", supervisor: null })],
    });
    const first = makeWriter(dir);
    first.init();
    assert.equal(first.status().index.backfilled, 2, "c1 有监工、c2 未绑定（supervisor=null）都算旧索引");
    const afterFirst = readFileSync(statePath(dir), "utf8");
    assert.equal(JSON.parse(afterFirst).campaigns.c2.supervisor, null, "未绑定是合法形状，不是「缺字段」");
    first.close();

    const second = makeWriter(dir);
    second.init();
    const status = second.status();
    assert.equal(status.index.backfilled, 0, "第二次不再重复回填（supervisor=null 不算缺失）");
    assert.equal(status.index.persisted, false, "索引无变化时不重写 state.json");
    assert.equal(readFileSync(statePath(dir), "utf8"), afterFirst, "state.json 逐字节不变");
    second.close();
  });
});

test("索引 v2：快照缺失的旧条目保留原摘要并报 missingSnapshots（fail-closed 不删）", async () => {
  await withState(async (dir) => {
    const orphan = { id: "gone", objective: "只有索引没有快照", status: "completed", updatedAt: "2026-12-13T00:00:00.000Z" };
    seedLegacy(dir, {
      state: legacyState({ gone: orphan, c1: { id: "c1", objective: "旧目标" } }),
      snapshots: [snapshot()],
    });
    const writer = makeWriter(dir);
    writer.init();
    const status = writer.status();
    assert.deepEqual(status.index.missingSnapshots, ["gone"]);
    const disk = readState(dir);
    assert.equal(disk.campaigns.gone.status, "completed", "缺快照的条目原样保留");
    assert.equal(disk.campaigns.c1.supervisor.sessionId, SESSION_A);
    writer.close();
  });
});

test("索引 v2：commit 写索引以快照为准，调用方 stateEntry 不能覆盖 supervisor/units/tokens", async () => {
  await withState(async (dir) => {
    const writer = makeWriter(dir);
    writer.init();
    writer.commit({
      campaignId: "c3",
      kind: "campaign.saved",
      projection: {
        campaign: snapshot({ id: "c3", objective: "新任务" }),
        // 故意给一份缺 supervisor/units/tokens 的旧式 stateEntry
        state: { id: "c3", status: "running", objective: "新任务" },
      },
    });
    const disk = readState(dir);
    assert.equal(disk.indexVersion, 2);
    const c3 = disk.campaigns.c3;
    assert.deepEqual(c3.supervisor, { sessionId: SESSION_A, agent: "监工 A" });
    assert.equal(c3.units, "1/2");
    assert.deepEqual(c3.tokens, { input: 4, output: 6 });
    assert.equal(c3.status, "blocked", "快照 status 覆盖调用方 stateEntry");
    writer.close();
  });
});

test("索引 v2：rebuildProjections 用快照覆盖旧摘要并保持 indexVersion=2", async () => {
  await withState(async (dir) => {
    const writer = makeWriter(dir);
    writer.init();
    writer.commit({
      campaignId: "c4",
      kind: "campaign.saved",
      projection: { campaign: snapshot({ id: "c4" }), state: { id: "c4", status: "blocked" } },
    });
    // 模拟「账本/旧投影里的摘要缺 supervisor」：内存里抹掉，重建应从快照补回。
    writer.state.campaigns.c4 = { id: "c4", status: "blocked", updatedAt: "2026-12-14T07:48:03.998Z" };
    const rebuilt = writer.rebuildProjections();
    assert.equal(rebuilt.ok, true);
    assert.equal(rebuilt.indexVersion, 2);
    assert.ok(rebuilt.fromSnapshots >= 1, "重建必须读快照");
    const disk = readState(dir);
    assert.equal(disk.indexVersion, 2);
    assert.deepEqual(disk.campaigns.c4.supervisor, { sessionId: SESSION_A, agent: "监工 A" });
    assert.equal(disk.campaigns.c4.units, "1/2");
    assert.deepEqual(disk.campaigns.c4.tokens, { input: 4, output: 6 });
    writer.close();
  });
});

test("索引 v2：多个监工会话各成一组（不同 session 不串味）", async () => {
  await withState(async (dir) => {
    seedLegacy(dir, {
      state: legacyState({
        c1: { id: "c1", objective: "A 的任务" },
        c2: { id: "c2", objective: "B 的任务" },
      }),
      snapshots: [
        snapshot(),
        snapshot({ id: "c2", objective: "B 的任务", supervisor: { sessionId: SESSION_B, name: "监工 B" } }),
      ],
    });
    const writer = makeWriter(dir);
    writer.init();
    const disk = readState(dir);
    assert.equal(disk.campaigns.c1.supervisor.sessionId, SESSION_A);
    assert.equal(disk.campaigns.c2.supervisor.sessionId, SESSION_B);
    assert.equal(disk.campaigns.c2.supervisor.agent, "监工 B");
    writer.close();
  });
});
