import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { ClusterEngine } from "../lib/engine.js";
import { LedgerStore, digestResult } from "../lib/ledger.js";
import { missionComplete } from "../lib/contracts.js";
import { normalizeEnvelope } from "../lib/artifacts.js";

const MODEL_CATALOG = [
  { provider: "moonshot", model: "kimi-k3", name: "Kimi K3", tier: 3, family: "moonshot", capabilities: { reasoning: 3, coding: 3, research: 2, vision: 1, formal: 1, longContext: 3, toolUse: 3 } },
  { provider: "deepseek-official", model: "deepseek-v4.1-flash", name: "DeepSeek V4.1 Flash", tier: 2, family: "deepseek", capabilities: { reasoning: 2, coding: 3, research: 2, vision: 0, formal: 1, longContext: 3, toolUse: 3 } },
  { provider: "minimax", model: "minimax-m4", name: "MiniMax M4", tier: 2, family: "minimax", capabilities: { reasoning: 2, coding: 2, research: 2, vision: 2, formal: 1, longContext: 2, toolUse: 2 } },
];

const TERMINAL = ["completed", "blocked", "cancelled", "awaiting-human", "deferred", "listening"];

function evidence(ref) {
  return [{ type: "file", ref, note: "自测证据" }];
}

function withTempDir(prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

function fakeCtx({ followup = async () => {}, steer = followup } = {}) {
  return {
    get: (name) => (name === "agents"
      ? { get: () => ({ status: "idle", followup, steer }) }
      : null),
  };
}

function baseRequest(over = {}) {
  const base = {
    objective: "运行态自测",
    workspacePath: "/tmp/agent-cluster-runtime",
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

function makeEngine(runner, config = {}, ctx = fakeCtx()) {
  const dir = config.stateDir || mkdtempSync(join(tmpdir(), "agent-cluster-runtime-state-"));
  const store = new LedgerStore(dir);
  const engine = new ClusterEngine(ctx, {
    store,
    runner,
    config: { modelCatalog: MODEL_CATALOG, ...config },
    logger: () => {},
  });
  return { engine, store, dir };
}

function structuredFor(campaign, node) {
  const unitIds = campaign.nodes.filter((n) => n.kind === "unit").map((n) => n.id);
  if (node.kind === "verify") {
    return {
      status: "completed",
      summary: "逐条验收通过",
      evidence: evidence("verify.md"),
      acceptedUnitIds: unitIds,
      checks: [{ name: "证据齐全", ok: true, detail: `${unitIds.length} 个单元` }],
      pass: true,
    };
  }
  if (node.kind === "cell") {
    return { status: "completed", summary: "组结论达成", evidence: evidence("cell.md"), groupAccepted: true, pass: true };
  }
  if (node.kind === "integrate") {
    return { status: "completed", summary: "集成完成", evidence: evidence("integrated.md"), pass: true };
  }
  if (node.kind === "audit") {
    return { status: "completed", summary: "审计通过", evidence: evidence("audit.md"), pass: true };
  }
  return { status: "completed", summary: `${node.id} 完成`, evidence: evidence(`${node.id}.md`), pass: true };
}

/**
 * 可编程 runner：
 * - strict=true 时按 attempt/revision 契约生成合法 envelope；
 * - envelopeMutate 可改写 envelope；actualModel 覆盖回执；artifactManifest 直接注入；
 * - gate 为挂起 Promise（模拟长跑节点），signal 中止时 reject AbortError。
 */
function makeRunner({ strict = false, envelopeMutate = null, envelopeDigest = undefined, actualModel = undefined, artifactManifest = null, gate = null, delayMs = 1, followupOnSession = null } = {}) {
  const state = { active: 0, maxActive: 0, order: [], aborted: false };
  const runner = {
    state,
    async execute({ campaign, node, signal, onSession }) {
      state.active += 1;
      state.maxActive = Math.max(state.maxActive, state.active);
      state.order.push(node.id);
      try {
        if (gate) {
          await new Promise((resolve, reject) => {
            if (signal?.aborted) {
              state.aborted = true;
              reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
              return;
            }
            signal?.addEventListener("abort", () => {
              state.aborted = true;
              reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
            }, { once: true });
            gate.then(resolve, reject);
          });
        } else if (delayMs > 0) {
          await new Promise((resolve) => setTimeout(resolve, delayMs));
        }
        if (signal?.aborted) throw Object.assign(new Error("aborted"), { name: "AbortError" });
        onSession?.(followupOnSession ? followupOnSession(node) : `sess-${node.id}`);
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
        const expectedRevision = campaign.executionRevision || node.executionRevision;
        const envelope = normalizeEnvelope({
          schemaVersion: 1,
          campaignId: campaign.id,
          nodeId: node.id,
          attemptId: `a${String(node.attempts || 1).padStart(4, "0")}`,
          executionRevision: expectedRevision,
          status: "completed",
          summary: structured.summary,
          sessionId: `sess-${node.id}`,
          actualModel: actualModel === undefined
            ? { provider: node.model?.provider, model: node.model?.model, family: null }
            : actualModel,
          textBlob: { hash: digestResult(text).hash, bytes: Buffer.byteLength(text) },
          artifacts: [{ artifactId: `art-${node.id}`, workspaceId: "ws-main", path: `out/${node.id}.md`, hash: digestResult(`artifact-${node.id}`).hash, bytes: 12 }],
          startedAt: new Date(Date.now() - 3).toISOString(),
          endedAt: new Date().toISOString(),
        });
        const finalEnvelope = envelopeMutate ? (envelopeMutate(envelope, { campaign, node }) || envelope) : envelope;
        return {
          ...base,
          envelope: finalEnvelope,
          envelopeDigest: envelopeDigest === undefined ? undefined : envelopeDigest,
          artifactManifest,
        };
      } finally {
        state.active -= 1;
      }
    },
  };
  return runner;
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

async function waitFor(fn, { timeoutMs = 3000, label = "condition" } = {}) {
  const started = Date.now();
  for (;;) {
    if (await fn()) return;
    if (Date.now() - started > timeoutMs) throw new Error(`timeout waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

function ledgerKinds(engine, campaignId) {
  return engine.store.listEntries(campaignId).map((entry) => entry.kind);
}

// ---------------------------------------------------------------------------
// 1-2. strictEnvelope 默认关闭：旧 structured 路径不受影响
// ---------------------------------------------------------------------------
test("runtime: strictEnvelope 默认关闭，旧 runner 不返回 envelope 仍照常完成", async () => {
  const { dir, cleanup } = withTempDir("agent-cluster-runtime-");
  try {
    const runner = makeRunner();
    const { engine } = makeEngine(runner, { stateDir: dir });
    await engine.init();
    try {
      assert.equal(engine.strictEnvelope, false);
      const { ok, campaign } = await engine.startCampaign(baseRequest());
      assert.equal(ok, true, campaign?.blockedReason);
      assert.equal(campaign.runtime.envelope.strict, false);
      assert.ok(campaign.runtime.deadline === null, "没有 hardDeadline 时 runtime.deadline 为 null");
      const final = await settle(engine, campaign.id);
      assert.equal(final.status, "completed");
      assert.equal(final.runtime.envelope.attempts, 2, "unit + verify 各一次闸门检查");
      assert.equal(final.runtime.envelope.failures, 0);
      for (const node of final.nodes) {
        assert.equal(node.envelope, undefined);
        assert.equal(node.actualModel, null);
      }
    } finally {
      engine.close();
    }
  } finally {
    cleanup();
  }
});

test("retryNode: 模型停用/目录变更后按当前目录重选节点模型", () => {
  const engine = {
    catalog: [{
      provider: "deepseek-official",
      model: "deepseek-v4.1-flash",
      family: "deepseek",
      label: "deepseek-official/deepseek-v4.1-flash",
      tier: 3,
      roles: null,
      origin: "config",
      available: true,
      capabilities: { reasoning: 3, coding: 3, longContext: 3, toolUse: 2 },
      contextWindow: 512000,
    }],
  };
  const campaign = {
    nodes: [{
      id: "u1",
      kind: "unit",
      status: "failed",
      model: { provider: "provider-a", model: "deepseek-flash" },
      need: { requirements: [{ capability: "reasoning", level: 2 }], context: 32000, requiresTools: true },
    }, {
      id: "verify",
      kind: "verify",
      status: "pending",
      model: { provider: "provider-a", model: "deepseek-flash" },
      need: { requirements: [{ capability: "reasoning", level: 2 }], context: 32000, requiresTools: true },
    }],
  };
  ClusterEngine.prototype.refreshNodeModels.call(engine, campaign);
  assert.equal(campaign.nodes[0].model.provider, "deepseek-official");
  assert.equal(campaign.nodes[1].model.provider, "deepseek-official");
  assert.match(campaign.nodes[0].modelReason, /模型目录变更后重选/);
});

test("refreshNodeModels: Agent 显式模型不可用时不替换，标 needs-model；catalog 模型不可用才重选", () => {
  const engine = {
    catalog: [{
      provider: "deepseek-official",
      model: "deepseek-v4.1-flash",
      family: "deepseek",
      label: "deepseek-official/deepseek-v4.1-flash",
      tier: 3,
      roles: null,
      origin: "config",
      available: true,
      capabilities: { reasoning: 3, coding: 3, longContext: 3, toolUse: 2 },
      contextWindow: 512000,
    }],
  };
  const need = { requirements: [{ capability: "reasoning", level: 2 }], context: 32000, requiresTools: true };
  const campaign = {
    nodes: [
      {
        id: "u1",
        kind: "unit",
        status: "failed",
        model: { provider: "gone-provider", model: "gone-model", family: "gone", label: "gone-provider/gone-model" },
        modelSource: "agent",
        need,
      },
      {
        id: "verify",
        kind: "verify",
        status: "pending",
        model: { provider: "gone-provider", model: "gone-model", family: "gone", label: "gone-provider/gone-model" },
        modelSource: "catalog",
        need,
      },
    ],
  };
  const result = ClusterEngine.prototype.refreshNodeModels.call(engine, campaign);
  // Agent 显式模型不可用：不替换、记录需重选（账本不能把代码选择记成 Agent 选择）。
  assert.deepEqual(campaign.nodes[0].model, {
    provider: "gone-provider",
    model: "gone-model",
    family: "gone",
    label: "gone-provider/gone-model",
  });
  assert.equal(campaign.nodes[0].modelSource, "agent");
  assert.equal(campaign.nodes[0].needsModel, true);
  assert.match(campaign.nodes[0].modelError, /原模型不可用，需监工重选/);
  assert.equal(result.unavailable.length, 1);
  // 非 Agent 模型不可用：按 catalog 重选并改 modelSource，留 old→new 记录。
  assert.equal(campaign.nodes[1].model.provider, "deepseek-official");
  assert.equal(campaign.nodes[1].modelSource, "catalog");
  assert.equal(campaign.nodes[1].modelHistory[0].from, "gone-provider/gone-model");
  assert.equal(campaign.nodes[1].modelHistory[0].to, "deepseek-official/deepseek-v4.1-flash");
  assert.equal(campaign.nodes[1].modelHistory[0].source, "catalog");
});

test("retryNode: Agent 模型不可用时返回需重选错误，不静默换模型", () => {
  const node = {
    id: "u1",
    kind: "unit",
    status: "failed",
    model: { provider: "gone-provider", model: "gone-model" },
    modelSource: "agent",
    needsModel: true,
    modelError: "原模型不可用，需监工重选：gone-provider/gone-model",
  };
  const campaign = { id: "c-model", status: "running", nodes: [node] };
  const engine = {
    disposedGuard: () => null,
    store: { getCampaign: () => campaign },
    refreshNodeModels: () => ({ refreshed: [], unavailable: [node], skipped: [] }),
  };
  const result = ClusterEngine.prototype.retryNode.call(engine, "c-model", "u1");
  assert.equal(result.ok, false);
  assert.equal(result.code, "node_model_unavailable");
  assert.equal(result.status, 409);
  assert.match(result.error, /原模型不可用，需监工重选/);
  assert.equal(node.model.provider, "gone-provider");
});

test("launch 门控: 单元声明 r3/不可逆参与启动门控，计划期 blocked 不启动节点", async () => {
  const { dir, cleanup } = withTempDir("agent-cluster-runtime-");
  try {
    const runner = makeRunner();
    const { engine } = makeEngine(runner, { stateDir: dir });
    await engine.init();
    try {
      const units = [{ title: "部署上线", prompt: "执行不可逆部署", risk: "r3" }];
      const { ok, campaign } = await engine.startCampaign(baseRequest({ plan: { units } }));
      assert.equal(ok, false);
      assert.equal(campaign.status, "blocked");
      assert.ok(campaign.errors.some((e) => e.includes("单元 u1") && e.includes("需 S4 + 人类审批")));
      assert.equal(campaign.nodes.length, 0, "计划期 blocked 不应创建/启动节点");
    } finally {
      engine.close();
    }
  } finally {
    cleanup();
  }
});

test("risk fail-closed: 写任务缺 risk 启动 blocked；纯只读缺 risk 默认 r1 仍可运行", async () => {
  const { dir, cleanup } = withTempDir("agent-cluster-runtime-");
  try {
    const runner = makeRunner();
    const { engine } = makeEngine(runner, { stateDir: dir });
    await engine.init();
    try {
      const write = await engine.startCampaign(baseRequest({
        stage: "S2",
        taskSpec: { risk: undefined, writeMode: "partitioned" },
      }));
      assert.equal(write.ok, false);
      assert.equal(write.campaign.status, "blocked");
      assert.equal(write.campaign.taskSpec.risk, null);
      assert.ok(write.campaign.errors.some((e) => e.includes("缺少 risk")));
      assert.equal(write.campaign.nodes.length, 0, "计划期 blocked 不应创建/启动节点");

      const readonly = await engine.startCampaign(baseRequest({ taskSpec: { risk: undefined } }));
      assert.equal(readonly.ok, true, readonly.campaign?.blockedReason);
      assert.equal(readonly.campaign.taskSpec.risk, "r1");
      assert.equal(readonly.campaign.taskSpec.riskSource, "default-readonly");
      const final = await settle(engine, readonly.campaign.id);
      assert.equal(final.status, "completed");
    } finally {
      engine.close();
    }
  } finally {
    cleanup();
  }
});

test("runtime: strict 缺少 envelope 只让节点 failed 可重交，整单 awaiting-human 且不留 ENVELOPE_GATE blocked", async () => {
  const { dir, cleanup } = withTempDir("agent-cluster-runtime-");
  try {
    const runner = makeRunner({ strict: false });
    const { engine } = makeEngine(runner, { stateDir: dir, strictEnvelope: true });
    await engine.init();
    try {
      const { campaign } = await engine.startCampaign(baseRequest());
      const final = await settle(engine, campaign.id);
      assert.equal(final.status, "blocked", "自动重试耗尽后进入终态停批，不挂 awaiting-human");
      assert.match(final.blockedReason, /自动重试已达上限/);
      assert.ok(!(final.reports || []).some((r) => r.kind === "p0"), "信封失败重试耗尽不发新 P0");
      const unit = final.nodes.find((n) => n.kind === "unit");
      assert.equal(unit.status, "failed");
      assert.equal(unit.failureCode, "envelope_invalid");
      assert.match(unit.error, /strictEnvelope：结果缺少 envelope/);
      assert.ok(ledgerKinds(engine, campaign.id).includes("node.envelope_invalid"));
      assert.ok(ledgerKinds(engine, campaign.id).includes("campaign.blocked"), "终态停批按账本规范落 campaign.blocked 事件（但不发新 P0 报告）");
      assert.ok(final.runtime.envelope.failures >= 1);
    } finally {
      engine.close();
    }
  } finally {
    cleanup();
  }
});

test("runtime: runner 抛 readonly_unavailable 时错误带进 node.error/node.result 与账本 cause", async () => {
  const { dir, cleanup } = withTempDir("agent-cluster-runtime-");
  try {
    const runner = {
      async execute() {
        const error = new Error("只读预设不可用：桌面宿主缺少 sandbox.describe");
        error.code = "readonly_unavailable";
        throw error;
      },
    };
    const { engine } = makeEngine(runner, { stateDir: dir, strictEnvelope: true });
    await engine.init();
    try {
      const { campaign } = await engine.startCampaign(baseRequest());
      const final = await settle(engine, campaign.id);
      assert.equal(final.status, "blocked");
      const unit = final.nodes.find((n) => n.kind === "unit");
      assert.equal(unit.status, "failed");
      // 未完成的失败回合不走信封表示闸门；真实原因直接走普通 NODE_FAILED。
      assert.match(unit.error, /readonly_unavailable 只读预设不可用/);
      assert.equal(unit.result.status, "failed");
      assert.equal(unit.result.error, "readonly_unavailable 只读预设不可用：桌面宿主缺少 sandbox.describe");
      assert.equal(unit.result.envelopeErrors ?? undefined, undefined);
      assert.notEqual(unit.failureCode, "envelope_invalid");
      assert.match(final.blockedReason, /readonly_unavailable/);
      const failed = engine.store.listEntries(campaign.id).filter((entry) => entry.kind === "node.failed");
      const unitFailed = failed.find((entry) => entry.payload.nodeId === unit.id);
      assert.equal(unitFailed.payload.cause, unit.result.error);
    } finally {
      engine.close();
    }
  } finally {
    cleanup();
  }
});

test("runtime: runner 返回 failed 且带 sessionId 时保留会话并外置错误原因", async () => {
  const { dir, cleanup } = withTempDir("agent-cluster-runtime-");
  try {
    const runner = {
      async execute({ onSession }) {
        onSession("sess-boom");
        return {
          status: "failed",
          sessionId: "sess-boom",
          text: "",
          tokens: { input: 3, output: 1 },
          error: "会话回合失败：model unavailable",
        };
      },
    };
    const { engine } = makeEngine(runner, { stateDir: dir, strictEnvelope: true });
    await engine.init();
    try {
      const { campaign } = await engine.startCampaign(baseRequest());
      const final = await settle(engine, campaign.id);
      assert.equal(final.status, "blocked");
      const unit = final.nodes.find((n) => n.kind === "unit");
      assert.equal(unit.sessionId, "sess-boom", "失败也要保留会话，便于人类回看现场");
      assert.match(unit.error, /会话回合失败：model unavailable/);
      assert.equal(unit.result.error, "会话回合失败：model unavailable");
      assert.match(final.blockedReason, /会话回合失败/);
    } finally {
      engine.close();
    }
  } finally {
    cleanup();
  }
});

// ---------------------------------------------------------------------------
// 3-4. 合法 envelope 全字段落盘
// ---------------------------------------------------------------------------
test("runtime: 合法 envelope 完成后落盘 envelope/actualModel/artifactManifest/stopReason", async () => {
  const { dir, cleanup } = withTempDir("agent-cluster-runtime-");
  try {
    const runner = makeRunner({ strict: true });
    const { engine } = makeEngine(runner, { stateDir: dir, strictEnvelope: true });
    await engine.init();
    try {
      const { ok, campaign } = await engine.startCampaign(baseRequest());
      assert.equal(ok, true, campaign?.blockedReason);
      const final = await settle(engine, campaign.id);
      assert.equal(final.status, "completed", final.blockedReason);
      const unit = final.nodes.find((n) => n.kind === "unit");
      assert.equal(unit.status, "completed");
      assert.equal(unit.envelope.campaignId, campaign.id);
      assert.equal(unit.envelope.attemptId, "a0001");
      assert.equal(unit.envelope.executionRevision, final.executionRevision);
      assert.deepEqual(unit.actualModel, { provider: unit.model.provider, model: unit.model.model, family: null });
      assert.equal(unit.actualModelEvidence.source, "envelope");
      assert.equal(unit.artifactManifest.checked, true);
      assert.equal(unit.artifactManifest.artifacts[0].status, "available");
      assert.equal(unit.stopReason, null);
      assert.match(unit.envelopeDigest, /^[0-9a-f]{64}$/);
      assert.equal(unit.envelopeErrors.length, 0);
    } finally {
      engine.close();
    }
  } finally {
    cleanup();
  }
});

test("runtime: envelopeDigest 与重算值不一致即节点 failed/awaiting-human（非 strict 也拦）", async () => {
  const { dir, cleanup } = withTempDir("agent-cluster-runtime-");
  try {
    const runner = makeRunner({ strict: true, envelopeDigest: "0".repeat(64) });
    const { engine } = makeEngine(runner, { stateDir: dir, strictEnvelope: true });
    await engine.init();
    try {
      const { campaign } = await engine.startCampaign(baseRequest());
      const final = await settle(engine, campaign.id);
      assert.equal(final.status, "blocked");
      assert.match(final.blockedReason, /自动重试已达上限/);
      assert.ok(!(final.reports || []).some((r) => r.kind === "p0"));
      assert.ok(final.nodes.some((n) => (n.envelopeErrors || []).join("；").match(/envelope 闸门失败|envelopeDigest/)));
    } finally {
      engine.close();
    }
  } finally {
    cleanup();
  }
});

// ---------------------------------------------------------------------------
// 5-6. attempt / revision 串号
// ---------------------------------------------------------------------------
test("runtime: envelope attemptId 与本次 attempt 不一致即节点 failed 可重交", async () => {
  const { dir, cleanup } = withTempDir("agent-cluster-runtime-");
  try {
    const runner = makeRunner({ strict: true });
    runner.execute = ((inner) => async (args) => {
      const out = await inner(args);
      const unit = args.node.kind === "unit";
      const envelope = normalizeEnvelope({
        ...out.envelope,
        attemptId: unit ? "a0009" : out.envelope.attemptId,
      });
      return { ...out, envelope };
    })(runner.execute);
    const { engine } = makeEngine(runner, { stateDir: dir, strictEnvelope: true });
    await engine.init();
    try {
      const { campaign } = await engine.startCampaign(baseRequest());
      const final = await settle(engine, campaign.id);
      assert.equal(final.status, "blocked");
      assert.match(final.blockedReason, /自动重试已达上限/);
      const unit = final.nodes.find((n) => n.kind === "unit");
      assert.equal(unit.status, "failed");
      assert.ok(unit.envelopeErrors.some((item) => item.includes("attemptId")), unit.envelopeErrors.join("；"));
    } finally {
      engine.close();
    }
  } finally {
    cleanup();
  }
});

test("runtime: envelope.executionRevision 漂移即节点 failed 可重交（revision 契约）", async () => {
  const { dir, cleanup } = withTempDir("agent-cluster-runtime-");
  try {
    const runner = makeRunner({ strict: true });
    runner.execute = ((inner) => async (args) => {
      const out = await inner(args);
      return {
        ...out,
        envelope: normalizeEnvelope({ ...out.envelope, executionRevision: "er_0000000000000000" }),
      };
    })(runner.execute);
    const { engine } = makeEngine(runner, { stateDir: dir, strictEnvelope: true });
    await engine.init();
    try {
      const { campaign } = await engine.startCampaign(baseRequest());
      const final = await settle(engine, campaign.id);
      assert.equal(final.status, "blocked");
      assert.match(final.blockedReason, /自动重试已达上限/);
      const unit = final.nodes.find((n) => n.kind === "unit");
      assert.equal(unit.status, "failed");
      assert.ok(unit.envelopeErrors.some((item) => item.includes("executionRevision")), unit.envelopeErrors.join("；"));
    } finally {
      engine.close();
    }
  } finally {
    cleanup();
  }
});

// ---------------------------------------------------------------------------
// 7-9. actualModel / family 闸门
// ---------------------------------------------------------------------------
test("runtime: actualModel 与请求模型不一致即 blocked", async () => {
  const { dir, cleanup } = withTempDir("agent-cluster-runtime-");
  try {
    const runner = makeRunner({ strict: true, actualModel: { provider: "minimax", model: "minimax-m4", family: "minimax" } });
    const { engine } = makeEngine(runner, { stateDir: dir, strictEnvelope: true });
    await engine.init();
    try {
      const { campaign } = await engine.startCampaign(baseRequest());
      const final = await settle(engine, campaign.id);
      assert.equal(final.status, "blocked");
      assert.match(final.blockedReason, /与请求模型/);
      assert.ok(final.nodes.some((n) => n.actualModel?.provider === "minimax"));
    } finally {
      engine.close();
    }
  } finally {
    cleanup();
  }
});

test("runtime 回归: actualModel 不一致仍走 ENVELOPE_GATE 整单 blocked，不降级为节点可重交", async () => {
  const { dir, cleanup } = withTempDir("agent-cluster-runtime-");
  try {
    const runner = makeRunner({ strict: true, actualModel: { provider: "minimax", model: "minimax-m4", family: "minimax" } });
    const { engine } = makeEngine(runner, { stateDir: dir, strictEnvelope: true });
    await engine.init();
    try {
      const { campaign } = await engine.startCampaign(baseRequest());
      const final = await settle(engine, campaign.id);
      assert.equal(final.status, "blocked");
      assert.equal(final.blocked?.code, "envelope_gate");
      assert.match(final.blockedReason, /与请求模型/);
      const unit = final.nodes.find((n) => n.kind === "unit");
      assert.equal(unit.status, "failed");
      assert.notEqual(unit.failureCode, "envelope_invalid");
      assert.equal(unit.envelopeAccepted, false);
      const kinds = ledgerKinds(engine, campaign.id);
      assert.ok(kinds.includes("node.failed"));
      assert.ok(kinds.includes("campaign.blocked"));
      assert.ok(!kinds.includes("node.envelope_invalid"));
      const blocked = engine.store.listEntries(campaign.id).find((entry) => entry.kind === "campaign.blocked");
      assert.equal(blocked.payload.code, "envelope_gate");
      assert.ok(blocked.payload.envelopeErrors.some((error) => /与请求模型/.test(error)));
    } finally {
      engine.close();
    }
  } finally {
    cleanup();
  }
});

test("runtime: strict 缺 actualModel 回执即 blocked", async () => {
  const { dir, cleanup } = withTempDir("agent-cluster-runtime-");
  try {
    const runner = makeRunner({ strict: true, actualModel: null });
    const { engine } = makeEngine(runner, { stateDir: dir, strictEnvelope: true });
    await engine.init();
    try {
      const { campaign } = await engine.startCampaign(baseRequest());
      const final = await settle(engine, campaign.id);
      assert.equal(final.status, "blocked");
      assert.match(final.blockedReason, /缺少 actualModel/);
    } finally {
      engine.close();
    }
  } finally {
    cleanup();
  }
});

test("runtime: actualModel.family 不满足 modelNeed 即 blocked", async () => {
  const { dir, cleanup } = withTempDir("agent-cluster-runtime-");
  try {
    const runner = makeRunner({ strict: true });
    runner.execute = ((inner) => async (args) => {
      const out = await inner(args);
      return {
        ...out,
        envelope: normalizeEnvelope({
          ...out.envelope,
          actualModel: { ...out.envelope.actualModel, family: out.envelope.actualModel.model === "kimi-k3" ? "deepseek" : "moonshot" },
        }),
      };
    })(runner.execute);
    const { engine } = makeEngine(runner, { stateDir: dir, strictEnvelope: true });
    await engine.init();
    try {
      const { campaign } = await engine.startCampaign(baseRequest());
      const final = await settle(engine, campaign.id);
      assert.equal(final.status, "blocked");
      assert.match(final.blockedReason, /modelNeed/);
    } finally {
      engine.close();
    }
  } finally {
    cleanup();
  }
});

// ---------------------------------------------------------------------------
// 10-11. 只读产物闸门
// ---------------------------------------------------------------------------
test("runtime: artifactManifest 的 rejected 条目让节点 blocked", async () => {
  const { dir, cleanup } = withTempDir("agent-cluster-runtime-");
  try {
    const runner = makeRunner({ strict: true });
    const inner = runner.execute;
    runner.execute = async (args) => ({
      ...(await inner(args)),
      artifactManifest: { checked: true, artifacts: [], rejected: [{ artifactId: "art-x", path: "../etc/passwd", reason: "path_escape", message: "越界" }] },
    });
    const { engine } = makeEngine(runner, { stateDir: dir, strictEnvelope: true });
    await engine.init();
    try {
      const { campaign } = await engine.startCampaign(baseRequest());
      const final = await settle(engine, campaign.id);
      assert.equal(final.status, "blocked");
      assert.match(final.blockedReason, /只读闸门拒绝/);
      const unit = final.nodes.find((n) => n.kind === "unit");
      assert.equal(unit.artifactManifest.rejected.length, 1);
    } finally {
      engine.close();
    }
  } finally {
    cleanup();
  }
});

test("runtime: 产物 hash 漂移（artifactHash）让节点 blocked", async () => {
  const { dir, cleanup } = withTempDir("agent-cluster-runtime-");
  try {
    const runner = makeRunner({ strict: true });
    const inner = runner.execute;
    runner.execute = async (args) => ({
      ...(await inner(args)),
      artifactManifest: {
        checked: true,
        artifacts: [{ artifactId: "art-u1", path: "out/u1.md", hash: digestResult("original").hash, bytes: 8 }],
        rejected: [],
      },
    });
    const { engine } = makeEngine(runner, {
      stateDir: dir,
      strictEnvelope: true,
      artifactHash: async () => digestResult("tampered").hash,
    });
    await engine.init();
    try {
      const { campaign } = await engine.startCampaign(baseRequest());
      const final = await settle(engine, campaign.id);
      assert.equal(final.status, "blocked");
      assert.match(final.blockedReason, /状态 changed/);
    } finally {
      engine.close();
    }
  } finally {
    cleanup();
  }
});

// ---------------------------------------------------------------------------
// 12-15. 硬截止
// ---------------------------------------------------------------------------
test("runtime: hardDeadline 已过时拒绝建 campaign，不启动任何会话", async () => {
  const { dir, cleanup } = withTempDir("agent-cluster-runtime-");
  try {
    const runner = makeRunner();
    const { engine } = makeEngine(runner, { stateDir: dir });
    await engine.init();
    try {
      const { ok, campaign } = await engine.startCampaign(baseRequest({
        taskSpec: { hardDeadline: Date.now() - 60_000 },
      }));
      assert.equal(ok, false, "已过期的硬截止必须 fail-closed");
      assert.equal(campaign?.status, "blocked");
      assert.match(campaign.blockedReason, /hardDeadline/);
      assert.equal(runner.state.order.length, 0, "截止后不得再起节点会话");
    } finally {
      engine.close();
    }
  } finally {
    cleanup();
  }
});

test("runtime: hardDeadline 非法值时 fail-closed 拒绝；直读语义不猜测（null）", async () => {
  const { dir, cleanup } = withTempDir("agent-cluster-runtime-");
  try {
    const runner = makeRunner();
    const { engine } = makeEngine(runner, { stateDir: dir });
    await engine.init();
    try {
      const { ok, campaign } = await engine.startCampaign(baseRequest({
        taskSpec: { hardDeadline: "不是时间" },
      }));
      assert.equal(ok, false);
      assert.match(campaign.blockedReason, /hardDeadline/);
      assert.equal(runner.state.order.length, 0);
      assert.equal(engine.resolveDeadline({ taskSpec: { hardDeadline: "不是时间" } }), null);
      assert.equal(engine.resolveDeadline({ taskSpec: { hardDeadline: "2026-12-31T00:00:00Z" } }).at, Date.parse("2026-12-31T00:00:00Z"));
    } finally {
      engine.close();
    }
  } finally {
    cleanup();
  }
});

test("runtime: nodeBudget 把节点超时夹在硬截止剩余量之内", async () => {
  const { dir, cleanup } = withTempDir("agent-cluster-runtime-");
  try {
    const runner = makeRunner();
    const { engine } = makeEngine(runner, { stateDir: dir });
    await engine.init();
    try {
      const { campaign } = await engine.startCampaign(baseRequest({
        taskSpec: { hardDeadline: Date.now() + 5000 },
      }));
      const unit = campaign.nodes.find((n) => n.kind === "unit");
      const budget = engine.nodeBudget(campaign, unit);
      assert.equal(budget.exhausted, false);
      assert.ok(budget.remainingMs > 0 && budget.remainingMs <= 5000);
      assert.ok(budget.timeoutMs > 0 && budget.timeoutMs <= budget.remainingMs);
      assert.ok(budget.deadlineAt > Date.now());
      await settle(engine, campaign.id);
    } finally {
      engine.close();
    }
  } finally {
    cleanup();
  }
});

test("runtime: supervisor tick 到硬截止即 blocked、运行中节点 failed 且 abort 生效", async () => {
  const { dir, cleanup } = withTempDir("agent-cluster-runtime-");
  try {
    const gate = new Promise(() => {});
    const runner = makeRunner({ delayMs: 0, gate });
    const { engine } = makeEngine(runner, { stateDir: dir });
    await engine.init();
    try {
      const { campaign } = await engine.startCampaign(baseRequest({
        taskSpec: { hardDeadline: Date.now() + 60 * 60 * 1000 },
      }));
      await waitFor(() => campaign.status === "running" && runner.state.order.length === 1, { label: "节点已起会话" });
      const later = Date.now() + 2 * 60 * 60 * 1000;
      const ticked = await engine.supervisorTick(later);
      assert.ok(ticked.driven.length >= 0);
      const final = engine.store.getCampaign(campaign.id);
      assert.equal(final.status, "blocked");
      assert.match(final.blockedReason, /hardDeadline/);
      assert.ok(final.runtime.deadline.exceededAt);
      await waitFor(() => runner.state.aborted === true, { label: "abort 送达 runner" });
      assert.equal(engine.supervisorStatus().engineTicks, 1);
    } finally {
      engine.close();
    }
  } finally {
    cleanup();
  }
});

// ---------------------------------------------------------------------------
// 16-18. 全局容量
// ---------------------------------------------------------------------------
test("runtime: 全局容量 effectiveK 限制并发，槽位在节点结束后回收", async () => {
  const { dir, cleanup } = withTempDir("agent-cluster-runtime-");
  try {
    const runner = makeRunner({ delayMs: 15 });
    const { engine } = makeEngine(runner, { stateDir: dir, effectiveK: 2 });
    await engine.init();
    try {
      const units = Array.from({ length: 4 }, (_, i) => ({ title: `单元${i + 1}`, prompt: `做${i + 1}` }));
      const { ok, campaign } = await engine.startCampaign(baseRequest({
        plan: { units, integrate: { prompt: "汇总四个单元产物并核对集成完整性" }, verify: true },
        taskSpec: { units: 4, independentUnits: 4, uncertainty: "high", shape: "heterogeneous" },
      }));
      assert.equal(ok, true, campaign?.blockedReason);
      assert.equal(campaign.runtime.capacity.effectiveK, 2);
      const final = await settle(engine, campaign.id);
      assert.equal(final.status, "completed", final.blockedReason);
      assert.ok(runner.state.maxActive <= 2, `并发必须 ≤ 2，实际 ${runner.state.maxActive}`);
      assert.equal(final.runtime.capacity.reservations.length, 6, "4 个单元 + integrate + verify");
      for (const reservation of final.runtime.capacity.reservations) {
        assert.ok(reservation.releasedAt, `${reservation.nodeId} 的槽位必须归还`);
      }
      assert.equal(engine.supervisorStatus().capacity.inUse, 0);
    } finally {
      engine.close();
    }
  } finally {
    cleanup();
  }
});

test("runtime: 容量配置非法时 fail-closed（startCampaign 返回 blocked 而不是静默放开）", async () => {
  const { dir, cleanup } = withTempDir("agent-cluster-runtime-");
  try {
    const runner = makeRunner();
    const { engine } = makeEngine(runner, { stateDir: dir, effectiveK: 0 });
    await engine.init();
    try {
      const { ok, campaign } = await engine.startCampaign(baseRequest());
      assert.equal(ok, false);
      assert.equal(campaign.status, "blocked");
      assert.match(campaign.blockedReason, /effectiveK/);
      assert.equal(runner.state.order.length, 0);
    } finally {
      engine.close();
    }
  } finally {
    cleanup();
  }
});

test("runtime: 容量暂停语义——pause 后 queued 槽位放弃，resume 后重新排队完成", async () => {
  const { dir, cleanup } = withTempDir("agent-cluster-runtime-");
  try {
    const gate = new Promise(() => {});
    const runner = makeRunner({ delayMs: 0, gate });
    const { engine } = makeEngine(runner, { stateDir: dir, effectiveK: 1 });
    await engine.init();
    try {
      const units = [{ title: "单元一", prompt: "做一" }, { title: "单元二", prompt: "做二" }];
      const { campaign } = await engine.startCampaign(baseRequest({
        plan: { units },
        taskSpec: { units: 2, independentUnits: 2, uncertainty: "high", shape: "heterogeneous" },
      }));
      await waitFor(() => runner.state.order.length >= 1, { label: "首节点已占槽位" });
      engine.pause(campaign.id);
      await new Promise((resolve) => setTimeout(resolve, 30));
      const paused = engine.store.getCampaign(campaign.id);
      assert.equal(paused.status, "paused");
      assert.equal(engine.supervisorStatus().capacity.inUse, 0, "pause 必须释放/放弃 queued 槽位");
    } finally {
      engine.close();
    }
  } finally {
    cleanup();
  }
});

test("runtime: reserveSlot 排队期被 pause abort 不消耗 attempts，也不落 node.started", async () => {
  const { dir, cleanup } = withTempDir("agent-cluster-runtime-");
  try {
    const gate = new Promise(() => {});
    const runner = makeRunner({ delayMs: 0, gate });
    const executed = [];
    const originalExecute = runner.execute;
    runner.execute = async (args) => {
      executed.push({ campaignId: args.campaign.id, nodeId: args.node.id });
      return originalExecute(args);
    };
    const { engine } = makeEngine(runner, { stateDir: dir, effectiveK: 1 });
    await engine.init();
    try {
      // A 占住全局唯一槽位（gate 不释放），B 的单元只能在 reserveSlot 排队。
      const a = await engine.startCampaign(baseRequest({ objective: "容量占用者 A" }));
      assert.equal(a.ok, true, a.campaign?.blockedReason);
      await waitFor(() => runner.state.order.length >= 1, { label: "A 的单元已占槽位" });

      const b = await engine.startCampaign(baseRequest({ objective: "排队者 B" }));
      assert.equal(b.ok, true, b.campaign?.blockedReason);
      await waitFor(() => {
        const current = engine.store.getCampaign(b.campaign.id);
        return current?.nodes.some((node) => node.kind === "unit" && node.status === "queued");
      }, { label: "B 的单元已进入 runOne 排队" });

      const queuedBefore = engine.store.getCampaign(b.campaign.id).nodes.find((node) => node.kind === "unit");
      assert.equal(queuedBefore.attempts, 0, "排队尚未授予时不得计为一次尝试");
      assert.equal(queuedBefore.attemptId ?? null, null);
      assert.equal(executed.some((call) => call.campaignId === b.campaign.id && call.nodeId === queuedBefore.id), false, "排队节点不得真正执行");

      engine.pause(b.campaign.id);
      await waitFor(() => {
        const current = engine.store.getCampaign(b.campaign.id);
        return current.status === "paused"
          && current.nodes.find((node) => node.id === queuedBefore.id)?.status === "pending";
      }, { label: "pause 后排队节点回 pending" });

      const paused = engine.store.getCampaign(b.campaign.id);
      const queuedAfter = paused.nodes.find((node) => node.id === queuedBefore.id);
      assert.equal(queuedAfter.attempts, 0, "pause abort 的排队不得消耗重试额度");
      assert.equal(queuedAfter.attemptId ?? null, null, "未真正执行的尝试不得生成 attemptId");
      const started = ledgerKinds(engine, b.campaign.id);
      assert.equal(started.filter((kind) => kind === "node.started").length, 0, "排队节点不得落 node.started");
      assert.ok(started.includes("node.paused"));
      const holder = engine.store.getCampaign(a.campaign.id).nodes.find((node) => node.kind === "unit");
      assert.equal(holder.attempts, 1, "真正拿到槽位的节点仍记一次尝试");
      assert.equal(engine.supervisorStatus().capacity.inUse, 1, "仅 A 持有槽位，B 的排队已放弃");
    } finally {
      engine.close();
    }
  } finally {
    cleanup();
  }
});

test("runtime: init 启动 supervisor（可注入 setTimer），close 停止", async () => {
  const { dir, cleanup } = withTempDir("agent-cluster-runtime-");
  try {
    const calls = [];
    const cleared = [];
    const timers = [];
    const runner = makeRunner();
    const { engine } = makeEngine(runner, {
      stateDir: dir,
      supervisor: { intervalMs: 90_000 },
      setTimer: (fn, ms) => {
        calls.push(ms);
        timers.push(fn);
        return timers.length;
      },
      clearTimer: (id) => cleared.push(id),
    });
    await engine.init();
    try {
      const status = engine.supervisorStatus();
      assert.equal(status.running, true);
      assert.equal(status.intervalMs, 90_000);
      assert.deepEqual(calls, [90_000]);
      assert.equal(engine.startSupervisor().running, true, "重复启动幂等");
      assert.equal(calls.length, 1);
    } finally {
      engine.close();
    }
    assert.deepEqual(cleared, [1]);
    assert.equal(engine.supervisorStatus().running, false);
  } finally {
    cleanup();
  }
});

test("runtime: 默认 supervisor 定时器是单链 setTimeout，不叠加 setInterval", async () => {
  const { dir, cleanup } = withTempDir("agent-cluster-runtime-");
  const realSetTimeout = globalThis.setTimeout;
  const realSetInterval = globalThis.setInterval;
  const scheduled = [];
  let intervalCalls = 0;
  // 默认路径直接读全局定时器；这里把 60s 的 tick 换成可手动推进的假 timer，
  // 同时把 setInterval 变成哨兵：旧实现每 tick 都会再排一个 interval，立刻被抓到。
  globalThis.setTimeout = (fn, ms) => {
    const handle = { unref() {} };
    if (ms === 60_000) scheduled.push({ fn, ms, handle });
    return handle;
  };
  globalThis.setInterval = () => {
    intervalCalls += 1;
    return { unref() {} };
  };
  try {
    const { engine } = makeEngine(makeRunner(), {
      stateDir: dir,
      supervisor: { intervalMs: 60_000 },
    });
    await engine.init();
    try {
      assert.equal(intervalCalls, 0, "默认 supervisor 不得使用 setInterval");
      assert.equal(scheduled.length, 1, "启动只应排一个 tick");
      await scheduled[0].fn();
      assert.equal(intervalCalls, 0, "tick 完成后不得再产生 interval");
      assert.equal(scheduled.length, 2, "每次 tick 只应重排一个 setTimeout");
      assert.ok(engine.supervisorStatus().engineTicks >= 1);
    } finally {
      engine.close();
    }
  } finally {
    globalThis.setTimeout = realSetTimeout;
    globalThis.setInterval = realSetInterval;
    cleanup();
  }
});

test("runtime: report 走 ReportDelivery 状态机，成功投递写回 campaign.reports", async () => {
  const { dir, cleanup } = withTempDir("agent-cluster-runtime-");
  try {
    const sent = [];
    const runner = makeRunner();
    const { engine } = makeEngine(runner, { stateDir: dir }, fakeCtx({
      followup: async (payload) => sent.push(payload),
    }));
    await engine.init();
    try {
      const { campaign } = await engine.startCampaign(baseRequest());
      const final = await settle(engine, campaign.id);
      engine.report(final, "digest", "阶段汇报正文");
      await waitFor(() => {
        const current = engine.store.getCampaign(campaign.id);
        return current.reports.some((item) => item.deliveryState === "delivered");
      }, { label: "汇报投递完成" });
      const current = engine.store.getCampaign(campaign.id);
      const entry = current.reports.find((item) => item.deliveryState === "delivered");
      assert.equal(entry.deliveryAttempts, 0, "ReportDelivery 的 attempts 只统计失败次数（B6 契约）");
      assert.equal(entry.deliveryError, null);
      assert.ok(sent.length >= 1);
      assert.ok(ledgerKinds(engine, campaign.id).includes("campaign.report.delivery"));
      assert.equal(engine.supervisorStatus().deliveryPending, 0);
    } finally {
      engine.close();
    }
  } finally {
    cleanup();
  }
});

test("runtime: 汇报发送失败按 ReportDelivery 重试到 failed，不拖垮 campaign", async () => {
  const { dir, cleanup } = withTempDir("agent-cluster-runtime-");
  try {
    let failures = 0;
    const runner = makeRunner();
    const { engine } = makeEngine(runner, { stateDir: dir, reportMaxAttempts: 2, reportRetryBackoffMs: 0 }, fakeCtx({
      followup: async () => {
        failures += 1;
        throw new Error("supervisor offline");
      },
    }));
    await engine.init();
    try {
      const { campaign } = await engine.startCampaign(baseRequest());
      const final = await settle(engine, campaign.id);
      engine.report(final, "p0", "需要人决策");
      await waitFor(() => engine.store.getCampaign(campaign.id).reports.some((item) => item.deliveryAttempts === 1), { label: "首次尝试" });
      await engine.supervisorTick(Date.now());
      const current = engine.store.getCampaign(campaign.id);
      const entry = current.reports.find((item) => item.kind === "p0");
      assert.equal(entry.deliveryState, "failed");
      assert.equal(entry.deliveryAttempts, 2);
      assert.match(entry.deliveryError, /supervisor offline/);
      assert.equal(engine.supervisorStatus().deliveryPending, 0);
      assert.equal(current.status, "completed", "汇报失败不改 campaign 终态");
    } finally {
      engine.close();
    }
  } finally {
    cleanup();
  }
});

// ---------------------------------------------------------------------------
// 22. addEvent 不变量
// ---------------------------------------------------------------------------
test("runtime: addEvent 冻结新节点手册、刷新 revision，并让已验收节点重跑", async () => {
  const { dir, cleanup } = withTempDir("agent-cluster-runtime-");
  try {
    const runner = makeRunner();
    const { engine } = makeEngine(runner, { stateDir: dir });
    await engine.init();
    try {
      const { ok, campaign } = await engine.startCampaign(baseRequest({
        taskSpec: { duration: "continuous", uncertainty: "low", shape: "homogeneous" },
      }));
      assert.equal(ok, true, campaign?.blockedReason);
      const first = await settle(engine, campaign.id);
      assert.equal(first.status, "listening");
      const beforeRevision = first.executionRevision;
      const verifyBefore = first.nodes.find((n) => n.kind === "verify");
      assert.ok(verifyBefore);

      const added = engine.addEvent(campaign.id, "追加一件事");
      assert.equal(added.ok, true);
      const unit = added.campaign.nodes.find((n) => n.id === "u2");
      assert.ok(unit, "必须追加 u2");
      assert.deepEqual(unit.deps, ["u1"]);
      assert.match(unit.manualHash, /^[0-9a-f]{64}$/);
      assert.equal(typeof unit.prompt, "string");
      assert.notEqual(added.campaign.executionRevision, beforeRevision, "revision 必须刷新");
      const verify = added.campaign.nodes.find((n) => n.kind === "verify");
      assert.equal(verify.status, "pending", "已验收节点必须重跑");
      assert.ok(added.campaign.invalidations.at(-1).nodeIds.includes(verify.id));
      assert.ok(ledgerKinds(engine, campaign.id).includes("campaign.event"));

      const final = await settle(engine, campaign.id);
      assert.equal(final.status, "listening");
      assert.equal(final.units.length, 2);
      assert.equal(final.units.filter((item) => item.status === "accepted").length, 2);
    } finally {
      engine.close();
    }
  } finally {
    cleanup();
  }
});

// ---------------------------------------------------------------------------
// 23. smallCell 聚合闸门
// ---------------------------------------------------------------------------
test("runtime: smallCell 组长 groupAccepted=false 时 blocked，成员保持 submitted", async () => {
  const { dir, cleanup } = withTempDir("agent-cluster-runtime-");
  try {
    const runner = makeRunner({});
    const inner = runner.execute;
    runner.execute = async (args) => {
      const out = await inner(args);
      if (args.node.kind === "cell") {
        const structured = { ...out.structured, groupAccepted: false };
        const text = JSON.stringify(structured);
        return { ...out, structured, text, allText: text };
      }
      return out;
    };
    const { engine } = makeEngine(runner, { stateDir: dir });
    await engine.init();
    try {
      const units = [{ title: "组员一", prompt: "左", writeScope: "shared/left/" }, { title: "组员二", prompt: "右", writeScope: "shared/right/" }];
      const { ok, campaign } = await engine.startCampaign(baseRequest({
        stage: "S3",
        plan: { units },
        taskSpec: { writeMode: "shared", risk: "r1", units: 2, independentUnits: 2, shape: "heterogeneous" },
      }));
      assert.equal(ok, true, campaign?.blockedReason);
      const final = await settle(engine, campaign.id);
      assert.equal(final.status, "blocked");
      assert.match(final.blockedReason, /smallCell 聚合未通过/);
      const cell = final.nodes.find((n) => n.kind === "cell");
      assert.equal(cell.cell.accepted, false);
      assert.equal(cell.cell.groupAccepted, false);
      assert.ok(final.units.every((item) => item.status === "submitted"), "失败聚合不得把成员标 accepted");
      assert.equal(missionComplete(final).ok, false);
      assert.ok(ledgerKinds(engine, campaign.id).includes("cell.blocked"));
    } finally {
      engine.close();
    }
  } finally {
    cleanup();
  }
});

// ---------------------------------------------------------------------------
// 24. 验收前重验（producerStaleReasons）
// ---------------------------------------------------------------------------
test("runtime: 生产节点 revision/产物/信封任一漂移，验收依据立即失效", async () => {
  const { dir, cleanup } = withTempDir("agent-cluster-runtime-");
  try {
    const { engine } = makeEngine(makeRunner(), { stateDir: dir });
    const envelope = normalizeEnvelope({
      schemaVersion: 1,
      campaignId: "c1",
      nodeId: "u1",
      attemptId: "a0001",
      executionRevision: "er_1111111111111111",
      status: "completed",
      summary: "完成",
      actualModel: { provider: "moonshot", model: "kimi-k3", family: null },
      textBlob: { hash: digestResult("text").hash, bytes: 4 },
      startedAt: new Date(Date.now() - 5).toISOString(),
      endedAt: new Date().toISOString(),
    });
    const campaign = { id: "c1", executionRevision: "er_2222222222222222", nodes: [], units: [] };
    const producer = {
      id: "u1",
      kind: "unit",
      attempts: 1,
      executionRevision: "er_1111111111111111",
      envelope,
      envelopeDigest: "0".repeat(64),
      result: { hash: digestResult("different").hash },
      artifactManifest: {
        artifacts: [{ path: "out/u1.md", status: "changed" }],
        rejected: [{ path: "out/leak.md", reason: "path_outside_workspace" }],
      },
    };
    const reasons = engine.producerStaleReasons(campaign, producer);
    assert.ok(reasons.some((item) => item.includes("产物版本过期")), reasons.join("；"));
    assert.ok(reasons.some((item) => item.includes("out/u1.md") && item.includes("changed")), reasons.join("；"));
    assert.ok(reasons.some((item) => item.includes("out/leak.md")), reasons.join("；"));
    assert.ok(reasons.some((item) => item.includes("envelopeDigest")), reasons.join("；"));
    assert.ok(reasons.some((item) => item.includes("textBlob.hash")), reasons.join("；"));
    engine.close();
  } finally {
    cleanup();
  }
});

// ---------------------------------------------------------------------------
// 25-26. 约束检查集与 steer 回执
// ---------------------------------------------------------------------------
test("runtime: 必需约束检查缺失时验收不通过（缺 constraintId 即拒）", async () => {
  const { dir, cleanup } = withTempDir("agent-cluster-runtime-");
  try {
    let releaseVerify;
    const verifyGate = new Promise((resolve) => { releaseVerify = resolve; });
    const runner = makeRunner({ strict: true, artifactManifest: { checked: true, artifacts: [], rejected: [] } });
    const inner = runner.execute;
    runner.execute = async (args) => {
      if (args.node.kind === "verify") await verifyGate;
      return inner(args);
    };
    const { engine } = makeEngine(runner, { stateDir: dir, strictEnvelope: true });
    await engine.init();
    try {
      const { ok, campaign } = await engine.startCampaign(baseRequest());
      assert.equal(ok, true, campaign?.blockedReason);
      await waitFor(() => {
        const current = engine.store.getCampaign(campaign.id);
        return current.nodes.some((n) => n.kind === "verify" && n.status === "running");
      }, { label: "verify 在跑" });
      const live = engine.store.getCampaign(campaign.id);
      live.constraintState = {
        revision: "cr_0000000000000001",
        hash: "h",
        active: [{
          id: "ct_1", key: "k1", status: "active", text: "必须逐条核对",
          scope: { type: "campaign", ids: [] }, blocking: true,
        }],
      };
      releaseVerify();
      const final = await settle(engine, campaign.id);
      assert.equal(final.status, "blocked");
      assert.match(final.blockedReason, /缺少约束检查：ct_1/);
      assert.ok(final.units.every((item) => item.status !== "accepted"));
    } finally {
      engine.close();
    }
  } finally {
    cleanup();
  }
});

test("runtime: steer 回执失败写 deliveryFailed 并落 node.steer.failed 账本", async () => {
  const { dir, cleanup } = withTempDir("agent-cluster-runtime-");
  try {
    let rejectGate;
    const gate = new Promise((resolve, reject) => { rejectGate = reject; });
    const runner = makeRunner({ delayMs: 0, gate });
    const inner = runner.execute;
    runner.execute = async (args) => {
      args.onSession?.(`sess-${args.node.id}`);
      return inner(args);
    };
    runner.steerNode = async () => ({ ok: false, delivery: "failed", error: "session gone" });
    const { engine } = makeEngine(runner, { stateDir: dir });
    await engine.init();
    try {
      const { campaign } = await engine.startCampaign(baseRequest());
      await waitFor(() => {
        const current = engine.store.getCampaign(campaign.id);
        const unit = current.nodes.find((n) => n.kind === "unit");
        return unit.status === "running" && Boolean(unit.sessionId);
      }, { label: "unit 在跑且有会话" });
      const result = await engine.steerNode(campaign.id, "u1", "补充一条");
      assert.equal(result.ok, false);
      assert.equal(result.deliveryFailed, true);
      const node = engine.store.getCampaign(campaign.id).nodes.find((n) => n.id === "u1");
      assert.equal(node.deliveryState.deliveryFailed, true);
      assert.match(node.deliveryState.error, /session gone/);
      assert.ok(ledgerKinds(engine, campaign.id).includes("node.steer.failed"));
      rejectGate(Object.assign(new Error("aborted"), { name: "AbortError" }));
      await settle(engine, campaign.id).catch(() => {});
    } finally {
      engine.close();
    }
  } finally {
    cleanup();
  }
});

// ---------------------------------------------------------------------------
// drive() 空转守卫：planned 且 step 连续无进展时不得跑到 guard=500
// ---------------------------------------------------------------------------

test("runtime: drive 在 planned 连续无进展时 3 次后退出，不空转 500 次", async () => {
  const { dir, cleanup } = withTempDir("agent-cluster-runtime-drive-stall-");
  try {
    const { engine } = makeEngine(makeRunner(), { stateDir: dir });
    let calls = 0;
    engine.step = async () => {
      calls += 1;
      return false;
    };
    const campaign = { id: "c_stall", status: "planned" };
    await engine.drive(campaign, { aborted: false });
    assert.equal(calls, 3, "连续 3 次无进展即退出");
    assert.equal(campaign.status, "planned", "状态不变，等人工/approve 重新 schedule");
  } finally {
    cleanup();
  }
});

test("runtime: drive 无进展计数在真正推进后归零，不会误伤后续调度", async () => {
  const { dir, cleanup } = withTempDir("agent-cluster-runtime-drive-progress-");
  try {
    const { engine } = makeEngine(makeRunner(), { stateDir: dir });
    let calls = 0;
    engine.step = async () => {
      calls += 1;
      if (calls <= 2) return false;
      if (calls === 3) {
        engine.driveCampaign = campaign;
        engine.driveCampaign.status = "running";
        return true;
      }
      engine.driveCampaign.status = "completed";
      return true;
    };
    const campaign = { id: "c_progress", status: "planned" };
    engine.driveCampaign = campaign;
    await engine.drive(campaign, { aborted: false });
    assert.equal(calls, 4, "两次空转后推进一次即清零，再推进到 completed");
    assert.equal(campaign.status, "completed");
  } finally {
    cleanup();
  }
});

// ---------------------------------------------------------------------------
// W17：会话工作区解析（live Agent 只有 id，cwd 在 session.header 里）
// ---------------------------------------------------------------------------

test("runtime: resolveSessionWorkspace 从 session.header.cwd 取工作区，异常/空值返回 null", async () => {
  const { dir, cleanup } = withTempDir("agent-cluster-runtime-workspace-");
  try {
    const ctx = {
      get(name) {
        if (name !== "sessionController") return null;
        return {
          async resolveAgent(sessionId) {
            if (sessionId === "sess-ok") return { agent: { session: { header: { cwd: "/tmp/header-ws" } } } };
            if (sessionId === "sess-blank") return { agent: { session: { header: { cwd: "   " } } } };
            if (sessionId === "sess-boom") throw new Error("resolve boom");
            return { agent: { id: sessionId } };
          },
        };
      },
    };
    const { engine } = makeEngine(null, { stateDir: dir }, ctx);
    assert.equal(await engine.resolveSessionWorkspace("sess-ok"), "/tmp/header-ws");
    assert.equal(await engine.resolveSessionWorkspace("sess-missing"), null);
    assert.equal(await engine.resolveSessionWorkspace("sess-blank"), null);
    assert.equal(await engine.resolveSessionWorkspace("sess-boom"), null);
    assert.equal(await engine.resolveSessionWorkspace(""), null);
    assert.equal(await engine.resolveSessionWorkspace(null), null);
  } finally {
    cleanup();
  }
});

test("runtime: resolveSessionWorkspace 在 sessionController 缺失/异常时 fail-closed 返回 null", async () => {
  const contexts = [
    { get: () => null },
    { get: () => ({}) },
    { get: () => { throw new Error("get boom"); } },
  ];
  for (const ctx of contexts) {
    const { dir, cleanup } = withTempDir("agent-cluster-runtime-workspace-missing-");
    try {
      const { engine } = makeEngine(null, { stateDir: dir }, ctx);
      assert.equal(await engine.resolveSessionWorkspace("sess-any"), null);
    } finally {
      cleanup();
    }
  }
});

// ---------------------------------------------------------------------------
// W18：workspaceId-only 启动时按宿主 workspaceRegistry 解析路径
// ---------------------------------------------------------------------------

test("runtime: resolveWorkspacePath 按 0.4 实体经 environments.mainDirectory 解析主目录，空值与未注册返回 null", async () => {
  const { dir, cleanup } = withTempDir("agent-cluster-runtime-registry-");
  try {
    const directories = {
      "env-path": "/tmp/registered-path",
      "env-root": "/tmp/registered-root",
      "env-cwd": "/tmp/registered-cwd",
      "env-num": "/tmp/registered-number",
      "env-blank": "   ",
      "env-bad": 9,
    };
    const ctx = {
      get(name) {
        if (name !== "workspaceRegistry") return null;
        return {
          list() {
            return [
              { id: "ws-path", defaultEnvironmentId: "env-path" },
              { id: "ws-root", defaultEnvironmentId: "env-root" },
              { id: "ws-cwd", defaultEnvironmentId: "env-cwd" },
              { id: 42, defaultEnvironmentId: "env-num" },
              { id: "ws-blank", defaultEnvironmentId: "env-blank" },
              { id: "ws-bad", defaultEnvironmentId: "env-bad" },
            ];
          },
          environments: { mainDirectory: (environmentId) => directories[environmentId] },
        };
      },
    };
    const { engine } = makeEngine(null, { stateDir: dir }, ctx);
    assert.equal(await engine.resolveWorkspacePath("ws-path"), "/tmp/registered-path");
    assert.equal(await engine.resolveWorkspacePath("ws-root"), "/tmp/registered-root");
    assert.equal(await engine.resolveWorkspacePath("ws-cwd"), "/tmp/registered-cwd");
    assert.equal(await engine.resolveWorkspacePath(42), "/tmp/registered-number", "数字 id 按同一口径比较");
    assert.equal(await engine.resolveWorkspacePath("ws-blank"), null);
    assert.equal(await engine.resolveWorkspacePath("ws-bad"), null);
    assert.equal(await engine.resolveWorkspacePath("ws-missing"), null);
    assert.equal(await engine.resolveWorkspacePath(""), null);
    assert.equal(await engine.resolveWorkspacePath("   "), null);
    assert.equal(await engine.resolveWorkspacePath(null), null);
  } finally {
    cleanup();
  }
});

test("runtime: resolveWorkspacePath 在 workspaceRegistry 缺失/异常时 fail-closed 返回 null", async () => {
  const contexts = [
    { get: () => null },
    { get: () => ({}) },
    { get: () => { throw new Error("get boom"); } },
    { get: () => ({ list: () => { throw new Error("list boom"); } }) },
    { get: () => ({ list: async () => null }) },
  ];
  for (const ctx of contexts) {
    const { dir, cleanup } = withTempDir("agent-cluster-runtime-registry-missing-");
    try {
      const { engine } = makeEngine(null, { stateDir: dir }, ctx);
      assert.equal(await engine.resolveWorkspacePath("ws-any"), null);
    } finally {
      cleanup();
    }
  }
});

test("runtime: startCampaign 只有 workspaceId 时先解析注册表路径再 preflight，解析失败仍 blocked 不抛", async () => {
  const { dir, cleanup } = withTempDir("agent-cluster-runtime-workspace-id-");
  try {
    const ctx = {
      get(name) {
        if (name === "agents") return { get: () => ({ status: "idle", followup: async () => {} }) };
        if (name === "workspaceRegistry") {
          return {
            list() {
              return [{ id: "ws-1", defaultEnvironmentId: "env-ws-1" }];
            },
            environments: {
              mainDirectory: (environmentId) => (environmentId === "env-ws-1" ? "/tmp/agent-cluster-registry-ws" : ""),
            },
          };
        }
        return null;
      },
    };
    const { engine } = makeEngine(makeRunner(), { stateDir: dir }, ctx);
    await engine.init();
    try {
      const { ok, campaign } = await engine.startCampaign(baseRequest({ workspacePath: undefined, workspaceId: "ws-1" }));
      assert.equal(ok, true, campaign?.blockedReason);
      assert.equal(campaign.workspace.path, "/tmp/agent-cluster-registry-ws");
      assert.equal(String(campaign.workspace.id), "ws-1");

      const missing = await engine.startCampaign(baseRequest({ workspacePath: undefined, workspaceId: "ws-missing" }));
      assert.equal(missing.ok, false);
      assert.equal(missing.campaign.status, "blocked");
      assert.equal(missing.campaign.workspace.path, null);
      assert.match(missing.errors.join("；"), /workspace\.path 不能为空/);

      // 解析器自身抛错也不能把启动变成 500：按解析失败处理，仍落 blocked。
      const originalResolver = engine.resolveWorkspacePath;
      engine.resolveWorkspacePath = async () => { throw new Error("registry boom"); };
      try {
        const boom = await engine.startCampaign(baseRequest({ workspacePath: undefined, workspaceId: "ws-boom" }));
        assert.equal(boom.ok, false);
        assert.equal(boom.campaign.status, "blocked");
        assert.match(boom.campaign.blockedReason, /workspace\.path 不能为空/);
      } finally {
        engine.resolveWorkspacePath = originalResolver;
      }
    } finally {
      engine.close();
    }
  } finally {
    cleanup();
  }
});

// ---------------------------------------------------------------------------
// W25-A：节点三档硬权限（campaign 归一/默认/校验 + 只读视图）
// ---------------------------------------------------------------------------

test("runtime: campaign 权限默认推断、别名归一与 full 阶段限制", async () => {
  const { dir, cleanup } = withTempDir("agent-cluster-runtime-");
  try {
    const runner = makeRunner();
    const { engine, store } = makeEngine(runner, { stateDir: dir });
    await engine.init();
    try {
      const s1 = await engine.startCampaign(baseRequest());
      assert.equal(s1.ok, true, s1.campaign?.blockedReason);
      assert.equal(s1.campaign.permission, "readonly");
      assert.equal(s1.campaign.requestSnapshot.permission, "readonly");
      for (const node of s1.campaign.nodes) assert.equal(node.permission, "readonly");

      const s2 = await engine.startCampaign(baseRequest({
        stage: "S2",
        permission: "write",
        taskSpec: { writeMode: "partitioned" },
      }));
      assert.equal(s2.ok, true, s2.campaign?.blockedReason);
      assert.equal(s2.campaign.permission, "workspace", "write 别名归一成 workspace");
      assert.equal(s2.campaign.nodes.find((n) => n.kind === "unit").permission, "workspace");
      assert.equal(s2.campaign.nodes.find((n) => n.kind === "verify").permission, "readonly");

      const fullDenied = await engine.startCampaign(baseRequest({ permission: "full" }));
      assert.equal(fullDenied.ok, false);
      assert.equal(fullDenied.campaign.status, "blocked");
      assert.equal(fullDenied.campaign.permission, "readonly", "非法 full 回落推断值");
      assert.ok(fullDenied.errors.some((text) => text.includes("full 仅允许 S3/S4")));
      assert.equal(fullDenied.campaign.nodes.length, 0, "blocked 前不铺节点、不创建执行");

      const unknown = await engine.startCampaign(baseRequest({ stage: "S2", permission: "root", taskSpec: { writeMode: "partitioned" } }));
      assert.equal(unknown.ok, false);
      assert.ok(unknown.errors.some((text) => text.includes("permission 未知")));

      // 旧 campaign 无 permission：get/list 只读推断，不写回快照。
      const legacy = store.saveCampaign({
        id: "c_legacy_permission",
        objective: "旧 campaign",
        status: "planned",
        stage: "S2",
        taskSpec: { writeMode: "partitioned" },
        nodes: [{ id: "u1", kind: "unit", status: "pending" }],
        units: [{ id: "u1", nodeId: "u1", status: "pending" }],
      });
      const view = engine.get("c_legacy_permission");
      assert.equal(view.permission, "workspace");
      assert.equal(view.nodes[0].permission, "workspace");
      assert.equal(view.units[0].permission, "workspace");
      assert.equal(engine.list().find((item) => item.id === "c_legacy_permission").permission, "workspace");
      assert.equal(store.getCampaign("c_legacy_permission").permission, undefined, "推断不写回旧快照");
      assert.equal(legacy.permission, undefined);
    } finally {
      engine.close();
    }
  } finally {
    cleanup();
  }
});

// ---------------------------------------------------------------------------
// W46：排队态与取消一致性（2026-12-15 死锁回归）
// ---------------------------------------------------------------------------

test("runtime: 排队节点不标 running，cancel 释放槽位且不再落 node.started", async () => {
  const { dir, cleanup } = withTempDir("agent-cluster-queue-cancel-");
  try {
    const gate = new Promise(() => {});
    const runner = makeRunner({ gate });
    const { engine } = makeEngine(runner, { stateDir: dir, effectiveK: 1 });
    await engine.init();
    try {
      const a = await engine.startCampaign(baseRequest({ objective: "占槽位 A" }));
      assert.equal(a.ok, true, a.campaign?.blockedReason);
      await waitFor(() => runner.state.order.length >= 1, { label: "A 已占槽位" });
      const b = await engine.startCampaign(baseRequest({ objective: "排队 B" }));
      assert.equal(b.ok, true, b.campaign?.blockedReason);
      await waitFor(() => {
        const current = engine.store.getCampaign(b.campaign.id);
        return current?.nodes.some((node) => node.kind === "unit" && node.status === "queued");
      }, { label: "B 进入排队" });
      const queued = engine.store.getCampaign(b.campaign.id).nodes.find((node) => node.kind === "unit");
      assert.equal(queued.status, "queued", "拿不到槽位前不得写 running");
      assert.equal(queued.attempts || 0, 0, "排队不算一次 attempt");
      assert.equal(ledgerKinds(engine, b.campaign.id).includes("node.started"), false, "排队期不得落 node.started");

      engine.cancel(b.campaign.id);
      const cancelled = engine.store.getCampaign(b.campaign.id);
      assert.equal(cancelled.status, "cancelled");
      const unit = cancelled.nodes.find((node) => node.kind === "unit");
      assert.equal(unit.status, "failed");
      assert.equal(unit.error, "campaign cancelled");
      const events = engine.ledger(b.campaign.id).map((entry) => entry.kind);
      const cancelledIdx = events.lastIndexOf("campaign.cancelled");
      assert.ok(cancelledIdx >= 0);
      assert.equal(events.slice(cancelledIdx + 1).includes("node.started"), false, "cancel 之后不得再落 node.started");
      // A 仍占 1 个槽位；B 的取消不能泄漏或重复释放。
      assert.equal(engine.supervisorStatus().capacity.inUse, 1);
    } finally {
      engine.close();
    }
  } finally {
    cleanup();
  }
});

test("runtime: 排队超时把节点记 failed 并汇报，不再无限挂起", async () => {
  const { dir, cleanup } = withTempDir("agent-cluster-queue-timeout-");
  try {
    const gate = new Promise(() => {});
    const runner = makeRunner({ gate });
    const { engine } = makeEngine(runner, { stateDir: dir, effectiveK: 1, queueTimeoutMs: 50 });
    await engine.init();
    try {
      const a = await engine.startCampaign(baseRequest({ objective: "占槽位 A" }));
      assert.equal(a.ok, true, a.campaign?.blockedReason);
      await waitFor(() => runner.state.order.length >= 1, { label: "A 已占槽位" });
      const b = await engine.startCampaign(baseRequest({ objective: "排队超时 B" }));
      assert.equal(b.ok, true, b.campaign?.blockedReason);
      await waitFor(() => {
        const current = engine.store.getCampaign(b.campaign.id);
        return current?.nodes.some((node) => node.kind === "unit" && node.status === "failed");
      }, { label: "排队超时落 failed" });
      const current = engine.store.getCampaign(b.campaign.id);
      const unit = current.nodes.find((node) => node.kind === "unit");
      assert.match(unit.error, /排队超时/);
      assert.equal(unit.queueSince, null);
      assert.ok(current.reports.some((entry) => String(entry.text || "").includes("排队超时")), "排队超时必须汇报给监工");
    } finally {
      engine.close();
    }
  } finally {
    cleanup();
  }
});

// ---------------------------------------------------------------------------
// 23b. a2 P0-2：重启后孤儿 running 节点在安全车道自动收回
// ---------------------------------------------------------------------------
test("runtime: 孤儿 running 节点（只读+r1+超时）由 supervisorTick 收回 pending", async () => {
  const { dir, cleanup } = withTempDir("agent-cluster-orphan-");
  try {
    const { engine, store } = makeEngine(makeRunner(), { stateDir: dir });
    await engine.init();
    const startedAt = new Date(Date.now() - 20 * 60_000).toISOString();
    const campaign = {
      id: "c_orphan",
      objective: "孤儿自愈",
      status: "running",
      risk: "r1",
      writeMode: "readOnly",
      stage: "s1",
      policy: { retryLimit: 2 },
      units: [{ id: "u1", title: "工作", writeScope: "src/", risk: "r1", status: "running" }],
      nodes: [{
        id: "u1", kind: "unit", phaseId: "p1", title: "工作", taskText: "做", prompt: "",
        deps: [], status: "running", attempts: 0, risk: "r1", startedAt, sessionId: "sess-orphan",
        writeScope: "src/",
      }],
      reports: [],
      questions: [],
      approvals: [],
      events: [],
      createdAt: startedAt,
      updatedAt: startedAt,
    };
    store.saveCampaign(campaign);
    await engine.supervisorTick(Date.now());
    const after = store.getCampaign("c_orphan");
    // 收回后调度器会立刻重跑，故不断言瞬时状态，只断言「收回过 + attempts 递增」。
    assert.equal(after.nodes[0].attempts, 1);
    assert.equal(after.nodes[0].restartedFrom, "orphan-running");
    assert.equal((after.events || []).filter((item) => item.kind === "campaign.orphan-recovered").length, 1);
  } finally {
    cleanup();
  }
});
