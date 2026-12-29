/**
 * server.test.js — 面板同源通道的行为测试（不起端口）。
 *
 * 覆盖：三层鉴权与 actor 身份归一（body 不得自证）、REST v3 路由（constraints /
 * revisions / export 501 / 一次性 stream ticket）、campaignPayload 的
 * summary/detail/topology 分离与过滤、nodeView 投影、describeForPanel 归一化、
 * state 的 seat/attention、modelsPayload、normalizeStartRequest 的显式校验。
 */
import assert from "node:assert/strict";
import test from "node:test";
import { appendFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describeForPanel, PanelServer } from "../lib/server.js";
import { campaignSummary } from "../lib/ledger.js";
import { makeEngine as makeRealEngine, makeRunner, withTempDir } from "./fake-runner.mjs";

const TOKEN_HEADER = "x-agent-cluster-token";

test("终态 campaign 的遗留 open 问题不计入 openQuestions", () => {
  const open = { questions: [{ id: "q-1", state: "open" }] };
  assert.equal(PanelServer.prototype.openQuestionsOf({ ...open, status: "completed" }), 0);
  assert.equal(PanelServer.prototype.openQuestionsOf({ ...open, status: "cancelled" }), 0);
  assert.equal(PanelServer.prototype.openQuestionsOf({ ...open, status: "failed" }), 0);
  assert.equal(PanelServer.prototype.openQuestionsOf({ ...open, status: "running" }), 1);
  assert.equal(PanelServer.prototype.openQuestionsOf({ ...open, status: "blocked" }), 1, "blocked 可恢复，保留待回答");
  assert.equal(PanelServer.prototype.openQuestionsOf({ ...open, status: "listening" }), 1, "continuous 活跃，保留待回答");
  const answered = { questions: [{ id: "q-1", state: "answered" }] };
  assert.equal(PanelServer.prototype.openQuestionsOf({ ...answered, status: "running" }), 0);
});

test("server /api/state workbench：原始名册 closeout 进入投影，报告待收口与回执失败可见", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "ac-server-team-closeout-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  appendFileSync(join(dir, "team-reports.jsonl"), `${JSON.stringify({
    id: "team-report-server-1", seq: 1, at: "2026-12-22T05:05:00.000Z",
    teamId: "team-server", assignmentId: "a-server-run", kind: "completed",
    text: "Leader 已报告，等待收口。", evidence: ["work/a.md"], deliveryState: "delivered",
  })}\n`, { mode: 0o600 });
  const team = {
    id: "team-server", workspaceId: "ws-server", name: "state 收口组", charter: "服务端投影",
    status: "active", maxWorkers: 2, leader: { sessionId: "leader-server", name: "组长" },
    sponsorSessionId: "owner-server",
    assignments: [
      {
        id: "a-server-run", state: "running", goal: "报告后待收口", doneWhen: "状态落盘",
        closeout: {
          phase: "reported_waiting_closeout", reason: "final_report_received",
          rounds: 1, maxRounds: 8, reportId: "team-report-server-1",
        },
      },
      {
        id: "a-server-failed", state: "failed", stopReason: "follow_up_wait_timeout",
        summary: "追等超时", endedAt: "2026-12-22T05:10:00.000Z",
        closeout: {
          phase: "settled", settledState: "failed",
          receipt: { deliveryState: "failed", attempts: 2, retryable: true, error: "no_agent" },
        },
      },
    ],
  };
  const engine = makeEngine({ stateDir: dir, teamRoster: { list: () => [team] } });
  const server = makeServer({ engine });
  const projection = server.workbenchView({
    campaigns: [], projectOwners: null, workspaces: [{ id: "ws-server", title: "服务端项目", path: "/proj/server" }],
    now: "2026-12-22T05:20:00.000Z",
  });
  const cards = new Map(projection.workCards.map((card) => [card.itemId, card]));
  const running = cards.get("a-server-run");
  assert.equal(running.state, "running");
  assert.equal(running.closeout.phase, "reported_waiting_closeout");
  assert.equal(running.closeout.reportId, "team-report-server-1");
  assert.ok(running.gaps.some((gap) => /已收到终局报告/.test(gap) && /报告不等于完成\/验收/.test(gap)));
  assert.equal(projection.sources.teamReports, 1, "server workbenchView 必须读取 team report journal 供卡片回读");
  const failed = cards.get("a-server-failed");
  assert.equal(failed.state, "blocked");
  assert.ok(failed.gaps.some((gap) => /终态回执未送达/.test(gap) && /no_agent/.test(gap)));
});

test("终态 campaign 的遗留 pending 审批不计入 pendingApprovals", () => {
  const pending = { approvals: [{ requestId: "r-1", state: "pending" }] };
  assert.equal(PanelServer.prototype.pendingApprovalsOf({ ...pending, status: "completed" }), 0);
  assert.equal(PanelServer.prototype.pendingApprovalsOf({ ...pending, status: "cancelled" }), 0);
  assert.equal(PanelServer.prototype.pendingApprovalsOf({ ...pending, status: "running" }), 1);
  assert.equal(PanelServer.prototype.pendingApprovalsOf({ ...pending, status: "blocked" }), 1, "blocked 保留待审批");
});

test("campaignSummaryView 对终态旧数据归零且不生成待审批原因", () => {
  const campaign = makeCampaign({
    status: "completed",
    approvals: [{ requestId: "r-1", state: "pending" }],
    questions: [{ id: "q-1", state: "open" }],
  });
  const view = PanelServer.prototype.campaignSummaryView(campaign);
  assert.equal(view.pendingApprovals, 0);
  assert.equal(view.openQuestions, 0);
  assert.equal(view.attentionReasons.some((reason) => reason.code === "pending-approval"), false);
  assert.equal(view.attentionReasons.some((reason) => reason.code === "open-question"), false);
});

function makeCampaign(overrides = {}) {
  const nodes = overrides.nodes || [
    {
      id: "u1",
      kind: "unit",
      phaseId: "p1",
      title: "单元一",
      status: "completed",
      sessionId: "sess-u1",
      sessionMode: "session",
      deps: [],
      verifies: [],
      model: { provider: "moonshot", model: "kimi-k3", family: "moonshot", label: "moonshot/kimi-k3", tier: 3, roles: null, origin: "platform" },
      modelReason: "均衡",
      tokens: { input: 10, output: 5 },
      attempts: 1,
      writeScope: ["a.md"],
      result: { summary: "单元一完成", hash: "h1" },
      acceptance: { pass: true },
    },
    {
      id: "verify",
      kind: "verify",
      title: "独立验收",
      status: "pending",
      deps: ["u1"],
      verifies: ["u1"],
      tokens: { input: 2, output: 1 },
    },
  ];
  return {
    id: "c1",
    objective: "整理两份审计结论",
    status: "running",
    stage: "s1",
    topology: "mapReduce",
    workspace: { path: "/tmp/ws" },
    owner: { sessionId: "sess-owner" },
    singleInterface: { sessionId: "sess-human" },
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:10:00.000Z",
    units: [{ id: "u1", status: "accepted" }, { id: "u2", status: "pending" }],
    approvals: [{ state: "pending" }, { state: "grant" }],
    constraints: [{ text: "只用中文" }],
    events: [{ kind: "started" }],
    policyVersion: "v1",
    mission: { complete: false },
    blockedReason: null,
    scorecard: null,
    ...overrides,
    nodes,
  };
}

function makeEngine(overrides = {}) {
  const ledgers = overrides.ledgers || { c1: [{ seq: 1, kind: "campaign.started", at: "2026-01-01T00:00:00.000Z", hash: "abcdef0123456789" }] };
  const calls = { refreshCatalog: 0, savedOverrides: null };
  return {
    catalog: [
      { provider: "moonshot", model: "kimi-k3", name: "Kimi K3", family: "moonshot", tier: 3, capabilities: { reasoning: 3 } },
      { provider: "openai", model: "gpt-5.5", name: "GPT 5.5", family: "openai", tier: 3, capabilities: { reasoning: 3 } },
    ],
    overrides: { models: {} },
    catalogSources: ["dsh"],
    catalogErrors: [],
    runner: { stats: { running: 0 } },
    campaigns: [makeCampaign()],
    summaries: null,
    get(id) {
      return (this.campaigns || []).find((c) => c.id === id) || null;
    },
    list() {
      return this.summaries || this.campaigns || [];
    },
    ledger(id) {
      return ledgers[id] || [];
    },
    subscribe() {
      return () => {};
    },
    async refreshCatalog() {
      calls.refreshCatalog += 1;
    },
    async saveModelOverrides(models) {
      calls.savedOverrides = models;
      this.overrides = { models: models.models || {} };
      return this.overrides;
    },
    ...overrides,
    calls,
  };
}

function makeServer({ ctx = { get: () => null }, engine = makeEngine(), config = { routePath: "/plugins/agent-cluster" } } = {}) {
  return new PanelServer({ ctx, engine, config, logger: () => {} });
}

function req({ remoteAddress = "127.0.0.1", host = "127.0.0.1:58103", origin, token, url = "/plugins/agent-cluster/api/state" } = {}) {
  const headers = { host };
  if (origin) headers.origin = origin;
  if (token) headers[TOKEN_HEADER] = token;
  return { method: "GET", url, headers, socket: { remoteAddress }, on: () => {} };
}

function makeRes() {
  const res = {
    statusCode: null,
    headers: null,
    body: "",
    writeHead(code, headers) {
      res.statusCode = code;
      res.headers = headers;
    },
    end(body) {
      res.body += body || "";
    },
  };
  return res;
}

// ---------------------------------------------------------------------------
// 鉴权：三层都过才放行；token 优先，缺 token 时允许 DSH connection 层兜底
// ---------------------------------------------------------------------------

test("server: authorized 只认回环 socket + 回环 Host，token 或 connection 兜底才放行", () => {
  const server = makeServer();
  const token = server.token;
  assert.deepEqual(server.injectionRows().map((row) => row.name), ["AGENT_CLUSTER_API", "AGENT_CLUSTER_TOKEN"]);
  assert.equal(server.injectionRows()[1].value, token);

  assert.equal(server.authorized(req({ token })), true, "回环 + token 应放行");
  assert.equal(server.authorized(req({ token, url: `/plugins/agent-cluster/api/state?token=${token}` })), true, "query token 也应放行");
  assert.equal(server.authorized(req({ token: "wrong" })), false, "token 错误且无兜底应拒绝");
  assert.equal(server.authorized(req({ remoteAddress: "10.1.2.3", token })), false, "非回环 socket 必须拒绝");
  assert.equal(server.authorized(req({ host: "evil.example", token })), false, "非回环 Host 必须拒绝（防 DNS rebinding）");
  assert.equal(server.authorized(req({ token, origin: "http://evil.example" })), false, "跨源 Origin 必须拒绝");
  assert.equal(server.authorized(req({ token, origin: "http://127.0.0.1:58103" })), true, "同源 Origin 放行");
});

test("server: 无 token 时只信 connection.requestRejection 的兜底判定", () => {
  const okServer = makeServer({ ctx: { get: (name) => (name === "connection" ? { requestRejection: () => undefined } : null) } });
  assert.equal(okServer.authorized(req()), true);
  const badServer = makeServer({ ctx: { get: (name) => (name === "connection" ? { requestRejection: () => ({ status: 403 }) } : null) } });
  assert.equal(badServer.authorized(req()), false);
  const throwing = makeServer({ ctx: { get: (name) => (name === "connection" ? { requestRejection: () => { throw new Error("boom"); } } : null) } });
  assert.equal(throwing.authorized(req()), false);
});

test("server: GET /api/bootstrap 只认回环同源，不要求长期 token", async () => {
  const server = makeServer();
  const ok = makeRes();
  await server.handle(req({ url: "/plugins/agent-cluster/api/bootstrap" }), ok);
  assert.equal(ok.statusCode, 200);
  const payload = JSON.parse(ok.body);
  assert.equal(payload.ok, true);
  assert.equal(payload.token, server.token);
  assert.equal(payload.api, "/plugins/agent-cluster");

  const crossOrigin = makeRes();
  await server.handle(req({ url: "/plugins/agent-cluster/api/bootstrap", origin: "http://evil.example" }), crossOrigin);
  assert.equal(crossOrigin.statusCode, 403);

  const remote = makeRes();
  await server.handle(req({ url: "/plugins/agent-cluster/api/bootstrap", remoteAddress: "10.0.0.9" }), remote);
  assert.equal(remote.statusCode, 403);
});

// ---------------------------------------------------------------------------
// route 状态码
// ---------------------------------------------------------------------------

test("server: 未授权请求 403、未知路径 404、缺 id 400、缺失 campaign 404", async () => {
  const engine = makeEngine();
  const server = makeServer({ engine });
  const denied = makeRes();
  await server.handle(req(), denied);
  assert.equal(denied.statusCode, 403);
  assert.deepEqual(JSON.parse(denied.body), { ok: false, error: "forbidden", status: 403 });

  const notFound = makeRes();
  await server.handle(req({ token: server.token, url: "/plugins/agent-cluster/api/nope" }), notFound);
  assert.equal(notFound.statusCode, 404);

  const missingId = makeRes();
  await server.handle(req({ token: server.token, url: "/plugins/agent-cluster/api/campaign" }), missingId);
  assert.equal(missingId.statusCode, 400);
  assert.equal(JSON.parse(missingId.body).error, "id required");

  const missingCampaign = makeRes();
  await server.handle(req({ token: server.token, url: "/plugins/agent-cluster/api/campaign?id=ghost" }), missingCampaign);
  assert.equal(missingCampaign.statusCode, 404);

  const state = makeRes();
  await server.handle(req({ token: server.token }), state);
  assert.equal(state.statusCode, 200);
  assert.equal(JSON.parse(state.body).ok, true);
});

// ---------------------------------------------------------------------------
// campaignPayload：只回窗口，不整棵树
// ---------------------------------------------------------------------------

test("server: campaignPayload 分页窗口默认 80、夹在 10..200，offset/hasMore/total 自洽", async () => {
  const nodes = Array.from({ length: 25 }, (_, i) => ({
    id: `u${i + 1}`,
    kind: i % 5 === 4 ? "verify" : "unit",
    title: `任务 ${i + 1}`,
    taskText: i % 2 === 0 ? "审计 A" : "审计 B",
    status: i % 3 === 0 ? "completed" : "pending",
    tokens: { input: 1, output: 1 },
    manualText: "manual-".repeat(500),
  }));
  const engine = makeEngine({ campaigns: [makeCampaign({ id: "c9", nodes })] });
  const server = makeServer({ engine });

  const all = await server.campaignPayload(new URLSearchParams({ id: "c9" }));
  assert.equal(all.page.limit, 80);
  assert.equal(all.page.total, 25);
  assert.equal(all.page.hasMore, false);
  assert.equal(all.nodes.length, 25);
  assert.equal(all.campaign.id, "c9");
  assert.equal(all.campaign.totalUnits, 2);
  assert.equal(all.campaign.acceptedUnits, 1);
  assert.equal(all.campaign.units, "1/2");
  assert.equal(all.campaign.tokens.input, 25);

  const clampedLow = await server.campaignPayload(new URLSearchParams({ id: "c9", limit: "1" }));
  assert.equal(clampedLow.page.limit, 10);
  const clampedHigh = await server.campaignPayload(new URLSearchParams({ id: "c9", limit: "999" }));
  assert.equal(clampedHigh.page.limit, 200);

  const page2 = await server.campaignPayload(new URLSearchParams({ id: "c9", offset: "10", limit: "10" }));
  assert.equal(page2.nodes.length, 10);
  assert.equal(page2.nodes[0].id, "u11");
  assert.equal(page2.page.hasMore, true);
  assert.equal(page2.page.offset, 10);

  const negative = await server.campaignPayload(new URLSearchParams({ id: "c9", offset: "-5" }));
  assert.equal(negative.page.offset, 0);
  assert.match(all.nodes[0].manualText, /^manual-/, "默认投影保留手册快照");

  const lean = await server.campaignPayload(new URLSearchParams({ id: "c9", lean: "1" }));
  assert.equal(lean.nodes[0].manualText, undefined, "lean=1 不把每节点 20KB 手册正文下发给面板");
  assert.equal(lean.page.total, 25, "lean 只裁剪字段，不影响分母");
});

test("server: campaignPayload 支持 kind/status/q 过滤，counts 按过滤后集合统计", async () => {
  const nodes = Array.from({ length: 25 }, (_, i) => ({
    id: `u${i + 1}`,
    kind: i % 5 === 4 ? "verify" : "unit",
    title: `任务 ${i + 1}`,
    taskText: i % 2 === 0 ? "审计 A" : "审计 B",
    status: i % 3 === 0 ? "completed" : "pending",
    tokens: { input: 0, output: 0 },
  }));
  const engine = makeEngine({ campaigns: [makeCampaign({ id: "c9", nodes })] });
  const server = makeServer({ engine });

  const units = await server.campaignPayload(new URLSearchParams({ id: "c9", kind: "unit" }));
  assert.equal(units.page.total, 20);
  assert.ok(units.nodes.every((node) => node.kind === "unit"));

  const pending = await server.campaignPayload(new URLSearchParams({ id: "c9", status: "pending" }));
  assert.ok(pending.nodes.every((node) => node.status === "pending"));
  assert.equal(pending.page.counts.pending, pending.page.total);

  const q = await server.campaignPayload(new URLSearchParams({ id: "c9", q: "审计 a" }));
  assert.equal(q.page.total, 13);
  const none = await server.campaignPayload(new URLSearchParams({ id: "c9", q: "不存在的词" }));
  assert.equal(none.page.total, 0);
  assert.equal(none.nodes.length, 0);
  assert.deepEqual(none.page.counts, {});
});

test("server: campaignPayload 返回账本尾部（seq/kind/at/hash/payload）与摘要、约束、事件窗口", async () => {
  const entries = Array.from({ length: 70 }, (_, i) => ({ seq: i + 1, kind: "node.started", at: `2026-01-01T00:00:0${i % 10}.000Z` }));
  const engine = makeEngine({ ledgers: { c1: entries } });
  const server = makeServer({ engine });
  const payload = await server.campaignPayload(new URLSearchParams({ id: "c1" }));
  assert.equal(payload.ledger.length, 60);
  assert.equal(payload.ledger[0].seq, 11);
  assert.deepEqual(Object.keys(payload.ledger[0]).sort(), ["at", "campaignId", "hash", "kind", "payload", "seq"]);
  assert.equal(payload.ledger[0].hash, null);
  assert.equal(payload.ledger[0].payload, null);
  assert.ok(payload.events.length <= 40);
  assert.deepEqual(payload.constraints.map((c) => c.text), ["只用中文"]);
});

test("server: nodeView 只给面板字段，模型缺省时 label/tokens/数组兜底", () => {
  const server = makeServer();
  const view = server.nodeView(makeCampaign().nodes[0]);
  assert.deepEqual(Object.keys(view).sort(), [
    "acceptance", "acceptedAtVersion", "adoptedFromShadow", "adoption", "artifacts", "attempts",
    "audit", "constraintChecks", "currentError",
    "deps", "derivedAcceptance", "durationMs", "endedAt", "envelope", "error", "evidence", "id", "kind",
    "lastError", "manualHash", "manualIds", "manualText", "modeFallbackReason", "model", "modelReason", "permission",
    "permissionInferred", "phaseId", "provider", "resultHash", "retryHistory", "sessionId", "sessionMode",
    "startedAt", "status", "stopReason",
    "summary", "team", "teamRole", "teamSize", "title", "tokens", "verdict", "verification", "verifies", "writeScope",
  ]);
  assert.equal(view.team, null);
  assert.equal(view.teamRole, null);
  assert.equal(view.teamSize, null);
  assert.equal(view.model.label, "moonshot/kimi-k3");
  assert.equal(view.summary, "单元一完成");
  assert.equal(view.resultHash, "h1");
  assert.equal(view.provider, "moonshot");
  assert.deepEqual(view.deps, []);
  assert.deepEqual(view.artifacts, []);

  const bare = server.nodeView({ id: "bare", kind: "unit", title: "无模型", status: "pending" });
  assert.equal(bare.model, null);
  assert.deepEqual(bare.tokens, { input: 0, output: 0 });
  assert.deepEqual(bare.deps, []);
  assert.deepEqual(bare.verifies, []);
  assert.equal(bare.sessionId, null);
  assert.equal(bare.summary, null);
  assert.equal(bare.envelope, null);
});

test("server: campaignSummaryView 透出三档权限，旧 campaign 按阶段/写模式推断（不写回）", () => {
  const server = makeServer();
  const explicit = server.campaignSummaryView(makeCampaign({ permission: "workspace", stage: "s2" }));
  assert.equal(explicit.permission, "workspace");
  assert.equal(explicit.permissionInferred, false);
  assert.equal(explicit.stage, "s2", "推断与透出都不改写 campaign 本身");

  const snapshot = server.campaignSummaryView(makeCampaign({ permission: null, requestSnapshot: { permission: "full" }, stage: "s3" }));
  assert.equal(snapshot.permission, "full");
  assert.equal(snapshot.permissionInferred, false);

  const legacyReadonly = server.campaignSummaryView(makeCampaign({ stage: "s1" }));
  assert.equal(legacyReadonly.permission, "readonly");
  assert.equal(legacyReadonly.permissionInferred, true, "S1 旧 campaign 推断只读并标记 inferred");

  const legacyWorkspace = server.campaignSummaryView(makeCampaign({ stage: "S2", taskSpec: { writeMode: "partitioned" } }));
  assert.equal(legacyWorkspace.permission, "workspace");
  assert.equal(legacyWorkspace.permissionInferred, true);

  const invalid = server.campaignSummaryView(makeCampaign({ stage: "S2", permission: "danger-full-access?" }));
  assert.equal(invalid.permission, "workspace", "未知权限 fail-closed 回落到推断值，不显示 unknown");
  assert.equal(invalid.permissionInferred, true);
});

test("server: nodeView 透出节点权限，verify/audit 恒只读，缺失/非法值回落只读", () => {
  const server = makeServer();
  const unit = server.nodeView({ id: "u1", kind: "unit", permission: "full" });
  assert.equal(unit.permission, "full");
  assert.equal(unit.permissionInferred, false);

  const legacy = server.nodeView({ id: "u1", kind: "unit" });
  assert.equal(legacy.permission, "readonly");
  assert.equal(legacy.permissionInferred, true);

  const verify = server.nodeView({ id: "v1", kind: "verify", permission: "workspace" });
  assert.equal(verify.permission, "readonly", "验收会话永远没有写权限");
  assert.equal(verify.permissionInferred, false);

  const audit = server.nodeView({ id: "a1", kind: "audit", permission: "full" });
  assert.equal(audit.permission, "readonly");

  const invalid = server.nodeView({ id: "u2", kind: "unit", permission: "root" });
  assert.equal(invalid.permission, "readonly");
  assert.equal(invalid.permissionInferred, true);
});

test("server: campaignPayload 的 summary/detail 都带 permission，节点页带节点权限", async () => {
  const campaign = makeCampaign({
    permission: "workspace",
    nodes: [
      { id: "u1", kind: "unit", phaseId: "p1", title: "单元一", status: "completed", permission: "workspace", deps: [] },
      { id: "verify", kind: "verify", phaseId: "p3", title: "独立验收", status: "pending", deps: ["u1"] },
    ],
  });
  const server = makeServer({ engine: makeEngine({ campaigns: [campaign] }) });
  const payload = await server.campaignPayload(new URLSearchParams({ id: "c1" }));
  assert.equal(payload.permission, "workspace");
  assert.equal(payload.summary.permission, "workspace");
  assert.equal(payload.detail.permission, "workspace");
  assert.equal(payload.detail.permissionInferred, false);
  const [unit, verify] = payload.topology.nodes;
  assert.equal(unit.permission, "workspace");
  assert.equal(verify.permission, "readonly");
});

// ---------------------------------------------------------------------------
// state / models / describeForPanel
// ---------------------------------------------------------------------------

test("server: state 汇总 counts/usage/queue，只把待人工与有待审批的 campaign 放进 queue", async () => {
  // engine.list() 返回的是索引摘要（campaignSummary），不是整棵树
  const campaignA = { id: "a", objective: "目标 A", status: "completed", stage: "s1", tokens: { input: 10, output: 5 }, pendingApprovals: 0 };
  const campaignB = { id: "b", objective: "目标 B", status: "awaiting-human", stage: "s1", tokens: { input: 0, output: 0 }, pendingApprovals: 1 };
  const campaignC = { id: "c", objective: "目标 C", status: "running", stage: "s1", tokens: { input: 0, output: 0 }, pendingApprovals: 1 };
  const engine = makeEngine({ summaries: [campaignA, campaignB, campaignC] });
  const ctx = {
    get: (name) => (name === "agentDefaultModel"
      ? { currentSelection: async () => ({ provider: "deepseek-official", model: "deepseek-v4.1-flash", reasoningEffort: "medium" }) }
      : null),
  };
  const server = makeServer({ engine, ctx });
  const state = await server.state();
  assert.equal(state.ok, true);
  assert.equal(state.counts.completed, 1);
  assert.equal(state.counts["awaiting-human"], 1);
  assert.deepEqual(state.usage, { input: 10, output: 5 });
  assert.equal(state.models, 2);
  assert.equal(state.queue.length, 2);
  assert.deepEqual(state.queue.map((item) => item.id), ["b", "c"]);
  assert.equal(state.queue[0].pendingApprovals, 1);
  assert.deepEqual(state.defaultModel, { provider: "deepseek-official", model: "deepseek-v4.1-flash", reasoningEffort: "medium" });
  assert.deepEqual(state.settings, { policyVersion: "v2" });
  assert.equal(state.route, "/plugins/agent-cluster");
});

test("server: describeForPanel 归一化 key/origin/roles，evidence 只留 6 条", () => {
  const panel = describeForPanel({
    provider: "moonshot",
    model: "kimi-k3",
    name: "Kimi K3",
    family: "moonshot",
    tier: 3,
    roles: "all",
    capabilities: { reasoning: 3 },
    contextWindow: 256000,
    costTier: 2,
    latencyTier: 1,
    maxParallel: 2,
    available: true,
    toolAllowed: true,
    dataAllowed: true,
    evidence: Array.from({ length: 9 }, (_, i) => ({ capability: `c${i}` })),
  });
  assert.equal(panel.key, "moonshot/kimi-k3");
  assert.equal(panel.id, "kimi-k3");
  assert.equal(panel.origin, "platform");
  assert.equal(panel.roles, "all");
  assert.equal(panel.contextLimit, 256000);
  assert.equal(panel.evidence.length, 6);
  assert.equal(describeForPanel({ provider: "p", model: "m", family: "f", roles: ["verify"] }).roles[0], "verify");
});

test("server: modelsPayload 合并 DSH 目录/覆盖表/来源/错误，llm 不可用时也返回覆盖表", async () => {
  const engine = makeEngine();
  engine.overrides = { models: { "moonshot/kimi-k3": { tier: 3 } } };
  engine.catalogSources = ["dsh", "config"];
  engine.catalogErrors = ["某 provider 目录读取失败"];
  const llm = {
    listProviders: async () => [{ id: "moonshot", name: "Moonshot" }, { id: "openai", name: "OpenAI" }],
    listModels: async (id) => (id === "moonshot" ? [{ id: "kimi-k3" }] : Promise.reject(new Error("nope"))),
  };
  const server = makeServer({ engine, ctx: { get: (name) => (name === "llm" ? llm : null) } });
  const payload = await server.modelsPayload();
  assert.equal(payload.ok, true);
  assert.equal(engine.calls.refreshCatalog, 1);
  assert.equal(payload.catalog.length, 2);
  assert.equal(payload.catalog[0].key, "moonshot/kimi-k3");
  assert.deepEqual(payload.overrides, { models: { "moonshot/kimi-k3": { tier: 3 } } });
  assert.deepEqual(payload.sources, ["dsh", "config"]);
  assert.deepEqual(payload.errors, ["某 provider 目录读取失败"]);
  assert.deepEqual(payload.dsh, [
    { id: "moonshot", name: "Moonshot", models: [{ id: "kimi-k3" }] },
    { id: "openai", name: "OpenAI", models: [] },
  ]);

  const blind = makeServer({ engine: makeEngine(), ctx: { get: () => null } });
  const blindPayload = await blind.modelsPayload();
  assert.equal(blindPayload.dsh.length, 0);
  assert.equal(blindPayload.catalog.length, 2);
});

// ---------------------------------------------------------------------------
// normalizeStartRequest：面板没有会话上下文时的兜底
// ---------------------------------------------------------------------------

test("server: normalizeStartRequest 不再用首个注册工作区兜底，缺 workspace 直接 422", async () => {
  const ctx = {
    get: (name) => (name === "workspaceRegistry"
      ? {
        list: () => [
          { id: "missing", defaultEnvironmentId: "env-missing", title: "missing" },
          { id: "ws1", defaultEnvironmentId: "env-ws1", title: "ws1" },
        ],
        environments: { mainDirectory: (environmentId) => ({ "env-missing": "/gone", "env-ws1": "/tmp/ws1" }[environmentId] || "") },
      }
      : null),
  };
  const server = makeServer({ ctx });
  await assert.rejects(
    server.normalizeStartRequest({
      objective: "  做审计  ",
      risk: "r2",
      taskSpec: { writeMode: "partitioned" },
      plan: { units: [{ title: "t", prompt: "p" }] },
      constraints: ["只用中文"],
    }),
    (error) => error.status === 422 && error.code === "workspace_required",
    "显式 workspace 缺失必须 fail-closed，而不是取注册表第一个",
  );
});

test("server: normalizeStartRequest 显式 workspacePath 优先于注册表，owner 支持对象/字符串", async () => {
  const server = makeServer();
  const request = await server.normalizeStartRequest({
    workspacePath: "/explicit",
    owner: { sessionId: "s1" },
    singleInterface: "s2",
  });
  assert.equal(request.workspacePath, "/explicit");
  assert.equal(request.workspaceId, undefined);
  assert.deepEqual(request.owner, { sessionId: "s1" });
  assert.deepEqual(request.singleInterface, { sessionId: "s2" });

  const stringOwner = await server.normalizeStartRequest({ workspacePath: "/x", owner: "sess-9" });
  assert.deepEqual(stringOwner.owner, { sessionId: "sess-9", agentName: "panel" });
});

// ---------------------------------------------------------------------------
// REST v3：约束 / revisions / export / 流 ticket / start 摘要
// ---------------------------------------------------------------------------

function makeConstraintEngine({ ledgers } = {}) {
  const calls = { addConstraints: null };
  const engine = makeEngine(ledgers ? { ledgers } : {});
  engine.campaigns = [makeCampaign({
    constraintRevision: "r2",
    constraintState: {
      revision: "r2",
      hash: "h2",
      active: [{ id: "k-1", text: "只用中文", enforcement: ["prompt"], status: "active" }],
      history: [{ revision: "r1", hash: "h1", active: [{ text: "旧约束" }] }],
    },
  })];
  engine.constraintState = async (id) => (id === "c1" ? engine.campaigns[0].constraintState : null);
  engine.addConstraints = async (id, input, options) => {
    calls.addConstraints = { id, input, options };
    if (id === "ghost") return { ok: false, error: "campaign not found" };
    return {
      ok: true,
      campaign: { id },
      added: ["新约束"],
      delivered: [{ nodeId: "u1", delivery: { hash: "d1" } }],
      revision: "r3",
      commitId: "cm-1",
      effective: [{ id: "k-2", text: "新约束" }],
      invalidations: [{ nodeId: "u1" }],
    };
  };
  engine.constraintCalls = calls;
  return engine;
}

function makePost({ url, body, token, origin = null, remoteAddress = "127.0.0.1", host = "127.0.0.1:58103" }) {
  const handlers = {};
  const headers = { host };
  if (token) headers[TOKEN_HEADER] = token;
  if (origin) headers.origin = origin;
  const req = {
    method: "POST",
    url,
    headers,
    socket: { remoteAddress },
    handlers,
    on(event, fn) {
      handlers[event] = fn;
    },
  };
  setImmediate(() => {
    if (body !== undefined) {
      handlers.data?.(Buffer.from(typeof body === "string" ? body : JSON.stringify(body)));
    }
    handlers.end?.();
  });
  return req;
}

function makeStreamReq({ url, token, host = "127.0.0.1:58103" }) {
  const handlers = {};
  const headers = { host };
  if (token) headers[TOKEN_HEADER] = token;
  return {
    method: "GET",
    url,
    headers,
    socket: { remoteAddress: "127.0.0.1" },
    handlers,
    on(event, fn) {
      handlers[event] = fn;
    },
  };
}

function makeStreamRes() {
  const res = {
    statusCode: null,
    headers: null,
    chunks: [],
    writableLength: 0,
    writeHead(code, headers) {
      res.statusCode = code;
      res.headers = headers;
    },
    write(chunk) {
      res.chunks.push(String(chunk));
      return true;
    },
    end() {},
  };
  return res;
}

test("server: 写路由拒绝无 token 的 connection 兜底，body 自证 human 不能提权", async () => {
  const engine = makeConstraintEngine();
  const server = makeServer({
    engine,
    ctx: { get: (name) => (name === "connection" ? { requestRejection: () => undefined } : null) },
  });
  const denied = makeRes();
  await server.handle(makePost({
    url: "/plugins/agent-cluster/api/constrain",
    body: {
      id: "c1",
      constraints: ["越权约束"],
      by: "human",
      approver: "human",
      source: "human",
      actor: { kind: "human", trust: "verified", origin: "panel" },
    },
  }), denied);
  assert.equal(denied.statusCode, 403);
  assert.match(JSON.parse(denied.body).error, /人类/);
  assert.equal(engine.constraintCalls.addConstraints, null, "未验证身份不得触达 engine");

  // 只读 GET 在 connection 兜底下仍放行，证明拒绝的是写身份而不是整条通道。
  const read = makeRes();
  await server.handle(req(), read);
  assert.equal(read.statusCode, 200);
});

test("server: GET /api/constraints 返回 legacy 文本、revision 查询与 404 语义", async () => {
  const engine = makeConstraintEngine();
  const server = makeServer({ engine });
  const token = server.token;

  const current = makeRes();
  await server.handle(req({ token, url: "/plugins/agent-cluster/api/constraints?id=c1" }), current);
  assert.equal(current.statusCode, 200);
  const currentBody = JSON.parse(current.body);
  assert.equal(currentBody.isCurrent, true);
  assert.equal(currentBody.revision, "r2");
  assert.equal(currentBody.active[0].text, "只用中文");
  assert.equal(currentBody.active[0].legacy, false);
  assert.equal(currentBody.history.length, 1);

  const old = makeRes();
  await server.handle(req({ token, url: "/plugins/agent-cluster/api/constraints?id=c1&revision=r1" }), old);
  assert.equal(old.statusCode, 200);
  const oldBody = JSON.parse(old.body);
  assert.equal(oldBody.isCurrent, false);
  assert.equal(oldBody.revision, "r1");
  assert.equal(oldBody.active[0].text, "旧约束");
  assert.equal(oldBody.active[0].legacy, true);

  const unknown = makeRes();
  await server.handle(req({ token, url: "/plugins/agent-cluster/api/constraints?id=c1&revision=r9" }), unknown);
  assert.equal(unknown.statusCode, 404);
  assert.equal(JSON.parse(unknown.body).code, "revision_not_found");

  const missingId = makeRes();
  await server.handle(req({ token, url: "/plugins/agent-cluster/api/constraints" }), missingId);
  assert.equal(missingId.statusCode, 400);

  const ghost = makeRes();
  await server.handle(req({ token, url: "/plugins/agent-cluster/api/constraints?id=ghost" }), ghost);
  assert.equal(ghost.statusCode, 404);
  assert.equal(JSON.parse(ghost.body).code, "campaign_not_found");
});

test("server: POST /api/constraints 校验 operation/baseRevision 并透传新字段", async () => {
  const engine = makeConstraintEngine();
  const server = makeServer({ engine });
  const token = server.token;
  const res = makeRes();
  await server.handle(makePost({
    token,
    url: "/plugins/agent-cluster/api/constraints",
    body: {
      id: "c1",
      baseRevision: "r2",
      expectedActiveHash: "h2",
      note: "人工补充",
      operations: [
        { action: "add", constraint: { text: "新约束", enforcement: ["prompt"] } },
        { action: "withdraw", targetConstraintId: "k-1" },
      ],
    },
  }), res);
  assert.equal(res.statusCode, 200);
  const body = JSON.parse(res.body);
  assert.equal(body.ok, true);
  assert.equal(body.revision, "r3");
  assert.deepEqual(body.effective, [{ id: "k-2", text: "新约束" }]);
  assert.deepEqual(body.invalidations, [{ nodeId: "u1" }]);
  assert.deepEqual(body.deliveries, [{ nodeId: "u1", delivery: { hash: "d1" } }]);
  assert.equal(body.adapter, undefined, "v3 路由不打兼容标记");
  assert.equal(body.requestId, "cm-1", "面板/审计用 requestId 标识本次落账");

  const call = engine.constraintCalls.addConstraints;
  assert.equal(call.id, "c1");
  assert.equal(call.input.operations.length, 2);
  assert.equal(call.input.operations[0].action, "add");
  assert.equal(call.input.operations[0].expectedActiveHash, "h2");
  assert.equal(call.input.baseRevision, "r2");
  assert.equal(call.options.baseRevision, "r2");
  assert.equal(call.options.expectedActiveHash, "h2");
  assert.equal(call.options.source, "human");
  assert.equal(call.options.actor.kind, "human");
  assert.equal(call.options.actor.trust, "verified");
  assert.equal(call.options.note, "人工补充");
});

test("server: POST /api/constraints 冲突返回 409 与稳定 code/details", async () => {
  const engine = makeConstraintEngine();
  engine.addConstraints = async () => {
    const error = new Error("约束版本已过期");
    error.status = 409;
    error.code = "constraint_conflict";
    error.details = { expectedActiveHash: "h-old", actualActiveHash: "h2" };
    throw error;
  };
  const server = makeServer({ engine });
  const res = makeRes();
  await server.handle(makePost({
    token: server.token,
    url: "/plugins/agent-cluster/api/constraints",
    body: { id: "c1", baseRevision: "r1", operations: [{ action: "add", constraint: { text: "x" } }] },
  }), res);
  assert.equal(res.statusCode, 409);
  const body = JSON.parse(res.body);
  assert.equal(body.code, "constraint_conflict");
  assert.deepEqual(body.details, { expectedActiveHash: "h-old", actualActiveHash: "h2" });
});

test("server: /api/constrain 旧格式适配器保留 added/delivered 并标记 adapter", async () => {
  const engine = makeConstraintEngine();
  const server = makeServer({ engine });
  const res = makeRes();
  await server.handle(makePost({
    token: server.token,
    url: "/plugins/agent-cluster/api/constrain",
    body: { id: "c1", constraints: [{ text: "旧格式约束" }] },
  }), res);
  assert.equal(res.statusCode, 200);
  const body = JSON.parse(res.body);
  assert.deepEqual(body.added, ["新约束"]);
  assert.deepEqual(body.delivered, [{ nodeId: "u1", delivery: { hash: "d1" } }]);
  assert.equal(body.adapter, "/api/constrain");
  assert.deepEqual(engine.constraintCalls.addConstraints.input, [{ text: "旧格式约束" }]);
});

test("server: GET /api/revisions 组合 plan/execution/constraint 与账本历史", async () => {
  const engine = makeConstraintEngine({
    ledgers: {
      c1: [
        { seq: 1, kind: "campaign.started", at: "2026-01-01T00:00:00.000Z" },
        { seq: 2, kind: "campaign.constraint", at: "2026-01-01T00:01:00.000Z", payload: { revision: "r2" } },
        { seq: 3, kind: "approval.granted", at: "2026-01-01T00:02:00.000Z" },
        { seq: 4, kind: "constraint.acknowledged", at: "2026-01-01T00:03:00.000Z" },
      ],
    },
  });
  const campaign = engine.campaigns[0];
  campaign.planRevision = "p9";
  campaign.executionRevision = {
    revision: "e5",
    hash: "he5",
    parts: { manualSetHash: "mh", policyHash: "ph" },
  };
  const server = makeServer({ engine });
  const res = makeRes();
  await server.handle(req({ token: server.token, url: "/plugins/agent-cluster/api/revisions?id=c1" }), res);
  assert.equal(res.statusCode, 200);
  const body = JSON.parse(res.body);
  assert.equal(body.planRevision, "p9");
  assert.equal(body.executionRevision, "e5");
  assert.equal(body.constraintRevision, "r2");
  assert.equal(body.revisions.manuals.hash, "mh");
  assert.deepEqual(body.hashes, { manualSetHash: "mh", policyHash: "ph", workspaceBindingsHash: null });
  assert.equal(body.history.length, 2);
  assert.deepEqual(body.history.map((item) => item.kind), ["campaign.constraint", "constraint.acknowledged"]);
  assert.equal(body.available, true);

  const ghost = makeRes();
  await server.handle(req({ token: server.token, url: "/plugins/agent-cluster/api/revisions?id=ghost" }), ghost);
  assert.equal(ghost.statusCode, 404);
});

test("server: /api/export 校验目录/确认/工作区边界，engine 未实现时诚实 501", async () => {
  const engine = makeEngine();
  const server = makeServer({ engine });
  const run = async (body) => {
    const res = makeRes();
    await server.handle(makePost({ token: server.token, url: "/plugins/agent-cluster/api/export", body }), res);
    return { status: res.statusCode, body: JSON.parse(res.body) };
  };

  assert.equal((await run({ id: "c1" })).body.code, "target_dir_required");
  assert.equal((await run({ id: "c1", targetDir: "/tmp/ws/out" })).body.code, "export_not_confirmed");
  const outside = await run({ id: "c1", targetDir: "/etc/out", confirm: true });
  assert.equal(outside.status, 422);
  assert.equal(outside.body.code, "target_outside_workspace");
  const unimplemented = await run({ id: "c1", targetDir: "/tmp/ws/out", confirm: true });
  assert.equal(unimplemented.status, 501);
  assert.equal(unimplemented.body.code, "export_unimplemented");
  assert.equal(unimplemented.body.targetDir, "/tmp/ws/out");
  assert.equal((await run({ id: "ghost", targetDir: "/tmp/ws/out", confirm: true })).status, 404);

  engine.exportCampaign = async (id, options) => ({ id, files: ["a.md"], targetDir: options.targetDir });
  const done = await run({ id: "c1", targetDir: "/tmp/ws/out", confirm: true });
  assert.equal(done.status, 200);
  assert.equal(done.body.ok, true);
  assert.deepEqual(done.body.result.files, ["a.md"]);
});

test("server: stream ticket 一次性、过期、长期 token query 被拒", async () => {
  const engine = makeEngine();
  const server = makeServer({ engine });
  const token = server.token;

  const issued = makeRes();
  await server.handle(makePost({
    token,
    url: "/plugins/agent-cluster/api/stream-ticket",
    body: { campaignId: "c1" },
  }), issued);
  assert.equal(issued.statusCode, 200);
  const { ticket } = JSON.parse(issued.body);
  assert.match(ticket, /^st_/);

  const streamReq = makeStreamReq({ url: `/plugins/agent-cluster/api/stream?ticket=${ticket}` });
  const streamRes = makeStreamRes();
  await server.handle(streamReq, streamRes);
  assert.equal(streamRes.statusCode, 200);
  assert.match(streamRes.headers["content-type"], /text\/event-stream/);
  assert.ok(streamRes.chunks.join("").includes("event: hello"));
  streamReq.handlers.close?.();

  const reused = makeRes();
  await server.handle(makeStreamReq({ url: `/plugins/agent-cluster/api/stream?ticket=${ticket}` }), reused);
  assert.equal(reused.statusCode, 401);
  assert.equal(JSON.parse(reused.body).code, "stream_ticket_invalid");

  const expired = server.issueStreamTicket({ ttlMs: 0 });
  assert.equal(server.consumeStreamTicket(expired.ticket), false, "过期 ticket 必须一次性失败");

  const queryToken = makeRes();
  await server.handle(makeStreamReq({ url: `/plugins/agent-cluster/api/stream?token=${token}` }), queryToken);
  assert.equal(queryToken.statusCode, 403);
  assert.equal(JSON.parse(queryToken.body).code, "stream_ticket_required");

  const headerReq = makeStreamReq({ url: "/plugins/agent-cluster/api/stream", token });
  const headerRes = makeStreamRes();
  await server.handle(headerReq, headerRes);
  assert.equal(headerRes.statusCode, 200, "同源页面可直接用请求头 token 建流");
  headerReq.handlers.close?.();
});

test("server: POST /api/attach 成功回纳管结果与 adoption 投影，身份只来自入口", async () => {
  const adopted = makeCampaign({
    adoption: {
      mode: "attach",
      governedFrom: "2026-12-15T00:00:00.000Z",
      attachedAt: "2026-12-15T00:00:00.000Z",
      attachedBy: { kind: "human", sessionId: null, role: "supervisor" },
      preAttachUngoverned: true,
      evidenceGrade: "attached",
      declared: { risk: "r1", writeMode: "readOnly", stage: "S1" },
    },
    observedSubagents: [{ subagentId: "sub-1", activity: "running", governance: "unmanaged" }],
  });
  const engine = makeEngine({ campaigns: [adopted] });
  let captured = null;
  engine.attachSession = async (request, actor) => {
    captured = { request, actor };
    return {
      ok: true,
      campaignId: "c1",
      nodeId: "u1",
      mode: "attach",
      governedFrom: "2026-12-15T00:00:00.000Z",
      evidenceGrade: "attached",
      warnings: [],
    };
  };
  const server = makeServer({ engine });
  const res = makeRes();
  await server.handle(makePost({
    token: server.token,
    url: "/plugins/agent-cluster/api/attach",
    body: {
      sessionId: "sess-live",
      objective: "纳管在跑会话",
      risk: "r1",
      writeMode: "readOnly",
      stage: "S1",
      // body 自证必须被忽略；身份只看入口 token/回环。
      actor: { kind: "agent", sessionId: "forged" },
    },
  }), res);
  assert.equal(res.statusCode, 200);
  const body = JSON.parse(res.body);
  assert.equal(body.ok, true);
  assert.equal(body.campaignId, "c1");
  assert.equal(body.nodeId, "u1");
  assert.equal(body.mode, "attach");
  assert.deepEqual(body.warnings, []);
  assert.equal(captured.request.sessionId, "sess-live");
  assert.equal(captured.actor.kind, "human");
  assert.equal(captured.actor.trust, "verified");
  assert.equal(captured.actor.sessionId, undefined, "panel 身份不伪造 agent sessionId");
  assert.equal(body.summary.adoption.mode, "attach");
  assert.equal(body.summary.adoption.evidenceGrade, "attached");
  assert.equal(body.summary.observedSubagents.length, 1);
  assert.equal(body.summary.observedSubagentsCount, 1);
  assert.equal(res.body.includes(server.token), false, "响应不回显 token");
});

test("server: POST /api/attach 失败按 status 回 code/error/reason/fixHints", async () => {
  const engine = makeEngine();
  engine.attachSession = async () => ({
    ok: false,
    code: "session_not_found",
    status: 404,
    error: "宿主会话不存在",
    reason: "agent 列表/会话服务均无此 sessionId",
    fixHints: ["确认传入的是宿主会话 id"],
  });
  const server = makeServer({ engine });
  const res = makeRes();
  await server.handle(makePost({
    token: server.token,
    url: "/plugins/agent-cluster/api/attach",
    body: { sessionId: "sess-missing", objective: "纳管", risk: "r1", writeMode: "readOnly", stage: "S1" },
  }), res);
  assert.equal(res.statusCode, 404);
  assert.deepEqual(JSON.parse(res.body), {
    ok: false,
    code: "session_not_found",
    error: "宿主会话不存在",
    reason: "agent 列表/会话服务均无此 sessionId",
    fixHints: ["确认传入的是宿主会话 id"],
    status: 404,
  });
  assert.equal(res.body.includes(server.token), false, "失败响应不回显 token");
});

test("server: POST /api/attach 幂等返回 already_attached 且不再建 campaign", async () => {
  const engine = makeEngine();
  let calls = 0;
  engine.attachSession = async () => {
    calls += 1;
    return {
      ok: true,
      campaignId: "c1",
      nodeId: "u1",
      mode: "attach",
      governedFrom: "2026-12-15T00:00:00.000Z",
      evidenceGrade: "attached",
      warnings: ["already_attached"],
    };
  };
  const server = makeServer({ engine });
  const body = { sessionId: "sess-live", objective: "纳管", risk: "r1", writeMode: "readOnly", stage: "S1" };
  const first = makeRes();
  await server.handle(makePost({ token: server.token, url: "/plugins/agent-cluster/api/attach", body }), first);
  const second = makeRes();
  await server.handle(makePost({ token: server.token, url: "/plugins/agent-cluster/api/attach", body }), second);
  assert.equal(first.statusCode, 200);
  assert.equal(second.statusCode, 200);
  assert.deepEqual(JSON.parse(second.body).warnings, ["already_attached"]);
  assert.equal(calls, 2, "幂等由 engine 判定，路由只透传");
  assert.equal(engine.list().length, 1);
});

test("server: state/campaignPayload 透出纳管 adoption、影子明细与节点 sessionMode/adoption", async () => {
  const adoption = {
    mode: "attach",
    governedFrom: "2026-12-15T08:00:00.000Z",
    attachedAt: "2026-12-15T08:00:00.000Z",
    attachedBy: { kind: "agent", sessionId: "sess-x", role: "supervisor" },
    preAttachUngoverned: true,
    evidenceGrade: "attached",
    declared: { risk: "r1", writeMode: "readOnly", stage: "S1" },
  };
  const nodeAdoption = { mode: "attach", governedFrom: adoption.governedFrom, evidenceGrade: "attached" };
  const shadow = {
    subagentId: "sub-1",
    parentSessionId: "sess-x",
    label: "影子-1",
    activity: "running",
    at: "2026-12-15T08:01:00.000Z",
  };
  const campaign = makeCampaign({ id: "c-att", status: "running", adoption, observedSubagents: [shadow] });
  campaign.nodes = [{
    id: "u1",
    kind: "execute",
    title: "纳管会话",
    status: "running",
    sessionId: "sess-x",
    sessionMode: "native",
    adoption: nodeAdoption,
  }];
  const summary = { ...makeCampaign({ id: "c-att", status: "running", adoption }), observedSubagentList: [shadow] };
  const engine = makeEngine({ campaigns: [campaign], summaries: [summary] });
  const server = makeServer({ engine });

  const state = await server.state(new URLSearchParams({ scope: "all" }));
  const row = state.campaigns.find((item) => item.id === "c-att");
  assert.ok(row, "state 必须包含受管 campaign");
  assert.deepEqual(row.adoption, adoption);
  assert.deepEqual(row.observedSubagents, [shadow], "state 列表的 observedSubagents 是明细数组");
  assert.equal(row.observedSubagentsCount, 1);

  const payload = await server.campaignPayload(new URLSearchParams({ id: "c-att" }));
  assert.equal(payload.ok, true);
  assert.deepEqual(payload.summary.adoption, adoption);
  assert.deepEqual(payload.campaign.adoption, adoption);
  assert.deepEqual(payload.detail.observedSubagents, [shadow]);
  assert.equal(payload.topology.nodes[0].sessionMode, "native");
  assert.deepEqual(payload.topology.nodes[0].adoption, nodeAdoption);
});

test("server: /api/start 只回 id+summary，失败回 422+errors", async () => {
  const engine = makeEngine();
  let captured = null;
  engine.startCampaign = async (request, options) => {
    captured = { request, options };
    return { ok: true, id: "c1", campaign: makeCampaign() };
  };
  const server = makeServer({ engine });
  const ok = makeRes();
  await server.handle(makePost({
    token: server.token,
    url: "/plugins/agent-cluster/api/start",
    body: { objective: "做审计", workspacePath: "/tmp/ws", writeMode: "readOnly", manuals: ["m1"] },
  }), ok);
  assert.equal(ok.statusCode, 200);
  const body = JSON.parse(ok.body);
  assert.deepEqual(Object.keys(body).sort(), ["id", "ok", "summary"]);
  assert.equal(body.id, "c1");
  assert.equal(body.summary.objective, "整理两份审计结论");
  assert.ok(Array.isArray(body.summary.attentionReasons));
  assert.ok(body.summary.availableActions.some((action) => action.id === "view"));
  assert.equal(body.detail, undefined);
  assert.equal(body.nodes, undefined);
  assert.equal(captured.request.manuals[0], "m1");
  assert.equal(captured.request.workspacePath, "/tmp/ws");
  assert.equal(captured.options.actor.kind, "human");

  engine.startCampaign = async () => ({ ok: false, errors: ["objective 不能为空"], code: "invalid_request" });
  const failed = makeRes();
  await server.handle(makePost({
    token: server.token,
    url: "/plugins/agent-cluster/api/start",
    body: { objective: "", workspacePath: "/tmp/ws", writeMode: "readOnly" },
  }), failed);
  assert.equal(failed.statusCode, 422);
  const failedBody = JSON.parse(failed.body);
  assert.equal(failedBody.ok, false);
  assert.equal(failedBody.code, "invalid_request");
  assert.deepEqual(failedBody.errors, ["objective 不能为空"]);
});

test("server: campaign 投影 summary/detail/topology 分离，topologySummary 基于全量", async () => {
  const nodes = Array.from({ length: 25 }, (_, i) => ({
    id: `u${i + 1}`,
    kind: i % 5 === 4 ? "verify" : "unit",
    phaseId: i < 10 ? "p1" : "p2",
    title: `任务 ${i + 1}`,
    taskText: "审计 A",
    status: i % 3 === 0 ? "completed" : "pending",
    tokens: { input: 1, output: 1 },
  }));
  const engine = makeEngine({ campaigns: [makeCampaign({ id: "c9", nodes })] });
  const server = makeServer({ engine });

  const payload = await server.campaignPayload(new URLSearchParams({ id: "c9" }));
  assert.equal(payload.summary.nodes, 25, "summary 里 nodes 是计数不是数组");
  assert.equal(payload.summary.questions, undefined, "summary 不放大列表");
  assert.ok(Array.isArray(payload.detail.questions));
  assert.ok(Array.isArray(payload.detail.reports));
  assert.ok(Array.isArray(payload.detail.deferredUnits));
  assert.equal(payload.detail.constraints[0].text, "只用中文");
  assert.equal(payload.topologySummary.total, 25);
  assert.equal(payload.topologySummary.filtered.total, 25);
  assert.equal(payload.topologySummary.kinds.unit, 20);
  assert.equal(payload.topologySummary.kinds.verify, 5);
  assert.equal(payload.topologySummary.phases.p1, 10);
  assert.equal(payload.topology.nodes.length, 25);
  assert.ok(Array.isArray(payload.nodes), "旧顶层 nodes 仍保留兼容");

  const filtered = await server.campaignPayload(new URLSearchParams({ id: "c9", kind: "unit" }));
  assert.equal(filtered.topologySummary.total, 25, "摘要永远基于全量");
  assert.equal(filtered.topologySummary.filtered.total, 20);
  assert.equal(filtered.topology.nodes.length, 20);
  assert.equal(filtered.summary.nodes, 25);
});

test("server: 审批历史透出 approverKind/selfDecided，面板才能正确归因（D3）", async () => {
  const campaign = makeCampaign({
    approvals: [
      { requestId: "req-human", state: "grant", approver: "panel:alice", approverKind: "human", decidedAt: "2026-01-01T00:05:00.000Z" },
      { requestId: "req-self", state: "grant", approver: "supervisor", approverKind: "agent", selfDecided: true },
      { requestId: "req-open", state: "pending", action: "campaign.launch" },
    ],
  });
  const server = makeServer({ engine: makeEngine({ campaigns: [campaign] }) });
  const payload = await server.campaignPayload(new URLSearchParams({ id: "c1" }));
  const human = payload.detail.approvals.find((item) => item.requestId === "req-human");
  const self = payload.detail.approvals.find((item) => item.requestId === "req-self");
  const open = payload.detail.approvals.find((item) => item.requestId === "req-open");
  assert.equal(human.approverKind, "human");
  assert.equal(human.selfDecided, false);
  assert.equal(self.approverKind, "agent");
  assert.equal(self.selfDecided, true);
  assert.equal(open.state, "pending");
});

test("server: /api/answer 保留 effect/optionId/choice 结构化参数，不把对象 String 化", async () => {
  const calls = [];
  const engine = makeEngine({
    answerQuestion: (...args) => {
      calls.push(args);
      return { ok: true, question: { id: "q1" } };
    },
  });
  const server = makeServer({ engine });
  const origin = "http://127.0.0.1:58103";

  const both = makeRes();
  await server.handle(makePost({
    token: server.token, origin,
    url: "/plugins/agent-cluster/api/answer",
    body: {
      id: "c1", questionId: "q1", effect: "approve", optionId: "abandon",
      choice: { label: "放弃" }, answer: "放弃吧",
    },
  }), both);
  assert.equal(both.statusCode, 200, both.body);
  assert.equal(calls[0][2].choice.effect, "approve");
  assert.equal(calls[0][2].choice.id, "abandon");
  assert.equal(calls[0][2].choice.label, "放弃", "同时提交 effect/optionId 与 choice 对象时不能丢选择器");
  assert.equal(calls[0][2].answer, "放弃吧");

  const structured = makeRes();
  await server.handle(makePost({
    token: server.token, origin,
    url: "/plugins/agent-cluster/api/answer",
    body: { id: "c1", questionId: "q1", choice: { effect: "approve", id: "approve", answer: "同意" } },
  }), structured);
  assert.equal(structured.statusCode, 200, structured.body);
  assert.deepEqual(calls[1][2].choice, { effect: "approve", id: "approve", answer: "同意" });
  assert.equal(calls[1][2].answer, "同意", "choice 对象里的 answer 只作原话记录");

  const selectorConflict = makeRes();
  await server.handle(makePost({
    token: server.token, origin,
    url: "/plugins/agent-cluster/api/answer",
    body: { id: "c1", questionId: "q1", choice: { effect: "approve", id: "approve", label: "放弃" } },
  }), selectorConflict);
  assert.equal(selectorConflict.statusCode, 200);
  assert.deepEqual(calls[2][2].choice, { effect: "approve", id: "approve", label: "放弃" },
    "服务端不能丢失后续选择器；由 engine 逐项判定冲突");

  const beforeConflict = calls.length;
  const conflict = makeRes();
  await server.handle(makePost({
    token: server.token, origin,
    url: "/plugins/agent-cluster/api/answer",
    body: { id: "c1", questionId: "q1", choice: { effect: "abandon" }, effect: "approve" },
  }), conflict);
  assert.equal(conflict.statusCode, 422);
  assert.equal(JSON.parse(conflict.body).code, "answer_conflict");
  assert.equal(calls.length, beforeConflict, "顶层与 choice 同名冲突不得静默覆盖后触达 engine");

  const optionConflict = makeRes();
  await server.handle(makePost({
    token: server.token, origin,
    url: "/plugins/agent-cluster/api/answer",
    body: { id: "c1", questionId: "q1", choice: { id: "approve" }, optionId: "abandon" },
  }), optionConflict);
  assert.equal(optionConflict.statusCode, 422);
  assert.equal(JSON.parse(optionConflict.body).code, "answer_conflict");
  assert.equal(calls.length, beforeConflict, "顶层 optionId 与 choice.id 冲突不得触达 engine");
});

test("server: /api/answer 真实 engine 多选择器冲突与顶层覆盖都 fail-closed", async (t) => {
  const { dir, cleanup } = withTempDir("ac-server-answer-real-");
  const { engine } = makeRealEngine(dir, makeRunner());
  await engine.init();
  t.after(() => { engine.disposed = true; cleanup(); });
  const at = "2026-01-01T00:00:00.000Z";
  engine.store.saveCampaign({
    id: "c-answer-real", objective: "真实 answer 路由冲突", status: "awaiting-human",
    createdAt: at, updatedAt: at, workspaceId: dir,
    supervisor: { sessionId: "s-owner", name: "负责人" }, owner: { sessionId: "s-owner", name: "负责人" },
    singleInterface: { sessionId: "s-owner" },
    nodes: [{ id: "u1", kind: "unit", status: "deferred", deferred: true }],
    units: [{ id: "u1", status: "deferred" }], reports: [], approvals: [], questions: [], events: [],
    plan: { revision: 1 }, policy: {}, policyVersion: "pv-server-answer", executionRevision: "exec-server-answer",
    constraintRevision: "cr_0123456789abcdef",
    constraintState: { revision: "cr_0123456789abcdef", hash: "hash", active: [], history: [] },
    taskSpec: { writeMode: "readOnly", risk: "r2" },
  }, "campaign.saved", {});
  const asked = engine.ask("c-answer-real", {
    text: "是否批准延期工作？",
    options: [
      { id: "approve", label: "批准", effect: "approve" },
      { id: "abandon", label: "放弃", effect: "abandon" },
    ],
    reversible: false, deferral: true, deferredTargets: ["u1"],
  });
  assert.equal(asked.ok, true);
  const questionId = asked.question.id;
  const server = makeServer({ engine });
  const post = async (body) => {
    const res = makeRes();
    await server.handle(makePost({
      token: server.token, origin: "http://127.0.0.1:58103",
      url: "/plugins/agent-cluster/api/answer", body,
    }), res);
    return { status: res.statusCode, payload: JSON.parse(res.body) };
  };
  const bad = [
    { id: "c-answer-real", questionId, choice: { effect: "approve", id: "approve", label: "放弃" } },
    { id: "c-answer-real", questionId, choice: { id: "approve", label: "放弃" } },
    { id: "c-answer-real", questionId, choice: { effect: "abandon" }, effect: "approve" },
    { id: "c-answer-real", questionId, answer: "放弃", choice: { answer: "批准" } },
  ];
  for (const body of bad) {
    const result = await post(body);
    assert.equal(result.status, 422, JSON.stringify(result));
    assert.equal(result.payload.code, "answer_conflict");
    const current = engine.store.getCampaign("c-answer-real");
    assert.equal(current.questions.find((item) => item.id === questionId).state, "open");
    assert.equal(current.nodes.find((node) => node.id === "u1").status, "deferred");
    assert.equal(current.approvals.filter((item) => item.state === "grant").length, 0);
  }
  const approved = await post({
    id: "c-answer-real", questionId, choice: { effect: "approve", id: "approve" },
  });
  assert.equal(approved.status, 200, JSON.stringify(approved));
  assert.equal(approved.payload.effect, "approve");
  assert.equal(engine.store.getCampaign("c-answer-real").nodes.find((node) => node.id === "u1").status, "pending");
});

test("server: 错误码契约（invalid_json / 404 / 409 / invalid_action）", async () => {
  const engine = makeEngine();
  engine.approve = (id) => (id === "ghost"
    ? { ok: false, error: "campaign not found" }
    : { ok: false, status: 409, error: "approval already decided" });
  const server = makeServer({ engine });
  const token = server.token;

  const badJson = makeRes();
  await server.handle(makePost({
    token,
    url: "/plugins/agent-cluster/api/constraints",
    body: "{not-json",
  }), badJson);
  assert.equal(badJson.statusCode, 400);
  assert.equal(JSON.parse(badJson.body).code, "invalid_json");

  const ghost = makeRes();
  await server.handle(makePost({ token, url: "/plugins/agent-cluster/api/approve", body: { id: "ghost" } }), ghost);
  assert.equal(ghost.statusCode, 404);
  assert.equal(JSON.parse(ghost.body).code, "not_found");

  const conflict = makeRes();
  await server.handle(makePost({ token, url: "/plugins/agent-cluster/api/approve", body: { id: "c1" } }), conflict);
  assert.equal(conflict.statusCode, 409);
  assert.equal(JSON.parse(conflict.body).code, "conflict");

  const unknown = makeRes();
  await server.handle(makePost({
    token,
    url: "/plugins/agent-cluster/api/control",
    body: { id: "c1", action: "launch-missiles" },
  }), unknown);
  assert.equal(unknown.statusCode, 422);
  const unknownPayload = JSON.parse(unknown.body);
  assert.equal(unknownPayload.code, "invalid_action");
  assert.match(unknownPayload.error, /未知 action：launch-missiles/);
  assert.match(unknownPayload.error, /pause\/resume\/cancel\/stop\/event\/steer\/retry\/reverify\/reassign\/pace/);
});

test("server: /api/control stop 是 cancel 的别名（行为走 engine.cancel）", async () => {
  const calls = [];
  const engine = makeEngine({
    cancel: (id, options) => {
      calls.push({ id, options });
      return { ok: true, campaign: makeCampaign({ id, status: "cancelled" }) };
    },
  });
  const server = makeServer({ engine });
  const res = makeRes();
  await server.handle(makePost({
    token: server.token,
    url: "/plugins/agent-cluster/api/control",
    body: { id: "c1", action: "stop" },
  }), res);
  assert.equal(res.statusCode, 200);
  const payload = JSON.parse(res.body);
  assert.equal(payload.ok, true);
  assert.equal(payload.campaign.status, "cancelled");
  assert.equal(calls.length, 1);
  assert.equal(calls[0].id, "c1");
  assert.ok(calls[0].options?.actor, "stop 与 cancel 一样带 actor 走鉴权链路");
});

test("server: /api/control retry 路由到 retryCampaign/retryNode，未知 action 仍 422", async () => {
  const calls = [];
  const engine = makeEngine({
    retryCampaign: (id, options) => {
      calls.push({ kind: "campaign", id, options });
      return { ok: true, retried: "verify", nodeId: "v1", campaign: makeCampaign({ id, status: "planned" }) };
    },
    retryNode: (id, nodeId, options) => {
      calls.push({ kind: "node", id, nodeId, options });
      return { ok: true, retried: "unit", nodeId, campaign: makeCampaign({ id }) };
    },
    reverifyNode: (id, unitId, options) => {
      calls.push({ kind: "reverify", id, unitId, options });
      return { ok: true, campaign: makeCampaign({ id, status: "planned" }) };
    },
  });
  const server = makeServer({ engine });

  const byCampaign = makeRes();
  await server.handle(makePost({
    token: server.token,
    url: "/plugins/agent-cluster/api/control",
    body: { id: "c1", action: "retry" },
  }), byCampaign);
  assert.equal(byCampaign.statusCode, 200, "campaign 级 retry 不能再返回 422");
  assert.equal(JSON.parse(byCampaign.body).retried, "verify");
  assert.equal(calls[0].kind, "campaign");
  assert.equal(calls[0].id, "c1");
  assert.ok(calls[0].options?.actor, "retryCampaign 必须带 actor");

  const byNode = makeRes();
  await server.handle(makePost({
    token: server.token,
    url: "/plugins/agent-cluster/api/control",
    body: { id: "c1", action: "retry", nodeId: "u1" },
  }), byNode);
  assert.equal(byNode.statusCode, 200, "节点级 retry 不能再返回 422");
  assert.equal(JSON.parse(byNode.body).retried, "unit");
  assert.equal(calls[1].kind, "node");
  assert.equal(calls[1].nodeId, "u1");
  assert.ok(calls[1].options?.actor, "retryNode 必须带 actor");

  const reverify = makeRes();
  await server.handle(makePost({
    token: server.token,
    url: "/plugins/agent-cluster/api/control",
    body: { id: "c1", action: "reverify", nodeId: "u1" },
  }), reverify);
  assert.equal(reverify.statusCode, 200, "reverify 不能再返回 422");
  assert.equal(calls[2].kind, "reverify");
  assert.equal(calls[2].unitId, "u1");
  assert.ok(calls[2].options?.actor, "reverifyNode 必须带 actor");

  const unknown = makeRes();
  await server.handle(makePost({
    token: server.token,
    url: "/plugins/agent-cluster/api/control",
    body: { id: "c1", action: "launch-missiles" },
  }), unknown);
  assert.equal(unknown.statusCode, 422);
});

test("server: state 增加 attention/seat 但保持 settings 契约不变", async () => {
  const summaries = [
    { id: "d", objective: "受阻任务", status: "blocked", stage: "s2", tokens: { input: 1, output: 2 }, pendingApprovals: 2, openQuestions: 3, deferred: ["u9"] },
    { id: "e", objective: "运行任务", status: "running", stage: "s1", tokens: { input: 3, output: 4 }, pendingApprovals: 0, openQuestions: 1, deferred: [] },
  ];
  const server = makeServer({ engine: makeEngine({ summaries }) });
  const state = await server.state();
  assert.deepEqual(state.attention, {
    pendingApprovals: 2,
    openQuestions: 4,
    deferred: 1,
    actionable: 6,
    awaitingHuman: 0,
    blocked: 1,
  });
  assert.deepEqual(state.seat, { pendingApprovals: 2, openQuestions: 4, actionable: 6, campaigns: 2 });
  assert.deepEqual(state.queue.map((item) => item.id), ["d", "e"]);
  assert.deepEqual(state.settings, { policyVersion: "v2" }, "settings 契约不得被新字段污染");
});

test("server: normalizeStartRequest 校验 stage/risk/autonomy/writeMode/超时与 manuals 透传", async () => {
  const server = makeServer();
  const base = { objective: "做审计", workspacePath: "/tmp/ws" };
  const rejects = (body, code) => assert.rejects(
    server.normalizeStartRequest(body),
    (error) => error.status === 422 && error.code === code,
    code,
  );
  await rejects({ objective: "没有工作区" }, "workspace_required");
  await rejects({ ...base, stage: "S9" }, "invalid_stage");
  await rejects({ ...base, risk: "r9" }, "invalid_risk");
  await rejects({ ...base, autonomy: "manual" }, "invalid_autonomy");
  await rejects({ ...base, supervisor: "yes" }, "invalid_supervisor");
  await rejects({ ...base, manuals: "m1" }, "invalid_manuals");
  await rejects({ ...base, plan: { units: [{ writeScope: ["a.md"] }] } }, "write_mode_required");

  const ok = await server.normalizeStartRequest({
    ...base,
    risk: "r2",
    writeMode: "shared",
    supervisor: { mode: "watch" },
    plan: { units: [{ writeScope: ["a.md"] }] },
    manuals: ["m1", { id: "m2" }, "m1"],
  });
  assert.equal(ok.taskSpec.writeMode, "shared");
  assert.equal(ok.taskSpec.risk, "r2");
  assert.deepEqual(ok.manuals, ["m1", "m2"]);
  assert.deepEqual(ok.supervisor, { mode: "watch" });

  const registryCtx = {
    get: (name) => (name === "workspaceRegistry"
      ? {
        list: () => [{ id: "w1", defaultEnvironmentId: "env-w1", title: "w1" }],
        environments: { mainDirectory: (environmentId) => (environmentId === "env-w1" ? "/tmp/w1" : "") },
      }
      : null),
  };
  const withRegistry = makeServer({ ctx: registryCtx });
  const registered = await withRegistry.normalizeStartRequest({ workspacePath: "/tmp/w1" });
  assert.equal(registered.workspaceId, "w1");
  await assert.rejects(
    withRegistry.normalizeStartRequest({ workspacePath: "/tmp/other" }),
    (error) => error.status === 422 && error.code === "workspace_not_registered",
  );
  await assert.rejects(
    withRegistry.normalizeStartRequest({ workspaceId: "w9" }),
    (error) => error.status === 422 && error.code === "workspace_not_registered",
  );
});

test("server: nodeView 只投影 envelope 的审计字段，不回传正文", () => {
  const server = makeServer();
  const node = {
    ...makeCampaign().nodes[0],
    envelope: {
      schemaVersion: 1,
      status: "accepted",
      summary: "交付摘要",
      text: "SECRET-BODY",
      textBlob: { hash: "blob-hash", bytes: 99 },
      artifacts: [{ artifactId: "a1", workspaceId: "w1", path: "out/a.md", hash: "h", bytes: 3 }],
      constraintChecks: [{ constraintId: "k-1", status: "ok" }],
      actualModel: { provider: "moonshot", model: "kimi-k3" },
      sessionId: "sess-u1",
    },
    constraintChecks: [{ constraintId: "k-1", status: "ok" }],
    audit: { at: "2026-01-01T00:00:00.000Z" },
    durationMs: 1234,
    provider: "moonshot",
    acceptedAtVersion: "r2",
  };
  const view = server.nodeView(node);
  assert.equal(view.envelope.text, undefined, "原始正文不得回传");
  assert.equal(view.envelope.textBlob.hash, "blob-hash");
  assert.equal(view.envelope.textBlob.bytes, 99);
  assert.deepEqual(view.envelope.artifacts, [{
    artifactId: "a1", workspaceId: "w1", path: "out/a.md", hash: "h", bytes: 3,
  }]);
  assert.deepEqual(view.constraintChecks, [{ constraintId: "k-1", status: "ok" }]);
  assert.equal(view.acceptedAtVersion, "r2");
  assert.equal(view.durationMs, 1234);
  assert.deepEqual(view.audit, { at: "2026-01-01T00:00:00.000Z" });
});

test("server: POST /api/supervisors/archive 需鉴权人类，非法 key fail-closed，无 stateDir 明确 503", async () => {
  const server = makeServer();
  const denied = makeRes();
  await server.handle(makePost({
    url: "/plugins/agent-cluster/api/supervisors/archive",
    body: { key: "s:sess-1" },
  }), denied);
  assert.equal(denied.statusCode, 403, "无 token 必须在路由前被拒");
  assert.equal(JSON.parse(denied.body).error, "forbidden");

  const noDir = makeRes();
  await server.handle(makePost({
    url: "/plugins/agent-cluster/api/supervisors/archive",
    body: { key: "s:sess-1" },
    token: server.token,
  }), noDir);
  assert.equal(noDir.statusCode, 503);
  assert.equal(JSON.parse(noDir.body).code, "state_dir_unavailable");

  const dir = mkdtempSync(join(tmpdir(), "ac-archive-"));
  try {
    const withDir = makeServer({ config: { routePath: "/plugins/agent-cluster", stateDir: dir } });
    for (const key of ["sess-1", "s:", "x:sess-1", "s:a\nb", "a:" + "y".repeat(220)]) {
      const bad = makeRes();
      await withDir.handle(makePost({
        url: "/plugins/agent-cluster/api/supervisors/archive",
        body: { key },
        token: withDir.token,
      }), bad);
      assert.equal(bad.statusCode, 400, "非法 key 必须 400：" + JSON.stringify(key));
      assert.equal(JSON.parse(bad.body).code, "invalid_supervisor_key");
    }
    const badJson = makeRes();
    await withDir.handle(makePost({
      url: "/plugins/agent-cluster/api/supervisors/archive",
      body: "not-an-object",
      token: withDir.token,
    }), badJson);
    assert.equal(badJson.statusCode, 400);
    assert.equal(JSON.parse(badJson.body).code, "invalid_json");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("server: 归档写入 stateDir、state 读回 archivedSupervisors（不参与 counts 分母）、取消归档幂等", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ac-archive-"));
  try {
    const engine = makeEngine({
      campaigns: [
        makeCampaign({ id: "c1", supervisor: { sessionId: "sess-supervisor-a", agent: "lead-a" } }),
        makeCampaign({ id: "c2", supervisor: { sessionId: "sess-supervisor-b" } }),
        makeCampaign({ id: "c3" }),
      ],
    });
    const server = makeServer({ engine, config: { routePath: "/plugins/agent-cluster", stateDir: dir } });

    const archived = makeRes();
    await server.handle(makePost({
      url: "/plugins/agent-cluster/api/supervisors/archive",
      body: { key: "s:sess-supervisor-a", note: "已收工" },
      token: server.token,
    }), archived);
    assert.equal(archived.statusCode, 200);
    const archivedBody = JSON.parse(archived.body);
    assert.equal(archivedBody.ok, true);
    assert.equal(archivedBody.key, "s:sess-supervisor-a");
    assert.equal(archivedBody.archived, true);
    assert.equal(archivedBody.archivedSupervisors["s:sess-supervisor-a"].note, "已收工");
    assert.equal(archivedBody.archivedSupervisors["s:sess-supervisor-a"].by, "owner:local", "操作者来自 panel 身份，不信 body 自证");

    const file = join(dir, "supervisor-archive.json");
    const saved = JSON.parse(readFileSync(file, "utf8"));
    assert.equal(saved.version, 1);
    assert.ok(saved.archived["s:sess-supervisor-a"].archivedAt);

    const stateRes = makeRes();
    await server.handle(req({ token: server.token, url: "/plugins/agent-cluster/api/state?scope=all" }), stateRes);
    assert.equal(stateRes.statusCode, 200);
    const state = JSON.parse(stateRes.body);
    assert.equal(state.supervisorArchiveCorrupt, false);
    assert.equal(state.archivedSupervisors["s:sess-supervisor-a"].note, "已收工");
    const group = state.supervisors.find((row) => row.key === "s:sess-supervisor-a");
    assert.ok(group);
    assert.equal(group.archived, true);
    assert.equal(state.count, 3, "归档不得从读路径删除 campaign");
    assert.equal(state.total, 3);

    // 新实例重新加载归档表（持久化生效）
    const reloaded = makeServer({ engine, config: { routePath: "/plugins/agent-cluster", stateDir: dir } });
    const reloadedState = makeRes();
    await reloaded.handle(req({ token: reloaded.token, url: "/plugins/agent-cluster/api/state?scope=all" }), reloadedState);
    assert.equal(JSON.parse(reloadedState.body).archivedSupervisors["s:sess-supervisor-a"].note, "已收工");

    // 重复归档幂等（刷新时间戳）；取消归档移除；再次取消仍 200
    const again = makeRes();
    await reloaded.handle(makePost({
      url: "/plugins/agent-cluster/api/supervisors/archive",
      body: { key: "s:sess-supervisor-a" },
      token: reloaded.token,
    }), again);
    assert.equal(again.statusCode, 200);

    const removed = makeRes();
    await reloaded.handle(makePost({
      url: "/plugins/agent-cluster/api/supervisors/archive",
      body: { key: "s:sess-supervisor-a", archived: false },
      token: reloaded.token,
    }), removed);
    assert.equal(removed.statusCode, 200);
    const removedBody = JSON.parse(removed.body);
    assert.equal(removedBody.archived, false);
    assert.equal(removedBody.archivedSupervisors["s:sess-supervisor-a"], undefined);

    const noop = makeRes();
    await reloaded.handle(makePost({
      url: "/plugins/agent-cluster/api/supervisors/archive",
      body: { key: "s:sess-supervisor-a", archived: false },
      token: reloaded.token,
    }), noop);
    assert.equal(noop.statusCode, 200);

    // `__unbound__` 也可归档（历史非监工任务收纳）
    const unbound = makeRes();
    await reloaded.handle(makePost({
      url: "/plugins/agent-cluster/api/supervisors/archive",
      body: { key: "__unbound__" },
      token: reloaded.token,
    }), unbound);
    assert.equal(unbound.statusCode, 200);
    assert.ok(JSON.parse(unbound.body).archivedSupervisors.__unbound__);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("server: /api/control reassign 路由到 rebindSupervisor 并透传 supervisor", async () => {
  const calls = [];
  const engine = makeEngine({
    rebindSupervisor: async (id, options) => {
      calls.push({ id, options });
      return { ok: true, supervisor: { sessionId: "sess-new" }, previous: { sessionId: "sess-old" } };
    },
  });
  const server = makeServer({ engine });
  const res = makeRes();
  await server.handle(makePost({
    token: server.token,
    url: "/plugins/agent-cluster/api/control",
    body: { id: "c1", action: "reassign", sessionId: "sess-new" },
  }), res);
  assert.equal(res.statusCode, 200);
  const payload = JSON.parse(res.body);
  assert.equal(payload.ok, true);
  assert.equal(payload.supervisor.sessionId, "sess-new");
  assert.equal(calls.length, 1);
  assert.equal(calls[0].id, "c1");
  assert.equal(calls[0].options.sessionId, "sess-new");
  assert.ok(calls[0].options.actor, "reassign 与其他控制一样走人类/监工鉴权链路");
});

test("server: /api/control 失败时透传 deliveryFailed/delivery/nodeId/attempt/reason", async () => {
  const engine = makeEngine({
    steerNode: () => ({
      ok: false,
      error: "节点会话不可达",
      deliveryFailed: true,
      delivery: "inline",
      nodeId: "u1",
      attempt: 2,
      reason: "no_supervisor",
    }),
    retryNode: () => ({
      ok: false,
      error: "engine 未实现 retryNode",
      code: "not_implemented",
      status: 501,
      nodeId: "u1",
      attempt: 3,
    }),
    pause: () => ({
      ok: false,
      code: "campaign_not_found",
      status: 404,
      error: "campaign not found",
      reason: "archived",
    }),
  });
  const server = makeServer({ engine });

  const steer = makeRes();
  await server.handle(makePost({
    token: server.token,
    url: "/plugins/agent-cluster/api/control",
    body: { id: "c1", action: "steer", nodeId: "u1", text: "停" },
  }), steer);
  assert.equal(steer.statusCode, 422);
  const steerPayload = JSON.parse(steer.body);
  assert.equal(steerPayload.ok, false);
  assert.equal(steerPayload.deliveryFailed, true);
  assert.equal(steerPayload.delivery, "inline");
  assert.equal(steerPayload.nodeId, "u1");
  assert.equal(steerPayload.attempt, 2);
  assert.equal(steerPayload.reason, "no_supervisor");

  const retry = makeRes();
  await server.handle(makePost({
    token: server.token,
    url: "/plugins/agent-cluster/api/control",
    body: { id: "c1", action: "retry", nodeId: "u1" },
  }), retry);
  assert.equal(retry.statusCode, 501);
  const retryPayload = JSON.parse(retry.body);
  assert.equal(retryPayload.code, "not_implemented");
  assert.equal(retryPayload.nodeId, "u1");
  assert.equal(retryPayload.attempt, 3);

  const pause = makeRes();
  await server.handle(makePost({
    token: server.token,
    url: "/plugins/agent-cluster/api/control",
    body: { id: "c1", action: "pause" },
  }), pause);
  assert.equal(pause.statusCode, 404);
  const pausePayload = JSON.parse(pause.body);
  assert.equal(pausePayload.code, "campaign_not_found");
  assert.equal(pausePayload.reason, "archived");
});

test("server: campaignSummary 增加 reports 投递计数（缺字段按 0，老 campaign 兼容）", () => {
  const campaign = makeCampaign({
    reports: [
      { id: "r1", deliveryState: "delivered" },
      { id: "r2", deliveryState: "pending" },
      { id: "r3", deliveryState: "retrying" },
      { id: "r4", deliveryState: "failed" },
      { id: "r5" },
    ],
  });
  const summary = campaignSummary(campaign);
  assert.deepEqual(summary.reports, { pending: 3, failed: 1, total: 5 });
  assert.deepEqual(makeServer().campaignSummaryView(campaign).reports, { pending: 3, failed: 1, total: 5 });

  const legacy = campaignSummary(makeCampaign());
  assert.deepEqual(legacy.reports, { pending: 0, failed: 0, total: 0 });
});

// ---------------------------------------------------------------------------
// 0015 B3/D：campaignSummaryView 的瞬态 dispatch 事实 + /api/state.economy
// ---------------------------------------------------------------------------

test("0015 server: campaignSummaryView 附瞬态 dispatch 四字段，缺字段为 null / maxParallel 缺省 2", () => {
  // 旧数据：没有 profile / policy / verification，不得抛错、不得出现 undefined。
  const legacy = makeCampaign({ pendingApprovals: 0, openQuestions: 0, deferred: [] });
  const legacyView = PanelServer.prototype.campaignSummaryView(legacy);
  assert.deepEqual(legacyView.dispatch, {
    concurrency: null,
    maxParallel: 2,
    effectiveK: null,
    verificationMode: null,
  });
  for (const value of Object.values(legacyView.dispatch)) assert.notEqual(value, undefined);
  assert.deepEqual(JSON.parse(JSON.stringify(legacyView.dispatch)), legacyView.dispatch);
  assert.equal("dispatch" in campaignSummary(legacy), false, "campaignSummary 持久摘要不新增 dispatch");
  assert.equal("dispatch" in legacy, false, "视图投影不得回写 campaign");
  assert.deepEqual(legacyView.dispatch, PanelServer.prototype.campaignSummaryView(legacy).dispatch, "每次调用返回相同事实");

  // 全字段：瞬态事实直接来自 campaign 快照，不改写快照。
  const full = makeCampaign({
    profile: { topology: "mapReduce", concurrency: 2, effectiveK: 2, capacity: { execute: 4, integrate: 4, verify: 2, tool: 4 } },
    policy: { maxParallel: 6, canary: true },
    verification: { mode: "unspecified" },
    runtime: { capacity: { effectiveK: 3 } },
  });
  const before = JSON.stringify(full);
  const view = PanelServer.prototype.campaignSummaryView(full);
  assert.deepEqual(view.dispatch, { concurrency: 2, maxParallel: 6, effectiveK: 2, verificationMode: "unspecified" });
  assert.equal(JSON.stringify(full), before, "campaignSummaryView 必须纯投影");
  assert.equal("dispatch" in full, false);
  // 其余枚举值与缺省策略。
  for (const [mode, maxParallel] of [["independent", 3], ["lead-self", 1]]) {
    const v = PanelServer.prototype.campaignSummaryView(makeCampaign({
      profile: { concurrency: 2, effectiveK: 2 },
      policy: { maxParallel },
      verification: { mode },
    }));
    assert.equal(v.dispatch.verificationMode, mode);
    assert.equal(v.dispatch.maxParallel, maxParallel);
    assert.equal(v.dispatch.concurrency, 2);
    assert.equal(v.dispatch.effectiveK, 2);
  }
  const fallbackPolicy = PanelServer.prototype.campaignSummaryView(makeCampaign({
    profile: { concurrency: 1, effectiveK: 1 },
    verification: { mode: "bogus" },
  }));
  assert.deepEqual(fallbackPolicy.dispatch, { concurrency: 1, maxParallel: 2, effectiveK: 1, verificationMode: null });
});

test("0015 server: state.economy 由 engine.list() 摘要现算（accepted/rejected/cancelled、token 口径、旧摘要缺字段）", async () => {
  const base = {
    stage: "s1", topology: "mapReduce", units: "1/2", nodes: 2,
    pendingApprovals: 0, openQuestions: 0, deferred: [],
  };
  const summaries = [
    // 真实 engine.list() 形状：验收后 status 是 completed，delivery.state/deliveryState 标出已验收。
    { ...base, id: "a1", status: "completed", deliveryState: "accepted", delivery: { state: "accepted" }, tokens: { input: 10, output: 5 } },
    // 旧摘要只有 status=accepted、tokens 缺失：计数保留，token 按 0。
    { ...base, id: "a2", status: "accepted", tokens: null },
    // 驳回：status 回到 planned，deliveryState=rejected。
    { ...base, id: "r1", status: "planned", deliveryState: "rejected", delivery: { state: "rejected" }, tokens: { input: 4, output: 1 } },
    { ...base, id: "c1", status: "cancelled", deliveryState: "cancelled", tokens: { input: 3, output: 2 } },
    // delivered 待验收：不进 settled，但节点 token 计入 all。
    { ...base, id: "d1", status: "delivered", deliveryState: "delivered", delivery: { state: "delivered" }, tokens: { input: 100, output: 50 } },
    // 进行中：只计 all；只有 input 缺 output 按 0。
    { ...base, id: "w1", status: "running", tokens: { input: 7 } },
    // 旧数据缺 tokens 字段：不抛错、按 0。
    { ...base, id: "legacy", status: "completed" },
  ];
  let listCalls = 0;
  let getCalls = 0;
  const engine = makeEngine({
    summaries,
    list() {
      listCalls += 1;
      return this.summaries;
    },
    get() {
      getCalls += 1;
      throw new Error("economy 投影不应读取全量 campaign");
    },
  });
  const snapshot = JSON.stringify(summaries);
  const server = makeServer({ engine });
  const state = await server.state(new URLSearchParams({ scope: "all" }));
  assert.equal(state.ok, true);
  assert.equal(listCalls, 1, "一次 /api/state 只取一次 engine.list()，economy 复用同一投影");
  assert.equal(getCalls, 0, "摘要已含 attention 字段时不应因 economy 调 engine.get()");
  assert.deepEqual(state.economy, {
    version: 1,
    acceptance: { accepted: 2, rejected: 1, cancelled: 1, settled: 4 },
    tokens: { accepted: 15, cancelled: 5, all: 182 },
    tokensPerAccepted: { tokens: 15, accepted: 2 },
    cancelledTokenShare: { cancelled: 5, total: 182 },
  });
  assert.equal(state.total, 7);
  assert.equal(state.count, 7);
  assert.equal(JSON.stringify(summaries), snapshot, "state 投影不得改写摘要");
  assert.equal("economy" in summaries[0], false);

  // 实际 GET /api/state 响应体顶层带同一 economy（可 JSON 序列化）。
  const res = makeRes();
  await server.handle(req({ token: server.token, url: "/plugins/agent-cluster/api/state?scope=all" }), res);
  assert.equal(res.statusCode, 200);
  const body = JSON.parse(res.body);
  assert.deepEqual(body.economy, state.economy);

  // 归档/刷新等操作之后再次请求仍由最新摘要现算，不缓存旧值。
  summaries.push({ ...base, id: "a3", status: "accepted", tokens: { input: 5, output: 0 } });
  const next = await server.state(new URLSearchParams({ scope: "all" }));
  assert.equal(next.economy.acceptance.accepted, 3);
  assert.equal(next.economy.tokens.accepted, 20);
  assert.equal(next.economy.tokens.all, 187);
  assert.equal(next.economy.cancelledTokenShare.total, 187);
});

test("0015 server: state.economy 空列表/全无 token 时返回全 0 结构，分母为 0 也不除", async () => {
  const empty = await makeServer({ engine: makeEngine({ summaries: [] }) }).state(new URLSearchParams({ scope: "all" }));
  assert.deepEqual(empty.economy, {
    version: 1,
    acceptance: { accepted: 0, rejected: 0, cancelled: 0, settled: 0 },
    tokens: { accepted: 0, cancelled: 0, all: 0 },
    tokensPerAccepted: { tokens: 0, accepted: 0 },
    cancelledTokenShare: { cancelled: 0, total: 0 },
  });
  assert.deepEqual(JSON.parse(JSON.stringify(empty.economy)), empty.economy);
  // 只有 delivered / 旧摘要的 token：settled=0、accepted=0，但 all 非零，比例结构仍是整数分子/分母。
  const deliveredOnly = await makeServer({
    engine: makeEngine({
      summaries: [
        { id: "d1", status: "delivered", stage: "s1", tokens: { input: 8, output: 2 }, pendingApprovals: 0, openQuestions: 0, deferred: [] },
        { id: "old", status: "completed", stage: "s1", pendingApprovals: 0, openQuestions: 0, deferred: [] },
      ],
    }),
  }).state(new URLSearchParams({ scope: "all" }));
  assert.deepEqual(deliveredOnly.economy, {
    version: 1,
    acceptance: { accepted: 0, rejected: 0, cancelled: 0, settled: 0 },
    tokens: { accepted: 0, cancelled: 0, all: 10 },
    tokensPerAccepted: { tokens: 0, accepted: 0 },
    cancelledTokenShare: { cancelled: 0, total: 10 },
  });
});

// ---------------------------------------------------------------------------
// 0045 工作台首屏瘦身：/api/workbench（摘要+公共投影）、/api/workbench/project（完整详情）、
// /api/workbench/seat（极小角标）。三者与 /api/state 同源，只读，不改旧契约。
// ---------------------------------------------------------------------------

function leanWorkspaceRegistry() {
  const workspaces = [
    { id: "ws-1", title: "试点项目甲", defaultEnvironmentId: "env-ws-1" },
    { id: "ws-2", title: "试点项目乙", defaultEnvironmentId: "env-ws-2" },
  ];
  const dirs = { "env-ws-1": "/proj/a", "env-ws-2": "/proj/b" };
  return {
    get(name) {
      return name === "workspaceRegistry"
        ? { list: () => workspaces, environments: { mainDirectory: (environmentId) => dirs[environmentId] || "" } }
        : null;
    },
  };
}

function leanCampaigns() {
  return [
    makeCampaign({
      id: "c-lean-1", status: "running", workspaceId: "ws-1", workspace: { path: "/proj/a" },
      approvals: [{ state: "pending" }], questions: [{ id: "q-lean-1", state: "open" }],
    }),
    makeCampaign({
      id: "c-lean-2", status: "completed", workspaceId: "ws-1", workspace: { path: "/proj/a" },
      approvals: [{ state: "pending" }], questions: [{ id: "q-lean-2", state: "open" }],
    }),
    makeCampaign({
      id: "c-lean-3", status: "listening", workspaceId: "ws-2", workspace: { path: "/proj/b" },
      approvals: [], questions: [],
    }),
    makeCampaign({
      id: "c-lean-4", status: "running", workspaceId: "ws-2", workspace: { path: "/proj/b" },
      approvals: [], questions: [],
      archived: true,
    }),
  ];
}

/** 项目级总览数据源：负责人名册、项目种子/指标与 campaign 摘要索引。 */
function projectOverviewFixtures() {
  return {
    workMetrics() {
      return {
        metrics: [
          { workspaceId: "ws-1", key: "m1", label: "已交付样本", value: 12, unit: "份", asOf: "2026-12-22T05:00:00.000Z", evidence: "work/results.md" },
          { workspaceId: "ws-1", key: "m2", label: "已复核样本", value: 8, unit: "份", asOf: "2026-12-22T05:10:00.000Z", evidence: "work/qa.md" },
          { workspaceId: "ws-1", key: "m3", label: "受阻样本", value: 1, unit: "份", asOf: "2026-12-22T05:20:00.000Z", evidence: "work/blocked.md", secret: "must-not-leak" },
          { workspaceId: "ws-1", key: "m4", label: "第四指标不应出现", value: 99, unit: "份", asOf: "2026-12-22T05:30:00.000Z" },
        ],
        projects: [
          {
            workspaceId: "ws-1", name: "试点项目甲", goal: "让试点业务达标", doneWhen: "样本 20 份且独立复核",
            northStar: { key: "confirmed", label: "样本验证数", value: 17, unit: "个", asOf: "2026-12-22T05:40:00.000Z", evidence: "work/northstar.md" },
            funnel: {
              title: "验证漏斗", asOf: "2026-12-22T05:40:00.000Z",
              stages: [
                { key: "candidate", label: "候选", value: 12 },
                { key: "probe_request", label: "probe_request", value: 7 },
                { key: "probe_outcome", label: "probe_outcome", value: 3 },
                { key: "confirmed", label: "confirmed", value: 0 },
              ],
            },
          },
          { workspaceId: "ws-2", name: "试点项目乙", goal: "完成项目乙" },
        ],
      };
    },
    projectOwnersView() {
      return {
        version: 1, epoch: 1, seq: 1, counters: {},
        workspaces: [
          {
            workspaceId: "ws-1", workspacePath: "/proj/a",
            primary: { sessionId: "s-owner-a", name: "负责人甲", state: "active", objective: "让试点业务达标" },
          },
          {
            workspaceId: "ws-2", workspacePath: "/proj/b",
            primary: { sessionId: "s-owner-b", name: "负责人乙", state: "active", objective: "完成项目乙" },
          },
        ],
      };
    },
    store: {
      listCampaigns() {
        return [
          { id: "c-lean-1", status: "running", archived: false, workspaceId: "ws-1", workspace: "/proj/a" },
          { id: "c-lean-2", status: "completed", archived: false, workspaceId: "ws-1", workspace: "/proj/a" },
          { id: "c-lean-3", status: "listening", archived: false, workspaceId: "ws-2", workspace: "/proj/b" },
          { id: "c-lean-4", status: "running", archived: true, workspaceId: "ws-2", workspace: "/proj/b" },
        ];
      },
    },
  };
}

test("0045 server: /api/workbench 只下发项目级总览（负责人/种子/指标），不构建 stateCore 与工作卡", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "ac-workbench-lean-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const engine = makeEngine({ campaigns: leanCampaigns(), ...projectOverviewFixtures() });
  const touched = [];
  const originalGet = engine.get.bind(engine);
  engine.get = (id) => { touched.push(id); return originalGet(id); };
  let listCalls = 0;
  const originalList = engine.list.bind(engine);
  engine.list = (...args) => { listCalls += 1; return originalList(...args); };
  const server = makeServer({
    engine,
    ctx: leanWorkspaceRegistry(),
    config: { routePath: "/plugins/agent-cluster", stateDir: dir },
  });
  let stateCoreCalls = 0;
  const originalStateCore = server.stateCore.bind(server);
  server.stateCore = (...args) => { stateCoreCalls += 1; return originalStateCore(...args); };
  const fullRes = makeRes();
  await server.handle(req({ token: server.token, url: "/plugins/agent-cluster/api/state?scope=all" }), fullRes);
  assert.equal(fullRes.statusCode, 200);
  const full = JSON.parse(fullRes.body);
  touched.length = 0;
  listCalls = 0;
  stateCoreCalls = 0;

  const leanRes = makeRes();
  await server.handle(req({ token: server.token, url: "/plugins/agent-cluster/api/workbench" }), leanRes);
  assert.equal(leanRes.statusCode, 200);
  const lean = JSON.parse(leanRes.body);
  assert.equal(lean.ok, true);
  assert.equal(lean.includeArchived, false);
  assert.ok(lean.workbench, "首屏必须带 workbench 投影");
  assert.deepEqual(lean.workbench.counts, { projects: 2 }, "总览只报项目数，不伪造工作/人工计数");
  assert.equal(lean.workbench.workCards, undefined, "首屏不得携带 workCards");
  assert.equal(lean.workbench.tasks, undefined);
  assert.equal(lean.workbench.projects.length, full.workbench.projects.length);
  for (const key of [
    "campaigns", "workCards", "tasks", "ledger", "duty", "decisionDesk", "queue", "supervisors", "projects",
    "counts", "attention", "usage", "activeTotal", "archivedCount",
  ]) {
    assert.equal(Object.prototype.hasOwnProperty.call(lean, key), false, `首屏不得携带 ${key}`);
  }
  assert.equal(stateCoreCalls, 0, "总览不得走完整 stateCore");
  assert.equal(listCalls, 0, "总览不得调用 engine.list 拉全量任务");
  assert.deepEqual(touched.slice().sort(), ["c-lean-1", "c-lean-3"],
    "仅对未归档且非终态的 campaign 回读待决策计数；终态/归档不得读取");
  assert.equal(lean.seat.campaigns, 3, "seat 只按未归档活动 campaign 池");
  assert.equal(lean.seat.running, 2, "running=status running|listening");
  assert.equal(lean.seat.attention, 2, "attention 只累计非终态的 pendingApprovals+openQuestions");
  assert.deepEqual(lean.values, full.values);
  assert.deepEqual(lean.standingRules, full.standingRules);
  assert.deepEqual(lean.projectOwners, full.projectOwners);
  assert.ok(lean.runtime && typeof lean.runtime === "object");
  assert.ok(Array.isArray(lean.workbench.projects));
  for (const project of lean.workbench.projects) {
    assert.equal(project.summary, true);
    assert.equal(typeof project.id, "string");
    assert.ok(Array.isArray(project.outcomeMetrics));
    assert.ok(project.outcomeMetrics.length <= 3, "关键指标最多 3 项");
    for (const heavy of [
      "allWork", "activeWork", "allWorkCount", "activeWorkCount", "humanDecisions", "teams", "counts",
      "reports", "latestEvidence", "finalResult", "nextAction", "projectCapacity",
    ]) {
      assert.equal(Object.prototype.hasOwnProperty.call(project, heavy), false, `总览项目不得携带 ${heavy}`);
    }
  }
  const summary = lean.workbench.projects.find((project) => project.name === "试点项目甲");
  assert.ok(summary, "应能按工作区生成项目甲");
  assert.equal(summary.goal, "让试点业务达标");
  assert.equal(summary.owner.name, "负责人甲");
  assert.equal(summary.owner.state, "active");
  assert.equal(summary.northStar.label, "样本验证数");
  assert.equal(summary.northStar.value, 17);
  assert.equal(summary.funnel.stages.length, 4);
  assert.equal(summary.stage, "待真人决定", "摘要索引也要准确反映待真人状态，不能误报空闲");
  assert.deepEqual(summary.outcomeMetrics.map((metric) => metric.label), ["已交付样本", "已复核样本", "受阻样本"]);
  const activeOnly = lean.workbench.projects.find((project) => project.name === "试点项目乙");
  assert.ok(activeOnly, "应能按工作区生成项目乙");
  assert.equal(activeOnly.stage, "进行中", "只有运行/值守工作时显示进行中");
  assert.equal(JSON.stringify(lean).includes("第四指标不应出现"), false, "第 4 项指标不得进入总览");
  assert.equal(JSON.stringify(lean).includes("must-not-leak"), false, "指标未投影字段不得原样透传");
});

test("0045 server: /api/workbench/project 只按 id 返回完整详情，隐藏/不存在 404 不泄漏，缺 id 422", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "ac-workbench-detail-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const engine = makeEngine({ campaigns: leanCampaigns(), ...projectOverviewFixtures() });
  const server = makeServer({
    engine,
    ctx: leanWorkspaceRegistry(),
    config: { routePath: "/plugins/agent-cluster", stateDir: dir },
  });
  const fullRes = makeRes();
  await server.handle(req({ token: server.token, url: "/plugins/agent-cluster/api/state?scope=all" }), fullRes);
  const full = JSON.parse(fullRes.body);
  const target = full.workbench.projects.find((project) => project.name === "试点项目乙");
  assert.ok(target, "应有项目乙");

  const detailRes = makeRes();
  await server.handle(req({ token: server.token, url: `/plugins/agent-cluster/api/workbench/project?id=${encodeURIComponent(target.id)}` }), detailRes);
  assert.equal(detailRes.statusCode, 200);
  const detail = JSON.parse(detailRes.body);
  assert.equal(detail.ok, true);
  assert.equal(detail.project.id, target.id);
  assert.ok(Array.isArray(detail.project.allWork), "详情必须保留完整工作列表");
  assert.ok(Array.isArray(detail.project.activeWork));
  assert.equal(detail.project.summary, undefined);
  assert.ok(detail.project.goal !== undefined);

  // 隐藏项目：写 ui-hidden.json 后下一次读取即生效。
  writeFileSync(join(dir, "ui-hidden.json"), JSON.stringify({
    version: 1, hidden: {}, hiddenProjects: {
      [target.id]: { name: target.name, hiddenAt: "2026-12-22T06:00:00.000Z", by: "owner:local", note: "" },
    },
  }));
  const hiddenRes = makeRes();
  await server.handle(req({ token: server.token, url: `/plugins/agent-cluster/api/workbench/project?id=${encodeURIComponent(target.id)}` }), hiddenRes);
  assert.equal(hiddenRes.statusCode, 404);
  const hiddenBody = JSON.parse(hiddenRes.body);
  assert.equal(hiddenBody.ok, false);
  assert.equal(hiddenBody.code, "project_not_found");
  assert.equal(hiddenBody.project, undefined, "隐藏项目不得回传任何业务投影");
  assert.equal(hiddenRes.body.includes("试点项目乙"), false, "错误响应不得泄漏隐藏项目名称");
  const ghostRes = makeRes();
  await server.handle(req({ token: server.token, url: "/plugins/agent-cluster/api/workbench/project?id=project:ghost" }), ghostRes);
  assert.equal(ghostRes.statusCode, 404);
  assert.deepEqual(JSON.parse(ghostRes.body), hiddenBody, "不存在与已隐藏必须同响应，不泄漏存在性");

  const missingRes = makeRes();
  await server.handle(req({ token: server.token, url: "/plugins/agent-cluster/api/workbench/project" }), missingRes);
  assert.equal(missingRes.statusCode, 422);
  const missing = JSON.parse(missingRes.body);
  assert.equal(missing.ok, false);
  assert.equal(missing.code, "invalid_project_id");
  assert.equal(missing.project, undefined);

  // 首屏列表同步剔除隐藏项目，计数随之收敛。
  const leanRes = makeRes();
  await server.handle(req({ token: server.token, url: "/plugins/agent-cluster/api/workbench" }), leanRes);
  const lean = JSON.parse(leanRes.body);
  assert.equal(lean.workbench.projects.some((project) => project.id === target.id), false);
  assert.equal(lean.workbench.projects.length, full.workbench.projects.length - 1);
  assert.equal(lean.workbench.counts.projects, lean.workbench.projects.length);

  const unauth = makeRes();
  await server.handle(req({ url: "/plugins/agent-cluster/api/workbench" }), unauth);
  assert.equal(unauth.statusCode, 403, "新端点沿用同源鉴权");
});

test("0045 server: /api/workbench/seat 极小载荷；/api/state 旧契约字段不缺", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ac-workbench-seat-"));
  const engine = makeEngine({ campaigns: leanCampaigns() });
  const server = makeServer({
    engine,
    ctx: leanWorkspaceRegistry(),
    config: { routePath: "/plugins/agent-cluster", stateDir: dir },
  });
  try {
    const res = makeRes();
    await server.handle(req({ token: server.token, url: "/plugins/agent-cluster/api/workbench/seat" }), res);
    assert.equal(res.statusCode, 200);
    const body = JSON.parse(res.body);
    assert.equal(body.ok, true);
    assert.deepEqual(Object.keys(body.seat).sort(), ["attention", "campaigns", "running"]);
    assert.equal(body.seat.attention, 2);
    assert.equal(body.seat.running, 2);
    assert.equal(body.seat.campaigns, 3);
    assert.ok(res.body.length < 2000, "seat 响应必须保持极小");

    const stateRes = makeRes();
    await server.handle(req({ token: server.token, url: "/plugins/agent-cluster/api/state" }), stateRes);
    const state = JSON.parse(stateRes.body);
    assert.ok(Array.isArray(state.campaigns), "旧 /api/state 仍返回 campaigns");
    assert.ok(Array.isArray(state.workbench.workCards), "旧 /api/state 仍返回完整 workbench");
    assert.ok(Array.isArray(state.workCards) && Array.isArray(state.tasks));
    assert.ok(state.seat && typeof state.seat === "object");
    assert.ok(Array.isArray(state.workbench.projects[0].activeWork), "旧 /api/state 的项目卡保留完整工作数组");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
