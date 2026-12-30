// Spec 0046：统一角色 surface（role-surface.js）核心行为单元测试。
import test from "node:test";
import assert from "node:assert/strict";
import {
  applyManagedWhitelistSync, createRoleSurfaceCoordinator, releaseManagedWhitelistForAgent, specForRoleProfile,
} from "../lib/role-surface.js";
import { MANAGED_ROLE_ALLOW_CANDIDATES } from "../lib/role-tool-profile.js";
import { roleRule } from "../lib/role-rules.js";
import { valuesRoleBlock, ROLE_VALUES_BUDGETS } from "../lib/values-core.js";
import { standingRulesPromptBlock } from "../lib/standing-rules.js";
import {
  PROJECT_OWNER_MANAGEMENT_BASELINE_CONTEXT,
  PROJECT_OWNER_MANAGEMENT_BASELINE_ORDER,
  PROJECT_OWNER_MANAGEMENT_BASELINE_TEXT,
} from "../lib/project-owner-goal-surface.js";

const ALL_CATALOG = [
  ...new Set([
    "bash", "read", "write", "edit", "apply_patch", "glob", "grep", "web_fetch", "web_search",
    "subagent", "subagent_fork", "send_message", "list_agents", "interrupt_agent", "workflow", "run_code",
    "cluster_task", "cluster_team", "cluster_user_action", "cluster_peers", "cluster_peer_send",
    "ask_user_question", "present", "session_send", "session_list", "workspace_open", "workspace_list",
    "plugin_manager", "cordis_inspect", "get_goal", "create_goal", "update_goal",
    "schedule_create", "schedule_edit", "schedule_list", "schedule_view", "im_watch", "skill",
    "job_output", "job_kill", "job_list", "todo_write", "read_image",
  ]),
];

function makeBaseTaskParameters() {
  const props = { action: { type: "string", enum: ["plan", "start", "next", "complete", "report", "view", "list", "stop"] } };
  for (const p of [
    "goal", "doneWhen", "model", "boundary", "teamId", "planId", "items", "schedule", "gates",
    "workspaceId", "objective", "reason", "writeScope", "expiresAt", "sponsor",
    "taskId", "claimId", "itemId", "result", "summary", "evidence", "changedFiles",
    "kind", "text", "metric", "key", "label", "value", "unit", "asOf", "northStar", "northStars", "funnel", "limit", "sinceSeq",
  ]) {
    props[p] = { type: "string" };
  }
  return { type: "object", properties: props, required: ["action"], additionalProperties: false };
}

/** 贴近真实 dsh-tools 的多层 restrict（交集语义 + 可释放 disposer）+ own register + guard 模型。 */
function makeFakeTools({ restrictNoop = false, extraOwnTools = [] } = {}) {
  const inherited = new Map(ALL_CATALOG.map((name) => [name, name === "cluster_task" ? { name, description: "base", parameters: makeBaseTaskParameters() } : { name, description: name }]));
  const own = new Map(extraOwnTools.map((def) => [def.name, def]));
  const layers = []; // { allow, deny, disposers }
  const guardList = [];
  const sp = {
    contexts: new Map(),
    suppressed: false,
    context(spec) {
      if (sp.contexts.has(spec.name)) throw new Error(`duplicate prompt context in scope: ${spec.name}`);
      sp.contexts.set(spec.name, spec);
      return () => { if (sp.contexts.get(spec.name) === spec) sp.contexts.delete(spec.name); };
    },
    suppressRuntimeContext() {
      sp.suppressed = true;
      return () => { sp.suppressed = false; };
    },
    refresh() {
      return [...sp.contexts.values()]
        .filter((c) => !sp.suppressed || c.required === true)
        .sort((a, b) => a.order - b.order)
        .map((c) => ({ name: c.name, text: typeof c.text === "function" ? c.text({}) : c.text }));
    },
  };
  let restrictCallCount = 0;
  const tools = {
    restrict(filter) {
      restrictCallCount += 1;
      if (filter?.allow && filter.allow.includes("run_code")) throw new Error("run_code is not restrictable");
      const layer = {
        allow: filter?.allow ? new Set(filter.allow) : null,
        deny: new Set(filter?.deny || []),
      };
      if (!restrictNoop) layers.push(layer);
      let active = true;
      const dispose = () => {
        if (!active) return;
        active = false;
        const i = layers.indexOf(layer);
        if (i >= 0) layers.splice(i, 1);
      };
      dispose.layer = layer;
      return dispose;
    },
    register(def) {
      if (own.has(def.name)) throw new Error(`duplicate own tool: ${def.name}`);
      own.set(def.name, def);
      return () => { if (own.get(def.name) === def) own.delete(def.name); };
    },
    guard(fn) {
      guardList.push(fn);
      return () => {
        const i = guardList.indexOf(fn);
        if (i >= 0) guardList.splice(i, 1);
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
      return [...names].filter((n) => this.get(n) !== undefined).map((n) => ({ name: n }));
    },
    checkGuard(exec) {
      for (const fn of guardList) {
        const r = fn(exec);
        if (r) return r;
      }
      return undefined;
    },
    _stats: () => ({ activeRestricts: layers.length, ownCount: own.size, guardCount: guardList.length, restrictCallCount }),
  };
  const agent = {
    id: "a-test",
    session: { id: "s-test", header: { id: "s-test", cwd: "/tmp/fake-ownerless-workspace" } },
    ctx: {
      tools,
      systemPrompt: sp,
      get(name) { return name === "tools" ? tools : name === "systemPrompt" ? sp : undefined; },
    },
  };
  return { agent, tools, sp };
}

test("projectOwner 白名单 + 窄 schema 属性级裁剪：Owner 6 动作、无 claimId、红线/管理基线/价值观各一条", () => {
  const { agent, tools, sp } = makeFakeTools();
  const r = applyManagedWhitelistSync({ ctx: agent.ctx, agent, sessionId: "s-test", profileKey: "projectOwner" });
  assert.equal(r.ok, true, r.error);
  const visible = tools.getAll().map((t) => t.name).sort();
  const baseAllow = tools.get("interrupt_agent") ? [...new Set([...MANAGED_ROLE_ALLOW_CANDIDATES.projectOwner, "interrupt_agent"])] : [...new Set(MANAGED_ROLE_ALLOW_CANDIDATES.projectOwner)];
  const expectedVisible = baseAllow.sort();
  assert.deepEqual(visible, expectedVisible, "Owner 可见工具精确等于白名单");
  for (const g of ["get_goal", "create_goal", "update_goal", "workflow", "ask_user_question", "workspace_open"]) {
    assert.equal(tools.get(g), undefined, `${g} 不可见`);
  }
  const task = tools.get("cluster_task");
  assert.deepEqual(task.parameters.properties.action.enum, [...roleRule("projectOwner").task]);
  assert.equal("claimId" in task.parameters.properties, false, "Owner stop 无 claimId 故不出现");
  assert.equal("limit" in task.parameters.properties, true);
  const contexts = sp.refresh();
  assert.deepEqual(contexts.map((c) => c.name), [
    "agent-cluster:standing-rules",
    PROJECT_OWNER_MANAGEMENT_BASELINE_CONTEXT,
    "agent-cluster:project-owner-values-baseline",
  ]);
  assert.equal(contexts[0].text, standingRulesPromptBlock());
  const management = sp.contexts.get(PROJECT_OWNER_MANAGEMENT_BASELINE_CONTEXT);
  assert.equal(management.order, PROJECT_OWNER_MANAGEMENT_BASELINE_ORDER);
  assert.equal(management.required, true);
  assert.equal(management.interpolate, false);
  assert.equal(management.text, PROJECT_OWNER_MANAGEMENT_BASELINE_TEXT);
  assert.equal(contexts[1].text, PROJECT_OWNER_MANAGEMENT_BASELINE_TEXT);
  assert.match(contexts[1].text, /生产\/不可逆变更任务书写清风险、回滚\/止损、负责人、ETA\/恢复条件/);
  assert.equal(contexts[2].text, valuesRoleBlock("projectOwner"));
  assert.ok(contexts[2].text.length <= ROLE_VALUES_BUDGETS.projectOwner);
  assert.equal(sp.contexts.size, 3, "Owner 管理基线、红线、价值观 context 各一条");
});

test("preOwner → projectOwner → ordinary 原子切换：存活 restrict 恒为 1 层、无 own 重复注册、价值观随角色增减", () => {
  const { agent, tools, sp } = makeFakeTools();
  const pre = applyManagedWhitelistSync({ ctx: agent.ctx, agent, profileKey: "preOwner" });
  assert.equal(pre.ok, true, pre.error);
  assert.deepEqual(tools.get("cluster_task").parameters.properties.action.enum, ["plan", "start"]);
  assert.equal("teamId" in tools.get("cluster_task").parameters.properties, true);
  assert.equal(tools.get("cluster_team"), undefined);
  assert.equal(tools.get("write") !== undefined, true, "preOwner 不裁普通写工具");
  assert.equal(tools._stats().activeRestricts, 1);

  const owner = applyManagedWhitelistSync({ ctx: agent.ctx, agent, profileKey: "projectOwner" });
  assert.equal(owner.ok, true, owner.error);
  assert.equal(tools._stats().activeRestricts, 1, "切换后只剩 1 层 restrict（不取交集残留）");
  const ownerOwnCount = tools._stats().ownCount; // cluster_task 窄 + session_send 描述覆盖
  applyManagedWhitelistSync({ ctx: agent.ctx, agent, profileKey: "projectOwner" });
  assert.equal(tools._stats().ownCount, ownerOwnCount, "重复同步不叠 own 注册层");
  assert.deepEqual(tools.get("cluster_task").parameters.properties.action.enum, [...roleRule("projectOwner").task]);
  assert.equal(sp.contexts.size, 3);

  const ord = applyManagedWhitelistSync({ ctx: agent.ctx, agent, profileKey: "ordinary" });
  assert.equal(ord.ok, true, ord.error);
  assert.equal(tools.get("cluster_task"), undefined);
  assert.equal(tools.get("cluster_team"), undefined);
  assert.equal(tools.get("bash") !== undefined, true, "ordinary 普通工具保留");
  assert.equal(tools.get("write") !== undefined, true, "ordinary 写工具恢复");
  assert.equal(sp.contexts.size, 0, "卸任后价值观 context 一并释放");
  assert.equal(tools._stats().activeRestricts, 1);
});

test("worker / workerReadonly / verifier / leader 各画像可见工具与 guard 符合规格", () => {
  // verifier 精确 4 件只读工具
  const v = makeFakeTools();
  const rv = applyManagedWhitelistSync({ ctx: v.agent.ctx, agent: v.agent, profileKey: "verifier" });
  assert.equal(rv.ok, true, rv.error);
  assert.deepEqual(v.tools.getAll().map((t) => t.name).sort(), ["bash", "glob", "grep", "read"]);
  const verifierContexts = v.sp.refresh();
  assert.deepEqual(verifierContexts.map((c) => c.name), ["agent-cluster:standing-rules", "agent-cluster:node-values-baseline"]);
  assert.equal(verifierContexts[1].text, valuesRoleBlock("verifier"));
  assert.ok(verifierContexts[1].text.includes("实事求是"));

  // worker 带 writeScope guard
  const w = makeFakeTools();
  const rw = applyManagedWhitelistSync({
    ctx: w.agent.ctx, agent: w.agent, profileKey: "worker", writeScope: ["src/a"],
  });
  assert.equal(rw.ok, true, rw.error);
  assert.equal(w.tools.get("write") !== undefined, true);
  assert.equal(w.tools.get("cluster_task"), undefined);
  const okVerdict = w.tools.checkGuard({ name: "write", arguments: { path: "src/a/file.ts" } });
  const badVerdict = w.tools.checkGuard({ name: "write", arguments: { path: "etc/passwd" } });
  assert.equal(okVerdict, undefined);
  assert.ok(badVerdict && badVerdict.info?.code === "WRITE_SCOPE_DENIED");

  // workerReadonly 无 write
  const wr = makeFakeTools();
  applyManagedWhitelistSync({ ctx: wr.agent.ctx, agent: wr.agent, profileKey: "workerReadonly" });
  assert.equal(wr.tools.get("write"), undefined);

  // leader 见 send_message/subagent/list_agents，窄 task 有 claimId（complete）无 session_send，guard 生效
  const l = makeFakeTools();
  const rl = applyManagedWhitelistSync({
    ctx: l.agent.ctx, agent: l.agent, profileKey: "leader", isTargetAllowed: (t) => t === "member-1",
  });
  assert.equal(rl.ok, true, rl.error);
  for (const name of ["subagent", "send_message", "list_agents", "cluster_task"]) {
    assert.ok(l.tools.get(name), `${name} Leader 可见`);
  }
  assert.equal(l.tools.get("session_send"), undefined);
  assert.deepEqual(l.tools.get("cluster_task").parameters.properties.action.enum, [...roleRule("leader").task]);
  assert.ok("claimId" in l.tools.get("cluster_task").parameters.properties);
  assert.equal(l.tools.checkGuard({ name: "send_message", arguments: { agent: "member-1", message: "hi" } }), undefined);
  assert.ok(l.tools.checkGuard({ name: "send_message", arguments: { agent: "outsider", message: "hi" } }));
});

test("restrict 未真实生效（禁用工具仍可见）→ fail-closed 回滚，不留半截 surface", () => {
  const { agent, tools, sp } = makeFakeTools({ restrictNoop: true });
  const r = applyManagedWhitelistSync({ ctx: agent.ctx, agent, profileKey: "verifier" });
  assert.equal(r.ok, false);
  assert.equal(r.reason, "tool_still_visible");
  assert.equal(tools._stats().activeRestricts, 0);
  assert.equal(tools._stats().ownCount, 0);
  assert.equal(tools._stats().guardCount, 0);
  assert.equal(sp.contexts.size, 0, "回滚后价值观 context 也清理干净");
});

test("同 agent 预置 own 层 cluster_task 假收窄时切换普通白名单不撞 duplicate（先释放后注册）", () => {
  const { agent, tools } = makeFakeTools();
  const r1 = applyManagedWhitelistSync({ ctx: agent.ctx, agent, profileKey: "leader" });
  assert.equal(r1.ok, true);
  // 外部模拟旧实例残留 own cluster_task：sharedRegistry 已有记录时再次切换先释放再装
  releaseManagedWhitelistForAgent(agent);
  // 外部旧插件 own 工具占位不应导致 Leader 窄注册失败（own 冲突时尽力报错回滚且不抛）
  const r2 = applyManagedWhitelistSync({ ctx: agent.ctx, agent, profileKey: "leader" });
  assert.equal(r2.ok, true);
});

test("协调器 computeProfile：在岗负责人 projectOwner、无 primary 根会话 preOwner、已有主会话 ordinary", () => {
  const ownerSid = "owner-1";
  const ownerAgent = {
    id: ownerSid, session: { id: ownerSid, header: { id: ownerSid, cwd: "/tmp/ws-owned" } },
    ctx: makeFakeTools().agent.ctx,
  };
  // 让每个 agent 用独立假 tools（上面工厂闭包独立）
  const mk = (sid, cwd) => {
    const f = makeFakeTools();
    f.agent.id = sid;
    f.agent.session = { id: sid, header: { id: sid, cwd } };
    return f.agent;
  };
  const aOwner = mk(ownerSid, "/tmp/ws-owned");
  const aPre = mk("pre-1", "/tmp/ws-free");
  const aOrd = mk("ord-1", "/tmp/ws-owned");
  const map = new Map([[ownerSid, aOwner], ["pre-1", aPre], ["ord-1", aOrd]]);
  const engine = {
    isActiveProjectOwnerSession: (sid) => sid === ownerSid,
    projectOwners: {
      toJSON: () => ({ workspaces: { "/tmp/ws-owned": { primary: { sessionId: ownerSid } }, "/tmp/ws-free": { primary: null } } }),
      livePrimary: () => null,
    },
    teamForLeaderSession: () => null,
  };
  const c = createRoleSurfaceCoordinator({ ctx: { get: (n) => (n === "agents" ? { get: (id) => map.get(id) } : undefined) }, engine });
  assert.equal(c.computeProfile(ownerSid), "projectOwner");
  assert.equal(c.computeProfile("pre-1"), "preOwner");
  assert.equal(c.computeProfile("ord-1"), "ordinary");
  const b = c.beforeStep(aPre);
  assert.equal(b.ok, true);
  assert.equal(c.beforeStep(aOwner).active, true);
  c.dispose();
});

test("协调器 beforeStep 即使负责人/普通画像 surface 安装抛错也永不 reject 聊天回合", () => {
  const badTools = {
    restrict() { throw new Error("boom restrict"); },
    register() { throw new Error("no"); },
    get(name) { return { name }; },
  };
  const ownerAgent = { id: "o", session: { id: "o", header: { id: "o", cwd: "/tmp/ws" } }, ctx: { tools: badTools, get: (n) => (n === "tools" ? badTools : undefined) } };
  const engine = {
    isActiveProjectOwnerSession: (sid) => sid === "o",
    projectOwners: { toJSON: () => ({ workspaces: {} }) },
  };
  const c = createRoleSurfaceCoordinator({ ctx: { get: () => undefined }, engine });
  const res = c.beforeStep(ownerAgent);
  assert.equal(res.ok, true);
  assert.equal(res.reject, false);
  const c2 = createRoleSurfaceCoordinator({ ctx: { get: () => undefined }, engine: { ...engine, isActiveProjectOwnerSession: () => false } });
  const ordRes = c2.beforeStep(ownerAgent);
  assert.equal(ordRes.ok, true);
  assert.equal(ordRes.reject, false, "普通画像安装失败同样不阻断用户聊天");
});

test("HMR 跨实例收养：c2 接管同签名 surface 后，旧实例 c1 dispose 不误拆当前生效面", () => {
  const { agent, tools } = makeFakeTools();
  const engine = {
    isActiveProjectOwnerSession: () => true,
    valuesItemsForPrompt: () => undefined,
    projectOwners: { toJSON: () => ({ workspaces: {} }) },
  };
  const ctx = { get: (n) => (n === "agents" ? { get: () => agent } : undefined) };
  const c1 = createRoleSurfaceCoordinator({ ctx, engine });
  const r1 = c1.installBySession("s-test");
  assert.equal(r1.installed, true);
  assert.equal(tools._stats().activeRestricts, 1);

  const c2 = createRoleSurfaceCoordinator({ ctx, engine });
  const r2 = c2.installBySession("s-test");
  assert.equal(r2.ok, true);
  assert.equal(tools._stats().activeRestricts, 1, "不重复叠 restrict");
  const d1 = c1.dispose();
  assert.equal(d1.released, 0, "旧实例不再持有该记录");
  assert.equal(tools._stats().activeRestricts, 1, "旧实例 dispose 不影响新实例接管的 surface");
  const d2 = c2.dispose();
  assert.equal(d2.released, 1);
  assert.equal(tools._stats().activeRestricts, 0);
});

test("接管时释放 globalThis 遗留负责人 surface 的旧管理基线/values disposer", () => {
  const { agent, sp } = makeFakeTools();
  const key = Symbol.for("dsh-agent-cluster.projectOwnerGoalSurface.registry.v1");
  if (!(globalThis[key] instanceof WeakMap)) globalThis[key] = new WeakMap();
  let cleaned = 0;
  sp.context({ name: PROJECT_OWNER_MANAGEMENT_BASELINE_CONTEXT, order: 230, required: true, text: () => "旧1948字管理基线" });
  globalThis[key].set(agent, { disposers: [() => { sp.contexts.delete(PROJECT_OWNER_MANAGEMENT_BASELINE_CONTEXT); cleaned += 1; }] });
  const r = applyManagedWhitelistSync({ ctx: agent.ctx, agent, profileKey: "projectOwner" });
  assert.equal(r.ok, true);
  assert.equal(cleaned, 1);
  assert.equal(globalThis[key].get(agent), undefined);
  assert.equal(sp.contexts.has("agent-cluster:management-baseline"), false);
  assert.equal(sp.contexts.get(PROJECT_OWNER_MANAGEMENT_BASELINE_CONTEXT)?.text, PROJECT_OWNER_MANAGEMENT_BASELINE_TEXT,
    "legacy 清理后只由 role-surface 安装一条当前管理基线");
  assert.equal([...sp.contexts.keys()].filter((name) => name === PROJECT_OWNER_MANAGEMENT_BASELINE_CONTEXT).length, 1);
});

test("specForRoleProfile 纯规格：reduce/supervisor/auditor 含 cluster_task 窄参数与只读工具差异", () => {
  assert.ok(specForRoleProfile("reduce").allow.includes("cluster_task"));
  assert.ok(specForRoleProfile("supervisor").allow.includes("cluster_peer_send"));
  assert.equal(specForRoleProfile("supervisor").allow.includes("write"), false);
  assert.ok(specForRoleProfile("auditor").taskActions.includes("report"));
});

test("P0-1：跨区 temp 会话即使被 occupancy 计入在岗目标，也不得判为项目负责人或安装 Owner 治理面", () => {
  const f = makeFakeTools();
  const tempId = "temp-cross-1";
  f.agent.id = tempId;
  f.agent.session = { id: tempId, header: { id: tempId, cwd: "/tmp/other-workspace" } };
  const engine = {
    // 真实 engine 的 isActiveProjectOwnerSession 会包含未过期 temp
    isActiveProjectOwnerSession: (sid) => sid === tempId,
    tempWorkspaceSessions: { list: () => [{ sessionId: tempId }] },
    projectOwners: {
      snapshot: () => ({ workspaces: {
        "/tmp/other-workspace": { primary: null, temps: [{ sessionId: tempId, state: "active", expiresAt: new Date(Date.now() + 60000).toISOString() }] },
      } }),
    },
    teamForLeaderSession: () => null,
  };
  const ctx = { get: (n) => (n === "agents" ? { get: () => f.agent } : undefined) };
  const c = createRoleSurfaceCoordinator({ ctx, engine });
  assert.equal(c.computeProfile(tempId), "external");
  const step = c.beforeStep(f.agent);
  assert.equal(step.ok, true);
  assert.equal(step.active, false);
  assert.equal(f.tools._stats().activeRestricts, 0, "temp 不应被装 Owner/普通层");
  assert.equal(f.tools.get("cluster_team") !== undefined, true, "保留 temp 管理器既有 deny 语义，coordinator 不擅自放权");
});

test("P1-1：新根会话 created 即按名册装普通层（cluster_* 4 件立刻不可见），不等下一步", () => {
  const f = makeFakeTools();
  const sid = "new-ordinary";
  f.agent.id = sid;
  f.agent.session = { id: sid, header: { id: sid, cwd: "/tmp/ws-owned" } };
  const engine = {
    isActiveProjectOwnerSession: () => false,
    tempWorkspaceSessions: { list: () => [] },
    teamForLeaderSession: () => null,
    projectOwners: {
      snapshot: () => ({ workspaces: { "/tmp/ws-owned": { primary: { sessionId: "owner-1", state: "active" } } } }),
    },
  };
  const c = createRoleSurfaceCoordinator({ ctx: { get: () => undefined }, engine });
  const r = c.onAgentCreated(f.agent);
  assert.equal(r.ok, true);
  assert.equal(r.profileKey, "ordinary");
  for (const name of ["cluster_task", "cluster_team", "cluster_user_action", "cluster_peers", "cluster_peer_send"]) {
    assert.equal(f.tools.get(name), undefined, `${name} 创建即裁掉`);
  }
  assert.equal(f.tools.get("bash") !== undefined, true);
});

test("P1-4 加固：surface 安装失败时绝不 reject 回合，但尝试最小权限兜底裁掉高风险工具", () => {
  const f = makeFakeTools();
  const sid = "owner-fallback";
  const engine = {
    isActiveProjectOwnerSession: () => true,
    projectOwners: {
      toJSON: () => ({ workspaces: {} }),
      snapshot: () => ({ workspaces: { "/tmp/ws": { primary: { sessionId: sid, state: "active" } } } }),
    },
    teamForLeaderSession: () => null,
  };
  f.agent.id = sid;
  f.agent.session = { id: sid, header: { id: sid, cwd: "/tmp/ws" } };
  // 让 allow restrict 抛错（模拟真实宿主未知 allow / 安装失败），deny 仍可用
  const rawRestrict = f.tools.restrict.bind(f.tools);
  f.tools.restrict = (filter) => {
    if (filter && Array.isArray(filter.allow)) throw new Error("simulated allow restrict failure");
    return rawRestrict(filter);
  };
  const c = createRoleSurfaceCoordinator({ ctx: { get: () => undefined }, engine });
  const step = c.beforeStep(f.agent);
  assert.equal(step.ok, true, "绝不 reject 回合");
  assert.equal(step.reject, false);
  assert.equal(step.degraded, true);
  assert.equal(f.tools.get("workspace_open"), undefined, "高风险工具被兜底 deny");
  assert.equal(f.tools.get("plugin_manager") !== undefined, true, "plugin_manager 在 Owner 白名单内（调用期另有窄 guard）");
  assert.equal(f.tools.get("ask_user_question"), undefined, "Owner 兜底 deny 含 ask_user_question（Owner allow 不含它）");
  assert.equal(f.tools.get("bash") !== undefined, true, "普通工作工具不被兜底误裁");
  // 下一次成功安装时应释放兜底层，只留正式 allow 层
  f.tools.restrict = rawRestrict;
  const ok = c.beforeStep(f.agent);
  assert.equal(ok.ok, true);
  assert.equal(f.tools._stats().activeRestricts, 1, "兜底 deny 已释放，只剩正式 1 层");
  c.dispose();
});

test("P1-B：PTC 保留入口 run_code 不被可见面复核误判 residual：worker/verifier/owner 安装成功且无 run_code guard", () => {
  for (const profileKey of ["worker", "verifier", "projectOwner"]) {
    const f = makeFakeTools();
    // PTC root 的 getAll 只剩保留入口 run_code（allow 组装已剔除它，不属于白名单语义）
    f.tools.getAll = () => [{ name: "run_code" }];
    const r = applyManagedWhitelistSync({ ctx: f.agent.ctx, agent: f.agent, profileKey });
    assert.equal(r.ok, true, `${profileKey}: ${r.error || r.reason}`);
    assert.equal(r.residualVisible.includes("run_code"), false, `${profileKey} residualVisible 不含 run_code`);
    assert.equal(r.residualVisible.length, 0, `${profileKey} residualVisible 为空`);
    assert.equal(r.guarded.includes("run_code"), false, `${profileKey} 不应为 run_code 加 guard`);
    assert.equal(f.tools.checkGuard({ name: "run_code" }), undefined, `${profileKey} 无 run_code 调期拦截`);
  }
});

test("常驻 Leader 首步前协调器接管引擎预装的 leader 面：不释放重装 own cluster_task（防首步 UNKNOWN_TOOL）", () => {
  const f = makeFakeTools();
  const sid = "leader-adopt-1";
  f.agent.id = sid;
  f.agent.session = { id: sid, header: { id: sid, cwd: "/tmp/ws-leader-adopt" } };
  const target = (entry) => entry === sid;
  const enginePre = {
    isActiveProjectOwnerSession: () => false,
    runner: { sessionRole: () => null },
    isLeaderTeamMemberTarget: (leader, member) => leader === sid && member === "member-1",
    teamForLeaderSession: () => ({ id: "team-adopt", name: "交付团队", charter: "交付", status: "active", leader: { sessionId: sid } }),
    projectOwners: { snapshot: () => ({ workspaces: {} }), toJSON: () => ({ workspaces: {} }) },
  };
  // 模拟 engine.teamHire：当前引擎用自己的 surfaceOwnerToken 预装 leader 面。
  enginePre.surfaceOwnerToken = Symbol("engine-pre");
  const pre = applyManagedWhitelistSync({
    ctx: f.agent.ctx, agent: f.agent, sessionId: sid, profileKey: "leader", valuesRole: "leader",
    ownerToken: enginePre.surfaceOwnerToken, isTargetAllowed: target,
  });
  assert.equal(pre.ok, true, pre.error);
  assert.equal(f.tools.get("cluster_task") !== undefined, true, "预装后 cluster_task 可见");
  const before = f.tools._stats();
  const coordinator = createRoleSurfaceCoordinator({ ctx: { get: () => undefined }, engine: enginePre });
  const step = coordinator.beforeStep(f.agent);
  assert.equal(step.ok, true);
  const after = f.tools._stats();
  assert.equal(after.restrictCallCount, before.restrictCallCount, "pre-step 不应释放重装 whitelist/own cluster_task");
  assert.equal(after.ownCount, before.ownCount);
  assert.equal(after.guardCount, before.guardCount);
  assert.ok(f.tools.get("cluster_task"), "首步 call 前 cluster_task 仍在 own 层");
  coordinator.dispose();
  assert.equal(f.tools._stats().ownCount, 0, "dispose 时按认领后的所有权释放");
});

test("跨 engine/HMR：旧引擎预装的 leader 面不被新协调器认领，必须按新引擎重装", () => {
  const f = makeFakeTools();
  const sid = "leader-hmr-1";
  f.agent.id = sid;
  f.agent.session = { id: sid, header: { id: sid, cwd: "/tmp/ws-leader-hmr" } };
  const oldEngine = {
    isActiveProjectOwnerSession: () => false, runner: { sessionRole: () => null },
    teamForLeaderSession: () => ({ id: "team-hmr", name: "交付团队", charter: "交付", status: "active", leader: { sessionId: sid } }),
    projectOwners: { snapshot: () => ({ workspaces: {} }), toJSON: () => ({ workspaces: {} }) },
    surfaceOwnerToken: Symbol("old-engine"),
  };
  const pre = applyManagedWhitelistSync({
    ctx: f.agent.ctx, agent: f.agent, sessionId: sid, profileKey: "leader", valuesRole: "leader",
    ownerToken: oldEngine.surfaceOwnerToken, isTargetAllowed: () => false,
  });
  assert.equal(pre.ok, true, pre.error);
  const before = f.tools._stats();
  const newEngine = {
    ...oldEngine,
    surfaceOwnerToken: Symbol("new-engine"),
    isLeaderTeamMemberTarget: () => true,
  };
  const c = createRoleSurfaceCoordinator({ ctx: { get: () => undefined }, engine: newEngine });
  c.beforeStep(f.agent);
  const after = f.tools._stats();
  assert.ok(after.restrictCallCount > before.restrictCallCount, "新引擎不认领旧面，应重装");
  assert.equal(f.tools.get("cluster_task") !== undefined, true, "重装后 cluster_task 仍可见");
  c.dispose();
  assert.equal(f.tools._stats().ownCount, 0);
});

test("错误 valuesRole 的引擎预装 leader 面不被认领", () => {
  const f = makeFakeTools();
  const sid = "leader-val-1";
  f.agent.id = sid;
  f.agent.session = { id: sid, header: { id: sid, cwd: "/tmp/ws-leader-val" } };
  const engine = {
    isActiveProjectOwnerSession: () => false, runner: { sessionRole: () => null },
    teamForLeaderSession: () => ({ id: "team-val", name: "交付团队", charter: "交付", status: "active", leader: { sessionId: sid } }),
    projectOwners: { snapshot: () => ({ workspaces: {} }), toJSON: () => ({ workspaces: {} }) },
    surfaceOwnerToken: Symbol("engine-val"),
  };
  const pre = applyManagedWhitelistSync({
    ctx: f.agent.ctx, agent: f.agent, sessionId: sid, profileKey: "leader", valuesRole: "leader",
    ownerToken: engine.surfaceOwnerToken, isTargetAllowed: () => false,
  });
  assert.equal(pre.ok, true, pre.error);
  const before = f.tools._stats();
  const plannerEngine = { ...engine, isPlanningLeaderSession: (id) => id === sid, teamForLeaderSession: () => ({ id: "team-plan", name: "交付团队", charter: "交付", status: "active", leader: { sessionId: sid } }) };
  const c = createRoleSurfaceCoordinator({ ctx: { get: () => undefined }, engine: plannerEngine });
  c.beforeStep(f.agent);
  assert.ok(f.tools._stats().restrictCallCount > before.restrictCallCount, "valuesRole 不一致不认领");
  c.dispose();
});

test("P1-B：协调器非严格模式下 Owner/Leader 不因 getAll 含 run_code 而加拒绝 run_code 的 guard", () => {
  const owner = makeFakeTools();
  owner.agent.id = "owner-ptc";
  owner.agent.session = { id: "owner-ptc", header: { id: "owner-ptc", cwd: "/tmp/ws-ptc" } };
  owner.tools.getAll = () => [{ name: "run_code" }];
  const ownerEngine = {
    isActiveProjectOwnerSession: () => true,
    teamForLeaderSession: () => null,
    projectOwners: { toJSON: () => ({ workspaces: {} }) },
  };
  const ownerC = createRoleSurfaceCoordinator({ ctx: { get: () => undefined }, engine: ownerEngine });
  const ownerStep = ownerC.beforeStep(owner.agent);
  assert.equal(ownerStep.ok, true);
  assert.equal(ownerStep.degraded, undefined, "Owner 不应因 run_code 误判降级");
  assert.equal(owner.tools._stats().guardCount, 2, "Owner send_message 目标 guard + 本插件窄 plugin_manager guard，无 residual guard");
  assert.equal(owner.tools.checkGuard({ name: "run_code" }), undefined);
  ownerC.dispose();

  const leader = makeFakeTools();
  leader.agent.id = "leader-ptc";
  leader.agent.session = { id: "leader-ptc", header: { id: "leader-ptc", cwd: "/tmp/ws-ptc" } };
  leader.tools.getAll = () => [{ name: "run_code" }];
  const leaderEngine = {
    isActiveProjectOwnerSession: () => false,
    teamForLeaderSession: () => ({ id: "team-1", name: "交付团队", status: "active", leader: { sessionId: "leader-ptc" } }),
    projectOwners: { toJSON: () => ({ workspaces: {} }) },
  };
  const leaderC = createRoleSurfaceCoordinator({ ctx: { get: () => undefined }, engine: leaderEngine });
  const leaderStep = leaderC.beforeStep(leader.agent);
  assert.equal(leaderStep.ok, true);
  assert.equal(leaderStep.degraded, undefined);
  // Leader 只有一个 send_message 目标 guard；run_code 不应被额外 guard 拦截
  const guards = leader.tools._stats().guardCount;
  assert.equal(leader.tools.checkGuard({ name: "run_code" }), undefined);
  assert.equal(guards, 1, "仅 Leader 目标 guard，无 residual guard");
  leaderC.dispose();
});

test("同画像提前返回不跳过 degradedIssues：上次软降级装的 preOwner 下次必须重试恢复窄 cluster_task", () => {
  const f = makeFakeTools();
  const sid = "deg-pre-1";
  f.agent.id = sid;
  f.agent.session = { id: sid, header: { id: sid, cwd: "/tmp/ws-free-deg" } };
  const engine = {
    isActiveProjectOwnerSession: () => false,
    tempWorkspaceSessions: { list: () => [] },
    teamForLeaderSession: () => null,
    projectOwners: { snapshot: () => ({ workspaces: {} }) },
  };
  const c = createRoleSurfaceCoordinator({ ctx: { get: () => undefined }, engine });
  const rawRegister = f.tools.register.bind(f.tools);
  let failOnce = true;
  f.tools.register = (def) => {
    if (def?.name === "cluster_task" && failOnce) {
      failOnce = false;
      throw new Error("simulated narrow registration failure");
    }
    return rawRegister(def);
  };
  const first = c.syncAgent(f.agent);
  assert.equal(first.profileKey, "preOwner");
  assert.equal(first.installed, true);
  assert.ok(Array.isArray(first.degradedIssues) && first.degradedIssues.length > 0, "首次安装带 degradedIssues");
  assert.equal(f.tools._stats().ownCount, 0, "窄注册失败时 own 层尚未装入");

  const second = c.syncAgent(f.agent);
  assert.equal(second.ok, true);
  assert.equal(second.installed, true, "同画像但上次降级必须重试，不得被提前返回挡住");
  assert.equal(second.degradedIssues, undefined);
  assert.deepEqual(f.tools.get("cluster_task").parameters.properties.action.enum, ["plan", "start"]);
  assert.equal(f.tools._stats().activeRestricts, 1, "重试后 restrict 不叠层");
  c.dispose();
});

test("DSH 0.4 ui-cua：受限角色面把 own-scoped cua/cua_run_code 记为 guarded 并调用期拒绝，不再报 tool_still_visible", () => {
  const cuaOwn = ["cua", "cua_run_code"].map((name) => ({ name, description: "host computer use" }));
  for (const profileKey of ["worker", "workerReadonly", "verifier", "leader", "supervisor"]) {
    const f = makeFakeTools({ extraOwnTools: cuaOwn });
    const r = applyManagedWhitelistSync({ ctx: f.agent.ctx, agent: f.agent, profileKey });
    assert.equal(r.ok, true, `${profileKey}: ${r.error || r.reason}`);
    for (const name of ["cua", "cua_run_code"]) {
      assert.ok(r.guarded.includes(name), `${profileKey}: ${name} 记入 guarded`);
      assert.equal(r.residualVisible.includes(name), false, `${profileKey}: strict 模式 guarded 工具不再算未处理 residual`);
      const verdict = f.tools.checkGuard({ name, arguments: {} });
      assert.ok(verdict, `${profileKey}: ${name} 调用被 guard 拒绝`);
      assert.equal(verdict.info?.code, "ROLE_TOOL_DENIED");
      assert.match(verdict.reason, /当前角色不支持调用/);
    }
    const allow = MANAGED_ROLE_ALLOW_CANDIDATES[profileKey];
    for (const name of allow.filter((tool) => ["read", "bash", "glob", "grep"].includes(tool))) {
      assert.notEqual(f.tools.get(name), undefined, `${profileKey}: allow 工具 ${name} 仍可见`);
      assert.equal(f.tools.checkGuard({ name, arguments: {} }), undefined, `${profileKey}: allow 工具 ${name} 不被 guard 误伤`);
    }
    assert.equal(r.guarded.some((name) => allow.includes(name)), false, `${profileKey}: allow 工具不进 guarded`);
  }
});

test("DSH 0.4 ui-cua 处理不豁免未知 own-scoped residual：strict 仍 tool_still_visible 并回滚", () => {
  const f = makeFakeTools({
    extraOwnTools: [
      { name: "cua_run_code", description: "host computer use" },
      { name: "mystery_own_tool", description: "unknown own tool" },
    ],
  });
  const r = applyManagedWhitelistSync({ ctx: f.agent.ctx, agent: f.agent, profileKey: "worker" });
  assert.equal(r.ok, false);
  assert.equal(r.reason, "tool_still_visible");
  assert.deepEqual(r.missing, ["mystery_own_tool"]);
  assert.equal(f.tools._stats().activeRestricts, 0, "失败回滚不留 restrict 层");
  assert.equal(f.tools._stats().guardCount, 0, "失败回滚不留 guard");
});

test("DSH 0.4 ui-cua：宿主没有 tools.guard 时受限角色仍 fail-closed，不携带可调用 CUA 工具启动", () => {
  const f = makeFakeTools({ extraOwnTools: [{ name: "cua_run_code", description: "host computer use" }] });
  f.tools.guard = undefined;
  const r = applyManagedWhitelistSync({ ctx: f.agent.ctx, agent: f.agent, profileKey: "worker" });
  assert.equal(r.ok, false);
  assert.equal(r.reason, "tool_still_visible");
  assert.ok(r.missing.includes("cua_run_code"));
  assert.equal(f.tools._stats().activeRestricts, 0, "失败回滚不留 restrict 层");
});

test("Owner/普通会话不因 ui-cua 扩权或误伤：Owner allow 不扩，ordinary 保留宿主自有工具面", () => {
  const owner = makeFakeTools({ extraOwnTools: [{ name: "cua_run_code", description: "host computer use" }] });
  const ro = applyManagedWhitelistSync({ ctx: owner.agent.ctx, agent: owner.agent, profileKey: "projectOwner" });
  assert.equal(ro.ok, true, ro.error);
  assert.equal(ro.allow.includes("cua_run_code"), false, "不得把 CUA 加入 Owner allow");
  assert.equal(ro.allow.includes("cua"), false);
  assert.ok(owner.tools.checkGuard({ name: "cua_run_code", arguments: {} }), "既有 residual guard 行为保持：Owner 残留 CUA 仍被拒");

  const ordinary = makeFakeTools({ extraOwnTools: [{ name: "cua_run_code", description: "host computer use" }] });
  const rord = applyManagedWhitelistSync({ ctx: ordinary.agent.ctx, agent: ordinary.agent, profileKey: "ordinary" });
  assert.equal(rord.ok, true, rord.error);
  assert.equal(rord.guarded.includes("cua_run_code"), false, "普通会话不加 residual guard");
  assert.notEqual(ordinary.tools.get("cua_run_code"), undefined, "普通会话保留宿主自有工具");
  assert.equal(ordinary.tools.checkGuard({ name: "cua_run_code", arguments: {} }), undefined);
});
