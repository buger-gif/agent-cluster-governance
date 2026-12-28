import assert from "node:assert/strict";
import test from "node:test";
import { ClusterEngine, CommitStore } from "../lib/engine.js";
import { CommitWriter } from "../lib/commit-writer.js";
import {
  MODEL_CATALOG,
  baseRequest,
  fakeCtx,
  makeEngine,
  unitText,
  waitFor,
} from "./fake-runner.mjs";
import { makeTmpState } from "./helpers/tmp-state.mjs";

const FIXED = "2026-01-01T00:00:00.000Z";

function unitOutcome(campaign, node) {
  const text = unitText(node.id, `${node.id} 迟到完成`);
  return {
    status: "completed",
    sessionId: `sess-${node.id}-${campaign.id}`,
    modeUsed: node.sessionMode || "session",
    text,
    structured: JSON.parse(text.split("```json")[1].split("```")[0]),
    tokens: { input: 1, output: 1 },
  };
}

/** 可控慢执行器：忽略 abort signal，只有 release() 才 resolve；用来模拟 cancel 后才返回的迟到成功。 */
function makeGatedRunner() {
  const calls = [];
  const resolvers = [];
  return {
    calls,
    release() {
      for (const resolve of resolvers.splice(0)) resolve();
    },
    async execute({ campaign, node }) {
      calls.push({ campaignId: campaign.id, nodeId: node.id, attempt: node.attempts });
      await new Promise((resolve) => resolvers.push(resolve));
      return unitOutcome(campaign, node);
    },
  };
}

function makeCommitEngine(dir, runner, config = {}) {
  const writer = new CommitWriter({ stateDir: dir, instanceId: "default", now: () => new Date(FIXED) });
  writer.init();
  const store = new CommitStore(writer, { cacheLimit: 16 });
  const engine = new ClusterEngine(fakeCtx(), {
    store,
    runner,
    config: { modelCatalog: MODEL_CATALOG, ...config },
    logger: () => {},
  });
  return { writer, store, engine };
}

test("W66 P0：慢节点运行中挤出 LRU → cancel → 迟到完成/后续节点不再写，终态 cancelled 且槽位释放", async () => {
  const tmp = makeTmpState({ prefix: "agent-cluster-w66-p0-" });
  const runner = makeGatedRunner();
  const { writer, store, engine } = makeCommitEngine(tmp.dir, runner, { effectiveK: 2 });
  try {
    await engine.init();
    const started = await engine.startCampaign(baseRequest({
      objective: "W66 取消栅栏回归",
      plan: {
        units: [
          { title: "慢节点一", prompt: "慢一" },
          { title: "后续节点二", prompt: "慢二" },
          { title: "后续节点三", prompt: "慢三" },
        ],
      },
    }));
    assert.equal(started.ok, true, started.campaign?.blockedReason);
    const id = started.campaign.id;
    await waitFor(() => {
      const raw = writer.getCampaign(id);
      return runner.calls.length === 1 && raw?.nodes.find((n) => n.id === "u1")?.status === "running";
    }, { label: "u1 已占槽位并运行" });

    const canonical = engine.driveCampaigns.get(id);
    assert.ok(canonical, "活动驱动对象必须登记");
    assert.equal(store.getCampaign(id), canonical, "驱动对象被 pin，缓存命中同一句柄");
    const staleCopy = JSON.parse(JSON.stringify(canonical));
    const startedBefore = runner.calls.length;

    // 访问/创建 > cacheLimit(16) 个其它 campaign：未 pin 的驱动对象在此会被挤出 LRU。
    for (let i = 0; i < 24; i += 1) {
      const other = {
        id: `w66-lru-other-${i}`,
        objective: "挤出 LRU 的其它 campaign",
        status: "running",
        nodes: [],
        units: [],
        createdAt: FIXED,
      };
      store.saveCampaign(other, "campaign.saved", {});
      assert.equal(store.getCampaign(other.id), other);
    }
    assert.equal(store.getCampaign(id), canonical, "24 个其它 campaign 之后驱动对象仍是同一引用");
    assert.equal(store.pinned.get(id), canonical);
    assert.ok(store.cache.size <= 16);

    const cancelled = engine.cancel(id, { actor: "test" });
    assert.equal(cancelled.ok, true);
    assert.equal(cancelled.campaign, canonical);
    const cancelledEntry = writer.listEntries(id).find((entry) => entry.kind === "campaign.cancelled");
    assert.equal(cancelledEntry?.payload?.releasedSlots, 1, "cancel 必须归还已占的容量槽位");
    assert.equal(writer.getCampaign(id).status, "cancelled");

    // 陈旧副本直接走提交口/停批口：都不能覆盖取消终态，也不能产生 blocked/P0。
    const staleResult = engine.blockCampaign(staleCopy, {
      code: "node_failed",
      reason: "ghost block from stale driver",
    });
    assert.equal(staleResult.status, "running", "stale blockCampaign 不得改动已取消 campaign");
    staleCopy.status = "running";
    staleCopy.nodes[0].status = "completed";
    store.saveCampaign(staleCopy, "node.completed", { nodeId: staleCopy.nodes[0].id });
    assert.equal(writer.getCampaign(id).status, "cancelled", "CommitStore 拒绝 stale completed 回写");
    assert.equal(writer.getCampaign(id).nodes[0].status, "failed");

    // cancel 后释放慢 runner：迟到成功不得写 completed，drive 不得继续派 u2/u3。
    runner.release();
    await waitFor(() => !engine.driving.has(id) && !engine.driveCampaigns.has(id), { label: "drive 已退出" });
    assert.equal(runner.calls.length, startedBefore, "取消后不得再派发任何节点");
    assert.deepEqual(runner.calls.map((call) => call.nodeId), ["u1"]);

    const entries = writer.listEntries(id);
    assert.deepEqual(entries.filter((e) => e.kind === "node.started").map((e) => e.payload.nodeId), ["u1"]);
    for (const kind of ["node.completed", "campaign.completed", "campaign.blocked", "canary.passed"]) {
      assert.equal(entries.filter((e) => e.kind === kind).length, 0, `取消后不得出现 ${kind}`);
    }
    const fresh = writer.getCampaign(id);
    assert.equal(fresh.status, "cancelled");
    assert.equal(fresh.cancelEpoch, 1);
    assert.equal(fresh.nodes.find((n) => n.id === "u1").status, "failed");
    assert.equal(fresh.nodes.find((n) => n.id === "u2").status, "pending");
    assert.equal(fresh.nodes.find((n) => n.id === "u3").status, "pending");
    assert.equal(fresh.reports.filter((report) => report.kind === "p0").length, 0);
    const reservations = fresh.runtime?.capacity?.reservations || [];
    assert.ok(reservations.length >= 1, "至少记录过一次槽位租约");
    for (const record of reservations) assert.ok(record.releasedAt, `租约 ${record.id} 必须释放`);
    const snapshot = engine.capacityScheduler().snapshot();
    assert.equal(snapshot.inUse, 0);
    assert.equal(Object.values(snapshot.byCampaign || {}).reduce((sum, count) => sum + count, 0), 0);
  } finally {
    try { engine.close(); } catch { /* 清理失败不影响断言 */ }
    try { writer.close(); } catch { /* 清理失败不影响断言 */ }
    tmp.cleanup();
  }
});

test("W66 P0：pause 后释放慢 runner 不写 completed；resume 才允许新一轮执行", async () => {
  const tmp = makeTmpState({ prefix: "agent-cluster-w66-pause-" });
  const runner = makeGatedRunner();
  const { writer, engine } = makeCommitEngine(tmp.dir, runner);
  try {
    await engine.init();
    const started = await engine.startCampaign(baseRequest({
      objective: "W66 pause 栅栏回归",
      plan: { units: [{ title: "慢节点", prompt: "慢" }] },
    }));
    assert.equal(started.ok, true, started.campaign?.blockedReason);
    const id = started.campaign.id;
    await waitFor(() => runner.calls.length === 1 && writer.getCampaign(id)?.nodes[0]?.status === "running", { label: "u1 running" });

    const paused = engine.pause(id, { actor: "test" });
    assert.equal(paused.ok, true);
    assert.equal(paused.campaign.status, "paused");
    runner.release();
    await waitFor(() => writer.getCampaign(id)?.nodes[0]?.status === "pending", { label: "pause 后节点回 pending" });
    await waitFor(() => !engine.driving.has(id), { label: "pause 后 drive 退出" });
    let fresh = writer.getCampaign(id);
    assert.equal(fresh.status, "paused");
    assert.equal(fresh.nodes[0].status, "pending");
    assert.equal(runner.calls.length, 1, "pause 后不得写 completed 或重派节点");
    assert.equal(writer.listEntries(id).filter((e) => e.kind === "node.completed").length, 0);

    const resumed = engine.resume(id, { actor: "test" });
    assert.equal(resumed.ok, true);
    await waitFor(() => runner.calls.length === 2 && writer.getCampaign(id)?.nodes[0]?.status === "running", { label: "resume 后新 attempt 运行" });
    fresh = writer.getCampaign(id);
    assert.equal(fresh.nodes[0].attempts, 2);
    assert.equal(fresh.nodes[0].attemptId, "a0002");
    engine.cancel(id, { actor: "test" });
    runner.release();
    await waitFor(() => !engine.driving.has(id), { label: "cancel 后 drive 退出" });
    assert.equal(writer.getCampaign(id).status, "cancelled");
  } finally {
    try { engine.close(); } catch { /* 清理失败不影响断言 */ }
    try { writer.close(); } catch { /* 清理失败不影响断言 */ }
    tmp.cleanup();
  }
});

test("W66 P1：strictEnvelope 下 runner 排队超时保留 queue_timeout，不误判 envelope_gate、不发闸门 P0", async () => {
  const tmp = makeTmpState({ prefix: "agent-cluster-w66-p1-" });
  const { engine } = makeEngine(tmp.dir, { async execute() { throw new Error("placeholder"); } }, {
    modelCatalog: MODEL_CATALOG,
    strictEnvelope: true,
  });
  try {
    let occupied = true;
    const calls = [];
    engine.runner = {
      async execute({ campaign, node }) {
        calls.push({ campaignId: campaign.id, nodeId: node.id, attempt: node.attempts });
        assert.equal(occupied, true, "模拟全局执行槽位已被占满");
        return {
          status: "failed",
          code: "queue_timeout",
          reason: "排队等待执行槽位超过 25ms 仍无空闲容量",
          error: "queue_timeout: 排队等待执行槽位超过 25ms 仍无空闲容量",
          fixHints: ["检查全局并发与空闲槽位后重试"],
          sessionId: null,
          actualMode: null,
          modeUsed: null,
          text: "",
          tokens: { input: 0, output: 0 },
          envelope: null,
          envelopeErrors: [],
          structured: null,
          startReason: null,
        };
      },
    };
    await engine.init();
    const started = await engine.startCampaign(baseRequest({
      objective: "W66 queue_timeout 不误报 envelope",
      plan: { units: [{ title: "唯一排队单元", prompt: "排队" }] },
    }));
    assert.equal(started.ok, true, started.campaign?.blockedReason);
    const id = started.campaign.id;
    const final = await waitFor(() => {
      const current = engine.store.getCampaign(id);
      return current?.status === "blocked" ? current : null;
    }, { label: "queue_timeout campaign blocked", timeoutMs: 3000 }).then(() => engine.store.getCampaign(id));
    const unit = final.nodes.find((node) => node.kind === "unit");
    assert.equal(unit.status, "failed");
    assert.match(unit.error, /queue_timeout/);
    assert.match(unit.error, /无空闲容量/);
    assert.doesNotMatch(unit.error, /envelope|闸门/i);
    assert.equal(unit.result.code, "queue_timeout");
    assert.equal(unit.result.queueTimeout, true);
    assert.notEqual(final.blocked?.code, "envelope_gate");
    assert.equal(final.blocked?.code, "node_failed");
    assert.match(final.blockedReason, /queue_timeout|无空闲容量/);
    assert.equal(final.runtime?.envelope?.failures || 0, 0, "未实际执行的排队超时不得计入信封闸门失败");
    const entries = engine.ledger(id);
    assert.equal(entries.filter((e) => e.kind === "node.failed" && e.payload?.code === "envelope_gate").length, 0);
    assert.equal(entries.some((e) => JSON.stringify(e).includes("envelope 闸门失败")), false);
    const p0 = final.reports.filter((report) => report.kind === "p0");
    assert.ok(p0.length >= 1, "节点最终失败应正常停批汇报");
    for (const report of p0) {
      assert.doesNotMatch(report.text, /envelope|闸门|ENVELOPE_GATE/i);
      assert.match(report.text, /queue_timeout|无空闲容量|排队/);
    }
    assert.equal(calls.length, 2, "保持旧 retryLimit=1 契约：共 2 次尝试后停批，不死循环");
  } finally {
    try { engine.close(); } catch { /* 清理失败不影响断言 */ }
    tmp.cleanup();
  }
});
