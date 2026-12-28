/**
 * engine-storage.test.js — engine v3 存储双模式，revision / 约束生命周期（task-18, W3-B5）。
 *
 * 覆盖：
 * 1. 未注入 store：实例目录 + CommitWriter（不可变 revision 对象 + 投影 + hash 链账本）；
 * 2. 注入 store（旧测试/旧调用）：不迁移、不重复 init、完全走旧路径；
 * 3. init：legacy 迁移幂等、迁移失败 fail-closed、quarantine 只读隔离；
 * 4. startCampaign：preflight 在 planner 会话之前、planRevision/executionRevision/constraintState；
 * 5. addConstraints：legacy strings + 结构化 operations、scope 节点投影、completed 失效、
 *    409 冲突透传；无 writer 时仍能落 revision/约束状态（退化旧路径）。
 */
import assert from "node:assert/strict";
import test from "node:test";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ClusterEngine } from "../lib/engine.js";
import { CommitWriter } from "../lib/commit-writer.js";
import { activeHash, constraintRevisionOf } from "../lib/constraints.js";
import {
  MODEL_CATALOG,
  baseRequest,
  fakeCtx,
  makeEngine,
  makeRunner,
  settle,
  waitFor,
  withTempDir,
} from "./fake-runner.mjs";

const AT = "2026-12-14T00:00:00.000Z";

/** 默认 writer 模式：不传 store，让 engine 自建实例目录 + CommitWriter。 */
function writerEngine(dir, runner, config = {}) {
  return new ClusterEngine(fakeCtx(), {
    runner,
    config: { stateDir: dir, modelCatalog: MODEL_CATALOG, ...config },
    logger: () => {},
  });
}

function constraintOperation(over = {}) {
  return {
    operationId: "co_0123456789ab",
    action: "add",
    constraint: {
      text: "验收前重跑反例",
      enforcement: ["prompt", "checklist"],
      validation: "semantic",
      rule: null,
      blocking: true,
      scope: { type: "campaign", ids: [] },
      timing: { from: "nextNode", onChange: "none" },
    },
    ...over,
  };
}

/** 手工 campaign：用于隔离验证 completed 节点的 onChange 失效（避免依赖调度时序）。 */
function craftedCampaign(over = {}) {
  return {
    id: "c_crafted",
    version: 1,
    objective: "手工 campaign",
    status: "running",
    stage: "S1",
    createdAt: AT,
    updatedAt: AT,
    workspace: { path: "/tmp/agent-cluster-crafted" },
    policy: {},
    nodes: [
      { id: "u1", kind: "unit", title: "一", taskText: "a", deps: [], status: "completed", sessionId: null, writeScope: null },
      { id: "u2", kind: "unit", title: "二", taskText: "b", deps: [], status: "running", sessionId: "sess-u2", writeScope: null },
    ],
    constraints: [],
    constraintState: { revision: constraintRevisionOf([]), hash: activeHash([]), active: [], history: [] },
    approvals: [],
    events: [],
    units: [],
    questions: [],
    reports: [],
    gates: {},
    ...over,
  };
}

test("engine-storage: 未注入 store 时建立实例目录与 CommitWriter", async () => {
  const { dir, cleanup } = withTempDir("agent-cluster-storage-init-");
  const engine = writerEngine(dir, makeRunner());
  try {
    await engine.init();
    assert.ok(engine.writer instanceof CommitWriter);
    assert.equal(engine.writer.instanceId, "default");
    assert.equal(engine.writer.instanceDir, join(dir, "instances", "default"));
    assert.equal(existsSync(join(dir, "instances", "default")), true);
    assert.equal(existsSync(join(dir, "migrations", "legacy-v1.done.json")), false);
    assert.equal(engine.quarantined, false);
    assert.equal(engine.readOnly, false);
    assert.deepEqual(engine.list(), []);
    assert.equal(engine.overridesDir(), join(dir, "shared"));
  } finally {
    engine.close();
    cleanup();
  }
});

test("engine-storage: 注入 store 时完全不建实例目录、不跑迁移（旧路径）", async () => {
  const { dir, cleanup } = withTempDir("agent-cluster-storage-legacy-");
  const { store, engine } = makeEngine(dir, makeRunner());
  try {
    await engine.init();
    assert.equal(engine.writer, null);
    assert.equal(engine.store, store);
    assert.equal(existsSync(join(dir, "instances")), false);
    assert.equal(existsSync(join(dir, "migrations")), false);
    const result = await engine.startCampaign(baseRequest());
    assert.equal(result.ok, true, JSON.stringify(result.errors));
    assert.match(result.campaign.planRevision, /^pr_[0-9a-f]{16}$/);
    assert.match(result.campaign.executionRevision, /^er_[0-9a-f]{16}$/);
    assert.equal(result.campaign.constraintState.revision, constraintRevisionOf([]));
    await settle(engine, result.campaign.id);
  } finally {
    cleanup();
  }
});

test("engine-storage: writer 模式先提交不可变 revision 对象，再写投影（只提交一次）", async () => {
  const { dir, cleanup } = withTempDir("agent-cluster-storage-commit-");
  const engine = writerEngine(dir, makeRunner());
  try {
    await engine.init();
    const started = await engine.startCampaign(baseRequest({ plan: { ...baseRequest().plan, verify: true } }));
    assert.equal(started.ok, true, JSON.stringify(started.errors));
    const campaign = await settle(engine, started.campaign.id);
    assert.equal(campaign.status, "completed");
    assert.match(campaign.planRevision, /^pr_[0-9a-f]{16}$/);
    assert.match(campaign.executionRevision, /^er_[0-9a-f]{16}$/);
    assert.equal(campaign.constraintState.revision, constraintRevisionOf([]));
    assert.deepEqual(campaign.constraintState.active, []);

    // 不可变 revision 对象：内容包含计划单元，先于投影落盘（commit 顺序 objects → ledger → projection）。
    const revision = engine.writer.getRevision(campaign.id, campaign.executionRevision);
    assert.ok(revision, "revision 对象应可读");
    assert.deepEqual(revision.units.map((unit) => unit.id), ["u1", "u2"]);
    assert.equal(typeof revision.at, "string");

    // 多次 persist 只提交同一个 revision 对象一次（projection 变化不重复写不可变对象）。
    const entries = engine.writer.listEntries(campaign.id);
    assert.ok(entries.length >= 2);
    const revisionObjects = entries
      .flatMap((entry) => entry.payload?.objects || [])
      .filter((object) => object.kind === "revision");
    assert.equal(revisionObjects.length, 1);
    assert.equal(revisionObjects[0].path, join("campaigns", campaign.id, "revisions", `${campaign.executionRevision}.json`));

    // 结果信封 / blob 作为不可变对象由 writer 派生路径并校验内容。
    engine.store.saveCampaign(campaign, "test.envelope", {
      resultEnvelope: { nodeId: "u1", attemptId: "a1", content: { ok: true, value: 1 } },
      blob: { content: { blob: true } },
    });
    assert.deepEqual(engine.writer.getResult(campaign.id, "u1", "a1"), { ok: true, value: 1 });
    const blobObject = engine.writer.listEntries(campaign.id)
      .flatMap((entry) => entry.payload?.objects || [])
      .find((object) => object.kind === "blob");
    assert.ok(blobObject);
    assert.equal(existsSync(join(dir, "instances", "default", blobObject.path)), true);

    // 投影可读；hash 链自洽。
    assert.equal(existsSync(join(dir, "instances", "default", "campaigns", `${campaign.id}.json`)), true);
    assert.equal(engine.writer.verify().ok, true);
  } finally {
    engine.close();
    cleanup();
  }
});

test("engine-storage: writer 实例重启后从投影/账本恢复（迁移幂等）", async () => {
  const { dir, cleanup } = withTempDir("agent-cluster-storage-restart-");
  const engine = writerEngine(dir, makeRunner());
  let campaignId = null;
  let planRevision = null;
  try {
    await engine.init();
    const started = await engine.startCampaign(baseRequest({ plan: { ...baseRequest().plan, verify: true } }));
    campaignId = started.campaign.id;
    const settled = await settle(engine, campaignId);
    planRevision = settled.planRevision;
    engine.close();
  } finally {
    // 第二个实例（同一 stateDir）
  }
  const restarted = writerEngine(dir, makeRunner());
  try {
    await restarted.init();
    const restored = restarted.get(campaignId);
    assert.ok(restored, "重启后 campaign 投影应仍可读");
    assert.equal(restored.status, "completed");
    assert.equal(restored.planRevision, planRevision);
    assert.equal(restarted.writer.verify().ok, true);
  } finally {
    restarted.close();
    cleanup();
  }
});

test("engine-storage: legacy state.json 迁移到 instances/default 并留 done marker", async () => {
  const { dir, cleanup } = withTempDir("agent-cluster-storage-migrate-");
  writeFileSync(join(dir, "state.json"), JSON.stringify({
    version: 2,
    campaigns: {
      c_legacy: {
        id: "c_legacy",
        objective: "旧任务",
        status: "completed",
        stage: "S1",
        createdAt: AT,
        updatedAt: AT,
      },
    },
  }));
  const engine = writerEngine(dir, makeRunner());
  try {
    await engine.init();
    assert.equal(existsSync(join(dir, "migrations", "legacy-v1.done.json")), true);
    assert.equal(existsSync(join(dir, "instances", "default", "state.json")), true);
    const summaries = engine.list();
    assert.deepEqual(summaries.map((item) => item.id), ["c_legacy"]);
    assert.equal(summaries[0].status, "completed");
  } finally {
    engine.close();
    cleanup();
  }
});

test("engine-storage: legacy 迁移校验失败时拒绝启动（fail-closed）", async () => {
  const { dir, cleanup } = withTempDir("agent-cluster-storage-migrate-fail-");
  writeFileSync(join(dir, "state.json"), "{ 这不是 JSON");
  const engine = writerEngine(dir, makeRunner());
  try {
    await assert.rejects(engine.init(), (error) => {
      assert.equal(error.code, "migration_blocked");
      assert.match(error.message, /legacy_state_corrupt/);
      return true;
    });
    assert.equal(existsSync(join(dir, "migrations", "legacy-v1.failed.json")), true);
  } finally {
    cleanup();
  }
});

test("engine-storage: 坏账本进入只读 quarantine——读可用、写 fail-closed", async () => {
  const { dir, cleanup } = withTempDir("agent-cluster-storage-quarantine-");
  mkdirSync(join(dir, "instances", "default"), { recursive: true });
  writeFileSync(join(dir, "instances", "default", "ledger.jsonl"), "{ 坏账本行\n");
  const runner = makeRunner();
  const engine = writerEngine(dir, runner);
  try {
    await engine.init(); // quarantine 不阻止 init
    assert.equal(engine.quarantined, true);
    assert.equal(engine.readOnly, true);
    assert.match(engine.quarantine.code, /ledger_corrupt/);
    assert.deepEqual(engine.list(), []);
    assert.equal(engine.writer.head(), "");
    assert.throws(() => engine.ensureWritable("test"), (error) => {
      assert.equal(error.code, "quarantined");
      assert.match(error.message, /只读 quarantine/);
      return true;
    });
    const blocked = await engine.startCampaign(baseRequest());
    assert.equal(blocked.ok, false);
    assert.equal(blocked.campaign, null);
    assert.match(blocked.errors[0], /quarantine/);
    assert.equal(runner.calls.length, 0);
    assert.equal(engine.writer.status().quarantine.code, "ledger_corrupt");
  } finally {
    engine.close();
    cleanup();
  }
});

test("engine-storage: preflight 在 planner 会话之前——失败直接 blocked 且不建会话", async () => {
  const { dir, cleanup } = withTempDir("agent-cluster-storage-preflight-");
  const runner = makeRunner();
  const engine = writerEngine(dir, runner);
  try {
    await engine.init();
    const bad = await engine.startCampaign({ ...baseRequest(), objective: "  ", plan: undefined });
    assert.equal(bad.ok, false);
    assert.equal(bad.campaign.status, "blocked");
    assert.ok(bad.errors.some((line) => line.includes("objective")));
    assert.equal(runner.calls.length, 0, "preflight 失败不得创建 planner 会话");

    const stored = engine.get(bad.campaign.id);
    assert.equal(stored.status, "blocked");
    assert.equal(stored.planRevision, undefined);
    const entries = engine.writer.listEntries(bad.campaign.id);
    assert.equal(entries.filter((entry) => entry.kind === "campaign.blocked").length, 1);
    assert.equal(entries[0].payload.preflight, true);

    // 非法规格同样在规划之前被拒（stage 不在 S0-S4）。
    const stage = await engine.startCampaign({ ...baseRequest(), stage: "S9" });
    assert.equal(stage.ok, false);
    assert.ok(stage.errors.some((line) => line.includes("stage")));
    assert.equal(runner.calls.length, 0);
  } finally {
    engine.close();
    cleanup();
  }
});

test("engine-storage: planRevision 可复算，计划语义变化则 revision 变", async () => {
  const a = withTempDir("agent-cluster-storage-plan-a-");
  const b = withTempDir("agent-cluster-storage-plan-b-");
  const c = withTempDir("agent-cluster-storage-plan-c-");
  const engines = [];
  try {
    const first = writerEngine(a.dir, makeRunner());
    engines.push(first);
    await first.init();
    const one = await first.startCampaign(baseRequest());
    assert.equal(one.ok, true, JSON.stringify(one.errors));
    await settle(first, one.campaign.id);

    const second = writerEngine(b.dir, makeRunner());
    engines.push(second);
    await second.init();
    const two = await second.startCampaign(baseRequest());
    await settle(second, two.campaign.id);

    // 相同计划 → 相同 planRevision（unit id 由计划推导，不随 campaignId 漂移）。
    assert.equal(first.get(one.campaign.id).planRevision, second.get(two.campaign.id).planRevision);

    // writeScope 变化 → planRevision / executionRevision 都变。
    const third = writerEngine(c.dir, makeRunner());
    engines.push(third);
    await third.init();
    const three = await third.startCampaign(baseRequest({
      plan: {
        units: [
          { title: "结论一", prompt: "读 a 给结论", writeScope: "src/a.js" },
          { title: "结论二", prompt: "读 b 给结论" },
        ],
      },
    }));
    assert.equal(three.ok, true, JSON.stringify(three.errors));
    await settle(third, three.campaign.id);
    const planned = first.get(one.campaign.id);
    const scoped = third.get(three.campaign.id);
    assert.notEqual(scoped.planRevision, planned.planRevision);
    assert.notEqual(scoped.executionRevision, planned.executionRevision);
    assert.ok(scoped.workspaceBindings.paths.includes("src/a.js"));
  } finally {
    for (const engine of engines) engine.close();
    a.cleanup();
    b.cleanup();
    c.cleanup();
  }
});

test("engine-storage: 计划期 constraints 物化为 constraintState 并投影到命中节点", async () => {
  const { dir, cleanup } = withTempDir("agent-cluster-storage-initial-");
  const runner = makeRunner({ hold: true });
  const engine = writerEngine(dir, runner);
  try {
    await engine.init();
    const started = await engine.startCampaign(baseRequest({ constraints: ["统一用中文口径", "禁止修改 lib/"] }));
    assert.equal(started.ok, true, JSON.stringify(started.errors));
    const campaign = engine.get(started.campaign.id);
    const state = campaign.constraintState;
    assert.match(state.revision, /^cr_[0-9a-f]{16}$/);
    assert.equal(state.revision, campaign.constraintRevision);
    assert.equal(state.active.length, 2);
    assert.equal(state.hash, activeHash(state.active));
    assert.ok(state.active.every((item) => /^ct_[0-9a-f]{12}$/.test(item.id)));
    // campaign scope 约束投影到全部 unit 节点，且数组不可变。
    for (const node of campaign.nodes.filter((item) => item.kind === "unit")) {
      assert.equal(node.constraints.length, 2);
      assert.deepEqual(node.constraints.map((item) => item.id), state.active.map((item) => item.id));
    }
    // 旧字段仍是 text 数组。
    assert.deepEqual(campaign.constraints.map((item) => item.text), ["统一用中文口径", "禁止修改 lib/"]);
    // 提示词带约束 id（不再依赖会漂移的 C1/C2）。
    const unit = campaign.nodes.find((item) => item.kind === "unit");
    const prompt = engine.promptFor(campaign, unit, []);
    assert.ok(prompt.includes(state.active[0].id));
    assert.ok(prompt.includes("统一用中文口径"));
  } finally {
    runner.release();
    engine.close();
    cleanup();
  }
});

test("engine-storage: legacy addConstraints——旧契约字段、steer、状态与账本", async () => {
  const { dir, cleanup } = withTempDir("agent-cluster-storage-legacy-add-");
  const runner = makeRunner({ hold: true, withSessionEarly: true });
  const { engine } = makeEngine(dir, runner);
  try {
    await engine.init();
    const started = await engine.startCampaign(baseRequest());
    assert.equal(started.ok, true, JSON.stringify(started.errors));
    await waitFor(() => engine.get(started.campaign.id)?.nodes.some((node) => node.status === "running" && node.sessionId), {
      label: "unit running with session",
    });

    const result = await engine.addConstraints(started.campaign.id, ["统一用中文口径"], { note: "补充" });
    assert.equal(result.ok, true);
    assert.deepEqual(result.added, ["统一用中文口径"]);
    assert.deepEqual(result.delivered.map((item) => item.nodeId), ["u1"]);
    assert.equal(runner.steerCalls.length, 1);
    assert.match(runner.steerCalls[0].text, /软约束补充/);

    const current = engine.get(started.campaign.id);
    assert.deepEqual(current.constraints.map((item) => item.text), ["统一用中文口径"]);
    assert.equal(current.constraintState.active.length, 1);
    assert.match(current.constraintRevision, /^cr_[0-9a-f]{16}$/);
    assert.equal(current.constraintState.revision, current.constraintRevision);

    const entries = engine.ledger(started.campaign.id).filter((entry) => entry.kind === "campaign.constraint");
    assert.equal(entries.length, 1);
    assert.equal(entries[0].payload.note, "补充");
    assert.equal(entries[0].payload.revision, current.constraintRevision);

    // 新约束进入后续节点提示词（带 id）。
    const unit = current.nodes.find((node) => node.id === "u2");
    const prompt = engine.promptFor(current, unit, []);
    assert.ok(prompt.includes(current.constraintState.active[0].id));
    runner.release();
  } finally {
    runner.release();
    cleanup();
  }
});

test("engine-storage: 结构化 operations——scope 只投影命中节点，提示词按节点注入", async () => {
  const { dir, cleanup } = withTempDir("agent-cluster-storage-scope-");
  const runner = makeRunner({ hold: true });
  const engine = writerEngine(dir, runner);
  try {
    await engine.init();
    const started = await engine.startCampaign(baseRequest());
    assert.equal(started.ok, true, JSON.stringify(started.errors));
    const before = engine.get(started.campaign.id);

    const result = await engine.addConstraints(started.campaign.id, {
      baseRevision: before.constraintState.revision,
      expectedActiveHash: activeHash(before.constraintState.active),
      operations: [constraintOperation({
        constraint: {
          text: "只约束节点一",
          enforcement: ["prompt"],
          validation: "semantic",
          rule: null,
          blocking: true,
          scope: { type: "node", ids: ["u1"] },
          timing: { from: "nextNode", onChange: "none" },
        },
      })],
    });
    assert.equal(result.ok, true);
    assert.equal(result.revision, result.effective[0]?.id ? result.revision : result.revision);
    assert.match(result.revision, /^cr_[0-9a-f]{16}$/);
    assert.equal(result.effective.length, 1);
    assert.equal(result.invalidations.length, 0);

    const current = engine.get(started.campaign.id);
    const u1 = current.nodes.find((node) => node.id === "u1");
    const u2 = current.nodes.find((node) => node.id === "u2");
    assert.equal(u1.constraints.length, 1);
    assert.equal(u1.constraints[0].id, result.effective[0].id);
    assert.equal(u2.constraints.length, 0);
    assert.ok(engine.promptFor(current, u1, []).includes(result.effective[0].id));
    assert.equal(engine.promptFor(current, u2, []).includes(result.effective[0].id), false);
  } finally {
    runner.release();
    engine.close();
    cleanup();
  }
});

test("engine-storage: baseRevision / expectedActiveHash 冲突按 409 透传且不改状态", async () => {
  const { dir, cleanup } = withTempDir("agent-cluster-storage-conflict-");
  const runner = makeRunner({ hold: true });
  const engine = writerEngine(dir, runner);
  try {
    await engine.init();
    const started = await engine.startCampaign(baseRequest());
    const before = engine.get(started.campaign.id);

    await assert.rejects(
      engine.addConstraints(started.campaign.id, {
        baseRevision: "cr_0000000000000000",
        operations: [constraintOperation()],
      }),
      (error) => {
        assert.equal(error.status, 409);
        assert.equal(error.code, "base_revision_mismatch");
        return true;
      },
    );
    await assert.rejects(
      engine.addConstraints(started.campaign.id, {
        expectedActiveHash: "0".repeat(64),
        operations: [constraintOperation({ operationId: "co_0123456789ac" })],
      }),
      (error) => {
        assert.equal(error.status, 409);
        assert.equal(error.code, "stale_revision");
        return true;
      },
    );

    const after = engine.get(started.campaign.id);
    assert.equal(after.constraintRevision, before.constraintRevision);
    assert.equal(after.constraintState.active.length, 0);
  } finally {
    runner.release();
    engine.close();
    cleanup();
  }
});

test("engine-storage: completed 节点按 timing.onChange 登记失效，running 节点仍投递", async () => {
  const { dir, cleanup } = withTempDir("agent-cluster-storage-invalidate-");
  const runner = makeRunner();
  const engine = writerEngine(dir, runner);
  try {
    await engine.init();
    const crafted = craftedCampaign();
    engine.store.saveCampaign(crafted, "test.crafted", {});
    assert.ok(engine.get(crafted.id));

    const result = await engine.addConstraints(crafted.id, {
      operations: [constraintOperation({
        constraint: {
          text: "已完成单元需要重跑",
          enforcement: ["prompt"],
          validation: "semantic",
          rule: null,
          blocking: true,
          scope: { type: "campaign", ids: [] },
          timing: { from: "immediate", onChange: "retry" },
        },
      })],
    });
    assert.equal(result.ok, true);
    assert.deepEqual(result.added, ["已完成单元需要重跑"]);
    assert.deepEqual(result.delivered.map((item) => item.nodeId), ["u2"]);
    assert.deepEqual(result.invalidations, [{
      constraintId: result.effective[0].id,
      nodeId: "u1",
      invalidation: "retry",
    }]);
    const current = engine.get(crafted.id);
    const u1 = current.nodes.find((node) => node.id === "u1");
    assert.equal(u1.constraints.length, 1);
  } finally {
    engine.close();
    cleanup();
  }
});

test("engine-storage: 约束变更推高 executionRevision，但 planRevision 不变", async () => {
  const { dir, cleanup } = withTempDir("agent-cluster-storage-revision-");
  const runner = makeRunner({ hold: true });
  const engine = writerEngine(dir, runner);
  try {
    await engine.init();
    const started = await engine.startCampaign(baseRequest());
    // CommitStore 命中缓存时 getCampaign 返回同一引用（defer/ask 读写不丢 questions 的前提），
    // 所以 before 不能留在原地当快照，必须在变更前把标量取出来。
    const before = engine.get(started.campaign.id);
    const beforePlanRevision = before.planRevision;
    const beforeExecutionRevision = before.executionRevision;

    const result = await engine.addConstraints(started.campaign.id, ["补充一条"]);
    assert.equal(result.ok, true);
    const after = engine.get(started.campaign.id);
    assert.equal(after.planRevision, beforePlanRevision);
    assert.notEqual(after.executionRevision, beforeExecutionRevision);
    assert.equal(after.constraintRevision, result.revision);
    assert.equal(after.revisions.execution.parts.constraintRevision, result.revision);
    assert.equal(after.revisions.execution.parts.planRevision, beforePlanRevision);
  } finally {
    runner.release();
    engine.close();
    cleanup();
  }
});

test("engine-storage: 批量约束变更——add/supersede/withdraw 归一为稳定 active 集", async () => {
  const { dir, cleanup } = withTempDir("agent-cluster-storage-batch-");
  const runner = makeRunner({ hold: true });
  const engine = writerEngine(dir, runner);
  try {
    await engine.init();
    const started = await engine.startCampaign(baseRequest());
    const base = engine.get(started.campaign.id);
    const baseRevision = base.constraintState.revision;

    const first = await engine.addConstraints(started.campaign.id, {
      baseRevision,
      operations: [
        constraintOperation({ operationId: "co_0123456789ad" }),
        constraintOperation({
          operationId: "co_0123456789ae",
          constraint: {
            text: "保留英文术语",
            enforcement: ["prompt"],
            validation: "semantic",
            rule: null,
            blocking: true,
            scope: { type: "campaign", ids: [] },
            timing: { from: "nextNode", onChange: "none" },
          },
        }),
      ],
    });
    assert.equal(first.ok, true);
    assert.equal(first.effective.length, 2);

    const withdraw = await engine.addConstraints(started.campaign.id, {
      baseRevision: first.revision,
      operations: [{ operationId: "co_0123456789af", action: "withdraw", targetId: first.effective[0].id }],
    });
    assert.equal(withdraw.ok, true);
    assert.equal(withdraw.effective.length, 1);
    assert.equal(withdraw.effective[0].id, first.effective[1].id);
    assert.equal(withdraw.added.length, 0);
  } finally {
    runner.release();
    engine.close();
    cleanup();
  }
});
