// 50 分钟独立分支进展提醒与 12 分钟空闲提醒：等待不阻塞、真实进展指纹、主动 steer、上限/重试/重置。
import assert from "node:assert/strict";
import test from "node:test";
import {
  humanWaitClosure,
  independentActiveNodes,
  isWholeCampaignWaitingOnHuman,
} from "../lib/human-wait.js";
import { independentBranchActivity, progressFingerprint } from "../lib/owner-progress.js";
import { makeEngine, makeRunner, withTempDir } from "./fake-runner.mjs";

const FIXED = "2026-01-01T00:00:00.000Z";
const MIN = 60 * 1000;
const T0 = Date.parse("2026-06-01T00:00:00.000Z");

function campaignOf(id, nodes, over = {}) {
  return {
    id,
    objective: `提醒夹具-${id}`,
    status: "running",
    createdAt: FIXED,
    updatedAt: FIXED,
    workspaceId: "ws-reminder",
    supervisor: { sessionId: "owner-reminder" },
    nodes: nodes.map((node) => ({ deps: [], attempts: 0, prompt: "做", status: "pending", ...node })),
    units: nodes.filter((node) => node.kind === "unit").map((node) => ({
      id: node.id, nodeId: node.id, status: "submitted",
    })),
    questions: [],
    reports: [],
    approvals: [],
    policy: {},
    ...over,
  };
}

async function setup(prefix, { owner = true, engineSetup = null } = {}) {
  const { dir, cleanup } = withTempDir(prefix);
  const { engine } = makeEngine(dir, makeRunner());
  await engine.init();
  if (owner) {
    assert.equal(engine.claimProjectOwner({
      workspaceId: "ws-reminder", sessionId: "owner-reminder", agentName: "提醒负责人",
    }).ok, true);
  }
  const calls = [];
  let deliver = async () => ({ delivered: true });
  engine.steerSession = async (sessionId, opts) => {
    calls.push({ sessionId, opts });
    return deliver(sessionId, opts);
  };
  if (engineSetup) await engineSetup(engine, dir);
  return {
    engine, dir, cleanup, calls,
    setDeliver(fn) { deliver = fn; },
    setCampaign(campaign) { engine.store.saveCampaign(campaign, "campaign.saved", {}); },
    updateCampaign(id, mutate) {
      const current = engine.store.getCampaign(id);
      mutate(current);
      engine.store.saveCampaign(current, "campaign.saved", {});
      return current;
    },
  };
}

test("human-wait: 等待闭包只挂依赖分支，独立节点继续；整项无独立分支才算整项等待", () => {
  const partial = campaignOf("c-partial", [
    { id: "uA", kind: "unit", status: "awaiting-human" },
    { id: "uB", kind: "unit", status: "running" },
    { id: "uC", kind: "unit", status: "pending", deps: ["uA"] },
  ]);
  assert.deepEqual([...humanWaitClosure(partial).closure].sort(), ["uA", "uC"]);
  assert.deepEqual(independentActiveNodes(partial).map((node) => node.id), ["uB"]);
  assert.equal(isWholeCampaignWaitingOnHuman(partial), false);
  assert.deepEqual(independentBranchActivity(partial), { active: 1, executing: 1 });

  const whole = campaignOf("c-whole", [
    { id: "uA", kind: "unit", status: "awaiting-human" },
    { id: "uC", kind: "unit", status: "pending", deps: ["uA"] },
  ]);
  assert.deepEqual(independentActiveNodes(whole), []);
  assert.equal(isWholeCampaignWaitingOnHuman(whole), true);
});

test("human-wait: 开放问题无 deferredTargets 不自动整项等待；显式目标算等待；工作池 high_risk 待批整池等待", () => {
  const noTargets = campaignOf("c-open-none", [{ id: "u1", kind: "unit", status: "pending" }], {
    questions: [{ id: "q-open", state: "open", deferral: true, deferredTargets: null }],
  });
  assert.equal(isWholeCampaignWaitingOnHuman(noTargets), false);

  const targeted = campaignOf("c-open-target", [
    { id: "u1", kind: "unit", status: "pending" },
    { id: "u2", kind: "unit", status: "pending" },
  ], {
    questions: [{ id: "q-target", state: "open", deferral: true, deferredTargets: ["u1"] }],
  });
  assert.deepEqual([...humanWaitClosure(targeted, { includeOpenTargets: true }).closure], ["u1"]);
  assert.equal(isWholeCampaignWaitingOnHuman(targeted), false);

  const queueGate = campaignOf("c-queue-gate", [{ id: "u1", kind: "unit", status: "pending" }], {
    workQueue: { items: { u1: { id: "u1", state: "open" } }, claims: {}, order: ["u1"] },
    taskEntry: { mode: "gated", gates: ["high_risk"] },
    approvals: [{ state: "pending", gate: "high_risk", action: "gate.high_risk" }],
  });
  assert.equal(isWholeCampaignWaitingOnHuman(queueGate), true);
});

test("human-wait: 技术失败 blocked 不计整项等待；只有 open question deferredTargets 明确关联条目才算等待", () => {
  const blockedPool = campaignOf("c-pool-blocked", [
    { id: "u1", kind: "unit", status: "failed" },
    { id: "verify", kind: "verify", status: "pending", deps: ["u1"] },
  ], {
    workQueue: {
      items: {
        u1: { id: "u1", nodeId: "u1", state: "blocked", blockedAt: FIXED, result: { summary: "等待真人决定" } },
      },
      claims: {}, order: ["u1"],
    },
  });
  assert.equal(humanWaitClosure(blockedPool, { includeOpenTargets: true }).seeds.size, 0);
  assert.equal(isWholeCampaignWaitingOnHuman(blockedPool), false, "技术失败 blocked 不是人工等待证据");
  assert.deepEqual(independentBranchActivity(blockedPool), { active: 1, executing: 0 });

  const targetedPool = campaignOf("c-pool-targeted", [
    { id: "u1", kind: "unit", status: "failed" },
    { id: "verify", kind: "verify", status: "pending", deps: ["u1"] },
  ], {
    workQueue: {
      items: {
        u1: { id: "u1", nodeId: "u1", state: "blocked", blockedAt: FIXED },
      },
      claims: {}, order: ["u1"],
    },
    questions: [{
      id: "q-pool-wait", state: "open", deferral: true, deferredTargets: ["u1"],
    }],
  });
  assert.equal(isWholeCampaignWaitingOnHuman(targetedPool), true, "开放问题明确关联 blocked 条目才算人工等待");
  assert.equal(independentBranchActivity(targetedPool).active, 0);
  assert.deepEqual(independentActiveNodes(targetedPool, { includeOpenTargets: true }), []);

  const mixedPool = campaignOf("c-pool-mixed", [
    { id: "u1", kind: "unit", status: "failed" },
    { id: "u2", kind: "unit", status: "running", attempts: 1 },
    { id: "verify", kind: "verify", status: "pending", deps: ["u1", "u2"] },
  ], {
    workQueue: {
      items: {
        u1: { id: "u1", nodeId: "u1", state: "blocked", blockedAt: FIXED },
        u2: { id: "u2", nodeId: "u2", state: "running" },
      },
      claims: {}, order: ["u1", "u2"],
    },
  });
  assert.equal(isWholeCampaignWaitingOnHuman(mixedPool), false, "仍有独立运行条目时不得整池等待");
  assert.deepEqual(independentBranchActivity(mixedPool), { active: 2, executing: 1 });
});

test("progressFingerprint: 自动进度/updatedAt/lastProgressAt/提醒自身不刷新；独立真实进展、团队交办与主动汇报会刷新", () => {
  const campaign = campaignOf("c-fp", [
    { id: "uA", kind: "unit", status: "awaiting-human" },
    { id: "uB", kind: "unit", status: "running", attempts: 1, attemptId: "a0001" },
  ], {
    lastProgressAt: FIXED,
    reports: [
      { id: "rep-auto", kind: "digest", at: FIXED, text: "自动进度" },
    ],
  });
  const base = progressFingerprint(campaign);
  campaign.updatedAt = "2026-06-01T00:49:00.000Z";
  campaign.lastProgressAt = "2026-06-01T00:49:00.000Z";
  campaign.projectOwnerNudgeAt = "2026-06-01T00:50:00.000Z";
  campaign.reports.push({ id: "rep-auto-2", kind: "digest", at: "2026-06-01T00:49:00.000Z", text: "常规进度" });
  campaign.reports.push({ id: "rep-reminder", kind: "digest", at: "2026-06-01T00:50:00.000Z", text: "【进展提醒】" });
  assert.equal(progressFingerprint(campaign), base, "自动汇报/提醒/updatedAt 都不算真实进展");

  campaign.reports.push({ id: "rep-wait", kind: "progress", source: "cluster_task.report", reporterRole: "projectOwner", nodeId: "uA", at: FIXED });
  assert.equal(progressFingerprint(campaign), base, "等待分支上的角色 report 不算独立分支进展");
  campaign.reports.push({ id: "rep-indep", kind: "progress", source: "cluster_task.report", reporterRole: "projectOwner", nodeId: "uB", at: "2026-06-01T00:30:00.000Z" });
  assert.notEqual(progressFingerprint(campaign), base, "独立分支角色主动 report 算真实进展");

  const beforeNode = progressFingerprint(campaign);
  campaign.nodes.find((node) => node.id === "uB").status = "completed";
  assert.notEqual(progressFingerprint(campaign), beforeNode, "独立节点状态变化必须刷新指纹");

  const assignment = {
    id: "asg-1", teamId: "team-1", taskId: campaign.id, state: "running",
    startedAt: FIXED, summary: "首轮进展", evidence: [],
  };
  const teamBase = progressFingerprint(campaign, { teamAssignments: [assignment], teamReports: [] });
  const assignment2 = { ...assignment, summary: "二轮进展" };
  assert.notEqual(progressFingerprint(campaign, { teamAssignments: [assignment2], teamReports: [] }), teamBase, "团队交办摘要更新算进展");
  const teamReport = { id: "trep-1", seq: 1, teamId: "team-1", assignmentId: "asg-1", kind: "progress", at: "2026-06-01T00:31:00.000Z" };
  assert.notEqual(progressFingerprint(campaign, { teamAssignments: [assignment], teamReports: [teamReport] }), teamBase, "Leader 主动汇报算进展");
});

test("50 分钟提醒：部分分支等待、独立分支停滞 → 主动 steer 给在岗负责人，文案只把独立分支当停滞", async () => {
  const { engine, cleanup, calls, setCampaign } = await setup("ac-progress-nudge-stall-");
  try {
    const campaign = campaignOf("c-stall", [
      { id: "uA", kind: "unit", status: "awaiting-human" },
      { id: "uB", kind: "unit", status: "running", attempts: 1, attemptId: "a0001" },
    ], { updatedAt: new Date(T0 - 90 * MIN).toISOString() });
    setCampaign(campaign);
    assert.deepEqual(await engine.nudgeStaleProjectOwner(T0), [], "首次观察建立基线，不立即催");
    assert.deepEqual(await engine.nudgeStaleProjectOwner(T0 + 49 * MIN), []);
    const reminded = await engine.nudgeStaleProjectOwner(T0 + 50 * MIN);
    assert.equal(reminded.length, 1);
    assert.equal(reminded[0].campaignId, "c-stall");
    assert.equal(reminded[0].deliveredCount, 1);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].sessionId, "owner-reminder");
    assert.equal(calls[0].opts.source.kind, "plugin-owner-progress-nudge");
    assert.equal(calls[0].opts.id, "owner-progress-nudge:c-stall:1");
    assert.match(calls[0].opts.text, /独立分支/);
    assert.match(calls[0].opts.text, /等待真人决定的分支不算停滞/);
    assert.match(calls[0].opts.text, /问答与沉默不等于签字/);
    assert.match(calls[0].opts.text, /用户本轮明示/);
    const after = engine.store.getCampaign("c-stall");
    assert.ok(after.projectOwnerNudgeAt);
    assert.equal((after.reports || []).some((report) => report.kind === "digest"), false, "不再写 inbox digest");
    assert.equal(engine.store.listEntries("c-stall").filter((entry) => entry.kind === "campaign.project_owner.nudged").length, 1);
  } finally {
    cleanup();
  }
});

test("50 分钟提醒：独立分支真实进展会重置 episode（自动报告不会）", async () => {
  const { engine, cleanup, calls, setCampaign, updateCampaign } = await setup("ac-progress-nudge-reset-");
  try {
    setCampaign(campaignOf("c-reset", [
      { id: "uA", kind: "unit", status: "awaiting-human" },
      { id: "uB", kind: "unit", status: "running", attempts: 1, attemptId: "a0001" },
      { id: "uC", kind: "unit", status: "running", attempts: 1, attemptId: "a0001" },
    ]));
    await engine.nudgeStaleProjectOwner(T0);
    updateCampaign("c-reset", (campaign) => {
      campaign.updatedAt = new Date(T0 + 30 * MIN).toISOString();
      campaign.lastProgressAt = Date.parse(campaign.updatedAt);
      campaign.reports.push({ id: "auto-1", kind: "digest", at: campaign.updatedAt, text: "自动进度" });
    });
    assert.deepEqual(await engine.nudgeStaleProjectOwner(T0 + 30 * MIN), [], "自动进度不重置，也不能在 30 分钟时催");
    // 真实进展：独立节点 B 完成。
    updateCampaign("c-reset", (campaign) => {
      campaign.nodes.find((node) => node.id === "uB").status = "completed";
    });
    assert.equal((await engine.nudgeStaleProjectOwner(T0 + 50 * MIN)).length, 0, "真实进展重置计时");
    assert.equal((await engine.nudgeStaleProjectOwner(T0 + 99 * MIN)).length, 0);
    const reminded = await engine.nudgeStaleProjectOwner(T0 + 100 * MIN);
    assert.equal(reminded.length, 1, "从真实进展起 50 分钟才再次提醒");
    assert.equal(reminded[0].deliveredCount, 1);
    assert.equal(calls.length, 1);
  } finally {
    cleanup();
  }
});

test("50 分钟提醒：整项等真人不触发（50 分钟与 12 分钟都不催）；无在岗目标不触发", async () => {
  const { engine, cleanup, calls, setCampaign } = await setup("ac-progress-nudge-wait-");
  try {
    setCampaign(campaignOf("c-whole-wait", [
      { id: "uA", kind: "unit", status: "awaiting-human" },
    ]));
    setCampaign(campaignOf("c-no-target", [
      { id: "uB", kind: "unit", status: "running", attempts: 1 },
    ], { supervisor: null, workspaceId: null }));
    assert.deepEqual(await engine.nudgeStaleProjectOwner(T0), []);
    assert.deepEqual(await engine.nudgeStaleProjectOwner(T0 + 50 * MIN), []);
    assert.equal(calls.length, 0);
    assert.equal(engine.notifyIdleUnfinishedOwners({ now: T0, campaigns: [engine.store.getCampaign("c-whole-wait")] }), 0);
    assert.equal(engine.notifyIdleUnfinishedOwners({ now: T0 + 13 * MIN, campaigns: [engine.store.getCampaign("c-whole-wait")] }), 0);
    assert.equal(calls.length, 0);
  } finally {
    cleanup();
  }
});

test("50 分钟提醒：停机负责人不触发", async () => {
  const { engine, cleanup, calls, setCampaign } = await setup("ac-progress-nudge-standdown-");
  try {
    const campaign = campaignOf("c-standdown", [{ id: "u1", kind: "unit", status: "running", attempts: 1 }]);
    setCampaign(campaign);
    engine.projectOwners.standdown({
      sessionId: "owner-reminder", at: T0, reason: "测试停机",
      by: { kind: "chairman-message", sessionId: "owner-reminder", messageId: "m-1" },
    });
    assert.deepEqual(await engine.nudgeStaleProjectOwner(T0), []);
    assert.deepEqual(await engine.nudgeStaleProjectOwner(T0 + 50 * MIN), []);
    assert.equal(calls.length, 0);
  } finally {
    cleanup();
  }
});

test("50 分钟提醒：失败不计数、同 id 退避重试；最多 2 次送达且间隔≥60 分钟", async () => {
  const { engine, cleanup, calls, setCampaign, setDeliver } = await setup("ac-progress-nudge-retry-");
  try {
    setCampaign(campaignOf("c-retry", [{ id: "u1", kind: "unit", status: "running", attempts: 1 }]));
    let first = true;
    setDeliver(async () => {
      if (first) {
        first = false;
        return { delivered: false, reason: "busy" };
      }
      return { delivered: true };
    });
    await engine.nudgeStaleProjectOwner(T0);
    assert.deepEqual(await engine.nudgeStaleProjectOwner(T0 + 50 * MIN), []);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].opts.id, "owner-progress-nudge:c-retry:1");
    assert.equal(calls[0].opts.source.kind, "plugin-owner-progress-nudge");
    assert.equal(engine.store.getCampaign("c-retry").projectOwnerNudgeAt, undefined, "失败不得写送达审计");
    assert.equal(engine.store.listEntries("c-retry").filter((entry) => entry.kind === "campaign.project_owner.nudged").length, 0);
    assert.deepEqual(await engine.nudgeStaleProjectOwner(T0 + 79 * MIN), [], "失败后 30 分钟内不重试");
    assert.equal(calls.length, 1);
    const retried = await engine.nudgeStaleProjectOwner(T0 + 80 * MIN);
    assert.equal(retried.length, 1);
    assert.equal(calls[1].opts.id, "owner-progress-nudge:c-retry:1", "失败重试必须沿用同 id");
    assert.equal(retried[0].deliveredCount, 1);
    // 模拟自动进度报告，仍不得重置。
    const current = engine.store.getCampaign("c-retry");
    current.updatedAt = new Date(T0 + 100 * MIN).toISOString();
    current.reports.push({ id: "auto-retry", kind: "digest", at: current.updatedAt, text: "自动进度" });
    engine.store.saveCampaign(current, "campaign.saved", {});
    assert.deepEqual(await engine.nudgeStaleProjectOwner(T0 + 139 * MIN), [], "送达后 60 分钟内不二次催");
    const second = await engine.nudgeStaleProjectOwner(T0 + 140 * MIN);
    assert.equal(second.length, 1);
    assert.equal(calls[2].opts.id, "owner-progress-nudge:c-retry:2");
    assert.equal(second[0].deliveredCount, 2);
    assert.deepEqual(await engine.nudgeStaleProjectOwner(T0 + 200 * MIN), [], "每个 episode 最多 2 次送达");
    assert.equal(calls.length, 3);
    assert.equal(engine.store.listEntries("c-retry").filter((entry) => entry.kind === "campaign.project_owner.nudged").length, 2);
  } finally {
    cleanup();
  }
});

test("50 分钟提醒：真实 agent.steer 返回 accepted:false 视为未送达，不计数并在退避后同 id 重试", async () => {
  const { dir, cleanup } = withTempDir("ac-progress-steer-reject-");
  const messages = [];
  let receipt = { accepted: false, error: "busy" };
  const ctx = {
    get: (name) => (name === "agents"
      ? { get: (id) => (id === "owner-reminder"
        ? { status: "idle", steer: async (message) => { messages.push(message); return receipt; } }
        : null) }
      : null),
  };
  const { engine } = makeEngine(dir, makeRunner());
  engine.ctx = ctx;
  try {
    await engine.init();
    engine.store.saveCampaign(campaignOf("c-steer-reject", [
      { id: "u1", kind: "unit", status: "running", attempts: 1 },
    ]), "campaign.saved", {});
    assert.deepEqual(await engine.nudgeStaleProjectOwner(T0), []);
    assert.deepEqual(await engine.nudgeStaleProjectOwner(T0 + 50 * MIN), []);
    assert.equal(messages.length, 1);
    assert.equal(messages[0].source.kind, "plugin-owner-progress-nudge");
    assert.equal(messages[0].id, "owner-progress-nudge:c-steer-reject:1");
    assert.equal(engine.store.getCampaign("c-steer-reject").projectOwnerNudgeAt, undefined, "accepted:false 不得写送达");
    assert.equal(engine.store.listEntries("c-steer-reject").filter((entry) => entry.kind === "campaign.project_owner.nudged").length, 0);
    assert.deepEqual(await engine.nudgeStaleProjectOwner(T0 + 79 * MIN), []);
    assert.equal(messages.length, 1, "退避期内不重试");
    receipt = { accepted: true };
    const retried = await engine.nudgeStaleProjectOwner(T0 + 80 * MIN);
    assert.equal(retried.length, 1);
    assert.equal(messages.length, 2);
    assert.equal(messages[1].id, "owner-progress-nudge:c-steer-reject:1", "真实回执失败后同 id 重试");
    assert.ok(engine.store.getCampaign("c-steer-reject").projectOwnerNudgeAt);
    assert.equal(engine.store.listEntries("c-steer-reject").filter((entry) => entry.kind === "campaign.project_owner.nudged").length, 1);
  } finally {
    cleanup();
  }
});

test("50 分钟提醒：没有在跑独立节点时交给 12 分钟空闲提醒，不叠加", async () => {
  const { engine, cleanup, calls, setCampaign } = await setup("ac-progress-nudge-idle-");
  try {
    setCampaign(campaignOf("c-idle-only", [{ id: "u1", kind: "unit", status: "pending" }]));
    assert.deepEqual(await engine.nudgeStaleProjectOwner(T0), []);
    assert.deepEqual(await engine.nudgeStaleProjectOwner(T0 + 50 * MIN), []);
    assert.equal(calls.length, 0, "12 分钟空闲场景不触发 50 分钟提醒");
    assert.equal(engine.notifyIdleUnfinishedOwners({ now: T0 }), 0);
    assert.equal(engine.notifyIdleUnfinishedOwners({ now: T0 + 13 * MIN }), 1);
    await Promise.resolve();
    assert.equal(calls.length, 1);
    assert.equal(calls[0].opts.source.kind, "plugin-owner-stall-nudge");
    assert.match(calls[0].opts.text, /action=view 传 taskId="c-idle-only"/);
    assert.match(calls[0].opts.text, /有授权内可做的下一步就继续派工推进/);
    assert.match(calls[0].opts.text, /仅剩等待真人的分支保持挂起/);
    assert.match(calls[0].opts.text, /不要重复催问/);
    assert.match(calls[0].opts.text, /问答与沉默不等于签字/);
    assert.match(calls[0].opts.text, /用户本轮明示/);
    assert.doesNotMatch(calls[0].opts.text, /决定继续派工推进、明确 paused 还是 stop/);
    assert.doesNotMatch(calls[0].opts.text, /明确 paused 还是 stop/);
  } finally {
    cleanup();
  }
});

test("池级技术失败：全部条目 blocked/blockedAt 且不在人工等待闭包时，12 分钟空闲提醒照常触发", async () => {
  const { engine, cleanup, calls, setCampaign } = await setup("ac-pool-wait-reminder-");
  try {
    setCampaign(campaignOf("c-pool-wait", [
      { id: "u1", kind: "unit", status: "failed" },
      { id: "verify", kind: "verify", status: "pending", deps: ["u1"] },
    ], {
      workQueue: {
        items: {
          u1: { id: "u1", nodeId: "u1", state: "blocked", blockedAt: FIXED, result: { summary: "等待真人决定" } },
        },
        claims: {}, order: ["u1"],
      },
    }));
    assert.deepEqual(await engine.nudgeStaleProjectOwner(T0), []);
    assert.deepEqual(await engine.nudgeStaleProjectOwner(T0 + 50 * MIN), []);
    assert.equal(engine.notifyIdleUnfinishedOwners({ now: T0 }), 0);
    assert.equal(engine.notifyIdleUnfinishedOwners({ now: T0 + 13 * MIN }), 1, "技术失败全池阻塞不得被误判为等待真人而静默");
    await Promise.resolve();
    assert.equal(calls.length, 1);
    assert.equal(calls[0].opts.source.kind, "plugin-owner-stall-nudge");
  } finally {
    cleanup();
  }
});

test("池级人工等待：open question deferredTargets 指向 blocked 条目时 50 分钟与 12 分钟都不提醒", async () => {
  const { engine, cleanup, calls, setCampaign } = await setup("ac-pool-human-wait-reminder-");
  try {
    setCampaign(campaignOf("c-pool-human-wait", [
      { id: "u1", kind: "unit", status: "failed" },
      { id: "verify", kind: "verify", status: "pending", deps: ["u1"] },
    ], {
      workQueue: {
        items: {
          u1: { id: "u1", nodeId: "u1", state: "blocked", blockedAt: FIXED },
        },
        claims: {}, order: ["u1"],
      },
      questions: [{
        id: "q-pool-wait", state: "open", deferral: true, deferredTargets: ["u1"],
      }],
    }));
    assert.deepEqual(await engine.nudgeStaleProjectOwner(T0), []);
    assert.deepEqual(await engine.nudgeStaleProjectOwner(T0 + 50 * MIN), []);
    assert.equal(engine.notifyIdleUnfinishedOwners({ now: T0 }), 0);
    assert.equal(engine.notifyIdleUnfinishedOwners({ now: T0 + 13 * MIN }), 0);
    assert.equal(calls.length, 0, "open question 明确关联的条目属于人工等待，不得误催");
  } finally {
    cleanup();
  }
});
