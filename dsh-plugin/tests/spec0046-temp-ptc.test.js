/**
 * Spec 0046 第二轮审阅 P1 回归：
 * - P1-A 临时跨区会话创建竞态：pending 标记期间判 external（不装 preOwner 窄 cluster_task）；
 * - P1-A external 分支必须真正释放本协调器装过的 own/restrict 层，不得只改 ownerToken 残留；
 * - P1-B getAll 可见面复核豁免 PTC 保留入口 run_code，不误判 residual / 不装拒绝 run_code 的 guard。
 */
import test from "node:test";
import assert from "node:assert/strict";
import {
  applyManagedWhitelistSync, createRoleSurfaceCoordinator,
} from "../lib/role-surface.js";
import { TempWorkspaceSessionService } from "../lib/temp-workspace-session.js";
import { NODE_DENIED_TOOLS } from "../lib/node-surface.js";

const CATALOG = [
  "bash", "read", "write", "edit", "apply_patch", "glob", "grep", "web_fetch", "web_search",
  "subagent", "subagent_fork", "send_message", "list_agents", "workflow", "run_code",
  "cluster_task", "cluster_team", "cluster_user_action", "cluster_peers", "cluster_peer_send",
  "ask_user_question", "present", "session_send", "session_list", "workspace_open", "workspace_list",
  "plugin_manager", "cordis_inspect", "get_goal", "create_goal", "update_goal",
  "schedule_create", "schedule_edit", "schedule_list", "schedule_view", "im_watch", "skill",
];

function taskParameters() {
  const props = {
    action: { type: "string", enum: ["plan", "start", "next", "complete", "report", "view", "list", "stop"] },
    teamId: { type: "string" },
    objective: { type: "string" },
    reason: { type: "string" },
    writeScope: { type: "string" },
    expiresAt: { type: "string" },
    sponsor: { type: "string" },
    claimId: { type: "string" },
  };
  return { type: "object", properties: props, required: ["action"], additionalProperties: false };
}

/** 同 role-surface.test.js 的假宿主口径：restrict 多层交集、own register、guard、get/getAll。 */
function makeFakeTools() {
  const inherited = new Map(CATALOG.map((name) => [name, name === "cluster_task"
    ? { name, description: "base", parameters: taskParameters() }
    : { name, description: name }]));
  const own = new Map();
  const layers = [];
  const guards = [];
  const sp = { contexts: new Map(), context(spec) { sp.contexts.set(spec.name, spec); return () => sp.contexts.delete(spec.name); } };
  let restrictCalls = 0;
  const tools = {
    restrict(filter) {
      restrictCalls += 1;
      const layer = {
        allow: filter?.allow ? new Set(filter.allow) : null,
        deny: new Set(filter?.deny || []),
      };
      layers.push(layer);
      let active = true;
      return () => {
        if (!active) return;
        active = false;
        const i = layers.indexOf(layer);
        if (i >= 0) layers.splice(i, 1);
      };
    },
    register(def) {
      if (own.has(def.name)) throw new Error(`duplicate own tool: ${def.name}`);
      own.set(def.name, def);
      return () => { if (own.get(def.name) === def) own.delete(def.name); };
    },
    guard(fn) {
      guards.push(fn);
      return () => {
        const i = guards.indexOf(fn);
        if (i >= 0) guards.splice(i, 1);
      };
    },
    get(name) {
      if (own.has(name)) return own.get(name);
      if (!inherited.has(name)) return undefined;
      for (const l of layers) {
        if (l.deny.has(name)) return undefined;
        if (l.allow && !l.allow.has(name)) return undefined;
      }
      return inherited.get(name);
    },
    getAll() {
      const names = new Set([...inherited.keys(), ...own.keys()]);
      return [...names].filter((n) => tools.get(n) !== undefined).map((n) => ({ name: n }));
    },
    checkGuard(exec) {
      for (const fn of guards) {
        const r = fn(exec);
        if (r) return r;
      }
      return undefined;
    },
    _stats: () => ({ activeRestricts: layers.length, ownCount: own.size, guardCount: guards.length, restrictCallCount: restrictCalls }),
  };
  const agent = {
    id: "a-test",
    session: { id: "s-test", header: { id: "s-test", cwd: "/tmp/fake-ownerless-workspace" } },
    ctx: { tools, systemPrompt: sp, get: (name) => (name === "tools" ? tools : name === "systemPrompt" ? sp : undefined) },
  };
  return { agent, tools };
}

function emptyEngine(overrides = {}) {
  return {
    isActiveProjectOwnerSession: () => false,
    teamForLeaderSession: () => null,
    projectOwners: { snapshot: () => ({ workspaces: {} }), livePrimary: () => null, toJSON: () => ({ workspaces: {} }) },
    ...overrides,
  };
}

test("P1-A 回归：temp 创建中命中 pending → external，不装 preOwner 窄 cluster_task；清除后普通根会话仍是 preOwner", () => {
  const nowRef = { ms: Date.now() };
  const temp = new TempWorkspaceSessionService({ now: () => nowRef.ms });
  const sid = "temp-creating-1";
  const cwd = "/tmp/dsh-ptc-target-ws";
  const f = makeFakeTools();
  f.agent.id = sid;
  f.agent.session = { id: sid, header: { id: sid, cwd } };
  const engine = emptyEngine({ tempWorkspaceSessions: temp });
  const token = temp.markPendingCreatePath(cwd);
  const agents = { get: (id) => (id === sid ? f.agent : undefined) };
  const c = createRoleSurfaceCoordinator({ ctx: { get: (name) => (name === "agents" ? agents : undefined) }, engine });
  assert.equal(c.computeProfile(sid), "external", "pending 会话不得被判为 preOwner/Owner");
  const created = c.onAgentCreated(f.agent);
  assert.equal(created.installed, false);
  assert.equal(created.reason, "external_session_profile");
  assert.equal(f.tools._stats().ownCount, 0, "own 层无残留");
  assert.equal(f.tools._stats().activeRestricts, 0, "不装本协调器层，交给 temp 管理器自装 NODE_DENIED 面");
  assert.equal(f.tools._stats().guardCount, 0);
  // 随后 temp 管理器自装 NODE_DENIED 面（deny cluster_task 等）：因为协调器没有留下 own 窄层，裁剪真实生效
  const tempDenyDispose = f.tools.restrict({ deny: [...NODE_DENIED_TOOLS] });
  const step = c.beforeStep(f.agent);
  assert.equal(step.ok, true);
  assert.equal(step.active, false);
  assert.equal(f.tools.get("cluster_task"), undefined, "pending temp 不得拿到窄 cluster_task");
  assert.equal(f.tools._stats().ownCount, 0, "external 同步后 own 层仍无残留");

  tempDenyDispose();
  temp.clearPendingCreatePath(cwd, token);
  assert.equal(c.computeProfile(sid), "preOwner", "pending 清除且无 temp 名册时普通根会话恢复 preOwner");
  const installed = c.beforeStep(f.agent);
  assert.equal(installed.ok, true);
  assert.deepEqual(f.tools.get("cluster_task").parameters.properties.action.enum, ["plan", "start"]);
  assert.equal(f.tools._stats().activeRestricts, 1);
  c.dispose();
  temp.dispose();
});

test("P1-A 回归：external 分支释放本协调器 own/restrict 层（不只改 ownerToken），再次 sync 不复活不叠层", () => {
  const sid = "temp-created-1";
  const cwd = "/tmp/dsh-ptc-created-ws";
  const f = makeFakeTools();
  f.agent.id = sid;
  f.agent.session = { id: sid, header: { id: sid, cwd } };
  const tempList = { list: [] };
  const engine = emptyEngine({
    tempWorkspaceSessions: { list: () => tempList.list, isPendingCreatePath: () => false },
  });
  const c = createRoleSurfaceCoordinator({ ctx: { get: () => undefined }, engine });
  const pre = c.beforeStep(f.agent);
  assert.equal(pre.ok, true);
  assert.equal(f.tools._stats().activeRestricts, 1);
  assert.equal(f.tools._stats().ownCount, 1);
  assert.ok(f.tools.get("cluster_task"), "先按 preOwner 装入窄 cluster_task");

  // temp 管理器随后装 NODE_DENIED 面：own 窄层会遮蔽同一 cluster_task，这正是必须先释放的竞态残留
  f.tools.restrict({ deny: [...NODE_DENIED_TOOLS] });
  assert.ok(f.tools.get("cluster_task"), "own 窄层优先级高于 deny 层：未释放前仍然可见");

  // 创建完成、会话登记进 temp 名册后，协调器某次同步发现它已是 external
  tempList.list = [{ sessionId: sid }];
  const restrictCallsBefore = f.tools._stats().restrictCallCount;
  const ext = c.syncAgent(f.agent);
  assert.equal(ext.profileKey, "external");
  assert.equal(ext.released, true, "必须真正释放本协调器装过的层");
  assert.equal(f.tools._stats().activeRestricts, 1, "本协调器 restrict 层已释放，只剩 temp 管理器自己的 deny 层");
  assert.equal(f.tools._stats().ownCount, 0, "own 窄 cluster_task 不得残留");
  assert.equal(f.tools.get("cluster_task"), undefined, "temp 会话看不到 cluster_task");
  assert.equal(f.tools._stats().guardCount, 0);

  const ext2 = c.syncAgent(f.agent);
  assert.equal(ext2.profileKey, "external");
  assert.equal(ext2.changed, false);
  assert.equal(ext2.released, undefined, "已释放后再次 sync 不重复释放");
  assert.equal(f.tools._stats().restrictCallCount, restrictCallsBefore, "再次 sync 不新增 restrict 调用");
  assert.equal(f.tools._stats().activeRestricts, 1);
  c.dispose();
});

test("P1-B 回归：getAll 只剩 PTC 保留入口 run_code 时 worker/verifier/owner/leader 安装成功、无 residual 与 run_code guard", () => {
  for (const profileKey of ["worker", "verifier", "projectOwner"]) {
    const f = makeFakeTools();
    f.tools.getAll = () => [{ name: "run_code" }];
    const r = applyManagedWhitelistSync({ ctx: f.agent.ctx, agent: f.agent, profileKey });
    assert.equal(r.ok, true, `${profileKey}: ${r.error || r.reason}`);
    assert.equal(r.residualVisible.includes("run_code"), false, `${profileKey} residualVisible 不含 run_code`);
    assert.equal(r.residualVisible.length, 0, `${profileKey} residualVisible 为空`);
    assert.equal(f.tools.checkGuard({ name: "run_code" }), undefined, `${profileKey} 无 run_code guard`);
  }

  // 协调器非严格模式：Owner / Leader 都不能因 getAll 含 run_code 加 guard 或误判降级
  const ownerF = makeFakeTools();
  ownerF.agent.id = "owner-ptc-reg";
  ownerF.agent.session = { id: "owner-ptc-reg", header: { id: "owner-ptc-reg", cwd: "/tmp/ptc-owner" } };
  ownerF.tools.getAll = () => [{ name: "run_code" }];
  const ownerC = createRoleSurfaceCoordinator({
    ctx: { get: () => undefined },
    engine: emptyEngine({ isActiveProjectOwnerSession: () => true }),
  });
  const ownerStep = ownerC.beforeStep(ownerF.agent);
  assert.equal(ownerStep.ok, true);
  assert.equal(ownerStep.degraded, undefined);
  assert.equal(ownerF.tools.checkGuard({ name: "run_code" }), undefined);
  assert.equal(ownerF.tools._stats().guardCount, 0);
  ownerC.dispose();

  const leaderF = makeFakeTools();
  leaderF.agent.id = "leader-ptc-reg";
  leaderF.agent.session = { id: "leader-ptc-reg", header: { id: "leader-ptc-reg", cwd: "/tmp/ptc-leader" } };
  leaderF.tools.getAll = () => [{ name: "run_code" }];
  const leaderC = createRoleSurfaceCoordinator({
    ctx: { get: () => undefined },
    engine: emptyEngine({
      teamForLeaderSession: () => ({ id: "team-ptc", name: "交付团队", status: "active", leader: { sessionId: "leader-ptc-reg" } }),
    }),
  });
  const leaderStep = leaderC.beforeStep(leaderF.agent);
  assert.equal(leaderStep.ok, true);
  assert.equal(leaderStep.degraded, undefined);
  assert.equal(leaderF.tools.checkGuard({ name: "run_code" }), undefined);
  assert.equal(leaderF.tools._stats().guardCount, 1, "仅 Leader 目标 guard，无 run_code residual guard");
  leaderC.dispose();
});
