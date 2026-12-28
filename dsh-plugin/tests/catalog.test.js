import assert from "node:assert/strict";
import test from "node:test";
import {
  MODEL_ROLES,
  inferFamily,
  loadCatalog,
  profileModel,
  resolveModelChoice,
  selectModel,
} from "../lib/catalog.js";
import { normalizeModelNeed, TIER_UNMARKED_REASON } from "../lib/contracts.js";

const NEED = normalizeModelNeed({
  tier: 2,
  context: 32000,
  requiresTools: true,
}).need;

const CAP_NEED = normalizeModelNeed({
  tier: 2,
  requirements: [{ capability: "reasoning", level: 2 }],
  context: 32000,
  requiresTools: true,
}).need;

const ZERO_CAPS = {
  reasoning: 0, coding: 0, research: 0, vision: 0, formal: 0, longContext: 0, toolUse: 0,
};

function model(provider, id, tier, extra = {}) {
  const override = { ...extra };
  if (typeof tier === "number") {
    override.tier = tier;
    override.costTier = 4 - tier;
    override.latencyTier = tier;
  }
  return profileModel({
    provider,
    model: id,
    info: { context: { contextWindow: 128000 }, inputModalities: ["text"] },
    override,
  });
}

test("inferFamily: 常见 provider/model 命名（只用于同族判定，不参与强度）", () => {
  assert.equal(inferFamily("moonshot", "kimi-k3"), "moonshot");
  assert.equal(inferFamily("custom", "claude-sonnet-5"), "anthropic");
  assert.equal(inferFamily("deepseek-official", "deepseek-v4.1-flash"), "deepseek");
  assert.equal(inferFamily("openai", "gpt-6"), "openai");
  assert.equal(inferFamily("whatever", "unknown-x"), "other");
});

test("profileModel: 能力等级只来自人工覆盖 + 平台声明，tier 只来自人工标记", () => {
  const m = profileModel({
    provider: "moonshot",
    model: "kimi-k3",
    name: "Kimi K3",
    info: { context: { contextWindow: 256000 }, inputModalities: ["text", "image"] },
    override: { tier: 3, roles: ["planner", "unit"], costTier: 3, latencyTier: 2 },
  });
  assert.equal(m.tier, 3);
  assert.deepEqual(m.capabilities, {
    ...ZERO_CAPS,
    longContext: 3, // 平台声明 contextWindow
    vision: 2, // 平台声明 inputModalities includes image
  });
  assert.equal(m.roles.length, 2);
  assert.equal(m.origin, "user");
  assert.equal(m.tierEvidence.kind, "user");
  assert.ok(m.evidence.every((e) => e.items.every((i) => ["declared", "user", "unmarked"].includes(i.kind))));
  assert.equal(m.label, "moonshot/kimi-k3");
  assert.ok(MODEL_ROLES.includes("verify"));
});

test("profileModel: 无人工标记时 tier=null，不按名字/家族推断任何等级", () => {
  const m = profileModel({ provider: "unknown-vendor", model: "m1" });
  assert.equal(m.family, "other");
  assert.equal(m.tier, null);
  assert.equal(m.tierEvidence.kind, "unmarked");
  assert.equal(m.tierEvidence.note, "未手动标记强度");
  assert.equal(m.contextWindow, null);
  assert.deepEqual(m.capabilities, ZERO_CAPS, "没有声明事实就没有等级");
  assert.equal(m.costTier, 2, "未标记成本档默认中性");
  assert.equal(m.latencyTier, 2, "未标记延迟档默认中性");
  assert.ok(m.evidence.every((e) => e.items.every((i) => i.kind === "declared" || i.kind === "unmarked")));
  assert.ok(!m.evidence.some((e) => e.items.some((i) => i.kind === "heuristic")));
});

test("profileModel: 名字里的 coder/reasoner/thinking/no-tools 不再提升能力", () => {
  const names = ["deepseek-reasoner", "qwen-coder-pro", "gpt-5-thinking", "omni-no-tools", "formal-proof-lean"];
  for (const id of names) {
    const m = profileModel({ provider: "acme", model: id, info: { inputModalities: ["text"] } });
    assert.deepEqual(m.capabilities, ZERO_CAPS, `${id} 不应因名字获得能力等级`);
    assert.equal(m.tier, null, `${id} 不应因名字获得强度`);
  }
  const marked = profileModel({
    provider: "acme",
    model: "qwen-coder-pro",
    info: { inputModalities: ["text"] },
    override: { tier: 2 },
  });
  assert.deepEqual(marked.capabilities, ZERO_CAPS, "人工 tier 也不再派生单能力等级");
  assert.equal(marked.tier, 2);
});

test("profileModel: override.capabilities 是唯一的人工单能力来源", () => {
  const m = profileModel({
    provider: "acme",
    model: "flash-mini",
    override: { tier: 2, capabilities: { reasoning: 3, vision: 0 } },
  });
  assert.equal(m.capabilities.reasoning, 3);
  assert.equal(m.capabilities.vision, 0);
  assert.equal(m.capabilities.coding, 0);
  assert.ok(m.evidence
    .find((e) => e.capability === "reasoning").items
    .some((i) => i.kind === "user"));
});

test("loadCatalog: 读 listProviders/listModels/resolveModelInfo，运行期人工覆盖优先", async () => {
  const llm = {
    listProviders: async () => [{ id: "deepseek-official" }, { id: "disabled-provider", disabled: true }],
    listModels: async () => ({ models: [{ id: "deepseek-v4.1-flash", name: "DeepSeek V4.1 Flash" }] }),
    resolveModelInfo: async () => ({
      context: { contextWindow: 748576 },
      defaultMaxTokens: 8192,
      inputModalities: ["text"],
      reasoning: { efforts: ["low", "medium", "high", "max"], defaultEffort: "max" },
    }),
  };
  const loaded = await loadCatalog(
    llm,
    { modelPriors: [{ match: "deepseek", tier: 2 }, { match: "moonshot/", tier: 3 }] },
    { models: { "deepseek-official/deepseek-v4.1-flash": { tier: 2, roles: ["planner", "unit"] } } },
  );
  assert.equal(loaded.models.length, 1);
  const m = loaded.models[0];
  assert.equal(m.provider, "deepseek-official");
  assert.equal(m.tier, 2);
  assert.deepEqual(m.roles, ["planner", "unit"]);
  assert.equal(m.origin, "user");
  assert.equal(m.capabilities.reasoning, 2, "reasoning 2 来自平台声明的 efforts 数量");
  assert.equal(m.capabilities.longContext, 3);
  assert.equal(m.contextWindow, 748576);
  assert.ok(loaded.sources.some((s) => s.includes("listProviders")));
  assert.equal(loaded.errors.length, 0);
});

test("loadCatalog: 没有 llm 服务时用 config.modelCatalog 兜底并报可解释降级", async () => {
  const loaded = await loadCatalog(null, { modelCatalog: [{ provider: "moonshot", model: "kimi-k3", tier: 3 }] });
  assert.equal(loaded.models.length, 1);
  assert.equal(loaded.models[0].tier, 3, "配置里显式写死的 tier 算人工声明，不是名字推断");
  assert.ok(loaded.errors.some((e) => e.includes("llm service unavailable")));
});

test("selectModel: 硬条件过滤 + 角色限制 + tier 参与排序", () => {
  const high = model("moonshot", "kimi-k3", 3);
  const low = model("deepseek-official", "deepseek-v4.1-flash", 2);
  const picked = selectModel([low, high], NEED, { policy: "balanced" });
  assert.equal(picked.model.tier, 3);
  assert.ok(picked.reasons.some((r) => r.includes("策略")));
  assert.ok(picked.reasons.some((r) => r.includes("人工强度 tier 3")));
  assert.equal(picked.rejected.length, 0);

  const restricted = selectModel([high], NEED, { role: "verify" });
  const withRoles = selectModel([model("moonshot", "kimi-k3", 3, { roles: ["unit"] })], NEED, { role: "verify" });
  assert.equal(restricted.model.tier, 3);
  assert.equal(withRoles.model, null);
  assert.ok(withRoles.rejected[0].reasons[0].includes("人工限定角色"));

  const excluded = selectModel([high, low], NEED, { excludeFamilies: ["moonshot"] });
  assert.equal(excluded.model.tier, 2);

  const none = selectModel([], NEED);
  assert.equal(none.model, null);
  assert.ok(none.reasons[0].includes("硬条件"));
});

test("selectModel: 未手动标记强度的模型不参与自动选型（显式指定仍允许）", () => {
  const unmarked = model("acme", "mystery-model", null);
  assert.equal(unmarked.tier, null);
  const picked = selectModel([unmarked], NEED);
  assert.equal(picked.model, null);
  const reasons = picked.rejected.flatMap((r) => r.reasons).join("；");
  assert.ok(reasons.includes(TIER_UNMARKED_REASON), reasons);
  assert.ok(reasons.includes("强度未标记"), "口径里要有人类能搜到的关键词");
  assert.match(TIER_UNMARKED_REASON, /「集群治理」面板的「资源 → 模型强度」/, "口径必须指向具体可操作入口");

  const explicit = resolveModelChoice([unmarked], "acme/mystery-model", "unit");
  assert.equal(explicit.ok, true, "显式 plan.model / unit.model 不受强度标记限制");
  assert.equal(explicit.model.tier, null);
});

test("selectModel: tier 低于门槛的模型只被拒，不被静默降级", () => {
  const weak = model("acme", "weak", 1);
  const picked = selectModel([weak], NEED);
  assert.equal(picked.model, null);
  const reasons = picked.rejected.flatMap((r) => r.reasons).join("；");
  assert.ok(reasons.includes("强度 1 < 要求 2"), reasons);
});

test("selectModel: 显式 capability 需求仍按等级硬过滤", () => {
  const weak = model("acme", "weak-reasoner", 2, { capabilities: { reasoning: 1 } });
  const rejected = selectModel([weak], CAP_NEED);
  assert.equal(rejected.model, null);
  assert.ok(rejected.rejected.flatMap((r) => r.reasons).join("；").includes("reasoning 1 < required 2"));
  const strong = model("acme", "strong-reasoner", 2, { capabilities: { reasoning: 3 } });
  assert.equal(selectModel([strong], CAP_NEED).model.model, "strong-reasoner");
});

test("selectModel: 人工停用的模型不参与选型（无额度/不可用时 fail-closed）", () => {
  const disabled = model("provider-a", "deepseek-flash", 3, { available: false });
  assert.equal(disabled.available, false);
  const picked = selectModel([disabled], NEED);
  assert.equal(picked.model, null);
  assert.ok(picked.rejected.some((entry) => entry.reasons.includes("unavailable")));
});

test("selectModel: 不合格集给出逐条理由（不猜）", () => {
  const tiny = profileModel({
    provider: "x",
    model: "tiny",
    info: { context: { contextWindow: 8000 }, inputModalities: ["text"] },
    override: { tier: 1 },
  });
  const rejected = selectModel([tiny], NEED);
  assert.equal(rejected.model, null);
  const reasons = rejected.rejected.flatMap((r) => r.reasons).join("；");
  assert.ok(reasons.includes("context"));
  assert.ok(reasons.includes("强度 1 < 要求 2"));
});
