/**
 * W70-1 状态真相 / duty v2 / P0 两通道 / attempt provenance 回归。
 * 聚焦：状态与阻断分离、旧快照读归一、node.error 只表当前 failed attempt、
 * 验收派生、category/nextAction、项目负责人口语留痕（软回执不冒强回执）、provenance 契约。
 */
import assert from "node:assert/strict";
import test from "node:test";
import {
  attemptRootOf,
  blockCategoryOf,
  deriveCampaignState,
  ensureSchemaV2,
  nextActionOfCategory,
  settleAttempt,
  validateEvidenceProvenance,
} from "../lib/state-view.js";
import { nodePrompt } from "../lib/planner.js";
import {
  baseRequest,
  makeEngine,
  makeRunner,
  settle,
  withTempDir,
} from "./fake-runner.mjs";

function manualCampaign(over = {}) {
  const at = new Date().toISOString();
  return {
    id: `c-w70-${Math.random().toString(36).slice(2, 8)}`,
    objective: "W70-1 手工夹具",
    status: "running",
    createdAt: at,
    updatedAt: at,
    schemaVersion: 2,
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

test("W70-1 状态真相：旧快照读时归一（纯派生不改入参；写入前 ensureSchemaV2 落 v2，不批量迁移）", () => {
  const legacy = {
    id: "old-1",
    status: "blocked",
    blockedReason: "旧阻断原因",
    nodes: [{ id: "u1", kind: "unit", status: "completed", attempts: 1, error: "旧错已过时" }],
    units: [{ id: "u1", status: "accepted" }],
    verification: [],
  };
  const before = JSON.stringify(legacy);
  // 纯派生：旧 status=blocked 但无 blocked 对象 → 读时归一为 legacy 当前阻断（不改入参，不批量迁移）
  const view = deriveCampaignState(legacy);
  assert.equal(view.blocked.code, "legacy");
  assert.equal(view.blocked.reason, "旧阻断原因");
  assert.equal(view.schemaVersion, 1);
  assert.equal(view.effectiveSchemaVersion, 2);
  assert.equal(JSON.stringify(legacy), before, "deriveCampaignState 不得修改入参");

  // 写入前归一：旧 blockedReason 提升为 legacy 当前阻断 + blockSeq；非 failed 节点的旧错入历史并清空
  const migrated = ensureSchemaV2(JSON.parse(before), { at: "2026-12-18T00:00:00.000Z" });
  assert.equal(migrated.schemaVersion, 2);
  assert.equal(migrated.blocked.code, "legacy");
  assert.equal(migrated.blocked.reason, "旧阻断原因");
  assert.equal(migrated.blocked.blockSeq, 1);
  assert.equal(migrated.blockSeq, 1);
  assert.equal(migrated.nodes[0].error, null);
  assert.equal(migrated.nodes[0].retryHistory.length, 1);
  assert.equal(migrated.nodes[0].attempt.lastError.message, "旧错已过时");

  // 非 blocked 的残留 blocked/blockedReason 入 history 并被清空（首见一次，幂等）
  const residual = ensureSchemaV2({ status: "paused", blocked: { code: "node_failed", reason: "残留" }, blockedHistory: [], blockSeq: 1, nodes: [] });
  assert.equal(residual.blocked, null);
  assert.equal(residual.blockedReason, null);
  assert.equal(residual.blockedHistory.length, 1);
  assert.equal(residual.blockedHistory[0].clearedCause, "legacy_residual");
  ensureSchemaV2(residual);
  assert.equal(residual.blockedHistory.length, 1, "归一幂等：不重复追加 history");
});

test("W70-1 分类五类 + legacy 派生与 nextAction", () => {
  assert.equal(blockCategoryOf({ code: "node_failed", reason: "节点失败" }), "waiting_retry");
  assert.equal(nextActionOfCategory("waiting_retry"), "retry");
  assert.equal(blockCategoryOf({ code: "canary_rejected", reason: "canary 拒收" }), "verification_exhausted");
  assert.equal(nextActionOfCategory("verification_exhausted"), "retry");
  assert.equal(blockCategoryOf({ code: "no_progress", reason: "无进展" }), "awaiting_human");
  assert.equal(nextActionOfCategory("awaiting_human"), "human");
  assert.equal(blockCategoryOf({ code: "preflight_failed", reason: "预检失败" }), "plan_failed");
  assert.equal(nextActionOfCategory("plan_failed"), "fix_plan");
  assert.equal(blockCategoryOf({ code: "weird_unknown", reason: "未知" }), "legacy");
  assert.equal(nextActionOfCategory("legacy"), "inspect");
  // 修复轮耗尽/不可重试：waiting_retry 类故障升格为 verification_exhausted / awaiting_human
  assert.equal(blockCategoryOf({ code: "node_failed", evidence: { fixRoundsExhausted: true } }), "verification_exhausted");
  assert.equal(blockCategoryOf({ code: "team_governance_failed", evidence: { noAutoRetry: true } }), "awaiting_human");
});

test("W70-1 node.error 只表当前 failed attempt：settleAttempt 成功清 error，旧错入 lastError/retryHistory；failed 单写保留当前错", () => {
  const node = { id: "u1", status: "running", attempts: 2, attemptId: "a0002", error: "旧 attempt 的错误" };
  settleAttempt(node, { status: "failed", error: "本次失败", at: "2026-12-18T00:00:00.000Z" });
  assert.equal(node.status, "failed");
  assert.equal(node.error, "本次失败");
  assert.equal(node.attempt.attemptId, "a0002");
  assert.equal(node.attempt.status, "failed");

  settleAttempt(node, { status: "completed", at: "2026-12-18T00:00:01.000Z" });
  assert.equal(node.status, "completed");
  assert.equal(node.error, null, "成功后 error 必须清空");
  assert.equal(node.attempt.lastError.message, "本次失败");
  assert.equal(node.retryHistory.at(-1).attemptId, "a0002");
});

test("W70-1 验收派生：units[]+verification+fixRounds 派生 completed ≠ accepted；canary 拒收不冒充 node failed", () => {
  const base = {
    id: "c-acc", status: "running", schemaVersion: 2,
    units: [{ id: "u1", nodeId: "u1", status: "submitted" }],
    verification: [{ unitId: "u1", status: "rejected", reasons: ["证据不足"], verifiedAt: "2026-12-18T00:00:00.000Z" }],
    fixRounds: [],
    nodes: [
      { id: "u1", kind: "unit", status: "completed", attempts: 1, verification: { acceptedUnitIds: [], checksOk: false, reasons: ["证据不足"] } },
      { id: "verify", kind: "verify", status: "completed", verification: { acceptedUnitIds: [], checksOk: false, reasons: ["证据不足"] } },
    ],
  };
  const view = deriveCampaignState(base);
  assert.notEqual(view.acceptance.verdict, "accepted");
  assert.equal(view.acceptance.verdict, "rejected");
  assert.equal(view.acceptance.units.accepted, 0);
  assert.deepEqual(view.acceptance.units.submittedIds, ["u1"]);
  assert.equal(view.nodes.find((n) => n.id === "u1").execution, "completed");

  // canary 拒收是验收结论（verification_exhausted），不是 node failed
  const canary = ensureSchemaV2({
    id: "c-canary", status: "blocked", schemaVersion: 2, blockedHistory: [],
    blocked: { code: "canary_rejected", reason: "canary 轻量验收未通过", blockSeq: 1, at: "2026-12-18T00:00:00.000Z" },
    nodes: [{ id: "u1", kind: "unit", status: "completed", attempts: 1 }],
    units: [{ id: "u1", nodeId: "u1", status: "submitted" }],
    canaryBlocked: true,
  });
  const cview = deriveCampaignState(canary);
  assert.equal(cview.category, "verification_exhausted");
  assert.equal(cview.nodes[0].execution, "completed");
  assert.equal(cview.nodes[0].currentError, null, "canary 拒收不得写成 node.failed/error");
});

test("W70-1 provenance 纯校验：拒 superseded/跨 attempt 伪造/越界路径/哈希不符；接受当前 producer attempt 根、manifest、共享只读与 verifier 自身根", () => {
  const campaignId = "c-prov";
  const root = attemptRootOf({ campaignId, unitId: "u1", attemptId: "a0002" });
  assert.equal(root, "work/attempts/c-prov/u1/a0002");
  const producer = { campaignId, unitId: "u1", attemptId: "a0002", retryHistory: [{ attemptId: "a0001" }] };
  const verifier = { campaignId, unitId: "verify", attemptId: "a0003" };
  const writeScopes = ["apps/demo/"];
  const manifest = { artifacts: [{ path: "work/verify/manifest.json", hash: "abc123", attemptId: "a0002" }] };
  const validate = (ref) => validateEvidenceProvenance({
    evidence: [ref], producer, verifier, writeScopes, manifest,
    readOnlyRoots: [root],
  });
  assert.equal(validate({ type: "file", ref: "apps/demo/report.md", producerAttemptId: "a0002" }).ok, true);
  assert.equal(validate({ type: "file", ref: `${root}/out.md` }).ok, true);
  assert.equal(validate({ type: "file", ref: "work/verify/manifest.json", producerAttemptId: "a0002", hash: "abc123" }).ok, true);
  assert.equal(validate({ type: "file", ref: "work/attempts/c-prov/verify/a0003/verify.md" }).ok, true, "不要求证据落 verifier 自己根，但自己根内天然允许");

  const superseded = validate({ type: "file", ref: "work/attempts/c-prov/u1/a0001/old.md", producerAttemptId: "a0001" });
  assert.equal(superseded.ok, false);
  assert.equal(superseded.problems[0].reason, "superseded_attempt");
  const staleDeclared = validate({ type: "file", ref: "apps/demo/report.md", producerAttemptId: "a0001" });
  assert.equal(staleDeclared.ok, false, "声明旧 attemptId 即使路径在 scope 内也拒");
  const foreign = validate({ type: "file", ref: "work/attempts/c-prov/u2/a0002/x.md", producerAttemptId: "a0002" });
  assert.equal(foreign.ok, false);
  assert.equal(foreign.problems[0].reason, "cross_attempt_forgery");
  const outside = validate({ type: "file", ref: "work/random/no-manifest.md", producerAttemptId: "a0002" });
  assert.equal(outside.ok, true, "不在 writeScope 的真实引用不再误判失败（仅警告）");
  assert.equal(outside.warnings[0].reason, "outside_write_scope");
  const badHash = validate({ type: "file", ref: "work/verify/manifest.json", producerAttemptId: "a0002", hash: "deadbeef" });
  assert.equal(badHash.ok, false);
  assert.equal(badHash.problems[0].reason, "hash_mismatch");
});

test("W70-1 engine provenance 闸门：不要求证据落 verifier 自身根；旧快照无 provenance 文件证据兼容放行", async () => {
  const { dir, cleanup } = withTempDir("agent-cluster-w70-prov-");
  const { engine } = makeEngine(dir, makeRunner());
  try {
    await engine.init();
    const campaign = manualCampaign({
      id: "c-prov-gate",
      nodes: [
        { id: "u1", kind: "unit", title: "u1", status: "completed", attempts: 2, attemptId: "a0002", writeScope: "apps/demo/", retryHistory: [{ attemptId: "a0001" }] },
      ],
    });
    const verify = { id: "verify", kind: "verify", status: "running", attempts: 1, attemptId: "a0003", verifies: ["u1"], writeScope: "work/verify/" };
    const check = (ref) => engine.checkVerifyEvidenceProvenance(campaign, { ...verify, evidence: [ref] });
    assert.equal(check({ type: "file", ref: "apps/demo/report.md", producerAttemptId: "a0002" }).ok, true);
    assert.equal(check({ type: "file", ref: "work/attempts/c-prov-gate/u1/a0002/report.md" }).ok, true, "上游当前 attempt 产物可引用");
    assert.equal(check({ type: "file", ref: "verify-legacy.md", note: "旧快照" }).ok, true, "旧快照无 provenance 证据兼容");
    const stale = check({ type: "file", ref: "work/attempts/c-prov-gate/u1/a0001/old.md" });
    assert.equal(stale.ok, false);
    assert.equal(stale.problems[0].reason, "superseded_attempt");
    const forged = check({ type: "file", ref: "work/attempts/c-prov-gate/u1/a9999/fake.md", producerAttemptId: "a9999" });
    assert.equal(forged.ok, false);
    const outside = check({ type: "file", ref: "work/elsewhere/out.md", producerAttemptId: "a0002" });
    assert.equal(outside.ok, true, "不在 writeScope 的真实证据引用不再被 engine 闸门判失败");
    assert.equal(outside.problems.length, 0);
  } finally {
    cleanup();
  }
});

test("W70-1 prompt 注入：attemptId 在构建 prompt 前分配并注入模板；attempt 根通用边界写清且无跨项目专属目录", async () => {
  const { dir, cleanup } = withTempDir("agent-cluster-w70-prompt-");
  const runner = makeRunner();
  const { engine } = makeEngine(dir, runner);
  try {
    await engine.init();
    const request = baseRequest({
      plan: { ...baseRequest().plan, integrate: { prompt: "汇总" }, verify: true },
    });
    const started = await engine.startCampaign(request);
    assert.equal(started.ok, true, JSON.stringify(started.errors));
    const final = await settle(engine, started.campaign.id);
    assert.equal(final.status, "completed");
    for (const call of runner.calls) {
      const node = final.nodes.find((n) => n.id === call.nodeId);
      if (!node) continue;
      assert.ok(call.prompt.includes(`本次 attemptId：${node.attemptId}`), `${call.nodeId} prompt 应带本次 attemptId`);
      assert.ok(call.prompt.includes("producerAttemptId"), `${call.nodeId} prompt 应要求证据声明 producerAttemptId`);
    }
    const unitCall = runner.calls.find((call) => call.nodeId === "u1" && call.prompt.includes("写入范围") === false);
    assert.ok(unitCall);
    assert.ok(unitCall.prompt.includes("attempt 根用途"), "执行节点 prompt 应写清 attempt 根不覆盖 writeScope/显式规则路径");
    assert.ok(!unitCall.prompt.includes("apps/<app>") && !unitCall.prompt.includes("work/probes/<app>/"), "通用节点 prompt 不泄漏特定长跑项目目录");
    const verifyCall = runner.calls.find((call) => call.nodeId === "verify");
    assert.ok(verifyCall && verifyCall.prompt.includes("可读边界"), "verifier prompt 应写清可读边界");
    // 模板单测：attempt 根不替代显式 writeScope 与规范路径
    const prompt = nodePrompt({
      campaign: { id: "c-tpl", objective: "目标" },
      node: { id: "u1", kind: "unit", title: "t", writeScope: "apps/x/", attemptId: "a0002" },
      deps: [],
    });
    assert.ok(prompt.includes("本次 attemptId：a0002"));
    assert.ok(prompt.includes("不覆盖声明的 writeScope") && !prompt.includes("apps/<app>"));
  } finally {
    cleanup();
  }
});

test("W70-1 P0 两通道：项目负责人口语留痕是唯一软态记录；不降 p0.unacked 指标/不写 acked/不伪造 messageId", async () => {
  const { dir, cleanup } = withTempDir("agent-cluster-w70-softack-");
  const { engine } = makeEngine(dir, makeRunner());
  try {
    await engine.init();
    const campaign = manualCampaign({
      id: "c-softack",
      supervisor: { sessionId: "sess-projectOwner" },
      reports: [
        { id: "rep-old", kind: "p0", ackState: "acked", ackAt: "2026-12-18T00:00:00.000Z" },
        { id: "rep-1", kind: "p0", ackState: "unacked" },
      ],
    });
    engine.store.saveCampaign(campaign, "campaign.created", {});
    engine.rebuildDuty();
    const res = engine.recordReportSoftAck(campaign.id, "rep-1", {
      agentId: "agent-projectOwner", quoteSummary: "老板说知道了，继续",
    });
    assert.equal(res.ok, true, JSON.stringify(res));
    assert.equal(res.reportId, "rep-1");
    assert.equal(res.verifiedHumanAck, false);
    assert.equal(res.ackVia, "chairman_chat");
    assert.equal(res.reportedByAgentId, "agent-projectOwner");
    assert.ok(res.recordedAt);
    assert.equal(res.ackState, "unacked");
    assert.equal(res.dutySoftAcked, true);

    const stored = engine.store.getCampaign(campaign.id);
    const report = stored.reports.find((r) => r.id === "rep-1");
    assert.equal(report.ackState, "unacked", "软态不得写 acked");
    assert.equal(report.ackMessageId, undefined, "不得伪造 messageId");
    assert.equal(report.softAck.verifiedHumanAck, false);
    assert.equal(report.softAck.ackVia, "chairman_chat");
    assert.equal(report.softAck.reportedByAgentId, "agent-projectOwner");
    assert.equal(report.softAck.quoteSummary, "老板说知道了，继续");

    // duty 仍 open 且计入 p0.unacked（指标/筛选不降）；重放 reconcile 保留软态
    let duties = engine.duty.list({ campaignId: campaign.id, kind: "p0.unacked" });
    assert.equal(duties.length, 1);
    assert.equal(duties[0].subjectKey, "rep-1");
    assert.equal(["open", "sent", "escalated"].includes(duties[0].state), true, "软态不改 duty 状态为 acked");
    assert.ok(duties[0].softAckAt);
    engine.rebuildDuty();
    duties = engine.duty.list({ campaignId: campaign.id, kind: "p0.unacked" });
    assert.equal(duties.length, 1);
    assert.ok(duties[0].softAckAt, "重启/tick 重放后软态仍在（幂等对账）");
    // 派生仍会为未签 P0 产生条目 → 指标不降
    const derived = engine.deriveDuty({ campaigns: [stored] });
    assert.ok(derived.some((item) => item.kind === "p0.unacked" && item.subjectKey === "rep-1" && !item.softAckAt));
    // 故障缓解/闭环后 duty 自动 retract（terminal recovery）
    engine.cancel(campaign.id);
    const afterCancel = engine.duty.list({ campaignId: campaign.id, kind: "p0.unacked" });
    assert.equal(afterCancel.every((item) => ["acked", "retracted"].includes(item.state)), true);
  } finally {
    cleanup();
  }
});
