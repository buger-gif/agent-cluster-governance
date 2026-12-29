/**
 * w80-project-owner-standdown.test.js — W80 项目负责人持久停机（standdown）聚焦回归。
 * 覆盖：user-rpc 精确停/恢复识别与误触；registry 持久/幂等/projection；
 * occupancy/wakeDuty/report 闸门；自动 pause；旧 report suppressed；真实 schedule catalog 只读观察
 * （不 update/delete、无 edit/暂停 API）；pre-step reject/allow（同步生效、恢复放行）；
 * 全工具 deny-by-default；终态不被假 pauseErrors；恢复不自动回放。
 */
import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { ClusterEngine } from "../lib/engine.js";
import { ProjectOwnerRegistry } from "../lib/project-owner-registry.js";
import { LedgerStore } from "../lib/ledger.js";
import { createPublicTools } from "../lib/public-surface.js";
import { projectOwnerPreStepRejection, runProjectOwnerPreStep } from "../lib/index.js";
import { MODEL_CATALOG, baseRequest, makeRunner, withTempDir } from "./fake-runner.mjs";

const 项目负责人 = "sess-w80-projectOwner";
const WS = "ws-w80";

function makeEngine(dir, { ctx = { get: () => null }, runner = makeRunner({ hold: true }) } = {}) {
  return new ClusterEngine(ctx, {
    store: new LedgerStore(dir),
    runner,
    config: { modelCatalog: MODEL_CATALOG },
    logger: () => {},
  });
}

function stopMessage(text, { id = "msg-stop", rpcId = "rpc-stop" } = {}) {
  return { id, role: "user", content: [{ type: "text", text }], source: { kind: "user", rpcId } };
}

function agentStub(sink, sessionId) {
  return {
    status: "idle",
    steer: async (payload) => { sink.push({ sessionId, payload }); },
    followup: async (payload) => { sink.push({ sessionId, payload }); },
  };
}

test("W80-A/B：原生 user-rpc 精确停/恢复、误触、幂等、名册投影、ledger 与重载", async () => {
  const { dir, cleanup } = withTempDir("ac-w80-stop-");
  try {
    const engine = makeEngine(dir, { ctx: { get: () => null } });
    await engine.init();
    assert.equal(engine.claimProjectOwner({ workspaceId: WS, sessionId: 项目负责人, agentName: "W80 项目负责人" }).ok, true);

    // 非原生/非准确短令：全部不得停机。
    const negatives = [
      { message: { id: "m-plugin", source: { kind: "plugin-duty" }, content: [{ type: "text", text: "停" }] } },
      { message: { id: "m-norpc", source: { kind: "user" }, content: [{ type: "text", text: "停" }] } },
      { message: stopMessage("停止条件是什么", { id: "m-long" }) },
      { message: stopMessage("STOP the world", { id: "m-long2" }) },
    ];
    for (const item of negatives) {
      const result = await engine.handleProjectOwnerInbound({ sessionId: 项目负责人, message: item.message });
      assert.equal(result.handled, false, `不应误触: ${JSON.stringify(item.message.source)}`);
      assert.equal(engine.isProjectOwnerStoodDown(项目负责人), false);
    }
    const otherSession = await engine.handleProjectOwnerInbound({ sessionId: "sess-other", message: stopMessage("停", { id: "m-other" }) });
    assert.equal(otherSession.handled, false);
    assert.equal(engine.isProjectOwnerStoodDown("sess-other"), false);

    // W80 pre-step：未停机 next() 被调用（enter 放行）。
    let nextCallsBeforeStop = 0;
    const allowedBefore = await runProjectOwnerPreStep(engine, { agent: { session: { id: 项目负责人 } }, messages: [] }, async () => {
      nextCallsBeforeStop += 1;
      return { kind: "enter", messages: [] };
    });
    assert.deepEqual(allowedBefore, { kind: "enter", messages: [] });
    assert.equal(nextCallsBeforeStop, 1);
    assert.equal(projectOwnerPreStepRejection(engine, { session: { id: 项目负责人 } }), null);

    // 关键：handleProjectOwnerInbound 在第一个 await 前已持久化并生效；同 tick 的 pre-step 立即 reject。
    const stopPending = engine.handleProjectOwnerInbound({ sessionId: 项目负责人, message: stopMessage("　停！ ") });
    assert.equal(engine.shouldBlockAgentStep({ session: { id: 项目负责人 } }), true, "stop 必须同步生效");
    for (const source of [{ kind: "user", rpcId: "rpc-turn" }, { kind: "plugin-schedule", taskId: "sch-x" }]) {
      let nextCalls = 0;
      const rejected = await runProjectOwnerPreStep(engine, { agent: { session: { id: 项目负责人 } }, messages: [{ source }] }, async () => {
        nextCalls += 1;
        return { kind: "enter", messages: [] };
      });
      assert.deepEqual(rejected, { kind: "reject" }, `停机时 ${source.kind} 来源也必须 reject`);
      assert.equal(nextCalls, 0, "reject 不能调用 next()");
    }
    assert.equal(engine.shouldBlockAgentStep({ session: { id: "sess-other" } }), false, "非项目负责人不挡");
    // listener 已真实注册（根 ctx），并使用同一 waterfall 助手。
    const indexSource = readFileSync(new URL("../lib/index.js", import.meta.url), "utf8");
    assert.match(indexSource, /ctx\.on\("agent\/pre-step"/);
    assert.match(indexSource, /runProjectOwnerPreStep\(runtime\.engine, payload, next, projectOwnerGoalPolicy\)/);

    const stopped = await stopPending;
    assert.equal(stopped.handled, true);
    assert.equal(stopped.ok, true);
    assert.equal(stopped.changed, true);
    assert.equal(stopped.pausedCampaignIds.length, 0);
    assert.ok(stopped.scheduleErrors.some((e) => e.error === "schedule_service_unavailable"), "schedule 服务缺失必须显式残留");
    const sd = engine.projectOwners.livePrimary(WS).standdown;
    assert.ok(sd && sd.by.messageId === "msg-stop" && sd.by.rpcId === "rpc-stop");
    assert.equal(sd.by.textDigest.length, 64);
    assert.equal(engine.projectOwners.livePrimary(WS).state, "active", "state 必须仍 active");

    // cluster_projectOwner_list / projectOwnersView 可见 standdown 状态与证据。
    const listed = await engine.projectOwnerList({ workspaceId: WS });
    assert.equal(listed.projectOwners[0].stoodDown, true);
    assert.equal(listed.projectOwners[0].standdown.by.messageId, "msg-stop");
    assert.equal(engine.projectOwnersView().workspaces[0].primary.stoodDown, true);

    // 重复停：幂等，不覆盖原始证据、不重复记账。
    const ledgerBefore = engine.ledger().filter((e) => e.kind === "project_owner.standdown").length;
    const again = await engine.handleProjectOwnerInbound({ sessionId: 项目负责人, message: stopMessage("停", { id: "msg-stop-2", rpcId: "rpc-2" }) });
    assert.equal(again.changed, false);
    assert.equal(engine.projectOwners.livePrimary(WS).standdown.by.messageId, "msg-stop");
    assert.equal(engine.ledger().filter((e) => e.kind === "project_owner.standdown").length, ledgerBefore);

    // 持久化：从 project-owners.json 重载仍是停机态与 standdown 证据。
    const raw = JSON.parse(readFileSync(join(dir, "project-owners.json"), "utf8"));
    const restored = ProjectOwnerRegistry.fromJSON(raw);
    assert.equal(restored.isStoodDown(项目负责人), true);
    assert.equal(restored.livePrimary(WS).state, "active");
    assert.equal(restored.livePrimary(WS).standdown.by.messageId, "msg-stop");

    // 原生恢复短令：清 standdown，记账 project_owner.resume；不自动恢复其他东西（本测试无 campaign/schedule）。
    // 停机中恢复短令被 inbox handler 同步清除；随后同轮 pre-step 自然放行（next() 被调用）。
    const resumePending = engine.handleProjectOwnerInbound({ sessionId: 项目负责人, message: stopMessage("继续吧", { id: "msg-resume", rpcId: "rpc-resume" }) });
    // 在 await 前同步清除（resume 分支无 await）。
    assert.equal(engine.isProjectOwnerStoodDown(项目负责人), false, "恢复必须同步生效");
    const resumed = await resumePending;
    assert.equal(resumed.ok, true);
    assert.equal(resumed.changed, true);
    assert.equal(engine.isProjectOwnerStoodDown(项目负责人), false);
    let nextCallsAfterResume = 0;
    const allowedAfter = await runProjectOwnerPreStep(engine, { agent: { session: { id: 项目负责人 } }, messages: [{ source: { kind: "user" } }] }, async () => {
      nextCallsAfterResume += 1;
      return { kind: "enter", messages: [] };
    });
    assert.deepEqual(allowedAfter, { kind: "enter", messages: [] });
    assert.equal(nextCallsAfterResume, 1, "恢复后必须重新放行 next()");
    assert.equal(engine.ledger().filter((e) => e.kind === "project_owner.resume").length, 1);
    // 非停机时「继续」普通词不记 resume 事件；不让普通长句恢复。
    const noop = await engine.handleProjectOwnerInbound({ sessionId: 项目负责人, message: stopMessage("继续", { id: "msg-resume-2", rpcId: "rpc-r2" }) });
    assert.equal(noop.handled, true);
    assert.equal(noop.changed, false);
    assert.equal(engine.ledger().filter((e) => e.kind === "project_owner.resume").length, 1);
  } finally { cleanup(); }
});

test("W80-C/D：停机后自动 pause（不 cancel）、occupancy/wakeDuty 不触发、报告 suppressed、恢复不回放", async () => {
  const { dir, cleanup } = withTempDir("ac-w80-gates-");
  try {
    const sink = [];
    const agent = agentStub(sink, 项目负责人);
    const ctx = {
      get: (name) => {
        if (name === "agents") return { get: (id) => (id === 项目负责人 ? agent : null) };
        if (name === "sessionController") return { list: async () => [] };
        return null;
      },
    };
    const engine = makeEngine(dir, { ctx });
    await engine.init();
    assert.equal(engine.claimProjectOwner({ workspaceId: WS, sessionId: 项目负责人, agentName: "W80 项目负责人" }).ok, true);
    const started = await engine.startCampaign(baseRequest({
      owner: { sessionId: 项目负责人, name: "W80 项目负责人" },
      singleInterface: { sessionId: 项目负责人 },
      supervisor: { sessionId: 项目负责人, name: "W80 项目负责人" },
      capacity: { execute: 1, integrate: 2, verify: 2, tool: 4 },
    }));
    assert.equal(started.ok, true, JSON.stringify(started.errors || []));
    const campaignId = started.campaign.id;
    // P2：冻结/终态 campaign（COMMIT_FROZEN_STATUSES）不进入 pause 范围，不能每 tick 假报 pause_failed。
    const frozenStatuses = ["completed", "cancelled", "delivered", "accepted", "rejected"];
    for (const status of frozenStatuses) {
      const frozen = structuredClone(started.campaign);
      frozen.id = `c-w80-frozen-${status}`;
      frozen.status = status;
      if (status === "cancelled") frozen.cancelledAt = new Date().toISOString();
      engine.store.saveCampaign(frozen);
    }
    // 已入队旧报告（正文保留、attempts=0），停机必须永久 suppressed。
    engine.reportDelivery.enqueue({ id: "rep-w80-old", kind: "digest", text: "OLD-BODY", campaignId });
    const stopped = await engine.handleProjectOwnerInbound({ sessionId: 项目负责人, message: stopMessage("停", { id: "m-stop-campaign" }) });
    assert.equal(stopped.ok, true);
    assert.ok(stopped.pausedCampaignIds.includes(campaignId), "应 auto-pause 该项目负责人名下非终态 campaign");
    assert.equal(stopped.alreadyPausedIds.length, 0);
    assert.deepEqual(stopped.pauseErrors, [], "冻结/终态 campaign 不应造成 pauseErrors");
    for (const status of frozenStatuses) {
      assert.equal(engine.store.getCampaign(`c-w80-frozen-${status}`).status, status, `${status} 应保持原终态`);
    }
    const pausedCampaign = engine.store.getCampaign(campaignId);
    assert.equal(pausedCampaign.status, "paused");
    assert.notEqual(pausedCampaign.status, "cancelled");
    assert.ok(pausedCampaign.checkpoint?.status === "paused" || pausedCampaign.checkpoint || pausedCampaign.pausedAt, "保留 pause checkpoint 证据");

    // 等停机前已在飞的 attempt 收尾，再清零 sink 观察停机后的新自动发送。
    await new Promise((resolve) => setTimeout(resolve, 30));
    sink.length = 0;
    // 自动触发入口全部不命中停机项目负责人。
    assert.deepEqual(engine.occupancyTargets(engine.nowMs()), []);
    assert.equal(engine.resolveProjectOwnerSession({ workspaceId: WS }).sessionId, null);
    assert.equal(engine.resolveProjectOwnerSession({ projectOwnerSessionId: 项目负责人 }).sessionId, null);
    const dutyResult = engine.duty.enqueue({ workspaceId: WS, kind: "planned.unscheduled", campaignId: null, revision: 1, subjectKey: "w80-subject", occurrenceKey: "w80-occ", payload: { campaignId: null } });
    const duty = dutyResult.item;
    assert.ok(duty?.id);
    const wake = await engine.wakeDuty({ now: engine.nowMs() });
    assert.equal(wake.woken, 0);
    assert.equal(engine.duty.list().find((d) => d.id === duty.id)?.state, "open", "duty 不得被标 sent/推进");
    assert.equal((await engine.steerSession(项目负责人, { text: "x", source: { kind: "plugin-duty" } })).suppressed, true);
    assert.equal(sink.filter((x) => x.payload?.source?.kind?.startsWith("plugin-")).length, 0, "停机后插件不得 steer 成功");

    // 旧报告 + 新报告：suppressed，attempts 不增；正文保留。
    const oldQueued = engine.reportDelivery.get("rep-w80-old");
    assert.equal(oldQueued.deliveryState, "suppressed");
    assert.equal(oldQueued.attempts, 0);
    assert.equal(oldQueued.text, "OLD-BODY");
    const fresh = engine.report(pausedCampaign, "digest", "NEW-BODY", { forceThrottle: true });
    assert.equal(fresh.deliveryState, "suppressed");
    assert.equal(fresh.deliveryError, "projectOwner_stood_down");
    assert.ok(engine.store.getCampaign(campaignId).reports.some((r) => r.id === fresh.reportId && r.text === "NEW-BODY"));
    assert.equal(engine.reportDelivery.get(fresh.reportId), null, "停机中新报告不得入投递队列");
    const retried = await engine.retryPendingReports();
    assert.ok(!retried.some((r) => r.id === "rep-w80-old"));
    assert.equal((await engine.attemptReport("rep-w80-old")).state, "suppressed");
    assert.equal(engine.reportDelivery.get("rep-w80-old").attempts, 0);

    // 原生恢复：只清 standdown，campaign 仍 paused、旧报告仍 suppressed、不自动回放。
    const resumed = await engine.handleProjectOwnerInbound({ sessionId: 项目负责人, message: stopMessage("继续工作", { id: "m-resume-campaign" }) });
    assert.equal(resumed.changed, true);
    assert.equal(engine.store.getCampaign(campaignId).status, "paused", "恢复不得自动 resume campaign");
    assert.equal(engine.reportDelivery.get("rep-w80-old").deliveryState, "suppressed");
    assert.ok(engine.occupancyTargets(engine.nowMs()).includes(项目负责人), "恢复后重新进入 occupancy 目标");
    await engine.retryPendingReports();
    assert.equal(engine.reportDelivery.get("rep-w80-old").attempts, 0);
  } finally { cleanup(); }
});

test("W80-E：真实 schedule catalog 只读观察（无 edit/暂停 API）、不 update/delete、tick sweep 观察、恢复后宿主任务仍 active", async () => {
  const { dir, cleanup } = withTempDir("ac-w80-schedule-");
  try {
    const tasks = [
      { id: "sch-hit-active", status: "active", target: { kind: "session", sessionId: 项目负责人 }, updatedAt: "2026-12-19T00:00:00.000Z", scheduledAt: "2026-12-20T00:00:00.000Z" },
      { id: "sch-hit-inactive", status: "inactive", target: { kind: "session", sessionId: 项目负责人 }, updatedAt: "2026-12-19T00:00:01.000Z", scheduledAt: "2026-12-20T00:00:01.000Z" },
      // DSH 0.4 catalog 只按 entry.target（kind:session + sessionId）绑定；involvedSessionIds 不是宿主字段。
      { id: "sch-other-involved", status: "active", target: { kind: "session", sessionId: "sess-other" }, involvedSessionIds: [项目负责人], scheduledAt: "2026-12-20T00:00:02.000Z" },
      { id: "sch-other", status: "active", target: { kind: "session", sessionId: "sess-other" }, scheduledAt: "2026-12-20T00:00:03.000Z" },
    ];
    const calls = { catalog: 0, list: 0, update: 0, delete: 0, stopSessionTasks: 0 };
    // 只提供真实 DSH schedule 服务方法（catalog 返回数组、list 按 sessionId 返回 active 数组）；
    // 不存在旧实现假定的 edit/分页 patch.active。若插件调用任何写方法，测试会记录/失败。
    const schedule = {
      async catalog() { calls.catalog += 1; return tasks.map((task) => ({ ...task })); },
      async list(request) {
        calls.list += 1;
        return tasks.filter((task) => task.target?.sessionId === request?.sessionId && task.status === "active").map((task) => ({ ...task }));
      },
      async update() { calls.update += 1; throw new Error("W80 must never update/unschedule host schedule"); },
      async delete() { calls.delete += 1; throw new Error("W80 must never delete host schedule"); },
      async stopSessionTasks() { calls.stopSessionTasks += 1; throw new Error("W80 must never stopSessionTasks"); },
    };
    assert.equal("edit" in schedule, false);
    const engine = makeEngine(dir, { ctx: { get: (name) => (name === "schedule" ? schedule : null) } });
    await engine.init();
    assert.equal(engine.claimProjectOwner({ workspaceId: WS, sessionId: 项目负责人, agentName: "W80 项目负责人" }).ok, true);

    const stopped = await engine.handleProjectOwnerInbound({ sessionId: 项目负责人, message: stopMessage("停止", { id: "m-stop-sch" }) });
    assert.equal(stopped.ok, true);
    assert.equal(stopped.schedulePause, "unsupported_by_host");
    assert.equal(stopped.hostSchedulesRemainActive, true);
    assert.deepEqual(stopped.activeHostScheduleIds, ["sch-hit-active"]);
    assert.deepEqual(stopped.scheduleErrors, []);
    assert.ok(calls.catalog >= 1, "必须只读调用真实 catalog()");
    assert.equal(calls.update, 0, "不得调用 update");
    assert.equal(calls.delete, 0, "不得调用 delete");
    assert.equal(calls.stopSessionTasks, 0, "不得调用 stopSessionTasks");
    assert.deepEqual(tasks.map((t) => `${t.id}:${t.status}`), [
      "sch-hit-active:active", "sch-hit-inactive:inactive", "sch-other-involved:active", "sch-other:active",
    ], "宿主任务行一律保持原状态（不暂停、不删除）");
    // 账本：基本停账本先有（schedulePause/hostSchedulesRemainActive），随后 hostSchedules 观察回填。
    const led = engine.ledger();
    const stopEvent = led.filter((e) => e.kind === "project_owner.standdown").at(-1);
    assert.equal(stopEvent.payload.schedulePause, "unsupported_by_host");
    assert.equal(stopEvent.payload.hostSchedulesRemainActive, true);
    assert.equal(stopEvent.payload.hostScheduleObservation, "pending");
    const obsEvent = led.filter((e) => e.kind === "project_owner.standdown.host_schedules").at(-1);
    assert.deepEqual(obsEvent.payload.activeHostScheduleIds, ["sch-hit-active"]);
    assert.equal(obsEvent.payload.schedulePause, "unsupported_by_host");
    assert.equal(obsEvent.payload.hostSchedulesRemainActive, true);
    // names 不再出现假的 pausedScheduleIds。
    assert.equal(Object.prototype.hasOwnProperty.call(stopped, "pausedScheduleIds"), false);

    // 停机期间新出现的 active 宿主任务：sweep 只读观察并记录，仍不改写。
    tasks.push({ id: "sch-late", status: "active", target: { kind: "session", sessionId: 项目负责人 }, scheduledAt: "2026-12-20T00:00:04.000Z" });
    const sweep = await engine.sweepProjectOwnerStanddownEffects();
    assert.ok(sweep.activeHostScheduleIds.includes("sch-late"));
    assert.equal(sweep.schedulePause, "unsupported_by_host");
    assert.equal(sweep.hostSchedulesRemainActive, true);
    assert.ok(engine.projectOwners.livePrimary(WS).standdown.activeHostScheduleIds.includes("sch-late"));
    assert.equal(calls.update, 0);
    assert.equal(calls.delete, 0);
    assert.equal(calls.stopSessionTasks, 0);
    assert.equal(tasks.find((t) => t.id === "sch-late").status, "active");

    // 恢复只清 standdown；宿主 schedule 行原样保留（恢复后按宿主原计划仍会触发；由 pre-step 放行）。
    await engine.handleProjectOwnerInbound({ sessionId: 项目负责人, message: stopMessage("恢复", { id: "m-resume-sch" }) });
    assert.equal(engine.isProjectOwnerStoodDown(项目负责人), false);
    assert.equal(tasks.find((t) => t.id === "sch-hit-active").status, "active");
    assert.equal(tasks.find((t) => t.id === "sch-late").status, "active");
    assert.equal(calls.update, 0);
    assert.equal(calls.delete, 0);
    assert.equal(calls.stopSessionTasks, 0);
    assert.equal(engine.projectOwners.livePrimary(WS).standdown, undefined, "恢复清 standdown");
  } finally { cleanup(); }
});

test("W80-P1：停机项目负责人公开五工具 deny-by-default、正常项目负责人不受影响", async () => {
  const { dir, cleanup } = withTempDir("ac-w80-tools-");
  try {
    const engine = makeEngine(dir, { ctx: { get: () => null } });
    await engine.init();
    assert.equal(engine.claimProjectOwner({ workspaceId: WS, sessionId: 项目负责人, agentName: "W80 项目负责人" }).ok, true);
    assert.equal(engine.claimProjectOwner({ workspaceId: "ws-w80-other", sessionId: "sess-w80-other", agentName: "Normal 项目负责人" }).ok, true);
    const stopped = await engine.handleProjectOwnerInbound({ sessionId: 项目负责人, message: stopMessage("停", { id: "m-stop-tools" }) });
    assert.equal(stopped.ok, true);
    const tools = createPublicTools({ engine, version: "test" });
    assert.deepEqual(tools.map((tool) => tool.name).sort(), ["cluster_peer_send", "cluster_peers", "cluster_task", "cluster_team", "cluster_user_action"]);
    // 公开五工具都统一经 withClusterStanddownGate 外层包装：
    // 不传任何参数也应先返回 projectOwner_stood_down（证明闸门在参数校验/业务 handler 之前，新增工具自动覆盖）。
    for (const tool of tools) {
      const r = await tool.execute({}, { agent: { session: { id: 项目负责人 } } });
      assert.equal(r?.code, "projectOwner_stood_down", `${tool.name} 必须被全工具闸门拒绝`);
      assert.equal(r?.status, 409);
      assert.match(String(r?.text || ""), /停机/);
    }
    // 纵深：显式接收 actor/agentId 的高风险 engine 方法同源拒绝（不用/绕过工具也需过这里）。
    const stoppedActor = { principalId: `agent:${项目负责人}`, kind: "agent", origin: "tool", trust: "host" };
    assert.equal((await engine.deliverCampaigns({ campaignIds: [], actor: stoppedActor })).code, "projectOwner_stood_down");
    assert.equal(engine.setCapacity({ effectiveK: 1, actor: stoppedActor }).code, "projectOwner_stood_down");
    assert.equal((await engine.ackChallenge({ orderId: "x", messageId: "m", actor: stoppedActor })).code, "projectOwner_stood_down");
    assert.equal(engine.answerQuestion("no-campaign", "q", { answer: "x", actor: stoppedActor }).code, "projectOwner_stood_down");
    assert.equal(engine.approve("no-campaign", { actor: stoppedActor }).code, "projectOwner_stood_down");
    assert.equal((await engine.addConstraints("no-campaign", ["x"], { actor: stoppedActor })).code, "projectOwner_stood_down");
    assert.equal(engine.recordReportSoftAck("no-campaign", "r", { agentId: 项目负责人, quoteSummary: "x" }).code, "projectOwner_stood_down");
    // 正常会话不受影响：同一个工具/同一份 engine，换正常项目负责人 session。
    const task = tools.find((tool) => tool.name === "cluster_task");
    const normal = await task.execute({}, { agent: { session: { id: "sess-w80-other" } } });
    assert.notEqual(normal.code, "projectOwner_stood_down", "正常项目负责人不受影响");
  } finally { cleanup(); }
});
