/**
 * 0045 首会话项目负责人自动认领：新模块独立行为 + 真实 ClusterEngine/createClusterTools 接线。
 * 只从宿主注入的 exec.agent 取会话；不传参数自述、不修改项目负责人/任务以外状态。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { ClusterEngine } from "../lib/engine.js";
import { LedgerStore } from "../lib/ledger.js";
import { TeamRegistry } from "../lib/team.js";
import { createClusterTools } from "../lib/tools.js";
import { claimFirstProjectOwner, inspectFirstProjectOwnerClaim } from "../lib/project-owner-first-entry.js";
import { MODEL_CATALOG, makeRunner, withTempDir, settle } from "./fake-runner.mjs";

const START_ARGS = Object.freeze({
  action: "start",
  goal: "首会话根会话交办一件有界工作",
  doneWhen: "返回任务 id 并生成可回读的 campaign",
});

function makeHarness({ sessions, hold = false, managed = [] } = {}) {
  const tmp = withTempDir("ac-first-owner-");
  const defaultWs = join(tmp.dir, "ws");
  mkdirSync(defaultWs, { recursive: true });
  const managedSet = new Set(managed);
  const agents = new Map();
  const headers = new Map();
  for (const spec of sessions) {
    if (spec.host === false) continue;
    const cwd = typeof spec.cwd === "function" ? spec.cwd(tmp.dir) : (spec.cwd || defaultWs);
    mkdirSync(cwd, { recursive: true });
    const header = { id: spec.id, cwd, ...(spec.extra || {}) };
    headers.set(spec.id, header);
    agents.set(spec.id, {
      id: spec.id, sessionId: spec.id, name: spec.id, status: "idle",
      session: { id: spec.id, header },
      steer: async () => {}, followup: async () => {},
    });
  }
  const runner = makeRunner({ hold });
  const teams = new TeamRegistry({ maxTeamSize: 8, cancelMember: async () => ({ canceled: true }) });
  const originalManaged = teams.isManagedSession.bind(teams);
  teams.isManagedSession = (sid) => managedSet.has(sid) || originalManaged(sid);
  runner.teams = teams;
  const services = {
    agents: { get: (id) => agents.get(id) || null },
    sessions: {
      get: (id) => {
        const header = headers.get(id);
        return header ? { id, header } : null;
      },
    },
    sessionController: {
      resolveAgent: async (id) => {
        const agent = agents.get(id);
        return agent ? { agent } : null;
      },
    },
    workspaceRegistry: { list: async () => [] },
  };
  const ctx = { get: (name) => services[name] || null };
  const engine = new ClusterEngine(ctx, {
    store: new LedgerStore(tmp.dir), runner,
    config: { modelCatalog: MODEL_CATALOG }, logger: () => {},
  });
  const started = engine.init();
  return started.then(() => {
    const taskTool = createClusterTools({ engine, version: "test" }).find((tool) => tool.name === "cluster_task");
    const call = (sid, args) => taskTool.execute(args, { agent: { sessionId: sid, name: sid } });
    return {
      engine, runner, teams, tmpDir: tmp.dir, ws: defaultWs, taskTool, call,
      close: async () => {
        try { await engine.dispose?.(); } finally { tmp.cleanup(); }
      },
    };
  });
}

function isPrimaryOf(engine, ws, sessionId) {
  return engine.projectOwners.livePrimary(ws)?.sessionId === sessionId;
}

test("模块：真实引擎首次根会话 claim 原子成功，同会话重复不新建；名册落盘", async () => {
  const h = await makeHarness({ sessions: [{ id: "root-a" }] });
  try {
    const first = await claimFirstProjectOwner({ engine: h.engine, sessionId: "root-a", agentName: "root-a" });
    assert.equal(first.ok, true, JSON.stringify(first));
    assert.equal(first.created, true);
    assert.equal(first.claimed, true);
    assert.equal(first.readyToClaim, true);
    assert.equal(first.reason, "claimed");
    assert.equal(first.workspaceId, h.ws);
    assert.equal(first.projectOwnerClaim.created, true);
    assert.equal(first.projectOwnerClaim.reason, "claimed");
    assert.equal(first.projectOwnerClaim.sessionId, "root-a");
    assert.equal(first.audit.identity.hostLive, true);
    assert.equal(first.audit.identity.originAbsent, true);
    assert.equal(first.audit.team.managedMember, false);
    assert.equal(first.audit.team.teamLeader, false);
    assert.equal(isPrimaryOf(h.engine, h.ws, "root-a"), true);
    assert.equal(existsSync(join(h.tmpDir, "project-owners.json")), true);
    assert.equal(h.engine.list().length, 0, "认领本身不创建 campaign");

    const again = await claimFirstProjectOwner({ engine: h.engine, sessionId: "root-a", agentName: "root-a" });
    assert.equal(again.ok, true, JSON.stringify(again));
    assert.equal(again.alreadyPrimary, true);
    assert.equal(again.claimed, false);
    assert.equal(again.created, undefined);
    assert.equal(again.readyToClaim, false);
    assert.equal(again.reason, "already_primary");
    assert.equal(again.projectOwnerClaim.ok, true);
    assert.equal(again.projectOwnerClaim.created, false);
    assert.equal(again.projectOwnerClaim.duplicate, true);
    assert.equal(again.projectOwnerClaim.reason, "already_primary");
    assert.equal(h.engine.list().length, 0);
  } finally {
    await h.close();
  }
});

test("模块：两个真实根会话同时 inspect+claim 只产生一个 primary，拒绝者 409 primary_exists", async () => {
  const h = await makeHarness({ sessions: [{ id: "root-a" }, { id: "root-b" }] });
  try {
    const checked = await Promise.all([
      inspectFirstProjectOwnerClaim({ engine: h.engine, sessionId: "root-a" }),
      inspectFirstProjectOwnerClaim({ engine: h.engine, sessionId: "root-b" }),
    ]);
    assert.equal(checked.every((item) => item.ok && item.readyToClaim === true), true, JSON.stringify(checked.map((x) => x.reason)));
    const results = await Promise.all([
      claimFirstProjectOwner({ engine: h.engine, sessionId: "root-a" }),
      claimFirstProjectOwner({ engine: h.engine, sessionId: "root-b" }),
    ]);
    const winners = results.filter((item) => item.ok && item.created === true);
    const losers = results.filter((item) => item.ok === false);
    assert.equal(winners.length, 1, JSON.stringify(results.map((x) => ({ ok: x.ok, reason: x.reason, sessionId: x.sessionId }))));
    assert.equal(losers.length, 1);
    assert.equal(losers[0].status, 409);
    assert.equal(losers[0].reason, "primary_exists");
    assert.equal(losers[0].readyToClaim, false);
    assert.equal(losers[0].claimed, false);
    assert.equal(losers[0].projectOwnerClaim.ok, false);
    assert.equal(losers[0].projectOwnerClaim.reason, "primary_exists");
    const active = h.engine.projectOwners.listWorkspaces().filter((item) => item.startsWith(h.ws));
    assert.equal(active.length, 1);
    assert.equal(h.engine.list().length, 0);
  } finally {
    await h.close();
  }
});

test("模块：非根/旁支/子代理/受管成员/团队 Leader/记录 worker 都拒绝且不写入 primary", async () => {
  const h = await makeHarness({
    sessions: [
      { id: "root-empty" },
      { id: "subagent-x", extra: { origin: "subagent", parentSession: "root-empty", delegationDepth: 1 } },
      { id: "side-x", extra: { origin: "side", cwd: "/tmp/side-x" } },
      { id: "parent-only", extra: { parentSession: "root-empty" } },
      { id: "depth-only", extra: { delegationDepth: 1 } },
      { id: "member-x" },
      { id: "leader-x" },
      { id: "no-host", host: false },
    ],
    managed: ["member-x"],
  });
  try {
    const cases = [
      ["subagent-x", "not_root_user", 403],
      ["side-x", "not_root_user", 403],
      ["parent-only", "not_root_user", 403],
      ["depth-only", "not_root_user", 403],
      ["member-x", "managed_member", 403],
      ["no-host", "session_unverified", 403],
    ];
    for (const [sid, reason, status] of cases) {
      const result = await claimFirstProjectOwner({ engine: h.engine, sessionId: sid });
      assert.equal(result.ok, false, `${sid}: 不应认领成功 ${JSON.stringify(result)}`);
      assert.equal(result.claimed, false, sid);
      assert.equal(result.readyToClaim, false, sid);
      assert.equal(result.reason, reason, `${sid}: ${JSON.stringify(result)}`);
      assert.equal(result.status, status, sid);
      assert.equal(result.projectOwnerClaim?.ok, false, sid);
      assert.equal(isPrimaryOf(h.engine, h.ws, sid), false, sid);
    }
    assert.equal(h.engine.projectOwners.livePrimary(h.ws), null);

    // 真实 TeamRegistry 的成员归属优先于 root 外形：同源 header 完整也不能越过。
    h.teams.isManagedSession = (sid) => sid === "member-x";
    const member = await claimFirstProjectOwner({ engine: h.engine, sessionId: "member-x" });
    assert.equal(member.reason, "managed_member");

    // 常驻 Leader：由引擎真实 Leader 查询判断，不依赖 header 自述。
    const originalLeader = h.engine.teamForLeaderSession.bind(h.engine);
    h.engine.teamForLeaderSession = (sid) => sid === "leader-x" ? { id: "team-x", leader: { sessionId: sid } } : originalLeader(sid);
    const leader = await claimFirstProjectOwner({ engine: h.engine, sessionId: "leader-x" });
    assert.equal(leader.ok, false);
    assert.equal(leader.reason, "team_leader");
    assert.equal(leader.status, 403);
    assert.equal(h.engine.projectOwners.livePrimary(h.ws), null);
  } finally {
    await h.close();
  }
});

test("模块：真实 worker 记录（node.sessionId）仍拒绝；无 worker 记录的旁根系不误伤", async () => {
  const h = await makeHarness({ sessions: [{ id: "root-a" }, { id: "worker-recorded" }] });
  try {
    const claimed = await claimFirstProjectOwner({ engine: h.engine, sessionId: "root-a" });
    assert.equal(claimed.ok, true);
    const started = await h.call("root-a", START_ARGS);
    assert.equal(started.ok, true, JSON.stringify(started).slice(0, 500));
    await settle(h.engine, started.taskId, { timeoutMs: 5000 });
    // 直接把真实持久化 campaign 的节点会话记为该 worker，验证扫描的是持久事实而非自述。
    const stored = h.engine.store.getCampaign(started.taskId);
    stored.nodes.push({ id: "u-recorded-worker", kind: "unit", status: "completed", sessionId: "worker-recorded" });
    h.engine.store.saveCampaign(stored, "test.worker.record", {});
    // 撤任原 primary 以确认拒绝确实来自 worker 记录，而不是已有 primary。
    h.engine.projectOwners.revoke({ workspaceId: h.ws, sessionId: "root-a", reason: "test-worker-record" });
    h.engine.persistProjectOwnerState();
    assert.equal(h.engine.projectOwners.livePrimary(h.ws), null);

    const result = await claimFirstProjectOwner({ engine: h.engine, sessionId: "worker-recorded" });
    assert.equal(result.ok, false, JSON.stringify(result));
    assert.equal(result.reason, "recorded_worker", JSON.stringify(result));
    assert.equal(result.status, 403);
    assert.equal(result.readyToClaim, false);
    assert.equal(h.engine.projectOwners.livePrimary(h.ws), null);
  } finally {
    await h.close();
  }
});

test("tools：空工作区真实根会话 cluster_task start 首调用成功并 auto-claim；随后正常的项目负责人动作为角色放行", async () => {
  const h = await makeHarness({ sessions: [{ id: "root-a" }] });
  try {
    const result = await h.call("root-a", START_ARGS);
    assert.equal(result.ok, true, JSON.stringify(result).slice(0, 800));
    assert.equal(result.readyToClaim, true);
    assert.equal(result.claimed, true);
    assert.equal(result.projectOwnerClaim.ok, true);
    assert.equal(result.projectOwnerClaim.created, true);
    assert.equal(result.projectOwnerClaim.workspaceId, h.ws);
    assert.equal(result.projectOwnerWorkspaceId, h.ws);
    assert.ok(result.taskId, "重试原 start 应创建 campaign");
    assert.equal(isPrimaryOf(h.engine, h.ws, "root-a"), true);
    assert.equal(h.engine.projectOwners.livePrimary(h.ws).standdown, undefined);
    const campaign = h.engine.store.getCampaign(result.taskId);
    assert.equal(campaign.workspace.path, h.ws, "campaign 必须落在宿主会话 cwd，不靠参数自述");
    const listed = await h.call("root-a", { action: "list" });
    assert.equal(listed.ok, true, JSON.stringify(listed).slice(0, 600));
    await settle(h.engine, result.taskId, { timeoutMs: 5000 });
  } finally {
    await h.close();
  }
});

test("tools：两个根会话并发 start，只有一个拿到 primary 并建 campaign；另一个 409 primary_exists/readyToClaim=false", async () => {
  const h = await makeHarness({ sessions: [{ id: "root-a" }, { id: "root-b" }] });
  try {
    const [ra, rb] = await Promise.all([h.call("root-a", START_ARGS), h.call("root-b", START_ARGS)]);
    const ok = [ra, rb].filter((item) => item.ok === true);
    const loser = [ra, rb].find((item) => item.ok === false);
    assert.equal(ok.length, 1, JSON.stringify([ra, rb].map((r) => ({ ok: r.ok, code: r.code, status: r.status, reason: r.reason }))));
    assert.equal(ok[0].readyToClaim, true);
    assert.equal(ok[0].claimed, true);
    assert.equal(ok[0].projectOwnerClaim.created, true);
    assert.ok(loser, "必须有一个被拒");
    assert.equal(loser.code, "TASK_PROJECT_OWNER_CLAIM_REFUSED");
    assert.equal(loser.status, 409);
    assert.equal(loser.reason, "primary_exists");
    assert.equal(loser.readyToClaim, false);
    assert.equal(loser.ok, false);
    assert.equal(loser.claimed, false);
    assert.equal(loser.projectOwnerClaim.ok, false);
    assert.equal(loser.projectOwnerClaim.reason, "primary_exists");
    assert.equal(loser.existingPrimary.sessionId, isPrimaryOf(h.engine, h.ws, "root-a") ? "root-a" : "root-b");
    assert.equal(h.engine.list().length, 1, "被拒调用不能创建第二个 campaign");
    await settle(h.engine, ok[0].taskId, { timeoutMs: 5000 });
  } finally {
    await h.close();
  }
});

test("tools：已有 primary（含持久 standdown）不冒领、不复活；非 primary 根 409，停机 primary 也被拒", async () => {
  const h = await makeHarness({ sessions: [{ id: "root-a" }, { id: "root-b" }] });
  try {
    const seeded = h.engine.claimProjectOwner({ workspaceId: h.ws, sessionId: "root-a", agentName: "root-a" });
    assert.equal(seeded.ok, true, JSON.stringify(seeded));
    const before = h.engine.projectOwners.route(h.ws);
    const refused = await h.call("root-b", START_ARGS);
    assert.equal(refused.ok, false);
    assert.equal(refused.status, 409);
    assert.equal(refused.reason, "primary_exists");
    assert.equal(refused.readyToClaim, false);
    assert.equal(refused.projectOwnerClaim.ok, false);
    assert.equal(refused.existingPrimary.sessionId, "root-a");
    assert.equal(isPrimaryOf(h.engine, h.ws, "root-a"), true);
    assert.equal(h.engine.projectOwners.route(h.ws).generation, before.generation, "拒绝不能改 generation");
    assert.equal(h.engine.list().length, 0);

    const stopped = h.engine.projectOwners.standdown({
      sessionId: "root-a", by: { kind: "chairman-message", sessionId: "root-a", messageId: "msg-first-entry-stop" },
    });
    assert.equal(stopped.changed, true);
    h.engine.persistProjectOwnerState();
    const beforeStopAttempt = h.engine.projectOwners.route(h.ws);
    const refusedOther = await h.call("root-b", START_ARGS);
    assert.equal(refusedOther.ok, false);
    assert.equal(refusedOther.status, 409);
    assert.equal(refusedOther.reason, "primary_exists");
    assert.equal(refusedOther.readyToClaim, false);
    assert.equal(refusedOther.existingPrimary.sessionId, "root-a");
    assert.equal(refusedOther.existingPrimary.stoodDown, true);
    assert.equal(h.engine.projectOwners.route(h.ws).generation, beforeStopAttempt.generation);
    const stoppedSelf = await h.engine.projectOwners.livePrimary(h.ws);
    assert.equal(stoppedSelf.sessionId, "root-a");
    assert.ok(stoppedSelf.standdown, "停机事实保留，拒绝不能清除 standdown");
    assert.equal(h.engine.list().length, 0);
  } finally {
    await h.close();
  }
});

test("tools：受管成员、子代理仍 403，且都不认领不建 campaign", async () => {
  const h = await makeHarness({
    sessions: [
      { id: "member-x" },
      { id: "subagent-x", extra: { origin: "subagent", parentSession: "root-a", delegationDepth: 1 } },
    ],
    managed: ["member-x"],
  });
  try {
    const member = await h.call("member-x", START_ARGS);
    assert.equal(member.ok, false);
    assert.equal(member.status, 403);
    assert.equal(member.code, "TASK_ROLE_FORBIDDEN");
    assert.equal(member.readyToClaim, false);
    assert.equal(member.reason, "managed_member");
    assert.equal(member.projectOwnerClaim.ok, false);
    assert.equal(h.engine.projectOwners.livePrimary(h.ws), null);

    const subagent = await h.call("subagent-x", START_ARGS);
    assert.equal(subagent.ok, false);
    assert.equal(subagent.status, 403);
    assert.equal(subagent.readyToClaim, false);
    assert.equal(subagent.reason, "not_root_user");
    assert.equal(h.engine.projectOwners.livePrimary(h.ws), null);
    assert.equal(h.engine.list().length, 0);
  } finally {
    await h.close();
  }
});

test("tools：只读 action 不自动认领但暴露 readyToClaim；显式 workspaceId 跨区入口不认领", async () => {
  const h = await makeHarness({ sessions: [{ id: "root-a" }, { id: "root-b" }] });
  try {
    const listed = await h.call("root-a", { action: "list" });
    assert.equal(listed.ok, false);
    assert.equal(listed.status, 403);
    assert.equal(listed.readyToClaim, true);
    assert.equal(listed.reason, "ready");
    assert.equal(listed.projectOwnerWorkspaceId, h.ws);
    assert.match(listed.nextAction.text, /action=plan\/start/);
    assert.equal(h.engine.projectOwners.livePrimary(h.ws), null, "除 plan/start 外不准自动认领");

    const cross = await h.call("root-b", { ...START_ARGS, workspaceId: "some-other-workspace" });
    assert.equal(cross.ok, false);
    assert.equal(cross.status, 403);
    assert.equal(cross.readyToClaim, false);
    assert.equal(cross.reason, "explicit_workspace_requires_project_owner");
    assert.equal(h.engine.projectOwners.livePrimary(h.ws), null, "带显式 workspaceId 不能自动认领本区");
    assert.equal(h.engine.list().length, 0);
  } finally {
    await h.close();
  }
});

test("tools：工作区按宿主真实 cwd 隔离，B 区根会话不受 A 区已有 primary 影响", async () => {
  const h = await makeHarness({
    sessions: [
      { id: "root-a", cwd: (dir) => join(dir, "ws-a") },
      { id: "root-b", cwd: (dir) => join(dir, "ws-b") },
    ],
  });
  try {
    const wsA = join(h.tmpDir, "ws-a");
    const wsB = join(h.tmpDir, "ws-b");
    const a = await h.call("root-a", START_ARGS);
    assert.equal(a.ok, true, JSON.stringify(a).slice(0, 600));
    assert.equal(a.projectOwnerClaim.workspaceId, wsA);
    assert.equal(isPrimaryOf(h.engine, wsA, "root-a"), true);
    assert.equal(h.engine.projectOwners.livePrimary(wsB), null);
    const b = await h.call("root-b", START_ARGS);
    assert.equal(b.ok, true, JSON.stringify(b).slice(0, 600));
    assert.equal(b.projectOwnerClaim.workspaceId, wsB);
    assert.equal(isPrimaryOf(h.engine, wsB, "root-b"), true);
    assert.equal(isPrimaryOf(h.engine, wsA, "root-a"), true);
    assert.equal(h.engine.list().length, 2);
    await Promise.all([settle(h.engine, a.taskId, { timeoutMs: 5000 }), settle(h.engine, b.taskId, { timeoutMs: 5000 })]);
  } finally {
    await h.close();
  }
});
