import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";

import {
  NodeRunner,
  RunnerError,
  TurnTracker,
  detectHostCapabilities,
  assertReadOnlyExecutable,
  resolveExecutionMode,
  readOnlyRequirement,
  applyNodePermission,
  resolveNodePermission,
  permissionRequirement,
  verifyNodePermission,
} from "../lib/runner.js";
import {
  createHost,
  until,
  makeCampaign,
  makeNode,
  makeEnvelope,
  envelopeText,
  HASH_A,
} from "./helpers/host.mjs";
import { createClock } from "./helpers/clock.mjs";
import { envelopeDigest as computeEnvelopeDigest, validateEnvelope } from "../lib/artifacts.js";

function setup(t, {
  host: hostOptions = {},
  hostFactory = realReadOnlyHost,
  runner: runnerOptions = {},
  clock,
  checkArtifactPath,
} = {}) {
  const host = hostFactory(hostOptions);
  const runner = new NodeRunner(host.ctx, {
    config: { nodeTimeoutMs: 60_000, ...(runnerOptions.config || {}) },
    clock,
    checkArtifactPath,
    ...runnerOptions,
  });
  runner.start();
  t.after(async () => {
    await runner.dispose();
  });
  return { host, runner };
}

/**
 * 在假宿主上叠加 DSH 0.2.1 的真实只读 API 形状（W9-1）：
 * - 没有 sandbox 服务（0.2.1 真实宿主没有 sandbox.describe）；
 * - permissionPresets 只有 resolve / set(session, preset) / current(session)，没有 setPreset；
 * - sessionController.resolveAgent(id) 返回 { agent: { session } }，session 是同一对象。
 * 测试可再覆盖 settings / delete 服务来模拟缺失。
 */
function realReadOnlyHost(options = {}) {
  const host = createHost(options);
  host.services.delete("sandbox");
  const presets = host.services.get("permissionPresets");
  delete presets.setPreset;
  host.calls.current = [];
  let currentReads = 0;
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
    currentReads += 1;
    if (host.settings.currentTamperAfter && currentReads > host.settings.currentTamperAfter) {
      return host.settings.currentTamperPreset ?? "workspace-write";
    }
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

test("NodeRunner: 宿主 root 没有事件总线时降级启动（不把启动判死）", () => {
  const runner = new NodeRunner({ on: () => () => {}, root: {} }, { logger: () => {} });
  assert.doesNotThrow(() => runner.start());
  assert.equal(runner.started, true);
  return runner.dispose();
});

test("NodeRunner: 宿主 ctx 没有 on 时降级启动（root 可订阅）", () => {
  const runner = new NodeRunner({ root: { on: () => () => {} } }, { logger: () => {} });
  assert.doesNotThrow(() => runner.start());
  assert.equal(runner.started, true);
  return runner.dispose();
});

function isRunnerError(code, reason) {
  return (error) => {
    assert.ok(error instanceof RunnerError, `expected RunnerError, got ${error?.name}: ${error?.message}`);
    assert.equal(error.name, "RunnerError");
    assert.equal(error.code, code);
    if (reason) assert.equal(error.details?.reason, reason);
    return true;
  };
}

// ---------------------------------------------------------------------------
// 只读能力判定矩阵
// ---------------------------------------------------------------------------

test("detectHostCapabilities: 真实 API（set/current、无 sandbox）判 available 且无 reasons", async () => {
  const host = realReadOnlyHost();
  const caps = await detectHostCapabilities(host.ctx);
  assert.equal(caps.readOnly.available, true);
  assert.equal(caps.readOnly.presetWriter, "set");
  assert.equal(caps.readOnly.presetCurrent, true);
  assert.equal(caps.readOnly.enforcement, "unavailable");
  assert.equal(caps.readOnly.presetName, "read-only");
  assert.deepEqual(caps.readOnly.reasons, []);
  assert.equal(caps.sessionController.create, true);
  assert.equal(caps.sessionController.prompt, true);
  assert.equal(caps.sandbox.available, false);
});

test("detectHostCapabilities: sandbox.describe=partial 不再阻断（仅旁路记录）", async () => {
  const host = createHost({ enforcement: "partial", presetWriter: "set" });
  const caps = await detectHostCapabilities(host.ctx);
  assert.equal(caps.readOnly.available, true);
  assert.equal(caps.readOnly.enforcement, "partial");
  assert.deepEqual(caps.readOnly.reasons, []);
});

test("detectHostCapabilities: sandbox 服务缺失不阻断（0.2.1 无 describe）", async () => {
  const host = createHost({ describe: false, presetWriter: "set" });
  const caps = await detectHostCapabilities(host.ctx);
  assert.equal(caps.readOnly.available, true);
  assert.equal(caps.sandbox.available, false);
  assert.deepEqual(caps.readOnly.reasons, []);
});

test("detectHostCapabilities: read-only 预设解析为可写时判不可用", async () => {
  const host = realReadOnlyHost({ presetResolve: "workspace-write" });
  const caps = await detectHostCapabilities(host.ctx);
  assert.equal(caps.readOnly.available, false);
  assert.ok(caps.readOnly.reasons.includes("readonly_preset_resolves_writable"));
});

test("detectHostCapabilities: 只有 setPreset 而无 set 写入口时判不可用（fail-closed）", async () => {
  const host = createHost({ presetWriter: "setPreset" });
  const caps = await detectHostCapabilities(host.ctx);
  assert.equal(caps.readOnly.available, false);
  assert.equal(caps.readOnly.presetWriter, null);
  assert.ok(caps.readOnly.reasons.includes("preset_writer_unavailable"));
});

test("detectHostCapabilities: 缺少 set 写入口时判不可用", async () => {
  const host = realReadOnlyHost();
  delete host.services.get("permissionPresets").set;
  const caps = await detectHostCapabilities(host.ctx);
  assert.equal(caps.readOnly.available, false);
  assert.equal(caps.readOnly.presetWriter, null);
  assert.ok(caps.readOnly.reasons.includes("preset_writer_unavailable"));
});

test("detectHostCapabilities: 缺少 current 复核口时判不可用", async () => {
  const host = realReadOnlyHost();
  delete host.services.get("permissionPresets").current;
  const caps = await detectHostCapabilities(host.ctx);
  assert.equal(caps.readOnly.available, false);
  assert.equal(caps.readOnly.presetCurrent, false);
  assert.ok(caps.readOnly.reasons.includes("preset_current_unavailable"));
});

test("detectHostCapabilities: Cordis 代理属性访问抛 inject 错误时按缺失降级（W47）", async () => {
  // 真机事故：Cordis 上下文对未 inject 的服务做 ctx[name] 属性访问会同步抛
  // `cannot get property "X" without inject`；能力探测不得因此把节点打成失败。
  const ctx = new Proxy({}, {
    get(_target, prop) {
      if (prop === "get") return () => undefined;
      throw new Error(`cannot get property "${String(prop)}" without inject`);
    },
  });
  const caps = await detectHostCapabilities(ctx);
  assert.equal(caps.sessionController.available, false);
  assert.equal(caps.readOnly.available, false);
  assert.ok(caps.readOnly.reasons.includes("permission_presets_unavailable"));
});

test("assertReadOnlyExecutable: subagent 模式不要求 sessionController（W47）", async () => {
  const caps = {
    readOnly: { available: false, reasons: ["session_controller_unavailable"] },
    subagents: { startActivation: true },
  };
  const gate = await assertReadOnlyExecutable({
    host: {},
    campaign: { stage: "S1" },
    node: { sessionMode: "subagent", writeMode: "readOnly" },
    capabilities: caps,
  });
  assert.equal(gate.ok, true);
  assert.equal(gate.mode, "subagent");
});

test("assertReadOnlyExecutable: subagent 模式仍要求 startActivation 可用（W47）", async () => {
  const caps = {
    readOnly: { available: false, reasons: ["session_controller_unavailable"] },
    subagents: { startActivation: false },
  };
  await assert.rejects(
    () => assertReadOnlyExecutable({
      host: {},
      campaign: { stage: "S1" },
      node: { sessionMode: "subagent", writeMode: "readOnly" },
      capabilities: caps,
    }),
    (error) => error.code === "readonly_unavailable"
      && error.details.reasons.includes("subagents_start_activation_unavailable"),
  );
});

test("readOnlyRequirement: S0/S1/readOnly/缺失字段都要求只读", () => {
  assert.equal(readOnlyRequirement({ campaign: makeCampaign({ stage: "S0" }), node: makeNode() }).required, true);
  assert.equal(readOnlyRequirement({ campaign: makeCampaign({ stage: "S1" }), node: makeNode() }).required, true);
  assert.equal(
    readOnlyRequirement({ campaign: makeCampaign({ stage: "S2" }), node: makeNode({ writeMode: "readOnly" }) }).required,
    true,
  );
  assert.equal(
    readOnlyRequirement({ campaign: makeCampaign({ stage: "S2" }), node: makeNode({ writeMode: "partitioned" }) }).required,
    false,
  );
  assert.equal(
    readOnlyRequirement({ campaign: makeCampaign({ stage: "S2", taskSpec: { writeMode: null } }), node: makeNode({ writeMode: null }) }).required,
    true,
  );
  assert.equal(
    readOnlyRequirement({ campaign: makeCampaign({ stage: "S2" }), node: makeNode({ writeMode: "bogus" }) }).required,
    true,
  );
  assert.equal(readOnlyRequirement({ campaign: makeCampaign({ stage: "S9" }), node: makeNode() }).required, true);
});

// ---------------------------------------------------------------------------
// fail-closed 启动闸门
// ---------------------------------------------------------------------------

test("S1 只读节点在 permissionPresets 不可用时拒绝，且不创建会话", async (t) => {
  const { host, runner } = setup(t, { hostFactory: realReadOnlyHost });
  delete host.services.get("permissionPresets").current;
  await assert.rejects(
    runner.execute({ campaign: makeCampaign({ stage: "S1" }), node: makeNode() }),
    (error) => {
      isRunnerError("readonly_unavailable")(error);
      assert.ok(error.details.reasons.includes("preset_current_unavailable"));
      return true;
    },
  );
  assert.equal(host.calls.create.length, 0);
});

test("S1 只读节点在真实 API 宿主上通过预检并完成", async (t) => {
  const { host, runner } = setup(t, { hostFactory: realReadOnlyHost });
  const outcome = await runner.execute({ campaign: makeCampaign({ stage: "S1" }), node: makeNode() });
  assert.equal(outcome.status, "completed");
  assert.equal(host.calls.set.length, 2);
});

test("assertReadOnlyExecutable 兼容 {host, stage, writeMode} 入口", async () => {
  const host = realReadOnlyHost();
  const ok = await assertReadOnlyExecutable({ host, stage: "S1", writeMode: "partitioned" });
  assert.equal(ok.required, true);
  await assert.rejects(
    assertReadOnlyExecutable({ host, stage: "S1", writeMode: "bogus" }),
    isRunnerError("readonly_unavailable", "invalid_write_mode"),
  );
  const noCurrent = realReadOnlyHost();
  delete noCurrent.services.get("permissionPresets").current;
  await assert.rejects(
    assertReadOnlyExecutable({ host: noCurrent, stage: "S1", writeMode: "readOnly" }),
    (error) => {
      isRunnerError("readonly_unavailable")(error);
      assert.ok(error.details.reasons.includes("preset_current_unavailable"));
      return true;
    },
  );
});

test("S2 partitioned 但写入模式未知时拒绝", async (t) => {
  const { host, runner } = setup(t);
  await assert.rejects(
    runner.execute({ campaign: makeCampaign({ stage: "S2" }), node: makeNode({ writeMode: "readonly" }) }),
    isRunnerError("readonly_unavailable", "invalid_write_mode"),
  );
  assert.equal(host.calls.create.length, 0);
});

test("缺失 writeMode 时拒绝（fail-closed）", async (t) => {
  const { host, runner } = setup(t);
  await assert.rejects(
    runner.execute({
      campaign: makeCampaign({ stage: "S2", taskSpec: { writeMode: null } }),
      node: makeNode({ writeMode: null }),
    }),
    isRunnerError("readonly_unavailable", "missing_write_mode"),
  );
  assert.equal(host.calls.create.length, 0);
});

test("未知 stage 时拒绝（fail-closed）", async (t) => {
  const { host, runner } = setup(t);
  await assert.rejects(
    runner.execute({ campaign: makeCampaign({ stage: "S9" }), node: makeNode() }),
    isRunnerError("readonly_unavailable", "unknown_stage"),
  );
  assert.equal(host.calls.create.length, 0);
});

test("S2 partitioned + permission=workspace：写 workspace-write，不探测只读沙箱", async (t) => {
  const { host, runner } = permissionSetup(t);
  const outcome = await runner.execute({
    campaign: makeCampaign({ stage: "S2" }),
    node: makeNode({ permission: "workspace" }),
  });
  assert.equal(outcome.status, "completed");
  assert.equal(host.calls.setPreset.length, 0);
  assert.deepEqual(host.calls.set.map((call) => call.preset), ["workspace-write"]);
  assert.equal(host.calls.describe.length, 0, "S2 不要求只读，不探测 sandbox.describe");
  assert.deepEqual(host.resolveCalls, ["workspace-write"], "只解析目标 preset，不额外探测 read-only");
});

// ---------------------------------------------------------------------------
// 会话只读：启动即写、结束复核
// ---------------------------------------------------------------------------

test("只读会话开始时写预设、结束前复核（两次写、仍为 read-only）", async (t) => {
  const { host, runner } = setup(t, { hostFactory: realReadOnlyHost });
  const outcome = await runner.execute({ campaign: makeCampaign({ stage: "S1" }), node: makeNode() });
  assert.equal(outcome.status, "completed");
  assert.equal(outcome.readonlyFailure, undefined);
  assert.equal(host.calls.set.length, 2);
  assert.ok(host.calls.set.every((call) => call.preset === "read-only"));
  assert.equal(host.calls.current.length, 2);
  assert.equal(host.calls.setPreset.length, 0);
  assert.equal(host.sessions.get("s1").session.preset, "read-only");
});

test("只读目标解析为 agent.session：set/current 都拿到同一 session 对象", async (t) => {
  const { host, runner } = setup(t, { hostFactory: realReadOnlyHost });
  const outcome = await runner.execute({ campaign: makeCampaign({ stage: "S1" }), node: makeNode() });
  assert.equal(outcome.status, "completed");
  assert.equal(host.calls.set[0].session, host.sessions.get("s1").session);
  assert.equal(host.calls.current[0], host.calls.set[0].session);
  assert.equal(host.calls.current[0], host.calls.current[1]);
});

test("结束复核发现预设被改回可写时把节点判失败", async (t) => {
  // 开始时复核通过（第 1 次 current），结束复核时宿主返回 workspace-write（第 2 次）。
  const { runner } = setup(t, { hostFactory: realReadOnlyHost, host: { currentTamperAfter: 1 } });
  const outcome = await runner.execute({ campaign: makeCampaign({ stage: "S1" }), node: makeNode() });
  assert.equal(outcome.status, "failed");
  assert.equal(outcome.readonlyFailure, "readonly_unavailable");
  assert.equal(outcome.readonlyFailureDetail.reason, "preset_not_readonly");
});

test("开始复核读取预设抛错时整次执行拒绝（不带病运行）", async (t) => {
  const { host, runner } = setup(t, { hostFactory: realReadOnlyHost, host: { currentError: "preset store broken" } });
  await assert.rejects(
    runner.execute({ campaign: makeCampaign({ stage: "S1" }), node: makeNode() }),
    isRunnerError("readonly_unavailable", "preset_current_failed"),
  );
  assert.equal(host.calls.prompt.length, 0);
});

test("只读预设写入失败时整次执行拒绝（不启动回合）", async (t) => {
  const { host, runner } = setup(t, { hostFactory: realReadOnlyHost, host: { presetWriteError: "denied by host" } });
  await assert.rejects(
    runner.execute({ campaign: makeCampaign({ stage: "S1" }), node: makeNode() }),
    isRunnerError("readonly_unavailable", "preset_write_failed"),
  );
  assert.equal(host.calls.create.length, 1);
  assert.deepEqual(host.calls.cancel, ["s1"]);
  assert.equal(host.calls.prompt.length, 0);
});

test("resolveAgent 拿不到 agent.session 时拒绝（readonly_unavailable/session_object_unavailable）", async (t) => {
  const { host, runner } = setup(t, { hostFactory: realReadOnlyHost });
  host.services.get("sessionController").resolveAgent = async (sessionId) => ({ agent: { id: sessionId } });
  await assert.rejects(
    runner.execute({ campaign: makeCampaign({ stage: "S1" }), node: makeNode() }),
    isRunnerError("readonly_unavailable", "session_object_unavailable"),
  );
  assert.equal(host.calls.set.length, 0);
  assert.equal(host.calls.prompt.length, 0);
  assert.deepEqual(host.calls.cancel, ["s1"]);
});

// ---------------------------------------------------------------------------
// timeout / abort / dispose（注入 clock，不真等待）
// ---------------------------------------------------------------------------

test("叶节点阈值只催办：窗口边界一条固定提醒，仍 running 不 cancel；显式 abort 才取消", async (t) => {
  const clock = createClock();
  const { host, runner } = setup(t, { clock, host: { holdTurn: true } });
  const controller = new AbortController();
  const promise = runner.execute({ campaign: makeCampaign(), node: makeNode(), signal: controller.signal });
  await until(() => host.calls.prompt.some((call) => call.mode === "queue"), { label: "queue prompt" });
  let settled = false;
  promise.then(() => { settled = true; });
  assert.equal(clock.pendingCount(), 1);
  clock.advance(60_000);
  await until(() => host.calls.steer.length === 1, { label: "first idle reminder" });
  assert.equal(settled, false, "到阈值不得把运行中节点结算成失败");
  assert.equal(host.calls.cancel.length, 0);
  assert.equal(host.calls.steer[0].sessionId, "owner-1");
  assert.match(host.calls.steer[0].content[0].text, /【闲时催办】节点 node-1/);
  assert.match(host.calls.steer[0].content[0].text, /确认卡死可按规则取消/);
  assert.doesNotMatch(host.calls.steer[0].content[0].text, /本提醒不自动中止|最多提醒 2 次|只提醒不拦截/);
  await until(() => clock.pendingCount() === 1, { label: "next window timer" });
  assert.equal(clock.pendingCount(), 1, "只留下下一窗口的提醒计时器");
  clock.advance(60_000);
  await until(() => host.calls.steer.length === 2, { label: "second window reminder" });
  assert.equal(host.calls.steer.filter((call) => call.sessionId === "owner-1").length, 2, "每窗口仅一条");
  assert.equal(settled, false);
  controller.abort();
  const outcome = await promise;
  assert.equal(outcome.status, "cancelled");
  assert.equal(outcome.stopReason, "aborted");
  assert.deepEqual(host.calls.cancel, ["s1"]);
  assert.equal(clock.pendingCount(), 0);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(host.calls.steer.length, 2, "清理后不再催办");
});

test("lead / 有下级的节点完全豁免闲时阈值：跨过旧超时仍 running，无催办无取消", async (t) => {
  const clock = createClock();
  const { host, runner } = setup(t, { clock, host: { holdTurn: true } });
  const controller = new AbortController();
  const node = makeNode({ teamRole: "lead", teamSize: 1 });
  const promise = runner.execute({ campaign: makeCampaign({ policy: { timeoutMs: 5_000 } }), node, signal: controller.signal });
  await until(() => host.calls.prompt.some((call) => call.mode === "queue"), { label: "lead prompt" });
  let settled = false;
  promise.then(() => { settled = true; });
  assert.equal(runner.resolveTimeout(makeCampaign({ policy: { timeoutMs: 5_000 } }), node), Infinity);
  assert.equal(clock.pendingCount(), 0, "lead 不注册闲时计时器");
  clock.advance(60_000);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(settled, false);
  assert.equal(host.calls.steer.length, 0);
  assert.equal(host.calls.cancel.length, 0);
  controller.abort();
  const outcome = await promise;
  assert.equal(outcome.status, "cancelled");
  assert.equal(outcome.stopReason, "aborted");
  assert.equal(clock.pendingCount(), 0);
});

test("叶节点催办优先发 supervisor，缺席时回退 owner；虚假/真实错误不被改判为 timeout", async (t) => {
  const clock = createClock();
  const { host, runner } = setup(t, { clock, host: { holdTurn: true } });
  const controller = new AbortController();
  const campaign = makeCampaign({ supervisor: { sessionId: "supervisor-7" }, policy: { timeoutMs: 5_000 } });
  const promise = runner.execute({ campaign, node: makeNode(), signal: controller.signal });
  await until(() => host.calls.prompt.some((call) => call.mode === "queue"), { label: "queue prompt" });
  clock.advance(5_000);
  await until(() => host.calls.steer.length === 1, { label: "supervisor reminder" });
  assert.equal(host.calls.steer[0].sessionId, "supervisor-7");
  controller.abort();
  const outcome = await promise;
  assert.equal(outcome.status, "cancelled", "显式 abort 仍按取消处理");
  assert.equal(outcome.stopReason, "aborted");
});

test("strictEnvelope 修复等待跨过阈值仍是催办且不判失败", async (t) => {
  const clock = createClock();
  const { host, runner } = setup(t, {
    clock,
    host: { holdTurn: true, outputText: "not an envelope" },
    runner: { config: { nodeTimeoutMs: 5_000, strictEnvelope: true } },
  });
  const controller = new AbortController();
  const promise = runner.execute({ campaign: makeCampaign({ policy: { timeoutMs: 5_000 } }), node: makeNode(), signal: controller.signal });
  await until(() => host.calls.prompt.some((call) => call.mode === "queue"), { label: "first queue prompt" });
  host.emitTurn("s1");
  await until(() => host.calls.prompt.filter((call) => call.mode === "queue").length === 2, { label: "repair prompt" });
  let settled = false;
  promise.then(() => { settled = true; });
  clock.advance(5_000);
  await until(() => host.calls.steer.length === 1, { label: "repair-window reminder" });
  assert.equal(settled, false, "修复等待不得按 repair_timeout 失败");
  assert.equal(host.calls.cancel.length, 0);
  controller.abort();
  const outcome = await promise;
  assert.equal(outcome.status, "cancelled");
  assert.equal(clock.pendingCount(), 0);
});

test("未配置/零阈值不设叶节点闲时提醒；缺省阈值仍只用于叶节点", async (t) => {
  const clock = createClock();
  const { host, runner } = setup(t, { clock, host: { holdTurn: true }, runner: { config: { nodeTimeoutMs: 0 } } });
  const controller = new AbortController();
  const promise = runner.execute({
    campaign: makeCampaign({ policy: { timeoutMs: 0 } }),
    node: makeNode(),
    signal: controller.signal,
  });
  await until(() => host.calls.prompt.some((call) => call.mode === "queue"), { label: "queue prompt" });
  assert.equal(clock.pendingCount(), 0);
  controller.abort();
  const outcome = await promise;
  assert.equal(outcome.status, "cancelled");
  assert.equal(outcome.stopReason, "aborted");
  assert.equal(host.calls.steer.length, 0);
});

test("abort 真的停会话：status=cancelled、stopReason=aborted", async (t) => {
  const { host, runner } = setup(t, { host: { holdTurn: true } });
  const controller = new AbortController();
  const promise = runner.execute({ campaign: makeCampaign(), node: makeNode(), signal: controller.signal });
  await until(() => host.calls.prompt.some((call) => call.mode === "queue"), { label: "queue prompt" });
  controller.abort();
  const outcome = await promise;
  assert.equal(outcome.status, "cancelled");
  assert.equal(outcome.stopReason, "aborted");
  assert.deepEqual(host.calls.cancel, ["s1"]);
});

test("dispose 幂等：摘监听器、取消在跑 attempt、之后 execute 拒绝", async (t) => {
  const { host, runner } = setup(t, { host: { holdTurn: true } });
  const promise = runner.execute({ campaign: makeCampaign(), node: makeNode() });
  await until(() => host.calls.prompt.some((call) => call.mode === "queue"), { label: "queue prompt" });
  assert.equal(host.listenerCount(), 1);
  const first = runner.dispose();
  const second = runner.dispose();
  assert.equal(first, second);
  const receipt = await first;
  assert.equal(receipt.listeners, 1);
  assert.equal(host.listenerCount(), 0);
  const outcome = await promise;
  assert.equal(outcome.status, "cancelled");
  assert.deepEqual(host.calls.cancel, ["s1"]);
  await assert.rejects(
    runner.execute({ campaign: makeCampaign(), node: makeNode() }),
    isRunnerError("runner_disposed"),
  );
});

// ---------------------------------------------------------------------------
// steer
// ---------------------------------------------------------------------------

test("steer 返回可落账 receipt，失败不抛", async (t) => {
  const { host, runner } = setup(t, { host: { steerResponse: { accepted: true, queued: true } } });
  const accepted = await runner.steerNode("s1", "补充约束");
  assert.equal(accepted.deliveryState, "accepted");
  assert.equal(accepted.delivery, "steered");
  assert.equal(accepted.queued, true);
  assert.equal(host.calls.steer.length, 1);

  host.settings.steerError = "host closed";
  const failed = await runner.steerNode("s1", "补充约束");
  assert.equal(failed.deliveryState, "failed");
  assert.equal(failed.accepted, false);
  assert.match(failed.error, /host closed/);

  const missing = await runner.steerNode("", "补充约束");
  assert.equal(missing.deliveryState, "failed");
});

// ---------------------------------------------------------------------------
// ResultEnvelope
// ---------------------------------------------------------------------------

test("合法 Envelope 被规范化、摘要并保留结构化内容", async (t) => {
  const { runner } = setup(t, { host: { outputText: envelopeText(makeEnvelope()) } });
  const outcome = await runner.execute({ campaign: makeCampaign(), node: makeNode() });
  assert.equal(outcome.status, "completed");
  assert.equal(outcome.envelope.campaignId, "campaign-1");
  assert.equal(outcome.envelope.nodeId, "node-1");
  assert.deepEqual(outcome.envelopeErrors, []);
  assert.match(outcome.envelopeDigest, /^[a-f0-9]{64}$/);
});

test("多片段回合：从推理/多段 JSON 中提取 envelope，并兜底 structured", async (t) => {
  const fragment = JSON.stringify({ status: "completed", summary: "W47_OK", pass: true });
  const { runner } = setup(t, { host: { outputText: `先说明一句。
${fragment}

${fragment}` } });
  const outcome = await runner.execute({ campaign: makeCampaign(), node: makeNode() });
  assert.equal(outcome.status, "completed");
  assert.ok(outcome.envelope, "应从多段文本中提取 envelope");
  assert.equal(outcome.envelope.summary, "W47_OK");
  assert.equal(outcome.structured?.pass, true, "structured 应回退到 envelope，canary 才能读到 pass");
});

test("Envelope 身份不匹配：envelope=null，错误外置", async (t) => {
  const { runner } = setup(t, { host: { outputText: envelopeText(makeEnvelope({ attemptId: "a0002" })) } });
  const outcome = await runner.execute({ campaign: makeCampaign(), node: makeNode() });
  assert.equal(outcome.envelope, null);
  assert.equal(outcome.envelopeDigest, null);
  assert.ok(outcome.envelopeErrors.some((error) => error.code === "identity_mismatch"));
});

test("Envelope status 非法：envelope=null，错误外置", async (t) => {
  const { runner } = setup(t, { host: { outputText: envelopeText(makeEnvelope({ status: "bogus" })) } });
  const outcome = await runner.execute({ campaign: makeCampaign(), node: makeNode() });
  assert.equal(outcome.envelope, null);
  assert.ok(outcome.envelopeErrors.some((error) => error.code === "invalid_status"));
});

test("没有 Envelope 时保留旧 parseNodeResult 行为", async (t) => {
  // 新语义下 {status,summary} 已算“结果 envelope 候选”（W11-50 宿主补齐）；
  // 这里用带 status/pass 但没有业务字段的旧式结构化结果，确认不会被补成 envelope。
  const { runner } = setup(t, { host: { outputText: '{"status":"completed","pass":true}' } });
  const outcome = await runner.execute({ campaign: makeCampaign(), node: makeNode() });
  assert.equal(outcome.envelope, null);
  assert.deepEqual(outcome.envelopeErrors, []);
  assert.equal(outcome.structured.status, "completed");
  assert.equal(outcome.structured.pass, true);
  assert.equal(outcome.artifactManifest, null);
});

test("Envelope executionRevision 优先读 node（engine 未在 campaign 上冗余）", async (t) => {
  const envelope = makeEnvelope({ executionRevision: "er_bbbbbbbbbbbbbbbb" });
  const { runner } = setup(t, { host: { outputText: envelopeText(envelope) } });
  const campaign = makeCampaign({ executionRevision: "er_aaaaaaaaaaaaaaaa" });
  const outcome = await runner.execute({ campaign, node: makeNode({ executionRevision: "er_bbbbbbbbbbbbbbbb" }) });
  assert.notEqual(outcome.envelope, null);
  assert.equal(outcome.envelope.executionRevision, "er_bbbbbbbbbbbbbbbb");
});

// ---------------------------------------------------------------------------
// W11-50：桌面真机形态——单元只给业务结论，身份/回执/时间由宿主补齐
// ---------------------------------------------------------------------------

/**
 * 桌面 85dd71c 的真实单元末尾形态：合法 fenced JSON，但只有业务字段，
 * 没有 schemaVersion/campaignId/nodeId/attemptId/executionRevision/actualModel/sessionId/时间戳。
 */
const REAL_UNIT_RESULT = Object.freeze({
  status: "completed",
  summary: "补齐 ResultEnvelope 身份字段",
  evidence: ["dsh-plugin/lib/runner.js", "node --test tests/runner.test.js"],
  writeScope: ["dsh-plugin/lib/runner.js", "dsh-plugin/tests/runner.test.js"],
  acceptedUnitIds: ["u1"],
  checks: [{ id: "runner-tests", ok: true }],
  pass: true,
  groupAccepted: true,
});

function realUnitText(overrides = {}) {
  return `结论如下：\n\`\`\`json\n${JSON.stringify({ ...REAL_UNIT_RESULT, ...overrides }, null, 2)}\n\`\`\``;
}

test("真实单元 fenced 结果缺身份字段：宿主补齐，envelope 非空且 digest 稳定", async (t) => {
  const outputText = realUnitText();
  const clock = createClock({ start: 0 });
  const { runner } = setup(t, { clock, host: { outputText } });
  const outcome = await runner.execute({ campaign: makeCampaign(), node: makeNode() });
  assert.equal(outcome.status, "completed");
  assert.ok(outcome.envelope, `应有 envelope，errors=${JSON.stringify(outcome.envelopeErrors)}`);
  assert.deepEqual(outcome.envelopeErrors, []);
  assert.equal(outcome.envelope.schemaVersion, 1);
  assert.equal(outcome.envelope.campaignId, "campaign-1");
  assert.equal(outcome.envelope.nodeId, "node-1");
  assert.equal(outcome.envelope.attemptId, "a0001");
  assert.equal(outcome.envelope.executionRevision, "er_0123456789abcdef");
  assert.equal(outcome.envelope.sessionId, "s1");
  assert.deepEqual(outcome.envelope.actualModel, {
    provider: "observed-provider",
    model: "observed-model",
    family: null,
  });
  // 业务字段与未知字段保留（evidence/writeScope/... 不被丢掉，进入 digest）
  assert.equal(outcome.envelope.summary, REAL_UNIT_RESULT.summary);
  assert.deepEqual(outcome.envelope.acceptedUnitIds, ["u1"]);
  assert.equal(outcome.envelope.groupAccepted, true);
  assert.equal(outcome.envelope.textBlob.hash, createHash("sha256").update(outputText, "utf8").digest("hex"));
  assert.equal(outcome.envelope.textBlob.bytes, Buffer.byteLength(outputText, "utf8"));
  assert.match(outcome.envelopeDigest, /^[a-f0-9]{64}$/);
  // 与 engine.envelopeGate 同口径复算：补齐后的 envelope 能再次通过校验，digest 与 runner 一致
  const engineExpected = {
    campaignId: "campaign-1",
    nodeId: "node-1",
    attemptId: "a0001",
    executionRevision: "er_0123456789abcdef",
  };
  assert.equal(validateEnvelope(outcome.envelope, engineExpected).ok, true);
  assert.equal(computeEnvelopeDigest(outcome.envelope, engineExpected), outcome.envelopeDigest);

  // 同一输入 + 同一宿主时钟（两个独立 runner）→ digest 完全一致
  const replay = setup(t, { clock: createClock({ start: 0 }), host: { outputText } });
  const again = await replay.runner.execute({ campaign: makeCampaign(), node: makeNode() });
  assert.equal(again.envelopeDigest, outcome.envelopeDigest);
});

test("真实形态自带错误 campaignId：identity_mismatch，不静默覆盖", async (t) => {
  const { runner } = setup(t, { host: { outputText: realUnitText({ campaignId: "campaign-forged" }) } });
  const outcome = await runner.execute({ campaign: makeCampaign(), node: makeNode() });
  assert.equal(outcome.envelope, null);
  assert.equal(outcome.envelopeDigest, null);
  assert.ok(
    outcome.envelopeErrors.some((error) => error.code === "identity_mismatch" && error.field === "campaignId"),
    JSON.stringify(outcome.envelopeErrors),
  );
});

test("真实形态伪造 nodeId：identity_mismatch，不被宿主补齐掩盖", async (t) => {
  const { runner } = setup(t, { host: { outputText: realUnitText({ nodeId: "node-forged" }) } });
  const outcome = await runner.execute({ campaign: makeCampaign(), node: makeNode() });
  assert.equal(outcome.envelope, null);
  assert.ok(
    outcome.envelopeErrors.some((error) => error.code === "identity_mismatch" && error.field === "nodeId"),
    JSON.stringify(outcome.envelopeErrors),
  );

  // 显式空字符串是“已带字段”的非法值，宿主不得悄悄补成 node-1
  const empty = setup(t, { host: { outputText: realUnitText({ nodeId: "" }) } });
  const emptyOutcome = await empty.runner.execute({ campaign: makeCampaign(), node: makeNode() });
  assert.equal(emptyOutcome.envelope, null);
  assert.ok(
    emptyOutcome.envelopeErrors.some((error) => error.code === "identity_missing" && error.field === "nodeId"),
    JSON.stringify(emptyOutcome.envelopeErrors),
  );
});

test("纯文本与无关 JSON 不会被当成 envelope 补齐", async (t) => {
  const cases = [
    "只是纯文本结论，没有任何结构化结果。",
    '```json\n{"foo":"bar","statusDetail":"completed"}\n```',
    '```json\n{"status":"completed","note":"缺业务字段"}\n```',
  ];
  for (const outputText of cases) {
    const { runner } = setup(t, { host: { outputText } });
    const outcome = await runner.execute({ campaign: makeCampaign(), node: makeNode() });
    assert.equal(outcome.envelope, null, outputText);
    assert.equal(outcome.envelopeDigest, null, outputText);
    assert.deepEqual(outcome.envelopeErrors, [], outputText);
  }
});

test("envelope 包装形态仍被识别并通过", async (t) => {
  const { runner } = setup(t, { host: { outputText: envelopeText({ envelope: makeEnvelope() }) } });
  const outcome = await runner.execute({ campaign: makeCampaign(), node: makeNode() });
  assert.ok(outcome.envelope);
  assert.deepEqual(outcome.envelopeErrors, []);
  assert.equal(outcome.envelope.campaignId, "campaign-1");
  assert.match(outcome.envelopeDigest, /^[a-f0-9]{64}$/);
});

// ---------------------------------------------------------------------------
// actualModel / artifacts
// ---------------------------------------------------------------------------

test("actualModel 取宿主回执（family 缺失标 null + 证据）", async (t) => {
  const { runner } = setup(t);
  const outcome = await runner.execute({ campaign: makeCampaign(), node: makeNode() });
  assert.deepEqual(outcome.actualModel, { provider: "observed-provider", model: "observed-model", family: null });
  assert.equal(outcome.actualModelEvidence.source, "session_assistant_message");
  assert.equal(outcome.actualModelEvidence.reason, "host_llm_metadata_has_no_family");
});

test("没有宿主回执时退回 selectModel receipt", async (t) => {
  const { runner } = setup(t, { host: { actualModelSource: false } });
  const outcome = await runner.execute({ campaign: makeCampaign(), node: makeNode() });
  assert.deepEqual(outcome.actualModel, { provider: "req-provider", model: "req-model", family: null });
  assert.equal(outcome.actualModelEvidence.source, "session_select_model_receipt");
});

test("模型选择失败 fail-closed：execute 返回 failed、记录 node.modelSelectError、不发送 prompt", async (t) => {
  const { host, runner } = setup(t, { host: { selectModelError: "provider 拒绝该模型" } });
  const node = makeNode();
  const outcome = await runner.execute({ campaign: makeCampaign(), node });
  assert.equal(outcome.status, "failed");
  assert.equal(outcome.stopReason, "model_select_failed");
  assert.match(outcome.error, /模型选择失败：provider 拒绝该模型/);
  assert.equal(node.modelSelectError, "provider 拒绝该模型", "失败证据必须留在 node 上供 engine 落账");
  assert.deepEqual(host.calls.selectModel, [
    { sessionId: "s1", provider: "req-provider", model: "req-model" },
  ]);
  assert.equal(host.calls.prompt.length, 0, "模型选择失败后绝不能退回默认模型继续跑");
  assert.deepEqual(host.calls.cancel, ["s1"], "失败路径必须关闭已创建的会话");

  // 未指定 node.model 的路径不受影响：不调用 selectModel，照常发 prompt 并完成。
  const plain = makeNode({ model: undefined });
  const ok = await runner.execute({ campaign: makeCampaign(), node: plain });
  assert.equal(ok.status, "completed");
  assert.equal(plain.modelSelectError, undefined, "没指定模型就谈不上选择失败");
  assert.equal(host.calls.selectModel.length, 1, "没有 node.model 时不应调用 selectModel");
  assert.equal(host.calls.prompt.length, 1);
});

test("artifact 清单通过注入回调校验，不自行 realpath", async (t) => {
  const envelope = makeEnvelope({
    artifacts: [{ artifactId: "art-1", workspaceId: "ws-1", path: "src/a.js", hash: HASH_A, bytes: 12 }],
  });
  const checked = [];
  const { runner } = setup(t, {
    host: { outputText: envelopeText(envelope) },
    checkArtifactPath(request) {
      checked.push(request);
      return { ok: true, normalized: request.path, absolute: "/ws/src/a.js", matchedScope: "src/" };
    },
  });
  const outcome = await runner.execute({ campaign: makeCampaign({ workspace: { path: "/ws" } }), node: makeNode() });
  assert.equal(outcome.artifactManifest.checked, true);
  assert.equal(outcome.artifactManifest.artifacts.length, 1);
  assert.equal(outcome.artifactManifest.artifacts[0].absolute, "/ws/src/a.js");
  assert.equal(checked[0].workspaceId, "ws-1");
  assert.equal(checked[0].path, "src/a.js");
});

test("artifact 校验拒绝时进入 rejected，不伪造通过", async (t) => {
  const envelope = makeEnvelope({
    artifacts: [{ artifactId: "art-1", workspaceId: "ws-1", path: "src/secret.js", hash: HASH_A, bytes: 12 }],
  });
  const { runner } = setup(t, {
    host: { outputText: envelopeText(envelope) },
    checkArtifactPath() {
      return { ok: false, reason: "path_outside_workspace" };
    },
  });
  const outcome = await runner.execute({ campaign: makeCampaign(), node: makeNode() });
  assert.equal(outcome.artifactManifest.checked, true);
  assert.equal(outcome.artifactManifest.artifacts.length, 0);
  assert.equal(outcome.artifactManifest.rejected[0].reason, "path_outside_workspace");
});

test("没有注入 artifact 回调时 checked=false，仍给出清单", async (t) => {
  const envelope = makeEnvelope({
    artifacts: [{ artifactId: "art-1", workspaceId: "ws-1", path: "src/a.js", hash: HASH_A, bytes: 12 }],
  });
  const { runner } = setup(t, { host: { outputText: envelopeText(envelope) } });
  const outcome = await runner.execute({ campaign: makeCampaign(), node: makeNode() });
  assert.equal(outcome.artifactManifest.checked, false);
  assert.equal(outcome.artifactManifest.artifacts[0].checked, false);
});

// ---------------------------------------------------------------------------
// workspace 解析（DSH 0.4：resolveByPath 返回 Workspace 实体，主目录经 environments.mainDirectory）
// ---------------------------------------------------------------------------

test("workspaceRegistry 0.4 实体经 environments.mainDirectory 取主目录并只用 workspaceId 建会话", async (t) => {
  const { host, runner } = setup(t);
  host.services.set("workspaceRegistry", {
    async resolveByPath(path) {
      return { id: "ws-42", defaultEnvironmentId: "env-ws-42", title: "ws", sessionIds: [] };
    },
    environments: { mainDirectory: (environmentId) => (environmentId === "env-ws-42" ? "/ws" : "") },
  });
  const outcome = await runner.execute({ campaign: makeCampaign({ workspace: { path: "/ws" } }), node: makeNode() });
  assert.equal(outcome.status, "completed");
  assert.deepEqual(host.calls.create[0], { workspaceId: "ws-42" });
});

test("workspaceRegistry 只有 path 没有 id 时退回 cwd，不写 null workspaceId", async (t) => {
  const { host, runner } = setup(t);
  host.services.set("workspaceRegistry", {
    async resolveByPath(path) {
      return { path };
    },
  });
  const outcome = await runner.execute({ campaign: makeCampaign({ workspace: { path: "/ws" } }), node: makeNode() });
  assert.equal(outcome.status, "completed");
  assert.deepEqual(host.calls.create[0], { cwd: "/ws" });
});

// ---------------------------------------------------------------------------
// subagent 模式
// ---------------------------------------------------------------------------

test("subagent 模式成功：modeUsed=subagent，回填 childId，请求只读能力", async (t) => {
  const { host, runner } = setup(t, { host: { subagents: true } });
  const outcome = await runner.execute({
    campaign: makeCampaign(),
    node: makeNode({ sessionMode: "subagent" }),
  });
  assert.equal(outcome.status, "completed");
  assert.equal(outcome.modeUsed, "subagent");
  assert.equal(outcome.sessionId, "child-1");
  assert.equal(host.calls.activate[0].delivery, "caller");
  assert.ok(host.calls.activate[0].signal instanceof AbortSignal);
  assert.equal(host.calls.create.length, 0);
  assert.equal(outcome.structured.status, "completed");
});

test("subagent 启动失败 fail-closed：不自动回退 session，节点失败并写明原因", async (t) => {
  const { host, runner } = setup(t, { host: { subagents: true, subagentStartError: "parent missing" } });
  const outcome = await runner.execute({
    campaign: makeCampaign(),
    node: makeNode({ sessionMode: "subagent" }),
  });
  assert.equal(outcome.status, "failed");
  assert.equal(outcome.modeUsed, "subagent");
  assert.equal(outcome.code, "subagent_unavailable");
  assert.equal(outcome.expectedMode, "subagent");
  assert.equal(outcome.actualMode, "subagent");
  assert.equal(outcome.retryable, false);
  assert.ok(Array.isArray(outcome.fixHints) && outcome.fixHints.length > 0);
  assert.equal(outcome.modeFallbackReason, null);
  assert.match(outcome.error, /^subagent_unavailable: /);
  assert.match(outcome.error, /parent missing/);
  assert.match(outcome.error, /不自动回退/);
  assert.equal(host.calls.create.length, 0);
});

test("宿主要求只读但子代理预设写失败：不降级回 session", async (t) => {
  const { host, runner } = setup(t, {
    hostFactory: realReadOnlyHost,
    host: { subagents: true, presetWriteError: "denied" },
  });
  await assert.rejects(
    runner.execute({ campaign: makeCampaign({ stage: "S1" }), node: makeNode({ sessionMode: "subagent" }) }),
    isRunnerError("readonly_unavailable", "preset_write_failed"),
  );
  assert.equal(host.calls.create.length, 0);
  assert.equal(host.calls.activate.length, 1);
  assert.deepEqual(host.calls.dispose, ["child-1"]);
});

test("subagent 叶节点超阈值只催办；显式 abort 才 dispose activation 并取消子会话", async (t) => {
  const clock = createClock();
  const { host, runner } = setup(t, {
    clock,
    host: { subagents: true, subagentHoldResult: true },
  });
  const controller = new AbortController();
  const promise = runner.execute({
    campaign: makeCampaign({ policy: { timeoutMs: 5_000 } }),
    node: makeNode({ sessionMode: "subagent" }),
    signal: controller.signal,
  });
  await until(() => host.calls.activate.length === 1, { label: "activation" });
  let settled = false;
  promise.then(() => { settled = true; });
  assert.equal(clock.pendingCount(), 1);
  clock.advance(5_000);
  await until(() => host.calls.steer.length === 1, { label: "subagent idle reminder" });
  assert.equal(settled, false);
  assert.deepEqual(host.calls.dispose, [], "催办不得中断子代理");
  assert.deepEqual(host.calls.cancel, []);
  controller.abort();
  const outcome = await promise;
  assert.equal(outcome.status, "cancelled");
  assert.equal(outcome.stopReason, "aborted");
  assert.deepEqual(host.calls.dispose, ["child-1"]);
  assert.deepEqual(host.calls.cancel, ["child-1"]);
});

// ---------------------------------------------------------------------------
// W25-B：节点三档权限（readonly / workspace / full）
// ---------------------------------------------------------------------------

const PERMISSION_BASE_MS = Date.parse("2026-12-15T00:00:00.000Z");

/**
 * 在真实只读 API 形状上补齐三档预设：
 * 假宿主默认 resolve 只认 read-only，这里按 DSH 语义同时解析三档并记录调用。
 * presetSandbox 可让某个预设解析成别的沙箱（模拟“解析结果不是目标沙箱”）。
 */
function permissionHost(options = {}) {
  const host = realReadOnlyHost(options);
  const presets = host.services.get("permissionPresets");
  host.resolveCalls = [];
  presets.resolve = (name) => {
    host.resolveCalls.push(name);
    if (host.settings.presetResolveError) throw new Error("preset resolve failed");
    if (!["read-only", "workspace-write", "danger-full-access"].includes(name)) {
      throw new Error(`unknown preset: ${name}`);
    }
    return { sandbox: host.settings.presetSandbox?.[name] ?? name, approval: "never" };
  };
  return host;
}

function permissionSetup(t, options = {}) {
  return setup(t, { clock: createClock({ start: PERMISSION_BASE_MS }), hostFactory: permissionHost, ...options });
}

async function createSessionId(host) {
  const created = await host.services.get("sessionController").create({});
  return created.sessionId;
}

test("resolveNodePermission / permissionRequirement：缺省按 readonly，未知值不猜", () => {
  assert.deepEqual(resolveNodePermission({}), {
    permission: "readonly",
    presetName: "read-only",
    defaulted: true,
    unknown: false,
  });
  assert.deepEqual(resolveNodePermission({ permission: "  " }), {
    permission: "readonly",
    presetName: "read-only",
    defaulted: true,
    unknown: false,
  });
  assert.deepEqual(resolveNodePermission(undefined), {
    permission: "readonly",
    presetName: "read-only",
    defaulted: true,
    unknown: false,
  });
  assert.equal(resolveNodePermission({ permission: "workspace" }).presetName, "workspace-write");
  assert.equal(resolveNodePermission({ permission: "full" }).presetName, "danger-full-access");
  assert.equal(resolveNodePermission({ permission: "readonly" }).defaulted, false);

  const unknown = resolveNodePermission({ permission: "workspace-write" });
  assert.equal(unknown.unknown, true);
  assert.equal(unknown.presetName, null);

  const requirement = permissionRequirement({ permission: "full" });
  assert.deepEqual(requirement, {
    permission: "full",
    presetName: "danger-full-access",
    defaulted: false,
    unknown: false,
    valid: true,
    known: ["readonly", "workspace", "full"],
  });
  assert.equal(permissionRequirement({ permission: "s3" }).valid, false);
  assert.equal(permissionRequirement({}).permission, "readonly", "旧节点缺省仍按最小权限");
});

test("applyNodePermission：三档逐级设置并复核，未知权限 fail-closed", async () => {
  const host = permissionHost();
  const sessionId = await createSessionId(host);

  const readonly = await applyNodePermission(host.ctx, sessionId, "readonly");
  assert.deepEqual(readonly, {
    permission: "readonly",
    presetName: "read-only",
    observed: "read-only",
    sessionId,
  });

  const workspace = await applyNodePermission(host.ctx, sessionId, "workspace");
  assert.equal(workspace.presetName, "workspace-write");
  assert.equal(workspace.observed, "workspace-write");

  const full = await applyNodePermission(host.ctx, sessionId, "full");
  assert.equal(full.presetName, "danger-full-access");
  assert.equal(full.observed, "danger-full-access");

  assert.deepEqual(host.calls.set.map((call) => call.preset), [
    "read-only",
    "workspace-write",
    "danger-full-access",
  ]);
  assert.equal(host.calls.current.length, 3, "每档一次 set + 一次 current 复核");
  assert.deepEqual(host.resolveCalls, ["workspace-write", "danger-full-access"]);
  assert.equal(host.sessions.get(sessionId).session.preset, "danger-full-access");

  await assert.rejects(
    applyNodePermission(host.ctx, sessionId, "write"),
    isRunnerError("permission_preset_unavailable", "unknown_permission"),
  );
  assert.equal(host.calls.set.length, 3, "未知权限不得尝试写预设");
});

test("applyNodePermission：子代理 childId 优先走 agents.get 解析 session（W47）", async () => {
  const host = permissionHost();
  const sessionId = "child-subagent-1";
  const session = { id: sessionId, preset: null };
  host.services.set("agents", { get: (id) => (id === sessionId ? { id, session } : undefined) });
  // 子代理 child 不在 sessionController 的可见表里：旧实现会在这里 fail-closed。
  host.services.get("sessionController").resolveAgent = async () => {
    throw new Error("subagent child not visible in sessionController");
  };

  const receipt = await applyNodePermission(host.ctx, sessionId, "readonly");
  assert.equal(receipt.permission, "readonly");
  assert.equal(receipt.presetName, "read-only");
  assert.equal(receipt.observed, "read-only");
  assert.equal(session.preset, "read-only");
});

test("applyNodePermission：resolve/写入/复核任一不成立都 fail-closed", async (t) => {
  const noResolve = permissionHost();
  const noResolveId = await createSessionId(noResolve);
  delete noResolve.services.get("permissionPresets").resolve;
  await assert.rejects(
    applyNodePermission(noResolve.ctx, noResolveId, "workspace"),
    isRunnerError("permission_preset_unavailable", "preset_resolve_unavailable"),
  );

  const mismatchHost = permissionHost({ presetSandbox: { "workspace-write": "read-only" } });
  const mismatchId = await createSessionId(mismatchHost);
  await assert.rejects(applyNodePermission(mismatchHost.ctx, mismatchId, "workspace"), (error) => {
    isRunnerError("permission_preset_unavailable", "preset_sandbox_mismatch")(error);
    assert.equal(error.details.observed, "read-only");
    return true;
  });
  assert.equal(mismatchHost.calls.set.length, 0, "解析结果不是目标沙箱时不得写预设");

  const noCurrent = permissionHost();
  const noCurrentId = await createSessionId(noCurrent);
  noCurrent.services.get("permissionPresets").current = undefined;
  await assert.rejects(
    applyNodePermission(noCurrent.ctx, noCurrentId, "full"),
    isRunnerError("permission_preset_unavailable", "preset_current_unavailable"),
  );

  const writeError = permissionHost({ presetWriteError: "denied by host" });
  const writeErrorId = await createSessionId(writeError);
  await assert.rejects(
    applyNodePermission(writeError.ctx, writeErrorId, "workspace"),
    isRunnerError("permission_preset_write_failed", "permission_preset_write_failed"),
  );
});

test("verifyNodePermission：workspace/full 只核对 current，漂移即失败", async () => {
  const host = permissionHost();
  const sessionId = await createSessionId(host);
  await applyNodePermission(host.ctx, sessionId, "workspace");

  const ok = await verifyNodePermission(host.ctx, sessionId, "workspace");
  assert.deepEqual(ok, { permission: "workspace", presetName: "workspace-write", observed: "workspace-write" });
  assert.equal(host.calls.set.length, 1, "结束断言不重写 workspace 预设");

  // approval.setPolicy(..., "never") 会让宿主 current() 返回 custom；这不能当权限漂移，
  // 应重新落地同名预设再复核，且不得升级权限。
  const customHost = permissionHost();
  const customId = await createSessionId(customHost);
  await applyNodePermission(customHost.ctx, customId, "workspace");
  let currentReads = 0;
  customHost.services.get("permissionPresets").current = async (session) => {
    currentReads += 1;
    return currentReads === 1 ? "custom" : session.preset;
  };
  const customOk = await verifyNodePermission(customHost.ctx, customId, "workspace");
  assert.deepEqual(customOk, {
    permission: "workspace",
    presetName: "workspace-write",
    observed: "workspace-write",
  });
  assert.equal(customHost.calls.set.length, 2, "custom 只重新落地同名预设一次");

  // 从未设置过（current 为 null）→ 漂移判失败。
  const fresh = permissionHost();
  const freshId = await createSessionId(fresh);
  await assert.rejects(verifyNodePermission(fresh.ctx, freshId, "full"), (error) => {
    isRunnerError("permission_drift", "preset_drift")(error);
    assert.equal(error.details.observed, null);
    return true;
  });

  // readonly 仍走“重写 read-only 再复核”：被改回可写时抛 readonly_unavailable。
  const tampered = permissionHost();
  const tamperedId = await createSessionId(tampered);
  await applyNodePermission(tampered.ctx, tamperedId, "readonly");
  tampered.services.get("permissionPresets").current = async (session) => {
    tampered.calls.current.push(session);
    return "workspace-write";
  };
  await assert.rejects(
    verifyNodePermission(tampered.ctx, tamperedId, "readonly"),
    isRunnerError("readonly_unavailable", "preset_not_readonly"),
  );

  await assert.rejects(
    verifyNodePermission(fresh.ctx, freshId, "read"),
    isRunnerError("permission_preset_unavailable", "unknown_permission"),
  );
});

test("旧节点没有 permission：默认 readonly，起止各写一次并记证据", async (t) => {
  const { host, runner } = permissionSetup(t);
  const outcome = await runner.execute({ campaign: makeCampaign({ stage: "S1" }), node: makeNode() });

  assert.equal(outcome.status, "completed");
  assert.deepEqual(host.calls.set.map((call) => call.preset), ["read-only", "read-only"]);
  assert.equal(host.calls.current.length, 2);
  assert.equal(host.calls.setPreset.length, 0);
  assert.deepEqual(outcome.permissionEvidence, {
    permission: "readonly",
    presetName: "read-only",
    observed: "read-only",
    appliedAt: new Date(PERMISSION_BASE_MS).toISOString(),
  });
  assert.equal(outcome.permissionFailure, undefined);
  assert.equal(outcome.readonlyFailure, undefined);
  assert.equal(host.sessions.get("s1").session.preset, "read-only");
});

test("permission=workspace：开始写 workspace-write，结束只复核不重写", async (t) => {
  const { host, runner } = permissionSetup(t);
  const outcome = await runner.execute({
    campaign: makeCampaign({ stage: "S1" }),
    node: makeNode({ permission: "workspace" }),
  });

  assert.equal(outcome.status, "completed");
  assert.deepEqual(host.calls.set.map((call) => call.preset), ["workspace-write"]);
  assert.equal(host.calls.current.length, 2, "开始复核 + 结束复核");
  assert.deepEqual(host.resolveCalls.filter((name) => name !== "read-only"), ["workspace-write"]);
  assert.equal(outcome.permissionEvidence.permission, "workspace");
  assert.equal(outcome.permissionEvidence.presetName, "workspace-write");
  assert.equal(host.sessions.get("s1").session.preset, "workspace-write");
  assert.equal(host.calls.prompt.length, 1, "权限落地之后才发 prompt");
});

test("permission=full：落到 danger-full-access", async (t) => {
  const { host, runner } = permissionSetup(t);
  const outcome = await runner.execute({
    campaign: makeCampaign({ stage: "S1" }),
    node: makeNode({ permission: "full" }),
  });

  assert.equal(outcome.status, "completed");
  assert.deepEqual(host.calls.set.map((call) => call.preset), ["danger-full-access"]);
  assert.equal(outcome.permissionEvidence.presetName, "danger-full-access");
  assert.equal(host.sessions.get("s1").session.preset, "danger-full-access");
});

test("未知 permission：节点直接失败，不写预设也不发 prompt", async (t) => {
  const { host, runner } = permissionSetup(t);
  let captured = null;
  const originalStop = runner.stopAttempt.bind(runner);
  runner.stopAttempt = (attempt, reason) => {
    captured = attempt;
    return originalStop(attempt, reason);
  };

  await assert.rejects(
    runner.execute({
      campaign: makeCampaign({ stage: "S1" }),
      node: makeNode({ permission: "s3-adaptive" }),
    }),
    isRunnerError("permission_preset_unavailable", "unknown_permission"),
  );
  assert.equal(host.calls.set.length, 0);
  assert.equal(host.calls.prompt.length, 0, "权限没落地绝不能发 prompt");
  assert.deepEqual(host.calls.cancel, ["s1"]);
  assert.equal(captured.stopReason, "permission");
  assert.equal(captured.permission, "s3-adaptive");
  assert.equal(captured.permissionError.code, "permission_preset_unavailable");
});

test("预设写入未生效（复核不等）：节点失败，不静默降级成只读继续跑", async (t) => {
  const { host, runner } = permissionSetup(t, { host: { setPresetApplies: false } });
  let captured = null;
  const originalStop = runner.stopAttempt.bind(runner);
  runner.stopAttempt = (attempt, reason) => {
    captured = attempt;
    return originalStop(attempt, reason);
  };

  await assert.rejects(
    runner.execute({
      campaign: makeCampaign({ stage: "S1" }),
      node: makeNode({ permission: "workspace" }),
    }),
    isRunnerError("permission_preset_write_failed", "preset_not_applied"),
  );
  assert.equal(host.calls.prompt.length, 0);
  assert.deepEqual(host.calls.cancel, ["s1"]);
  assert.equal(captured.readOnly, false, "workspace 失败不得伪装成只读");
  assert.equal(captured.readonlyError, captured.permissionError, "复用只读收尾通道，abort 竞速也能抛对错误");
  assert.equal(captured.permissionEvidence, null);
});

test("subagent 模式：同样按 permission 落地 preset", async (t) => {
  const { host, runner } = permissionSetup(t, { host: { subagents: true } });
  const outcome = await runner.execute({
    campaign: makeCampaign({ stage: "S1" }),
    node: makeNode({ sessionMode: "subagent", permission: "workspace" }),
  });

  assert.equal(outcome.status, "completed");
  assert.equal(outcome.modeUsed, "subagent");
  assert.equal(host.calls.create.length, 0);
  assert.deepEqual(host.calls.set.map((call) => call.preset), ["workspace-write"]);
  assert.equal(host.calls.current.length, 2);
  assert.equal(outcome.permissionEvidence.presetName, "workspace-write");
});

test("workspace 结束时预设漂移：节点判失败并记 permission_drift", async (t) => {
  const { host, runner } = permissionSetup(t, {
    host: { currentTamperAfter: 1, currentTamperPreset: "read-only" },
  });
  const outcome = await runner.execute({
    campaign: makeCampaign({ stage: "S1" }),
    node: makeNode({ permission: "workspace" }),
  });

  assert.equal(outcome.status, "failed");
  assert.equal(outcome.permissionFailure, "permission_drift");
  assert.equal(outcome.permissionFailureDetail.reason, "preset_drift");
  assert.equal(outcome.permissionFailureDetail.presetName, "workspace-write");
  assert.equal(outcome.permissionFailureDetail.observed, "read-only");
  assert.equal(outcome.readonlyFailure, undefined, "workspace 档不写 readonly 字段");
  assert.equal(outcome.permissionEvidence.presetName, "workspace-write", "成功落地的证据仍保留");
});

test("readonly 结束时被改回可写：判失败并回填兼容的 readonlyFailure", async (t) => {
  const { host, runner } = permissionSetup(t, {
    host: { currentTamperAfter: 1, currentTamperPreset: "workspace-write" },
  });
  const outcome = await runner.execute({ campaign: makeCampaign({ stage: "S1" }), node: makeNode() });

  assert.equal(outcome.status, "failed");
  assert.equal(outcome.permissionFailure, "readonly_unavailable");
  assert.equal(outcome.readonlyFailure, "readonly_unavailable", "engine/日志沿用的旧字段仍可用");
  assert.equal(outcome.readonlyFailureDetail.reason, "preset_not_readonly");
});

// ---------------------------------------------------------------------------
// TurnTracker 有界缓存（W18b-R）：会话/消息/单条文本/会话总字符上限 + forget
// ---------------------------------------------------------------------------

function emitAutoMessage(tracker, sessionId, text, { seq = 1, usage, source } = {}) {
  const data = { message: { content: [{ type: "text", text }] } };
  if (usage) data.usage = usage;
  if (source) data.source = source;
  tracker.observe({ id: sessionId }, { type: "assistant/message", seq, data });
}

test("TurnTracker: 默认最多保留 32 个会话，超出淘汰最旧", () => {
  const tracker = new TurnTracker();
  assert.equal(tracker.limit, 32);
  for (let index = 0; index < 40; index += 1) {
    emitAutoMessage(tracker, `cap-${index}`, "x", { seq: index + 1 });
  }
  assert.equal(tracker.sessions.size, 32);
  assert.equal(tracker.sessions.has("cap-0"), false);
  assert.equal(tracker.sessions.has("cap-7"), false);
  assert.equal(tracker.sessions.has("cap-8"), true);
  assert.equal(tracker.sessions.has("cap-39"), true);
  // 自定义 limit 仍按调用方口径工作（测试与宿主配置共用）。
  const custom = new TurnTracker(2);
  for (let index = 0; index < 3; index += 1) emitAutoMessage(custom, `c-${index}`, "x", { seq: index + 1 });
  assert.equal(custom.sessions.size, 2);
  assert.equal(custom.sessions.has("c-0"), false);
});

test("TurnTracker: 每会话消息最多 8 条，超出丢最旧", () => {
  const tracker = new TurnTracker();
  for (let index = 0; index < 12; index += 1) {
    emitAutoMessage(tracker, "s1", `m${index}`, { seq: index + 1 });
  }
  assert.deepEqual(tracker.entries("s1").messages, ["m4", "m5", "m6", "m7", "m8", "m9", "m10", "m11"]);
});

test("TurnTracker: 单条文本截断到 16000 字符并保留省略号", () => {
  const tracker = new TurnTracker();
  emitAutoMessage(tracker, "s1", "长".repeat(20_000), { seq: 1 });
  const [text] = tracker.entries("s1").messages;
  assert.equal(text.length, 16000);
  assert.equal(text.slice(-1), "…");
  assert.equal(text.slice(0, -1).includes("…"), false);
  // 恰好 4000 字符不截断；4001 才截断。
  const exact = "a".repeat(16000);
  emitAutoMessage(tracker, "s2", exact, { seq: 2 });
  assert.equal(tracker.entries("s2").messages[0], exact);
  emitAutoMessage(tracker, "s3", `${"a".repeat(16000)}b`, { seq: 3 });
  assert.equal(tracker.entries("s3").messages[0].length, 16000);
});

test("TurnTracker: 会话消息总字符上限 48000，超出从最旧丢", () => {
  const tracker = new TurnTracker();
  for (let index = 0; index < 4; index += 1) {
    emitAutoMessage(tracker, "s1", `${String(index).padStart(2, "0")}${"x".repeat(13998)}`, { seq: index + 1 });
  }
  const { messages } = tracker.entries("s1");
  const total = messages.reduce((sum, text) => sum + text.length, 0);
  assert.equal(messages.length, 3);
  assert.ok(total <= 48000, `total=${total}`);
  assert.equal(total, 42000);
  assert.ok(messages[0].startsWith("01"), "应丢到最旧，保留 01..03");
  assert.ok(messages[2].startsWith("03"));
});

test("TurnTracker: 文本/消息被裁掉后 usage 与 actualModel 仍累计", () => {
  const tracker = new TurnTracker();
  for (let index = 0; index < 5; index += 1) {
    emitAutoMessage(tracker, "s1", "y".repeat(4000), {
      seq: index + 1,
      usage: { inputTokens: 5, outputTokens: 2, cached_tokens: 1 },
      source: { provider: "p", model: "m" },
    });
  }
  const snapshot = tracker.snapshot("s1");
  assert.deepEqual(snapshot.usage, { input: 25, output: 10, cached: 5 });
  assert.deepEqual(snapshot.actualModel, { provider: "p", model: "m" });
  assert.ok(tracker.entries("s1").messages.length <= 8);
  assert.ok(snapshot.allText.length <= 48013, `allText=${snapshot.allText.length}`);
});

test("TurnTracker: forget 删除会话条目，后续同名会话从零重新累计", () => {
  const tracker = new TurnTracker();
  emitAutoMessage(tracker, "s1", "before", {
    seq: 1,
    usage: { inputTokens: 10, outputTokens: 3, cached_tokens: 1 },
    source: { provider: "p", model: "m" },
  });
  assert.equal(tracker.sessions.has("s1"), true);
  assert.equal(tracker.forget("s1"), true);
  assert.equal(tracker.sessions.has("s1"), false);
  assert.equal(tracker.forget("s1"), false);
  assert.equal(tracker.forget(""), false);

  emitAutoMessage(tracker, "s1", "after", { seq: 2, usage: { inputTokens: 1, outputTokens: 0 } });
  const snapshot = tracker.snapshot("s1");
  assert.equal(snapshot.text, "after");
  assert.deepEqual(snapshot.usage, { input: 1, output: 0, cached: 0 });
});

test("NodeRunner: 完成路径先读出 usage/actualModel/stopReason，再 forget 会话", async (t) => {
  const { runner } = setup(t);
  const tracker = runner.tracker;
  assert.equal(tracker.limit, 32);
  const forgets = [];
  const originalForget = tracker.forget.bind(tracker);
  tracker.forget = (sessionId) => {
    const snapshot = sessionId && tracker.sessions.has(sessionId) ? tracker.snapshot(sessionId) : null;
    forgets.push({ sessionId, usage: snapshot?.usage || null, actualModel: snapshot?.actualModel || null });
    return originalForget(sessionId);
  };

  const outcome = await runner.execute({ campaign: makeCampaign(), node: makeNode() });
  assert.equal(outcome.status, "completed");
  assert.deepEqual(outcome.tokens, { input: 11, output: 7, cached: 2 });
  assert.equal(outcome.actualModel.provider, "observed-provider");
  assert.equal(outcome.actualModel.model, "observed-model");
  assert.equal(outcome.stopReason, "completed");
  assert.equal(tracker.sessions.has("s1"), false, "收尾后不应继续持有该会话文本");
  assert.deepEqual(forgets, [{
    sessionId: "s1",
    usage: { input: 11, output: 7, cached: 2 },
    actualModel: { provider: "observed-provider", model: "observed-model" },
  }]);
});

test("NodeRunner: 模型选择失败（失败路径）也会 forget 已知会话", async (t) => {
  const { runner } = setup(t, { host: { selectModelError: "denied" } });
  const tracker = runner.tracker;
  const forgets = [];
  const originalForget = tracker.forget.bind(tracker);
  tracker.forget = (sessionId) => {
    forgets.push(sessionId);
    return originalForget(sessionId);
  };
  const outcome = await runner.execute({ campaign: makeCampaign(), node: makeNode() });
  assert.equal(outcome.status, "failed");
  assert.equal(outcome.stopReason, "model_select_failed");
  assert.deepEqual(forgets, ["s1"]);
  assert.equal(tracker.sessions.has("s1"), false);
});

test("NodeRunner: 阈值催办不丢等待中的会话；显式 abort 后 forget", async (t) => {
  const clock = createClock();
  const { host, runner } = setup(t, { clock, host: { holdTurn: true } });
  const controller = new AbortController();
  const promise = runner.execute({ campaign: makeCampaign(), node: makeNode(), signal: controller.signal });
  await until(() => host.calls.prompt.some((call) => call.mode === "queue"), { label: "queue prompt" });
  assert.equal(runner.tracker.sessions.has("s1"), true, "等待回合期间会话应在 tracker 中");
  clock.advance(60_000);
  await until(() => host.calls.steer.length === 1, { label: "idle reminder" });
  assert.equal(runner.tracker.sessions.has("s1"), true, "催办不打断仍在跑的回合");
  controller.abort();
  const outcome = await promise;
  assert.equal(outcome.status, "cancelled");
  assert.equal(outcome.stopReason, "aborted");
  assert.deepEqual(outcome.tokens, { input: 0, output: 0, cached: 0 });
  assert.equal(runner.tracker.sessions.has("s1"), false);
});

test("TurnTracker: 单回合跨 8 条以上 assistant 消息保留完整文本（W21b envelope 解析）", () => {
  const tracker = new TurnTracker();
  const sid = "session-long-turn";
  tracker.mark(sid);
  const parts = [];
  for (let i = 0; i < 12; i += 1) {
    const text = `PART-${i}:` + "x".repeat(180);
    parts.push(text);
    tracker.observe({ id: sid }, {
      type: "assistant/message",
      seq: i + 1,
      data: { message: { content: [{ type: "text", text }] } },
    });
  }
  tracker.observe({ id: sid }, { type: "turn/end", seq: 13, data: { reason: { kind: "completed" } } });
  const snap = tracker.snapshot(sid, { seq: 0 });
  assert.match(snap.allText, /PART-0:/);
  assert.match(snap.allText, /PART-11:/);
  // 下个回合 mark 清空累计文本，避免跨回合把旧结果拼进来。
  tracker.mark(sid);
  tracker.observe({ id: sid }, {
    type: "assistant/message",
    seq: 14,
    data: { message: { content: [{ type: "text", text: "SECOND-TURN" }] } },
  });
  const second = tracker.snapshot(sid, { seq: 13 });
  assert.equal(second.allText.includes("PART-0:"), false);
  assert.match(second.allText, /SECOND-TURN/);
});

test("TurnTracker: 长消息回退路径仍保留前后消息（每会话预算 ≥ 3 条上限）", () => {
  const tracker = new TurnTracker();
  const long = "L".repeat(16000);
  emitAutoMessage(tracker, "s-long", long, { seq: 1 });
  emitAutoMessage(tracker, "s-long", "TAIL-MARK", { seq: 2 });
  // 不传 baseline：走 messages.join 回退路径，长消息不得把前后消息挤出窗口。
  const snap = tracker.snapshot("s-long");
  assert.match(snap.allText, /LLLL/);
  assert.match(snap.allText, /TAIL-MARK/);
  const entries = tracker.entries("s-long");
  assert.equal(entries.messages.length, 2);
  const total = entries.messages.reduce((sum, text) => sum + text.length, 0);
  assert.ok(total <= 48000, `total=${total}`);
});

test("NodeRunner.start: ctx.root 读取抛错也只降级事件订阅（桌面只读代理回归）", () => {
  const errors = [];
  const ctx = { on: () => () => {}, get: () => null };
  Object.defineProperty(ctx, "root", { get() { throw new Error("root getter denied"); } });
  const runner = new NodeRunner(ctx, { logger: (line) => errors.push(line) });
  assert.doesNotThrow(() => runner.start());
  assert.equal(runner.started, true);
  assert.ok(errors.some((line) => line.includes("ctx.root")), "应记录降级原因：" + errors.join(" / "));
});

test("NodeRunner.start: ctx.on/root.on 抛错只降级事件订阅，不把 runner 判死", () => {
  const errors = [];
  const runner = new NodeRunner({
    on() { throw new Error("bus-closed"); },
    root: { on() { throw new Error("root-closed"); } },
  }, { logger: (line) => errors.push(line) });
  assert.doesNotThrow(() => runner.start());
  assert.equal(runner.started, true);
  assert.equal(runner.listenerDisposers.length, 0);
  assert.ok(errors.some((line) => line.includes("ctx.on") || line.includes("children.on")));
  assert.ok(errors.some((line) => line.includes("root.on")));
});

// ---------------------------------------------------------------------------
// spec 0007 §1.5/§1.6/§3：执行体 mode、owner 存活前置、排队超时/abort、权限前置
// ---------------------------------------------------------------------------

test("modeUsed 未知值拒绝：invalid_mode 结构化失败，不建会话也不回显 modeUsed", async (t) => {
  const { host, runner } = setup(t);
  const outcome = await runner.execute({
    campaign: makeCampaign(),
    node: makeNode({ sessionMode: "process" }),
  });

  assert.equal(outcome.status, "failed");
  assert.equal(outcome.code, "invalid_mode");
  assert.equal(outcome.modeUsed, null, "未知 mode 不得被当成实际执行分支");
  assert.equal(outcome.expectedMode, "process");
  assert.equal(outcome.actualMode, null);
  assert.match(outcome.error, /^invalid_mode: /);
  assert.ok(outcome.fixHints.length > 0);
  assert.equal(runner.active, 0, "拒绝发生在拿槽位之前");
  assert.equal(host.calls.create.length, 0);
  assert.equal(host.calls.prompt.length, 0);
  assert.equal(host.calls.activate.length, 0);
});

test("modeUsed=inline（spec 0004 未实现）也是 invalid_mode，不静默落成 session", async (t) => {
  const { host, runner } = setup(t);
  const outcome = await runner.execute({
    campaign: makeCampaign(),
    node: makeNode({ sessionMode: "inline" }),
  });

  assert.equal(outcome.status, "failed");
  assert.equal(outcome.code, "invalid_mode");
  assert.equal(outcome.modeUsed, null);
  assert.equal(outcome.actualMode, null);
  assert.ok(outcome.fixHints.some((hint) => hint.includes("0004")), "要说明 inline 属于下一波");
  assert.equal(host.calls.create.length, 0);
  assert.equal(host.calls.activate.length, 0);
});

test("modeUsed 由实际分支决定：policy.nodeMode=subagent 时不再回显 node 上的空值", async (t) => {
  const { host, runner } = setup(t, { host: { subagents: true } });
  const outcome = await runner.execute({
    campaign: makeCampaign({ policy: { nodeMode: "subagent" } }),
    node: makeNode(),
  });

  assert.equal(outcome.status, "completed");
  assert.equal(outcome.modeUsed, "subagent");
  assert.equal(outcome.actualMode, "subagent");
  assert.equal(outcome.expectedMode, "subagent");
  assert.equal(host.calls.activate.length, 1);
  assert.equal(host.calls.create.length, 0);
});

test("session 分支成功：modeUsed/actualMode/expectedMode 都是 session", async (t) => {
  const { host, runner } = setup(t);
  const outcome = await runner.execute({ campaign: makeCampaign(), node: makeNode() });

  assert.equal(outcome.status, "completed");
  assert.equal(outcome.modeUsed, "session");
  assert.equal(outcome.actualMode, "session");
  assert.equal(outcome.expectedMode, "session");
  assert.equal(host.calls.create.length, 1);
});

test("subagent 阈值催办后仍 running：actualMode 仍是实际尝试的 subagent，显式 abort 才收尾", async (t) => {
  const clock = createClock();
  const { host, runner } = setup(t, {
    clock,
    host: { subagents: true, subagentHoldResult: true },
  });
  const controller = new AbortController();
  const promise = runner.execute({
    campaign: makeCampaign({ policy: { timeoutMs: 5_000 } }),
    node: makeNode({ sessionMode: "subagent" }),
    signal: controller.signal,
  });
  await until(() => host.calls.activate.length === 1, { label: "activation" });
  let settled = false;
  promise.then(() => { settled = true; });
  clock.advance(5_000);
  await until(() => host.calls.steer.length === 1, { label: "subagent idle reminder" });
  assert.equal(settled, false, "阈值只催办，不结算");
  controller.abort();
  const outcome = await promise;

  assert.equal(outcome.status, "cancelled");
  assert.equal(outcome.stopReason, "aborted");
  assert.equal(outcome.modeUsed, "subagent");
  assert.equal(outcome.actualMode, "subagent");
  assert.equal(outcome.expectedMode, "subagent");
});

test("owner 失活：派发前 owner_unavailable，不启动 activation、不盲重试", async (t) => {
  const { host, runner } = setup(t, { host: { subagents: true, parentAgent: null } });
  const outcome = await runner.execute({
    campaign: makeCampaign(),
    node: makeNode({ sessionMode: "subagent" }),
  });

  assert.equal(outcome.status, "failed");
  assert.equal(outcome.code, "owner_unavailable");
  assert.match(outcome.error, /^owner_unavailable: /);
  assert.ok(outcome.fixHints.includes("重新绑定监工会话或重建 campaign"));
  assert.equal(outcome.actualMode, "subagent");
  assert.equal(outcome.retryable, false);
  assert.equal(outcome.fatal, true);
  assert.equal(host.calls.activate.length, 0);
  assert.equal(host.calls.create.length, 0);
});

test("owner.sessionId 命中父会话（与 agent.id 分离）时 subagent 能解析父会话", async (t) => {
  const { host, runner } = setup(t, {
    host: {
      subagents: true,
      parentAgent: null,
      parentAgentBySession: { "sess-owner": { id: "agent-owner" } },
    },
  });
  const outcome = await runner.execute({
    campaign: makeCampaign({ owner: { sessionId: "sess-owner", agentName: "lead" } }),
    node: makeNode({ sessionMode: "subagent" }),
  });

  assert.equal(outcome.status, "completed");
  assert.equal(outcome.modeUsed, "subagent");
  assert.equal(host.calls.activate.length, 1);
  assert.equal(host.calls.activate[0].parent.id, "agent-owner");
});

test("owner 只记 agent.id 时不再猜父会话：owner_unavailable", async (t) => {
  const { host, runner } = setup(t, {
    host: {
      subagents: true,
      parentAgent: null,
      parentAgentBySession: { "sess-owner": { id: "agent-owner" } },
    },
  });
  const outcome = await runner.execute({
    campaign: makeCampaign({ owner: { sessionId: "agent-owner" } }),
    node: makeNode({ sessionMode: "subagent" }),
  });

  assert.equal(outcome.status, "failed");
  assert.equal(outcome.code, "owner_unavailable");
  assert.equal(host.calls.activate.length, 0);
});

test("acquireSlot：排队超时返回 queue_timeout，并从等待队列移除（不占槽位）", async () => {
  const clock = createClock();
  const runner = new NodeRunner({ on: () => () => {} }, { config: { maxActiveSessions: 1, clock } });
  const first = await runner.acquireSlot();
  assert.deepEqual(first, { ok: true, waited: false });

  const pending = runner.acquireSlot({ queueTimeoutMs: 50 });
  assert.equal(runner.slotWaiters.length, 1);
  clock.advance(50);
  const result = await pending;
  assert.equal(result.ok, false);
  assert.equal(result.code, "queue_timeout");
  assert.match(result.reason, /50ms/);
  assert.ok(result.fixHints.some((hint) => hint.includes("容量")));
  assert.equal(runner.slotWaiters.length, 0);
  assert.equal(runner.active, 1, "超时只结束排队，不动已占用的槽位");
  runner.releaseSlot();
  assert.equal(runner.active, 0);
  await runner.dispose();
});

test("acquireSlot：排队 abort 也产生 aborted 结果，不静默丢 waiter", async () => {
  const runner = new NodeRunner({ on: () => () => {} }, { config: { maxActiveSessions: 1 } });
  await runner.acquireSlot();
  const controller = new AbortController();
  const pending = runner.acquireSlot({ signal: controller.signal });
  controller.abort();
  const result = await pending;

  assert.equal(result.ok, false);
  assert.equal(result.code, "aborted");
  assert.ok(Array.isArray(result.fixHints) && result.fixHints.length > 0);
  assert.equal(runner.slotWaiters.length, 0);
  await runner.dispose();
});

test("execute：槽位占满时排队超时返回 failed/queue_timeout，不建会话", async (t) => {
  const clock = createClock();
  const { host, runner } = setup(t, {
    clock,
    runner: { config: { nodeTimeoutMs: 60_000, maxActiveSessions: 1 } },
  });
  await runner.acquireSlot();
  const pending = runner.execute({
    campaign: makeCampaign({ policy: { queueTimeoutMs: 25 } }),
    node: makeNode(),
  });
  clock.advance(25);
  const outcome = await pending;

  assert.equal(outcome.status, "failed");
  assert.equal(outcome.code, "queue_timeout");
  assert.equal(outcome.sessionId, null);
  assert.equal(outcome.actualMode, null);
  assert.equal(outcome.modeUsed, null);
  assert.ok(outcome.fixHints.length > 0);
  assert.equal(host.calls.create.length, 0);
  assert.equal(host.calls.prompt.length, 0);
});

test("execute：排队期间 abort 返回 cancelled/aborted，不静默丢结果", async (t) => {
  const { host, runner } = setup(t, {
    runner: { config: { nodeTimeoutMs: 60_000, maxActiveSessions: 1 } },
  });
  await runner.acquireSlot();
  const controller = new AbortController();
  const pending = runner.execute({ campaign: makeCampaign(), node: makeNode(), signal: controller.signal });
  controller.abort();
  const outcome = await pending;

  assert.equal(outcome.status, "cancelled");
  assert.equal(outcome.code, "aborted");
  assert.equal(outcome.actualMode, null);
  assert.equal(host.calls.create.length, 0);
});

test("subagent 权限后置：DSH 0.4 activation 不携带权限字段，激活后 set+current 落地并标记窗口", async (t) => {
  const { host, runner } = setup(t, {
    hostFactory: permissionHost,
    host: { subagents: true },
  });
  const outcome = await runner.execute({
    campaign: makeCampaign({ stage: "S1" }),
    node: makeNode({ sessionMode: "subagent", permission: "workspace" }),
  });

  assert.equal(outcome.status, "completed");
  assert.equal(outcome.permissionPreApplied, undefined);
  assert.equal(outcome.runnerPermissionDeferred.permission, "workspace");
  assert.equal(outcome.runnerPermissionDeferred.presetName, "workspace-write");
  const spec = host.calls.activate[0];
  assert.equal("request" in spec, false, "DSH 0.4 只发平铺激活参数");
  assert.equal(spec.agentOptions?.permissionPreset, undefined, "activation 不传权限预设");
  assert.equal(spec.agentOptions?.approvalPolicy, undefined, "activation 不传审批策略");
  assert.ok(host.calls.set.some((call) => call.preset === "workspace-write"), "激活后经 permissionPresets.set 落地");
  assert.equal(outcome.permissionEvidence.presetName, "workspace-write");
});

test("subagent 权限后置窗口显式标记 runnerPermissionDeferred（不静默）", async (t) => {
  const { runner } = setup(t, { host: { subagents: true } });
  const outcome = await runner.execute({
    campaign: makeCampaign({ stage: "S1" }),
    node: makeNode({ sessionMode: "subagent" }),
  });

  assert.equal(outcome.status, "completed");
  assert.deepEqual(outcome.runnerPermissionDeferred, {
    reason: "activation_has_no_permission_param",
    permission: "readonly",
    presetName: "read-only",
    at: outcome.runnerPermissionDeferred.at,
  });
  assert.match(outcome.runnerPermissionDeferred.at, /^\d{4}-\d{2}-\d{2}T/);
});

test("campaign 要求权限先于启动但宿主不支持：permission_before_start_unsupported，不启动子代理", async (t) => {
  const { host, runner } = setup(t, { host: { subagents: true } });
  const outcome = await runner.execute({
    campaign: makeCampaign({ stage: "S1", policy: { permissionBeforeStart: "strict" } }),
    node: makeNode({ sessionMode: "subagent" }),
  });

  assert.equal(outcome.status, "failed");
  assert.equal(outcome.code, "permission_before_start_unsupported");
  assert.equal(outcome.actualMode, "subagent");
  assert.ok(outcome.fixHints.length > 0);
  assert.equal(host.calls.activate.length, 0);
  assert.equal(host.calls.create.length, 0);
});

test("resolveExecutionMode: 无 sessionController 且有 subagents 时 session→subagent 降级（W51）", () => {
  const caps = {
    sessionController: { available: false, create: false, prompt: false },
    subagents: { available: true, startActivation: true },
  };
  assert.deepEqual(resolveExecutionMode(caps, { mode: "session" }), {
    mode: "subagent",
    fallbackReason: "session_controller_unavailable",
  });
});

test("resolveExecutionMode: 宿主服务齐全时保持 session，不静默降级（W51）", () => {
  const caps = {
    sessionController: { available: true, create: true, prompt: true },
    subagents: { available: true, startActivation: true },
  };
  assert.deepEqual(resolveExecutionMode(caps, { mode: "session" }), { mode: "session", fallbackReason: null });
});

test("resolveExecutionMode: 无 subagents 时不降级（交给只读闸门 fail-closed）（W51）", () => {
  const caps = {
    sessionController: { available: false, create: false, prompt: false },
    subagents: { available: false, startActivation: false },
  };
  assert.deepEqual(resolveExecutionMode(caps, { mode: "session" }), {
    mode: "session",
    fallbackReason: null,
  });
});

test("DSH 0.4 subagent activation：只发一次平铺 spec，失败不重试 request 包装", async (t) => {
  const { host, runner } = setup(t, {
    host: { subagents: true, subagentStartError: "activation refused by host" },
  });
  const outcome = await runner.execute({
    campaign: makeCampaign({ policy: { nodeMode: "subagent" } }),
    node: makeNode(),
  });
  assert.equal(outcome.status, "failed");
  assert.equal(host.calls.activate.length, 1, "业务失败原样抛出，不做旧 request 包装重试");
  assert.equal("request" in host.calls.activate[0], false);
  assert.ok(host.calls.activate[0].parent, "平铺 spec 直接带 parent");
  assert.ok(host.calls.activate[0].prompt, "平铺 spec 直接带 prompt");
});
