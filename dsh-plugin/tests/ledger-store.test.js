import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { LedgerStore, campaignSummary } from "../lib/ledger.js";
import { withTempDir } from "./fake-runner.mjs";

function fullCampaign(id, over = {}) {
  return {
    id,
    objective: `目标 ${id}`,
    status: "completed",
    stage: "s1",
    topology: "mapReduce",
    workspace: { path: "/tmp/ws" },
    owner: { sessionId: "sess-root", name: "lead" },
    singleInterface: { sessionId: "sess-root" },
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    policyVersion: "v1",
    units: [
      { id: "u1", status: "accepted" },
      { id: "u2", status: "submitted" },
    ],
    nodes: [
      { id: "u1", status: "completed", tokens: { input: 10, output: 5 } },
      { id: "u2", status: "completed", tokens: { input: 20, output: 7 } },
    ],
    approvals: [{ state: "pending" }, { state: "granted" }],
    mission: { complete: true },
    ...over,
  };
}

function writeStateFixture(dir, state) {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "state.json"), JSON.stringify(state), "utf8");
}

test("ledger-store: 旧格式 state.json（完整 campaign）迁移为摘要 + 分文件快照", () => {
  const { dir, cleanup } = withTempDir("agent-cluster-migrate-");
  try {
    writeStateFixture(dir, { version: 1, campaigns: { c1: fullCampaign("c1") }, updatedAt: null });
    const store = new LedgerStore(dir);
    store.init();
    // state.json 只保留索引摘要，不再内嵌节点树
    assert.equal(store.state.version, 2);
    assert.equal(Array.isArray(store.state.campaigns.c1.nodes), false);
    assert.equal(typeof store.state.campaigns.c1.nodes, "number");
    assert.equal(store.state.campaigns.c1.nodes, 2);
    assert.equal(store.state.campaigns.c1.units, "1/2");
    // 完整快照落在 campaigns/<id>.json
    const file = join(dir, "campaigns", "c1.json");
    assert.equal(existsSync(file), true);
    const onDisk = JSON.parse(readFileSync(file, "utf8"));
    assert.deepEqual(onDisk.nodes.map((n) => n.id), ["u1", "u2"]);
    // 读取路径仍能拿回完整 campaign
    const campaign = store.getCampaign("c1");
    assert.deepEqual(campaign.nodes.map((n) => n.id), ["u1", "u2"]);
    // 重载后仍是新格式，且不重复迁移
    const reloaded = new LedgerStore(dir);
    reloaded.init();
    assert.equal(reloaded.state.version, 2);
    assert.equal(reloaded.getCampaign("c1").status, "completed");
  } finally {
    cleanup();
  }
});

test("ledger-store: state.json 损坏时起始为空态而不是崩溃", () => {
  const { dir, cleanup } = withTempDir("agent-cluster-corrupt-");
  try {
    writeStateFixture(dir, null);
    writeFileSync(join(dir, "state.json"), "{ 这不是 json", "utf8");
    const messages = [];
    const store = new LedgerStore(dir, (message) => messages.push(message));
    store.init();
    assert.equal(store.state.version, 2);
    assert.deepEqual(store.state.campaigns, {});
    assert.equal(messages.some((m) => m.includes("state.json")), true);
  } finally {
    cleanup();
  }
});

test("ledger-store: saveCampaign 只把摘要写进 state.json，完整树写分文件", () => {
  const { dir, cleanup } = withTempDir("agent-cluster-save-");
  try {
    const store = new LedgerStore(dir).init();
    store.saveCampaign(fullCampaign("c1"), "campaign.started", { stage: "s1" });
    const stateOnDisk = JSON.parse(readFileSync(join(dir, "state.json"), "utf8"));
    assert.equal(Array.isArray(stateOnDisk.campaigns.c1.nodes), false);
    assert.equal(stateOnDisk.campaigns.c1.nodes, 2);
    assert.equal(stateOnDisk.campaigns.c1.acceptedUnits, 1);
    assert.equal(stateOnDisk.campaigns.c1.totalUnits, 2);
    // 摘要不携带原始提示词/结果等大字段
    assert.equal(stateOnDisk.campaigns.c1.requestSnapshot, undefined);
    const full = JSON.parse(readFileSync(join(dir, "campaigns", "c1.json"), "utf8"));
    assert.equal(Array.isArray(full.nodes), true);
    // 账本随 saveCampaign 同步追加
    const entries = store.listEntries("c1");
    assert.equal(entries.length, 1);
    assert.equal(entries[0].kind, "campaign.started");
    assert.equal(entries[0].campaignId, "c1");
  } finally {
    cleanup();
  }
});

test("ledger-store: listCampaigns 只返回摘要并按 updatedAt 降序", () => {
  const { dir, cleanup } = withTempDir("agent-cluster-list-");
  try {
    const store = new LedgerStore(dir).init();
    store.saveCampaign(fullCampaign("older"), null);
    // 显式构造时间差，避免同毫秒并列
    store.state.campaigns.older.updatedAt = "2026-01-01T00:00:00.000Z";
    store.saveState();
    store.saveCampaign(fullCampaign("newer"), null);
    const listed = store.listCampaigns();
    assert.deepEqual(listed.map((c) => c.id), ["newer", "older"]);
    for (const summary of listed) {
      assert.equal(Array.isArray(summary.nodes), false);
      assert.equal(typeof summary.units, "string");
    }
  } finally {
    cleanup();
  }
});

test("ledger-store: campaign 分文件损坏时 getCampaign 返回 null 且索引仍在", () => {
  const { dir, cleanup } = withTempDir("agent-cluster-broken-");
  try {
    writeStateFixture(dir, { version: 2, campaigns: {}, updatedAt: null });
    const store = new LedgerStore(dir, () => {}).init();
    store.saveCampaign(fullCampaign("c1"), null);
    writeFileSync(join(dir, "campaigns", "c1.json"), "{ 坏文件", "utf8");
    // 重新开一个 store，避免内存缓存掩盖坏文件
    const reloaded = new LedgerStore(dir, () => {}).init();
    assert.equal(reloaded.getCampaign("c1"), null);
    assert.equal(reloaded.listCampaigns().some((c) => c.id === "c1"), true);
  } finally {
    cleanup();
  }
});

test("ledger-store: removeCampaign 同时删除索引与分文件", () => {
  const { dir, cleanup } = withTempDir("agent-cluster-remove-");
  try {
    const store = new LedgerStore(dir).init();
    store.saveCampaign(fullCampaign("c1"), null);
    assert.equal(existsSync(join(dir, "campaigns", "c1.json")), true);
    store.removeCampaign("c1");
    assert.equal(store.getCampaign("c1"), null);
    assert.equal(store.listCampaigns().length, 0);
    assert.equal(existsSync(join(dir, "campaigns", "c1.json")), false);
    const stateOnDisk = JSON.parse(readFileSync(join(dir, "state.json"), "utf8"));
    assert.equal(stateOnDisk.campaigns.c1, undefined);
  } finally {
    cleanup();
  }
});

test("campaignSummary: 分母、token 汇总、待审批计数都来自真实字段", () => {
  const summary = campaignSummary(fullCampaign("c1", {
    taskSpec: { risk: "r1" },
    approvals: [{ state: "pending" }, { state: "pending" }, { state: "granted" }],
    nodes: [
      { id: "u1", status: "completed", tokens: { input: 10, output: 5 } },
      { id: "u2", status: "running", tokens: { input: 20, output: 7 } },
      { id: "v1", status: "running", tokens: { input: 1, output: 2 } },
    ],
    units: [
      { id: "u1", status: "accepted" },
      { id: "u2", status: "pending" },
      { id: "u3", status: "rejected" },
    ],
    mission: { complete: false },
  }));
  assert.equal(summary.units, "1/3");
  assert.equal(summary.acceptedUnits, 1);
  assert.equal(summary.totalUnits, 3);
  assert.equal(summary.nodes, 3);
  assert.deepEqual(summary.counts, { completed: 1, running: 2 });
  assert.deepEqual(summary.tokens, { input: 31, output: 14 });
  assert.equal(summary.pendingApprovals, 2);
  assert.equal(summary.missionComplete, false);
  assert.equal(summary.workspace, "/tmp/ws");
  assert.equal(summary.owner, "sess-root");
  assert.equal(summary.risk, "r1");
  assert.equal(summary.policyVersion, "v1");
});

test("campaignSummary: 监工实例投影为 {sessionId, agent}（name 归一到 agent），缺失不伪造", () => {
  // 创建端（command.js）写 {sessionId, name}，索引摘要要能被面板按监工分组。
  const fromName = campaignSummary(fullCampaign("c-sup", { supervisor: { sessionId: "sess-sup", name: "lead" } }));
  assert.deepEqual(fromName.supervisor, { sessionId: "sess-sup", agent: "lead" });
  const fromAgent = campaignSummary(fullCampaign("c-sup2", { supervisor: { sessionId: "sess-2", agent: "watch" } }));
  assert.deepEqual(fromAgent.supervisor, { sessionId: "sess-2", agent: "watch" });
  assert.equal(campaignSummary(fullCampaign("c-none")).supervisor, null);
  assert.equal(campaignSummary(fullCampaign("c-empty", { supervisor: {} })).supervisor, null);
});
