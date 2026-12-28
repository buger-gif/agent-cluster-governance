import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import * as w65Model from "../web/panel-model.js";

import {
  PANEL_PROJECTION_VERSION,
  normalizeCampaign,
  normalizeNode,
  questionView,
  approvalView,
  attentionCount,
  campaignList,
  formatModel,
  formatTokens,
  teamView,
  groupTopology,
  filterNodes,
  occupancyView,
  dispatchChipView,
  economyBlockView,
  projectOwnerCampaigns,
  projectOwnerOrgView,
  filterProjectOwnerTasks,
  leafWorkItems,
  filterLeafWork,
  projectOwnerDepartureView,
  shortSessionId,
  groupKeyOf,
  buildOrgHash,
  parseOrgHash,
  isOrgIntentHash,
  resolveGroupByHash,
  orgRouteNext,
  groupDirectoryViewModel,
  groupLayersView,
  groupAssuranceView,
  groupCommsView,
  groupS2View,
  groupDisplayName,
  nativeSubagentsView,
  hiddenProjectsView,
} from "../web/panel-model.js";

describe("normalizeCampaign 守卫与终态", () => {
  test("非对象输入返回 null", () => {
    for (const bad of [null, undefined, "campaign", 42, [], true]) {
      assert.equal(normalizeCampaign(bad), null);
    }
  });

  test("completed 终态只读：不计数、不给决策动作、历史项不可操作", () => {
    const now = 1000;
    const campaign = normalizeCampaign(
      {
        id: "c-done",
        status: "completed",
        openQuestions: 3,
        pendingApprovals: 2,
        questions: [{ id: "q-1", state: "open", expiresAt: now + 60_000 }],
        approvals: [{ requestId: "r-1", state: "pending", expiresAt: now + 60_000 }],
      },
      { now },
    );
    assert.equal(campaign.terminal, true);
    assert.equal(campaign.readOnly, true);
    assert.equal(campaign.openQuestions, 0);
    assert.equal(campaign.pendingApprovals, 0);
    assert.deepEqual(campaign.attentionReasons, []);
    assert.deepEqual(campaign.actionIds, ["view", "view-ledger", "copy-id"]);
    assert.equal(campaign.questions[0].actionable, false);
    assert.equal(campaign.questions[0].historical, true);
    assert.equal(campaign.approvalRequests[0].actionable, false);
  });

  test("cancelled 同样按终态处理，未知字段保留", () => {
    const campaign = normalizeCampaign({
      id: "c-cancel",
      status: "cancelled",
      deferredUnits: ["u1"],
      pendingApprovals: 4,
      objective: "半途终止",
      futureField: { nested: true },
    });
    assert.equal(campaign.terminal, true);
    assert.equal(campaign.readOnly, true);
    assert.deepEqual(campaign.attentionReasons, []);
    assert.deepEqual(campaign.availableActions.map((a) => a.id), ["view", "view-ledger", "copy-id"]);
    assert.deepEqual(campaign.futureField, { nested: true });
  });

  test("最小 campaign 给出安全默认值", () => {
    const campaign = normalizeCampaign({ id: "c-min", status: "running" });
    assert.equal(campaign.projectionVersion, PANEL_PROJECTION_VERSION);
    assert.equal(campaign.objective, "");
    assert.equal(campaign.units, "0/0");
    assert.equal(campaign.acceptedUnits, 0);
    assert.equal(campaign.totalUnits, 0);
    assert.equal(campaign.nodeCount, 0);
    assert.equal(campaign.openQuestions, 0);
    assert.equal(campaign.pendingApprovals, 0);
    assert.equal(campaign.approvalDetailAvailable, false);
    assert.equal(campaign.deferredCount, 0);
    assert.deepEqual(campaign.tokens, { input: 0, output: 0 });
    assert.deepEqual(campaign.attentionReasons, []);
    assert.deepEqual(campaign.questions, []);
    assert.deepEqual(campaign.approvalRequests, []);
    assert.equal(campaign.readOnly, false);
    assert.equal(campaign.statusKnown, true);
    assert.ok(campaign.actionIds.includes("pause"));
    assert.ok(campaign.actionIds.includes("cancel"));
    assert.ok(!campaign.actionIds.includes("open-session"));
  });

  test("保留 ledger summary 字段并原样透传未知字段", () => {
    const raw = {
      id: "c-keep",
      objective: "验收账本",
      status: "running",
      stage: "p1",
      topology: "serial",
      workspace: "/tmp/w",
      owner: "sess-owner",
      createdAt: "2026-12-01T00:00:00.000Z",
      updatedAt: "2026-12-02T00:00:00.000Z",
      units: "3/5",
      acceptedUnits: 3,
      totalUnits: 5,
      nodes: 5,
      counts: { pending: 1, running: 2, accepted: 2 },
      tokens: { input: 1200, output: 800 },
      risk: "r2",
      missionComplete: false,
      blockedReason: "wait on X",
      policyVersion: "v3",
      extra: "keep-me",
    };
    const campaign = normalizeCampaign(raw);
    assert.equal(campaign.objective, "验收账本");
    assert.equal(campaign.stage, "p1");
    assert.equal(campaign.workspace, "/tmp/w");
    assert.equal(campaign.owner, "sess-owner");
    assert.equal(campaign.createdAt, raw.createdAt);
    assert.equal(campaign.updatedAt, raw.updatedAt);
    assert.equal(campaign.units, "3/5");
    assert.equal(campaign.acceptedUnits, 3);
    assert.equal(campaign.totalUnits, 5);
    assert.equal(campaign.nodeCount, 5);
    assert.deepEqual(campaign.counts, { pending: 1, running: 2, accepted: 2, "awaiting-human": 0, completed: 0, failed: 0 });
    assert.deepEqual(campaign.tokens, { input: 1200, output: 800 });
    assert.equal(campaign.risk, "r2");
    assert.equal(campaign.blockedReason, "wait on X");
    assert.equal(campaign.policyVersion, "v3");
    assert.equal(campaign.extra, "keep-me");
  });

  test("缺 counts 时按 nodes 现算，units 字符串解析分母", () => {
    const campaign = normalizeCampaign({
      id: "c-fallback",
      status: "running",
      nodes: [{ status: "accepted" }, { status: "accepted" }, { status: "running" }],
      units: "2/3",
    });
    assert.deepEqual(campaign.counts, { accepted: 2, running: 1, pending: 0, "awaiting-human": 0, completed: 0, failed: 0 });
    assert.equal(campaign.nodeCount, 3);
    assert.equal(campaign.acceptedUnits, 2);
    assert.equal(campaign.totalUnits, 3);
  });

  test("attentionReasons 覆盖待审批/待回答/受阻/等待人类/延后", () => {
    const pending = normalizeCampaign({ id: "a", status: "running", pendingApprovals: 1, openQuestions: 2 });
    assert.deepEqual(pending.attentionReasons.map((r) => r.code), ["pending-approval", "open-question"]);
    assert.equal(pending.attentionReasons[0].severity, "warn");
    assert.equal(pending.attentionReasons[0].count, 1);

    const blocked = normalizeCampaign({ id: "b", status: "blocked", blockedReason: "boom" });
    assert.deepEqual(blocked.attentionReasons.map((r) => r.code), ["blocked"]);
    assert.equal(blocked.attentionReasons[0].severity, "bad");

    const awaiting = normalizeCampaign({ id: "c", status: "awaiting-human" });
    assert.deepEqual(awaiting.attentionReasons.map((r) => r.code), ["awaiting-human"]);

    const deferred = normalizeCampaign({ id: "d", status: "running", deferredUnits: ["u1", "u2"] });
    assert.deepEqual(deferred.attentionReasons.map((r) => r.code), ["deferred"]);
    assert.equal(deferred.attentionReasons[0].count, 2);
    assert.equal(deferred.deferredCount, 2);
  });

  test("真实载荷的 reports/manuals/constraints/supervisor 不被丢", () => {
    const campaign = normalizeCampaign({
      id: "c-payload",
      status: "running",
      supervisor: { sessionId: "sup-1" },
      reports: [{ id: "rep-1", kind: "digest", text: "完成 3 单元", at: 100, deliveryState: "sent", attempts: 1 }],
      manuals: [{ id: "m1", hash: "h1" }],
      manualErrors: ["missing m2"],
      constraints: [{ text: "只读", source: "human", scope: "p1", at: 50 }, "旧字符串约束"],
      approvalRequests: [{ requestId: "r1", state: "pending", expiresAt: Date.now() + 60_000 }],
    });
    assert.equal(campaign.supervisor.sessionId, "sup-1");
    assert.equal(campaign.reports[0].text, "完成 3 单元");
    assert.equal(campaign.reports[0].deliveryState, "sent");
    assert.equal(campaign.manuals.length, 1);
    assert.deepEqual(campaign.manualErrors, ["missing m2"]);
    assert.equal(campaign.constraints[0].source, "human");
    assert.equal(campaign.constraints[1].text, "旧字符串约束");
    assert.equal(campaign.approvalRequests[0].state, "pending");
    assert.ok(campaign.actionIds.includes("approve"));
  });

  test("监工实例原样保留：{sessionId, agent} 与 {sessionId, name} 都能分组", () => {
    const withAgent = normalizeCampaign({ id: "c-sup-a", status: "running", supervisor: { sessionId: "s1", agent: "lead" } });
    assert.deepEqual(withAgent.supervisor, { sessionId: "s1", agent: "lead" });
    const withName = normalizeCampaign({ id: "c-sup-n", status: "running", supervisor: { sessionId: "s2", name: "watch" } });
    assert.deepEqual(withName.supervisor, { sessionId: "s2", name: "watch" });
    const missing = normalizeCampaign({ id: "c-sup-none", status: "running" });
    assert.equal(missing.supervisor, null);
  });

  test("重复归一返回同一投影（projecionVersion 幂等）", () => {
    const once = normalizeCampaign({ id: "c-idem", status: "running" });
    assert.equal(normalizeCampaign(once), once);
  });
});

describe("W72 原生子代理只读投影", () => {
  test("未知/不可用绝不降级成 0：计数为 null，节点为空", () => {
    for (const raw of [undefined, null, "x", {}, { status: "unknown" }, { status: "unavailable", reason: "no_api" }, { status: "ok", residentCount: -1, executingCount: 1.5, nodes: "bad" }]) {
      const view = nativeSubagentsView(raw);
      assert.equal(view.status, raw && raw.status === "unavailable" ? "unavailable" : "unknown");
      assert.equal(view.residentCount, null);
      assert.equal(view.executingCount, null);
      assert.deepEqual(view.nodes, []);
      assert.ok(view.reason === null || typeof view.reason === "string");
    }
    const zero = nativeSubagentsView({ status: "ok", residentCount: 0, executingCount: 0, nodes: [] });
    assert.equal(zero.status, "ok");
    assert.equal(zero.residentCount, 0);
    assert.equal(zero.executingCount, 0);
    assert.equal(nativeSubagentsView({ status: "ok" }).status, "unknown");
    assert.equal(nativeSubagentsView({ status: "ok" }).residentCount, null);
  });

  test("ok 时按 id 去重、保留树字段、清洗不安全路径与 label", () => {
    const view = nativeSubagentsView({
      status: "ok", residentCount: 2, executingCount: 1,
      nodes: [
        { id: "a", parentId: null, depth: 0, path: "lead/worker", name: "worker", label: "干活", mode: "spawn", activity: "running", executing: true, live: true, startedAt: "2026-12-18T12:00:00.000Z" },
        { id: "b", parentId: "a", depth: 99, path: "/Users/me/secret", name: "b", label: "x".repeat(5000), mode: "fork", activity: "running" },
        { id: "a", parentId: "x", depth: 1, path: "dup" },
        { id: "", depth: 1 },
        "bad",
      ],
    });
    assert.equal(view.status, "ok");
    assert.equal(view.residentCount, 2);
    assert.equal(view.executingCount, 1);
    assert.deepEqual(view.nodes.map((n) => n.id), ["a", "b"]);
    const [a, b] = view.nodes;
    assert.equal(a.parentId, null);
    assert.equal(a.depth, 1);
    assert.equal(a.path, "lead/worker");
    assert.equal(a.executing, true);
    assert.equal(a.live, true);
    assert.equal(a.startedAt, "2026-12-18T12:00:00.000Z");
    assert.equal(b.parentId, "a");
    assert.equal(b.depth, 64);
    assert.ok(!b.path || !b.path.includes("/Users/"), "本机绝对路径不得进入面板");
    assert.ok(b.label === null || b.label.length <= 241);
    assert.equal(b.live, true);
    assert.equal(b.executing, false);
    const notLive = nativeSubagentsView({ status: "ok", residentCount: 1, executingCount: 0, nodes: [{ id: "c", activity: "running", live: false }] }).nodes[0];
    assert.equal(notLive.live, false);
    assert.equal(notLive.executing, false);
  });
});

describe("availableActions 规则", () => {
  test("running：读操作 + 暂停/补约束/取消，有会话才给 open-session", () => {
    const campaign = normalizeCampaign({
      id: "c-run",
      status: "running",
      supervisor: { sessionId: "sess-1" },
    });
    assert.deepEqual(campaign.actionIds, [
      "view", "view-ledger", "copy-id", "open-session", "pause", "add-constraint", "cancel",
    ]);
    assert.equal(campaign.readOnly, false);
    assert.equal(campaign.availableActions.find((a) => a.id === "cancel").requiresConfirm, true);
    assert.equal(campaign.availableActions.find((a) => a.id === "pause").requiresConfirm, false);
    assert.equal(campaign.availableActions.find((a) => a.id === "pause").kind, "write");
  });

  test("待审批 + 待回答给出 answer/approve/revise/abandon", () => {
    const campaign = normalizeCampaign({
      id: "c-decide",
      status: "running",
      questions: [{ id: "q-1", state: "open", expiresAt: Date.now() + 60_000 }],
      approvals: [{ requestId: "r-1", state: "pending", expiresAt: Date.now() + 60_000 }],
    });
    assert.deepEqual(campaign.actionIds, [
      "view", "view-ledger", "copy-id", "answer", "approve", "revise", "abandon",
      "pause", "add-constraint", "cancel",
    ]);
    assert.equal(campaign.pendingApprovals, 1);
    assert.equal(campaign.openQuestions, 1);
  });

  test("planned/paused/blocked 的动作差异", () => {
    const planned = normalizeCampaign({ id: "p", status: "planned" });
    assert.ok(planned.actionIds.includes("delete"));
    assert.ok(planned.actionIds.includes("pause"));
    assert.ok(!planned.actionIds.includes("resume"));

    const paused = normalizeCampaign({ id: "q", status: "paused" });
    assert.ok(paused.actionIds.includes("resume"));
    assert.ok(paused.actionIds.includes("delete"));

    const blocked = normalizeCampaign({ id: "r", status: "blocked" });
    assert.ok(blocked.actionIds.includes("retry"));
    assert.ok(blocked.actionIds.includes("delete"));

    const awaiting = normalizeCampaign({ id: "s", status: "awaiting-human" });
    assert.ok(awaiting.actionIds.includes("cancel"));
    assert.ok(!awaiting.actionIds.includes("pause"));
    assert.ok(!awaiting.actionIds.includes("delete"));
  });

  test("终态与未知状态都不给写操作", () => {
    const done = normalizeCampaign({ id: "d", status: "completed", pendingApprovals: 9, openQuestions: 9 });
    assert.deepEqual(done.actionIds, ["view", "view-ledger", "copy-id"]);

    const unknown = normalizeCampaign({ id: "u", status: "weird", pendingApprovals: 2, openQuestions: 2 });
    assert.equal(unknown.statusKnown, false);
    assert.deepEqual(unknown.actionIds, ["view", "view-ledger", "copy-id"]);
    assert.equal(unknown.readOnly, true);
  });

  test("singleInterface 字符串也能给 open-session", () => {
    const campaign = normalizeCampaign({ id: "c-si", status: "paused", singleInterface: "sess-9" });
    assert.ok(campaign.actionIds.includes("open-session"));
    assert.ok(campaign.actionIds.includes("resume"));
  });
});

describe("审批/问题明细与注意力口径", () => {
  test("只有计数没有明细时保留 approvalDetailMissing 事实", () => {
    const campaign = normalizeCampaign({ id: "c-sum", status: "running", pendingApprovals: 2 });
    assert.equal(campaign.approvalDetailAvailable, false);
    assert.equal(campaign.approvalDetailMissing, true);
    assert.equal(campaign.pendingApprovals, 2);
  });

  test("有 approvals 明细时以明细重算，过期审批不计", () => {
    const now = 1000;
    const campaign = normalizeCampaign(
      {
        id: "c-detail",
        status: "running",
        pendingApprovals: 99,
        approvals: [
          { requestId: "r-live", state: "pending", expiresAt: now + 60_000 },
          { requestId: "r-dead", state: "pending", expiresAt: now - 1 },
          { requestId: "r-grant", state: "grant", approver: "human" },
        ],
      },
      { now },
    );
    assert.equal(campaign.approvalDetailAvailable, true);
    assert.equal(campaign.pendingApprovals, 1);
    assert.equal(campaign.approvalDetailMissing, false);
    assert.equal(campaign.approvalRequests.length, 2);
    assert.equal(campaign.approvalRequests[0].state, "pending");
    assert.equal(campaign.approvalRequests[1].state, "expired");
    assert.equal(campaign.grants.length, 1);
    assert.equal(campaign.grants[0].state, "granted");
    assert.equal(campaign.grants[0].humanAuthorized, true);
  });

  test("非人类 approver 的 grant 标为 selfDecided", () => {
    const approval = approvalView({ requestId: "r", state: "grant", approver: "agent" });
    assert.equal(approval.state, "selfDecided");
    assert.equal(approval.humanAuthorized, false);
    assert.equal(approval.actionable, false);
  });

  test("同一 requestId 的 granted 请求与 grant 只投影一条历史", () => {
    const request = { requestId: "r-1", state: "granted", approver: "owner:local", approverKind: "human", decidedAt: 10 };
    const grant = { requestId: "r-1", grantId: "r-1", state: "grant", approver: "owner:local", approverKind: "human", grantedAt: 10 };
    const campaign = normalizeCampaign({
      id: "c-dup",
      status: "completed",
      approvalRequests: [request],
      grants: [grant],
    });
    assert.equal(campaign.approvals.length, 1);
    assert.equal(campaign.approvals[0].requestId, "r-1");
    assert.equal(campaign.approvals[0].state, "granted");
    assert.notEqual(campaign.approvals[0].decidedAt, null, "grant 的 grantedAt 回退为 decidedAt");
    assert.notEqual(campaign.approvals[0].requestedAt, null);
  });

  test("终态残留 open 问题投影为已取消，不再显示待回答", () => {
    const campaign = normalizeCampaign({
      id: "c-done",
      status: "completed",
      questions: [{ id: "q-1", state: "open", text: "还继续吗", deferral: true }],
    });
    assert.equal(campaign.openQuestions, 0);
    assert.equal(campaign.questions.length, 1);
    assert.equal(campaign.questions[0].state, "cancelled");
    assert.equal(campaign.questions[0].historical, true);
    assert.match(campaign.questions[0].answer, /任务已结束/);
  });

  test("审批历史与未知状态失败关闭", () => {
    const pending = approvalView({ requestId: "r", state: "pending", expiresAt: Date.now() + 60_000 });
    assert.equal(pending.actionable, true);
    const unknown = approvalView({ requestId: "r", state: "some-future-state" });
    assert.equal(unknown.state, "unknown");
    assert.equal(unknown.actionable, false);
  });

  test("人类 grant 带 approverKind/principal 前缀时不得误标自主决定", () => {
    const panelHuman = approvalView({ requestId: "g1", state: "granted", approver: "human:panel:abc", approverKind: "human" });
    assert.equal(panelHuman.state, "granted");
    assert.equal(panelHuman.humanAuthorized, true);
    const legacyHuman = approvalView({ requestId: "g2", state: "granted", approver: "human" });
    assert.equal(legacyHuman.state, "granted");
    const self = approvalView({ requestId: "g3", state: "granted", approver: "self:supervisor", selfDecided: true });
    assert.equal(self.state, "selfDecided");
    assert.equal(self.humanAuthorized, false);
  });

  test("问题：open 到期不可操作，答案状态保留", () => {
    const expired = questionView({ id: "q", state: "open", expiresAt: 5000 }, { now: 6000 });
    assert.equal(expired.expired, true);
    assert.equal(expired.actionable, false);
    assert.equal(expired.historical, true);

    const open = questionView({ id: "q", state: "open", expiresAt: 7000 }, { now: 6000 });
    assert.equal(open.actionable, true);
    assert.equal(open.expired, false);

    const answered = questionView({ id: "q", state: "answered", answer: "A", answeredBy: "human" });
    assert.equal(answered.stateLabel, "已回答");
    assert.equal(answered.actionable, false);

    const unknown = questionView({ id: "q", state: "mystery" });
    assert.equal(unknown.state, "mystery"); // 未知状态原样保留，便于显示
    assert.equal(unknown.stateLabel, "mystery");
    assert.equal(unknown.actionable, false);

    const blank = questionView({ id: "q" });
    assert.equal(blank.state, "unknown");
    assert.equal(blank.stateLabel, "状态未知");
  });

  test("问题选项归一：对象与字符串都可用", () => {
    const question = questionView({
      id: "q",
      state: "open",
      options: [{ label: "继续", effect: "resume" }, "停止"],
    });
    assert.equal(question.optionViews.length, 2);
    assert.equal(question.optionViews[0].label, "继续");
    assert.equal(question.optionViews[0].effect, "resume");
    assert.equal(question.optionViews[1].value, "停止");
  });

  test("attentionCount 只算 pending approval + open question", () => {
    assert.equal(attentionCount(null), 0);
    assert.equal(attentionCount([]), 0);
    assert.equal(
      attentionCount([
        { id: "a", status: "running", pendingApprovals: 1, openQuestions: 2 },
        { id: "b", status: "completed", pendingApprovals: 5, openQuestions: 5 },
        { id: "c", status: "running", questions: [{ id: "q", state: "open" }] },
      ]),
      4,
    );
    assert.equal(
      attentionCount([{ id: "d", status: "running", questions: [{ id: "q", state: "answered" }] }]),
      0,
    );
    assert.equal(
      attentionCount([
        { id: "e", status: "running", approvals: [{ requestId: "r", state: "pending", expiresAt: Date.now() - 1 }] },
      ]),
      0,
    );
  });
});

describe("campaignList 列表投影", () => {
  const rawList = [
    { id: "c1", status: "running", updatedAt: 300, createdAt: 100, pendingApprovals: 0 },
    { id: "c2", status: "completed", updatedAt: 400, createdAt: 200, pendingApprovals: 5 },
    { id: "c3", status: "blocked", updatedAt: 500, createdAt: 300, pendingApprovals: 2 },
    { id: "c4", status: "cancelled", updatedAt: 600, createdAt: 400 },
    { id: "c5", status: "awaiting-human", updatedAt: 700, createdAt: 500, pendingApprovals: 1 },
  ];

  test("默认 updated 倒序，返回新数组不改输入", () => {
    const before = rawList.map((item) => item.id);
    const list = campaignList(rawList);
    assert.deepEqual(list.map((c) => c.id), ["c5", "c4", "c3", "c2", "c1"]);
    assert.deepEqual(rawList.map((item) => item.id), before);
    assert.notEqual(list, rawList);
  });

  test("active 排除终态，completed 只看完成，attention 只看可操作", () => {
    assert.deepEqual(campaignList(rawList, { filter: "active" }).map((c) => c.id), ["c5", "c3", "c1"]);
    assert.deepEqual(campaignList(rawList, { filter: "completed" }).map((c) => c.id), ["c2"]);
    assert.deepEqual(campaignList(rawList, { filter: "blocked" }).map((c) => c.id), ["c3"]);
    assert.deepEqual(campaignList(rawList, { filter: "attention", sort: "updated" }).map((c) => c.id), ["c5", "c3"]);
    assert.deepEqual(campaignList(rawList, { filter: "awaiting-human" }).map((c) => c.id), ["c5"]);
  });

  test("sort=attention / created，未知 sort 回落到 updated", () => {
    assert.deepEqual(campaignList(rawList, { sort: "attention" }).map((c) => c.id), ["c3", "c5", "c4", "c2", "c1"]);
    assert.deepEqual(campaignList(rawList, { sort: "created" }).map((c) => c.id), ["c5", "c4", "c3", "c2", "c1"]);
    assert.deepEqual(campaignList(rawList, { sort: "nonsense" }).map((c) => c.id), ["c5", "c4", "c3", "c2", "c1"]);
  });

  test("非数组输入返回空列表", () => {
    assert.deepEqual(campaignList(null), []);
    assert.deepEqual(campaignList({}), []);
  });
});

describe("格式化：模型与 token", () => {
  test("formatModel 统一 provider/model，绝不输出 [object Object]", () => {
    assert.equal(formatModel("deepseek/deepseek-v4"), "deepseek/deepseek-v4");
    assert.equal(formatModel("bare-model"), "bare-model");
    assert.equal(formatModel({ provider: "p", model: "m" }), "p/m");
    assert.equal(formatModel({ provider: "p", model: "m", origin: "auto" }), "自动（p/m）");
    assert.equal(formatModel({ provider: "p", model: "m", auto: true }), "自动（p/m）");
    assert.equal(formatModel({ provider: "p", model: "m", label: "[object Object]" }), "p/m");
    assert.equal(formatModel("[object Object]"), "模型未定");
    assert.equal(formatModel({ model: "[object Object]" }), "模型未定");
    assert.equal(formatModel(null), "模型未定");
    assert.equal(formatModel({}), "模型未定");
    assert.equal(formatModel(42), "模型未定");
  });

  test("formatTokens 千分位与非法值", () => {
    assert.equal(formatTokens(0), "0");
    assert.equal(formatTokens(1234), "1,234");
    assert.equal(formatTokens(1234567), "1,234,567");
    assert.equal(formatTokens("250000"), "250,000");
    assert.equal(formatTokens(-1234), "-1,234");
    assert.equal(formatTokens(undefined), "0");
    assert.equal(formatTokens(null), "0");
    assert.equal(formatTokens("abc"), "0");
    assert.equal(formatTokens(NaN), "0");
  });
});

describe("normalizeNode 节点投影", () => {
  test("基础字段与模型归一", () => {
    const node = normalizeNode({
      id: "n1",
      kind: "unit",
      phaseId: "p1",
      title: "节点一",
      status: "running",
      deps: ["n0"],
      verifies: ["u1"],
      model: { provider: "p", model: "m", label: "P/M", tier: 2, roles: ["unit"], origin: "manual" },
      tokens: { input: 10, output: 5 },
      attempts: 2,
      sessionId: "sess",
    });
    assert.equal(node.id, "n1");
    assert.equal(node.title, "节点一");
    assert.equal(node.status, "running");
    assert.deepEqual(node.deps, ["n0"]);
    assert.deepEqual(node.verifies, ["u1"]);
    assert.equal(node.provider, "p");
    assert.equal(node.model.model, "m");
    assert.equal(node.model.tier, 2);
    assert.deepEqual(node.tokens, { input: 10, output: 5 });
    assert.equal(node.attempts, 2);
  });

  test("字符串模型归一，缺模型保守显示", () => {
    const node = normalizeNode({ id: "n2", model: "p/m" });
    assert.equal(node.model.provider, "p");
    assert.equal(node.model.model, "m");
    assert.equal(formatModel(node.model), "p/m");
    assert.equal(node.provider, "p");

    const missing = normalizeNode({ id: "n3", status: "pending" });
    assert.equal(missing.model, null);
    assert.equal(formatModel(missing.model), "模型未定");
  });

  test("artifact 状态归一，未知状态按 missing 失败关闭", () => {
    const node = normalizeNode({
      id: "n4",
      status: "accepted",
      artifacts: [
        { path: "a", status: "ok" },
        { path: "b", status: "stale" },
        { path: "c", status: "content-expired" },
        { path: "d", status: "future-state" },
        { path: "e", status: "changed" },
        "f",
      ],
    });
    assert.deepEqual(node.artifacts.map((a) => a.status), [
      "available", "changed", "contentExpired", "missing", "changed", "missing",
    ]);
    assert.equal(node.artifacts[0].reusable, true);
    assert.equal(node.artifacts[3].reusable, false);
    assert.equal(node.artifacts[3].rawStatus, "future-state");
    assert.equal(node.artifacts[5].path, "f");
  });

  test("result.envelope 中的产物与 stale 参与投影", () => {
    const node = normalizeNode({
      id: "n5",
      status: "accepted",
      envelope: { artifacts: [{ path: "x", status: "available" }] },
    });
    assert.equal(node.artifacts.length, 1);
    assert.equal(node.artifacts[0].status, "available");
    assert.equal(node.stale, false);
  });

  test("accepted 节点给出「当时版本」文案，产物变化补「需复验」", () => {
    const fresh = normalizeNode({ id: "n6", status: "accepted", acceptedRevision: "sha-1" });
    assert.match(fresh.acceptedAtVersion, /当时版本 sha-1 已验收/);
    assert.equal(fresh.stale, false);

    const stale = normalizeNode({
      id: "n7",
      status: "accepted",
      acceptedRevision: "sha-2",
      envelope: { artifacts: [{ path: "a", status: "changed" }] },
    });
    assert.equal(stale.stale, true);
    assert.match(stale.acceptedAtVersion, /当时版本 sha-2 已验收 · 产物已变化，需复验/);

    const legacy = normalizeNode({ id: "n8", status: "accepted", acceptedAt: 123 });
    assert.match(legacy.acceptedAtVersion, /当时版本（未记录） 已验收/);
  });

  test("保留 v3 节点字段与 result 兜底", () => {
    const node = normalizeNode({
      id: "n9",
      status: "failed",
      manualIds: ["m1"],
      manualHash: "h1",
      manualText: "手册正文",
      verification: { acceptedUnitIds: ["u1"], checksOk: true, reasons: [], independent: true },
      audit: { pass: false, missionMissing: true },
      constraintChecks: [{ constraintId: "c1", ok: true, evidenceIds: ["e1"] }],
      durationMs: 1234,
      startedAt: 100,
      endedAt: 1334,
      result: { stopReason: "timeout", summary: "超时", error: "E_TIMEOUT" },
      customField: "keep",
    });
    assert.equal(node.manualText, "手册正文");
    assert.equal(node.manualHash, "h1");
    assert.deepEqual(node.manualIds, ["m1"]);
    assert.equal(node.verification.independent, true);
    assert.equal(node.audit.pass, false);
    assert.equal(node.constraintChecks[0].constraintId, "c1");
    assert.equal(node.constraintChecks[0].ok, true);
    assert.deepEqual(node.constraintChecks[0].evidenceIds, ["e1"]);
    assert.equal(node.durationMs, 1234);
    assert.equal(node.startedAt, 100);
    assert.equal(node.endedAt, 1334);
    assert.equal(node.stopReason, "timeout");
    assert.equal(node.summary, "超时");
    assert.equal(node.error, "E_TIMEOUT");
    assert.equal(node.customField, "keep");
  });
});

describe("groupTopology 分桶", () => {
  function node(id, phaseId, kind = "unit") {
    return { id, phaseId, kind, status: "running" };
  }

  test("按 phase 顺序分桶，kind 兜底与未分组", () => {
    const nodes = [
      node("u1", "p1"), node("u2", "p1"), node("u3", "p1"),
      node("i1", "p2", "integrate"),
      node("v1", "p3", "verify"), node("v2", "p3", "verify"),
      node("a1", "p4", "audit"),
      node("g1", ""),
      node("x1", undefined, "unknown-kind"),
    ];
    const result = groupTopology(nodes);
    assert.deepEqual(result.groups.map((g) => g.key), ["p1", "p2", "p3", "p4", "ungrouped"]);
    assert.deepEqual(result.groups.map((g) => g.count), [4, 1, 2, 1, 1]);
    assert.equal(result.total, nodes.length);
    assert.equal(result.hidden, 0);
    assert.equal(result.truncated, false);
    assert.equal(result.groups.reduce((sum, g) => sum + g.nodes.length, 0), nodes.length);
    assert.equal(result.groups[0].label, "执行");
  });

  test("全局 limit 轮转分配，hidden 显式记录", () => {
    const nodes = [
      node("u1", "p1"), node("u2", "p1"), node("u3", "p1"), node("u4", "p1"), node("u5", "p1"),
      node("i1", "p2", "integrate"),
      node("v1", "p3", "verify"), node("v2", "p3", "verify"),
      node("a1", "p4", "audit"),
      node("x1", undefined, "unknown-kind"),
    ];
    const result = groupTopology(nodes, { limit: 4 });
    assert.equal(result.groups.length, 5);
    assert.equal(result.groups.reduce((sum, g) => sum + g.nodes.length, 0), 4);
    assert.equal(result.hidden, 6);
    assert.equal(result.truncated, true);
    assert.deepEqual(result.groups.map((g) => g.hidden), [4, 0, 1, 0, 1]);
    assert.deepEqual(result.groups.map((g) => g.nodes.length), [1, 1, 1, 1, 0]);
  });

  test("limit=0 与空输入", () => {
    const zero = groupTopology([node("u1", "p1"), node("v1", "p3", "verify")], { limit: 0 });
    assert.deepEqual(zero.groups.map((g) => g.nodes.length), [0, 0]);
    assert.deepEqual(zero.groups.map((g) => g.hidden), [1, 1]);
    assert.equal(zero.truncated, true);

    const empty = groupTopology([]);
    assert.deepEqual(empty.groups, []);
    assert.equal(empty.total, 0);
    assert.equal(empty.truncated, false);
  });
});

describe("filterNodes 筛选视图", () => {
  const nodes = [
    { id: "n1", kind: "unit", phaseId: "p1", status: "running", title: "Alpha node" },
    { id: "n2", kind: "verify", phaseId: "p3", status: "accepted", title: "Beta" },
    { id: "n3", kind: "unit", phaseId: "p1", status: "failed", title: "gamma" },
  ];

  test("无有效条件时 filtered=false", () => {
    const result = filterNodes(nodes);
    assert.equal(result.filtered, false);
    assert.equal(result.total, 3);
    assert.equal(result.matched, 3);
    assert.equal(result.nodes.length, 3);
    assert.equal(result.filter, null);
    assert.equal(filterNodes(nodes, { status: "all" }).filtered, false);
  });

  test("状态/类型/阶段/关键词组合过滤", () => {
    const failed = filterNodes(nodes, "failed");
    assert.equal(failed.filtered, true);
    assert.deepEqual(failed.nodes.map((n) => n.id), ["n3"]);
    assert.deepEqual(failed.filter, { status: ["failed"] });

    const combo = filterNodes(nodes, { status: ["running", "accepted"], kind: "unit" });
    assert.deepEqual(combo.nodes.map((n) => n.id), ["n1"]);

    const phase = filterNodes(nodes, { phase: "p1", status: ["failed"] });
    assert.deepEqual(phase.nodes.map((n) => n.id), ["n3"]);

    const search = filterNodes(nodes, { q: "  BETA " });
    assert.deepEqual(search.nodes.map((n) => n.id), ["n2"]);
    assert.equal(search.filter.q, "beta");
  });

  test("无命中返回空列表但 filtered=true", () => {
    const none = filterNodes(nodes, { status: ["missing"] });
    assert.equal(none.filtered, true);
    assert.equal(none.matched, 0);
    assert.equal(none.total, 3);
    assert.deepEqual(none.nodes, []);
  });
});

describe("纯模块边界", () => {
  test("源码零 import / 零浏览器全局 / 无第三方依赖", () => {
    const source = readFileSync(new URL("../web/panel-model.js", import.meta.url), "utf8");
    const code = source
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .replace(/\/\/[^\n]*/g, "");
    assert.ok(!/^\s*import\s/m.test(code), "panel-model.js 不应有 import 语句");
    for (const pattern of [/\bwindow\b/, /\bdocument\b/, /\bfetch\s*\(/, /\blocalStorage\b/, /\brequire\s*\(/]) {
      assert.ok(!pattern.test(code), `panel-model.js 不应引用 ${pattern}`);
    }
    assert.equal(PANEL_PROJECTION_VERSION, 1);
  });
});

describe("W41 纳管（adoption）与影子子代理观测字段透传", () => {
  const adoption = {
    mode: "attach",
    governedFrom: "2026-12-15T10:00:00.000Z",
    attachedAt: "2026-12-15T09:00:00.000Z",
    evidenceGrade: "attached",
    preAttachUngoverned: true,
    declared: { risk: "r2", writeMode: "partitioned", stage: "S2" },
  };
  const observedSubagents = [
    { subagentId: "subagent-aaaa1111", parentSessionId: "session-root", label: "代码巡检", activity: "running", at: "2026-12-15T10:01:00.000Z" },
    { subagentId: "subagent-bbbb2222", parentSessionId: "session-root", label: "文档校对", activity: "inactive", at: "2026-12-15T09:59:00.000Z" },
  ];

  test("normalizeCampaign 保留 adoption 全部字段（含 declared 与证据等级）", () => {
    const projected = normalizeCampaign({ id: "c-w41", objective: "纳管任务", status: "running", adoption });
    assert.deepEqual(projected.adoption, adoption);
    assert.deepEqual(projected.adoption.declared, { risk: "r2", writeMode: "partitioned", stage: "S2" });
    assert.equal(projected.adoption.preAttachUngoverned, true);

    for (const [mode, grade, pre] of [["evidence", "evidence-only", true], ["run", "governed", false]]) {
      const other = normalizeCampaign({
        id: "c-w41-" + mode,
        adoption: { mode, governedFrom: null, attachedAt: null, evidenceGrade: grade, preAttachUngoverned: pre, declared: { risk: null, writeMode: null, stage: null } },
      });
      assert.equal(other.adoption.mode, mode);
      assert.equal(other.adoption.evidenceGrade, grade);
      assert.equal(other.adoption.preAttachUngoverned, pre);
    }
  });

  test("normalizeCampaign 保留 observedSubagents 明细（不丢 running/inactive 与 at）", () => {
    const projected = normalizeCampaign({ id: "c-w41-shadow", status: "running", observedSubagents });
    assert.deepEqual(projected.observedSubagents, observedSubagents);
    assert.equal(projected.observedSubagents.length, 2);
    assert.equal(projected.observedSubagents[0].activity, "running");
    assert.equal(projected.observedSubagents[1].activity, "inactive");
    assert.notEqual(projected.observedSubagents, observedSubagents, "应返回浅拷贝，不直接暴露入参数组");
    assert.notEqual(projected.observedSubagents[0], observedSubagents[0], "数组项也应浅拷贝");
  });

  test("旧数据缺 adoption/observedSubagents 时给安全默认值，不推断、不报错", () => {
    const legacy = normalizeCampaign({ id: "c-w41-legacy", objective: "旧任务", status: "running" });
    assert.equal(legacy.adoption, null);
    assert.deepEqual(legacy.observedSubagents, []);

    for (const bad of [null, undefined, "attach", [], ["x"], true]) {
      const projected = normalizeCampaign({ id: "c-w41-bad", status: "running", adoption: bad, observedSubagents: bad });
      assert.equal(projected.adoption, null, "非对象 adoption 归一为 null：" + JSON.stringify(bad));
      assert.deepEqual(projected.observedSubagents, [], "非法 observedSubagents 归一为 []：" + JSON.stringify(bad));
    }
    assert.equal(normalizeCampaign({ id: "c-w41-null", adoption: 42, observedSubagents: null }).adoption, null);
    assert.equal(normalizeCampaign({ id: "c-w41-null", adoption: 42, observedSubagents: null }).observedSubagents.length, 0);
  });

  test("observedSubagents 兼容旧形状：对象 items 包裹与纯数字 summary 数量", () => {
    const wrapped = normalizeCampaign({ id: "c-w41-wrap", observedSubagents: { items: observedSubagents } });
    assert.deepEqual(wrapped.observedSubagents, observedSubagents);
    const counted = normalizeCampaign({ id: "c-w41-count", observedSubagents: 3 });
    assert.equal(counted.observedSubagents, 3);
    assert.equal(normalizeCampaign({ id: "c-w41-count-bad", observedSubagents: -2 }).observedSubagents, 0);
  });

  test("normalizeNode 透传 sessionMode=native 与节点级 adoption", () => {
    const nodeAdoption = { mode: "attach", governedFrom: "2026-12-15T10:00:00.000Z", evidenceGrade: "attached" };
    const nativeNode = normalizeNode({ id: "u-w41", kind: "unit", title: "原生节点", status: "running", sessionMode: "native", adoption: nodeAdoption });
    assert.equal(nativeNode.sessionMode, "native");
    assert.deepEqual(nativeNode.adoption, nodeAdoption);

    const adoptedOnly = normalizeNode({ id: "u-w41-b", status: "queued", sessionMode: "session", adoption: { mode: "evidence", evidenceGrade: "evidence-only" } });
    assert.equal(adoptedOnly.sessionMode, "session");
    assert.equal(adoptedOnly.adoption.mode, "evidence");

    const legacyNode = normalizeNode({ id: "u-w41-legacy", status: "pending", sessionMode: "subagent" });
    assert.equal(legacyNode.sessionMode, "subagent");
    assert.equal(legacyNode.adoption, null);
    assert.equal(normalizeNode({ id: "u-w41-bad", adoption: "native" }).adoption, null);
  });
});

describe("0015 W60：项目负责人占用行 occupancyView（纯格式化）", () => {
  const full = (patch) => ({
    state: "busy",
    busyForMs: 185000,
    busyMsToday: 600000,
    nudgesToday: 2,
    busySince: "2026-12-17T02:00:00.000Z",
    thresholdMs: 300000,
    sampleIntervalMs: 60000,
    lastSampleAt: "2026-12-17T03:18:00.000Z",
    ...patch,
  });

  test("occupancy 缺失 / null / 非对象 → null（旧服务端整行不渲染）", () => {
    for (const bad of [undefined, null, "busy", 42, true, [], ["busy"]]) {
      assert.equal(occupancyView(bad), null, "非投影对象应返回 null：" + JSON.stringify(bad));
    }
    // 空对象是「字段在但没值」：W63 起给中性空文案并标 available:false（面板据此整行隐藏），不崩。
    const empty = occupancyView({});
    assert.equal(empty.text, "");
    assert.equal(empty.available, false);
    assert.equal(empty.state, "unknown");
    assert.doesNotMatch(empty.text, /未知/);
  });

  test("busy：执行中约 X 分钟 · 本次运行忙 Y 分钟 · 提醒 N 次（60s 采样估算），分钟向下取整", () => {
    const view = occupancyView(full());
    assert.equal(view.state, "busy");
    assert.equal(view.available, true);
    // busyForMs=185000 → 3 分钟（向下取整，不四舍五入成 3 或 4 的边界）；busyMsToday=600000 → 10 分钟；提醒 2 次。
    assert.equal(view.text, "占用：执行中约 3 分钟 · 本次运行忙 10 分钟 · 提醒 2 次（60s 采样估算）");
    assert.equal(view.busyForMinutes, 3);
    assert.equal(view.busyMinutes, 10);
    assert.equal(view.nudges, 2);
    assert.equal(view.sampleSeconds, 60);
    assert.doesNotMatch(view.text, /今日/);
  });

  test("busy 分钟边界：不足 1 分钟显示 0；59.9s→0、刚好 60s→1；提醒取整数", () => {
    const under = occupancyView(full({ busyForMs: 59999, busyMsToday: 59999, nudgesToday: 0 }));
    assert.equal(under.text, "占用：执行中约 0 分钟 · 本次运行忙 0 分钟 · 提醒 0 次（60s 采样估算）");
    const exact = occupancyView(full({ busyForMs: 60000, busyMsToday: 119999, nudgesToday: 12 }));
    assert.equal(exact.text, "占用：执行中约 1 分钟 · 本次运行忙 1 分钟 · 提醒 12 次（60s 采样估算）");
  });

  test("busy 采样间隔文案取 sampleIntervalMs；缺失/非法回落 60s", () => {
    assert.match(occupancyView(full({ sampleIntervalMs: 30000 })).text, /（30s 采样估算）$/);
    assert.match(occupancyView(full({ sampleIntervalMs: 1500 })).text, /（1.5s 采样估算）$/);
    assert.match(occupancyView(full({ sampleIntervalMs: null })).text, /（60s 采样估算）$/);
    assert.match(occupancyView(full({ sampleIntervalMs: 0 })).text, /（60s 采样估算）$/);
    assert.match(occupancyView(full({ sampleIntervalMs: "bad" })).text, /（60s 采样估算）$/);
    assert.match(occupancyView(full({ sampleIntervalMs: undefined })).text, /（60s 采样估算）$/);
  });

  test("idle：占用：空闲 · 本次运行忙 Y 分钟 · 提醒 N 次（不带采样括号）", () => {
    const view = occupancyView(full({ state: "idle", busyForMs: null, busyMsToday: 125000, nudgesToday: 1 }));
    assert.equal(view.state, "idle");
    assert.equal(view.available, true);
    assert.equal(view.text, "占用：空闲 · 本次运行忙 2 分钟 · 提醒 1 次");
    assert.equal(view.busyForMinutes, null);
    assert.equal(view.busyMinutes, 2);
    assert.equal(view.nudges, 1);
    assert.doesNotMatch(view.text, /采样|今日|执行中/);
  });

  test("W63：unknown/unavailable 不再产出「未知」文案，text 为空串且 available:false；缺失/非法 state 同样不崩", () => {
    const unknown = occupancyView(full({ state: "unknown", busyForMs: null }));
    assert.equal(unknown.state, "unknown");
    assert.equal(unknown.text, "");
    assert.equal(unknown.available, false);
    const unavailable = occupancyView(full({ state: "unavailable", busyForMs: null }));
    assert.equal(unavailable.state, "unavailable");
    assert.equal(unavailable.text, "");
    assert.equal(unavailable.available, false);
    for (const bad of [full({ state: undefined }), full({ state: "weird" }), full({ state: "" }), { state: "unknown" }, {}]) {
      const view = occupancyView(bad);
      assert.equal(view.text, "", "无数据时不得编造或裸显「未知」");
      assert.equal(view.available, false);
      assert.equal(view.busyForMinutes, null);
      assert.equal(view.nudges, null);
      assert.doesNotMatch(String(view.text), /未知/);
      assert.equal(view.state === "unknown" || view.state === "unavailable", true);
    }
  });

  test("畸形/负数/非数字字段按 0 兜底，不出现 NaN / undefined", () => {
    for (const patch of [
      { busyForMs: null, busyMsToday: null, nudgesToday: null, sampleIntervalMs: null },
      { busyForMs: "bad", busyMsToday: -5, nudgesToday: "x", sampleIntervalMs: -1 },
      { busyForMs: NaN, busyMsToday: Infinity, nudgesToday: 1.9, sampleIntervalMs: Infinity },
    ]) {
      const view = occupancyView(full(patch));
      assert.equal(view.state, "busy");
      assert.doesNotMatch(view.text, /NaN|undefined|Infinity/);
      assert.match(view.text, /^占用：执行中约 \d+ 分钟 · 本次运行忙 \d+ 分钟 · 提醒 \d+ 次（60s 采样估算）$/);
    }
    const idle = occupancyView({ state: "idle" });
    assert.equal(idle.text, "占用：空闲 · 本次运行忙 0 分钟 · 提醒 0 次");
  });
});

describe("0015 B3：campaign 派工 chip dispatchChipView（纯格式化）", () => {
  const dispatch = (patch) => ({ concurrency: 4, maxParallel: 6, effectiveK: 8, verificationMode: "independent", ...patch });

  test("三种 verificationMode 标签：independent→独立、lead-self→自验、unspecified→未指定", () => {
    const ind = dispatchChipView(dispatch());
    assert.equal(ind.text, "派工：并发 4（上限 6）· 验收 独立");
    assert.equal(ind.label, "独立");
    assert.equal(ind.verificationMode, "independent");
    assert.deepEqual([ind.concurrency, ind.maxParallel], [4, 6]);

    const lead = dispatchChipView(dispatch({ verificationMode: "lead-self", concurrency: 2, maxParallel: 2 }));
    assert.equal(lead.text, "派工：并发 2（上限 2）· 验收 自验");
    assert.equal(lead.label, "自验");

    const unspec = dispatchChipView(dispatch({ verificationMode: "unspecified", concurrency: 3, maxParallel: 5 }));
    assert.equal(unspec.text, "派工：并发 3（上限 5）· 验收 未指定");
    assert.equal(unspec.label, "未指定");
  });

  test("dispatch 缺失 / null / 非对象 → null（整枚不渲染）", () => {
    for (const bad of [undefined, null, "independent", 4, true, []]) {
      assert.equal(dispatchChipView(bad), null, "非对象应返回 null：" + JSON.stringify(bad));
    }
  });

  test("concurrency 或 verificationMode 任一为 null/缺失 → null；maxParallel/effectiveK 缺失不影响", () => {
    for (const bad of [
      dispatch({ concurrency: null }),
      dispatch({ concurrency: undefined }),
      dispatch({ concurrency: "" }),
      dispatch({ concurrency: "bad" }),
      dispatch({ verificationMode: null, concurrency: null }),
      dispatch({ verificationMode: undefined }),
      dispatch({ verificationMode: null }),
      dispatch({ verificationMode: "" }),
      dispatch({ verificationMode: "  " }),
    ]) {
      assert.equal(dispatchChipView(bad), null, "应整枚不渲染：" + JSON.stringify(bad));
    }
    const noMax = dispatchChipView({ concurrency: 1, effectiveK: 4, verificationMode: "unspecified" });
    assert.ok(noMax);
    assert.equal(noMax.maxParallel, null);
    assert.equal(noMax.text, "派工：并发 1 · 验收 未指定");
    assert.doesNotMatch(noMax.text, /上限/);
    assert.equal(dispatchChipView({ concurrency: 2, verificationMode: "lead-self" }).text, "派工：并发 2 · 验收 自验");
  });

  test("maxParallel 为 null 时省略「（上限 …）」而不是整枚消失；0 仍如实展示", () => {
    const omitted = dispatchChipView(dispatch({ maxParallel: null }));
    assert.equal(omitted.text, "派工：并发 4 · 验收 独立");
    assert.equal(omitted.maxParallel, null);
    const zero = dispatchChipView(dispatch({ maxParallel: 0 }));
    assert.equal(zero.text, "派工：并发 4（上限 0）· 验收 独立");
    assert.equal(zero.maxParallel, 0);
  });

  test("数字字段不做猜测：缺失 effectiveK 不渲染进文案，未登记 mode 原样展示不伪造", () => {
    const noK = dispatchChipView({ concurrency: 5, maxParallel: 7, verificationMode: "independent" });
    assert.equal(noK.text, "派工：并发 5（上限 7）· 验收 独立");
    assert.doesNotMatch(noK.text, /effectiveK|8/);
    const unknownMode = dispatchChipView(dispatch({ verificationMode: "cross-team" }));
    assert.equal(unknownMode.label, "cross-team");
    assert.equal(unknownMode.text, "派工：并发 4（上限 6）· 验收 cross-team");
  });
});

describe("0015 D：经营口径块 economyBlockView（纯格式化）", () => {
  const TITLE = "经营口径（全库累计·节点 token，不含项目负责人/规划会话）";
  const economy = (patch) => ({
    version: 1,
    acceptance: { accepted: 4, rejected: 0, cancelled: 1, settled: 5 },
    tokens: { accepted: 4000, cancelled: 500, all: 10000 },
    tokensPerAccepted: { tokens: 4000, accepted: 4 },
    cancelledTokenShare: { cancelled: 500, total: 10000 },
    ...patch,
  });
  const lineOf = (view, key) => view.rows.find((row) => row.key === key);

  test("economy 缺失 / null / 非对象（含数组）→ null（整块不渲染）", () => {
    for (const bad of [undefined, null, "economy", 42, true, [], [1]]) {
      assert.equal(economyBlockView(bad), null, "非投影对象应返回 null：" + JSON.stringify(bad));
    }
  });

  test("标题与四行文案：全验收率、每全验收单 token、cancelled token 占比（含 cancelled 单数）、样本量", () => {
    const view = economyBlockView(economy());
    assert.equal(view.title, TITLE);
    assert.equal(view.version, 1);
    assert.equal(view.rows.length, 4);
    assert.deepEqual(view.lines, [
      "全验收率：4/5 = 80.0%",
      "每全验收单 token：1000（4000/4）",
      "cancelled token 占比：500/10000 = 5.0% · cancelled 单 1 个",
      "样本量：已结算 5 单",
    ]);
    assert.equal(lineOf(view, "acceptance-rate").text, "全验收率：4/5 = 80.0%");
    assert.equal(lineOf(view, "tokens-per-accepted").value, "1000");
    const share = lineOf(view, "cancelled-share");
    assert.equal(share.cancelledCount, 1);
    assert.equal(share.value, "500/10000 = 5.0%");
    assert.equal(view.sampleHint, "ok");
    for (const line of view.lines) assert.doesNotMatch(line, /今日/);
  });

  test("全验收率分母为 0 → 「全验收率：—」；百分比一位小数", () => {
    const zero = economyBlockView(economy({
      acceptance: { accepted: 0, rejected: 0, cancelled: 0, settled: 0 },
      tokens: { accepted: 0, cancelled: 0, all: 0 },
      tokensPerAccepted: { tokens: 0, accepted: 0 },
      cancelledTokenShare: { cancelled: 0, total: 0 },
    }));
    assert.equal(lineOf(zero, "acceptance-rate").text, "全验收率：—");
    assert.equal(lineOf(zero, "acceptance-rate").value, "—");
    assert.equal(zero.sampleHint, "none");
    assert.equal(lineOf(zero, "sample").text, "样本量：无验收单");
    assert.equal(zero.sampleText, "样本量：无验收单");

    const thirds = economyBlockView(economy({
      acceptance: { accepted: 2, rejected: 0, cancelled: 1, settled: 3 },
      tokensPerAccepted: { tokens: 1000, accepted: 2 },
      cancelledTokenShare: { cancelled: 100, total: 300 },
      tokens: { accepted: 1000, cancelled: 100, all: 300 },
    }));
    assert.equal(lineOf(thirds, "acceptance-rate").text, "全验收率：2/3 = 66.7%");
    assert.equal(lineOf(thirds, "cancelled-share").text, "cancelled token 占比：100/300 = 33.3% · cancelled 单 1 个");
    assert.equal(thirds.sampleHint, "small");
    assert.equal(lineOf(thirds, "sample").text, "样本量：样本小");
    assert.match(thirds.sampleText, /样本小/);
  });

  test("每全验收单 token 分母为 0 → 「—」（accepted=0 即使有 rejected/cancelled）", () => {
    const view = economyBlockView(economy({
      acceptance: { accepted: 0, rejected: 1, cancelled: 1, settled: 2 },
      tokens: { accepted: 0, cancelled: 800, all: 1200 },
      tokensPerAccepted: { tokens: 0, accepted: 0 },
      cancelledTokenShare: { cancelled: 800, total: 1200 },
    }));
    assert.equal(lineOf(view, "acceptance-rate").text, "全验收率：0/2 = 0.0%");
    assert.equal(lineOf(view, "tokens-per-accepted").text, "每全验收单 token：—");
    assert.equal(lineOf(view, "tokens-per-accepted").value, "—");
    assert.equal(lineOf(view, "cancelled-share").text, "cancelled token 占比：800/1200 = 66.7% · cancelled 单 1 个");
    assert.equal(view.sampleHint, "small");
    assert.match(lineOf(view, "sample").text, /样本小/);
  });

  test("cancelled token 占比分母为 0 → 「—」，但 cancelled 单数仍列出", () => {
    const view = economyBlockView(economy({
      acceptance: { accepted: 0, rejected: 0, cancelled: 1, settled: 1 },
      tokens: { accepted: 0, cancelled: 0, all: 0 },
      tokensPerAccepted: { tokens: 0, accepted: 0 },
      cancelledTokenShare: { cancelled: 0, total: 0 },
    }));
    const share = lineOf(view, "cancelled-share");
    assert.equal(share.value, "—");
    assert.equal(share.cancelledCount, 1);
    assert.equal(share.text, "cancelled token 占比：— · cancelled 单 1 个");
    assert.equal(lineOf(view, "tokens-per-accepted").text, "每全验收单 token：—");
    assert.equal(view.sampleHint, "small");
  });

  test("样本量提示边界：settled 1~4 → 样本小；0 → 无验收单；5+ → 不写样本小", () => {
    for (const settled of [1, 2, 3, 4]) {
      const view = economyBlockView(economy({
        acceptance: { accepted: settled, rejected: 0, cancelled: 0, settled },
        tokensPerAccepted: { tokens: 100 * settled, accepted: settled },
      }));
      assert.equal(view.sampleHint, "small", "settled=" + settled);
      // settled<5：样本量行只写「样本小」，不附其它说明。
      assert.equal(lineOf(view, "sample").text, "样本量：样本小");
      assert.equal(view.sampleText, "样本量：样本小");
    }
    for (const settled of [5, 6, 100]) {
      const view = economyBlockView(economy({
        acceptance: { accepted: settled, rejected: 0, cancelled: 0, settled },
        tokensPerAccepted: { tokens: 100 * settled, accepted: settled },
      }));
      assert.equal(view.sampleHint, "ok", "settled=" + settled);
      assert.doesNotMatch(lineOf(view, "sample").text, /样本小|无验收单/);
      assert.match(lineOf(view, "sample").text, new RegExp("已结算 " + settled + " 单"));
    }
    assert.equal(economyBlockView(economy({
      acceptance: { accepted: 0, rejected: 0, cancelled: 0, settled: 0 },
    })).sampleHint, "none");
  });

  test("只有纯文本字段（无 tone/告警色）；嵌套字段缺失按 0 兜底不抛错", () => {
    const view = economyBlockView({ version: 1 });
    assert.ok(view);
    assert.deepEqual(view.lines, [
      "全验收率：—",
      "每全验收单 token：—",
      "cancelled token 占比：— · cancelled 单 0 个",
      "样本量：无验收单",
    ]);
    for (const row of view.rows) {
      assert.equal(row.tone, undefined);
      assert.equal(row.warn, undefined);
      assert.equal(typeof row.text, "string");
    }
    assert.equal(view.tone, undefined);
    assert.equal(view.warn, undefined);

    const weird = economyBlockView({
      version: 1,
      acceptance: { accepted: "bad", rejected: -3, cancelled: null, settled: 0 },
      tokens: "oops",
      tokensPerAccepted: { tokens: null, accepted: null },
      cancelledTokenShare: { cancelled: NaN, total: undefined },
    });
    assert.equal(lineOf(weird, "acceptance-rate").text, "全验收率：—");
    assert.equal(lineOf(weird, "tokens-per-accepted").text, "每全验收单 token：—");
    assert.equal(lineOf(weird, "cancelled-share").text, "cancelled token 占比：— · cancelled 单 0 个");
    assert.equal(lineOf(weird, "sample").text, "样本量：无验收单");
  });

  test("tokensPerAccepted.accepted 缺失时回落 acceptance.accepted；显式为 0 则显示「—」", () => {
    const fallbackDen = economyBlockView(economy({
      tokensPerAccepted: { tokens: 800, accepted: null },
    }));
    assert.equal(lineOf(fallbackDen, "tokens-per-accepted").text, "每全验收单 token：200（800/4）");
    const zeroDen = economyBlockView(economy({
      tokensPerAccepted: { tokens: 800, accepted: 0 },
    }));
    assert.equal(lineOf(zeroDen, "tokens-per-accepted").text, "每全验收单 token：—");
  });
});

// ---------------------------------------------------------------------------
// 0013 / W61：项目负责人组织视图（projectOwnerOrgView）、任务/末端筛选、离职记录、短名
// 夹具全部为合成数据（/work/a、/work/b 等），不含真实路径或会话。
// ---------------------------------------------------------------------------

const W61_TS = (minute) => `2026-12-17T03:${String(minute).padStart(2, "0")}:00.000Z`;
const W61_SESSION_A = "session-75efa000000a";

describe("W61 projectOwnerCampaigns 归属与排序", () => {
  const projectOwner = { projectOwnerId: "projectOwner_a", sessionId: W61_SESSION_A, workspaceId: "ws-a" };
  const base = (id, patch = {}) => ({ id, objective: id, status: "running", updatedAt: W61_TS(5), ...patch });

  test("非法输入返回 []，不抛错；非法元素跳过", () => {
    for (const badProjectOwner of [null, undefined, W61_SESSION_A, [], {}, { sessionId: "   " }]) {
      assert.deepEqual(projectOwnerCampaigns(badProjectOwner, [base("c1", { supervisor: { sessionId: projectOwner.sessionId } })]), []);
    }
    for (const badList of [null, undefined, "campaigns", 42, {}, true]) {
      assert.deepEqual(projectOwnerCampaigns(projectOwner, badList), []);
    }
    const got = projectOwnerCampaigns(projectOwner, [null, "x", 42, [], base("c1", { supervisor: { sessionId: projectOwner.sessionId } })]);
    assert.deepEqual(got.map((c) => c.id), ["c1"]);
  });

  test("归属匹配：supervisor 优先；无 supervisor 时 projectOwner/owner/singleInterface 任一命中（对象或裸字符串）", () => {
    const list = [
      base("sup", { supervisor: { sessionId: projectOwner.sessionId } }),
      base("via-projectOwner", { projectOwner: { sessionId: projectOwner.sessionId } }),
      base("via-owner-obj", { owner: { sessionId: projectOwner.sessionId } }),
      base("via-owner-str", { owner: projectOwner.sessionId }),
      base("via-single-obj", { singleInterface: { sessionId: projectOwner.sessionId } }),
      base("via-single-str", { singleInterface: projectOwner.sessionId }),
      base("sup-other-wins", {
        supervisor: { sessionId: "session-other00001" },
        projectOwner: { sessionId: projectOwner.sessionId },
        owner: { sessionId: projectOwner.sessionId },
        singleInterface: { sessionId: projectOwner.sessionId },
      }),
      base("other", { supervisor: { sessionId: "session-other00001" } }),
      base("no-session", { owner: { name: "human" } }),
    ];
    const got = projectOwnerCampaigns(projectOwner, list).map((c) => c.id).sort();
    assert.deepEqual(got, ["sup", "via-owner-obj", "via-owner-str", "via-projectOwner", "via-single-obj", "via-single-str"]);
  });

  test("按 updatedAt 降序，null/畸形/缺失排后，同时间按 id 稳定；不修改入参且兼容已 normalize 与 entry 包装", () => {
    const list = [
      base("b-null", { updatedAt: null, supervisor: { sessionId: projectOwner.sessionId } }),
      base("c-bad", { updatedAt: "not-a-date", supervisor: { sessionId: projectOwner.sessionId } }),
      base("d-old", { updatedAt: W61_TS(1), supervisor: { sessionId: projectOwner.sessionId } }),
      base("e-new", { updatedAt: W61_TS(9), supervisor: { sessionId: projectOwner.sessionId } }),
      base("a-tie", { updatedAt: W61_TS(9), supervisor: { sessionId: projectOwner.sessionId } }),
      base("f-missing", { updatedAt: undefined, supervisor: { sessionId: projectOwner.sessionId } }),
    ];
    const before = JSON.stringify(list);
    const got = projectOwnerCampaigns(projectOwner, list);
    assert.deepEqual(got.map((c) => c.id), ["a-tie", "e-new", "d-old", "b-null", "c-bad", "f-missing"]);
    assert.equal(JSON.stringify(list), before);
    // 返回投影后的新对象，原对象不被加字段
    assert.notEqual(got[0], list[4]);
    assert.equal(list[4].projectionVersion, undefined);
    // 已 normalize 的输入同样适用
    const normalized = list.map((raw) => normalizeCampaign(raw));
    assert.deepEqual(projectOwnerCampaigns(projectOwner, normalized).map((c) => c.id), got.map((c) => c.id));
    // 传 projectOwnerOrgView entry 包装也兼容
    const entry = { key: "/work/a", sessionId: projectOwner.sessionId, primary: { sessionId: projectOwner.sessionId } };
    assert.deepEqual(projectOwnerCampaigns(entry, list).map((c) => c.id), got.map((c) => c.id));
  });
});

describe("W61 projectOwnerOrgView 组织树投影", () => {
  const projectOwnerA = {
    projectOwnerId: "projectOwner_a",
    sessionId: W61_SESSION_A,
    name: "甲项目负责人",
    state: "active",
    objective: "把 A 做好",
    lastProgressAt: W61_TS(9),
    occupancy: { state: "busy", busyForMs: 185000, busyMsToday: 600000, nudgesToday: 1, sampleIntervalMs: 60000 },
  };
  const projectOwnerB = { projectOwnerId: "projectOwner_b", sessionId: "session-3d550000000b", name: "乙项目负责人", state: "active" };
  const roster = () => ({
    version: 1,
    epoch: 3,
    seq: 10,
    counters: {},
    workspaces: [
      {
        workspaceId: "ws-a",
        workspacePath: "/work/a",
        primary: { ...projectOwnerA, occupancy: { ...projectOwnerA.occupancy } },
        tempCandidates: [{ sessionId: "temp-live-a", name: "临时甲" }],
        ended: [],
      },
      {
        workspaceId: "ws-b",
        workspacePath: "/work/b",
        primary: { ...projectOwnerB },
        tempCandidates: [],
        ended: [],
      },
      {
        workspaceId: "ws-c",
        workspacePath: "/work/c",
        primary: { projectOwnerId: "projectOwner_old_c", sessionId: "session-revokedc", state: "revoked" },
        tempCandidates: [],
        ended: [],
      },
      { workspaceId: "ws-d", workspacePath: "/work/d", primary: null, tempCandidates: [{ sessionId: "temp-d1" }], ended: [] },
      { workspaceId: "ws-e", workspacePath: "/work/e", primary: { projectOwnerId: "projectOwner_empty", sessionId: "   ", state: "active" }, tempCandidates: [], ended: [] },
    ],
  });
  const c = (id, patch = {}) => ({
    id,
    objective: `目标 ${id}`,
    status: "running",
    workspace: "/work/a",
    workspaceId: "ws-a",
    topology: "dynamicDAG",
    updatedAt: W61_TS(5),
    createdAt: W61_TS(0),
    blockedReason: null,
    ...patch,
  });
  const supA = { supervisor: { sessionId: W61_SESSION_A } };
  const buildCampaigns = () => [
    c("a-active1", { ...supA, status: "running", updatedAt: W61_TS(5), nodes: 3 }),
    c("a-blocked", { ...supA, status: "blocked", updatedAt: W61_TS(15), nodes: [{}, {}], blockedReason: "等待确认" }),
    c("a-completed1", { ...supA, status: "completed", updatedAt: W61_TS(11), nodes: 1 }),
    c("a-completed2", { ...supA, status: "completed", updatedAt: W61_TS(12), nodes: [{}] }),
    c("a-completed3", { ...supA, status: "completed", updatedAt: W61_TS(13), nodes: 0 }),
    c("a-completed4", { ...supA, status: "completed", updatedAt: W61_TS(14) }),
    c("a-cancelled", { ...supA, status: "cancelled", updatedAt: W61_TS(4), nodes: 2 }),
    c("a-failed", { ...supA, status: "failed", updatedAt: W61_TS(3), nodes: [{}, {}, {}, {}] }),
    c("temp-task", { supervisor: { sessionId: "temp-live-a" }, status: "running", updatedAt: W61_TS(16) }),
    c("legacy1-a", { supervisor: { sessionId: "session-oldProjectOwner01" }, status: "completed", updatedAt: W61_TS(2), nodes: 1 }),
    c("legacy1-b", { supervisor: { sessionId: "session-oldProjectOwner01" }, status: "cancelled", updatedAt: W61_TS(7), nodes: [{}, {}] }),
    c("legacy2-a", { projectOwner: { sessionId: "session-oldProjectOwner02" }, status: "completed", updatedAt: W61_TS(9), nodes: 5, workspace: "/work/b", workspaceId: "ws-b" }),
    c("unassigned1", { supervisor: null, status: "running", updatedAt: W61_TS(6) }),
    c("unassigned2", { supervisor: {}, projectOwner: null, owner: null, singleInterface: "", status: "blocked", updatedAt: W61_TS(20) }),
  ];

  test("仅 active primary 进 projectOwners（保持名册顺序）；无任务项目负责人仍在且全 0；字段完整", () => {
    const org = projectOwnerOrgView(roster(), buildCampaigns());
    assert.equal(org.projectOwners.length, 2);
    assert.deepEqual(org.projectOwners.map((e) => e.sessionId), [W61_SESSION_A, projectOwnerB.sessionId]);
    assert.deepEqual(org.projectOwners.map((e) => e.key), ["/work/a", "/work/b"]);
    const a = org.projectOwners[0];
    assert.equal(a.workspacePath, "/work/a");
    assert.equal(a.workspaceId, "ws-a");
    assert.equal(a.projectOwnerId, "projectOwner_a");
    assert.equal(a.sessionId, W61_SESSION_A);
    assert.equal(a.name, "甲项目负责人");
    assert.deepEqual(a.occupancy, projectOwnerA.occupancy);
    assert.equal(a.objective, "把 A 做好");
    assert.equal(a.primary.state, "active");
    assert.equal(a.primary.sessionId, W61_SESSION_A);
    assert.equal(a.lastProgressAt, W61_TS(9));
    const b = org.projectOwners[1];
    assert.equal(b.name, "乙项目负责人");
    assert.equal(b.occupancy, null);
    assert.equal(b.objective, null);
    assert.deepEqual(b.tasks, []);
    assert.deepEqual(b.active, []);
    assert.deepEqual(b.ended, []);
    assert.deepEqual(b.recentEnded, []);
    assert.equal(b.moreEnded, 0);
    assert.deepEqual(b.stats, { total: 0, open: 0, blocked: 0, completed: 0, cancelled: 0, other: 0, nodes: 0 });
    // 非 active / 空 sessionId / primary=null 的工作区不进 projectOwners
    assert.equal(org.projectOwners.some((e) => ["ws-c", "ws-d", "ws-e"].includes(e.workspaceId)), false);
  });

  test("统计与分桶：open=非终态含 blocked、blocked 单列、completed/cancelled/other、nodes 数字或数组；recentEnded 前 3 与 moreEnded", () => {
    const a = projectOwnerOrgView(roster(), buildCampaigns()).projectOwners[0];
    assert.deepEqual(a.tasks.map((t) => t.id), [
      "a-blocked", "a-completed4", "a-completed3", "a-completed2", "a-completed1", "a-active1", "a-cancelled", "a-failed",
    ]);
    assert.deepEqual(a.stats, { total: 8, open: 2, blocked: 1, completed: 4, cancelled: 1, other: 1, nodes: 13 });
    assert.deepEqual(a.active.map((t) => t.id), ["a-blocked", "a-active1"]);
    assert.deepEqual(a.ended.map((t) => t.id), ["a-completed4", "a-completed3", "a-completed2", "a-completed1", "a-cancelled", "a-failed"]);
    assert.deepEqual(a.recentEnded.map((t) => t.id), ["a-completed4", "a-completed3", "a-completed2"]);
    assert.equal(a.moreEnded, 3);
    assert.equal(a.stats.total, a.stats.open + a.stats.completed + a.stats.cancelled + a.stats.other);
  });

  test("unassigned 只收无任何会话线索的任务；temp 不进 legacy；终态归属任务进 ended 不进 legacy；legacy 按会话分组", () => {
    const org = projectOwnerOrgView(roster(), buildCampaigns());
    assert.deepEqual(org.unassigned.map((t) => t.id), ["unassigned2", "unassigned1"]);
    assert.deepEqual(org.legacy.map((g) => g.sessionId), ["session-oldProjectOwner02", "session-oldProjectOwner01"]);
    const [old2, old1] = org.legacy;
    assert.equal(old2.short, shortSessionId("session-oldProjectOwner02"));
    assert.equal(old2.short.length, 13);
    assert.equal(old2.label, undefined);
    assert.deepEqual(old2.tasks.map((t) => t.id), ["legacy2-a"]);
    assert.deepEqual(old2.stats, { total: 1, open: 0, blocked: 0, completed: 1, cancelled: 0, other: 0, nodes: 5 });
    assert.deepEqual(old2.workspaces, ["/work/b"]);
    assert.equal(old2.latestAt, W61_TS(9));
    assert.deepEqual(old1.tasks.map((t) => t.id), ["legacy1-b", "legacy1-a"]);
    assert.deepEqual(old1.stats, { total: 2, open: 0, blocked: 0, completed: 1, cancelled: 1, other: 0, nodes: 3 });
    assert.deepEqual(old1.workspaces, ["/work/a"]);
    assert.equal(old1.latestAt, W61_TS(7));
    assert.equal(org.legacy.some((g) => g.sessionId === "temp-live-a"), false);
    assert.equal(org.unassigned.some((t) => t.id === "temp-task"), false);
    assert.equal(org.legacy.some((g) => g.sessionId === W61_SESSION_A), false);
    assert.deepEqual(org.totals, { activeProjectOwners: 2, archivedProjectOwners: 0, campaigns: 14, attributed: 8, archivedTasks: 0, unassigned: 2, legacy: 3, legacyGroups: 2, tempOwned: 1 });
    assert.equal(org.totals.attributed + org.totals.unassigned + org.totals.legacy + org.totals.tempOwned, org.totals.campaigns);
  });

  test("兼容 workspaces 数组；terminal===true / rejected / accepted 归终态 ended，delivered 非终态；不修改入参", () => {
    const rosters = roster();
    const list = buildCampaigns();
    const before = JSON.stringify({ rosters, list });
    const fromObj = projectOwnerOrgView(rosters, list);
    assert.equal(JSON.stringify({ rosters, list }), before);
    const fromArr = projectOwnerOrgView(rosters.workspaces, list);
    assert.deepEqual(fromArr, fromObj);
    assert.notEqual(fromArr.projectOwners[0], fromObj.projectOwners[0]);
    assert.notEqual(fromArr.projectOwners[0].primary, rosters.workspaces[0].primary);

    const extra = projectOwnerOrgView(rosters, [
      c("flag-terminal", { ...supA, status: "running", terminal: true, updatedAt: W61_TS(10) }),
      c("rejected", { ...supA, status: "rejected", updatedAt: W61_TS(11) }),
      c("accepted", { ...supA, status: "accepted", updatedAt: W61_TS(12) }),
      c("delivered", { ...supA, status: "delivered", updatedAt: W61_TS(13) }),
      c("blocked", { ...supA, status: "blocked", updatedAt: W61_TS(14) }),
    ]);
    const a = extra.projectOwners[0];
    assert.deepEqual(a.active.map((t) => t.id), ["blocked", "delivered"]);
    assert.deepEqual(a.ended.map((t) => t.id), ["accepted", "rejected", "flag-terminal"]);
    assert.equal(a.ended.find((t) => t.id === "flag-terminal").terminal, true);
    assert.deepEqual(a.stats, { total: 5, open: 2, blocked: 1, completed: 0, cancelled: 0, other: 3, nodes: 0 });
  });

  test("非法输入不抛错：projectOwners/campaigns 缺失 → 空投影；非法元素跳过", () => {
    for (const bad of [null, undefined, "projectOwners", 42, {}, { workspaces: "nope" }]) {
      const org = projectOwnerOrgView(bad, null);
      assert.deepEqual(org.projectOwners, []);
      assert.deepEqual(org.unassigned, []);
      assert.deepEqual(org.legacy, []);
      assert.deepEqual(org.totals, { activeProjectOwners: 0, archivedProjectOwners: 0, campaigns: 0, attributed: 0, archivedTasks: 0, unassigned: 0, legacy: 0, legacyGroups: 0, tempOwned: 0 });
    }
    const org = projectOwnerOrgView([null, "x", { primary: null }, { primary: { state: "active", sessionId: "" } }], [null, 1, "x", {}]);
    assert.deepEqual(org.projectOwners, []);
    // {} 是合法 campaign（无会话线索）→ 进 unassigned，不伪造字段
    assert.equal(org.unassigned.length, 1);
    assert.equal(org.unassigned[0].status, "unknown");
    assert.equal(org.unassigned[0].objective, "");
    assert.deepEqual(org.totals, { activeProjectOwners: 0, archivedProjectOwners: 0, campaigns: 1, attributed: 0, archivedTasks: 0, unassigned: 1, legacy: 0, legacyGroups: 0, tempOwned: 0 });
  });
describe("W62 projectOwnerOrgView 归档（面板软隐藏）", () => {
  test("旧 2 参调用与显式空表完全一致：可见项不变、archivedProjectOwners 为空、新增计数为 0", () => {
    const r = roster();
    const c = buildCampaigns();
    const two = projectOwnerOrgView(r, c);
    const empty = projectOwnerOrgView(r, c, {});
    assert.deepEqual(empty, two);
    assert.deepEqual(two.archivedProjectOwners, []);
    assert.equal(two.totals.archivedProjectOwners, 0);
    assert.equal(two.totals.archivedTasks, 0);
    assert.equal(two.totals.activeProjectOwners, 2);
    assert.equal(two.totals.attributed, 8);
    assert.equal(two.projectOwners.length, 2);
  });

  test("归档一个 active 项目负责人：移出 projectOwners 进入 archivedProjectOwners，任务仍完整归属、不落 unassigned/legacy", () => {
    const r = roster();
    const c = buildCampaigns();
    const full = projectOwnerOrgView(r, c);
    assert.equal(full.projectOwners[0].stats.total, 8);
    // 对象表（ui-hidden.json hidden 形态）
    const org = projectOwnerOrgView(r, c, { "/work/a": { hiddenAt: "2026-12-17T05:00:00.000Z", by: "human", note: "" } });
    assert.equal(org.projectOwners.length, 1);
    assert.equal(org.projectOwners[0].workspaceId, "ws-b");
    assert.equal(org.projectOwners[0].stats.total, full.projectOwners.find((e) => e.workspaceId === "ws-b").stats.total);
    assert.equal(org.archivedProjectOwners.length, 1);
    const archived = org.archivedProjectOwners[0];
    const original = full.projectOwners.find((e) => e.workspaceId === "ws-a");
    assert.equal(archived.workspaceId, "ws-a");
    assert.equal(archived.workspacePath, "/work/a");
    assert.equal(archived.sessionId, W61_SESSION_A);
    assert.equal(archived.stats.total, 8);
    assert.equal(archived.tasks.length, 8);
    assert.equal(archived.active.length, original.active.length);
    assert.equal(archived.ended.length, original.ended.length);
    assert.deepEqual(archived.recentEnded, original.recentEnded);
    assert.equal(archived.moreEnded, original.moreEnded);
    assert.deepEqual(Object.keys(archived.stats).sort(), Object.keys(original.stats).sort());
    assert.ok(archived.tasks.every((task) => String(task.id).startsWith("a-")));
    // totals：activeProjectOwners 只数可见，attributed 只数可见任务，归档任务单独计 archivedTasks
    assert.equal(org.totals.activeProjectOwners, 1);
    assert.equal(org.totals.archivedProjectOwners, 1);
    assert.equal(org.totals.attributed, full.totals.attributed - 8);
    assert.equal(org.totals.archivedTasks, 8);
    assert.equal(org.totals.campaigns, full.totals.campaigns);
    assert.equal(org.totals.unassigned, full.totals.unassigned);
    assert.equal(org.totals.legacy, full.totals.legacy);
    assert.equal(org.totals.legacyGroups, full.totals.legacyGroups);
    assert.equal(org.totals.tempOwned, full.totals.tempOwned);
    // 未归档者不变
    const visibleB = full.projectOwners.find((e) => e.workspaceId === "ws-b");
    assert.deepEqual(org.projectOwners[0], visibleB);
    // 归档项目负责人的任务不落 unassigned，也不出现在历史监工组
    const archivedIds = new Set(archived.tasks.map((t) => t.id));
    assert.ok(org.unassigned.every((t) => !archivedIds.has(t.id)));
    for (const group of org.legacy) {
      assert.ok(group.tasks.every((t) => !archivedIds.has(t.id)));
    }
    // 归属任务总数守恒：可见归属 + 归档任务 + 未归口 + 历史监工 = 合法 campaign 总数
    assert.equal(org.totals.attributed + org.totals.archivedTasks + org.totals.unassigned + org.totals.legacy + org.totals.tempOwned, org.totals.campaigns);
  });

  test("第三参支持 key 数组、Set、首尾空白归一；也兼容 s:<sessionId> 与 workspaceId 命中", () => {
    const r = roster();
    const c = buildCampaigns();
    const obj = projectOwnerOrgView(r, c, { "/work/a": {} });
    for (const table of [["/work/a"], ["  /work/a  "], new Set(["/work/a"])]) {
      const view = projectOwnerOrgView(r, c, table);
      assert.deepEqual(view.projectOwners.map((e) => e.workspaceId), ["ws-b"]);
      assert.deepEqual(view.archivedProjectOwners.map((e) => e.workspaceId), ["ws-a"]);
      assert.equal(view.totals.archivedTasks, obj.totals.archivedTasks);
      assert.equal(view.totals.attributed, obj.totals.attributed);
    }
    // 按 workspaceId 命中
    const byId = projectOwnerOrgView(r, c, { "ws-a": {} });
    assert.deepEqual(byId.archivedProjectOwners.map((e) => e.workspaceId), ["ws-a"]);
    // 按 s:<sessionId> 命中（可选兼容）
    const bySession = projectOwnerOrgView(r, c, ["s:" + W61_SESSION_A]);
    assert.deepEqual(bySession.archivedProjectOwners.map((e) => e.workspaceId), ["ws-a"]);
    assert.equal(bySession.totals.archivedTasks, 8);
    // path 优先：同一 entry 的 workspacePath 不命中、只有 workspaceId 命中时仍按两者任一命中归档
    const custom = { workspaces: [{ workspaceId: "ws-x", workspacePath: "/x/path", primary: { role: "primary", state: "active", projectOwnerId: "c1", sessionId: W61_SESSION_A } }] };
    assert.equal(projectOwnerOrgView(custom, c, { "ws-x": {} }).archivedProjectOwners.length, 1);
    assert.equal(projectOwnerOrgView(custom, c, { "/x/path": {} }).archivedProjectOwners.length, 1);
  });

  test("未知隐藏 key、空/坏输入不影响结果且不抛；同时归档全部项目负责人时可见为空、归属仍守恒", () => {
    const r = roster();
    const c = buildCampaigns();
    const full = projectOwnerOrgView(r, c);
    for (const bad of [{ "/work/unknown": {} }, ["/work/unknown"], ["ws-unknown"], null, undefined, "x", 42, true, [null, 1, {}, "", "   "], { "": {}, "   ": {}, "bad\u0000key": {}, ["x".repeat(1025)]: {} }]) {
      const view = projectOwnerOrgView(r, c, bad);
      assert.deepEqual(view.projectOwners, full.projectOwners);
      assert.deepEqual(view.archivedProjectOwners, []);
      assert.deepEqual(view.totals, full.totals);
    }
    const all = projectOwnerOrgView(r, c, { "/work/a": {}, "/work/b": {} });
    assert.equal(all.projectOwners.length, 0);
    assert.equal(all.archivedProjectOwners.length, 2);
    assert.equal(all.totals.activeProjectOwners, 0);
    assert.equal(all.totals.archivedProjectOwners, 2);
    assert.equal(all.totals.attributed, 0);
    assert.equal(all.totals.archivedTasks, full.totals.attributed);
    assert.equal(all.totals.unassigned, full.totals.unassigned);
    assert.equal(all.totals.legacy, full.totals.legacy);
    assert.equal(all.totals.campaigns, full.totals.campaigns);
    // 坏 campaigns / 坏 projectOwners 仍不抛
    assert.equal(projectOwnerOrgView(null, null, { "/work/a": {} }).totals.archivedProjectOwners, 0);
    assert.equal(projectOwnerOrgView(r, [null, 1, "x", {}], ["/work/a"]).totals.archivedTasks, 0);
  });
});
});

describe("W61 filterProjectOwnerTasks 任务筛选", () => {
  const list = [
    { id: "t-running-new", objective: "Deploy Payment Gateway", status: "running", updatedAt: W61_TS(8), topology: "dynamicDAG", workspace: "/work/a", blockedReason: null },
    { id: "t-blocked", objective: "等待审批的任务", status: "blocked", updatedAt: W61_TS(7), topology: "serialWorkflow", workspace: "/work/a", blockedReason: "等待用户审批" },
    { id: "t-completed", objective: "已完成任务", status: "completed", updatedAt: W61_TS(6), topology: "mapReduce", workspace: "/work/b", blockedReason: null },
    { id: "t-cancelled", objective: "取消任务", status: "cancelled", updatedAt: W61_TS(5), topology: "single", workspace: "/work/c", blockedReason: null },
    { id: "t-failed", objective: "失败任务", status: "failed", updatedAt: W61_TS(4), topology: "dynamicDAG", workspace: "/work/a", blockedReason: null },
    { id: "t-planned", objective: "PLAN Alpha", status: "planned", updatedAt: W61_TS(3), topology: "dynamicDAG", workspace: "/work/a", blockedReason: null },
    { id: "t-null-time", objective: "no time", status: "running", updatedAt: null },
    { id: "t-missing-time", objective: "missing time", status: "running" },
    { id: "t-ws-object", objective: "object workspace", status: "delivered", updatedAt: W61_TS(9), topology: { type: "smallCell" }, workspace: { id: "ws-obj", path: "/work/obj" } },
  ];
  const ids = (items) => items.map((item) => item.id);
  const all = ["t-ws-object", "t-running-new", "t-blocked", "t-completed", "t-cancelled", "t-failed", "t-planned", "t-missing-time", "t-null-time"];

  test("非法输入返回 []；非法元素跳过；不修改入参顺序", () => {
    for (const bad of [null, undefined, "x", 42, {}, true]) assert.deepEqual(filterProjectOwnerTasks(bad), []);
    assert.deepEqual(ids(filterProjectOwnerTasks([null, "x", 42, [], list[0]])), ["t-running-new"]);
    const before = JSON.stringify(list);
    filterProjectOwnerTasks(list, { status: "open", q: "deploy" });
    assert.equal(JSON.stringify(list), before);
  });

  test("status：all（缺省）/ open / blocked / completed / cancelled / 具体状态 / 未知值按 all", () => {
    assert.deepEqual(ids(filterProjectOwnerTasks(list)), all);
    assert.deepEqual(ids(filterProjectOwnerTasks(list, {})), all);
    assert.deepEqual(ids(filterProjectOwnerTasks(list, { status: "all" })), all);
    assert.deepEqual(ids(filterProjectOwnerTasks(list, null)), all);
    assert.deepEqual(ids(filterProjectOwnerTasks(list, { status: "open" })), ["t-ws-object", "t-running-new", "t-blocked", "t-planned", "t-missing-time", "t-null-time"]);
    assert.deepEqual(ids(filterProjectOwnerTasks(list, { status: "blocked" })), ["t-blocked"]);
    assert.deepEqual(ids(filterProjectOwnerTasks(list, { status: "completed" })), ["t-completed"]);
    assert.deepEqual(ids(filterProjectOwnerTasks(list, { status: "cancelled" })), ["t-cancelled"]);
    assert.deepEqual(ids(filterProjectOwnerTasks(list, { status: "running" })), ["t-running-new", "t-missing-time", "t-null-time"]);
    assert.deepEqual(ids(filterProjectOwnerTasks(list, { status: "failed" })), ["t-failed"]);
    assert.deepEqual(ids(filterProjectOwnerTasks(list, { status: "delivered" })), ["t-ws-object"]);
    assert.deepEqual(ids(filterProjectOwnerTasks(list, { status: "bogus" })), all);
    assert.deepEqual(ids(filterProjectOwnerTasks(list, { status: "unknown-value" })), all);
    // 已 normalize 的输入口径一致（failed 仍归非 open）
    const normalized = list.map((raw) => normalizeCampaign(raw));
    assert.deepEqual(ids(filterProjectOwnerTasks(normalized, { status: "open" })), ["t-ws-object", "t-running-new", "t-blocked", "t-planned", "t-missing-time", "t-null-time"]);
  });

  test("W63 ended：终态集合（completed/cancelled/failed/rejected/accepted 或 terminal:true）独立成桶，不与在办互斥遗漏", () => {
    // 终态任务恰好是被 open 排除的那些；两桶并集 = all，交集为空。
    const ended = ids(filterProjectOwnerTasks(list, { status: "ended" }));
    assert.deepEqual(ended, ["t-completed", "t-cancelled", "t-failed"]);
    const open = ids(filterProjectOwnerTasks(list, { status: "open" }));
    for (const id of ended) assert.equal(open.includes(id), false, "终态不得混入在办：" + id);
    assert.equal(open.length + ended.length, all.length);
    // 显式 terminal:true 即使状态名不是终态词也归已结束；blocked 且未标终态仍是在办。
    const flagged = [
      { id: "t-flag-terminal", objective: "被标终态", status: "running", terminal: true, updatedAt: W61_TS(11) },
      { id: "t-flag-keep", objective: "仍在办", status: "running", terminal: false, updatedAt: W61_TS(10) },
      { id: "t-rejected", objective: "被拒", status: "rejected", updatedAt: W61_TS(9) },
      { id: "t-accepted", objective: "已接受", status: "accepted", updatedAt: W61_TS(8) },
    ];
    assert.deepEqual(ids(filterProjectOwnerTasks(flagged, { status: "ended" })), ["t-flag-terminal", "t-rejected", "t-accepted"]);
    assert.deepEqual(ids(filterProjectOwnerTasks(flagged, { status: "open" })), ["t-flag-keep"]);
    // ended 可与 q 叠加，仍按 updatedAt 降序。
    assert.deepEqual(ids(filterProjectOwnerTasks(list, { status: "ended", q: "失败" })), ["t-failed"]);
    assert.deepEqual(ids(filterProjectOwnerTasks(list, { status: "ended", q: "deploy" })), []);
  });

  test("q：trim 后大小写不敏感匹配 objective/id/status/topology/workspace/blockedReason", () => {
    assert.deepEqual(ids(filterProjectOwnerTasks(list, { q: "  pAyMeNt " })), ["t-running-new"]);
    assert.deepEqual(ids(filterProjectOwnerTasks(list, { q: "t-blocked" })), ["t-blocked"]);
    assert.deepEqual(ids(filterProjectOwnerTasks(list, { q: "BLOCKED" })), ["t-blocked"]);
    assert.deepEqual(ids(filterProjectOwnerTasks(list, { q: "serialworkflow" })), ["t-blocked"]);
    assert.deepEqual(ids(filterProjectOwnerTasks(list, { q: "/work/b" })), ["t-completed"]);
    assert.deepEqual(ids(filterProjectOwnerTasks(list, { q: "用户审批" })), ["t-blocked"]);
    assert.deepEqual(ids(filterProjectOwnerTasks(list, { q: "smallcell" })), ["t-ws-object"]);
    assert.deepEqual(ids(filterProjectOwnerTasks(list, { q: "ws-obj" })), ["t-ws-object"]);
    assert.deepEqual(ids(filterProjectOwnerTasks(list, { q: "no such thing" })), []);
    assert.deepEqual(ids(filterProjectOwnerTasks(list, { status: "open", q: "planned" })), ["t-planned"]);
    assert.deepEqual(ids(filterProjectOwnerTasks(list, { status: "completed", q: "running" })), []);
    assert.equal(filterProjectOwnerTasks(list, { q: "   " }).length, list.length);
  });
});

describe("W61 leafWorkItems 末端工作", () => {
  const projectOwnerA = { sessionId: W61_SESSION_A };
  const projectOwnerB = { sessionId: "session-3d550000000b" };
  const longSummary = "验收中：" + "长".repeat(400);
  const campaigns = () => [
    { id: "c-late", objective: "晚任务", status: "running", updatedAt: W61_TS(2), supervisor: { sessionId: W61_SESSION_A } },
    { id: "c-early", objective: "早任务", status: "completed", updatedAt: W61_TS(1), supervisor: { sessionId: W61_SESSION_A } },
    { id: "c-null-nodes", objective: "无节点", status: "running", updatedAt: W61_TS(3), supervisor: { sessionId: W61_SESSION_A } },
    { id: "c-other", objective: "别人的任务", status: "running", updatedAt: W61_TS(4), supervisor: { sessionId: projectOwnerB.sessionId } },
  ];
  const nodesByCampaign = () => ({
    "c-late": {
      loading: false,
      nodes: [
        { id: "n-missing" },
        {
          id: "n-unit",
          kind: "unit",
          title: "单元标题",
          status: "completed",
          sessionId: "session-75efa-node1",
          sessionMode: "session",
          summary: "顶层摘要",
          error: null,
          result: { summary: "result 摘要不该胜出", error: "result 错误兜底" },
          durationMs: 1500,
          tokens: { input: 100, output: 50, total: 999 },
          startedAt: W61_TS(3),
          endedAt: W61_TS(4),
        },
        {
          id: "n-verify",
          kind: "verify",
          title: "验收标题",
          status: "running",
          nodeMode: "subagent",
          sessionId: null,
          result: { summary: longSummary },
          durationMs: null,
          startedAt: W61_TS(6),
          endedAt: null,
        },
        {
          id: "n-integrate",
          kind: "integrate",
          title: "集成标题",
          status: "failed",
          error: "直接错误",
          result: { summary: "集成失败摘要", error: "忽略的 result 错误" },
          durationMs: -5,
          tokens: { input: 10 },
          startedAt: W61_TS(7),
          endedAt: W61_TS(8),
        },
        { id: "n-audit", kind: "audit", title: "审计标题", status: "accepted", updatedAt: W61_TS(9), durationMs: "2000", tokens: { input: "bad", output: null } },
        null,
        "not-a-node",
      ],
    },
    "c-early": [
      { id: "n-early-done", kind: "unit", title: "早完成", status: "completed", result: { summary: "来自 result 的摘要" }, startedAt: W61_TS(4), endedAt: W61_TS(5) },
      { id: "n-early-fail", kind: "verify", title: "早失败", status: "rejected", error: "timeout", durationMs: 0, tokens: { input: 0, output: 0 }, startedAt: null, endedAt: null },
    ],
    "c-null-nodes": { loading: true, nodes: "not-array" },
    "c-other": [{ id: "n-other", kind: "unit", title: "别人的节点", status: "running" }],
  });
  const view = () => leafWorkItems(projectOwnerA, campaigns(), nodesByCampaign());
  const byId = () => Object.fromEntries(view().items.map((item) => [item.nodeId, item]));

  test("只收该项目负责人名下任务；数组与 {nodes} 包装都兼容；按 endedAt||updatedAt||startedAt||campaign.updatedAt 降序，缺失时间排后", () => {
    const campaignsIn = campaigns();
    const nodesIn = nodesByCampaign();
    const before = JSON.stringify({ campaignsIn, nodesIn });
    const got = leafWorkItems(projectOwnerA, campaignsIn, nodesIn);
    assert.equal(JSON.stringify({ campaignsIn, nodesIn }), before);
    assert.equal(got.total, 7);
    assert.equal(got.items.length, 7);
    assert.deepEqual(got.items.map((item) => item.nodeId), [
      "n-audit", "n-integrate", "n-verify", "n-early-done", "n-unit", "n-missing", "n-early-fail",
    ]);
    assert.equal(got.items.some((item) => item.nodeId === "n-other"), false);
    // 传 entry 包装也兼容
    const entry = { key: "/work/a", sessionId: W61_SESSION_A, primary: projectOwnerA };
    assert.deepEqual(leafWorkItems(entry, campaignsIn, nodesIn), got);
  });

  test("字段映射：kindLabel、summary/error 顶层优先并回落 result、durationMs、tokens、nodeMode、hasSession、updatedAt、不截断", () => {
    const map = byId();
    const unit = map["n-unit"];
    assert.equal(unit.campaignId, "c-late");
    assert.equal(unit.campaignStatus, "running");
    assert.equal(unit.campaignObjective, "晚任务");
    assert.equal(unit.kind, "unit");
    assert.equal(unit.kindLabel, "单元");
    assert.equal(unit.title, "单元标题");
    assert.equal(unit.status, "completed");
    assert.equal(unit.sessionId, "session-75efa-node1");
    assert.equal(unit.nodeMode, "session");
    assert.equal(unit.summary, "顶层摘要");
    assert.equal(unit.error, "result 错误兜底");
    assert.equal(unit.durationMs, 1500);
    assert.deepEqual(unit.tokens, { input: 100, output: 50 });
    assert.equal(unit.startedAt, W61_TS(3));
    assert.equal(unit.endedAt, W61_TS(4));
    assert.equal(unit.updatedAt, W61_TS(2));
    assert.equal(unit.hasSession, true);

    const verify = map["n-verify"];
    assert.equal(verify.kindLabel, "验收");
    assert.equal(verify.summary, longSummary, "不截断正文");
    assert.equal(verify.summary.length, 404);
    assert.equal(verify.error, null);
    assert.equal(verify.sessionId, null);
    assert.equal(verify.hasSession, false);
    assert.equal(verify.nodeMode, "subagent");
    assert.equal(verify.durationMs, null);
    assert.equal(verify.tokens, null);
    assert.equal(verify.endedAt, null);
    assert.equal(verify.updatedAt, W61_TS(2));

    const integrate = map["n-integrate"];
    assert.equal(integrate.kindLabel, "集成");
    assert.equal(integrate.error, "直接错误");
    assert.equal(integrate.summary, "集成失败摘要");
    assert.equal(integrate.durationMs, null);
    assert.deepEqual(integrate.tokens, { input: 10, output: 0 });

    const audit = map["n-audit"];
    assert.equal(audit.kindLabel, "audit");
    assert.equal(audit.durationMs, 2000);
    assert.equal(audit.tokens, null);
    assert.equal(audit.updatedAt, W61_TS(9));
    assert.equal(audit.startedAt, null);
    assert.equal(audit.endedAt, null);
    assert.equal(audit.hasSession, false);

    const missing = map["n-missing"];
    assert.equal(missing.kind, "");
    assert.equal(missing.kindLabel, "节点");
    assert.equal(missing.title, "");
    assert.equal(missing.status, "unknown");
    assert.equal(missing.sessionId, null);
    assert.equal(missing.nodeMode, null);
    assert.equal(missing.summary, null);
    assert.equal(missing.error, null);
    assert.equal(missing.durationMs, null);
    assert.equal(missing.tokens, null);
    assert.equal(missing.hasSession, false);
    assert.equal(missing.updatedAt, W61_TS(2));

    const earlyDone = map["n-early-done"];
    assert.equal(earlyDone.campaignStatus, "completed");
    assert.equal(earlyDone.campaignObjective, "早任务");
    assert.equal(earlyDone.summary, "来自 result 的摘要");
    assert.equal(earlyDone.sessionId, null);
    assert.equal(earlyDone.nodeMode, null);
    assert.equal(earlyDone.hasSession, false);

    const earlyFail = map["n-early-fail"];
    assert.equal(earlyFail.status, "rejected");
    assert.equal(earlyFail.error, "timeout");
    assert.equal(earlyFail.durationMs, 0);
    assert.deepEqual(earlyFail.tokens, { input: 0, output: 0 });
  });

  test("非法入参与缺失节点：跳过不抛错", () => {
    assert.deepEqual(leafWorkItems(null, [], {}), { items: [], total: 0 });
    assert.deepEqual(leafWorkItems(projectOwnerA, null, null), { items: [], total: 0 });
    assert.deepEqual(leafWorkItems(projectOwnerA, campaigns(), null), { items: [], total: 0 });
    assert.deepEqual(leafWorkItems(projectOwnerA, campaigns(), "bad"), { items: [], total: 0 });
    assert.deepEqual(leafWorkItems(projectOwnerA, campaigns(), []), { items: [], total: 0 });
    const onlyBad = leafWorkItems(projectOwnerA, [campaigns()[2]], { "c-null-nodes": { loading: true, nodes: "x" } });
    assert.deepEqual(onlyBad, { items: [], total: 0 });
    const partial = leafWorkItems(projectOwnerA, campaigns(), { "c-early": nodesByCampaign()["c-early"] });
    assert.equal(partial.total, 2);
    assert.deepEqual(partial.items.map((item) => item.nodeId), ["n-early-done", "n-early-fail"]);
  });
});

describe("W61 filterLeafWork 末端工作筛选", () => {
  const items = [
    { nodeId: "n1", campaignId: "cmp-pay", title: "Deploy Payment Gateway", summary: "已完成支付网关", campaignObjective: "上线支付", status: "completed" },
    { nodeId: "n2", campaignId: "cmp-db", title: "迁移数据库", summary: "数据库迁移失败：锁超时", campaignObjective: "升级结算系统", status: "failed" },
    { nodeId: "n3", campaignId: "cmp-db", title: "校验数据", summary: null, campaignObjective: "升级结算系统", status: "rejected" },
    { nodeId: "n4", campaignId: "cmp-a", title: "验收登录", summary: "等待人工确认", campaignObjective: "重构登录", status: "awaiting-human" },
    { nodeId: "verify-login", campaignId: "cmp-a", title: "验收登录二", summary: "", campaignObjective: "重构登录", status: "running" },
    { nodeId: "n6", campaignId: "cmp-b", title: "集成", summary: "error output", campaignObjective: "集成阶段", status: "error" },
    { nodeId: "n7", campaignId: "cmp-b", title: "修复", summary: "done", campaignObjective: "修复缺陷", status: "accepted" },
    { nodeId: "n8", campaignId: "cmp-c", title: "排队", summary: "pending", campaignObjective: "等待队列", status: "pending" },
    { nodeId: "n9", campaignId: "cmp-c", title: "阻塞", summary: "blocked", campaignObjective: "阻塞中", status: "blocked" },
  ];
  const ids = (list) => list.map((item) => item.nodeId);
  const allIds = ["n1", "n2", "n3", "n4", "verify-login", "n6", "n7", "n8", "n9"];

  test("非法输入 → []；非对象条目跳过；返回新数组且保持输入顺序、不修改入参", () => {
    for (const bad of [null, undefined, "x", 42, {}, true]) assert.deepEqual(filterLeafWork(bad), []);
    const mixed = [null, items[0], "x", 42, [], items[1]];
    const got = filterLeafWork(mixed);
    assert.deepEqual(ids(got), ["n1", "n2"]);
    assert.notEqual(got, mixed);
    assert.equal(got[0], items[0]);
    const before = JSON.stringify(items);
    assert.deepEqual(ids(filterLeafWork(items, { status: "failed", q: "payment" })), []);
    assert.equal(JSON.stringify(items), before);
    const all = filterLeafWork(items);
    assert.deepEqual(ids(all), allIds);
    assert.notEqual(all, items);
  });

  test("status：all（缺省）/ done / failed / pending / 具体状态精确匹配", () => {
    assert.deepEqual(ids(filterLeafWork(items, {})), allIds);
    assert.deepEqual(ids(filterLeafWork(items, { status: "all" })), allIds);
    assert.deepEqual(ids(filterLeafWork(items, null)), allIds);
    assert.deepEqual(ids(filterLeafWork(items, { status: "done" })), ["n1", "n7"]);
    assert.deepEqual(ids(filterLeafWork(items, { status: "failed" })), ["n2", "n3", "n6"]);
    assert.deepEqual(ids(filterLeafWork(items, { status: "pending" })), ["n4", "verify-login", "n8"]);
    assert.deepEqual(ids(filterLeafWork(items, { status: "completed" })), ["n1"]);
    assert.deepEqual(ids(filterLeafWork(items, { status: "running" })), ["verify-login"]);
    assert.deepEqual(ids(filterLeafWork(items, { status: "blocked" })), ["n9"]);
    assert.deepEqual(ids(filterLeafWork(items, { status: "nonsense" })), []);
  });

  test("q：trim 后大小写不敏感匹配 title/summary/campaignObjective/nodeId/campaignId；可与 status 叠加", () => {
    assert.deepEqual(ids(filterLeafWork(items, { q: "  pAyMeNt " })), ["n1"]);
    assert.deepEqual(ids(filterLeafWork(items, { q: "锁超时" })), ["n2"]);
    assert.deepEqual(ids(filterLeafWork(items, { q: "升级结算" })), ["n2", "n3"]);
    assert.deepEqual(ids(filterLeafWork(items, { q: "VERIFY-LOGIN" })), ["verify-login"]);
    assert.deepEqual(ids(filterLeafWork(items, { q: "cmp-b" })), ["n6", "n7"]);
    assert.deepEqual(ids(filterLeafWork(items, { q: "no-such-text" })), []);
    assert.deepEqual(ids(filterLeafWork(items, { status: "done", q: "PAYMENT" })), ["n1"]);
    assert.deepEqual(ids(filterLeafWork(items, { status: "failed", q: "payment" })), []);
    assert.deepEqual(ids(filterLeafWork(items, { status: "pending", q: "重构登录" })), ["n4", "verify-login"]);
    assert.deepEqual(ids(filterLeafWork(items, { q: "   " })), allIds);
  });
});

describe("W61 projectOwnerDepartureView 离职记录", () => {
  const projectOwnerA = { projectOwnerId: "projectOwner_a", sessionId: W61_SESSION_A, name: "甲项目负责人", state: "active" };
  const projectOwnerB = { projectOwnerId: "projectOwner_b", sessionId: "session-3d550000000b", name: "乙项目负责人", state: "active" };
  const rosters = () => ({
    version: 1,
    epoch: 3,
    seq: 10,
    counters: {},
    workspaces: [
      {
        workspaceId: "ws-a",
        workspacePath: "/work/a",
        primary: { ...projectOwnerA },
        tempCandidates: [
          { sessionId: "temp-live-a", name: "在岗临时甲" },
          { sessionId: "temp-expired-a", name: "过期临时甲", state: "expired" },
        ],
        ended: [
          { role: "primary", projectOwnerId: "projectOwner_old_a", sessionId: "session-oldprimarya", name: "前任甲", state: "revoked", occupancy: null },
          { role: "temp", projectOwnerId: "projectOwner_tmp_a", sessionId: "session-oldtemp001", name: "前任临时甲", state: "expired", expiresAt: "2026-12-16T00:00:00.000Z", occupancy: { state: "idle" } },
          { role: "temp", projectOwnerId: "projectOwner_tmp_a2", sessionId: "session-oldtemp002", name: "撤销临时甲", state: "revoked", occupancy: null },
          { role: "temp", projectOwnerId: "projectOwner_tmp_a3", sessionId: "session-oldtemp003", name: "停用临时甲", state: "suspended", occupancy: null },
        ],
      },
      {
        workspaceId: "ws-b",
        workspacePath: "/work/b",
        primary: { ...projectOwnerB },
        tempCandidates: [{ sessionId: "temp-live-b" }],
        ended: [{ role: "primary", projectOwnerId: "projectOwner_old_b", sessionId: "session-oldprimaryb", name: "前任乙", state: "expired", occupancy: null }],
      },
    ],
  });
  const c = (id, patch = {}) => ({
    id,
    objective: `目标 ${id}`,
    status: "running",
    workspace: "/work/a",
    workspaceId: "ws-a",
    updatedAt: W61_TS(5),
    createdAt: W61_TS(0),
    ...patch,
  });
  const campaigns = () => [
    c("own-active", { supervisor: { sessionId: W61_SESSION_A }, status: "running", updatedAt: W61_TS(15) }),
    c("own-ended", { supervisor: { sessionId: W61_SESSION_A }, status: "completed", updatedAt: W61_TS(14) }),
    c("old1-new", { supervisor: { sessionId: "session-oldProjectOwner01" }, status: "cancelled", updatedAt: W61_TS(8), nodes: [{}, {}] }),
    c("old1-mid", { supervisor: { sessionId: "session-oldProjectOwner01" }, status: "completed", updatedAt: W61_TS(5), nodes: 1 }),
    c("old1-raw-ws", { supervisor: { sessionId: "session-oldProjectOwner01" }, status: "failed", updatedAt: W61_TS(3), workspace: { id: "ws-a", path: "/work/a" }, workspaceId: null }),
    c("old1-by-id", { supervisor: { sessionId: "session-oldProjectOwner01" }, status: "running", updatedAt: W61_TS(2), workspace: null, workspaceId: "ws-a" }),
    c("old2-projectOwner", { projectOwner: { sessionId: "session-oldProjectOwner02" }, status: "completed", updatedAt: W61_TS(9), nodes: 5 }),
    c("temp-live-task", { supervisor: { sessionId: "temp-live-a" }, status: "running", updatedAt: W61_TS(13) }),
    c("temp-expired-task", { supervisor: { sessionId: "temp-expired-a" }, status: "completed", updatedAt: W61_TS(7), nodes: 1 }),
    c("no-supervisor-owner", { supervisor: null, projectOwner: null, owner: { sessionId: "human-owner-1" }, singleInterface: { sessionId: "human-owner-1" }, status: "completed", updatedAt: W61_TS(12) }),
    c("no-session", { status: "completed", updatedAt: W61_TS(11) }),
    c("other-ws", { supervisor: { sessionId: "session-oldProjectOwner03" }, status: "completed", updatedAt: W61_TS(10), workspace: "/work/b", workspaceId: "ws-b" }),
  ];
  const selectedEntry = () => projectOwnerOrgView(rosters(), campaigns()).projectOwners[0];

  test("rosterEnded：同工作区 ended，role→中文 label，state 映射（expired→已到期、revoked→已撤销、其它原样）", () => {
    const view = projectOwnerDepartureView(rosters(), campaigns(), selectedEntry());
    assert.equal(view.rosterEnded.length, 4);
    const [oldPrimary, oldTempExpired, oldTempRevoked, oldTempSuspended] = view.rosterEnded;
    assert.deepEqual(
      {
        role: oldPrimary.role,
        label: oldPrimary.label,
        roleLabel: oldPrimary.roleLabel,
        projectOwnerId: oldPrimary.projectOwnerId,
        sessionId: oldPrimary.sessionId,
        name: oldPrimary.name,
        state: oldPrimary.state,
        stateLabel: oldPrimary.stateLabel,
        rawState: oldPrimary.rawState,
        expiresAt: oldPrimary.expiresAt,
        createdAt: oldPrimary.createdAt,
        occupancy: oldPrimary.occupancy,
      },
      {
        role: "primary",
        label: "正式项目负责人",
        roleLabel: "正式项目负责人",
        projectOwnerId: "projectOwner_old_a",
        sessionId: "session-oldprimarya",
        name: "前任甲",
        state: "已撤销",
        stateLabel: "已撤销",
        rawState: "revoked",
        expiresAt: null,
        createdAt: null,
        occupancy: null,
      },
    );
    assert.equal(oldTempExpired.role, "temp");
    assert.equal(oldTempExpired.label, "临时项目负责人");
    assert.equal(oldTempExpired.state, "已到期");
    assert.equal(oldTempExpired.rawState, "expired");
    assert.equal(oldTempExpired.expiresAt, "2026-12-16T00:00:00.000Z");
    assert.deepEqual(oldTempExpired.occupancy, { state: "idle" });
    assert.equal(oldTempRevoked.label, "临时项目负责人");
    assert.equal(oldTempRevoked.state, "已撤销");
    assert.equal(oldTempSuspended.state, "suspended");
    assert.equal(oldTempSuspended.stateLabel, "suspended");
    // 不含 ws-b 的 ended
    assert.equal(view.rosterEnded.some((entry) => entry.projectOwnerId === "projectOwner_old_b"), false);
  });

  test("legacy：同工作区按监工 sessionId 分组，排除本人与 active tempCandidates，缺监工 sessionId 不计入；按 latestAt 降序", () => {
    const view = projectOwnerDepartureView(rosters(), campaigns(), selectedEntry());
    assert.deepEqual(view.legacy.map((g) => g.sessionId), ["session-oldProjectOwner02", "session-oldProjectOwner01", "temp-expired-a"]);
    const [old2, old1, expiredTemp] = view.legacy;
    assert.equal(old2.label, "历史监工/历届经办");
    assert.equal(old1.label, "历史监工/历届经办");
    assert.equal(old2.short, shortSessionId("session-oldProjectOwner02"));
    assert.equal(old1.short, "session-oldPr");
    assert.equal(old1.short.length, 13);
    assert.equal(old2.workspaces, undefined);
    assert.deepEqual(old2.tasks.map((t) => t.id), ["old2-projectOwner"]);
    assert.deepEqual(old2.stats, { total: 1, open: 0, blocked: 0, completed: 1, cancelled: 0, other: 0, nodes: 5 });
    assert.equal(old2.latestAt, W61_TS(9));
    assert.deepEqual(old1.tasks.map((t) => t.id), ["old1-new", "old1-mid", "old1-raw-ws", "old1-by-id"]);
    assert.deepEqual(old1.stats, { total: 4, open: 1, blocked: 0, completed: 1, cancelled: 1, other: 1, nodes: 3 });
    assert.equal(old1.latestAt, W61_TS(8));
    assert.deepEqual(expiredTemp.tasks.map((t) => t.id), ["temp-expired-task"]);
    assert.equal(expiredTemp.latestAt, W61_TS(7));
    const allLegacyIds = view.legacy.flatMap((g) => g.tasks.map((t) => t.id));
    for (const excluded of ["own-active", "own-ended", "temp-live-task", "no-supervisor-owner", "no-session", "other-ws"]) {
      assert.equal(allLegacyIds.includes(excluded), false, excluded + " 不应进入 legacy");
    }
    assert.equal(view.legacy.some((g) => g.sessionId === W61_SESSION_A || g.sessionId === "temp-live-a"), false);
    assert.equal(view.total, view.rosterEnded.length + view.legacy.length);
    assert.equal(view.total, 7);
  });

  test("projectOwner 兼容 entry 包装、primary 对象、仅 workspaceId 的包装；不修改入参", () => {
    const r = rosters();
    const list = campaigns();
    const before = JSON.stringify({ r, list });
    const entry = projectOwnerOrgView(r, list).projectOwners[0];
    const fromEntry = projectOwnerDepartureView(r, list, entry);
    const fromPrimary = projectOwnerDepartureView(r, list, entry.primary);
    const fromRegistryPrimary = projectOwnerDepartureView(r, list, { ...r.workspaces[0].primary });
    const fromIdOnly = projectOwnerDepartureView(r, list, { sessionId: W61_SESSION_A, workspaceId: "ws-a" });
    assert.deepEqual(fromPrimary, fromEntry);
    assert.deepEqual(fromRegistryPrimary, fromEntry);
    assert.deepEqual(fromIdOnly, fromEntry);
    assert.equal(JSON.stringify({ r, list }), before);
    assert.notEqual(fromEntry.rosterEnded, fromPrimary.rosterEnded);
  });

  test("非法 projectOwner → 空结果；按 workspacePath 匹配；名册不匹配时为空且不抛错", () => {
    assert.deepEqual(projectOwnerDepartureView(rosters(), campaigns(), null), { rosterEnded: [], legacy: [], total: 0 });
    assert.deepEqual(projectOwnerDepartureView(rosters(), campaigns(), "x"), { rosterEnded: [], legacy: [], total: 0 });
    assert.deepEqual(projectOwnerDepartureView(rosters(), campaigns(), {}), { rosterEnded: [], legacy: [], total: 0 });
    const byPath = projectOwnerDepartureView(rosters(), campaigns(), { workspacePath: "/work/a", sessionId: W61_SESSION_A });
    assert.equal(byPath.total, 7);
    const unknown = projectOwnerDepartureView({ workspaces: [] }, campaigns(), { workspacePath: "/work/nowhere", sessionId: W61_SESSION_A });
    assert.deepEqual(unknown, { rosterEnded: [], legacy: [], total: 0 });
    assert.deepEqual(projectOwnerDepartureView(null, null, { workspacePath: "/work/a" }), { rosterEnded: [], legacy: [], total: 0 });
    // 数组形态的 workspaces 与对象形态等价
    const r = rosters();
    assert.deepEqual(projectOwnerDepartureView(r.workspaces, campaigns(), r.workspaces[0].primary), projectOwnerDepartureView(r, campaigns(), r.workspaces[0].primary));
  });
});

describe("W61 shortSessionId 短名", () => {
  test("非空字符串取前 13 个字符；空/空白/非字符串 → 空串", () => {
    assert.equal(shortSessionId("session-75efa1234567890"), "session-75efa");
    assert.equal(shortSessionId("session-75efa"), "session-75efa");
    assert.equal(shortSessionId("session-3d55057c"), "session-3d550");
    assert.equal("session-75efa".length, 13);
    assert.equal(shortSessionId("short"), "short");
    assert.equal(shortSessionId("1234567890123"), "1234567890123");
    assert.equal(shortSessionId("12345678901234"), "1234567890123");
    assert.equal(shortSessionId("  session-75efa999  "), "session-75efa");
    for (const bad of ["", "   ", null, undefined, 42, {}, [], true]) {
      assert.equal(shortSessionId(bad), "", "应返回空串：" + JSON.stringify(bad));
    }
  });
});



// ---------------------------------------------------------------------------
// 0019 / W64：一核五层组织架构页（路由键 / reducer / 目录 / 五层 / S3* / 协作 / S2）
// ---------------------------------------------------------------------------

const W64_KEY_SHAPE = /^g[0-9a-z]{14}$/;
const W64_S5 = "人类所有者：用户（规则静态卡）· 目标/政策/风险/终止最终负责 · 唯一人类入口";

function w64Task(id, over = {}) {
  return {
    id,
    objective: "任务 " + id,
    status: "running",
    terminal: false,
    stage: "S2",
    topology: "single",
    units: "1/2",
    acceptedUnits: 1,
    totalUnits: 2,
    tokens: { input: 100, output: 20 },
    updatedAt: "2026-12-17T10:00:00.000Z",
    pendingApprovals: 1,
    openQuestions: 2,
    deferred: ["u-3"],
    reports: { total: 4, pending: 1, failed: 0 },
    supervisor: { sessionId: "session-sup-aaaaaaaa", agent: "projectOwner" },
    owner: "owner-bbbbbbbb",
    blocked: null,
    nodes: 3,
    ...over,
  };
}

function w64Entry(over = {}) {
  return {
    key: "/private/ws/demo-group",
    workspacePath: "/private/ws/demo-group",
    workspaceName: "示例事业群",
    name: null,
    objective: "把真实组织架构呈现出来",
    primary: { state: "active", occupancy: null },
    occupancy: null,
    lastSeenAt: "2026-12-17T09:00:00.000Z",
    lastProgressAt: "2026-12-17T09:30:00.000Z",
    stats: { open: 1, blocked: 0 },
    tasks: [w64Task("c-alpha")],
    active: [w64Task("c-alpha")],
    ended: [],
    ...over,
  };
}

function w64Campaigns(tasks) {
  return tasks.map((t) => normalizeCampaign({ ...t }));
}

describe("W64 路由键与 hash 语法", () => {
  test("groupKeyOf 固定 15 字符、确定性、opaque，空/非字符串返回 null", () => {
    const keys = ["/Users/example/ws/alpha", "/Users/example/ws/beta", "ws-3", "中文键"];
    for (const raw of keys) {
      const k1 = groupKeyOf(raw);
      const k2 = groupKeyOf(raw);
      assert.equal(typeof k1, "string");
      assert.equal(k1.length, 15);
      assert.match(k1, W64_KEY_SHAPE);
      assert.equal(k1, k2);
      assert.ok(!k1.includes(raw));
    }
    assert.notEqual(groupKeyOf("alpha"), groupKeyOf("beta"));
    for (const bad of [null, undefined, "", "   ", 123, {}, []]) assert.equal(groupKeyOf(bad), null);
  });

  test("buildOrgHash / parseOrgHash 往返；非法输入返回 null 且不抛错", () => {
    const key = groupKeyOf("alpha");
    assert.equal(buildOrgHash({ route: "dir" }), "#/org");
    assert.equal(buildOrgHash({ route: "group", key }), "#/org/" + key);
    assert.deepEqual(parseOrgHash("#/org"), { route: "dir" });
    assert.deepEqual(parseOrgHash("#/org/"), { route: "dir" });
    assert.deepEqual(parseOrgHash("#/org/" + key), { route: "group", key });
    assert.equal(buildOrgHash({ route: "group", key: "garbage" }), null);
    assert.equal(buildOrgHash({ route: "group", key: "g" + "0".repeat(13) }), null);
    assert.equal(buildOrgHash({ route: "group", key: "G" + "0".repeat(14) }), null);
    assert.equal(buildOrgHash({ route: "dir", key }), "#/org");
    assert.equal(buildOrgHash(null), null);
    assert.equal(buildOrgHash({ route: "x" }), null);
    for (const bad of ["#/org/garbage", "#/org/%ZZ", "#/org/<script>alert(1)</script>", "#/org/" + "g".repeat(13), "#/org/" + "g".repeat(16), "#/org/" + key + "/extra", "#/org/" + key + "?x=1", "#/org//" + key.slice(0, 13), "#/lists", "", null, undefined, 12]) {
      assert.equal(parseOrgHash(bad), null, String(bad));
    }
    assert.equal(parseOrgHash("#/org/" + "g".repeat(16)), null);
    assert.equal(parseOrgHash("#/org/" + "a".repeat(400)), null);
  });

  test("isOrgIntentHash 只认 #/org 前缀形态；其他 hash 一律 false", () => {
    for (const good of ["#/org", "#/org/", "#/org/garbage", "#/org/%ZZ", "#/org/" + "g".repeat(14), "#/org/<script>"]) {
      assert.equal(isOrgIntentHash(good), true, good);
    }
    for (const bad of ["", "#", "#/orgx", "#/org?x", "#/organization", "#/lists", "#/org-other/x", null, undefined, 5]) {
      assert.equal(isOrgIntentHash(bad), false, String(bad));
    }
  });

  test("resolveGroupByHash：在岗唯一 / 已归档直达 / 碰撞返回多候选 / 非法 key 空数组", () => {
    const a = { key: "/ws/alpha", workspaceName: "甲" };
    const b = { key: "/ws/beta", workspaceName: "乙" };
    const c = { key: "/ws/gamma", workspaceName: "丙" };
    const view = { projectOwners: [a, b], archivedProjectOwners: [c] };
    const ka = groupKeyOf(a.key);
    const kc = groupKeyOf(c.key);
    const unique = resolveGroupByHash(view, ka);
    assert.equal(unique.length, 1);
    assert.equal(unique[0].entry, a);
    assert.equal(unique[0].archived, false);
    assert.equal(unique[0].key, a.key);
    const arch = resolveGroupByHash(view, kc);
    assert.equal(arch.length, 1);
    assert.equal(arch[0].archived, true);
    // 注入碰撞键函数：两组同键 → 返回 2 候选，不去重不加后缀
    const collided = resolveGroupByHash({ projectOwners: [a, b], archivedProjectOwners: [c] }, "g" + "0".repeat(14), () => "g" + "0".repeat(14));
    assert.equal(collided.length, 3);
    assert.deepEqual(collided.map((x) => x.archived), [false, false, true]);
    assert.deepEqual(resolveGroupByHash(view, "garbage"), []);
    assert.deepEqual(resolveGroupByHash(view, groupKeyOf("/ws/missing")), []);
    assert.deepEqual(resolveGroupByHash(null, ka), []);
    // 畸形 entry 不抛错
    assert.deepEqual(resolveGroupByHash({ projectOwners: [null, 1, {}, { key: "" }, { key: "  " }] }, ka), []);
  });

  test("orgRouteNext：ignore / pending / directory / group / choose / fallback", () => {
    const key = groupKeyOf("/ws/alpha");
    const other = groupKeyOf("/ws/beta");
    const one = [{ entry: { key: "/ws/alpha" }, archived: false, key: "/ws/alpha" }];
    const two = one.concat([{ entry: { key: "/ws/beta" }, archived: false, key: "/ws/beta" }]);
    assert.deepEqual(orgRouteNext({ hash: "#/lists", stateStatus: "ok", resolve: () => [] }), { effectiveView: null, action: "ignore", candidates: [], normalizeTo: null });
    assert.deepEqual(orgRouteNext({ hash: "", stateStatus: "ok" }).action, "ignore");
    assert.deepEqual(orgRouteNext({ hash: "#/org/" + key, stateStatus: "pending", resolve: () => [] }), { effectiveView: "projectOwner", action: "pending", candidates: [], normalizeTo: null });
    assert.equal(orgRouteNext({ hash: "#/org/garbage", stateStatus: "pending", resolve: () => [] }).action, "pending");
    assert.equal(orgRouteNext({ hash: "#/org/" + key, stateStatus: "error", resolve: () => [] }).action, "pending");
    assert.deepEqual(orgRouteNext({ hash: "#/org", stateStatus: "ok" }), { effectiveView: "projectOwner", action: "directory", candidates: [], normalizeTo: null });
    assert.equal(orgRouteNext({ hash: "#/org/", stateStatus: "ok" }).normalizeTo, "#/org");
    const g = orgRouteNext({ hash: "#/org/" + key, stateStatus: "ok", resolve: () => one });
    assert.equal(g.action, "group");
    assert.equal(g.effectiveView, "projectOwner");
    assert.equal(g.candidates.length, 1);
    assert.equal(g.normalizeTo, "#/org/" + key);
    const ch = orgRouteNext({ hash: "#/org/" + key, stateStatus: "ok", resolve: () => two });
    assert.equal(ch.action, "choose");
    assert.equal(ch.normalizeTo, null);
    assert.equal(ch.candidates.length, 2);
    const picked = orgRouteNext({ hash: "#/org/" + key, stateStatus: "ok", orgGroupKey: "/ws/beta", resolve: () => two });
    assert.equal(picked.action, "group");
    assert.equal(picked.normalizeTo, null);
    const stalePick = orgRouteNext({ hash: "#/org/" + key, stateStatus: "ok", orgGroupKey: "/ws/not-in-candidates", resolve: () => two });
    assert.equal(stalePick.action, "choose");
    for (const bad of ["#/org/garbage", "#/org/%ZZ", "#/org/<script>alert(1)</script>", "#/org/" + "a".repeat(480)]) {
      const fb = orgRouteNext({ hash: bad, stateStatus: "ok", resolve: () => one });
      assert.equal(fb.action, "fallback", bad);
      assert.equal(fb.normalizeTo, "#/org");
      assert.equal(fb.effectiveView, "projectOwner");
    }
    const none = orgRouteNext({ hash: "#/org/" + key, stateStatus: "ok", resolve: () => [] });
    assert.equal(none.action, "fallback");
    assert.equal(none.normalizeTo, "#/org");
    // resolve 抛错按 0 候选回落，不冒泡
    assert.equal(orgRouteNext({ hash: "#/org/" + key, stateStatus: "ok", resolve: () => { throw new Error("boom"); } }).action, "fallback");
  });
});

describe("W64 事业群目录 view model", () => {
  const view = {
    projectOwners: [
      w64Entry({ key: "/private/ws/平台组", workspaceName: "平台组", objective: "稳定底座", stats: { open: 2, blocked: 1 }, tasks: [w64Task("c-0099", { objective: "升级网关" })] }),
      w64Entry({ key: "/private/ws/审计组", workspaceName: "审计组", objective: "合规审查", stats: { open: 0, blocked: 0 }, tasks: [w64Task("c-0100", { status: "completed", terminal: true, objective: "已结束的旧审计" })] }),
      w64Entry({ key: "/private/ws/静默组", workspaceName: "静默组", objective: "轮休中", stats: { open: 0, blocked: 0 }, tasks: [] }),
      w64Entry({ key: "/private/ws/受阻组", workspaceName: "受阻组", objective: "等审批", stats: { open: 1, blocked: 1 }, tasks: [w64Task("c-0101", { objective: "等待放行" })] }),
    ],
    archivedProjectOwners: [
      w64Entry({ key: "/private/ws/归档组", workspaceName: "归档组", objective: "历史项目", stats: { open: 0, blocked: 0 }, tasks: [] }),
    ],
  };

  test("默认 active + any：只列在岗，已归档不计入 active 计数", () => {
    const vm = groupDirectoryViewModel(view, undefined);
    assert.deepEqual(vm.active.map((e) => e.workspaceName), ["平台组", "审计组", "静默组", "受阻组"]);
    assert.equal(vm.archived.length, 0);
    assert.deepEqual(vm.counts, { active: 4, archived: 1, open: 2, idle: 2, blocked: 2, all: 5 });
    assert.equal(vm.empty, false);
    assert.deepEqual(vm.filter, { status: "active", activity: "any", q: "" });
  });

  test("status=archived 只列归档；status=all 合并两者", () => {
    const arch = groupDirectoryViewModel(view, { status: "archived" });
    assert.deepEqual(arch.active, []);
    assert.deepEqual(arch.archived.map((e) => e.workspaceName), ["归档组"]);
    assert.deepEqual(arch.counts, { active: 4, archived: 1, open: 0, idle: 1, blocked: 0, all: 5 });
    const all = groupDirectoryViewModel(view, { status: "all" });
    assert.equal(all.active.length, 4);
    assert.equal(all.archived.length, 1);
    assert.deepEqual(all.counts, { active: 4, archived: 1, open: 2, idle: 3, blocked: 2, all: 5 });
  });

  test("activity=open/idle/blocked 过滤；无效取值回落 any", () => {
    assert.deepEqual(groupDirectoryViewModel(view, { activity: "open" }).active.map((e) => e.workspaceName), ["平台组", "受阻组"]);
    assert.deepEqual(groupDirectoryViewModel(view, { activity: "idle" }).active.map((e) => e.workspaceName), ["审计组", "静默组"]);
    assert.deepEqual(groupDirectoryViewModel(view, { activity: "blocked" }).active.map((e) => e.workspaceName), ["平台组", "受阻组"]);
    assert.equal(groupDirectoryViewModel(view, { activity: "weird" }).active.length, 4);
    assert.equal(groupDirectoryViewModel(view, { status: "weird" }).active.length, 4);
  });

  test("关键词只匹配群名/objective/归属任务 objective，不匹配原始路径、id、sessionId；计数不受关键词影响", () => {
    assert.deepEqual(groupDirectoryViewModel(view, { q: "平台" }).active.map((e) => e.workspaceName), ["平台组"]);
    assert.deepEqual(groupDirectoryViewModel(view, { q: "轮休" }).active.map((e) => e.workspaceName), ["静默组"]);
    assert.deepEqual(groupDirectoryViewModel(view, { q: "升级网关" }).active.map((e) => e.workspaceName), ["平台组"]);
    assert.deepEqual(groupDirectoryViewModel(view, { q: "旧审计" }).active.map((e) => e.workspaceName), ["审计组"]);
    for (const q of ["/private", "private", "c-0099", "session-sup", "owner-bbbb", "workspacePath"]) {
      assert.equal(groupDirectoryViewModel(view, { q }).active.length, 0, q);
    }
    const vm = groupDirectoryViewModel(view, { q: "平台", status: "active", activity: "open" });
    assert.deepEqual(vm.counts, { active: 4, archived: 1, open: 2, idle: 2, blocked: 2, all: 5 });
    const none = groupDirectoryViewModel(view, { q: "没有这个组" });
    assert.equal(none.empty, true);
    assert.deepEqual(none.active, []);
    assert.deepEqual(none.archived, []);
  });

  test("畸形/缺失视图不抛错，返回空目录；groupDisplayName 只给 basename 语义", () => {
    for (const bad of [null, undefined, {}, { projectOwners: "x", archivedProjectOwners: [null, 3, {}] }]) {
      const vm = groupDirectoryViewModel(bad, { q: "  x  " });
      assert.equal(typeof vm.empty, "boolean");
      assert.ok(Array.isArray(vm.active));
      assert.ok(Array.isArray(vm.archived));
    }
    assert.equal(groupDisplayName({ key: "/Users/secret/ws/alpha" }), "alpha");
    assert.equal(groupDisplayName({ key: "/x/y", workspacePath: "/a/b/", workspaceName: "显式名" }), "显式名");
    assert.equal(groupDisplayName(null), "未命名事业群");
    assert.equal(groupDisplayName({ key: "/", workspacePath: "/" }), "未命名事业群");
  });
});

describe("W64 groupLayersView：S5 / S4 / S3 / S1", () => {
  test("S5 固定一行静态规则，无动态数字/任务", () => {
    const layers = groupLayersView(w64Entry(), {});
    assert.equal(layers.s5.available, true);
    assert.equal(layers.s5.text, W64_S5);
    assert.equal(layers.s5.items.length, 1);
    assert.ok(W64_S5.includes("人类所有者：用户（规则静态卡）"));
    assert.ok(W64_S5.includes("目标/政策/风险/终止最终负责"));
    assert.ok(W64_S5.includes("唯一人类入口"));
    assert.equal(layers.s5.items[0].text, W64_S5);
  });

  test("S4 主身份：姓名未登记不编造、objective、名册记录时间、在岗/归档徽章", () => {
    const entry = w64Entry({ name: null, primary: { state: "active", occupancy: null }, nameText: undefined });
    const s4 = groupLayersView(entry, {}).s4;
    assert.equal(s4.primary.name, null);
    assert.equal(s4.primary.nameText, "姓名未登记");
    assert.equal(s4.primary.badge, "在岗项目负责人");
    assert.equal(s4.primary.archived, false);
    assert.equal(s4.primary.objective, "把真实组织架构呈现出来");
    assert.equal(s4.primary.rosterRecordedAt, "2026-12-17T09:00:00.000Z");
    const arch = groupLayersView(w64Entry({ name: "王五" }), { archived: true }).s4.primary;
    assert.equal(arch.archived, true);
    assert.equal(arch.badge, "已归档（仅面板隐藏，可恢复）");
    assert.equal(arch.nameText, "王五");
  });

  test("S4 占用：仅 busy→在忙 / idle→空闲；unknown/unavailable/缺失 → null（整项不渲染）", () => {
    const base = { state: "busy", busyForMs: 180000, busyMsToday: 300000, nudgesToday: 1, sampleIntervalMs: 5000 };
    assert.deepEqual(groupLayersView(w64Entry({ occupancy: base }), {}).s4.primary.occupancy, { state: "busy", label: "在忙" });
    assert.deepEqual(groupLayersView(w64Entry({ primary: { state: "active", occupancy: { state: "idle", busyMsToday: 0, nudgesToday: 0 } } }), {}).s4.primary.occupancy, { state: "idle", label: "空闲" });
    for (const occ of [{ state: "unknown" }, { state: "unavailable" }, null, undefined, {}, { state: "other" }]) {
      assert.equal(groupLayersView(w64Entry({ occupancy: occ, primary: { state: "active", occupancy: occ } }), {}).s4.primary.occupancy, null);
    }
  });

  test("S4 临时项目负责人：从原始 projectOwners.workspaces 匹配本群 tempCandidates（兼容 temps），占用同规则；无 → 空数组", () => {
    const entry = w64Entry({ workspacePath: "/private/ws/demo-group", workspaceId: "ws-1" });
    const temps = {
      workspaces: [
        { workspacePath: "/private/ws/demo-group", workspaceId: "ws-1", primary: { sessionId: "session-other" }, tempCandidates: [
          { sessionId: "session-t1", name: "临时甲", expiresAt: "2026-12-18T10:00:00.000Z", state: "active", objective: "顶班", occupancy: { state: "busy", busyForMs: 60000, busyMsToday: 60000, nudgesToday: 0 } },
          { sessionId: "session-t2", name: "临时乙", expiresAt: "2026-12-18T10:00:00.000Z", state: "active", objective: "调研", occupancy: { state: "unknown" } },
        ], temps: [{ sessionId: "session-t1", name: "临时甲（重复）", state: "active" }] },
        { workspacePath: "/private/ws/other", tempCandidates: [{ sessionId: "session-t3", name: "别组临时" }] },
      ],
    };
    const s4 = groupLayersView(entry, { temps }).s4;
    assert.equal(s4.temps.length, 2);
    assert.equal(s4.temps[0].name, "临时甲");
    assert.deepEqual(s4.temps[0].occupancy, { state: "busy", label: "在忙" });
    assert.equal(s4.temps[1].name, "临时乙");
    assert.equal(s4.temps[1].occupancy, null);
    assert.ok(!JSON.stringify(s4.temps).includes("session-t1"));
    const s4none = groupLayersView(entry, { temps: { workspaces: [] } }).s4;
    assert.deepEqual(s4none.temps, []);
    assert.equal(s4none.tempsEmptyText, "名册无临时项目负责人条目");
    // 数组形态 + 兼容 temps 字段
    const arr = [{ workspaceId: "ws-1", temps: [{ name: "数组临时", state: "active", occupancy: { state: "idle", busyMsToday: 0, nudgesToday: 0 } }] }];
    assert.equal(groupLayersView(entry, { temps: arr }).s4.temps[0].name, "数组临时");
    assert.deepEqual(groupLayersView(entry, { temps: arr }).s4.temps[0].occupancy, { state: "idle", label: "空闲" });
  });

  test("S4 已离任/历史监工：由 projectOwnerDepartureView 派生；空名册给出固定空态与口径注", () => {
    const entry = w64Entry();
    const s4 = groupLayersView(entry, { projectOwners: { workspaces: [] }, campaigns: [] }).s4;
    assert.deepEqual(s4.rosterEnded, []);
    assert.equal(s4.rosterEndedEmptyText, "名册中暂无已离任记录");
    assert.equal(s4.departureNote, "历史 primary 已不在名册，接口无法列出完整离职名单");
    assert.equal(s4.legacyTitle, "历史监工 / 经办（口径：按会话归组，≠ 项目负责人名册）");
    assert.ok(Array.isArray(s4.legacy));
  });

  test("S4/S2 待拍板/未决/受阻只由本组非终态任务汇总，不被全局 attention 影响", () => {
    const entry = w64Entry({
      tasks: [
        w64Task("c-a", { pendingApprovals: 2, openQuestions: 1, deferred: ["u1", "u2", "u3"], blocked: { code: "awaiting", reason: "等审批" } }),
        w64Task("c-b", { status: "blocked", pendingApprovals: 0, openQuestions: 4, deferred: [], blocked: null }),
        w64Task("c-c", { status: "delivered", pendingApprovals: 5, openQuestions: 5, deferred: ["u9"], blocked: null }),
        w64Task("c-d", { status: "completed", terminal: true, pendingApprovals: 100, openQuestions: 100, deferred: ["x"], blocked: { code: "verification_rejected", reason: "旧拒绝" } }),
      ],
    });
    const layers = groupLayersView(entry, { attention: { pendingApprovals: 9999, openQuestions: 9999, blocked: 999, deferred: 999 } });
    assert.equal(layers.s4.attention.open, 3);
    assert.equal(layers.s4.attention.blocked, 2);
    assert.equal(layers.s4.attention.approvals, 7);
    assert.equal(layers.s4.attention.questions, 10);
    assert.equal(layers.s4.attention.toDecide, 17);
    assert.equal(layers.s4.attention.deferred, 4);
    assert.deepEqual(layers.s2.open, 3);
    assert.equal(layers.s2.blocked, 2);
    assert.equal(layers.s2.toDecide, 17);
    assert.equal(layers.s2.deferred, 4);
    const bare = groupS2View(entry, {});
    assert.equal(bare.toDecide, 17);
    assert.equal(bare.deferred, 4);
  });

  test("字段缺失 → P/D 为 unprojected 而非 0（含 normalizeCampaign 归一后的任务）", () => {
    const rawMissing = { id: "c-x", objective: "缺字段", status: "running", tokens: {}, units: "0/1" };
    const normMissing = normalizeCampaign(rawMissing);
    assert.equal(normMissing.pendingApprovals, 0);
    assert.equal(normMissing.w64.pendingApprovals, false);
    for (const t of [rawMissing, normMissing]) {
      const entry = w64Entry({ tasks: [t], active: [t], ended: [] });
      const s2 = groupS2View(entry, {});
      assert.equal(s2.toDecide, "unprojected");
      assert.equal(s2.approvals, "unprojected");
      assert.equal(s2.questions, "unprojected");
      assert.equal(s2.deferred, "unprojected");
      const comms = groupCommsView(entry, {});
      assert.ok(comms.pendingLine.includes("未投影"));
      assert.equal(comms.reports.projected, false);
    }
    // 只有 deferred 缺失
    const noDef = normalizeCampaign({ id: "c-y", objective: "无延期", status: "running", pendingApprovals: 2, openQuestions: 1, blocked: null, tokens: {} });
    const s2b = groupS2View(w64Entry({ tasks: [noDef] }), {});
    assert.equal(s2b.toDecide, 3);
    assert.equal(s2b.deferred, "unprojected");
    // 有 reports 对象时经归一保留计数真相
    const withReports = normalizeCampaign(w64Task("c-r"));
    assert.deepEqual(withReports.w64.reportTotals, { total: 4, pending: 1, failed: 0 });
    assert.equal(groupS2View(w64Entry({ tasks: [withReports] }), {}).toDecide, 3);
  });

  test("0 在办 → O/B/P/D 全 0；终态任务的字段不参与汇总", () => {
    const ended = [w64Task("c-1", { status: "completed", terminal: true }), w64Task("c-2", { status: "cancelled", terminal: true })];
    const entry = w64Entry({ tasks: ended, active: [], ended, stats: { open: 0, blocked: 0 } });
    const s2 = groupS2View(entry, {});
    assert.equal(s2.open, 0);
    assert.equal(s2.blocked, 0);
    assert.equal(s2.toDecide, 0);
    assert.equal(s2.deferred, 0);
    assert.equal(s2.pendingAllZero, true);
  });

  test("S3 在办卡：blocked/delivered 进入默认；completed/cancelled/failed/rejected/accepted/terminal:true 排除", () => {
    const tasks = [
      w64Task("c-run", { status: "running" }),
      w64Task("c-blk", { status: "blocked", blocked: { code: "node_failed", reason: "节点失败原因", at: "2026-12-17T08:00:00.000Z" } }),
      w64Task("c-del", { status: "delivered" }),
      w64Task("c-com", { status: "completed", terminal: false }),
      w64Task("c-can", { status: "cancelled", terminal: false }),
      w64Task("c-fai", { status: "failed", terminal: false }),
      w64Task("c-rej", { status: "rejected", terminal: false }),
      w64Task("c-acc", { status: "accepted", terminal: false }),
      w64Task("c-term", { status: "running", terminal: true }),
    ];
    const layers = groupLayersView(w64Entry({ tasks }), {});
    assert.deepEqual(layers.s3.items.map((c) => c.id), ["c-run", "c-blk", "c-del"]);
    assert.equal(layers.s3.endedCount, 6);
    assert.deepEqual(layers.s3.endedItems.map((c) => c.id).sort(), ["c-acc", "c-can", "c-com", "c-fai", "c-rej", "c-term"]);
    assert.deepEqual(layers.s1.items.map((r) => r.id), ["c-run", "c-blk", "c-del"]);
    assert.equal(layers.s1.endedItems.length, 6);
    const card = layers.s3.items[1];
    assert.equal(card.status, "blocked");
    assert.equal(card.blocked.reason, "节点失败原因");
    assert.ok(card.reportsText.includes("保留报告 4 条（每任务最多保留 50 条）· 待回执 1 · 失败 0"));
    assert.equal(card.supervisorText.includes("session-sup-aaaaaaaa"), false);
    assert.ok(card.supervisorText.includes("…"));
    assert.equal(card.units, "1/2");
    assert.equal(card.acceptedUnits, 1);
    assert.equal(card.totalUnits, 2);
    const noSup = w64Task("c-nosup", { supervisor: null, owner: "owner-cccccccc" });
    const card2 = groupLayersView(w64Entry({ tasks: [noSup] }), {}).s3.items[0];
    assert.ok(card2.supervisorText.includes("无监工会话"));
    assert.ok(card2.supervisorText.includes("…"));
    assert.ok(!card2.supervisorText.includes("owner-cccccccc"));
  });

  test("S3 空态三态：无任务 / 无在办有已结束 / 无在办无已结束", () => {
    const none = groupLayersView(w64Entry({ tasks: [], active: [], ended: [], stats: { open: 0, blocked: 0 } }), {});
    assert.equal(none.s3.emptyKey, "no-tasks");
    assert.equal(none.s3.emptyText, "该事业群暂无归属任务");
    assert.equal(none.s3.available, false);
    const ended = [w64Task("c-e1", { status: "completed", terminal: true }), w64Task("c-e2", { status: "cancelled", terminal: true })];
    const hasEnded = groupLayersView(w64Entry({ tasks: ended, active: [], ended }), {});
    assert.equal(hasEnded.s3.emptyKey, "no-open-has-ended");
    assert.equal(hasEnded.s3.emptyText, "在办 0 · 已结束 2 可切换已结束页签");
    assert.equal(hasEnded.s3.endedCount, 2);
    const onlyRunningTerminalFlag = groupLayersView(w64Entry({ tasks: [w64Task("c-z", { terminal: true })], active: [], ended: [] }), {});
    assert.equal(onlyRunningTerminalFlag.s3.endedCount, 1);
    // 有在办时无空态
    const open = groupLayersView(w64Entry(), {});
    assert.equal(open.s3.emptyKey, null);
    assert.equal(open.s3.available, true);
  });
});

describe("W64 groupAssuranceView：S3* 已记录独立验收派生", () => {
  function verifyNode(id, over = {}) {
    return { id, kind: "verify", status: "completed", sessionId: "session-verifier-111111", verification: { acceptedUnitIds: [], independent: true, checksOk: true }, ...over };
  }
  function unitNode(id, sessionId) {
    return { id, kind: "unit", status: "completed", ...(sessionId === undefined ? {} : { sessionId }) };
  }
  const entry = w64Entry({ tasks: [w64Task("c-1"), w64Task("c-2", { status: "blocked", blocked: { code: "verification_rejected", reason: "验收未通过：检查失败 XYZ", at: "2026-12-17T07:00:00.000Z" } }), w64Task("c-old", { status: "completed", terminal: true, blocked: { code: "verification_rejected", reason: "终态旧拒绝" } })] });

  test("未加载 → unloaded；无任务 → empty", () => {
    const a = groupAssuranceView(entry, {}, { items: [] });
    assert.equal(a.state, "unloaded");
    assert.equal(a.loaded, false);
    assert.equal(a.coverage, 0);
    assert.equal(a.emptyKey, null);
    const noTasks = groupAssuranceView(w64Entry({ tasks: [] }), {}, null);
    assert.equal(noTasks.state, "empty");
    assert.equal(noTasks.emptyKey, "assurance-empty");
    assert.equal(noTasks.emptyText, "独立保证：暂无可展示记录（独立家族/证据接口未投影）");
  });

  test("① 一 verify 记录覆盖 2 个 unit、independent:true、双方不同 → m+2 x+2", () => {
    const nodes = [
      unitNode("u1", "session-producer-aaaaaa"), unitNode("u2", "session-producer-bbbbbb"),
      verifyNode("v1", { verification: { acceptedUnitIds: ["u1", "u2"], independent: true, checksOk: true } }),
    ];
    const a = groupAssuranceView(entry, { "c-1": { nodes } }, { items: [] });
    assert.equal(a.coverage, 2);
    assert.equal(a.independent, 2);
    assert.equal(a.pendingEvidence, 0);
    assert.equal(a.other, 0);
    assert.equal(a.unprojected, 0);
    assert.equal(a.loaded, true);
    assert.equal(a.coverageText, "已记录可核验单元：verify 记录覆盖 2 个 · 记录独立 2 · 待定 0");
    assert.equal(a.note, "按已加载 verify 节点记录派生，非验收结论/通过率；pending 记录不计入 m");
  });

  test("② 同 unit 被第二条 verify 再验 → 分别计（不去重成 1:1）", () => {
    const nodes = [
      unitNode("u1", "session-producer-aaaaaa"), unitNode("u2", "session-producer-bbbbbb"),
      verifyNode("v1", { verification: { acceptedUnitIds: ["u1", "u2"], independent: true } }),
      verifyNode("v2", { sessionId: "session-verifier-222222", verification: { acceptedUnitIds: ["u1"], independent: true } }),
    ];
    const a = groupAssuranceView(entry, { "c-1": { nodes } }, {});
    assert.equal(a.coverage, 3);
    assert.equal(a.independent, 3);
    assert.equal(a.pendingEvidence, 0);
    assert.equal(a.other, 0);
  });

  test("③ producerSessionId 缺失 → m+1、y+1、不计 x；verifier sessionId 缺失同理", () => {
    const nodes = [
      unitNode("u1"),
      verifyNode("v1", { verification: { acceptedUnitIds: ["u1"], independent: true } }),
      unitNode("u2", "session-producer-cccccc"),
      verifyNode("v2", { sessionId: "", verification: { acceptedUnitIds: ["u2"], independent: true } }),
      verifyNode("v3", { verification: { acceptedUnitIds: ["u-missing-unit"], independent: true } }),
    ];
    const a = groupAssuranceView(entry, { "c-1": { nodes } }, {});
    assert.equal(a.coverage, 3);
    assert.equal(a.independent, 0);
    assert.equal(a.pendingEvidence, 3);
    assert.equal(a.other, 0);
  });

  test("④ independent:false 或两会话相同 → 只计 m（r+），不计 x/y", () => {
    const nodes = [
      unitNode("u1", "session-producer-aaaaaa"), unitNode("u2", "session-same-111111"),
      verifyNode("v1", { verification: { acceptedUnitIds: ["u1"], independent: false } }),
      verifyNode("v2", { sessionId: "session-same-111111", verification: { acceptedUnitIds: ["u2"], independent: true } }),
      unitNode("u3", "session-producer-cccccc"),
      verifyNode("v3", { verification: { acceptedUnitIds: ["u3"], independent: "yes" } }),
    ];
    const a = groupAssuranceView(entry, { "c-1": { nodes } }, {});
    assert.equal(a.coverage, 3);
    assert.equal(a.independent, 0);
    assert.equal(a.pendingEvidence, 0);
    assert.equal(a.other, 3);
  });

  test("⑤ pending 记录/节点不计入 m；⑥ audit 与无 verification 节点只增 unprojected，不由 sessionId 推断", () => {
    const nodes = [
      unitNode("u1", "session-producer-aaaaaa"), unitNode("u2", "session-producer-bbbbbb"),
      verifyNode("v-pending-node", { status: "pending", verification: { acceptedUnitIds: ["u1"], independent: true } }),
      verifyNode("v-pending-record", { verification: { acceptedUnitIds: ["u2"], independent: true, status: "pending" } }),
      { id: "a1", kind: "audit", status: "completed", sessionId: "session-audit-999999", verification: { acceptedUnitIds: ["u1", "u2"], independent: true } },
      { id: "v-none", kind: "verify", status: "completed", sessionId: "session-verifier-333333" },
      { id: "w-none", kind: "worker", status: "completed", sessionId: "session-worker-444444" },
    ];
    const a = groupAssuranceView(entry, { "c-1": { nodes } }, {});
    assert.equal(a.coverage, 0);
    assert.equal(a.independent, 0);
    assert.equal(a.pendingEvidence, 0);
    assert.equal(a.other, 0);
    assert.equal(a.unprojected, 2);
    // acceptedUnitIds 缺失 → 无法判定，不计 x，计 unprojected
    const a2 = groupAssuranceView(entry, { "c-1": { nodes: [unitNode("u1", "session-p-aaaaaa"), verifyNode("v-x", { verification: { independent: true } })] } }, {});
    assert.equal(a2.coverage, 0);
    assert.equal(a2.independent, 0);
    assert.equal(a2.unprojected, 1);
    assert.equal(a2.undetermined, 1);
  });

  test("拒绝/升级只认本组；固定未投影与风险官文案；空态为淡灰单行口径", () => {
    const duty = { items: [
      { id: "d1", kind: "campaign.blocked", state: "escalated", campaignId: "c-2", attempts: 3, createdAt: "2026-12-17T06:00:00.000Z" },
      { id: "d2", kind: "p0.unacked", state: "open", campaignId: "c-1", attempts: 1 },
      { id: "d3", kind: "projectOwner.absent", state: "escalated", campaignId: "c-other", attempts: 2 },
    ] };
    const a = groupAssuranceView(entry, {}, duty);
    assert.equal(a.rejected.length, 1);
    assert.equal(a.rejected[0].id, "c-2");
    assert.equal(a.rejected[0].reason, "验收未通过：检查失败 XYZ".slice(0, 60));
    assert.equal(a.rejected[0].at, "2026-12-17T07:00:00.000Z");
    assert.equal(a.escalated.length, 1);
    assert.equal(a.escalated[0].kindLabel, "任务受阻");
    assert.equal(a.escalated[0].attempts, 3);
    assert.equal(a.escalated[0].createdAt, "2026-12-17T06:00:00.000Z");
    assert.equal(a.familyIndependent.available, false);
    assert.equal(a.familyIndependent.projected, false);
    assert.equal(a.familyIndependent.text, "独立家族校验：接口未投影 / 暂无数据");
    assert.ok(a.staticNotes.includes("任务级升级/例外字段：接口未投影"));
    assert.ok(a.staticNotes.some((s) => s.includes("风险官：暂无配置（规则静态：不向生产者负责；当前版本未实现风险官角色）")));
    assert.equal(a.escalatedNotice, "来源 duty，系统→项目负责人催办升级，非任务级 escalations");
    // 已加载但空 nodes + 无拒绝/升级 → empty 淡灰整栏
    const plain = w64Entry({ tasks: [w64Task("c-plain")] });
    const empty = groupAssuranceView(plain, { "c-plain": { nodes: [] } }, { items: [] });
    assert.equal(empty.state, "empty");
    assert.equal(empty.emptyKey, "assurance-empty");
    assert.equal(empty.emptyText, "独立保证：暂无可展示记录（独立家族/证据接口未投影）");
    assert.deepEqual(empty.rejected, []);
    assert.deepEqual(empty.escalated, []);
    assert.equal(empty.rejectedEmptyText, "暂无拒绝记录");
    assert.equal(empty.escalatedEmptyText, "本组暂无升级记录");
  });
});

describe("W64 groupCommsView / groupS2View 容量", () => {
  test("协作动态：本组全部任务 reports 求和（保留窗口），缺失 → 未投影；duty 按 campaignId∈本组过滤", () => {
    const tasks = [
      w64Task("c-1", { reports: { total: 50, pending: 2, failed: 1 } }),
      w64Task("c-2", { reports: { total: 12, pending: 3, failed: 4 }, status: "completed", terminal: true }),
    ];
    const duty = { counts: { open: 99 }, items: [
      { id: "d1", kind: "campaign.blocked", state: "escalated", campaignId: "c-1", attempts: 2, createdAt: "t1" },
      { id: "d2", kind: "node.failed", state: "sent", campaignId: "c-2", attempts: 1, createdAt: "t2" },
      { id: "d3", kind: "p0.unacked", state: "open", campaignId: "c-other", attempts: 9, createdAt: "t3" },
      null,
    ] };
    const c = groupCommsView(w64Entry({ tasks }), duty);
    assert.equal(c.reports.projected, true);
    assert.deepEqual(c.reports, { projected: true, total: 62, pending: 5, failed: 5 });
    assert.equal(c.reportsLine, "保留报告 62 条（每任务最多保留 50 条）· 待回执 5 · 失败 5");
    assert.ok(c.reportsNote.includes("非累计/非全量"));
    assert.equal(c.dutyCount, 2);
    assert.equal(c.items.length, 2);
    assert.deepEqual(c.items.map((x) => x.kindLabel), ["任务受阻", "节点失败"]);
    assert.deepEqual(c.items.map((x) => x.stateLabel), ["已升级", "已发送"]);
    assert.equal(c.summary, "协作动态：保留报告 62 · 催办 2");
    assert.equal(c.dutyKindPrefix, "系统→项目负责人催办/升级（非聊天）");
    assert.deepEqual(c.attention, { open: 1, blocked: 0, approvals: 1, questions: 2, toDecide: 3, deferred: 1 });
    assert.equal(c.pendingLine, "本组待拍板 3（待审批 1 + 待回答 2）· 未决 1（已延期）");
    assert.ok(c.relayNotice.includes("插件 API 未投影，暂不可见"));
    assert.ok(c.relayNotice.includes("真实审计（派发记录，无正文/回执）已存在于运行日志"));
    assert.ok(c.relayNotice.includes("待用户确认"));
    assert.equal(c.subtitle, "仅展示现有只读 API 可归属的真实记录；不是聊天");
  });

  test("协作动态：任一任务 reports 缺失 → 未投影（不写 0）；无任务 K=0；未决不并入待拍板", () => {
    const missing = groupCommsView(w64Entry({ tasks: [w64Task("c-1"), { id: "c-2", objective: "无报告字段", status: "running", token: 1 }] }), { items: [] });
    assert.equal(missing.reports.projected, false);
    assert.equal(missing.reportsLine, "未投影");
    assert.equal(missing.summary, "协作动态：保留报告 未投影 · 催办 0");
    assert.deepEqual(missing.items, []);
    assert.equal(missing.dutyEmptyText, "本组暂无系统催办/升级");
    const normMissing = normalizeCampaign({ id: "c-n", objective: "归一缺 reports", status: "running", pendingApprovals: 0, openQuestions: 0, deferred: [], tokens: {} });
    assert.equal(groupCommsView(w64Entry({ tasks: [normMissing] }), null).reports.projected, false);
    const zero = groupCommsView(w64Entry({ tasks: [{ id: "c-z", objective: "零", status: "running", pendingApprovals: 0, openQuestions: 0, deferred: [], reports: { total: 0, pending: 0, failed: 0 }, tokens: {} }] }), {});
    assert.equal(zero.pendingAllZero, true);
    assert.equal(zero.pendingEmptyText, "暂无待拍板/未决");
    assert.equal(zero.summary, "协作动态：保留报告 0 · 催办 0");
    // 全局 duty.counts 不改写本组 K
    const withCounts = groupCommsView(w64Entry({ tasks: [w64Task("c-1")] }), { counts: { open: 30, escalated: 2 }, items: [{ kind: "p0.unacked", state: "open", campaignId: "c-nope" }] });
    assert.equal(withCounts.dutyCount, 0);
    assert.equal(withCounts.summary.includes("催办 0"), true);
    assert.deepEqual(withCounts.dutyCountsInstance, { open: 30, escalated: 2 });
  });

  test("S2 容量：原值透出实例级（全局）；缺失/不全 → null 与「容量：暂无数据」；未投影注记固定", () => {
    const capacity = { inUse: 2, byCampaign: { a: 1 }, byModel: {}, queued: 3, effectiveK: 5, limits: { effectiveK: 5 } };
    const s2 = groupS2View(w64Entry(), { capacity });
    assert.deepEqual(s2.capacity, { effectiveK: 5, inUse: 2, queued: 3, scope: "instance" });
    assert.equal(s2.capacityText, "实例级容量（全局）· effectiveK 5 · inUse 2 · queued 3");
    for (const bad of [null, undefined, {}, { effectiveK: 5 }, { effectiveK: "x", inUse: 1, queued: 0 }]) {
      const b = groupS2View(w64Entry(), { capacity: bad });
      assert.equal(b.capacity, null);
      assert.equal(b.capacityText, "容量：暂无数据");
    }
    assert.equal(s2.unprojectedNote, "未投影：节点队列位次 · 每节点容量/超时 · 租约/栅栏 · 独立告警字段 · 实时心跳");
  });
});

describe("W64 底座 groupLayersView.base", () => {
  const entry = w64Entry({ tasks: [w64Task("c-1", { tokens: { input: 1200, output: 340 } }), w64Task("c-2", { status: "completed", terminal: true, tokens: { input: 30, output: 7 } })] });

  test("verified===true：窗口文案/登记数/末条头 hash 短码；窗口 kind 计数只标最近窗口内；策略固定未投影", () => {
    const ledger = [
      { seq: 1, kind: "campaign.created", payload: { secret: "不应出现" }, hash: "aaaa1111bbbb2222" },
      { seq: 2, kind: "verification.applied", hash: "cccc3333dddd4444" },
      { seq: 3, kind: "verification.applied", hash: "eeee5555ffff6666" },
    ];
    const base = groupLayersView(entry, { verified: true, ledger, ledgerTotal: 4682, ledgerLimit: 100 }).base;
    assert.equal(base.verified, true);
    const ledgerItem = base.items.find((x) => x.id === "ledger");
    assert.equal(ledgerItem.tone, "ok");
    assert.equal(ledgerItem.text, "账本：最近 100 条窗口未发现断链（整链校验入口未开放）· 已登记 4682 条 · 窗口末条头 hash eeee5555…");
    assert.equal(base.lastHash, "eeee5555…");
    assert.ok(base.items.some((x) => x.text.includes("取自返回窗口末条，非独立 head 接口")));
    assert.equal(base.items.find((x) => x.id === "policy").text, "策略版本：接口未投影");
    assert.ok(base.items.find((x) => x.id === "checkpoints").text.includes("暂无数据（无检查点接口）"));
    assert.ok(base.items.find((x) => x.id === "evidence-ledger-scope").text.includes("最近窗口内（≤100 条）verification.applied 2 条"));
    assert.deepEqual(base.tokens, { available: true, input: 1230, output: 347 });
    assert.ok(base.items.find((x) => x.id === "tokens").text.includes("本组任务已登记节点用量之和（非费用账单）"));
    assert.equal(base.summary, "底座：账本 4682 条 · 最近窗口未发现断链 · 策略版本未投影");
    assert.ok(!JSON.stringify(base).includes("不应出现"));
  });

  test("verified===false → danger 窗口验链未通过；缺失 → 本次未加载；不按对象解析", () => {
    const failed = groupLayersView(entry, { verified: false, ledger: [], ledgerTotal: 10, ledgerLimit: 100 }).base;
    assert.equal(failed.items.find((x) => x.id === "ledger").tone, "danger");
    assert.ok(failed.items.find((x) => x.id === "ledger").text.includes("窗口验链未通过"));
    assert.equal(failed.summary.includes("窗口验链未通过"), true);
    for (const missing of [undefined, null, { ok: true, length: 3 }]) {
      const b = groupLayersView(entry, { verified: missing, ledger: [{ kind: "x", hash: "h" }], ledgerTotal: 10, ledgerLimit: 100 }).base;
      assert.equal(b.verified, null);
      assert.ok(b.items.find((x) => x.id === "ledger").text.includes("本次未加载"));
      assert.ok(b.summary.includes("本次未加载"));
    }
    const emptyWindow = groupLayersView(entry, { verified: true, ledger: [], ledgerTotal: 10, ledgerLimit: 100 }).base;
    assert.ok(emptyWindow.items.find((x) => x.id === "ledger").text.includes("账本窗口暂无数据"));
    const noTasks = groupLayersView(w64Entry({ tasks: [] }), { verified: true, ledger: [], ledgerTotal: 0, ledgerLimit: 100 }).base;
    assert.deepEqual(noTasks.tokens, { available: false, input: 0, output: 0 });
    assert.ok(noTasks.items.find((x) => x.id === "tokens").text.includes("暂无数据"));
  });
});

// ==================== W65A 人类委托人案头：纯模型、模板、时间线分类 ====================
describe("W65A 用户案头模型（chairmanDeskModel）", () => {
  const NOW = Date.parse("2026-12-17T12:00:00.000Z");
  // 相对当前时钟构造，避免固定日期过期后 chairmanDeskModel 按真实 Date.now() 判过期而误红。
  const FUTURE = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();
  const FUTURE2 = new Date(Date.now() + 48 * 60 * 60 * 1000).toISOString();
  const PAST = "2026-12-16T08:00:00.000Z";
  function deepFreeze(value) {
    if (!value || typeof value !== "object") return value;
    if (Object.isFrozen(value)) return value;
    Object.freeze(value);
    for (const key of Object.keys(value)) deepFreeze(value[key]);
    return value;
  }
  function call(input) {
    deepFreeze(input);
    const before = input === undefined ? undefined : JSON.stringify(input);
    const model = w65Model.chairmanDeskModel(input);
    if (before !== undefined) assert.equal(JSON.stringify(input), before, "chairmanDeskModel 不得修改输入");
    return model;
  }

  test("缺失/未 ready/坏投影一律回退旧路径，且不伪造 0 条历史", () => {
    const loading = call({ state: undefined, attention: undefined, now: NOW, loading: true });
    assert.equal(loading.source, "fallback");
    assert.equal(loading.loading, true);
    assert.equal(loading.counts.actionable, 0);
    assert.equal(loading.recent.available, false);
    assert.equal(loading.recent.total, null);

    const bare = call({ state: { campaigns: [] }, now: NOW });
    assert.equal(bare.source, "fallback");
    assert.equal(bare.recent.total, null, "账本缺失不能当作 0 条历史");
    assert.equal(bare.recent.available, false);
    assert.equal(bare.notices.ledgerReady, false);
    assert.equal(bare.notices.partial, true);

    const warming = call({ state: { campaigns: [], duty: { items: [] }, decisionDesk: { version: 1, ready: false } }, now: NOW });
    assert.equal(warming.source, "fallback");
    assert.equal(warming.warming, true);
    assert.equal(warming.notices.warming, true);

    for (const bad of [
      { version: 2, ready: true, pending: { sign: [], ack: [], decide: [], accept: [] }, counts: { sign: 0, ack: 0, decide: 0, accept: 0, actionable: 0 }, recentDecisions: [] },
      { version: 1, ready: true, pending: null, counts: { action: 0 }, recentDecisions: [] },
      { version: 1, ready: true, pending: { sign: [], ack: [], decide: [], accept: [] }, counts: { sign: 0 }, recentDecisions: [] },
      { version: 1, ready: true, pending: { sign: [], ack: [], decide: [], accept: [] }, counts: { sign: 0, ack: 0, decide: 0, accept: 0, actionable: 0 }, recentDecisions: {} },
    ]) {
      const model = call({ state: { campaigns: [], duty: { items: [] }, ledger: [], decisionDesk: bad }, now: NOW });
      assert.equal(model.source, "fallback", "非法 decisionDesk 不能走 live");
    }
    assert.deepEqual(call(null), {
      source: "fallback",
      pending: { sign: [], ack: [], decide: [], accept: [] },
      counts: { sign: 0, ack: 0, decide: 0, accept: 0, actionable: 0 },
      recent: { items: [], total: null, window: "last100", hasMore: false, available: false },
      notices: {
        degradedReason: "state_unavailable", warming: false, stateReady: false, attentionReady: false,
        attentionLoading: false, attentionError: null, dutyReady: false, campaignsReady: false,
        ledgerReady: false, ledgerWindow: null, approvalDetailMissing: false, partial: true, live: false,
      },
      degradedReason: "state_unavailable",
      warming: false,
      loading: false,
    });
  });

  test("ready===true 有效投影整体走 live，不混入 fallback 的 duty/attention/ledger", () => {
    const key = (s) => "dk-live-" + s;
    const decisionDesk = {
      version: 1, ready: true, generatedAt: "2026-12-17T11:59:00.000Z", scope: "all",
      pending: {
        sign: [{ key: key("sign"), campaignId: "c-sign", kind: "approval", itemId: "req-9", title: "第三个线上发布", whyCode: "irreversible-sign", risk: "r3", deadline: FUTURE, actionable: true }],
        ack: [{ key: key("ack"), campaignId: "c-ack", kind: "ack", itemId: "rep-3", reportId: "rep-3", title: "第四个 P0 汇报", whyCode: "p0-ack", ackState: "gate-blocked", requiresAck: true, escalated: false, ackUnblocks: true, deadline: FUTURE, actionable: true }],
        decide: [
          { key: key("approval"), campaignId: "c-app", kind: "approval", itemId: "req-2", title: "第二个普通审批", whyCode: "approval-pending", risk: "r2", actionable: true },
          { key: key("question"), campaignId: "c-q", kind: "question", itemId: "q-2", title: "第二个普通问题", whyCode: "question-open", reversible: true, canConversationDraft: true, options: [{ label: "通过方案", value: "approve" }, { label: "撤回", value: "abandon" }], actionable: true },
        ],
        accept: [{ key: key("accept"), campaignId: "c-acc", kind: "accept", itemId: "delivery", title: "第五个待验收交付", whyCode: "delivery-pending", deadline: null, actionable: true }],
      },
      counts: { sign: 1, ack: 1, decide: 2, accept: 1, actionable: 5 },
      recentDecisions: [
        { seq: 52, at: "2026-12-17T11:50:00.000Z", kind: "approval", campaignId: "c-sign", title: "第三个线上发布", result: "approved", actorKind: "human", via: "panel", isHumanDecision: true, risk: "r3" },
        { seq: 51, at: "2026-12-17T11:40:00.000Z", kind: "report", campaignId: "c-ack", title: "第四个 P0 汇报", result: "acked", actorKind: "human", via: "conversation", isHumanDecision: true },
      ],
      recentLimit: 30, recentHasMore: false, scannedSeq: 60, totalScanned: 60,
    };
    const state = {
      decisionDesk,
      campaigns: [{ id: "c-old", objective: "旧摘要", status: "delivered" }],
      duty: { items: [{ campaignId: "c-old", kind: "p0.unacked", state: "open", payload: { reportId: "rep-old" } }] },
      ledger: [{ seq: 99, at: "2026-12-17T11:00:00.000Z", kind: "approval.granted", campaignId: "c-old", payload: { actor: { kind: "human" }, risk: "r2" } }],
    };
    const attention = { loadedAt: Date.now(), items: [{ campaign: { id: "c-attn", objective: "旧待决策", approvals: [{ requestId: "req-8", risk: "r3", state: "pending", actionable: true }], questions: [] } }] };
    const model = call({ state, attention, now: NOW });
    assert.equal(model.source, "live");
    assert.equal(model.loading, false);
    assert.equal(model.counts.actionable, 5);
    assert.deepEqual(model.counts, { sign: 1, ack: 1, decide: 2, accept: 1, actionable: 5 });
    assert.deepEqual(model.pending.sign.map((x) => x.campaignId), ["c-sign"]);
    assert.deepEqual(model.pending.ack.map((x) => x.campaignId), ["c-ack"]);
    assert.deepEqual(model.pending.decide.map((x) => x.kind), ["approval", "question"]);
    assert.deepEqual(model.pending.accept.map((x) => x.campaignId), ["c-acc"]);
    assert.equal(model.pending.ack[0].ackUnblocks, true);
    assert.deepEqual(model.recent.items.map((x) => x.seq), [52, 51]);
    assert.equal(model.recent.total, 2);
    assert.equal(model.recent.window, "decisionDesk");
    assert.equal(model.recent.hasMore, false);
    assert.equal(model.recent.available, true);
    assert.equal(model.notices.live, true);
    assert.equal(model.notices.partial, false);
    assert.equal(model.notices.ledgerReady, true, "live 自报就绪，不依赖回退账本窗口");
    assert.equal(JSON.stringify(model).includes("c-old"), false, "fallback 的旧 duty/ledger 不能混入 live");
    assert.equal(JSON.stringify(model).includes("c-attn"), false, "fallback 的旧 attention 不能混入 live");
    assert.equal(decisionDesk.pending.sign[0].title, "第三个线上发布");

    const more = call({ state: { decisionDesk: Object.assign({}, decisionDesk, { recentHasMore: true }) }, now: NOW });
    assert.equal(more.recent.hasMore, true);
    const withNonHuman = call({ state: { decisionDesk: Object.assign({}, decisionDesk, { recentDecisions: decisionDesk.recentDecisions.concat([{ seq: 50, at: "2026-12-17T10:00:00.000Z", kind: "approval", campaignId: "c-self", title: "自决", result: "approved", actorKind: "projectOwner", via: "self", isHumanDecision: false }]) }) }, now: NOW });
    assert.deepEqual(withNonHuman.recent.items.map((x) => x.seq), [52, 51], "非人类拍板不进主列表");
    const expired = call({ state: { decisionDesk: Object.assign({}, decisionDesk, { pending: Object.assign({}, decisionDesk.pending, { decide: [{ key: "dk-x", campaignId: "c-x", kind: "approval", itemId: "req-x", title: "过期", whyCode: "approval-pending", risk: "r2", deadline: PAST, actionable: true }] }) }) }, now: NOW });
    assert.equal(expired.pending.decide.length, 0, "过期审批不渲染");
    assert.equal(expired.counts.actionable, 3, "签名 1 + 汇报 1 + 验收 1；过期项不进计数");
  });

  test("fallback 四桶：R3/不可逆问题入 sign，普通审批与可逆问题入 decide，终态与过期剔除", () => {
    const attention = {
      loadedAt: 123,
      items: [
        {
          campaign: {
            id: "c-one", status: "running", objective: "上线发布窗口",
            approvals: [
              { requestId: "req-r3", risk: "r3", state: "pending", expiresAt: FUTURE, actionable: true },
              { requestId: "req-r2", risk: "r2", state: "pending", expiresAt: FUTURE2, actionable: true },
              { requestId: "req-old", risk: "r2", state: "pending", expiresAt: PAST, actionable: true },
              { requestId: "req-done", risk: "r2", state: "granted", actionable: true },
              { requestId: "req-deferred", risk: "r2", state: "pending", actionable: false },
            ],
            questions: [
              { id: "q-irrev", kind: "risk", text: "不可逆选择", reversible: false, state: "open", expiresAt: FUTURE, actionable: true, options: [{ id: "approve", label: "同意" }] },
              { id: "q-defer", text: "延后等签字", reversible: true, deferral: true, state: "open", actionable: true, options: [{ id: "approve", label: "同意" }] },
              { id: "q-normal", text: "选方案", reversible: true, state: "open", expiresAt: FUTURE, actionable: true, options: [{ id: "approve", label: "通过方案" }, { id: "revise", label: "修订" }, { id: "bad value", label: "非法" }] },
              { id: "q-noopt", text: "无符号选项", reversible: true, state: "open", actionable: true, options: [{ id: "x y z", label: "非法" }] },
              { id: "q-expired", text: "过期问题", reversible: true, state: "open", expiresAt: PAST, actionable: true, options: [{ id: "approve", label: "通过" }] },
            ],
          },
        },
        { campaign: { id: "c-done", status: "completed", objective: "已完成", approvals: [{ requestId: "req-c", risk: "r3", state: "pending", actionable: true }], questions: [{ id: "q-c", reversible: false, state: "open", actionable: true }] } },
      ],
    };
    const state = { campaigns: [], duty: { items: [] }, ledger: [] };
    const model = call({ state, attention, now: NOW });
    assert.equal(model.source, "fallback");
    assert.ok(model.counts.sign >= 3);
    const signApproval = model.pending.sign.find((x) => x.itemId === "req-r3");
    assert.ok(signApproval);
    assert.equal(signApproval.kind, "approval");
    assert.equal(signApproval.whyCode, "irreversible-sign");
    assert.equal(signApproval.risk, "r3");
    assert.equal(w65Model.buildQuestionReply(signApproval, "approve"), null, "签字卡无代调模板");
    for (const qid of ["q-irrev", "q-defer"]) {
      const it = model.pending.sign.find((x) => x.itemId === qid);
      assert.ok(it, qid + " 入 sign");
      assert.equal(it.kind, "question");
      assert.equal(it.canConversationDraft, false);
      assert.equal(w65Model.buildQuestionReply(it, "approve"), null, "R3/延后问题绝不生成放行模板");
    }
    const decideApproval = model.pending.decide.find((x) => x.itemId === "req-r2");
    assert.equal(decideApproval.kind, "approval");
    assert.equal(decideApproval.whyCode, "approval-pending");
    assert.equal(w65Model.buildQuestionReply(decideApproval, "approve"), null, "审批不走问题模板");
    const q = model.pending.decide.find((x) => x.itemId === "q-normal");
    assert.deepEqual(q.options, [{ label: "通过方案", value: "approve" }, { label: "修订", value: "revise" }]);
    assert.equal(q.canConversationDraft, true);
    assert.equal(model.pending.decide.find((x) => x.itemId === "q-noopt").canConversationDraft, false);
    assert.equal(model.pending.decide.some((x) => x.itemId === "q-noopt" && Array.isArray(x.options) && x.options.length), false);
    const ids = [...model.pending.sign, ...model.pending.decide].map((x) => x.itemId);
    for (const excluded of ["req-old", "req-done", "req-deferred", "q-expired", "req-c", "q-c"]) assert.equal(ids.includes(excluded), false, excluded + " 不应出现");
    assert.match(model.pending.sign[0].key, /^dk[a-z0-9]+$/);
    assert.equal(model.pending.sign[0].key.includes("c-one"), false, "key 不透明且不含 campaignId");
    assert.equal(JSON.stringify(model).includes("c-one\",\"title"), false);
    // 标题来自 campaigns 摘要，attention 里的旧摘要不覆盖
    const withSummary = call({ state: { campaigns: [{ id: "c-one", objective: "摘要里的短标题", status: "running" }], duty: { items: [] }, ledger: [] }, attention, now: NOW });
    assert.equal(withSummary.pending.sign[0].title, "摘要里的短标题");
  });

  test("fallback P0：只认真实 unacked duty，gate-blocked 可确认，已确认/已失效/非法/终态剔除", () => {
    const campaigns = [
      { id: "c-385", objective: "交付验收演示", status: "blocked", blocked: { code: "REPORT_GATE" }, reports: [{ reportId: "rep-385", kind: "p0", ackState: "gate-blocked", requiresAck: true, ackDeadline: FUTURE }] },
      { id: "c-final", objective: "收口卡住", status: "blocked", blocked: { code: "finalize_blocked" }, reports: [{ reportId: "rep-final", kind: "p0", ackState: "unacked", requiresAck: false }] },
      { id: "c-sup", objective: "旧汇报已被取代", status: "running", reports: [{ reportId: "rep-sup", kind: "p0", ackState: "superseded" }] },
      { id: "c-acked", objective: "已确认的回执", status: "running", reports: [{ reportId: "rep-acked", kind: "p0", ackState: "acked" }] },
      { id: "c-done", objective: "终态任务", status: "completed", reports: [{ reportId: "rep-done", kind: "p0", ackState: "unacked" }] },
    ];
    const duty = {
      items: [
        { campaignId: "c-final", kind: "p0.unacked", state: "open", payload: { reportId: "rep-final", ackDeadline: FUTURE } },
        { campaignId: "c-385", kind: "p0.unacked", state: "escalated", payload: { reportId: "rep-385", ackDeadline: FUTURE } },
        { campaignId: "c-sup", kind: "p0.unacked", state: "open", payload: { reportId: "rep-sup" } },
        { campaignId: "c-acked", kind: "p0.unacked", state: "acked", payload: { reportId: "rep-acked" } },
        { campaignId: "c-done", kind: "p0.unacked", state: "open", payload: { reportId: "rep-done" } },
        { campaignId: "c-final", kind: "p0.unacked", state: "open", payload: { reportId: "../bad id" } },
        { campaignId: "c-final", kind: "p0.unacked", state: "superseded", payload: { reportId: "rep-sup-2" } },
        { campaignId: "c-final", kind: "p0.other", state: "open", payload: { reportId: "rep-other" } },
      ],
      summary: { open: 9, acked: 0 },
    };
    const model = call({ state: { campaigns, duty, ledger: [] }, attention: { items: [], loadedAt: 1 }, now: NOW });
    assert.equal(model.pending.ack.length, 2);
    const gate = model.pending.ack.find((x) => x.campaignId === "c-385");
    assert.ok(gate);
    assert.equal(gate.kind, "report");
    assert.equal(gate.reportId, "rep-385");
    assert.equal(gate.itemId, "rep-385");
    assert.equal(gate.ackState, "gate-blocked");
    assert.equal(gate.ackUnblocks, true);
    assert.equal(gate.requiresAck, true);
    assert.equal(gate.escalated, true);
    assert.equal(gate.deadline, FUTURE);
    assert.equal(gate.whyCode, "p0-ack");
    assert.equal(gate.title, "交付验收演示");
    const final = model.pending.ack.find((x) => x.campaignId === "c-final");
    assert.ok(final);
    assert.equal(final.ackState, "unacked");
    assert.equal(final.ackUnblocks, false, "finalize_blocked 不能被标成可解封");
    assert.equal(final.requiresAck, false);
    assert.equal(final.escalated, false);
    assert.deepEqual(model.pending.ack.map((x) => x.campaignId), ["c-385", "c-final"], "可解封/升级的 P0 优先");
    assert.equal(w65Model.buildReportAckReply(gate), "请调用 cluster_report_ack 确认汇报：campaignId=c-385，reportId=rep-385。这是我本人的确认。");
    const counts = model.counts;
    assert.equal(counts.ack, 2);
    assert.equal(counts.actionable, counts.sign + counts.ack + counts.decide + counts.accept);
  });

  test("fallback 待验收：只取未裁决交付，排除已验收/拒收/取消/终态", () => {
    const state = {
      duty: { items: [] }, ledger: [],
      campaigns: [
        { id: "c-delivered", objective: "待验收交付甲", status: "delivered", reportedAt: PAST, delivery: { state: "delivered", deliveredAt: PAST } },
        { id: "c-delivery-only", objective: "待验收交付乙", status: "running", delivery: { state: "delivered", deliveredAt: FUTURE } },
        { id: "c-accepted", objective: "已验收", status: "delivered", delivery: { state: "accepted" } },
        { id: "c-rejected", objective: "已拒收", status: "delivered", delivery: { state: "rejected" } },
        { id: "c-cancelled", objective: "取消", status: "cancelled", delivery: { state: "delivered" } },
        { id: "c-flag-rejected", objective: "标记拒收", status: "delivered", rejected: true },
        { id: "c-running", objective: "在跑", status: "running", delivery: { state: "pending" } },
      ],
    };
    const attention = { items: [], loadedAt: 1 };
    const model = call({ state, attention, now: NOW });
    assert.equal(model.pending.accept.length, 2);
    const a = model.pending.accept.find((x) => x.campaignId === "c-delivered");
    assert.ok(a);
    assert.equal(a.kind, "delivery");
    assert.equal(a.whyCode, "delivery-pending");
    assert.equal(a.deadline, null);
    assert.equal(a.deliveredAt, PAST);
    const b = model.pending.accept.find((x) => x.campaignId === "c-delivery-only");
    assert.ok(b);
    assert.equal(model.pending.accept[0].campaignId, "c-delivered", "先交付的先验收");
    assert.equal(w65Model.buildDeliveryDraft(a, { verdict: "accept" }), "验收通过 c-delivered。");
    assert.equal(model.counts.accept, 2);
    assert.equal(model.counts.actionable, 2);
  });

  test("fallback 空态：所有来源就绪才安静为空；ledger 缺失/未加载不伪造空历史", () => {
    const ready = call({ state: { campaigns: [], duty: { items: [] }, ledger: [] }, attention: { items: [], loadedAt: 1 }, now: NOW });
    assert.equal(ready.counts.actionable, 0);
    assert.equal(ready.recent.total, 0);
    assert.equal(ready.recent.available, true);
    assert.equal(ready.notices.attentionReady, true);
    assert.equal(ready.notices.partial, false);
    assert.equal(ready.notices.ledgerReady, true);
    const missingDuty = call({ state: { campaigns: [], ledger: [] }, attention: { items: [], loadedAt: 1 }, now: NOW });
    assert.equal(missingDuty.notices.partial, true);
    assert.equal(missingDuty.notices.dutyReady, false);
    const projected = call({ state: { campaigns: [], duty: { items: [] }, ledger: [], ledgerProjected: false }, attention: { items: [], loadedAt: 1 }, now: NOW });
    assert.equal(projected.recent.total, null);
    assert.equal(projected.recent.available, false);
    assert.equal(projected.notices.ledgerReady, false);
    const refreshing = call({ state: { campaigns: [], duty: { items: [] }, ledger: [] }, attention: { items: [], loadedAt: 1, loading: true }, now: NOW });
    assert.equal(refreshing.notices.attentionReady, true, "后台刷新中保留旧明细可见性");
  });
});

describe("W65A 案头模板与文本净化", () => {
  test("buildReportAckReply 逐字模板；仅可确认的汇报项", () => {
    const ack = { campaignId: "c-385", reportId: "rep-1797", itemId: "rep-1797", kind: "ack", ackState: "gate-blocked", title: "交付验收" };
    assert.equal(w65Model.buildReportAckReply(ack), "请调用 cluster_report_ack 确认汇报：campaignId=c-385，reportId=rep-1797。这是我本人的确认。");
    assert.equal(w65Model.buildReportAckReply(Object.assign({}, ack, { kind: "report" })), "请调用 cluster_report_ack 确认汇报：campaignId=c-385，reportId=rep-1797。这是我本人的确认。");
    assert.equal(w65Model.buildReportAckReply(Object.assign({}, ack, { reportId: undefined })), "请调用 cluster_report_ack 确认汇报：campaignId=c-385，reportId=rep-1797。这是我本人的确认。");
    for (const bad of [
      null,
      Object.assign({}, ack, { kind: "approval" }),
      Object.assign({}, ack, { kind: "question", questionId: "q-1" }),
      Object.assign({}, ack, { ackState: "acked" }),
      Object.assign({}, ack, { ackState: "superseded" }),
      Object.assign({}, ack, { superseded: true }),
      Object.assign({}, ack, { reportId: "rep bad" }),
      Object.assign({}, ack, { reportId: undefined, itemId: undefined }),
      Object.assign({}, ack, { campaignId: "c 1" }),
      Object.assign({}, ack, { campaignId: "" }),
    ]) {
      assert.equal(w65Model.buildReportAckReply(bad), null);
    }
  });

  test("buildQuestionReply 逐字模板；R3/不可逆/延后/审批/非法选项一律 null", () => {
    const q = {
      campaignId: "c-q", questionId: "q-1", itemId: "q-1", kind: "question", reversible: true,
      canConversationDraft: true, whyCode: "question-open",
      options: [{ label: "通过方案", value: "approve" }, { label: "撤回方案", value: "abandon" }],
    };
    assert.equal(w65Model.buildQuestionReply(q, q.options[0]), "请调用 cluster_answer 回答 c-q 的问题 q-1：选择选项「通过方案」（option id=approve）。");
    assert.equal(w65Model.buildQuestionReply(q, "abandon"), "请调用 cluster_answer 回答 c-q 的问题 q-1：选择选项「撤回方案」（option id=abandon）。");
    assert.equal(w65Model.buildQuestionReply(q, 0), "请调用 cluster_answer 回答 c-q 的问题 q-1：选择选项「通过方案」（option id=approve）。");
    for (const bad of [
      null,
      Object.assign({}, q, { kind: "approval", risk: "r3" }),
      Object.assign({}, q, { kind: "approval", risk: "r2" }),
      Object.assign({}, q, { reversible: false }),
      Object.assign({}, q, { deferral: true }),
      Object.assign({}, q, { whyCode: "irreversible-sign" }),
      Object.assign({}, q, { canConversationDraft: false }),
      Object.assign({}, q, { questionId: "q 1", itemId: "q 1" }),
    ]) {
      assert.equal(w65Model.buildQuestionReply(bad, q.options[0]), null);
    }
    assert.equal(w65Model.buildQuestionReply(q, { label: "注入", value: "approve\n乱写" }), null);
    assert.equal(w65Model.buildQuestionReply(q, { label: "未列出", value: "other" }), null);
    assert.equal(w65Model.buildQuestionReply(q, null), null);
    assert.equal(w65Model.buildQuestionReply(Object.assign({}, q, { options: [] }), "approve"), null);
  });

  test("buildDeliveryDraft 验收/拒收模板，拒收原因净化换行并限长，空原因用占位", () => {
    const item = { campaignId: "c-del", kind: "delivery", itemId: "delivery", title: "交付" };
    assert.equal(w65Model.buildDeliveryDraft(item, { verdict: "accept" }), "验收通过 c-del。");
    assert.equal(w65Model.buildDeliveryDraft(item, { verdict: "reject", reason: "预算\n超支\u0000" }), "拒收 c-del。原因：预算 超支");
    assert.equal(w65Model.buildDeliveryDraft(item, { verdict: "reject", reason: "" }), "拒收 c-del。原因：（请补充）");
    assert.equal(w65Model.buildDeliveryDraft(item, { verdict: "reject" }), "拒收 c-del。原因：（请补充）");
    const long = w65Model.buildDeliveryDraft(item, { verdict: "reject", reason: "超".repeat(120) });
    assert.ok(long.startsWith("拒收 c-del。原因："));
    assert.ok(Array.from(long.slice("拒收 c-del。原因：".length)).length <= 81, "原因截断到合理长度");
    assert.equal(w65Model.buildDeliveryDraft(item, { verdict: "reject", reason: "窗口\n\n\n\n\n\n\n\n\n\n结束" }).includes("\n"), false);
    assert.equal(w65Model.buildDeliveryDraft(item, { verdict: "maybe" }), null);
    assert.equal(w65Model.buildDeliveryDraft({ campaignId: "bad id" }, { verdict: "accept" }), null);
    assert.equal(w65Model.buildDeliveryDraft(null, { verdict: "accept" }), null);
  });

  test("deskSafeTitle 去控制符/URL/路径/session/密钥并截断显示宽度，空值给未命名任务", () => {
    const raw = "上线前检查 https://secret.example.com/a?token=abc\n/Users/alice/private/repo\u0000 session-1234567890abcdef sk-abcdefghijklmnopqrstuvwxyz0123456789";
    const out = w65Model.deskSafeTitle(raw);
    assert.equal(out.includes("https://"), false);
    assert.equal(out.includes("secret.example.com"), false);
    assert.equal(out.includes("/Users/alice"), false);
    assert.equal(out.includes("session-1234567890abcdef"), false);
    assert.equal(out.includes("sk-abcdefghijklmnopqrstuvwxyz"), false);
    assert.equal(/[\n\r\u0000]/.test(out), false);
    assert.ok(out.length > 0);
    const long = w65Model.deskSafeTitle("汉字🎯".repeat(30));
    const width = Array.from(long).reduce((n, ch) => n + (/[\u1100-\u115f\u2e80-\ua4cf\uac00-\ud7a3\uf900-\ufaff\ufe30-\ufe4f\uff00-\uff60\uffe0-\uffe6]/.test(ch) || ch.codePointAt(0) > 0xffff ? 2 : 1), 0);
    assert.ok(width <= 41, "截断后显示宽度不超过阈值+省略号，实际 " + width);
    assert.ok(long.endsWith("…"));
    assert.equal(w65Model.deskSafeTitle(""), "未命名任务");
    assert.equal(w65Model.deskSafeTitle(null), "未命名任务");
    assert.equal(w65Model.deskSafeTitle(" \n\t "), "未命名任务");
    const obj = { objective: "保持只读" };
    Object.freeze(obj);
    assert.equal(w65Model.deskSafeTitle(obj.objective), "保持只读");
  });
});

describe("W65A 时间线回退分类（recentDecisionsFromLedger）", () => {
  const NOW = Date.parse("2026-12-17T12:00:00.000Z");
  const campaigns = [{ id: "c1", objective: "发布窗口" }, { id: "c2", objective: "另一任务" }];
  test("只收人类拍板，来源与结果按真实字段区分，排除自决/代理/噪音", () => {
    const ledger = [
      { seq: 1, at: "2026-12-17T01:00:00.000Z", kind: "approval.granted", campaignId: "c1", payload: { approver: "human", risk: "r3", action: "deploy", scope: "secret-scope-value", answer: "secret-answer-value" } },
      { seq: 2, at: "2026-12-17T01:01:00.000Z", kind: "approval.granted", campaignId: "c1", payload: { actor: { kind: "human" }, risk: "r2" } },
      { seq: 3, at: "2026-12-17T01:02:00.000Z", kind: "approval.self-decided", campaignId: "c1", payload: { approver: "supervisor", selfDecided: true, risk: "r2" } },
      { seq: 4, at: "2026-12-17T01:03:00.000Z", kind: "approval.granted", campaignId: "c1", payload: { actor: { kind: "system" }, risk: "r2" } },
      { seq: 5, at: "2026-12-17T01:04:00.000Z", kind: "question.answered", campaignId: "c1", payload: { questionId: "q-1", actor: { kind: "human" }, effect: "approve", answer: "secret-answer-value" } },
      { seq: 6, at: "2026-12-17T01:05:00.000Z", kind: "question.answered", campaignId: "c1", payload: { questionId: "q-2", by: "human", effect: "revise", answer: "secret-answer-value" } },
      { seq: 7, at: "2026-12-17T01:06:00.000Z", kind: "question.answered", campaignId: "c1", payload: { questionId: "q-3", by: "human", effect: "abandon" } },
      { seq: 8, at: "2026-12-17T01:07:00.000Z", kind: "question.answered", campaignId: "c1", payload: { questionId: "q-4", by: "human", answer: "只有文字" } },
      { seq: 9, at: "2026-12-17T01:08:00.000Z", kind: "question.answered", campaignId: "c1", payload: { questionId: "q-5", by: "projectOwner", actor: { kind: "projectOwner" }, effect: "approve", answer: "secret-answer-value" } },
      { seq: 10, at: "2026-12-17T01:09:00.000Z", kind: "question.answered", campaignId: "c1", payload: { questionId: "q-6", by: "agent-1", effect: "approve" } },
      { seq: 11, at: "2026-12-17T01:10:00.000Z", kind: "campaign.report.acked", campaignId: "c1", payload: { reportId: "rep-1", ackBy: "human:message:m-1", via: "conversation", text: "secret-answer-value" } },
      { seq: 12, at: "2026-12-17T01:11:00.000Z", kind: "campaign.report.acked", campaignId: "c2", payload: { reportId: "rep-2", ackBy: "human:panel", via: "panel" } },
      { seq: 13, at: "2026-12-17T01:12:00.000Z", kind: "campaign.report.acked", campaignId: "c2", payload: { reportId: "rep-3", ackBy: "project-owner-1", via: "panel" } },
      { seq: 14, at: "2026-12-17T01:13:00.000Z", kind: "campaign.report.acked", campaignId: "c2", payload: { reportId: "rep-4", ackBy: "human", via: "conversation", messageId: "m-9" } },
      { seq: 15, at: "2026-12-17T01:14:00.000Z", kind: "campaign.accepted", campaignId: "c2", payload: { by: "human", messageId: "m-2", reason: "secret-reason-value" } },
      { seq: 16, at: "2026-12-17T01:15:00.000Z", kind: "campaign.rejected", campaignId: "c2", payload: { by: "human", reason: "secret-reason-value" } },
      { seq: 17, at: "2026-12-17T01:16:00.000Z", kind: "campaign.accepted", campaignId: "c2", payload: { by: "projectOwner", messageId: "m-3" } },
      { seq: 18, at: "2026-12-17T01:17:00.000Z", kind: "campaign.rejected", campaignId: "c2", payload: { by: "human", messageId: "m-4", reason: "secret-reason-value" } },
      { seq: 19, at: "2026-12-17T01:18:00.000Z", kind: "node.result", campaignId: "c1", payload: { answer: "secret-answer-value" } },
      { seq: 20, at: "2026-12-17T01:19:00.000Z", kind: "campaign.created", campaignId: "c1", payload: { actor: { kind: "human" } } },
    ];
    Object.freeze(ledger);
    const recent = w65Model.recentDecisionsFromLedger(ledger, campaigns, { now: NOW });
    assert.equal(recent.ready, true);
    assert.equal(recent.ledgerReady, true);
    assert.equal(recent.window, "last100");
    assert.deepEqual(recent.items.map((x) => x.seq).sort((a, b) => a - b), [1, 2, 5, 6, 7, 8, 11, 12, 14, 15, 16, 18]);
    const bySeq = Object.fromEntries(recent.items.map((x) => [x.seq, x]));
    assert.equal(bySeq[1].result, "approved");
    assert.equal(bySeq[1].actorKind, "human");
    assert.equal(bySeq[1].via, "legacy");
    assert.equal(bySeq[1].kind, "approval");
    assert.equal(bySeq[1].risk, "r3");
    assert.equal(bySeq[2].actorKind, "human");
    assert.equal(bySeq[2].via, "panel");
    assert.equal(bySeq[5].result, "approved");
    assert.equal(bySeq[5].kind, "question");
    assert.equal(bySeq[5].via, "panel");
    assert.equal(bySeq[6].result, "revised");
    assert.equal(bySeq[7].result, "abandoned");
    assert.equal(bySeq[8].result, "answered");
    assert.equal(bySeq[11].kind, "report");
    assert.equal(bySeq[11].result, "acked");
    assert.equal(bySeq[11].actorKind, "human");
    assert.equal(bySeq[11].via, "conversation");
    assert.equal(bySeq[12].actorKind, "human");
    assert.equal(bySeq[12].via, "panel");
    assert.equal(bySeq[14].actorKind, "human", "via=conversation 的 P0 回执属于人类会话确认");
    assert.equal(bySeq[14].via, "conversation");
    assert.equal(bySeq[14].isHumanDecision, true);
    assert.equal(bySeq[15].result, "accepted");
    assert.equal(bySeq[15].via, "conversation");
    assert.equal(bySeq[16].result, "rejected");
    assert.equal(bySeq[16].via, "panel");
    assert.equal(bySeq[18].via, "conversation");
    const allowed = ["seq", "at", "kind", "campaignId", "title", "result", "actorKind", "via", "isHumanDecision", "risk"];
    for (const item of recent.items) {
      for (const k of Object.keys(item)) assert.ok(allowed.includes(k), "分类输出不能透传字段 " + k);
    }
    const json = JSON.stringify(recent);
    for (const secret of ["secret-scope-value", "secret-answer-value", "secret-reason-value", "m-2", "messageId", "payload", "only 只有文字"]) assert.equal(json.includes(secret), false, "不得泄露 " + secret);
    assert.ok(recent.items.every((x) => x.isHumanDecision === true && x.campaignId && x.title));
    assert.ok(recent.items.every((x) => !String(x.title).includes("c1") && !String(x.title).includes("c2")), "可见标题不暴露原始 campaignId");
    assert.equal(recent.items[0].seq, 18, "新→旧排序");
    assert.equal(recent.total, 12);
    assert.equal(recent.hasMore, false);
  });

  test("只统计最近 100 条窗口并最多返回 30 条；缺失 ledger 不伪造空历史", () => {
    const missing = w65Model.recentDecisionsFromLedger(undefined, [], { now: NOW });
    assert.equal(missing.total, null);
    assert.equal(missing.ready, false);
    assert.equal(missing.items.length, 0);
    const noise = (seq) => ({ seq, at: "2026-12-17T00:00:00.000Z", kind: "campaign.created", campaignId: "c1", payload: {} });
    const ledger = [1, 2, 3].map((seq) => ({ seq, at: "2026-12-17T00:00:00.000Z", kind: "approval.granted", campaignId: "c1", payload: { actor: { kind: "human" }, risk: "r2" } }));
    for (let seq = 4; seq <= 105; seq += 1) ledger.push(noise(seq));
    // 再补 35 条人类拍板落在窗口内，使窗口内人类记录 > 30
    for (let seq = 106; seq <= 140; seq += 1) ledger.push({ seq, at: "2026-12-17T01:00:00.000Z", kind: "approval.granted", campaignId: "c1", payload: { actor: { kind: "human" }, risk: "r2" } });
    const recent = w65Model.recentDecisionsFromLedger(ledger, campaigns, { now: NOW });
    assert.equal(recent.total, 35, "窗口外的人类拍板不计入");
    assert.equal(recent.items.length, 30);
    assert.equal(recent.hasMore, true);
    assert.equal(recent.items[0].seq, 140);
    assert.equal(recent.items.some((x) => x.seq <= 3), false);
    const inWindow = w65Model.recentDecisionsFromLedger(ledger.slice(-100), campaigns, { now: NOW });
    assert.equal(inWindow.items[0].seq, 140);
  });

  test("构建器对跨桶 kind、已确认标记与 actionable=false 不放行；P0 已过期仍可补确认（仅展示到期）", () => {
    const NOW2 = Date.parse("2026-12-17T12:00:00.000Z");
    const base = { campaignId: "c-b", itemId: "rep-b", reportId: "rep-b", kind: "ack", ackState: "gate-blocked", title: "交付验收" };
    assert.equal(w65Model.buildReportAckReply(base), "请调用 cluster_report_ack 确认汇报：campaignId=c-b，reportId=rep-b。这是我本人的确认。");
    for (const bad of [
      Object.assign({}, base, { kind: "delivery" }),
      Object.assign({}, base, { kind: "question", questionId: "q-1" }),
      Object.assign({}, base, { kind: "delivery", itemId: "delivery" }),
      Object.assign({}, base, { actionable: false }),
      Object.assign({}, base, { acked: true }),
    ]) {
      assert.equal(w65Model.buildReportAckReply(bad, { now: NOW2 }), null);
    }
    // ackDeadline 过期只是催办/停批计时；引擎 ackReport 对 unacked/gate-blocked/旧 null 始终允许补确认。
    const expectedB = "请调用 cluster_report_ack 确认汇报：campaignId=c-b，reportId=rep-b。这是我本人的确认。";
    assert.equal(w65Model.buildReportAckReply(Object.assign({}, base, { deadline: "2026-12-17T11:59:00.000Z" }), { now: NOW2 }), expectedB);
    const expiredR385 = {
      campaignId: "c-385", itemId: "rep-1797510984377", reportId: "rep-1797510984377", kind: "ack",
      ackState: "unacked", requiresAck: false, escaped: false, ackUnblocks: false,
      deadline: "2026-12-17T13:06:24.377Z", actionable: true, title: "任务收口",
    };
    assert.equal(w65Model.buildReportAckReply(expiredR385, { now: Date.parse("2026-12-17T13:38:00.000Z") }),
      "请调用 cluster_report_ack 确认汇报：campaignId=c-385，reportId=rep-1797510984377。这是我本人的确认。");
    assert.ok(w65Model.buildReportAckReply(Object.assign({}, base, { deadline: new Date(Date.now() + 3600000).toISOString() }), { now: NOW2 }));
    const q = {
      campaignId: "c-b", questionId: "q-1", itemId: "q-1", kind: "question", reversible: true,
      canConversationDraft: true, whyCode: "question-open",
      options: [{ label: "通过方案", value: "approve" }, { label: "撤回方案", value: "abandon" }],
    };
    assert.ok(w65Model.buildQuestionReply(q, q.options[0]));
    for (const bad of [
      Object.assign({}, q, { kind: "report" }),
      Object.assign({}, q, { kind: "delivery" }),
      Object.assign({}, q, { kind: "ack" }),
      Object.assign({}, q, { actionable: false }),
      Object.assign({}, q, { deadline: "2026-12-17T11:00:00.000Z" }),
    ]) {
      assert.equal(w65Model.buildQuestionReply(bad, q.options[0], { now: NOW2 }), null);
    }
    const d = { campaignId: "c-b", kind: "accept", itemId: "delivery", title: "交付" };
    assert.equal(w65Model.buildDeliveryDraft(d, { verdict: "accept" }), "验收通过 c-b。");
    assert.equal(w65Model.buildDeliveryDraft(Object.assign({}, d, { kind: "delivery" }), { verdict: "reject", reason: "补证据" }), "拒收 c-b。原因：补证据");
    for (const bad of [
      Object.assign({}, d, { kind: "approval" }),
      Object.assign({}, d, { kind: "ack" }),
      Object.assign({}, d, { kind: "question" }),
      Object.assign({}, d, { actionable: false }),
    ]) {
      assert.equal(w65Model.buildDeliveryDraft(bad, { verdict: "accept" }), null);
    }
  });

  test("fallback 摘要/详情包装不丢字段；问题草稿需可逆且可代调；加载中且无 loadedAt 不算就绪", () => {
    const NOW3 = Date.parse("2026-12-17T12:00:00.000Z");
    const state = {
      campaigns: [{
        summary: { id: "c-w", objective: "封装任务", status: "executing", pendingApprovals: 1, openQuestions: 1 },
        detail: {
          approvals: [{ id: "req-wrap", state: "pending", actionable: true, risk: "r3", action: "deploy", expiresAt: null }],
          questions: [
            { id: "q-wrap", state: "open", actionable: true, expired: false, text: "选哪个", reversible: true, options: [{ id: "approve", label: "通过" }, { id: "revise", label: "调整" }] },
            { id: "q-irrev", state: "open", actionable: true, expired: false, text: "不可逆", reversible: false, options: [{ id: "go", label: "执行" }] },
            { id: "q-deferred", state: "open", actionable: true, expired: false, text: "延后", reversible: true, deferral: true, options: [{ id: "wait", label: "等待" }] },
          ],
        },
      }],
      duty: { items: [{ id: "d-wrap", workspaceId: "w1", campaignId: "c-w", kind: "p0.unacked", state: "open", payload: { reportId: "rep-wrap", ackDeadline: null } }] },
      ledger: [{ seq: 7, at: "2026-12-17T01:00:00.000Z", kind: "campaign.accepted", campaignId: "c-w", payload: { by: "human", messageId: "m-7" } }],
    };
    const attention = {
      loadedAt: 123,
      loading: false,
      items: [{
        campaign: {
          id: "c-w", objective: "封装任务", approvals: [{ id: "req-wrap", state: "pending", actionable: true, risk: "r3", action: "deploy" }],
          questions: state.campaigns[0].detail.questions,
        },
      }],
    };
    Object.freeze(state); Object.freeze(attention);
    const model = w65Model.chairmanDeskModel({ state, attention, now: NOW3 });
    assert.equal(model.source, "fallback");
    assert.equal(model.pending.sign.length, 3, "r3 审批、不可逆问题与延期问题都在签字桶（与引擎 signingRequiredFor 一致）");
    assert.equal(model.pending.decide.length, 1, "只有可逆普通问题进 decide；deferred 不会被当成可代调草稿");
    assert.equal(model.pending.ack.length, 1);
    const q = model.pending.decide[0];
    assert.equal(q.canConversationDraft, true);
    assert.equal(w65Model.buildQuestionReply(q, q.options[0]), "请调用 cluster_answer 回答 c-w 的问题 q-wrap：选择选项「通过」（option id=approve）。");
    assert.equal(model.pending.sign.some((x) => x.kind === "question" && x.canConversationDraft === true), false, "R3/不可逆问题只留面板按钮");
    assert.equal(w65Model.buildQuestionReply(model.pending.sign.find((x) => x.kind === "question"), { value: "go" }), null);
    assert.equal(model.pending.ack[0].ackUnblocks, false);
    assert.equal(model.pending.ack[0].deadline, null);
    assert.equal(model.recent.items.length, 1);
    assert.equal(model.recent.items[0].title, "封装任务");
    assert.equal(model.recent.items[0].via, "conversation");

    const loadingModel = w65Model.chairmanDeskModel({
      state: { campaigns: [], duty: { items: [] }, ledger: [] },
      attention: { items: [], loading: true },
      now: NOW3,
    });
    assert.equal(loadingModel.source, "fallback");
    assert.equal(loadingModel.notices.attentionReady, false);
    assert.equal(loadingModel.notices.attentionLoading, true);
    assert.equal(loadingModel.notices.partial, true, "加载中不得被当作已核对的空案头");
  });
});

describe("W65A 红队回归：净化器、fallback P0 多报告与白名单", () => {
  const NOW = Date.parse("2026-12-17T12:00:00.000Z");
  const FUTURE = "2026-12-17T13:00:00.000Z";
  const PAST = "2026-12-17T11:00:00.000Z";
  const call = (opts) => w65Model.chairmanDeskModel(Object.assign({ now: NOW }, opts));
  test("P0 净化器：fallback ack/recent 标题与问题选项标签不残留中文紧邻路径、原始 campaignId、会话/密钥/相对路径/全角斜杠", () => {
    const secretPath = "/Users/alice/company-secret/roadmap.txt";
    const rawId = "c20261217100941-13d032";
    assert.equal(w65Model.deskSafeTitle("读取" + secretPath + " 后汇报"), "后汇报");
    assert.equal(w65Model.deskSafeTitle("任务 " + rawId + " 清理完毕"), "清理完毕");
    // 无空格时整段含路径的 token 被剥除（宁可少留字也不泄露）；关键是不残留路径
    assert.equal(w65Model.deskSafeTitle("读取" + secretPath + "后继续").includes("alice"), false);
    assert.equal(w65Model.deskSafeTitle("任务" + rawId + "清理完毕"), "清理完毕");
    for (const raw of ["读取/Users/alice/company-secret/roadmap.txt 后汇报", "看../secrets/db.env后决定", "打开src/private/key.pem后继续", "检查C:\\Users\\alice\\secret.txt后汇报", "读取~/.ssh/id_rsa后汇报", "读取／Users／alice／secret后汇报", "读取\\Users\\alice\\secret后汇报"]) {
      const out = w65Model.deskSafeTitle(raw);
      assert.equal(/\/Users|alice|secret|roadmap|key\.pem|id_rsa|\.\.\//i.test(out), false, raw + " 净化后仍含敏感路径片段: " + out);
      assert.equal(/[\/\\~]/.test(out), false, raw + " 净化后仍含路径符号");
    }
    const secretTitle = w65Model.deskSafeTitle("会话session-abcdef123456与projectOwner:project-owner-secret-1234令牌sk-abcdefghijklmnopqrstuvwxyz012345后完成");
    assert.equal(/session-|projectOwner:|sk-/.test(secretTitle), false, "会话/身份/密钥 token 必须剥除: " + secretTitle);
    assert.equal(secretTitle.includes("后完成"), true, "脱敏后仍保留普通的尾部说明文字");
    assert.equal(w65Model.deskSafeTitle("凭据ghp_abcdefghijklmnopqrstuvwxyz012345与AKIAABCDEFGHIJKLMNOP完成后归档").includes("ghp_"), false);
    assert.equal(w65Model.deskSafeTitle("检查sk-proj-abcdefghijklmnopqrstuvwxyz012345后完成").includes("sk-proj"), false);
    assert.equal(w65Model.deskSafeTitle("password=hunter2secret token: abcdef 后完成").includes("hunter2"), false);
    assert.equal(w65Model.deskSafeTitle("Bearer abc.def.ghi-123456 后完成").includes("abc.def"), false);
    assert.equal(w65Model.deskSafeTitle("📄读取" + secretPath + " 后汇报"), "后汇报", "含路径的整段 token 剥除（含其前缀），不泄露路径");
    assert.equal(w65Model.deskSafeTitle("  " + secretPath + " "), "未命名任务");

    const state = {
      campaigns: [{
        id: rawId, status: "blocked", blocked: { code: "REPORT_GATE" },
        objective: "任务 " + rawId + " 读取" + secretPath + " 后汇报",
        reports: [{ id: "rep-safe", kind: "p0", ackState: "gate-blocked", title: "读取" + secretPath + " 的简短标题" }],
      }],
      duty: { items: [{ campaignId: rawId, kind: "p0.unacked", state: "open", payload: { reportId: "rep-safe", ackDeadline: FUTURE } }] },
      ledger: [
        { seq: 9, at: FUTURE, kind: "approval.granted", campaignId: rawId, payload: { actor: { kind: "human" }, risk: "r2" } },
        { seq: 10, at: FUTURE, kind: "question.answered", campaignId: rawId, payload: { by: "human", effect: "revise" } },
      ],
    };
    const attention = {
      loadedAt: 1,
      items: [{ campaign: {
        id: rawId, status: "running", objective: "读取" + secretPath + " 后决定",
        questions: [{ id: "q-safe", kind: "normal", text: "读取" + secretPath + " 的正文", reversible: true, state: "open", actionable: true, options: [
          { id: "approve", label: "读取" + secretPath + " 后同意" },
          { id: "revise", label: "任务 " + rawId + " 修改" },
        ] }],
      } }],
    };
    const model = call({ state, attention });
    assert.equal(model.source, "fallback");
    assert.equal(model.pending.ack.length, 1);
    assert.equal(model.pending.ack[0].title, "后汇报");
    assert.equal(model.pending.decide.length, 1);
    assert.deepEqual(model.pending.decide[0].options, [{ label: "后同意", value: "approve" }, { label: "修改", value: "revise" }]);
    assert.equal(model.recent.items.length, 2);
    assert.ok(model.recent.items.every((x) => x.title === "后汇报"));
    const visible = JSON.stringify({
      ackTitle: model.pending.ack[0].title,
      qTitle: model.pending.decide[0].title,
      qOptions: model.pending.decide[0].options,
      recentTitles: model.recent.items.map((x) => x.title),
    });
    for (const secret of [secretPath, "/Users/alice", "company-secret", "roadmap.txt", rawId, "session-", "sk-abc", "ghp_", "hunter2"]) {
      assert.equal(visible.includes(secret), false, "可见文本不得泄露 " + secret + "：" + visible);
    }
  });

  test("P1 fallback P0：纳入 campaign.reports[].id 的每条未确认 P0；按单条报告判解闸；旧 reportId 兼容；duty-only 保守", () => {
    const state = {
      campaigns: [
        { id: "c-multi", objective: "多份汇报任务", status: "blocked", blocked: { code: "REPORT_GATE" }, reports: [
          { id: "rep-A", kind: "p0", ackState: "gate-blocked", requiresAck: true, ackDeadline: FUTURE },
          { id: "rep-B", kind: "p0", ackState: "unacked", requiresAck: false, ackDeadline: FUTURE },
          { id: "rep-C", kind: "p0", ackState: "acked" },
          { id: "rep-D", kind: "p0", ackState: "superseded" },
          { id: "rep-E", kind: "p0", ackState: "weird" },
          { id: "rep-F", kind: "p0", ackState: "gate-blocked", superseded: true },
          { id: "rep-G", kind: "p2", ackState: "gate-blocked" },
          { id: "rep-H", kind: "p0" },
        ] },
        { id: "c-legacy", objective: "旧字段任务", status: "blocked", blocked: { code: "REPORT_GATE" }, reports: [
          { reportId: "rep-old", kind: "p0", ackState: "gate-blocked", requiresAck: true },
          { reportId: "rep-old-acked", kind: "p0", ackState: "acked" },
        ] },
        { id: "c-dutyonly", objective: "仅 duty 的任务", status: "blocked", blocked: { code: "REPORT_GATE" }, reports: [] },
        { id: "c-mismatch", objective: "报告已确认只剩余 duty", status: "running", reports: [{ id: "rep-M", kind: "p0", ackState: "acked" }] },
        { id: "c-rawtitle", objective: "任务 c20261217100941-13d032 读取/Users/alice/company-secret/roadmap.txt", status: "running", reports: [
          { id: "rep-title", kind: "p0", ackState: "unacked", title: "读取/Users/alice/company-secret/roadmap.txt 后的安全标题" },
        ] },
        { id: "c-done", objective: "已完成任务", status: "completed", reports: [{ id: "rep-done", kind: "p0", ackState: "unacked" }] },
      ],
      duty: { items: [
        { campaignId: "c-multi", kind: "p0.unacked", state: "escalated", payload: { reportId: "rep-B", ackDeadline: FUTURE } },
        { campaignId: "c-multi", kind: "p0.unacked", state: "acked", payload: { reportId: "rep-A" } },
        { campaignId: "c-legacy", kind: "p0.unacked", state: "open", payload: { reportId: "rep-old" } },
        { campaignId: "c-dutyonly", kind: "p0.unacked", state: "escalated", requiresAck: true, payload: { reportId: "rep-D1", ackDeadline: FUTURE } },
        { campaignId: "c-mismatch", kind: "p0.unacked", state: "open", payload: { reportId: "rep-M" } },
        { campaignId: "c-multi", kind: "p0.unacked", state: "open", payload: { reportId: "../bad id" } },
      ] },
      ledger: [],
    };
    const model = call({ state, attention: { items: [], loadedAt: 1 } });
    const byId = Object.fromEntries(model.pending.ack.map((x) => [x.reportId, x]));
    // rep-A、rep-old（gate-blocked）、rep-B、rep-H（旧缺失）、rep-D1（duty-only）、rep-title；共 6 条
    assert.deepEqual(Object.keys(byId).sort(), ["rep-A", "rep-B", "rep-D1", "rep-H", "rep-old", "rep-title"].sort());
    assert.equal(model.counts.ack, 6);
    for (const excluded of ["rep-C", "rep-D", "rep-E", "rep-F", "rep-G", "rep-old-acked", "rep-M", "rep-done"]) {
      assert.equal(byId[excluded] === undefined, true, excluded + " 不应入卡");
    }
    // 同一任务被 REPORT_GATE 阻塞：只有自身 gate-blocked 的 rep-A 可解封；rep-B / rep-H 不得获得解封承诺
    assert.equal(byId["rep-A"].ackState, "gate-blocked");
    assert.equal(byId["rep-A"].ackUnblocks, true);
    assert.equal(byId["rep-A"].requiresAck, true);
    assert.equal(byId["rep-A"].escalated, false, "rep-A 的旧 duty 已 acked 不再作为升级来源；其 gate 态来自报告自身");
    assert.equal(byId["rep-B"].ackState, "unacked");
    assert.equal(byId["rep-B"].ackUnblocks, false, "同单非 gate-blocked 报告即使整单被 gate 也不能标可解封");
    assert.equal(byId["rep-B"].requiresAck, false);
    assert.equal(byId["rep-B"].escalated, true);
    assert.equal(byId["rep-B"].deadline, FUTURE);
    assert.equal(byId["rep-H"].ackState, null, "旧缺失 ackState 归一为 null 且仍允许确认");
    assert.equal(byId["rep-H"].ackUnblocks, false);
    assert.equal(byId["rep-H"].requiresAck, false);
    assert.equal(w65Model.buildReportAckReply(byId["rep-H"]) !== null, true);
    assert.equal(byId["rep-old"].ackState, "gate-blocked");
    assert.equal(byId["rep-old"].ackUnblocks, true);
    assert.equal(byId["rep-old"].requiresAck, true);
    assert.equal(byId["rep-old"].escalated, false);
    // duty-only：任务上没有可匹配的报告 → 保守 unacked、永不解封
    assert.equal(byId["rep-D1"].ackState, "unacked");
    assert.equal(byId["rep-D1"].ackUnblocks, false);
    assert.equal(byId["rep-D1"].escalated, true);
    assert.equal(byId["rep-D1"].requiresAck, true);
    assert.equal(byId["rep-D1"].deadline, FUTURE);
    assert.equal(byId["rep-title"].ackUnblocks, false);
    assert.equal(byId["rep-title"].title, "后的安全标题", "整单标题净化后为空时退回 report.title（同样净化）");
    assert.equal(JSON.stringify(model.pending.ack.map((x) => x.title)).includes("c20261217100941-13d032"), false);
    assert.equal(JSON.stringify(model.pending.ack).includes("company-secret"), false);
    // 排序：可解封且需确认的先于普通升级项，再先于无需确认项
    const order = model.pending.ack.map((x) => x.reportId);
    assert.equal(order[0], "rep-A", "唯一可解封的报告优先");
    assert.equal(order.indexOf("rep-B") < order.indexOf("rep-H"), true, "升级 P0 优先于普通 P0");
    assert.equal(order.indexOf("rep-D1") < order.indexOf("rep-title"), true, "需确认的升级 P0 优先于普通未确认报告");
    assert.equal(order.indexOf("rep-A") < order.indexOf("rep-B"), true);
  });

  test("P1/P2 buildReportAckReply：ackState 白名单（仅 unacked/gate-blocked/旧 null/缺失），坏状态与失效标志一律 null，到期不隐藏", () => {
    const base = { kind: "ack", campaignId: "c-whitelist", reportId: "rep-1", actionable: true };
    for (const okState of ["unacked", "gate-blocked", null, undefined]) {
      const item = Object.assign({}, base, okState === undefined ? {} : { ackState: okState });
      const out = w65Model.buildReportAckReply(item);
      assert.equal(typeof out, "string", "允许状态 " + String(okState));
      assert.equal(out, "请调用 cluster_report_ack 确认汇报：campaignId=c-whitelist，reportId=rep-1。这是我本人的确认。");
    }
    for (const badState of ["weird", 0, 1, false, true, "", " ", "ack", "ACKED", "superseded", "finalized", "expired", "pending", "closed", "null", {}, []]) {
      assert.equal(w65Model.buildReportAckReply(Object.assign({}, base, { ackState: badState })), null, "非法 ackState " + JSON.stringify(badState) + " 必须 fail-closed");
    }
    // 即便 ackState 仍在白名单，失效/已确认标志或不可操作都要拒绝
    for (const override of [{ actionable: false }, { acked: true }, { superseded: true }]) {
      assert.equal(w65Model.buildReportAckReply(Object.assign({}, base, { ackState: "unacked" }, override)), null, JSON.stringify(override));
      assert.equal(w65Model.buildReportAckReply(Object.assign({}, base, { ackState: "gate-blocked" }, override)), null, JSON.stringify(override));
    }
    // ackDeadline 过期只是催办/停批计时，不是隐藏确认模板的理由
    for (const state of ["unacked", "gate-blocked", null]) {
      assert.notEqual(w65Model.buildReportAckReply(Object.assign({}, base, { ackState: state, deadline: PAST, ackDeadline: PAST })), null, "过期仍可确认 " + String(state));
    }
  });

  test("P1 buildQuestionReply：reversible 严格布尔 true，deferral/signing 等怪异值 fail-closed；仅合法普通问题可代调", () => {
    const q = {
      campaignId: "c-q", questionId: "q-1", itemId: "q-1", kind: "question", reversible: true, canConversationDraft: true,
      whyCode: "question-open", signing: false, deferral: false, deadline: "2099-01-01T00:00:00.000Z",
      options: [{ label: "通过方案", value: "approve" }],
    };
    assert.equal(w65Model.buildQuestionReply(q, "approve"), "请调用 cluster_answer 回答 c-q 的问题 q-1：选择选项「通过方案」（option id=approve）。");
    const withoutOptional = Object.assign({}, q);
    delete withoutOptional.deferral; delete withoutOptional.signing; delete withoutOptional.canConversationDraft;
    assert.notEqual(w65Model.buildQuestionReply(withoutOptional, "approve"), null, "未提供 canConversationDraft/deferral/signing 的普通可逆问题仍可出草稿");
    for (const badReversible of [false, undefined, null, "true", "false", 1, 0, {}]) {
      const item = Object.assign({}, q, { reversible: badReversible });
      if (badReversible === undefined) delete item.reversible;
      assert.equal(w65Model.buildQuestionReply(item, "approve"), null, "reversible=" + JSON.stringify(badReversible) + " 不得出模板");
    }
    for (const badDeferral of [true, "false", "true", 1, 0, {}]) {
      assert.equal(w65Model.buildQuestionReply(Object.assign({}, q, { deferral: badDeferral }), "approve"), null, "deferral=" + JSON.stringify(badDeferral) + " 不得出模板");
    }
    for (const badSigning of [true, "false", "true", 1, 0, {}]) {
      assert.equal(w65Model.buildQuestionReply(Object.assign({}, q, { signing: badSigning }), "approve"), null, "signing=" + JSON.stringify(badSigning) + " 不得出模板");
    }
    assert.equal(w65Model.buildQuestionReply(Object.assign({}, q, { canConversationDraft: false }), "approve"), null);
    assert.equal(w65Model.buildQuestionReply(Object.assign({}, q, { whyCode: "irreversible-sign" }), "approve"), null);
    assert.equal(w65Model.buildQuestionReply(Object.assign({}, q, { deadline: PAST }), "approve"), null);
    assert.equal(w65Model.buildQuestionReply(Object.assign({}, q, { actionable: false }), "approve"), null);
    assert.equal(w65Model.buildQuestionReply(Object.assign({}, q, { kind: "ack", reportId: "rep-1" }), "approve"), null, "汇报/审批回调不能借道问题模板");
    assert.equal(w65Model.buildQuestionReply(Object.assign({}, q, { kind: "approval", risk: "r2" }), "approve"), null);
  });
});

describe("W68 teamView 受管 lead 团队只读归一化", () => {
  const LEAD_ID = "session-lead-0123456789abcdef";
  const MEMBER_ID = "session-member-0123456789abcdef";
  const REJECTED_ID = "session-rejected-0123456789abcdef";

  test("普通节点与旧数据不渲染；lead team=null 仍有中性上限提示；有 team 对象但 teamRole 缺省也识别为领队", () => {
    assert.equal(teamView(null, {}), null);
    assert.equal(teamView(undefined, { teamRole: null, teamSize: null, team: null }), null);
    assert.equal(teamView(null, { teamRole: "unit" }), null);
    const leadNull = teamView(null, { teamRole: "lead", teamSize: 4 });
    assert.equal(leadNull.isLead, true);
    assert.equal(leadNull.hasTeam, false);
    assert.equal(leadNull.badgeText, "受管 lead · 团队上限 4 · 尚未观测到成员");
    assert.equal(leadNull.warningText, "");
    assert.deepEqual(leadNull.members, []);
    assert.equal(leadNull.tokens, null);
    const noSize = teamView(null, { teamRole: "lead", teamSize: null });
    assert.equal(noSize.badgeText, "受管 lead · 团队上限未登记 · 尚未观测到成员");
    assert.doesNotMatch(noSize.badgeText, /未知|影子|未纳管/);
    const byTeamObject = teamView({ teamSize: 2, status: "open", members: [] }, { teamRole: null });
    assert.ok(byTeamObject, "有 team 对象即按领队展示");
    assert.equal(byTeamObject.hasTeam, true);
    assert.equal(byTeamObject.badgeText, "领队 · 成员 0/2");
  });

  test("成员/surface 回执/tokens/违规/拒绝兼容正式与 WIP 形状，且返回值不含任何原始 ID", () => {
    const team = {
      id: "team-1",
      leadSessionId: LEAD_ID,
      teamSize: 3,
      status: "open",
      memberCount: 3,
      members: [
        {
          subagentId: MEMBER_ID,
          label: "<img src=x onerror=alert(1)>",
          order: 1,
          activity: "running",
          governance: "managed",
          surface: { ok: true, denied: ["x"] },
          tokens: { input: 1200, output: 34, cached: 5 },
          actualModel: { provider: "deepseek", model: "v4" },
        },
        {
          subagentId: "session-member-two-0123456789",
          label: "外部成员 session-UNKNOWN-1234567890",
          order: 2,
          activity: "inactive",
          surface: { ok: false, error: `restrict_failed ${"session-member-two-0123456789"}` },
          tokens: { input: 5, output: 0, cached: 0 },
        },
        {
          subagentId: "session-member-three-0123456789",
          label: "   ",
          activity: "running",
          surface: null,
          tokens: null,
          actualModel: {},
        },
      ],
      violations: [
        { code: "member_surface_failed", subagentId: "session-member-two-0123456789", message: `成员 ${"session-member-two-0123456789"} 交互面同步裁剪失败：restrict_failed` },
        { code: "member_id_missing", message: "宿主子代理启动事件缺少 child session id，无法裁剪或回收" },
      ],
      rejected: [
        { subagentId: REJECTED_ID, parentSessionId: LEAD_ID, reason: "team_size_exceeded", message: `团队超限，拒绝 ${REJECTED_ID}` },
        { subagentId: "session-member-two-0123456789", code: "member_id_missing", reason: `WIP 投影说明 ${"session-member-two-0123456789"}` },
      ],
      tokens: { input: 1300, output: 50, cached: 5 },
      leadTokens: { input: 100, output: 16, cached: 0 },
      memberTokens: { input: 1200, output: 34, cached: 5 },
      capacityWeight: 4,
    };
    const view = teamView(team, { teamRole: "lead", teamSize: 3, sessionId: LEAD_ID });
    assert.equal(view.hasTeam, true);
    assert.equal(view.badgeText, "领队 · 成员 3/3");
    assert.equal(view.warningText, "治理违规 2");
    assert.equal(view.statusLabel, "进行中");
    assert.equal(view.members.length, 3);
    assert.equal(view.members[0].label, "<img src=x onerror=alert(1)>");
    assert.equal(view.members[0].activityLabel, "运行中");
    assert.equal(view.members[0].surfaceState, "ok");
    assert.equal(view.members[0].surfaceOk, true);
    assert.equal(view.members[0].surfaceFailed, false);
    assert.equal(view.members[0].surfaceLabel, "工具面已裁剪");
    assert.equal(view.members[0].surfaceError, null);
    assert.deepEqual(view.members[0].tokens, { input: 1200, output: 34, cached: 5 });
    assert.equal(view.members[0].actualModel, "deepseek/v4");
    assert.equal(view.members[1].label, "外部成员 …");
    assert.equal(view.members[1].activityLabel, "已结束");
    assert.equal(view.members[1].surfaceState, "failed");
    assert.equal(view.members[1].surfaceOk, false);
    assert.equal(view.members[1].surfaceFailed, true);
    assert.equal(view.members[1].surfaceLabel, "裁剪失败");
    assert.equal(view.members[1].surfaceError, "restrict_failed …");
    assert.equal(view.members[2].label, "成员 #3");
    assert.equal(view.members[2].surfaceState, "missing");
    assert.equal(view.members[2].surfaceOk, false);
    assert.equal(view.members[2].surfaceFailed, false);
    assert.equal(view.members[2].surfaceLabel, "无回执");
    assert.equal(view.members[2].surfaceError, null);
    assert.equal(view.members[2].tokens, null);
    assert.equal(view.members[2].actualModel, null);
    assert.deepEqual(view.violations, [
      { code: "member_surface_failed", message: "成员 … 交互面同步裁剪失败：restrict_failed" },
      { code: "member_id_missing", message: "宿主子代理启动事件缺少 child session id，无法裁剪或回收" },
    ]);
    assert.equal(view.rejected.count, 2);
    assert.deepEqual(view.rejected.items, [
      { code: "team_size_exceeded", message: "团队超限，拒绝 …" },
      { code: "member_id_missing", message: "WIP 投影说明 …" },
    ]);
    assert.deepEqual(view.tokens, { input: 1300, output: 50, cached: 5 });
    assert.deepEqual(view.leadTokens, { input: 100, output: 16, cached: 0 });
    assert.deepEqual(view.memberTokens, { input: 1200, output: 34, cached: 5 });
    const serialized = JSON.stringify(view);
    for (const secret of [LEAD_ID, MEMBER_ID, REJECTED_ID, "session-UNKNOWN-1234567890", "session-member-two-0123456789"]) {
      assert.equal(serialized.includes(secret), false, "返回值不得包含原始 ID：" + secret);
    }
    assert.equal(serialized.includes("subagentId"), false);
    assert.equal(serialized.includes("leadSessionId"), false);
  });

  test("关闭/截断/0 成员/0 token/超长文本与异常 surface 边界不抛错", () => {
    const closed = teamView({
      teamSize: 5,
      status: "closed",
      resultStatus: "failed",
      closeReason: "failed",
      memberCount: 5,
      truncated: { members: true, violations: false },
      members: [
        { order: 1, label: "A", activity: "inactive", surface: { ok: true }, tokens: { input: 1, output: 2, cached: 3 } },
      ],
      tokens: null,
      leadTokens: undefined,
      memberTokens: { input: 0, output: 0 },
    }, { teamRole: "lead", teamSize: 5 });
    assert.equal(closed.statusLabel, "已关闭");
    assert.equal(closed.resultLabel, "失败");
    assert.equal(closed.closeReason, "失败");
    assert.equal(closed.membersTruncated, true);
    assert.equal(closed.memberCount, 5);
    assert.equal(closed.members.length, 1);
    assert.equal(closed.badgeText, "领队 · 成员 5/5");
    assert.equal(closed.tokens, null);
    assert.equal(closed.leadTokens, null);
    assert.deepEqual(closed.memberTokens, { input: 0, output: 0, cached: 0 });

    const zero = teamView({ teamSize: 2, status: "open", members: [], tokens: { input: 0, output: 0, cached: 0 } }, { teamRole: "lead", teamSize: 2 });
    assert.equal(zero.members.length, 0);
    assert.equal(zero.badgeText, "领队 · 成员 0/2");
    assert.equal(zero.warningText, "");
    assert.deepEqual(zero.rejected, { count: 0, items: [] });
    assert.deepEqual(zero.tokens, { input: 0, output: 0, cached: 0 });

    const clipped = teamView({
      teamSize: 1,
      members: [
        { order: 1, label: "x".repeat(400), activity: "weird", surface: { ok: "yes" }, tokens: { input: "12", output: "bad" }, actualModel: {} },
        { order: 2, label: "B", activity: "inactive", surface: { ok: false, error: { message: "denied by host" } } },
      ],
      rejected: [{ reason: "member_id_missing", message: "没有子代理 ID" }, { reason: "只有代码" }],
    }, { teamRole: "lead", teamSize: 1 });
    assert.equal(clipped.members[0].label.length, 160);
    assert.ok(clipped.members[0].label.endsWith("…"));
    assert.equal(clipped.members[0].activityLabel, "已结束");
    assert.equal(clipped.members[0].surfaceState, "missing");
    assert.equal(clipped.members[0].surfaceLabel, "无回执");
    assert.deepEqual(clipped.members[0].tokens, { input: 12, output: 0, cached: 0 });
    assert.equal(clipped.members[0].actualModel, null);
    assert.equal(clipped.members[1].surfaceState, "failed");
    assert.equal(clipped.members[1].surfaceError, "denied by host");
    assert.deepEqual(clipped.rejected.items, [
      { code: "member_id_missing", message: "没有子代理 ID" },
      { code: "", message: "只有代码" },
    ]);
    assert.equal(clipped.warningText, "");
    assert.equal(clipped.violations.length, 0);
  });
});

// ===========================================================================
// W69：统一路由纯 reducer（hash 真源 / 不透明键 / 3+次级筛选 other）
// ===========================================================================
describe("W69 路由 reducer：routeKeyOf / buildPanelHash / parsePanelHash", () => {
  test("routeKeyOf：15 位不透明键，稳定、域隔离、不可逆、不泄露原文", () => {
    for (const raw of ["project-owner-audit-0001", "project-owner-empty-a", "workspace/with/path", "session-abcdef0123456789"]) {
      const ck = w65Model.projectOwnerRouteKeyOf(raw);
      assert.match(ck, /^c[0-9a-z]{14}$/);
      assert.equal(ck, w65Model.projectOwnerRouteKeyOf(raw), "同输入稳定");
      assert.equal(ck, w65Model.routeKeyOf("c", raw));
      assert.equal(ck.includes(raw), false);
      assert.equal(ck.includes("projectOwner"), false);
      const tk = w65Model.taskRouteKeyOf(raw);
      assert.match(tk, /^t[0-9a-z]{14}$/);
      assert.notEqual(ck.slice(1), tk.slice(1), "不同域（projectOwner:/task:）哈希前缀隔离");
      assert.equal(tk, w65Model.routeKeyOf("t", raw));
      assert.equal(tk.includes(raw), false);
    }
    assert.notEqual(w65Model.projectOwnerRouteKeyOf("a"), w65Model.projectOwnerRouteKeyOf("b"));
    for (const bad of [null, undefined, "", "   ", 42, {}, []]) {
      assert.equal(w65Model.routeKeyOf("c", bad), null);
      assert.equal(w65Model.projectOwnerRouteKeyOf(bad), null);
      assert.equal(w65Model.taskRouteKeyOf(bad), null);
    }
    assert.equal(w65Model.routeKeyOf("x", "raw"), null);
    assert.equal(w65Model.routeKeyOf("C", "raw"), null);
    assert.equal(w65Model.routeKeyOf(null, "raw"), null);
  });

  test("buildPanelHash：规范形与默认省略；非法枚举/键一律 null", () => {
    const M = w65Model;
    const gk = M.groupKeyOf("审计组");
    const ck = M.projectOwnerRouteKeyOf("project-owner-audit-0001");
    const tk = M.taskRouteKeyOf("c-a-run");
    assert.equal(M.buildPanelHash({ name: "org" }), "#/org");
    assert.equal(M.buildPanelHash({ name: "decisions" }), "#/decisions");
    assert.equal(M.buildPanelHash({ name: "resources" }), "#/resources");
    assert.equal(M.buildPanelHash({ name: "resources", sec: "models" }), "#/resources");
    assert.equal(M.buildPanelHash({ name: "resources", sec: "diagnostics" }), "#/resources/diagnostics");
    for (const sec of ["manuals", "capacity", "instance"]) assert.equal(M.buildPanelHash({ name: "resources", sec }), "#/resources/" + sec);
    assert.equal(M.buildPanelHash({ name: "group", key: gk }), "#/org/" + gk);
    assert.equal(M.buildPanelHash({ name: "group", key: gk, tab: "open" }), "#/org/" + gk);
    assert.equal(M.buildPanelHash({ name: "group", key: gk, tab: "ended" }), "#/org/" + gk + "?tab=ended");
    assert.equal(M.buildPanelHash({ name: "projectOwner", ck }), "#/org/c/" + ck);
    assert.equal(M.buildPanelHash({ name: "task", tk }), "#/task/" + tk);
    assert.equal(M.buildPanelHash({ name: "task", tk, tab: "overview" }), "#/task/" + tk);
    for (const tab of ["lanes", "nodes", "hierarchy", "constraints", "history"]) assert.equal(M.buildPanelHash({ name: "task", tk, tab }), "#/task/" + tk + "/" + tab);
    // 非法：绝不拼原始 id/path/中文
    const bads = [
      null, undefined, "org", {}, [], { name: "projectOwner" }, { name: "unknown" }, { name: "projectOwner", ck: "project-owner-audit-0001" },
      { name: "projectOwner", ck: "c" + "A".repeat(14) }, { name: "projectOwner", ck: "t" + ck.slice(1) }, { name: "projectOwner", ck: ck + "/x" },
      { name: "task", tk: "c-a-run" }, { name: "task", tk: ck }, { name: "task", tk, tab: "overview " }, { name: "task", tk, tab: "bogus" },
      { name: "group", key: "审计组" }, { name: "group", key: gk + "x" }, { name: "group", key: gk, tab: "all" },
      { name: "resources", sec: "secret" }, { name: "resources", sec: "../etc" }, { name: "resources", sec: "diagnostics " },
      { name: "org", tab: "x" }, { name: "decisions", extra: "x" },
    ];
    for (const route of bads) {
      const out = M.buildPanelHash(route);
      if (out !== null) assert.equal(out, "#/decisions", "仅 decisions 的额外字段被忽略：" + JSON.stringify(route));
    }
    assert.equal(M.buildPanelHash({ name: "org/x" }), null);
    assert.equal(M.buildPanelHash({ name: "projectOwner", ck: ck + "\n" }), null);
  });

  test("parsePanelHash：规范形 round-trip；非规范/编码/大写/超长一律 null 且不抛错", () => {
    const M = w65Model;
    const gk = M.groupKeyOf("审计组");
    const ck = M.projectOwnerRouteKeyOf("project-owner-audit-0001");
    const tk = M.taskRouteKeyOf("c-a-run");
    const hashes = ["#/org", "#/decisions", "#/resources", "#/resources/models", "#/resources/manuals", "#/resources/diagnostics",
      "#/org/" + gk, "#/org/" + gk + "?tab=ended", "#/org/c/" + ck, "#/task/" + tk, "#/task/" + tk + "/lanes", "#/task/" + tk + "/history"];
    for (const h of hashes) {
      const parsed = M.parsePanelHash(h);
      assert.ok(parsed, "应接受规范形：" + h);
      assert.equal(M.buildPanelHash(parsed), h === "#/resources/models" ? "#/resources" : h, "build(parse(h)) 规范化：" + h);
    }
    assert.deepEqual({ ...M.parsePanelHash("#/org/" + gk) }, { name: "group", key: gk });
    assert.deepEqual({ ...M.parsePanelHash("#/org/" + gk + "?tab=ended") }, { name: "group", key: gk, tab: "ended" });
    assert.deepEqual({ ...M.parsePanelHash("#/task/" + tk) }, { name: "task", tk });
    assert.equal("tab" in M.parsePanelHash("#/task/" + tk), false, "默认 tab 省略");
    const bads = ["", "#", "#/", "#/org/", "#/org//", "#/org/unknown", "#/org/" + gk + "?tab=open", "#/org/" + gk + "?tab=ended&x=1",
      "#/org/" + gk + "/extra", "#/org/" + gk.toUpperCase(), "#/org/c/" + ck.toUpperCase(), "#/org/c/" + ck + "?x=1",
      "#/org/c/session-abcdef0123456789", "#/org/c/project-owner-audit-0001", "#/org/c/" + "c".repeat(14), "#/org/c/" + "C".repeat(15),
      "#/task/" + tk + "/overview", "#/task/" + tk + "/bogus", "#/task/" + tk + "/", "#/task/" + tk + "/lanes/x", "#/task/task-c-a-run",
      "#/task/" + "T" + tk.slice(1), "#/resources/secret", "#/resources/Models", "#/resources/%E7%BB%84%E7%BB%87", "#/resources/diagnostics/x",
      "#/projectOwner", "#/projectOwner/abc", "#/attention", "#/detail/c-a-run", "#/todo", "org", "/org", "#org", "#/org?tab=ended", "#/Decisions",
      "#/org/%E5%AE%A1%E8%AE%A1", "#/org/" + gk + "/" + "x".repeat(200), "#/org/" + gk + "?tab=ended#x", "#/org/" + gk + "\n"];
    for (const bad of bads) assert.equal(M.parsePanelHash(bad), null, "应拒绝非规范 hash：" + JSON.stringify(bad));
    for (const odd of [null, undefined, 1, {}, [], true]) assert.equal(M.parsePanelHash(odd), null);
  });
});

describe("W69 路由 reducer：resolveRouteByKey / panelRouteNext", () => {
  const view = () => ({
    projectOwners: [
      { key: "project-owner-audit-0001", name: "审计项目负责人", tasks: [] },
      { key: "project-owner-empty-a", name: "空席一", tasks: [] },
      { key: "审计组", name: "审计组", tasks: [] },
      { key: "dup-key", name: "重复甲", tasks: [] },
      { key: "dup-key", name: "重复乙", tasks: [] },
    ],
    archivedProjectOwners: [{ key: "project-owner-old-0001", name: "旧项目负责人", tasks: [] }],
  });
  const campaigns = [
    { id: "c-a-run", status: "running", workspaceId: "project-owner-audit-0001", objective: "运行中" },
    { id: "c-a-done", status: "completed", workspaceId: "project-owner-audit-0001", objective: "完成" },
  ];
  const ck = w65Model.projectOwnerRouteKeyOf("project-owner-audit-0001");
  const tk = w65Model.taskRouteKeyOf("c-a-run");
  const gk = w65Model.groupKeyOf("审计组");

  test("项目负责人：在岗 ∪ 已归档唯一命中；缺失/歧义不猜", () => {
    const M = w65Model;
    const hit = M.resolveRouteByKey(view(), campaigns, { name: "projectOwner", ck });
    assert.equal(hit.ok, true);
    assert.equal(hit.entry.name, "审计项目负责人");
    assert.equal(hit.archived, false);
    assert.equal(M.resolveRouteByKey(view(), campaigns, { name: "projectOwner", ck: "c" + "0".repeat(14) }).reason, "missing");
    assert.equal(M.resolveRouteByKey(view(), campaigns, { name: "projectOwner", ck: M.projectOwnerRouteKeyOf("project-owner-empty-a") }).entry.name, "空席一");
    assert.equal(M.resolveRouteByKey({}, campaigns, { name: "projectOwner", ck }).reason, "missing");
    assert.equal(M.resolveRouteByKey(null, null, { name: "projectOwner", ck }).ok, false);
    const dup = M.resolveRouteByKey({ projectOwners: [{ key: "x" }, { key: "x" }], archivedProjectOwners: [] }, [], { name: "projectOwner", ck: M.projectOwnerRouteKeyOf("x") });
    assert.equal(dup.ok, false);
    assert.equal(dup.reason, "ambiguous");
    const amb = M.resolveRouteByKey({ projectOwners: [{ key: "x" }], archivedProjectOwners: [{ key: "x" }] }, [], { name: "projectOwner", ck: M.projectOwnerRouteKeyOf("x") });
    assert.equal(amb.reason, "ambiguous", "在岗与归档跨表重复也不猜");
    assert.equal(M.resolveRouteByKey(view(), campaigns, { name: "bogus" }).ok, false);
    assert.equal(M.resolveRouteByKey(view(), campaigns, null).ok, false);
  });

  test("任务：按 campaign.id 唯一命中并回指归属项目负责人；缺失/歧义不猜；原始 id 不出现在键里", () => {
    const M = w65Model;
    const hit = M.resolveRouteByKey(view(), campaigns, { name: "task", tk });
    assert.equal(hit.ok, true);
    assert.equal(hit.campaign.id, "c-a-run");
    assert.equal(hit.projectOwner.name, "审计项目负责人");
    assert.equal(M.resolveRouteByKey(view(), campaigns, { name: "task", tk: M.taskRouteKeyOf("nope") }).reason, "missing");
    assert.equal(M.resolveRouteByKey(view(), null, { name: "task", tk }).reason, "missing");
    const dup = M.resolveRouteByKey(view(), [{ id: "c-a-run" }, { id: "c-a-run" }], { name: "task", tk });
    assert.equal(dup.ok, false);
    assert.equal(dup.reason, "ambiguous");
    assert.equal(M.resolveRouteByKey(view(), [{ id: "c-other", workspaceId: "project-owner-audit-0001" }], { name: "task", tk }).ok, false, "同键不同 id 不命中");
    assert.equal(tk.includes("c-a-run"), false);
  });

  test("群：复用 resolveGroupByHash；多候选保留给选择页", () => {
    const M = w65Model;
    const v = { projectOwners: [{ key: "g-raw", name: "甲" }, { key: "g-raw", name: "乙" }], archivedProjectOwners: [] };
    const one = { projectOwners: [{ key: "g-raw", name: "甲" }], archivedProjectOwners: [] };
    const rawGk = M.groupKeyOf("g-raw");
    assert.equal(M.resolveRouteByKey(one, [], { name: "group", key: rawGk }).ok, true);
    const many = M.resolveRouteByKey(v, [], { name: "group", key: rawGk });
    assert.equal(many.ok, true);
    assert.equal(many.candidates.length, 2);
    assert.equal(M.resolveRouteByKey(one, [], { name: "group", key: "g" + "0".repeat(14) }).reason, "missing");
  });

  test("panelRouteNext：非面板 hash → ignore；0045 顶层无需 state 直接 render", () => {
    const M = w65Model;
    for (const hash of ["", null, undefined, "org", "#/todo", "#/projectOwner", "#/attention", "#/detail/c-a-run", "#foo"]) {
      assert.equal(M.panelRouteNext({ hash, stateStatus: "ok", view: view(), campaigns }).action, "ignore");
    }
    for (const [hash, name, sec] of [["#/projects", "projects"], ["#/decisions", "decisions"], ["#/resources", "resources"], ["#/resources/diagnostics", "resources", "diagnostics"], ["#/values", "values"]]) {
      for (const stateStatus of ["pending", "error", "ok", undefined]) {
        const res = M.panelRouteNext({ hash, stateStatus, view: view(), campaigns });
        assert.equal(res.action, "render");
        assert.equal(res.route.name, name);
        assert.equal(res.route.sec, sec);
      }
    }
  });

  test("panelRouteNext：被项目工作台取代的 org/projectOwner/group 深链统一回退项目台", () => {
    const M = w65Model;
    for (const hash of ["#/org/c/" + ck, "#/org/" + gk]) {
      for (const stateStatus of ["pending", "error", undefined, "weird"]) {
        const res = M.panelRouteNext({ hash, stateStatus, view: view(), campaigns });
        assert.equal(res.action, "fallback", hash + " @" + stateStatus);
        assert.equal(res.normalizeTo, "#/projects");
        assert.ok(res.notice);
      }
    }
  });

  test("panelRouteNext：非法面板前缀规范化回 #/projects 或 #/resources，不回显原始串", () => {
    const M = w65Model;
    for (const hash of ["#/org/", "#/org/unknown", "#/org/c/project-owner-audit-0001", "#/org/" + gk + "?tab=open", "#/task/not-a-key", "#/task/" + tk + "/overview", "#/org/%E5%AE%A1%E8%AE%A1", "#/decisions/x", "#/org/" + gk + "/extra"]) {
      const res = M.panelRouteNext({ hash, stateStatus: "ok", view: view(), campaigns });
      assert.equal(res.action, "fallback", hash);
      assert.equal(res.normalizeTo, "#/projects", hash);
      assert.ok(res.notice && res.notice.length > 0);
      assert.equal(res.notice.includes(hash), false, "notice 不回显原始串");
      assert.equal(res.notice.includes("%"), false);
    }
    for (const hash of ["#/resources/secret", "#/resources/diagnostics/x", "#/resources/Models"]) {
      const res = M.panelRouteNext({ hash, stateStatus: "ok", view: view(), campaigns });
      assert.equal(res.action, "fallback");
      assert.equal(res.normalizeTo, "#/resources");
    }
    // 即使 state 未就绪，非法 hash 也直接 fallback（不等）
    assert.equal(M.panelRouteNext({ hash: "#/org/c/raw-id", stateStatus: "pending" }).action, "fallback");
  });
});

describe("W69 filterProjectOwnerTasks：status:\"other\" 聚合全部非 completed/cancelled 终态", () => {
  test("other 只含 failed/rejected/accepted（及 terminal 非 completed/cancelled）；在办/完成/取消不混入", () => {
    const list = [
      { id: "o-failed", status: "failed", updatedAt: "2026-12-16T01:00:00Z" },
      { id: "o-rejected", status: "rejected", updatedAt: "2026-12-16T02:00:00Z" },
      { id: "o-accepted", status: "accepted", updatedAt: "2026-12-16T03:00:00Z" },
      { id: "o-terminal-flag", status: "delivered", terminal: true, updatedAt: "2026-12-16T04:00:00Z" },
      { id: "o-completed", status: "completed", updatedAt: "2026-12-16T05:00:00Z" },
      { id: "o-cancelled", status: "cancelled", updatedAt: "2026-12-16T06:00:00Z" },
      { id: "o-running", status: "running", updatedAt: "2026-12-16T07:00:00Z" },
      { id: "o-blocked", status: "blocked", updatedAt: "2026-12-16T08:00:00Z" },
      { id: "o-plain-delivered", status: "delivered", updatedAt: "2026-12-16T09:00:00Z" },
    ];
    const ids = (arr) => arr.map((c) => c.id);
    const other = ids(filterProjectOwnerTasks(list, { status: "other" }));
    assert.ok(other.includes("o-failed") && other.includes("o-rejected") && other.includes("o-accepted"));
    for (const excluded of ["o-completed", "o-cancelled", "o-running", "o-blocked", "o-plain-delivered"]) assert.equal(other.includes(excluded), false, excluded);
    const ended = ids(filterProjectOwnerTasks(list, { status: "ended" }));
    const completed = ids(filterProjectOwnerTasks(list, { status: "completed" }));
    const cancelled = ids(filterProjectOwnerTasks(list, { status: "cancelled" }));
    for (const id of other) assert.ok(ended.includes(id), "other ⊂ ended：" + id);
    const open = ids(filterProjectOwnerTasks(list, { status: "open" }));
    for (const id of other) assert.equal(open.includes(id), false);
    assert.deepEqual([...new Set([...other, ...completed, ...cancelled])].sort(), ended.slice().sort(), "ended = completed ∪ cancelled ∪ other");
    assert.deepEqual(filterProjectOwnerTasks(null, { status: "other" }), []);
    assert.deepEqual(ids(filterProjectOwnerTasks(list, { status: "other", q: "REJECTED" })), ["o-rejected"]);
    assert.equal(filterProjectOwnerTasks(list, { status: "other" })[0].id, "o-terminal-flag", "按 updatedAt 降序");
  });
});

test("hiddenProjectsView：过滤非法键，按 hiddenAt 降序，缺名回退 id 后段并截断", () => {
  const raw = {
    __proto__: { hiddenAt: "bad" },
    "project:ws-old": { hiddenAt: "2026-12-20T01:00:00.000Z", name: "旧项目", by: "human:a", note: "n".repeat(500) },
    "project:ws-new": { hiddenAt: "2026-12-22T01:00:00.000Z", name: "新项目" },
    "project:ws-missing-time": { name: "n".repeat(200) },
    "project:ws-bad": null,
    "project:": { hiddenAt: "2026-12-22T00:00:00.000Z" },
    "project:bad\nkey": { hiddenAt: "2026-12-22T00:00:00.000Z" },
    "ws-no-prefix": { hiddenAt: "2026-12-22T00:00:00.000Z" },
    " project:ws-trim ": { hiddenAt: "not-a-date", name: "去空白" },
  };
  const snapshot = JSON.stringify(raw);
  const view = hiddenProjectsView(raw);
  assert.equal(view.count, 5);
  assert.deepEqual(view.items.map((item) => item.id), ["project:ws-new", "project:ws-old", "project:ws-bad", "project:ws-missing-time", "project:ws-trim"]);
  assert.equal(view.items[1].name, "旧项目");
  assert.equal(view.items[1].note.length, 301);
  assert.equal(view.items[1].note.endsWith("…"), true);
  assert.equal(view.items[1].hiddenAtMs, Date.parse("2026-12-20T01:00:00.000Z"));
  assert.equal(view.items[2].name, "ws-bad");
  assert.equal(view.items[2].hiddenAtMs, null);
  assert.equal(view.items[3].name.length, 161);
  assert.equal(view.items[3].name.endsWith("…"), true);
  assert.equal(view.items[4].name, "去空白");
  assert.equal(view.items[4].hiddenAtMs, null);
  assert.equal(JSON.stringify(raw), snapshot, "只读模型不得改输入");
  assert.deepEqual(hiddenProjectsView(null), { items: [], count: 0 });
  assert.deepEqual(hiddenProjectsView([]), { items: [], count: 0 });
  assert.deepEqual(hiddenProjectsView({ "project:__proto__": { name: "ok" } }).items.map((item) => item.id), ["project:__proto__"]);
});
