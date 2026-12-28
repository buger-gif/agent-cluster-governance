import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { ClusterEngine } from "../lib/engine.js";
import { LedgerStore, digestResult } from "../lib/ledger.js";
import { normalizeEnvelope } from "../lib/artifacts.js";

const MODEL_CATALOG = [
  { provider: "req-provider", model: "req-model", name: "Requested", tier: 2, family: "req", capabilities: { reasoning: 2, coding: 2, research: 2, vision: 0, formal: 1, longContext: 2, toolUse: 2 } },
];
const TERMINAL = new Set(["completed", "blocked", "cancelled", "awaiting-human", "deferred", "listening"]);

function baseRequest(overrides = {}) {
  const base = {
    objective: "状态恢复回归",
    workspacePath: "/tmp/agent-cluster-state-recovery",
    owner: { sessionId: "sess-owner", name: "lead" },
    singleInterface: { sessionId: "sess-owner" },
    supervisor: { sessionId: "sess-owner", name: "lead" },
    stage: "S1",
    plan: { units: [{ title: "单元一", prompt: "做一" }], verify: true },
    taskSpec: { uncertainty: "low", coupling: "independent", writeMode: "readOnly", risk: "r1", oracle: "semantic", duration: "oneShot", shape: "homogeneous" },
    verification: { independentFamily: false },
    policy: { retryLimit: 0 },
  };
  return {
    ...base,
    ...overrides,
    plan: overrides.plan || base.plan,
    taskSpec: { ...base.taskSpec, ...(overrides.taskSpec || {}) },
    policy: { ...base.policy, ...(overrides.policy || {}) },
    verification: { ...base.verification, ...(overrides.verification || {}) },
  };
}

function fakeCtx() {
  return { get: (name) => (name === "agents" ? { get: () => ({ status: "idle", followup: async () => {} }) } : null) };
}

function makeEngine(runner, config = {}, ctx = fakeCtx()) {
  const dir = mkdtempSync(join(tmpdir(), "agent-cluster-state-recovery-"));
  const store = new LedgerStore(dir);
  const engine = new ClusterEngine(ctx, { store, runner, config: { modelCatalog: MODEL_CATALOG, ...config }, logger: () => {} });
  return { engine, store, dir };
}

function cleanupDir(dir) {
  rmSync(dir, { recursive: true, force: true });
}

async function settle(engine, campaignId, timeoutMs = 5000) {
  const started = Date.now();
  for (;;) {
    const campaign = engine.store.getCampaign(campaignId);
    if (campaign && TERMINAL.has(campaign.status)) return campaign;
    if (Date.now() - started > timeoutMs) throw new Error(`campaign did not settle: ${campaign?.status}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

async function waitFor(fn, label, timeoutMs = 3000) {
  const started = Date.now();
  for (;;) {
    if (await fn()) return;
    if (Date.now() - started > timeoutMs) throw new Error(`timeout waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

function structuredFor(campaign, node) {
  if (node.kind === "verify") {
    return {
      status: "completed",
      summary: "逐条验收通过",
      evidence: [{ type: "file", ref: "verify.md", note: "验收证据" }],
      acceptedUnitIds: campaign.nodes.filter((item) => item.kind === "unit").map((item) => item.id),
      checks: [{ name: "证据齐全", ok: true }],
      pass: true,
    };
  }
  return { status: "completed", summary: `${node.id} 完成`, evidence: [{ type: "file", ref: `${node.id}.md`, note: "证据" }], pass: true };
}

function validOutcome(campaign, node) {
  const structured = structuredFor(campaign, node);
  const text = JSON.stringify(structured);
  const envelope = normalizeEnvelope({
    schemaVersion: 1,
    campaignId: campaign.id,
    nodeId: node.id,
    attemptId: node.attemptId,
    executionRevision: campaign.executionRevision || node.executionRevision,
    status: "completed",
    summary: structured.summary,
    sessionId: node.sessionId || `sess-${node.id}`,
    actualModel: { provider: node.model?.provider, model: node.model?.model, family: node.model?.family || null },
    textBlob: { hash: digestResult(text).hash, bytes: Buffer.byteLength(text) },
    artifacts: [],
    startedAt: new Date(Date.now() - 3).toISOString(),
    endedAt: new Date().toISOString(),
  });
  return { status: "completed", sessionId: node.sessionId || `sess-${node.id}`, modeUsed: "session", text, allText: text, structured, tokens: { input: 3, output: 2 }, stopReason: null, envelope };
}

function outcomeKinds(engine, campaignId) {
  return engine.store.listEntries(campaignId).map((entry) => entry.kind);
}

test("attemptRecords: retryNode reset 的 a0001 仍保留旧 record，旧 onSession 不能覆盖新 session", async () => {
  const dir = mkdtempSync(join(tmpdir(), "agent-cluster-state-recovery-"));
  try {
    const runs = [];
    let releaseSecond = null;
    let secondReady = false;
    const runner = {
      async execute({ campaign, node, onSession }) {
        if (node.kind === "verify") return validOutcome(campaign, node);
        const run = { nodeSessionAtEntry: node.sessionId, attemptId: node.attemptId, onSession };
        runs.push(run);
        if (runs.length === 1) {
          onSession("sess-old");
          return { status: "failed", sessionId: "sess-old", text: "", tokens: { input: 1, output: 1 }, error: "第一次失败" };
        }
        onSession("sess-new");
        secondReady = true;
        await new Promise((resolve) => { releaseSecond = resolve; });
        return validOutcome(campaign, node);
      },
    };
    const { engine, store } = makeEngine(runner, { strictEnvelope: false });
    await engine.init();
    try {
      const { campaign } = await engine.startCampaign(baseRequest());
      let final = await settle(engine, campaign.id);
      assert.equal(final.status, "blocked", final.blockedReason);
      let node = final.nodes.find((item) => item.kind === "unit");
      assert.equal(node.attemptId, "a0001");
      assert.equal(node.attemptRecords.length, 1);
      assert.equal(node.attemptRecords[0].sessionId, "sess-old");
      assert.equal(node.attemptRecords[0].status, "failed");

      const retried = engine.retryNode(campaign.id, node.id);
      assert.equal(retried.ok, true, retried.error);
      await waitFor(() => secondReady, "second attempt ready");
      node = store.getCampaign(campaign.id).nodes.find((item) => item.kind === "unit");
      assert.equal(runs[1].nodeSessionAtEntry, null, "新 attempt 不继承旧 session");
      assert.equal(runs[1].attemptId, "a0001", "retry 后显示 attempt 重新从 a0001 开始");
      assert.equal(node.attemptRecords.length, 2);
      assert.notEqual(node.attemptRecords[0].attemptKey, node.attemptRecords[1].attemptKey);
      assert.equal(node.sessionId, "sess-new");

      runs[0].onSession("sess-stale-late");
      assert.equal(node.sessionId, "sess-new", "旧 attempt 的迟到 onSession 不能改当前别名");
      assert.equal(node.attemptRecords[0].sessionId, "sess-old");
      assert.equal(node.attemptRecords[0].sessionConflict.reportedSessionId, "sess-stale-late");

      releaseSecond();
      final = await settle(engine, campaign.id);
      assert.equal(final.status, "completed");
      node = final.nodes.find((item) => item.kind === "unit");
      assert.equal(node.attemptRecords.length, 2);
      assert.equal(node.attemptRecords[1].status, "completed");
      assert.equal(node.attemptRecords[1].sessionId, "sess-new");
      assert.equal(node.attemptRecords[1].endedAt != null, true);

      const entries = store.listEntries(campaign.id);
      assert.ok(entries.some((entry) => entry.kind === "node.session" && entry.payload.sessionId === "sess-new"));
      assert.equal(entries.some((entry) => entry.kind === "node.session_conflict"), false, "旧 attempt 迟到回调不得在当前 attempt 写冲突");
      assert.ok(node.attemptRecords.every((record) => record.attemptId === "a0001"));
    } finally {
      engine.close();
    }
  } finally {
    cleanupDir(dir);
  }
});

test("strictEnvelope 非法：插件自动原地重试后整单 completed（不进 awaiting-human）；历史 attempt/session 不串", async () => {
  const dir = mkdtempSync(join(tmpdir(), "agent-cluster-state-recovery-"));
  try {
    let unitCalls = 0;
    const runner = {
      async execute({ campaign, node, onSession }) {
        onSession(`sess-${node.kind}-${unitCalls}`);
        if (node.kind === "unit") {
          unitCalls += 1;
          if (unitCalls === 1) {
            const structured = structuredFor(campaign, node);
            return { status: "completed", sessionId: "sess-unit-0", modeUsed: "session", text: JSON.stringify(structured), allText: JSON.stringify(structured), structured, tokens: { input: 2, output: 1 } };
          }
        }
        return validOutcome(campaign, node);
      },
    };
    const { engine, store } = makeEngine(runner, { strictEnvelope: true });
    await engine.init();
    try {
      const { campaign } = await engine.startCampaign(baseRequest({ plan: { units: [{ title: "单元一", prompt: "做一" }], verify: true } }));
      const final = await settle(engine, campaign.id);
      const node = final.nodes.find((item) => item.kind === "unit");
      assert.equal(final.status, "completed", final.blockedReason || final.awaitingReason);
      assert.equal(node.status, "completed");
      assert.equal(node.envelopeAutoRetries, 1, "首次信封失败由插件自动重试 1 次成功");
      assert.equal(node.attemptRecords.length, 2);
      assert.equal(node.attemptRecords[0].status, "failed");
      assert.equal(node.attemptRecords[0].failureCode, "envelope_invalid");
      assert.equal(node.attemptRecords[1].status, "completed");
      assert.notEqual(node.attemptRecords[0].attemptKey, node.attemptRecords[1].attemptKey, "两次 attemptKey 不串");
      assert.equal(final.nodes.find((item) => item.kind === "verify").status, "completed");
      const kinds = outcomeKinds(engine, campaign.id);
      assert.ok(kinds.includes("node.envelope_invalid"));
      assert.ok(kinds.includes("campaign.envelope_auto_retry"));
      assert.equal(kinds.includes("campaign.blocked"), false);
      assert.equal(store.getCampaign(campaign.id).nodes.find((item) => item.kind === "unit").attemptRecords.length, 2);
    } finally {
      engine.close();
    }
  } finally {
    cleanupDir(dir);
  }
});

test("strictEnvelope: 下游只被信封无效上游卡住时不写依赖死锁，自动重试成功后整链继续且不提前派发下游", async () => {
  const dir = mkdtempSync(join(tmpdir(), "agent-cluster-state-recovery-"));
  try {
    let u1Calls = 0;
    const runner = {
      async execute({ campaign, node }) {
        if (node.kind === "unit" && node.id === "u1") {
          u1Calls += 1;
          if (u1Calls === 1) {
            const structured = structuredFor(campaign, node);
            return { status: "completed", sessionId: "sess-u1-bad", modeUsed: "session", text: JSON.stringify(structured), allText: JSON.stringify(structured), tokens: { input: 2, output: 1 } };
          }
        }
        node.sessionId = node.sessionId || `sess-${node.id}`;
        return validOutcome(campaign, node);
      },
    };
    const { engine, store } = makeEngine(runner, { strictEnvelope: true });
    await engine.init();
    try {
      const { campaign } = await engine.startCampaign(baseRequest({
        plan: {
          units: [
            { title: "上游", prompt: "做一" },
            { title: "下游", prompt: "做二", dependsOn: [0] },
          ],
          verify: true,
        },
      }));
      const final = await settle(engine, campaign.id);
      const units = final.nodes.filter((node) => node.kind === "unit");
      const u1 = units.find((node) => node.id === "u1");
      const u2 = units.find((node) => node.id === "u2");
      assert.equal(final.status, "completed", final.blockedReason || final.awaitingReason);
      assert.equal(u1.status, "completed");
      assert.equal(u2.status, "completed");
      assert.equal(u1.attemptRecords.length, 2, "u1 先失败一次再自动重试成功");
      assert.equal(u1.attemptRecords[0].failureCode, "envelope_invalid");
      assert.equal(u2.attemptRecords.length, 1, "下游在 u1 信封失败期间未提前派发，最终只跑 1 次有效 attempt");
      assert.equal(store.getCampaign(campaign.id).nodes.find((node) => node.id === "u2").attemptId, "a0001");
      const kinds = outcomeKinds(engine, campaign.id);
      assert.equal(kinds.includes("DEPENDENCY_UNSATISFIABLE"), false);
      assert.equal(kinds.includes("campaign.blocked"), false);
      assert.ok(kinds.includes("campaign.envelope_auto_retry"));
    } finally {
      engine.close();
    }
  } finally {
    cleanupDir(dir);
  }
});
