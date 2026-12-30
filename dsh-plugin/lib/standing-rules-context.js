/**
 * standing-rules-context.js — 常驻红线 prompt.context 的注册与安全降级。
 * 供 role-surface（受管角色）与 project-owner-goal-surface（旧 Owner 补装路径）共用；
 * 只注册两行 prompt 短块，不把完整展示块灌进 prompt，不生成新提示词文本。
 */
import {
  STANDING_RULES_CONTEXT_NAME,
  STANDING_RULES_CONTEXT_ORDER,
  standingRulesPromptBlock,
} from "./standing-rules.js";

function readPromptBlock(readStandingRules) {
  let items;
  try {
    items = typeof readStandingRules === "function" ? readStandingRules() : undefined;
  } catch {
    items = undefined;
  }
  return standingRulesPromptBlock(items);
}

/** 角色画像安装：注册 required 红线 context；strict 抛错，否则记 softIssue，调用方决定成败。 */
export function addStandingRulesContextForProfile({ systemPrompt, managed, readStandingRules, strict, batch, softIssues }) {
  if (!managed || !systemPrompt || typeof systemPrompt.context !== "function") return;
  try {
    const dispose = systemPrompt.context({
      name: STANDING_RULES_CONTEXT_NAME,
      order: STANDING_RULES_CONTEXT_ORDER,
      required: true,
      interpolate: false,
      text: () => readPromptBlock(readStandingRules),
    });
    if (typeof dispose === "function") batch.push(dispose);
  } catch (error) {
    if (strict) throw error;
    softIssues.push(`standing_rules_context_skipped:${String(error?.message || error || "unknown").slice(0, 240)}`);
  }
}

/** 安装常驻红线 context（旧 Owner 路径与独立使用）；返回 receipt 并登记 disposer。 */
export function installStandingRulesContext(systemPrompt, remember = () => {}, { standingRulesText = () => standingRulesPromptBlock() } = {}) {
  const base = {
    applied: false,
    context: STANDING_RULES_CONTEXT_NAME,
    order: STANDING_RULES_CONTEXT_ORDER,
    dynamic: true,
  };
  if (!systemPrompt || typeof systemPrompt.context !== "function") {
    return { ...base, ok: false, reason: "system_prompt_unavailable" };
  }
  try {
    const disposer = systemPrompt.context({
      name: STANDING_RULES_CONTEXT_NAME,
      order: STANDING_RULES_CONTEXT_ORDER,
      text: () => {
        let text = "";
        try {
          text = typeof standingRulesText === "function" ? standingRulesText() : standingRulesText;
        } catch {
          text = "";
        }
        return typeof text === "string" && text.trim() ? text : standingRulesPromptBlock();
      },
      interpolate: false,
      required: true,
    });
    if (typeof disposer !== "function") {
      return { ...base, ok: false, reason: "guidance_unregister_unavailable" };
    }
    remember(disposer);
    return { ...base, ok: true, applied: true, reason: null };
  } catch (error) {
    const message = String(error?.message || error);
    if (message.includes(`prompt context "${STANDING_RULES_CONTEXT_NAME}" is already registered in this scope`)) {
      return { ...base, ok: true, applied: true, reason: null, adopted: true };
    }
    return {
      ...base,
      ok: false,
      reason: "guidance_register_failed",
      error: message.slice(0, 200),
    };
  }
}

/** 从活 agent 的 agent 作用域 systemPrompt 解析后安装（兼容 ctx.get 与直接属性两种宿主形态）。 */
export function installStandingRulesContextForAgent(agent, remember = () => {}, options = {}) {
  let prompt;
  try {
    prompt = agent?.ctx?.get?.("systemPrompt") || agent?.ctx?.systemPrompt || undefined;
  } catch {
    prompt = undefined;
  }
  return installStandingRulesContext(prompt, remember, options);
}

/** 旧 surface 收养补装：缺价值观或红线 guidance 时现读补装；失败返回可缓存/可日志的 failed receipt。 */
export function repairAdoptedOwnerPromptContexts(agent, shared, { valuesText, standingRulesText, installValues }) {
  const push = (disposer) => {
    if (!Array.isArray(shared.disposers)) shared.disposers = [];
    shared.disposers.push(disposer);
  };
  if (!shared.receipt.valuesGuidance || shared.receipt.valuesGuidance.ok !== true) {
    const valuesGuidance = installValues(agent, push, { valuesText, legacyOwnerGuidance: true });
    if (!valuesGuidance.ok) {
      return {
        ok: false,
        reason: "values_baseline_unavailable",
        error: valuesGuidance.error || valuesGuidance.reason || "unknown",
        failed: { ...shared.receipt, ok: false, installed: false, reason: "values_baseline_unavailable", valuesGuidance },
      };
    }
    shared.receipt.valuesGuidance = valuesGuidance;
  }
  if (!shared.receipt.standingRulesGuidance || shared.receipt.standingRulesGuidance.ok !== true) {
    const standingRulesGuidance = installStandingRulesContextForAgent(agent, push, { standingRulesText });
    if (!standingRulesGuidance.ok) {
      return {
        ok: false,
        reason: "standing_rules_baseline_unavailable",
        error: standingRulesGuidance.error || standingRulesGuidance.reason || "unknown",
        failed: { ...shared.receipt, ok: false, installed: false, reason: "standing_rules_baseline_unavailable", standingRulesGuidance },
      };
    }
    shared.receipt.standingRulesGuidance = standingRulesGuidance;
  }
  return { ok: true };
}

/** 按 engine 覆盖层现读红线 prompt 短块（旧 Owner 补装路径用）。 */
export function standingRulesPromptTextForEngine(engine) {
  return () => {
    try {
      if (engine && typeof engine.standingRulesItemsForPrompt === "function") {
        const items = engine.standingRulesItemsForPrompt();
        return standingRulesPromptBlock(Array.isArray(items) && items.length ? items : undefined);
      }
      if (engine && typeof engine.standingRulesState === "function") {
        const snapshot = engine.standingRulesState();
        return standingRulesPromptBlock(snapshot && snapshot.source === "custom" ? snapshot.items : undefined);
      }
    } catch {
      // 覆盖层不可读时回退内置默认红线短块。
    }
    return standingRulesPromptBlock();
  };
}
