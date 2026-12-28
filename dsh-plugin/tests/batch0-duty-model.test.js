/**
 * batch0-duty-model.test.js — 0047 G9 模型规则（team model / hire / assign / 排除 Kimi）与
 * G10 nodePrompt 去重去泄漏。
 */
import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createHost } from "./helpers/host.mjs";
import { ClusterEngine, persistentTeamAssignmentPrompt } from "../lib/engine.js";
import { TeamRegistry } from "../lib/team.js";
import { PersistentTeamRegistry, PersistentTeamError } from "../lib/persistent-teams.js";
import { profileModel } from "../lib/catalog.js";
import { buildPlan, nodePrompt } from "../lib/planner.js";

// ---------------------------------------------------------------------------
// G9：持久团队名册 model 字段兼容与校验
// ---------------------------------------------------------------------------

function registryWith(teams = []) {
  return new PersistentTeamRegistry({
    now: () => Date.parse("2026-12-24T00:00:00.000Z"),
    makeId: () => "team_test_1",
    teams,
  });
}

function hiredTeam(over = {}) {
  return {
    id: "team_t1", workspaceId: "ws-1", workspacePath: "/tmp/ws-1", name: "核查组", charter: "核查证据",
    status: "active", maxWorkers: 2,
    leader: { sessionId: "leader-1", name: "组长" },
    sponsorSessionId: null, revision: 1,
    createdAt: "2026-12-24T00:00:00.000Z", updatedAt: "2026-12-24T00:00:00.000Z",
    retiredAt: null, retireReason: null, firingRequestedAt: null,
    usage: { input: 0, output: 0, cached: 0, known: true, updatedAt: null },
    assignments: [],
    ...over,
  };
}

test("G9: team/assignment model 持久化、无 model 不写键、非法值 422、v1 拒绝未知字段", () => {
  const reg = new PersistentTeamRegistry({
    now: () => Date.parse("2026-12-24T00:00:00.000Z"),
    makeId: () => `team_${Math.random().toString(16).slice(2)}`,
  });
  const plain = reg.hire({
    workspaceId: "ws-1", workspacePath: "/tmp/ws-1", name: "plain", charter: "无模型", maxWorkers: 2,
    leaderSessionId: "leader-plain",
  });
  assert.equal(Object.prototype.hasOwnProperty.call(plain, "model"), false, "未传 model 不应写 model 键");
  const assignedPlain = reg.beginAssignment({ teamId: plain.id, goal: "g", doneWhen: "d" });
  assert.equal(Object.prototype.hasOwnProperty.call(assignedPlain.assignment, "model"), false);

  const withModel = reg.hire({
    workspaceId: "ws-1", workspacePath: "/tmp/ws-1", name: "modelled", charter: "指定模型", maxWorkers: 2,
    leaderSessionId: "leader-model", model: "deepseek-official/deepseek-v4.1-flash",
  });
  assert.equal(withModel.model, "deepseek-official/deepseek-v4.1-flash");
  const begun = reg.beginAssignment({ teamId: withModel.id, goal: "g", doneWhen: "d", model: "minimax/minimax-m4" });
  assert.equal(begun.assignment.model, "minimax/minimax-m4");

  // toJSON -> fromJSON 保留字段；旧数据无 model 可读。
  const roundtrip = PersistentTeamRegistry.fromJSON(JSON.parse(JSON.stringify(reg.toJSON())), {
    now: () => Date.parse("2026-12-24T00:00:00.000Z"),
  });
  assert.equal(roundtrip.get(withModel.id).model, "deepseek-official/deepseek-v4.1-flash");
  assert.equal(roundtrip.get(plain.id).model, undefined);

  // 非法 model 抛 422 team_invalid。
  for (const bad of ["no-slash", "a/b/c", "", "a /b", { provider: "x", model: "" }]) {
    assert.throws(
      () => reg.hire({ workspaceId: "ws-1", workspacePath: "/tmp/ws-1", name: `bad-${Math.random()}`, charter: "x", maxWorkers: 1, leaderSessionId: `l-${Math.random()}`, model: bad }),
      (error) => error instanceof PersistentTeamError && error.status === 422 && error.details.field === "model",
      `非法 model ${JSON.stringify(bad)} 应被拒绝`,
    );
  }

  // 状态文件里的非法 model fail-closed；v1 不允许 model 可选字段。
  assert.throws(
    () => PersistentTeamRegistry.fromJSON({ version: 2, teams: [hiredTeam({ model: "broken" })] }),
    (error) => error instanceof PersistentTeamError && error.code === "team_state_invalid",
  );
  const loaded = PersistentTeamRegistry.fromJSON({ version: 2, teams: [hiredTeam({ model: "deepseek-official/deepseek-v4.1-flash" })] });
  assert.equal(loaded.get("team_t1").model, "deepseek-official/deepseek-v4.1-flash");
  assert.throws(
    () => PersistentTeamRegistry.fromJSON({ version: 1, teams: [hiredTeam({ model: "deepseek-official/deepseek-v4.1-flash" })] }),
    (error) => error instanceof PersistentTeamError && error.code === "team_state_invalid",
  );
  // v2 assignment.model 读回；v1 assignment 不允许。
  const withAssignment = PersistentTeamRegistry.fromJSON({
    version: 2,
    teams: [hiredTeam({
      assignments: [{
        id: "asg_1", state: "running", startedAt: "2026-12-24T00:00:00.000Z", endedAt: null,
        stopReason: null, summary: null, usage: { input: 0, output: 0, cached: 0, known: false },
        goal: "g", doneWhen: "d", model: "zhipu/glm-5",
      }],
    })],
  });
  assert.equal(withAssignment.get("team_t1").assignments[0].model, "zhipu/glm-5");
  assert.throws(
    () => PersistentTeamRegistry.fromJSON({
      version: 1,
      teams: [hiredTeam({
        assignments: [{
          id: "asg_1", state: "running", startedAt: "2026-12-24T00:00:00.000Z", endedAt: null,
          stopReason: null, summary: null, usage: { input: 0, output: 0, cached: 0, known: false },
          goal: "g", doneWhen: "d", model: "zhipu/glm-5",
        }],
      })],
    }),
    (error) => error instanceof PersistentTeamError && error.code === "team_state_invalid",
  );
  void registryWith;
});

// ---------------------------------------------------------------------------
// G9：engine teamHire model + selectModel fail-closed
// ---------------------------------------------------------------------------

class MinimalWorkspaceRegistry {
  constructor(records, { sessionHeader = () => null } = {}) {
    this.sessionHeader = sessionHeader;
    this.skipAttach = false;
    this.records = records.map((item) => ({
      id: item.id,
      path: item.path,
      defaultEnvironmentId: `env-${item.id}`,
      title: item.path,
      sessionIds: [...(item.sessionIds || [])],
    }));
    this.byId = new Map(this.records.map((item) => [item.id, item]));
    this.environments = {
      mainDirectory: (environmentId) => {
        const record = this.records.find((item) => item.defaultEnvironmentId === environmentId);
        if (!record) throw new Error(`environment unknown: ${environmentId}`);
        return record.path;
      },
    };
  }
  view(record) {
    const registry = this;
    return {
      id: record.id,
      defaultEnvironmentId: record.defaultEnvironmentId,
      title: record.title,
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
      get sessionIds() {
        return record.sessionIds.filter((sessionId) => {
          const cwd = registry.sessionHeader(sessionId);
          return typeof cwd !== "string" || resolve(cwd) === resolve(record.path);
        });
      },
      async attachSession(sessionId) {
        if (registry.skipAttach || record.sessionIds.includes(sessionId)) return;
        record.sessionIds.unshift(sessionId);
      },
      async detachSession(sessionId) { record.sessionIds = record.sessionIds.filter((id) => id !== sessionId); },
    };
  }
  list() { return this.records.map((record) => this.view(record)); }
  get(id) { const record = this.byId.get(id); return record ? this.view(record) : undefined; }
}

function teamHireHarness(t, { workspaces = [{ id: "ws-root", path: "/tmp/agent-cluster-test-ws" }], hostOptions = {} } = {}) {
  const host = createHost({ presetWriter: "set", presetResolve: "workspace-write", holdTurn: true, workspaces, ...hostOptions });
  host.services.delete("sandbox");
  const controller = host.services.get("sessionController");
  const presets = host.services.get("permissionPresets");
  delete presets.setPreset;
  presets.set = async (session, preset) => { host.calls.set.push({ session, preset }); session.preset = preset; return { accepted: true }; };
  presets.current = async (session) => session?.preset ?? null;
  const registry = new MinimalWorkspaceRegistry(workspaces, {
    sessionHeader: (sessionId) => host.sessions.get(sessionId)?.header?.cwd ?? null,
  });
  host.services.set("workspaceRegistry", registry);
  const originalCreate = controller.create.bind(controller);
  controller.create = async (request) => {
    const created = await originalCreate(request);
    if (request?.workspaceId !== undefined) {
      const workspace = registry.get(request.workspaceId);
      if (!workspace) throw new Error(`workspace not found: ${request.workspaceId}`);
      await workspace.attachSession(created.sessionId);
    }
    return created;
  };
  const originalResolve = controller.resolveAgent.bind(controller);
  controller.resolveAgent = async (sessionId) => {
    const resolved = await originalResolve(sessionId);
    const meta = host.sessions.get(sessionId);
    if (!meta) return resolved;
    if (!meta.session) meta.session = { id: sessionId, preset: meta.preset ?? null, header: meta.header || {} };
    return { ...resolved, agent: { ...(resolved?.agent || {}), session: meta.session } };
  };
  const dir = mkdtempSync(join(tmpdir(), "agent-cluster-b0-hire-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const teams = new TeamRegistry({ maxTeamSize: 8, cancelMember: async () => ({ canceled: true }) });
  const runner = { teams, tracker: {}, leadFollowUpPending: async () => ({ hold: false }) };
  const events = [];
  const store = { dir, listCampaigns: () => [], append: (...args) => events.push(args) };
  const engine = new ClusterEngine(host.ctx, { store, runner, config: {}, logger: () => {} });
  return { host, controller, engine, teams, runner, events, dir };
}

test("G9: teamHire 显式 model 调 selectModel 并在名册/返回体记录；未传 model 不调用、不写键", async (t) => {
  const { host, engine, dir } = teamHireHarness(t);
  const none = await engine.teamHire({ workspaceId: "ws-root", name: "无模型组", charter: "默认模型", maxWorkers: 1 });
  assert.equal(none.ok, true, none.error || "");
  assert.equal(host.calls.selectModel.length, 0, "未传 model 不调用 selectModel");
  assert.equal(Object.prototype.hasOwnProperty.call(none.team, "model"), false);
  assert.equal(Object.prototype.hasOwnProperty.call(none, "model"), false);
  const rosterNone = JSON.parse(readFileSync(join(dir, "teams.json"), "utf8")).teams.find((team) => team.name === "无模型组");
  assert.equal(Object.prototype.hasOwnProperty.call(rosterNone, "model"), false);

  const hired = await engine.teamHire({
    workspaceId: "ws-root", name: "模型组", charter: "显式模型", maxWorkers: 1,
    model: "deepseek-official/deepseek-v4.1-flash",
  });
  assert.equal(hired.ok, true, hired.error || "");
  assert.equal(hired.team.model, "deepseek-official/deepseek-v4.1-flash");
  assert.equal(hired.model, "deepseek-official/deepseek-v4.1-flash");
  const leaderSessionId = hired.team.leader.sessionId;
  assert.deepEqual(host.calls.selectModel.at(-1), {
    sessionId: leaderSessionId, provider: "deepseek-official", model: "deepseek-v4.1-flash",
  });
  assert.equal(host.calls.prompt.length, 0, "hire 阶段不得向 Leader 发首条 prompt");
  const roster = JSON.parse(readFileSync(join(dir, "teams.json"), "utf8")).teams.find((team) => team.id === hired.team.id);
  assert.equal(roster.model, "deepseek-official/deepseek-v4.1-flash");
  assert.equal(engine.teamView(engine.teamRoster.get(hired.team.id)).model, "deepseek-official/deepseek-v4.1-flash");
  assert.equal(engine.teamList().some((team) => team.model === "deepseek-official/deepseek-v4.1-flash"), true);

  const invalid = await engine.teamHire({
    workspaceId: "ws-root", name: "坏模型组", charter: "非法模型", maxWorkers: 1, model: "broken-model",
  });
  assert.equal(invalid.ok, false);
  assert.equal(invalid.status, 422);
  assert.equal(invalid.field, "model");
  const beforeCreate = host.calls.create.length;
  const invalidAgain = await engine.teamHire({
    workspaceId: "ws-root", name: "坏模型组", charter: "非法模型", maxWorkers: 1, model: "broken-model",
  });
  assert.equal(invalidAgain.ok, false);
  assert.equal(host.calls.create.length, beforeCreate, "非法 model 在创建会话前拒绝");
});

test("G9: teamHire selectModel 缺失/抛错/明确失败一律 fail-closed，不登记团队并返回 createdSessionId", async (t) => {
  {
    const { host, controller, engine, events } = teamHireHarness(t);
    const original = controller.selectModel;
    delete controller.selectModel;
    const missing = await engine.teamHire({
      workspaceId: "ws-root", name: "割模型组", charter: "缺 selectModel", maxWorkers: 1,
      model: "deepseek-official/deepseek-v4.1-flash",
    });
    assert.equal(missing.ok, false);
    assert.equal(missing.code, "team_leader_model_failed");
    assert.equal(missing.status, 503);
    assert.ok(missing.createdSessionId, "应带回残留会话 id");
    assert.equal(engine.teamList().length, 0, "不得登记团队");
    assert.equal(events.some(([kind]) => kind === "team.hired"), false);
    assert.equal(host.calls.prompt.length, 0);
    controller.selectModel = original;
  }
  {
    const { engine, events } = teamHireHarness(t, { hostOptions: { selectModelError: "provider 拒绝该模型" } });
    const failed = await engine.teamHire({
      workspaceId: "ws-root", name: "抛错组", charter: "selectModel 抛错", maxWorkers: 1,
      model: "deepseek-official/deepseek-v4.1-flash",
    });
    assert.equal(failed.ok, false);
    assert.equal(failed.code, "team_leader_model_failed");
    assert.equal(failed.status, 502);
    assert.ok(failed.createdSessionId);
    assert.match(String(failed.error), /provider 拒绝该模型/);
    assert.equal(engine.teamList().length, 0);
    assert.equal(events.some(([kind]) => kind === "team.hired"), false);
  }
  {
    const { controller, engine, events } = teamHireHarness(t);
    controller.selectModel = async () => ({ ok: false, error: "模型不可用" });
    const rejected = await engine.teamHire({
      workspaceId: "ws-root", name: "拒绝组", charter: "selectModel 明确失败", maxWorkers: 1,
      model: "deepseek-official/deepseek-v4.1-flash",
    });
    assert.equal(rejected.ok, false);
    assert.equal(rejected.code, "team_leader_model_failed");
    assert.equal(rejected.status, 502);
    assert.ok(rejected.createdSessionId);
    assert.match(String(rejected.error), /模型不可用/);
    assert.equal(engine.teamList().length, 0);
    assert.equal(events.some(([kind]) => kind === "team.hired"), false);
  }
});

// ---------------------------------------------------------------------------
// G9：engine teamAssign model 与 prompt 句
// ---------------------------------------------------------------------------

function assignHarness(t) {
  const dir = mkdtempSync(join(tmpdir(), "agent-cluster-b0-assign-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const teams = new TeamRegistry({ maxTeamSize: 8, cancelMember: async () => ({ canceled: true }) });
  const seeded = [];
  const runner = {
    teams,
    tracker: {},
    leadFollowUpPending: async () => ({ hold: false }),
    seedTeamDescendants: async (sessionId) => { seeded.push(sessionId); return { seeded: true, count: 0 }; },
    reconcileTeamRoster: async () => ({ checked: false }),
  };
  const prompts = [];
  const ctx = {
    get: (name) => (name === "sessionController"
      ? { prompt: async (payload) => { prompts.push(payload); return { ok: true }; } }
      : null),
  };
  const events = [];
  const store = { dir, listCampaigns: () => [], append: (...args) => events.push(args) };
  const engine = new ClusterEngine(ctx, { store, runner, config: {}, logger: () => {} });
  function seedTeam(name, { model } = {}) {
    const team = engine.teamRoster.hire({
      workspaceId: "/ws", workspacePath: "/ws", name, charter: "核查代码证据", maxWorkers: 2,
      leaderSessionId: `leader-${name}`, leaderName: "组长", sponsorSessionId: "po-1", at: engine.isoNow(),
      ...(model ? { model } : {}),
    });
    engine.ensureTeamRuntime(team);
    engine.persistTeamState();
    return team;
  }
  return { dir, engine, prompts, events, seedTeam };
}

test("G9: teamAssign model / team.model 生效、持久化 assignment.model 并写入 prompt 成员模型句", async (t) => {
  const { engine, prompts, seedTeam, dir } = assignHarness(t);
  const plain = seedTeam("plain");
  const first = await engine.teamAssign({
    teamId: plain.id, goal: "核查 diff", doneWhen: "逐条给证据",
    model: "deepseek-official/deepseek-v4.1-flash",
  });
  assert.equal(first.ok, true, first.error || "");
  assert.equal(first.assignment.model, "deepseek-official/deepseek-v4.1-flash");
  assert.equal(prompts.length, 1);
  const text = prompts[0].content[0].text;
  assert.ok(text.includes("本轮成员模型：provider=`deepseek-official`，model=`deepseek-v4.1-flash`；用原生 subagent 派成员时"));
  const roster = JSON.parse(readFileSync(join(dir, "teams.json"), "utf8")).teams.find((team) => team.id === plain.id);
  assert.equal(roster.assignments[0].model, "deepseek-official/deepseek-v4.1-flash");
  assert.equal(engine.teamView(engine.teamRoster.get(plain.id)).assignments[0].model, "deepseek-official/deepseek-v4.1-flash");
  engine.teamRoster.finishAssignment({
    teamId: plain.id, assignmentId: first.assignment.id, state: "completed", summary: "完成",
  });
  engine.persistTeamState();

  // 团队默认 model 在未传 model 时生效。
  const modelled = seedTeam("modelled", { model: "minimax/minimax-m4" });
  const inherited = await engine.teamAssign({ teamId: modelled.id, goal: "复核", doneWhen: "给证据" });
  assert.equal(inherited.ok, true, inherited.error || "");
  assert.equal(inherited.assignment.model, "minimax/minimax-m4");
  assert.ok(prompts.at(-1).content[0].text.includes("本轮成员模型：provider=`minimax`，model=`minimax-m4`"));
  engine.teamRoster.finishAssignment({
    teamId: modelled.id, assignmentId: inherited.assignment.id, state: "completed", summary: "完成",
  });
  engine.persistTeamState();

  // 本轮显式 model 覆盖团队默认。
  const second = await engine.teamAssign({
    teamId: modelled.id, goal: "再复核", doneWhen: "给证据", model: "zhipu/glm-5",
  });
  assert.equal(second.ok, true, second.error || "");
  assert.equal(second.assignment.model, "zhipu/glm-5");
  assert.ok(prompts.at(-1).content[0].text.includes("本轮成员模型：provider=`zhipu`，model=`glm-5`"));

  // 无任何模型：prompt 不含成员模型句；assignment 不写 model 键。
  const plain2 = seedTeam("plain2");
  const noModel = await engine.teamAssign({ teamId: plain2.id, goal: "无模型", doneWhen: "完成" });
  assert.equal(noModel.ok, true);
  assert.equal(Object.prototype.hasOwnProperty.call(noModel.assignment, "model"), false);
  assert.equal(prompts.at(-1).content[0].text.includes("本轮成员模型"), false);

  // 非法 model 422，不发 prompt。
  const promptCount = prompts.length;
  const invalid = await engine.teamAssign({ teamId: plain2.id, goal: "坏模型", doneWhen: "x", model: "bad" });
  assert.equal(invalid.ok, false);
  assert.equal(invalid.status, 422);
  assert.equal(invalid.field, "model");
  assert.equal(prompts.length, promptCount);
});

test("G9: persistentTeamAssignmentPrompt 读取 assignment.model || team.model，不重复塞价值观基线", () => {
  const team = { name: "证据组", charter: "核查代码证据", maxWorkers: 2, model: "deepseek-official/deepseek-v4.1-flash" };
  const assignment = { goal: "核查 diff", doneWhen: "逐条给证据", model: "zhipu/glm-5" };
  const withAssignment = persistentTeamAssignmentPrompt(team, assignment);
  assert.ok(withAssignment.includes("本轮成员模型：provider=`zhipu`，model=`glm-5`；用原生 subagent 派成员时"));
  const teamOnly = persistentTeamAssignmentPrompt(team, { goal: "核查 diff", doneWhen: "逐条给证据" });
  assert.ok(teamOnly.includes("本轮成员模型：provider=`deepseek-official`，model=`deepseek-v4.1-flash`"));
  const none = persistentTeamAssignmentPrompt({ name: "证据组", charter: "核查代码证据", maxWorkers: 2 }, { goal: "核查 diff", doneWhen: "逐条给证据" });
  assert.equal(none.includes("本轮成员模型"), false);
});

// ---------------------------------------------------------------------------
// G9：planner 非负责人自动选型与独立 family 候选排除 Kimi
// ---------------------------------------------------------------------------

function model(provider, id, tier, extra = {}) {
  return profileModel({
    provider,
    model: id,
    name: id,
    info: { context: { contextWindow: 256000 }, inputModalities: ["text"] },
    override: { tier, costTier: 4 - tier, latencyTier: tier, ...extra },
  });
}

const KIMI = model("kimi-coding", "kimi-k3", 3, { family: "kimi" });
const DEEPSEEK = model("deepseek-official", "deepseek-v4.1-flash", 2);
const GLM = model("zhipu", "glm-5", 2);

function request(over = {}) {
  return {
    objective: "整理审计结论并给出统一建议",
    workspace: { path: "/tmp/agent-cluster-test-ws", title: "test-ws", sessionId: "sess-root" },
    owner: { sessionId: "sess-root", name: "lead" },
    singleInterface: { sessionId: "sess-root" },
    stage: "S1",
    taskSpec: {
      uncertainty: "low", coupling: "independent", writeMode: "readOnly",
      risk: "r1", oracle: "machine", duration: "oneShot", shape: "homogeneous",
    },
    capacity: { execute: 4, integrate: 2, verify: 2, tool: 4 },
    policy: { nodeMode: "subagent", maxParallel: 2 },
    ...over,
  };
}

function r2Request(over = {}) {
  return request({
    stage: "S3",
    taskSpec: { ...request().taskSpec, writeMode: "partitioned", risk: "r2" },
    ...over,
  });
}

const ONE_UNIT = [{ title: "结论一", prompt: "读 a.md 给结论" }];
const TWO_UNITS = [{ title: "结论一", prompt: "读 a.md 给结论" }, { title: "结论二", prompt: "读 b.md 给结论" }];

test("G9: 非负责人自动选型排除 Kimi：只有 Kimi+DeepSeek 时自动非 r1 不要求异 family", () => {
  const planned = buildPlan(r2Request({ plan: { verify: true } }), TWO_UNITS, [KIMI, DEEPSEEK]);
  assert.equal(planned.ok, true, planned.errors.join("；"));
  assert.equal(planned.campaign.verification.requiresIndependentFamily, false, "排除 Kimi 后只有 1 个非 Kimi family，应自动降级");
  assert.ok(planned.campaign.notes.some((note) => /排除 Kimi/.test(note) && /独立上下文验收/.test(note)), planned.campaign.notes.join("；"));
  for (const node of planned.campaign.nodes) {
    assert.notEqual(node.model.family, "kimi");
    assert.equal(String(node.model.provider).startsWith("kimi"), false, `${node.id} 不得自动选 Kimi`);
  }
  // 显式 true 仍 fail-closed（不足 2 个非 Kimi family）。
  const explicit = buildPlan(r2Request({ verification: { independentFamily: true } }), TWO_UNITS, [KIMI, DEEPSEEK]);
  assert.equal(explicit.ok, false);
  assert.equal(explicit.campaign.verification.requiresIndependentFamily, true);
  assert.ok(explicit.errors.some((e) => /只有 1 个家族，无法满足独立验收家族/.test(e)), explicit.errors.join("；"));
});

test("G9: 有 GLM 时 r2 verifier 选非 Kimi 且非生产 family；自动选型优先非 Kimi 家族", () => {
  const planned = buildPlan(r2Request({ plan: { verify: true } }), ONE_UNIT, [KIMI, DEEPSEEK, GLM]);
  assert.equal(planned.ok, true, planned.errors.join("；"));
  assert.equal(planned.campaign.verification.requiresIndependentFamily, true, "2 个非 Kimi family 仍强制独立家族");
  const unit = planned.campaign.nodes.find((node) => node.kind === "unit");
  const verify = planned.campaign.nodes.find((node) => node.kind === "verify");
  assert.notEqual(unit.model.family, "kimi");
  assert.notEqual(verify.model.family, "kimi");
  assert.notEqual(verify.model.provider, "kimi-coding");
  assert.notEqual(verify.model.family, unit.model.family, "verifier family 应独立于生产 family");
  assert.equal(verify.familyIndependent, true);

  const r1 = buildPlan(request({ plan: { verify: true } }), TWO_UNITS, [KIMI, DEEPSEEK, GLM]);
  assert.equal(r1.ok, true, r1.errors.join("；"));
  const families = r1.campaign.nodes.filter((n) => n.model).map((n) => n.model.family);
  assert.equal(families.some((family) => family === "kimi" || family === "moonshot"), false, "自动选型不应选 Kimi 系");
  assert.ok(families.includes("zhipu"), "第二个单元应优先选 GLM 等非 Kimi 第二家族");
});

// ---------------------------------------------------------------------------
// G10：nodePrompt 去领域路径、目标去重
// ---------------------------------------------------------------------------

function countOccurrences(text, needle) {
  if (!needle) return 0;
  let count = 0;
  let index = 0;
  while ((index = text.indexOf(needle, index)) !== -1) { count += 1; index += needle.length; }
  return count;
}

test("G10: nodePrompt 单件目标与 doneWhen 只完整出现一次，且无项目专属硬编码目录", () => {
  const goal = "写一个300字复盘摘要";
  const doneWhen = "文件存在且>=300字";
  const campaign = { id: "c-single", objective: goal, constraints: [], nodes: [] };
  const node = {
    id: "u1", kind: "unit", title: goal, attemptId: "a1",
    taskText: `${goal}\n\n验收标准（doneWhen）：\n${doneWhen}`,
    writeScope: null,
  };
  const prompt = nodePrompt({ campaign, node, deps: [] });
  assert.equal(countOccurrences(prompt, goal), 1, `goal 应只出现一次：\n${prompt}`);
  assert.equal(countOccurrences(prompt, doneWhen), 1, `doneWhen 应只出现一次：\n${prompt}`);
  assert.equal(prompt.includes("campaign 目标："), false, "taskText 已含完整 goal 时省略 campaign 目标");
  assert.equal(prompt.includes("阶段任务："), false, "title 与 goal 相同则省略阶段任务");
  assert.equal(/apps\/<app>|work\/probes|work\/verify\//.test(prompt), false, "不得含项目专属硬编码目录");
  assert.ok(prompt.includes("attempt 根用途"), "仍保留 attempt 根通用用途说明");
  assert.ok(!prompt.includes("验收标准（doneWhen）：\n" + doneWhen) || prompt.indexOf("具体工作") < prompt.indexOf("验收标准（doneWhen）：\n" + doneWhen));
  // 非重复标题且任务不含目标时仍保留两行（兼容既有语义）。
  const distinct = nodePrompt({
    campaign: { id: "c-d", objective: "核对提示词", constraints: [], nodes: [] },
    node: { id: "u1", kind: "unit", title: "执行", taskText: "整理证据" },
    deps: [],
  });
  assert.ok(distinct.includes("campaign 目标：核对提示词"));
  assert.ok(distinct.includes("阶段任务：执行"));
  assert.ok(distinct.includes("具体工作：\n整理证据"));
});

test("G10: nodePrompt 显式 doneWhen 与 taskText 重复时不重复行", () => {
  const doneWhen = "每个结论都有可回读证据";
  const prompt = nodePrompt({
    campaign: { id: "c-done", objective: "核对", constraints: [], nodes: [] },
    node: {
      id: "u1", kind: "unit", title: "执行",
      taskText: `整理证据\n\n验收标准（doneWhen）：\n${doneWhen}`,
      doneWhen,
    },
    deps: [],
  });
  assert.equal(countOccurrences(prompt, doneWhen), 1);
  assert.ok(prompt.includes("验收标准（doneWhen）：\n" + doneWhen), "taskText 内的 doneWhen 保留");
});
