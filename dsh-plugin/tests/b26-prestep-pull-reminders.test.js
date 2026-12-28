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
