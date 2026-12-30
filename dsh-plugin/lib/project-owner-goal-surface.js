/**
 * project-owner-goal-surface.js — 项目负责人会话的默认工具面裁剪（持久 goal 与阻塞提问工具）。
 *
 * 这里只作用于当前在岗的 primary / 未过期 temp 项目负责人，并且只在 agent 自己的作用域上操作：
 * - 宿主持久 goal 工具（get_goal / create_goal / update_goal）：长跑项目负责人按任务目标、
 *   计划与验收推进，而不是靠宿主 persistent goal 的自动续轮。
 * - 公开工具面只有 cluster_task、cluster_team、cluster_user_action、cluster_peers、
 *   cluster_peer_send 五件；本模块只收当前在岗项目负责人会话的持久 goal 与阻塞提问工具，五件保持可见。
 * - `agent.ctx.tools.restrict({ deny })` 一次裁掉上述两组工具；绑定 agent.ctx 的生命周期，
 *   agent 销毁时由宿主回收。
 * - 若任一待裁工具仍在 agent 自有作用域可见（restrict 裁不掉），逐个退到调用期 guard 硬拒绝，
 *   并用真实 `tools.checkGuards({name, agent})` 回读确认；只读 schema 仍可见不算裁掉。
 *   goal 与阻塞提问工具使用不同的拒绝理由。
 * - 宿主全局注册了 `tool:goal` 提示段。用 agent 作用域同名空段覆盖它，避免模型继续
 *   被告知「该建 goal」；覆盖不了时在 receipt 里记 promptShadow.ok=false，不冒充成功。
 * - 在岗项目负责人另有 agent 作用域的常驻管理基线，说明五工具公开面、工作池/规划/值守/真人关口、
 *   独立复核与验收分层；它不改变工具权限，随同本 surface 一起安装、释放。
 * - 同时在 agent 作用域常驻当前角色价值观短句（projectOwner 五条 core）与常驻红线短块，每次组装现读内置/自定义覆盖；派工任务书不手抄价值观，带人参考仅为可选。
 * - 排班表在引擎内存中按 agent 对象（WeakMap）幂等，不写状态文件；重复 sweep/ensure
 *   不会叠 restrict 层。resume 会建新 agent，故按对象而非 session 字符串判重。
 * - 非在岗 / 已过期 temp / 被撤销的 agent 下次 pre-step 释放并还原工具面与提示段。
 *
 * 失败一律显式返回 `ok:false`，由调用方在 pre-step fail-closed 阻断该项目负责人的下一步，
 * 不静默当未安装。只要 get 回读仍能找到任一 denied 工具且 guard 未确认会拒绝，就不得返回成功。
 * goal driver 的独立续轮与 /goal 人类命令不在本模块半径内。
 */
import { narrowClusterTaskSchema } from "./node-surface.js";
import { valuesRoleBlock } from "./values-core.js";
import { installStandingRulesContextForAgent, repairAdoptedOwnerPromptContexts, standingRulesPromptTextForEngine } from "./standing-rules-context.js";

export const PROJECT_OWNER_GOAL_DENIED_TOOLS = Object.freeze(["get_goal", "create_goal", "update_goal"]);
/**
 * 向真人提问的阻塞通道：长跑负责人应在授权与边界内自主推进，不能把“等用户回答”
 * 当成流程的一步；未回应也不算同意。只禁提问工具，不隐藏原生通信/调度工具。
 */
export const PROJECT_OWNER_BLOCKING_TOOL_NAMES = Object.freeze(["ask_user_question"]);
export const PROJECT_OWNER_GOAL_PROMPT_SECTION = "tool:goal";
export const PROJECT_OWNER_MANAGEMENT_BASELINE_CONTEXT = "agent-cluster:project-owner-management-baseline";
/** 放在宿主已分配的运行时 context 之后；只影响排序，不占用宿主的 context 名称。 */
export const PROJECT_OWNER_MANAGEMENT_BASELINE_ORDER = 230;
export const PROJECT_OWNER_VALUES_BASELINE_CONTEXT = "agent-cluster:project-owner-values-baseline";
export const PROJECT_OWNER_VALUES_BASELINE_ORDER = 231;
/** 项目负责人带人参考（可选）：派工任务书不手抄价值观，带新成员/开新阶段时可参考价值观页做简短交流。 */
export const PROJECT_OWNER_VALUES_REFERENCE = "价值观短句由插件按角色自动注入，派工任务书只写任务、输入、doneWhen、写域、证据格式与停止边界，不手抄价值观；带新成员或开新阶段的带人参考（可选）见 `project-owner-ops.md`。";
/** 负责人先读角色手册、按职责管理而不是自己埋头执行的常驻要求；旧 surface 接管时随价值观 context 补装。 */
export const PROJECT_OWNER_ROLE_READING_REQUIREMENT = "开始项目/任务管理前，先读配套的 `agent-cluster` skill（角色手册），按手册使用治理工具推进。你作为项目负责人，负责目标、边界、拆解、交办、复核、收口。是否派工只看一条：这项工作是否形成需独立交付或复核的执行成果，或属于生产/不可逆变更；是就拆解派工，否且属于对话、负责人保留动作、一步轻量动作或无语义小修就直接做。安全/授权不清直接停问。";
/**
 * 跨插件实例（HMR）共享的已装登记：agent → record。挂在 globalThis 的 Symbol 上，
 * 模块重载后仍是同一份 WeakMap；它不延长 agent 生命周期，只让新策略接管仍挂在
 * 活 agent 作用域上的旧 surface，而不是重复安装撞上同名 context。
 */
const PROJECT_OWNER_SURFACE_REGISTRY_KEY = Symbol.for("dsh-agent-cluster.projectOwnerGoalSurface.registry.v1");
const fallbackSurfaceRegistry = new WeakMap();
function sharedSurfaceRegistry() {
  try {
    if (globalThis[PROJECT_OWNER_SURFACE_REGISTRY_KEY] instanceof WeakMap) {
      return globalThis[PROJECT_OWNER_SURFACE_REGISTRY_KEY];
    }
    const registry = new WeakMap();
    Object.defineProperty(globalThis, PROJECT_OWNER_SURFACE_REGISTRY_KEY, {
      value: registry, configurable: true, enumerable: false, writable: false,
    });
    return registry;
  } catch {
    return fallbackSurfaceRegistry;
  }
}
export const PROJECT_OWNER_MANAGEMENT_BASELINE_TEXT = [
  "## 项目负责人管理基线",
  "",
  "你是项目负责人，对结果负责，不做最大执行者。公开治理工具只有五件：`cluster_task` 管工作闭环，`cluster_team` 管常驻团队（仅你可用），`cluster_user_action` 让你理解用户本轮意图后提交人工裁决/控制（引擎只认当前回合真实用户消息并留痕），`cluster_peers` 与 `cluster_peer_send` 做受限协作。",
  "",
  PROJECT_OWNER_ROLE_READING_REQUIREMENT,
  "\n**判据：是否形成需独立交付或复核的执行成果，或属于生产/不可逆变更？**\n- 是 → 拆解派工（代码/报告/分析、多步/跨文件、批量、独立复核、生产/不可逆变更）。\n- 否 → 对话、负责人保留动作、一步轻量动作、无语义小修直接做：回复/澄清/汇报/请求审批/验收或拒收/传达停止或转向；定界/派工/收口、项目卡/指标、团队 hire/resize/fire、`cluster_user_action` 关口提交、独立复核后的验收决定（最终接受仍按第 6、7 条）；用户本轮明确授权、收件方和内容确定的单条 IM 发送或回复、内部单条协调/纠偏、单次状态/字段查询、任务/子代理/定时器单次启停取消、派工/汇报前的一两步清单核对；仅改笔误/格式/断链，不改字段/权限/审批/独立复核/停止判断。\n- 安全/授权不清 → 停下问，不猜、不代签；拿不准是否需独立交付 → 按派工。\n\n对外 IM 不因可直接做而放宽：可直接做的例外只限用户本轮明确授权、收件方和内容确定的一条；对本人通知按第 9 条；单条授权不产生额外联系权。用户本轮已明确收件方和内容的批量发送，仍按执行工作派工，不再重复请示，也不得扩群或改文。用户说“直接改完发/不用问”只免确认，不免拆解、派工和独立复核。\n",
  "1. 观察再定向：用 `cluster_task list/view` 读项目目标、owner、边界、状态、最老租约、证据时间与缺口。按真人授权/安全 > 硬阻断 > 独立复核失败 > 逾期 > delivered 待复核 > 工作池枯竭 > 常规指标排序；只阻受影响线，不等全队，不把忙碌或报告数当成果。",
  "2. 交办只给三件：`goal`、可核对的 `doneWhen`、`boundary`（普通单件/工作池用 `writeScope`/`maxTokens`/`deadlineAt`；batch 与 teamId 交办另接 `workerLimit`，teamId 交办只接 `workerLimit`）。`start` 只接受这些与可选 teamId/items/schedule/gates/planId；`items` 建原生工作池：`next` 原子领取并返回 `claimId`，`complete` 以 `delivered|blocked|released` 收口。",
  "3. 简单批次直接传 `items`；复杂异构规划先用 `plan` 交给项目内团队，再 `start(planId)` 启用已复核规划。`schedule` 表示值守，`gates` 才等真人关口；项目指标由当前工作区在岗 primary 项目负责人用 `report(metric)` 提交，证据必须可回读。项目卡 northStars/funnel：上岗、接手或目标/范围/阶段变化时，用 `report` 写 `northStars`（1..5 项，兼容旧 `northStar` 单值）/`funnel`：依据项目目标与交接事实，不猜不编造；无既有种子首报创建，未提供字段保留；成功回执给出当前值供核对；仅当前工作区在岗 primary 项目负责人可写，其他角色与常驻 Leader 不写。字段或能力不可用会报错，按回执如实报告，不假称已建批次/已设关/已在值守。持续触发与经营节拍用宿主 `schedule_*`：先读当前状态，时点已过或动作已完成就跳过，不重复派单。",
  "4. 常驻团队只用 `cluster_team` 的 hire/list/resize/fire；Leader 与成员不能用。hire 归属取当前真实工作区，不接受他区参数；团队名额、worker 上限与真实 cwd 由真实入口校验，不绕过拒绝。",
  "5. 让工作连续流动：一项交付即看独立复核或下游，不等整批；有空池先补合法下一池。并发与编制上限由真实入口校验，接近上限先收口或调整编制，不绕过拒绝。重复问题先向当前 owner 定向纠偏，同类反复再改角色方法/skill，不新建第二套任务系统。",
  "6. 核验与完成分开：生产者交付的 delivered、completed、自报与忙碌都不是验收；独立 verifier 必须是不同执行实体，给 pass/fail、验证范围与证据。delivered 后按现行配置复核（池项自动独立复核；campaign 按 verify/verifyPrompt，verify:false 标未验证），verified 才使小项完成并解锁下游；小项 verified 即收口。accepted 只用于项目/阶段最终结果或明确真人关口；没有可回读的回执与证据，不得称已验收。",
  "7. 守住边界与停止：只在 doneWhen 达成、真人明确叫停、不可逆/安全红线/硬外部阻断、硬墙或时限到时停手；停手写清残留、下一动作、负责人、恢复条件。生产/不可逆变更任务书写清风险、回滚/止损、负责人、ETA/恢复条件。硬墙或显式 stop 后不再派发。不可逆、越权、对外承诺只由真人签，沉默、问与答都不等于签字；仍须由用户本轮明示后经 `cluster_user_action` 提交，不代签、不自签。需要真人决策时可以问，但提问不停止其他工作：写清问题、选项、建议、影响与时限；只挂起依赖该决定的分支，其余已授权且可独立推进的工作照常派工/执行，不暂停整个任务、不轮询等回复；只有所有可推进分支完成或受阻、仅剩该决定时才整体等待。`high_risk`/`project_final` 等关口只在需要的任务/分支上挂，不把无关工作一起挂住。复盘中把有效做法写回角色方法或项目 skill，按内置沉淀指南过 bench。",
  `8. 价值观与带人参考（可选）：${PROJECT_OWNER_VALUES_REFERENCE}`,
  "9. 汇报与人类注意力：`report`、团队汇报与子代理回执发给 AI 项目负责人/派活方，不是给人类的即时通知；常规进展、开工/派活/排队/预算提示留在 digest/inbox 或工作台，待用户问或汇总时再报，不主动逐条转述给人类。只有 P0（含线上红线、新确认高危实证）、待决策、硬阻断、明确的真人关口或用户明确要求时才即时提醒人类。即时通知渠道：若用户未指定，项目开始时问其希望从哪里接收即时提醒；用户本人在当前会话中明确要求将某类通知（如发现新情况）通过指定 IM 渠道发给其本人的，按该指示及范围直接发送，由你按事件触发、无需每次重问；仅限用户本人、单向通知，不接收回复、不把该渠道答复当审批/验收。未指定或未配置时留在本会话/工作台，不猜目标、不发群或他人；发送失败不降低安全红线。",
  "10. 临时放宽：用户当轮口头放宽规则、限额或关口，只作用当前任务/工作段（固定会话同样）；能落到本次 `boundary` 就落，不推成长期、不写 `AGENTS.md`；任务终态、工作段结束、到期点或新口径覆盖即恢复常法，旧口径不累加。低风险可逆直接推进（小歧义按窄、回执写范围、不打断用户），仍按第 2 条拆解派工；执行边界不放宽。不可逆/越权/对外、改全局默认/指标口径、真人关口才停下问；“别问我”不豁免 P0/真人关口提醒；“跳过复核”不绕过已配置的独立复核、不称 verified，仍标未验证；新目标/新功能/扩范围是正常任务，不是临时放宽。",
].join("\n");
const PROJECT_OWNER_SURFACE_DENIED_TOOLS = Object.freeze([...PROJECT_OWNER_GOAL_DENIED_TOOLS, ...PROJECT_OWNER_BLOCKING_TOOL_NAMES]);
const TOOL_GOAL_FALLBACK_ORDER = 2400;
const PROJECT_OWNER_GOAL_SURFACE_SCOPE = "project-owner-agent";

function getService(serviceCtx, name) {
  if (!serviceCtx) return undefined;
  try {
    if (typeof serviceCtx.get === "function") {
      const value = serviceCtx.get(name);
      if (value) return value;
    }
  } catch {
    // 宿主作用域不提供该服务。
  }
  try {
    return serviceCtx[name] || undefined;
  } catch {
    return undefined;
  }
}

function agentTools(agent) {
  const agentCtx = agent?.ctx;
  if (!agentCtx) return undefined;
  try {
    const direct = agentCtx.tools;
    if (direct) return direct;
  } catch {
    // 落到 ctx.get。
  }
  try {
    return getService(agentCtx, "tools");
  } catch {
    return undefined;
  }
}

/** 与宿主 Agent 身份一致：agent.id 是 SessionId；兼容旧测试桩的 sessionId/session.id。 */
export function projectOwnerAgentSessionId(agent) {
  if (!agent || typeof agent !== "object") return null;
  for (const value of [agent.id, agent.session?.id, agent.sessionId]) {
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return null;
}

export function projectOwnerGoalDeniedReason(name) {
  return `项目负责人会话已停用持久 goal：禁止调用 ${name}`;
}

/** 向用户提问会阻塞长跑：默认面不提供该工具，负责人应自主推进、留缺口或升级交付。 */
export function projectOwnerBlockingToolDeniedReason(name) {
  return `项目负责人会话不提供向真人提问的阻塞工具 ${name}：在授权与边界内自主推进；缺证据就如实留缺口，未回应不是同意`;
}

function deniedReasonFor(name) {
  if (PROJECT_OWNER_BLOCKING_TOOL_NAMES.includes(name)) return projectOwnerBlockingToolDeniedReason(name);
  return projectOwnerGoalDeniedReason(name);
}

function verdictReason(verdict) {
  if (typeof verdict === "string") return verdict.trim();
  if (verdict && typeof verdict === "object" && typeof verdict.reason === "string") return verdict.reason.trim();
  return "";
}

function guardVisible(tools, agent, names, remember) {
  const guarded = [];
  const unguarded = [];
  for (const name of names) {
    if (typeof tools.guard !== "function") {
      unguarded.push(name);
      continue;
    }
    const canCheck = typeof tools.checkGuards === "function" || typeof tools.guardReason === "function";
    if (!canCheck) {
      unguarded.push(name);
      continue;
    }
    try {
      const denial = {
        reason: deniedReasonFor(name),
        info: { name: "AbortError", code: "ABORTED_BEFORE_DISPATCH" },
      };
      const disposer = tools.guard((exec) => (exec && exec.name === name ? denial : undefined));
      remember(disposer);
      const verdict = typeof tools.checkGuards === "function"
        ? tools.checkGuards({ name, agent })
        : tools.guardReason({ name, agent });
      if (verdictReason(verdict)) guarded.push(name);
      else unguarded.push(name);
    } catch {
      unguarded.push(name);
    }
  }
  return { guarded, unguarded };
}

/** 用 agent 作用域同名空段覆盖宿主全局 goal 指导；只读不到公开 API 时返回 applied:false。 */
function shadowGoalPrompt(agent, remember) {
  try {
    const prompt = getService(agent?.ctx, "systemPrompt");
    if (!prompt || typeof prompt.section !== "function") {
      return { ok: false, applied: false, reason: "system_prompt_unavailable" };
    }
    const order = typeof prompt.getSectionOrder === "function"
      ? prompt.getSectionOrder("TOOL_GOAL")
      : TOOL_GOAL_FALLBACK_ORDER;
    if (!Number.isFinite(order)) {
      return { ok: false, applied: false, reason: "section_order_unavailable" };
    }
    const disposer = prompt.section({ name: PROJECT_OWNER_GOAL_PROMPT_SECTION, order, text: "" });
    remember(disposer);
    return { ok: true, applied: true, section: PROJECT_OWNER_GOAL_PROMPT_SECTION };
  } catch (error) {
    return {
      ok: false, applied: false, reason: "section_register_failed",
      error: String(error?.message || error).slice(0, 200),
    };
  }
}

/** 给在岗项目负责人挂上常驻管理基线（agent 作用域 context）；失败只记诊断，不冒充成功。 */
function installManagementBaseline(agent, remember) {
  const base = {
    applied: false,
    context: PROJECT_OWNER_MANAGEMENT_BASELINE_CONTEXT,
    order: PROJECT_OWNER_MANAGEMENT_BASELINE_ORDER,
    chars: PROJECT_OWNER_MANAGEMENT_BASELINE_TEXT.length,
  };
  let prompt;
  try {
    prompt = getService(agent?.ctx, "systemPrompt");
  } catch {
    prompt = undefined;
  }
  if (!prompt || typeof prompt.context !== "function") {
    return { ...base, ok: false, reason: "system_prompt_unavailable" };
  }
  try {
    const disposer = prompt.context({
      name: PROJECT_OWNER_MANAGEMENT_BASELINE_CONTEXT,
      order: PROJECT_OWNER_MANAGEMENT_BASELINE_ORDER,
      text: PROJECT_OWNER_MANAGEMENT_BASELINE_TEXT,
      interpolate: false,
      required: true,
    });
    if (typeof disposer !== "function") {
      return { ...base, ok: false, reason: "guidance_unregister_unavailable" };
    }
    remember(disposer);
    return { ...base, ok: true, applied: true, reason: null };
  } catch (error) {
    const message = String(error?.message || error);
    // 旧插件实例（修复前未在卸载时释放 agent 作用域）可能仍挂着同名 context。
    // 同名即本插件的常驻基线；接管它让热重载后的新策略能够继续服务，而不是永久拒绝。
    // 旧实例的 disposer 不在本实例手里，这条遗留项只能等旧 agent/宿主释放时回收。
    if (message.includes(`prompt context "${PROJECT_OWNER_MANAGEMENT_BASELINE_CONTEXT}" is already registered in this scope`)) {
      return { ...base, ok: true, applied: true, reason: null, adopted: true };
    }
    return {
      ...base,
      ok: false,
      reason: "guidance_register_failed",
      error: message.slice(0, 200),
    };
  }
}

/** role-surface 的 Owner 安装入口只调用管理基线 context，不调用 legacy 整套 surface；失败按调用方 strict 语义处理。 */
export function attachOwnerManagementBaselineContext({ agent, profileKey, batch, strict, softIssues }) {
  if (profileKey !== "projectOwner") return;
  const result = installManagementBaseline(agent, (disposer) => batch.push(disposer));
  if (result.ok) return;
  if (strict) throw new Error(result.error || result.reason || "management_baseline_failed");
  softIssues.push(`management_context_skipped:${result.reason || "failed"}`);
}

/**
 * 给在岗项目负责人挂上当前价值观基线（agent 作用域、每次组装现读）。
 * 旧 surface 没有该 context 时补装；而不是重装管理基线，避免叠层或热载后继续缺值。
 */
function installValuesBaseline(agent, remember, { valuesText = () => valuesRoleBlock("projectOwner"), legacyOwnerGuidance = false } = {}) {
  const base = {
    applied: false,
    context: PROJECT_OWNER_VALUES_BASELINE_CONTEXT,
    order: PROJECT_OWNER_VALUES_BASELINE_ORDER,
    dynamic: true,
  };
  let prompt;
  try {
    prompt = getService(agent?.ctx, "systemPrompt");
  } catch {
    prompt = undefined;
  }
  if (!prompt || typeof prompt.context !== "function") {
    return { ...base, ok: false, reason: "system_prompt_unavailable" };
  }
  const readValuesText = () => {
    let text = "";
    try {
      text = typeof valuesText === "function" ? valuesText() : valuesText;
    } catch {
      text = "";
    }
    if (typeof text !== "string" || !text.trim()) text = valuesRoleBlock("projectOwner");
    return legacyOwnerGuidance
      ? `${PROJECT_OWNER_ROLE_READING_REQUIREMENT}\n\n${text}\n\n【负责人 · 价值观参考】${PROJECT_OWNER_VALUES_REFERENCE}`
      : text;
  };
  try {
    const disposer = prompt.context({
      name: PROJECT_OWNER_VALUES_BASELINE_CONTEXT,
      order: PROJECT_OWNER_VALUES_BASELINE_ORDER,
      // 动态读当前覆盖层：保存/恢复后下一次组装取最新值，已发出的提示词与历史证据不改写。
      text: () => readValuesText(),
      interpolate: false,
      required: true,
    });
    if (typeof disposer !== "function") {
      return { ...base, ok: false, reason: "guidance_unregister_unavailable" };
    }
    remember(disposer);
    return { ...base, ok: true, applied: true, reason: null };
  } catch (error) {
    const message = String(error?.message || error);
    // 旧实例未释放同名 context 时按本插件既有基线接管；只在确无价值观 context 时才会到这里，
    // 且调用方只会在确认 receipt 明确记录后缓存，不把未知状态当成功。
    if (message.includes(`prompt context "${PROJECT_OWNER_VALUES_BASELINE_CONTEXT}" is already registered in this scope`)) {
      return { ...base, ok: true, applied: true, reason: null, adopted: true };
    }
    return {
      ...base,
      ok: false,
      reason: "guidance_register_failed",
      error: message.slice(0, 200),
    };
  }
}

/** 当前在岗项目负责人每次组装时现读价值观覆盖层；不支持覆盖层的旧桩回退内置默认短句。 */
function projectOwnerValuesText(engine) {
  return () => {
    try {
      if (engine && typeof engine.valuesItemsForPrompt === "function") {
        const items = engine.valuesItemsForPrompt();
        return valuesRoleBlock("projectOwner", { cards: Array.isArray(items) && items.length ? items : undefined });
      }
      if (engine && typeof engine.valuesState === "function") {
        const snapshot = engine.valuesState();
        return valuesRoleBlock("projectOwner", { cards: snapshot && snapshot.source === "custom" ? snapshot.items : undefined });
      }
    } catch {
      // 覆盖层不可读时回退内置默认短句，保持负责人的角色价值观可用。
    }
    return valuesRoleBlock("projectOwner");
  };
}

/**
 * 对单个活 Agent 安装一次裁剪、管理基线与价值观基线的动态 context，并回读。同步完成（真实宿主 restrict 同步生效）。
 * 不抛异常；失败也返回完整 receipt，调用方必须检查 ok。
 *
 * @param {object} agent 宿主活 Agent（含自身的 ctx / tools）
 * @param {{now?: () => Date, remember?: (disposer: unknown) => void, valuesText?: string | (() => string)}} [options]
 */
export function installProjectOwnerGoalSurface(agent, {
  now = () => new Date(), remember = () => {}, valuesText = () => valuesRoleBlock("projectOwner"), standingRulesText = () => standingRulesPromptBlock(),
} = {}) {
  const sessionId = projectOwnerAgentSessionId(agent);
  const at = () => {
    try { return new Date(now()).toISOString(); } catch { return new Date().toISOString(); }
  };
  if (!sessionId) {
    return { ok: false, reason: "missing_session", scope: PROJECT_OWNER_GOAL_SURFACE_SCOPE, sessionId: null, at: at() };
  }
  const tools = agentTools(agent);
  if (!tools || typeof tools.restrict !== "function" || typeof tools.get !== "function") {
    return {
      ok: false, reason: "agent_tools_unavailable", scope: PROJECT_OWNER_GOAL_SURFACE_SCOPE,
      sessionId, method: "none", mechanism: "none", denied: [], verifiedAbsent: [], guarded: [],
      unverified: [...PROJECT_OWNER_SURFACE_DENIED_TOOLS], at: at(),
    };
  }
  const denied = [...PROJECT_OWNER_SURFACE_DENIED_TOOLS];
  let restrictionReceipt;
  try {
    restrictionReceipt = tools.restrict({ deny: denied });
    if (typeof restrictionReceipt === "function") remember(restrictionReceipt);
    else if (restrictionReceipt && typeof restrictionReceipt.then === "function") {
      // 兼容 thenable 但不 await：回读立即判定；宿主若延迟生效且回读仍可见，走 guard 兜底。
      Promise.resolve(restrictionReceipt).catch(() => {});
    } else {
      remember(restrictionReceipt);
    }
  } catch (error) {
    return {
      ok: false, reason: "restrict_failed", scope: PROJECT_OWNER_GOAL_SURFACE_SCOPE, sessionId,
      error: String(error?.message || error).slice(0, 300), method: "none", mechanism: "none", denied,
      verifiedAbsent: [], guarded: [],
      unverified: [...denied], at: at(),
    };
  }

  const verifiedAbsent = [];
  const stillVisible = [];
  const unverified = [];
  for (const name of denied) {
    try {
      const definition = tools.get(name, agent);
      if (definition === undefined || definition === null) verifiedAbsent.push(name);
      else stillVisible.push(name);
    } catch {
      unverified.push(name);
    }
  }
  const { guarded, unguarded: unguardedGuard } = guardVisible(tools, agent, stillVisible, remember);
  const unguarded = [...new Set([...unverified, ...unguardedGuard])];
  const promptShadow = shadowGoalPrompt(agent, remember);
  const managementGuidance = installManagementBaseline(agent, remember);
  const valuesGuidance = installValuesBaseline(agent, remember, {
    valuesText,
    legacyOwnerGuidance: managementGuidance.adopted === true,
  });
  const standingRulesGuidance = installStandingRulesContextForAgent(agent, remember, { standingRulesText });
  // 项目负责人不经 runner 的 NodeSurface，但同样的 ROLE_RULES 收窄必须落在它自己的
  // agent 作用域：schema 只列其真实可用 action（不列 Leader 的 next/complete 等）。
  // 老测试桩只有 {name} 时跳过；真实 schema 缺 register 或回读不一致均 fail-closed。
  let roleSchema;
  try {
    roleSchema = narrowClusterTaskSchema({ tools, agent, role: "projectOwner" });
  } catch (error) {
    roleSchema = { ok: false, reason: "role_schema_error", role: "projectOwner", error: String(error?.message || error).slice(0, 200) };
  }
  const roleSchemaOk = !roleSchema || roleSchema.ok !== false;
  if (roleSchema && roleSchema.ok && roleSchema.applied && typeof roleSchema.dispose === "function") remember(roleSchema.dispose);
  const roleSchemaReceipt = roleSchema ? {
    role: roleSchema.role,
    ...(roleSchema.ok ? { applied: roleSchema.applied === true } : {}),
    ...(roleSchema.actions ? { actions: [...roleSchema.actions] } : {}),
    ...(roleSchema.reason ? { reason: roleSchema.reason } : {}),
    ...(roleSchema.ok ? {} : { ok: false }),
  } : null;
  // 只有「确认已从作用域消失」或「确实会 guard 拒绝」的名字才算关闭。
  // restrict 之后仍可见且 guard 未确认，或回读本身失败，都 fail-closed。
  const ok = unguarded.length === 0 && [managementGuidance, valuesGuidance, standingRulesGuidance].every((item) => item.ok) && roleSchemaOk;
  // method / mechanism 是同一事实的两个字段名：只有确认关闭时才能宣称实际用了哪条路径。
  const method = ok
    ? (verifiedAbsent.length === denied.length ? "tools.restrict" : (
      guarded.length > 0 ? "tools.restrict+guard" : "none"
    ))
    : "none";
  return {
    ok,
    method,
    mechanism: method,
    scope: PROJECT_OWNER_GOAL_SURFACE_SCOPE,
    sessionId,
    denied,
    verifiedAbsent,
    guarded,
    unguarded,
    stillVisible,
    promptShadow,
    managementGuidance,
    valuesGuidance, standingRulesGuidance,
    roleSchema: roleSchemaReceipt,
    appliedAt: at(),
    reason: ok ? null : (
      unguarded.length > 0 ? "goal_surface_unverified"
        : (!managementGuidance.ok ? "management_baseline_unavailable"
          : (!valuesGuidance.ok ? "values_baseline_unavailable" : (!standingRulesGuidance.ok ? "standing_rules_baseline_unavailable" : "role_schema_unavailable")))
    ),
  };
}

/**
 * 插件侧策略：判定当前在岗项目负责人、按 agent 幂等安装、非在岗释放、pre-step 兜底。
 * 不主动写 goal 状态；只回收自己绑定在 agent.ctx 上的 restrict/guard/prompt effect。
 */
export function createProjectOwnerGoalPolicy({
  ctx, engine, logger = () => {}, now = () => new Date(),
} = {}) {
  const policyId = Symbol("projectOwnerGoalPolicy");
  const states = new WeakMap();
  const ownedAgents = new Set(); // 本实例仍持有并负责释放的活 agent（可迭代，供 dispose 回收）
  const valuesText = projectOwnerValuesText(engine); const standingRulesText = standingRulesPromptTextForEngine(engine);
  const recent = new Map(); // sessionId → 最近 receipt（只读诊断；不是幂等键）
  let disposed = false;

  function isActiveProjectOwner(sessionId) {
    if (!sessionId) return false;
    try {
      if (typeof engine?.isActiveProjectOwnerSession === "function") return engine.isActiveProjectOwnerSession(sessionId) === true;
      if (typeof engine?.occupancyTargets === "function") {
        const when = now instanceof Date ? now.getTime() : now().getTime();
        return engine.occupancyTargets(when).includes(sessionId);
      }
    } catch {
      return false;
    }
    return false;
  }

  function rememberFor(receipt, list) {
    return (disposer) => {
      if (typeof disposer === "function" || (disposer && typeof disposer.dispose === "function") || (disposer && typeof disposer.then === "function")) {
        list.push(disposer);
      }
    };
  }

  function releaseDisposers(disposers, sessionId) {
    let allOk = true;
    for (const disposer of [...disposers].reverse()) {
      try {
        if (typeof disposer === "function") disposer();
        else if (disposer && typeof disposer.dispose === "function") disposer.dispose();
      } catch (error) {
        allOk = false;
        logger(`projectOwner tool surface release failed (${sessionId || "?"}): ${String(error?.message || error).slice(0, 160)}`);
      }
    }
    disposers.length = 0;
    return allOk;
  }

  /** 本实例在册且仍由它拥有的状态；被新实例接管的旧本地引用视为失效。 */
  function liveState(agent) {
    if (!agent || typeof agent !== "object") return null;
    const state = states.get(agent);
    if (!state) return null;
    const shared = sharedSurfaceRegistry().get(agent);
    if (shared !== state || state.policyId !== policyId) {
      states.delete(agent);
      ownedAgents.delete(agent);
      return null;
    }
    return state;
  }

  function install(agent) {
    const sessionId = projectOwnerAgentSessionId(agent);
    if (disposed) {
      return {
        ok: false, active: isActiveProjectOwner(sessionId), installed: false, reason: "policy_disposed",
        scope: PROJECT_OWNER_GOAL_SURFACE_SCOPE, sessionId,
      };
    }
    const existing = liveState(agent);
    if (existing) return existing.receipt;
    if (!sessionId || !isActiveProjectOwner(sessionId)) {
      return {
        ok: true, active: false, installed: false, reason: "not_active_projectOwner",
        scope: PROJECT_OWNER_GOAL_SURFACE_SCOPE, sessionId,
      };
    }
    const registry = sharedSurfaceRegistry();
    const shared = registry.get(agent);
    if (shared) {
      if (shared.sessionId === sessionId && shared.receipt && shared.receipt.ok === true) {
        // 旧 surface 的 receipt 可能缺价值观或红线 guidance：补装当前 core 短句/红线短块。
        const repaired = repairAdoptedOwnerPromptContexts(agent, shared, {
          valuesText, standingRulesText, installValues: installValuesBaseline,
        });
        if (!repaired.ok) {
          recent.set(sessionId, repaired.failed);
          logger(`projectOwner ${repaired.reason} on adopted surface (${sessionId}): ${repaired.error}; retry on next step`);
          return repaired.failed;
        }
        // 热重载：旧策略的 effects 仍有效，由新策略接管所有权；旧实例之后的 dispose/release
        // 发现 policyId 已变，不会错误释放现在由本实例负责的 surface。
        shared.policyId = policyId;
        states.set(agent, shared);
        ownedAgents.add(agent);
        recent.set(sessionId, shared.receipt);
        return shared.receipt;
      }
      // 坏登记或换了 session：先释放残留，再按全新安装处理。
      registry.delete(agent);
      releaseDisposers(shared.disposers || [], shared.sessionId || sessionId);
      if (states.get(agent) === shared) states.delete(agent);
      ownedAgents.delete(agent);
    }

    const disposers = [];
    let receipt;
    try {
      receipt = installProjectOwnerGoalSurface(agent, {
        now, remember: rememberFor(sessionId, disposers), valuesText, standingRulesText,
      });
    } catch (error) {
      releaseDisposers(disposers, sessionId);
      throw error;
    }
    if (!receipt.ok) {
      // 失败绝不写入幂等缓存：释放本次已装的一半 effects，之后每次 pre-step 都可干净重试。
      receipt.installed = false;
      recent.set(sessionId, receipt);
      releaseDisposers(disposers, sessionId);
      const detail = receipt.error
        || receipt.managementGuidance?.error
        || receipt.valuesGuidance?.error
        || receipt.roleSchema?.error
        || receipt.promptShadow?.error
        || "";
      logger(`projectOwner tool surface failed (${sessionId}): ${receipt.reason || "unknown"}${detail ? ` — ${detail}` : ""}; partial effects released, retry on next step`);
      if (receipt.managementGuidance && !receipt.managementGuidance.ok) {
        logger(`projectOwner management baseline unavailable (${sessionId}): ${receipt.managementGuidance.reason || "unknown"}${receipt.managementGuidance.error ? ` — ${receipt.managementGuidance.error}` : ""}`);
      }
      if (receipt.valuesGuidance && !receipt.valuesGuidance.ok) {
        logger(`projectOwner values baseline unavailable (${sessionId}): ${receipt.valuesGuidance.reason || "unknown"}${receipt.valuesGuidance.error ? ` — ${receipt.valuesGuidance.error}` : ""}`);
      }
      return receipt;
    }
    receipt.installed = true;
    const record = { policyId, sessionId, receipt, disposers };
    states.set(agent, record);
    registry.set(agent, record);
    ownedAgents.add(agent);
    recent.set(sessionId, receipt);
    if (!receipt.promptShadow?.ok) {
      logger(`projectOwner tool surface prompt shadow unavailable (${sessionId}): ${receipt.promptShadow?.reason || "unknown"}`);
    }
    if (receipt.managementGuidance?.adopted) {
      logger(`projectOwner management baseline adopted from previous plugin instance (${sessionId})`);
    }
    if (receipt.valuesGuidance?.adopted) {
      logger(`projectOwner values baseline adopted from previous plugin instance (${sessionId})`);
    }
    return receipt;
  }

  function release(agent) {
    if (!agent || typeof agent !== "object") return false;
    const state = states.get(agent);
    if (!state) return false;
    const registry = sharedSurfaceRegistry();
    const owned = state.policyId === policyId && registry.get(agent) === state;
    states.delete(agent);
    ownedAgents.delete(agent);
    if (!owned) return false;
    registry.delete(agent);
    releaseDisposers(state.disposers, state.sessionId);
    recent.set(state.sessionId, {
      ok: true, active: false, released: true, scope: PROJECT_OWNER_GOAL_SURFACE_SCOPE, sessionId: state.sessionId,
      releasedAt: new Date(now()).toISOString(),
    });
    return true;
  }

  /** 插件卸载/HMR：把本实例装在活 agent 作用域上的 effects 全部释放，交给下一个实例干净重装。 */
  function dispose() {
    if (disposed) return { ok: true, released: 0 };
    disposed = true;
    let released = 0;
    for (const agent of [...ownedAgents]) {
      if (release(agent)) released += 1;
    }
    ownedAgents.clear();
    return { ok: true, released };
  }

  /** live Agent 才安装；按 agent 对象幂等。返回安装 receipt（已装过则原样返回）。 */
  function installAgent(agent) {
    try {
      return install(agent);
    } catch (error) {
      const sessionId = projectOwnerAgentSessionId(agent);
      const receipt = {
        ok: false, active: isActiveProjectOwner(sessionId), installed: false, reason: "install_failed",
        scope: PROJECT_OWNER_GOAL_SURFACE_SCOPE, sessionId,
        error: String(error?.message || error).slice(0, 300),
      };
      if (sessionId) recent.set(sessionId, receipt);
      logger(`projectOwner tool surface failed (${sessionId || "?"}): install_failed — ${receipt.error}`);
      return receipt;
    }
  }

  /** projectOwner_ensure 成功后同步调用：解析该 session 的活 agent 后走同一幂等安装。 */
  function installBySession(sessionId) {
    if (typeof sessionId !== "string" || !sessionId.trim()) {
      return { ok: false, reason: "missing_session", scope: PROJECT_OWNER_GOAL_SURFACE_SCOPE, sessionId: sessionId || null };
    }
    let agents;
    try { agents = getService(ctx, "agents"); } catch { agents = null; }
    let agent = null;
    try { agent = agents && typeof agents.get === "function" ? agents.get(sessionId.trim()) : null; } catch { agent = null; }
    if (!agent) {
      return {
        ok: true, active: isActiveProjectOwner(sessionId.trim()), installed: false, reason: "agent_not_live",
        scope: PROJECT_OWNER_GOAL_SURFACE_SCOPE, sessionId: sessionId.trim(),
      };
    }
    return installAgent(agent);
  }

  /**
   * agent/created：宿主在释放输入前调用；新 agent 若已是名册在岗项目负责人立即裁剪。
   * 返回 receipt；从未登记过的普通 agent 不动。
   */
  function onAgentCreated(agent) {
    return installAgent(agent);
  }

  /**
   * agent/pre-step 兜底：ToolStep.capture 已定型当前步的 schema/prompt，因此这里只能安装
   * 给下一步并阻断安装失败；不拿它当首装主路径。非项目负责人及时释放，避免过期 temp/被撤销者残留。
   * 安装失败不缓存：失败会释放本次已装的一半效果并记可见错误，下一次 pre-step 再重试；
   * 只有仍然失败才继续 reject（fail-closed，不放行未确认的旧工具面）。
   * 返回 {ok:true, active:boolean} 或 {ok:false, reject:true, receipt}。
   */
  function beforeStep(agent) {
    try {
      const sessionId = projectOwnerAgentSessionId(agent);
      if (!sessionId) return { ok: true, active: false };
      if (isActiveProjectOwner(sessionId)) {
        const state = liveState(agent);
        if (state && state.receipt.ok === true) return { ok: true, active: true, receipt: state.receipt };
        const receipt = installAgent(agent);
        if (receipt.ok !== true) return { ok: false, active: true, reject: true, receipt };
        return { ok: true, active: true, receipt };
      }
      if (states.has(agent) || sharedSurfaceRegistry().get(agent)?.policyId === policyId) release(agent);
      return { ok: true, active: false };
    } catch (error) {
      return {
        ok: false, active: true, reject: true,
        receipt: { ok: false, reason: "reconcile_failed", error: String(error?.message || error).slice(0, 300) },
      };
    }
  }

  /** 热载/启动后扫描宿主活 agent；仅当引擎名册已加载且 agent 仍是当前在岗项目负责人才装。 */
  function sweep() {
    const installed = [];
    let agents;
    try { agents = getService(ctx, "agents"); } catch { agents = null; }
    let list = [];
    try {
      if (agents && typeof agents.list === "function") {
        const value = agents.list();
        if (Array.isArray(value)) list = value;
      }
    } catch {
      list = [];
    }
    for (const agent of list) {
      if (!agent || agent.disposed === true || agent.status === "disposed") continue;
      const receipt = installAgent(agent);
      if (receipt.installed) installed.push(receipt);
    }
    return { ok: true, scanned: list.length, installed };
  }

  return {
    isActiveProjectOwner,
    installAgent,
    installBySession,
    onAgentCreated,
    beforeStep,
    sweep,
    releaseAgent: release,
    dispose,
    recentReceipts: () => [...recent.values()],
  };
}
