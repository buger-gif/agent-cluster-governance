import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { CommitStore } from "../lib/engine.js";
import { CommitError, CommitWriter } from "../lib/commit-writer.js";
import {
  CAMPAIGN_TOMBSTONES_FILE, buildCampaignTombstones, serializeCampaignTombstones,
} from "../lib/campaign-tombstones.js";
import { makeTmpState } from "./helpers/tmp-state.mjs";

const FIXED = "2026-01-01T00:00:00.000Z";
const NOW = () => new Date(FIXED);

function campaign(id, over = {}) {
  return {
    id,
    objective: `demo-${id}`,
    status: "running",
    nodes: [],
    units: [],
    createdAt: FIXED,
    ...over,
  };
}

async function withStore(fn, options = {}) {
  const tmp = makeTmpState({ prefix: "agent-cluster-commit-store-" });
  const writer = new CommitWriter({ stateDir: tmp.dir, now: NOW });
  writer.init();
  const store = new CommitStore(writer, options);
  try {
    await fn(store, writer);
  } finally {
    try {
      writer.close();
    } catch {
      /* 清理失败不影响断言 */
    }
    tmp.cleanup();
  }
}

test("commit-store: writer.getCampaign 每次返回新对象（缓存要解决的根因）", async () => {
  await withStore((store, writer) => {
    store.saveCampaign(campaign("c1"), "campaign.saved", {});
    const first = writer.getCampaign("c1");
    const second = writer.getCampaign("c1");
    assert.deepEqual(first, second);
    assert.notStrictEqual(first, second, "CommitWriter 读盘每次都是新副本");
  });
});

test("commit-store: 持久化后 getCampaign 命中同一引用，读改写不会互相覆盖", async () => {
  await withStore((store) => {
    const saved = campaign("c1");
    store.saveCampaign(saved, "campaign.saved", {});
    const first = store.getCampaign("c1");
    const second = store.getCampaign("c1");
    assert.strictEqual(first, saved, "saveCampaign 后缓存的就是这份活动对象");
    assert.strictEqual(first, second, "同实例内同 id 必须同一引用");

    second.questions = [{ id: "q1", text: "去还是留", state: "open", deferral: true }];
    store.saveCampaign(second, "question.asked", {});
    // 模拟 deferForHuman 持有旧对象再 persist：同一引用下 question 不会被覆盖丢失。
    first.status = "awaiting-human";
    store.saveCampaign(first, "campaign.deferred", {});
    const reread = store.getCampaign("c1");
    assert.equal(reread.questions.length, 1);
    assert.equal(reread.questions[0].id, "q1");
    assert.equal(reread.status, "awaiting-human");
  });
});

test("commit-store: 默认 LRU 上限 16，淘汰后重新读盘是内容相同的新对象", async () => {
  await withStore((store) => {
    // 先占满 16 个位置：c0..c15
    let ref0 = null;
    for (let i = 0; i < 16; i += 1) {
      const saved = campaign(`c${i}`);
      store.saveCampaign(saved, "campaign.saved", {});
      if (i === 0) ref0 = saved;
    }
    const ref15 = store.getCampaign("c15");
    assert.strictEqual(ref15, store.getCampaign("c15"), "缓存内命中同一引用");

    // 第 17 个 key 逐出最久未用的 c0
    store.saveCampaign(campaign("c16"), "campaign.saved", {});
    const reloaded = store.getCampaign("c0");
    assert.equal(reloaded.id, "c0");
    assert.equal(reloaded.objective, "demo-c0");
    assert.notStrictEqual(reloaded, ref0, "被逐出后从投影读回的是新对象");
    assert.notStrictEqual(reloaded, ref15);
    assert.strictEqual(store.getCampaign("c16").id, "c16");
  });
});

test("commit-store: removeCampaign 清缓存并保持 no-op（账本事实链保留）", async () => {
  await withStore((store, writer) => {
    store.saveCampaign(campaign("c1"), "campaign.saved", {});
    const cached = store.getCampaign("c1");
    assert.equal(store.removeCampaign("c1"), false, "v3 单写者没有删除 API，语义仍为 no-op");
    const reread = store.getCampaign("c1");
    assert.notStrictEqual(reread, cached, "缓存已清，重新读盘");
    assert.equal(reread.id, "c1");
    assert.equal(writer.getCampaign("c1").id, "c1", "投影仍在（没有真正删除）");
  });
});

test("commit-store: 新建 store（重启）不复用旧实例缓存", async () => {
  const tmp = makeTmpState({ prefix: "agent-cluster-commit-store-" });
  const writer = new CommitWriter({ stateDir: tmp.dir, now: NOW });
  writer.init();
  try {
    const store1 = new CommitStore(writer);
    store1.saveCampaign(campaign("c1"), "campaign.saved", {});
    const ref1 = store1.getCampaign("c1");
    const store2 = new CommitStore(writer);
    const ref2 = store2.getCampaign("c1");
    assert.equal(ref2.id, "c1");
    assert.equal(ref2.objective, "demo-c1");
    assert.notStrictEqual(ref1, ref2, "缓存只在单实例内有效，重启后以盘上投影为准");
  } finally {
    writer.close();
    tmp.cleanup();
  }
});

test("commit-store: 墓碑 campaign 不在 list/get、saveCampaign/append 被拒，非墓碑正常", async () => {
  const tmp = makeTmpState({ prefix: "agent-cluster-commit-store-" });
  const writer1 = new CommitWriter({ stateDir: tmp.dir, now: NOW });
  try {
    writer1.init();
    const store1 = new CommitStore(writer1);
    store1.saveCampaign(campaign("c1"), "campaign.saved", {});
    store1.saveCampaign(campaign("c1-keep"), "campaign.saved", {});
    assert.equal(store1.listCampaigns().length, 2);
    writer1.close();

    const doc = buildCampaignTombstones({
      instanceId: "default",
      planDigest: "c".repeat(64),
      updatedAt: FIXED,
      campaignIds: ["c1"],
    });
    writeFileSync(
      join(tmp.dir, "instances", "default", CAMPAIGN_TOMBSTONES_FILE),
      serializeCampaignTombstones(doc),
      "utf8",
    );

    const writer2 = new CommitWriter({ stateDir: tmp.dir, now: NOW });
    writer2.init();
    const store2 = new CommitStore(writer2);
    try {
      assert.deepEqual(store2.listCampaigns().map((row) => row.id), ["c1-keep"], "新 store 的 list 过滤墓碑");
      assert.equal(store2.getCampaign("c1"), null, "store.getCampaign 经 writer 返回 null");
      assert.equal(writer2.getCampaign("c1"), null);
      assert.equal(store2.getCampaign("c1-keep").id, "c1-keep");
      assert.equal(store2.refreshCampaign("c1"), null);

      const ledgerBefore = writer2.listEntries().length;
      assert.throws(
        () => store2.saveCampaign(campaign("c1"), "campaign.saved", {}),
        (error) => error instanceof CommitError && error.code === "campaign_tombstoned",
      );
      assert.throws(
        () => store2.append("campaign.saved", "c1", { note: "tombstoned" }),
        (error) => error instanceof CommitError && error.code === "campaign_tombstoned",
      );
      assert.equal(writer2.listEntries().length, ledgerBefore, "拒绝发生在 ledger append 之前");
      assert.equal(store2.getCampaign("c1"), null, "被拒写入不得把墓碑 campaign 放回 store 缓存");
      assert.deepEqual(store2.listCampaigns().map((row) => row.id), ["c1-keep"]);

      // 非墓碑 campaign 照常保存/读回。
      const saved = store2.saveCampaign(campaign("c1-keep", { status: "completed" }), "campaign.saved", {});
      assert.equal(saved.id, "c1-keep");
      assert.equal(store2.getCampaign("c1-keep").status, "completed");
      assert.equal(writer2.listEntries().length, ledgerBefore + 1);
      assert.deepEqual(store2.listCampaigns().map((row) => row.id), ["c1-keep"]);
    } finally {
      writer2.close();
    }
  } finally {
    tmp.cleanup();
  }
});
