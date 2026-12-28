import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createHost } from "./helpers/host.mjs";
import { ClusterEngine } from "../lib/engine.js";
import { TeamRegistry } from "../lib/team.js";
import { MANAGED_ROLE_ALLOW_CANDIDATES } from "../lib/role-tool-profile.js";

const DEFAULT_WORKSPACES = [{ id: "ws-root", path: "/tmp/agent-cluster-test-ws" }];
const LEADER_ALLOW = [...MANAGED_ROLE_ALLOW_CANDIDATES.leader];

/**
 * 最小 WorkspaceRegistry 测试替身：只复刻 teamHire 依赖的契约（get/list/sessionIds/attachSession）。
 * 不是真实宿主验证；真实宿主行为仍需主 agent 真机复核。
 */
class MinimalWorkspaceRegistry {
  constructor(records, { sessionHeader = () => null } = {}) {
    this.sessionHeader = sessionHeader;
    this.skipAttach = false;
    this.calls = { get: [], list: [], attach: [] };
    this.records = records.map((item) => ({
      id: item.id,
      path: item.path,
      defaultEnvironmentId: `env-${item.id}`,
      title: item.title || item.path,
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
      // DSH 0.4 Workspace 实体：无 .path；主目录经 registry.environments.mainDirectory(defaultEnvironmentId)。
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
        registry.calls.attach.push({ workspaceId: record.id, sessionId });
        if (registry.skipAttach || record.sessionIds.includes(sessionId)) return;
        const cwd = registry.sessionHeader(sessionId);
        if (typeof cwd !== "string" || resolve(cwd) !== resolve(record.path)) {
          throw new Error(`cannot attach session ${sessionId} to workspace ${record.path}: cwd mismatch`);
        }
        record.sessionIds.unshift(sessionId);
      },
      async detachSession(sessionId) {
        record.sessionIds = record.sessionIds.filter((id) => id !== sessionId);
      },
    };
  }

  list() {
    this.calls.list.push({});
    return this.records.map((record) => this.view(record));
  }

  get(id) {
    this.calls.get.push(id);
    const record = this.byId.get(id);
    return record ? this.view(record) : undefined;
  }
}

function teamHireHarness(t, { workspaces = DEFAULT_WORKSPACES, hostOptions = {} } = {}) {
  const host = createHost({ presetWriter: "set", presetResolve: "workspace-write", holdTurn: true, workspaces, ...hostOptions });
  // 该假宿主默认不给 agent 挂 session 元数据；真实宿主有。补齐与 team-runner 测试相同的权限预设夹具。
  host.services.delete("sandbox");
  const controller = host.services.get("sessionController");
  const presets = host.services.get("permissionPresets");
  delete presets.setPreset;
  presets.set = async (session, preset) => {
    host.calls.set.push({ session, preset });
    session.preset = preset;
    return { accepted: true };
  };
  presets.current = async (session) => session?.preset ?? null;

  const registry = new MinimalWorkspaceRegistry(workspaces, {
    sessionHeader: (sessionId) => host.sessions.get(sessionId)?.header?.cwd ?? null,
  });
  host.services.set("workspaceRegistry", registry);

  const originalCreate = controller.create.bind(controller);
  controller.create = async (request) => {
    if (request?.workspaceId !== undefined && request?.cwd !== undefined) {
      throw new Error("session.create accepts workspaceId or cwd, not both");
    }
    const created = await originalCreate(request);
    if (request?.workspaceId !== undefined) {
      const workspace = registry.get(request.workspaceId);
      if (!workspace) throw new Error(`workspace not found: ${request.workspaceId}`);
      await workspace.attachSession(created.sessionId);
    }
    return created;
  };

  const resolutions = [];
  const originalResolve = controller.resolveAgent.bind(controller);
  controller.resolveAgent = async (sessionId) => {
    const resolved = await originalResolve(sessionId);
    const meta = host.sessions.get(sessionId);
    if (!meta) return resolved;
    if (!meta.session) meta.session = { id: sessionId, preset: meta.preset ?? null, header: meta.header || {} };
    const wrapped = { ...resolved, agent: { ...(resolved?.agent || {}), session: meta.session } };
    resolutions.push(sessionId);
    return wrapped;
  };

  const dir = mkdtempSync(join(tmpdir(), "agent-cluster-team-hire-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const teams = new TeamRegistry({ maxTeamSize: 8, cancelMember: async () => ({ canceled: true }) });
  const runner = { teams, tracker: {}, leadFollowUpPending: async () => ({ hold: false }) };
  const events = [];
  const store = { dir, listCampaigns: () => [], append: (...args) => events.push(args) };
  const engine = new ClusterEngine(host.ctx, { store, runner, config: {}, logger: () => {} });
  return { host, controller, registry, teams, runner, engine, store, events, dir, resolutions };
}

test("teamHire creates one real host session, applies workspace permission + lead tool surface, then registers runtime team", async (t) => {
  const { host, registry, teams, engine, dir } = teamHireHarness(t);
  try {
    const hired = await engine.teamHire({
      workspaceId: "ws-root", workspacePath: "/tmp/agent-cluster-test-ws", name: "常驻证据组",
      charter: "持续复核实现证据", maxWorkers: 2, leaderName: "证据组长", sponsorSessionId: "project-owner-session",
    });
    assert.equal(hired.ok, true, JSON.stringify(hired));
    assert.equal(hired.created, true);
    assert.equal(hired.team.status, "active");
    assert.equal(hired.team.workspaceId, "ws-root");
    assert.equal(hired.team.workspacePath, "/tmp/agent-cluster-test-ws");
    assert.equal(hired.team.leader.sessionId, "s1");
    assert.equal(host.calls.create.length, 1);
    assert.deepEqual(host.calls.create[0], { workspaceId: "ws-root" });
    assert.ok(!Object.hasOwn(host.calls.create[0], "cwd"), "create 不传 cwd");
    assert.ok(registry.get("ws-root").sessionIds.includes("s1"), "workspaceRegistry 已登记 leader 会话");
    assert.ok(host.calls.set.some((call) => call.session?.id === "s1" && call.preset === "workspace-write"));
    const surface = host.calls.toolRestrict.find((call) => call.agentId === "s1");
    assert.ok(surface, "lead tool surface was applied");
    assert.deepEqual(surface.deny, []);
    assert.ok(Array.isArray(surface.filter.allow), "leader 走 restrict({allow}) 白名单");
    assert.deepEqual([...surface.filter.allow], LEADER_ALLOW);
    for (const name of ["cluster_task", "subagent", "send_message", "list_agents", "cluster_peers", "cluster_peer_send", "web_fetch", "web_search"]) {
      assert.ok(surface.filter.allow.includes(name), `leader 白名单应含 ${name}`);
    }
    for (const name of ["cluster_team", "ask_user_question", "workflow", "subagent_fork", "session_send", "schedule_create"]) {
      assert.equal(surface.filter.allow.includes(name), false, `leader 白名单不应含 ${name}`);
    }
    assert.ok(host.calls.approvalPolicy.some((call) => call.policy === "never"));
    assert.ok(host.calls.prompt.length === 0, "hiring alone does not burn a leader turn");
    assert.equal(teams.peek("s1")?.teamSize, 2);
    assert.equal(teams.peek("s1")?.campaignId, hired.team.id);
    assert.equal(JSON.parse(readFileSync(join(dir, "teams.json"), "utf8")).teams.length, 1);
  } finally {
    await engine.dispose?.();
  }
});

test("teamHire resolves a path-form workspaceId through workspaceRegistry.list to native id and creates with workspaceId only", async (t) => {
  const nativeId = "90341abd-555f-47f6-8779-9f11ea6a4559";
  const workspacePath = "/tmp/agent-cluster-public-audit-ws";
  const { host, registry, engine } = teamHireHarness(t, { workspaces: [{ id: nativeId, path: workspacePath }] });
  try {
    // 旧 bug 触发条件：workspaceId === workspacePath（都是路径，不是宿主原生 id）。
    const hired = await engine.teamHire({
      workspaceId: workspacePath, workspacePath, name: "独立样本复核组", charter: "复核样本证据", maxWorkers: 1,
    });
    assert.equal(hired.ok, true, JSON.stringify(hired));
    assert.equal(hired.team.status, "active");
    assert.equal(hired.team.workspaceId, nativeId);
    assert.equal(hired.team.workspacePath, workspacePath);
    assert.equal(host.calls.create.length, 1);
    assert.deepEqual(host.calls.create[0], { workspaceId: nativeId });
    assert.ok(!Object.hasOwn(host.calls.create[0], "cwd"), "create 不得同时收到 cwd");
    assert.ok(registry.calls.get.includes(workspacePath), "先按传入 path 查 get，未命中");
    assert.ok(registry.calls.list.length >= 1, "随后从 workspaceRegistry.list 找到原生实体");
    assert.ok(registry.get(nativeId).sessionIds.includes("s1"));
    assert.equal(JSON.parse(readFileSync(join(engine.store.dir, "teams.json"), "utf8")).teams[0].workspaceId, nativeId);
  } finally {
    await engine.dispose?.();
  }
});

test("DSH 0.4 Workspace 实体（defaultEnvironmentId + environments.mainDirectory）在含中文路径下 get/list 均可设岗", async (t) => {
  const nativeId = "90341abd-555f-47f6-8779-9f11ea6a4558";
  const workspacePath = "/tmp/集群治理-中文工作区-回归";
  const { host, registry, engine } = teamHireHarness(t, { workspaces: [{ id: nativeId, path: workspacePath }] });
  try {
    const direct = registry.get(nativeId);
    assert.equal(direct.id, nativeId);
    assert.equal("path" in direct, false, "0.4 实体不带 .path");
    assert.equal(registry.environments.mainDirectory(direct.defaultEnvironmentId), workspacePath);

    // 1) 通过原生稳定 id 设岗：get 返回带 record 的原生形状必须仍能识别 id/path。
    const byId = await engine.teamHire({
      workspaceId: nativeId, workspacePath, name: "中文路径原生形状组", charter: "复核原生 WorkspaceEntity",
      maxWorkers: 1,
    });
    assert.equal(byId.ok, true, JSON.stringify(byId));
    assert.equal(byId.team.workspaceId, nativeId);
    assert.equal(host.calls.create[0]?.workspaceId, nativeId);

    // 2) 通过含中文的路径设岗：get(path) 未命中后由 list 的原生实体按路径解析成 id。
    const byPath = await engine.teamHire({
      workspaceId: workspacePath, workspacePath, name: "中文路径列表解析组", charter: "复核含中文路径归属",
      maxWorkers: 1,
    });
    assert.equal(byPath.ok, true, JSON.stringify(byPath));
    assert.equal(byPath.team.workspaceId, nativeId);
    assert.equal(host.calls.create[1]?.workspaceId, nativeId);
    assert.ok(registry.calls.get.includes(workspacePath), "路径先查 get（真实宿主由 resolveByPath/list 兜底）");
    assert.ok(registry.calls.list.length >= 1, "get(path) 未命中后走 list 原生实体核对");
    assert.equal(registry.get(nativeId).sessionIds.includes(byPath.team.leader.sessionId), true);
  } finally {
    await engine.dispose?.();
  }
});

test("teamHire registers the team active only after cwd and workspace sessionIds readback", async (t) => {
  const { registry, engine, resolutions, host } = teamHireHarness(t);
  try {
    let atHire = null;
    const originalHire = engine.teamRoster.hire.bind(engine.teamRoster);
    engine.teamRoster.hire = (input) => {
      atHire = {
        rosterBefore: engine.teamRoster.list().length,
        resolvesBefore: resolutions.length,
        attachedBefore: registry.get(input.workspaceId).sessionIds.includes(input.leaderSessionId),
        workspaceId: input.workspaceId,
        workspacePath: input.workspacePath,
      };
      return originalHire(input);
    };
    const hired = await engine.teamHire({
      workspaceId: "ws-root", workspacePath: "/tmp/agent-cluster-test-ws", name: "回读后设岗组",
      charter: "只验证回读顺序", maxWorkers: 1,
    });
    assert.equal(hired.ok, true, JSON.stringify(hired));
    assert.equal(hired.team.status, "active");
    assert.ok(atHire, "roster.hire was called");
    assert.equal(atHire.rosterBefore, 0, "回读前未登记团队");
    assert.ok(atHire.resolvesBefore >= 1, "登记团队前已回读 resolveAgent cwd");
    assert.equal(atHire.attachedBefore, true, "登记团队前 workspace sessionIds 已包含新会话");
    assert.equal(atHire.workspaceId, "ws-root");
    assert.equal(atHire.workspacePath, "/tmp/agent-cluster-test-ws");
    assert.ok(host.calls.create.length === 1);
  } finally {
    await engine.dispose?.();
  }
});

test("teamHire fails without registering team when resolveAgent cwd mismatches, and reports createdSessionId", async (t) => {
  const { controller, registry, teams, engine, events } = teamHireHarness(t);
  try {
    const originalResolve = controller.resolveAgent;
    controller.resolveAgent = async (sessionId) => {
      const resolved = await originalResolve(sessionId);
      return {
        ...resolved,
        agent: {
          ...(resolved?.agent || {}),
          session: { ...(resolved?.agent?.session || {}), header: { ...(resolved?.agent?.session?.header || {}), cwd: "/tmp/agent-cluster-wrong-ws" } },
        },
      };
    };
    const hired = await engine.teamHire({
      workspaceId: "ws-root", workspacePath: "/tmp/agent-cluster-test-ws", name: "错位组",
      charter: "验证 cwd 不一致 fail-closed", maxWorkers: 1,
    });
    assert.equal(hired.ok, false);
    assert.equal(hired.code, "team_leader_workspace_mismatch");
    assert.equal(hired.createdSessionId, "s1");
    assert.match(hired.error, /header\.cwd/);
    assert.match(hired.error, /s1/);
    assert.equal(engine.teamRoster.list().length, 0, "不注册 teams 名册");
    assert.equal(teams.peek("s1"), null, "不登记 TeamRegistry");
    assert.ok(!events.some(([kind]) => kind === "team.hired"), "不记 team.hired ledger");
    assert.equal(existsSync(join(engine.store.dir, "teams.json")), false);
    assert.ok(registry.get("ws-root").sessionIds.includes("s1"), "残留会话仍在 workspace 中，未清理/迁移");
  } finally {
    await engine.dispose?.();
  }
});

test("teamHire fails without registering team when workspace sessionIds lacks the new session, and reports createdSessionId", async (t) => {
  const { registry, teams, engine, events } = teamHireHarness(t);
  try {
    registry.skipAttach = true;
    const hired = await engine.teamHire({
      workspaceId: "ws-root", workspacePath: "/tmp/agent-cluster-test-ws", name: "未挂载组",
      charter: "验证 workspace attach 缺失 fail-closed", maxWorkers: 1,
    });
    assert.equal(hired.ok, false);
    assert.equal(hired.code, "team_leader_session_unattached");
    assert.equal(hired.createdSessionId, "s1");
    assert.match(hired.error, /sessionIds/);
    assert.match(hired.error, /s1/);
    assert.equal(engine.teamRoster.list().length, 0, "不注册 teams 名册");
    assert.equal(teams.peek("s1"), null, "不登记 TeamRegistry");
    assert.ok(!events.some(([kind]) => kind === "team.hired"), "不记 team.hired ledger");
    assert.equal(existsSync(join(engine.store.dir, "teams.json")), false);
    assert.ok(!registry.get("ws-root").sessionIds.includes("s1"));
  } finally {
    await engine.dispose?.();
  }
});

test("teamHire fails closed on workspacePath mismatch or path without a native workspace entity", async (t) => {
  const nativeId = "99e5bf0a-1111-4222-8333-9444aabbccdd";
  const workspacePath = "/tmp/agent-cluster-native-ws";
  const { host, engine } = teamHireHarness(t, { workspaces: [{ id: nativeId, path: workspacePath }] });
  try {
    const mismatch = await engine.teamHire({
      workspaceId: nativeId, workspacePath: "/tmp/agent-cluster-other-ws", name: "路径错配组",
      charter: "workspacePath 必须与实体一致", maxWorkers: 1,
    });
    assert.equal(mismatch.ok, false);
    assert.equal(mismatch.code, "team_workspace_path_mismatch");
    assert.equal(mismatch.status, 409);
    assert.match(mismatch.error, /workspacePath/);
    assert.match(mismatch.error, new RegExp(workspacePath.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));

    const pathOnly = "/tmp/agent-cluster-not-registered-ws";
    const missing = await engine.teamHire({
      workspaceId: pathOnly, workspacePath: pathOnly, name: "无实体组",
      charter: "未注册路径不能建原生会话", maxWorkers: 1,
    });
    assert.equal(missing.ok, false);
    assert.equal(missing.code, "team_workspace_not_registered");
    assert.equal(missing.status, 422);
    assert.match(missing.error, /workspaceRegistry/);

    assert.equal(host.calls.create.length, 0, "没有原生实体/路径错配时不创建会话");
    assert.equal(engine.teamRoster.list().length, 0);
  } finally {
    await engine.dispose?.();
  }
});

test("项目默认并行度限额：默认5、按项目隔离、setter 落盘落账与幂等、调低不杀、draining 仍计数", async (t) => {
  const workspaces = [
    { id: "ws-a", path: "/tmp/agent-cluster-parallelism-a" },
    { id: "ws-b", path: "/tmp/agent-cluster-parallelism-b" },
  ];
  const { host, engine, dir, events } = teamHireHarness(t, { workspaces });
  try {
    assert.equal(engine.projectTeamCapacity("ws-a").limit, 5);
    assert.equal(engine.projectTeamCapacity("ws-a").configured, false);

    const hired = [];
    for (let i = 1; i <= 5; i += 1) {
      const result = await engine.teamHire({
        workspaceId: "ws-a", name: `并行度默认组${i}`, charter: `默认5名额第${i}队`, maxWorkers: 1,
      });
      assert.equal(result.ok, true, JSON.stringify(result));
      hired.push(result.team);
    }
    const full = engine.projectTeamCapacity("ws-a");
    assert.deepEqual({ limit: full.limit, counted: full.counted, remaining: full.remaining, over: full.overCapacity }, {
      limit: 5, counted: 5, remaining: 0, over: false,
    });
    const beforeReject = host.calls.create.length;
    const sixth = await engine.teamHire({
      workspaceId: "ws-a", name: "并行度第六组", charter: "应被默认5拒绝", maxWorkers: 1,
    });
    assert.equal(sixth.ok, false);
    assert.equal(sixth.code, "PROJECT_TEAM_LIMIT");
    assert.equal(sixth.status, 409);
    assert.equal(host.calls.create.length, beforeReject, "限额拒绝发生在 sessionController.create 之前");
    assert.match(sixth.error, /当前并行度上限 5，默认/);

    // 项目间隔离：ws-b 仍按默认 5，不被 ws-a 计数拖累。
    const other = await engine.teamHire({ workspaceId: "ws-b", name: "另一个项目组", charter: "独立项目", maxWorkers: 1 });
    assert.equal(other.ok, true, JSON.stringify(other));
    assert.equal(engine.projectTeamCapacity("ws-b").counted, 1);
    assert.equal(engine.projectTeamCapacity("ws-b").limit, 5);

    // 调低到 2：当前 5 队 → over_capacity（只暂停新增准入，配置仍可编辑），既有团队不被终止。
    const lowered = await engine.setProjectParallelism({ workspaceId: "ws-a", limit: 2, actor: { principalId: "human:owner" } });
    assert.equal(lowered.ok, true, JSON.stringify(lowered));
    assert.equal(lowered.changed, true);
    assert.equal(lowered.ledgerRecorded, true);
    assert.equal(lowered.previousLimit, 5);
    assert.equal(lowered.previousConfigured, false);
    assert.equal(lowered.limit, 2);
    assert.equal(lowered.projectCapacity.counted, 5);
    assert.equal(lowered.projectCapacity.overCapacity, true);
    assert.equal(lowered.projectCapacity.status, "over_capacity");
    assert.equal(lowered.projectCapacity.readOnly, false, "超限只暂停新增准入，不是配置只读");
    assert.equal(engine.teamRoster.list().filter((team) => team.workspaceId === "ws-a" && team.status === "active").length, 5,
      "调低限额不杀既有团队");
    const persisted = JSON.parse(readFileSync(join(dir, "project-parallelism.json"), "utf8"));
    assert.equal(persisted.projects["ws-a"].limit, 2);
    assert.equal(persisted.projects["ws-b"], undefined, "只写被修改的项目");
    const eventsAfterSet = events.filter(([kind]) => kind === "project.parallelism.updated");
    assert.equal(eventsAfterSet.length, 1);
    assert.equal(eventsAfterSet[0][1], null);
    assert.deepEqual(eventsAfterSet[0][2], {
      workspaceId: "ws-a", from: 5, fromConfigured: false, to: 2, by: "human:owner", at: lowered.updatedAt,
    });

    // 同值幂等：不写盘、不记账、返回 changed:false。
    const same = await engine.setProjectParallelism({ workspaceId: "ws-a", limit: 2, actor: { principalId: "human:other" } });
    assert.equal(same.ok, true);
    assert.equal(same.changed, false);
    assert.equal(same.updatedBy, "human:owner");
    assert.equal(same.updatedAt, lowered.updatedAt);
    assert.equal(events.filter(([kind]) => kind === "project.parallelism.updated").length, 1);

    // 超限期间仍可调高/调低（不因 overCapacity 变成只读）；每次变更都落账。
    const raised = await engine.setProjectParallelism({ workspaceId: "ws-a", limit: 6, actor: { principalId: "human:owner" } });
    assert.equal(raised.ok, true, JSON.stringify(raised));
    assert.equal(raised.changed, true);
    assert.equal(raised.projectCapacity.readOnly, false);
    const raisedAgain = await engine.setProjectParallelism({ workspaceId: "ws-a", limit: 2, actor: { principalId: "human:owner" } });
    assert.equal(raisedAgain.ok, true, JSON.stringify(raisedAgain));
    assert.equal(raisedAgain.projectCapacity.overCapacity, true);
    assert.equal(raisedAgain.projectCapacity.readOnly, false);
    assert.equal(events.filter(([kind]) => kind === "project.parallelism.updated").length, 3);

    // 超出/达到限额仍拒绝新增：此时 ws-a 5 队 > 2，直接拒绝。
    const stillFull = await engine.teamHire({ workspaceId: "ws-a", name: "超限新增组", charter: "应被拒绝", maxWorkers: 1 });
    assert.equal(stillFull.code, "PROJECT_TEAM_LIMIT");
    assert.match(stillFull.error, /当前并行度上限 2，按项目配置/);

    // draining 团队继续占名额：给第 1 队挂 running assignment 后撤岗，status=draining 且 counted 仍为 5。
    const firstTeam = hired[0];
    engine.teamRoster.beginAssignment({ teamId: firstTeam.id, goal: "在飞工作", doneWhen: "收口", at: new Date().toISOString() });
    const firstFire = engine.teamFire({ teamId: firstTeam.id, reason: "收敛后撤岗" });
    assert.equal(firstFire.ok, true, JSON.stringify(firstFire));
    assert.notEqual(firstFire.team.status, "active");
    assert.equal(firstFire.team.status, "draining");
    assert.equal(engine.projectTeamCapacity("ws-a").counted, 5, "draining 团队仍占并行度名额");

    // 退役 2..4 后：draining 第1队 + active 第5队 = 2，仍卡在自定义上限 2。
    for (const team of hired.slice(1, 4)) {
      const fired = engine.teamFire({ teamId: team.id, reason: "释放名额" });
      assert.equal(fired.ok, true, JSON.stringify(fired));
      assert.equal(fired.team.status, "retired");
    }
    const atCustomLimit = engine.projectTeamCapacity("ws-a");
    assert.deepEqual({ active: atCustomLimit.active, draining: atCustomLimit.draining, counted: atCustomLimit.counted }, {
      active: 1, draining: 1, counted: 2,
    });
    const customFull = await engine.teamHire({ workspaceId: "ws-a", name: "自定义上限满额组", charter: "应被拒绝", maxWorkers: 1 });
    assert.equal(customFull.code, "PROJECT_TEAM_LIMIT");

    // 再退役第 5 队 → counted=1 < 2，恢复准入；新队加入后 counted=2。
    const fifthFire = engine.teamFire({ teamId: hired[4].id, reason: "释放自定义名额" });
    assert.equal(fifthFire.ok, true, JSON.stringify(fifthFire));
    assert.equal(engine.projectTeamCapacity("ws-a").counted, 1);
    const allowed = await engine.teamHire({ workspaceId: "ws-a", name: "释放后新增组", charter: "自定义上限下可再设一队", maxWorkers: 1 });
    assert.equal(allowed.ok, true, JSON.stringify(allowed));
    assert.equal(engine.projectTeamCapacity("ws-a").counted, 2);
    assert.equal(engine.projectTeamCapacity("ws-b").counted, 1, "ws-a 的调低/撤岗不影响 ws-b");
  } finally {
    await engine.dispose?.();
  }
});

test("并行度配置损坏 fail-closed：阻塞新增常驻团队与修改，不静默回默认；修复后无需重启恢复", async (t) => {
  const { host, engine, dir } = teamHireHarness(t);
  try {
    const file = join(dir, "project-parallelism.json");
    writeFileSync(file, "{broken");
    const broken = engine.projectTeamCapacity("ws-root");
    assert.equal(broken.status, "state_invalid");
    assert.equal(broken.limit, null);
    assert.equal(broken.remaining, null);
    assert.equal(broken.readOnly, true);
    assert.match(broken.message, /配置损坏/);

    const hire = await engine.teamHire({
      workspaceId: "ws-root", name: "损坏配置组", charter: "应拒绝", maxWorkers: 1,
    });
    assert.equal(hire.ok, false);
    assert.equal(hire.code, "project_parallelism_state_invalid");
    assert.equal(hire.status, 409);
    assert.equal(host.calls.create.length, 0, "损坏时不得创建 Leader 会话");

    const set = await engine.setProjectParallelism({ workspaceId: "ws-root", limit: 3 });
    assert.equal(set.ok, false);
    assert.equal(set.code, "project_parallelism_state_invalid");
    assert.equal(set.status, 409);
    assert.equal(readFileSync(file, "utf8"), "{broken", "损坏文件保持原样，不覆盖不删除");

    // 修复配置（不重启引擎）：读盘每次现读，立即恢复准入。
    writeFileSync(file, JSON.stringify({
      version: 1, projects: { "ws-root": { limit: 1, updatedAt: new Date().toISOString(), updatedBy: "human:fix" } },
    }));
    const fixed = engine.projectTeamCapacity("ws-root");
    assert.equal(fixed.status, "within_limit");
    assert.equal(fixed.limit, 1);
    const allowed = await engine.teamHire({ workspaceId: "ws-root", name: "修复后首队", charter: "修复可恢复", maxWorkers: 1 });
    assert.equal(allowed.ok, true, JSON.stringify(allowed));

    // 校验错误不写盘：路径/未知 id/非法 limit 均 4xx，文件仍是修复后的配置。
    const beforeText = readFileSync(file, "utf8");
    const badPath = await engine.setProjectParallelism({ workspaceId: "/tmp/not-a-stable-id", limit: 4 });
    assert.equal(badPath.status, 422);
    const unknown = await engine.setProjectParallelism({ workspaceId: "ws-missing", limit: 4 });
    assert.equal(unknown.status, 422);
    assert.equal(unknown.code, "project_parallelism_unknown_workspace");
    const badLimit = await engine.setProjectParallelism({ workspaceId: "ws-root", limit: 0 });
    assert.equal(badLimit.status, 422);
    assert.equal(badLimit.code, "project_parallelism_invalid_limit");
    assert.equal(readFileSync(file, "utf8"), beforeText);
  } finally {
    await engine.dispose?.();
  }
});

test("并行度 setter 只读拒绝，不写盘不落账", async (t) => {
  const { engine, dir, events } = teamHireHarness(t);
  try {
    engine.readOnly = true;
    const result = await engine.setProjectParallelism({ workspaceId: "ws-root", limit: 4 });
    assert.equal(result.ok, false);
    assert.equal(result.status, 503);
    assert.equal(result.code, "state_read_only");
    assert.equal(existsSync(join(dir, "project-parallelism.json")), false);
    assert.equal(events.filter(([kind]) => kind === "project.parallelism.updated").length, 0);
  } finally {
    await engine.dispose?.();
  }
});

test("teamHire 并发准入：6 队并发只成功 5 队，跨 workspace 不互阻，余额与名册不越限", async (t) => {
  const workspaces = [
    { id: "ws-a", path: "/tmp/agent-cluster-concurrent-a" },
    { id: "ws-b", path: "/tmp/agent-cluster-concurrent-b" },
  ];
  const { host, controller, engine, events, dir } = teamHireHarness(t, { workspaces });
  try {
    let createAttempts = 0;
    let signalFirst;
    const firstStarted = new Promise((resolve) => { signalFirst = resolve; });
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    const originalCreate = controller.create;
    controller.create = async (request) => {
      createAttempts += 1;
      if (createAttempts === 1) {
        signalFirst();
        await gate;
      }
      return originalCreate(request);
    };
    const pending = Array.from({ length: 6 }, (_, index) => engine.teamHire({
      workspaceId: "ws-a", name: `并发准入组${index}`, charter: "并发容量验证", maxWorkers: 1,
    }));
    await firstStarted;
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(createAttempts, 1, "同一 workspace 同时只允许一队进入容量检查后的创建阶段");

    const otherPromise = engine.teamHire({
      workspaceId: "ws-b", name: "并行其他项目组", charter: "跨 workspace 独立", maxWorkers: 1,
    });
    const other = await Promise.race([
      otherPromise,
      new Promise((resolve) => setTimeout(() => resolve({ timeout: true }), 1000)),
    ]);
    assert.notEqual(other.timeout, true, "ws-a 的准入闸不得阻塞 ws-b");
    assert.equal(other.ok, true, JSON.stringify(other));
    assert.equal(createAttempts, 2, "ws-b 已单独完成创建");

    release();
    const results = await Promise.all(pending);
    assert.equal(results.filter((result) => result.ok).length, 5);
    const rejected = results.filter((result) => !result.ok);
    assert.equal(rejected.length, 1);
    assert.equal(rejected[0].code, "PROJECT_TEAM_LIMIT");
    assert.equal(rejected[0].status, 409);
    assert.equal(host.calls.create.filter((call) => call.workspaceId === "ws-a").length, 5, "被限额拒绝的队不得创建会话");
    assert.equal(events.filter(([kind, , payload]) => kind === "team.hired" && payload.workspaceId === "ws-a").length, 5);
    assert.equal(events.filter(([kind, , payload]) => kind === "team.hired" && payload.workspaceId === "ws-b").length, 1);
    assert.equal(engine.teamRoster.list().filter((team) => team.workspaceId === "ws-a").length, 5);
    assert.equal(JSON.parse(readFileSync(join(dir, "teams.json"), "utf8")).teams.filter((team) => team.workspaceId === "ws-a").length, 5);
    assert.equal(engine.projectTeamCapacity("ws-a").counted, 5);
    assert.equal(engine.projectTeamCapacity("ws-b").counted, 1);
  } finally {
    await engine.dispose?.();
  }
});

test("teamHire 同名并发最多一队成功；创建失败释放准入闸，后续请求可继续", async (t) => {
  const { host, controller, engine } = teamHireHarness(t);
  try {
    let createAttempts = 0;
    let signalFirst;
    const firstStarted = new Promise((resolve) => { signalFirst = resolve; });
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    const originalCreate = controller.create;
    controller.create = async (request) => {
      createAttempts += 1;
      if (createAttempts === 1) {
        signalFirst();
        await gate;
      }
      return originalCreate(request);
    };
    const pending = [1, 2, 3].map(() => engine.teamHire({
      workspaceId: "ws-root", name: "同名并发组", charter: "同名只能一队", maxWorkers: 1,
    }));
    await firstStarted;
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(createAttempts, 1);
    release();
    const sameName = await Promise.all(pending);
    assert.equal(sameName.filter((result) => result.ok).length, 1);
    assert.deepEqual(sameName.filter((result) => !result.ok).map((result) => result.code), ["team_name_conflict", "team_name_conflict"]);
    assert.equal(createAttempts, 1, "同名失败发生在创建会话之前");
    assert.equal(engine.teamRoster.list().length, 1);
    assert.equal(host.calls.create.length, 1);

    // 第一次创建抛出：准入闸必须释放，第二个请求才能继续并真正建队。
    let failureAttempts = 0;
    let signalFailure;
    const failureStarted = new Promise((resolve) => { signalFailure = resolve; });
    let releaseFailure;
    const failureGate = new Promise((resolve) => { releaseFailure = resolve; });
    const wrappedAfterName = controller.create;
    controller.create = async (request) => {
      if (request?.workspaceId === "ws-root" && failureAttempts === 0) {
        failureAttempts += 1;
        signalFailure();
        await failureGate;
        throw new Error("injected create failure");
      }
      return wrappedAfterName(request);
    };
    const failing = engine.teamHire({
      workspaceId: "ws-root", name: "失败释放组", charter: "失败后仍可继续", maxWorkers: 1,
    });
    await failureStarted;
    const follower = engine.teamHire({
      workspaceId: "ws-root", name: "失败后继续组", charter: "验证失败释放锁", maxWorkers: 1,
    });
    await new Promise((resolve) => setImmediate(resolve));
    releaseFailure();
    const failed = await failing;
    assert.equal(failed.ok, false);
    assert.equal(failed.code, "team_leader_session_failed");
    const followerOutcome = await Promise.race([
      follower.then((result) => ({ result })),
      new Promise((resolve) => setTimeout(() => resolve({ timeout: true }), 1000)),
    ]);
    assert.notEqual(followerOutcome.timeout, true, "失败的 teamHire 不得把锁留在 finally 之外");
    assert.equal(followerOutcome.result.ok, true, JSON.stringify(followerOutcome.result));
    assert.equal(engine.teamRoster.list().length, 2);
  } finally {
    await engine.dispose?.();
  }
});

test("setProjectParallelism 并发整表互斥：不同/相同 workspace 的并发修改都不丢更新", async (t) => {
  const workspaces = [
    { id: "ws-a", path: "/tmp/agent-cluster-setter-a" },
    { id: "ws-b", path: "/tmp/agent-cluster-setter-b" },
  ];
  const { engine, dir, events } = teamHireHarness(t, { workspaces });
  try {
    const [first, second] = await Promise.all([
      engine.setProjectParallelism({ workspaceId: "ws-a", limit: 2, actor: { principalId: "human:a" } }),
      engine.setProjectParallelism({ workspaceId: "ws-b", limit: 3, actor: { principalId: "human:b" } }),
    ]);
    assert.equal(first.ok, true, JSON.stringify(first));
    assert.equal(second.ok, true, JSON.stringify(second));
    const cross = JSON.parse(readFileSync(join(dir, "project-parallelism.json"), "utf8"));
    assert.equal(cross.projects["ws-a"].limit, 2);
    assert.equal(cross.projects["ws-b"].limit, 3);

    const before = events.filter(([kind]) => kind === "project.parallelism.updated").length;
    const sameWorkspace = await Promise.all([
      engine.setProjectParallelism({ workspaceId: "ws-a", limit: 6, actor: { principalId: "human:a" } }),
      engine.setProjectParallelism({ workspaceId: "ws-a", limit: 7, actor: { principalId: "human:a" } }),
    ]);
    assert.ok(sameWorkspace.every((result) => result.ok && result.changed === true), JSON.stringify(sameWorkspace));
    const appended = events.filter(([kind]) => kind === "project.parallelism.updated").slice(before);
    assert.deepEqual(appended.map(([, , payload]) => payload.to), [6, 7], "同 workspace 并发 setter 也须逐个基于最新表应用");
    const finalTable = JSON.parse(readFileSync(join(dir, "project-parallelism.json"), "utf8"));
    assert.equal(finalTable.projects["ws-a"].limit, 7);
    assert.equal(finalTable.projects["ws-b"].limit, 3);
  } finally {
    await engine.dispose?.();
  }
});

test("同一 workspace 的 teamHire 与 setProjectParallelism 串行且不死锁", async (t) => {
  const { controller, engine } = teamHireHarness(t);
  try {
    let signalStarted;
    const started = new Promise((resolve) => { signalStarted = resolve; });
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    const originalCreate = controller.create;
    controller.create = async (request) => {
      signalStarted();
      await gate;
      return originalCreate(request);
    };
    const hirePromise = engine.teamHire({
      workspaceId: "ws-root", name: "串行准入组", charter: "与 setter 共用 workspace 闸", maxWorkers: 1,
    });
    await started;
    let setterSettled = false;
    const setterPromise = engine.setProjectParallelism({ workspaceId: "ws-root", limit: 1, actor: { principalId: "human:owner" } })
      .then((result) => {
        setterSettled = true;
        return result;
      });
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(setterSettled, false, "setter 必须等待同一 workspace 的 teamHire 准入完成");
    release();
    const [hired, set] = await Promise.all([hirePromise, setterPromise]);
    assert.equal(hired.ok, true, JSON.stringify(hired));
    assert.equal(set.ok, true, JSON.stringify(set));
    assert.equal(set.limit, 1);
    const next = await engine.teamHire({
      workspaceId: "ws-root", name: "串行后第二组", charter: "上限1不可再增", maxWorkers: 1,
    });
    assert.equal(next.code, "PROJECT_TEAM_LIMIT");
  } finally {
    await engine.dispose?.();
  }
});

test("setProjectParallelism：注册表读取抛错返回 503 check_failed，不误报 unknown，也不写盘", async (t) => {
  const { engine, dir, events, registry } = teamHireHarness(t, { workspaces: [{ id: "ws-root", path: "/tmp/agent-cluster-registry-throw" }] });
  try {
    registry.get = () => { throw new Error("registry get boom"); };
    registry.list = () => { throw new Error("registry list boom"); };
    const failed = await engine.setProjectParallelism({ workspaceId: "ws-root", limit: 3 });
    assert.equal(failed.ok, false);
    assert.equal(failed.status, 503);
    assert.equal(failed.code, "project_parallelism_workspace_check_failed");
    assert.match(failed.error, /workspaceRegistry|list|get/i);
    assert.equal(existsSync(join(dir, "project-parallelism.json")), false);
    assert.equal(events.filter(([kind]) => kind === "project.parallelism.updated").length, 0);
  } finally {
    await engine.dispose?.();
  }
});
