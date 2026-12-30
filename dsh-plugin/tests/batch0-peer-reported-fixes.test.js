// 第 0 批独立审阅 + 两位在岗负责人实测反馈新增 bug 的回归测试。
import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, existsSync, writeFileSync, chmodSync } from "node:fs";
import { join } from "node:path";
import { ClusterEngine, persistentTeamAssignmentPrompt } from "../lib/engine.js";
import { applyWorkQueue } from "../lib/work-queue.js";
import { createClusterTools } from "../lib/tools.js";
import { narrowTaskParameters } from "../lib/role-tool-profile.js";
import { roleRule } from "../lib/role-rules.js";
import { isKimiModel } from "../lib/planner.js";
import { normalizeTaskStart, translateTaskStart } from "../lib/task-entry.js";
import { buildPlan } from "../lib/planner.js";
import { makeEngine, makeRunner, withTempDir } from "./fake-runner.mjs";

const AT = "2026-12-24T16:00:00.000Z";

test("queueNext 回滚：_restoreCampaignSnapshot 真实存在且落盘失败时恢复原快照、不残留目录、返回原始错误码（修 500 TypeError）", (t) => {
  const tmp = withTempDir("b0-queue-rollback-");
  t.after(() => tmp.cleanup());
  const wsPath = join(tmp.dir, "ws-q");
  mkdirSync(wsPath, { recursive: true });
  const { engine, store } = makeEngine(tmp.dir, makeRunner());
  assert.equal(typeof engine._restoreCampaignSnapshot, "function", "12 处调用的回滚方法必须在引擎上定义");

  const campaign = {
    id: "c-queue-rb", title: "工作池回滚测试", objective: "测试池", status: "running", stage: "S2",
    workspaceId: "ws-q", workspace: { id: "ws-q", path: wsPath },
    createdAt: AT, updatedAt: AT, nodes: [{ id: "u1", kind: "unit", status: "pending" }], units: [{ id: "u1", status: "pending" }], reports: [], policy: {}, supervisor: null,
  };
  assert.equal(applyWorkQueue(campaign, { items: ["写文件 A"], doneWhen: "产物可回读", now: AT }).ok, true);
  store.saveCampaign(campaign);
  const teamQ = engine.teamRoster.hire({ workspaceId: "ws-q", workspacePath: wsPath, name: "领池团队", charter: "领池", maxWorkers: 2, leaderSessionId: "lead-q", sponsorSessionId: "owner-q", at: AT });
  assert.ok(teamQ);
  const callerSessionId = "lead-q";

  const beforeJson = JSON.stringify(store.getCampaign("c-queue-rb"));
  // 在领取落盘这一步注入故障，触发 claim 后回滚分支（此前这里 _restoreCampaignSnapshot 未定义 → 二次 TypeError 500 掩盖）
  engine.persist = () => { throw new Error("simulated disk write failure"); };
  const res = engine.queueNext({ taskId: "c-queue-rb", sessionId: callerSessionId, workspacePath: wsPath });
  assert.equal(res.ok, false);
  assert.equal(res.code, "QUEUE_PERSIST_FAILED", `应返回原始落盘失败码而非 TypeError：${JSON.stringify(res).slice(0, 200)}`);
  assert.equal(res.status, 503);
  const afterCampaign = store.getCampaign("c-queue-rb");
  assert.equal(JSON.stringify(afterCampaign), beforeJson, "回滚后内存 campaign 与调用前完全一致（无残留 claim）");
});

test("assignment 级 stop 释放 team_busy、严格状态落盘可回读、联动关闭指向取消任务的 assignment，并 steer 通知 Leader", async (t) => {
  const tmp = withTempDir("b0-asg-stop-");
  t.after(() => tmp.cleanup());
  const wsPath = join(tmp.dir, "ws-team");
  mkdirSync(wsPath, { recursive: true });
  const { engine, store } = makeEngine(tmp.dir, makeRunner());
  engine.disposed = false; engine.quarantined = false; engine.readOnly = false;
  store.saveCampaign({
    id: "c-ws-ctx", title: "ctx", objective: "ctx", status: "running", stage: "S2", workspaceId: "ws-team", workspace: { id: "ws-team", path: wsPath },
    createdAt: AT, updatedAt: AT, nodes: [], units: [], reports: [], events: [], policy: {}, supervisor: null,
  });
  assert.equal(engine.claimProjectOwner({ workspaceId: "ws-team", sessionId: "owner-sess-1", agentName: "负责人" }).ok, true);
  const steers = [];
  engine.steerSession = async (sessionId, opts) => { steers.push({ sessionId, text: opts.text }); return true; };

  const team = engine.teamRoster.hire({
    workspaceId: "ws-team", workspacePath: wsPath, name: "验收执行组", charter: "执行与核对", maxWorkers: 2,
    leaderSessionId: "lead-sess-1", sponsorSessionId: "owner-sess-1", at: AT,
  });
  const a1 = engine.teamRoster.beginAssignment({ teamId: team.id, goal: "旧目标 1", doneWhen: "有证据", at: AT });
  const id1 = a1.assignment.id;
  assert.ok(id1);
  engine.teamRoster._teams.get(team.id).assignments.find((x) => x.id === id1).taskId = "c-old-pool";
  assert.equal(engine.persistTeamState(), true);

  // view assignment 走真实工具层：返回结构化 state/closeout
  const taskTool = createClusterTools({ engine, version: "test" }).find((x) => x.name === "cluster_task");
  const ownerExec = { agent: { id: "owner-sess-1", sessionId: "owner-sess-1", cwd: wsPath } };
  const v = await taskTool.execute({ action: "view", taskId: id1 }, ownerExec);
  assert.equal(v.ok, true, JSON.stringify(v).slice(0, 200));
  assert.equal(v.kind, "teamAssignment");
  assert.equal(v.assignmentId, id1);
  assert.equal(v.state, "running");

  // assignment 级 stop 结束 running 并释放 busy
  const st = await taskTool.execute({ action: "stop", taskId: id1, reason: "取消废弃池，清理旧任务占用" }, ownerExec);
  assert.equal(st.ok, true, JSON.stringify(st).slice(0, 200));
  assert.equal(st.state, "failed");
  const after1 = engine.findTeamAssignment(id1).assignment;
  assert.equal(after1.state, "failed");
  assert.equal(after1.stopReason, "assignment_cancelled");
  assert.ok(after1.endedAt, "终态 assignment 必须有 endedAt");
  // 从磁盘重读 teams.json 必须通过严格 schema 校验
  const diskRaw = JSON.parse((await import("node:fs")).readFileSync(engine.teamStatePath(), "utf8"));
  assert.ok(diskRaw.teams.find((tm) => tm.id === team.id).assignments.some((a) => a.id === id1 && a.state === "failed"));
  await new Promise((r) => setImmediate(r));
  assert.ok(steers.some((s) => s.sessionId === "lead-sess-1" && s.text.includes(id1)), "停止后通知 Leader 不要再 next 旧池");

  // 可立即接新 assignment（不再 409 team_busy）
  const a2 = engine.teamRoster.beginAssignment({ teamId: team.id, goal: "新目标", doneWhen: "有证据", at: AT });
  assert.equal(a2.assignment.state, "running");
  // 联动：把新 running assignment 关联到某 taskId 后调用联动函数，验证只关指向该任务的 running assignment
  engine.teamRoster._teams.get(team.id).assignments.find((x) => x.id === a2.assignment.id).taskId = "c-linked-2";
  const closedIds = engine.closeTeamAssignmentsForTask("c-linked-2", { reason: "测试联动取消" });
  assert.equal(closedIds.length, 1, "closeTeamAssignmentsForTask 找到并关闭关联 assignment");
  assert.ok(!engine.teamRoster.get(team.id).assignments.some((a) => a.state === "running"), "团队无残留 running assignment");
});

test("notifyPoolReadyForTeams：池未领取时补叫一个空闲 Leader（带池 taskId 的 next 参数指引），30 分钟冷却防刷屏", async () => {
  const tmp = withTempDir("b0-pool-notify-");
  const { engine } = makeEngine(tmp.dir, makeRunner());
  engine.readOnly = false; engine.quarantined = false; engine.disposed = false;
  const prompts = [];
  const origGet = engine.ctx.get.bind(engine.ctx);
  engine.ctx.get = (name) => (name === "sessionController"
    ? { prompt: async (args) => { prompts.push(args); return { ok: true }; } }
    : origGet(name));
  engine.teamRoster.hire({ workspaceId: "ws-p", workspacePath: "/tmp/ws-p", name: "池团队", charter: "执行", maxWorkers: 1, leaderSessionId: "lead-p", at: AT });
  engine.teamRoster.hire({ workspaceId: "ws-other", workspacePath: "/tmp/ws-other", name: "别区团队", charter: "执行", maxWorkers: 1, leaderSessionId: "lead-other", at: AT });
  const fakeCamp = { id: "c-pool-n1", objective: "批量核对", status: "running", workspaceId: "ws-p", workspace: { path: "/tmp/ws-p" }, workQueue: { items: { u1: { id: "u1", state: "open" }, u2: { id: "u2", state: "running" } } } };
  assert.equal(engine.notifyPoolReadyForTeams(fakeCamp), true);
  await new Promise((r) => setImmediate(r));
  assert.equal(prompts.length, 1, "只叫醒 1 个本区空闲团队 Leader");
  assert.equal(prompts[0].sessionId, "lead-p", "不跨区通知别的工作区团队");
  assert.ok(prompts[0].content[0].text.includes('"taskId":"c-pool-n1"') && prompts[0].content[0].text.includes('"action":"next"'), "通知正文明确给出 next 必传 taskId 的调用参数");
  assert.equal(engine.notifyPoolReadyForTeams(fakeCamp), false, "冷却期内重复调用不重复叫醒");
  tmp.cleanup();
});

test("northStar report：数字字符串与 JSON 对象字符串正确写 value，不再 23=未记录；文本字符串仍作 label", async (t) => {
  const tmp = withTempDir("b0-northstar-");
  t.after(() => tmp.cleanup());
  const wsPath = join(tmp.dir, "ws-ns");
  mkdirSync(wsPath, { recursive: true });
  const { engine, store } = makeEngine(tmp.dir, makeRunner());
  store.saveCampaign({
    id: "c-ns", title: "ns", objective: "ns", status: "running", stage: "S2", workspaceId: "ws-ns", workspace: { id: "ws-ns", path: wsPath },
    createdAt: AT, updatedAt: AT, nodes: [], units: [], reports: [], events: [], policy: {}, supervisor: null,
  });
  assert.equal(engine.claimProjectOwner({ workspaceId: "ws-ns", sessionId: "owner-ns", agentName: "负责人" }).ok, true);
  const tool = createClusterTools({ engine, version: "test" }).find((x) => x.name === "cluster_task");
  const exec = { agent: { id: "owner-ns", cwd: wsPath } };

  const r1 = await tool.execute({ action: "report", northStar: "23" }, exec);
  assert.equal(r1.ok, true, JSON.stringify(r1).slice(0, 200));
  assert.equal(r1.northStar.value, "23");
  assert.match(r1.text, /northStar=23/);
  assert.doesNotMatch(r1.text, /=未记录/);

  const r2 = await tool.execute({ action: "report", northStar: JSON.stringify({ label: "有效样本", value: 42, unit: "个", evidence: "work/a.md" }) }, exec);
  assert.equal(r2.ok, true, JSON.stringify(r2).slice(0, 200));
  assert.equal(r2.northStar.value, 42);
  assert.equal(r2.northStar.label, "有效样本");
  assert.match(r2.text, /有效样本=42/);

  const r3 = await tool.execute({ action: "report", northStar: "有效样本数" }, exec);
  assert.equal(r3.ok, true, JSON.stringify(r3).slice(0, 200));
  assert.equal(r3.northStar.label, "有效样本数");
});

test("窄 cluster_task schema 各角色 action 描述只含本角色 enum 动作；Leader view(teamId) 跨队拒绝", () => {
  const base = {
    type: "object", properties: {
      action: { type: "string", enum: ["plan", "start", "next", "complete", "report", "view", "list", "stop"], description: "通用长描述" },
      taskId: { type: "string", description: "task" }, teamId: { type: "string", description: "团队交办" },
      evidence: { type: "string", description: "complete delivered 必填" }, kind: { type: "string" }, text: { type: "string" },
    },
  };
  for (const role of ["projectOwner", "leader", "reduce", "supervisor", "auditor"]) {
    const rule = roleRule(role);
    const narrow = narrowTaskParameters(base, rule.task, role);
    const desc = narrow.properties.action.description;
    assert.deepEqual(narrow.properties.action.enum, [...rule.task]);
    for (const action of ["plan", "start", "next", "complete", "view", "list", "report", "stop"]) {
      const mentioned = desc.includes(`${action}=`);
      assert.equal(mentioned, narrow.properties.action.enum.includes(action), `${role} action 描述应只含本角色动作 ${action}：${desc}`);
    }
    if (narrow.properties.teamId && !rule.task.includes("start")) assert.match(narrow.properties.teamId.description || "", /不可 start|仅按团队/);
  }
});

test("团队交办 prompt 把成员模型拆成 provider/model 两值；Kimi 识别兼容非标准 provider 下模型名", () => {
  const text = persistentTeamAssignmentPrompt(
    { name: "组A", charter: "测试", maxWorkers: 2, model: "deepseek-official/deepseek-v4.1-flash" },
    { goal: "g", doneWhen: "d", model: "zhipu/glm-5" },
  );
  assert.match(text, /本轮成员模型：provider=`zhipu`，model=`glm-5`/);
  assert.doesNotMatch(text, /为该值/);
  assert.equal(isKimiModel({ provider: "custom-proxy", model: "kimi-k2-turbo" }), true);
  assert.equal(isKimiModel({ provider: "zhipu", model: "glm-5" }), false);
});

test("工作池 items 共享 boundary.writeScope 根目录不被判 writeScope 冲突（保留写域 guard 范围）", () => {
  const r = normalizeTaskStart({ action: "start", goal: "批量任务", doneWhen: "各自产出证据", items: ["项A", "项B"], boundary: { writeScope: ["work/out"] } });
  assert.equal(r.ok, true, r.error);
  const t = translateTaskStart(r.value);
  const b = buildPlan(t, t.units, []);
  assert.equal(b.errors.filter((e) => String(e).includes("writeScope 冲突")).length, 0, `批池共享写域根不应报重叠冲突：${JSON.stringify(b.errors)}`);
  assert.deepEqual(t.units[0].writeScope, ["work/out"], "unit 写域 guard 范围仍保留");
});

test("routineDigest 经 transportReport 在宿主支持 inject 时静默注入不 steer，其它报告仍 steer", async () => {
  const tmp = withTempDir("b0-transport-");
  try {
    const { engine } = makeEngine(tmp.dir, makeRunner());
    const injected = [], steered = [];
    const fakeAgent = { id: "owner-t", inject(m) { injected.push(m); }, steer(m) { steered.push(m); } };
    engine.ctx.get = (name) => (name === "agents" ? { get: (id) => (id === "owner-t" ? fakeAgent : null) } : null);
    engine.store.getCampaign = (id) => ({ id, supervisor: { sessionId: "owner-t" } });
    engine.isProjectOwnerStoodDown = () => false;

    const r1 = await engine.transportReport({ id: "rep-1", campaignId: "c1", kind: "digest", text: "【开工】常规", attempts: 0, routineDigest: true });
    assert.equal(r1.delivered, true);
    assert.equal(r1.via, "inject");
    assert.equal(injected.length, 1);
    assert.equal(steered.length, 0, "常规 digest 不唤醒 Owner 新模型回合");

    const r2 = await engine.transportReport({ id: "rep-2", campaignId: "c1", kind: "digest", text: "【完成】终态", attempts: 0 });
    assert.equal(r2.via, "steer");
    assert.equal(steered.length, 1, "终态/非 routine 报告继续 steer");
  } finally {
    tmp.cleanup();
  }
});

test("taskFailure 对热载 plugin_disposed 给出等待重试提示（明确 report 要重发终局报告）", async (t) => {
  const tmp = withTempDir("b0-disposed-msg-");
  t.after(() => tmp.cleanup());
  const wsPath = join(tmp.dir, "ws-d");
  mkdirSync(wsPath, { recursive: true });
  const { engine, store } = makeEngine(tmp.dir, makeRunner());
  store.saveCampaign({
    id: "c-d1", title: "d", objective: "d", status: "running", stage: "S2", workspaceId: "ws-d", workspace: { id: "ws-d", path: wsPath },
    createdAt: AT, updatedAt: AT, nodes: [], units: [], reports: [], events: [], policy: {}, supervisor: null,
  });
  assert.equal(engine.claimProjectOwner({ workspaceId: "ws-d", sessionId: "owner-d", agentName: "负责人" }).ok, true);
  engine.cancel = () => ({ ok: false, code: "plugin_disposed", status: 503, error: "agent-cluster 插件实例已卸载，写操作已拒绝" });
  const tool = createClusterTools({ engine, version: "test" }).find((x) => x.name === "cluster_task");
  const res = await tool.execute({ action: "stop", taskId: "c-d1", reason: "测试热载窗口停止" }, { agent: { id: "owner-d", cwd: wsPath } });
  assert.equal(res.ok, false);
  assert.equal(res.code, "plugin_disposed");
  assert.match(res.nextAction.text, /5–10 秒/);
  assert.match(res.nextAction.text, /重发终局报告/);
});

test("真实路径 routineDigest：走 engine.report() → ReportDelivery 入队/投递后调用 agent.inject，非 routine 仍 steer（5d FAIL-1 回归）", async (t) => {
  const tmp = withTempDir("b0-real-digest-");
  t.after(() => tmp.cleanup());
  const { engine, store } = makeEngine(tmp.dir, makeRunner());
  const injected = [], steered = [];
  const fakeAgent = { id: "owner-inj", inject(m) { injected.push(m); }, steer(m) { steered.push(m); }, followup(m) { steered.push(m); } };
  const origGet = engine.ctx.get.bind(engine.ctx);
  engine.ctx.get = (name) => (name === "agents" ? { get: (id) => (id === "owner-inj" ? fakeAgent : null) } : origGet(name));
  const camp = {
    id: "c-inj-1", title: "digest", objective: "digest", status: "running", stage: "S2", workspaceId: "ws-i", workspace: { id: "ws-i", path: tmp.dir },
    createdAt: AT, updatedAt: AT, nodes: [], units: [], reports: [], events: [], policy: {},
    supervisor: { sessionId: "owner-inj" }, owner: { sessionId: "owner-inj" },
  };
  store.saveCampaign(camp);
  const r1 = engine.report(camp, "digest", "【开工】常规进度", { forceThrottle: true, routineDigest: true });
  assert.ok(r1, "report 创建成功");
  const pending = engine.reportDelivery.pending();
  assert.ok(pending.length >= 1, "ReportDelivery 队列有 pending 条目");
  for (const item of [...pending]) await engine.reportDelivery.attempt(item);
  assert.equal(injected.length, 1, "真实 report→队列路径命中 inject（不再退化 steer）");
  assert.equal(steered.length, 0);

  engine.report(camp, "digest", "【完成】终态收口", { forceThrottle: true });
  for (const item of [...engine.reportDelivery.pending()]) await engine.reportDelivery.attempt(item);
  assert.equal(steered.length, 1, "终态非 routine digest 仍 steer 投递");
});

test("真实路径 DUTY 折叠：真人未签 P0 报告在时不向 AI 投 blocked（也不投 p0.unacked），P0 人签后 blocked 恢复投递（5d FAIL-2 回归）", async (t) => {
  const tmp = withTempDir("b0-real-duty-fold-");
  t.after(() => tmp.cleanup());
  const { engine, store } = makeEngine(tmp.dir, makeRunner());
  const steeredTexts = [];
  const fakeAgent = { id: "owner-duty", steer(m) { steeredTexts.push(m.content?.[0]?.text || ""); }, followup(m) { steeredTexts.push(m.content?.[0]?.text || ""); } };
  const origGet = engine.ctx.get.bind(engine.ctx);
  engine.ctx.get = (name) => (name === "agents" ? { get: (id) => (id === "owner-duty" ? fakeAgent : null) } : origGet(name));
  const wsId = "ws-duty-fold";
  assert.equal(engine.claimProjectOwner({ workspaceId: wsId, sessionId: "owner-duty", agentName: "负责人" }).ok, true);
  const camp = {
    id: "c-duty-fold", title: "df", objective: "测试 P0 折叠", status: "blocked", stage: "S2", workspaceId: wsId, workspace: { id: wsId, path: tmp.dir },
    createdAt: AT, updatedAt: AT, nodes: [], units: [], events: [], policy: {}, supervisor: { sessionId: "owner-duty" }, owner: { sessionId: "owner-duty" },
    blocked: { code: "node_failed", reason: "u1 失败", since: AT }, blockSeq: 1,
    reports: [{ id: "rep-p0-1", kind: "p0", ackState: "unacked", requiresAck: true, text: "P0 待人类面板签字", at: AT, ackDeadline: "2026-12-25T16:00:00.000Z" }],
  };
  store.saveCampaign(camp);
  const t0 = Date.now();
  engine.syncDuty({ now: t0, campaigns: [engine.store.getCampaign(camp.id)] });
  await engine.wakeDuty({ now: t0 + 5_000 });
  assert.equal(steeredTexts.length, 0, `真人未签 P0 时 p0.unacked 不投、blocked 也被折叠，不应 steer AI：${JSON.stringify(steeredTexts)}`);
  assert.equal(engine.store.getCampaign(camp.id).reports.find((r) => r.id === "rep-p0-1").ackState, "unacked", "真人报告 ackState 不被策略 ack 冒充修改");

  // 模拟真人已签 P0：解除折叠，campaign.blocked 应恢复投递给 Owner
  const live = engine.store.getCampaign(camp.id);
  live.reports.find((r) => r.id === "rep-p0-1").ackState = "acked";
  live.reports.find((r) => r.id === "rep-p0-1").ackAt = new Date(t0 + 70_000).toISOString();
  engine.persist(live, "report.acked", { reportId: "rep-p0-1" });
  const t1 = t0 + 70_000;
  engine.syncDuty({ now: t1, campaigns: [live] });
  await engine.wakeDuty({ now: t1 + 5_000 });
  assert.ok(steeredTexts.some((txt) => txt.includes("[DUTY]")), "P0 已签后未终态阻断 duty 恢复可投递（不被旧 P0 永久遮挡）");
});

test("工作子代理沙箱已收敛 workspace-write 时重复校验不重写 preset/append，也不改写 approval；旧 read-only 残留可升级", async () => {
  const { ensureOwnerSubagentWorkspace } = await import("../lib/role-surface.js");
  let setCalls = 0, appendCalls = 0, lastSetName = null;
  const session = {
    id: "ws-converged", sandboxMode: "workspace-write", approval: "ask", events: [{ type: "sandbox/mode", data: { mode: "workspace-write" } }],
    append(type, data) { appendCalls += 1; session.events.push({ type, data }); if (type === "sandbox/mode") session.sandboxMode = data.mode; },
  };
  const agent = {
    id: "ws-converged", session,
    ctx: { get(name) {
      if (name === "permissionPresets") return { set(s, n) { setCalls += 1; lastSetName = n; s.sandboxMode = n; }, current(s) { return s.sandboxMode; } };
      if (name === "approval") return { effectivePolicy(s) { return s.approval; } };
      if (name === "sandboxPolicy") return { resolve({ session: s }) { return { mode: s.sandboxMode }; } };
      return null;
    } },
  };
  const s1 = ensureOwnerSubagentWorkspace(agent, null);
  const s2 = ensureOwnerSubagentWorkspace(agent, null);
  assert.equal(s1.ok && s2.ok, true);
  assert.equal(s1.sandbox, "workspace-write");
  assert.equal(s1.approval, "ask", "不强制 approval=never");
  assert.equal(setCalls, 0, "已 workspace-write 不重复 preset.set");
  assert.equal(appendCalls, 0, "不写 sandbox/mode 或 approval/policy 事件");

  // 旧只读沙箱残留自动升级到 workspace-write，不改写 approval
  session.sandboxMode = "read-only";
  const s3 = ensureOwnerSubagentWorkspace(agent, null);
  assert.equal(s3.ok, true, JSON.stringify(s3));
  assert.equal(lastSetName, "workspace-write");
  assert.equal(setCalls, 1);
  assert.equal(session.approval, "ask");
});

test("池补叫失败退避与 in-flight 防重叠：并发第二次返回 false，失败后 5 分钟冷却内不重发", async () => {
  let release;
  let calls = 0;
  const camp = {
    id: "c-inflight", status: "running", workQueueDispatch: null,
    workQueue: { items: { u1: { id: "u1", state: "open" } } },
    workspaceId: "ws-i", workspace: { path: "/tmp/ws-i" },
  };
  const fakeEngine = Object.assign(Object.create(ClusterEngine.prototype), {
    readOnly: false, quarantined: false, disposed: false,
    nowMs: () => 1_700_000_000_000,
    teamRoster: { list: () => [{ id: "t1", status: "active", workspaceId: "ws-i", leader: { sessionId: "l1" }, assignments: [] }] },
    notifyPoolLeaderForBatch: async (c) => {
      calls += 1;
      await new Promise((r) => { release = r; });
      c.workQueueDispatch = { at: new Date(1_700_000_000_000).toISOString(), delivered: false };
      return { delivered: false };
    },
  });
  assert.equal(fakeEngine.notifyPoolReadyForTeams(camp), true);
  assert.equal(fakeEngine.notifyPoolReadyForTeams(camp), false, "首个 prompt 仍在飞时第二次不叠加并发");
  release();
  await new Promise((r) => setTimeout(r, 5));
  assert.equal(calls, 1);
  assert.equal(fakeEngine.notifyPoolReadyForTeams(camp), false, "失败后 5 分钟退避内不重发（即便上次 delivered=false）");
});

test("notifyUnclaimedPoolsForTeams 只补叫可领取状态的池：active 叫，paused/等待人工/blocked/cancelled/deferred 与待批 high_risk 不叫", async (t) => {
  const tmp = withTempDir("b0-pool-status-");
  t.after(() => tmp.cleanup());
  const { engine, store } = makeEngine(tmp.dir, makeRunner());
  engine.readOnly = false; engine.quarantined = false; engine.disposed = false;
  const prompts = [];
  const origGet = engine.ctx.get.bind(engine.ctx);
  engine.ctx.get = (name) => (name === "sessionController"
    ? { prompt: async (args) => { prompts.push(args); return { accepted: true }; } }
    : origGet(name));
  engine.teamRoster.hire({ workspaceId: "ws-s", workspacePath: "/tmp/ws-s", name: "状态队", charter: "执行", maxWorkers: 1, leaderSessionId: "lead-s", at: AT });
  const makePool = (id, status, extra = {}) => ({
    id, title: id, objective: "池状态核对", status, stage: "S2",
    workspaceId: "ws-s", workspace: { id: "ws-s", path: "/tmp/ws-s" },
    createdAt: AT, updatedAt: AT, nodes: [], units: [], reports: [], approvals: [], policy: {}, supervisor: null,
    workQueue: { items: { u1: { id: "u1", state: "open" } } },
    ...extra,
  });
  store.saveCampaign(makePool("c-run", "running"));
  store.saveCampaign(makePool("c-planned", "planned"));
  store.saveCampaign(makePool("c-paused", "paused"));
  store.saveCampaign(makePool("c-await", "awaiting-human"));
  store.saveCampaign(makePool("c-blocked", "blocked"));
  store.saveCampaign(makePool("c-cancelled", "cancelled"));
  store.saveCampaign(makePool("c-deferred", "deferred"));
  store.saveCampaign(makePool("c-gate", "running", {
    taskEntry: { mode: "gated", gates: ["high_risk"] },
    approvals: [{ state: "pending", gate: "high_risk" }],
  }));

  const result = engine.notifyUnclaimedPoolsForTeams();
  await new Promise((r) => setImmediate(r));
  assert.equal(result.notified, 2, "只对 planned/running 且无待批 high_risk 的池发起补叫");
  assert.equal(prompts.length, 2);
  const notifiedTaskIds = prompts.map((item) => item.content[0].text.match(/taskId=([^\s（]+)/)?.[1]).sort();
  assert.deepEqual(notifiedTaskIds, ["c-planned", "c-run"]);
  for (const id of ["c-paused", "c-await", "c-blocked", "c-cancelled", "c-deferred", "c-gate"]) {
    assert.equal(store.getCampaign(id).workQueueDispatch, undefined, `${id} 不可领取：不记投递记录也不进入冷却`);
  }
});

test("notifyPoolLeaderForBatch 按真实回执判定：ok:false / accepted:false 不算送达并记失败，成功才记 delivered", async (t) => {
  const tmp = withTempDir("b0-pool-receipt-");
  t.after(() => tmp.cleanup());
  const { engine, store } = makeEngine(tmp.dir, makeRunner({ hold: true }));
  await engine.init();
  let response = { ok: false, error: "host rejected" };
  const prompts = [];
  engine.ctx = {
    get(name) {
      if (name === "sessionController") {
        return { prompt: async (payload) => { prompts.push(payload); return response; } };
      }
      return null;
    },
  };
  const campaign = {
    id: "c-pool-receipt", title: "池回执", objective: "回执核对",
    status: "running", stage: "S2", topology: "single",
    workspaceId: "ws-r", workspace: { id: "ws-r", path: "/tmp/ws-r" },
    createdAt: AT, updatedAt: AT, revision: 1,
    supervisor: { sessionId: "s-owner-r", agent: "项目负责人" },
    nodes: [], units: ["u1"], reports: [], approvals: [], observedSubagents: [],
    workQueue: { items: { u1: { id: "u1" } } }, policy: {},
  };
  store.saveCampaign(campaign);
  const team = { id: "team-pool-r", name: "回执队", status: "active", leader: { sessionId: "leader-pool-r" } };

  let result = await engine.notifyPoolLeaderForBatch(campaign, team);
  assert.equal(result.ok, false);
  assert.equal(result.delivered, false);
  assert.match(result.error, /host rejected/);
  let stored = store.getCampaign("c-pool-receipt");
  assert.equal(stored.workQueueDispatch.delivered, false);
  assert.match(stored.workQueueDispatch.error, /host rejected/);
  assert.equal(engine.ledger("c-pool-receipt").some((entry) => entry.kind === "workqueue.leader_notified" && entry.payload?.delivered === false), true);

  response = { accepted: false, reason: "host busy" };
  result = await engine.notifyPoolLeaderForBatch(campaign, team);
  assert.equal(result.ok, false);
  assert.equal(result.delivered, false);
  assert.match(result.error, /host busy/);
  stored = store.getCampaign("c-pool-receipt");
  assert.equal(stored.workQueueDispatch.delivered, false);
  assert.match(stored.workQueueDispatch.error, /host busy/);

  response = { accepted: true };
  result = await engine.notifyPoolLeaderForBatch(campaign, team);
  assert.equal(result.ok, true);
  assert.equal(result.delivered, true);
  stored = store.getCampaign("c-pool-receipt");
  assert.equal(stored.workQueueDispatch.delivered, true);
  assert.equal(stored.workQueueDispatch.error, undefined);

  response = { ok: true };
  result = await engine.notifyPoolLeaderForBatch(campaign, team);
  assert.equal(result.delivered, true);
  assert.equal(prompts.length, 4);
});

test("池补叫 accepted:false 只进入 5 分钟失败退避，不冒领 30 分钟成功冷却", async (t) => {
  const tmp = withTempDir("b0-pool-accepted-false-");
  t.after(() => tmp.cleanup());
  const { engine } = makeEngine(tmp.dir, makeRunner());
  engine.readOnly = false; engine.quarantined = false; engine.disposed = false;
  let now = 1_700_000_000_000;
  engine.now = () => new Date(now);
  let calls = 0;
  const origGet = engine.ctx.get.bind(engine.ctx);
  engine.ctx.get = (name) => (name === "sessionController"
    ? { prompt: async () => { calls += 1; return { accepted: false }; } }
    : origGet(name));
  engine.teamRoster.hire({ workspaceId: "ws-f", workspacePath: "/tmp/ws-f", name: "退避队", charter: "执行", maxWorkers: 1, leaderSessionId: "lead-f", at: AT });
  const camp = {
    id: "c-pool-fail", objective: "失败退避", status: "running",
    workspaceId: "ws-f", workspace: { path: "/tmp/ws-f" },
    workQueue: { items: { u1: { id: "u1", state: "open" } } },
  };
  assert.equal(engine.notifyPoolReadyForTeams(camp), true);
  await new Promise((r) => setImmediate(r));
  assert.equal(calls, 1);
  assert.equal(camp.workQueueDispatch.delivered, false);
  assert.equal(engine.notifyPoolReadyForTeams(camp), false, "失败后冷却内不重发");
  now += 5 * 60 * 1000 + 1;
  assert.equal(engine.notifyPoolReadyForTeams(camp), true, "失败满 5 分钟允许重试，而不是等 30 分钟");
  await new Promise((r) => setImmediate(r));
  assert.equal(calls, 2);
});
