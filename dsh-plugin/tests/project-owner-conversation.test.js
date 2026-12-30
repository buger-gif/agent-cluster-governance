/**
 * 项目负责人 AI 人工动作（cluster_user_action）：模型理解用户意图后提交结构化
 * action/intent；engine 只核验当前回合确有宿主原生用户消息，并记录消息 id 与意图转述。
 *
 * 不再用关键字规则从人类文本自动触发动作；普通短词由模型结合上下文理解。
 */
import assert from "node:assert/strict";
import test from "node:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { makeEngine, makeRunner, withTempDir, baseRequest, waitFor } from "./fake-runner.mjs";
import { buildProjectOwnerUserAction, PROJECT_OWNER_USER_ACTION_NAMES } from "../lib/project-owner-conversation.js";
import { createPublicTools } from "../lib/public-surface.js";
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

/** 构造一个当前回合含真实用户消息的宿主 agent 夹具。 */
function currentTurnAgent({ message = null, turn = 1, ending = false, sessionId = OWNER, events = null } = {}) {
  const snapshot = events || [
    { type: "turn/start", data: { turn } },
    ...(message ? [{ type: "user/message", data: message }] : []),
    { type: "step/start", data: { turn, step: 1 } },
    ...(ending ? [{ type: "turn/end", data: { turn, reason: "completed" } }] : []),
  ];
  return { id: sessionId, sessionId, session: { id: sessionId, snapshotEvents: () => snapshot } };
}

async function runUserAction(env, args, { message = "同意", id = "m-action", turn = 1, ending = false, agent = null } = {}) {
  const caller = agent || currentTurnAgent({
    message: ownerMessage(message, id), turn, ending,
  });
  return env.engine.executeProjectOwnerUserAction({ agent: caller, args, toolCallId: `call-${id}` });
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

test("结构化动作构造：模型 action/target/intent 归一，参数缺失/类型错误拒绝", () => {
  assert.ok(PROJECT_OWNER_USER_ACTION_NAMES.includes("approve"));
  assert.ok(PROJECT_OWNER_USER_ACTION_NAMES.includes("project_parallelism"));
  assert.equal(PROJECT_OWNER_USER_ACTION_NAMES.includes("reject_challenge"), false, "变更单旧能力不再作为公开动作");
  const cases = [
    [{ action: "approve", intent: "同意", gate: "high_risk" }, { action: "approve", target: "high_risk", gate: "high_risk" }],
    [{ action: "approve", intent: "同意", taskId: "c-1", scope: "只读核验" }, { action: "approve_scope", target: "c-1", gate: null, text: "只读核验" }],
    [{ action: "approve_scope", intent: "只读", taskId: "c-1", scope: "只读核验" }, { action: "approve_scope", target: "c-1", gate: null, text: "只读核验" }],
    [{ action: "answer", intent: "回答", answer: "批准" }, { action: "answer", target: null, answer: "批准" }],
    [{ action: "answer", intent: "回答", questionId: "q-abcdef01", answer: "批准" }, { action: "answer", target: "q-abcdef01", answer: "批准" }],
    [{ action: "answer", intent: "回答", questionId: "q-abcdef01", effect: "approve" }, { action: "answer", target: "q-abcdef01", effect: "approve" }],
    [{ action: "answer", intent: "回答", optionId: "approve", answer: "同意" }, { action: "answer", target: null, optionId: "approve", answer: "同意" }],
    [{ action: "ack_report", intent: "已读", reportId: "rep-1" }, { action: "ack_report", target: "rep-1" }],
    [{ action: "accept_delivery", intent: "验收通过", taskId: "c-1" }, { action: "accept_delivery", target: "c-1" }],
    [{ action: "reject_delivery", intent: "拒收", taskId: "c-1", reason: "证据不足" }, { action: "reject_delivery", target: "c-1", reason: "证据不足" }],
    [{ action: "pause", intent: "暂停", taskId: "c-1" }, { action: "pause", target: "c-1" }],
    [{ action: "resume_campaign", intent: "恢复任务", taskId: "c-1" }, { action: "resume_campaign", target: "c-1" }],
    [{ action: "cancel", intent: "取消", taskId: "c-1", reason: "不做了" }, { action: "cancel", target: "c-1", reason: "不做了" }],
    [{ action: "retry", intent: "重试", taskId: "c-1" }, { action: "retry", target: "c-1" }],
    [{ action: "archive", intent: "归档", taskId: "c-1", reason: "已完成" }, { action: "archive", target: "c-1", reason: "已完成" }],
    [{ action: "unarchive", intent: "解档", taskId: "c-1", reason: "复查" }, { action: "unarchive", target: "c-1", reason: "复查" }],
    [{ action: "abandon", intent: "放弃", taskId: "c-1", reason: "不做" }, { action: "abandon", target: "c-1", reason: "不做" }],
    [{ action: "add_constraint", intent: "加约束", taskId: "c-1", text: "不要改测试" }, { action: "add_constraint", target: "c-1", text: "不要改测试" }],
    [{ action: "adjust_budget", intent: "加预算", taskId: "c-1", maxTotalTokens: 5000, maxWallMs: 600000 }, { action: "adjust_budget", target: "c-1", fields: { maxTotalTokens: 5000, maxWallMs: 600000 } }],
    [{ action: "adjust_budget", intent: "取消预算", maxTotalTokens: 0 }, { action: "adjust_budget", target: null, fields: { maxTotalTokens: null } }],
    [{ action: "capacity", intent: "并行度", effectiveK: 7 }, { action: "capacity", effectiveK: 7 }],
    [{ action: "project_parallelism", intent: "项目并行度", workspaceId: "ws-1", limit: 3 }, { action: "project_parallelism", workspaceId: "ws-1", limit: 3 }],
    [{ action: "model_tier", intent: "模型强度", model: "moonshot/kimi-k3", tier: 2 }, { action: "model_tier", target: "moonshot/kimi-k3", tier: 2 }],
    [{ action: "model_clear", intent: "清除模型", model: "moonshot/kimi-k3" }, { action: "model_clear", target: "moonshot/kimi-k3" }],
    [{ action: "reset_values", intent: "恢复默认价值观" }, { action: "reset_values" }],
    [{ action: "reset_rules", intent: "恢复默认规则" }, { action: "reset_rules" }],
    [
      { action: "revoke_project_owner", intent: "更任负责人", reason: "用户要求换人" },
      { action: "revoke_project_owner", workspaceId: null, sessionId: null, projectOwnerId: null, role: null, reason: "用户要求换人" },
    ],
    [
      { action: "revoke_project_owner", intent: "更任负责人", workspaceId: "ws-1", sessionId: "sess-old", role: "primary", reason: "用户要求换人" },
      { action: "revoke_project_owner", workspaceId: "ws-1", sessionId: "sess-old", projectOwnerId: null, role: "primary", reason: "用户要求换人" },
    ],
    [
      { action: "rebind_supervisor", intent: "接手任务", taskId: "c-1" },
      { action: "rebind_supervisor", target: "c-1", sessionId: null },
    ],
    [
      { action: "rebind_supervisor", intent: "换绑负责人", taskId: "c-1", sessionId: "sess-new", reason: "用户要求新负责人接手" },
      { action: "rebind_supervisor", target: "c-1", sessionId: "sess-new", reason: "用户要求新负责人接手" },
    ],
  ];
  for (const [input, expected] of cases) {
    const built = buildProjectOwnerUserAction(input);
    assert.equal(built.ok, true, JSON.stringify(built));
    assert.deepEqual(built.command, expected, JSON.stringify(input));
  }
  for (const bad of [
    [{ action: "approve" }, "intent_required"],
    [{ action: "unknown", intent: "x" }, "unsupported_user_action"],
    [{ action: "answer", intent: "x" }, "answer_required"],
    [{ action: "answer", intent: "x", effect: "maybe" }, "answer_effect_invalid"],
    [{ action: "approve_scope", intent: "x", scope: "只读" }, "target_required"],
    [{ action: "approve", intent: "x", taskId: 1 }, "taskId_invalid"],
    [{ action: "adjust_budget", intent: "x" }, "budget_fields_required"],
    [{ action: "capacity", intent: "x", effectiveK: 0 }, "effectiveK_invalid"],
    [{ action: "model_tier", intent: "x", model: "m", tier: 4 }, "tier_invalid"],
    [{ action: "revoke_project_owner", intent: "x" }, "reason_required"],
    [{ action: "revoke_project_owner", intent: "x", role: "other", reason: "换人" }, "role_invalid"],
    [{ action: "revoke_project_owner", intent: "x", taskId: "c-1", reason: "换人" }, "revoke_target_required"],
  ]) {
    const built = buildProjectOwnerUserAction(bad[0]);
    assert.equal(built.ok, false, JSON.stringify(bad[0]));
    assert.equal(built.code, bad[1], JSON.stringify(bad[0]));
  }
});

test("会话内撤销负责人：本人当前回合消息可撤销名册身份，错工作区与越权目标拒绝", async (t) => {
  const env = await makeConversationEnv(t);
  const noTurn = await runUserAction(env, {
    action: "revoke_project_owner", reason: "没有当前用户消息", intent: "无当前用户消息时不能撤销",
  }, { agent: currentTurnAgent({ message: null }) });
  assert.equal(noTurn.ok, false);
  assert.equal(noTurn.code, "human_turn_required");
  assert.equal(env.engine.projectOwners.findActiveBySession(OWNER).length, 1, "无当前真人消息不得改动名册");

  const denied = await runUserAction(env, {
    action: "revoke_project_owner", workspaceId: "ws-not-owned", reason: "用户要求换人", intent: "用户要求撤销负责人",
  }, { message: "撤销负责人", id: "m-revoke-wrong-ws" });
  assert.equal(denied.ok, false);
  assert.equal(denied.code, "owner_workspace_not_owned");
  assert.equal(denied.status, 403);
  assert.equal(env.engine.projectOwners.findActiveBySession(OWNER).length, 1, "错工作区不得改动名册");
  const misTargeted = await runUserAction(env, {
    action: "revoke_project_owner", taskId: "c-any", reason: "用户在说某个任务", intent: "不能把 taskId 当撤销目标",
  }, { message: "把那个任务的负责人撤掉", id: "m-revoke-taskid" });
  assert.equal(misTargeted.ok, false);
  assert.equal(misTargeted.code, "revoke_target_required");
  assert.equal(env.engine.projectOwners.findActiveBySession(OWNER).length, 1, "taskId 不能被静默当成撤销本人");

  const revoked = await runUserAction(env, {
    action: "revoke_project_owner", reason: "用户要求更任负责人", intent: "用户要求撤销当前负责人名册身份以便换人",
  }, { message: "撤销你的负责人身份，我要换人", id: "m-revoke-self" });
  assert.equal(revoked.ok, true, JSON.stringify(revoked));
  assert.equal(revoked.action, "revoke_project_owner");
  assert.equal(revoked.workspaceId, env.wsDir);
  assert.equal(revoked.revoked.sessionId, OWNER);
  assert.equal(revoked.revoked.state, "revoked");
  assert.match(revoked.text, /campaign\.supervisor/);
  assert.equal(env.engine.projectOwners.findActiveBySession(OWNER).length, 0);
  const ledger = env.engine.ledger();
  const record = ledger.find((entry) => entry.kind === "project_owner.revoked" && entry.payload?.sessionId === OWNER);
  assert.ok(record, "撤销须写 project_owner.revoked 账本");
  assert.equal(record.payload.reason, "用户要求更任负责人");
  const audit = ledger.find((entry) => entry.kind === "human_action.applied" && entry.payload?.action === "revoke_project_owner");
  assert.ok(audit, "撤销须写人类动作审计");
  assert.equal(audit.payload.messageId, "m-revoke-self");

  const again = await runUserAction(env, {
    action: "revoke_project_owner", reason: "再撤一次", intent: "再次撤销",
  }, { message: "再撤销一次", id: "m-revoke-again" });
  assert.equal(again.ok, false);
  assert.equal(again.code, "project_owner_only");
});

test("会话内撤销负责人：临时负责人不能撤销 primary，primary 可撤销临时条目", async (t) => {
  const env = await makeConversationEnv(t);
  const tempSession = "sess-temp-owner";
  const created = env.engine.projectOwners.createTemp({
    workspaceId: env.wsDir, sessionId: tempSession, scope: "duty", objective: "临时负责人", ttlMs: 3_600_000,
  });
  assert.equal(created.temp.sessionId, tempSession);
  const denied = await runUserAction(env, {
    action: "revoke_project_owner", sessionId: OWNER, role: "primary", reason: "越权撤销", intent: "临时负责人试图撤销 primary",
  }, {
    agent: currentTurnAgent({ sessionId: tempSession, message: ownerMessage("撤销 primary", "m-temp-revoke") }),
  });
  assert.equal(denied.ok, false);
  assert.equal(denied.code, "revoke_owner_not_allowed");
  assert.equal(denied.status, 403);
  assert.equal(env.engine.projectOwners.findActiveBySession(OWNER).length, 1);
  const revoked = await runUserAction(env, {
    action: "revoke_project_owner", sessionId: tempSession, role: "temp", reason: "用户要求撤掉临时负责人", intent: "用户要求清退临时负责人",
  }, { message: "撤掉临时负责人", id: "m-primary-revoke-temp" });
  assert.equal(revoked.ok, true, JSON.stringify(revoked));
  assert.equal(revoked.role, "temp");
  assert.equal(env.engine.projectOwners.findActiveBySession(tempSession).length, 0);
});

test("会话内换绑：在岗 primary 可把任务换绑给自己，先拒绝非在岗目标", async (t) => {
  const env = await makeConversationEnv(t);
  env.engine.ctx = {
    get(name) {
      if (name !== "agents") return null;
      return { get: (id) => (id === OWNER ? { name: "新负责人" } : null) };
    },
  };
  const taskId = "c-rebind-conversation";
  saveCampaign(env.engine, craftedCampaign(env.wsDir, taskId, {
    supervisor: { sessionId: "sess-old", name: "旧负责人" },
    owner: { sessionId: "sess-old", name: "旧负责人" },
    singleInterface: { sessionId: "sess-old" },
  }));
  const wrong = await runUserAction(env, {
    action: "rebind_supervisor", taskId, sessionId: "sess-not-primary", intent: "用户想让不在岗会话接手",
  }, { message: "把任务换给不在岗的会话", id: "m-rebind-wrong" });
  assert.equal(wrong.ok, false);
  assert.equal(wrong.code, "target_not_active_primary");
  assert.equal(wrong.status, 409);
  assert.equal(env.engine.store.getCampaign(taskId).supervisor.sessionId, "sess-old");

  const rebound = await runUserAction(env, {
    action: "rebind_supervisor", taskId, intent: "用户让当前在岗负责人接手任务",
  }, { message: "你接手这个任务", id: "m-rebind-self" });
  assert.equal(rebound.ok, true, JSON.stringify(rebound));
  assert.equal(rebound.action, "rebind_supervisor");
  assert.equal(rebound.campaignId, taskId);
  assert.equal(rebound.supervisor.sessionId, OWNER);
  assert.equal(rebound.previous.supervisor.sessionId, "sess-old");
  const campaign = env.engine.store.getCampaign(taskId);
  assert.equal(campaign.owner.sessionId, OWNER);
  assert.equal(campaign.singleInterface.sessionId, OWNER);
  assert.equal(campaign.supervisorHistory.length, 1);
  const audit = env.engine.ledger().find((entry) => entry.kind === "human_action.applied" && entry.payload?.action === "rebind_supervisor");
  assert.ok(audit);
  assert.equal(audit.payload.messageId, "m-rebind-self");
});

test("真实流程：模型理解会话意图后调用工具，high_risk 与 project_final 都无需 UI 面板", async (t) => {
  const env = await makeConversationEnv(t);
  const taskId = await startGated(env);
  let campaign = env.engine.store.getCampaign(taskId);
  assert.equal(campaign.status, "awaiting-human");
  assert.ok(campaign.approvals.some((item) => item.state === "pending" && item.gate === "high_risk"));
  const denied = env.engine.queueNext({ taskId, sessionId: OWNER, workspacePath: env.wsDir });
  assert.equal(denied.code, "QUEUE_HUMAN_GATE_PENDING");

  // 人类只说“行，按你说的办”，动作与 high_risk 目标由模型理解后提交。
  const high = await runUserAction(env, {
    action: "approve", gate: "high_risk", intent: "用户同意开始，批准 high_risk 关口",
  }, { message: "行，按你说的办", id: "m-high-risk" });
  assert.equal(high.ok, true, JSON.stringify(high));
  assert.equal(high.via, "agent_interpreted");
  assert.equal(high.humanMessageId, "m-high-risk");
  assert.equal(high.action, "approve");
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
  const final = await runUserAction(env, {
    action: "approve", gate: "project_final", intent: "用户说可以，批准最终交付",
  }, { message: "可以", id: "m-project-final", turn: 2 });
  assert.equal(final.ok, true, JSON.stringify(final));
  assert.equal(final.via, "agent_interpreted");
  await waitFor(() => env.engine.store.getCampaign(taskId).status === "completed", { label: "工具批准后工作池自动收口" });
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
  const audit = env.engine.ledger().filter((entry) => entry.kind === "human_action.applied");
  assert.ok(audit.some((entry) => entry.payload?.messageId === "m-high-risk"
    && entry.payload?.intent?.includes("用户同意开始")
    && entry.payload?.via === "agent_interpreted" && entry.payload?.appliedBy === OWNER));
  assert.ok(audit.some((entry) => entry.payload?.messageId === "m-project-final" && entry.payload?.ok === true));
});

test("去除文本自动执行：项目负责人原话本身不触发动作，只有模型工具调用才执行", async (t) => {
  const env = await makeConversationEnv(t);
  const taskId = await startGated(env, { objective: "无关键字自动执行", gates: ["high_risk"] });
  const granted = () => env.engine.humanGateGranted(env.engine.store.getCampaign(taskId), "high_risk");

  for (const phase of ["inserted", "claimed"]) {
    for (const text of ["同意", "批准 high_risk", "批准", "放行"]) {
      const result = await env.engine.handleProjectOwnerInbound({
        sessionId: OWNER, phase, message: ownerMessage(text, `m-${phase}-${text}`),
      });
      assert.equal(result.handled, false, `${phase}/${text}`);
      assert.equal(granted(), false, `${phase}/${text} 不得自动批准`);
    }
  }

  // 同一个人类消息仍可作为模型工具调用的授权证据；动作是模型自己给的。
  const ok = await runUserAction(env, {
    action: "approve", gate: "high_risk", intent: "用户同意批准 high_risk",
  }, { message: "放行", id: "m-ai-only" });
  assert.equal(ok.ok, true, JSON.stringify(ok));
  assert.equal(granted(), true);
});

test("调整范围：模型提交 approve_scope 后写入范围与审计", async (t) => {
  const env = await makeConversationEnv(t);
  const taskId = await startGated(env, { objective: "调整范围测试", gates: ["high_risk"] });
  const result = await runUserAction(env, {
    action: "approve_scope", taskId, scope: "只读核验证据", intent: "用户同意但限定只读核验证据",
  }, { message: "同意，但只看证据不要改代码", id: "m-scope" });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.gate, "high_risk");
  const campaign = env.engine.store.getCampaign(taskId);
  const grant = campaign.approvals.find((item) => item.state === "grant"
    && (item.gate === "high_risk" || item.action === "gate.high_risk"));
  assert.equal(grant.scope, "只读核验证据");
  assert.equal(grant.scopeAdjusted, true);
  assert.equal(grant.messageId, "m-scope");
});

test("多目标不误批：无目标或只给 gate 时模型收到歧义拒绝，带 taskId 才执行", async (t) => {
  const env = await makeConversationEnv(t);
  const first = await startGated(env, { objective: "待批任务一", gates: ["high_risk"] });
  const second = await startGated(env, { objective: "待批任务二", gates: ["high_risk"] });
  const pendingCount = () => env.engine.store.listCampaigns()
    .flatMap((row) => env.engine.store.getCampaign(row.id)?.approvals || [])
    .filter((a) => a.state === "pending" && a.gate === "high_risk").length;
  assert.equal(pendingCount(), 2);

  const ambiguous = await runUserAction(env, {
    action: "approve", intent: "用户说同意", taskId: undefined, gate: undefined,
  }, { message: "同意", id: "m-ambiguous" });
  assert.equal(ambiguous.ok, false);
  assert.equal(ambiguous.code, "target_ambiguous");
  assert.match(ambiguous.error, /target_ambiguous/);
  assert.equal(pendingCount(), 2, "歧义时不得批准任何一个");

  const gateOnly = await runUserAction(env, {
    action: "approve", gate: "high_risk", intent: "用户说批准 high_risk",
  }, { message: "批 high_risk", id: "m-gate-only" });
  assert.equal(gateOnly.ok, false);
  assert.equal(gateOnly.code, "target_ambiguous");
  assert.equal(pendingCount(), 2);

  const targeted = await runUserAction(env, {
    action: "approve", taskId: first, gate: "high_risk", intent: `用户指定批准任务 ${first}`,
  }, { message: `把 ${first} 批了`, id: "m-targeted" });
  assert.equal(targeted.ok, true, JSON.stringify(targeted));
  assert.equal(env.engine.humanGateGranted(env.engine.store.getCampaign(first), "high_risk"), true);
  assert.equal(env.engine.humanGateGranted(env.engine.store.getCampaign(second), "high_risk"), false);
  assert.equal(pendingCount(), 1);
  assert.ok(env.engine.ledger().some((entry) => entry.kind === "human_action.rejected"
    && entry.payload?.messageId === "m-ambiguous" && entry.payload?.code === "target_ambiguous"));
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

test("身份边界：只有 active 负责人的当前回合真实用户消息可授权；agent/旧回合/缺 rpcId/伪造 actor 均拒绝", async (t) => {
  const env = await makeConversationEnv(t);
  const taskId = await startGated(env, { objective: "身份边界", gates: ["high_risk"] });
  const pending = () => env.engine.store.getCampaign(taskId).approvals
    .filter((item) => item.state === "pending" && item.gate === "high_risk").length;

  const noTurn = await env.engine.executeProjectOwnerUserAction({
    agent: { id: OWNER, sessionId: OWNER, session: { id: OWNER, snapshotEvents: () => [] } },
    args: { action: "approve", intent: "用户同意" },
  });
  assert.equal(noTurn.ok, false);
  assert.equal(noTurn.code, "human_turn_required");
  assert.equal(pending(), 1);

  const noHuman = await env.engine.executeProjectOwnerUserAction({
    agent: currentTurnAgent({ message: null }),
    args: { action: "approve", intent: "用户同意" },
  });
  assert.equal(noHuman.code, "human_turn_required");

  const pluginSource = await env.engine.executeProjectOwnerUserAction({
    agent: currentTurnAgent({ message: { ...ownerMessage("批准", "m-plugin"), source: { kind: "plugin-duty" } } }),
    args: { action: "approve", intent: "用户同意" },
  });
  assert.equal(pluginSource.code, "human_turn_required");

  const agentSource = await env.engine.executeProjectOwnerUserAction({
    agent: currentTurnAgent({ message: { ...ownerMessage("批准", "m-agent"), source: { kind: "agent", rpcId: "rpc-a" } } }),
    args: { action: "approve", intent: "用户同意" },
  });
  assert.equal(agentSource.code, "human_turn_required");

  const noRpc = await env.engine.executeProjectOwnerUserAction({
    agent: currentTurnAgent({ message: { ...ownerMessage("批准", "m-norpc"), source: { kind: "user" } } }),
    args: { action: "approve", intent: "用户同意" },
  });
  assert.equal(noRpc.code, "human_turn_required");

  const noMessageId = await env.engine.executeProjectOwnerUserAction({
    agent: currentTurnAgent({ message: { ...ownerMessage("批准", "m-noid"), id: "" } }),
    args: { action: "approve", intent: "用户同意" },
  });
  assert.equal(noMessageId.code, "human_turn_required");

  const ended = await env.engine.executeProjectOwnerUserAction({
    agent: currentTurnAgent({ message: ownerMessage("批准", "m-ended"), ending: true }),
    args: { action: "approve", intent: "用户同意" },
  });
  assert.equal(ended.code, "human_turn_required");

  // 上一回合有真实用户消息，本回合只有插件注入：不得拿旧消息授权。
  const oldHuman = await env.engine.executeProjectOwnerUserAction({
    agent: currentTurnAgent({
      events: [
        { type: "turn/start", data: { turn: 1 } },
        { type: "user/message", data: ownerMessage("批准", "m-old") },
        { type: "turn/end", data: { turn: 1, reason: "completed" } },
        { type: "turn/start", data: { turn: 2 } },
        { type: "user/message", data: { ...ownerMessage("定时提醒", "m-schedule"), source: { kind: "plugin-duty" } } },
      ],
    }),
    args: { action: "approve", intent: "用户同意" },
  });
  assert.equal(oldHuman.code, "human_turn_required");
  assert.equal(pending(), 1);

  const otherOwner = await runUserAction(env, {
    action: "approve", intent: "用户同意",
  }, { agent: currentTurnAgent({ message: ownerMessage("批准", "m-other"), sessionId: "sess-not-owner" }) });
  assert.equal(otherOwner.ok, false);
  assert.equal(otherOwner.code, "project_owner_only");
  assert.equal(pending(), 1);
  assert.ok(env.engine.ledger().some((entry) => entry.kind === "human_action.rejected"
    && entry.payload?.code === "human_turn_required"), "无当前真人回合的拒绝也要留审计");
  assert.ok(env.engine.ledger().some((entry) => entry.kind === "human_action.rejected"
    && entry.payload?.code === "project_owner_only" && entry.payload?.sessionId === "sess-not-owner"),
  "非负责人调用被拒绝也要留审计");

  const fake = { kind: "human", origin: "conversation", trust: "unverified", principalId: "human:message:forged" };
  const forged = await env.engine.approve(taskId, { actor: fake });
  assert.equal(forged.ok, false);
  assert.equal(forged.code, "human_grant_required");
  assert.equal(pending(), 1, "普通对象伪造的会话 actor 不能批准");

  const wrongTarget = await runUserAction(env, {
    action: "approve", taskId: "c-not-exist", intent: "用户批准不存在的任务",
  }, { message: "批准 c-not-exist", id: "m-wrong-target" });
  assert.equal(wrongTarget.ok, false);
  assert.equal(wrongTarget.code, "target_not_found");
  assert.equal(pending(), 1);

  const approved = await runUserAction(env, {
    action: "approve", intent: "用户同意",
  }, { message: "同意", id: "m-real" });
  assert.equal(approved.ok, true, JSON.stringify(approved));
  assert.equal(env.engine.humanGateGranted(env.engine.store.getCampaign(taskId), "high_risk"), true);
});

test("非批准类人工交互：回答待决问题、确认汇报、验收通过、拒收都由模型调用结构化动作", async (t) => {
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

  const answered = await runUserAction(env, {
    action: "answer", questionId, effect: "approve", answer: "批准", intent: "用户选择批准",
  }, { message: "就按批准那个选项", id: "m-answer" });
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

  const acked = await runUserAction(env, {
    action: "ack_report", reportId: report.id, intent: "用户确认已读汇报",
  }, { message: "看到了", id: "m-ack" });
  assert.equal(acked.ok, true, JSON.stringify(acked));
  after = env.engine.store.getCampaign(campaign.id);
  const ackedReport = after.reports.find((item) => item.id === report.id);
  assert.equal(ackedReport.ackState, "acked");
  assert.equal(ackedReport.ackBy, "human:message:m-ack");
  assert.equal(ackedReport.ackMessageId, "m-ack");
  assert.equal(ackedReport.ackVia, "conversation");

  // 验收/拒收走 delivered 链。
  for (const [id] of [["c-conv-accept"], ["c-conv-reject"]]) {
    const at = "2026-01-02T00:00:00.000Z";
    saveCampaign(env.engine, craftedCampaign(env.wsDir, id, {
      status: "completed", completedAt: at, finalizedAt: at,
      finalized: { at, status: "completed", executionRevision: null, residuals: [] },
    }));
    const delivered = env.engine.deliver(id, { by: "projectOwner" });
    assert.equal(delivered.ok, true, JSON.stringify(delivered));
  }
  const accepted = await runUserAction(env, {
    action: "accept_delivery", taskId: "c-conv-accept", intent: "用户验收通过",
  }, { message: "这版可以，验收通过", id: "m-accept" });
  assert.equal(accepted.ok, true, JSON.stringify(accepted));
  let acceptedCampaign = env.engine.store.getCampaign("c-conv-accept");
  assert.equal(acceptedCampaign.delivery.state, "accepted");
  assert.equal(acceptedCampaign.delivery.acceptedBy, "human:message:m-accept");
  assert.equal(acceptedCampaign.delivery.acceptedMessageId, "m-accept");
  assert.equal(acceptedCampaign.status, "completed");

  const rejected = await runUserAction(env, {
    action: "reject_delivery", taskId: "c-conv-reject", reason: "证据不足", intent: "用户拒收：证据不足",
  }, { message: "这个不行，证据不够", id: "m-reject" });
  assert.equal(rejected.ok, true, JSON.stringify(rejected));
  const rejectedCampaign = env.engine.store.getCampaign("c-conv-reject");
  assert.equal(rejectedCampaign.delivery.state, "rejected");
  assert.equal(rejectedCampaign.delivery.rejectedBy, "human:message:m-reject");
  assert.equal(rejectedCampaign.delivery.rejectionReason, "证据不足");
  assert.equal(rejectedCampaign.correction.reason, "证据不足");
  assert.ok((rejectedCampaign.plan.revision || 0) > 1);
});

test("回答不再按文本猜 effect：否定/含糊文本被拒绝且不批准，结构化 effect 才生效", async (t) => {
  const env = await makeConversationEnv(t);
  env.engine.schedule = () => {};
  const campaign = craftedCampaign(env.wsDir, "c-conv-no-infer", {
    status: "awaiting-human",
    nodes: [{ id: "u1", kind: "unit", status: "deferred", deferred: true }],
    units: [{ id: "u1", status: "deferred" }],
  });
  saveCampaign(env.engine, campaign);
  const asked = env.engine.ask(campaign.id, {
    text: "是否批准延期工作？",
    options: [
      { id: "approve", label: "批准", effect: "approve" },
      { id: "abandon", label: "放弃", effect: "abandon" },
    ],
    reversible: false, deferral: true, deferredTargets: ["u1"],
  });
  assert.equal(asked.ok, true);
  const questionId = asked.question.id;

  // 人类否定文本 + 没有结构化 effect：旧正则会把它判为 approve，本次必须拒绝且不改状态。
  const ambiguous = await runUserAction(env, {
    action: "answer", questionId, answer: "我还没同意，先不要放行", intent: "用户明确表示尚未同意、先不要放行",
  }, { message: "我还没同意，先不要放行", id: "m-answer-negative" });
  assert.equal(ambiguous.ok, false, JSON.stringify(ambiguous));
  assert.equal(ambiguous.code, "answer_ambiguous");
  let current = env.engine.store.getCampaign(campaign.id);
  assert.equal(current.questions.find((item) => item.id === questionId).state, "open");
  assert.equal(current.nodes.find((node) => node.id === "u1").status, "deferred");
  assert.equal(current.approvals.filter((item) => item.state === "grant").length, 0);

  // 结构化字段互相矛盾必须 fail-closed：不能只看 effect 静默批准。
  const conflicted = await runUserAction(env, {
    action: "answer", questionId, effect: "approve", optionId: "abandon",
    intent: "用户说放弃，模型误填 approve",
  }, { message: "放弃吧", id: "m-answer-conflict" });
  assert.equal(conflicted.ok, false, JSON.stringify(conflicted));
  assert.equal(conflicted.code, "answer_conflict");
  current = env.engine.store.getCampaign(campaign.id);
  assert.equal(current.questions.find((item) => item.id === questionId).state, "open");
  assert.equal(current.nodes.find((node) => node.id === "u1").status, "deferred");
  assert.equal(current.approvals.filter((item) => item.state === "grant").length, 0);

  // 多个选择器互相矛盾时不能只取第一个命中项：逐项比对，冲突即拒绝。
  for (const choice of [
    { effect: "approve", id: "approve", label: "放弃" },
    { id: "approve", label: "放弃" },
    { effect: "approve", optionId: "abandon" },
    { effect: "approve", index: 1, label: "批准" },
    { id: "approve", optionId: "abandon" },
  ]) {
    const multi = env.engine.answerQuestion(campaign.id, questionId, { choice, by: "human" });
    assert.equal(multi.ok, false, JSON.stringify(multi));
    assert.equal(multi.code, "answer_conflict");
    current = env.engine.store.getCampaign(campaign.id);
    assert.equal(current.questions.find((item) => item.id === questionId).state, "open");
    assert.equal(current.approvals.filter((item) => item.state === "grant").length, 0);
  }

  // 顶层原话与 choice.answer 不一致、或同 effect 但不同 option 的选择器互相矛盾，都不能硬猜。
  const answerConflict = env.engine.answerQuestion(campaign.id, questionId, {
    answer: "放弃", choice: { answer: "批准" }, by: "human",
  });
  assert.equal(answerConflict.ok, false, JSON.stringify(answerConflict));
  assert.equal(answerConflict.code, "answer_conflict");
  const dual = env.engine.ask(campaign.id, {
    text: "两个都叫批准的选项",
    options: [
      { id: "yes1", label: "批准一", effect: "approve" },
      { id: "yes2", label: "批准二", effect: "approve" },
    ],
    reversible: true,
  });
  const sameEffect = env.engine.answerQuestion(campaign.id, dual.question.id, {
    choice: { id: "yes1", label: "批准二" }, by: "human",
  });
  assert.equal(sameEffect.ok, false, JSON.stringify(sameEffect));
  assert.equal(sameEffect.code, "answer_conflict");
  current = env.engine.store.getCampaign(campaign.id);
  assert.equal(current.questions.find((item) => item.id === dual.question.id).state, "open");

  // 模型理解用户意图后提交 effect，而不是让引擎从文字猜。
  const approved = await runUserAction(env, {
    action: "answer", questionId, effect: "approve", optionId: "approve", intent: "用户同意批准延期工作",
  }, { message: "同意", id: "m-answer-effect" });
  assert.equal(approved.ok, true, JSON.stringify(approved));
  assert.equal(approved.effect, "approve");
  current = env.engine.store.getCampaign(campaign.id);
  assert.equal(current.questions.find((item) => item.id === questionId).state, "answered");
  assert.equal(current.questions.find((item) => item.id === questionId).outputEffect, "approve");
  assert.equal(current.nodes.find((node) => node.id === "u1").status, "pending");
  assert.ok(current.approvals.some((item) => item.state === "grant" && item.messageId === "m-answer-effect"));
});

test("任务控制与配置：暂停/恢复/取消/放弃归档/约束/全局并行度都由模型动作完成", async (t) => {
  const env = await makeConversationEnv(t);
  env.engine.schedule = () => {};
  for (const id of ["c-conv-pause", "c-conv-cancel", "c-conv-abandon", "c-conv-constraint"]) {
    saveCampaign(env.engine, craftedCampaign(env.wsDir, id));
  }

  const paused = await runUserAction(env, {
    action: "pause", taskId: "c-conv-pause", intent: "用户暂停任务",
  }, { message: "先暂停一下", id: "m-pause" });
  assert.equal(paused.ok, true, JSON.stringify(paused));
  assert.equal(env.engine.store.getCampaign("c-conv-pause").status, "paused");

  const resumed = await runUserAction(env, {
    action: "resume_campaign", taskId: "c-conv-pause", intent: "用户恢复任务",
  }, { message: "继续吧", id: "m-resume" });
  assert.equal(resumed.ok, true, JSON.stringify(resumed));
  assert.ok(["planned", "running"].includes(env.engine.store.getCampaign("c-conv-pause").status));

  const cancelled = await runUserAction(env, {
    action: "cancel", taskId: "c-conv-cancel", reason: "不做了", intent: "用户取消任务",
  }, { message: "不做了，取消", id: "m-cancel" });
  assert.equal(cancelled.ok, true, JSON.stringify(cancelled));
  const cancelledCampaign = env.engine.store.getCampaign("c-conv-cancel");
  assert.equal(cancelledCampaign.status, "cancelled");
  assert.equal(cancelledCampaign.cancelReason, "不做了");

  const abandoned = await runUserAction(env, {
    action: "abandon", taskId: "c-conv-abandon", reason: "不做了", intent: "用户放弃任务并归档",
  }, { message: "这个不做了", id: "m-abandon" });
  assert.equal(abandoned.ok, true, JSON.stringify(abandoned));
  const abandonedCampaign = env.engine.store.getCampaign("c-conv-abandon");
  assert.equal(abandonedCampaign.status, "cancelled");
  assert.ok(abandonedCampaign.archived?.at, "放弃任务应同时归档");

  const constraint = await runUserAction(env, {
    action: "add_constraint", taskId: "c-conv-constraint", text: "不要改测试", intent: "用户新增约束",
  }, { message: "不要改测试", id: "m-constraint" });
  assert.equal(constraint.ok, true, JSON.stringify(constraint));
  const constrained = env.engine.store.getCampaign("c-conv-constraint");
  assert.ok((constrained.constraintState?.active || constrained.constraints || [])
    .some((item) => (typeof item === "string" ? item : item.text) === "不要改测试"));

  const capacity = await runUserAction(env, {
    action: "capacity", effectiveK: 7, intent: "用户把全局并行度调到 7",
  }, { message: "并行度开到 7", id: "m-capacity" });
  assert.equal(capacity.ok, true, JSON.stringify(capacity));
  assert.equal(env.engine.capacityOverrideK, 7);
});

test("会话动作补齐控制：重试、归档/解档、预算调整和模型强度都走当前回合真人消息鉴权", async (t) => {
  const env = await makeConversationEnv(t);
  env.engine.schedule = () => {};

  saveCampaign(env.engine, craftedCampaign(env.wsDir, "c-conv-retry", {
    nodes: [{ id: "u1", kind: "unit", status: "failed", attempts: 1, error: "boom" }],
    units: [{ id: "u1", status: "failed" }],
  }));
  const retried = await runUserAction(env, {
    action: "retry", taskId: "c-conv-retry", intent: "用户要求重试",
  }, { message: "再试一次", id: "m-retry" });
  assert.equal(retried.ok, true, JSON.stringify(retried));
  assert.equal(env.engine.store.getCampaign("c-conv-retry").nodes.find((node) => node.id === "u1").status, "pending");

  saveCampaign(env.engine, craftedCampaign(env.wsDir, "c-conv-archive", {
    status: "completed", completedAt: "2026-01-02T00:00:00.000Z", finalizedAt: "2026-01-02T00:00:00.000Z",
    finalized: { at: "2026-01-02T00:00:00.000Z", status: "completed", executionRevision: null, residuals: [] },
  }));
  const archived = await runUserAction(env, {
    action: "archive", taskId: "c-conv-archive", reason: "已完成", intent: "用户归档已完成任务",
  }, { message: "归档吧", id: "m-archive" });
  assert.equal(archived.ok, true, JSON.stringify(archived));
  assert.ok(env.engine.store.getCampaign("c-conv-archive").archived?.at);
  const unarchived = await runUserAction(env, {
    action: "unarchive", taskId: "c-conv-archive", reason: "需要复查", intent: "用户解档任务",
  }, { message: "解档，需要复查", id: "m-unarchive" });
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
  const budget = await runUserAction(env, {
    action: "adjust_budget", taskId: "c-conv-budget", maxTotalTokens: 5000, maxWallMs: 600000,
    intent: "用户把 token 上限提到 5000，墙钟调到 10 分钟",
  }, { message: "预算放宽到 5000 token、10 分钟", id: "m-budget" });
  assert.equal(budget.ok, true, JSON.stringify(budget));
  const afterBudget = env.engine.store.getCampaign("c-conv-budget");
  assert.equal(afterBudget.budget.maxTotalTokens, 5000);
  assert.equal(afterBudget.budget.maxWallMs, 600000);
  assert.equal(budget.actorKind, "human");
  assert.equal(budget.principalId, "human:message:m-budget");

  const tiered = await runUserAction(env, {
    action: "model_tier", model: "moonshot/kimi-k3", tier: 1, intent: "用户把模型强度标为 1",
  }, { message: "把 moonshot/kimi-k3 标成强度 1", id: "m-model-tier" });
  assert.equal(tiered.ok, true, JSON.stringify(tiered));
  assert.equal(env.engine.overrides.models["moonshot/kimi-k3"].tier, 1);
  const cleared = await runUserAction(env, {
    action: "model_clear", model: "moonshot/kimi-k3", intent: "用户清除模型强度标记",
  }, { message: "清除 moonshot/kimi-k3 的标记", id: "m-model-clear" });
  assert.equal(cleared.ok, true, JSON.stringify(cleared));
  assert.equal(Object.prototype.hasOwnProperty.call(env.engine.overrides.models, "moonshot/kimi-k3"), false);
});

test("公开工具 cluster_user_action：调用时返回可读结果；没有当前真人回合则拒绝且无副作用", async (t) => {
  const env = await makeConversationEnv(t);
  const taskId = await startGated(env, { objective: "公开工具入口", gates: ["high_risk"] });
  const tools = createPublicTools({ engine: env.engine, version: "test" });
  const tool = tools.find((item) => item.name === "cluster_user_action");
  assert.ok(tool, "应注册 cluster_user_action");
  assert.equal(tool.parameters.required.includes("intent"), true);
  assert.deepEqual(tool.parameters.properties.action.enum, [...PROJECT_OWNER_USER_ACTION_NAMES]);

  const noHuman = await tool.execute({ action: "approve", intent: "用户同意" }, {
    agent: { id: OWNER, sessionId: OWNER, session: { id: OWNER, snapshotEvents: () => [] } },
    callId: "call-no-human",
  });
  assert.equal(noHuman.ok, false);
  assert.equal(noHuman.code, "human_turn_required");
  assert.match(noHuman.text, /未执行 approve/);
  assert.equal(env.engine.humanGateGranted(env.engine.store.getCampaign(taskId), "high_risk"), false);

  const approved = await tool.execute({ action: "approve", gate: "high_risk", intent: "用户同意批准 high_risk" }, {
    agent: currentTurnAgent({ message: ownerMessage("同意", "m-public-tool"), turn: 3 }),
    callId: "call-approved",
  });
  assert.equal(approved.ok, true, JSON.stringify(approved));
  assert.deepEqual(approved, JSON.parse(JSON.stringify(approved)), "approve 工具回执必须是 lossless JSON");
  assert.match(approved.text, /已按用户本轮授权执行 approve/);
  assert.equal(env.engine.humanGateGranted(env.engine.store.getCampaign(taskId), "high_risk"), true);
  const audit = env.engine.ledger().find((entry) => entry.kind === "human_action.applied"
    && entry.payload?.toolCallId === "call-approved");
  assert.ok(audit, "应把宿主工具调用 id 与真人消息一起写入审计");
  assert.equal(audit.payload.messageId, "m-public-tool");
  assert.equal(audit.payload.intent, "用户同意批准 high_risk");

  const cancelled = await tool.execute({ action: "cancel", taskId, reason: "验证输出", intent: "用户取消任务" }, {
    agent: currentTurnAgent({ message: ownerMessage("取消吧", "m-public-cancel"), turn: 4 }),
    callId: "call-cancel",
  });
  assert.equal(cancelled.ok, true, JSON.stringify(cancelled));
  assert.deepEqual(cancelled, JSON.parse(JSON.stringify(cancelled)), "cancel 工具回执必须是 lossless JSON");
  assert.equal(env.engine.store.getCampaign(taskId).status, "cancelled");

  const capacity = await tool.execute({ action: "capacity", effectiveK: 9, intent: "用户把全局并行度调到 9" }, {
    agent: currentTurnAgent({ message: ownerMessage("并行度开到 9", "m-public-capacity"), turn: 5 }),
    callId: "call-capacity",
  });
  assert.equal(capacity.ok, true, JSON.stringify(capacity));
  assert.equal(capacity.effectiveK, 9);
  assert.ok(capacity.capacity && typeof capacity.capacity === "object", "capacity 回执不能丢失 capacity 结果");
  assert.deepEqual(capacity, JSON.parse(JSON.stringify(capacity)), "capacity 工具回执必须是 lossless JSON");

  const frozenAt = "2026-01-01T00:00:00.000Z";
  const budgetCampaign = craftedCampaign(env.wsDir, "c-public-budget", {
    receipts: createReceiptProjection(),
    budget: { ...freezeBudget([{}], { maxTotalTokens: 1000, maxWallMs: 120000 }).budget, source: "explicit", frozenAt },
  });
  enterActivePhase(budgetCampaign.budget, Date.now(), Date.now());
  env.engine.clockStarted = true;
  saveCampaign(env.engine, budgetCampaign);
  const budget = await tool.execute({
    action: "adjust_budget", taskId: "c-public-budget",
    maxTotalTokens: 5000, maxWallMs: 600000, intent: "用户把预算放宽到 5000 token 和 10 分钟",
  }, {
    agent: currentTurnAgent({ message: ownerMessage("预算放宽", "m-public-budget"), turn: 6 }),
    callId: "call-budget",
  });
  assert.equal(budget.ok, true, JSON.stringify(budget));
  assert.equal(budget.after.maxTotalTokens, 5000);
  assert.equal(budget.budget.limits.maxTotalTokens, 5000);
  assert.deepEqual(budget, JSON.parse(JSON.stringify(budget)), "adjust_budget 工具回执必须是 lossless JSON");

  const badArgs = await tool.execute({ action: "answer", intent: "缺少问题参数" }, {
    agent: currentTurnAgent({ message: ownerMessage("回答吧", "m-public-bad"), turn: 7 }),
    callId: "call-bad",
  });
  assert.equal(badArgs.ok, false);
  assert.equal(badArgs.code, "answer_required");
  const badAudit = env.engine.ledger().find((entry) => entry.kind === "human_action.rejected"
    && entry.payload?.toolCallId === "call-bad");
  assert.ok(badAudit?.payload?.request, "构建阶段拒绝的审计也要保留 request");
});
