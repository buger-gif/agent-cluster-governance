/**
 * 项目负责人原生会话里的真人指令：批准、验收、确认、回答与任务控制。
 *
 * 关键安全边界：只认宿主注入的 source.kind=user + rpcId 消息；请求体/agent
 * 自述身份、没有 rpcId 的消息、非负责人会话、多目标歧义都不得执行。
 */
import assert from "node:assert/strict";
import test from "node:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { makeEngine, makeRunner, withTempDir, baseRequest, waitFor } from "./fake-runner.mjs";
import { parseProjectOwnerConversationCommand } from "../lib/project-owner-conversation.js";
import { freezeBudget, createReceiptProjection, enterActivePhase } from "../lib/budget.js";

const OWNER = "sess-root";

function ownerMessage(text, id) {
  return {
    id,
    role: "user",
    content: [{ type: "text", text }],
    source: { kind: "user", rpcId: `rpc-${id}` },
  };
}

function craftedCampaign(workspaceId, id, over = {}) {
  const at = "2026-01-01T00:00:00.000Z";
  return {
    id,
    objective: `会话指令夹具 ${id}`,
    status: "running",
    createdAt: at,
    updatedAt: at,
    workspaceId,
    supervisor: { sessionId: OWNER, name: "项目负责人" },
    owner: { sessionId: OWNER, name: "项目负责人" },
    singleInterface: { sessionId: OWNER },
    nodes: [],
    units: [],
    reports: [],
    approvals: [],
    questions: [],
    events: [],
    plan: { revision: 1 },
    policy: {},
    policyVersion: "pv-conversation-test",
    executionRevision: "exec-conversation-test",
    constraintRevision: "cr_0123456789abcdef",
    constraintState: { revision: "cr_0123456789abcdef", hash: "hash-conversation-test", active: [], history: [] },
    taskSpec: { writeMode: "readOnly", risk: "r2" },
    ...over,
  };
}

function saveCampaign(engine, campaign) {
  engine.store.saveCampaign(campaign, "campaign.created", {});
  return campaign;
}

async function makeConversationEnv(t, runner = makeRunner()) {
  const ws = withTempDir("ac-conv-ws-");
  const state = withTempDir("ac-conv-state-");
  runner.tracker = { snapshot: () => ({ usage: { known: true, input: 0, output: 0, cached: 0 } }) };
  const { engine } = makeEngine(state.dir, runner);
  await engine.init();
  const claimed = engine.claimProjectOwner({ workspaceId: ws.dir, sessionId: OWNER, agentName: "会话负责人" });
  assert.equal(claimed.ok, true, JSON.stringify(claimed));
  t.after(() => { engine.disposed = true; ws.cleanup(); state.cleanup(); });
  return { engine, wsDir: ws.dir, stateDir: state.dir };
}

async function startGated(env, { objective = "会话批准流程", items = ["读取 a"], gates = ["high_risk", "project_final"] } = {}) {
  const started = await env.engine.startCampaign(baseRequest({
    objective,
    workspacePath: env.wsDir,
    plan: {
      units: items.map((item) => ({ title: item.slice(0, 20), prompt: item })),
      verify: true, maxFixRounds: 0, topology: "mapReduce", verifyPrompt: "逐项核对证据",
    },
    taskEntry: {
      config: "batch", mode: "gated", gates: [...gates], queue: true, items: [...items],
      doneWhen: "每项证据可回读", boundary: {},
    },
  }));
  assert.equal(started.ok, true, JSON.stringify(started.errors));
  return started.campaign.id;
}

function deliverWithFile(engine, taskId, workspacePath) {
  const claim = engine.queueNext({ taskId, sessionId: OWNER, workspacePath });
  assert.equal(claim.ok, true, JSON.stringify(claim));
  mkdirSync(claim.outputDir, { recursive: true });
  const file = join(claim.outputDir, "result.txt");
  writeFileSync(file, "result\n");
  const done = engine.queueComplete({
    taskId, sessionId: OWNER, claimId: claim.claimId, outcome: "delivered",
    summary: "完成", evidence: ["file:result.txt"], changedFiles: [file],
  });
  assert.equal(done.ok, true, JSON.stringify(done));
}

test("会话指令解析：完整命令可识别，普通长句与误触不匹配", () => {
  const cases = [
    ["批准", { action: "approve", target: null }],
    ["批准 high_risk", { action: "approve", target: "high_risk" }],
    ["调整范围 c-1 只读核验", { action: "approve_scope", target: "c-1", text: "只读核验" }],
    ["请批准", null],
    ["批准，继续吧", null],
    ["确认收到", { action: "ack_report", target: null }],
    ["已读 rep-1", { action: "ack_report", target: "rep-1" }],
    ["回答 批准", { action: "answer", target: null, answer: "批准" }],
    ["选择 q-abcdef01 批准", { action: "answer", target: "q-abcdef01", answer: "批准" }],
    ["回答 q-abcdef01", null],
    ["验收通过", { action: "accept_delivery", target: null }],
    ["通过验收 c-1", { action: "accept_delivery", target: "c-1" }],
    ["拒收 c-1 证据不足", { action: "reject_delivery", raw: "c-1 证据不足" }],
    ["验收不通过", { action: "reject_delivery", raw: "" }],
    ["暂停", { action: "pause", raw: "" }],
    ["恢复任务 c-1", { action: "resume_campaign", raw: "c-1" }],
    ["取消 c-1 不做了", { action: "cancel", raw: "c-1 不做了" }],
    ["放弃任务 c-1 不做了", { action: "abandon", raw: "c-1 不做了" }],
    ["解档 c-1", { action: "unarchive", raw: "c-1" }],
    ["新增约束 c-1 不要改测试", { action: "add_constraint", target: "c-1", text: "不要改测试" }],
    ["调整预算 c-1 token=5000 墙钟=10m", { action: "adjust_budget", target: "c-1", fields: { maxTotalTokens: 5000, maxWallMs: 600000 } }],
    ["全局并行度 8", { action: "capacity", effectiveK: 8 }],
    ["项目并行度 ws-1 3", { action: "project_parallelism", workspaceId: "ws-1", limit: 3 }],
    ["模型强度 deepseek/deepseek-chat 2", { action: "model_tier", target: "deepseek/deepseek-chat", tier: 2 }],
    ["恢复默认价值观", { action: "reset_values" }],
    ["拒绝 ch_0123456789abcdef", { action: "reject_challenge", target: "ch_0123456789abcdef" }],
    ["今天天气怎么样", null],
  ];
  for (const [text, expected] of cases) {
    assert.deepEqual(parseProjectOwnerConversationCommand(text), expected, text);
  }
});

test("真实流程：high_risk 与 project_final 都在负责人会话里口述批准，无需 UI 面板", async (t) => {
  const env = await makeConversationEnv(t);
  const taskId = await startGated(env);
  let campaign = env.engine.store.getCampaign(taskId);
  assert.equal(campaign.status, "awaiting-human");
  assert.ok(campaign.approvals.some((item) => item.state === "pending" && item.gate === "high_risk"));
  const denied = env.engine.queueNext({ taskId, sessionId: OWNER, workspacePath: env.wsDir });
  assert.equal(denied.code, "QUEUE_HUMAN_GATE_PENDING");

  const high = await env.engine.handleProjectOwnerInbound({
    sessionId: OWNER, message: ownerMessage("批准 high_risk", "m-high-risk"),
  });
  assert.equal(high.handled, true);
  assert.equal(high.ok, true, JSON.stringify(high));
  assert.equal(high.via, "conversation");
  assert.equal(high.messageId, "m-high-risk");
  campaign = env.engine.store.getCampaign(taskId);
  assert.ok(campaign.approvals.some((item) => item.state === "grant"
    && (item.gate === "high_risk" || item.action === "gate.high_risk")
    && item.via === "conversation" && item.messageId === "m-high-risk"));
  const request = campaign.approvals.find((item) => (item.gate === "high_risk" || item.action === "gate.high_risk")
    && item.state === "granted");
  assert.equal(request?.decidedVia, "conversation");
  assert.equal(request?.decidedMessageId, "m-high-risk");
  const grant = campaign.approvals.find((item) => item.state === "grant"
    && (item.gate === "high_risk" || item.action === "gate.high_risk"));
  assert.equal(grant.approverKind, "human");
  assert.equal(grant.approver, "human:message:m-high-risk");

  deliverWithFile(env.engine, taskId, env.wsDir);
  await env.engine.waitForQueueVerifications(taskId);
  await waitFor(() => {
    const current = env.engine.store.getCampaign(taskId);
    return current.status === "awaiting-human"
      && current.approvals.some((item) => item.state === "pending" && item.gate === "project_final");
  }, { label: "等待 project_final 会话关口" });

  const finalPending = env.engine.store.getCampaign(taskId);
  assert.equal(finalPending.status, "awaiting-human");
  const final = await env.engine.handleProjectOwnerInbound({
    sessionId: OWNER, message: ownerMessage("批准 project_final", "m-project-final"),
  });
  assert.equal(final.handled, true);
  assert.equal(final.ok, true, JSON.stringify(final));
  assert.equal(final.via, "conversation");
  await waitFor(() => env.engine.store.getCampaign(taskId).status === "completed", { label: "口述批准后工作池自动收口" });
  const done = env.engine.store.getCampaign(taskId);
  assert.equal(done.humanApproved, true);
  assert.deepEqual(done.mission, { ok: true, missing: [] });
  assert.ok(done.approvals.some((item) => (item.gate === "project_final" || item.action === "gate.project_final")
    && item.state === "grant"
    && item.messageId === "m-project-final"));
  assert.ok(env.engine.store.listEntries(taskId).some((entry) => (
    entry.kind === "approval.granted" && entry.payload?.via === "conversation"
    && entry.payload?.messageId === "m-project-final"
  )));
});

test("调整范围：会话口述「调整范围 <任务ID> <范围>」批准并写入范围与审计", async (t) => {
  const env = await makeConversationEnv(t);
  const taskId = await startGated(env, { objective: "调整范围测试", gates: ["high_risk"] });
  const result = await env.engine.handleProjectOwnerInbound({
    sessionId: OWNER, message: ownerMessage(`调整范围 ${taskId} 只读核验证据`, "m-scope"),
  });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.gate, "high_risk");
  const campaign = env.engine.store.getCampaign(taskId);
  const grant = campaign.approvals.find((item) => item.state === "grant"
    && (item.gate === "high_risk" || item.action === "gate.high_risk"));
  assert.equal(grant.scope, "只读核验证据");
  assert.equal(grant.scopeAdjusted, true);
  assert.equal(grant.messageId, "m-scope");
});

test("多目标不误批：存在两个待批任务时，无目标「批准」和仅 gate 名都拒绝，带 taskId 才执行", async (t) => {
  const env = await makeConversationEnv(t);
  const first = await startGated(env, { objective: "待批任务一", gates: ["high_risk"] });
  const second = await startGated(env, { objective: "待批任务二", gates: ["high_risk"] });
  const pendingCount = () => env.engine.store.listCampaigns()
    .flatMap((row) => env.engine.store.getCampaign(row.id)?.approvals || [])
    .filter((a) => a.state === "pending" && a.gate === "high_risk").length;
  assert.equal(pendingCount(), 2);

  const ambiguous = await env.engine.handleProjectOwnerInbound({
    sessionId: OWNER, message: ownerMessage("批准", "m-ambiguous"),
  });
  assert.equal(ambiguous.handled, true);
  assert.equal(ambiguous.ok, false);
  assert.equal(ambiguous.code, "target_ambiguous");
  assert.equal(pendingCount(), 2, "歧义时不得批准任何一个");

  const gateOnly = await env.engine.handleProjectOwnerInbound({
    sessionId: OWNER, message: ownerMessage("批准 high_risk", "m-gate-only"),
  });
  assert.equal(gateOnly.ok, false);
  assert.equal(gateOnly.code, "target_ambiguous");
  assert.equal(pendingCount(), 2);

  const targeted = await env.engine.handleProjectOwnerInbound({
    sessionId: OWNER, message: ownerMessage(`批准 ${first}`, "m-targeted"),
  });
  assert.equal(targeted.ok, true, JSON.stringify(targeted));
  assert.equal(env.engine.humanGateGranted(env.engine.store.getCampaign(first), "high_risk"), true);
  assert.equal(env.engine.humanGateGranted(env.engine.store.getCampaign(second), "high_risk"), false);
  assert.equal(pendingCount(), 1);
});

test("排队消息：inserted 阶段不执行；编辑后 claimed 只按最终文本执行一次；同 id 重放无效", async (t) => {
  const env = await makeConversationEnv(t);
  const first = await startGated(env, { objective: "排队审批一", gates: ["high_risk"] });
  const second = await startGated(env, { objective: "排队审批二", gates: ["high_risk"] });
  const granted = (id) => env.engine.humanGateGranted(env.engine.store.getCampaign(id), "high_risk");

  // 插入阶段消息仍可被编辑/删除：不得提前批准。
  const inserted = await env.engine.handleProjectOwnerInbound({
    sessionId: OWNER, phase: "inserted", message: ownerMessage(`批准 ${first}`, "m-edit"),
  });
  assert.equal(inserted.handled, false);
  assert.equal(inserted.reason, "awaiting_claimed");
  assert.equal(granted(first), false);
  assert.equal(granted(second), false);

  // 排队期间编辑为另一个目标；真正被领取后只按最终文本执行。
  const claimed = await env.engine.handleProjectOwnerInbound({
    sessionId: OWNER, phase: "claimed", message: ownerMessage(`批准 ${second}`, "m-edit"),
  });
  assert.equal(claimed.ok, true, JSON.stringify(claimed));
  assert.equal(granted(first), false, "编辑前文本不得生效");
  assert.equal(granted(second), true, "只执行 claimed 时的最终文本");

  // 同一 messageId 再次出现（重放/误重插）即使仍指另一待批任务也不得执行。
  const replay = await env.engine.handleProjectOwnerInbound({
    sessionId: OWNER, phase: "claimed", message: ownerMessage(`批准 ${first}`, "m-edit"),
  });
  assert.equal(replay.handled, false);
  assert.equal(replay.code, "duplicate_message");
  assert.equal(granted(first), false);
});

test("紧急停机令：inserted 立即生效，claimed 重放不重复记停机账", async (t) => {
  const env = await makeConversationEnv(t);
  const message = ownerMessage("停", "m-stop-inserted");
  const inserted = await env.engine.handleProjectOwnerInbound({
    sessionId: OWNER, phase: "inserted", message,
  });
  assert.equal(inserted.ok, true, JSON.stringify(inserted));
  assert.equal(env.engine.isProjectOwnerStoodDown(OWNER), true);
  const before = env.engine.ledger().filter((entry) => entry.kind === "project_owner.standdown").length;
  const claimed = await env.engine.handleProjectOwnerInbound({
    sessionId: OWNER, phase: "claimed", message,
  });
  assert.equal(claimed.handled, false);
  assert.equal(claimed.code, "duplicate_message");
  assert.equal(env.engine.ledger().filter((entry) => entry.kind === "project_owner.standdown").length, before);

  const resumed = await env.engine.handleProjectOwnerInbound({
    sessionId: OWNER, phase: "inserted", message: ownerMessage("恢复", "m-resume-inserted"),
  });
  assert.equal(resumed.ok, true, JSON.stringify(resumed));
  assert.equal(env.engine.isProjectOwnerStoodDown(OWNER), false);
});

test("身份边界：agent 消息、缺 rpcId、非负责人会话、伪造 actor 都不能批准；普通长句不误触", async (t) => {
  const env = await makeConversationEnv(t);
  const taskId = await startGated(env, { objective: "身份边界", gates: ["high_risk"] });
  const pending = () => env.engine.store.getCampaign(taskId).approvals
    .filter((item) => item.state === "pending" && item.gate === "high_risk").length;

  const agent = await env.engine.handleProjectOwnerInbound({
    sessionId: OWNER, message: { ...ownerMessage("批准", "m-agent"), source: { kind: "agent", rpcId: "rpc-agent" } },
  });
  assert.equal(agent.handled, false);
  assert.equal(pending(), 1, "agent 消息不能批准");

  const noRpc = await env.engine.handleProjectOwnerInbound({
    sessionId: OWNER, message: { ...ownerMessage("批准", "m-norpc"), source: { kind: "user" } },
  });
  assert.equal(noRpc.handled, false);
  assert.equal(pending(), 1, "缺 rpcId 的 user 消息不能批准");

  const other = await env.engine.handleProjectOwnerInbound({
    sessionId: "sess-not-owner", message: ownerMessage("批准", "m-other"),
  });
  assert.equal(other.handled, false);
  assert.equal(pending(), 1);

  const longSentence = await env.engine.handleProjectOwnerInbound({
    sessionId: OWNER, message: ownerMessage("现在能批准了吗？先别批", "m-long"),
  });
  assert.equal(longSentence.handled, false);
  assert.equal(pending(), 1);

  const fake = { kind: "human", origin: "conversation", trust: "unverified", principalId: "human:message:forged" };
  const forged = await env.engine.approve(taskId, { actor: fake });
  assert.equal(forged.ok, false);
  assert.equal(forged.code, "human_grant_required");
  assert.equal(pending(), 1, "普通对象伪造的会话 actor 不能批准");

  const wrongTarget = await env.engine.handleProjectOwnerInbound({
    sessionId: OWNER, message: ownerMessage("批准 c-not-exist", "m-wrong-target"),
  });
  assert.equal(wrongTarget.ok, false);
  assert.equal(wrongTarget.code, "target_not_found");
  assert.equal(pending(), 1);

  const approved = await env.engine.handleProjectOwnerInbound({
    sessionId: OWNER, message: ownerMessage("批准", "m-real"),
  });
  assert.equal(approved.ok, true, JSON.stringify(approved));
  assert.equal(env.engine.humanGateGranted(env.engine.store.getCampaign(taskId), "high_risk"), true);
  const ledgerCount = env.engine.store.listEntries(taskId).filter((entry) => entry.kind === "approval.granted").length;
  // 重放时故意出现一个新的待批任务；同一消息 id 不得再次被解释为批准。
  const another = await startGated(env, { objective: "重放时的新待批", gates: ["high_risk"] });
  const replay = await env.engine.handleProjectOwnerInbound({
    sessionId: OWNER, message: ownerMessage("批准", "m-real"),
  });
  assert.equal(replay.handled, false);
  assert.equal(replay.code, "duplicate_message");
  assert.equal(replay.ok, false, "同一消息重复执行不得重复批准");
  assert.equal(env.engine.store.listEntries(taskId).filter((entry) => entry.kind === "approval.granted").length, ledgerCount);
  assert.equal(env.engine.humanGateGranted(env.engine.store.getCampaign(another), "high_risk"), false);
});

test("非批准类人工交互：回答待决问题、确认汇报、验收通过、拒收都可在会话口述", async (t) => {
  const env = await makeConversationEnv(t);
  env.engine.schedule = () => {};
  const campaign = craftedCampaign(env.wsDir, "c-conv-decisions", {
    status: "awaiting-human",
    nodes: [{ id: "u1", kind: "unit", status: "deferred", deferred: true }],
    units: [{ id: "u1", status: "deferred" }],
  });
  saveCampaign(env.engine, campaign);
  const asked = env.engine.ask(campaign.id, {
    text: "是否放行延期工作？",
    options: [
      { id: "approve", label: "批准", effect: "approve" },
      { id: "abandon", label: "放弃", effect: "abandon" },
    ],
    reversible: false, deferral: true, deferredTargets: ["u1"],
  });
  assert.equal(asked.ok, true);
  const questionId = asked.question.id;
  const report = env.engine.store.getCampaign(campaign.id).reports.find((item) => item.questionId === questionId);
  assert.ok(report, "问题应生成待确认汇报");

  const answered = await env.engine.handleProjectOwnerInbound({
    sessionId: OWNER, message: ownerMessage("回答 批准", "m-answer"),
  });
  assert.equal(answered.ok, true, JSON.stringify(answered));
  assert.equal(answered.effect, "approve");
  let after = env.engine.store.getCampaign(campaign.id);
  const question = after.questions.find((item) => item.id === questionId);
  assert.equal(question.state, "answered");
  assert.equal(question.answeredBy, "human:message:m-answer");
  assert.equal(after.nodes.find((node) => node.id === "u1").status, "pending");
  assert.equal(after.humanApproved, true);
  assert.ok(after.approvals.some((item) => item.state === "grant" && item.messageId === "m-answer"
    && item.approver === "human:message:m-answer"));

  const acked = await env.engine.handleProjectOwnerInbound({
    sessionId: OWNER, message: ownerMessage(`确认收到 ${report.id}`, "m-ack"),
  });
  assert.equal(acked.ok, true, JSON.stringify(acked));
  after = env.engine.store.getCampaign(campaign.id);
  const ackedReport = after.reports.find((item) => item.id === report.id);
  assert.equal(ackedReport.ackState, "acked");
  assert.equal(ackedReport.ackBy, "human:message:m-ack");
  assert.equal(ackedReport.ackMessageId, "m-ack");
  assert.equal(ackedReport.ackVia, "conversation");

  // 验收/拒收走 delivered 链。
  for (const [id, label] of [["c-conv-accept", "验收通过"], ["c-conv-reject", "拒收"]]) {
    const at = "2026-01-02T00:00:00.000Z";
    saveCampaign(env.engine, craftedCampaign(env.wsDir, id, {
      status: "completed", completedAt: at, finalizedAt: at,
      finalized: { at, status: "completed", executionRevision: null, residuals: [] },
    }));
    const delivered = env.engine.deliver(id, { by: "projectOwner" });
    assert.equal(delivered.ok, true, JSON.stringify(delivered));
  }
  const accepted = await env.engine.handleProjectOwnerInbound({
    sessionId: OWNER, message: ownerMessage("验收通过 c-conv-accept", "m-accept"),
  });
  assert.equal(accepted.ok, true, JSON.stringify(accepted));
  let acceptedCampaign = env.engine.store.getCampaign("c-conv-accept");
  assert.equal(acceptedCampaign.delivery.state, "accepted");
  assert.equal(acceptedCampaign.delivery.acceptedBy, "human:message:m-accept");
  assert.equal(acceptedCampaign.delivery.acceptedMessageId, "m-accept");
  assert.equal(acceptedCampaign.status, "completed");

  const rejected = await env.engine.handleProjectOwnerInbound({
    sessionId: OWNER, message: ownerMessage("拒收 c-conv-reject 证据不足", "m-reject"),
  });
  assert.equal(rejected.ok, true, JSON.stringify(rejected));
  const rejectedCampaign = env.engine.store.getCampaign("c-conv-reject");
  assert.equal(rejectedCampaign.delivery.state, "rejected");
  assert.equal(rejectedCampaign.delivery.rejectedBy, "human:message:m-reject");
  assert.equal(rejectedCampaign.delivery.rejectionReason, "证据不足");
  assert.equal(rejectedCampaign.correction.reason, "证据不足");
  assert.ok((rejectedCampaign.plan.revision || 0) > 1);
});

test("任务控制与配置：暂停/恢复/取消/放弃归档/约束/全局并行度都可用会话指令完成", async (t) => {
  const env = await makeConversationEnv(t);
  env.engine.schedule = () => {};
  for (const id of ["c-conv-pause", "c-conv-cancel", "c-conv-abandon", "c-conv-constraint"]) {
    saveCampaign(env.engine, craftedCampaign(env.wsDir, id));
  }

  const paused = await env.engine.handleProjectOwnerInbound({
    sessionId: OWNER, message: ownerMessage("暂停 c-conv-pause", "m-pause"),
  });
  assert.equal(paused.ok, true, JSON.stringify(paused));
  assert.equal(env.engine.store.getCampaign("c-conv-pause").status, "paused");

  const resumed = await env.engine.handleProjectOwnerInbound({
    sessionId: OWNER, message: ownerMessage("恢复任务 c-conv-pause", "m-resume"),
  });
  assert.equal(resumed.ok, true, JSON.stringify(resumed));
  assert.ok(["planned", "running"].includes(env.engine.store.getCampaign("c-conv-pause").status));

  const cancelled = await env.engine.handleProjectOwnerInbound({
    sessionId: OWNER, message: ownerMessage("取消 c-conv-cancel 不做了", "m-cancel"),
  });
  assert.equal(cancelled.ok, true, JSON.stringify(cancelled));
  const cancelledCampaign = env.engine.store.getCampaign("c-conv-cancel");
  assert.equal(cancelledCampaign.status, "cancelled");
  assert.equal(cancelledCampaign.cancelReason, "不做了");

  const abandoned = await env.engine.handleProjectOwnerInbound({
    sessionId: OWNER, message: ownerMessage("放弃任务 c-conv-abandon 不做了", "m-abandon"),
  });
  assert.equal(abandoned.ok, true, JSON.stringify(abandoned));
  const abandonedCampaign = env.engine.store.getCampaign("c-conv-abandon");
  assert.equal(abandonedCampaign.status, "cancelled");
  assert.ok(abandonedCampaign.archived?.at, "放弃任务应同时归档");

  const constraint = await env.engine.handleProjectOwnerInbound({
    sessionId: OWNER, message: ownerMessage("新增约束 c-conv-constraint 不要改测试", "m-constraint"),
  });
  assert.equal(constraint.ok, true, JSON.stringify(constraint));
  const constrained = env.engine.store.getCampaign("c-conv-constraint");
  assert.ok((constrained.constraintState?.active || constrained.constraints || [])
    .some((item) => (typeof item === "string" ? item : item.text) === "不要改测试"));

  const capacity = await env.engine.handleProjectOwnerInbound({
    sessionId: OWNER, message: ownerMessage("全局并行度 7", "m-capacity"),
  });
  assert.equal(capacity.ok, true, JSON.stringify(capacity));
  assert.equal(env.engine.capacityOverrideK, 7);
});

test("会话指令补齐控制：重试、归档/解档、预算调整和模型强度都走真人消息鉴权", async (t) => {
  const env = await makeConversationEnv(t);
  env.engine.schedule = () => {};

  saveCampaign(env.engine, craftedCampaign(env.wsDir, "c-conv-retry", {
    nodes: [{ id: "u1", kind: "unit", status: "failed", attempts: 1, error: "boom" }],
    units: [{ id: "u1", status: "failed" }],
  }));
  const retried = await env.engine.handleProjectOwnerInbound({
    sessionId: OWNER, message: ownerMessage("重试 c-conv-retry", "m-retry"),
  });
  assert.equal(retried.ok, true, JSON.stringify(retried));
  assert.equal(env.engine.store.getCampaign("c-conv-retry").nodes.find((node) => node.id === "u1").status, "pending");

  saveCampaign(env.engine, craftedCampaign(env.wsDir, "c-conv-archive", {
    status: "completed", completedAt: "2026-01-02T00:00:00.000Z", finalizedAt: "2026-01-02T00:00:00.000Z",
    finalized: { at: "2026-01-02T00:00:00.000Z", status: "completed", executionRevision: null, residuals: [] },
  }));
  const archived = await env.engine.handleProjectOwnerInbound({
    sessionId: OWNER, message: ownerMessage("归档 c-conv-archive 已完成", "m-archive"),
  });
  assert.equal(archived.ok, true, JSON.stringify(archived));
  assert.ok(env.engine.store.getCampaign("c-conv-archive").archived?.at);
  const unarchived = await env.engine.handleProjectOwnerInbound({
    sessionId: OWNER, message: ownerMessage("解档 c-conv-archive 需要复查", "m-unarchive"),
  });
  assert.equal(unarchived.ok, true, JSON.stringify(unarchived));
  assert.equal(env.engine.store.getCampaign("c-conv-archive").archived, undefined);

  const frozenAt = "2026-01-01T00:00:00.000Z";
  const budgetCampaign = craftedCampaign(env.wsDir, "c-conv-budget", {
    receipts: createReceiptProjection(),
    budget: { ...freezeBudget([{}], { maxTotalTokens: 1000, maxWallMs: 120000 }).budget, source: "explicit", frozenAt },
  });
  enterActivePhase(budgetCampaign.budget, Date.now(), Date.now());
  env.engine.clockStarted = true;
  saveCampaign(env.engine, budgetCampaign);
  const budget = await env.engine.handleProjectOwnerInbound({
    sessionId: OWNER, message: ownerMessage("调整预算 c-conv-budget token=5000 墙钟=600", "m-budget"),
  });
  assert.equal(budget.ok, true, JSON.stringify(budget));
  const afterBudget = env.engine.store.getCampaign("c-conv-budget");
  assert.equal(afterBudget.budget.maxTotalTokens, 5000);
  assert.equal(afterBudget.budget.maxWallMs, 600000);
  assert.equal(budget.actorKind, "human");
  assert.equal(budget.principalId, "human:message:m-budget");

  const tiered = await env.engine.handleProjectOwnerInbound({
    sessionId: OWNER, message: ownerMessage("模型强度 moonshot/kimi-k3 1", "m-model-tier"),
  });
  assert.equal(tiered.ok, true, JSON.stringify(tiered));
  assert.equal(env.engine.overrides.models["moonshot/kimi-k3"].tier, 1);
  const cleared = await env.engine.handleProjectOwnerInbound({
    sessionId: OWNER, message: ownerMessage("清除模型 moonshot/kimi-k3", "m-model-clear"),
  });
  assert.equal(cleared.ok, true, JSON.stringify(cleared));
  assert.equal(Object.prototype.hasOwnProperty.call(env.engine.overrides.models, "moonshot/kimi-k3"), false);
});
