/**
 * W70 投影补齐回归：/api/campaign 详情与 /api/state 行同口径派生；
 * nodeView 的 currentError/lastError/verdict/retryHistory 只给安全摘要；
 * /api/state dutyView 暴露只读闭环列表且不复活、不泄露 payload。
 */
import assert from "node:assert/strict";
import test from "node:test";
import { PanelServer } from "../lib/server.js";
import { makeEngine, makeRunner, withTempDir } from "./fake-runner.mjs";

const AT = "2026-12-18T00:00:00.000Z";
const SECRET = "sk-w70-secret-should-not-leak";
const RAW_PATH = "/Users/secret/private-raw-path.txt";

function makeProjectionCampaign(id) {
  return {
    id,
    objective: "W70 投影夹具",
    status: "blocked",
    schemaVersion: 2,
    blockSeq: 2,
    createdAt: AT,
    updatedAt: AT,
    owner: { sessionId: "sess-w70" },
    workspace: { path: "/tmp/agent-cluster-w70" },
    units: [
      { id: "u1", nodeId: "u1", status: "accepted" },
      { id: "u2", nodeId: "u2", status: "failed" },
    ],
    nodes: [
      {
        id: "u1",
        kind: "unit",
        unitId: "u1",
        title: "单元一",
        status: "completed",
        attempts: 2,
        attemptId: "a0002",
        error: "旧错已过时",
        attempt: {
          attemptId: "a0002", status: "completed",
          lastError: { message: "旧错已过时", attemptId: "a0001", at: "2026-12-17T02:00:00.000Z", reason: "settled_completed", rawPath: RAW_PATH },
        },
        retryHistory: [{
          error: "旧错已过时", previousError: "旧错已过时", attemptId: "a0001", at: "2026-12-17T02:00:00.000Z",
          lastError: { message: "旧错已过时", attemptId: "a0001", secret: SECRET }, reason: "settled_completed", actor: null, rawPath: RAW_PATH,
        }],
        result: { summary: "完成", error: null },
      },
      {
        id: "u2",
        kind: "unit",
        unitId: "u2",
        title: "单元二",
        status: "failed",
        attempts: 1,
        attemptId: "a0001",
        error: "当前尝试失败",
        retryHistory: [],
        result: { summary: "失败", error: "当前尝试失败" },
      },
      {
        id: "verify",
        kind: "verify",
        title: "独立验收",
        status: "completed",
        verification: { acceptedUnitIds: ["u1"], checksOk: false, reasons: ["证据不足"], rawPath: RAW_PATH },
      },
    ],
    verification: [{ unitId: "u1", status: "accepted" }],
    fixRounds: [],
    policy: {},
    blocked: {
      code: "node_failed",
      reason: "节点失败",
      nodeId: "u2",
      blockSeq: 2,
      at: AT,
      evidence: { rawPath: RAW_PATH, apiKey: SECRET },
    },
    blockedHistory: [{
      code: "node_failed",
      reason: "历史阻断",
      nodeId: "u1",
      blockSeq: 1,
      at: "2026-12-17T00:00:00.000Z",
      clearedAt: "2026-12-17T01:00:00.000Z",
      clearedCause: "retry",
      clearedReason: "重试",
      category: "waiting_retry",
      evidence: { rawPath: RAW_PATH, apiKey: SECRET },
    }],
  };
}

function makeServer(engine) {
  return new PanelServer({
    ctx: { get: () => null },
    engine,
    config: { routePath: "/plugins/agent-cluster" },
    logger: () => {},
  });
}

test("W70 投影：/api/campaign 详情与 /api/state 同 id 的阻断分类/验收/历史一致，敏感证据不进入历史投影", async () => {
  const { dir, cleanup } = withTempDir("agent-cluster-w70-proj-");
  const { engine } = makeEngine(dir, makeRunner());
  try {
    await engine.init();
    const campaign = makeProjectionCampaign("c-proj-1");
    engine.store.saveCampaign(campaign, "campaign.created", {});
    engine.duty.enqueue({ workspaceId: "ws-w70", campaignId: campaign.id, kind: "campaign.blocked", revision: 1 });
    const server = makeServer(engine);
    const state = await server.state(new URLSearchParams());
    const row = state.campaigns.find((item) => item.id === campaign.id);
    assert.ok(row, "/api/state 应包含已存 campaign");
    const payload = await server.campaignPayload(new URLSearchParams({ id: campaign.id, limit: "80" }));
    assert.equal(payload.ok, true, JSON.stringify(payload).slice(0, 300));
    const view = payload.campaign;

    // 1) 同 id 的派生一致性：category/blockedCategory、blockSeq、blockedAt、retryable、acceptance、currentError
    assert.equal(view.category, "waiting_retry");
    assert.equal(view.blockedCategory, "waiting_retry");
    assert.equal(view.category, row.category);
    assert.equal(view.blockedCategory, row.blockedCategory);
    assert.equal(view.blockSeq, 2);
    assert.equal(view.blockSeq, row.blockSeq);
    assert.equal(view.blockedAt, AT);
    assert.equal(view.blockedAt, row.blockedAt);
    assert.equal(view.retryable, true);
    assert.equal(view.retryable, row.retryable);
    assert.deepEqual(view.acceptance, row.acceptance);
    assert.deepEqual(view.deliveryGate, row.deliveryGate, "详情与 /api/state 行 deliveryGate 同源同形");
    assert.equal(view.deliveryGate.ok, false);
    assert.equal(view.acceptance.verdict, "rejected", "completed ≠ accepted，验收由 units+verification 派生");
    assert.equal(view.currentError, "当前尝试失败");
    assert.equal(view.currentError, row.currentError);
    assert.equal(view.archived, false);
    assert.equal(view.archivedAt, null);
    assert.equal(view.currentDutyCount, 1);
    assert.equal(row.currentDutyCount, 1);

    // 2) blockedHistory 摘要：保留可审计字段，丢弃 evidence/原始路径/密钥
    assert.equal(view.blockedHistoryCount, 1);
    assert.equal(row.blockedHistoryCount, 1);
    assert.deepEqual(view.blockedHistory, row.blockedHistory);
    assert.equal(view.blockedHistory[0].clearedCause, "retry");
    assert.equal(view.blockedHistory[0].blockSeq, 1);
    const historyText = JSON.stringify(view.blockedHistory);
    assert.equal(historyText.includes(SECRET), false);
    assert.equal(historyText.includes(RAW_PATH), false);
    assert.equal("evidence" in view.blockedHistory[0], false);

    // 3) nodeView：非 failed 的旧 error 不冒充 currentError，只进 lastError/retryHistory
    const nodes = payload.topology.nodes;
    const u1 = nodes.find((node) => node.id === "u1");
    const u2 = nodes.find((node) => node.id === "u2");
    const verify = nodes.find((node) => node.id === "verify");
    assert.equal(u1.status, "completed");
    assert.equal(u1.currentError, null, "成功节点旧 error 不得成为 currentError");
    assert.equal(u1.lastError.message, "旧错已过时");
    assert.equal(u1.lastError.attemptId, "a0001");
    assert.equal(u1.retryHistory.length, 1);
    assert.deepEqual(Object.keys(u1.retryHistory[0]).sort(), ["at", "attemptId", "message", "reason"]);
    assert.equal(u1.verdict, "passed");
    assert.equal(u1.derivedAcceptance.status, "accepted");
    assert.equal(u1.derivedAcceptance.accepted, true);
    assert.equal(u1.acceptance, null, "旧 acceptance 字段保持原样（兼容）");
    assert.equal(u2.currentError, "当前尝试失败");
    assert.equal(u2.verdict, "rejected");
    assert.equal(verify.currentError, null);
    assert.equal(verify.verdict, "rejected");
    // 新增派生字段只给摘要：旧 verification 原字段保持兼容，不在此断言范围内。
    const projectedText = JSON.stringify({
      lastError: u1.lastError, retryHistory: u1.retryHistory,
      lastErrorU2: u2.lastError, retryHistoryU2: u2.retryHistory,
    });
    assert.equal(projectedText.includes(SECRET), false);
    assert.equal(projectedText.includes(RAW_PATH), false);
    assert.equal("rawPath" in u1.lastError, false);
    assert.equal("secret" in u1.retryHistory[0], false);
  } finally {
    cleanup();
  }
});

test("W70 投影：dutyView 暴露只读闭环列表（acked/resolved），不复活、不泄露 payload/内部字段", async () => {
  const { dir, cleanup } = withTempDir("agent-cluster-w70-proj-duty-");
  const { engine } = makeEngine(dir, makeRunner());
  try {
    await engine.init();
    const campaign = makeProjectionCampaign("c-proj-duty");
    campaign.status = "running";
    campaign.blocked = null;
    campaign.blockedReason = null;
    engine.store.saveCampaign(campaign, "campaign.created", {});
    const server = makeServer(engine);
    const created = engine.duty.enqueue({
      workspaceId: "ws-w70", campaignId: campaign.id, kind: "node.failed", revision: 1,
      payload: { secret: SECRET, rawPath: RAW_PATH }, subjectKey: "u2", occurrenceKey: "occ-1",
    });
    assert.equal(created.created, true);
    const dutyId = created.item.id;

    const before = await server.state(new URLSearchParams());
    assert.equal(before.duty.items.some((item) => item.id === dutyId), true);
    assert.equal(before.duty.closed.some((item) => item.id === dutyId), false);
    assert.equal(before.campaigns.find((item) => item.id === campaign.id).currentDutyCount, 1);

    const acked = engine.duty.ack(dutyId, { resolvedBy: "human", reason: "人工确认", at: Date.parse(AT) });
    assert.equal(acked.ok, true);
    const after = await server.state(new URLSearchParams());
    assert.equal(after.duty.items.some((item) => item.id === dutyId), false, "闭环条目不得留在活动 items");
    const closed = after.duty.closed.find((item) => item.id === dutyId);
    assert.ok(closed, "duty.closed 应显式暴露已闭环条目");
    assert.equal(closed.state, "acked");
    assert.equal(closed.resolvedBy, "human");
    assert.equal(closed.resolvedAt, AT);
    assert.equal(closed.resolvedReason, "人工确认");
    assert.equal(closed.payload, null);
    assert.equal(after.duty.closedCount, 1);
    assert.equal(after.duty.closedTruncated, false);
    assert.equal(after.duty.counts.acked, 1);
    assert.equal(after.campaigns.find((item) => item.id === campaign.id).currentDutyCount, 0);
    const dutyText = JSON.stringify(after.duty);
    assert.equal(dutyText.includes(SECRET), false);
    assert.equal(dutyText.includes(RAW_PATH), false);
    assert.equal("payloadHash" in closed, false);
    assert.equal("nonce" in closed, false);
    assert.equal("dedupeKey" in closed, false);

    // 只读视图：重复读取不改状态；同一 occurrence 重新 enqueue 不复活（仍 acked）
    const again = await server.state(new URLSearchParams());
    assert.deepEqual(again.duty.closed.find((item) => item.id === dutyId), closed);
    assert.equal(again.duty.items.some((item) => item.id === dutyId), false);
    const replay = engine.duty.enqueue({
      workspaceId: "ws-w70", campaignId: campaign.id, kind: "node.failed", revision: 1,
      subjectKey: "u2", occurrenceKey: "occ-1",
    });
    assert.equal(replay.duplicate, true);
    assert.equal(replay.item.state, "acked");
    assert.equal(engine.duty.list({ campaignId: campaign.id }).filter((item) => item.state === "acked").length, 1);
    assert.equal(engine.duty.list({ campaignId: campaign.id, state: "open" }).length, 0);

    // 归档字段同口径：additive 给 archived/archivedAt，不改旧 summary 字段
    const archivedView = server.campaignSummaryView({
      ...makeProjectionCampaign("c-proj-arch"), archived: { at: AT, by: "human", reason: "验收归档" },
    });
    assert.equal(archivedView.archived, true);
    assert.equal(archivedView.archivedAt, AT);
    assert.equal(archivedView.archivedBy, "human");
    assert.equal(archivedView.archivedReason, "验收归档");
  } finally {
    cleanup();
  }
});

test("W71 投影：/api/campaign 详情与 /api/state 行同源投影 plan 白名单，顶层派生 canary 不被覆盖，旧快照不伪造默认", async () => {
  const { dir, cleanup } = withTempDir("agent-cluster-w71-plan-proj-");
  const { engine } = makeEngine(dir, makeRunner());
  try {
    await engine.init();
    const campaign = makeProjectionCampaign("c-proj-plan");
    campaign.plan = {
      source: "preset", unitCount: 2, revision: "pr-plan", independentUnits: 2, order: ["u1", "u2"],
      topology: "mapReduce", topologyDecidedBy: "preset:batch",
      preset: {
        id: "batch", version: 1, applied: { preset: "batch", version: 1, maxParallel: 2 },
        sources: { capacity: "preset:batch@1" }, requestedN: 2, plannedN: 2,
      },
      defaultsVersion: "2026-12-18.1",
      canary: { requested: true, effective: true, reason: "multi_unit", token: SECRET },
      maxFixRounds: 2, maxFixRoundsSource: "preset:batch@1", verify: true,
      verifyPrompt: "内部验收提示词不得外泄",
      capacity: { execute: 2, integrate: 2, verify: 2, tool: 2 }, policy: { maxParallel: 2 },
      budget: { maxTotalTokens: 5000000 }, units: [{ title: "内部单元提示词", prompt: "内部需求" }],
      warnings: ["内部警告"], internalNotes: SECRET,
    };
    engine.store.saveCampaign(campaign, "campaign.created", {});
    const server = makeServer(engine);
    const state = await server.state(new URLSearchParams());
    const row = state.campaigns.find((item) => item.id === campaign.id);
    assert.ok(row, "/api/state 应包含 plan 投影夹具");
    const payload = await server.campaignPayload(new URLSearchParams({ id: campaign.id }));
    assert.equal(payload.ok, true, JSON.stringify(payload).slice(0, 300));
    const view = payload.campaign;
    assert.deepEqual(view.plan, row.plan, "详情 plan 与 /api/state 行同源");
    assert.deepEqual(payload.summary.plan, view.plan);
    assert.deepEqual(view.plan, {
      preset: { id: "batch", version: 1 },
      defaultsVersion: "2026-12-18.1",
      canary: { requested: true, effective: true, reason: "multi_unit" },
      maxFixRounds: 2,
      maxFixRoundsSource: "preset:batch@1",
      verify: true,
    });
    const planText = JSON.stringify(view.plan);
    for (const hidden of [SECRET, "内部验收提示词不得外泄", "内部单元提示词", "内部警告", "applied", "sources", "capacity", "policy", "budget"]) {
      assert.equal(planText.includes(hidden), false, `plan 白名单不得泄露/透传：${hidden}`);
    }

    // 顶层 canary 是节点态派生 {state,reasons}，不得被 plan.canary 覆盖成 {requested,effective,reason}
    assert.deepEqual(view.canary, row.canary);
    assert.deepEqual(view.canary, { state: "skipped", reasons: [] });
    assert.equal("requested" in view.canary, false);
    assert.equal("effective" in view.canary, false);
    assert.equal("reason" in view.canary, false);

    // 旧快照（无 plan）：plan=null，不伪造 preset/canary/maxFixRounds 新默认
    const noPlan = makeProjectionCampaign("c-proj-plan-none");
    delete noPlan.plan;
    delete noPlan.maxFixRounds;
    engine.store.saveCampaign(noPlan, "campaign.created", {});
    const state2 = await server.state(new URLSearchParams());
    const noneRow = state2.campaigns.find((item) => item.id === noPlan.id);
    const nonePayload = await server.campaignPayload(new URLSearchParams({ id: noPlan.id }));
    assert.equal(nonePayload.ok, true, JSON.stringify(nonePayload).slice(0, 300));
    assert.equal(nonePayload.campaign.plan, null);
    assert.equal(noneRow.plan, null);

    // 旧 plan（仅 revision/verify + 顶层 maxFixRounds）：只标旧版来源，不补 defaultsVersion/preset/canary
    const oldPlan = makeProjectionCampaign("c-proj-plan-old");
    oldPlan.plan = { revision: 1, verify: true, internalNotes: SECRET };
    oldPlan.maxFixRounds = 0;
    engine.store.saveCampaign(oldPlan, "campaign.created", {});
    const state3 = await server.state(new URLSearchParams());
    const oldRow = state3.campaigns.find((item) => item.id === oldPlan.id);
    const oldPayload = await server.campaignPayload(new URLSearchParams({ id: oldPlan.id }));
    assert.equal(oldPayload.ok, true, JSON.stringify(oldPayload).slice(0, 300));
    assert.deepEqual(oldPayload.campaign.plan, { maxFixRounds: 0, maxFixRoundsSource: "legacy", verify: true });
    assert.deepEqual(oldRow.plan, oldPayload.campaign.plan);
    assert.equal(JSON.stringify(oldPayload.campaign.plan).includes(SECRET), false);
  } finally {
    cleanup();
  }
});
