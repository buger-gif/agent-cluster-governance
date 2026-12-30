/**
 * tools-common.js — cluster_* 工具层共享的低层 helper（纯函数/错误归一/身份/渲染小件）。
 *
 * 从 tools.js 下沉，供 tools.js 与各 tools-*.js 模块复用；不反向 import tools.js，避免循环依赖。
 * 外部调用方仍从 tools.js 导入这些符号（tools.js 做 re-export）。
 */
import { actorFromTool } from "./actor.js";
import {
  isLegacyTeamGovernanceViolation, teamGovernanceViolations,
} from "./team-governance-history.js";

/** task-30：工作区能力边界错误码（工具层可见）。 */
export const CROSS_WORKSPACE_CODE = "execution_agent_no_cross_workspace";

/** 工具层自有失败码：不依赖 contracts.js，REST/面板可按字符串分流。 */
const TOOL_FAILURE_CODES = Object.freeze({
  CAMPAIGN_NOT_FOUND: "campaign_not_found",
  CAMPAIGN_ARCHIVED: "campaign_archived",
  INVALID_ARGUMENT: "invalid_argument",
  INSTANCE_NOT_READY: "instance_not_ready",
  READ_ONLY_INSTANCE: "read_only_instance",
  INTERNAL_ERROR: "internal_error",
});

/** list 可接受的状态过滤值（引擎实际 campaign 状态 + active 别名）。 */
export const TASK_LIST_STATUS_VALUES = Object.freeze([
  "planned", "planning", "running", "listening", "awaiting-human", "deferred", "paused",
  "blocked", "completed", "cancelled", "delivered", "accepted", "rejected", "failed",
]);
export const TASK_LIST_STATUS_ALIASES = Object.freeze(["active"]);
export const TEAM_LIST_STATUS_VALUES = Object.freeze(["active", "draining", "retired", "all"]);

function goalHasManyUnits(goal) {
  const domains = new Set((goal.match(/[a-z0-9][a-z0-9-]*\.(?:com|cn|net|app|io|co)\b/gi) || []).map((s) => s.toLowerCase()));
  return domains.size >= 3 || (/(全部|逐个|每个|批量|一批|多个|多款|多应用|全量)/.test(goal) && /(应用|app|接口|路由|域名|业务线|小程序|模块|文件|对象|页面|表|脚本)/i.test(goal));
}

function duplicateItemsHint(items) {
  if (!Array.isArray(items) || items.length <= 1) return null;
  const seen = new Set();
  let duplicate = false;
  for (const item of items) {
    const key = typeof item === "string" ? item.trim() : JSON.stringify(item);
    if (seen.has(key)) duplicate = true;
    seen.add(key);
  }
  return duplicate ? { code: "items_duplicate", text: "items 存在重复项：同一分片可能被重复领取，建 batch 工作池前先去重（一片一单位、语义化且唯一）。" } : null;
}

/** 确定性、非阻塞的派单构型建议（只看输入结构与文本特征，不拦截、不改既有行为）。 */
export function constructTaskHints(input = {}) {
  const hints = [];
  if (!input || typeof input !== "object") return hints;
  const goal = typeof input.goal === "string" ? input.goal : "";
  const config = typeof input.config === "string" ? input.config : "";
  const teamId = typeof input.teamId === "string" ? input.teamId : "";
  const boundary = input.boundary && typeof input.boundary === "object" ? input.boundary : {};
  const workerLimit = boundary.workerLimit;
  if (config === "single" && !input.planId && !teamId && goalHasManyUnits(goal)) {
    hints.push({ code: "construction_suggests_batch_or_team", text: "目标呈现多单位/批量同构特征：若为同构多片（mapreduce），统一用 batch(items) 交常驻团队 next 原子领片（防重复领取）；teamId+workerLimit 仅用于固定预分片（无原子领片）；不建议用 single 逐项堆叠。" });
  }
  const duplicateHint = duplicateItemsHint(input.items);
  if (duplicateHint) hints.push(duplicateHint);
  if (teamId && workerLimit !== undefined && Number(workerLimit) > 2) {
    hints.push({ code: "worker_limit_high", text: "团队交办 workerLimit 偏高：宿主全局 subagent 并发上限 10（团队 worker 与普通 subagent 共享），建议每队 workerLimit 1～2、并行团队数≤5，不要靠调大 maxActiveSessions（不手改 profile 配置）。" });
  }
  if (goal.length >= 40 && !/skill/i.test(goal) && config !== "watch") {
    hints.push({ code: "skill_refs_should_be_named", text: "任务书只写应用/目标自身数据与完成标准；规则已在任务书或工作区规则文件中给出，直接按任务书与规则文件执行，无需调用 skill 工具。" });
  }
  return hints;
}

function textBlock(text) {
  return { type: "text", text };
}

/** 统一错误文案：中文说明 + `code=…, status=…`（有才输出，不编造）。 */
export function errorText(prefix, error) {
  const message = typeof error === "string"
    ? error
    : (error?.error || error?.message || "未知错误");
  const meta = [];
  if (error && typeof error === "object") {
    if (error.code) meta.push(`code=${error.code}`);
    if (Number.isInteger(error.status)) meta.push(`status=${error.status}`);
  }
  return `${prefix}：${message}${meta.length ? `（${meta.join(", ")}）` : ""}`;
}

/**
 * 失败提示：至少给「等就绪重试 / 改配置 / 去审批」之一，方便调用方不靠猜。
 * 只返回短句数组，避免把内部堆栈或路径带进输出。
 */
function failureFixHints(code, status, mode = "write") {
  if (code === TOOL_FAILURE_CODES.READ_ONLY_INSTANCE || status === 423) {
    return ["实例处于只读 quarantine：按面板健康提示修复后重启 agent-cluster 插件，再重试"];
  }
  if (code === "owner_unavailable") {
    return [
      "owner/项目负责人会话已失活：由接手的在岗 primary 项目负责人在会话里用 cluster_user_action action=rebind_supervisor 换绑，或在面板用管理入口换绑",
      "换绑成功后由接手的项目负责人继续该节点",
    ];
  }
  if (code === TOOL_FAILURE_CODES.INSTANCE_NOT_READY || status === 503) {
    return ["实例未就绪：等初始化完成后重试；若持续未就绪，改配置（工作区/目录权限/模型）后重启插件"];
  }
  if (code === TOOL_FAILURE_CODES.CAMPAIGN_NOT_FOUND || status === 404) {
    return ["确认任务 id 或 campaign id 后重试（可用 cluster_task action=list 查看当前任务）"];
  }
  if (code === TOOL_FAILURE_CODES.CAMPAIGN_ARCHIVED || status === 410) {
    return ["campaign 已归档：只读查询/导出请使用归档副本；新动作请新建 campaign"];
  }
  if (code === "human_grant_required") {
    return ["该动作需要人类授权：请用户在本会话明确授权，由项目负责人理解本轮意图后调用 cluster_user_action 提交；也可在面板以已验证身份处理"];
  }
  if (code === "cancel_reason_required") {
    return [
      "停止前先用 cluster_task action=view 看影响，在 reason 写清为什么停",
      "reason 里同时说明残留单元与后续去向（trim 后 1..500 字）；不需要 confirmCancel",
    ];
  }
  if (status === 403 || status === 409 || status === 422 || code === TOOL_FAILURE_CODES.INVALID_ARGUMENT) {
    return ["检查当前角色、权限、参数与 campaign/目标状态后重试：details/text 里有引擎返回的结构化原因"];
  }
  if (mode === "read") {
    return ["稍后重试；若持续失败，查看面板健康页与 error 文本"];
  }
  return ["稍后重试；若持续失败，改配置或查看面板健康页与 details"];
}

/** 失败返回值：同时给出可读 text 与结构化 code/status（JSON-safe，无 undefined 占位）。 */
export function failure(prefix, error, extra = {}) {
  const value = { ok: false, text: errorText(prefix, error) };
  if (error && typeof error === "object") {
    if (error.code) value.code = String(error.code);
    if (Number.isInteger(error.status)) value.status = error.status;
  }
  const message = typeof error === "string" ? error : (error?.error || error?.message || "未知错误");
  value.error = String(message);
  value.fixHints = Array.isArray(error?.fixHints) && error.fixHints.length
    ? error.fixHints.map(String).slice(0, 8)
    : failureFixHints(value.code || TOOL_FAILURE_CODES.INTERNAL_ERROR, value.status || 500);
  if (error && typeof error === "object" && error.details !== undefined) value.details = error.details;
  return { ...value, ...extra };
}

/** 写工具 throw 归一：就绪/quarantine 走专用码，未知异常归 internal_error（不伪装成功）。 */
function normalizeWriteFailure(error) {
  const raw = typeof error?.code === "string" ? error.code : "";
  const status = Number.isInteger(error?.status) ? error.status : null;
  if (status === 423 || /quarantine|read.?only/i.test(raw)) return TOOL_FAILURE_CODES.READ_ONLY_INSTANCE;
  if (status === 503 || ["instance_not_ready", "instance_initializing", "plugin_disposed"].includes(raw)) {
    return TOOL_FAILURE_CODES.INSTANCE_NOT_READY;
  }
  return raw || TOOL_FAILURE_CODES.INTERNAL_ERROR;
}

/** 把 throw 出来的错误（PluginNotReadyError/ConstraintError/ActorError/QuarantineError）转成失败返回值。 */
function caughtFailure(prefix, error) {
  const message = String(error?.message || error);
  const code = normalizeWriteFailure(error);
  const status = Number.isInteger(error?.status)
    ? error.status
    : (code === TOOL_FAILURE_CODES.READ_ONLY_INSTANCE ? 423
      : code === TOOL_FAILURE_CODES.INSTANCE_NOT_READY ? 503 : 500);
  const value = {
    ok: false,
    code,
    status,
    error: message,
    text: `${prefix}：${message}（code=${code}, status=${status}）`,
    fixHints: failureFixHints(code, status),
  };
  if (error?.details !== undefined) value.details = error.details;
  return value;
}

/**
 * DSH 输出校验要求 lossless JSON：undefined / Infinity / NaN / BigInt 会让
 * "JSON 往返"不相等（工具会报 value is not lossless JSON）。引擎对象里偶尔会带
 * undefined 字段（例如未设置的可选属性），这里统一做一次深度清洗。
 */
export function toLosslessJson(value, seen = new WeakSet()) {
  if (value === null || typeof value === "string" || typeof value === "boolean") return value;
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value === "bigint") return value.toString();
  if (typeof value !== "object") return undefined;
  if (seen.has(value)) return undefined;
  seen.add(value);
  if (Array.isArray(value)) {
    const out = value.map((item) => {
      const clean = toLosslessJson(item, seen);
      return clean === undefined ? null : clean;
    });
    seen.delete(value);
    return out;
  }
  const out = {};
  for (const [key, item] of Object.entries(value)) {
    const clean = toLosslessJson(item, seen);
    if (clean !== undefined) out[key] = clean;
  }
  seen.delete(value);
  return out;
}

/** 写工具 execute 外壳：未就绪/参数异常一律转结构化失败，不让 PluginNotReadyError 穿透 output.schema。 */
export function writeExecute(prefix, handler, failureDefaults = {}) {
  return async function execute(args, exec) {
    try {
      return toLosslessJson(await handler(args, exec));
    } catch (error) {
      return { ...caughtFailure(prefix, error), ...failureDefaults };
    }
  };
}

export function toolRender(_args, value) {
  return [textBlock(value?.text || "")];
}

/** 控制类失败保留 engine 的动作/投递字段，调用方才能区分「动作失败」与「投递失败」。 */
export function pickControlFields(source) {
  const out = {};
  if (!source || typeof source !== "object") return out;
  for (const key of ["nodeId", "delivery", "deliveryFailed", "reason", "attempt", "revision"]) {
    if (source[key] !== undefined) out[key] = source[key];
  }
  return out;
}

/** 工具自己的参数/状态失败：与 caughtFailure 同一形状，便于调用方按 code 分流。 */
export function structuredFailure(prefix, code, status, message) {
  return {
    ok: false,
    code,
    status,
    error: String(message),
    text: `${prefix}：${String(message)}（code=${code}, status=${status}）`,
    fixHints: failureFixHints(code, status),
  };
}

/** 工具身份：exec.agent 存在时归一为 actor；缺失时返回 null（不伪造身份）。 */
export function actorOrNull(exec) {
  try {
    return actorFromTool(exec);
  } catch {
    return null;
  }
}

/** 工具调用者会话 id：与 actorFromTool 同源（sessionId 优先，其次 id）。 */
export function agentSessionId(agent) {
  if (!agent || typeof agent !== "object") return null;
  for (const value of [agent.sessionId, agent.id]) {
    if (typeof value !== "string") continue;
    const id = value.trim();
    if (id && id.length <= 160 && !/[\s\u0000-\u001F\u007F]/.test(id)) return id;
  }
  return null;
}

/** W80：取调用者 sessionId（exec.agent 的既有扁平字段 + DSH Agent.session.id 兜底）。 */
export function projectOwnerToolCallerSessionId(agent) {
  const direct = agentSessionId(agent);
  if (direct) return direct;
  const nested = agent && agent.session && typeof agent.session.id === "string" ? agent.session.id.trim() : "";
  if (nested && nested.length <= 160 && !/[\s\u0000-\u001F\u007F]/.test(nested)) return nested;
  return null;
}

/**
 * W80 P1 纠偏：DENY-BY-DEFAULT 停机工具闸门。身份只取宿主 exec.agent（sessionId/sessionId 嵌套），
 * 不看参数自述。停机项目负责人调用本插件注册的任何工具（含只读/workspace）都返回 409 projectOwner_stood_down；
 * 恢复只走项目负责人原生会话短令（agent/inbox/inserted），不是工具。正常项目负责人/非项目负责人不受影响。
 */
export function projectOwnerStoodDownToolBlock(engine, exec) {
  if (!engine || typeof engine.isProjectOwnerStoodDown !== "function") return null;
  let sessionId = null;
  try { sessionId = projectOwnerToolCallerSessionId(exec && exec.agent); } catch { sessionId = null; }
  if (!sessionId) return null;
  let stopped = false;
  try { stopped = engine.isProjectOwnerStoodDown(sessionId) === true; } catch { stopped = false; }
  if (!stopped) return null;
  const error = "项目负责人已由用户停机（projectOwner_stood_down）：本插件所有 cluster_* / cluster_workspace_* 工具（含只读）在停机期间均不可用。须用户在该项目负责人原生会话明确说恢复/继续才能解除。";
  return {
    ok: false,
    code: "projectOwner_stood_down",
    status: 409,
    error,
    text: error,
    summary: error,
    errors: [error],
    fixHints: ["等用户在项目负责人原生会话里明确说恢复/继续后再试；项目负责人自己不能绕过停机态"],
  };
}

/**
 * W80 P1：所有由本插件注册的工具（cluster_* 与 cluster_workspace_*）统一外层包装；
 * 在参数校验/any 业务 handler 之前先查停机态，新增工具自动覆盖，不靠逐个工具记得加闸。
 */
export function withClusterStanddownGate(definition, engine) {
  if (!definition || typeof definition.execute !== "function") return definition;
  return {
    ...definition,
    execute: async (args, exec) => {
      const blocked = projectOwnerStoodDownToolBlock(engine, exec);
      if (blocked) return blocked;
      return definition.execute(args, exec);
    },
  };
}

/** 宿主 live Agent 当前显式选择的模型；只接受真实 {provider, model}，不按模型名猜。 */
function normalizeHostModel(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const provider = typeof raw.provider === "string" ? raw.provider.trim() : "";
  const model = typeof raw.model === "string" ? raw.model.trim() : "";
  if (!provider || !model) return null;
  return {
    provider,
    model,
    ...(typeof raw.reasoningEffort === "string" && raw.reasoningEffort.trim()
      ? { reasoningEffort: raw.reasoningEffort.trim() } : {}),
  };
}

/** 经引擎读取宿主 live Agent 的当前显式模型（0.4 走 agent.model.current()），绝不猜。 */
export async function hostModelForExec(agent, engine) {
  const sessionId = projectOwnerToolCallerSessionId(agent);
  if (sessionId && typeof engine?.resolveSessionModel === "function") {
    try { return normalizeHostModel(await engine.resolveSessionModel(sessionId)); } catch { return null; }
  }
  return null;
}

/** 非空字符串才算可用：空白工作区路径按缺失处理（fail-closed）。 */
export function nonEmptyString(value) {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed || null;
}

/**
 * task-30：只读扫描现有 campaign 的节点执行会话 id（running/completed/failed 都算）。
 * 找不到就放行：引擎没有 list/get、读取失败一律返回 null（调用方据此不拦），
 * 只有“确认调用者就是某个执行节点会话”时才拒绝跨工作区。
 */
export function collectExecutionSessionIds(engine) {
  const ids = new Set();
  try {
    const summaries = typeof engine?.list === "function" ? engine.list() : null;
    if (!Array.isArray(summaries)) return ids;
    for (const item of summaries) {
      const id = typeof item === "string" ? item : item?.id;
      if (typeof id !== "string" || !id) continue;
      const campaign = typeof engine?.get === "function" ? engine.get(id) : null;
      for (const node of Array.isArray(campaign?.nodes) ? campaign.nodes : []) {
        if (typeof node?.sessionId === "string" && node.sessionId) ids.add(node.sessionId);
      }
    }
  } catch {
    return null;
  }
  return ids;
}

/** campaign 归档态：终态只读，不得再被当作"不存在"或悄悄当成功。 */
export function isArchivedCampaign(campaign) {
  if (!campaign || typeof campaign !== "object") return false;
  return campaign.archived === true || (campaign.archived !== null && typeof campaign.archived === "object")
    || Boolean(campaign.archivedAt) || campaign.status === "archived";
}

/**
 * 身份解析：默认只认 exec.agent（actorFromTool）。
 * 宿主/测试可通过 createClusterTools({resolveActor}) 注入“已验证人类”身份（如面板 actor），
 * 缺省不注入；注入返回空值按匿名处理，抛错按 ActorError 原样渲染，都不伪造身份。
 */
export function makeIdentityResolver(resolveActor) {
  if (typeof resolveActor === "function") {
    return {
      actor(exec) {
        try {
          return resolveActor(exec) || null;
        } catch {
          return null;
        }
      },
      require(exec, prefix) {
        try {
          const actor = resolveActor(exec);
          if (!actor) {
            return {
              ok: false,
              value: failure(prefix, {
                error: "缺少可验证的调用者身份（宿主未注入 actor）",
                code: "missing_agent_identity",
                status: 401,
              }),
            };
          }
          return { ok: true, actor };
        } catch (error) {
          return { ok: false, value: caughtFailure(prefix, error) };
        }
      },
    };
  }
  return {
    actor(exec) {
      return actorOrNull(exec);
    },
    /** 必须身份的动作（approve/answer）：缺失时 fail-closed 401，而不是退回 legacy 人类桥。 */
    require(exec, prefix) {
      try {
        return { ok: true, actor: actorFromTool(exec) };
      } catch (error) {
        return { ok: false, value: caughtFailure(prefix, error) };
      }
    },
  };
}

/** 验收进度：完整 campaign 的 units 是数组，campaignSummary 的 units 是 "accepted/total" 字符串。 */
export function campaignUnitProgress(campaign) {
  const units = campaign?.units;
  if (Array.isArray(units)) {
    return { accepted: units.filter((u) => u?.status === "accepted").length, total: units.length };
  }
  if (typeof units === "string") {
    const match = /^\s*(\d+)\s*\/\s*(\d+)\s*$/.exec(units);
    if (match) return { accepted: Number(match[1]), total: Number(match[2]) };
  }
  const accepted = Number(campaign?.acceptedUnits ?? campaign?.scorecard?.acceptedUnits);
  const total = Number(campaign?.totalUnits ?? campaign?.scorecard?.totalUnits);
  if (Number.isFinite(accepted) && Number.isFinite(total)) return { accepted, total };
  return { accepted: 0, total: 0 };
}

/** P0 断点单行摘要：残留数、下一动作、负责人、恢复条件（旧 campaign 无 checkpoint 时不渲染）。 */
export function renderCheckpoint(checkpoint) {
  if (!checkpoint || typeof checkpoint !== "object") return "";
  const residual = Array.isArray(checkpoint.residualUnits) ? checkpoint.residualUnits : [];
  const total = Number.isFinite(checkpoint.residualUnitsTotal) ? checkpoint.residualUnitsTotal : residual.length;
  const ids = residual.slice(0, 5).map((unit) => `${unit?.id ?? "-"}${unit?.status ? `:${unit.status}` : ""}`).join(",");
  const owner = typeof checkpoint.owner === "string" && checkpoint.owner.trim()
    ? checkpoint.owner
    : (checkpoint.owner && typeof checkpoint.owner === "object"
      ? (checkpoint.owner.principalId || checkpoint.owner.id || checkpoint.owner.kind || "projectOwner")
      : (checkpoint.owner ? String(checkpoint.owner) : "projectOwner"));
  const label = checkpoint.kind === "paused" ? "已暂停" : checkpoint.kind === "cancelled" ? "已取消" : String(checkpoint.kind || "-");
  return `检查点（自动事实快照·${label}${checkpoint.at ? ` @${checkpoint.at}` : ""}）：残留 ${total} 单元` +
    `${ids ? `（${ids}${total > 5 ? "…" : ""}）` : ""}` +
    ` · 下一步提示：${checkpoint.nextAction || "-"}` +
    ` · 记录负责人：${owner}` +
    ` · 恢复条件提示：${checkpoint.resumeCondition || "-"}` +
    "（自动快照不是完整人工断点）";
}

/** W73：引擎在取消落状态前生成的 cancelImpact，工具回执追加一行供复盘。 */
export function renderCancelImpact(impact) {
  if (!impact || typeof impact !== "object") return "";
  const units = impact.units && typeof impact.units === "object" ? impact.units : {};
  const tokens = impact.tokens && typeof impact.tokens === "object" ? impact.tokens : {};
  const nodes = impact.nodes && typeof impact.nodes === "object" ? impact.nodes : {};
  const accepted = Number.isFinite(units.accepted) ? units.accepted : 0;
  const total = Number.isFinite(units.total) ? units.total : 0;
  const running = Number.isFinite(nodes.running) ? nodes.running : 0;
  const queued = Number.isFinite(nodes.queued) ? nodes.queued : 0;
  const unknownReceipts = Number.isFinite(tokens.unknownReceipts) ? tokens.unknownReceipts : 0;
  let tokenText;
  if (Number.isFinite(tokens.total)) {
    tokenText = `tokens ${tokens.total}`;
    if (tokens.unknown === true) {
      const coverageIncomplete = tokens.coverageIncomplete === true;
      let detail;
      if (tokens.unmetered === true) detail = "未计量";
      else if (coverageIncomplete) detail = unknownReceipts > 0 ? `覆盖不完整，unknown 收据 ${unknownReceipts} 笔` : "覆盖不完整（收据缺口/待结算）";
      else detail = unknownReceipts > 0 ? `unknown 收据 ${unknownReceipts} 笔` : "有未知用量";
      tokenText += `（已知下界，${detail}未当 0）`;
    }
  } else {
    tokenText = "tokens 未知（未计量，不记 0）";
  }
  return `取消影响：已 accepted 单元 ${accepted}/${total} · 当前累计 ${tokenText} · 在飞 ${running} / 排队 ${queued} 个节点`;
}

/** 按需读取汇报的条数上限（schema 子集不支持 minimum/maximum，execute 里校验/收紧）。 */
export const REPORT_READ_MAX = 50;

/**
 * 汇报投递计数：inbox 是正常终态，不计入 pending/failed。
 * 旧条目没有 deliveryState 时仍按 pending 口径，与 campaignSummary 的既有约定一致。
 */
export function reportDeliveryCounts(reports) {
  const list = Array.isArray(reports) ? reports : [];
  const counts = { total: list.length, delivered: 0, inbox: 0, pending: 0, failed: 0, suppressed: 0, other: 0 };
  for (const report of list) {
    if (!report || typeof report !== "object") {
      counts.other += 1;
      continue;
    }
    const state = typeof report.deliveryState === "string" ? report.deliveryState : "";
    if (state === "delivered") counts.delivered += 1;
    else if (state === "inbox") counts.inbox += 1;
    else if (state === "failed") counts.failed += 1;
    else if (state === "suppressed") counts.suppressed += 1;
    else if (!state || state === "pending" || state === "retrying") counts.pending += 1;
    else counts.other += 1;
  }
  return counts;
}

/** 团队治理违规历史的人读明细与下一步（cluster_team list 与 cluster_task view 共用，避免渲染口径漂移）。 */
export function teamViolationHistoryLines(team) {
  const violations = teamGovernanceViolations(team);
  if (!violations.length) return [];
  const lines = [`治理违规历史 ${violations.length} 条（持久保留，重启不清空）：`];
  for (const violation of violations.slice(-8)) {
    if (isLegacyTeamGovernanceViolation(violation)) {
      const bits = ["旧历史信息缺失（旧交办仅可证 stopReason=team_governance_violation，无细分违规字段）"];
      if (violation?.assignmentId) bits.push(`assignment ${violation.assignmentId}`);
      bits.push(`at ${violation?.at || "未知"}`);
      lines.push(`- ${bits.join("｜")}`);
      continue;
    }
    lines.push(
      `- ${violation.code}｜subagent ${violation.subagentId || "-"}` +
        `${violation.tool ? `｜tool ${violation.tool}` : ""}` +
        `${violation.callId ? `｜callId ${violation.callId}` : ""}` +
        `｜at ${violation.at}`,
    );
  }
  if (violations.length > 8) lines.push(`…其余 ${violations.length - 8} 条未展开`);
  lines.push("提示：以上为历史审计记录，不影响后续交办；新交办按交付与终局报告独立结算。");
  return lines;
}

/** 按需读完整汇报：倒序、只投影白名单字段，不把 ackNonce/messageId 等内部字段带出。 */
function reportReadView(report) {
  const value = report && typeof report === "object" ? report : {};
  const state = typeof value.deliveryState === "string" && value.deliveryState ? value.deliveryState : "missing";
  return {
    id: value.id == null ? "" : String(value.id),
    kind: value.kind == null ? "" : String(value.kind),
    at: value.at == null ? "" : String(value.at),
    deliveryState: state,
    text: value.text == null ? "" : String(value.text),
  };
}

export function renderReportDetails(reports, limit) {
  const list = (Array.isArray(reports) ? reports : []).slice(-limit).reverse().map(reportReadView);
  if (!list.length) return "最近汇报详情（倒序）：暂无汇报。";
  const lines = [`最近汇报详情（倒序，最新在前，最多 ${limit} 条）：`];
  list.forEach((report, index) => {
    lines.push(`#${index + 1} id=${report.id || "-"} · at=${report.at || "-"} · kind=${report.kind || "-"} · deliveryState=${report.deliveryState}`);
    lines.push(report.text || "（无正文）");
  });
  return lines.join("\n");
}

/** units[] 归一：writeScope/dependsOn 同时接受字符串与数组；其余字段原样透传。
 *  非法值不在这里猜，交给 engine/planner 报可读错误（fail-closed 在计划期）。 */
export function normalizeUnitSpec(unit) {
  if (!unit || typeof unit !== "object" || Array.isArray(unit)) return unit;
  const next = { ...unit };
  if (typeof unit.writeScope === "string") next.writeScope = [unit.writeScope];
  if (typeof unit.dependsOn === "string") next.dependsOn = [unit.dependsOn];
  return next;
}
