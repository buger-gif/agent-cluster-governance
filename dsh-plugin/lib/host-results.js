/**
 * host-results.js — DSH 0.4 宿主结果的统一解包。
 * sessionController.resolveAgent 返回 `{ agent } | { error }`；`{ error }` 不得当 Agent 使用。
 */

/** 只接受带 agent 且无 error 的解析结果，其余返回 null。 */
export function resolvedAgentOf(result) {
  return result && typeof result === "object" && !("error" in result) ? (result.agent || null) : null;
}

/** 归一 resolveAgent 结果的会话头：区分 error 与 header_missing，供首会话根身份取证使用。 */
export function resolveAgentHeader(result) {
  const agent = resolvedAgentOf(result);
  const header = agent?.session?.header;
  return {
    error: !result || typeof result !== "object" || "error" in result,
    header: header && typeof header === "object" && !Array.isArray(header) ? header : null,
  };
}
