/**
 * engine-approval.test.js — B6 审批身份 / grant 凭证 / 回答语义 / 对账（task-20）。
 *
 * 覆盖 P0-1（身份）、P0-3（放行）、P0-5（revision 绑定）、P0-7（对账）与
 * P1-1（状态机守卫）在 engine 层的落点：
 * 1. human grant 只认 human+verified+panel；agent/body 身份不能代签；
 * 2. 旧 `approve(id,{approver:"human"})` 路径保留（legacyHuman 桥），但 body 自证无效；
 * 3. grant 每次启动按当前 ExecutionRevision/constraintRevision/risk/policy/expiry 复核，
 *    篡改/过期/约束变化/risk 升级一律 fail-closed，并重新落审批请求；
 * 4. r2/r3 永远不允许 agent/监工自决放行（auto/guided defer、strict ask）；只有人类 grant 可放行；
 * 5. answerQuestion 结构化 options（id/label/effect/index/text）与旧字符串数组兼容；
 *    approve 恢复 deferred 并签 grant，revise 保持 deferred 不建 grant，abandon 关闭范围；
 * 6. expireQuestions / cancel / 终态守卫；
 * 7. reconcile：planned 重新调度、running 按活跃节点转 awaiting-human、listening/paused 保持、
 *    awaiting-human 补投（含过期审批与未投递问题），不再一律 blocked。
 */
import assert from "node:assert/strict";
import test from "node:test";
import { activeHash, constraintRevisionOf } from "../lib/constraints.js";
import { makeEngine, MODEL_CATALOG, baseRequest, makeRunner, settle, waitFor, withTempDir } from "./fake-runner.mjs";
import { bodyActor, commandActor, panelActor, toolActor } from "./helpers/actor.mjs";

const AT = "2026-12-14T00:00:00.000Z";
const RISK_SPEC = (risk) => ({ ...baseRequest().taskSpec, risk });
const r3Request = (over = {}) => baseRequest({ stage: "S4", taskSpec: RISK_SPEC("r3"), ...over });

/** 可注入 now 的 engine：grant/request 过期都不真等待。 */
function clockEngine(dir, runner = makeRunner()) {
  const clock = { ms: Date.now() };
  const { store, engine } = makeEngine(dir, runner, {
    modelCatalog: MODEL_CATALOG,
    now: () => new Date(clock.ms),
  });
  return { store, engine, clock };
}

async function startStrictR2(engine, over = {}) {
  const started = await engine.startCampaign(baseRequest({
    taskSpec: RISK_SPEC("r2"),
    plan: { ...baseRequest().plan, verify: true },
    policy: { autonomy: "strict", ...(over.policy || {}) },
    ...over,
  }));
  assert.equal(started.ok, true, JSON.stringify(started.errors));
  const campaign = await settle(engine, started.campaign.id);
  assert.equal(campaign.status, "awaiting-human");
  return campaign;
}

function craftedCampaign(over = {}) {
  const executionRevision = over.executionRevision || "er_0000000000000000";
  const base = {
    id: "c_reconcile",
    version: 1,
    objective: "重启对账",
    status: "running",
    stage: "S1",
    createdAt: AT,
    updatedAt: AT,
    workspace: { path: "/tmp/agent-cluster-reconcile" },
    policy: { retryLimit: 1 },
    taskSpec: { risk: "r1", reversible: true },
    autonomy: "auto",
    approvalPlan: { r2: "self", r3: "defer" },
    plan: {},
    planRevision: "pr_0000000000000000",
    executionRevision,
    constraintRevision: constraintRevisionOf([]),
    constraintState: { revision: constraintRevisionOf([]), hash: activeHash([]), active: [], history: [] },
    policyVersion: "v1",
    nodes: [],
    constraints: [],
    approvals: [],
    questions: [],
    reports: [],
    units: [],
    events: [],
    gates: {},
    deferredUnits: [],
    humanApproved: false,
    selfDecided: 0,
    approvalVersion: 0,
  };
  return { ...base, ...over };
}

function unitNode(over = {}) {
  return {
    id: "u1",
    kind: "unit",
    title: "一",
    taskText: "a",
    deps: [],
    status: "pending",
    sessionId: null,
    writeScope: null,
    risk: null,
    reversible: null,
    attempts: 0,
    ...over,
  };
}

function ledgerKinds(engine, campaignId) {
  return engine.ledger(campaignId).map((entry) => entry.kind);
}

test("approve: agent/tool/body 身份一律 403，状态不变", async () => {
  const { dir, cleanup } = withTempDir("ac-approval-identity-");
  const { engine } = makeEngine(dir, makeRunner());
  try {
    const campaign = await startStrictR2(engine);
    for (const actor of [toolActor(), commandActor(), bodyActor()]) {
      const result = await engine.approve(campaign.id, { actor, approver: "human" });
      assert.equal(result.ok, false);
      assert.equal(result.code, "human_grant_required");
      assert.equal(result.status, 403);
    }
    const after = engine.get(campaign.id);
    assert.equal(after.status, "awaiting-human");
    assert.equal(after.approvals[0].state, "pending");
    assert.equal(ledgerKinds(engine, campaign.id).includes("approval.granted"), false);
  } finally {
    cleanup();
  }
});

test("approve: legacy {approver:'human'} 仍可放行，grant.approver 记录 human", async () => {
  const { dir, cleanup } = withTempDir("ac-approval-legacy-");
  const { engine } = makeEngine(dir, makeRunner());
  try {
    const campaign = await startStrictR2(engine);
    const result = await engine.approve(campaign.id, { approver: "human" });
    assert.equal(result.ok, true, result.error);
    assert.equal(result.grant.approver, "human");
    assert.equal(result.grant.legacy, true);
    assert.equal(result.campaign.humanApproved, true);
    assert.equal(result.campaign.approvals.find((item) => item.state === "grant").legacy, true);
    const done = await settle(engine, campaign.id);
    assert.equal(done.status, "completed");
  } finally {
    cleanup();
  }
});

test("approve: 过期 request 标 expired 并拒绝放行", async () => {
  const { dir, cleanup } = withTempDir("ac-approval-expired-");
  const { engine, clock } = clockEngine(dir);
  try {
    clock.ms = Date.now();
    const campaign = await startStrictR2(engine);
    const request = campaign.approvals[0];
    request.expiresAt = engine.nowMs() - 1;
    const result = await engine.approve(campaign.id, { approver: "human" });
    assert.equal(result.ok, false);
    assert.equal(result.code, "approval_not_found");
    assert.equal(request.state, "expired");
    assert.equal(ledgerKinds(engine, campaign.id).includes("approval.expired"), true);
    assert.equal(engine.get(campaign.id).status, "awaiting-human");
  } finally {
    cleanup();
  }
});

test("approve: 作用域扩大被拒（scope_expanded），原请求保持 pending", async () => {
  const { dir, cleanup } = withTempDir("ac-approval-scope-");
  const { engine } = makeEngine(dir, makeRunner());
  try {
    const campaign = await startStrictR2(engine);
    const result = await engine.approve(campaign.id, {
      approver: "human",
      scope: `${campaign.objective} 以及整个仓库`,
    });
    assert.equal(result.ok, false);
    assert.equal(result.code, "scope_expanded");
    assert.equal(result.status, 409);
    const after = engine.get(campaign.id);
    assert.equal(after.status, "awaiting-human");
    assert.equal(after.approvals[0].state, "pending");
    assert.equal(after.humanApproved, false);
  } finally {
    cleanup();
  }
});

test("approve: panel human 成功，grant 写全 approvedScope/revision/risk/policy/actor/proof", async () => {
  const { dir, cleanup } = withTempDir("ac-approval-grant-");
  const { engine } = makeEngine(dir, makeRunner());
  try {
    const campaign = await startStrictR2(engine);
    const result = await engine.approve(campaign.id, { actor: panelActor(), approver: "human" });
    assert.equal(result.ok, true, result.error);
    const grant = result.grant;
    assert.equal(grant.state, "grant");
    assert.equal(grant.approvedScope, campaign.objective.slice(0, 120));
    assert.equal(grant.executionRevision, campaign.executionRevision);
    assert.equal(grant.constraintRevision, campaign.constraintRevision);
    assert.equal(grant.risk, "r2");
    assert.equal(grant.policyVersion, campaign.policyVersion);
    assert.equal(grant.actor.kind, "human");
    assert.equal(grant.actor.origin, "panel");
    assert.equal(grant.actor.trust, "verified");
    assert.equal(grant.approver, "owner:local");
    assert.equal(result.challenge, 1);
    assert.ok(result.proof.hash);
    assert.ok(result.proof.revision);
    const stored = engine.get(campaign.id);
    const storedGrant = stored.approvals.find((item) => item.state === "grant");
    assert.equal(storedGrant.requestId, campaign.approvals[0].requestId);
    assert.equal(storedGrant.challenge, 1);
    assert.match(storedGrant.proofHash, /^[0-9a-f]{64}$/);
    assert.equal(stored.approvals[0].state, "granted");
    assert.equal(stored.humanApproved, true);
    const granted = engine.ledger(campaign.id).filter((entry) => entry.kind === "approval.granted").pop();
    assert.equal(granted.payload.actor.kind, "human");
    assert.equal(granted.payload.legacy, false);
    const done = await settle(engine, campaign.id);
    assert.equal(done.status, "completed");
  } finally {
    cleanup();
  }
});

test("launch: grant 被篡改（risk 改 r3）→ 失效并重新待审批", async () => {
  const { dir, cleanup } = withTempDir("ac-approval-tamper-");
  const { engine } = makeEngine(dir, makeRunner());
  try {
    const campaign = await startStrictR2(engine);
    engine.schedule = () => {};
    const approved = await engine.approve(campaign.id, { actor: panelActor(), approver: "human" });
    assert.equal(approved.ok, true, approved.error);
    const grant = engine.get(campaign.id).approvals.find((item) => item.state === "grant");
    grant.risk = "r3";
    const result = await engine.launch(approved.campaign);
    assert.equal(result, false);
    const invalid = engine.get(campaign.id).approvals.find((item) => item.state === "invalid");
    assert.ok(invalid);
    assert.ok(invalid.invalidReason);
    const after = engine.get(campaign.id);
    assert.equal(after.status, "awaiting-human");
    assert.ok(after.approvals.some((item) => item.state === "pending"));
    const kinds = ledgerKinds(engine, campaign.id);
    assert.equal(kinds.includes("approval.invalidated"), true);
    assert.equal(kinds.includes("approval.requested"), true);
  } finally {
    cleanup();
  }
});

test("launch: grant 过期后失效，重新等待人类审批", async () => {
  const { dir, cleanup } = withTempDir("ac-approval-ttl-");
  const clock = { ms: Date.now() };
  const { engine } = makeEngine(dir, makeRunner(), {
    modelCatalog: MODEL_CATALOG,
    now: () => new Date(clock.ms),
  });
  try {
    const campaign = await startStrictR2(engine);
    engine.schedule = () => {};
    const approved = await engine.approve(campaign.id, { actor: panelActor(), approver: "human" });
    assert.equal(approved.ok, true, approved.error);
    clock.ms = Date.now() + 25 * 60 * 60 * 1000;
    const result = await engine.launch(approved.campaign);
    assert.equal(result, false);
    const grant = approved.campaign.approvals.find((item) => item.state === "invalid");
    assert.ok(grant);
    assert.equal(engine.get(campaign.id).status, "awaiting-human");
  } finally {
    cleanup();
  }
});

test("launch: 约束变化（constraintRevision/ExecutionRevision）使旧 grant 失效", async () => {
  const { dir, cleanup } = withTempDir("ac-approval-revision-");
  const { engine } = makeEngine(dir, makeRunner());
  try {
    const campaign = await startStrictR2(engine);
    engine.schedule = () => {};
    const approved = await engine.approve(campaign.id, { actor: panelActor(), approver: "human" });
    assert.equal(approved.ok, true, approved.error);
    const before = engine.get(campaign.id).executionRevision;
    const added = await engine.addConstraints(campaign.id, ["验收前重跑反例"]);
    assert.equal(added.ok, true, JSON.stringify(added));
    assert.notEqual(engine.get(campaign.id).executionRevision, before);
    const result = await engine.launch(engine.get(campaign.id));
    assert.equal(result, false);
    const invalid = engine.get(campaign.id).approvals.find((item) => item.state === "invalid");
    assert.ok(invalid);
    assert.equal(engine.get(campaign.id).status, "awaiting-human");
  } finally {
    cleanup();
  }
});

test("selfDecide: r2 auto/guided 不再自决放行，延后等人类；直接 selfDecide 恒拒绝", async () => {
  for (const autonomy of ["auto", "guided"]) {
    const { dir, cleanup } = withTempDir(`ac-approval-self-${autonomy}-`);
    const { engine } = makeEngine(dir, makeRunner());
    try {
      const started = await engine.startCampaign(baseRequest({
        taskSpec: RISK_SPEC("r2"),
        policy: { autonomy },
        plan: { ...baseRequest().plan, verify: true },
      }));
      assert.equal(started.ok, true, JSON.stringify(started.errors));
      const waiting = await settle(engine, started.campaign.id);
      assert.equal(waiting.status, "awaiting-human", autonomy);
      assert.equal(waiting.approvalPlan?.r2, "defer");
      assert.ok(waiting.deferredUnits.length > 0 && waiting.deferredUnits.includes("u1"), JSON.stringify(waiting.deferredUnits));
      assert.equal(waiting.nodes.find((n) => n.kind === "unit").status, "deferred");
      assert.equal(engine.selfDecideAllowed(waiting, "r2"), false);
      assert.equal(waiting.approvals.filter((item) => item.state === "pending").length, 1);
      assert.equal(waiting.approvals.some((item) => item.state === "grant" && item.selfDecided === true), false);
      assert.equal(waiting.selfDecided || 0, 0);
      assert.equal(waiting.humanApproved, false);
      // 即使直接调用旧入口也不能放行。
      assert.equal(engine.selfDecide(waiting, "r2"), false);
      const after = engine.get(waiting.id);
      assert.equal(after.status, "awaiting-human");
      assert.equal(after.approvals.some((item) => item.state === "grant"), false);
      assert.ok(!after.selfDecided);
      assert.equal(after.humanApproved, false);
      assert.equal(engine.ledger(waiting.id).some((entry) => entry.kind === "approval.self-decided"), false);
    } finally {
      cleanup();
    }
  }
});

test("selfDecide: r3 不允许自放行（直接调用也不改变状态）", async () => {
  const { dir, cleanup } = withTempDir("ac-approval-self-r3-");
  const { engine } = makeEngine(dir, makeRunner());
  try {
    const started = await engine.startCampaign(r3Request());
    assert.equal(started.ok, true, JSON.stringify(started.errors));
    const campaign = await settle(engine, started.campaign.id);
    assert.equal(campaign.status, "awaiting-human");
    assert.equal(campaign.approvals.filter((item) => item.state === "pending").length, 1);
    const ok = engine.selfDecide(campaign, "r3");
    assert.equal(ok, false);
    const after = engine.get(campaign.id);
    assert.equal(after.status, "awaiting-human");
    assert.equal(after.approvals.filter((item) => item.state === "grant").length, 0);
    assert.ok(!after.selfDecided);
    assert.equal(after.humanApproved, false);
  } finally {
    cleanup();
  }
});

test("answerQuestion: 结构化 {id:'approve'} 恢复 deferred 并由人类签 grant", async () => {
  const { dir, cleanup } = withTempDir("ac-approval-answer-approve-");
  const { engine } = makeEngine(dir, makeRunner());
  try {
    const started = await engine.startCampaign(r3Request({ plan: { ...baseRequest().plan, verify: true } }));
    assert.equal(started.ok, true, JSON.stringify(started.errors));
    const campaign = await settle(engine, started.campaign.id);
    const question = campaign.questions.find((item) => item.state === "open");
    assert.ok(question, "deferral question");
    assert.deepEqual(question.options.map((option) => option.effect), ["approve", "revise", "abandon"]);
    const result = await engine.answerQuestion(campaign.id, question.id, {
      answer: { id: "approve" },
      actor: panelActor(),
    });
    assert.equal(result.ok, true, result.error);
    assert.equal(result.effect, "approve");
    assert.equal(result.resumed, 2);
    assert.equal(result.resumedTotal, 4);
    assert.equal(result.question.effectiveAnswer.effect, "approve");
    assert.equal(result.question.effectiveAnswer.matched, "id");
    assert.equal(result.question.state, "answered");
    assert.equal(result.campaign.humanApproved, true);
    assert.equal(result.grant.approver, "owner:local");
    assert.equal(result.grant.approverKind, "human");
    assert.equal(result.grant.selfDecided, false);
    assert.equal(result.grant.actor.kind, "human");
    const done = await settle(engine, campaign.id);
    assert.equal(done.status, "completed");
    assert.equal(done.nodes.every((node) => node.status === "completed" || node.status === "cancelled"), true);
  } finally {
    cleanup();
  }
});

test("answerQuestion: revise 不建 grant，deferred 保持", async () => {
  const { dir, cleanup } = withTempDir("ac-approval-answer-revise-");
  const { engine } = makeEngine(dir, makeRunner());
  try {
    const started = await engine.startCampaign(r3Request());
    const campaign = await settle(engine, started.campaign.id);
    const question = campaign.questions.find((item) => item.state === "open");
    const result = await engine.answerQuestion(campaign.id, question.id, {
      answer: { id: "revise" },
      actor: panelActor(),
    });
    assert.equal(result.ok, true);
    assert.equal(result.effect, "revise");
    assert.equal(result.resumed, 0);
    assert.equal(result.grant ?? null, null);
    const after = engine.get(campaign.id);
    assert.equal(after.approvals.filter((item) => item.state === "grant").length, 0);
    assert.equal(after.nodes.filter((node) => node.status === "deferred").length > 0, true);
    assert.equal(after.status, "awaiting-human");
  } finally {
    cleanup();
  }
});

test("answerQuestion: abandon 关闭范围（campaign/nodes cancelled）", async () => {
  const { dir, cleanup } = withTempDir("ac-approval-answer-abandon-");
  const { engine } = makeEngine(dir, makeRunner());
  try {
    const started = await engine.startCampaign(r3Request());
    const campaign = await settle(engine, started.campaign.id);
    const question = campaign.questions.find((item) => item.state === "open");
    const result = await engine.answerQuestion(campaign.id, question.id, {
      answer: { id: "abandon" },
      actor: panelActor(),
    });
    assert.equal(result.ok, true, result.error);
    assert.equal(result.effect, "abandon");
    assert.equal(result.campaign.status, "cancelled");
    assert.equal(result.campaign.nodes.some((node) => node.status === "deferred"), false);
    assert.equal(engine.get(campaign.id).status, "cancelled");
    assert.equal(ledgerKinds(engine, campaign.id).includes("campaign.abandoned"), true);
  } finally {
    cleanup();
  }
});

test("ask: 问题选项必须显式 effect，旧字符串数组拒绝；结构化索引仍可用", async () => {
  const { dir, cleanup } = withTempDir("ac-approval-answer-legacy-");
  const { engine } = makeEngine(dir, makeRunner());
  try {
    const campaign = await startStrictR2(engine);
    const legacyOptions = ["批准", "调整范围", "放弃"];

    const first = engine.ask(campaign.id, { text: "选择处理方式", options: legacyOptions, reversible: true });
    assert.equal(first.ok, false);
    assert.equal(first.code, "question_options_invalid");
    assert.equal((engine.get(campaign.id).questions || []).length, 0, "拒绝时不创建问题");
    const missingEffect = engine.ask(campaign.id, {
      text: "缺 effect",
      options: [{ id: "approve", label: "批准" }],
      reversible: true,
    });
    assert.equal(missingEffect.ok, false);
    assert.equal(missingEffect.code, "question_options_invalid");
    assert.equal((engine.get(campaign.id).questions || []).length, 0, "缺 effect 也不能按标签猜");

    const structuredOptions = [
      { id: "approve", label: "批准", effect: "approve" },
      { id: "revise", label: "调整范围", effect: "revise" },
      { id: "abandon", label: "放弃", effect: "abandon" },
    ];
    const firstStructured = engine.ask(campaign.id, { text: "选择处理方式", options: structuredOptions, reversible: true });
    assert.equal(firstStructured.ok, true);
    assert.deepEqual(firstStructured.question.options.map((option) => option.label), legacyOptions);

    const byIndex = await engine.answerQuestion(campaign.id, firstStructured.question.id, {
      answer: 1,
      actor: panelActor(),
    });
    assert.equal(byIndex.ok, true);
    assert.equal(byIndex.effect, "revise");
    assert.equal(byIndex.question.effectiveAnswer.matched, "index");

    const second = engine.ask(campaign.id, { text: "再选一次", options: structuredOptions, reversible: true });
    const byText = await engine.answerQuestion(campaign.id, second.question.id, {
      answer: "1",
      actor: panelActor(),
    });
    assert.equal(byText.ok, true);
    assert.equal(byText.effect, "approve");
    assert.equal(byText.question.effectiveAnswer.matched, "index");
  } finally {
    cleanup();
  }
});

test("answerQuestion: 未知自由文本拒绝 answer_ambiguous、问题保持 open；精确选项回答后非 open 409", async () => {
  const { dir, cleanup } = withTempDir("ac-approval-answer-unknown-");
  const { engine } = makeEngine(dir, makeRunner());
  try {
    const campaign = await startStrictR2(engine);
    const asked = engine.ask(campaign.id, {
      text: "补充说明？",
      options: [
        { id: "approve", label: "批准", effect: "approve" },
        { id: "abandon", label: "放弃", effect: "abandon" },
      ],
      reversible: true,
    });
    const result = await engine.answerQuestion(campaign.id, asked.question.id, {
      answer: "我再想想",
      actor: panelActor(),
    });
    assert.equal(result.ok, false);
    assert.equal(result.code, "answer_ambiguous");
    assert.equal(result.status, 422);
    assert.equal(result.grant ?? null, null);
    assert.equal(engine.get(campaign.id).questions.find((item) => item.id === asked.question.id).state, "open");
    const approved = await engine.answerQuestion(campaign.id, asked.question.id, { answer: "批准", actor: panelActor() });
    assert.equal(approved.ok, true);
    assert.equal(approved.effect, "approve");
    const again = await engine.answerQuestion(campaign.id, asked.question.id, { answer: "批准", actor: panelActor() });
    assert.equal(again.ok, false);
    assert.equal(again.code, "question_became_answered");
    assert.equal(again.status, 409);
  } finally {
    cleanup();
  }
});

test("answerQuestion: 不可逆 deferral 由 agent 未签名回答 → 403 且问题保持 open", async () => {
  const { dir, cleanup } = withTempDir("ac-approval-answer-signer-");
  const { engine } = makeEngine(dir, makeRunner());
  try {
    const started = await engine.startCampaign(r3Request());
    const campaign = await settle(engine, started.campaign.id);
    const question = campaign.questions.find((item) => item.state === "open");
    const result = await engine.answerQuestion(campaign.id, question.id, { answer: "批准", by: "agent" });
    assert.equal(result.ok, false);
    assert.equal(result.code, "human_grant_required");
    assert.equal(result.status, 403);
    assert.match(result.error, /用户本轮明确授权/);
    assert.match(result.error, /cluster_user_action/);
    assert.doesNotMatch(result.error, /human \+ verified \+ panel/);
    const after = engine.get(campaign.id);
    assert.equal(after.questions.find((item) => item.id === question.id).state, "open");
    assert.equal(after.approvals.filter((item) => item.state === "grant").length, 0);
  } finally {
    cleanup();
  }
});

test("answerQuestion: 过期问题被 expireQuestions 拒绝（question_became_expired）", async () => {
  const { dir, cleanup } = withTempDir("ac-approval-question-expired-");
  const { engine, clock } = clockEngine(dir);
  try {
    const campaign = await startStrictR2(engine);
    const asked = engine.ask(campaign.id, {
      text: "限时确认",
      options: [
        { id: "approve", label: "批准", effect: "approve" },
        { id: "abandon", label: "放弃", effect: "abandon" },
      ],
      reversible: true,
    });
    clock.ms += 48 * 60 * 60 * 1000 + 1000;
    const expired = engine.expireQuestions(engine.get(campaign.id));
    assert.deepEqual(expired, [asked.question.id]);
    const result = await engine.answerQuestion(campaign.id, asked.question.id, {
      answer: "批准",
      actor: panelActor(),
    });
    assert.equal(result.ok, false);
    assert.equal(result.code, "question_became_expired");
    assert.equal(result.status, 409);
  } finally {
    cleanup();
  }
});

test("expireQuestions: 只标 open 且过期的，逐条落账", async () => {
  const { dir, cleanup } = withTempDir("ac-approval-expire-batch-");
  const { engine, clock } = clockEngine(dir);
  try {
    const campaign = await startStrictR2(engine);
    const approveOption = [{ id: "approve", label: "批准", effect: "approve" }];
    const first = engine.ask(campaign.id, { text: "一", options: approveOption, reversible: true });
    const second = engine.ask(campaign.id, { text: "二", options: approveOption, reversible: true });
    first.question.expiresAt = clock.ms - 1;
    second.question.expiresAt = clock.ms + 60 * 60 * 1000;
    const expired = engine.expireQuestions(engine.get(campaign.id));
    assert.deepEqual(expired, [first.question.id]);
    assert.equal(engine.get(campaign.id).questions.find((item) => item.id === second.question.id).state, "open");
    assert.equal(ledgerKinds(engine, campaign.id).includes("question.expired"), true);
  } finally {
    cleanup();
  }
});

test("cancel: 关闭 pending 审批与 open 问题，重复取消报错", async () => {
  const { dir, cleanup } = withTempDir("ac-approval-cancel-");
  const { engine } = makeEngine(dir, makeRunner());
  try {
    const campaign = await startStrictR2(engine);
    const asked = engine.ask(campaign.id, {
      text: "还继续吗",
      options: [
        { id: "approve", label: "批准", effect: "approve" },
        { id: "abandon", label: "放弃", effect: "abandon" },
      ],
      reversible: true,
    });
    const result = await engine.cancel(campaign.id);
    assert.equal(result.ok, true);
    const after = engine.get(campaign.id);
    assert.equal(after.status, "cancelled");
    assert.equal(after.approvals.every((item) => item.state === "cancelled"), true);
    assert.equal(after.questions.find((item) => item.id === asked.question.id).state, "cancelled");
    const closed = engine.ledger(campaign.id).filter((entry) => entry.kind === "campaign.cancelled").pop();
    assert.equal(closed.payload.closedQuestions.length, 1);
    assert.equal(closed.payload.closedQuestions[0], asked.question.id);
    const again = await engine.cancel(campaign.id);
    assert.equal(again.ok, false);
    assert.match(again.error, /cancelled/);
  } finally {
    cleanup();
  }
});

test("终态守卫: completed 后 approve/answerQuestion 均 campaign_terminal 409", async () => {
  const { dir, cleanup } = withTempDir("ac-approval-terminal-");
  const { engine } = makeEngine(dir, makeRunner());
  try {
    const started = await engine.startCampaign(baseRequest({ plan: { ...baseRequest().plan, verify: true } }));
    const done = await settle(engine, started.campaign.id);
    assert.equal(done.status, "completed");
    const approved = await engine.approve(done.id, { approver: "human" });
    assert.equal(approved.ok, false);
    assert.equal(approved.code, "campaign_terminal");
    assert.equal(approved.status, 409);
    const answered = await engine.answerQuestion(done.id, "q-missing", { answer: "批准", actor: panelActor() });
    assert.equal(answered.ok, false);
    assert.equal(answered.code, "campaign_terminal");
    assert.equal(engine.get(done.id).humanApproved, false);
  } finally {
    cleanup();
  }
});

test("reconcile: planned → 重新调度，不置 blocked", async () => {
  const { dir, cleanup } = withTempDir("ac-reconcile-planned-");
  const { store, engine } = makeEngine(dir, makeRunner());
  try {
    await store.init();
    const scheduled = [];
    engine.schedule = (campaign) => scheduled.push(campaign.id);
    store.saveCampaign(craftedCampaign({ id: "c_planned", status: "planned", nodes: [unitNode()] }), null, null);
    const actions = engine.reconcile();
    assert.deepEqual(actions.map((item) => item.action), ["resume-schedule"]);
    const after = engine.get("c_planned");
    assert.equal(after.status, "planned");
    assert.equal(after.blockedReason || "", "");
    assert.deepEqual(scheduled, ["c_planned"]);
    const entry = engine.ledger("c_planned").filter((item) => item.kind === "campaign.reconciled").pop();
    assert.equal(entry.payload.action, "resume-schedule");
  } finally {
    cleanup();
  }
});

test("reconcile: running 有活跃节点 → deferred + 待办问题，保留 attempts/retryable", async () => {
  const { dir, cleanup } = withTempDir("ac-reconcile-active-");
  const { store, engine } = makeEngine(dir, makeRunner());
  try {
    await store.init();
    store.saveCampaign(craftedCampaign({
      id: "c_active",
      status: "running",
      nodes: [unitNode({ status: "running", sessionId: "sess-1", attempts: 1 })],
    }), null, null);
    const actions = engine.reconcile();
    assert.deepEqual(actions.map((item) => item.action), ["awaiting-human"]);
    const after = engine.get("c_active");
    assert.equal(after.status, "awaiting-human");
    // 节点必须转 deferred：面板待决策只列 deferred 节点，awaiting-human 节点不可见。
    assert.equal(after.nodes[0].status, "deferred");
    assert.equal(after.nodes[0].deferred, true);
    assert.match(after.nodes[0].deferredReason, /插件重启：节点 u1 执行中断/);
    assert.equal(after.nodes[0].attempts, 1);
    assert.equal(after.nodes[0].retryable, true);
    assert.match(after.awaitingReason, /节点 u1 执行中断/);
    const open = after.questions.filter((item) => item.state === "open");
    assert.equal(open.length, 1, "必须落一条人类可回答的 deferral 问题");
    assert.equal(open[0].deferral, true);
    assert.deepEqual(open[0].deferredTargets, ["u1"]);
    assert.equal(open[0].reversible, false);
    assert.equal(open[0].defaultAnswer, null);
    assert.deepEqual(open[0].options.map((option) => [option.id, option.effect]), [
      ["retry", "approve"],
      ["abandon", "abandon"],
    ]);
    const entry = engine.ledger("c_active").filter((item) => item.kind === "campaign.reconciled").pop();
    assert.deepEqual(entry.payload.attempts, [{ nodeId: "u1", attempts: 1, retryable: true }]);
    assert.deepEqual(entry.payload.deferred, ["u1"]);
    assert.equal(entry.payload.questionId, open[0].id);
    assert.equal(entry.payload.reusedQuestion, false);
    assert.equal(engine.ledger("c_active").filter((item) => item.kind === "question.asked").length, 1);
  } finally {
    cleanup();
  }
});

test("reconcile: r1 workspace 重启中断自动排队；r2 仍交人工", async () => {
  const { dir, cleanup } = withTempDir("ac-reconcile-workspace-");
  const { store, engine } = makeEngine(dir, makeRunner());
  try {
    await store.init();
    const scheduled = [];
    engine.schedule = (campaign) => scheduled.push(campaign.id);
    store.saveCampaign(craftedCampaign({
      id: "c_ws_r1",
      status: "running",
      nodes: [unitNode({ status: "running", sessionId: "sess-1", attempts: 1, permission: "workspace" })],
    }), null, null);
    const safeActions = engine.reconcile();
    assert.deepEqual(safeActions.map((item) => item.action), ["restart-auto-retry"]);
    const safe = engine.get("c_ws_r1");
    assert.equal(safe.nodes[0].status, "pending");
    assert.equal(safe.nodes[0].attempts, 1, "自动重排不得偷清已有 attempts");
    assert.equal(safe.questions.length, 0, "已授权的 r1 写任务自动续跑不应问人");
    assert.deepEqual(scheduled, ["c_ws_r1"]);
    assert.equal(engine.ledger("c_ws_r1").filter((entry) => entry.kind === "approval.granted").length, 0);

    store.saveCampaign(craftedCampaign({
      id: "c_ws_r2",
      status: "running",
      taskSpec: { risk: "r2", reversible: true },
      nodes: [unitNode({ status: "running", sessionId: "sess-2", attempts: 1, permission: "workspace" })],
    }), null, null);
    const riskyActions = engine.reconcile().filter((item) => item.id === "c_ws_r2");
    assert.deepEqual(riskyActions.map((item) => item.action), ["awaiting-human"]);
    assert.equal(engine.get("c_ws_r2").nodes[0].status, "deferred", "r2 不能搭自动重排便车");
  } finally {
    cleanup();
  }
});

test("reconcile: 上一版留下的重启 workspace deferral 自动恢复，保留 attempts 与真实 actor", async () => {
  const { dir, cleanup } = withTempDir("ac-reconcile-workspace-deferred-");
  const { store, engine } = makeEngine(dir, makeRunner());
  try {
    await store.init();
    const scheduled = [];
    engine.schedule = (campaign) => scheduled.push(campaign.id);
    store.saveCampaign(craftedCampaign({
      id: "c_ws_deferred",
      status: "awaiting-human",
      awaitingReason: "插件重启：节点 u1 执行中断，需人工确认（attempts 已保留）",
      nodes: [unitNode({
        status: "deferred", deferred: true, deferredReason: "插件重启：节点 u1 执行中断（第 1 次尝试），需人工确认重试或放弃",
        attempts: 1, retryable: true, permission: "workspace", sessionId: "sess-1", restartedFrom: "running",
      })],
      questions: [{
        id: "q_restart_ws", kind: "decision", text: "【需要你决定】插件重启：需人工确认重试或放弃", state: "open",
        deferral: true, deferredTargets: ["u1"], reversible: false, defaultAnswer: null, askedAt: AT,
        options: [{ id: "retry", label: "重试", effect: "approve" }, { id: "abandon", label: "放弃", effect: "abandon" }],
      }],
    }), null, null);
    const actions = engine.reconcile();
    assert.deepEqual(actions.map((item) => item.action), ["restart-auto-retry"]);
    const after = engine.get("c_ws_deferred");
    assert.equal(after.status, "planned");
    assert.equal(after.awaitingReason, null);
    assert.equal(after.nodes[0].status, "pending");
    assert.equal(after.nodes[0].deferred, false);
    assert.equal(after.nodes[0].attempts, 1);
    const question = after.questions.find((item) => item.id === "q_restart_ws");
    assert.equal(question.state, "answered");
    assert.equal(question.answeredBy, "system:restart-reconcile");
    assert.equal(engine.ledger("c_ws_deferred").filter((entry) => entry.kind === "approval.granted").length, 0);
    assert.deepEqual(scheduled, ["c_ws_deferred"]);
    const again = engine.reconcile();
    assert.equal(again.some((item) => item.action === "restart-auto-retry"), false, "再次 reconcile 不能重复自动重排");
    assert.equal(engine.get("c_ws_deferred").nodes[0].attempts, 1, "再次 reconcile 不能改 attempts");
  } finally {
    cleanup();
  }
});

test("reconcile: 自动恢复撤回旧重启 P0 与 restart.interrupted，但不碰真实未决 P0", async () => {
  const { dir, cleanup } = withTempDir("ac-reconcile-workspace-duty-");
  const { store, engine } = makeEngine(dir, makeRunner());
  try {
    await store.init();
    engine.schedule = (campaign) => void campaign;
    const p0 = (id, text) => ({
      id, kind: "p0", text, at: AT, ackState: "unacked", ackAt: null, ackBy: null,
      requiresAck: false, ackDeadline: "2026-12-14T00:30:00.000Z", ackNonce: `nonce-${id}`,
    });
    const decision = (id, text) => ({
      id, kind: "decision", text, at: AT, ackState: "unacked", ackAt: null, ackBy: null,
      requiresAck: true, ackDeadline: "2026-12-14T00:30:00.000Z", ackNonce: `nonce-${id}`,
    });
    store.saveCampaign(craftedCampaign({
      id: "c_ws_duty_cleanup",
      status: "awaiting-human",
      awaitingReason: "插件重启：节点 u1 执行中断，需人工确认（attempts 已保留）",
      nodes: [unitNode({
        status: "deferred", deferred: true, deferredReason: "插件重启：节点 u1 执行中断，需人工确认重试或放弃",
        attempts: 1, retryable: true, permission: "workspace",
      })],
      questions: [{
        id: "q_restart_duty", kind: "decision", text: "插件重启：需人工确认", state: "open",
        deferral: true, deferredTargets: ["u1"], reversible: false, defaultAnswer: null, askedAt: AT,
        options: [{ id: "retry", label: "重试", effect: "approve" }, { id: "abandon", label: "放弃", effect: "abandon" }],
      }],
      restart: { interruptedAt: AT, nodeIds: ["u1"], reason: "restart-deferred" },
      reports: [
        p0("rep_restart", "【等待人工】插件重启：节点 u1 执行中断，需人工确认（第 1 次提醒）"),
        p0("rep_real", "生产P0：真实待处理问题"),
        decision("rep_restart_decision", "【需要你决定】插件重启：节点 u1 执行中断，需人工确认重试或放弃"),
        decision("rep_real_decision", "【需要你决定】真实待处理问题"),
      ],
    }), null, null);
    engine.syncDuty();
    const beforeKinds = engine.duty.list({ campaignId: "c_ws_duty_cleanup" })
      .filter((item) => ["open", "sent", "escalated"].includes(item.state)).map((item) => item.kind);
    assert.ok(beforeKinds.includes("restart.interrupted"));
    assert.equal(beforeKinds.filter((kind) => kind === "p0.unacked").length, 2);

    const actions = engine.reconcile();
    assert.deepEqual(actions.map((item) => item.action), ["restart-auto-retry"]);
    const after = engine.get("c_ws_duty_cleanup");
    assert.equal(after.restart, null, "已自动重排的重启标记不能继续产生 duty");
    const restarted = after.reports.find((report) => report.id === "rep_restart");
    assert.equal(restarted.ackState, "superseded");
    assert.equal(restarted.ackBy, "system:restart-reconcile");
    const restartedDecision = after.reports.find((report) => report.id === "rep_restart_decision");
    assert.equal(restartedDecision.ackState, "superseded");
    assert.equal(restartedDecision.ackReason, "restart-recovery");
    assert.ok(after.resumedAt, "自动恢复应留下 resume 时间点，旧报告不进入下一轮 ack 窗口");
    const real = after.reports.find((report) => report.id === "rep_real");
    assert.equal(real.ackState, "unacked", "真实未决 P0 不能被重启清理顺带吞掉");
    const realDecision = after.reports.find((report) => report.id === "rep_real_decision");
    assert.equal(realDecision.ackState, "unacked", "真实 decision 不能被重启清理顺带吞掉");
    const activeKinds = engine.duty.list({ campaignId: "c_ws_duty_cleanup" })
      .filter((item) => ["open", "sent", "escalated"].includes(item.state)).map((item) => item.kind);
    assert.equal(activeKinds.includes("restart.interrupted"), false);
    assert.equal(activeKinds.filter((kind) => kind === "p0.unacked").length, 1);
    assert.equal(engine.ledger("c_ws_duty_cleanup").filter((entry) => entry.kind === "approval.granted").length, 0);
  } finally {
    cleanup();
  }
});

test("reconcile: 清掉上一版已重排后遗留的 restart-recovery 证据与旧 duty", async () => {
  const { dir, cleanup } = withTempDir("ac-reconcile-workspace-duty-legacy-");
  const { store, engine } = makeEngine(dir, makeRunner());
  try {
    await store.init();
    engine.schedule = (campaign) => void campaign;
    store.saveCampaign(craftedCampaign({
      id: "c_ws_duty_legacy",
      status: "running",
      policy: { retryLimit: 3 },
      nodes: [unitNode({ status: "pending", attempts: 2, permission: "workspace" })],
      restart: { interruptedAt: AT, nodeIds: ["u1"], reason: "restart-deferred-auto-retry" },
      reports: [{
        id: "rep_restart_legacy", kind: "p0", text: "【等待人工】插件重启：节点 u1 执行中断",
        at: AT, ackState: "unacked", requiresAck: false, ackNonce: "nonce-legacy",
      }],
    }), null, null);
    engine.syncDuty();
    assert.equal(engine.duty.list({ campaignId: "c_ws_duty_legacy" })
      .filter((item) => ["open", "sent", "escalated"].includes(item.state)).length, 2);
    const actions = engine.reconcile();
    assert.equal(actions.filter((item) => item.action === "restart-duty-cleanup").length, 1);
    const after = engine.get("c_ws_duty_legacy");
    assert.equal(after.restart, null);
    assert.equal(after.reports[0].ackState, "superseded");
    assert.equal(engine.duty.list({ campaignId: "c_ws_duty_legacy" })
      .filter((item) => ["open", "sent", "escalated"].includes(item.state)).length, 0);
    assert.equal(after.nodes[0].status, "pending");
    assert.equal(after.nodes[0].attempts, 2);
  } finally {
    cleanup();
  }
});

test("reconcile: 旧重启 decision 触发的 report_gate 只解除自己的旧闸，保留真实未决", async () => {
  const { dir, cleanup } = withTempDir("ac-reconcile-restart-report-gate-");
  const { store, engine } = makeEngine(dir, makeRunner());
  try {
    await store.init();
    const scheduled = [];
    engine.schedule = (campaign) => scheduled.push(campaign.id);
    const decision = (id, text, ackState = "unacked") => ({
      id, kind: "decision", text, at: AT, ackState, requiresAck: true, ackNonce: `nonce-${id}`,
      ackDeadline: "2026-12-14T00:30:00.000Z",
      ...(ackState === "gate-blocked" ? { ackBlockedAt: AT, ackBlockedReason: "ack-timeout" } : {}),
    });
    for (const withRestartMarker of [true, false]) {
      const id = `c_restart_gate_${withRestartMarker ? "marker" : "answered"}`;
      store.saveCampaign(craftedCampaign({
        id,
        status: "blocked",
        blockSeq: 1,
        blocked: {
          code: "report_gate",
          reason: "P0 汇报未确认：rep_gate 超过 30 分钟确认窗口，已停批等待人类确认",
          evidence: { reportId: "rep_gate", reason: "ack-timeout", waitedMs: 1847266 },
          blockSeq: 1,
          at: AT,
          category: "awaiting_human",
        },
        nodes: [
          unitNode({ status: "pending", attempts: 2, permission: "workspace" }),
          unitNode({ id: "verify", kind: "verify", title: "独立验收", status: "pending", attempts: 2,
            permission: "readonly", deps: ["u1"] }),
        ],
        questions: [{
          id: "q_auto_retry", kind: "decision", text: "【需要你决定】插件重启：需人工确认重试或放弃",
          state: "answered", deferral: true, answer: "retry", answeredBy: "system:restart-reconcile",
          answeredAt: "2026-12-21T16:40:50.000Z",
        }],
        reports: [
          decision("rep_gate", "【需要你决定】插件重启：节点 u1 执行中断，需人工确认重试或放弃", "gate-blocked"),
          decision("rep_restart_decision", "【需要你决定】插件重启：节点 u1 执行中断，需人工确认重试或放弃"),
          { id: "rep_restart_p0", kind: "p0", text: "【等待人工】插件重启：节点 u1 执行中断",
            at: AT, ackState: "unacked", requiresAck: false, ackNonce: "nonce-restart-p0" },
          decision("rep_real_decision", "【需要你决定】真实待处理问题"),
          { id: "rep_real_p0", kind: "p0", text: "【P0】真实待处理问题",
            at: AT, ackState: "unacked", requiresAck: false, ackNonce: "nonce-real-p0" },
        ],
        ...(withRestartMarker ? {
          restart: { interruptedAt: "2026-12-21T16:40:50.000Z", nodeIds: ["u1"], reason: "restart-deferred-auto-retry" },
        } : {}),
      }), null, null);
      const actions = engine.reconcile();
      assert.equal(actions.filter((item) => item.id === id && item.action === "restart-duty-cleanup").length, 1);
      const after = engine.get(id);
      assert.equal(after.status, "planned");
      assert.equal(after.blocked, null);
      assert.equal(after.blockedHistory.at(-1).code, "report_gate", "旧闸仍留历史，不抹掉事实");
      assert.equal(after.restart, null);
      assert.ok(after.resumedAt);
      for (const reportId of ["rep_gate", "rep_restart_decision", "rep_restart_p0"]) {
        const report = after.reports.find((item) => item.id === reportId);
        assert.equal(report.ackState, "superseded", reportId);
        assert.equal(report.ackBy, "system:restart-reconcile");
        assert.equal(report.ackReason, "restart-recovery");
      }
      assert.equal(after.reports.find((item) => item.id === "rep_real_decision").ackState, "unacked");
      assert.equal(after.reports.find((item) => item.id === "rep_real_p0").ackState, "unacked");
      assert.equal(scheduled.includes(id), true, "清掉旧闸后应重新进入调度");
      assert.equal(engine.guardReportAcks(after), false, "恢复前的旧报告不能再次触发 ack 窗口");
      const ledger = engine.ledger(id);
      assert.equal(ledger.filter((entry) => entry.kind === "campaign.resumed"
        && entry.payload.reason === "restart-report-gate-recovery").length, 1);
      assert.equal(ledger.filter((entry) => entry.kind === "approval.granted").length, 0);
    }
  } finally {
    cleanup();
  }
});

test("reconcile: 自动恢复过的 campaign 若被真实 decision 停批，不能借重启清理解闸", async () => {
  const { dir, cleanup } = withTempDir("ac-reconcile-real-report-gate-");
  const { store, engine } = makeEngine(dir, makeRunner());
  try {
    await store.init();
    const scheduled = [];
    engine.schedule = (campaign) => scheduled.push(campaign.id);
    store.saveCampaign(craftedCampaign({
      id: "c_real_report_gate",
      status: "blocked",
      blockSeq: 1,
      blocked: {
        code: "report_gate",
        reason: "P0 汇报未确认：rep_real_gate 超过 30 分钟确认窗口，已停批等待人类确认",
        evidence: { reportId: "rep_real_gate", reason: "ack-timeout", waitedMs: 1847266 },
        blockSeq: 1,
        at: AT,
        category: "awaiting_human",
      },
      questions: [{
        id: "q_auto_retry", kind: "decision", text: "【需要你决定】插件重启：需人工确认重试或放弃",
        state: "answered", deferral: true, answer: "retry", answeredBy: "system:restart-reconcile",
        answeredAt: "2026-12-21T16:40:50.000Z",
      }],
      reports: [{
        id: "rep_real_gate", kind: "decision", text: "【需要你决定】真实待处理问题",
        at: AT, ackState: "gate-blocked", requiresAck: true, ackNonce: "nonce-real-gate",
        ackBlockedAt: AT, ackBlockedReason: "ack-timeout",
      }],
      nodes: [unitNode({ status: "running", attempts: 2, permission: "workspace" })],
    }), null, null);
    engine.reconcile();
    const after = engine.get("c_real_report_gate");
    assert.equal(after.status, "blocked");
    assert.equal(after.blocked.code, "report_gate");
    assert.equal(after.reports[0].ackState, "gate-blocked");
    assert.equal(scheduled.includes("c_real_report_gate"), false);
  } finally {
    cleanup();
  }
});

test("reconcile: 已有 deferral 问题 → 合并 deferredTargets，不重复 ask", async () => {
  const { dir, cleanup } = withTempDir("ac-reconcile-active-merge-");
  const { store, engine } = makeEngine(dir, makeRunner());
  const existing = {
    id: "q-existing",
    kind: "decision",
    text: "旧问题",
    options: [],
    reversible: false,
    deferral: true,
    deferredTargets: ["u0"],
    state: "open",
    askedAt: AT,
  };
  try {
    await store.init();
    store.saveCampaign(craftedCampaign({
      id: "c_active_merge",
      status: "running",
      questions: [existing],
      nodes: [
        unitNode({ id: "u1", status: "running", sessionId: "sess-1", attempts: 2 }),
        unitNode({ id: "u2", status: "running", sessionId: "sess-2", attempts: 0 }),
      ],
    }), null, null);
    const actions = engine.reconcile();
    assert.deepEqual(actions.map((item) => item.action), ["awaiting-human"]);
    const after = engine.get("c_active_merge");
    assert.equal(after.questions.filter((item) => item.state === "open" && item.deferral).length, 1);
    assert.deepEqual(after.questions[0].deferredTargets, ["u0", "u1", "u2"]);
    assert.equal(after.nodes.find((node) => node.id === "u1").status, "deferred");
    assert.equal(after.nodes.find((node) => node.id === "u2").status, "deferred");
    assert.equal(engine.ledger("c_active_merge").filter((item) => item.kind === "question.asked").length, 0);
    const entry = engine.ledger("c_active_merge").filter((item) => item.kind === "campaign.reconciled").pop();
    assert.equal(entry.payload.questionId, "q-existing");
    assert.equal(entry.payload.reusedQuestion, true);
  } finally {
    cleanup();
  }
});

test("reconcile: running 无活跃会话 → 保留节点并重新调度", async () => {
  const { dir, cleanup } = withTempDir("ac-reconcile-resume-");
  const { store, engine } = makeEngine(dir, makeRunner());
  try {
    await store.init();
    const scheduled = [];
    engine.schedule = (campaign) => scheduled.push(campaign.id);
    store.saveCampaign(craftedCampaign({ id: "c_resume", status: "running", nodes: [unitNode()] }), null, null);
    const actions = engine.reconcile();
    assert.deepEqual(actions.map((item) => item.action), ["resume-schedule"]);
    assert.equal(engine.get("c_resume").status, "planned");
    assert.deepEqual(scheduled, ["c_resume"]);
  } finally {
    cleanup();
  }
});

test("reconcile: listening 保持、paused 保持、awaiting-human 补投过期审批", async () => {
  const { dir, cleanup } = withTempDir("ac-reconcile-keep-");
  const { store, engine } = makeEngine(dir, makeRunner());
  try {
    await store.init();
    store.saveCampaign(craftedCampaign({ id: "c_listen", status: "listening", nodes: [unitNode({ status: "completed" })] }), null, null);
    store.saveCampaign(craftedCampaign({ id: "c_paused", status: "paused", nodes: [unitNode()] }), null, null);
    store.saveCampaign(craftedCampaign({
      id: "c_await",
      status: "awaiting-human",
      approvals: [{ requestId: "req-old", state: "pending", action: "campaign.launch", scope: "旧范围", risk: "r2", expiresAt: engine.nowMs() - 1 }],
      questions: [{ id: "q-old", kind: "decision", state: "open", text: "还批准吗", options: [], askedAt: AT }],
    }), null, null);
    const actions = engine.reconcile();
    assert.deepEqual(actions.map((item) => `${item.id}:${item.action}`).sort(), [
      "c_await:redeliver",
      "c_listen:keep-listening",
      "c_paused:keep-paused",
    ]);
    assert.equal(engine.get("c_listen").status, "listening");
    assert.equal(engine.get("c_paused").status, "paused");
    const await_ = engine.get("c_await");
    assert.equal(await_.status, "awaiting-human");
    assert.equal(await_.approvals[0].state, "expired");
    assert.equal(await_.questions[0].deliveryState, "unsupervised");
    assert.equal(await_.questions[0].pendingDelivery.attempts, 1);
    const kinds = ledgerKinds(engine, "c_await");
    assert.equal(kinds.includes("approval.expired"), true);
    assert.equal(kinds.includes("campaign.redelivered"), true);
  } finally {
    cleanup();
  }
});

test("deferForHuman: 混合风险只延期不可逆子图，可逆部分继续运行", async () => {
  const { dir, cleanup } = withTempDir("ac-defer-mixed-");
  const { store, engine } = makeEngine(dir, makeRunner());
  try {
    await store.init();
    store.saveCampaign(craftedCampaign({
      id: "c_mixed",
      status: "planned",
      nodes: [
        unitNode({ id: "u1", risk: "r1", reversible: true }),
        unitNode({ id: "u2", risk: "r3", reversible: false }),
        { id: "v1", kind: "verify", title: "验收", taskText: "verify", deps: ["u2"], status: "pending", sessionId: null },
      ],
    }), null, null);
    const campaign = store.getCampaign("c_mixed");
    const ok = engine.deferForHuman(campaign, "r3");
    assert.equal(ok, true);
    assert.equal(campaign.status, "running");
    assert.equal(campaign.partiallyDeferred, true);
    assert.deepEqual(campaign.deferredUnits, ["u2"]);
    const u1 = campaign.nodes.find((node) => node.id === "u1");
    assert.equal(u1.status, "pending");
    const u2 = campaign.nodes.find((node) => node.id === "u2");
    const v1 = campaign.nodes.find((node) => node.id === "v1");
    assert.equal(u2.status, "deferred");
    assert.equal(v1.status, "deferred");
    const question = campaign.questions.find((item) => item.deferral === true);
    assert.ok(question);
    assert.deepEqual(question.deferredTargets.sort(), ["u2", "v1"]);
    const kinds = ledgerKinds(engine, campaign.id);
    assert.equal(kinds.includes("campaign.partially-deferred"), true);
    assert.equal(kinds.includes("question.asked"), true);
  } finally {
    cleanup();
  }
});
test("approve: 可信人类可显式调整批准范围（scopeAdjusted + 新 grant），agent 仍拒绝", async () => {
  const { dir, cleanup } = withTempDir("ac-approval-human-scope-");
  const { engine } = makeEngine(dir, makeRunner());
  try {
    const campaign = await startStrictR2(engine);
    const result = await engine.approve(campaign.id, {
      approver: "human",
      actor: panelActor(),
      scope: "只允许修改 docs/ 下的文件",
    });
    assert.equal(result.ok, true, result.error);
    assert.equal(result.grant.scope, "只允许修改 docs/ 下的文件");
    assert.equal(result.grant.scopeAdjusted, true);
    assert.equal(result.grant.approvedScope, "只允许修改 docs/ 下的文件");
    assert.equal(result.grant.origin, "panel");
    assert.ok(result.proof, "调整范围也必须产生 grant 凭证");
    const after = engine.get(campaign.id);
    assert.equal(after.humanApproved, true);
    assert.equal(after.approvals.filter((item) => item.state === "grant").length, 1);
    assert.equal(after.approvals.find((item) => item.state === "grant").scopeAdjusted, true);
    assert.equal(after.approvals.find((item) => item.requestId === result.grant.requestId && item.state === "granted").approverKind, "human");
  } finally {
    cleanup();
  }
});

test("approve: answer 批准后再 approve 不会产生重复 grant/待批请求", async () => {
  const { dir, cleanup } = withTempDir("ac-approval-dedupe-");
  const { engine } = makeEngine(dir, makeRunner());
  try {
    const started = await engine.startCampaign(baseRequest({
      taskSpec: RISK_SPEC("r3"),
      policy: { autonomy: "strict" },
    }));
    const campaign = await settle(engine, started.campaign.id);
    engine.deferForHuman(campaign, "r3");
    const question = campaign.questions.find((item) => item.state === "open" && item.deferral === true);
    assert.ok(question, "r3 延期应生成待决策问题");
    const answered = await engine.answerQuestion(campaign.id, question.id, {
      answer: { id: "approve" },
      actor: panelActor(),
    });
    assert.equal(answered.ok, true, answered.error);
    assert.ok(answered.grant, "回答批准应产生 grant");
    const second = await engine.approve(campaign.id, { approver: "human", actor: panelActor() });
    assert.equal(second.ok, false);
    assert.equal(second.code, "approval_not_found");
    const after = engine.get(campaign.id);
    const grants = after.approvals.filter((item) => item.state === "grant" && item.requestId === answered.grant.requestId);
    assert.equal(grants.length <= 1, true);
    assert.equal(after.approvals.filter((item) => item.state === "pending").length, 0);
  } finally {
    cleanup();
  }
});

test("answer: agent 批准 r2 问题 → 403 且不留 grant/不改 pending；人类批准才放行", async () => {
  const { dir, cleanup } = withTempDir("ac-approval-agent-pending-");
  const { engine } = makeEngine(dir, makeRunner());
  try {
    const started = await engine.startCampaign(baseRequest({
      taskSpec: RISK_SPEC("r2"),
      policy: { autonomy: "auto" },
      plan: { ...baseRequest().plan, verify: true },
    }));
    assert.equal(started.ok, true, JSON.stringify(started.errors));
    const campaign = await settle(engine, started.campaign.id);
    assert.equal(campaign.status, "awaiting-human");
    const question = campaign.questions.find((item) => item.state === "open" && item.deferral === true);
    assert.ok(question, "r2 延后应生成待决策问题");
    const pendingBefore = campaign.approvals.filter((item) => item.state === "pending");
    assert.equal(pendingBefore.length > 0, true, "r2 auto 应有待批请求");
    const answered = await engine.answerQuestion(campaign.id, question.id, {
      answer: { id: "approve" },
      actor: toolActor("supervisor-agent"),
    });
    assert.equal(answered.ok, false);
    assert.equal(answered.code, "human_grant_required");
    assert.equal(answered.status, 403);
    const after = engine.get(campaign.id);
    assert.equal(after.approvals.some((item) => item.state === "grant" && item.selfDecided === true), false);
    assert.equal(after.approvals.filter((item) => item.state === "pending").length, pendingBefore.length);
    assert.equal(after.questions.find((item) => item.id === question.id).state, "open");
    assert.equal(after.status, "awaiting-human");
    assert.ok(!after.selfDecided);
    // 人类 panel 批准仍可放行并完成。
    const human = await engine.answerQuestion(campaign.id, question.id, {
      answer: { id: "approve" },
      actor: panelActor(),
    });
    assert.equal(human.ok, true, human.error);
    assert.equal(human.grant?.selfDecided, false);
    const done = await settle(engine, campaign.id);
    assert.equal(done.status, "completed");
  } finally {
    cleanup();
  }
});

test("reconcile+approve: 重启后 deferred 节点批准重试必须真正派发并完成", async () => {
  const { dir, cleanup } = withTempDir("ac-restart-dispatch-");
  const runner = makeRunner();
  const { store, engine } = makeEngine(dir, runner);
  try {
    await store.init();
    store.saveCampaign(craftedCampaign({
      id: "c_restart_dispatch",
      status: "running",
      nodes: [unitNode({ status: "running", sessionId: "sess-dead", attempts: 1, startedAt: AT })],
    }), null, null);
    const actions = engine.reconcile();
    assert.deepEqual(actions.map((item) => item.action), ["awaiting-human"]);
    const question = engine.get("c_restart_dispatch").questions.find((item) => item.state === "open");
    assert.ok(question, "重启后必须有 deferral 决策");
    const answered = await engine.answerQuestion("c_restart_dispatch", question.id, { answer: { id: "retry" }, actor: panelActor() });
    assert.equal(answered.ok, true, JSON.stringify(answered));
    await waitFor(
      () => engine.get("c_restart_dispatch").nodes[0].status === "completed",
      { timeoutMs: 5000, label: "restart 后节点派发并完成" },
    );
    const done = engine.get("c_restart_dispatch");
    assert.equal(done.nodes[0].status, "completed");
    assert.ok((done.nodes[0].attempts || 0) >= 1);
    assert.ok(engine.ledger("c_restart_dispatch").some((entry) => entry.kind === "node.started"), "必须有 node.started 台账");
  } finally {
    cleanup();
  }
});
