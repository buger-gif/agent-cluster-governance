/**
 * project-owner-occupancy.test.js — 0015 §4.2/§5 + B1/B2/B3 引擎级集成测试。
 *
 * 覆盖：
 * - 每个 supervisor tick 至多 1 次 controller.list({})，绝不调 inspect/state；
 * - 无目标 / 无 controller / 只读：0 次调用，目标标 unavailable/unknown；
 * - list 抛错、超时、缺行、非 boolean running：unknown（不计时、不提醒、不重置 busySince/streak/提醒进度）；
 * - 名册里没有 campaign 的 primary 与 temp 都被提醒；temp 过期 / revoke 后剪除；
 * - 连续忙碌每累计满 5 分钟真实投递一次，持续到 idle；只有 delivered===true 才计数，失败不计数、同一 id 重试，送达后累计下一间隔；
 * - 只看连续忙碌时长：即使已有成功派工的 subagent/团队或没有工具调用也照常提醒；真实派工回执只影响下沉自检；
 * - 占用观测零持久化：账本、state.json、project-owners.json、campaign 快照均不被写，campaign 无 projectOwnerBusyNudgedAt；
 * - projectOwnersView 的 primary / tempCandidates / ended 条目附 occupancy；
 * - actor 进入 cancel/pause/resume/abandon 事件 payload（保留原字段）；
 * - startCampaign 返回瞬态 advisories；开工汇报含 capacityLine + 提示行；list() 每项含瞬态 dispatch。
 */
import assert from "node:assert/strict";
import test from "node:test";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { ClusterEngine } from "../lib/engine.js";
import { LedgerStore } from "../lib/ledger.js";
import { capacityLine, dispatchFacts, dispatchLint } from "../lib/dispatch-lint.js";
import {
  MODEL_CATALOG, baseRequest, makeRunner, settle, waitFor, withTempDir,
} from "./fake-runner.mjs";

const MIN = 60_000;
const T0 = Date.parse("2026-12-17T02:00:00.000Z"); // 10:00 Asia/Shanghai
const REMINDER_PREFIX = "plugin-project-owner-busy:";

function expectedId(sessionId, busySinceMs, seq = 1) {
  const base = `${REMINDER_PREFIX}${createHash("sha256").update(`${sessionId}:${busySinceMs}`).digest("hex").slice(0, 12)}`;
  return seq > 1 ? `${base}:${seq}` : base;
}

function makeEngine(dir, { config = {}, ctx = { get: () => null }, logger = () => {}, runner = {} } = {}) {
  return new ClusterEngine(ctx, {
    store: new LedgerStore(dir),
    runner,
    config: { modelCatalog: MODEL_CATALOG, ...config },
    logger,
  });
}

function snapshotFiles(dir, prefix = "") {
  const out = {};
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    const rel = prefix ? `${prefix}/${name}` : name;
    const st = statSync(full);
    if (st.isDirectory()) Object.assign(out, snapshotFiles(full, rel));
    else out[rel] = readFileSync(full, "utf8");
  }
  return out;
}

function ledgerKinds(engine) {
  return engine.ledger().map((entry) => entry.kind);
}

test("W60 引擎：primary 与 temp 每 5 分钟持续提醒到 idle；已有成功派工的 subagent/团队也不停止", async () => {
  const { dir, cleanup } = withTempDir("ac-occ-targets-");
  try {
    const steers = [];
    const calls = { list: 0, state: 0, inspect: 0 };
    const args = [];
    const rows = {
      "project-owner-primary": true,
      "project-owner-temp": true,
    };
    const mkAgent = (sessionId) => ({
      status: "idle",
      steer: async (payload) => { steers.push({ sessionId, payload }); },
    });
    const ctx = {
      get: (name) => {
        if (name === "sessionController") {
          return {
            list: async (input) => {
              calls.list += 1;
              args.push(input);
              return Object.entries(rows).map(([sessionId, running]) => ({ sessionId, running }));
            },
            state: async () => { calls.state += 1; return { status: "running" }; },
            inspect: async () => { calls.inspect += 1; return { running: true }; },
          };
        }
        if (name === "agents") {
          return { get: (id) => (rows[id] === undefined ? null : mkAgent(id)) };
        }
        return null;
      },
    };
    let clock = T0;
    const engine = makeEngine(dir, { ctx, config: { now: () => new Date(clock) } });
    await engine.init();
    assert.equal(engine.claimProjectOwner({ workspaceId: "ws-primary", sessionId: "project-owner-primary", agentName: "Primary 项目负责人" }).ok, true);
    const temp = await engine.projectOwnerEnsure({
      workspaceId: "ws-temp", kind: "temp", sessionId: "project-owner-temp", objective: "临时值守", scope: "duty", ttlMs: 3_600_000,
    });
    assert.equal(temp.ok, true, JSON.stringify(temp));
    assert.equal(engine.store.listCampaigns().length, 0, "名册测试不依赖任何 campaign");
    const tickAt = async (ms) => {
      clock = T0 + ms;
      const result = await engine.supervisorTick(clock);
      assert.equal(result.ticked, true);
    };
    const sentFor = (sessionId) => steers.filter((item) => item.sessionId === sessionId);

    // t0：首次 busy 采样，从 0 起算，不提醒。
    await tickAt(0);
    assert.equal(calls.list, 1, "每轮 tick 恰好一次 list");
    assert.deepEqual(args[0], {}, "只传空对象，绝不传 sessionId/AbortSignal");
    assert.equal(steers.length, 0);

    // 已有真实派工回执（子代理 + 团队任务），但只在岗提醒只看负责人是否仍连续忙碌。
    const subCall = engine.recordOwnerToolCallBehavior({
      sessionId: "project-owner-primary", toolName: "subagent",
      args: { name: "helper", prompt: "读文件并汇总" }, callId: "call-subagent", nowMs: T0,
    });
    assert.ok(subCall, "在岗 primary 的行为观测生效");
    assert.equal(engine.recordOwnerToolResult({
      sessionId: "project-owner-primary", callId: "call-subagent", isError: false,
      text: "started subagent helper", nowMs: T0,
    })?.delegated, true, "子代理成功回执记为真实派工");
    const teamCall = engine.recordOwnerToolCallBehavior({
      sessionId: "project-owner-primary", toolName: "cluster_task",
      args: { action: "start", teamId: "team-demo", goal: "切片", doneWhen: "回执" }, callId: "call-team", nowMs: T0,
    });
    assert.ok(teamCall, "cluster_task start 行为观测生效");
    assert.equal(engine.recordOwnerToolResult({
      sessionId: "project-owner-primary", callId: "call-team", isError: false,
      text: "已向常驻 Leader「示例团队」交办 as-demo；结果未回，不代表完成。（assignmentId=as-demo）", nowMs: T0,
    })?.delegated, true, "团队任务成功回执记为真实派工");

    let view = engine.projectOwnersView();
    let primaryWs = view.workspaces.find((w) => w.workspaceId === "ws-primary");
    let tempWs = view.workspaces.find((w) => w.workspaceId === "ws-temp");
    assert.equal(primaryWs.primary.name, "Primary 项目负责人", "保留原字段");
    assert.equal(primaryWs.primary.sessionId, "project-owner-primary");
    assert.equal(primaryWs.primary.occupancy.state, "busy");
    assert.equal(primaryWs.primary.occupancy.busyForMs, 0);
    assert.equal(primaryWs.primary.occupancy.busySince, new Date(T0).toISOString());
    assert.equal(primaryWs.primary.occupancy.thresholdMs, 300_000);
    assert.equal(primaryWs.primary.occupancy.sampleIntervalMs, 60_000);
    assert.equal(primaryWs.primary.occupancy.lastSampleAt, new Date(T0).toISOString());
    assert.equal(tempWs.primary, null);
    assert.equal(tempWs.tempCandidates.length, 1);
    assert.equal(tempWs.tempCandidates[0].sessionId, "project-owner-temp");
    assert.equal(tempWs.tempCandidates[0].occupancy.state, "busy");

    await tickAt(3 * MIN);
    assert.equal(calls.list, 2);
    assert.equal(steers.length, 0, "未到阈值不提醒");

    // t0+5min：两者各收到第一条；primary 已有成功派工也不豁免。
    await tickAt(5 * MIN);
    assert.equal(calls.list, 3);
    assert.equal(steers.length, 2, "primary 与未过期 temp 各投递一条在岗提醒");
    for (const sessionId of ["project-owner-primary", "project-owner-temp"]) {
      const sent = sentFor(sessionId);
      assert.equal(sent.length, 1);
      assert.equal(sent[0].payload.id, expectedId(sessionId, T0, 1));
      assert.equal(sent[0].payload.source?.kind, "plugin-project-owner-reminder");
      assert.match(sent[0].payload.content?.[0]?.text || "", /^【在岗提醒】/);
      assert.match(sent[0].payload.content?.[0]?.text || "", /即使已有 subagent 或常驻团队/);
    }
    view = engine.projectOwnersView();
    primaryWs = view.workspaces.find((w) => w.workspaceId === "ws-primary");
    tempWs = view.workspaces.find((w) => w.workspaceId === "ws-temp");
    assert.equal(primaryWs.primary.occupancy.nudgesToday, 1);
    assert.equal(primaryWs.primary.occupancy.busyForMs, 5 * MIN);
    assert.equal(tempWs.tempCandidates[0].occupancy.nudgesToday, 1);
    assert.equal(tempWs.tempCandidates[0].occupancy.busyForMs, 5 * MIN);

    // t0+6min：未到下一个 5 分钟，不重复。
    await tickAt(6 * MIN);
    assert.equal(steers.length, 2, "未满下一间隔不重复提醒");
    assert.equal(calls.list, 4);

    // t0+10min：持续忙碌，两者都收到第二条；已有 subagent/团队仍提醒。
    await tickAt(10 * MIN);
    assert.equal(calls.list, 5);
    assert.equal(steers.length, 4, "已有成功派工仍继续每 5 分钟提醒");
    for (const sessionId of ["project-owner-primary", "project-owner-temp"]) {
      const sent = sentFor(sessionId);
      assert.equal(sent.length, 2);
      assert.equal(sent[1].payload.id, expectedId(sessionId, T0, 2));
    }
    primaryWs = engine.projectOwnersView().workspaces.find((w) => w.workspaceId === "ws-primary");
    tempWs = engine.projectOwnersView().workspaces.find((w) => w.workspaceId === "ws-temp");
    assert.equal(primaryWs.primary.occupancy.nudgesToday, 2);
    assert.equal(tempWs.tempCandidates[0].occupancy.nudgesToday, 2);

    // t0+11min：未到下一间隔，不重复。
    await tickAt(11 * MIN);
    assert.equal(steers.length, 4);
    assert.equal(calls.list, 6);

    // t0+15min：第三条继续；确认不是只坚持两轮。
    await tickAt(15 * MIN);
    assert.equal(calls.list, 7);
    assert.equal(steers.length, 6, "连续忙碌继续每 5 分钟提醒");
    for (const sessionId of ["project-owner-primary", "project-owner-temp"]) {
      assert.equal(sentFor(sessionId)[2]?.payload.id, expectedId(sessionId, T0, 3));
    }
    primaryWs = engine.projectOwnersView().workspaces.find((w) => w.workspaceId === "ws-primary");
    tempWs = engine.projectOwnersView().workspaces.find((w) => w.workspaceId === "ws-temp");
    assert.equal(primaryWs.primary.occupancy.nudgesToday, 3);
    assert.equal(primaryWs.primary.occupancy.busyMsToday, 15 * MIN);
    assert.equal(tempWs.tempCandidates[0].occupancy.nudgesToday, 3);
    assert.equal(calls.state, 0);
    assert.equal(calls.inspect, 0);
    engine.dispose();
  } finally {
    cleanup();
  }
});

test("W60 引擎：无目标 / 无 controller / 只读 → 0 次调用，标 unavailable；unknown 不提醒", async () => {
  const { dir, cleanup } = withTempDir("ac-occ-unavailable-");
  try {
    // 1) 无目标：即便 controller 存在也不调用 list。
    {
      let listCalls = 0;
      const ctx = { get: (name) => (name === "sessionController" ? { list: async () => { listCalls += 1; return []; } } : null) };
      const engine = makeEngine(dir, { ctx, config: { now: () => new Date(T0) } });
      await engine.init();
      const tick = await engine.supervisorTick(T0);
      assert.equal(tick.ticked, true);
      assert.equal(listCalls, 0, "无目标 0 次调用");
      assert.equal(engine.occupancy.size, 0);
      const outcome = await engine.observeProjectOwnerOccupancy(T0);
      assert.equal(outcome.skipped, "no_targets");
      assert.equal(outcome.targets, 0);
      assert.equal(listCalls, 0);
      assert.equal(engine.projectOwnersView().workspaces.length, 0);
    }

    // 2) 无 sessionController：0 次调用，目标标 unavailable。
    {
      let getCalls = 0;
      const ctx = { get: (name) => { getCalls += 1; return null; } };
      const engine = makeEngine(dir, { ctx, config: { now: () => new Date(T0) } });
      await engine.init();
      assert.equal(engine.claimProjectOwner({ workspaceId: "ws-nc", sessionId: "project-owner-nc" }).ok, true);
      const before = getCalls;
      const outcome = await engine.observeProjectOwnerOccupancy(T0);
      assert.equal(outcome.skipped, "no_controller");
      assert.equal(outcome.sampled, false);
      assert.equal(outcome.reminders.length, 0);
      const occ = engine.projectOwnersView().workspaces.find((w) => w.workspaceId === "ws-nc").primary.occupancy;
      assert.equal(occ.state, "unavailable");
      assert.equal(occ.busyForMs, null);
      assert.equal(occ.nudgesToday, 0);
      assert.ok(getCalls > before - 1);
      engine.dispose();
    }

    // 3) controller 没有 list 方法：0 次调用，同样是 unavailable 而不是抛错。
    {
      let otherCalls = 0;
      const ctx = {
        get: (name) => (name === "sessionController" ? {
          inspect: async () => { otherCalls += 1; throw new Error("must not call inspect"); },
          state: async () => { otherCalls += 1; throw new Error("must not call state"); },
        } : null),
      };
      const engine = makeEngine(dir, { ctx, config: { now: () => new Date(T0) } });
      await engine.init();
      assert.equal(engine.claimProjectOwner({ workspaceId: "ws-nolist", sessionId: "project-owner-nolist" }).ok, true);
      const outcome = await engine.observeProjectOwnerOccupancy(T0);
      assert.equal(outcome.skipped, "no_controller");
      assert.equal(outcome.reminders.length, 0);
      assert.equal(otherCalls, 0);
      const occ = engine.projectOwnersView().workspaces.find((w) => w.workspaceId === "ws-nolist").primary.occupancy;
      assert.equal(occ.state, "unavailable");
      assert.equal(occ.busyForMs, null);
      engine.dispose();
    }

    // 4) 只读：不调用 list、不提醒；目标标 unavailable。
    {
      let listCalls = 0;
      const steers = [];
      const ctx = {
        get: (name) => {
          if (name === "sessionController") return { list: async () => { listCalls += 1; return [{ sessionId: "project-owner-ro", running: true }]; } };
          if (name === "agents") return { get: () => ({ status: "idle", steer: async (p) => { steers.push(p); } }) };
          return null;
        },
      };
      const engine = makeEngine(dir, { ctx, config: { now: () => new Date(T0), supervisorBusyNudgeMs: 1000 } });
      await engine.init();
      assert.equal(engine.claimProjectOwner({ workspaceId: "ws-ro", sessionId: "project-owner-ro" }).ok, true);
      engine.readOnly = true;
      const outcome = await engine.observeProjectOwnerOccupancy(T0);
      assert.equal(outcome.skipped, "read_only");
      assert.equal(listCalls, 0, "只读时 0 次 list 调用");
      const tick = await engine.supervisorTick(T0);
      assert.equal(tick.ticked, true);
      assert.equal(listCalls, 0, "tick 内也不调用");
      assert.equal(steers.length, 0);
      const occ = engine.projectOwnersView().workspaces.find((w) => w.workspaceId === "ws-ro").primary.occupancy;
      assert.equal(occ.state, "unavailable");
      assert.equal(occ.busyForMs, null);
      assert.equal(occ.lastSampleAt, new Date(T0).toISOString());
      engine.readOnly = false;
      engine.dispose();
    }
  } finally {
    cleanup();
  }
});

test("W60 引擎：list 抛错/缺行/缺 sessionId/非 boolean running → unknown，不提醒不重置；恢复后沿用原 busySince", async () => {
  const { dir, cleanup } = withTempDir("ac-occ-unknown-");
  try {
    const steers = [];
    let mode = "busy";
    let listCalls = 0;
    const ctx = {
      get: (name) => {
        if (name === "sessionController") {
          return {
            list: async () => {
              listCalls += 1;
              if (mode === "throw") throw new Error("controller exploded");
              if (mode === "missing") return [{ id: "project-owner-s1", running: true }]; // 只有 id，没有 sessionId 字段
              if (mode === "nonbool") return [{ sessionId: "project-owner-s1", running: "true" }];
              if (mode === "empty") return [];
              if (mode === "object") return { sessions: [{ sessionId: "project-owner-s1", running: true }] }; // 非数组也非 items
              return [{ sessionId: "project-owner-s1", running: true }];
            },
          };
        }
        if (name === "agents") return { get: () => ({ status: "idle", steer: async (p) => { steers.push(p); } }) };
        return null;
      },
    };
    let clock = T0;
    const loggerLines = [];
    const engine = makeEngine(dir, { ctx, config: { now: () => new Date(clock) }, logger: (m) => loggerLines.push(m) });
    await engine.init();
    assert.equal(engine.claimProjectOwner({ workspaceId: "ws-u", sessionId: "project-owner-s1" }).ok, true);
    const tickAt = async (ms, m = null) => {
      clock = T0 + ms;
      if (m) mode = m;
      const r = await engine.supervisorTick(clock);
      assert.equal(r.ticked, true);
    };
    const occOf = () => engine.projectOwnersView().workspaces.find((w) => w.workspaceId === "ws-u").primary.occupancy;

    await tickAt(0, "busy");
    await tickAt(3 * MIN, "busy");
    let occ = occOf();
    assert.equal(occ.state, "busy");
    assert.equal(occ.busyForMs, 3 * MIN);
    assert.equal(occ.busyMsToday, 3 * MIN);
    assert.equal(occ.busySince, new Date(T0).toISOString());
    assert.equal(listCalls, 2);

    // list 抛错：unknown，保留 busySince/streak，不提醒。
    await tickAt(4 * MIN, "throw");
    assert.equal(listCalls, 3);
    occ = occOf();
    assert.equal(occ.state, "unknown");
    assert.equal(occ.busyForMs, null);
    assert.equal(occ.busySince, new Date(T0).toISOString());
    assert.equal(occ.busyMsToday, 3 * MIN);
    assert.equal(occ.nudgesToday, 0);
    assert.equal(occ.lastSampleAt, new Date(T0 + 4 * MIN).toISOString());
    assert.equal(steers.length, 0, "list 抛错不提醒");
    assert.equal(engine.verifyLedger().ok !== false, true, "ledger 链仍可验证");
    assert.equal(engine.ledger().some((e) => e.kind === "campaign.projectOwner.busy-reminded"), false);

    // 缺行 / 缺 sessionId 字段（只有 id）/ 非 boolean running / 非数组形状：全部 unknown，不重置。
    for (const [offset, m] of [[6, "missing"], [8, "nonbool"], [10, "empty"], [11, "object"]]) {
      await tickAt(offset * MIN, m);
      occ = occOf();
      assert.equal(occ.state, "unknown", `${m} 应视为 unknown`);
      assert.equal(occ.busyForMs, null);
      assert.equal(occ.busySince, new Date(T0).toISOString(), `${m} 不重置 busySince`);
      assert.equal(occ.busyMsToday, 3 * MIN, `${m} 不累计盲区`);
      assert.equal(occ.nudgesToday, 0);
    }
    assert.equal(steers.length, 0, "全部 unknown 期间零提醒");
    assert.equal(listCalls, 7);

    // 恢复 busy：保留原 streak（3 分钟），不补算盲区；再过 2 分钟才满 5 分钟。
    await tickAt(12 * MIN, "busy");
    occ = occOf();
    assert.equal(occ.state, "busy");
    assert.equal(occ.busySince, new Date(T0).toISOString());
    assert.equal(occ.busyForMs, 3 * MIN, "恢复当次不补算 unknown 盲区");
    assert.equal(occ.busyMsToday, 3 * MIN);
    assert.equal(steers.length, 0, "还差 2 分钟不提醒");

    await tickAt(13 * MIN, "busy");
    occ = occOf();
    assert.equal(occ.busyForMs, 4 * MIN);
    assert.equal(steers.length, 0);

    await tickAt(14 * MIN, "busy");
    assert.equal(steers.length, 1, "累计满 5 分钟真实投递一条提醒");
    assert.equal(steers[0].id, expectedId("project-owner-s1", T0), "跨 unknown 沿用原 busySince 的同一 id");
    assert.equal(steers[0].source?.kind, "plugin-project-owner-reminder");
    occ = occOf();
    assert.equal(occ.state, "busy");
    assert.equal(occ.busyForMs, 5 * MIN);
    assert.equal(occ.busyMsToday, 5 * MIN);
    assert.equal(occ.nudgesToday, 1);

    await tickAt(15 * MIN, "busy");
    assert.equal(steers.length, 1, "下一间隔未满不重复提醒");
    assert.equal(listCalls, 11, "11 轮 tick 各 1 次 list");
    engine.dispose();
  } finally {
    cleanup();
  }
});

test("W60 引擎：list 超时按 unknown（在途不重入、超时释放单飞句柄，下一轮可重试）；恢复后沿用原 busySince", async () => {
  const { dir, cleanup } = withTempDir("ac-occ-timeout-");
  try {
    const steers = [];
    let listCalls = 0;
    let hang = false;
    let pendingResolve = null;
    let running = true;
    const ctx = {
      get: (name) => {
        if (name === "sessionController") {
          return {
            list: async () => {
              listCalls += 1;
              if (hang) return new Promise((resolve) => { pendingResolve = resolve; });
              return [{ sessionId: "project-owner-timeout", running }];
            },
          };
        }
        if (name === "agents") return { get: () => ({ status: "idle", steer: async (p) => { steers.push(p); } }) };
        return null;
      },
    };
    let clock = T0;
    const engine = makeEngine(dir, { ctx, config: { now: () => new Date(clock) }, logger: () => {} });
    await engine.init();
    assert.equal(engine.claimProjectOwner({ workspaceId: "ws-to", sessionId: "project-owner-timeout" }).ok, true);
    const occOf = () => engine.projectOwnersView().workspaces.find((w) => w.workspaceId === "ws-to").primary.occupancy;

    clock = T0;
    const first = await engine.observeProjectOwnerOccupancy(T0);
    assert.equal(first.sampled, true);
    assert.equal(listCalls, 1);
    assert.equal(occOf().state, "busy");

    // 第二轮正常忙到 t0+2min：streak=2min，busyMsToday=2min。
    clock = T0 + 2 * MIN;
    const second = await engine.observeProjectOwnerOccupancy(clock);
    assert.equal(second.sampled, true);
    assert.equal(listCalls, 2);
    let occ = occOf();
    assert.equal(occ.state, "busy");
    assert.equal(occ.busyForMs, 2 * MIN);
    assert.equal(occ.busyMsToday, 2 * MIN);
    assert.equal(steers.length, 0);

    // 第三轮（t0+3min）：list 永远不 settle，调用在 6s 后按超时返回 unknown；期间重入必须跳过。
    hang = true;
    clock = T0 + 3 * MIN;
    const startedAt = Date.now();
    const pending = engine.observeProjectOwnerOccupancy(clock);
    await waitFor(() => typeof pendingResolve === "function", { timeoutMs: 1000, label: "hanging list invoked" });
    assert.equal(listCalls, 3);
    const reentry = await engine.observeProjectOwnerOccupancy(T0 + 3 * MIN + 1000);
    assert.equal(reentry.skipped, "list_in_flight", "上一轮 list 未 settle 时重入直接跳过");
    assert.equal(reentry.sampled, false);
    assert.equal(listCalls, 3, "重入不产生第二次 list 调用");
    assert.equal(steers.length, 0);

    const outcome = await pending;
    const elapsed = Date.now() - startedAt;
    assert.equal(outcome.skipped, "list_failed");
    assert.equal(outcome.sampled, false);
    assert.match(outcome.error, /list_timeout/);
    assert.equal(outcome.reminders.length, 0);
    assert.ok(elapsed >= 5800, `应等待约 6s 超时，实际 ${elapsed}ms`);
    assert.equal(listCalls, 3);
    assert.equal(steers.length, 0, "超时不提醒");
    occ = occOf();
    assert.equal(occ.state, "unknown");
    assert.equal(occ.busyForMs, null);
    assert.equal(occ.busySince, new Date(T0).toISOString(), "超时不重置 busySince");
    assert.equal(occ.busyMsToday, 2 * MIN, "超时盲区不计时（此前只累计到 t0+2min）");
    assert.equal(occ.nudgesToday, 0);
    assert.equal(occ.lastSampleAt, new Date(T0 + 3 * MIN).toISOString());
    // 超时后底层 Promise 仍未 settle：单飞句柄必须已释放，下一轮允许重新发起 list（不能永久失明）。
    const retryStartedAt = Date.now();
    clock = T0 + 3 * MIN + 2000;
    const retry = await engine.observeProjectOwnerOccupancy(clock);
    assert.equal(listCalls, 4, "超时释放句柄后下一轮重新 list");
    assert.equal(retry.sampled, false);
    assert.equal(retry.skipped, "list_failed");
    assert.match(retry.error, /list_timeout/);
    assert.ok(Date.now() - retryStartedAt >= 5800, "重试仍受 6s 超时兜底");
    assert.equal(steers.length, 0, "重试仍超时：不提醒");
    occ = occOf();
    assert.equal(occ.state, "unknown");
    assert.equal(occ.busySince, new Date(T0).toISOString(), "连续超时不重置 busySince");
    assert.equal(occ.busyMsToday, 2 * MIN, "连续超时盲区均不计时");
    assert.equal(occ.nudgesToday, 0);

    // 上一轮挂死的 Promise 迟到 settle（旧句柄已释放，不被采用的作废结果）。
    hang = false;
    pendingResolve([{ sessionId: "project-owner-timeout", running: false }]);
    await new Promise((resolve) => setTimeout(resolve, 0));

    clock = T0 + 4 * MIN;
    const recovered = await engine.observeProjectOwnerOccupancy(clock);
    assert.equal(recovered.sampled, true);
    assert.equal(listCalls, 5);
    occ = occOf();
    assert.equal(occ.state, "busy");
    assert.equal(occ.busyForMs, 2 * MIN, "恢复当次不补算超时盲区");
    assert.equal(occ.busyMsToday, 2 * MIN);
    assert.equal(occ.busySince, new Date(T0).toISOString());
    assert.equal(steers.length, 0);

    // 从 t0+4min 起继续连续忙：4→6 分钟 delta=2min，streak=2+2=4min，未到阈值。
    clock = T0 + 6 * MIN;
    const four = await engine.observeProjectOwnerOccupancy(clock);
    assert.equal(four.sampled, true);
    assert.equal(four.reminders.length, 0);
    assert.equal(steers.length, 0);
    occ = occOf();
    assert.equal(occ.busyForMs, 4 * MIN, "0→2 分钟 + 4→6 分钟 = 4 分钟实际忙碌");
    assert.equal(occ.busyMsToday, 4 * MIN);

    // 再连续忙 1 分钟到 5 分钟：真实投递一条提醒并计数，id 仍用原 busySince。
    clock = T0 + 7 * MIN;
    const due = await engine.observeProjectOwnerOccupancy(clock);
    assert.equal(due.sampled, true);
    assert.equal(due.reminders.length, 1);
    assert.equal(due.reminders[0].id, expectedId("project-owner-timeout", T0));
    assert.equal(due.delivered.length, 1, "投递成功记入 outcome.delivered");
    assert.equal(due.delivered[0].id, expectedId("project-owner-timeout", T0));
    assert.equal(due.delivered[0].sessionId, "project-owner-timeout");
    assert.equal(steers.length, 1, "满 5 分钟真实投递一次");
    assert.equal(steers[0].id, expectedId("project-owner-timeout", T0));
    assert.equal(steers[0].source?.kind, "plugin-project-owner-reminder");
    occ = occOf();
    assert.equal(occ.nudgesToday, 1);
    assert.equal(occ.busyForMs, 5 * MIN, "0→2 分钟 + 4→7 分钟 = 5 分钟实际忙碌");
    assert.equal(occ.busyMsToday, 5 * MIN);
    assert.equal(occ.busySince, new Date(T0).toISOString());

    clock = T0 + 8 * MIN;
    await engine.observeProjectOwnerOccupancy(clock);
    assert.equal(steers.length, 1, "下一间隔未满不重复投递");
    occ = occOf();
    assert.equal(occ.nudgesToday, 1);
    assert.equal(occ.busyForMs, 6 * MIN);
    assert.equal(occ.busyMsToday, 6 * MIN);
    engine.dispose();
  } finally {
    cleanup();
  }
});

test("W60 引擎：revoke 与 temp 过期后目标被剪除、不再提醒；无目标时 0 次调用", async () => {
  const { dir, cleanup } = withTempDir("ac-occ-prune-");
  try {
    const steers = [];
    let listCalls = 0;
    const rows = [
      { sessionId: "project-owner-p", running: true },
      { sessionId: "project-owner-ttl", running: true },
      { sessionId: "project-owner-rev", running: true },
    ];
    const ctx = {
      get: (name) => {
        if (name === "sessionController") {
          return { list: async () => { listCalls += 1; return rows.map((row) => ({ ...row })); } };
        }
        if (name === "agents") return { get: () => ({ status: "idle", steer: async (p) => { steers.push(p); } }) };
        return null;
      },
    };
    let clock = T0;
    const engine = makeEngine(dir, { ctx, config: { now: () => new Date(clock) } });
    await engine.init();
    assert.equal(engine.claimProjectOwner({ workspaceId: "ws-p", sessionId: "project-owner-p" }).ok, true);
    const ttl = await engine.projectOwnerEnsure({ workspaceId: "ws-ttl", kind: "temp", sessionId: "project-owner-ttl", objective: "临时", scope: "s", ttlMs: 60_000 });
    assert.equal(ttl.ok, true, JSON.stringify(ttl));
    const rev = await engine.projectOwnerEnsure({ workspaceId: "ws-rev", kind: "temp", sessionId: "project-owner-rev", objective: "临时2", scope: "s", ttlMs: 3_600_000 });
    assert.equal(rev.ok, true, JSON.stringify(rev));
    const tickAt = async (ms) => {
      clock = T0 + ms;
      const r = await engine.supervisorTick(clock);
      assert.equal(r.ticked, true);
    };

    await tickAt(0);
    assert.equal(listCalls, 1);
    assert.equal(engine.occupancy.size, 3);
    assert.equal(steers.length, 0);
    assert.equal(engine.occupancy.view("project-owner-rev").state, "busy");
    assert.equal(engine.occupancy.view("project-owner-ttl").state, "busy");

    // 撤销 temp：名册移除，下一轮目标不含它，记录被剪除。
    engine.projectOwners.revoke({ workspaceId: "ws-rev", sessionId: "project-owner-rev", reason: "test-revoke" });
    await tickAt(2 * MIN);
    assert.equal(listCalls, 2);
    // project-owner-ttl 的 TTL 60s 在 t0+2min 已过期（projectOwners.tick 清出）；仅 project-owner-p 仍在岗。
    assert.equal(engine.occupancy.size, 1);
    assert.deepEqual(engine.occupancyTargets(clock), ["project-owner-p"]);
    for (const gone of ["project-owner-rev", "project-owner-ttl"]) {
      const v = engine.occupancy.view(gone, clock);
      assert.equal(v.state, "unknown", `${gone} 已不在目标集合`);
      assert.equal(v.busyMsToday, 0);
      assert.equal(v.busySince, null);
      assert.equal(v.nudgesToday, 0);
    }
    const view = engine.projectOwnersView();
    const revWs = view.workspaces.find((w) => w.workspaceId === "ws-rev");
    assert.deepEqual(revWs.tempCandidates, [], "revoke 的 temp 不在 tempCandidates（不再附 occupancy）");
    const ttlWs = view.workspaces.find((w) => w.workspaceId === "ws-ttl");
    assert.equal(ttlWs.tempCandidates.length, 0, "过期 temp 移入 ended");
    // 过期 temp 被 projectOwners.tick 直接移出名册（不在 tempCandidates，也不进 ended）；其占用记录同步被剪除。
    assert.equal(ttlWs.ended.length, 0, "过期 temp 从名册移除，不在视图里残留 occupancy");
    assert.equal(steers.length, 0, "t0+2min 未满阈值，且离岗者不提醒");

    await tickAt(5 * MIN);
    assert.equal(listCalls, 3);
    assert.equal(steers.length, 1, "只有仍在岗的 project-owner-p 被提醒一次");
    assert.equal(steers[0].source?.kind, "plugin-project-owner-reminder");
    assert.equal(engine.occupancy.view("project-owner-p").nudgesToday, 1);
    assert.equal(engine.occupancy.size, 1);

    // 撤销 primary：无名册目标 → 下一轮 0 次 list，记录清空。
    engine.projectOwners.revoke({ workspaceId: "ws-p", sessionId: "project-owner-p", reason: "done" });
    await tickAt(6 * MIN);
    assert.equal(listCalls, 3, "无目标时 0 次 list 调用");
    assert.equal(engine.occupancy.size, 0);
    assert.equal(steers.length, 1, "撤销后不再产生新提醒");
    assert.equal(engine.projectOwnersView().workspaces.find((w) => w.workspaceId === "ws-p").primary, null);
    engine.dispose();
  } finally {
    cleanup();
  }
});

test("W60 引擎：满 5 分钟真实投递；失败不计数、下一 tick 同 id 重试；成功后计数、下一间隔前不重复；不写账本/state/project-owners.json/campaign", async () => {
  const { dir, cleanup } = withTempDir("ac-occ-delivery-");
  try {
    const attempts = [];
    let failuresLeft = 2;
    let listCalls = 0;
    const ctx = {
      get: (name) => {
        if (name === "sessionController") {
          return { list: async () => { listCalls += 1; return [{ sessionId: "project-owner-s1", running: true }]; } };
        }
        if (name === "agents") {
          return {
            get: (id) => (id !== "project-owner-s1" ? null : {
              status: "idle",
              steer: async (payload) => {
                attempts.push(payload);
                if (failuresLeft > 0) {
                  failuresLeft -= 1;
                  throw new Error("transport down");
                }
              },
            }),
          };
        }
        return null;
      },
    };
    let clock = T0;
    const loggerLines = [];
    const engine = makeEngine(dir, {
      ctx, config: { now: () => new Date(clock) }, logger: (m) => loggerLines.push(String(m)),
    });
    await engine.init();
    assert.equal(engine.claimProjectOwner({ workspaceId: "ws-d", sessionId: "project-owner-s1" }).ok, true);
    // 终态 campaign 不参与 tick 驱动，仅用于证明占用观测不往 campaign 写任何字段。
    const campaign = {
      id: "c-persist-guard",
      objective: "只读哨兵",
      status: "completed",
      workspaceId: "ws-d",
      createdAt: new Date(T0).toISOString(),
      updatedAt: new Date(T0).toISOString(),
      nodes: [],
      units: [],
      reports: [],
      approvals: [],
      questions: [],
      events: [],
      plan: { revision: 1 },
      policy: {},
    };
    engine.store.saveCampaign(campaign);
    const campaignPath = join(dir, "campaigns", `${campaign.id}.json`);
    assert.equal(existsSync(campaignPath), true);
    assert.equal(existsSync(join(dir, "project-owners.json")), true, "project-owners.json 由名册持久化");
    assert.equal("projectOwnerBusyNudgedAt" in engine.store.getCampaign(campaign.id), false);

    // 让 ledger.jsonl 在基线前落盘（名册认领/直接 saveCampaign 不写账本）。
    engine.store.append("test.baseline", null, { note: "占用观测零写入哨兵" });
    const baseline = snapshotFiles(dir);
    const ledgerBefore = engine.ledger().length;
    assert.equal(ledgerBefore, 1);
    const baseKeys = Object.keys(baseline).sort();
    assert.ok(baseKeys.includes("project-owners.json") && baseKeys.includes("ledger.jsonl") && baseKeys.includes("state.json"));

    const tickAt = async (ms) => {
      clock = T0 + ms;
      const r = await engine.supervisorTick(clock);
      assert.equal(r.ticked, true);
    };
    const occOf = () => engine.projectOwnersView().workspaces.find((w) => w.workspaceId === "ws-d").primary.occupancy;

    await tickAt(0);
    await tickAt(3 * MIN);
    assert.equal(attempts.length, 0, "未到阈值不投递");

    // 满 5 分钟：真实投递；首次抛错不计数。
    await tickAt(5 * MIN);
    assert.equal(attempts.length, 1, "满 5 分钟投递一次");
    assert.equal(attempts[0].id, expectedId("project-owner-s1", T0));
    assert.equal(attempts[0].source?.kind, "plugin-project-owner-reminder");
    assert.match(attempts[0].content?.[0]?.text || "", /^【在岗提醒】/);
    let occ = occOf();
    assert.equal(occ.state, "busy");
    assert.equal(occ.nudgesToday, 0, "投递失败不计数");
    assert.equal(occ.busyForMs, 5 * MIN);
    assert.ok(loggerLines.some((line) => /duty delivery failed|occupancy reminder not delivered/.test(line)), "失败必须记日志而非静默吞掉");

    // 下一 tick：仍忙，以同一 id 重试；再次失败仍不计数。
    await tickAt(6 * MIN);
    assert.equal(attempts.length, 2);
    assert.equal(attempts[1].id, attempts[0].id, "失败重试沿用同一提醒 id");
    assert.match(attempts[1].content?.[0]?.text || "", /^【在岗提醒】已连续忙碌约 6 分钟/);
    occ = occOf();
    assert.equal(occ.nudgesToday, 0);
    assert.equal(occ.busyMsToday, 6 * MIN);

    // 7 分钟：第三次尝试成功 → 计数 1，id 仍稳定。
    await tickAt(7 * MIN);
    assert.equal(attempts.length, 3);
    assert.equal(attempts[2].id, attempts[0].id);
    occ = occOf();
    assert.equal(occ.state, "busy");
    assert.equal(occ.nudgesToday, 1);
    assert.equal(occ.busyMsToday, 7 * MIN);
    assert.equal(occ.busyForMs, 7 * MIN);

    // 成功后继续忙到 8、9、10 分钟：仍未满下一个 5 分钟间隔，不投递也不新增计数。
    await tickAt(8 * MIN);
    await tickAt(9 * MIN);
    await tickAt(10 * MIN);
    assert.equal(attempts.length, 3, "下一间隔未满不重复投递");
    occ = occOf();
    assert.equal(occ.nudgesToday, 1);
    assert.equal(occ.busyMsToday, 10 * MIN);
    assert.equal(listCalls, 8, "t0,3,5,6,7,8,9,10 共 8 轮各 1 次 list");

    // 零持久化断言：账本、state.json、project-owners.json、campaign 快照字节级不变；仅既有 duty.json 可变。
    const after = snapshotFiles(dir);
    const changed = Object.keys(after).filter((key) => after[key] !== baseline[key]).sort();
    const added = Object.keys(after).filter((key) => !(key in baseline)).sort();
    assert.deepEqual(added.filter((key) => key !== "duty.json"), [], `除既有 duty.json 外不应新增文件，实际 ${added}`);
    assert.deepEqual(changed.filter((key) => key !== "duty.json"), [], `除既有 duty.json 外不应写盘，实际 ${changed}`);
    for (const key of ["state.json", "ledger.jsonl", "project-owners.json", `campaigns/${campaign.id}.json`]) {
      assert.equal(after[key], baseline[key], `${key} 不应被占用观测改写`);
      assert.equal(after[key].includes("occupancy"), false, `${key} 不含 occupancy 字段`);
      assert.equal(after[key].includes("projectOwnerBusyNudgedAt"), false, `${key} 不含 projectOwnerBusyNudgedAt`);
      assert.equal(after[key].includes("projectOwner.busy-reminded"), false, `${key} 不含旧提醒事件`);
    }
    assert.equal(engine.ledger().length, ledgerBefore, "账本条数不变");
    assert.equal(ledgerKinds(engine).includes("campaign.projectOwner.busy-reminded"), false);
    const stored = engine.store.getCampaign(campaign.id);
    assert.equal("projectOwnerBusyNudgedAt" in stored, false, "campaign 无 projectOwnerBusyNudgedAt");
    assert.equal("occupancy" in stored, false, "campaign 无 occupancy 字段");
    assert.equal(stored.events.length, 0, "campaign 事件未被写入");
    engine.dispose();
  } finally {
    cleanup();
  }
});

test("0015 B2/actor：pause/resume/cancel/abandon 账本 payload 带 actor 且保留原字段（默认 null）", async () => {
  const { dir, cleanup } = withTempDir("ac-actor-events-");
  try {
    const engine = makeEngine(dir, { config: { now: () => new Date(T0) } });
    await engine.init();
    const actor = { principalId: "human:u-1", via: "panel", display: "用户" };
    const stamp = new Date(T0).toISOString();
    const save = (id, over = {}) => {
      const campaign = {
        id, objective: `目标 ${id}`, status: "running", createdAt: stamp, updatedAt: stamp,
        nodes: [], units: [], reports: [], approvals: [], questions: [], events: [],
        plan: { revision: 1 }, policy: {}, taskSpec: { writeMode: "readOnly", risk: "r1" },
        ...over,
      };
      engine.store.saveCampaign(campaign);
      return campaign;
    };
    const lastEntry = (id, kind) => engine.ledger(id).filter((e) => e.kind === kind).pop();

    // pause
    save("c-actor-pause");
    const paused = engine.pause("c-actor-pause", { actor });
    assert.equal(paused.ok, true);
    let entry = lastEntry("c-actor-pause", "campaign.paused");
    assert.ok(entry, "campaign.paused 已落账");
    assert.deepEqual(entry.payload.actor, actor);
    assert.equal(entry.payload.pauseEpoch, 1, "保留 pauseEpoch");

    // resume（带 actor）
    const resumed = engine.resume("c-actor-pause", { actor });
    assert.equal(resumed.ok, true, JSON.stringify(resumed.error || ""));
    entry = lastEntry("c-actor-pause", "campaign.resumed");
    assert.ok(entry, "campaign.resumed 已落账");
    assert.deepEqual(entry.payload.actor, actor);
    assert.equal(entry.payload.pauseEpoch, 2, "保留 pauseEpoch");

    // pause/resume 不传 actor → payload.actor 显式为 null
    save("c-actor-null");
    assert.equal(engine.pause("c-actor-null").ok, true);
    assert.equal(lastEntry("c-actor-null", "campaign.paused").payload.actor, null);
    assert.equal(engine.resume("c-actor-null").ok, true);
    assert.equal(lastEntry("c-actor-null", "campaign.resumed").payload.actor, null);
    assert.equal(lastEntry("c-actor-null", "campaign.resumed").payload.pauseEpoch, 2);

    // cancel（带 actor）：保留 closedQuestions/cancelledNodes/releasedSlots 原字段。
    save("c-actor-cancel", {
      nodes: [{ id: "u1", kind: "unit", status: "queued" }, { id: "u2", kind: "unit", status: "accepted" }],
      units: [{ id: "u1", status: "pending" }],
    });
    const cancelled = engine.cancel("c-actor-cancel", { actor });
    assert.equal(cancelled.ok, true);
    entry = lastEntry("c-actor-cancel", "campaign.cancelled");
    assert.ok(entry, "campaign.cancelled 已落账");
    assert.deepEqual(entry.payload.actor, actor);
    assert.deepEqual(entry.payload.cancelledNodes, ["u1"]);
    assert.ok("releasedSlots" in entry.payload && "closedQuestions" in entry.payload, "保留原字段");
    // 默认 actor=null。
    save("c-actor-cancel-null");
    assert.equal(engine.cancel("c-actor-cancel-null").ok, true);
    entry = lastEntry("c-actor-cancel-null", "campaign.cancelled");
    assert.equal(entry.payload.actor, null);
    assert.ok("closedQuestions" in entry.payload && "cancelledNodes" in entry.payload && "releasedSlots" in entry.payload);

    // abandonByQuestion（带 actor）：by 保留，actor 同形进入 payload。
    const question = { id: "q-abandon-1", state: "open", text: "要放弃吗", answeredBy: "human" };
    const ab = save("c-actor-abandon", { status: "awaiting-human", questions: [question], approvals: [] });
    const abandoned = engine.abandonByQuestion(ab, ab.questions[0], { actor });
    assert.equal(abandoned.ok, true, JSON.stringify(abandoned.error || ""));
    entry = lastEntry("c-actor-abandon", "campaign.abandoned");
    assert.ok(entry, "campaign.abandoned 已落账");
    assert.equal(entry.payload.questionId, "q-abandon-1");
    assert.equal(entry.payload.by, "human:u-1", "by 保留既有口径（actor.principalId 优先）");
    assert.deepEqual(entry.payload.actor, actor);
    assert.equal(typeof entry.payload.closed, "number");

    // abandon 默认 actor=null：by 回落到 answeredBy/human。
    const question2 = { id: "q-abandon-2", state: "open", text: "再确认", answeredBy: "human" };
    const ab2 = save("c-actor-abandon-null", { status: "awaiting-human", questions: [question2], approvals: [] });
    assert.equal(engine.abandonByQuestion(ab2, ab2.questions[0]).ok, true);
    entry = lastEntry("c-actor-abandon-null", "campaign.abandoned");
    assert.equal(entry.payload.actor, null);
    assert.equal(entry.payload.by, "human");
    assert.equal(engine.verifyLedger().ok, true, "账本 hash 链有效");
    engine.dispose();
  } finally {
    cleanup();
  }
});

test("0015 B1/B2/B3：startCampaign 返回瞬态 advisories；开工汇报含 capacityLine 与提示行；list() 含瞬态 dispatch", async () => {
  const { dir, cleanup } = withTempDir("ac-dispatch-start-");
  try {
    const sink = [];
    const agent = {
      status: "idle",
      steer: async (input) => { sink.push(input); },
      followup: async (input) => { sink.push(input); },
    };
    const ctx = {
      get: (name) => (name === "agents"
        ? { get: (id) => (id === "sess-root" ? agent : undefined) }
        : null),
    };
    const runner = makeRunner({ hold: true });
    const engine = makeEngine(dir, { ctx, runner });
    await engine.init();
    // execute=1 压低 effectiveK；maxParallel 缺省 2；2 个独立单元；未传 verify → unspecified。
    const request = baseRequest({
      supervisor: { sessionId: "sess-root", name: "lead" },
      capacity: { execute: 1, integrate: 2, verify: 2, tool: 4 },
    });
    const result = await engine.startCampaign(request);
    assert.equal(result.ok, true, JSON.stringify(result.errors || []));
    const campaign = result.campaign;

    // ---- B1：advisories 为纯派生数组，等于 dispatchLint(campaign) ----
    assert.ok(Array.isArray(result.advisories), "startCampaign 成功返回 advisories 数组");
    assert.deepEqual(result.advisories, dispatchLint(campaign));
    const codes = result.advisories.map((a) => a.code);
    assert.ok(codes.includes("verify_unspecified"), `应提示 verify_unspecified，实际 ${JSON.stringify(codes)}`);
    assert.ok(codes.includes("parallel_clamped"), `应提示 parallel_clamped，实际 ${JSON.stringify(codes)}`);
    assert.ok(result.advisories.length <= 2);
    for (const advisory of result.advisories) assert.equal(typeof advisory.message, "string");

    // advisories 不写入 campaign 快照 / state / 账本。
    const stored = engine.store.getCampaign(campaign.id);
    assert.equal("advisories" in stored, false, "campaign 快照不含 advisories");
    assert.equal("advisories" in result.campaign, false);
    const campaignFile = readFileSync(join(dir, "campaigns", `${campaign.id}.json`), "utf8");
    assert.equal(campaignFile.includes('"advisories"'), false, "campaign 文件不落 advisories");
    const stateText = readFileSync(join(dir, "state.json"), "utf8");
    assert.equal(stateText.includes('"advisories"'), false, "state.json 不落 advisories");
    for (const entry of engine.ledger(campaign.id)) {
      assert.equal(Object.prototype.hasOwnProperty.call(entry.payload || {}, "advisories"), false, `账本 ${entry.kind} 不带 advisories`);
    }

    // ---- B2：开工汇报容量行用 capacityLine + 保留单元/节点数，尾部逐行提示 ----
    const capacityText = capacityLine(campaign);
    assert.equal(typeof capacityText, "string");
    assert.match(capacityText, /^并行：并发 1 · 计划 effectiveK 1=min\(execute 1, integrate 2, verify 2, tool 4\)（瓶颈 execute） · maxParallel 2 · canary /);
    let startedText = null;
    await waitFor(() => {
      const hit = sink.find((m) => m && m.source && m.source.kind === "plugin-report"
        && m.content && m.content[0] && typeof m.content[0].text === "string"
        && m.content[0].text.includes("【开工】"));
      if (hit) startedText = hit.content[0].text;
      return !!hit;
    }, { label: "开工汇报投递" });
    const reportLines = startedText.split("\n");
    const capacityReportLine = reportLines.find((line) => line.includes(capacityText));
    assert.ok(capacityReportLine, `开工汇报应包含 capacityLine 原文：${capacityText}`);
    assert.ok(capacityReportLine.includes(`单元 ${campaign.nodes.filter((n) => n.kind === "unit").length}`), "保留单元数");
    assert.ok(capacityReportLine.includes(`节点 ${campaign.nodes.length}`), "保留节点数");
    assert.ok(capacityReportLine.includes("卡点/待你拍板会单独报"), "保留既有尾句");
    assert.equal(startedText.includes("容量：并行"), false, "不得再出现旧容量行");
    for (const advisory of result.advisories) {
      assert.ok(reportLines.includes(`提示：${advisory.message}`), `开工汇报应逐行追加提示：${advisory.message}`);
    }
    // 提示行位于开工汇报尾部：最后 N 行正是提示行。
    assert.deepEqual(reportLines.slice(-result.advisories.length), result.advisories.map((a) => `提示：${a.message}`));

    // ---- B3：list() 每项带瞬态 dispatch；不写入 summary/state ----
    const items = engine.list();
    const item = items.find((i) => i.id === campaign.id);
    assert.ok(item, "list() 含新 campaign");
    assert.deepEqual(item.dispatch, dispatchFacts(stored));
    assert.equal(item.dispatch.concurrency, 1);
    assert.equal(item.dispatch.maxParallel, 2);
    assert.equal(item.dispatch.verificationMode, "unspecified");
    for (const other of items) {
      assert.deepEqual(other.dispatch, dispatchFacts(engine.store.getCampaign(other.id)));
    }
    assert.equal(readFileSync(join(dir, "state.json"), "utf8"), stateText, "list() 不写 state.json");
    assert.equal("dispatch" in stored, false, "dispatch 只在 list 返回投影，不写 campaign");
    assert.equal(campaignFile.includes('"dispatch"'), false, "campaign 文件不含 dispatch");
    assert.equal(stateText.includes('"dispatch"'), false, "state.json 摘要不含 dispatch");
    assert.equal(readFileSync(join(dir, "campaigns", `${campaign.id}.json`), "utf8").includes('"dispatch"'), false);

    // 收尾：放行假执行器并等终态，再释放引擎。
    runner.release();
    await settle(engine, campaign.id, { timeoutMs: 5000 });
    engine.dispose();
  } finally {
    cleanup();
  }
});

test("W90 projectOwnerList：workspace 标题/路径/id 均可筛选，未知工作区不误返全员", async () => {
  const { dir, cleanup } = withTempDir("ac-project-owner-list-alias-");
  try {
    const root = "/tmp/example/sample-project";
    const nested = `${root}/child-project`;
    const registeredChild = `${root}/project-b`;
    const rows = [
      { id: "ws-mgmt", title: "示例项目", defaultEnvironmentId: "env-mgmt" },
      { id: "ws-other", title: "总表", defaultEnvironmentId: "env-other" },
      { id: "ws-child", title: "独立项目", defaultEnvironmentId: "env-child" },
    ];
    const dirs = new Map([["env-mgmt", root], ["env-other", "/tmp/example/other-project"], ["env-child", registeredChild]]);
    const registry = {
      list: () => rows,
      environments: { mainDirectory: (environmentId) => dirs.get(environmentId) || "" },
    };
    const ctx = {
      get: (name) => (name === "workspaceRegistry"
        ? registry
        : null),
    };
    const engine = makeEngine(dir, { ctx });
    await engine.init();
    // 实际名册里的项目负责人常在工作区根的下级目录（如 <工作区>/<repo>）。
    assert.equal(engine.claimProjectOwner({ workspaceId: nested, sessionId: "project-owner-mgmt" }).ok, true);
    assert.equal(engine.claimProjectOwner({ workspaceId: registeredChild, sessionId: "project-owner-child" }).ok, true);
    for (const filter of [
      { workspace: "示例项目" }, { workspace: root }, { workspace: nested }, { workspaceId: "ws-mgmt" },
    ]) {
      const listed = await engine.projectOwnerList(filter);
      assert.equal(listed.ok, true);
      assert.equal(listed.projectOwners.length, 1, `筛选 ${JSON.stringify(filter)} 应命中 1 位`);
      assert.equal(listed.projectOwners[0].sessionId, "project-owner-mgmt");
      assert.equal(listed.projectOwners[0].workspaceId, nested);
    }
    const child = await engine.projectOwnerList({ workspace: "独立项目" });
    assert.deepEqual(child.projectOwners.map((projectOwner) => projectOwner.sessionId), ["project-owner-child"], "独立登记的子工作区只归自己");
    const miss = await engine.projectOwnerList({ workspace: "不存在的工作区" });
    assert.equal(miss.ok, true);
    assert.equal(miss.projectOwners.length, 0, "未知标题不能退化成不过滤");
    assert.equal(await engine.resolveProjectOwnerWorkspaceId({ workspace: "示例项目" }), "ws-mgmt");
    engine.dispose();
  } finally {
    cleanup();
  }
});
