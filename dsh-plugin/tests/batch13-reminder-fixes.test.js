// 用户拍板的提醒与复习三项（含压缩后复习）修正回归：schedule 截断提示、completed watch stop、running 断档叫起、DUTY 带原因、compaction/end 静默复习。
import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { homedir } from "node:os";
import { createClusterTools } from "../lib/tools.js";
import { maybeInjectSkillReviewOnCompaction } from "../lib/index.js";
import { ProjectOwnerRegistry } from "../lib/project-owner-registry.js";
import { createOccupancyTracker } from "../lib/occupancy.js";
import { makeEngine, makeRunner, waitFor, withTempDir } from "./fake-runner.mjs";

const AT = "2026-12-25T10:20:00.000Z";

async function officialValidator() {
  try {
    const p = join(homedir(), ".dsh/runtime/node_modules/@deepseek-ai/dsh-tools/lib/types/json-schema.js");
    return (await import(pathToFileURL(p).href)).validateJsonSchemaValue;
  } catch { return null; }
}

test("schedule reminder_prompt：goal/doneWhen ≤2000/1200 字全量传入，超限时带显式截断警告与 taskId view 指引", async (t) => {
  const tmp = withTempDir("b13-sched-");
  t.after(() => tmp.cleanup());
  const { engine, store } = makeEngine(tmp.dir, makeRunner());
  engine.disposed = false; engine.quarantined = false; engine.readOnly = false;
  const cid = "c-sched-long";
  const longGoal = "开头执行规则：每 2 小时检查差异。" + "细".repeat(2300) + "结尾不可丢的关键规则：LAST-SENT 间隔门与脱敏门。";
  store.saveCampaign({
    id: cid, title: "长值守", objective: longGoal, status: "running", stage: "S2", workspaceId: "ws-s", workspace: { id: "ws-s", path: tmp.dir },
    createdAt: AT, updatedAt: AT, nodes: [], units: [], reports: [], events: [], policy: {}, supervisor: { sessionId: "owner-s" },
    taskEntry: { config: "watch", doneWhen: "标准".repeat(800), schedule: { timing: { kind: "every", every_seconds: 7200 } } },
  });
  let createdPrompt = null;
  const origGet = engine.ctx.get.bind(engine.ctx);
  engine.ctx.get = (name) => (name === "schedule"
    ? { create: async (opts) => { createdPrompt = opts.prompt; return { id: "sch_long_1", status: "active", createdAt: new Date().toISOString() }; } }
    : origGet(name));

  const res = await engine.attachWatchSchedule(cid, { timing: { kind: "every", every_seconds: 7200 } });
  assert.equal(res.ok, true, JSON.stringify(res).slice(0, 200));
  assert.ok(createdPrompt, "宿主 schedule.create 被调用");
  assert.match(createdPrompt, new RegExp(`action=view 传 taskId="${cid}"`));
  assert.match(createdPrompt, /截断警告：上方目标文本较长已截断，不是完整指令/);
  assert.match(createdPrompt, /截断警告：完成标准已截断/);
  assert.ok(createdPrompt.length > 2000, `长目标大部分内容保留而非 600 字截断（实际 ${createdPrompt.length} 字）`);

  // 短目标不触发截断警告且全文原样保留
  const shortGoal = "每 3 小时检查一次差异并记录结果。";
  store.saveCampaign({
    id: "c-sched-short", title: "短值守", objective: shortGoal, status: "running", stage: "S2", workspaceId: "ws-s", workspace: { id: "ws-s", path: tmp.dir },
    createdAt: AT, updatedAt: AT, nodes: [], units: [], reports: [], events: [], policy: {}, supervisor: { sessionId: "owner-s" },
    taskEntry: { config: "watch", doneWhen: "有差异才报告", schedule: { timing: { kind: "every", every_seconds: 3600 } } },
  });
  const res2 = await engine.attachWatchSchedule("c-sched-short", { timing: { kind: "every", every_seconds: 3600 } });
  assert.equal(res2.ok, true);
  assert.match(createdPrompt, new RegExp(shortGoal));
  assert.doesNotMatch(createdPrompt, /截断警告/);
});

test("已 completed 的 watch 调 stop：只删宿主定时器并返回 ok:true 清晰回执，不调 cancel、不报 409（官方 schema 通过）", async (t) => {
  const validate = await officialValidator();
  const tmp = withTempDir("b13-watch-stop-");
  t.after(() => tmp.cleanup());
  const wsPath = join(tmp.dir, "ws"); mkdirSync(wsPath, { recursive: true });
  const { engine, store } = makeEngine(tmp.dir, makeRunner());
  engine.disposed = false; engine.quarantined = false; engine.readOnly = false;
  const cid = "c-watch-completed";
  store.saveCampaign({
    id: cid, title: "已完成值守", objective: "o", status: "completed", stage: "S2", workspaceId: "ws-w", workspace: { id: "ws-w", path: wsPath },
    createdAt: AT, updatedAt: AT, nodes: [], units: [], reports: [], events: [], policy: {}, supervisor: { sessionId: "owner-w" },
    completedAt: AT,
    taskEntry: { config: "watch", doneWhen: "d", schedule: { timing: { kind: "every", every_seconds: 7200 } }, watch: { hostScheduleId: "sch_done_1", status: "active", ownerSessionId: "owner-w" } },
  });
  assert.equal(engine.claimProjectOwner({ workspaceId: "ws-w", sessionId: "owner-w", agentName: "负责人" }).ok, true);
  const detached = [];
  engine.detachWatchSchedule = async (taskId, opts) => {
    detached.push({ taskId, reason: opts.reason });
    return { ok: true, scheduleId: "sch_done_1", status: "removed", alreadyRemoved: false };
  };
  let cancelCalls = 0;
  const origCancel = engine.cancel.bind(engine);
  engine.cancel = (...a) => { cancelCalls += 1; return origCancel(...a); };

  const taskTool = createClusterTools({ engine, version: "test" }).find((x) => x.name === "cluster_task");
  const exec = { agent: { id: "owner-w", cwd: wsPath } };
  const res = await taskTool.execute({ action: "stop", taskId: cid, reason: "已完成值守清理定时器" }, exec);
  assert.equal(res.ok, true, JSON.stringify(res).slice(0, 300));
  assert.equal(res.watchStopped, true);
  assert.equal(res.state, "completed");
  assert.match(res.text, /已处于 completed 终态无需再次取消/);
  assert.match(res.text, /已删除，不会再周期唤醒/);
  assert.doesNotMatch(res.text, /停止任务失败|可重试 stop/);
  assert.equal(detached.length, 1);
  assert.equal(cancelCalls, 0, "终态任务不再调用 cancel");
  if (validate) assert.deepEqual(validate(taskTool.output.schema, res), [], "返回通过官方 output.schema");

  // 第二次重复 stop（alreadyRemoved 幂等）仍返回 ok:true 不报错
  engine.detachWatchSchedule = async () => ({ ok: true, scheduleId: "sch_done_1", status: "removed", alreadyRemoved: true });
  const res2 = await taskTool.execute({ action: "stop", taskId: cid, reason: "重复确认清理定时器" }, exec);
  assert.equal(res2.ok, true);
  if (validate) assert.deepEqual(validate(taskTool.output.schema, res2), []);
});

test("running 断档叫起：无活动节点状态持续 12 分钟才提醒，最多 2 次、间隔 30 分钟；Owner running 跳过、有在跑节点不触发", async (t) => {
  const tmp = withTempDir("b13-stall-nudge-");
  t.after(() => tmp.cleanup());
  const wsPath = join(tmp.dir, "ws"); mkdirSync(wsPath, { recursive: true });
  const { engine, store } = makeEngine(tmp.dir, makeRunner());
  engine.disposed = false; engine.quarantined = false; engine.readOnly = false;
  const logs = [];
  engine.logger = (m) => logs.push(String(m));
  assert.equal(engine.claimProjectOwner({ workspaceId: "ws-st", sessionId: "owner-st", agentName: "负责人" }).ok, true);
  const steered = [];
  const idleAgent = { id: "owner-st", status: "idle", steer(m) { steered.push(m); } };
  const origCtxGet = engine.ctx.get.bind(engine.ctx);
  engine.ctx.get = (name) => (name === "agents" ? { get: (id) => (id === "owner-st" ? idleAgent : null) } : origCtxGet(name));
  engine.steerSession = async (sid, opts) => {
    steered.push({ sid, text: opts.text, source: opts.source, wakeIfInactive: opts.wakeIfInactive });
    return { delivered: true };
  };
  const makeCamp = (id, nodeStatus) => {
    const c = {
      id, title: id, objective: "测试断档", status: "running", stage: "S2", workspaceId: "ws-st", workspace: { id: "ws-st", path: wsPath },
      createdAt: AT, updatedAt: AT,
      nodes: [{ id: "u1", kind: "unit", status: nodeStatus }], units: [], reports: [], events: [], policy: {},
      supervisor: { sessionId: "owner-st" }, owner: { sessionId: "owner-st" },
    };
    store.saveCampaign(c);
    return store.getCampaign(id);
  };
  const t0 = Date.parse(AT);
  const idleCamp = makeCamp("c-stall-1", "pending");

  assert.equal(engine.notifyIdleUnfinishedOwners({ now: t0, campaigns: [idleCamp] }), 0, "首次观测到无活动节点状态不立即发");
  assert.equal(engine.notifyIdleUnfinishedOwners({ now: t0 + 5 * 60000, campaigns: [idleCamp] }), 0, "5 分钟未到 12 分钟阈值不发");
  const n1 = engine.notifyIdleUnfinishedOwners({ now: t0 + 13 * 60000, campaigns: [idleCamp] });
  assert.equal(n1, 1, "13 分钟无活动节点且 Owner 非 running：发起第 1 次投递尝试");
  await new Promise((r) => setImmediate(r));
  assert.equal(steered.length, 1);
  assert.equal(logs.filter((line) => line.includes("owner stall nudge not delivered")).length, 0, "成功投递无失败日志");
  assert.match(steered[0].text, /^【进度提醒】/);
  assert.match(steered[0].text, /action=view 传 taskId="c-stall-1"/);
  assert.doesNotMatch(steered[0].text, /只提醒不拦截|确定性提醒|无进度守卫仍可能停批|集群治理进度提醒/);
  assert.equal(steered[0].sid, "owner-st");
  assert.equal(steered[0].source?.kind, "plugin-owner-stall-nudge");
  assert.equal(steered[0].wakeIfInactive, true, "空闲负责人提醒交给 steerSession 时必须带 wakeIfInactive");

  // 冷却 30 分钟内不重发
  assert.equal(engine.notifyIdleUnfinishedOwners({ now: t0 + 25 * 60000, campaigns: [idleCamp] }), 0, "30 分钟冷却内不重发");
  // 第 2 次提醒（间隔 >30 分钟）
  assert.equal(engine.notifyIdleUnfinishedOwners({ now: t0 + 50 * 60000, campaigns: [idleCamp] }), 1);
  await new Promise((r) => setImmediate(r));
  assert.equal(steered.length, 2);
  // 第 3 次上限拦截（即使间隔再久也不发第 3 次）
  assert.equal(engine.notifyIdleUnfinishedOwners({ now: t0 + 120 * 60000, campaigns: [idleCamp] }), 0, "最多 2 次硬上限");
  assert.equal(steered.length, 2);

  // 有 running 节点的正常 campaign 永不提醒；Owner 正在 running 回合时也不打扰
  const busyCamp = makeCamp("c-busy-1", "running");
  assert.equal(engine.notifyIdleUnfinishedOwners({ now: t0, campaigns: [busyCamp] }), 0);
  assert.equal(engine.notifyIdleUnfinishedOwners({ now: t0 + 2 * 3600000, campaigns: [busyCamp] }), 0, "有在跑节点不触发");

  const busyOwnerCamp = makeCamp("c-busy-owner", "pending");
  idleAgent.status = "running";
  assert.equal(engine.notifyIdleUnfinishedOwners({ now: t0 + 3 * 3600000, campaigns: [busyOwnerCamp] }), 0, "Owner 正忙不提醒");
});

test("running 断档叫起：重启后 agent 未加载/disposed 经宿主 sessionController.prompt(queue) 唤醒，失败不推进计数并记日志", async (t) => {
  const tmp = withTempDir("b13-stall-wake-");
  t.after(() => tmp.cleanup());
  const wsPath = join(tmp.dir, "ws"); mkdirSync(wsPath, { recursive: true });
  const { engine, store } = makeEngine(tmp.dir, makeRunner());
  engine.disposed = false; engine.quarantined = false; engine.readOnly = false;
  const logs = [];
  engine.logger = (m) => logs.push(String(m));
  assert.equal(engine.claimProjectOwner({ workspaceId: "ws-wake", sessionId: "owner-wake", agentName: "负责人" }).ok, true);
  const prompts = [];
  let promptResult = { ok: false, error: "host queue busy" };
  let loadedAgent = null;
  const origGet = engine.ctx.get.bind(engine.ctx);
  engine.ctx.get = (name) => {
    if (name === "agents") return { get: (id) => (id === "owner-wake" ? loadedAgent : null) };
    if (name === "sessionController") {
      return {
        prompt: async (request) => {
          prompts.push(request);
          return promptResult;
        },
      };
    }
    return origGet(name);
  };
  const c = {
    id: "c-stall-wake", title: "重启断档", objective: "测试", status: "running", stage: "S2",
    workspaceId: "ws-wake", workspace: { id: "ws-wake", path: wsPath },
    createdAt: AT, updatedAt: AT,
    nodes: [{ id: "u1", kind: "unit", status: "pending" }], units: [], reports: [], events: [], policy: {},
    supervisor: { sessionId: "owner-wake" }, owner: { sessionId: "owner-wake" },
  };
  store.saveCampaign(c);
  const t0 = Date.parse(AT);

  // agent 未加载（重启后）：在 12 分钟阈值后经 steerSession(wakeIfInactive) → 宿主 prompt(queue)。
  assert.equal(engine.notifyIdleUnfinishedOwners({ now: t0, campaigns: [store.getCampaign(c.id)] }), 0);
  assert.equal(engine.notifyIdleUnfinishedOwners({ now: t0 + 13 * 60000, campaigns: [store.getCampaign(c.id)] }), 1);
  await waitFor(() => prompts.length === 1, { label: "idle owner wake prompt" });
  assert.equal(prompts[0].sessionId, "owner-wake");
  assert.equal(prompts[0].mode, "queue");
  assert.match(prompts[0].content[0].text, /action=view 传 taskId="c-stall-wake"/);
  assert.equal(engine._ownerStallNudges.get(c.id).nudges, 0, "宿主返回 ok:false 时不得记为已送达");
  await waitFor(
    () => logs.some((line) => line.includes("owner stall nudge not delivered")
      && line.includes("c-stall-wake") && line.includes("owner-wake") && line.includes("wake_rejected")),
    { label: "idle owner wake failure logged" },
  );

  // 30 分钟冷却内不重试。
  assert.equal(engine.notifyIdleUnfinishedOwners({ now: t0 + 13 * 60000 + 25 * 60000, campaigns: [store.getCampaign(c.id)] }), 0);
  assert.equal(prompts.length, 1);

  // 冷却后 agent 仍缺失，但宿主接受：叫起成功并计数 1。
  promptResult = { ok: true };
  assert.equal(engine.notifyIdleUnfinishedOwners({ now: t0 + 13 * 60000 + 31 * 60000, campaigns: [store.getCampaign(c.id)] }), 1);
  await waitFor(() => engine._ownerStallNudges.get(c.id).nudges === 1, { label: "idle owner wake delivered" });
  assert.equal(prompts.length, 2);

  // disposed 的 agent 也交给 wake 通道（不因 disposed 直接放弃）。
  loadedAgent = { id: "owner-wake", status: "disposed", steer: async () => { throw new Error("must not steer disposed"); } };
  promptResult = { accepted: false };
  assert.equal(engine.notifyIdleUnfinishedOwners({ now: t0 + 13 * 60000 + 62 * 60000, campaigns: [store.getCampaign(c.id)] }), 1);
  await waitFor(() => prompts.length === 3, { label: "disposed owner wake attempt" });
  assert.equal(prompts[2].sessionId, "owner-wake");
  assert.equal(engine._ownerStallNudges.get(c.id).nudges, 1, "accepted:false 也不推进计数");
  await waitFor(
    () => logs.filter((line) => line.includes("owner stall nudge not delivered")).length === 2,
    { label: "accepted:false failure logged" },
  );
  assert.ok(logs.some((line) => line.includes("owner stall nudge not delivered") && line.includes("wake_rejected")));
});

test("DUTY 正文带一句话原因与 view 指引且保留原行前缀", async (t) => {
  const tmp = withTempDir("b13-duty-text-");
  t.after(() => tmp.cleanup());
  const { engine, store } = makeEngine(tmp.dir, makeRunner());
  store.saveCampaign({
    id: "c-duty-hint", title: "d", objective: "d", status: "blocked", stage: "S2", workspaceId: "ws-d", workspace: { id: "ws-d", path: tmp.dir },
    createdAt: AT, updatedAt: AT, nodes: [], units: [], reports: [], events: [], policy: {}, supervisor: null,
    blocked: { code: "E_TEST", reason: "关键产物缺失 reports/a.json 请核查", blockSeq: 1 },
  });
  const item = { id: "duty_1", priority: 3, kind: "campaign.blocked", campaignId: "c-duty-hint", workspaceId: "ws-d", revision: 2, subjectKey: "block" };
  const line = engine.dutyLineOf(item);
  assert.ok(line.startsWith("- p3 campaign.blocked · c-duty-hint · revision 2 · duty_1"), "保留原行前缀兼容旧解析");
  assert.match(line, /关键产物缺失 reports\/a\.json/);
  const text = engine.dutyTextOf([item]);
  assert.match(text, /先 cluster_task action=view 传该 taskId 回读详情再处理/);
});

test("上下文压缩 compaction/end：只在岗 Owner 根会话收到静默 inject 复习提示，不 steer 唤醒；其它角色/事件忽略", () => {
  const injected = [], steered = [];
  const fakeAgent = { id: "s-po", status: "idle", inject(m) { injected.push(m); }, steer(m) { steered.push(m); } };
  const ctx = { get: (n) => (n === "agents" ? { get: (id) => (id === "s-po" ? fakeAgent : null) } : null) };
  const engine = {
    disposed: false, readOnly: false, quarantined: false,
    projectOwners: {
      findActiveBySession: (sid) => (sid === "s-po" ? [{ sessionId: sid, role: "primary", state: "active" }] : []),
    },
    isProjectOwnerStoodDown: () => false,
  };

  assert.equal(maybeInjectSkillReviewOnCompaction({ ctx, engine, session: { id: "s-po", header: {} }, event: { type: "compaction/start", seq: 1 } }), false);
  assert.equal(maybeInjectSkillReviewOnCompaction({ ctx, engine, session: { id: "s-po", header: {} }, event: { type: "compaction/end", seq: 2 } }), true);
  assert.equal(injected.length, 1);
  assert.equal(steered.length, 0, "inject 不 steer、不唤醒模型");
  assert.equal(injected[0].id, "skill-review-compaction:s-po:2");
  assert.equal(injected[0].source?.kind, "plugin-compaction-skill-review");
  const reviewText = injected[0].content[0].text;
  assert.match(reviewText, /管理方法论/);
  assert.match(reviewText, /项目负责人/);
  assert.match(reviewText, /skill 工具加载 agent-cluster/);
  assert.match(reviewText, /摘要可能遗漏现行规则/);
  assert.match(reviewText, /cluster_task 或 subagent/);
  assert.doesNotMatch(reviewText, /只提醒不拦截|确定性提醒|插件自动附加|摘要不是现行规则/);

  // 非 Owner 会话（真实 registry 形状返回空数组）、子会话不触发
  assert.equal(maybeInjectSkillReviewOnCompaction({ ctx, engine, session: { id: "s-other", header: {} }, event: { type: "compaction/end", seq: 3 } }), false);
  assert.equal(maybeInjectSkillReviewOnCompaction({ ctx, engine, session: { id: "s-po", header: { parentSession: "p" } }, event: { type: "compaction/end", seq: 4 } }), false);
  assert.equal(injected.length, 1);
});

test("上下文压缩 compaction/end：真实 ProjectOwnerRegistry 返回数组形状——空数组拒绝、命中条目才注入", () => {
  const registry = new ProjectOwnerRegistry({ now: () => Date.parse(AT) });
  const ensured = registry.ensurePrimary({ workspaceId: "ws-po", sessionId: "s-po", agentName: "负责人" });
  assert.equal(ensured.created, true);
  assert.equal(registry.findActiveBySession("s-po").length, 1, "命中返回非空数组");
  assert.deepEqual(registry.findActiveBySession("s-other"), [], "未命中返回空数组（truthy）");

  const injected = [];
  const steered = [];
  const ctx = {
    get: (name) => (name === "agents"
      ? { get: (id) => ({ id, status: "idle", inject(m) { injected.push(m); }, steer(m) { steered.push(m); } }) }
      : null),
  };
  const engine = {
    disposed: false, readOnly: false, quarantined: false,
    projectOwners: registry,
    isProjectOwnerStoodDown: () => false,
  };
  assert.equal(
    maybeInjectSkillReviewOnCompaction({ ctx, engine, session: { id: "s-other", header: {} }, event: { type: "compaction/end", seq: 5 } }),
    false,
    "非 Owner 即使 findActiveBySession 返回 []（truthy）也必须拒绝",
  );
  assert.equal(injected.length, 0);
  assert.equal(
    maybeInjectSkillReviewOnCompaction({ ctx, engine, session: { id: "s-po", header: {} }, event: { type: "compaction/end", seq: 6 } }),
    true,
  );
  assert.equal(injected.length, 1);
  assert.equal(injected[0].id, "skill-review-compaction:s-po:6");
  assert.equal(injected[0].source?.kind, "plugin-compaction-skill-review");
  assert.equal(steered.length, 0);
});

test("上下文压缩 compaction/end：在岗段已满阈值且未 idle 时追加同一张在岗检查卡；idle 后不追加；不唤醒、不计数", () => {
  let clock = Date.parse("2026-12-25T10:00:00.000Z");
  const tracker = createOccupancyTracker({ thresholdMs: 5 * 60 * 1000, now: () => clock });
  tracker.applySample(clock, ["s-po"], { "s-po": true });
  clock += 5 * 60 * 1000;
  tracker.applySample(clock, ["s-po"], { "s-po": true });

  const injected = [];
  const steered = [];
  const agent = { id: "s-po", status: "idle", inject(m) { injected.push(m); }, steer(m) { steered.push(m); } };
  const ctx = { get: (n) => (n === "agents" ? { get: (id) => (id === "s-po" ? agent : null) } : null) };
  const engine = {
    disposed: false, readOnly: false, quarantined: false,
    projectOwners: { findActiveBySession: (sid) => (sid === "s-po" ? [{ sessionId: sid, role: "primary", state: "active" }] : []) },
    isProjectOwnerStoodDown: () => false,
    occupancy: tracker,
  };

  assert.equal(maybeInjectSkillReviewOnCompaction({ ctx, engine, session: { id: "s-po", header: {} }, event: { type: "compaction/end", seq: 21 } }), true);
  const withBusy = injected[0].content[0].text;
  assert.match(withBusy, /摘要可能遗漏现行规则/);
  assert.match(withBusy, /未处理的在岗提醒继续有效：/);
  assert.match(withBusy, /拆解—构型—团队—复核/);
  assert.match(withBusy, /即使已有 subagent 或常驻团队/);
  assert.equal(steered.length, 0, "压缩补发不 steer、不唤醒");
  assert.equal(tracker.view("s-po", clock).nudgesToday, 0, "压缩补发不计主动提醒次数");

  // 确认 idle 后，压缩复习恢复原样，不再附带在岗检查卡。
  clock += 60 * 1000;
  tracker.applySample(clock, ["s-po"], { "s-po": false });
  assert.equal(maybeInjectSkillReviewOnCompaction({ ctx, engine, session: { id: "s-po", header: {} }, event: { type: "compaction/end", seq: 22 } }), true);
  const afterIdle = injected[1].content[0].text;
  assert.match(afterIdle, /摘要可能遗漏现行规则/);
  assert.doesNotMatch(afterIdle, /未处理的在岗提醒继续有效：/);
  assert.doesNotMatch(afterIdle, /拆解—构型—团队—复核/);
  assert.equal(steered.length, 0);
});
