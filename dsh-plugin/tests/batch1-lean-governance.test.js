// 第 1 批克制版：interrupt_agent 自适应挂载保护 + follow_up_wait_timeout 成员在跑不判死。
import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { applyManagedWhitelistSync, releaseManagedWhitelistForAgent, createRoleSurfaceCoordinator } from "../lib/role-surface.js";
import { makeEngine, makeRunner, withTempDir } from "./fake-runner.mjs";
import { MANAGED_ROLE_ALLOW_CANDIDATES } from "../lib/role-tool-profile.js";

const AT = "2026-12-25T00:30:00.000Z";

function baseTaskDef() {
  return {
    name: "cluster_task",
    description: "base",
    parameters: {
      type: "object", additionalProperties: false,
      properties: {
        action: { type: "string", enum: ["plan", "start", "next", "complete", "report", "view", "list", "stop"], description: "base action" },
        goal: { type: "string", description: "goal" }, doneWhen: { type: "string", description: "doneWhen" },
        model: { type: "string", description: "model" }, boundary: { type: "object" }, teamId: { type: "string", description: "team" },
        planId: { type: "string" }, items: { type: "array" }, schedule: { type: "object" }, gates: { type: "array" },
        workspaceId: { type: "string" }, objective: { type: "string" }, reason: { type: "string" }, writeScope: {},
        expiresAt: { type: "string" }, sponsor: { type: "string" }, taskId: { type: "string", description: "task" },
        claimId: { type: "string" }, itemId: { type: "string" }, result: { type: "string" }, summary: { type: "string" },
        evidence: { type: "string", description: "evidence" }, changedFiles: { type: "array" }, kind: { type: "string", description: "kind" },
        text: { type: "string", description: "text" }, metric: { type: "object" }, key: { type: "string" }, label: { type: "string" },
        value: {}, unit: { type: "string" }, asOf: { type: "string" }, northStar: {}, funnel: {}, limit: { type: "integer" },
        sinceSeq: { type: "integer" }, status: { type: "string", description: "status" },
      },
    },
  };
}

function completeDef(name, parameters = { type: "object", properties: {} }) {
  return {
    name, description: `host ${name}`, parameters,
    output: { schema: { type: "object" }, render: () => [] },
    execute: async () => ({ ok: true }),
  };
}

function makeWorld({ withInterrupt = false } = {}) {
  const names = new Set([
    ...MANAGED_ROLE_ALLOW_CANDIDATES.projectOwner,
    "plugin_manager", "cordis_inspect", "workflow", "get_goal", "create_goal", "update_goal",
    "schedule_create", "schedule_edit", "schedule_list", "schedule_view", "ask_user_question",
    "workspace_open", "subagent_fork", "im_watch", "run_code",
  ]);
  if (withInterrupt) names.add("interrupt_agent");
  const inherited = new Map();
  for (const name of names) inherited.set(name, { name, description: name });
  inherited.set("cluster_task", baseTaskDef());
  inherited.set("send_message", completeDef("send_message", {
    type: "object", properties: { agent: { type: "string" }, message: { type: "string" } }, required: ["agent", "message"],
  }));
  inherited.set("session_send", completeDef("session_send", { type: "object", properties: { sessionId: { type: "string" }, text: { type: "string" } } }));
  const own = new Map();
  const layers = [];
  const guards = [];
  let restrictCalls = 0;
  let registerCalls = 0;
  const tools = {
    restrict(filter) {
      restrictCalls += 1;
      const layer = { allow: filter?.allow ? new Set(filter.allow) : null, deny: new Set(filter?.deny || []) };
      layers.push(layer);
      let active = true;
      return () => { if (!active) return; active = false; const i = layers.indexOf(layer); if (i >= 0) layers.splice(i, 1); };
    },
    register(definition) {
      registerCalls += 1;
      if (own.has(definition.name)) throw new Error(`duplicate own tool: ${definition.name}`);
      own.set(definition.name, definition);
      return () => { if (own.get(definition.name) === definition) own.delete(definition.name); };
    },
    guard(fn) {
      guards.push(fn);
      return () => { const i = guards.indexOf(fn); if (i >= 0) guards.splice(i, 1); };
    },
    get(name) {
      if (own.has(name)) return own.get(name);
      if (!inherited.has(name)) return undefined;
      for (const layer of layers) {
        if (layer.deny.has(name)) return undefined;
        if (layer.allow && !layer.allow.has(name)) return undefined;
      }
      return inherited.get(name);
    },
    getAll() {
      const allNames = new Set([...inherited.keys(), ...own.keys()]);
      return [...allNames].filter((name) => this.get(name) !== undefined).map((name) => ({ name }));
    },
    checkGuard(exec) {
      for (const fn of guards) {
        const verdict = fn(exec);
        if (verdict) return verdict;
      }
      return undefined;
    },
    _stats: () => ({ layers: layers.length, own: own.size, guards: guards.length, restrictCalls, registerCalls }),
  };
  const sp = {
    sections: new Map(), contexts: new Map(), sessionSuppressed: false,
    section(spec) {
      if (sp.sections.has(spec.name)) throw new Error(`duplicate prompt section in scope: ${spec.name}`);
      sp.sections.set(spec.name, spec);
      return () => { if (sp.sections.get(spec.name) === spec) sp.sections.delete(spec.name); };
    },
    context(spec) {
      if (sp.contexts.has(spec.name)) throw new Error(`duplicate prompt context in scope: ${spec.name}`);
      sp.contexts.set(spec.name, spec);
      return () => { if (sp.contexts.get(spec.name) === spec) sp.contexts.delete(spec.name); };
    },
    getSectionOrder(token) {
      return { TOOL_GOAL: 2400, TOOL_WORKFLOW: 2600 }[token];
    },
    suppressRuntimeContext() {
      sp.sessionSuppressed = true;
      return () => { sp.sessionSuppressed = false; };
    },
  };
  const ownerSessionId = "owner-1";
  const child = { id: "child-1", name: "child-1", session: { id: "child-1", header: { id: "child-1", origin: "subagent", parentSession: ownerSessionId } } };
  const outsider = { id: "outsider-1", session: { id: "outsider-1", header: { id: "outsider-1", origin: "subagent", parentSession: "someone-else" } } };
  const owner = {
    id: ownerSessionId,
    session: {
      id: ownerSessionId, header: { id: ownerSessionId, cwd: "/tmp/ws-b0-owner" },
      seq: 1, eventAt: () => ({ type: "subagent/catalog", data: { childId: "child-1", name: "ro-writer", label: "ro-writer", path: "ro-writer" } }),
    },
    ctx: { tools, systemPrompt: sp, get(name) { return name === "tools" ? tools : name === "systemPrompt" ? sp : undefined; } },
  };
  const agents = { list: () => [owner, child, outsider], get: (id) => [owner, child, outsider].find((a) => a.id === id) || null };
  const subagents = {
    listDescendants: async (rootId) => (rootId === ownerSessionId
      ? [{ kind: "child", id: "idle-desc-1", name: "idle-checker", path: "ro/idle-checker", label: "idle-checker", parentId: ownerSessionId, depth: 1 }]
      : []),
  };
  const rootTools = { get: (n) => inherited.get(n) || null, getAll: () => [...inherited.values()] };
  const ctx = { get: (name) => (name === "tools" ? rootTools : name === "agents" ? agents : name === "subagents" ? subagents : null) };
  return { owner, tools, sp, ctx, ownerSessionId, inherited };
}

test("interrupt_agent 未挂载时 Owner allow 不含它；挂载后自动入 allow 且 guard 限本人后代", async () => {
  const w0 = makeWorld({ withInterrupt: false });
  applyManagedWhitelistSync({ ctx: w0.ctx, agent: w0.owner, sessionId: w0.ownerSessionId, profileKey: "projectOwner", strict: false });
  assert.equal(w0.tools.getAll().map((x) => x.name).includes("interrupt_agent"), false);
  releaseManagedWhitelistForAgent(w0.owner);

  const w1 = makeWorld({ withInterrupt: true });
  const r = applyManagedWhitelistSync({ ctx: w1.ctx, agent: w1.owner, sessionId: w1.ownerSessionId, profileKey: "projectOwner", strict: false });
  assert.equal(r.ok, true);
  assert.equal(w1.tools.getAll().map((x) => x.name).includes("interrupt_agent"), true);
  assert.equal(w1.tools.checkGuard({ name: "interrupt_agent", arguments: { agent: "child-1" } }), undefined, "本人子代理可停");
  const denied = w1.tools.checkGuard({ name: "interrupt_agent", arguments: { agent: "outsider-1" } });
  assert.ok(denied);
  assert.equal(denied.info.code, "OWNER_INTERRUPT_TARGET_DENIED");
  assert.ok(w1.tools.checkGuard({ name: "interrupt_agent", arguments: { agent: w1.ownerSessionId } }), "自指拒绝");
  assert.ok(w1.tools.checkGuard({ name: "send_message", arguments: { agent: "outsider-1" } }), "send_message guard 同样有效");
  releaseManagedWhitelistForAgent(w1.owner);
});

test("follow_up_wait_timeout 成员仍在跑时不判 failed、保持 running 并登记挂起；成员收尾后只唤醒一次并恢复观察；手动 stop 不再唤醒", async (t) => {
  const tmp = withTempDir("b1-suspend-");
  t.after(() => tmp.cleanup());
  const wsPath = join(tmp.dir, "ws");
  mkdirSync(wsPath, { recursive: true });
  const { engine } = makeEngine(tmp.dir, makeRunner(), { teamWatchTimeoutMs: 10_000, teamFollowUpTimeoutMs: 30 });
  engine.disposed = false; engine.quarantined = false; engine.readOnly = false;
  const team = engine.teamRoster.hire({ workspaceId: "ws-b1", workspacePath: wsPath, name: "克制团队", charter: "测试", maxWorkers: 2, leaderSessionId: "lead-b1", sponsorSessionId: "sponsor-b1", at: AT });
  const a1 = engine.teamRoster.beginAssignment({ teamId: team.id, goal: "g", doneWhen: "d", at: AT }).assignment;
  assert.equal(engine.persistTeamState(), true);

  let followPending = true;
  let waitCalls = 0;
  engine.waitTeamTurnBounded = async () => {
    waitCalls += 1;
    return waitCalls === 1 ? { timedOut: false, waited: { end: { seq: 5, reason: { kind: "completed" } } } } : { timedOut: true };
  };
  engine.runner.leadFollowUpPending = async () => ({ hold: followPending, reason: "members_running" });
  engine.runner.reconcileTeamRoster = async () => {};
  engine.runner.tracker = { clearTurnIfIdle: () => {}, mark: () => ({ seq: 9 }), snapshot: () => ({ text: '' }) };
  engine.teamAssignmentFinalReport = () => null;

  await engine.watchTeamAssignment({ teamId: team.id, assignmentId: a1.id, sessionId: "lead-b1", baseline: { seq: 0 }, beforeTokens: { known: true } });
  const afterSuspend = engine.teamRoster.get(team.id).assignments.find((x) => x.id === a1.id);
  assert.equal(afterSuspend.state, "running", "超时不得把仍在跑成员的 assignment 判 failed");
  assert.equal(afterSuspend.stopReason || null, null);
  assert.equal(engine._teamWatchSuspensions.has(a1.id), true, "登记到内存挂起表");

  // 成员仍未停时：钩子触发也不唤醒
  engine.resumeSuspendedTeamWatches();
  await new Promise((r) => setTimeout(r, 10));
  const prompts = [];
  engine.ctx.get = ((orig) => (name) => (name === "sessionController" ? { prompt: async (req) => { prompts.push(req); return { ok: true }; } } : orig(name)))(engine.ctx.get.bind(engine.ctx));
  const rewatches = [];
  engine.watchTeamAssignment = async (opts) => { rewatches.push(opts); };

  // 成员收尾（followPending=false）→ 唤醒一次并重挂观察
  followPending = false;
  engine.resumeSuspendedTeamWatches();
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(prompts.length, 1);
  assert.equal(rewatches.length, 1);
  assert.equal(rewatches[0].assignmentId, a1.id);
  assert.equal(engine._teamWatchSuspensions.has(a1.id), false);

  // 直接对仍处于 running 的 a1 制造挂起记录并手动 stop：Map 清理，后续钩子不再唤醒
  engine._teamWatchSuspensions.set(a1.id, { teamId: team.id, assignmentId: a1.id, sessionId: "lead-b1", beforeTokens: {} });
  const st = engine.stopTeamAssignment({ assignmentId: a1.id, reason: "手动清理挂起交办", actorKind: "projectOwner" });
  assert.equal(st.ok, true);
  assert.equal(engine._teamWatchSuspensions.has(a1.id), false, "stop 后清理挂起记录，不再唤醒 Leader");
  engine.resumeSuspendedTeamWatches();
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(prompts.length, 1, "手动停止后不再发唤醒 prompt");
  engine.dispose();
});

test("resume 竞态防护：await 期间手动 stop 不发 prompt 不重挂；非 members_running hold 不误占 team_busy", async (t) => {
  const tmp = withTempDir("b1-race-");
  t.after(() => tmp.cleanup());
  const wsPath = join(tmp.dir, "ws"); mkdirSync(wsPath, { recursive: true });
  const { engine } = makeEngine(tmp.dir, makeRunner());
  engine.disposed = false; engine.quarantined = false; engine.readOnly = false;
  const team = engine.teamRoster.hire({ workspaceId: "ws-r", workspacePath: wsPath, name: "竞态组", charter: "t", maxWorkers: 1, leaderSessionId: "lead-r", at: AT });
  const a1 = engine.teamRoster.beginAssignment({ teamId: team.id, goal: "g", doneWhen: "d", at: AT }).assignment;
  assert.equal(engine.persistTeamState(), true);
  engine.teamAssignmentFinalReport = () => null;

  // 场景 A：leadFollowUpPending 在 await 期间触发 stopTeamAssignment，返回后不应 prompt、不应重挂
  const prompts = [];
  const rewatches = [];
  engine.ctx.get = ((orig) => (name) => (name === "sessionController" ? { prompt: async (req) => { prompts.push(req); return { ok: true }; } } : orig(name)))(engine.ctx.get.bind(engine.ctx));
  engine.watchTeamAssignment = async (opts) => { rewatches.push(opts); };
  engine.runner.tracker = { mark: () => ({ seq: 1 }) };
  const entry = { teamId: team.id, assignmentId: a1.id, sessionId: "lead-r", beforeTokens: {}, waking: true, lastPromptAt: Date.now() };
  engine._teamWatchSuspensions = new Map([[a1.id, entry]]);
  engine.runner.leadFollowUpPending = async () => {
    // 模拟用户在 Leader 等待查询期间手动 stop 了 assignment
    engine.teamRoster.finishAssignment({ teamId: team.id, assignmentId: a1.id, state: "failed", stopReason: "assignment_cancelled", summary: "手动停止", at: new Date().toISOString() });
    engine._teamWatchSuspensions.delete(a1.id);
    return { hold: true, reason: "lead_turn_running" };
  };
  const ok = await engine._resumeOneSuspendedTeamWatch(entry);
  assert.equal(ok, false);
  assert.equal(prompts.length, 0, "已手动停止的 assignment 不再发唤醒 prompt");
  assert.equal(rewatches.length, 0, "已手动停止的 assignment 不重挂 watcher");
});

test("coordinator.syncAgent 同画像早退路径：宿主中途挂载 interrupt_agent 时下一拍 beforeStep 自动同步一次且不反复重装", () => {
  const w = makeWorld({ withInterrupt: false });
  const fakeEngine = {
    projectOwners: { findActiveBySession: (sid) => (sid === w.ownerSessionId ? { sessionId: sid, role: "primary", state: "active" } : null) },
    isActiveProjectOwnerSession: (sid) => sid === w.ownerSessionId,
    isProjectOwnerStoodDown: () => false,
  };
  const c = createRoleSurfaceCoordinator({ ctx: w.ctx, engine: fakeEngine, logger: () => {} });
  c.beforeStep(w.owner);
  const s1 = w.tools._stats();
  c.beforeStep(w.owner);
  const s2 = w.tools._stats();
  assert.equal(s2.restrictCalls, s1.restrictCalls, `同画像稳定期幂等不重装：${s1.restrictCalls}->${s2.restrictCalls}`);

  w.inherited.set("interrupt_agent", completeDef("interrupt_agent", {
    type: "object", properties: { agent: { type: "string" } }, required: ["agent"],
  }));
  c.beforeStep(w.owner);
  const namesAfterMount = w.tools.getAll().map((x) => x.name);
  assert.equal(namesAfterMount.includes("interrupt_agent"), true, "HMR 新挂载后下一拍 Owner 面自动纳入 interrupt_agent");
  const s3 = w.tools._stats();
  c.beforeStep(w.owner);
  const s4 = w.tools._stats();
  assert.equal(s4.restrictCalls, s3.restrictCalls, "同步一次后再次幂等，不反复重装");
  releaseManagedWhitelistForAgent(w.owner);
});
