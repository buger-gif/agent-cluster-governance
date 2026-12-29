/**
 * node-surface.test.js — W44：节点人机交互面裁剪（spec 0002「节点无人类通道」）。
 *
 * 口径：整个集群里只有监工会话能与人类交互；节点（session / subagent）在开跑前就把
 * 提问 / 弹卡 / 计划批准 / 定时 / 绕监工发消息 / 未纳管扇出 / 反向指挥治理 等工具从
 * 自己的 agent 作用域裁掉，裁不掉就 fail-closed，绝不带着人类通道开跑。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import {
  applyNodeSurface,
  NODE_DENIED_TOOLS,
  NODE_DENIED_TOOL_GROUPS,
  NODE_SURFACE_CODE,
  NodeSurfaceError,
} from "../lib/node-surface.js";
import { NodeRunner } from "../lib/runner.js";
import { MANAGED_ROLE_ALLOW_CANDIDATES } from "../lib/role-tool-profile.js";
import { createHost, makeCampaign, makeNode } from "./helpers/host.mjs";
import { baseRequest, makeEngine, makeRunner, withTempDir } from "./fake-runner.mjs";

const SETTLE = ["completed", "blocked", "cancelled", "awaiting-human", "paused", "listening"];
const READONLY_ALLOW = [...MANAGED_ROLE_ALLOW_CANDIDATES.workerReadonly];
const WORKER_HIDE_PROBES = [
  "plugin_manager", "cordis_inspect", "get_goal", "create_goal", "update_goal",
  "subagent", "subagent_fork", "send_message",
];
const READONLY_HIDE_PROBES = [...WORKER_HIDE_PROBES, "write", "edit", "apply_patch"];

async function settle(engine, campaignId, { timeoutMs = 4000 } = {}) {
  const started = Date.now();
  for (;;) {
    const campaign = engine.store.getCampaign(campaignId);
    if (campaign && SETTLE.includes(campaign.status)) return campaign;
    if (Date.now() - started > timeoutMs) throw new Error(`campaign ${campaignId} did not settle: ${campaign?.status}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

/** 在假宿主上复刻真实只读 API 形状（resolveAgent 返回带 session 的同一 agent，保留 ctx）。 */
function realHost(options = {}) {
  const host = createHost(options);
  host.services.delete("sandbox");
  const presets = host.services.get("permissionPresets");
  delete presets.setPreset;
  let currentReads = 0;
  presets.set = async (session, preset) => {
    host.calls.set.push({ session, preset });
    if (!session || typeof session !== "object") throw new Error("permissionPresets.set 需要 session 对象");
    if (host.settings.setPresetApplies) session.preset = preset;
    return { accepted: true };
  };
  presets.current = async (session) => {
    host.calls.current.push(session);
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

function setupRunner(t, hostOptions = {}) {
  const host = realHost(hostOptions);
  const runner = new NodeRunner(host.ctx, { config: { nodeTimeoutMs: 60_000 } });
  runner.start();
  t.after(async () => {
    await runner.dispose();
  });
  return { host, runner };
}

function isSurfaceError(code, reason) {
  return (error) => {
    assert.ok(error instanceof NodeSurfaceError, "应为 NodeSurfaceError");
    assert.equal(error.code, code);
    if (reason) assert.equal(error.details?.reason, reason);
    return true;
  };
}

// ---------------------------------------------------------------------------
// 拒绝清单：人类入口与绕过通道
// ---------------------------------------------------------------------------

test("NODE_DENIED_TOOLS：冻结、去重、覆盖人类入口/绕道消息/未纳管扇出/治理工具", () => {
  assert.ok(Object.isFrozen(NODE_DENIED_TOOLS));
  assert.equal(new Set(NODE_DENIED_TOOLS).size, NODE_DENIED_TOOLS.length, "清单无重复");
  for (const name of [
    "ask_user_question", "present", "exit_plan_mode",
    "send_message", "session_send", "session_list", "list_agents", "im_watch",
    "subagent", "subagent_fork", "workflow", "schedule_create", "schedule_edit",
    "cluster_peers", "cluster_peer_send", "cluster_team", "cluster_task", "cluster_user_action",
    "cua", "cua_run_code",
  ]) {
    assert.ok(NODE_DENIED_TOOLS.includes(name), `应裁掉 ${name}`);
  }
  for (const retired of [
    "cluster_run", "cluster_spawn", "cluster_projectOwner_ensure", "cluster_team_report", "cluster_peer_inbox",
    "cluster_message", "cluster_workspace_open",
  ]) {
    assert.equal(NODE_DENIED_TOOLS.includes(retired), false, `已退出公开面的 ${retired} 不应再出现在节点拒绝清单`);
  }
  // 执行类工具不裁：节点还要干活。
  for (const keep of ["read", "write", "edit", "bash", "read_image", "glob", "grep"]) {
    assert.ok(!NODE_DENIED_TOOLS.includes(keep), `不应裁掉执行工具 ${keep}`);
  }
  const grouped = Object.values(NODE_DENIED_TOOL_GROUPS).flat();
  assert.equal(new Set(grouped).size, NODE_DENIED_TOOLS.length, "分组与总表一致且不重叠");
  assert.deepEqual([...NODE_DENIED_TOOL_GROUPS.computerUse], ["cua", "cua_run_code"]);
});

// ---------------------------------------------------------------------------
// applyNodeSurface 纯逻辑
// ---------------------------------------------------------------------------

test("applyNodeSurface：成功回执含机制/作用域/拒绝清单/回读复核，且被拒工具在作用域内解析不到", async () => {
  const host = createHost();
  const receipt = await applyNodeSurface({ ctx: host.ctx, sessionId: "s1" });
  assert.equal(receipt.mechanism, "tools.restrict");
  assert.equal(receipt.scope, "node-agent");
  assert.equal(receipt.resolution, "sessionController.resolveAgent");
  assert.deepEqual(receipt.denied, [...NODE_DENIED_TOOLS]);
  assert.deepEqual(receipt.verifiedAbsent, [...NODE_DENIED_TOOLS]);
  assert.deepEqual(receipt.unverified, []);
  assert.equal(host.calls.toolRestrict.length, 1);
  assert.equal(host.calls.toolRestrict[0].agentId, "s1");
  assert.deepEqual(host.calls.toolRestrict[0].deny, [...NODE_DENIED_TOOLS]);
  assert.ok(!Number.isNaN(Date.parse(receipt.appliedAt)));
});

test("applyNodeSurface：可按需追加拒绝清单（去重）", async () => {
  const host = createHost();
  const receipt = await applyNodeSurface({ ctx: host.ctx, sessionId: "s1", deny: ["ask_user_question", "present", "ask_user_question"] });
  assert.deepEqual(receipt.denied, ["ask_user_question", "present"]);
  assert.deepEqual(host.calls.toolRestrict[0].deny, ["ask_user_question", "present"]);
});

test("applyNodeSurface：sessionController 不可用时退回 agents.get 取 agent 作用域", async () => {
  const host = createHost();
  host.services.delete("sessionController");
  const receipt = await applyNodeSurface({ ctx: host.ctx, sessionId: "s-fallback" });
  assert.equal(receipt.resolution, "agents.get");
  assert.equal(host.calls.toolRestrict.length, 1);
  assert.equal(host.calls.toolRestrict[0].agentId, "parent-1");
});

test("applyNodeSurface：缺 sessionId → missing_session", async () => {
  await assert.rejects(applyNodeSurface({ ctx: createHost().ctx, sessionId: "" }), isSurfaceError(NODE_SURFACE_CODE, "missing_session"));
});

test("applyNodeSurface：resolveAgent 抛错且无 agents 兜底 → session_resolve_failed，不尝试裁剪", async () => {
  const host = createHost({ resolveAgentError: "resolver boom", parentAgent: null });
  await assert.rejects(applyNodeSurface({ ctx: host.ctx, sessionId: "s1" }), isSurfaceError(NODE_SURFACE_CODE, "session_resolve_failed"));
  assert.equal(host.calls.toolRestrict.length, 0);
});

test("applyNodeSurface：resolveAgent 抛错但 agents.get 能给出带作用域的 agent 时走兜底", async () => {
  const host = createHost({ resolveAgentError: "resolver boom" });
  const receipt = await applyNodeSurface({ ctx: host.ctx, sessionId: "s1" });
  assert.equal(receipt.resolution, "agents.get");
  assert.equal(host.calls.toolRestrict.length, 1);
});

test("applyNodeSurface：agent 没有带作用域的 tools → agent_tools_unavailable", async () => {
  const host = createHost({ nodeSurface: false });
  await assert.rejects(applyNodeSurface({ ctx: host.ctx, sessionId: "s1" }), isSurfaceError(NODE_SURFACE_CODE, "agent_tools_unavailable"));
});

test("applyNodeSurface：宿主既没 resolver 也没 agents 映射 → agent_unresolved", async () => {
  const host = createHost({ parentAgent: null });
  host.services.delete("sessionController");
  await assert.rejects(applyNodeSurface({ ctx: host.ctx, sessionId: "s-x" }), isSurfaceError(NODE_SURFACE_CODE, "agent_unresolved"));
});

test("applyNodeSurface：restrict 抛错 → restrict_failed", async () => {
  const host = createHost();
  host.services.get("sessionController").resolveAgent = async () => ({
    agent: { id: "a1", ctx: { tools: { restrict() { throw new Error("restrict boom"); }, get: () => undefined } } },
  });
  await assert.rejects(applyNodeSurface({ ctx: host.ctx, sessionId: "s1" }), isSurfaceError(NODE_SURFACE_CODE, "restrict_failed"));
});

test("applyNodeSurface：restrict 返回真实 Promise 时先 await 生效，再回读复核", async () => {
  const host = createHost();
  const calls = [];
  let denied = false;
  host.services.get("sessionController").resolveAgent = async () => ({
    agent: {
      id: "a1",
      ctx: {
        tools: {
          async restrict(filter) {
            calls.push(filter);
            await Promise.resolve();
            denied = true;
            return () => {};
          },
          get: () => (denied ? undefined : { name: "visible" }),
        },
      },
    },
  });
  const receipt = await applyNodeSurface({ ctx: host.ctx, sessionId: "s1", deny: ["workflow", "cluster_team"] });
  assert.equal(calls.length, 1);
  assert.deepEqual(receipt.denied, ["workflow", "cluster_team"]);
  assert.deepEqual(receipt.verifiedAbsent, ["workflow", "cluster_team"]);
  assert.deepEqual(receipt.unverified, []);
});

test("applyNodeSurface：裁剪后回读仍可见被拒工具 → tool_still_visible（fail-closed）", async () => {
  const host = createHost();
  // 显式去掉 guard 能力：restrict 未生效且没有调用期兜底时，回读必须 fail-closed 抛错。
  host.services.get("sessionController").resolveAgent = async () => ({
    agent: {
      id: "a1",
      ctx: {
        tools: {
          restrict() { return () => {}; },
          get: () => ({ name: "visible" }),
        },
      },
    },
  });
  await assert.rejects(applyNodeSurface({ ctx: host.ctx, sessionId: "s1" }), (error) => {
    assert.ok(error instanceof NodeSurfaceError);
    assert.equal(error.code, NODE_SURFACE_CODE);
    assert.equal(error.details.reason, "tool_still_visible");
    assert.deepEqual(error.details.stillVisible, [...NODE_DENIED_TOOLS]);
    return true;
  });
});

test("applyNodeSurface：agent 自有作用域工具（subagent）restrict 报未知且仍可见 → guard 调用期拒绝并回读，receipt.guarded", async () => {
  const host = createHost();
  const state = { guards: [], guardCalls: 0, denied: new Set() };
  const tools = {
    restrict(filter) {
      const names = [...filter.deny];
      if (names.includes("subagent")) {
        const known = names.filter((name) => name !== "subagent");
        const error = new Error(`tools.restrict() names unknown global tool(s): subagent; known global tools: ${known.join(", ")}`);
        error.code = "unknown_tool";
        throw error;
      }
      for (const name of names) state.denied.add(name);
      return () => {};
    },
    get(name) {
      if (name === "subagent") return { name };
      return state.denied.has(name) ? undefined : { name };
    },
    guard(fn) {
      state.guards.push(fn);
      state.guardCalls += 1;
      return () => {};
    },
    guardReason(exec) {
      for (const guard of state.guards) {
        const verdict = guard(exec);
        if (typeof verdict === "string" && verdict) return verdict;
        if (verdict && typeof verdict === "object" && verdict.reason) return verdict;
      }
      return undefined;
    },
  };
  const agent = { id: "a1", ctx: { tools } };
  host.services.get("sessionController").resolveAgent = async () => ({ agent });
  const receipt = await applyNodeSurface({ ctx: host.ctx, sessionId: "s1" });
  assert.equal(receipt.mechanism, "tools.restrict");
  assert.deepEqual(receipt.ignored, ["subagent"]);
  assert.deepEqual(receipt.guarded, ["subagent"]);
  assert.ok(!receipt.verifiedAbsent.includes("subagent"));
  assert.equal(receipt.verifiedAbsent.length, NODE_DENIED_TOOLS.length - 1);
  assert.deepEqual(receipt.unverified, []);
  assert.equal(state.guardCalls, 1, "只为仍可见的拒绝工具装 guard");
  const denial = tools.guardReason({ name: "subagent", agent });
  assert.match(denial.reason, /禁止调用 subagent/);
  assert.deepEqual(denial.info, { name: "AbortError", code: "ABORTED_BEFORE_DISPATCH" });
  assert.equal(tools.guardReason({ name: "workflow", agent }), undefined);
});

test("applyNodeSurface：DSH 0.4 ui-cua 的 own-scoped cua/cua_run_code 走调用期 guard 拒绝，不报 tool_still_visible", async () => {
  const host = createHost();
  const cua = new Set(["cua", "cua_run_code"]);
  const guards = [];
  const tools = {
    restrict() { return () => {}; },
    get(name) { return cua.has(name) ? { name } : undefined; },
    guard(fn) { guards.push(fn); return () => {}; },
    checkGuards(exec) {
      for (const fn of guards) {
        const verdict = fn(exec);
        if (verdict) return verdict;
      }
      return undefined;
    },
  };
  const agent = { id: "a1", ctx: { tools } };
  host.services.get("sessionController").resolveAgent = async () => ({ agent });
  const receipt = await applyNodeSurface({ ctx: host.ctx, sessionId: "s1" });
  assert.deepEqual([...receipt.guarded].sort(), ["cua", "cua_run_code"]);
  for (const name of ["cua", "cua_run_code"]) {
    const denial = tools.checkGuards({ name, agent });
    assert.match(denial.reason, /禁止调用/);
    assert.deepEqual(denial.info, { name: "AbortError", code: "ABORTED_BEFORE_DISPATCH" });
    assert.equal(receipt.verifiedAbsent.includes(name), false);
  }
  assert.equal(tools.checkGuards({ name: "read", agent }), undefined);
});

test("applyNodeSurface：作用域没有 get 可回读时如实记 unverified，不伪造已复核", async () => {
  const host = createHost();
  const restrictCalls = [];
  host.services.get("sessionController").resolveAgent = async () => ({
    agent: { id: "a1", ctx: { tools: { restrict(filter) { restrictCalls.push(filter); return () => {}; } } } },
  });
  const receipt = await applyNodeSurface({ ctx: host.ctx, sessionId: "s1", deny: ["ask_user_question"] });
  assert.deepEqual(receipt.verifiedAbsent, []);
  assert.deepEqual(receipt.unverified, ["ask_user_question"]);
  assert.equal(restrictCalls.length, 1);
});

// ---------------------------------------------------------------------------
// runner：session 模式先裁剪再发 prompt
// ---------------------------------------------------------------------------

test("runner(session)：发 prompt 前已对该节点 agent 调用 restrict，outcome 带回执", async (t) => {
  const host = realHost();
  const controller = host.services.get("sessionController");
  const originalPrompt = controller.prompt.bind(controller);
  let stateAtPrompt = null;
  controller.prompt = async (request, signal) => {
    stateAtPrompt = { restrictCalls: host.calls.toolRestrict.length, denied: host.calls.toolRestrict.map((c) => c.agentId) };
    return originalPrompt(request, signal);
  };
  const runner = new NodeRunner(host.ctx, { config: { nodeTimeoutMs: 60_000 } });
  runner.start();
  t.after(() => runner.dispose());

  const outcome = await runner.execute({ campaign: makeCampaign({ stage: "S1" }), node: makeNode() });
  assert.equal(outcome.status, "completed");
  assert.equal(stateAtPrompt.restrictCalls, 1, "prompt 发出的那一刻裁剪已经生效");
  assert.equal(host.calls.prompt.length, 1);
  assert.equal(outcome.nodeSurface.ok, true);
  assert.equal(outcome.nodeSurface.profileKey, "workerReadonly");
  assert.equal(outcome.nodeSurface.allowCount, 4);
  assert.deepEqual(outcome.nodeSurface.allow, READONLY_ALLOW);
  assert.deepEqual(outcome.nodeSurface.denied, []);
  for (const name of READONLY_HIDE_PROBES) assert.ok(outcome.nodeSurface.verifiedAbsent.includes(name), `${name} should be absent`);
  assert.deepEqual(outcome.nodeSurface.residualVisible, []);
  assert.deepEqual(host.calls.toolRestrict[0].filter, { allow: READONLY_ALLOW });
  assert.equal(outcome.nodeSurfaceWindow, undefined);
});

test("runner(session)：宿主无 restrict（nodeSurface=false）→ 节点直接失败，不创建会话、不发 prompt", async (t) => {
  const host = realHost({ nodeSurface: false });
  const runner = new NodeRunner(host.ctx, { config: { nodeTimeoutMs: 60_000 } });
  runner.start();
  t.after(() => runner.dispose());

  await assert.rejects(
    runner.execute({ campaign: makeCampaign({ stage: "S1" }), node: makeNode() }),
    (error) => {
      assert.equal(error.code, "agent_tools_unavailable");
      assert.match(error.message, /节点白名单工具面安装失败/);
      assert.equal(error.details.sessionId, "s1");
      assert.equal(error.details.profileKey, "workerReadonly");
      return true;
    },
  );
  assert.equal(host.calls.prompt.length, 0, "裁剪没落地绝不能发 prompt");
  assert.equal(host.calls.cancel.length >= 1, true, "已建的节点会话被停掉");
});

test("runner(session)：restrict 调用成功但回读仍可见 → 判失败并停会话", async (t) => {
  const host = realHost({ toolRestrictNoop: true });
  const runner = new NodeRunner(host.ctx, { config: { nodeTimeoutMs: 60_000 } });
  runner.start();
  t.after(() => runner.dispose());

  await assert.rejects(
    runner.execute({ campaign: makeCampaign({ stage: "S1" }), node: makeNode() }),
    (error) => {
      assert.equal(error.code, "tool_still_visible");
      assert.match(error.message, /节点白名单工具面安装失败/);
      assert.equal(error.details.sessionId, "s1");
      assert.equal(error.details.profileKey, "workerReadonly");
      return true;
    },
  );
  assert.equal(host.calls.prompt.length, 0);
  assert.equal(host.calls.cancel.length >= 1, true, "失败后节点会话被停掉");
});

test("runner(subagent)：拿到 childId 后立即裁剪，outcome 记回执与「已激活未裁剪」窗口", async (t) => {
  const { host, runner } = setupRunner(t, { subagents: true, parentAgentBySession: { "child-1": { id: "child-1" } } });
  const outcome = await runner.execute({ campaign: makeCampaign(), node: makeNode({ sessionMode: "subagent" }) });
  assert.equal(outcome.status, "completed");
  assert.equal(outcome.sessionId, "child-1");
  assert.equal(host.calls.toolRestrict.length, 1);
  assert.equal(host.calls.toolRestrict[0].agentId, "child-1");
  assert.equal(outcome.nodeSurface.ok, true);
  assert.equal(outcome.nodeSurface.profileKey, "workerReadonly");
  assert.deepEqual(outcome.nodeSurface.allow, READONLY_ALLOW);
  for (const name of READONLY_HIDE_PROBES) assert.ok(outcome.nodeSurface.verifiedAbsent.includes(name), `${name} should be absent`);
  assert.deepEqual(outcome.nodeSurface.residualVisible, []);
  assert.equal(outcome.nodeSurfaceWindow.mode, "subagent");
  assert.equal(outcome.nodeSurfaceWindow.reason, "activation_has_no_surface_param");
  assert.equal(outcome.nodeSurfaceWindow.sessionId, "child-1");
});

test("runner(subagent)：预留 childId 在 agent/created 前裁剪，首请求不再暴露全量工具面", async (t) => {
  const { host, runner } = setupRunner(t, { subagents: true, subagentHonorChildId: true });
  const subagents = host.services.get("subagents");
  const originalStart = subagents.startActivation.bind(subagents);
  let reservedId = null;
  let preinstall = null;
  host.settings.parentAgentBySession = {};
  subagents.startActivation = async (spec) => {
    reservedId = typeof spec.childId === "string" ? spec.childId : null;
    if (reservedId) {
      host.settings.parentAgentBySession[reservedId] = { id: reservedId };
      // 模拟真实宿主的 agent/created：它 await 监听器完成后才放行首条请求。
      const resolved = await host.services.get("sessionController").resolveAgent(reservedId);
      preinstall = await runner.prepareReservedNodeSurface(resolved.agent, reservedId);
    }
    return originalStart(spec);
  };
  const outcome = await runner.execute({
    campaign: makeCampaign(),
    node: makeNode({ sessionMode: "subagent" }),
  });
  assert.equal(outcome.status, "completed");
  assert.ok(reservedId, "runner 应在激活前预留 childId");
  assert.equal(outcome.sessionId, reservedId, "宿主应使用预留的 childId");
  assert.equal(preinstall?.handled, true);
  assert.equal(preinstall?.ok, true);
  assert.equal(outcome.nodeSurfaceWindow, undefined, "首请求前已裁剪，不再存在未裁剪窗口");
  assert.equal(outcome.nodeSurface.ok, true);
  assert.equal(outcome.nodeSurface.profileKey, "workerReadonly");
  assert.equal(host.calls.toolRestrict[0].agentId, reservedId, "首次裁剪必须作用在预留 child 上");
});

test("runner(subagent)：非 continuable provider 回退旧激活路径，不预留 childId", async (t) => {
  const { host, runner } = setupRunner(t, {
    subagents: true,
    subagentProviderContinuable: false,
    parentAgentBySession: { "child-1": { id: "child-1" } },
  });
  const outcome = await runner.execute({
    campaign: makeCampaign(),
    node: makeNode({ sessionMode: "subagent" }),
  });
  assert.equal(outcome.status, "completed");
  assert.equal(host.calls.activate.length, 1);
  assert.equal("childId" in host.calls.activate[0], false, "非 continuable provider 不得传预留 childId");
  assert.equal(outcome.sessionId, "child-1");
  assert.equal(outcome.nodeSurfaceWindow?.reason, "activation_has_no_surface_param");
});

test("runner(subagent)：裁剪失败 → 节点失败并释放子代理，不 await 其结果", async (t) => {
  const { host, runner } = setupRunner(t, {
    subagents: true, toolRestrictNoop: true, parentAgentBySession: { "child-1": { id: "child-1" } },
  });
  await assert.rejects(
    runner.execute({ campaign: makeCampaign(), node: makeNode({ sessionMode: "subagent" }) }),
    (error) => {
      assert.equal(error.code, "tool_still_visible");
      assert.match(error.message, /节点白名单工具面安装失败/);
      return true;
    },
  );
  assert.equal(host.calls.dispose.length, 1, "裁剪失败必须释放已激活的子代理");
});

// ---------------------------------------------------------------------------
// engine：证据外置进节点与账本
// ---------------------------------------------------------------------------

test("engine：节点裁剪回执与窗口写进 node.completed 账本，失败写进 node.failed", async (t) => {
  const dir = withTempDir();
  t.after(() => dir.cleanup());
  const runner = makeRunner();
  const baseExecute = runner.execute.bind(runner);
  const receipt = {
    mechanism: "tools.restrict", scope: "node-agent", denied: ["ask_user_question"],
    verifiedAbsent: ["ask_user_question"], unverified: [], resolution: "sessionController.resolveAgent",
    appliedAt: "2026-12-15T00:00:00.000Z",
  };
  runner.execute = async (args) => ({
    ...(await baseExecute(args)),
    nodeSurface: receipt,
    nodeSurfaceWindow: { reason: "activation_has_no_surface_param", mode: "subagent", sessionId: "child-1", at: "2026-12-15T00:00:00.000Z" },
  });
  const { store, engine } = makeEngine(dir.dir, runner);
  const request = baseRequest({
    plan: { units: [{ title: "结论一", prompt: "读 a 给结论" }, { title: "结论二", prompt: "读 b 给结论" }], verify: true },
  });
  const { ok, campaign } = await engine.startCampaign(request);
  assert.equal(ok, true);
  const final = await settle(engine, campaign.id);
  assert.equal(final.status, "completed", JSON.stringify(final.blocked || {}));
  for (const node of final.nodes) {
    assert.deepEqual(node.nodeSurface, receipt, `${node.id} 应带裁剪回执`);
    assert.equal(node.nodeSurfaceWindow.mode, "subagent");
  }
  const events = readFileSync(join(dir.dir, "ledger.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
  const completed = events.filter((e) => e.kind === "node.completed");
  assert.ok(completed.length > 0);
  for (const e of completed) {
    assert.deepEqual(e.data?.nodeSurface ?? e.payload?.nodeSurface, receipt, "node.completed 事件带裁剪回执");
    assert.equal((e.data?.nodeSurfaceWindow ?? e.payload?.nodeSurfaceWindow)?.reason, "activation_has_no_surface_param");
  }
});

test("engine：节点因裁剪失败而失败时，node.failed 事件与 campaign.blocked 带结构化原因", async (t) => {
  const dir = withTempDir();
  t.after(() => dir.cleanup());
  const runner = makeRunner();
  const baseExecute = runner.execute.bind(runner);
  const failure = {
    status: "failed", sessionId: null, text: "", tokens: { input: 0, output: 0 },
    code: NODE_SURFACE_CODE, error: `${NODE_SURFACE_CODE}: 节点人机交互面裁剪失败`,
    nodeSurfaceFailure: NODE_SURFACE_CODE,
    nodeSurfaceFailureDetail: { reason: "tool_still_visible", sessionId: "s1" },
  };
  runner.execute = async (args) => {
    await baseExecute(args); // 让 fake runner 走一遍基线逻辑，但丢弃其成功结果
    return failure;
  };
  const { engine } = makeEngine(dir.dir, runner);
  const { ok, campaign } = await engine.startCampaign(baseRequest());
  assert.equal(ok, true);
  const final = await settle(engine, campaign.id);
  assert.equal(final.status, "blocked");
  const failedNode = final.nodes.find((n) => n.nodeSurfaceFailure);
  assert.ok(failedNode, "失败节点应带 nodeSurfaceFailure");
  assert.equal(failedNode.nodeSurfaceFailure.code, NODE_SURFACE_CODE);
  assert.equal(failedNode.nodeSurfaceFailure.reason, "tool_still_visible");
  assert.equal(failedNode.nodeSurfaceFailure.sessionId, "s1");
  const events = readFileSync(join(dir.dir, "ledger.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
  const failed = events.find((e) => e.kind === "node.failed");
  assert.equal(failed?.data?.nodeSurfaceFailure?.code ?? failed?.payload?.nodeSurfaceFailure?.code, NODE_SURFACE_CODE);
  const blocked = events.find((e) => e.kind === "campaign.blocked");
  assert.equal(blocked?.data?.nodeSurfaceFailure?.code ?? blocked?.payload?.nodeSurfaceFailure?.code, NODE_SURFACE_CODE);
});
