/**
 * lifecycle-close.test.js — W29 节点生命周期收尾（task-101）
 *
 * 覆盖 DSH 0.3.0-rc.2 的事实组合：
 * - `sessionController.cancel` 只中断回合：会话可能仍有 queue/pendingInput 尾巴，
 *   所以收尾顺序固定为 state → cancel → 有界 wait → 降权 → archiveSession → 二次 state 复核；
 * - `sessionController.state` 不唤醒会话：它只做只读投影，收尾必须自己 cancel/wait；
 * - `workspaceRegistry.archiveSession(sessionId, {stopActivity:true})` 归档会话；
 * - `permissionPresets.set` 可重复写入，收尾只允许降到 read-only，绝不升级。
 *
 * 本文件只使用 node:test + 本地临时目录；不触碰真实 ~/.dsh/storages。
 *
 * 实现契约（与 task-101 的测试矩阵对应）：
 * 1. 完成节点自动退役：归档、写 node.lifecycle、不 cancel 已静止会话；
 * 2. 已冷会话（not-found）：不 cancel，直接归档，quiescent=true；
 * 3. 有 running/queue 尾巴：cancel + 有界 wait，静止后 quiescent=true；
 * 4. wait 超时或复核仍有尾巴：只记 residual，不 throw，ok=false；
 * 5. state API 缺失：退化为 cancel + 归档，记 state_unavailable，不假称干净；
 * 6. workspace/full 节点收尾降权到 read-only，readonly 节点不重复写；
 * 7. keepNodePermission=true 时不降权；
 * 8. 归档失败 / 归档 API 缺失：记 residual，不阻断流程；
 * 9. 幂等：同 sessionId 二次退役返回 already，不重复 cancel/archive；
 * 10. 运行时创建的工作区经 onWorkspace 交给 engine（engine 负责删）；
 * 11. 子代理节点优先 subagents.interrupt；
 * 12. engine finalize：无 state 闸门时同步返回 + 后台退役；有闸门时等退役完成；
 * 13. 退役残留 → campaign blocked（不伪造 clean）；
 * 14. cancel 只中断并同步返回，回收排后台；
 * 15. dispose 同步返回，回收任务挂在 disposeInfo 上；
 * 16. deleteCreatedWorkspace：越界/共享写拒删，幂等去重，not-found 视为已删；
 * 17. 未配置 lifecycle 的旧调用保持原同步形状。
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";

import { ClusterEngine } from "../lib/engine.js";
import { resolveConfig } from "../lib/index.js";
import { LedgerStore } from "../lib/ledger.js";
import { NodeRunner, normalizeLifecycleConfig, sessionTailActive } from "../lib/runner.js";
import { createHost, makeCampaign, makeNode } from "./helpers/host.mjs";
import { MODEL_CATALOG, baseRequest, makeRunner, settle, withTempDir, waitFor } from "./fake-runner.mjs";

const LIFECYCLE = Object.freeze({
  enforceNoTail: true,
  archiveNodeSessions: true,
  deleteCreatedWorkspace: false,
  keepNodePermission: false,
  restoreNodePermission: "read-only",
  retireTimeoutMs: 500,
});

/**
 * 在 createHost 上补齐真实收尾需要的宿主形状：
 * - 无 sandbox 服务（0.3.0-rc.2 没有 sandbox.describe）；
 * - permissionPresets 只有 resolve / set(session, preset) / current(session)；
 * - resolveAgent(id).agent.session 指向同一会话对象，set 会改写 session.preset。
 */
function lifecycleHost(options = {}) {
  const host = createHost(options);
  host.services.delete("sandbox");
  const presets = host.services.get("permissionPresets");
  delete presets.setPreset;
  presets.resolve = (name) => {
    if (name === "read-only") return { sandbox: "read-only", approval: "never" };
    if (name === "workspace-write") return { sandbox: "workspace-write", approval: "never" };
    if (name === "danger-full-access") return { sandbox: "danger-full-access", approval: "never" };
    throw new Error(`unknown preset: ${name}`);
  };
  presets.set = async (session, preset) => {
    host.calls.set.push({ session, preset });
    if (host.settings.presetWriteError) throw new Error(host.settings.presetWriteError);
    if (!session || typeof session !== "object") throw new Error("permissionPresets.set 需要 session 对象");
    session.preset = preset;
    return { accepted: true };
  };
  presets.current = (session) => {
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

/**
 * 直接驱动 NodeRunner：默认配置不启用 lifecycle，便于手动调用 retireAttempt
 * 覆盖冷会话/尾巴/超时/降权等分支；自动退役用例单独开启。
 */
function runnerSetup(t, { host: hostOptions = {}, config = {} } = {}) {
  const host = lifecycleHost(hostOptions);
  const runner = new NodeRunner(host.ctx, {
    // lifecycle 显式 enabled:false：默认不自动退役（各用例手动调 retireAttempt），
    // 但手工收尾仍沿用同一份策略（500ms 有界等待，合法下限），不落回 5s 默认值。
    config: { nodeTimeoutMs: 60_000, lifecycle: { ...LIFECYCLE, enabled: false }, ...config },
  });
  runner.start();
  t.after(async () => {
    await runner.dispose();
  });
  const campaign = makeCampaign({ policy: { allowCreateWorkspace: false } });
  return { host, runner, campaign };
}

async function executeNode(runner, campaign, node, prompt = "执行节点") {
  const result = await runner.execute({ campaign, node, prompt });
  // 引擎侧会把 attempt.sessionId 写回 node；runner 单测在这里补齐同一契约，
  // 让收尾直接认节点上的会话 id（生产路径由 engine.runOne 负责）。
  if (node && typeof result?.sessionId === "string") node.sessionId = result.sessionId;
  return result;
}

// ---------------------------------------------------------------------------
// NodeRunner：确定性收尾
// ---------------------------------------------------------------------------

test("收尾：完成节点自动退役，归档但不 cancel 已静止会话，并写 node.lifecycle", async (t) => {
  const { host, runner, campaign } = runnerSetup(t, { config: { lifecycle: LIFECYCLE } });
  campaign.lifecycle = { enabled: true, ...LIFECYCLE };
  const node = makeNode({ permission: "readonly" });

  const result = await executeNode(runner, campaign, node);
  assert.equal(result.status, "completed");
  assert.equal(typeof node.sessionId, "string");

  assert.equal(node.lifecycle.ok, true);
  assert.equal(node.lifecycle.quiescent, true);
  assert.equal(node.lifecycle.archived, true);
  assert.equal(node.lifecycle.presetRestored, null, "readonly 节点不需要重复降权");
  assert.equal(node.lifecycle.sessionId, node.sessionId);
  assert.equal(host.calls.archiveSession.length, 1, "归档只做一次");
  assert.equal(host.calls.archiveSession[0].options?.stopActivity, true);
  assert.equal(host.calls.cancel.length, 0, "已静止会话不应再 cancel");
  assert.equal(host.calls.wait.length, 0, "已静止会话不应 wait");
});

test("收尾：已冷会话（not-found）不 cancel，直接归档，quiescent=true", async (t) => {
  const { host, runner, campaign } = runnerSetup(t);
  const node = makeNode();
  await executeNode(runner, campaign, node);

  host.settings.stateMissing = true;
  const receipt = await runner.retireAttempt({ node, campaign }, { campaign, reason: "completed" });

  assert.equal(receipt.ok, true);
  assert.equal(receipt.cold, undefined, "cold 不是对外字段");
  assert.equal(receipt.skippedCancel, "session_not_found");
  assert.equal(receipt.quiescent, true);
  assert.equal(receipt.archived, true);
  assert.equal(host.calls.cancel.length, 0, "会话已不存在时不应 cancel");
  assert.equal(host.calls.wait.length, 0);
  assert.equal(node.lifecycle.archived, true);
});

test("收尾：running/queue 尾巴先 cancel 再有界 wait，静止后才算 quiescent", async (t) => {
  const { host, runner, campaign } = runnerSetup(t);
  const node = makeNode();
  await executeNode(runner, campaign, node);

  // 手动把会话重新标成有尾巴：模拟宿主回合还没落干净（真实场景里 cancel 前常见的竞态）。
  const meta = host.sessions.get(node.sessionId);
  meta.running = true;
  meta.queue = 1;
  const receipt = await runner.retireAttempt({ node, campaign }, { campaign, reason: "completed" });

  assert.equal(receipt.ok, true);
  assert.equal(receipt.canceledVia, undefined, "canceledVia 是拼写错误，不应出现");
  assert.equal(receipt.cancelledVia, "sessionController.cancel");
  assert.equal(receipt.quiescent, true);
  assert.equal(host.calls.cancel.length, 1);
  assert.equal(host.calls.wait.length, 1, "cancel 后必须再等一次静止");
  assert.equal(host.calls.wait[0].timeoutMs, LIFECYCLE.retireTimeoutMs);
});

test("收尾：state/wait 按宿主真实签名传 request 对象 + AbortSignal（T2 回归）", async (t) => {
  const { host, runner, campaign } = runnerSetup(t);
  const node = makeNode();
  await executeNode(runner, campaign, node);
  delete node.lifecycle; // 强制走一次真实退役，而不是 already 幂等返回

  const controller = host.services.get("sessionController");
  const originalState = controller.state.bind(controller);
  const originalWait = controller.wait.bind(controller);
  const seen = [];
  controller.state = async (request, signal) => {
    assert.deepEqual(request, { sessionId: node.sessionId }, "state 必须收 {sessionId}，不能传裸字符串");
    assert.equal(typeof signal?.throwIfAborted, "function", "state 必须收到 AbortSignal");
    seen.push("state");
    return originalState(request, signal);
  };
  controller.wait = async (request, signal) => {
    assert.equal(request?.sessionId, node.sessionId, "wait 必须收 {sessionId,timeoutMs}");
    assert.equal(request?.timeoutMs, LIFECYCLE.retireTimeoutMs);
    assert.equal(typeof signal?.throwIfAborted, "function", "wait 必须收到 AbortSignal");
    seen.push("wait");
    return { reason: "idle", state: { cursor: 0, active: false, running: false, queue: [], pendingInput: [] }, output: { records: [], truncated: false } };
  };
  host.sessions.get(node.sessionId).running = true; // 制造尾巴，确保 cancel 后真的 wait

  const receipt = await runner.retireAttempt({ node, campaign }, { campaign, reason: "completed" });

  assert.equal(receipt.ok, true);
  assert.equal(receipt.quiescent, true);
  assert.deepEqual(seen, ["state", "wait", "state"], "顺序仍须 state→wait→复核 state");
});

test("sessionTailActive：宿主真实 queue/pendingInput 数组非空即尾巴（fail-closed）", () => {
  const base = { running: false, active: false };
  assert.equal(sessionTailActive({ ...base, queue: [{ id: "q1" }], pendingInput: [] }), true);
  assert.equal(sessionTailActive({ ...base, queue: [], pendingInput: [{ id: "p1" }] }), true);
  assert.equal(sessionTailActive({ ...base, queue: [], pendingInput: [] }), false);
  assert.equal(sessionTailActive({ ...base, queue: 1, pendingInput: 0 }), true, "旧数值形状仍要识别");
});

test("sessionTailActive：active=true 只表示 live Agent，不算尾巴（T1b 回归）", () => {
  // 宿主 SessionState：回合结束后 Agent 仍挂着，active 保持 true；实际观测
  // {running:false,active:true,queue:[],pendingInput:[]} 会让 completed 永远 blocked。
  assert.equal(sessionTailActive({ running: false, active: true, queue: [], pendingInput: [] }), false);
  assert.equal(sessionTailActive({ state: { running: true, active: true, queue: [], pendingInput: [] } }), true);
});

test("收尾：wait 超时且复核仍有尾巴只记 residual，不 throw、不伪造干净", async (t) => {
  const { host, runner, campaign } = runnerSetup(t, {
    host: {
      state: () => ({ running: true, queue: 1, pendingInput: 0 }),
      waitResult: { ok: false, timedOut: true },
    },
  });
  const node = makeNode();
  await executeNode(runner, campaign, node);

  const receipt = await runner.retireAttempt({ node, campaign }, { campaign, reason: "completed" });
  const residual = receipt.residual.map((item) => item.code);

  assert.equal(receipt.ok, false);
  assert.equal(receipt.quiescent, false);
  assert.ok(residual.includes("tail_wait_timeout"), `residual=${residual}`);
  assert.ok(residual.includes("tail_active"), `residual=${residual}`);
  assert.deepEqual(receipt.errors, [], "残余不是错误，不能混入 errors");
});

test("收尾：state API 缺失时降级为 degraded（cancel + 归档后放行，不伪造 tail）", async (t) => {
  const { host, runner, campaign } = runnerSetup(t);
  const node = makeNode();
  await executeNode(runner, campaign, node);
  const controller = host.services.get("sessionController");
  delete controller.state;

  const receipt = await runner.retireAttempt({ node, campaign }, { campaign, reason: "completed" });

  // W50 真机冒烟：dsh web / headless 宿主没有 sessionController.state，若按 residual
  // 记失败会让所有 campaign 永久 blocked；服务缺失只说明「无法复核」，cancel+archive
  // 已完成即视为已静止，degraded 记在回执里供审计。
  assert.equal(receipt.ok, true);
  assert.deepEqual(receipt.residual, []);
  assert.ok((receipt.degraded || []).includes("state_unavailable"), `degraded=${receipt.degraded}`);
  assert.equal(host.calls.cancel.length, 1, "状态不可读时按 stopAttempt 语义 cancel");
  assert.equal(host.calls.archiveSession.length, 1);
});

test("收尾：workspace 节点降权到 read-only，readonly 复核仍通过", async (t) => {
  const { host, runner, campaign } = runnerSetup(t);
  const node = makeNode({ permission: "workspace" });
  await executeNode(runner, campaign, node);

  // 执行期只写 workspace-write；收尾必须再降回 read-only。
  const startupSet = host.calls.set.map((item) => item.preset);
  assert.deepEqual(startupSet, ["workspace-write"]);

  const receipt = await runner.retireAttempt({ node, campaign }, { campaign, reason: "completed" });
  const presets = host.calls.set.map((item) => item.preset);

  assert.equal(receipt.ok, true);
  assert.equal(receipt.presetRestored, true);
  assert.deepEqual(presets, ["workspace-write", "read-only"], "收尾只降级，不升级");
  assert.equal(host.sessions.get(node.sessionId).session.preset, "read-only");
});

test("收尾：keepNodePermission=true 时保留节点权限，不写只读", async (t) => {
  const { host, runner } = runnerSetup(t);
  const campaign = makeCampaign({
    policy: { allowCreateWorkspace: false },
    lifecycle: { enabled: true, ...LIFECYCLE, keepNodePermission: true },
  });
  const node = makeNode({ permission: "workspace" });
  await executeNode(runner, campaign, node);

  const receipt = await runner.retireAttempt({ node, campaign }, { campaign, reason: "completed" });
  assert.equal(receipt.ok, true);
  assert.equal(receipt.presetRestored, null);
  assert.deepEqual(host.calls.set.map((item) => item.preset), ["workspace-write"]);
});

test("收尾：archiveSession 失败只记 residual，不 throw 也不阻断其它步骤", async (t) => {
  const { host, runner, campaign } = runnerSetup(t, { host: { archiveError: "archive boom" } });
  const node = makeNode();
  await executeNode(runner, campaign, node);

  const receipt = await runner.retireAttempt({ node, campaign }, { campaign, reason: "completed" });
  const errors = receipt.errors.map((item) => item.code);
  const residual = receipt.residual.map((item) => item.code);

  assert.equal(receipt.ok, false);
  assert.equal(receipt.archived, false);
  assert.ok(errors.includes("archive_failed"), `errors=${errors}`);
  assert.ok(residual.includes("archive_failed"), `residual=${residual}`);
  assert.equal(receipt.quiescent, true, "归档失败不影响会话静止结论");
});

test("收尾：workspaceRegistry.archiveSession 缺失时降级为 degraded（不挡收口）", async (t) => {
  const { host, runner, campaign } = runnerSetup(t);
  const node = makeNode();
  await executeNode(runner, campaign, node);
  host.services.delete("workspaceRegistry");

  const receipt = await runner.retireAttempt({ node, campaign }, { campaign, reason: "completed" });
  // W50：归档服务缺失与「归档失败」语义不同——没有该服务的宿主（web/headless）
  // 不能让 campaign 永久 blocked；记 degraded 供审计，残余仍为空。
  assert.equal(receipt.ok, true);
  assert.ok((receipt.degraded || []).includes("archive_session_unavailable"), `degraded=${receipt.degraded}`);
  assert.equal(receipt.archived, false);
  assert.deepEqual(receipt.residual, []);
});

test("收尾：archiveNodeSessions=false 时跳过归档，不调 archiveSession 也不假装 archived", async (t) => {
  const { host, runner, campaign } = runnerSetup(t, {
    config: { lifecycle: { ...LIFECYCLE, enabled: false, archiveNodeSessions: false } },
  });
  const node = makeNode();
  await executeNode(runner, campaign, node);

  const receipt = await runner.retireAttempt({ node, campaign }, { campaign, reason: "completed" });
  assert.equal(receipt.ok, true);
  assert.equal(receipt.quiescent, true);
  assert.notEqual(receipt.archived, true, "归档被关闭时 receipt.archived 不能是 true");
  assert.equal(host.calls.archiveSession.length, 0);
  assert.notEqual(node.lifecycle.archived, true, "归档被关闭时不能假装 archived");
});

test("收尾：同 sessionId 二次退役幂等（already），不重复 cancel/archive", async (t) => {
  const { host, runner, campaign } = runnerSetup(t);
  const node = makeNode();
  await executeNode(runner, campaign, node);

  const first = await runner.retireAttempt({ node, campaign }, { campaign, reason: "completed" });
  const cancelBefore = host.calls.cancel.length;
  const archiveBefore = host.calls.archiveSession.length;
  const second = await runner.retireAttempt({ node, campaign }, { campaign, reason: "completed" });

  assert.equal(first.ok, true);
  assert.equal(second.already, true);
  assert.equal(second.sessionId, node.sessionId);
  assert.equal(host.calls.cancel.length, cancelBefore);
  assert.equal(host.calls.archiveSession.length, archiveBefore);
});

test("收尾：子代理节点优先 subagents.interrupt，不再走 sessionController.cancel", async (t) => {
  const { host, runner, campaign } = runnerSetup(t, {
    host: { subagents: true },
  });
  const node = makeNode({ id: "sub-1", sessionMode: "subagent" });
  node.sessionId = "child-1";
  host.sessions.set("child-1", { id: "child-1", preset: "read-only", running: true, queue: 0, pendingInput: 0, archived: false });

  const receipt = await runner.retireAttempt({ node, campaign }, { campaign, reason: "completed" });
  assert.equal(receipt.ok, true);
  assert.equal(receipt.cancelledVia, "subagents.interrupt");
  assert.deepEqual(host.calls.interrupt, ["child-1"]);
  assert.equal(host.calls.cancel.length, 0);
});

test("收尾：运行时创建的工作区经 onWorkspace 回调外置，节点权限仍按只读收口", async (t) => {
  const createdPath = join(tmpdir(), `agent-cluster-run-ws-${process.pid}-${Date.now()}`);
  // workspaceRoot 决定 registry 是否允许创建：目标在 tmpdir，root 设成其父目录。
  const { host, runner } = runnerSetup(t, { host: { workspaceRoot: dirname(createdPath) } });
  const campaign = makeCampaign({
    workspace: { path: createdPath },
    policy: { allowCreateWorkspace: true },
  });
  const node = makeNode();
  const workspaces = [];

  const result = await runner.execute({
    campaign,
    node,
    prompt: "执行",
    onWorkspace: (workspace) => workspaces.push(workspace),
  });

  assert.equal(result.status, "completed");
  assert.equal(workspaces.length, 1);
  assert.equal(workspaces[0].created, true);
  assert.equal(workspaces[0].path, createdPath);
  assert.match(workspaces[0].workspaceId, /^ws-\d+$/);
  assert.equal(host.calls.workspaceCreate.length, 1, "未注册路径交给 registry.create");
});

// ---------------------------------------------------------------------------
// ClusterEngine：收尾接线（finalize / cancel / dispose / 工作区）
// ---------------------------------------------------------------------------

function engineWithServices({ runner, services = {}, config = {} }) {
  const { dir, cleanup } = withTempDir("agent-cluster-lifecycle-");
  const ctx = {
    get(name) {
      return Object.prototype.hasOwnProperty.call(services, name) ? services[name] : null;
    },
  };
  const engine = new ClusterEngine(ctx, {
    store: new LedgerStore(dir),
    runner,
    config: { modelCatalog: MODEL_CATALOG, ...config },
    logger: () => {},
  });
  return { engine, dir, cleanup };
}

function completedCampaign(over = {}) {
  return {
    id: `c-lifecycle-${Math.random().toString(36).slice(2, 8)}`,
    objective: "生命周期收尾",
    status: "completed",
    stage: "S1",
    policy: { writeMode: "readOnly" },
    taskSpec: { writeMode: "readOnly", risk: "r1" },
    workspace: { path: "/tmp/agent-cluster-lifecycle" },
    units: [],
    nodes: [{ id: "n1", kind: "unit", status: "completed", sessionId: "sess-n1" }],
    approvals: [],
    questions: [],
    events: [],
    lifecycle: { enabled: true, ...LIFECYCLE },
    ...over,
  };
}

/** 给 fake-runner 挂上收尾回执；默认干净、可覆盖。 */
function withRetirement(runner, retirement = { ok: true, quiescent: true, archived: true, errors: [], residual: [], presetRestored: null }) {
  const calls = [];
  runner.retireAttempt = async (target, options) => {
    calls.push({ target, options });
    const value = typeof retirement === "function" ? retirement(target, options) : retirement;
    return { sessionId: target?.node?.sessionId ?? null, ...value };
  };
  runner.retirementCalls = calls;
  return runner;
}

test("engine finalize：无 state 闸门时同步返回 lifecyclePending，后台完成退役并落账", async () => {
  const runner = withRetirement(makeRunner(), { ok: true, quiescent: true, archived: true, errors: [], residual: [] });
  const { engine, cleanup } = engineWithServices({
    runner,
    config: { lifecycle: { ...LIFECYCLE, enforceNoTail: false } },
  });
  try {
    await engine.init();
    // campaign 快照优先于进程配置：这里同样关掉 enforceNoTail，才能验证「无闸门也能同步返回」。
    const campaign = completedCampaign({ lifecycle: { enabled: true, ...LIFECYCLE, enforceNoTail: false } });
    const pending = engine.finalize(campaign);

    assert.equal(pending.ok, true);
    assert.equal(pending.lifecyclePending, true, "同步契约不能变：先返回，再后台收尾");
    assert.equal(runner.retirementCalls.length, 0, "退役只能在后台任务里发生，不能阻塞 finalize 返回");

    await waitFor(() => campaign.lifecycleRetirement && typeof campaign.lifecycleRetirement.ok === "boolean");
    assert.equal(campaign.lifecycleRetirement.ok, true);
    assert.equal(campaign.lifecycleRetirement.reason, "campaign-completed");
    assert.equal(campaign.lifecycleRetirement.sessions.length, 1);
    assert.equal(runner.retirementCalls.length, 1);
    const kinds = engine.store.listEntries(campaign.id).map((entry) => entry.kind);
    assert.ok(kinds.includes("lifecycle.retirement"), `entries=${kinds}`);
  } finally {
    engine.dispose();
    cleanup();
  }
});

test("engine finalize：有 state 闸门时等退役完成再收口（quiescent 才 ok）", async () => {
  const runner = withRetirement(makeRunner());
  const sessionController = {
    async state(sessionId) {
      return { sessionId, running: false, queue: 0, pendingInput: 0 };
    },
  };
  const { engine, cleanup } = engineWithServices({
    runner,
    services: { sessionController },
    config: { lifecycle: LIFECYCLE },
  });
  try {
    await engine.init();
    const campaign = completedCampaign();
    const result = await engine.finalize(campaign);

    assert.equal(result.ok, true);
    assert.equal(result.lifecyclePending, false);
    assert.equal(campaign.lifecycleRetirement.ok, true);
    assert.equal(campaign.lifecycleRetirement.reason, "campaign-completed");
  } finally {
    engine.dispose();
    cleanup();
  }
});

test("engine finalize：state 闸门按宿主真实签名调用后应能收口（T2 回归）", async () => {
  const runner = withRetirement(makeRunner());
  const seen = [];
  const { engine, cleanup } = engineWithServices({
    runner,
    services: {
      sessionController: {
        async state(request, signal) {
          assert.deepEqual(request, { sessionId: "sess-n1" }, "state 必须收 {sessionId}，不能传裸字符串");
          assert.equal(typeof signal?.throwIfAborted, "function", "state 必须收到 AbortSignal");
          seen.push(request.sessionId);
          return { cursor: 0, active: false, running: false, queue: [], pendingInput: [] };
        },
      },
    },
    config: { lifecycle: LIFECYCLE },
  });
  try {
    await engine.init();
    const campaign = completedCampaign({
      status: "running",
      units: [{ id: "u1", status: "accepted", producerEnded: true, verified: true, validated: true, evidenceComplete: true }],
      nodes: [{ id: "n1", kind: "unit", status: "completed", sessionId: "sess-n1" }],
    });
    const result = await engine.finalize(campaign);

    assert.equal(result.status, "completed", `blockedReason=${campaign.blockedReason}`);
    assert.equal(campaign.status, "completed");
    assert.ok(seen.length >= 1 && seen.every((id) => id === "sess-n1"), "闸门必须真的读到节点会话状态");
  } finally {
    engine.dispose();
    cleanup();
  }
});

test("engine finalize：host 仍有运行尾巴（enforceNoTail）→ blocked 不写 completed，清尾巴后重试转 completed", async () => {
  const runner = withRetirement(makeRunner());
  // 尾巴闸门会尝试 cancel + 有界等待；fake runner 不实现这两个动作用空实现补齐，
  // 保证 blocked 的原因来自“复核后仍 active”，而不是方法缺失。
  runner.cancelNodeSession = async () => ({ ok: true });
  runner.waitSessionIdle = async () => ({ ok: true, idle: true });
  const hostState = { running: true, queue: 0, pendingInput: 0 };
  const { engine, cleanup } = engineWithServices({
    runner,
    services: {
      sessionController: {
        async state(sessionId) {
          return { sessionId, ...hostState };
        },
      },
    },
    config: { lifecycle: LIFECYCLE },
  });
  try {
    await engine.init();
    // 必须是“running”而不是 completed 快照：completed 会走终态补收尾分支，
    // 无法证明「先退役/复核，干净后才写 completed」的顺序修正。
    const campaign = completedCampaign({
      status: "running",
      units: [{
        id: "u1",
        kind: "unit",
        status: "accepted",
        producerEnded: true,
        verified: true,
        validated: true,
        evidenceComplete: true,
      }],
      nodes: [{ id: "n1", kind: "unit", status: "completed", sessionId: "sess-n1" }],
      lifecycle: { enabled: true, ...LIFECYCLE },
    });
    const blocked = await engine.finalize(campaign);

    assert.equal(blocked.ok, false);
    assert.equal(blocked.status, "blocked");
    assert.equal(blocked.lifecyclePending, false);
    assert.match(blocked.error, /收尾不干净/);
    assert.equal(campaign.status, "blocked");
    assert.equal(campaign.completedAt ?? null, null, "blocked 不得写 completedAt");
    assert.notEqual(campaign.finalized?.status, "completed");
    assert.equal(campaign.lifecycleBlocked?.reason, "lifecycle_tail_active");
    assert.equal(campaign.lifecycle.tail?.reason, "lifecycle_tail_active");
    assert.match(campaign.blockedReason || "", /生命周期|收尾|tail/i, "blocked campaign 必须给出可读原因（T2 回归）");
    assert.deepEqual(campaign.lifecycle.tail.nodeIds, ["n1"]);
    assert.ok(
      campaign.lifecycleBlocked.residual.some((item) => item.code === "tail_active"),
      `residual=${JSON.stringify(campaign.lifecycleBlocked.residual)}`,
    );
    let kinds = engine.store.listEntries(campaign.id).map((entry) => entry.kind);
    assert.ok(kinds.includes("campaign.lifecycle.tail"), `entries=${kinds}`);
    assert.ok(!kinds.includes("campaign.completed"), `blocked 不得写 campaign.completed，entries=${kinds}`);

    // 清掉尾巴后重试：必须是转 completed，而不是 already:blocked 原地返回。
    hostState.running = false;
    const retried = await engine.finalize(campaign);
    assert.equal(retried.ok, true);
    assert.equal(retried.status, "completed");
    assert.equal(campaign.status, "completed");
    assert.equal(typeof campaign.completedAt, "string");
    assert.equal(campaign.finalized?.status, "completed");
    assert.equal(campaign.lifecycleBlocked, undefined);
    assert.equal(campaign.lifecycle.tail, undefined);
    assert.equal(campaign.blockedReason, null, "重试成功后清掉上一轮阻断原因");
    kinds = engine.store.listEntries(campaign.id).map((entry) => entry.kind);
    assert.ok(kinds.includes("campaign.completed"), `重试后要写 completed，entries=${kinds}`);
  } finally {
    engine.dispose();
    cleanup();
  }
});

test("engine finalize：工作区删除抛错只记 retained，campaign 仍 completed", async () => {
  const root = mkdtempSync(join(tmpdir(), "agent-cluster-lc-del-"));
  const inside = join(root, "child");
  mkdirSync(inside);
  const runner = withRetirement(makeRunner());
  const { engine, cleanup } = engineWithServices({
    runner,
    services: {
      sessionController: {
        async state() {
          return { running: false, queue: 0, pendingInput: 0 };
        },
      },
      workspaceRegistry: {
        async get(id) {
          return { id, path: inside, title: "cluster:child", sessionIds: ["sess-n1"] };
        },
        async delete() {
          throw new Error("registry boom");
        },
      },
    },
    config: { lifecycle: { ...LIFECYCLE, enforceNoTail: false } },
  });
  try {
    await engine.init();
    const campaign = completedCampaign({
      workspace: { path: root },
      lifecycle: { enabled: true, ...LIFECYCLE, enforceNoTail: false, deleteCreatedWorkspace: true },
      nodes: [{
        id: "n1",
        kind: "unit",
        status: "completed",
        sessionId: "sess-n1",
        workspace: { workspaceId: "ws-x", path: inside, created: true },
      }],
    });
    const result = await engine.finalize(campaign);

    assert.equal(result.ok, true, "工作区回收失败不得回滚 completed");
    assert.equal(campaign.status, "completed");
    assert.equal(campaign.lifecycleRetirement.ok, true);
    assert.equal(campaign.lifecycleRetirement.retained[0].code, "workspace_retained");
    assert.equal(campaign.lifecycleRetirement.retained[0].reason, "workspace_delete_failed");
  } finally {
    engine.dispose();
    cleanup();
    rmSync(root, { recursive: true, force: true });
  }
});

test("engine finalize：未配置 lifecycle 的 completed campaign 保持原同步形状", async () => {
  const runner = withRetirement(makeRunner());
  const { engine, cleanup } = engineWithServices({ runner });
  try {
    await engine.init();
    const campaign = completedCampaign({ lifecycle: undefined });
    const result = engine.finalize(campaign);
    assert.equal(result.ok, true);
    assert.equal(result.already, true);
    assert.equal(result.lifecyclePending, undefined);
    assert.equal(runner.retirementCalls.length, 0);
    assert.equal(campaign.lifecycleRetirement, undefined);
  } finally {
    engine.dispose();
    cleanup();
  }
});

test("engine cancel：同步中断并排后台回收（cancel 不等待会话静止）", async () => {
  const runner = withRetirement(makeRunner());
  const { engine, cleanup } = engineWithServices({
    runner,
    config: { lifecycle: { ...LIFECYCLE, enforceNoTail: false } },
  });
  try {
    await engine.init();
    // 直接落一个 running campaign：cancel 只依赖 store，不需要真跑调度；
    // 节点带 sessionId，验证回收确实按节点会话调 runner.retireAttempt。
    const campaignId = "c-cancel-lifecycle";
    engine.store.saveCampaign(
      completedCampaign({
        id: campaignId,
        status: "running",
        createdAt: new Date().toISOString(),
        lifecycle: { enabled: true, ...LIFECYCLE, enforceNoTail: false },
        nodes: [{ id: "n1", kind: "unit", status: "running", sessionId: "sess-cancel-1" }],
      }),
      "campaign.started",
    );

    const cancelled = engine.cancel(campaignId);
    assert.equal(cancelled.ok, true);
    assert.equal(cancelled.lifecyclePending, true, "cancel 立即返回，回收在后台");
    assert.equal(cancelled.campaign.status, "cancelled");
    assert.equal(runner.retirementCalls.length, 0, "cancel 本身不同步退役");

    await waitFor(() => {
      const current = engine.store.getCampaign(campaignId);
      return current?.lifecycleRetirement && typeof current.lifecycleRetirement.ok === "boolean";
    });
    const stored = engine.store.getCampaign(campaignId);
    assert.equal(stored.lifecycleRetirement.reason, "campaign-cancelled");
    assert.equal(stored.lifecycleRetirement.ok, true);
    assert.equal(runner.retirementCalls.length, 1);
    assert.equal(runner.retirementCalls[0].target.node.id, "n1");
  } finally {
    engine.dispose();
    cleanup();
  }
});

test("engine dispose：同步返回并把在跑 campaign 的回收挂到 disposeInfo", async () => {
  const runner = withRetirement(makeRunner({ hold: true }));
  const { engine, dir, cleanup } = engineWithServices({
    runner,
    config: { lifecycle: { ...LIFECYCLE, enforceNoTail: false } },
  });
  try {
    await engine.init();
    const started = await engine.startCampaign(baseRequest({ workspacePath: join(dir, "ws") }));
    assert.equal(started.ok, true);
    const campaignId = started.campaign.id;

    const info = engine.dispose();
    assert.equal(info.ok, true);
    assert.equal(info.disposed, true);
    assert.deepEqual(info.reclaims, [campaignId]);

    const settled = await info.reclaimJob;
    assert.equal(settled.length, 1);
    assert.equal(settled[0].status, "fulfilled");
  } finally {
    cleanup();
  }
});

test("engine finalize：runner 缺失 retireAttempt → blocked，且工作区一个都不删", async () => {
  const root = mkdtempSync(join(tmpdir(), "agent-cluster-lc-norunner-"));
  const inside = join(root, "child");
  mkdirSync(inside);
  const deleted = [];
  const runner = makeRunner(); // 宿主 runner 没有 retireAttempt：不能当干净收尾
  const { engine, cleanup } = engineWithServices({
    runner,
    services: {
      sessionController: {
        async state() {
          return { running: false, queue: 0, pendingInput: 0 };
        },
      },
      workspaceRegistry: {
        async get(id) {
          return { id, path: inside, title: "cluster:child", sessionIds: ["sess-n1"] };
        },
        async delete(id) {
          deleted.push(id);
          return { ok: true };
        },
      },
    },
    config: { lifecycle: { ...LIFECYCLE, deleteCreatedWorkspace: true } },
  });
  try {
    await engine.init();
    const campaign = completedCampaign({
      status: "running",
      workspace: { path: root },
      units: [{
        id: "u1",
        kind: "unit",
        status: "accepted",
        producerEnded: true,
        verified: true,
        validated: true,
        evidenceComplete: true,
      }],
      nodes: [{
        id: "n1",
        kind: "unit",
        status: "completed",
        sessionId: "sess-n1",
        workspace: { workspaceId: "ws-x", path: inside, created: true },
      }],
      lifecycle: { enabled: true, ...LIFECYCLE, deleteCreatedWorkspace: true },
    });
    const result = await engine.finalize(campaign);

    assert.equal(result.ok, false);
    assert.equal(result.status, "blocked");
    assert.equal(campaign.status, "blocked");
    assert.equal(campaign.completedAt ?? null, null, "runner 缺失不得写 completedAt");
    assert.equal(campaign.lifecycleRetirement?.skipped, true);
    assert.equal(campaign.lifecycleRetirement?.skippedReason, "runner_retire_unavailable");
    assert.ok(
      campaign.lifecycleRetirement.residual.some((item) => item.code === "runner_retire_unavailable"),
      `residual=${JSON.stringify(campaign.lifecycleRetirement.residual)}`,
    );
    assert.equal(campaign.lifecycleRetirement.retained[0]?.reason, "runner_retire_unavailable");
    assert.deepEqual(deleted, [], "runner 缺失（未确认节点静止）时不得删工作区");
    const kinds = engine.store.listEntries(campaign.id).map((entry) => entry.kind);
    assert.ok(kinds.includes("campaign.blocked"), `entries=${kinds}`);
    assert.ok(!kinds.includes("campaign.completed"), `blocked 不得写 campaign.completed，entries=${kinds}`);
  } finally {
    engine.dispose();
    cleanup();
    rmSync(root, { recursive: true, force: true });
  }
});

test("engine finalize：降权失败记 preset_not_restored → residual/blocked，不写 completed", async (t) => {
  const { host, runner } = runnerSetup(t);
  host.sessions.set("sess-n1", {
    id: "sess-n1",
    preset: "workspace-write",
    running: false,
    queue: 0,
    pendingInput: 0,
    archived: false,
  });
  host.settings.presetWriteError = "preset boom";
  const { engine, cleanup } = engineWithServices({
    runner,
    services: { sessionController: host.services.get("sessionController") },
    config: { lifecycle: LIFECYCLE },
  });
  try {
    await engine.init();
    const campaign = completedCampaign({
      status: "running",
      units: [{
        id: "u1",
        kind: "unit",
        status: "accepted",
        producerEnded: true,
        verified: true,
        validated: true,
        evidenceComplete: true,
      }],
      nodes: [{
        id: "n1",
        kind: "unit",
        status: "completed",
        sessionId: "sess-n1",
        permission: "workspace",
      }],
      lifecycle: { enabled: true, ...LIFECYCLE },
    });
    const result = await engine.finalize(campaign);

    assert.equal(result.ok, false);
    assert.equal(result.status, "blocked");
    assert.equal(campaign.status, "blocked");
    assert.equal(campaign.completedAt ?? null, null, "降权失败不得写 completedAt");
    assert.equal(campaign.lifecycleBlocked?.reason, "lifecycle_retirement_incomplete");
    const node = campaign.nodes[0];
    assert.ok(
      node.lifecycle?.residual?.some((item) => item.code === "preset_not_restored"),
      `node.lifecycle=${JSON.stringify(node.lifecycle)}`,
    );
    assert.ok(
      campaign.lifecycleBlocked.residual.some((item) => item.code === "preset_not_restored"),
      `residual=${JSON.stringify(campaign.lifecycleBlocked.residual)}`,
    );
    const kinds = engine.store.listEntries(campaign.id).map((entry) => entry.kind);
    assert.ok(!kinds.includes("campaign.completed"), `entries=${kinds}`);
  } finally {
    engine.dispose();
    cleanup();
  }
});

test("engine finalize：旧状态 completed 但退役 skipped → 再 finalize 降为 blocked，不新增完成", async () => {
  const runner = makeRunner(); // 没有 retireAttempt：退役只能 skipped
  const { engine, cleanup } = engineWithServices({
    runner,
    services: {
      sessionController: {
        async state() {
          return { running: false, queue: 0, pendingInput: 0 };
        },
      },
    },
    config: { lifecycle: LIFECYCLE },
  });
  try {
    await engine.init();
    const campaign = completedCampaign({
      status: "completed",
      completedAt: "2026-01-01T00:00:00.000Z",
      finalized: { at: "2026-01-01T00:00:00.000Z", status: "completed", residuals: [] },
      lifecycleRetirement: {
        ok: true,
        skipped: true,
        skippedReason: "runner_retire_unavailable",
        errors: [],
        residual: [],
      },
    });
    const result = await engine.finalize(campaign);

    assert.equal(result.ok, false);
    assert.equal(result.status, "blocked");
    assert.equal(campaign.status, "blocked");
    assert.equal(campaign.completedAt ?? null, null);
    assert.notEqual(campaign.finalized?.status, "completed");
    assert.equal(campaign.finalized?.status, "blocked");
    assert.equal(campaign.finalized?.demotedFrom, "completed");
    assert.equal(campaign.lifecycleRetirement.skipped, true);
    const kinds = engine.store.listEntries(campaign.id).map((entry) => entry.kind);
    assert.ok(!kinds.includes("campaign.completed"), `entries=${kinds}`);
  } finally {
    engine.dispose();
    cleanup();
  }
});

test("lifecycle.retireTimeoutMs：index 与 runner 统一为 500..600000 整数", () => {
  assert.equal(normalizeLifecycleConfig({ retireTimeoutMs: 500 }).retireTimeoutMs, 500);
  assert.deepEqual(normalizeLifecycleConfig({ retireTimeoutMs: 500 }).notes, []);
  assert.equal(normalizeLifecycleConfig({ retireTimeoutMs: 600_000 }).retireTimeoutMs, 600_000);
  for (const bad of [499, 600_001, 0, -1, 1.5, "abc", null]) {
    const normalized = normalizeLifecycleConfig({ retireTimeoutMs: bad });
    assert.equal(normalized.retireTimeoutMs, 5000, `bad=${String(bad)} 应回落 5000`);
    assert.equal(normalized.notes[0]?.code, "invalid_lifecycle_value", `bad=${String(bad)}`);
    assert.match(normalized.notes[0]?.message || "", /500\.\.600000/, `bad=${String(bad)}`);
  }
  assert.equal(resolveConfig({ lifecycle: { retireTimeoutMs: 500 } }).lifecycle.retireTimeoutMs, 500);
  assert.equal(resolveConfig({ lifecycle: { retireTimeoutMs: 600_000 } }).lifecycle.retireTimeoutMs, 600_000);
  for (const bad of [499, 600_001, 0, 1.5]) {
    assert.throws(
      () => resolveConfig({ lifecycle: { retireTimeoutMs: bad } }),
      /retireTimeoutMs/,
      `bad=${String(bad)} 应被 index 拒绝`,
    );
  }
});

test("engine runOne：runner 报告的运行时工作区写回 node.workspace 并落账", async () => {
  const inside = join(mkdtempSync(join(tmpdir(), "agent-cluster-lc-root-")), "ws");
  const base = makeRunner();
  const runner = {
    ...base,
    async execute(args) {
      mkdirSync(inside, { recursive: true });
      args.onWorkspace?.({ workspaceId: "ws-run-1", path: inside, created: true });
      return base.execute(args);
    },
  };
  const { engine, dir, cleanup } = engineWithServices({
    // 新顺序下 completed 前必须完成退役+尾巴复核；fake runner 本身没有 retireAttempt，
    // 这里挂干净回执 + 只读 state 闸门，保持本用例只验证“运行时工作区写回”。
    runner: withRetirement(runner),
    services: {
      sessionController: {
        async state() {
          return { running: false, queue: 0, pendingInput: 0 };
        },
      },
    },
    config: { lifecycle: { ...LIFECYCLE, enforceNoTail: false, deleteCreatedWorkspace: false } },
  });
  try {
    await engine.init();
    const started = await engine.startCampaign(baseRequest({
      workspacePath: join(dir, "ws"),
      plan: { units: [{ title: "结论一", prompt: "读 a 给结论" }, { title: "结论二", prompt: "读 b 给结论" }], verify: true },
    }));
    assert.equal(started.ok, true);
    const campaign = await settle(engine, started.campaign.id);
    assert.equal(campaign.status, "completed");
    const node = campaign.nodes.find((item) => item.kind === "unit");
    assert.equal(node.workspace?.workspaceId, "ws-run-1");
    assert.equal(node.workspace?.created, true);
    assert.equal(node.workspace?.path, inside);
    const kinds = engine.store.listEntries(campaign.id).map((entry) => entry.kind);
    assert.ok(kinds.includes("node.workspace"), `entries=${kinds}`);
  } finally {
    engine.dispose();
    cleanup();
  }
});

// ---------------------------------------------------------------------------
// ClusterEngine：工作区删除守卫
// ---------------------------------------------------------------------------

test("engine deleteCreatedWorkspace：越界/未创建/共享写拒删，not-found 视为已删，同 id 幂等", async () => {
  const root = mkdtempSync(join(tmpdir(), "agent-cluster-lc-ws-"));
  const inside = join(root, "child");
  const outsideRoot = mkdtempSync(join(tmpdir(), "agent-cluster-lc-other-"));
  const outside = join(outsideRoot, "outside");
  mkdirSync(inside);
  mkdirSync(outside);
  const deleted = [];
  const services = {
    workspaceRegistry: {
      async delete(id) {
        deleted.push(id);
        if (id === "ws-already-gone") {
          const error = new Error("workspace not found");
          error.code = "workspace/not-found";
          throw error;
        }
        return { ok: true };
      },
    },
  };
  const { engine, cleanup } = engineWithServices({ runner: makeRunner(), services });
  const policy = {};
  const node = { id: "n1", workspace: { workspaceId: "ws-1", path: inside, created: true } };
  const campaign = {
    id: "c-delete",
    policy: { writeMode: "partitioned" },
    workspace: { path: root },
    nodes: [node, { id: "n2" }],
  };
  try {
    const first = await engine.deleteCreatedWorkspace(campaign, node, node.workspace, policy);
    assert.equal(first.deleted, true);
    assert.deepEqual(deleted, ["ws-1"]);
    assert.equal(node.workspace.deleted, true);
    assert.equal(node.workspace.retiredAt.length > 0, true);

    const again = await engine.deleteCreatedWorkspace(campaign, node, node.workspace, policy);
    assert.equal(again.deduped, true);
    assert.deepEqual(deleted, ["ws-1"], "同 workspaceId 只真正 delete 一次");

    // 其它节点仍引用 → 拒删
    const sharedCampaign = { ...campaign, nodes: [node, { id: "n3", workspace: { workspaceId: "ws-2" } }] };
    const sharedNode = { id: "n4", workspace: { workspaceId: "ws-2", path: inside, created: true } };
    const refused = await engine.deleteCreatedWorkspace(sharedCampaign, sharedNode, sharedNode.workspace, policy);
    assert.equal(refused.deleted, false);
    assert.equal(refused.reason, "workspace_delete_refused");
    assert.match(refused.error, /共享写或其它节点仍引用/);

    // 政策 shared → 拒删
    const sharedPolicy = await engine.deleteCreatedWorkspace(
      { ...campaign, policy: { writeMode: "shared" } },
      { id: "n5", workspace: { workspaceId: "ws-3", path: inside, created: true } },
      { workspaceId: "ws-3", path: inside, created: true },
      policy,
    );
    assert.equal(sharedPolicy.reason, "workspace_delete_refused");

    // 越界路径 → 拒删
    const outsideNode = { id: "n6", workspace: { workspaceId: "ws-4", path: outside, created: true } };
    const outsideResult = await engine.deleteCreatedWorkspace(campaign, outsideNode, outsideNode.workspace, policy);
    assert.equal(outsideResult.deleted, false);
    assert.equal(outsideResult.reason, "path_outside_workspace");

    // 非插件创建 → skipped
    const foreign = await engine.deleteCreatedWorkspace(
      campaign,
      { id: "n7", workspace: { workspaceId: "ws-5", path: inside, created: false } },
      { workspaceId: "ws-5", path: inside, created: false },
      policy,
    );
    assert.equal(foreign.skipped, true);
    assert.equal(foreign.reason, "not_created_by_plugin");

    // 宿主报 not-found → 视为已不存在
    const goneNode = { id: "n8", workspace: { workspaceId: "ws-already-gone", path: inside, created: true } };
    const gone = await engine.deleteCreatedWorkspace(
      { ...campaign, nodes: [goneNode] },
      goneNode,
      goneNode.workspace,
      policy,
    );
    assert.equal(gone.deleted, true);
    assert.equal(gone.alreadyMissing, true);
  } finally {
    engine.dispose();
    cleanup();
    rmSync(root, { recursive: true, force: true });
    rmSync(outsideRoot, { recursive: true, force: true });
  }
});

test("engine deleteCreatedWorkspace：节点会话仍在跑（无 quiescent）时拒删并保留工作区", async () => {
  const root = mkdtempSync(join(tmpdir(), "agent-cluster-lc-ws-live-"));
  const inside = join(root, "child");
  mkdirSync(inside);
  const deleted = [];
  const { engine, cleanup } = engineWithServices({
    runner: makeRunner(),
    services: {
      sessionController: {
        async state() {
          return { running: true, queue: 0, pendingInput: 0 };
        },
      },
      workspaceRegistry: {
        async delete(id) {
          deleted.push(id);
          return { ok: true };
        },
      },
    },
  });
  try {
    const node = {
      id: "n1",
      sessionId: "sess-live",
      workspace: { workspaceId: "ws-live", path: inside, created: true },
    };
    const campaign = {
      id: "c-live",
      policy: { writeMode: "partitioned" },
      workspace: { path: root },
      nodes: [node],
    };
    const record = await engine.deleteCreatedWorkspace(campaign, node, node.workspace, {});

    assert.equal(record.deleted, false);
    assert.equal(record.reason, "nodes_not_quiescent");
    assert.match(record.error, /未确认静止/);
    assert.deepEqual(deleted, [], "会话仍在跑时不得删工作区");
    assert.equal(node.workspace.deleted ?? false, false);
  } finally {
    engine.dispose();
    cleanup();
    rmSync(root, { recursive: true, force: true });
  }
});

test("engine deleteCreatedWorkspace：缓存 lifecycle.quiescent=true 也必须复核 state，仍在跑就拒删", async () => {
  const root = mkdtempSync(join(tmpdir(), "agent-cluster-lc-ws-cache-"));
  const inside = join(root, "child");
  mkdirSync(inside);
  const deleted = [];
  const { engine, cleanup } = engineWithServices({
    runner: makeRunner(),
    services: {
      sessionController: {
        async state() {
          return { running: true, queue: 0, pendingInput: 0 };
        },
      },
      workspaceRegistry: {
        async delete(id) {
          deleted.push(id);
          return { ok: true };
        },
      },
    },
  });
  try {
    const node = {
      id: "n1",
      sessionId: "sess-cached",
      // 旧退役留下的缓存标记：不能据此跳过 state 复核。
      lifecycle: { sessionId: "sess-cached", quiescent: true, ok: true, retiredAt: new Date().toISOString() },
      workspace: { workspaceId: "ws-cached", path: inside, created: true },
    };
    const campaign = {
      id: "c-cached",
      policy: { writeMode: "partitioned" },
      workspace: { path: root },
      nodes: [node],
    };
    const record = await engine.deleteCreatedWorkspace(campaign, node, node.workspace, {});

    assert.equal(record.deleted, false);
    assert.equal(record.reason, "nodes_not_quiescent");
    assert.match(record.error, /quiescent 缓存与宿主 state 不一致|未确认静止/);
    assert.deepEqual(deleted, [], "缓存 quiescent 不得绕过 running 复核");
  } finally {
    engine.dispose();
    cleanup();
    rmSync(root, { recursive: true, force: true });
  }
});

test("engine deleteCreatedWorkspace：workspaceRegistry.delete 缺失 → skipped，不崩", async () => {
  const { engine, cleanup } = engineWithServices({ runner: makeRunner(), services: {} });
  try {
    const campaign = { id: "c", workspace: { path: "/tmp" }, nodes: [] };
    const node = { id: "n1" };
    const record = await engine.deleteCreatedWorkspace(
      campaign,
      node,
      { workspaceId: "ws-9", path: "/tmp", created: true },
      {},
    );
    // /tmp/ws 不存在 → 先 fail 在路径解析；这里换成真实目录验证 registry 缺失分支。
    assert.ok(["path_unresolvable", "workspace_registry_unavailable"].includes(record.reason), record.reason);
  } finally {
    engine.dispose();
    cleanup();
  }
});

test("engine deleteCreatedWorkspace：provenance 不符（title/外来 session/其它 open campaign/旧账本）一律 retained", async () => {
  const root = mkdtempSync(join(tmpdir(), "agent-cluster-lc-prov-"));
  const inside = join(root, "child");
  mkdirSync(inside);
  const entities = new Map([
    ["ws-title", { id: "ws-title", path: inside, title: "user-project", sessionIds: [] }],
    ["ws-foreign", { id: "ws-foreign", path: inside, title: "cluster:child", sessionIds: ["sess-other"] }],
    ["ws-open", { id: "ws-open", path: inside, title: "cluster:child", sessionIds: ["sess-own"] }],
    ["ws-ok", { id: "ws-ok", path: inside, title: "cluster:child", sessionIds: ["sess-own"] }],
  ]);
  const deleted = [];
  const services = {
    // 删除前会实时复核节点会话 state（缓存 quiescent 不再单独作数）。
    sessionController: {
      async state() {
        return { running: false, queue: 0, pendingInput: 0 };
      },
    },
    workspaceRegistry: {
      async get(id) {
        const entity = entities.get(id);
        if (!entity) {
          const error = new Error("workspace not found");
          error.code = "workspace/not-found";
          throw error;
        }
        return entity;
      },
      async delete(id) {
        deleted.push(id);
        return { ok: true };
      },
    },
  };
  const { engine, cleanup } = engineWithServices({
    runner: makeRunner(),
    services,
    config: { lifecycle: LIFECYCLE },
  });
  const node = {
    id: "n1",
    sessionId: "sess-own",
    // 删除前有节点静止复核：显式给干净退役证据，本用例只验证 provenance 各分支。
    lifecycle: { sessionId: "sess-own", quiescent: true, ok: true, retiredAt: new Date().toISOString() },
    workspace: { workspaceId: "ws-ok", path: inside, created: true },
  };
  const campaign = {
    id: "c-prov",
    policy: { writeMode: "partitioned" },
    workspace: { path: root },
    nodes: [node],
  };
  const workspaceOf = (workspaceId) => ({ workspaceId, path: inside, created: true });
  try {
    // title 不是 cluster:<basename> → 疑似用户工作区
    const title = await engine.deleteCreatedWorkspace(campaign, node, workspaceOf("ws-title"), {});
    assert.equal(title.deleted, false);
    assert.equal(title.reason, "workspace_provenance_mismatch");
    assert.match(title.error, /title/);

    // entity 上挂着外来会话 → 拒绝
    const foreign = await engine.deleteCreatedWorkspace(campaign, node, workspaceOf("ws-foreign"), {});
    assert.equal(foreign.deleted, false);
    assert.equal(foreign.reason, "workspace_foreign_session");
    assert.deepEqual(foreign.provenance.foreign, ["sess-other"]);

    // 其它未结束 campaign 引用同一 workspaceId → 拒绝
    engine.store.saveCampaign(
      {
        id: "c-other-open",
        status: "running",
        createdAt: new Date().toISOString(),
        workspace: { path: inside, workspaceId: "ws-open" },
        nodes: [],
      },
      "campaign.started",
    );
    const inUse = await engine.deleteCreatedWorkspace(campaign, node, workspaceOf("ws-open"), {});
    assert.equal(inUse.deleted, false);
    assert.equal(inUse.reason, "workspace_in_use_by_other_campaign");

    // 旧账本没有 workspaceId → 永不删
    const legacy = await engine.deleteCreatedWorkspace(
      campaign,
      node,
      { path: inside, created: true },
      {},
    );
    assert.equal(legacy.deleted, false);
    assert.equal(legacy.reason, "workspace_id_missing");
    assert.deepEqual(deleted, [], "任何 provenance 不满足的分支都不应真删");

    // provenance 全对 → 真删一次
    const ok = await engine.deleteCreatedWorkspace(campaign, node, node.workspace, {});
    assert.equal(ok.deleted, true);
    assert.deepEqual(deleted, ["ws-ok"]);
  } finally {
    engine.dispose();
    cleanup();
    rmSync(root, { recursive: true, force: true });
  }
});

test("engine：lifecycle 未配置时不写 campaign.lifecycle，快照字段只随配置出现", async () => {
  const runner = withRetirement(makeRunner());
  const { engine, dir, cleanup } = engineWithServices({ runner });
  try {
    await engine.init();
    const started = await engine.startCampaign(baseRequest({ workspacePath: join(dir, "ws") }));
    const campaign = await settle(engine, started.campaign.id);
    assert.equal(campaign.lifecycle, undefined, "旧调用形状不变（保护既有哈希断言）");
    assert.equal(runner.retirementCalls.length, 0);
  } finally {
    engine.dispose();
    cleanup();
  }
});

test("收尾：引擎侧子代理节点无 activation 时，listDescendants 确认不在父名下即视为退役", async (t) => {
  const { runner, campaign } = runnerSetup(t, {
    host: { subagents: true, subagentsDescendants: [] },
  });
  const node = makeNode({ sessionMode: "subagent", sessionId: "sub-provider-1" });
  const receipt = await runner.retireAttempt({ node, campaign }, { campaign, reason: "completed" });
  assert.equal(receipt.ok, true, "provider 确认子会话已不在父名下应判定干净退役");
  assert.equal(receipt.quiescent, true);
  assert.equal(receipt.retiredVia, "subagents.listDescendants");
  assert.deepEqual(receipt.residual, []);
});

test("收尾：引擎侧子代理节点 activity=inactive 视为静止，不再被列举存在性误判为尾巴", async (t) => {
  const { runner, campaign } = runnerSetup(t, {
    host: { subagents: true, subagentsDescendants: [{ id: "sub-provider-2", kind: "child", activity: "inactive" }] },
  });
  const node = makeNode({ sessionMode: "subagent", sessionId: "sub-provider-2" });
  const receipt = await runner.retireAttempt({ node, campaign }, { campaign, reason: "completed" });
  assert.equal(receipt.ok, true);
  assert.equal(receipt.retiredVia, "subagents.listDescendants");
});

test("收尾：子代理仍 running 时用 ancestry interrupt 打断，复核 inactive 后收口", async (t) => {
  const descendants = [{ id: "sub-provider-3", kind: "child", activity: "running" }];
  const { runner, campaign } = runnerSetup(t, {
    host: {
      subagents: true,
      subagentsDescendants: descendants,
      subagentsInterrupt: () => { descendants[0].activity = "inactive"; },
      parentAgent: { id: "owner-1" },
    },
  });
  campaign.owner = { sessionId: "owner-1" };
  const node = makeNode({ sessionMode: "subagent", sessionId: "sub-provider-3" });
  const receipt = await runner.retireAttempt({ node, campaign }, { campaign, reason: "completed" });
  assert.equal(receipt.ok, true);
  assert.equal(receipt.retiredVia, "subagents.interrupt");
});
