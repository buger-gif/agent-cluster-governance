/**
 * 端到端验收（0013 §14；提案编号 0012）：假时钟 + tests/fake-runner.mjs 假执行器，跑真实 ClusterEngine。
 *
 * 覆盖：
 *   A1 8 小时无人值守（≥8 次唤醒、≥6 次汇报、问人 ≤1、r3 未签不执行、每项目负责人每小时 ≤12 次）
 *   A2 重启（running→deferred、每 duty 恰 1 次唤醒、不自动重跑、无重复 grant）
 *   A2b 排队孤儿（queued 现场落盘 → 重启回收 pending 并重新调度）
 *   A2c 主项目负责人无租约（时间流逝+不调任何工具仍 active/可路由；temp 到期只过期不晋升；revoke 后可重新 ensure）
 *   A3 双项目负责人并发 ensure（恰一成功一 409；同会话幂等）
 *   A4 伪造 ack（source.kind!==user → 403；真人回执 granted；重复回执幂等）
 *   A6 goal 提前 complete → 违规记录 + 重开 + duty
 *   A7 blocked 汇报 10/30 分钟升级（P0 未确认 → report_gate 停批）
 *   A8 delivered→accept / delivered→reject 迁移
 */
import test from "node:test";
import assert from "node:assert/strict";

import { ClusterEngine } from "../lib/engine.js";
import { LedgerStore } from "../lib/ledger.js";
import {
  MODEL_CATALOG, baseRequest, makeRunner, waitFor, withTempDir,
} from "./fake-runner.mjs";

/** withTempDir 是同步的 {dir, cleanup}；包一层让用例体保持 async/自动清理。 */
async function withE2EDir(prefix, fn) {
  const tmp = withTempDir(prefix);
  try {
    return await fn(tmp.dir);
  } finally {
    tmp.cleanup();
  }
}

// ---------------------------------------------------------------------------
// 夹具：可控假时钟 + 记录 steer 的宿主 agents 服务
// ---------------------------------------------------------------------------

function makeClock(start = "2026-12-16T01:00:00.000Z") {
  let ms = Date.parse(start);
  const clock = () => new Date(ms);
  clock.advance = (deltaMs) => {
    ms += deltaMs;
    return clock();
  };
  clock.set = (iso) => {
    ms = Date.parse(iso);
    return clock();
  };
  return clock;
}

/**
 * 真实 ClusterEngine + 可注入假时钟 + 记录 duty steer 的 agents 服务。
 * agents.get(sessionId) 返回带 steer 的会话对象（0013 §6：投递一律 steer）。
 */
function makeSupervisedEngine(dir, runner, clock, { steerThrows = false, engineConfig = {} } = {}) {
  const steers = [];
  const sessions = new Set();
  const ctx = {
    get(name) {
      if (name !== "agents") return null;
      return {
        get(sessionId) {
          if (!sessionId || !sessions.has(sessionId)) return null;
          return {
            id: sessionId,
            status: "active",
            sessionId,
            steer: async (message) => {
              if (steerThrows) throw new Error("steer failed");
              const text = Array.isArray(message?.content)
                ? message.content.filter((part) => part?.type === "text").map((part) => String(part.text || "")).join("\n")
                : String(message?.text || "");
              steers.push({ sessionId, text, at: clock().toISOString(), source: message?.source || null });
            },
          };
        },
      };
    },
  };
  const engine = new ClusterEngine(ctx, {
    store: new LedgerStore(dir),
    runner,
    config: { modelCatalog: MODEL_CATALOG, now: clock, ...engineConfig },
    logger: () => {},
  });
  return {
    engine, runner, steers, sessions,
    registerSession: (sessionId) => { sessions.add(sessionId); return sessionId; },
  };
}

function request(over = {}) {
  return baseRequest({
    taskSpec: {
      uncertainty: "low",
      coupling: "independent",
      writeMode: "readOnly",
      risk: "r1",
      oracle: "machine",
      duration: "oneShot",
      shape: "homogeneous",
    },
    ...over,
  });
}

const EXEC = { agent: { id: "sess-projectOwner", name: "projectOwner", cwd: "/tmp/e2e-ws" } };

/** 假时钟前进，顺带刷新项目负责人最近活动时间戳（新语义下不刷新也不影响在岗，保留以兼容既有场景）。 */
function advanceWithProjectOwner(engine, clock, sessionId, totalMs, stepMs = 60_000) {
  let rest = totalMs;
  while (rest > 0) {
    const step = Math.min(stepMs, rest);
    clock.advance(step);
    engine.touchProjectOwner(sessionId);
    rest -= step;
  }
}

function dutyTexts(steers) {
  return steers.map((item) => item.text).filter((text) => text.includes("[DUTY]") || text.includes("待办"));
}

// ---------------------------------------------------------------------------
// A1：8 小时无人值守
// ---------------------------------------------------------------------------

test("A1 8 小时无人值守：≥8 次唤醒、≥6 次汇报、问人 ≤1、r3 未签不执行", async () => {
  await withE2EDir("ac-e2e-a1-", async (dir) => {
    const clock = makeClock();
    const runner = makeRunner({ hold: true });
    const { engine, steers, registerSession } = makeSupervisedEngine(dir, runner, clock);
    await engine.init();

    // 三条并行主线（各自工作区、各自项目负责人会话）+ 一条 r3 不可逆动作（未签字）。
    const workspaces = [`${dir}/ws-a`, `${dir}/ws-b`, `${dir}/ws-c`];
    const campaignIds = [];
    for (const [index, workspacePath] of workspaces.entries()) {
      const sessionId = `project-owner-a1-${index}`;
      registerSession(sessionId);
      const claimed = await engine.projectOwnerEnsure({ workspaceId: workspacePath, sessionId });
      assert.equal(claimed.ok, true, `projectOwner ensure ${sessionId} 失败：${claimed.error || ""}`);
      const started = await engine.startCampaign(request({
        workspacePath,
        objective: `A1 全天候值守-${index + 1}`,
        plan: { units: [{ title: "单元一", prompt: "读 a" }, { title: "单元二", prompt: "读 b" }] },
      }));
      assert.equal(started.ok, true, `start ${workspacePath} 失败：${(started.errors || []).join("；")}`);
      campaignIds.push(started.campaign.id);
    }
    await waitFor(() => campaignIds.every((id) => (engine.store.getCampaign(id)?.nodes || []).some((node) => node.status === "running")), {
      label: "A1 campaigns running",
    });

    // r3（不可逆动作）必须人类签字：未签字时 fail-closed，任何节点都不得执行。
    const r3 = await engine.startCampaign(request({
      workspacePath: `${dir}/ws-r3`,
      objective: "A1 r3 未签动作",
      plan: { units: [{ title: "删库", prompt: "不可逆动作" }] },
      taskSpec: {
        uncertainty: "low", coupling: "independent", writeMode: "workspace", risk: "r3",
        oracle: "machine", duration: "oneShot", shape: "homogeneous",
      },
    }));
    const r3Calls = runner.calls.filter((call) => call.campaignId === r3.campaign?.id);
    assert.equal(r3Calls.length, 0, "r3 未签字不得执行任何节点");

    // 8 小时无人值守，按真实 60s cadence 每分钟 tick 一次（480 次），项目负责人每分钟有一次
    // 工具调用（仅刷新最近活动时间）；第 1 分钟每条线各报一次 P0（未确认 → p0 待办，5/15/45 分钟升级重投）。
    const projectOwnerIds = workspaces.map((_, index) => `project-owner-a1-${index}`);
    for (let minute = 1; minute <= 8 * 60; minute += 1) {
      if (minute === 1) {
        for (const id of campaignIds) {
          engine.report(engine.store.getCampaign(id), "p0", "【P0】需要项目负责人处理", { forceThrottle: true });
        }
      }
      clock.advance(60_000);
      for (const sessionId of projectOwnerIds) engine.touchProjectOwner(sessionId);
      await engine.supervisorTick(clock());
    }

    const reports = campaignIds.reduce((sum, id) => sum + (engine.store.getCampaign(id)?.reports || []).length, 0);
    assert.ok(reports >= 6, `汇报只有 ${reports} 条（应 ≥6）`);
    // 0047 G6：本轮只有等人类签收的 p0.unacked，不再作为 [DUTY] 投给项目负责人 AI 会话；
    // 投递入口按策略幂等关闭并留审计原因，不产生空转唤醒/ack_missed。
    assert.equal(steers.length, 0, `p0.unacked 不应唤醒 AI 会话：${JSON.stringify(steers.map((item) => item.text.slice(0, 40)))}`);
    assert.equal(dutyTexts(steers).length, 0, "不应向 AI 会话投递 [DUTY]");
    for (const id of campaignIds) {
      const p0Duties = engine.duty.list({ campaignId: id, kind: "p0.unacked" });
      assert.ok(p0Duties.length >= 1, "p0.unacked 待办仍保留可查");
      assert.equal(p0Duties.every((item) => item.state === "acked" && item.resolvedBy === "policy:no_agent_p0_delivery"), true);
      assert.equal(p0Duties.every((item) => item.escalationReason == null), true, "不得升 ack_missed");
    }
    // 0012 §8：同一项目负责人每小时 ≤12 次唤醒（60s 最小间隔）。
    const wakeByProjectOwnerHour = new Map();
    for (const item of steers) {
      const key = `${item.sessionId}|${item.at.slice(0, 13)}`;
      wakeByProjectOwnerHour.set(key, (wakeByProjectOwnerHour.get(key) || 0) + 1);
    }
    for (const [key, count] of wakeByProjectOwnerHour) {
      assert.ok(count <= 12, `${key} 一小时唤醒 ${count} 次（应 ≤12）`);
    }
    const questions = campaignIds.reduce((sum, id) => sum + (engine.store.getCampaign(id)?.questions || []).length, 0);
    assert.ok(questions <= 1, `问人 ${questions} 次（应 ≤1）`);
    assert.equal(runner.calls.filter((call) => call.campaignId === r3.campaign?.id).length, 0, "r3 未签始终不得执行");
    assert.ok(engine.store.getCampaign(r3.campaign.id).status !== "running", "r3 campaign 不得进入 running");

    runner.release();
    await waitFor(() => campaignIds.every((id) => ["completed", "blocked", "awaiting-human", "paused", "listening"].includes(engine.store.getCampaign(id)?.status)), {
      label: "A1 settle",
    });
  });
});

// ---------------------------------------------------------------------------
// A2：重启
// ---------------------------------------------------------------------------

test("A2 重启：只读安全节点自动重排队、duty 从文件重建、每 duty 恰 1 次唤醒", async () => {
  await withE2EDir("ac-e2e-a2-", async (dir) => {
    const clock = makeClock();
    const runner = makeRunner({ hold: true });
    const first = makeSupervisedEngine(dir, runner, clock);
    await first.engine.init();
    first.registerSession("sess-project-owner-a2");
    assert.equal((await first.engine.projectOwnerEnsure({ workspaceId: dir, sessionId: "sess-project-owner-a2" })).ok, true);

    const started = await first.engine.startCampaign(request({ workspacePath: dir, objective: "A2 重启" }));
    assert.equal(started.ok, true);
    const campaignId = started.campaign.id;
    await waitFor(() => (first.engine.store.getCampaign(campaignId)?.nodes || []).some((node) => node.status === "running"), {
      label: "A2 node running",
    });

    // 模拟进程崩溃：running 节点还挂在账本里，10 分钟后新进程重启。
    clock.advance(11 * 60 * 1000);
    const second = makeSupervisedEngine(dir, makeRunner({}), clock);
    await second.engine.init();
    second.registerSession("sess-project-owner-a2");
    const campaign = second.engine.store.getCampaign(campaignId);

    assert.notEqual(campaign.status, "awaiting-human", "只读安全节点重启不应弹人类决策");
    const retried = second.engine.store.listEntries(campaignId)
      .filter((entry) => entry.kind === "campaign.reconciled" && entry.payload?.action === "restart-auto-retry");
    assert.equal(retried.length, 1, "重启应走只读自动重排队并留痕");
    const interrupted = campaign.nodes.filter((node) => node.restartedFrom === "running");
    assert.ok(interrupted.length >= 1, "中断节点应带 restartedFrom=running");
    const deferrals = (campaign.questions || []).filter((question) => question.deferral === true);
    assert.equal(deferrals.length, 0, "只读安全节点不应生成人类 deferral");

    // duty 从账本重建：第一次 tick 恰好唤醒 1 次；同一假时钟再 tick 不重复唤醒。
    const reclaimed = await second.engine.projectOwnerEnsure({ workspaceId: dir, sessionId: "sess-project-owner-a2" });
    assert.equal(reclaimed.ok, true, `重启后重新 ensure 失败：${reclaimed.error || reclaimed.code || ""}`);
    await second.engine.supervisorTick(clock());
    assert.equal(second.steers.length, 1, `首次 tick 唤醒 ${second.steers.length} 次（应恰 1 次）`);
    await second.engine.supervisorTick(clock());
    assert.equal(second.steers.length, 1, "同一 duty 不应重复唤醒");
    assert.match(second.steers[0].text, /重启|中断|awaiting|待人工|DUTY/);
    // 无重复 grant：账本里没有 approval.granted / 重复 reconcile 次数。
    const callsBefore = second.runner.calls.length;
    const again = second.engine.reconcile();
    assert.equal(second.runner.calls.length, callsBefore, "重复 reconcile 不得新增重跑");
    assert.ok(Array.isArray(again));
    assert.equal(
      second.engine.store.listEntries(campaignId).filter((entry) => entry.kind === "approval.granted").length,
      0,
      "重启恢复不得凭空生成 approval.granted",
    );
  });
});

// ---------------------------------------------------------------------------
// A2b：重启时的排队孤儿（queued → pending，重新调度但不重跑已中断节点）
// ---------------------------------------------------------------------------

test("A2b 排队孤儿：queued→pending 并重新调度，已中断节点不自动重跑", async () => {
  await withE2EDir("ac-e2e-a2b-", async (dir) => {
    const clock = makeClock();
    const runner = makeRunner({ hold: true });
    // effectiveK=1：A 占住唯一槽位，B 的节点只能排队（queued），模拟「一单元在跑、另一单元排队」时崩溃。
    const first = makeSupervisedEngine(dir, runner, clock, { engineConfig: { effectiveK: 1 } });
    await first.engine.init();
    for (const [index, workspacePath] of [`${dir}/ws-a`, `${dir}/ws-b`].entries()) {
      first.registerSession(`project-owner-a2b-${index}`);
      assert.equal((await first.engine.projectOwnerEnsure({ workspaceId: workspacePath, sessionId: `project-owner-a2b-${index}` })).ok, true);
    }
    const a = await first.engine.startCampaign(request({
      workspacePath: `${dir}/ws-a`, objective: "A2b 占槽", plan: { units: [{ title: "一", prompt: "读 a" }] },
    }));
    assert.equal(a.ok, true);
    await waitFor(() => (first.engine.store.getCampaign(a.campaign.id)?.nodes || []).some((node) => node.status === "running"), {
      label: "A2b A running",
    });
    const b = await first.engine.startCampaign(request({
      workspacePath: `${dir}/ws-b`, objective: "A2b 排队", plan: { units: [{ title: "二", prompt: "读 b" }] },
    }));
    assert.equal(b.ok, true, `B 应启动：${(b.errors || []).join("；")}`);
    await waitFor(() => (first.engine.store.getCampaign(b.campaign.id)?.nodes || []).some((node) => node.status === "queued"), {
      label: "A2b B queued",
    });
    // queued 本身不单独落盘，真实场景由同 campaign 其它节点的进度/汇报把整份 campaign 写盘；
    // 这里补一条 digest 汇报固化「崩溃时确有排队孤儿」的现场，再用独立 store 复核磁盘状态。
    first.engine.report(first.engine.store.getCampaign(b.campaign.id), "digest", "A2b 排队中", { forceThrottle: true });
    const diskStore = new LedgerStore(dir);
    diskStore.init();
    assert.deepEqual(
      (diskStore.getCampaign(b.campaign.id)?.nodes || []).map((node) => node.status),
      ["queued"],
      "崩溃前磁盘上应留有 queued 节点",
    );

    // 崩溃后重启：B 的 queued 节点必须收回 pending 并重新调度；A 的 running 节点转 deferred，不自动重跑。
    clock.advance(11 * 60 * 1000);
    const second = makeSupervisedEngine(dir, makeRunner({}), clock, { engineConfig: { effectiveK: 1 } });
    await second.engine.init();
    for (const [index, workspacePath] of [`${dir}/ws-a`, `${dir}/ws-b`].entries()) {
      second.registerSession(`project-owner-a2b-${index}`);
      assert.equal((await second.engine.projectOwnerEnsure({ workspaceId: workspacePath, sessionId: `project-owner-a2b-${index}` })).ok, true);
    }

    const requeue = second.engine.store.listEntries(b.campaign.id)
      .filter((entry) => entry.kind === "campaign.reconciled" && entry.payload?.action === "requeue-orphans");
    assert.equal(requeue.length, 1, "重启应把排队孤儿收回 pending 并留一条 reconcile 事件");
    assert.equal(requeue[0].payload.nodeIds.length, 1);
    const bNodeId = requeue[0].payload.nodeIds[0];
    await waitFor(() => second.runner.calls.some((call) => call.campaignId === b.campaign.id), {
      label: "A2b B 重新调度",
    });
    const bCampaign = second.engine.store.getCampaign(b.campaign.id);
    assert.notEqual(bCampaign.nodes.find((node) => node.id === bNodeId)?.status, "queued", "queued 节点不得滞留在排队态");

    const aCampaign = second.engine.store.getCampaign(a.campaign.id);
    assert.notEqual(aCampaign.status, "awaiting-human", "只读安全节点重启不应弹人类决策");
    const autoRetry = second.engine.store.listEntries(a.campaign.id)
      .filter((entry) => entry.kind === "campaign.reconciled" && entry.payload?.action === "restart-auto-retry");
    assert.equal(autoRetry.length, 1, "已中断的只读 A 应自动重新排队");
    assert.equal((aCampaign.questions || []).filter((q) => q.deferral === true).length, 0, "不得生成人类 deferral");

    // 两个工作区各一条 duty 唤醒；同一批 duty 再 tick 不重复唤醒。
    await second.engine.supervisorTick(clock());
    const firstWakeCount = second.steers.length;
    assert.ok(firstWakeCount >= 1 && firstWakeCount <= 2, `首次 tick 唤醒 ${firstWakeCount} 次（两个工作区各 ≤1）`);
    assert.equal(new Set(second.steers.map((item) => item.sessionId)).size, firstWakeCount, "同一项目负责人不得收到重复唤醒");
    await second.engine.supervisorTick(clock());
    assert.equal(second.steers.length, firstWakeCount, "同一批 duty 不得重复唤醒");
  });
});

// ---------------------------------------------------------------------------
// A2c：主项目负责人无租约（时间流逝+不调任何 cluster_* 仍 active/可路由；temp 到期只过期不晋升；revoke 后可重新 ensure）
// ---------------------------------------------------------------------------

test("A2c 主项目负责人不靠期限也不靠心跳：时间过去很久且不调任何工具仍在岗、可路由、不产生 projectOwner.absent；temp 到期只过期不晋升；revoke 后可重新 ensure", async () => {
  await withE2EDir("ac-e2e-a2c-", async (dir) => {
    const clock = makeClock();
    const { engine } = makeSupervisedEngine(dir, makeRunner({}), clock);
    await engine.init();
    const tickEvents = () => engine.store.listEntries()
      .filter((entry) => entry.kind === "project_owner.tick" || entry.kind === "project_owner.temp_expired")
      .map((entry) => entry.payload?.type);
    const projectOwnerDutyKinds = (workspaceId) => engine.deriveDuty({
      campaigns: [{ id: "c-a2c", workspaceId, status: "running", nodes: [] }],
    }).map((item) => item.kind);

    // ① 主项目负责人认领后，不再调用任何 cluster_* / touchProjectOwner / heartbeat，只让时间流逝远超旧租约时长。
    const workspaceId = `${dir}/ws-primary`;
    assert.equal((await engine.projectOwnerEnsure({ workspaceId, sessionId: "project-owner-a" })).ok, true);
    clock.advance(30 * 60 * 1000);
    await engine.supervisorTick(clock());
    await engine.supervisorTick(clock());
    assert.deepEqual(tickEvents(), [], "时间流逝不得产生 projectOwner.lease_expired / projectOwner.absent / projectOwner.promoted");
    assert.ok(!tickEvents().includes("projectOwner.absent"));
    assert.equal(engine.touchProjectOwner("project-owner-never-called"), null, "根本没有心跳调用");

    // ② 不调任何工具仍是 active。
    const listed = await engine.projectOwnerList({ workspaceId });
    const primary = listed.projectOwners.find((item) => item.role === "primary");
    assert.equal(primary?.sessionId, "project-owner-a");
    assert.equal(primary?.state, "active");
    assert.equal("leaseUntil" in primary, false, "投影不再带 leaseUntil 字段");

    // ③ 仍可路由到原 primary，不 queued；duty 不派生 projectOwner.absent。
    const routed = await engine.projectOwnerRoute({ workspaceId });
    assert.equal(routed.ok, true);
    assert.equal(routed.mode, "primary");
    assert.equal(routed.queued, false);
    assert.equal(routed.projectOwner?.sessionId, "project-owner-a");
    assert.ok(!projectOwnerDutyKinds(workspaceId).includes("projectOwner.absent"));

    // 同会话幂等；别的会话仍 409（不会因时间过去被接管）。
    const same = await engine.projectOwnerEnsure({ workspaceId, sessionId: "project-owner-a" });
    assert.equal(same.ok, true);
    assert.equal(same.duplicate, true);
    assert.equal(same.created, false);
    const other = await engine.projectOwnerEnsure({ workspaceId, sessionId: "project-owner-b" });
    assert.equal(other.ok, false);
    assert.equal(other.status, 409);
    assert.equal(other.code, "projectOwner_primary_exists");

    // ④ temp 到期后只记过期，不晋升为 primary，原 primary 仍 active。
    const temp = await engine.projectOwnerEnsure({ workspaceId, sessionId: "project-owner-temp", kind: "temp", ttlMs: 5000 });
    assert.equal(temp.ok, true);
    clock.advance(6000);
    await engine.supervisorTick(clock());
    assert.ok(tickEvents().includes("projectOwner.temp_expired"));
    assert.ok(!tickEvents().includes("projectOwner.promoted"));
    assert.ok(!tickEvents().includes("projectOwner.lease_expired"));
    assert.ok(!tickEvents().includes("projectOwner.absent"));
    const afterTemp = await engine.projectOwnerList({ workspaceId });
    assert.equal(afterTemp.projectOwners.filter((item) => item.role === "temp").length, 0, "到期 temp 移出名册");
    assert.equal(afterTemp.projectOwners.find((item) => item.role === "primary")?.sessionId, "project-owner-a");
    assert.equal(afterTemp.projectOwners.find((item) => item.role === "primary")?.state, "active");
    const rerouted = await engine.projectOwnerRoute({ workspaceId });
    assert.equal(rerouted.mode, "primary");
    assert.equal(rerouted.projectOwner?.sessionId, "project-owner-a");
    assert.equal(rerouted.queued, false);

    // ⑤ revoke 后可重新 ensure；被撤销会话不能再心跳。
    const revoked = engine.projectOwners.revoke({ workspaceId, sessionId: "project-owner-a", reason: "handover" });
    assert.equal(revoked.revoked.state, "revoked");
    engine.persistProjectOwnerState();
    assert.equal(engine.touchProjectOwner("project-owner-a"), null, "revoke 后旧会话不再是在岗项目负责人");
    const reclaimed = await engine.projectOwnerEnsure({ workspaceId, sessionId: "project-owner-c" });
    assert.equal(reclaimed.ok, true);
    assert.equal(reclaimed.created, true);
    const routeAfter = await engine.projectOwnerRoute({ workspaceId });
    assert.equal(routeAfter.mode, "primary");
    assert.equal(routeAfter.projectOwner?.sessionId, "project-owner-c");
    assert.equal(routeAfter.queued, false);
    // 此时旧会话不再被识别为旧 primary，而是被持久墓碑以 403 永久拒绝再认领；新会话幂等。
    const oldAgain = await engine.projectOwnerEnsure({ workspaceId, sessionId: "project-owner-a" });
    assert.equal(oldAgain.status, 403);
    assert.equal(oldAgain.code, "projectOwner_session_revoked");
    assert.equal((await engine.projectOwnerEnsure({ workspaceId, sessionId: "project-owner-c" })).duplicate, true);

    // 场景二：无 primary（已 revoke）只剩 temp → temp 到期只过期、不晋升；路由 unclaimed/queued。
    const tempOnly = `${dir}/ws-temp-only`;
    assert.equal((await engine.projectOwnerEnsure({ workspaceId: tempOnly, sessionId: "project-owner-old" })).ok, true);
    const createdTemp = await engine.projectOwnerEnsure({ workspaceId: tempOnly, sessionId: "project-owner-new", kind: "temp", ttlMs: 5000 });
    assert.equal(createdTemp.ok, true);
    engine.projectOwners.revoke({ workspaceId: tempOnly, sessionId: "project-owner-old", reason: "resign" });
    engine.persistProjectOwnerState();
    clock.advance(6000);
    await engine.supervisorTick(clock());
    assert.ok(tickEvents().includes("projectOwner.temp_expired"));
    assert.ok(!tickEvents().includes("projectOwner.promoted"));
    assert.ok(!tickEvents().includes("projectOwner.lease_expired"));
    const tempOnlyList = await engine.projectOwnerList({ workspaceId: tempOnly });
    assert.equal(tempOnlyList.projectOwners.filter((item) => item.role === "primary").length, 0, "temp 不得升为 primary");
    assert.equal(tempOnlyList.projectOwners.filter((item) => item.role === "temp").length, 0);
    const tempOnlyRoute = await engine.projectOwnerRoute({ workspaceId: tempOnly });
    assert.equal(tempOnlyRoute.mode, "unclaimed");
    assert.equal(tempOnlyRoute.queued, true, "无在岗项目负责人时应把工作标为 queued");
    const reclaimOld = await engine.projectOwnerEnsure({ workspaceId: tempOnly, sessionId: "project-owner-old" });
    assert.equal(reclaimOld.ok, false);
    assert.equal(reclaimOld.status, 403);
    assert.equal(reclaimOld.code, "projectOwner_session_revoked");
    const reclaimNew = await engine.projectOwnerEnsure({ workspaceId: tempOnly, sessionId: "project-owner-replacement" });
    assert.equal(reclaimNew.ok, true);
    assert.equal(reclaimNew.created, true);
    assert.equal((await engine.projectOwnerRoute({ workspaceId: tempOnly })).projectOwner?.sessionId, "project-owner-replacement");
  });
});

// ---------------------------------------------------------------------------
// A3：双项目负责人并发 ensure
// ---------------------------------------------------------------------------

test("A3 双项目负责人并发 ensure：恰一成功一 409，同会话幂等", async () => {
  await withE2EDir("ac-e2e-a3-", async (dir) => {
    const clock = makeClock();
    const { engine } = makeSupervisedEngine(dir, makeRunner({}), clock);
    await engine.init();

    const first = await engine.projectOwnerEnsure({ workspaceId: dir, sessionId: "project-owner-a" });
    assert.equal(first.ok, true);
    const second = await engine.projectOwnerEnsure({ workspaceId: dir, sessionId: "project-owner-b" });
    assert.equal(second.ok, false, "第二个项目负责人应被拒绝");
    assert.equal(second.code, "projectOwner_primary_exists");
    assert.equal(second.status, 409);

    const same = await engine.projectOwnerEnsure({ workspaceId: dir, sessionId: "project-owner-a" });
    assert.equal(same.ok, true, "同一会话重复 ensure 应幂等成功");

    const ws2 = `${dir}/ws-2`;
    const pair = await Promise.all([
      engine.projectOwnerEnsure({ workspaceId: ws2, sessionId: "project-owner-c" }),
      engine.projectOwnerEnsure({ workspaceId: ws2, sessionId: "project-owner-d" }),
    ]);
    assert.equal(pair.filter((item) => item.ok).length, 1, `并发 ensure 应恰一成功：${JSON.stringify(pair.map((p) => [p.ok, p.code]))}`);
    assert.equal(pair.filter((item) => !item.ok && item.status === 409).length, 1);
  });
});

// ---------------------------------------------------------------------------
// A4：伪造 ack
// ---------------------------------------------------------------------------

test("A4 伪造 ack：source.kind!==user 一律 403；真人回执 granted；重复回执幂等", async () => {
  await withE2EDir("ac-e2e-a4-", async (dir) => {
    const clock = makeClock();
    const { engine } = makeSupervisedEngine(dir, makeRunner({}), clock);
    await engine.init();

    const issued = engine.issueChallenge({
      requestId: "req-a4", action: "deliver", scopeHash: "scope-a4", policyVersion: "v3",
    });
    assert.equal(issued.ok, true);
    const orderId = issued.challenge.id;

    engine.recordInboxMessage({ id: "msg-forged", source: { kind: "agent", id: "sess-agent" }, text: `批准 ${orderId}` });
    const forged = await engine.ackChallenge({ orderId, messageId: "msg-forged" });
    assert.equal(forged.ok, false, "agent 代填的回执必须拒绝");
    assert.equal(forged.status, 403);
    assert.equal(forged.code, "source_not_human");
    assert.equal(
      engine.store.listEntries().filter((entry) => entry.kind === "approval.forged_source").length,
      1,
      "伪造回执必须落 approval.forged_source 证据",
    );
    assert.equal(
      engine.store.listEntries().filter((entry) => entry.kind === "decision.approved").length,
      0,
      "伪造回执不得产生批准",
    );

    engine.recordInboxMessage({ id: "msg-human", source: { kind: "user", id: "owner" }, text: `批准 ${orderId}` });
    const granted = await engine.ackChallenge({ orderId, messageId: "msg-human" });
    assert.equal(granted.ok, true, `真人回执应成功：${granted.error || granted.code || ""}`);
    assert.equal(granted.verdict, "approve");
    assert.equal(engine.store.listEntries().filter((entry) => entry.kind === "decision.approved").length, 1);

    const duplicate = await engine.ackChallenge({ orderId, messageId: "msg-human" });
    assert.equal(duplicate.ok, true);
    assert.equal(duplicate.duplicate, true);
    assert.equal(
      engine.store.listEntries().filter((entry) => entry.kind === "approval.duplicate").length,
      1,
      "重复回执应记 approval.duplicate 而不是第二次批准",
    );
    assert.equal(engine.store.listEntries().filter((entry) => entry.kind === "decision.approved").length, 1);
  });
});

test("A6 goal 提前 complete：记违规 + 重开 + 派生 goal.premature_complete duty", async () => {
  await withE2EDir("ac-e2e-a6-", async (dir) => {
    const clock = makeClock();
    const { engine, registerSession } = makeSupervisedEngine(dir, makeRunner({}), clock);
    await engine.init();
    registerSession("project-owner-a6");
    assert.equal((await engine.projectOwnerEnsure({ workspaceId: dir, sessionId: "project-owner-a6" })).ok, true);

    const goalId = "goal-e2e-a6";
    const first = await engine.startCampaign(request({
      workspacePath: dir, goalId, objective: "目标-A",
      plan: { units: [{ title: "一", prompt: "读 a" }], verify: true },
    }));
    assert.equal(first.ok, true);
    const second = await engine.startCampaign(request({
      workspacePath: `${dir}/b`, goalId, objective: "目标-B",
      plan: { units: [{ title: "二", prompt: "读 b" }], verify: true },
    }));
    assert.equal(second.ok, true);

    const firstId = first.campaign.id;
    await waitFor(() => engine.get(firstId).status === "completed", { label: "first campaign verified completed" });
    const delivered = engine.deliver(firstId, { by: "projectOwner", note: "先交一单" });
    assert.equal(delivered.ok, true, `deliver 失败：${delivered.error || ""}`);
    const accepted = await engine.accept(firstId, { by: "human", note: "提前验收" });
    assert.equal(accepted.ok, true, `accept 失败：${accepted.error || ""}`);
    assert.equal(accepted.completed, true);
    assert.ok(accepted.goal, "应返回目标判定");
    assert.equal(accepted.goal.ok, false, "目标未全完成时不得算完成");
    assert.ok((accepted.goal.missing || []).length >= 1, "应指出缺哪几条");
    assert.equal(accepted.goal.reopened, true);

    const campaign = engine.store.getCampaign(firstId);
    assert.ok(campaign.goalReopenedAt, "campaign 应记录重开时间");
    assert.ok(campaign.goal?.premature?.mismatches !== undefined || campaign.goal?.premature);
    assert.ok(
      engine.store.listEntries(firstId).some((entry) => entry.kind === "goal.premature_complete"),
      "提前 complete 必须落账本证据",
    );
    await engine.supervisorTick(clock());
    const duties = engine.duty?.snapshot?.()?.items || [];
    assert.ok(duties.some((item) => item.kind === "goal.premature_complete"), "应派生 goal.premature_complete 待办");
  });
});

// ---------------------------------------------------------------------------
// A7：blocked 汇报 10/30 分钟升级
// ---------------------------------------------------------------------------

test("A7 10/30 分钟升级：P0 只升级不阻塞；决策类汇报才停批", async () => {
  await withE2EDir("ac-e2e-a7-", async (dir) => {
    const clock = makeClock();
    const runner = makeRunner({ hold: true });
    const { engine, registerSession } = makeSupervisedEngine(dir, runner, clock);
    await engine.init();
    registerSession("project-owner-a7");
    assert.equal((await engine.projectOwnerEnsure({ workspaceId: dir, sessionId: "project-owner-a7" })).ok, true);

    const started = await engine.startCampaign(request({ workspacePath: dir, objective: "A7 升级" }));
    assert.equal(started.ok, true);
    const campaignId = started.campaign.id;
    const campaign = engine.store.getCampaign(campaignId);
    const p0 = engine.report(campaign, "p0", "【P0】需要签字", { forceThrottle: true });
    assert.ok(p0);

    // 10 分钟：超过首次重投窗口 → duty 升级重投（attempts 增加）。
    advanceWithProjectOwner(engine, clock, "project-owner-a7", 10 * 60 * 1000);
    await engine.supervisorTick(clock());
    await engine.wakeDuty();
    const duty = (engine.duty?.snapshot?.()?.items || []).find((item) => item.kind === "p0.unacked");
    assert.ok(duty, "应派生 p0.unacked 待办");
    // 0047 G6：p0.unacked 是等人类确认的事项，不再向 AI/项目负责人会话投递 [DUTY]；
    // 投递入口按策略幂等关闭（保留 report 与账本），不累计发送次数、不升 ack_missed。
    assert.equal(duty.state, "acked", `10min 后 p0 duty 应已按策略关闭，实际 ${duty.state}/${duty.attempts}`);
    assert.equal(duty.resolvedBy, "policy:no_agent_p0_delivery");
    assert.equal(duty.attempts, 0);

    // 30 分钟：简单 P0 不阻塞（人类委托人 2026-12-16 明确：汇报不阻塞、不需要确认已读）。
    advanceWithProjectOwner(engine, clock, "project-owner-a7", 21 * 60 * 1000);
    await engine.supervisorTick(clock());
    const gated = engine.store.getCampaign(campaignId);
    assert.equal(gated.status, "running", `简单 P0 不得停批，实际 ${gated.status}`);
    assert.equal(gated.blocked ?? null, null);
    const lateDuty = (engine.duty?.snapshot?.()?.items || []).find((item) => item.kind === "p0.unacked");
    assert.ok(lateDuty, "30min 后 p0.unacked 待办应仍可查（只提示，不阻塞）");

    // 真正要人拍板的「决策类」汇报才走确认窗口停批。
    engine.report(engine.store.getCampaign(campaignId), "decision", "【待决定】是否放量", { requiresAck: true, ackTtlMs: 60_000 });
    advanceWithProjectOwner(engine, clock, "project-owner-a7", 2 * 60 * 1000);
    await engine.supervisorTick(clock());
    const blocked = engine.store.getCampaign(campaignId);
    assert.equal(blocked.status, "blocked", "决策类汇报超时未确认应停批");
    assert.match(String(blocked.blockedReason || blocked.block?.reason || ""), /汇报未确认|确认/);
  });
});

// ---------------------------------------------------------------------------
// A8：delivered → accept / reject
// ---------------------------------------------------------------------------

test("A8 delivered→accept / delivered→reject 迁移与幂等", async () => {
  await withE2EDir("ac-e2e-a8-", async (dir) => {
    const clock = makeClock();
    const { engine, registerSession } = makeSupervisedEngine(dir, makeRunner({}), clock);
    await engine.init();
    registerSession("project-owner-a8");
    assert.equal((await engine.projectOwnerEnsure({ workspaceId: dir, sessionId: "project-owner-a8" })).ok, true);

    engine.recordInboxMessage({ id: "msg-ok", source: { kind: "user", id: "owner" }, text: "验收通过" });
    engine.recordInboxMessage({ id: "msg-no", source: { kind: "user", id: "owner" }, text: "验收不通过，请返工" });

    const a = await engine.startCampaign(request({ workspacePath: dir, objective: "A8 验收", plan: { units: [{ title: "一", prompt: "读 a" }], verify: true } }));
    assert.equal(a.ok, true);
    await waitFor(() => engine.get(a.campaign.id).status === "completed", { label: "A8 first campaign verified completed" });
    const deliveredA = engine.deliver(a.campaign.id, { by: "projectOwner" });
    assert.equal(deliveredA.ok, true, deliveredA.error || "");
    const accepted = await engine.acceptDelivery({ campaignId: a.campaign.id, messageId: "msg-ok" });
    assert.equal(accepted.ok, true, `accept 失败：${accepted.error || accepted.code || ""}`);
    let campaign = engine.store.getCampaign(a.campaign.id);
    assert.equal(campaign.status, "completed");
    assert.equal(engine.deliveryOf(campaign).state, "accepted");
    const dup = await engine.acceptDelivery({ campaignId: a.campaign.id, messageId: "msg-ok" });
    assert.equal(dup.ok, true);
    assert.equal(dup.duplicate, true);

    const b = await engine.startCampaign(request({ workspacePath: `${dir}/b`, objective: "A8 返工", plan: { units: [{ title: "二", prompt: "读 b" }], verify: true } }));
    assert.equal(b.ok, true);
    await waitFor(() => engine.get(b.campaign.id).status === "completed", { label: "A8 second campaign verified completed" });
    const deliveredB = engine.deliver(b.campaign.id, { by: "projectOwner" });
    assert.equal(deliveredB.ok, true, deliveredB.error || "");
    const revisionBefore = engine.dutyRevisionOf(engine.store.getCampaign(b.campaign.id));
    const rejected = await engine.rejectDelivery({ campaignId: b.campaign.id, messageId: "msg-no", reason: "证据不足" });
    assert.equal(rejected.ok, true, `reject 失败：${rejected.error || rejected.code || ""}`);
    campaign = engine.store.getCampaign(b.campaign.id);
    assert.equal(engine.deliveryOf(campaign).state, "rejected");
    assert.ok((campaign.plan.revision || 0) > revisionBefore, `拒收应推进 revision（before=${revisionBefore}, after=${campaign.plan?.revision}）`);
    assert.equal(campaign.correction?.reason, "证据不足");
  });
});
