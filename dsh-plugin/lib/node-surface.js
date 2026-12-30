import { roleForNode, roleRule, nodeVisibleTools } from "./role-rules.js";
import { narrowTaskParameters, PRE_OWNER_TASK_ACTIONS, CUA_HOST_TOOLS } from "./role-tool-profile.js";
import { valuesRoleBlock } from "./values-core.js";

/**
 * node-surface.js — 节点人机交互面裁剪（W44）
 *
 * 治理口径（spec 0002「节点无人类通道」）：整个集群里能与人类直接交互的只有监工会话。
 * 集群派发的节点（单元 / 集成 / 验收 / 审计 / 拆解）是执行体，不是汇报人：
 * - 不能向人类提问、要审批、弹文件卡（ask_user_question / present / exit_plan_mode）；
 * - 不能绕过监工把消息发给别的会话说（send_message / session_send / session_list / im_watch）；
 * - 0044：teamRole:"lead" 的受管 campaign lead 节点放行 `cluster_task`（动作层另限
 *   list/view/report，不能领池/交割/stop 任务、不能 start/管理团队）与窄 peer 工具
 *   （cluster_peers / cluster_peer_send）；`cluster_team` 仅项目负责人可用（不属于本节点面）。
 *   普通节点/成员/原生子代理仍全禁 send_message / session_send 与 peer 工具；
 * - 不能给自己排定时任务（schedule_create / schedule_edit）；
 * - 不能自己再扇出未纳管的子代理 / 工作流（subagent / subagent_fork / workflow）——这些后代
 *   不继承节点的工具裁剪，也没有影子观测，开了口子等于让节点借道提问、且绕过全局容量；
 * - 不能反过来指挥团队或项目（cluster_team 只属于项目负责人；若进程角色是
 *   常驻 Leader，仅 cluster_task 与窄 peer 两工具经白名单放行）。
 *
 * 机制：用宿主 Tools 服务的 `restrict({ deny })` 绑定在「该节点 agent 自己的作用域」上。
 * 限制层作用于该 agent 的整条可见工具链（宿主注册的工具、预设挂载的工具、PTC 程序里调的
 * 工具都按这个作用域过滤），会话生命周期内有效。
 *
 * W68 真机补充：`restrict` 只裁 inherited/global 层，agent 自有作用域注册的工具（如宿主
 * dsh-tool-subagent 给每个 agent 挂的 `subagent`）裁不掉。对这类 restrict 之后仍可见的
 * 拒绝工具，改用同一 Tools 服务的 `guard()` 装调用期硬拒绝（pre-execute 之后、工具体执行
 * 之前单调生效）。guard 返回结构化 denial `{reason, info:{name:"AbortError",
 * code:"ABORTED_BEFORE_DISPATCH"}}`：真实 dsh-tools 0.3.0-rc.4 没有 `guardReason()`，
 * 但有 `checkGuards(exec)` 会按同一作用域链求值并保留 `info` 到 tool/result 的 data.error；
 * 旧测试/旧注入提供 `guardReason()` 时仍兼容读取。回执记 `guarded`，与 `verifiedAbsent`
 * （工具面已无残留）分开留证。
 *
 * 失败一律抛 NodeSurfaceError（runner 包成 RunnerError，code=node_surface_unavailable）：
 * 宿主没有可裁剪的入口不是「跳过裁剪继续跑」的理由。
 */

/** 直接面向人类的工具：提问、文件卡、计划批准、定时任务。 */
const HUMAN_FACING = ["ask_user_question", "present", "exit_plan_mode", "schedule_create", "schedule_edit", "im_watch"];

/** 绕过监工直连其它会话 / 跨工作区 / 发消息的工具。 */
const BYPASS_MESSAGING = [
  "send_message", "session_send", "session_list", "list_agents",
];

/** 未纳管扇出：后代不继承裁剪、不进容量、不进验收。 */
const UNMANAGED_FANOUT = ["subagent", "subagent_fork", "workflow"];

/**
 * 受管 lead 点对点窄工具：普通节点/成员/原生子代理全禁；仅 LEAD_ALLOWED_TOOLS 的
 * cluster_peers / cluster_peer_send 对 teamRole:"lead" 放行。
 */
const PEER_COMM = ["cluster_peers", "cluster_peer_send"];

/** 常驻团队设撤/扩缩编：仅项目负责人可用，节点/Leader/成员一律不得调用。 */
const TEAM_MANAGEMENT = ["cluster_team"];

/** 任务入口：节点不得从 cluster_task 反向指挥项目，具体动作由工具按角色拒绝。 */
const GOVERNANCE = ["cluster_task"];

/** 人类裁决动作：只由项目负责人理解用户意图后调用，节点/Leader/成员一律不得代签。 */
const OWNER_HUMAN_ACTIONS = ["cluster_user_action"];

/** 节点会话必须裁掉的工具名（冻结；含宿主 CUA own 工具；新增交互类工具时同步这里并补测试）。 */
export const NODE_DENIED_TOOLS = Object.freeze([
  ...HUMAN_FACING, ...BYPASS_MESSAGING, ...UNMANAGED_FANOUT, ...PEER_COMM, ...TEAM_MANAGEMENT,
  ...GOVERNANCE, ...OWNER_HUMAN_ACTIONS, ...CUA_HOST_TOOLS,
]);

export const NODE_DENIED_TOOL_GROUPS = Object.freeze({
  humanFacing: Object.freeze([...HUMAN_FACING]),
  bypassMessaging: Object.freeze([...BYPASS_MESSAGING]),
  unmanagedFanout: Object.freeze([...UNMANAGED_FANOUT]),
  peerComm: Object.freeze([...PEER_COMM]),
  teamManagement: Object.freeze([...TEAM_MANAGEMENT]),
  governance: Object.freeze([...GOVERNANCE]), ownerHumanActions: Object.freeze([...OWNER_HUMAN_ACTIONS]),
  computerUse: Object.freeze([...CUA_HOST_TOOLS]),
});

export const NODE_SURFACE_CODE = "node_surface_unavailable";

/** 受管成员替换宿主 `subagent:identity` context 时使用的注册名（同 agent scope 遮蔽全局）。 */
export const MEMBER_IDENTITY_CONTEXT = "subagent:identity";
/** 宿主 `subagent:delegation` 英文段（「可以继续用 send_message 找其他 agent」）的遮蔽注册名。 */
export const MEMBER_DELEGATION_CONTEXT = "subagent:delegation";
/** dsh-system-prompt 的 SUBAGENT_DELEGATION 序号；getContextOrder 缺失时用它兜底。 */
export const SUBAGENT_DELEGATION_ORDER = 120;

/**
 * 节点工具可见面由 ROLE_RULES 派生：Leader 放行 subagent、cluster_task 与窄 peer 两工具；
 * verifier/reduce/supervisor/auditor 只放行各自规则里的治理工具；worker/未知节点全禁。
 * 动作级白名单仍由 tools 按 exec.agent 的真实角色二次校验。
 */
export const LEAD_ALLOWED_TOOLS = Object.freeze(nodeVisibleTools("campaignLead"));

const ROLE_DENIED_CACHE = new Map(); const SEND_TARGET_GUARD_ROLES = new Set(["leader", "campaignLead"]);

function nodeDeniedToolsForRole(role) {
  const rule = roleRule(role);
  if (!rule || nodeVisibleTools(role).length === 0) return NODE_DENIED_TOOLS;
  let denied = ROLE_DENIED_CACHE.get(role);
  if (!denied) {
    const visible = new Set(nodeVisibleTools(role));
    denied = Object.freeze(NODE_DENIED_TOOLS.filter((name) => !visible.has(name)));
    ROLE_DENIED_CACHE.set(role, denied);
  }
  return denied;
}

/** 节点按 kind/teamRole 取 ROLE_RULES 角色；未知节点拿全量拒绝清单（fail-closed）。 */
export function nodeSurfaceDenyFor(node) {
  return nodeDeniedToolsForRole(roleForNode(node));
}

/**
 * 本模块在 agent（或 tools）自有作用域上注册过的窄 cluster_task 定义登记：
 * { dispose, signature, actions, properties, baseSchema }。用于（1）同签名重复调用不重复注册；
 * （2）角色切换（如 preOwner → leader）时先释放旧定义再注册，避免 own 层同名 duplicate；
 * （3）保留最初的完整 baseSchema，重收窄时不从已收窄的 own 定义上二次丢失 properties。
 */
const narrowSchemaRegistry = new WeakMap();

function schemaRegistryKey(agent, tools) {
  if (agent && typeof agent === "object") return agent;
  if (tools && typeof tools === "object") return tools;
  return null;
}

function actionEnumMatches(actual, expected) {
  if (!Array.isArray(actual) || actual.length !== expected.length) return false;
  const actualSet = new Set(actual);
  return expected.every((action) => actualSet.has(action));
}

function propertiesKeysMatch(actual, expected) {
  if (!Array.isArray(actual) || !Array.isArray(expected) || actual.length !== expected.length) return false;
  const actualSet = new Set(actual);
  return expected.every((key) => actualSet.has(key));
}

/** 读回定义是否已是目标窄 schema（enum 与 properties 键集合都一致）。 */
function definitionMatchesNarrowed(definition, expectedActions, expectedProperties) {
  const schema = definition?.parameters || definition?.schema;
  const properties = schema?.properties;
  if (!properties || typeof properties !== "object") return false;
  if (!actionEnumMatches(properties.action?.enum, expectedActions)) return false;
  return propertiesKeysMatch(Object.keys(properties), expectedProperties);
}

/**
 * 只把 cluster_task 的 schema 收窄到当前角色可用的 action 与参数（在 agent 自己的作用域注册同名定义，
 * 遮蔽继承的全局工具）。只在 runner 传入 role 时调用；没有角色信息的老调用面保持原样。
 * preOwner 不属于 ROLE_RULES：用 actions || PRE_OWNER_TASK_ACTIONS（仅 plan/start）作为认领入口。
 * 这是「schema 只列可用 action/参数」的执行点；调用期仍由 tools 按真实角色再校验。
 */
export function narrowClusterTaskSchema({ tools, agent, role, actions = null }) {
  const supplied = Array.isArray(actions)
    ? [...new Set(actions.map((action) => String(action)).filter(Boolean))]
    : [];
  let effectiveActions;
  if (role === "preOwner") {
    effectiveActions = supplied.length ? supplied : [...PRE_OWNER_TASK_ACTIONS];
  } else {
    const rule = roleRule(role);
    if (!rule) return null;
    effectiveActions = supplied.length ? supplied : [...rule.task];
    if (effectiveActions.length === 0) return null;
  }
  const paramRole = role === "preOwner" ? "preOwner" : role;
  const description = role === "preOwner"
    ? "工作区尚无在岗项目负责人时的认领入口（仅可用 plan/start）"
    : `工作任务闭环。当前角色可用 action：${effectiveActions.join("、")}。`;

  let definition;
  try {
    definition = typeof tools.get === "function" ? tools.get("cluster_task", agent) : undefined;
  } catch {
    return { ok: false, reason: "role_schema_read_failed", role };
  }
  if (!definition || typeof definition !== "object") return { ok: false, reason: "role_schema_tool_missing", role };

  const key = schemaRegistryKey(agent, tools);
  let record = null;
  try {
    record = key ? narrowSchemaRegistry.get(key) || null : null;
  } catch {
    record = null;
  }
  const baseSchema = record?.baseSchema || definition.parameters || definition.schema;
  if (!baseSchema || typeof baseSchema !== "object" || !baseSchema.properties?.action) {
    // 测试桩可能只返回 {name}；真实工具定义有 parameters，必须收窄。
    return { ok: true, applied: false, reason: "role_schema_unavailable", role };
  }
  let parameters;
  try {
    parameters = narrowTaskParameters(baseSchema, effectiveActions, paramRole);
  } catch {
    return { ok: false, reason: "role_schema_not_serializable", role };
  }
  if (!parameters || typeof parameters !== "object" || !parameters.properties?.action) {
    return { ok: false, reason: "role_schema_not_serializable", role };
  }
  const propertyKeys = Object.keys(parameters.properties).sort();
  const signature = JSON.stringify({ enum: effectiveActions, properties: propertyKeys });

  // 读回已是目标窄 schema：同签名重复调用（或已有等价注册）都不再注册。
  if (definitionMatchesNarrowed(definition, effectiveActions, propertyKeys)) {
    return {
      ok: true,
      applied: false,
      reason: "role_schema_already_narrowed",
      role,
      actions: [...effectiveActions],
      ...(record ? { dispose: record.dispose } : {}),
    };
  }
  if (typeof tools.register !== "function") {
    return { ok: false, reason: "role_schema_register_unavailable", role };
  }
  // 本模块旧定义仍在 own 层时先释放，避免同名重注册 duplicate。
  if (record && typeof record.dispose === "function" && record.actions
    && definitionMatchesNarrowed(definition, record.actions, record.properties || propertyKeys)) {
    try {
      record.dispose();
    } catch {
      /* 释放失败交由下面的 register 结果判定（duplicate 时 fail-closed） */
    }
    try {
      if (key && narrowSchemaRegistry.get(key) === record) narrowSchemaRegistry.delete(key);
    } catch {
      /* 忽略 */
    }
  }
  let dispose;
  try {
    dispose = tools.register({ ...definition, description, parameters });
  } catch (error) {
    return { ok: false, reason: "role_schema_register_failed", role, error: String(error?.message || error).slice(0, 200) };
  }
  const nextRecord = {
    dispose,
    signature,
    actions: [...effectiveActions],
    properties: propertyKeys,
    // 保留首次收窄前的完整 schema，角色切换时从它重新推导，避免 properties 越裁越少。
    baseSchema: record?.baseSchema || JSON.parse(JSON.stringify(baseSchema)),
  };
  if (key) {
    try {
      narrowSchemaRegistry.set(key, nextRecord);
    } catch {
      /* 非对象 key 已在上游拦截 */
    }
  }
  let readBack;
  try {
    readBack = tools.get("cluster_task", agent);
  } catch {
    return { ok: false, reason: "role_schema_readback_failed", role };
  }
  if (!definitionMatchesNarrowed(readBack, effectiveActions, propertyKeys)) {
    // 回读不一致不能冒充成功：清掉本次注册，避免留下未验证的 own 定义。
    try {
      if (typeof dispose === "function") dispose();
    } catch {
      /* 忽略 */
    }
    try {
      if (key && narrowSchemaRegistry.get(key) === nextRecord) narrowSchemaRegistry.delete(key);
    } catch {
      /* 忽略 */
    }
    return { ok: false, reason: "role_schema_unverified", role };
  }
  return { ok: true, applied: true, role, actions: [...effectiveActions], mechanism: "agent.ctx.tools.register", dispose };
}

/** Leader 发给成员的目标限制 guard：dsh-tools 的 guard 返回 denial 即派发前拒绝。 */
export function createLeaderSendMessageGuard(isTargetAllowed) {
  return (exec) => {
    if (exec?.name !== "send_message") return undefined;
    const args = exec?.arguments || {};
    const raw = args.agent ?? args.agent_id ?? args.agentId;
    const target = typeof raw === "string" ? raw.trim() : "";
    const ok = target && typeof isTargetAllowed === "function" && isTargetAllowed(target, exec) === true;
    return ok ? undefined : {
      reason: target ? "send_message 仅限发给本团队当前成员（可用 list_agents 查看；若属刚超盒但仍 running 的残留成员，传其 sessionId 可经父链核验放行）" : "send_message 缺少目标 agent 参数",
      info: { code: "LEADER_SEND_TARGET_DENIED" },
    };
  };
}

/**
 * 同一 tools 只安装一次 send_message 目标 guard；后续重复 surface 调用只替换 holder.fn，
 * 让引擎每次传入的新闭包（新的团队名单）生效，且不叠加 guard 层。
 */
const leaderSendGuardRegistry = new WeakMap();

function installLeaderSendMessageGuard(tools, isTargetAllowed) {
  if (!tools || typeof tools.guard !== "function") return false;
  const next = createLeaderSendMessageGuard(isTargetAllowed);
  let existing = null;
  try {
    existing = leaderSendGuardRegistry.get(tools) || null;
  } catch {
    existing = null;
  }
  if (existing && existing.installed && existing.holder) {
    existing.holder.fn = next;
    return true;
  }
  const holder = { fn: next };
  let dispose;
  try {
    dispose = tools.guard((exec) => holder.fn(exec));
  } catch {
    return false;
  }
  try {
    leaderSendGuardRegistry.set(tools, { holder, installed: true, dispose: typeof dispose === "function" ? dispose : undefined });
  } catch {
    /* WeakMap 只接受对象 key；tools 必为对象 */
  }
  return true;
}

export class NodeSurfaceError extends Error {
  constructor(message, details = {}) {
    super(message);
    this.name = "NodeSurfaceError";
    this.code = NODE_SURFACE_CODE;
    this.details = details && typeof details === "object" ? details : {};
  }
}

function getService(ctx, name) {
  if (!ctx) return undefined;
  try {
    if (typeof ctx.get === "function") {
      const value = ctx.get(name);
      if (value) return value;
    }
  } catch {
    // 宿主作用域不提供该服务；按缺失处理。
  }
  try {
    return ctx[name] || undefined;
  } catch {
    return undefined;
  }
}

/** agent 自己的作用域上的 tools 服务（restrict 只有绑在这个作用域才生效）。 */
function agentTools(agent) {
  const ctx = agent?.ctx;
  if (!ctx) return undefined;
  try {
    const direct = ctx.tools;
    if (direct && typeof direct.restrict === "function") return direct;
  } catch {
    // 落到 ctx.get。
  }
  try {
    const viaGet = typeof ctx.get === "function" ? ctx.get("tools") : undefined;
    if (viaGet && typeof viaGet.restrict === "function") return viaGet;
  } catch {
    // 缺失。
  }
  return undefined;
}

/**
 * 对 restrict 之后仍可见的拒绝工具安装调用期硬拒绝，并回读 guard 是否真的会拒绝。
 *
 * 宿主 `tools.guard(fn)` 的 guard 绑定在调用它的作用域（agent.ctx.tools）上，只对该 agent
 * 生效；它在 `tools/pre-execute` 之后、工具体执行之前同步求值，返回 denial 即拒绝且不
 * 执行工具体。denial 同时带结构化 info，让持久化的 tool/result 明确标记为派发前拒绝
 * （即使调用方被取消，pipeline 也会生成 ABORTED_BEFORE_DISPATCH 的合成结果）。
 * 回读优先用真实宿主已有的 `tools.checkGuards(exec)`（无 guardReason）；旧 fake/旧注入若
 * 只提供 `tools.guardReason(exec)` 也兼容。两者都没有或回读不到非空 reason，一律算未验证
 * （fail-closed）。
 */
export function nodeSurfaceDeniedReason(name) {
  return `节点交互面已裁剪：禁止调用 ${name}`;
}

/** 从 guard 回读结果（字符串或 {reason, info}）取出拒绝理由；空值视为未拒绝。 */
function guardVerdictReason(verdict) {
  if (typeof verdict === "string") return verdict.trim() ? verdict : "";
  if (verdict && typeof verdict === "object" && typeof verdict.reason === "string" && verdict.reason.trim()) {
    return verdict.reason;
  }
  return "";
}

function guardStillVisible(tools, agent, names) {
  const guarded = [];
  const unguarded = [];
  for (const name of names) {
    const canRead = typeof tools.guardReason === "function" || typeof tools.checkGuards === "function";
    if (typeof tools.guard !== "function" || !canRead) {
      unguarded.push(name);
      continue;
    }
    try {
      const denial = {
        reason: nodeSurfaceDeniedReason(name),
        info: { name: "AbortError", code: "ABORTED_BEFORE_DISPATCH" },
      };
      tools.guard((exec) => (exec && exec.name === name ? denial : undefined));
      const verdict = typeof tools.guardReason === "function"
        ? tools.guardReason({ name, agent })
        : tools.checkGuards({ name, agent });
      if (guardVerdictReason(verdict)) guarded.push(name);
      else unguarded.push(name);
    } catch {
      unguarded.push(name);
    }
  }
  return { guarded, unguarded };
}

/**
 * 解析节点会话对应的活 Agent。优先 sessionController.resolveAgent（已验证它对新建会话与
 * 子代理 childId 生效），拿不到带作用域的 agent 时再退回 agents.get。
 */
async function resolveScopedAgent(ctx, sessionId) {
  let sawAgentWithoutTools = false;
  let lastError = null;
  const sc = getService(ctx, "sessionController");
  if (sc && typeof sc.resolveAgent === "function") {
    try {
      const resolved = await sc.resolveAgent(sessionId); if (resolved && resolved.error) lastError = resolved.error;
      const agent = resolved?.agent || null;
      if (agent && agentTools(agent)) return { agent, resolution: "sessionController.resolveAgent" };
      if (agent) sawAgentWithoutTools = true;
    } catch (error) {
      lastError = error;
    }
  }
  const agents = getService(ctx, "agents");
  if (agents && typeof agents.get === "function") {
    try {
      const agent = agents.get(sessionId);
      if (agent && agentTools(agent)) return { agent, resolution: "agents.get" };
      if (agent) sawAgentWithoutTools = true;
    } catch (error) {
      lastError = error;
    }
  }
  if (lastError) {
    throw new NodeSurfaceError(`解析节点 agent 失败：${String(lastError?.message || lastError).slice(0, 200)}`, {
      reason: "session_resolve_failed", sessionId,
    });
  }
  if (sawAgentWithoutTools) {
    throw new NodeSurfaceError("节点 agent 没有带作用域的 tools 服务，无法裁剪交互面", {
      reason: "agent_tools_unavailable", sessionId,
    });
  }
  throw new NodeSurfaceError("找不到节点会话对应的活 agent，无法裁剪交互面", {
    reason: "agent_unresolved", sessionId,
  });
}

/**
 * 把交互类工具从节点 agent 的作用域里裁掉，并回读复核。
 *
 * @param {{ctx: object, sessionId: string, deny?: readonly string[], now?: () => Date}} input
 * @returns {Promise<{mechanism: string, scope: string, denied: string[], verifiedAbsent: string[],
 *   guarded: string[], unverified: string[], resolution: string, appliedAt: string}>}
 * @throws {NodeSurfaceError} details.reason ∈ session_resolver_unavailable / session_resolve_failed /
 *   agent_unresolved / agent_tools_unavailable / tools_unavailable / restrict_failed /
 *   tool_still_visible。
 */
export async function applyNodeSurface({
  ctx, sessionId, deny = NODE_DENIED_TOOLS, allow = null, role = null, now = () => new Date(),
  isLeaderSendTargetAllowed = null,
}) {
  if (!sessionId) {
    throw new NodeSurfaceError("缺少 sessionId，无法裁剪节点交互面", { reason: "missing_session", sessionId: sessionId || null });
  }
  const denylist = [...new Set((deny || []).map(String).filter(Boolean))];
  const allowlist = [...new Set((Array.isArray(allow) ? allow : []).map(String).filter(Boolean))];
  const allowMode = allowlist.length > 0;
  const allowSet = new Set(allowlist);
  // allow 白名单模式下显式 deny 与 allow 冲突的项以 allow 优先；其余请求 deny 项照旧逐项回读。
  const verificationNames = allowMode ? denylist.filter((name) => !allowSet.has(name)) : denylist;
  const { agent, resolution } = await resolveScopedAgent(ctx, sessionId);
  const tools = agentTools(agent);
  if (!tools) {
    throw new NodeSurfaceError("节点 agent 的作用域没有 tools 服务", { reason: "agent_tools_unavailable", sessionId });
  }
  // 不同 profile 挂载的工具面不同（headless 没有 present/schedule 之类）：restrict 对
  // 未知工具名整体报错。先按全量 deny 提交，若报 unknown global tools，就从错误里读
  // 真实已知集合再收窄重试；未知项记 ignored 证据。既不放宽已存在的交互工具，也不让
  // 「某个 profile 少挂一个工具」把整个节点打成失败（W47 真机）。
  const ignored = [];
  const tryRestrict = async (mode, names) => {
    try {
      let receipt = mode === "allow" ? tools.restrict({ allow: names }) : tools.restrict({ deny: names });
      // 真实 DSH 的 tools.restrict 返回 Cordis effect disposer（函数，同时带 .then）；
      // 若未来/其他宿主返回真正 Promise，这里 await 到生效后再回读复核。
      if (receipt && typeof receipt.then === "function") receipt = await receipt;
      return { ok: true, receipt };
    } catch (error) {
      return { ok: false, error };
    }
  };
  const mode = allowMode ? "allow" : "deny";
  let applicable = allowMode ? allowlist : denylist;
  let attempt = await tryRestrict(mode, applicable);
  if (!attempt.ok) {
    const message = String(attempt.error?.message || attempt.error);
    const known = /known (?:inherited|global) tools: (.*)$/.exec(message)?.[1];
    if (known !== undefined) {
      const knownSet = new Set(known.split(",").map((item) => item.trim()).filter(Boolean));
      const narrowed = applicable.filter((name) => knownSet.has(name));
      ignored.push(...applicable.filter((name) => !knownSet.has(name)));
      applicable = narrowed;
      attempt = narrowed.length > 0
        ? await tryRestrict(mode, narrowed)
        : { ok: true, receipt: null };
    }
    if (!attempt.ok) {
      throw new NodeSurfaceError(`裁剪节点交互面失败：${String(attempt.error?.message || attempt.error).slice(0, 200)}`, {
        reason: "restrict_failed", sessionId,
        denied: allowMode ? denylist.filter((name) => !allowSet.has(name)) : applicable,
        ...(allowMode ? { allow: applicable } : {}),
      });
    }
  }
  const receipt = attempt.receipt;
  const effectiveDeny = allowMode ? verificationNames : applicable;
  // 回读复核：作用域内仍能解析出被拒工具 = 裁剪没生效，fail-closed。
  const verifiedAbsent = [];
  const unverified = [];
  const stillVisible = [];
  // 回读覆盖全部请求的 deny 名单（含 restrict 报未知而 ignored 的名字）：ignored 只是
  // restrict 的说法，不能当作「已裁掉」。真实宿主里 subagent 正是这样留在 agent 自有作用域。
  for (const name of verificationNames) {
    if (typeof tools.get !== "function") {
      unverified.push(name);
      continue;
    }
    let def;
    try {
      def = tools.get(name, agent);
    } catch {
      unverified.push(name);
      continue;
    }
    if (def !== undefined && def !== null) stillVisible.push(name);
    else verifiedAbsent.push(name);
  }
  // restrict 管不到的自有作用域工具（W68 真机：subagent）→ 调用期 guard 硬拒绝并回读确认。
  const { guarded, unguarded } = guardStillVisible(tools, agent, stillVisible);
  if (unguarded.length > 0) {
    throw new NodeSurfaceError(`裁剪后仍能解析到被拒工具：${unguarded.join(", ")}`, {
      reason: "tool_still_visible", sessionId, stillVisible: unguarded, denied: effectiveDeny, guarded,
      ...(allowMode ? { allow: applicable } : {}),
    });
  }
  let roleSchema = null;
  if (role) {
    roleSchema = narrowClusterTaskSchema({ tools, agent, role });
    if (roleSchema && roleSchema.ok === false) {
      throw new NodeSurfaceError(`角色动作 schema 收窄失败：${roleSchema.reason}`, {
        reason: roleSchema.reason, sessionId, role, roleSchema,
      });
    }
  }
  // Leader 保留 send_message 时，主防线仍是「只能发给本团队当前成员」的调用期目标 guard；
  // 同一 tools 只装一次。guard 缺失不判 surface 失败（白名单/deny 仍是主防线）。
  const sendTargetGuard = SEND_TARGET_GUARD_ROLES.has(role) && !effectiveDeny.includes("send_message")
    ? installLeaderSendMessageGuard(tools, isLeaderSendTargetAllowed)
    : false;
  return {
    mechanism: "tools.restrict",
    scope: "node-agent",
    denied: effectiveDeny,
    ...(allowMode ? { allow: [...applicable] } : {}),
    ignored,
    verifiedAbsent,
    guarded,
    unverified,
    resolution,
    ...(roleSchema ? { roleSchema: { role: roleSchema.role, applied: roleSchema.applied, ...(roleSchema.actions ? { actions: roleSchema.actions } : {}), ...(roleSchema.reason ? { reason: roleSchema.reason } : {}) } } : {}),
    ...(sendTargetGuard ? { sendTargetGuard: true } : {}),
    appliedAt: now().toISOString(),
  };
}

/**
 * W68 同步裁剪：只走 `ctx.agents.get(sessionId)` 拿活 Agent（宿主在同步 subagent/start 事件
 * 中不能 await resolveAgent）。用于成员会话「启动即裁剪」，避免原生子代理带着完整工具面开跑。
 *
 * 与 applyNodeSurface 的差异：本函数**不抛异常**，所有失败都返回 `{ok:false,error,...}`，
 * 可直接作为 TeamRegistry.onHostEvent 的同步 restrict 回执；对全部请求的 deny 名单（包括
 * restrict 不认识的 ignored/未知工具）都逐个 tools.get 回读，任何一个仍可见、读取抛错或
 * 无法复核都 fail-closed（ok:false，missing 列出未确认缺席的名字）。
 *
 * @param {{ctx:object, sessionId:string, deny?:readonly string[]}} input
 * @returns {{ok:true,denied:string[],verifiedAbsent:string[],guarded:string[],ignored:string[],missing:string[]}
 *   | {ok:false,error:string,reason?:string,denied?:string[],verifiedAbsent?:string[],guarded?:string[],ignored?:string[],missing?:string[]}}
 *   denied = 实际交给 restrict 的已知工具；verifiedAbsent = 原 deny 清单中确认工具面已无残留的名字。
 *   guarded = restrict 裁不掉（agent 自有作用域）但已装调用期 guard，并经 checkGuards（或旧 guardReason）回读确认会拒绝的名字。
 */
export function applyNodeSurfaceSync({
  ctx, sessionId, deny = NODE_DENIED_TOOLS, allow = null, role = null, isLeaderSendTargetAllowed = null,
} = {}) {
  const failure = (error, extra = {}) => ({
    ok: false,
    error: String(error?.message || error || "restrict_failed").slice(0, 400),
    ...extra,
  });
  if (!sessionId) return failure("missing sessionId", { reason: "missing_session", sessionId: sessionId || null });
  const denylist = [...new Set((deny || []).map((name) => (name === null || name === undefined ? "" : String(name))).filter(Boolean))];
  const allowlist = [...new Set((Array.isArray(allow) ? allow : []).map((name) => (name === null || name === undefined ? "" : String(name))).filter(Boolean))];
  const allowMode = allowlist.length > 0;
  const allowSet = new Set(allowlist);
  const verificationNames = allowMode ? denylist.filter((name) => !allowSet.has(name)) : denylist;
  let agent = null;
  let agents;
  try {
    agents = getService(ctx, "agents");
  } catch (error) {
    return failure(error, { reason: "agents_unavailable", sessionId });
  }
  if (!agents || typeof agents.get !== "function") {
    return failure("agents.get unavailable", { reason: "agents_unavailable", sessionId });
  }
  try {
    agent = agents.get(sessionId);
  } catch (error) {
    return failure(error, { reason: "session_resolve_failed", sessionId });
  }
  if (!agent || typeof agent.then === "function" || typeof agent !== "object") {
    return failure("找不到节点会话对应的活 agent，无法同步裁剪交互面", { reason: "agent_unresolved", sessionId });
  }
  const tools = agentTools(agent);
  if (!tools) {
    return failure("节点 agent 没有带作用域的 tools 服务，无法裁剪交互面", {
      reason: "agent_tools_unavailable", sessionId,
    });
  }

  const ignored = [];
  const tryRestrict = (mode, names) => {
    try {
      const receipt = mode === "allow" ? tools.restrict({ allow: names }) : tools.restrict({ deny: names });
      // 真实 DSH runtime 的 restrict 返回 Cordis effect disposer：typeof === "function"
      // 且带 .then（用于异步清理），但限制在 effect generator 首次 yield 前已同步生效。
      // 不能仅因存在 .then 就误判为未生效的 Promise；仍以随后的逐项 tools.get 回读为准。
      if (typeof receipt === "function") return { ok: true, receipt };
      if (receipt && typeof receipt.then === "function") {
        try { receipt.then(() => {}, () => {}); } catch { /* 吞掉异步拒绝 */ }
        return { ok: false, error: new Error("tools.restrict 返回异步 Promise，不满足同步裁剪契约") };
      }
      return { ok: true, receipt };
    } catch (error) {
      return { ok: false, error };
    }
  };
  const mode = allowMode ? "allow" : "deny";
  let applicable = allowMode ? allowlist : denylist;
  let attempt = tryRestrict(mode, applicable);
  if (!attempt.ok) {
    const message = String(attempt.error?.message || attempt.error);
    const known = /known (?:inherited|global) tools: (.*)$/.exec(message)?.[1];
    if (known !== undefined) {
      const knownSet = new Set(known.split(",").map((item) => item.trim()).filter(Boolean));
      const narrowed = applicable.filter((name) => knownSet.has(name));
      ignored.push(...applicable.filter((name) => !knownSet.has(name)));
      applicable = narrowed;
      attempt = narrowed.length > 0
        ? tryRestrict(mode, narrowed)
        : { ok: true, receipt: null };
    }
    if (!attempt.ok) {
      return failure(`裁剪节点交互面失败：${String(attempt.error?.message || attempt.error).slice(0, 200)}`, {
        reason: "restrict_failed", sessionId,
        denied: allowMode ? denylist.filter((name) => !allowSet.has(name)) : applicable,
        ...(allowMode ? { allow: applicable } : {}),
        verifiedAbsent: [], guarded: [], ignored, missing: [...denylist],
      });
    }
  }
  const effectiveDeny = allowMode ? verificationNames : applicable;

  // 回读复核覆盖「全部请求的 deny 名单」，包括 restrict 报未知而 ignored 的名字：
  // 未知只是 restrict 的说法，必须以工具面 get 的真实结果为准；任何不确定都 fail-closed。
  if (typeof tools.get !== "function") {
    return failure("tools.get unavailable：裁剪后无法回读复核", {
      reason: "tools_get_unavailable", sessionId, denied: effectiveDeny,
      ...(allowMode ? { allow: applicable } : {}),
      verifiedAbsent: [], guarded: [], ignored, missing: [...denylist],
    });
  }
  const verifiedAbsent = [];
  const missing = [];
  for (const name of verificationNames) {
    let def;
    let unverified = false;
    try {
      def = tools.get(name, agent);
      if (def && typeof def.then === "function") {
        try { def.then(() => {}, () => {}); } catch { /* 吞掉异步拒绝 */ }
        unverified = true;
      }
    } catch {
      unverified = true;
    }
    if (!unverified && (def === undefined || def === null)) verifiedAbsent.push(name);
    else missing.push(name);
  }
  const { guarded, unguarded } = guardStillVisible(tools, agent, missing);
  if (unguarded.length > 0) {
    return failure(`裁剪后仍有工具无法确认已移除：${unguarded.join(", ")}`, {
      reason: "tool_surface_unverified", sessionId, denied: effectiveDeny,
      ...(allowMode ? { allow: applicable } : {}),
      verifiedAbsent, guarded, ignored, missing: unguarded,
    });
  }
  let roleSchema = null;
  if (role) {
    roleSchema = narrowClusterTaskSchema({ tools, agent, role });
    if (roleSchema && roleSchema.ok === false) {
      return failure(`角色动作 schema 收窄失败：${roleSchema.reason}`, {
        reason: roleSchema.reason, sessionId, denied: effectiveDeny,
        ...(allowMode ? { allow: applicable } : {}),
        verifiedAbsent, guarded, ignored, missing: [], roleSchema,
      });
    }
  }
  const sendTargetGuard = SEND_TARGET_GUARD_ROLES.has(role) && !effectiveDeny.includes("send_message")
    ? installLeaderSendMessageGuard(tools, isLeaderSendTargetAllowed)
    : false;
  return {
    ok: true, denied: effectiveDeny, ...(allowMode ? { allow: [...applicable] } : {}),
    verifiedAbsent, guarded, ignored, missing: [],
    ...(roleSchema ? { roleSchema: { role: roleSchema.role, applied: roleSchema.applied, ...(roleSchema.actions ? { actions: roleSchema.actions } : {}), ...(roleSchema.reason ? { reason: roleSchema.reason } : {}) } } : {}),
    ...(sendTargetGuard ? { sendTargetGuard: true } : {}),
  };
}

/**
 * 受管成员专用身份文案：中文精简版，只说明唯一交付方式——最终答案由宿主自动回传给派活的
 * 上级。成员的工具面已裁掉通信/队列工具，文案不重复列出英文禁令，也不硬编码根 agent 名。
 * @param {{self?: string, parent?: string|null}} names 宿主 namesOf 给出的模型可见名字
 */
export function memberIdentityGuidanceText({ self } = {}) {
  const raw = typeof self === "string" ? self : "";
  const selfName = raw
    .replace(/[\u0000-\u001f\u007f]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 120) || "unknown-member";
  return `你是受管执行成员（名字：${selfName}）：最终结果直接写在最终回复里，会自动交回给派活的上级。只做上级交给你的子任务，在任务边界内交付；不派工、不自验、不代签、不对外承诺；最终接受不由你决定。`;
}

/** namesOf 是宿主权威身份源；取不到时退回 session/agent id，绝不伪造父子名字。 */
function memberNamesForGuidance(ctx, agent, sessionId) {
  try {
    const subagents = getService(ctx, "subagents");
    if (subagents && typeof subagents.namesOf === "function") {
      const names = subagents.namesOf(agent);
      if (names && typeof names.self === "string" && names.self) {
        return {
          self: names.self,
          parent: typeof names.parent === "string" && names.parent ? names.parent : null,
        };
      }
    }
  } catch {
    /* namesOf 失败不阻断已受管成员：文案退回 id 并仍禁止通信工具 */
  }
  const fallback = typeof agent?.id === "string" && agent.id ? agent.id : sessionId;
  return { self: fallback, parent: null };
}

/** 只认 agent.ctx 自己作用域上的 systemPrompt；root ctx 注册会变成全局，不能遮蔽宿主 context。 */
function agentSystemPrompt(agent) {
  const agentCtx = agent?.ctx;
  if (!agentCtx) return undefined;
  try {
    const direct = agentCtx.systemPrompt;
    if (direct && typeof direct.context === "function") return direct;
  } catch {
    /* 继续尝试 ctx.get */
  }
  try {
    const viaGet = typeof agentCtx.get === "function" ? agentCtx.get("systemPrompt") : undefined;
    if (viaGet && typeof viaGet.context === "function") return viaGet;
  } catch {
    /* 缺失按失败回执返回 */
  }
  return undefined;
}

/**
 * 为已接纳的受管团队成员替换宿主全局 `subagent:identity` context（同 agent scope 最近者
 * 生效），并组合角色价值观基线 + 用空段遮蔽宿主英文 `subagent:delegation`（其中「可以继续
 * 用 send_message 找其他 agent」与成员工具面矛盾）。必须同步注册，早于成员第一个模型 step
 * 的 prompt 装配。注册失败或拿不到释放函数一律 fail-closed 返回 ok:false（由 runner 把成员
 * surface 判失败并回收，不静默把成员当受管成功）；释放时一并清理 identity/遮蔽段与可选的
 * 宿主运行期 context 抑制器。
 * @returns {{ok:true, context:string, mechanism:string, order:number, required:boolean,
 *   interpolate:boolean, release:() => void}|{ok:false, context:string, reason:string, error:string}}
 */
export function installMemberGuidanceSync({ ctx, sessionId, agent: suppliedAgent = null, cards = null } = {}) {
  const fail = (reason, error) => ({
    ok: false,
    context: MEMBER_IDENTITY_CONTEXT,
    reason,
    error: String(error?.message || error || reason).slice(0, 400),
  });
  if (typeof sessionId !== "string" || !sessionId.trim()) return fail("missing_session", "missing sessionId");
  let agent = suppliedAgent;
  if (!agent) {
    const agents = getService(ctx, "agents");
    if (!agents || typeof agents.get !== "function") return fail("agents_unavailable", "agents.get unavailable");
    try {
      agent = agents.get(sessionId);
    } catch (error) {
      return fail("agent_resolve_failed", error);
    }
  }
  if (!agent || typeof agent !== "object") return fail("agent_unresolved", `找不到成员会话 ${sessionId} 的活 agent`);
  const systemPrompt = agentSystemPrompt(agent);
  if (!systemPrompt) {
    return fail("system_prompt_unavailable", "成员 agent.ctx 没有可注册 context 的 systemPrompt");
  }
  let order = SUBAGENT_DELEGATION_ORDER;
  try {
    if (typeof systemPrompt.getContextOrder === "function") {
      const value = systemPrompt.getContextOrder("SUBAGENT_DELEGATION");
      if (Number.isFinite(value)) order = value;
    }
  } catch {
    /* 用 dsh-system-prompt 0.3.x 的稳定序号兜底 */
  }
  let dispose;
  try {
    dispose = systemPrompt.context({
      name: MEMBER_IDENTITY_CONTEXT,
      order,
      required: true,
      interpolate: false,
      text: (assembleContext) => {
        const target = assembleContext && assembleContext.agent ? assembleContext.agent : agent;
        let identity;
        try {
          identity = memberIdentityGuidanceText(memberNamesForGuidance(ctx, target, sessionId));
        } catch {
          identity = memberIdentityGuidanceText({ self: typeof target?.id === "string" ? target.id : sessionId });
        }
        try {
          return `${identity}\n\n${valuesRoleBlock("worker", { cards })}`;
        } catch {
          return identity;
        }
      },
    });
  } catch (error) {
    return fail("guidance_register_failed", error);
  }
  if (typeof dispose !== "function") {
    return fail("guidance_unregister_unavailable", "systemPrompt.context 未返回同步释放函数");
  }
  // 宿主 subagent:delegation 已在子代理 own 层注册（同名再注册会抛 duplicate），
  // 它是 optional（非 required）context，统一由下方 suppressRuntimeContext() 抑制，不再重复注册。
  // 可选：抑制宿主运行期 context（若宿主提供该入口）；失败不阻断受管身份安装。
  let disposeSuppress;
  try {
    if (typeof systemPrompt.suppressRuntimeContext === "function") {
      const suppressed = systemPrompt.suppressRuntimeContext();
      if (typeof suppressed === "function") disposeSuppress = suppressed;
    }
  } catch {
    /* 可选能力失败按缺失处理 */
  }
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    for (const fn of [dispose, disposeSuppress]) {
      if (typeof fn !== "function") continue;
      try {
        fn();
      } catch {
        /* 继续释放其余句柄 */
      }
    }
  };
  return {
    ok: true,
    context: MEMBER_IDENTITY_CONTEXT,
    mechanism: "agent.ctx.systemPrompt.context",
    order,
    required: true,
    interpolate: false,
    release,
  };
}
