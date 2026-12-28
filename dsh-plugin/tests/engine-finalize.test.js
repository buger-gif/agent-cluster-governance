/**
 * engine-finalize.test.js — B8 收口契约（task-27）
 *
 * 覆盖：finalize 状态矩阵与残留清理、usage/scorecard 的 unknown≠0、失败重试（新 attempt +
 * 下游派生物失效）、重新验收（unit stale + verify 回 pending，新 attempt）、可移植导出
 * （manifest/账本片段/链头证明/正文可选）以及 dispose 后的 fail-closed。
 *
 * 只使用本地临时目录，不触碰真实 ~/.dsh/storages。
 */
import assert from "node:assert/strict";
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { ClusterEngine } from "../lib/engine.js";
import { LedgerStore, digestResult, sha256 } from "../lib/ledger.js";
import { normalizeEnvelope } from "../lib/artifacts.js";

const MODEL_CATALOG = [
  { provider: "moonshot", model: "kimi-k3", name: "Kimi K3", tier: 3, family: "moonshot", capabilities: { reasoning: 3, coding: 3, research: 2, vision: 1, formal: 1, longContext: 3, toolUse: 3 } },
  { provider: "deepseek-official", model: "deepseek-v4.1-flash", name: "DeepSeek V4.1 Flash", tier: 2, family: "deepseek", capabilities: { reasoning: 2, coding: 3, research: 2, vision: 0, formal: 1, longContext: 3, toolUse: 3 } },
];

const TERMINAL = ["completed", "blocked", "cancelled", "awaiting-human", "deferred", "listening"];

function evidence(ref) {
  return [{ type: "file", ref, note: "自测证据" }];
}

function withTempDir(prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

function fakeCtx() {
  return { get: (name) => (name === "agents" ? { get: () => ({ status: "idle", followup: async () => {}, steer: async () => {} }) } : null) };
}

function baseRequest(over = {}) {
  const base = {
    objective: "收口自测",
    workspacePath: "/tmp/agent-cluster-finalize",
    owner: { sessionId: "sess-root", name: "lead" },
    singleInterface: { sessionId: "sess-root" },
    supervisor: { sessionId: "sess-root", name: "lead" },
    stage: "S1",
    plan: { units: [{ title: "单元一", prompt: "做一" }], verify: true },
    taskSpec: {
      uncertainty: "low", coupling: "independent", writeMode: "readOnly", risk: "r1",
      oracle: "semantic", duration: "oneShot", shape: "homogeneous",
    },
    verification: { independentFamily: false },
  };
  return {
    ...base,
    ...over,
    plan: over.plan || base.plan,
    taskSpec: { ...base.taskSpec, ...(over.taskSpec || {}) },
    verification: { ...base.verification, ...(over.verification || {}) },
  };
}

function makeEngine(runner, config = {}) {
  const dir = config.stateDir || mkdtempSync(join(tmpdir(), "agent-cluster-finalize-state-"));
  const engine = new ClusterEngine(fakeCtx(), {
    store: new LedgerStore(dir),
    runner,
    config: { modelCatalog: MODEL_CATALOG, ...config },
    logger: () => {},
  });
  return { engine, dir };
}

function structuredFor(campaign, node) {
  const unitIds = campaign.nodes.filter((n) => n.kind === "unit").map((n) => n.id);
  if (node.kind === "verify") {
    return {
      status: "completed",
      summary: "逐条验收通过",
      evidence: evidence("verify.md"),
      acceptedUnitIds: unitIds,
      checks: [{ name: "证据齐全", ok: true }],
      pass: true,
    };
  }
  return { status: "completed", summary: `${node.id} 完成`, evidence: evidence(`${node.id}.md`), pass: true };
}

function makeRunner({ strict = false } = {}) {
  return {
    async execute({ campaign, node, onSession }) {
      await new Promise((resolve) => setTimeout(resolve, 1));
      onSession?.(`sess-${node.id}`);
      const structured = structuredFor(campaign, node);
      const text = JSON.stringify(structured);
      const base = {
        status: "completed",
        sessionId: `sess-${node.id}`,
        modeUsed: "session",
        text,
        allText: text,
        structured,
        tokens: { input: 10, output: 5 },
        stopReason: null,
      };
      if (!strict) return base;
      return {
        ...base,
        envelope: normalizeEnvelope({
          schemaVersion: 1,
          campaignId: campaign.id,
          nodeId: node.id,
          attemptId: `a${String(node.attempts || 1).padStart(4, "0")}`,
          executionRevision: campaign.executionRevision || node.executionRevision,
          status: "completed",
          summary: structured.summary,
          sessionId: `sess-${node.id}`,
          actualModel: { provider: node.model?.provider, model: node.model?.model, family: null },
          textBlob: { hash: digestResult(text).hash, bytes: Buffer.byteLength(text) },
          artifacts: [],
          startedAt: new Date(Date.now() - 3).toISOString(),
          endedAt: new Date().toISOString(),
        }, { campaignId: campaign.id, nodeId: node.id }),
      };
    },
  };
}

async function settle(engine, campaignId, { timeoutMs = 5000 } = {}) {
  const started = Date.now();
  for (;;) {
    const campaign = engine.store.getCampaign(campaignId);
    if (campaign && TERMINAL.includes(campaign.status)) return campaign;
    if (Date.now() - started > timeoutMs) throw new Error(`campaign ${campaignId} did not settle: ${campaign?.status}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

function acceptedUnit(id) {
  return {
    id,
    nodeId: id,
    title: id,
    status: "accepted",
    producerEnded: true,
    verified: true,
    validated: true,
    evidenceComplete: true,
    acceptedAt: new Date().toISOString(),
  };
}

function manualCampaign(over = {}) {
  return {
    id: `c-manual-${Math.random().toString(36).slice(2, 8)}`,
    objective: "手工构造的收口场景",
    status: "running",
    stage: "S1",
    topology: "single",
    policy: { retryLimit: 1, canary: false },
    taskSpec: { duration: "oneShot", writeMode: "readOnly", risk: "r1" },
    verification: {},
    owner: { sessionId: "sess-root", name: "lead" },
    singleInterface: { sessionId: "sess-root" },
    supervisor: { sessionId: "sess-root" },
    createdAt: new Date().toISOString(),
    startedAt: new Date(Date.now() - 1000).toISOString(),
    units: [],
    nodes: [],
    approvals: [],
    questions: [],
    events: [],
    reports: [],
    usage: { version: 1, entries: [] },
    ...over,
  };
}

async function setup(runner = makeRunner()) {
  const { dir, cleanup } = withTempDir("agent-cluster-finalize-");
  const { engine } = makeEngine(runner, { stateDir: dir });
  await engine.init();
  return { engine, dir, cleanup };
}

async function startFull(engine, over = {}, config = {}) {
  const { ok, campaign, ...rest } = await engine.startCampaign(baseRequest(over));
  assert.equal(ok, true, campaign?.blockedReason || JSON.stringify(rest));
  return campaign;
}

function kinds(engine, campaignId) {
  return engine.store.listEntries(campaignId).map((entry) => entry.kind);
}

// ---------------------------------------------------------------------------
// finalize：状态矩阵
// ---------------------------------------------------------------------------

test("finalize：blocked 幂等，already=true，不重新计算", async () => {
  const { engine, cleanup } = await setup();
  try {
    const campaign = manualCampaign({ status: "blocked", blockedReason: "已有结论", finalizedAt: "2026-01-01T00:00:00.000Z" });
    const result = engine.finalize(campaign);
    assert.equal(result.ok, true);
    assert.equal(result.already, true);
    assert.equal(result.status, "blocked");
    assert.equal(campaign.blockedReason, "已有结论", "幂等收口不覆盖既有原因");
  } finally {
    cleanup();
  }
});

test("finalize：completed 不可逆，重复收口保留 completedAt", async () => {
  const { engine, cleanup } = await setup();
  try {
    const campaign = await startFull(engine);
    const final = await settle(engine, campaign.id);
    assert.equal(final.status, "completed");
    const completedAt = final.completedAt;
    const again = engine.finalize(final);
    assert.equal(again.already, true);
    assert.equal(again.status, "completed");
    assert.equal(engine.store.getCampaign(campaign.id).completedAt, completedAt);
  } finally {
    cleanup();
  }
});

test("终态关闭：open 问题被标记 cancelled 并留下可读答复", async () => {
  const { engine, cleanup } = await setup();
  try {
    const campaign = manualCampaign({
      questions: [
        { id: "q-open", state: "open", text: "需要批准吗", answer: null },
        { id: "q-done", state: "answered", text: "已回答", answer: "好" },
      ],
    });
    const closed = engine.closeOpenQuestions(campaign, "campaign-completed", "任务已结束，问题自动关闭");
    assert.deepEqual(closed, ["q-open"]);
    const open = campaign.questions.find((q) => q.id === "q-open");
    assert.equal(open.state, "cancelled");
    assert.equal(open.answeredBy, "system:campaign-completed");
    assert.match(open.answer, /任务已结束/);
    assert.equal(campaign.questions.find((q) => q.id === "q-done").state, "answered", "已回答项不改写");
  } finally {
    cleanup();
  }
});

test("finalize：cancelled 不可逆，不会被成功收口改写", async () => {
  const { engine, cleanup } = await setup();
  try {
    const campaign = manualCampaign({ status: "cancelled", cancelledAt: new Date().toISOString(), units: [acceptedUnit("n1")] });
    const result = engine.finalize(campaign);
    assert.equal(result.already, true);
    assert.equal(result.status, "cancelled");
    assert.equal(campaign.status, "cancelled");
  } finally {
    cleanup();
  }
});

test("finalize：失败节点一律 blocked，即使 units 已 accepted", async () => {
  const { engine, cleanup } = await setup();
  try {
    const campaign = manualCampaign({
      units: [acceptedUnit("n1")],
      nodes: [{ id: "n1", kind: "unit", status: "failed", deps: [] }],
    });
    engine.store.saveCampaign(campaign);
    const result = engine.finalize(campaign);
    assert.equal(result.ok, true);
    assert.equal(result.blocked, true);
    assert.equal(campaign.status, "blocked");
    assert.match(campaign.blockedReason, /节点失败：n1/);
    assert.ok(kinds(engine, campaign.id).includes("campaign.blocked"));
  } finally {
    cleanup();
  }
});

test("finalize：MissionComplete 不成立时 blocked", async () => {
  const { engine, cleanup } = await setup();
  try {
    const campaign = manualCampaign({ units: [{ ...acceptedUnit("n1"), status: "pending", verified: false }] });
    engine.store.saveCampaign(campaign);
    const result = engine.finalize(campaign);
    assert.equal(result.blocked, true);
    assert.match(campaign.blockedReason, /MissionComplete/);
    assert.equal(campaign.scorecard, undefined);
  } finally {
    cleanup();
  }
});

test("finalize：success 分支清理残留 running/pending 并留痕", async () => {
  const { engine, cleanup } = await setup();
  try {
    const campaign = manualCampaign({
      units: [acceptedUnit("n1")],
      nodes: [
        { id: "n1", kind: "unit", status: "completed", deps: [] },
        { id: "n3", kind: "integrate", status: "pending", deps: ["n1"] },
        { id: "n4", kind: "audit", status: "running", deps: ["n1"] },
      ],
    });
    engine.store.saveCampaign(campaign);
    const result = engine.finalize(campaign);
    assert.equal(result.status, "completed");
    assert.equal(result.residuals.length, 2);
    const pending = campaign.nodes.find((n) => n.id === "n3");
    const running = campaign.nodes.find((n) => n.id === "n4");
    assert.equal(pending.status, "cancelled");
    assert.equal(pending.cancelledReason, "finalize：未执行的节点随收口取消");
    assert.equal(running.status, "failed");
    assert.match(running.error, /节点仍在运行/);
    assert.equal(campaign.finalized.residuals.length, 2);
    assert.ok(kinds(engine, campaign.id).includes("campaign.completed"));
  } finally {
    cleanup();
  }
});

test("finalize：success 写 finalizedAt/scorecard/usage，duration 可计算", async () => {
  const { engine, cleanup } = await setup();
  try {
    const campaign = manualCampaign({
      units: [acceptedUnit("n1")],
      nodes: [{ id: "n1", kind: "unit", status: "completed", deps: [], tokens: { input: 7, output: 3 } }],
    });
    engine.store.saveCampaign(campaign);
    const result = engine.finalize(campaign);
    assert.equal(result.ok, true);
    assert.equal(campaign.status, "completed");
    assert.ok(campaign.finalizedAt);
    assert.equal(campaign.finalized.status, "completed");
    assert.equal(campaign.finalized.executionRevision, campaign.executionRevision || null);
    assert.equal(campaign.scorecard.schemaVersion, 2);
    assert.equal(campaign.scorecard.tokens.input, 7);
    assert.equal(campaign.scorecard.tokens.output, 3);
    assert.equal(typeof campaign.scorecard.durationMs, "number");
    const completed = engine.store.listEntries(campaign.id).find((entry) => entry.kind === "campaign.completed");
    assert.ok(completed);
    assert.ok(completed.payload.scorecard);
  } finally {
    cleanup();
  }
});

test("finalize：continuous 任务即使 eventsAccepted=0 也进入 listening（不是 completed）", async () => {
  const { engine, cleanup } = await setup();
  try {
    const campaign = manualCampaign({
      taskSpec: { duration: "continuous", writeMode: "readOnly", risk: "r1" },
      units: [acceptedUnit("n1")],
      nodes: [{ id: "n1", kind: "unit", status: "completed", deps: [] }],
    });
    engine.store.saveCampaign(campaign);
    const result = engine.finalize(campaign);
    assert.equal(result.status, "listening");
    assert.equal(campaign.status, "listening");
    assert.equal(campaign.eventsAccepted, 0);
    assert.equal(campaign.completedAt, undefined, "listening 不是 completed");
    assert.ok(campaign.finalizedAt);
    assert.equal(campaign.finalized.status, "listening");
    assert.ok(kinds(engine, campaign.id).includes("campaign.listening"));
    const again = engine.finalize(campaign);
    assert.equal(again.already, true);
    assert.equal(again.eventsAccepted, 0);
  } finally {
    cleanup();
  }
});

test("finalize：awaiting-human 节点优先落 awaiting-human", async () => {
  const { engine, cleanup } = await setup();
  try {
    const campaign = manualCampaign({
      units: [{ ...acceptedUnit("n1"), status: "pending", verified: false }],
      nodes: [{ id: "n1", kind: "unit", status: "awaiting-human", deps: [] }],
    });
    engine.store.saveCampaign(campaign);
    const result = engine.finalize(campaign);
    assert.equal(result.status, "awaiting-human");
    assert.equal(result.awaiting, true);
    assert.match(result.awaitingReason, /节点等待人工：n1/);
  } finally {
    cleanup();
  }
});

test("finalize：未完成但无可失败节点 + deferred 节点落 deferred", async () => {
  const { engine, cleanup } = await setup();
  try {
    const campaign = manualCampaign({
      units: [{ ...acceptedUnit("n1"), status: "pending", verified: false }],
      nodes: [{ id: "n1", kind: "unit", status: "deferred", deps: [] }],
    });
    engine.store.saveCampaign(campaign);
    const result = engine.finalize(campaign);
    assert.equal(result.status, "deferred");
    assert.deepEqual(result.deferredUnits, ["n1"]);
    assert.match(campaign.awaitingReason, /等人类决定/);
  } finally {
    cleanup();
  }
});

// ---------------------------------------------------------------------------
// usage / scorecard：unknown ≠ 0
// ---------------------------------------------------------------------------

test("scorecard：缺 usage 收据记 unknown，不用 0 冒充", async () => {
  const { engine, cleanup } = await setup();
  try {
    const campaign = manualCampaign({
      units: [acceptedUnit("n1")],
      decomposition: { source: "agent", tokens: { input: null, output: null } },
      reports: [{ kind: "digest", text: "汇报一次" }],
      nodes: [
        { id: "n1", kind: "unit", status: "completed", deps: [], tokens: { input: 10, output: 5 } },
        { id: "n2", kind: "verify", status: "completed", deps: ["n1"] },
      ],
    });
    const card = engine.scorecard(campaign);
    assert.equal(card.tokensKnown, false);
    assert.equal(card.tokens.input, 10);
    assert.equal(card.tokens.output, 5);
    assert.equal(card.usage.totals.input, null);
    assert.equal(card.usage.totals.output, null);
    assert.equal(card.usage.totals.known, false);
    assert.equal(card.usage.stages.planner.unknown, true);
    assert.equal(card.usage.stages.report.unknown, true);
    assert.equal(card.usage.entries, 0);
  } finally {
    cleanup();
  }
});

test("scorecard：usage 聚合已知/未知混合，自决策不计入人类干预", async () => {
  const { engine, cleanup } = await setup();
  try {
    const campaign = manualCampaign({
      units: [acceptedUnit("n1")],
      approvals: [{ state: "grant", requestId: "r1", selfDecided: true, approver: "self:supervisor" }],
      usage: {
        version: 1,
        entries: [
          { stage: "unit", input: 10, output: 5, known: true },
          { stage: "verify", input: null, output: 5, known: false },
          { stage: "report", input: 3, output: 2, known: true },
        ],
      },
    });
    const card = engine.scorecard(campaign);
    assert.equal(card.usage.totals.input, 13);
    assert.equal(card.usage.totals.output, 12);
    assert.equal(card.usage.totals.known, true);
    assert.equal(card.usage.totals.unknown, true);
    assert.equal(card.tokensKnown, true);
    assert.equal(card.humanInterventions, 0);
    assert.equal(card.selfDecided, 1);
    assert.deepEqual(card.humanInterventionRefs, []);
  } finally {
    cleanup();
  }
});

test("scorecard：同一 request 的 request+grant 只算一次人类干预", async () => {
  const { engine, cleanup } = await setup();
  try {
    const campaign = manualCampaign({
      units: [acceptedUnit("n1")],
      approvals: [
        { state: "grant", requestId: "r9", approver: "human", approverKind: "human", risk: "r2" },
        { state: "grant", requestId: "r9", approver: "human", approverKind: "human", risk: "r2" },
      ],
    });
    const card = engine.scorecard(campaign);
    assert.equal(card.humanInterventions, 1);
    assert.deepEqual(card.humanInterventionRefs.map((item) => item.id), ["r9"]);
  } finally {
    cleanup();
  }
});

// ---------------------------------------------------------------------------
// retry：新 attempt + 下游派生物失效
// ---------------------------------------------------------------------------

test("retry：失败 unit 重试成功，attempts 归零、旧历史留痕、下游重建", async () => {
  const { dir, cleanup } = withTempDir("agent-cluster-retry-");
  const baseRunner = makeRunner();
  let failures = 2;
  const runner = {
    async execute(args) {
      if (args.node.kind === "unit" && failures > 0) {
        failures -= 1;
        throw new Error("第一次执行失败（自测）");
      }
      return baseRunner.execute(args);
    },
  };
  const engine = new ClusterEngine(fakeCtx(), {
    store: new LedgerStore(join(dir, "state")),
    runner,
    config: { modelCatalog: MODEL_CATALOG },
    logger: () => {},
  });
  await engine.init();
  try {
    const campaign = await startFull(engine);
    const blocked = await settle(engine, campaign.id);
    assert.equal(blocked.status, "blocked");
    const unit = blocked.nodes.find((n) => n.kind === "unit");
    assert.equal(unit.status, "failed");
    assert.ok(unit.attempts >= 2);
    const previousResultHash = unit.result?.hash;
    const retry = engine.retryNode(campaign.id, unit.id, {
      actor: { principalId: "owner:sess-root", kind: "human", origin: "panel", trust: "verified" },
    });
    assert.equal(retry.ok, true, retry.error);
    assert.equal(retry.status, "pending");
    assert.equal(retry.attempts, 0);
    const afterRetry = engine.store.getCampaign(campaign.id);
    const retried = afterRetry.nodes.find((n) => n.id === unit.id);
    assert.equal(retried.retryPending, true);
    // W70-1：旧错入 retryHistory（自动重试轮归档 + 人工 retry 快照），最后一条是本次 retry 快照。
    assert.equal(retried.retryHistory.length >= 1, true);
    const retrySnapshot = retried.retryHistory[retried.retryHistory.length - 1];
    assert.equal(retrySnapshot.status, "failed");
    assert.equal(retrySnapshot.resultHash, previousResultHash);
    assert.equal(retried.error, null, "retry 清 currentError");
    assert.ok(kinds(engine, campaign.id).includes("node.retried"));
    const final = await settle(engine, campaign.id);
    assert.equal(final.status, "completed", final.blockedReason);
    assert.equal(final.nodes.find((n) => n.id === unit.id).attempts, 1, "重试后是新 attempt");
    assert.equal(final.units[0].status, "accepted");
  } finally {
    engine.dispose();
    cleanup();
  }
});

test("retry：completed 节点拒绝原地重试（不破坏可审计结论）", async () => {
  const { engine, cleanup } = await setup();
  try {
    const campaign = manualCampaign({
      status: "blocked",
      units: [acceptedUnit("n1")],
      nodes: [{ id: "n1", kind: "unit", status: "completed", deps: [] }],
    });
    engine.store.saveCampaign(campaign);
    const result = engine.retryNode(campaign.id, "n1");
    assert.equal(result.ok, false);
    assert.equal(result.code, "node_completed_not_retryable");
    assert.equal(result.status, 409);
  } finally {
    cleanup();
  }
});

test("retry：running 节点拒绝重试，避免双写", async () => {
  const { engine, cleanup } = await setup();
  try {
    const campaign = manualCampaign({
      status: "running",
      nodes: [{ id: "n1", kind: "unit", status: "running", deps: [] }],
    });
    engine.store.saveCampaign(campaign);
    const result = engine.retryNode(campaign.id, "n1");
    assert.equal(result.code, "node_running");
  } finally {
    cleanup();
  }
});

test("retry：终态 campaign 与 verify 节点都不可重试", async () => {
  const { engine, cleanup } = await setup();
  try {
    const campaign = await startFull(engine);
    const final = await settle(engine, campaign.id);
    const unit = final.nodes.find((n) => n.kind === "unit");
    const terminal = engine.retryNode(campaign.id, unit.id);
    assert.equal(terminal.ok, false);
    assert.equal(terminal.code, "campaign_terminal");
    const manual = manualCampaign({
      status: "blocked",
      nodes: [{ id: "n2", kind: "verify", status: "failed", deps: [] }],
    });
    engine.store.saveCampaign(manual);
    const verifyRetry = engine.retryNode(manual.id, "n2");
    assert.equal(verifyRetry.code, "node_not_retryable");
  } finally {
    cleanup();
  }
});

test("retry：下游已完成的 verify/audit 被重置 pending 并保留旧摘要", async () => {
  const { engine, cleanup } = await setup();
  try {
    const campaign = manualCampaign({
      status: "paused",
      units: [{ ...acceptedUnit("n1"), status: "failed" }],
      nodes: [
        { id: "n1", kind: "unit", status: "failed", deps: [], attempts: 2 },
        { id: "n2", kind: "verify", status: "completed", deps: ["n1"], attempts: 1, result: { hash: digestResult("verify").hash } },
        { id: "n3", kind: "audit", status: "completed", deps: ["n2"], attempts: 1, result: { hash: digestResult("audit").hash } },
      ],
    });
    engine.store.saveCampaign(campaign);
    const result = engine.retryNode(campaign.id, "n1");
    assert.equal(result.ok, true, result.error);
    assert.deepEqual(result.invalidated, ["n2", "n3"]);
    const after = engine.store.getCampaign(campaign.id);
    for (const id of ["n2", "n3"]) {
      const node = after.nodes.find((n) => n.id === id);
      assert.equal(node.status, "pending");
      assert.equal(node.attempts, 0);
      assert.equal(node.retryHistory.length, 1);
      assert.equal(node.retryHistory[0].status, "completed");
      assert.equal(node.previousStatus, "completed");
    }
    assert.equal(after.status, "paused", "paused campaign 重试后保持暂停，不后台抢跑");
  } finally {
    cleanup();
  }
});

test("retry：非法 actor 被拒绝，状态不变", async () => {
  const { engine, cleanup } = await setup();
  try {
    const campaign = manualCampaign({
      status: "blocked",
      nodes: [{ id: "n1", kind: "unit", status: "failed", deps: [] }],
    });
    engine.store.saveCampaign(campaign);
    const result = engine.retryNode(campaign.id, "n1", { actor: { kind: "agent", principalId: "" } });
    assert.equal(result.ok, false);
    assert.equal(result.code, "invalid_actor");
    assert.equal(engine.store.getCampaign(campaign.id).nodes[0].status, "failed");
  } finally {
    cleanup();
  }
});

// ---------------------------------------------------------------------------
// reverify：unit stale + verify 回 pending
// ---------------------------------------------------------------------------

test("reverify：accepted unit 标 stale，verify 回 pending 生成新 attempt", async () => {
  const { engine, cleanup } = await setup();
  try {
    const campaign = await startFull(engine);
    const final = await settle(engine, campaign.id);
    assert.equal(final.status, "completed");
    const unit = final.units[0];
    const verify = final.nodes.find((n) => n.kind === "verify");
    assert.equal(unit.status, "accepted");
    assert.equal(verify.status, "completed");
    // 模拟“已完成但允许恢复”的快照：reverify 是恢复动作，不是把 completed campaign 拉活。
    const reopenedCampaign = engine.store.getCampaign(campaign.id);
    reopenedCampaign.status = "running";
    engine.store.saveCampaign(reopenedCampaign);
    const result = engine.reverifyNode(campaign.id, unit.id);
    assert.equal(result.ok, true, result.error);
    assert.deepEqual(result.unitIds, [unit.id]);
    assert.deepEqual(result.verifyNodeIds, [verify.id]);
    assert.ok(kinds(engine, campaign.id).includes("node.reverified"));
    const after = engine.store.getCampaign(campaign.id);
    const staleUnit = after.units.find((u) => u.id === unit.id);
    const pendingVerify = after.nodes.find((n) => n.id === verify.id);
    assert.equal(staleUnit.status, "pending");
    assert.equal(staleUnit.stale, true);
    assert.equal(staleUnit.verified, false);
    assert.equal(staleUnit.previous.lastAcceptance.status, "accepted");
    assert.ok(["pending", "queued", "running", "completed"].includes(pendingVerify.status));
    assert.equal(pendingVerify.retryHistory.length, 1);
    assert.equal(result.attempts, 0, "重新验收的动作结果明确新 attempt 从 0 开始");
    // schedule() 在 return 前就已同步启动 drive，launch 可能已把状态推到 running。
    assert.ok(["planned", "running"].includes(after.status), `unexpected status ${after.status}`);
    const again = await settle(engine, campaign.id);
    assert.equal(again.status, "completed", again.blockedReason);
    assert.equal(again.units[0].status, "accepted");
    assert.equal(again.nodes.find((n) => n.id === verify.id).attempts, 1);
  } finally {
    cleanup();
  }
});

test("reverify：终态 campaign 拒绝重新验收", async () => {
  const { engine, cleanup } = await setup();
  try {
    const campaign = await startFull(engine);
    const final = await settle(engine, campaign.id);
    const result = engine.reverifyNode(campaign.id, final.units[0].id);
    assert.equal(result.ok, false);
    assert.equal(result.code, "campaign_terminal");
    assert.equal(result.status, 409);
  } finally {
    cleanup();
  }
});

test("reverify：未 accepted/无 verify 节点/运行中都被 fail-closed 拒绝", async () => {
  const { engine, cleanup } = await setup();
  try {
    const notAccepted = manualCampaign({
      status: "running",
      units: [{ ...acceptedUnit("n1"), status: "pending", verified: false }],
      nodes: [{ id: "n2", kind: "verify", status: "completed", deps: ["n1"] }],
    });
    engine.store.saveCampaign(notAccepted);
    assert.equal(engine.reverifyNode(notAccepted.id, "n1").code, "unit_not_accepted");

    const noVerify = manualCampaign({
      status: "running",
      units: [acceptedUnit("n1")],
      nodes: [{ id: "n1", kind: "unit", status: "completed", deps: [] }],
    });
    engine.store.saveCampaign(noVerify);
    assert.equal(engine.reverifyNode(noVerify.id, "n1").code, "verify_node_missing");

    const paused = manualCampaign({
      status: "paused",
      units: [acceptedUnit("n1")],
      nodes: [
        { id: "n1", kind: "unit", status: "completed", deps: [] },
        { id: "n2", kind: "verify", status: "completed", deps: ["n1"], verification: { acceptedUnitIds: ["n1"] } },
      ],
    });
    engine.store.saveCampaign(paused);
    assert.equal(engine.reverifyNode(paused.id, "n1").code, "campaign_paused");

    const running = manualCampaign({
      status: "running",
      units: [acceptedUnit("n1")],
      nodes: [
        { id: "n1", kind: "unit", status: "completed", deps: [] },
        { id: "n3", kind: "unit", status: "running", deps: [] },
        { id: "n2", kind: "verify", status: "completed", deps: ["n1"] },
      ],
    });
    engine.store.saveCampaign(running);
    assert.equal(engine.reverifyNode(running.id).code, "campaign_running");

    const noAccepted = manualCampaign({ status: "running", units: [{ ...acceptedUnit("n1"), status: "pending" }] });
    engine.store.saveCampaign(noAccepted);
    assert.equal(engine.reverifyNode(noAccepted.id).code, "no_accepted_units");
  } finally {
    cleanup();
  }
});

// ---------------------------------------------------------------------------
// export：可移植归档
// ---------------------------------------------------------------------------

test("export：默认 schema 完整、带账本链头证明且不导出正文", async () => {
  const { engine, cleanup } = await setup();
  const target = mkdtempSync(join(tmpdir(), "agent-cluster-export-min-"));
  try {
    const campaign = await startFull(engine);
    const final = await settle(engine, campaign.id);
    assert.equal(final.status, "completed");
    const result = await engine.exportCampaign(campaign.id, { targetDir: target });
    assert.equal(result.ok, true, result.error);
    assert.equal(result.counts.files, 1);
    assert.equal(result.counts.envelopes, 0, "非 strict 旧 campaign 没有 envelope");
    assert.ok(result.manifestPath);
    const manifest = JSON.parse(readFileSync(result.manifestPath, "utf8"));
    assert.equal(manifest.version, 1);
    assert.equal(manifest.kind, "campaign-export");
    assert.equal(manifest.campaign.id, campaign.id);
    assert.equal(manifest.campaign.status, "completed");
    assert.ok(Array.isArray(manifest.plan.units));
    assert.ok(manifest.ledger.count > 0);
    assert.equal(manifest.ledger.verified, true);
    assert.equal(manifest.ledger.proof.algorithm, "sha256");
    assert.equal(manifest.ledger.head.seq, manifest.ledger.toSeq);
    assert.equal(manifest.content.included, false);
    assert.deepEqual(manifest.content.files, []);
    assert.equal(manifest.ledger.entries[0].seq, 1);
    assert.equal(manifest.ledger.entries[0].prevHash, "");
    const text = JSON.stringify(manifest);
    assert.ok(!text.includes("secretRef"), "manifest 不得带 token/secret 引用");
    assert.ok(!text.includes("OPENAI_API_KEY"));
    const entry = engine.store.listEntries(campaign.id).find((item) => item.kind === "export.completed");
    assert.ok(entry);
    assert.equal(entry.payload.manifestHash, result.manifestHash);
    assert.equal(entry.payload.ledgerSeq, result.head.seq);
  } finally {
    rmSync(target, { recursive: true, force: true });
    cleanup();
  }
});

test("export：includeContent 写正文文件且 hash/字节可复核", async () => {
  const { dir, cleanup } = withTempDir("agent-cluster-export-content-");
  const target = join(dir, "out");
  const { engine } = makeEngine(makeRunner({ strict: true }), { stateDir: join(dir, "state") });
  await engine.init();
  try {
    const campaign = await startFull(engine);
    const final = await settle(engine, campaign.id);
    assert.equal(final.status, "completed", final.blockedReason);
    const result = await engine.exportCampaign(campaign.id, { targetDir: target, includeContent: true });
    assert.equal(result.ok, true, result.error);
    assert.ok(result.counts.envelopes >= 2);
    assert.ok(result.counts.files >= 2);
    const manifest = JSON.parse(readFileSync(result.manifestPath, "utf8"));
    assert.equal(manifest.content.included, true);
    assert.ok(manifest.content.files.length >= 2);
    for (const file of manifest.content.files) {
      assert.match(file.file, /^files\/[0-9a-f]{64}\.txt$/);
      const body = readFileSync(join(target, file.file), "utf8");
      assert.equal(sha256(body), file.hash);
      assert.equal(Buffer.byteLength(body), file.bytes);
    }
    const bytes = manifest.content.files.reduce((sum, file) => sum + file.bytes, 0);
    const manifestBytes = Buffer.byteLength(readFileSync(result.manifestPath, "utf8"));
    assert.equal(result.counts.bytes, bytes + manifestBytes);
    assert.equal(manifest.envelopes.length, result.counts.envelopes);
    for (const envelope of manifest.envelopes) {
      assert.equal(envelope.envelope.campaignId, campaign.id);
      assert.ok(envelope.envelope.textBlob);
    }
  } finally {
    engine.dispose();
    cleanup();
  }
});

test("export：目录必须显式绝对路径，且拒绝非空目录", async () => {
  const { engine, cleanup } = await setup();
  try {
    const campaign = await startFull(engine);
    await settle(engine, campaign.id);
    const relative = await engine.exportCampaign(campaign.id, { targetDir: "relative/out" });
    assert.equal(relative.ok, false);
    assert.equal(relative.code, "target_dir_must_be_absolute");
    assert.equal(relative.status, 422);
    const missing = await engine.exportCampaign(campaign.id, {});
    assert.equal(missing.code, "target_dir_required");
    const occupied = mkdtempSync(join(tmpdir(), "agent-cluster-export-occupied-"));
    try {
      writeFileSync(join(occupied, "keep.txt"), "occupied");
      const nonEmpty = await engine.exportCampaign(campaign.id, { targetDir: occupied });
      assert.equal(nonEmpty.ok, false);
      assert.equal(nonEmpty.code, "export_dir_not_empty");
      assert.equal(nonEmpty.status, 409);
    } finally {
      rmSync(occupied, { recursive: true, force: true });
    }
  } finally {
    cleanup();
  }
});

test("export：completed 节点缺 result hash 时拒绝导出", async () => {
  const { engine, cleanup } = await setup();
  const target = mkdtempSync(join(tmpdir(), "agent-cluster-export-incomplete-"));
  try {
    const campaign = manualCampaign({
      status: "blocked",
      units: [acceptedUnit("n1")],
      nodes: [{ id: "n1", kind: "unit", status: "completed", deps: [], result: { status: "completed", summary: "无 hash" } }],
    });
    engine.store.saveCampaign(campaign);
    const result = await engine.exportCampaign(campaign.id, { targetDir: target });
    assert.equal(result.ok, false);
    assert.equal(result.code, "export_incomplete");
    assert.equal(result.details.stage, "result");
    assert.equal(existsSync(join(target, "manifest.json")), false, "fail-closed 不写半成品");
  } finally {
    rmSync(target, { recursive: true, force: true });
    cleanup();
  }
});

test("export：账本被篡改时拒绝导出（链校验 fail-closed）", async () => {
  const { engine, cleanup } = await setup();
  const target = mkdtempSync(join(tmpdir(), "agent-cluster-export-tamper-"));
  try {
    const campaign = await startFull(engine);
    await settle(engine, campaign.id);
    engine.store.entries[0].payload.tampered = true; // 内存篡改足以让 entryHash 对不上
    const result = await engine.exportCampaign(campaign.id, { targetDir: target });
    assert.equal(result.ok, false);
    assert.equal(result.code, "export_incomplete");
    assert.equal(result.details.stage, "ledger");
  } finally {
    rmSync(target, { recursive: true, force: true });
    cleanup();
  }
});

test("export：envelope 与 campaign 不符时拒绝导出", async () => {
  const { engine, cleanup } = await setup();
  const target = mkdtempSync(join(tmpdir(), "agent-cluster-export-envelope-"));
  try {
    const text = "hello";
    const campaign = manualCampaign({
      status: "blocked",
      units: [{ ...acceptedUnit("n1"), status: "pending", verified: false }],
      nodes: [{
        id: "n1",
        kind: "unit",
        status: "blocked",
        deps: [],
        result: { status: "completed", summary: "x", hash: sha256(text) },
        envelope: {
          schemaVersion: 1,
          campaignId: "another-campaign",
          nodeId: "n1",
          attemptId: "a0001",
          executionRevision: "rev-1",
          status: "completed",
          summary: "x",
          sessionId: "sess-x",
          actualModel: { provider: "moonshot", model: "kimi-k3", family: "moonshot" },
          textBlob: { hash: sha256(text), bytes: 5 },
          artifacts: [],
          startedAt: new Date(Date.now() - 5).toISOString(),
          endedAt: new Date().toISOString(),
        },
      }],
    });
    engine.store.saveCampaign(campaign);
    const result = await engine.exportCampaign(campaign.id, { targetDir: target });
    assert.equal(result.ok, false);
    assert.equal(result.code, "export_incomplete");
    assert.equal(result.details.stage, "envelope");
  } finally {
    rmSync(target, { recursive: true, force: true });
    cleanup();
  }
});

test("export：请求正文但无可校验读取器时拒绝，不静默丢内容", async () => {
  const { dir, cleanup } = withTempDir("agent-cluster-export-nocontent-");
  const target = join(dir, "out");
  const { engine } = makeEngine(makeRunner({ strict: true }), { stateDir: join(dir, "state") });
  await engine.init();
  try {
    const campaign = await startFull(engine);
    await settle(engine, campaign.id);
    engine.resultBlobs.clear();
    const result = await engine.exportCampaign(campaign.id, { targetDir: target, includeContent: true });
    assert.equal(result.ok, false);
    assert.equal(result.code, "export_incomplete");
    assert.equal(result.details.stage, "content");
  } finally {
    engine.dispose();
    cleanup();
  }
});

test("dispose：幂等，且 retry/reverify/export 统一 fail-closed", async () => {
  const { engine, cleanup } = await setup();
  const target = mkdtempSync(join(tmpdir(), "agent-cluster-export-disposed-"));
  try {
    const campaign = await startFull(engine);
    const final = await settle(engine, campaign.id);
    const info = engine.dispose();
    assert.equal(info.ok, true);
    assert.equal(engine.dispose(), info, "重复 dispose 返回同一份状态");
    const retry = engine.retryNode(campaign.id, final.nodes.find((n) => n.kind === "unit").id);
    assert.equal(retry.ok, false);
    assert.equal(retry.code, "engine_disposed");
    const reverify = engine.reverifyNode(campaign.id, final.units[0].id);
    assert.equal(reverify.code, "engine_disposed");
    const exported = await engine.exportCampaign(campaign.id, { targetDir: target });
    assert.equal(exported.ok, false);
    assert.equal(exported.code, "engine_disposed");
  } finally {
    rmSync(target, { recursive: true, force: true });
    cleanup();
  }
});

test("retry：deferred 节点重试后清掉 deferred 标记，重新可调度", async () => {
  const { engine, cleanup } = await setup();
  try {
    const campaign = manualCampaign({
      status: "awaiting-human",
      units: [{ id: "n1", nodeId: "n1", title: "一", status: "deferred" }],
      nodes: [{
        id: "n1",
        kind: "unit",
        title: "一",
        status: "deferred",
        deferred: true,
        deferredReason: "插件重启：节点 n1 执行中断（第 1 次尝试），需人工确认",
        attempts: 1,
        deps: [],
      }],
    });
    engine.store.saveCampaign(campaign);
    engine.schedule = () => {};
    const result = engine.retryNode(campaign.id, "n1");
    assert.equal(result.ok, true, JSON.stringify({ code: result.code, error: result.error }));
    const after = engine.get(campaign.id);
    const node = after.nodes.find((item) => item.id === "n1");
    assert.equal(node.status, "pending");
    assert.notEqual(node.deferred, true, "重试后不能残留 deferred 标记");
    assert.equal(node.deferredReason, null);
    assert.ok(
      engine.readyNodes(after).some((item) => item.id === "n1"),
      "重试后的节点必须重新进入可调度集合，否则 campaign 会停在 running 但没人跑",
    );
  } finally {
    engine.dispose();
    cleanup();
  }
});
