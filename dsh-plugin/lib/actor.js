/**
 * actor.js — 身份与信任归一：把「谁在调用」从不可信的请求体里剥离出来。
 *
 * 宿主能力事实（2026-12 调研，spec 0003 §5.2/§6.1/P0-1 的依据）：
 * - DSH 不提供 ActorContext / principalId；
 * - webServer.register 的 handler 只拿到 Node 的 req/res，没有 principal；
 * - connection RPC 的 peer.principal 只有 {kind:"owner"}，不能区分具体人类。
 *
 * 因此本模块只承认「入口事实」：
 * - 面板同源 REST：token + 回环 + 同源全部成立，才可视为已验证人类；
 * - 工具/命令：exec.agent / handler({agent}) 只证明「某个 agent 在调用」，
 *   即使提示词或 agent.name 自称人类，也仍是 agent；
 * - body 里的 by/approver/source/principalId/kind/trust 一律不采信。
 *
 * 纯函数：无 I/O、无全局可变状态、不读环境变量、不依赖时间/随机数、零第三方依赖。
 */

export const ACTOR_KINDS = Object.freeze(["human", "agent", "integration"]);
export const TRUST_LEVELS = Object.freeze(["host", "verified", "unverified"]);
/**
 * origin 表示「身份从哪个入口来」，不是业务字段。
 * conversation/config 为 spec 0003 §6.1 的 source.origin 预留；当前构造器不产出，
 * 配置/系统来源由 actorFromSystem() 以 origin="system" 表达。
 */
export const ACTOR_ORIGINS = Object.freeze([
  "panel", "tool", "command", "system", "conversation", "config",
]);

const KIND_SET = new Set(ACTOR_KINDS);
const TRUST_SET = new Set(TRUST_LEVELS);
const ORIGIN_SET = new Set(ACTOR_ORIGINS);

/** principalId 必须是「命名空间:id」形式；id 部分不含空白与控制字符，长度有界。 */
const PRINCIPAL_ID_PATTERN = /^[a-z][a-z0-9_.-]{0,31}:[^\s\u0000-\u001F\u007F]{1,160}$/i;
const SYSTEM_NAME_PATTERN = /^[a-z0-9][a-z0-9_.-]{0,63}$/i;

/** 身份错误：401 表示身份缺失/畸形（不可认证），403 表示身份合法但无权限。 */
export class ActorError extends Error {
  constructor(code, message, status = 401) {
    super(message || code || "actor error");
    this.name = "ActorError";
    this.code = code || "invalid_actor";
    this.status = status === 403 ? 403 : 401;
  }
}

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** 工具/命令/系统身份的宿主 id：必须是字符串、去空白后非空、无空白与控制字符。 */
function hostId(value) {
  if (typeof value !== "string") return null;
  const id = value.trim();
  if (!id || id.length > 160) return null;
  if (/[\s\u0000-\u001F\u007F]/.test(id)) return null;
  return id;
}

function isLoopbackAddress(address) {
  if (typeof address !== "string") return false;
  const value = address.trim().toLowerCase();
  if (!value) return false;
  if (value === "::1" || value === "::ffff:127.0.0.1") return true;
  return value.startsWith("127.");
}

/**
 * 校验并冻结 actor。只保留 principalId/kind/origin/trust 四个字段。
 * 缺失、未知枚举、畸形 principalId 一律抛 ActorError(401)，fail-closed。
 */
export function normalizeActor(input) {
  if (!isPlainObject(input)) {
    throw new ActorError("invalid_actor", "actor 必须是普通对象", 401);
  }
  const { principalId, kind, origin, trust } = input;
  if (typeof principalId !== "string" || !PRINCIPAL_ID_PATTERN.test(principalId)) {
    throw new ActorError(
      "invalid_actor",
      `actor.principalId 必须是「命名空间:id」形式的字符串，收到 ${JSON.stringify(principalId)}`,
      401,
    );
  }
  if (!KIND_SET.has(kind)) {
    throw new ActorError("invalid_actor_kind", `未知 actor.kind: ${JSON.stringify(kind)}`, 401);
  }
  if (!TRUST_SET.has(trust)) {
    throw new ActorError("invalid_actor_trust", `未知 actor.trust: ${JSON.stringify(trust)}`, 401);
  }
  if (!ORIGIN_SET.has(origin)) {
    throw new ActorError("invalid_actor_origin", `未知 actor.origin: ${JSON.stringify(origin)}`, 401);
  }
  // 交叉不变量：verified 只可能来自面板三层鉴权后的人类；宿主无法证明人类身份。
  if (trust === "verified" && !(kind === "human" && origin === "panel")) {
    throw new ActorError(
      "invalid_actor_trust",
      "trust=verified 只允许 kind=human 且 origin=panel 的 actor",
      401,
    );
  }
  if (kind === "human" && trust === "host") {
    throw new ActorError(
      "invalid_actor_trust",
      "宿主不提供人类身份，human+host 不被接受；人类只能用 panel/verified",
      401,
    );
  }
  return Object.freeze({ principalId, kind, origin, trust });
}

/** 面板三层鉴权 + token 全部成立时的人类单点接口身份。 */
const PANEL_OWNER = normalizeActor({
  principalId: "owner:local",
  kind: "human",
  origin: "panel",
  trust: "verified",
});

/** 没有任何可验证身份时的最小权限占位：不是人类、不可签发授权。 */
const ANONYMOUS_ACTOR = normalizeActor({
  principalId: "anonymous:panel",
  kind: "agent",
  origin: "panel",
  trust: "unverified",
});

/**
 * 面板 REST 入口归一。
 * 仅 authorized && tokenOk && sameOrigin && 回环地址同时成立 → owner:local（human/verified）。
 * 否则回退到 fallback，且 trust 强制降为 unverified（kind/origin 保持 fallback 的值）；
 * 没有 fallback 时返回 unverified anonymous。绝不 fail-open 成 human/verified。
 */
export function actorFromPanel(facts = {}, fallback = null) {
  if (facts !== null && facts !== undefined && !isPlainObject(facts)) {
    throw new ActorError("invalid_actor", "actorFromPanel 需要事实对象", 401);
  }
  const input = isPlainObject(facts) ? facts : {};
  const verified = input.authorized === true
    && input.tokenOk === true
    && input.sameOrigin === true
    && isLoopbackAddress(input.remoteAddress);
  if (verified) return PANEL_OWNER;
  if (fallback === null || fallback === undefined) return ANONYMOUS_ACTOR;
  const base = normalizeActor(fallback);
  return normalizeActor({
    principalId: base.principalId,
    kind: base.kind,
    origin: base.origin,
    trust: "unverified",
  });
}

/**
 * 调用方身份的唯一解析点（spec 0007 §1.5）：sessionId 优先，缺省回退 agent.id。
 *
 * 之前 tools/command 取 `agent.id || agent.sessionId`、actor 取
 * `agent.sessionId || agent.id`：同一调用可能得到两个不同 id（subagent 节点
 * 用 id 去 `agents.get()` 找不到父会话、P0 汇报投到不存在的会话）。这里只暴露
 * 一个判定结果，`agentId` 仅作诊断字段保留，不参与身份判断。
 */
export function resolveCallerIdentity(exec, { label = "调用" } = {}) {
  const agent = isPlainObject(exec) ? exec.agent : null;
  const sessionId = hostId(agent?.sessionId) || hostId(agent?.id);
  if (!sessionId) {
    throw new ActorError(
      "missing_agent_identity",
      `${label}缺少 agent.sessionId/id，拒绝归一为任何身份`,
      401,
    );
  }
  const name = typeof agent?.name === "string" && agent.name.trim() ? agent.name.trim() : null;
  return {
    sessionId,
    agentId: hostId(agent?.id),
    name,
    principalId: `agent:${sessionId}`,
  };
}

/**
 * 工具入口归一：只认 exec.agent 的 sessionId/id（sessionId 优先）。
 * 工具参数、提示词、agent.name 都不参与身份判断。
 */
export function actorFromTool(exec) {
  const identity = resolveCallerIdentity(exec, { label: "工具调用" });
  return normalizeActor({
    principalId: identity.principalId,
    kind: "agent",
    origin: "tool",
    trust: "host",
  });
}

/**
 * 命令入口归一：与工具同源（{agent} 的 sessionId/id），origin 记为 command。
 * agent.name 只是显示名，永远不能把命令调用变成 human。
 */
export function actorFromCommand(args) {
  const identity = resolveCallerIdentity(args, { label: "命令调用" });
  return normalizeActor({
    principalId: identity.principalId,
    kind: "agent",
    origin: "command",
    trust: "host",
  });
}

/**
 * HTTP body 永远不是身份来源。
 * body 中的 by/approver/source/principalId/kind/trust 一律忽略；
 * 有 fallback 就原样使用（不因 body 提升任何字段），否则返回 unverified anonymous。
 */
export function actorFromBody(body, fallback = null) {
  // body 只作为业务参数使用；此处显式忽略，防止未来有人“顺手”读取自证字段。
  void body;
  if (fallback === null || fallback === undefined) return ANONYMOUS_ACTOR;
  return normalizeActor(fallback);
}

/** 系统/配置/内部任务入口：kind=integration，trust=host。 */
export function actorFromSystem(name) {
  const id = typeof name === "string" ? name.trim() : "";
  if (!id || !SYSTEM_NAME_PATTERN.test(id)) {
    throw new ActorError(
      "invalid_system_identity",
      `actorFromSystem 需要 1-64 位 ASCII 标识符，收到 ${JSON.stringify(name)}`,
      401,
    );
  }
  return normalizeActor({
    principalId: `system:${id}`,
    kind: "integration",
    origin: "system",
    trust: "host",
  });
}

/**
 * 人类 grant 的唯一合法签发条件：kind=human && trust=verified && origin=panel。
 * 工具/命令/系统/自证 body 即使自称人类也一律 false。
 */
export function canSignHumanGrant(actor) {
  return actor !== null
    && typeof actor === "object"
    && actor.kind === "human"
    && actor.trust === "verified"
    && actor.origin === "panel";
}

/**
 * 原生会话消息标记：只有 engine 从宿主注入的 source.kind=user + rpcId 消息构造，
 * 用不可枚举的 Symbol 挂在 actor 上。HTTP body / 工具参数无法携带该 Symbol，
 * 因此不能靠请求体自述冒充“会话里的真人”。
 */
export const NATIVE_HUMAN_MESSAGE = Symbol("agent-cluster.native-human-message");

/** 由一条已校验的原生 user 消息构造人类 actor；来源不是 user+rpcId 返回 null。 */
export function nativeHumanActor(message, { sessionId = null } = {}) {
  if (!message || typeof message !== "object") return null;
  const id = typeof message.id === "string" ? message.id.trim() : "";
  const source = message.source && typeof message.source === "object" ? message.source : null;
  if (!id || !source || source.kind !== "user" || typeof source.rpcId !== "string" || !source.rpcId.trim()) return null;
  const actor = {
    principalId: `human:message:${id}`,
    kind: "human",
    origin: "conversation",
    trust: "unverified",
    id,
    ...(sessionId ? { sessionId } : {}),
  };
  Object.defineProperty(actor, NATIVE_HUMAN_MESSAGE, {
    value: Object.freeze({ messageId: id, rpcId: source.rpcId.trim(), sessionId }),
    enumerable: false,
  });
  return actor;
}

/** 取出原生会话消息证据；非本模块构造的 actor 返回 null。 */
export function nativeHumanMessageOf(actor) {
  const marker = actor && typeof actor === "object" ? actor[NATIVE_HUMAN_MESSAGE] : null;
  return marker && typeof marker.messageId === "string" ? { ...marker } : null;
}

/** 该 actor 是否来自宿主原生会话消息。 */
export function isNativeHumanActor(actor) {
  return nativeHumanMessageOf(actor) !== null;
}

/** 人类授权签发门：不满足 canSignHumanGrant 抛 ActorError(403)，满足则原样返回。 */
export function assertHumanGrantSigner(actor) {
  if (!canSignHumanGrant(actor)) {
    const seen = actor && typeof actor === "object"
      ? `${String(actor.kind)}/${String(actor.trust)}/${String(actor.origin)}`
      : String(actor);
    throw new ActorError(
      "human_grant_required",
      `人类 grant 只能由 panel 验证的 human 签发，当前身份为 ${seen}`,
      403,
    );
  }
  return actor;
}
