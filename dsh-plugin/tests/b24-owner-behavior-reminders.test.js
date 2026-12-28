// 负责人提醒：执行下沉、规则频繁改动、价值指标停滞（不改权限/状态、不加开关、限 primary 根会话）。
import test from "node:test";
import assert from "node:assert/strict";
import { makeEngine, makeRunner, withTempDir } from "./fake-runner.mjs";

function setupWorld(t) {
  const tmp = withTempDir("b24-rem-");
  t.after(() => tmp.cleanup());
  const { engine } = makeEngine(tmp.dir, makeRunner());
  engine.disposed = false; engine.readOnly = false; engine.quarantined = false;
  let clock = 1_800_000_000_000;
  const injected = [];
  const ownerAgent = { id: "owner-1", status: "running", inject(m) { injected.push(m); } };
  engine.nowMs = () => clock;
  engine.projectOwners = {
    findActiveBySession: (sid) => (sid === "owner-1" ? [{ role: "primary", workspaceId: "ws-o", entry: { sessionId: "owner-1", state: "active" } }] : []),
    listActive: () => [{ workspaceId: "ws-o", sessionId: "owner-1", role: "primary" }],
  };
  engine.isProjectOwnerStoodDown = () => false;
  engine.workspaceIdOf = (c) => c?.workspaceId;
  const origGet = engine.ctx.get.bind(engine.ctx);
  engine.ctx.get = (n) => n === "agents" ? { get: (id) => (id === "owner-1" ? ownerAgent : null) } : origGet(n);
  return { engine, injected, setClock: (v) => { clock = v; }, advance: (ms) => { clock += ms; }, now: () => clock };
}

test("① 负责人下沉提醒：30 分钟内 25 次 bash 且 0 派工触发；有派工或次数不足不触发；60 分钟冷却；非 primary 会话完全不计", (t) => {
  const w = setupWorld(t);
  for (let i = 0; i < 24; i++) w.engine.recordOwnerToolCallBehavior({ sessionId: "owner-1", toolName: "bash" });
  assert.equal(w.injected.length, 0, "24 次执行未达 25 阈值不提醒");

  // 插一次 subagent 派工：delegateCount > 0 抑制
  w.engine.recordOwnerToolCallBehavior({ sessionId: "owner-1", toolName: "subagent", args: { prompt: "x" } });
  for (let i = 0; i < 5; i++) w.engine.recordOwnerToolCallBehavior({ sessionId: "owner-1", toolName: "write", args: { file_path: "/tmp/out.txt" } });
  assert.equal(w.injected.length, 0, "窗口内有派工/派子代理时不提醒下沉");

  // 等 31 分钟让上述 30 次滑出窗口后，纯连续 25 次 bash（无派工）触发
  w.advance(31 * 60 * 1000);
  for (let i = 0; i < 25; i++) w.engine.recordOwnerToolCallBehavior({ sessionId: "owner-1", toolName: "bash" });
  const driftMsgs = w.injected.filter((m) => m.source?.kind === "plugin-owner-exec-drift");
  assert.equal(driftMsgs.length, 1, "连续 25 次执行 0 派工触发 1 次确定性下沉提醒");
  const driftText = driftMsgs[0].content[0].text;
  assert.match(driftMsgs[0].content[0].text, /25 次/);
  assert.match(driftText, /^【负责人提醒】/);
  assert.match(driftText, /没有派工或派子代理/);
  assert.match(driftText, /cluster_task 或 subagent 下放/);
  assert.match(driftText, /方向、协调和验收/);
  assert.match(driftText, /用户明确要求你亲自处理/);
  assert.match(driftText, /等待子任务返回/);
  assert.match(driftText, /少量收尾/);
  assert.doesNotMatch(driftText, /只提醒不拦截|确定性提醒|不加开关|轻量只读核对|不必等到可并行/);

  // 冷却内继续 bash 不再重复提醒
  for (let i = 0; i < 10; i++) w.engine.recordOwnerToolCallBehavior({ sessionId: "owner-1", toolName: "bash" });
  assert.equal(w.injected.filter((m) => m.source?.kind === "plugin-owner-exec-drift").length, 1, "60 分钟冷却生效");

  // 非 primary（普通 worker 会话）永远不计
  for (let i = 0; i < 40; i++) w.engine.recordOwnerToolCallBehavior({ sessionId: "some-worker-sid", toolName: "bash" });
  assert.equal(w.injected.length, 1, "非在岗 primary 会话不产生任何提醒");
});

test("③ 规则频繁改动提醒：2 小时内 AGENTS.md/规则脚本写满 4 次触发 1 次，普通产出文件不计，冷却 2 小时", (t) => {
  const w = setupWorld(t);
  w.engine.recordOwnerToolCallBehavior({ sessionId: "owner-1", toolName: "write", args: { file_path: "/ws/AGENTS.md" } });
  w.engine.recordOwnerToolCallBehavior({ sessionId: "owner-1", toolName: "edit", args: { file_path: "/ws/probe_rate_guard.py" } });
  w.engine.recordOwnerToolCallBehavior({ sessionId: "owner-1", toolName: "write", args: { file_path: "/ws/output.json" } });
  const c3 = w.engine.recordOwnerToolCallBehavior({ sessionId: "owner-1", toolName: "read", args: { file_path: "/ws/x" } });
  assert.equal(c3.ruleWrites, 2, "前 2 次规则文件写入已计数，output.json 普通文件未计入");
  assert.equal(w.injected.length, 0);
  const c4 = w.engine.recordOwnerToolCallBehavior({ sessionId: "owner-1", toolName: "apply_patch", args: { path: "/ws/preflight.py" } });
  assert.equal(c4.ruleWrites, 3);
  assert.equal(w.injected.length, 0, "第 3 次规则文件写入仍未达 4 次阈值");
  w.engine.recordOwnerToolCallBehavior({ sessionId: "owner-1", toolName: "write", args: { file_path: "/ws/policy.json" } });
  const rMsgs = w.injected.filter((m) => m.source?.kind === "plugin-owner-rule-churn");
  assert.equal(rMsgs.length, 1, "第 4 次规则文件写入达到阈值触发提醒");
  assert.match(rMsgs[0].content[0].text, /4 次/);
  assert.match(rMsgs[0].content[0].text, /AGENTS\.md/);
  assert.match(rMsgs[0].content[0].text, /用户明确授权/);
  assert.doesNotMatch(rMsgs[0].content[0].text, /只提醒不拦截|确定性提醒|治理宪法|不加开关/);

  for (let i = 0; i < 5; i++) w.engine.recordOwnerToolCallBehavior({ sessionId: "owner-1", toolName: "edit", args: { file_path: "/ws/AGENTS.md" } });
  assert.equal(w.injected.filter((m) => m.source?.kind === "plugin-owner-rule-churn").length, 1, "2 小时冷却内不重复提醒");
});

test("② 价值指标停滞提醒：指标A 停滞 90 分钟而 northStar 仍在涨时，只点名停滞的 指标A（团队 running + 会话活跃），每指标 2h 冷却", (t) => {
  const w = setupWorld(t);
  w.engine.projectMetrics = {
    projects: {
      "ws-o": {
        workspaceId: "ws-o",
        metrics: [{ key: "metric_a_vulns", label: "指标A 过程指标", value: 36 }],
        seed: { northStar: { key: "ns", label: "全量召回闭环进度", value: 200 } },
      },
    },
  };
  w.engine.loadWorkMetricsState = () => {};
  const campaigns = [{ id: "c-ws", status: "running", workspaceId: "ws-o", supervisor: { sessionId: "owner-1" } }];
  w.engine.teamList = () => [];
  // 让 Owner 最近 30 分钟有活动（少量只读调用不触发下沉提醒）
  w.engine.recordOwnerToolCallBehavior({ sessionId: "owner-1", toolName: "bash", args: { command: "ls" } });

  // 首次观测（t=0）：建立基线，不提醒
  assert.equal(w.engine.notifyStagnantObjectiveMetrics({ now: w.now(), campaigns }), 0);
  assert.equal(w.injected.length, 0);

  // 推进 95 分钟：指标A 仍为 36，而 northStar 刚涨到 320；同时保持 Owner 近 30 分钟活跃
  w.advance(95 * 60 * 1000);
  w.engine.projectMetrics.projects["ws-o"].seed.northStar.value = 320;
  w.engine.recordOwnerToolCallBehavior({ sessionId: "owner-1", toolName: "bash", args: { command: "wc -l" } });
  const n1 = w.engine.notifyStagnantObjectiveMetrics({ now: w.now(), campaigns });
  assert.equal(n1, 1, "指标A 停滞超 90 分钟且工作区 running + 会话活跃时注入 1 条提醒");
  const m1 = w.injected.find((m) => m.source?.kind === "plugin-owner-metric-stagnant");
  assert.ok(m1);
  assert.match(m1.content[0].text, /指标A 过程指标.*36/);
  assert.doesNotMatch(m1.content[0].text, /全量召回闭环进度.*未增长/, "刚涨过的 northStar 不被误报为停滞");
  assert.doesNotMatch(m1.content[0].text, /只提醒不拦截|确定性提醒|选品|northStar 在涨/);

  // 5 分钟检查节流 + 单指标 2h 冷却：立即再检查为 0；推进 10 分钟仍因冷却为 0
  w.advance(10 * 60 * 1000);
  w.engine.recordOwnerToolCallBehavior({ sessionId: "owner-1", toolName: "bash" });
  assert.equal(w.engine.notifyStagnantObjectiveMetrics({ now: w.now(), campaigns }), 0, "2h 冷却内不重复提醒同一指标");

  // 若 Owner 空闲超过 30 分钟且无新工具活动，不判「空转活动」不提醒
  w.advance(2 * 60 * 60 * 1000 + 5 * 60 * 1000);
  assert.equal(w.engine.notifyStagnantObjectiveMetrics({ now: w.now(), campaigns }), 0, "Owner 已空闲超 30 分钟时不发空转提醒");

  // 纯常驻团队 running assignment（无 running campaign）也能触发场景覆盖（无冷却拦截的 指标A 新周期）
  w.advance(5 * 60 * 1000);
  w.engine.recordOwnerToolCallBehavior({ sessionId: "owner-1", toolName: "read", args: { file_path: "/x" } });
  w.engine.teamList = () => [{ id: "t-o", workspaceId: "ws-o", status: "active", assignments: [{ id: "a-r", state: "running" }] }];
  const n2 = w.engine.notifyStagnantObjectiveMetrics({ now: w.now(), campaigns: [] });
  assert.equal(n2, 1, "无 running campaign 但本区有 running 团队交办时也正常覆盖");
});
