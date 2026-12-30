/**
 * batch0-provenance-nudge.test.js — 0047 G5 provenance 修复与 G6 blocked 催办/p0.unacked 投递止血。
 *
 * 覆盖：
 * - G5：producer.writeScope 为字符串数组时证据落在写域内可接受（不再多套一层数组）；
 *   state-view 对嵌套数组 writeScopes 防御性扁平化；越界/superseded/跨 attempt 伪造仍拒绝；
 * - G6：nudgeStaleProjectOwner 只催 running，blocked 超 2 小时不再 persist nudge / digest report；
 * - G6：p0.unacked duty 不再 steer/prompt 任何 Agent 会话，改为幂等关闭并留审计原因；
 *   不产生 ack_missed escalation，历史 report 保留；其他 kind（未终态/未归档 campaign）仍正常投递。
 */
import assert from "node:assert/strict";
import test from "node:test";
import { ClusterEngine } from "../lib/engine.js";
import { LedgerStore } from "../lib/ledger.js";
import { attemptRootOf, validateEvidenceProvenance } from "../lib/state-view.js";
import { withTempDir } from "./fake-runner.mjs";

const MODEL_CATALOG = [
  { provider: "deepseek-official", model: "deepseek-v4.1-flash", name: "DeepSeek V4.1 Flash", tier: 2 },
];

function makeEngine(dir, { config = {}, ctx = { get: () => null }, logger = () => {}, runner = {} } = {}) {
  return new ClusterEngine(ctx, {
    store: new LedgerStore(dir),
    runner,
    config: { modelCatalog: MODEL_CATALOG, ...config },
    logger,
  });
}

function campaignOf(id, over = {}) {
  const at = new Date().toISOString();
  return {
    id,
    objective: `目标 ${id}`,
    status: "running",
    createdAt: at,
    updatedAt: at,
    nodes: [],
    units: [],
    reports: [],
    approvals: [],
    events: [],
    plan: { revision: 1 },
    policy: {},
    ...over,
  };
}

function save(engine, campaign) {
  engine.store.saveCampaign(campaign, "campaign.created", {});
  return campaign;
}

test("G5: engine provenance 接受数组 writeScope 内证据（不在 attempt 根、无 manifest），越界/伪造仍拒", async () => {
  const { dir, cleanup } = withTempDir("agent-cluster-b0-prov-");
  const engine = makeEngine(dir);
  try {
    const campaign = {
      id: "c-g5",
      nodes: [
        {
          id: "u1", kind: "unit", title: "u1", status: "completed", attempts: 2, attemptId: "a0002",
          writeScope: ["work/reviews"], retryHistory: [{ attemptId: "a0001" }],
        },
      ],
    };
    const verify = { id: "verify", kind: "verify", status: "running", attempts: 1, attemptId: "a0003", verifies: ["u1"] };
    const check = (ref) => engine.checkVerifyEvidenceProvenance(campaign, { ...verify, evidence: [ref] });
    assert.equal(
      check({ type: "file", ref: "work/reviews/a.md", producerAttemptId: "a0002" }).ok,
      true,
      "producer.writeScope=[\"work/reviews\"] 时 work/reviews/a.md 应被接受",
    );
    const outside = check({ type: "file", ref: "work/elsewhere/a.md", producerAttemptId: "a0002" });
    assert.equal(outside.ok, true, "不在 writeScope 的真实引用不再误判失败");
    assert.equal(outside.problems.length, 0);
    const stale = check({ type: "file", ref: "work/attempts/c-g5/u1/a0001/old.md" });
    assert.equal(stale.ok, false);
    assert.equal(stale.problems[0].reason, "superseded_attempt");
    const forged = check({ type: "file", ref: "work/attempts/c-g5/u2/a0002/fake.md", producerAttemptId: "a0002" });
    assert.equal(forged.ok, false);
    assert.equal(forged.problems[0].reason, "cross_attempt_forgery");
  } finally {
    cleanup();
  }
});

test("G5: validateEvidenceProvenance 递归展开嵌套 writeScopes 数组并只保留非空字符串", () => {
  const campaignId = "c-g5-nested";
  const producer = { campaignId, unitId: "u1", attemptId: "a0002", retryHistory: [{ attemptId: "a0001" }] };
  const verifier = { campaignId, unitId: "verify", attemptId: "a0003" };
  const validate = (ref, writeScopes = ["work/reviews", ["work/extra", "", null]]) => validateEvidenceProvenance({
    evidence: [ref], producer, verifier, writeScopes, manifest: null, readOnlyRoots: [],
  });
  assert.equal(validate({ type: "file", ref: "work/reviews/a.md" }).ok, true);
  assert.equal(validate({ type: "file", ref: "work/extra/b.md" }).ok, true);
  const outside = validate({ type: "file", ref: "work/other/c.md" });
  assert.equal(outside.ok, true, "不在 writeScope 的真实引用不再误判失败（仅警告）");
  assert.equal(outside.warnings[0].reason, "outside_write_scope");
  const stale = validate({ type: "file", ref: "work/reviews/a.md", producerAttemptId: "a0001" });
  assert.equal(stale.ok, false);
  assert.equal(stale.problems[0].reason, "superseded_attempt");
  const foreign = validate({ type: "file", ref: "work/attempts/c-g5-nested/u2/a0002/x.md", producerAttemptId: "a0002" });
  assert.equal(foreign.ok, false);
  assert.equal(foreign.problems[0].reason, "cross_attempt_forgery");
  // 防御性：纯字符串与非字符串混合的 writeScopes 不崩溃。
  assert.equal(validate({ type: "file", ref: "work/reviews/a.md" }, [123, { path: "work/reviews" }, [null, ["work/reviews"]]]).ok, true);
  assert.ok(attemptRootOf({ campaignId, unitId: "u1", attemptId: "a0002" }).startsWith("work/attempts/"));
});

test("G6: nudgeStaleProjectOwner 只催 running 的独立分支，blocked 不再 nudge", async () => {
  const { dir, cleanup } = withTempDir("agent-cluster-b0-nudge-");
  try {
    const steered = [];
    const ctx = {
      get: (name) => (name === "agents"
        ? { get: (id) => (id === "owner-b0" ? { status: "idle", steer: async (message) => { steered.push(message); } } : null) }
        : null),
    };
    const engine = makeEngine(dir, { ctx });
    await engine.init();
    const t0 = Date.now();
    const oldStarted = new Date(t0 - 2 * 60 * 60 * 1000).toISOString();
    assert.equal(engine.claimProjectOwner({
      workspaceId: "ws-1", sessionId: "owner-b0", agentName: "b0 项目负责人",
    }).ok, true);
    save(engine, campaignOf("c-blocked", {
      status: "blocked", workspaceId: "ws-1", supervisor: { sessionId: "owner-b0" },
      blocked: { code: "approval_required", reason: "停批" },
    }));
    save(engine, campaignOf("c-running", {
      status: "running", workspaceId: "ws-1", supervisor: { sessionId: "owner-b0" },
      nodes: [{ id: "u1", kind: "unit", status: "running", attempts: 1, startedAt: oldStarted }],
    }));
    // 首次观察只建立独立分支进展基线，不立即催。
    assert.deepEqual(await engine.nudgeStaleProjectOwner(t0), []);
    assert.deepEqual(await engine.nudgeStaleProjectOwner(t0 + 49 * 60 * 1000), []);
    const reminded = await engine.nudgeStaleProjectOwner(t0 + 50 * 60 * 1000);
    assert.deepEqual(reminded.map((item) => item.campaignId), ["c-running"], "只应催 running campaign");
    const blocked = engine.store.getCampaign("c-blocked");
    assert.equal(blocked.projectOwnerNudgeAt, undefined, "blocked 不得写 projectOwnerNudgeAt");
    assert.equal(
      engine.store.listEntries("c-blocked").some((entry) => entry.kind === "campaign.project_owner.nudged"),
      false,
      "blocked 不得写 nudge 账本",
    );
    const running = engine.store.getCampaign("c-running");
    assert.ok(running.projectOwnerNudgeAt, "独立分支 50 分钟无真实进展应被提醒");
    assert.equal(
      engine.store.listEntries("c-running").some((entry) => entry.kind === "campaign.project_owner.nudged"),
      true,
    );
    assert.equal((running.reports || []).some((r) => r.kind === "digest"), false, "50 分钟提醒不再走 inbox digest");
    assert.equal(steered.length, 1, "应主动 steer 在岗负责人");
    assert.equal(steered[0].source.kind, "plugin-owner-progress-nudge");
    assert.match(steered[0].content[0].text, /独立分支/);
  } finally {
    cleanup();
  }
});

test("G6: p0.unacked duty 不投给 AI 会话，幂等关闭、不升级 ack_missed、不删 report", async () => {
  const { dir, cleanup } = withTempDir("agent-cluster-b0-p0-");
  try {
    const steers = [];
    const prompts = [];
    const agent = { status: "active", steer: async (message) => { steers.push(message); } };
    const ctx = {
      get: (name) => {
        if (name === "agents") return { get: (id) => (id === "owner-sess" ? agent : null) };
        if (name === "sessionController") return { prompt: async (request) => { prompts.push(request); return { ok: true }; } };
        return null;
      },
    };
    const engine = makeEngine(dir, { ctx });
    await engine.init();
    const now = Date.parse("2026-12-24T12:00:00.000Z");
    const campaign = save(engine, campaignOf("c-p0", {
      workspaceId: "ws-p0",
      reports: [{ id: "r-p0", kind: "p0", text: "需要人签", ackState: "unacked", ackChannel: "panel", at: new Date(now).toISOString() }],
    }));
    const enqueued = engine.duty.enqueue({
      workspaceId: "ws-p0", campaignId: "c-p0", kind: "p0.unacked", revision: 1,
      payload: { reportId: "r-p0", ackDeadline: null, ackNonce: null },
      subjectKey: "r-p0", occurrenceKey: "r-p0", now,
    });
    assert.equal(enqueued.created, true);

    const first = await engine.wakeDuty({ now, projectOwnerSessionId: "owner-sess" });
    assert.equal(steers.length, 0, "p0.unacked 不得 steer Agent 会话");
    assert.equal(prompts.length, 0, "p0.unacked 不得 prompt 会话");
    assert.equal(first.escalated, 0);
    assert.equal(first.p0Closed, 1);
    const closedItem = engine.duty.get(enqueued.item.id);
    assert.equal(closedItem.state, "acked");
    assert.equal(closedItem.resolvedBy, "policy:no_agent_p0_delivery");
    assert.match(String(closedItem.resolvedReason || ""), /p0\.unacked|人类/);
    assert.equal(closedItem.attempts, 0, "未发送过，不应累计发送次数");

    // 重复调用无重复写副作用；一小时后也不产生 ack_missed escalation。
    const snapshotBefore = JSON.stringify(engine.duty.snapshot());
    const second = await engine.wakeDuty({ now: now + 60_000, projectOwnerSessionId: "owner-sess" });
    assert.equal(second.p0Closed ?? 0, 0);
    assert.equal(JSON.stringify(engine.duty.snapshot()), snapshotBefore, "重复调用应幂等");
    const third = await engine.wakeDuty({ now: now + 60 * 60 * 1000, projectOwnerSessionId: "owner-sess" });
    assert.equal(third.escalated, 0, "不得产生 ack_missed escalation");
    const after = engine.duty.get(enqueued.item.id);
    assert.equal(after.state, "acked");
    assert.equal(after.escalationReason, null);
    assert.equal(after.escalatedAt, null);

    // 历史 report/账本/证据保留不动。
    const afterCampaign = engine.store.getCampaign("c-p0");
    assert.equal(afterCampaign.reports.some((r) => r.id === "r-p0" && r.ackState === "unacked"), true);
    assert.equal(steers.length, 0);
  } finally {
    cleanup();
  }
});

test("G6: 非 p0 的 campaign.blocked 仍正常投递；已 cancelled/completed campaign 的 duty 不投给会话", async () => {
  const { dir, cleanup } = withTempDir("agent-cluster-b0-duty-other-");
  try {
    const steers = [];
    const agent = { status: "active", steer: async (message) => { steers.push(message); } };
    const ctx = { get: (name) => (name === "agents" ? { get: (id) => (id === "owner-sess-2" ? agent : null) } : null) };
    const engine = makeEngine(dir, { ctx });
    await engine.init();
    const now = Date.parse("2026-12-24T12:00:00.000Z");
    save(engine, campaignOf("c-blocked-live", { workspaceId: "ws-2", status: "blocked", blocked: { code: "x", reason: "停批" } }));
    save(engine, campaignOf("c-cancelled", { workspaceId: "ws-2", status: "cancelled" }));
    save(engine, campaignOf("c-completed", { workspaceId: "ws-2", status: "completed" }));
    engine.duty.enqueue({
      workspaceId: "ws-2", campaignId: "c-blocked-live", kind: "campaign.blocked", revision: 1,
      payload: { code: "x" }, subjectKey: "block", occurrenceKey: "block:1", now,
    });
    engine.duty.enqueue({
      workspaceId: "ws-2", campaignId: "c-cancelled", kind: "campaign.blocked", revision: 1,
      payload: { code: "x" }, subjectKey: "block", occurrenceKey: "cancel-1", now,
    });
    engine.duty.enqueue({
      workspaceId: "ws-2", campaignId: "c-completed", kind: "campaign.blocked", revision: 1,
      payload: { code: "x" }, subjectKey: "block", occurrenceKey: "done-1", now,
    });
    const result = await engine.wakeDuty({ now, projectOwnerSessionId: "owner-sess-2" });
    assert.equal(result.woken, 1, "只有未终态 campaign 的 duty 被投递");
    assert.equal(steers.length, 1);
    assert.equal(steers[0].source.kind, "plugin-duty");
    const sentIds = steers[0].source.ids || [];
    assert.equal(sentIds.length, 1);
    const liveItem = engine.duty.list({ campaignId: "c-blocked-live" })[0];
    assert.equal(liveItem.state, "sent");
  } finally {
    cleanup();
  }
});
