/**
 * tools-work-runtime.js — 启动/取消的内部执行体（原 startWorkRuntime / controlWork）。
 *
 * handleStartWork 拆成校验、工作区解析、请求构造、回执拼装等小函数；
 * 外部仍经 writeExecute 外壳调用，异常/失败归一语义不变。
 */
import { normalizePermission, PERMISSIONS } from "./contracts.js";
import { DEFAULTS_VERSION, formatRuntimeLine } from "./runtime-info.js";
import {
  errorText, CROSS_WORKSPACE_CODE, writeExecute, structuredFailure, failure, pickControlFields,
  agentSessionId, hostModelForExec, nonEmptyString, collectExecutionSessionIds, normalizeUnitSpec,
  renderCheckpoint, renderCancelImpact,
} from "./tools-common.js";
import { renderCampaign } from "./tools-render.js";

function invalidStartPermissionValue(args) {
  // W25-A：权限是硬边界，非法值在工具层直接 422（schema enum 之外的直接调用也 fail-closed），
  // 不落到引擎生成 blocked campaign。
  const badPermission = args.permission !== undefined
    && args.permission !== null && args.permission !== ""
    && normalizePermission(args.permission) === null;
  const badUnit = Array.isArray(args.units)
    ? args.units.findIndex((unit) => unit && unit.permission !== undefined && unit.permission !== null
      && unit.permission !== "" && normalizePermission(unit.permission) === null)
    : -1;
  if (!badPermission && badUnit < 0) return null;
  const problems = [];
  if (badPermission) problems.push(`permission 未知 ${JSON.stringify(args.permission)}`);
  if (badUnit >= 0) problems.push(`units[${badUnit}].permission 未知 ${JSON.stringify(args.units[badUnit].permission)}`);
  const reason = `${problems.join("；")}（只允许 ${PERMISSIONS.join("/")}）`;
  return {
    ok: false,
    campaignId: "",
    status: "blocked",
    code: "invalid_permission",
    errors: [reason],
    summary: `启动被拒绝：${reason}（code=invalid_permission, status=422）`,
  };
}

function startCrossWorkspaceFailure(engine, args, agentId) {
  // task-30：工作区选择是项目负责人会话/人类入口的能力。执行节点会话显式选工作区一律拒绝；
  // 不传工作区（继承 cwd/campaign 工作区）仍允许；扫描不到（引擎无 list/get、读取失败）放行。
  const explicitWorkspace = (typeof args.workspacePath === "string" && args.workspacePath.trim() !== "")
    || (typeof args.workspaceId === "string" && args.workspaceId.trim() !== "");
  if (!agentId || !explicitWorkspace) return null;
  const nodeSessions = collectExecutionSessionIds(engine);
  if (!nodeSessions || !nodeSessions.has(agentId)) return null;
  const reason = "执行节点会话不能自选工作区：workspace 选择是项目负责人会话/人类入口的能力，执行节点只继承 campaign 工作区";
  return {
    ok: false,
    campaignId: "",
    status: "blocked",
    summary: `${errorText("启动被拒绝", { error: reason, code: CROSS_WORKSPACE_CODE, status: 403 })}\n`
      + "执行节点请省略 workspacePath/workspaceId（继承 campaign 工作区），或回到项目负责人会话发起。",
    errors: [reason],
    code: CROSS_WORKSPACE_CODE,
  };
}

async function resolveStartWorkspace(engine, args, agent, agentId) {
  // DSH 0.2.1-rc.5 的 live Agent 只有 id、没有 cwd：显式 workspacePath 优先，
  // 其次从 session header 解析会话工作区（resolveAgent），再回落 agent.cwd/env。
  // workspaceId-only 时先查注册表拿 path；path 与 workspaceId 都拿不到、或
  // workspaceId 解析不到路径时 fail-closed 直接返回 blocked，不调用
  // startCampaign——否则真实 preflight 会先落一个 blocked campaign 污染列表。
  const workspacePath = nonEmptyString(args.workspacePath)
    || (agentId && typeof engine.resolveSessionWorkspace === "function"
      ? await engine.resolveSessionWorkspace(agentId)
      : null)
    || nonEmptyString(agent?.cwd)
    || nonEmptyString(process.env.DSH_WORKSPACE);
  const workspaceId = nonEmptyString(args.workspaceId);
  if (!workspacePath && !workspaceId) {
    // 启动是写动作：先让就绪闸门/只读隔离按原有语义报错（PluginNotReadyError
    // 503 / quarantine 423），就绪时 ensureWritable 是空操作。旧引擎没有该方法时跳过。
    engine.ensureWritable?.("startCampaign");
    return {
      ok: false,
      failure: {
        ok: false,
        campaignId: "",
        status: "blocked",
        code: "workspace_unresolved",
        errors: ["无法确定当前会话工作区：会话 header 中没有 cwd"],
        summary: "启动失败：无法确定当前会话工作区（会话 header 中没有 cwd）",
      },
    };
  }
  // 显式 workspacePath / 会话 header 已给出路径时不再解析 workspaceId，保持优先级；
  // 只有 workspaceId 时用引擎解析注册表路径，解析不到直接 blocked（不落 campaign）。
  let effectiveWorkspacePath = workspacePath;
  if (!effectiveWorkspacePath && workspaceId) {
    let resolved = null;
    try {
      resolved = await engine.resolveWorkspacePath?.(workspaceId);
    } catch {
      resolved = null;
    }
    if (typeof resolved !== "string" || !resolved.trim()) {
      engine.ensureWritable?.("startCampaign");
      return {
        ok: false,
        failure: {
          ok: false,
          campaignId: "",
          status: "blocked",
          code: "workspace_unresolved",
          errors: [`workspaceId 未注册或无法解析出工作区路径：${workspaceId}`],
          summary: "启动失败：workspaceId 未注册或无法解析出工作区路径",
        },
      };
    }
    effectiveWorkspacePath = resolved.trim();
  }
  return { ok: true, workspaceId, effectiveWorkspacePath };
}

function buildStartPlan(args) {
  const units = Array.isArray(args.units) ? args.units.map(normalizeUnitSpec) : undefined;
  const plan = { units, verifyPrompt: args.verifyPrompt };
  // W71：新工具层给每个新计划盖 dated defaultsVersion（新默认：capacity 4/4/4/4、maxParallel 4、
  // canary true）。没有该标记的旧原始请求重放（直接调 engine.startCampaign 的旧请求/旧命令）
  // 走 legacy 默认（4/2/2/4、maxParallel 2）。显式传旧值可用于重放测试，未知值 fail-closed。
  plan.defaultsVersion = typeof args.defaultsVersion === "string" && args.defaultsVersion.trim()
    ? args.defaultsVersion.trim()
    : DEFAULTS_VERSION;
  // 集成/验收/构型/默认模型都由 lead 决定：只透传显式给出的值，缺省不补。
  if (args.verify !== undefined) plan.verify = args.verify === true;
  // W67 B1：自动修复轮次上限由 lead 显式给；非整数/越界交给 planner 统一报 plan_invalid。
  if (args.maxFixRounds !== undefined) plan.maxFixRounds = args.maxFixRounds;
  if (typeof args.topology === "string" && args.topology.trim()) plan.topology = args.topology.trim();
  // W71：顶层 preset 是唯一预设入口；未知/冲突值原样交给 planner fail-closed（不静默降级）。
  if (typeof args.preset === "string" && args.preset.trim()) plan.preset = args.preset.trim();
  // W70-3：显式预算交给 planner.freezeBudget 严格校验并冻结到 campaign.budget；工具层不解释、不放宽。
  if (args.budget !== undefined) plan.budget = args.budget;
  if (args.model !== undefined) plan.model = args.model;
  // integrate 兼容两种写法：对象 { title?, prompt } 原样透传；字符串归一成 { prompt }。
  // 以前扁平字符串会被 planner 的 plan.integrate.title/prompt 读法静默丢掉。
  if (typeof args.integrate === "string") {
    if (args.integrate.trim()) plan.integrate = { prompt: args.integrate.trim() };
  } else if (args.integrate && typeof args.integrate === "object") {
    plan.integrate = { ...args.integrate };
  }
  return plan;
}

function buildStartTaskSpec(args) {
  // taskSpec 合并：显式 taskSpec 对象优先，顶层 risk/writeMode/coupling/uncertainty 只是简写；
  // 忽略 undefined（客户端可能把未填字段序列化成 null/undefined，不覆盖服务端缺省判定）。
  const taskSpec = {};
  for (const key of ["risk", "writeMode", "coupling", "uncertainty"]) {
    if (args[key] !== undefined) taskSpec[key] = args[key];
  }
  if (args.taskSpec && typeof args.taskSpec === "object" && !Array.isArray(args.taskSpec)) {
    for (const [key, value] of Object.entries(args.taskSpec)) {
      if (value !== undefined) taskSpec[key] = value;
    }
  }
  return taskSpec;
}

function buildStartRequest(args, parts) {
  const { effectiveWorkspacePath, workspaceId, agentId, agent, hostModel, plan, taskSpec } = parts;
  const request = {
    objective: String(args.objective || ""),
    workspacePath: effectiveWorkspacePath,
    workspaceId,
    stage: ["S0", "S1", "S2", "S3", "S4"].includes(String(args.stage || "").toUpperCase())
      ? String(args.stage).toUpperCase()
      : "S1",
    permission: args.permission,
    // TaskSpec：显式对象优先于顶层简写；忽略 undefined，避免把「没传」写成缺省值。
    taskSpec,
    capacity: args.capacity || {},
    // nodeMode 顶层简写：项目负责人口头说「用子代理」时必须真有字段落下去，否则默认全是独立会话。
    policy: {
      ...(args.policy || {}),
      ...(args.nodeMode ? { nodeMode: args.nodeMode } : {}),
    },
    plan,
    manuals: Array.isArray(args.manuals) && args.manuals.length ? args.manuals : undefined,
    constraints: Array.isArray(args.constraints) ? args.constraints : [],
    owner: {
      sessionId: agentId,
      agentName: agent?.name || null,
    },
    singleInterface: { sessionId: agentId },
    // 人类只跟项目负责人（调用方）会话交互：报告/问询投递回这里。
    supervisor: {
      sessionId: agentId,
      name: agent?.name || null,
    },
    autonomy: args.autonomy || args.policy?.autonomy || "auto",
    policyVersion: "v2",
  };
  // 普通任务沿用宿主当前会话/工作区显式模型；与 plan.model/unit.model 的 Agent 显式选择分开。
  if (hostModel) request.hostModel = hostModel;
  // 0044 S2：batch 的队列意图随请求进入 engine.startCampaign，在 planner 建好 unit 后落 workQueue。
  if (args.taskEntry && typeof args.taskEntry === "object" && !Array.isArray(args.taskEntry)) request.taskEntry = args.taskEntry;
  // 0013 §11：新 campaign 顶旧 campaign 必须显式交接（supersedes + residuals）。
  if (typeof args.supersedes === "string" && args.supersedes.trim()) {
    request.supersedes = args.supersedes.trim();
  }
  if (Array.isArray(args.residuals)) {
    request.residuals = args.residuals.map((item) => String(item || "").trim()).filter(Boolean).slice(0, 50);
  }
  return request;
}

function startWorkSummary(result, campaign, errors) {
  let summary = campaign
    ? `${result.ok ? "已启动" : "未启动"} campaign ${campaign.id}（${campaign.status}，拓扑 ${campaign.topology}）\n${renderCampaign(campaign)}`
    : `启动失败：${(result.errors || []).join("；")}`;
  if (!result.ok && campaign && errors.length) {
    // planner/engine 拒绝原因（如 dependsOn 越界、writeScope 重叠）逐条展示，别只藏在 blockedReason 里。
    summary += `\n启动错误：\n${errors.map((item) => `- ${item}`).join("\n")}`;
  }
  return summary;
}

function appendStartWorkWarnings(value, campaign, result) {
  // W71：planner 的预设/默认值告警（如显式 verify:false 覆盖预设）必须透出到回执。
  const planWarnings = Array.isArray(campaign?.plan?.warnings)
    ? campaign.plan.warnings.filter((item) => typeof item === "string" && item)
    : (Array.isArray(result.warnings) ? result.warnings.filter((item) => typeof item === "string" && item) : []);
  if (!planWarnings.length) return;
  value.warnings = planWarnings;
  value.summary = `${value.summary}${planWarnings.map((item) => `\n告警：${item}`).join("")}`;
}

function appendStartWorkRuntimeLine(value, runtime) {
  // W71 运行时自检行（只读，与 /api/state 同一构造）：开工回执可见版本与 SKILL 状态。
  const runtimeLine = formatRuntimeLine(runtime.readRuntime());
  if (runtimeLine) value.summary = `${value.summary}\n${runtimeLine}`;
}

function appendStartWorkPlan(value, campaign) {
  if (!campaign?.plan || typeof campaign.plan !== "object") return;
  value.plan = {
    preset: campaign.plan.preset ?? null,
    defaultsVersion: campaign.plan.defaultsVersion ?? null,
    canary: campaign.plan.canary ?? null,
    verify: campaign.plan.verify === true,
    maxFixRounds: Number.isInteger(campaign.plan.maxFixRounds) ? campaign.plan.maxFixRounds : 0,
    maxFixRoundsSource: campaign.plan.maxFixRoundsSource ?? "legacy",
    independentVerification: campaign.plan.verify === true || (typeof campaign.plan.verifyPrompt === "string" && campaign.plan.verifyPrompt.trim().length > 0),
  };
}

function appendStartWorkAdvisories(value, result) {
  // 0015 B1：派工体检提示为回执瞬态值（不写 campaign/账本），非空才透出并逐条拼进摘要。
  const advisories = Array.isArray(result.advisories)
    ? result.advisories.filter((item) => item && typeof item === "object"
      && typeof item.code === "string" && typeof item.message === "string")
    : [];
  if (!advisories.length) return;
  value.advisories = advisories.map((item) => ({ code: item.code, message: item.message }));
  value.summary = `${value.summary}${advisories.map((item) => `\n提示：${item.message}`).join("")}`;
}

function appendStartSupervisorNotice(value, request, agentId) {
  // exec.agent 没有 id/sessionId（或 owner/supervisor 为空）时，报告/问询没有接收方：
  // 显式告诉调用方，而不是等 campaign 跑起来才发现所有汇报都投不出去。
  if (agentId && request.owner?.sessionId && request.supervisor?.sessionId) return;
  value.supervisorNotice = "no_supervisor";
  value.summary = `${value.summary}\n警告：本次 campaign 的汇报/待决策无人接收（exec.agent 没有可用的 sessionId/id，supervisor/owner 为空）；`
    + "campaign 已启动，但后续汇报不会送达；由接手的在岗 primary 项目负责人在会话里用 cluster_user_action action=rebind_supervisor 换绑，或在面板给该 campaign 换绑项目负责人。";
}

function buildStartWorkValue(runtime, result, request, agentId) {
  const campaign = result.campaign;
  const errors = (result.errors || []).slice(0, 8);
  const value = {
    ok: Boolean(result.ok),
    campaignId: campaign?.id || "",
    status: campaign?.status || "blocked",
    summary: startWorkSummary(result, campaign, errors),
  };
  // 工具输出必须是 lossless JSON（宿主会校验）：只在失败时带 errors 字段，不用 undefined 占位。
  if (!result.ok) value.errors = errors;
  // 引擎的结构化拒绝（如 projectOwner_thrash 409）必须透出 error/code/status，否则调用方只能看到一句散文。
  if (!result.ok && typeof result.error === "string" && result.error) value.error = result.error;
  if (!result.ok && result.code) value.code = String(result.code);
  if (!result.ok && result.status !== undefined && result.status !== null) value.status = result.status;
  if (campaign?.permission) value.permission = campaign.permission;
  appendStartWorkWarnings(value, campaign, result);
  appendStartWorkRuntimeLine(value, runtime);
  appendStartWorkPlan(value, campaign);
  appendStartWorkAdvisories(value, result);
  appendStartSupervisorNotice(value, request, agentId);
  return value;
}

async function handleStartWork(runtime, args = {}, exec) {
  const engine = runtime.engine;
  const agent = exec?.agent;
  const permissionFailure = invalidStartPermissionValue(args);
  if (permissionFailure) return permissionFailure;
  const agentId = agentSessionId(agent);
  const hostModel = await hostModelForExec(agent, engine);
  const crossFailure = startCrossWorkspaceFailure(engine, args, agentId);
  if (crossFailure) return crossFailure;
  const workspace = await resolveStartWorkspace(engine, args, agent, agentId);
  if (!workspace.ok) return workspace.failure;
  const taskSpec = buildStartTaskSpec(args);
  const plan = buildStartPlan(args);
  const request = buildStartRequest(args, {
    effectiveWorkspacePath: workspace.effectiveWorkspacePath, workspaceId: workspace.workspaceId,
    agentId, agent, hostModel, plan, taskSpec,
  });
  const actor = runtime.auth.actor(exec);
  const result = await engine.startCampaign(request, { source: "tool", ...(actor ? { actor } : {}) });
  return buildStartWorkValue(runtime, result, request, agentId);
}

async function handleControlCancel(runtime, args = {}, exec) {
  const engine = runtime.engine;
  const id = String(args.id);
  const requested = args.action === "cancel" ? "cancel" : "stop";
  const reasonText = typeof args.reason === "string" ? args.reason.trim() : "";
  const reasonChars = Array.from(reasonText).length;
  if (!reasonChars) {
    return structuredFailure("取消失败", "cancel_reason_required", 422,
      "cancel/stop 必须提供非空 reason（trim 后 1..500 字）：先看影响，写清为什么停以及残留单元/后续去向");
  }
  if (reasonChars > 500) {
    return structuredFailure("取消失败", "cancel_reason_too_long", 422,
      `reason 过长（trim 后 ${reasonChars} 字，最多 500 字）：请保留为什么停与残留去向`);
  }
  const result = engine.cancel(id, { actor: runtime.auth.actor(exec), reason: reasonText });
  if (!result?.ok) {
    return failure(`${requested} 失败`, result, { action: requested, ...pickControlFields(result) });
  }
  const rendered = renderCampaign(result.campaign);
  const checkpointText = renderCheckpoint(result.campaign?.checkpoint || result.checkpoint);
  const checkpointSuffix = checkpointText && !rendered.split("\n").some((line) => line.startsWith("检查点"))
    ? `\n${checkpointText}`
    : "";
  const impactLine = renderCancelImpact(result.cancelImpact);
  const impactSuffix = impactLine ? `\n${impactLine}` : "";
  const value = { ok: true, action: requested, text: `${requested} 完成\n${rendered}${checkpointSuffix}${impactSuffix}` };
  if (result.cancelImpact !== undefined) value.cancelImpact = result.cancelImpact;
  return value;
}

/** 内部执行体工厂：包装 writeExecute 外壳，供 task start/stop 调用。 */
export function createWorkRuntime(runtime) {
  return {
    runStartWork: writeExecute("启动失败", (args = {}, exec) => handleStartWork(runtime, args, exec), { campaignId: "" }),
    runControlCancel: writeExecute("取消失败", (args = {}, exec) => handleControlCancel(runtime, args, exec)),
  };
}
