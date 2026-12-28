import test from "node:test";
import assert from "node:assert/strict";

import { NodeRunner } from "../lib/runner.js";
import { createHost, makeCampaign, makeNode } from "./helpers/host.mjs";

const PROJECT_PATH = "/tmp/agent-cluster-test-ws";

/**
 * 0045 §6 的 wire 夹具：真实 NodeRunner + 共享假宿主。
 * 标题服务/会话服务可缺失或故障；`state.*` 只模拟标题链路失败，不参与执行准入。
 */
function createWireHost(options = {}) {
  const { seedTitle = null, seedEventSeq = 7, ...hostOptions } = options;
  const host = createHost(hostOptions);
  host.services.delete("sandbox");

  const presets = host.services.get("permissionPresets");
  delete presets.setPreset;
  presets.set = async (session, preset) => {
    assert.equal(session, host.sessions.get(session?.id)?.session, "permissionPresets.set 需要同一 live Session 对象");
    host.calls.set.push({ session, preset });
    host.calls.setPreset.push({ session, preset });
    session.preset = preset;
    return { accepted: true };
  };
  presets.current = async (session) => {
    assert.equal(session, host.sessions.get(session?.id)?.session, "permissionPresets.current 需要同一 live Session 对象");
    host.calls.current.push(session);
    return session.preset ?? null;
  };

  const controller = host.services.get("sessionController");
  controller.rename = async () => {
    state.controllerRenameCalls += 1;
    throw new Error("runner must not call sessionController.rename");
  };
  const originalResolveAgent = controller.resolveAgent.bind(controller);
  controller.resolveAgent = async (sessionId) => {
    const resolved = await originalResolveAgent(sessionId);
    const meta = host.sessions.get(sessionId);
    if (!meta) return resolved;
    if (!meta.session) meta.session = { id: sessionId, preset: null };
    return { ...resolved, agent: { ...(resolved?.agent || {}), session: meta.session } };
  };

  const state = {
    controllerRenameCalls: 0,
    nonLive: false,
    readThrows: false,
    renameError: null,
    invalidReceipt: false,
    tamperReadback: false,
    readbackThrows: false,
    afterRename: false,
  };

  const originalSessions = host.services.get("sessions");
  const sessionsService = {
    get(id) {
      return state.nonLive ? null : (host.sessions.get(id) || null);
    },
    list: originalSessions.list,
  };
  host.services.set("sessions", sessionsService);

  const originalTitle = host.services.get("sessionTitle");
  const renameCalls = [];
  const titleService = {
    get(session) {
      assert.ok(session && typeof session === "object", "sessionTitle.get 需要 Session 对象");
      if (state.readThrows) throw new Error("host title read failed");
      if (state.readbackThrows && state.afterRename) throw new Error("host readback failed");
      return originalTitle.get(session);
    },
    rename(session, title) {
      renameCalls.push({ session, title });
      assert.equal(session, host.sessions.get(session?.id), "rename 必须收到 sessions.get 返回的同一 live Session 对象");
      if (state.renameError) throw new Error(state.renameError);
      const snapshot = originalTitle.rename(session, title);
      state.afterRename = true;
      if (state.tamperReadback) {
        const stored = host.titleRecords.get(session.id);
        host.titleRecords.set(session.id, { ...stored, eventSeq: (stored?.eventSeq || 0) + 100 });
      }
      if (state.invalidReceipt) return { ...snapshot, title: "" };
      return snapshot;
    },
  };
  host.services.set("sessionTitle", titleService);

  const wire = { host, state, titleService, sessionsService, renameCalls };

  const originalCreate = controller.create.bind(controller);
  controller.create = async (request) => {
    const created = await originalCreate(request);
    if (seedTitle) {
      host.titleRecords.set(created.sessionId, {
        title: seedTitle,
        eventSeq: seedEventSeq,
        updatedAt: "2026-12-21T00:00:00.000Z",
        source: { kind: "user" },
      });
    }
    return created;
  };
  return wire;
}

function setupWire(t, options = {}) {
  const wire = createWireHost(options);
  const runner = new NodeRunner(wire.host.ctx, {
    config: { nodeTimeoutMs: 60_000, ...(options.runnerConfig || {}) },
  });
  runner.start();
  t.after(async () => {
    await runner.dispose();
  });
  return { ...wire, runner };
}

function projectCampaign(overrides = {}) {
  return makeCampaign({
    workspace: { path: PROJECT_PATH, title: "项目甲" },
    ...overrides,
  });
}

/** 标题失败只是显示降级：执行仍 completed，prompt 已真实发出。 */
function assertTitleDegraded(outcome, reason) {
  assert.equal(outcome.status, "completed");
  assert.equal(outcome.failureCode ?? null, null);
  assert.ok(outcome.nativeSessionTitle, "标题回执应作为显示降级证据随 outcome 返回");
  assert.equal(outcome.nativeSessionTitle.status, "degraded");
  assert.equal(outcome.nativeSessionTitle.ok, false);
  if (reason instanceof RegExp) assert.match(outcome.nativeSessionTitle.reason, reason);
  else assert.equal(outcome.nativeSessionTitle.reason, reason);
  return outcome.nativeSessionTitle;
}

test("正常 worker：语义标题写入并回读，prompt 继续", async (t) => {
  const { host, runner, renameCalls, state } = setupWire(t);
  const outcome = await runner.execute({
    campaign: projectCampaign(),
    node: makeNode({ id: "node-worker", title: "梳理交付流程" }),
  });

  assert.equal(outcome.status, "completed");
  assert.equal(host.calls.create.length, 1);
  assert.equal(host.calls.prompt.length, 1);
  assert.equal(renameCalls.length, 1);
  assert.equal(renameCalls[0].title, "项目:项目甲｜角色:worker｜工作:梳理交付流程");
  assert.equal(renameCalls[0].session, host.sessions.get(outcome.sessionId));
  assert.equal(state.controllerRenameCalls, 0);
  assert.equal(outcome.nativeSessionTitle.status, "applied");
  assert.equal(outcome.nativeSessionTitle.ok, true);
  assert.equal(outcome.nativeSessionTitle.counts.applied, 1);
  assert.equal(outcome.nativeSessionTitle.applied[0].verified, true);
  assert.equal(host.titleRecords.get(outcome.sessionId).title, "项目:项目甲｜角色:worker｜工作:梳理交付流程");
});

test("verifier 独立会话也按角色获语义标题，prompt 继续", async (t) => {
  const { host, runner, renameCalls } = setupWire(t);
  const outcome = await runner.execute({
    campaign: projectCampaign(),
    node: makeNode({ id: "verify", kind: "verify", title: "逐条验收交付" }),
  });
  assert.equal(outcome.status, "completed");
  assert.equal(outcome.nativeSessionTitle.status, "applied");
  assert.equal(renameCalls[0].title, "项目:项目甲｜角色:verifier｜工作:逐条验收交付");
  assert.equal(host.calls.prompt.length, 1);
});

test("用户原标题可读：保留不覆盖，零 rename，prompt 继续", async (t) => {
  const { host, runner, renameCalls } = setupWire(t, { seedTitle: "我的自定义标题", seedEventSeq: 7 });
  const outcome = await runner.execute({
    campaign: projectCampaign(),
    node: makeNode({ id: "node-worker", title: "梳理交付流程" }),
  });
  assert.equal(outcome.status, "completed");
  assert.equal(host.calls.prompt.length, 1);
  assert.equal(renameCalls.length, 0);
  assert.equal(outcome.nativeSessionTitle.status, "preserved");
  assert.equal(outcome.nativeSessionTitle.ok, true);
  assert.equal(outcome.nativeSessionTitle.reason, "human_title_preserved");
  assert.equal(outcome.nativeSessionTitle.title, "我的自定义标题");
  assert.equal(outcome.nativeSessionTitle.counts.preserved, 1);
  assert.equal(outcome.nativeSessionTitle.counts.applied, 0);
  assert.equal(host.titleRecords.get(outcome.sessionId).title, "我的自定义标题");
});

test("title 服务缺失：仅记 degraded，prompt 与后续权限选择照常执行", async (t) => {
  const { host, runner, titleService } = setupWire(t);
  host.services.delete("sessionTitle");
  const outcome = await runner.execute({ campaign: projectCampaign(), node: makeNode({ id: "node-1" }) });
  const title = assertTitleDegraded(outcome, "session_title_service_unavailable");
  assert.equal(title.available, false);
  assert.equal(title.counts.targets, 1);
  assert.equal(host.calls.create.length, 1);
  assert.equal(host.calls.prompt.length, 1);
  assert.equal(host.calls.prompt[0].sessionId, outcome.sessionId);
  assert.ok(host.calls.set.length >= 1, "标题失败后仍应设置权限 preset");
  assert.equal(host.calls.archiveSession.length, 0);
  assert.equal(host.calls.cancel.length, 0);
  assert.equal(host.sessions.get(outcome.sessionId).archived, false);

  host.services.set("sessionTitle", titleService);
  const again = await runner.execute({ campaign: projectCampaign(), node: makeNode({ id: "node-2" }) });
  assert.equal(again.status, "completed");
  assert.equal(again.nativeSessionTitle.status, "applied");
  assert.equal(host.calls.prompt.length, 2);
});

test("sessions 服务缺失：标题只记 degraded，prompt 继续", async (t) => {
  const { host, runner } = setupWire(t);
  host.services.delete("sessions");
  const outcome = await runner.execute({ campaign: projectCampaign(), node: makeNode({ id: "node-1" }) });
  const title = assertTitleDegraded(outcome, "sessions_service_unavailable");
  assert.equal(title.available, false);
  assert.equal(host.calls.prompt.length, 1);
  assert.equal(host.calls.prompt[0].sessionId, outcome.sessionId);
});

test("标题侧 session 非 live：仅记 degraded，prompt 继续", async (t) => {
  const { host, runner, state, renameCalls } = setupWire(t);
  state.nonLive = true;
  const outcome = await runner.execute({ campaign: projectCampaign(), node: makeNode({ id: "node-1" }) });
  const title = assertTitleDegraded(outcome, "session_not_live");
  assert.equal(title.counts.skipped, 1);
  assert.equal(renameCalls.length, 0);
  assert.equal(host.calls.prompt.length, 1);
  assert.equal(host.calls.prompt[0].sessionId, outcome.sessionId);
});

test("原有人工标题读取抛错：仅记 degraded，不覆盖也不拦 prompt", async (t) => {
  const { host, runner, state, renameCalls } = setupWire(t, { seedTitle: "我的自定义标题" });
  state.readThrows = true;
  const outcome = await runner.execute({ campaign: projectCampaign(), node: makeNode({ id: "node-1" }) });
  assertTitleDegraded(outcome, "existing_title_unreadable");
  assert.equal(renameCalls.length, 0);
  assert.equal(host.calls.prompt.length, 1);
  assert.equal(host.titleRecords.get(outcome.sessionId).title, "我的自定义标题");
});

test("rename 被宿主拒绝：仅记 degraded，prompt 继续", async (t) => {
  const { host, runner, state, renameCalls } = setupWire(t);
  state.renameError = "host refused rename";
  const outcome = await runner.execute({ campaign: projectCampaign(), node: makeNode({ id: "node-1" }) });
  const title = assertTitleDegraded(outcome, /^rename_rejected:/);
  assert.equal(title.counts.failed, 1);
  assert.equal(title.failed[0].status, "failed");
  assert.equal(renameCalls.length, 1);
  assert.equal(host.calls.prompt.length, 1);
  assert.equal(host.calls.prompt[0].sessionId, outcome.sessionId);
});

test("rename 返回无效回执：仅记 degraded，prompt 继续", async (t) => {
  const { host, runner, state } = setupWire(t);
  state.invalidReceipt = true;
  const outcome = await runner.execute({ campaign: projectCampaign(), node: makeNode({ id: "node-1" }) });
  const title = assertTitleDegraded(outcome, "invalid_rename_receipt");
  assert.equal(title.counts.failed, 1);
  assert.equal(host.calls.prompt.length, 1);
  assert.equal(host.calls.prompt[0].sessionId, outcome.sessionId);
});

test("rename 后回读快照漂移：仅记 degraded，不把未核验标题冒充已验证，prompt 继续", async (t) => {
  const { host, runner, state } = setupWire(t);
  state.tamperReadback = true;
  const outcome = await runner.execute({ campaign: projectCampaign(), node: makeNode({ id: "node-1" }) });
  const title = assertTitleDegraded(outcome, "title_readback_unverified");
  assert.equal(title.counts.applied, 1);
  assert.equal(title.counts.failed, 0);
  assert.equal(title.applied[0].verified, false);
  assert.equal(host.calls.prompt.length, 1);
  assert.equal(host.calls.prompt[0].sessionId, outcome.sessionId);
});

test("rename 后宿主回读抛错：仅记 degraded，prompt 继续", async (t) => {
  const { host, runner, state } = setupWire(t);
  state.readbackThrows = true;
  const outcome = await runner.execute({ campaign: projectCampaign(), node: makeNode({ id: "node-1" }) });
  const title = assertTitleDegraded(outcome, "title_readback_unverified");
  assert.equal(title.applied[0].verified, false);
  assert.equal(host.calls.prompt.length, 1);
  assert.equal(host.calls.prompt[0].sessionId, outcome.sessionId);
});
