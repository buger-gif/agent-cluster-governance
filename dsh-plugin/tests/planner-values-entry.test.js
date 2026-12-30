/**
 * planner-values-entry.test.js — 规划态价值观真实入口回归。
 *
 * 覆盖：
 * - engine.decompose 生成的 planner 节点带 manualRole=planner，经真实 NodeRunner session 路径
 *   在 prompt.context 拿到 planner 4 条 core 短句；普通 workerReadonly 仍默认 worker。
 * - 常驻团队真实 teamAssign(planningHostTaskId) 设置内存规划标记；不依赖团队 name/charter
 *   （用中性名团队），role-surface 随标记把 Leader 切到 planner 4 条；非规划交办清除标记。
 */
import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ClusterEngine } from "../lib/engine.js";
import { LedgerStore } from "../lib/ledger.js";
import { NodeRunner } from "../lib/runner.js";
import { TeamRegistry } from "../lib/team.js";
import { applyManagedWhitelistSync, createRoleSurfaceCoordinator, specForRoleProfile } from "../lib/role-surface.js";
import { valuesRoleBlock } from "../lib/values-core.js";
import { createPromptCaptureHost } from "../scripts/prompt-export-host.mjs";

const PLAN_JSON = JSON.stringify({
  summary: "planner values test",
  topology: "single",
  units: [{ title: "A", prompt: "do a" }],
});

async function runRealDecompose() {
  const host = createPromptCaptureHost({ outputText: `计划\n\`\`\`json\n${PLAN_JSON}\n\`\`\`` });
  const runner = new NodeRunner(host.ctx, { config: { nodeTimeoutMs: 60_000 } });
  runner.start();
  const engine = Object.create(ClusterEngine.prototype);
  engine.catalog = [{ provider: "test", model: "test" }];
  engine.runner = runner;
  try {
    const result = await engine.decompose({
      objective: "真实拆解规划态",
      workspacePath: "/tmp/ac-planner-values-ws",
      owner: { sessionId: "owner-1" },
      plan: {},
    });
    assert.equal(result.source, "agent", result.error || "");
    assert.ok(result.plannerSessionId, "真实 decompose 应返回 plannerSessionId");
    return { host, result };
  } finally {
    await runner.dispose();
  }
}

test("真实 engine.decompose 规划节点经 NodeRunner 获得 planner 4 条 core 价值观与红线", async () => {
  const { host, result } = await runRealDecompose();
  const recorder = host.contexts(result.plannerSessionId);
  const valuesSpec = recorder.contexts.get("agent-cluster:node-values-baseline");
  assert.ok(valuesSpec, "真实拆解节点应有价值观 prompt.context");
  const text = typeof valuesSpec.text === "function" ? valuesSpec.text({}) : valuesSpec.text;
  assert.equal(text, valuesRoleBlock("planner"), "真实拆解节点必须是 planner 4 条，而不是 worker 3 条");
  assert.match(text, /第一性原理：从目标和约束推导，不照抄惯例/);
  assert.match(text, /向前一步·当责授权：授权内主动补位，授权后不甩责；报告带证据、下一步、负责人与 ETA/);
  assert.doesNotMatch(text, /勤俭可持续|复盘进化/, "planner 不含 worker/lider 额外条");
  assert.ok(recorder.contexts.has("agent-cluster:standing-rules"), "拆解节点同样拿到两行常驻红线");
  assert.equal(recorder.contexts.get("agent-cluster:standing-rules").required, true);
});

test("workerReadonly 支持显式 valuesRole 覆盖；普通只读节点仍默认 worker", () => {
  assert.equal(specForRoleProfile("workerReadonly").valuesRole, "worker");
  assert.equal(specForRoleProfile("workerReadonly", { valuesRole: "planner" }).valuesRole, "planner");
  const plain = createPromptCaptureHost();
  const agentPlain = plain.ctx.get("agents").get("plain-readonly");
  const r1 = applyManagedWhitelistSync({
    ctx: agentPlain.ctx, agent: agentPlain, sessionId: "plain-readonly", profileKey: "workerReadonly",
  });
  assert.equal(r1.ok, true, r1.error || r1.reason);
  const plainText = plain.contexts("plain-readonly").contexts.get("agent-cluster:node-values-baseline").text({});
  assert.equal(plainText, valuesRoleBlock("worker"), "普通只读 workerReadonly 默认 worker 3 条");

  const override = createPromptCaptureHost();
  const agentOverride = override.ctx.get("agents").get("planner-readonly");
  const r2 = applyManagedWhitelistSync({
    ctx: agentOverride.ctx, agent: agentOverride, sessionId: "planner-readonly", profileKey: "workerReadonly", valuesRole: "planner",
  });
  assert.equal(r2.ok, true, r2.error || r2.reason);
  const plannerText = override.contexts("planner-readonly").contexts.get("agent-cluster:node-values-baseline").text({});
  assert.equal(plannerText, valuesRoleBlock("planner"), "显式 valuesRole=planner 时 workerReadonly 走 planner 4 条");
});

function makeTracker() {
  return {
    mark: () => ({ seq: 0, end: null }),
    snapshot: () => ({
      text: "", allText: "",
      usage: { input: 0, output: 0, cached: 0 },
      usageRaw: { known: true, buckets: { uncachedInput: 0, cacheRead: 0, cacheWrite: 0, output: 0 }, receiptCount: 0, knownCount: 0, unknownCount: 0 },
      usageReceipts: [], actualModel: null, end: { seq: 0, reason: { kind: "completed" } },
    }),
    waitTurn: () => new Promise(() => {}),
    clearTurnIfIdle: () => {},
  };
}

async function setupPlanningEngine(dir) {
  const host = createPromptCaptureHost();
  host.sessions.set("leader-neutral", {
    id: "leader-neutral", preset: null, running: false, queue: 0, pendingInput: 0, archived: false, header: { cwd: "/tmp/ac-planner-values-ws" },
  });
  const runner = {
    teams: new TeamRegistry({ maxTeamSize: 8, cancelMember: async () => ({ canceled: true }) }),
    tracker: makeTracker(),
    seedTeamDescendants: async () => ({ seeded: true, count: 0 }),
    reconcileTeamRoster: async () => ({ checked: false }),
    sessionRole: () => null,
  };
  const engine = new ClusterEngine(host.ctx, {
    store: new LedgerStore(dir), runner, config: {}, logger: () => {},
  });
  engine.watchTeamAssignment = async () => ({ ok: true });
  engine.manuals = {
    get: () => undefined,
    list: () => [{ id: "planner", role: "planner", version: "1", body: "planner manual" }],
    resolve: () => ({ manuals: [{ id: "planner", role: "planner", version: "1", body: "planner manual" }], errors: [] }),
  };
  await engine.init();
  const team = engine.teamRoster.hire({
    workspaceId: "/ws", workspacePath: "/tmp/ac-planner-values-ws", name: "证据组", charter: "核查代码证据", maxWorkers: 2,
    leaderSessionId: "leader-neutral", leaderName: "证据组长", sponsorSessionId: "owner-1", at: engine.isoNow(),
  });
  assert.equal(engine.ensureTeamRuntime(team)?.leadSessionId, "leader-neutral");
  engine.persistTeamState();
  const planHost = engine.createPlanHost({
    objective: "规划真实入口", doneWhen: "有 WorkPlan", teamId: team.id, workspace: { path: "/tmp/ac-planner-values-ws" },
  });
  assert.equal(planHost.ok, true, JSON.stringify(planHost));
  return { host, engine, team, planHost };
}

test("真实 teamAssign(planningHostTaskId)：中性名团队打内存规划标记，Leader 切 planner 4 条；非规划交办清除", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ac-planner-values-"));
  try {
    const { host, engine, team, planHost } = await setupPlanningEngine(dir);
    assert.equal(engine.isPlanningLeaderSession("leader-neutral"), false);
    const started = await engine.teamAssign({
      teamId: team.id, goal: "拆解目标", doneWhen: "输出 WorkPlan", planningHostTaskId: planHost.taskId,
    });
    assert.equal(started.ok, true, JSON.stringify(started));
    assert.equal(engine.isPlanningLeaderSession("leader-neutral"), true, "真实 plan 入口必须打内存规划标记");
    const rosterTeam = engine.teamForLeaderSession("leader-neutral");
    assert.ok(rosterTeam);
    assert.equal(rosterTeam.name, "证据组", "中性名团队确实不靠 name/charter 命中规划");
    assert.equal(rosterTeam.charter, "核查代码证据");

    // 真实 role-surface 协调器消费内存标记：Leader 的价值观上下文切换到 planner 4 条。
    const agent = host.ctx.get("agents").get("leader-neutral");
    const coordinator = createRoleSurfaceCoordinator({ ctx: host.ctx, engine, logger: () => {} });
    const receipt = coordinator.syncAgent(agent);
    assert.equal(receipt.ok, true, JSON.stringify(receipt));
    const valuesSpec = host.contexts("leader-neutral").contexts.get("agent-cluster:leader-values-baseline");
    assert.ok(valuesSpec, "Leader 应有价值观 context");
    assert.equal(valuesSpec.text({}), valuesRoleBlock("planner"), "规划交办后 Leader 走 planner 4 条");
    assert.ok(host.contexts("leader-neutral").contexts.has("agent-cluster:standing-rules"));
    coordinator.dispose();

    // 同一团队随后交办非规划任务：内存标记清除，Leader 回到 leader 5 条（不产生持久化字段）。
    engine.teamRoster.finishAssignment({
      teamId: team.id, assignmentId: started.assignment.id, state: "completed", summary: "ok", usage: null, at: engine.isoNow(),
    });
    const second = await engine.teamAssign({
      teamId: team.id, goal: "普通核查", doneWhen: "有证据",
    });
    assert.equal(second.ok, true, JSON.stringify(second));
    assert.equal(engine.isPlanningLeaderSession("leader-neutral"), false, "非规划交办应清除规划标记");
    const coordinator2 = createRoleSurfaceCoordinator({ ctx: host.ctx, engine, logger: () => {} });
    coordinator2.syncAgent(agent);
    const leaderText = host.contexts("leader-neutral").contexts.get("agent-cluster:leader-values-baseline").text({});
    assert.equal(leaderText, valuesRoleBlock("leader"), "非规划交办 Leader 回到 leader 5 条");
    coordinator2.dispose();
    assert.equal(JSON.stringify(engine.teamRoster.toJSON()).includes("planning"), false, "规划标记不得写入持久团队状态");
    engine.close?.();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
