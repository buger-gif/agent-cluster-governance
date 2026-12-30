// pre-step 游标拉模式提醒测试：直接经 runProjectOwnerPreStep 驱动（不依赖 session/event 推送总线），含历史不回放与游标去重。
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runProjectOwnerPreStep, pullSessionEventsForOwnerReminders } from "../lib/index.js";
import { makeEngine, makeRunner, withTempDir } from "./fake-runner.mjs";

function makeWorld(t) {
  const tmp = withTempDir("b26-pull-");
  t.after(() => tmp.cleanup());
  const { engine } = makeEngine(tmp.dir, makeRunner());
  engine.disposed = false; engine.readOnly = false; engine.quarantined = false;
  const injected = [];
  const ownerAgent = { id: "owner-p1", status: "running", inject(m) { injected.push(m); } };
  const baseGet = engine.ctx.get.bind(engine.ctx);
  engine.ctx.get = (n) => (n === "agents" ? { get: (id) => (id === "owner-p1" ? ownerAgent : null) } : baseGet(n));
  engine.projectOwners = {
    findActiveBySession: (sid) => (sid === "owner-p1" ? [{ role: "primary", workspaceId: "ws-p1", entry: { sessionId: "owner-p1", state: "active" } }] : []),
  };
  engine.isActiveProjectOwnerSession = (sid) => sid === "owner-p1";
  engine.isProjectOwnerStoodDown = () => false;

  function makeSession() {
    const arr = [];
    return {
      id: "owner-p1",
      header: { id: "owner-p1" },
      log: arr,
      get seq() { return this.log.length; },
      snapshotEvents(f = 0, to = this.log.length) { return this.log.slice(f, to); },
      push(ev) { this.log.push({ seq: this.log.length, time: Date.now(), ...ev }); },
    };
  }
  return { engine, injected, makeSession };
}

test("pre-step 拉模式接线：既有 runProjectOwnerPreStep 内拉取、无旧 session/event 订阅残留；首次不回放历史，新增 25 次触发 1 次且游标去重", async (t) => {
  const src = readFileSync(new URL("../lib/index.js", import.meta.url), "utf8");
  assert.match(src, /pullSessionEventsForOwnerReminders\(engine, payload && payload\.agent\)/);
  assert.doesNotMatch(src, /\.on\("session\/event"/, "不再保留收不到事件却仍挂着的 session/event 订阅");
  const w = makeWorld(t);
  const session = w.makeSession();
  // 上线前已有 20 次历史 bash：首次 pre-step 只建基线游标，不把这些历史算进计数
  for (let i = 0; i < 20; i++) session.push({ type: "tool/call", data: { name: "bash", arguments: "{}" } });
  const r1 = await runProjectOwnerPreStep(w.engine, { agent: { session } }, async () => ({ proceeded: true }), null);
  assert.deepEqual(r1, { proceeded: true });
  assert.equal(w.injected.length, 0, "热载前历史不回放、不触发提醒");

  // 热载后新增 25 次 bash（0 派工）→ 下一次 pre-step 拉取并注入 1 次下沉提醒
  for (let i = 0; i < 25; i++) session.push({ type: "tool/call", data: { name: "bash", arguments: JSON.stringify({ command: "true" }) } });
  await runProjectOwnerPreStep(w.engine, { agent: { session } }, async () => null, null);
  const drift = w.injected.filter((m) => m.source?.kind === "plugin-owner-exec-drift");
  assert.equal(drift.length, 1, "经真实 pre-step 驱动拉取并产生 1 次注入提醒");
  assert.match(drift[0].content[0].text, /25 次/);

  // 再跑 pre-step 无新事件：游标去重不重复提醒
  await runProjectOwnerPreStep(w.engine, { agent: { session } }, async () => null, null);
  assert.equal(w.injected.filter((m) => m.source?.kind === "plugin-owner-exec-drift").length, 1, "游标去重保证不重复拉旧事件");
});

test("同一游标拉取同时驱动 schedule 定时自检卡；子会话跳过", async (t) => {
  const w = makeWorld(t);
  // 项目卡 goal 供定时自检卡读取
  w.engine.projectMetrics = {
    projects: { "ws-p1": { workspaceId: "ws-p1", goal: "全量 120 分母全部进闭环账本", doneWhen: "120 全部闭环", seed: {}, northStar: { label: "闭环进度", value: 4 } } },
  };
  // workMetrics 方法返回 projects 数组供 helper 读 seed.goal
  w.engine.workMetrics = () => ({ projects: [{ workspaceId: "ws-p1", goal: "全量 120 分母全部进闭环账本", doneWhen: "120 全部闭环", northStar: { label: "闭环进度", value: 4 } }] });

  const s1 = w.makeSession();
  pullSessionEventsForOwnerReminders(w.engine, { session: s1 });
  s1.push({ type: "user/message", data: { message: { role: "user", source: { kind: "schedule" }, content: [{ type: "text", text: "定时提醒" }] } } });
  assert.equal(pullSessionEventsForOwnerReminders(w.engine, { session: s1 }), 1, "拉取了 1 条定时唤醒事件");
  const align = w.injected.filter((m) => m.source?.kind === "plugin-objective-align");
  assert.equal(align.length, 1, "定时唤醒自检卡经 pre-step 拉模式成功注入");
  assert.match(align[0].content[0].text, /全量 120 分母全部进闭环账本/);

  const child = w.makeSession();
  child.header.parentSession = "owner-p1";
  pullSessionEventsForOwnerReminders(w.engine, { session: child });
  for (let i = 0; i < 30; i++) child.push({ type: "tool/call", data: { name: "bash" } });
  assert.equal(pullSessionEventsForOwnerReminders(w.engine, { session: child }), 0, "子会话游标直接跳过");
});

test("pre-step 拉模式：tool/call + tool/result 成功回执驱动真实派工；失败/拒绝不算；结果文本正确提取", async (t) => {
  const w = makeWorld(t);
  const seen = [];
  const orig = w.engine.recordOwnerToolResult.bind(w.engine);
  w.engine.recordOwnerToolResult = (args) => {
    const res = orig(args);
    seen.push({ args, res });
    return res;
  };
  const session = w.makeSession();
  pullSessionEventsForOwnerReminders(w.engine, { session });

  session.push({ type: "tool/call", data: { name: "subagent", arguments: JSON.stringify({ name: "helper", prompt: "read" }), callId: "call-ok" } });
  session.push({ type: "tool/result", data: { message: { role: "tool", toolCallId: "call-ok", isError: false, content: [{ type: "text", text: "started subagent helper" }] } } });
  session.push({ type: "tool/call", data: { name: "cluster_task", arguments: JSON.stringify({ action: "start", teamId: "team-x", goal: "x", doneWhen: "y" }), callId: "call-fail" } });
  session.push({ type: "tool/result", data: { message: { role: "tool", toolCallId: "call-fail", isError: false, content: [{ type: "text", text: "交办失败：当前没有可用团队，未交办" }] } } });

  assert.equal(pullSessionEventsForOwnerReminders(w.engine, { session }), 4, "拉取 4 条新增事件");
  assert.equal(seen.length, 2, "只对候选派工调用的回执做判定");
  assert.equal(seen[0].args.callId, "call-ok");
  assert.equal(seen[0].args.isError, false);
  assert.equal(seen[0].args.text, "started subagent helper");
  assert.equal(seen[0].res?.delegated, true, "成功回执记为真实派工");
  assert.equal(seen[1].args.callId, "call-fail");
  assert.equal(seen[1].res?.delegated, false, "逻辑失败回执不算真实派工");
});

test("首次 pre-step 基线：只跳过历史轮次，当前轮次尾部的 schedule 与 compaction/end 照常处理且不重复", async (t) => {
  const w = makeWorld(t);
  w.engine.workMetrics = () => ({ projects: [{ workspaceId: "ws-p1", goal: "全量闭环", doneWhen: "全部闭环", northStar: { label: "闭环进度", value: 4 } }] });
  const session = w.makeSession();
  // 旧轮次历史：30 次 bash 与旧定时唤醒都不应被回放（若误计 bash 会触发下沉提醒）。
  session.push({ type: "turn/start", data: { turn: 1 } });
  for (let i = 0; i < 30; i++) session.push({ type: "tool/call", data: { name: "bash", arguments: JSON.stringify({ command: "true" }) } });
  session.push({ type: "user/message", data: { message: { source: { kind: "schedule" }, content: [{ type: "text", text: "旧定时提醒" }] } } });
  session.push({ type: "compaction/end", data: { compactionId: "old-compaction" } });
  session.push({ type: "turn/end", data: { reason: { kind: "completed" } } });
  // 当前轮次尾部：schedule 与 compaction/end 属于当前应处理事件。
  session.push({ type: "turn/start", data: { turn: 2 } });
  session.push({ type: "user/message", data: { message: { source: { kind: "schedule" }, content: [{ type: "text", text: "当前定时提醒" }] } } });
  session.push({ type: "compaction/end", data: { compactionId: "cur-compaction" } });

  await runProjectOwnerPreStep(w.engine, { agent: { session } }, async () => ({ proceeded: true }), null);
  const aligns = w.injected.filter((m) => m.source?.kind === "plugin-objective-align");
  const reviews = w.injected.filter((m) => m.source?.kind === "plugin-compaction-skill-review");
  const drifts = w.injected.filter((m) => m.source?.kind === "plugin-owner-exec-drift");
  assert.equal(aligns.length, 1, "当前轮次 schedule 唤醒自检卡正常注入");
  assert.equal(reviews.length, 1, "当前轮次 compaction/end 复习提示正常注入");
  assert.equal(drifts.length, 0, "旧轮次 30 次 bash 历史不回放、不计入执行下沉统计");

  assert.equal(pullSessionEventsForOwnerReminders(w.engine, { session }), 0, "已处理游标推进到末尾");
  assert.equal(w.injected.filter((m) => m.source?.kind === "plugin-objective-align").length, 1, "重复 pre-step 不重放当前事件");
  assert.equal(w.injected.filter((m) => m.source?.kind === "plugin-compaction-skill-review").length, 1, "压缩复习不重复注入");
});
