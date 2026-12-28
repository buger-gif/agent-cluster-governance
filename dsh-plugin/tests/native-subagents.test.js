/**
 * native-subagents.test.js — W72 纯逻辑：存活原生子代理自动归到 active primary 项目负责人名下。
 *
 * 覆盖：精确父子链/嵌套树/多项目负责人/受管子树去重、resident vs executing、start/end runId 防误删、
 * inactive 过滤与冷恢复、对账补在途、诊断/异常/无 API → unknown/unavailable（绝不报 0）、
 * single-flight + 注入时钟 TTL、动作校验与真实宿主调用参数。全部 fake，不依赖真实宿主。
 */
import assert from "node:assert/strict";
import test from "node:test";
import { createNativeSubagentManager } from "../lib/native-subagents.js";

function row(id, parentId, depth, extra = {}) {
  return {
    kind: "child",
    id,
    parentId,
    depth,
    path: `p/${id}-name`,
    name: `${id}-name`,
    label: `label ${id}`,
    mode: "spawn",
    activity: "running",
    hasChildren: false,
    ...extra,
  };
}

function makeHarness(opts = {}) {
  let now = opts.start ?? 1_000_000;
  const agents = new Map();
  for (const projectOwner of opts.projectOwners ?? [{ sessionId: "project-owner-1" }]) {
    if (typeof projectOwner.sessionId === "string") agents.set(projectOwner.sessionId, { id: projectOwner.sessionId, status: "running" });
  }
  const state = {
    projectOwners: opts.projectOwners ?? [{ sessionId: "project-owner-1" }],
    rows: new Map(),
    campaigns: opts.campaigns ?? [],
    teams: opts.teams ?? [],
    calls: { list: [], send: [], interrupt: [] },
    logs: [],
    agents,
    sendError: null,
    interruptError: null,
    listImpl: null,
    ttlMs: opts.ttlMs ?? 12_000,
    advance(ms) { now += ms; },
    clock() { return now; },
  };
  const subagents = {
    async listDescendants(root, signal) {
      state.calls.list.push({ root, at: now, signal });
      if (state.listImpl) return state.listImpl(root, state, signal);
      return (state.rows.get(root) || []).map((item) => ({ ...item }));
    },
    async sendMessage(sender, targetId, content, options) {
      state.calls.send.push({ sender, targetId, content, options });
      if (state.sendError) throw state.sendError;
      return "msg-1";
    },
    async interrupt(target, options) {
      state.calls.interrupt.push({ target, options });
      if (state.interruptError) throw state.interruptError;
      return true;
    },
  };
  const agentsService = { get: (id) => agents.get(id) };
  // 真实 ClusterEngine 形状：engine 本身没有 listCampaigns/getCampaign，索引与快照在 engine.store。
  const campaignId = (campaign, index) => campaign.id || `camp-${index + 1}`;
  const engine = {
    projectOwnersView: () => ({
      version: 1,
      epoch: 0,
      seq: 0,
      workspaces: state.projectOwners.map((projectOwner) => ({
        workspaceId: projectOwner.workspaceId || `ws-${projectOwner.sessionId}`,
        workspacePath: `/tmp/ws-${projectOwner.sessionId}`,
        primary: { state: "active", ...projectOwner },
        tempCandidates: [],
        ended: [],
      })),
    }),
    store: {
      // listCampaigns() 只返回 state 索引摘要（nodes 为计数），完整节点/observedSubagents 要 getCampaign。
      listCampaigns: () => state.campaigns.map((campaign, index) => ({
        id: campaignId(campaign, index),
        status: campaign.status || "running",
        nodes: Array.isArray(campaign.nodes) ? campaign.nodes.length : 0,
        observedSubagents: Array.isArray(campaign.observedSubagents) ? campaign.observedSubagents.length : 0,
      })),
      getCampaign: (id) => {
        const index = state.campaigns.findIndex((campaign, idx) => campaignId(campaign, idx) === id);
        return index >= 0 ? state.campaigns[index] : null;
      },
    },
    runner: { teams: { list: () => state.teams } },
  };
  const services = { agents: agentsService, subagents };
  const ctx = { get: (name) => services[name] ?? null };
  const manager = createNativeSubagentManager({
    ctx,
    engine,
    now: () => now,
    ttlMs: opts.ttlMs ?? 12_000,
    listTimeoutMs: opts.listTimeoutMs,
    logger: (message) => state.logs.push(message),
  });
  return { state, manager, agents, subagents, services, engine, ctx };
}

test("W72 原生子代理：精确父子链归 active primary 项目负责人；嵌套树/多项目负责人/受管子树剔除/元数据脱敏", async () => {
  const h = makeHarness({
    projectOwners: [{ sessionId: "project-owner-1" }, { sessionId: "project-owner-2" }, { sessionId: "project-owner-off", state: "ended" }],
    campaigns: [
      { nodes: [{ sessionId: "m1" }], observedSubagents: [{ id: "m3" }] },
      { nodes: [{ sessionId: "other-node", team: { members: [{ subagentId: "m4" }] } }] },
    ],
    teams: [{ leadSessionId: "lead-1", members: [{ subagentId: "m2" }], rejected: [{ subagentId: "m5" }] }],
  });
  const rows1 = [
    row("c1", "project-owner-1", 1),
    row("c2", "c1", 2, { path: "c1-name/c2-name" }),
    row("c3", "c2", 3, { activity: "inactive" }),
    // 父节点 c3 已 inactive（不展示），但 g 仍驻留：链仍精确到达 root，照实展示且不归到别人。
    row("g", "c3", 4, { path: null }),
    row("m1", "project-owner-1", 1),
    row("mx", "m1", 2),
    row("m2", "project-owner-1", 1),
    row("lead-1", "project-owner-1", 1),
    row("lead-child", "lead-1", 2),
    row("m3", "project-owner-1", 1),
    row("m4", "project-owner-1", 1),
    row("m5", "project-owner-1", 1),
    row("c4", "c2", 3, { path: "/Users/example/secret/plan.md", label: "line\nbreak\tlabel", prompt: "SECRET PROMPT", name: "  c4\tname  " }),
  ];
  h.state.rows.set("project-owner-1", rows1);
  h.state.rows.set("project-owner-2", [row("d1", "project-owner-2", 1)]);
  h.state.rows.set("project-owner-off", [row("off1", "project-owner-off", 1)]);
  h.agents.set("c1", { id: "c1", status: "running" });
  h.agents.set("c2", { id: "c2", status: "idle" });
  h.agents.set("c4", { id: "c4", status: "running" });

  await h.manager.refresh();
  const v1 = h.manager.view("project-owner-1");
  assert.equal(v1.status, "ok");
  assert.equal(v1.reason, null);
  assert.equal(v1.residentCount, 4, "驻留：c1/c2/g/c4；inactive c3 与受管子树全部剔除");
  assert.equal(v1.executingCount, 2, "正在执行：c1/c4；c2 虽驻留但 idle");
  assert.deepEqual(v1.nodes.map((n) => n.id), ["c1", "c2", "g", "c4"]);
  assert.deepEqual(v1.nodes.map((n) => n.depth), [1, 2, 4, 3]);
  assert.equal(v1.nodes[0].parentId, "project-owner-1");
  assert.equal(v1.nodes[1].parentId, "c1");
  assert.equal(v1.nodes[2].parentId, "c3");
  assert.equal(v1.nodes[2].path, "c1-name/c2-name/c3-name/g-name", "父节点 inactive 仍按命名链生成逻辑 path");
  assert.equal(v1.nodes[3].path, "c1-name/c2-name/c4 name", "本机绝对路径不入投影");
  assert.equal(v1.nodes[3].name, "c4 name");
  assert.equal(v1.nodes[3].label, "line break label");
  assert.equal(v1.nodes[3].executing, true);
  assert.equal("prompt" in v1.nodes[3], false, "不投影 prompt/会话内容");
  assert.equal(v1.nodes.every((n) => n.activity === "running" && n.live === true), true);
  assert.equal(new Set(v1.nodes.map((n) => n.id)).size, v1.nodes.length, "每个 childId 只计一次");
  assert.equal(JSON.stringify(v1).includes("/Users/example"), false, "不泄露本机绝对路径");
  assert.equal(JSON.stringify(v1).includes("SECRET PROMPT"), false, "不泄露 prompt");

  const v2 = h.manager.view("project-owner-2");
  assert.equal(v2.status, "ok");
  assert.deepEqual(v2.nodes.map((n) => n.id), ["d1"], "各自只归各自的项目负责人，不重复");
  assert.equal(v2.residentCount, 1);
  assert.equal(v2.executingCount, 0);

  const off = h.manager.view("project-owner-off");
  assert.equal(off.status, "unknown");
  assert.equal(off.reason, "not_active_primary");
  assert.equal(off.residentCount, null, "非 active primary：未知而非 0");
  assert.deepEqual(off.nodes, []);

  // 受管节点不能走原生动作（即使它在宿主树里真实存活）。
  await assert.rejects(
    () => h.manager.sendMessage({ projectOwnerSessionId: "project-owner-1", targetSessionId: "m1", message: "hi" }),
    (err) => err.status === 409 && err.code === "native_target_not_live",
  );
  assert.equal(h.state.calls.send.length, 0);
  assert.equal(h.state.calls.list.length, 4, "只为两个 active 项目负责人拉取树；被拒动作前 force 对账一次（2+2）");
});

test("W72 原生子代理：inactive 历史行不展示；冷恢复同一 id 重新出现（不保留旧 startedAt）", async () => {
  const h = makeHarness();
  h.state.rows.set("project-owner-1", [row("x", "project-owner-1", 1, { activity: "inactive" }), row("y", "project-owner-1", 1)]);

  await h.manager.refresh();
  let v = h.manager.view("project-owner-1");
  assert.deepEqual(v.nodes.map((n) => n.id), ["y"]);
  assert.equal(v.residentCount, 1);
  assert.equal(v.nodes[0].startedAt, null, "对账只知存活驻留，不伪造开始时间");

  // 冷恢复：同一 id 再次驻留。
  h.state.rows.set("project-owner-1", [row("x", "project-owner-1", 1), row("y", "project-owner-1", 1)]);
  await h.manager.refresh();
  assert.deepEqual(v.nodes.map((n) => n.id), ["y"], "TTL 内不额外拉取（single-flight/低频）");
  h.state.advance(h.state.ttlMs);
  await h.manager.refresh();
  v = h.manager.view("project-owner-1");
  assert.deepEqual(v.nodes.map((n) => n.id), ["x", "y"]);
  assert.equal(v.residentCount, 2);
  assert.equal(v.nodes.find((n) => n.id === "x").startedAt, null);
  assert.equal(v.nodes.find((n) => n.id === "x").activity, "running");

  // 再次结束后应从驻留列表消失。
  h.state.rows.set("project-owner-1", [row("y", "project-owner-1", 1)]);
  h.state.advance(h.state.ttlMs);
  await h.manager.refresh();
  v = h.manager.view("project-owner-1");
  assert.deepEqual(v.nodes.map((n) => n.id), ["y"]);

  // 冷恢复的 x 收到 start/新 run 后再结束：实时增删。
  h.state.rows.set("project-owner-1", [row("x", "project-owner-1", 1), row("y", "project-owner-1", 1)]);
  h.state.advance(h.state.ttlMs);
  await h.manager.refresh();
  h.manager.handleHostEvent({ id: "x", parentSessionId: "project-owner-1", runId: "r-new" }, "start");
  assert.equal(h.manager.handleHostEvent({ id: "x", parentSessionId: "project-owner-1", runId: "r-old" }, "end"), false);
  assert.equal(h.manager.view("project-owner-1").nodes.some((n) => n.id === "x"), true, "旧 run 的 end 不误删新 run");
  assert.equal(h.manager.handleHostEvent({ id: "x", parentSessionId: "project-owner-1", runId: "r-new" }, "end"), true);
  assert.equal(h.manager.view("project-owner-1").nodes.some((n) => n.id === "x"), false);
  assert.equal(h.manager.view("project-owner-1").residentCount, 1);
});

test("W72 原生子代理：start 实时加入、end runId 精确匹配才移除；runId 未知的 end 只标脏待对账", async () => {
  const h = makeHarness({ projectOwners: [{ sessionId: "project-owner-1" }, { sessionId: "project-owner-2" }] });
  h.state.rows.set("project-owner-1", [row("a", "project-owner-1", 1), row("b", "a", 2)]);
  await h.manager.refresh();
  const listBefore = h.state.calls.list.length;

  // start 事件：新节点实时出现（事件不带名称/label，只有已知元数据）。
  assert.equal(h.manager.handleHostEvent({ id: "n1", parentSessionId: "project-owner-1", runId: "r1" }, "start"), true);
  let v = h.manager.view("project-owner-1");
  let n1 = v.nodes.find((n) => n.id === "n1");
  assert.ok(n1);
  assert.equal(n1.parentId, "project-owner-1");
  assert.equal(n1.depth, 1);
  assert.equal(n1.name, null);
  assert.equal(n1.label, null);
  assert.equal(n1.activity, "running");
  assert.equal(typeof n1.startedAt, "string");
  assert.equal(v.residentCount, 3);

  // 子节点实时挂到已驻留父节点下，depth 递增。
  assert.equal(h.manager.handleHostEvent({ id: "n2", parentSessionId: "n1", runId: "r2" }, "start"), true);
  v = h.manager.view("project-owner-1");
  assert.equal(v.nodes.find((n) => n.id === "n2").depth, 2);
  assert.equal(v.nodes.find((n) => n.id === "n2").parentId, "n1");
  // 同一 id 重复 start 同一 run 幂等。
  assert.equal(h.manager.handleHostEvent({ id: "n1", parentSessionId: "project-owner-1", runId: "r1" }, "start"), true);
  assert.equal(h.manager.view("project-owner-1").residentCount, 4);

  // 对账发现的节点 runId 未知；直接 end 不猜、不删，标脏后下一次刷新（即使仍在 TTL 内）强制重拉。
  assert.equal(h.manager.handleHostEvent({ id: "a", parentSessionId: "project-owner-1", runId: "r-any" }, "end"), false);
  assert.equal(h.manager.view("project-owner-1").nodes.some((n) => n.id === "a"), true);
  const listsBeforeReconcile = h.state.calls.list.length;
  h.state.rows.set("project-owner-1", [row("c", "project-owner-1", 1)]);
  await h.manager.refresh();
  assert.equal(h.state.calls.list.length, listsBeforeReconcile + 1, "needsReconcile 绕过 TTL");
  v = h.manager.view("project-owner-1");
  assert.deepEqual(v.nodes.map((n) => n.id), ["c"], "对账补在途并清掉已离开的节点/事件空窗漏项");
  assert.equal(v.residentCount, 1);

  // 对账发现节点后收到 start（补 runId），旧 run 的 end 不删，当前 runId 的 end 才删。
  assert.equal(h.manager.handleHostEvent({ id: "c", parentSessionId: "project-owner-1", runId: "r-c1" }, "start"), true);
  assert.equal(h.manager.handleHostEvent({ id: "c", parentSessionId: "project-owner-1", runId: "r-old" }, "end"), false);
  assert.equal(h.manager.view("project-owner-1").nodes.some((n) => n.id === "c"), true);
  assert.equal(h.manager.handleHostEvent({ id: "c", parentSessionId: "project-owner-1", runId: "r-c1" }, "end"), true);
  assert.equal(h.manager.view("project-owner-1").residentCount, 0);
  assert.equal(h.state.calls.list.length, listsBeforeReconcile + 1, "start/end 实时更新不触发额外全量拉取");

  // 同一 id 新一轮 start 覆盖旧 runId；旧 end 不误删；新 end 删除。
  assert.equal(h.manager.handleHostEvent({ id: "c", parentSessionId: "project-owner-1", runId: "r-c2" }, "start"), true);
  assert.equal(h.manager.handleHostEvent({ id: "c", parentSessionId: "project-owner-1", runId: "r-c3" }, "start"), true);
  assert.equal(h.manager.handleHostEvent({ id: "c", parentSessionId: "project-owner-1", runId: "r-c2" }, "end"), false);
  assert.equal(h.manager.view("project-owner-1").nodes.some((n) => n.id === "c"), true);
  assert.equal(h.manager.handleHostEvent({ id: "c", parentSessionId: "project-owner-1", runId: "r-c3" }, "end"), true);

  // 其他 root 的 start 只进 해당 项目负责人；属于非 active 项目负责人根的事件不猜归属。
  h.state.rows.set("project-owner-2", []);
  assert.equal(h.manager.handleHostEvent({ id: "z", parentSessionId: "project-owner-2", runId: "r-z" }, "start"), true);
  assert.deepEqual(h.manager.view("project-owner-2").nodes.map((n) => n.id), ["z"]);
  assert.equal(h.manager.view("project-owner-1").nodes.some((n) => n.id === "z"), false);
  const beforeUnknown = h.state.calls.list.length;
  assert.equal(h.manager.handleHostEvent({ id: "q", parentSessionId: "unknown-root", runId: "r-q" }, "start"), false);
  assert.equal(h.manager.handleHostEvent({ id: "z", parentSessionId: "project-owner-1", runId: "r-wrong-parent" }, "end"), false);
  assert.equal(h.state.calls.list.length, beforeUnknown);
  assert.equal(h.manager.view("project-owner-1").residentCount, 0);
});

test("W72 原生子代理：single-flight、注入时钟 TTL（10–15s）、force 对账", async () => {
  const h = makeHarness({ ttlMs: 12_000 });
  let release;
  let count = 0;
  h.state.listImpl = () => {
    count += 1;
    if (count === 1) return new Promise((resolve) => { release = resolve; });
    return Promise.resolve([]);
  };
  const p1 = h.manager.refresh();
  const p2 = h.manager.refresh();
  const p3 = h.manager.refresh();
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(count, 1, "并发的 refresh 共享同一个在途对账");
  assert.equal(typeof release, "function");
  release([]);
  await Promise.all([p1, p2, p3]);
  assert.equal(count, 1);
  assert.equal(h.manager.view("project-owner-1").status, "ok");

  await h.manager.refresh();
  assert.equal(count, 1, "TTL 内不重复拉树");
  h.state.advance(11_999);
  await h.manager.refresh();
  assert.equal(count, 1);
  h.state.advance(1);
  await h.manager.refresh();
  assert.equal(count, 2, "过了 TTL 才重拉");
  await h.manager.refresh({ force: true });
  assert.equal(count, 3, "动作前 force 立即对账");
  assert.equal(h.manager.ttlMs, 12_000);
});

test("W72 原生子代理：诊断行/接口抛错/无 API/root 不 live → unknown/unavailable 且计数为 null（非 0）", async () => {
  // 诊断行 → unknown，过滤掉同批其它行，不拿半棵树冒充完整。
  const h = makeHarness();
  h.state.rows.set("project-owner-1", [row("a", "project-owner-1", 1), { kind: "diagnostic", reason: "corrupt", id: "bad" }]);
  await h.manager.refresh();
  let v = h.manager.view("project-owner-1");
  assert.equal(v.status, "unknown");
  assert.equal(v.reason, "diagnostic_corrupt");
  assert.equal(v.residentCount, null);
  assert.equal(v.executingCount, null);
  assert.deepEqual(v.nodes, []);

  // 恢复后 ok。
  h.state.rows.set("project-owner-1", [row("a", "project-owner-1", 1)]);
  h.state.advance(h.state.ttlMs);
  await h.manager.refresh();
  v = h.manager.view("project-owner-1");
  assert.equal(v.status, "ok");
  assert.equal(v.residentCount, 1);
  assert.equal(v.executingCount, 0);
  assert.equal(typeof v.observedAt, "string");

  // 接口抛错 → unknown/list_failed，计数 null。
  h.state.listImpl = () => { throw new Error("boom /Users/example/private"); };
  h.state.advance(h.state.ttlMs);
  await h.manager.refresh();
  v = h.manager.view("project-owner-1");
  assert.equal(v.status, "unknown");
  assert.equal(v.reason, "list_failed");
  assert.equal(v.residentCount, null);
  assert.equal(v.executingCount, null);
  assert.deepEqual(v.nodes, []);
  assert.equal(JSON.stringify(v).includes("/Users/example"), false);
  assert.equal(h.state.logs.some((line) => line.includes("listDescendants failed")), true);

  // 非数组 → unknown/list_invalid。
  h.state.listImpl = () => ({ nope: true });
  await h.manager.refresh({ force: true });
  v = h.manager.view("project-owner-1");
  assert.equal(v.status, "unknown");
  assert.equal(v.reason, "list_invalid");
  assert.equal(v.residentCount, null);

  // 父链缺失 → unknown/orphan_row。
  h.state.listImpl = null;
  h.state.rows.set("project-owner-1", [row("orphan", "ghost-parent", 1)]);
  await h.manager.refresh({ force: true });
  v = h.manager.view("project-owner-1");
  assert.equal(v.status, "unknown");
  assert.equal(v.reason, "orphan_row");
  assert.equal(v.residentCount, null);

  // 宿主没有 listDescendants → unavailable，计数 null。
  h.state.rows.set("project-owner-1", [row("a", "project-owner-1", 1)]);
  delete h.subagents.listDescendants;
  await h.manager.refresh({ force: true });
  v = h.manager.view("project-owner-1");
  assert.equal(v.status, "unavailable");
  assert.equal(v.reason, "list_unavailable");
  assert.equal(v.residentCount, null);
  assert.equal(v.executingCount, null);

  // 恢复接口但 root agent 不 live（项目负责人不在岗/live 不匹配）→ unknown/root_not_live。
  h.subagents.listDescendants = async function listDescendants(root) {
    h.state.calls.list.push({ root, at: h.state.clock() });
    return (h.state.rows.get(root) || []).map((item) => ({ ...item }));
  };
  h.agents.delete("project-owner-1");
  await h.manager.refresh({ force: true });
  v = h.manager.view("project-owner-1");
  assert.equal(v.status, "unknown");
  assert.equal(v.reason, "root_not_live");
  assert.equal(v.residentCount, null);
  assert.equal(v.executingCount, null);

  // 项目负责人不再 active primary → 状态未知（即使曾有缓存）。
  h.agents.set("project-owner-1", { id: "project-owner-1", status: "running" });
  await h.manager.refresh({ force: true });
  h.state.projectOwners = [];
  await h.manager.refresh();
  v = h.manager.view("project-owner-1");
  assert.equal(v.status, "unknown");
  assert.equal(v.reason, "not_active_primary");
  assert.equal(v.residentCount, null);
  assert.equal(v.executingCount, null);
  assert.equal(h.manager._states.has("project-owner-1"), false, "不再 active 的 root 缓存被清掉");

  // agents 服务缺失 → unavailable（不伪造 executing/驻留）。
  const h2 = makeHarness();
  h2.services.agents = null;
  await h2.manager.refresh();
  v = h2.manager.view("project-owner-1");
  assert.equal(v.status, "unavailable");
  assert.equal(v.reason, "agents_unavailable");
  assert.equal(v.residentCount, null);
  assert.equal(v.executingCount, null);
});

test("W72 原生子代理去重：真实 engine.store.listCampaigns/getCampaign 形状下按完整快照剔除受管子树与 observed", async () => {
  const h = makeHarness({ projectOwners: [{ sessionId: "project-owner-1" }] });
  h.state.rows.set("project-owner-1", [
    row("managed-root", "project-owner-1", 1),
    row("managed-child", "managed-root", 2),
    row("observed-1", "project-owner-1", 1),
    row("native-child", "project-owner-1", 1),
  ]);
  // 真实 ClusterEngine 没有这两个方法；索引摘要与完整快照都在 engine.store。
  assert.equal(typeof h.engine.listCampaigns, "undefined");
  assert.equal(typeof h.engine.getCampaign, "undefined");
  h.engine.store.listCampaigns = () => [{ id: "camp-1", nodes: 1, counts: { running: 1 } }];
  h.engine.store.getCampaign = (id) => {
    assert.equal(id, "camp-1");
    return { id: "camp-1", nodes: [{ sessionId: "managed-root" }], observedSubagents: [{ id: "observed-1" }] };
  };
  await h.manager.refresh();
  const v = h.manager.view("project-owner-1");
  assert.equal(v.status, "ok");
  assert.deepEqual(v.nodes.map((n) => n.id), ["native-child"], "受管节点及其子树、已观测子代理都归 campaign，不重复算原生");
  assert.equal(v.residentCount, 1);
  assert.equal(JSON.stringify(v).includes("managed-root"), false);
  const sent = await h.manager.sendMessage({ projectOwnerSessionId: "project-owner-1", targetSessionId: "managed-child", message: "hi" })
    .then(() => "unexpected-success", (err) => err);
  assert.equal(sent.status, 409);
  assert.equal(sent.code, "native_target_not_live", "受管 campaign 子树不能绕过原生动作校验");
});

test("W72 原生子代理去重回归：项目负责人 root 在 supervisor/singleInterface/nodes 中也豁免；缺 store 时 unknown 非 0 且动作拒绝", async () => {
  const h = makeHarness({
    projectOwners: [{ sessionId: "project-owner-1" }],
    // cluster_run 会把调用方项目负责人记为 supervisor 与 singleInterface；它同时可能被列为节点。
    campaigns: [{
      id: "camp-root",
      supervisor: { sessionId: "project-owner-1" },
      singleInterface: { sessionId: "project-owner-1" },
      nodes: [{ sessionId: "project-owner-1" }, { sessionId: "managed-root" }],
    }],
  });
  h.state.rows.set("project-owner-1", [
    row("managed-root", "project-owner-1", 1),
    row("managed-child", "managed-root", 2),
    row("native", "project-owner-1", 1),
  ]);
  await h.manager.refresh();
  let v = h.manager.view("project-owner-1");
  assert.equal(v.status, "ok");
  assert.deepEqual(v.nodes.map((n) => n.id), ["native"], "root 永远豁免，受管根及其子树仍剔除，不能整树变空");
  assert.equal(v.residentCount, 1);
  assert.equal(v.executingCount, 0);

  // 没有真实 engine.store 的 campaign 索引 → 不能把 managed 当空集；投影 unknown（计数 null），动作 503。
  delete h.engine.store.listCampaigns;
  v = h.manager.view("project-owner-1");
  assert.equal(v.status, "unknown");
  assert.equal(v.reason, "managed_lookup_failed");
  assert.equal(v.residentCount, null);
  assert.equal(v.executingCount, null);
  const err = await h.manager.sendMessage({ projectOwnerSessionId: "project-owner-1", targetSessionId: "native", message: "hi" })
    .then(() => null, (e) => e);
  assert.ok(err, "managed 查询失败时不能放行动作");
  assert.equal(err.status, 503);
  assert.equal(err.code, "native_unavailable");
  assert.equal(h.state.calls.send.length, 0);
});

test("W72 原生子代理事件缓冲：首次/失败对账为 unknown 时仍保留 start/end，成功对账后重放且 runId 仍生效", async () => {
  const h = makeHarness();
  h.state.rows.set("project-owner-1", [row("old", "project-owner-1", 1)]);
  h.state.listImpl = async () => { throw new Error("list down"); };
  await h.manager.refresh();
  let v = h.manager.view("project-owner-1");
  assert.equal(v.status, "unknown");
  assert.equal(v.reason, "list_failed");
  assert.equal(v.residentCount, null);

  // unknown（非 inflight）期间到达的权威事件：不能直接丢。
  h.manager.handleHostEvent({ id: "fresh", parentSessionId: "project-owner-1", runId: "r-fresh" }, "start");
  // 失败对账也不能清掉它（注入时钟跨过 TTL 触发下一次对账，仍失败）。
  h.state.advance(12_001);
  await h.manager.refresh();
  assert.equal(h.manager.view("project-owner-1").status, "unknown");

  h.state.listImpl = null; // 恢复：列表快照里没有 fresh，但 pending start 应重建它并恢复 runId。
  await h.manager.refresh({ force: true });
  v = h.manager.view("project-owner-1");
  assert.equal(v.status, "ok");
  assert.deepEqual(v.nodes.map((n) => n.id), ["old", "fresh"]);
  assert.ok(v.nodes.find((n) => n.id === "fresh").startedAt, "重放 start 时记录 observed startedAt");
  // 匹配当前 runId 的 end 才移除 fresh；旧 run 的 end 不能误删。
  h.manager.handleHostEvent({ id: "fresh", parentSessionId: "project-owner-1", runId: "r-stale" }, "end");
  assert.deepEqual(h.manager.view("project-owner-1").nodes.map((n) => n.id), ["old", "fresh"]);
  h.manager.handleHostEvent({ id: "fresh", parentSessionId: "project-owner-1", runId: "r-fresh" }, "end");
  assert.deepEqual(h.manager.view("project-owner-1").nodes.map((n) => n.id), ["old"]);
});

test("W72 原生子代理超时：listDescendants 收到 AbortSignal 并在 listTimeoutMs 后降级 unknown（非 0），不挂住调用方", async () => {
  const h = makeHarness({ listTimeoutMs: 25 });
  let seen = null;
  h.state.listImpl = (root, state, signal) => { seen = signal; return new Promise(() => {}); };
  const started = Date.now();
  await h.manager.refresh();
  assert.ok(Date.now() - started < 2000, "对账必须按 listTimeoutMs 返回，不能等挂起的 listDescendants");
  assert.ok(seen, "listDescendants 应收到 AbortSignal");
  assert.equal(seen.aborted, true, "超时后 signal 已中止");
  const v = h.manager.view("project-owner-1");
  assert.equal(v.status, "unknown");
  assert.equal(v.reason, "list_timeout");
  assert.equal(v.residentCount, null);
  assert.equal(v.executingCount, null);
});

test("W72 原生子代理动作：sendMessage 精确校验项目负责人/target live 后以项目负责人为 sender 调宿主；失败不伪成功", async () => {
  const h = makeHarness({ projectOwners: [{ sessionId: "project-owner-1" }, { sessionId: "project-owner-2" }], campaigns: [{ nodes: [{ sessionId: "managed-1" }] }] });
  h.state.rows.set("project-owner-1", [row("a", "project-owner-1", 1), row("z", "project-owner-1", 1, { activity: "inactive" }), row("managed-1", "project-owner-1", 1)]);
  h.state.rows.set("project-owner-2", [row("b", "project-owner-2", 1)]);
  h.agents.set("a", { id: "a", status: "running" });
  await h.manager.refresh();
  const projectOwnerAgent = h.agents.get("project-owner-1");

  const result = await h.manager.sendMessage({ projectOwnerSessionId: "project-owner-1", targetSessionId: "a", message: "  请汇报当前进度\r\n第二行  " });
  assert.equal(result.ok, true);
  assert.equal(result.accepted, true);
  assert.equal(result.projectOwnerSessionId, "project-owner-1");
  assert.equal(result.targetSessionId, "a");
  assert.equal(result.messageId, "msg-1");
  assert.equal("stopped" in result, false);
  assert.equal(h.state.calls.send.length, 1);
  const sent = h.state.calls.send[0];
  assert.equal(sent.sender, projectOwnerAgent, "sender 必须是项目负责人的精确 live Agent 对象");
  assert.equal(sent.targetId, "a");
  assert.deepEqual(sent.content, [{ type: "text", text: "请汇报当前进度\n第二行" }]);
  assert.ok(sent.options && sent.options.signal, "宿主 sendMessage 需要 AbortSignal");
  assert.equal(h.state.calls.interrupt.length, 0);

  // 不写 campaign/ledger/state：会话树与投影不变。
  assert.equal(h.manager.view("project-owner-1").residentCount, 1);

  const rejects = async (input, status, code, label) => {
    await assert.rejects(() => h.manager.sendMessage(input), (err) => {
      assert.equal(err.status, status, label);
      assert.equal(err.code, code, label);
      return true;
    }, label);
  };
  const before = h.state.calls.send.length;
  await rejects({ projectOwnerSessionId: "project-owner-1", targetSessionId: "a", message: "" }, 400, "invalid_request", "空消息");
  await rejects({ projectOwnerSessionId: "project-owner-1", targetSessionId: "a", message: "   \n\t " }, 400, "invalid_request", "空白消息");
  await rejects({ projectOwnerSessionId: "project-owner-1", targetSessionId: "a", message: 42 }, 400, "invalid_request", "非字符串消息");
  await rejects({ projectOwnerSessionId: "project-owner-1", targetSessionId: "a", message: "a\u0000b" }, 400, "invalid_request", "控制字符");
  await rejects({ projectOwnerSessionId: "project-owner-1", targetSessionId: "a", message: "x".repeat(4001) }, 400, "invalid_request", "超长消息");
  await rejects({ projectOwnerSessionId: "project-owner-3", targetSessionId: "a", message: "hi" }, 409, "native_projectOwner_not_active", "非 active 项目负责人");
  await rejects({ projectOwnerSessionId: "project-owner-1", targetSessionId: "b", message: "hi" }, 409, "native_target_not_live", "另一个项目负责人的 target");
  await rejects({ projectOwnerSessionId: "project-owner-1", targetSessionId: "z", message: "hi" }, 409, "native_target_not_live", "inactive target");
  await rejects({ projectOwnerSessionId: "project-owner-1", targetSessionId: "ghost", message: "hi" }, 409, "native_target_not_live", "不存在 target");
  await rejects({ projectOwnerSessionId: "project-owner-1", targetSessionId: "managed-1", message: "hi" }, 409, "native_target_not_live", "受管节点不走原生动作");
  assert.equal(h.state.calls.send.length, before, "校验失败不触达宿主 sendMessage");

  // 宿主拒绝 → 409 native_send_failed（不伪 accepted）。
  h.state.sendError = new Error("target gone");
  await rejects({ projectOwnerSessionId: "project-owner-1", targetSessionId: "a", message: "hi" }, 409, "native_send_failed", "宿主 sendMessage 失败");
  h.state.sendError = null;

  // target 已不在树内：动作前 force 对账后 409，不调宿主。
  h.state.rows.set("project-owner-1", []);
  await rejects({ projectOwnerSessionId: "project-owner-1", targetSessionId: "a", message: "hi" }, 409, "native_target_not_live", "已结束 target");
  assert.equal(h.state.calls.send.length, before + 1);

  // target agent 不 live（项目负责人仍 live）：拒绝。
  h.state.rows.set("project-owner-1", [row("a", "project-owner-1", 1)]);
  h.agents.delete("a");
  await rejects({ projectOwnerSessionId: "project-owner-1", targetSessionId: "a", message: "hi" }, 409, "native_target_not_live", "target agent 不 live");
  assert.equal(h.state.calls.send.length, before + 1);

  // root 不 live → 投影未知 → 503 native_unavailable，不触达宿主。
  h.agents.set("a", { id: "a", status: "running" });
  h.agents.delete("project-owner-1");
  await rejects({ projectOwnerSessionId: "project-owner-1", targetSessionId: "a", message: "hi" }, 503, "native_unavailable", "项目负责人不 live");
  assert.equal(h.state.calls.send.length, before + 1);

  // 宿主没有 sendMessage 接口 → 503 native_unavailable。
  h.agents.set("project-owner-1", projectOwnerAgent);
  const originalSend = h.subagents.sendMessage;
  delete h.subagents.sendMessage;
  await rejects({ projectOwnerSessionId: "project-owner-1", targetSessionId: "a", message: "hi" }, 503, "native_unavailable", "宿主无接口");
  h.subagents.sendMessage = originalSend;
  assert.equal(h.state.calls.send.length, before + 1);
  assert.equal(h.state.calls.interrupt.length, 0);
});

test("W72 原生子代理动作：interrupt 只传 ancestor+项目负责人 agent，只返回 accepted/dispatched 不伪 stopped、不级联删除", async () => {
  const h = makeHarness();
  h.state.rows.set("project-owner-1", [row("a", "project-owner-1", 1), row("b", "a", 2)]);
  await h.manager.refresh();
  h.agents.set("a", { id: "a", status: "running" });
  h.agents.set("b", { id: "b", status: "running" });
  const projectOwnerAgent = h.agents.get("project-owner-1");

  const result = await h.manager.interrupt({ projectOwnerSessionId: "project-owner-1", targetSessionId: "a" });
  assert.deepEqual(result, { ok: true, requested: true, accepted: true, dispatched: true, projectOwnerSessionId: "project-owner-1", targetSessionId: "a" });
  assert.equal("stopped" in result, false, "火发即返：不伪称已停止");

  // 真实宿主 interrupt 返回 undefined（无结果回执）：只确认调用返回，dispatched 不能伪报 true。
  const originalInterruptImpl = h.subagents.interrupt;
  h.subagents.interrupt = async (...args) => { await originalInterruptImpl(...args); };
  const noResult = await h.manager.interrupt({ projectOwnerSessionId: "project-owner-1", targetSessionId: "a" });
  assert.equal(noResult.requested, true);
  assert.equal(noResult.dispatched, null, "宿主无结果回执时不能声称已派发");
  assert.equal("stopped" in noResult, false);
  h.subagents.interrupt = originalInterruptImpl;
  assert.equal(h.state.calls.interrupt.length, 2, "首次调用 + 验证 undefined 回执的一次");
  const call = h.state.calls.interrupt[0];
  assert.equal(call.target, "a");
  assert.deepEqual(call.options, { kind: "ancestor", agent: projectOwnerAgent });
  assert.equal(call.options.agent, projectOwnerAgent);
  // 宿主收到停止请求不等于已静止：投影仍保留节点，直到真实 end 事件/对账。
  const v = h.manager.view("project-owner-1");
  assert.deepEqual(v.nodes.map((n) => n.id), ["a", "b"]);

  h.state.interruptError = new Error("not ancestor");
  await assert.rejects(() => h.manager.interrupt({ projectOwnerSessionId: "project-owner-1", targetSessionId: "b" }), (err) => err.status === 409 && err.code === "native_interrupt_failed");
  h.state.interruptError = null;

  await assert.rejects(() => h.manager.interrupt({ projectOwnerSessionId: "project-owner-x", targetSessionId: "a" }), (err) => err.status === 409 && err.code === "native_projectOwner_not_active");
  await assert.rejects(() => h.manager.interrupt({ projectOwnerSessionId: "project-owner-1", targetSessionId: "ghost" }), (err) => err.status === 409 && err.code === "native_target_not_live");
  assert.equal(h.state.calls.interrupt.length, 3, "校验失败不触达宿主 interrupt；此前额外验证 undefined 回执的一次在列");

  const originalInterrupt = h.subagents.interrupt;
  delete h.subagents.interrupt;
  await assert.rejects(() => h.manager.interrupt({ projectOwnerSessionId: "project-owner-1", targetSessionId: "a" }), (err) => err.status === 503 && err.code === "native_unavailable");
  h.subagents.interrupt = originalInterrupt;

  // dispose 后不再刷新/不返回旧树。
  const listsBeforeDispose = h.state.calls.list.length;
  h.manager.dispose();
  assert.equal(h.manager.view("project-owner-1").status, "unknown");
  assert.equal(h.manager.view("project-owner-1").residentCount, null);
  await h.manager.refresh();
  assert.equal(h.state.calls.list.length, listsBeforeDispose);
});
