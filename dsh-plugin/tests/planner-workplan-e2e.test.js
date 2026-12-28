/**
 * 0045 真实闭环：项目负责人 plan（规划交办带内联 JSON WorkPlan 模板，不拼整本手册）
 * → 规划 Leader 回复 WorkPlan → 持久登记 planId → start(planId) 启用
 * → Leader next/complete(delivered) → 插件自动派独立 verifier → verified 解锁 reduce → verified。
 * 使用真实 ClusterEngine + LedgerStore + TeamRegistry；只有宿主执行器是 fake-runner。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { appendFileSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { ClusterEngine } from "../lib/engine.js";
import { TeamRegistry } from "../lib/team.js";
import { LedgerStore } from "../lib/ledger.js";
import { createClusterTools } from "../lib/tools.js";
import { ManualStore } from "../lib/manuals.js";
import { makeRunner, MODEL_CATALOG } from "./fake-runner.mjs";

class FakeTracker {
  constructor() {
    this.usage = 100;
    this.text = "";
    this.seq = 0;
    this.waiters = [];
  }
  mark() { return { seq: this.seq, end: null }; }
  snapshot(sessionId, _x) {
    const text = this.text;
    return {
      text, allText: text,
      usage: { input: this.usage, output: this.usage, cached: 1 },
      usageRaw: { known: true, buckets: { uncachedInput: this.usage, cacheRead: 1, cacheWrite: 0, output: this.usage }, receiptCount: 1, knownCount: 1, unknownCount: 0 },
      usageReceipts: [], actualModel: { provider: "test", model: "m" },
      end: { seq: this.seq, reason: { kind: "completed" } },
    };
  }
  waitTurn(sessionId, baseline) {
    if (this.seq > (baseline?.seq || 0)) return Promise.resolve(this.snapshot(sessionId));
    return new Promise((resolve) => this.waiters.push(resolve));
  }
  clearTurnIfIdle() {}
  complete(text, usage) {
    this.seq += 1;
    this.text = text;
    if (usage !== undefined) this.usage = usage;
    const out = this.snapshot("planner-leader");
    for (const waiter of this.waiters.splice(0)) waiter(out);
  }
}

async function waitFor(label, fn, timeoutMs = 4000) {
  const started = Date.now();
  for (;;) {
    if (await fn()) return;
    if (Date.now() - started > timeoutMs) throw new Error(`waitFor timeout: ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

const sha256 = (text) => createHash("sha256").update(String(text), "utf8").digest("hex");

test("WorkPlan 真实闭环：plan（内联 WorkPlan 模板）→ WorkPlan 登记 → start(planId) → next/complete → 自动独立 verify → 解锁 reduce", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "agent-cluster-planner-e2e-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const ws = join(root, "ws");
  mkdirSync(ws, { recursive: true });
  const storeDir = join(root, "store");
  mkdirSync(storeDir, { recursive: true });

  const tracker = new FakeTracker();
  const runner = makeRunner({ hold: true });
  const teams = new TeamRegistry({ maxTeamSize: 8, cancelMember: async () => ({ canceled: true }) });
  runner.teams = teams;
  runner.tracker = tracker;
  runner.leadFollowUpPending = async () => ({ hold: false });
  runner.seedTeamDescendants = async () => ({ seeded: true, count: 0 });
  runner.reconcileTeamRoster = async () => ({ checked: false });

  const prompts = [];
  const hostModel = { provider: "deepseek-official", model: "deepseek-v4.1-flash" };
  const resolvedAgent = { session: { header: { cwd: ws } }, model: { current: () => hostModel } };
  const sessionController = {
    prompt: async (payload) => { prompts.push(payload); return { ok: true }; },
    resolveAgent: async () => ({ agent: resolvedAgent }),
  };
  const ctx = { get: (name) => (name === "sessionController" ? sessionController : null) };
  const store = new LedgerStore(storeDir);
  const manuals = new ManualStore({ dirs: [{ path: fileURLToPath(new URL("../skill/manuals", import.meta.url)), origin: "builtin" }] }).init();
  assert.deepEqual(manuals.errors, []);
  // 当前隔离实例的真实默认：目录中模型可用但没有任何人工 tier 标注（无 tiers/models.json 覆盖）。
  const unmarkedCatalog = MODEL_CATALOG.map(({ tier, ...model }) => ({ ...model, tier: null }));
  const engine = new ClusterEngine(ctx, { store, runner, manuals, config: { modelCatalog: unmarkedCatalog }, logger: () => {} });
  t.after(() => { try { engine.disposed = true; } catch { /* ignore */ } });
  await engine.init();

  const owner = { sessionId: "project-owner-1", agentName: "owner" };
  engine.projectOwners.ensurePrimary({ workspaceId: ws, sessionId: owner.sessionId, agentName: owner.agentName });

  const team = engine.teamRoster.hire({
    workspaceId: ws, workspacePath: ws, name: "规划组", charter: "把项目目标拆成可执行 WorkPlan", maxWorkers: 2,
    leaderSessionId: "planner-leader", leaderName: "规划组长", sponsorSessionId: owner.sessionId, at: engine.isoNow(),
  });
  assert.equal(engine.ensureTeamRuntime(team)?.leadSessionId, "planner-leader");
  engine.persistTeamState();

  const tools = createClusterTools({ engine });
  const taskTool = tools.find((item) => item.name === "cluster_task");
  assert.ok(taskTool, "cluster_task 工具已注册");
  const ownerExec = { agent: { sessionId: owner.sessionId, cwd: ws } };
  const leaderExec = { agent: { sessionId: "planner-leader", cwd: ws } };

  // 1) plan：交给规划团队；prompt 不再拼接 planner 手册全文，改为内联 JSON WorkPlan 模板。
  const goal = "交付可回读的模块与汇总";
  const doneWhen = "模块与汇总均由独立 verifier 复核通过";
  const planned = await taskTool.execute({ action: "plan", goal, doneWhen, boundary: { workerLimit: 1 }, teamId: team.id }, ownerExec);
  assert.equal(planned.ok, true, JSON.stringify(planned));
  assert.equal(planned.config, "plan");
  assert.ok(planned.taskId, "返回规划宿主 taskId");
  assert.equal(prompts.length, 1, "规划交办真实送达常驻 Leader 会话");
  assert.equal(prompts[0].sessionId, "planner-leader");
  const promptText = prompts[0].content.map((part) => part.text || "").join("\n");
  assert.match(promptText, /## 本次交付：WorkPlan/, "交办提示要求 Leader 交付 WorkPlan");
  assert.match(promptText, /"goal":"项目目标","doneWhen":"验收标准","items"/, "WorkPlan 模板带内联 JSON 关键字段");
  assert.match(promptText, /"id":"item-1"/, "WorkPlan item 模板字段在 prompt 中");
  assert.doesNotMatch(promptText, /## 角色手册/, "规划交办不再拼接整本 planner 手册");
  assert.doesNotMatch(promptText, /规划团队拆解手册/, "planner 手册正文不进入规划交办");
  assert.doesNotMatch(promptText, /不要调用 cluster_\*/, "planner 节点提示词不再含旧禁用话术");
  assert.match(promptText, /cluster_task/);

  const plannerPayload = engine.plannerManualPayload();
  assert.ok(plannerPayload.text.length > 500);
  assert.ok(!promptText.includes(plannerPayload.text), "规划交办不再把 planner 手册全文塞进 prompt");
  const ledgerAfterPlan = store.listEntries();
  const assignedEvent = ledgerAfterPlan.find((entry) => entry.kind === "team.assignment_started" && entry.payload?.manual);
  assert.ok(assignedEvent, "team.assignment_started 账本事件记录 planner 手册 hash");
  assert.equal(assignedEvent.payload.manual.role, "planner");
  assert.equal(assignedEvent.payload.manual.hash, sha256(plannerPayload.text));
  assert.equal(assignedEvent.payload.manual.manuals[0].id, "planner");
  assert.equal(assignedEvent.payload.manual.manuals[0].role, "planner");
  assert.ok(ledgerAfterPlan.some((entry) => entry.kind === "manual.attached"), "宿主登记 manual.attached");

  // 2) 规划 Leader 最终回复一个 json 代码块 WorkPlan → 插件解析/校验并登记。
  const replyPlan = {
    goal,
    doneWhen,
    items: [
      { id: "m1", goal: "实现模块 A", doneWhen: "src/a.txt 存在且写明模块 A 已完成", owner: team.id, kind: "map", dependsOn: [], boundary: { writeScope: ["src/"] } },
      { id: "r1", goal: "汇总模块 A", doneWhen: "dist/summary.txt 存在且回读模块 A 证据", owner: team.id, kind: "reduce", dependsOn: ["m1"], boundary: { writeScope: ["dist/"] } },
    ],
  };
  const reply = `规划完成，交付如下：\n\`\`\`json\n${JSON.stringify(replyPlan, null, 2)}\n\`\`\``;
  appendFileSync(join(storeDir, "team-reports.jsonl"), `${JSON.stringify({
    id: "team-report-planner-e2e-1", seq: 1, at: new Date().toISOString(),
    teamId: team.id, assignmentId: engine.teamRoster.get(team.id).assignments[0].id,
    kind: "completed", text: reply, evidence: ["runtime:planner-final-reply"], deliveryState: "delivered",
  })}\n`, { mode: 0o600 });
  tracker.complete(reply, 130);
  await waitFor("WorkPlan 登记", async () => {
    const listed = engine.listWorkPlans({ taskId: planned.taskId });
    return listed.ok && listed.count === 1;
  });
  const listed = engine.listWorkPlans({ taskId: planned.taskId });
  assert.equal(listed.count, 1);
  const planId = listed.plans[0].planId;
  assert.ok(planId);
  assert.deepEqual(listed.plans[0].items.map((item) => item.id), ["m1", "r1"]);
  await waitFor("assignment completed", async () => engine.teamRoster.get(team.id).assignments[0].state === "completed");
  assert.ok(store.listEntries().some((entry) => entry.kind === "team.plan_ingested" && entry.payload?.planId === planId), "账本记录 team.plan_ingested");
  const hostAfter = store.getCampaign(planned.taskId);
  assert.equal(hostAfter.manualAssignments?.[0]?.role, "planner");
  assert.equal(hostAfter.manualAssignments?.[0]?.hash, sha256(plannerPayload.text));

  // 3) start(planId) 启用同一个 planId 的执行工作池（不能手写 items）。
  const started = await taskTool.execute({ action: "start", planId }, ownerExec);
  assert.equal(started.ok, true, JSON.stringify(started));
  const taskId = started.taskId;
  assert.ok(taskId && taskId !== planned.taskId, "start(planId) 新建执行任务");
  const run = store.getCampaign(taskId);
  assert.ok(run?.workQueue, "执行任务带真实原生工作池");
  assert.equal(run.workQueue.planId, planId);
  assert.deepEqual(run.workQueue.order, ["m1", "r1"]);
  assert.deepEqual(run.hostModel, hostModel,
    "普通 start(planId) 固化宿主当前显式模型，零 tier 覆盖也能执行");
  assert.deepEqual(run.workQueue.items.r1.dependsOn, ["m1"]);
  const again = await taskTool.execute({ action: "start", planId }, ownerExec);
  assert.equal(again.ok, false);
  assert.equal(again.code, "PLAN_ALREADY_STARTED");
  assert.equal(again.taskId, taskId);

  // 4) next：领取 map m1；complete(delivered) 后插件自动派独立 verifier（不是显式 queueVerify）。
  const first = await taskTool.execute({ action: "next", taskId }, leaderExec);
  assert.equal(first.ok, true, JSON.stringify(first));
  assert.equal(first.itemId, "m1");
  assert.ok(first.claimId && first.outputDir);
  mkdirSync(join(first.outputDir, "src"), { recursive: true });
  const moduleFile = join(first.outputDir, "src/a.txt");
  writeFileSync(moduleFile, "module A done\n");
  const delivered = await taskTool.execute({
    action: "complete", taskId, claimId: first.claimId, result: "delivered",
    summary: "模块 A 完成", evidence: ["file:src/a.txt"], changedFiles: [moduleFile],
  }, leaderExec);
  assert.equal(delivered.ok, true, JSON.stringify(delivered));
  assert.equal(delivered.result, "delivered");
  assert.equal(delivered.verification?.state, "running", "complete(delivered) 自动派出独立 verifier");

  await waitFor("自动 verifier 已被真实执行", async () => runner.calls.some((call) => call.kind === "verify" && call.nodeId === delivered.verification.nodeId));
  const verifyCall = runner.calls.find((call) => call.kind === "verify");
  assert.equal(verifyCall.nodeId, delivered.verification.nodeId);
  assert.equal(verifyCall.modelSource, "host", "队列自动 verifier 同样沿用宿主显式模型");
  assert.equal(`${verifyCall.model?.provider}/${verifyCall.model?.model}`, "deepseek-official/deepseek-v4.1-flash");
  assert.equal(verifyCall.model?.tier, null, "不伪造 tier 标注");
  assert.match(verifyCall.prompt, /独立验收者/, "verifier 拿到独立复核提示词");
  assert.doesNotMatch(verifyCall.prompt, /手工 verify|ActionKey/);
  // verifier 还在执行：reduce 不得因 delivered 解锁。
  const held = await taskTool.execute({ action: "next", taskId }, leaderExec);
  assert.equal(held.ok, false);
  assert.equal(held.code, "QUEUE_HELD", JSON.stringify(held));
  assert.ok((held.held || []).some((entry) => (entry.reasons || []).some((reason) => reason.code === "DEPENDENCY_NOT_READY")), "reduce 因上游未 verified 被阻塞");

  runner.release();
  await engine.waitForQueueVerifications(taskId);
  await waitFor("m1 verified", async () => store.getCampaign(taskId).workQueue.items.m1.state === "verified");
  const verifiedCampaign = store.getCampaign(taskId);
  const m1 = verifiedCampaign.workQueue.items.m1;
  assert.equal(m1.state, "verified");
  assert.ok(m1.verification?.verifierSessionId, "verifier 会话记录在 workQueue item");
  assert.notEqual(m1.verification.verifierSessionId, "planner-leader", "verifier 与生产者不是同一执行实体");
  assert.equal(m1.verifiedBy, m1.verification.verifierSessionId);
  assert.ok(store.listEntries().some((entry) => entry.kind === "queue.verifier_dispatched" && entry.campaignId === taskId), "verifier 派发有账本回执");
  assert.ok(store.listEntries().some((entry) => entry.kind === "queue.item_verified" && entry.campaignId === taskId), "verified 有账本回执");

  // 5) verified 解锁 reduce：next 领取 r1 → complete(delivered) → 自动 verifier → verified。
  const second = await taskTool.execute({ action: "next", taskId }, leaderExec);
  assert.equal(second.ok, true, JSON.stringify(second));
  assert.equal(second.itemId, "r1");
  mkdirSync(join(second.outputDir, "dist"), { recursive: true });
  const summaryFile = join(second.outputDir, "dist/summary.txt");
  writeFileSync(summaryFile, "module A verified; summary done\n");
  const deliveredR = await taskTool.execute({
    action: "complete", taskId, claimId: second.claimId, result: "delivered",
    summary: "汇总完成", evidence: ["file:dist/summary.txt"], changedFiles: [summaryFile],
  }, leaderExec);
  assert.equal(deliveredR.ok, true, JSON.stringify(deliveredR));
  assert.equal(deliveredR.verification?.state, "running");
  await engine.waitForQueueVerifications(taskId);
  await waitFor("r1 verified", async () => store.getCampaign(taskId).workQueue.items.r1.state === "verified");
  const finalCampaign = store.getCampaign(taskId);
  assert.equal(finalCampaign.workQueue.items.r1.state, "verified");
  assert.equal(finalCampaign.workQueue.items.r1.verifiedBy, finalCampaign.workQueue.items.r1.verification.verifierSessionId);
  const verifyCalls = runner.calls.filter((call) => call.kind === "verify");
  assert.equal(verifyCalls.length, 2, "map 与 reduce 各由插件自动派一次独立 verifier");
  assert.notEqual(verifyCalls[0].nodeId, verifyCalls[1].nodeId);
  // 宿主 plan host 仍是规划记录，不被当成执行任务。
  assert.equal(hostAfter.status, "planned");
  // 账本仍可校验。
  assert.equal(store.verify().ok, true, "账本 hash 链保持完整");
});
