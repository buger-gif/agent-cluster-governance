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

test("① 负责人下沉提醒：30 分钟内 25 次 bash 且 0 次真实派工触发；失败回执不算；成功派工或次数不足不触发；60 分钟冷却；非 primary 完全不计", (t) => {
  const w = setupWorld(t);
  for (let i = 0; i < 24; i++) w.engine.recordOwnerToolCallBehavior({ sessionId: "owner-1", toolName: "bash" });
  assert.equal(w.injected.length, 0, "24 次执行未达 25 阈值不提醒");

  // 失败回执不算真实派工；成功回执才计入。
  w.engine.recordOwnerToolCallBehavior({ sessionId: "owner-1", toolName: "subagent", args: { prompt: "x" }, callId: "sub-fail" });
  const failed = w.engine.recordOwnerToolResult({
    sessionId: "owner-1", callId: "sub-fail", isError: false, text: "Error: agent name is already used",
  });
  assert.equal(failed?.delegated, false, "失败回执不算派工");
  w.engine.recordOwnerToolCallBehavior({ sessionId: "owner-1", toolName: "subagent", args: { prompt: "x" }, callId: "sub-ok" });
  const ok = w.engine.recordOwnerToolResult({
    sessionId: "owner-1", callId: "sub-ok", isError: false, text: "started subagent reviewer",
  });
  assert.equal(ok?.delegated, true, "成功回执才记为真实派工");

  for (let i = 0; i < 5; i++) w.engine.recordOwnerToolCallBehavior({ sessionId: "owner-1", toolName: "write", args: { file_path: "/tmp/out.txt" } });
  assert.equal(w.injected.length, 0, "窗口内有真实派工时不提醒下沉");

  // 等 31 分钟让上述事件滑出窗口后，纯连续 25 次 bash（无成功派工）触发。
  w.advance(31 * 60 * 1000);
  for (let i = 0; i < 25; i++) w.engine.recordOwnerToolCallBehavior({ sessionId: "owner-1", toolName: "bash" });
  const driftMsgs = w.injected.filter((m) => m.source?.kind === "plugin-owner-exec-drift");
  assert.equal(driftMsgs.length, 1, "连续 25 次执行 0 真实派工触发 1 次确定性下沉提醒");
  const driftText = driftMsgs[0].content[0].text;
  assert.match(driftText, /25 次/);
  assert.match(driftText, /^【负责人提醒】/);
  assert.match(driftText, /没有成功派工或派子代理/);
  assert.match(driftText, /拆解—构型—团队—复核/);
  assert.match(driftText, /subagent\/subagent_fork/);
  assert.match(driftText, /即使已有 subagent 或常驻团队/);
  assert.match(driftText, /仍自办交付工作就继续派/);
  assert.match(driftText, /已明确收件方和内容的批量发送仍按交付派工/);
  assert.doesNotMatch(driftText, /5 分钟内|都不是例外|先停手/);
  assert.doesNotMatch(driftText, /用户明确要求你亲自处理|等待子任务返回|派工前少量取数|能由他人独立完成的工作/);
  assert.doesNotMatch(driftText, /只提醒不拦截|确定性提醒|不加开关|轻量只读核对|不必等到可并行/);

  // 冷却内继续 bash 不再重复提醒。
  for (let i = 0; i < 10; i++) w.engine.recordOwnerToolCallBehavior({ sessionId: "owner-1", toolName: "bash" });
  assert.equal(w.injected.filter((m) => m.source?.kind === "plugin-owner-exec-drift").length, 1, "60 分钟冷却生效");

  // 非 primary（普通 worker 会话）永远不计。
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

test("② 价值指标停滞提醒：northStars 多个数值项独立追踪，仅点名停滞项且非数值项不追踪", (t) => {
  const w = setupWorld(t);
  w.engine.projectMetrics = {
    projects: {
      "ws-o": {
        workspaceId: "ws-o",
        metrics: [],
        seed: {
          northStars: [
            { key: "ns-a", label: "主目标A", value: 10 },
            { key: "ns-b", label: "主目标B", value: 20 },
            { key: "ns-c", label: "主目标C", value: null },
          ],
        },
      },
    },
  };
  w.engine.loadWorkMetricsState = () => {};
  const campaigns = [{ id: "c-ws", status: "running", workspaceId: "ws-o", supervisor: { sessionId: "owner-1" } }];
  w.engine.teamList = () => [];
  w.engine.recordOwnerToolCallBehavior({ sessionId: "owner-1", toolName: "bash", args: { command: "ls" } });
  assert.equal(w.engine.notifyStagnantObjectiveMetrics({ now: w.now(), campaigns }), 0, "首次观测只建立基线");

  w.advance(95 * 60 * 1000);
  w.engine.projectMetrics.projects["ws-o"].seed.northStars[0].value = 11;
  w.engine.recordOwnerToolCallBehavior({ sessionId: "owner-1", toolName: "bash", args: { command: "wc -l" } });
  const n = w.engine.notifyStagnantObjectiveMetrics({ now: w.now(), campaigns });
  assert.equal(n, 1);
  const msg = w.injected.find((m) => m.source?.kind === "plugin-owner-metric-stagnant");
  assert.ok(msg);
  assert.match(msg.content[0].text, /主目标B.*20.*未增长/);
  assert.doesNotMatch(msg.content[0].text, /主目标A/, "刚增长的 northStars 项不误报");
  assert.doesNotMatch(msg.content[0].text, /主目标C/, "非数值 northStars 项不进入停滞追踪");
});

test("② 价值指标停滞提醒：5 个 northStars 数值项 + 3 个 metric 同时停滞时全部点名", (t) => {
  const w = setupWorld(t);
  w.engine.projectMetrics = {
    projects: {
      "ws-o": {
        workspaceId: "ws-o",
        metrics: [1, 2, 3].map((i) => ({ key: `metric-${i}`, label: `过程指标${i}`, value: i })),
        seed: {
          northStars: [1, 2, 3, 4, 5].map((i) => ({ key: `ns-${i}`, label: `主目标${i}`, value: i * 10 })),
        },
      },
    },
  };
  w.engine.loadWorkMetricsState = () => {};
  const campaigns = [{ id: "c-ws", status: "running", workspaceId: "ws-o", supervisor: { sessionId: "owner-1" } }];
  w.engine.teamList = () => [];
  w.engine.recordOwnerToolCallBehavior({ sessionId: "owner-1", toolName: "bash", args: { command: "ls" } });
  assert.equal(w.engine.notifyStagnantObjectiveMetrics({ now: w.now(), campaigns }), 0, "首次观测只建立基线");

  w.advance(95 * 60 * 1000);
  w.engine.recordOwnerToolCallBehavior({ sessionId: "owner-1", toolName: "bash", args: { command: "pwd" } });
  assert.equal(w.engine.notifyStagnantObjectiveMetrics({ now: w.now(), campaigns }), 1);
  const msg = w.injected.find((m) => m.source?.kind === "plugin-owner-metric-stagnant");
  assert.ok(msg);
  for (let i = 1; i <= 5; i += 1) {
    assert.match(msg.content[0].text, new RegExp(`主目标${i}.*${i * 10}.*未增长`), `应点名全部 northStars（第 ${i} 项）`);
  }
  for (let i = 1; i <= 3; i += 1) {
    assert.match(msg.content[0].text, new RegExp(`过程指标${i}.*${i}.*未增长`), `应点名全部 metric（第 ${i} 项）`);
  }
});

test("真实派工回执：subagent_fork / cluster_task start(teamId|items|planId) / plan(teamId) 成功才算；list、自建 single、失败回执不算", (t) => {
  const w = setupWorld(t);
  // 成功文案取自真实工具渲染（tools-task-start.js / tools-task-actions.js / engine.js / dsh-tool-subagent）。
  const okCases = [
    ["subagent", { prompt: "x" }, "started subagent helper"],
    ["subagent_fork", { prompt: "x" }, "started subagent fork-helper"],
    ["cluster_task", { action: "start", teamId: "team-o", goal: "g", doneWhen: "d" },
      "已向常驻 Leader「示例团队」交办 as-1；结果未回，不代表完成。（assignmentId=as-1）"],
    ["cluster_task", { action: "start", items: ["i-1"], goal: "g", doneWhen: "d" }, "已交办 c-2（batch/auto）\n有界工作池"],
    ["cluster_task", { action: "start", planId: "plan-1" }, "已启用 WorkPlan plan-1，taskId=c-3；稍后用 action=view 回读。"],
    ["cluster_task", { action: "start", planId: "plan-2" }, "已按 WorkPlan plan-2 启用任务 c-4（running）。\n任务卡"],
    ["cluster_task", { action: "plan", teamId: "team-o", goal: "g", doneWhen: "d" },
      "已向规划团队 team-o 交办规划（taskId=c-plan，assignmentId=as-plan）。规划团队交付 WorkPlan 后，用 cluster_task action=start 传 planId 启用。"],
  ];
  let n = 0;
  for (const [toolName, args, text] of okCases) {
    n += 1;
    const callId = `call-ok-${n}`;
    assert.ok(w.engine.recordOwnerToolCallBehavior({ sessionId: "owner-1", toolName, args, callId }), `候选调用应被观察：${toolName}`);
    const result = w.engine.recordOwnerToolResult({ sessionId: "owner-1", callId, isError: false, text });
    assert.equal(result?.delegated, true, `成功回执应记为派工：${toolName} ${JSON.stringify(args)}`);
  }
  const noCases = [
    ["cluster_task", { action: "list" }, "本工作区未终态任务（0）"],
    ["cluster_task", { action: "start", goal: "g", doneWhen: "d" }, "已交办 c-self（single/auto）"],
    ["cluster_task", { action: "start", teamId: "team-o", goal: "g", doneWhen: "d" }, "当前没有可用团队，未交办"],
    ["subagent", { prompt: "x" }, "Error: agent name is already used by another subagent you created"],
    ["subagent", { prompt: "x" }, "subagent start was rejected by the host"],
    ["cluster_task", { action: "start", planId: "plan-1" }, "交办未完成：当前环境无法启用已登记规划"],
    ["cluster_team", { action: "hire", name: "t", charter: "c" }, "已创建团队"],
    ["todo_write", { todos: [] }, "updated"],
  ];
  for (const [toolName, args, text] of noCases) {
    n += 1;
    const callId = `call-no-${n}`;
    w.engine.recordOwnerToolCallBehavior({ sessionId: "owner-1", toolName, args, callId });
    const result = w.engine.recordOwnerToolResult({ sessionId: "owner-1", callId, isError: false, text });
    assert.notEqual(result?.delegated, true, `不应记为派工：${toolName} ${JSON.stringify(args)}`);
  }
  // 失败/拒绝回执不覆盖后续重试：同 callId 只处理一次。
  const retryCall = "call-fail";
  w.engine.recordOwnerToolCallBehavior({ sessionId: "owner-1", toolName: "subagent", args: { prompt: "x" }, callId: retryCall });
  assert.equal(w.engine.recordOwnerToolResult({ sessionId: "owner-1", callId: retryCall, isError: true, text: "started subagent helper" })?.delegated, false, "isError=true 不算");
  assert.equal(w.engine.recordOwnerToolResult({ sessionId: "owner-1", callId: retryCall, isError: false, text: "started subagent helper" }), null, "同一回执不重复消费");
});
