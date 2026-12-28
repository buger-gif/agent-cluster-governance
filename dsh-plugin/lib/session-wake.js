/**
 * 目标会话不在运行态时，由宿主 sessionController.prompt(queue) 唤醒并投递。
 * 仅由显式要求唤醒的调用方使用（如 peer 消息、空闲未收口负责人提醒）；普通 duty/report 投递仍保持 no_agent 语义。
 */
import { randomUUID } from "node:crypto";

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
    // 宿主契约：拒绝可能表现为 accepted:false，也可能表现为 ok:false（带 error）；两者都算失败。
    if (response?.accepted === false || response?.ok === false) {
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
