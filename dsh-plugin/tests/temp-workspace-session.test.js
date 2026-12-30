/**
 * 0045 §6 跨区特殊临时会话：字段校验、权限/工作区边界、幂等、到期停止、结果回传、
 * 以及与 cluster_task / supervisor tick 的接线。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, symlinkSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { createHost } from "./helpers/host.mjs";
import { ProjectOwnerRegistry } from "../lib/project-owner-registry.js";
import {
  TempWorkspaceSessionService,
  TEMP_SESSION_FILE,
  TEMP_SESSION_PENDING_CREATE_TTL_MS,
  validateTempSessionRequest,
} from "../lib/temp-workspace-session.js";
import { createPublicTools } from "../lib/public-surface.js";
import { ClusterEngine } from "../lib/engine.js";

const NOW = Date.parse("2026-12-22T08:00:00.000Z");

function future(hours = 1) {
  return new Date(NOW + hours * 3600_000).toISOString();
}

function basePayload(overrides = {}) {
  return {
    action: "start",
    workspaceId: "ws-target",
    objective: "核对目标区 README 的当前内容并回报要点",
    reason: "必须读目标区当地的实时文件，来源区拿不到这份工作副本",
    writeScope: ["src"],
    expiresAt: future(1),
    sponsor: "owner-src",
    ...overrides,
  };
}

/** 给假宿主补上真实 DSH 0.2.1 的 preset 形状（set(session, preset) / current(session) / resolve）。 */
function enhanceHost(host) {
  const presets = host.services.get("permissionPresets");
  delete presets.setPreset;
  presets.resolve = (name) => ({ sandbox: name, approval: "never" });
  presets.set = async (session, preset) => {
    host.calls.set.push({ session, preset });
    if (host.settings.presetWriteError) throw new Error(host.settings.presetWriteError);
    if (!session || typeof session !== "object") throw new Error("permissionPresets.set 需要 session 对象");
    if (host.settings.setPresetApplies) session.preset = preset;
    return { accepted: true };
  };
  presets.current = async (session) => {
    host.calls.current.push(session);
    if (host.settings.currentError) throw new Error(host.settings.currentError);
    if (!session || typeof session !== "object") throw new Error("permissionPresets.current 需要 session 对象");
    return session.preset ?? null;
  };
  const controller = host.services.get("sessionController");
  const resolveAgent = controller.resolveAgent.bind(controller);
  controller.resolveAgent = async (sessionId) => {
    const resolved = await resolveAgent(sessionId);
    const meta = host.sessions.get(sessionId);
    if (!meta) return resolved;
    if (!meta.session) meta.session = { id: sessionId, preset: null };
    return { ...resolved, agent: { ...(resolved?.agent || {}), session: meta.session } };
  };
  return host;
}

function setup({ host: hostOptions = {} } = {}) {
  const root = mkdtempSync(path.join(tmpdir(), "dsh-temp-session-"));
  const sourceDir = path.join(root, "source");
  const targetDir = path.join(root, "target");
  mkdirSync(sourceDir, { recursive: true });
  mkdirSync(path.join(targetDir, "src"), { recursive: true });
  const stateDir = path.join(root, "state");
  const nowRef = { ms: NOW };
  const host = enhanceHost(createHost({
    workspaceRoot: root,
    workspaces: [
      { id: "ws-src", title: "来源区", path: sourceDir },
      { id: "ws-target", title: "目标区", path: targetDir },
    ],
    ...hostOptions,
  }));
  const registry = new ProjectOwnerRegistry({ now: () => nowRef.ms });
  registry.ensurePrimary({ workspaceId: "ws-src", sessionId: "owner-src", objective: "来源区工作" });
  const sent = [];
  const engine = {
    ctx: host.ctx,
    projectOwners: registry,
    stateDir,
    store: { dir: stateDir },
    isActiveProjectOwnerSession(sessionId) {
      for (const workspaceId of registry.listWorkspaces()) {
        if (registry.livePrimary(workspaceId)?.sessionId === sessionId) return true;
      }
      return false;
    },
    isProjectOwnerStoodDown: () => false,
    async resolveWorkspacePath(workspaceId) {
      const row = await host.services.get("workspaceRegistry").get(workspaceId);
      return row?.path || null;
    },
    resolveSessionWorkspace(sessionId) {
      return host.sessions.get(sessionId)?.header?.cwd || null;
    },
    async steerSession(sessionId, message) {
      sent.push({ sessionId, ...message });
      return { delivered: true };
    },
    touchProjectOwner() {},
  };
  const tools = createPublicTools({ engine, version: "test", stateDir, now: () => nowRef.ms });
  const task = tools.find((definition) => definition.name === "cluster_task");
  const service = engine.tempWorkspaceSessions;
  const cleanup = () => rmSync(root, { recursive: true, force: true });
  return { root, sourceDir, targetDir, stateDir, host, registry, engine, task, service, nowRef, sent, cleanup };
}

function exec(agentId = "owner-src") {
  return { agent: { id: agentId, sessionId: agentId } };
}

test("validateTempSessionRequest: required fields, unknown/team fields, TTL bounds, default read-only", () => {
  const payload = basePayload();
  const ok = validateTempSessionRequest(payload, { now: NOW });
  assert.equal(ok.ok, true);
  assert.deepEqual(ok.value.writeScope, ["src"]);
  assert.equal(ok.value.expiresAtMs, NOW + 3600_000);

  for (const field of ["objective", "reason", "expiresAt", "sponsor", "workspaceId"]) {
    const missing = validateTempSessionRequest({ ...payload, [field]: undefined }, { now: NOW });
    assert.equal(missing.ok, false, field);
    assert.equal(missing.field, field);
  }
  const defaultScope = validateTempSessionRequest({ ...payload, writeScope: undefined }, { now: NOW });
  assert.equal(defaultScope.ok, true);
  assert.deepEqual(defaultScope.value.writeScope, []);

  for (const extra of [{ goal: "x" }, { doneWhen: "x" }, { items: ["x"] }, { teamId: "t" }, { planId: "p" }]) {
    const result = validateTempSessionRequest({ ...payload, ...extra }, { now: NOW });
    assert.equal(result.ok, false);
    assert.equal(result.code, "TEMP_SESSION_INVALID_ARGUMENT");
  }
  assert.equal(validateTempSessionRequest({ ...payload, expiresAt: new Date(NOW - 1).toISOString() }, { now: NOW }).code, "TEMP_SESSION_EXPIRES_IN_PAST");
  assert.equal(validateTempSessionRequest({ ...payload, expiresAt: new Date(NOW + 25 * 3600_000).toISOString() }, { now: NOW }).code, "TEMP_SESSION_TTL_TOO_LONG");
  assert.equal(validateTempSessionRequest({ ...payload, expiresAt: "not-a-date" }, { now: NOW }).code, "TEMP_SESSION_EXPIRES_INVALID");
});

test("cluster_task start+workspaceId: target with live primary is rejected → cluster_peer_send path, zero session created", async (t) => {
  const s = setup();
  t.after(s.cleanup);
  s.registry.ensurePrimary({ workspaceId: "ws-target", sessionId: "owner-target", objective: "目标区现有项目" });
  const before = JSON.stringify(s.registry.snapshot());
  const result = await s.task.execute(basePayload(), exec());
  assert.equal(result.ok, false);
  assert.equal(result.code, "TEMP_SESSION_TARGET_HAS_PROJECT_OWNER");
  assert.equal(result.status, 409);
  assert.equal(result.peerPath.tool, "cluster_peer_send");
  assert.equal(result.peerPath.targetWorkspaceId, "ws-target");
  assert.equal(result.peerPath.targetProjectOwnerSessionId, "owner-target");
  assert.match(result.text, /cluster_peer_send/);
  assert.equal(s.host.calls.create.length, 0);
  assert.equal(s.host.calls.prompt.length, 0);
  assert.equal(existsSync(path.join(s.stateDir, TEMP_SESSION_FILE)), false);
  assert.equal(JSON.stringify(s.registry.snapshot()), before);
});

test("target with active temp project owner also blocks the temp-session path", async (t) => {
  const s = setup();
  t.after(s.cleanup);
  s.registry.createTemp({
    workspaceId: "ws-target", sessionId: "owner-target-temp", ttlMs: 10 * 60_000, scope: "目标区临时项目",
  });
  const result = await s.task.execute(basePayload({ sponsor: "owner-src" }), exec());
  assert.equal(result.code, "TEMP_SESSION_TARGET_HAS_PROJECT_OWNER");
  assert.equal(result.peerPath.targetProjectOwnerSessionId, "owner-target-temp");
  assert.equal(s.host.calls.create.length, 0);
});

test("only the real primary project owner may create; sponsor must equal the caller identity", async (t) => {
  const s = setup();
  t.after(s.cleanup);
  // 非在岗 primary：cluster_task 角色闸先拒（other 角色）
  const denied = await s.task.execute(basePayload({ sponsor: "not-owner" }), exec("not-owner"));
  assert.equal(denied.ok, false);
  assert.equal(denied.code, "TASK_ROLE_FORBIDDEN");
  assert.equal(s.host.calls.create.length, 0);
  // 服务层同样按真实会话核对：非 primary 会话 → PROJECT_OWNER_ONLY
  const serviceDenied = await s.service.create(basePayload({ sponsor: "not-owner" }), exec("not-owner"));
  assert.equal(serviceDenied.code, "TEMP_SESSION_PROJECT_OWNER_ONLY");
  // primary 但 sponsor 写了别的人 → 不能借名
  const mismatch = await s.task.execute(basePayload({ sponsor: "not-owner" }), exec());
  assert.equal(mismatch.code, "TEMP_SESSION_SPONSOR_MISMATCH");
  assert.equal(s.host.calls.create.length, 0);
});

test("field validation, same/unknown workspace, conflicting start fields and non-start workspaceId are rejected with zero side effects", async (t) => {
  const s = setup();
  t.after(s.cleanup);
  const cases = [
    [{ objective: undefined }, "TEMP_SESSION_OBJECTIVE_REQUIRED", 422],
    [{ reason: " " }, "TEMP_SESSION_REASON_REQUIRED", 422],
    [{ expiresAt: undefined }, "TEMP_SESSION_EXPIRES_REQUIRED", 422],
    [{ sponsor: undefined }, "TEMP_SESSION_SPONSOR_REQUIRED", 422],
    [{ goal: "g", doneWhen: "d" }, "TEMP_SESSION_INVALID_ARGUMENT", 422],
    [{ items: ["a"] }, "TEMP_SESSION_INVALID_ARGUMENT", 422],
    [{ workspaceId: "ws-src" }, "TEMP_SESSION_SAME_WORKSPACE", 422],
    [{ workspaceId: "ws-unknown" }, "TEMP_SESSION_WORKSPACE_NOT_FOUND", 404],
    [{ expiresAt: new Date(NOW - 10_000).toISOString() }, "TEMP_SESSION_EXPIRES_IN_PAST", 422],
    [{ expiresAt: new Date(NOW + 25 * 3600_000).toISOString() }, "TEMP_SESSION_TTL_TOO_LONG", 422],
  ];
  for (const [override, code, status] of cases) {
    const result = await s.task.execute(basePayload(override), exec());
    assert.equal(result.ok, false, JSON.stringify(override));
    assert.equal(result.code, code, JSON.stringify(override));
    assert.equal(result.status, status, JSON.stringify(override));
  }
  const nonStart = await s.task.execute({ action: "list", workspaceId: "ws-target" }, exec());
  assert.equal(nonStart.code, "TEMP_SESSION_START_ONLY");
  assert.equal(s.host.calls.create.length, 0);
  assert.equal(s.host.calls.prompt.length, 0);
});

test("default read-only temp session: fields, prompt, node surface, no primary/team/quota mutation, idempotent replay", async (t) => {
  const s = setup();
  t.after(s.cleanup);
  const before = JSON.stringify(s.registry.snapshot());
  const payload = { ...basePayload(), writeScope: undefined };
  const result = await s.task.execute(payload, exec());
  assert.equal(result.ok, true);
  assert.equal(result.code, "TEMP_SESSION_CREATED");
  assert.equal(result.readOnly, true);
  assert.deepEqual(result.writeScope, []);
  assert.equal(result.permissionPreset, "read-only");
  assert.equal(result.sponsorSessionId, "owner-src");
  assert.equal(result.workspaceId, "ws-target");
  assert.equal(s.host.calls.create.length, 1);
  assert.deepEqual(s.host.calls.create[0], { workspaceId: "ws-target" });
  assert.equal(s.host.calls.prompt.length, 1);
  const prompt = s.host.calls.prompt[0];
  assert.equal(prompt.sessionId, result.sessionId);
  const promptText = prompt.content.map((block) => block.text).join("\n");
  assert.match(promptText, /核对目标区 README/);
  assert.match(promptText, /必须读目标区当地的实时文件/);
  assert.match(promptText, /只读/);
  assert.match(promptText, /owner-src/);
  assert.ok(promptText.includes(result.expiresAt));
  // 权限是只读（runner applyNodePermission 写入并复核）
  const setCall = s.host.calls.set.find((call) => call.session?.id === result.sessionId);
  assert.equal(setCall?.preset, "read-only");
  // 工具面裁剪：deny 里有 cluster_task / cluster_peer_send 等管理工具
  const restricted = s.host.calls.toolRestrict.find((call) => call.agentId === result.sessionId);
  assert.ok(restricted);
  assert.ok(restricted.deny.includes("cluster_task"));
  assert.ok(restricted.deny.includes("cluster_peer_send"));
  assert.ok(restricted.deny.includes("subagent"));
  // 会话归属目标工作区；显示在目标区侧边栏（同一 native session）
  assert.equal(s.host.sessions.get(result.sessionId).header.cwd, s.targetDir);
  // 不写 primary 名册、不新建团队/配额、不改来源主项目
  assert.equal(JSON.stringify(s.registry.snapshot()), before);
  assert.equal(s.registry.livePrimary("ws-target"), null);
  assert.equal(s.engine.tempWorkspaceSessions, s.service);
  // 落盘独立状态文件
  assert.equal(existsSync(path.join(s.stateDir, TEMP_SESSION_FILE)), true);
  const record = s.service.get(result.taskId);
  assert.equal(record.status, "active");
  assert.equal(record.sessionId, result.sessionId);
  assert.equal(record.sponsorSessionId, "owner-src");
  assert.equal(record.readOnly, true);
  // 同一请求指纹自动幂等重放；不二次创建/不二次 prompt
  const replay = await s.task.execute(payload, exec());
  assert.equal(replay.ok, true);
  assert.equal(replay.replayed, true);
  assert.equal(replay.sessionId, result.sessionId);
  assert.equal(s.host.calls.create.length, 1);
  assert.equal(s.host.calls.prompt.length, 1);
  // actionKey 不再是公开输入：工具层统一拒绝且不产生副作用。
  const retired = await s.task.execute({ ...payload, actionKey: "temp-readonly-1" }, exec());
  assert.equal(retired.ok, false);
  assert.equal(retired.code, "TASK_INVALID_ARGUMENT");
  assert.equal(retired.status, 422);
  assert.equal(s.host.calls.create.length, 1);
});

test("writeScope: inside-workspace path granted workspace-write; ../, outside absolute and symlink escapes rejected before create", async (t) => {
  const s = setup();
  t.after(s.cleanup);
  const outside = path.join(s.root, "outside");
  mkdirSync(outside, { recursive: true });
  symlinkSync(outside, path.join(s.targetDir, "link-out"));
  for (const writeScope of ["../outside", outside, "link-out/x", "src/../../outside"]) {
    const result = await s.task.execute(basePayload({ writeScope }), exec());
    assert.equal(result.ok, false, writeScope);
    assert.equal(result.code, "TEMP_SESSION_WRITE_SCOPE_DENIED", writeScope);
    assert.equal(result.status, 422, writeScope);
  }
  assert.equal(s.host.calls.create.length, 0);

  const ok = await s.task.execute(basePayload({ writeScope: ["src", path.join(s.targetDir, "src")] }), exec());
  assert.equal(ok.ok, true);
  assert.deepEqual(ok.writeScope, ["src"]);
  assert.equal(ok.readOnly, false);
  assert.equal(ok.permissionPreset, "workspace-write");
  const setCall = s.host.calls.set.find((call) => call.session?.id === ok.sessionId);
  assert.equal(setCall?.preset, "workspace-write");
  const promptText = s.host.calls.prompt[0].content.map((block) => block.text).join("\n");
  assert.match(promptText, /target-workspace:src/);
});

test("result return: completed turn is delivered once to the sponsor from tick, then read-only", async (t) => {
  const s = setup();
  t.after(s.cleanup);
  const result = await s.task.execute(basePayload({ writeScope: ["src"] }), exec());
  assert.equal(result.ok, true);
  // 假宿主在 prompt 时同步发出 assistant/message + turn/end；事件订阅应已捕获终稿。
  assert.equal(s.service.get(result.taskId).status, "active");
  const ticked = await s.service.tick(NOW + 1000);
  assert.equal(ticked.delivered, 1);
  assert.equal(s.sent.length, 1);
  const message = s.sent[0];
  assert.equal(message.sessionId, "owner-src");
  assert.match(message.text, /跨区临时会话结果/);
  assert.match(message.text, /"status":"completed"/);
  assert.equal(message.source.kind, "plugin-temp-session-result");
  assert.equal(message.source.tempSessionId, result.taskId);
  const record = s.service.get(result.taskId);
  assert.equal(record.status, "completed");
  assert.equal(record.result.deliveredVia, "engine.steerSession");
  assert.equal(record.permissionPreset, "read-only");
  // completed 之后再次 tick 不重复回传
  await s.service.tick(NOW + 2000);
  assert.equal(s.sent.length, 1);
});

test("sendToSponsor 回退 prompt 按真实回执：ok:false / accepted:false 不记送达，成功才完成", async (t) => {
  const s = setup();
  t.after(s.cleanup);
  const result = await s.task.execute(basePayload({ writeScope: ["src"] }), exec());
  assert.equal(result.ok, true);
  s.engine.steerSession = async () => ({ delivered: false, reason: "no_agent" });
  const controller = s.host.services.get("sessionController");
  const prompts = [];
  let response = { ok: false, error: "host rejected" };
  controller.prompt = async (request) => { prompts.push(request); return response; };

  assert.equal((await s.service.tick(NOW + 1000)).delivered, 0);
  let record = s.service.get(result.taskId);
  assert.equal(record.status, "active");
  assert.equal(record.result.attempts, 1);
  assert.match(record.lastError, /result_delivery_failed/);

  response = { accepted: false, reason: "host busy" };
  assert.equal((await s.service.tick(NOW + 2000)).delivered, 0);
  record = s.service.get(result.taskId);
  assert.equal(record.status, "active", "accepted:false 不能当成已回传");
  assert.equal(record.result.attempts, 2);

  response = { accepted: true };
  assert.equal((await s.service.tick(NOW + 3000)).delivered, 1);
  record = s.service.get(result.taskId);
  assert.equal(record.status, "completed");
  assert.equal(record.result.deliveredVia, "sessionController.prompt");
  assert.equal(prompts.length, 3);
});

test("sendToSponsor 停机负责人抑制：steer 返回 suppressed 或抛错时都不回退 prompt 假送达", async (t) => {
  const s = setup();
  t.after(s.cleanup);
  const record = { id: "temp-suppressed", workspaceId: "ws-target", sponsorSessionId: "owner-src" };
  s.engine.isProjectOwnerStoodDown = () => true;
  const controller = s.host.services.get("sessionController");
  let promptCalls = 0;
  controller.prompt = async () => { promptCalls += 1; return { accepted: true }; };

  s.engine.steerSession = async () => ({ delivered: false, suppressed: true, reason: "projectOwner_stood_down" });
  let delivered = await s.service.sendToSponsor(record, "结果", { idSuffix: "result", sourceKind: "plugin-temp-session-result" });
  assert.equal(delivered.delivered, false);
  assert.equal(delivered.suppressed, true);
  assert.equal(promptCalls, 0, "suppressed 不能回退 prompt 绕过停机闸门");

  s.engine.steerSession = async () => { throw new Error("steer boom"); };
  delivered = await s.service.sendToSponsor(record, "结果", { idSuffix: "expired", sourceKind: "plugin-temp-session-expired" });
  assert.equal(delivered.delivered, false);
  assert.equal(delivered.suppressed, true);
  assert.equal(promptCalls, 0, "steerSession 抛错/缺失时仍按停机抑制处理");
});

test("expiry: tick at expiresAt cancels session, downgrades to read-only, notifies sponsor once", async (t) => {
  const s = setup({ host: { holdTurn: true } });
  t.after(s.cleanup);
  const result = await s.task.execute(basePayload({ writeScope: ["src"] }), exec());
  assert.equal(result.ok, true);
  assert.equal(s.host.sessions.get(result.sessionId).running, true);
  assert.equal(s.service.get(result.taskId).status, "active");
  const expiresAtMs = Date.parse(result.expiresAt);
  const canceledBefore = s.host.calls.cancel.filter((id) => id === result.sessionId).length;

  const ticked = await s.service.tick(expiresAtMs);
  assert.equal(ticked.expired, 1);
  const record = s.service.get(result.taskId);
  assert.equal(record.status, "expired");
  assert.ok(record.expiredAt);
  assert.equal(s.host.sessions.get(result.sessionId).running, false);
  assert.equal(s.host.calls.cancel.filter((id) => id === result.sessionId).length, canceledBefore + 1);
  const lastSet = s.host.calls.set.filter((call) => call.session?.id === result.sessionId).at(-1);
  assert.equal(lastSet?.preset, "read-only");
  assert.equal(record.permissionPreset, "read-only");
  assert.equal(s.sent.length, 1);
  assert.match(s.sent[0].text, /到期/);
  assert.equal(s.sent[0].source.kind, "plugin-temp-session-expired");
  // 幂等：已经到期后再次 tick 不重复 cancel / 通知
  const cancelAfter = s.host.calls.cancel.filter((id) => id === result.sessionId).length;
  await s.service.tick(expiresAtMs + 1000);
  assert.equal(s.host.calls.cancel.filter((id) => id === result.sessionId).length, cancelAfter);
  assert.equal(s.sent.length, 1);
});

test("state file survives restart: active record reloads and can still expire", async (t) => {
  const s = setup({ host: { holdTurn: true } });
  t.after(s.cleanup);
  const result = await s.task.execute(basePayload(), exec());
  assert.equal(result.ok, true);
  const reloaded = new TempWorkspaceSessionService({
    engine: s.engine, stateDir: s.stateDir, now: () => Date.parse(result.expiresAt),
  });
  assert.equal(reloaded.get(result.taskId)?.status, "active");
  const ticked = await reloaded.tick(Date.parse(result.expiresAt));
  assert.equal(ticked.expired, 1);
  assert.equal(s.host.calls.cancel.includes(result.sessionId), true);
  reloaded.dispose();
});

test("restart fallback: a missed turn is recovered via controller.wait output.records", async (t) => {
  const s = setup({ host: { holdTurn: true } });
  t.after(s.cleanup);
  const result = await s.task.execute(basePayload(), exec());
  assert.equal(result.ok, true);
  // 模拟插件重启：新服务没有本进程事件捕获，会话此刻已不再运行。
  const restarted = new TempWorkspaceSessionService({
    engine: s.engine, stateDir: s.stateDir, now: () => NOW + 2000,
  });
  t.after(() => restarted.dispose());
  s.host.settings.state = { sessionId: result.sessionId, cursor: 9, active: true, running: false, queue: null, pendingInput: [] };
  s.host.settings.waitResult = {
    reason: "turn-end",
    state: { sessionId: result.sessionId, cursor: 9, active: true, running: false },
    output: {
      truncated: false,
      records: [
        { type: "event", event: { type: "assistant/message", seq: 8, data: { message: { content: [{ type: "text", text: "等待后的结果" }] } } } },
        { type: "event", event: { type: "turn/end", seq: 9, data: { reason: { kind: "completed" } } } },
      ],
    },
  };
  const ticked = await restarted.tick(NOW + 2000);
  assert.equal(ticked.delivered, 1);
  assert.equal(restarted.get(result.taskId).status, "completed");
  assert.equal(s.sent.length, 1);
  assert.match(s.sent[0].text, /跨区临时会话结果/);
  assert.match(s.sent[0].text, /等待后的结果/);
});

test("engine supervisorTick calls tempWorkspaceSessions.tick(now), and read-only instances skip it", async () => {
  const calls = [];
  const stub = Object.create(ClusterEngine.prototype);
  Object.assign(stub, {
    readOnly: false,
    tickInFlight: null,
    duty: { nextTickSeq: () => 7, tickSeq: 6 },
    supervisorTicks: { ticks: 0, driven: [], at: null },
    projectOwners: { tick: () => ({ events: [] }) },
    tempWorkspaceSessions: { tick: async (now) => { calls.push(now); } },
    store: { listCampaigns: () => [], append: () => {} },
    logger: () => {},
    retryPendingReports: async () => {},
    sweepProjectOwnerStanddownEffects: async () => {},
    observeProjectOwnerOccupancy: async () => {},
    nudgeStaleProjectOwner: async () => {},
    syncDuty: () => null,
    wakeDuty: async () => null,
    persistDutyState: () => {},
  });
  const now = NOW + 777;
  const first = await ClusterEngine.prototype.supervisorTick.call(stub, now);
  assert.equal(first.ticked, true);
  assert.deepEqual(calls, [now]);
  stub.readOnly = true;
  stub.supervisorTicks = { ticks: 0, driven: [], at: null };
  stub.duty = { nextTickSeq: () => 8, tickSeq: 7 };
  await ClusterEngine.prototype.supervisorTick.call(stub, now + 1);
  assert.deepEqual(calls, [now], "read-only 实例不应驱动临时会话 tick");
});

test("tick failure is reported by the service without breaking caller (invalid state refuses create)", async (t) => {
  const s = setup();
  t.after(s.cleanup);
  s.service.dispose();
  // 损坏状态文件：服务不覆盖、拒绝创建
  const fs = await import("node:fs");
  mkdirSync(s.stateDir, { recursive: true });
  fs.writeFileSync(path.join(s.stateDir, TEMP_SESSION_FILE), "{not-json", "utf8");
  const broken = new TempWorkspaceSessionService({ engine: s.engine, stateDir: s.stateDir, now: () => NOW });
  const result = await broken.create(basePayload(), exec());
  assert.equal(result.ok, false);
  assert.equal(result.code, "TEMP_SESSION_STATE_INVALID");
  assert.equal(fs.readFileSync(path.join(s.stateDir, TEMP_SESSION_FILE), "utf8"), "{not-json");
  broken.dispose();
});

test("pendingCreatePaths: canonical 比较、token 各自清理、TTL 到期失效", () => {
  const now = { ms: NOW };
  const svc = new TempWorkspaceSessionService({ now: () => now.ms });
  const target = path.join(tmpdir(), "dsh-temp-pending-probe");
  assert.equal(svc.isPendingCreatePath(target), false);
  const tokenA = svc.markPendingCreatePath(target);
  const tokenB = svc.markPendingCreatePath(`${target}/`);
  assert.equal(svc.isPendingCreatePath(target), true);
  assert.equal(svc.isPendingCreatePath(`${target}/`), true, "尾斜杠 canonical 后仍命中同一标记");
  svc.clearPendingCreatePath(target, tokenA);
  assert.equal(svc.isPendingCreatePath(target), true, "并发创建另一个 token 仍保持 pending");
  svc.clearPendingCreatePath(target, tokenB);
  assert.equal(svc.isPendingCreatePath(target), false);
  svc.markPendingCreatePath(target);
  now.ms += TEMP_SESSION_PENDING_CREATE_TTL_MS + 1;
  assert.equal(svc.isPendingCreatePath(target), false, "TTL 到期自动失效");
  svc.dispose();
});

test("create 竞态：controller.create 前已登记 pending，成功落盘后清除；创建失败分支也清除", async (t) => {
  const s = setup();
  t.after(s.cleanup);
  const controller = s.host.services.get("sessionController");
  const origCreate = controller.create.bind(controller);
  let pendingDuringCreate = null;
  controller.create = async (request) => {
    pendingDuringCreate = s.service.isPendingCreatePath(s.targetDir);
    return origCreate(request);
  };
  assert.equal(s.service.isPendingCreatePath(s.targetDir), false);
  const result = await s.task.execute(basePayload(), exec());
  assert.equal(result.ok, true, result.error);
  assert.equal(pendingDuringCreate, true, "agent/created 触发瞬间 pending 必须已登记（协调器据此判 external）");
  assert.equal(s.service.isPendingCreatePath(s.targetDir), false, "状态落盘后 pending 清除");

  const failed = setup({ host: { sessionCreateError: "simulated host create failure" } });
  t.after(failed.cleanup);
  const failedResult = await failed.task.execute(basePayload(), exec());
  assert.equal(failedResult.ok, false);
  assert.equal(failedResult.code, "TEMP_SESSION_CREATE_FAILED");
  assert.equal(failed.service.isPendingCreatePath(failed.targetDir), false, "提前 return 的错误分支必须清 pending");
});
