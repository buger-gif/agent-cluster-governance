/**
 * scale.test.js — 超长任务形态（1000 单元级）的计划生成与窗口化读取。
 *
 * 覆盖：buildPlan 对 1000 个单元的分解/依赖/分母/门；server.campaignPayload
 * 对 1000 节点 campaign 只回窗口、分页自洽、不整树返回。
 */
import assert from "node:assert/strict";
import test from "node:test";
import { profileModel } from "../lib/catalog.js";
import { buildPlan } from "../lib/planner.js";
import { PanelServer } from "../lib/server.js";

function model(provider, id, tier) {
  return profileModel({
    provider,
    model: id,
    name: id,
    info: { context: { contextWindow: 256000 }, inputModalities: ["text"] },
    override: { tier, costTier: 4 - tier, latencyTier: tier },
  });
}

const CATALOG = [
  model("moonshot", "kimi-k3", 3),
  model("deepseek-official", "deepseek-v4.1-flash", 2),
  model("minimax", "minimax-m4", 2),
];

function request(over = {}) {
  return {
    objective: "一千个独立单元的长任务（压测形态）",
    workspace: { path: "/tmp/ac-scale-ws", title: "scale-ws", sessionId: "sess-root" },
    owner: { sessionId: "sess-root", name: "lead" },
    singleInterface: { sessionId: "sess-root" },
    stage: "S1",
    taskSpec: {
      uncertainty: "low",
      coupling: "independent",
      writeMode: "readOnly",
      risk: "r1",
      oracle: "machine",
      duration: "oneShot",
      shape: "homogeneous",
    },
    capacity: { execute: 8, integrate: 2, verify: 2, tool: 4 },
    // lead 显式要集成 + 独立验收：planner 不再按单元数自动补这两个节点。
    plan: { integrate: { prompt: "汇总 1000 个分片产物并核对集成完整性" }, verify: true },
    policy: { nodeMode: "session", maxParallel: 4 },
    ...over,
  };
}

const UNITS_1000 = Array.from({ length: 1000 }, (_, i) => ({
  title: `单元 ${i + 1}`,
  prompt: `处理第 ${i + 1} 个独立分片`,
}));

test("scale: buildPlan 1000 单元——分母/依赖/门/耗时可控，不生成 cell/audit", () => {
  const startedAt = Date.now();
  const { campaign, ok, errors } = buildPlan(request(), UNITS_1000, CATALOG);
  const elapsed = Date.now() - startedAt;

  assert.deepEqual(errors, []);
  assert.equal(ok, true);
  assert.equal(campaign.units.length, 1000);
  assert.equal(campaign.nodes.filter((n) => n.kind === "unit").length, 1000);
  assert.equal(campaign.nodes.filter((n) => n.id === "integrate").length, 1);
  assert.equal(campaign.nodes.filter((n) => n.id === "verify").length, 1);
  assert.equal(campaign.nodes.filter((n) => n.kind === "cell").length, 0);
  // 1000 个独立单元 → mapReduce（不是 single / deterministic）
  assert.equal(campaign.topology, "mapReduce");
  // 真实分母：1000 条候选，验收节点 verifies 全部单元
  const verify = campaign.nodes.find((n) => n.id === "verify");
  assert.equal(verify.verifies.length, 1000);
  const integrate = campaign.nodes.find((n) => n.id === "integrate");
  assert.equal(integrate.deps.length, 1000);
  // 门通过、计划可调度；1000 节点规划在本机 < 3s（避免长任务计划期拖死）
  assert.equal(campaign.gates.G0.ok, true);
  assert.equal(campaign.gates.G1.ok, true);
  assert.equal(campaign.status, "planned");
  assert.ok(elapsed < 3000, `buildPlan 1000 单元耗时 ${elapsed}ms，超过 3s`);
});

test("scale: 1000 节点 campaign 的服务端窗口只回一页，分页/过滤/计数自洽", async () => {
  const { campaign } = buildPlan(request(), UNITS_1000, CATALOG);
  // 模拟部分进度：前 600 个单元已完成（不跑执行器，只验窗口形态）
  campaign.units = campaign.units.map((unit, i) => ({ ...unit, status: i < 600 ? "accepted" : "pending" }));
  campaign.nodes = campaign.nodes.map((node) => (node.kind === "unit" && Number(node.id.slice(1)) <= 600 ? { ...node, status: "completed" } : node));

  const engine = {
    catalog: CATALOG,
    overrides: { models: {} },
    catalogSources: ["dsh"],
    catalogErrors: [],
    runner: { stats: { running: 0 } },
    get(id) {
      return id === campaign.id ? campaign : null;
    },
    list() {
      return [{ id: campaign.id, status: campaign.status }];
    },
    ledger() {
      return [{ seq: 1, kind: "campaign.started", at: "2026-01-01T00:00:00.000Z", hash: "abcdef0123456789" }];
    },
    async refreshCatalog() {},
    async saveModelOverrides() {
      return { models: {} };
    },
  };
  const server = new PanelServer({ ctx: { get: () => null }, engine, config: { routePath: "/plugins/agent-cluster" }, logger: () => {} });

  const first = await server.campaignPayload(new URLSearchParams({ id: campaign.id }));
  assert.equal(first.page.total, campaign.nodes.length);
  assert.equal(first.nodes.length, 80);
  assert.equal(first.page.limit, 80);
  assert.equal(first.page.hasMore, true);
  assert.equal(first.nodes[0].id, "u1");

  const last = await server.campaignPayload(new URLSearchParams({ id: campaign.id, offset: String(campaign.nodes.length - 10), limit: "10" }));
  assert.equal(last.nodes.length, 10);
  assert.equal(last.page.hasMore, false);

  const unitsOnly = await server.campaignPayload(new URLSearchParams({ id: campaign.id, kind: "unit", limit: "20" }));
  assert.equal(unitsOnly.page.total, 1000);
  assert.equal(unitsOnly.nodes.length, 20);
  assert.ok(unitsOnly.nodes.every((node) => node.kind === "unit"));

  const completedOnly = await server.campaignPayload(new URLSearchParams({ id: campaign.id, status: "completed", limit: "20" }));
  assert.equal(completedOnly.page.total, 600);
  // 分母按 campaign.units 统计（1000），窗口只影响节点列表
  assert.equal(completedOnly.campaign.units, "600/1000");
});
