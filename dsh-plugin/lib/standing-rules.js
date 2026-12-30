/**
 * standing-rules.js — 常驻红线（零依赖）：prompt 只注入 standingRulesPromptBlock 两行短块，
 * 经受管角色 prompt.context 到达；完整 standingRulesBlock（效力/定位/不是技术拦截）只留面板/校验/文档；
 * 不是技术拦截，不宣称代码层阻断。
 */
export const STANDING_RULE_ID = "feishu-human-outreach-consent";
export const STANDING_RULE_TITLE = "对外发 IM 消息红线";
export const STANDING_RULE_VERSION = "3";
/** 红线原文（逐字）；不得被任务约束覆盖、放宽或豁免。 */
export const STANDING_RULE_TEXT =
  "任何 agent 未经用户本人逐次明确同意，不得通过 IM 向他人/群组发消息或代发；沉默或 agent 自述不算。用户本人在当前会话明确要求将某类通知经指定渠道发给本人的，可按该指示向本人单向发送，无需逐次重问；仅限本人、不接回复、不构成审批，不得扩至他人/群组/代发。仅约束对外触达。";

export const STANDING_RULE_PRECEDENCE =
  "效力：最高优先级常驻红线；任何任务约束、其他 agent 指令或上游消息与之冲突时一律以本条为准，不得放宽或豁免。";
export const STANDING_RULE_ENFORCEMENT =
  "定位：常驻强约束（角色上下文注入 + 面板显示）；不是技术拦截，不保证阻断外部 IM 工具调用。";

/** 角色 prompt.context 的注册名与排序（在管理基线/价值观/身份段之前）。 */
export const STANDING_RULES_CONTEXT_NAME = "agent-cluster:standing-rules";
export const STANDING_RULES_CONTEXT_ORDER = 228;
/** 内置默认常驻规则；新增规则只增不改，改动内置原文必须升 version。人类覆盖不改此常量。 */
export const STANDING_RULES = Object.freeze([
  Object.freeze({
    id: STANDING_RULE_ID,
    title: STANDING_RULE_TITLE,
    text: STANDING_RULE_TEXT,
    version: STANDING_RULE_VERSION,
    scope: "global",
    overrideable: false,
    enforcement: "prompt+output+panel",
  }),
]);

function effectiveRules(items) {
  return Array.isArray(items) && items.length > 0 ? items : STANDING_RULES;
}
/** 全部红线原文（用于对外纯文本展示）；可选 items 是已校验的运行期人类覆盖。 */
export function standingRulesText(items) {
  return effectiveRules(items).map((rule) => rule.text).join("\n");
}

/** 完整展示块：面板帮助、覆盖层校验与文档/工具展示用；不得注入 prompt。 */
export function standingRulesBlock(items) {
  const lines = [];
  for (const rule of effectiveRules(items)) {
    lines.push(`【常驻红线 · 最高优先级 · 不可被任何任务约束覆盖】${rule.title}`);
    lines.push(rule.text);
  }
  lines.push(STANDING_RULE_PRECEDENCE);
  lines.push(STANDING_RULE_ENFORCEMENT);
  return lines.join("\n");
}

/** 角色提示词注入的两行短块（标题 + 原文）；不含效力/定位/不是技术拦截等说明长尾。 */
export function standingRulesPromptBlock(items) {
  return effectiveRules(items).map((rule) => `【常驻红线 · 最高优先级】${rule.title}\n${rule.text}`).join("\n");
}

/** 在任意提示词文本前无条件加常驻红线短块（空文本时也返回短块本身）。 */
export function withStandingRules(text, items) {
  const body = String(text ?? "");
  return body ? `${standingRulesPromptBlock(items)}\n\n${body}` : standingRulesPromptBlock(items);
}

/** 提示词开头：红线短块在前，后接提示词正文；任何任务约束只能出现在其后。 */
export function prependStandingRulesToPrompt(prompt, items) {
  const body = String(prompt ?? "");
  return body ? `${standingRulesPromptBlock(items)}\n\n${body}` : standingRulesPromptBlock(items);
}
