/**
 * actor.mjs — 与 lib/actor.js（A1 冻结形状）兼容的假 actor（测试专用）。
 *
 * 冻结形状：{ principalId, kind, origin, trust }
 *   kind  ∈ 'human' | 'agent' | 'integration'
 *   trust ∈ 'host' | 'verified' | 'unverified'
 *
 * 用法：
 *   import { panelActor, toolActor, commandActor, bodyActor } from "./helpers/actor.mjs";
 *
 *   panelActor();                  // { principalId:"owner:local", kind:"human", origin:"panel", trust:"verified" }
 *   toolActor("s1");               // { principalId:"agent:s1", kind:"agent", origin:"tool", trust:"host" }
 *   commandActor({ sessionId:"s2", name:"lead" }); // agent:s2 / agent / command / host（name 不提升为 human）
 *   bodyActor();                   // { principalId:"anonymous", kind:"agent", origin:"body", trust:"unverified" }
 *
 * 语义（冻结）：
 * - 返回对象均 Object.freeze；每次调用返回新对象，可安全用于断言 principalId 稳定性。
 * - 这些函数只构造“已被身份层归一后的结果”，不调用 lib/actor.js，也不读全局/环境变量。
 * - 具体 principalId 文案以 A1 的 lib/actor.js 为准；本文件只保证形状与信任等级语义兼容。
 * - bodyActor() 代表“REST body 自证身份被忽略后的结果”，永远不是 human/verified。
 */

export const ACTOR_KINDS = Object.freeze(["human", "agent", "integration"]);
export const TRUST_LEVELS = Object.freeze(["host", "verified", "unverified"]);
export const ACTOR_ORIGINS = Object.freeze(["panel", "tool", "command", "system", "body"]);

function freezeActor(actor) {
  if (!ACTOR_KINDS.includes(actor.kind)) throw new TypeError(`未知 actor.kind：${actor.kind}`);
  if (!TRUST_LEVELS.includes(actor.trust)) throw new TypeError(`未知 actor.trust：${actor.trust}`);
  if (typeof actor.origin !== "string" || actor.origin.length === 0) {
    throw new TypeError("actor.origin 必须是非空字符串");
  }
  if (typeof actor.principalId !== "string" || actor.principalId.length === 0) {
    throw new TypeError("actor.principalId 必须是非空字符串");
  }
  return Object.freeze({ ...actor });
}

/** 通用构造器：默认 unverified agent，避免任何“默认 human”的 fail-open。 */
export function makeActor(overrides = {}) {
  return freezeActor({
    principalId: "anonymous",
    kind: "agent",
    origin: "body",
    trust: "unverified",
    ...overrides,
  });
}

/** 面板已鉴权同源回环请求：唯一可签 human grant 的形状。 */
export function panelActor(overrides = {}) {
  return makeActor({
    principalId: "owner:local",
    kind: "human",
    origin: "panel",
    trust: "verified",
    ...overrides,
  });
}

/** 工具调用者：exec.agent 的 sessionId/id。 */
export function toolActor(id = "tool-1") {
  const principal = typeof id === "string" && id.length > 0 ? id : "tool-1";
  return makeActor({ principalId: `agent:${principal}`, kind: "agent", origin: "tool", trust: "host" });
}

/** 命令调用者：{agent} 的 sessionId/id；name 只作展示，绝不把 agent 变 human。 */
export function commandActor(agent = {}) {
  const source = typeof agent === "string" ? { sessionId: agent } : (agent || {});
  const id = source.sessionId || source.id || "unknown";
  return makeActor({ principalId: `agent:${id}`, kind: "agent", origin: "command", trust: "host" });
}

/** REST body 里的自证身份：一律降级为 unverified anonymous。 */
export function bodyActor(overrides = {}) {
  return makeActor({
    principalId: "anonymous",
    kind: "agent",
    origin: "body",
    trust: "unverified",
    ...overrides,
  });
}

/** 断言 actor 形状；不满足抛 TypeError（供 helper 自身测试或 B 层复用）。 */
export function assertActorShape(actor) {
  if (!actor || typeof actor !== "object") throw new TypeError("actor 必须是对象");
  freezeActor(actor);
  return actor;
}
