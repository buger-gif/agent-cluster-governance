/**
 * 0045 §8：普通任务沿用宿主当前会话/工作区显式选择的模型；只有插件自动选型才要求
 * 人工 tier 标注。用零 tier 覆盖的真实引擎 + 工具入口证明默认（未标 tier）也可走通。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { ClusterEngine } from "../lib/engine.js";
import { LedgerStore } from "../lib/ledger.js";
import { TeamRegistry } from "../lib/team.js";
import { createClusterTools } from "../lib/tools.js";
import { MODEL_CATALOG, baseRequest, makeEngine, makeRunner, settle, withTempDir } from "./fake-runner.mjs";

const HOST_MODEL = { provider: "deepseek-official", model: "deepseek-v4.1-flash" };
const HOST_MODEL_KEY = `${HOST_MODEL.provider}/${HOST_MODEL.model}`;

/** 与真实隔离实例默认场景一致：目录里可用模型存在，但没有任何 tier（也没有 models.json 覆盖）。 */
function unmarkedCatalog() {
  return MODEL_CATALOG.map(({ tier, ...model }) => ({ ...model, tier: null }));
}

/**
 * 首会话根 owner + 真实 ClusterEngine。宿主真实契约：
 * resolveAgent(id) → { agent }，再由 live Agent 的 agent.model.current()（同步函数）
 * 给出当前模型选择（DSH 0.4 契约）。
 */
async function makeHostHarness({ model = HOST_MODEL, catalog = unmarkedCatalog(), includeModel = true } = {}) {
  const tmp = withTempDir("host-model-selection-");
  const ws = join(tmp.dir, "ws");
  mkdirSync(ws, { recursive: true });
  const agent = {
    id: "root-a",
    sessionId: "root-a",
    name: "root-a",
    status: "idle",
    session: { id: "root-a", header: { id: "root-a", cwd: ws } },
    steer: async () => {},
    followup: async () => {},
  };
  if (includeModel) agent.model = { current: () => model };
  const sessionController = {
    resolveAgent: async (id) => (id === agent.id ? { agent } : null),
  };
  const services = {
    agents: { get: (id) => (id === agent.id ? agent : null) },
    sessions: { get: (id) => (id === agent.id ? { id: agent.id, header: { id: agent.id, cwd: ws } } : null) },
    sessionController,
    workspaceRegistry: { list: () => [] },
  };
  const ctx = { get: (name) => services[name] || null };
  const runner = makeRunner({ hold: false });
  runner.teams = new TeamRegistry({ maxTeamSize: 8, cancelMember: async () => ({ canceled: true }) });
  const engine = new ClusterEngine(ctx, {
    store: new LedgerStore(join(tmp.dir, "store")), runner,
    config: { modelCatalog: catalog }, logger: () => {},
  });
  await engine.init();
  const taskTool = createClusterTools({ engine, version: "test" }).find((tool) => tool.name === "cluster_task");
  return { engine, taskTool, agent, ws, tmp, ctx };
}

test("zero-tier 默认隔离实例：宿主显式模型可完成 start → delivered → 独立 verified，不用 tiers 标注", async (t) => {
  const h = await makeHostHarness();
  t.after(async () => { try { await h.engine.dispose?.(); } finally { h.tmp.cleanup(); } });
  assert.equal(h.engine.catalog.find((m) => `${m.provider}/${m.model}` === HOST_MODEL_KEY)?.tier, null,
    "测试目录确实没有人工 tier 标注");
  assert.equal(typeof h.agent.model.current, "function", "真实 Agent 形状提供 agent.model.current()");
  assert.deepEqual(await h.engine.resolveSessionModel(h.agent.id), HOST_MODEL,
    "engine 经 resolveAgent → live agent.model.current() 读取同步值");

  // 工具入口的 exec.agent 只有真实会话头（没有直接 model 字段）：必须经宿主
  // sessionController.resolveAgent → selectionFor(resolved.agent).current 取得当前显式选择。
  const result = await h.taskTool.execute({
    action: "start", goal: "读一份材料并回报结论", doneWhen: "结论有可回读证据",
  }, { agent: { sessionId: h.agent.id, name: h.agent.name } });
  assert.equal(result.ok, true, JSON.stringify(result).slice(0, 1200));
  assert.ok(result.taskId, "start 成功返回 taskId");
  const campaign = h.engine.get(result.taskId);
  assert.deepEqual(campaign.hostModel, HOST_MODEL, "campaign 固化宿主当前显式模型");
  const unit = campaign.nodes.find((node) => node.kind === "unit");
  const verify = campaign.nodes.find((node) => node.kind === "verify");
  assert.ok(unit && verify, "普通单单元任务默认建独立验收节点");
  for (const node of [unit, verify]) {
    assert.equal(node.modelSource, "host", `${node.kind} 沿用宿主显式选择，不走 catalog 自动选型`);
    assert.equal(`${node.model.provider}/${node.model.model}`, HOST_MODEL_KEY);
    assert.equal(node.model.tier, null, "不伪造 tier 标注");
    assert.equal(node.need?.tier, null, "宿主路径不套用插件自动选型的 tier 门槛");
  }
  assert.notEqual(verify.id, unit.id);

  const final = await settle(h.engine, result.taskId, { timeoutMs: 5000 });
  assert.equal(final.status, "completed");
  assert.equal(final.finalized?.status, "completed");
  assert.equal(final.verification?.mode, "independent");
  assert.equal(final.verification?.independentSession, true, "独立验收成立");
  assert.equal(final.nodes.find((n) => n.id === verify.id)?.status, "completed");
  assert.ok(final.nodes.find((n) => n.id === verify.id)?.verification?.acceptedUnitIds?.includes(unit.id));
  assert.equal(final.nodes.find((n) => n.id === verify.id)?.verification?.independent, true);
  assert.notEqual(
    final.nodes.find((n) => n.id === verify.id)?.sessionId,
    final.nodes.find((n) => n.id === unit.id)?.sessionId,
    "宿主同模型不取消不同执行实体/独立验收会话",
  );
});

test("catalog 自动选型仍要求人工 tier；显式 unit.model 优先于宿主显式选择", async () => {
  const dir = withTempDir("host-model-precedence-");
  try {
    const runner = makeRunner();
    const { engine } = makeEngine(dir.dir, runner, { modelCatalog: unmarkedCatalog() });
    await engine.init();
    const spec = { ...baseRequest().taskSpec, units: 1, independentUnits: 1 };
    const auto = await engine.startCampaign(baseRequest({
      plan: { units: [{ title: "读文件", prompt: "读 a" }], verify: true, maxFixRounds: 1 },
      taskSpec: spec,
    }));
    assert.equal(auto.ok, false, "没有宿主显式模型时 catalog 自动选型不得绕过 tier 门槛");
    assert.equal(auto.campaign.blocked.code, "plan_invalid");
    assert.match(auto.errors.join(" "), /强度未标记/);

    const explicit = await engine.startCampaign(baseRequest({
      plan: {
        model: "minimax/minimax-m4",
        units: [{ title: "读文件", prompt: "读 a", model: "moonshot/kimi-k3" }],
        verify: true, maxFixRounds: 1,
      },
      taskSpec: spec,
      hostModel: HOST_MODEL,
    }));
    assert.equal(explicit.ok, true, JSON.stringify(explicit.errors));
    assert.equal(explicit.campaign.nodes.find((n) => n.id === "u1").modelSource, "agent",
      "unit.model 显式选择保留并优先于宿主模型");
    assert.equal(explicit.campaign.nodes.find((n) => n.id === "u1").model.model, "kimi-k3");
    assert.equal(explicit.campaign.nodes.find((n) => n.kind === "verify").modelSource, "host",
      "自动验收沿用宿主显式模型");
  } finally {
    dir.cleanup();
  }
});

test("0.4 live Agent 的 model.current 是唯一权威；exec.agent 伪造的 model.current 不覆盖", async (t) => {
  const legacy = { provider: "moonshot", model: "kimi-k3" };
  const h = await makeHostHarness();
  t.after(async () => { try { await h.engine.dispose?.(); } finally { h.tmp.cleanup(); } });
  assert.deepEqual(await h.engine.resolveSessionModel(h.agent.id), HOST_MODEL,
    "必须读 live resolved.agent 的 model.current");
  const result = await h.taskTool.execute({
    action: "start", goal: "live Agent 模型选择优先于伪造直传", doneWhen: "执行与复核都用真实选择",
  }, { agent: { sessionId: h.agent.id, name: h.agent.name, model: { current: () => legacy } } });
  assert.equal(result.ok, true, JSON.stringify(result).slice(0, 1000));
  const campaign = h.engine.get(result.taskId);
  assert.deepEqual(campaign.hostModel, HOST_MODEL, "工具不读取 exec.agent.model.current，只走 live Agent");
  for (const node of campaign.nodes.filter((n) => n.kind === "unit" || n.kind === "verify")) {
    assert.equal(node.modelSource, "host");
    assert.equal(`${node.model.provider}/${node.model.model}`, HOST_MODEL_KEY);
  }
  const final = await settle(h.engine, result.taskId, { timeoutMs: 5000 });
  assert.equal(final.status, "completed");
  assert.equal(final.verification?.mode, "independent");
});

test("反例：live Agent 没有 model.current 时，exec.agent 的伪造 model.current 不算宿主证明", async (t) => {
  const legacy = { provider: "moonshot", model: "kimi-k3" };
  const h = await makeHostHarness({ includeModel: false });
  t.after(async () => { try { await h.engine.dispose?.(); } finally { h.tmp.cleanup(); } });
  assert.equal(await h.engine.resolveSessionModel(h.agent.id), null, "live Agent 无 model.current 时返回 null");
  const result = await h.taskTool.execute({
    action: "start", goal: "旧假 shape 必经零 tier 目录自动选型", doneWhen: "证明不会被当成宿主模型",
  }, { agent: { sessionId: h.agent.id, name: h.agent.name, model: { current: () => legacy } } });
  assert.equal(result.ok, false);
  assert.match(`${result.error || ""} ${(result.errors || []).join(" ")}`, /强度未标记/);
  const campaign = h.engine.get(result.taskId);
  assert.equal(campaign.hostModel ?? null, null, "旧假 shape 不写 campaign.hostModel");
  assert.equal(campaign.blocked?.code, "plan_invalid");
  assert.equal(campaign.nodes.every((n) => !n.model || n.modelSource !== "host"), true);
  assert.equal((campaign.reports || []).filter((r) => r.kind === "p0").length, 0);
  assert.equal((h.engine.duty?.list?.() || []).filter((d) => d.campaignId === campaign.id).length, 0);
});
