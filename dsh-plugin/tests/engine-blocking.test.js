/**
 * engine-blocking.test.js — P0-A/B/L：停批统一出口、依赖不可满足、汇报投递真相。
 *
 * 覆盖 0007 §2 的可观测性要求：
 * 1. 任何 `status="blocked"` 都必须写 `campaign.blocked={code,reason,nodeId,evidence}`，
 *    并真正投递一条 p0 汇报（不能只 persist 不推送）；
 * 2. deadlock 不再只认 failed 依赖：deferred/awaiting-human/cancelled/缺失依赖一律
 *    blocked(`dependency_unsatisfiable`) 且 evidence 带依赖链状态；
 * 3. report() 返回真实投递结果（ok/delivered/deliveryState/deliveryError），
 *    readOnly/quarantine 明确降级为 failed(`instance_read_only`)；
 * 4. blockForReportGate 二次失败不再入队第二条 p0（通道已坏，重复入队只会反复重试）；
 *    停批原因落在 blocked.code=report_gate 与账本事件里，由工具/面板按 code 展示。
 */
import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  baseRequest, makeEngine, makeRunner, settle, waitFor, withTempDir,
} from "./fake-runner.mjs";

const AT = "2026-12-14T00:00:00.000Z";

function unitNode(over = {}) {
  return {
    id: over.id || "u1",
    kind: over.kind || "unit",
    title: over.title || over.id || "u1",
    status: "pending",
    deps: [],
    attempts: 0,
    ...over,
  };
}

function craftedCampaign(over = {}) {
  return {
    id: over.id || "c_blocking",
    version: 1,
    objective: "停批可观测性",
    status: over.status || "running",
    stage: "S1",
    topology: "single",
    createdAt: AT,
    updatedAt: AT,
    policy: { retryLimit: 0, ...(over.policy || {}) },
    taskSpec: { risk: "r1" },
    workspace: { path: "/tmp" },
    nodes: over.nodes || [unitNode()],
    units: over.units || [{ id: "u1", nodeId: "u1", status: "pending" }],
    questions: over.questions || [],
    reports: over.reports || [],
    approvals: over.approvals || [],
    ...over,
  };
}

/** 让指定节点固定失败一次的 runner 包装器。 */
function failingRunner(nodeId, error = "模拟失败") {
  const base = makeRunner();
  return {
    calls: base.calls,
    steerCalls: base.steerCalls,
    release: () => base.release(),
    steerNode: (...args) => base.steerNode(...args),
    async execute(args) {
      if (args.node.id === nodeId) {
        return {
          status: "failed",
          error,
          text: "失败",
          sessionId: `sess-${args.node.id}`,
          tokens: { input: 1, output: 1 },
        };
      }
      return base.execute(args);
    },
  };
}

test("blocking: 节点失败停批 → blocked{code,nodeId,reason} + p0 report，不再是裸 blockedReason", async () => {
  const { dir, cleanup } = withTempDir("ac-blocking-node-failed-");
  const { engine } = makeEngine(dir, failingRunner("u1"));
  try {
    await engine.init();
    const started = await engine.startCampaign(baseRequest({
      plan: { units: [{ title: "结论一", prompt: "a" }, { title: "结论二", prompt: "b" }] },
      policy: { retryLimit: 0 },
    }));
    assert.equal(started.ok, true, JSON.stringify(started.errors));
    const campaign = await settle(engine, started.campaign.id);
    assert.equal(campaign.status, "blocked");
    assert.ok(campaign.blocked, "必须写结构化 campaign.blocked");
    assert.equal(campaign.blocked.code, "node_failed");
    assert.equal(campaign.blocked.nodeId, "u1");
    assert.match(campaign.blocked.reason, /节点 u1 失败/);
    assert.equal(campaign.blockedReason, campaign.blocked.reason);
    const entry = engine.ledger(campaign.id).filter((item) => item.kind === "campaign.blocked").pop();
    assert.equal(entry.payload.code, "node_failed");
    assert.equal(entry.payload.nodeId, "u1");
    const p0 = campaign.reports.filter((item) => item.kind === "p0");
    assert.equal(p0.length >= 1, true, "停批必须投递 p0 汇报");
    assert.match(p0.at(-1).text, /节点 u1 失败/);
  } finally {
    cleanup();
  }
});

test("blocking: 驱动异常（schedule catch）→ blocked.code=drive_error + p0 report", async () => {
  const { dir, cleanup } = withTempDir("ac-blocking-drive-error-");
  const { engine } = makeEngine(dir, makeRunner());
  try {
    await engine.init();
    engine.drive = async () => { throw new Error("drive boom"); };
    const campaign = craftedCampaign({ id: "c_drive_error", status: "planned" });
    engine.store.saveCampaign(campaign);
    engine.schedule(engine.get(campaign.id));
    await waitFor(() => engine.get(campaign.id)?.status === "blocked", { label: "drive error blocked" });
    const after = engine.get(campaign.id);
    assert.equal(after.blocked.code, "drive_error");
    assert.match(after.blocked.reason, /drive boom/);
    assert.equal(after.reports.filter((item) => item.kind === "p0").length >= 1, true);
    const entry = engine.ledger(campaign.id).filter((item) => item.kind === "campaign.blocked").pop();
    assert.equal(entry.payload.code, "drive_error");
  } finally {
    cleanup();
  }
});

test("blocking: 投影（get/list/summary）带 blocked.code", async () => {
  const { dir, cleanup } = withTempDir("ac-blocking-projection-");
  const { engine } = makeEngine(dir, makeRunner());
  try {
    await engine.init();
    const campaign = craftedCampaign({
      id: "c_projection",
      status: "blocked",
      blocked: { code: "node_failed", reason: "节点 u1 失败：x", nodeId: "u1", evidence: null },
      blockedReason: "节点 u1 失败：x",
    });
    engine.store.saveCampaign(campaign);
    assert.equal(engine.get(campaign.id).blocked.code, "node_failed");
    const listed = engine.list().find((item) => item.id === campaign.id);
    assert.equal(listed.blocked?.code, "node_failed");
    const summary = engine.summary(campaign.id);
    assert.equal(summary.blocked?.code, "node_failed");
    const exported = await engine.exportCampaign(campaign.id, { targetDir: `${dir}/export` });
    assert.equal(exported.ok, true, exported.error);
    const manifest = JSON.parse(readFileSync(join(exported.dir, "manifest.json"), "utf8"));
    assert.equal(manifest?.campaign?.blocked?.code, "node_failed");
  } finally {
    cleanup();
  }
});

test("blocking: dep=deferred 时 deadlock 判定为 dependency_unsatisfiable（不再静默停）", async () => {
  const { dir, cleanup } = withTempDir("ac-blocking-deadlock-deferred-");
  const { engine } = makeEngine(dir, makeRunner());
  try {
    await engine.init();
    const campaign = craftedCampaign({
      id: "c_deadlock_deferred",
      status: "running",
      nodes: [
        unitNode({ id: "u1", status: "deferred" }),
        unitNode({ id: "u2", status: "pending", deps: ["u1"] }),
      ],
      units: [{ id: "u1", nodeId: "u1", status: "deferred" }, { id: "u2", nodeId: "u2", status: "pending" }],
    });
    engine.store.saveCampaign(campaign);
    await engine.step(engine.get(campaign.id), new AbortController().signal);
    const after = engine.get(campaign.id);
    assert.equal(after.status, "blocked");
    assert.equal(after.blocked.code, "dependency_unsatisfiable");
    assert.equal(after.blocked.nodeId, "u2");
    assert.deepEqual(after.blocked.evidence.dependencies, [{ id: "u1", status: "deferred" }]);
    assert.match(after.blockedReason, /依赖不可满足/);
    assert.equal(after.reports.filter((item) => item.kind === "p0").length >= 1, true);
  } finally {
    cleanup();
  }
});

test("blocking: dep=awaiting-human / cancelled / missing 同样 blocked 且 evidence 带状态", async () => {
  for (const [depStatus, expected] of [["awaiting-human", "awaiting-human"], ["cancelled", "cancelled"], [null, "missing"]]) {
    const { dir, cleanup } = withTempDir(`ac-blocking-deadlock-${expected}-`);
    const { engine } = makeEngine(dir, makeRunner());
    try {
      await engine.init();
      const dep = depStatus ? unitNode({ id: "u1", status: depStatus }) : null;
      const campaign = craftedCampaign({
        id: `c_deadlock_${expected}`,
        status: "running",
        nodes: [
          ...(dep ? [dep] : []),
          unitNode({ id: "u2", status: "pending", deps: ["u1"] }),
        ],
        units: [{ id: "u2", nodeId: "u2", status: "pending" }],
      });
      engine.store.saveCampaign(campaign);
      await engine.step(engine.get(campaign.id), new AbortController().signal);
      const after = engine.get(campaign.id);
      assert.equal(after.status, "blocked", expected);
      assert.equal(after.blocked.code, "dependency_unsatisfiable", expected);
      assert.deepEqual(after.blocked.evidence.dependencies, [{ id: "u1", status: expected }]);
    } finally {
      cleanup();
    }
  }
});

test("report: decision 返回 {ok,delivered,deliveryState,deliveryError}；无监工 → failed/no_supervisor", async () => {
  const { dir, cleanup } = withTempDir("ac-blocking-report-shape-");
  const { engine } = makeEngine(dir, makeRunner());
  try {
    await engine.init();
    const campaign = craftedCampaign({ id: "c_report_shape", status: "paused" });
    engine.store.saveCampaign(campaign);
    const current = engine.get(campaign.id);
    const result = engine.report(current, "decision", "请确认");
    assert.equal(result.ok, true);
    assert.equal(result.delivered, false);
    assert.equal(result.deliveryState, "failed");
    assert.equal(result.deliveryError, "no_supervisor");
    assert.ok(result.reportId);
    await waitFor(() => engine.get(campaign.id).reports.at(-1).deliveryState === "failed", { label: "report failed" });
    const entry = engine.get(campaign.id).reports.at(-1);
    assert.equal(entry.deliveryError, "no_supervisor");
    assert.equal(entry.hostNotified, false);
  } finally {
    cleanup();
  }
});

test("report: readOnly/quarantine → deliveryState=failed + deliveryError=instance_read_only 且不入队", async () => {
  const { dir, cleanup } = withTempDir("ac-blocking-report-readonly-");
  const { engine } = makeEngine(dir, makeRunner());
  try {
    await engine.init();
    const campaign = craftedCampaign({ id: "c_report_readonly", status: "paused" });
    engine.store.saveCampaign(campaign);
    engine.readOnly = true;
    engine.quarantined = true;
    const before = engine.reportDelivery.pending().length;
    const current = engine.get(campaign.id);
    const result = engine.report(current, "decision", "只读实例的汇报");
    assert.equal(result.ok, true);
    assert.equal(result.delivered, false);
    assert.equal(result.deliveryState, "failed");
    assert.equal(result.deliveryError, "instance_read_only");
    assert.equal(engine.reportDelivery.pending().length, before, "只读实例不得入队投递");
  } finally {
    cleanup();
  }
});

test("report: 简单 P0 未送达二次失败 → 不阻塞、不重复入队", async () => {
  const { dir, cleanup } = withTempDir("ac-blocking-report-gate-");
  const { engine } = makeEngine(dir, makeRunner(), { modelCatalog: [], reportMaxAttempts: 1, reportRetryBackoffMs: 0 });
  try {
    await engine.init();
    const campaign = craftedCampaign({ id: "c_report_gate", status: "running" });
    engine.store.saveCampaign(campaign);
    engine.report(engine.get(campaign.id), "p0", "节点失败，已停批");
    await waitFor(() => engine.get(campaign.id)?.reports.at(-1)?.deliveryState === "failed", { label: "report delivery failed" });
    const after = engine.get(campaign.id);
    assert.equal(after.status, "running", "简单汇报不能阻塞 campaign");
    assert.equal(after.blocked ?? null, null);
    const p0s = after.reports.filter((item) => item.kind === "p0");
    assert.equal(p0s.length, 1, "投递通道已坏，不应再入队第二条 p0 造成无限重试");
    assert.equal(after.reports.at(-1).deliveryState, "failed");
    assert.equal(engine.ledger(campaign.id).filter((item) => item.kind === "campaign.report.unacked").length, 0);
  } finally {
    cleanup();
  }
});

test("report: supervisorTick 对 blocked campaign 仍重试待投递汇报", async () => {
  const { dir, cleanup } = withTempDir("ac-blocking-report-retry-");
  const followups = [];
  const agent = {
    status: "ready",
    followup: async (message) => { followups.push(message); },
    steer: async (message) => { followups.push(message); },
  };
  const ctx = { get: (name) => (name === "agents" ? { get: (id) => (id === "sess-supervisor" ? agent : null) } : null) };
  const { ClusterEngine } = await import("../lib/engine.js");
  const { LedgerStore } = await import("../lib/ledger.js");
  const store = new LedgerStore(dir);
  const engine = new ClusterEngine(ctx, { store, runner: makeRunner(), config: { modelCatalog: [] }, logger: () => {} });
  try {
    await engine.init();
    const campaign = craftedCampaign({
      id: "c_report_retry",
      status: "blocked",
      blocked: { code: "node_failed", reason: "节点失败", nodeId: "u1", evidence: null },
      supervisor: { sessionId: "sess-supervisor" },
      reports: [{
        id: "rep_pending_1",
        kind: "decision",
        text: "待重投",
        at: new Date().toISOString(),
        deliveryState: "pending",
        deliveryAttempts: 0,
        deliveryError: null,
        hostNotified: false,
      }],
    });
    engine.store.saveCampaign(campaign);
    engine.reportDelivery.enqueue({
      id: "rep_pending_1",
      kind: "decision",
      text: "待重投",
      campaignId: campaign.id,
    });
    await engine.supervisorTick();
    assert.equal(followups.length >= 1, true, "blocked campaign 的待投递汇报必须被重试");
    const entry = engine.get(campaign.id).reports.find((item) => item.id === "rep_pending_1");
    assert.equal(entry.deliveryState, "delivered");
    assert.equal(entry.hostNotified, true);
  } finally {
    cleanup();
  }
});
