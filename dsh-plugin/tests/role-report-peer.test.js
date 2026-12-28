import assert from "node:assert/strict";
import test from "node:test";
import { join } from "node:path";
import { readCommJournal, createPeerTools, resolveActiveLeads } from "../lib/peer-comm.js";
import { createClusterTools } from "../lib/tools.js";
import { makeEngine, makeRunner, withTempDir } from "./fake-runner.mjs";

function reportCampaign(id, workspaceId, workspacePath) {
  const now = new Date().toISOString();
  return {
    id, title: id, objective: "角色报告测试", status: "running", stage: "S2",
    workspaceId, workspace: { id: workspaceId, path: workspacePath },
    createdAt: now, updatedAt: now, nodes: [], units: [], reports: [], events: [], policy: {},
    supervisor: null,
  };
}

test("cluster_task report：supervisor/auditor 可提交 kind/text/evidence 并原样落入任务报告；verifier 被角色闸门拒绝", async () => {
  const tmp = withTempDir("role-report-");
  try {
    const { engine, store } = makeEngine(tmp.dir, makeRunner());
    store.saveCampaign(reportCampaign("c-role", "ws-role", tmp.dir));
    store.saveCampaign(reportCampaign("c-other", "ws-other", `${tmp.dir}-other`));
    const roles = new Map([
      ["s-ver", "verifier"], ["s-sup", "supervisor"], ["s-aud", "auditor"],
    ]);
    engine.runner.sessionRole = (sid) => roles.has(sid)
      ? { role: roles.get(sid), nodeId: `n-${sid}`, attemptId: `a-${sid}`, campaignId: "c-role" }
      : null;
    const tool = createClusterTools({ engine, version: "test" }).find((entry) => entry.name === "cluster_task");
    const calls = [
      ["s-sup", "completed", "复核闭环记录已提交", ["results/check.txt", { kind: "log", ref: "logs/check.txt", asOf: "2026-12-22T10:00:00.000Z" }]],
      ["s-sup", "blocked", "异常：租约停滞且无新增证据", "results/stall.txt"],
      ["s-aud", "progress", "审计抽查 2 条回执", []],
    ];
    for (const [sid, kind, text, evidence] of calls) {
      const result = await tool.execute({ action: "report", kind, text, evidence }, { agent: { id: sid, cwd: tmp.dir } });
      assert.equal(result.ok, true, JSON.stringify(result));
      assert.equal(result.taskId, "c-role", "活跃 attempt 未传 taskId 时只按真实 campaignId 归属");
      assert.equal(result.reporterRole, roles.get(sid));
      assert.ok(result.reportId, "返回已保存的报告编号");
    }
    for (const action of [
      { action: "report", kind: "completed", text: "verifier 不应能提交报告", evidence: ["results/verdict.txt"] },
      { action: "view", taskId: "c-role" },
      { action: "start", goal: "x" },
    ]) {
      const deniedVerifier = await tool.execute(action, { agent: { id: "s-ver", cwd: tmp.dir } });
      assert.equal(deniedVerifier.ok, false, JSON.stringify(deniedVerifier));
      assert.equal(deniedVerifier.code, "TASK_ROLE_ACTION_FORBIDDEN");
      assert.equal(deniedVerifier.status, 403);
      assert.match(deniedVerifier.error, /当前角色 verifier 不能执行 cluster_task action=/);
    }
    const saved = store.getCampaign("c-role").reports;
    assert.equal(saved.length, 3);
    assert.equal(saved[0].reporterRole, "supervisor");
    assert.equal(saved[0].kind, "completed");
    assert.equal(saved[0].source, "cluster_task.report");
    assert.equal(saved[0].evidence.length, 2);
    assert.equal(saved[0].evidence[1].kind, "log");
    assert.equal(saved[0].evidence[1].ref, "logs/check.txt");
    assert.equal(saved[1].reporterRole, "supervisor");
    assert.deepEqual(saved[1].evidence, ["results/stall.txt"]);
    assert.equal(saved[2].reporterRole, "auditor");
    assert.deepEqual(saved[2].evidence, []);

    for (const sid of ["s-sup", "s-aud"]) {
      const deniedMetric = await tool.execute({ action: "report", metric: { key: "x", label: "X", value: 1, evidence: "a.txt" } }, { agent: { id: sid, cwd: tmp.dir } });
      assert.equal(deniedMetric.ok, false);
      assert.equal(deniedMetric.code, "TASK_REPORT_METRIC_OWNER_ONLY");
      assert.equal(deniedMetric.status, 403);
    }
    const crossWorkspace = await tool.execute({ action: "report", taskId: "c-other", kind: "progress", text: "不应越区" }, { agent: { id: "s-sup", cwd: tmp.dir } });
    assert.equal(crossWorkspace.ok, false);
    assert.equal(crossWorkspace.code, "TASK_OUT_OF_WORKSPACE");
    const badKind = await tool.execute({ action: "report", kind: "verdict", text: "x" }, { agent: { id: "s-sup", cwd: tmp.dir } });
    assert.equal(badKind.ok, false);
    assert.equal(badKind.code, "TASK_REPORT_INVALID");
    const deniedAction = await tool.execute({ action: "start", goal: "x" }, { agent: { id: "s-sup", cwd: tmp.dir } });
    assert.equal(deniedAction.ok, false);
    assert.equal(deniedAction.code, "TASK_ROLE_ACTION_FORBIDDEN");
    assert.equal(deniedAction.status, 403);
    const worker = await tool.execute({ action: "report", kind: "progress", text: "worker 不应可用" }, { agent: { id: "s-worker", cwd: tmp.dir } });
    assert.equal(worker.ok, false, "未知未受管会话也不能通过 report 越权（未注册角色不得调用）");
  } finally {
    tmp.cleanup();
  }
});

test("cluster_task report：项目负责人仍可提交指标，也可提交 kind/text/evidence 文字结论", async () => {
  const tmp = withTempDir("owner-report-");
  try {
    const { engine, store } = makeEngine(tmp.dir, makeRunner());
    store.saveCampaign(reportCampaign("c-owner", "ws-owner", tmp.dir));
    const claimed = engine.claimProjectOwner({ workspaceId: "ws-owner", sessionId: "s-owner", agentName: "项目负责人" });
    assert.equal(claimed.ok, true, JSON.stringify(claimed));
    const tool = createClusterTools({ engine, version: "test" }).find((entry) => entry.name === "cluster_task");
    const textReport = await tool.execute({ action: "report", taskId: "c-owner", kind: "progress", text: "项目进展：证据已归档", evidence: ["docs/status.md"] }, { agent: { id: "s-owner", cwd: tmp.dir } });
    assert.equal(textReport.ok, true, JSON.stringify(textReport));
    assert.equal(textReport.reporterRole, "projectOwner");
    assert.equal(store.getCampaign("c-owner").reports.at(-1).text, "项目进展：证据已归档");
    const metric = await tool.execute({
      action: "report",
      metric: { key: "done", label: "完成项", value: 2, unit: "项", asOf: "2026-12-22T10:00:00.000Z", evidence: "results/done.json" },
    }, { agent: { id: "s-owner", cwd: tmp.dir } });
    assert.equal(metric.ok, true, JSON.stringify(metric));
    assert.equal(metric.metric.key, "done");
    assert.equal(metric.metric.value, 2);
    assert.equal(metric.metric.evidence, "results/done.json");
  } finally {
    tmp.cleanup();
  }
});

const PEER_NOW = Date.parse("2026-12-22T10:00:00.000Z");

function peerRecord(leadId, role, workspaceId, sessionId, extra = {}) {
  return {
    leadId, campaignId: null, nodeId: null, title: `${role}-${sessionId}`, role, teamSize: null,
    status: role === "projectOwner" ? "active" : "running", workspaceId, sessionId,
    supervisorSessionId: null, ...extra,
  };
}

function peerFixture(dir) {
  const campaign = (id, workspaceId, nodes) => ({
    id, title: id, status: "running", workspaceId, supervisor: null, nodes,
  });
  const node = (id, kind, sessionId, extra = {}) => ({
    id, kind, title: id, status: "running", sessionId, ...extra,
  });
  const campaigns = [
    campaign("c-a", "ws-a", [
      node("l1", "unit", "s-lead-a", { teamRole: "lead", teamSize: 2 }),
      node("sup", "supervisor", "s-super-a"),
      node("ver", "verify", "s-verifier-a"),
      node("work", "unit", "s-worker-a"),
    ]),
    campaign("c-b", "ws-b", [node("l1", "unit", "s-lead-b", { teamRole: "lead", teamSize: 1 })]),
  ];
  const owners = [
    { workspaceId: "ws-a", role: "primary", entry: { projectOwnerId: "po-owner-a", sessionId: "s-owner-a", state: "active", agentName: "A 负责人", expiresAt: "2099-01-01T00:00:00.000Z" } },
    { workspaceId: "ws-a", role: "temp", entry: { projectOwnerId: "po-temp-a", sessionId: "s-temp-a", state: "active", agentName: "A 临时负责人", expiresAt: "2026-12-22T11:00:00.000Z" } },
    { workspaceId: "ws-a", role: "temp", entry: { projectOwnerId: "po-expired", sessionId: "s-expired", state: "active", expiresAt: "2026-12-22T09:00:00.000Z" } },
    { workspaceId: "ws-a", role: "primary", entry: { projectOwnerId: "po-standdown", sessionId: "s-standdown", state: "active", standdown: { epoch: 1 } } },
    { workspaceId: "ws-a", role: "primary", entry: { projectOwnerId: "po-revoked", sessionId: "s-revoked", state: "revoked" } },
    { workspaceId: "ws-b", role: "primary", entry: { projectOwnerId: "po-owner-b", sessionId: "s-owner-b", state: "active", agentName: "B 负责人" } },
  ];
  const map = new Map(campaigns.map((entry) => [entry.id, entry]));
  const calls = [];
  const engine = {
    projectOwners: { activeEntries: () => owners },
    store: dir ? { dir } : {},
    list: () => campaigns.map(({ id, status, workspaceId }) => ({ id, status, workspaceId })),
    get: (id) => map.has(id) ? JSON.parse(JSON.stringify(map.get(id))) : null,
    workspaceIdOf: (c) => c?.workspaceId || null,
    async steerSession(sessionId, payload) {
      calls.push({ sessionId, payload });
      return { delivered: true };
    },
  };
  return { engine, calls, owners };
}

function toolsBy(engine) {
  return Object.fromEntries(createPeerTools({ engine, now: () => PEER_NOW }).map((entry) => [entry.name, entry]));
}

test("peer 目录：真实角色纳入在岗 owner/supervisor，排除成员、过期/停机 owner 与他区非 owner", async () => {
  const { engine } = peerFixture();
  const records = resolveActiveLeads(engine, PEER_NOW);
  assert.deepEqual(records.filter((r) => r.role === "lead").map((r) => r.leadId).sort(), ["c-a:l1", "c-b:l1"]);
  assert.equal(records.some((r) => r.role === "supervisor" && r.leadId === "c-a:sup"), true);
  assert.equal(records.some((r) => r.sessionId === "s-verifier-a" || r.sessionId === "s-worker-a"), false);
  assert.deepEqual(records.filter((r) => r.role === "projectOwner").map((r) => r.sessionId).sort(), ["s-owner-a", "s-owner-b", "s-temp-a"]);
  const tools = toolsBy(engine);
  const ownerDirectory = await tools.cluster_peers.execute({}, { agent: { id: "s-owner-a" } });
  assert.equal(ownerDirectory.ok, true, JSON.stringify(ownerDirectory));
  assert.equal(ownerDirectory.self.role, "projectOwner");
  assert.deepEqual(ownerDirectory.peers.map((p) => p.role).sort(), ["lead", "projectOwner", "projectOwner", "supervisor"]);
  assert.equal(ownerDirectory.peers.some((p) => p.sessionId), false, "目录不暴露 sessionId");
  assert.equal(ownerDirectory.peers.some((p) => p.workspaceId === "ws-b" && p.role === "lead"), false);
  const leadDirectory = await tools.cluster_peers.execute({}, { agent: { id: "s-lead-a" } });
  assert.equal(leadDirectory.ok, true);
  assert.equal(leadDirectory.peers.some((p) => p.workspaceId === "ws-b"), false, "lead 看不到他区 owner");
  assert.deepEqual(leadDirectory.peers.map((p) => p.role).sort(), ["projectOwner", "projectOwner", "supervisor"]);
  const supervisorDirectory = await tools.cluster_peers.execute({}, { agent: { id: "s-super-a" } });
  assert.equal(supervisorDirectory.ok, false);
  assert.equal(supervisorDirectory.code, "peer_not_lead");
  assert.equal(supervisorDirectory.status, 403);
});

test("peer 发送：owner↔owner 可跨区、同区 owner/lead/supervisor 可定向投递，其他跨区/成员越权拒绝", async () => {
  const tmp = withTempDir("role-peer-");
  try {
  const { engine, calls } = peerFixture(tmp.dir);
  const tools = toolsBy(engine);
  const directory = await tools.cluster_peers.execute({}, { agent: { id: "s-owner-a" } });
  const ownerB = directory.peers.find((p) => p.role === "projectOwner" && p.workspaceId === "ws-b");
  assert.ok(ownerB?.leadId);
  const send = (sid, toLeadId, text = "只读核对，请回执") => tools.cluster_peer_send.execute(
    { toLeadId, kind: "ask", text }, { agent: { id: sid } },
  );
  const crossOwner = await send("s-owner-a", ownerB.leadId);
  assert.equal(crossOwner.ok, true, JSON.stringify(crossOwner));
  assert.equal(calls.at(-1).sessionId, "s-owner-b");
  assert.equal(crossOwner.toLeadId, ownerB.leadId);

  const leadDir = await tools.cluster_peers.execute({}, { agent: { id: "s-lead-a" } });
  const supervisorFromLead = leadDir.peers.find((p) => p.role === "supervisor");
  const ownerFromLead = leadDir.peers.find((p) => p.role === "projectOwner" && p.ownerKind === "primary");
  assert.ok(supervisorFromLead && ownerFromLead);
  const leadToSupervisor = await send("s-lead-a", supervisorFromLead.leadId);
  assert.equal(leadToSupervisor.ok, true, JSON.stringify(leadToSupervisor));
  assert.equal(calls.at(-1).sessionId, "s-super-a");
  const leadToOwner = await send("s-lead-a", ownerFromLead.leadId);
  assert.equal(leadToOwner.ok, true, JSON.stringify(leadToOwner));
  assert.equal(calls.at(-1).sessionId, "s-owner-a");
  const supervisorToOwner = await send("s-super-a", ownerFromLead.leadId);
  assert.equal(supervisorToOwner.ok, true, JSON.stringify(supervisorToOwner));
  assert.equal(calls.at(-1).sessionId, "s-owner-a");

  const before = calls.length;
  const crossLead = await send("s-lead-a", ownerB.leadId);
  assert.equal(crossLead.ok, false);
  assert.equal(crossLead.code, "peer_cross_workspace");
  assert.equal(crossLead.status, 403);
  const ownerToLeadB = await send("s-owner-a", "c-b:l1");
  assert.equal(ownerToLeadB.code, "peer_cross_workspace");
  assert.equal(calls.length, before, "拒绝不得投递");
  const toVerifier = await send("s-lead-a", "c-a:ver");
  assert.equal(toVerifier.code, "peer_target_unavailable");
  const workerSend = await send("s-worker-a", "c-a:l1");
  assert.equal(workerSend.code, "peer_not_lead");
  assert.equal(calls.length, before);
  const journal = readCommJournal(join(tmp.dir, "comm-journal.jsonl"));
  assert.equal(journal.length, 4);
  assert.equal(journal[0].from.role, "projectOwner");
  assert.equal(journal[0].to.role, "projectOwner");
  assert.equal(journal[1].to.role, "supervisor");
  assert.equal(journal[2].to.role, "projectOwner");
  assert.equal(journal[3].from.role, "supervisor");
  } finally {
    tmp.cleanup();
  }
});
