/**
 * owner-behavior.js — 项目负责人执行行为观察与软提醒（自 engine.js 拆出，保持复杂度棘轮）。
 * 仅统计在岗 primary Owner 根会话；真实派工只认成功回执；不拦截工具、不落状态。
 */
import { ownerDispatchCheckText } from "./occupancy-prompt.js";

const OWNER_DISPATCH_TOOL_NAMES = new Set(["subagent", "subagent_fork"]);
const EXEC_WINDOW = 30 * 60 * 1000;
const EXEC_MIN = 25;
const EXEC_CD = 60 * 60 * 1000;
const RULE_WINDOW = 2 * 60 * 60 * 1000;
const RULE_MIN = 4;
const RULE_CD = 2 * 60 * 60 * 1000;
const TRACK_LIMIT = 64;

/** 是否把执行真正交给别的执行体；只有拿到成功回执后才计入行为窗口。 */
function isOwnerDispatchCall(toolName, args) {
  if (OWNER_DISPATCH_TOOL_NAMES.has(toolName)) return true;
  if (toolName !== "cluster_task" || !args || typeof args !== "object") return false;
  const action = args.action == null ? "start" : String(args.action);
  if (action === "plan") return typeof args.teamId === "string" && args.teamId.trim().length > 0;
  if (action === "start") {
    return (Array.isArray(args.items) && args.items.length > 0)
      || (typeof args.teamId === "string" && args.teamId.trim().length > 0)
      || (typeof args.planId === "string" && args.planId.trim().length > 0);
  }
  return false;
}

/**
 * 真实成功回执判定。失败/拒绝不算；成功必须匹配当前工具渲染给模型的文案：
 * - 原生 subagent / subagent_fork：`started subagent <childId>`（或 background subagent job）；
 * - cluster_task start teamId：`已向常驻 Leader「…」交办 …`（引擎兜底 `已向团队 … 交办`）；
 * - cluster_task start planId：`已启用 WorkPlan …` 或 `已按 WorkPlan … 启用任务 …`；
 * - cluster_task start items / 普通交办：`已交办 …`；
 * - cluster_task plan teamId：`已向规划团队 … 交办规划 …`。
 */
function isOwnerDispatchSuccess(toolName, args, text) {
  const content = String(text || "").trim();
  if (OWNER_DISPATCH_TOOL_NAMES.has(toolName)) {
    return /^started (?:background subagent job|subagent)\s+\S+/.test(content);
  }
  if (toolName !== "cluster_task") return false;
  const action = args?.action == null ? "start" : String(args.action);
  if (action === "plan") return /^(?:已向规划团队|已把规划交给)/.test(content);
  if (action !== "start") return false;
  return /^(?:已交办|已向常驻 Leader|已向团队|已启用 WorkPlan|已按 WorkPlan)/.test(content);
}

function parseOwnerToolArgs(args) {
  let parsed = args;
  if (typeof args === "string") {
    try { parsed = JSON.parse(args); } catch { parsed = {}; }
  }
  return parsed && typeof parsed === "object" ? parsed : {};
}

function trackFor(engine, sessionId, nowMs) {
  if (!engine._ownerBehaviorTrack) engine._ownerBehaviorTrack = new Map();
  let tr = engine._ownerBehaviorTrack.get(sessionId);
  if (!tr) {
    if (engine._ownerBehaviorTrack.size >= TRACK_LIMIT) {
      engine._ownerBehaviorTrack.delete(engine._ownerBehaviorTrack.keys().next().value);
    }
    tr = { execEvents: [], ruleWrites: [], lastExecRemindAt: 0, lastRuleRemindAt: 0, lastActivityAt: nowMs };
    engine._ownerBehaviorTrack.set(sessionId, tr);
  }
  return tr;
}

function rememberDispatchCandidate(tr, { callId, name, args, nowMs }) {
  if (typeof callId !== "string" || !callId || !isOwnerDispatchCall(name, args)) return;
  if (!tr.pendingDispatch) tr.pendingDispatch = new Map();
  if (tr.pendingDispatch.size >= TRACK_LIMIT) {
    tr.pendingDispatch.delete(tr.pendingDispatch.keys().next().value);
  }
  tr.pendingDispatch.set(callId, { name, args, at: nowMs });
}

function recordRuleWrite(tr, name, args, nowMs) {
  if (!["write", "edit", "apply_patch"].includes(name)) return;
  const rawPath = String(args.file_path || args.path || args.filePath || "");
  const base = rawPath ? rawPath.split("/").pop() : "";
  const isRuleName = /(?:preflight|rate_guard|policy|rules?)/i.test(base) && /\.(?:py|js|mjs|cjs|sh|json)$/.test(base);
  if (base === "AGENTS.md" || isRuleName) tr.ruleWrites.push({ at: nowMs, base });
}

function maybeInjectOwnerReminders(engine, tr, sessionId, nowMs) {
  let reminders = 0;
  const execCount = tr.execEvents.filter((ev) => ev.name !== "delegate").length;
  const delegateCount = tr.execEvents.filter((ev) => ev.name === "delegate").length;
  if (execCount >= EXEC_MIN && delegateCount === 0 && (nowMs - tr.lastExecRemindAt) >= EXEC_CD) {
    const mins = Math.max(1, Math.round((nowMs - tr.execEvents[0].at) / 60000));
    const ok = engine._injectOwnerSoftReminder(sessionId, `exec-drift-${sessionId}`,
      `【负责人提醒】最近约 ${mins} 分钟，你在本会话直接执行了 ${execCount} 次命令或文件修改，期间没有成功派工或派子代理。请按判据核对：其中若有需独立交付或复核的执行工作，或生产/不可逆变更，停下自办、按检查卡派工；若只是对话、负责人职责、一步轻量动作或无语义小修，继续；安全/授权不清停问。\n${ownerDispatchCheckText()}`,
      "plugin-owner-exec-drift");
    if (ok) { tr.lastExecRemindAt = nowMs; reminders += 1; }
  }
  if (tr.ruleWrites.length >= RULE_MIN && (nowMs - tr.lastRuleRemindAt) >= RULE_CD) {
    const names = [...new Set(tr.ruleWrites.map((ev) => ev.base))].slice(0, 6).join("、");
    const ok = engine._injectOwnerSoftReminder(sessionId, `rule-churn-${sessionId}`,
      `【负责人提醒】过去约 2 小时，你修改了 ${tr.ruleWrites.length} 次规则/策略文件（${names}）。请核对：放宽限制或修改规则是否有用户明确授权；相关 guard、脚本与参数是否同步生效。正常规则迭代可忽略。`,
      "plugin-owner-rule-churn");
    if (ok) { tr.lastRuleRemindAt = nowMs; reminders += 1; }
  }
  return reminders;
}

/** 记录一次 Owner 工具调用；仅在已确认在岗 primary 根会话后由 engine 调用。 */
export function observeOwnerToolCall(engine, { sessionId, toolName, args = {}, callId = null, nowMs } = {}) {
  const name = typeof toolName === "string" ? toolName : "";
  if (!name) return null;
  const tr = trackFor(engine, sessionId, nowMs);
  tr.lastActivityAt = nowMs;
  const parsed = parseOwnerToolArgs(args);
  tr.execEvents = tr.execEvents.filter((ev) => nowMs - ev.at <= EXEC_WINDOW);
  tr.ruleWrites = tr.ruleWrites.filter((ev) => nowMs - ev.at <= RULE_WINDOW);
  if (["bash", "write", "edit", "apply_patch"].includes(name)) tr.execEvents.push({ at: nowMs, name });
  rememberDispatchCandidate(tr, { callId, name, args: parsed, nowMs });
  recordRuleWrite(tr, name, parsed, nowMs);
  const reminders = maybeInjectOwnerReminders(engine, tr, sessionId, nowMs);
  const execCount = tr.execEvents.filter((ev) => ev.name !== "delegate").length;
  const delegateCount = tr.execEvents.filter((ev) => ev.name === "delegate").length;
  return { execCount, delegateCount, ruleWrites: tr.ruleWrites.length, reminders };
}

/** 配对工具回执；只有成功回执才写入 delegate 事件，失败/拒绝不影响窗口。 */
export function observeOwnerToolResult(engine, { sessionId, callId, isError = false, text = "", nowMs } = {}) {
  if (typeof callId !== "string" || !callId) return null;
  const tr = engine._ownerBehaviorTrack?.get(sessionId);
  const pending = tr?.pendingDispatch?.get(callId);
  if (!pending) return null;
  tr.pendingDispatch.delete(callId);
  if (isError === true || !isOwnerDispatchSuccess(pending.name, pending.args, text)) {
    return { delegated: false, toolName: pending.name, callId };
  }
  tr.execEvents.push({ at: nowMs, name: "delegate" });
  return { delegated: true, toolName: pending.name, callId };
}
