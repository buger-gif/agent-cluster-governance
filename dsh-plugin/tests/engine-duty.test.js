/**
 * engine-duty.test.js — 0012 §5/§6/§8：duty 派生、tick single-flight、心跳、唤醒投递。
 *
 * 覆盖（每条都对应 spec 里的一条硬要求）：
 * - deriveDuty 覆盖 9 类待办（blocked / p0.unacked / awaiting-human / restart.interrupted /
 *   node.failed / planned.unscheduled / projectOwner.absent / goal.premature_complete / charter.deviation）；
 * - blocked 不再被 supervisorTick 静默跳过；
 * - tick single-flight + 持久 tickSeq（重启不回退）；
 * - guardProgress 看节点心跳，而不是只看 lastProgressAt；
 * - 唤醒一律 agent.steer，无 steer 才降级 followup 并记日志；
 * - reconcile 重建 duty：终态 campaign 残留结案，目标级 premature 标记保留；
 * - report 的 0012 必填字段有确定默认值。
 */
import assert from "node:assert/strict";
import test from "node:test";
import { createHash } from "node:crypto";
import { ClusterEngine } from "../lib/engine.js";
import { projectOwnerIdFor } from "../lib/project-owner-registry.js";
import { LedgerStore } from "../lib/ledger.js";
import { withTempDir } from "./fake-runner.mjs";

const MODEL_CATALOG = [
  { provider: "moonshot", model: "kimi-k3", name: "Kimi K3", tier: 3 },
];

function projectOwnerBusyId(sessionId, busySinceMs, seq = 1) {
  const base = `plugin-project-owner-busy:${createHash("sha256").update(`${sessionId}:${busySinceMs}`).digest("hex").slice(0, 12)}`;
  return seq > 1 ? `${base}:${seq}` : base;
}

function makeEngine(dir, {
  config = {}, ctx = { get: () => null }, logger = () => {}, runner = {},
} = {}) {
  return new ClusterEngine(ctx, {
    store: new LedgerStore(dir),
    runner,
    config: { modelCatalog: MODEL_CATALOG, ...config },
    logger,
  });
}

/** 最小可用 campaign：只给派生/交付需要的字段，避免为了一个字段跑完整执行环。 */
function campaignOf(id, over = {}) {
  const at = new Date().toISOString();
  return {
    id,
    objective: `目标 ${id}`,
    status: "running",
    createdAt: at,
    updatedAt: at,
    nodes: [],
    units: [],
    reports: [],
    approvals: [],
    events: [],
    plan: { revision: 1 },
    policy: {},
    ...over,
  };
}

function save(engine, campaign) {
  engine.store.saveCampaign(campaign, "campaign.created", {});
  return campaign;
}

function kindsOf(engine, campaigns) {
  return [...new Set(engine.deriveDuty({ campaigns }).map((item) => item.kind))].sort();
}

test("duty: deriveDuty 覆盖 0012 §5 的九类待办", async () => {
  const { dir, cleanup } = withTempDir("agent-cluster-duty-");
  try {
    const engine = makeEngine(dir);
    await engine.init();
    // projectOwner.absent 只在「工作区登记过项目负责人但当前没有在岗 primary」时派生（时间流逝/未调工具不触发）：
    // 先认领再撤销，得到一个真实存在的空工作区（不靠伪造内部状态）。
    const claimed = engine.claimProjectOwner({ workspaceId: "ws-absent", sessionId: "sess-project-owner-gone" });
    assert.equal(claimed.ok, true);
    engine.projectOwners.revoke({ workspaceId: "ws-absent", sessionId: "sess-project-owner-gone", reason: "test" });

    const at = new Date().toISOString();
    const campaigns = [
      campaignOf("c-blocked", {
        status: "blocked",
        blocked: { code: "hardDeadline", reason: "到期" },
        nodes: [{ id: "n1", status: "failed", attempts: 2, error: "boom" }],
        restart: { interruptedAt: at, nodeIds: ["n1"] },
        charterDeviation: { hash: "charter-hash-1" },
        goal: { id: "g-1", premature: { at, missing: [{ campaignId: "c-other" }] } },
        goalId: "g-1",
        reports: [{ id: "rep-1", kind: "p0", ackState: "unacked" }],
      }),
      campaignOf("c-awaiting", { status: "awaiting-human" }),
      campaignOf("c-planned", { status: "planned" }),
      campaignOf("c-project-owner-absent", { workspaceId: "ws-absent" }),
    ];

    assert.deepEqual(kindsOf(engine, campaigns), [
      "awaiting-human",
      "campaign.blocked",
      "charter.deviation",
      "goal.premature_complete",
      "node.failed",
      "p0.unacked",
      "planned.unscheduled",
      "projectOwner.absent",
      "restart.interrupted",
    ]);

    // 终态 campaign 一条都不派生（防止收口后永远红点）。
    assert.deepEqual(kindsOf(engine, [campaignOf("c-done", { status: "completed" })]), []);
  } finally {
    cleanup();
  }
});

test("duty: blocked campaign 不再被 tick 静默跳过，并落 campaign.blocked duty", async () => {
  const { dir, cleanup } = withTempDir("agent-cluster-duty-blocked-");
  try {
    const engine = makeEngine(dir);
    await engine.init();
    save(engine, campaignOf("c1", { status: "blocked", blocked: { code: "x", reason: "停批" } }));
    const tick = await engine.supervisorTick();
    assert.equal(tick.ticked, true);
    assert.deepEqual(tick.blocked, ["c1"]);
    assert.equal(tick.duty.created >= 1, true);
    const duties = engine.duty.list({ campaignId: "c1" });
    assert.deepEqual(duties.map((item) => item.kind), ["campaign.blocked"]);
    assert.equal(duties[0].state, "open");
    // duty 落盘：重启后还能看到（运行期状态只写 stateDir）。
    assert.equal(engine.dutyStatePath().endsWith("duty.json"), true);
  } finally {
    cleanup();
  }
});

test("duty: tick single-flight，重叠调用返回 skipped；tickSeq 持久化且重启不回退", async () => {
  const { dir, cleanup } = withTempDir("agent-cluster-duty-tick-");
  try {
    const engine = makeEngine(dir);
    await engine.init();
    assert.equal((await engine.supervisorTick()).tickSeq, 1);
    assert.equal((await engine.supervisorTick()).tickSeq, 2);

    // 真重叠：第一个 tick 卡在 wakeDuty 里，第二个必须立刻 skipped（不并发写 duty）。
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    const original = engine.wakeDuty.bind(engine);
    engine.wakeDuty = async (options) => {
      await gate;
      return original(options);
    };
    const first = engine.supervisorTick();
    const second = await engine.supervisorTick();
    assert.equal(second.ticked, false);
    assert.equal(second.skipped, "tick-in-flight");
    release();
    await first;
    engine.wakeDuty = original;
    engine.close();

    // 重启：tickSeq 从盘上恢复，不回退到 0。
    const restarted = makeEngine(dir);
    await restarted.init();
    assert.equal(restarted.duty.tickSeq >= 2, true);
    assert.equal(restarted.supervisorStatus().tickSeq >= 2, true);
    restarted.close();
  } finally {
    cleanup();
  }
});

test("duty: 活跃叶/lead 不进入全局无进度停批；终态残留节点仍看心跳兜底", async () => {
  const { dir, cleanup } = withTempDir("agent-cluster-duty-heartbeat-");
  try {
    const engine = makeEngine(dir);
    await engine.init();
    const campaign = save(engine, campaignOf("c1", {
      policy: { noProgressMs: 60_000, stallLimit: 1 },
      lastProgressAt: Date.now() - 120_000,
      nodes: [{ id: "n1", status: "running", heartbeatAt: new Date().toISOString() }],
    }));
    engine.guardProgress(campaign);
    assert.notEqual(campaign.status, "blocked");
    assert.equal(campaign.stallReports || 0, 0);

    // 活跃节点（即使心跳过期、哪怕它是 lead）闲时只应由 runner 催办，不由此处停批。
    campaign.nodes[0].heartbeatAt = null;
    campaign.lastProgressAt = Date.now() - 120_000;
    engine.guardProgress(campaign);
    assert.notEqual(campaign.status, "blocked");
    assert.equal(campaign.stallReports || 0, 0);
    campaign.nodes[0].teamRole = "lead";
    engine.guardProgress(campaign);
    assert.notEqual(campaign.status, "blocked");
    assert.equal(campaign.stallReports || 0, 0, "lead 完全免疫全局闲时停批");

    // 没有活跃节点且心跳彻底过期时保留观察窗停批兜底。
    campaign.nodes[0].status = "completed";
    campaign.nodes[0].heartbeatAt = null;
    campaign.lastProgressAt = Date.now() - 120_000;
    engine.guardProgress(campaign);
    assert.equal(campaign.status, "blocked");
    assert.match(String(campaign.blockedReason || campaign.blocked?.reason || ""), /无进度/);
  } finally {
    cleanup();
  }
});

test("duty: 唤醒一律 agent.steer；宿主没有 steer 才降级 followup 并记日志", async () => {
  const { dir, cleanup } = withTempDir("agent-cluster-duty-wake-");
  try {
    const steers = [];
    const followups = [];
    const loggerLines = [];
    const ctx = {
      get: (name) => (name === "agents"
        ? {
          get: (sessionId) => {
            if (sessionId === "sess-project-owner-steer") {
              return { status: "active", steer: async (message) => { steers.push(message); } };
            }
            if (sessionId === "sess-project-owner-followup") {
              return { status: "active", followup: async (message) => { followups.push(message); } };
            }
            return null;
          },
        }
        : null),
    };
    const engine = makeEngine(dir, { ctx, logger: (line) => loggerLines.push(String(line)) });
    await engine.init();
    engine.claimProjectOwner({ workspaceId: "ws-steer", sessionId: "sess-project-owner-steer" });
    save(engine, campaignOf("c1", {
      status: "blocked",
      workspaceId: "ws-steer",
      blocked: { code: "x", reason: "停批" },
    }));
    await engine.supervisorTick();
    assert.equal(steers.length, 1, "有 steer 时不走 followup");
    assert.equal(followups.length, 0);
    const message = steers[0];
    assert.equal(message.role, "user");
    assert.match(message.content[0].text, /^\[DUTY\] ids=/);
    assert.deepEqual(
      engine.duty.list({ campaignId: "c1" }).map((item) => item.state),
      ["sent"],
    );

    // 无 steer 的宿主：降级 followup，并在日志里留下明确记录（可审计，不静默）。
    engine.claimProjectOwner({ workspaceId: "ws-followup", sessionId: "sess-project-owner-followup" });
    save(engine, campaignOf("c2", {
      status: "blocked",
      workspaceId: "ws-followup",
      blocked: { code: "x", reason: "停批" },
    }));
    await engine.supervisorTick();
    assert.equal(followups.length, 1);
    assert.equal(loggerLines.some((line) => line.includes("退回 followup")), true);
  } finally {
    cleanup();
  }
});

test("duty: reconcile 重建 duty，终态 campaign 残留结案，目标级 premature 标记保留", async () => {
  const { dir, cleanup } = withTempDir("agent-cluster-duty-reconcile-");
  try {
    const engine = makeEngine(dir);
    await engine.init();
    save(engine, campaignOf("c1", { status: "blocked", blocked: { code: "x", reason: "停批" } }));
    engine.syncDuty();
    assert.equal(engine.duty.list({ campaignId: "c1" }).length, 1);

    engine.cancel("c1");
    // W70-1：cancel 落盘即由 reconcile 把残留 duty 系统闭环（不必等 rebuild）；
    const rebuilt = engine.rebuildDuty();
    assert.equal(rebuilt.rebuilt, true);
    assert.equal(rebuilt.resolved >= 0, true);
    assert.equal(engine.duty.list({ state: "open" }).length, 0);
    const closed = engine.duty.list({ campaignId: "c1" });
    assert.equal(closed.every((item) => item.state === "acked" && ["system:cancelled", "system:completed"].includes(item.resolvedBy)), true);

    // 目标级 premature 是「目标没完成」的待办，不随 campaign 终态被清掉。
    const target = save(engine, campaignOf("c2", {
      status: "completed",
      goalId: "g-1",
      goal: { id: "g-1", premature: { at: new Date().toISOString(), missing: [] } },
    }));
    engine.duty.enqueue({
      workspaceId: "ws", campaignId: target.id, kind: "goal.premature_complete", revision: 1,
      payload: { goalId: "g-1", at: target.goal.premature.at },
    });
    engine.rebuildDuty();
    const remaining = engine.duty.list({ campaignId: "c2", kind: "goal.premature_complete" });
    assert.deepEqual(remaining.map((item) => item.state), ["open"]);
  } finally {
    cleanup();
  }
});

test("duty: report 的 waitingOn/nextAction/eta/goalId/projectOwnerId/planRevision/messageId/ackNonce/ackState/fold 都有确定默认值", async () => {
  const { dir, cleanup } = withTempDir("agent-cluster-duty-report-");
  try {
    const engine = makeEngine(dir);
    await engine.init();
    const campaign = save(engine, campaignOf("c1", {
      goalId: "g-1",
      plan: { revision: 3 },
      supervisor: { sessionId: "sess-project-owner-1", name: "项目负责人" },
    }));
    engine.report(campaign, "p0", "继续推进", { forceThrottle: true });
    const p0 = engine.store.getCampaign("c1").reports.at(-1);
    assert.equal(p0.waitingOn, null);
    assert.equal(p0.nextAction, "monitor");
    assert.equal(p0.eta, null);
    assert.equal(p0.goalId, "g-1");
    assert.equal(p0.projectOwnerId, projectOwnerIdFor("sess-project-owner-1"));
    assert.equal(p0.planRevision, 3);
    assert.equal(p0.messageId, null);
    assert.equal(typeof p0.ackNonce, "string");
    assert.equal(p0.ackNonce.length, 16);
    assert.equal(p0.ackState, "unacked");
    assert.equal(p0.fold, false);

    engine.report(campaign, "digest", "常规进度", { forceThrottle: true });
    const digest = engine.store.getCampaign("c1").reports.at(-1);
    assert.equal(digest.ackNonce, null, "非 p0 汇报不生成确认 nonce");
    assert.equal(digest.ackState, "unacked");
  } finally {
    cleanup();
  }
});

test("duty：内容没变时 persistDutyState 不重写（写放大收口）", async () => {
  const { dir, cleanup } = withTempDir("agent-cluster-duty-write-");
  try {
    const engine = makeEngine(dir);
    await engine.init();
    assert.equal(engine.persistDutyState(), false, "初始化后内容未变不重写");
    engine.duty.enqueue({ workspaceId: "ws-1", kind: "campaign.blocked", revision: 1, summary: "t" });
    assert.equal(engine.persistDutyState(), true, "有变化才落盘");
    assert.equal(engine.persistDutyState(), false, "重复内容不重写");
  } finally {
    cleanup();
  }
});

test("W60：在岗项目负责人连续忙碌每 5 分钟持续投递；idle 后本段结束，下一段重新计时并新 id", async () => {
  const { dir, cleanup } = withTempDir("agent-cluster-project-owner-busy-");
  try {
    const steers = [];
    const agent = { status: "ready", steer: async (payload) => { steers.push(payload); } };
    const calls = { list: 0, state: 0, inspect: 0 };
    let running = true;
    const ctx = {
      get: (name) => {
        if (name === "sessionController") {
          return {
            list: async () => { calls.list += 1; return [{ sessionId: "project-owner-s1", running }]; },
            state: async () => { calls.state += 1; return { status: "running" }; },
            inspect: async () => { calls.inspect += 1; return { running: true }; },
          };
        }
        if (name === "agents") return { get: (id) => (id === "project-owner-s1" ? agent : null) };
        return null;
      },
    };
    const t0 = Date.parse("2026-12-16T10:00:00.000Z");
    let clock = t0;
    const engine = makeEngine(dir, { ctx, config: { now: () => new Date(clock) } });
    await engine.init();
    const claimed = engine.claimProjectOwner({ workspaceId: "ws-1", sessionId: "project-owner-s1" });
    assert.equal(claimed.ok, true);
    const tickAt = async (ms) => { clock = t0 + ms; const r = await engine.supervisorTick(clock); assert.equal(r.ticked, true); };

    await tickAt(0);
    assert.equal(calls.list, 1, "每轮 tick 至多一次 list");
    assert.equal(steers.length, 0, "刚忙起来不提醒");
    assert.equal(engine.projectOwnersView().workspaces[0].primary.occupancy.state, "busy");

    await tickAt(3 * 60 * 1000);
    assert.equal(calls.list, 2);
    assert.equal(steers.length, 0, "未满 5 分钟不提醒");

    await tickAt(5 * 60 * 1000);
    assert.equal(steers.length, 1, "满 5 分钟真实投递一条在岗提醒");
    assert.equal(steers[0].id, projectOwnerBusyId("project-owner-s1", t0));
    assert.equal(steers[0].source?.kind, "plugin-project-owner-reminder");
    assert.match(steers[0].content?.[0]?.text || "", /^【在岗提醒】/);
    assert.equal(calls.list, 3, "每轮恰好一次 list");
    assert.equal(engine.projectOwnersView().workspaces[0].primary.occupancy.nudgesToday, 1, "投递成功才计数");
    assert.equal(calls.state + calls.inspect, 0, "绝不调用 inspect/state");

    await tickAt(7 * 60 * 1000);
    assert.equal(steers.length, 1, "下一间隔未满不重复投递");
    const busyView = engine.projectOwnersView().workspaces[0].primary.occupancy;
    assert.equal(busyView.state, "busy");
    assert.equal(busyView.nudgesToday, 1);
    assert.equal(busyView.busyForMs, 7 * 60 * 1000);

    await tickAt(10 * 60 * 1000);
    assert.equal(steers.length, 2, "连续忙碌到下一个 5 分钟继续提醒");
    assert.equal(steers[1].id, projectOwnerBusyId("project-owner-s1", t0, 2));
    assert.equal(steers[1].source?.kind, "plugin-project-owner-reminder");
    assert.match(steers[1].content?.[0]?.text || "", /^【在岗提醒】已连续忙碌约 10 分钟/);
    assert.equal(engine.projectOwnersView().workspaces[0].primary.occupancy.nudgesToday, 2);

    await tickAt(11 * 60 * 1000);
    assert.equal(steers.length, 2, "未满下一间隔不重复");

    // 空闲一轮：本段归零；再次忙起来重新计时，满 5 分钟再提醒一次（新 id）。
    running = false;
    await tickAt(12 * 60 * 1000);
    assert.equal(engine.projectOwnersView().workspaces[0].primary.occupancy.state, "idle");
    running = true;
    await tickAt(13 * 60 * 1000);
    assert.equal(steers.length, 2, "新的一段从 0 起算，不立即提醒");
    await tickAt(18 * 60 * 1000);
    assert.equal(steers.length, 3, "第二段满 5 分钟再投递一次");
    assert.notEqual(steers[2].id, steers[1].id, "新的一段生成新 id");
    assert.equal(steers[2].id, projectOwnerBusyId("project-owner-s1", t0 + 13 * 60 * 1000));
    assert.equal(engine.projectOwnersView().workspaces[0].primary.occupancy.nudgesToday, 3, "第二段重新累计计数");
    assert.equal(calls.state + calls.inspect, 0);
    assert.equal(calls.list, 9);
  } finally {
    cleanup();
  }
});

test("W60 在岗提醒阈值可配置：supervisorBusyNudgeMs=20s 时 20 秒首次、之后每 20 秒重复", async () => {
  const { dir, cleanup } = withTempDir("ac-busy-nudge-cfg-");
  try {
    const steers = [];
    const agent = { status: "ready", steer: async (payload) => { steers.push(payload); } };
    const ctx = {
      get: (name) => {
        if (name === "sessionController") return { list: async () => ({ items: [{ sessionId: "project-owner-s1", running: true }] }) };
        if (name === "agents") return { get: (id) => (id === "project-owner-s1" ? agent : null) };
        return null;
      },
    };
    const t0 = Date.parse("2026-12-16T10:00:00.000Z");
    let clock = t0;
    const engine = makeEngine(dir, { ctx, config: { supervisorBusyNudgeMs: 20000, now: () => new Date(clock) } });
    await engine.init();
    assert.equal(engine.claimProjectOwner({ workspaceId: "ws-1", sessionId: "project-owner-s1" }).ok, true);
    assert.equal(engine.runtimeConfig.supervisorBusyNudgeMs, 20000);
    assert.equal(engine.occupancy.view("project-owner-s1", t0).thresholdMs, 20000, "tracker 阈值取自 runtimeConfig");

    await engine.supervisorTick(t0);
    clock = t0 + 10 * 1000;
    await engine.supervisorTick(clock);
    assert.equal(steers.length, 0, "10 秒未到 20 秒不提醒");
    clock = t0 + 21 * 1000;
    await engine.supervisorTick(clock);
    assert.equal(steers.length, 1, "20 秒到期真实投递一次");
    assert.equal(steers[0].id, projectOwnerBusyId("project-owner-s1", t0));
    assert.equal(steers[0].source?.kind, "plugin-project-owner-reminder");
    clock = t0 + 40 * 1000;
    await engine.supervisorTick(clock);
    assert.equal(steers.length, 1, "下一间隔未满不重复投递");
    const view = engine.projectOwnersView().workspaces[0].primary.occupancy;
    assert.equal(view.nudgesToday, 1);
    assert.equal(view.thresholdMs, 20000);
    assert.equal(view.busyForMs, 40000);

    // 再连续忙 2s（距上次送达 21 秒）满下一个 20s 间隔：继续提醒，id 追加序号。
    clock = t0 + 42 * 1000;
    await engine.supervisorTick(clock);
    assert.equal(steers.length, 2, "连续忙碌满下一个 20 秒间隔继续提醒");
    assert.equal(steers[1].id, projectOwnerBusyId("project-owner-s1", t0, 2));
    assert.equal(engine.projectOwnersView().workspaces[0].primary.occupancy.nudgesToday, 2);
  } finally {
    cleanup();
  }
});

test("W60 在岗提醒真机契约：sessionController.list({}) 返回 {items:[带 running 的行]} 也能真实投递（无 state/inspect）", async () => {
  const { dir, cleanup } = withTempDir("ac-busy-list-");
  try {
    const steers = [];
    let listCalls = 0;
    let listArgs = null;
    const agent = { status: "ready", steer: async (payload) => { steers.push(payload); } };
    const ctx = {
      get: (name) => {
        if (name === "sessionController") {
          return {
            list: async (args) => {
              listCalls += 1;
              listArgs = args;
              return { items: [{ sessionId: "project-owner-s1", running: true }] };
            },
          };
        }
        if (name === "agents") return { get: (id) => (id === "project-owner-s1" ? agent : null) };
        return null;
      },
    };
    const t0 = Date.parse("2026-12-16T10:00:00.000Z");
    let clock = t0;
    const engine = makeEngine(dir, { ctx, config: { supervisorBusyNudgeMs: 20000, now: () => new Date(clock) } });
    await engine.init();
    assert.equal(engine.claimProjectOwner({ workspaceId: "ws-1", sessionId: "project-owner-s1" }).ok, true);
    await engine.supervisorTick(t0);
    clock = t0 + 21 * 1000;
    await engine.supervisorTick(clock);
    assert.equal(steers.length, 1, "list 行 running=true 触发真实投递");
    assert.equal(steers[0].id, projectOwnerBusyId("project-owner-s1", t0));
    assert.equal(steers[0].source?.kind, "plugin-project-owner-reminder");
    assert.equal(engine.projectOwnersView().workspaces[0].primary.occupancy.nudgesToday, 1);
    assert.equal(listCalls, 2, "每轮 tick 恰好一次 list({})");
    assert.deepEqual(listArgs, {}, "只传空对象参数，不传 sessionId / AbortSignal");
  } finally {
    cleanup();
  }
});

test("D6 闲时催办：engine 接 runner sink，同 attempt/同窗口只在账本留一笔，不改节点状态", async () => {
  const { dir, cleanup } = withTempDir("agent-cluster-idle-reminder-ledger-");
  try {
    const runner = {};
    const engine = makeEngine(dir, { runner });
    await engine.init();
    assert.equal(typeof runner.idleReminderSink, "function", "engine 必须把幂等留痕回调接到 runner");
    const campaign = save(engine, campaignOf("idle-reminder-ledger", {
      nodes: [{ id: "leaf-1", status: "running", kind: "unit", attemptId: "a0001" }],
    }));
    const payload = {
      campaign: engine.get(campaign.id),
      node: campaign.nodes[0],
      timeoutMs: 60_000,
      window: 1,
      targetSessionId: "owner-1",
      delivery: { deliveryState: "accepted" },
      attemptKey: "attempt-key-1",
      attemptId: "a0001",
    };
    assert.equal(engine.recordIdleReminder(payload), true);
    assert.equal(engine.recordIdleReminder(payload), false, "同 attempt 同窗口重放不得重复记账");
    assert.equal(engine.recordIdleReminder({ ...payload, window: 2 }), true, "下一窗口才可再催办");
    assert.equal(engine.recordIdleReminder({ ...payload, attemptKey: "attempt-key-2" }), true);
    const entries = engine.ledger(campaign.id).filter((entry) => entry.kind === "node.idle_reminder");
    assert.equal(entries.length, 3);
    assert.equal(entries[0].payload.nodeId, "leaf-1");
    assert.equal(entries[0].payload.window, 1);
    assert.equal(entries[0].payload.thresholdMs, 60_000);
    const after = engine.get(campaign.id);
    assert.equal(after.nodes[0].status, "running", "催办不是失败/停批，节点状态必须保持 running");
    assert.equal(after.status, "running");
    assert.equal(after.blocked, undefined);
  } finally {
    cleanup();
  }
});
