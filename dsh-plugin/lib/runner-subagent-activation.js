/**
 * runner-subagent-activation.js — DSH 0.4 子代理激活与 resolveAgent 结果解包。
 * 0.4 SubagentProvider/startActivation 为平铺 spec，无 request 包装、无激活前权限字段。
 */

const SUBAGENT_AGENT_OPTION_KEYS = Object.freeze(["provider", "model", "reasoningEffort", "maxTokens"]);

/**
 * 归一化 sessionController.resolveAgent 返回：`{ agent } | { error }`。
 * 只有确实带 agent 且不带 error 的结果才算成功，其余返回 null 交给原错误路径。
 */
export function agentFromResolvedResult(resolved) {
  if (!resolved || typeof resolved !== "object" || "error" in resolved) return null;
  return resolved.agent && typeof resolved.agent === "object" ? resolved.agent : null;
}

/**
 * 构造 DSH 0.4 的平铺 SubagentActivationSpec：
 * `{ provider, label, prompt, parent, signal, delivery, agentOptions? }`。
 * agentOptions 只放合法 AgentOptions 键（provider/model/reasoningEffort/maxTokens）；
 * parent 必须是 agents 服务里的 live Agent。
 */
export function buildSubagentActivationSpec({
  provider,
  label,
  prompt,
  parent,
  signal,
  delivery = "caller",
  model = null,
  childId = null,
} = {}) {
  const agentOptions = {};
  for (const key of SUBAGENT_AGENT_OPTION_KEYS) {
    const value = model && typeof model === "object" ? model[key] : undefined;
    if (value === undefined || value === null) continue;
    if (typeof value === "string" && !value.trim()) continue;
    agentOptions[key] = value;
  }
  return {
    provider,
    label,
    ...(childId ? { childId } : {}),
    delivery,
    signal,
    prompt,
    parent,
    ...(Object.keys(agentOptions).length > 0 ? { agentOptions } : {}),
  };
}

/** 0.4 唯一激活路径：只调用一次 subagents.startActivation(flatSpec)，业务错误原样抛出、不重试。 */
export async function startSubagentActivation(service, spec) {
  if (!service || typeof service.startActivation !== "function") {
    throw new Error("subagents.startActivation unavailable");
  }
  return service.startActivation(spec);
}
