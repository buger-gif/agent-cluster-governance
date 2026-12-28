/**
 * catalog.js — 模型目录与人工强度（方案 §6：按模型真实能力分工）。
 *
 * 平台只暴露目录（provider/model/name/inputModalities）和 resolveModelInfo 的
 * contextWindow / reasoning 档位。**强弱/能力等级只能由人类手动标注**：本模块
 * 不再按模型名字、家族或启发式推断任何等级。唯一的两个来源是：
 *   1) 人工覆盖（models.json 的 tier 1–3 与 override.capabilities[cap]）；
 *   2) 平台声明事实（contextWindow、inputModalities、reasoning.efforts 数量）。
 * 每条结论都带 evidence 来源标签，面板把结论和依据一起显示，避免把猜测说成事实。
 * 未在面板手动标记 tier 的模型不参与自动选型（selectModel 直接拒绝）；显式
 * plan.model / unit.model 仍可直接指定（显式即允许）。
 */
import { CAPABILITIES, clampLevel, modelEligible, TIER_UNMARKED_REASON } from "./contracts.js";

/** 节点角色：哪些活儿可以交给这个模型（人工在 UI 里配）。 */
export const MODEL_ROLES = ["planner", "unit", "integrate", "verify", "audit"];

/** 同族判定只用于「验收会话与被验节点是否同族」的独立性检查，不参与强度/能力等级。 */
export function inferFamily(provider, modelId, name) {
  const text = `${provider} ${modelId} ${name || ""}`.toLowerCase();
  if (/claude|anthropic|sonnet|opus|haiku/.test(text)) return "anthropic";
  if (/gpt|openai|chatgpt|\bo[1-9]\b/.test(text)) return "openai";
  if (/deepseek/.test(text)) return "deepseek";
  if (/gemini|google/.test(text)) return "google";
  if (/glm|zhipu|chatglm/.test(text)) return "zhipu";
  if (/qwen|tongyi|alibaba/.test(text)) return "qwen";
  if (/kimi|moonshot/.test(text)) return "moonshot";
  if (/claude/.test(String(provider).toLowerCase())) return "anthropic";
  return "other";
}

function levelsFromContext(contextWindow) {
  if (!contextWindow) return { level: 0, evidence: "contextWindow 未声明" };
  if (contextWindow >= 256000) return { level: 3, evidence: `contextWindow ${contextWindow}` };
  if (contextWindow >= 128000) return { level: 2, evidence: `contextWindow ${contextWindow}` };
  return { level: 1, evidence: `contextWindow ${contextWindow}` };
}

/**
 * 生成一个模型的能力画像：强弱只看人工 tier，单能力只看人工覆盖 + 平台声明事实。
 * @param {{provider: string, model: string, name?: string, info?: object, override?: object}} input
 */
export function profileModel(input) {
  const provider = String(input.provider || "");
  const modelId = String(input.model || "");
  const name = input.name || modelId;
  const info = input.info || {};
  const override = input.override || {};
  const tier = typeof override.tier === "number" && override.tier >= 1 && override.tier <= 3
    ? Math.round(override.tier)
    : null;
  const family = override.family || inferFamily(provider, modelId, name);
  const capabilities = {};
  const evidence = [];

  for (const capability of CAPABILITIES) {
    let value = 0;
    const items = [];
    if (capability === "longContext") {
      const fromContext = levelsFromContext(info.context?.contextWindow);
      value = fromContext.level;
      items.push({ kind: "declared", note: fromContext.evidence });
    }
    if (capability === "vision") {
      const modalities = Array.isArray(info.inputModalities) ? info.inputModalities : [];
      if (modalities.includes("image")) {
        value = 2;
        items.push({ kind: "declared", note: "inputModalities includes image" });
      } else if (modalities.length > 0) {
        value = 0;
        items.push({ kind: "declared", note: "inputModalities has no image" });
      }
    }
    if (capability === "reasoning") {
      const efforts = Array.isArray(info.reasoning?.efforts) ? info.reasoning.efforts : [];
      if (efforts.length >= 2) {
        value = 2;
        items.push({ kind: "declared", note: `${efforts.length} reasoning efforts` });
      }
    }
    if (override.capabilities && typeof override.capabilities[capability] === "number") {
      value = clampLevel(override.capabilities[capability]);
      items.push({ kind: "user", note: `人工标记能力 ${value}` });
    }
    if (!items.length) items.push({ kind: "unmarked", note: "未标记（无人工覆盖/平台声明）" });
    capabilities[capability] = clampLevel(value);
    evidence.push({ capability, level: capabilities[capability], items });
  }

  const costTier = typeof override.costTier === "number" ? clampLevel(override.costTier) : 2;
  const latencyTier = typeof override.latencyTier === "number" ? clampLevel(override.latencyTier) : 2;
  const contextWindow = typeof override.contextWindow === "number"
    ? override.contextWindow
    : (info.context?.contextWindow ?? null);

  const tierEvidence = tier != null
    ? { kind: "user", note: `人工标记强度 tier ${tier}` }
    : { kind: "unmarked", note: "未手动标记强度" };

  return {
    provider,
    model: modelId,
    name,
    family,
    label: `${provider}/${modelId}`,
    contextWindow,
    maxTokens: info.defaultMaxTokens ?? null,
    inputModalities: Array.isArray(info.inputModalities) ? info.inputModalities : [],
    reasoning: info.reasoning ?? null,
    capabilities,
    tier,
    tierEvidence,
    roles: Array.isArray(override.roles) && override.roles.length
      ? override.roles.filter((r) => MODEL_ROLES.includes(r) || r === "all")
      : null,
    origin: override.origin || (tier != null ? "user" : (input.sources?.length ? "platform" : "config")),
    costTier,
    latencyTier,
    available: override.available !== false,
    dataAllowed: override.dataAllowed !== false,
    toolAllowed: override.toolAllowed !== false,
    maxParallel: typeof override.maxParallel === "number" ? override.maxParallel : null,
    evidence,
    sources: input.sources || [],
  };
}

function normalizeProviderEntries(list) {
  const out = [];
  for (const item of Array.isArray(list) ? list : []) {
    if (typeof item === "string") out.push({ id: item });
    else if (item && typeof item === "object") {
      const id = item.id || item.provider || item.name;
      if (id) out.push({ id: String(id), disabled: item.disabled === true });
    }
  }
  return out;
}

function normalizeModelEntries(list) {
  const out = [];
  for (const item of Array.isArray(list) ? list : (list?.models || [])) {
    if (typeof item === "string") out.push({ id: item });
    else if (item && typeof item === "object") {
      const id = item.id || item.model || item.name;
      if (id) out.push({ id: String(id), name: item.name || item.displayName || String(id) });
    }
  }
  return out;
}

/** 读取 DSH 现有模型配置与目录；平台缺哪个接口就少哪个来源，不阻塞。 */
export async function loadCatalog(llm, config = {}, runtimeOverrides = null) {
  const models = [];
  const sources = [];
  const errors = [];
  const overrides = Array.isArray(config.modelPriors) ? config.modelPriors : [];
  const userModels = runtimeOverrides && typeof runtimeOverrides.models === "object" && runtimeOverrides.models
    ? runtimeOverrides.models
    : {};

  const overrideFor = (provider, model) => {
    const text = `${provider}/${model}`;
    let base = null;
    for (const item of overrides) {
      if (!item || !item.match) continue;
      const pattern = String(item.match);
      if (text === pattern || (item.regex && new RegExp(pattern).test(text)) || text.startsWith(pattern)) {
        base = item;
        break;
      }
    }
    const user = userModels[text];
    if (base || user) {
      return {
        ...(base || {}),
        ...(user || {}),
        capabilities: { ...(base?.capabilities || {}), ...(user?.capabilities || {}) },
        origin: user ? "user" : "config",
      };
    }
    return null;
  };

  if (llm && typeof llm.listProviders === "function") {
    try {
      const providers = normalizeProviderEntries(await llm.listProviders());
      sources.push(`listProviders ${providers.length}`);
      for (const provider of providers) {
        if (provider.disabled) continue;
        let listed = [];
        if (typeof llm.listModels === "function") {
          try {
            listed = normalizeModelEntries(await llm.listModels(provider.id));
          } catch (e) {
            errors.push(`listModels(${provider.id}): ${String(e?.message || e).slice(0, 120)}`);
            continue;
          }
        }
        sources.push(`listModels(${provider.id}) ${listed.length}`);
        for (const entry of listed) {
          let info = {};
          if (typeof llm.resolveModelInfo === "function") {
            try {
              info = (await llm.resolveModelInfo(provider.id, entry.id)) || {};
              sources.push(`resolveModelInfo(${provider.id}/${entry.id})`);
            } catch (e) {
              errors.push(`resolveModelInfo(${provider.id}/${entry.id}): ${String(e?.message || e).slice(0, 120)}`);
            }
          }
          const override = overrideFor(provider.id, entry.id);
          models.push(profileModel({
            provider: provider.id,
            model: entry.id,
            name: entry.name,
            info,
            override,
          }));
        }
      }
    } catch (e) {
      errors.push(`listProviders: ${String(e?.message || e).slice(0, 160)}`);
    }
  } else {
    errors.push("llm service unavailable; using configured catalog only");
  }

  // 用户显式声明的模型（平台没有模型目录或要补能力时用）。
  for (const item of Array.isArray(config.modelCatalog) ? config.modelCatalog : []) {
    if (!item || !item.provider || !item.model) continue;
    if (models.some((m) => m.provider === item.provider && m.model === item.model)) continue;
    models.push(profileModel({ ...item, override: item }));
    sources.push(`config modelCatalog ${item.provider}/${item.model}`);
  }

  const deduped = [];
  const seen = new Set();
  for (const model of models) {
    const key = `${model.provider}/${model.model}`;
    if (seen.has(key)) continue;
    seen.add(key);
    deduped.push(model);
  }
  return { models: deduped, sources, errors, refreshedAt: Date.now() };
}

function qualityScore(model, need) {
  let quality = 0;
  for (const req of need.requirements || []) {
    const level = model.capabilities?.[req.capability] ?? 0;
    quality += level * (1 + req.level * 0.5);
  }
  if ((need.requirements || []).length === 0) {
    quality = (model.capabilities?.reasoning ?? 0) + (model.capabilities?.toolUse ?? 0);
  }
  quality += Math.min(3, model.contextWindow ? Math.log10(model.contextWindow) - 4 : 0);
  return quality;
}

function scoreModel(model, need, policy) {
  const quality = qualityScore(model, need) + (model.tier ? model.tier * 0.6 : 0);
  const cost = typeof model.costTier === "number" ? model.costTier : 2;
  const latency = typeof model.latencyTier === "number" ? model.latencyTier : 2;
  if (policy === "quality-first") return quality * 1.4 - cost * 0.25 - latency * 0.1;
  if (policy === "cost-first") return quality * 0.7 - cost * 0.9 - latency * 0.2;
  return quality - cost * 0.45 - latency * 0.15;
}

/**
 * ChooseModel（方案 §6）：先硬过滤，再在合格集里按策略排序。
 * 未手动标记强度（tier 为空）的模型一律不参与自动选型；显式指定走 resolveModelChoice。
 * 返回选中的模型 + 逐条理由 + 被排除的候选，供账本与面板展示。
 */
export function selectModel(catalog, need, options = {}) {
  const policy = options.policy || "balanced";
  const excludedFamilies = new Set(options.excludeFamilies || []);
  const excludedModels = new Set((options.excludeModels || []).map((m) => `${m.provider}/${m.model}`));
  const role = options.role || null;
  const candidates = [];
  const rejected = [];

  for (const model of catalog) {
    const key = `${model.provider}/${model.model}`;
    if (!model.available) {
      rejected.push({ model: key, reasons: ["unavailable"] });
      continue;
    }
    if (excludedModels.has(key) || excludedFamilies.has(model.family)) {
      rejected.push({ model: key, reasons: ["excluded by independence/policy"] });
      continue;
    }
    if (model.tier == null) {
      rejected.push({ model: key, reasons: [TIER_UNMARKED_REASON] });
      continue;
    }
    if (role && Array.isArray(model.roles) && !model.roles.includes("all") && !model.roles.includes(role)) {
      rejected.push({ model: key, reasons: [`人工限定角色不含 ${role}（roles: ${model.roles.join(",")}）`] });
      continue;
    }
    const eligible = modelEligible(model, need);
    if (!eligible.ok) {
      rejected.push({ model: key, reasons: eligible.reasons });
      continue;
    }
    candidates.push({ model, score: scoreModel(model, need, policy) });
  }

  candidates.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    const costA = a.model.costTier ?? 2;
    const costB = b.model.costTier ?? 2;
    if (costA !== costB) return costA - costB;
    return `${a.model.provider}/${a.model.model}`.localeCompare(`${b.model.provider}/${b.model.model}`);
  });

  if (!candidates.length) {
    return {
      model: null,
      rejected,
      reasons: ["没有满足 TaskSpec 硬条件的模型"],
      policy,
    };
  }
  const best = candidates[0].model;
  const reasons = [
    `满足全部硬条件（上下文 ${best.contextWindow ?? "未知"}、工具 ${best.toolAllowed ? "可用" : "不可用"}）`,
    ...(need.requirements || []).map((req) => `${req.capability} ${best.capabilities?.[req.capability] ?? 0} ≥ ${req.level}`),
    `人工强度 tier ${best.tier}`,
    `策略 ${policy}：质量分 ${candidates[0].score.toFixed(2)}，成本档 ${best.costTier ?? "?"}，延迟档 ${best.latencyTier ?? "?"}`,
    `备选 ${candidates.length - 1} 个（共 ${catalog.length} 个模型，${rejected.length} 个被硬条件排除）`,
  ];
  return { model: best, score: candidates[0].score, rejected, reasons, policy };
}

/**
 * Agent 显式指定的模型（plan.model / unit.model）的准入校验：
 * 解析 provider/model（字符串 "provider/model" 或 {provider, model}）→ 必须在目录中、
 * 未被标记不可用、人工限定角色允许。不做打分、不做替换：不通过由调用方 fail-closed。
 * 未指定（null/undefined/空串）返回 { provided: false }，调用方走 catalog 打分兜底。
 */
export function resolveModelChoice(catalog, raw, role = "unit") {
  if (raw === undefined || raw === null) return { provided: false, ok: false, model: null, error: null };
  if (typeof raw === "string" && raw.trim() === "") {
    return { provided: false, ok: false, model: null, error: null };
  }
  let provider = "";
  let modelId = "";
  if (typeof raw === "string") {
    const text = raw.trim();
    const slash = text.indexOf("/");
    if (slash > 0 && slash < text.length - 1) {
      provider = text.slice(0, slash).trim();
      modelId = text.slice(slash + 1).trim();
    }
  } else if (typeof raw === "object" && !Array.isArray(raw)) {
    if (typeof raw.provider === "string" && typeof raw.model === "string") {
      provider = raw.provider.trim();
      modelId = raw.model.trim();
    }
  }
  if (!provider || !modelId) {
    return {
      provided: true,
      ok: false,
      model: null,
      error: `模型不可用：无法解析 ${JSON.stringify(raw)}（需要 "provider/model" 或 {provider, model}）`,
    };
  }
  const key = `${provider}/${modelId}`;
  const list = Array.isArray(catalog) ? catalog : (Array.isArray(catalog?.models) ? catalog.models : []);
  const found = list.find(
    (item) => item && item.provider === provider && item.model === modelId,
  );
  if (!found) {
    return { provided: true, ok: false, model: null, error: `模型不可用：${key} 不在本机模型目录中` };
  }
  if (!found.available) {
    return { provided: true, ok: false, model: null, error: `模型不可用：${key} 已被标记为不可用` };
  }
  if (role && Array.isArray(found.roles) && !found.roles.includes("all") && !found.roles.includes(role)) {
    return {
      provided: true,
      ok: false,
      model: null,
      error: `模型不可用：${key} 人工限定角色不含 ${role}（roles: ${found.roles.join(",")}）`,
    };
  }
  return { provided: true, ok: true, model: found, error: null };
}

/** 面板用：把模型能力与证据摊平成一份可读摘要。 */
export function describeModel(model) {
  return {
    label: model.label,
    name: model.name,
    family: model.family,
    tier: model.tier,
    roles: model.roles,
    origin: model.origin,
    contextWindow: model.contextWindow,
    capabilities: model.capabilities,
    costTier: model.costTier,
    latencyTier: model.latencyTier,
    evidence: model.evidence,
  };
}
