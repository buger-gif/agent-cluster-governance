/** 目标会话不在运行态时，由宿主 sessionController.prompt(queue) 唤醒并投递（仅显式要求唤醒的调用方使用）。 */
import { randomUUID } from "node:crypto";
/** 宿主 sessionController.prompt 回执判定：拒绝可能表现为 accepted:false、ok:false（带 error）或 delivered:false，均算未送达。 */
export function promptDeliveryRejected(response) {
  return Boolean(response && (response.accepted === false || response.ok === false || response.delivered === false));
}
export async function wakeSessionWithPrompt(engine, sessionId, text) {
  let sessionController = null;
  try {
    sessionController = engine?.ctx?.get?.("sessionController") || null;
  } catch {
    sessionController = null;
  }
  if (!sessionController || typeof sessionController.prompt !== "function") {
    return { delivered: false, reason: "no_agent" };
  }
  try {
    const response = await sessionController.prompt({
      sessionId,
      requestId: randomUUID(),
      content: [{ type: "text", text: String(text ?? "") }],
      mode: "queue",
    }, new AbortController().signal);
    if (promptDeliveryRejected(response)) {
      return {
        delivered: false,
        reason: "wake_rejected",
        ...(response?.error ? { error: String(response.error).slice(0, 200) } : {}),
      };
    }
    return { delivered: true, via: "sessionController.queue" };
  } catch (error) {
    const message = String(error?.message || error).slice(0, 200);
    engine?.logger?.(`wake failed: session ${sessionId} ${message}`);
    return { delivered: false, reason: "wake_failed", error: message };
  }
}
