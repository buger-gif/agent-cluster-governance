import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { ClusterEngine } from "../lib/engine.js";
import { LedgerStore } from "../lib/ledger.js";

const MODEL_CATALOG = [
  { provider: "moonshot", model: "kimi-k3", name: "Kimi K3", tier: 3 },
  { provider: "deepseek-official", model: "deepseek-v4.1-flash", name: "DeepSeek V4.1 Flash", tier: 2 },
  { provider: "minimax", model: "minimax-m4", name: "MiniMax M4", tier: 2 },
];

function fakeCtx() {
  return { get: () => null };
}

function unitText(nodeId, summary) {
  return ["工作结论。", "```json", JSON.stringify({
    status: "completed",
    summary,
    evidence: [{ type: "file", ref: `${nodeId}.md`, note: "证据" }],
    acceptedUnitIds: [],
    checks: [],
    pass: true,
  }), "```"].join("\n");
}

function verifyText(unitIds) {
  return ["逐条验收。", "```json", JSON.stringify({
    status: "completed",
    summary: "两个单元都通过验收",
    evidence: [{ type: "file", ref: "verify.md", note: "逐条核对" }],
    acceptedUnitIds: unitIds,
    checks: [{ name: "证据齐全", ok: true, detail: "2 份" }],
    pass: true,
  }), "```"].join("\n");
}

function makeRunner({ failFirst = false } = {}) {
  const calls = [];
  let failedOnce = false;
  return {
    calls,
    async execute({ campaign, node }) {
      calls.push({ campaignId: campaign.id, nodeId: node.id, attempt: node.attempts });
      await new Promise((r) => setTimeout(r, 0));
      if (failFirst && !failedOnce && node.kind === "unit") {
        failedOnce = true;
        return { status: "failed", sessionId: null, text: "", tokens: { input: 1, output: 1 }, error: "合成失败一次" };
      }
      if (node.kind === "verify") {
        const unitIds = campaign.nodes.filter((n) => n.kind === "unit").map((n) => n.id);
        return {
          status: "completed",
          sessionId: `sess-verify-${campaign.id}`,
          modeUsed: "session",
          text: verifyText(unitIds),
          structured: JSON.parse(verifyText(unitIds).split("```json")[1].split("```")[0]),
          tokens: { input: 10, output: 5 },
        };
      }
      return {
        status: "completed",
        sessionId: `sess-${node.id}-${campaign.id}`,
        modeUsed: node.sessionMode,
        text: unitText(node.id, `${node.id} 完成`),
        structured: JSON.parse(unitText(node.id, "x").split("```json")[1].split("```")[0]),
        tokens: { input: 10, output: 5 },
      };
    },
  };
}

async function settle(engine, campaignId, { timeoutMs = 3000 } = {}) {
  const started = Date.now();
  for (;;) {
    const campaign = engine.store.getCampaign(campaignId);
    if (campaign && ["completed", "blocked", "cancelled", "awaiting-human", "paused", "listening"].includes(campaign.status)) return campaign;
    if (Date.now() - started > timeoutMs) throw new Error(`campaign ${campaignId} did not settle: ${campaign?.status}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

function makeEngine(dir, runner) {
  const store = new LedgerStore(dir);
  const engine = new ClusterEngine(fakeCtx(), { store, runner, config: { modelCatalog: MODEL_CATALOG }, logger: () => {} });
  return { store, engine };
}

function baseRequest(over = {}) {
  return {
    objective: "整合两份审计结论",
    workspacePath: "/tmp/agent-cluster-e2e",
    owner: { sessionId: "sess-root", name: "lead" },
    singleInterface: { sessionId: "sess-root" },
    stage: "S1",
    plan: {
      units: [{ title: "结论一", prompt: "读 a 给结论" }, { title: "结论二", prompt: "读 b 给结论" }],
      integrate: { prompt: "整合两份结论，核对交叉一致性" },
      verify: true,
    },
    taskSpec: { uncertainty: "low", coupling: "independent", writeMode: "readOnly", risk: "r1", oracle: "machine", duration: "oneShot", shape: "homogeneous" },
    ...over,
  };
}

test("engine: 计划→启动→分层调度→验收→MissionComplete 全绿", async () => {
  const dir = mkdtempSync(join(tmpdir(), "agent-cluster-engine-"));
  try {
    const runner = makeRunner();
    const { store, engine } = makeEngine(dir, runner);
    await engine.init();
    const { ok, campaign } = await engine.startCampaign(baseRequest());
    assert.equal(ok, true);
    const final = await settle(engine, campaign.id);
    assert.equal(final.status, "completed");
    assert.deepEqual(final.units.map((u) => u.status), ["accepted", "accepted"]);
    assert.equal(final.mission.ok, true);
    assert.equal(final.scorecard.acceptedUnits, 2);
    assert.deepEqual(final.scorecard.tokens, { input: 40, output: 20 }); // 4 个节点 × 10/5
    assert.equal(final.gates.G0.ok, true);
    assert.equal(final.canaryDone, true);
    // 验收节点是独立会话，且与生产者不同
    const verify = final.nodes.find((n) => n.kind === "verify");
    assert.ok(verify.sessionId.startsWith("sess-verify-"));
    for (const unitNode of final.nodes.filter((n) => n.kind === "unit")) {
      assert.notEqual(unitNode.sessionId, verify.sessionId);
    }
    const kinds = store.listEntries(campaign.id).map((e) => e.kind);
    assert.ok(kinds.includes("campaign.planned"));
    assert.ok(kinds.includes("campaign.started"));
    assert.ok(kinds.includes("canary.passed"));
    assert.ok(kinds.includes("verification.applied"));
    assert.ok(kinds.includes("campaign.completed"));
    assert.equal(store.verify().ok, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("engine: 节点失败后按 retryLimit 重试一次，再成功", async () => {
  const dir = mkdtempSync(join(tmpdir(), "agent-cluster-engine-"));
  try {
    const runner = makeRunner({ failFirst: true });
    const { engine } = makeEngine(dir, runner);
    await engine.init();
    const { ok, campaign } = await engine.startCampaign(baseRequest({
      plan: { units: [{ title: "单结论", prompt: "读 a 给结论" }], verify: true },
    }));
    assert.equal(ok, true);
    const final = await settle(engine, campaign.id);
    assert.equal(final.status, "completed");
    const unitNode = final.nodes.find((n) => n.kind === "unit");
    assert.equal(unitNode.attempts, 2);
    assert.equal(unitNode.status, "completed");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("engine: r2 写任务必须停在 awaiting-human，人类批准才启动", async () => {
  const dir = mkdtempSync(join(tmpdir(), "agent-cluster-engine-"));
  try {
    const runner = makeRunner();
    const { store, engine } = makeEngine(dir, runner);
    await engine.init();
    const { ok, campaign } = await engine.startCampaign(baseRequest({
      stage: "S3",
      policy: { autonomy: "strict" },
      plan: { units: [{ title: "单结论", prompt: "写文件" }], verify: true },
      taskSpec: { uncertainty: "low", coupling: "independent", writeMode: "partitioned", risk: "r2", oracle: "machine", duration: "oneShot", shape: "homogeneous" },
    }));
    assert.equal(ok, true);
    const waiting = await settle(engine, campaign.id);
    assert.equal(waiting.status, "awaiting-human");
    assert.equal(waiting.approvals.length, 1);
    assert.equal(waiting.approvals[0].state, "pending");
    assert.equal(runner.calls.length, 0, "未批准前不得执行任何节点");

    const approved = engine.approve(campaign.id, { approver: "human" });
    assert.equal(approved.ok, true);
    const final = await settle(engine, campaign.id);
    assert.equal(final.status, "completed");
    assert.equal(final.humanApproved, true);
    assert.equal(store.getCampaign(campaign.id).approvals[0].state, "granted");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("engine: 没有模型目录时拒绝启动并说明原因", async () => {
  const dir = mkdtempSync(join(tmpdir(), "agent-cluster-engine-"));
  try {
    const store = new LedgerStore(dir);
    const engine = new ClusterEngine(fakeCtx(), { store, runner: makeRunner(), config: {}, logger: () => {} });
    await engine.init();
    const result = await engine.startCampaign(baseRequest());
    assert.equal(result.ok, false);
    assert.equal(result.campaign, null);
    assert.ok(result.errors[0].includes("模型目录为空"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});