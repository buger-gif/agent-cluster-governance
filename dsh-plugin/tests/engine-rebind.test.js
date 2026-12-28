/**
 * engine-rebind.test.js — 0007 §3 P1：监工换绑 + 影子子代理观测。
 *
 * 覆盖：
 * - rebindSupervisor：三处同源（supervisor/singleInterface/owner）、旧值入
 *   supervisorHistory、账本 campaign.supervisor.rebound、返回 {supervisor, previous}；
 * - fail-closed：目标会话不可用 409、非授权 agent 403、空 sessionId 422、终态 409；
 * - owner_unavailable：不消耗重试额度直接停批，换绑后 retry 可再次派发；
 * - observeSubagents：2 条 unmanaged、meta、数量不变不重复落账、服务缺失静默降级、
 *   runOne / supervisorTick 触发、不改变 status/acceptance、list/summary/get 投影。
 */
import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ClusterEngine } from "../lib/engine.js";
import { LedgerStore } from "../lib/ledger.js";
import {
  MODEL_CATALOG,
  baseRequest,
  makeRunner,
  settle,
} from "./fake-runner.mjs";

function makeCtx(over = {}) {
  return { get: (name) => over[name] ?? null };
}

function makeEngine(dir, ctx, runner = makeRunner()) {
  const store = new LedgerStore(dir);
  const engine = new ClusterEngine(ctx, {
    store,
    runner,
    config: { modelCatalog: MODEL_CATALOG },
    logger: () => {},
  });
  return { store, engine };
}

async function withDir(run) {
  const dir = mkdtempSync(join(tmpdir(), "agent-cluster-rebind-"));
  try {
    return await run(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** 手种一个可换绑的 campaign，避免为了换绑先跑一轮真实调度。 */
function seedCampaign(engine, over = {}) {
  const now = new Date().toISOString();
  const campaign = {
    id: "c1",
    objective: "换绑自测",
    status: "running",
    stage: "S1",
    topology: "single",
    workspace: { path: "/tmp/agent-cluster-rebind" },
    createdAt: now,
    updatedAt: now,
    owner: { sessionId: "sess-old", name: "old" },
    singleInterface: { sessionId: "sess-old" },
    supervisor: { sessionId: "sess-old", name: "old" },
    nodes: [],
    units: [],
    approvals: [],
    questions: [],
    events: [],
    policy: {},
    taskSpec: { risk: "r1", writeMode: "readOnly" },
    ...over,
  };
  engine.store.saveCampaign(campaign, "campaign.created", {});
  return campaign;
}

const PREVIOUS_OWNER = Object.freeze({
  principalId: "agent:sess-old",
  kind: "agent",
  origin: "tool",
  trust: "host",
});

const OUTSIDER = Object.freeze({
  principalId: "agent:sess-other",
  kind: "agent",
  origin: "tool",
  trust: "host",
});

const HUMAN = Object.freeze({
  principalId: "owner:local",
  kind: "human",
  origin: "panel",
  trust: "verified",
});

// ---------------------------------------------------------------------------
// rebindSupervisor
// ---------------------------------------------------------------------------

test("engine: rebindSupervisor 三处同源换绑、旧值入历史并落账", async () => {
  await withDir(async (dir) => {
    const ctx = makeCtx({
      agents: { get: (id) => (id === "sess-new" ? { name: "新监工" } : null) },
    });
    const { engine } = makeEngine(dir, ctx);
    await engine.init();
    seedCampaign(engine);

    const result = await engine.rebindSupervisor("c1", {
      sessionId: "sess-new",
      actor: PREVIOUS_OWNER,
    });
    assert.equal(result.ok, true);
    assert.equal(result.supervisor.sessionId, "sess-new");
    assert.equal(result.previous.sessionId, "sess-old");

    const campaign = engine.store.getCampaign("c1");
    assert.equal(campaign.supervisor.sessionId, "sess-new");
    assert.equal(campaign.supervisor.name, "新监工");
    assert.equal(campaign.singleInterface.sessionId, "sess-new");
    assert.equal(campaign.owner.sessionId, "sess-new");
    assert.equal(campaign.supervisorHistory.length, 1);
    assert.equal(campaign.supervisorHistory[0].from.supervisor.sessionId, "sess-old");
    assert.equal(campaign.supervisorHistory[0].actor.principalId, "agent:sess-old");

    const events = engine.store.listEntries("c1")
      .filter((entry) => entry.kind === "campaign.supervisor.rebound");
    assert.equal(events.length, 1);
    assert.equal(events[0].payload.from.supervisor.sessionId, "sess-old");
    assert.equal(events[0].payload.to.supervisor.sessionId, "sess-new");
    assert.equal(events[0].payload.to.owner.sessionId, "sess-new");
    assert.equal(events[0].payload.actor.principalId, "agent:sess-old");
  });
});

test("engine: rebindSupervisor 目标不可用/未授权/空 sessionId/终态 fail-closed", async () => {
  await withDir(async (dir) => {
    const ctx = makeCtx({
      agents: { get: (id) => (id === "sess-new" ? { name: "新监工" } : null) },
    });
    const { engine } = makeEngine(dir, ctx);
    await engine.init();
    seedCampaign(engine);

    const missing = await engine.rebindSupervisor("c1", {
      sessionId: "sess-ghost",
      actor: PREVIOUS_OWNER,
    });
    assert.equal(missing.ok, false);
    assert.equal(missing.status, 409);
    assert.equal(missing.code, "supervisor_session_unavailable");
    assert.ok(Array.isArray(missing.fixHints) && missing.fixHints.length > 0);

    const forbidden = await engine.rebindSupervisor("c1", {
      sessionId: "sess-new",
      actor: OUTSIDER,
    });
    assert.equal(forbidden.ok, false);
    assert.equal(forbidden.status, 403);
    assert.equal(forbidden.code, "rebind_not_allowed");
    assert.ok(Array.isArray(forbidden.fixHints) && forbidden.fixHints.length > 0);

    const empty = await engine.rebindSupervisor("c1", {
      sessionId: "   ",
      actor: PREVIOUS_OWNER,
    });
    assert.equal(empty.ok, false);
    assert.equal(empty.status, 422);
    assert.equal(empty.code, "session_id_required");

    // 已核验人类可以换绑（不要求是换绑前的 owner）。
    const human = await engine.rebindSupervisor("c1", {
      sessionId: "sess-new",
      actor: HUMAN,
    });
    assert.equal(human.ok, true);
    assert.equal(engine.store.getCampaign("c1").owner.sessionId, "sess-new");

    const campaign = engine.store.getCampaign("c1");
    campaign.status = "completed";
    engine.store.saveCampaign(campaign, "campaign.completed", {});
    const terminal = await engine.rebindSupervisor("c1", {
      sessionId: "sess-new",
      actor: HUMAN,
    });
    assert.equal(terminal.ok, false);
    assert.equal(terminal.status, 409);
    assert.equal(terminal.code, "campaign_terminal");
  });
});

test("engine: owner_unavailable 不重试直接停批，换绑后 retry 可再次派发", async () => {
  await withDir(async (dir) => {
    const inner = makeRunner();
    let first = true;
    const runner = {
      calls: inner.calls,
      release: () => inner.release(),
      async execute(args) {
        if (first) {
          first = false;
          inner.calls.push({ campaignId: args.campaign?.id, nodeId: args.node?.id, kind: args.node?.kind, ownerUnavailable: true });
          return {
            status: "failed",
            sessionId: null,
            text: "",
            tokens: { input: 0, output: 0 },
            code: "owner_unavailable",
            reason: "父会话 sess-old 不在运行（agents.get 返回空）",
            error: "owner_unavailable: 子代理模式启动失败：父会话 sess-old 不在运行",
            retryable: false,
            fatal: true,
            fixHints: ["重新绑定监工会话或重建 campaign"],
          };
        }
        return inner.execute(args);
      },
    };
    const ctx = makeCtx({
      agents: { get: (id) => (id === "sess-new" ? { name: "新监工" } : null) },
    });
    const { engine } = makeEngine(dir, ctx, runner);
    await engine.init();
    const { ok, campaign } = await engine.startCampaign(baseRequest({
      owner: { sessionId: "sess-old", name: "old" },
      singleInterface: { sessionId: "sess-old" },
      plan: { units: [{ title: "单结论", prompt: "读 a 给结论" }], verify: true },
    }));
    assert.equal(ok, true);

    let settled = await settle(engine, campaign.id);
    assert.equal(settled.status, "blocked");
    assert.equal(settled.blocked.code, "owner_unavailable");
    assert.ok(settled.blocked.fixHints.some((hint) => hint.includes("换绑")));
    const unitNode = settled.nodes.find((node) => node.kind === "unit");
    assert.equal(unitNode.status, "failed");
    assert.equal(unitNode.attempts, 1, "owner 失活不能消耗重试额度");
    assert.equal(runner.calls.length, 1);

    const rebound = await engine.rebindSupervisor(campaign.id, {
      sessionId: "sess-new",
      actor: PREVIOUS_OWNER,
    });
    assert.equal(rebound.ok, true);
    const retried = engine.retryNode(campaign.id, unitNode.id, { actor: PREVIOUS_OWNER });
    assert.equal(retried.ok, true);

    settled = await settle(engine, campaign.id);
    assert.equal(settled.status, "completed");
    assert.equal(settled.nodes.find((node) => node.id === unitNode.id).status, "completed");
    assert.equal(runner.calls.filter((call) => call.nodeId === unitNode.id).length, 2, "换绑后 retry 必须重新派发");
    assert.equal(runner.calls.filter((call) => call.nodeId === "verify").length, 1, "独立验收节点执行一次");
  });
});

// ---------------------------------------------------------------------------
// 影子子代理观测
// ---------------------------------------------------------------------------

const DESCENDANTS_A = Object.freeze([
  {
    id: "sub-1", activity: "running", mode: "subagent", label: "查资料", name: "researcher", parentId: "sess-a", depth: 1,
  },
  {
    id: "sub-2", activity: "idle", mode: "subagent", label: "写代码", parentId: "sess-a", depth: 1,
  },
]);

function seedObservedCampaign(engine, over = {}) {
  return seedCampaign(engine, {
    status: "running",
    nodes: [
      { id: "u1", kind: "unit", title: "单元一", status: "pending", sessionId: "sess-a", deps: [], tokens: { input: 0, output: 0 } },
    ],
    units: [{ id: "u1", title: "单元一", nodeId: "u1", status: "pending" }],
    ...over,
  });
}

test("engine: observeSubagents 落 2 条 unmanaged，数量不变不重复落账", async () => {
  await withDir(async (dir) => {
    const ctx = makeCtx({
      subagents: {
        listDescendants: async (sessionId) => (sessionId === "sess-a" ? DESCENDANTS_A : []),
      },
    });
    const { engine } = makeEngine(dir, ctx);
    await engine.init();
    seedObservedCampaign(engine);

    const first = await engine.observeSubagents(engine.store.getCampaign("c1"), {
      sessionIds: ["sess-a"],
      nodeId: "u1",
    });
    assert.equal(first.length, 2);

    const stored = engine.store.getCampaign("c1");
    assert.equal(stored.observedSubagents.length, 2);
    for (const item of stored.observedSubagents) {
      assert.equal(item.governance, "unmanaged");
      assert.equal(item.sessionId, "sess-a");
      assert.equal(item.nodeId, "u1");
      assert.equal(item.mode, "subagent");
      assert.ok(item.observedAt);
    }
    assert.equal(stored.observedSubagentsMeta.count, 2);
    assert.equal(stored.observedSubagentsMeta.source, "subagents.listDescendants");
    assert.equal(stored.status, "running", "观测不改变 campaign.status");
    assert.equal(stored.units[0].status, "pending", "观测不参与验收");

    const countEvents = () => engine.store.listEntries("c1")
      .filter((entry) => entry.kind === "campaign.subagents.observed").length;
    assert.equal(countEvents(), 1);
    await engine.observeSubagents(stored, { sessionIds: ["sess-a"], nodeId: "u1" });
    assert.equal(countEvents(), 1, "数量不变不能重复写同质事件");
  });
});

test("engine: observeSubagents 服务缺失/抛错静默降级，不阻塞也不改状态", async () => {
  await withDir(async (dir) => {
    const noService = makeEngine(dir, makeCtx());
    await noService.engine.init();
    seedObservedCampaign(noService.engine);
    const none = await noService.engine.observeSubagents(noService.engine.store.getCampaign("c1"), { sessionIds: ["sess-a"] });
    assert.equal(none, null);
    assert.equal(noService.engine.store.getCampaign("c1").status, "running");
    assert.equal(noService.engine.store.getCampaign("c1").observedSubagents, undefined);
  });

  await withDir(async (dir) => {
    const throwing = makeEngine(dir, makeCtx({
      subagents: {
        listDescendants: async () => {
          throw new Error("host subagents unavailable");
        },
      },
    }));
    await throwing.engine.init();
    seedObservedCampaign(throwing.engine);
    await assert.doesNotReject(
      throwing.engine.observeSubagents(throwing.engine.store.getCampaign("c1"), { sessionIds: ["sess-a"] }),
    );
    const stored = throwing.engine.store.getCampaign("c1");
    assert.equal(stored.status, "running");
    assert.equal(stored.observedSubagentsMeta.unsupported, true);
  });
});

test("engine: runOne 完成后观测、supervisorTick 刷新，list/summary/get 带数量与提示", async () => {
  await withDir(async (dir) => {
    const ctx = makeCtx({
      subagents: {
        listDescendants: async (sessionId) => (sessionId === "sess-a" ? DESCENDANTS_A : []),
      },
    });
    const { engine } = makeEngine(dir, ctx);
    await engine.init();
    seedObservedCampaign(engine);
    const campaign = engine.store.getCampaign("c1");
    const node = campaign.nodes.find((item) => item.id === "u1");
    engine.runOneAttempt = async () => {
      node.status = "completed";
      return "ok";
    };
    await engine.runOne(campaign, node);
    assert.equal(engine.store.getCampaign("c1").observedSubagents.length, 2);

    const summary = engine.summary("c1");
    assert.equal(summary.observedSubagents, 2);
    assert.equal(summary.observedSubagentsUnmanaged, true);
    assert.equal(summary.status, "running");
    assert.equal(summary.acceptedUnits, 0);
    const listed = engine.list().find((item) => item.id === "c1");
    assert.equal(listed.observedSubagents, 2);
    assert.equal(listed.observedSubagentsUnmanaged, true);
    const view = engine.get("c1");
    assert.equal(view.observedSubagents.length, 2, "get() 保留明细数组供面板详情渲染");
    assert.equal(view.observedSubagentsCount, 2);
    assert.equal(view.observedSubagentsUnmanaged, true);

    // supervisorTick 对 running 且节点带 sessionId 的 campaign 刷新观测。
    seedCampaign(engine, {
      id: "c2",
      status: "running",
      nodes: [{ id: "u1", kind: "unit", status: "running", sessionId: "sess-a", deps: [], tokens: { input: 0, output: 0 } }],
      units: [{ id: "u1", status: "pending" }],
    });
    engine.schedule = () => null;
    await engine.supervisorTick();
    const second = engine.store.getCampaign("c2");
    assert.equal(second.observedSubagents.length, 2);
    assert.equal(second.status, "running");
    assert.equal(second.units[0].status, "pending");
  });
});

test("engine: owner 失活只看错误文本（无结构化 code）也停批且不消耗重试", async () => {
  await withDir(async (dir) => {
    let first = true;
    const inner = makeRunner();
    const runner = {
      calls: inner.calls,
      steerCalls: inner.steerCalls,
      release: inner.release,
      async execute(args) {
        if (!first) return inner.execute(args);
        first = false;
        inner.calls.push({ nodeId: args.node?.id, textOnly: true });
        return {
          status: "failed",
          sessionId: null,
          text: "",
          tokens: { input: 0, output: 0 },
          error: "parent agent is not live: 父会话 sess-old 不在运行",
        };
      },
    };
    const { engine } = makeEngine(dir, makeCtx(), runner);
    const { ok, campaign } = await engine.startCampaign(baseRequest({
      owner: { sessionId: "sess-old", name: "old" },
      singleInterface: { sessionId: "sess-old" },
      plan: { units: [{ title: "单结论", prompt: "读 a 给结论" }], verify: true },
    }));
    assert.equal(ok, true);
    const settled = await settle(engine, campaign.id);
    assert.equal(settled.status, "blocked");
    assert.equal(settled.blocked.code, "owner_unavailable");
    assert.equal(settled.blocked.evidence.code, "owner_unavailable");
    assert.ok(settled.blocked.fixHints.some((hint) => hint.includes("换绑")));
    assert.equal(settled.nodes.find((node) => node.kind === "unit").attempts, 1);
    assert.equal(runner.calls.length, 1, "文本命中 owner 失活也不能重试第二次");
  });
});
