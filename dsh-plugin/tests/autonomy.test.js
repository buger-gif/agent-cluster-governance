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
    summary: "单元通过验收",
    evidence: [{ type: "file", ref: "verify.md", note: "逐条核对" }],
    acceptedUnitIds: unitIds,
    checks: [{ name: "证据齐全", ok: true, detail: "1 份" }],
    pass: true,
  }), "```"].join("\n");
}

function makeRunner() {
  return {
    async execute({ campaign, node }) {
      await new Promise((r) => setTimeout(r, 0));
      if (node.kind === "verify") {
        const unitIds = campaign.nodes.filter((n) => n.kind === "unit").map((n) => n.id);
        const text = verifyText(unitIds);
        return {
          status: "completed",
          sessionId: `sess-verify-${campaign.id}`,
          modeUsed: "session",
          text,
          structured: JSON.parse(text.split("```json")[1].split("```")[0]),
          tokens: { input: 10, output: 5 },
        };
      }
      const text = unitText(node.id, `${node.id} 完成`);
      return {
        status: "completed",
        sessionId: `sess-${node.id}-${campaign.id}`,
        modeUsed: "session",
        text,
        structured: JSON.parse(text.split("```json")[1].split("```")[0]),
        tokens: { input: 10, output: 5 },
      };
    },
  };
}

function fakeCtx(sink = []) {
  return {
    get: (name) => (name === "agents"
      ? {
          get: (id) => (id === "sess-root"
            ? { status: "idle", followup: async (input) => { sink.push(input); }, steer: async (input) => { sink.push(input); } }
            : undefined),
        }
      : null),
  };
}

const TERMINAL = ["completed", "blocked", "cancelled", "awaiting-human", "deferred", "paused", "listening"];

async function settle(engine, campaignId, { timeoutMs = 4000 } = {}) {
  const started = Date.now();
  for (;;) {
    const campaign = engine.store.getCampaign(campaignId);
    if (campaign && TERMINAL.includes(campaign.status)) return campaign;
    if (Date.now() - started > timeoutMs) throw new Error(`campaign ${campaignId} did not settle: ${campaign?.status}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

async function waitFor(fn, { timeoutMs = 2000, label = "condition" } = {}) {
  const started = Date.now();
  for (;;) {
    if (await fn()) return;
    if (Date.now() - started > timeoutMs) throw new Error(`timeout waiting for ${label}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

function baseRequest(over = {}) {
  return {
    objective: "整合结论",
    workspacePath: "/tmp/agent-cluster-autonomy",
    owner: { sessionId: "sess-root", name: "lead" },
    singleInterface: { sessionId: "sess-root" },
    supervisor: { sessionId: "sess-root", name: "lead" },
    stage: "S1",
    plan: { units: [{ title: "结论一", prompt: "读 a 给结论" }], verify: true },
    taskSpec: {
      uncertainty: "low", coupling: "independent", writeMode: "readOnly", risk: "r1",
      oracle: "machine", duration: "oneShot", shape: "homogeneous",
    },
    ...over,
  };
}

function withTempDir(prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

test("autonomy: auto 模式下 r2 也不放行自决，延后等人类批准后才完成", async () => {
  const { dir, cleanup } = withTempDir("agent-cluster-autonomy-r2-");
  try {
    const sink = [];
    const store = new LedgerStore(dir);
    const engine = new ClusterEngine(fakeCtx(sink), { store, runner: makeRunner(), config: { modelCatalog: MODEL_CATALOG }, logger: () => {} });
    await engine.init();
    const { ok, campaign } = await engine.startCampaign(baseRequest({ taskSpec: { ...baseRequest().taskSpec, risk: "r2" } }));
    assert.equal(ok, true);
    const waiting = await settle(engine, campaign.id);
    assert.equal(waiting.status, "awaiting-human");
    assert.equal(waiting.humanApproved, false);
    assert.equal(waiting.selfDecided || 0, 0);
    assert.equal(waiting.approvals.some((a) => a.state === "grant" && a.selfDecided === true), false);
    assert.equal(engine.ledger(campaign.id).some((e) => e.kind === "approval.self-decided"), false);
    assert.equal(waiting.approvals.filter((a) => a.state === "pending").length, 1);
    assert.deepEqual(waiting.deferredUnits, ["u1"]);
    assert.equal(waiting.nodes.find((n) => n.kind === "unit").status, "deferred");
    assert.equal(engine.selfDecideAllowed(waiting, "r2"), false);
    assert.equal(waiting.approvalPlan?.r2, "defer");
    // 报告投递到监工会话
    await waitFor(() => sink.length > 0, { label: "supervisor report" });
    assert.match(sink[0].content[0].text, new RegExp(campaign.id));
    assert.equal(sink[0].source.kind, "plugin-report");
    // DSH 会话投影要求 UserMessage 带稳定 id；缺 id 会让监工会话历史整段不可读。
    assert.equal(typeof sink[0].id, "string");
    assert.match(sink[0].id, /^plugin-report:/);
    assert.equal(sink[0].role, "user");
    // 仅人类回答批准后可继续；这不是 agent 自决 grant。
    const open = waiting.questions.filter((q) => q.state === "open");
    assert.equal(open.length, 1);
    const answered = engine.answerQuestion(campaign.id, open[0].id, { answer: "批准" });
    assert.equal(answered.ok, true, answered.error || "");
    const final = await settle(engine, campaign.id);
    assert.equal(final.status, "completed");
    assert.equal(final.units[0].status, "accepted");
  } finally {
    cleanup();
  }
});

test("autonomy: auto 模式下 r3 不可逆动作延后等人类，回答后恢复并完成", async () => {
  const { dir, cleanup } = withTempDir("agent-cluster-autonomy-r3-");
  try {
    const sink = [];
    const store = new LedgerStore(dir);
    const engine = new ClusterEngine(fakeCtx(sink), { store, runner: makeRunner(), config: { modelCatalog: MODEL_CATALOG }, logger: () => {} });
    await engine.init();
    const { ok, campaign } = await engine.startCampaign(baseRequest({ stage: "S4", taskSpec: { ...baseRequest().taskSpec, risk: "r3" } }));
    assert.equal(ok, true);
    const waiting = await settle(engine, campaign.id);
    assert.equal(waiting.status, "awaiting-human");
    assert.deepEqual(waiting.deferredUnits, ["u1"]);
    const open = waiting.questions.filter((q) => q.state === "open");
    assert.equal(open.length, 1);
    assert.equal(open[0].reversible, false);
    assert.equal(waiting.approvals.filter((item) => item.state === "pending").length, 1, "r3 延后时挂一张人类审批卡");
    assert.equal(waiting.approvals.filter((item) => item.state === "grant").length, 0, "r3 auto 不自动发放 grant");

    const answered = engine.answerQuestion(campaign.id, open[0].id, { answer: "批准" });
    assert.equal(answered.ok, true);
    assert.equal(answered.resumed, 1);
    const final = await settle(engine, campaign.id);
    assert.equal(final.status, "completed");
    assert.equal(final.units[0].status, "accepted");
    assert.equal(engine.ledger(campaign.id).some((e) => e.kind === "question.answered"), true);
  } finally {
    cleanup();
  }
});

test("autonomy: 可逆问题按默认答案自动推进（defaulted），不阻塞流程", async () => {
  const { dir, cleanup } = withTempDir("agent-cluster-autonomy-ask-");
  try {
    const store = new LedgerStore(dir);
    const engine = new ClusterEngine(fakeCtx(), { store, runner: makeRunner(), config: { modelCatalog: MODEL_CATALOG }, logger: () => {} });
    await engine.init();
    const { campaign } = await engine.startCampaign(baseRequest());
    await settle(engine, campaign.id);
    const result = engine.ask(campaign.id, {
      text: "用 A 还是 B？",
      options: [
        { id: "a", label: "A", effect: "revise" },
        { id: "b", label: "B", effect: "revise" },
      ],
      defaultAnswer: "A",
      reversible: true,
    });
    assert.equal(result.ok, true);
    assert.equal(result.question.state, "defaulted");
    assert.equal(result.question.answer, "A");
    assert.equal(engine.get(campaign.id).questions.filter((q) => q.state === "open").length, 0);
  } finally {
    cleanup();
  }
});

test("autonomy: 汇报节奏默认 10 分钟，可用 pace 动态调整并记账本", async () => {
  const { dir, cleanup } = withTempDir("agent-cluster-autonomy-pace-");
  try {
    const store = new LedgerStore(dir);
    const engine = new ClusterEngine(fakeCtx(), { store, runner: makeRunner(), config: { modelCatalog: MODEL_CATALOG }, logger: () => {} });
    await engine.init();
    const { campaign } = await engine.startCampaign(baseRequest());
    assert.equal(campaign.policy.reportIntervalMs, 10 * 60 * 1000);
    const result = engine.applyPace(campaign.id, { reportIntervalMs: 45 * 60 * 1000, stallLimit: 3 });
    assert.equal(result.ok, true);
    assert.equal(result.policy.reportIntervalMs, 45 * 60 * 1000);
    assert.equal(result.policy.stallLimit, 3);
    const kinds = store.listEntries(campaign.id).map((entry) => entry.kind);
    assert.ok(kinds.includes("campaign.pace"));
    engine.cancel(campaign.id);
    assert.equal(engine.applyPace(campaign.id, { reportIntervalMs: 60_000 }).ok, false);
  } finally {
    cleanup();
  }
});

test("autonomy: 活跃叶/lead 跨无进度观察窗不判停、不报无进度 P0（D6 阈值只催办）", async () => {
  const { dir, cleanup } = withTempDir("agent-cluster-autonomy-stall-");
  try {
    const sink = [];
    const store = new LedgerStore(dir);
    const engine = new ClusterEngine(fakeCtx(sink), { store, runner: makeRunner(), config: { modelCatalog: MODEL_CATALOG }, logger: () => {} });
    await engine.init();
    const { campaign } = await engine.startCampaign(baseRequest());
    const live = engine.get(campaign.id);
    live.nodes = [
      { id: "leaf-running", status: "running", heartbeatAt: null },
      { id: "lead-running", status: "running", teamRole: "lead", teamSize: 1, heartbeatAt: null },
    ];
    live.policy.noProgressMs = 1;
    live.policy.reportIntervalMs = 1;
    live.stallReports = 0;
    live.lastProgressAt = Date.now() - 10_000;
    engine.guardProgress(live);
    assert.equal(live.status !== "blocked", true);
    assert.equal(live.stallReports || 0, 0);
    live.lastProgressAt = Date.now() - 10_000;
    engine.guardProgress(live);
    engine.guardProgress(live);
    assert.notEqual(live.status, "blocked");
    assert.equal(live.stallReports || 0, 0, "叶/lead 闲时不得累计无进度停批次数");
    assert.equal(store.getCampaign(campaign.id).blocked?.code, undefined);
    engine.cancel(campaign.id);
    await settle(engine, campaign.id);
    assert.equal(sink.some((m) => m.source.form === "p0"), false, "不得发无进度 P0");
  } finally {
    cleanup();
  }
});

test("autonomy: 开工即报构型判据、派活清单与选型模型", async () => {
  const { dir, cleanup } = withTempDir("agent-cluster-autonomy-start-");
  try {
    const sink = [];
    const store = new LedgerStore(dir);
    const engine = new ClusterEngine(fakeCtx(sink), { store, runner: makeRunner(), config: { modelCatalog: MODEL_CATALOG }, logger: () => {} });
    await engine.init();
    const plan = {
      units: [{ title: "结论一", prompt: "读 a 给结论" }],
      verify: true,
      topology: "mapReduce",
      model: { provider: "deepseek-official", model: "deepseek-v4.1-flash" },
    };
    const { campaign } = await engine.startCampaign(baseRequest({ plan }));
    const started = campaign.reports.find((item) => item.text.startsWith("【开工】"));
    assert.ok(started, "开工汇报必须落 campaign.reports");
    assert.match(started.text, new RegExp(campaign.id));
    assert.match(started.text, /构型：mapReduce（监工指定）/);
    assert.match(started.text, /risk r1/);
    assert.match(started.text, /writeMode readOnly/);
    assert.match(started.text, /deepseek-official\/deepseek-v4\.1-flash/);
    assert.match(started.text, /结论一/);
    // 引擎直接调度的开工汇报不走节流：即使 10 分钟窗口内也要投递到监工会话。
    await waitFor(() => sink.length > 0, { label: "start report delivery" });
    assert.match(sink[0].content[0].text, /【开工】/);
    await settle(engine, campaign.id);
  } finally {
    cleanup();
  }
});

test("autonomy: 规则兜底构型也标明归属，派活与收口各报一条", async () => {
  const { dir, cleanup } = withTempDir("agent-cluster-autonomy-reports-");
  try {
    const sink = [];
    const store = new LedgerStore(dir);
    const engine = new ClusterEngine(fakeCtx(sink), { store, runner: makeRunner(), config: { modelCatalog: MODEL_CATALOG }, logger: () => {} });
    await engine.init();
    const { campaign } = await engine.startCampaign(baseRequest());
    const started = campaign.reports.find((item) => item.text.startsWith("【开工】"));
    assert.match(started.text, /（规则兜底）/);
    const final = await settle(engine, campaign.id);
    assert.equal(final.status, "completed");
    const text = final.reports.map((item) => item.text).join("\n");
    assert.match(text, /【派活】/);
    assert.match(text, /【完成】/);
    // 开工、派活、收口同时落在同一个节流窗口内：事件型强报一条都不能少。
    await waitFor(() => final.reports.filter((item) => item.deliveryState === "delivered").length >= 3, { label: "event reports delivered" });
  } finally {
    cleanup();
  }
});

test("autonomy: 周期进度只报 delta，无变化时说在等谁", async () => {
  const { dir, cleanup } = withTempDir("agent-cluster-autonomy-progress-");
  try {
    const store = new LedgerStore(dir);
    const engine = new ClusterEngine(fakeCtx([]), { store, runner: makeRunner(), config: { modelCatalog: MODEL_CATALOG }, logger: () => {} });
    await engine.init();
    const { campaign } = await engine.startCampaign(baseRequest());
    const live = engine.get(campaign.id);
    // 直接压小间隔，验证 reportProgress 的 delta 语义（真实节奏仍受 POLICY_LIMITS 约束）。
    live.policy.reportIntervalMs = 1;
    for (const node of live.nodes) if (node.kind !== "unit") node.status = "completed";
    const unit = live.nodes.find((node) => node.kind === "unit");
    await new Promise((r) => setTimeout(r, 5));
    // 第一轮把 verify/integrate 的完成计入快照，后续只看单元自身的 delta。
    engine.reportProgress(live);
    await new Promise((r) => setTimeout(r, 5));
    unit.status = "running";
    engine.reportProgress(live);
    await new Promise((r) => setTimeout(r, 5));
    unit.status = "completed";
    engine.reportProgress(live);
    await new Promise((r) => setTimeout(r, 5));
    engine.reportProgress(live);
    const progress = live.reports.filter((item) => item.text.startsWith("【进度】")).map((item) => item.text);
    assert.equal(progress.length, 4);
    assert.match(progress[1], /无新完成；在跑 u1/);
    assert.match(progress[2], /新增完成：u1/);
    assert.match(progress[3], /无新完成/);
    assert.match(progress[1], /单元 0\/1 accepted/);
  } finally {
    cleanup();
  }
});

test("autonomy: 收口汇报带节点级失败原因（不再只报数量）", async () => {
  const { dir, cleanup } = withTempDir("agent-cluster-failure-brief-");
  try {
    const store = new LedgerStore(dir);
    const engine = new ClusterEngine(fakeCtx([]), { store, runner: makeRunner(), config: { modelCatalog: MODEL_CATALOG }, logger: () => {} });
    await engine.init();
    const { campaign } = await engine.startCampaign(baseRequest());
    const live = engine.get(campaign.id);
    live.completedAt = engine.isoNow();
    live.startedAt = live.startedAt || engine.isoNow();
    live.units[0].status = "failed";
    live.nodes.push({
      id: "u9", kind: "unit", status: "failed",
      outcome: { code: "envelope_gate", reason: "缺 envelope 或 notes 非对象" },
    });
    const brief = engine.failureBrief(live, 4);
    assert.match(brief, /u9 envelope_gate: 缺 envelope/);
    engine.reportCompleted(live);
    const text = live.reports.filter((r) => r.text.startsWith("【完成】")).slice(-1)[0]?.text || "";
    assert.match(text, /失败：/);
    assert.match(text, /envelope_gate/);
  } finally {
    cleanup();
  }
});
